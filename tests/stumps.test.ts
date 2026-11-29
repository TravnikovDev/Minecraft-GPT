// Trees it cut are kept with the world until they're replanted, for their
// turn as a chore; not the ones in the clearing round its home.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { Vec3 } from "vec3";
import { useFakeBot } from "./fakeBody";

const ROOT = `${import.meta.dir}/..`;
const registry = require(`${ROOT}/node_modules/prismarine-registry`)("1.20.4");
const key = (p: any): string => `${p.x},${p.y},${p.z}`;
let grown = new Set<string>();
let bag: Array<{ name: string; count: number }> = [];
const planted: string[] = [];
const fake: any = {
  registry, version: "1.20.4", health: 20, food: 20,
  game: { dimension: "overworld" }, time: { timeOfDay: 1000, day: 1 },
  entity: { position: new Vec3(0.5, 64, 0.5) }, entities: {}, players: {},
  inventory: { items: () => bag, emptySlotCount: () => 20, slots: [] },
  blockAt: (p: any) => {
    const name = grown.has(key(p)) ? "oak_log" : p.y < 64 ? "grass_block" : "air";
    return { name, boundingBox: name === "air" ? "empty" : "block", position: p };
  },
  chat() {}, whisper() {}, on() {}, off() {}, once() {}, removeListener() {},
};
useFakeBot(fake);
const real: Record<string, any> = {};
const swap = async (path: string, over: object): Promise<void> => {
  real[path] = { ...(await import(`${ROOT}/src/${path}.ts`)) };
  mock.module(`${ROOT}/src/${path}.ts`, () => ({ ...real[path], ...over }));
};
const { fail, ok } = await import(`${ROOT}/src/core/result.ts`);
let away = new Set<string>();
const P = await import(`${ROOT}/src/managers/persistenceManager.ts`);
await P.loadDb();
const F = await import(`${ROOT}/src/actions/forestry.ts`);
await swap("core/primitives", { goTo: async () => ok() });
await swap("actions/goToKnown", { goToKnown: async (p: any) => (away.has(key(p)) ? fail("unreachable", "no way") : ok()), tripHeldBack: async () => null });
await swap("actions/pickup", { collectDrops: async () => 0 });
await swap("actions/blockPlacing", {
  placeBlock: async (name: string, x: number, y: number, z: number) => {
    const s = bag.find((i) => i.name === name);
    if (!s) return false;
    s.count--;
    bag = bag.filter((i) => i.count > 0);
    planted.push(`${name} ${x},${y},${z}`);
    return true;
  },
});

const DAYS = 24 * 3_600_000;
const tree = (x: number, over: object = {}): any => ({ stumps: [{ x, y: 64, z: 0 }], sapling: "oak_sapling", at: Date.now() - DAYS, dimension: "overworld", ...over });
const kept = (): number[] => (P.getMemory().stumps ?? []).map((s: any) => s.stumps[0].x);
const log = console.log;
beforeEach(async () => {
  useFakeBot(fake);
  grown = new Set();
  away = new Set();
  bag = [{ name: "oak_sapling", count: 5 }];
  planted.length = 0;
  await P.updateMemory({ places: [], stumps: undefined });
  await P.addPlace({ kind: "basement", name: "shelter", x: 0, y: 64, z: 0, details: { start: { x: 0, y: 64, z: 0 } } });
  console.log = () => {};
});
afterAll(async () => {
  console.log = log;
  for (const [path, was] of Object.entries(real)) mock.module(`${ROOT}/src/${path}.ts`, () => was);
  await P.updateMemory({ places: [], stumps: undefined });
});

test("a tree it cut is kept once, but not in the clearing round its home", async () => {
  F.rememberFelledTree([new Vec3(40, 64, 0)], "oak_log");
  F.rememberFelledTree([new Vec3(40, 64, 0)], "oak_log");
  F.rememberFelledTree([new Vec3(10, 64, 0)], "oak_log");
  await new Promise((r) => setTimeout(r, 50));
  expect(kept()).toEqual([40]);
  // It's going back to this one by itself for a while yet
  expect(F.treesWaiting()).toBe(0);
});

test("however long ago, the ones here wait for their turn", () => {
  const all = [tree(40, { at: 1 }), tree(50, { dimension: "the_nether" }), tree(60, { at: Date.now() })];
  expect(F.stumpsWaiting(all, "overworld", Date.now()).map((s: any) => s.stumps[0].x)).toEqual([40]);
});

test("replanted, or something stands there: forgotten; out of reach or no sapling: kept", async () => {
  await P.updateMemory({ stumps: [tree(40), tree(50), tree(60)] });
  grown.add("50,64,0");
  away.add("60,64,0");
  expect((await F.replantWaiting()).ok).toBe(true);
  expect(planted).toEqual(["oak_sapling 40,64,0"]);
  expect(kept()).toEqual([60]);
  away.clear();
  bag = [];
  const none = await F.replantWaiting();
  expect([none.ok, none.detail]).toEqual([false, "no saplings to replant my trees with"]);
  expect(kept()).toEqual([60]);
});
