// Path: src/core/ladders.ts
// The step from a floor into a ladder's lowest rung. Going up, the pathfinder
// aims such a step at the top of the rung, against the wall, which can't be
// got to from the floor beside it: it pressed no key and stood there till the
// walk was given up. It's aimed at the middle of the rung instead; once in
// the ladder, climbing goes on as before.

import { Vec3 } from "vec3";
import { onLogin } from "./body";

type Spot = { x: number; y: number; z: number };

/**
 * Aims each level step from the side into a ladder at the middle of that
 * rung, in a path as the pathfinder left it. `from`: where it stands. Pure.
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
    if (aside && onTop && Math.floor(before.y) === y && isLadder(x, y, z)) {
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
