// Path: src/skills/dyeing.ts
// Colouring: blocks of a colour (wool, carpet, terracotta, stained glass and
// panes, concrete powder) made by dyeing their plain kind, with the dye made
// from what it has (cocoa beans, flowers, bone meal, ink, other dyes...).
// Only from plain or white blocks, or ones of the same colour, never by
// dyeing over another colour it may want. Its ingredients come from what it
// carries, else from its chests (the caller says which ones and how).

import type { Recipe } from "prismarine-recipe";
import { bot } from "../core/body";
import { isCommandCancelled } from "../core/commandContext";
import { carried } from "../core/primitives";

export const COLOURS = [
  "white", "orange", "magenta", "light_blue", "yellow", "lime", "pink", "gray",
  "light_gray", "cyan", "purple", "blue", "brown", "green", "red", "black",
] as const;
const KINDS = ["wool", "carpet", "terracotta", "stained_glass", "stained_glass_pane", "concrete_powder"];
const DYED = new RegExp(`^(${COLOURS.join("|")})_(${KINDS.join("|")})$`);
const COLOURED = new RegExp(`^(${COLOURS.join("|")})_`);
// A dye made from other dyes, made from other dyes: this deep at most
const DEPTH = 2;

/** The colour and kind of a dyed block (`brown_wool`: brown, wool); null for anything else. */
export function colourOf(item: string): { colour: string; kind: string } | null {
  const m = DYED.exec(item);
  return m ? { colour: m[1]!, kind: m[2]! } : null;
}

/** Where its ingredients come from: how many it has stored, and fetching some (how many it got). */
export type Stores = {
  stored: (item: string) => number;
  fetch: (item: string, n: number) => Promise<number>;
};

type Takes = Map<string, number>;
const nameOf = (id: number): string => bot.registry.items[id]?.name ?? "";

/** What one craft of `recipe` takes, by name. */
function takesOf(recipe: Recipe): Takes {
  const out: Takes = new Map();
  for (const d of recipe.delta) if (d.count < 0) out.set(nameOf(d.id), (out.get(nameOf(d.id)) ?? 0) - d.count);
  return out;
}

const sameTakes = (a: Recipe, b: Recipe): boolean => {
  const x = takesOf(a);
  const y = takesOf(b);
  return x.size === y.size && [...x].every(([k, n]) => y.get(k) === n);
};

/**
 * True when a recipe for something of `colour` uses nothing of another
 * colour but dyes (no red wool dyed brown). Pure on the names.
 */
export function plainFor(colour: string, takes: string[]): boolean {
  return takes.every((n) => n.endsWith("_dye") || !COLOURED.test(n) || n.startsWith("white_") || n.startsWith(`${colour}_`));
}

/** Whether it can have `n` of `item` (carried or stored), or make it, `depth` levels down. */
function canHave(item: string, n: number, stores: Stores, depth: number): boolean {
  if (carried(item) + stores.stored(item) >= n) return true;
  if (depth >= DEPTH) return false;
  if (!item.endsWith("_dye") && !colourOf(item)) return false;
  return best(item, n - carried(item), stores, depth + 1) !== null;
}

/** The recipe for `item` it can do `n` of with what it has or can make; null with none. */
function best(item: string, n: number, stores: Stores, depth: number): Recipe | null {
  const id = bot.registry.itemsByName[item]?.id;
  if (id === undefined) return null;
  const colour = colourOf(item)?.colour ?? item.replace(/_dye$/, "");
  const recipes = (bot.recipesAll(id, null, true) as Recipe[]).filter((r) => plainFor(colour, [...takesOf(r).keys()]) && !takesOf(r).has(item));
  for (const r of recipes) {
    const times = Math.ceil(n / (r.result.count || 1));
    if ([...takesOf(r)].every(([k, k1]) => canHave(k, k1 * times, stores, depth))) return r;
  }
  return null;
}

/** Gets `n` of an ingredient on it: carried, from its chests, else made. */
async function have(item: string, n: number, stores: Stores, depth: number): Promise<boolean> {
  const short = (): number => n - carried(item);
  if (short() > 0 && stores.stored(item) > 0) await stores.fetch(item, short());
  if (short() > 0 && depth < DEPTH && (item.endsWith("_dye") || colourOf(item))) await make(item, short(), stores, depth + 1);
  return short() <= 0;
}

/** Makes `n` more of a dye or a dyed block by the best recipe it can do. */
async function make(item: string, n: number, stores: Stores, depth: number): Promise<boolean> {
  const recipe = best(item, n, stores, depth);
  if (!recipe) return false;
  const times = Math.ceil(n / (recipe.result.count || 1));
  for (const [k, k1] of takesOf(recipe)) {
    if (isCommandCancelled()) return false;
    if (!(await have(k, k1 * times, stores, depth))) {
      console.log(`Dyeing: no ${k.replace(/_/g, " ")} for ${item.replace(/_/g, " ")}.`);
      return false;
    }
  }
  const before = carried(item);
  const { craftRecipe } = await import("../actions/crafting");
  // (only this recipe: with other colours on it, the game would take any of them)
  await craftRecipe(item, times * (recipe.result.count || 1), (r) => sameTakes(r, recipe));
  return carried(item) > before;
}

/** True for what this colours: a dyed block or a dye. */
export const colourable = (item: string): boolean => colourOf(item) !== null || COLOURS.some((c) => item === `${c}_dye`);

/** True when it could dye `n` of `item` from what it has and has stored. */
export const canDye = (item: string, n: number, stores: Stores): boolean => colourable(item) && best(item, n, stores, 0) !== null;

/**
 * Dyes `n` more of `item`, or makes `n` more of a dye (see the file's
 * header); how many it made. Its
 * ingredients from what it carries, else `stores`.
 */
export async function dye(item: string, n: number, stores: Stores): Promise<number> {
  if (!colourable(item) || n <= 0) return 0;
  const before = carried(item);
  for (let tries = 0; tries < 3 && carried(item) - before < n && !isCommandCancelled(); tries++) {
    if (!(await make(item, n - (carried(item) - before), stores, 0))) break;
  }
  const made = carried(item) - before;
  if (made > 0) console.log(`Dyeing: made ${made} ${item.replace(/_/g, " ")}.`);
  return made;
}
