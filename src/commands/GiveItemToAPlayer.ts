// Path: src/actions/GiveItemToAPlayer.ts

import { z } from "zod";
import { catalog } from "../core/catalog";
import { giveToPlayer } from "../actions/inventory";
import { getNearbyPlayerNames } from "../actions/world";
import { bot } from "../core/body";
import { report } from "../core/narrator";
import { takeOffArmor, wornArmor } from "../actions/armor";

export const description = `When user asks the bot to give an item to a player, the bot will give the item to the player.
When no amount is said ("give me dark oak", "give me your wood"), it gives all it has of that item.
Example: "Give a sword to Steve.", "Give 2 apples to Alex", "Give a pickaxe to me", "Give me 20 spruce_log",
"Give me the dark oak", "Give me half of your coal" (fraction 0.5).`;

// Define parameters for the GiveItemToAPlayer action
export const parameters = z.object({
  player_name: z.string().describe("The name of the player to give items."),
  item_name: z.string().describe("The name of the item to give."),
  num: z
    .number()
    .nullable()
    .describe("How many to give. Null when the owner names no amount: then all of it. 1 only for \"a\"/\"an\"/\"one\"."),
  fraction: z
    .number()
    .nullable()
    .describe("A share of what the bot carries instead of a count: 0.5 for \"half\" or \"1/2\", 0.25 for \"a quarter\". Null otherwise."),
});

// What it fetches to give comes out of its chests this near only
const CHESTS_NEAR = 32;
// Food it never hands over as food
const NOT_TO_SHARE = /^(rotten_flesh|spider_eye|poisonous_potato|pufferfish|suspicious_stew|chorus_fruit)$/;

// Implement the GiveItemToAPlayer action
export async function execute(args: any) {
  // Validate arguments
  const parsed = parameters.safeParse(args);
  if (!parsed.success) {
    console.error(
      `Missing parameters for GiveItemToAPlayer: item_name is undefined.`
    );
    return;
  }

  let { player_name, item_name, num } = parsed.data;
  const { fraction } = parsed.data;
  item_name = item_name.trim().toLowerCase().replace(/\s+/g, "_");

  // "Food": the food it carries most of (never the rotten or poisonous kind)
  if (/^(some_)?(food|meals?|something_to_eat)$/.test(item_name)) {
    const foods = new Map<string, number>();
    for (const i of bot.inventory.items()) if (catalog().isFood(i.name) && !NOT_TO_SHARE.test(i.name)) foods.set(i.name, (foods.get(i.name) ?? 0) + i.count);
    const most = [...foods].sort((a, b) => catalog().foodPoints(b[0]) * b[1] - catalog().foodPoints(a[0]) * a[1])[0];
    if (!most) {
      report("I have no food on me to give.");
      return;
    }
    item_name = most[0];
  }
  // A loose name ("pressure plate", "planks"): match what the bot really carries or wears
  const have = [...new Set([...bot.inventory.items().map((i) => i.name), ...wornArmor()])];
  if (!have.includes(item_name)) {
    const matches = catalog().resolveLoose(item_name, have);
    if (matches.length === 1) item_name = matches[0]!;
    else if (matches.length > 1) {
      const names = matches.map((n) => n.replace(/_/g, " "));
      report(`I have ${names.slice(0, -1).join(", ")} and ${names.at(-1)}. Which one?`);
      return;
    }
  }
  const pretty = item_name.replace(/_/g, " ");
  let carried = bot.inventory.items().filter((i) => i.name === item_name).reduce((n, i) => n + i.count, 0);

  // Worn armor isn't in the bag: take it off first so it can be handed over
  if (carried === 0 && wornArmor().includes(item_name)) {
    if (await takeOffArmor(item_name)) carried = 1;
  }
  // Not on it: out of its chests close by (it may have put it away a moment
  // ago), never a trip (an exact name only: a loose one matched far chests)
  if (carried === 0 && bot.registry.itemsByName[item_name]) {
    const { storedNear, takeItems } = await import("../actions/storage");
    if (storedNear(item_name, CHESTS_NEAR) > 0) await takeItems([{ name: item_name, count: fraction ? null : num }], true, undefined, CHESTS_NEAR);
    carried = bot.inventory.items().filter((i) => i.name === item_name).reduce((n, i) => n + i.count, 0);
  }
  if (carried === 0) {
    report(`I don't have any ${pretty}.`);
    return;
  }
  // A share ("half of your coal") is counted from what it carries now
  if (fraction && fraction > 0 && fraction < 1) num = Math.max(1, Math.floor(carried * fraction));
  // No amount said: give all of it
  if (!num) num = carried;
  num = Math.min(num, carried);

  let theName;
  if (player_name) {
    theName = player_name;
  } else {
    const players = getNearbyPlayerNames(1000);
    theName = players[0];
  }

  // Say what was really handed over
  const given = await giveToPlayer(item_name, theName, num);
  if (given >= num) report(`Gave ${given} ${pretty} to ${theName}`);
  else if (given > 0) report(`Gave ${given} of ${num} ${pretty} to ${theName}`);
  else report(`I couldn't give the ${pretty} to ${theName}.`);
}
