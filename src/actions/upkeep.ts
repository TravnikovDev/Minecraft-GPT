// Path: src/actions/upkeep.ts
// Looking after itself while it works (upkeep, Phase 4): eating when hungry
// and putting on armor it carries. These borrow the bot's hands politely
// (core/leases): they slot in between the running task's actions, the way a
// player eats a steak between two blocks, instead of grabbing the hands
// whenever a plugin likes (mineflayer-auto-eat and armor-manager used to).
// Starving or badly hurt, eating doesn't wait for a gap.

import { bot, isOnline } from "../core/body";
import { catalog } from "../core/catalog";
import { borrow, isTakenUrgently, release, runAs, takeUrgently, type Holder } from "../core/leases";
import { consumeItem } from "../core/primitives";
import { atMeal, bodyAtRest, fighting, pathing, takeOverBody } from "../core/plugins";
import { describeFailure } from "../core/result";
import { inAHurry } from "../core/movements";

const HUNGRY_AT = 14; // food points (of 20), like auto-eat's default
const STARVING_AT = 6;
const HURT_AT = 10; // health: eat to heal, even if not very hungry
// A mob this near what it fights: a fight on, no meal then
const IN_A_FIGHT = 6;
// ...and this near, it's in the mob's reach: not even nearly dead. Eating
// takes its shield down and its sword out of its hand for longer than it has
const AT_ARMS_REACH = 3.5;
// Under this much health it eats as soon as its food is too low for any of it
// to come back (Minecraft heals only from 18 food up). Else, a bit hurt and a
// bit hungry, it would neither eat nor heal, and what needs its health (its
// mine, its trips) would wait for good
const NOT_WHOLE = 16;
const FOOD_TO_HEAL = 18;
// Health this low with food on it: eaten now, no waiting for a gap between
// actions (game test: starving at half a heart, it killed a pig, held the
// porkchops for 6 seconds and starved to death; the bite came after)
const CRITICAL_AT = 4;

/** True when it must eat at once: nearly dead, or starving at nothing on the bar. Pure. */
export const mustEatNow = (health: number, food: number): boolean => food < 20 && (health <= CRITICAL_AT || food === 0);
// Only when nothing else is left
const LAST_RESORT = new Set(["rotten_flesh", "poisonous_potato", "spider_eye", "pufferfish", "suspicious_stew"]);
// Kept for fights (blazes: skills/endgame/blazes eats them itself), never everyday food but starving
const KEPT_FOR_FIGHTS = new Set(["golden_apple", "enchanted_golden_apple", "golden_carrot"]);

/** Whether a food can be eaten regularly without dipping into emergency supplies. */
export const everydayFood = (name: string): boolean => !LAST_RESORT.has(name) && !KEPT_FOR_FIGHTS.has(name);

// Badly hurt (a fight, burning, withering): a golden apple, full or not.
// Its regeneration and absorption are what outlast fire and the wither;
// ordinary food does nothing at full hunger
const GOLDEN_APPLE_AT = 10;
const APPLES = ["enchanted_golden_apple", "golden_apple"];

/** The golden apple to eat now: badly hurt, not regenerating already. Pure. */
export function appleNow(items: { name: string }[], health: number, regenerating: boolean): string | null {
  if (health > GOLDEN_APPLE_AT || regenerating) return null;
  return APPLES.find((a) => items.some((i) => i.name === a)) ?? null;
}

export const regenerating = (): boolean => {
  const id = (bot.registry.effectsByName as Record<string, { id: number } | undefined> | undefined)?.["Regeneration"]?.id;
  return id !== undefined && (bot.entity?.effects as unknown as Record<number, unknown> | undefined)?.[id] !== undefined;
};

let eating = false;
/** True while it's eating (any of its ways to eat). */
// Food in its mouth right now; `eating` is also set while it waits for a
// gap to eat in, and a fight that took that wait for eating stood still:
// 0 swings in 25 seconds while a spider bit it to death
let chewing = false;
/** Whether it's eating right now (not only waiting for its hands to eat). */
// (a bite under way only: between two bites the meal waits for its hands,
// and a fight that held them while it waited for the meal stood still for
// 40 seconds, each waiting on the other, till a stray had shot it dead)
export const isEating = (): boolean => chewing && atMeal();
/** Whether it's eating or about to (waiting for its hands): no second go at it. */
export const aboutToEat = (): boolean => eating;

type Food = { name: string; foodPoints: number; saturation: number };

/**
 * The food to eat now: the most filling (or, hurt, the most saturating).
 * Rotten flesh when there's nothing better (owner: rather than starve; it
 * only makes it hungry for a while); the other junk only when starving.
 */
export function pickFood(items: { name: string }[], foods: Record<string, { foodPoints?: number; saturation?: number }>, starving: boolean, hurt: boolean): string | null {
  const best = pickFrom(items, foods, starving, hurt, false);
  return best ?? pickFrom(items, foods, starving, hurt, true);
}

function pickFrom(items: { name: string }[], foods: Record<string, { foodPoints?: number; saturation?: number }>, starving: boolean, hurt: boolean, fleshToo: boolean): string | null {
  const options: Food[] = [];
  for (const { name } of items) {
    const food = foods[name];
    if (!food || options.some((o) => o.name === name)) continue;
    if (LAST_RESORT.has(name) && !starving && !(fleshToo && name === "rotten_flesh")) continue;
    if (KEPT_FOR_FIGHTS.has(name) && !starving) continue;
    options.push({ name, foodPoints: food.foodPoints ?? 0, saturation: food.saturation ?? 0 });
  }
  options.sort((a, b) => (hurt ? b.saturation - a.saturation : 0) || b.foodPoints - a.foodPoints || b.saturation - a.saturation);
  return options[0]?.name ?? null;
}

/** Eats what heals most of what it carries, now; false when there's none or it didn't. For a task that rests to heal. */
export async function eatToHeal(): Promise<boolean> {
  if (eating) return true;
  const food = pickFood(bot.inventory.items(), (bot.registry.foodsByName ?? {}) as never, false, true);
  return food ? eatMeal(food) : false;
}

/** A task can choose its own food, but only one meal may be in progress. */
export async function eatMeal(food: string): Promise<boolean> {
  if (eating) return false;
  eating = chewing = true;
  try {
    return (await consumeItem(food)).ok;
  } finally {
    eating = chewing = false;
  }
}

/** Whether it eats now, from its health and food: hungry, hurt, or with too little food to heal. Pure. */
export const wantsFood = (health: number, food: number): boolean =>
  food < 20 && (food <= HUNGRY_AT || health <= HURT_AT || (health < NOT_WHOLE && food < FOOD_TO_HEAL));

/** The golden apple it would eat now (badly hurt, not regenerating already), if any. */
export const goldenAppleDue = (): string | null => (bot.entity ? appleNow(bot.inventory.items(), bot.health, regenerating()) : null);

/**
 * That golden apple eaten now, by a reflex that holds its body (a fight):
 * eating otherwise waits for its hands, and a fight keeps them (it died with
 * six golden apples in its bag). True when it ate one.
 */
export async function eatGoldenApple(): Promise<boolean> {
  const apple = goldenAppleDue();
  if (!apple || eating) return false;
  eating = chewing = true;
  try {
    const result = await consumeItem(apple);
    console.log(result.ok ? `Ate a ${apple.replace(/_/g, " ")} in a fight (health ${Math.round(bot.health)}/20).` : `Couldn't eat a ${apple.replace(/_/g, " ")} in a fight: ${describeFailure(result)}`);
    return result.ok;
  } finally {
    eating = chewing = false;
  }
}

/** Called every couple of seconds: eats when hungry (or hurt), between the task's actions. */
export async function eatWhenHungry(): Promise<void> {
  if (eating || !isOnline() || !bot.entity || !(bot.health > 0)) return;
  // A wait for the walk to finish can outlive the connection. The new
  // bot has no goal yet and its inventory may still be loading.
  const current = bot;
  const gone = (): boolean => current !== bot || !isOnline();
  // A retreat has no PvP target. The combat reflex handles its own meals
  // and golden apples, including the turn back to fight a pursuer.
  if (isTakenUrgently("hands")) return;
  const apple = appleNow(bot.inventory.items(), bot.health, regenerating());
  if (!apple && bot.food >= 20) return;
  const starving = bot.food <= STARVING_AT;
  const hurt = apple !== null || bot.health <= HURT_AT;
  // A teleport can end the combat reflex briefly in the middle of a
  // retreat. Keep the shield hand free until the sprint ends.
  const waitForCover = () => !starving && !hurt && inAHurry("enderman");
  if (waitForCover()) return;
  if (!apple && !wantsFood(bot.health, bot.food)) return;
  const food = apple ?? pickFood(bot.inventory.items(), (bot.registry.foodsByName ?? {}) as never, starving, hurt);
  if (!food || !catalog().isFood(food)) return;
  // Not with a fight on, a mob right by it, but nearly dead (or a golden
  // apple): its food and its sword took turns in its hand, it did neither,
  // and zombies wore it down for 47 seconds (backing off, it eats as it goes)
  const foe = fighting.target();
  const off = foe ? foe.position.distanceTo(bot.entity.position) : Infinity;
  if (!apple && (off <= AT_ARMS_REACH || (off <= IN_A_FIGHT && !mustEatNow(bot.health, bot.food)))) return;

  eating = true;
  const holder: Holder = { name: "eating", bucket: starving || hurt ? 1 : 4 };
  const job = async (): Promise<void> => {
    if (gone()) return;
    chewing = true;
    const result = await consumeItem(food).finally(() => (chewing = false));
    if (result.ok) console.log(`Ate ${food.replace(/_/g, " ")} (food ${bot.food}/20, health ${Math.round(bot.health)}/20).`);
    else console.log(`Couldn't eat ${food}: ${describeFailure(result)}`);
  };
  try {
    // Nearly dead: no waiting for a gap at all
    // (a golden apple when badly hurt: at once, it doesn't wait for a gap)
    const done = apple !== null || mustEatNow(bot.health, bot.food) ? null : await borrow(
      holder,
      ["movement", "hands"],
      async () => {
        await job();
        return true;
      },
      starving || hurt ? 3_000 : 10_000,
      // Between partial paths isMoving goes false, but the next step
      // can still equip a tool or a block before the bite finishes.
      () => bodyAtRest() && !pathing.hasGoal(),
      // A queued meal holds the eating flag that a fight needs for an apple.
      () => gone() || isTakenUrgently("hands") || waitForCover()
    );
    if (done === null && (starving || hurt)) {
      // A fight may have started while waiting for a gap.
      if (gone() || isTakenUrgently("hands") || !bot.entity || !(bot.health > 0)) return;
      // No gap came: starving or badly hurt, stop and eat now (walking resumes after)
      const all = ["movement", "hands", "window"] as const;
      takeUrgently(holder, [...all]);
      try {
        takeOverBody();
        await runAs(holder, job);
      } finally {
        release(holder, [...all]);
      }
    }
  } finally {
    eating = false;
  }
}
