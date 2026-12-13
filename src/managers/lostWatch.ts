// Path: src/managers/lostWatch.ts
// A mining trip that takes it away from its mine: it keeps moving and
// getting things, so nothing else sees anything wrong (managers/stuckWatch).
// More than LOST_BLOCKS off its stairs, rooms and sleeves for LOST_MS, the
// trip ends and it goes back to its stairs. Time a reflex has it (a fight,
// running from a creeper), or that it spends at home's chests or fetching
// blocks on purpose, doesn't count, nor does anything that isn't a
// mining trip (getting its things back after a death, a cave it goes to).

import { bot } from "../core/body";
import { Bucket, cancelRunning, currentTask, LOST, propose, type TaskSpec } from "../core/arbiter";
import { isCommandCancelled } from "../core/commandContext";
import { report } from "../core/narrator";
import { isAnyReflexActive } from "../core/reflexes";
import { describeFailure, wasStopped } from "../core/result";

export const LOST_BLOCKS = 12;
export const LOST_MS = 60_000;

/**
 * Counts the time it's been too far off: call it with how far it is and
 * whether the time counts now (`paused`: a reflex has it); true once that's
 * LOST_MS in a row. Coming back near starts it again. Pure.
 */
export function lostTimer(): { check: (off: number, paused: boolean, now: number) => boolean; reset: () => void } {
  let far = 0;
  let last: number | null = null;
  return {
    check: (off, paused, now) => {
      const since = last === null ? 0 : now - last;
      last = now;
      if (off <= LOST_BLOCKS) far = 0;
      else if (!paused) far += since;
      return far >= LOST_MS;
    },
    reset: () => {
      far = 0;
      last = null;
    },
  };
}

const timer = lostTimer();
let busy = false;

/** A new connection: start over. */
export function resetLostWatch(): void {
  timer.reset();
}

const BACK = "going back to my mine's stairs";

/** Back to its stairs; cut off on the way under ground, it goes on afterwards (after a death it's elsewhere, and other things come first). */
function backTask(again = false): TaskSpec {
  return {
    name: BACK,
    bucket: Bucket.Upkeep,
    urgent: true,
    // (digging its way back can be a long tunnel; what's dug stays, so the next go is shorter)
    maxMs: 15 * 60_000,
    resume: () => (cutOffOnTheWay ? backTask(true) : null),
    run: async () => {
      const { backToMyStairs, minePlace } = await import("../skills/mine");
      // What cut it off may have taken it elsewhere (an order to come): then
      // there's nothing left to go back from
      const at = again && bot.entity ? minePlace(bot.entity.position) : null;
      if (again && (at?.where !== "under" || at.off <= LOST_BLOCKS / 4)) return;
      cutOffOnTheWay = true;
      const back = await backToMyStairs();
      cutOffOnTheWay = isCommandCancelled() && bot.entity !== undefined && minePlace(bot.entity.position)?.where === "under";
      if (!back.ok && !wasStopped(back)) report(`I couldn't get back to my mine's stairs: ${describeFailure(back)}.`);
    },
  };
}
let cutOffOnTheWay = false;

/** Called every few seconds: ends a trip to its mine that has got away from it, and takes it back. */
export async function checkLost(): Promise<void> {
  if (busy || !bot.entity) return;
  const { miningTrip, minePlace } = await import("../skills/mine");
  const trip = miningTrip();
  const task = currentTask();
  const at = trip && task && bot.entity ? minePlace(bot.entity.position) : null;
  if (!trip || !task || !at) return timer.reset();
  // A house shift goes down its mine for what the house takes and then on to
  // its site, 45 blocks and more off, on purpose: it isn't lost (it was
  // stopped and sent back to the stairs, again and again)
  if (task.name.startsWith("building")) return timer.reset();
  if (at.where === "in") trip.beenIn = true;
  // On the way there it isn't lost
  if (!trip.beenIn) return timer.reset();
  // What it does away from its mine on purpose doesn't count, like a reflex
  if (!timer.check(at.off, isAnyReflexActive() || trip.errands > 0, Date.now())) return;
  busy = true;
  try {
    timer.reset();
    console.log(`Lost: ${Math.round(at.off)} blocks from my mine at ${bot.entity.position.floored()} for over ${LOST_MS / 1000}s, on ${task.name}.`);
    report(`I got ${Math.round(at.off)} blocks away from my mine, so I stopped ${task.name} and I'm going back to its stairs.`);
    await cancelRunning(LOST, false);
    propose(backTask(), { front: true });
  } catch (error) {
    console.error("Lost watcher failed:", error);
  } finally {
    busy = false;
  }
}
