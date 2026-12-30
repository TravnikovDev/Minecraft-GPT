// Path: src/skills/mine.ts
// The bot's mine (owner's design): from the exit in the shelter room's far
// wall, a diagonal staircase down. Where the stairs end is a hub: from it the
// bot digs three long tunnels, forward (the stairs' way), then right, then
// left, up to 50 blocks each, mining the ores they uncover. A blocker (water
// or lava it can't plug, a drop, something built) ends that tunnel and it
// goes on with the next. When all three are done, the stairs go 20 steps
// deeper to a new hub, and it starts over. Progress is remembered with the
// mine, so the next trip carries on where the last one stopped.

import { catalog } from "../core/catalog";
import { STOP_COLLECTING } from "../core/limits";
import { oreCapped, oreKindOf } from "./oreCaps";
import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import type { Block } from "prismarine-block";
import { bot } from "../core/body";
import { byOwnPassage, diggingOnly, inOwnPassage, isNatural, isProtected, placingOnly, protectCells, setNoDig, setOwnPassages, setStepRule, whileGathering } from "../core/movements";
import { isAnyReflexActive } from "../core/reflexes";
import { holdingOn } from "../core/arbiter";
import { goTo, placeBlockAt, withinReach } from "../core/primitives";
import { breathe } from "../core/chunks";
import { sculkListenerNear } from "../core/sculk";
import { isKeptOpen, plannedInMine, setKeptOpen } from "../core/keptOpen";
import { pathing } from "../core/plugins";
import { ActionError, describeFailure, explain, fail, isMineTrouble, ok, wasStopped, type ActionResult } from "../core/result";
import { currentSignal, isCommandCancelled } from "../core/commandContext";
import { LONG_WAY_OUT, shutUnderground, wayToOpenSky } from "../core/underRock";
import { chatter, report } from "../core/narrator";
import { loadChests, type KnownChest } from "../core/session";
import { addPlace, getMemory, getPlaces } from "../managers/persistenceManager";
import { currentDimension } from "../actions/perception";
import { clearFallen, digDiagonalTunnel, digStraightTunnel, ensureBlock, hasWaterIn, isPlug, tunnelColumns, tunnelLength, tunnelStopReason, type ColumnHooks, type DirectionType } from "../actions/digging";
import { collectBlock, MINE_LEASH, withinLeash } from "../actions/collectBlock";
import { canSeePoint, type SightWorld } from "../actions/sight";
import { bagNearlyFull, slotsInUse } from "../core/bag";
import { shelterSlots } from "../actions/building";
import { foodPoints, shelter, TIER, toolTier } from "./capabilities";

// The first floor this many steps down (owner: 20, not 10; at 10 the
// tunnels kept running into canyons and caves open to the sky). A mine dug
// before keeps its own (its record's depth).
export const MINE_DEPTH = 20;
// This mine's first floor's step (its record's depth; MINE_DEPTH for a new one)
let firstFloorAt = MINE_DEPTH;
const BRANCH_EVERY = 3; // the old layout's main tunnel steps (older mines)
export const ARM_LENGTH = 50; // each tunnel from a hub
// Blocks down from one floor to the next
export const LEVEL_STEP = 15;
// ... and in a mine from before, between the floors it had by then: where
// every floor is goes by it, so those stay where they were dug
const OLD_STEP = 10;
// How many of this mine's flights are OLD_STEP ones, from the first floor down (its record's shortFlights)
let shortFlights = 0;
const CHUNK = 5; // dug at a time, then the ores it uncovered
// Down to just over bedrock (owner: dig down until the rock that can't be
// mined): no hub deeper than this, and never more than this many levels
// (owner: -54; below that the caves are mostly lava)
const MIN_HUB_Y = -54;
const MAX_LEVELS = 32;
// A floor this near over MIN_HUB_Y is the last as it is: one more under it would break into it
const NEAR_BOTTOM = 3;
// The height of this mine's first floor (from its record): every floor's depth goes by it
let topY: number | undefined;
const ORE_REACH = 6; // ores this close to a fresh tunnel get mined
export const MINE_NAME = "shelter mine";

const STEP: Record<DirectionType, Vec3> = { north: new Vec3(0, 0, -1), south: new Vec3(0, 0, 1), east: new Vec3(1, 0, 0), west: new Vec3(-1, 0, 0) };
const LEFT: Record<DirectionType, DirectionType> = { north: "west", west: "south", south: "east", east: "north" };
const RIGHT: Record<DirectionType, DirectionType> = { north: "east", east: "south", south: "west", west: "north" };

type Pos = { x: number; y: number; z: number };

/** Where the stairs from `exit` going `dir` end (pure: tested on its own). */
export function mineBottom(exit: Pos, dir: DirectionType): Vec3 {
  return new Vec3(exit.x, exit.y, exit.z).plus(STEP[dir].scaled(firstFloorAt)).offset(0, -firstFloorAt, 0);
}

/** The three tunnels from a hub, in the order they're dug. */
// Four sleeves from each floor (owner): forward, right, left and back
export const ARMS = ["forward", "right", "left", "back"] as const;
export type ArmName = (typeof ARMS)[number];
// pokedTo: its pokeholes are dug off every column up to here (an arm from
// before pokeholes waited for the whole sleeve: up to `dug`); pokesLeft: the
// columns past pokedTo up to here still want theirs (dug from the far end back);
// again: what stopped it is dug through now, so it's gone back to, once (armToDoAgain)
export type Arm = { dug: number; blocked: boolean; pokedTo?: number; pokesLeft?: number; again?: boolean };
export type Arms = Record<ArmName, Arm>;
const freshArms = (): Arms => ({ forward: { dug: 0, blocked: false }, right: { dug: 0, blocked: false }, left: { dug: 0, blocked: false }, back: { dug: 0, blocked: false } });

/**
 * The tunnel to dig next at this hub (forward, right, left, back), or null
 * when they're all done, or `allowed` of them are (one begun is finished; one
 * stopped before half its length doesn't count). Pure.
 */
export function nextArm(arms: Arms, allowed: number = ARMS.length): ArmName | null {
  const done = ARMS.filter((a) => sleeveFinished(arms[a]) && pokesTodo(arms[a]).length === 0 && arms[a].dug >= ARM_LENGTH / 2).length;
  return done >= allowed ? null : (ARMS.find((a) => !sleeveFinished(arms[a]) || pokesTodo(arms[a]).length > 0) ?? null);
}

/** True when a sleeve is as long as it gets (its full length, or stopped). Pure. */
export const sleeveFinished = (a: Arm): boolean => a.blocked || a.dug >= ARM_LENGTH;

/**
 * The sleeve's columns that still want their pokeholes, far end first
 * (owner, 2026-11-28: the whole sleeve first, then the pokeholes; from the
 * far end back it ends by the room, for the next sleeve). Pure.
 */
export function pokesTodo(a: Arm): number[] {
  const from = a.pokedTo ?? a.dug;
  const out: number[] = [];
  for (let k = a.pokesLeft ?? from; k > from; k--) if (k % POKE_EVERY === 0) out.push(k);
  return out;
}

/** The arm after a stretch of its sleeve (to `dug`): the new columns' pokeholes wait. Pure. */
export function armAfterStretch(a: Arm, dug: number, blocked: boolean): Arm {
  return { ...a, dug, blocked, pokedTo: a.pokedTo ?? a.dug, pokesLeft: dug };
}

// What its tunnels took for something built, and stopped at: a geode's blocks
const TAKEN_FOR_BUILT = /^(smooth_basalt|amethyst_block)$/;
// Open columns past a sleeve's end (dug since) it looks on over
const OPEN_PAST_END = 3;

/**
 * A sleeve to go back to, as it's to be dug now: it, or pokeholes of it,
 * ended at a geode's blocks, which its tunnels took for something built.
 * Once for each sleeve; null with nothing to do again. `poke`: how long each
 * pokehole was dug. Pure over `nameAt`.
 */
export function armToDoAgain(a: Arm, base: Vec3, way: DirectionType, poke: (k: number, sd: 1 | -1) => number | null, nameAt: (p: Vec3) => string | null): Arm | null {
  if (a.again) return null;
  const column = (c: Vec3, height: number): string[] => Array.from({ length: height }, (_, y) => nameAt(c.offset(0, y, 0)) ?? "");
  const meets = (names: string[]): boolean => names.some((n) => TAKEN_FOR_BUILT.test(n));
  const isOpen = (names: string[]): boolean => names.every((n) => /^(cave_)?air$|torch/.test(n));
  let on = false;
  if (a.blocked && a.dug < ARM_LENGTH) {
    let k = a.dug + 1;
    const at = (): string[] => column(base.plus(STEP[way].scaled(k)), SLEEVE_HEIGHT);
    while (k <= a.dug + OPEN_PAST_END && isOpen(at())) k++;
    on = meets(at());
  }
  // Its first pokehole that ended at one: from there on they're all gone over
  // (those dug already cost next to nothing)
  let first: number | null = null;
  for (let k = POKE_EVERY; k <= Math.min(a.dug, a.pokedTo ?? a.dug) && first === null; k += POKE_EVERY) {
    for (const sd of POKE_SIDES) {
      const n = poke(k, sd);
      const across = STEP[sd === 1 ? RIGHT[way] : LEFT[way]];
      if (n !== null && n < POKE_LENGTH && meets(column(base.plus(STEP[way].scaled(k)).plus(across.scaled(n + 1)), POKE_HEIGHT))) first = k;
    }
  }
  if (!on && first === null) return null;
  return { ...a, again: true, blocked: a.blocked && !on, ...(first !== null ? { pokedTo: first - 1, pokesLeft: a.dug } : {}) };
}

/** The arm with its sleeve dug as far as `reached`, however the digging ended; never back from further. Pure. */
export const armDugTo = (a: Arm, reached: number): Arm => (reached > a.dug ? armAfterStretch(a, reached, false) : a);

/** The arm once column `k`'s pokeholes are dug (all done: as far as its sleeve). Pure. */
export function armPokedAt(a: Arm, k: number): Arm {
  const next = { ...a, pokesLeft: k - 1 };
  return pokesTodo(next).length === 0 ? { ...a, pokedTo: a.dug, pokesLeft: a.dug } : next;
}

/** Which way an arm goes from the hub. Pure. */
export function armDirection(arm: ArmName, dir: DirectionType): DirectionType {
  return arm === "forward" ? dir : arm === "right" ? RIGHT[dir] : arm === "left" ? LEFT[dir] : RIGHT[RIGHT[dir]];
}

// The floor plan (owner's drawing): the stairs end in the middle of the
// room's back side; the room, 3 by 3, lies ahead of them, flat; the left and
// right sleeves leave from its middle line, the back sleeve runs along its
// left row beside the stairs, the forward sleeve along its right row; a
// pokehole every 3 blocks, 5 long, both sides of every sleeve; every tunnel,
// pokehole and the room 3 high; the stairs 5 high (room for stair blocks)
export const POKE_EVERY = 3;
export const POKE_LENGTH = 5;
export const POKE_HEIGHT = 3;
export const SLEEVE_HEIGHT = 3;
export const ROOM_HEIGHT = 3;

/** The room's cells as [across (+1 the stairs' right), along (0 the stairs' end)]. Pure. */
export const ROOM_CELLS: ReadonlyArray<readonly [number, number]> = [-1, 0, 1].flatMap((a) => [0, 1, 2].map((b) => [a, b] as const));

/**
 * Where a sleeve starts, in the room, as [across, along] from the hub (the
 * stairs' end): its first cell is the next one its way. Left and right from
 * the room's middle line; back along its left row, forward along its right
 * row. Pure.
 */
export function sleeveStart(arm: ArmName): readonly [number, number] {
  return arm === "left" ? [-1, 1] : arm === "right" ? [1, 1] : arm === "back" ? [-1, 0] : [1, 2];
}

// Each floor's crafting table and furnace stand in niches cut 3 high into
// the room's walls, a chest on each, never on its floor: the room is where
// all its ways down start, and furniture standing in it was in the way of
// one of them sooner or later. The niches are the front ends of its side
// walls, the only cells of its walls that no way down, its walls, sleeve or
// pokehole ever takes (the front and back walls are the side walls of the
// stairs coming in and of the forward way down): the table's on the left,
// the furnace's on the right
export const TABLE_CELL: readonly [number, number] = [-2, 2];
export const FURNACE_CELL: readonly [number, number] = [2, 2];
// (table or furnace, the chest on it, and air over that: a chest won't open under a block)
export const NICHE_HEIGHT = 3;

/** A room cell [across, along] for a hub the stairs arrive at going `arrive`. Pure. */
const roomCell = (hub: Vec3, arrive: DirectionType, [a, b]: readonly [number, number]): Vec3 => hub.plus(STEP[RIGHT[arrive]].scaled(a)).plus(STEP[arrive].scaled(b));

/** Where a floor's crafting table stands, for a hub the stairs arrive at going `arrive`. Pure. */
export function floorTableSpot(hub: Vec3, arrive: DirectionType): Vec3 {
  return roomCell(hub, arrive, TABLE_CELL);
}

/** Where a floor's chests stand, the first one first: on its table, then on its furnace. Pure. */
export const floorChestSpots = (hub: Vec3, arrive: DirectionType): Vec3[] => [TABLE_CELL, FURNACE_CELL].map((c) => roomCell(hub, arrive, c).offset(0, 1, 0));

// Every floor has two chests, one in each niche (rooms from before have
// theirs on the floor of those niches, 2 high, and keep them there)
const FLOOR_CHESTS = 2;

/** A floor's chests' places in this mine. Pure. */
function chestSpots(rec: Ways, level: number): Vec3[] {
  const hub = stepAt(rec.start, rec.direction, hubStep(level), rec.turns);
  return floorChestSpots(hub, dirAt(rec.direction, hubStep(level), rec.turns)).slice(0, FLOOR_CHESTS);
}

/** A floor's two niches, each 3 high from the room's floor: the table's, then the furnace's. Pure. */
export function furnitureNiches(hub: Vec3, arrive: DirectionType): Vec3[][] {
  return [TABLE_CELL, FURNACE_CELL].map((c) => Array.from({ length: NICHE_HEIGHT }, (_, dy) => roomCell(hub, arrive, c).offset(0, dy, 0)));
}

/** Its own chests on a floor, within `range` of its room (by default in it). */
export function floorChests(rec: MineRecord, level: number, range = IN_ROOM): KnownChest[] {
  return chestsByRoom(rec, stepAt(rec.start, rec.direction, hubStep(level), rec.turns), range);
}

/** Its own chests by a floor's room (`hub`), whichever way down it's on. */
export function chestsByRoom(rec: MineRecord, hub: Vec3, range = IN_ROOM): KnownChest[] {
  const dim = currentDimension();
  const on = loadChests().filter((c) => c.own && c.dimension === dim && Math.abs(c.y - hub.y) <= 1 && Math.hypot(c.x - hub.x, c.z - hub.z) <= range);
  // Further out than its room, only those by its own passages: one left by a
  // dig of its own at that height off its mine was gone to over the land
  if (range <= IN_ROOM) return on;
  const space = on.length > 0 ? mineSpace(rec) : [];
  return on.filter((c) => space.some((cell) => Math.abs(cell.x - c.x) + Math.abs(cell.y - c.y) + Math.abs(cell.z - c.z) <= BY_PASSAGE));
}
// A chest of a floor's is this near its passages (in a niche beside one)
const BY_PASSAGE = 2;

/** Only go for a chest if its niche is free. Another tunnel can cross it. */
function chestsToPut(rec: MineRecord, level: number): { spots: Vec3[]; missing: number } {
  const known = withShortFlights(rec.shortFlights, () => floorChests(rec, level));
  if (known.length >= FLOOR_CHESTS) return { spots: [], missing: 0 };
  const niches = withShortFlights(rec.shortFlights, () => chestSpots(rec, level));
  // An older chest can stand one block lower. Check memory too, before
  // coming within sight of the room.
  const spots = niches.filter((s) => !isKeptOpen(s)
    && !known.some((c) => c.x === s.x && c.z === s.z && (c.y === s.y || c.y === s.y - 1))
    && bot.blockAt(s)?.name !== "chest" && bot.blockAt(s.offset(0, -1, 0))?.name !== "chest");
  return { spots, missing: Math.min(spots.length, FLOOR_CHESTS - known.length) };
}

/** How many chests a floor is still to get. */
export const chestsMissing = (rec: MineRecord, level: number): number => chestsToPut(rec, level).missing;

/** A floor's niches: its table's and furnace's, 3 high, and each chest it has elsewhere (from before) with the space over it. */
function nicheCells(rec: MineRecord, level: number): Vec3[] {
  const hub = stepAt(rec.start, rec.direction, hubStep(level), rec.turns);
  const niches = furnitureNiches(hub, dirAt(rec.direction, hubStep(level), rec.turns)).flat();
  const inNiche = new Set(niches.map((c) => c.toString()));
  const others = floorChests(rec, level).map((c) => new Vec3(c.x, c.y, c.z)).filter((c) => !inNiche.has(c.toString()));
  return [...niches, ...others.flatMap((c) => [c, c.offset(0, 1, 0)])];
}

/** Where a floor's furnace stands. Pure. */
export function floorFurnaceSpot(hub: Vec3, arrive: DirectionType): Vec3 {
  return roomCell(hub, arrive, FURNACE_CELL);
}

/**
 * A floor's table or furnace spot, given the cells its stairs walk through
 * (`inStairs`): its niche, or null when stairs of its pass through that
 * (never moved into the room instead: that's where its ways down start). Pure.
 */
export function furnitureSpot(niche: Vec3, inStairs: (p: Vec3) => boolean): Vec3 | null {
  return Array.from({ length: NICHE_HEIGHT }, (_, dy) => niche.offset(0, dy, 0)).some(inStairs) ? null : niche;
}

/** A sleeve's start cell for a hub (the stairs' end) the stairs arrive at going `arrive`. Pure. */
export function sleeveBase(hub: Vec3, arrive: DirectionType, arm: ArmName): Vec3 {
  const [a, b] = sleeveStart(arm);
  return hub.plus(STEP[RIGHT[arrive]].scaled(a)).plus(STEP[arrive].scaled(b));
}

/** Pokeholes off every sleeve, both sides (+1 its right, -1 its left). Pure. */
export const POKE_SIDES: ReadonlyArray<1 | -1> = [1, -1];

/** "1st floor", "2nd floor"... for a level (0 is the 1st). Pure. */
export function floorName(level: number, path?: MineRecord): string {
  const rec = mineRecord();
  return `floor ${level + 1}.${rec ? floorNumber(rec, path ?? rec, level) : 1}`;
}

/**
 * Which one of its floors at that depth a floor is, counted from 1 in the
 * order they were dug, whichever way down they're on (floor 7.1, 7.2...):
 * every floor keeps its number for good. Pure over the record.
 */
export function floorNumber(rec: MineRecord, path: MineRecord, level: number): number {
  const at = (p: MineRecord): string | null => withShortFlights(p.shortFlights, () => (level <= p.level && hubStep(level) < p.stairs ? stepAt(p.start, p.direction, hubStep(level), p.turns).toString() : null));
  const all: string[] = [];
  for (const p of pathsOf(rec)) {
    const k = at(p);
    if (k !== null && !all.includes(k)) all.push(k);
  }
  const mine = at(path);
  return mine === null ? all.length + 1 : all.indexOf(mine) + 1;
}

// The stairs cross each floor's room flat (its middle and its front side),
// then go on down: these steps are flat
export const FLAT_STEPS = 2;
const STEPS_PER_FLOOR = LEVEL_STEP + FLAT_STEPS;
const OLD_STEPS_PER_FLOOR = OLD_STEP + FLAT_STEPS;

/** A floor's step with every flight whole. */
const wholeStep = (level: number): number => firstFloorAt + Math.min(level, shortFlights) * OLD_STEPS_PER_FLOOR + Math.max(0, level - shortFlights) * STEPS_PER_FLOOR;
/** ... and its height. */
const wholeY = (level: number): number => topY! - Math.min(level, shortFlights) * OLD_STEP - Math.max(0, level - shortFlights) * LEVEL_STEP;

/**
 * Its last floor, at MIN_HUB_Y, when a whole flight more would pass under it:
 * a shorter one goes there instead. Its level, the step of the floor over it
 * and its own step; null where every flight is whole (a floor within
 * NEAR_BOTTOM over MIN_HUB_Y is the last as it is).
 */
function lastFlight(): { level: number; from: number; hub: number } | null {
  if (topY === undefined) return null;
  let level = 1;
  while (level < MAX_LEVELS && wholeY(level) >= MIN_HUB_Y) level++;
  const above = wholeY(level - 1);
  if (level >= MAX_LEVELS || above <= MIN_HUB_Y + NEAR_BOTTOM) return null;
  return { level, from: wholeStep(level - 1), hub: wholeStep(level - 1) + FLAT_STEPS + (above - MIN_HUB_Y) };
}

/** The stair step a hub sits on (the stairs' end at a floor): the first at the bottom of the stairs, each next floor LEVEL_STEP deeper (OLD_STEP for its short flights), the last at MIN_HUB_Y. */
export const hubStep = (level: number): number => {
  const last = lastFlight();
  return last && level === last.level ? last.hub : wholeStep(level);
};

/** True for a step that crosses a floor's room flat (the two after each hub). */
export function isFlatStep(i: number): boolean {
  if (i <= firstFloorAt) return false;
  // (past the floor over a shorter last flight, only the last room is crossed flat)
  const last = lastFlight();
  if (last && i > last.from + FLAT_STEPS) return i > last.hub && i <= last.hub + FLAT_STEPS;
  const past = i - firstFloorAt;
  const short = shortFlights * OLD_STEPS_PER_FLOOR;
  const on = past < short ? past % OLD_STEPS_PER_FLOOR : (past - short) % STEPS_PER_FLOOR;
  return on >= 1 && on <= FLAT_STEPS;
}

/** Runs `fn` (which waits for nothing) with that many short flights: for a mine as it would be. */
function withShortFlights<T>(n: number, fn: () => T): T {
  const now = shortFlights;
  shortFlights = n;
  try {
    return fn();
  } finally {
    shortFlights = now;
  }
}

// The stairs' open cells above each step: the step and 3 more, 4 high (owner:
// 3 was too low, a player hit their head on the way up)
export const STAIR_HEADROOM = 4;

/** How many cells over a step's own one are dug: the stairs 5 high, their flat part across a room 3 (its ceiling). Pure. */
// Near the surface the steps are lower, so ground stays over them: the top of
// a step at least this far under the surface's feet level (game test: the
// first step outside the back door had its top in the grass, and the stairs
// opened a hole to the sky from the top down)
const UNDER_SURFACE = 3;
/**
 * How high above its feet a step is dug (4: 5 high; flat steps 3 high), and
 * lower near the surface (never under 2: 3 high). `feetY`: the step's feet
 * level; without it, the full height.
 */
export const stepHeadroom = (i: number, feetY?: number): number => {
  const full = isFlatStep(i) ? ROOM_HEIGHT - 1 : STAIR_HEADROOM;
  if (feetY === undefined) return full;
  const surface = mineSurfaceY();
  return surface === undefined ? full : capUnderSurface(full, surface, feetY);
};

// A mine whose stairs start this far from its shelter has a way in of its
// own (its entrance building): it's walked to over the land, and its ground
// is its own entrance's
const OWN_ENTRANCE = 16;

// Where its mine starts, read from its place alone (mineRecord sets the
// flights' module state, and this is asked in the middle of work on a past way down)
const mineStart = (): Pick<MineRecord, "start"> | null => {
  const dim = currentDimension();
  const m = getPlaces("mine").find((p) => p.name === MINE_NAME && p.dimension === dim);
  return m ? { start: { x: m.x, y: m.y, z: m.z } } : null;
};

/** True when its mine starts at its own entrance, away from its shelter (its second mine). */
export function ownEntrance(rec: Pick<MineRecord, "start"> | null = mineStart()): boolean {
  const home = shelter();
  return !!rec && (!home || Math.hypot(rec.start.x - home.x, rec.start.z - home.z) > OWN_ENTRANCE);
}

/** The feet level of the surface its stairs start from: its own entrance's, else its shelter's. */
export function mineSurfaceY(rec: Pick<MineRecord, "start"> | null = mineStart()): number | undefined {
  if (rec && ownEntrance(rec)) return rec.start.y;
  return (shelter()?.details?.["start"] as Pos | undefined)?.y;
}

/**
 * Into the top of its mine: by its shelter, or for a mine with its own
 * entrance, over the land to its top step (in its entrance building).
 */
export async function intoMineTop(rec: MineRecord, notByMine = false): Promise<ActionResult> {
  if (!ownEntrance(rec)) return (await import("../actions/building")).walkIntoShelter(notByMine);
  const top = stepAt(rec.start, rec.direction, 0, rec.turns);
  if (bot.entity && bot.entity.position.distanceTo(new Vec3(top.x, top.y, top.z)) <= 2) return ok();
  const { travelToResult } = await import("../actions/movement");
  const far = bot.entity ? bot.entity.position.distanceTo(new Vec3(top.x, top.y, top.z)) : Infinity;
  // (to the way onto its stairs: the top step itself may be shut off from the house)
  const mouth = entranceMouth(rec)[0]!;
  const went = far > 24 ? await travelToResult(() => ({ x: mouth.x, y: mouth.y, z: mouth.z }), { range: 1 }) : await goTo(new pf.goals.GoalNear(mouth.x, mouth.y, mouth.z, 1));
  if (went.ok) await openMouth(rec);
  return went;
}

/**
 * The way onto the top of its stairs in its entrance house (a mine with its
 * own entrance): the cells in front of its top step, feet and head. Pure.
 */
export function entranceMouth(rec: Pick<MineRecord, "start" | "direction" | "turns">): Vec3[] {
  const front = stepAt(rec.start, rec.direction, 0, rec.turns).minus(STEP[rec.direction]);
  return [front, front.offset(0, 1, 0)];
}

// How high over its floor its entrance house is counted
const HOUSE_HIGH = 8;

/** True inside its entrance house (by its place's walls, its floor up), for a mine with its own entrance; never for one by its shelter. */
export function inEntranceHouse(p: Pos, rec: Pick<MineRecord, "start"> | null = mineStart()): boolean {
  if (!rec || !ownEntrance(rec)) return false;
  const s = rec.start;
  return getPlaces("house").some((h) => {
    const w = Number(h.details?.["width"] ?? 0);
    const d = Number(h.details?.["depth"] ?? 0);
    const holds = (q: Pos): boolean => q.x >= h.x && q.x < h.x + w && q.z >= h.z && q.z < h.z + d && q.y >= h.y && q.y <= h.y + HOUSE_HIGH;
    return holds(s) && holds(p);
  });
}

/**
 * The way onto its stairs in its entrance house opened, if something it put
 * there itself (cobblestone, dirt: never a piece of the house) shuts it: a
 * check for openings once walled the top of its stairs off from the house.
 * From in reach of it.
 */
export async function openMouth(rec: MineRecord): Promise<void> {
  if (!ownEntrance(rec) || !bot.entity) return;
  const { breakBlock } = await import("../core/primitives");
  for (const c of [...entranceMouth(rec)].reverse()) {
    const b = bot.blockAt(c);
    if (!b || b.boundingBox !== "block" || !/^(cobblestone|cobbled_deepslate|dirt)$/.test(b.name) || isProtected(c)) continue;
    if (bot.entity.position.distanceTo(c.offset(0.5, 0.5, 0.5)) > 4.5) continue;
    const broke = await breakBlock(c, { allowWithoutHarvest: true });
    console.log(`Mine: the way onto my stairs at ${c} ${broke.ok ? "opened" : `still shut (${broke.detail})`}.`);
  }
}

// Torches enough for a trip down, without coal to make more
const TORCHES_DOWN = 16;
// Less coal than this on it isn't worth a walk to a chest for more
const COAL_WORTH = 8;

/**
 * Coal for its torches down there, from any of its chests at home, its
 * buildings' too: its shelter's chests were full, its coal went into its
 * buildings', and it went down with none, its stairs left dark. Up to the
 * fuel it carries (KEEP.carried), charcoal where there's no coal.
 */
async function coalForTheMine(): Promise<void> {
  const { KEEP } = await import("../core/limits");
  const { fromMyChests } = await import("./tripGear");
  const fuel = (): number => carried(["coal", "charcoal"]);
  if (carried(["torch"]) >= TORCHES_DOWN || KEEP.carried.fuel - fuel() < COAL_WORTH) return;
  const before = fuel();
  for (const name of ["coal", "charcoal"]) if (KEEP.carried.fuel - fuel() >= COAL_WORTH && !isCommandCancelled()) await fromMyChests(name, KEEP.carried.fuel - fuel());
  if (fuel() > before) console.log(`Mine: took ${fuel() - before} coal from my chests for torches down there.`);
}

/** A step's height kept under the surface (`surfaceY`: the surface's feet level), never under 2. Pure. */
export const capUnderSurface = (full: number, surfaceY: number, feetY: number): number => Math.max(2, Math.min(full, surfaceY - UNDER_SURFACE - feetY));

// Stairs are steps 0..the first floor: the exit cell, then one down per step
const stairsToFirstFloor = (): number => firstFloorAt + 1;
// Stairs blocked (water, lava) this deep or deeper: the mine just ends there
const SHALLOWEST_MINE = 3;

export type MineRecord = { start: Pos; direction: DirectionType; stairs: number; branches: number; bottom: Vec3 | null; level: number; arms: Arms; deepest: boolean; turns: Turn[]; tried: Record<string, DirectionType[]>; seals: Pos[]; exhausted: boolean; sidesDone: number; roomsDone: number; sideFrom: number; cavePlugs: Pos[]; floorsDug: FloorsDug; floorArms: Record<string, Arms>; pokesDug?: PokesDug; repairs: Pos[]; blocksShort: number; shortFlights: number; past: Branch[]; reopen: Pos[]; savedAt?: number };

/**
 * A way down it took and then went on from another way: everything dug under
 * it (its stairs, floors, sleeves and pokeholes) is still its mine, for good.
 * As its record was when it went another way.
 */
export type Branch = Pick<MineRecord, "stairs" | "level" | "turns" | "floorsDug" | "floorArms" | "arms" | "pokesDug" | "roomsDone" | "shortFlights" | "cavePlugs" | "sideFrom">;

/** A branch of its record as it is now: what goes on the way it takes now. */
export const branchOf = (rec: MineRecord): Branch => ({ stairs: rec.stairs, level: rec.level, turns: rec.turns, floorsDug: floorsAfter(rec, rec.level), floorArms: { ...rec.floorArms, [String(rec.level)]: armsAt(rec, rec.level) }, arms: rec.arms, pokesDug: rec.pokesDug ?? {}, roomsDone: rec.roomsDone, shortFlights: rec.shortFlights, cavePlugs: rec.cavePlugs, sideFrom: rec.sideFrom });

/** All the ways down of its mine, each as a whole record: the ones it left first, the one it takes now last. Pure. */
export const pathsOf = (rec: MineRecord): MineRecord[] => [...rec.past.map((b) => ({ ...rec, ...b, past: [] })), rec];

/** `fn` over every way down of its mine (each with its own flights), all of it together. */
export function overPaths<T>(rec: MineRecord, fn: (path: MineRecord) => T[]): T[] {
  return pathsOf(rec).flatMap((path) => withShortFlights(path.shortFlights, () => fn(path)));
}

/**
 * What an answer kept for a record goes by. Its save alone doesn't tell: a
 * copy made from it for a look (one of its ways down by itself, its mine as
 * it would be with a way given up) has the same save and other stairs, and
 * what was worked out for the copy would be handed back for its real mine,
 * whose own stairs then look like a cave. Null for a record never saved.
 */
const keptFor = (rec: MineRecord): string | null =>
  rec.savedAt === undefined ? null : `${rec.savedAt} ${rec.stairs} ${rec.level} ${rec.past.length} ${rec.turns.map((t) => `${t.at}${t.dir}`).join(",")}`;

/** What the ways down it went on from add to its mine, worked out once for as long as they stay the same (they rarely change). */
type PastParts = { space: Vec3[]; spaceSet: Set<string>; grid: Map<string, Vec3[]>; own: Set<string>; unknown: Vec3[] };
let pastKept: { key: string; savedAt?: number; parts: PastParts } | null = null;
function pastParts(rec: MineRecord): PastParts {
  // (by the save first: comparing all of them is slow, and it's asked for all the time)
  if (pastKept && rec.savedAt !== undefined && pastKept.savedAt === rec.savedAt) return pastKept.parts;
  const key = JSON.stringify(rec.past);
  if (pastKept?.key === key) {
    pastKept.savedAt = rec.savedAt;
    return pastKept.parts;
  }
  const space: Vec3[] = [];
  const own: string[] = [];
  const keep: Vec3[] = [];
  const walk: Vec3[] = [];
  const passages: Vec3[] = [];
  const kept: Vec3[] = [];
  const unknown: Vec3[] = [];
  for (const path of pathsOf(rec).slice(0, -1)) {
    withShortFlights(path.shortFlights, () => {
      const stairs = mineStairCells(path.start, path.direction, path.stairs, path.level, path.turns, path.sideFrom);
      space.push(...stairs.walk, ...floorsAsDug(path));
      own.push(...[...floorsAsDug(path, 0), ...stairs.walk, ...dugRooms(path).flatMap((l) => nicheCells(path, l))].map((c) => c.toString()));
      keep.push(...stairs.keep);
      walk.push(...stairs.walk);
      const stairFloors = stairFloorCells(path.start, path.direction, path.stairs, path.turns);
      passages.push(...passageCells(path).filter((c) => !stairFloors.has(c.toString())));
      kept.push(...keptOnPath(path));
      unknown.push(...unknownOnPath(path));
    });
  }
  const unique = once(space);
  const parts: PastParts = { space: unique, spaceSet: new Set(unique.map((c) => c.toString())), grid: gridOf(unique).grid, own: new Set(own), unknown };
  // Kept, walked and kept open for good, set once (each save sets only the way it takes now)
  protectCells(keep, "mine past");
  setOwnPassages([...walk, ...passages], "mine past");
  setKeptOpen(kept, true);
  pastKept = { key, savedAt: rec.savedAt, parts };
  console.log(`Mine: worked out the ${rec.past.length} ways down I went on from.`);
  return parts;
}

/** `fn`, with a log line when it took long (what over its whole mine freezes the bot). */
function timed<T>(what: string, fn: () => T): T {
  const t = performance.now();
  const out = fn();
  const ms = performance.now() - t;
  if (ms > SLOW_MS) console.log(`Mine: ${what} took ${Math.round(ms)} ms.`);
  return out;
}
const SLOW_MS = 100;

/**
 * A set with another one it reads through (the ways down it went on from,
 * kept apart: not copied every time). Never a subclass of Set: the runtime
 * spreads a real Set by its own cells once that code runs often, without
 * asking its iterator, and `[...joined]` then came back without the other
 * set (its old stairs looked like a cave).
 */
export class JoinedSet implements Set<string> {
  private readonly base: Set<string>;
  readonly [Symbol.toStringTag] = "JoinedSet";
  constructor(base: Iterable<string>, private readonly also: ReadonlySet<string>) {
    this.base = new Set(base);
  }
  has(k: string): boolean {
    return this.base.has(k) || this.also.has(k);
  }
  add(k: string): this {
    this.base.add(k);
    return this;
  }
  get size(): number {
    return this.base.size + this.also.size;
  }
  *[Symbol.iterator](): SetIterator<string> {
    yield* this.base;
    for (const k of this.also) if (!this.base.has(k)) yield k;
  }
  values(): SetIterator<string> {
    return this[Symbol.iterator]();
  }
  keys(): SetIterator<string> {
    return this[Symbol.iterator]();
  }
  *entries(): SetIterator<[string, string]> {
    for (const k of this) yield [k, k];
  }
  forEach(fn: (value: string, value2: string, set: Set<string>) => void, thisArg?: unknown): void {
    for (const k of this) fn.call(thisArg, k, k, this);
  }
  // (it only grows: the other set isn't its own to take from)
  delete(): boolean {
    throw new Error("a joined set only grows");
  }
  clear(): void {
    throw new Error("a joined set only grows");
  }
  private whole(): Set<string> {
    return new Set(this);
  }
  union<U>(other: ReadonlySetLike<U>): Set<string | U> {
    return this.whole().union(other);
  }
  intersection<U>(other: ReadonlySetLike<U>): Set<string & U> {
    return this.whole().intersection(other);
  }
  difference<U>(other: ReadonlySetLike<U>): Set<string> {
    return this.whole().difference(other);
  }
  symmetricDifference<U>(other: ReadonlySetLike<U>): Set<string | U> {
    return this.whole().symmetricDifference(other);
  }
  isSubsetOf(other: ReadonlySetLike<unknown>): boolean {
    return this.whole().isSubsetOf(other);
  }
  isSupersetOf(other: ReadonlySetLike<unknown>): boolean {
    return this.whole().isSupersetOf(other);
  }
  isDisjointFrom(other: ReadonlySetLike<unknown>): boolean {
    return this.whole().isDisjointFrom(other);
  }
}

/** Each cell once. Pure. */
const once = (cells: Vec3[]): Vec3[] => {
  const seen = new Set<string>();
  return cells.filter((c) => {
    const k = c.toString();
    return seen.has(k) ? false : (seen.add(k), true);
  });
};

/** How far each sleeve of a floor was dug, by floor (its level). */
export type FloorsDug = Record<string, Record<ArmName, number>>;

/**
 * True for a block that has fallen into (or grown into) a step's walking
 * space and must be dug out: solid, natural (gravel, sand, stone, dirt),
 * never its own paving (a stair block sits in the step it paves: the review
 * found every trip dug the paving out again) nor anything else built. Pure.
 */
// Blocks it puts down itself (plugs, a block under its feet to get up a
// step, floor patches): in a step's walking space they make a step 2 high,
// which no one can walk up (owner's screenshot); dug out like fallen gravel
const OWN_FILLERS = new Set(["cobblestone", "cobbled_deepslate", "dirt", "stone", "smooth_stone"]);

// Paving its stairs with stair blocks is off: a stair block in a step broke
// the walk up and down them (the path search ran out of time on them, and it
// dug ways of its own beside its stairs). Stair blocks already laid are taken
// up when it looks after its stairs; the milestone and the action stay
export const PAVING = false;

export function fillsStep(b: { name: string; boundingBox: string } | null): boolean {
  if (b !== null && !PAVING && b.name === "cobblestone_stairs") return true; // laid by its paving: taken up
  return b !== null && b.boundingBox === "block" && !b.name.endsWith("_stairs") && (isNatural(b.name) || OWN_FILLERS.has(b.name));
}

/** True when water or lava touches `p`, a block with water in it too (a block there is a plug: left in). */
const holdsBackLiquid = (p: Vec3, at: (p: Vec3) => { name: string; getProperties?: () => Record<string, unknown> } | null = (c) => bot.blockAt(c)): boolean =>
  [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].some(([x, y, z]) => {
    const b = at(p.offset(x!, y!, z!));
    return /^(water|lava)$/.test(b?.name ?? "") || hasWaterIn(b);
  });

/**
 * The walking space of the steps just above `feet` on its stairs that's
 * filled (a block it put there, gravel fallen in), not holding back water:
 * what makes a step too high to walk up.
 */
function blockedStepCells(feet: Vec3): Vec3[] {
  const rec = mineRecord();
  if (!rec) return [];
  const i = nearestStairStep(feet, rec.start, rec.direction, rec.stairs, rec.turns);
  if (i === null) return [];
  const out: Vec3[] = [];
  for (let j = Math.max(1, i - 2); j <= i; j++) {
    const s = stepAt(rec.start, rec.direction, j, rec.turns);
    for (let dy = 0; dy < stepHeadroom(j, s.y); dy++) {
      const c = s.offset(0, dy, 0);
      if (fillsStep(bot.blockAt(c)) && !holdsBackLiquid(c)) out.push(c);
    }
  }
  return out;
}

/**
 * The hub of its mine nearest `pos` in height (where the tunnels leave the
 * stairs): the place for a table or a furnace in the mine, beside the
 * tunnels, never in the stairs. Null without a mine.
 */
export function nearestMineHub(pos: Pos): Vec3 | null {
  const rec = mineRecord();
  if (!rec) return null;
  let best: Vec3 | null = null;
  for (let level = 0; level <= rec.level; level++) {
    if (hubStep(level) >= rec.stairs) break; // not dug down to yet (review: off by one)
    const hub = stepAt(rec.start, rec.direction, hubStep(level), rec.turns);
    if (!best || Math.abs(hub.y - pos.y) < Math.abs(best.y - pos.y)) best = hub;
  }
  return best;
}

/**
 * The floor whose tunnels are at height `y` (feet within 2 of its room's
 * floor, a dug floor only), or null on the stairs between floors.
 */
export function floorAtHeight(rec: { start: Pos; direction: DirectionType; stairs: number; level: number; turns: Turn[] }, y: number): number | null {
  for (let l = 0; l <= rec.level && hubStep(l) < rec.stairs; l++) {
    if (Math.abs(stepAt(rec.start, rec.direction, hubStep(l), rec.turns).y - Math.floor(y)) <= 2) return l;
  }
  return null;
}

/** A floor of its mine: a way down that leads to it, and its number there. */
export type MineFloor = { path: MineRecord; level: number; hub: Vec3 };

/**
 * Every floor of its mine, each once, the deepest first. It's one mine:
 * whichever of its stairs led to a floor, it's a floor of it. Pure over the record.
 */
export function mineFloors(rec: MineRecord): MineFloor[] {
  const out = new Map<string, MineFloor>();
  // (a floor two ways share: by the way it takes now, which knows it best)
  for (const path of [...pathsOf(rec)].reverse()) {
    withShortFlights(path.shortFlights, () => {
      for (const level of dugRooms(path)) {
        const hub = stepAt(path.start, path.direction, hubStep(level), path.turns);
        if (!out.has(hub.toString())) out.set(hub.toString(), { path, level, hub });
      }
    });
  }
  return [...out.values()].sort((a, b) => a.hub.y - b.hub.y);
}

/** Count dug rooms across all stairways, including those left behind on a higher fork. */
export function needsNewMine(rec: MineRecord): boolean {
  return rec.exhausted || mineFloors(rec).filter(({ hub }) => hub.y <= MIN_HUB_Y + NEAR_BOTTOM).length > STOP_COLLECTING.mineBottomRooms;
}

/** The floor whose room is at `hub`, as its record has it now. */
const floorNow = (hub: Vec3): MineFloor | null => {
  const rec = mineRecord();
  return rec ? (mineFloors(rec).find((f) => f.hub.equals(hub)) ?? null) : null;
};

/** The way its stairs come into a floor. */
const arriveAt = (f: MineFloor): DirectionType => withShortFlights(f.path.shortFlights, () => dirAt(f.path.direction, hubStep(f.level), f.path.turns));

/** What all its stairs walk through, as Vec3 strings. */
export const allStairs = (rec: MineRecord): Set<string> =>
  new Set(overPaths(rec, (p) => stairWalk(p.start, p.direction, p.stairs, p.turns)).map((c) => c.toString()));

/** The floor of its mine whose tunnels `pos` is in (by height, then the nearest at that height), or null between floors. */
export function floorHolding(rec: MineRecord, pos: Pos, destination?: Vec3): MineFloor | null {
  const at = mineFloors(rec).filter((f) => Math.abs(f.hub.y - Math.floor(pos.y)) <= 2);
  if (at.length < 2) return at[0] ?? null;
  // At a crossing the same step belongs to both floors. Going up to the
  // fork in the stairs and down again would lead back to this very step.
  if (destination && destination.y === Math.floor(pos.y)) {
    const target = at.find((f) => f.hub.equals(destination));
    if (target) {
      const { path, level, hub } = target;
      const feet = new Vec3(pos.x, pos.y, pos.z).floored();
      const cells = floorCells(hub, arriveAt(target), level, true, sleevesKnown(path, level) ?? NO_SLEEVES,
        (arm, k, sd) => pokeDug(path, level, arm, k, sd) ?? 0);
      if (cells.some((c) => c.equals(feet))) return target;
    }
  }
  // (in a floor's room it's that floor, though another's sleeve may reach there)
  const room = at.find((f) => Math.hypot(f.hub.x - pos.x, f.hub.z - pos.z) <= IN_ROOM);
  if (room) return room;
  const here = new Vec3(pos.x, pos.y, pos.z);
  const off = (f: MineFloor): number =>
    withShortFlights(f.path.shortFlights, () => floorsAsDug(f.path, 0).reduce((n, c) => (Math.abs(c.y - f.hub.y) <= 3 ? Math.min(n, c.distanceTo(here)) : n), Infinity));
  return at.map((f) => ({ f, d: off(f) })).sort((a, b) => a.d - b.d)[0]!.f;
}

/**
 * The step of its mine's stairs nearest `pos` (the way up from wherever it
 * is in its mine), or null without a mine. Pure over the record.
 */
export function nearestStairStep(pos: Pos, start: Pos, dir: DirectionType, stairs: number, turns: Turn[] = []): number | null {
  let best: number | null = null;
  let bestD = Infinity;
  for (let i = 0; i < stairs; i++) {
    const s = stepAt(start, dir, i, turns);
    const d = Math.hypot(s.x - pos.x, s.y - pos.y, s.z - pos.z);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}

/**
 * Work up top starting from down in its mine (fields, food, the shelter):
 * up its own stairs first, never a new way dug up through the rock (game
 * tests: to a field, and out for food, it tunnelled its own way up). Best
 * effort; nothing when it's not below its home.
 */
export async function upFromTheMine(): Promise<void> {
  if (downInTheMine()) await climbMineStairs();
}

/** True down in its mine: below its home, and not out in the open there (that's not its mine). */
export function downInTheMine(): boolean {
  const home = shelter();
  // (under its own entrance's ground, for a mine that has one)
  const top = ownEntrance() ? mineStart()?.start.y : home?.y;
  return top !== undefined && !!bot.entity && bot.entity.position.y < top - 3 && minePlace(bot.entity.position)?.where !== "out";
}

/** A floor's room or a sleeve it dug: its cell that's closest to dig to, and how many blocks of tunnel that is. */
export type MineArea = { cell: Vec3; area: string; length: number };

/**
 * The places of its mine it can dig its way to, the least digging first: for
 * each floor's room and each sleeve it dug, the cell that's closest to dig
 * to. By its record, so wherever it is and whether they're loaded or not;
 * never a sleeve that's only planned, a pokehole, or where something stands
 * (`free`: what's loaded and can't be stood in isn't). Pure over `free`.
 */
export function areasByDigging(rec: MineRecord, from: Pos, free: (c: Vec3) => boolean = () => true): MineArea[] {
  const out: MineArea[] = [];
  const closest = (cells: Vec3[], area: string): void => {
    let best: MineArea | null = null;
    for (const cell of cells) {
      const length = tunnelLength(from, cell);
      if ((best === null || length < best.length) && free(cell)) best = { cell, area, length };
    }
    if (best) out.push(best);
  };
  for (const { path, level, hub } of mineFloors(rec)) {
    withShortFlights(path.shortFlights, () => {
      const arrive = dirAt(path.direction, hubStep(level), path.turns);
      const taken = new Set([floorTableSpot(hub, arrive), floorFurnaceSpot(hub, arrive)].map((c) => c.toString()));
      const room = ROOM_CELLS.map(([a, b]) => hub.plus(STEP[RIGHT[arrive]].scaled(a)).plus(STEP[arrive].scaled(b)));
      closest(room.filter((c) => !taken.has(c.toString())), `the ${floorName(level, path)}'s room`);
      const dug = sleevesKnown(path, level) ?? NO_SLEEVES;
      for (const arm of ARMS) {
        const base = sleeveBase(hub, arrive, arm);
        const way = STEP[armDirection(arm, arrive)];
        closest(Array.from({ length: dug[arm] }, (_, k) => base.plus(way.scaled(k + 1))), `the ${floorName(level, path)}'s ${arm} sleeve`);
      }
    });
  }
  return out.sort((a, b) => a.length - b.length);
}

// How long it tries to walk up out of a cave before it digs to its mine
const UP_MS = 90_000;
// ... and after one that found none, not again for this long: straight to digging
const UP_AGAIN_MS = 10 * 60_000;
let upFailedAt = 0;

// Areas of its mine it tries to dig to in one go (water, lava or something
// built can be in the way of the closest)
const AREAS_TRIED = 3;

/**
 * Trapped under ground off its mine (a cave it fell into, or where a task
 * cut it off): to the closest part of it, a floor's room or a sleeve it dug,
 * walking if it can, else digging its way there, however far; then the
 * tunnel it dug is closed behind it. Home is up its own stairs from there,
 * never a way of its own. Out in the open, or where it can walk out: in by
 * its door, never a tunnel in from outside. True when it's in its mine (or
 * its shelter).
 */
export async function backToMyMine(): Promise<boolean> {
  const rec = mineRecord();
  if (!rec || rec.stairs < 2 || !bot.entity) return false;
  const here = bot.entity.position;
  const place = minePlace(here);
  if (place && place.where !== "out" && place.off <= BY_MY_MINE) return true;
  if (!isTrapped(here)) return (await intoMineTop(rec, true)).ok;
  // The offshore passage can be many chunks longer than the search
  // for open sky. Its exit is on shore, far from the home mine.
  if (getMemory().endgame && !byMyStairs(here)) {
    const { inStrongholdApproach, backToShore } = await import("./endgame/stronghold");
    if (inStrongholdApproach(true)) return (await backToShore()) && (await intoMineTop(rec, true)).ok;
  }
  // Whatever way it came down, a tunnel it dug or a cave it fell into, is still there: up it first, with
  // pillars where the way goes up more than it climbs (a fall of 4 blocks into a cave was "trapped",
  // and it dug 70 blocks of its own to its mine with the surface 30 blocks over it)
  const home = shelter();
  if (home && Date.now() - upFailedAt > UP_AGAIN_MS) {
    const up = await pathing.withRules({ allow1by1towers: true }, () => goTo(new pf.goals.GoalNear(home.x, home.y, home.z, 3), { timeoutMs: UP_MS }));
    if (up.ok) return !isCommandCancelled();
    if (isCommandCancelled()) return false;
    // (not tried again for a while: every task that cut in waited the whole walk out once more)
    upFailedAt = Date.now();
    console.log(`Mine: no way up the way I came (${describeFailure(up)}); checking where I can get back into my mine.`);
  }
  const tried = new Set<string>();
  const closest = (): MineArea | undefined => areasToDigTo(rec).find((a) => !tried.has(a.area));
  const first = closest();
  if (!first) return false;
  console.log(`Mine: from ${bot.entity.position.floored()} to the closest part of my mine, ${first.area} at ${first.cell} (${first.length} blocks to dig).`);
  // A walk only to what's loaded: to anything else it'd be a search for nothing
  if (bot.blockAt(first.cell) !== null) {
    const walked = await pathing.withRules({ digCost: 100 }, () => goTo(new pf.goals.GoalNear(first.cell.x, first.cell.y, first.cell.z, 1)));
    // (its way may have dug through to the cave it was in: closed behind it
    // like a dug one, or the cave's mobs came into its mine that way)
    if (walked.ok) {
      await closeBehind(first.cell);
      return !isCommandCancelled();
    }
  }
  if (isCommandCancelled()) return false;
  if (toolTier("pickaxe") < TIER.wooden) await fromBag("stone_pickaxe");
  // Where it got to, another part may be the closest; one it couldn't dig
  // to (water, lava or something built in the way) isn't tried again now
  for (let to = closest(); to && tried.size < AREAS_TRIED && !isCommandCancelled(); to = closest()) {
    if (tried.size > 0) console.log(`Mine: something's in the way; to the next closest, ${to.area} at ${to.cell} (${to.length} blocks to dig).`);
    tried.add(to.area);
    if (await dugTo(to)) {
      await closeBehind(to.cell);
      return !isCommandCancelled();
    }
  }
  return false;
}

/** The parts of its mine it can dig to from where it stands, the least digging first. */
function areasToDigTo(rec: MineRecord): MineArea[] {
  const here = bot.entity.position.floored();
  const open = (c: Vec3): boolean => bot.blockAt(c)?.boundingBox === "empty" && bot.blockAt(c.offset(0, -1, 0))?.boundingBox === "block";
  // Loaded, it must be one it can stand in; not loaded, its record says so
  const areas = areasByDigging(rec, here, (c) => bot.blockAt(c) === null || open(c));
  if (areas.length > 0) return areas;
  // No floor dug yet: its stairs (else never: their walls are kept, and a
  // tunnel stops at them)
  const stair = mineStairCells(rec.start, rec.direction, rec.stairs, rec.level, rec.turns, rec.sideFrom)
    .walk.filter(open)
    .sort((a, b) => tunnelLength(here, a) - tunnelLength(here, b))[0];
  return stair ? [{ cell: stair, area: "my stairs", length: tunnelLength(here, stair) }] : [];
}

/** Digs its way to a part of its mine; a walk in its own tunnel that fails ends it, like anything in the way. */
async function dugTo(to: MineArea): Promise<boolean> {
  const { tunnelTo } = await import("../actions/digging");
  try {
    return await tunnelTo(to.cell, to.area.replace(/^the /, ""));
  } catch (error) {
    if (!(error instanceof ActionError)) throw error;
    console.log(`Mine: digging to ${to.area} ended: ${explain(error)}.`);
    return false;
  }
}

// How far round where its tunnel came in its mine is closed again: a
// staircase down into a sleeve opens its roof for a few blocks
const CLOSE_BEHIND = 5;
// How near where it came back in an opening counts as its way in
const WAY_IN = 3;

/**
 * In from the tunnel it dug to `cell` of its mine, and where it came in
 * closed behind it, like any opening into a cave: the cave it was in stays
 * out of its mine.
 */
async function closeBehind(cell: Vec3): Promise<void> {
  if (isCommandCancelled()) return;
  if (!(await pathing.withRules({ digCost: 100 }, () => goTo(new pf.goals.GoalBlock(cell.x, cell.y, cell.z)))).ok) return;
  const rec = mineRecord();
  if (!rec) return;
  const own = ownCellsForRooms(rec);
  const near = mineSpace(rec).filter((c) => c.distanceTo(cell) <= CLOSE_BEHIND);
  const open = (p: Pos): boolean => {
    const b = bot.blockAt(new Vec3(p.x, p.y, p.z));
    return b !== null && b.boundingBox === "empty" && !/water|lava|torch/.test(b.name);
  };
  const all = notKept(caveOpenings(near, own, open));
  // (and the way it came in by, however narrow, right where it joins its
  // mine: left open, it was a way between the caves and its floors that
  // walks took, into the caves' mobs)
  const wayIn = all.filter((h) => new Vec3(h.x, h.y, h.z).distanceTo(cell) <= WAY_IN);
  const big = bigCaveOpenings(all, own);
  const holes = [...big, ...wayIn.filter((h) => !big.some((b) => b.x === h.x && b.y === h.y && b.z === h.z))];
  if (holes.length === 0 || tooManyOpenings(holes.length, `where I dug back into my mine at ${cell}`, PLUGS_AT_ONCE)) return;
  await plugCave(holes, ownNow(), `where I dug back into my mine at ${cell}`);
}

/**
 * True when `p` is under ground off its mine with no way to walk out. Far
 * from its stairs a long walk out counts as one too (a big cave, the tunnel
 * it dug down to a stronghold): no tunnel home across the world from those.
 */
export function isTrapped(p: Vec3): boolean {
  const at = minePlace(p);
  if (at?.where !== "under" || at.off <= BY_MY_MINE) return false;
  return byMyStairs(p) || !wayToOpenSky(p, undefined, LONG_WAY_OUT.steps, LONG_WAY_OUT.cells);
}

/** True when `p` is down by its mine's stairs (within reach of its tunnels), where home is only up those stairs. */
export function byMyStairs(p: Vec3): boolean {
  const rec = mineRecord();
  if (!rec || rec.stairs < 2) return false;
  const i = nearestStairStep(p, rec.start, rec.direction, rec.stairs, rec.turns);
  return i !== null && stepAt(rec.start, rec.direction, i, rec.turns).distanceTo(p) <= ARM_LENGTH + 8;
}

/**
 * Where it is, as its mine goes: `in` a cell of it (a stair, a room, a
 * sleeve or pokehole it dug), `under` ground somewhere else with no way to
 * walk out, or `out`: in the open or a few steps from it (a cave's mouth),
 * however low, or up over the mine's top. `off`: how far its nearest cell is.
 */
export type MinePlace = { where: "in" | "under" | "out"; off: number };

/** Where `p` (its feet) is, as its mine goes; null without a mine. Everything that asks whether it's down in its mine asks this. */
export function minePlace(p: Vec3): MinePlace | null {
  const rec = mineRecord();
  if (!rec || rec.stairs < 2) return null;
  const feet = p.floored();
  const { cells, own, grids } = spaceGrid(rec);
  if (own.has(feet.toString())) return { where: "in", off: 0 };
  // Measure block to block. At the centre of a block two steps east of a
  // tunnel, the bot is more than two blocks from the tunnel's west edge.
  // The nearest of it: by the grid round it first, all of it only when that's empty
  let off = Infinity;
  const g = (n: number): number => Math.floor(n / GRID);
  for (let dx = -1; dx <= 1; dx++)
    for (let dy = -1; dy <= 1; dy++)
      for (let dz = -1; dz <= 1; dz++) for (const grid of grids) for (const c of grid.get(`${g(p.x) + dx},${g(p.y) + dy},${g(p.z) + dz}`) ?? []) off = Math.min(off, c.distanceTo(feet));
  if (off > GRID) for (const c of cells) off = Math.min(off, c.distanceTo(feet));
  return { where: p.y <= rec.start.y - 3 && shutUnderground(feet) ? "under" : "out", off };
}

// A few steps off its mine (the hole of an ore, a small cave) it's still there
const JUST_OFF = 3;

/**
 * Where in its mine `p` (its feet) is, in words: which floor and whether
 * it's in its room or which tunnel, or between which floors on its stairs.
 * From its record. Null when it isn't in it, or right beside it under ground.
 */
export function whereInMine(p: Vec3): string | null {
  const rec = mineRecord();
  if (!rec || rec.stairs < 2) return null;
  const feet = p.floored();
  const best = pathBy(rec, feet);
  if (!best || best.off > JUST_OFF || (best.off > 0 && !shutUnderground(feet))) return null;
  const { path, cell, off } = best;
  return `${withShortFlights(path.shortFlights, () => partOfMine(path, cell))}${off > 0 ? ", just beside it" : ""}`;
}

/**
 * The way down of its mine `feet` is on or nearest (the one it takes now
 * where it's on both), with its nearest cell and how far that is. Pure over
 * the record.
 */
export function pathBy(rec: MineRecord, feet: Vec3): { path: MineRecord; cell: Vec3; off: number } | null {
  let best: { path: MineRecord; cell: Vec3; off: number } | null = null;
  for (const path of [...pathsOf(rec)].reverse()) {
    for (const c of withShortFlights(path.shortFlights, () => [...mineStairCells(path.start, path.direction, path.stairs, path.level, path.turns, path.sideFrom).walk, ...floorsAsDug(path)])) {
      const d = c.distanceTo(feet);
      if (!best || d < best.off) best = { path, cell: c, off: d };
    }
  }
  return best;
}

/** The last step two ways down of its mine share (each with its own flights). Pure. */
export function waysMeet(a: MineRecord, b: MineRecord): number {
  const n = Math.min(a.stairs, b.stairs);
  const steps = (r: MineRecord): string[] => withShortFlights(r.shortFlights, () => Array.from({ length: n }, (_, i) => stepAt(r.start, r.direction, i, r.turns).toString()));
  const [sa, sb] = [steps(a), steps(b)];
  let i = 0;
  while (i + 1 < n && sa[i + 1] === sb[i + 1]) i++;
  return i;
}

/** Which part of its mine a cell of it is, in words. Pure over the record. */
export function partOfMine(rec: MineRecord, cell: Vec3): string {
  const along = (a: Vec3, way: Vec3): number => a.x * way.x + a.z * way.z;
  for (const level of dugRooms(rec)) {
    const hub = roomAt(rec, level);
    if (cell.y < hub.y || cell.y >= hub.y + ROOM_HEIGHT) continue;
    const arrive = dirAt(rec.direction, hubStep(level), rec.turns);
    const floor = `on ${floorName(level, rec)} of my mine`;
    if (ROOM_CELLS.some(([a, b]) => roomCell(hub, arrive, [a, b]).offset(0, cell.y - hub.y, 0).equals(cell))) return `${floor}, in its room`;
    const sleeves = sleevesKnown(rec, level);
    const arms = ARMS.map((arm) => {
      const way = armDirection(arm, arrive);
      const from = cell.minus(sleeveBase(hub, arrive, arm));
      return { way, k: along(from, STEP[way]), side: Math.abs(along(from, STEP[RIGHT[way]])), long: sleeves?.[arm] ?? 0 };
    }).filter((a) => a.k >= 1 && a.k <= a.long);
    const sleeve = arms.find((a) => a.side === 0);
    if (sleeve) return `${floor}, ${sleeve.k} block${sleeve.k === 1 ? "" : "s"} down its ${sleeve.way} tunnel`;
    const poke = arms.find((a) => a.side <= POKE_LENGTH && a.k % POKE_EVERY === 0);
    if (poke) return `${floor}, in a side hole ${poke.k} blocks down its ${poke.way} tunnel`;
  }
  const step = nearestStairStep(cell, rec.start, rec.direction, rec.stairs, rec.turns) ?? 0;
  const below = dugRooms(rec).find((l) => hubStep(l) >= step);
  if (below === undefined) return `on my mine's stairs, under ${floorName(rec.level, rec)}`;
  return below === 0 ? `on my mine's stairs down to ${floorName(0, rec)}` : `on my mine's stairs, between ${floorName(below - 1, rec)} and ${floorName(below, rec)}`;
}

/** True when `p` is down in its mine or under ground by its stairs (not up at its top). */
export function downInMyMine(p: Vec3): boolean {
  const rec = mineRecord();
  if (!rec || p.y > rec.start.y - 3) return false;
  const where = minePlace(p)?.where;
  return where === "in" || (where === "under" && byMyStairs(p));
}

/**
 * A trip to its mine: on from when it sets out for the mine (what comes
 * before isn't watched), and whether it's been in it. It ends with the task
 * it belongs to: one still winding down after it was stopped is no trip.
 * `errands`: what it's fetching or putting away on purpose right now (home's
 * chests, blocks from outside): it isn't lost meanwhile, wherever that is.
 */
export type MineTrip = { on: boolean; beenIn: boolean; signal: AbortSignal | undefined; errands: number };
let trip: MineTrip | null = null;

/** The trip to its mine it's on (managers/lostWatch), or null. */
export const miningTrip = (): MineTrip | null => (trip?.on && !trip.signal?.aborted ? trip : null);

/** Runs `job` as a trip to its mine (one can start another: stone for a pickaxe). */
async function asTrip<T>(job: (mine: MineTrip) => Promise<T>): Promise<T> {
  const outer = trip;
  const mine: MineTrip = { on: false, beenIn: false, signal: currentSignal(), errands: 0 };
  trip = mine;
  try {
    return await job(mine);
  } finally {
    if (trip === mine) trip = outer;
  }
}

/** A trip down its mine to floor `level`'s room, then `job` there: like its other trips, from its stairs, fit for it, and watched. */
export async function tripToFloor(level: number, job: () => Promise<ActionResult>, path?: MineRecord): Promise<ActionResult> {
  return asTrip(async (mine) => {
    const cant = await startOfTrip(mine);
    if (cant) return cant;
    const fit = fitForTheMine(bot.health, foodPoints());
    if (!fit.ok) return fit;
    mine.beenIn = minePlace(bot.entity.position)?.where === "in";
    mine.on = true;
    const there = await goToRoom(level, undefined, path);
    return there.ok ? job() : there;
  });
}

/** Runs something a trip does away from its mine on purpose (see MineTrip). */
export async function onErrand<T>(fn: () => Promise<T>): Promise<T> {
  const mine = trip;
  if (mine) mine.errands++;
  try {
    return await fn();
  } finally {
    if (mine) mine.errands--;
    // Out of its mine for that: the way back isn't being lost, as the way there wasn't
    if (mine && bot.entity && minePlace(bot.entity.position)?.where === "out") mine.beenIn = false;
  }
}

// This near one of its mine's cells it just walks on (an ore's hole, a step to the side)
const BY_MY_MINE = 2;

/**
 * A trip starts from a known place: under ground off its mine (a cave it
 * fell into, or where a task cut it off), back to its stairs first, before
 * anything walks on from there. Out in the open it goes in by its door
 * (goToStep). Null when it can start, else why it can't.
 */
async function startOfTrip(mine: MineTrip): Promise<ActionResult | null> {
  if (!bot.entity) return fail("disconnected", "no body");
  const at = minePlace(bot.entity.position);
  if (at?.where === "under" && at.off > BY_MY_MINE) {
    console.log(`Mine: starting ${Math.round(at.off)} blocks off my mine, at ${bot.entity.position.floored()}; back to its stairs first.`);
    const back = await backToMyStairs();
    if (!back.ok) return wasStopped(back) ? back : fail("not_ready", `I can't get back to my mine's stairs from here (${back.detail})`);
  }
  mine.beenIn = minePlace(bot.entity.position)?.where === "in";
  mine.on = true;
  return null;
}

/** Back to its stairs from wherever it got to: through rock to the nearest part of its mine, or from the open in by its door; then along it. */
export async function backToMyStairs(): Promise<ActionResult> {
  const rec = mineRecord();
  if (!rec) return fail("not_found", "no mine yet");
  const at = minePlace(bot.entity.position);
  if (at && (at.where === "out" || at.off > BY_MY_MINE) && !(await backToMyMine())) {
    return isCommandCancelled() ? fail("aborted", "stopped") : fail("unreachable", "I can't get back to my mine from here");
  }
  const here = bot.entity.position;
  // In by its door: on to the top of its stairs
  if (here.y > rec.start.y - 3) return goToStep(stepAt(rec.start, rec.direction, 1, rec.turns));
  const way = pathBy(rec, here.floored())?.path ?? rec;
  const i = withShortFlights(way.shortFlights, () => {
    const floor = floorAtHeight(way, here.y);
    return floor !== null ? hubStep(floor) : nearestStairStep(here, way.start, way.direction, way.stairs, way.turns);
  });
  return i === null ? ok() : goToStep(stepAt(way.start, way.direction, i, way.turns));
}

/**
 * Up its mine's stairs from down in its mine: to the nearest step, then up
 * them to the top (the shelter's back door). True when it got to the top.
 * A plain walk home from deep down digs straight up through the rock instead
 * of taking the stairs.
 */
export async function climbMineStairs(): Promise<boolean> {
  const rec = mineRecord();
  if (!rec || rec.stairs < 2) return false;
  let here = bot.entity.position;
  // Only from down in its mine, near it (never from out in the open, however low)
  if (here.y > rec.start.y - 3 || minePlace(here)?.where === "out") return false;
  // Off its mine (trapped in a cave): to its closest part first
  if (isTrapped(here)) {
    if (!(await backToMyMine())) return false;
    here = bot.entity.position;
  }
  // On a way down it went on from: up that one first, along its own mine,
  // to where it meets the way it takes now (the steps and floors below are
  // only the current way's: a staircase dug up from there toward them went
  // through rock)
  const by = pathBy(rec, here.floored());
  if (by && by.path !== rec && by.off <= JUST_OFF) {
    const meet = waysMeet(by.path, rec);
    console.log(`Home by my mine's stairs: up the way down I went on from, to step ${meet}.`);
    if (!(await goToStep(stepAt(rec.start, rec.direction, meet, rec.turns))).ok) return false;
    here = bot.entity.position;
  }
  // On one of its floors (in its tunnels), the way to the stairs is that
  // floor's room, along its own tunnels (owner: from a sleeve's far end
  // under the shelter it took the nearest step in a straight line, 30
  // blocks up through solid rock, and dug its own shaft up to it)
  const floorHere = floorAtHeight(rec, here.y);
  const i = floorHere !== null ? hubStep(floorHere) : nearestStairStep(here, rec.start, rec.direction, rec.stairs, rec.turns);
  if (i === null) return false;
  // Near its stairs (an arm's length from a step), wherever they've got to
  // (review: deep levels are over 96 blocks from the top across)
  if (stepAt(rec.start, rec.direction, i, rec.turns).distanceTo(here) > ARM_LENGTH + 8) return false;
  const step = standAt(stepAt(rec.start, rec.direction, i, rec.turns));
  console.log(`Home by my mine's stairs: from step ${i} up.`);
  // Stuck on the way (a step too high to jump: game test, a block it placed
  // in its stairs left a 2-high step and every walk had no path), it puts a
  // block under itself, jumps and tries again (owner)
  let unsticks = 0;
  const MAX_UNSTICKS = 8;
  let openedWayIn = false;
  const { walk } = mineStairCells(rec.start, rec.direction, rec.stairs, rec.level, rec.turns, rec.sideFrom);
  const walkSet = new Set(walk.map((c) => c.toString()));
  const onMyStairs = (): boolean => walkSet.has(bot.entity.position.floored().toString());
  // Along its tunnels and up its stairs, never a new way dug: digging is
  // made too dear to choose (only if there's no other way at all)
  const walkNoDig = (g: InstanceType<typeof pf.goals.GoalNear>) => pathing.withRules({ digCost: 100 }, () => goTo(g));
  // Its stairs put back as planned when the way up is broken (owner), once
  let restored = false;
  // Lost off its tunnels (a cave it fought in): to the nearest of its own
  // tunnel cells first, then on along them, never a way of its own through
  // the rock toward home
  let regained = false;
  let dugUp = false;
  while (!(await walkNoDig(new pf.goals.GoalNear(step.x, step.y, step.z, 1))).ok) {
    if (isCommandCancelled()) return false;
    // Fallen below its tunnels (into a cave, down a shaft): a staircase dug
    // up from where it is, diagonally like its own stairs, to the nearest of
    // its tunnel cells above; a pillar under itself only if that fails
    const feet = bot.entity.position;
    if (!onMyStairs() && step.y - feet.y >= 2) {
      if (!dugUp) {
        dugUp = true;
        if (isTrapped(feet)) {
          if (await backToMyMine()) continue;
          return false;
        }
        const target = tunnelCellAbove(rec, walk, feet) ?? step;
        console.log(`Mine: fallen below my tunnels at ${feet.floored()}; digging a staircase up to ${target}.`);
        const { tunnelTo } = await import("../actions/digging");
        if (await tunnelTo(target, "my mine's tunnels")) continue;
      }
      if (Math.hypot(step.x + 0.5 - feet.x, step.z + 0.5 - feet.z) <= 2.5 && unsticks < MAX_UNSTICKS) {
        unsticks++;
        if (await unstickOnStairs()) continue;
      }
    }
    if (!regained && !onMyStairs()) {
      regained = true;
      if (await backToMyTunnels(rec, walk)) continue;
    }
    if (!restored) {
      restored = true;
      if (await restoreStairsUp()) return true;
      continue;
    }
    // Off its stairs (in a cave beside them): a way in through their wall,
    // once; building itself up out there does nothing (game test: it
    // stacked blocks in a flooded cave for minutes, its sealed stairs
    // beside it, until drowned zombies killed it)
    if (!onMyStairs()) {
      if (openedWayIn || !(await openWayIn(stepAt(rec.start, rec.direction, i, rec.turns), dirAt(rec.direction, i, rec.turns)))) return false;
      openedWayIn = true;
      continue;
    }
    if (unsticks >= MAX_UNSTICKS || !(await unstickOnStairs())) return false;
    unsticks++;
  }
  // A step on the way up without its floor, or with a block in it: put
  // right first, never left to the walk (it can't build in its own
  // passages, has no way over, and digging is its last resort)
  if (!restored) {
    const broken = brokenSteps(rec, i);
    if (broken.length > 0) {
      console.log(`Mine: ${broken.length} of my steps up ${broken.length === 1 ? "has" : "have"} no floor or a block in the way (the lowest is step ${broken[0]}); putting my stairs back first.`);
      restored = true;
      if (await restoreStairsUp()) return true;
    }
  }
  // Up them a stretch at a time (each leg short, so it keeps to the stairs)
  for (let j = Math.max(0, i - 8); ; ) {
    if (isCommandCancelled()) return false;
    const s = standAt(stepAt(rec.start, rec.direction, j, rec.turns));
    if (!(await walkNoDig(new pf.goals.GoalNear(s.x, s.y, s.z, 1))).ok) {
      if (!restored) {
        restored = true;
        if (await restoreStairsUp()) return true;
        continue;
      }
      // A fight or a failed repair can leave it beside the stairs. A pillar
      // there only takes it farther from the way back in.
      if (!onMyStairs() && !inAStepsFloor(rec, bot.entity.position.floored())) {
        if (regained || !(await backToMyTunnels(rec, walk))) return false;
        regained = true;
        continue;
      }
      if (unsticks >= MAX_UNSTICKS || !(await unstickOnStairs())) return false;
      unsticks++;
      continue;
    }
    if (j === 0) {
      await openMouth(rec);
      return true;
    }
    j = Math.max(0, j - 8);
  }
}

/**
 * Its stairs put back as planned, from where it is up to its shelter
 * (owner: "fix the stairs repair from inside the mine; they should be as
 * planned"; game test: creepers had blown its stairs apart, no way home,
 * and it pillared up a shaft beside them instead): step by step upward,
 * each step's walking space cleared of whatever fills it (fallen gravel,
 * blocks it put down when stuck), its floor, walls and roof filled, then up
 * onto it. True when it got to the top.
 */
export async function restoreStairsUp(): Promise<boolean> {
  const rec = mineRecord();
  if (!rec || !bot.entity) return false;
  const here = bot.entity.position.floored();
  const floorHere = floorAtHeight(rec, here.y);
  const i0 = floorHere !== null ? hubStep(floorHere) : nearestStairStep(here, rec.start, rec.direction, rec.stairs, rec.turns);
  if (i0 === null || i0 < 1) return false;
  const { walk } = mineStairCells(rec.start, rec.direction, rec.stairs, rec.level, rec.turns, rec.sideFrom);
  // (where its stairs meet another way down of its own: that's no hole in their walls)
  const tunnels = new JoinedSet(hubTunnelCells(rec.start, rec.direction, rec.stairs, rec.level, rec.turns, rec.sideFrom), spaceGrid(rec).own);
  const walkSet = new Set(walk.map((c) => c.toString()));
  const keepClear = (p: Vec3): boolean => walkSet.has(p.toString()) || tunnels.has(p.toString());
  report(`My stairs home are broken; putting them back as planned, from step ${i0} up.`);
  await stockStairsFillers(allShellHoles(rec, walkSet, tunnels).length);
  const { breakBlock } = await import("../core/primitives");
  const step = (i: number): Vec3 => stepAt(rec.start, rec.direction, i, rec.turns);
  // A step's walking space emptied, top down (gravel over it falls in again: a few goes)
  const clearStep = async (i: number): Promise<number> => {
    const st = step(i);
    let n = 0;
    for (let dy = stepHeadroom(i, st.y) - 1; dy >= 0; dy--) {
      const c = st.offset(0, dy, 0);
      for (let k = 0; k < 8 && !isCommandCancelled(); k++) {
        const b = bot.blockAt(c);
        if (!b || b.boundingBox !== "block" || (/_stairs$/.test(b.name) && !fillsStep(b)) || /torch|_door$|_sign$/.test(b.name) || holdsBackLiquid(c)) break;
        if (!(await breakBlock(c, { allowWithoutHarvest: true })).ok) break;
        n++;
      }
    }
    return n;
  };
  // One block below the step satisfies a near goal. Placing the floor
  // there would make it walk away into the crater to get out of the way.
  await outOfStepFloor(rec);
  if (isCommandCancelled() || inAStepsFloor(rec, bot.entity.position.floored())) return false;
  const fillFloor = (i: number) => fillFromSolid(shellHoles(rec, i, walkSet, tunnels).filter((h) => h.y < step(i).y), keepClear, step(i - 1));
  let filled = await fillFloor(i0);
  let cleared = await clearStep(i0);
  const start = standAt(step(i0));
  const onto = (s: Vec3) => walkInMine(s, 0);
  if (!(await onto(start)).ok) {
    console.log(`Mine: can't get onto step ${i0} of my stairs to put them back.`);
    return false;
  }
  for (let i = i0; i >= 1; i--) {
    if (isCommandCancelled()) return false;
    filled += await fillFromSolid(shellHoles(rec, i, walkSet, tunnels), keepClear);
    // The next step up: its floor first (it can't be stood on without one),
    // then its walking space emptied, then up onto it
    if (i - 1 >= 1) filled += await fillFloor(i - 1);
    cleared += await clearStep(i - 1);
    const up = standAt(step(i - 1));
    let moved = await onto(up);
    if (!moved.ok && i === 1 && !isCommandCancelled()) moved = await walkInMine(up, 1);
    if (!moved.ok) {
      const at = (dy: number): string => bot.blockAt(up.offset(0, dy, 0))?.name ?? "?";
      console.log(`Mine: putting my stairs back, can't get onto step ${i - 1} at ${up} (${moved.detail ?? moved.reason}; floor ${at(-1)}, feet ${at(0)}, head ${at(1)}; I'm at ${bot.entity.position.floored()}).`);
      return false;
    }
  }
  console.log(`Mine: my stairs put back from step ${i0} up: ${cleared} blocks cleared out of them, ${filled} holes in their floor, walls and roof filled.`);
  return true;
}

// How far off its tunnels it goes back to them on its own (further: lost for real)
const REGAIN_RANGE = 40;

/**
 * The nearest of its own tunnel cells (stairs and floors) at least 2 above
 * `from` and within REGAIN_RANGE: open, on solid ground. Null when none.
 */
function tunnelCellAbove(rec: MineRecord, walk: Vec3[], from: Vec3): Vec3 | null {
  const open = (c: Vec3): boolean => bot.blockAt(c)?.boundingBox === "empty";
  const ok = (c: Vec3): boolean => c.y >= Math.floor(from.y) + 2 && c.distanceTo(from) <= REGAIN_RANGE && open(c) && bot.blockAt(c.offset(0, -1, 0))?.boundingBox === "block";
  const nearest = (cells: Vec3[]): Vec3 | null => cells.filter(ok).sort((a, b) => a.distanceTo(from) - b.distanceTo(from))[0] ?? null;
  // A floor's room or tunnel first (its stairs' walls are kept: a staircase up stops at them)
  return nearest(floorsAsDug(rec)) ?? nearest(walk);
}

/**
 * Back to the nearest of its own tunnel cells (stairs and floors) from off
 * them, within REGAIN_RANGE: digging only as a last resort. True when it's
 * in its tunnels again.
 */
async function backToMyTunnels(rec: MineRecord, walk: Vec3[]): Promise<boolean> {
  const here = bot.entity.position;
  const open = (c: Vec3): boolean => bot.blockAt(c)?.boundingBox === "empty";
  const cells = [...walk, ...floorsAsDug(rec)].filter((c) => c.distanceTo(here) <= REGAIN_RANGE && open(c) && bot.blockAt(c.offset(0, -1, 0))?.boundingBox === "block");
  cells.sort((a, b) => a.distanceTo(here) - b.distanceTo(here));
  for (const c of cells.slice(0, 3)) {
    if (isCommandCancelled()) return false;
    const there = await pathing.withRules({ digCost: 100 }, () => goTo(new pf.goals.GoalNear(c.x, c.y, c.z, 1)));
    if (there.ok) {
      console.log(`Mine: back in my tunnels at ${c}.`);
      return true;
    }
  }
  return false;
}

/**
 * A way into its stairs from beside them: the wall of step `s` on the side
 * nearer the bot, 2 high, dug out (it's mended on the next trip down). True
 * when it's open.
 */
async function openWayIn(s: Vec3, way: DirectionType): Promise<boolean> {
  const here = bot.entity.position;
  const sides = [STEP[armDirection("right", way)], STEP[armDirection("left", way)]];
  // Through rock only: never its own furnace, table, chest, sign or torch
  // (the step's wall in a floor's room is where they stand)
  const rockOrOpen = (c: Vec3): boolean => {
    const b = bot.blockAt(c);
    return b !== null && (b.boundingBox !== "block" || isNatural(b.name));
  };
  const side = sides
    .filter((d) => rockOrOpen(s.plus(d)) && rockOrOpen(s.plus(d).offset(0, 1, 0)))
    .sort((a, b) => s.plus(a).distanceTo(here) - s.plus(b).distanceTo(here))[0];
  if (!side) return false;
  const cells = [s.plus(side), s.plus(side).offset(0, 1, 0)];
  if (!(await goTo(new pf.goals.GoalNear(cells[0]!.x, cells[0]!.y, cells[0]!.z, 2))).ok) return false;
  const { breakBlock } = await import("../core/primitives");
  for (const c of cells) {
    if (bot.blockAt(c)?.boundingBox !== "block") continue;
    if (!(await breakBlock(c, { allowWithoutHarvest: true })).ok) return false;
  }
  console.log(`Off my stairs: opened a way in at ${cells[0]} to climb home.`);
  return true;
}

/**
 * Blocks to put under itself, in the order tried: full blocks first (game
 * test: a stair block "didn't go in" under it mid-jump), a stair block last.
 */
const UNSTICK_BLOCKS = ["cobblestone", "cobbled_deepslate", "dirt", "stone", "cobblestone_stairs"];

/**
 * Stuck on its stairs, like a player: the block over its head dug out if
 * it's natural, then a block put under its feet with a jump, a block up.
 * True when it got up.
 */
export async function unstickOnStairs(): Promise<boolean> {
  const feet = bot.entity.position.floored();
  const { breakBlock, pillarUp } = await import("../core/primitives");
  // A block in the steps just above (one it put there, gravel): dug out,
  // so the stairs are steps again, rather than built up more (owner)
  const filled = blockedStepCells(feet);
  if (filled.length > 0) {
    let dug = 0;
    for (const c of filled.reverse()) if ((await breakBlock(c, { allowWithoutHarvest: true })).ok) dug++;
    console.log(`Stuck on my stairs at ${feet}: dug out ${dug} block${dug === 1 ? "" : "s"} filling the steps above.`);
    if (dug > 0) return true;
  }
  const over = feet.offset(0, 2, 0);
  const b = bot.blockAt(over);
  if (b && b.boundingBox === "block") {
    const { isNatural, isProtected } = await import("../core/movements");
    if (!isNatural(b.name) || isProtected(over)) return false;
    if (!(await breakBlock(over)).ok) return false;
  }
  // Each kind it carries in turn until one goes in
  for (const block of UNSTICK_BLOCKS.filter((n) => carried([n]) > 0)) {
    if (isCommandCancelled()) return false;
    const up = await pillarUp(block);
    if (up.ok) {
      console.log(`Stuck on my stairs at ${feet}: put ${block.replace(/_/g, " ")} under me and got up a block.`);
      return true;
    }
    console.log(`Stuck on my stairs at ${feet}: ${block.replace(/_/g, " ")} didn't go under me (${describeFailure(up)}).`);
  }
  return false;
}

/**
 * Where its tunnels leave each hub (forward, right and left, the first cell
 * of each): never a niche for a table or a furnace (review: one dug there
 * would later stop that tunnel as "something built").
 */
export function mineArmStarts(): Vec3[] {
  const rec = mineRecord();
  if (!rec) return [];
  const out: Vec3[] = [];
  for (let level = 0; level <= rec.level; level++) {
    const hub = stepAt(rec.start, rec.direction, hubStep(level), rec.turns);
    const arrive = dirAt(rec.direction, hubStep(level), rec.turns);
    const R = STEP[RIGHT[arrive]];
    // The floor's room and where its four sleeves leave it
    for (const [a, b] of ROOM_CELLS) for (const dy of [0, 1]) out.push(hub.plus(R.scaled(a)).plus(STEP[arrive].scaled(b)).offset(0, dy, 0));
    for (const arm of ARMS) {
      const cell = sleeveBase(hub, arrive, arm).plus(STEP[armDirection(arm, arrive)].scaled(2));
      out.push(cell, cell.offset(0, 1, 0));
    }
  }
  return out;
}

/** The mine record (stairs maybe not finished): stairs dug so far, branches done, the bottom once finished. */
export function mineRecord(): MineRecord | null {
  const dim = currentDimension();
  const mine = getPlaces("mine").find((m) => m.name === MINE_NAME && m.dimension === dim);
  if (!mine) {
    firstFloorAt = MINE_DEPTH;
    shortFlights = 0;
    topY = undefined;
    return null;
  }
  const d = (mine.details ?? {}) as { direction?: DirectionType; stairs?: number; depth?: number; branches?: number; endsAt?: Pos; done?: boolean; level?: number; arms?: Arms; deepest?: boolean; turns?: Turn[]; tried?: Record<string, DirectionType[]>; seals?: Pos[]; cavePlugs?: Pos[]; exhausted?: boolean; sidesDone?: number; roomsDone?: number; sideFrom?: number; floorsDug?: FloorsDug; floorArms?: Record<string, Arms>; pokesDug?: PokesDug; repairs?: Pos[]; blocksShort?: number; shortFlights?: number; past?: Branch[]; reopen?: Pos[] };
  if (!d.direction) return null;
  // Its first floor where it was dug (10 before the owner's 20)
  firstFloorAt = d.depth ?? MINE_DEPTH;
  topY = mine.y - firstFloorAt;
  // Its floors too: all those in a record from before this was kept
  shortFlights = d.shortFlights ?? d.level ?? 0;
  // Older records (one dig of steps 0..10, saved when done) are finished
  const stairs = d.stairs ?? (d.depth === 10 ? 11 : 0);
  let done = d.done ?? stairs >= stairsToFirstFloor();
  // Ended above the first floor by water, lava or a drop with a way to turn
  // still untried there (older records): open again, the stairs turn aside
  const untouched = !d.arms || Object.values(d.arms).every((a) => !a || a.dug === 0);
  if (done && stairs < stairsToFirstFloor() && (d.level ?? 0) === 0 && untouched && earlyTurn(d.direction, d.turns ?? [], d.tried ?? {}, stairs) !== null) done = false;
  return {
    start: { x: mine.x, y: mine.y, z: mine.z },
    direction: d.direction,
    stairs,
    branches: d.branches ?? 0,
    bottom: done && d.endsAt ? new Vec3(d.endsAt.x, d.endsAt.y, d.endsAt.z) : null,
    level: d.level ?? 0,
    // An older mine (main tunnel with side branches): its main tunnel is the
    // start of the forward tunnel
    arms: d.arms ? { ...freshArms(), ...d.arms } : { ...freshArms(), forward: { dug: Math.min(ARM_LENGTH, (d.branches ?? 0) * BRANCH_EVERY), blocked: false } },
    deepest: d.deepest ?? false,
    turns: d.turns ?? [],
    tried: d.tried ?? {},
    seals: d.seals ?? [],
    cavePlugs: d.cavePlugs ?? [],
    floorsDug: d.floorsDug ?? {},
    floorArms: d.floorArms ?? {},
    pokesDug: d.pokesDug ?? {},
    repairs: d.repairs ?? [],
    blocksShort: d.blocksShort ?? 0,
    exhausted: d.exhausted ?? false,
    sidesDone: d.sidesDone ?? 0,
    roomsDone: d.roomsDone ?? -1,
    // The first floor with its room beside the stairs (owner, later): the
    // floors already dug keep the room round the stairs
    sideFrom: d.sideFrom ?? (d.roomsDone ?? -1) + 1,
    shortFlights,
    past: d.past ?? [],
    reopen: d.reopen ?? [],
    savedAt: mine.at,
  };
}

/** Whether a floor's room is beside the stairs (not round them). Pure. */
export const roomBeside = (level: number, sideFrom: number): boolean => level >= sideFrom;

/**
 * Its mine stairs off limits to walks and collecting: each step's floor, and
 * its side walls except at the hubs (their tunnels start there). A walk stuck
 * on a step dug around it and broke the stairs (owner: "unacceptable"). The
 * steps themselves are its own passage: a stall there never sends it round
 * through the caves. The doorway (step 0) is the shelter's.
 */
/** Its mine's protection set up again from its record (see protectMineUntimed). */
export async function protectMine(): Promise<void> {
  const t = performance.now();
  await protectMineUntimed();
  const ms = performance.now() - t;
  if (ms > SLOW_MS) console.log(`Mine: protecting it took ${Math.round(ms)} ms.`);
}

async function protectMineUntimed(): Promise<void> {
  const rec = mineRecord();
  if (!rec) {
    protectCells([], "mine");
    setOwnPassages([], "mine");
    setNoDig([], "mine");
    setKeptOpen([]);
    return;
  }
  setKeptOpen(keptMineCells(rec));
  const { keep, walk } = mineStairCells(rec.start, rec.direction, rec.stairs, rec.level, rec.turns, rec.sideFrom);
  // The ground over the shallow stairs too, up to over the surface (a walk
  // home dug down into them from the grass): only protected, never "mended"
  const surface = mineSurfaceY(rec) ?? rec.start.y + 6;
  const { overburden } = await import("../actions/building");
  const shallow = walk.filter((c) => c.y > stepAt(rec.start, rec.direction, hubStep(0), rec.turns).y);
  const above = overburden(shallow, keep, surface + 3);
  // And the ground beside them, GROUND_BAND either side: never dug by a walk
  // (owner: shortcuts dug from the grass into the stairs, 2 blocks off them;
  // the way in is through the shelter)
  setNoDig(mineGroundBand(shallow, surface + 3), "mine");
  // Its caps over stairs it gave up (blocked going down): never dug through
  const seals = rec.seals.map((p) => new Vec3(p.x, p.y, p.z));
  // (the ways down it went on from are set apart, once: pastParts)
  pastParts(rec);
  protectCells([...keep, ...above, ...seals], "mine");
  // Its floors' rooms, sleeves and pokeholes are its passages too: no block
  // is put down in them on a walk (owner: dirt and cobblestone left standing
  // in the tunnels, footholds from digging the 3-high pokeholes)
  const stairFloors = stairFloorCells(rec.start, rec.direction, rec.stairs, rec.turns);
  setOwnPassages([...walk, ...passageCells(rec).filter((c) => !stairFloors.has(c.toString()))], "mine");
}

/**
 * Its floors' passages, which its walks may clear of what fell in: what's
 * still to be dug counts too, but past the end of a sleeve it's done with or
 * a pokehole there's no passage, only rock and maybe the cave it was closed
 * off from; nor is a plug one.
 */
export function passageCells(rec: MineRecord): Vec3[] {
  const plugs = new Set(rec.cavePlugs.map((p) => new Vec3(p.x, p.y, p.z).toString()));
  const out: Vec3[] = [];
  for (let l = 0; l <= rec.level && hubStep(l) < rec.stairs; l++) {
    const arms = armsAt(rec, l);
    const known = sleevesKnown(rec, l);
    const to = (a: ArmName): number => (known && sleeveFinished(arms[a]) ? known[a] : ARM_LENGTH);
    const dugTo = { forward: to("forward"), right: to("right"), left: to("left"), back: to("back") };
    out.push(...floorCells(roomAt(rec, l), dirAt(rec.direction, hubStep(l), rec.turns), l, true, dugTo, (arm, k, sd) => pokeDug(rec, l, arm, k, sd) ?? POKE_LENGTH));
  }
  return out.filter((c) => !plugs.has(c.toString()));
}

/**
 * The ways through its mine nothing is put in (core/keptOpen): its stairs
 * (not the doorway, step 0: the shelter's), the rooms and sleeves it dug,
 * never what's only planned, and the space over each floor's chest. The
 * floor under its steps is never one. Pokeholes aren't kept: they're plugged
 * at caves. Pure.
 */
export function keptMineCells(rec: MineRecord): Vec3[] {
  // (the ways down it went on from are kept open apart, once: pastParts)
  pastParts(rec);
  return keptOnPath(rec);
}

function keptOnPath(rec: MineRecord): Vec3[] {
  const out: Vec3[] = [];
  for (let i = 1; i < rec.stairs; i++) {
    const s = stepAt(rec.start, rec.direction, i, rec.turns);
    for (let dy = 0; dy <= stepHeadroom(i, s.y); dy++) out.push(s.offset(0, dy, 0));
  }
  // (the chests' own places may be filled: with their chests)
  const chests = new Set(dugRooms(rec).flatMap((l) => [...chestSpots(rec, l), ...floorChests(rec, l).map((c) => new Vec3(c.x, c.y, c.z))]).map((c) => c.toString()));
  for (const level of dugRooms(rec)) {
    const hub = stepAt(rec.start, rec.direction, hubStep(level), rec.turns);
    const arrive = dirAt(rec.direction, hubStep(level), rec.turns);
    out.push(...floorCells(hub, arrive, level, true, sleevesKnown(rec, level) ?? NO_SLEEVES, false));
    for (const c of nicheCells(rec, level)) if (!chests.has(c.toString())) out.push(c);
  }
  const floors = stairFloorCells(rec.start, rec.direction, rec.stairs, rec.turns);
  return out.filter((c) => !floors.has(c.toString()));
}

/** The floors whose room it has dug. Pure. */
export function dugRooms(rec: Pick<MineRecord, "level" | "stairs" | "roomsDone">): number[] {
  const out: number[] = [];
  for (let l = 0; l <= rec.level && hubStep(l) < rec.stairs; l++) if (l < rec.level || rec.roomsDone >= l) out.push(l);
  return out;
}

// How far either side of its shallow stairs the ground is never dug by a walk
export const GROUND_BAND = 3;

/**
 * The ground beside and over its shallow stairs (`open`: their walking
 * cells), GROUND_BAND either side, from each step's level up to `top`, but
 * the stairs' own open cells. Pure.
 */
export function mineGroundBand(open: Array<{ x: number; y: number; z: number }>, top: number): Vec3[] {
  const openSet = new Set(open.map((c) => `${c.x},${c.y},${c.z}`));
  // The lowest step under each column of the band
  const lowest = new Map<string, number>();
  for (const c of open) {
    for (let dx = -GROUND_BAND; dx <= GROUND_BAND; dx++) {
      for (let dz = -GROUND_BAND; dz <= GROUND_BAND; dz++) {
        const k = `${c.x + dx},${c.z + dz}`;
        if (!lowest.has(k) || lowest.get(k)! > c.y) lowest.set(k, c.y);
      }
    }
  }
  const cells: Vec3[] = [];
  for (const [k, y0] of lowest) {
    const [x, z] = k.split(",").map(Number) as [number, number];
    for (let y = y0; y <= top; y++) if (!openSet.has(`${x},${y},${z}`)) cells.push(new Vec3(x, y, z));
  }
  return cells;
}

// Asked for all the time, and it goes over all its tunnels: kept until the mine changes
let stairCells: { of: string; cells: { keep: Vec3[]; walk: Vec3[] } } | null = null;

/** The stairs' protected cells (floors, roofs, side walls but the hubs') and walking cells (each step's open space). */
export function mineStairCells(start: Pos, dir: DirectionType, stairs: number, level: number, turns: Turn[] = [], sideFrom = 0): { keep: Vec3[]; walk: Vec3[] } {
  const of = JSON.stringify([start.x, start.y, start.z, dir, stairs, level, turns, sideFrom, firstFloorAt, shortFlights]);
  if (stairCells?.of !== of) stairCells = { of, cells: stairCellsOf(start, dir, stairs, level, turns) };
  return { keep: [...stairCells.cells.keep], walk: [...stairCells.cells.walk] };
}

// Checking a room needs only the space above each step, without its walls.
function stairWalk(start: Pos, dir: DirectionType, stairs: number, turns: Turn[]): Vec3[] {
  const walk: Vec3[] = [];
  for (let i = 0; i < stairs; i++) {
    const s = stepAt(start, dir, i, turns);
    for (let dy = 0; dy <= stepHeadroom(i, s.y); dy++) walk.push(s.offset(0, dy, 0));
  }
  return walk;
}

// A full floor has the same layout wherever it is dug. The four ways
// into the room give the four layouts, relative to its hub.
const fullFloors = new Map<DirectionType, Set<string>>();

function stairCellsOf(start: Pos, dir: DirectionType, stairs: number, level: number, turns: Turn[]): { keep: Vec3[]; walk: Vec3[] } {
  const keep: Vec3[] = [];
  // Only the shell is in question. Look up each of its cells relative
  // to the rooms instead of laying out every tunnel in the world.
  const floors = stairFloorCells(start, dir, stairs, turns);
  const rooms: { hub: Vec3; open: Set<string> }[] = [];
  for (let l = 0; l <= level && hubStep(l) < stairs; l++) {
    const h = hubStep(l);
    const arrive = dirAt(dir, h, turns);
    let open = fullFloors.get(arrive);
    if (!open) {
      open = new Set(floorCells(new Vec3(0, 0, 0), arrive).map((c) => c.toString()));
      fullFloors.set(arrive, open);
    }
    rooms.push({ hub: stepAt(start, dir, h, turns), open });
  }
  const height = Math.max(ROOM_HEIGHT, SLEEVE_HEIGHT, POKE_HEIGHT);
  const inTunnel = (c: Vec3): boolean => rooms.some(({ hub, open }) => c.y >= hub.y && c.y < hub.y + height && open.has(c.minus(hub).toString()));
  for (let i = 0; i < stairs; i++) {
    keep.push(...stepShell(start, dir, i, level, turns).filter((c) => !inTunnel(c) || floors.has(c.toString())));
  }
  return { keep, walk: stairWalk(start, dir, stairs, turns) };
}

/**
 * The walking space of the tunnels from its hubs (forward, right, left, 2
 * high, as long as a tunnel gets): never closed up as part of the stairs'
 * shell, where the stairs run under them. Pure.
 */
export function hubTunnelCells(start: Pos, dir: DirectionType, stairs: number, level: number, turns: Turn[] = [], sideFrom = 0): Set<string> {
  const out = new Set<string>();
  for (let l = 0; l <= level; l++) {
    const h = hubStep(l);
    if (h >= stairs) break;
    for (const c of floorCells(stepAt(start, dir, h, turns), dirAt(dir, h, turns), l, roomBeside(l, sideFrom))) out.add(c.toString());
  }
  // The stairs' floor is never a tunnel's, not even where a pokehole is
  // planned through it: kept, and put back when it's open
  for (const c of stairFloorCells(start, dir, stairs, turns)) out.delete(c);
  return out;
}

/**
 * The block under each step of its stairs. The back sleeve runs beside them,
 * and the top of its first pokehole would take out the floor of the step 3
 * up from the room: a gap too high to jump, with no way up. Pure.
 */
export function stairFloorCells(start: Pos, dir: DirectionType, stairs: number, turns: Turn[] = []): Set<string> {
  const out = new Set<string>();
  for (let i = 1; i < stairs; i++) out.add(stepAt(start, dir, i, turns).offset(0, -1, 0).toString());
  return out;
}

/** Just below the walking space of a step, even where a pokehole reaches up to it. */
const underStep = (walk: Set<string>, c: Vec3): boolean => !walk.has(c.toString()) && walk.has(c.offset(0, 1, 0).toString());

type BlockLook = { name: string; boundingBox: string } | null;

/** The steps from `from` up to the top it can't get up by, lowest first: no floor, or a block in their way (not loaded: not known to be). Pure over `at`. */
export function brokenSteps(rec: StairsRec, from: number, at: (p: Vec3) => BlockLook = (p) => bot.blockAt(p)): number[] {
  const out: number[] = [];
  for (let i = Math.min(from, rec.stairs - 1); i >= 1; i--) {
    const s = stepAt(rec.start, rec.direction, i, rec.turns);
    if (isOpenForStairs(at(s.offset(0, -1, 0))) || blockedCells(s, i, at).length > 0) out.push(i);
  }
  return out;
}

/** The cells of step `i` (at `s`) it walks and jumps through that something fills, top down. Pure over `at`. */
function blockedCells(s: Vec3, i: number, at: (p: Vec3) => BlockLook): Vec3[] {
  return Array.from({ length: Math.min(STEP_WAY, stepHeadroom(i, s.y)) }, (_, dy) => s.offset(0, dy, 0))
    .filter((c) => fillsStep(at(c)) && !holdsBackLiquid(c, at))
    .reverse();
}
// Feet, head, and the jump up to the next step
const STEP_WAY = 3;

/**
 * Every open cell of a floor (owner's layout): its 3 by 3 room, 3 high, its
 * four sleeves (2 high, ARM_LENGTH long) and their pokeholes (1 wide,
 * POKE_HEIGHT high, POKE_LENGTH long, every POKE_EVERY blocks; `pokes` can
 * say how long each one is). Pure.
 */
export function floorCells(hub: Vec3, arrive: DirectionType, _level = 0, _side = true, dugTo?: Partial<Record<ArmName, number>>, pokes: boolean | ((arm: ArmName, k: number, sd: 1 | -1) => number) = true): Vec3[] {
  const out: Vec3[] = [];
  const R = STEP[RIGHT[arrive]];
  const F = STEP[arrive];
  for (const [a, b] of ROOM_CELLS) for (let dy = 0; dy < ROOM_HEIGHT; dy++) out.push(hub.plus(R.scaled(a)).plus(F.scaled(b)).offset(0, dy, 0));
  for (const arm of ARMS) {
    const way = STEP[armDirection(arm, arrive)];
    const across = STEP[RIGHT[armDirection(arm, arrive)]];
    const base = sleeveBase(hub, arrive, arm);
    const last = dugTo?.[arm] ?? ARM_LENGTH;
    for (let k = 1; k <= last; k++) {
      const cell = base.plus(way.scaled(k));
      for (let dy = 0; dy < SLEEVE_HEIGHT; dy++) out.push(cell.offset(0, dy, 0));
      if (!pokes || k % POKE_EVERY !== 0) continue;
      for (const sd of POKE_SIDES) {
        const length = pokes === true ? POKE_LENGTH : pokes(arm, k, sd);
        for (let p = 1; p <= length; p++) {
          const foot = cell.plus(across.scaled(sd * p));
          for (let dy = 0; dy < POKE_HEIGHT; dy++) out.push(foot.offset(0, dy, 0));
        }
      }
    }
  }
  return out;
}

/**
 * One step's floor, roof and side walls (none for the doorway, no side
 * walls at a hub). The roof too, all the way down (owner: seal the stairs
 * off from the caves they cross; mobs came in from a dripstone cave and it
 * died there three times), but never where a hub's tunnel runs over them.
 * Pure.
 */
function stepShell(start: Pos, dir: DirectionType, i: number, level: number, turns: Turn[] = []): Vec3[] {
  if (i === 0) return [];
  const s = stepAt(start, dir, i, turns);
  const way = dirAt(dir, i, turns);
  const cells = [s.offset(0, -1, 0), s.offset(0, STAIR_HEADROOM + 1, 0)];
  // A step lowered near the surface: its real roof (the ground over it) too
  const low = stepHeadroom(i, s.y);
  if (low < STAIR_HEADROOM) cells.push(s.offset(0, low + 1, 0));
  const hubs = new Set(Array.from({ length: level + 1 }, (_, l) => hubStep(l)));
  if (hubs.has(i) || isFlatStep(i)) return cells;
  for (const side of [STEP[armDirection("right", way)], STEP[armDirection("left", way)]]) {
    for (let dy = -1; dy <= STAIR_HEADROOM; dy++) cells.push(s.plus(side).offset(0, dy, 0));
  }
  return cells;
}

// Slots in use (of 36) that make a bag heavy enough to empty after a trip
const HEAVY_SLOTS = 24;

/**
 * Its bag emptied at the end of a trip when it's heavy (it died in its mine
 * carrying 1022 things): into its floors' chests, or at home (see
 * skills/mineBag). `keep`: what the trip went for stays in it (the job that
 * sent it needs it there).
 */
export async function haulHomeIfHeavy(keep: string[] = []): Promise<void> {
  if (slotsInUse() < HEAVY_SLOTS || isCommandCancelled()) return;
  const { emptyBag } = await import("./mineBag");
  await emptyBag(keep, HEAVY_SLOTS - 1);
}

/** Before it digs on: its bag emptied while there's still room in it. Null when it can dig on, else why not. */
export async function roomInBag(keep: string[]): Promise<ActionResult | null> {
  if (!bagNearlyFull()) return null;
  const { emptyBag } = await import("./mineBag");
  // The trip continues. Stone pickaxes still have plain rock to dig even with an iron one along.
  await emptyBag([...keep, "stone_pickaxe"]);
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (!bagNearlyFull()) return null;
  await upFromTheMine();
  return fail("not_ready", "my bag and my chests are full, and I won't dig on with no room for what I find");
}

/** Where a floor's room is (its stairs' end). */
export const roomAt = (rec: Ways, level: number): Vec3 => stepAt(rec.start, rec.direction, hubStep(level), rec.turns);

/** To a floor's room along its stairs (`cell`: right there in it). */
export async function goToRoom(level: number, cell?: Vec3, path?: MineRecord): Promise<ActionResult> {
  const rec = mineRecord();
  if (!rec) return fail("not_found", "no mine yet");
  const way = path ?? rec;
  const there = await toFloor(level, way);
  return there.ok ? goToStep(cell ?? withShortFlights(way.shortFlights, () => roomAt(way, level))) : there;
}

/** To the nearest floor of its mine with a furnace, by its stairs. False when there's none, or no way to it. */
export async function toFloorFurnace(): Promise<boolean> {
  if (!bot.entity) return false;
  const y = bot.entity.position.y;
  const floors = floorsHere().filter((f) => f.furnace !== undefined).sort((a, b) => Math.abs(a.furnace!.y - y) - Math.abs(b.furnace!.y - y));
  for (const f of floors.slice(0, 2)) {
    const rec = mineRecord();
    const on = rec ? floorHolding(rec, f.room) : null;
    if (!on || !(await goToRoom(on.level, undefined, on.path)).ok) return false;
    if (bot.blockAt(new Vec3(f.furnace!.x, f.furnace!.y, f.furnace!.z))?.name === "furnace") return true;
  }
  return false;
}

// It stands this far back from a sleeve's end to throw: what it throws lands
// a few blocks short of the end
const THROWN = 6;

/**
 * Where it throws things away, so it doesn't come by and pick them up again:
 * only at the far end of a sleeve of the floor that's dug out (sleeve and
 * pokeholes done), so nothing of its own work takes it there again; never
 * one it goes back to (`again`), one whose end is open, or one another
 * floor's tunnels run into near its end (a way through then: it walked over
 * what it threw and picked it up at once). The longest such sleeve. Null
 * when there's none. Pure over the world.
 */
export function throwSpot(rec: MineRecord, level: number): { stand: Vec3; toward: Vec3 } | null {
  const dug = sleevesKnown(rec, level);
  if (!dug) return null;
  const job = nextJob(rec);
  const room = roomAt(rec, level);
  const arrive = dirAt(rec.direction, hubStep(level), rec.turns);
  const arms = armsAt(rec, level);
  const solid = (c: Vec3): boolean => [c, c.offset(0, 1, 0)].every((p) => bot.blockAt(p)?.boundingBox === "block");
  // (the tunnels of its other floors at this height, as far as they're dug)
  let others: Set<string> | null = null;
  const othersNear = (): Set<string> => {
    if (others) return others;
    const all = mineRecord() ?? rec;
    others = new Set(
      mineFloors(all)
        .filter((f) => f.hub.y === room.y && !f.hub.equals(room))
        .flatMap((f) => withShortFlights(f.path.shortFlights, () => floorCells(f.hub, dirAt(f.path.direction, hubStep(f.level), f.path.turns), f.level, true, sleevesKnown(f.path, f.level) ?? NO_SLEEVES)))
        .map((c) => c.toString())
    );
    return others;
  };
  const fit = ARMS.filter((arm) => {
    const a = arms[arm];
    if (job?.do === "sleeve" && job.level === level && job.arm === arm) return false;
    if (!sleeveFinished(a) || pokesTodo(a).length > 0 || a.again || dug[arm] <= THROWN) return false;
    const way = STEP[armDirection(arm, arrive)];
    const end = sleeveBase(room, arrive, arm).plus(way.scaled(dug[arm]));
    if (!solid(end.plus(way))) return false;
    const stretch = Array.from({ length: THROWN + 1 }, (_, k) => end.minus(way.scaled(k)));
    return !stretch.some((c) => othersNear().has(c.toString()));
  }).sort((x, y) => dug[y] - dug[x]);
  const arm = fit[0];
  if (!arm) return null;
  const way = STEP[armDirection(arm, arrive)];
  const end = sleeveBase(room, arrive, arm).plus(way.scaled(dug[arm]));
  return { stand: end.minus(way.scaled(THROWN)), toward: end.offset(0.5, 1.6, 0.5) };
}

/** A cell as the outside check sees it (null: not loaded). */
export type SealLook = { solid: boolean; liquid: boolean; sky: boolean } | null;
const DIRS6 = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 1, 0), new Vec3(0, -1, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];

/**
 * Where its mine opens to the outside (owner: a canyon cut into the first
 * floor let the night's mobs in): the open cells right outside the mine's
 * own space (`open`) from which open air reaches the sky (searched up to
 * `limit` cells; a cave that goes nowhere near the sky stays open, owner).
 * `kept`: its other passages (the shelter), never searched through. Pure
 * over `look`.
 */
export function outsideOpenings(open: Vec3[], look: (p: Vec3) => SealLook, kept: (p: Vec3) => boolean = () => false, limit = 1500): Vec3[] {
  const key = (p: Vec3): string => `${p.x},${p.y},${p.z}`;
  const openSet = new Set(open.map(key));
  const passable = (p: Vec3): boolean => {
    if (openSet.has(key(p)) || kept(p)) return false;
    const c = look(p);
    return c !== null && !c.solid && !c.liquid;
  };
  const reachesSky = new Map<string, boolean>();
  const seen = new Set<string>();
  const out: Vec3[] = [];
  for (const c of open) {
    for (const d of DIRS6) {
      const n = c.plus(d);
      const k = key(n);
      if (seen.has(k)) continue;
      seen.add(k);
      if (!passable(n)) continue;
      let sky = reachesSky.get(k);
      if (sky === undefined) {
        sky = false;
        const region = new Set([k]);
        const queue = [n];
        for (let i = 0; i < queue.length && region.size <= limit; i++) {
          const p = queue[i]!;
          if (look(p)?.sky) {
            sky = true;
            break;
          }
          for (const e of DIRS6) {
            const q = p.plus(e);
            const kq = key(q);
            if (!region.has(kq) && passable(q)) {
              region.add(kq);
              queue.push(q);
            }
          }
        }
        for (const r of region) reachesSky.set(r, sky);
      }
      if (sky) out.push(n);
    }
  }
  return out;
}

// Ways in from outside sealed in one go, at most (the rest next time; owner:
// 48 left a canyon half open)
const SEALS_PER_RUN = 400;
// Time a sealing pass may take (the rest next stretch)
const SEAL_TIME_MS = 4 * 60_000;
// How far from it the floors are gone over (the whole floor, its sleeves 50 long)
const LOOK_AFTER_RANGE = 96;

/** All its mine's space: its stairs and its floors as dug, however far off, on every way down it ever took. */
export function mineSpace(rec: MineRecord): Vec3[] {
  const key = keptFor(rec);
  const kept = key !== null && spaceKept !== null && spaceKept.savedAt === rec.savedAt ? spaceKept.cells.get(key) : undefined;
  if (kept) return kept;
  const past = pastParts(rec);
  const cells = timed("its space", () => past.space.concat(once([...mineStairCells(rec.start, rec.direction, rec.stairs, rec.level, rec.turns, rec.sideFrom).walk, ...floorsAsDug(rec)]).filter((c) => !past.spaceSet.has(c.toString()))));
  if (key !== null) {
    const all = spaceKept !== null && spaceKept.savedAt === rec.savedAt ? spaceKept.cells : new Map<string, Vec3[]>();
    all.set(key, cells);
    spaceKept = { savedAt: rec.savedAt!, cells: all };
  }
  return cells;
}
// (worked out once a save, for its mine and for each copy looked at (keptFor): it's asked for all the time, and every way down makes it longer)
let spaceKept: { savedAt: number; cells: Map<string, Vec3[]> } | null = null;

// Its mine's space in cubes this big, for what's near a place
const GRID = 8;
let gridKept: { cells: Vec3[]; own: Set<string>; grids: Map<string, Vec3[]>[] } | null = null;

/** Its mine's space (mineSpace) as a set and in cubes of GRID, worked out once for each. */
function spaceGrid(rec: MineRecord): { cells: Vec3[]; own: Set<string>; grids: Map<string, Vec3[]>[] } {
  const cells = mineSpace(rec);
  if (gridKept?.cells === cells) return gridKept;
  // (the ways down it went on from have theirs already: only the way it takes now's is made)
  const past = pastParts(rec);
  const now = cells.slice(past.space.length);
  gridKept = timed("its grid", () => ({ cells, own: new JoinedSet(now.map((c) => c.toString()), past.spaceSet), grids: [gridOf(now).grid, past.grid] }));
  return gridKept;
}

function gridOf(cells: Vec3[]): { grid: Map<string, Vec3[]> } {
  const grid = new Map<string, Vec3[]>();
  for (const c of cells) {
    const k = `${Math.floor(c.x / GRID)},${Math.floor(c.y / GRID)},${Math.floor(c.z / GRID)}`;
    const cube = grid.get(k);
    if (cube) cube.push(c);
    else grid.set(k, [c]);
  }
  return { grid };
}

/** Everything that's planned on the floors it has no record of, with the stairs' space across their rooms: any of it may be its own. Pure. */
export function unknownFloorCells(all: MineRecord): Vec3[] {
  return [...pastParts(all).unknown, ...unknownOnPath(all)];
}

function unknownOnPath(rec: MineRecord): Vec3[] {
  return dugRooms(rec).filter((l) => !sleevesKnown(rec, l)).flatMap((l) => [
    ...floorCells(stepAt(rec.start, rec.direction, hubStep(l), rec.turns), dirAt(rec.direction, hubStep(l), rec.turns), l),
    ...roomSpace(rec.start, rec.direction, rec.stairs, l, rec.turns),
  ]);
}

/**
 * The open cells beside `near` (its mine's cells near it) that lead out to
 * the sky. None of its mine (`open`, all of it) or its other passages
 * (`passage`: the shelter) is ever one, nor searched through: where `near`
 * ends, its stairs go on up to its door, and they're not a way in.
 * `unknown`: all that could be its own on floors it has no record of.
 */
export function waysInFromOutside(open: Vec3[], near: Vec3[], passage: (p: Vec3) => boolean, unknown: Vec3[] = []): Vec3[] {
  const own = new Set([...open, ...unknown].map((c) => c.toString()));
  const look = (p: Vec3): SealLook => {
    const b = bot.blockAt(p);
    if (!b) return null;
    const liquid = b.name === "water" || b.name === "lava";
    const sky = !liquid && b.boundingBox === "empty" && ((b as unknown as { skyLight?: number }).skyLight === 15 || seesSkyCheap(p));
    return { solid: b.boundingBox === "block", liquid, sky };
  };
  return outsideOpenings(near, look, (p) => own.has(p.toString()) || passage(p), 600);
}

// An opening it found no way to seal is left this long (it looked again every minute)
const SEAL_LATER_MS = 20 * 60_000;
const sealLater = new Map<string, number>();
// How far from where it stands it seals an opening
const SEAL_REACH = 4;

/**
 * Its mine's floors closed off from the outside: every opening from
 * a floor's room, sleeves and pokeholes, or its stairs, into open air that
 * reaches the sky (a canyon, a ravine) blocked with cobblestone. Caves that
 * stay underground are left open. Only the floors near it (loaded).
 */
export async function sealMineFromOutside(): Promise<void> {
  const rec = mineRecord();
  if (!rec || !bot.entity) return;
  const { inOwnPassage } = await import("../core/movements");
  const open = mineSpace(rec);
  const openKeys = new Set(open.map((c) => c.toString()));
  // Only what's dug out already, dry and near
  // (floors whose sleeves it doesn't know are left alone: not looked out
  // from, and nothing that may be a sleeve there is a way in)
  const unknown = unknownFloorCells(rec);
  const unknownKeys = new Set(unknown.map((c) => c.toString()));
  await breathe();
  const near = open.filter((c) => openDryNear(c) && !unknownKeys.has(c.toString()));
  await breathe();
  // A canyon or a hole to the sky is close by: a cave that reaches the
  // surface only far off is a cave, left open (owner: caverns stay open; the
  // wide search had it walking about caves and getting stuck sealing them)
  // (its entrance house, for a mine with its own: its stairs start in there)
  const holes = waysInFromOutside(open, near, (p) => inOwnPassage(p) || inEntranceHouse(p, rec), unknown)
    .filter((h) => (sealLater.get(h.toString()) ?? 0) < Date.now())
    .slice(0, SEALS_PER_RUN);
  if (holes.length === 0) return;
  // Said once as running commentary (the newest replaces it), never a report
  // to the owner after every stretch (owner: chat full of these)
  console.log(`Mine: open to the outside in ${holes.length} place${holes.length === 1 ? "" : "s"}; blocking with cobblestone.`);
  chatter(`Blocking where my mine opens to the outside (${holes.length}).`, "sealing");
  const { ensureBlock, STONE_FILLERS } = await import("../actions/digging");
  const keepClear = (p: Vec3): boolean => openKeys.has(p.toString());
  // From inside its mine, never out in the canyon (game test: it walked out
  // to a hole, fell into the water at the canyon's bottom and swam there for
  // 20 minutes): standing in the mine's cell beside the hole, in reach
  const nearKeys = new Set(near.map((c) => c.toString()));
  // Where to stand: the floor of the mine's own column beside the hole (game
  // test: it aimed at the empty top of its 5-high stairs, couldn't stand
  // there, and sealed 4 of 110 in 4 minutes)
  const floorOf = (c: Vec3): Vec3 => {
    let f = c;
    while (nearKeys.has(f.offset(0, -1, 0).toString())) f = f.offset(0, -1, 0);
    return f;
  };
  const inside = (h: Vec3): Vec3 | undefined => DIRS6.map((d) => h.plus(d)).find((c) => nearKeys.has(c.toString()));
  const until = Date.now() + SEAL_TIME_MS;
  let sealed = 0;
  let missed = 0;
  const unreachable = new Set<string>();
  const left: string[] = [];
  // Nearest first, so it works along rather than back and forth
  holes.sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position));
  for (const h of holes) {
    if (isCommandCancelled() || Date.now() > until || hurtInTheMine() || missed >= 3) break;
    const from = inside(h);
    if (!from) {
      left.push(`${h} (no cell of my mine beside it)`);
      continue;
    }
    // (where the opening is under its cell, that cell has no floor to stand
    // on: another of its cells in reach of it that has)
    const floored = near
      .filter((c) => c.distanceTo(h) <= SEAL_REACH && !c.equals(h) && bot.blockAt(c.offset(0, -1, 0))?.boundingBox === "block")
      .sort((a, b) => a.distanceTo(h) - b.distanceTo(h));
    const stand = floored[0] ?? floorOf(from);
    if (unreachable.has(stand.toString())) {
      sealLater.set(h.toString(), Date.now() + SEAL_LATER_MS);
      continue;
    }
    if (bot.entity.position.distanceTo(h) > 4 && !(await goToStep(stand)).ok) {
      left.push(`${h} (no way to ${stand})`);
      unreachable.add(stand.toString());
      sealLater.set(h.toString(), Date.now() + SEAL_LATER_MS);
      missed++;
      continue;
    }
    if (bot.entity.position.distanceTo(h) > 5) {
      left.push(`${h} (out of reach)`);
      continue;
    }
    if (await ensureBlock(h, keepClear, STONE_FILLERS)) {
      sealed++;
      missed = 0;
    } else left.push(`${h} (not placed: ${bot.blockAt(h)?.name ?? "not loaded"})`);
  }
  console.log(`Mine: sealed ${sealed} of ${holes.length} openings to the outside${left.length > 0 ? `; left: ${left.join(", ")}` : ""}.`);
}

/**
 * Its floors' cells as far as it has dug them (rooms, sleeves to their dug
 * length, their pokeholes), never the plan beyond (game test: a planned
 * sleeve over a lake counted as its mine, and it walked into the lake to
 * "seal" it). A pokehole counts as long as it was dug; one it has no record
 * of is taken to be `unknown` long.
 */
function floorsAsDug(rec: MineRecord, unknown = POKE_LENGTH): Vec3[] {
  const out: Vec3[] = [];
  for (let l = 0; l <= rec.level && hubStep(l) < rec.stairs; l++) {
    const h = hubStep(l);
    const hub = stepAt(rec.start, rec.direction, h, rec.turns);
    const arrive = dirAt(rec.direction, h, rec.turns);
    out.push(...floorCells(hub, arrive, l, true, sleevesKnown(rec, l) ?? NO_SLEEVES, (arm, k, sd) => pokeDug(rec, l, arm, k, sd) ?? unknown));
  }
  return out;
}

/**
 * Its mine's own cells, for telling what's a cave: only what it's known to
 * have dug (no planned pokehole, which may lie in a cave), its stairs, its
 * chests' niches and the ore it mined out.
 */
export function ownCells(rec: MineRecord): Set<string> {
  // (worked out once a save and as much ore mined: it's asked for over and over)
  const key = keptFor(rec);
  const kept = key !== null && ownKept && ownKept.savedAt === rec.savedAt && ownKept.mined === minedOre.size ? ownKept.cells.get(key) : undefined;
  return kept ?? timed("its own cells", () => ownCellsNow(rec));
}

function ownCellsNow(rec: MineRecord): Set<string> {
  // (every way down it ever took: none of it is a cave to close off)
  const own = new JoinedSet([...floorsAsDug(rec, 0), ...mineStairCells(rec.start, rec.direction, rec.stairs, rec.level, rec.turns, rec.sideFrom).walk].map((c) => c.toString()), pastParts(rec).own);
  for (const level of dugRooms(rec)) for (const c of nicheCells(rec, level)) own.add(c.toString());
  for (const k of minedOre) own.add(k);
  const key = keptFor(rec);
  if (key !== null) {
    if (!ownKept || ownKept.savedAt !== rec.savedAt || ownKept.mined !== minedOre.size) ownKept = { savedAt: rec.savedAt!, mined: minedOre.size, cells: new Map() };
    ownKept.cells.set(key, own);
  }
  return own;
}
// (for its mine and for each copy of it looked at: keptFor)
let ownKept: { savedAt: number; mined: number; cells: Map<string, Set<string>> } | null = null;

/**
 * How many blocks long each pokehole was really dug: by sleeve ("level
 * arm"), a digit each, two to a column (its right, then its left side); "-"
 * when it isn't known.
 */
export type PokesDug = Record<string, string>;
const pokeAt = (k: number, sd: 1 | -1): number => (k / POKE_EVERY - 1) * 2 + (sd === 1 ? 0 : 1);

/** How long the pokehole off a sleeve's column `k` was dug; null when it isn't known. Pure. */
export function pokeDug(rec: Pick<MineRecord, "pokesDug">, level: number, arm: ArmName, k: number, sd: 1 | -1): number | null {
  const c = rec.pokesDug?.[`${level} ${arm}`]?.[pokeAt(k, sd)];
  return c === undefined || c === "-" ? null : Number(c);
}

/** The record with that pokehole `length` blocks long. Pure. */
export function withPoke(pokes: PokesDug, level: number, arm: ArmName, k: number, sd: 1 | -1, length: number): PokesDug {
  const all = [...(pokes[`${level} ${arm}`] ?? "").padEnd(pokeAt(k, sd) + 1, "-")];
  all[pokeAt(k, sd)] = String(length);
  return { ...pokes, [`${level} ${arm}`]: all.join("") };
}

/** Without the floors under `level` (its stairs turned above them: the floors there will be others). Pure. */
const pokesDownTo = (pokes: PokesDug, level: number): PokesDug => Object.fromEntries(Object.entries(pokes).filter(([k]) => Number(k.split(" ")[0]) <= level));

// Of the 8 blocks round a pokehole's column, how many are there in one it
// dug (an ore it mined or a small air pocket can leave a hole or two)
const POKE_WALLS = 6;

/**
 * How long a pokehole it has no record of was dug, from what's there: its
 * columns from the sleeve (`cell`) out that are open and walled in. Cave air
 * further on isn't its own; nor, should it be taken for cave, is a piece of
 * it lost: it's joined to no big cave. Null when it isn't all loaded. Pure
 * over `at`.
 */
export function measurePoke(cell: Vec3, across: Vec3, way: Vec3, at: (p: Vec3) => "open" | "solid" | null): number | null {
  for (let q = 1; q <= POKE_LENGTH; q++) {
    const c = cell.plus(across.scaled(q));
    const column = [at(c), at(c.offset(0, 1, 0))];
    if (column.includes("solid")) return q - 1;
    const round = [c.offset(0, -1, 0), c.offset(0, POKE_HEIGHT, 0)];
    for (let dy = 0; dy < POKE_HEIGHT; dy++) round.push(c.plus(way).offset(0, dy, 0), c.minus(way).offset(0, dy, 0));
    const walls = round.map(at);
    if (walls.includes(null)) return null;
    if (walls.filter((w) => w === "solid").length < POKE_WALLS) return q - 1;
  }
  return POKE_LENGTH;
}

/** Calls `fn` for each pokehole it has dug (not those still to do), and where it starts. */
function eachPoke(rec: MineRecord, fn: (level: number, arm: ArmName, k: number, sd: 1 | -1, cell: Vec3, across: Vec3, way: Vec3) => void): void {
  for (const level of dugRooms(rec)) {
    const dug = sleevesKnown(rec, level);
    if (!dug) continue;
    const hub = stepAt(rec.start, rec.direction, hubStep(level), rec.turns);
    const arrive = dirAt(rec.direction, hubStep(level), rec.turns);
    const arms = armsAt(rec, level);
    for (const arm of ARMS) {
      const dir = armDirection(arm, arrive);
      const base = sleeveBase(hub, arrive, arm);
      const todo = new Set(pokesTodo(arms[arm]));
      for (let k = POKE_EVERY; k <= dug[arm]; k += POKE_EVERY) {
        if (todo.has(k)) continue;
        for (const sd of POKE_SIDES) fn(level, arm, k, sd, base.plus(STEP[dir].scaled(k)), STEP[sd === 1 ? RIGHT[dir] : LEFT[dir]], STEP[dir]);
      }
    }
  }
}

/** Its pokeholes from before their lengths were written down, measured once each where they're loaded. Pure over the world. */
export function measurePokes(rec: MineRecord): PokesDug {
  const at = (p: Vec3): "open" | "solid" | null => {
    const b = bot.blockAt(p);
    return b === null ? null : b.boundingBox === "empty" && !/water|lava/.test(b.name) ? "open" : "solid";
  };
  let pokes = rec.pokesDug ?? {};
  eachPoke(rec, (level, arm, k, sd, cell, across, way) => {
    if (pokeDug(rec, level, arm, k, sd) !== null || bot.blockAt(cell) === null) return;
    const length = measurePoke(cell, across, way, at);
    if (length !== null) pokes = withPoke(pokes, level, arm, k, sd, length);
  });
  return pokes;
}

/** Those it can see written down (see measurePokes). */
async function learnPokes(): Promise<void> {
  const rec = mineRecord();
  if (!rec || !bot.entity) return;
  const pokes = measurePokes(rec);
  if (JSON.stringify(pokes) !== JSON.stringify(rec.pokesDug ?? {})) await patchMine((now) => ({ pokesDug: { ...now.pokesDug, ...pokes } }));
}

/** Its stairs' walking space, as Vec3 strings. */
const stairSpace = (rec: MineRecord): Set<string> =>
  new Set(mineStairCells(rec.start, rec.direction, rec.stairs, rec.level, rec.turns, rec.sideFrom).walk.map((c) => c.toString()));

const NO_SLEEVES: Record<ArmName, number> = { forward: 0, right: 0, left: 0, back: 0 };
const lengthsOf = (arms: Arms): Record<ArmName, number> => ({ forward: arms.forward.dug, right: arms.right.dug, left: arms.left.dug, back: arms.back.dug });

/** True for the arms a turn of its stairs leaves (all done, whatever was dug): they say nothing about how far its sleeves go. Pure. */
const armsOfATurn = (arms: Arms): boolean => ARMS.every((a) => arms[a].blocked && arms[a].dug === ARM_LENGTH);

/**
 * How far each sleeve of a floor was dug, by its record: never guessed from
 * what's open there (a cave where a sleeve was never dug looks like one, and
 * a sleeve with holes in its walls looks like a cave). Null when it isn't
 * known: that floor's sleeves and room are left alone. Pure.
 */
export function sleevesKnown(rec: MineRecord, level: number): Record<ArmName, number> | null {
  if (level === rec.level && !armsOfATurn(rec.arms)) return lengthsOf(rec.arms);
  return rec.floorsDug?.[String(level)] ?? null;
}

/**
 * What its floors' record is once it's on floor `next`: the floor it leaves
 * as it was dug, and nothing about floors under `next` (its stairs turned
 * above them: the floors there will be others). Pure.
 */
export function floorsAfter(rec: MineRecord, next: number): FloorsDug {
  const out: FloorsDug = { ...rec.floorsDug };
  if (!armsOfATurn(rec.arms)) out[String(rec.level)] = lengthsOf(rec.arms);
  for (const k of Object.keys(out)) if (Number(k) > next) delete out[k];
  return out;
}

// Of a sleeve's columns with no pokehole, the share walled on both sides
// that makes an open run a tunnel it dug. None at all is a cave; anything in
// between it can't tell (a sleeve with its walls knocked out looks like one,
// and a wrong 0 would be written down for good)
const SURELY_DUG = 0.6;

/**
 * What an open run where a sleeve would be (`run` long from `base`) is, over
 * its whole length: a tunnel it dug, a cave, or it can't tell. `wall`: a
 * solid cell, or its stairs (the back sleeve runs beside them). Pure.
 */
export function judgeRun(base: Vec3, way: DirectionType, run: number, wall: (p: Vec3) => boolean): "dug" | "cave" | "unsure" {
  const columns = Array.from({ length: run }, (_, i) => i + 1).filter((k) => k % POKE_EVERY !== 0);
  if (columns.length === 0) return "cave";
  const sides = [STEP[RIGHT[way]], STEP[LEFT[way]]];
  const narrow = columns.filter((k) => sides.every((d) => [0, 1].every((dy) => wall(base.plus(STEP[way].scaled(k)).plus(d).offset(0, dy, 0)))));
  const share = narrow.length / columns.length;
  return share >= SURELY_DUG ? "dug" : share === 0 ? "cave" : "unsure";
}

/**
 * The floors with no record of their sleeves (a mine from before it was
 * kept), looked at once: those it's sure of, sleeve by sleeve, and those it
 * isn't. Floors not all loaded are in neither.
 */
export function measureFloors(rec: MineRecord): { known: FloorsDug; unsure: number[] } {
  const known: FloorsDug = {};
  const unsure: number[] = [];
  const stairs = stairSpace(rec);
  const wall = (p: Vec3): boolean => bot.blockAt(p)?.boundingBox === "block" || stairs.has(p.toString());
  for (const level of dugRooms(rec)) {
    if (sleevesKnown(rec, level)) continue;
    const hub = stepAt(rec.start, rec.direction, hubStep(level), rec.turns);
    const arrive = dirAt(rec.direction, hubStep(level), rec.turns);
    const dug = { ...NO_SLEEVES };
    let loaded = true;
    let sure = true;
    for (const a of ARMS) {
      const base = sleeveBase(hub, arrive, a);
      const way = armDirection(a, arrive);
      const run = openRun(base, way);
      if (run < ARM_LENGTH && bot.blockAt(base.plus(STEP[way].scaled(run + 1))) === null) loaded = false;
      // Its walls too: one that isn't loaded isn't an open one
      for (let k = 1; k <= run && loaded; k++) {
        for (const side of [STEP[RIGHT[way]], STEP[LEFT[way]]]) if (bot.blockAt(base.plus(STEP[way].scaled(k)).plus(side)) === null) loaded = false;
      }
      const what = run === 0 ? "cave" : judgeRun(base, way, run, wall);
      if (what === "unsure") sure = false;
      dug[a] = what === "dug" ? run : 0;
    }
    if (!loaded) continue;
    if (sure) known[String(level)] = dug;
    else unsure.push(level);
  }
  return { known, unsure };
}

// Floors it told the owner it can't tell the sleeves of (once since it connected)
const unsureTold = new Set<number>();

/** Its older floors' sleeves written down, once each (see measureFloors); those it can't tell are said and left alone. */
async function learnFloors(): Promise<void> {
  const rec = mineRecord();
  if (!rec || !bot.entity) return;
  const { known, unsure } = measureFloors(rec);
  const levels = Object.keys(known);
  if (levels.length > 0) {
    for (const l of levels) console.log(`Mine: the ${floorName(Number(l))}'s sleeves written down: ${ARMS.map((a) => `${a} ${known[l]![a]}`).join(", ")}.`);
    await patchMine((now) => ({ floorsDug: { ...now.floorsDug, ...known } }));
  }
  for (const l of unsure.filter((l) => !unsureTold.has(l))) {
    unsureTold.add(l);
    report(`I can't tell which tunnels on my mine's ${floorName(l)} are mine and which are caves, so I'm leaving them as they are.`);
  }
}

/**
 * The cells its sleeves and pokeholes look out from for caves: the sleeves
 * as far as they're dug, and each pokehole as long as it's known to be.
 */
export function tunnelCells(rec: MineRecord): Vec3[] {
  // (worked out once a save: it's all of its mine, and asked for over and over)
  const key = keptFor(rec);
  if (key !== null && tunnelsKept && tunnelsKept.savedAt === rec.savedAt && tunnelsKept.key === key) return tunnelsKept.cells;
  const room = new Set(overPaths(rec, (p) => dugRooms(p).flatMap((l) => roomSpace(p.start, p.direction, p.stairs, l, p.turns))).map((c) => c.toString()));
  const cells = once(overPaths(rec, (p) => floorsAsDug(p, 0))).filter((c) => !room.has(c.toString()));
  if (key !== null) tunnelsKept = { key, savedAt: rec.savedAt, cells };
  return cells;
}
let tunnelsKept: { key: string; savedAt?: number; cells: Vec3[] } | null = null;

const SIX: readonly Pos[] = [
  { x: 1, y: 0, z: 0 }, { x: -1, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }, { x: 0, y: -1, z: 0 }, { x: 0, y: 0, z: 1 }, { x: 0, y: 0, z: -1 },
];

/**
 * Where tunnel cells (`cells`, the open ones) touch open cave: any open
 * neighbour (tip, sides, roof, floor) that isn't one of its own dug cells
 * (`own`), nor water, lava or a torch. Pure over `open`.
 */
export function caveOpenings(cells: Pos[], own: Set<string>, open: (p: Pos) => boolean): Pos[] {
  const key = (p: Pos): string => `(${p.x}, ${p.y}, ${p.z})`;
  const seen = new Set<string>();
  const out: Pos[] = [];
  for (const c of cells) {
    if (!open(c)) continue; // not dug (yet): nothing open there
    for (const d of SIX) {
      const n = { x: c.x + d.x, y: c.y + d.y, z: c.z + d.z };
      const k = key(n);
      if (seen.has(k) || own.has(k)) continue;
      seen.add(k);
      if (open(n)) out.push(n);
    }
  }
  return out;
}

// Ways out of its tunnels that stay open (Vec3 strings): into its geodes (skills/geode)
let waysKept: () => Set<string> = () => new Set();

/** Sets which ways out of its tunnels stay open. */
export function setWaysKept(ways: () => Set<string>): void {
  waysKept = ways;
}

/** These openings but the ones that stay open. */
export function notKept(holes: Pos[]): Pos[] {
  if (holes.length === 0) return holes;
  const kept = waysKept();
  return kept.size === 0 ? holes : holes.filter((h) => !kept.has(new Vec3(h.x, h.y, h.z).toString()));
}

// An air pocket this big or more is a cave to seal; smaller ones are left
// open (owner, 2026-11-28: "small air pockets aren't the problem, mobs won't
// spawn there; under 100 air blocks")
export const SMALL_POCKET = 100;

/**
 * The cave openings to plug: those whose air pocket (the air joined to them,
 * not its own tunnel cells, `own`) has SMALL_POCKET cells or more. A pocket
 * that meets water or lava, or runs out of what it knows (unloaded), counts
 * as big. Openings into one pocket share its size. Pure over `nameAt`.
 */
export function openingsToPlug(holes: Pos[], own: Set<string>, nameAt: (p: Pos) => string | null, limit = SMALL_POCKET): Pos[] {
  return toPlug(airPockets(holes, own, nameAt, limit), own, nameAt);
}

/** An air pocket behind cave openings: its openings, its air cells (all of them when small) and whether it's big. */
export type AirPocket = { holes: Pos[]; cells: Pos[]; big: boolean };

/**
 * The air pockets behind these openings (see openingsToPlug): the air
 * joined to each opening, not its own tunnel cells (`own`), counted up to
 * `limit`. Openings into one pocket share it. Pure over `nameAt`.
 */
export function airPockets(holes: Pos[], own: Set<string>, nameAt: (p: Pos) => string | null, limit = SMALL_POCKET): AirPocket[] {
  const key = (p: Pos): string => `(${p.x}, ${p.y}, ${p.z})`;
  const done = new Set<string>();
  const out: AirPocket[] = [];
  for (const h of holes) {
    if (done.has(key(h))) continue;
    const seen = new Map<string, Pos>([[key(h), h]]);
    const queue: Pos[] = [h];
    let big = false;
    while (queue.length > 0 && !big) {
      const c = queue.shift()!;
      for (const d of SIX) {
        const n = { x: c.x + d.x, y: c.y + d.y, z: c.z + d.z };
        const k = key(n);
        if (seen.has(k) || own.has(k)) continue;
        const name = nameAt(n);
        if (name === null || /water|lava/.test(name)) {
          big = true;
          break;
        }
        if (!/^(air|cave_air)$/.test(name) && !/torch/.test(name)) continue;
        seen.set(k, n);
        if (seen.size >= limit) {
          big = true;
          break;
        }
        queue.push(n);
      }
    }
    const mine = holes.filter((o) => seen.has(key(o)));
    for (const o of mine) done.add(key(o));
    done.add(key(h));
    out.push({ holes: mine.length > 0 ? mine : [h], cells: [...seen.values()], big });
  }
  return out;
}

// A fall this far from where it stands hurts, and the pathfinder walks
// along its tunnels by what it knows of them: an opening that drops this far
// is closed off however small the pocket behind it is
export const DROP_DEPTH = 3;

/**
 * The openings one could fall through: beside or under one of its own cells
 * (`own`), with open air under them down DROP_DEPTH blocks or more from where
 * it would stand (or down to what it doesn't know). Water at the bottom
 * breaks a fall. Pure over `nameAt`.
 */
export function dropOpenings(holes: Pos[], own: Set<string>, nameAt: (p: Pos) => string | null): Pos[] {
  const key = (p: Pos): string => `(${p.x}, ${p.y}, ${p.z})`;
  const air = (p: Pos): boolean | null => {
    const n = nameAt(p);
    return n === null ? null : /^(air|cave_air)$/.test(n) || /torch/.test(n);
  };
  return holes.filter((h) => {
    const over = own.has(key({ x: h.x, y: h.y + 1, z: h.z }));
    const beside = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => own.has(key({ x: h.x + dx!, y: h.y, z: h.z + dz! })));
    if (!over && !beside) return false;
    const stand = over ? h.y + 1 : h.y;
    // Open from the opening down to DROP_DEPTH under where it stands: it'd fall that far
    for (let y = h.y; y >= stand - DROP_DEPTH; y--) {
      const open = air({ x: h.x, y, z: h.z });
      if (open === null) return true;
      if (!open) return false;
    }
    return true;
  });
}

/** The openings of these pockets to plug: all of a big one's, and those of a small one one could fall through. */
function toPlug(pockets: AirPocket[], own: Set<string>, nameAt: (p: Pos) => string | null): Pos[] {
  return pockets.flatMap((p) => (p.big ? p.holes : dropOpenings(p.holes, own, nameAt)));
}

// Small pockets it left open lately, and the holes of the ore it just mined:
// the ore in their walls is mined next
let pocketsLeft: Pos[] = [];

/** The openings to plug, live: small pockets left open (logged). */
function bigCaveOpenings(holes: Pos[], own: Set<string>): Pos[] {
  if (holes.length === 0) return holes;
  const nameAt = (p: Pos): string | null => bot.blockAt(new Vec3(p.x, p.y, p.z))?.name ?? null;
  const pockets = airPockets(holes, own, nameAt);
  const plug = toPlug(pockets, own, nameAt);
  const small = pockets.filter((p) => !p.big);
  if (small.length > 0) {
    const left = small.reduce((n, p) => n + p.holes.length, 0) - toPlug(small, own, nameAt).length;
    if (left > 0) console.log(`Mine: ${left} opening(s) into a small air pocket (under ${SMALL_POCKET} blocks) left open.`);
    // Its ore is mined next (owner: "if there is the ore, mine it")
    pocketsLeft.push(...small.flatMap((p) => p.cells));
  }
  return [...new Map(plug.map((h) => [`${h.x},${h.y},${h.z}`, h])).values()];
}

// Ore in pockets it found no way to (until it's restarted)
const outOfReachOre = new Set<string>();

// How far off it and the ore the way to it may go
const POCKET_ROOM = 12;

// Ore blocks taken out of one pocket's walls at most (the vein behind them included)
const POCKET_ORE_MAX = 48;

// A pocket can wind off through gaps it doesn't fit through: after this many
// walks that found no way, the ore this close to them is left alone too
const NO_WAY_WALKS = 2;
const SAME_PATCH = 4;

/**
 * The ore in the walls of the small air pockets it left open (owner,
 * 2026-11-28: the coal in a pocket's roof was left as it dug on): each
 * walked to (into the pocket: under 100 blocks, nothing spawns there) and
 * mined, with the vein behind it. Only what's within MINE_LEASH of where it
 * stands: its sleeves are looked along on every floor, and a pocket on
 * another one isn't worth the stairs (mineOreBeside goes to those). `dug`:
 * its own cells, when it's in the middle of a tunnel that isn't all written
 * down yet; what it mines is added. How many blocks.
 */
async function minePocketsLeft(dug = new Set<string>()): Promise<number> {
  if (pocketsLeft.length === 0 || !bot.entity) return 0;
  const cells = [...new Map(pocketsLeft.map((p) => [`${p.x},${p.y},${p.z}`, new Vec3(p.x, p.y, p.z)])).values()];
  pocketsLeft = [];
  const nameAt = (p: Vec3): string | null => bot.blockAt(p)?.name ?? null;
  const pickaxe = bestPickaxe();
  const from = bot.entity.position.clone();
  const noWay: Vec3[] = [];
  const ores = veinFrom(cells.filter((c) => withinLeash(from, c) && openAir(c)), nameAt, () => true, POCKET_ORE_MAX).filter((o) => {
    const name = nameAt(o) ?? "";
    return withinLeash(from, o) && pickaxe !== null && catalog().canHarvest(name, pickaxe) && !oreCapped(name) && !outOfReachOre.has(o.toString());
  });
  if (ores.length === 0) return 0;
  const { breakBlock } = await import("../core/primitives");
  const { couldFetchFrom } = await import("../actions/dropWay");
  const { collectDrops } = await import("../actions/pickup");
  const holes: Vec3[] = [];
  for (const o of ores) {
    if (isCommandCancelled() || hurtInTheMine() || bagNearlyFull()) break;
    // (what's behind the first blocks may hold water or lava back; sculk that would hear it mined)
    if (!/_ore$/.test(nameAt(o) ?? "") || holdsBackLiquid(o) || sculkListenerNear(o)) continue;
    if (!withinReach(o)) {
      if (noWay.filter((p) => p.distanceTo(o) <= SAME_PATCH).length >= NO_WAY_WALKS) {
        outOfReachOre.add(o.toString());
        continue;
      }
      // Through the pocket, not through the rock: only what's right by the ore
      // (and only round here: with no way, it searched its whole mine)
      const me = bot.entity.position.floored();
      const roundHere = (p: Pos): boolean => [me, o].some((c) => Math.max(Math.abs(c.x - p.x), Math.abs(c.y - p.y), Math.abs(c.z - p.z)) <= POCKET_ROOM);
      setStepRule("pocket", (b) => isAnyReflexActive() || roundHere(b.position));
      const there = await diggingOnly((p) => inOwnPassage(p) || o.distanceTo(new Vec3(p.x, p.y, p.z)) <= 2, () =>
        whileGathering(() => goTo(new pf.goals.GoalNear(o.x, o.y, o.z, 2), { thoughtLonger: true }))
      ).finally(() => setStepRule("pocket", null));
      if (!there.ok) {
        // No way to it: not looked for again on every pass
        if (there.reason === "unreachable" || there.reason === "timeout") {
          outOfReachOre.add(o.toString());
          noWay.push(o);
        }
        continue;
      }
    }
    if (!couldFetchFrom(o)) {
      outOfReachOre.add(o.toString());
      continue;
    }
    if ((await breakBlock(o)).ok) {
      holes.push(o);
      minedOre.add(o.toString());
      dug.add(o.toString());
    }
  }
  const got = holes.length;
  const rec = mineRecord();
  if (got > 0 && rec) {
    // A cave behind that ore: closed off before anything else (never its own
    // tunnel, the part it's digging now included)
    const own = new Set([...ownCells(rec), ...dug, ...cells.map((c) => c.toString())]);
    const caves = bigCaveOpenings(notKept(caveOpenings(holes, own, openAir)), own);
    if (caves.length > 0) await plugCave(caves, own, "the ore I mined opens into a cave");
    await collectDrops(4, { vein: new Set(holes.map(String)) });
    console.log(`Mine: mined ${got} ore in the small air pockets and holes beside my tunnels.`);
  }
  return got;
}

// After a pass that plugged nothing, the next waits this long (game test:
// three passes in 90 s, two of them plugging nothing)
const SEAL_RETRY_MS = 5 * 60_000;
let sealIdleUntil = 0;

/**
 * Its sleeves and pokeholes sealed off from the big caves they open into:
 * all of them near it, or those of the cells `only` picks (then at once,
 * however long ago the last pass was). How many openings it plugged.
 */
export async function sealTunnelCaves(only?: (c: Vec3) => boolean): Promise<number> {
  if (!only && Date.now() < sealIdleUntil) return 0;
  await learnPokes();
  const rec = mineRecord();
  if (!rec || !bot.entity) return 0;
  const own = ownCells(rec);
  const all = tunnelCells(rec);
  const inRange = (c: Vec3): boolean => (only ? only(c) : bot.entity.position.distanceTo(c) <= LOOK_AFTER_RANGE);
  let cells = all.filter(inRange);
  const holes = bigCaveOpenings(notKept(caveOpenings(cells, own, openAir)), own);
  if (!only) {
    // Openings one could fall through anywhere in its mine, its stairs too:
    // its walks go all over it
    const far = [...all.filter((c) => !inRange(c)), ...overPaths(rec, (p) => mineStairCells(p.start, p.direction, p.stairs, p.level, p.turns, p.sideFrom).walk)];
    const nameAt = (p: Pos): string | null => bot.blockAt(new Vec3(p.x, p.y, p.z))?.name ?? null;
    const seen = new Set(holes.map((h) => `${h.x},${h.y},${h.z}`));
    const drops = dropOpenings(notKept(caveOpenings(far, own, openAir)), own, nameAt).filter((h) => !seen.has(`${h.x},${h.y},${h.z}`));
    if (drops.length > 0) {
      console.log(`Mine: ${drops.length} opening(s) one could fall through further along my mine.`);
      holes.push(...drops);
      cells = [...cells, ...far];
    }
  }
  noteHolesLeft(holes);
  if (holes.length === 0) return 0;
  if (tooManyOpenings(holes.length, "my tunnels", only ? TOO_MANY_OPENINGS : TOO_MANY_TUNNEL_OPENINGS)) {
    sealIdleUntil = Date.now() + SEAL_RETRY_MS;
    return 0;
  }
  const near = cells.filter((c) => holes.some((h) => Math.abs(h.y - c.y) <= 4 && Math.hypot(h.x - c.x, h.z - c.z) <= 6));
  const plugged = await plugFromInside(holes, near, `my tunnels open into a cave (${holes.length} openings)`, own);
  if (!only && plugged === 0) sealIdleUntil = Date.now() + SEAL_RETRY_MS;
  return plugged;
}

/** Open at `p`: air, or a torch (an opening with a torch in it is still one), never water or lava. */
const openAir = (p: Pos): boolean => {
  const b = bot.blockAt(new Vec3(p.x, p.y, p.z));
  return b !== null && b.boundingBox === "empty" && !/water|lava/.test(b.name);
};

/** True while the pokehole off `cell` (its sleeve's column) still opens into a big cave. */
function pokeOpensOut(cell: Vec3, across: Vec3): boolean {
  const rec = mineRecord();
  if (!rec) return false;
  const own = ownCells(rec);
  const its = new Set(pokeColumn(cell, across, 0, POKE_LENGTH).map((c) => c.toString()));
  const cells = tunnelCells(rec).filter((c) => its.has(c.toString()));
  const holes = notKept(caveOpenings(cells, own, openAir));
  const nameAt = (p: Pos): string | null => bot.blockAt(new Vec3(p.x, p.y, p.z))?.name ?? null;
  return toPlug(airPockets(holes, own, nameAt), own, nameAt).length > 0;
}

/** A pokehole's cells from its `from`th block to its `to`th (0: the sleeve's own column). Pure. */
const pokeColumn = (cell: Vec3, across: Vec3, from: number, to: number): Vec3[] => {
  const out: Vec3[] = [];
  for (let q = from; q <= to; q++) for (let dy = 0; dy < POKE_HEIGHT; dy++) out.push(cell.plus(across.scaled(q)).offset(0, dy, 0));
  return out;
};

// How often it tries to close off a pokehole's cave before it leaves there
const CLOSE_TRIES = 2;

/** To a cell of its tunnels; out in a cave, back into its mine first. */
export async function backTo(cell: Vec3): Promise<ActionResult> {
  const there = await goToStep(cell);
  if (there.ok || isCommandCancelled() || minePlace(bot.entity.position)?.where === "in") return there;
  const back = await backToMyStairs();
  return back.ok ? goToStep(cell) : back;
}

/**
 * The cave a pokehole just opened into closed off, before anything else is
 * dug: at the end of the pokehole, or else right at its mouth, from the
 * sleeve (rock all round it there: always something to place against). True
 * when it's closed.
 */
async function closePoke(level: number, arm: ArmName, k: number, sd: 1 | -1, cell: Vec3, across: Vec3): Promise<boolean> {
  return holdingOn(() => closePokeNow(level, arm, k, sd, cell, across));
}

async function closePokeNow(level: number, arm: ArmName, k: number, sd: 1 | -1, cell: Vec3, across: Vec3): Promise<boolean> {
  const its = new Set(pokeColumn(cell, across, 0, POKE_LENGTH).map((c) => c.toString()));
  for (let go = 0; go < CLOSE_TRIES && !isCommandCancelled() && pokeOpensOut(cell, across); go++) await sealTunnelCaves((c) => its.has(c.toString()));
  if (isCommandCancelled() || !pokeOpensOut(cell, across)) return !isCommandCancelled();
  console.log(`Mine: my pokehole at ${cell} is still open to a cave; closing it off at its mouth.`);
  await waitForMobs();
  const mouth = pokeColumn(cell, across, 1, 1);
  // From the sleeve, never from out in the cave: that would shut it out there
  if (!(await backTo(cell)).ok || isCommandCancelled()) return false;
  const rec = mineRecord();
  const own = rec ? ownCells(rec) : new Set<string>();
  const put: Pos[] = [];
  for (const c of mouth) {
    if (isCommandCancelled()) break;
    if (!openAir(c) || (await ensureBlock(c, (p) => own.has(p.toString()), CAVE_FILL))) put.push({ x: c.x, y: c.y, z: c.z });
  }
  if (mouth.some((c) => openAir(c))) return false;
  await patchMine((now) => ({ pokesDug: withPoke(now.pokesDug ?? {}, level, arm, k, sd, 0), cavePlugs: [...now.cavePlugs, ...put] }));
  return !pokeOpensOut(cell, across);
}

/**
 * A floor's room with the stairs' space across it, up to their full height:
 * the stairs have no side walls there (the room is), and they're higher
 * than the room. Pure.
 */
export function roomSpace(start: Pos, dir: DirectionType, stairs: number, level: number, turns: Turn[] = []): Vec3[] {
  const h = hubStep(level);
  const hub = stepAt(start, dir, h, turns);
  const arrive = dirAt(dir, h, turns);
  const out: Vec3[] = [];
  for (const [a, b] of ROOM_CELLS) for (let dy = 0; dy < ROOM_HEIGHT; dy++) out.push(hub.plus(STEP[RIGHT[arrive]].scaled(a)).plus(STEP[arrive].scaled(b)).offset(0, dy, 0));
  for (let i = h; i <= h + FLAT_STEPS && i < stairs; i++) {
    const s = stepAt(start, dir, i, turns);
    for (let dy = 0; dy <= STAIR_HEADROOM; dy++) out.push(s.offset(0, dy, 0));
  }
  return out;
}

/** A floor's room that opens into a big cave: where, and the room's own space. */
type OpenRoom = { level: number; hub: Vec3; holes: Pos[]; space: Vec3[] };

/**
 * The rooms it has dug that still open into a big cave. Every floor's, not
 * only the one it works on: its stairs cross each room, so every trip
 * passes them. A sleeve never dug counts as rock, also where a cave is; a
 * floor it has no record of is left alone.
 */
export function openRooms(rec: MineRecord, own: Set<string>): OpenRoom[] {
  const out: OpenRoom[] = [];
  for (const level of dugRooms(rec)) {
    if (!sleevesKnown(rec, level)) continue; // it can't tell a sleeve from a cave there
    const { space, around } = roomOpenings(rec, level, own);
    const holes = around.length > 0 ? openingsToPlug(around, own, (p) => bot.blockAt(new Vec3(p.x, p.y, p.z))?.name ?? null) : [];
    if (holes.length > 0) out.push({ level, hub: stepAt(rec.start, rec.direction, hubStep(level), rec.turns), holes, space });
  }
  return out;
}

/** A floor's room's space, and the open cells round it that aren't its own. */
function roomOpenings(rec: MineRecord, level: number, own: Set<string>): { space: Vec3[]; around: Pos[] } {
  const open = (p: Pos): boolean => {
    const b = bot.blockAt(new Vec3(p.x, p.y, p.z));
    return b !== null && b.boundingBox === "empty" && !/water|lava|torch|_sign$/.test(b.name);
  };
  const space = roomSpace(rec.start, rec.direction, rec.stairs, level, rec.turns);
  return { space, around: caveOpenings([...space, ...nicheCells(rec, level)], new Set([...own, ...space.map((c) => c.toString())]), open) };
}

export const ownCellsForRooms = ownCells;

/**
 * Every room it has dug closed off from the caves beside it, standing in
 * the room: mobs come in from there, and running from one can end over a
 * drop. Blocks for it are only ever fetched from its chests: no digging
 * beside an open cave.
 */
async function sealRooms(): Promise<void> {
  await learnFloors();
  for (let go = 0; go < 3; go++) {
    const rec = mineRecord();
    if (!rec || !bot.entity || isCommandCancelled()) return;
    const own = ownCellsForRooms(rec);
    const rooms = openRooms(rec, own);
    if (rooms.length === 0) return;
    for (const r of rooms) {
      if (isCommandCancelled()) return;
      if (tooManyOpenings(r.holes.length, `the ${floorName(r.level)}'s room`, TOO_MANY_ROOM_OPENINGS)) continue;
      await stockStairsFillers(r.holes.length + ROOM_SUPPORTS, { dig: false });
      if (isCommandCancelled()) return;
      if (!(await goToStep(r.hub)).ok) continue;
      await plugFromInside(r.holes, r.space, `my ${floorName(r.level)}'s room opens into a cave (${r.holes.length} openings)`, own);
    }
  }
}
// Blocks for supports, beyond a room's openings
const ROOM_SUPPORTS = 8;

/**
 * The rooms closed first: null when they are, else why it doesn't mine on.
 * It doesn't stay down there beside an open cave, but goes up.
 */
async function roomsClosed(): Promise<ActionResult | null> {
  await sealRooms();
  if (isCommandCancelled()) return fail("aborted", "stopped");
  const rec = mineRecord();
  const left = rec ? openRooms(rec, ownCellsForRooms(rec)) : [];
  if (left.length === 0) return null;
  const r = left[0]!;
  const where = r.holes[0]!;
  console.log(`Mine: the ${floorName(r.level)}'s room is still open to a cave in ${r.holes.length} place(s), the first at (${where.x}, ${where.y}, ${where.z}); up till it can be closed.`);
  await upFromTheMine();
  return fail("not_ready", `my mine's ${floorName(r.level)} is open to a cave (${r.holes.length} openings); no mining there till I've closed it`);
}

// A cave is closed off from right inside its own tunnel, a few blocks that
// keep the mobs out: only a mob at arm's length or being badly hurt puts
// that off (a mob further off in the cave is why it has to be closed)
const SEAL_HEALTH = 10;
const SEAL_MOB_RANGE = 4;
// How long it waits for one to be fought off, at most
const MOBS_WAIT_MS = 10_000;

/** Waits while a mob is at arm's length (its reflexes fight it). False when one still is, or it's badly hurt. */
async function waitForMobs(): Promise<boolean> {
  const { getPriorityTargets } = await import("../actions/combat");
  const until = Date.now() + MOBS_WAIT_MS;
  for (;;) {
    if ((bot.health ?? 20) < SEAL_HEALTH) return false;
    if (getPriorityTargets(SEAL_MOB_RANGE).length === 0) return true;
    if (Date.now() > until || isCommandCancelled()) return false;
    await new Promise((r) => setTimeout(r, 500));
  }
}
// How far from an opening it can stand to plug it
const PLUG_REACH = 4.5;

// Openings it plugs at a time, and how many found at once mean that what it
// takes for its own there is wrong: nothing is plugged, and the owner's told
export const PLUGS_AT_ONCE = 32;
export const TOO_MANY_OPENINGS = 64;
// All its tunnels near it: more of them can open into a cave at once
const TOO_MANY_TUNNEL_OPENINGS = 160;
// A room it dug can't have more than its own size: with cave all round it
// and its floor and stairs whole that's 65 to 70, and it has to be closable
export const TOO_MANY_ROOM_OPENINGS = 96;
const tooManyTold = new Set<string>();

/** True (and said, once since it connected) when that many openings can't be right. */
function tooManyOpenings(n: number, where: string, limit = TOO_MANY_OPENINGS): boolean {
  if (n <= limit) return false;
  console.log(`Mine: ${n} openings to plug by ${where} can't be right; leaving them all.`);
  if (!tooManyTold.has(where)) {
    tooManyTold.add(where);
    report(`Something's off with my map of my mine: ${n} cave openings by ${where}. I'm not plugging any of them.`);
  }
  return true;
}

/**
 * Where to stand in its own tunnels to plug an opening: the column beside
 * it, else the nearest one in reach (a furnace or a chest may stand beside
 * it). Never in the opening's own column, nor where it can't stand
 * (`standable`). `columns`: "x,z" of its cells to their floor's y. Pure.
 */
export function plugStands(hole: Pos, columns: Map<string, number>, standable: (p: Pos) => boolean): Vec3[] {
  const out: { at: Vec3; beside: boolean; d: number }[] = [];
  for (let dx = -4; dx <= 4; dx++) {
    for (let dz = -4; dz <= 4; dz++) {
      if (dx === 0 && dz === 0) continue;
      const y = columns.get(`${hole.x + dx},${hole.z + dz}`);
      if (y === undefined) continue;
      const at = new Vec3(hole.x + dx, y, hole.z + dz);
      const d = Math.hypot(dx, dz, hole.y + 0.5 - (y + 1.62));
      if (d <= PLUG_REACH && standable(at)) out.push({ at, beside: Math.abs(dx) + Math.abs(dz) === 1, d });
    }
  }
  return out.sort((a, b) => Number(b.beside) - Number(a.beside) || a.d - b.d).map((s) => s.at);
}

/**
 * Plugs cave openings standing in its own tunnel beside each one, never out
 * in the cave (game test: sealing a mineshaft cavern's openings it walked
 * out among the mobs and a zombie killed it); stops while badly hurt or with
 * a mob right by it. Each plug is remembered (put back if broken). How many.
 * `from0`: the cells it may stand in; `own`: all its own cells (no support
 * goes in one).
 */
async function plugFromInside(allHoles: Pos[], from0: Vec3[], why: string, own: Set<string>): Promise<number> {
  noteHolesLeft(allHoles);
  return holdingOn(() => plugFromInsideNow(allHoles, from0, why, own));
}

async function plugFromInsideNow(allHoles: Pos[], from0: Vec3[], why: string, own: Set<string>): Promise<number> {
  // The nearest ones; the rest another time
  const from = bot.entity.position;
  const holes = [...allHoles].sort((a, b) => from.distanceTo(new Vec3(a.x, a.y, a.z)) - from.distanceTo(new Vec3(b.x, b.y, b.z))).slice(0, PLUGS_AT_ONCE);
  const columns = new Map<string, number>(); // (x,z) of its cells -> their floor y
  for (const c of from0) {
    const k = `${c.x},${c.z}`;
    columns.set(k, Math.min(columns.get(k) ?? c.y, c.y));
  }
  // Enough to plug them all with first (game test: "nothing to fill the hole" after 5)
  if (blocksCarried() < holes.length) await stockStairsFillers(holes.length, { dig: false, far: false });
  const standable = (p: Pos): boolean => {
    const b = (dy: number) => bot.blockAt(new Vec3(p.x, p.y + dy, p.z))?.boundingBox;
    return b(0) === "empty" && b(1) === "empty" && b(-1) === "block";
  };
  const ownSet = new Set([...own, ...from0.map((c) => c.toString())]);
  const keepClear = (p: Vec3): boolean => ownSet.has(p.toString());
  // Nothing to plug with: no walking from opening to opening for nothing
  if (!CAVE_FILL.some((n) => bot.inventory.items().some((i) => i.name === n))) {
    console.log(`Mine: ${why}; nothing to plug them with, so they wait.`);
    return 0;
  }
  const placed: Pos[] = [];
  let skipped = 0;
  // Stands it couldn't get to: the other openings by them aren't tried again this pass
  const unreachable = new Set<string>();
  const sorted = [...holes].sort((a, b) => bot.entity.position.distanceTo(new Vec3(a.x, a.y, a.z)) - bot.entity.position.distanceTo(new Vec3(b.x, b.y, b.z)));
  for (const h of sorted) {
    if (isCommandCancelled()) break;
    if (!(await waitForMobs())) {
      console.log("Mine: a mob right by me, or hurt; the rest of the cave openings wait.");
      break;
    }
    const hole = new Vec3(h.x, h.y, h.z);
    // A column of its own tunnel by the opening, to stand in
    // (never the column right over or under it: over a hole in the floor it'd fall in)
    const stand = plugStands(h, columns, standable).find((p) => !unreachable.has(p.toString()));
    if (!stand) {
      skipped++;
      continue;
    }
    if (!bot.entity.position.floored().equals(stand) && !(await pathing.withRules({ digCost: 100 }, () => goTo(new pf.goals.GoalBlock(stand.x, stand.y, stand.z)))).ok) {
      unreachable.add(stand.toString());
      skipped++;
      continue;
    }
    if (bot.entity.position.offset(0, 1.62, 0).distanceTo(hole.offset(0.5, 0.5, 0.5)) > PLUG_REACH) {
      skipped++;
      continue;
    }
    if (/torch/.test(bot.blockAt(hole)?.name ?? "")) await (await import("../core/primitives")).breakBlock(hole);
    if (await ensureBlock(hole, keepClear, CAVE_FILL)) placed.push({ x: hole.x, y: hole.y, z: hole.z });
  }
  console.log(`Mine: ${why}; plugged ${placed.length} of ${holes.length} from inside${skipped ? ` (${skipped} out of reach from my tunnels)` : ""}.`);
  const rec = mineRecord();
  if (rec && placed.length > 0) {
    await patchMine((now) => ({ cavePlugs: [...now.cavePlugs, ...placed] }));
  }
  return placed.length;
}

const FALLS = /^(gravel|sand|red_sand|suspicious_gravel|suspicious_sand)$/;

/**
 * Gravel and sand fallen into a sleeve's own cells (from `base`, `dug`
 * blocks going `way`), dug out nearest first, each column from the top.
 * How many it dug.
 */
async function digOutFallen(base: Vec3, way: DirectionType, dug: number): Promise<number> {
  const fallen: Vec3[] = [];
  for (let k = 1; k <= dug; k++) for (let dy = SLEEVE_HEIGHT - 1; dy >= 0; dy--) {
    const c = base.plus(STEP[way].scaled(k)).offset(0, dy, 0);
    if (FALLS.test(bot.blockAt(c)?.name ?? "")) fallen.push(c);
  }
  if (fallen.length === 0) return 0;
  const here = bot.entity.position;
  // Nearest column first; in a column, the top first (what's under it stays put)
  fallen.sort((a, b) => Math.round(a.distanceTo(here)) - Math.round(b.distanceTo(here)) || b.y - a.y);
  const { breakBlockAtResult } = await import("../actions/blockBreaking");
  let dugOut = 0;
  for (const c of fallen.slice(0, 24)) {
    if (isCommandCancelled()) break;
    if (!FALLS.test(bot.blockAt(c)?.name ?? "")) continue;
    if ((await breakBlockAtResult(c.x, c.y, c.z)).ok) dugOut++;
  }
  if (dugOut > 0) console.log(`Mine: dug ${dugOut} block${dugOut === 1 ? "" : "s"} of gravel or sand out of my tunnel.`);
  return dugOut;
}

// --- Caves its tunnels run into (owner) ---------------------------------------
// A pokehole that meets a cave ends there, the opening plugged; a sleeve
// crosses a short gap as a closed tube (floor, walls, roof) and ends at a big
// cave, its face plugged. Ore it can see from the opening is mined first, from
// inside the tunnel. Each plug is remembered and put back if it's broken.
const CAVE_FILL = ["cobblestone", "cobbled_deepslate", "dirt"];
// Open columns ahead that make a cave "big": a sleeve ends there instead of crossing
export const BIG_CAVE = 7;

/**
 * What a cave means for a tunnel at one column. `open(c)`: open cave air at
 * c (not its own dug tunnels, not water, lava or a torch). Pure.
 * - before the column is dug: "go" (no cave, or a sleeve's short gap),
 *   or "plug" (the face) and stop;
 * - after: the open blocks round it to plug, and whether the tunnel stops.
 */
export function caveAt(
  kind: "poke" | "sleeve",
  col: Pos,
  ahead: Pos,
  across: [Pos, Pos],
  height: number,
  open: (c: Pos) => boolean
): { before: Pos[]; stopBefore: boolean; around: Pos[]; stopAfter: boolean } {
  const at = (c: Pos, dx: number, dy: number, dz: number): Pos => ({ x: c.x + dx, y: c.y + dy, z: c.z + dz });
  const column = (c: Pos): Pos[] => Array.from({ length: height }, (_, y) => at(c, 0, y, 0));
  const face = [...column(col), at(col, 0, -1, 0)].filter(open);
  let stopBefore = face.length > 0;
  if (stopBefore && kind === "sleeve") {
    // A short gap is crossed as a tube: how many columns of cave from here
    let gap = 0;
    for (let c = col; gap < BIG_CAVE && [...column(c), at(c, 0, -1, 0)].some(open); c = at(c, ahead.x, 0, ahead.z)) gap++;
    stopBefore = gap >= BIG_CAVE;
  }
  const around: Pos[] = [];
  for (const side of across) for (let y = 0; y < height; y++) around.push(at(col, side.x, y, side.z));
  around.push(at(col, 0, height, 0));
  const holes = around.filter(open);
  return { before: stopBefore ? face : [], stopBefore, around: holes, stopAfter: holes.length > 0 && kind === "poke" };
}

/** The checks a sleeve or pokehole runs at each column: for caves, and for room in its bag. */
export function caveHooks(kind: "poke" | "sleeve", way: DirectionType, height: number): ColumnHooks {
  const rec = mineRecord();
  const dugCells = new Set<string>();
  const plugs = new Set((rec?.cavePlugs ?? []).map((p) => new Vec3(p.x, p.y, p.z).toString()));
  if (rec) {
    // Only what it's known to have dug: a planned pokehole's cells can be cave
    // air, and counted as its own they were never closed off
    for (const c of ownCells(rec)) dugCells.add(c);
  }
  const open = (p: Pos): boolean => {
    const c = new Vec3(p.x, p.y, p.z);
    const b = bot.blockAt(c);
    return b !== null && b.boundingBox === "empty" && !/water|lava|torch/.test(b.name) && !dugCells.has(c.toString());
  };
  const ahead = STEP[way];
  const across: [Pos, Pos] = [STEP[RIGHT[way]], STEP[LEFT[way]]];
  const what = kind === "poke" ? "pokehole" : "sleeve";
  // Never through its stairs' floor: a pokehole passes under it
  const stairFloors = rec ? stairFloorCells(rec.start, rec.direction, rec.stairs, rec.turns) : new Set<string>();
  return {
    keep: (p) => stairFloors.has(p.toString()),
    before: async (col) => {
      if (bagNearlyFull()) return "full";
      // Its own plug: the cave behind it is closed already (a pokehole dug on
      // with after it was cut off; a sleeve taken up again dug its own plug
      // out, then wasn't let walk into the cave opening it made, 3 tries)
      const face = Array.from({ length: height }, (_, dy) => col.offset(0, dy, 0));
      if (face.some((c) => plugs.has(c.toString()) && bot.blockAt(c)?.boundingBox === "block")) return "stop";
      // A short gap can be a cave mouth the last repair couldn't reach.
      // Close it from here before asking for a step the walk would refuse.
      if (face.slice(0, 2).some(unsealedHole)) {
        const holes = face.filter(open);
        if (holes.length) await plugCave(holes, dugCells, `my ${what} reaches a known cave opening at ${col}`);
        return "stop";
      }
      const cave = caveAt(kind, col, ahead, across, height, open);
      if (!cave.stopBefore) return "go";
      // A pokehole meeting a small air pocket digs on through it
      if (kind === "poke" && bigCaveOpenings(cave.before, dugCells).length === 0) return "go";
      await oreFromTheOpening();
      await plugCave(cave.before, dugCells, `my ${what} meets ${kind === "sleeve" ? "a big cave" : "a cave"} at ${col}`);
      return "stop";
    },
    after: async (col) => {
      // The column just dug is its own (never a cave opening)
      const column = Array.from({ length: height }, (_, dy) => new Vec3(col.x, col.y + dy, col.z));
      for (const c of column) dugCells.add(c.toString());
      // A cave beside it plugged first, then the ore the column uncovered
      // mined at once, standing where it is (owner: "a real player would
      // mine this out immediately"; architect review: per column, cave
      // first, ore holes counted as its own so they're never "a cave")
      const cave = caveAt(kind, col, ahead, across, height, open);
      // Small air pockets beside it are left open; only a real cave is plugged
      const around = bigCaveOpenings(cave.around, dugCells);
      // And the cave ahead, if it ends here for one
      const next = caveAt(kind, col.plus(ahead), ahead, across, height, open);
      const ends = next.stopBefore ? (kind === "poke" ? bigCaveOpenings(next.before, dugCells) : next.before) : [];
      // (a pokehole that ends for what's beside it: all that's open ahead too)
      around.unshift(...(ends.length > 0 || kind === "sleeve" || around.length === 0 ? ends : bigCaveOpenings(column.map((c) => c.plus(ahead)).filter(open), dugCells)));
      if (around.length > 0) {
        await oreFromTheOpening();
        await plugCave(around, dugCells, kind === "poke" ? `my pokehole opens into a cave at ${col}` : ends.length > 0 ? `my sleeve meets a big cave after ${col}` : `my sleeve crosses a cave at ${col}: walls and roof`);
      }
      await mineOreAround(column, dugCells);
      await minePocketsLeft(dugCells);
      return ends.length > 0 || (around.length > 0 && cave.stopAfter) ? "stop" : "go";
    },
  };
}

// Ore cells it has mined out of its own tunnels' walls, floor and roof: its
// own holes, never cave openings to seal (architect review)
const minedOre = new Set<string>();
// Ore blocks of one vein it follows from a tunnel, at most
export const VEIN_MAX = 32;

/**
 * The ore a tunnel's cells uncovered: ore face-adjacent to them, and the
 * vein behind it (ore touching ore), only what `inReach`, at most `max`,
 * nearest the tunnel first. Pure over `nameAt` and `inReach`.
 */
export function veinFrom(cells: Vec3[], nameAt: (p: Vec3) => string | null, inReach: (p: Vec3) => boolean, max = VEIN_MAX): Vec3[] {
  const queue = exposedOres(cells, nameAt).filter(inReach);
  const seen = new Set(queue.map((p) => p.toString()));
  const own = new Set(cells.map((p) => p.toString()));
  const out: Vec3[] = [];
  while (queue.length > 0 && out.length < max) {
    const p = queue.shift()!;
    out.push(p);
    for (const d of SIX) {
      const n = p.offset(d.x, d.y, d.z);
      const k = n.toString();
      if (seen.has(k) || own.has(k)) continue;
      seen.add(k);
      if (/_ore$/.test(nameAt(n) ?? "") && inReach(n)) queue.push(n);
    }
  }
  return out;
}

/** The best pickaxe it carries, or null. */
function bestPickaxe(): string | null {
  const c = catalog();
  return bot.inventory.items().filter((i) => c.toolKind(i.name) === "pickaxe").sort((a, b) => c.toolTier(b.name) - c.toolTier(a.name))[0]?.name ?? null;
}

// Ore it said it had to leave for a better pickaxe (said once a trip, not every column)
let leftSaid = new Set<string>();
// Ore it left because it couldn't get to its drop (said once, the same way)
const oreThatStays = new Set<string>();

/**
 * The ore the tunnel cells `cells` just uncovered mined at once, standing
 * where it is (no walking, no walls opened to the pathfinder): only ore its
 * pickaxe harvests (the rest is left for a better one and said so), never
 * with a full bag, and never what it couldn't get the drop of (left where
 * it is, it isn't lost); a hole in its floor is filled once the drops are
 * picked up. Each mined cell is added to `own`. How many it mined.
 */
async function mineOreAround(cells: Vec3[], own: Set<string>): Promise<number> {
  const nameAt = (p: Vec3): string | null => bot.blockAt(p)?.name ?? null;
  const ores = veinFrom(cells, nameAt, (p) => withinReach(p));
  if (ores.length === 0) return 0;
  const { breakBlock } = await import("../core/primitives");
  const { ensureBlock } = await import("../actions/digging");
  const { couldFetchFrom } = await import("../actions/dropWay");
  const pickaxe = bestPickaxe();
  const floorY = Math.min(...cells.map((c) => c.y));
  const left = new Set<string>();
  const inFloor: Vec3[] = [];
  const waited = new Set<string>();
  const vein = new Set<string>();
  for (const o of ores) {
    if (isCommandCancelled() || hurtInTheMine()) break;
    const name = nameAt(o) ?? "";
    if (!/_ore$/.test(name) || oreCapped(name) || holdsBackLiquid(o) || sculkListenerNear(o)) continue;
    if (!pickaxe || !catalog().canHarvest(name, pickaxe)) {
      left.add(name.replace(/^deepslate_/, "").replace(/_ore$/, ""));
      continue;
    }
    if (bot.inventory.emptySlotCount() === 0) break; // the trip's own pass and the haul home deal with it
    // (looked at once more after the rest: what's mined next to it opens a way)
    if (!couldFetchFrom(o)) {
      if (!waited.has(o.toString())) ores.push(o);
      else if (!oreThatStays.has(o.toString())) {
        oreThatStays.add(o.toString());
        console.log(`Mine: the ${name.replace(/_/g, " ")} at ${o} stays; I couldn't get to what it drops.`);
      }
      waited.add(o.toString());
      continue;
    }
    if (!(await breakBlock(o)).ok) continue;
    vein.add(o.toString());
    own.add(o.toString());
    minedOre.add(o.toString());
    // The rest of the vein is out of reach from here: gone after from its hole, next
    pocketsLeft.push(o);
    if (o.y === floorY - 1 && cells.some((c) => c.x === o.x && c.z === o.z)) inFloor.push(o);
  }
  const got = vein.size;
  if (got > 0) {
    const { pickupInTunnel } = await import("../actions/pickup");
    const stood = bot.entity.position.floored();
    await pickupInTunnel({ vein });
    // (out of the hole first, if that's where it picked up the last one)
    if (inFloor.length > 0 && bot.entity.position.y < floorY - 0.5 && !isCommandCancelled()) {
      await diggingOnly(() => false, () => goTo(new pf.goals.GoalBlock(stood.x, stood.y, stood.z)));
    }
    // Ore in its floor: the hole filled before the next step drops into it,
    // and only now, so that its drops aren't shut in under the block
    for (const o of inFloor) await ensureBlock(o, () => false, CAVE_FILL);
    console.log(`Mine: mined ${got} ore my tunnel uncovered.`);
  }
  const fresh = [...left].filter((k) => !leftSaid.has(k));
  if (fresh.length > 0) {
    for (const k of fresh) leftSaid.add(k);
    chatter(`Found ${fresh.join(" and ")} ore in my tunnel; it needs a better pickaxe than mine, so it waits for one.`, "mining");
  }
  return got;
}

/**
 * Ore it can see from where it stands, within reach, mined without stepping
 * out of its tunnel (owner: before plugging a cave, the ore in it it can see).
 */
async function oreFromTheOpening(): Promise<number> {
  const ids = Object.values(bot.registry.blocksByName).filter((b) => /_ore$/.test(b.name)).map((b) => b.id);
  const eyes = bot.entity.position.offset(0, 1.62, 0);
  const near = bot
    .findBlocks({ matching: ids, maxDistance: 5, count: 16 })
    .map((p) => bot.blockAt(p))
    .filter((b): b is NonNullable<typeof b> => b !== null && b.position.offset(0.5, 0.5, 0.5).distanceTo(eyes) <= 4.5 && bot.canSeeBlock(b));
  if (near.length === 0) return 0;
  const { breakBlock } = await import("../core/primitives");
  const { pickupNearbyItems } = await import("../actions/pickup");
  let got = 0;
  for (const b of near) {
    if (isCommandCancelled() || bot.inventory.emptySlotCount() === 0) break;
    if ((await breakBlock(b.position)).ok) got++;
  }
  if (got > 0) {
    await pickupNearbyItems(bot, 3);
    console.log(`Mine: mined ${got} ore I could see in the cave from my tunnel.`);
  }
  return got;
}

// Openings into a big cave or one could fall through that it has found and
// not closed yet: walks from its tunnels never step into one (the pathfinder
// goes by what it knows, and a block that fell away under a step it planned
// dropped it 9 blocks into a cave). Plugged, they're forgotten.
const holesLeft = new Map<string, Vec3>();

/** Remembers these openings as open until they're plugged (see holesLeft). */
function noteHolesLeft(holes: Pos[]): void {
  for (const h of holes) holesLeft.set(`${h.x},${h.y},${h.z}`, new Vec3(h.x, h.y, h.z));
}

function unsealedHole(p: Pos): boolean {
  if (holesLeft.size === 0) return false;
  const k = `${p.x},${p.y},${p.z}`;
  const h = holesLeft.get(k);
  if (!h) return false;
  if (bot.blockAt(h)?.boundingBox !== "block") return true;
  holesLeft.delete(k);
  return false;
}

setStepRule("mineHoles", (block) => {
  if (!unsealedHole(block.position)) return true;
  // Out in the cave already (fallen in): its way back leads through one
  const feet = bot.entity?.position.floored();
  return !feet || !ownNow().has(feet.toString());
});

/** Its own cells now (see ownCells); none without a mine. */
const ownNow = (): Set<string> => {
  const rec = mineRecord();
  return rec ? ownCells(rec) : new Set();
};

/** Fills a cave's openings with cobblestone (no support for one in `own`, its own cells) and remembers each plug (put back if it's broken). */
async function plugCave(cells: Pos[], own: Set<string>, why: string): Promise<number> {
  noteHolesLeft(cells);
  return holdingOn(() => plugCaveNow(cells, own, why));
}

async function plugCaveNow(cells: Pos[], own: Set<string>, why: string): Promise<number> {
  let plugged = 0;
  const placed: Pos[] = [];
  for (const p of cells) {
    if (isCommandCancelled()) break;
    const c = new Vec3(p.x, p.y, p.z);
    if (await ensureBlock(c, (p) => own.has(p.toString()), CAVE_FILL)) {
      plugged++;
      placed.push({ x: c.x, y: c.y, z: c.z });
    }
  }
  console.log(`Mine: ${why}; plugged ${plugged} of ${cells.length} openings.`);
  const rec = mineRecord();
  if (rec && placed.length > 0) {
    await patchMine((now) => ({ cavePlugs: [...now.cavePlugs, ...placed] }));
  }
  return plugged;
}

/** Its cave plugs but those in its stairs' walking cells (`stairs`: Vec3 strings). Pure. */
export function plugsOutsideStairs(plugs: Pos[], stairs: Set<string>): Pos[] {
  return plugs.filter((p) => !stairs.has(`(${p.x}, ${p.y}, ${p.z})`));
}

/** Its cave plugs near it put back where they've been broken (a creeper, a player). */
async function recheckCavePlugs(): Promise<number> {
  const rec = mineRecord();
  if (!rec || rec.cavePlugs.length === 0 || !bot.entity) return 0;
  await learnPokes();
  // A plug in its own tunnels' cells (a sleeve's wall where a pokehole
  // starts, dug through by it) stays open (game test: 12 put back, the
  // pokeholes' entrances sealed); so does one in its stairs, dug deeper
  // through it (game test: a sleeve plugged the next flight's cells beside
  // it, and this pass would have sealed the stairs again), and it's no
  // longer a plug at all
  const tunnels = new Set(floorsAsDug(rec, 0).map((c) => c.toString()));
  // (every way down's stairs: a pokehole closed into the stairs of one it
  // went on from, before that was in its record, isn't a plug either)
  const stairs = new Set(overPaths(rec, (p) => mineStairCells(p.start, p.direction, p.stairs, p.level, p.turns, p.sideFrom).walk).map((c) => c.toString()));
  const plugs = plugsOutsideStairs(rec.cavePlugs, stairs);
  if (plugs.length < rec.cavePlugs.length) {
    console.log(`Mine: ${rec.cavePlugs.length - plugs.length} cave plug(s) now in my stairs; not plugs any more.`);
    await patchMine((now) => ({ cavePlugs: plugsOutsideStairs(now.cavePlugs, stairs) }));
  }
  const broken = plugs
    .map((p) => new Vec3(p.x, p.y, p.z))
    .filter((c) => !tunnels.has(c.toString()))
    .filter((c) => {
      const b = bot.blockAt(c);
      return c.distanceTo(bot.entity.position) <= LOOK_AFTER_RANGE && b !== null && b.boundingBox === "empty" && !/water|lava/.test(b.name);
    });
  let put = 0;
  for (const c of broken) {
    if (isCommandCancelled()) break;
    if (bot.entity.position.distanceTo(c) > 4 && !(await goTo(new pf.goals.GoalNear(c.x, c.y, c.z, 3))).ok) continue;
    if (await ensureBlock(c, () => false, CAVE_FILL)) put++;
  }
  if (put > 0) console.log(`Mine: put back ${put} broken cave plug${put === 1 ? "" : "s"}.`);
  return put;
}

/** How many blocks of a sleeve from `base` going `way` are open and dry at its feet (as far as it was dug). */
function openRun(base: Vec3, way: DirectionType): number {
  let k = 0;
  while (k < ARM_LENGTH) {
    const b = bot.blockAt(base.plus(STEP[way].scaled(k + 1)));
    if (!b || b.boundingBox !== "empty" || /water|lava/.test(b.name)) break;
    k++;
  }
  return k;
}

// One go at its repairs, then not again for a while: one that can't be done
// now (a mob near, no blocks) must never take it there and back all trip
let repairsNext = 0;
const REPAIRS_AGAIN_MS = 10 * 60_000;

/**
 * The holes in its tunnels' walls and floors it's been given to repair (its
 * record's list), filled from inside. Ore it mined leaves holes too, and
 * those stay: only the list is repaired, each once. How many are left.
 */
export async function doRepairs(): Promise<number> {
  const rec = mineRecord();
  if (!rec || rec.repairs.length === 0 || !bot.entity || Date.now() < repairsNext) return rec?.repairs.length ?? 0;
  repairsNext = Date.now() + REPAIRS_AGAIN_MS;
  const at = (p: Pos) => bot.blockAt(new Vec3(p.x, p.y, p.z));
  const isOpen = (p: Pos): boolean => at(p)?.boundingBox === "empty";
  const space = mineSpace(rec);
  const own = ownCellsForRooms(rec);
  const open = rec.repairs.filter((p) => isOpen(p) && !own.has(new Vec3(p.x, p.y, p.z).toString()));
  if (open.length > 0) await stockStairsFillers(Math.min(open.length, PLUGS_AT_ONCE), { dig: false });
  // Floor by floor, the top ones first, down its stairs to each, standing in that floor's tunnels
  const on = new Map(open.map((p) => [p, floorHolding(rec, p)?.hub.toString()]));
  for (const { path, level, hub } of [...mineFloors(rec)].reverse()) {
    const here = open.filter((p) => on.get(p) === hub.toString());
    if (here.length === 0) continue;
    if (isCommandCancelled()) return rec.repairs.length;
    if (!(await goToStep(hub)).ok) continue;
    const near = space.filter((c) => here.some((p) => Math.abs(p.y - c.y) <= 4 && Math.hypot(p.x - c.x, p.z - c.z) <= 6));
    await plugFromInside(here, near, `${here.length} holes in the ${floorName(level, path)}'s tunnels to repair`, own);
  }
  // Filled ones (and any that are its own space) are done; what isn't loaded stays on the list
  const left = rec.repairs.filter((p) => at(p) === null || (isOpen(p) && !own.has(new Vec3(p.x, p.y, p.z).toString())));
  if (left.length < rec.repairs.length) {
    await patchMine(() => ({ repairs: left }));
    console.log(`Mine: ${rec.repairs.length - left.length} of ${rec.repairs.length} repairs done.`);
  }
  return left.length;
}

/** Open, dry (no water or lava) and within reach of a walk. */
const openDryNear = (c: Vec3): boolean => {
  const b = bot.blockAt(c);
  return c.distanceTo(bot.entity.position) <= LOOK_AFTER_RANGE && b !== null && b.boundingBox === "empty" && !/water|lava/.test(b.name);
};

/** The dug-out cells of its floors (rooms, sleeves, pokeholes) within reach of a walk. */
function dugFloorCells(): Vec3[] {
  const rec = mineRecord();
  if (!rec || !bot.entity) return [];
  // Air beyond a sealed wall can line up with a planned pokehole.
  return floorsAsDug(rec, 0).filter(openDryNear);
}

// Water or lava beside an ore: it's left (breaking it would let it in)
const LIQUID_NAME = /\b(water|lava)\b/;

/** Ore blocks touching an open cell (`open`), none with water or lava beside it. Pure over `nameAt`. */
export function exposedOres(open: Vec3[], nameAt: (p: Vec3) => string | null): Vec3[] {
  const seen = new Set<string>();
  const out: Vec3[] = [];
  for (const c of open) {
    for (const d of DIRS6) {
      const n = c.plus(d);
      const k = n.toString();
      if (seen.has(k)) continue;
      seen.add(k);
      if (/_ore$/.test(nameAt(n) ?? "") && !LIQUID_NAME.test(DIRS6.map((e) => nameAt(n.plus(e)) ?? "").join(" "))) out.push(n);
    }
  }
  return out;
}

/**
 * Every ore its floors' tunnels uncovered, mined (owner: ore left in the
 * walls and ceilings; only what was in sight within 6 blocks of where it
 * stood got mined): each ore block touching a dug cell, walked to and
 * broken, the ore behind it too as it comes into the open. How many.
 */
export async function mineExposedOres(): Promise<number> {
  return whileGathering(() => mineExposedOresNow());
}

async function mineExposedOresNow(): Promise<number> {
  const { breakBlockAtResult } = await import("../actions/blockBreaking");
  const { pickupNearbyItems } = await import("../actions/pickup");
  let mined = 0;
  for (let pass = 0; pass < 3 && !isCommandCancelled(); pass++) {
    const open = dugFloorCells();
    const openSet = new Set(open.map((c) => c.toString()));
    await breathe();
    const ores = exposedOres(open, (p) => bot.blockAt(p)?.name ?? null).sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position));
    if (ores.length === 0) break;
    let got = 0;
    for (const ore of ores) {
      if (isCommandCancelled() || hurtInTheMine() || bagNearlyFull()) break;
      if (!/_ore$/.test(bot.blockAt(ore)?.name ?? "")) continue;
      // Plenty of it already: left in the wall (core/limits)
      if (oreCapped(bot.blockAt(ore)?.name ?? "")) continue;
      // One its pickaxe can't mine: left for a better one (no walking to it for nothing)
      const pick = bestPickaxe();
      if (!pick || !catalog().canHarvest(bot.blockAt(ore)?.name ?? "", pick)) continue;
      // From the dug cell beside it
      // (to where one stands in that cell's column: ore in the roof is two up)
      const cell = DIRS6.map((d) => ore.plus(d)).find((c) => openSet.has(c.toString()));
      let from = cell;
      while (from && openSet.has(from.offset(0, -1, 0).toString())) from = from.offset(0, -1, 0);
      // Along its mine only: a plain walk here (gathering digs anything) cut a
      // shaft straight down from floor 1 to floor 3 for one ore, through its
      // room's floor. On the floor it's on, straight there; else by its stairs
      if (from && bot.entity.position.distanceTo(ore) > 4) {
        const rec = mineRecord();
        const floor = rec ? floorHolding(rec, from) : null;
        const there = floor ? await goToRoomOrStay(floor, from) : await walkInMine(from, 1);
        if (!there.ok) continue;
      }
      const broken = await breakBlockAtResult(ore.x, ore.y, ore.z);
      if (broken.ok) {
        got++;
        await pickupNearbyItems(bot, 4);
      }
    }
    mined += got;
    if (got === 0) break;
  }
  if (mined > 0) console.log(`Mine: mined ${mined} ore blocks the tunnels had uncovered.`);
  return mined;
}

/**
 * The open cells beside its floors that are no tunnel: its chests' niches,
 * the holes its mined ore left and small air pockets. From what's there now,
 * to look for ore only: they never count as its own (see ownCells).
 */
/** The dug cells of all its floors. */
const allFloorCells = (rec: MineRecord): Vec3[] => once(overPaths(rec, (p) => floorsAsDug(p, 0)));

function cellsBeside(rec: MineRecord): Vec3[] {
  const niches = once(overPaths(rec, (p) => dugRooms(p).flatMap((l) => nicheCells(p, l))));
  const floors = allFloorCells(rec);
  const own = new Set([...floors, ...niches, ...overPaths(rec, (p) => mineStairCells(p.start, p.direction, p.stairs, p.level, p.turns, p.sideFrom).walk)].map((c) => c.toString()));
  const beside = notKept(caveOpenings([...floors, ...niches].filter(openDryNear), own, openAir));
  const pockets = airPockets(beside, own, (p) => bot.blockAt(new Vec3(p.x, p.y, p.z))?.name ?? null).filter((p) => !p.big);
  return [...niches.filter(openDryNear), ...pockets.flatMap((p) => p.cells.map((c) => new Vec3(c.x, c.y, c.z)))];
}

/** Where to stand on its floors for ore at `ore`: the nearest cell with room and ground, near enough to go on from. */
function standFor(rec: MineRecord, ore: Vec3): Vec3 | null {
  const stands = allFloorCells(rec).filter((c) => withinLeash(c, ore) && openAir(c) && openAir(c.offset(0, 1, 0)) && bot.blockAt(c.offset(0, -1, 0))?.boundingBox === "block");
  return stands.sort((a, b) => a.distanceTo(ore) - b.distanceTo(ore))[0] ?? null;
}

// Places it goes to for such ore in one go, at most
const MOST_STOPS = 16;

/**
 * The ore its tunnels don't touch (see cellsBeside), on every floor, with
 * the veins behind it: the rest of a vein that was out of reach when its
 * tunnel met it, and what its chests' niches uncovered. It goes to its own
 * tunnel next to each, along its stairs. What it can't get there is left
 * until it's restarted. How many blocks.
 */
async function mineOreBeside(): Promise<number> {
  let mined = 0;
  for (let stop = 0; stop < MOST_STOPS; stop++) {
    const rec = mineRecord();
    const pick = bestPickaxe();
    if (!rec || !pick || !bot.entity || isCommandCancelled() || hurtInTheMine() || bagNearlyFull()) break;
    const nameAt = (p: Vec3): string | null => bot.blockAt(p)?.name ?? null;
    const cells = cellsBeside(rec);
    await breathe();
    const me = bot.entity.position;
    const ore = exposedOres(cells, nameAt)
      .filter((o) => !outOfReachOre.has(o.toString()) && catalog().canHarvest(nameAt(o) ?? "", pick) && !oreCapped(nameAt(o) ?? ""))
      .sort((a, b) => a.distanceTo(me) - b.distanceTo(me))[0];
    if (!ore) break;
    const stand = standFor(rec, ore);
    const floor = stand ? floorHolding(rec, stand) : null;
    const there = stand && floor ? await goToRoomOrStay(floor, stand) : null;
    if (isCommandCancelled()) break;
    if (there?.ok) {
      pocketsLeft = cells.filter((c) => withinLeash(stand!, c));
      mined += await minePocketsLeft();
    }
    if (isCommandCancelled() || hurtInTheMine() || bagNearlyFull()) break;
    if (/_ore$/.test(nameAt(ore) ?? "")) outOfReachOre.add(ore.toString());
  }
  return mined;
}

/** To a cell of a floor: straight there on the same floor, else by its stairs. */
const goToRoomOrStay = (floor: MineFloor, cell: Vec3): Promise<ActionResult> => {
  const rec = mineRecord();
  return rec && floorHolding(rec, bot.entity.position)?.hub.equals(floor.hub) ? goToStep(cell) : goToRoom(floor.level, cell, floor.path);
};

/** Blocks it left standing in its floors' tunnels (footholds a walk put down), taken out, the whole floor. */
async function clearLeftovers(): Promise<number> {
  const rec = mineRecord();
  if (!rec || !bot.entity) return 0;
  const { isOwnScaffold } = await import("../core/scaffold");
  const { breakBlock } = await import("../core/primitives");
  const cells: Vec3[] = [];
  for (let l = 0; l <= rec.level && hubStep(l) < rec.stairs; l++) {
    const h = hubStep(l);
    cells.push(...floorCells(stepAt(rec.start, rec.direction, h, rec.turns), dirAt(rec.direction, h, rec.turns), l, roomBeside(l, rec.sideFrom)));
  }
  const left = cells.filter((c) => c.distanceTo(bot.entity.position) <= LOOK_AFTER_RANGE && isOwnScaffold(c)).sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position));
  let cleared = 0;
  for (const c of left) {
    if (isCommandCancelled()) break;
    if (bot.entity.position.distanceTo(c) > 4 && !(await goTo(new pf.goals.GoalNear(c.x, c.y, c.z, 2))).ok) continue;
    if ((await breakBlock(c)).ok) cleared++;
  }
  if (cleared > 0) console.log(`Mine: took ${cleared} block${cleared === 1 ? "" : "s"} I'd left standing out of my tunnels.`);
  return cleared;
}

// A group of joined water sources this small is a lone spring to seal (a
// lake, a river or an underground sea has many more)
export const SPRING_MAX = 2;
// Springs it found no way to (until it's restarted)
const outOfReachSprings = new Set<string>();
// How near it looks for springs while it works in its mine
const SPRING_LOOK = 10;

/**
 * The lone springs among water `sources`: those in a group of joined source
 * blocks (face to face) of SPRING_MAX or fewer. Pure over `isSource`.
 */
export function loneSprings(sources: Pos[], isSource: (p: Pos) => boolean, max = SPRING_MAX): Pos[] {
  const key = (p: Pos): string => `${p.x},${p.y},${p.z}`;
  const out: Pos[] = [];
  const decided = new Map<string, boolean>();
  for (const s of sources) {
    if (decided.has(key(s))) {
      if (decided.get(key(s))) out.push(s);
      continue;
    }
    const group = new Map<string, Pos>([[key(s), s]]);
    const queue = [s];
    while (queue.length > 0 && group.size <= max) {
      const c = queue.shift()!;
      for (const d of SIX) {
        const n = { x: c.x + d.x, y: c.y + d.y, z: c.z + d.z };
        if (group.has(key(n)) || !isSource(n)) continue;
        group.set(key(n), n);
        queue.push(n);
      }
    }
    const lone = group.size <= max;
    for (const k of group.keys()) decided.set(k, lone);
    if (lone) out.push(s);
  }
  return out;
}

/**
 * Where to stand in its own tunnels to seal a spring: in reach of it and in
 * sight of it (`sees`, from there). None: it's behind the rock, in a cave of
 * its own, and its water can't come in. Pure.
 */
export const springStands = (spring: Pos, columns: Map<string, number>, standable: (p: Pos) => boolean, sees: (stand: Vec3) => boolean): Vec3[] =>
  plugStands(spring, columns, standable).filter(sees);

/**
 * Lone water springs near it in its mine sealed, from its own tunnels: a
 * block put in each source (the water it fed drains away). A lake or an
 * underground sea is left be, and so is what's behind the rock. Its walks
 * keep to its own cells meanwhile: there may be a way to one only outside
 * and through a cave. How many it sealed.
 */
async function sealSprings(): Promise<number> {
  const id = bot.registry.blocksByName["water"]?.id;
  if (id === undefined || !bot.entity) return 0;
  const isSource = (p: Pos): boolean => {
    const b = bot.blockAt(new Vec3(p.x, p.y, p.z));
    return b !== null && b.name === "water" && Number(b.getProperties()["level"] ?? 0) === 0;
  };
  const sources = bot.findBlocks({ matching: [id], maxDistance: SPRING_LOOK, count: 128 }).filter(isSource);
  const lone = loneSprings(sources, isSource);
  const rec = mineRecord();
  if (lone.length === 0 || !rec) return 0;
  const own = ownCells(rec);
  const columns = new Map<string, number>(); // (x,z) of its cells -> their floor's y
  for (const c of floorsAsDug(rec, 0)) {
    if (c.distanceTo(bot.entity.position) > 2 * SPRING_LOOK) continue;
    columns.set(`${c.x},${c.z}`, Math.min(columns.get(`${c.x},${c.z}`) ?? c.y, c.y));
  }
  const standable = (p: Pos): boolean => {
    const b = (dy: number) => bot.blockAt(new Vec3(p.x, p.y + dy, p.z))?.boundingBox;
    return b(0) === "empty" && b(1) === "empty" && b(-1) === "block";
  };
  const sees = (p: Pos) => (stand: Vec3): boolean => canSeePoint(bot.world as unknown as SightWorld, stand.offset(0.5, 1.62, 0.5), new Vec3(p.x + 0.5, p.y + 0.5, p.z + 0.5), PLUG_REACH);
  const springs = lone.map((p) => ({ c: new Vec3(p.x, p.y, p.z), stands: springStands(p, columns, standable, sees(p)) })).filter((s) => s.stands.length > 0 && !outOfReachSprings.has(s.c.toString())).slice(0, 4);
  if (springs.length === 0) return 0;
  await stockStairsFillers(springs.length, { dig: false, far: false });
  let sealed = 0;
  setStepRule("springs", (b) => isAnyReflexActive() || own.has(new Vec3(b.position.x, b.position.y, b.position.z).toString()));
  try {
    // (putting the block in may take a step too)
    await diggingOnly(() => false, async () => {
      for (const { c, stands } of springs) {
        if (isCommandCancelled() || hurtInTheMine()) break;
        const here = bot.entity.position.floored();
        const stand = stands.find((s) => s.equals(here)) ?? stands[0]!;
        const there = stand.equals(here) ? ok() : await goTo(new pf.goals.GoalBlock(stand.x, stand.y, stand.z));
        if (!there.ok) {
          // No way to it: not looked for again on every pass
          if (there.reason === "unreachable" || there.reason === "timeout") outOfReachSprings.add(c.toString());
          continue;
        }
        if (await ensureBlock(c, (p) => own.has(p.toString()), CAVE_FILL)) sealed++;
      }
    });
  } finally {
    setStepRule("springs", null);
  }
  if (sealed > 0) console.log(`Mine: sealed ${sealed} water spring${sealed === 1 ? "" : "s"} near my tunnels.`);
  return sealed;
}

/**
 * Its floors looked after on a trip (owner): every way in from outside
 * blocked, the blocks it left in the tunnels taken out, every ore the
 * tunnels uncovered mined.
 */
export async function lookAfterFloors(): Promise<void> {
  await sealRooms();
  if (isCommandCancelled()) return;
  // Nothing else down there beside an open cave
  const rec = mineRecord();
  if (rec && openRooms(rec, ownCellsForRooms(rec)).length > 0) {
    console.log("Mine: a room is still open to a cave; the rest of my mine waits.");
    return;
  }
  await doRepairs();
  if (isCommandCancelled()) return;
  // (each goes over all its tunnels: everything else gets a turn in between,
  // or one after the other they held it all up for seconds)
  for (const look of [recheckCavePlugs, sealTunnelCaves, sealMineFromOutside, sealSprings, clearLeftovers, mineExposedOres, mineOreBeside]) {
    await breathe();
    if (isCommandCancelled()) return;
    await look();
  }
  // What the ore work opened (a hole through a floor) is closed the same visit
  await breathe();
  if (!isCommandCancelled()) await sealTunnelCaves();
}

/** Open sky straight over a cell (up to 40 blocks; leaves count as sky, a tree's). */
function seesSkyCheap(p: Vec3): boolean {
  for (let dy = 1; dy <= 40; dy++) {
    const b = bot.blockAt(p.offset(0, dy, 0));
    if (!b) return true;
    if (b.boundingBox === "block" && !b.name.endsWith("_leaves")) return false;
  }
  return true;
}

// A torch on the stairs every this many steps (owner: a skeleton in its dark
// stairs shot it at its own door)
// (every 8: a stair step is a block across and one down, so light 4 or more on every step)
const STAIR_TORCH_EVERY = 8;
// Steps with no wall for a torch there or on the steps either side (open on
// a cave): never walked to again for one, as long as it runs (it went down
// to one on every trip, and once at night only for it)
const noWallAt = new Set<string>();

/**
 * Its stairs looked after on the way down: holes in a step's floor or side
 * walls filled (a walk stuck on a step had dug round it; caves open into
 * them), and a torch wherever a stretch is dark. Best effort: a hole it can't
 * fill or a torch it can't make doesn't stop the trip.
 */
export async function lookAfterStairs(): Promise<number> {
  const rec = mineRecord();
  if (!rec) return 0;
  const { lightSpot } = await import("../actions/digging");
  const { walk } = mineStairCells(rec.start, rec.direction, rec.stairs, rec.level, rec.turns, rec.sideFrom);
  // (where its stairs meet another way down of its own: that's no hole in their walls)
  const tunnels = new JoinedSet(hubTunnelCells(rec.start, rec.direction, rec.stairs, rec.level, rec.turns, rec.sideFrom), spaceGrid(rec).own);
  const walkSet = new Set(walk.map((c) => c.toString()));
  // Enough to build with for every hole first (it came down with 7
  // cobblestone and left a cavern's worth of steps open)
  await stockStairsFillers(allShellHoles(rec, walkSet, tunnels).length);
  await outOfStepFloor(rec);
  const inWalk = (p: Vec3): boolean => walkSet.has(p.toString());
  const torchIds = ["torch", "wall_torch"].map((n) => bot.registry.blocksByName[n]?.id).filter((id): id is number => id !== undefined);
  const darkAt = (s: Vec3): boolean => bot.findBlocks({ matching: torchIds, point: s, maxDistance: 5, count: 1 }).length === 0;
  let filled = 0;
  let lit = 0;
  let raised = 0;
  let cleared = 0;
  let noTorch = "";
  let mined = 0;
  // Coming from below, the steps without a floor or with a block in them
  // first, the lowest first and from the step under each: nothing above one
  // can be reached before
  // (in the open it comes in by its door, from above, however low it is)
  const below = (s: Vec3): boolean => !upTop(rec) && bot.entity.position.y < s.y;
  for (const i of brokenSteps(rec, rec.stairs - 1)) {
    if (isCommandCancelled()) break;
    const s = stepAt(rec.start, rec.direction, i, rec.turns);
    if (!below(s) || i + 1 >= rec.stairs) continue;
    if (!(await goToStep(stepAt(rec.start, rec.direction, i + 1, rec.turns))).ok) break;
    const { breakBlock } = await import("../core/primitives");
    for (const c of blockedCells(s, i, (p) => bot.blockAt(p))) if (!isCommandCancelled() && (await breakBlock(c)).ok) cleared++;
    const floor = s.offset(0, -1, 0);
    if (isOpenForStairs(bot.blockAt(floor))) {
      const above = stepAt(rec.start, rec.direction, i - 1, rec.turns);
      filled += await fillFromSolid([floor], (p) => walkSet.has(p.toString()) || tunnels.has(p.toString()), above);
    }
    if (brokenSteps(rec, i).includes(i)) break;
    console.log(`Mine: step ${i} of my stairs put right.`);
  }
  for (let i = 1; i < rec.stairs; i++) {
    if (isCommandCancelled()) return allShellHoles(rec, walkSet, tunnels).length;
    const s = stepAt(rec.start, rec.direction, i, rec.turns);
    // Ore in the step's walls, floor or roof mined first, with the vein
    // behind it: the holes it leaves are walled up just below with the rest
    mined += await mineStepOre(rec, i, s);
    // The whole step: its floor, both walls the full height and its roof
    // (owner: the stairs between the floors must be whole, walls and all, so
    // no skeleton shoots in from a cave; it went on mining with steps blown
    // out over a cavern)
    const holes = shellHoles(rec, i, walkSet, tunnels);
    const torch = !noTorch && i % STAIR_TORCH_EVERY === 0 && !noWallAt.has(s.toString()) && darkAt(s);
    // Stairs dug before they were made a block higher: the top cell dug out now
    const low = bot.blockAt(s.offset(0, stepHeadroom(i, s.y), 0));
    const raise = low !== null && low.boundingBox === "block" && !low.name.includes("torch") && !low.name.endsWith("_sign");
    // Gravel or sand fallen into the step (or anything else filling it):
    // walks won't dig a block with gravel over it, so it stood on the step
    // above for five minutes (game test; the owner dug it out by hand)
    const fallen = Array.from({ length: stepHeadroom(i, s.y) }, (_, dy) => s.offset(0, dy, 0)).filter((c) => fillsStep(bot.blockAt(c)) && !holdsBackLiquid(c));
    if (holes.length === 0 && !torch && !raise && fallen.length === 0) continue;
    // A hole in this step's own floor, or the step filled: worked on from the step beside it
    const floorHole = holes.some((h) => h.equals(s.offset(0, -1, 0)));
    // (the step below when it comes from below: it can't get past the gap)
    const beside = below(s) && i + 1 < rec.stairs ? i + 1 : i - 1;
    const stand = floorHole || fallen.length > 0 ? stepAt(rec.start, rec.direction, beside, rec.turns) : s;
    const there = await goToStep(stand);
    if (!there.ok) continue;
    if (fallen.length > 0) {
      const { breakBlock } = await import("../core/primitives");
      // Top down, again while more gravel falls in from above
      for (const c of [...fallen].reverse()) {
        for (let k = 0; k < 12 && bot.blockAt(c)?.boundingBox === "block" && !isCommandCancelled(); k++) {
          if (!(await breakBlock(c)).ok) break;
          cleared++;
          await new Promise((r) => setTimeout(r, 400)); // the next gravel falls
        }
      }
      if (fallen.some((c) => bot.blockAt(c)?.boundingBox === "block")) continue; // still blocked: not this trip
      const { pickupNearbyItems } = await import("../actions/pickup");
      await pickupNearbyItems(bot, 4);
      // Now stand on it for the rest (holes, torches)
      if (!(await goToStep(s)).ok) continue;
    }
    const keepClear = (p: Vec3): boolean => inWalk(p) || tunnels.has(p.toString());
    // Its floor from beside it, then the rest standing on it
    const floor = s.offset(0, -1, 0);
    if (floorHole) filled += await fillFromSolid([floor], keepClear, stepAt(rec.start, rec.direction, i - 1, rec.turns));
    if (floorHole && holes.length > 1 && !(await goToStep(s)).ok) continue;
    filled += await fillFromSolid(holes.filter((h) => !h.equals(floor)), keepClear);
    if (raise) {
      const { breakBlock } = await import("../core/primitives");
      if ((await breakBlock(s.offset(0, stepHeadroom(i, s.y), 0))).ok) raised++;
    }
    if (torch) {
      let placed = await lightSpot(s.offset(0, 1, 0), dirAt(rec.direction, i, rec.turns));
      // No wall there: on a step either side, from where it stands
      for (const j of [i + 1, i - 1]) {
        if (placed === true || typeof placed !== "string" || !placed.startsWith("no wall") || j < 1 || j >= rec.stairs) continue;
        placed = await lightSpot(stepAt(rec.start, rec.direction, j, rec.turns).offset(0, 1, 0), dirAt(rec.direction, j, rec.turns));
      }
      if (placed === true) lit++;
      else if (placed.startsWith("no wall")) {
        noWallAt.add(s.toString());
        console.log(`Mine: no wall for a torch on step ${i} of my stairs or beside it (${s}); left dark.`);
      } else noTorch = placed; // no torches or coal: not again this trip
    }
  }
  if (mined > 0) console.log(`Mine: mined ${mined} ore from my stairs' walls.`);
  if (filled + lit + raised + cleared > 0) console.log(`Mine: looked after my stairs: ${filled} holes filled, ${lit} torches put up, ${raised} steps made a block higher, ${cleared} fallen blocks dug out.`);
  if (noTorch) console.log(`Mine: my stairs stay dark in places (${noTorch}).`);
  const left = allShellHoles(rec, walkSet, tunnels);
  if (left.length > 0) console.log(`Mine: my stairs still have ${left.length} open blocks of floor, wall or roof (first at ${left[0]}).`);
  return left.length;
}

/**
 * The ore in a step's floor, walls and roof (and the vein behind, as far as
 * it reaches), mined standing on the step or beside it for floor ore.
 * Copper past its cap and ore its pickaxe can't break stay.
 * Nothing mines the stairs' shell otherwise: the floors' ore pass looks only
 * along the floors' tunnels. How many blocks.
 */
async function mineStepOre(rec: MineRecord, i: number, s: Vec3): Promise<number> {
  const cells = Array.from({ length: stepHeadroom(i, s.y) + 1 }, (_, dy) => s.offset(0, dy, 0));
  const nameAt = (p: Vec3): string | null => bot.blockAt(p)?.name ?? null;
  const pick = bestPickaxe();
  const wanted = (p: Vec3): boolean => {
    const name = nameAt(p) ?? "";
    return /_ore$/.test(name) && pick !== null && catalog().canHarvest(name, pick) && !oreCapped(name);
  };
  const seen = exposedOres(cells, nameAt).filter(wanted);
  if (seen.length === 0 || isCommandCancelled() || hurtInTheMine()) return 0;
  const floor = s.offset(0, -1, 0);
  const inFloor = seen.some((o) => o.equals(floor));
  const lower = inFloor && i + 1 < rec.stairs ? stepAt(rec.start, rec.direction, i + 1, rec.turns) : null;
  // From the lower step the ore is at foot level. Keep solid ground under
  // both cells so it can step in for the drops and straight back out.
  const firm = (p: Vec3): boolean => {
    const b = bot.blockAt(p.offset(0, -1, 0));
    return b?.boundingBox === "block" && b.name !== "magma_block" && b.getProperties()["waterlogged"] !== true;
  };
  const clear = (p: Vec3): boolean => ["air", "cave_air"].includes(nameAt(p) ?? "");
  const level = lower && lower.y === floor.y && firm(lower) && firm(floor) && clear(s) && clear(lower) && clear(lower.offset(0, 1, 0));
  const stand = level ? lower : inFloor && i > 1 ? stepAt(rec.start, rec.direction, i - 1, rec.turns) : s;
  if (!(await goToStep(stand)).ok) return 0;
  const { breakBlock } = await import("../core/primitives");
  let got = 0;
  const support = stand.offset(0, -1, 0);
  const reachable = (p: Vec3): boolean => (!level || p.y >= floor.y) && !p.equals(support) && withinReach(p);
  for (const o of veinFrom(cells, nameAt, reachable, VEIN_MAX).filter(wanted)) {
    if (isCommandCancelled() || hurtInTheMine() || bot.inventory.emptySlotCount() === 0) break;
    if ((await breakBlock(o)).ok) {
      got++;
      minedOre.add(o.toString());
    }
  }
  if (got > 0) {
    // Replacing the floor first can trap drops under the next stair.
    // Only make the level round trip here. Longer pickup walks need the floor back.
    if (level && !isCommandCancelled() && !hurtInTheMine() && clear(floor) && clear(s) && firm(floor) && firm(stand) && bot.entity.position.floored().equals(stand)) {
      const walk = (p: Vec3) => placingOnly(() => false, () => diggingOnly(() => false, () => goTo(new pf.goals.GoalBlock(p.x, p.y, p.z))));
      if ((await walk(floor)).ok) await bot.waitForTicks(12);
      if (!(await walk(stand)).ok || !bot.entity.position.floored().equals(stand)) return got;
    }
    if (isOpenForStairs(bot.blockAt(floor))) await fillFromSolid([floor], () => false);
    const { pickupNearbyItems } = await import("../actions/pickup");
    await pickupNearbyItems(bot, 4);
    if (!stand.equals(s)) await goToStep(s);
  }
  return got;
}

/** True when `feet` (it) is in a hole in its steps' floor, up to two deep. Pure. */
export function inAStepsFloor(rec: StairsRec, feet: Vec3): boolean {
  const floors = stairFloorCells(rec.start, rec.direction, rec.stairs, rec.turns);
  return floors.has(feet.toString()) || floors.has(feet.offset(0, 1, 0).toString());
}

/** Jump and fill a missing stair underfoot before putting its walls back. */
async function outOfStepFloor(rec: StairsRec): Promise<void> {
  for (let k = 0; k < 3 && inAStepsFloor(rec, bot.entity.position.floored()) && !isCommandCancelled(); k++) if (!(await unstickOnStairs())) break;
}

/** A step just dug: its open floor, walls and roof filled (fillers stocked first). */
async function mendNewStep(i: number): Promise<void> {
  const rec0 = mineRecord();
  if (!rec0 || isCommandCancelled()) return;
  const rec = { ...rec0, stairs: Math.max(rec0.stairs, i + 1) };
  const { walk } = mineStairCells(rec.start, rec.direction, rec.stairs, rec.level, rec.turns, rec.sideFrom);
  // (where its stairs meet another way down of its own: that's no hole in their walls)
  const tunnels = new JoinedSet(hubTunnelCells(rec.start, rec.direction, rec.stairs, rec.level, rec.turns, rec.sideFrom), spaceGrid(rec).own);
  const walkSet = new Set(walk.map((c) => c.toString()));
  const holes = shellHoles(rec, i, walkSet, tunnels);
  if (holes.length === 0) return;
  const here = bot.entity.position.clone();
  await stockStairsFillers(holes.length);
  // Gone for blocks: back to where it was working
  if (bot.entity.position.distanceTo(here) > 2 && !(await goToStep(here.floored())).ok) return;
  const filled = await fillFromSolid(holes, (p) => walkSet.has(p.toString()) || tunnels.has(p.toString()));
  console.log(`Mine: step ${i} closed in (${filled} of ${holes.length} open blocks of floor, wall or roof filled).`);
}

const STAIRS_FILL = ["cobblestone", "cobbled_deepslate", "dirt", "coarse_dirt", "netherrack"];
const stairFiller = () => STAIRS_FILL.find((n) => bot.inventory.items().some((item) => item.name === n));
// A seal is this near its floor's room (its first step down)
const SEAL_FROM_HUB = 6;
const SIDES6 = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 1, 0), new Vec3(0, -1, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];

// A blast over crossing pokeholes can leave every face of a step's floor
// open. Hang a support from the step above, leaving two blocks to walk below.
async function braceStepFloor(floor: Vec3, above: Vec3): Promise<boolean> {
  const brace = above.offset(0, -2, 0);
  if (brace.y !== floor.y || brace.distanceTo(floor) !== 1 || isKeptOpen(brace) || isKeptOpen(floor)) return false;
  if (bot.blockAt(above.offset(0, -1, 0))?.boundingBox !== "block") return false;
  const air = (p: Vec3) => /^(cave_)?air$/.test(bot.blockAt(p)?.name ?? "");
  if (!air(floor) || !air(brace) || !air(brace.offset(0, -1, 0)) || !air(brace.offset(0, -2, 0))) return false;
  const block = stairFiller();
  if (!block || isCommandCancelled()) return false;
  return (await placeBlockAt(block, brace, { against: new Vec3(0, 1, 0), exactly: true })).ok;
}

/**
 * Fills open blocks of its stairs' shell growing out from what's solid: each
 * pass places the holes that have a solid block beside them (from the
 * stairs, where it stands), until none is left or nothing more goes in;
 * only then support blocks for what still floats (game test: it went down
 * into the cavern under its stairs to prop a floor block, and a spider
 * there killed it). How many it filled.
 */
async function fillFromSolid(holes: Vec3[], keepClear: (p: Vec3) => boolean, above?: Vec3): Promise<number> {
  const { placeBlockResult } = await import("../actions/blockPlacing");
  const solidBeside = (h: Vec3): boolean => SIDES6.some((d) => bot.blockAt(h.plus(d))?.boundingBox === "block");
  let left = holes;
  let filled = 0;
  for (let pass = 0; pass < 8 && left.length > 0; pass++) {
    const next: Vec3[] = [];
    for (const h of left) {
      if (isCommandCancelled()) return filled;
      if (!isOpenForStairs(bot.blockAt(h))) continue; // filled meanwhile (a support)
      if (!solidBeside(h) && (!above || !(await braceStepFloor(h, above)))) {
        next.push(h);
        continue;
      }
      const name = stairFiller();
      if (!name || isCommandCancelled()) return filled;
      if ((await placeBlockResult(name, h.x, h.y, h.z, "side")).ok) filled++;
      else next.push(h);
    }
    if (next.length === left.length) break; // nothing more went in
    left = next;
  }
  // Still floating: support blocks (the old way), best effort
  if (left.length > 0) {
    const { ensureBlock } = await import("../actions/digging");
    for (const h of left) {
      if (isCommandCancelled()) return filled;
      if (isOpenForStairs(bot.blockAt(h)) && (await ensureBlock(h, keepClear))) filled++;
    }
  }
  return filled;
}

type StairsRec = { start: Pos; direction: DirectionType; stairs: number; level: number; turns: Turn[] };

/**
 * A step's floor, side walls and roof that are open (air, a cave, water),
 * floor first, the walls bottom up, the roof last (each next to one already
 * there). A pokehole can share its top block with the floor under a step.
 * That block goes back, leaving the passage below it open.
 */
export function shellHoles(rec: StairsRec, i: number, walk: Set<string>, tunnels: Set<string>, at: (p: Vec3) => { name: string; boundingBox: string } | null = (p) => bot.blockAt(p)): Vec3[] {
  return stepShell(rec.start, rec.direction, i, rec.level, rec.turns)
    .filter((c) => !walk.has(c.toString()) && (!tunnels.has(c.toString()) || underStep(walk, c)) && isOpenForStairs(at(c)))
    .sort((a, b) => a.y - b.y);
}

const isOpenForStairs = (b: { name: string; boundingBox: string } | null): boolean =>
  b !== null && (b.boundingBox === "empty" || b.name === "water" || b.name === "lava") && !/torch|sign|ladder|door/.test(b.name);

/** Every open block of its stairs' shell, top step down. */
function allShellHoles(rec: StairsRec, walk: Set<string>, tunnels: Set<string>): Vec3[] {
  const out: Vec3[] = [];
  for (let i = 1; i < rec.stairs; i++) out.push(...shellHoles(rec, i, walk, tunnels));
  return out;
}

// Blocks it carries beyond the holes it's about to fill (supports over a cave)
const STAIRS_FILLER_SPARE = 16;

// What it builds its stairs, floors and plugs with, and how much of it a
// mining trip starts with: enough for the stairs through a big cave
const BUILD_FILL = ["cobblestone", "cobbled_deepslate", "dirt", "coarse_dirt", "netherrack"];
export const TRIP_BLOCKS = 128;
const blocksCarried = (): number => carried(BUILD_FILL);
// How far it looks for stone or dirt up top, with none in its chests
const TOP_REACH = 24;
// Chests it goes through for one load
const MAX_LOAD_CHESTS = 6;
// What it digs out of a sleeve at least, once it's short
const SLEEVE_BLOCKS = 64;
// A floor's chest this near is on the way
const CHEST_ON_THE_WAY = 16;
// Already fetching blocks: digging for them doesn't start another round
let stocking = false;

/** True when it's up by the top of its mine's stairs, not down in it. */
const upTop = (rec: MineRecord | null): boolean => {
  if (rec === null) return false;
  const p = bot.entity.position;
  // (a mine with its own entrance: anywhere off it is up top, its shelter
  // too, which lies lower than its entrance's ground; from there it took the
  // caves under the hill for a way in)
  if (ownEntrance(rec)) return minePlace(p)?.where !== "in" && (pathBy(rec, p.floored())?.off ?? Infinity) > JUST_OFF;
  return p.y > rec.start.y - 3 || minePlace(p)?.where === "out";
};

/**
 * Enough to build with for `holes` blocks (TRIP_BLOCKS at most: the rest is
 * for another time): from its chests when one is near, else stone out of
 * its own next sleeve (`dig`), else its chests wherever they are, up its
 * stairs (`far`). Never stone it sees: from its tunnels that's down in a
 * cave, or the walls that keep one out. Work that can wait (pokeholes'
 * caves, springs) goes nowhere for blocks. True when it has enough.
 */
async function stockStairsFillers(holes: number, { dig = true, far = true } = {}): Promise<boolean> {
  const need = Math.min(holes, TRIP_BLOCKS);
  const enough = (): boolean => blocksCarried() >= need;
  if (holes === 0 || enough()) return true;
  if (stocking) return false;
  stocking = true;
  try {
    // A good load at once, not a trip for every step of its stairs
    const load = need + STAIRS_FILLER_SPARE;
    const up = (): boolean => upTop(mineRecord());
    await blocksFromChests(Math.max(load, TRIP_BLOCKS), true);
    // (up top never: that's down its stairs, the ones it may need the blocks for)
    if (dig && !up() && !enough() && !isCommandCancelled()) await stoneFromMySleeves(Math.max(load, SLEEVE_BLOCKS));
    if (far && !enough() && !isCommandCancelled()) await blocksFromChests(Math.max(load, TRIP_BLOCKS), false);
    // Up top with too few stored (a new world): from outside
    if (!enough() && !isCommandCancelled() && up()) await blocksFromOutside(load);
    if (!enough()) console.log(`Mine: ${need} blocks needed to build with, and I have ${blocksCarried()}.`);
    return enough();
  } finally {
    stocking = false;
  }
}

/**
 * Stone, else dirt, that it sees out of its front door, till it carries
 * `want` blocks: from inside its shelter it only sees its own walls, which
 * it never takes. Not at night once a mob has attacked it.
 */
export async function blocksFromOutside(want: number): Promise<void> {
  const { workingTime } = await import("../core/daylight");
  if (blocksCarried() >= want || !workingTime()) return;
  await onErrand(async () => {
    const { leaveShelter, shelterLayout } = await import("../actions/building");
    const door = shelterLayout()?.start;
    if (door) {
      await leaveShelter();
      console.log("Mine: too few blocks in my chests; out of my front door for some.");
      await goTo(new pf.goals.GoalNear(door.x, door.y, door.z, 1));
    }
    for (const what of ["stone", "dirt"]) {
      if (blocksCarried() >= want || isCommandCancelled()) return;
      await collectBlock(what, want - blocksCarried(), TOP_REACH, { seenOnly: true });
    }
  });
}

/**
 * Loaded with blocks before it goes down: a trip's worth out of its chests
 * when it's by them, and what its mine was short of last time, wherever
 * that comes from. Down short of it again, it would only stop at the same
 * step. Null when it's loaded, else why it can't go down yet.
 */
export async function loadUp(): Promise<ActionResult | null> {
  const short = Math.min(mineRecord()?.blocksShort ?? 0, TRIP_BLOCKS);
  const lacks = (): boolean => blocksCarried() < short;
  if (lacks() && !upTop(mineRecord())) await upFromTheMine();
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (upTop(mineRecord())) await blocksFromChests(TRIP_BLOCKS, true);
  if (lacks() && !isCommandCancelled() && upTop(mineRecord())) await blocksFromOutside(short);
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (lacks()) return fail("not_ready", `my mine's stairs need ${short} blocks to go on through a cave, and I have ${blocksCarried()}`);
  if (short > 0) await patchMine(() => ({ blocksShort: 0 }));
  return null;
}

/**
 * Cobblestone (and its deepslate kind) out of its own chests, one after
 * another, till it carries `want` blocks to build with. `near`: only from
 * chests that are close. Otherwise from wherever there are some: home's
 * first, up its stairs (from deep down home's chests are too far off to see
 * or choose, so it climbs before it picks one), else its mine's.
 */
export async function blocksFromChests(want: number, near: boolean): Promise<void> {
  if (blocksCarried() >= want) return;
  await onErrand(() => fillFromChests(want, near));
}

async function fillFromChests(want: number, near: boolean): Promise<void> {
  const { chooseChest, ownChestsWith, takeItems } = await import("../actions/storage");
  const { makeRoom } = await import("../actions/overflow");
  const rec = mineRecord();
  const holds = (c: Record<string, number>): boolean => CHEST_FILL.some((n) => (c[n] ?? 0) > 0);
  const atHome = (p: Pos): boolean => rec !== null && p.y > rec.start.y - 3;
  if (!near && !upTop(rec) && ownChestsWith(holds).some((p) => atHome(p) && Math.hypot(p.x - rec!.start.x, p.z - rec!.start.z) <= 64)) {
    if (!(await climbMineStairs())) return;
    if (isCommandCancelled()) return;
  }
  const used: Vec3[] = [];
  for (let i = 0; i < MAX_LOAD_CHESTS && blocksCarried() < want && !isCommandCancelled(); i++) {
    const chest = await chooseChest(holds, true, used, { within: LOAD_TRIP, go: !near });
    if (!chest) return;
    const isNear = atHome(chest.position) ? upTop(rec) : chest.position.distanceTo(bot.entity.position) <= CHEST_ON_THE_WAY;
    if (near && !isNear) return;
    used.push(chest.position);
    await makeRoom("take cobblestone to build with", BUILD_FILL);
    const before = blocksCarried();
    for (const name of CHEST_FILL) {
      if (blocksCarried() >= want || isCommandCancelled()) break;
      await pathing.withRules({ digCost: 100 }, () => takeItems([{ name, count: want - blocksCarried() }], true, chest));
    }
    if (blocksCarried() > before) console.log(`Mine: took ${blocksCarried() - before} blocks from my chest at ${chest.position} to build with.`);
  }
}
// How far off it goes to its chests for blocks to build with
const LOAD_TRIP = 256;
// What it takes out of its chests to build with
const CHEST_FILL = ["cobblestone", "cobbled_deepslate"];

/**
 * Stone to build with out of its deepest floor's next sleeve, till it
 * carries `want` blocks: rock it would dig anyway, from inside its own
 * tunnel, stopping at a cave. Not on a floor that isn't dug or closed off.
 */
async function stoneFromMySleeves(want: number): Promise<void> {
  const rec = mineRecord();
  const h = rec ? hubStep(rec.level) : 0;
  if (!rec || h >= rec.stairs || rec.roomsDone < rec.level || openRooms(rec, ownCellsForRooms(rec)).length > 0) return;
  const hub = stepAt(rec.start, rec.direction, h, rec.turns);
  const arrive = dirAt(rec.direction, h, rec.turns);
  const before = blocksCarried();
  let arms = rec.arms;
  for (const arm of ARMS) {
    const way = armDirection(arm, arrive);
    const base = sleeveBase(hub, arrive, arm);
    while (!sleeveFinished(arms[arm]) && blocksCarried() < want && !hurtInTheMine() && !isCommandCancelled()) {
      const from = arms[arm].dug;
      const end = base.plus(STEP[way].scaled(from));
      if (!(await goToStep(end)).ok) break;
      const length = Math.min(CHUNK, ARM_LENGTH - from);
      const all = await digStraightTunnel(way, length, end, 1, SLEEVE_HEIGHT, caveHooks("sleeve", way, SLEEVE_HEIGHT));
      const got = all ? length : tunnelColumns();
      if (got === 0) break;
      const atCave = !all && tunnelStopReason() === "cave";
      arms = await patchArm(arm, (a) => armAfterStretch(a, Math.max(a.dug, from + got), atCave));
      if (!all) break;
    }
  }
  if (blocksCarried() > before) console.log(`Mine: dug ${blocksCarried() - before} blocks to build with out of my ${floorName(rec.level)}'s next sleeve.`);
}

/**
 * Changes its mine's record: `change` gets it as it is right now and gives
 * only what's different, in one go. Never a copy read earlier: whatever was
 * written down since (sleeves dug for blocks, plugs, repairs) would be lost.
 * The floors it dug are kept with it (floorsAfter).
 */
export async function patchMine(change: (now: MineRecord) => Partial<Omit<MineRecord, "start" | "direction" | "sideFrom">>): Promise<void> {
  const now = mineRecord();
  if (!now) return;
  const diff = change(now);
  const { start, direction, stairs, branches, bottom, sideFrom: _kept, savedAt: _at, ...rest } = { ...now, ...diff };
  await saveMine(start, direction, stairs, branches, bottom, { ...rest, floorsDug: { ...floorsAfter(now, rest.level), ...diff.floorsDug } });
}

/** Its sleeves that ended at a geode's blocks, to be gone back to (see armToDoAgain). */
async function lookForWorkAgain(): Promise<void> {
  const rec = mineRecord();
  if (!rec || !bot.entity) return;
  for (let level = 0; level <= rec.level && hubStep(level) < rec.stairs; level++) {
    const hub = stepAt(rec.start, rec.direction, hubStep(level), rec.turns);
    const arrive = dirAt(rec.direction, hubStep(level), rec.turns);
    for (const arm of ARMS) {
      const again = armToDoAgain(armsAt(rec, level)[arm], sleeveBase(hub, arrive, arm), armDirection(arm, arrive), (k, sd) => pokeDug(rec, level, arm, k, sd), (p) => bot.blockAt(p)?.name ?? null);
      if (!again) continue;
      console.log(`Mine: the ${floorName(level)}'s ${arm} tunnel (${again.dug} blocks) ended at a geode; going back to it.`);
      await patchArm(arm, () => again, level);
    }
  }
}

/** One sleeve's record changed (see patchMine), on its lowest floor or on `floor`. All that floor's sleeves as they are then. */
export async function patchArm(arm: ArmName, change: (a: Arm) => Arm, floor?: number): Promise<Arms> {
  const level = floor ?? mineRecord()?.level ?? 0;
  await patchMine((now) => {
    const arms = armsAt(now, level);
    const next = { ...arms, [arm]: change(arms[arm]) };
    if (level === now.level) return { arms: next };
    return { floorArms: { ...now.floorArms, [String(level)]: next }, floorsDug: { [String(level)]: lengthsOf(next) } };
  });
  const rec = mineRecord();
  return rec ? armsAt(rec, level) : freshArms();
}

/**
 * A floor's sleeves, the lowest floor's or one above it. A floor from before
 * each kept its own: as long as they were dug, none of them known to be
 * blocked (one cut short is tried again). Not known at all: left alone, as
 * if all done. Pure.
 */
export function armsAt(rec: MineRecord, level: number): Arms {
  if (level === rec.level && !armsOfATurn(rec.arms)) return rec.arms;
  const kept = rec.floorArms[String(level)];
  if (kept) return { ...freshArms(), ...kept };
  const dug = sleevesKnown(rec, level);
  if (!dug) return doneArms();
  const arm = (n: number): Arm => ({ dug: n, blocked: false, pokedTo: n, pokesLeft: n });
  return { forward: arm(dug.forward), right: arm(dug.right), left: arm(dug.left), back: arm(dug.back) };
}

async function saveMine(start: Pos, direction: DirectionType, stairs: number, branches: number, bottom: Vec3 | null, levels?: { level: number; arms: Arms; deepest: boolean; turns?: Turn[]; tried?: Record<string, DirectionType[]>; seals?: Pos[]; cavePlugs?: Pos[]; exhausted?: boolean; sidesDone?: number; roomsDone?: number; floorsDug?: FloorsDug; floorArms?: Record<string, Arms>; pokesDug?: PokesDug; repairs?: Pos[]; blocksShort?: number; shortFlights?: number; past?: Branch[]; reopen?: Pos[] }): Promise<void> {
  const endsAt = bottom ?? mineBottom(start, direction);
  const rec0 = mineRecord();
  const keep = {
    ...(levels ?? (rec0 ? { level: rec0.level, arms: rec0.arms, deepest: rec0.deepest } : { level: 0, arms: freshArms(), deepest: false })),
    // Its turns and what it tried at each hub, kept unless given
    turns: levels?.turns ?? rec0?.turns ?? [],
    tried: levels?.tried ?? rec0?.tried ?? {},
    seals: levels?.seals ?? rec0?.seals ?? [],
    cavePlugs: levels?.cavePlugs ?? rec0?.cavePlugs ?? [],
    exhausted: levels?.exhausted ?? rec0?.exhausted ?? false,
    sidesDone: levels?.sidesDone ?? rec0?.sidesDone ?? 0,
    roomsDone: levels?.roomsDone ?? rec0?.roomsDone ?? -1,
    sideFrom: rec0?.sideFrom ?? 0,
    // What was dug on each floor, for good
    floorsDug: levels?.floorsDug ?? (rec0 ? floorsAfter(rec0, levels?.level ?? rec0.level) : {}),
    floorArms: levels?.floorArms ?? rec0?.floorArms ?? {},
    pokesDug: pokesDownTo(levels?.pokesDug ?? rec0?.pokesDug ?? {}, levels?.level ?? rec0?.level ?? 0),
    repairs: levels?.repairs ?? rec0?.repairs ?? [],
    blocksShort: levels?.blocksShort ?? rec0?.blocksShort ?? 0,
    shortFlights: levels?.shortFlights ?? rec0?.shortFlights ?? 0,
    // Every way down it took before, whole: never forgotten
    past: levels?.past ?? rec0?.past ?? [],
    // Its stairs closed off with nothing dangerous behind them: to be opened again (openSeals)
    reopen: levels?.reopen ?? rec0?.reopen ?? [],
  };
  shortFlights = keep.shortFlights; // where its floors are goes by it, just below too
  topY = start.y - firstFloorAt;
  await addPlace({
    kind: "mine",
    name: MINE_NAME,
    dimension: currentDimension(),
    ...start,
    details: {
      direction, depth: firstFloorAt, stairs, done: bottom !== null, endsAt: { x: endsAt.x, y: endsAt.y, z: endsAt.z }, branches, ...keep,
      // Where each floor is and what's on it, for anything that reads its memory
      floors: floorNotesOf({ start, direction, stairs, branches, bottom, ...keep }),
    },
  });
  protectMine();
}

/** A floor of its mine, as it's written down: its room (the stairs' end), what stands in it, and how far its sleeves go. */
export type FloorNote = { floor: number; name: string; room: Pos; table?: Pos; furnace?: Pos; chest?: Pos; sleeves: Record<ArmName, number> | null; dimension?: string };

// What stands within this of a floor's room belongs to it
const IN_ROOM = 5;

/** The original flight to an old store room. Check the actual hub against
 * the recorded turns so a room on a different branch can't redirect a walk. */
export function formerStairs(start: Pos, details: Record<string, unknown>, chest: Vec3): Vec3[] | null {
  const d = details as Partial<Pick<MineRecord, "direction" | "turns" | "shortFlights" | "level" | "stairs" | "past">> &
    { depth?: number; floors?: FloorNote[] };
  if (!d.direction || !d.depth || !d.stairs || !d.floors?.length) return null;
  const rooms = d.floors.filter(({ room }) => Math.abs(room.y - chest.y) <= 2 &&
    Math.hypot(room.x - chest.x, room.z - chest.z) <= IN_ROOM);
  if (!rooms.length) return null;
  // The current mine can have a different first flight. Restore its geometry
  // synchronously before any walk or other task can read it.
  const oldDepth = firstFloorAt, oldTop = topY;
  try {
    firstFloorAt = d.depth;
    topY = start.y - d.depth;
    const direction = d.direction;
    for (const way of [d, ...(d.past ?? [])]) {
      const path = withShortFlights(way.shortFlights ?? way.level ?? 0, () => {
        const step = (i: number) => stepAt(start, direction, i, way.turns);
        for (const { floor, room } of rooms) {
          const last = hubStep(floor - 1);
          if (last >= (way.stairs ?? 0) || !step(last).equals(new Vec3(room.x, room.y, room.z))) continue;
          return Array.from({ length: last + 1 }, (_, i) => step(i));
        }
        return null;
      });
      if (path) return path;
    }
    return null;
  } finally {
    firstFloorAt = oldDepth;
    topY = oldTop;
  }
}

/** Its mine's floors with where everything on them is, from its record and the places it knows. */
export function floorNotesOf(rec: MineRecord): FloorNote[] {
  const dim = currentDimension();
  // The whole mine's, the top ones first
  return [...mineFloors(rec)].reverse().map(({ path, level, hub }) => {
    const near = (p: Pos & { dimension?: string }): boolean => (p.dimension ?? dim) === dim && Math.abs(p.y - hub.y) <= 2 && Math.hypot(p.x - hub.x, p.z - hub.z) <= IN_ROOM;
    const pos = (p: Pos | undefined): Pos | undefined => (p ? { x: p.x, y: p.y, z: p.z } : undefined);
    const table = pos(getPlaces("crafting_table").find(near));
    const furnace = pos(getPlaces("furnace").find(near));
    const chest = pos(loadChests().find(near));
    return { floor: level + 1, name: floorName(level, path), room: { x: hub.x, y: hub.y, z: hub.z }, ...(table ? { table } : {}), ...(furnace ? { furnace } : {}), ...(chest ? { chest } : {}), sleeves: withShortFlights(path.shortFlights, () => sleevesKnown(path, level)) };
  });
}

/** The floors of its mine in this dimension as they are now (none without one). */
const floorsHere = (): FloorNote[] => {
  const rec = mineRecord();
  return rec ? floorNotesOf(rec) : [];
};

/** The floors of its mines: the one here as it is now, one in another dimension as written down there. */
export const floorNotes = (): FloorNote[] => [
  ...floorsHere(),
  ...getPlaces("mine")
    .filter((m) => m.name === MINE_NAME && m.dimension !== currentDimension())
    .flatMap((m) => ((m.details?.["floors"] as FloorNote[] | undefined) ?? []).map((f) => ({ ...f, dimension: m.dimension }))),
];

/** Its floors written down again when what's on them has changed (a chest put in, a floor from before they were kept). */
export async function writeDownFloors(): Promise<void> {
  const saved = getPlaces("mine").find((m) => m.name === MINE_NAME && m.dimension === currentDimension())?.details?.["floors"];
  if (mineRecord() && JSON.stringify(saved) !== JSON.stringify(floorsHere())) await patchMine(() => ({}));
}

/** Its mine under the shelter, once the stairs are dug: the bottom, the direction and branches done. */
export function myMine(): { bottom: Vec3; direction: DirectionType; branches: number; start: Pos } | null {
  const rec = mineRecord();
  if (!rec?.bottom) return null;
  return { bottom: rec.bottom, direction: rec.direction, branches: rec.branches, start: rec.start };
}

/** True with a stone pickaxe or better: the mine is dug with one (owner's rule). */
const hasStonePickaxe = (): boolean => toolTier("pickaxe") >= TIER.stone;
// Pickaxes it takes down the mine (owner: 3 in the bag, just in case)
export const SPARE_PICKAXES = 3;
// How near a chest with some is to take them from it, rather than make new ones
const SPARES_NEAR = 32;
/** Stone pickaxes it carries. */
const stonePickaxes = (): number => bot.inventory.items().filter((i) => i.name === "stone_pickaxe").reduce((n, i) => n + i.count, 0);
/** Stone-or-better pickaxes it carries. */
const pickaxesForTrip = (): number =>
  bot.inventory.items().filter((i) => i.name.endsWith("_pickaxe") && i.name !== "wooden_pickaxe" && i.name !== "golden_pickaxe").reduce((n, i) => n + i.count, 0);

/**
 * Where its stairs turned (owner: blocked going down, back to the crossroad
 * above and on to the right, then the left): from hub step `at`, the steps
 * after it go `dir`. Ordered by `at`.
 */
export type Turn = { at: number; dir: DirectionType };

/** The way the stairs go into step `i` (step 0: the way they start). Pure. */
export function dirAt(dir: DirectionType, i: number, turns: Turn[] = []): DirectionType {
  let d = dir;
  for (const t of turns) if (t.at < i) d = t.dir;
  return d;
}

/** Step `i` of stairs from `start` going `dir`, turning where `turns` say. Pure. */
export function stepAt(start: Pos, dir: DirectionType, i: number, turns: Turn[] = []): Vec3 {
  const p = new Vec3(start.x, start.y, start.z);
  for (let k = 1; k <= i; k++) {
    p.add(STEP[dirAt(dir, k, turns)]);
    if (!isFlatStep(k)) p.y--;
  }
  return p;
}

/**
 * Where to stand to be at a step or a hub: the cell itself, or on top of it
 * once it's paved (a stair block fills the cell: walks aimed inside it got
 * "0 moves" after the hubs were paved, game test).
 */
function standAt(cell: Vec3): Vec3 {
  return bot.blockAt(cell)?.name.endsWith("_stairs") ? cell.offset(0, 1, 0) : cell;
}

/** Walks to stand at a step, a hub or a tunnel's end (paved or not); from up top, down its stairs first. */
const goToStep = async (cell: Vec3): Promise<ActionResult> => {
  // Never to a part of its mine that isn't dug yet: the walk would dig its
  // own way down from the grass (game test: its stairs ended at step 6, the
  // coal trip walked to where the 1st floor's room would be, 15 below, and
  // dug a winding tunnel down to it from outside)
  const rec = mineRecord();
  // (as deep as any of its ways down goes)
  const deepest = rec && rec.stairs > 0 ? Math.min(...overPaths(rec, (p) => (p.stairs > 0 ? [stepAt(p.start, p.direction, p.stairs - 1, p.turns).y] : []))) : null;
  if (rec && deepest !== null && cell.y < deepest - 2) {
    return fail("refused", `that part of my mine isn't dug yet (its stairs end at step ${rec.stairs - 1})`);
  }
  // Not in by its door: then not at all (a plain walk there would dig its way in)
  if (!(await downIntoTheMine(cell))) return isCommandCancelled() ? fail("aborted", "stopped") : fail("unreachable", "I can't get into my mine by my shelter's door");
  const at = standAt(cell);
  const walk = (): Promise<ActionResult> => goTo(new pf.goals.GoalBlock(at.x, at.y, at.z));
  // In its mine it goes along its mine, never by a tunnel of its own: only
  // what's fallen into its passages is dug (and its way out of a hole where
  // ore was, right beside one)
  const from = bot.entity.position.floored();
  if (!byOwnPassage(from, IN_A_HOLE)) return walk();
  const inPassage = inOwnPassage(from);
  // Nor out of it: with a few blocks of its own tunnel shut off (water), the
  // way there led up through all its mine, out, and back down by the caves
  setStepRule("along my mine", alongMyMine([from, at]));
  try {
    return await diggingOnly((p) => inOwnPassage(p) || (!inPassage && new Vec3(p.x, p.y, p.z).distanceTo(from) <= IN_A_HOLE), walk);
  } finally {
    setStepRule("along my mine", null);
  }
};
/**
 * A walk in its mine to near `at` (a chest, a furnace on a floor): along
 * its mine only, like a walk to a step, never by the caves beside it (a
 * plain walk to a deep chest went through a flooded cave and lost it off
 * its mine). Only what's fallen into its passages is dug.
 */
export async function walkInMine(at: Vec3, range = 3): Promise<ActionResult> {
  const from = bot.entity.position.floored();
  const goal = new pf.goals.GoalNear(at.x, at.y, at.z, range);
  setStepRule("along my mine", alongMyMine([from, at.floored()]));
  try {
    return await diggingOnly((p) => inOwnPassage(p), () => goTo(goal));
  } finally {
    setStepRule("along my mine", null);
  }
}

// How far off its passages a hole where ore was can be
const IN_A_HOLE = 3;
// A walk along its mine keeps this near its passages, but for this far round both its ends
const ALONG = 2;
const ROUND_ENDS = 8;

/** Where a walk along its mine between these may go: by its passages, and round both its ends (a reflex anywhere). */
export function alongMyMine(ends: Vec3[]): (b: { position: Pos }) => boolean {
  // (the search asks about the same places again and again)
  const known = new Map<string, boolean>();
  return ({ position: p }) => {
    if (isAnyReflexActive() || ends.some((e) => Math.max(Math.abs(e.x - p.x), Math.abs(e.y - p.y), Math.abs(e.z - p.z)) <= ROUND_ENDS)) return true;
    const k = `${p.x},${p.y},${p.z}`;
    let by = known.get(k);
    if (by === undefined) known.set(k, (by = byOwnPassage(p, ALONG)));
    return by;
  };
}

// On its way down its stairs (downIntoTheMine)
let goingDown = false;

/**
 * From up top to somewhere down in its mine: in by its shelter and down its
 * own stairs to that floor's room (or the step nearest), never a new way dug
 * down through the ground (game test: the coal trip, starting from the trees
 * it had cut, dug a shaft straight down from the grass to its mine). False
 * when it's outside, on its way into its mine, and couldn't get in; true
 * otherwise (it's there already, or that isn't where it's going).
 */
export async function downIntoTheMine(target: Pos, under?: boolean): Promise<boolean> {
  const rec = mineRecord();
  // (on its way down already: its steps' walks come back here)
  if (!rec || rec.stairs < 2 || !bot.entity || goingDown) return true;
  const atTop = target.y > rec.start.y - 3;
  // To the top of its stairs from a valley: in by its door too
  if (atTop && bot.entity.position.y <= rec.start.y - 3 && upTop(rec) && minePlace(new Vec3(target.x, target.y, target.z))?.where === "in") {
    return (await intoMineTop(rec, true)).ok;
  }
  if (atTop || !upTop(rec)) return true;
  // Only to its mine, or to somewhere under ground by its stairs: a valley
  // can be as low. What isn't loaded goes by what's known of it (`under`);
  // not known is no reason to go down its mine
  const cell = new Vec3(target.x, target.y, target.z).floored();
  const where = minePlace(cell)?.where;
  if (where !== "in") {
    const down = bot.blockAt(cell) === null ? under === true : where === "under";
    if (!down || !byMyStairs(cell)) return true;
  }
  const floor = floorAtHeight(rec, target.y);
  const i = floor !== null ? hubStep(floor) : nearestStairStep(target, rec.start, rec.direction, rec.stairs, rec.turns);
  if (i === null) return true;
  console.log(`Down to my mine by its stairs: to step ${i}.`);
  const home = await intoMineTop(rec);
  if (!home.ok || isCommandCancelled()) return false;
  // Down its stairs a few steps at a time, kept to its passages: one walk
  // all the way down took a cave beside them for a shortcut, out of its mine
  // and into the cave's mobs
  goingDown = true;
  try {
    if (!(await alongStairs(rec, 0, i)).ok) return false;
  } finally {
    goingDown = false;
  }
  return !isCommandCancelled();
}

/**
 * Digs the stairs down from the shelter's exit, a step at a time, remembering
 * how far it got. With a stone pickaxe, all the way; with only a wooden one,
 * just until it carries `woodUntilCobblestone` cobblestone (the owner's
 * allowance for the first stone tools), never further. Stairs blocked by
 * water or lava end the mine there when it's deep enough already.
 */
export async function digMine(woodUntilCobblestone = 0): Promise<ActionResult> {
  return withScaffoldingTakenDown(() => digMineSteps(woodUntilCobblestone));
}

async function digMineSteps(woodUntilCobblestone: number): Promise<ActionResult> {
  if (myMine()) return ok();
  const slots = shelterSlots();
  const rec0 = mineRecord();
  // (a mine with its own entrance starts from there, not its shelter's exit)
  const own = rec0 !== null && ownEntrance(rec0);
  if (!own && (!slots?.exit || !slots.direction)) return fail("not_found", "no shelter with an exit to start a mine from");
  if (toolTier("pickaxe") < TIER.wooden) return fail("no_tool", "no pickaxe to dig a mine");
  if (!hasStonePickaxe() && woodUntilCobblestone <= 0) return fail("no_tool", "I dig my mine with a stone pickaxe, and I have none yet");
  const rec = mineRecord();
  const start = rec?.start ?? slots!.exit!;
  const dir = rec?.direction ?? slots!.direction!;
  const from = rec?.stairs ?? 0;
  // Turned aside from water, lava or a drop above the first floor (earlyTurn)
  let turns = rec?.turns ?? [];
  let tried = rec?.tried ?? {};
  // From inside the shelter, never from the grass above it (that dug a hole
  // to the sky through the roof over the exit)
  const inside = own ? await intoMineTop(rec!) : await goTo(new pf.goals.GoalBlock(slots!.stand.x, slots!.stand.y, slots!.stand.z));
  if (!inside.ok) return inside;
  if (from === 0) report(own ? `Digging my new mine: ${firstFloorAt} steps down from its entrance house to its first floor.` : `Digging my mine: ${firstFloorAt} steps down from the back of my shelter to its first floor.`);
  for (let i = from; i < stairsToFirstFloor(); i++) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    // The wooden pickaxe only for the cobblestone the stone tools need
    if (!hasStonePickaxe() && carried(["cobblestone"]) >= woodUntilCobblestone) {
      console.log(`Mine: ${i} of ${stairsToFirstFloor()} stairs, enough cobblestone for stone tools; the rest with a stone pickaxe.`);
      return ok();
    }
    const step = stepAt(start, dir, i, turns);
    if (!(await digDiagonalTunnel(dirAt(dir, i, turns), 0, { width: 1, height: stepHeadroom(i, step.y) }, step, MINE_NAME, undefined, { save: false }))) {
      const why = tunnelStopReason();
      // Stopped (the owner, something more urgent): carry on from this step next time
      if (isCommandCancelled() || why === null) {
        await saveMine(start, dir, i, 0, null);
        return fail("aborted", "stopped");
      }
      if (why === "no_tool") {
        await saveMine(start, dir, i, 0, null);
        return fail("no_tool", "my pickaxe wore out digging the mine");
      }
      // A dig that may work next time: carry on from this step then
      if (why === "dig_failed" || why === "unloaded") {
        await saveMine(start, dir, i, 0, null);
        return fail("unreachable", "a block of my mine's stairs wouldn't dig (I'll try again)");
      }
      // Over a cave with nothing to build the floor with: get dirt or
      // cobblestone (the planner) and carry on from this step next time
      if (why === "no_filler") {
        await saveMine(start, dir, i, 0, null);
        return fail("missing_items", "nothing to build my mine stairs' floor with over a cave (dirt or cobblestone)");
      }
      // Water, lava or a drop before the first floor: that step closed off,
      // the stairs go on to one side from the step before (owner, 2026-11-28:
      // the stairs hit water at step 6 and the mine counted as done there)
      const side = earlyTurn(dir, turns, tried, i);
      if (side) {
        const was = dirAt(dir, i, turns.filter((t) => t.at < i - 1));
        const closed = await closeOffStep(step, i);
        turns = [...turns.filter((t) => t.at < i - 1), { at: i - 1, dir: side }];
        tried = { ...tried, [String(i - 1)]: [...new Set([...(tried[String(i - 1)] ?? []), was, side])] };
        await saveMine(start, dir, i, 0, null, { level: 0, arms: freshArms(), deepest: false, turns, tried });
        report(`My mine's stairs hit ${why === "drop" ? "a drop" : "water or lava"} at step ${i}; I closed that step off${closed ? "" : " as best I could"} and they go on to the ${side === RIGHT[was] ? "right" : "left"} from step ${i - 1}.`);
        i--; // the same step again, the new way
        continue;
      }
      if (i - 1 >= SHALLOWEST_MINE) {
        // Water, lava or a drop it can't floor below, both ways tried: a mine this deep is still a mine
        console.log(`Mine: stairs stopped at step ${i} (${why ?? "stopped"}); the mine ends ${i - 1} levels down.`);
        await saveMine(start, dir, i, 0, stepAt(start, dir, i - 1, turns));
        return ok();
      }
      await saveMine(start, dir, i, 0, null);
      return fail("refused", why === "drop" ? "my mine's stairs reach a drop near the top that I can't build a floor over" : "the mine's stairs hit lava, water or something built near the top");
    }
    await saveMine(start, dir, i + 1, 0, i + 1 >= stairsToFirstFloor() ? stepAt(start, dir, firstFloorAt, turns) : null);
  }
  return myMine() ? ok() : fail("error", "the mine wasn't remembered");
}

/**
 * The way its stairs turn when step `i`, above the first floor, is blocked
 * (water, lava, a drop): to the right or the left of where they were going,
 * from step i-1, whichever wasn't tried there yet; null when both were (or
 * at the doorway's first step, which can't turn). Pure.
 */
export function earlyTurn(dir: DirectionType, turns: Turn[], tried: Record<string, DirectionType[]>, i: number): DirectionType | null {
  const at = i - 1;
  if (at < 1) return null;
  // The way they went before any turn there (a first turn there is replaced)
  const was = dirAt(dir, i, turns.filter((t) => t.at < at));
  const done = tried[String(at)] ?? [];
  return [RIGHT[was], LEFT[was]].find((d) => !done.includes(d)) ?? null;
}

/**
 * A blocked step's open cells filled (standing on the step before), so the
 * turned stairs leave no hole toward the water or the drop. True when all of
 * them are solid now.
 */
async function closeOffStep(step: Vec3, i: number): Promise<boolean> {
  const { ensureBlock } = await import("../actions/digging");
  let all = true;
  for (let dy = stepHeadroom(i, step.y); dy >= 0; dy--) {
    if (isCommandCancelled()) return false;
    const cell = step.offset(0, dy, 0);
    const b = bot.blockAt(cell);
    if (!b || b.boundingBox !== "empty" || /water|lava/.test(b.name)) continue;
    if (!(await plannedInMine(() => ensureBlock(cell)))) all = false;
  }
  return all;
}

/**
 * The stair steps that get a stair block (owner: cobblestone stairs all the
 * way down make the walk quick): every step below the doorway (step 0) that
 * has a dug step below it to stand on, except the hubs, which stay flat for
 * their tunnels. Pure.
 */
export function stepsToPave(stairs: number): number[] {
  // Every step below the doorway, hubs too (owner: a flat hub between paved
  // steps is a step and a half up, which no one can walk; game test). The
  // bottom step is paved from its forward tunnel, the rest from the step below
  // (the flat part across each floor's room is floor, not stairs)
  const steps: number[] = [];
  for (let i = 1; i < stairs; i++) if (!isFlatStep(i)) steps.push(i);
  return steps;
}

/** The hub steps of a mine `level` levels deep (where the side tunnels leave the stairs). Pure. */
export function hubSteps(level: number): Set<number> {
  return new Set(Array.from({ length: level + 1 }, (_, l) => hubStep(l)));
}

/** The steps of its mine's stairs still without a stair block (as far as it can see). */
/** True when the cell holds water (or a waterlogged block). */
const wet = (p: Vec3): boolean => {
  const b = bot.blockAt(p);
  return b !== null && (b.name === "water" || b.name === "bubble_column" || (b.getProperties() as { waterlogged?: boolean }).waterlogged === true);
};

export function unpavedSteps(): number[] {
  const rec = mineRecord();
  if (!rec?.bottom) return [];
  return stepsToPave(rec.stairs).filter((i) => {
    const step = stepAt(rec.start, rec.direction, i, rec.turns);
    const b = bot.blockAt(step);
    if (b === null || b.name.endsWith("_stairs")) return false;
    // Under water (its flooded bottom): left bare, never dived for (game
    // test: it went down into the water to pave the last two steps and got stuck)
    if (wet(step.offset(0, 1, 0)) || wet(step.offset(0, 2, 0))) return false;
    // The bottom step is paved from its forward tunnel: none dug yet (or
    // blocked), nothing to stand on to pave it, so it isn't counted (review:
    // it could never be done, and held the mine stage up)
    if (i === rec.stairs - 1) return bot.blockAt(step.plus(STEP[dirAt(rec.direction, i, rec.turns)]))?.boundingBox === "empty";
    return true;
  });
}

/** True when its mine has stairs to pave and every one of them is paved. */
export function stairsPaved(): boolean {
  const rec = mineRecord();
  return Boolean(rec?.bottom) && stepsToPave(rec!.stairs).length > 0 && unpavedSteps().length === 0;
}

/**
 * Paves its mine's stairs: one more block of headroom over each step, then a
 * cobblestone stair block on it, placed standing on the step below and
 * facing up the tunnel, so its high side is toward the shelter and walking
 * up is a slope, not a jump per step.
 */
/**
 * At home: the stair blocks its bare steps need (and 10% spare) made at the
 * table, from its chests' cobblestone, ready for the next trip down.
 */
export async function makeStairBlocks(): Promise<void> {
  if (!PAVING) return;
  const rec = mineRecord();
  if (!rec?.bottom) return;
  const want = stairsToMake(unpavedSteps().length);
  if (want === 0 || carried(["cobblestone_stairs"]) >= want) return;
  const { storedInReach, takeItems } = await import("../actions/storage");
  // Ones it has stored already first
  if (storedInReach("cobblestone_stairs") > 0) await takeItems([{ name: "cobblestone_stairs", count: want - carried(["cobblestone_stairs"]) }], true);
  if (carried(["cobblestone_stairs"]) >= want) return;
  const cobble = Math.ceil((want - carried(["cobblestone_stairs"])) / 4) * 6;
  // Once 200 have piled up (owner), and its building stock stays
  const owned = carried(["cobblestone"]) + storedInReach("cobblestone");
  if (owned < 200 || owned < cobble + 32) return;
  if (carried(["cobblestone"]) < cobble + 32) await takeItems([{ name: "cobblestone", count: cobble }], true);
  const { acquire } = await import("./acquire");
  const { liveWorld } = await import("./world");
  if ((await acquire("cobblestone_stairs", want, liveWorld)).ok) console.log(`Home: made ${carried(["cobblestone_stairs"])} cobblestone stairs for ${unpavedSteps().length} bare steps.`);
}

/** Stair blocks to make for `steps` bare steps: all of them and 10% spare (at least one). Pure. */
export function stairsToMake(steps: number): number {
  return steps <= 0 ? 0 : steps + Math.max(1, Math.ceil(steps * 0.1));
}

// Stairs blocked going deeper (water, lava, a fall of gravel): tried again after this long
const STAIRS_RETRY_MS = 15 * 60_000;
let stairsBlockedUntil = 0;

export async function paveMineStairs(): Promise<ActionResult> {
  return withScaffoldingTakenDown(paveSteps);
}

async function paveSteps(fromBag = false): Promise<ActionResult> {
  if (!PAVING) return ok();
  const rec = mineRecord();
  if (!rec?.bottom) return fail("not_found", "no mine yet");
  const steps = unpavedSteps();
  if (steps.length === 0) return ok();
  if (fromBag && carried(["cobblestone_stairs"]) === 0) return ok();
  // Counted first: every bare step plus 10% spare (a stair placed wrong, a
  // step that breaks), all made at home before it goes down (owner; game
  // test: it tried crafting them down in the mine, where it couldn't reach a
  // table, and paved nothing)
  const want = stairsToMake(steps.length);
  const have = carried(["cobblestone_stairs"]);
  // On its way down with the blocks its home chores made: paved with those, no trip back for more
  if (have < want && !fromBag) {
    // Deep down: not a climb home just for them (game test: from the bottom
    // of its mine it climbed into flooded steps for them and drowned); its
    // home chores make them, and the stairs are paved next time
    if (have === 0 && bot.entity.position.y < rec.start.y - 12) return fail("missing_items", "my stair blocks are made at home first; paving next time I'm up there");
    const { enterShelter } = await import("../actions/building");
    const home = await enterShelter();
    if (!home.ok) console.log(`Paving: couldn't get home to the table first (${describeFailure(home)}).`);
    // Cobblestone from its chests (6 make 4 stairs), crafted at the shelter's table
    const cobble = Math.ceil((want - have) / 4) * 6 - carried(["cobblestone"]);
    if (cobble > 0) {
      const { takeItems } = await import("../actions/storage");
      await takeItems([{ name: "cobblestone", count: cobble + 4 }], true);
    }
    const { acquire } = await import("./acquire");
    const { liveWorld } = await import("./world");
    const made = await acquire("cobblestone_stairs", want, liveWorld);
    if (!made.ok && carried(["cobblestone_stairs"]) === 0) return made;
    console.log(`Paving: ${carried(["cobblestone_stairs"])} cobblestone stairs for ${steps.length} steps.`);
  }
  report(`Paving my mine's stairs: ${steps.length} steps.`);
  const { breakBlock } = await import("../core/primitives");
  const { placeBlockResult } = await import("../actions/blockPlacing");
  let paved = 0;
  const hubs = hubSteps(rec.level);
  for (const i of steps) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    if (carried(["cobblestone_stairs"]) === 0) break;
    const step = stepAt(rec.start, rec.direction, i, rec.turns);
    // Placed facing up the stairs: from the step below, or (the bottom step)
    // from its forward tunnel, which is level with it
    const stand = i + 1 < rec.stairs ? stepAt(rec.start, rec.direction, i + 1, rec.turns) : step.plus(STEP[dirAt(rec.direction, i, rec.turns)]);
    if (i + 1 >= rec.stairs && bot.blockAt(stand)?.boundingBox !== "empty") continue;
    // A step already paved is stood on, not in (the hubs come after the
    // steps below them were paved: its walk aimed inside the stair block,
    // "0 moves", game test)
    const there = await goToStep(stand);
    if (!there.ok) continue;
    // One block more headroom over the step (a stair raises the floor half a block)
    const head = step.offset(0, 3, 0);
    if (bot.blockAt(head)?.boundingBox === "block") await breakBlock(head);
    const placed = await plannedInMine(() => placeBlockResult("cobblestone_stairs", step.x, step.y, step.z, "bottom"));
    if (placed.ok) paved++;
    // A hub, now half a block up: the block over each side tunnel's opening
    // dug out, so stepping off it into a side tunnel has headroom (owner)
    if (placed.ok && hubs.has(i)) {
      for (const side of [STEP[armDirection("right", dirAt(rec.direction, i, rec.turns))], STEP[armDirection("left", dirAt(rec.direction, i, rec.turns))]]) {
        const opening = step.plus(side);
        if (bot.blockAt(opening)?.boundingBox !== "empty") continue; // no tunnel that way
        const over = opening.offset(0, 2, 0);
        if (bot.blockAt(over)?.boundingBox === "block") await breakBlock(over);
      }
    }
  }
  console.log(`Mine: paved ${paved} of ${steps.length} stair steps.`);
  return unpavedSteps().length === 0 ? ok() : fail("refused", `${unpavedSteps().length} of my mine's steps aren't paved yet`);
}

/**
 * Runs a mining job, then takes down the scaffolding it put up on the way
 * (owner: blocks left standing in its tunnels block the way), unless it was
 * stopped.
 */
export async function withScaffoldingTakenDown(job: () => Promise<ActionResult>): Promise<ActionResult> {
  const result = await job();
  if (!isCommandCancelled()) {
    const { takeDownScaffolding } = await import("../actions/scaffolding");
    await onErrand(() => takeDownScaffolding(true));
  }
  return result;
}

// Coal it wants before it stops going deeper early (torches, owner)
export const IRON_TRIP_COAL = 32;

/** Carried count of these items. */
const carried = (names: string[]): number => bot.inventory.items().filter((i) => names.includes(i.name)).reduce((n, i) => n + i.count, 0);

/** What a mining trip is after: the item an ore drops, and how many of it are enough. */
export type OreWant = { item: string; enough: number; counts: string[]; stopWhen?: () => boolean };
export const COAL: OreWant = { item: "coal", enough: 32, counts: ["coal", "charcoal"] };
// Owner: with 10 or more it takes them home to smelt
export const IRON: OreWant = { item: "raw_iron", enough: 10, counts: ["raw_iron", "iron_ingot"] };

// Before a trip down, like a player: not badly hurt, and food to eat down there
const MIN_HEALTH_TO_GO_DOWN = 12;
// Health under which a trip in progress is ended and it climbs out
const LEAVE_HURT_UNDER = 10;
const hurtInTheMine = (): boolean => (bot.health ?? 20) < LEAVE_HURT_UNDER;
async function leaveHurt(): Promise<ActionResult> {
  report(`I'm hurt (health ${Math.round(bot.health ?? 0)} of 20): out of the mine to heal.`);
  await upFromTheMine();
  return fail("refused", `I'm hurt (health ${Math.round(bot.health ?? 0)} of 20); healing before I go down the mine`);
}
const MIN_FOOD_TO_GO_DOWN = 8;

/**
 * Whether it's fit for a mining trip: health and the food points it carries.
 * Game test: it went down hurt and with little food, and died in the caves
 * four times in one night. Pure.
 */
export function fitForTheMine(health: number, food: number): ActionResult {
  if (health < MIN_HEALTH_TO_GO_DOWN) return fail("refused", `I'm hurt (health ${Math.round(health)} of 20); healing before I go down the mine`);
  if (food < MIN_FOOD_TO_GO_DOWN) return fail("missing_items", "I have too little food to take down the mine");
  return ok();
}

// Goes in a row at a tunnel that fails (with nothing in its way) and gets no further
const STRETCH_TRIES = 3;
const stretchFails = new Map<string, number>();
// ... and at pokeholes it can't get to, or whose cave couldn't be closed off
const pokeTries = new Map<string, number>();

/**
 * Mining until it has enough of what it wants (or a trip's worth of digging,
 * CHUNK blocks at a time): the hub's forward, right and left tunnels in
 * turn, deeper when all three are done, and the ores they uncover.
 */
// Sleeve columns whose pokeholes it digs in one pass (then the ore and the floor)
const POKES_PER_PASS = 2;

/**
 * Both pokeholes off sleeve column `k` (1 wide, 3 high, 5 long, owner),
 * how long each got written down, and their caves closed off before the
 * next one: "open" when one couldn't be, "unreachable" when it can't get to
 * them.
 */
async function digPokesAt(level: number, arm: ArmName, base: Vec3, way: DirectionType, k: number): Promise<"ok" | "no_tool" | "hurt" | "stopped" | "full" | "open" | "unreachable"> {
  const cell = base.plus(STEP[way].scaled(k));
  // Its own plug in the tunnel there holds water or lava back: no pokeholes
  if ([cell, cell.offset(0, 1, 0)].some((c) => isPlug(c) && bot.blockAt(c)?.boundingBox === "block" && holdsBackLiquid(c))) {
    for (const sd of POKE_SIDES) await patchMine((now) => ({ pokesDug: withPoke(now.pokesDug ?? {}, level, arm, k, sd, pokeDug(now, level, arm, k, sd) ?? 0) }));
    console.log(`Mine: no pokeholes at ${cell}: what I put there holds water or lava back.`);
    return "ok";
  }
  for (const sd of POKE_SIDES) {
    if (isCommandCancelled()) return "stopped";
    const across = sd === 1 ? RIGHT[way] : LEFT[way];
    // Where a way into a geode starts that stays open, there's no pokehole
    if (waysKept().has(cell.plus(STEP[across]).toString())) {
      await patchMine((now) => ({ pokesDug: withPoke(now.pokesDug ?? {}, level, arm, k, sd, pokeDug(now, level, arm, k, sd) ?? 0) }));
      continue;
    }
    if (!(await backTo(cell)).ok) return isCommandCancelled() ? "stopped" : "unreachable";
    // A cave met on the way: the pokehole ends there, plugged (a finished pokehole)
    const whole = await digStraightTunnel(across, POKE_LENGTH, cell, 1, POKE_HEIGHT, caveHooks("poke", across, POKE_HEIGHT));
    const length = whole ? POKE_LENGTH : tunnelColumns();
    const stop = whole ? null : tunnelStopReason();
    // (dug again after it was cut off: never shorter than it got before)
    await patchMine((now) => ({ pokesDug: withPoke(now.pokesDug ?? {}, level, arm, k, sd, Math.max(length, pokeDug(now, level, arm, k, sd) ?? 0)) }));
    if (stop === "no_tool") return "no_tool";
    if (!(await closePoke(level, arm, k, sd, cell, STEP[across]))) return isCommandCancelled() ? "stopped" : hurtInTheMine() ? "hurt" : "open";
    if (stop === "full") return "full";
    await minePocketsLeft();
    if (hurtInTheMine()) return "hurt";
  }
  return "ok";
}

/**
 * How a trip ended, from what it went for and what it got (`asked` and `got`
 * count from the trip's start; the first want is the job's own). All of it:
 * done. Part of the first thing still missing: "partial", so the same job
 * goes on with the rest. None of it: a real failure. The item it is short of
 * goes with either. Pure.
 */
export function tripResult(wants: { item: string; asked: number; got: number }[]): ActionResult {
  const short = wants.filter((w) => w.got < w.asked);
  const main = short[0];
  if (!main) return ok();
  const names = short.map((w) => w.item.replace(/_/g, " ")).join(" or ");
  if (main.got <= 0) return fail("missing_items", `not enough ${names} yet (I'll mine on next time)`, main.item);
  return fail("partial", `${short.map((w) => `${Math.max(0, w.got)} of ${w.asked} ${w.item.replace(/_/g, " ")}`).join(", ")} so far`, main.item);
}

export async function branchMine(wants: OreWant[], chunksThisTrip = 12): Promise<ActionResult> {
  const had = wants.map((w) => carried(w.counts));
  const result = await asTrip((mine) => withScaffoldingTakenDown(() => branchMineSteps(wants, chunksThisTrip, mine)));
  return endOfTrip(result, wants.map((w, i) => ({ item: w.item, asked: w.enough - had[i]!, got: carried(w.counts) - had[i]! })));
}

/**
 * How a trip that ended early counts (hurt, no pickaxe, its mine not ready):
 * what it did get isn't lost, so part of it is "partial" with why it ended.
 * Stopped, done, or counted already: as it is. Pure.
 */
export function endOfTrip(result: ActionResult, wants: { item: string; asked: number; got: number }[]): ActionResult {
  if (result.ok || wasStopped(result) || result.reason === "partial") return result;
  const counted = tripResult(wants);
  if (counted.ok) return counted;
  if (counted.reason !== "partial") return result;
  // Why it ended goes with it; its mine's trouble is nothing about the item
  const { item: _short, ...part } = counted;
  const withCause = { ...part, detail: `${counted.detail}; ${result.detail}`, cause: result.reason };
  return isMineTrouble(withCause) ? withCause : { ...withCause, item: counted.item };
}

/**
 * Its mine gone over, like at the start of a mining trip: its stairs, its
 * rooms, then the rest of it. A trip like any other: it starts from its
 * mine, and it's watched.
 */
export async function tendMine(): Promise<ActionResult> {
  return asTrip(async (mine) => {
    const cant = await startOfTrip(mine);
    if (cant) return cant;
    const noSpace = await roomInBag([]);
    if (noSpace) return noSpace;
    const unloaded = await loadUp();
    if (unloaded) return unloaded;
    const left = await lookAfterStairs();
    if (isCommandCancelled()) return fail("aborted", "stopped");
    await openSeals();
    if (isCommandCancelled()) return fail("aborted", "stopped");
    const open = await roomsClosed();
    if (open) return open;
    await (await import("./mineBag")).seeToFloorChests();
    if (isCommandCancelled()) return fail("aborted", "stopped");
    await lookAfterFloors();
    return left === 0 ? ok() : fail("not_ready", `${left} hole${left === 1 ? "" : "s"} in my mine stairs still open (nothing to fill them with, or no way to them)`);
  });
}

async function branchMineSteps(wants: OreWant[], tripChunks: number, mine: MineTrip): Promise<ActionResult> {
  const first = myMine();
  if (!first) return fail("not_found", "no mine yet");
  // (asked before its spare pickaxes are made out of the reserve)
  const goDeep = wants.some((w) => w.item === "diamond") && (await geared()) && (await import("./milestones")).owned(["iron_ingot"]) >= DEPTH_IRON;
  // Its pickaxe lost (a death) or worn out: a stone one made first, from the
  // cobblestone it carries or keeps (game test: back from a death with no
  // tools, every coal and iron trip was refused, "I have none yet", while
  // its stone tools counted as done)
  // Off its mine (cut off down there, fallen in a cave): back to its stairs
  // before any walk to a table. Without a pickaxe, one out of its bag first;
  // with none to be had from that, it gets one before it can dig its way back
  const out = async (): Promise<ActionResult | null> => {
    const cant = await startOfTrip(mine);
    mine.on = false; // not while it gets ready and looks for ore in the open
    return cant;
  };
  if (!hasStonePickaxe()) await fromBag("stone_pickaxe");
  const backFirst = hasStonePickaxe();
  if (backFirst) {
    const cant = await out();
    if (cant) return cant;
  }
  // The best tools it can have first, before it goes down (never from under ground)
  const startedOutside = (minePlace(bot.entity.position)?.where ?? "out") === "out";
  if (startedOutside) {
    // Too hurt to go down: known here, not after a walk to its shelter for it
    // (food is looked at later: it takes meals along on the way)
    const hurt = fitForTheMine(bot.health, MIN_FOOD_TO_GO_DOWN);
    if (!hurt.ok) return hurt;
    await (await import("./gearUp")).toolsForTheMine();
    if (!isCommandCancelled()) await coalForTheMine();
    if (!isCommandCancelled()) await (await import("./homeChores")).lightForTheMine(wants.flatMap((w) => [w.item, ...w.counts]));
    if (!isCommandCancelled()) await logsForTheFloors();
    if (isCommandCancelled()) return fail("aborted", "stopped");
  }
  // Spares for the trip (owner: craft them in bulk, 3 in the bag; one stone
  // pickaxe lasts about 3 minutes of tunnelling, and it walked to a table
  // for each new one)
  // Stone ones, however good its others: plain rock is dug with them (with
  // one along, it broke and the iron and diamond ones wore out on the rock)
  if (stonePickaxes() < SPARE_PICKAXES) {
    // Those put away in its chests right here first, or new ones pile up there
    const { storedNear, takeItems } = await import("../actions/storage");
    if (storedNear("stone_pickaxe", SPARES_NEAR) > 0) await takeItems([{ name: "stone_pickaxe", count: SPARE_PICKAXES - stonePickaxes() }], true, undefined, SPARES_NEAR);
    const { acquire } = await import("./acquire");
    const { liveWorld } = await import("./world");
    // Never by mining stone for them: that's a trip down this mine, which
    // wants its spares first, and so on without end (no cobblestone in its
    // bag or its chests). The stone comes with the trip itself
    const noMining = { ...liveWorld, sources: liveWorld.sources.filter((s) => s.name !== "mining stone") };
    const spares = await acquire("stone_pickaxe", SPARE_PICKAXES, noMining);
    if (!spares.ok) console.log(`Mine: ${pickaxesForTrip()} pickaxe${pickaxesForTrip() === 1 ? "" : "s"} for the trip (${describeFailure(spares)}).`);
  }
  if (!hasStonePickaxe()) {
    const { acquire } = await import("./acquire");
    const { liveWorld } = await import("./world");
    const made = await acquire("stone_pickaxe", 1, liveWorld);
    if (!made.ok) return fail("no_tool", `I mine with a stone pickaxe, and I couldn't make one (${describeFailure(made)})`);
    if (!hasStonePickaxe()) return fail("no_tool", "I mine with a stone pickaxe, and I have none yet");
  }
  const still = (): OreWant[] => wants.filter((w) => carried(w.counts) < w.enough && !w.stopWhen?.());
  if (still().length === 0) return ok();
  if (!backFirst) {
    const cant = await out();
    if (cant) return cant;
  }
  // What it carries of each before the trip: what it got is counted from here
  const hadAtStart = wants.map((w) => carried(w.counts));
  // Fit for it first (hurt or without food it doesn't go, not even for ore in the open)
  const fit = fitForTheMine(bot.health, foodPoints());
  if (!fit.ok) return fit;
  // By day, ore of what it wants in the open round its home first (a ravine
  // by the shelter), then down the mine for the rest
  const { surfaceOresFirst } = await import("./surfaceOres");
  for (const w of still()) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    if (w.item !== "cobblestone") await surfaceOresFirst(w.item, w.enough - carried(w.counts));
  }
  if (still().length === 0) return ok();
  const stillNames = (): string => still().map((w) => w.item.replace(/_/g, " ")).join(" or ");

  mine.beenIn = minePlace(bot.entity.position)?.where === "in";
  mine.on = true;
  // Never down there with its bag nearly full
  const noSpace = await roomInBag(wants.flatMap((w) => w.counts));
  if (noSpace) return noSpace;
  // Enough blocks for the trip before it goes down
  const unloaded = await loadUp();
  if (unloaded) return unloaded;
  // A trip resumed underground can bring it home for pickaxes or to unload.
  // Take supplies from the chests at hand while it's there.
  if (!startedOutside && upTop(mineRecord())) {
    const { keepNear } = await import("../actions/goToKnown");
    await onErrand(() => keepNear(SPARES_NEAR, async () => {
      await logsForTheFloors();
      if (!isCommandCancelled()) await coalForTheMine();
    }));
    if (isCommandCancelled()) return fail("aborted", "stopped");
    const full = await roomInBag(wants.flatMap((w) => w.counts));
    if (full) return full;
  }
  // Its stairs whole first, floor, walls and roof (owner: "the stairs must be
  // ensured as hell; the most important thing in this mine"): a second go
  // after getting more to build with, then no mining below open stairs
  if ((await lookAfterStairs()) > 0) {
    const open = await lookAfterStairs();
    if (isCommandCancelled()) return fail("aborted", "stopped");
    if (open > 0) return fail("not_ready", `my mine's stairs aren't whole yet (${open} open blocks of floor, wall or roof); no mining below them till they are`);
  }
  // Its stairs paved on the way down with the stair blocks it carries: its
  // home chores make them, and the paving milestone, among the last of its
  // own life, never comes up while it has plans
  if (PAVING && carried(["cobblestone_stairs"]) > 0 && unpavedSteps().length > 0) {
    await withScaffoldingTakenDown(() => paveSteps(true));
    if (isCommandCancelled()) return fail("aborted", "stopped");
  }
  // Then every room they cross closed off from the caves beside it
  const stillOpen = await roomsClosed();
  if (stillOpen) return stillOpen;
  // The chests on its floors, on the way down
  await (await import("./mineBag")).seeToFloorChests();
  if (isCommandCancelled()) return fail("aborted", "stopped");
  await lookAfterFloors(); // ways in from outside blocked, leftovers out, uncovered ore mined
  await lookForWorkAgain();
  const geode = await import("./geode");
  await geode.lookForGeodes();
  const opened = await geode.openGeodes();
  if (!opened.ok) return opened;
  leftSaid = new Set(); // ore it can't mine yet: said again on this trip
  let saidBack: number | null = null; // the floor above it said it's back on
  let refilled = false; // once a trip: stone from the walls when it has nothing to build with
  for (let chunk = 0; chunk < tripChunks && still().length > 0; chunk++) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    // Hurt down there: the trip ends and it goes up (game test: at 7 health,
    // skeletons and a zombie round it, it ate and dug on, and died)
    if (hurtInTheMine()) return leaveHurt();
    const noRoom = await roomInBag(wants.flatMap((w) => w.counts));
    if (noRoom) return noRoom;
    const rec = mineRecord()!;
    const { start, direction: dir } = rec;
    const capWaits = Date.now() < stairsBlockedUntil;
    let job = nextJob(rec, capWaits);
    // Diamonds lie deep: kitted for it, straight down first, floor after floor
    const deeper = goDeep ? diamondDepthJob(rec, capWaits) : null;
    if (deeper) job = deeper;
    // Iron where it lies thickest (a trip for diamonds goes deep instead)
    const forIron = !wants.some((w) => w.item === "diamond") && still().some((w) => w.item === "raw_iron") ? ironJob(rec) : null;
    if (forIron && !deeper) job = forIron;
    if (!job && !relooked) {
      // Every way down blocked: those only looked at (never dug) are looked
      // at once more, as they are now (once a run: a way taken for blocked
      // by a check since made fairer stayed blocked for good)
      relooked = true;
      const again = untriedLooks(rec);
      if (again) {
        console.log(`Mine: every way down blocked; looking again at ${again.count} way${again.count === 1 ? "" : "s"} I only looked at.`);
        await patchMine(() => ({ tried: again.tried }));
        continue;
      }
    }
    if (!job) {
      // Every floor's sleeves done and every way down blocked: side tunnels
      // off its lowest level's tunnels
      const side = await digSideRoute(rec, rec.level);
      if (side === "all_done") {
        // (kept: a new mine, in an entrance house of its own, is begun next: building/mineEntrance)
        if (!rec.exhausted) {
          await patchMine(() => ({ exhausted: true }));
          report("My mine is dug out: every way down is blocked. Next I'm building a new mine's entrance house further off.");
        }
        return fail("not_found", `my mine is dug out, with every way down blocked, and I still have too little ${stillNames()}`);
      }
      if (side === "no_tool") return fail("no_tool", "my pickaxe wore out in the mine");
      if (isCommandCancelled()) return fail("aborted", "stopped");
      await mineOresInSight(wants);
      continue;
    }
    const { level } = job;
    const went = await toFloor(level, mineRecord() ?? rec);
    if (!went.ok) return went;
    // A geode by this floor: what its houses can use of it, while it's here
    const visit = await geode.visitGeode(level);
    if (visit) {
      if (!visit.ok) return visit;
      if (isCommandCancelled()) return fail("aborted", "stopped");
      continue;
    }
    // Every floor it works on or goes down from has its room first, dug and
    // fitted out (going straight down, it left floor after floor without one)
    const hub = stepAt(start, dir, hubStep(level), rec.turns);
    const arrive = dirAt(dir, hubStep(level), rec.turns);
    // The floor's room first
    const recNow = mineRecord() ?? rec;
    const side = roomBeside(level, recNow.sideFrom);
    if (recNow.roomsDone < level) {
      await digFloorRoom(hub, arrive, level, side);
      if (isCommandCancelled()) return fail("aborted", "stopped");
      const done = level;
      await patchMine((now) => ({ stairs: Math.max(now.stairs, hubStep(done) + 1), roomsDone: done }));
    }
    // Closed off from the caves beside it before anything else is done in it
    // (its own check, never the furniture's: cut off there, it's made again
    // on the next pass)
    const openRoom = await roomsClosed();
    if (openRoom) return openRoom;
    // Its crafting table, furnace, chest and sign in its room
    const roomKey = hub.toString();
    if (Date.now() >= (furnishNext.get(roomKey) ?? 0)) {
      furnishNext.set(roomKey, Infinity);
      const furnished = await furnishFloor(hub);
      await writeDownFloors();
      if (!furnished) furnishNext.set(roomKey, isCommandCancelled() ? 0 : Date.now() + FURNISH_AGAIN_MS); // cut off: on the next pass
      // The small air pockets beside the room stay open; their ore is mined
      const recRoom = mineRecord();
      if (recRoom) {
        const own = ownCellsForRooms(recRoom);
        bigCaveOpenings(roomOpenings(recRoom, level, own).around, own);
        await minePocketsLeft();
        if (hurtInTheMine()) return leaveHurt();
      }
      if (isCommandCancelled()) return fail("aborted", "stopped");
    }
    if (job.do === "down") {
      const stopped = await goDown(level);
      if (stopped && !bagNearlyFull()) return stopped;
      continue;
    }
    if (level < rec.level && saidBack !== level) {
      saidBack = level;
      report(armsAt(rec, level)[job.arm].again
        ? `Back on the ${floorName(level)} to finish its ${job.arm} tunnel: I can dig what stopped it.`
        : `Nothing more to dig further down: back on the ${floorName(level)} for its ${job.arm} tunnel.`);
    }
    const arm = job.arm;
    let arms = armsAt(rec, level);
    // The floor's sleeves go by the way its stairs came in (owner's plan)
    const way = armDirection(arm, arrive);
    const base = sleeveBase(hub, arrive, arm);
    // The sleeve dug its whole length first, then its pokeholes, from the far
    // end back toward the room (owner, 2026-11-28: more productive)
    if (sleeveFinished(arms[arm])) {
      for (const k of pokesTodo(arms[arm]).slice(0, POKES_PER_PASS)) {
        if (isCommandCancelled()) return fail("aborted", "stopped");
        const r = await digPokesAt(level, arm, base, way, k);
        if (r === "full") break; // emptied before it digs on
        if (r === "open" || r === "unreachable") {
          // Not on past an open cave, nor past pokeholes it can't get to: up
          // and back to them on the next trip, which closes caves off first
          // (after a few times it goes on: that doesn't stop the mining for good)
          const place = `${level} ${arm} ${k} ${r}`;
          const times = (pokeTries.get(place) ?? 0) + 1;
          pokeTries.set(place, times);
          if (times < STRETCH_TRIES) {
            if (r === "unreachable") return fail("unreachable", `I can't get to my ${arm} tunnel's pokeholes on the ${floorName(level)}`);
            await upFromTheMine();
            return fail("not_ready", "a pokehole of mine is open to a big cave and I couldn't close it off yet");
          }
          pokeTries.delete(place);
          if (r === "unreachable") console.log(`Mine: no way to my ${arm} tunnel's pokeholes at ${k} on the ${floorName(level)} in ${STRETCH_TRIES} tries; on without them.`);
          else report(`I couldn't close off the cave my pokehole on the ${floorName(level)} opened, at ${base.plus(STEP[way].scaled(k))}, in ${STRETCH_TRIES} tries. Mind the mobs there.`);
        }
        if (r === "no_tool") return fail("no_tool", "my pickaxe wore out in the mine");
        if (r === "stopped") return fail("aborted", "stopped");
        arms = await patchArm(arm, (a) => armPokedAt(a, k), level);
        if (r === "hurt") return leaveHurt();
        if (wants.some((w) => w.stopWhen) && still().length === 0) break;
      }
      if (pokesTodo(arms[arm]).length === 0) chatter(`My ${arm} tunnel's pokeholes are dug; on with the next one.`, "mining");
      await mendFloor(hub);
      await lookAfterFloors();
      await minePocketsLeft();
      if (hurtInTheMine()) return leaveHurt();
      await mineOresInSight(wants);
      await mendFloor(hub);
      continue;
    }
    const end = base.plus(STEP[way].scaled(arms[arm].dug));
    let there = await goToStep(end);
    // Gravel or sand fallen into the tunnel: dug out (a walk can't dig a block
    // with gravel over it, game test: a 2-high gravel fall at the forward
    // sleeve's end, and the whole tunnel was given up as done), then again
    // (more can fall in as it's dug out: a few goes)
    for (let go = 0; go < 4 && !there.ok && !isCommandCancelled() && (await digOutFallen(base, way, arms[arm].dug)) > 0; go++) there = await goToStep(end);
    if (!there.ok) {
      if (isCommandCancelled()) return fail("aborted", "stopped");
      // Can it get to the hub? Then this tunnel's end is what's out of reach:
      // that tunnel is done, on with the next (it failed there every trip)
      let atHub = await goToStep(hub);
      // The stairs down may be blocked (gravel fallen in): looked after once, then again
      if (!atHub.ok && !isCommandCancelled()) {
        await lookAfterStairs();
        atHub = await goToStep(hub);
      }
      if (!atHub.ok) return there;
      console.log(`Mine: can't get to the end of my ${arm} tunnel (${there.detail}); it's done.`);
      arms = await patchArm(arm, (a) => ({ ...a, blocked: true }), level);
      continue;
    }
    const length = Math.min(CHUNK, ARM_LENGTH - arms[arm].dug);
    const dug = await digStraightTunnel(way, length, end, 1, SLEEVE_HEIGHT, caveHooks("sleeve", way, SLEEVE_HEIGHT));
    const stop = dug ? null : tunnelStopReason();
    // What it dug is written down however it ended (stopped, its pickaxe
    // worn out, water ahead): what's dug but not recorded looks like a cave
    const reached = arms[arm].dug + (dug ? length : tunnelColumns());
    arms = await patchArm(arm, (a) => armDugTo(a, reached), level);
    if (stop === "no_tool") return fail("no_tool", "my pickaxe wore out in the mine");
    if (isCommandCancelled()) return fail("aborted", "stopped");
    if (stop === "full") continue; // emptied before it digs on
    // Nothing to build a floor or a plug with: more blocks fetched, then
    // this tunnel again (not given up for want of a few blocks)
    if (stop === "no_filler" && !refilled) {
      refilled = true;
      console.log("Mine: out of blocks to build with; getting more.");
      if (await stockStairsFillers(STAIRS_FILLER_SPARE)) continue;
      if (isCommandCancelled()) return fail("aborted", "stopped");
    }
    // A walk or a dig that failed (nothing that mustn't be dug): this tunnel
    // again, and only given up once it gets no further several times
    const failed = `${level} ${arm}`;
    if (tunnelColumns() > 0) stretchFails.delete(failed);
    if (!dug && (stop === "dig_failed" || stop === "unloaded")) {
      const times = (stretchFails.get(failed) ?? 0) + 1;
      stretchFails.set(failed, times);
      if (times < STRETCH_TRIES) {
        console.log(`Mine: my ${arm} tunnel stopped at ${reached} blocks (${stop}); trying it again.`);
        continue;
      }
      stretchFails.delete(failed);
    }
    // Its pokeholes wait for the whole sleeve (owner, 2026-11-28)
    if (!dug) arms = await patchArm(arm, (a) => armAfterStretch(a, a.dug, true), level);
    const what = stop === "cave" ? "a big cave (its way in plugged)" : stop === "drop" ? "a drop I couldn't build a floor over" : stop === "no_filler" ? "a hole I had nothing to fill" : stop === "dig_failed" || stop === "unloaded" ? `something I couldn't get past in ${STRETCH_TRIES} tries` : "water, lava or something it mustn't dig";
    const then = pokesTodo(arms[arm]).length > 0 ? "now its pokeholes, from the far end back" : "on with the next one";
    if (!dug) chatter(`My ${arm} tunnel ${level ? `${level + 1} levels down ` : ""}hit ${what}; ${then}.`, "mining");
    else if (arms[arm].dug >= ARM_LENGTH) chatter(`My ${arm} tunnel is ${ARM_LENGTH} blocks long; ${then}.`, "mining");
    // The stretch secured first (owner: every ore seen mined at once, but
    // only once the area is secured): its floor mended, a way out to the sky
    // blocked; then the ore it uncovered and the ore in sight
    await mendFloor(hub);
    await lookAfterFloors();
    await minePocketsLeft();
    if (hurtInTheMine()) return leaveHurt();
    await mineOresInSight(wants);
    await mendFloor(hub);
  }
  // A heavy bag goes home with it (owner: it died in the mine carrying 1022 things)
  // Counted before the bag goes anywhere: putting a heavy bag away stores
  // half of what's valuable, and a trip that got all it went for read as
  // short. What the trip went for stays in the bag: the job that sent it
  // (a craft, the next count) looks for it there
  const outcome = tripResult(wants.map((w, i) => ({ item: w.item, asked: w.enough - hadAtStart[i], got: carried(w.counts) - hadAtStart[i] })));
  await haulHomeIfHeavy(wants.flatMap((w) => w.counts));
  return outcome;
}

/**
 * The floor under a floor's open space mended near the bot (owner: an ore
 * dug out under a sleeve or a pokehole leaves a hole; the floor is
 * recovered): every cell under its room, sleeves and pokeholes within
 * MEND_RANGE that isn't solid gets dirt or cobblestone, the stairs going on
 * down excepted. Best effort.
 */
const MEND_RANGE = 8;
/** The room's and sleeves' floor mended on every floor of its mine near it (after gathering ore out of a tunnel, owner). */
export async function mendMineFloors(): Promise<void> {
  const rec = mineRecord();
  if (!rec) return;
  for (const { hub } of mineFloors(rec)) {
    if (isCommandCancelled()) return;
    await mendFloor(hub);
  }
}

/** The floor at `hub` mended round it, whichever of its stairs led there. */
export async function mendFloor(hub: Vec3): Promise<void> {
  const rec = mineRecord();
  const floor = floorNow(hub);
  // As far as it has dug (never the plan beyond: a planned sleeve over a lake)
  if (!rec || !floor) return;
  const { level, path } = floor;
  const arrive = arriveAt(floor);
  const side = roomBeside(level, path.sideFrom);
  const stairs = allStairs(rec);
  const dugTo = withShortFlights(path.shortFlights, () => sleevesKnown(path, level)) ?? NO_SLEEVES;
  const open = floorCells(hub, arrive, level, side, dugTo);
  const openSet = new Set(open.map((c) => c.toString()));
  const here = bot.entity.position;
  const { isHoleBlock, ensureBlock } = await import("../actions/digging");
  const keepClear = (p: Vec3): boolean => openSet.has(p.toString()) || stairs.has(p.toString());
  let mended = 0;
  // Its own table or furnace standing in any of its stairs through this room
  // (from before its niches: moved there out of one way down, onto another):
  // taken out, so the floors under it can be got to, and put in its niche
  // where that's free (furnishFloor)
  const { breakBlock: take } = await import("../core/primitives");
  const { pickupNearbyItems: pickUp } = await import("../actions/pickup");
  const { forgetPlaces } = await import("../managers/persistenceManager");
  let takenOut = 0;
  for (const c of furnitureInRoom(hub, arrive, stairs)) {
    const name = bot.blockAt(c)?.name ?? "";
    if (isCommandCancelled()) return;
    if (c.distanceTo(bot.entity.position) > MEND_RANGE) continue;
    if (!(await take(c)).ok) continue;
    takenOut++;
    await pickUp(bot, 4);
    await forgetPlaces((q) => q.kind === name && q.x === c.x && q.y === c.y && q.z === c.z);
    console.log(`Mine: took the ${name.replace(/_/g, " ")} at ${c} out of my stairs in the ${floorName(level, path)}'s room.`);
  }
  if (takenOut > 0 && !isCommandCancelled()) await furnishFloor(hub);
  // Blocks it left standing in the floor's tunnels (footholds a walk put
  // down): taken out first (owner: weird blocks in the shafts)
  const { isOwnScaffold } = await import("../core/scaffold");
  const { breakBlock } = await import("../core/primitives");
  // Its room clear as planned: gravel or sand fallen into it blocks the ways down that start there
  const room = roomCellsAt(hub, arrive);
  if (roomFilled(room).some((c) => c.distanceTo(here) <= MEND_RANGE)) {
    const above = withShortFlights(path.shortFlights, () => stepAt(path.start, path.direction, hubStep(level) - 1, path.turns));
    const there = (await goToStep(hub)).ok || (await goToStep(above)).ok;
    const dug = there ? await clearRoomCells(room) : 0;
    if (dug > 0) console.log(`Mine: dug ${dug} fallen block${dug === 1 ? "" : "s"} out of the ${floorName(level)}'s room.`);
  }
  let cleared = 0;
  for (const c of open) {
    if (isCommandCancelled()) return;
    if (c.distanceTo(here) > MEND_RANGE || !isOwnScaffold(c) || underStep(stairs, c)) continue;
    if ((await breakBlock(c)).ok) cleared++;
  }
  if (cleared > 0) console.log(`Mine: took ${cleared} block${cleared === 1 ? "" : "s"} I'd left standing out of the ${floorName(level)}'s tunnels.`);
  // A pokehole's column with rock left in it between open cells (a block the
  // server kept as it was dug): finished, from its mouth
  const halves: { mouth: Vec3; rock: Vec3[] }[] = [];
  withShortFlights(path.shortFlights, () =>
    eachPoke(path, (l, arm, k, sd, cell, across) => {
      if (l !== level || cell.distanceTo(here) > MEND_RANGE) return;
      const rock: Vec3[] = [];
      // A partial column beyond the last one dug can be the wall that stopped the tunnel.
      const length = pokeDug(path, l, arm, k, sd) ?? POKE_LENGTH;
      for (let q = 1; q <= length; q++) {
        const column = Array.from({ length: POKE_HEIGHT }, (_, dy) => cell.plus(across.scaled(q)).offset(0, dy, 0));
        const solid = column.filter((c) => {
          const b = bot.blockAt(c);
          // (never gravel or sand: more may lie on it, and water on that)
          return b !== null && b.boundingBox === "block" && isNatural(b.name) && !/gravel|sand$/.test(b.name);
        });
        const open = column.filter((c) => /^(cave_)?air$/.test(bot.blockAt(c)?.name ?? ""));
        // (all rock: its end; anything else in it: left as it is)
        if (solid.length === 0) continue;
        if (open.length === 0 || open.length + solid.length < column.length || solid.some(isProtected)) break;
        rock.push(...solid.filter((c) => !underStep(stairs, c)));
      }
      if (rock.length > 0) halves.push({ mouth: cell, rock });
    })
  );
  let finished = 0;
  for (const { mouth, rock } of halves) {
    if (isCommandCancelled()) return;
    if (!(await goToStep(mouth)).ok) continue;
    for (const c of rock) if ((await breakBlock(c)).ok) finished++;
  }
  if (finished > 0) console.log(`Mine: finished ${finished} block${finished === 1 ? "" : "s"} left in the ${floorName(level, path)}'s pokeholes.`);
  // The room's and the sleeves' floor only (owner: pokeholes aren't
  // restored, nor any roof)
  for (const c of floorCells(hub, arrive, level, side, dugTo, false)) {
    if (c.y !== hub.y || isCommandCancelled()) continue;
    const under = c.offset(0, -1, 0);
    if (keepClear(under) || under.distanceTo(here) > MEND_RANGE) continue;
    if (!isHoleBlock(bot.blockAt(under))) continue;
    if (await ensureBlock(under, keepClear)) mended++;
  }
  if (mended > 0) console.log(`Mine: mended ${mended} hole${mended === 1 ? "" : "s"} in the ${floorName(level)}'s floor.`);
}

/** Its table or furnace standing in one of its stairs through a floor's room (from before its niches), where it's loaded. */
function furnitureInRoom(hub: Vec3, arrive: DirectionType, stairs: Set<string>): Vec3[] {
  return roomCellsAt(hub, arrive).filter((c) => /^(furnace|crafting_table)$/.test(bot.blockAt(c)?.name ?? "") && stairs.has(c.toString()));
}

/** True when its own table or furnace stands in one of its stairs through a floor's room. */
export function furnitureInStairs(floor: MineFloor, stairs: Set<string>): boolean {
  return furnitureInRoom(floor.hub, arriveAt(floor), stairs).length > 0;
}

/** A floor's room's own cells, 3 by 3 and its height, as its stairs come in. */
function roomCellsAt(hub: Vec3, arrive: DirectionType): Vec3[] {
  const out: Vec3[] = [];
  for (const [a, b] of ROOM_CELLS) for (let dy = 0; dy < ROOM_HEIGHT; dy++) out.push(hub.plus(STEP[RIGHT[arrive]].scaled(a)).plus(STEP[arrive].scaled(b)).offset(0, dy, 0));
  return out;
}

// A room with this many of its cells still rock was never dug out
const UNDUG_CELLS = 6;
/** True for a floor whose room was never dug out (its stairs only pass through it), where it's loaded. */
export const roomUndug = (floor: MineFloor): boolean => roomFilled(roomCellsAt(floor.hub, arriveAt(floor))).length >= UNDUG_CELLS;

/** The room's cells that rock, gravel or sand fill (never one that holds water or lava back). */
const roomFilled = (cells: Vec3[]): Vec3[] => cells.filter((c) => fillsStep(bot.blockAt(c)) && !holdsBackLiquid(c));

/**
 * Digs out what fills a room's cells, from within reach of them: top down,
 * and again while gravel or sand from over its roof falls in after it, a
 * few rounds. A floor's room is where its four ways down start, so it's
 * kept as planned. How many blocks it dug.
 */
async function clearRoomCells(cells: Vec3[]): Promise<number> {
  const { breakBlock } = await import("../core/primitives");
  let dug = 0;
  for (let round = 0; round < ROOM_ROUNDS; round++) {
    const left = roomFilled(cells).sort((a, b) => b.y - a.y);
    if (left.length === 0) break;
    for (const c of left) {
      for (let k = 0; k < REFALLS && fillsStep(bot.blockAt(c)) && !isCommandCancelled(); k++) {
        if (!(await breakBlock(c)).ok) break;
        dug++;
        await new Promise((r) => setTimeout(r, FALL_WAIT_MS)); // the next gravel falls
      }
    }
  }
  return dug;
}
// Rounds over a room, tries at one cell while more falls in, and the wait for it to fall
const ROOM_ROUNDS = 3;
const REFALLS = 12;
const FALL_WAIT_MS = 400;

/**
 * A floor's room (owner): 3 by 3 round its stairs, 3 high, a floor under it
 * (the stairs going on down excepted). Best effort: a block it can't dig
 * doesn't stop the mining.
 */
async function digFloorRoom(hub: Vec3, arrive: DirectionType, level: number, _side = true): Promise<void> {
  if (!(await goToStep(hub)).ok) return;
  const R = STEP[RIGHT[arrive]];
  const F = STEP[arrive];
  const { breakBlock } = await import("../core/primitives");
  const { ensureBlock } = await import("../actions/digging");
  const room: Vec3[] = [];
  // Ahead of the stairs' end, 3 by 3 (owner's plan); the stairs cross it flat
  for (const [a, b] of ROOM_CELLS) room.push(hub.plus(R.scaled(a)).plus(F.scaled(b)));
  const inRoom = (p: Vec3): boolean => room.some((c) => c.x === p.x && c.z === p.z && p.y >= c.y && p.y < c.y + ROOM_HEIGHT);
  let dug = 0;
  for (const c of room) {
    for (let dy = ROOM_HEIGHT - 1; dy >= 0; dy--) {
      if (isCommandCancelled()) return;
      const cell = c.offset(0, dy, 0);
      const b = bot.blockAt(cell);
      if (!b || b.boundingBox !== "block" || b.name.endsWith("_stairs")) continue;
      if ((await breakBlock(cell)).ok) dug++;
    }
    // Its floor (the stairs go on down beyond its front side)
    await ensureBlock(c.offset(0, -1, 0), inRoom);
  }
  // What fell in from over its roof as it dug (a room in gravel)
  dug += await clearRoomCells(roomCellsAt(hub, arrive));
  console.log(`Mine: the ${floorName(level)}'s room dug (${dug} blocks).`);
}

// Logs it takes down for a new floor's table, two chests and sign
const FLOOR_LOGS = 8;
const FLOOR_WOODS = ["oak", "cherry", "spruce", "birch", "jungle", "acacia", "dark_oak", "mangrove"];

/** Takes logs for what a new floor needs from its chests, if it carries too few (down there no tree can be had: floor after floor went without its chest). */
async function logsForTheFloors(): Promise<void> {
  const have = (): number => bot.inventory.items().filter((i) => /_log$/.test(i.name)).reduce((n, i) => n + i.count, 0);
  if (have() >= FLOOR_LOGS) return;
  const { fromMyChests } = await import("./tripGear");
  for (const wood of FLOOR_WOODS) {
    if (have() >= FLOOR_LOGS || isCommandCancelled()) return;
    await fromMyChests(`${wood}_log`, FLOOR_LOGS - have());
  }
}

/** One `item` made from what it carries alone (nothing fetched, mined or chopped). */
export async function fromBag(item: string): Promise<ActionResult> {
  const { acquire } = await import("./acquire");
  const { liveWorld } = await import("./world");
  return acquire(item, 1, { ...liveWorld, sources: [] });
}

/**
 * Makes one of a floor's things from what it carries (it keeps a stock of
 * logs on it), never from its chests or the world: a spare sign in a chest
 * at home is no reason to climb all the way up. True when it has one.
 */
async function makeFromBag(item: string, level: number): Promise<boolean> {
  if (bot.inventory.items().some((i) => i.name === item)) return true;
  const made = await fromBag(item);
  if (!made.ok) console.log(`Mine: no ${item.replace(/_/g, " ")} for the ${floorName(level)} from what I carry (${made.detail ?? made.reason}).`);
  return made.ok;
}

/**
 * The stairs can turn either way after the room is furnished. Prefer the far
 * left corner, clear of both turns and the straight descent. Keep other walls
 * as fallbacks if the rock there is missing. Pure.
 */
export function signPlaces(hub: Vec3, arrive: DirectionType, taken: (p: Vec3) => boolean): { spot: Vec3; wall: DirectionType }[] {
  const tunnels = new Set(floorCells(hub, arrive).map((c) => c.toString()));
  const sides = (a: number, b: number): DirectionType[] => [...(a === 1 ? [RIGHT[arrive]] : a === -1 ? [LEFT[arrive]] : []), ...(b === 2 ? [arrive] : b === 0 ? [RIGHT[RIGHT[arrive]]] : [])];
  return [[-1, 2] as const, ...ROOM_CELLS.filter(([a, b]) => a !== -1 || b !== 2)]
    .flatMap(([a, b]) => sides(a, b).map((wall) => ({ spot: roomCell(hub, arrive, [a, b]).offset(0, 1, 0), wall })))
    .filter(({ spot, wall }) => {
      const behind = spot.plus(STEP[wall]);
      return !taken(spot) && !taken(behind) && !tunnels.has(behind.toString());
    });
}

/** The places for a floor's sign as they are now (see signPlaces): free, with a wall of rock behind. */
function freeSignPlaces(floor: MineFloor): { spot: Vec3; wall: DirectionType }[] {
  const rec = mineRecord();
  if (!rec) return [];
  const niches = withShortFlights(floor.path.shortFlights, () => nicheCells(floor.path, floor.level));
  const taken = new Set([...allStairs(rec), ...niches.map((c) => c.toString())]);
  return signPlaces(floor.hub, arriveAt(floor), (p) => taken.has(p.toString())).filter(({ spot, wall }) => {
    const behind = bot.blockAt(spot.plus(STEP[wall]));
    return /^(air|cave_air)$/.test(bot.blockAt(spot)?.name ?? "") && behind?.boundingBox === "block" && (isNatural(behind.name) || OWN_FILLERS.has(behind.name));
  });
}

// Floors a sign couldn't be put up on (until it's restarted)
const noSignOn = new Set<string>();

/** True when a floor has no sign, with all of its room in sight and a place for one. */
function lacksSign(floor: MineFloor): boolean {
  if (noSignOn.has(floor.hub.toString())) return false;
  // (one that says something else, "8th floor" from before floors were numbered: as good as none)
  const old = signInRoom(floor);
  if (old) return !saysName(old, floor);
  return freeSignPlaces(floor).length > 0;
}

/** The sign in a floor's room, or null. */
function signInRoom(floor: MineFloor): Block | null {
  const arrive = arriveAt(floor);
  return ROOM_CELLS.map((c) => bot.blockAt(roomCell(floor.hub, arrive, c).offset(0, 1, 0))).find((b): b is Block => b !== null && b.name.endsWith("_sign")) ?? null;
}

/** True when a sign says the floor's name as it is now (floor 8.2). */
function saysName(sign: Block, floor: MineFloor): boolean {
  const text = (sign as unknown as { getSignText?: () => string[] }).getSignText?.()?.[0] ?? null;
  // (what it can't read, or reads as nothing, is left as it is)
  if (text === null || text.trim() === "") return true;
  return text.replace(/\s+/g, " ").trim().toLowerCase() === floorName(floor.level, floor.path).toLowerCase();
}

/** True when a floor lacks its sign, and it has one on it or the wood for it. */
export function needsSign(floor: MineFloor): boolean {
  const has = (re: RegExp, n: number): boolean => bot.inventory.items().some((i) => re.test(i.name) && i.count >= n);
  return (has(/_sign$/, 1) || has(/_planks$/, 8) || has(/_(log|stem)$/, 2)) && lacksSign(floor);
}

/**
 * The floor's sign ("1st floor", "2nd floor"...) on its room's wall, at eye
 * height (see signPlaces). False when it has nothing to make it of.
 */
export async function putFloorSign(hub: Vec3): Promise<boolean> {
  const floor = floorNow(hub);
  if (!floor || !lacksSign(floor)) return true;
  const { level } = floor;
  const name = floorName(level, floor.path);
  // One that says something else comes down first: a new one goes up in its place
  const old = signInRoom(floor);
  if (old) {
    if (!(await goToStep(hub)).ok) return true;
    const { breakBlock } = await import("../core/primitives");
    if (!(await breakBlock(old.position)).ok) return true;
    const { pickupNearbyItems } = await import("../actions/pickup");
    await pickupNearbyItems(bot, 4);
    console.log(`Mine: took down the old sign of ${name}.`);
  }
  const planks = bot.inventory.items().filter((i) => i.name.endsWith("_planks")).sort((a, b) => b.count - a.count)[0];
  const log = bot.inventory.items().filter((i) => /_(log|stem)$/.test(i.name)).sort((a, b) => b.count - a.count)[0];
  // Planks enough for one (6, and 2 more for its stick), else of its logs' wood
  const wood = planks && (planks.count >= 8 || !log) ? planks.name.replace(/_planks$/, "") : log ? log.name.replace(/^stripped_/, "").replace(/_(log|stem)$/, "") : null;
  if (!bot.inventory.items().some((i) => i.name.endsWith("_sign")) && (!wood || !(await makeFromBag(`${wood}_sign`, level)))) return false;
  const have = bot.inventory.items().find((i) => i.name.endsWith("_sign"))?.name;
  if (!have || isCommandCancelled()) return false;
  // Back at the hub: its table may be a few steps off
  if (!(await goToStep(hub)).ok) return true;
  const { placeBlockResult } = await import("../actions/blockPlacing");
  for (const { spot, wall } of freeSignPlaces(floor)) {
    if (isCommandCancelled()) return false;
    if (!(await placeBlockResult(have, spot.x, spot.y, spot.z, wall)).ok) continue;
    const { writeSign } = await import("../core/primitives");
    const wrote = await writeSign(spot, name.replace(/^f/, "F"));
    if (wrote.ok) chatter(`The ${name} of my mine has its sign.`, "mining");
    return true;
  }
  if (isCommandCancelled()) return false;
  noSignOn.add(hub.toString());
  console.log(`Mine: couldn't put up the ${name}'s sign.`);
  return true;
}

// When it looks at a floor's furniture next: never again since it connected
// once everything's been tried (one it couldn't put in isn't tried again on
// every tunnel), in a while when it had nothing to make something of
const furnishNext = new Map<string, number>();
const FURNISH_AGAIN_MS = 10 * 60_000;

/** True when a floor's room has no table or no furnace (by the places it knows) and it carries what one takes. */
export function needsFurniture(floor: MineFloor): boolean {
  const dim = currentDimension();
  const near = (p: Pos & { dimension?: string }): boolean => (p.dimension ?? dim) === dim && Math.abs(p.y - floor.hub.y) <= 1 && Math.hypot(p.x - floor.hub.x, p.z - floor.hub.z) <= IN_ROOM_CELLS;
  const has = (re: RegExp, n: number): boolean => bot.inventory.items().filter((i) => re.test(i.name)).reduce((sum, i) => sum + i.count, 0) >= n;
  const table = !getPlaces("crafting_table").some(near) && (has(/^crafting_table$/, 1) || has(/_planks$/, 4) || has(/_(log|stem)$/, 1));
  const furnace = !getPlaces("furnace").some(near) && (has(/^furnace$/, 1) || has(/^(cobblestone|cobbled_deepslate|blackstone)$/, 8));
  return table || furnace;
}
// A room's cells and its niches are this near its hub
const IN_ROOM_CELLS = 3.5;

/**
 * The crafting table and furnace in a floor's room's corners (owner: a
 * crafting table on every floor, and a furnace), its chest and its sign: it
 * crafts and smelts down there instead of going home. Made only from what
 * it carries. Best effort: none doesn't stop the mining. False when it had
 * nothing to make something of.
 */
export async function furnishFloor(hub: Vec3): Promise<boolean> {
  const put: string[] = [];
  let short = false;
  const rec = mineRecord();
  const floor = floorNow(hub);
  if (!rec || !floor) return true;
  const { level } = floor;
  const arrive = arriveAt(floor);
  // In its niche, never in its stairs
  const stairs = allStairs(rec);
  const inStairs = (p: Vec3): boolean => stairs.has(p.toString());
  const furniture: Array<readonly ["crafting_table" | "furnace", Vec3]> = [["crafting_table", floorTableSpot(hub, arrive)], ["furnace", floorFurnaceSpot(hub, arrive)]];
  const dim = currentDimension();
  for (const [item, niche] of furniture) {
    if (isCommandCancelled()) return false;
    const spot = furnitureSpot(niche, inStairs);
    if (!spot) continue;
    // (one standing in the room still, from before its niches: none more)
    const other = getPlaces(item).find((p) => (p.dimension ?? dim) === dim && !spot.equals(new Vec3(p.x, p.y, p.z)) && Math.abs(p.y - hub.y) <= 1 && Math.hypot(p.x - hub.x, p.z - hub.z) <= IN_ROOM_CELLS);
    if (other && bot.blockAt(new Vec3(other.x, other.y, other.z))?.name === item) continue;
    const there = bot.blockAt(spot);
    if (!there) continue;
    if (there.name === item) {
      // (standing already, and forgotten)
      const { saveCraftingTableLocation, saveFurnaceLocation } = await import("../managers/persistenceManager");
      await (item === "crafting_table" ? saveCraftingTableLocation(spot, currentDimension()) : saveFurnaceLocation(spot, currentDimension()));
      continue;
    }
    // Something else it or the owner put there: left alone
    if (there.boundingBox === "block" && !isNatural(there.name)) continue;
    if (!(await makeFromBag(item, level))) {
      short = true;
      continue;
    }
    if (!(await goToStep(hub)).ok || !(await digNiche(spot))) continue;
    // (what it dug, and a sign that hung on the rock there)
    const { pickupNearbyItems } = await import("../actions/pickup");
    await pickupNearbyItems(bot, 4);
    if (bot.blockAt(spot)?.boundingBox !== "empty") continue;
    const { placeBlockResult } = await import("../actions/blockPlacing");
    const placed = await plannedInMine(() => placeBlockResult(item, spot.x, spot.y, spot.z, "bottom"));
    // Falling gravel can produce the block update that ends a placement.
    if (!placed.ok || bot.blockAt(spot)?.name !== item) continue;
    const { saveCraftingTableLocation, saveFurnaceLocation } = await import("../managers/persistenceManager");
    await (item === "crafting_table" ? saveCraftingTableLocation(spot, currentDimension()) : saveFurnaceLocation(spot, currentDimension()));
    put.push(item === "crafting_table" ? "a crafting table" : "a furnace");
  }
  if (!isCommandCancelled()) {
    const chests = await putFloorChests(hub);
    if (chests.short) short = true;
    if (chests.put > 0) put.push(chests.put === 1 ? "a chest" : `${chests.put} chests`);
  }
  // Its sign last, with the floor's table there to make it at
  if (!isCommandCancelled() && !(await putFloorSign(hub))) short = true;
  if (put.length > 0) chatter(`Put ${put.join(", ")} in the ${floorName(level)}'s room of my mine.`, "mining");
  return !short;
}

/**
 * A floor's missing chests put in, each in a niche dug into the room's wall
 * (a chest won't open under a block, and placed against the table or furnace
 * it would open them), made from what it carries. How many, and whether it
 * was short of wood for one.
 */
export async function putFloorChests(hub: Vec3): Promise<{ put: number; short: boolean }> {
  const floor = floorNow(hub);
  let put = 0;
  if (!floor) return { put, short: false };
  const { level, path } = floor;
  const { spots, missing } = chestsToPut(path, level);
  for (const spot of spots) {
    if (put >= missing || isCommandCancelled()) break;
    if (!(await makeFromBag("chest", level))) return { put, short: true };
    if (!(await goToStep(hub)).ok) break;
    if (await placeFloorChest(spot)) put++;
    else console.log(`Mine: couldn't put a chest in the ${floorName(level)}'s room at ${spot}.`);
  }
  if (put > 0) await writeDownFloors();
  return { put, short: false };
}

/**
 * Clear the niche from the top down, including any gravel that falls in.
 * For a chest only the upper two cells need clearing. Leave existing
 * furniture in place.
 */
async function digNiche(spot: Vec3, height = NICHE_HEIGHT): Promise<boolean> {
  const { breakBlock } = await import("../core/primitives");
  for (let dy = height - 1; dy >= 0; dy--) {
    const c = spot.offset(0, dy, 0);
    const b = bot.blockAt(c);
    if (!b || b.boundingBox !== "block" || /^(chest|crafting_table|furnace)$/.test(b.name)) continue;
    if (!isNatural(b.name) || !(await breakBlock(c)).ok) return false;
  }
  return clearFallen([spot], height, undefined, async c =>
    isNatural(bot.blockAt(c)?.name ?? "") && (await breakBlock(c)).ok);
}

/**
 * A floor's chest in its niche, on its table or furnace: the niche dug out
 * of natural rock (never its own blocks), the chest put against the rock
 * beside it, and remembered as its own. True when it stands there.
 */
async function placeFloorChest(spot: Vec3): Promise<boolean> {
  if (!(await digNiche(spot, NICHE_HEIGHT - 1)) || bot.blockAt(spot.offset(0, 1, 0))?.boundingBox !== "empty") return false;
  if (bot.blockAt(spot)?.name !== "chest") {
    if (bot.blockAt(spot)?.boundingBox !== "empty") return false;
    const { placeBlockResult } = await import("../actions/blockPlacing");
    if (!(await placeBlockResult("chest", spot.x, spot.y, spot.z, "side")).ok) return false;
  }
  const placed = bot.blockAt(spot);
  if (placed?.name !== "chest") return false;
  const { noteChest } = await import("../actions/storage");
  await noteChest(placed, "placed");
  return true;
}

// Side routes off the lowest level's tunnels (owner): every 3 blocks, 10 long
const SIDE_EVERY = 3;
const SIDE_LENGTH = 10;
export type SideRoute = { arm: ArmName; at: number; side: "right" | "left" };

/** The side routes off a hub's tunnels, in the order they're dug. Pure. */
export function sideRoutes(): SideRoute[] {
  const out: SideRoute[] = [];
  for (const arm of ARMS) for (let at = SIDE_EVERY; at <= ARM_LENGTH; at += SIDE_EVERY) for (const side of ["right", "left"] as const) out.push({ arm, at, side });
  return out;
}

/**
 * The next side route off its lowest hub's tunnels: walked to where it leaves
 * the tunnel (a tunnel that ends sooner: skipped) and dug 10 blocks, mining
 * what it uncovers. Remembered one by one.
 */
async function digSideRoute(rec: MineRecord, level: number): Promise<"dug" | "skipped" | "all_done" | "no_tool"> {
  const routes = sideRoutes();
  // A cave can have air where a skipped or shortened sleeve would run.
  // Keep the original route numbers so saved progress still points to the same side.
  const lengths = sleevesKnown(rec, level);
  const i = routes.findIndex((r, index) => index >= rec.sidesDone && r.at <= (lengths?.[r.arm] ?? 0));
  if (i < 0) return "all_done";
  const r = routes[i]!;
  const h = hubStep(level);
  const arrive = dirAt(rec.direction, h, rec.turns);
  const way = armDirection(r.arm, arrive);
  const hub = stepAt(rec.start, rec.direction, h, rec.turns);
  const from = sleeveBase(hub, arrive, r.arm).plus(STEP[way].scaled(r.at));
  const save = (): Promise<void> => patchMine(() => ({ sidesDone: i + 1 }));
  // A blocked tunnel: on with the next
  if (bot.blockAt(from)?.boundingBox !== "empty" || !(await goToStep(from)).ok) {
    if (!isCommandCancelled()) await save();
    return "skipped";
  }
  const sideWay = armDirection(r.side, way);
  if (i === 0) report(`Side tunnels off my mine's lowest level: one every ${SIDE_EVERY} blocks, ${SIDE_LENGTH} long.`);
  const dug = await digStraightTunnel(sideWay, SIDE_LENGTH, from, 1, 2, { before: async () => (bagNearlyFull() ? "full" : "go") });
  if (!dug && tunnelStopReason() === "no_tool") return "no_tool";
  if (isCommandCancelled() || (!dug && tunnelStopReason() === "full")) return "skipped";
  await save();
  return "dug";
}

// Every tunnel at a hub counted done (a floor it knows nothing about)
const doneArms = (): Arms => ({ forward: { dug: ARM_LENGTH, blocked: true }, right: { dug: ARM_LENGTH, blocked: true }, left: { dug: ARM_LENGTH, blocked: true }, back: { dug: ARM_LENGTH, blocked: true } });

type Ways = Pick<MineRecord, "start" | "direction" | "turns" | "tried" | "stairs" | "level" | "deepest">;

/** What it digs next: a floor's sleeve, or the stairs down from a floor. */
export type MineJob = { do: "sleeve"; level: number; arm: ArmName } | { do: "down"; level: number };

// For diamonds, kitted (iron tools and armour, and this many ingots by), it
// digs its stairs straight down till its floor is below this
export const DIAMOND_BELOW = -42;
export const DEPTH_IRON = 24;

/** The stairs on from its lowest floor, while that floor isn't below DIAMOND_BELOW and there's a way down; else null. Pure. */
export function diamondDepthJob(rec: MineRecord, capWaits = false): MineJob | null {
  const y = withShortFlights(rec.shortFlights, () => stepAt(rec.start, rec.direction, hubStep(rec.level), rec.turns).y);
  if (y < DIAMOND_BELOW) return null;
  return withShortFlights(rec.shortFlights, () => wayDownLeft(rec, rec.level, capWaits)) ? { do: "down", level: rec.level } : null;
}

// Iron lies thickest from y 10 to 19: the game's middle layer of it peaks at
// y 16, and next to its mine there's about ten times as much there as at
// its bottom floors. Short of iron, the sleeves of a floor in that band come
// first, and once those are dug out, those of the floor under it, then the
// one under that, and so on down (never a floor over it)
export const IRON_TOP = 19;

/** The next sleeve of the highest floor of these stairs at or under IRON_TOP with one left; null with none. Pure. */
export function ironJob(rec: MineRecord): MineJob | null {
  return withShortFlights(rec.shortFlights, () => {
    const levels = Array.from({ length: rec.level + 1 }, (_, l) => l)
      .filter((l) => !(l === rec.level && rec.stairs <= hubStep(l)) && floorY(rec, l) <= IRON_TOP)
      .sort((a, b) => floorY(rec, b) - floorY(rec, a));
    for (const level of levels) {
      const arm = nextArm(armsAt(rec, level));
      if (arm) return { do: "sleeve" as const, level, arm };
    }
    return null;
  });
}

/** Iron tools and iron armour (or better): the first of what it wants with it that deep, the reserve of ingots the other. */
export async function geared(): Promise<boolean> {
  const { MILESTONES } = await import("./milestones");
  const done = (id: string): boolean => MILESTONES.find((m) => m.id === id)?.done() ?? false;
  return done("iron_tools") && done("iron_armor");
}

/** True while its mine has floors still to go down for diamonds. */
export function shortOfDiamondDepth(): boolean {
  const rec = mineRecord();
  return rec !== null && rec !== undefined && diamondDepthJob(rec) !== null;
}

/** True once it has had its iron armor. */
const hadIronArmor = (): boolean => Boolean((getMemory().milestones ?? {})["iron_armor"]);

/**
 * How many sleeves a floor gets: all four on the last floor (MIN_HUB_Y); on
 * the floors over it none once it has had its iron armor, and before that
 * one from y 0 up and three under it. Pure.
 */
export function sleevesFor(rec: Ways, level: number, armoured: boolean): number {
  if (deepEnough(rec, level)) return ARMS.length;
  if (armoured) return 0;
  return floorY(rec, level) < 0 ? 3 : 1;
}

/**
 * What to dig next: a sleeve it goes back to (what stopped it is dug through
 * now), else on its lowest floor, the sleeves that floor gets (sleevesFor;
 * one that ended early is followed by the next); then a way down from it,
 * until a floor below is dug (and it's that floor's turn). Nothing to do
 * there and all four ways down blocked: the same on the floor above, and so
 * on up, so the last floors branch off the one over them first. A mine no
 * way got to the bottom of digs the sleeves it left before it's done. Null
 * when every floor is done. `capWaits`: a blocked way that couldn't be closed
 * off yet is left for now (and its floor's sleeves dug meanwhile). Pure
 * (`armoured` aside).
 */
export function nextJob(rec: MineRecord, capWaits = false, armoured = hadIronArmor()): MineJob | null {
  // First what it goes back to (armToDoAgain)
  for (let level = rec.level; level >= 0; level--) {
    const arms = armsAt(rec, level);
    const arm = ARMS.find((a) => arms[a].again && (!sleeveFinished(arms[a]) || pokesTodo(arms[a]).length > 0));
    if (arm) return { do: "sleeve", level, arm };
  }
  for (let level = rec.level; level >= 0; level--) {
    const meanwhile = capWaits && level === rec.level && rec.deepest;
    const arm = nextArm(armsAt(rec, level), meanwhile ? ARMS.length : sleevesFor(rec, level, armoured));
    if (arm) return { do: "sleeve", level, arm };
    if (wayDownLeft(rec, level, capWaits)) return { do: "down", level };
  }
  if (mineFloors(rec).some((f) => f.hub.y <= MIN_HUB_Y + NEAR_BOTTOM)) return null;
  for (let level = rec.level; level >= 0; level--) {
    const arm = nextArm(armsAt(rec, level));
    if (arm) return { do: "sleeve", level, arm };
  }
  return null;
}

/** The four ways down from a floor, in the order they're tried. Pure. */
export function waysDown(rec: Ways, level: number): DirectionType[] {
  const arrive = dirAt(rec.direction, hubStep(level), rec.turns);
  return ARMS.map((a) => armDirection(a, arrive));
}

/**
 * The turns of its stairs with the next flight going `way` from a floor. Back
 * is under the stairs it came down by: two flat steps to the right first,
 * then down beside them, a wall between. Pure.
 */
export function turnsFor(rec: Ways, level: number, way: DirectionType): Turn[] {
  const h = hubStep(level);
  const above = rec.turns.filter((t) => t.at < h);
  const arrive = dirAt(rec.direction, h, above);
  if (way === arrive) return above;
  if (way === armDirection("back", arrive)) return [...above, { at: h, dir: RIGHT[arrive] }, { at: h + FLAT_STEPS, dir: way }];
  return [...above, { at: h, dir: way }];
}

/** The way its stairs go down from a floor now (dug, or turned to and not dug yet); null when none is started. Pure. */
export function wayTaken(rec: Ways, level: number): DirectionType | null {
  const h = hubStep(level);
  if (level === rec.level && rec.stairs <= h + 1 && !rec.turns.some((t) => t.at === h)) return null;
  return dirAt(rec.direction, h + FLAT_STEPS + 1, rec.turns);
}

/** The ways down from a floor not taken and not found blocked. Pure. */
export function waysLeft(rec: Ways, level: number): DirectionType[] {
  const taken = wayTaken(rec, level);
  const tried = rec.tried[String(hubStep(level))] ?? [];
  return waysDown(rec, level).filter((w) => w !== taken && !tried.includes(w));
}

/** True with something to do about the way down from a floor: one to dig or go on with, or a blocked one to close off. Pure. */
export function wayDownLeft(rec: Ways, level: number, capWaits = false): boolean {
  if (level === rec.level && rec.deepest) return !capWaits;
  if (level === rec.level && wayTaken(rec, level) !== null) return true;
  return deepEnough(rec, level) ? false : waysLeft(rec, level).length > 0;
}

/** As deep as it goes: no floor under this one (just over bedrock). */
const deepEnough = (rec: Ways, level: number): boolean => level + 1 >= MAX_LEVELS || floorY(rec, level) <= MIN_HUB_Y + NEAR_BOTTOM;
/** A floor's height. */
const floorY = (rec: Ways, level: number): number => stepAt(rec.start, rec.direction, hubStep(level), rec.turns).y;

/**
 * Its record with the way down from a floor given up: the stairs end at that
 * floor, which is the lowest again, with its own sleeves as they are; that
 * way is never taken again, and what's under that floor isn't its mine any
 * more. Pure.
 */
export function withoutWay(rec: MineRecord, level: number, way: DirectionType): Partial<MineRecord> {
  const h = hubStep(level);
  const floorY = stepAt(rec.start, rec.direction, h, rec.turns).y - 1;
  const upTo = <T,>(all: Record<string, T>, last: number): Record<string, T> => Object.fromEntries(Object.entries(all).filter(([k]) => Number(k) <= last));
  return {
    stairs: h + 1,
    level,
    arms: armsAt(rec, level),
    deepest: false,
    exhausted: false,
    turns: rec.turns.filter((t) => t.at < h),
    tried: { ...upTo(rec.tried, h), [String(h)]: [...new Set([...(rec.tried[String(h)] ?? []), way])] },
    floorArms: upTo(rec.floorArms, level - 1),
    roomsDone: Math.min(rec.roomsDone, level),
    shortFlights: Math.min(rec.shortFlights, level), // a new flight from here is a full one
    cavePlugs: rec.cavePlugs.filter((p) => p.y >= floorY),
    repairs: rec.repairs.filter((p) => p.y >= floorY),
  };
}

/** The cells a flight down from a floor and the room at its end would take, from step `from` on. Pure. */
export function flightCells(rec: Ways, level: number, way: DirectionType, from = hubStep(level) + 1): Vec3[] {
  const turns = turnsFor(rec, level, way);
  const end = hubStep(level + 1);
  const out: Vec3[] = [];
  for (let i = Math.max(from, hubStep(level) + 1); i <= end; i++) {
    const s = stepAt(rec.start, rec.direction, i, turns);
    for (let dy = 0; dy <= stepHeadroom(i, s.y); dy++) out.push(s.offset(0, dy, 0));
  }
  return [...out, ...roomSpace(rec.start, rec.direction, end + 1, level + 1, turns)];
}

/**
 * What a planned flight (`cells`) would run into: water, lava or a cave
 * (SMALL_POCKET air blocks or more; a small pocket is nothing), in it or
 * against it; null when it's clear. Its own mine (`own`) is neither. What
 * isn't loaded isn't known to be anything. Pure over `nameAt`.
 */
export function flightMeets(cells: Vec3[], own: Set<string>, nameAt: (p: Pos) => string | null): "water" | "lava" | "a cave" | null {
  const look = new Map<string, Vec3>();
  for (const c of cells) for (const p of [c, ...SIX.map((d) => c.offset(d.x, d.y, d.z))]) if (!own.has(p.toString())) look.set(p.toString(), p);
  const air: Pos[] = [];
  for (const p of look.values()) {
    const name = nameAt(p);
    if (name === "lava") return "lava";
    if (name === "water" || name === "bubble_column") return "water";
    if (name === "air" || name === "cave_air") air.push(p);
  }
  return airPockets(air, own, (p) => nameAt(p) ?? "stone").some((p) => p.big) ? "a cave" : null;
}

// A flight's first steps run along its floor, by its own sleeves and
// pokeholes; this far under the floor, a cell already dug is another way of its mine
const JOINS_UNDER = 2;

// Ways down only looked at are looked at again once a run, when there's no other
let relooked = false;

/**
 * Its record's blocked ways down without those it never dug a step of (it
 * only looked along them): null when there are none. Pure over its cells.
 */
function untriedLooks(rec: MineRecord): { tried: Record<string, DirectionType[]>; count: number } | null {
  const own = ownCells(rec);
  let count = 0;
  const tried: Record<string, DirectionType[]> = {};
  for (const [h, ways] of Object.entries(rec.tried)) {
    const level = [...Array(rec.level + 1).keys()].find((l) => hubStep(l) === Number(h));
    tried[h] = ways.filter((w) => {
      if (level === undefined) return true;
      // (dug when its steps under the floor are its own: its first ones lie
      // in the floor's room, which is dug whatever way it took)
      const under = roomAt(rec, level).y - JOINS_UNDER;
      const dug = flightCells(rec, level, w, hubStep(level) + 1).some((c) => c.y <= under && own.has(c.toString()));
      if (!dug) count++;
      return dug;
    });
  }
  return count > 0 ? { tried, count } : null;
}

/**
 * The cells of all its stairs and its floors' rooms, every way down
 * together: what a new flight must never run into (a sleeve, a pokehole or
 * a mined-out ore block it may cross; counted too, every way down from its
 * floors near home was blocked and its mine was taken for dug out).
 */
function stairsAndRooms(rec: MineRecord): Set<string> {
  return new Set(
    overPaths(rec, (path) => [
      ...mineStairCells(path.start, path.direction, path.stairs, path.level, path.turns, path.sideFrom).walk,
      ...dugRooms(path).flatMap((l) => roomSpace(path.start, path.direction, path.stairs, l, path.turns)),
    ]).map((c) => c.toString())
  );
}

/** The live look along a planned flight (from its floor, so it's all loaded). */
function lookAlong(rec: MineRecord, level: number, way: DirectionType, from?: number): ReturnType<typeof flightMeets> | "sculk that would hear me" | "another part of my mine" {
  // (`rec` may be its mine as it would be, with its floors under this one given up)
  return withShortFlights(rec.shortFlights, () => {
    const cells = flightCells(rec, level, way, from);
    const own = ownCellsForRooms(rec);
    // Stairs that come down into a floor another of its ways has dug: that
    // floor twice over, a second sign, and their last step can't be put in
    // its passage (a step up of two blocks)
    const under = roomAt(rec, level).y - JOINS_UNDER;
    const ahead = flightCells(rec, level, way, (from ?? hubStep(level)) + 1);
    const ways = stairsAndRooms(rec);
    if (ahead.some((c) => c.y <= under && ways.has(c.toString()))) return "another part of my mine";
    const meets = flightMeets(cells, own, (p) => bot.blockAt(new Vec3(p.x, p.y, p.z))?.name ?? null);
    // (seen before the first step, so no stairs are dug toward it and then closed off)
    return meets ?? (cells.some((c) => sculkListenerNear(c)) ? "sculk that would hear me" : null);
  });
}

/** "forward", "right", "left" or "back" for a way from a floor, as its stairs came in. */
const wayName = (rec: Ways, level: number, way: DirectionType): ArmName => ARMS[waysDown(rec, level).indexOf(way)] ?? "forward";

/** The first way down from a floor (as `rec` has it) that looks clear; the ones that don't are written down. Null (and said) when none is. */
async function clearWay(rec: MineRecord, level: number): Promise<DirectionType | null> {
  const h = String(hubStep(level));
  for (const w of waysLeft(rec, level)) {
    const meets = lookAlong(rec, level, w);
    if (!meets) return w;
    report(`Stairs going ${wayName(rec, level, w)} from the ${floorName(level)} would lead to ${meets}; looking another way.`);
    await patchMine((now) => ({ tried: { ...now.tried, [h]: [...new Set([...(now.tried[h] ?? []), w])] } }));
  }
  report(`Every way down from the ${floorName(level)} is blocked.`);
  return null;
}

/** True while it carries a pickaxe (one worn out is gone from its bag). */
const carriesPickaxe = (): boolean => bot.inventory.items().some((i) => i.name.endsWith("_pickaxe"));

/**
 * The stairs down from a floor: the first of its four ways that looks clear,
 * looked along before it's dug; one that turns out blocked is closed off and
 * the next is tried. From a floor with others under it (all done): those are
 * left open, never closed off (only danger is), and another way is taken. Null when there's a new floor, or no way is left (its
 * floor above is next); else why the trip ends.
 */
async function goDown(level: number): Promise<ActionResult | null> {
  // Closed off first when it's dug down at all, else just never taken again
  const giveUp = (way: DirectionType): Promise<void> =>
    patchMine((now) => (now.stairs >= hubStep(level) + FLAT_STEPS + 1 ? { deepest: true } : withoutWay(now, level, way)));
  for (;;) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    let rec = mineRecord();
    if (!rec) return fail("not_found", "no mine yet");
    const h = hubStep(level);
    const taken = wayTaken(rec, level);
    const used = rec.level > level;
    // Looked along from its floor, so it's all loaded
    const atHub = await goToStep(stepAt(rec.start, rec.direction, h, rec.turns));
    if (!atHub.ok) return atHub;
    // What's dug under this floor is left for a clear way instead, never closed
    // off: it's all done, and nothing there is a danger (only stairs that ran
    // into one are closed off, below)
    if (used && taken !== null) {
      if ((await clearWay({ ...rec, ...withoutWay(rec, level, taken) }, level)) === null) return null;
      console.log(`Mine: everything under my stairs going ${wayName(rec, level, taken)} from the ${floorName(level)} is done; on with another way, leaving them open.`);
      // (all of it kept: its floors, sleeves and chests stay its mine)
      await patchMine((now) => ({ ...withoutWay(now, level, taken), past: [...now.past, branchOf(now)] }));
      continue;
    }
    if (taken !== null && rec.deepest) {
      const closed = await closeWay(rec, level);
      if (!closed.ok) {
        if (wasStopped(closed)) return closed;
        // Left for now: its other floors are worked on meanwhile
        stairsBlockedUntil = Date.now() + STAIRS_RETRY_MS;
        return null;
      }
      report(`I closed off my stairs going ${wayName(rec, level, taken)} from the ${floorName(level)} (they're blocked).`);
      await patchMine((now) => ({ ...withoutWay(now, level, taken), seals: [...now.seals, ...closed.value] }));
      continue;
    }
    if (rec.deepest) {
      // Blocked before its first step: nothing to close off
      await patchMine((now) => withoutWay(now, level, waysDown(now, level)[0]!));
      continue;
    }
    let way = taken;
    if (way !== null) {
      // Cut off on the way down: what's left of it looked along first
      const meets = lookAlong(rec, level, way, rec.stairs);
      if (meets) {
        console.log(`Mine: the rest of my stairs going ${wayName(rec, level, way)} from the ${floorName(level)} leads to ${meets}.`);
        await giveUp(way);
        continue;
      }
    } else {
      if (deepEnough(rec, level)) return null;
      way = await clearWay(rec, level);
      if (way === null) return null;
      const to = way;
      report(`Digging my stairs ${floorY(rec, level) - floorY(rec, level + 1)} steps deeper, going ${wayName(rec, level, to)} from the ${floorName(level)}.`);
      await patchMine((now) => ({ turns: turnsFor(now, level, to) }));
      rec = mineRecord()!;
      await clearTheWay(rec, level);
    }
    const key = `stairs ${level} ${way}`;
    const before = rec.stairs;
    const dug = await digStairsTo(rec, hubStep(level + 1));
    if (dug.ok) {
      stretchFails.delete(key);
      await patchMine((now) => ({ stairs: hubStep(level + 1) + 1, level: level + 1, arms: freshArms(), deepest: false, floorArms: { ...now.floorArms, [String(level)]: armsAt(now, level) } }));
      return null;
    }
    // Ore its pickaxes can't mine yet in the way (gold with a stone pickaxe):
    // that way is blocked for now, never a danger, so its stairs are left as
    // they are, not closed off; the next way down is taken, and with none
    // left, the floor above (it went at the same block every time)
    if (dug.reason === "no_tool" && carriesPickaxe()) {
      console.log(`Mine: my stairs going ${wayName(rec, level, way)} from the ${floorName(level)} are blocked (${dug.detail}); another way.`);
      await patchMine((now) => withoutWay(now, level, way));
      continue;
    }
    if (dug.reason !== "refused") {
      // A walk or a dig that failed: again next time, a few times in a row
      if (dug.reason !== "unreachable") return dug;
      if ((mineRecord()?.stairs ?? 0) > before) stretchFails.delete(key);
      const times = (stretchFails.get(key) ?? 0) + 1;
      stretchFails.set(key, times);
      if (times < STRETCH_TRIES) return dug;
      stretchFails.delete(key);
    }
    console.log(`Mine: my stairs going ${wayName(rec, level, way)} from the ${floorName(level)} are blocked (${dug.detail}).`);
    await giveUp(way);
  }
}

/**
 * Its stairs it once closed off with nothing dangerous behind them (all the
 * floors under them were done): opened again, so all of its mine can be got
 * to. Never where water or lava is beside a block. How many it opened.
 */
export async function openSeals(): Promise<number> {
  const rec = mineRecord();
  if (!rec || rec.reopen.length === 0) return 0;
  const { breakBlock } = await import("../core/primitives");
  const cleared = await clearStepsDown();
  if (cleared > 0) console.log(`Mine: took ${cleared} blocks out of my old stairs' steps.`);
  const same = (a: Pos, b: Pos): boolean => a.x === b.x && a.y === b.y && a.z === b.z;
  const done = (p: Pos): Promise<void> => patchMine((now) => ({ reopen: now.reopen.filter((q) => !same(q, p)) }));
  let opened = 0;
  // (the top of each first: under it is the next one's way)
  for (const p of [...rec.reopen].sort((a, b) => b.y - a.y)) {
    if (isCommandCancelled()) break;
    const c = new Vec3(p.x, p.y, p.z);
    const b = bot.blockAt(c);
    if (!b) continue;
    if (b.boundingBox !== "block") {
      await done(p);
      continue;
    }
    if (SIDES6.some((d) => /water|lava/.test(bot.blockAt(c.plus(d))?.name ?? ""))) {
      console.log(`Mine: not opening my old seal at ${c}: there's water or lava beside it.`);
      await done(p);
      continue;
    }
    // Along its own mine only, to the room of the floor its stairs went down
    // from (never a walk that finds its own way: that went through the caves
    // beside its mine); the seal is its first step down, in reach from there
    const now = mineRecord() ?? rec;
    const hub = overPaths(now, (p) => dugRooms(p).map((l) => stepAt(p.start, p.direction, hubStep(l), p.turns)))
      .filter((h) => Math.abs(h.y - c.y) <= STAIR_HEADROOM + 1 && h.distanceTo(c) <= SEAL_FROM_HUB)
      .sort((a, b) => a.distanceTo(c) - b.distanceTo(c))[0];
    if (!hub) continue;
    let near = await goToStep(hub);
    if (near.ok && bot.entity.position.distanceTo(c) > 4.5) {
      // (from its room's last flat step, right by it)
      const own = spaceGrid(now).own;
      const step = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)].map((d) => new Vec3(c.x, hub.y, c.z).plus(d)).find((n) => own.has(n.toString()));
      if (step) near = await goToStep(step);
    }
    if (!near.ok || bot.entity.position.distanceTo(c) > 4.5) {
      // (the one over it first: the walk there is shut till then)
      if (!near.ok) console.log(`Mine: can't get to my old seal at ${c} yet (${near.detail ?? near.reason}).`);
      break;
    }
    const broke = await breakBlock(c);
    if (broke.ok) {
      opened++;
      await done(p);
    }
  }
  // (what's in the steps under the ones it opened: now that it can get to them)
  if (opened > 0) {
    const under = await clearStepsDown();
    if (under > 0) console.log(`Mine: took ${under} blocks out of my old stairs' steps.`);
  }
  const left = mineRecord()?.reopen.length ?? 0;
  if (opened > 0) console.log(`Mine: opened ${opened} blocks of stairs I'd closed off for nothing; ${left === 0 ? "all my floors can be got to again" : `${left} still to open`}.`);
  return opened;
}

/**
 * Blocks in the steps of every way down of its mine (feet, head and the
 * jump over them): pokeholes closed off into stairs it had no record of
 * then, a seal's leftovers. Taken out top down, each from the step above
 * it, so a walk down them gets through; never a danger seal or one that
 * holds back water or lava, and a step it can't get to ends the pass on
 * that way down. How many blocks.
 */
// What it put in a step or what fell in, never rock: a way down it has a
// poorer record of would be dug anew where it never went
const PUT_IN_STEP = /^(cobblestone|cobbled_deepslate|dirt|gravel|sand|red_sand)$/;

async function clearStepsDown(): Promise<number> {
  const rec = mineRecord();
  if (!rec) return 0;
  const { breakBlock } = await import("../core/primitives");
  const sealed = new Set(rec.seals.map((p) => `(${p.x}, ${p.y}, ${p.z})`));
  const seen = new Set<string>();
  let cleared = 0;
  for (const path of pathsOf(rec)) {
    // (the steps first, worked out with this way's own flights)
    const steps = withShortFlights(path.shortFlights, () =>
      Array.from({ length: Math.max(0, path.stairs - 2) }, (_, k) => k + 2).map((i) => {
        const s = stepAt(path.start, path.direction, i, path.turns);
        const cells = blockedCells(s, i, (p) => bot.blockAt(p)).filter((c) => !sealed.has(c.toString()) && PUT_IN_STEP.test(bot.blockAt(c)?.name ?? ""));
        return { s, above: stepAt(path.start, path.direction, i - 1, path.turns), cells };
      }),
    );
    for (const { s, above, cells } of steps) {
      if (isCommandCancelled()) return cleared;
      if (seen.has(s.toString())) continue;
      seen.add(s.toString());
      if (cells.length === 0) continue;
      if (!(await goToStep(above)).ok) break;
      for (const c of cells) if (!isCommandCancelled() && (await breakBlock(c)).ok) cleared++;
      if (cells.some((c) => bot.blockAt(c)?.boundingBox === "block")) break;
    }
  }
  return cleared;
}

/**
 * The way its stairs go down from a floor closed off, standing on the last
 * flat step: the whole first step down, floor to roof. The cells it filled.
 */
async function closeWay(rec: MineRecord, level: number): Promise<ActionResult<Pos[]>> {
  const first = hubStep(level) + FLAT_STEPS + 1;
  // Never dug that far: nothing to close
  if (rec.stairs < first) return ok([]);
  const step = stepAt(rec.start, rec.direction, first, rec.turns);
  const cells = Array.from({ length: STAIR_HEADROOM + 1 }, (_, dy) => step.offset(0, dy, 0));
  const solid = (c: Vec3): boolean => bot.blockAt(c)?.boundingBox === "block";
  const todo = cells.filter((c) => !solid(c));
  if (todo.length > 0) {
    await stockStairsFillers(todo.length + STEP_SUPPORTS);
    if (isCommandCancelled()) return fail("aborted", "stopped");
    const at = await goToStep(stepAt(rec.start, rec.direction, first - 1, rec.turns));
    if (!at.ok) return at;
    if (bot.entity.position.y < step.y + 0.5) return fail("unreachable", "I'm below them");
    const { breakBlock } = await import("../core/primitives");
    const { ensureBlock } = await import("../actions/digging");
    for (const c of todo) {
      if (isCommandCancelled()) return fail("aborted", "stopped");
      if (/torch/.test(bot.blockAt(c)?.name ?? "")) await breakBlock(c);
      await plannedInMine(() => ensureBlock(c, () => false, CAVE_FILL));
    }
    const open = cells.filter((c) => !solid(c));
    if (open.length > 0) return fail("refused", `${open.length} of ${cells.length} blocks didn't go in`);
  }
  console.log(`Mine: closed off my stairs at ${step}.`);
  return ok(cells.map((c) => ({ x: c.x, y: c.y, z: c.z })));
}

/**
 * Its table or furnace out of the way of stairs that go on through the
 * room's cells it stands on (from before its niches), and put in its niche.
 */
async function clearTheWay(rec: MineRecord, level: number): Promise<void> {
  const h = hubStep(level);
  const hub = stepAt(rec.start, rec.direction, h, rec.turns);
  const flat = Array.from({ length: FLAT_STEPS }, (_, k) => stepAt(rec.start, rec.direction, h + 1 + k, rec.turns));
  const { breakBlock } = await import("../core/primitives");
  const { pickupNearbyItems } = await import("../actions/pickup");
  const { forgetPlaces } = await import("../managers/persistenceManager");
  let takenOut = 0;
  for (const c of flat) {
    const name = bot.blockAt(c)?.name;
    if ((name !== "furnace" && name !== "crafting_table") || isCommandCancelled()) continue;
    if (!withinReach(c)) await goToStep(hub);
    if (!(await breakBlock(c)).ok) continue;
    takenOut++;
    await pickupNearbyItems(bot, 4);
    await forgetPlaces((q) => q.kind === name && q.x === c.x && q.y === c.y && q.z === c.z);
    console.log(`Mine: took the ${floorName(level)}'s ${name.replace(/_/g, " ")} out of my stairs' way, for its niche.`);
  }
  if (takenOut > 0 && !isCommandCancelled()) await furnishFloor(hub);
}

// Steps of its stairs it walks at a time between floors
const STAIR_LEG = 8;

/** Along one way down's stairs from step `from` to step `to`, a few steps at a time. */
async function alongStairs(way: MineRecord, from: number, to: number): Promise<ActionResult> {
  const step = (i: number): Vec3 => withShortFlights(way.shortFlights, () => stepAt(way.start, way.direction, i, way.turns));
  let i = from;
  for (;;) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    const there = await goToStep(step(i));
    if (!there.ok) return there;
    if (i === to) return ok();
    let next = i < to ? Math.min(to, i + STAIR_LEG) : Math.max(to, i - STAIR_LEG);
    // A pokehole can cut through an older flight that the regular stair repairs miss.
    // Stop on the last solid step and replace each missing support from there.
    for (let j = i + 1; j <= next; j++) {
      const floor = step(j).offset(0, -1, 0);
      if (!isOpenForStairs(bot.blockAt(floor)) || isKeptOpen(floor)) continue;
      if (j > i + 1) {
        next = j - 1;
        break;
      }
      const block = stairFiller();
      if (!block) return fail("missing_items", `nothing to put under step ${j} of my mine stairs`);
      if (isCommandCancelled()) return fail("aborted", "stopped");
      let put = await placeBlockAt(block, floor);
      if (!put.ok && put.reason === "no_support" && (await braceStepFloor(floor, step(j - 1)))) {
        if (isCommandCancelled()) return fail("aborted", "stopped");
        put = await placeBlockAt(stairFiller() ?? block, floor);
      }
      if (!put.ok) return put;
      console.log(`Mine: put back the floor under step ${j} at ${floor} before going down.`);
      next = j;
      break;
    }
    i = next;
  }
}

/**
 * To a floor of its mine along its stairs, a few steps at a time (from up
 * top, down them as ever). From another of its ways down: up that one to
 * where the two part, then down this one.
 */
async function toFloor(level: number, way: MineRecord): Promise<ActionResult> {
  const rec = mineRecord();
  if (!rec || !bot.entity) return fail("not_found", "no mine yet");
  if (upTop(rec)) return ok();
  const to = withShortFlights(way.shortFlights, () => hubStep(level));
  const pos = bot.entity.position;
  const destination = withShortFlights(way.shortFlights, () => stepAt(way.start, way.direction, to, way.turns));
  const standing = floorHolding(rec, pos, destination);
  if (standing?.hub.equals(destination)) return ok();
  // Not in its mine at all (by its house, which is lower than its own
  // entrance's ground): in by its entrance, from the top of its stairs, never
  // to the stair nearest its height (it tunnelled through the hill to it)
  const by = pathBy(rec, pos.floored());
  if (!standing && ownEntrance(rec) && (!by || by.off > JUST_OFF)) {
    const top = await intoMineTop(rec);
    if (!top.ok) return top;
    return alongStairs(way, 0, to);
  }
  // The way down it's on: the floor's it stands on, or else the nearest
  const on = standing?.path ?? by?.path ?? rec;
  let i = standing ? withShortFlights(on.shortFlights, () => hubStep(standing.level)) : (nearestStairStep(pos, on.start, on.direction, on.stairs, on.turns) ?? to);
  const meet = waysMeet(on, way);
  if (i > meet) {
    const up = await alongStairs(on, i, meet);
    if (!up.ok) return up;
    i = meet;
  }
  return alongStairs(way, i, to);
}

/**
 * Water or lava in a step's walking space or right against it (its sides,
 * floor and roof), or null. Pure over `look`.
 */
export function liquidAtStep(s: Pos, look: (x: number, y: number, z: number) => string | null): string | null {
  for (let dy = -1; dy <= STAIR_HEADROOM + 1; dy++) {
    for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const name = look(s.x + dx, s.y + dy, s.z + dz);
      if (name === "water" || name === "lava" || name === "bubble_column") return name === "bubble_column" ? "water" : name;
    }
  }
  return null;
}

/** The live check. */
const stepLiquid = (s: Vec3): string | null => liquidAtStep(s, (x, y, z) => bot.blockAt(new Vec3(x, y, z))?.name ?? null);

// Blocks for supports, beyond a step's own openings
const STEP_SUPPORTS = 6;

/** How many of step `i`'s floor, wall and roof blocks are open before it's dug: a cave it goes through. */
function stepOpenings(rec: MineRecord, i: number): number {
  const next = { ...rec, stairs: i + 1 };
  const walk = new Set(mineStairCells(next.start, next.direction, next.stairs, next.level, next.turns, next.sideFrom).walk.map((c) => c.toString()));
  return shellHoles(next, i, walk, hubTunnelCells(next.start, next.direction, next.stairs, next.level, next.turns, next.sideFrom)).length;
}

/**
 * Digs the mine's stairs on down to step `to` (a step at a time, from where
 * they end now), remembering each one. A blocked step stops it.
 */
async function digStairsTo(rec: MineRecord, to: number): Promise<ActionResult> {
  const { start, direction: dir } = rec;
  const from = Math.max(rec.stairs, 1);
  const top = stepAt(start, dir, from - 1, rec.turns);
  const atTop = await goToStep(top);
  // Not there (a walk that failed, a stop): try again next trip; never "as deep as it goes"
  if (!atTop.ok) return fail(atTop.reason === "aborted" ? "aborted" : "unreachable", atTop.detail);
  // Blocks for a step through a cave, floor, walls, roof and supports, before
  // it's dug: never left half built to go and look for more. False when it
  // can't get even `least`, or back to the step
  const blocksFor = async (i: number, least: number, spare: number): Promise<boolean> => {
    if (blocksCarried() >= least + spare) return true;
    console.log(`Mine: step ${i} of my stairs takes ${least} blocks or more and I have ${blocksCarried()}; getting more first.`);
    await stockStairsFillers(least + spare);
    return blocksCarried() >= least && !isCommandCancelled() && (await goToStep(stepAt(start, dir, i - 1, rec.turns))).ok;
  };
  // Up top, where the next trip loads up before it comes down
  // (written down: the next trip gets them before it comes down)
  const noBlocks = async (need: number): Promise<ActionResult> => {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    await patchMine(() => ({ blocksShort: Math.min(need, TRIP_BLOCKS) }));
    await upFromTheMine();
    return fail("not_ready", "not enough blocks to build the stairs with through a cave");
  };
  let refilled = false;
  for (let i = from; i <= to; i++) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    if (bagNearlyFull()) return fail("not_ready", "my bag is nearly full; emptying it before I dig on");
    const open = stepOpenings(rec, i);
    // (the first flight goes on without: it has no sleeves, and maybe no
    // chests, to get blocks from, and what it digs on the way is more)
    if (open > 0 && !(await blocksFor(i, open, STEP_SUPPORTS)) && (i > hubStep(0) || isCommandCancelled())) return noBlocks(open + STEP_SUPPORTS);
    // Water or lava at this step: a blocker for its stairs, never plugged and
    // dug past (owner: turn at water; plugged, its deepest stairs ran
    // through a flooded cave and it kept ending up under water)
    const liquid = stepLiquid(stepAt(start, dir, i, rec.turns));
    if (liquid) return fail("refused", `${liquid} at the next step`);
    if (!(await digDiagonalTunnel(dirAt(dir, i, rec.turns), 0, { width: 1, height: stepHeadroom(i, stepAt(start, dir, i, rec.turns).y) }, stepAt(start, dir, i, rec.turns), MINE_NAME, undefined, { save: false }))) {
      if (isCommandCancelled()) return fail("aborted", "stopped");
      const why = tunnelStopReason();
      // (still carrying a pickaxe: what's in the way is beyond it, gold ore
      // with a stone one, not a pickaxe worn out)
      if (why === "no_tool") return fail("no_tool", carriesPickaxe() ? "a block my pickaxe can't mine is in the way" : "my pickaxe wore out digging the stairs");
      if (why === "no_filler") {
        if (refilled || !(await blocksFor(i, 1, STAIRS_FILLER_SPARE))) return noBlocks(STAIRS_FILLER_SPARE + 1);
        refilled = true;
        i--; // the same step again
        continue;
      }
      // Only a real blocker means the stairs go no deeper
      if (why === "blocked" || why === "drop") return fail("refused", why === "drop" ? "a drop I can't build a floor over" : "water or lava I couldn't plug, or something built");
      return fail("unreachable", "the stairs stopped (I'll try again)");
    }
    await patchMine(() => ({ stairs: i + 1 }));
    // This step's floor, walls and roof whole before the next one (game
    // test: ten steps dug down through a cavern, the walls left for later,
    // and a creeper and a zombie came in)
    await mendNewStep(i);
  }
  // The new steps' walls and roof whole (game test: the second step ran
  // through a tunnel it had dug up to the grass, and the mine stayed open
  // to the surface)
  await lookAfterStairs();
  return ok();
}

// What ores drop, best first: strip mining takes every one it sees
const STRIP_ORES = ["diamond", "emerald", "raw_gold", "raw_iron", "redstone", "lapis_lazuli", "raw_copper", "coal"];

/**
 * Strip mining (owner): every ore it can see from the fresh tunnel, not only
 * what this trip is for (it walked past coal on the wall because it had
 * "enough"). Best first; then the wanted count is said when it moved.
 */
async function mineOresInSight(wants: OreWant[]): Promise<void> {
  const before = new Map(wants.map((w) => [w.item, carried(w.counts)]));
  // All the kinds of ore measured from one spot, never on from where the last took it
  const job = { from: bot.entity.position.clone(), until: Date.now() + MINE_LEASH.ms };
  // Ore it sees is gathered, its walks cutting through the walls to it; the
  // sleeve's floor is mended after (owner)
  await whileGathering(async () => {
    for (const item of STRIP_ORES) {
      if (isCommandCancelled() || bagNearlyFull()) return;
      if (oreCapped(item)) continue; // plenty of it (core/limits)
      await breathe();
      await collectBlock(item, VEIN_MAX, ORE_REACH, { seenOnly: true, ...job });
    }
  });
  for (const w of wants) {
    if (carried(w.counts) > (before.get(w.item) ?? 0)) chatter(`Found ${w.item.replace(/_/g, " ")}: ${carried(w.counts)} of ${w.enough}.`, "mining");
  }
}


// Cobblestone the first stone tools take: 2 pickaxes, an axe, a shovel, a sword
export const FIRST_STONE = 11;

/**
 * Gets about `count` more of `item` (cobblestone, coal, raw iron...) the way
 * a player does, with the owner's rules in one place:
 * - no shelter yet: only what it can see from here (no tunnels at all);
 * - a shelter, but no stone pickaxe: cobblestone from the first mine stairs
 *   dug with the wooden pickaxe, just enough for the stone tools; ores only
 *   when in sight;
 * - a stone pickaxe: down its mine, carrying on with the tunnel.
 */
/** What it carries that counts as `item` for mining (coal and charcoal, raw iron and ingots). */
export function carriedFor(item: string): number {
  return carried(item === "coal" ? COAL.counts : item === "raw_iron" ? IRON.counts : [item]);
}

// The lowest an ore lies (the game's ore placement): none deeper
const LOWEST_ORE: Record<string, number> = { coal: 0, copper: -16 };

/** Why its mine won't give this material where it digs now, or null. */
function notThatDeep(item: string): string | null {
  // Only an exact request for cobblestone needs stone. Trips that accept
  // either kind of cobble still use branchMine directly.
  const lowest = item === "cobblestone" ? 0 : LOWEST_ORE[oreKindOf(item) ?? ""];
  const rec = mineRecord();
  if (!rec || lowest === undefined) return null;
  const job = nextJob(rec);
  if (!job && item !== "cobblestone") return null;
  const y = withShortFlights(rec.shortFlights, () => floorY(rec, job?.level ?? rec.level));
  return y < lowest ? `${item.replace(/_/g, " ")} lies higher up than where my mine is dug now` : null;
}

export async function mineFor(item: string, count: number, stopWhen?: () => boolean): Promise<ActionResult> {
  const counts = item === "coal" ? COAL.counts : item === "raw_iron" ? IRON.counts : [item];
  const target = carried(counts) + count;
  const enough = (): boolean => carried(counts) >= target;
  const visible = async (): Promise<void> => {
    await collectBlock(item === "cobblestone" ? "stone" : item, target - carried(counts), 24, { seenOnly: true });
  };

  if (!shelterSlots()?.exit) {
    await visible();
    return enough() ? ok() : fail("not_found", `no ${item.replace(/_/g, " ")} in sight, and no shelter to start a mine from yet`);
  }
  if (!hasStonePickaxe()) {
    if (item !== "cobblestone") {
      await visible();
      return enough() ? ok() : fail("no_tool", `I mine for ${item.replace(/_/g, " ")} with a stone pickaxe, and I have none yet`);
    }
    // Blocked stairs (water near the top) must not stop stone tools for good:
    // stone in sight is the fallback
    const dug = await digMine(Math.max(target, FIRST_STONE));
    if (!enough()) await visible();
    if (!dug.ok && !enough()) return dug;
    return enough() ? ok() : fail("missing_items", "the mine's first stairs gave too little stone");
  }
  if (!myMine()) {
    const dug = await digMine();
    if (!dug.ok) return dug;
    if (enough()) return ok();
  }
  // Ore that never lies as deep as its mine is dug now (copper: not under
  // y -16) isn't gone down for: it dug its deepest floors for copper for
  // hours, a house waiting on it
  const higher = notThatDeep(item);
  if (higher) return fail("not_found", higher);
  const mined = await branchMine([{ item, enough: target, counts, stopWhen }], 16);
  // Its mine needs blocks before it can be worked in, so cobblestone can't
  // come from there: the stone it sees up top
  if (item === "cobblestone" && !mined.ok && isMineTrouble(mined) && !enough() && !isCommandCancelled() && upTop(mineRecord())) {
    await blocksFromOutside(target - carried(counts) + blocksCarried());
    return enough() ? ok() : mined;
  }
  return mined;
}
