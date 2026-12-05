// The enchanting nook: 15 bookshelves on the edge of a 5 by 5 square round
// the table, a block of air between, open at one side to walk in.
import { expect, test } from "bun:test";
const ROOT = `${import.meta.dir}/..`;
const { nookCells, SHELVES } = await import(`${ROOT}/src/skills/enchanting.ts`);

test("the nook has 15 shelves at the table's level, two from it, with its way in left open", () => {
  const t = { x: 10, y: 64, z: 20 };
  const { shelves, inside, floor, door } = nookCells(t);
  expect(shelves.length).toBe(SHELVES);
  for (const s of shelves) {
    expect(s.y).toBe(t.y);
    expect(Math.max(Math.abs(s.x - t.x), Math.abs(s.z - t.z))).toBe(2);
  }
  expect(shelves.some((s: { x: number; z: number }) => s.x === door.x && s.z === door.z)).toBe(false);
  // The air between: the 8 cells round the table, at its level and one over
  expect(inside.length).toBe(16);
  expect(floor.length).toBe(25);
  expect(floor.every((f: { y: number }) => f.y === t.y - 1)).toBe(true);
});
