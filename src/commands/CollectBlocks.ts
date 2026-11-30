// Path: src/actions/CollectBlock.ts

import { z } from "zod";
import { bot } from "../core/body";
import { collectBlock } from "../actions/collectBlock";
import { underRock } from "../core/underRock";

export const description = `The user asks the bot to collect a certain number of blocks of a specific type. The bot will 
search for and collect the specified blocks. Example: "Collect 5 diamonds", "Gather 10 iron ore".
A coal trip is this too (blockType "coal", num 64 when no number is given): from up on the ground it walks round
outside for coal that shows, and makes charcoal when there's too little.
Only for mining blocks out of the world: items lying on the ground are pickupNearbyItems, planting saplings is
plantSaplings, wood is gatherWood.`;

// Define parameters for the CollectBlock action
export const parameters = z.object({
  blockType: z.string().describe("The type of block to collect."),
  range: z
    .number()
    .nullable()
    .describe("The maximum distance to search for blocks."),
  num: z.number().describe("The number of blocks to collect."),
});

// Implement the CollectBlock action
export async function execute(args: any) {
  console.log(`Executing CollectBlock with args:`, args);

  // Validate arguments
  const parsed = parameters.safeParse(args);
  if (!parsed.success) {
    console.error(`Invalid parameters for CollectBlock.`);
    return;
  }

  const { blockType, num } = parsed.data;
  const range = parsed.data.range ?? 16;

  const coalOutside = /^(deepslate_)?coal(_ore)?$/.test(blockType.trim().toLowerCase().replace(/\s+/g, "_")) && !underRock(bot.entity.position);
  const got = coalOutside ? await coalTrip(num) : await collectBlock(blockType, num, range, { byOwner: true });
  const pretty = blockType.replace(/_/g, " ");
  // Say what it really got: a stop or a broken tool can end it early
  if (got >= num) bot.chat(`Collected ${got} ${pretty}.`);
  else if (got > 0) bot.chat(`Collected ${got} of ${num} ${pretty}.`);
  else bot.chat(`I couldn't collect any ${pretty}.`);
}

/** Coal as it gets its own (skills/getCoal), at any time; how much it got. */
async function coalTrip(num: number): Promise<number> {
  const { getCoal } = await import("../skills/getCoal");
  const { carriedFor } = await import("../skills/mine");
  const had = carriedFor("coal");
  await getCoal(num, true);
  return carriedFor("coal") - had;
}
