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
// Seconds it waits to know where they are, just after joining
const SEE_THEM_S = 5;

/**
 * One sentence on where it is on its way through the game, and what's next:
 * by the furthest milestone it has reached (one of its first day's open
 * again, its stone tools lost in lava, said "still settling in" in its iron age).
 */
export function journeyLine(): string {
  const reached = reachedAt();
  const top = Math.max(0, ...MILESTONES.filter((m) => reached[m.id]).map((m) => m.tier));
  const stage = ((): string => {
    if (reached["stronghold"]) return "I've found the stronghold";
    if (reached["nether_portal"]) return "I've got my Nether portal";
    if (top >= 4) return "I'm getting ready for the Nether";
    if (top === 3) return toolTier("pickaxe") >= TIER.diamond ? "I'm in my diamond age" : "I'm in my iron age";
    if (top === 2 || reached["tier1"]) return "I'm in my stone age, getting my mine going";
    return "I'm still settling in";
  })();
  const next = nextMilestone(MILESTONES.filter((m) => m.tier >= top)) ?? nextMilestone(MILESTONES);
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
      // (just joined, where they are isn't sent yet: a few seconds for it)
      for (let k = 0; k < SEE_THEM_S && !bot.players[owner]?.entity && !isCommandCancelled(); k++) await new Promise((r) => setTimeout(r, 1_000));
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
