// Path: src/skills/roads.ts
// Paved roads between the entrances of its settlement: each building's door,
// its shelter's door (the way to its mine), the opening of each field, its
// portal and the ends of its bridges. The first entrance it finds joins all
// the others one at a time, each by the cheapest way to the roads there are
// by then, so they make one network. A way is worked out on a map of the land
// from above (readLand): a block up or down costs UP_DOWN, never more than
// one at a step, never through water, lava, a building, a field or a tree,
// never by a cliff. Roads are graded (skills/roadGrade): the way and the
// road's height at each cell are worked out together, level right across,
// a block up or down at most from one cell to the next, the land cut down
// or filled up to it by 2 blocks at most (with dirt); roads from before that
// get heights for the way they run and are paved again. It's paved a
// stretch at a time, a turn a game day, as the paths people wear between
// their houses: dirt path with some coarse dirt and gravel in it, the grass
// biting into its edges here and there and now and then a cell beside it
// worn too, a wooden slab where it goes up a block, and a wooden post with
// a lantern on it every so often, never evenly (see "The look"). Its roads
// from before, of deepslate, are laid again that way (`look`). What's left
// to do is in `memory.roads`, never in where it is.

import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { isCommandCancelled } from "../core/commandContext";
import { report } from "../core/narrator";
import { isNatural, isProtected } from "../core/movements";
import { bodyReaches, breakBlock, carried, equipItem, goTo, knownBlock, useBlock, withinReach } from "../core/primitives";
import { catalog } from "../core/catalog";
import { fail, ok, type ActionResult } from "../core/result";
import { workingTime } from "../core/daylight";
import { isTheirs } from "../core/changes";
import { forbiddenAt } from "../core/forbidden";
import { byACliff } from "../core/cliffs";
import { groundTop } from "../core/pits";
import { breathe } from "../core/chunks";
import { getMemory, getPlaces, updateMemory } from "../managers/persistenceManager";
import { currentDimension } from "../actions/perception";
import { squareCells } from "./square";
import { shelter } from "./capabilities";
import { gradeAlong, MAX_FILL, planRoad, roadLanes, type Land } from "./roadGrade";
import { PEN_RING } from "./penned";

type XZ = { x: number; z: number };
type P3 = { x: number; y: number; z: number };
/** A road. `redone`: worked out with drops kept off (or done again for one), so it stays as it is. */
export type Segment = { cells: [number, number][]; width: number; done: number; posts?: number; redo?: boolean; redone?: boolean; heights?: number[]; look?: number };

// How far round its home roads go (as its bridges), and further when one of
// its entrances is (a bridge is up to 90 from its house, not its shelter)
const ROAD_RADIUS = 90;
const MOST_RADIUS = 160;
// A block up or down costs this much, along the ground (core/walkCost's)
const UP_DOWN = 3;
// A road cell already there costs this (the network grows along it)
const ON_ROAD = 0.5;
// Under leaves costs this much more (they're cleared)
const UNDER_LEAVES = 2;
// No road cell beside a drop this high (its lanes all on one level, give or take a step)
const EDGE_DROP = 2;
// An entrance is joined with a road this near it
const JOINED = 2;
// Paved at a go (centre cells)
const STRETCH = 16;
// A lamp post every this many centre cells
const POST_EVERY = 12;
// The search gives up after this many cells looked at
const MOST_LOOKED = 60_000;
// Main roads are this wide; a way to a field, a bridge or the portal less
const MAIN = 3;
const SIDE = 2;

/** The widths a road is tried at: its own, then each narrower down to one cell (a squeeze between a field and its shelter). Pure. */
export const widthsFor = (width: number): number[] => Array.from({ length: width }, (_, i) => width - i);

const MIDDLE = "deepslate_bricks";
const EDGE = "cobbled_deepslate";
const STEP_SLAB = "cobbled_deepslate_slab";
const POST = "cobbled_deepslate_wall";

// The top of the ground it paves over (anything else stays as it is)
const PAVED_OVER = /^(grass_block|dirt|coarse_dirt|podzol|rooted_dirt|mycelium|sand|red_sand|gravel|mud|moss_block|dirt_path|snow_block|clay|stone|andesite|diorite|granite|tuff|sandstone|red_sandstone|terracotta)$/;
const ROAD_BLOCKS = new Set([MIDDLE, EDGE, STEP_SLAB, "polished_deepslate", "deepslate_tiles", "dirt_path"]);
// What's cleared off a road: plants and leaves, never vines or saplings
const CLEARED = /^(short_grass|grass|tall_grass|fern|large_fern|dead_bush|dandelion|poppy|blue_orchid|allium|azure_bluet|[a-z]+_tulip|oxeye_daisy|cornflower|lily_of_the_valley|pink_petals|torchflower|sunflower|lilac|rose_bush|peony|sweet_berry_bush|snow|[a-z_]+_leaves)$/;
const TREE = /_(log|wood|stem)$|^(bamboo|cactus|[a-z_]*_sapling)$/;

const key = (p: XZ): string => `${p.x},${p.z}`;

// --- The look ---------------------------------------------------------------------
// Its roads look like the paths people wear between their houses (as the
// guides to building them say): dirt path, a little lower than the grass,
// with some coarse dirt and gravel in it; the grass bites into its edges
// here and there, and now and then a cell beside it is worn too; a wooden
// slab where it goes up a block, and a wooden post with a lantern on it
// every so often, on one side and then the other, never evenly. No stone.
// Which cell gets what is the same every time it's worked out (`roll`).

/** The look its roads are paved in now: one paved in another is laid again. */
const LOOK = 2;
const PATH = "dirt_path";
const COARSE = "coarse_dirt";
const GRAVEL = "gravel";
// What it lays where there's no ground for a path (a shovel makes one of it), and fills under one with
const SOIL = "dirt";
// Not a block: the land's own top stays there (dirt where there's none, for the grass to grow over)
const GRASS = "grass";
// In 100 of its cells this many are coarse dirt, this many gravel; of its edge cells this many left to the grass
const COARSE_IN = 10;
const GRAVEL_IN = 8;
const GRASS_EDGE_IN = 22;
// Of the cells beside it, this many in 100 worn too (where the land is level with it)
const WORN_BESIDE_IN = 7;
// Its first lamp post this many cells in (and up to 4 more), then one every 16 to 22
const POST_FIRST = 6;
const POST_APART = 16;
const POST_SPREAD = 7;
const WOODS = ["oak", "spruce", "birch", "jungle", "acacia", "dark_oak", "mangrove", "cherry"];
const WOOD_SLAB = /^(oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry)_slab$/;
const WOOD_FENCE = /^(oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry)_fence$/;
// The ground a shovel wears a path into, and the ground the grass keeps
const SHOVELLED = /^(grass_block|dirt|coarse_dirt|podzol|rooted_dirt|mycelium)$/;
const SOILS = /^(grass_block|dirt|coarse_dirt|podzol|rooted_dirt|mycelium|dirt_path)$/;

/** A number from 0 to 99 for (x, z): the same every time. Pure. */
export function roll(x: number, z: number, salt: number): number {
  let h = Math.imul(x, 73856093) ^ Math.imul(z, 19349663) ^ Math.imul(salt, 83492791);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return ((h % 100) + 100) % 100;
}

/** What goes at a road's cell (x, z) (`edge`: one at its side): dirt path, coarse dirt, gravel, or the grass. Pure. */
export function surfaceAt(x: number, z: number, edge: boolean): string {
  if (edge && roll(x, z, 1) < GRASS_EDGE_IN) return GRASS;
  const r = roll(x, z, 2);
  return r < COARSE_IN ? COARSE : r < COARSE_IN + GRAVEL_IN ? GRAVEL : PATH;
}

/** The centre cells of a road with a lamp post by them: the first a few in, then every 16 to 22, and one by its end, where it meets another road. Pure. */
export function pathPosts(cells: [number, number][]): number[] {
  const n = cells.length;
  if (n < POST_FIRST + 3) return [];
  const [x0, z0] = cells[0]!;
  const out: number[] = [];
  for (let i = POST_FIRST + (roll(x0, z0, 4) % 5); i < n - 3; i += POST_APART + (roll(x0 + 31 * i, z0 + 17 * i, 5 + i) % POST_SPREAD)) out.push(i);
  if (n >= 12 && (out.length === 0 || n - 2 - out.at(-1)! >= 8)) out.push(n - 2);
  return out;
}

/** Where the `k`th lamp post of a road stands, by its centre cell `i`: just off its side, on one side and then the other. Pure. */
export function pathPostAt(cells: [number, number][], i: number, width: number, k: number): XZ {
  const [x, z] = cells[i]!;
  const [px, pz] = cells[Math.max(0, i - 1)]!;
  const [nx, nz] = cells[Math.min(cells.length - 1, i + 1)]!;
  const sq = { x: -Math.sign(nz - pz), z: Math.sign(nx - px) };
  const side = k % 2 === 0 ? 1 : -1;
  // (a road 2 wide is its centre and the cell on its + side)
  const off = width >= 3 ? 2 * side : side === 1 ? 2 : -1;
  return { x: x + sq.x * off, z: z + sq.z * off };
}

/** The wood it has most of, for its posts and steps. */
export async function woodKind(): Promise<string> {
  const { storedNear } = await import("../actions/storage");
  let best = "oak";
  let most = -1;
  for (const w of WOODS) {
    const n = carried(`${w}_log`) + carried(`${w}_planks`) + storedNear(`${w}_log`) + storedNear(`${w}_planks`);
    if (n > most) [best, most] = [w, n];
  }
  return best;
}

/** True for its own step slab on a road (`under`: the block under it). */
const ownStep = (b: { name: string }, under: { name: string } | null): boolean =>
  b.name === STEP_SLAB || (WOOD_SLAB.test(b.name) && under !== null && (ROAD_BLOCKS.has(under.name) || SOILS.test(under.name) || under.name === GRAVEL));
const roads = (): Segment[] => getMemory().roads?.segments ?? [];
const saveRoads = (segments: Segment[]): Promise<void> => updateMemory({ roads: { ...getMemory().roads, segments } });

// --- Where they go ------------------------------------------------------------------

/** An entrance a road goes to: the cell in front of it, and whether a main road goes there. */
export type Entrance = { at: P3; name: string; main: boolean; across?: XZ; alternate?: P3 };

// The portal floor extends two blocks out on each side of the frame.
function portalSides(): P3[] {
  const portal = getMemory().endgame?.overworldPortal;
  if (!portal || currentDimension() !== "overworld") return [];
  const axis = getMemory().endgame?.["overworldAxis"];
  const sides = [3, -3].map((d) => (axis === "z" ? { x: portal.x + d, y: portal.y, z: portal.z } : { x: portal.x, y: portal.y, z: portal.z + d }));
  const home = shelter();
  if (home) sides.sort((a, b) => Math.hypot(a.x - home.x, a.z - home.z) - Math.hypot(b.x - home.x, b.z - home.z));
  return sides;
}

function approaches(e: Entrance): P3[] {
  return e.alternate ? [e.at, e.alternate] : [e.at];
}

const STEP: Record<string, XZ> = { north: { x: 0, z: -1 }, south: { x: 0, z: 1 }, east: { x: 1, z: 0 }, west: { x: -1, z: 0 } };

/**
 * Where a road to a building's doors ends, as cells of its plot (relative to
 * its corner): for each door out of it on its entrance level (the lowest of
 * them: a balcony's door up above has no road), the first cell out in front
 * of it, at least two out, that's off the plot and the margin round it, where
 * roads may go (a plot is the walls and a ring of `ring` cells round them: two
 * out from a door was always inside it, and no house had a road). A recessed
 * entrance needs a clear passage through the rest of the wall area.
 * Pure.
 */
export function doorEntrances(plot: { width: number; depth: number; cells?: ReadonlyMap<string, unknown> }, doors: Array<{ x: number; y: number; z: number; facing: string }>, ring: number): XZ[] {
  // (the walls: the plot but for its ring)
  const walls = (x: number, z: number): boolean => x >= ring && x <= plot.width - 1 - ring && z >= ring && z <= plot.depth - 1 - ring;
  const outer = doors.filter((d) => {
    const f = STEP[d.facing];
    if (!f) return false;
    // Doors face into the building. A porch can put the door several cells back.
    for (let x = d.x - f.x, z = d.z - f.z; walls(x, z); x -= f.x, z -= f.z) {
      if (!plot.cells || plot.cells.has(`${x},${d.y},${z}`) || plot.cells.has(`${x},${d.y + 1},${z}`)) return false;
    }
    return true;
  });
  if (outer.length === 0) return [];
  const level = Math.min(...outer.map((d) => d.y));
  const off = (x: number, z: number): boolean => x < -1 || x > plot.width || z < -1 || z > plot.depth;
  const out = new Map<string, XZ>();
  for (const d of outer.filter((d) => d.y === level)) {
    const f = STEP[d.facing]!;
    for (let k = 2; k <= Math.max(plot.width, plot.depth) + 1; k++) {
      const at = { x: d.x - k * f.x, z: d.z - k * f.z };
      if (!off(at.x, at.z)) continue;
      out.set(key(at), at);
      break;
    }
  }
  return [...out.values()];
}

/** Join the doorstep to the point where the road starts outside the plot.
 * Only wear exposed soil. The porch, threshold, garden and paving stay. */
export async function pathsToDoors(site: P3, house: import("../building/design").House, goOn: () => boolean): Promise<void> {
  const { cellOf } = await import("../building/design");
  const { kindOf } = await import("../building/pieces");
  const { RING } = await import("../building/kinds");
  const { within } = await import("../building/construct");
  const soil = (p: Vec3): boolean =>
    SHOVELLED.test(knownBlock(p)?.name ?? "") && !isProtected(p) && !isTheirs(p) && !forbiddenAt(p) &&
    knownBlock(p.offset(0, 1, 0))?.name === "air" && !byACliff(p.x, p.z, p.y);
  for (const [k, piece] of house.cells) {
    if (!goOn()) return;
    if (piece.part || kindOf(piece.block) !== "door" || !piece.facing) continue;
    const door = cellOf(k);
    if (door.y !== 1) continue;
    const exit = doorEntrances(house, [{ ...door, facing: piece.facing }], RING)[0];
    if (!exit) continue;
    const step = STEP[piece.facing]!;
    const distance = Math.abs(exit.x - door.x) + Math.abs(exit.z - door.z);
    for (let i = 1; i <= distance && goOn(); i++) {
      const p = new Vec3(site.x + door.x - step.x * i, site.y, site.z + door.z - step.z * i);
      if (!soil(p)) continue;
      if (!bot.inventory.items().some((item) => catalog().toolKind(item.name) === "shovel")) {
        if (!(await (await import("./gearUp")).getBest("shovel")).ok || !goOn()) return;
      }
      if ((await within(site.y, p)).ok && goOn() && soil(p)) await wearPath(p);
    }
  }
}

/** Every entrance of its settlement here (see the file's header). */
export async function entrances(): Promise<Entrance[]> {
  const dim = currentDimension();
  const out: Entrance[] = [];
  // Its buildings' doors out of them (`doorEntrances`)
  const { readDesign } = await import("../building/design");
  const { kindOf } = await import("../building/pieces");
  const { RING } = await import("../building/kinds");
  for (const h of getPlaces("house").filter((p) => p.dimension === dim)) {
    const design = h.details?.["design"];
    if (!design) continue;
    const { house } = readDesign(design as Parameters<typeof readDesign>[0], () => true);
    const doors: Array<{ x: number; y: number; z: number; facing: string }> = [];
    for (const [k, piece] of house.cells) {
      if (kindOf(piece.block) !== "door" || piece.part || !piece.facing) continue;
      const [x, y, z] = k.split(",").map(Number) as [number, number, number];
      doors.push({ x, y, z, facing: piece.facing });
    }
    const plot = { width: Number(h.details?.["width"] ?? 0), depth: Number(h.details?.["depth"] ?? 0) };
    const ways = doorEntrances(house, doors, RING).map((rel) => ({ x: h.x + rel.x, z: h.z + rel.z }));
    // No door out to the land in its drawing (an arch, a gap, a door up a floor): a road to its plot on the side that faces its shelter
    const home = shelter();
    if (ways.length === 0 && home) {
      const ax = home.x - (h.x + plot.width / 2);
      const az = home.z - (h.z + plot.depth / 2);
      ways.push(Math.abs(ax) >= Math.abs(az) ? { x: ax > 0 ? h.x + plot.width + 1 : h.x - 2, z: h.z + Math.floor(plot.depth / 2) } : { x: h.x + Math.floor(plot.width / 2), z: az > 0 ? h.z + plot.depth + 1 : h.z - 2 });
    }
    for (const at of ways) out.push({ at: { x: at.x, y: h.y + 1, z: at.z }, name: `the door of "${h.name ?? "my house"}"`, main: true });
  }
  // Its shelter's door (the way down its mine)
  const { shelterEntrance } = await import("../actions/building");
  const door = shelterEntrance();
  if (door) {
    // (two out from its door; one out when a field's ring took that: the road began inside it and found no way)
    const kept = keptOff();
    const out2 = { x: door.x + 2 * door.away.x, z: door.z + 2 * door.away.z };
    const at = kept.has(key(out2)) ? { x: door.x + door.away.x, z: door.z + door.away.z } : out2;
    out.push({ at: { x: at.x, y: door.y, z: at.z }, name: "my shelter's door", main: true });
  }
  // Its village's square, at its side nearest its shelter's door
  const { squareEntrance } = await import("./square");
  const square = squareEntrance(door);
  if (square) out.push({ at: square, name: "my square", main: true });
  // Its fields' openings
  const home = shelter();
  if (home) {
    const { fenceRing } = await import("./farm");
    for (const f of getPlaces("farm").filter((p) => p.dimension === dim)) {
      const reserve = Number(f.details?.["reserve"] ?? f.details?.["half"] ?? 4);
      const { gate } = fenceRing({ x: f.x, y: f.y, z: f.z }, reserve, home);
      const out1 = { x: Math.sign(gate.x - f.x), z: Math.sign(gate.z - f.z) };
      out.push({ at: { x: gate.x + 2 * out1.x, y: f.y + 1, z: gate.z + 2 * out1.z }, name: "the opening of my field", main: false });
    }
  }
  // Its bridges' ends, a step off them on the land
  for (const b of getPlaces("bridge").filter((p) => p.dimension === dim)) {
    const plan = b.details?.["plan"] as { start: P3; step: { dx: number; dz: number }; span: number } | undefined;
    if (!plan) continue;
    const landing = (i: number): P3 => ({ x: plan.start.x + i * plan.step.dx, y: plan.start.y, z: plan.start.z + i * plan.step.dz });
    const first = landing(-1);
    const last = landing(plan.span);
    let whole = !b.details?.["torn"] && !b.details?.["downTries"];
    for (let i = 0; whole && i < plan.span; i++) {
      const deck = knownBlock(landing(i));
      if (deck && deck.boundingBox !== "block") whole = false;
    }
    out.push({ at: first, name: "a bridge's end", main: false, across: whole ? last : undefined });
    out.push({ at: last, name: "a bridge's end", main: false, across: whole ? first : undefined });
  }
  const [near, far] = portalSides();
  if (near) out.push({ at: near, alternate: far, name: "my portal", main: false });
  return out;
}

/** True when a road there is near enough to an entrance. Pure. */
export function joined(at: XZ, cells: Set<string>): boolean {
  for (let dx = -JOINED; dx <= JOINED; dx++) for (let dz = -JOINED; dz <= JOINED; dz++) if (cells.has(key({ x: at.x + dx, z: at.z + dz }))) return true;
  return false;
}

// --- The way --------------------------------------------------------------------------

/** The land as the way is worked out over it: its height, and what a cell costs (Infinity: never). */
export type Ground = { top: (x: number, z: number) => number | null; cost: (x: number, z: number) => number };

/**
 * The cheapest way over `ground` from `from` to any cell `to` says is the
 * end: 4 ways round each cell, a block up or down at most at a step, up or
 * down costing UP_DOWN more. Its centre cells, from `from` on; null with no
 * way. Pure.
 */
export function wayOver(ground: Ground, from: XZ, to: (p: XZ) => boolean, aim: XZ): XZ[] | null {
  const start = ground.top(from.x, from.z);
  if (start === null) return null;
  const dist = new Map<string, number>([[key(from), 0]]);
  const back = new Map<string, string>();
  const h = (p: XZ): number => Math.abs(p.x - aim.x) + Math.abs(p.z - aim.z);
  // A small binary heap of [f, x, z]
  const heap: Array<[number, number, number]> = [[h(from), from.x, from.z]];
  const push = (e: [number, number, number]): void => {
    heap.push(e);
    for (let i = heap.length - 1; i > 0; ) {
      const j = (i - 1) >> 1;
      if (heap[j]![0] <= heap[i]![0]) break;
      [heap[i], heap[j]] = [heap[j]!, heap[i]!];
      i = j;
    }
  };
  const pop = (): [number, number, number] => {
    const top = heap[0]!;
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      for (let i = 0; ; ) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && heap[l]![0] < heap[m]![0]) m = l;
        if (r < heap.length && heap[r]![0] < heap[m]![0]) m = r;
        if (m === i) break;
        [heap[i], heap[m]] = [heap[m]!, heap[i]!];
        i = m;
      }
    }
    return top;
  };
  let looked = 0;
  while (heap.length > 0 && looked++ < MOST_LOOKED) {
    const [, x, z] = pop();
    const here = { x, z };
    const g = dist.get(key(here))!;
    if (to(here)) {
      const path: XZ[] = [here];
      for (let k = key(here); back.has(k); ) {
        k = back.get(k)!;
        const [px, pz] = k.split(",").map(Number) as [number, number];
        path.push({ x: px, z: pz });
      }
      return path.reverse();
    }
    const y = ground.top(x, z)!;
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const n = { x: x + dx, z: z + dz };
      const ny = ground.top(n.x, n.z);
      if (ny === null || Math.abs(ny - y) > 1) continue;
      const c = ground.cost(n.x, n.z);
      if (!Number.isFinite(c)) continue;
      const ng = g + c + UP_DOWN * Math.abs(ny - y);
      if (ng >= (dist.get(key(n)) ?? Infinity)) continue;
      dist.set(key(n), ng);
      back.set(key(n), key(here));
      push([ng + h(n), n.x, n.z]);
    }
  }
  return null;
}

/** Cells no road goes over: its buildings (one round them too), its fields and their fences. */
function keptOff(): Set<string> {
  const out = new Set<string>();
  const dim = currentDimension();
  for (const h of getPlaces("house").filter((p) => p.dimension === dim)) {
    const w = Number(h.details?.["width"] ?? 0);
    const d = Number(h.details?.["depth"] ?? 0);
    for (let x = h.x - 1; x <= h.x + w; x++) for (let z = h.z - 1; z <= h.z + d; z++) out.add(key({ x, z }));
  }
  for (const f of getPlaces("farm").filter((p) => p.dimension === dim)) {
    const r = Number(f.details?.["reserve"] ?? f.details?.["half"] ?? 4) + 1;
    for (let x = f.x - r; x <= f.x + r; x++) for (let z = f.z - r; z <= f.z + r; z++) out.add(key({ x, z }));
  }
  for (const pen of getPlaces("pen").filter((p) => p.dimension === dim)) {
    for (let dx = -PEN_RING; dx <= PEN_RING; dx++) for (let dz = -PEN_RING; dz <= PEN_RING; dz++) out.add(key({ x: pen.x + dx, z: pen.z + dz }));
  }
  return out;
}

/** The land round its home as the way is worked out over it, from the map from above and what stands on it. */
async function groundRound(centre: P3, goOn: () => boolean, besides: Segment[] = roads(), radius = ROAD_RADIUS): Promise<(Ground & { byADrop: (x: number, z: number) => boolean; graded: Land }) | null> {
  const { readLand, LAND } = await import("./crossings");
  const map = await readLand(centre, radius, goOn, () => false);
  if (!map) return null;
  const idx = (x: number, z: number): number => (x < map.x0 || z < map.z0 || x >= map.x0 + map.size || z >= map.z0 + map.size ? -1 : (z - map.z0) * map.size + (x - map.x0));
  const off = keptOff();
  const { isOwnScaffold } = await import("../core/scaffold");
  // The ground under its own scaffolding (left standing, the way went round
  // it as if it were a bump in the land, and a road by it looked to run
  // beside a drop)
  // Its own lamp posts aren't the ground either: a lamp's arm over the road
  // made the road under it look like it ran beside a drop, and the road
  // was done again, and again with each new post
  const topOf = (i: number, x: number, z: number): number => {
    let y = map.top[i]!;
    for (let k = 0; k < 8; k++) {
      const at = new Vec3(x, y, z);
      const b = knownBlock(at);
      const under = knownBlock(at.offset(0, -1, 0));
      if (!isOwnScaffold(at) && !(b && (lampPart(b, under, knownBlock(at.offset(0, 1, 0))) || ownStep(b, under)))) break;
      y--;
    }
    return y;
  };
  // (the roads it joins are cheap to go along; one being done again isn't one of them)
  const onRoad = new Set(besides.flatMap((s) => s.cells.map(([x, z]) => `${x},${z}`)));
  const byADrop = (x: number, z: number): boolean => {
    const i = idx(x, z);
    if (i < 0 || map.kind[i] !== LAND) return false;
    const y = topOf(i, x, z);
    const sides = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
    return sides.some(([dx, dz]) => {
      const nx = x + dx;
      const nz = z + dz;
      const n = idx(nx, nz);
      if (n < 0 || map.kind[n] !== LAND) return false;
      const ny = topOf(n, nx, nz);
      if (Math.abs(ny - y) < EDGE_DROP) return false;
      // A terrace (the land goes on at that level, on two sides of it at
      // least), not a small pit or a lone post: a pit two blocks long by
      // the road shut a short way out
      return (
        sides.filter(([ex, ez]) => {
          if (ex === -dx && ez === -dz) return false;
          const m = idx(nx + ex, nz + ez);
          return m >= 0 && map.kind[m] === LAND && Math.abs(topOf(m, nx + ex, nz + ez) - ny) <= 1;
        }).length >= 2
      );
    });
  };
  const top = (x: number, z: number): number | null => {
    const i = idx(x, z);
    return i < 0 || map.kind[i] !== LAND ? null : topOf(i, x, z);
  };
  // What a cell costs a road; `drops`: never along the edge of a drop (a road
  // that follows the land; a graded one levels it, within its cut and fill)
  const costOf = (drops: boolean) => (x: number, z: number): number => {
    if (off.has(`${x},${z}`)) return Infinity;
    if (onRoad.has(`${x},${z}`)) return ON_ROAD;
    const y = topOf(idx(x, z), x, z);
    // A tree's trunk, a cactus, a sapling: round it
    const over = [1, 2].map((dy) => knownBlock(new Vec3(x, y + dy, z))?.name ?? "");
    if (over.some((n) => TREE.test(n))) return Infinity;
    if (byACliff(x, z, y)) return Infinity;
    // Never along the edge of a drop of 2 or more: its centre kept to a
    // block up or down, but the lane beside it went down the drop, and
    // where the levels met was a twisting stair one block wide
    if (drops && byADrop(x, z)) return Infinity;
    // Only over the land and its own roads: never over what's built (a road
    // ran over a pier's bamboo floor, and those cells stayed unpaved)
    const top = knownBlock(new Vec3(x, y, z))?.name;
    if (!drops && top && !isNatural(top) && !ROAD_BLOCKS.has(top) && !CLEARED.test(top)) return Infinity;
    // Nor over what it keeps (a bridge of sandstone looked like land, and the
    // way ran along it, where nothing could be paved)
    if (!drops && (isProtected(new Vec3(x, y, z)) || isProtected(new Vec3(x, y + 1, z)))) return Infinity;
    return 1 + (over.some((n) => /_leaves$/.test(n)) ? UNDER_LEAVES : 0);
  };
  // Why a cell is out of the question for a graded road (what the diagnosis says)
  const whyOf = (x: number, z: number): string => {
    const i = idx(x, z);
    if (i < 0 || map.kind[i] !== LAND) return "no land (water, or not seen)";
    if (off.has(`${x},${z}`)) return "kept (a building or a field)";
    const y = topOf(i, x, z);
    const over = [1, 2].map((dy) => knownBlock(new Vec3(x, y + dy, z))?.name ?? "");
    if (over.some((n) => TREE.test(n))) return `a tree or cactus over it (${over.join(", ")})`;
    if (byACliff(x, z, y)) return "by a cliff";
    const top = knownBlock(new Vec3(x, y, z))?.name;
    if (top && !isNatural(top) && !ROAD_BLOCKS.has(top) && !CLEARED.test(top)) return `built on (${top})`;
    if (isProtected(new Vec3(x, y, z)) || isProtected(new Vec3(x, y + 1, z))) return "protected (something of its own)";
    return `free at height ${y}`;
  };
  return { byADrop, top, cost: costOf(true), graded: { top, cost: costOf(false), why: whyOf } };
}

/**
 * The next way to work out: the first entrance (a main one, its home's
 * first) starts the network; then the entrance nearest to it joins it. Null
 * when they're all joined. A way it found none to is left for a game day.
 */
async function planNext(goOn: () => boolean): Promise<Segment | null> {
  const all = await entrances();
  const roadCells = new Set(roads().flatMap((s) => s.cells.map(([x, z]) => `${x},${z}`)));
  // The square gives incoming roads a way into the network.
  const { squareCells } = await import("./square");
  const cells = new Set([...roadCells, ...squareCells().map(([x, z]) => `${x},${z}`)]);
  // A bridge carries the road to the other bank. Only the landings are paving targets.
  for (const net of [roadCells, cells]) {
    let before: number;
    do {
      before = net.size;
      for (const end of all) if (end.across && joined(end.across, net)) net.add(key(end.at));
    } while (net.size > before);
  }
  // (the square's own entrance joins it to the roads there are, not to itself)
  const netOf = (e: Entrance): Set<string> => (e.name === "my square" ? roadCells : cells);
  const tried = getMemory().roads?.noWay ?? {};
  const { gameDay } = await import("../planner/diary");
  const open = all.filter((e) => !(e.name === "my square" && roadCells.size === 0) && !approaches(e).some((p) => joined(p, netOf(e))) && tried[key(e.at)] !== gameDay());
  if (open.length === 0) {
    // (all joined: what's left counts nothing more today; a building near no
    // road by its middle but with its door on one sent it here day after day)
    await updateMemory({ roads: { ...getMemory().roads, segments: roads(), joinedDay: gameDay() } });
    return null;
  }
  const home = shelter();
  if (!home) return null;
  const reach = Math.max(ROAD_RADIUS, ...open.flatMap(approaches).map((p) => Math.max(Math.abs(p.x - home.x), Math.abs(p.z - home.z)) + 16));
  const ground = await groundRound({ x: home.x, y: home.y, z: home.z }, goOn, roads(), Math.min(MOST_RADIUS, reach));
  if (!ground || !goOn()) return null;
  // The search assumes it can stand on its first cell. Check the step
  // onto the portal floor and the land's protections before starting there.
  const starts = (e: Entrance): P3[] => approaches(e).filter((p) => {
    if (!e.alternate) return true;
    const y = ground.graded.top(p.x, p.z);
    return y !== null && Math.abs(y - (p.y - 2)) <= 1 && Number.isFinite(ground.graded.cost(p.x, p.z));
  });
  const byNetwork = (e: Entrance): number => (cells.size === 0 ? 0 : Math.min(...[...cells].map((k) => {
    const [x, z] = k.split(",").map(Number) as [number, number];
    return Math.abs(x - e.at.x) + Math.abs(z - e.at.z);
  })));
  // The first: from a main entrance to the nearest other one; then the nearest to the roads
  if (cells.size === 0) {
    const first = open.find((e) => e.main) ?? open[0]!;
    const rest = open.filter((e) => e !== first).sort((a, b) => Math.abs(a.at.x - first.at.x) + Math.abs(a.at.z - first.at.z) - (Math.abs(b.at.x - first.at.x) + Math.abs(b.at.z - first.at.z)));
    const to = rest[0];
    if (!to) return null;
    const [start, end] = to.alternate ? [to, first] : [first, to];
    let why = "no safe step onto the portal floor";
    // (its full width, else narrower: between a field and its shelter's stairs there was one cell)
    for (const at of starts(start)) for (const width of widthsFor(first.main && to.main ? MAIN : SIDE)) {
      if (!goOn()) return null;
      const road = await planRoad(ground.graded, at, (p) => Math.abs(p.x - end.at.x) <= 1 && Math.abs(p.z - end.at.z) <= 1, end.at, width, breathe, (w) => (why = w));
      if (road) return { cells: road.cells.map((p) => [p.x, p.z]), width, done: 0, redone: true, heights: road.heights, look: LOOK };
    }
    if (!goOn()) return null;
    return noWay(to, tried, gameDay(), `between ${first.name} and ${to.name}: ${why}`);
  }
  // The nearest to the roads first; one with no way is left for the day and the next tried
  for (const next of [...open].sort((a, b) => byNetwork(a) - byNetwork(b))) {
    if (!goOn()) return null;
    const net = netOf(next);
    let why = "no safe step onto the portal floor";
    for (const at of starts(next)) {
      const nearest = [...net].map((k) => k.split(",").map(Number) as [number, number]).sort((a, b) => Math.abs(a[0] - at.x) + Math.abs(a[1] - at.z) - (Math.abs(b[0] - at.x) + Math.abs(b[1] - at.z)))[0]!;
      for (const width of widthsFor(next.main ? MAIN : SIDE)) {
        if (!goOn()) return null;
        const road = await planRoad(ground.graded, at, (p) => net.has(key(p)), { x: nearest[0], z: nearest[1] }, width, breathe, (w) => (why = w));
        if (road) return { cells: road.cells.map((p) => [p.x, p.z]), width, done: 0, redone: true, heights: road.heights, look: LOOK };
      }
    }
    if (!goOn()) return null;
    await noWay(next, getMemory().roads?.noWay ?? tried, gameDay(), why);
    await breathe();
  }
  return null;
}

async function noWay(e: Entrance, tried: Record<string, number>, day: number, why = ""): Promise<null> {
  console.log(`Roads: no way for a road to ${e.name} at ${e.at.x}, ${e.at.z}; another day.${why ? ` (${why})` : ""}`);
  await updateMemory({ roads: { ...getMemory().roads, segments: roads(), noWay: { ...tried, [key(e.at)]: day } } });
  return null;
}

// Its first and last cells this many aren't looked at (a door's step, where it joins another road)
const ENDS = 2;

/** Marks the first of its roads (not the first of the network) that runs beside a drop, to be done again. */
async function markByADrop(goOn: () => boolean): Promise<void> {
  const all = roads();
  if (all.length < 2) return;
  const home = shelter();
  const ground = home ? await groundRound({ x: home.x, y: home.y, z: home.z }, goOn) : null;
  if (!ground) return;
  // (only a road from before drops were kept off: one worked out since, or
  // done again already, stays, never the same road over and over)
  const i = all.findIndex((s, k) => k > 0 && !s.redone && !s.heights && s.cells.slice(ENDS, Math.min(s.done, s.cells.length - ENDS)).some(([x, z]) => ground.byADrop(x, z)));
  if (i < 0) return;
  const at = all[i]!.cells.slice(ENDS, Math.min(all[i]!.done, all[i]!.cells.length - ENDS)).find(([x, z]) => ground.byADrop(x, z))!;
  console.log(`Roads: the road from ${all[i]!.cells[0]!.join(", ")} runs beside a drop (at ${at.join(", ")}, its ground at ${ground.top(at[0], at[1])}); doing it again.`);
  all[i] = { ...all[i]!, redo: true };
  await saveRoads(all);
}

/**
 * A road done again (it ran where roads don't go now: along the edge of a
 * drop): its way worked out again from the same entrance, its first cell,
 * to the rest of the network; what of the old lanes and lamp posts isn't on
 * the new way is to be taken up. Left as it was with no new way.
 */
async function redo(i: number, goOn: () => boolean): Promise<void> {
  const all = roads();
  const old = all[i]!;
  const others = all.filter((_, k) => k !== i);
  const cells = new Set(others.flatMap((s) => s.cells.map(([x, z]) => `${x},${z}`)));
  const home = shelter();
  const ground = home ? await groundRound({ x: home.x, y: home.y, z: home.z }, goOn, others) : null;
  if (!ground || !goOn() || cells.size === 0) return;
  const [fx, fz] = old.cells[0]!;
  const nearest = [...cells].map((k) => k.split(",").map(Number) as [number, number]).sort((a, b) => Math.abs(a[0] - fx) + Math.abs(a[1] - fz) - (Math.abs(b[0] - fx) + Math.abs(b[1] - fz)))[0]!;
  const path = wayOver(ground, { x: fx, z: fz }, (p) => cells.has(key(p)), { x: nearest[0], z: nearest[1] });
  if (!path) {
    console.log(`Roads: no new way for the road from ${fx}, ${fz}; it stays as it is.`);
    all[i] = { ...old, redo: undefined };
    return saveRoads(all);
  }
  const seg: Segment = { cells: path.map((p) => [p.x, p.z]), width: old.width, done: 0, redone: true };
  // (what's on the new way, or on another of its roads, stays)
  const keep = new Set([seg, ...others].flatMap((s) => laneCells(s.cells, s.width)).map(key));
  const takeUp = laneCells(old.cells, old.width, old.done).filter((c) => !keep.has(key(c))).map((c): [number, number] => [c.x, c.z]);
  const posts: [number, number][] = [];
  if (old.look === LOOK) {
    // (its wooden lamp posts)
    for (const [j, k] of pathPosts(old.cells).entries()) {
      if (k >= old.done) break;
      const p = pathPostAt(old.cells, k, old.width, j);
      posts.push([p.x, p.z]);
    }
  } else {
    for (let k = 0; k < old.done; k++) {
      const lamp = postAt(old.cells, k, old.width);
      if (lamp) posts.push([lamp.post.x, lamp.post.z], [lamp.edge.x, lamp.edge.z]);
    }
  }
  const r = getMemory().roads;
  await updateMemory({ roads: { ...r, segments: [...others, seg], takeUp: [...(r?.takeUp ?? []), ...takeUp], oldPosts: [...(r?.oldPosts ?? []), ...posts] } });
  report(`I'm doing my road from ${fx}, ${fz} again, away from the edge of the drop: ${seg.cells.length} blocks the new way, ${takeUp.length} of the old to take up.`);
}

/**
 * The old paving it's taking up, a stretch at a time: its road blocks out,
 * the ground they took the place of put back (what the ground round there
 * is), its step slabs and its lamp posts down. How many it took up.
 */
async function takeUpStretch(goOn: () => boolean): Promise<number> {
  const r = getMemory().roads;
  const cells = [...(r?.takeUp ?? [])];
  const posts = [...(r?.oldPosts ?? [])];
  const { groundRound: groundOf, fillersFor, topAt } = await import("../building/land");
  const { placeBlockResult } = await import("../actions/blockPlacing");
  const { fromMyChests } = await import("./tripGear");
  const { acquire } = await import("./acquire");
  const { liveWorld } = await import("./world");
  let taken = 0;
  // (the ground round a cell, its road and the rest of the old one not counted)
  const old = new Set([...cells, ...posts].map(([x, z]) => `${x},${z}`));
  const natural = (x: number, z: number, y: number, up?: number, down?: number) => {
    const t = topAt(x, z, y, up, down);
    return t && !ROAD_BLOCKS.has(t.name) && !old.has(`${x},${z}`) ? t : null;
  };
  // Lamp posts first: a post, its arm and what hangs from it
  while (posts.length > 0 && goOn()) {
    const [x, z] = posts[0]!;
    const y = groundTop(x, z);
    if (y !== null) {
      if (bot.entity.position.distanceTo(new Vec3(x, y, z)) > 4) await goTo(new pf.goals.GoalNear(x, y + 1, z, 2));
      await clearLamp(x, z);
    }
    posts.shift();
    await updateMemory({ roads: { ...getMemory().roads, segments: roads(), oldPosts: [...posts] } });
  }
  while (cells.length > 0 && taken < STRETCH * 2 && goOn()) {
    const [x, z] = cells[0]!;
    const top = groundTop(x, z);
    if (top !== null && bot.entity.position.distanceTo(new Vec3(x, top, z)) > 4) {
      const there = await goTo(new pf.goals.GoalNear(x, top + 1, z, 2));
      if (!there.ok && bot.entity.position.distanceTo(new Vec3(x, top, z)) > 5) break;
    }
    let y = await clearLamp(x, z);
    // (a step slab on it, taken for the top: off, and the road block under it)
    if (y !== null && knownBlock(new Vec3(x, y, z))?.name === STEP_SLAB) {
      await breakBlock(new Vec3(x, y, z));
      y--;
    }
    if (y !== null) {
      const at = new Vec3(x, y, z);
      const slab = knownBlock(at.offset(0, 1, 0));
      if (slab?.name === STEP_SLAB) await breakBlock(slab.position);
      const here = knownBlock(at);
      if (here && ROAD_BLOCKS.has(here.name)) {
        const fill = fillersFor(groundOf({ x, y, z }, natural));
        let block = fill.find((f) => carried(f) > 0);
        if (!block) {
          for (const f of fill) if (carried(f) === 0) await fromMyChests(f, Math.min(64, cells.length));
          block = fill.find((f) => carried(f) > 0);
        }
        if (!block && fill[0] && /^(dirt|sand|red_sand|gravel)$/.test(fill[0])) {
          await acquire(fill[0], Math.min(64, cells.length), liveWorld);
          block = carried(fill[0]) > 0 ? fill[0] : undefined;
        }
        if (!block) break; // nothing to put back: another day
        if ((await breakBlock(at)).ok) await placeBlockResult(block, x, y, z);
      }
    }
    cells.shift();
    taken++;
    await updateMemory({ roads: { ...getMemory().roads, segments: roads(), takeUp: [...cells] } });
  }
  if (cells.length === 0 && posts.length === 0 && taken > 0) report("I've taken up the old way of my road.");
  return taken;
}

// --- Paving ---------------------------------------------------------------------------

/** The cells across a road at centre cell `i` (its middle first), as (x, z). Pure. */
export function across(cells: [number, number][], i: number, width: number): XZ[] {
  const [x, z] = cells[i]!;
  const [nx, nz] = cells[Math.min(i + 1, cells.length - 1)] ?? cells[i]!;
  const [px, pz] = cells[Math.max(i - 1, 0)]!;
  const dx = Math.sign(nx - px);
  const dz = Math.sign(nz - pz);
  // Across: square to the way along
  const side = { x: -dz, z: dx };
  const offs = width >= 3 ? [0, -1, 1] : width === 2 ? [0, 1] : [0];
  return offs.map((o) => ({ x: x + side.x * o, z: z + side.z * o }));
}

// A building, field or bridge this far from all its roads has none to it yet
const UNJOINED = 12;
const HOUSE_JOINED = 8;

/** How many centre cells are still to pave, on all its roads; with a place it has no road to yet (and a way tried for it not today), one more. */
export function roadsLeft(): number | null {
  if (!shelter()) return null;
  const r = getMemory().roads;
  // (a road from before they were graded is all to do again: levelled and paved anew)
  const left = roads().reduce((n, s) => n + (s.heights ? Math.max(0, s.cells.length - s.done) : s.cells.length) + (s.redo ? 1 : 0), 0) + (r?.takeUp?.length ?? 0) + (r?.oldPosts?.length ?? 0);
  const cells = roads().flatMap((s) => s.cells);
  const dim = currentDimension();
  const places = getPlaces().filter((p) => p.dimension === dim && (p.kind === "house" || p.kind === "farm" || p.kind === "bridge"));
  // (a house's place is its corner: its road ends in front of its door, a width and a ring or so off at most;
  // twelve more on top of that called a house 21 blocks from the nearest road joined, and its road was never made)
  const far = places.some((p) => !cells.some(([x, z]) => Math.abs(x - p.x) + Math.abs(z - p.z) <= (p.kind === "house" ? HOUSE_JOINED : UNJOINED) + Number(p.details?.["width"] ?? 0)));
  // (an entrance found with no way today waits for tomorrow; one from days ago doesn't)
  const today = getMemory().dayCount?.day;
  const triedToday = (getMemory().roads?.joinedDay === today || Object.values(getMemory().roads?.noWay ?? {}).some((d) => d === today)) && left === 0 && cells.length > 0;
  // Its square with no road to it yet
  const square = squareCells();
  const unjoined = square.length > 0 && cells.length > 0 && !cells.some(([x, z]) => Math.abs(x - square[0]![0]) + Math.abs(z - square[0]![1]) <= UNJOINED + 12);
  if (triedToday) return left;
  const sides = portalSides();
  const portalDue = sides.length > 0 && ![...cells, ...square].some(([x, z]) =>
    sides.some((p) => Math.abs(x - p.x) <= JOINED && Math.abs(z - p.z) <= JOINED));
  return left + (far || unjoined || portalDue ? 1 : 0);
}

/** What it takes for `n` centre cells of a road `width` wide, carried before it goes. */
async function stockUp(n: number, width: number): Promise<boolean> {
  const { fromMyChests } = await import("./tripGear");
  const { craftNow } = await import("../actions/craftPlanner");
  const middles = n;
  const edges = n * (width - 1) + n; // (and its slabs and posts)
  if (carried(EDGE) < edges + middles) await fromMyChests(EDGE, edges + middles - carried(EDGE));
  if (carried(MIDDLE) < middles) await craftNow(MIDDLE, middles - carried(MIDDLE));
  return carried(EDGE) + carried(MIDDLE) > 0;
}

/**
 * True for a block of one of its lamp posts at `b` (`under`, `over`: the
 * blocks under and over it): a post (of stone, or a wooden fence with a
 * lantern or another fence on it), its cap, a torch or lantern, an arm
 * over the road.
 */
const lampPart = (b: { name: string; boundingBox: string }, under: { name: string; boundingBox: string } | null, over: { name: string } | null = null): boolean =>
  b.name === POST ||
  b.name === "lantern" ||
  b.name === "torch" ||
  (WOOD_FENCE.test(b.name) && over !== null && (over.name === "lantern" || WOOD_FENCE.test(over.name))) ||
  (b.name === EDGE && (!under || under.boundingBox === "empty" || under.name === POST || under.name === "lantern"));

/**
 * Its own lamp post's blocks over (x, z) taken out (a post counts as the
 * top of the ground, so taking up or paving under one stopped at its top);
 * the top of the ground under them after, or null where that isn't known.
 */
async function clearLamp(x: number, z: number): Promise<number | null> {
  let y = groundTop(x, z);
  if (y === null) return null;
  for (let k = 0; k < 8; k++) {
    const b = knownBlock(new Vec3(x, y, z));
    if (!b) return null;
    const under = knownBlock(new Vec3(x, y - 1, z));
    if (b.boundingBox !== "empty" && !lampPart(b, under, knownBlock(new Vec3(x, y + 1, z)))) return y;
    if (b.boundingBox !== "empty") await breakBlock(b.position);
    y--;
  }
  return y;
}

/** Puts `block` where the top of the ground is at (x, z): the ground there out first. True once it's there. */
async function paveCell(x: number, z: number, block: string): Promise<boolean> {
  const y = await clearLamp(x, z);
  if (y === null) return false;
  const at = new Vec3(x, y, z);
  const now = knownBlock(at);
  if (!now || ROAD_BLOCKS.has(now.name)) return true;
  if (!PAVED_OVER.test(now.name) || isProtected(at)) return false;
  // What grows on it off first (never vines or saplings)
  for (const dy of [1, 2]) {
    const up = knownBlock(at.offset(0, dy, 0));
    if (up && CLEARED.test(up.name)) await breakBlock(up.position);
  }
  if (carried(block) === 0) return false;
  if (!(await breakBlock(at)).ok) return false;
  const { placeBlockResult } = await import("../actions/blockPlacing");
  return (await placeBlockResult(block, x, y, z)).ok;
}

// Over a graded road this much is kept open (its own height, and two over it to walk)
const CLEAR_OVER = 2;
// What's cut away for a graded road: the land and what grows on it, and its own old paving
const CUT = (name: string): boolean => ((isNatural(name) && !/^(vine|glow_lichen)$/.test(name)) || CLEARED.test(name) || ROAD_BLOCKS.has(name) || name === STEP_SLAB) && !/^(budding_amethyst|infested_)/.test(name);

/**
 * A graded road's cell (x, z) at height `h`: what's over it cut away (the
 * land, plants, its old paving), what's under it down to the land filled
 * with cobbled deepslate (a stone shoulder where it's built up), and `block`
 * at `h`. Nothing anyone built and nothing protected is ever cut: there it
 * stops. True once `block` (or a road block) is there.
 */
export async function paveGraded(x: number, z: number, h: number, block: string): Promise<boolean> {
  return (await tryPaving(x, z, h, block)) === null;
}

const NO_FILL = "nothing to fill under it with";
const NO_DIRT = "no dirt left";

async function tryPaving(x: number, z: number, h: number, block: string): Promise<string | null> {
  const why = await paveGradedWhy(x, z, h, block);
  if (why !== null) skipped.push(`${x},${z} (${why})`);
  return why;
}

// The cells of a stretch it couldn't pave, and why (logged once a stretch)
let skipped: string[] = [];

/** The cells paveGraded couldn't pave since the last call, and why (for what paves outside a road's stretch). */
export const paveSkips = (): string[] => skipped.splice(0);

/** The paving can be in reach while the ground under the first layer of fill is too far down. */
async function besideFill(base: Vec3, surface: Vec3): Promise<boolean> {
  const column = Array.from({ length: surface.y - base.y }, (_, i) => base.offset(0, i + 1, 0));
  const ready = () => withinReach(base) && withinReach(surface) && !bodyReaches(bot.entity.position, column);
  if (ready()) return true;
  const spots = [];
  for (const d of Object.values(STEP)) {
    for (const dy of [1, 2, 3, 0]) {
      const feet = base.offset(d.x, dy, d.z);
      const floor = knownBlock(feet.offset(0, -1, 0));
      if (!floor || !PAVED_OVER.test(floor.name)) continue;
      if (![feet, feet.offset(0, 1, 0)].every((p) => /^(air|cave_air|short_grass|tall_grass)$/.test(knownBlock(p)?.name ?? ""))) continue;
      spots.push(new pf.goals.GoalBlock(feet.x, feet.y, feet.z));
    }
  }
  // Without a clear spot beside it, let the usual placement walk find a way.
  if (spots.length === 0) return true;
  const there = await goTo(new pf.goals.GoalCompositeAny(spots));
  return there.ok && ready();
}

/** The bottom of the fill under a paving block. */
function fillFloor(surface: Vec3): number {
  let floor = surface.y - 1;
  while (floor > surface.y - MAX_FILL - 2 && knownBlock(new Vec3(surface.x, floor, surface.z))?.boundingBox === "empty") floor--;
  return floor;
}

/** Dirt to fill under a path and replace ground the shovel cannot use. */
export function pathDirt(surface: Vec3, material = PATH): number {
  const fill = surface.y - 1 - fillFloor(surface);
  return fill + (material !== PATH || SOILS.test(knownBlock(surface)?.name ?? "") ? 0 : 1);
}

/** paveGraded's work: null once the road's block is there, else why not. */
async function paveGradedWhy(x: number, z: number, h: number, block: string): Promise<string | null> {
  // The middle of a row can be in reach while its far edge is still too far for the shovel.
  const surface = new Vec3(x, h, z);
  if (!withinReach(surface)) {
    await goTo(new pf.goals.GoalNear(x, h + 1, z, 2));
    if (isCommandCancelled()) return "stopped";
    if (!withinReach(surface)) return "couldn't reach the paving";
  }
  // (its lamp posts' arms and lanterns over the road stay: the land's top is under them)
  let top = groundTop(x, z);
  if (top === null) return "no land known";
  for (let k = 0; k < 8; k++) {
    const b = knownBlock(new Vec3(x, top, z));
    if (!b || !lampPart(b, knownBlock(new Vec3(x, top - 1, z)), knownBlock(new Vec3(x, top + 1, z)))) break;
    top--;
  }
  const { placeBlockResult } = await import("../actions/blockPlacing");
  const at = (y: number): Vec3 => new Vec3(x, y, z);
  // Cut: from the top (or what's over the road's head room) down to just over it
  for (let y = Math.max(top, h + CLEAR_OVER); y > h; y--) {
    const b = knownBlock(at(y));
    if (!b || (b.boundingBox === "empty" && !CLEARED.test(b.name))) continue;
    if (lampPart(b, knownBlock(at(y - 1)), knownBlock(at(y + 1)))) continue;
    // (its own wooden step: it stays)
    if (y === h + 1 && WOOD_SLAB.test(b.name) && ownStep(b, knownBlock(at(h)))) continue;
    if (!CUT(b.name) || isProtected(at(y))) return `${b.name} over it, not mine to cut`;
    const cut = await breakBlock(at(y));
    if (!cut.ok) return `couldn't cut the ${b.name}: ${cut.detail}`;
  }
  // Fill: from the land up to under the road, with dirt (cobbled deepslate with none)
  const floor = fillFloor(surface);
  for (let y = floor + 1; y < h; y++) {
    const b = knownBlock(at(y));
    if (b && CLEARED.test(b.name)) await breakBlock(at(y));
    const fill = carried(SOIL) > 0 ? SOIL : EDGE;
    if (carried(fill) === 0) return NO_FILL;
    if (y === floor + 1 && !(await besideFill(at(floor), at(h)))) return "couldn't stand beside the fill";
    if (!(await placeBlockResult(fill, x, y, z)).ok) return "couldn't fill under it";
  }
  // What goes at its height
  const now = knownBlock(at(h));
  // Rows overlap at bends. A step already covers its support, and a
  // standing torch needs its ground left intact.
  const above = knownBlock(at(h + 1));
  if (above && WOOD_SLAB.test(above.name) && ownStep(above, now)) return null;
  if (above?.name === "torch" && now && (SOILS.test(now.name) || now.name === GRAVEL)) return null;
  // (the grass's: the land's own top stays, dirt where there's none, for the grass to grow over)
  if (block === GRASS && now && SOILS.test(now.name)) return null;
  if (now && now.name === block) return null;
  // (dirt path: worn into the ground that's there with a shovel)
  if (block === PATH && now && SHOVELLED.test(now.name)) return (await wearPath(at(h))) ? null : "couldn't wear a path into it";
  const put = block === PATH || block === GRASS ? SOIL : block;
  if (now && now.boundingBox !== "empty" && (!CUT(now.name) || isProtected(at(h)))) return `${now.name} there, not mine to take`;
  // Leave the ground intact until it can replace it.
  if (carried(put) === 0) return put === SOIL ? NO_DIRT : `no ${put} left`;
  if (now && now.boundingBox !== "empty") {
    const taken = await breakBlock(at(h));
    if (!taken.ok) return `couldn't take the ${now.name}: ${taken.detail}`;
  } else if (now && CLEARED.test(now.name)) await breakBlock(at(h));
  if (!(await placeBlockResult(put, x, h, z)).ok) return `couldn't place the ${put}`;
  if (block === PATH && !(await wearPath(at(h)))) return "couldn't wear a path into the dirt";
  return null;
}

/** A dirt path worn into the ground at `at` with a shovel (what grows on it off first). True once it's there. */
async function wearPath(at: Vec3): Promise<boolean> {
  const b = knownBlock(at);
  if (!b || !SHOVELLED.test(b.name)) return b?.name === PATH;
  const over = knownBlock(at.offset(0, 1, 0));
  if (over && CLEARED.test(over.name)) await breakBlock(over.position);
  // (a shovel only makes a path with air over it)
  if (!/^(cave_)?air$/.test(knownBlock(at.offset(0, 1, 0))?.name ?? "")) return false;
  const shovel = bot.inventory.items().find((i) => catalog().toolKind(i.name) === "shovel");
  if (!shovel) return false;
  if (!(await equipItem(shovel.name, "hand")).ok) return false;
  const ground = knownBlock(at);
  if (!ground || !(await useBlock(ground)).ok) return false;
  for (let k = 0; k < 10; k++) {
    if (knownBlock(at)?.name === PATH) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

/** How much cobbled deepslate filling a graded stretch takes (its cells from `from` to `to`), by the land from above. */
function fillFor(seg: Segment, from: number, to: number): number {
  const cells = seg.cells.map(([x, z]) => ({ x, z }));
  let n = 0;
  for (let i = from; i < to; i++) {
    for (const c of roadLanes(cells, i, seg.width)) {
      const g = groundTop(c.x, c.z);
      if (g !== null) n += Math.max(0, seg.heights![i]! - g - 1);
    }
  }
  return n;
}

/** Where the lamp post at centre cell `i` of a road stands (one every POST_EVERY, on one side and then the other), and the road's edge its arm is over; null for none there. Pure. */
export function postAt(cells: [number, number][], i: number, width: number): { post: XZ; edge: XZ } | null {
  if (i <= 0 || i % POST_EVERY !== 0 || i >= cells.length) return null;
  const [x, z] = cells[i]!;
  const side = (i / POST_EVERY) % 2 === 0 ? 1 : -1;
  // Just off the road, its arm over the road's edge (a road 2 wide is on one side of its centre)
  const [postOff, edgeOff] = width >= 3 ? [2 * side, side] : side === 1 ? [2, 1] : [-1, 0];
  const [px, pz] = cells[i - 1]!;
  const sq = { x: -Math.sign(z - pz), z: Math.sign(x - px) };
  return { post: { x: x + sq.x * postOff, z: z + sq.z * postOff }, edge: { x: x + sq.x * edgeOff, z: z + sq.z * edgeOff } };
}

/** Every cell a road's lanes cover, its first `n` centre cells. Pure. */
let laneSet: { of: Segment[]; set: Set<string> } | null = null;
/** True for a cell of one of its roads' lanes. */
export function onARoad(p: XZ): boolean {
  const all = roads();
  if (laneSet?.of !== all) {
    const set = new Set<string>();
    for (const s of all) {
      const cells = s.cells.map(([x, z]) => ({ x, z }));
      for (let i = 0; i < cells.length; i++) for (const p of roadLanes(cells, i, s.width)) set.add(key(p));
    }
    laneSet = { of: all, set };
  }
  return laneSet.set.has(key({ x: Math.floor(p.x), z: Math.floor(p.z) }));
}

export function laneCells(cells: [number, number][], width: number, n = cells.length): XZ[] {
  const out = new Map<string, XZ>();
  for (let i = 0; i < Math.min(n, cells.length); i++) for (const c of across(cells, i, width)) out.set(key(c), c);
  return [...out.values()];
}

/** A lamp post beside the road at (x, z): a post 3 high with a lantern hanging from its arm over the road's edge, or a torch on it. */
async function lampPost(post: XZ, edge: XZ): Promise<void> {
  const y = groundTop(post.x, post.z);
  if (y === null || !PAVED_OVER.test(knownBlock(new Vec3(post.x, y, post.z))?.name ?? "")) return;
  const { placeBlockResult } = await import("../actions/blockPlacing");
  const { craftNow } = await import("../actions/craftPlanner");
  if (carried(POST) < 3) await craftNow(POST, 3 - carried(POST));
  for (let dy = 1; dy <= 3; dy++) if (!(await placeBlockResult(POST, post.x, y + dy, post.z)).ok) return;
  if (carried("lantern") === 0) await craftNow("lantern", 1);
  if (carried("lantern") > 0 && carried(EDGE) >= 2) {
    await placeBlockResult(EDGE, post.x, y + 4, post.z);
    const arm = await placeBlockResult(EDGE, edge.x, y + 4, edge.z, "side");
    if (arm.ok) await placeBlockResult("lantern", edge.x, y + 3, edge.z, "top");
    return;
  }
  if (carried("torch") > 0) await placeBlockResult("torch", post.x, y + 4, post.z, "post");
}

/** Paves the next stretch of a road (see the file's header). */
async function paveStretch(i: number, goOn: () => boolean): Promise<number> {
  const all = roads();
  const seg = all[i]!;
  const end = Math.min(seg.cells.length, seg.done + STRETCH);
  if (seg.heights) return paveGradedStretch(i, end, goOn);
  if (!(await stockUp(end - seg.done, seg.width))) return 0;
  let done = seg.done;
  for (; done < end && goOn(); done++) {
    const [x, z] = seg.cells[done]!;
    const y = groundTop(x, z);
    if (y !== null && bot.entity.position.distanceTo(new Vec3(x, y, z)) > 4) {
      const there = await goTo(new pf.goals.GoalNear(x, y + 1, z, 2));
      if (!there.ok && bot.entity.position.distanceTo(new Vec3(x, y, z)) > 5) break;
    }
    const cells = across(seg.cells, done, seg.width);
    for (const [k, c] of cells.entries()) await paveCell(c.x, c.z, k === 0 ? MIDDLE : EDGE);
    // A block up to the next: a slab on this one, so it's walked up smoothly
    const next = seg.cells[done + 1];
    const ny = next ? groundTop(next[0], next[1]) : null;
    if (y !== null && ny !== null && ny === y + 1) {
      const { placeBlockResult } = await import("../actions/blockPlacing");
      for (const c of cells) if (knownBlock(new Vec3(c.x, y + 1, c.z))?.boundingBox === "empty") await placeBlockResult(STEP_SLAB, c.x, y + 1, c.z);
    }
    // A lamp post now and then, on one side and then the other
    const lamp = postAt(seg.cells, done, seg.width);
    if (lamp) await lampPost(lamp.post, lamp.edge);
    if (isCommandCancelled()) break;
  }
  const now = roads();
  if (now[i]) now[i] = { ...now[i]!, done };
  await saveRoads(now);
  return done - seg.done;
}

/** The wooden step slabs a graded stretch takes (where the next cell, or the one before, is a block higher). Pure. */
function stepsIn(seg: Segment, from: number, to: number): number[] {
  const h = seg.heights!;
  const out: number[] = [];
  for (let i = from; i < to; i++) if (h[i + 1] === h[i]! + 1 || (i > 0 && h[i - 1] === h[i]! + 1)) out.push(i);
  return out;
}

/**
 * What a stretch of dirt path takes, carried before it goes: a shovel, dirt
 * for what isn't ground there now and for filling (its chests', else ground
 * taken off the edges of higher land near by, never a hole), gravel and
 * coarse dirt for a few cells, wooden slabs for its steps, and fences and
 * lanterns for its posts. False with no shovel and no dirt.
 */
async function stockPaths(seg: Segment, from: number, to: number, wood: string, posts: number): Promise<boolean> {
  const { fromMyChests } = await import("./tripGear");
  const { craftNow } = await import("../actions/craftPlanner");
  const { acquire } = await import("./acquire");
  const { liveWorld } = await import("./world");
  const hasShovel = (): boolean => bot.inventory.items().some((i) => catalog().toolKind(i.name) === "shovel");
  if (!hasShovel()) await (await import("./gearUp")).getBest("shovel");
  const n = (to - from) * seg.width;
  const dirt = n + fillFor(seg, from, to);
  // A chest withdrawal needs a free slot even to top up a stack.
  const { makeRoom } = await import("../actions/overflow");
  const packSurface = async (item: string, need: number): Promise<void> => {
    if (carried(item) >= need || isCommandCancelled()) return;
    if (bot.inventory.emptySlotCount() === 0 && !(await makeRoom("pack for the road"))) return;
    if (!isCommandCancelled()) await fromMyChests(item, need - carried(item));
  };
  await packSurface(SOIL, dirt);
  if (carried(SOIL) < dirt) {
    const [x, z] = seg.cells[from]!;
    const { takeGround } = await import("../building/land");
    await takeGround(SOIL, () => dirt - carried(SOIL), { x, y: seg.heights![from]!, z }, () => !isCommandCancelled());
  }
  const gravel = Math.ceil((n * GRAVEL_IN) / 100) + 2;
  await packSurface(GRAVEL, gravel);
  const coarse = Math.ceil((n * COARSE_IN) / 100) + 2;
  await packSurface(COARSE, coarse);
  if (carried(COARSE) < coarse && carried(GRAVEL) >= 2 && carried(SOIL) >= 2) await craftNow(COARSE, coarse - carried(COARSE));
  const slabs = stepsIn(seg, from, to).length * seg.width;
  // acquire counts what is already in the bag towards the target.
  if (slabs > 0) await acquire(`${wood}_slab`, slabs, liveWorld);
  if (posts > 0) {
    // A lantern takes eight nuggets. Leave smaller lots in storage when
    // there is no iron to finish one, even across several chests.
    if (carried("lantern") < posts) {
      const { storedInReach } = await import("../actions/storage");
      const stock = (name: string) => carried(name) + storedInReach(name);
      const nuggets = stock("iron_nugget") + 9 * (stock("iron_ingot") + 9 * stock("iron_block"));
      const lamps = Math.min(posts, stock("lantern") + Math.floor(nuggets / 8));
      const owned = { ...liveWorld, sources: liveWorld.sources.filter((s) => s.name === "taking from my chests") };
      if (lamps > carried("lantern")) await acquire("lantern", lamps, owned);
    }
    const lit = Math.min(posts, carried("lantern"));
    if (lit > 0) await acquire(`${wood}_fence`, 2 * lit, liveWorld);
  }
  // (its iron may have come from a chest down its mine: up its stairs again, never a way of its own dug up through the rock to the road)
  await (await import("./mine")).upFromTheMine();
  return hasShovel() || carried(SOIL) > 0;
}

/** A lamp post by the path at (x, z): a wooden fence 2 high with a lantern on it, on the land there. */
async function pathLamp(post: XZ, wood: string): Promise<void> {
  const y = groundTop(post.x, post.z);
  if (y === null) return;
  const ground = knownBlock(new Vec3(post.x, y, post.z));
  if (!ground || !PAVED_OVER.test(ground.name) || isProtected(new Vec3(post.x, y + 1, post.z))) return;
  const fence = `${wood}_fence`;
  if (carried(fence) < 2 || carried("lantern") === 0) return;
  const { placeBlockResult } = await import("../actions/blockPlacing");
  // (what grows there off first)
  for (const dy of [1, 2, 3]) {
    const b = knownBlock(new Vec3(post.x, y + dy, post.z));
    if (b && b.boundingBox === "empty" && CLEARED.test(b.name)) await breakBlock(b.position);
    else if (b && b.boundingBox !== "empty") return;
  }
  for (let dy = 1; dy <= 2; dy++) if (!(await placeBlockResult(fence, post.x, y + dy, post.z)).ok) return;
  await placeBlockResult("lantern", post.x, y + 3, post.z, "post");
}

/** Paves a graded road's next stretch, up to centre cell `end`: each of its cells at its height, level across, as a dirt path (see "The look"). */
async function paveGradedStretch(i: number, end: number, goOn: () => boolean): Promise<number> {
  const seg = roads()[i]!;
  const heights = seg.heights!;
  const cells = seg.cells.map(([x, z]) => ({ x, z }));
  const wood = await woodKind();
  const posts = pathPosts(seg.cells);
  const postsHere = posts.filter((k) => k >= seg.done && k < end).length;
  // Making room to craft a fence or a step can put the paving back in a chest.
  const { whilePacking } = await import("../actions/overflow");
  const supplies = new RegExp(`^(dirt|coarse_dirt|gravel|lantern|${wood}_slab|${wood}_fence)$`);
  if (!(await whilePacking(supplies, () => stockPaths(seg, seg.done, end, wood, postsHere)))) return 0;
  const { placeBlockResult } = await import("../actions/blockPlacing");
  const { pickupNearbyItems } = await import("../actions/pickup");
  // Its roads' lanes: what's beside them, and worn too now and then, is off them all
  const lanes = new Set(roads().flatMap((s) => laneCells(s.cells, s.width)).map(key));
  const steps = new Set(stepsIn(seg, seg.done, end));
  skipped = [];
  let done = seg.done;
  rows: for (; done < end && goOn(); done++) {
    const [x, z] = seg.cells[done]!;
    const h = heights[done]!;
    if (bot.entity.position.distanceTo(new Vec3(x, h, z)) > 4) {
      const there = await goTo(new pf.goals.GoalNear(x, h + 1, z, 2));
      if (!there.ok && bot.entity.position.distanceTo(new Vec3(x, h, z)) > 5) break;
    }
    const across = roadLanes(cells, done, seg.width);
    for (const c of across) {
      let block = surfaceAt(c.x, c.z, !(c.x === x && c.z === z));
      // (none of it left: dirt path)
      if ((block === COARSE || block === GRAVEL) && carried(block) === 0) block = PATH;
      const why = await tryPaving(c.x, c.z, h, block);
      // The first row short of materials is where the next load starts.
      if (why === NO_FILL || why === NO_DIRT) break rows;
    }
    // A block up to the next or from the last: a wooden slab, so it's walked up in half steps
    if (steps.has(done)) {
      for (const c of across) {
        const top = knownBlock(new Vec3(c.x, h, c.z));
        const over = knownBlock(new Vec3(c.x, h + 1, c.z));
        if (top && top.boundingBox !== "empty" && over && /^(cave_)?air$/.test(over.name) && carried(`${wood}_slab`) > 0) await placeBlockResult(`${wood}_slab`, c.x, h + 1, c.z);
      }
    }
    // Now and then a cell beside it worn too, where the land there is level with it
    for (const c of across) {
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const b = { x: c.x + dx, z: c.z + dz };
        if (lanes.has(key(b)) || roll(b.x, b.z, 3) >= WORN_BESIDE_IN || groundTop(b.x, b.z) !== h) continue;
        const at = new Vec3(b.x, h, b.z);
        if (!isProtected(at) && !isProtected(at.offset(0, 1, 0))) await wearPath(at);
      }
    }
    // A lamp post now and then, on one side and then the other
    const k = posts.indexOf(done);
    if (k >= 0) {
      const post = pathPostAt(seg.cells, done, seg.width, k);
      if (!lanes.has(key(post))) await pathLamp(post, wood);
    }
    // (the old paving it broke lies about)
    if (done % 4 === 3) await pickupNearbyItems(bot, 4);
    if (isCommandCancelled()) break;
  }
  await pickupNearbyItems(bot, 6);
  if (skipped.length > 0) console.log(`Roads: ${skipped.length} cells of this stretch weren't paved: ${skipped.slice(0, 6).join("; ")}.`);
  const now = roads();
  if (now[i]) now[i] = { ...now[i]!, done };
  await saveRoads(now);
  return done - seg.done;
}

/**
 * Its roads paved in a look from before (deepslate, stone lamp posts) are
 * laid again where they run, as dirt paths: their stone lamp posts are taken
 * down (`oldPosts`), and each is paved again from its start, its old blocks
 * cut away and kept. Once.
 */
async function toPaths(): Promise<void> {
  const all = roads();
  const old = all.filter((s) => s.look !== LOOK && s.heights);
  if (old.length === 0) return;
  const posts: [number, number][] = [];
  const now = all.map((s): Segment => {
    if (s.look === LOOK || !s.heights) return s;
    for (let k = 0; k < s.done; k++) {
      const lamp = postAt(s.cells, k, s.width);
      if (lamp) posts.push([lamp.post.x, lamp.post.z], [lamp.edge.x, lamp.edge.z]);
    }
    return { ...s, done: 0, look: LOOK };
  });
  const r = getMemory().roads;
  await updateMemory({ roads: { ...r, segments: now, oldPosts: [...(r?.oldPosts ?? []), ...posts] } });
  report(`I'm making my roads into dirt paths, like the ones people wear between their houses: ${old.length} of them, laid again where they run, and their stone lamp posts taken down for wooden ones.`);
}

/**
 * Its roads from before they were graded get their heights (the way they
 * run stays) and are paved again to them: level across, a block up or down
 * at most along. Once.
 */
async function gradeOldRoads(goOn: () => boolean): Promise<void> {
  const all = roads();
  if (!all.some((s) => !s.heights)) return;
  const home = shelter();
  const ground = home ? await groundRound({ x: home.x, y: home.y, z: home.z }, goOn) : null;
  if (!ground || !goOn()) return;
  const graded = all.map((s): Segment => {
    if (s.heights) return s;
    const heights = gradeAlong(s.cells.map(([x, z]) => ({ x, z })), s.width, ground.top);
    return { ...s, heights, done: 0, redone: true, redo: undefined };
  });
  await saveRoads(graded);
  report(`I'm levelling my roads: ${all.filter((s) => !s.heights).length} of them get a height of their own, level right across, and are paved again.`);
}

/**
 * The chore: a way worked out for the next entrance where there's none to
 * pave, else the next stretch paved.
 */
export async function buildRoads(): Promise<ActionResult<{ did: number } | void>> {
  const until = Date.now() + 10 * 60_000;
  const goOn = (): boolean => !isCommandCancelled() && Date.now() < until && workingTime();
  // Its scaffolding (up to a lamp post) down first: left standing, a new way
  // was worked out round it as if it were the ground
  const { takeDownScaffolding } = await import("../actions/scaffolding");
  await takeDownScaffolding(true);
  // A road that runs where roads don't go now (beside a drop) is done again
  // (whatever old paving still waits to be taken up: with that held up for
  // want of dirt, it went on paving the very road it should have done again)
  // Its roads from before they were graded: levelled first
  await gradeOldRoads(goOn);
  // Its roads from before the dirt paths: laid again as paths
  await toPaths();
  if (!roads().some((s) => s.redo)) await markByADrop(goOn);
  // A road marked to be done again: its new way first, then the old taken up
  const again = roads().findIndex((s) => s.redo);
  if (again >= 0) {
    await redo(again, goOn);
    // (its new way graded and made a path before any of it is paved)
    await gradeOldRoads(goOn);
    await toPaths();
  }
  const { comeHome } = await import("./choreTurns");
  // Stretch after stretch, the whole of its turn: old paving taken up, the
  // next road worked out as soon as one is paved
  let did = 0;
  let allDone = false;
  while (goOn()) {
    if ((getMemory().roads?.takeUp?.length ?? 0) + (getMemory().roads?.oldPosts?.length ?? 0) > 0) {
      await comeHome();
      if (!goOn()) break;
      const taken = await takeUpStretch(goOn);
      await takeDownScaffolding();
      did += taken;
      if (taken > 0) continue;
    }
    let i = roads().findIndex((s) => s.done < s.cells.length);
    if (i < 0) {
      const seg = await planNext(goOn);
      if (!seg) {
        allDone = goOn();
        break;
      }
      await saveRoads([...roads(), seg]);
      console.log(`Roads: a road ${seg.width} wide, ${seg.cells.length} long, from ${seg.cells[0]!.join(", ")} to ${seg.cells.at(-1)!.join(", ")}.`);
      i = roads().length - 1;
    }
    await comeHome();
    if (!goOn()) break;
    const paved = await paveStretch(i, goOn);
    await takeDownScaffolding();
    const seg = roads()[i];
    if (seg && seg.done >= seg.cells.length) report(`I reached the end of my ${seg.cells.length}-block road from ${seg.cells[0]!.join(", ")} to ${seg.cells.at(-1)!.join(", ")}.`);
    if (paved === 0) break;
    did += paved;
  }
  if (did > 0) return ok({ did });
  if (isCommandCancelled()) return fail("aborted", "stopped");
  return allDone || !workingTime() ? ok() : fail("missing_items", "nothing to pave the road with, or no way to it");
}
