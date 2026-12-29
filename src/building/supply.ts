// Path: src/building/supply.ts
// A house's materials: what there is to build with (its own needs aside) and
// what's about to be found, for the architect; and then, a load at a time,
// what the next pieces take: out of its chests, gathered (the wood the house
// is made of, sand, flowers), smelted and crafted in order.

import { Vec3 } from "vec3";
import { gathering } from "../core/stockLimits";
import { bot } from "../core/body";
import { catalog } from "../core/catalog";
import { isCommandCancelled } from "../core/commandContext";
import { GROWS_BACK } from "../core/growth";
import { carried, syncInventory } from "../core/primitives";
import { describeFailure, type Failed } from "../core/result";
import { gameDay } from "../planner/diary";
import { isChestAt, loadChests, type KnownChest } from "../core/session";
import { craftNow } from "../actions/craftPlanner";
import { knownAnimals } from "../actions/hunting";
import { ownChest, storedNear, takeItems } from "../actions/storage";
import { currentDimension } from "../actions/perception";
import { acquire } from "../skills/acquire";
import { shelter } from "../skills/capabilities";
import { myMine } from "../skills/mine";
import { colourable, dye, type Stores } from "../skills/dyeing";
import { liveWorld } from "../skills/world";
import { billFor, recipesOf, type Bill, type RecipeOf, type Supplies } from "./materials";
import { depotStock, fromDepot } from "./depot";
import { cutGrowth, lookRound, takeGround } from "./land";
import { cutLeaves, cutLeavesNear, isLeaves, shearsAtHand } from "./leaves";
import { takeFromGround } from "./onGround";
import { kindOf, type P3 } from "./pieces";

// What it keeps for itself, whatever it builds
const KEEP: Record<string, number> = { dirt: 64, cobblestone: 256, cobbled_deepslate: 192, coal: 128, iron_ingot: 32 };
const KEEP_LOGS = 20;
// Other things it may build with that aren't blocks of a house themselves
const PARTS = /^(coal|iron_ingot|(red_)?sand|clay_ball|bamboo|raw_copper|copper_ingot|lapis_lazuli|snowball|[a-z_]+_dye|[a-z_]+_wool|dandelion|poppy|blue_orchid|allium|azure_bluet|[a-z]+_tulip|oxeye_daisy|cornflower|lily_of_the_valley)$/;
// What's never offered: finished furniture it uses, and odd bits
const NOT_OFFERED = /^(torch|chest|furnace|crafting_table|ladder|[a-z_]+_(bed|door|fence|fence_gate|trapdoor))$/;

const tally = (into: Map<string, number>, name: string, n: number): void => void into.set(name, (into.get(name) ?? 0) + n);

/** Its bag and its own stores in this dimension, including the mine floors. */
export function everything(): { all: Map<string, number>; far: Map<string, number> } {
  const all = new Map<string, number>();
  const far = new Map<string, number>();
  const home = shelter();
  const dimension = currentDimension();
  for (const c of loadChests().filter(c => c.dimension === dimension && ownChest(c)))
    for (const [name, n] of Object.entries(c.contents ?? {})) {
      tally(all, name, n);
      if (home && c.y < home.y - 10) tally(far, name, n);
    }
  for (const i of bot.inventory.items()) tally(all, i.name, i.count);
  return { all, far };
}

/** True for what a house can be built with, or made of. Pure. */
export const usable = (name: string): boolean => !NOT_OFFERED.test(name) && (kindOf(name) !== null || PARTS.test(name));

/** What of all that a house may be built with. Pure. */
export function offered(all: Map<string, number>, isLog: (name: string) => boolean): Map<string, number> {
  const out = new Map<string, number>();
  let logs = [...all].filter(([name]) => isLog(name)).reduce((n, [, k]) => n + k, 0) - KEEP_LOGS;
  for (const [name, n] of all) {
    if (!usable(name)) continue;
    let k = n - (KEEP[name] ?? 0);
    if (isLog(name)) {
      k = Math.min(n, Math.max(0, logs));
      logs -= k;
    }
    if (k > 0) out.set(name, k);
  }
  const wool = [...out].filter(([name]) => name.endsWith("_wool")).reduce((n, [, k]) => n + k, 0);
  if (wool > 0) out.set("wool", wool);
  return out;
}

const SIGHT = 64;
const MOST_LOGS = 128;
// Leaves for hedges and bushes, of one kind of tree, at most
const MOST_LEAVES = 48;
const FLOWERS = ["dandelion", "poppy", "blue_orchid", "allium", "azure_bluet", "red_tulip", "orange_tulip", "white_tulip", "pink_tulip", "oxeye_daisy", "cornflower", "lily_of_the_valley"];
// Coal it mines for a house, at most
const MINED_COAL = 48;
/** Smelts for a house, at most (a furnace does about 360 an hour, and it shares them out between three). */
const MOST_SMELTS = 256;

/** What can be found round where it stands, and how much of it, with what its `land` has (building/land). */
function findsHere(land: Map<string, number>): Map<string, number> {
  const out = new Map(land);
  const count = (names: string[], most: number): Map<string, number> => {
    const ids = names.map((n) => bot.registry.blocksByName[n]?.id).filter((id): id is number => id !== undefined);
    const seen = new Map<string, number>();
    for (const p of bot.findBlocks({ matching: ids, maxDistance: SIGHT, count: most })) tally(seen, bot.blockAt(p)?.name ?? "", 1);
    return seen;
  };
  const home = shelter();
  const logs = new Map<string, number>();
  for (const p of bot.findBlocks({ matching: (b) => catalog().isTreeLog(b.name), maxDistance: SIGHT, count: 600 })) {
    if (home && p.y < home.y - 8) continue; // a mineshaft's
    tally(logs, bot.blockAt(p)?.name ?? "", 1);
  }
  // (not every tree can be got to, and there are more further on)
  for (const [name, n] of logs) if (n >= 12) out.set(name, Math.min(MOST_LOGS, n));
  for (const [name, n] of count(FLOWERS, 200)) if (n >= 2) out.set(name, Math.min(12, n));
  // Leaves of the trees round there, with shears to cut them (or the iron for a pair): by hand a leaf drops nothing
  if (shearsAtHand(everything().all)) {
    const leaves = Object.keys(bot.registry.blocksByName).filter(isLeaves);
    for (const [name, n] of count(leaves, 300)) if (n >= 24) out.set(name, MOST_LEAVES);
  }
  // (no clay: what shows of it is mostly under water, where it can't dig; bricks come only from the clay it has)
  // For paintings and carpets: one from each sheep close by
  const sheep = knownAnimals(SIGHT).filter((a) => a.name === "sheep").length;
  if (sheep > 0) out.set("wool", Math.min(7, sheep));
  // For its torches (a big house takes a lot of them)
  if (myMine()) out.set("coal", MINED_COAL);
  return out;
}

/** What there is to build with now, as the architect is told. */
export function suppliesNow(land: Map<string, number>): { supplies: Supplies; far: Map<string, number>; wood: string } {
  const { all, far } = everything();
  const stock = offered(all, (n) => catalog().isLog(n));
  const finds = findsHere(land);
  // The wood there's most of makes its chests and tables
  const woods = [...new Set([...stock.keys(), ...finds.keys()])].filter((n) => /^[a-z_]+_log$/.test(n));
  const most = (n: string): number => (stock.get(n) ?? 0) + (finds.get(n) ?? 0);
  const wood = (woods.sort((a, b) => most(b) - most(a))[0] ?? "oak_log").replace(/_log$/, "");
  // A coal smelts 8 (half of what it mines is for torches)
  const smelts = Math.min(MOST_SMELTS, 8 * ((stock.get("coal") ?? 0) + Math.floor((finds.get("coal") ?? 0) / 2)));
  return { supplies: { stock, finds, smelts }, far, wood };
}

export function recipes(wood: string): RecipeOf {
  const recipeOf = recipesOf(bot.registry as unknown as Parameters<typeof recipesOf>[0], wood);
  // A painting's wool can be any colour: the one it has most of
  const cache = new Map<string, ReturnType<RecipeOf>>();
  return (item) => {
    if (!cache.has(item)) cache.set(item, item === "painting" ? { makes: 1, takes: { stick: 8, [woolThereIs()]: 1 } } : recipeOf(item));
    return cache.get(item)!;
  };
}

function woolThereIs(): string {
  const wool = [...everything().all].filter(([name, n]) => name.endsWith("_wool") && n > 0).sort((a, b) => b[1] - a[1]);
  return wool[0]?.[0] ?? "white_wool";
}

// --- A load of materials ---------------------------------------------------------------

const HOME_CHESTS = 96;
// ... and all of them, its mine's floors' too, for what its ground doesn't give
const ALL_CHESTS = 256;
// A few more than a load takes: a craft makes a whole batch each time, and
// what one took too many of, the next was short of
const spare = (item: string): number => (/_log$/.test(item) ? 2 : /^(cobblestone|cobbled_deepslate|stone|andesite|diorite|granite|tuff)$/.test(item) ? 8 : 0);
// This many go through the furnace while it waits; more are made in the background
const SMELT_HERE = 16;

/** True for a chest within `within` of `from`, or of home: a site further off than that still builds from home's chests. */
function closeBy(c: P3, from: Vec3, within: number): boolean {
  const at = new Vec3(c.x, c.y, c.z);
  const home = shelter();
  return from.distanceTo(at) <= within || (home !== null && at.distanceTo(new Vec3(home.x, home.y, home.z)) <= within);
}

/** The chests of its store by the house it builds (building/depot); none without one. */
let depot: P3[] = [];
export function useDepot(chests: P3[]): void {
  depot = chests;
}
/** A trip to fill the store must leave both halves of its own chests alone. */
const elsewhere = (c: KnownChest): boolean => !depot.some((p) => isChestAt(c, { ...p, dimension: c.dimension }));

/** Takes up to `n` more of an item out of its chests, from one after another; `within`: how far off they may be. `toDepot`: not out of its store. */
export async function fromChests(item: string, n: number, within: number, toDepot = false, notDeep = true, topUpTo = 0): Promise<number> {
  const had = carried(item);
  // Fill the same stack for later layers if the chest has enough. Only
  // the current layer can send it on to another chest.
  const stack = bot.registry.itemsByName[item]?.stackSize ?? 64;
  const target = Math.max(had + n, Math.min(topUpTo, Math.ceil((had + n) / stack) * stack));
  const which = (c: KnownChest): boolean => closeBy(c, bot.entity.position, within) && (!toDepot || elsewhere(c)) && (!notDeep || !isDeep(c));
  for (let tries = 0; tries < 8 && carried(item) < had + n && !isCommandCancelled(); tries++) {
    // (home's chests may be further than `within` from where it stands)
    const home = shelter();
    const reach = within + (home ? bot.entity.position.distanceTo(new Vec3(home.x, home.y, home.z)) : 0);
    if (storedNear(item, reach, which) <= 0) break;
    const before = carried(item);
    const took = await takeItems([{ name: item, count: target - before }], true, undefined, reach, false, loadChests().filter((c) => !which(c)).map((c) => new Vec3(c.x, c.y, c.z)));
    if (!took || took.full || (carried(item) <= before && took.taken.size === 0)) break;
  }
  return carried(item) - had;
}

/** Its chests near home, never the deep ones in its mine, for dyeing. */
const homeStores: Stores = {
  stored: (item) => storedNear(item, HOME_CHESTS, (c) => !isDeep(c)),
  fetch: (item, n) => fromChests(item, n, HOME_CHESTS, false, true),
};

// What the ground is made of in one biome or another
const GROUND = /^(dirt|(red_)?sand|([a-z]+_)*terracotta|mud|moss_block|gravel)$/;

/** The place its house is for: what its land has is got round there. */
let place: P3 | null = null;
/** Leaves for its stock from the trees near by, up to `n` more than it has (building/leaves); how many it got. */
export const leavesForStock = (n: number): Promise<number> => cutLeavesNear(n, homeStores);
/** How many leaves, of any tree, it has in all. */
export const leavesOwned = (): number => [...everything().all].filter(([name]) => isLeaves(name)).reduce((sum, [, k]) => sum + k, 0);

export function useLandOf(site: P3 | null): void {
  place = site;
}

// What a search out there found none of, by the game day it looked: each
// shift and each layer asked again, and a search for a tree that doesn't grow
// round there went out in rings for minutes, with a boat made for each
const foundNone = new Map<string, number>();

/** Finds up to `n` more of something raw. Why not, when it couldn't. */
async function gather(item: string, n: number, local = false, topUpTo = 0): Promise<string | null> {
  const had = carried(item);
  const short = (): number => n - (carried(item) - had);
  // Its chests near home first, never the deep ones in its mine: the walk
  // down to those went through the caves beside it (falls, creepers)
  if (storedNear(item, HOME_CHESTS, (c) => !isDeep(c)) > 0) await fromChests(item, n, HOME_CHESTS, false, true);
  if (short() <= 0 || isCommandCancelled()) return null;
  if (foundNone.get(item) === gameDay()) return `I found none of it today`;
  const before = carried(item);
  const why = await search(item, short, local, topUpTo);
  if (!local && why !== null && carried(item) === before && !isCommandCancelled()) foundNone.set(item, gameDay());
  return why;
}

/** Looks for what's `short` of `item` out there: gathered, dug, cut or got. Why not, when it couldn't. */
async function search(item: string, short: () => number, local: boolean, topUpTo: number): Promise<string | null> {
  const had = carried(item);
  const n = short();
  // A block of a colour (or a dye): dyed from its plain kind, with what it has and its chests near home
  if (colourable(item)) {
    await dye(item, short(), homeStores);
    if (short() <= 0 || isCommandCancelled()) return null;
  }
  if (catalog().isLog(item)) {
    const { gatherWood } = await import("../actions/gatherWood");
    await gatherWood(short(), SIGHT, item);
  } else if (isLeaves(item)) {
    await (await import("../skills/mine")).upFromTheMine();
    const why = await cutLeaves(item, short, place ?? bot.entity.position.floored(), homeStores, shelter());
    if (why !== null && short() > 0) return why;
  } else if (GROUND.test(item) || GROWS_BACK.test(item)) {
    await (await import("../skills/mine")).upFromTheMine();
    const round = place ?? bot.entity.position.floored();
    if (GROWS_BACK.test(item)) await cutGrowth(item, short, round);
    else await takeGround(item, short, round);
  } else if (FLOWERS.includes(item) || item === "clay_ball") {
    await (await import("../skills/mine")).upFromTheMine();
    const clay = item === "clay_ball"; // (4 in a block)
    await takeFromGround(clay ? "clay" : item, () => (clay ? Math.ceil(short() / 4) : short()), SIGHT);
  } else if (/_wool$/.test(item) && item !== "white_wool") {
    // Wool of a colour only by dyeing (above): hunting sheep brings white
    // wool, and it walked hundreds of blocks after them, into the night, for
    // one brown block (what can't be had is put in from something else)
    return `${item.replace(/_/g, " ")} only by dyeing, and I have nothing to dye it with`;
  } else {
    // Stone of one kind or another, and whatever else its land shows: from
    // the ground round its place first, then from all its chests (its mine's
    // floors' too); a trip down its mine for it only with none of that (for
    // 19 diorite it dug to its lowest floor, with 77 lying by its plot)
    await (await import("../skills/mine")).upFromTheMine();
    const round = place ?? bot.entity.position.floored();
    const land = isCommandCancelled() ? null : await lookRound(round);
    // Ordinary stone is left out of the design survey but still gives cobblestone.
    if (land && (item === "cobblestone" || (land.found.get(item) ?? 0) > 0)) await takeGround(item, short, round, undefined, land);
    if (!local && short() > 0 && !isCommandCancelled() && storedNear(item, ALL_CHESTS) > 0) await fromChests(item, short(), ALL_CHESTS, false, false, topUpTo);
    if (!local && short() > 0 && !isCommandCancelled()) {
      const got = await acquire(item, carried(item) + short(), liveWorld);
      if (!got.ok) return short() <= 0 ? null : describeFailure(got);
    }
  }
  return short() <= 0 ? null : `only ${carried(item) - had} of ${n} found`;
}

// Slots of its bag left free when it gathers for a whole house, and how many
// it wants free to start (clearing the ground fills it up)
const FREE_SLOTS = 4;
const ROOMY = 16;

/**
 * Gathers what's still to be found for all of a house (`wanted`) before any
 * of it goes up, so its layers don't each wait for a trip; they're crafted
 * one by one as ever. The wood first, the wool last (it may be far off), with
 * the bed's. What there's no room for, or can't be had, its layer tries
 * again. True when it went through all of it. `missed`: told of what a
 * search found none of (once a game day at most).
 */
export async function gatherAll(wanted: Map<string, number>, wood: string, goOn: () => boolean, missed?: (item: string, why: string) => Promise<void>): Promise<boolean> {
  if (bot.inventory.emptySlotCount() < ROOMY) {
    const { putAwayHaul } = await import("../skills/homeChores");
    await putAwayHaul();
    if (!goOn()) return false;
  }
  const rest = new Map(wanted);
  const bed = rest.delete("bed");
  // (its chests, as seen from home: its trips for this go far from them)
  const home = bot.entity.position.clone();
  const bill = (): Bill => billFor(rest, recipes(wood), atHand(home, true));
  const late = (item: string): number => (item.endsWith("wool") ? 2 : catalog().isLog(item) ? 0 : 1);
  const list = [...bill().raw].sort(([a], [b]) => late(a) - late(b));
  console.log(`Building: to gather first: ${list.map(([item, n]) => `${n} ${item}`).join(", ") || "nothing"}${bed ? ", and a bed" : ""}.`);
  // (none of it thrown away while it's gathered: core/stockLimits)
  for (const [item] of list) gathering.add(item);
  try {
    const getBed = async (): Promise<void> => {
      const { bedInHand } = await import("../skills/milestones");
      const got = await bedInHand();
      if (!got.ok) console.log(`Building: no bed yet (${describeFailure(got)}).`);
    };
    let bedDone = !bed;
    for (const [item] of list) {
      if (!goOn()) return false;
      if (late(item) === 2 && !bedDone) {
        await getBed();
        bedDone = true;
        if (!goOn()) return false;
      }
      // (what came in on the way counts)
      const now = bill();
      const short = now.raw.get(item) ?? 0;
      if (short <= 0) continue;
      // What the bill counts of it comes out of the chests first: gathering
      // looks in them too, and would take that for what's short
      const counted = now.uses.get(item) ?? 0;
      const stack = bot.registry.itemsByName[item]?.stackSize ?? 64;
      const free = bot.inventory.emptySlotCount();
      const room = (free > FREE_SLOTS ? free - FREE_SLOTS : Math.min(1, free)) * stack;
      const more = Math.max(0, counted - carried(item));
      if (more + short > room) {
        console.log(`Building: no room in my bag for ${more + short} ${item}; its layers get it.`);
        continue;
      }
      if (more > 0) await fromChests(item, more, ALL_CHESTS, false, false);
      if (!goOn()) return false;
      // (a search that found none counts toward doing without it, as a layer's
      // does: the house waited for 4 dark oak logs with no dark oak round there,
      // walking its rings for them every shift)
      const searchedToday = foundNone.get(item) === gameDay();
      const why = await gather(item, short);
      if (why !== null && !searchedToday && foundNone.get(item) === gameDay() && missed) await missed(item, why);
      await settle();
      console.log(`Building: ${item}: ${carried(item)} on me of ${counted + short}${why ? ` (${why})` : ""}.`);
    }
    if (!bedDone && goOn()) await getBed();
    return goOn();
  } finally {
    gathering.clear();
  }
}

/** What it carries and what's in the chests round `from`, its own place unless given (each trip to one finds its own way there). */
export function atHand(from = bot.entity.position, includeMine = false): Map<string, number> {
  const stock = new Map<string, number>();
  for (const i of bot.inventory.items()) tally(stock, i.name, i.count);
  const dimension = currentDimension();
  for (const c of loadChests().filter((c) => c.dimension === dimension && ownChest(c) && closeBy(c, from, includeMine ? ALL_CHESTS : HOME_CHESTS) && (includeMine || !isDeep(c))))
    for (const [name, n] of Object.entries(c.contents ?? {})) tally(stock, name, n);
  return stock;
}

// --- Its store by the house ---------------------------------------------------------

/** What it carries and what's in its store. */
export function onSite(): Map<string, number> {
  const stock = depotStock(depot);
  for (const i of bot.inventory.items()) tally(stock, i.name, i.count);
  return stock;
}

/** What `wanted` takes out of its store and its bag, when that's all it takes: nothing to find, nothing to smelt. Null otherwise. */
function fromDepotAlone(wanted: Map<string, number>, recipeOf: RecipeOf): Bill | null {
  if (depot.length === 0) return null;
  const bill = billFor(wanted, recipeOf, onSite());
  return bill.raw.size === 0 && bill.smelts.size === 0 ? bill : null;
}

/** True when its store (with what it carries) has all that `wanted` takes. */
export function inDepot(wanted: Map<string, number>, wood: string): boolean {
  return fromDepotAlone(withoutBed(wanted), recipes(wood)) !== null;
}

function withoutBed(wanted: Map<string, number>): Map<string, number> {
  const rest = new Map(wanted);
  rest.delete("bed");
  return rest;
}

// Two chests have 54 slots: the rest is for what it puts away there itself
const DEPOT_SLOTS = 40;
const HAUL_TRIPS = 6;
// Fewer things than this, none of them for the next layer, wait for one that takes them
const WORTH_A_TRIP = 64;
// Of these, what it had on it when it set out stays on it
const ITS_OWN = /^(torch|coal|charcoal|stick|cobblestone|cobbled_deepslate|dirt)$/;

const haulSlots = (takes: Iterable<[string, number]>): number =>
  [...takes].reduce((n, [item, k]) => n + Math.ceil(k / (bot.registry.itemsByName[item]?.stackSize ?? 64)), 0);

/** A few finished planks scattered down the mine can cost a walk to every floor.
 * Keep enough logs for the rest of the drawing before cutting any into planks. */
function haulUses(wanted: Map<string, number>, recipeOf: RecipeOf, stock: Map<string, number>, surface: Map<string, number>): Map<string, number> {
  const { uses, raw } = billFor(wanted, recipeOf, stock);
  for (const [item, count] of uses) {
    if (!item.endsWith("_planks")) continue;
    const near = surface.get(item) ?? 0;
    if (near >= count) continue;
    const log = item.replace(/_planks$/, "_log");
    const recipe = recipeOf(item);
    if (recipe?.takes[log] !== 1 || raw.has(log)) continue;
    const logs = (uses.get(log) ?? 0) + Math.ceil((count - near) / recipe.makes);
    if (logs > (surface.get(log) ?? 0)) continue;
    uses.set(log, logs);
    if (near > 0) uses.set(item, near);
    else uses.delete(item);
  }
  return uses;
}

/** How many consecutive layers fit in the store and what to bring for them. */
function planHaul(layers: Map<string, number>[], extra: Map<string, number>, recipeOf: RecipeOf, stock: Map<string, number>, surface: Map<string, number>): { layers: number; takes: Map<string, number> } {
  for (let n = layers.length; n > 0; n--) {
    const wanted = new Map(extra);
    for (const layer of layers.slice(0, n)) for (const [item, k] of layer) if (item !== "bed") tally(wanted, item, k);
    const takes = haulUses(wanted, recipeOf, stock, surface);
    for (const [item, n] of takes) {
      // A spare alone should never send it down the mine.
      const near = surface.get(item) ?? 0;
      takes.set(item, Math.min(n + spare(item), near >= n ? near : stock.get(item) ?? n));
    }
    if (n === 1 || haulSlots(takes) <= DEPOT_SLOTS) return { layers: n, takes };
  }
  return { layers: 0, takes: new Map() };
}

type Haul = {
  layers: number;
  takes: Map<string, number>;
  /** What its store is short of now. */
  short: () => [string, number][];
  /** Whether there's a trip worth making now: its chests hold something the next layer takes, or a lot for the others. */
  worthIt: () => boolean;
};

function haulNow(layers: Map<string, number>[], extra: Map<string, number>, wood: string): Haul | null {
  const at = depot[0];
  if (!at) return null;
  const from = new Vec3(at.x, at.y, at.z);
  const stock = atHand(from, true);
  const surface = atHand(from);
  const recipe = recipes(wood);
  const plan = planHaul(layers, extra, recipe, stock, surface);
  const next = haulUses(withoutBed(layers[0] ?? new Map<string, number>()), recipe, stock, surface);
  // (what stays on it is on it all the same: it isn't brought twice)
  const short = (): [string, number][] => {
    const have = onSite();
    return [...plan.takes].map(([item, n]): [string, number] => [item, n - (have.get(item) ?? 0)]).filter(([, n]) => n > 0);
  };
  const worthIt = (): boolean => {
    const have = onSite();
    const there = short().map(([item, n]): [string, number] => [item, Math.min(n, storedNear(item, ALL_CHESTS, elsewhere))]).filter(([, n]) => n > 0);
    return there.some(([item]) => (next.get(item) ?? 0) > (have.get(item) ?? 0)) || there.reduce((sum, [, n]) => sum + n, 0) >= WORTH_A_TRIP;
  };
  return { ...plan, short, worthIt };
}

/** Whether a trip to fill its store (see haul) is worth making now. */
export const worthHauling = (layers: Map<string, number>[], extra: Map<string, number>, wood: string): boolean => haulNow(layers, extra, wood)?.worthIt() ?? false;

/**
 * Brings what the next layers are made of to its store, together: as many
 * of them as fit in it (`layers`, each with what it takes; `extra`: what's
 * wanted besides). Count consecutive layers the delivered materials can supply.
 */
export async function haul(layers: Map<string, number>[], extra: Map<string, number>, wood: string, goOn: () => boolean, toSite: () => Promise<boolean>): Promise<number> {
  const chests = depot.map((p) => new Vec3(p.x, p.y, p.z));
  const plan = haulNow(layers, extra, wood);
  if (!plan) return 0;
  const { short, worthIt } = plan;
  const { putAwayAt, putAwayHaul } = await import("../skills/homeChores");
  const own = new Map([...plan.takes.keys()].filter((item) => ITS_OWN.test(item)).map((item) => [item, Math.min(carried(item), 64)]));
  const needsRoom = () => bot.inventory.emptySlotCount() < Math.min(ROOMY, haulSlots(short()) + FREE_SLOTS);
  const deliver = async () => {
    const loads = [...plan.takes.keys()].map((item) => ({ name: item, count: carried(item) - (own.get(item) ?? 0) })).filter((w) => w.count > 0);
    if (!loads.length || !goOn()) return;
    const { storeItems } = await import("../actions/storage");
    await storeItems("items", loads, [], chests);
  };
  // After a restart much of the load can already be in its bag at the site.
  if (needsRoom()) await deliver();
  if (goOn() && needsRoom()) await putAwayHaul([...plan.takes.keys()]);
  const total = [...plan.takes.values()].reduce((a, b) => a + b, 0);
  console.log(`Building: store: ${plan.layers} of ${layers.length} layers fit (${total} things in all); to bring: ${short().map(([item, n]) => `${n} ${item}`).join(", ") || "nothing"}.`);
  for (let trip = 1; trip <= HAUL_TRIPS && goOn(); trip++) {
    let got = 0;
    // Load from surface stores first. A single bulk trip down the stairs
    // can then supply several layers without a mine visit for each craft.
    for (const near of [true, false]) for (const [item, n] of short()) {
      if (!goOn()) return 0;
      const free = bot.inventory.emptySlotCount() - FREE_SLOTS;
      if (free <= 0) break;
      got += await fromChests(item, Math.min(n, free * (bot.registry.itemsByName[item]?.stackSize ?? 64)), near ? 2 * HOME_CHESTS : ALL_CHESTS, true, near);
    }
    if (!goOn() || !(await toSite())) return 0;
    await deliver();
    console.log(`Building: store: trip ${trip} picked up ${got} things; still short of ${short().map(([item, k]) => `${k} ${item}`).join(", ") || "nothing"}.`);
    if (got === 0 || !worthIt()) break;
    if (goOn() && needsRoom()) await putAwayAt(chests, []);
  }
  if (!goOn()) return 0;
  const have = onSite();
  const recipe = recipes(wood);
  const wanted = new Map<string, number>();
  let ready = 0;
  for (const layer of layers.slice(0, plan.layers)) {
    for (const [item, n] of layer) if (item !== "bed") tally(wanted, item, n);
    const bill = billFor(wanted, recipe, have);
    if (bill.raw.size || bill.smelts.size) break;
    ready++;
  }
  return ready;
}

/**
 * Its bag emptied into its store, but for its kit and `keep`: its seeds too
 * (it tends no field while it builds, and they fill its bag), and what's
 * over its limits is thrown away here.
 */
export async function emptyIntoDepot(keep: string[]): Promise<void> {
  const { putAwayAt } = await import("../skills/homeChores");
  const { throwSurplus } = await import("../actions/surplus");
  await throwSurplus(keep);
  if (!isCommandCancelled()) await putAwayAt(depot.map((p) => new Vec3(p.x, p.y, p.z)), keep, false);
}

const CRAFT_TRIES = 3;

/** What it thinks it carries is what it does: right after a chest is closed it may lag behind (crafts then fail). */
async function settle(): Promise<void> {
  await syncInventory();
  await bot.waitForTicks(5);
}

/** Crafts `n` more of an item from what it carries, trying again with what's left when a craft breaks off. */
async function craftMore(item: string, n: number): Promise<boolean> {
  const target = carried(item) + n;
  // (a long run of crafts may break off a few times: as long as it gets on)
  for (let tries = 0; tries < CRAFT_TRIES && carried(item) < target && !isCommandCancelled(); ) {
    const before = carried(item);
    const made = await craftNow(item, target - before);
    if (carried(item) < target) await settle();
    tries = carried(item) > before ? 0 : tries + 1;
    if (!made.ok && tries > 0 && carried(item) < target)
      console.log(`Building: ${target - carried(item)} ${item} not crafted; missing ${made.missing.map((m) => `${m.count} ${m.name}`).join(", ") || "nothing"}; carrying ${bot.inventory.items().map((i) => `${i.count} ${i.name}`).join(", ")}.`);
  }
  return carried(item) >= target;
}

/** What a load came short of: `short`, with why (`uncrafted`: those it had everything for); `waiting`, for something still in the furnace. */
export type Load = { short: Map<string, string>; uncrafted: Set<string>; waiting: Set<string>; smelting?: Failed };

/**
 * Gets what the next pieces take (`wanted`, with what it carries counted):
 * from its chests at home, gathered, smelted and crafted. One thing it can't
 * get never stops the others.
 */
export async function bring(wanted: Map<string, number>, wood: string, mode: "normal" | "decor" | "stock" | "square" = "normal", remaining?: () => Map<string, number>): Promise<Load> {
  const load: Load = { short: new Map(), uncrafted: new Set(), waiting: new Set() };
  const recipeOf = recipes(wood);
  const todo = new Map(wanted);

  if ((todo.get("bed") ?? 0) > 0) {
    const beds = (): number => bot.inventory.items().filter((i) => i.name.endsWith("_bed")).length;
    if (beds() === 0) {
      const { bedInHand } = await import("../skills/milestones");
      const got = await bedInHand();
      if (!got.ok) load.short.set("bed", describeFailure(got));
    }
  }
  todo.delete("bed");

  // With all of it in its store (and on it), nothing is fetched from further
  const here = fromDepotAlone(todo, recipeOf);
  let bill = here ?? billFor(todo, recipeOf, mode === "stock" ? onSite() : atHand());
  // Smooth stone already in a furnace also covers its first pass through stone.
  // Check it before gathering cobblestone or starting another first pass.
  const smooth = bill.smelts.get("smooth_stone");
  if (smooth && bill.smelts.has("stone") && mode !== "stock") {
    const { fromFurnaces, beingMade } = await import("../actions/furnaces");
    const got = await fromFurnaces("smooth_stone", smooth);
    if (isCommandCancelled()) return load;
    if (got?.ok) {
      await settle();
      bill = billFor(todo, recipeOf, atHand());
    } else if (got?.reason === "smelting") {
      const pending = Math.min(smooth, beingMade("smooth_stone"));
      const stock = atHand();
      tally(stock, "smooth_stone", pending);
      bill = billFor(todo, recipeOf, stock);
      // Only fetch real stock. Crafts that need the rest wait for the batch.
      bill.uses.set("smooth_stone", Math.max(0, (bill.uses.get("smooth_stone") ?? 0) - pending));
      load.waiting.add("smooth_stone");
      load.smelting = got;
    }
  }
  // The bill counts each ingredient once, even if an earlier craft needs room.
  const itemName = (item: string): string => item === "planks" ? `${wood}_planks` : item;
  const kept = new Set([...wanted.keys(), ...bill.uses.keys()]);
  for (const step of bill.steps) kept.add(itemName(step.item));
  const { makeRoom, whilePacking } = await import("../actions/overflow");
  return whilePacking(kept, async () => {
    for (const [item, n] of bill.uses) {
      if (isCommandCancelled()) return load;
      const short = n - carried(item);
      if (short <= 0) continue;
      if (bot.inventory.emptySlotCount() === 0 && !(await makeRoom("take building materials"))) continue;
      // The deep chests in the mine can be a long way off through caves.
      if (here || mode === "stock") await fromDepot(depot, item, short + spare(item));
      else await fromChests(item, short + spare(item), HOME_CHESTS, false, true);
    }

    await settle();

    const missed = new Map<string, string>(); // steps that didn't come off
    const uncrafted = new Set<string>();
    for (const step of bill.steps) {
      if (isCommandCancelled()) return load;
      const item = itemName(step.item);
      if (mode === "stock" && step.how !== "craft") {
        missed.set(step.item, "the decorative trip budget is spent");
      } else if (step.how === "get") {
        // What came in since the bill was made counts (wood for a boat on the
        // way to the wool): no trip for what it has by now
        const bag = new Map<string, number>();
        for (const i of bot.inventory.items()) tally(bag, i.name, i.count);
        const n = Math.min(step.count, billFor(todo, recipeOf, bag).raw.get(step.item) ?? 0);
        if (n <= 0) continue;
        // A full bag can defer a whole building's supply to individual layers.
        // Count what is still missing after the site and home stores are used.
        const missing = remaining ? billFor(remaining(), recipeOf, atHand()).raw.get(step.item) ?? 0 : 0;
        const why = await gather(item, n, mode === "decor", carried(item) + missing);
        await settle();
        if (why) missed.set(step.item, why);
      } else if (step.how === "smelt") {
        // (a batch that does for the layers after it too, not a few for each)
        const { smeltForHouse } = await import("./project");
        if (mode === "decor" && missed.size) {
          missed.set(step.item, "missing ingredients");
        } else if (mode === "normal" && Math.max(step.count, smeltForHouse(() => Infinity)?.count ?? 0) > SMELT_HERE) {
          const had = carried(step.item);
          await (await import("../skills/workshop")).tendFurnace();
          await settle();
          // (what came out of it may do)
          if (carried(step.item) - had < step.count) load.waiting.add(step.item);
        } else {
          // Coal for it, or the house's own wood would burn
          const coal = Math.ceil(step.count / 8);
          if (carried("coal") < coal) await fromChests("coal", coal - carried("coal"), HOME_CHESTS);
          const got = await acquire(item, carried(item) + step.count, liveWorld);
          if (!got.ok && got.reason === "smelting") {
            load.waiting.add(step.item);
            if (!load.smelting || (got.until ?? 0) > (load.smelting.until ?? 0)) load.smelting = got;
          } else if (!got.ok) missed.set(step.item, describeFailure(got));
        }
      } else if (load.waiting.size > 0 && billFor(new Map([[step.item, step.count]]), recipeOf).steps.some((s) => s.item !== step.item && load.waiting.has(s.item))) {
        // What it's made of is still in the furnace: it waits too, nothing went wrong
        load.waiting.add(step.item);
      } else if (!(await craftMore(item, step.count))) {
        missed.set(step.item, "I couldn't craft it");
        uncrafted.add(step.item);
      }
    }
    // What's short, and for want of what
    for (const [item, n] of todo) {
      if (carried(item) >= n) continue;
      const parts = new Set(billFor(new Map([[item, n]]), recipeOf).steps.map((s) => s.item));
      const waits = [...parts].find((p) => load.waiting.has(p));
      const why = [...parts].find((p) => missed.has(p));
      if (waits !== undefined && why === undefined) load.waiting.add(item);
      else {
        if ([...parts].every((p) => !missed.has(p) || uncrafted.has(p))) load.uncrafted.add(item);
        load.short.set(item, why !== undefined ? `${why.replace(/_/g, " ")}: ${missed.get(why)}` : "there isn't enough of it");
      }
    }
    return load;
  });
}

export function isDeep(c: { y: number }): boolean {
  const home = shelter();
  return home !== null && c.y < home.y - 10;
}
