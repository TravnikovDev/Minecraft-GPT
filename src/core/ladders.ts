// Path: src/core/ladders.ts
// The pathfinder aims at the top of a ladder against its wall. When the
// ladder starts on a one-block step, that puts the target two blocks up.
// Aim inside the first rung and let the pathfinder handle the climb.

import { Vec3 } from "vec3";
import { onLogin } from "./body";

type Spot = { x: number; y: number; z: number };

/**
 * Aim a walk or jump into a ladder from the side at the middle of the
 * rung. `from` is where the bot stands before the first step. Pure.
 */
export function intoLadders(path: Spot[], from: Spot, isLadder: (x: number, y: number, z: number) => boolean): void {
  let before = from;
  for (const step of path) {
    const x = Math.floor(step.x);
    const z = Math.floor(step.z);
    // (the rung it was put on top of)
    const y = Math.floor(step.y) - 1;
    const aside = Math.floor(before.x) !== x || Math.floor(before.z) !== z;
    const onTop = step.y === y + 1 && (step.x - x !== 0.5 || step.z - z !== 0.5);
    const rise = y - Math.floor(before.y);
    if (aside && onTop && (rise === 0 || rise === 1) && isLadder(x, y, z)) {
      step.x = x + 0.5;
      step.y = y;
      step.z = z + 0.5;
    }
    before = step;
  }
}

onLogin((bot) => {
  // (sent after the pathfinder has set its steps, and before it follows them)
  bot.on?.("path_update" as never, ((found: { path: Spot[] }) => {
    if (bot.entity) intoLadders(found.path, bot.entity.position, (x, y, z) => bot.blockAt(new Vec3(x, y, z))?.name === "ladder");
  }) as never);
});
