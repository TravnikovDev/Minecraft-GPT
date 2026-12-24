// Path: src/skills/endgame/pearls.ts

import { describeFailure, fail, ok, type ActionResult } from "../../core/result";
import { count } from "./state";

/** Eyes of ender: blaze powder from rods, then an eye from each pearl and powder. */
export async function craftEyes(want: number): Promise<ActionResult> {
  if (count("ender_eye") >= want) return ok();
  const { acquire } = await import("../acquire");
  const { liveWorld } = await import("../world");
  const need = want - count("ender_eye");
  // acquire takes the total to have in the bag, including any already there.
  if (count("blaze_powder") < need) {
    const made = await acquire("blaze_powder", need, liveWorld);
    if (!made.ok) return fail(made.reason, `no blaze powder (${describeFailure(made)})`);
  }
  const eyes = await acquire("ender_eye", want, liveWorld);
  if (!eyes.ok && count("ender_eye") < want) return fail(eyes.reason, `only ${count("ender_eye")} of ${want} eyes of ender (${describeFailure(eyes)})`);
  return ok();
}
