// Path: src/core/lootWorth.ts
// What the things a death dropped are worth going back for: gear and
// minerals that take long to get again count, blocks and food don't.

import { oreProducts } from "./ore";

const WORTH: ReadonlyArray<readonly [RegExp, number]> = [
  [/^netherite_|^ancient_debris$|^elytra$|shulker_box$|^totem_of_undying$|^enchanted_golden_apple$/, 60],
  [/^diamond_./, 30],
  [/^(diamond|emerald|ender_eye|ender_pearl|blaze_rod|golden_apple|enchanted_book)$/, 10],
  // (iron gear: hours to get again, and two pieces were never "cheap")
  [/^iron_(helmet|chestplate|leggings|boots|sword|pickaxe|axe)$|^(shield|bow|crossbow|trident)$/, 10],
  [/^(iron|gold)_ingot$|^raw_(iron|gold)$/, 1],
];

// Worth this much: always gone back for
export const VALUABLE = 20;

const FROM_ORE = /^(coal|raw_(iron|gold|copper)|emerald|diamond|lapis_lazuli|redstone)$/;

/** True for what ore gives. */
export const fromOre = (name: string): boolean => FROM_ORE.test(name) || oreProducts.has(name);

/** What a death's things are worth together (what it had isn't known: as much as anything). Pure. */
export function lootWorth(items: Record<string, number> | undefined): number {
  if (!items) return Infinity;
  return Object.entries(items).reduce((sum, [name, n]) => sum + n * (WORTH.find(([which]) => which.test(name))?.[1] ?? 0), 0);
}
