// Path: src/skills/herdWays.ts
// The ground an animal can walk to a spot from, on its own legs: a block up,
// three down, no jumps over gaps, no doors. The bot's own walks jump gaps and
// climb where no cow follows, so on rough ground animals are led along these.

import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { breathe } from "../core/chunks";
import { knownBlock } from "../core/primitives";
import { isWater, MOST_WATER } from "../core/water";

// How far down an animal drops of its own accord
const MOST_FALL = 3;
// Cells looked at before everything else gets a turn
const AT_ONCE = 2_000;
// Cells looked at, at most, for a way to join
const MOST_LOOKED = 30_000;

const key = (x: number, y: number, z: number): string => `${x},${y},${z}`;

/** Room to walk (0), ground (1), in the way (2) or water (3). */
type Kind = 0 | 1 | 2 | 3;
function lookup(): (x: number, y: number, z: number) => Kind {
  const seen = new Map<string, Kind>();
  // The water is still shallow under a boat, but neither the animal nor
  // the bot can walk through its hull. It can span several cells.
  for (const e of Object.values(bot.entities)) {
    if (!e.isValid || !/(^|_)(boat|raft)$/.test(e.name ?? "")) continue;
    const p = e.position;
    const r = e.width / 2;
    for (let x = Math.floor(p.x - r); x < p.x + r; x++) {
      for (let z = Math.floor(p.z - r); z < p.z + r; z++) {
        for (let y = Math.floor(p.y); y < p.y + e.height; y++) seen.set(key(x, y, z), 2);
      }
    }
  }
  return (x, y, z) => {
    const k = key(x, y, z);
    let v = seen.get(k);
    if (v === undefined) {
      const b = knownBlock(new Vec3(x, y, z));
      if (!b || b.name === "lava" || /_door$|_gate$/.test(b.name)) v = 2;
      else if (isWater(b.name)) v = 3;
      else v = b.boundingBox !== "block" ? 0 : /_fence$|_wall$/.test(b.name) ? 2 : 1;
      seen.set(k, v);
    }
    return v;
  };
}

const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;

// On a step down, either of them can carry on past the landing before
// turning. Leave room to run on one block without going over a cliff.
function roomPastDrop(kind: ReturnType<typeof lookup>, x: number, y: number, z: number): boolean {
  for (let down = 0; down <= MOST_FALL + 1; down++) {
    if (kind(x, y - down, z) === 1) return true;
  }
  return false;
}

/** For each cell an animal can walk from: the next cell on its way, and how many steps are left. */
export type HerdWays = Map<string, { at: Vec3; next: string | null; left: number; water: number; edge: boolean; edges: number }>;

/**
 * Looks outward from `to`, nearest first, for the cells an animal can walk
 * there from, no further than `range` across. Stops once all of `wanted` are
 * on the map (animals' positions).
 */
export async function herdWays(to: Vec3, range: number, wanted: Vec3[], blocked: ReadonlySet<string>): Promise<HerdWays> {
  const kind = lookup();
  const open = (x: number, y: number, z: number): boolean => kind(x, y, z) === 0;
  // They can wade, but a swimmer floats above a step on the lake bed.
  const stands = (x: number, y: number, z: number): boolean => {
    const feet = kind(x, y, z);
    return (feet === 0 || feet === 3) && open(x, y + 1, z) && kind(x, y - 1, z) === 1;
  };
  // A stride sideways here leaves the animal too low to climb back.
  const byDrop = (x: number, y: number, z: number): boolean => SIDES.some(([dx, dz]) =>
    kind(x + dx, y - 1, z + dz) !== 1 && kind(x + dx, y - 2, z + dz) !== 1);
  const start = to.floored();
  const first = { at: start, next: null, left: 0, water: kind(start.x, start.y, start.z) === 3 ? 1 : 0, edge: byDrop(start.x, start.y, start.z), edges: 0 };
  const ways: HerdWays = new Map([[key(start.x, start.y, start.z), first]]);
  const queue: Vec3[] = [start];
  let missing = [...wanted];
  for (let i = 0; i < queue.length && missing.length > 0; i++) {
    if (i % AT_ONCE === AT_ONCE - 1) {
      await breathe();
      missing = missing.filter((p) => !onWay(ways, p));
    }
    const c = queue[i]!;
    const here = ways.get(key(c.x, c.y, c.z))!;
    const edges = here.edges + Number(here.edge);
    for (const [dx, dz] of SIDES) {
      // An animal at (a, b, d) steps to c: it drops b - c.y, or climbs one
      for (let dy = -1; dy <= MOST_FALL; dy++) {
        const a = c.x + dx;
        const b = c.y + dy;
        const d = c.z + dz;
        const k = key(a, b, d);
        // All ways of the same length reach the queue before this cell
        // gets its turn. Keep the one with fewer steps beside a drop.
        const prior = ways.get(k);
        if (prior && (prior.left !== here.left + 1 || prior.edges <= edges)) continue;
        if (Math.abs(a - start.x) > range || Math.abs(d - start.z) > range || blocked.has(k) || !stands(a, b, d)) continue;
        // Count the unbroken stretch of water from here towards the gate.
        const water = kind(a, b, d) === 3 ? here.water + 1 : 0;
        if (water > MOST_WATER || (prior && water > prior.water)) continue;
        if (dy > 0 && !roomPastDrop(kind, c.x - dx, c.y, c.z - dz)) continue;
        // The landing cell itself is already clear, or shallow water.
        let clear = true;
        for (let h = c.y + 1; dy > 0 && h <= b + 1; h++) if (!open(c.x, h, c.z)) clear = false;
        if (dy < 0 && !open(a, b + 2, d)) clear = false;
        if (!clear) continue;
        const at = prior?.at ?? new Vec3(a, b, d);
        const edge = prior?.edge ?? byDrop(a, b, d);
        ways.set(k, { at, next: key(c.x, c.y, c.z), left: here.left + 1, water, edge, edges });
        if (!prior) queue.push(at);
      }
    }
  }
  return ways;
}

/**
 * The fewest blocks to put down (`most` at most) for an animal at `from` to
 * walk onto the map: a step in a drop too deep for it, or a gap filled. Null
 * with no such way, or when it needs none. `keep`: cells nothing goes in.
 */
export async function joinUp(ways: HerdWays, from: Vec3, most: number, keep: (p: Vec3) => boolean): Promise<Vec3[] | null> {
  const kind = lookup();
  // Join by dry steps so a new way cannot extend a crossing past its limit.
  const open = (x: number, y: number, z: number): boolean => kind(x, y, z) === 0;
  type Spot = { at: Vec3; put: Vec3[] };
  // Those with fewer blocks put are all looked at first
  const queues: Spot[][] = Array.from({ length: most + 1 }, () => []);
  queues[0]!.push({ at: from.floored(), put: [] });
  const seen = new Set<string>();
  let looked = 0;
  for (const queue of queues) {
    for (let i = 0; i < queue.length && looked < MOST_LOOKED; i++) {
      if (++looked % AT_ONCE === 0) await breathe();
      const { at: c, put } = queue[i]!;
      if (ways.has(key(c.x, c.y, c.z))) return put.length > 0 ? put : null;
      for (const [dx, dz] of SIDES) {
        for (let dy = -MOST_FALL; dy <= 1; dy++) {
          const a = c.x + dx;
          const b = c.y + dy;
          const d = c.z + dz;
          if (!open(a, b, d) || !open(a, b + 1, d) || (dy > 0 && !open(c.x, c.y + 2, c.z))) continue;
          if (dy < 0 && !roomPastDrop(kind, a + dx, b, d + dz)) continue;
          let clear = true;
          for (let h = b; dy < 0 && h <= c.y + 1; h++) if (!open(a, h, d)) clear = false;
          if (!clear) continue;
          const laid = (x: number, y: number, z: number): boolean => put.some((v) => v.x === x && v.y === y && v.z === z);
          let next = put;
          if (kind(a, b - 1, d) !== 1 && !laid(a, b - 1, d)) {
            // (a block put there, on ground or against it)
            const under = new Vec3(a, b - 1, d);
            const holds = [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]].some(([x, y, z]) => kind(a + x!, b - 1 + y!, d + z!) === 1 || laid(a + x!, b - 1 + y!, d + z!));
            if (put.length >= most || !open(a, b - 1, d) || !holds || keep(under)) continue;
            next = [...put, under];
          }
          const k = `${a},${b},${d},${next.length}`;
          if (seen.has(k)) continue;
          seen.add(k);
          queues[next.length]!.push({ at: new Vec3(a, b, d), put: next });
        }
      }
    }
  }
  return null;
}

/**
 * The cell of the map `p` stands in, or null. On a block a little lower than a
 * full one (a dirt path, farmland) its feet are inside that block's place: the
 * cell is the one above.
 */
export const cellOn = (ways: HerdWays, p: Vec3): { at: Vec3; next: string | null; left: number } | null => {
  const f = p.floored();
  return ways.get(key(f.x, f.y, f.z)) ?? (p.y - f.y >= 0.5 ? (ways.get(key(f.x, f.y + 1, f.z)) ?? null) : null);
};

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
