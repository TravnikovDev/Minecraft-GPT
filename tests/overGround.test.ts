// Work up on the ground: its walks go round what's in the way, never through
// the ground.
import { EventEmitter } from "node:events";
import { expect, test } from "bun:test";
import { Vec3 } from "vec3";
import { useFakeBot } from "./fakeBody";

const ROOT = `${import.meta.dir}/..`;
const registry = require(`${ROOT}/node_modules/prismarine-registry`)("1.20.4");
const { mayBreakOverGround, overGround } = await import(`${ROOT}/src/core/overGround.ts`);
const { walksMayDig } = await import(`${ROOT}/src/core/movements.ts`);
const { harvestCrops } = await import(`${ROOT}/src/actions/farming.ts`);

const NAMES = ["grass_block", "dirt", "stone", "oak_leaves", "short_grass"];
const may = (): boolean[] => NAMES.map((_, x) => walksMayDig(new Vec3(x, 64, 0)));
const asked: boolean[][] = [];
const fake: any = Object.assign(new EventEmitter(), {
  registry, version: "1.20.4", game: { dimension: "overworld" },
  entity: { position: new Vec3(0.5, 65, 5.5), metadata: [] }, entities: {}, players: {},
  inventory: { items: () => [], slots: [], emptySlotCount: () => 20 },
  blockAt: (p: any) => ({ name: NAMES[p.x] ?? "air", boundingBox: "block", position: p, getProperties: () => ({}) }),
  findBlocks: () => (asked.push(may()), []),
  findBlock: () => null,
});

test("over the ground, a walk breaks leaves, plants and its own scaffolding, never the ground", async () => {
  useFakeBot(fake);
  expect(NAMES.map((name) => mayBreakOverGround(name, false))).toEqual([false, false, false, true, true]);
  expect(mayBreakOverGround("dirt", true)).toBe(true);
  expect(may()).toEqual([true, true, true, true, true]);
  await overGround(async () => expect(may()).toEqual([false, false, false, true, true]));
  expect(may()).toEqual([true, true, true, true, true]); // as ever afterwards
  // (after a failure too)
  await overGround(async () => Promise.reject(new Error("no way"))).catch(() => {});
  expect(may()).toEqual([true, true, true, true, true]);
});

test("the harvest walks over the ground", async () => {
  useFakeBot(fake);
  asked.length = 0;
  expect(await harvestCrops({ maxDistance: 6 })).toBe(0);
  expect(asked.length).toBeGreaterThan(0);
  for (const one of asked) expect(one).toEqual([false, false, false, true, true]);
});
