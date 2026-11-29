// With two stacks of bread, its chests counted, it leaves its wheat standing;
// other crops, and hunger, still count.
import { EventEmitter } from "node:events";
import { afterAll, expect, test } from "bun:test";
import { Vec3 } from "vec3";
import { useFakeBot } from "./fakeBody";

const ROOT = `${import.meta.dir}/..`;
const registry = require(`${ROOT}/node_modules/prismarine-registry`)("1.20.4");
let bag: Array<{ name: string; count: number }> = [];
// Two ripe wheat and a ripe carrot in its field
const crops = new Map([["1,65,0", "wheat"], ["2,65,0", "wheat"], ["3,65,0", "carrots"]]);
const fake: any = Object.assign(new EventEmitter(), {
  registry, version: "1.20.4", health: 20, food: 20, game: { dimension: "overworld" },
  entity: { position: new Vec3(0.5, 65, 0.5), metadata: [] }, entities: {}, players: {},
  inventory: { items: () => bag, slots: [], emptySlotCount: () => 20 },
  blockAt: (p: any) => {
    const name = crops.get(`${p.x},${p.y},${p.z}`) ?? "air";
    return { name, position: p, boundingBox: "empty", getProperties: () => ({ age: 7 }) };
  },
  findBlocks: () => [...crops.keys()].map((k) => new Vec3(...(k.split(",").map(Number) as [number, number, number]))),
  findBlock: () => null,
});
useFakeBot(fake);
const P = await import(`${ROOT}/src/managers/persistenceManager.ts`);
await P.loadDb();
const F = await import(`${ROOT}/src/skills/farm.ts`);
const { findRipeCrops } = await import(`${ROOT}/src/actions/farming.ts`);

const stored = (bread: number, own = true): Promise<void> =>
  P.updateMemory({ chests: [{ x: 500, y: 64, z: 0, dimension: "overworld", own, seenAt: 1, contents: { bread, wheat: 900 } }] });
afterAll(() => P.updateMemory({ chests: [], places: [] }));

test("two stacks of bread are enough, on it and in all its chests, however far; the wheat it carries counts as bread", async () => {
  useFakeBot(fake);
  expect([F.BREAD_ENOUGH, F.breadShort(0), F.breadShort(127), F.breadShort(128), F.breadShort(300)]).toEqual([128, 128, 1, 0, 0]);
  bag = [{ name: "bread", count: 28 }];
  await stored(99);
  expect(F.enoughWheat()).toBe(false); // 127 (wheat in its chests is no bread)
  await stored(100);
  expect(F.enoughWheat()).toBe(true);
  // Someone else's chest doesn't count
  await stored(100, false);
  expect(F.enoughWheat()).toBe(false);
  // On its way there: 98 loaves and the wheat for 30 more
  bag = [{ name: "bread", count: 98 }, { name: "wheat", count: 89 }];
  await stored(0);
  expect(F.enoughWheat()).toBe(false);
  bag = [{ name: "bread", count: 98 }, { name: "wheat", count: 90 }];
  expect(F.enoughWheat()).toBe(true);
});

test("with enough its wheat isn't ripe for the harvest, its other crops are; hungry, all of it is", async () => {
  useFakeBot(fake);
  await P.updateMemory({ places: [] });
  await P.addPlace({ kind: "farm", name: "my farm", x: 0, y: 64, z: 0, details: { half: 4, reserve: 4 } });
  bag = [];
  await stored(127);
  expect([F.farmRipe(), findRipeCrops(6).length]).toEqual([3, 3]);
  await stored(128);
  expect([F.farmRipe(), F.farmRipe(true)]).toEqual([1, 3]);
  // Eaten below two stacks again: on with the wheat
  await stored(120);
  expect(F.farmRipe()).toBe(3);
});
