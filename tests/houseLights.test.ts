// The ground all round a house is lit once it stands.
import { expect, test } from "bun:test";
import { Vec3 } from "vec3";
import { useFakeBot } from "./fakeBody";

const ROOT = `${import.meta.dir}/..`;
const registry = require(`${ROOT}/node_modules/prismarine-registry`)("1.20.4");
const world = new Map<string, string>();
const k = (p: any): string => `${p.x},${p.y},${p.z}`;
const HOUSE = { x: 0, y: 64, z: 0, width: 15, depth: 15, height: 12 };
const fake: any = {
  registry, version: "1.20.4", game: { dimension: "overworld" }, on: () => {}, once: () => {},
  entity: { position: new Vec3(-3, 65, -3) }, entities: {}, inventory: { items: () => [], slots: [] },
  blockAt: (p: any) => {
    const name = world.get(k(p)) ?? (p.y <= 64 ? "grass_block" : "air");
    return { name, boundingBox: /air|torch/.test(name) ? "empty" : "block", position: p, getProperties: () => ({}) };
  },
  findBlocks: () => [...world].filter(([, n]) => /torch$/.test(n)).map(([at]) => new Vec3(...(at.split(",").map(Number) as [number, number, number]))),
};
useFakeBot(fake);
const { APART, darkRound, OUT, ringRound } = await import(`${ROOT}/src/building/lights.ts`);

test("torches all round it: every side and corner, none too far apart, and no dark ground by it", () => {
  const ring = ringRound(HOUSE);
  expect(new Set(ring.map((p: any) => `${p.x},${p.z}`)).size).toBe(ring.length);
  for (const [i, p] of ring.entries()) {
    const next = ring[(i + 1) % ring.length];
    expect(Math.abs(p.x - next.x) + Math.abs(p.z - next.z)).toBeLessThanOrEqual(APART + 1);
    expect(p.x === -OUT || p.x === 14 + OUT || p.z === -OUT || p.z === 14 + OUT).toBe(true);
  }
  for (const [x, z] of [[-OUT, -OUT], [14 + OUT, -OUT], [14 + OUT, 14 + OUT], [-OUT, 14 + OUT]]) expect(ring).toContainEqual({ x, z });
  // Mobs need no light at all: none of that from its walls to 8 blocks past the torches
  for (let x = -OUT - 8; x <= 14 + OUT + 8; x++)
    for (let z = -OUT - 8; z <= 14 + OUT + 8; z++) {
      if (x >= 0 && x < 15 && z >= 0 && z < 15) continue;
      if ((x < -OUT || x > 14 + OUT) && (z < -OUT || z > 14 + OUT)) continue; // (past a corner it's less)
      expect(Math.min(...ring.map((p: any) => Math.abs(p.x - x) + Math.abs(p.z - z)))).toBeLessThan(14);
    }
});

test("only where there's none yet, on the ground in the open; one inside the house lights nothing outside", () => {
  world.clear();
  const all = darkRound(HOUSE);
  expect(all.length).toBe(ringRound(HOUSE).length);
  expect(all.every((p: any) => p.y === 65)).toBe(true);
  world.set("0,66,0", "wall_torch"); // (inside)
  expect(darkRound(HOUSE).length).toBe(all.length);
  for (const p of all.slice(1)) world.set(k(p), "torch");
  expect(darkRound(HOUSE)).toEqual([all[0]]);
  // Nor does one in a cave under there
  world.clear();
  for (const y of [61, 62]) world.set(`${-OUT},${y},${-OUT}`, "air");
  world.set(`${-OUT},61,${-OUT}`, "wall_torch");
  expect(darkRound(HOUSE).length).toBe(all.length);
  // A cave under there isn't the ground
  world.clear();
  for (const y of [60, 61]) world.set(`${-OUT},${y},${-OUT}`, "air");
  expect(darkRound(HOUSE)[0]).toEqual({ x: -OUT, y: 65, z: -OUT });
});
