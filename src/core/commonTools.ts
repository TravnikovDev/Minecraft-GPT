// Path: src/core/commonTools.ts
// Wooden and stone tools: cheap and made again and again, so only so many
// are kept (core/stockLimits). One that's enchanted or has a name is never
// one of those: it isn't counted and never thrown away.

import type { Item } from "prismarine-item";

// A barely working enchanted bow may only last a few shots.
export function bowQuality(i: Item): number {
  const uses = (i.maxDurability ?? 0) - (i.durabilityUsed ?? 0);
  try {
    const score = uses * (1 + i.enchants.reduce((n, e) => n + e.lvl, 0));
    return Number.isFinite(score) ? score : uses;
  } catch {
    // Unknown enchantments must not prevent closing a chest.
    return uses;
  }
}

export function bestBowQuality(items: Item[]): number {
  return Math.max(0, ...items.filter((i) => i.name === "bow").map(bowQuality));
}

/** Plain boats and rafts for travel. A boat with a chest is storage. */
export function travelBoat(name: string): boolean {
  return /^[a-z_]+_(boat|raft)$/.test(name) && !name.includes("_chest_");
}

/** True for a wooden or stone tool (a sword is one too). */
export const isCommonTool = (name: string): boolean => /^(wooden|stone)_(pickaxe|axe|shovel|hoe|sword)$/.test(name);

/** True with no enchantment and no name of its own (when that can't be told: false). */
export function isPlain(item: Pick<Item, "enchants" | "customName">): boolean {
  try {
    return (item.enchants ?? []).length === 0 && !item.customName;
  } catch {
    return false;
  }
}

/** The plain ones of a tool, the most worn first. */
export const plainOnes = (items: Item[], name: string): Item[] =>
  items.filter((i) => i.name === name && isPlain(i)).sort((a, b) => (b.durabilityUsed ?? 0) - (a.durabilityUsed ?? 0));

/** How many of each common tool or travel boat are enchanted or named. */
export function specialTools(items: Item[]): Record<string, number> {
  const special: Record<string, number> = {};
  for (const i of items) if ((isCommonTool(i.name) || travelBoat(i.name)) && !isPlain(i)) special[i.name] = (special[i.name] ?? 0) + i.count;
  return special;
}
