// Holes filled in again: from the far end back to the way in, always standing
// where it can still get out.
import { expect, test } from "bun:test";
import { useFakeBot } from "./fakeBody";

const ROOT = `${import.meta.dir}/..`;
const registry = require(`${ROOT}/node_modules/prismarine-registry`)("1.20.4");
useFakeBot({ registry, version: "1.20.4", on: () => {}, once: () => {} });
const { spotsFor } = await import(`${ROOT}/src/building/holes.ts`);

type P3 = { x: number; y: number; z: number };
const key = (p: P3): string => `${p.x},${p.y},${p.z}`;
const TOP = 63; // the ground's top block

/** A step in, stairs down 4 high (2 and 3 at the top), then a 2-high tunnel: in the order it's dug. */
function stairsAndTunnel(): P3[] {
  const cells: P3[] = [{ x: 0, y: TOP, z: 1 }, { x: 0, y: TOP, z: 0 }, { x: 0, y: TOP - 1, z: 0 }];
  for (let step = 1; step <= 12; step++) {
    const feet = TOP - 1 - step;
    for (let y = Math.min(TOP, feet + 3); y >= feet; y--) cells.push({ x: -step, y, z: 0 });
  }
  for (let x = -13; x >= -30; x--) for (const y of [TOP - 13, TOP - 12]) cells.push({ x, y, z: 0 });
  return cells;
}

/** Fills all of it as it would, checking where it stands each time; how many it filled. */
function fillAll(cells: P3[], fills: (p: P3) => boolean, cave: P3[] = []): number {
  const open = new Set([...cells, ...cave].map(key));
  const taken = new Set(cells.map(key));
  const isOpen = (p: P3): boolean => p.y > TOP || open.has(key(p));
  const free = (p: P3): boolean => isOpen(p) && isOpen({ ...p, y: p.y + 1 }) && !isOpen({ ...p, y: p.y - 1 });
  const sky = (p: P3): boolean => Array.from({ length: 80 }, (_, n) => p.y + 1 + n).every((y) => isOpen({ ...p, y }));
  // Out on foot, a block up or 3 down at a time
  const getsOut = (from: P3): boolean => {
    const seen = new Set([key(from)]);
    const edge = [from];
    while (edge.length > 0) {
      const p = edge.pop()!;
      if (p.y > TOP) return true;
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const)
        for (const dy of [1, 0, -1, -2, -3]) {
          const q = { x: p.x + dx, y: p.y + dy, z: p.z + dz };
          if (seen.has(key(q)) || !free(q) || (dy === 1 && !isOpen({ ...p, y: p.y + 2 }))) continue;
          if (dy < 0 && !isOpen({ ...q, y: p.y + 1 })) continue;
          seen.add(key(q));
          edge.push(q);
        }
    }
    return false;
  };
  let filled = 0;
  for (let i = cells.length - 1; i >= 0; i--) {
    if (!fills(cells[i]!)) continue;
    const spots: P3[] = spotsFor(cells, i, taken, free, sky);
    expect(spots.length, `nowhere to stand for ${key(cells[i]!)}`).toBeGreaterThan(0);
    open.delete(key(cells[i]!));
    for (const spot of spots.slice(0, 4)) expect(getsOut(spot), `shut in at ${key(spot)}, filling ${key(cells[i]!)}`).toBe(true);
    filled++;
  }
  return filled;
}

test("stairs and a tunnel are filled to the last block, and it can get out after each one", () => {
  const cells = stairsAndTunnel();
  expect(fillAll(cells, () => true)).toBe(cells.length);
});

test("it never stands on the far side of what it fills: not in a cave, nor outside the far end", () => {
  const cells = stairsAndTunnel();
  const i = cells.findIndex((c) => c.x === -6);
  const taken = new Set(cells.map(key));
  // (all of it open and under the sky, the far side too)
  const spots: P3[] = spotsFor(cells, i, taken, () => true, () => true);
  expect(spots.length).toBeGreaterThan(0);
  const before = new Set(cells.slice(0, i).map(key));
  for (const s of spots) expect(before.has(key(s))).toBe(true);
});

test("outside, only under the open sky: never inside the house it starts by", () => {
  const cells = stairsAndTunnel();
  const taken = new Set(cells.map(key));
  const all: P3[] = spotsFor(cells, 0, taken, (p: P3) => p.y === TOP + 1, () => true);
  expect(all.some((p) => p.x > 0) && all.some((p) => p.x < 0)).toBe(true);
  const roofed: P3[] = spotsFor(cells, 0, taken, (p: P3) => p.y === TOP + 1, (p: P3) => p.x < 0);
  expect(roofed.length).toBeGreaterThan(0);
  expect(roofed.every((p) => p.x < 0)).toBe(true);
});
