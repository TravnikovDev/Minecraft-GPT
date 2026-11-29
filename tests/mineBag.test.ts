// Its bag emptied on a trip to its mine: which chests it uses, when it goes
// home, and that it never digs on with no room left.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { Vec3 } from "vec3";
import { useFakeBot } from "./fakeBody";

const ROOT = `${import.meta.dir}/..`;
const registry = require(`${ROOT}/node_modules/prismarine-registry`)("1.20.4");
let used = 34; // slots in use
let did: string[] = [];
let where = "in";
// What each floor can take, by its level: how many slots its chests, cleaning them out, and another chest give
let floors: Record<number, { chests: number; clean: number; more: number }> = {};
let home = 0;
const fake: any = {
  entity: { position: new Vec3(0, 0, 0) },
  entities: {}, health: 20, registry,
  game: { dimension: "overworld" },
  inventory: { items: () => Array.from({ length: used }, (_, i) => (i === 0 ? { name: "chest", count: 1 } : { name: "cobbled_deepslate", count: 64 })), emptySlotCount: () => 36 - used, slots: [] },
  blockAt: () => null, findBlock: () => null, findBlocks: () => [],
};
useFakeBot(fake);

const real: Record<string, any> = {};
const swap = async (path: string, over: object): Promise<void> => {
  real[path] = { ...(await import(`${ROOT}/src/${path}.ts`)) };
  mock.module(`${ROOT}/src/${path}.ts`, () => ({ ...real[path], ...over }));
};
const { ok } = await import(`${ROOT}/src/core/result.ts`);
const take = (level: number, what: "chests" | "clean" | "more"): number => {
  const n = Math.min(floors[level]![what], used);
  floors[level]![what] = 0;
  return n;
};
let cleaned = new Set<number>();
let added = new Set<number>();
let at = 10;
const chest = (level: number): any => ({ x: 0, y: -10 * level, z: 0, dimension: "overworld", own: true, contents: floors[level]!.chests > 0 || added.has(level) || cleaned.has(level) ? {} : { cobblestone: 27 * 64 }, seenAt: 1, level });
await swap("skills/mine", {
  mineRecord: () => ({}),
  minePlace: () => ({ where, off: 0 }),
  dugRooms: () => Object.keys(floors).map(Number),
  floorAtHeight: () => 10,
  roomAt: (_r: unknown, l: number) => new Vec3(l * 12, -l * 10, 0),
  floorChests: (_r: unknown, l: number) => [chest(l)],
  chestsMissing: (_r: unknown, l: number) => (floors[l]!.more > 0 ? 1 : 0),
  throwSpot: () => null,
  goToRoom: async (l: number) => ((at = l), did.push(`room ${l}`), ok()),
  mendFloorOf: async (l: number) => void did.push(`mend ${l}`),
  putFloorChests: async (l: number) => (floors[l]!.more > 0 ? (added.add(l), did.push(`new chest ${l}`), { put: 1, short: false }) : { put: 0, short: false }),
  upFromTheMine: async () => void did.push("up"),
  onErrand: (fn: () => Promise<unknown>) => fn(),
});
await swap("skills/chestCare", {
  needCare: async (chests: any[]) => floors[chests[0].level]!.clean > 0 && !cleaned.has(chests[0].level),
  careForMineChests: async () => void (cleaned.add(at), did.push(`clean ${at}`)),
});
await swap("skills/homeChores", {
  putAwayAt: async () => {
    const n = added.has(at) ? take(at, "more") : cleaned.has(at) ? take(at, "clean") : take(at, "chests");
    used -= n;
    did.push(`put ${n}`);
    return n;
  },
  putAwayHaul: async () => void ((used -= home), did.push("home")),
});
await swap("actions/surplus", { throwSurplus: async () => (did.push("thrown at its feet"), 0) });
await swap("actions/placement", { placeChestOutOfTheWay: async () => (did.push("a chest anywhere"), null) });
const { makeRoom, resetMakingRoom } = await import(`${ROOT}/src/actions/overflow.ts`);
const { emptyBag, isEmptyingBag, resetMineBag, seeToFloorChests } = await import(`${ROOT}/src/skills/mineBag.ts`);

const log = console.log;
beforeEach(() => {
  useFakeBot(fake);
  used = 34;
  did = [];
  where = "in";
  home = 12;
  at = 10;
  cleaned = new Set();
  added = new Set();
  floors = { 8: { chests: 0, clean: 0, more: 0 }, 9: { chests: 0, clean: 0, more: 0 }, 10: { chests: 0, clean: 0, more: 0 }, 3: { chests: 20, clean: 0, more: 0 } };
  resetMineBag();
  resetMakingRoom();
  console.log = () => {};
});
afterAll(() => {
  resetMakingRoom();
  console.log = log;
  for (const [path, was] of Object.entries(real)) mock.module(`${ROOT}/src/${path}.ts`, () => was);
});

test("the floor it's on first, then the next ones near, and no further than it has to", async () => {
  floors[10]!.chests = 3;
  floors[9]!.chests = 10;
  floors[8]!.chests = 10;
  await emptyBag([]);
  expect(did).toEqual(["room 10", "mend 10", "put 3", "room 9", "mend 9", "put 10"]);
  expect(used).toBe(21);
  expect(isEmptyingBag()).toBe(false);
});

test("full chests are cleaned out first, then another one goes in", async () => {
  floors[10] = { chests: 0, clean: 2, more: 9 };
  await emptyBag([]);
  expect(did).toEqual(["room 10", "mend 10", "put 0", "clean 10", "put 2", "new chest 10", "put 9"]);
  expect(used).toBe(23);
});

test("with nothing to be had on its floors it goes home; a floor too far off isn't gone to for it", async () => {
  await emptyBag([]);
  expect(did).toEqual(["up", "home"]);
  expect(used).toBe(22);
  // Off its mine too
  used = 34;
  did = [];
  floors[10]!.chests = 10;
  where = "out";
  await emptyBag([]);
  expect(did).toEqual(["up", "home"]);
  // (not home when it's only to make room down there)
  used = 34;
  did = [];
  await emptyBag([], undefined, { home: false });
  expect(did).toEqual([]);
});

test("after a trip, a floor's chest that took what it could is enough; a few too many are no reason to climb home", async () => {
  used = 27;
  floors[10]!.chests = 2;
  await emptyBag([], 23);
  expect(did.includes("home")).toBe(false);
  // Nothing taken: home
  used = 27;
  did = [];
  await emptyBag([], 23);
  expect(did).toEqual(["up", "home"]);
});

test("it digs on only with room: emptied first, and with nowhere to empty it, not at all until there is", async () => {
  const { roomInBag } = real["skills/mine"];
  used = 32;
  expect(await roomInBag([])).toBe(null);
  expect(did).toEqual([]);
  used = 33;
  floors[10]!.chests = 8;
  expect(await roomInBag([])).toBe(null);
  expect(used).toBe(25);
  // Everything's full, home too
  used = 33;
  home = 0;
  expect(await roomInBag([])).toMatchObject({ ok: false, reason: "not_ready" });
  // Some room at home again (a chest added, things used up): it digs on
  home = 10;
  expect(await roomInBag([])).toBe(null);
  expect(used).toBe(23);
});

test("on the way down, a floor's missing chests go in and the chests there are cleaned; a floor with nothing to do isn't stopped at, nor one just tried", async () => {
  used = 20;
  floors = { 6: { chests: 5, clean: 0, more: 0 }, 7: { chests: 5, clean: 0, more: 3 }, 8: { chests: 5, clean: 4, more: 0 } };
  await seeToFloorChests();
  expect(did).toEqual(["room 7", "new chest 7", "room 8", "clean 8"]);
  did = [];
  cleaned = new Set();
  await seeToFloorChests();
  expect(did).toEqual([]);
});

test("full down in its mine (crafting, picking up): only its floors' chests, nothing thrown at its feet, no chest put down anywhere, no climb home", async () => {
  used = 36;
  floors[10]!.chests = 9;
  expect(await makeRoom("craft a chest")).toBe(true);
  expect(did).toEqual(["room 10", "mend 10", "put 9"]);
  // No room there either, or in a cave off its mine: nothing is put down
  used = 36;
  did = [];
  resetMakingRoom();
  expect(await makeRoom("craft a chest")).toBe(false);
  expect(did).toEqual([]);
  resetMakingRoom();
  where = "under";
  expect(await makeRoom("craft a chest")).toBe(false);
  expect(did).toEqual(["thrown at its feet"]);
});
