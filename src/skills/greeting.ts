// Path: src/skills/greeting.ts
// The owner comes on (or the bot does while they're on): a hello and one
// sentence on where it is on its way through the game, then it walks over,
// follows them and asks if they need it. No reports of what it did while
// they were away: they see that for themselves.

import { followPlayer, goToPlayer } from "../actions/movement";
import { Bucket, propose } from "../core/arbiter";
import { bot } from "../core/body";
import { isCommandCancelled } from "../core/commandContext";
import { reply } from "../core/narrator";
import { pathing } from "../core/plugins";
import { TIER, toolTier } from "./capabilities";
import { MILESTONES, nextMilestone, reachedAt } from "./milestones";

// It walks over to them only from this near (further off it only asks)
const WALK_OVER = 64;
// How near it keeps while it follows them
const FOLLOW_AT = 3;

/** One sentence on where it is on its way through the game, and what's next. */
export function journeyLine(): string {
  const next = nextMilestone(MILESTONES);
  const reached = reachedAt();
  const stage = ((): string => {
    if (reached["stronghold"]) return "I've found the stronghold";
    if (reached["nether_portal"]) return "I've got my Nether portal";
    switch (next?.tier ?? 5) {
      case 1:
        return "I'm still settling in";
      case 2:
        return "I'm in my stone age, getting my mine going";
      case 3:
        return toolTier("pickaxe") >= TIER.diamond ? "I'm in my diamond age" : "I'm in my iron age";
      case 4:
        return "I'm getting ready for the Nether";
      default:
        return "I'm on my way to the End";
    }
  })();
  return next ? `${stage}; next up: ${next.title}.` : `${stage}.`;
}

/**
 * Says hello to `owner` with where it is on its way, then walks over and
 * follows them, asking if they need it, for `ms`; an order of theirs cuts in
 * (a role's bucket: orders come first, its own life after), and after that
 * its own life goes on.
 */
export function welcome(owner: string, ms: number): void {
  reply(`Hey ${owner}, how are you doing? ${journeyLine()}`);
  propose({
    name: `greeting ${owner}`,
    bucket: Bucket.Role,
    maxMs: ms + 60_000,
    run: async () => {
      const until = Date.now() + ms;
      const them = bot.players[owner]?.entity;
      if (!them || them.position.distanceTo(bot.entity.position) > WALK_OVER) {
        reply("Do you need any help from me?");
        return;
      }
      await goToPlayer(owner, FOLLOW_AT);
      if (isCommandCancelled()) return;
      reply("Do you need any help from me?");
      while (Date.now() < until && !isCommandCancelled()) {
        if (!pathing.hasGoal() && bot.players[owner]?.entity) await followPlayer(owner, FOLLOW_AT);
        await new Promise((r) => setTimeout(r, 1_000));
      }
      pathing.stop();
    },
  });
}
