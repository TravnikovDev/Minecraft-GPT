// Path: src/skills/crossings.ts
// Where a bridge helps (skills/bridge builds it). The land round its house
// is read as a map from above: the ground and the water of each column. A
// bridge lies on its way out from its house: one for each way it goes
// (north, east, south, west), running that way, where the walk from its
// house to the far bank is shortest (the way to the water, the bridge, and
// twice what it's aside of the straight way). It's MIN_SPAN long at least,
// and worth it only when it's far to walk round between its two ends, or
// can't be done: so a pond gets none, a river gets one. Where it often goes
// (it swam there, or one of its places is across it), a shorter way round
// is enough. Pure, but for reading the map (readLand).

import { bot } from "../core/body";
import { breathe, columnAt, statesOf, type Column } from "../core/chunks";
import { PIT_DEEP } from "../core/pits";

type P3 = { x: number; y: number; z: number };
type P2 = { x: number; z: number };

/**
 * A bridge: its first deck cell over the water, the way across, how many
 * cells, and the side its second walking column is on. With `rails`, there's
 * one more column on each side of those two, for what it's fenced with.
 */
export type BridgePlan = { start: P3; step: { dx: number; dz: number }; side: { dx: number; dz: number }; span: number; rails?: boolean; raised?: boolean };

/** The widest water it bridges, and the narrowest: less it wades through. */
export const MAX_SPAN = 48;
export const MIN_SPAN = 5;
// A block aside of its straight way out counts as this many along it
const ASIDE = 2;
// Its way from its house to a bridge is by land: this much longer than the straight line at most, and this many steps more
const WAY_SLACK = 1.5;
const WAY_MORE = 24;
// ... to somewhere this near its house's middle (that may be its roof)
const BY_HOUSE = 12;
/** The way round without a bridge has to be at least this long... */
export const FAR_ROUND = 50;
/** ...or this, where it often goes. */
export const OFTEN_ROUND = 24;
// A crossing this near where it often goes is for there
const NEAR_OFTEN = 12;
// Each side has to go on: at least this much land (columns) within this many steps
const LAND_STEPS = 24;
const ENOUGH_LAND = 150;
// Up or down this much from one column to the next it still gets on (it puts a block down, if need be)
const CLIMBS = 3;
// No way round from one crossing: none from those right by it, either

// --- The map ----------------------------------------------------------------------

export const UNKNOWN = 0;
export const LAND = 1;
export const WATER = 2;
export const SHUT = 3; // lava

/** The land from above, `size` by `size` columns from (x0, z0): what each is, and how high (the ground, or the water's surface). */
export type LandMap = { x0: number; z0: number; size: number; kind: Uint8Array; top: Int16Array };

const indexOf = (map: LandMap, x: number, z: number): number => (x < map.x0 || z < map.z0 || x >= map.x0 + map.size || z >= map.z0 + map.size ? -1 : (z - map.z0) * map.size + (x - map.x0));
const kindAt = (map: LandMap, x: number, z: number): number => map.kind[indexOf(map, x, z)] ?? UNKNOWN;
const topOf = (map: LandMap, x: number, z: number): number => map.top[indexOf(map, x, z)] ?? 0;

/** What's under the trees and plants: that's what is looked at. */
const COVER = /_(leaves|log|wood)$|^(bamboo|cactus|snow|lily_pad|[a-z_]*mushroom_block|mushroom_stem|mangrove_roots)$/;
const WET = /^(water|bubble_column|kelp|kelp_plant|seagrass|tall_seagrass)$/;

/** What each block state is when looked at from above: nothing (0), or as in the map. */
function statesFromAbove(): Uint8Array {
  const blocks = Object.values(bot.registry.blocksByName) as Array<{ name: string; boundingBox?: string; maxStateId?: number }>;
  const out = new Uint8Array(Math.max(...blocks.map((b) => b.maxStateId ?? 0)) + 1);
  const set = (names: string[], kind: number): void => {
    for (const s of statesOf(names)) out[s] = kind;
  };
  set(blocks.filter((b) => b.boundingBox === "block" && !COVER.test(b.name)).map((b) => b.name), LAND);
  set(blocks.filter((b) => WET.test(b.name)).map((b) => b.name), WATER);
  set(["lava"], SHUT);
  return out;
}

/**
 * Reads the land round `centre`, `radius` blocks each way, a chunk at a time;
 * null once `goOn` says stop. Water where `dry` is true (its fields') counts
 * as land. What isn't loaded stays unknown.
 */
export async function readLand(centre: P3, radius: number, goOn: () => boolean, dry: (x: number, z: number) => boolean): Promise<LandMap | null> {
  const size = 2 * radius + 1;
  const map: LandMap = { x0: Math.floor(centre.x) - radius, z0: Math.floor(centre.z) - radius, size, kind: new Uint8Array(size * size), top: new Int16Array(size * size) };
  const states = statesFromAbove();
  const minY = Number((bot.game as { minY?: number }).minY ?? 0);
  for (let cx = map.x0 >> 4; cx <= (map.x0 + size - 1) >> 4; cx++) {
    for (let cz = map.z0 >> 4; cz <= (map.z0 + size - 1) >> 4; cz++) {
      if (!goOn()) return null;
      const column = columnAt(cx, cz);
      if (!column) continue;
      const from = highest(column, states, minY);
      for (let x = 0; x < 16; x++) {
        for (let z = 0; z < 16; z++) {
          const i = indexOf(map, cx * 16 + x, cz * 16 + z);
          if (i < 0) continue;
          for (let y = from; y >= minY; y--) {
            const kind = states[column.getBlockStateId({ x, y, z })] ?? 0;
            if (kind === 0) continue;
            map.kind[i] = kind === WATER && dry(cx * 16 + x, cz * 16 + z) ? LAND : kind;
            map.top[i] = y;
            break;
          }
        }
      }
      await breathe();
    }
  }
  return map;
}

/** The top of the highest part of a chunk with anything in it that counts. */
function highest(column: Column, states: Uint8Array, minY: number): number {
  const sections = column.sections ?? [];
  for (let i = sections.length - 1; i >= 0; i--) {
    const section = sections[i];
    if (section && (!section.palette || section.palette.some((s) => states[s]))) return minY + i * 16 + 15;
  }
  return minY - 1;
}

// --- A crossing --------------------------------------------------------------------

/** The columns of a bridge, as steps to its side: the two it walks on, and those of its rails. Pure. */
export const columnsOf = (plan: BridgePlan): number[] => (plan.rails ? [0, 1, -1, 2] : [0, 1]);

/** A bridge's cell: `k` along it, `c` to its side (0 and 1: where it walks), `up` over its deck. Pure. */
export const cellOfBridge = (plan: BridgePlan, k: number, c: number, up = 0): P3 => ({
  x: plan.start.x + plan.step.dx * k + plan.side.dx * c,
  y: plan.start.y + up,
  z: plan.start.z + plan.step.dz * k + plan.side.dz * c,
});

const STEPS = [
  { dx: 1, dz: 0 },
  { dx: -1, dz: 0 },
  { dx: 0, dz: 1 },
  { dx: 0, dz: -1 },
];

/**
 * The bridge from the bank at (x, z) going `step`, or null: over MIN_SPAN to
 * MAX_SPAN cells of level water, until both its walking columns are on land
 * again. Its deck is at the lower bank's height, never under the water, the
 * other at most a block higher; what's between the banks is no higher than
 * its deck. Pure.
 */
export function crossingFrom(map: LandMap, x: number, z: number, step: { dx: number; dz: number }): BridgePlan | null {
  const side = { dx: Math.abs(step.dz), dz: Math.abs(step.dx) };
  const at = (k: number, c: number): [number, number] => [x + step.dx * k + side.dx * c, z + step.dz * k + side.dz * c];
  const row = (k: number): Array<{ kind: number; top: number }> => [0, 1].map((c) => ({ kind: kindAt(map, ...at(k, c)), top: topOf(map, ...at(k, c)) }));
  const first = row(0);
  if (first.some((b) => b.kind !== LAND) || !row(1).some((b) => b.kind === WATER)) return null;
  let surface: number | null = null;
  for (let k = 1; k <= MAX_SPAN + 1; k++) {
    const here = row(k);
    if (here.some((b) => b.kind === UNKNOWN || b.kind === SHUT)) return null;
    const wet = here.filter((b) => b.kind === WATER);
    for (const { top } of wet) {
      if (surface !== null && top !== surface) return null; // a river is level
      surface = top;
    }
    if (wet.length > 0) continue;
    const span = k - 1;
    const banks = [...first, ...here].map((b) => b.top);
    const deck = Math.min(...banks);
    if (span < MIN_SPAN || surface === null || deck < surface || Math.max(...banks) > deck + 1) return null;
    const plan: BridgePlan = { start: { x: x + step.dx, y: deck, z: z + step.dz }, step, side, span, rails: true };
    for (let j = 0; j < span; j++)
      for (const c of columnsOf(plan)) {
        const cell = cellOfBridge(plan, j, c);
        const kind = kindAt(map, cell.x, cell.z);
        if ((kind !== WATER && kind !== LAND) || topOf(map, cell.x, cell.z) > deck) return null;
      }
    return plan;
  }
  return null; // wider than MAX_SPAN
}

/** The banks a bridge goes between. Pure. */
export const banksOf = (plan: BridgePlan): [P3, P3] => [cellOfBridge(plan, -1, 0), cellOfBridge(plan, plan.span, 0)];

/** Find a level, two-wide crossing near the first deep drop on this leg.
 * Look across the cut in both directions of travel, never along a diagonal.
 * The far lip can be beyond the end of this leg. */
export async function ravineAhead(from: P3, to: P2, leg: number, top: (x: number, z: number) => number | null,
  fits: (p: BridgePlan) => boolean, stop: () => boolean): Promise<BridgePlan | null> {
  const distance = (a: P2, b: P2) => Math.hypot(a.x - b.x, a.z - b.z);
  const length = distance(from, to);
  const dx = (to.x - from.x) / length, dz = (to.z - from.z) / length;
  let high = from.y - 1;
  let drop: P2 | null = null;
  for (let i = 1; i <= Math.min(length, leg); i++) {
    const x = Math.round(from.x + i * dx), z = Math.round(from.z + i * dz);
    const y = top(x, z);
    if (y === null) return null;
    if (high - y >= PIT_DEEP) {
      drop = { x, z };
      break;
    }
    high = Math.max(high, y);
  }
  if (!drop) return null;
  let best: BridgePlan | null = null;
  let score = Infinity;
  for (const step of STEPS) {
    if (step.dx * dx + step.dz * dz < 0.4) continue;
    const side = { dx: -step.dz, dz: step.dx };
    for (let offset = -32; offset <= 32; offset++) {
      await breathe();
      if (stop()) return null;
      const x = drop.x + offset * side.dx, z = drop.z + offset * side.dz;
      const height = (k: number) => top(x + k * step.dx, z + k * step.dz);
      // The first low point can be well past the lip on a sloping bank.
      for (let i = -32; i <= 8; i++) {
        const y = height(i), next = height(i + 1);
        if (y === null || next === null || y - next < 3) continue;
        let low = next;
        for (let span = 1; span <= MAX_SPAN; span++) {
          const far = height(i + span + 1);
          if (far === null) break;
          if (far < y) {
            low = Math.min(low, far);
            continue;
          }
          if (far > y + 1 || y - low < PIT_DEEP) break;
          const start = { x: x + (i + 1) * step.dx, y, z: z + (i + 1) * step.dz };
          const plan = { start, step, side, span };
          const [a, b] = banksOf(plan);
          const cost = distance(from, a) + span + distance(b, to);
          if (cost < score && distance(from, a) <= leg + 24 && distance(b, to) < distance(a, to)
            && distance(b, to) < length - 2 && fits(plan)) {
            best = plan;
            score = cost;
          }
          break;
        }
      }
    }
  }
  return best;
}

// --- The way round -------------------------------------------------------------------

/**
 * Walks out from (from.x, from.z) over the land, `most` steps at most: the
 * steps to `to`, or to within `within` of it (Infinity when it isn't reached),
 * and how many columns there were. What isn't known is taken for land, so it
 * never makes a way longer than it is. Pure.
 */
export function walkRound(map: LandMap, from: P2, to: P2 | null, most: number, within = 0): { steps: number; columns: number } {
  const start = indexOf(map, from.x, from.z);
  const goal = to ? indexOf(map, to.x, to.z) : -1;
  if (start < 0) return { steps: Infinity, columns: 0 };
  const seen = new Uint8Array(map.size * map.size);
  seen[start] = 1;
  let edge = [start];
  let columns = 1;
  const there = (i: number): boolean => i === goal || (within > 0 && to !== null && Math.max(Math.abs((i % map.size) + map.x0 - to.x), Math.abs(Math.floor(i / map.size) + map.z0 - to.z)) <= within);
  for (let steps = 0; edge.length > 0; steps++) {
    if (edge.some(there)) return { steps, columns };
    if (steps === most) break;
    const next: number[] = [];
    for (const i of edge) {
      const x = i % map.size;
      const z = (i - x) / map.size;
      for (const { dx, dz } of STEPS) {
        if (x + dx < 0 || z + dz < 0 || x + dx >= map.size || z + dz >= map.size) continue;
        const n = (z + dz) * map.size + x + dx;
        if (seen[n] || map.kind[n] === WATER || map.kind[n] === SHUT) continue;
        if (map.kind[n] === LAND && map.kind[i] === LAND && Math.abs(map.top[n]! - map.top[i]!) > CLIMBS) continue;
        seen[n] = 1;
        next.push(n);
      }
    }
    columns += next.length;
    edge = next;
  }
  return { steps: Infinity, columns };
}

/** The water on the straight way from one place to another: the middle of the first stretch of it, or null. Pure. */
export function waterBetween(map: LandMap, from: P2, to: P2): P2 | null {
  const n = Math.ceil(Math.hypot(to.x - from.x, to.z - from.z));
  const at = (i: number): P2 => ({ x: Math.floor(from.x + ((to.x - from.x) * i) / n), z: Math.floor(from.z + ((to.z - from.z) * i) / n) });
  const wet = (i: number): boolean => kindAt(map, at(i).x, at(i).z) === WATER;
  for (let i = 0; i <= n; i++) {
    if (!wet(i)) continue;
    let end = i;
    while (end < n && wet(end + 1)) end++;
    return at(Math.floor((i + end) / 2));
  }
  return null;
}

const middle = (plan: BridgePlan): P2 => ({ x: plan.start.x + (plan.step.dx * (plan.span - 1)) / 2, z: plan.start.z + (plan.step.dz * (plan.span - 1)) / 2 });
const apart = (a: P2, b: P2): number => Math.hypot(a.x - b.x, a.z - b.z);

/**
 * True for a bridge on its way out from `house`: MIN_SPAN long at least,
 * going away from it, and no further aside of its straight way than along
 * it. Pure.
 */
export function onTheWayOut(plan: BridgePlan, house: P2): boolean {
  const [near] = banksOf(plan);
  const rel = { x: near.x - Math.floor(house.x), z: near.z - Math.floor(house.z) };
  const along = rel.x * plan.step.dx + rel.z * plan.step.dz;
  const aside = Math.abs(rel.x * plan.side.dx + rel.z * plan.side.dz);
  return plan.span >= MIN_SPAN && along >= 0 && aside <= along + 1;
}

/**
 * The next bridge worth building, all of it within `radius` of `house`: for
 * each way out from it with no bridge yet (`taken`: the ways that have one),
 * the crossing of the first water that way, running that way, with the
 * shortest walk from its house to the far bank; of those, the shortest walk
 * first. One helps when the way round between its banks is long (shorter
 * where it often goes, `often`), both banks go on, and its house's side is
 * reached by land. `may`: whether one can be built there. Null when none
 * helps, undefined once `goOn` says stop.
 */
export async function nextCrossing(
  map: LandMap,
  house: P2,
  radius: number,
  often: P2[],
  may: (plan: BridgePlan) => boolean,
  goOn: () => boolean,
  taken: Array<{ dx: number; dz: number }> = []
): Promise<BridgePlan | null | undefined> {
  const home = { x: Math.floor(house.x), z: Math.floor(house.z) };
  let best: { plan: BridgePlan; cost: number } | null = null;
  for (const step of STEPS) {
    if (taken.some((t) => t.dx === step.dx && t.dz === step.dz)) continue;
    const side = { dx: Math.abs(step.dz), dz: Math.abs(step.dx) };
    const found: Array<{ plan: BridgePlan; cost: number; aside: number }> = [];
    // Each line out that way, `o` aside of its house: the first water on it,
    // no further aside than out
    for (let o = -radius; o <= radius; o++) {
      for (let k = Math.max(1, Math.abs(o)); k <= radius; k++) {
        const x = home.x + step.dx * k + side.dx * o;
        const z = home.z + step.dz * k + side.dz * o;
        const kinds = [kindAt(map, x, z), kindAt(map, x + side.dx, z + side.dz)];
        if (kinds.includes(UNKNOWN) || kinds.includes(SHUT)) break;
        if (!kinds.includes(WATER)) continue;
        const plan = crossingFrom(map, x - step.dx, z - step.dz, step);
        if (plan && apart(banksOf(plan)[1], home) <= radius) found.push({ plan, cost: k + plan.span + ASIDE * Math.abs(o), aside: Math.abs(o) });
        break;
      }
    }
    if (!goOn()) return undefined;
    await breathe();
    found.sort((a, b) => a.cost - b.cost || a.aside - b.aside);
    for (const { plan, cost } of found) {
      if (best && cost >= best.cost) break;
      if (!goOn()) return undefined;
      await breathe();
      const [near, far] = banksOf(plan);
      const mid = middle(plan);
      const round = often.some((p) => apart(p, mid) <= NEAR_OFTEN + plan.span / 2) ? OFTEN_ROUND : FAR_ROUND;
      if (walkRound(map, near, far, plan.span + round).steps < Infinity) continue;
      if ([near, far].some((b) => walkRound(map, b, null, LAND_STEPS).columns < ENOUGH_LAND)) continue;
      if (walkRound(map, near, home, Math.ceil(apart(near, home) * WAY_SLACK) + WAY_MORE, BY_HOUSE).steps === Infinity) continue;
      if (!may(plan)) continue;
      best = { plan, cost };
      break;
    }
  }
  return best?.plan ?? null;
}
