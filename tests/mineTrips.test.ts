// A trip starts from a known place in the mine, is watched from there, and a
// lost one ends as a failure. Where it is goes by the rock over it.
import { afterAll, beforeEach, expect, mock, setSystemTime, test } from "bun:test";
import { Vec3 } from "vec3";
import { arriveAt, useFakeBot } from "./fakeBody";

const ROOT = `${import.meta.dir}/..`;
const START = { x: 0, y: 100, z: 0 };
// The ground's height: home on a hill, a valley lower than the mine's top to the south
const ground = (z: number): number => (z > 20 ? 75 : 104);
const air = new Set<string>();
const key = (p: any): string => `(${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)})`;
const blockAt = (p: any) => (air.has(key(p)) || Math.floor(p.y) > ground(Math.floor(p.z)) ? { name: "air", boundingBox: "empty", position: p } : { name: "stone", boundingBox: "block", position: p, canHarvest: () => false });
const walks: any[] = [];
const fake: any = {
  entity: { position: new Vec3(0.5, 101, 0.5) },
  entities: {},
  game: { dimension: "overworld" },
  health: 20,
  inventory: { items: () => Object.entries(bag).filter(([, n]) => n > 0).map(([name, count]) => ({ name, count })), emptySlotCount: () => 30 },
  registry: require(`${ROOT}/node_modules/prismarine-registry`)("1.20.4"),
  version: "1.20.4",
  recipesAll: () => [], recipesFor: () => [], findBlocks: () => [],
  player: { ping: 5 },
  blockAt,
  on() {}, off() {}, once() {}, removeListener() {}, chat() {}, whisper() {},
  clearControlStates() {}, stopDigging() {}, setControlState() {},
  pathfinder: { goal: null, movements: {}, isMoving: () => false, setGoal() {}, goto: async (g: any) => {
    walks.push(g);
    throw new Error("No path to the goal!");
  } },
};
useFakeBot(fake);
// Its chests: one on the 2nd floor with little in it, and home's, deepslate in one
type Chest = { at: any; holds: Record<string, number> };
let chests: Chest[] = [];
const picked: { y: number; from: any }[] = [];
let bag: Record<string, number> = {};
const storage = { ...(await import(`${ROOT}/src/actions/storage.ts`)) };
mock.module(`${ROOT}/src/actions/storage.ts`, () => ({
  ...storage,
  ownChestsWith: (holding: any) => chests.filter((c) => holding(c.holds)).map((c) => c.at),
  chooseChest: async (holding: any, _own: boolean, skip: any[] = []) => {
    const here = fake.entity.position;
    const c = chests.filter((c) => holding(c.holds) && !skip.some((s) => s.equals(c.at)) && c.at.distanceTo(here) <= 96).sort((a, b) => a.at.distanceTo(here) - b.at.distanceTo(here))[0];
    if (c) picked.push({ y: here.y, from: c.at });
    return c ? { position: c.at } : null;
  },
  takeItems: async ([{ name, count }]: any, _own: boolean, from: any) => {
    const c = chests.find((c) => c.at.equals(from.position))!;
    const n = Math.min(count, c.holds[name] ?? 0);
    c.holds[name] = (c.holds[name] ?? 0) - n;
    bag[name] = (bag[name] ?? 0) + n;
    return null;
  },
}));
afterAll(() => void mock.module(`${ROOT}/src/actions/storage.ts`, () => ({ ...storage })));
const persistence = await import(`${ROOT}/src/managers/persistenceManager.ts`);
const mine = await import(`${ROOT}/src/skills/mine.ts`);
const { blocksFromChests, doRepairs, downInMyMine, hubStep, mineStairCells, minePlace, miningTrip, patchArm, patchMine, roomSpace, stepAt, tendMine } = mine;
const { underRock } = await import(`${ROOT}/src/core/underRock.ts`);
const { cancelRunning, LOST, isGivenUp, currentTask, pendingTasks, propose, resetArbiter } = await import(`${ROOT}/src/core/arbiter.ts`);
const { stepStatusAfter } = await import(`${ROOT}/src/planner/plan.ts`);

const arm = { dug: 0, blocked: false };
const itsMine = (): Promise<void> => persistence.addPlace({ kind: "mine", name: "shelter mine", dimension: "overworld", ...START, details: { direction: "west", depth: 20, stairs: hubStep(1) + 1, done: true, endsAt: { x: -20, y: 80, z: 0 }, level: 1, roomsDone: 1, arms: { forward: arm, right: arm, left: arm, back: arm }, floorsDug: { "0": { forward: 0, right: 0, left: 0, back: 0 } } } });
afterAll(() => persistence.updateMemory({ places: [] }));
const floor2: Vec3 = stepAt(START, "west", hubStep(1));

beforeEach(async () => {
  useFakeBot(fake);
  // The test files share one memory: only this mine in it
  await persistence.updateMemory({ places: [] });
  await itsMine();
  await persistence.addPlace({ kind: "basement", name: "shelter", dimension: "overworld", x: 4, y: 100, z: 0, details: { start: { x: 12, y: 105, z: 0 }, direction: "west", room: [], exit: [START], door: [], depth: 4 } });
  resetArbiter();
  air.clear();
  bag = {};
  chests = [];
  picked.length = 0;
  walks.length = 0;
  for (const c of mineStairCells(START, "west", hubStep(1) + 1, 1).walk) air.add(key(c));
  for (const l of [0, 1]) for (const c of roomSpace(START, "west", hubStep(1) + 1, l)) air.add(key(c));
});

test("where it is goes by the rock over it, not by its height", () => {
  // In its mine, and in a cave off it, deep in rock
  expect(minePlace(floor2)).toMatchObject({ where: "in", off: 0 });
  const cave = floor2.offset(0, -20, 10);
  expect(minePlace(cave)!.where).toBe("under");
  expect(minePlace(cave)!.off).toBeGreaterThan(12);
  expect([downInMyMine(floor2), downInMyMine(cave)]).toEqual([true, true]);
  // On the grass in the valley: lower than its mine's top, near its stairs, and out
  for (const z of [22, 30, 40]) {
    const valley = new Vec3(-20, ground(z) + 1, z);
    expect(valley.y).toBeLessThan(START.y - 3);
    expect(minePlace(valley)!.where).toBe("out");
    expect(downInMyMine(valley)).toBe(false);
  }
  // On the grass right over its stairs: out, not in its mine
  expect(minePlace(new Vec3(-3, ground(0) + 1, 0))!.where).toBe("out");
  // Up in its shelter: not down in its mine
  expect(downInMyMine(new Vec3(5, 100, 0))).toBe(false);
});

test("a tree, a house's roof or one ledge over it isn't under ground", () => {
  const over = (names: string[]) => (p: any) => {
    const name = names[p.y - 2];
    return name ? { name, boundingBox: "block" } : { name: "air", boundingBox: "empty" };
  };
  expect(underRock({ x: 0, y: 0, z: 0 }, over(["oak_log", "oak_log", "oak_leaves", "oak_leaves", "oak_leaves"]))).toBe(false);
  expect(underRock({ x: 0, y: 0, z: 0 }, over(["oak_planks", "oak_planks", "oak_planks"]))).toBe(false);
  expect(underRock({ x: 0, y: 0, z: 0 }, over(["stone", "stone"]))).toBe(false);
  expect(underRock({ x: 0, y: 0, z: 0 }, over(["stone", "dirt", "grass_block"]))).toBe(true);
});

test("a trip that starts off its mine goes back to it first; when it can't, the trip ends there, with nothing else walked to", async () => {
  fake.entity.position = floor2.offset(0.5, -20, 10.5);
  air.add(key(fake.entity.position));
  air.add(key(fake.entity.position.offset(0, 1, 0)));
  let during: unknown = "not looked";
  const goto = fake.pathfinder.goto;
  fake.pathfinder.goto = async (g: any) => {
    during = miningTrip();
    return goto(g);
  };
  const ended = await tendMine();
  fake.pathfinder.goto = goto;
  expect(ended.ok).toBe(false);
  expect(walks.length).toBeGreaterThan(0);
  // Its first walk is to its mine (its nearest dug cell), never up to its stairs' top
  expect(Math.hypot(walks[0].x - floor2.x, walks[0].y - floor2.y, walks[0].z - floor2.z)).toBeLessThan(12);
  for (const w of walks) expect(w.y).toBeLessThan(START.y - 10);
  expect(during).toBeNull(); // not a trip yet
  expect(miningTrip()).toBeNull();
});

test("a lost trip is given up, like stuck: its plan step fails, it isn't left waiting to go again", () => {
  expect(isGivenUp(LOST)).toBe(true);
  expect(stepStatusAfter({ threw: false, cancelled: true, reason: LOST, ok: false })).toBe("failed");
  expect(stepStatusAfter({ threw: false, cancelled: true, reason: "harvesting my fields cut in", ok: false })).toBe("pending");
});

test("a trip still winding down after its task was stopped is no trip: it can't end the next task", async () => {
  // Its task never lets go of a walk; stopped, another task runs
  fake.entity.position = floor2.offset(0.5, 0, 0.5);
  const goto = fake.pathfinder.goto;
  let started!: () => void;
  const walking = new Promise<void>((r) => (started = r));
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let trips: unknown[] = [];
  fake.pathfinder.goto = async () => {
    started();
    await held;
  };
  propose({ name: "old trip", bucket: 5, run: async () => { await tendMine(); } });
  await Promise.race([walking, new Promise((r) => setTimeout(r, 1500))]);
  await cancelRunning("stopped", false, 50);
  trips = [miningTrip()];
  propose({ name: "getting my things back", bucket: 1, run: async () => { trips.push(miningTrip()); } });
  await new Promise((r) => setTimeout(r, 100));
  release();
  fake.pathfinder.goto = goto;
  expect(trips).toEqual([null, null]);
  expect(currentTask()).toBeNull();
});

const details = (): any => persistence.getPlaces("mine")[0].details;

test("the record is changed as it is now: a sleeve dug meanwhile isn't lost, and only its own fields are saved", async () => {
  const fields = new Set(Object.keys(details()));
  // A job starts; meanwhile another sleeve is dug for blocks and a plug is put in
  await patchArm("right", (a: any) => ({ ...a, dug: 34 }));
  await patchMine((now: any) => ({ cavePlugs: [...now.cavePlugs, { x: 1, y: 2, z: 3 }] }));
  // Then the job saves what it did
  await patchArm("forward", (a: any) => ({ ...a, dug: a.dug + 3 }));
  await patchMine(() => ({ roomsDone: 1 }));
  expect([details().arms.right.dug, details().arms.forward.dug, details().cavePlugs.length]).toEqual([34, 3, 1]);
  // Down a floor: the one it leaves is kept as it was dug
  await patchMine(() => ({ level: 2, stairs: hubStep(2) + 1, arms: { forward: arm, right: arm, left: arm, back: arm } }));
  expect(details().floorsDug["1"]).toEqual({ forward: 3, right: 34, left: 0, back: 0 });
  for (const extra of ["start", "bottom"]) expect(Object.keys(details())).not.toContain(extra);
  expect(fields.has("direction")).toBe(true);
});

test("out of blocks deep down: up its stairs first, then out of home's chests one after another, deepslate too", async () => {
  fake.entity.position = floor2.offset(0.5, 0, 0.5);
  const deep = floor2.offset(-2, 0, 2);
  chests = [
    { at: deep, holds: { cobblestone: 22 } },
    { at: new Vec3(4, 100, 1), holds: { cobblestone: 60 } },
    { at: new Vec3(4, 100, -1), holds: { cobbled_deepslate: 300 } },
  ];
  fake.pathfinder.goto = async (g: any) => arriveAt(fake, g);
  await blocksFromChests(128, false);
  expect(picked[0]!.y).toBeGreaterThan(START.y - 3);
  expect(picked.some((p) => p.from.equals(deep))).toBe(false);
  expect(bag).toEqual({ cobblestone: 60, cobbled_deepslate: 68 });
  // Only what's near: never up for it
  bag = {};
  picked.length = 0;
  fake.entity.position = floor2.offset(0.5, 0, 0.5);
  chests = chests.slice(1);
  await blocksFromChests(128, true);
  expect(fake.entity.position.y).toBe(floor2.y);
  expect(bag).toEqual({});
});

test("its repairs are tried once, then not again for a while", async () => {
  fake.entity.position = floor2.offset(0.5, 0, 0.5);
  const hole = stepAt(START, "west", hubStep(1)).offset(-1, 0, 3);
  air.add(key(hole));
  bag = { cobblestone: 64 };
  await patchMine(() => ({ repairs: [{ x: hole.x, y: hole.y, z: hole.z }] }));
  fake.pathfinder.goto = async (g: any) => {
    walks.push(g);
    throw new Error("No path to the goal!");
  };
  expect(await doRepairs()).toBe(1);
  const tried = walks.length;
  expect(tried).toBeGreaterThan(0);
  expect(await doRepairs()).toBe(1);
  expect(walks.length).toBe(tried);
});

test("the lost check: lost on a trip, it's given up and goes back; cut off on the way, that goes on; a valley on the way there isn't lost", async () => {
  const { checkLost, LOST_MS, resetLostWatch } = await import(`${ROOT}/src/managers/lostWatch.ts`);
  const t0 = Date.now();
  let now = t0;
  const watch = async (ms: number): Promise<void> => {
    for (let t = 0; t <= ms; t += 5_000) {
      setSystemTime(new Date((now += 5_000)));
      await checkLost();
    }
  };
  const held: Array<() => void> = [];
  fake.pathfinder.goto = () => new Promise<void>((r) => held.push(r));
  const cave = floor2.offset(0.5, -20, 10.5);
  for (const dy of [0, 1]) air.add(key(cave.offset(0, dy, 0)));
  let why = "";
  bag = { cobblestone: 300 };
  const trip = (): number => propose({ name: "a mining trip", bucket: 5, run: async () => { await tendMine(); }, onEnd: (o: string) => (why = o) });
  const until = async (f: () => boolean): Promise<void> => {
    for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 10));
  };
  try {
    resetLostWatch();
    // On the way over the valley, never in its mine on this trip
    fake.entity.position = new Vec3(-20.5, ground(30) + 1, 30.5);
    trip();
    await until(() => miningTrip() !== null);
    expect(miningTrip()).not.toBeNull();
    await watch(2 * LOST_MS);
    expect(currentTask()?.name).toBe("a mining trip");
    resetArbiter();
    held.splice(0).forEach((r) => r());
    await new Promise((r) => setTimeout(r, 50));

    // In its mine, then led off it
    resetLostWatch();
    fake.entity.position = floor2.offset(0.5, 0, 0.5);
    trip();
    await until(() => miningTrip() !== null);
    await watch(5_000);
    fake.entity.position = cave;
    await watch(LOST_MS / 2);
    expect(currentTask()?.name).toBe("a mining trip");
    await watch(LOST_MS);
    await until(() => currentTask()?.name === "going back to my mine's stairs");
    expect(why).toBe("cancelled");
    expect(currentTask()?.name).toBe("going back to my mine's stairs");
    expect(miningTrip()).toBeNull();

    // Something more urgent cuts the way back off: it goes on afterwards
    let done!: () => void;
    propose({ name: "an order", bucket: 2, run: () => new Promise<void>((r) => (done = r)) });
    await until(() => currentTask()?.name === "an order");
    expect(currentTask()?.name).toBe("an order");
    await until(() => pendingTasks().some((p: any) => p.name === "going back to my mine's stairs"));
    expect(pendingTasks().map((p: any) => p.name)).toContain("going back to my mine's stairs");
    // The order took it up into the open, far off: nothing to go back from, it stays
    fake.entity.position = new Vec3(40.5, ground(0) + 1, 0.5);
    const before = held.length;
    done();
    await until(() => currentTask() === null && pendingTasks().length === 0);
    expect(currentTask()).toBeNull();
    expect(held.length).toBe(before);

    // Fetching blocks or putting things away on purpose isn't getting lost; being led off is
    resetLostWatch();
    fake.entity.position = floor2.offset(0.5, 0, 0.5);
    why = "";
    trip();
    await until(() => miningTrip() !== null);
    await watch(5_000);
    miningTrip()!.errands = 1;
    fake.entity.position = new Vec3(40.5, ground(0) + 1, 0.5);
    await watch(3 * LOST_MS);
    expect(currentTask()?.name).toBe("a mining trip");
    miningTrip()!.errands = 0;
    await watch(LOST_MS + 5_000);
    await until(() => why === "cancelled");
    expect(why).toBe("cancelled");
  } finally {
    setSystemTime();
    resetArbiter();
    held.splice(0).forEach((r) => r());
  }
}, 60_000);
