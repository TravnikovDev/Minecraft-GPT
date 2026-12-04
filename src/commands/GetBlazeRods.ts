// Path: src/commands/GetBlazeRods.ts
// "Go for blaze rods": its blaze trip as an order, packed at home like any
// trip there (gold armour against piglins, golden apples, bow and arrows,
// filling food), never a plain walk through its portal.

import { z } from "zod";
import { report } from "../core/narrator";
import { describeFailure } from "../core/result";

export const description = `Go for blaze rods: the bot packs at home for the Nether (gold armour, golden apples, bow and arrows, food), goes through its portal, along its tunnel and down to the fortress's blaze spawner, and fights blazes for their rods. Examples: "go for blaze rods", "get blaze rods", "go farm blazes", "kill some blazes".`;

export const parameters = z.object({});

export async function execute(): Promise<void> {
  const { blazeTrip, rodsOwned } = await import("../skills/endgame/blazes");
  const went = await blazeTrip();
  report(went.ok ? `I have ${rodsOwned()} blaze rods.` : `No blaze rods this time: ${describeFailure(went)}.`);
}
