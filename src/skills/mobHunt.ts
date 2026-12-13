// Path: src/skills/mobHunt.ts
// Hunting a kind of monster for what it drops (spiders for string). It
// fights the ones it finds around it, picks up what they leave, and walks
// on to look when there are none. A mob it couldn't kill (out of reach on a
// wall, across a ravine) is passed over for the rest of the hunt.

import { penned } from "./penned";
import pf from "mineflayer-pathfinder";
import { bot } from "../core/body";
import { isCommandCancelled } from "../core/commandContext";
import { fighting } from "../core/plugins";
import { goTo } from "../core/primitives";
import { fail, ok, type ActionResult } from "../core/result";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
// How far it sees a mob to go for
const SIGHT = 48;
// One fight, then on to the next (a mob it can't get to must not take the whole hunt)
const FIGHT_MS = 20_000;
// With none in sight and none found by walking, a short wait before looking again
const WAIT_MS = 5_000;

/** The nearest of these mobs to go for: in sight range, not one already passed over. Pure. */
export function nextQuarry<T extends { id: number; name?: string; distance: number }>(mobs: T[], kind: string, skipped: Set<number>, sight = SIGHT): T | null {
  const open = mobs.filter((m) => m.name === kind && m.distance < sight && !skipped.has(m.id));
  return open.sort((a, b) => a.distance - b.distance)[0] ?? null;
}

/**
 * Fights `mob`s around here until it carries `want` of `item`, for up to
 * `minutes` and while `stillOn` (spiders: while it's night). Ok when it got them all; a failure says how many it has.
 */
export async function huntMobsFor(mob: string, item: string, want: number, minutes = 8, stillOn: () => boolean = () => true): Promise<ActionResult> {
  const { attackEntity } = await import("../actions/combat");
  const { pickupNearbyItems } = await import("../actions/pickup");
  const { exploreFor } = await import("./explore");
  const { downOrWet } = await import("../actions/edges");
  const carried = (): number => bot.inventory.items().filter((i) => i.name === item).reduce((n, i) => n + i.count, 0);
  const skipped = new Set<number>();
  const until = Date.now() + minutes * 60_000;
  const next = () => {
    const here = bot.entity.position;
    // (never one down in a cave, far below it or in water: after a spider
    // in a cave under it, its walk dug its way down to it at night, and
    // zombies there knocked it into lava)
    return nextQuarry(Object.values(bot.entities).filter((e) => (e.name !== mob || !downOrWet(e)) && !penned(e)).map((e) => ({ id: e.id, name: e.name, distance: e.position.distanceTo(here), entity: e })), mob, skipped);
  };
  while (carried() < want && Date.now() < until && !isCommandCancelled() && stillOn()) {
    const quarry = next();
    if (!quarry) {
      // Found is one to go for, nothing else: with one too far off for that
      // (or passed over) taken for found, this went round and round without
      // a walk or a wait, and nothing else in the bot got a turn
      // (a search ends too once `stillOn` doesn't hold: the loop then stops)
      if (!(await exploreFor(`${mob}s`, () => next() !== null || !stillOn(), 2))) await sleep(WAIT_MS);
      continue;
    }
    await goTo(new pf.goals.GoalFollow(quarry.entity, 2));
    await attackEntity(quarry.entity, false);
    const end = Date.now() + FIGHT_MS;
    while (bot.entities[quarry.id] && Date.now() < end && !isCommandCancelled()) await sleep(400);
    fighting.stop();
    if (bot.entities[quarry.id]) skipped.add(quarry.id);
    await pickupNearbyItems(bot, 10);
  }
  const have = carried();
  return have >= want ? ok() : fail("missing_items", `only ${have} of ${want} ${item.replace(/_/g, " ")}`);
}
