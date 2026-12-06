// Path: src/core/sculk.ts
// The deep dark's sculk that listens. A sculk sensor hears digging, steps and
// blocks placed within 8 blocks of it, and one with a shrieker near sets that
// off; the fourth shriek brings the Warden, which nothing it wears stands up
// to. So nothing is dug near either: far enough that a sensor it never saw
// (behind the one it did) doesn't hear it.

import { Vec3 } from "vec3";
import { bot } from "./body";
import { rareNear, statesOf } from "./chunks";

type Cell = { x: number; y: number; z: number };

/** No digging this near a sculk sensor or shrieker: twice what a sensor hears. */
export const SCULK_KEEP_OFF = 16;

const LISTENERS = ["sculk_sensor", "calibrated_sculk_sensor", "sculk_shrieker"];
// Looked over at once, and for how long that's good (chunks come in as it goes)
const LOOK = 48;
const LOOK_MS = 20_000;

let seen: { at: Vec3; dimension: string; till: number; found: Vec3[] } | null = null;

/** The sculk sensors and shriekers round there, from one look kept a little while. */
function listenersRound(pos: Cell): Vec3[] {
  const here = new Vec3(pos.x, pos.y, pos.z);
  const dimension = String(bot.game?.dimension ?? "");
  if (!seen || seen.dimension !== dimension || Date.now() > seen.till || seen.at.distanceTo(here) > LOOK - SCULK_KEEP_OFF - 1) {
    seen = { at: here, dimension, till: Date.now() + LOOK_MS, found: rareNear(here, LOOK, statesOf(LISTENERS)) };
  }
  return seen.found;
}

/** The nearest sculk sensor or shrieker within `within` blocks of there, or null. */
export function sculkListenerNear(pos: Cell, within = SCULK_KEEP_OFF): Vec3 | null {
  const here = new Vec3(pos.x, pos.y, pos.z);
  let best: Vec3 | null = null;
  for (const p of listenersRound(pos)) if (p.distanceTo(here) <= within && (!best || p.distanceTo(here) < best.distanceTo(here))) best = p;
  return best;
}

/** Forgets what it saw (tests, a new world). */
export const forgetSculk = (): void => {
  seen = null;
};
