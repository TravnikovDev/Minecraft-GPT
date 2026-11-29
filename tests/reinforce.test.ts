// Path: tests/reinforce.test.ts
// A stone shelter (owner): the weak blocks of its shell are the ones stone replaces.
import { expect, test } from "bun:test";
import { useFakeBot } from "./fakeBody";
const ROOT = `${import.meta.dir}/..`;
useFakeBot({});
const { nextCells, weakCells } = await import(`${ROOT}/src/skills/reinforce.ts`);

test("dirt, sand and planks are weak; stone, cobblestone and open cells aren't", () => {
  const cells = [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 2, y: 0, z: 0 }, { x: 3, y: 0, z: 0 }, { x: 4, y: 0, z: 0 }, { x: 5, y: 0, z: 0 }];
  const world: Record<number, { name: string; solid: boolean; resistance: number } | null> = {
    0: { name: "dirt", solid: true, resistance: 0.5 },
    1: { name: "stone", solid: true, resistance: 6 },
    2: { name: "sand", solid: true, resistance: 0.5 },
    3: { name: "air", solid: false, resistance: 0 },
    4: { name: "oak_planks", solid: true, resistance: 3 },
    5: { name: "cobblestone", solid: true, resistance: 6 },
  };
  const weak = weakCells(cells, (p: { x: number }) => world[p.x] ?? null).map((p: { x: number }) => p.x);
  expect(weak).toEqual([0, 2, 4]);
});

test("a few cells at a time; one that couldn't be changed is left a while, so the others get their turn", () => {
  const cells = [1, 2, 3, 4].map((x) => ({ x, y: 0, z: 0 }));
  const failed: Record<string, number> = { "1,0,0": 1_000_000, "2,0,0": 1_000_000 };
  const next = (now: number): number[] => nextCells(cells, 2, (id: string) => failed[id], now).map((p: { x: number }) => p.x);
  expect(next(1_000_001)).toEqual([3, 4]);
  expect(next(1_000_000 + 31 * 60_000)).toEqual([1, 2]);
});
