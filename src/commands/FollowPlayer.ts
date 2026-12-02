// Path: src/actions/FollowPlayer.ts

import { z } from "zod";
import { followPlayer, goToPlayer } from "../actions/movement";
import { getNearbyPlayerNames } from "../actions/world";
import { bot } from "../core/body";
import { ridingWithOwner } from "../managers/ownerDialog";
import { isCommandCancelled } from "../core/commandContext";
import { isAnyReflexActive } from "../core/reflexes";
import { isCutOff } from "../core/overGround";
import { pathing } from "../core/plugins";
import { reply } from "../core/narrator";
import { Vec3 } from "vec3";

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

// This long in one place while they're further off, it checks if it's cut off
const STANDING_S = 5;
// It goes after them through a portal they went through this near it
const PORTAL_AFTER = 48;

/** Through the portal they were last seen by, if there's one: true when it went. */
async function afterThemThrough(seenAt: { x: number; y: number; z: number }): Promise<boolean> {
  const { portalAt } = await import("../skills/endgame/portalSite");
  const portal = portalAt(seenAt, 2);
  if (!portal) return false;
  const { dimensionNow, throughPortal } = await import("../skills/endgame/state");
  const to = dimensionNow() === "the_nether" ? "overworld" : "the_nether";
  reply("Coming after you through the portal!");
  const went = await throughPortal(portal.inner, to);
  if (!went.ok) console.log(`Follow: couldn't go after them through the portal: ${went.detail ?? went.reason}.`);
  return went.ok;
}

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
  let still = 0; // seconds it has stood in one place, away from them
  let was = bot.entity.position.clone();
  let seenAt: { x: number; y: number; z: number } | null = null; // where they were last seen
  while (!isCommandCancelled()) {
    await new Promise((r) => setTimeout(r, 1_000));
    if (isCommandCancelled()) break;
    // Cut off from them (on a ledge): following finds no way, a walk to them
    // may dig its way off
    const them = bot.players[userToFollow]?.entity;
    if (them) seenAt = them.position.clone();
    // Gone from right by a portal: they went through it, and it goes after them
    else if (seenAt && bot.entity.position.distanceTo(new Vec3(seenAt.x, seenAt.y, seenAt.z)) <= PORTAL_AFTER) {
      const where = seenAt;
      seenAt = null;
      if (await afterThemThrough(where)) continue;
    }
    const here = bot.entity.position;
    still = them && here.distanceTo(them.position) > distance + 3 && here.distanceTo(was) < 1 && !isAnyReflexActive() ? still + 1 : 0;
    was = here.clone();
    if (still >= STANDING_S) {
      still = 0;
      if (isCutOff()) {
        await goToPlayer(userToFollow, distance);
        if (isCommandCancelled()) break;
        await followPlayer(userToFollow, distance);
      }
    }
    if (!pathing.hasGoal() && !isAnyReflexActive() && bot.players[userToFollow]?.entity) await followPlayer(userToFollow, distance);
  }
}
