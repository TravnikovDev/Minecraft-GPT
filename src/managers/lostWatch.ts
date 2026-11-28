// Path: src/managers/lostWatch.ts
// A mining trip that takes it away from its mine: it keeps moving and
// getting things, so nothing else sees anything wrong (managers/stuckWatch).
// More than LOST_BLOCKS off its stairs, rooms and sleeves for LOST_MS, the
// trip ends and it goes back to its stairs. Time a reflex has it (a fight,
// running from a creeper) doesn't count, nor does anything that isn't a
// mining trip (getting its things back after a death, a cave it goes to).

import { bot } from "../core/body";
import { Bucket, cancelRunning, currentTask, propose } from "../core/arbiter";
import { report } from "../core/narrator";
import { isAnyReflexActive } from "../core/reflexes";
import { describeFailure } from "../core/result";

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

/** Called every few seconds: ends a mining trip that has got away from its mine, and takes it back. */
export async function checkLost(): Promise<void> {
  if (busy || !bot.entity) return;
  const { backToMyStairs, miningTrip, offMyMine } = await import("../skills/mine");
  const trip = miningTrip();
  const task = currentTask();
  const off = trip && task ? offMyMine(bot.entity.position) : null;
  if (!trip || !task || off === null) return timer.reset();
  // On the way there it isn't lost
  if (off <= 2) trip.beenIn = true;
  if (!trip.beenIn) return timer.reset();
  if (!timer.check(off, isAnyReflexActive(), Date.now())) return;
  busy = true;
  try {
    timer.reset();
    const at = bot.entity.position.floored();
    console.log(`Lost: ${Math.round(off)} blocks from my mine at ${at} for over ${LOST_MS / 1000}s, on ${task.name}.`);
    report(`I got ${Math.round(off)} blocks away from my mine, so I stopped ${task.name} and I'm going back to its stairs.`);
    await cancelRunning("too far from my mine", false);
    propose(
      {
        name: "going back to my mine's stairs",
        bucket: Bucket.Upkeep,
        maxMs: 5 * 60_000,
        run: async () => {
          const back = await backToMyStairs();
          if (!back.ok) report(`I couldn't get back to my mine's stairs: ${describeFailure(back)}.`);
        },
      },
      { front: true }
    );
  } catch (error) {
    console.error("Lost watcher failed:", error);
  } finally {
    busy = false;
  }
}
