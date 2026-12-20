// Path: src/core/stockLimits.ts
// How much of the cheap things it keeps (the numbers are in core/limits).
// Seeds, dirt, wooden and stone tools (core/commonTools: plain ones only),
// saplings, flowers, the stones it digs through and everything else that
// stacks (petals, bones, string...) pile up faster than they're used and
// would fill every chest; what's over the limit is thrown away. What's in
// KEEP.noLimit (cobblestone, coal, minerals...), what's never thrown, what
// doesn't stack apart from travel boats and what's enchanted or named has no limit.

import { bot } from "./body";
import { isCommonTool, travelBoat } from "./commonTools";
import { KEEP } from "./limits";

type Limit = {
  /** The most it keeps in its chests. */
  chests: number;
  /** What it may carry on top of that, for its own work. */
  carried: number;
};

const SAPLING = /^([a-z_]+_sapling|mangrove_propagule)$/;

/** True for a sapling of any kind (a mangrove's too). */
export const isSapling = (name: string): boolean => SAPLING.test(name);

const FLOWERS = new Set<string>([...KEEP.flowers.small, ...KEEP.flowers.tall]);

/** True for a stone it digs through and keeps only so much of. */
export const isStone = (name: string): boolean => name in KEEP.stones;

function limitFor(name: string): Limit | null {
  if (travelBoat(name)) return { chests: KEEP.boats, carried: 0 };
  const most = KEEP.stones[name] ?? KEEP.others[name] ?? (isSapling(name) ? KEEP.saplings : FLOWERS.has(name) ? KEEP.flowers.each : undefined);
  if (most !== undefined) return { chests: most, carried: 0 };
  // (3 pickaxes go down its mine with it)
  if (isCommonTool(name)) return { chests: KEEP.tools.chests, carried: name.endsWith("_pickaxe") ? KEEP.tools.pickaxesInBag : KEEP.tools.bag };
  const rock = KEEP.rock[name];
  if (rock !== undefined) return { chests: rock, carried: 128 };
  const food = KEEP.food[name];
  if (food !== undefined) return { chests: food, carried: KEEP.carried.food };
  // (a name with a space is an enchanted or named thing: never too many)
  if (name.includes(" ") || neverThrown(name) || KEEP.noLimit.includes(name) || name.endsWith("_ore")) return null;
  const stack = bot?.registry?.itemsByName?.[name]?.stackSize ?? 64;
  return stack > 1 ? { chests: KEEP.otherStacks * stack, carried: stack } : null;
}

/** What shares its limit with `name` has the same key (saplings, all kinds); anything else its own. */
/**
 * What a job is gathering right now (the house's materials): never thrown away
 * or put away till it has them. The mine threw out the diorite it had just
 * mined for the house, its deep chests being full of it, and mined it again.
 */
export const gathering = new Set<string>();

export const limitKey = (name: string): string => (travelBoat(name) ? "boats" : isSapling(name) ? "saplings" : name);

/** True for what's never thrown away, not even to make room. */
export const neverThrown = (name: string): boolean => (KEEP.never as readonly string[]).includes(name) || (KEEP.storedGear as readonly string[]).includes(name);

/** The most of `name` (with what shares its limit) it keeps in its chests, all together; null: no limit. */
export const stockLimit = (name: string): number | null => limitFor(name)?.chests ?? null;

/**
 * How much of what it carries is too much to keep: over what it carries for
 * its work, and no room left for it under the limit with `stored` in its
 * chests (what shares its limit counted too). 0 for anything without a
 * limit. Pure.
 */
export function carriedSurplus(name: string, carried: number, stored: number): number {
  const limit = limitFor(name);
  if (!limit) return 0;
  const spare = Math.max(0, carried - limit.carried);
  return Math.min(spare, Math.max(0, spare + stored - limit.chests));
}

/** How many more of `name` may go in its chests, with `stored` there now. */
export const roomUnderLimit = (name: string, stored: number): number => Math.max(0, (stockLimit(name) ?? Infinity) - stored);

/**
 * Odds and ends it doesn't keep in its chests at all. Only ever cleared out
 * of its chests, never out of its bag (what it carries may be for the job
 * it's on). `total`: how many its chests hold; `paving`: its mine's stairs
 * are paved, so stair blocks have a use.
 */
export function oddAndEnd(name: string, total: number, paving: boolean): boolean {
  if (name === "cobblestone_stairs") return !paving;
  return /_fence$/.test(name) && total <= KEEP.oddFences;
}

/** How many of `count` to let go to free a slot: a few past whole stacks, of the cheapest blocks only. Pure. */
export function trimmed(name: string, count: number, stack: number): number {
  if (name !== "dirt" && !isStone(name)) return 0;
  const over = count % stack;
  return count > stack && over <= KEEP.leftover ? over : 0;
}
