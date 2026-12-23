// Path: src/skills/oreSpots.ts
// Ore that shows outside, for its trips (coalTrip, oreTrip): hillsides,
// cliffs and ravines show a lot of it, and it only has to be walked to. At
// every stop it looks over all the land in view. What's near comes first, the
// nearest of it first, and all of a spot that can be got at is taken; then
// the spot worth the most for the walk. On a long way it looks again every
// so often, so it passes nothing by. Only ore is dug: its walks go over the
// ground and keep out of dark caves (core/overGround). What it sees and doesn't take is kept in its world's memory
// (`oreSeen`) and gone to later, at any distance a trip goes; what it
// couldn't get at is left alone for a few days. It only ever knows of ore it
// has seen.

import { Vec3 } from "vec3";
import { downInAHole } from "../core/pits";
import pf from "mineflayer-pathfinder";
import { bot } from "../core/body";
import { biomeAt, biomeBonus, oreBiome, wayThroughWoods } from "../core/oreBiomes";
import { catalog } from "../core/catalog";
import { breathe, columnAt, findStates, statesOf } from "../core/chunks";
import { isCommandCancelled } from "../core/commandContext";
import { forbiddenAt } from "../core/forbidden";
import { isProtected, liquidBehind, placingOnly, stepAllowed } from "../core/movements";
import { fromOre } from "../core/lootWorth";
import { inACaveNow, keepOutside } from "../core/overGround";
import { goTo } from "../core/primitives";
import { wasStopped, type ActionResult } from "../core/result";
import { inACave } from "../core/underRock";
import { travelToResult } from "../actions/movement";
import { getMemory, updateMemory } from "../managers/persistenceManager";
import { gameDay } from "../planner/diary";
import type { MemoryType } from "../schemas/types";
import { shelter } from "./capabilities";
import { groundAt } from "./explore";
import { openToSky } from "./surfaceOres";

type P3 = { x: number; y: number; z: number };
type Flat = { x: number; z: number };

/** The ores there are in the overworld. */
export const ORES = ["diamond", "emerald", "gold", "iron", "lapis", "redstone", "copper", "coal"];

/** The ore a block is ("deepslate_iron_ore" is "iron"), or null. Pure. */
export function oreOf(name: string | undefined): string | null {
  const kind = /^(?:deepslate_)?([a-z]+)_ore$/.exec(name ?? "")?.[1];
  return kind !== undefined && ORES.includes(kind) ? kind : null;
}

/** What one block of an ore is worth now: 0, and it's left where it is. */
export type Worth = (kind: string) => number;
export type Ore = P3 & { kind: string };

// Blocks it looks at between two turns for everything else
const A_TURN = 100;
// How far it looks from a stop (chunks: as far as they're loaded), and from what height up
const SEE_CHUNKS = 6;
const LOWEST = 48;
const SEE_UP = 96;
// Daylight on it: out in the open, not back in a cave
const OUTSIDE_LIGHT = 8;
// Ore this near to more of it is one spot
const ONE_SPOT = 8;
// A spot worth less than this isn't worth a walk (three blocks of coal), unless it's this near
const WORTH_A_WALK = 3;
const BESIDE = 32;
// Everything this near comes before anything further off, so it's not passed
// by now and come back for later
const NEAR_FIRST = 64;
// On its way further off, it looks round again each time it has come this far
const LOOK_EVERY = 48;
// Every spot costs some time, however near it is
const SPOT_COST = 24;
// Every block it's up, past what it climbs, costs as much as this many on the level
const UP_COST = 2;
// This long at a spot with nothing to show for it, and it's left
const SPOT_MS = 45_000;
// A short walk there takes no longer than this, or there's no good way
const SPOT_WALK_MS = 15_000;
// Walks that fail: on the way to one spot, at it, and between the stops
const WAY_FAILS = 2;
const SPOT_FAILS = 3;
const STOP_FAILS = 3;
// How high up ore is, and what's there of what it remembers, is told from this near
const IN_SIGHT = 32;
// What it couldn't get at is left alone for this many game days
const MISSED_DAYS = 5;
const STOPS = 8;

const key = (p: P3): string => `${p.x},${p.y},${p.z}`;
export const flat = (a: Flat, b: Flat): number => Math.hypot(a.x - b.x, a.z - b.z);
const apart = (a: P3, b: P3): number => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.z - b.z));

// --- Spots (pure) ---------------------------------------------------------------

/** Ore that's close together, as spots. Pure. */
export function oreSpots<T extends P3>(ores: T[]): T[][] {
  const left = [...ores];
  const spots: T[][] = [];
  while (left.length > 0) {
    const spot = [left.pop()!];
    for (let i = 0; i < spot.length; i++) {
      for (let j = left.length - 1; j >= 0; j--) if (apart(spot[i]!, left[j]!) <= ONE_SPOT) spot.push(...left.splice(j, 1));
    }
    spots.push(spot);
  }
  return spots;
}

/** Somewhere to go for ore: how much it's worth, and how far off it is. */
export type Goal = { value: number; away: number };

/** The next of these to go to, or null: the nearest of what's near, else the best for the walk to it. Pure. */
export function bestGoal<T extends Goal>(goals: T[]): T | null {
  const worth = (g: T): number => g.value / (g.away + SPOT_COST);
  const good = goals.filter((g) => g.value > 0 && (g.value >= WORTH_A_WALK || g.away <= BESIDE));
  const near = good.filter((g) => g.away <= NEAR_FIRST).sort((a, b) => a.away - b.away);
  return near[0] ?? good.sort((a, b) => worth(b) - worth(a))[0] ?? null;
}

/** Where it stops on its way round `home`, from the one nearest to `from` on. Pure. */
export function stopsRound(home: P3, radius: number, from: Flat): Flat[] {
  const stops = Array.from({ length: STOPS }, (_, i) => {
    const angle = (i / STOPS) * 2 * Math.PI;
    return { x: Math.round(home.x + radius * Math.cos(angle)), z: Math.round(home.z + radius * Math.sin(angle)) };
  });
  const away = stops.map((s) => flat(s, from));
  const first = away.indexOf(Math.min(...away));
  return [...stops.slice(first), ...stops.slice(0, first)];
}

// It reaches ore this far over the floor it stands on, and this far to the side
const REACH_UP = 3;
const REACH_SIDE = 3;
// It's a way off when it leads this far from the ore; this many places are looked at for it
const WAY_OFF = 24;
const MOST_PLACES = 1500;
// Up a block at a time, down this many at most
const DROP = 3;

/**
 * Whether there's a way on foot to somewhere it reaches `ore` from, by the
 * land round it: from each floor beside it (`climb` blocks up on its own
 * blocks at most), back over the ground. "no": all of them are cut off (a
 * ledge on a cliff). "unknown": it isn't all in view. Pure over `open` (it
 * fits there) and `floor` (it can stand on it), null for what it can't see; `turn`: a turn for everything else.
 */
export async function wayTo(
  ore: P3,
  open: (x: number, y: number, z: number) => boolean | null,
  floor: (x: number, y: number, z: number) => boolean | null,
  climb: number,
  turn: () => Promise<void> = async () => {}
): Promise<"yes" | "no" | "unknown"> {
  let unseen = false;
  const is = (v: boolean | null): boolean => {
    if (v === null) unseen = true;
    return v === true;
  };
  const stands = (x: number, y: number, z: number): boolean => is(open(x, y, z)) && is(open(x, y + 1, z)) && is(floor(x, y - 1, z));
  const seen = new Set<string>();
  // By how far off they are: straight out first
  const next: P3[][] = Array.from({ length: WAY_OFF + 1 }, () => []);
  const add = (x: number, y: number, z: number): boolean => {
    const k = `${x},${y},${z}`;
    if (seen.has(k)) return false;
    seen.add(k);
    const off = Math.floor(Math.hypot(x - ore.x, z - ore.z));
    if (off >= WAY_OFF) return true;
    next[off]!.push({ x, y, z });
    return false;
  };
  for (let dx = -REACH_SIDE; dx <= REACH_SIDE; dx++) {
    for (let dz = -REACH_SIDE; dz <= REACH_SIDE; dz++) {
      if (Math.hypot(dx, dz) > REACH_SIDE + 0.5) continue;
      const [x, z] = [ore.x + dx, ore.z + dz];
      for (let y = ore.y + 2; y >= ore.y - REACH_UP; y--) if (stands(x, y, z)) add(x, y, z);
      const top = ore.y - REACH_UP;
      for (let y = top; y >= top - climb && is(open(x, y, z)) && is(open(x, y + 1, z)); y--) if (stands(x, y, z)) add(x, y, z);
    }
  }
  for (let n = 1; n <= MOST_PLACES; n++) {
    if (n % 50 === 0) await turn();
    const at = next.findLast((l) => l.length > 0)?.pop();
    if (!at) return unseen ? "unknown" : "no";
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const [x, z] = [at.x + dx, at.z + dz];
      // From a block lower (a jump up), as high, or up to DROP higher (a drop down)
      for (let y = at.y - 1; y <= at.y + DROP; y++) if (stands(x, y, z) && add(x, y, z)) return "yes";
    }
  }
  return "yes"; // a lot of ground there
}

// --- What it remembers ------------------------------------------------------------

/** A spot it has seen: the ore there, and the game day it couldn't get at it. */
export type SeenSpot = NonNullable<MemoryType["oreSeen"]>[number];

/**
 * What's remembered after another look: of what's in view (`inView`) only
 * what's there now (`seen`), of the rest what it knew. `missed`: that ore
 * couldn't be got at now. Pure.
 */
export function rememberSpots(known: SeenSpot[], seen: Ore[], inView: (p: P3) => boolean, missed: (o: Ore) => boolean, day: number, biomeOf: (p: P3) => string | null = () => null): SeenSpot[] {
  const now = oreSpots(seen).map((spot): SeenSpot => {
    const ores: Record<string, number> = {};
    for (const o of spot) ores[o.kind] = (ores[o.kind] ?? 0) + 1;
    const before = known.find((k) => k.missed !== undefined && day - k.missed < MISSED_DAYS && spot.some((o) => apart(o, k) <= ONE_SPOT));
    // (what it took of it is gone: what's left of it that it tried for can't be had)
    const day0 = spot.some(missed) ? day : before?.missed;
    const { x, y, z } = spot[0]!;
    const biome = biomeOf(spot[0]!);
    return { x, y, z, ores, ...(day0 !== undefined ? { missed: day0 } : {}), ...(biome ? { biome } : {}) };
  });
  return [...known.filter((k) => !inView(k)), ...now];
}

/** True for a spot it couldn't get at lately. Pure. */
export const leftAlone = (spot: SeenSpot, day: number): boolean => spot.missed !== undefined && day - spot.missed < MISSED_DAYS;

const known = (): SeenSpot[] => getMemory().oreSeen ?? [];

/** Everything showing in daylight in the land round it that it may take. */
async function oreInView(): Promise<Ore[]> {
  const me = bot.entity.position.floored();
  const kinds = new Map<number, string>();
  for (const kind of ORES) for (const state of statesOf([`${kind}_ore`, `deepslate_${kind}_ore`])) kinds.set(state, kind);
  // Read a chunk at a time, letting everything else go on in between: it's a
  // lot of blocks for one go (most of them buried, thousands in all)
  const found = await findStates(me, SEE_CHUNKS, new Set(kinds.keys()), () => !isCommandCancelled(), LOWEST, me.y + SEE_UP);
  const look = (p: P3): ReturnType<typeof bot.blockAt> => bot.blockAt(new Vec3(p.x, p.y, p.z));
  const out: Ore[] = [];
  for (const [i, { at, state }] of (found ?? []).entries()) {
    if (i % A_TURN === 0) await breathe();
    if (!bot.entity || isCommandCancelled()) break;
    // (never in a forest, a jungle or a swamp: oreBiomes)
    if (openToSky(at, look, OUTSIDE_LIGHT) && mayTake(at) && shallow(at) && oreBiome(biomeAt(at))) out.push({ x: at.x, y: at.y, z: at.z, kind: kinds.get(state)! });
  }
  return out;
}

// Ore this far under the ground round it or less is out in the open (a cliff, a slope, a cave's mouth); deeper, in a ravine or a big cave, it is down among the mobs: five of its deaths were there
const MOST_DEEP = 10;

/** True when `p` is no deeper than MOST_DEEP under the highest ground round it (its own column and four 6 blocks off). */
function shallow(p: Vec3): boolean {
  const top = (x: number, z: number): number | null => {
    for (let y = p.y + 40; y >= p.y; y--) {
      const b = bot.blockAt(new Vec3(x, y, z));
      if (!b) return null;
      if (b.boundingBox === "block" && !b.name.endsWith("_leaves") && !/_log$/.test(b.name)) return y;
    }
    return null;
  };
  const tops = [[0, 0], [6, 0], [-6, 0], [0, 6], [0, -6]].map(([dx, dz]) => top(p.x + dx!, p.z + dz!)).filter((y): y is number => y !== null);
  return tops.length === 0 || Math.max(...tops) - p.y <= MOST_DEEP;
}

/** Ore it may dig: not in anything it keeps, or must keep out of, with no water or lava behind it, and not down in an open hole. */
const mayTake = (p: Vec3): boolean =>
  oreOf(bot.blockAt(p)?.name) !== null &&
  !isProtected(p) &&
  !forbiddenAt(p) &&
  !liquidBehind(p, (x, y, z) => bot.blockAt(new Vec3(x, y, z))?.name ?? null) &&
  // (never down in an open hole, a ravine: it would fall in and lose all)
  !downInAHole(p, (q) => bot.blockAt(new Vec3(q.x, q.y, q.z))?.boundingBox === "empty");

/** In the part of the world a look from here reads. */
function inView(p: P3): boolean {
  const me = bot.entity.position.floored();
  const [cx, cz] = [Math.floor(p.x) >> 4, Math.floor(p.z) >> 4];
  return Math.abs(cx - (me.x >> 4)) <= SEE_CHUNKS && Math.abs(cz - (me.z >> 4)) <= SEE_CHUNKS && p.y <= me.y + SEE_UP && columnAt(cx, cz) !== null;
}

// --- Taking it ----------------------------------------------------------------------

/**
 * Takes what it can get at of a spot: what it can reach from where it stands,
 * then on to the next of it, and the wanted ore behind what it took. Its
 * walks there build no higher than `climb` over where it got to it. All of
 * it ends up in `left`: gone, or not to be had.
 */
async function takeSpot(spot: Ore[], left: Set<string>, wants: (p: Vec3) => boolean, climb: number, goOn: () => boolean): Promise<void> {
  const { reachableFromHere } = await import("../actions/collectBlock");
  const { breakBlockAtResult } = await import("../actions/blockBreaking");
  const { pickupNearbyItems } = await import("../actions/pickup");
  const { couldFetchFrom } = await import("../actions/dropWay");
  // Never what it couldn't get the drop of from where it stands (worked out
  // once there, until a block goes)
  const fetchable = new Map<string, boolean>();
  const canFetch = (p: Vec3): boolean => {
    const k = `${key(p)} ${key(bot.entity.position.floored())}`;
    const known = fetchable.get(k) ?? couldFetchFrom(p);
    fetchable.set(k, known);
    return known;
  };
  const todo = new Map(spot.map((p) => [key(p), new Vec3(p.x, p.y, p.z)]));
  const may = (p: Vec3): boolean => wants(p) && mayTake(p);
  const drop = (p: Vec3): void => {
    left.add(key(p));
    todo.delete(key(p));
  };
  const nearest = (): Vec3[] => [...todo.values()].sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position));
  // Not the block it stands on
  const under = (p: Vec3): boolean => p.y < Math.floor(bot.entity.position.y) && flat(p.offset(0.5, 0, 0.5), bot.entity.position) < 0.8;
  const [first] = nearest();
  if (first && first.distanceTo(bot.entity.position) > BESIDE) {
    const there = await travelToResult(() => (goOn() ? first : null), { range: 4, tries: WAY_FAILS });
    if (wasStopped(there)) return;
    // (no way there: none of it is to be had)
    if (!there.ok && first.distanceTo(bot.entity.position) > BESIDE) {
      for (const k of todo.keys()) left.add(k);
      return;
    }
  }
  const top = Math.floor(bot.entity.position.y) + climb;
  let gotAt = Date.now();
  for (let fails = 0; goOn() && fails < SPOT_FAILS && Date.now() - gotAt < SPOT_MS; ) {
    for (const p of todo.values()) if (!may(p)) drop(p);
    const [next] = nearest();
    if (!next) break;
    const here = (): Vec3 | undefined =>
      nearest().find((p) => {
        const block = bot.blockAt(p);
        return block !== null && may(p) && !under(p) && reachableFromHere(block) && canFetch(p);
      });
    if (!here()) {
      const there = await placingOnly((p) => p.y < top, () => goTo(new pf.goals.GoalNear(next.x, next.y, next.z, 2), { timeoutMs: SPOT_WALK_MS }));
      if (wasStopped(there)) return;
      if (!here()) {
        drop(next);
        fails++;
        continue;
      }
    }
    for (let p = here(); p && goOn(); p = here()) {
      const broken = await breakBlockAtResult(p.x, p.y, p.z);
      drop(p);
      if (!broken.ok) {
        if (wasStopped(broken)) return;
        continue;
      }
      fails = 0;
      gotAt = Date.now();
      fetchable.clear();
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
        const beside = p.offset(dx, dy, dz);
        if (!left.has(key(beside)) && oreOf(bot.blockAt(beside)?.name) !== null && wants(beside)) todo.set(key(beside), beside);
      }
    }
    await pickupNearbyItems(bot, 6);
  }
  // (cut short, what's still there can be had another time)
  if (goOn()) for (const k of todo.keys()) left.add(k);
}

// --- Out in the open --------------------------------------------------------------------

// Round its home its own ways are no caves, whatever the light
const ROUND_HOME = 32;

/** Out of any cave, to the nearest place outside. */
class Outside extends pf.goals.Goal {
  override heuristic(): number {
    return 0;
  }
  override isEnd(node: P3): boolean {
    return !inACave(node);
  }
}

/**
 * Runs `fn` with its walks keeping out of dark caves, but for round its home:
 * out of the one it's in first, if it's in one.
 */
export async function outside<T>(fn: () => Promise<T>): Promise<T> {
  const home = shelter();
  const atHome = (p: P3): boolean => home !== null && flat(p, home) <= ROUND_HOME;
  keepOutside("outside", true, atHome);
  try {
    await outOfTheCave();
    return await fn();
  } finally {
    keepOutside("outside", false);
  }
}

/** In a cave away from home (a fight took it there, or a fall): out of it again, by the nearest way. */
async function outOfTheCave(): Promise<void> {
  const home = shelter();
  if (!inACaveNow() || (home !== null && flat(bot.entity.position, home) <= ROUND_HOME)) return;
  const out = await goTo(new Outside());
  if (!wasStopped(out)) console.log(`Out in a cave at ${bot.entity.position.floored()}: ${out.ok ? "outside again" : "no way out found yet"}.`);
}

// --- A search -------------------------------------------------------------------------

export type OreSearch = {
  /** What it's called in the log. */
  name: string;
  worth: Worth;
  goOn: () => boolean;
  /** It has what it came for. */
  enough: () => boolean;
  /** The next place to look round from (null: none left), and that one seen to. */
  nextStop: () => Flat | null;
  stopDone: () => void;
  /** True for a place it may go to now (how far, and still home in time). */
  mayGo: (p: Flat) => boolean;
  /** It gives up: too many of the stops had no way to them. That says nothing about the ore out there. */
  noWay: () => void;
  /** How high it climbs for ore, on blocks it takes down again. */
  climb: number;
};

/**
 * Goes round for ore: what's near first, then the best spot in view or
 * remembered, else on to the next stop. How many spots it went to. Run it in
 * overGround and outside.
 */
export async function searchForOre(s: OreSearch): Promise<number> {
  const left = new Set<string>(); // taken, or not to be had this time
  const been = new Set<string>(); // spots far off it went up to
  const look = (x: number, y: number, z: number): ReturnType<typeof bot.blockAt> => bot.blockAt(new Vec3(x, y, z));
  const open = (x: number, y: number, z: number): boolean | null => {
    const b = look(x, y, z);
    // A sunlit vein may have its only approach through a dark cave.
    return b && b.boundingBox === "empty" && !/water|lava|fire/.test(b.name) && stepAllowed(b);
  };
  // (a tree's leaves are no way to anywhere)
  const floor = (x: number, y: number, z: number): boolean | null => {
    const b = look(x, y, z);
    return b && b.boundingBox === "block" && !b.name.endsWith("_leaves");
  };
  const pickaxe = (): string[] => bot.inventory.items().filter((i) => catalog().toolKind(i.name) === "pickaxe").map((i) => i.name);
  const wants = (p: Vec3): boolean => {
    const name = bot.blockAt(p)?.name;
    const kind = oreOf(name);
    return kind !== null && s.worth(kind) > 0 && catalog().bestToolFor(name!, pickaxe()) !== null;
  };
  // (what its pickaxes can't mine isn't worth going back to yet)
  const canMine = (kind: string): boolean => catalog().bestToolFor(`${kind}_ore`, pickaxe()) !== null;
  const note = (seen: Ore[]): Promise<void> => updateMemory({ oreSeen: rememberSpots(known(), seen, inView, (o) => left.has(key(o)), gameDay(), biomeAt) });
  // Never a way mostly through the woods
  const mayGo = (p: Flat): boolean => s.mayGo(p) && !wayThroughWoods(bot.entity.position, { x: p.x, y: bot.entity.position.y, z: p.z });
  // How far off it is, with what it's up counted too
  const awayFrom = (at: P3): number => flat(at, bot.entity.position) + UP_COST * Math.max(0, at.y - bot.entity.position.y - s.climb);
  const near = (c: { at: P3 }): boolean => flat(c.at, bot.entity.position) <= 2 * IN_SIGHT;
  // Told from the land round it, wherever it looks from (each once). What
  // isn't all in view yet is told once it's there
  const ways = new Map<string, "yes" | "no">();
  const cutOff = async (o: Ore): Promise<boolean> => {
    const known = ways.get(key(o));
    if (known) return known === "no";
    const way = await wayTo(o, open, floor, s.climb, breathe);
    if (way !== "unknown") ways.set(key(o), way);
    return way === "no";
  };
  // On its way to `to`, as far as it goes before it looks round again: "on"
  // when it's not there yet, and nothing went wrong
  const onTheWay = async (to: Flat, range: number): Promise<{ walked: ActionResult; on: boolean }> => {
    const from = bot.entity.position.clone();
    const far = (): boolean => flat(from, bot.entity.position) >= LOOK_EVERY;
    const walked = await travelToResult(() => (s.goOn() && !far() ? { x: to.x, y: null, z: to.z } : null), { range, tries: WAY_FAILS });
    return { walked, on: !walked.ok && !wasStopped(walked) && s.goOn() && far() };
  };
  let spots = 0;
  for (let fails = 0; s.goOn() && !s.enough(); ) {
    await outOfTheCave();
    const seen = await oreInView();
    if (!s.goOn()) break;
    await note(seen);
    const me = bot.entity.position;
    const day = gameDay();
    const alone = known().filter((k) => leftAlone(k, day));
    type Choice = Goal & { at: P3; ores: Ore[] | null };
    const inSight: Choice[] = oreSpots(seen.filter((o) => !left.has(key(o)) && s.worth(o.kind) > 0 && wants(new Vec3(o.x, o.y, o.z))))
      .filter((ores) => !alone.some((k) => ores.some((o) => apart(o, k) <= ONE_SPOT)))
      .map((ores) => {
        const at = [...ores].sort((a, b) => flat(a, me) - flat(b, me))[0]!;
        return { at, ores, away: awayFrom(at), value: ores.reduce((n, o) => n + s.worth(o.kind), 0) * biomeBonus(biomeAt(at), ores.map((o) => o.kind)) };
      });
    // (what it saw before it kept biomes is gone back to only once it's seen again: it may be in the woods)
    const remembered: Choice[] = known()
      .filter((k) => !inView(k) && k.biome !== undefined && oreBiome(k.biome) && !leftAlone(k, day) && !been.has(key(k)))
      .map((k) => ({ at: k, ores: null, away: awayFrom(k), value: Object.entries(k.ores).reduce((n, [kind, many]) => n + (canMine(kind) ? many * s.worth(kind) : 0), 0) * biomeBonus(k.biome ?? null, Object.keys(k.ores)) }));
    let choices = [...inSight, ...remembered].filter((c) => mayGo(c.at));
    let next = bestGoal(choices);
    // What's cut off from all the land round it (up on a cliff) is passed over
    while (next?.ores && s.goOn()) {
      for (const o of next.ores) if (await cutOff(o)) left.add(key(o));
      next.ores = next.ores.filter((o) => !left.has(key(o)));
      if (next.ores.length > 0) break;
      const gone: Choice = next;
      choices = choices.filter((c) => c !== gone);
      next = bestGoal(choices);
    }
    if (next?.ores && near(next)) {
      spots++;
      const kinds = new Map<string, number>();
      for (const o of next.ores) kinds.set(o.kind, (kinds.get(o.kind) ?? 0) + 1);
      const had = carriedItems();
      console.log(`${s.name}: ${[...kinds].map(([kind, n]) => `${n} ${kind}`).join(", ")} showing at (${next.at.x}, ${next.at.y}, ${next.at.z}), ${Math.round(next.away)} blocks off.`);
      await takeSpot(next.ores, left, wants, s.climb, s.goOn);
      console.log(`${s.name}: ${gained(had)} from there.`);
      // (one that gave nothing isn't come back to)
      if (s.goOn()) for (const o of next.ores) left.add(key(o));
      continue;
    }
    if (next) {
      // Further off, seen or remembered: up to it first, then another look
      const { at: to, ores } = next;
      console.log(`${s.name}: to the ore I ${ores ? "can see" : "saw before"} at (${to.x}, ${to.y}, ${to.z}), ${Math.round(next.away)} blocks off.`);
      const { walked: there, on } = await onTheWay(to, IN_SIGHT);
      if (on) continue;
      if (wasStopped(there) || !s.goOn()) break;
      // (gone up to once: no going back and forth for it)
      const again = been.has(key(to));
      been.add(key(to));
      if (there.ok && !again) continue;
      for (const o of ores ?? []) left.add(key(o));
      if (!there.ok && !ores) await updateMemory({ oreSeen: known().map((k) => (key(k) === key(to) ? { ...k, missed: day } : k)) });
      continue;
    }
    let stop = s.nextStop();
    // (a stop out on the water, or one the way to runs mostly through the woods, is passed over)
    const woods = (p: Flat): boolean => wayThroughWoods(bot.entity.position, { x: p.x, y: bot.entity.position.y, z: p.z });
    for (let n = 0; n < STOPS && stop && (groundAt(stop.x, stop.z) === "water" || woods(stop)); n++) {
      s.stopDone();
      stop = s.nextStop();
    }
    if (!stop || !s.mayGo(stop) || woods(stop)) break;
    const to = stop;
    const { walked, on } = await onTheWay(to, 8);
    if (on) continue;
    if (wasStopped(walked) || !s.goOn()) break;
    s.stopDone();
    if (!walked.ok && ++fails >= STOP_FAILS) {
      s.noWay();
      break;
    }
  }
  if (bot.entity && !isCommandCancelled()) {
    // What's left here, as it is now
    const seen = await oreInView();
    if (!isCommandCancelled()) await note(seen);
    const { takeDownScaffolding } = await import("../actions/scaffolding");
    if (!isCommandCancelled()) await takeDownScaffolding(true);
  }
  return spots;
}

/** What ore gives, of what it carries. */
export const carriedItems = (): Map<string, number> => {
  const out = new Map<string, number>();
  for (const i of bot.inventory.items()) if (fromOre(i.name)) out.set(i.name, (out.get(i.name) ?? 0) + i.count);
  return out;
};

/** What it carries more of than it `had`, in words. */
export function gained(had: Map<string, number>): string {
  const more = [...carriedItems()].map(([name, n]): [string, number] => [name, n - (had.get(name) ?? 0)]).filter(([, n]) => n > 0);
  return more.map(([name, n]) => `${n} ${name.replace(/_/g, " ")}`).join(", ") || "nothing";
}
