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

// Dug, cut, hunted or picked (leaves with shears): never made from something else
const RAW =
  /^([a-z_]+_(log|wool)|wool|cobblestone|cobbled_deepslate|andesite|diorite|granite|tuff|calcite|smooth_basalt|amethyst_block|(red_)?sand|([a-z]+_)*terracotta|mud|moss_block|snowball|bamboo|raw_copper|lapis_lazuli|redstone|bone_meal|wheat|pumpkin|vine|[a-z_]+_dye|coal|clay_ball|iron_ingot|dirt|dandelion|poppy|blue_orchid|allium|azure_bluet|(red|orange|white|pink)_tulip|oxeye_daisy|cornflower|lily_of_the_valley|[a-z_]+_sapling|[a-z_]+_leaves|fern|dead_bush|cactus)$/;

/** Made with any wood there is: counted in planks of any kind, like a player would. */
const ANY_WOOD: Record<string, Recipe> = {
  bookshelf: { makes: 1, takes: { planks: 6, book: 3 } },
  chest: { makes: 1, takes: { planks: 8 } },
  crafting_table: { makes: 1, takes: { planks: 4 } },
  stick: { makes: 4, takes: { planks: 2 } },
  bed: { makes: 1, takes: { planks: 3, wool: 3 } },
  composter: { makes: 1, takes: { planks: 6 } },
  smithing_table: { makes: 1, takes: { planks: 4, iron_ingot: 2 } },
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

// What a furnace and stone tools are made of: any of these stones
const STONE_ANY = /^(furnace|smoker|blast_furnace|stone_(pickaxe|axe|shovel|hoe|sword))$/;
const STONE_KINDS = ["cobbled_deepslate", "blackstone"];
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
  const need = (item: string, count: number, depth: number, parent = ""): void => {
    let n = count;
    const take = (from: Map<string, number>, used?: Map<string, number>, name = item): void => {
      const k = Math.min(n, from.get(name) ?? 0);
      if (k <= 0) return;
      from.set(name, from.get(name)! - k);
      if (used) add(used, name, k);
      n -= k;
    };
    take(spare);
    // Torches and campfires can use charcoal. Save mined coal for coal blocks.
    if (item === "coal" && (parent === "torch" || parent === "campfire")) take(left, bill.uses, "charcoal");
    take(left, bill.uses);
    // (planks of any kind: those there are of the wood they'd be cut from)
    if (item === "planks") for (const log of Object.keys(recipeOf(item)?.takes ?? {})) {
      const name = log.replace(/_log$/, "_planks");
      take(spare, undefined, name);
      take(left, bill.uses, name);
    }
    // (a furnace or a stone tool takes any stone of the game's: cobbled
    // deepslate from its mine as well; two furnaces sent it digging a whole
    // tunnel of deepslate for 16 cobblestone it could never get down there)
    if (item === "cobblestone" && STONE_ANY.test(parent)) for (const other of STONE_KINDS) take(left, bill.uses, other);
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
    for (const [part, k] of Object.entries(recipe.takes)) need(part, k * times, depth + 1, item);
    const made = item === "planks" ? Object.keys(recipe.takes)[0]?.replace(/_log$/, "_planks") : item;
    add(spare, made ?? item, times * recipe.makes - n);
    bill.steps.push({ how: "craft", item, count: times * recipe.makes });
  };
  for (const [item, n] of wanted) need(item, n, 0);
  return bill;
}

type RegistryRecipe = { result: { id: number; count: number }; inShape?: Array<Array<number | null>>; ingredients?: Array<number | null> };
type Registry = { recipes: Record<number, RegistryRecipe[]>; itemsByName: Record<string, { id: number } | undefined>; items: Record<number, { name: string } | undefined> };

/**
 * The game's recipes as RecipeOf. Planks are cut from their own wood's logs;
 * "planks" (of any kind) from `wood`'s, the wood there's most of. Carpets
 * are made of wool of their own colour.
 */
export function recipesOf(registry: Registry, wood: string): RecipeOf {
  return (item) => {
    // Each batch of six slabs supplies three barrels.
    if (item === "barrel") return { makes: 1, takes: { planks: 6, [`${wood}_slab`]: 2 } };
    if (item === "planks") return { makes: 4, takes: { [`${wood}_log`]: 1 } };
    // (any logs do for a smoker: the game's first recipe names one wood, and it went looking for that tree)
    if (item === "smoker") return { makes: 1, takes: Object.fromEntries([["furnace", 1], [`${wood}_log`, 4]]) };
    // (9 bamboo make a block of it, and that makes 2 planks)
    if (item === "bamboo_planks") return { makes: 2, takes: { bamboo_block: 1 } };
    if (item.endsWith("_planks")) return { makes: 4, takes: { [item.replace(/_planks$/, "_log")]: 1 } };
    // (the game's first one for a white one dyes 8 others)
    if (item.endsWith("_carpet") && item !== "moss_carpet" && registry.itemsByName[item]) return { makes: 3, takes: { [item.replace(/_carpet$/, "_wool")]: 2 } };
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

/** What's left of it all once this bill is paid. Pure. */
export function suppliesAfter(s: Supplies, bill: Bill): Supplies {
  const without = (from: Map<string, number>, used: Map<string, number>): Map<string, number> =>
    new Map([...from].map(([item, n]): [string, number] => [item, n - (used.get(item) ?? 0)]).filter(([, n]) => n > 0));
  return { stock: without(s.stock, bill.uses), finds: without(s.finds, bill.raw), smelts: Math.max(0, s.smelts - [...bill.smelts.values()].reduce((a, b) => a + b, 0)) };
}

/** Reserve stock across the whole drawing. Count just the units still missing,
 * including both the pot and its flower as one placement. Keep recipe batches
 * together so a spare slab from one piece is available to the next. */
export function stockFit(counts: Map<string, number>, recipe: RecipeOf, stock: Map<string, number>): { short: Map<string, number>; reserved: Map<string, number> } {
  const reserved = new Map<string, number>();
  const short = new Map<string, number>();
  for (const [block, count] of counts) {
    const items = [...countPieces([{ block }]).keys()].map((item) => [item, reserved.get(item) ?? 0] as const);
    const set = (n: number): void => {
      for (const [item, used] of items) reserved.set(item, used + n);
    };
    let low = 0;
    let high = count;
    while (low < high) {
      const n = high === count && low === 0 ? count : Math.ceil((low + high) / 2);
      set(n);
      if (billFor(reserved, recipe, stock).raw.size) high = n - 1;
      else low = n;
    }
    set(low);
    if (low < count) short.set(block, count - low);
  }
  return { short, reserved };
}
