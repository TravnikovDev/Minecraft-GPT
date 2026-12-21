// Path: src/skills/oreCaps.ts
// Ores it stops mining once it owns plenty (how much is in core/limits).
// Counted in raw ore, ingots and blocks (9 each), in its own chests and
// carried (what it carries goes in them).

import { bot } from "../core/body";
import { STOP_COLLECTING } from "../core/limits";
import { trash } from "../actions/tripInventory";
import { storedOwn } from "../actions/storage";

// What counts as owning some of each capped ore, and how many each is worth
const OWNED_AS: Record<string, Array<[string, number]>> = {
  copper: [
    ["raw_copper", 1],
    ["copper_ingot", 1],
    ["raw_copper_block", 9],
    ["copper_block", 9],
  ],
  // (charcoal burns just as well)
  coal: [
    ["coal", 1],
    ["charcoal", 1],
    ["coal_block", 9],
  ],
};

/** How much of an ore kind ("copper") it owns, in raw ore. Pure over `count`. */
export function ownedOre(kind: string, count: (item: string) => number): number {
  return (OWNED_AS[kind] ?? []).reduce((n, [item, each]) => n + each * count(item), 0);
}

/** True when it owns enough of this ore kind that it isn't mined any more. Pure over `count`. */
export function oreCappedBy(kind: string, count: (item: string) => number): boolean {
  const cap = STOP_COLLECTING.ores[kind];
  return cap !== undefined && ownedOre(kind, count) >= cap;
}

/** The ore kind of a block or drop name ("deepslate_copper_ore", "raw_copper" -> "copper"), or null. */
export function oreKindOf(name: string): string | null {
  const m = /^(?:deepslate_|nether_|raw_)?([a-z]+?)(?:_ore)?$/.exec(name);
  return m && m[1]! in STOP_COLLECTING.ores ? m[1]! : null;
}

/**
 * The live check: carried and in all its own chests, wherever they are and
 * whatever is in reach just now (shut in for the night only the chests by
 * it are, and a vein of copper was mined out with stacks of it at home).
 */
export function oreCapped(name: string): boolean {
  const kind = oreKindOf(name);
  if (!kind) return false;
  if (kind === "copper" && trash("raw_copper")) return true;
  const carried = (item: string): number => (bot.inventory?.items() ?? []).filter((i) => i.name === item).reduce((n, i) => n + i.count, 0);
  return oreCappedBy(kind, (item) => carried(item) + storedOwn(item));
}
