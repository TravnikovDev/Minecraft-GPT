// Path: src/actions/cooking.ts
// Cooking raw food: on a lit campfire nearby (no fuel, four items at a time,
// about 30 seconds) or in a furnace or smoker (fuel: coal, charcoal, planks or
// logs). A campfire or furnace the bot carries is put down first.
//
// Its furnaces are loaded and left: that's all in ./furnaces.

import { pickFuel } from "./fuel";
import { cookIn, RAW_FOODS, smeltIn, walkToOven as walkTo } from "./furnaces";
import type { Block } from "prismarine-block";
import { bot } from "../core/body";
import { equipItem, useBlock } from "../core/primitives";
import { closeWindow, openFurnaceAt, takeFromFurnace, windowStep } from "../core/containers";
import { describeFailure, type ActionResult } from "../core/result";
import { isCommandCancelled } from "../core/commandContext";
import { goToPosition } from "./movement";
import { placeItemNear } from "./placement";

const CAMPFIRES = ["campfire", "soul_campfire"];
const OVENS = ["smoker", "furnace"]; // a smoker cooks food twice as fast (its furnaces: ./furnaces)
const CAMPFIRE_COOK_MS = 31_000;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const count = (name: string): number =>
  bot.inventory.items().filter((i) => i.name === name).reduce((n, i) => n + i.count, 0);

/** Raw food the bot carries (optionally only one kind). */
export function rawFoodInInventory(only: string | null = null): string[] {
  return [...new Set(bot.inventory.items().map((i) => i.name))].filter(
    (name) => name in RAW_FOODS && (!only || name === only)
  );
}

function nearest(names: string[], maxDistance = 24, test: (b: Block) => boolean = () => true): Block | null {
  const ids = names.map((n) => bot.registry.blocksByName[n]?.id).filter((id): id is number => id !== undefined);
  return (
    bot
      .findBlocks({ matching: ids, maxDistance, count: 16 })
      .map((p) => bot.blockAt(p))
      .filter((b): b is Block => b !== null && test(b))
      .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))[0] ?? null
  );
}

const isLit = (b: Block): boolean => b.getProperties()["lit"] !== false;

/** Puts a campfire the bot carries on the ground. */
async function placeCampfire(): Promise<Block | null> {
  const item = bot.inventory.items().find((i) => CAMPFIRES.includes(i.name));
  return item ? placeItemNear(item.name) : null;
}

/** All lit campfires nearby, nearest first. */
function litCampfires(maxDistance = 24): Block[] {
  const ids = CAMPFIRES.map((n) => bot.registry.blocksByName[n]?.id).filter((id): id is number => id !== undefined);
  return bot
    .findBlocks({ matching: ids, maxDistance, count: 16 })
    .map((p) => bot.blockAt(p))
    .filter((b): b is Block => b !== null && isLit(b))
    .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position));
}

/** Puts up to four raw items on a campfire (one per click). Returns how many it took. */
async function loadCampfire(campfire: Block, foods: string[], max: number): Promise<number> {
  if (!(await walkTo(campfire))) return 0;
  let placed = 0;
  while (placed < Math.min(4, max)) {
    const food = foods.find((f) => count(f) > 0);
    if (!food) break;
    const before = count(food);
    const held = await equipItem(food, "hand");
    const used = held.ok ? await useBlock(campfire) : held;
    if (!used.ok) {
      console.log(`Cooking: couldn't put ${food} on the campfire: ${describeFailure(used)}`);
      break;
    }
    await sleep(300);
    if (count(food) >= before) break; // the campfire is full
    placed++;
  }
  return placed;
}

/**
 * Cooked food pops out on top of the campfire, out of reach from where the
 * bot stood to load it: step right next to it and walk up to each item.
 */
async function collectAround(campfire: Block): Promise<void> {
  const c = campfire.position;
  await goToPosition(c.x, c.y, c.z, 1);
  await sleep(400);
  for (let attempt = 0; attempt < 4; attempt++) {
    const item = bot.nearestEntity(
      (e) => e.name === "item" && e.position.distanceTo(c.offset(0.5, 0.5, 0.5)) < 2.5
    );
    if (!item) return;
    await goToPosition(item.position.x, item.position.y, item.position.z, 1);
    await sleep(400);
  }
}

/**
 * Cooks on every lit campfire nearby at once: loads four items on each,
 * waits the ~30 seconds once, collects from all, and repeats.
 */
async function cookOnCampfires(campfires: Block[], foods: string[], limit: number): Promise<number> {
  const cookedNames = [...new Set(foods.map((f) => RAW_FOODS[f]!))];
  const cookedCount = (): number => cookedNames.reduce((n, name) => n + count(name), 0);
  const startCooked = cookedCount();
  let loaded = 0;

  while (loaded < limit && !isCommandCancelled() && foods.some((f) => count(f) > 0)) {
    const used: Block[] = [];
    let lastLoadAt = 0;
    for (const campfire of campfires) {
      if (loaded >= limit || isCommandCancelled()) break;
      const placed = await loadCampfire(campfire, foods, limit - loaded);
      if (placed > 0) {
        used.push(campfire);
        loaded += placed;
        lastLoadAt = Date.now();
      }
    }
    if (used.length === 0) {
      console.log("Cooking: the campfires took nothing (full or not lit).");
      break;
    }
    console.log(`Cooking: ${loaded} items loaded on ${used.length} campfire(s).`);
    await sleep(Math.max(0, lastLoadAt + CAMPFIRE_COOK_MS - Date.now()));
    for (const campfire of used) await collectAround(campfire);
  }
  const cooked = cookedCount() - startCooked;
  console.log(`Cooking: collected ${cooked} of ${loaded} cooked items.`);
  return cooked;
}

/** True when it carries something to burn (coal, charcoal, planks or logs). */
export const carriesFuel = (): boolean => pickFuel(1) !== null;

/**
 * Cooks or smelts in one furnace or smoker and waits there, for when every
 * one near is busy with something else: that batch comes out, and goes back
 * in afterwards. Takes out what's done as it comes.
 */
async function cookInOven(oven: Block, foods: string[], limit: number): Promise<number> {
  if (!(await walkTo(oven))) return 0;
  const opened = await openFurnaceAt(oven);
  if (!opened.ok) {
    console.log(`Cooking: couldn't open the ${oven.name}: ${describeFailure(opened)}`);
    return 0;
  }
  const window = opened.value;
  let cooked = 0;
  try {
    // Whatever is still in it from before (done food, a different input)
    // comes out first. Game test: its home furnace held something, so the
    // raw iron "had no room", and it walked off at night to make a furnace
    // in the mine
    await takeFromFurnace(window, "output", "taking out what was done");
    if (window.outputItem()) return 0;
    // (the workshop's batch, raw iron or sand, goes back in once the food is
    // cooked: taken out for good, load-and-leave never finished, review)
    const stale = window.inputItem();
    const putBack = stale && !foods.includes(stale.name)
      ? await takeFromFurnace(window, "input", `taking out the ${stale.name.replace(/_/g, " ")} left in it`)
      : null;
    const remaining = window.inputItem();
    if (remaining && !foods.includes(remaining.name)) return 0;
    for (const food of foods) {
      if (cooked >= limit || isCommandCancelled()) break;
      const n = Math.min(count(food), limit - cooked, 64);
      if (n === 0) continue;
      if (!window.fuelItem()) {
        const fuel = pickFuel(n, food);
        if (!fuel) {
          console.log("Cooking: no fuel (coal, charcoal, planks or logs).");
          break;
        }
        const fueled = await windowStep("fuelling", () => window.putFuel(bot.registry.itemsByName[fuel.name]!.id, null, fuel.amount));
        if (!fueled.ok) {
          console.log(`Cooking: couldn't add fuel: ${describeFailure(fueled)}`);
          break;
        }
      }
      // Only what fits: the same thing already in it (from before) counts
      const already = window.inputItem();
      const room = already && already.name === food ? Math.max(0, 64 - already.count) : 64;
      const put = Math.min(n, room);
      if (put > 0) {
        const loaded = await windowStep(`putting ${food} in`, () => window.putInput(bot.registry.itemsByName[food]!.id, null, put));
        if (!loaded.ok && !(already && already.name === food)) {
          console.log(`Cooking: couldn't put ${food} in: ${describeFailure(loaded)}`);
          break;
        }
      }
      // Take the cooked food out as it comes; stop when nothing comes for a while
      let idle = 0;
      let done = 0;
      while (done < n && idle < 3 && !isCommandCancelled()) {
        // Waiting at the furnace on purpose: not "stuck" (game test: nudged
        // every 45 s while smelting smooth stone for its shelter)
        (await import("../managers/stuckWatch")).holdPosition(20_000);
        // Out of fuel with some still to smelt: more in (game test: one plank
        // for 16 logs, a charcoal a round, 40 s each)
        if (!window.fuelItem() && window.inputItem()) {
          const more = pickFuel(n - done, food);
          if (!more) break;
          if (!(await windowStep("more fuel", () => window.putFuel(bot.registry.itemsByName[more.name]!.id, null, more.amount))).ok) break;
        }
        await sleep(oven.name === "smoker" ? 5000 : 10_000);
        const output = await takeFromFurnace(window, "output", "taking the food out");
        if (output) {
          done += output.count;
          idle = 0;
        } else {
          idle++;
        }
      }
      // Leftovers back; but a batch of the same that was in it before stays
      // (one stone for a job took a whole batch out of its furnace)
      if (window.inputItem() && stale?.name !== food) await takeFromFurnace(window, "input", "taking leftovers back");
      cooked += done;
    }
    // The batch it found in the furnace goes back to smelting
    if (putBack && !window.inputItem()) {
      const id = bot.registry.itemsByName[putBack.name]?.id;
      if (id !== undefined && count(putBack.name) > 0) await windowStep(`putting the ${putBack.name.replace(/_/g, " ")} back in`, () => window.putInput(id, null, Math.min(count(putBack.name), putBack.count)));
    }
  } finally {
    closeWindow(window);
  }
  return cooked;
}

/**
 * Cooks the raw food the bot carries (or only `only`), up to `limit` items.
 * Prefers a lit campfire, then smokers and furnaces (shared out between
 * them, ./furnaces), placing one it carries. With `leave`, they're loaded
 * and left.
 * Returns how many items it cooked (0 when left cooking), or null when it
 * had nowhere to cook.
 */
export async function cookFood(only: string | null = null, limit = 64, leave = false): Promise<number | null> {
  const foods = rawFoodInInventory(only);
  if (foods.length === 0) return 0;

  let campfires = litCampfires();
  if (campfires.length === 0) {
    const placed = await placeCampfire();
    if (placed && isLit(placed)) campfires = [placed];
  }
  if (campfires.length > 0) return cookOnCampfires(campfires, foods, limit);

  // A small stack in an early inventory slot could occupy the only oven.
  if (leave) foods.sort((a, b) => count(b) - count(a));
  return cookIn(foods, limit, leave, (oven) => cookInOven(oven, foods, limit));
}

/**
 * Smelts up to `n` of `input` in the furnaces near it (logs into charcoal,
 * raw iron into ingots, sand into glass), where `need` of what it makes will
 * do. "smelting" when they were left to it (furnaces.smeltIn).
 */
export const smelt = (input: string, n: number, need = n): Promise<ActionResult<number>> => smeltIn(input, n, need, (oven) => cookInOven(oven, [input], n));

/** True when there's somewhere to cook: a lit campfire, a furnace or smoker, or one carried. */
export const hasCookingSpot = (): boolean =>
  nearest(CAMPFIRES, 24, isLit) !== null ||
  nearest(OVENS) !== null ||
  bot.inventory.items().some((i) => [...CAMPFIRES, ...OVENS].includes(i.name));
