// Its mine stairs' floor: no pokehole goes through it, and a gap in it counts as a hole to fill.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { Vec3 } from "vec3";

const ROOT = join(import.meta.dir, "..");
const START = { x: 0, y: 91, z: 0 };
const AIR = { name: "air", boundingBox: "empty" };
const STONE = { name: "stone", boundingBox: "block" };
const LAYOUTS: { at: number; dir: string }[][] = [
  [],
  [{ at: 20, dir: "north" }],
  [{ at: 20, dir: "south" }],
  [{ at: 32, dir: "north" }, { at: 44, dir: "west" }],
];

test("on every floor the stairs' floor is kept and mended, straight stairs or turned, though a pokehole is planned through it", async () => {
  const { dirAt, floorCells, hubStep, hubTunnelCells, mineStairCells, shellHoles, stairFloorCells, stepAt } = await import(`${ROOT}/src/skills/mine.ts`);
  for (const turns of LAYOUTS) {
    const rec = { start: START, direction: "west", stairs: hubStep(4) + 1, level: 4, turns };
    const floors: Set<string> = stairFloorCells(START, "west", rec.stairs, turns);
    const tunnels: Set<string> = hubTunnelCells(START, "west", rec.stairs, rec.level, turns);
    const { keep, walk } = mineStairCells(START, "west", rec.stairs, rec.level, turns);
    const kept = new Set(keep.map((c: Vec3) => c.toString()));
    const walkSet = new Set<string>(walk.map((c: Vec3) => c.toString()));
    for (const f of floors) expect(tunnels.has(f)).toBe(false);
    for (let l = 0; l <= 4; l++) {
      const hub: Vec3 = stepAt(START, "west", hubStep(l), turns);
      const crossed = floorCells(hub, dirAt("west", hubStep(l), turns), l).filter((c: Vec3) => floors.has(c.toString()));
      // The back sleeve's first pokehole, its top block: it stays 2 high under it
      expect(crossed.map((c: Vec3) => c.y - hub.y)).toEqual([2]);
      const step = hubStep(l) - 3;
      const floor: Vec3 = stepAt(START, "west", step, turns).offset(0, -1, 0);
      expect(crossed[0]).toEqual(floor);
      expect(kept.has(floor.toString())).toBe(true);
      expect(shellHoles(rec, step, walkSet, tunnels, () => AIR)[0]).toEqual(floor);
    }
  }
});

test("the steps without a floor, the lowest first; what isn't loaded doesn't count", async () => {
  const { brokenSteps, mineStairCells, stepAt } = await import(`${ROOT}/src/skills/mine.ts`);
  const rec = { start: START, direction: "west", stairs: 30, level: 0, turns: [] };
  const open = new Set([5, 12, 25].map((i) => stepAt(START, "west", i).offset(0, -1, 0).toString()));
  // Its walking space dug out, all round it rock
  const walk = new Set(mineStairCells(START, "west", 30, 0).walk.map((c: Vec3) => c.toString()));
  const dug = (p: Vec3): typeof AIR => (walk.has(p.toString()) ? AIR : STONE);
  const at = (p: Vec3): typeof AIR => (open.has(p.toString()) ? AIR : dug(p));
  expect(brokenSteps(rec, 29, at)).toEqual([25, 12, 5]);
  // Only from where it is up
  expect(brokenSteps(rec, 20, at)).toEqual([12, 5]);
  expect(brokenSteps(rec, 29, dug)).toEqual([]);
  expect(brokenSteps(rec, 29, () => null)).toEqual([]);
});

test("a step with a block in its way, at its feet, head or the jump, is broken too; a torch there isn't", async () => {
  const { brokenSteps, mineStairCells, stepAt } = await import(`${ROOT}/src/skills/mine.ts`);
  const rec = { start: START, direction: "west", stairs: 30, level: 0, turns: [] };
  const walk = new Set(mineStairCells(START, "west", 30, 0).walk.map((c: Vec3) => c.toString()));
  const blocks = new Map<string, string>();
  const at = (p: Vec3): { name: string; boundingBox: string } => {
    const name = blocks.get(p.toString());
    if (name) return { name, boundingBox: name.includes("torch") ? "empty" : "block" };
    return walk.has(p.toString()) ? AIR : STONE;
  };
  expect(brokenSteps(rec, 29, at)).toEqual([]);
  for (const [step, dy] of [[10, 0], [11, 1], [12, 2]] as const) blocks.set(stepAt(START, "west", step).offset(0, dy, 0).toString(), "cobblestone");
  blocks.set(stepAt(START, "west", 15).offset(0, 2, 0).toString(), "wall_torch");
  expect(brokenSteps(rec, 29, at)).toEqual([12, 11, 10]);
});

test("a thing of a floor's is made only from what it carries: nothing is fetched", async () => {
  const { acquire } = await import(`${ROOT}/src/skills/acquire.ts`);
  let fetched = 0;
  let signs = 0;
  let canCraft = false;
  const world = {
    have: () => signs,
    plan: () => ({ missing: canCraft ? [] : [{ name: "acacia_planks", count: 6 }], needsTable: false }),
    craft: async () => {
      signs++;
      return true;
    },
    tableAccess: () => true,
    sources: [{ name: "taking from my chests", gets: () => true, run: async () => { fetched++; return { ok: true, value: undefined }; } }],
  };
  expect((await acquire("acacia_sign", 1, { ...world, sources: [] })).ok).toBe(false);
  canCraft = true;
  expect((await acquire("acacia_sign", 1, { ...world, sources: [] })).ok).toBe(true);
  expect(fetched).toBe(0);
});
