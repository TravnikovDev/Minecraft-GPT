// Path: src/commands/UseNetherPortal.ts
// Through its Nether portal and back, on the owner's word. With no portal
// yet it builds one first (10 obsidian and flint and steel from its chests).
// In the Nether it makes the safe spot round its portal there.

import { z } from "zod";
import { reply } from "../core/narrator";
import { describeFailure, wasStopped } from "../core/result";
import { tellOwner } from "../managers/ownerDialog";

export const description = `Takes the bot through its Nether portal: into the Nether, or back to the overworld.
With no portal yet, it builds one near its home first (it needs 10 obsidian and flint and steel).
Example: "Go to the Nether", "Let's go to the Nether", "Go back to the overworld", "Go home" (said in the Nether), "Leave the Nether".`;

export const parameters = z.object({
  to: z.enum(["the_nether", "overworld"]).describe('Where to go: "the_nether", or "overworld" to come back.'),
});

export async function execute(args: unknown): Promise<void> {
  const parsed = parameters.safeParse(args);
  if (!parsed.success) {
    reply('Into the Nether or back to the overworld? Say "go to the Nether" or "go back to the overworld".');
    return;
  }
  const { to } = parsed.data;
  const { dimensionNow, endgame, goToDimension } = await import("../skills/endgame/state");
  if (dimensionNow() === to) {
    reply(to === "the_nether" ? "I'm in the Nether already." : "I'm in the overworld already.");
    return;
  }
  if (to === "the_nether" && !endgame().overworldPortal) {
    tellOwner("I have no Nether portal yet: I'll build it first, near my home.");
    const built = await (await import("../skills/endgame/portal")).buildNetherPortal();
    if (wasStopped(built)) return;
    if (!built.ok) {
      reply(`I can't build my portal: ${describeFailure(built)}.`);
      return;
    }
  }
  tellOwner(to === "the_nether" ? "Off to the Nether, through my portal." : "Back to the overworld, through my portal.");
  const went = await goToDimension(to);
  if (wasStopped(went)) return;
  if (!went.ok) {
    reply(`I couldn't go through my portal: ${describeFailure(went)}.`);
    return;
  }
  if (to === "overworld") {
    reply("I'm back in the overworld.");
    return;
  }
  const safe = await (await import("../skills/endgame/portalSite")).secureNetherSide();
  reply(safe.ok ? "I'm in the Nether. My portal here has a floor and walls round it now." : `I'm in the Nether. ${describeFailure(safe)}.`);
}
