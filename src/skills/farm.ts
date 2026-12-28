// Path: src/skills/farm.ts
// A farm of its own by the shelter, like a player (owner: hunting isn't a
// sustainable way to get food; build a plot near the shelter, with water in
// it, so make a water bucket first). A 9 x 9 plot of grass or dirt a few
// blocks from the top of its stairs: the middle block dug out and filled
// with water from its bucket (one water block keeps the whole 9 x 9 moist),
// the other 80 tilled and sown. When it needs food it harvests what's ripe
// (replanting as it goes) and bakes the wheat into bread.

import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import { downInAHole } from "../core/pits";
import { STOP_COLLECTING, KEEP } from "../core/limits";
import { bot } from "../core/body";
import { catalog } from "../core/catalog";
import { breathe } from "../core/chunks";
import { goTo, knownBlock } from "../core/primitives";
import { fail, ok, describeFailure, wasStopped, type ActionResult } from "../core/result";
import { isCommandCancelled } from "../core/commandContext";
import { workingTime } from "../core/daylight";
import { chatter, report } from "../core/narrator";
import { isProtected, liquidBehind, nearOwnPassage, protectCells, protectedBy } from "../core/movements";
import { overGround } from "../core/overGround";
import { pathing } from "../core/plugins";
import { forbiddenAt } from "../core/forbidden";
import { addPlace, getPlaces } from "../managers/persistenceManager";
import { currentDimension } from "../actions/perception";
import { LONG_TRIP_BLOCKS } from "../actions/movement";
import { findRipeCrops, growsOnFarmland } from "../actions/farming";
import { storedOwn } from "../actions/storage";
import { shelter } from "./capabilities";
import { shelterSlots } from "../actions/building";
import { makeSpace, SPACE, spaceWork, type Seen } from "../building/space";

type P3 = { x: number; y: number; z: number };

// The plot: 9 x 9 round its middle (water reaches 4 blocks)
export const FARM_HALF = 4;
// How far from the top of its stairs the plot's middle may be
// Field sizes it tries, biggest first (half-widths: 9x9, 7x7, 5x5): a smaller
// field where the ground's too uneven for a big one
export const FIELD_HALVES = [4, 3, 2];
// Fields are made this close to its home (levelled with dirt where needed:
// owner, take a bunch of dirt and build it near the shelter)
// (room enough for all its fields)
const NEAR_HOME = 22;
export const FIELD_RANGE = 34;
// Blocks it may move to level a field, per size (beyond: a smaller field):
// the whole ground kept for it and the ring its fence stands on (owner: a
// flat surface of dirt first, then the field and its fence on it)
// (game test, snowy hills: nothing within 16 blocks fit the first, tight limits)
const LEVEL_BUDGET: Record<number, number> = { 4: 200, 3: 140, 2: 90 };
// Bumps dug out up to this high, dips filled this deep
const MAX_BUMP = 4;
const MAX_DIP = 3;

// A field starts 5x5 and grows a ring at a time, to 7x7 and 9x9, in the
// ground kept for it (owner: start small, the space reserved)
export const FIRST_HALF = 2;
// Seeds, best first: what it plants (the crop block and the item it plants)
const SEEDS = ["carrot", "potato", "beetroot_seeds", "wheat_seeds"] as const;
// Fields are for what grows round here first, wheat only with none of that.
// Crops with a stem: it lives on and gives one after another, each on open
// ground beside it, so every second row stays free. Their seeds are made of
// what they give
type Stem = { crop: string; gives: string; makes: number; enough: number };
const STEMS: Record<string, Stem> = {
  melon_seeds: { crop: "melon", gives: "melon_slice", makes: 1, enough: STOP_COLLECTING.melon_slice },
  pumpkin_seeds: { crop: "pumpkin", gives: "pumpkin", makes: 4, enough: STOP_COLLECTING.blocks },
};
const MELON = "melon_seeds";
const WHEAT = "wheat_seeds";
// (nobody eats a pumpkin as it is: never its first field)
const NO_FOOD = "pumpkin_seeds";
const LOCAL = [...Object.keys(STEMS), ...SEEDS.filter((seed) => seed !== WHEAT)];
// Grass broken for wheat seeds before it gives up on more (1 in 8 drops one)
const GRASS_TRIES = 80;
const SEEDS_WANTED = 64;

// The most fields it makes: three of them give bread enough to live on
export const FIELDS_WANTED = 3;
// Ripe crops that make a harvest worth the walk, by day (bread: 3 wheat each)
export const RIPE_ENOUGH = 9;

// Nothing put down on the way either: no climbing over a fence
const AS_IT_STANDS = { allow1by1towers: false, scafoldingBlocks: [] as number[] };

/**
 * A walk to or in a field: over the ground and in by the opening in its
 * fence, never dug under it. Only when there's no such way (in a crater) may
 * it put blocks down.
 */
async function fieldWalk(goal: pf.goals.Goal): Promise<ActionResult> {
  return overGround(async () => {
    const there = await pathing.withRules(AS_IT_STANDS, () => goTo(goal));
    return there.ok || wasStopped(there) ? there : goTo(goal);
  });
}

/** Its fields (each plot's middle), first made first. */
export type Field = P3 & { name: string; seed: string; half: number; reserve: number; space?: "wanted" | "made"; spaceTries?: number };

/** Its fields: each plot's middle, how far it's planted (`half`) and the ground kept for it (`reserve`). */
export function myFarms(): Field[] {
  // Only fields by its home (owner: one 40 blocks off is no use; an older
  // far one is left as it is)
  const home = shelter();
  const nearHome = (p: P3): boolean => !home || Math.hypot(p.x - home.x, p.z - home.z) <= FIELD_RANGE;
  return getPlaces("farm")
    .filter((p) => p.dimension === currentDimension() && (p.name ?? "").startsWith("my farm") && nearHome(p))
    .sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""))
    .map((p) => {
      const d = (p.details ?? {}) as { half?: number; reserve?: number; seed?: string; space?: "wanted" | "made"; spaceTries?: number };
      // The whole ground inside its fence is sown (owner: crops over the
      // whole territory, 9 by 9; fields started 5 by 5 are sown out now)
      const reserve = Number(d.reserve ?? d.half ?? FARM_HALF);
      return { x: p.x, y: p.y, z: p.z, name: p.name ?? "my farm", seed: d.seed ?? "wheat_seeds", half: reserve, reserve, ...(d.space ? { space: d.space } : {}), ...(d.spaceTries ? { spaceTries: d.spaceTries } : {}) };
    });
}

/**
 * The next size for a field: a ring wider once every cell it has is sown
 * (`bare` cells left: none, or one odd cell that won't take), up to the
 * ground kept for it. Pure.
 */
export function nextHalf(half: number, reserve: number, bare: number): number {
  return bare <= 1 && half < reserve ? half + 1 : half;
}

/**
 * Its fields' ground kept like its shelter's walls (the ground kept for
 * each, its fence's ring, and the layer under them): walks never dig it,
 * dirt is never collected from it, tunnels stop at it.
 */
export function protectFields(): void {
  const cells: P3[] = [];
  for (const f of myFarms()) {
    const d = f.reserve + 1;
    for (let dx = -d; dx <= d; dx++)
      for (let dz = -d; dz <= d; dz++) {
        cells.push({ x: f.x + dx, y: f.y, z: f.z + dz }, { x: f.x + dx, y: f.y - 1, z: f.z + dz });
      }
  }
  protectCells(cells, "farm");
}

/** Seeds it sows: kept on it when it puts things away (owner: 200 seeds sat in its chests while its fields stood bare). */
export const SEED_NAMES: readonly string[] = SEEDS;

/** Seeds of a kind it has, carried and in its chests near home. */
async function seedsOwned(seed: string): Promise<number> {
  const { storedInReach } = await import("../actions/storage");
  return count(seed) + storedInReach(seed);
}

/** How many it has of each kind of seed and what they're made of, on it and in its chests near home. */
async function allSeeds(): Promise<(name: string) => number> {
  const names = [...LOCAL, WHEAT, ...Object.values(STEMS).map((st) => st.gives)];
  const has = new Map<string, number>();
  for (const name of names) has.set(name, await seedsOwned(name));
  return (name) => has.get(name) ?? 0;
}

// How far it goes for the melons and pumpkins that grow wild
const WILD = 48;

/** Harvests what its fields could be sown with and grows wild round about. How many. */
export async function gatherLocalCrops(): Promise<number> {
  const { harvestCrops } = await import("../actions/farming");
  const got = await harvestCrops({ only: Object.values(STEMS).map((st) => st.crop), maxDistance: WILD });
  if (got > 0) console.log(`Farm: harvested ${got} wild crops for seeds.`);
  return got;
}

/** A hoe, the best it can have (game test: after a death it had none, and four hours went by with 3 seeds sown). */
async function ensureHoe(): Promise<ActionResult> {
  if (bot.inventory.items().some((i) => i.name.endsWith("_hoe"))) return ok();
  const hoe = await (await import("./gearUp")).getBest("hoe");
  return hoe.ok ? ok() : fail(hoe.reason, `no hoe (${describeFailure(hoe)})`);
}

/** Seeds for `n` cells on it, from its chests if it carries fewer (those with a stem: then made of what they give). */
async function seedsOnHand(seed: string, n: number): Promise<void> {
  if (count(seed) >= n) return;
  const { storedInReach, takeItems } = await import("../actions/storage");
  if (storedInReach(seed) > 0) await takeItems([{ name: seed, count: n - count(seed) }], true);
  const stem = STEMS[seed];
  const short = n - count(seed);
  if (!stem || short <= 0 || isCommandCancelled()) return;
  const { gives, makes } = stem;
  const want = Math.ceil(short / makes);
  if (count(gives) < want && storedInReach(gives) > 0) await takeItems([{ name: gives, count: want - count(gives) }], true);
  const made = Math.min(want, count(gives)) * makes;
  if (made > 0 && !isCommandCancelled()) await (await import("../actions/craftPlanner")).craftNow(seed, made);
}

/** How many seeds of a kind it has, with what it can make. Pure. */
const seedsOf = (seed: string, owned: (name: string) => number): number => owned(seed) + (STEMS[seed] ? STEMS[seed]!.makes * owned(STEMS[seed]!.gives) : 0);
const cellsFor = (seed: string, half = FARM_HALF): number => sownCells({ x: 0, y: 0, z: 0 }, seed, half).length;

/** True with all the seeds of a kind that a field this size takes, or what they're made of. Pure. */
export const enoughFor = (seed: string, owned: (name: string) => number, half = FARM_HALF): boolean => seedsOf(seed, owned) >= cellsFor(seed, half);

/**
 * What its next field is for: what grows round here, one it has no field of
 * yet (`have`) before another of the same, and wheat only with the seeds for
 * none of those; null with too few of any. The smallest field's worth does
 * for its `first`, which is for food. Pure.
 */
export function nextCrop(owned: (name: string) => number, have: string[], first = false): string | null {
  const local = LOCAL.filter((seed) => !(first && seed === NO_FOOD) && enoughFor(seed, owned, first ? FIRST_HALF : FARM_HALF));
  return local.find((seed) => !have.includes(seed)) ?? local[0] ?? (!first && enoughFor(WHEAT, owned) ? WHEAT : null);
}

/** Its first field (the plot's middle), or null. */
export function myFarm(): Field | null {
  return myFarms()[0] ?? null;
}

// Plants it clears off the plot (never anything else: an owner's fence,
// lantern or table on it stays, review)
// (and thin snow: owner, in a snowy world the plot is under a snow layer)
const CLEARABLE = /^(short_grass|grass|tall_grass|fern|large_fern|dandelion|poppy|[a-z_]+_tulip|azure_bluet|oxeye_daisy|cornflower|allium|blue_orchid|lily_of_the_valley|pink_petals|torchflower|wither_rose|sunflower|lilac|rose_bush|peony|dead_bush|snow)$/;

/**
 * A plot cell as the site search sees it (null: not loaded): grass or dirt
 * (`ground`), air or a plant (`clear`), open sky over it (`sky`: nothing
 * solid and no leaves, crops need the light), part of a tree (`tree`).
 */
export type PlotCell = { ground: boolean; clear: boolean; sky?: boolean; tree?: boolean } | null;

/**
 * True when a 9 x 9 plot round `middle` fits: every cell grass or dirt at
 * the same height (`ground`), with nothing but air or a plant over it
 * (`clear`), none of it kept (its shelter, its stairs) or off limits. Pure
 * over `look` and `kept`.
 */
export function plotFits(middle: P3, look: (x: number, y: number, z: number) => PlotCell, kept: (p: P3) => boolean = () => false, half = FARM_HALF): boolean {
  for (let dx = -half; dx <= half; dx++) {
    for (let dz = -half; dz <= half; dz++) {
      const g = { x: middle.x + dx, y: middle.y, z: middle.z + dz };
      const ground = look(g.x, g.y, g.z);
      const over = look(g.x, g.y + 1, g.z);
      if (!ground?.ground || ground.sky === false || !over?.clear || kept(g) || kept({ ...g, y: g.y + 1 })) return false;
    }
  }
  // No tree right by it (game test: a plot squeezed between oaks, in their
  // shade, leaves and saplings dropping on it)
  for (let dx = -half - 1; dx <= half + 1; dx++) {
    for (let dz = -half - 1; dz <= half + 1; dz++) {
      if (Math.max(Math.abs(dx), Math.abs(dz)) !== half + 1) continue;
      for (let dy = 0; dy <= 3; dy++) if (look(middle.x + dx, middle.y + dy, middle.z + dz)?.tree) return false;
    }
  }
  return true;
}

/**
 * The plot's cells in the order they're sown: from the water outward, ring
 * by ring, so a few seeds make a patch round the water that grows as the
 * harvests give more (game test: 8 seeds made one strip along an edge).
 * The middle (the water) is left out. Pure.
 */
export function sowOrder(middle: P3, half = FARM_HALF): P3[] {
  const cells: P3[] = [];
  for (let dx = -half; dx <= half; dx++) for (let dz = -half; dz <= half; dz++) if (dx !== 0 || dz !== 0) cells.push({ x: middle.x + dx, y: middle.y, z: middle.z + dz });
  const ring = (p: P3): number => Math.max(Math.abs(p.x - middle.x), Math.abs(p.z - middle.z));
  const manhattan = (p: P3): number => Math.abs(p.x - middle.x) + Math.abs(p.z - middle.z);
  return cells.sort((a, b) => ring(a) - ring(b) || manhattan(a) - manhattan(b));
}

/**
 * What's sown at a cell of a field whose own crop is \`main\` (not one with a
 * stem): its own on the rows an even number off its middle (along z), another
 * crop on the rows between, the best it \`has\`, so no crop has its own kind
 * on a diagonal or on two sides across (that halves how fast it grows, in
 * Java Edition: a field all of one crop grew at half speed). With nothing
 * else the rows between are its own too, and with none of its own the
 * other's; null with no seeds at all. Pure.
 */
export function seedFor(main: string, cell: P3, middle: P3, has: (seed: string) => boolean): string | null {
  const others = SEEDS.filter((seed) => seed !== main);
  const order = Math.abs(cell.z - middle.z) % 2 === 0 ? [main, ...others] : [...others, main];
  return order.find(has) ?? null;
}

/** The cells of a plot that are sown with this: all of them (sowOrder), but with a stem only every second row. Pure. */
export function sownCells(middle: P3, seed: string, half = FARM_HALF): P3[] {
  return sowOrder(middle, half).filter((p) => !STEMS[seed] || Math.abs(p.z - middle.z) % 2 === 1);
}

/**
 * Where its torches go: one beside the middle of each side, just off the
 * plot. Light 14 falls by one a block, so every cell gets 9 or more: crops
 * grow at night and nothing spawns on it. Pure.
 */
export function torchSpots(middle: P3, half = FARM_HALF): P3[] {
  const d = half + 1;
  // The corners too (owner: torches all round the crops; light keeps snow
  // and mobs off the paths round it)
  const out: P3[] = [];
  for (const [dx, dz] of [[d, 0], [-d, 0], [0, d], [0, -d], [d, d], [d, -d], [-d, d], [-d, -d]] as const) out.push({ x: middle.x + dx, y: middle.y + 1, z: middle.z + dz });
  return out;
}


/** A cell as the levelling sees it (null: not loaded). */
export type LevelCell = { name: string; solid: boolean } | null;
// Ground that's tilled or tills (farmland already tilled stays as it is:
// game test, the levelling broke its fresh farmland and put dirt back).
// Not a dirt path, coarse or rooted dirt: a hoe doesn't make farmland of
// them, and a village's path under a field left its cells bare for good;
// they're swapped for dirt like stone or sand
const DIRT = /^(grass_block|dirt|farmland)$/;
// Its own things on the field: never "bumps" to dig out (the fence round it
// and its gate, the torches on the posts)
const ON_FIELD = /(_fence|_fence_gate|torch|_sign)$/;
// Dips filled this deep when a field is mended (a creeper's crater)
const REPAIR_DIP = 6;

/** What one column of a field needs to be level: bumps dug out (heights over the ground), the ground swapped, dirt to fill. */
export type ColumnWork = { x: number; z: number; bumps: number[]; swap: boolean; fill: number };

/**
 * What a column of the field at (x, z) needs to be level with its ground
 * at middle.y. A planted cell (`planted`: ring at most that far from the
 * middle) needs dirt or farmland at the top and open sky; the ring outside
 * it (where the fence stands) any solid ground. The middle may hold its
 * water. Null when it can't be (a trunk, a bump over MAX_BUMP high, a dip
 * deeper than `maxDip`, a roof over a planted cell). Pure over `look`.
 */
const WATER = /^(water|bubble_column)$/;

export function columnWork(middle: P3, x: number, z: number, planted: number, look: (x: number, y: number, z: number) => LevelCell, maxDip = MAX_DIP): ColumnWork | null {
  const y = middle.y;
  const ring = Math.max(Math.abs(x - middle.x), Math.abs(z - middle.z));
  // The ring outside its fence: a path round it, never higher than the
  // field (owner: the bank outside stood as high as the fence's top, so
  // mobs walked over it; "clear one more block round the fence")
  if (ring > planted + 1) return pathWork(x, y, z, look);
  const bumps: number[] = [];
  // Above the ground: a bump dug out (leaves too); higher is a hill; a trunk stays
  for (let dy = 1; dy <= MAX_BUMP + 1; dy++) {
    const c = look(x, y + dy, z);
    if (!c) return null;
    if (/_log$/.test(c.name)) return null;
    // Water over the ground: a level under the river's, which runs in over all of it
    if (dy === 1 && WATER.test(c.name)) return null;
    // Its fence stays only where it belongs: on the ring, right on the flat
    // ground. A post left over from before the levelling (floating over a
    // dug-out bump, or one too high) is taken down and put up again level
    // (game test: the fence went up and down round the field)
    const fenceInPlace = ON_FIELD.test(c.name) && ring > planted && dy === 1;
    if (c.solid && !fenceInPlace) {
      if (dy > MAX_BUMP) return null;
      bumps.push(dy);
    }
  }
  // Open sky over a planted cell (crops need the light): no stone overhead; leaves are cleared
  if (ring <= planted) {
    for (let dy = MAX_BUMP + 2; dy <= 10; dy++) {
      const c = look(x, y + dy, z);
      if (c?.solid && !/_leaves$/.test(c.name)) return null;
    }
  }
  const g = look(x, y, z);
  if (!g) return null;
  // An older field may still have a crop growing one block lower. Leave
  // that column until the harvest frees the spot for dirt.
  if (growsOnFarmland(g.name)) return null;
  const done = { x, z, bumps, swap: false, fill: 0 };
  if (ring === 0 && g.name === "water") return done;
  // A post sunk in a dip (put up before the levelling): out, dirt in
  if (ON_FIELD.test(g.name)) return { ...done, swap: true };
  if (ring > planted ? g.solid : DIRT.test(g.name)) return done;
  // Stone, sand or snow in the ground: swapped for dirt
  if (g.solid) return { ...done, swap: true };
  // A dip: filled up from the first solid block below
  for (let d = 1; d <= maxDip; d++) if (look(x, y - d, z)?.solid) return { ...done, fill: d };
  return null;
}

// Natural ground and plants a path round a field is cleared of (never
// something built: a fence, a wall, the owner's things)
const PATH_BUMP = /^(dirt|coarse_dirt|rooted_dirt|grass_block|podzol|mycelium|mud|clay|sand|red_sand|gravel|stone|andesite|diorite|granite|tuff|deepslate|snow_block|snow|[a-z_]+_leaves)$/;

/**
 * The path round a field's fence: natural ground or plants above the
 * field's level dug out, up to MAX_BUMP high (a dip stays: lower ground
 * outside is no way in). Something built there is left alone. Null over a
 * hill or a trunk. Pure over `look`.
 */
function pathWork(x: number, y: number, z: number, look: (x: number, y: number, z: number) => LevelCell): ColumnWork | null {
  const bumps: number[] = [];
  for (let dy = 1; dy <= MAX_BUMP + 1; dy++) {
    const c = look(x, y + dy, z);
    if (!c) return null;
    if (/_log$/.test(c.name)) return null;
    if (ON_FIELD.test(c.name)) break; // a neighbour field's fence: left standing
    if (dy === 1 && WATER.test(c.name)) return null;
    const plant = CLEARABLE.test(c.name);
    if ((c.solid && PATH_BUMP.test(c.name)) || plant) {
      if (dy > MAX_BUMP) return null;
      bumps.push(dy);
    }
  }
  return { x, z, bumps, swap: false, fill: 0 };
}

/** Blocks a column's work moves. */
const workCost = (w: ColumnWork): number => w.bumps.length + (w.swap ? 1 : 0) + w.fill;

/**
 * What it takes to level a field round `middle` (its ground at middle.y),
 * `half` rings out: a block for each bump dug out, each stone or snow block
 * in the ground swapped for dirt, each dip filled with dirt. The rings up
 * to `planted` are sown; the ones outside are its fence's ground. Null when
 * it can't be (something kept, a tree, a hill, a deep dip, a roof). Pure
 * over `look` and `kept`.
 */
export function levelCost(middle: P3, half: number, look: (x: number, y: number, z: number) => LevelCell, kept: (p: P3) => boolean = () => false, planted = half): number | null {
  let cost = 0;
  for (let dx = -half; dx <= half; dx++) {
    for (let dz = -half; dz <= half; dz++) {
      const x = middle.x + dx;
      const z = middle.z + dz;
      if (kept({ x, y: middle.y, z }) || kept({ x, y: middle.y + 1, z })) return null;
      const w = columnWork(middle, x, z, planted, look);
      if (!w) return null;
      cost += workCost(w);
    }
  }
  return cost;
}

/** The live view for levelling. */
function levelCellAt(x: number, y: number, z: number): LevelCell {
  const b = knownBlock(new Vec3(x, y, z));
  if (!b) return null;
  return { name: b.name, solid: b.boundingBox === "block" && !/^(water|lava)$/.test(b.name) };
}

/** Where the ground is in a column near `y` (the top solid block from 3 above to 3 below), or null. */
function groundAt(x: number, z: number, y: number): number | null {
  for (let yy = y + 3; yy >= y - 3; yy--) if (levelCellAt(x, yy, z)?.solid && !levelCellAt(x, yy + 1, z)?.solid) return yy;
  return null;
}

// How far ahead of its shelter's back door the way of its mine's stairs is
// kept clear of fields, and how wide (the stairs and their walls, a path)
const MINE_WAY_LENGTH = 34;
const MINE_WAY_HALF_WIDTH = 2;

/** Its shelter's back door and the way its mine goes from it, or null. */
function shelterExitWay(): { exit: P3; step: { x: number; z: number } } | null {
  const slots = shelterSlots();
  if (!slots?.exit || !slots.direction) return null;
  const step = { north: { x: 0, z: -1 }, south: { x: 0, z: 1 }, east: { x: 1, z: 0 }, west: { x: -1, z: 0 } }[slots.direction as "north" | "south" | "east" | "west"];
  return step ? { exit: slots.exit, step } : null;
}

/**
 * True for a column on the way its mine's stairs go from its shelter's back
 * door (game test: its first field went right over the back doorway, its
 * gate above the stairs' first steps, and every walk out the back tried to
 * climb through that gate). Pure.
 */
export function onMineWay(p: { x: number; z: number }, way: { exit: { x: number; z: number }; step: { x: number; z: number } } | null): boolean {
  if (!way) return false;
  const dx = p.x - way.exit.x;
  const dz = p.z - way.exit.z;
  const along = dx * way.step.x + dz * way.step.z;
  const across = Math.abs(dx * way.step.z - dz * way.step.x);
  return along >= -1 && along <= MINE_WAY_LENGTH && across <= MINE_WAY_HALF_WIDTH;
}

// How far water keeps farmland moist (blocks across, the game's rule)
const HYDRATE_REACH = 4;

/**
 * How many of a plot's cells (all but its middle) natural water would keep
 * moist: water within HYDRATE_REACH across, at the farmland's level or one
 * up. Pure over `isWater`.
 */
export function hydratedCells(middle: P3, half: number, isWater: (x: number, y: number, z: number) => boolean): number {
  let n = 0;
  for (let dx = -half; dx <= half; dx++) {
    for (let dz = -half; dz <= half; dz++) {
      if (dx === 0 && dz === 0) continue;
      const x = middle.x + dx;
      const z = middle.z + dz;
      let wet = false;
      for (let wx = -HYDRATE_REACH; wx <= HYDRATE_REACH && !wet; wx++) {
        for (let wz = -HYDRATE_REACH; wz <= HYDRATE_REACH && !wet; wz++) {
          // Shallow water inside the plot, its fence's ring or the path round
          // it doesn't count: levelling fills it with dirt (a deep river stays)
          const inArea = Math.abs(dx + wx) <= half + 2 && Math.abs(dz + wz) <= half + 2;
          if (inArea && !isWater(x + wx, middle.y - MAX_DIP, z + wz)) continue;
          if (isWater(x + wx, middle.y, z + wz) || isWater(x + wx, middle.y + 1, z + wz)) wet = true;
        }
      }
      if (wet) n++;
    }
  }
  return n;
}

// How far past a plot's path water over its level still runs in
const FLOOD_REACH = 2;

/**
 * True when water stands a block over a plot's ground, on it or just beyond
 * its path: its level is under the river's, and levelled, the river runs in
 * over it (water at the ground's own level is what keeps it moist). Pure
 * over `isWater`.
 */
export function floodsFrom(middle: P3, half: number, isWater: (x: number, y: number, z: number) => boolean): boolean {
  const out = half + 2 + FLOOD_REACH;
  for (let dx = -out; dx <= out; dx++) for (let dz = -out; dz <= out; dz++) if (isWater(middle.x + dx, middle.y + 1, middle.z + dz)) return true;
  return false;
}

// A pen needs no water, only ground it can level: looked for further out
const PEN_SEARCH = 48;

/**
 * Level ground for a pen `half` across inside (its fence a cell out), off its
 * fields and what `taken` says: the nearest within a field's budget, else the
 * cheapest within twice that; null with none.
 */
export async function penSpot(home: P3, half: number, taken: (p: P3) => boolean): Promise<P3 | null> {
  const { onARoad } = await import("./roads");
  const fields = myFarms();
  const mineWay = shelterExitWay();
  const kept = (p: P3): boolean => onARoad(p) || isProtected(p) || nearOwnPassage(p) || forbiddenAt(new Vec3(p.x, p.y, p.z)) !== null || onMineWay(p, mineWay);
  const budget = LEVEL_BUDGET[half] ?? LEVEL_BUDGET[3]!;
  let best = null as { middle: P3; cost: number } | null;
  let checked = 0;
  for (let r = half + 4; r <= PEN_SEARCH; r++) {
    for (let dx = -r; dx <= r; dx++) {
      for (let dz = -r; dz <= r; dz++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        const x = home.x + dx;
        const z = home.z + dz;
        if (fields.some((f) => Math.max(Math.abs(x - f.x), Math.abs(z - f.z)) <= f.reserve + half + 3) || taken({ x, y: home.y, z })) continue;
        // (on a slope its ground is well over or under its home's)
        const y = groundAt(x, z, home.y - 1) ?? groundAt(x, z, home.y + 6) ?? groundAt(x, z, home.y - 8);
        if (y === null) continue;
        const middle = { x, y, z };
        const cost = levelCost(middle, half + 1, levelCellAt, kept, half);
        checked++;
        if (cost !== null && (!best || cost < best.cost)) best = { middle, cost };
      }
    }
    await breathe();
    if (best && best.cost <= budget) return best.middle;
  }
  if (best && best.cost <= 2 * budget) return best.middle;
  console.log(`Pens: no level ground near home: ${checked} spots checked, ${best ? `the cheapest needs ${best.cost} blocks moved` : "none levellable"}.`);
  return null;
}

// How many of the best spots it works out the space round them for
const MOST_WEIGHED = 12;

/**
 * A plot by its home (owner: a field by the shelter, levelled with dirt,
 * not a flat one far off): the biggest size whose levelling fits its
 * budget, the least work of that size, nearest on a tie. `clear`: the space
 * round it can be cleared (else that would go over its mine's way: such a
 * plot only when there's no other of any size).
 */
async function findPlot(home: P3): Promise<{ middle: P3; half: number; clear: boolean } | null> {
  const { onARoad } = await import("./roads");
  // Water blocks it can see (looked up once each)
  const wetSeen = new Map<string, boolean>();
  const isWater = (x: number, y: number, z: number): boolean => {
    const k = `${x},${y},${z}`;
    let w = wetSeen.get(k);
    if (w === undefined) {
      w = /^(water|bubble_column)$/.test(bot.blockAt(new Vec3(x, y, z))?.name ?? "") || knownBlock(new Vec3(x, y, z))?.getProperties?.()["waterlogged"] === true;
      wetSeen.set(k, w);
    }
    return w;
  };
  // Never on another of its fields (or right against one: a path between)
  const fields = myFarms();
  const mineWay = shelterExitWay();
  let checked = 0;
  let cheapest: number | null = null;
  let byMineWay: { middle: P3; half: number; clear: boolean } | null = null;
  for (const half of FIELD_HALVES) {
    // (both fences and the clear space between them)
    const onField = (p: P3): boolean => fields.some((f) => Math.max(Math.abs(p.x - f.x), Math.abs(p.z - f.z)) <= f.reserve + half + 2 + SPACE);
    const kept = (p: P3): boolean => onARoad(p) || isProtected(p) || nearOwnPassage(p) || forbiddenAt(new Vec3(p.x, p.y, p.z)) !== null || onMineWay(p, mineWay);
    const fits: { middle: P3; cost: number; wet: number }[] = [];
    for (let r = half + 3; r <= NEAR_HOME; r++) {
      for (let dx = -r; dx <= r; dx++) {
        for (let dz = -r; dz <= r; dz++) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
          const x = home.x + dx;
          const z = home.z + dz;
          if (onField({ x, y: home.y, z })) continue;
          const y = groundAt(x, z, home.y - 1);
          if (y === null) continue;
          const middle = { x, y, z };
          const cost = levelCost(middle, half + 1, levelCellAt, kept, half);
          checked++;
          if (cost === null || floodsFrom(middle, half, isWater)) continue;
          if (cheapest === null || cost < cheapest) cheapest = cost;
          if (cost > LEVEL_BUDGET[half]!) continue;
          // By water first (owner: the field by the river grew faster: its
          // farmland stays moist without a bucket), then the least work
          fits.push({ middle, cost, wet: hydratedCells(middle, half, isWater) });
        }
      }
      await breathe();
    }
    // (of the best few, the one with the least to clear round it too)
    fits.sort((a, b) => b.wet - a.wet || a.cost - b.cost);
    const free = fits.filter((f) => !overMineWay(f.middle, half, mineWay));
    if (!byMineWay && fits[0]) byMineWay = { middle: fits[0].middle, half, clear: false };
    const few = free.slice(0, MOST_WEIGHED).filter((f) => f.wet === free[0]!.wet).map((f) => ({ ...f, cost: f.cost + spaceCost(f.middle, half) }));
    const best = few.sort((a, b) => a.cost - b.cost)[0];
    if (best) {
      if (best.wet > 0) console.log(`Farm: a spot by water at ${best.middle.x}, ${best.middle.z}: ${best.wet} of its ${(2 * half + 1) ** 2 - 1} cells kept moist by it.`);
      return { middle: best.middle, half, clear: true };
    }
  }
  if (byMineWay) return byMineWay;
  // Why not, for the log
  console.log(`Farm: no spot by home: ${checked} checked, ${cheapest === null ? "none levellable (hills, trunks, a roof or kept ground)" : `the cheapest needs ${cheapest} blocks moved`}.`);
  return null;
}

/**
 * Levels a field (owner: a flat surface first, made with dirt, then the
 * field on it, and its fence on it too): the whole ground kept for it
 * (`reserve` rings) and the ring outside it where the fence stands. Bumps
 * dug out, stone or snow in the sown ground swapped for dirt, dips filled
 * with dirt (from what it carries, its chests, or dug nearby, never from a
 * field). Also how a field is mended when it's tended (a creeper's crater
 * filled, like its shelter's walls; what grows on one for a crop with a
 * `stem` isn't a bump). How many blocks it moved.
 */
export async function levelPlot(middle: P3, reserve: number, stem: Stem | null = null): Promise<number> {
  const { onARoad } = await import("./roads");
  const look = (x: number, y: number, z: number): LevelCell => {
    const c = levelCellAt(x, y, z);
    return stem && c?.name === stem.crop && y === middle.y + 1 ? { ...c, solid: false } : c;
  };
  // The ground kept for it, the fence's ring and the path round the fence
  const area = reserve + 2;
  const kept = (p: P3): boolean => {
    if (onARoad(p)) return true;
    const by = protectedBy(p);
    return (by !== null && by !== "farm") || forbiddenAt(new Vec3(p.x, p.y, p.z)) !== null;
  };
  const work = (): ColumnWork[] => {
    const out: ColumnWork[] = [];
    for (let dx = -area; dx <= area; dx++)
      for (let dz = -area; dz <= area; dz++) {
        const x = middle.x + dx;
        const z = middle.z + dz;
        if (kept({ x, y: middle.y, z })) continue;
        const w = columnWork(middle, x, z, reserve, look, REPAIR_DIP);
        if (w && workCost(w) > 0) out.push(w);
      }
    return out;
  };
  const todo = work();
  if (todo.length === 0) return 0;
  const need = todo.reduce((n, w) => n + (w.swap ? 1 : 0) + w.fill, 0);
  if (count("dirt") < need) {
    const { storedInReach, takeItems } = await import("../actions/storage");
    if (storedInReach("dirt") > 0) await takeItems([{ name: "dirt", count: need - count("dirt") }], true);
  }
  if (count("dirt") < need) {
    // Dug from the ground it can see round the field (its fields and home
    // are kept; never a tunnel from its shelter: it broke the roof that way),
    // off the clear space round its fields and houses, and never down into a pit
    if (!(await fieldWalk(new pf.goals.GoalNear(middle.x, middle.y + 1, middle.z, 3))).ok) return 0;
    const { collectBlock, noPitAt } = await import("../actions/collectBlock");
    const { byMyHouse } = await import("../building/project");
    const keep = [{ ...middle, reserve }, ...myFarms()].map((f) => ({ x: f.x, z: f.z, far: f.reserve + 1 + SPACE + 1 }));
    const free = (p: P3): boolean => !keep.some((f) => Math.max(Math.abs(p.x - f.x), Math.abs(p.z - f.z)) <= f.far) && !byMyHouse(p, SPACE + 1);
    for (const ground of ["dirt", "grass_block"])
      if (count("dirt") < need) await overGround(() => collectBlock(ground, need - count("dirt"), 20, { seenOnly: true, only: (p) => free(p) && noPitAt(p) }));
    if (count("dirt") < need) console.log(`Farm: only ${count("dirt")} dirt of the ${need} the field at ${middle.x}, ${middle.z} needs; the rest next time.`);
  }
  const { breakBlock } = await import("../core/primitives");
  const { placeBlockResult } = await import("../actions/blockPlacing");
  let moved = 0;
  // Nearest first from the middle outward
  const ring = (w: ColumnWork): number => Math.max(Math.abs(w.x - middle.x), Math.abs(w.z - middle.z));
  for (const w of todo.sort((a, b) => ring(a) - ring(b))) {
    if (isCommandCancelled()) break;
    if (!(await fieldWalk(new pf.goals.GoalNear(w.x, middle.y + 1, w.z, 3))).ok) continue;
    // Bumps over the ground, top down
    for (const dy of [...w.bumps].sort((a, b) => b - a)) {
      if ((await breakBlock(new Vec3(w.x, middle.y + dy, w.z), { allowWithoutHarvest: true })).ok) moved++;
    }
    // Stone, snow or the like in the ground: out, dirt in
    if (w.swap && count("dirt") > 0 && !(await breakBlock(new Vec3(w.x, middle.y, w.z), { allowWithoutHarvest: true })).ok) continue;
    // A dip (or the swapped cell): filled from the bottom up, not standing in it
    const from = w.swap ? 0 : 1 - w.fill;
    const feet = bot.entity.position.floored();
    if (feet.x === w.x && feet.z === w.z) await fieldWalk(new pf.goals.GoalInvert(new pf.goals.GoalNear(w.x, feet.y, w.z, 1)));
    for (let dy = from; dy <= 0; dy++) {
      if (count("dirt") === 0) break;
      if (levelCellAt(w.x, middle.y + dy, w.z)?.solid) continue;
      if ((await placeBlockResult("dirt", w.x, middle.y + dy, w.z, "bottom")).ok) moved++;
    }
  }
  const { pickupNearbyItems } = await import("../actions/pickup");
  await overGround(() => pickupNearbyItems(bot, 6));
  const left = work().length;
  if (moved > 0) console.log(`Farm: levelled the field at ${middle.x}, ${middle.z}, its fence ring and the path round it (${moved} blocks moved${left > 0 ? `, ${left} spots left` : ""}).`);
  return moved;
}

const count = (name: string): number => bot.inventory.items().filter((i) => i.name === name).reduce((n, i) => n + i.count, 0);

/**
 * Seeds to sow: what it carries (carrots, potatoes, beetroot, wheat), else
 * wheat seeds from the grass round about (broken by hand: about 1 in 8
 * drops a seed; the grass itself never drops without shears).
 */
async function getSeeds(): Promise<string | null> {
  const have = SEEDS.find((s) => count(s) >= 8);
  if (have) return have;
  await breakGrass(SEEDS_WANTED);
  return SEEDS.find((s) => count(s) > 0) ?? null;
}

/** Breaks the grass round about until it carries `wanted` wheat seeds (or there's none left near). */
export async function breakGrass(wanted: number): Promise<void> {
  const ids = ["short_grass", "grass", "tall_grass"].map((n) => bot.registry.blocksByName[n]?.id).filter((id): id is number => id !== undefined);
  const { breakBlock, withinReach } = await import("../core/primitives");
  const { pickupNearbyItems } = await import("../actions/pickup");
  let broken = 0;
  const done = new Set<string>();
  // The nearest grass from where it stands now, and every blade in reach
  // there, then on to the next nearest (owner: not one here, one there)
  for (let walks = 0; walks < GRASS_TRIES && count("wheat_seeds") < wanted && !isCommandCancelled(); walks++) {
    const near = bot
      .findBlocks({ matching: ids, maxDistance: 48, count: 64 })
      // (never the grass at the bottom of an open hole: it went down for seeds,
      // dug on into a cave and died there)
      .filter((p) => !done.has(p.toString()) && !downInAHole(p, (q) => bot.blockAt(new Vec3(q.x, q.y, q.z))?.boundingBox === "empty"))
      .sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position));
    const p = near[0];
    if (!p) break;
    done.add(p.toString());
    if (!withinReach(p) && !(await fieldWalk(new pf.goals.GoalNear(p.x, p.y, p.z, 2))).ok) continue;
    for (const q of near.filter((q) => withinReach(q))) {
      done.add(q.toString());
      if ((await breakBlock(q, { allowWithoutHarvest: true })).ok) broken++;
    }
    await pickupNearbyItems(bot, 3);
  }
  await pickupNearbyItems(bot, 6);
  console.log(`Farm: broke ${broken} grass for ${count("wheat_seeds")} wheat seeds.`);
}

/**
 * True when its next field has to wait ("not yet", never a failure: owner,
 * "Couldn't get my fields" every few minutes): a field it has isn't sown
 * all over, or there aren't the seeds for a whole new one. `owned`: carried
 * and in its chests. The first field doesn't wait (it gathers its seeds).
 */
export function nextFieldWaits(owned: (name: string) => number): boolean {
  const fields = myFarms();
  if (fields.length === 0) return false;
  if (farmedEnough()) return true;
  if (fields.some((f) => bareCells(f) > 1)) return true;
  return nextCrop(owned, fields.map((f) => f.seed)) === null;
}

/**
 * What its next field waits for (see nextFieldWaits): the cells not sown in
 * the fields it has, of those it can see, and the seeds it has and needs.
 */
export function nextFieldShort(owned: (name: string) => number): { bare: number; seeds: number; want: number } {
  const bare = myFarms().reduce((n, f) => {
    const here = bareCells(f, true);
    return here > 1 ? n + here : n;
  }, 0);
  const next = nextCrop(owned, myFarms().map((f) => f.seed)) ?? WHEAT;
  return { bare, seeds: seedsOf(next, owned), want: cellsFor(next) };
}

/**
 * Makes its farm: a hoe, seeds, the plot found, water poured in its middle,
 * the rest tilled and sown, and remembered. Done once; `tendFarm` keeps it.
 */
export async function makeFarm(): Promise<ActionResult> {
  if (myFarms().length >= FIELDS_WANTED) return ok();
  const { shelterLayout } = await import("../actions/building");
  const home = shelterLayout()?.start;
  if (!home) return fail("not_found", "no shelter to farm next to yet");
  if (!workingTime()) return fail("refused", "a mob attacked me tonight; fields wait for the morning");
  // The next field only once the ones it has are sown all over, and with the
  // seeds for a whole new one (owner: one field full, then the next from
  // its seeds)
  const fields = myFarms();
  const unfinished = fields.find((f) => bareCells(f) > 1);
  if (unfinished) return fail("not_found", `${unfinished.name} isn't sown all over yet`);
  const hoe = await ensureHoe();
  if (!hoe.ok) return hoe;
  let seed: string | null = null;
  const owned = await allSeeds();
  if (fields.length === 0) {
    seed = nextCrop(owned, [], true);
    if (!seed) {
      await gatherLocalCrops();
      seed = nextCrop(await allSeeds(), [], true) ?? (await getSeeds());
    }
  } else {
    seed = nextCrop(owned, fields.map((f) => f.seed));
    if (!seed) return fail("missing_items", `not enough seeds for a new field yet (${Math.max(...[...LOCAL, WHEAT].map((s) => seedsOf(s, owned)))}; the harvests bring more)`);
  }
  if (!seed) return fail("missing_items", "no seeds: no carrots, potatoes or beetroot, and the grass round here gave none");
  const plot = await findPlot(home);
  if (!plot) return fail("not_found", "no open ground by my shelter I can level for a field, not even 5 by 5");
  const { middle } = plot;
  const reserve = plot.half;
  const half = reserve;
  const n = myFarms().length + 1;
  report(`Making ${n === 1 ? "my first field" : `field ${n}`} (${2 * half + 1} by ${2 * half + 1}, ${STEMS[seed] ? "with free rows between" : "in rows with another crop between, where I have one"}) at ${middle.x}, ${middle.z}: ${seed.replace(/_/g, " ")}${count("water_bucket") > 0 ? ", water in the middle" : "; water in its middle once I have a bucket"}.`);
  if (!(await fieldWalk(new pf.goals.GoalNear(middle.x, middle.y + 1, middle.z, 2))).ok) return fail("unreachable", "I can't get to the field's spot");
  // A flat surface first, the whole ground kept for it and its fence's ring
  // (owner: flat with dirt, then the field on it, the fence on it too)
  await levelPlot(middle, reserve);
  // Then its water, if it has it (crops grow without it too, slower; the
  // middle gets it once it has a bucket): its buckets wait in its chests.
  // (poured first, on ground not yet level, it ran over the field and the
  // levelling filled its hole)
  await waterField(middle);
  await addPlace({ kind: "farm", name: n === 1 ? "my farm" : `my farm ${n}`, x: middle.x, y: middle.y, z: middle.z, details: { seed, half, reserve, ...(plot.clear ? { space: "wanted" } : {}) } });
  protectFields();
  const cells = sownCells(middle, seed, half).length;
  await seedsOnHand(seed, cells);
  // (and another crop for the rows between, from its chests: seedFor)
  const others = SEEDS.filter((s) => s !== seed);
  for (const other of STEMS[seed] ? [] : others) {
    if (others.some((s) => count(s) > 0) || isCommandCancelled()) break;
    await seedsOnHand(other, Math.ceil(cells / 2));
  }
  const sown = await sowPlot(middle, seed, half);
  await fenceField(middle, reserve);
  const made = myFarms().find((f) => f.x === middle.x && f.z === middle.z);
  if (!made) return fail("error", "I couldn't find the new field in my records");
  await clearRoundField(made, FIRST_CLEAR_MS);
  if (!sown.size) return fail("refused", "I couldn't till or sow the field");
  const crops = [...sown].map(([item, amount]) => {
    const crop = item.replace(/_seeds$/, "");
    return `${amount} ${crop} plant${amount === 1 ? "" : "s"}`;
  });
  report(`I planted ${new Intl.ListFormat("en").format(crops)} in field ${n}.`);
  return ok();
}

// How long it clears round a field: when it's made, and each time it's tended
const FIRST_CLEAR_MS = 5 * 60_000;
const CLEAR_MS = 2 * 60_000;
const CLEAR_TRIES = 2;
const ENOUGH_HEALTH = 12;

/** A field with its fence, as what's round it goes. */
const boxOf = (middle: P3, reserve: number): { x: number; y: number; z: number; width: number; depth: number; height: number } => {
  const out = reserve + 1;
  return { x: middle.x - out, y: middle.y, z: middle.z - out, width: 2 * out + 1, depth: 2 * out + 1, height: 2 };
};

/** True for a place in a field (it never stands there to clear round it: that tramples it). */
const inBox = (b: ReturnType<typeof boxOf>, p: P3): boolean => p.x >= b.x && p.x < b.x + b.width && p.z >= b.z && p.z < b.z + b.depth;

/** True when the clear space round a field here would go over where its mine's stairs are to be. */
const overMineWay = (middle: P3, half: number, way: ReturnType<typeof shelterExitWay>): boolean => {
  const out = half + 1 + SPACE;
  for (let dx = -out; dx <= out; dx++) for (let dz = -out; dz <= out; dz++) if (onMineWay({ x: middle.x + dx, z: middle.z + dz }, way)) return true;
  return false;
};

/** How many blocks there are to move for the clear space round a field here (a tree counts for several). */
function spaceCost(middle: P3, half: number): number {
  const seen = (p: P3): Seen => {
    const c = levelCellAt(p.x, p.y, p.z);
    if (!c) return null;
    if (/_(log|leaves)$/.test(c.name)) return "tree";
    if (/^(water|lava)$/.test(c.name)) return "liquid";
    return c.solid ? "ground" : "open";
  };
  const work = spaceWork(boxOf(middle, half), seen, 0);
  return work.empty.length + work.fill.length + work.trees.length;
}

/**
 * The clear space round a field made with one (the fields from before keep
 * what they have): as a house's, but with no steps cut past it. For `ms` at
 * most; the rest waits for the next time it's tended.
 */
async function clearRoundField(field: Field, ms: number): Promise<void> {
  if (field.space !== "wanted" || isCommandCancelled()) return;
  const until = Date.now() + ms;
  const goOn = (): boolean => !isCommandCancelled() && Date.now() < until && workingTime() && (bot.health ?? 0) >= ENOUGH_HEALTH;
  if (!goOn()) return;
  const box = boxOf(field, field.reserve);
  const beside = new pf.goals.GoalNear(field.x, field.y + 1, field.z, field.reserve + 3);
  const did = await makeSpace(box, goOn, async () => (await fieldWalk(beside)).ok, "field", 0, (p) => inBox(box, p));
  // Done, or as far as it can be: the rest doesn't go
  // (hurt, stopped, or attacked at night: another time; so too with some of it out of sight)
  const timeUp = Date.now() >= until;
  if (isCommandCancelled() || !workingTime() || (bot.health ?? 0) < ENOUGH_HEALTH || (!did && !timeUp)) return;
  const left = did?.left ?? 1;
  // (short of blocks to fill with: those may come)
  if (did && left > 0 && (did.moved > 0 || did.short)) return;
  const details = { seed: field.seed, half: field.half, reserve: field.reserve };
  const place = { kind: "farm" as const, name: field.name, x: field.x, y: field.y, z: field.z };
  // All its time, and nothing moved: a few times, then it's as far as it goes
  const tries = (field.spaceTries ?? 0) + 1;
  if (left > 0 && timeUp && tries < CLEAR_TRIES) return void (await addPlace({ ...place, details: { ...details, space: "wanted", spaceTries: tries } }));
  await addPlace({ ...place, details: { ...details, space: "made" } });
  protectFields();
  console.log(`Farm: ${SPACE} clear blocks round ${field.name}${left > 0 ? " (as far as it goes)" : ""}.`);
}

/** True for still water, not what runs off it. */
const isWaterSource = (p: Vec3): boolean => {
  const b = knownBlock(p);
  return b?.name === "water" && Number(b.getProperties()["level"] ?? 0) === 0;
};

// Further down than this it doesn't go for a field's water (a ravine's)
const WATER_DOWN = 8;
// How far from a field's middle its water can land when it's poured wrong
// (all over the field and its fence's ring: spills lay 5 off)
const SPILL = 5;

/** True while water it spilt lies over a field (a source over its ground). */
function spillLeft(middle: P3): boolean {
  for (let dy = 1; dy <= SPILL; dy++)
    for (let dx = -SPILL; dx <= SPILL; dx++)
      for (let dz = -SPILL; dz <= SPILL; dz++) if (isWaterSource(new Vec3(middle.x + dx, middle.y + dy, middle.z + dz))) return true;
  return false;
}

/** Takes up water poured over a field: it runs over the crops and washes them away. */
async function takeUpSpill(middle: P3): Promise<void> {
  const { equipItem, useHeldItemToward } = await import("../core/primitives");
  // (its buckets wait in its chests: with water spilt and none on it, the
  // water stayed over its field for good)
  if (!spillLeft(middle)) return;
  if (count("bucket") === 0) await (await import("./tripGear")).fromMyChests("bucket", 1);
  // (its one bucket was full of water: it skipped every spill, and said nothing)
  if (count("bucket") === 0) {
    const { acquire } = await import("./acquire");
    const { liveWorld } = await import("./world");
    const got = await acquire("bucket", 1, liveWorld);
    if (!got.ok) return console.log(`Farm: water lies over the field at ${middle.x}, ${middle.z}, and I have no empty bucket to take it up.`);
  }
  for (let dy = 1; dy <= SPILL; dy++)
    for (let dx = -SPILL; dx <= SPILL; dx++)
      for (let dz = -SPILL; dz <= SPILL; dz++) {
        const at = new Vec3(middle.x + dx, middle.y + dy, middle.z + dz);
        if (!isWaterSource(at) || count("bucket") === 0 || isCommandCancelled()) continue;
        if (!(await fieldWalk(new pf.goals.GoalNear(at.x, middle.y + 1, at.z, 1))).ok || !(await equipItem("bucket")).ok) continue;
        await useHeldItemToward(at.offset(0.5, 0.9, 0.5));
        await new Promise((r) => setTimeout(r, 600));
        console.log(`Farm: water over the field at ${at}: ${isWaterSource(at) ? "I couldn't take it up" : "taken up again"}.`);
      }
}

/** The field's middle dug out and its water poured in (from a water bucket it carries). True when there's water. */
async function waterField(middle: P3): Promise<boolean> {
  const mid = new Vec3(middle.x, middle.y, middle.z);
  await takeUpSpill(middle);
  if (isWaterSource(mid)) return true;
  // Never while what it spilt still lies over the field: it runs into the hole,
  // and what's poured lands on the crops again
  if (spillLeft(middle)) {
    console.log(`Farm: water still lies over the field at ${mid}; no more poured till it's taken up.`);
    return false;
  }
  if (Date.now() - (pourFailed.get(mid.toString()) ?? 0) < POUR_AGAIN_MS) return false;
  // An empty bucket is filled first, from water out in the open nearby (by
  // day: at night it doesn't go out for it); none at all: once it has one
  const { daylight } = await import("../core/daylight");
  // (its buckets wait in its chests: one comes out for the field)
  if (count("water_bucket") === 0 && count("bucket") === 0) {
    const { fromMyChests } = await import("./tripGear");
    if ((await fromMyChests("water_bucket", 1)) === 0) await fromMyChests("bucket", 1);
  }
  if (count("water_bucket") === 0 && count("bucket") > 0 && daylight()) {
    const { fillWater } = await import("./endgame/portal");
    const filled = await fillWater(true, WATER_DOWN);
    if (!filled.ok) console.log(`Farm: no water for the field's middle yet (${filled.detail ?? filled.reason}).`);
  }
  if (count("water_bucket") === 0) return false;
  // The hole must hold the water: solid ground under it (a cave below would drain it)
  if (knownBlock(mid.offset(0, -1, 0))?.boundingBox !== "block") return false;
  const { breakBlock, equipItem, useHeldItemToward } = await import("../core/primitives");
  if (!(await fieldWalk(new pf.goals.GoalNear(mid.x, mid.y + 1, mid.z, 2))).ok) return false;
  if (knownBlock(mid)?.boundingBox === "block" && !(await breakBlock(mid, { allowWithoutHarvest: true })).ok) return false;
  // From in the hole, straight down: from beside it the crops are in the
  // way, and the water lands on top of them
  // (never over blocks it puts down for that: they'd go on the crops)
  if (!(await overGround(() => pathing.withRules(AS_IT_STANDS, () => goTo(new pf.goals.GoalBlock(mid.x, mid.y, mid.z))))).ok) return false;
  if (!bot.entity.position.floored().equals(mid) || !(await equipItem("water_bucket")).ok) return false;
  await useHeldItemToward({ x: bot.entity.position.x, y: mid.y, z: bot.entity.position.z });
  await new Promise((r) => setTimeout(r, 500));
  const watered = isWaterSource(mid);
  if (watered) {
    console.log(`Farm: water in the middle of the field at ${mid}.`);
    return true;
  }
  // (what's there now, to see why; then what it spilt taken up again, and the
  // field left a while: tried at every harvest, it spilt water over its crops
  // each time)
  const said = (p: Vec3): string => {
    const b = knownBlock(p);
    return b ? `${b.name}${b.name === "water" ? ` ${b.getProperties()["level"]}` : ""}` : "?";
  };
  console.log(`Farm: the water didn't go into the middle of the field at ${mid} (there: ${said(mid)}, over it: ${said(mid.offset(0, 1, 0))}, under it: ${said(mid.offset(0, -1, 0))}; I'm at ${bot.entity.position}).`);
  pourFailed.set(mid.toString(), Date.now());
  await takeUpSpill(middle);
  return false;
}

// A field whose pour failed waits this long before the next
const POUR_AGAIN_MS = 30 * 60_000;
const pourFailed = new Map<string, number>();

/** The next cell in a ring can be across the field. Check the plant again after walking over. */
async function clearFieldPlant(over: Vec3): Promise<boolean> {
  const { breakBlock, withinReach } = await import("../core/primitives");
  if (!withinReach(over) && !(await fieldWalk(new pf.goals.GoalNear(over.x, over.y, over.z, 3))).ok) return false;
  const plant = knownBlock(over);
  if (!plant || isCommandCancelled()) return false;
  if (plant.name === "air") return true;
  if (!CLEARABLE.test(plant.name)) return false;
  const cleared = await breakBlock(over, { allowWithoutHarvest: true });
  return cleared.ok && knownBlock(over)?.name === "air";
}

/** Takes the plants off the free rows between its stems: a melon or a pumpkin only comes where there's nothing. */
async function clearFreeRows(middle: P3, seed: string, half: number): Promise<void> {
  const sown = new Set(sownCells(middle, seed, half).map((p) => `${p.x},${p.z}`));
  for (const cell of sowOrder(middle, half)) {
    const over = new Vec3(cell.x, cell.y + 1, cell.z);
    if (sown.has(`${cell.x},${cell.z}`) || !CLEARABLE.test(knownBlock(over)?.name ?? "")) continue;
    if (isCommandCancelled()) return;
    await clearFieldPlant(over);
  }
}

/** Tills and sows the free cells of the plot and counts successful plantings by seed. */
async function sowPlot(middle: P3, seed: string, half = FARM_HALF): Promise<Map<string, number>> {
  // (but for a stem, in its rows: seedFor)
  const pick = (cell: P3): string | null => (STEMS[seed] ? (count(seed) > 0 ? seed : null) : seedFor(seed, cell, middle, (s) => count(s) > 0));
  const { tillAndSow } = await import("../actions/farming");
  if (STEMS[seed]) await clearFreeRows(middle, seed, half);
  const sown = new Map<string, number>();
  // No hoe: only farmland already tilled is sown (game test: 80 "can't till, no hoe")
  const hoe = bot.inventory.items().some((i) => i.name.endsWith("_hoe"));
  for (const cell of sownCells(middle, seed, half)) {
    if (isCommandCancelled()) return sown;
    const what = pick(cell);
    if (!what) return sown;
    const g = new Vec3(cell.x, cell.y, cell.z);
    const ground = knownBlock(g)?.name;
    if (!ground || (!DIRT.test(ground) && ground !== "dirt_path")) continue;
    if (!hoe && ground !== "farmland") continue;
    const over = knownBlock(g.offset(0, 1, 0));
    if (!over) continue;
    if (over.name !== "air" && (!CLEARABLE.test(over.name) || !(await clearFieldPlant(over.position)))) continue;
    if (await tillAndSow(g.x, g.y, g.z, what)) sown.set(what, (sown.get(what) ?? 0) + 1);
  }
  return sown;
}

/** Its torches round the plot, those it has (a missing one put back when tended). How many it placed. */
/**
 * The fence round a field: every cell of the ring just outside the ground
 * kept for it but its two openings, one block each: its gate, the middle of
 * the side facing home, and its way out the back, the middle of the side
 * across from it. Columns only (x, z). Pure.
 */
export function fenceRing(middle: P3, reserve: number, home: { x: number; z: number }): { posts: Array<{ x: number; z: number }>; gate: { x: number; z: number }; back: { x: number; z: number } } {
  const d = reserve + 1;
  const posts: Array<{ x: number; z: number }> = [];
  for (let dx = -d; dx <= d; dx++) for (let dz = -d; dz <= d; dz++) if (Math.max(Math.abs(dx), Math.abs(dz)) === d) posts.push({ x: middle.x + dx, z: middle.z + dz });
  // The side facing home: the axis home is farther along
  const ax = home.x - middle.x;
  const az = home.z - middle.z;
  const gate = Math.abs(ax) >= Math.abs(az) ? { x: middle.x + Math.sign(ax || 1) * d, z: middle.z } : { x: middle.x, z: middle.z + Math.sign(az) * d };
  const back = { x: 2 * middle.x - gate.x, z: 2 * middle.z - gate.z };
  const opening = (p: { x: number; z: number }): boolean => (p.x === gate.x && p.z === gate.z) || (p.x === back.x && p.z === back.z);
  return { posts: posts.filter((p) => !opening(p)), gate, back };
}

/** A few leftover planks can be a different wood from all the logs in the bag. */
async function fenceWood(posts: number): Promise<string | null> {
  const { planCraft } = await import("../actions/craftPlanner");
  const kinds = new Set<string>();
  for (const { name } of bot.inventory.items()) {
    if (name.endsWith("_fence") && name !== "nether_brick_fence") {
      if (count(name) >= posts) return name;
      kinds.add(name);
    }
    const planks = catalog().isPlanks(name) ? name : catalog().planksFor(name);
    if (planks) kinds.add(planks.replace(/_planks$/, "_fence"));
  }
  let best: string | null = null;
  let least = Infinity;
  for (const fence of kinds) {
    const missing = planCraft(fence, posts).missing.reduce((n, item) => n + item.count, 0);
    if (missing < least) {
      best = fence;
      least = missing;
      if (missing === 0) break;
    }
  }
  return best;
}

/** The cell over the ground in a column near `y`, where a post stands (null: none, or something in the way). */
function postCell(x: number, z: number, y: number): Vec3 | null {
  for (let yy = y + 2; yy >= y - 2; yy--) {
    const at = new Vec3(x, yy, z);
    const here = knownBlock(at);
    const below = knownBlock(at.offset(0, -1, 0));
    if (!here || !below) continue;
    const open = here.name === "air" || CLEARABLE.test(here.name) || /_fence(_gate)?$/.test(here.name) || here.name === "torch";
    if (open && below.boundingBox === "block" && !/_fence(_gate)?$/.test(below.name)) return at;
  }
  return null;
}

/**
 * Fences its field in (owner: mobs walked on it; fences round it and torches
 * on top of them): posts all round the ground kept for it, an opening (no
 * gate: it couldn't get through one) on the side facing home, torches on
 * the corner and middle posts. What's missing
 * is put up when it tends the field. How many blocks it placed.
 */
async function fenceField(middle: P3, reserve: number): Promise<number> {
  const home = shelter();
  if (!home) return lightFarm(middle, reserve);
  const { posts, gate, back } = fenceRing(middle, reserve, home);
  const cells = posts.map((p) => postCell(p.x, p.z, middle.y + 1)).filter((c): c is Vec3 => c !== null);
  const missing = cells.filter((c) => !/_fence$/.test(knownBlock(c)?.name ?? ""));
  const fence = missing.length ? await fenceWood(missing.length) : null;
  const { acquire } = await import("./acquire");
  const { liveWorld } = await import("./world");
  if (fence && count(fence) < missing.length) await acquire(fence, missing.length, liveWorld);
  const openings = [gate, back].map((o) => postCell(o.x, o.z, middle.y + 1)).filter((c): c is Vec3 => c !== null);
  const { placeBlockResult } = await import("../actions/blockPlacing");
  const { breakBlock } = await import("../core/primitives");
  let placed = 0;
  const put = async (name: string, at: Vec3): Promise<void> => {
    if (count(name) === 0 || isCommandCancelled()) return;
    if (!(await fieldWalk(new pf.goals.GoalNear(at.x, at.y, at.z, 3))).ok) return;
    const there = knownBlock(at);
    // A torch standing where the post goes (put down before the fence) is
    // taken up: the post goes there and the torch goes back on top of it
    if (there && (CLEARABLE.test(there.name) || /torch$/.test(there.name))) await breakBlock(at, { allowWithoutHarvest: true });
    if ((await placeBlockResult(name, at.x, at.y, at.z, "bottom")).ok) placed++;
  };
  if (fence) for (const c of missing) await put(fence, c);
  // No gates (the bot couldn't get through one): two openings, in front and
  // at the back; a gate or a fence post from before where one goes is taken out
  for (const cell of openings) {
    if (isCommandCancelled() || !/_fence(_gate)?$/.test(knownBlock(cell)?.name ?? "")) continue;
    await fieldWalk(new pf.goals.GoalNear(cell.x, cell.y, cell.z, 3));
    if ((await breakBlock(cell)).ok) {
      const { pickupNearbyItems } = await import("../actions/pickup");
      await pickupNearbyItems(bot, 4);
      console.log(`Farm: an opening in the fence of the field at ${middle.x}, ${middle.z}, at ${cell.x}, ${cell.z}.`);
    }
  }
  if (placed > 0) console.log(`Farm: ${placed} fence posts round the field at ${middle.x}, ${middle.z}.`);
  return placed + (await lightFarm(middle, reserve));
}

/**
 * Its torches round the plot, on top of the fence posts there, never on the
 * ground in a post's place; a missing one is put back when it's tended. How
 * many it placed.
 */
async function lightFarm(middle: P3, half = FARM_HALF): Promise<number> {
  // Torches made for the spots still dark (owner: "the torches please";
  // with none on it, its field stayed dark)
  // Only on top of a fence post, never in a post's place on the ground: a
  // torch there kept the post out and left a gap in the fence
  const dark = torchSpots(middle, half).filter((spot) => {
    const post = postCell(spot.x, spot.z, spot.y);
    if (!post || !/_fence$/.test(knownBlock(post)?.name ?? "")) return false;
    return knownBlock(post.offset(0, 1, 0))?.name !== "torch";
  }).length;
  // (from coal or torches it has, at hand or in its chests; never a trip to its mine for them)
  const { storedInReach } = await import("../actions/storage");
  const fuel = ["coal", "charcoal", "torch"].some((n) => count(n) > 0 || storedInReach(n) > 0);
  if (dark > count("torch") && fuel) {
    const { acquire } = await import("./acquire");
    const { liveWorld } = await import("./world");
    await acquire("torch", dark, liveWorld);
  }
  if (count("torch") === 0) return 0;
  const { placeBlockResult } = await import("../actions/blockPlacing");
  let placed = 0;
  for (const spot of torchSpots(middle, half)) {
    if (count("torch") === 0 || isCommandCancelled()) break;
    const post = postCell(spot.x, spot.z, spot.y);
    // On top of the post only (no post yet: it waits for the fence)
    if (!post || !/_fence$/.test(knownBlock(post)?.name ?? "")) continue;
    const at = post.offset(0, 1, 0);
    const here = knownBlock(at);
    if (here?.name === "torch") continue;
    if (here && here.name !== "air" && !CLEARABLE.test(here.name)) continue;
    if (!(await fieldWalk(new pf.goals.GoalNear(at.x, at.y, at.z, 3))).ok) continue;
    if (here && CLEARABLE.test(here.name)) {
      const { breakBlock } = await import("../core/primitives");
      await breakBlock(at, { allowWithoutHarvest: true });
    }
    if ((await placeBlockResult("torch", at.x, at.y, at.z, "post")).ok) placed++;
  }
  if (placed > 0) console.log(`Farm: ${placed} torches round the plot.`);
  return placed;
}

/** Cells of a field not sown yet (no crop on them; the middle's water hole aside); `seen`: not the ones out of sight. */
function bareCells(f: Field, seen = false): number {
  return sownCells(f, f.seed, f.half).filter((c) => {
    const over = knownBlock(new Vec3(c.x, c.y + 1, c.z));
    if (over === null) return !seen;
    if (over.name !== "air" && !CLEARABLE.test(over.name)) return false;
    return !growsOnFarmland(knownBlock(c)?.name ?? "");
  }).length;
}

// With enough wheat, on it and in all its chests (core/limits), it takes no
// more of it; with enough bread too it stops farming.
// Fewer loaves than this, it doesn't go and bake for them alone (nor farm on)
export const BAKE_AT_LEAST = 16;

/** How many loaves it's short of that. Pure. */
export const breadShort = (bread: number): number => Math.max(0, STOP_COLLECTING.bread - bread);

/** Its bread, on it and in all its chests. */
const breadOwned = (): number => count("bread") + storedOwn("bread");

/** Its wheat, on it and in all its chests. */
const wheatOwned = (): number => count("wheat") + storedOwn("wheat");

/** True when it takes no more wheat (short of bread, it bakes it from what it has first). */
export const enoughWheat = (): boolean => wheatOwned() >= STOP_COLLECTING.wheat;

/** True with its bread and its wheat full: it stops farming. Pure. */
export const stopsFarming = (bread: number, wheat: number): boolean => wheat >= STOP_COLLECTING.wheat && breadShort(bread) < BAKE_AT_LEAST;

/** The same, for what it has now. */
export const farmedEnough = (): boolean => stopsFarming(breadOwned(), wheatOwned());

/** True with all it keeps of what a stem gives, on it and in its chests: those stay standing. */
const enoughOf = ({ gives, enough }: Stem): boolean => count(gives) + storedOwn(gives) >= enough;

// Crops eaten as they are, or baked, by what they give: each stops at what it keeps of it (KEEP.food)
const FOOD_CROPS: Record<string, string> = { potatoes: "potato", carrots: "carrot", beetroots: "beetroot" };

/** True with all it keeps of what a food crop gives, on it and in its chests. */
const cropFull = (crop: string): boolean => {
  const item = FOOD_CROPS[crop];
  return item !== undefined && count(item) + storedOwn(item) >= KEEP.food[item]!;
};

/** True with nothing more wanted of any of its fields. */
export const fieldsRest = (): boolean => farmedEnough() && myFarms().every((f) => !STEMS[f.seed] || enoughOf(STEMS[f.seed]!));

/**
 * True for a ripe crop left standing: it has enough of what that gives
 * (unless it's `hungry`). What else still grows in a field that's for a
 * crop with a stem never is: it makes room for that.
 */
function leftToStand(field: Field, crop: string, hungry: boolean): boolean {
  if (hungry) return false;
  const stem = Object.values(STEMS).find((st) => st.crop === crop);
  if (stem) return enoughOf(stem);
  if (STEMS[field.seed]) return false;
  return farmedEnough() || (crop === "wheat" && enoughWheat()) || cropFull(crop);
}

/**
 * A field of wheat that isn't its first, for melons from now on: once it
 * has the seeds for all its stems on it. The wheat is harvested as it
 * ripens, and stems go in its place.
 */
async function toMelons(field: Field): Promise<Field> {
  const want = sownCells(field, MELON, field.half).length;
  if (field.seed !== WHEAT || !enoughFor(MELON, await allSeeds(), field.half)) return field;
  await seedsOnHand(MELON, want);
  if (count(MELON) < want || isCommandCancelled()) return field;
  const { name, x, y, z, half, reserve, space, spaceTries } = field;
  await addPlace({ kind: "farm", name, x, y, z, details: { seed: MELON, half, reserve, ...(space ? { space } : {}), ...(spaceTries ? { spaceTries } : {}) } });
  report(`My field at ${x}, ${z} is for melons from now on: ${want} stems, as its wheat is harvested.`);
  return { ...field, seed: MELON };
}

/** How many loaves it's short of that it has the wheat for. */
export const breadToBake = (): number => Math.min(breadShort(breadOwned()), Math.floor(wheatOwned() / 3));

/** True with clear space still to be made round one of its fields (that's done whatever it has to eat). */
export const spaceWanted = (): boolean => myFarms().some((f) => f.space === "wanted");

// Trips to its chests for the wheat for one go
const WHEAT_TRIPS = 4;

/**
 * Bakes the bread it's short of, from the wheat on it and in its chests (3
 * each). `hungry`: at least all of what it carries. How many loaves.
 */
export async function bakeBread(hungry = false): Promise<number> {
  const short = 3 * breadShort(breadOwned());
  const want = hungry ? Math.max(short, count("wheat")) : short;
  if (want < 3) return 0;
  const { storedInReach, takeItems } = await import("../actions/storage");
  for (let trip = 0; trip < WHEAT_TRIPS && count("wheat") < want && storedInReach("wheat") > 0 && !isCommandCancelled(); trip++) {
    const before = count("wheat");
    await takeItems([{ name: "wheat", count: want - before }], true);
    if (count("wheat") <= before) break;
  }
  const loaves = Math.floor(Math.min(count("wheat"), want) / 3);
  if (loaves === 0 || isCommandCancelled()) return 0;
  const { acquire } = await import("./acquire");
  const { liveWorld } = await import("./world");
  const had = count("bread");
  const baked = await acquire("bread", had + loaves, liveWorld);
  console.log(baked.ok ? `Farm: baked ${loaves} bread.` : `Farm: couldn't bake all of ${loaves} bread (${describeFailure(baked)}).`);
  return Math.max(0, count("bread") - had);
}

/** Harvest just the wheat for a trip, without changing the fields or clearing land. */
export async function harvestTripWheat(wanted: number): Promise<void> {
  const { harvestCrops } = await import("../actions/farming");
  const enough = () => count("wheat") >= wanted || enoughWheat() || isCommandCancelled();
  for (const farm of myFarms()) {
    if (enough()) break;
    if (STEMS[farm.seed]) continue;
    const point = new Vec3(farm.x, farm.y + 1, farm.z);
    const only = ["wheat"];
    const maxDistance = farm.half + 2;
    if (!findRipeCrops(maxDistance, only, point).length) continue;
    if (!(await fieldWalk(new pf.goals.GoalNear(point.x, point.y, point.z, 4))).ok) continue;
    const before = count("wheat");
    await harvestCrops({
      point, only, maxDistance, enough,
      replant: (p) => p.y >= point.y,
      seedAt: (p) => seedFor(farm.seed, p, farm, (s) => count(s) > 0),
    });
    console.log(`Farm: gathered ${count("wheat") - before} wheat for the trip, carrying ${count("wheat")} of ${wanted}.`);
  }
}

/** Ripe crops on its farm it would harvest now; `hungry`: all of them, however much bread and wheat it has. */
export function farmRipe(hungry = false): number {
  if (!hungry && fieldsRest()) return 0;
  // (not one it may not break: water beside it, spilt over its field, would
  // flow in; counted, it sent it out to harvest every 3 minutes for nothing)
  const look = (x: number, y: number, z: number): string | null => knownBlock(new Vec3(x, y, z))?.name ?? null;
  return myFarms().reduce((n, f) => n + findRipeCrops(f.half + 2, null, new Vec3(f.x, f.y + 1, f.z)).filter((b) => !leftToStand(f, b.name, hungry) && !liquidBehind(b.position, look)).length, 0);
}

/**
 * Looks after its farm: harvests what's ripe (replanting), sows any bare
 * farmland, bakes the wheat into bread, then clears round its fields. With
 * enough wheat, potatoes or carrots, those stay standing, with enough bread
 * and wheat all of it does, unless it's `hungry` (its chests gave it nothing
 * to eat).
 * How many crops it harvested.
 */
/**
 * True for a field begun under a river's level: still water lies over several
 * of its cells (water spilt from its own bucket is one source and what runs
 * from it, which takeUpSpill takes up).
 */
function drowned(f: Field): boolean {
  let still = 0;
  for (let dx = -f.half; dx <= f.half; dx++) {
    for (let dz = -f.half; dz <= f.half; dz++) {
      const over = knownBlock(new Vec3(f.x + dx, f.y + 1, f.z + dz));
      if (over === null) return false;
      if (WATER.test(over.name) && Number(over.getProperties()?.["level"] ?? 0) === 0) still++;
    }
  }
  return still >= DROWNED_CELLS;
}
const DROWNED_CELLS = 5;

export async function tendFarm(hungry = false): Promise<number> {
  let harvested = 0;
  for (const [i, made] of myFarms().entries()) {
    if (isCommandCancelled()) break;
    // A harvest can start far from home after another errand. Get back
    // by land or boat before trying the short walks through the gates.
    const at = new Vec3(made.x, made.y + 1, made.z);
    if (bot.entity.position.distanceTo(at) > LONG_TRIP_BLOCKS) {
      const { goToKnown } = await import("../actions/goToKnown");
      const trip = await goToKnown(at, false, true);
      if (!trip.ok) {
        console.log(`Farm: couldn't get back to the fields: ${describeFailure(trip)}.`);
        return harvested;
      }
    }
    // One begun under the river's level is given up: another is made on dry ground
    if (drowned(made)) {
      const { forgetPlaces } = await import("../managers/persistenceManager");
      await forgetPlaces((p) => p.kind === "farm" && p.x === made.x && p.y === made.y && p.z === made.z);
      protectFields();
      report(`My field at ${made.x}, ${made.z} lies under water: I'm giving it up and making another on dry ground.`);
      continue;
    }
    const farm = i > 0 && !hungry ? await toMelons(made) : made;
    const stem = STEMS[farm.seed] ?? null;
    const field = new Vec3(farm.x, farm.y + 1, farm.z);
    // (melons and pumpkins can stand in the way in: from outside its fence is near enough)
    if (!(await fieldWalk(new pf.goals.GoalNear(field.x, field.y, field.z, stem ? farm.reserve + 3 : 4))).ok) continue;
    // Harvest a lower row before filling the dip. Sow it at the new
    // height in sowPlot, or the new crop would block the repair again.
    const { harvestCrops } = await import("../actions/farming");
    const inPlot = (p: Vec3): boolean => Math.max(Math.abs(p.x - farm.x), Math.abs(p.z - farm.z)) <= farm.half;
    const seedAt = (p: Vec3): string | null => inPlot(p) ? seedFor(farm.seed, p, farm, (s) => count(s) > 0) : null;
    const replant = (p: Vec3): boolean => !stem && (!inPlot(p) || p.y >= field.y);
    harvested += await harvestCrops({ maxDistance: farm.half + 2, point: field, replant, seedAt, leave: (crop) => leftToStand(farm, crop, hungry) });
    if (isCommandCancelled()) break;
    // Checked and mended like its shelter (owner: a creeper can blow a
    // crater in it): the ground made flat again, dirt in the holes
    // (not while starving: the harvest first, game test)
    const mended = (bot.food ?? 20) > 6 ? await levelPlot(farm, farm.reserve, stem) : 0;
    if (mended > 0) chatter(`Mended my field at ${farm.x}, ${farm.z}: ${mended} block${mended === 1 ? "" : "s"} put right.`, "farm");
    // Bare farmland sown again, and the plot grown outward with the seeds the
    // harvest gave; none left and the field bare: seeds from the grass round
    // about (game test: a field stood as grass, nothing sown, for an hour)
    const bare = bareCells(farm);
    if (bare > 0) {
      // Its hoe (lost in a death, it sowed nothing for hours) and its seeds from the chests
      await ensureHoe();
      for (const s of stem ? [farm.seed] : SEEDS) if (count(s) < bare) await seedsOnHand(s, bare);
    }
    if (!stem && !SEEDS.some((s) => count(s) > 0) && bare > 0 && (bot.food ?? 20) > 6) await getSeeds();
    // (its own crop and another in rows: seedFor)
    if (stem || SEEDS.some((s) => count(s) > 0)) await sowPlot(farm, farm.seed, farm.half);
    // Every cell of it sown and seeds over: a ring wider (owner: 5x5, then 7x7, then 9x9)
    const grown = nextHalf(farm.half, farm.reserve, bareCells(farm));
    if (grown > farm.half && SEEDS.some((s2) => count(s2) > 0)) {
      await addPlace({ kind: "farm", name: farm.name, x: farm.x, y: farm.y, z: farm.z, details: { seed: farm.seed, half: grown, reserve: farm.reserve, ...(farm.space ? { space: farm.space } : {}) } });
      console.log(`Farm: ${farm.name} grows to ${2 * grown + 1} by ${2 * grown + 1}.`);
      await sowPlot(farm, farm.seed, grown);
    }
    await fenceField(farm, farm.reserve);
    // Its water, once it has a bucket of it (owner)
    await waterField(farm);
  }
  if (!isCommandCancelled()) await bakeBread(hungry);
  // Only then: for that it may empty its bag, and the wheat would be gone
  if (!hungry) for (const farm of myFarms()) if ((bot.food ?? 20) > 6) await clearRoundField(farm, CLEAR_MS);
  if (harvested > 0) report(`Harvested ${harvested} crops from my fields.`);
  return harvested;
}
