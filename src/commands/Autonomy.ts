// Path: src/commands/Autonomy.ts
// The owner lets the bot live its own life (go for its milestones, sleep in
// its shelter at night) or asks it to stay and wait for orders.

import { z } from "zod";
import { reply } from "../core/narrator";
import { BotCommands } from "./types";
// The curriculum is loaded when used: it reaches back to the command registry

export const description = `Turns the bot's own life on or off. On: any job it has for the owner ends, and when the owner gives no orders, it works toward its
milestones by itself (tools, a shelter, food, a bed, chests) and sleeps in its shelter at night. Off: it only does what
the owner asks. Examples (on): "Go live your life", "You're free", "Do your own thing", "Play on your own".
Examples (off): "Stay with me", "Take a break", "Wait for my orders", "Stop doing your own thing".`;

export const parameters = z.object({
  on: z.boolean().describe("true to let it live its own life, false to wait for orders."),
});

export async function execute(args: unknown): Promise<void> {
  const parsed = parameters.safeParse(args);
  if (!parsed.success) return;
  const { automationAllowed } = await import("../config/serverProfile");
  if (parsed.data.on && !automationAllowed()) {
    reply("This server doesn't allow bots to act on their own, so I'll wait for your orders.");
    return;
  }
  const { progressReport, setAutonomy } = await import("../skills/curriculum");
  // This command runs outside the queue. A follow order would otherwise
  // keep its turn ahead of every milestone, even after a pause.
  if (parsed.data.on) {
    const { dropCommand } = await import("../managers/actionManager");
    await dropCommand(BotCommands.FollowPlayer, "returning to my own tasks");
  }
  await setAutonomy(parsed.data.on);
  // Its own life means no job for the owner: one left on would cut in on it at once
  const ended = parsed.data.on ? await endJob() : null;
  reply(parsed.data.on ? `Okay, I'll look after myself!${ended ? ` I'm off duty as your ${ended}.` : ""} ${progressReport()}` : "Okay, I'll wait for your orders.");
}

/** Ends the job it has (its shift, running or waiting, too); the job's name, or null with none. */
async function endJob(): Promise<string | null> {
  const { currentRole, clearRole } = await import("../roles/role");
  const had = currentRole();
  if (!had) return null;
  const { cancelRunning, currentTask, dropPending } = await import("../core/arbiter");
  const { ROLE_PREFIX } = await import("../roles/runner");
  dropPending((t) => t.name.startsWith(ROLE_PREFIX));
  if (currentTask()?.name.startsWith(ROLE_PREFIX)) await cancelRunning("off duty", false);
  await clearRole();
  return had.job;
}
