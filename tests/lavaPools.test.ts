// Where it stands to take lava out in the open: never where a step goes into it.
import { expect, test } from "bun:test";
import { Vec3 } from "vec3";
import { useFakeBot } from "./fakeBody";
const ROOT = `${import.meta.dir}/..`;
useFakeBot({});
const { standByLava, clearOfLava } = await import(`${ROOT}/src/skills/endgame/lavaPools.ts`);

// Flat ground with a pool 3 across sunk in it: lava at y 63 for x 0..2, z 0..2
const nameAt = (p: { x: number; y: number; z: number }): string => {
  if (p.y > 63) return "air";
  return p.y === 63 && p.x >= 0 && p.x <= 2 && p.z >= 0 && p.z <= 2 ? "lava" : "stone";
};

test("it takes lava from two cells back, with no lava in any cell round its feet", () => {
  const spot = standByLava(nameAt, new Vec3(0, 63, 1));
  expect(spot).not.toBeNull();
  expect(clearOfLava(nameAt, spot.feet)).toBe(true);
  expect(spot.feet.y).toBe(64);
  expect(clearOfLava(nameAt, new Vec3(-1, 64, 1))).toBe(false);
});

test("in the middle of the pool there's nowhere safe to stand", () => {
  const big = (p: { x: number; y: number; z: number }): string => (p.y > 63 ? "air" : p.y === 63 && Math.abs(p.x) <= 6 && Math.abs(p.z) <= 6 ? "lava" : "stone");
  expect(standByLava(big, new Vec3(0, 63, 0))).toBeNull();
});
