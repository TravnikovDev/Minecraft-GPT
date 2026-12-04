// Path: src/commands/ForgetLostThings.ts
// "I collected your things": the owner has what it dropped when it died. It
// stops going back for it, and forgets that it's lost.

import { z } from "zod";
import { clearLastDeath, getLastDeath } from "../actions/recovery";
import { reply } from "../core/narrator";
import { dropCommand } from "../managers/actionManager";
import { note } from "../planner/diary";

export const description = `The owner already has the things the bot dropped when it died, or says not to go for them:
the bot stops going back for them, and forgets them. Examples: "I collected your things", "I have your stuff",
"Stop trying to get your things back", "Forget your items", "Don't go back for your things".`;

export const parameters = z.object({});

export async function execute(): Promise<void> {
  const death = getLastDeath();
  clearLastDeath();
  // (its things lying in the Nether too: its next trip there doesn't go for them)
  const { endgame, noteEndgame } = await import("../skills/endgame/state");
  if (endgame().netherDropped) await noteEndgame({ netherDropped: undefined });
  await dropCommand("recoverItems", "the owner has my things");
  if (!death) return reply("Okay! I wasn't missing anything to go back for.");
  const p = death.position.floored();
  console.log(`Recovery: the owner has my things from ${p}; forgetting them.`);
  await note(`The owner has what I dropped at ${p.x}, ${p.y}, ${p.z}: I don't go back for it.`);
  reply("Thank you! I won't go back for my things.");
}
