// Path: src/actions/inventory.ts
// The bot's own inventory: equipping, discarding, eating, giving, listing and
// counting items. Chests are in actions/storage.ts.
import { goToPlayer } from "./movement";
import { Item } from "prismarine-item";
import { bot } from "../core/body";
import { reply } from "../core/narrator";
import { tossing } from "./pickup";
import { catalog } from "../core/catalog";
import { consumeItem, equipItem, syncInventory, turnTo } from "../core/primitives";
import { describeFailure } from "../core/result";
import type { InventoryItemType } from "../schemas/types.js";

/**
 * Equip an item from the bot's inventory (armor goes on, anything else in hand).
 * @param itemName The name of the item to equip (exact name or category).
 * @returns Whether it is really equipped.
 */
export async function equip(itemName: string): Promise<boolean> {
  const matches = itemMatcher(itemName);
  const item = bot.inventory.items().find((item) => matches(item.name));
  if (!item) {
    console.log(`You do not have any ${itemName} to equip.`);
    return false;
  }
  const result = await equipItem(item.name, catalog().armorSlot(item.name) ?? "hand");
  if (!result.ok) console.log(`Couldn't equip ${item.name}: ${describeFailure(result)}`);
  return result.ok;
}

// Tosses refused in a row before it gives up throwing that item away, and the pause between
const TOSS_TRIES = 2;
const RETRY_MS = 1_000;

/**
 * Discard an item from the bot's inventory.
 * @param itemName The name of the item to discard.
 * @param num The number of items to discard. Default is -1 for all.
 * @returns Whether anything was really thrown away.
 */
export async function discard(itemName: string, num = -1, { pickUpLater = false } = {}): Promise<boolean> {
  // Exact name or category: discarding "stone" must never toss a stone pickaxe
  const matches = itemMatcher(itemName);
  const carried = (): number => bot.inventory.items().filter((i) => matches(i.name)).reduce((n, i) => n + i.count, 0);
  // Counted by what left its bag: a toss the server was slow to show may
  // still have gone, and throwing one more stack for it would go under the limit
  const start = carried();
  const gone = (): number => Math.max(0, start - carried());
  let misses = 0;
  while (num === -1 || gone() < num) {
    const item = bot.inventory.items().find((item) => matches(item.name));
    if (!item) break;
    const want = num === -1 ? item.count : Math.min(num - gone(), item.count);
    const thrown = await tossing(item, want, { pickUpLater });
    if (!thrown.ok) {
      console.log(`Couldn't throw away ${item.name}: ${describeFailure(thrown)}`);
      // One refused toss doesn't end the lot (a lagging server); two in a row do
      if (++misses >= TOSS_TRIES || thrown.reason === "aborted") break;
      await new Promise((r) => setTimeout(r, RETRY_MS));
      continue;
    }
    misses = 0;
  }
  // A partial stack can still be coming back after the toss. Recount
  // without throwing again, and keep any extra change out of the report.
  if (num >= 0 && gone() > num) {
    await syncInventory();
    if (gone() > num) console.log(`Inventory: ${gone()} fewer ${itemName} after discarding at most ${num}.`);
  }
  const discarded = num < 0 ? gone() : Math.min(num, gone());
  if (discarded === 0) {
    console.log(`You do not have any ${itemName} to discard.`);
    return false;
  }
  console.log(`Successfully discarded ${discarded} ${itemName}.`);
  return true;
}

/**
 * Ask to bot to eat a food item from its inventory.
 * @param foodName The name of the food item to eat (any food when empty).
 * @returns Whether it really ate one.
 */
export async function eat(foodName = ""): Promise<boolean> {
  const matches = foodName ? itemMatcher(foodName) : () => true;
  const item = bot.inventory.items().find((item) => matches(item.name) && catalog().isFood(item.name));
  if (!item) {
    console.log(`You do not have any ${foodName || "food"} to eat.`);
    return false;
  }
  const result = await consumeItem(item.name);
  if (!result.ok) {
    console.log(`Couldn't eat ${item.name}: ${describeFailure(result)}`);
    return false;
  }
  console.log(`Successfully ate ${item.name}.`);
  return true;
}

/**
 * Give an item to a player: walks up to them and throws it over.
 * @param itemType The exact item to give.
 * @param username The player to give it to.
 * @param num How many.
 * @returns How many were really handed over (0: none).
 */
export async function giveToPlayer(itemType: string, username: string, num = 1): Promise<number> {
  const player = bot.players[username]?.entity;
  if (!player) {
    console.log(`Could not find a player with username: ${username}.`);
    return 0;
  }
  if (!(await goToPlayer(username))) return 0;
  await turnTo(player.position.offset(0, 1.6, 0));
  // Exact name only: "plate" must never toss the iron chestplate
  let given = 0;
  while (given < num) {
    const item = bot.inventory.items().find((i) => i.name === itemType);
    if (!item) break;
    const thrown = await tossing(item, num - given);
    if (!thrown.ok) {
      console.log(`Couldn't hand over ${itemType}: ${describeFailure(thrown)}`);
      break;
    }
    given += thrown.value;
  }
  console.log(`Gave ${given} of ${num} ${itemType} to ${username}.`);
  return given;
}

/**
 * List the items in the bot's inventory.
 * @param bot
 * @returns
 */
export async function listInventory(): Promise<InventoryItemType[]> {
  const items = await bot.inventory.items();
  sayItems(items);

  return items.map((item) => ({
    name: item.name,
    count: item.count,
  }));
}

export async function checkForItem(itemName: string): Promise<void> {
  const items = await bot.inventory.items();
  // "do you have iron?": items whose name has those whole words (raw_iron,
  // iron_ingot, iron_pickaxe), or the category/exact item
  const c = catalog();
  const words = c.normalize(itemName).split("_");
  const matches = itemMatcher(itemName);
  const searchableItems = items.filter(
    (item) => matches(item.name) || words.every((w) => item.name.split("_").includes(w))
  );
  // Also where it put some away, so "do you have iron?" isn't answered "my inventory is empty"
  const { whereStored } = await import("./storage");
  const stored = whereStored(itemName);
  const inChests = stored.length > 0 ? ` In my chests: ${stored.join("; ")}.` : "";
  if (searchableItems.length === 0) {
    reply(`I don't have any ${itemName.replace(/_/g, " ")} on me.${inChests}`);
    return;
  }
  const output = searchableItems.map((item) => `${item.name} x ${item.count}`).join(", ");
  reply(`I have ${output}.${inChests}`);
}

export async function sayItems(items: Array<Item> | null = null) {
  if (!items) {
    items = bot.inventory.items();
    if (bot.registry.isNewerOrEqualTo("1.9") && bot.inventory.slots[45])
      items.push(bot.inventory.slots[45]);
  }
  const output = items.map((item) => `${item.name} x ${item.count}`).join(", ");
  if (output) {
    reply(`My inventory contains: ${output}`);
  } else {
    reply("My inventory is empty.");
  }
}

/**
 * How many of an item the bot carries: an exact name ("stick", "chest"), or a
 * Catalog category ("planks", "logs", "pickaxe", "axe", "food"). Never a
 * substring match: "chest" used to count chestplates, "axe" pickaxes.
 */
export const getItemCount = (itemName: string): number => {
  const matches = itemMatcher(itemName);
  return bot.inventory
    .items()
    .filter((item) => matches(item.name))
    .reduce((acc, item) => acc + item.count, 0);
};

/** Plain boats and rafts for travel. A boat with a chest is storage. */
export function travelBoat(name: string): boolean {
  return /_(boat|raft)$/.test(name) && !name.includes("_chest_");
}

/**
 * What a name means for items the bot carries: the exact item, or a Catalog
 * category ("planks", "logs", "food", "pickaxe", "axe"...). Never a substring.
 */
export function itemMatcher(itemName: string): (name: string) => boolean {
  const c = catalog();
  const name = c.normalize(itemName);
  // Charcoal works wherever coal does (techTree STANDS_IN_FOR): looking for
  // coal in its chests finds charcoal too (review: it made more charcoal
  // while charcoal sat in its chests)
  if (name === "coal") return (item) => item === "coal" || item === "charcoal";
  if (c.isItem(name)) return (item) => item === name;
  if (name === "boat") return travelBoat;
  if (name === "planks") return (item) => c.isPlanks(item);
  if (name === "logs" || name === "log" || name === "wood") return (item) => c.isLog(item);
  if (name === "food") return (item) => c.isFood(item);
  if (["pickaxe", "axe", "shovel", "hoe", "sword"].includes(name)) return (item) => c.toolKind(item) === name;
  const one = c.validate(name);
  return one.ok ? (item) => item === one.name : () => false; // plural ("torches")
}

