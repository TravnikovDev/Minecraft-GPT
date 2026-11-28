// Path: src/actions/FollowPlayer.ts

import { z } from "zod";
import { followPlayer } from "../actions/movement";
import { getNearbyPlayerNames } from "../actions/world";
import { bot } from "../core/body";
import { ridingWithOwner } from "../managers/ownerDialog";
import { isCommandCancelled } from "../core/commandContext";
import { isAnyReflexActive } from "../core/reflexes";
import { pathing } from "../core/plugins";

export const description = `When user asks the bot to follow a player, the bot will follow the player at a specified distance.
Example: "Follow player Steve at a distance of 2 blocks.", "Follow me", "Let's go", "Let's go together".`;

// Define parameters for the FollowPlayer action
export const parameters = z.object({
  player_name: z.string().describe("The name of the player to follow."),
  distance: z
    .number()
    .nullable()
    .describe("The distance to keep from the player."),
});

// Implement the FollowPlayer action
export async function execute(args: any) {
  // Riding in the owner's boat: getting out would leave the bot in the water
  if (ridingWithOwner()) {
    bot.chat("I'm right here in the boat with you.");
    return;
  }
  console.log(`Executing FollowPlayer with args:`, args);

  // Validate arguments
  const parsed = parameters.safeParse(args);
  if (!parsed.success) {
    console.error(
      `Missing parameters for FollowPlayer: player_name or distance is undefined.`
    );
    return;
  }

  let { player_name, distance } = parsed.data;
  distance = distance || 3;

  let userToFollow;
  if (player_name) {
    userToFollow = player_name;
  } else {
    const players = getNearbyPlayerNames(1000);
    userToFollow = players[0];
  }

  const result = await followPlayer(userToFollow, distance);
  if (!result) {
    bot.chat(`Failed to follow ${player_name}`);
    return;
  }
  bot.chat(`Following ${player_name}`);
  // Following is a task that lasts: it ends when the owner says stop or
  // something else needs the bot (the arbiter cancels it, and it carries on
  // after). If the follow goal is lost (the player left and came back), set it again.
  while (!isCommandCancelled()) {
    await new Promise((r) => setTimeout(r, 1_000));
    if (isCommandCancelled()) break;
    if (!pathing.hasGoal() && !isAnyReflexActive() && bot.players[userToFollow]?.entity) await followPlayer(userToFollow, distance);
  }
}
