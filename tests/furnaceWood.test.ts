// The wood its home furnace burns: from what it carries and its chests right
// there, the kind it has enough of; never a trip for more.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { Vec3 } from "vec3";
import { useFakeBot } from "./fakeBody";

const ROOT = `${import.meta.dir}/..`;
const registry = require(`${ROOT}/node_modules/prismarine-registry`)("1.20.4");
type Stack = { name: string; count: number };
let bag: Stack[] = [];
let stored: Record<string, number> = {};
const did: string[] = [];
const fake: any = {
  entity: { position: new Vec3(0.5, 64, 0.5) },
  registry, version: "1.20.4", game: { dimension: "overworld" },
  inventory: { items: () => bag, emptySlotCount: () => 20, slots: [] },
  on() {}, off() {}, removeListener() {},
};
useFakeBot(fake);

const real: Record<string, any> = {};
const swap = async (path: string, over: object): Promise<void> => {
  real[path] = { ...(await import(`${ROOT}/src/${path}.ts`)) };
  mock.module(`${ROOT}/src/${path}.ts`, () => ({ ...real[path], ...over }));
};
const { itemMatcher } = await import(`${ROOT}/src/actions/inventory.ts`);
const { planksForFurnace } = await import(`${ROOT}/src/skills/workshop.ts`);
const { planksToBurn } = await import(`${ROOT}/src/actions/fuel.ts`);
const change = (name: string, n: number): void => {
  const s = bag.find((i) => i.name === name);
  if (s) s.count += n;
  else bag.push({ name, count: n });
  bag = bag.filter((i) => i.count > 0);
};
await swap("actions/storage", {
  storedNear: (name: string, range: number) => (range > 16 ? 999 : Object.entries(stored).filter(([n]) => itemMatcher(name)(n)).reduce((a, [, k]) => a + k, 0)),
  takeItems: async ([w]: any[], _own: boolean, _from: unknown, within: number) => {
    did.push(`take ${w.count} ${w.name} within ${within}`);
    let left = w.count;
    for (const n of Object.keys(stored).filter(itemMatcher(w.name))) {
      const k = Math.min(left, stored[n]!);
      stored[n]! -= k;
      left -= k;
      if (k > 0) change(n, k);
    }
  },
});
await swap("actions/crafting", {
  craftRecipe: async (name: string, n: number) => {
    did.push(`make ${n} ${name}`);
    change(name.replace("_planks", "_log"), -Math.ceil(n / 4));
    change(name, 4 * Math.ceil(n / 4));
    return true;
  },
});
await swap("skills/acquire", { acquire: async (name: string) => void did.push(`GOES OUT for ${name}`) });

beforeEach(() => {
  useFakeBot(fake);
  bag = [];
  stored = {};
  did.length = 0;
});
afterAll(() => {
  for (const [path, was] of Object.entries(real)) mock.module(`${ROOT}/src/${path}.ts`, () => was);
});
const has = (items: Record<string, number>): Stack[] => Object.entries(items).map(([name, count]) => ({ name, count }));
const left = (name: string): number => bag.find((i) => i.name === name)?.count ?? 0;

test("a few more oak planks, but a pile of acacia logs: it burns acacia, and keeps its 20 logs", async () => {
  bag = has({ oak_planks: 3, acacia_planks: 1, oak_log: 1, acacia_log: 33 });
  expect(await planksForFurnace(17, false)).toBe("acacia_planks");
  expect(did).toEqual(["make 16 acacia_planks"]);
  expect([left("acacia_planks"), left("acacia_log"), left("oak_planks")]).toEqual([17, 29, 3]);
});

test("which planks: the kind that covers it with the fewest logs, else the most it has; its 20 logs and the logs going in are left", () => {
  expect(planksToBurn(has({ oak_planks: 10, acacia_log: 40 }), 8)).toEqual({ name: "oak_planks", total: 10, make: 0 });
  expect(planksToBurn(has({ oak_planks: 10, acacia_log: 23 }), 40)).toEqual({ name: "acacia_planks", total: 12, make: 12 });
  expect(planksToBurn(has({ acacia_log: 20 }), 8)).toBeNull();
  expect(planksToBurn(has({ oak_log: 15, acacia_log: 7 }), 40)).toEqual({ name: "oak_planks", total: 8, make: 8 });
  expect(planksToBurn(has({ oak_log: 34 }), 8, { name: "oak_log", count: 12 })).toEqual({ name: "oak_planks", total: 8, make: 8 });
  expect(planksToBurn(has({ oak_log: 32 }), 8, { name: "oak_log", count: 12 })).toBeNull();
  expect(planksToBurn(has({ birch_planks: 2, coal: 64 }), 8)).toEqual({ name: "birch_planks", total: 2, make: 0 });
});

test("short of wood: its chests right here, then coal if it has any; it never goes out for it", async () => {
  bag = has({ oak_planks: 3, oak_log: 20 });
  expect(await planksForFurnace(17, true)).toBeNull(); // coal instead, no planks made
  expect(did).toEqual([]);
  expect(await planksForFurnace(17, false)).toBe("oak_planks"); // no coal: what there is
  expect(did).toEqual([]);
  // Some it could make, not enough: coal instead, and the logs are left
  bag = has({ oak_planks: 3, oak_log: 22 });
  expect(await planksForFurnace(17, true)).toBeNull();
  expect(did).toEqual([]);
  // Nothing at all
  bag = has({ raw_iron: 20 });
  expect(await planksForFurnace(17, false)).toBeNull();
  expect(did).toEqual([]);
});

test("its chests at home top it up, its stock of logs first", async () => {
  bag = has({ oak_planks: 3, oak_log: 18 });
  stored = { oak_planks: 2, oak_log: 30 };
  expect(await planksForFurnace(17, true)).toBe("oak_planks");
  expect(did).toEqual(["take 14 oak_planks within 16", "take 5 logs within 16", "make 12 oak_planks"]);
  expect([left("oak_planks"), left("oak_log")]).toEqual([17, 20]);
});
