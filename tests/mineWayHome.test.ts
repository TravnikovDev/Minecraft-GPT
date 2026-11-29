// Where it goes from outside its mine: never a tunnel in from a cave's mouth
// or from far off, never down its mine for something lying in the open.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { Vec3 } from "vec3";
import { useFakeBot } from "./fakeBody";

const ROOT = `${import.meta.dir}/..`;
const registry = require(`${ROOT}/node_modules/prismarine-registry`)("1.20.4");
const START = { x: 0, y: 100, z: 0 };
const ROOM = { x: 4, y: 100, z: 0 };
const DOOR = { x: 18, y: 113, z: 0 }; // the top of its shelter's stairs, outside
// Home on a hill, a valley lower than the mine's top to the south
const ground = (z: number): number => (z > 20 ? 75 : 112);
const air = new Set<string>();
let loadedTo = Infinity;
const key = (p: any): string => `(${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)})`;
const blockAt = (p: any) => {
  if (Math.abs(p.x - fake.entity.position.x) > loadedTo || Math.abs(p.z - fake.entity.position.z) > loadedTo) return null;
  const open = air.has(key(p)) || Math.floor(p.y) > ground(Math.floor(p.z));
  return open ? { name: "air", boundingBox: "empty", position: p } : { name: "stone", boundingBox: "block", position: p, canHarvest: () => false };
};
let bag: Record<string, number> = {};
const walks: any[] = [];
const fake: any = {
  entity: { position: new Vec3(0.5, 105, 0.5), height: 1.8 },
  entities: {}, time: { timeOfDay: 6000, day: 1 }, health: 20, food: 20,
  game: { dimension: "overworld", gameMode: "survival" },
  inventory: { items: () => Object.entries(bag).filter(([, n]) => n > 0).map(([name, count]) => ({ name, count, type: registry.itemsByName[name]?.id })), emptySlotCount: () => 30, slots: [] },
  registry, version: "1.20.4", player: { ping: 5 }, findBlocks: () => [], findBlock: () => null, recipesAll: () => [], recipesFor: () => [],
  blockAt, world: { getBlock: blockAt, raycast: () => null },
  on() {}, off() {}, once() {}, removeListener() {}, chat() {}, whisper() {}, clearControlStates() {}, stopDigging() {}, setControlState() {}, lookAt: async () => {},
  pathfinder: { goal: null, movements: {}, isMoving: () => false, setGoal() {}, goto: async (g: any) => {
    walks.push(g);
    throw new Error("No path to the goal!");
  } },
};
useFakeBot(fake);
// What it digs for, and where from
const collected: { what: string; from: any }[] = [];
const collecting = { ...(await import(`${ROOT}/src/actions/collectBlock.ts`)) };
mock.module(`${ROOT}/src/actions/collectBlock.ts`, () => ({
  ...collecting,
  collectBlock: async (what: string, n: number) => {
    collected.push({ what, from: fake.entity.position.clone() });
    const item = what === "stone" ? "cobblestone" : what;
    bag[item] = (bag[item] ?? 0) + (item === "cobblestone" ? Math.min(n, 5) : n);
    return n;
  },
}));
afterAll(() => void mock.module(`${ROOT}/src/actions/collectBlock.ts`, () => ({ ...collecting })));
const persistence = await import(`${ROOT}/src/managers/persistenceManager.ts`);
const { openSky, shutUnderground, underRock, wayToOpenSky } = await import(`${ROOT}/src/core/underRock.ts`);
const mine = await import(`${ROOT}/src/skills/mine.ts`);
const digging = { ...(await import(`${ROOT}/src/actions/digging.ts`)) };
const { areasByDigging, backToMyMine, blocksFromOutside, branchMine, climbMineStairs, downInMyMine, downIntoTheMine, hubStep, isTrapped, loadUp, mineStairCells, minePlace, patchMine, roomSpace, sealMineFromOutside, sleeveBase, stepAt, tendMine } = mine;

const arm = { dug: 0, blocked: false };
const floor2: Vec3 = stepAt(START, "west", hubStep(1));
const dirAt2 = mine.dirAt("west", hubStep(1));
const said: string[] = [];
const log = console.log;
beforeEach(async () => {
  useFakeBot(fake);
  air.clear();
  bag = {};
  walks.length = 0;
  collected.length = 0;
  said.length = 0;
  loadedTo = Infinity;
  fake.health = 20;
  for (const c of mineStairCells(START, "west", hubStep(1) + 1, 1).walk) air.add(key(c));
  for (const l of [0, 1]) for (const c of roomSpace(START, "west", hubStep(1) + 1, l)) air.add(key(c));
  for (let x = 2; x <= 6; x++) for (let dy = 0; dy < 2; dy++) air.add(key({ x, y: 100 + dy, z: 0 }));
  // The test files share one memory: only this home and mine in it
  await persistence.updateMemory({ places: [], chests: [] });
  await persistence.addPlace({ kind: "basement", name: "shelter", dimension: "overworld", ...ROOM, details: { start: DOOR, direction: "west", room: [], exit: [START], door: [], depth: 4 } });
  await persistence.addPlace({ kind: "mine", name: "shelter mine", dimension: "overworld", ...START, details: { direction: "west", depth: 20, stairs: hubStep(1) + 1, done: true, endsAt: { x: -20, y: 80, z: 0 }, level: 1, roomsDone: 1, arms: { forward: arm, right: arm, left: arm, back: arm }, floorsDug: { "0": { forward: 0, right: 0, left: 0, back: 0 } } } });
  console.log = (...a: unknown[]) => void said.push(a.join(" "));
});
afterAll(async () => {
  console.log = log;
  await persistence.updateMemory({ places: [], chests: [] });
});
const tunnelled = (): boolean => said.some((l) => /^Tunnelling/.test(l));

// A cave going into the valley's hillside (its steep side at z 20): its mouth at z 21
const caveIn = (length: number, x = -20): Vec3 => {
  for (let k = 0; k < length; k++) for (let dy = 0; dy < 2; dy++) air.add(key({ x, y: 76 + dy, z: 20 - k }));
  return new Vec3(x + 0.5, 76, 20 - length + 1.5);
};
const closedCave = (p: Vec3): Vec3 => {
  for (let dx = -1; dx <= 1; dx++) for (let dy = 0; dy < 2; dy++) air.add(key(p.offset(dx, dy, 0)));
  return p.offset(0.5, 0, 0.5);
};

test("a cave's mouth is outside, though there's rock over it; a closed cave is under ground", () => {
  const mouth = caveIn(6);
  expect(underRock(mouth)).toBe(true);
  expect(wayToOpenSky(mouth)).toBe(true);
  expect(shutUnderground(mouth)).toBe(false);
  expect([minePlace(mouth)!.where, downInMyMine(mouth)]).toEqual(["out", false]);
  // Too far in to just walk out
  air.clear();
  expect(shutUnderground(caveIn(40))).toBe(true);
  const closed = closedCave(floor2.offset(0, -20, 10));
  expect(wayToOpenSky(closed)).toBe(false);
  expect(minePlace(closed)!.where).toBe("under");
  expect(openSky(new Vec3(0, 113, 0))).toBe(true);
  // What isn't loaded is no way out
  loadedTo = 3;
  fake.entity.position = caveIn(10);
  expect(wayToOpenSky(fake.entity.position)).toBe(false);
});

test("from a cave's mouth a trip goes in by the door: nothing is tunnelled, and its mine isn't climbed from there", async () => {
  fake.entity.position = caveIn(3);
  await tendMine();
  expect(tunnelled()).toBe(false);
  expect(await backToMyMine()).toBe(false);
  expect(tunnelled()).toBe(false);
  expect(walks.length).toBeGreaterThan(0);
  // To its home (its door, its room), never on to a stair or a tunnel of its mine from out there
  for (const w of walks.filter((w) => w.y !== undefined)) expect([DOOR.y, ROOM.y]).toContain(w.y);
  walks.length = 0;
  expect(await climbMineStairs()).toBe(false);
  expect(walks).toEqual([]); // not even tried
});

test("a closed cave, close by or far off: it digs its way to its mine", async () => {
  fake.entity.position = closedCave(floor2.offset(0, -20, 10));
  expect((await tendMine()).ok).toBe(false);
  expect(tunnelled()).toBe(true);
  said.length = 0;
  fake.entity.position = closedCave(new Vec3(-32, 50, -200));
  expect(minePlace(fake.entity.position)!.where).toBe("under");
  const ended = await tendMine();
  expect(ended).toMatchObject({ ok: false, reason: "not_ready" });
  expect(tunnelled()).toBe(true);
  // Never its door or its room by a way of its own
  expect(walks.some((w) => [DOOR.y, ROOM.y].includes(w.y))).toBe(false);
});

// Its record, with sleeves dug on the 1st and 2nd floors
const recordOf = (floorsDug: any, extra: any = {}): any => ({
  start: START, direction: "west", stairs: hubStep(1) + 1, level: 1, roomsDone: 1, turns: undefined, sideFrom: 0,
  arms: { forward: arm, right: arm, left: arm, back: arm }, floorsDug, ...extra,
});
const none = { forward: 0, right: 0, left: 0, back: 0 };

test("what it digs to is the closest room or dug sleeve, above, below or beside, by its record", () => {
  const rec = recordOf({ "0": { ...none, right: 40 } });
  const hub0: Vec3 = stepAt(START, "west", hubStep(0));
  const end = sleeveBase(hub0, "west", "right").offset(0, 0, -40);
  // By the sleeve's far end, under it and over it: the sleeve
  for (const from of [end.offset(0, -12, -20), end.offset(0, 9, -20), end.offset(15, 0, 0)]) {
    const [a] = areasByDigging(rec, from);
    expect(a!.area).toBe("the 1st floor's right sleeve");
    expect(a!.cell.z).toBeLessThanOrEqual(hub0.z - 20);
  }
  // By the 2nd floor: its room
  expect(areasByDigging(rec, floor2.offset(0, -10, 14))[0]!.area).toBe("the 2nd floor's room");
  // Never a planned sleeve or a pokehole: only the rooms and that sleeve
  expect(areasByDigging(rec, floor2).map((a: any) => a.area).sort()).toEqual(["the 1st floor's right sleeve", "the 1st floor's room", "the 2nd floor's room"]);
  for (const a of areasByDigging(rec, end.offset(25, 0, 0))) if (a.area.includes("sleeve")) expect(a.cell.x).toBe(end.x);
  // A floor whose sleeves aren't known: its room only
  expect(areasByDigging(recordOf({}), end.offset(0, -12, -20)).map((a: any) => a.area).sort()).toEqual(["the 1st floor's room", "the 2nd floor's room"]);
  // Counted as it digs, not in a straight line
  for (const p of [end.offset(3, -12, -5), floor2.offset(2, -30, 1)]) {
    const areas = areasByDigging(rec, p);
    for (const x of areas) expect(x.length).toBe(digging.tunnelLength(p, x.cell));
    expect(areas.map((x: any) => x.length)).toEqual(areas.map((x: any) => x.length).sort((m: number, n: number) => m - n));
  }
  // Never a floor's table or furnace
  const furniture = [mine.floorTableSpot(floor2, dirAt2), mine.floorFurnaceSpot(floor2, dirAt2)].map(String);
  for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
    for (const x of areasByDigging(recordOf({}), floor2.offset(dx, 0, dz))) expect(furniture).not.toContain(String(x.cell));
  }
  // Not where something stands
  const from = end.offset(0, -12, -20);
  const closest = areasByDigging(rec, from)[0]!.cell;
  expect(areasByDigging(rec, from, (c: Vec3) => !c.equals(closest))[0]!.cell.equals(closest)).toBe(false);
});

test("how much digging it is: a staircase covers the height and the way along it", () => {
  const { tunnelLength } = digging;
  const o = new Vec3(0, 50, 0);
  expect(tunnelLength(o, new Vec3(20, 50, 0))).toBe(20);
  expect(tunnelLength(o, new Vec3(20, 60, 0))).toBe(20); // up as it goes
  expect(tunnelLength(o, new Vec3(0, 60, 0))).toBe(20); // straight up: out and back
  expect(tunnelLength(o, new Vec3(20, 40, 5))).toBe(25);
});

// The tunnels it digs, in order; each ends as `how` says
const digs: { to: Vec3; label: string }[] = [];
const digAs = (how: (to: Vec3) => Promise<boolean>): void => {
  digs.length = 0;
  mock.module(`${ROOT}/src/actions/digging.ts`, () => ({ ...digging, tunnelTo: async (to: Vec3, label: string) => (digs.push({ to, label }), how(to)) }));
};
const digForReal = (): void => void mock.module(`${ROOT}/src/actions/digging.ts`, () => digging);
afterAll(digForReal);
const sleeveDug = (length: number): Promise<unknown> => {
  const base = sleeveBase(stepAt(START, "west", hubStep(0)), "west", "right");
  for (let k = 1; k <= length; k++) for (let dy = 0; dy < 3; dy++) air.add(key(base.offset(0, dy, -k)));
  return patchMine(() => ({ floorsDug: { "0": { ...none, right: length } } }));
};

test("from far off it digs to the closest part though that isn't loaded, with no walk looked for; something in the way: the next closest, each once", async () => {
  await sleeveDug(40);
  fake.entity.position = closedCave(new Vec3(-32, 50, -200));
  loadedTo = 60;
  digAs(async () => false);
  expect(await backToMyMine()).toBe(false);
  expect(walks).toEqual([]);
  expect(digs.map((d) => d.label)).toEqual(["1st floor's right sleeve", "2nd floor's room", "1st floor's room"]);
  // A walk in its tunnel that fails ends that tunnel, not the whole way back
  const { ActionError, fail } = await import(`${ROOT}/src/core/result.ts`);
  digAs(async () => {
    throw new ActionError(fail("unreachable", "no path"));
  });
  expect(await backToMyMine()).toBe(false);
  expect(digs.length).toBe(3);
  digForReal();
});

test("loaded ground that isn't open where its record has a sleeve is never dug to", async () => {
  await patchMine(() => ({ floorsDug: { "0": { ...none, right: 40 } } })); // recorded, but solid
  fake.entity.position = closedCave(new Vec3(-32, 50, -200));
  digAs(async () => false);
  expect(await backToMyMine()).toBe(false);
  expect(digs.map((d) => d.label)).toEqual(["2nd floor's room", "1st floor's room"]);
  digForReal();
});

test("once it's in, where its tunnel came in is closed behind it; a small pocket isn't", async () => {
  await sleeveDug(40);
  const end = sleeveBase(stepAt(START, "west", hubStep(0)), "west", "right").offset(0, 0, -40);
  const placed: string[] = [];
  const filling = { ...(await import(`${ROOT}/src/actions/digging.ts`)) };
  const into = async (length: number): Promise<void> => {
    placed.length = 0;
    fake.entity.position = closedCave(end.offset(0, 0, -length - 2));
    mock.module(`${ROOT}/src/actions/digging.ts`, () => ({
      ...filling,
      tunnelTo: async (to: Vec3) => {
        for (let k = 1; k <= length + 2; k++) for (let dy = 0; dy < 2; dy++) air.add(key(to.offset(0, dy, -k)));
        fake.entity.position = to.offset(0.5, 0, 0.5);
        return true;
      },
      ensureBlock: async (c: Vec3) => (placed.push(key(c)), air.delete(key(c))),
    }));
    expect(await backToMyMine()).toBe(true);
  };
  const goto = fake.pathfinder.goto;
  let tries = 0;
  // The walk there finds no way; the one in from its tunnel does
  fake.pathfinder.goto = async (g: any) => {
    if (tries++ === 0) throw new Error("No path to the goal!");
    fake.entity.position = new Vec3(g.x + 0.5, g.y, g.z + 0.5);
  };
  try {
    await into(60);
    expect(placed.sort()).toEqual([key(end.offset(0, 0, -1)), key(end.offset(0, 1, -1))].sort());
    tries = 0;
    air.delete(key(end.offset(0, 0, -20)));
    air.delete(key(end.offset(0, 1, -20)));
    await into(10);
    expect(placed).toEqual([]);
  } finally {
    fake.pathfinder.goto = goto;
    digForReal();
  }
});

// A cave far from its mine, with a way up out of it at the end of a long tunnel
const wayOut = (from: Vec3, length: number): Vec3 => {
  for (let k = 0; k <= length; k++) for (let dy = 0; dy < 3; dy++) air.add(key(from.offset(-k, dy, 0)));
  for (let k = 1; k <= 70; k++) for (let dy = 0; dy < 4; dy++) air.add(key(from.offset(-length - k, k + dy, 0)));
  return from.offset(0.5, 0, 0.5);
};

test("far from its mine, a cave it can walk out of isn't a trap however long the walk; by its stairs it digs to its mine all the same", async () => {
  fake.entity.position = wayOut(new Vec3(-32, 50, -200), 60);
  expect(minePlace(fake.entity.position)!.where).toBe("under");
  expect(isTrapped(fake.entity.position)).toBe(false);
  digAs(async () => false);
  await backToMyMine();
  expect(digs).toEqual([]);
  expect(walks.length).toBeGreaterThan(0); // in by its door
  for (let dy = 0; dy < 3; dy++) air.delete(key(new Vec3(-62, 50 + dy, -200))); // the way out shut
  expect(isTrapped(fake.entity.position)).toBe(true);
  fake.entity.position = wayOut(floor2.offset(-20, -20, 10), 60);
  expect(isTrapped(fake.entity.position)).toBe(true);
  digForReal();
});

test("on the way home from a trap there's no other way than its mine; with no pickaxe there is", async () => {
  const { walkIntoShelter } = await import(`${ROOT}/src/actions/building.ts`);
  const home = (): boolean => walks.some((w) => [DOOR.y, ROOM.y].includes(w.y));
  digAs(async () => false);
  for (const cave of [floor2.offset(0, -20, 10), new Vec3(-32, 50, -200)]) {
    walks.length = 0;
    bag = { stone_pickaxe: 1 };
    fake.entity.position = closedCave(cave);
    expect(await walkIntoShelter()).toMatchObject({ ok: false, reason: "unreachable" });
    expect(digs.length).toBeGreaterThan(0);
    expect(home()).toBe(false);
    bag = {};
    await walkIntoShelter();
    expect(home()).toBe(true);
  }
  digForReal();
});

test("a mining trip with a pickaxe gets back to its mine before it goes for spare ones", async () => {
  bag = { stone_pickaxe: 1, cobblestone: 20, stick: 8, bread: 10 };
  fake.entity.position = closedCave(floor2.offset(0, -20, 10));
  const ended = await branchMine([{ item: "coal", enough: 16, counts: ["coal"] }]);
  expect(ended).toMatchObject({ ok: false, reason: "not_ready" });
  const back = said.findIndex((l) => l.includes("back to its stairs first"));
  expect(back).toBeGreaterThanOrEqual(0);
  expect(said.slice(0, back).some((l) => /crafting table|moving to it|for the trip/i.test(l))).toBe(false);
});

test("going to something in the open never goes down its mine, however low it lies; to something under ground by its stairs it does", async () => {
  const down = (): boolean => said.some((l) => l.startsWith("Down to my mine"));
  const go = async (from: Vec3, to: Vec3, under?: boolean): Promise<boolean> => {
    said.length = 0;
    fake.entity.position = from;
    await downIntoTheMine(to, under);
    return down();
  };
  const bed = new Vec3(4.5, 100, 0.5);
  const valley = new Vec3(-20.5, 76, 30.5);
  const inMine = floor2.offset(0.5, 0, 0.5);
  const cave = closedCave(floor2.offset(0, -5, 8));
  expect(await go(valley.offset(20, 0, 0), valley)).toBe(false); // from near, in the open
  expect(await go(bed, valley)).toBe(false); // from its bed
  expect(await go(bed, inMine)).toBe(true);
  expect(await go(bed, cave)).toBe(true);
  // Far from its stairs, its mine is no way there
  expect(await go(bed, closedCave(new Vec3(-32, 50, -200)))).toBe(false);
  // Not loaded: by what was known when it died there
  loadedTo = 10;
  expect(await go(bed, valley, false)).toBe(false);
  expect(await go(bed, valley, undefined)).toBe(false);
  expect(await go(bed, cave, true)).toBe(true);
  expect(await go(bed, cave, undefined)).toBe(false);
  expect(await go(bed, inMine)).toBe(true); // its own cell: known without seeing it
});

test("a death is kept with whether it was under ground", async () => {
  const { clearLastDeath, getLastDeath, recordDeath } = await import(`${ROOT}/src/actions/recovery.ts`);
  await persistence.updateMemory({ carried: undefined, deaths: [] });
  clearLastDeath();
  fake.entity.position = new Vec3(-20.5, 76, 30.5);
  recordDeath();
  expect(getLastDeath()!.under).toBe(false);
  expect(persistence.getMemory().lastDeath!.under).toBe(false);
  fake.entity.position = closedCave(floor2.offset(0, -5, 8));
  recordDeath();
  expect(persistence.getMemory().lastDeath!.under).toBe(true);
  clearLastDeath();
});

test("short of blocks last time: none to be had, it doesn't go down; then out of its front door for them, and it's cleared", async () => {
  fake.entity.position = new Vec3(4.5, 100, 0.5);
  await patchMine(() => ({ blocksShort: 40 }));
  // At night after an attack nothing is fetched from outside
  const { noteAttacked } = await import(`${ROOT}/src/core/daylight.ts`);
  fake.time = { timeOfDay: 18000, day: 7 };
  noteAttacked();
  expect(await loadUp()).toMatchObject({ ok: false, reason: "not_ready" });
  expect(collected).toEqual([]);
  // By day
  fake.time = { timeOfDay: 6000, day: 8 };
  fake.pathfinder.goto = async (g: any) => {
    fake.entity.position = new Vec3(g.x + 0.5, g.y, g.z + 0.5);
  };
  try {
    expect(await loadUp()).toBeNull();
  } finally {
    fake.pathfinder.goto = async (g: any) => {
      walks.push(g);
      throw new Error("No path to the goal!");
    };
  }
  expect(collected.map((c) => c.what)).toEqual(["stone", "dirt"]);
  // Looked for from its front door, not from inside among its own walls
  for (const c of collected) expect(Math.hypot(c.from.x - DOOR.x, c.from.y - DOOR.y, c.from.z - DOOR.z)).toBeLessThan(3);
  expect((persistence.getPlaces("mine")[0]!.details as any).blocksShort).toBe(0);
  // Enough carried: nothing more is fetched
  collected.length = 0;
  await blocksFromOutside(10);
  expect(collected).toEqual([]);
});

test("the ore source gives the real failure: its mine's trouble, with no item on it", async () => {
  const { SOURCES } = await import(`${ROOT}/src/skills/world.ts`);
  const { acquire, clearDemotions } = await import(`${ROOT}/src/skills/acquire.ts`);
  bag = { stone_pickaxe: 3, bread: 10 };
  fake.entity.position = closedCave(new Vec3(-32, 50, -200));
  const ores = SOURCES.find((s: any) => s.name !== "mining stone" && s.gets("raw_iron") && s.collects);
  expect(await ores.run("raw_iron", 3)).toMatchObject({ ok: false, reason: "not_ready" });
  clearDemotions(true);
  const result = await acquire("raw_iron", 3, { have: () => 0, plan: () => ({ missing: [{ name: "raw_iron", count: 3 }], needsTable: false }), craft: async () => false, tableAccess: () => true, sources: [ores] });
  expect(result).toMatchObject({ ok: false, reason: "not_ready" });
  expect(result.item).toBeUndefined();
  clearDemotions(true);
});

test("sealing from outside: a floor with no record of its sleeves is left alone, one with a record isn't", async () => {
  // A sleeve really dug on the 1st floor, its far end open to the sky
  const hub: Vec3 = stepAt(START, "west", hubStep(0));
  const right = sleeveBase(hub, "west", "right");
  for (let k = 1; k <= 8; k++) for (let dy = 0; dy < 3; dy++) air.add(key(right.offset(0, dy, -k)));
  for (let dy = 3; dy <= 60; dy++) air.add(key(right.offset(0, dy, -8)));
  // And a hole in its room's wall, where nothing of its own is planned, open to the sky too
  for (let dy = 1; dy <= 60; dy++) air.add(key(hub.offset(0, dy, -2)));
  fake.entity.position = hub.offset(0.5, 0, 0.5);
  const sealing = (): boolean => said.some((l) => l.includes("open to the outside"));
  // Only the record decides here (its planned cells are its passages once it's set up)
  const { setOwnPassages } = await import(`${ROOT}/src/core/movements.ts`);
  setOwnPassages([], "mine");
  // Recorded as never dug: that's a way in
  await sealMineFromOutside();
  expect(sealing()).toBe(true);
  // No record of it
  said.length = 0;
  const place = persistence.getPlaces("mine")[0]!;
  await persistence.addPlace({ ...place, details: { ...place.details, floorsDug: {} } });
  await sealMineFromOutside();
  expect(sealing()).toBe(false);
});

test("along its mine it digs nothing but its own passages; out of a hole beside one, only what's right there", async () => {
  const { setOwnPassages, walksMayDig } = await import(`${ROOT}/src/core/movements.ts`);
  await mine.protectMine();
  const seen: boolean[][] = [];
  const rock = floor2.offset(0, -3, 8);
  const goto = fake.pathfinder.goto;
  const look = async (from: Vec3): Promise<boolean[]> => {
    seen.length = 0;
    fake.entity.position = from.offset(0.5, 0, 0.5);
    fake.pathfinder.goto = async () => {
      seen.push([walksMayDig(rock), walksMayDig(floor2), walksMayDig(from.offset(0, 1, 0)), walksMayDig(from.offset(0, -1, 6))]);
      throw new Error("No path to the goal!");
    };
    await mine.backToMyStairs();
    return seen[0]!;
  };
  try {
    expect((await look(floor2)).slice(0, 2)).toEqual([false, true]);
    const hole = floor2.offset(0, -1, 0); // where ore was, under its room
    air.add(key(hole));
    expect(await look(hole)).toEqual([false, true, true, false]);
    expect(walksMayDig(rock)).toBe(true); // only while it walks
  } finally {
    fake.pathfinder.goto = goto;
    setOwnPassages([], "mine");
  }
});

test("up its stairs from a trap, at once or after falling into one on the way: to its mine first", async () => {
  digAs(async () => false);
  fake.entity.position = closedCave(floor2.offset(0, -20, 10));
  expect(await climbMineStairs()).toBe(false);
  expect(digs.map((d) => d.label)).toEqual(["2nd floor's room", "1st floor's room"]);
  // Beside or over its floor too: not only from below it
  for (const at of [floor2.offset(0, 0, 14), floor2.offset(0, 5, 14)]) {
    digs.length = 0;
    fake.entity.position = closedCave(at);
    expect(isTrapped(fake.entity.position)).toBe(true);
    expect(await climbMineStairs()).toBe(false);
    expect(digs.length).toBe(2);
  }
  // Knocked off its stairs into a cave below, with every walk failing
  digs.length = 0;
  fake.entity.position = floor2.offset(0.5, 0, 0.5);
  const cave = closedCave(floor2.offset(0, -20, 10));
  const goto = fake.pathfinder.goto;
  fake.pathfinder.goto = async () => {
    fake.entity.position = cave;
    throw new Error("No path to the goal!");
  };
  try {
    expect(await climbMineStairs()).toBe(false);
  } finally {
    fake.pathfinder.goto = goto;
    digForReal();
  }
  expect(digs.map((d) => d.label)).toEqual(["2nd floor's room", "1st floor's room"]);
});
