// Ways into the mine from outside: its own stairs, however far off, are never one.
import { beforeEach, expect, test } from "bun:test";
import { Vec3 } from "vec3";
import { useFakeBot } from "./fakeBody";

const ROOT = `${import.meta.dir}/..`;
const air = new Set<string>();
useFakeBot({
  entity: { position: new Vec3(0, 64, 0) },
  game: { dimension: "overworld" },
  blockAt: (p: Vec3) => (air.has(p.toString()) ? { name: "air", boundingBox: "empty" } : { name: "stone", boundingBox: "block" }),
});
const { hubStep, mineSpace, mineStairCells, outsideOpenings, stepAt, waysInFromOutside } = await import(`${ROOT}/src/skills/mine.ts`);

const START = { x: 0, y: 91, z: 0 };
const arm = { dug: 0, blocked: false };
const rec = {
  start: START, direction: "west", stairs: hubStep(5) + 1, branches: 0, bottom: null, level: 5, arms: { forward: arm, right: arm, left: arm, back: arm }, deepest: false,
  turns: [], tried: {}, seals: [], exhausted: false, sidesDone: 0, roomsDone: 5, sideFrom: 0, cavePlugs: [], floorsDug: {}, repairs: [],
};
// Down at the 6th floor: the top of its stairs is further off than it looks
const here: Vec3 = stepAt(START, "west", hubStep(5)).offset(-10, 0, 0);
const isNear = (c: Vec3): boolean => c.distanceTo(here) <= 96 && air.has(c.toString());
const skyOver = (c: Vec3): void => {
  for (let dy = 1; dy <= 50; dy++) air.add(c.offset(0, dy, 0).toString());
};

beforeEach(() => {
  air.clear();
  for (const c of mineStairCells(START, "west", rec.stairs, rec.level).walk) air.add(c.toString());
});

test("where the part near it ends, its stairs go on up to their top: not a way in, and nothing to seal", () => {
  skyOver(stepAt(START, "west", 1));
  const open: Vec3[] = mineSpace(rec);
  const near = open.filter(isNear);
  expect(near.length).toBeGreaterThan(0);
  expect(open.some((c) => air.has(c.toString()) && !isNear(c))).toBe(true); // the top is out of range
  // Only the part near it taken for its own: its stairs themselves would be sealed
  const look = (p: Vec3) => ({ solid: !air.has(p.toString()), liquid: false, sky: air.has(p.toString()) && air.has(p.offset(0, 40, 0).toString()) });
  expect(outsideOpenings(near, look, () => false, 600).length).toBeGreaterThan(0);
  expect(waysInFromOutside(open, near, () => false)).toEqual([]);
});

test("a hole from near it to the sky is still a way in, beside its stairs, never in them", () => {
  const beside: Vec3 = stepAt(START, "west", 40).offset(0, 1, 1);
  air.add(beside.toString());
  skyOver(beside);
  const open: Vec3[] = mineSpace(rec);
  const own = new Set(open.map((c) => c.toString()));
  const ways: Vec3[] = waysInFromOutside(open, open.filter(isNear), () => false);
  expect(ways.some((c) => c.equals(beside))).toBe(true);
  for (const w of ways) expect(own.has(w.toString())).toBe(false);
});
