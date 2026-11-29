// Chores rise the longer they wait: low, normal after 5 game days, high
// after 10, and low again once done. A raised one gets a turn (one a game
// day), never over what comes first, and gets what it needs when it's high.
import { EventEmitter } from "node:events";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { Vec3 } from "vec3";
import { useFakeBot } from "./fakeBody";

const ROOT = `${import.meta.dir}/..`;
const registry = require(`${ROOT}/node_modules/prismarine-registry`)("1.20.4");
let bag: Array<{ name: string; count: number }> = [];
const said: string[] = [];
const fake: any = Object.assign(new EventEmitter(), {
  registry, version: "1.20.4", health: 20, food: 20,
  game: { dimension: "overworld" },
  entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, metadata: [] },
  entities: {}, players: {}, isSleeping: false,
  time: { timeOfDay: 1000, age: 1000, day: 1 },
  inventory: { items: () => bag, emptySlotCount: () => 20, slots: [] },
  stopDigging: () => {}, clearControlStates: () => {},
  pathfinder: { goal: null, setGoal: () => {}, isMoving: () => false },
  blockAt: () => null, findBlocks: () => [],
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
const C = await import(`${ROOT}/src/skills/curriculum.ts`);
const T = await import(`${ROOT}/src/skills/choreTurns.ts`);
const D = await import(`${ROOT}/src/core/daylight.ts`);
const { resetChores } = await import(`${ROOT}/src/core/chores.ts`);
const { isCommandCancelled } = await import(`${ROOT}/src/core/commandContext.ts`);
let homeWorks = true;
await swap("actions/building", { enterShelter: async () => (homeWorks ? (fake.entity.position = new Vec3(0.5, 64, 0.5), ok()) : fail("unreachable", "no way home")) });

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const settle = async (): Promise<void> => {
  for (let i = 0; i < 300 && (A.currentTask() || A.pendingTasks().length > 0); i++) await sleep(5);
};
const CHORES = [...T.CHORES];
const MILESTONES = [...M.MILESTONES];
let work: Record<string, number | null> = {};
let runs: string[] = [];
/** A chore with `work[id]` left; each run does `does` of it. */
const chore = (id: string, over: object = {}, does = 8): any => ({
  id, title: `the ${id}`, batch: 8,
  left: () => work[id] ?? null,
  run: async () => {
    runs.push(id);
    work[id] = Math.max(0, work[id]! - does);
    return ok();
  },
  ...over,
});
const waits = (): any => P.getMemory().choreWaits;
const today = (day: number): Promise<void> => P.updateMemory({ dayCount: { day } });
const waited = (ids: Record<string, number>, day = 20): Promise<void> =>
  P.updateMemory({ dayCount: { day }, choreWaits: Object.fromEntries(Object.entries(ids).map(([id, n]) => [id, { day, waited: n, left: work[id] ?? 0 }])) });
const plan = (...status: string[]): Promise<void> =>
  P.updateMemory({ plan: status.length === 0 ? undefined : { madeAt: 1, day: 20, narrative: "", steps: status.map((s) => ({ goal: "homeChores", args: {}, why: "", status: s })) } });
const next = async (): Promise<void> => {
  T.resetChoreLooks();
  await C.considerNextStep();
  await settle();
};

const log = console.log;
beforeEach(async () => {
  useFakeBot(fake);
  A.resetArbiter();
  resetChores();
  C.resetCurriculum();
  M.MILESTONES.splice(0); // its first day is done, and nothing else to do
  work = { walls: 40, lights: 20 };
  runs = [];
  said.length = 0;
  homeWorks = true;
  bag = [{ name: "stone_pickaxe", count: 1 }, { name: "bread", count: 20 }];
  T.CHORES.splice(0, T.CHORES.length, chore("walls"), chore("lights"));
  Object.assign(fake, { health: 20, time: { timeOfDay: 1000, age: 1000, day: 1 } });
  fake.entity.position = new Vec3(0.5, 64, 0.5);
  await P.updateMemory({ autonomy: { on: true, since: 1 }, milestones: undefined, places: [], chests: [], plan: undefined, choreWaits: undefined, choreTurn: undefined, dayCount: { day: 20 }, stumps: undefined });
  await P.addPlace({ kind: "basement", name: "shelter", x: 0, y: 64, z: 0, details: {} });
  console.log = () => {};
});
afterAll(async () => {
  console.log = log;
  A.resetArbiter();
  T.CHORES.splice(0, T.CHORES.length, ...CHORES);
  M.MILESTONES.splice(0, M.MILESTONES.length, ...MILESTONES);
  for (const [path, was] of Object.entries(real)) mock.module(`${ROOT}/src/${path}.ts`, () => was);
  await P.updateMemory({ autonomy: undefined, places: [], plan: undefined, choreWaits: undefined, choreTurn: undefined, dayCount: undefined, stumps: undefined });
});

// --- The rules ---

test("a chore rises a level every 5 days it waits", () => {
  expect(T.RAISE_AFTER).toBe(5);
  expect([0, 4, 5, 9, 10, 40].map(T.levelOf)).toEqual(["low", "low", "normal", "normal", "high", "high"]);
});

test("only days with work left count, seen or as last seen; once a day, however often it looks", () => {
  let w = T.afterLook(undefined, 1, 10, 8).wait;
  expect(w).toEqual({ day: 1, waited: 0, left: 10 });
  w = T.afterLook(w, 1, 10, 8).wait;
  expect(w.waited).toBe(0);
  w = T.afterLook(w, 2, 10, 8).wait;
  w = T.afterLook(w, 2, null, 8).wait;
  expect(w.waited).toBe(1);
  w = T.afterLook(w, 3, null, 8).wait; // out of sight: there was work left
  expect(w.waited).toBe(2);
  // Nothing to do: nothing to wait for; never seen yet: neither
  expect(T.afterLook({ day: 1, waited: 0, left: 0 }, 2, 0, 8).wait.waited).toBe(0);
  expect(T.afterLook({ day: 1, waited: 0 }, 2, null, 8).wait.waited).toBe(0);
});

test("done is all of it or a useful part, however it got done, and a bit at a time too; less isn't", () => {
  const w = { day: 5, waited: 7, left: 40, tried: 4, failed: true };
  expect(T.afterLook(w, 5, 32, 8)).toEqual({ wait: { day: 5, waited: 0, left: 32 }, done: true });
  expect(T.afterLook({ ...w, left: 3 }, 5, 0, 8).done).toBe(true);
  const some = T.afterLook(w, 5, 35, 8);
  expect([some.done, some.wait.waited, some.wait.failed]).toEqual([false, 7, true]);
  expect(T.afterLook(some.wait, 6, 32, 8).done).toBe(true);
  // More work turned up: that's not done, and it counts from there
  expect(T.afterLook(w, 5, 60, 8).wait).toEqual({ ...w, left: 60 });
  // Out of sight is never done
  expect(T.afterLook(w, 5, null, 8).done).toBe(false);
});

test("whose turn: high any time, normal only between plans, low never; the longest wait first, after the ones that didn't just fail", () => {
  const c = (id: string, n: number, over: object = {}, missing = false): any => ({ id, wait: { day: 20, waited: n, left: 5, ...over }, missing });
  expect(T.whoseTurn([c("a", 4), c("b", 9)], 20, false)).toBeNull();
  expect(T.whoseTurn([c("a", 4), c("b", 9)], 20, true)).toBe("b");
  expect(T.whoseTurn([c("a", 6), c("b", 12), c("c", 11)], 20, true)).toBe("b");
  expect(T.whoseTurn([c("a", 30, { failed: true, tried: 19 }), c("b", 10)], 20, false)).toBe("b");
  expect(T.whoseTurn([c("a", 30, { failed: true, tried: 19 })], 20, false)).toBe("a");
  expect(T.whoseTurn([c("a", 30, { tried: 20 })], 20, false)).toBeNull();
  expect(T.whoseTurn([c("a", 30, { left: 0 })], 20, true)).toBeNull();
  // What it's made with missing: only a high one goes (and gets it)
  expect(T.whoseTurn([c("a", 9, {}, true), c("b", 6)], 20, true)).toBe("b");
  expect(T.whoseTurn([c("a", 10, {}, true)], 20, false)).toBe("a");
});

// --- Their turns ---

test("day by day: it says when one rises, between plans the first one goes, and it's low again; its wait is kept with the world", async () => {
  await plan("pending");
  T.CHORES.splice(1);
  for (let day = 20; day <= 25; day++) {
    await today(day);
    T.resetChoreLooks();
    await T.lookAtChores();
  }
  expect(waits().walls).toEqual({ day: 25, waited: 5, left: 40 });
  expect(said).toEqual(["The walls: waited 5 days, normal priority now."]);
  await next();
  expect(runs).toEqual([]); // the plan has a step left
  await plan("done");
  await next();
  expect(runs).toEqual(["walls"]);
  expect(waits().walls).toEqual({ day: 25, waited: 0, left: 32 });
  expect(said.at(-1)).toContain("low priority again");
});

test("its life counts the waits by itself, busy or not", async () => {
  let busy = true;
  A.propose({ name: "plan: something", bucket: 5, run: async () => { while (busy) await sleep(5); } });
  await C.considerNextStep();
  await today(21);
  T.resetChoreLooks();
  await C.considerNextStep();
  expect([waits().walls.waited, waits().lights.waited]).toEqual([1, 1]);
  busy = false;
  await settle();
});

test("something of its first day to put right holds the turns up, never the count", async () => {
  await P.updateMemory({ milestones: { tier1: 1 } });
  M.MILESTONES.push({ id: "x", title: "x", tier: 1, optional: true, done: () => false, achieve: async () => ok() });
  await waited({ walls: 10 });
  await today(21);
  T.resetChoreLooks();
  await T.lookAtChores();
  expect(waits().walls.waited).toBe(11);
  expect(T.choreTurn(true, () => true)).toBeNull();
});

test("a high one goes before the plan's next step; only one a game day", async () => {
  await plan("pending");
  await waited({ walls: 10, lights: 12 });
  await next();
  expect(runs).toEqual(["lights"]);
  await next();
  expect(runs).toEqual(["lights"]);
  await today(21);
  await next();
  expect(runs).toEqual(["lights", "walls"]);
});

test("one that comes to nothing keeps its level, and lets the others go first", async () => {
  T.CHORES.splice(0, 2, chore("walls", {}, 2), chore("lights"));
  await waited({ walls: 15, lights: 10 });
  await next();
  expect([runs.join(), waits().walls.waited, waits().walls.failed]).toEqual(["walls", 15, true]);
  expect(said.at(-1)).toContain("try again another day");
  for (const day of [21, 22]) {
    await today(day);
    await next();
  }
  expect(runs).toEqual(["walls", "lights", "walls"]);
});

test("high and short of something: it gets that first; when it can't, it says what's missing and keeps its level", async () => {
  let coal = 40;
  const got: number[] = [];
  const needs = { missing: () => (coal < 64 ? `${coal} of 64 coal` : null), get: async () => (got.push(coal), (coal += 12), fail("partial", "some coal")) };
  T.CHORES.splice(0, 2, chore("walls", needs));
  await waited({ walls: 9 });
  await next();
  expect([got, runs]).toEqual([[], []]); // normal: it waits for it
  await waited({ walls: 10 });
  await next();
  expect([got, runs, waits().walls.waited]).toEqual([[40], [], 10]);
  expect(said.some((m) => m.includes("need more first (40 of 64 coal)"))).toBe(true);
  expect(said.at(-1)).toContain("still missing: 52 of 64 coal");
  await today(21);
  await next();
  expect([got, runs, waits().walls.waited]).toEqual([[40, 52], ["walls"], 0]);
});

test("what comes first stays first: its first day, food, health, a pickaxe, a home, a night it was attacked, the other dimensions", async () => {
  await waited({ walls: 30 });
  const turn = (): any => T.choreTurn(true, () => true);
  expect(turn()?.name).toBe("chore: the walls");
  expect(turn()?.bucket).toBe(5);
  const held = async (on: () => unknown, off: () => unknown): Promise<void> => {
    await on();
    expect(turn()).toBeNull();
    await off();
    expect(turn()).not.toBeNull();
  };
  const tools = bag;
  await held(() => (bag = [{ name: "bread", count: 20 }]), () => (bag = tools));
  await held(() => (bag = [{ name: "stone_pickaxe", count: 1 }]), () => (bag = tools));
  await held(() => (fake.health = 8), () => (fake.health = 20));
  await held(() => (fake.game.dimension = "the_nether"), () => (fake.game.dimension = "overworld"));
  await held(() => M.MILESTONES.push({ id: "x", title: "x", tier: 1, done: () => false, achieve: async () => ok() }), () => M.MILESTONES.splice(0));
  await held(() => P.updateMemory({ places: [] }), () => P.addPlace({ kind: "basement", name: "shelter", x: 0, y: 64, z: 0, details: {} }));
  await held(() => ((fake.time = { timeOfDay: 15000, age: 1, day: 3 }), D.noteAttacked()), () => (fake.time = { timeOfDay: 1000, age: 1, day: 4 }));
  // By night too, until it's attacked
  fake.time = { timeOfDay: 15000, age: 1, day: 5 };
  expect(turn()).not.toBeNull();
});

test("it waits for what's running; an order cuts in and it goes on afterwards, said once; told to stay, it stops", async () => {
  T.CHORES.splice(0, 2, chore("walls", {
    run: async () => {
      runs.push("walls");
      for (let i = 0; i < 12 && !isCommandCancelled(); i++) await sleep(10);
      if (!isCommandCancelled()) work["walls"] = 0;
      return ok();
    },
  }));
  await waited({ walls: 10 });
  let busy = true;
  A.propose({ name: "plan: something", bucket: 5, run: async () => { while (busy) await sleep(5); } });
  await sleep(20);
  await C.considerNextStep();
  expect([runs, A.pendingTasks()]).toEqual([[], []]);
  busy = false;
  await settle();
  await C.considerNextStep();
  await sleep(40);
  A.propose({ name: "come here", bucket: 2, run: async () => void runs.push("order") });
  await settle();
  expect(runs).toEqual(["walls", "order", "walls"]);
  expect(waits().walls.waited).toBe(0);
  expect(said.filter((m) => m.includes("that's next")).length).toBe(1);

  work["walls"] = 40;
  await waited({ walls: 10 });
  await P.updateMemory({ choreTurn: undefined });
  await C.considerNextStep();
  await sleep(40);
  await C.setAutonomy(false);
  expect(A.currentTask()).toBeNull();
  expect(waits().walls.waited).toBe(10);
});

test("seen from home there's nothing to do after all, or part is done already: another one may have the day's turn", async () => {
  work["walls"] = null; // out of sight from where it is
  fake.entity.position = new Vec3(200.5, 64, 0.5);
  await P.updateMemory({ dayCount: { day: 20 }, choreWaits: { walls: { day: 20, waited: 12, left: 40 }, lights: { day: 20, waited: 11, left: 20 } } });
  T.CHORES[0].left = () => (fake.entity.position.x > 100 ? null : 30);
  await next();
  expect(runs).toEqual([]);
  expect(waits().walls).toEqual({ day: 20, waited: 0, left: 30 }); // (what's left is still known)
  await next();
  expect(runs).toEqual(["lights"]);
});

test("no way home: it's put off, and nothing is done from where it stands", async () => {
  fake.entity.position = new Vec3(200.5, 64, 0.5);
  homeWorks = false;
  await waited({ walls: 12 });
  await next();
  expect([runs, waits().walls.waited]).toEqual([[], 12]);
  expect(said.at(-1)).toContain("couldn't get home");
});

test("a chore that can't be looked at (an error) never holds its life up", async () => {
  T.CHORES[0].left = () => {
    throw new Error("broken");
  };
  await waited({ lights: 10 });
  await next();
  expect(runs).toEqual(["lights"]);
});

// --- The real chores ---

test("the chores: fields, walls, both wider lights, the bridge, the clearing and replanting; never paving", () => {
  expect(CHORES.map((c: any) => c.id)).toEqual(["more_fields", "stone_shelter", "lit_home_2", "lit_home_3", "bridge", "clearing", "replanting"]);
  // Out of sight, what needs to be seen says it can't tell
  for (const id of ["stone_shelter", "lit_home_2", "lit_home_3", "clearing"]) expect([id, CHORES.find((c: any) => c.id === id).left()]).toEqual([id, null]);
});

test("what they're short of, from all its chests and its bag", async () => {
  const missing = (id: string): string | null => CHORES.find((c: any) => c.id === id).missing();
  const store = (contents: object): Promise<void> => P.updateMemory({ chests: [{ x: 5, y: 64, z: 5, dimension: "overworld", contents, seenAt: 1, own: true }] });
  await store({ coal: 30 });
  bag.push({ name: "coal", count: 10 });
  expect(missing("stone_shelter")).toBe("40 of 64 coal");
  await store({ coal: 60 });
  expect(missing("stone_shelter")).toContain("smooth stone");
  await store({ smooth_stone: 1 });
  expect(missing("stone_shelter")).toBeNull(); // putting it in takes no coal
  await store({ wheat_seeds: 45 });
  expect(missing("more_fields")).toBe("45 of 80 seeds");
  await store({ wheat_seeds: 80 });
  expect(missing("more_fields")).toBeNull();
  expect(missing("replanting")).toBe("a sapling");
  await store({ acacia_sapling: 1 });
  expect(missing("replanting")).toBeNull();
  bag = [];
  await store({});
  await P.updateMemory({ choreWaits: { lit_home_2: { day: 1, waited: 10, left: 12 } } });
  expect(missing("lit_home_2")).toBe("0 of 4 torches");
  await store({ coal: 1 });
  expect(missing("lit_home_2")).toBeNull();
});

test("a field out of sight doesn't count as bare", async () => {
  const { nextFieldShort } = await import(`${ROOT}/src/skills/farm.ts`);
  await P.addPlace({ kind: "farm", name: "my farm", x: 30, y: 64, z: 0, details: { seed: "wheat_seeds", half: 4, reserve: 4 } });
  expect(nextFieldShort(() => 90)).toEqual({ bare: 0, seeds: 90, want: 80 });
  fake.blockAt = (p: any) => ({ name: "air", boundingBox: "empty", position: p });
  expect(nextFieldShort(() => 90).bare).toBeGreaterThan(50);
  fake.blockAt = () => null;
});
