// Path: src/actions/storage.ts
// Using chests like a player: remember them and what's inside, put things
// away (named items, spare resources, duplicate gear, or everything), take
// things out, and say what's where.
//
// What to store is decided by a pure planner (chooseToStore), so the rules
// can be tested without a game: the bot always keeps its best tool of each
// kind, its best weapon and armor, food, torches, ammo, its bed and its
// crafting table unless told to store everything.

import { Vec3 } from "vec3";
import type { Block } from "prismarine-block";
import type { Item } from "prismarine-item";
import pf from "mineflayer-pathfinder";
import { bot } from "../core/body";
import { catalog } from "../core/catalog";
import { bestBowQuality, bowQuality, specialTools, travelBoat } from "../core/commonTools";
import { closeStorage, depositInto, openStorage, roomInContainer, STORAGE_BLOCKS, withdrawFrom, type OpenContainer } from "../core/containers";
import { breakBlock, goTo, knownBlock, REACH } from "../core/primitives";
import { diggingOnly, placingOnly, setStepRule } from "../core/movements";
import { pathing } from "../core/plugins";
import { ago } from "./perception";
import { canSee, type SightWorld } from "./sight";
import { ActionError, describeFailure, expectOk, explain, wasStopped } from "../core/result";
import { goToKnown, longTripsWait, NEAR_TRIP, noteCouldNot, reachNow, tripHeldBack } from "./goToKnown";
import { forgetChest, isChestAt, loadChests, rememberChest, type KnownChest } from "../core/session";
import { isCommandCancelled } from "../core/commandContext";
import { RAW_FOOD, shelter } from "../skills/capabilities";
import { everydayFood } from "./upkeep";
import { KEEP } from "../core/limits";
import { limitKey, roomUnderLimit } from "../core/stockLimits";
import { itemMatcher } from "./inventory";
import { getPlaces } from "../managers/persistenceManager";
import { kindOfOld } from "../building/kinds";
import { countList } from "./hunting";

// --- What to store (pure) -------------------------------------------------------

/** One stack in the inventory, as the planner sees it. */
export type Stack = { name: string; count: number; type: number; nbt?: unknown };
/** How much of which stack to put away. */
export type Deposit = { stack: Stack; count: number };
export type StoreMode = "items" | "resources" | "lowValue" | "half" | "unload" | "room" | "duplicates" | "all";
export type Wanted = { name: string; count: number | null };

// (its buckets, flint and steel and crossbow are gear too, but wait in its chests: KEEP.storedGear)
// (and the stair blocks it made for its mine's steps: stored, it made 4 more each visit home, game test)
const OTHER_GEAR = new Set(["bow", "crossbow", "shield", "trident", "fishing_rod", "shears", "flint_and_steel", "elytra", "spyglass", "bucket", "water_bucket"]);
// (not its lava: it's 10 slots that don't stack, kept at home till it makes obsidian)
const SUPPLIES = new Set(["torch", "crafting_table", "arrow", "spectral_arrow", "tipped_arrow"]);
/** Things nobody needs to carry around (some count as food, but nobody eats them by choice). */
// (not rotten flesh: food when there's nothing else, owner)
const JUNK = new Set<string>(KEEP.junk);

/** Tools, weapons and armor: one of each kind is what the bot works with. */
export function gearKind(name: string): string | null {
  const c = catalog();
  const tool = c.toolKind(name);
  if (tool) return tool;
  const armor = c.armorSlot(name);
  if (armor) return `armor:${armor}`;
  return OTHER_GEAR.has(name) ? name : null;
}

const TOOL_KINDS = ["pickaxe", "axe", "shovel", "sword", "hoe"];

/**
 * The gear it carries but doesn't work with, to put in its chests: of each
 * tool kind the best stays, and one stone one as a fallback (of its
 * pickaxes, `sparePickaxes` iron or better ones for its mine, or as many in
 * all while its best is below iron); armour no
 * better than what it wears (`worn`) goes. Wooden tools with a better one of
 * their kind aren't stored: they're burned as furnace fuel. Pure over the catalog.
 */
export function spareGear(items: Array<{ name: string; count: number }>, worn: string[] = [], sparePickaxes = 3): Wanted[] {
  const c = catalog();
  const stone = c.toolTier("stone_pickaxe");
  const iron = c.toolTier("iron_pickaxe");
  const out = new Map<string, number>();
  const add = (name: string): void => {
    out.set(name, (out.get(name) ?? 0) + 1);
  };
  for (const kind of TOOL_KINDS) {
    const tools = items.filter((i) => c.toolKind(i.name) === kind).flatMap((i) => Array.from({ length: i.count }, () => i.name));
    if (tools.length <= 1) continue;
    tools.sort((a, b) => c.toolTier(b) - c.toolTier(a));
    const best = c.toolTier(tools[0]!);
    const keep: string[] = [tools[0]!];
    if (kind === "pickaxe" && best < iron) {
      for (const t of tools.slice(1)) if (keep.length < sparePickaxes && !t.startsWith("wooden_")) keep.push(t);
    } else if (best > stone) {
      if (kind === "pickaxe") for (const t of tools.slice(1)) if (keep.length < sparePickaxes && c.toolTier(t) >= iron) keep.push(t);
      const fallback = tools.slice(1).find((t) => c.toolTier(t) === stone);
      if (fallback) keep.push(fallback);
    }
    const rest = [...tools];
    for (const k of keep) rest.splice(rest.indexOf(k), 1);
    for (const t of rest) if (!(t.startsWith("wooden_") && best > c.toolTier(t))) add(t);
  }
  for (const i of items) {
    const slot = c.armorSlot(i.name);
    if (!slot) continue;
    const on = worn.find((w) => c.armorSlot(w) === slot);
    if (on && c.armorTier(on) >= c.armorTier(i.name)) for (let k = 0; k < i.count; k++) add(i.name);
  }
  return [...out].map(([name, count]) => ({ name, count }));
}

/** Better gear ranks higher: material tier (netherite > diamond > iron...). */
function gearRank(name: string): number {
  const c = catalog();
  return Math.max(c.toolTier(name), c.armorTier(name), 0);
}

// Bulk blocks and common drops: cheap, quick to get again
const BULK = /^(dirt|coarse_dirt|rooted_dirt|cobblestone|cobbled_deepslate|netherrack|gravel|sand|red_sand|stone|deepslate|andesite|diorite|granite|tuff|calcite|smooth_basalt|amethyst_block|dripstone_block|clay_ball|kelp|stick|[a-z_]+_seeds|[a-z_]+_sapling|mangrove_propagule|dandelion|poppy|short_grass|fern|vine)$/;
// Precious: kept on the bot, never stored as "less valuable" (mineral blocks by
// exact name: "_block" alone also matches hay, bone and dripstone blocks)
const PRECIOUS = /^(diamond|emerald|lapis_lazuli|redstone|quartz|amethyst_shard|ender_pearl|ender_eye|blaze_rod|blaze_powder|netherite_scrap|ancient_debris|golden_apple|enchanted_golden_apple|enchanted_book|experience_bottle|name_tag|saddle|totem_of_undying|nether_star|heart_of_the_sea|[a-z_]+_ingot|raw_gold|gold_nugget|(?:iron|gold|diamond|emerald|lapis|redstone|netherite|copper|raw_iron|raw_gold|raw_copper)_block)$/;

/**
 * How much an item is worth keeping: 0 junk, 1 bulk blocks and common bits,
 * 2 ordinary materials (logs, coal, raw iron, wool...), 3 precious.
 */
export function itemValue(name: string): number {
  if (JUNK.has(name)) return 0;
  if (BULK.test(name)) return 1;
  if (PRECIOUS.test(name)) return 3;
  return 2;
}

/** Gear that waits in its chests till a job takes it out. */
const STORED_GEAR = new Set<string>(KEEP.storedGear);

/** What a player keeps on them when putting resources away. */
export function isKept(name: string): boolean {
  if (JUNK.has(name) || STORED_GEAR.has(name)) return false;
  return gearKind(name) !== null || catalog().isFood(name) || catalog().isBed(name) || SUPPLIES.has(name);
}

/**
 * Supplies a player keeps a working amount of when clearing space, so the job
 * at hand goes on: coal for torches, sticks, and logs for planks, sticks or a
 * crafting table. The rest of the stack is put away.
 */
// Logs it keeps carrying when it puts half away (the wood stock milestone's 20)
export const CARRIED_LOGS = 20;

const WORKING_SUPPLY: Array<[(name: string) => boolean, number]> = [
  [travelBoat, KEEP.carried.boats],
  [(n) => n === "coal" || n === "charcoal", 64],
  [(n) => n === "stick", 16],
  [(n) => catalog().isLog(n), 8],
];

/**
 * Kept even when making room: a stack of stone for floors and plugs in its
 * tunnels (it put all 383 away and had nothing to floor a drop with,
 * fresh-world test). Putting things away keeps more (BUILDING_SUPPLY).
 */
const TUNNEL_SUPPLY: Array<[(name: string) => boolean, number]> = [
  [(n) => n === "cobblestone" || n === "cobbled_deepslate", 64],
];

/**
 * Also kept when putting things away (not when making room, where the pile
 * of cobblestone is the first thing to go): building and patching stone
 * (two stacks: the stairs through a big cave take more than one),
 * since storing it all left nothing to patch the shelter or mine with.
 */
const BUILDING_SUPPLY: Array<[(name: string) => boolean, number]> = [
  [(n) => n === "cobblestone" || n === "cobbled_deepslate", 128],
  [(n) => n === "dirt", 16],
];

/**
 * The cheapest whole stacks, enough to free `slots` slots (a part-stack frees
 * none). Kind by kind, cheapest first, and the kind with the most of it first
 * (a player puts away the pile of cobblestone, not one odd stack).
 */
function cheapestStacks(deposits: Deposit[], slots: number): Deposit[] {
  const whole = deposits.filter((d) => d.count === d.stack.count);
  const kinds = new Map<string, Deposit[]>();
  for (const d of whole) kinds.set(d.stack.name, [...(kinds.get(d.stack.name) ?? []), d]);
  const total = (ds: Deposit[]): number => ds.reduce((a, d) => a + d.count, 0);
  const order = [...kinds.entries()].sort(
    ([a, da], [b, db]) => itemValue(a) - itemValue(b) || db.length - da.length || total(db) - total(da)
  );
  const out: Deposit[] = [];
  for (const [, ds] of order) {
    if (out.length >= slots) break;
    out.push(...ds);
  }
  return out;
}

/** Slots a full inventory frees: about a tenth of it, the cheapest stacks. */
export const ROOM_SLOTS = 4;

/**
 * Decides what to put in the chest.
 * - items: the named items (exact names or categories like "planks", "logs"), `count` or all of them
 * - resources: everything except gear, food, torches, ammo, the bed and the crafting table
 * - lowValue: resources minus precious things (ingots, diamonds, redstone...)
 * - room: making room when full: only the cheapest whole stacks of lowValue,
 *   about a tenth of the inventory (ROOM_SLOTS), junk and bulk first
 * - duplicates: extra copies; the best tool/weapon/armor piece of each kind and
 *   the biggest stack of each item stay
 * - all: everything it carries
 */
export function chooseToStore(stacks: Stack[], mode: StoreMode, wanted: Wanted[] = [], keep: string[] = [], stored?: (name: string) => number): Deposit[] {
  if (mode === "all") return stacks.map((stack) => ({ stack, count: stack.count }));
  if (mode === "resources") return stacks.filter((s) => !isKept(s.name)).map((stack) => ({ stack, count: stack.count }));
  // lowValue: like resources, but precious things (ingots, gems, redstone...) stay too
  // `keep`: what the current job needs (e.g. the ore it's mining) stays too
  if (mode === "lowValue" || mode === "room") {
    const supply = mode === "lowValue" ? [...WORKING_SUPPLY, ...BUILDING_SUPPLY] : [...WORKING_SUPPLY, ...TUNNEL_SUPPLY];
    const reserve = supply.map(([matches, amount]) => ({ matches, left: amount }));
    const deposits: Deposit[] = [];
    for (const stack of stacks) {
      if (isKept(stack.name) || itemValue(stack.name) > 2 || keep.includes(stack.name)) continue;
      const r = reserve.find((x) => x.matches(stack.name));
      const held = r ? Math.min(r.left, stack.count) : 0;
      if (r) r.left -= held;
      if (stack.count - held > 0) deposits.push({ stack, count: stack.count - held });
    }
    // A pile of rock already at its limit must not hide another whole
    // stack that would fit. A part of a stack frees no slot.
    if (mode === "room") return cheapestStacks(stored ? withinLimits(deposits, stored, true) : deposits, ROOM_SLOTS);
    return deposits;
  }

  // half (owner: at least half of its valuable resources stored at home; it
  // takes from its chests when it runs short): cheap bulk beyond its working
  // reserve stored, and of each valuable material (logs, coal, iron, wool...)
  // half, never below its working reserve. Gear, food, torches stay on it
  // unload: the same, but all of each valuable material, the most valuable
  // first (there may not be room for everything)
  if (mode === "half" || mode === "unload") {
    // Its wood stock stays on it (owner: at least 20 logs carried; game
    // test: it took 8 logs from its chests for its stock and put them
    // straight back, keeping only 8)
    const reserve = [[(n: string) => catalog().isLog(n), CARRIED_LOGS] as const, ...WORKING_SUPPLY, ...BUILDING_SUPPLY].map(([matches, amount]) => ({ matches, left: amount }));
    const totals = new Map<string, number>();
    for (const s of stacks) totals.set(s.name, (totals.get(s.name) ?? 0) + s.count);
    // Food and fuel: one kind of each, the one it has most of (bread first),
    // and arrows: what it carries of them (KEEP.carried)
    const oneKind = (is: (n: string) => boolean, first: string): string | null =>
      [...totals].filter(([n]) => is(n)).sort(([a, x], [b, y]) => y - x || Number(b === first) - Number(a === first))[0]?.[0] ?? null;
    const isFood = (n: string): boolean => catalog().isFood(n) && !JUNK.has(n);
    const isFuel = (n: string): boolean => n === "coal" || n === "charcoal";
    // A large haul of rotten flesh must not displace the food it heals with.
    const food = oneKind((n) => isFood(n) && everydayFood(n) && !RAW_FOOD.has(n), "bread") ?? oneKind(isFood, "bread");
    const fuel = oneKind(isFuel, "coal");
    // and a door, for air under water (actions/drowningReflex)
    const isDoor = (n: string): boolean => n.endsWith("_door");
    const door = oneKind(isDoor, "oak_door");
    const carries = (name: string): number | null =>
      isFood(name) ? (name === food ? KEEP.carried.food : 0) : isFuel(name) ? (name === fuel ? KEEP.carried.fuel : 0) : name === "arrow" ? KEEP.carried.arrows : isDoor(name) ? (name === door ? KEEP.carried.doors : 0) : null;
    const toStore = new Map<string, number>();
    for (const [name, total] of totals) {
      if (keep.includes(name)) continue;
      const most = carries(name);
      if (most !== null) {
        if (total > most) toStore.set(name, total - most);
        continue;
      }
      if (isKept(name)) continue;
      const r = reserve.find((x) => x.matches(name));
      const held = r ? Math.min(r.left, total) : 0;
      if (r) r.left -= held;
      const n = itemValue(name) <= 1 || mode === "unload" || STORED_GEAR.has(name) ? total - held : Math.min(total - held, Math.floor(total / 2));
      if (n > 0) toStore.set(name, n);
    }
    const deposits: Deposit[] = [];
    for (const stack of stacks) {
      const left = toStore.get(stack.name) ?? 0;
      if (left <= 0) continue;
      const n = Math.min(left, stack.count);
      deposits.push({ stack, count: n });
      toStore.set(stack.name, left - n);
    }
    if (mode === "unload") deposits.sort((a, b) => itemValue(b.stack.name) - itemValue(a.stack.name));
    return deposits;
  }

  if (mode === "duplicates") {
    const out: Deposit[] = [];
    const groups = new Map<string, Stack[]>();
    for (const s of stacks) {
      const key = gearKind(s.name) ?? `item:${s.name}`;
      groups.set(key, [...(groups.get(key) ?? []), s]);
    }
    for (const [key, group] of groups) {
      if (group.length < 2) continue;
      const keep = key.startsWith("item:")
        ? group.reduce((a, b) => (b.count > a.count ? b : a)) // the biggest stack
        : group.reduce((a, b) => (gearRank(b.name) > gearRank(a.name) ? b : a)); // the best piece
      for (const s of group) if (s !== keep) out.push({ stack: s, count: s.count });
    }
    return out;
  }

  // items: what the owner named
  const out: Deposit[] = [];
  for (const w of wanted) {
    const matches = itemMatcher(w.name);
    let left = w.count ?? Infinity;
    for (const s of stacks) {
      if (left <= 0) break;
      if (!matches(s.name) || out.some((d) => d.stack === s)) continue;
      const n = Math.min(s.count, left);
      out.push({ stack: s, count: n });
      left -= n;
    }
  }
  return out;
}

/**
 * What of these goes in its chests without going over its limits, with
 * `stored` of each (and what shares its limit) there now. Pure.
 */
export function withinLimits(deposits: Deposit[], stored: (name: string) => number, wholeOnly = false): Deposit[] {
  const room = new Map<string, number>();
  const out: Deposit[] = [];
  for (const d of deposits) {
    const key = limitKey(d.stack.name);
    const left = room.get(key) ?? roomUnderLimit(d.stack.name, stored(d.stack.name));
    const count = Math.min(d.count, left);
    if (wholeOnly && count < d.stack.count) continue;
    room.set(key, left - count);
    if (count > 0) out.push({ stack: d.stack, count });
  }
  return out;
}

// Putting away what it picks itself (not what the owner named): within its limits
const BY_ITSELF = new Set<StoreMode>(["half", "unload"]);

/** What `mode` puts away of what it carries now. */
function depositsNow(mode: StoreMode, wanted: Wanted[], keep: string[]): Deposit[] {
  const stacks: Stack[] = bot.inventory.items().map((i: Item) => ({ name: i.name, count: i.count, type: i.type, nbt: i.nbt }));
  if (mode === "room") return chooseToStore(stacks, mode, wanted, keep, storedLike);
  const chosen = chooseToStore(stacks, mode, wanted, keep);
  return BY_ITSELF.has(mode) ? withinLimits(chosen, storedLike) : chosen;
}

/** Item counts by name ("cobblestone" -> 128). */
export function tally(items: { name: string; count: number }[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const i of items) counts.set(i.name, (counts.get(i.name) ?? 0) + i.count);
  return counts;
}

// --- Finding and remembering chests ------------------------------------------------

const SEARCH_RADIUS = 32;
// Everything it knows of is remembered at any distance; how far off only
// says what a trip there is worth. Putting things away: no further than this
const STORE_TRIP = 96;
// Taking them: precious things from anywhere, ordinary ones (logs, coal,
// wool, food...) from fairly near, cheap ones (stone, dirt...) from near.
// Further off they're got another way first, and from there after that
// (skills/world)
const TRIP_FOR_VALUE = [96, 96, 256, Infinity];

/** How far off it goes for an item (or a group like "logs") before getting it some other way. Pure. */
export const worthTrip = (item: string): number => (ALSO_PRECIOUS.test(item) ? Infinity : TRIP_FOR_VALUE[itemValue(item)] ?? 256);
const ALSO_PRECIOUS = /^(diamond|netherite)_|^elytra$|shulker_box$|^ender_eye$/;

/** A double chest's other half, from its block; null for a single chest or a barrel. Pure. */
export function otherHalf(block: { name: string; position: { x: number; y: number; z: number }; getProperties: () => Record<string, unknown> }): { x: number; y: number; z: number } | null {
  if (!/chest$/.test(block.name)) return null;
  const { type, facing } = block.getProperties();
  if (type !== "left" && type !== "right") return null;
  const side = { north: [1, 0], east: [0, 1], south: [-1, 0], west: [0, -1] }[String(facing)]; // clockwise of where it faces
  if (!side) return null;
  const way = type === "left" ? 1 : -1;
  const p = block.position;
  return { x: p.x + side[0]! * way, y: p.y, z: p.z + side[1]! * way };
}

/**
 * A chest as its block is now (`block`): which half it goes with is told
 * from the block alone, never guessed from what's in it. `seen`: what's in
 * it, just looked into (`special`: see core/commonTools); "placed": it has just put it down; null: only its
 * block was seen. A half it was taken to have and hasn't is a chest of its
 * own, and what's in either isn't known.
 */
export async function noteChest(block: Block, seen: Record<string, number> | "placed" | null, special: Record<string, number> = {}, bestBow = 0): Promise<void> {
  const dim = dimension();
  const here = { x: block.position.x, y: block.position.y, z: block.position.z };
  const half = otherHalf(block);
  const cells = half ? [here, half] : [here];
  const isCell = (p: { x: number; y: number; z: number }): boolean => cells.some((c) => c.x === p.x && c.y === p.y && c.z === p.z);
  const before = loadChests().filter((c) => cells.some((p) => isChestAt(c, { ...p, dimension: dim })));
  if (before.length === 0 && seen === null) return;
  const apart = before.flatMap((c) => [{ x: c.x, y: c.y, z: c.z }, ...(c.half ? [c.half] : [])]).filter((p) => !isCell(p));
  // Two it knew that are one now: as last seen with something in it (one
  // just put beside a full one is empty in its memory only)
  const known = apart.length > 0 ? [] : before.filter((c) => c.contents !== null);
  const full = known.filter((c) => Object.keys(c.contents!).length > 0);
  const last = (full.length > 0 ? full : known).sort((a, b) => b.seenAt - a.seenAt)[0];
  const opened = seen !== null && seen !== "placed";
  const inside = opened
    ? { contents: seen, seenAt: Date.now(), ...(Object.keys(special).length > 0 ? { special } : {}), ...(bestBow ? { bestBow } : {}) }
    : last
      ? { contents: last.contents, seenAt: last.seenAt, ...(last.special ? { special: last.special } : {}), ...(last.bestBow ? { bestBow: last.bestBow } : {}) }
      : // Put down now: empty, unless it joined one it doesn't know
        { contents: seen === "placed" && !half && apart.length === 0 ? {} : null, seenAt: seen === "placed" ? Date.now() : Math.max(0, ...before.map((c) => c.seenAt)) };
  const own = seen === "placed" || before.some((c) => c.own);
  const at0 = last && !opened && isCell(last) ? { x: last.x, y: last.y, z: last.z } : here;
  const other = cells.find((c) => c.x !== at0.x || c.y !== at0.y || c.z !== at0.z);
  const now: KnownChest = { ...at0, dimension: dim, ...inside, block: block.name, ...(other ? { half: other } : {}), ...(own ? { own } : {}) };
  if (!opened && before.length === 1 && JSON.stringify(Object.entries(before[0]!).sort()) === JSON.stringify(Object.entries(now).sort())) return;
  await rememberChest(now);
  for (const p of apart) {
    const b = bot.blockAt(new Vec3(p.x, p.y, p.z));
    if (b && !STORAGE_BLOCKS.has(b.name)) continue; // seen to be gone
    await rememberChest({ ...p, dimension: dim, contents: null, seenAt: now.seenAt, ...(b ? { block: b.name } : {}), ...(own ? { own } : {}) });
  }
}

const dimension = (): string => (bot.game as { dimension?: string }).dimension ?? "overworld";
const dimensionName = (d: string): string => ({ overworld: "the Overworld", the_nether: "the Nether", the_end: "the End" })[d.replace(/^minecraft:/, "")] ?? d;
const at = (c: { x: number; y: number; z: number }): string => `${c.x}, ${c.y}, ${c.z}`;
const pretty = (name: string): string => name.replace(/_/g, " ");

/**
 * A known chest that is really still there. Out of sight it's still known:
 * with `go` it goes there and looks, else it can't tell. Forgotten only once
 * it's seen to be gone.
 */
async function stillThere(c: KnownChest, go: boolean, byOwner = false): Promise<Block | null> {
  const p = new Vec3(c.x, c.y, c.z);
  if (!bot.blockAt(p) && go) {
    console.log(`Going to my chest at ${at(c)} (out of sight from here).`);
    const steps = await formerChestSteps(p);
    await goToKnown(steps?.[0] ?? p, byOwner);
  }
  const block = bot.blockAt(p);
  if (!block) return null;
  if (STORAGE_BLOCKS.has(block.name)) return block;
  await forgetChest(c);
  // Its other half may be left, a chest of its own now
  return c.half ? stillThere({ ...c, ...c.half, half: undefined }, false) : null;
}

// Known chests out of sight it goes to see in one go (each could be gone)
const MAX_LOOKS = 3;

/**
 * The chest to use: a remembered one (nearest first; for taking items, one
 * that had them), else the nearest chest or barrel it can see around.
 * Remembered ones are picked from what it has written down, wherever they
 * are: `within` is how far a trip is worth it (any distance for taking what
 * only they hold), and `go` whether it goes to one out of sight. Not one a
 * trip to has to wait, or it couldn't get to lately (see goToKnown);
 * `byOwner`: an order goes at night too, and tries again. `holding` is also
 * told how far off the chest is.
 */
export async function chooseChest(
  holding?: (contents: Record<string, number>, away: number, chest: KnownChest) => boolean,
  ownOnly = false,
  skip: Vec3[] = [],
  { within = holding ? Infinity : STORE_TRIP, go = holding !== undefined, byOwner = false }: { within?: number; go?: boolean; byOwner?: boolean } = {}
): Promise<Block | null> {
  const me = bot.entity.position;
  // Chests already used this time (a full one), and the other half of a double chest
  const skipped = (p: { x: number; y: number; z: number }): boolean => skip.some((q) => sameChest(q, p));
  const known = loadChests()
    .filter((c) => !skip.some((q) => isChestAt(c, { x: q.x, y: q.y, z: q.z, dimension: dimension() })))
    .filter((c) => (!ownOnly || ownChest(c)) && c.dimension === dimension() && me.distanceTo(new Vec3(c.x, c.y, c.z)) <= Math.min(within, reachNow()))
    // A chest never opened (contents unknown) can't be said to hold anything
    .filter((c) => !holding || (c.contents !== null && holding(c.contents, me.distanceTo(new Vec3(c.x, c.y, c.z)), c)))
    .sort((a, b) => me.distanceTo(new Vec3(a.x, a.y, a.z)) - me.distanceTo(new Vec3(b.x, b.y, b.z)));
  let looks = 0;
  for (const c of known) {
    if (isCommandCancelled()) return null;
    if (await tripHeldBack(c, byOwner)) continue;
    const away = bot.blockAt(new Vec3(c.x, c.y, c.z)) === null;
    if (away && go && looks++ >= MAX_LOOKS) break;
    const block = await stillThere(c, go, byOwner);
    if (block) return block;
  }
  // Looking for one that holds something: only chests it knows hold it, never
  // whatever chest is around (architect review: it would open strange chests)
  if (holding) return null;
  const ids = [...STORAGE_BLOCKS].map((n) => bot.registry.blocksByName[n]?.id).filter((id): id is number => id !== undefined);
  if (skip.length === 0) return bot.findBlock({ matching: ids, maxDistance: SEARCH_RADIUS });
  const spot = bot.findBlocks({ matching: ids, maxDistance: SEARCH_RADIUS, count: 32 }).find((p) => !skipped(p));
  return spot ? bot.blockAt(spot) : null;
}

/** The chest or barrel at `p` looked into, walked to first (one it placed and never opened, too): what's in it is remembered. True when it looked in. */
export async function lookIntoAt(p: Vec3): Promise<boolean> {
  try {
    expectOk(await goToKnown(p));
    const block = bot.blockAt(p);
    if (!block || !STORAGE_BLOCKS.has(block.name) || isCommandCancelled()) return false;
    // The nearest spot beside an upstairs chest can be on the wrong side
    // of a floor. Look for a clear view of either half by the existing ways.
    const halves = (): Block[] => {
      const here = bot.blockAt(p);
      if (!here || here.name !== block.name) return [];
      const half = otherHalf(here);
      const next = half && bot.blockAt(new Vec3(half.x, half.y, half.z));
      const back = next && otherHalf(next);
      return next && next.name === here.name && back && back.x === p.x && back.z === p.z ? [here, next] : [here];
    };
    const visible = () => halves().find((b) => canSee(bot.world as unknown as SightWorld, bot.entity.position.offset(0, 1.62, 0), b, REACH));
    let target = visible();
    if (!target) {
      const goal = new InSightOf(block, halves());
      const there = await diggingOnly(() => false, () => placingOnly(() => false, async () => {
        // A partial route can end right below a solid floor. Only start
        // walking once a route reaches a spot with a view of the chest.
        if (!(await pathing.foundWayTo(goal))) throw new Error("I couldn't find a way to see it");
        return goTo(goal);
      }));
      if (wasStopped(there)) return false;
      target = visible();
      if (!target) {
        expectOk(there);
        throw new Error("I can't see it from here");
      }
    }
    if (isCommandCancelled()) return false;
    await useAtHand(target, async () => undefined);
    return true;
  } catch (error) {
    console.log(`Storage: couldn't look into storage at ${at(p)}: ${explain(error)}.`);
    return false;
  }
}

/**
 * True when `a` and `b` are the same chest: the same block, or side by side
 * on one level (a double chest's two halves, remembered one by one). Pure.
 */
export function sameChest(a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }): boolean {
  return a.y === b.y && Math.abs(a.x - b.x) + Math.abs(a.z - b.z) <= 1;
}

// Chests it fills in one go before it gives up (each one full in turn)
export const MAX_CHESTS = 6;

// A chest further off than this that it can't walk up to is left for a while
const FAR_OFF = 32;

/** True when there's a cell right beside a block to open it from: room for it, a floor under it, level with the block or a step down. */
function roomBeside(p: Vec3): boolean {
  const open = (c: Vec3): boolean => bot.blockAt(c)?.boundingBox === "empty";
  return [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) =>
    [0, -1].some((dy) => {
      const feet = p.offset(dx!, dy, dz!);
      return open(feet) && open(feet.offset(0, 1, 0)) && !open(feet.offset(0, -1, 0));
    })
  );
}

/** Anywhere the block is in reach and in sight from: for one with no cell beside it. */
class InSightOf extends pf.goals.Goal {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  constructor(block: Block, private readonly targets: Block[] = [block]) {
    super();
    ({ x: this.x, y: this.y, z: this.z } = block.position);
  }
  override heuristic(node: { x: number; y: number; z: number }): number {
    return Math.max(0, Math.hypot(node.x - this.x, node.y - this.y, node.z - this.z) - REACH + 1);
  }
  override isEnd(node: { x: number; y: number; z: number }): boolean {
    const eye = new Vec3(node.x + 0.5, node.y + 1.62, node.z + 0.5);
    return this.targets.some((b) => canSee(bot.world as unknown as SightWorld, eye, b, REACH));
  }
}

/** Goes to a chest (see goToKnown), opens it, runs `use`, remembers what's inside, closes it. */
export async function withChest<T>(block: Block, use: (open: OpenContainer) => Promise<T>, byOwner = false): Promise<T> {
  expectOk(await goToKnown(block.position, byOwner));
  return useNearbyChest(block, use);
}

// Every retired mine has the same name. Match the chest to a recorded
// room and its actual flight, including when only the entrance is in sight.
async function formerChestSteps(p: Vec3): Promise<Vec3[] | null> {
  const dim = dimension();
  const mines = getPlaces("mine").filter(m => m.dimension === dim && m.name === "first mine" && p.y < m.y - 3);
  if (!mines.length || !loadChests().some(c => c.own && isChestAt(c, { ...p, dimension: dim }))) return null;
  const { formerStairs } = await import("../skills/mine");
  for (const old of mines) {
    const steps = old.details && formerStairs(old, old.details, p);
    if (steps) return steps;
  }
  return null;
}

/** A chest beside the retired stairs is still reachable from their top.
 * Use only the recorded passage and come back before resuming other work. */
async function takeAtChest<T>(block: Block, use: (open: OpenContainer) => Promise<T>, byOwner: boolean): Promise<T> {
  const p = block.position;
  const dim = dimension();
  const steps = await formerChestSteps(p);
  if (!steps) return withChest(block, use, byOwner);
  const { mineGroundBand } = await import("../skills/mine");
  const top = steps[0]!;
  const room = steps[steps.length - 1]!;
  expectOk(await goToKnown(top, byOwner));
  const walk = (q: Vec3) => goTo(new pf.goals.GoalNear(q.x, q.y, q.z, 1), { timeoutMs: 12000 });
  return diggingOnly(() => false, () => placingOnly(() => false, async () => {
    expectOk(await walk(top));
    const { myShelterPlan, shelterMineOpening } = await import("./building");
    const home = myShelterPlan();
    if (home && top.equals(home.plan.exit)) {
      const band = mineGroundBand(home.plan.cells, home.plan.stairs[0]!.y - 1);
      const dirt = shelterMineOpening(home.plan, steps, band).filter(q => knownBlock(q)?.name === "dirt");
      // Walk into the doorway so the normal door opener gives us a clear view.
      if (dirt.length) expectOk(await goTo(new pf.goals.GoalBlock(top.x, top.y, top.z), { timeoutMs: 5000 }));
      for (const q of dirt) {
        const b = knownBlock(q);
        if (isCommandCancelled() || bot.health <= 0 || dimension() !== dim || b?.name !== "dirt" ||
            !canSee(bot.world as unknown as SightWorld, bot.entity.position.offset(0, 1.62, 0), b, REACH))
          throw new Error("I can't safely clear the old mine entrance");
        expectOk(await breakBlock(q));
        console.log(`Storage: cleared dirt from the old stairs at ${q}.`);
      }
    }
    console.log(`Storage: following the old stairs to ${p}.`);
    setStepRule("old stairs", ({ position: b }) =>
      (Math.abs(b.y - room.y) <= 3 && Math.hypot(b.x - room.x, b.z - room.z) <= 5) ||
      steps.some((s) => Math.abs(b.y - s.y) <= 3 && Math.abs(b.x - s.x) <= 1 && Math.abs(b.z - s.z) <= 1));
    const back = [top];
    const active = () => !isCommandCancelled() && bot.health > 0 && dimension() === dim;
    try {
      for (let i = 0; i < steps.length - 1;) {
        i = Math.min(steps.length - 1, i + 8);
        expectOk(await walk(steps[i]!));
        back.push(steps[i]!);
      }
      const here = bot.blockAt(p);
      if (!active() || !here || here.name !== block.name) throw new Error("I couldn't verify the old chest");
      return await useNearbyChest(here, use);
    } finally {
      try {
        for (const q of back.reverse()) {
          if (!active()) break;
          expectOk(await walk(q));
        }
      } finally {
        setStepRule("old stairs", null);
      }
    }
  }));
}

async function useNearbyChest<T>(block: Block, use: (open: OpenContainer) => Promise<T>): Promise<T> {
  const p = block.position;
  const away = bot.entity.position.distanceTo(p);
  // With no cell right beside it to stand in (a barrel in a corner behind a table), a walk up to it only stalled
  // until it gave up: anywhere it can be seen from in reach will do
  const there = await goTo(roomBeside(p) ? new pf.goals.GoalGetToBlock(p.x, p.y, p.z) : new InSightOf(block));
  // And a walk that fails may still have got near enough: opened from there, in reach and in sight
  const fromHere = !there.ok && !wasStopped(there) && canSee(bot.world as unknown as SightWorld, bot.entity.position.offset(0, 1.62, 0), block, REACH);
  if (!fromHere) {
    if (!there.ok && there.reason === "unreachable" && away > FAR_OFF) await noteCouldNot(p, describeFailure(there));
    expectOk(there);
  }
  return useAtHand(block, use);
}

async function useAtHand<T>(block: Block, use: (open: OpenContainer) => Promise<T>): Promise<T> {
  const p = block.position;
  const open = expectOk(await openStorage(block));
  try {
    return await use(open);
  } finally {
    const items = open.containerItems();
    const contents = Object.fromEntries(tally(items));
    const special = specialTools(items);
    const bestBow = bestBowQuality(items);
    await closeStorage(open);
    await noteChest(bot.blockAt(p) ?? block, contents, special, bestBow);
  }
}

/** Opens a chest just to see (and remember) what's inside. */
export async function lookInChest(block: Block, byOwner = false): Promise<Map<string, number>> {
  return withChest(block, async (open) => tally(open.containerItems()), byOwner);
}

// --- Putting things away and taking them out ------------------------------------------

export type StoreResult = {
  stored: Map<string, number>;
  leftOver: Map<string, number>;
  chestAt: string;
  /** Why it couldn't use the chest at all (couldn't get there, couldn't open it). */
  problem?: string;
} | null;

/** How many things `mode` would put away now (what it carries, `keep` aside). */
export function toStoreNow(mode: StoreMode, keep: string[] = []): number {
  return depositsNow(mode, [], keep).reduce((n, d) => n + d.count, 0);
}

/** The first of these places with a chest that isn't in `used`. */
function nextOf(places: Vec3[], used: Vec3[]): Block | null {
  for (const p of places) {
    if (used.some((u) => u.equals(p))) continue;
    const block = bot.blockAt(p);
    if (block && STORAGE_BLOCKS.has(block.name)) return block;
  }
  return null;
}

/**
 * Puts items in its chests, nearest first: what doesn't fit goes in the next
 * one (owner: "why is he stuck with one chest? he has 3"; the nearest was
 * full, and every night a dozen stacks of cobblestone stayed on it). Returns
 * what went in and what didn't fit anywhere (null: no chest). `into`: only
 * in these, in this order.
 */
export async function storeItems(mode: StoreMode, wanted: Wanted[] = [], keep: string[] = [], into?: Vec3[]): Promise<StoreResult> {
  // Snowballs go in as snow blocks, 4 to 1 (16 a slot against 64)
  if (!wanted.some((w) => w.name === "snowball")) await (await import("./surplus")).packSnow();
  let todo = depositsNow(mode, wanted, keep);
  const stored = new Map<string, number>();
  // Its valuables into its treasury (the castle) first, where it has one
  const vault = into ? [] : treasuryChests();
  const valuables = todo.filter((d) => VALUABLE.test(d.stack.name));
  if (vault.length > 0 && valuables.length > 0) {
    const put = await storeItems("items", valuables.map((d) => ({ name: d.stack.name, count: d.count })), keep, vault);
    for (const [name, n] of put?.stored ?? []) stored.set(name, (stored.get(name) ?? 0) + n);
    if (put && put.stored.size > 0) console.log(`Storage: put ${[...put.stored].map(([name, n]) => `${n} ${pretty(name)}`).join(", ")} in my treasury.`);
    if (isCommandCancelled()) return put;
    todo = depositsNow(mode, wanted, keep);
  }
  // (the owner's own order tries every chest)
  const full = BY_ITSELF.has(mode) && !into ? fullChests(todo) : [];
  return storeDeposits(todo, into, full, stored);
}

/** Put away specific stacks when two tools with the same name differ in wear or enchantments. */
export async function storeDeposits(todo: Deposit[], into?: Vec3[], full: Vec3[] = [], stored = new Map<string, number>()): Promise<StoreResult> {
  const used: Vec3[] = [...full];
  let first: Block | null = null;
  let problem: string | undefined;
  let stopped = false;
  for (let n = 0; n < MAX_CHESTS && !isCommandCancelled(); n++) {
    if (n > 0 && todo.length === 0) break; // all in
    const chest = into ? nextOf(into, used) : await chooseChest(undefined, false, used);
    if (!chest || isCommandCancelled()) break;
    first ??= chest;
    if (todo.length === 0) break;
    used.push(chest.position);
    const next: Deposit[] = [];
    let processed = 0;
    try {
      await withChest(chest, async (open) => {
        for (const { stack, count } of todo) {
          if (stopped) break;
          // The bag still shows the first stack until close. The window has
          // the next stack's count and may have fresh copies of its tags.
          const item = (open.items?.() ?? bot.inventory.items()).find((i) => i.type === stack.type && i.count >= 1 &&
            (stack.nbt === undefined || i.nbt === stack.nbt || JSON.stringify(i.nbt) === JSON.stringify(stack.nbt)));
          const moved = item ? await depositInto(open, item, count) : null;
          if (moved?.ok) stored.set(stack.name, (stored.get(stack.name) ?? 0) + moved.value);
          const missed = count - (moved?.ok ? moved.value : 0);
          // Not in this one (full): the next chest
          if (missed > 0 && item) next.push({ stack, count: missed });
          if (moved && !moved.ok && (wasStopped(moved) || moved.reason === "interrupted")) stopped = true;
          processed++;
        }
      });
    } catch (error) {
      stopped ||= error instanceof ActionError && wasStopped(error.result);
      problem = explain(error);
      console.log(`Storage: couldn't use the ${chest.name} at ${chest.position}: ${problem}.`);
    }
    // A failure closing the chest must not send another copy of a tool already stored.
    next.push(...todo.slice(processed));
    todo = next;
    if (stopped) break;
  }
  if (!first && full.length === 0) return null;
  const leftOver = tally(todo.map((d) => ({ name: d.stack.name, count: d.count })));
  if (leftOver.size > 0 && !stopped && !isCommandCancelled()) console.log(`No room in my chests for ${[...leftOver].map(([name, k]) => `${k} ${pretty(name)}`).join(", ")}.`);
  return { stored, leftOver, chestAt: at(first?.position ?? full[0]!), ...(problem && stored.size === 0 ? { problem } : {}) };
}

// What's kept in its treasury: the most valuable things it has
const VALUABLE = /^(diamond|diamond_block|emerald|emerald_block|netherite_(ingot|scrap|block)|ancient_debris|ender_pearl|blaze_rod|nether_star|totem_of_undying|enchanted_golden_apple|enchanted_book|(diamond|netherite)_(sword|pickaxe|axe|shovel|hoe|helmet|chestplate|leggings|boots))$/;
// Its treasury is used from this near (from its home, not from far off)
const TREASURY_NEAR = 96;

/** The chests in its treasury (the castle among its buildings), the nearest first; none without one or far from it. */
function treasuryChests(): Vec3[] {
  const me = bot.entity?.position;
  if (!me) return [];
  const castles = getPlaces("house").filter((p) => p.dimension === dimension() && String(p.details?.["kind"] ?? kindOfOld(String(p.details?.["description"] ?? ""))) === "castle");
  const inIt = (c: KnownChest): boolean =>
    castles.some((h) => c.x >= h.x && c.x < h.x + Number(h.details?.["width"] ?? 0) && c.z >= h.z && c.z < h.z + Number(h.details?.["depth"] ?? 0) && c.y >= h.y && c.y < h.y + Number(h.details?.["height"] ?? 0));
  return loadChests()
    .filter((c) => ownChest(c) && c.dimension === dimension() && inIt(c))
    .map((c) => new Vec3(c.x, c.y, c.z))
    .filter((c) => c.distanceTo(me) <= TREASURY_NEAR)
    .sort((a, b) => a.distanceTo(me) - b.distanceTo(me));
}

/**
 * Puts what `which` picks into the chest at `spot` (a role's storage chest),
 * keeping `keep` of each name on the bot (seeds to replant). Walks there,
 * opens it, deposits, closes it. Without a spot, the nearest known chest.
 * With partial deposits, fill matching stacks even if the rest must go elsewhere.
 * Returns how many went in, or why it couldn't.
 */
export async function depositAt(
  spot: { x: number; y: number; z: number } | null,
  which: (name: string) => boolean,
  keep: Record<string, number> = {},
  partial = false
): Promise<{ stored: number; problem?: string }> {
  // (out of sight isn't gone: it goes and looks)
  if (spot && !bot.blockAt(new Vec3(spot.x, spot.y, spot.z))) {
    const there = await goToKnown(new Vec3(spot.x, spot.y, spot.z));
    if (!there.ok) return { stored: 0, problem: describeFailure(there) };
  }
  const chest = spot ? bot.blockAt(new Vec3(spot.x, spot.y, spot.z)) : await chooseChest();
  if (!chest || !STORAGE_BLOCKS.has(chest.name)) return { stored: 0, problem: spot ? `there's no chest at ${spot.x}, ${spot.y}, ${spot.z} any more` : "I know no chest to put it in" };
  const totals = tally(bot.inventory.items().filter((i) => which(i.name)));
  if (totals.size === 0) return { stored: 0 };
  let stored = 0;
  try {
    await withChest(chest, async (open) => {
      // The window sees the current inventory, including meals eaten on the walk.
      const items = () => open.items?.() ?? bot.inventory.items();
      const current = partial ? tally(items()) : totals;
      for (const name of totals.keys()) {
        let left = (current.get(name) ?? 0) - (keep[name] ?? 0);
        while (left > 0) {
          const item = items().find((i) => i.name === name);
          if (!item) break;
          const count = Math.min(left, item.count, partial ? roomInContainer(open, item) : Infinity);
          if (count === 0) break;
          const moved = await depositInto(open, item, count);
          if (!moved.ok) {
            if (wasStopped(moved) || moved.reason === "interrupted") return;
            console.log(`Couldn't put ${name} in the chest: ${describeFailure(moved)}`);
            break;
          }
          stored += moved.value;
          left -= moved.value;
        }
      }
    });
  } catch (error) {
    return { stored, problem: explain(error) };
  }
  return { stored };
}

export type TakeResult = {
  taken: Map<string, number>;
  missing: string[];
  full: boolean;
  /** Something that's there didn't all come out (no room for it, or the taking failed). */
  failed: boolean;
  chestAt: string;
  /** Why it couldn't use the chest at all. */
  problem?: string;
} | null;

/**
 * Takes items (or everything, with no list) from the chest that has them.
 * `ownOnly`: only from its own chests that had them (the planner), never the
 * nearest chest around. `from`: out of this one. `within`: how far off it
 * goes for them (what each is worth, unless given). `byOwner`: an order goes
 * any distance, to a chest that had them and no other; when it can't, it
 * says which one and why. `except`: never out of these.
 */
export async function takeItems(wanted: Wanted[] | null, ownOnly = false, from?: Block, within?: number, byOwner = false, except: Vec3[] = []): Promise<TakeResult> {
  const has = (contents: Record<string, number>, name: string): boolean => Object.keys(contents).some(itemMatcher(name));
  const holds = wanted
    ? (contents: Record<string, number>, away: number, c: KnownChest): boolean =>
        wanted.some((w) => (byOwner || (within === undefined ? away <= worthTrip(w.name) && (worthTrip(w.name) === Infinity || !downBelow(c)) : away <= within)) && has(contents, w.name))
    : undefined;
  let chest = from ?? (holds || ownOnly ? await chooseChest(holds ?? (() => true), ownOnly, except, { ...(holds ? {} : { within: STORE_TRIP }), byOwner }) : await chooseChest());
  if (!chest && !ownOnly && holds) {
    const known = isCommandCancelled() ? undefined : whereItIs((c) => wanted!.some((w) => has(c, w.name)));
    if (known) return { taken: new Map(), missing: [], full: false, failed: false, chestAt: at(known), problem: await whyNotTo(known, byOwner) };
    chest = await chooseChest();
  }
  if (!chest) return null;
  const taken = new Map<string, number>();
  const missing: string[] = [];
  let full = false;
  let failed = false;

  try {
    await takeAtChest(chest, async (open) => {
      const asks: Wanted[] = wanted ?? [...tally(open.containerItems()).keys()].map((name) => ({ name, count: null }));
      for (const w of asks) {
        const matches = itemMatcher(w.name);
        let left = w.count ?? Infinity;
        const there = open.containerItems().filter((i) => matches(i.name));
        if (w.name === "bow") there.sort((a, b) => bowQuality(b) - bowQuality(a));
        if (there.length === 0) missing.push(pretty(w.name));
        for (const item of there) {
          if (left <= 0 || full) break;
          const want = Math.min(item.count, left);
          const moved = await withdrawFrom(open, item, want);
          if (!moved.ok || moved.value < want) failed = true;
          if (moved.ok) {
            taken.set(item.name, (taken.get(item.name) ?? 0) + moved.value);
            left -= moved.value;
          } else {
            console.log(`Couldn't take ${item.name}: ${describeFailure(moved)}`);
            full = moved.reason === "full";
            if (wasStopped(moved) || moved.reason === "interrupted") return;
          }
        }
      }
    }, byOwner);
  } catch (error) {
    return { taken, missing, full, failed: true, chestAt: at(chest.position), problem: explain(error) };
  }
  return { taken, missing, full, failed, chestAt: at(chest.position) };
}

/** The nearest chest it knows that holds something (this dimension's first), whoever's it is. */
function whereItIs(holding: (contents: Record<string, number>) => boolean): KnownChest | undefined {
  const me = bot.entity.position;
  const away = (c: KnownChest): number => (c.dimension === dimension() ? 0 : 1e9) + me.distanceTo(new Vec3(c.x, c.y, c.z));
  return loadChests().filter((c) => c.contents !== null && holding(c.contents)).sort((a, b) => away(a) - away(b))[0];
}

async function whyNotTo(c: KnownChest, byOwner: boolean): Promise<string> {
  if (c.dimension !== dimension()) return `it's in ${dimensionName(c.dimension)}`;
  // (what it couldn't do just now is kept for it too)
  return ((await tripHeldBack(c, byOwner)) ?? (await tripHeldBack(c)))?.detail ?? "I couldn't get there";
}

// Its shelter's chests count as its own (older memory has no "own" mark)
const SHELTER_CHEST_RANGE = 8;

/** True for a chest of its own: one it placed, or one in its shelter. Never the owner's or one it found. */
export function ownChest(c: KnownChest): boolean {
  if (c.own) return true;
  const home = shelter();
  return home !== null && new Vec3(home.x, home.y, home.z).distanceTo(new Vec3(c.x, c.y, c.z)) <= SHELTER_CHEST_RANGE;
}

/**
 * How many of an item (exact name or group like "logs") its own chests
 * hold, as last seen, in this dimension: all of them, however far off, or
 * those within `range`. Only its own: the owner's chests it has looked into
 * are the owner's.
 */
export function storedNear(itemName: string, range = Infinity, which: (c: KnownChest) => boolean = () => true): number {
  if (!bot.entity) return 0;
  const matches = itemMatcher(itemName);
  const me = bot.entity.position;
  return loadChests()
    .filter((c) => ownChest(c) && which(c) && c.dimension === dimension() && me.distanceTo(new Vec3(c.x, c.y, c.z)) <= Math.min(range, reachNow()))
    .reduce((n, c) => n + Object.entries(c.contents ?? {}).filter(([name]) => matches(name)).reduce((m, [, k]) => m + k, 0), 0);
}

/** How many of exactly this item all its own chests hold, as last seen, wherever they are. */
export const storedOwn = (name: string): number => storedOwnWhere((n) => n === name);

/** The same, with everything that shares its limit (saplings of all kinds). */
export const storedLike = (name: string): number => storedOwnWhere((n) => limitKey(n) === limitKey(name));

/** The same, without those that are enchanted or named (core/commonTools). */
export const storedPlain = (name: string): number => storedOwn(name) - loadChests().filter(ownChest).reduce((n, c) => n + (c.contents === null ? 0 : (c.special?.[name] ?? 0)), 0);

/** The same as storedOwn, of every item `which` picks. */
export function storedOwnWhere(which: (name: string) => boolean): number {
  return loadChests()
    .filter(ownChest)
    .reduce((n, c) => n + Object.entries(c.contents ?? {}).reduce((m, [name, k]) => m + (which(name) ? k : 0), 0), 0);
}

/** How many of it go in one slot. */
export const stackSize = (name: string): number => bot.registry.itemsByName[name]?.stackSize ?? 64;

/** A chest's slots (a double chest has both halves'). */
export const slotsOf = (c: KnownChest): number => (c.half ? 54 : 27);

/** The slots these take up, at least (in full stacks). */
export const slotsUsed = (contents: Record<string, number>): number => Object.entries(contents).reduce((n, [name, k]) => n + Math.ceil(k / stackSize(name)), 0);

/**
 * The chests it knows were full, near ones too: trying its shelter's six
 * full chests first, it never got to the empty ones in its buildings, and
 * added another chest in its shelter instead (every look into a chest keeps
 * what it knows of it up to date). Nearby, a matching stack can still
 * take a whole deposit. The open container gets the final check.
 */
export function fullChests(todo: readonly Deposit[] = []): Vec3[] {
  return loadChests()
    .filter((c) => c.dimension === dimension() && c.contents !== null)
    .filter((c) => slotsUsed(c.contents!) >= slotsOf(c))
    .filter((c) => {
      if (!todo.length || !ownChest(c) || bot.entity.position.distanceTo(new Vec3(c.x, c.y, c.z)) > SHELTER_CHEST_RANGE) return true;
      return !todo.some(({ stack, count }) => {
        const size = stackSize(stack.name);
        const partial = (c.contents![stack.name] ?? 0) % size;
        return partial > 0 && partial + count <= size;
      });
    })
    .map((c) => new Vec3(c.x, c.y, c.z));
}

/** Its chests in its shelter. */
export function homeChests(): KnownChest[] {
  const home = shelter();
  return home === null ? [] : loadChests().filter((c) => c.dimension === dimension() && new Vec3(home.x, home.y, home.z).distanceTo(new Vec3(c.x, c.y, c.z)) <= SHELTER_CHEST_RANGE);
}

/** Its own stores a short walk away, without a trip down the mine. */
export function nearbyStores(): KnownChest[] {
  const me = bot.entity.position;
  const range = Math.min(NEAR_TRIP, reachNow());
  return ownChestsWith(() => true).filter((c) => me.distanceTo(new Vec3(c.x, c.y, c.z)) <= range && !downBelow(c));
}

/** How many of an item its own chests near enough to be worth going to for it hold (only the near ones while long trips have to wait). */
export function storedInReach(itemName: string): number {
  const worth = worthTrip(itemName);
  return storedNear(itemName, longTripsWait() ? Math.min(NEAR_TRIP, worth) : worth, (c) => worth === Infinity || !downBelow(c));
}

// A chest this far under its home is down its mine
const DOWN_THE_MINE = 10;

/** True for a chest down its mine while it's up at home or outside: a long way down and back, only for what's precious. */
function downBelow(c: { y: number }): boolean {
  const home = shelter();
  return home !== null && bot.entity.position.y >= home.y - DOWN_THE_MINE && c.y < home.y - DOWN_THE_MINE;
}

/** Where its own chests that hold something are, however far off (this dimension). */
export function ownChestsWith(holding: (contents: Record<string, number>) => boolean): KnownChest[] {
  return loadChests().filter((c) => ownChest(c) && c.dimension === dimension() && c.contents !== null && holding(c.contents));
}

/** How many of `names` it last saw in the chests at `spots` of `where`, wherever it is now. */
export function storedThere(spots: { x: number; y: number; z: number }[], where: string, names: string[]): number {
  return loadChests()
    .filter((c) => c.dimension === where && spots.some((s) => s.x === c.x && s.y === c.y && s.z === c.z))
    .reduce((n, c) => n + names.reduce((m, name) => m + (c.contents?.[name] ?? 0), 0), 0);
}

/** Where an item is stored, from what it saw in its chests: "12 diamonds in the chest at x, y, z (checked 2 h ago)", with the dimension when it's another one. */
export function whereStored(itemName: string): string[] {
  const matches = itemMatcher(itemName);
  const found: string[] = [];
  for (const c of [...loadChests()].sort((a, b) => Number(b.dimension === dimension()) - Number(a.dimension === dimension()))) {
    const here = Object.entries(c.contents ?? {}).filter(([name]) => matches(name));
    if (here.length > 0) found.push(`${countList(new Map(here))} in the chest at ${at(c)}${c.dimension === dimension() ? "" : ` in ${dimensionName(c.dimension)}`} (checked ${ago(c.seenAt)})`);
  }
  return found;
}

/** A short "what's inside" for chat: all its gear and precious things, then what there's most of, up to `max` kinds. */
export function describeContents(contents: Map<string, number>, max = 10): string {
  if (contents.size === 0) return "nothing";
  const matters = (name: string): number => (gearKind(name) !== null ? 2 : itemValue(name) === 3 || ALSO_PRECIOUS.test(name) ? 1 : 0);
  const sorted = [...contents.entries()].sort((a, b) => matters(b[0]) - matters(a[0]) || b[1] - a[1]);
  const shown = sorted.slice(0, Math.max(max, sorted.filter(([name]) => matters(name) > 0).length));
  const more = sorted.length > shown.length ? ` and ${sorted.length - shown.length} more kinds` : "";
  return `${countList(new Map(shown))}${more}`;
}

// --- Making room ---------------------------------------------------------------------


/** True when there's no free slot (crafting then would lose its result). */
export function inventoryFull(): boolean {
  return bot.inventory.emptySlotCount() === 0;
}
