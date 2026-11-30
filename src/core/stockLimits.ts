// Path: src/core/stockLimits.ts
// How much of the cheap things it keeps in all its chests. Seeds, dirt,
// wooden and stone tools (core/commonTools: plain ones only), the stones it
// digs through and smooth basalt pile up faster than they're used and would
// fill every chest; what's over the limit is thrown away. Cobblestone and cobbled
// deepslate have no limit (they're building material), and nothing that
// isn't named here is ever thrown away for being too much.

import { isCommonTool } from "./commonTools";

type Limit = {
  /** The most it keeps in its chests. */
  chests: number;
  /** What it may carry on top of that, for its own work. */
  carried: number;
};

const STONES = /^(andesite|diorite|granite|gravel|tuff)$/;
// (its houses are built of all of these but gravel)
const STONE_KEPT = 256;
const GRAVEL_KEPT = 64;
// (it gets some digging by a geode, and its houses are built of it)
const BASALT_KEPT = 128;
const SAPLING = /^([a-z_]+_sapling|mangrove_propagule)$/;

/** True for a sapling of any kind (a mangrove's too). */
export const isSapling = (name: string): boolean => SAPLING.test(name);

/** It collects no more saplings with this many, all kinds together, on it and in its chests. */
export const MOST_SAPLINGS = 64;

function limitFor(name: string): Limit | null {
  if (name === "wheat_seeds") return { chests: 128, carried: 64 };
  if (name === "dirt") return { chests: 128, carried: 16 };
  if (STONES.test(name)) return { chests: name === "gravel" ? GRAVEL_KEPT : STONE_KEPT, carried: 0 };
  if (name === "smooth_basalt") return { chests: BASALT_KEPT, carried: 0 };
  if (isSapling(name)) return { chests: 64, carried: 8 };
  // (3 pickaxes go down its mine with it)
  if (isCommonTool(name)) return { chests: 4, carried: name.endsWith("_pickaxe") ? 3 : 1 };
  return null;
}

// Only a geode has these, and what's taken out of one doesn't come back
const FROM_GEODES = /^(amethyst_block|calcite)$/;

/** True for what's never thrown away, not even to make room. */
export const neverThrown = (name: string): boolean => FROM_GEODES.test(name);

/** The most of `name` it keeps in its chests, all together; null: no limit. */
export const stockLimit = (name: string): number | null => limitFor(name)?.chests ?? null;

/**
 * How much of what it carries is too much to keep: over what it carries for
 * its work, and no room left for it under the limit with `stored` in its
 * chests. 0 for anything without a limit. Pure.
 */
export function carriedSurplus(name: string, carried: number, stored: number): number {
  const limit = limitFor(name);
  if (!limit) return 0;
  const spare = Math.max(0, carried - limit.carried);
  return Math.min(spare, Math.max(0, spare + stored - limit.chests));
}

/** How many more of `name` may go in its chests, with `stored` there now. */
export const roomUnderLimit = (name: string, stored: number): number => Math.max(0, (stockLimit(name) ?? Infinity) - stored);

// Common flowers it picks up on its way and has no use for (not the rare
// ones: the wither rose, the torchflower...)
const FLOWER = /^(dandelion|poppy|blue_orchid|allium|azure_bluet|(red|orange|white|pink)_tulip|oxeye_daisy|cornflower|lily_of_the_valley|sunflower|lilac|rose_bush|peony)$/;
// A fence or two left over from a job; more than that is a stock
const ODD_FENCES = 3;

/**
 * Odds and ends it doesn't keep in its chests at all. Only ever cleared out
 * of its chests, never out of its bag (what it carries may be for the job
 * it's on). `total`: how many its chests hold; `paving`: its mine's stairs
 * are paved, so stair blocks have a use.
 */
export function oddAndEnd(name: string, total: number, paving: boolean): boolean {
  if (FLOWER.test(name)) return true;
  if (name === "cobblestone_stairs") return !paving;
  return /_fence$/.test(name) && total <= ODD_FENCES;
}

// A few left over past whole stacks take a slot of their own
const FEW = 8;

/** How many of `count` to let go to free a slot: a few past whole stacks, of the cheapest blocks only. Pure. */
export function trimmed(name: string, count: number, stack: number): number {
  if (name !== "dirt" && !STONES.test(name)) return 0;
  const over = count % stack;
  return count > stack && over <= FEW ? over : 0;
}
