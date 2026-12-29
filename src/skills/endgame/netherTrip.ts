// Path: src/skills/endgame/netherTrip.ts
// Its trips into the Nether on its own (the fortress search first): packed
// at home in iron armour with a gold helmet (piglins leave it alone; what's
// lost in lava is gone, so its diamond gear stays in its chests), the safe
// spot round its portal there first, then out from it on walks that keep
// off lava and within NETHER_LEASH of its portal, a trail of where it went
// kept as it goes. It turns back hurt, out of food or after NETHER_MS, by
// its portal (or its trail back to it), and takes its gear again at home.

import type { Block } from "prismarine-block";
import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import { bot } from "../../core/body";
import { bagNearlyFull, slotsInUse } from "../../core/bag";
import { gathering } from "../../core/stockLimits";
import { findStates, statesOf } from "../../core/chunks";
import { catalog } from "../../core/catalog";
import { isCommandCancelled } from "../../core/commandContext";
import { KEEP } from "../../core/limits";
import { holderOf } from "../../core/leases";
import { DECK_RADIUS, onForestWalk } from "./forestPlatform";
import { setNetherWalkRules, setStepRule } from "../../core/movements";
import { isAnyReflexActive } from "../../core/reflexes";
import { shieldInHand, shieldUsesLeft } from "../../core/plugins";
import { backAlongFortressTunnel, FENCE_WINDOW, forestRemaining, nearestStep, netherPassageCells, onForestRoute, spawnerWayLeft, upFromShortcut, upFromTheFortress, WINDOW } from "./netherTunnels";
import { report } from "../../core/narrator";
import { equipItem, goTo, syncInventory, withinReach } from "../../core/primitives";
import { ActionError, describeFailure, fail, ok, wasStopped, type ActionResult, type Failed } from "../../core/result";
import { chooseChest, stackSize, storeItems, storedNear, storedThere, takeItems } from "../../actions/storage";
import { getMemory } from "../../managers/persistenceManager";
import { wornArmor } from "../../actions/armor";
import { setNetherChase } from "../../actions/edges";
import { CLIMB, filling, fromMyChests, IRON, keepSome, leaveTheRest, myChestsHere, putInMine, saturation, signWood, takeGearBack, wearIron } from "../tripGear";
import { canVisitWithSword, count, dimensionNow, endgame, forestLocated, goToDimension, portalHeldBack } from "./state";
import { carriedHealing, HEAL_FOOD, HEAL_SATURATION, packHealingFood } from "./healing";
import { BASE_VERSION, netherBase, portalAt } from "./portalSite";

/** How far from its portal its walks in the Nether go. */
export const NETHER_LEASH = 160;
// How long it stays out at most
export const FOREST_SHIFT = "another shift on the warped forest platform";
const NETHER_MS = 15 * 60_000;
// Below this health, with nothing more to eat, it turns back
const BACK_HEALTH = 10;
// It keeps this far off lava beside it, and doesn't go over lava this far under it
const LAVA_UNDER = 6;
// A point of its trail every this many blocks
const TRAIL_EVERY = 6;
// What it takes along
const FOOD = 32;
// Leave up to two stacks at the base when there is stone to spare.
const RESERVE = KEEP.trip.netherStone;
const BASE_BLOCKS = 256 + RESERVE;
// Its covered way from the foot of its shaft to the blaze spawner, walls and roof
const SPAWNER_WAY_BLOCKS = 10 * 64;
// Its spot by the blaze spawner walled in, and what a fight there breaks
const POST_BLOCKS = 64;
// One stack stays on hand when leaving supplies at the base.
const CARRIED_THERE = 64;
// Torches: its base's two, and one every 12 blocks of its tunnels
const TORCHES = 16;
// Other trips take a smaller stack.
const ARROWS = 32;
const ARROWS_FOR_BLAZES = KEEP.carried.arrows;
// Shields for a fight with blazes: the one in its hand and a spare
const SHIELDS = KEEP.trip.shields;
const PICKAXES = 2;
// ... and uses enough in them for a trip's tunnel (a trip through solid rock
// breaks over 600 blocks): more of them, up to MOST_PICKAXES, till there are
const PICKAXE_USES = 750;
const MOST_PICKAXES = 4;
// With this many diamonds or more (its chests' counted) and short of iron for
// those pickaxes, a diamond pickaxe goes along instead: lost in lava it costs
// 3 of them, and mining deep for the iron took it hours
const DIAMONDS_FOR_A_PICK = 16;
const CHESTS = 2;
// For its way down to the fortress (a ladder all down its shaft)
const LADDERS = 16;
// Golden food for a fight with blazes: this many golden apples and golden
// carrots, and no trip with fewer than MIN_APPLES apples (or one and MIN_CARROTS carrots)
const GOLDEN_APPLES = 4;
const GOLDEN_CARROTS = 16;
const MIN_APPLES = 3;
const MIN_CARROTS = 8;
// Minimum for open platforms and unprotected approaches
const MIN_ARROWS = KEEP.trip.minBlazeArrows;
// Gold it wears there, so piglins leave it alone: two pieces, the ones that
// cost it least against iron first (a gold helmet is as good as iron, boots
// one point worse, a chestplate and leggings one and two worse), those it
// has before any it makes
const GOLD_PIECES = 2;
const GOLD: [string, "head" | "feet" | "torso" | "legs"][] = [["golden_helmet", "head"], ["golden_boots", "feet"], ["golden_chestplate", "torso"], ["golden_leggings", "legs"]];
const GOLD_MADE = ["golden_helmet", "golden_boots"];

const LAVA = /^(lava|fire|soul_fire)$/;
const isLavaAt = (x: number, y: number, z: number): boolean => LAVA.test(bot.blockAt(new Vec3(x, y, z))?.name ?? "");

/**
 * True for a cell a walk in the Nether keeps out of: lava or fire
 * in it, beside it, at its feet's level or under it, or under it a few
 * blocks down (over a lava lake). Pure over `lava`.
 */
export function byLava(p: { x: number; y: number; z: number }, lava: (x: number, y: number, z: number) => boolean, builtFloor: (x: number, y: number, z: number) => boolean = () => false): boolean {
  const [x, y, z] = [Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)];
  for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]] as const) for (const dy of [0, 1, -1]) if (lava(x + dx, y + dy, z + dz)) return true;
  // (a floor of its own strong blocks in between, under its feet or under
  // the cell its head is in, shuts off what's further down: its tunnels
  // cross lava lakes on such a floor, and it wouldn't walk its own tunnel)
  for (let d = 1; d <= LAVA_UNDER; d++) {
    if (builtFloor(x, y - d, z)) return false;
    if (d >= 2 && lava(x, y - d, z)) return true;
  }
  return false;
}
// What it builds its floors in the Nether of, and the fortress's own bricks,
// as strong and never dug: lava in a pocket under a fortress bridge's deck
// kept its walks off a step of its covered way to the blaze spawner
const BUILT_FLOOR = /^(cobblestone|cobbled_deepslate|polished_blackstone|stone_bricks|nether_bricks)$/;
const isBuiltFloor = (x: number, y: number, z: number): boolean => BUILT_FLOOR.test(bot.blockAt(new Vec3(x, y, z))?.name ?? "");

/** The pathfinder checks both feet and head. Magma hurts only underfoot,
 * so a solid magma block high in the wall leaves the tunnel walkable. */
export function unsafeNetherStep(p: { x: number; y: number; z: number }): boolean {
  const floor = new Vec3(Math.floor(p.x), Math.floor(p.y) - 1, Math.floor(p.z));
  return bot.blockAt(floor)?.name === "magma_block" || byLava(p, isLavaAt, isBuiltFloor);
}

/** True where its walks wouldn't step for lava under, though with a floor of its own strong blocks right under they would. */
export function wantsOwnFloor(p: { x: number; y: number; z: number }): boolean {
  const under = Math.floor(p.y) - 1;
  return byLava(p, isLavaAt, isBuiltFloor) && !byLava(p, isLavaAt, (x, y, z) => y === under || isBuiltFloor(x, y, z));
}

// A search asks about every place many times over: kept this long
const CELLS_MS = 3_000;
const cells = new Map<string, boolean>();
let cellsFrom = 0;

/** Forgets what it knew of lava by its walks (once it has filled some in). */
export function forgetLavaCells(): void {
  cells.clear();
  cellsFrom = Date.now();
}

// Its base round its portal: this far across and up or down
const BASE_ROUND = 8;
const BASE_HIGH = 5;
// At the fortress end of its way down: this far round the way out at the
// shaft's foot, and round the blaze spawner
const FORTRESS_ROUND = 24;
const SPAWNER_ROUND = 24;
// Back in from where it found itself off its ways (a fall, a knock back, a
// way it dug before this rule): straight to the nearest cell of them, from
// up to twice this far, digging too, like trapped off its mine (its tunnel's
// wall may be between)
const BACK_IN = 8;

let passages: { of: string; cells: Set<string>; built?: Set<string> } | null = null;
let passagesAt = 0;
/** Several steps can be built between normal checks of the passage map. */
export function forgetPassages(): void {
  passages = null;
}

/** The cells of its passages there (see netherPassageCells), worked out again as they grow. */
function passageSet(builtOnly = false): Set<string> {
  if (!passages || Date.now() - passagesAt >= CELLS_MS) {
    passagesAt = Date.now();
    const e = endgame();
    const of = JSON.stringify([e.shortcut?.lit, e.shortcut?.dug, e.shortcut?.way?.levels, e.shortcut?.way?.done, e.netherTunnel?.dug, e.netherSleeve?.dug, e.netherExplore, e.warpedSearch, e.netherWay?.done, e.netherWay?.levels, e.fortress, e.spawnerWay?.path.length, e.spawnerWay?.wide, e.spawnerNook]);
    if (passages?.of !== of) passages = { of, cells: new Set(netherPassageCells().map((p) => `${p.x},${p.y},${p.z}`)) };
  }
  if (builtOnly) return passages.built ??= new Set(netherPassageCells(true, 0).map((p) => `${p.x},${p.y},${p.z}`));
  return passages.cells;
}

// A builder needs room for the next columns. A chase or retreat must
// stay inside the ones already built, even at the open end of a tunnel.
function onCombatRoute(p: { x: number; y: number; z: number }): boolean {
  return inMyWays(passageSet(true), p, true);
}

/** Running away from a mob in any direction can lead deeper into the spawner room. */
function backIntoCover(from: Vec3): Vec3 | null {
  const { spawnerWay: way, blazeSpawner: spawner } = endgame();
  if (!way || !spawner || dimensionNow() !== "the_nether") return null;
  const me = bot.entity.position;
  if (me.distanceTo(new Vec3(spawner.x, spawner.y, spawner.z)) > SPAWNER_ROUND) return null;
  const step = nearestStep(way.path, me);
  // While building, the bot can be on the next step beside the last sealed one.
  if (step < 2 || step > way.done || nearestStep(way.path, from) < step - 1) return null;
  const p = way.path[Math.max(0, step - 12)]!;
  return new Vec3(p.x, p.y, p.z);
}

/**
 * True for a place its walks in the Nether may step: in or right beside the
 * passages it built, in its base, by the fortress end of its way down, or
 * just round where it stands (back in). With none built yet, anywhere.
 * Across the open Nether it would die in between.
 */
function byMyWays(p: { x: number; y: number; z: number }): boolean {
  const combat = holderOf("movement")?.name === "combat";
  if (!combat && isAnyReflexActive()) return true;
  const ways = passageSet(combat);
  if (!combat && ways.size === 0) return true;
  // A chase from the covered post must not use the open brick floor that
  // the builder and the pickup walk need. A knock off the path still lets it return.
  if (combat && endgame().spawnerWay?.whole) {
    const here = bot.entity.position.floored();
    const post = endgame().blazePost;
    if (post && Math.hypot(here.x - post.x, here.y - post.y, here.z - post.z) <= SPAWNER_ROUND &&
        ways.has(`${here.x},${here.y},${here.z}`)) return ways.has(`${p.x},${p.y},${p.z}`);
  }
  if (inMyWays(ways, p, combat)) return true;
  // Off them: back in from where it found itself off them, a few blocks at
  // most. That spot doesn't move with it: allowed round wherever it stood,
  // the allowance went along with it, and it walked off across the open
  // Nether a few blocks at a time
  const me = bot.entity?.position.floored();
  if (!me) return false;
  if (inMyWays(ways, me, combat)) {
    offFrom = null;
    backTo = null;
    return false;
  }
  if (!offFrom) {
    offFrom = me;
    backTo = nearestOf(ways, me);
  }
  return onWayBack(p);
}
// Where it found itself off its ways, till it's back on them, and the
// nearest cell of its passages from there
let offFrom: Vec3 | null = null;
let backTo: Vec3 | null = null;

/** The cell of its passages nearest `from` (by the most it's off along any axis). */
function nearestOf(ways: Set<string>, from: Vec3): Vec3 | null {
  let best: Vec3 | null = null;
  let d = Infinity;
  for (const k of ways) {
    const [x, y, z] = k.split(",").map(Number) as [number, number, number];
    const off = Math.max(Math.abs(x - from.x), Math.abs(y - from.y), Math.abs(z - from.z));
    if (off < d) {
      d = off;
      best = new Vec3(x, y, z);
    }
  }
  return best;
}

/**
 * True on the straight way from where it found itself off its ways to the
 * nearest cell of them (a block either side, and its head's height), and
 * only within BACK_IN: allowed all round there, a walk dug where it liked.
 */
function onWayBack(p: { x: number; y: number; z: number }): boolean {
  if (!offFrom || !backTo || offFrom.distanceTo(backTo) > BACK_IN * 2) return false;
  const a = offFrom;
  const ab = backTo.minus(a);
  const len2 = ab.dot(ab);
  const ap = new Vec3(p.x, p.y, p.z).minus(a);
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ap.dot(ab) / len2));
  const on = a.plus(ab.scaled(t));
  return Math.abs(p.x - on.x) <= 1.5 && Math.abs(p.z - on.z) <= 1.5 && p.y - on.y >= -1.5 && p.y - on.y <= 2.5;
}

/** What its walks there may dig: in its own passages (what fell in), and, off them, the way back in round where it found itself off. */
const mayDigThere = (p: { x: number; y: number; z: number }): boolean => passageSet().has(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) || onWayBack(p) || atShaftFoot(p);

/** True by the foot of its shaft, as high as it takes to get onto its ladder: what's there (its own block, put there by mistake) may be dug, or it can't climb out. */
function atShaftFoot(p: { x: number; y: number; z: number }): boolean {
  const way = endgame().netherWay;
  if (!way) return false;
  const exit = way.exit as { x: number; y: number; z: number };
  const near = (o: { x: number; z: number }): boolean => Math.abs(p.x - o.x) <= 1 && Math.abs(p.z - o.z) <= 1 && p.y >= exit.y - 1 && p.y <= exit.y + 3;
  if (!near(exit) && !near(way.shaft)) return false;
  return /^(cobblestone|cobbled_deepslate)$/.test(bot.blockAt(new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)))?.name ?? "");
}

/** True in or right beside its passages, in its base, or on the fortress side of its way down. */
function inMyWays(ways: Set<string>, p: { x: number; y: number; z: number }, exact = false): boolean {
  const portal = endgame().netherPortal;
  if (portal && Math.max(Math.abs(p.x - portal.x), Math.abs(p.z - portal.z)) <= BASE_ROUND && Math.abs(p.y - portal.y) <= BASE_HIGH) return true;
  if (onFortressSide(p)) return true;
  if (exact) return ways.has(`${p.x},${p.y},${p.z}`);
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) if (ways.has(`${p.x + dx},${p.y + dy},${p.z + dz}`)) return true;
  return false;
}

/** A route choice from memory. From the portal the fortress floor is usually unloaded. */
export function nearFortress(p: { x: number; y: number; z: number }, e = endgame()): boolean {
  const exit = e.netherWay?.exit;
  const spawner = e.blazeSpawner;
  return Boolean((exit && Math.hypot(p.x - exit.x, p.y - exit.y, p.z - exit.z) <= FORTRESS_ROUND) ||
    (spawner && Math.hypot(p.x - spawner.x, p.y - spawner.y, p.z - spawner.z) <= SPAWNER_ROUND));
}

/**
 * True at the fortress end of its way down: on the fortress's own bricks
 * (never the netherrack round it) near the way out at its shaft's foot or
 * the blaze spawner. Got to only down its shaft.
 */
export function onFortressSide(p: { x: number; y: number; z: number }): boolean {
  const e = endgame();
  if (e.netherWay?.stairs && !e.netherWay.open) return false;
  const exit = e.netherWay?.exit;
  if (!nearFortress(p, e)) return false;
  if (exit && Math.abs(p.x - exit.x) <= 1 && Math.abs(p.z - exit.z) <= 1 && Math.abs(p.y - exit.y) <= 2) return true;
  // (on bricks, or a step above them: a jump, the spawner's cage)
  const under = (dy: number): string => bot.blockAt(new Vec3(Math.floor(p.x), Math.floor(p.y) - dy, Math.floor(p.z)))?.name ?? "";
  return FORTRESS.test(under(1)) || FORTRESS.test(under(2)) || under(1) === "spawner";
}
// The fortress's own blocks
const FORTRESS = /nether_brick/;

// Withered on this trip (seen every second while it's out)
let witheredOnTrip = false;

/** True while it has the Wither effect (a wither skeleton's hit). */
export function withered(): boolean {
  const id = (bot.registry.effectsByName as Record<string, { id: number } | undefined> | undefined)?.["Wither"]?.id;
  return id !== undefined && (bot.entity?.effects as unknown as Record<number, unknown> | undefined)?.[id] !== undefined;
}

/** Its walks in the Nether keep off lava, within NETHER_LEASH of its portal, and to the ways it built there (`on` false: no longer). */
export function keepSafeInTheNether(on: boolean): void {
  const portal = endgame().netherPortal;
  const rule = (b: { position: { x: number; y: number; z: number }; boundingBox?: string }): boolean => {
    const onWalk = onForestWalk(b.position);
    if (!onWalk && !byMyWays(b.position)) return false;
    if (b.boundingBox === "block") return true;
    const p = b.position;
    // (along its own tunnels it goes as far as they do: a fortress is often further)
    if (!onWalk && portal && Math.hypot(p.x - portal.x, p.z - portal.z) > NETHER_LEASH && !(passageSet().size > 0 && inMyWays(passageSet(), p))) return false;
    if (Date.now() - cellsFrom > CELLS_MS) {
      cells.clear();
      cellsFrom = Date.now();
    }
    const key = `${p.x},${p.y},${p.z}`;
    let bad = cells.get(key);
    if (bad === undefined) cells.set(key, (bad = unsafeNetherStep(p)));
    return !bad;
  };
  setStepRule("nether", on ? rule : null);
  setNetherChase(on ? onCombatRoute : null, on ? backIntoCover : null);
  // Chasing a flying mob can put steps in the air above the real stairs.
  setNetherWalkRules(on ? {
    dig: mayDigThere,
    scaffold: p => dimensionNow() !== "the_nether" || !nearFortress(p) || !passageSet(true).has(`${p.x},${p.y},${p.z}`),
  } : null);
  offFrom = null;
  backTo = null;
}

const trail: Vec3[] = [];
// A later task may have to finish the same walk home.
let blazeTrail = false;

/** The walk home follows the same passages as the way out, including retries. */
async function backThroughThePortal(): Promise<ActionResult> {
  keepSafeInTheNether(true);
  try {
    return await followRouteHome(blazeTrail);
  } finally {
    keepSafeInTheNether(false);
    if (dimensionNow() !== "the_nether") {
      trail.length = 0;
      blazeTrail = false;
    }
  }
}

/** Back through its portal: straight to it, else by its trail back. */
async function followRouteHome(fromBlazes: boolean): Promise<ActionResult> {
  report("Heading back to my portal.");
  // (down by the fortress: up its ladder first, as it came down)
  if (!(await upFromShortcut())) return fail("unreachable", "I couldn't climb the stronghold portal ladder");
  const up = await upFromTheFortress();
  if (up && fromBlazes && !isCommandCancelled() && dimensionNow() === "the_nether") await backAlongFortressTunnel();
  if (isCommandCancelled()) return fail("aborted", "stopped");
  const went = await goToDimension("overworld");
  if (went.ok || wasStopped(went) || dimensionNow() !== "the_nether") return went;
  console.log(`Nether: no way straight to my portal (${describeFailure(went)}); back by my trail.`);
  // The stairs and covered way may already be behind it.
  const start = fromBlazes ? nearestStep(trail, bot.entity.position) : trail.length - 1;
  for (let i = start; i >= 0; i--) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    const p = trail[i]!;
    await goTo(new pf.goals.GoalNear(p.x, p.y, p.z, 2));
  }
  return goToDimension("overworld");
}

/** The blocks a trip takes to build with (its base finished or not: `forBase`). */
const tripBlocks = (trip: TripFor, forBase: boolean): number =>
  trip.tunnelBlocks !== undefined && !forBase ? RESERVE + trip.tunnelBlocks :
  trip.roomBlocks && !forBase ? trip.roomBlocks + RESERVE :
  trip.building ? KEEP.trip.buildingStoneSlots * stackSize("cobbled_deepslate") :
  // (its base and its tunnels take a lot of them; a trip for blazes with its
  // base finished only what it leaves there and what's left of its covered
  // way to their spawner: with all of it its bag was full before it set off)
  trip.blazes && !forBase ? RESERVE + POST_BLOCKS + spawnerWayLeft(SPAWNER_WAY_BLOCKS) : BASE_BLOCKS + (trip.blazes ? spawnerWayLeft(SPAWNER_WAY_BLOCKS) : 0);

/** The cells of its base's chests there. */
function baseChestSpots(): { x: number; y: number; z: number }[] {
  const e = endgame();
  return e.netherPortal && e.netherAxis ? netherBase(e.netherPortal, e.netherAxis).chests.flat() : [];
}

/** Stone last seen in the finished base, available just after crossing. */
const baseStone = (): number => (endgame().netherBaseVersion ?? 0) >= BASE_VERSION ? storedThere(baseChestSpots(), "the_nether", CLIMB) : 0;
const stockedThere = (trip: TripFor): boolean => baseStone() >= tripBlocks(trip, false);

// Take only what fits. Otherwise clearing a full bag throws the stone back out.
function stoneNeeded(name: string, wanted: number, building = false, materials = CLIMB): number {
  if (building) {
    const stone = bot.inventory.items().filter((i) => materials.includes(i.name));
    // One more pickup on the walk to the tunnel mustn't send it home.
    const slots = Math.max(0, Math.min(KEEP.trip.buildingStoneSlots - stone.length, KEEP.fullBag - 2 - slotsInUse()));
    const partial = stone.reduce((n, i) => n + (i.name === name ? i.stackSize - i.count : 0), 0);
    return Math.min(wanted - count(...materials), slots * stackSize(name) + partial);
  }
  const capacity = KEEP.trip.stoneSlots[name]! * stackSize(name);
  return Math.min(wanted - count(...CLIMB), capacity - count(name));
}

/** At home, use the ordinary distance and depth rules for bulk materials. */
export async function packStone(wanted: number, building = false): Promise<void> {
  // The site store holds the materials for unfinished layers, even between shifts.
  const site = dimensionNow() === "overworld" ? getMemory().building?.depot?.chests : undefined;
  const reserved = (site ?? []).map(p => new Vec3(p.x, p.y, p.z));
  for (const name of CLIMB) {
    while (!isCommandCancelled()) {
      const need = stoneNeeded(name, wanted, building);
      if (need <= 0) break;
      const before = count(name);
      await takeItems([{ name, count: need }], true, undefined, undefined, false, reserved);
      if (count(name) <= before) break;
    }
  }
}

/** For a tunnel load, a trip down the stairs is cheaper than making tools
 * to mine fresh stone. Only use the chests by its own mine rooms. */
async function packFromMine(wanted: number): Promise<void> {
  const { mineRecord, mineFloors, chestsByRoom } = await import("../mine");
  const rec = mineRecord();
  if (!rec) return;
  const rooms = mineFloors(rec).flatMap(({ hub }) => chestsByRoom(rec, hub));
  const tried: Vec3[] = [];
  const before = count(...CLIMB);
  const findLoad = (minimum: number) => chooseChest((contents, _away, c) =>
      rooms.some((r) => r.x === c.x && r.y === c.y && r.z === c.z) &&
      CLIMB.some((name) => Math.min(contents[name] ?? 0, stoneNeeded(name, wanted, true)) >= minimum), true, tried);
  while (!isCommandCancelled() && CLIMB.some((name) => stoneNeeded(name, wanted, true) > 0)) {
    const chest = (await findLoad(CARRIED_THERE)) ?? (await findLoad(1));
    if (!chest || isCommandCancelled()) break;
    tried.push(chest.position);
    // Both kinds share the same slots. Recount after each withdrawal.
    for (const name of CLIMB) {
      const need = stoneNeeded(name, wanted, true);
      if (need <= 0 || isCommandCancelled() || !storedThere([chest.position], "overworld", [name])) continue;
      const result = await takeItems([{ name, count: need }], true, chest);
      if (result?.full) break;
    }
  }
  if (count(...CLIMB) > before) console.log(`Nether: took ${count(...CLIMB) - before} building blocks from my mine.`);
}

/** Load stone at home, using the same mine stairs and bag space as tunnel work. */
export async function packCrossingStone(wanted: number): Promise<void> {
  await packStone(wanted, true);
  if (!isCommandCancelled() && count(...CLIMB) < wanted) await packFromMine(wanted);
}

const TUNNEL_BLOCKS = [...CLIMB, "netherrack"];

// Count the gear already packed and leave room for rock and separate ores.
function tunnelCapacity(digCells: number, materials: string[]): number {
  const rock = Math.min(KEEP.trip.tunnelDigSlots, Math.ceil(digCells / stackSize("netherrack")));
  const gear = slotsInUse() - bot.inventory.items().filter(i => materials.includes(i.name)).length;
  const slots = Math.min(KEEP.trip.buildingStoneSlots, KEEP.fullBag - gear - rock - KEEP.trip.tunnelOreSlots);
  return Math.max(RESERVE, slots * stackSize("cobbled_deepslate"));
}

function forestLoad(): number {
  const remaining = forestRemaining();
  const capacity = tunnelCapacity(remaining * 6, TUNNEL_BLOCKS);
  if (!forestLocated()) return capacity;
  const farm = endgame().warpedSearch?.farm;
  if (farm?.bridge && farm.ready && farm.radius === DECK_RADIUS) return RESERVE;
  const descent = farm?.stairs && !farm.stairs.short ? KEEP.trip.forestDescentStone : 0;
  return Math.min(capacity, KEEP.trip.forestPlatformStone + descent + (farm ? 0 : remaining * 12));
}

// At most half the load is wall material. Floors and lava plugs need stone.
function wallStock(wanted: number): number {
  return Math.min(Math.floor(wanted * KEEP.trip.tunnelWallShare), storedThere(baseChestSpots(), "the_nether", ["netherrack"]));
}

async function blocksFromTheBase(wanted: number, building: boolean, forest = false): Promise<void> {
  const materials = forest ? TUNNEL_BLOCKS : CLIMB;
  const before = count(...materials);
  const walls = forest ? wallStock(wanted) : 0;
  for (const name of materials) {
    const target = name === "netherrack" ? Math.min(wanted, count(...CLIMB) + walls) : wanted - walls;
    for (const spot of baseChestSpots()) {
      if (isCommandCancelled() || dimensionNow() !== "the_nether" || count(...materials) >= target) break;
      const chest = bot.blockAt(new Vec3(spot.x, spot.y, spot.z));
      const need = stoneNeeded(name, target, building, materials);
      if (need > 0 && chest?.name === "chest" && storedThere([spot], "the_nether", [name]) > 0) await takeItems([{ name, count: need }], false, chest);
    }
  }
  console.log(`Nether: took ${count(...materials) - before} blocks out of my chests here (${count(...materials)} on me).`);
}

/**
 * Spare strong blocks left in its base's chests there each trip:
 * what it keeps its base and tunnels up with (they fill, and another
 * double chest goes in).
 */
async function leaveReserve(returning = false, forest = false): Promise<void> {
  const e = endgame();
  if (!e.netherPortal || !e.netherAxis || dimensionNow() !== "the_nether") return;
  const { netherBase } = await import("./portalSite");
  const chests = netherBase(e.netherPortal, e.netherAxis).chests.flat().map((c) => new Vec3(c.x, c.y, c.z)).filter((c) => bot.blockAt(c)?.name === "chest");
  if (chests.length === 0) return;
  let left = Math.min(returning ? Infinity : RESERVE, count(...CLIMB) - CARRIED_THERE);
  const wanted: { name: string; count: number }[] = [];
  if (forest && count("netherrack")) wanted.push({ name: "netherrack", count: count("netherrack") });
  for (const name of CLIMB) {
    const n = Math.min(left, count(name));
    if (n > 0) wanted.push({ name, count: n });
    left -= n;
  }
  if (wanted.length === 0) return;
  const put = await storeItems("items", wanted, [], chests);
  const n = [...(put?.stored.values() ?? [])].reduce((a, b) => a + b, 0);
  if (n > 0) console.log(`Nether: left ${n} blocks in my chests here.`);
}

/** True when it should turn back: hurt with nothing to eat, out of food, or out too long. */
/** What a trip is for, where packing and turning back differ: `blazes`, a fight by their spawner (its diamond sword, golden food to heal). */
export type TripFor = { blazes?: boolean; shortcut?: boolean; forest?: boolean; search?: boolean; ore?: boolean; digCells?: number; tunnelBlocks?: number; portalBlocks?: number; building?: boolean; roomBlocks?: number };

function buildingLoad(trip: TripFor): number {
  if (trip.forest) return forestLoad();
  if (trip.digCells !== undefined) return Math.min(tripBlocks(trip, false), tunnelCapacity(trip.digCells, CLIMB));
  return tripBlocks(trip, false);
}

// Fighting blazes, it heals with golden food: it goes home only this hurt
// with no golden apple left (or hurt as usual with no golden food at all)
const BLAZE_BACK_HEALTH = 6;
const GOLDEN = ["golden_apple", "enchanted_golden_apple", "golden_carrot"];

const FULL_BAG = "my bag is full";
export const routineReturn = (reason: string | null): boolean => !reason || reason === FULL_BAG;

function timeToGoBack(since: number, trip: TripFor = {}): string | null {
  const food = bot.inventory.items().filter((i) => catalog().isFood(i.name)).reduce((n, i) => n + i.count, 0);
  // (a wither skeleton's hit: it can't heal while it lasts, golden apples or
  // not; once on a trip, the trip's over)
  if (witheredOnTrip || withered()) return "a wither skeleton withered me";
  if (food === 0) return "I'm out of food";
  if ((trip.blazes || trip.forest) && !shieldInHand() && count("shield") === 0) return "my shield broke";
  // (with no golden food, the filling food it carries heals it the same way)
  if (trip.blazes && (count(...GOLDEN) > 0 || carriedHealing() >= HEAL_SATURATION / 3)) {
    if (bot.health <= BLAZE_BACK_HEALTH && count("golden_apple", "enchanted_golden_apple") === 0) return "I'm hurt and out of golden apples";
  } else if (bot.health < BACK_HEALTH && bot.food >= 18) return "I'm hurt";
  if (trip.forest && !count("iron_sword", "diamond_sword", "netherite_sword")) return "I need a sword";
  if (bagNearlyFull()) return FULL_BAG;
  if (Date.now() - since > NETHER_MS) return trip.forest && endgame().warpedSearch?.farm?.ready ? FOREST_SHIFT : "it's time to go home";
  return null;
}

// Where each piece is worn, in its inventory's slots
const ARMOUR_SLOT: Record<"head" | "torso" | "legs" | "feet", number> = { head: 5, torso: 6, legs: 7, feet: 8 };
const DRESS_TRIES = 3;
// The server's word on its last moves comes in this long after
const DRESS_WAIT_MS = 600;
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Puts on what's in `wanted` where it isn't worn yet, looking again each time; what's still not on. */
async function dress(wanted: [string, "head" | "torso" | "legs" | "feet"][]): Promise<string[]> {
  const off = (): [string, "head" | "torso" | "legs" | "feet"][] => wanted.filter(([piece, slot]) => bot.inventory.slots[ARMOUR_SLOT[slot]]?.name !== piece);
  for (let round = 0; round < DRESS_TRIES && !isCommandCancelled(); round++) {
    await pause(DRESS_WAIT_MS);
    // The server's own word on what it wears and carries, not its view of it
    await syncInventory().catch(() => {});
    const wrong = off();
    if (wrong.length === 0) return [];
    for (const [piece, slot] of wrong) if (count(piece) > 0) await equipItem(piece, slot);
  }
  await pause(DRESS_WAIT_MS);
  await syncInventory().catch(() => {});
  return off().map(([piece]) => piece);
}

/** Take a mix from one chest in a single visit, in order of preference. */
async function takeMix(chest: Block, kinds: string[], need: number): Promise<void> {
  const wanted = [];
  for (const name of kinds) {
    const n = Math.min(need, storedThere([chest.position], "overworld", [name]));
    if (n > 0) wanted.push({ name, count: n });
    need -= n;
    if (!need) break;
  }
  if (wanted.length && !isCommandCancelled()) await takeItems(wanted, true, chest);
}

// A solid wall works just as well when there are no panes here.
async function packBars(): Promise<void> {
  const missing = KEEP.trip.tunnelPanes - count(...PANES);
  if (missing <= 0 || !bot.inventory.emptySlotCount() || isCommandCancelled()) return;
  const chest = await chooseChest((items, _, c) => withinReach(c) && PANES.some(name => items[name]), true, [], { go: false });
  if (chest) await takeMix(chest, PANES, missing);
}
const WOODS = ["oak", "spruce", "birch", "jungle", "acacia", "dark_oak", "mangrove", "cherry"];
const PANES = [WINDOW, FENCE_WINDOW, ...WOODS.map(w => `${w}_fence`)];

// What a Nether trip packs that no making room while it packs ever puts away
const TRIP_GEAR = /^(obsidian|flint_and_steel|shield|bow|arrow|ladder|torch|chest|crafting_table|iron_bars|.*_door|.*_fence|.*_sign|(iron|golden|diamond)_(helmet|chestplate|leggings|boots|sword|pickaxe)|golden_(apple|carrot)|ender_pearl)$/;

/** Packed at home for the Nether: two pieces of gold armour and iron, its other gear in its chests. */
async function packForTheNether(trip: TripFor, protectLoad: () => void): Promise<ActionResult> {
  const { comeHome } = await import("../choreTurns");
  const home = await comeHome();
  if (!home.ok) return home;
  await storeItems("unload", [], [], myChestsHere());
  if (isCommandCancelled()) return fail("aborted", "stopped");
  const { acquire } = await import("../acquire");
  const { liveWorld } = await import("../world");
  // Auto armour can move a piece out of the bag between two chest visits.
  const haveArmour = (piece: string): boolean => wornArmor().includes(piece) || count(piece) > 0;
  const availableGold = () => GOLD.filter(([piece]) => haveArmour(piece));
  for (const [piece] of GOLD) if (availableGold().length < GOLD_PIECES && !haveArmour(piece)) await fromMyChests(piece, 1);
  for (const piece of GOLD_MADE) if (availableGold().length < GOLD_PIECES && !haveArmour(piece)) await acquire(piece, 1, liveWorld);
  // Putting its diamond gear back on at home can move both gold pieces
  // into the bag. Use gold where it would otherwise need to make iron.
  const needIron = IRON.filter(([piece]) => !haveArmour(piece));
  const missingIron = new Set(needIron.filter(([piece]) => !storedNear(piece)).map(([, slot]) => slot));
  // A full pair of gold pieces can still leave a gap. A stored gold
  // replacement lets the iron it already owns cover a different slot.
  for (const [piece, slot] of GOLD) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    if (availableGold().filter(([, s]) => missingIron.has(s)).length >= GOLD_PIECES) break;
    if (missingIron.has(slot) && !haveArmour(piece) && storedNear(piece)) await fromMyChests(piece, 1);
  }
  const fetchIron = new Set(needIron.map(([, slot]) => slot));
  const wearing = wornArmor();
  const gold = availableGold().sort(([a, slotA], [b, slotB]) =>
    Number(missingIron.has(slotB)) - Number(missingIron.has(slotA)) ||
    Number(wearing.includes(b)) - Number(wearing.includes(a)) ||
    Number(fetchIron.has(slotB)) - Number(fetchIron.has(slotA))
  ).slice(0, GOLD_PIECES);
  let healedByFood = false;
  let pickUpFirst = false;
  // For blazes: its diamond sword, and golden food to heal by (golden carrots made at home from its gold)
  if (trip.blazes) {
    const { getLastDeath } = await import("../../actions/recovery");
    const died = getLastDeath();
    pickUpFirst = Boolean(endgame().netherDropped) || Boolean(died && /nether/.test(died.dimension) && !died.burned);
    if (count("diamond_sword") === 0) await fromMyChests("diamond_sword", 1);
    // Golden apples (regeneration and extra hearts) from its apples and gold, then golden carrots where it has carrots
    for (const g of ["golden_apple", "enchanted_golden_apple"]) await fromMyChests(g, 64);
    // The planner can go mining for the gold before it discovers there is no fruit.
    const gild = async (fruit: "apple" | "carrot", room: number) => {
      if (room > count(fruit)) await fromMyChests(fruit, room - count(fruit));
      const amount = Math.min(room, count(fruit));
      if (amount <= 0 || isCommandCancelled()) return;
      const food = `golden_${fruit}`;
      return acquire(food, count(food) + amount, liveWorld);
    };
    const made = await gild("apple", GOLDEN_APPLES - count("golden_apple", "enchanted_golden_apple"));
    if (isCommandCancelled()) return fail("aborted", "stopped");
    const apples = count("golden_apple", "enchanted_golden_apple");
    if (made && !made.ok && made.reason === "smelting" && apples < MIN_APPLES) return made;
    if (count("golden_carrot") < GOLDEN_CARROTS) await fromMyChests("golden_carrot", GOLDEN_CARROTS - count("golden_carrot"));
    if (apples < GOLDEN_APPLES) await gild("carrot", GOLDEN_CARROTS - count("golden_carrot"));
    if (isCommandCancelled()) return fail("aborted", "stopped");
    // Golden food first; with too little of it (no apples or carrots to be had in some biomes), the food that heals most
    if (apples < MIN_APPLES && !(apples >= 1 && count("golden_carrot") >= MIN_CARROTS)) {
      const healing = await packHealingFood();
      if (healing < HEAL_SATURATION) return fail("missing_items", `I have only ${apples} golden apples and ${count("golden_carrot")} golden carrots, and too little other food (${Math.round(healing)} of ${HEAL_SATURATION} saturation) to heal by against blazes`);
      healedByFood = true;
      console.log(`Blazes: packing ${apples} golden apples and ${count("golden_carrot")} golden carrots with ${Math.round(healing)} saturation of filling food.`);
    }
    // Take ammunition already available even for a sword fight.
    const ranged = !pickUpFirst && !canVisitWithSword();
    if (count("bow") === 0) await fromMyChests("bow", 1);
    if (ranged && count("bow") === 0 && !isCommandCancelled()) await acquire("bow", 1, liveWorld);
    if (count("arrow") < ARROWS_FOR_BLAZES) await fromMyChests("arrow", ARROWS_FOR_BLAZES - count("arrow"));
    if (!pickUpFirst && count("arrow") < ARROWS_FOR_BLAZES && !isCommandCancelled()) await (await import("../arrows")).restockArrows(ARROWS_FOR_BLAZES, ranged ? "trip" : "stock");
    if (ranged && (count("bow") === 0 || count("arrow") < MIN_ARROWS)) return fail("missing_items", `I have ${count("bow") === 0 ? "no bow" : `only ${count("arrow")} arrows`} for the blaze fight`);
  }
  // Never in with less gold than that: piglins go for it
  if (gold.length < GOLD_PIECES) return fail("missing_items", `I have only ${gold.length} of the ${GOLD_PIECES} pieces of gold armour I wear in the Nether`);
  // Iron on the rest, made when it has none (it burned with it once)
  const { IRON_ARMOR, makeFromIron, owned } = await import("../milestones");
  const goldSlots: string[] = gold.map(([, slot]) => slot);
  for (const [piece, slot] of IRON) {
    if (goldSlots.includes(slot) || haveArmour(piece)) continue;
    await fromMyChests(piece, 1);
    if (haveArmour(piece)) continue;
    if (isCommandCancelled()) return fail("aborted", "stopped");
    const made = await makeFromIron(IRON_ARMOR.filter(([name]) => name === piece));
    if (!made.ok && wasStopped(made)) return made;
    if (piece !== "iron_helmet" && !haveArmour(piece)) {
      const back = await comeHome();
      if (!back.ok) return back;
      return made.ok ? fail("missing_items", `no ${piece}`) : made;
    }
  }
  // What it's to wear there, slot by slot: never put away while it packs
  const dressFor: [string, "head" | "torso" | "legs" | "feet"][] = [...gold, ...IRON.filter(([piece, slot]) => !goldSlots.includes(slot) && haveArmour(piece)).map(([piece, slot]) => [piece, slot] as [string, "head" | "torso" | "legs" | "feet"])];
  for (const item of ["iron_sword", "flint_and_steel"]) {
    if (count(item) > 0) continue;
    await fromMyChests(item, 1);
    if (count(item) === 0) await acquire(item, 1, liveWorld);
  }
  // Two pickaxes (its digging there wears one out: then it can't dig at all)
  const c0 = catalog();
  // A search ends at the end of this stretch. Allow a full iron pick's
  // worth of extra digging for repairs and the way back.
  const spareUses = bot.registry.itemsByName["iron_pickaxe"]?.maxDurability ?? PICKAXE_USES;
  const pickUses = trip.ore ? spareUses : trip.search && trip.digCells !== undefined
    ? Math.min(PICKAXE_USES, trip.digCells + spareUses)
    : PICKAXE_USES;
  const pickaxes = (): number => bot.inventory.items().filter((i) => c0.toolKind(i.name) === "pickaxe" && c0.toolTier(i.name) < c0.toolTier("diamond_pickaxe")).length;
  if (pickaxes() < PICKAXES) await fromMyChests("iron_pickaxe", PICKAXES - pickaxes());
  const usesLeft = (): number =>
    bot.inventory
      .items()
      .filter((i) => c0.toolKind(i.name) === "pickaxe" && c0.toolTier(i.name) < c0.toolTier("diamond_pickaxe"))
      .reduce((n, i) => n + ((i as { maxDurability?: number }).maxDurability ?? 0) - ((i as { durabilityUsed?: number }).durabilityUsed ?? 0), 0);
  // Its iron pickaxes from its chests first; short of uses after that, with
  // diamonds to spare, a diamond pickaxe instead of a trip down for iron
  if (pickUses < PICKAXE_USES) console.log(`Nether: ${usesLeft()} pickaxe uses on hand, aiming for ${pickUses} including the return.`);
  while (pickaxes() < MOST_PICKAXES && usesLeft() < pickUses && !isCommandCancelled()) {
    const had = pickaxes();
    await fromMyChests("iron_pickaxe", 1);
    if (pickaxes() === had) break;
  }
  const diamondPick = usesLeft() < pickUses && owned(["diamond"]) >= DIAMONDS_FOR_A_PICK;
  if (diamondPick && count("diamond_pickaxe") === 0) await fromMyChests("diamond_pickaxe", 1);
  if (diamondPick && count("diamond_pickaxe") === 0 && !isCommandCancelled()) await acquire("diamond_pickaxe", 1, liveWorld);
  const withDiamond = diamondPick && count("diamond_pickaxe") > 0;
  if (withDiamond) console.log("Nether: a diamond pickaxe goes along (short of iron for pickaxes, diamonds to spare).");
  for (let n = pickaxes(); n < PICKAXES && !withDiamond && !isCommandCancelled(); n++) await acquire("iron_pickaxe", count("iron_pickaxe") + 1, liveWorld);
  while (!withDiamond && pickaxes() < MOST_PICKAXES && usesLeft() < pickUses && !isCommandCancelled()) {
    const had = pickaxes();
    await fromMyChests("iron_pickaxe", 1);
    if (pickaxes() === had) await acquire("iron_pickaxe", count("iron_pickaxe") + 1, liveWorld);
    if (pickaxes() === had) break;
  }
  if (trip.forest && !count("bow")) {
    await fromMyChests("bow", 1);
    if (!count("bow") && !isCommandCancelled()) await acquire("bow", 1, liveWorld);
  }
  if (count("arrow") < ARROWS) await fromMyChests("arrow", ARROWS - count("arrow"));
  if (trip.forest && count("bow") && count("arrow") < ARROWS && !isCommandCancelled())
    await (await import("../arrows")).restockArrows(ARROWS, "trip");
  // A double chest's two chests, for its base there (another one when those are half full)
  if (count("chest") < CHESTS) await fromMyChests("chest", CHESTS - count("chest"));
  if (count("chest") < CHESTS) await acquire("chest", CHESTS, liveWorld);
  const forBase = (endgame().netherBaseVersion ?? 0) < BASE_VERSION;
  // Count the stone already at the other end, but bring two stacks when available.
  // Load bulk stone last so the gear it leaves at home doesn't take up its slots.
  const load = tripBlocks(trip, forBase);
  let blocks = trip.forest ? RESERVE : trip.building ? Math.max(RESERVE, load - baseStone())
    : stockedThere(trip) ? RESERVE : tripBlocks(trip, forBase);
  if (!trip.building) await packStone(blocks);
  if (forBase) {
    if (count("crafting_table") === 0) await fromMyChests("crafting_table", 1);
    if (count("crafting_table") === 0) await acquire("crafting_table", 1, liveWorld);
  }
  if (count("torch") < TORCHES) await fromMyChests("torch", TORCHES - count("torch"));
  // Ladders for its way down to the fortress, till that's built
  // On the first survey take existing ladders for the possible drop to the
  // Nether floor. Once the portal is seen, craft only what remains to build.
  const link = trip.shortcut ? endgame().shortcut : undefined;
  const way = link?.way;
  const ladders = way ? Math.max(0, way.shaft.top - way.shaft.bottom + 1 - way.levels)
    : link?.whole && !link.surveyed ? Math.min(endgame().netherPortal!.y, count("ladder") + storedNear("ladder"))
    : endgame().fortress && !endgame().netherWay?.open && !endgame().netherWay?.stairs ? LADDERS : 0;
  if (count("ladder") < ladders) await fromMyChests("ladder", ladders - count("ladder"));
  if (count("ladder") < ladders && !isCommandCancelled()) await acquire("ladder", ladders, liveWorld);
  // Leave a separate sign for the fortress ladder. A hanging sign needs
  // different support and cannot go flat against the doorway.
  const ladderSign = endgame().fortress && !endgame().netherWay?.signed ? 1 : 0;
  const labelTunnels = trip.forest || (trip.shortcut ? trip.building : !trip.blazes && (!endgame().fortress || !endgame().netherTunnel?.whole));
  const sign = ladderSign + (labelTunnels ? KEEP.trip.tunnelSigns : 0);
  const signNames = () => [...new Set(bot.inventory.items().map(i => i.name).filter(n => n.endsWith("_sign") && !n.endsWith("_hanging_sign")))];
  const signs = (): number => signNames().reduce((n, name) => n + count(name), 0);
  if (signs() < sign) {
    const wood = WOODS.find(w => storedThere(myChestsHere(), "overworld", [`${w}_sign`]) > 0) ?? signWood();
    if (wood) {
      const name = `${wood}_sign`;
      const local = storedThere(myChestsHere(), "overworld", [name]);
      if (local) await fromMyChests(name, Math.min(local, sign - signs()));
      else if (!signs() && storedNear(name) > 0) await fromMyChests(name, 1);
      else if (!signs() && count(`${wood}_log`) < 2) await fromMyChests(`${wood}_log`, 2);
    }
    if (!signs() && (wood || ladderSign) && !isCommandCancelled()) await acquire(`${wood ?? "oak"}_sign`, sign, liveWorld);
  }
  // Its base's doors, a double door in each of its four ways out: never in without them
  if (forBase) {
    const { DOORS, packDoors } = await import("./portalSite");
    const have = await packDoors(DOORS);
    if (isCommandCancelled()) return fail("aborted", "stopped");
    if (have < DOORS) return fail("missing_items", `I have only ${have} of the ${DOORS} doors for my base in the Nether`);
  }
  if (trip.forest && !endgame().warpedSearch?.farm?.tunnel.some(s => s.platform) && !endgame().warpedSearch?.farm?.ready) {
    const { packDoors } = await import("./portalSite");
    if (await packDoors(KEEP.trip.forestDoor) < KEEP.trip.forestDoor && forestLocated())
      return fail("missing_items", "I need a door for the warped forest platform");
  }
  // Bars for the windows of its tunnels where they're out in the open
  if (!trip.blazes && !trip.ore) await packBars();
  if (isCommandCancelled()) return fail("aborted", "stopped");
  // (filling food only, the most filling first: melon slices hardly heal it)
  const foods = (): string[] => [...new Set(bot.inventory.items().map((i) => i.name))].filter((n) => catalog().isFood(n) && filling(n)).sort((a, b) => saturation(b) - saturation(a));
  const meals = (): number => foods().reduce((n, f) => n + count(f), 0);
  const kinds = ["cooked_beef", "cooked_porkchop", "cooked_mutton", "cooked_salmon", "cooked_chicken", "bread", "baked_potato"];
  // Visit each home chest at most once, taking all the kinds needed there.
  if (trip.forest) {
    const nearby = myChestsHere();
    const visited: Vec3[] = [];
    while (meals() < FOOD && bot.inventory.emptySlotCount() && !isCommandCancelled()) {
      const chest = await chooseChest((items, _, c) => kinds.some(name => items[name]) &&
        nearby.some(p => p.x === c.x && p.y === c.y && p.z === c.z), true, visited);
      if (!chest || isCommandCancelled()) break;
      visited.push(chest.position);
      await takeMix(chest, kinds, FOOD - meals());
    }
  }
  for (const kind of kinds) {
    if (isCommandCancelled() || !bot.inventory.emptySlotCount() || meals() >= (trip.forest ? FOOD / 2 : FOOD)) break;
    await fromMyChests(kind, FOOD - meals());
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");
  // (once more if it went missing as it packed)
  if (count("flint_and_steel") === 0) await fromMyChests("flint_and_steel", 1);
  if (count("flint_and_steel") === 0 && !isCommandCancelled()) await acquire("flint_and_steel", 1, liveWorld);
  if (count("flint_and_steel") === 0) return fail("missing_items", "I have no flint and steel to light my way home again");
  // For blazes a spare shield (its fireballs wore through the one it had,
  // and it fought on with none): from its chests, else made
  if ((trip.blazes || trip.forest) && !isCommandCancelled()) {
    const shields = (): number => count("shield") + (shieldInHand() ? 1 : 0);
    if (shields() < SHIELDS) await fromMyChests("shield", SHIELDS - shields());
    // A pickup trip comes straight back. Take a spare from storage, but
    // don't go mining for a second shield while the dropped kit waits.
    const needed = pickUpFirst ? KEEP.trip.recoveryShields : SHIELDS;
    if (shields() < needed && !isCommandCancelled()) {
      // A mine run for a spare can use up the whole trip. Keep smelting
      // and crafting from stock when the covered route and shield are ready.
      const stockOnly = trip.blazes && !pickUpFirst && endgame().spawnerWay?.whole && shieldUsesLeft() >= KEEP.trip.blazeShieldUses;
      const supplies = stockOnly ? { ...liveWorld, sources: liveWorld.sources.filter((s) => s.name === "taking from my chests" || s.name === "smelting") } : liveWorld;
      await acquire("shield", count("shield") + needed - shields(), supplies);
      if (isCommandCancelled()) return fail("aborted", "stopped");
      if (stockOnly && shields() < needed) {
        console.log(`Blazes: no spare shield from stock, ${shieldUsesLeft()} uses left on my shield.`);
      }
      if (trip.blazes && !pickUpFirst && !count("shield") && shieldUsesLeft() < KEEP.trip.blazeShieldUses) {
        return fail("missing_items", "I need a fresh shield for the blazes");
      }
    }
  }
  const c = catalog();
  const keep = new Map<string, number>([["flint_and_steel", 1], ["shield", trip.blazes || trip.forest ? SHIELDS : 1], ["bow", 1], ["arrow", ARROWS]]);
  if (trip.portalBlocks) {
    await fromMyChests("obsidian", trip.portalBlocks - count("obsidian"));
    if (count("obsidian") < trip.portalBlocks || !count("flint_and_steel")) return fail("missing_items", "missing portal supplies for the stronghold tunnel");
    keep.set("obsidian", trip.portalBlocks);
  }
  for (const pick of bot.inventory.items().filter((i) => c.toolKind(i.name) === "pickaxe" && c.toolTier(i.name) < c.toolTier("diamond_pickaxe")).sort((a, b) => c.toolTier(b.name) - c.toolTier(a.name)).slice(0, MOST_PICKAXES)) keep.set(pick.name, (keep.get(pick.name) ?? 0) + 1);
  keep.set("iron_sword", 1);
  if (withDiamond) keep.set("diamond_pickaxe", 1);
  if (trip.blazes) for (const it of ["diamond_sword", ...GOLDEN, "arrow"]) if (count(it) > 0) keep.set(it, count(it));
  keepSome(keep, CLIMB, blocks);
  keepSome(keep, foods(), healedByFood ? HEAL_FOOD : FOOD);
  keep.set("chest", Math.min(CHESTS, count("chest")));
  keep.set("torch", Math.min(TORCHES, count("torch")));
  if (ladders > 0) keep.set("ladder", Math.min(ladders, count("ladder")));
  if (!trip.blazes) keepSome(keep, PANES, KEEP.trip.tunnelPanes);
  keepSome(keep, signNames(), sign);
  if (forBase) keep.set("crafting_table", Math.min(1, count("crafting_table")));
  for (const door of bot.inventory.items().filter((i) => /_door$/.test(i.name) && !/iron/.test(i.name))) keep.set(door.name, (keep.get(door.name) ?? 0) + door.count);
  for (const [piece] of dressFor) if (!wornArmor().includes(piece)) keep.set(piece, 1);
  // Home again first: what it fetched may have taken it down its mine, and
  // its gear is left in its chests at home (down there it had none, and
  // set out for its portal from the bottom of its mine)
  const { comeHome: backHome } = await import("../choreTurns");
  const again0 = await backHome();
  if (!again0.ok) return again0;
  const missingGold = gold.find(([piece]) => !haveArmour(piece));
  if (missingGold) return fail("missing_items", `no ${missingGold[0]}`);
  // Change first so the old armour and spare supplies go away together.
  // Leave room for every piece even if the gold goes on last.
  if (bot.inventory.emptySlotCount() < IRON.length) {
    const first = await leaveTheRest(keep, { packFood: false });
    if (!first.ok) return first;
  }
  // Its armour: iron, and its gold where that goes
  const worn = await wearIron(IRON.filter(([piece, slot]) => !goldSlots.includes(slot) && (haveArmour(piece) || piece !== "iron_helmet")).map(([piece]) => piece));
  if (!worn.ok) return worn;
  for (const [piece, slot] of gold) {
    const on = await equipItem(piece, slot);
    if (!on.ok) console.log(`Nether: couldn't put on my ${piece.replace(/_/g, " ")} (${on.detail ?? on.reason}).`);
  }
  // Store the old gear and top up bread and golden food once.
  const left = await leaveTheRest(keep);
  if (!left.ok) return left;
  // Stored wheat only becomes bread once the spare gear is out of the bag.
  if (meals() < FOOD / 2) return fail("missing_items", "I have too little food for the Nether");
  if (trip.blazes && !pickUpFirst && !count("diamond_sword", "iron_sword")) return fail("missing_items", "I need a sword for the blazes");
  // Until the gear is ready, ore runs must still be able to unload their rubble.
  protectLoad();
  if (trip.forest || trip.digCells !== undefined) {
    const target = buildingLoad(trip);
    blocks = Math.max(RESERVE, target - baseStone() - (trip.forest ? wallStock(target) : 0));
    console.log(`${trip.forest ? "Warped forest" : trip.shortcut ? "Stronghold tunnel" : "Fortress tunnel"}: packing ${blocks} stone at home for a load of ${target} blocks with room for digging.`);
  }
  // Its blocks once more: taken out with a full bag, they may be short
  if (trip.building && count(...CLIMB) < blocks) {
    // A disconnect can leave the previous load on the floor by the chests.
    const { collectDrops } = await import("../../actions/pickup");
    const before = count(...CLIMB);
    await collectDrops(8, {
      makeSpace: false,
      leave: (entity) => {
        const item = entity.getDroppedItem();
        return !item || !CLIMB.includes(item.name) || item.count > stoneNeeded(item.name, blocks, true);
      },
    });
    if (count(...CLIMB) > before) console.log(`Nether: recovered ${count(...CLIMB) - before} loose building blocks at home.`);
  }
  await packStone(blocks, trip.building);
  const mineLoad = trip.building ? blocks : RESERVE;
  let minedStone = false;
  if (count(...CLIMB) < mineLoad) {
    await packFromMine(mineLoad);
    if (isCommandCancelled()) return fail("aborted", "stopped");
    // Deep mine floors yield cobbled deepslate. Count it before the
    // portal kit asks for ordinary cobblestone, then stow the extra drops.
    const reserve = trip.digCells ? RESERVE : KEEP.blocksToWalkWith;
    if (trip.building && trip.digCells !== undefined && count(...CLIMB) + baseStone() < reserve) {
      const { mineCrossingStone } = await import("./dragonPrep");
      const stone = await mineCrossingStone(reserve - baseStone());
      if (!stone.ok) return stone;
      minedStone = true;
    }
    const homeAgain = await backHome();
    if (!homeAgain.ok) return homeAgain;
  }
  // What it wears, by the server's word once it has caught up (with chests
  // opened in between, a piece put on can come off again), put right
  let wrong = await dress(dressFor);
  // Anything good it has on it again by now goes back too
  const isPrecious = (name: string): boolean => /^(diamond|netherite)/.test(name) && !(trip.blazes && name === "diamond_sword") && !(withDiamond && name === "diamond_pickaxe");
  if (minedStone || bot.inventory.items().some((i) => isPrecious(i.name))) {
    if (minedStone) console.log(`Nether: back with ${count(...CLIMB)} stone for my tunnel. Putting the other drops away.`);
    else console.log(`Nether: my good gear is on me again after packing (${bot.inventory.items().filter((i) => isPrecious(i.name)).map((i) => i.name).join(", ")}; wearing ${wornArmor().join(", ")}); putting it away once more.`);
    // Loading stone freed chest slots for the gear. Keep the new load on
    // this pass, or the stone goes straight back into those same slots.
    if (trip.building) for (const name of CLIMB) keep.set(name, count(name));
    const again = await leaveTheRest(keep, { packFood: false });
    if (!again.ok) return again;
    wrong = await dress(dressFor);
  }
  const precious = bot.inventory.items().find((i) => isPrecious(i.name));
  if (precious) return fail("full", `there's no room in my chests for my ${precious.name.replace(/_/g, " ")}`);
  const goldOn = gold.filter(([piece, slot]) => bot.inventory.slots[ARMOUR_SLOT[slot]]?.name === piece).length;
  if (goldOn < GOLD_PIECES) return fail("missing_items", `my gold armour won't stay on (wearing ${wornArmor().join(", ") || "nothing"})`);
  if (wrong.length > 0) console.log(`Nether: not wearing my ${wrong.join(", ")} as planned (wearing ${wornArmor().join(", ")}).`);
  console.log(`Nether: packed ${bot.inventory.items().map((i) => `${i.count} ${i.name}`).join(", ")}.`);
  return ok();
}

/** Why a trip turned back with a way into its base still open. */
export const DOORS_OPEN = "my base's doors aren't all in yet";

let atIt = 0;
/** True while it's packing for the Nether or there on a trip: nothing of its own cuts in on that (cut off, it starts over from home). */
export const onANetherTrip = (): boolean => atIt > 0;

type NetherJob = (turnBack: () => string | null) => Promise<boolean | Failed>;

/**
 * A trip into the Nether to do `job` there (it gets the time left; true:
 * done, it goes home): packed at home, through its portal, the safe spot
 * there, then `job` on safe walks, and home again with its gear back.
 */
export async function netherTrip(job: NetherJob, trip: TripFor = {}): Promise<ActionResult> {
  try {
    return await asNetherTrip(() => withStoneLoad(trip.building === true, (protect) => tripThere(job, trip, protect)));
  } catch (error) {
    // Chest visits can throw. Return the failure so the milestone waits before retrying.
    if (error instanceof ActionError) return error.result;
    throw error;
  }
}

export async function keepingStone<T>(building: boolean, job: () => Promise<T>): Promise<T> {
  return withStoneLoad(building, (protect) => {
    protect();
    return job();
  });
}

async function withStoneLoad<T>(building: boolean, job: (protect: () => void) => Promise<T>): Promise<T> {
  const added: string[] = [];
  const protect = () => {
    if (!building) return;
    for (const name of CLIMB) {
      if (gathering.has(name)) continue;
      gathering.add(name);
      added.push(name);
    }
  };
  try {
    return await job(protect);
  } finally {
    for (const name of added) gathering.delete(name);
  }
}

/** Runs `fn` as a trip to the Nether (onANetherTrip). */
export async function asNetherTrip<T>(fn: () => Promise<T>): Promise<T> {
  atIt++;
  try {
    return await fn();
  } finally {
    atIt--;
  }
}

async function tripThere(job: NetherJob, trip: TripFor, protectLoad: () => void): Promise<ActionResult> {
  const building = Boolean(trip.building);
  // A shift can end on the way home with the first load of drops.
  // Keep the trail and unload before trying for the rest.
  if (trip.blazes && dimensionNow() === "the_nether" && bagNearlyFull()) {
    blazeTrail = true;
    return homeFromTheNether();
  }
  if (dimensionNow() === "overworld") {
    // (a pillager patrol by its portal: later, with nothing packed for it now)
    const portal = endgame().overworldPortal;
    const { blockedByPatrol, patrolBy } = await import("../../actions/patrolReflex");
    if (portal && (patrolBy(portal) || portalHeldBack())) {
      blockedByPatrol(portal);
      return fail("held_back", `a pillager patrol is by my portal at ${portal.x}, ${portal.y}, ${portal.z}`);
    }
    const { whilePacking } = await import("../../actions/overflow");
    const packed = await whilePacking(TRIP_GEAR, () => packForTheNether(trip, protectLoad));
    if (!packed.ok) return packed;
    const went = await goToDimension("the_nether", building ? baseStone() : 0);
    if (!went.ok) return went;
  } else protectLoad();
  if (dimensionNow() !== "the_nether") return fail("refused", "I'm not in the Nether");
  const resume = trip.forest && onForestRoute();
  if (!resume && (trip.shortcut || trip.forest || trip.ore)) {
    const entry = endgame();
    const seen = portalAt(bot.entity.position);
    if (!seen || !entry.netherPortal || seen.axis !== entry.netherAxis || !seen.inner.equals(new Vec3(entry.netherPortal.x, entry.netherPortal.y, entry.netherPortal.z))) return fail("refused", "I didn't arrive at my Nether base");
  }
  let since = Date.now();
  trail.length = 0;
  blazeTrail = Boolean(trip.blazes);
  witheredOnTrip = false;
  const timer = setInterval(() => {
    if (withered()) witheredOnTrip = true;
    const p = bot.entity?.position;
    if (p && dimensionNow() === "the_nether" && (trail.length === 0 || trail[trail.length - 1]!.distanceTo(p) >= TRAIL_EVERY)) trail.push(p.floored());
  }, 1_000);
  let done: boolean | Failed = false;
  let why: string | null = null;
  // (before anything is built: a base finished on this trip has its doors in too)
  const forBase = (endgame().netherBaseVersion ?? 0) < BASE_VERSION;
  try {
    if (!resume) {
      const safe = await (await import("./portalSite")).secureNetherSide();
      if (!safe.ok && (wasStopped(safe) || safe.reason === "unreachable" || safe.reason === "interrupted")) return safe;
      if (!safe.ok) console.log(`Nether: my base round my portal isn't finished (${describeFailure(safe)}).`);
      // A load for the stronghold tunnel is already needed at the work face.
      // Even a partly filled chest can top it up within the bag's slot limits.
      // Even a partial load helps wall in the fortress. Keep the stone brought
      // from home and leave room in the bag for drops along the way.
      if (trip.blazes && !(endgame().spawnerWay?.whole && endgame().spawnerWay?.wide)) await blocksFromTheBase(buildingLoad(trip) - RESERVE, true);
      else if (building || stockedThere(trip) || count(...CLIMB) < RESERVE) await blocksFromTheBase(buildingLoad(trip), building, trip.forest);
      else await leaveReserve();
    }
    since = Date.now(); // (its time out there starts once its base stands)
    keepSafeInTheNether(true);
    // No further out while a way into its base is open: its doors come first
    const { doorsStand } = await import("./portalSite");
    if (forBase && !doorsStand()) why = DOORS_OPEN;
    else done = await job(() => (why = timeToGoBack(since, trip)));
    if (why === FOREST_SHIFT && !done && !isCommandCancelled()) {
      return { ok: false, reason: "partial", advanced: true, detail: FOREST_SHIFT };
    }
    // Return spare stone before crossing, while walks still stay in the tunnel.
    const base = endgame().netherPortal;
    if ((trip.forest || (!trip.shortcut && trip.digCells !== undefined && why === FULL_BAG)) && !isCommandCancelled() && dimensionNow() === "the_nether" &&
        base && bot.entity.position.distanceTo(new Vec3(base.x, base.y, base.z)) <= 8) {
      await leaveReserve(true, trip.forest);
    } else if (building && !isCommandCancelled() && !why && dimensionNow() === "the_nether" && count(...CLIMB) > CARRIED_THERE) {
      const nearBase = !trip.shortcut || await (await import("./netherTunnels")).walkShortcut(false);
      if (nearBase && !isCommandCancelled()) await leaveReserve(true);
    }
  } finally {
    keepSafeInTheNether(false);
    clearInterval(timer);
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (why) report(`Back from the Nether: ${why}.`);
  if (dimensionNow() !== "the_nether") return fail("interrupted", "the trip ended outside the Nether");
  const back = await backThroughThePortal();
  if (!back.ok) return back;
  if (trip.shortcut || trip.forest || trip.ore) {
    const home = endgame();
    const seen = portalAt(bot.entity.position);
    if (!seen || !home.overworldPortal || seen.axis !== home.overworldAxis || !seen.inner.equals(new Vec3(home.overworldPortal.x, home.overworldPortal.y, home.overworldPortal.z))) return fail("refused", "I didn't come out at home");
  }
  if (building) await storeBuildingLoad();
  if (await takeGearBack()) await (await import("../../actions/armor")).wearBestArmor();
  // Bring the obstacle home with the result. A failed return takes priority.
  if (typeof done !== "boolean") return done;
  return done ? ok() : fail("partial", why ?? "not done on this trip");
}

/** True when there was a load to store. Keep any stone that didn't fit for another try. */
export async function storeBuildingLoad(): Promise<boolean> {
  if (dimensionNow() !== "overworld" || isCommandCancelled()) return false;
  const extra = CLIMB.map((name) => ({ name, count: count(name) - KEEP.trip.stoneSlots[name]! * stackSize(name) })).filter((w) => w.count > 0);
  if (!extra.length) return false;
  await putInMine(extra);
  return true;
}

/** Home from the Nether with nothing to do there: through its portal (its way there kept to), then its gear back. */
export async function homeFromTheNether(): Promise<ActionResult> {
  const back = await backThroughThePortal();
  if (!back.ok) return back;
  await storeBuildingLoad();
  if (await takeGearBack()) await (await import("../../actions/armor")).wearBestArmor();
  return ok();
}

/** Nether bricks in the land it has loaded within `chunks` of `around`, the nearest first; null once stopped. */
export async function bricksNear(around: Vec3, chunks: number): Promise<Vec3[] | null> {
  const found = await findStates(around, chunks, statesOf(["nether_bricks", "nether_brick_fence", "nether_brick_stairs"]), () => !isCommandCancelled() && Boolean(bot.entity), 20, 120);
  return found ? found.map((f) => f.at).sort((a, b) => a.distanceTo(around) - b.distanceTo(around)) : null;
}

/** True while its base in the Nether is still to be finished (its portal there known). */
export const netherBaseDue = (): boolean => Boolean(endgame().overworldPortal && endgame().netherPortal) && (endgame().netherBaseVersion ?? 0) < BASE_VERSION && dimensionNow() === "overworld";

/** A trip of its own just to build its base round its portal in the Nether (the trip does that first). */
export const netherBaseTrip = (): Promise<ActionResult> => netherTrip(async () => true, { building: true });
