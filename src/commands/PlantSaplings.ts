// Path: src/commands/PlantSaplings.ts
// Plants saplings: its own (those in its chests too) in a good place near its
// home, or what it carries on free ground next to the owner.

import { z } from "zod";
import { bot } from "../core/body";
import { describePlanted, plantSaplings, wantedSapling } from "../actions/forestry";
import { ownerEntity } from "../managers/ownerDialog";
import { describeFailure } from "../core/result";

export const description = `Plants saplings: in a good place 30 to 80 blocks from the bot's home (from its chests too), or with
near "owner" those it carries on free ground next to the owner ("plant it here"). Not for picking saplings up (that's pickupNearbyItems).
Examples: "Replant the trees", "Plant the saplings", "Plant an oak sapling here" (near owner, sapling oak_sapling, count 1),
"Plant your saplings around me" (near owner).`;

export const parameters = z.object({
  near: z.string().nullable().describe('"owner" to plant next to the owner; null for a good place near its home.'),
  sapling: z.string().nullable().describe("Which sapling, e.g. oak_sapling; null for any it has."),
  count: z.number().nullable().describe("How many to plant; null for all it can."),
});

export async function execute(args: any): Promise<void> {
  console.log(`Executing PlantSaplings with args:`, args);
  const parsed = parameters.safeParse(args);
  if (!parsed.success) {
    console.error(`Invalid parameters for PlantSaplings.`, parsed.error);
    return;
  }
  const { near, sapling, count } = parsed.data;
  const { shelter } = await import("../skills/capabilities");
  if (!near && shelter()) {
    const { plantNearHome } = await import("../skills/grove");
    const { result, planted } = await plantNearHome(count ?? undefined, (name) => wantedSapling(name, sapling));
    // (what it planted it has said)
    if (planted.size === 0 && !result.ok) bot.chat(`I couldn't plant them: ${describeFailure(result)}.`);
    return;
  }
  if (!bot.inventory.items().some((i) => i.name.endsWith("_sapling") || i.name === "mangrove_propagule")) {
    bot.chat("I don't have any saplings.");
    return;
  }
  const around = near ? ownerEntity() : bot.entity;
  if (!around) {
    bot.chat("I can't see you, so I don't know where to plant.");
    return;
  }
  const planted = await plantSaplings(around.position.floored(), sapling, count ?? 64);
  bot.chat(planted.size === 0 ? "I couldn't find free soil to plant on." : `Planted ${describePlanted(planted)}.`);
}
