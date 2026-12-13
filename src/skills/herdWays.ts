// Path: src/skills/herdWays.ts
// The ground an animal can walk to a spot from, on its own legs: a block up,
// three down, no jumps over gaps, no doors. The bot's own walks jump gaps and
// climb where no cow follows, so on rough ground animals are led along these.

import { Vec3 } from "vec3";
import { breathe } from "../core/chunks";
import { knownBlock } from "../core/primitives";

// How far down an animal drops of its own accord
const MOST_FALL = 3;
// Cells looked at before everything else gets a turn
const AT_ONCE = 2_000;

const key = (x: number, y: number, z: number): string => `${x},${y},${z}`;

/** For each cell an animal can walk from: the next cell on its way, and how many steps are left. */
export type HerdWays = Map<string, { at: Vec3; next: string | null; left: number }>;

/**
 * Looks outward from `to`, nearest first, for the cells an animal can walk
 * there from, no further than `range` across. Stops once all of `wanted` are
 * on the map (animals' positions).
 */
export async function herdWays(to: Vec3, range: number, wanted: Vec3[]): Promise<HerdWays> {
  const seen = new Map<string, 0 | 1 | 2>(); // open, floor, neither
  const kind = (x: number, y: number, z: number): 0 | 1 | 2 => {
    const k = key(x, y, z);
    let v = seen.get(k);
    if (v === undefined) {
      const b = knownBlock(new Vec3(x, y, z));
      v = !b || b.name === "lava" || /_door$|_gate$/.test(b.name) ? 2 : b.boundingBox !== "block" ? 0 : /_fence$|_wall$/.test(b.name) ? 2 : 1;
      seen.set(k, v);
    }
    return v;
  };
  const open = (x: number, y: number, z: number): boolean => kind(x, y, z) === 0;
  const stands = (x: number, y: number, z: number): boolean => open(x, y, z) && open(x, y + 1, z) && kind(x, y - 1, z) === 1;
  const start = to.floored();
  const ways: HerdWays = new Map([[key(start.x, start.y, start.z), { at: start, next: null, left: 0 }]]);
  const queue: Vec3[] = [start];
  let missing = [...wanted];
  for (let i = 0; i < queue.length && missing.length > 0; i++) {
    if (i % AT_ONCE === AT_ONCE - 1) {
      await breathe();
      missing = missing.filter((p) => !onWay(ways, p));
    }
    const c = queue[i]!;
    const here = ways.get(key(c.x, c.y, c.z))!;
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      // An animal at (a, b, d) steps to c: it drops b - c.y, or climbs one
      for (let dy = -1; dy <= MOST_FALL; dy++) {
        const a = c.x + dx;
        const b = c.y + dy;
        const d = c.z + dz;
        const k = key(a, b, d);
        if (ways.has(k) || Math.abs(a - start.x) > range || Math.abs(d - start.z) > range || !stands(a, b, d)) continue;
        // (room over the edge to drop, or over its head to climb)
        let clear = true;
        for (let h = c.y; dy > 0 && h <= b + 1; h++) if (!open(c.x, h, c.z)) clear = false;
        if (dy < 0 && !open(a, b + 2, d)) clear = false;
        if (!clear) continue;
        ways.set(k, { at: new Vec3(a, b, d), next: key(c.x, c.y, c.z), left: here.left + 1 });
        queue.push(new Vec3(a, b, d));
      }
    }
  }
  return ways;
}

/** The cell of the map at or right by `p`, or null: it can't walk there from where it is. */
export function onWay(ways: HerdWays, p: Vec3): { at: Vec3; next: string | null; left: number } | null {
  const f = p.floored();
  for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
    for (const dy of [0, 1, -1]) {
      const found = ways.get(key(f.x + dx, f.y + dy, f.z + dz));
      if (found) return found;
    }
  }
  return null;
}

/** The cell `steps` on along the way from `p` (the end of it if it's nearer), or null off the map. */
export function ahead(ways: HerdWays, p: Vec3, steps: number): Vec3 | null {
  let cell = onWay(ways, p);
  for (let i = 0; cell && cell.next !== null && i < steps; i++) cell = ways.get(cell.next)!;
  return cell ? cell.at : null;
}
