// Its chests kept in order: too many and odds and ends thrown away outside,
// part stacks put together, nothing lost on the way and nothing without a
// limit thrown away.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { Vec3 } from "vec3";
import { useFakeBot } from "./fakeBody";

const ROOT = `${import.meta.dir}/..`;
const registry = require(`${ROOT}/node_modules/prismarine-registry`)("1.20.4");
type Slot = { name: string; count: number; type: number; stackSize: number };
const slot = (name: string, count: number): Slot => ({ name, count, type: registry.itemsByName[name].id, stackSize: registry.itemsByName[name].stackSize });
const key = (p: any): string => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
const HOME = { x: 0, y: 64, z: 0 };

let bag: Slot[] = [];
let chests: Record<string, Slot[]> = {};
let thrown: Array<[string, number]> = [];
let thrownAt: any[] = [];
let jammed = "";
// The ground is at 66; its shelter's room and its mine (down at 20) are open
const open = (p: any): boolean => p.y >= 67 || (Math.abs(p.x) <= 3 && Math.abs(p.z) <= 1 && p.y >= 64 && p.y <= 66) || (p.y >= 20 && p.y <= 22);
const fake: any = {
  entity: { position: new Vec3(0.5, 64, 0.5) },
  entities: {}, health: 20, food: 20, time: { timeOfDay: 1000, day: 1 },
  registry, version: "1.20.4",
  game: { dimension: "overworld", gameMode: "survival" },
  inventory: { items: () => bag, emptySlotCount: () => 36 - bag.length, slots: [] },
  findBlock: () => null, findBlocks: () => [],
  blockAt: (p: any) => {
    const name = chests[key(p)] ? "chest" : open(p) ? "air" : "stone";
    return { name, boundingBox: name === "air" ? "empty" : "block", position: new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)), getProperties: () => ({ type: "single" }) };
  },
  on() {}, off() {}, once() {}, removeListener() {}, chat() {}, whisper() {},
};
useFakeBot(fake);

const real: Record<string, any> = {};
const swap = async (path: string, over: object): Promise<void> => {
  real[path] = { ...(await import(`${ROOT}/src/${path}.ts`)) };
  mock.module(`${ROOT}/src/${path}.ts`, () => ({ ...real[path], ...over }));
};
const { fail, ok } = await import(`${ROOT}/src/core/result.ts`);
const storage = await import(`${ROOT}/src/actions/storage.ts`);
const care = await import(`${ROOT}/src/skills/chestCare.ts`);
const { throwAway, throwSurplus } = await import(`${ROOT}/src/actions/surplus.ts`);
const persistence = await import(`${ROOT}/src/managers/persistenceManager.ts`);
const { loadChests } = await import(`${ROOT}/src/core/session.ts`);

// As the game moves them: out of the first stack it finds, into part stacks first
const put = (into: Slot[], name: string, count: number, most: number): number => {
  let left = count;
  for (const s of into) {
    if (s.name !== name || left === 0) continue;
    const n = Math.min(left, s.stackSize - s.count);
    s.count += n;
    left -= n;
  }
  while (left > 0 && into.length < most) {
    const n = Math.min(left, slot(name, 1).stackSize);
    into.push(slot(name, n));
    left -= n;
  }
  return count - left;
};
const take = (from: Slot[], name: string, count: number): number => {
  let left = count;
  while (left > 0) {
    const i = from.findIndex((s) => s.name === name);
    if (i < 0) break;
    const n = Math.min(left, from[i]!.count);
    from[i]!.count -= n;
    left -= n;
    if (from[i]!.count === 0) from.splice(i, 1);
  }
  return count - left;
};
await swap("core/containers", {
  openStorage: async (b: any) => ok({ at: key(b.position), inventoryStart: 27, containerItems: () => chests[key(b.position)]!.map((s) => ({ ...s })), items: () => bag }),
  closeStorage: async () => undefined,
  withdrawFrom: async (w: any, item: any, n: number) => {
    const got = put(bag, item.name, take(chests[w.at]!, item.name, n), 36);
    return got > 0 ? ok(got) : fail("full", "my inventory is full");
  },
  depositInto: async (w: any, item: any, n: number) => {
    if (w.at === jammed) return fail("full", "the chest is full");
    const got = put(chests[w.at]!, item.name, n, 27);
    take(bag, item.name, got);
    return got > 0 ? ok(got) : fail("full", "the chest is full");
  },
});
const moveTo = (g: any): any => (void (fake.entity.position = new Vec3(g.x + 0.5, g.y, g.z + 0.5)), ok());
await swap("core/primitives", {
  goTo: async (g: any) => moveTo(g),
  lookAt: async () => ok(),
  tossStack: async (item: Slot, n: number) => {
    thrown.push([item.name, n]);
    thrownAt.push(fake.entity.position);
    take(bag, item.name, n);
    return ok(n);
  },
});
await swap("actions/goToKnown", { goToKnown: async () => ok(), tripHeldBack: async () => null });
await swap("actions/building", { enterShelter: async () => moveTo(HOME) });

const remember = async (over: Record<string, object> = {}): Promise<void> => {
  await persistence.updateMemory({
    chests: Object.entries(chests).map(([id, items]) => {
      const [x, y, z] = id.split(",").map(Number);
      return { x, y, z, dimension: "overworld", contents: Object.fromEntries(storage.tally(items)), seenAt: 1, own: true, ...over[id] };
    }),
  });
};
const floorChests = (): any[] => loadChests().filter((c: any) => c.y === 20);
const floorChest = floorChests;
const stacks = (name: string, n: number): Slot[] => Array.from({ length: n }, () => slot(name, 64));
const everything = (): Record<string, number> => {
  const all = storage.tally([...bag, ...Object.values(chests).flat(), ...thrown.map(([name, count]) => ({ name, count }))]);
  return Object.fromEntries([...all].sort());
};
const thrownAway = (): Record<string, number> => Object.fromEntries([...storage.tally(thrown.map(([name, count]) => ({ name, count })))].sort());

const log = console.log;
beforeEach(async () => {
  useFakeBot(fake);
  bag = [slot("bread", 5)];
  chests = {};
  thrown = [];
  thrownAt = [];
  jammed = "";
  care.resetCare();
  fake.entity.position = new Vec3(0.5, 64, 0.5);
  fake.time = { timeOfDay: 1000, day: 1 };
  await persistence.updateMemory({ places: [], chests: [], deaths: [] });
  await persistence.addPlace({ kind: "basement", name: "shelter", ...HOME, details: { start: { x: 5, y: 67, z: 0 }, direction: "west" } });
  console.log = () => {};
});
afterAll(async () => {
  console.log = log;
  for (const [path, was] of Object.entries(real)) mock.module(`${ROOT}/src/${path}.ts`, () => was);
  await persistence.updateMemory({ places: [], chests: [] });
});

// --- The plan ---

const size = (name: string): number => (/pickaxe|sword/.test(name) ? 1 : 64);
const view = (id: string, items: Record<string, number>, slots = 27): any => ({ id, slots, items });

test("only what's over a limit is thrown away, out of the chests with the least of it, the most of it first", () => {
  const plan = care.planCare([view("a", { andesite: 300, cobblestone: 900, lapis_lazuli: 64 }), view("b", { andesite: 64, wheat_seeds: 192, cobbled_deepslate: 900 }, 54)], size, 16);
  expect(plan.toss).toEqual([
    { from: "b", name: "andesite", count: 64 },
    { from: "a", name: "andesite", count: 172 },
    { from: "b", name: "wheat_seeds", count: 64 },
  ]);
  expect(care.planCare([view("a", { andesite: 900 })], size, 3).toss).toEqual([{ from: "a", name: "andesite", count: 192 }]); // what it can carry
  expect(care.planCare([view("a", { andesite: 900, poppy: 2 })], size, 16, { mayThrow: false }).toss).toEqual([]);
});

test("a few past whole stacks go too, and odds and ends all go", () => {
  const plan = care.planCare([view("a", { dirt: 71, poppy: 3, cobblestone_stairs: 23, oak_fence: 1, cobblestone: 65, spruce_fence: 20 })], size, 16);
  expect(Object.fromEntries(plan.toss.map((p: any) => [p.name, p.count]))).toEqual({ dirt: 7, poppy: 3, cobblestone_stairs: 23, oak_fence: 1 });
});

test("part stacks go together where that frees a slot, or where there's little of a thing; never into a full chest, and never tools", () => {
  const moves = (a: Record<string, number>, b: Record<string, number>, slots = 27): any[] => care.planCare([view("a", a, slots), view("b", b, slots)], size, 16).moves;
  expect(moves({ flint: 20 }, { flint: 30 })).toEqual([{ from: "a", to: "b", name: "flint", count: 20 }]);
  expect(moves({ cobblestone: 64 * 3 + 10 }, { cobblestone: 64 * 5 + 40 })).toEqual([{ from: "a", to: "b", name: "cobblestone", count: 10 }]);
  // Little of it, kept together though it frees nothing; a lot of it isn't moved for nothing
  expect(moves({ redstone: 50 }, { redstone: 60 })).toEqual([{ from: "a", to: "b", name: "redstone", count: 50 }]);
  expect(moves({ cobblestone: 64 * 3 + 50 }, { cobblestone: 64 * 5 + 40 })).toEqual([]);
  // No slot for it there
  expect(moves({ redstone: 50 }, { redstone: 60 }, 1)).toEqual([]);
  expect(moves({ iron_pickaxe: 1 }, { iron_pickaxe: 2 })).toEqual([]);
});

test("its chests are seen to once four fifths of their slots are taken", () => {
  expect(care.fillingUp([view("a", { cobblestone: 64 * 21 })], size)).toBe(false);
  expect(care.fillingUp([view("a", { cobblestone: 64 * 21 + 1 })], size)).toBe(true);
  expect(care.fillingUp([], size)).toBe(false);
});

test("down its mine, the chests at home have the first claim on what's kept", () => {
  expect(care.mineTooMany("tuff", 100, 100, 0)).toBe(0);
  expect(care.mineTooMany("tuff", 100, 200, 0)).toBe(72);
  expect(care.mineTooMany("tuff", 100, 228, 128)).toBe(100);
  expect(care.mineTooMany("tuff", 100, 700, 600)).toBe(100); // (the rest is thrown away at home)
  expect(care.mineTooMany("cobbled_deepslate", 1000, 9000, 0)).toBe(0);
});

// --- Doing it ---

test("what's over goes outside, part stacks together, whole slots come free, and nothing is lost", async () => {
  chests = {
    "1,64,1": [slot("andesite", 64), slot("andesite", 64), slot("andesite", 64), slot("andesite", 8), ...stacks("cobblestone", 20), slot("flint", 10)],
    "3,64,1": [slot("wheat_seeds", 64), slot("wheat_seeds", 64), slot("wheat_seeds", 64), slot("flint", 20), ...stacks("cobbled_deepslate", 18)],
  };
  await remember();
  const before = everything();
  await care.careForChests();
  expect(everything()).toEqual(before);
  expect(thrownAway()).toEqual({ andesite: 72, wheat_seeds: 64 });
  // Out of its shelter, up on the ground, not at its entrance
  for (const p of thrownAt) expect([p.y, Math.hypot(p.x - 5, p.z) >= 10]).toEqual([67, true]);
  expect(fake.entity.position.y).toBe(64); // and back in
  expect(chests["1,64,1"]!.filter((s) => s.name === "andesite").map((s) => s.count)).toEqual([64, 64]);
  expect(chests["3,64,1"]!.filter((s) => s.name === "flint").map((s) => s.count)).toEqual([30]);
  expect(bag.map((s) => [s.name, s.count])).toEqual([["bread", 5]]);
  // Once a day
  thrown = [];
  chests["1,64,1"]!.push(...stacks("gravel", 2));
  chests["3,64,1"]!.push(...stacks("gravel", 2));
  await remember();
  await care.careForChests();
  expect(thrown).toEqual([]);
});

test("with its bag nearly full it goes in rounds, putting away what now fits; all that's too many goes, and nothing is lost", async () => {
  chests = {
    "1,64,1": [...stacks("andesite", 6), ...stacks("cobblestone", 21)],
    "3,64,1": [...stacks("wheat_seeds", 5), ...stacks("cobbled_deepslate", 22)],
  };
  await remember();
  // 2 slots free, and 4 stacks (beyond the 2 it keeps) that don't fit anywhere
  bag = [...stacks("cobblestone", 6), ...Array.from({ length: 28 }, () => slot("iron_pickaxe", 1))];
  const before = everything();
  await care.careForChests();
  expect(everything()).toEqual(before);
  expect(thrownAway()).toEqual({ andesite: 256, wheat_seeds: 192 });
  expect(bag.filter((s) => s.name === "cobblestone").length).toBe(2);
});

test("no room in its bag at all: nothing comes out, and it tries again once there is some", async () => {
  chests = { "1,64,1": [...stacks("andesite", 5), ...stacks("cobblestone", 22)] };
  await remember();
  bag = Array.from({ length: 35 }, () => slot("iron_pickaxe", 1));
  await care.careForChests();
  expect(thrown).toEqual([]);
  expect(bag.length).toBe(35);
  bag = bag.slice(0, 30);
  await care.careForChests();
  expect(thrownAway()).toEqual({ andesite: 192 });
});

test("what it remembers is old: it looks first, and keeps what's under the limit", async () => {
  chests = { "1,64,1": [...stacks("wheat_seeds", 3), ...stacks("cobblestone", 20)], "3,64,1": stacks("cobblestone", 24) };
  // Remembered from before someone took most of it out
  await remember({ "1,64,1": { contents: { wheat_seeds: 800, cobblestone: 640 } } });
  await care.careForChests();
  expect(thrownAway()).toEqual({ wheat_seeds: 64 });
  expect(chests["1,64,1"]!.filter((s) => s.name === "wheat_seeds").map((s) => s.count)).toEqual([64, 64]);
  // Seen with plenty of room after all: left alone
  thrown = [];
  care.resetCare();
  chests = { "1,64,1": stacks("wheat_seeds", 4) };
  await remember({ "1,64,1": { contents: { cobblestone: 64 * 27 } } });
  await care.careForChests();
  expect(thrown).toEqual([]);
  // The same down its mine
  chests = { "60,20,0": [...stacks("wheat_seeds", 1), ...stacks("cobblestone", 24)] };
  await remember({ "60,20,0": { contents: { wheat_seeds: 640, cobblestone: 960 } } });
  fake.entity.position = new Vec3(62.5, 20, 0.5);
  await care.careForMineChests(floorChest, throwAway);
  expect(thrown).toEqual([]);
});

test("what doesn't go in the other chest goes back where it was", async () => {
  chests = { "1,64,1": [...stacks("cobblestone", 24), slot("flint", 10)], "3,64,1": [...stacks("cobblestone", 24), slot("flint", 20)] };
  jammed = "3,64,1";
  await remember();
  await care.careForChests();
  expect(chests["1,64,1"]!.filter((s) => s.name === "flint").map((s) => s.count)).toEqual([10]);
  expect(bag.map((s) => s.name)).toEqual(["bread"]);
});

test("at home it throws nothing at its own feet; out of it, what it carries over its limits goes, but never what its job needs", async () => {
  chests = { "1,64,1": stacks("tuff", 2) };
  await remember();
  bag = [slot("tuff", 40), slot("cobbled_deepslate", 64), slot("dirt", 16)];
  expect(await throwSurplus()).toBe(0);
  fake.entity.position = new Vec3(60.5, 21, 0.5);
  expect(await throwSurplus(["tuff"])).toBe(0);
  expect(await throwSurplus()).toBe(40);
  expect(thrownAway()).toEqual({ tuff: 40 });
});

test("at a floor's chests in its mine, what's too many is thrown away there, over a few rounds with a nearly full bag; its building stone stays", async () => {
  chests = { "1,64,1": stacks("wheat_seeds", 2), "60,20,0": [...stacks("wheat_seeds", 4), ...stacks("cobbled_deepslate", 21)] };
  await remember();
  fake.entity.position = new Vec3(62.5, 20, 0.5);
  bag = stacks("iron_ore", 33);
  expect(await care.needCare(floorChest())).toBe(true);
  await care.careForMineChests(floorChest, throwAway);
  expect(thrownAway()).toEqual({ wheat_seeds: 256 });
  expect(chests["60,20,0"]!.map((s) => s.name)).toEqual(Array(21).fill("cobbled_deepslate"));
  expect(await care.needCare(floorChest())).toBe(false);
});

test("a floor's chests are cleaned like the ones at home, filling up or not: odds and ends out, a few left over out, part stacks together; what has no limit stays", async () => {
  chests = {
    "1,64,1": [slot("cobblestone", 10)],
    "60,20,0": [slot("cobblestone_stairs", 1), slot("poppy", 2), slot("flint", 5), slot("egg", 1), slot("bone", 2), ...stacks("tuff", 1), slot("tuff", 4)],
    "60,20,4": [slot("flint", 20), slot("diamond", 3), slot("oak_fence", 1)],
  };
  await remember();
  fake.entity.position = new Vec3(62.5, 20, 0.5);
  bag = stacks("iron_ore", 33);
  const before = everything();
  await care.careForMineChests(floorChests, throwAway);
  expect(thrownAway()).toEqual({ cobblestone_stairs: 1, oak_fence: 1, poppy: 2, tuff: 4 });
  expect(everything()).toEqual(before);
  expect([...chests["60,20,0"]!, ...chests["60,20,4"]!].filter((s) => s.name === "flint").map((s) => s.count)).toEqual([25]);
  for (const name of ["egg", "bone", "diamond"]) expect([...chests["60,20,0"]!, ...chests["60,20,4"]!].some((s) => s.name === name)).toBe(true);
  expect(bag.length).toBe(33);
  expect(await care.needCare(floorChests())).toBe(false);
});

test("emptying its bag puts everything but its kit in the chests it's told, the most valuable first", async () => {
  chests = { "1,64,1": [], "60,20,0": stacks("cobblestone", 25), "60,20,4": stacks("cobblestone", 26) };
  await remember();
  bag = [slot("cobbled_deepslate", 64), slot("cobbled_deepslate", 64), slot("cobbled_deepslate", 64), slot("cobbled_deepslate", 64), slot("raw_iron", 30), slot("diamond", 7), slot("bread", 5), slot("torch", 20)];
  const into = [new Vec3(60, 20, 0), new Vec3(60, 20, 4)];
  const got = await storage.storeItems("unload", [], ["raw_iron"], into);
  expect(chests["60,20,0"]!.slice(25).map((s) => s.name)).toEqual(["diamond", "cobbled_deepslate"]);
  expect(chests["60,20,4"]!.slice(26).map((s) => s.name)).toEqual(["cobbled_deepslate"]);
  expect(Object.fromEntries(got.leftOver)).toEqual({});
  expect(chests["1,64,1"]).toEqual([]); // never another chest
  expect(bag.map((s) => s.name).sort()).toEqual(["bread", "cobbled_deepslate", "cobbled_deepslate", "raw_iron", "torch"]);
  // No room in them: it stays, and goes nowhere else
  bag.push(slot("emerald", 5));
  expect(Object.fromEntries((await storage.storeItems("unload", [], ["raw_iron"], into)).leftOver)).toEqual({ emerald: 5 });
  expect(chests["1,64,1"]).toEqual([]);
});

test("putting away stops at its limits; what the owner names goes in whatever the limit, and its building stone always", async () => {
  chests = { "1,64,1": stacks("tuff", 2) };
  await remember();
  bag = [slot("tuff", 40), slot("cobblestone", 64), slot("cobblestone", 64), slot("cobblestone", 64)];
  expect(storage.toStoreNow("half")).toBe(64); // (two stacks of cobblestone stay on it)
  expect(Object.fromEntries((await storage.storeItems("half")).stored)).toEqual({ cobblestone: 64 });
  expect(Object.fromEntries((await storage.storeItems("items", [{ name: "tuff", count: null }])).stored)).toEqual({ tuff: 40 });
  expect(thrown).toEqual([]);
});

test("a far chest known to be full isn't gone to; one near is looked into again", async () => {
  chests = { "1,64,1": stacks("cobblestone", 27), "60,64,0": stacks("cobblestone", 27), "70,64,0": stacks("cobblestone", 26) };
  await remember();
  expect(storage.fullChests().map(key)).toEqual(["60,64,0"]);
  // A double chest has twice the slots
  await remember({ "60,64,0": { half: { x: 61, y: 64, z: 0 } } });
  expect(storage.fullChests()).toEqual([]);
});

// --- Where the next chest goes ---

test("the next chest at home: its own free spots, then over the others where two join, then single; none under the roof", async () => {
  const { nextChestSpot } = real["actions/building"];
  const at = (x: number, z: number, y = 0): any => ({ x, y, z });
  const spots = [at(0, 1), at(1, 1), at(0, -1), at(1, -1), at(3, 1), at(4, 1)];
  const torch = new Set(["1,1,-1", "4,1,1"]);
  const placed = new Set(spots.slice(0, 5).map(key));
  const order: string[] = [];
  for (;;) {
    const next = nextChestSpot(spots, 3, (p: any) => !placed.has(key(p)) && !torch.has(key(p)), (p: any) => placed.has(key(p)));
    if (!next) break;
    order.push(key(next));
    placed.add(key(next));
  }
  expect(order).toEqual(["4,0,1", "0,1,1", "1,1,1", "0,1,-1", "3,1,1"]);
  expect(nextChestSpot(spots, 2, (p: any) => !placed.has(key(p)), () => true)).toBeNull();
});
