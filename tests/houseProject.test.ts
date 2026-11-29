// Building a house from start to finish: when, where, with what, in shifts
// in turns with its plan, carried on after a restart, and finished even when
// something for it can't be had.
import { EventEmitter } from "node:events";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { Vec3 } from "vec3";
import { useFakeBot } from "./fakeBody";

const ROOT = `${import.meta.dir}/..`;
const registry = require(`${ROOT}/node_modules/prismarine-registry`)("1.20.4");
let bag: Array<{ name: string; count: number }> = [];
const said: string[] = [];
const world = new Map<string, string>();
const keyOf = (p: any): string => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
const fake: any = Object.assign(new EventEmitter(), {
  registry, version: "1.20.4", health: 20, food: 20,
  game: { dimension: "overworld" }, entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, metadata: [] },
  entities: {}, players: {}, isSleeping: false, time: { timeOfDay: 1000, age: 1000, day: 1 },
  inventory: { items: () => bag, emptySlotCount: () => 20, slots: [] },
  stopDigging: () => {}, clearControlStates: () => {}, pathfinder: { goal: null, setGoal: () => {}, isMoving: () => false },
  blockAt: (p: any) => {
    const name = world.get(keyOf(p)) ?? (p.y < 63 ? "stone" : p.y < 64 ? "grass_block" : "air");
    // (what faces a way faces it as drawn)
    const props = { barrel: { facing: "south" }, white_bed: { facing: "north" } }[name] ?? {};
    return { name, boundingBox: name === "air" ? "empty" : "block", position: p, getProperties: () => props };
  },
  findBlocks: () => [], findBlock: () => null,
  chat: (m: string) => said.push(m), whisper: (_: string, m: string) => said.push(m),
});
useFakeBot(fake);
const real: Record<string, any> = {};
const swap = async (path: string, over: object): Promise<void> => {
  real[path] = { ...(await import(`${ROOT}/src/${path}.ts`)) };
  mock.module(`${ROOT}/src/${path}.ts`, () => ({ ...real[path], ...over }));
};
const { fail, ok } = await import(`${ROOT}/src/core/result.ts`);
const P = await import(`${ROOT}/src/managers/persistenceManager.ts`);
await P.loadDb();
const A = await import(`${ROOT}/src/core/arbiter.ts`);
const M = await import(`${ROOT}/src/skills/milestones.ts`);
const T = await import(`${ROOT}/src/skills/choreTurns.ts`);
const C = await import(`${ROOT}/src/skills/curriculum.ts`);
const B = await import(`${ROOT}/src/building/project.ts`);
const Build = await import(`${ROOT}/src/building/construct.ts`);
const Site = await import(`${ROOT}/src/building/site.ts`);
const Supply = await import(`${ROOT}/src/building/supply.ts`);
const D = await import(`${ROOT}/src/building/design.ts`);
const { isProtected, protectCells } = await import(`${ROOT}/src/core/movements.ts`);
const { resetChores } = await import(`${ROOT}/src/core/chores.ts`);

// Placing is the game's work: it goes straight into the world here
const SITE = { x: 30, y: 63, z: 30 };
const log: string[] = [];
let cantGet = new Set<string>();
let smelting = new Set<string>();
let refuses = new Set<string>();
let uncraftable = new Set<string>();
let atMost = Infinity; // of each thing, a load gets no more than this, and says it's short
let slow = false;
let stuckUp = false; // no way down from where it builds
let tries = 0;
let clears = 10; // bumps it clears at a go
await swap("core/primitives", { goTo: async () => ok() });
await swap("building/construct", {
  itemCarried: (piece: any) => (bag.some((i) => i.name === piece.block && i.count > 0) ? piece.block : null),
  putIn: async (site: any, house: any, k: string) => {
    tries++;
    if (stuckUp) return fail("unreachable", "no path");
    if (refuses.has(k)) return fail("refused", "the server said no");
    log.push(`put ${D.cellOf(k).y}`);
    const piece = house.cells.get(k);
    bag.find((i) => i.name === piece.block)!.count--;
    bag = bag.filter((i) => i.count > 0);
    world.set(keyOf(real["building/construct"].worldOf(site, D.cellOf(k))), piece.block);
    return ok();
  },
  comeDown: async () => !stuckUp,
  goInside: async () => (log.push("inside"), ok()),
  takeOut: async (site: any, k: string, was: string) => {
    const at = keyOf(real["building/construct"].worldOf(site, D.cellOf(k)));
    if (world.get(at) === was) {
      world.delete(at);
      log.push(`out ${k}`);
    }
    return ok();
  },
  goToHouse: async () => true,
  makeGround: async () => {
    const bumps = [...world].filter(([, name]) => name === "dirt").slice(0, clears);
    for (const [k] of bumps) world.delete(k);
    log.push(`ground ${bumps.length}`);
    return bumps.length;
  },
  clearScaffolding: async () => (log.push("scaffolding down"), 0),
});
await swap("building/supply", {
  bring: async (wanted: Map<string, number>) => {
    log.push(`bring ${[...wanted].map(([i, n]) => `${n} ${i}`).join(", ")}`);
    const short = new Map<string, string>();
    const waiting = new Set<string>();
    const { isCommandCancelled } = await import(`${ROOT}/src/core/commandContext.ts`);
    while (slow && !isCommandCancelled()) await sleep(5);
    for (const [any, n] of wanted) {
      const item = any === "bed" ? "white_bed" : any;
      if (uncraftable.has(item)) short.set(item, "I couldn't craft it");
      else if (cantGet.has(item)) short.set(item, "none about");
      else if (smelting.has(item)) waiting.add(item);
      else {
        const has = bag.find((i) => i.name === item)?.count ?? 0;
        const gets = Math.min(n - has, atMost);
        bag = [...bag.filter((i) => i.name !== item), { name: item, count: has + gets }];
        if (has + gets < n) short.set(item, "I couldn't craft it");
      }
    }
    return { short, waiting, uncrafted: uncraftable };
  },
});

let dark: any[] = []; // where it's dark round the house
await swap("building/lights", {
  darkRound: () => dark,
  lightRound: async (spots: any[]) => {
    log.push(`lit ${spots.length}`);
    dark = [];
    return spots.length;
  },
});
await swap("actions/building", { enterShelter: async () => ok() });
let ripe = false;
await swap("skills/foodWatch", { harvestDue: async () => ripe, goHarvest: () => void log.push("harvest") });
const Day = await import(`${ROOT}/src/core/daylight.ts`);

const MILESTONES = [...M.MILESTONES];
const CHORES = [...T.CHORES];
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const settle = async (): Promise<void> => {
  for (let i = 0; i < 4000 && (A.currentTask() || A.pendingTasks().length > 0); i++) await sleep(5);
};
// A small "house": a floor of cobblestone with a wall of planks and two panes on it
const DESIGN = {
  width: 7, depth: 7, height: 5, name: "Test House", description: "A test.",
  key: [["#", "cobblestone"], ["p", "oak_planks"], ["g", "glass_pane"]].map(([symbol, block]) => ({ symbol, block, facing: null, half: null, axis: null })),
  layers: [Array(7).fill("#######"), ["ppppppp", ...Array(6).fill(".......")], ["pgp.pgp", ...Array(6).fill(".......")], ...Array(2).fill(Array(7).fill("......."))],
};
const EMPTY = { description: "", key: [], layers: [] }; // nothing goes in it
const PIECES = 49 + 7 + 6;
const startJob = (over: object = {}): Promise<void> => P.updateMemory({ building: { design: DESIGN, furnishing: EMPTY, site: SITE, wood: "oak", day: 5, swaps: {}, skipped: [], short: {}, ...over } });
const shift = async (): Promise<void> => {
  const task = B.buildingTask(() => true);
  expect(task?.name).toBe("building: Test House");
  A.propose(task);
  await settle();
};
const inPlace = (): number => {
  const house = D.readDesign(DESIGN, () => true).house;
  return [...house.cells].filter(([k, piece]: any) => world.get(keyOf(Build.worldOf(SITE, D.cellOf(k)))) === piece.block).length;
};
const full = (n: number): Promise<void> => P.updateMemory({ chests: [{ x: 1, y: 64, z: 1, dimension: "overworld", own: true, seenAt: 1, contents: { cobblestone: n * 64 } }] });

const print = console.log;
beforeEach(async () => {
  useFakeBot(fake);
  A.resetArbiter();
  resetChores();
  C.resetCurriculum();
  M.MILESTONES.splice(0);
  T.CHORES.splice(0);
  world.clear();
  log.length = 0;
  said.length = 0;
  cantGet = new Set();
  smelting = new Set();
  refuses = new Set();
  uncraftable = new Set();
  atMost = Infinity;
  stuckUp = false;
  tries = 0;
  clears = 10;
  ripe = false;
  slow = false;
  dark = [];
  bag = [{ name: "stone_pickaxe", count: 1 }, { name: "bread", count: 20 }, { name: "dirt", count: 64 }];
  Object.assign(fake, { health: 20, time: { timeOfDay: 1000, age: 1000, day: 1 } });
  await P.updateMemory({ autonomy: { on: true, since: 1 }, milestones: undefined, places: [], chests: [], plan: undefined, building: undefined, houseDays: undefined, dayCount: { day: 20 }, choreWaits: undefined, choreTurn: undefined });
  await P.addPlace({ kind: "basement", name: "shelter", x: 0, y: 64, z: 0, details: {} });
  console.log = () => {};
});
afterAll(async () => {
  console.log = print;
  A.resetArbiter();
  M.MILESTONES.splice(0, M.MILESTONES.length, ...MILESTONES);
  T.CHORES.splice(0, T.CHORES.length, ...CHORES);
  for (const [path, was] of Object.entries(real)) mock.module(`${ROOT}/src/${path}.ts`, () => was);
  protectCells([], "house");
  protectCells([], `house ${SITE.x},${SITE.z}`);
  await P.updateMemory({ autonomy: undefined, places: [], chests: [], plan: undefined, building: undefined, houseDesign: undefined, houseDays: undefined, dayCount: undefined });
});

// --- When ---

test("a house once its chests at home, or all of them together, are half full; one try a day, and five days' rest after one", async () => {
  expect(B.FULL_ENOUGH).toBe(0.5);
  await full(13);
  expect(B.chestsFull()).toBeCloseTo(13 / 27);
  expect(B.timeToBuild(13 / 27, 5, {})).toBe(false);
  // Those at home fuller than all of them (new empty ones down its mine), then the other way round
  const chest = (x: number, y: number, n: number): object => ({ x, y, z: 0, dimension: "overworld", own: true, seenAt: 1, contents: n === 0 ? {} : { cobblestone: n * 64 } });
  await P.addPlace({ kind: "basement", name: "shelter", x: 0, y: 64, z: 0, details: { start: { x: 5, y: 67, z: 0 }, direction: "west" } });
  await P.updateMemory({ chests: [chest(1, 64, 20), chest(80, 5, 0), chest(80, -5, 0)] });
  expect(B.chestsFull()).toBeCloseTo(20 / 27);
  await P.updateMemory({ chests: [chest(1, 64, 0), chest(80, 5, 27), chest(80, -5, 27)] });
  expect(B.chestsFull()).toBeCloseTo(2 / 3);
  expect(B.timeToBuild(0.5, 5, {})).toBe(true);
  expect(B.timeToBuild(0.9, 5, { asked: 5 })).toBe(false);
  expect(B.timeToBuild(0.9, 6, { asked: 5 })).toBe(true);
  expect([B.timeToBuild(0.9, 14, { done: 10 }), B.timeToBuild(0.9, 15, { done: 10 })]).toEqual([false, true]);
});

test("never with its basics wanting, nor once it's been attacked that night", async () => {
  await startJob();
  expect(B.buildingTask(() => true)).not.toBeNull();
  fake.health = 8;
  expect(B.buildingTask(() => true)).toBeNull();
  fake.health = 20;
  bag = [{ name: "bread", count: 20 }];
  expect(B.buildingTask(() => true)).toBeNull();
});

test("no model money (the tests' cap is $0): full chests ask for nothing", async () => {
  await full(27);
  expect(B.buildingTask(() => true)).toBeNull();
});

// --- Where ---

test("a place: level or nearly, with a margin, the least work first; none on water, trees or anything built", () => {
  const flat = (x: number, z: number): number | null => (x > 20 && x < 24 ? null : 70);
  expect(Site.levelled(0, 0, 8, 8, flat)).toEqual({ y: 70, work: 0 });
  expect(Site.levelled(13, 0, 8, 8, flat)).toBeNull(); // the margin touches it
  expect(Site.levelled(0, 0, 8, 8, (x: number) => (x === 4 ? 72 : 70))).toEqual({ y: 70, work: 20 });
  expect(Site.levelled(0, 0, 8, 8, (x: number) => (x === 4 ? 75 : 70))).toBeNull(); // too high to cut
  expect(Site.levelled(0, 0, 8, 8, (x: number) => (x === 4 ? 66 : 70))).toBeNull(); // too deep to fill
  expect(Site.levelled(0, 0, 8, 8, (x: number) => 70 + (x % 2) * 3)).toBeNull(); // too much work
  const near = Site.bestSite(8, 8, { x: 0, z: 0 }, 30, (x: number, z: number) => (Math.abs(x) < 10 && Math.abs(z) < 10 ? null : 70));
  expect(near).not.toBeNull();
  expect(Site.biggestPlot(7, 20, { x: 0, z: 0 }, 30, (x: number, z: number) => (x >= 0 && x <= 12 && z >= 0 && z <= 12 ? 70 : null))).toBe(10); // (it looks at every second spot)
  expect(Site.biggestPlot(7, 20, { x: 0, z: 0 }, 30, () => null)).toBe(0);
});

test("the ground: what's over the floor emptied from the top, what's missing under it filled from the bottom", () => {
  const house = { width: 7, depth: 7, height: 5, cells: new Map([["2,0,2", { block: "stone" }], ["3,0,2", { block: "stone" }]]) };
  const solid = (p: any): boolean => p.y <= (p.x === 2 && p.z === 2 ? -3 : 0);
  const work = Build.groundWork(house, solid, (p: any) => (p.x === 5 && p.z === 5 && p.y <= 2) || (p.x === -1 && p.z === 0 && p.y <= 6) || p.x > 8);
  expect(work.fill).toEqual([{ x: 2, y: -2, z: 2 }, { x: 2, y: -1, z: 2 }]);
  expect(work.empty.map((p: any) => `${p.x},${p.y},${p.z}`)).toEqual(["-1,3,0", "-1,2,0", "5,2,5", "-1,1,0", "5,1,5"]);
  // Where its blocks go too
  const wall = { ...house, cells: new Map([...house.cells, ["5,1,5", { block: "stone" }]]) };
  expect(Build.groundWork(wall, () => true, (p: any) => p.x === 5 && p.z === 5 && p.y <= 2).empty.length).toBe(2);
});

test("it works on the ground it builds on, never from under it", () => {
  const size = { width: 16, depth: 14, height: 14 };
  const at = (x: number, y: number, z: number): boolean => Build.atHouse(SITE, size, { x: SITE.x + x, y: SITE.y + y, z: SITE.z + z });
  for (const there of [[0, 1, 0], [-3, 1, 5], [18, -2, 13], [8, 15, 7]] as const) expect([there, at(...there)]).toEqual([there, true]);
  // Under it (however near over the map), and off to the side
  for (const not of [[8, -20, 7], [0, -3, 0], [-4, 1, 5], [8, 40, 7]] as const) expect([not, at(...not)]).toEqual([not, false]);
  const target = new Vec3(30, 63, 30);
  const floor = new Build.WithinReach(target, target, [target], 64);
  expect([floor.isEnd(new Vec3(32, 64, 30)), floor.isEnd(new Vec3(32, 62, 30)), floor.isEnd(new Vec3(30, 61, 31))]).toEqual([true, false, false]);
});

test("its ground is made ready, all of it, before its first layer; what can't be got to holds it up, but a few spots don't", async () => {
  const bump = (n: number): void => {
    for (let i = 0; i < n; i++) world.set(`${SITE.x + (i % 7)},${SITE.y + 1 + Math.floor(i / 49)},${SITE.z + (Math.floor(i / 7) % 7)}`, "dirt");
  };
  await startJob();
  bump(25);
  await shift();
  expect(log.filter((l) => /^(ground|put)/.test(l)).slice(0, 4)).toEqual(["ground 10", "ground 10", "ground 5", "put 0"]);
  expect(inPlace()).toBe(PIECES);

  world.clear();
  log.length = 0;
  await startJob();
  bump(9);
  clears = 0;
  await shift();
  expect(log.some((l) => l.startsWith("put"))).toBe(false);
  world.clear();
  bump(8);
  await shift();
  expect(log.some((l) => l.startsWith("put 0"))).toBe(true);
});

test("what's there decides what's done: never break what someone else put there", () => {
  const state = (name: string, own = false): string => Build.stateOf({ block: "stone_bricks" }, { name, props: {} }, own);
  expect([state("stone_bricks"), state("air"), state("short_grass"), state("water"), state("grass_block"), state("cobblestone", true)]).toEqual(["in", "open", "open", "open", "clear", "clear"]);
  for (const theirs of ["chest", "oak_planks", "cobblestone", "white_bed", "oak_sign"]) expect([theirs, state(theirs)]).toEqual([theirs, "blocked"]);
  expect(Build.stateOf({ block: "stone" }, null, false)).toBe("unseen");
  // Its own piece the wrong way round comes out again
  expect(Build.stateOf({ block: "oak_stairs", facing: "east", half: "top" }, { name: "oak_stairs", props: { facing: "west", half: "top" } }, false)).toBe("clear");
});

// --- With what ---

test("what's offered for building leaves out what it needs: some stone, coal, iron, 20 logs, tools, food and valuables", () => {
  const all = new Map(Object.entries({ cobblestone: 1000, cobbled_deepslate: 100, coal: 60, iron_ingot: 40, oak_log: 15, acacia_log: 25, diamond: 5, gold_ingot: 9, bread: 50, torch: 30, stone_pickaxe: 3, white_wool: 2, gray_wool: 1, smooth_stone: 48, chest: 2, lapis_lazuli: 300 }));
  expect(Object.fromEntries(Supply.offered(all, (n: string) => n.endsWith("_log")))).toEqual({ cobblestone: 744, coal: 12, iron_ingot: 8, oak_log: 15, acacia_log: 5, white_wool: 2, gray_wool: 1, smooth_stone: 48, wool: 3 });
});

test("a load is the next pieces, as many as the bag takes, without what can't be had", () => {
  const pieces = [...Array(70).fill({ block: "stone" }), ...Array(5).fill({ block: "oak_planks" }), { block: "glass" }];
  const load = (slots: number, without: string[] = []): object => Object.fromEntries(B.nextLoad(pieces, slots, new Set(without), () => 64));
  expect(load(9)).toEqual({ stone: 70, oak_planks: 5, glass: 1 });
  expect(load(1)).toEqual({ stone: 64 });
  expect(load(3)).toEqual({ stone: 70, oak_planks: 5 });
  expect(load(2, ["stone"])).toEqual({ oak_planks: 5, glass: 1 });
  expect(Object.fromEntries(B.nextLoad([{ block: "potted_poppy" }], 9, new Set(), () => 64))).toEqual({ flower_pot: 1, poppy: 1 });
});

test("what can't be had is changed for the same shape in cobblestone or wood, or left out", () => {
  expect(["stone_bricks", "stone_brick_stairs", "stone_brick_slab", "oak_log", "glass_pane", "glass", "birch_door", "cobblestone"].map((block) => B.insteadOf({ block }, "acacia"))).toEqual(
    ["cobblestone", "cobblestone_stairs", "cobblestone_slab", "cobblestone", "acacia_fence", "acacia_fence", "acacia_door", null]
  );
  // A window is never a wall
  expect([B.insteadOf({ block: "oak_fence" }, "acacia"), B.insteadOf({ block: "acacia_fence" }, "acacia")]).toEqual(["acacia_fence", null]);
  expect(["lantern", "potted_poppy", "red_carpet", "barrel"].map((block) => B.insteadOf({ block }, "oak"))).toEqual([null, null, null, null]);
  const house = { width: 7, depth: 7, height: 5, cells: new Map<string, any>([["0,0,0", { block: "oak_log", axis: "x" }], ["1,0,0", { block: "lantern" }], ["2,0,0", { block: "stone" }], ["3,0,0", { block: "stone" }]]) };
  const out = B.withSwaps(house, { oak_log: "cobblestone", lantern: "" }, ["3,0,0"]);
  expect([...out.cells.keys()]).toEqual(["0,0,0", "2,0,0"]);
  expect(out.cells.get("0,0,0").block).toBe("cobblestone");
});

test("its biome is told by its number when the block gives it no name; sand too far off isn't counted", () => {
  const was = [fake.blockAt, fake.findBlocks];
  const id = registry.biomesByName.savanna.id;
  const river = registry.biomesByName.river.id;
  fake.blockAt = (p: any) => ({ ...was[0](p), biome: { name: "", id: p.x > 60 ? river : id } });
  const at = (name: string, away: number): any => ({ id: registry.blocksByName[name].id, away });
  const there = [...Array.from({ length: 40 }, () => at("sand", 134)), ...Array.from({ length: 6 }, () => at("poppy", 134))];
  let asked: any[] = [];
  fake.findBlocks = ({ matching, maxDistance }: any) => {
    asked = typeof matching === "function" ? [] : there.filter((b) => [matching].flat().includes(b.id) && b.away <= maxDistance);
    return asked.map((b, i) => new Vec3(1000 + i, b.id, 0));
  };
  fake.blockAt = (p: any) => (p.x >= 1000 ? { name: registry.blocks[p.y].name } : { ...was[0](p), biome: { name: "", id: p.x > 60 ? river : id } });
  try {
    const { biome, near } = B.biomesHere();
    expect(biome).toBe("savanna");
    expect(near.join()).toContain("river (");
    const { finds } = real["building/supply"].suppliesNow().supplies;
    expect(finds.has("sand")).toBe(false);
    expect(finds.has("poppy")).toBe(false);
  } finally {
    [fake.blockAt, fake.findBlocks] = was as any;
  }
});

// --- Building it ---

test("from the ground to the finished house: each layer crafted, then placed, then the next; then kept as its house, its walks keeping off it", async () => {
  await startJob();
  B.protectHouses();
  expect(isProtected({ x: SITE.x + 3, y: SITE.y, z: SITE.z + 3 })).toBe(true);
  await shift();
  expect(inPlace()).toBe(PIECES);
  expect(log.filter((l) => /^(bring|put)/.test(l) && !l.includes("64 cobblestone"))).toEqual([
    "bring 49 cobblestone", ...Array(49).fill("put 0"),
    "bring 7 oak_planks", ...Array(7).fill("put 1"),
    expect.stringMatching(/^bring (4 oak_planks, 2 glass_pane|2 glass_pane, 4 oak_planks)$/), ...Array(6).fill("put 2"),
  ]);
  expect(P.getMemory().building).toBeUndefined();
  expect(P.getMemory().houseDays.done).toBe(20);
  const [house] = P.getPlaces("house");
  expect([house.name, house.x, house.details.width]).toEqual(["Test House", SITE.x, 7]);
  expect(isProtected({ x: SITE.x + 3, y: SITE.y, z: SITE.z + 3 })).toBe(true);
  expect(said.some((m) => m.includes("My house is finished"))).toBe(true);
  expect(log.at(-1)).toBe("scaffolding down");
  // Another rests first
  await full(27);
  expect(B.timeToBuild(B.chestsFull(), 21, P.getMemory().houseDays)).toBe(false);
});

test("a load that's a few short isn't something that can't be had: it's brought again, as often as it takes, and nothing is changed", async () => {
  await startJob();
  atMost = 4; // of its 49 cobblestone, 12 planks and panes: 13 loads
  await shift();
  expect(inPlace()).toBe(PIECES);
  expect(log.filter((l) => l.startsWith("bring")).length).toBeGreaterThan(10);
  expect(P.getMemory().building).toBeUndefined();
  expect(P.getPlaces("house")[0].details.swaps).toEqual({});
});

test("stuck up there, a shift ends: nothing counts as not to be had, nothing is changed or left out, and down again it goes on", async () => {
  await startJob();
  stuckUp = true;
  bag = [...bag, { name: "cobblestone", count: 64 }, { name: "oak_planks", count: 12 }, { name: "glass_pane", count: 4 }];
  for (let i = 0; i < 5; i++) {
    tries = 0;
    await shift();
    expect(tries).toBe(5); // (not each of its pieces, one after another)
  }
  expect(P.getMemory().building).toMatchObject({ short: {}, swaps: {}, skipped: [] });
  stuckUp = false;
  await shift();
  expect(inPlace()).toBe(PIECES);
});

test("a whole lot of pieces that won't go in are never left out at once, only tried again", async () => {
  await startJob();
  const house = D.readDesign(DESIGN, () => true).house;
  refuses = new Set([...house.cells.keys()].slice(0, 40));
  for (let i = 0; i < 5; i++) await shift();
  expect(P.getMemory().building.skipped).toEqual([]);
  refuses = new Set([...house.cells.keys()].slice(0, 3));
  for (let i = 0; i < 5 && P.getMemory().building; i++) await shift();
  expect(P.getMemory().building).toBeUndefined();
  expect(P.getPlaces("house")[0].details.skipped.length).toBe(3);
});

test("a paid design is kept till it's begun, also over a restart, and dropped when there's no more ground for it", async () => {
  await P.updateMemory({ houseDesign: { design: DESIGN, wood: "oak" } });
  B.resetBuilding();
  expect(B.buildingTask(() => true)?.name).toBe("building: picking the place for my house");
  // Nothing new is asked for meanwhile, however full its chests are
  await full(27);
  expect(B.buildingTask(() => true)?.name).toBe("building: picking the place for my house");
  for (let go = 0; go < 3; go++) {
    expect(P.getMemory().houseDesign).toBeDefined();
    A.propose(B.buildingTask(() => true));
    await settle();
  }
  // (there's no shelter in this world, so no ground by it)
  expect(P.getMemory().houseDesign).toBeUndefined();
  // One that can't be read is dropped at once
  await P.updateMemory({ houseDesign: { design: { name: "?" }, wood: "oak" } });
  A.propose(B.buildingTask(() => true));
  await settle();
  expect(P.getMemory().houseDesign).toBeUndefined();
});

test("in and right by a house of its own, half built or finished, no torches of its own go up", async () => {
  const near = (dx: number, dy: number, dz: number): boolean => B.byMyHouse({ x: SITE.x + dx, y: SITE.y + dy, z: SITE.z + dz });
  expect(near(3, 2, 3)).toBe(false);
  await startJob();
  for (const there of [[3, 2, 3], [-2, 1, 0], [8, 6, 8]] as const) expect(near(...there)).toBe(true);
  for (const off of [[-3, 1, 0], [9, 1, 3], [3, 20, 3], [3, -5, 3]] as const) expect(near(...off)).toBe(false);
  await shift();
  expect(P.getMemory().building).toBeUndefined();
  expect(near(3, 2, 3)).toBe(true);
  fake.game.dimension = "the_nether";
  expect(near(3, 2, 3)).toBe(false);
  fake.game.dimension = "overworld";
});

test("after a restart it goes on from what stands there", async () => {
  await startJob();
  const house = D.readDesign(DESIGN, () => true).house;
  for (const k of [...house.cells.keys()].slice(0, 40)) world.set(keyOf(Build.worldOf(SITE, D.cellOf(k))), house.cells.get(k).block);
  C.resetCurriculum();
  expect(B.houseProgress()).toContain(`${Math.round((100 * 40) / PIECES)}% done`);
  await shift();
  expect(inPlace()).toBe(PIECES);
  expect(log.filter((l) => l.startsWith("bring")).join()).not.toContain("49 cobblestone");
});

test("something in the furnace holds up only what's made of it, and never counts as missing", async () => {
  await startJob();
  smelting.add("glass_pane");
  for (let i = 0; i < 4; i++) await shift();
  expect(inPlace()).toBe(PIECES - 2);
  expect(P.getMemory().building.short).toEqual({});
  smelting.clear();
  await shift();
  expect(inPlace()).toBe(PIECES);
});

test("what can't be had is tried three times, then changed, and the house is finished", async () => {
  await startJob();
  cantGet.add("glass_pane");
  await shift();
  expect(inPlace()).toBe(PIECES - 2); // the rest goes on
  expect(P.getMemory().building.short).toEqual({ glass_pane: 1 });
  await shift();
  await shift();
  expect(P.getMemory().building?.swaps ?? P.getPlaces("house")[0].details.swaps).toEqual({ glass_pane: "oak_fence" });
  expect(said.some((m) => m.includes("I can't get glass pane for my house, so it's oak fence instead"))).toBe(true);
  if (P.getMemory().building) await shift();
  expect(P.getPlaces("house").length).toBe(1);
  expect([...world.values()].filter((n) => n === "oak_fence").length).toBe(2);
});

test("got after all: what went wrong before doesn't count; a craft that breaks off gets more tries", async () => {
  await startJob();
  cantGet.add("glass_pane");
  smelting.add("oak_planks"); // (so the house isn't finished meanwhile)
  for (let x = 0; x < 7; x++) world.set(`${SITE.x + x},${SITE.y + 1},${SITE.z}`, "oak_planks"); // the layer under its panes
  await shift();
  await shift();
  expect(P.getMemory().building.short).toEqual({ glass_pane: 2 });
  cantGet.clear();
  await shift();
  expect(P.getMemory().building.short).toEqual({});

  await startJob();
  world.clear();
  smelting.clear();
  uncraftable.add("glass_pane");
  for (let i = 0; i < 7; i++) await shift();
  expect([P.getMemory().building.short, P.getMemory().building.swaps]).toEqual([{ glass_pane: 7 }, {}]);
  await shift();
  expect(P.getMemory().building?.swaps ?? P.getPlaces("house")[0].details.swaps).toEqual({ glass_pane: "oak_fence" });
});

test("told to stay in the middle of a shift: it stops", async () => {
  await startJob();
  slow = true;
  bag = bag.filter((i) => i.name !== "dirt"); // (nothing to put away at home)
  await C.considerNextStep();
  for (let i = 0; i < 100 && !log.some((l) => l.startsWith("bring")); i++) await sleep(5);
  expect(A.currentTask()?.name).toBe("building: Test House");
  await C.setAutonomy(false);
  expect(A.currentTask()).toBeNull();
  expect(P.getMemory().building).toBeDefined();
});

test("a piece that won't go in is left out in the end", async () => {
  await startJob();
  refuses.add("1,2,0");
  for (let i = 0; i < 8 && P.getMemory().building; i++) await shift();
  expect(P.getPlaces("house")[0]?.details.skipped).toEqual(["1,2,0"]);
  expect(inPlace()).toBe(PIECES - 1);
});

test("while its shifts get something done they follow each other; once one doesn't, the rest has a turn in between", async () => {
  await startJob();
  smelting = new Set(["glass_pane"]); // all but the last layer's panes can go in
  bag = bag.filter((i) => i.name !== "dirt");
  const ran: string[] = [];
  A.onTaskStart((t: any) => ran.push(t.name));
  M.MILESTONES.push({ id: "x", title: "something else", tier: 2, done: () => false, achieve: async () => fail("partial", "some") });
  for (let i = 0; i < 5; i++) {
    await C.considerNextStep();
    await settle();
  }
  const turns = ran.filter((n) => /^(building|milestone)/.test(n));
  const [house, other] = ["building: Test House", "milestone: something else"];
  expect(turns.slice(0, 5)).toEqual([house, house, other, house, other]);
});

test("work of its night doesn't go on into the day with a house to build: stopped, nothing counted against it", async () => {
  await startJob();
  slow = true; // (the shift goes on)
  bag = bag.filter((i) => i.name !== "dirt");
  let stopped = "";
  const { currentSignal } = await import(`${ROOT}/src/core/commandContext.ts`);
  const trip = (): any => ({
    name: "milestone: a mining trip", bucket: A.Bucket.Self,
    run: async () => {
      const signal = currentSignal();
      while (!signal.aborted) await sleep(2);
      stopped = String(signal.reason);
    },
  });
  const working = async (): Promise<void> => {
    for (let i = 0; i < 100 && A.currentTask()?.name !== "milestone: a mining trip"; i++) await sleep(2);
  };
  // Begun by day: it goes on
  A.propose(trip());
  await working();
  await C.considerNextStep();
  expect([A.currentTask()?.name, stopped]).toEqual(["milestone: a mining trip", ""]);
  // Begun at night, after it was hit
  await A.stopAll("test");
  stopped = "";
  fake.time = { timeOfDay: 15_000, age: 15_000, day: 3 };
  Day.noteAttacked();
  expect(Day.workingTime()).toBe(false);
  A.propose({ ...trip(), bucket: A.Bucket.Self });
  await working();
  A.propose({ name: "night: going to my shelter", bucket: A.Bucket.Idle, run: async () => {} }); // (waits behind it)
  fake.isSleeping = true; // (the night routine is seen to)
  await C.considerNextStep();
  expect([A.currentTask()?.name, stopped]).toEqual(["milestone: a mining trip", ""]);
  // Morning
  fake.isSleeping = false;
  fake.time = { timeOfDay: 23_500, age: 23_500, day: 3 };
  expect(Day.workingTime()).toBe(true);
  await C.considerNextStep();
  expect(stopped).toContain("the night is over");
  for (let i = 0; i < 200 && A.currentTask()?.name !== "building: Test House"; i++) {
    await C.considerNextStep();
    await sleep(5);
  }
  expect(A.currentTask()?.name).toBe("building: Test House");
  expect(A.pendingTasks().some((t: any) => t.name === "milestone: a mining trip")).toBe(false);
  await A.stopAll("test");
});

test("its harvest goes between two layers, never in the middle of one", async () => {
  await startJob();
  ripe = true;
  await shift();
  const at = (line: string): number[] => log.flatMap((l, i) => (l === line ? [i] : []));
  expect(at("harvest").length).toBe(2); // before layers 2 and 3 (none before the first)
  expect(at("harvest")[0]).toBeGreaterThan(at("put 0").at(-1)!);
  expect(at("harvest")[0]).toBeLessThan(at("put 1")[0]!);
  expect(at("harvest")[1]).toBeGreaterThan(at("put 1").at(-1)!);
  expect(at("harvest")[1]).toBeLessThan(at("put 2")[0]!);
  expect(B.inAShift()).toBe(false);
  // In a shift, it's told so
  await startJob();
  world.clear();
  slow = true;
  A.propose(B.buildingTask(() => true));
  for (let i = 0; i < 200 && !log.slice(-1)[0]?.startsWith("bring"); i++) await sleep(5);
  expect(B.inAShift()).toBe(true);
  // Called away in the middle of it: the same while it waits to go on
  let calledAway = true;
  A.propose({ name: "goToPlayer", bucket: A.Bucket.Owner, run: async () => { while (calledAway) await sleep(2); } });
  for (let i = 0; i < 200 && A.currentTask()?.name !== "goToPlayer"; i++) await sleep(5);
  expect([A.currentTask()?.name, B.inAShift()]).toEqual(["goToPlayer", true]);
  calledAway = false;
  for (let i = 0; i < 200 && A.currentTask()?.name !== "building: Test House"; i++) await sleep(5);
  expect(B.inAShift()).toBe(true);
  await A.stopAll("test");
  await settle();
  expect(B.inAShift()).toBe(false);
});

test("a painting is there when its entity is, not by the block", () => {
  const house = { width: 7, depth: 7, height: 5, cells: new Map([["1,1,1", { block: "painting", facing: "south" }]]) };
  expect(real["building/construct"].goneFrom(SITE, house, ["1,1,1"])).toEqual(["1,1,1"]);
  fake.entities = { 7: { name: "painting", position: new Vec3(SITE.x + 1, SITE.y + 1, SITE.z + 1) } };
  expect(real["building/construct"].goneFrom(SITE, house, ["1,1,1"])).toEqual([]);
  expect(real["building/construct"].stillToPlace(SITE, house, ["1,1,1"])).toEqual([]);
  fake.entities = {};
});

// In the test house: a barrel and a bed on its floor, and a poppy on a planter of soil
const THINGS = {
  description: "A bed and a barrel.",
  key: [["B", "barrel", "south"], ["b", "white_bed", "north"], ["d", "dirt", null], ["f", "poppy", null]].map(([symbol, block, facing]) => ({ symbol, block, facing, half: null, axis: null })),
  layers: [Array(7).fill("......."), [".......", ".......", "..B....", "...d...", "....b..", ".......", "......."], [".......", ".......", ".......", "...f...", ".......", ".......", "......."], ...Array(2).fill(Array(7).fill("......."))],
};

test("first the building, layer by layer, then what goes in it, layer by layer", async () => {
  await startJob({ furnishing: THINGS });
  await shift();
  const puts = log.filter((l) => l.startsWith("put")).map((l) => l.slice(4));
  expect(puts).toEqual([...Array(49).fill("0"), ...Array(7).fill("1"), ...Array(6).fill("2"), "1", "1", "2", "1"]); // (its bed last)
  expect(log.filter((l) => l.startsWith("bring")).slice(-3).join()).toMatch(/1 (barrel|dirt).*bring 1 poppy,bring 1 bed/);
  expect(said.some((m) => m.includes('walls and the roof of "Test House" stand'))).toBe(true);
  expect(P.getPlaces("house")[0].details.furnishing).toEqual(THINGS);
});

test("torches go up all round it once its walls and its roof stand, before what goes in it; a finished one's are put back", async () => {
  dark = [{ x: 26, y: 64, z: 26 }, { x: 40, y: 64, z: 26 }];
  const key = [["t", "oak_fence"]].map(([symbol, block]) => ({ symbol, block, facing: null, half: null, axis: null }));
  await startJob({ furnishing: { description: "", key, layers: [DESIGN.layers[0]!.map(() => "......."), [".......", ".t.....", ...Array(5).fill(".......")], ...Array(3).fill(Array(7).fill("......."))] } });
  await shift();
  const lit = log.indexOf("lit 2");
  expect(log.slice(0, lit).filter((l) => l.startsWith("put")).length).toBe(PIECES);
  expect(log.slice(lit).filter((l) => l.startsWith("put")).length).toBe(1);
  expect(log.filter((l) => l.startsWith("lit")).length).toBe(1);
  expect(P.getPlaces("house").length).toBe(1);
  // One's gone
  B.resetBuilding(0);
  log.length = 0;
  dark = [{ x: 26, y: 64, z: 26 }];
  const task = B.buildingTask(() => true);
  expect(task?.name).toBe("building: lighting the ground round Test House");
  A.propose(task);
  await settle();
  expect(log).toContain("lit 1");
});

test("what's made of wool goes in last, after everything else", () => {
  const key = [["c", "white_carpet"], ["t", "oak_fence"], ["s", "oak_slab"]].map(([symbol, block]) => ({ symbol, block, facing: null, half: block === "oak_slab" ? "bottom" : null, axis: null }));
  const furnishing = { description: "", key, layers: [DESIGN.layers[0]!.map(() => "......."), [".......", "ct.....", ...Array(5).fill(".......")], [".......", ".s.....", ...Array(5).fill(".......")], ...Array(2).fill(Array(7).fill("......."))] };
  const whole = B.wholeOf({ design: DESIGN, furnishing });
  expect(whole.layers.slice(whole.walls)).toEqual([["1,1,1"], ["1,2,1"], ["0,1,1"]]);
});

test("what its furniture takes that can't be had is left out, and nothing in the building is changed for it", async () => {
  await startJob({ furnishing: THINGS });
  cantGet.add("barrel");
  for (let i = 0; i < 4 && P.getMemory().building; i++) await shift();
  const [house] = P.getPlaces("house");
  expect([house.details.swaps, house.details.skipped]).toEqual([{}, ["2,1,2"]]);
  expect(inPlace()).toBe(PIECES);
  expect(said.some((m) => m.includes("I can't get barrel for my house, so it does without"))).toBe(true);
});

test("a garden's soil and paths go in the ground, whatever was filled in there; mended, nothing that's there goes for them", async () => {
  // The last row of the floor is left as ground, with a path and soil laid in it
  const design = { ...DESIGN, layers: [[...Array(6).fill("#######"), "......."], ...DESIGN.layers.slice(1)] };
  const key = [["t", "tuff"], ["d", "dirt"], ["f", "poppy"]].map(([symbol, block]) => ({ symbol, block, facing: null, half: null, axis: null }));
  const garden = { description: "A garden.", key, layers: [[...Array(6).fill("......."), "ttd...."], [...Array(6).fill("......."), "..f...."], ...Array(3).fill(Array(7).fill("......."))] };
  const at = (x: number, y: number): string => keyOf(Build.worldOf(SITE, { x, y, z: 6 }));
  world.set(at(1, 0), "cobblestone"); // its own filling; the rest is grass
  for (const [c, piece] of D.readDesign(design, () => true).house.cells as Map<string, any>) world.set(keyOf(Build.worldOf(SITE, D.cellOf(c))), piece.block);
  await startJob({ design, furnishing: garden, renewing: true, was: {} });
  A.propose(B.buildingTask(() => true));
  await settle();
  expect([world.get(at(0, 0)), world.get(at(1, 0)), world.get(at(2, 1))]).toEqual(["tuff", "tuff", "poppy"]);
  expect(log.filter((l) => l.startsWith("put"))).toEqual(["put 0", "put 0", "put 1"]); // (grass is soil already)
  // Mending leaves what's in its place now
  const whole = (laying: boolean): any => B.wholeOf({ design, furnishing: garden, laying }).house;
  world.set(at(0, 0), "stone");
  expect(real["building/construct"].goneFrom(SITE, whole(false), ["0,0,6"])).toEqual([]);
  expect(real["building/construct"].goneFrom(SITE, whole(true), ["0,0,6"])).toEqual(["0,0,6"]);
  world.set(at(0, 0), "oak_planks"); // someone's
  expect(real["building/construct"].goneFrom(SITE, whole(true), ["0,0,6"])).toEqual([]);
});

test("a building that stands with no plan for its furniture waits for it, and the rest of its life goes on", async () => {
  await startJob({ furnishing: undefined });
  await shift();
  expect(inPlace()).toBe(PIECES);
  expect(P.getMemory().building).toBeDefined(); // not finished
  expect(P.getPlaces("house")).toEqual([]);
  expect(said.some((m) => m.includes("waiting for the plan of its furniture"))).toBe(true);
  expect([B.buildingTask(() => true), B.buildingFirst()]).toEqual([null, false]); // (no money in the tests: nothing is asked)
  // It comes: on with it
  await P.updateMemory({ building: { ...P.getMemory().building, furnishing: THINGS } });
  await shift();
  expect(P.getPlaces("house").length).toBe(1);
  expect([...world.values()]).toContain("poppy");
});

test("it moves into the house it finished: in by the door, its bed its own, and it's its main home from then on", async () => {
  const { myHouse, inMyHouse } = await import(`${ROOT}/src/building/myHouse.ts`);
  const { loadBed, saveBed } = await import(`${ROOT}/src/core/session.ts`);
  let works = false;
  await swap("commands/Sleep", { sleepAt: async (bed: any) => (works ? saveBed({ ...bed.position, dimension: "overworld", at: 1 }) : undefined) });
  await saveBed(null);
  await startJob({ furnishing: THINGS });
  await shift();
  expect(myHouse()).toBeNull();
  const move = async (): Promise<void> => {
    const task = B.buildingTask(() => true);
    expect(task?.name).toBe("building: moving into Test House");
    A.propose(task);
    await settle();
  };
  // The bed isn't its spawn point: not its home yet, and no second try that day
  log.length = 0;
  await move();
  expect([myHouse(), log.includes("inside")]).toEqual([null, true]);
  expect(B.buildingTask(() => true)).toBeNull();
  works = true;
  await P.updateMemory({ dayCount: { day: 21 } });
  await move();
  expect(loadBed()).toMatchObject({ x: SITE.x + 4, y: SITE.y + 1, z: SITE.z + 4 });
  expect([myHouse()?.name, inMyHouse({ x: SITE.x + 3, y: SITE.y + 1, z: SITE.z + 3 }), inMyHouse({ x: SITE.x + 9, y: SITE.y + 1, z: SITE.z })]).toEqual(["Test House", true, false]);
  expect(said.some((m) => m.includes("it's my main home now"))).toBe(true);
  B.resetBuilding();
  expect(B.buildingTask(() => true)).toBeNull(); // once
  const { placeLines } = await import(`${ROOT}/src/skills/whereThings.ts`);
  expect(placeLines()[0]).toContain('my main home, the house "Test House"');
  // Where it spends the night: there from outside, not from its shelter
  const H = await import(`${ROOT}/src/building/home.ts`);
  fake.entity.position = new Vec3(SITE.x + 20, 64, SITE.z);
  expect(await H.nightInHouse()).toBe(true);
  fake.entity.position = new Vec3(0.5, 64, 0.5);
  expect(await H.nightInHouse()).toBe(false);
  await saveBed(null);
});

test("its home is brought up to date by the plan it keeps: only old windows and lights change, what was changed by hand stays", async () => {
  // As it was: a window of walls, a chest, and two lanterns on the floor
  const symbols = [["#", "cobblestone"], ["p", "oak_planks"], ["w", "cobblestone_wall"], ["C", "barrel", "south"], ["L", "lantern", null, "bottom"]];
  const key = (more: any[] = []): any[] => [...symbols, ...more].map(([symbol, block, facing, half]) => ({ symbol, block, facing: facing ?? null, half: half ?? null, axis: null }));
  const layers = [Array(7).fill("#######"), ["pwwpwpp", "......L", "C......", ...Array(3).fill("......."), "L......"], ["ppppppp", ...Array(6).fill(".......")], ...Array(2).fill(Array(7).fill("......."))];
  const old = { width: 7, depth: 7, height: 5, name: "Old House", description: "Old.", key: key(), layers };
  const walls = ["1,1,0", "2,1,0", "4,1,0"];
  const was = { ...Object.fromEntries(walls.map((c) => [c, "cobblestone_wall"])), "6,1,1": "lantern", "0,1,6": "lantern" };
  const design = { ...old, key: key([["f", "oak_fence"]]), layers: layers.map((rows: string[]) => rows.map((r) => r.replace(/w/g, "f").replace(/L/g, "."))) };
  // A new light in the first one's corner only, hung from the planks over it
  const furnishing = { description: "More.", key: key([["h", "torch"]]).slice(-1), layers: [layers[0].map(() => "......."), [".......", ".......", "......h", ...Array(4).fill(".......")], ...Array(3).fill(Array(7).fill("......."))] };
  for (const [c, piece] of D.readDesign(old, () => true).house.cells as Map<string, any>) world.set(keyOf(Build.worldOf(SITE, D.cellOf(c))), piece.block);
  const spotOf = (c: string): string => keyOf(Build.worldOf(SITE, D.cellOf(c)));
  world.set(spotOf("2,1,0"), "acacia_fence"); // changed by hand
  world.set(spotOf("3,2,0"), "bookshelf");
  await P.addPlace({ kind: "house", name: "Old House", ...SITE, details: { width: 7, depth: 7, height: 5, home: true, wood: "oak", design: old, swaps: {}, skipped: [], renewal: { design, furnishing, was } } });
  const task = B.buildingTask(() => true);
  expect(task?.name).toBe("building: renewing Old House");
  A.propose(task);
  await settle();
  for (let i = 0; i < 3 && P.getMemory().building; i++) {
    A.propose(B.buildingTask(() => true));
    await settle();
  }
  expect(["1,1,0", "2,1,0", "4,1,0", "3,2,0", "0,1,2"].map((c) => world.get(spotOf(c)))).toEqual(["oak_fence", "acacia_fence", "oak_fence", "bookshelf", "barrel"]);
  // Its windows first, then what goes in it, then the old light near the new one
  expect(log.filter((l) => /^(put|out)/.test(l))).toEqual(["put 1", "put 1", "put 1", "out 6,1,1"]);
  expect([world.get(spotOf("6,1,2")), world.get(spotOf("0,1,6"))]).toEqual(["torch", "lantern"]); // (none near that one)
  const [house] = P.getPlaces("house");
  expect([P.getPlaces("house").length, house.details.home, house.details.furnishing, house.details.design, house.details.renewal]).toEqual([1, true, furnishing, design, undefined]);
  expect(P.getMemory().building).toBeUndefined();
  expect(B.buildingTask(() => true)).toBeNull(); // once
  expect(said.some((m) => m.includes('"Old House" is up to date'))).toBe(true);
});

/** Its house, finished; then a minute later. */
const finished = async (): Promise<void> => {
  await startJob();
  await shift();
  expect(P.getPlaces("house").length).toBe(1);
  B.resetBuilding(0);
  log.length = 0;
  said.length = 0;
};
const spot = (x: number, y: number, z = 0): string => `${SITE.x + x},${SITE.y + y},${SITE.z + z}`;
const mend = async (): Promise<void> => {
  const task = B.buildingTask(() => true);
  expect(task?.name).toBe("building: mending Test House");
  A.propose(task);
  await settle();
};

test("a hole in its finished house is mended from its saved plan; what someone put there since is left alone", async () => {
  await finished();
  expect(B.buildingTask(() => true)).toBeNull(); // whole
  B.resetBuilding(0);
  for (const s of [spot(2, 1), spot(3, 1), spot(1, 2)]) world.delete(s); // two planks and a pane
  world.set(spot(5, 1), "bookshelf"); // put there instead of a plank
  await mend();
  expect([world.get(spot(2, 1)), world.get(spot(3, 1)), world.get(spot(1, 2))]).toEqual(["oak_planks", "oak_planks", "glass_pane"]);
  expect(world.get(spot(5, 1))).toBe("bookshelf");
  expect(log.filter((l) => l.startsWith("put"))).toEqual(["put 1", "put 1", "put 2"]); // layer by layer, nothing else
  expect(said.some((m) => m.includes("is gone (3 blocks): I'm putting it back"))).toBe(true);
  expect(said.some((m) => m.includes("is whole again: I put back 3 blocks"))).toBe(true);
  expect(P.getMemory().building).toBeUndefined();
  const [house] = P.getPlaces("house");
  expect([P.getPlaces("house").length, house.details.swaps, house.details.skipped, house.details.wood]).toEqual([1, {}, [], "oak"]);
  expect(P.getMemory().houseDays.done).toBe(20); // it isn't a new one
});

test("what it can't get to mend with waits for another day, and nothing is changed for something else", async () => {
  await finished();
  world.delete(spot(1, 2));
  world.delete(spot(2, 1));
  cantGet.add("glass_pane");
  await mend();
  for (let i = 0; i < 4 && P.getMemory().building; i++) {
    A.propose(B.buildingTask(() => true));
    await settle();
  }
  expect([world.get(spot(2, 1)), world.get(spot(1, 2))]).toEqual(["oak_planks", undefined]);
  expect([...world.values()]).not.toContain("oak_fence");
  expect([P.getMemory().building, P.getPlaces("house")[0].details.swaps, P.getPlaces("house")[0].details.skipped]).toEqual([undefined, {}, []]);
  expect(said.some((m) => m.includes("1 of its blocks have to wait"))).toBe(true);
  // Not again today, but tomorrow
  const now = Date.now;
  Date.now = () => now() + 120_000;
  try {
    expect(B.buildingTask(() => true)).toBeNull();
    await P.updateMemory({ dayCount: { day: 21 } });
    Date.now = () => now() + 240_000;
    expect(B.buildingTask(() => true)?.name).toBe("building: mending Test House");
  } finally {
    Date.now = now;
  }
});

test("a house that's mostly gone was taken down: it's not put up again", async () => {
  await finished();
  for (let x = 0; x < 7; x++) for (let z = 0; z < 7; z++) world.set(spot(x, 0, z), "air");
  expect(B.buildingTask(() => true)).toBeNull();
});

test("what a house needs smelted goes to its furnace, the last step that can be done first", async () => {
  await startJob();
  expect(B.smeltForHouse((i: string) => (i === "sand" ? 30 : 0))).toEqual({ input: "sand", output: "glass", count: 6 });
  expect(B.smeltForHouse(() => 0)).toBeNull();
  await P.updateMemory({ building: undefined });
  expect(B.smeltForHouse(() => 99)).toBeNull();
});

test("shifts take turns with its plan, after its chores, and wait for whatever's running", async () => {
  await startJob();
  smelting = new Set(["cobblestone", "oak_planks", "glass_pane"]); // nothing to place: short shifts
  bag = bag.filter((i) => i.name !== "dirt"); // (nothing to put away at home)
  const ran: string[] = [];
  A.onTaskStart((t: any) => ran.push(t.name));
  M.MILESTONES.push({ id: "x", title: "something else", tier: 2, done: () => false, achieve: async () => fail("partial", "some") });
  for (let i = 0; i < 4; i++) {
    await C.considerNextStep();
    await settle();
  }
  // (the next one may start by itself before the last is looked at)
  const turns = ran.filter((n) => /^(building|milestone)/.test(n));
  expect(turns.length).toBeGreaterThanOrEqual(4);
  expect(turns).toEqual(turns.map((_, i) => (i % 2 === 0 ? "building: Test House" : "milestone: something else")));
  // Told to stay: it stops
  await C.setAutonomy(false);
  const before = ran.length;
  await C.considerNextStep();
  await settle();
  expect(ran.length).toBe(before);
});
