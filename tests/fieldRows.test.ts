// Path: tests/fieldRows.test.ts
// A field's rows: its own crop and another between, so none grows at half speed.

import { expect, test } from "bun:test";
import { seedFor, sowOrder } from "../src/skills/farm";

const middle = { x: 0, y: 64, z: 0 };
const crop = (seeds: string[]) => (cell: { x: number; y: number; z: number }) => seedFor("wheat_seeds", cell, middle, (s) => seeds.includes(s));
// The halving: the same crop on a diagonal, or on both a north/south and an east/west side
const halved = (at: Map<string, string>, x: number, z: number): boolean => {
  const me = at.get(`${x},${z}`);
  const same = (dx: number, dz: number): boolean => at.get(`${x + dx},${z + dz}`) === me;
  return same(1, 1) || same(1, -1) || same(-1, 1) || same(-1, -1) || ((same(0, 1) || same(0, -1)) && (same(1, 0) || same(-1, 0)));
};

test("with carrots too, wheat and carrots take turns by rows, and no crop grows at half speed", () => {
  const pick = crop(["wheat_seeds", "carrot"]);
  const at = new Map(sowOrder(middle, 4).map((c) => [`${c.x},${c.z}`, pick(c)!]));
  expect(at.get("0,1")).toBe("carrot");
  expect(at.get("3,2")).toBe("wheat_seeds");
  expect(at.get("-4,-3")).toBe("carrot");
  expect([...at.keys()].filter((k) => halved(at, ...(k.split(",").map(Number) as [number, number])))).toEqual([]);
});

test("with wheat alone it's all wheat; with no wheat the other crop everywhere; with nothing, nothing", () => {
  expect(crop(["wheat_seeds"])({ x: 1, y: 64, z: 1 })).toBe("wheat_seeds");
  expect(crop(["potato"])({ x: 1, y: 64, z: 0 })).toBe("potato");
  expect(crop([])({ x: 1, y: 64, z: 0 })).toBeNull();
});
