// Path: src/core/cliffs.ts
// Where there's a deep drop close by: no work of its own goes there. On a
// cliff it ends up on its edge, what it digs falls down there, and so does
// the bot.

import { Vec3 } from "vec3";
import { knownBlock } from "./primitives";

const OFF_A_CLIFF = 2;
const DEEP = 5;

/**
 * True for a block by a cliff: within OFF_A_CLIFF columns it's open for more
 * than DEEP blocks down (water is no drop; what isn't known is one). `top`:
 * the ground there, where it's known already.
 */
export function byACliff(x: number, z: number, y: number, top: (x: number, z: number) => { y: number } | undefined = () => undefined): boolean {
  const open = (at: Vec3): boolean => {
    const b = knownBlock(at);
    return !b || (b.boundingBox !== "block" && !/^(water|bubble_column)$/.test(b.name));
  };
  for (let dx = -OFF_A_CLIFF; dx <= OFF_A_CLIFF; dx++)
    for (let dz = -OFF_A_CLIFF; dz <= OFF_A_CLIFF; dz++) {
      if ((dx === 0 && dz === 0) || (top(x + dx, z + dz)?.y ?? -Infinity) >= y - DEEP) continue;
      let down = 0;
      while (down <= DEEP && open(new Vec3(x + dx, y - down, z + dz))) down++;
      if (down > DEEP) return true;
    }
  return false;
}
