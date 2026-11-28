// A walk that goes back and forth over the same ground ends; one that gets anywhere new goes on.
import { expect, test } from "bun:test";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const cell = (x: number): { x: number; y: number; z: number } => ({ x, y: 40, z: 0 });

test("back and forth in one tunnel is told once nothing new has been walked for a while", async () => {
  const { pacingWatch, WALK_PACING_MS } = await import(`${ROOT}/src/core/primitives.ts`);
  const pacing = pacingWatch(0);
  // 20 blocks out, a block a second, then back and out again
  let told = -1;
  for (let s = 1; s <= 200 && told < 0; s++) {
    const lap = s % 40;
    if (pacing(cell(lap <= 20 ? lap : 40 - lap), false, s * 1000)) told = s;
  }
  // Nothing new since the end of the tunnel, second 20 (the start cell comes up once more, at 40)
  expect(told).toBeGreaterThan(20 + WALK_PACING_MS / 1000);
  expect(told).toBeLessThanOrEqual(42 + WALK_PACING_MS / 1000);
});

test("a long walk, and digging or building or a reflex in one spot, are never taken for it", async () => {
  const { pacingWatch } = await import(`${ROOT}/src/core/primitives.ts`);
  const far = pacingWatch(0);
  for (let s = 1; s <= 600; s++) expect(far(cell(s), false, s * 1000)).toBe(false);
  const busy = pacingWatch(0);
  for (let s = 1; s <= 600; s++) expect(busy(cell(0), true, s * 1000)).toBe(false);
});
