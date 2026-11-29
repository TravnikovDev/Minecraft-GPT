// Path: src/building/materials.ts
// What a house takes, all the way down: from its blocks through everything
// crafted and smelted on the way to what has to be in its chests or found.
// Pure over the game's recipes.

import { SMELTING } from "../skills/techTree";
import { flowerOf, itemOf, kindOf, type Piece } from "./pieces";

/** One recipe: what it makes at a time, and what goes in. */
export type Recipe = { makes: number; takes: Record<string, number> };
/** The recipe the game has for an item (the one this house would use), or null. */
export type RecipeOf = (item: string) => Recipe | null;

// Dug, cut, hunted or picked: never made from something else
const RAW =
  /^([a-z_]+_(log|wool)|wool|cobblestone|cobbled_deepslate|andesite|diorite|granite|tuff|sand|coal|clay_ball|iron_ingot|dirt|dandelion|poppy|blue_orchid|allium|azure_bluet|(red|orange|white|pink)_tulip|oxeye_daisy|cornflower|lily_of_the_valley|[a-z_]+_sapling|fern|dead_bush|cactus)$/;

/** Made with any wood there is: counted in planks of any kind, like a player would. */
const ANY_WOOD: Record<string, Recipe> = {
  chest: { makes: 1, takes: { planks: 8 } },
  crafting_table: { makes: 1, takes: { planks: 4 } },
  barrel: { makes: 1, takes: { planks: 7 } },
  stick: { makes: 4, takes: { planks: 2 } },
  bed: { makes: 1, takes: { planks: 3, wool: 3 } },
};

/** The item a bill counts for a block: any bed is "bed". */
export const billItem = (block: string): string => (kindOf(block) === "bed" ? "bed" : itemOf(block));

/** How many of each item the pieces take. */
export function countPieces(pieces: Iterable<Piece>): Map<string, number> {
  const out = new Map<string, number>();
  const add = (name: string): void => void out.set(name, (out.get(name) ?? 0) + 1);
  for (const piece of pieces) {
    if (piece.part) continue;
    add(billItem(piece.block));
    const flower = flowerOf(piece.block);
    if (flower) add(flower);
  }
  return out;
}

export type Step = { how: "get" | "smelt" | "craft"; item: string; count: number };
/**
 * What it takes to have `wanted` with `stock` to start from: `raw` is what's
 * still to be found, `uses` what comes out of the stock, `smelts` what goes
 * through a furnace, and `steps` the order to do it in.
 */
export type Bill = { raw: Map<string, number>; uses: Map<string, number>; smelts: Map<string, number>; steps: Step[] };

/** Works out what it takes (see Bill). An item with no way to make it is in `raw`. */
export function billFor(wanted: Map<string, number>, recipeOf: RecipeOf, stock: Map<string, number> = new Map()): Bill {
  const bill: Bill = { raw: new Map(), uses: new Map(), smelts: new Map(), steps: [] };
  const left = new Map(stock);
  const spare = new Map<string, number>(); // made along the way, over what was needed
  const add = (to: Map<string, number>, item: string, n: number): void => void to.set(item, (to.get(item) ?? 0) + n);
  const need = (item: string, count: number, depth: number): void => {
    let n = count;
    const take = (from: Map<string, number>, used?: Map<string, number>): void => {
      const k = Math.min(n, from.get(item) ?? 0);
      if (k <= 0) return;
      from.set(item, from.get(item)! - k);
      if (used) add(used, item, k);
      n -= k;
    };
    take(spare);
    take(left, bill.uses);
    if (n <= 0) return;
    const input = SMELTING[item];
    if (input && item !== "charcoal" && !RAW.test(item)) {
      need(input, n, depth + 1);
      add(bill.smelts, item, n);
      bill.steps.push({ how: "smelt", item, count: n });
      return;
    }
    const recipe = RAW.test(item) ? null : (ANY_WOOD[item] ?? recipeOf(item));
    if (!recipe || depth > 8) {
      add(bill.raw, item, n);
      bill.steps.push({ how: "get", item, count: n });
      return;
    }
    const times = Math.ceil(n / recipe.makes);
    for (const [part, k] of Object.entries(recipe.takes)) need(part, k * times, depth + 1);
    add(spare, item, times * recipe.makes - n);
    bill.steps.push({ how: "craft", item, count: times * recipe.makes });
  };
  for (const [item, n] of wanted) need(item, n, 0);
  return bill;
}

type RegistryRecipe = { result: { id: number; count: number }; inShape?: Array<Array<number | null>>; ingredients?: Array<number | null> };
type Registry = { recipes: Record<number, RegistryRecipe[]>; itemsByName: Record<string, { id: number } | undefined>; items: Record<number, { name: string } | undefined> };

/**
 * The game's recipes as RecipeOf. Planks are cut from their own wood's logs;
 * "planks" (of any kind) from `wood`'s, the wood there's most of.
 */
export function recipesOf(registry: Registry, wood: string): RecipeOf {
  return (item) => {
    if (item === "planks") return { makes: 4, takes: { [`${wood}_log`]: 1 } };
    if (item.endsWith("_planks")) return { makes: 4, takes: { [item.replace(/_planks$/, "_log")]: 1 } };
    const id = registry.itemsByName[item]?.id;
    const recipe = id === undefined ? undefined : registry.recipes[id]?.[0];
    if (!recipe) return null;
    const takes: Record<string, number> = {};
    for (const part of (recipe.inShape?.flat() ?? recipe.ingredients ?? []).filter((x): x is number => x !== null && x !== undefined && x >= 0)) {
      const name = registry.items[part]?.name;
      if (!name) return null;
      takes[name] = (takes[name] ?? 0) + 1;
    }
    return { makes: recipe.result.count, takes };
  };
}

/** What there is to build with: what it has (its own needs aside), what it can find, and how much it will smelt. */
export type Supplies = { stock: Map<string, number>; finds: Map<string, number>; smelts: number };

/** How many raw things a house's bill takes that can't be had. */
export const shortBy = (bill: Bill, s: Supplies): number => [...bill.raw].reduce((sum, [item, n]) => sum + Math.max(0, n - (s.finds.get(item) ?? 0)), 0);

// Sand for a few windows (6 glass are 16 panes)
const SAND_FOR_WINDOWS = 6;

/** True when there's glass for windows, or sand for it. */
export function canGlaze(s: Supplies): boolean {
  const all = (item: string): number => (s.stock.get(item) ?? 0) + (s.finds.get(item) ?? 0);
  return all("glass") + all("sand") >= SAND_FOR_WINDOWS || all("glass_pane") >= SAND_FOR_WINDOWS;
}

/** What's wrong with a house's bill, in words: what can't be had, and too much for the furnace. */
export function cantHave(bill: Bill, s: Supplies): string[] {
  const problems: string[] = [];
  for (const [item, n] of bill.raw) {
    const can = s.finds.get(item) ?? 0;
    if (n <= can) continue;
    const have = s.stock.get(item) ?? 0;
    problems.push(
      have + can === 0
        ? `It takes ${n} ${item}, and there's none to be had at all: leave out everything made from it${item === "sand" ? " (glass, glass_pane)" : ""}.`
        : `It takes ${have + n} ${item}: there are ${have}${can > 0 ? `, and about ${can} more can be found` : ", and none can be found near"}. Use ${n - can} less of it (and of what's made from it).`
    );
  }
  const smelted = [...bill.smelts.values()].reduce((a, b) => a + b, 0);
  if (smelted > s.smelts) problems.push(`It takes ${smelted} smelts (${[...bill.smelts].map(([item, n]) => `${n} ${item}`).join(", ")}); ${s.smelts} at most.`);
  return problems;
}
