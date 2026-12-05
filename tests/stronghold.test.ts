// Finding the stronghold as players do: walk the way an eye flew, throw
// again, and once an eye points back, it's between the last two throws.
import { expect, test } from "bun:test";
const ROOT = `${import.meta.dir}/..`;
const { nextThrowSpot, LEG } = await import(`${ROOT}/src/skills/endgame/stronghold.ts`);

test("after one throw it walks a leg the way the eye flew", () => {
  const spot = nextThrowSpot([{ x: 100, z: 100, dx: 0.6, dz: 0.8, down: false }]);
  expect(Math.round(spot!.x)).toBe(100 + Math.round(0.6 * LEG));
  expect(Math.round(spot!.z)).toBe(100 + Math.round(0.8 * LEG));
});

test("an eye that points back puts it between the last two throws", () => {
  const spot = nextThrowSpot([
    { x: 0, z: 0, dx: 1, dz: 0, down: false },
    { x: 250, z: 0, dx: -1, dz: 0, down: false },
  ]);
  expect(spot).toEqual({ x: 125, z: 0 });
});

test("two throws that cross put it where they cross", () => {
  const spot = nextThrowSpot([
    { x: 0, z: 0, dx: 1, dz: 1, down: false },
    { x: 200, z: 0, dx: -1, dz: 1, down: false },
  ]);
  expect(Math.round(spot!.x)).toBe(100);
  expect(Math.round(spot!.z)).toBe(100);
});

test("with no throws yet it throws where it stands", () => {
  expect(nextThrowSpot([])).toBeNull();
});
