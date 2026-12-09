// Path: src/skills/endgame/healing.ts
// What it heals by against blazes: golden apples and golden carrots first;
// with none of those (a world with no apples or carrots to be had), the
// food that heals most of what it can make from what it has (rabbit stew,
// pumpkin pie), then its cooked meat and bread, most saturating first. Full
// of food with saturation left it heals about a heart a second by itself, so
// saturation is what counts, not how much the bar fills. A cake is no use
// here: it's eaten a slice at a time on the spot and a whole one gives less
// saturation than a single steak.

import { bot } from "../../core/body";
import { isCommandCancelled } from "../../core/commandContext";
import { storedNear } from "../../actions/storage";
import { filling, fromMyChests, saturation } from "../tripGear";
import { count } from "./state";

/** Pieces of food it takes to a fight with no golden food, the most saturating first. */
export const HEAL_FOOD = 48;
/** Saturation of what it carries that makes a fight with no golden food worth the trip (about a dozen steaks). */
export const HEAL_SATURATION = 150;
// Dishes that give more saturation than the plain food they're made of
const DISHES = ["rabbit_stew", "pumpkin_pie"];
const MOST_DISHES = 16;

/** Total saturation of the filling food in a list (golden apples aside). Pure on the lookups. */
export function saturationOf(items: { name: string; count: number }[], sat: (name: string) => number, isFilling: (name: string) => boolean): number {
  return items.filter((i) => isFilling(i.name)).reduce((n, i) => n + sat(i.name) * i.count, 0);
}

/** The saturation of the filling food it carries. */
export const carriedHealing = (): number => saturationOf(bot.inventory.items(), saturation, filling);

/** Pieces of filling food it carries. */
const pieces = (): number => bot.inventory.items().filter((i) => filling(i.name)).reduce((n, i) => n + i.count, 0);

/** How many of a dish it could make from what it has (carried and in its chests), over every way to make it. */
function dishesFromStock(dish: string): number {
  const id = bot.registry.itemsByName[dish]?.id;
  if (id === undefined) return 0;
  const recipes = (bot.recipesAll(id, null, true) ?? []) as { delta: { id: number; count: number }[]; result: { count: number } }[];
  let best = 0;
  for (const r of recipes) {
    let times = Infinity;
    for (const d of r.delta) {
      if (d.count >= 0) continue;
      const name = bot.registry.items[d.id]?.name;
      // (a bowl is made of planks on the way; the rest has to be there)
      if (!name || name === "bowl") continue;
      times = Math.min(times, Math.floor((count(name) + storedNear(name)) / -d.count));
    }
    if (Number.isFinite(times)) best = Math.max(best, times * (r.result.count || 1));
  }
  return best;
}

/**
 * Packs what it heals by with no golden food: the dishes it can make from
 * its stock, then the most saturating food of its chests, up to `HEAL_FOOD`
 * pieces. The saturation it carries after.
 */
export async function packHealingFood(): Promise<number> {
  const { acquire } = await import("../acquire");
  const { liveWorld } = await import("../world");
  for (const dish of DISHES) {
    const n = Math.min(MOST_DISHES, dishesFromStock(dish));
    if (n > 0 && !isCommandCancelled()) {
      const made = await acquire(dish, count(dish) + n, liveWorld);
      console.log(`Healing food: ${made.ok ? "made" : "couldn't make"} ${n} ${dish.replace(/_/g, " ")}.`);
    }
  }
  const foods = Object.keys(bot.registry.foodsByName).filter((n) => filling(n) && storedNear(n) > 0).sort((a, b) => saturation(b) - saturation(a));
  for (const name of foods) {
    if (pieces() >= HEAL_FOOD || isCommandCancelled()) break;
    await fromMyChests(name, HEAL_FOOD - pieces());
  }
  return carriedHealing();
}
