// What its mine digs next: a floor's four sleeves, then its four ways down
// (each looked along first), and with all of that done or blocked, the same
// on the floor above.
import { expect, test } from "bun:test";
import { Vec3 } from "vec3";
import { useFakeBot } from "./fakeBody";

const ROOT = `${import.meta.dir}/..`;
useFakeBot({ entity: { position: new Vec3(0, 0, 0) }, game: { dimension: "overworld" }, blockAt: () => null, inventory: { items: () => [] }, on() {}, off() {}, removeListener() {} } as any);
const mine = await import(`${ROOT}/src/skills/mine.ts`);
const { ARM_LENGTH, ARMS, armsAt, dirAt, flightCells, flightMeets, floorCells, hubStep, mineStairCells, nextJob, stairFloorCells, stepAt, turnsFor, wayDownLeft, waysDown, waysLeft, wayTaken, withoutWay } = mine;

const START = { x: 0, y: 100, z: 0 };
const fresh = { dug: 0, blocked: false };
const done = { dug: ARM_LENGTH, blocked: false };
const short = { dug: 12, blocked: true };
const arms = (forward: any = fresh, right: any = fresh, left: any = fresh, back: any = fresh): any => ({ forward, right, left, back });
const record = (over: object = {}): any => ({
  start: START, direction: "west", stairs: hubStep(0) + 1, branches: 0, bottom: null, level: 0, arms: arms(), deepest: false, turns: [], tried: {}, seals: [],
  exhausted: false, sidesDone: 0, roomsDone: 0, sideFrom: 0, cavePlugs: [], floorsDug: {}, floorArms: {}, repairs: [], blocksShort: 0, ...over,
});

test("a sleeve that fails is followed by the next one, all four, and only then the way down", () => {
  expect(nextJob(record())).toEqual({ do: "sleeve", level: 0, arm: "forward" });
  expect(nextJob(record({ arms: arms(short) }))).toEqual({ do: "sleeve", level: 0, arm: "right" });
  expect(nextJob(record({ arms: arms(short, short) }))).toEqual({ do: "sleeve", level: 0, arm: "left" });
  expect(nextJob(record({ arms: arms(done, short, short) }))).toEqual({ do: "sleeve", level: 0, arm: "back" });
  expect(nextJob(record({ arms: arms(short, done, short, short) }))).toEqual({ do: "down", level: 0 });
});

test("ways down: forward, right, left, back; a blocked one is never taken again", () => {
  expect(waysDown(record(), 0)).toEqual(["west", "north", "south", "east"]);
  expect(waysLeft(record(), 0)).toEqual(["west", "north", "south", "east"]);
  expect(waysLeft(record({ tried: { [hubStep(0)]: ["west", "north"] } }), 0)).toEqual(["south", "east"]);
  // Going on with one that's started, whatever was tried; one to close off; that left for now
  const started = record({ arms: arms(done, done, done, done), stairs: hubStep(0) + 5 });
  expect([wayTaken(started, 0), nextJob(started)]).toEqual(["west", { do: "down", level: 0 }]);
  const all = { [hubStep(0)]: ["west", "north", "south", "east"] };
  expect(nextJob({ ...started, deepest: true, tried: all })).toEqual({ do: "down", level: 0 });
  expect(nextJob({ ...started, deepest: true, tried: all }, true)).toBeNull();
  expect(nextJob(record({ arms: arms(done, done, done, done), tried: all }))).toBeNull();
  // Just over bedrock there's no floor under it
  expect(wayDownLeft(record({ start: { ...START, y: -30 } }), 0)).toBe(false);
});

test("all four sleeves and all four ways down done: back on the floor above, for its other sleeves, then its other ways", () => {
  const two = record({ level: 1, stairs: hubStep(1) + 1, arms: arms(short, short, short, short), tried: { [hubStep(1)]: ["west", "north", "south", "east"] }, floorArms: { "0": arms(done, fresh, short, fresh) } });
  expect(nextJob(two)).toEqual({ do: "sleeve", level: 0, arm: "right" });
  expect(nextJob({ ...two, floorArms: { "0": arms(done, done, short, fresh) } })).toEqual({ do: "sleeve", level: 0, arm: "back" });
  const upDone = { ...two, floorArms: { "0": arms(done, done, short, done) } };
  expect(nextJob(upDone)).toEqual({ do: "down", level: 0 });
  expect(waysLeft(upDone, 0)).toEqual(["north", "south", "east"]); // not the one it has been down
  // With a new way from there, that floor is the lowest again, its sleeves as they were
  const over = { ...upDone, ...withoutWay({ ...upDone, cavePlugs: [{ x: 0, y: 70, z: 0 }, { x: 0, y: 90, z: 0 }], repairs: [{ x: 1, y: 60, z: 1 }] }, 0, "west") };
  expect(over).toMatchObject({ level: 0, stairs: hubStep(0) + 1, deepest: false, floorArms: {}, tried: { [hubStep(0)]: ["west"] }, arms: arms(done, done, short, done) });
  expect(over.cavePlugs.every((p: any) => p.y >= stepAt(START, "west", hubStep(0)).y - 1)).toBe(true);
  expect(over.repairs).toEqual([]);
  expect(nextJob(over)).toEqual({ do: "down", level: 0 });
});

test("the whole of it: from floor to floor down, then back up through every sleeve and way, to the end", () => {
  // Each floor's first two sleeves fail; every way down but forward and back is blocked, and there's nothing under the 3rd floor
  let rec = record();
  const did: string[] = [];
  for (let n = 0; n < 500; n++) {
    const job = nextJob(rec);
    if (!job) break;
    const { level } = job;
    if (job.do === "sleeve") {
      did.push(`${level}${job.arm}`);
      const now = armsAt(rec, level);
      const next = { ...now, [job.arm]: ARMS.indexOf(job.arm) < 2 ? short : done };
      rec = level === rec.level ? { ...rec, arms: next } : { ...rec, floorArms: { ...rec.floorArms, [level]: next } };
      continue;
    }
    const taken = wayTaken(rec, level);
    if (taken !== null) rec = { ...rec, ...withoutWay(rec, level, taken) };
    const way = waysLeft(rec, level)[0];
    const name = ARMS[waysDown(rec, level).indexOf(way)];
    did.push(`${level}>${name}`);
    if (level === 2 || name === "right" || name === "left") rec = { ...rec, ...withoutWay(rec, level, way) };
    else rec = { ...rec, turns: turnsFor(rec, level, way), stairs: hubStep(level + 1) + 1, level: level + 1, arms: arms(), floorArms: { ...rec.floorArms, [level]: armsAt(rec, level) } };
  }
  const floor = (l: number): string[] => ARMS.map((a: string) => `${l}${a}`);
  const ways = (l: number): string[] => ARMS.map((a: string) => `${l}>${a}`);
  const bottom = [...floor(2), ...ways(2)];
  const second = [...floor(1), "1>forward", ...bottom, "1>right", "1>left", "1>back", ...bottom];
  expect(did).toEqual([...floor(0), "0>forward", ...second, "0>right", "0>left", "0>back", ...second]);
  expect(nextJob(rec)).toBeNull();
});

test("every way down starts flat from the room and goes 10 down, and none cuts into the stairs it came down by", () => {
  const h = hubStep(1);
  for (const direction of ["west", "north"] as const) {
    const rec = record({ direction, level: 1, stairs: h + 1 });
    const above = mineStairCells(START, direction, h, 0).walk.map(String);
    const floors = stairFloorCells(START, direction, h + 1);
    const hub = stepAt(START, direction, h);
    const ends = new Set<string>();
    for (const way of waysDown(rec, 1)) {
      const turns = turnsFor(rec, 1, way);
      // The floors above stay where they are
      for (let i = 0; i <= h; i++) expect(stepAt(START, direction, i, turns)).toEqual(stepAt(START, direction, i));
      expect(stepAt(START, direction, hubStep(2), turns).y).toBe(hub.y - 10);
      expect(dirAt(direction, hubStep(2), turns)).toBe(way);
      expect(wayTaken({ ...rec, turns, stairs: h + 4 }, 1)).toBe(way);
      const flight = new Set(flightCells(rec, 1, way).map(String));
      for (const c of flight) expect([way, c, floors.has(c)]).toEqual([way, c, false]);
      // (the last steps down to the room are open to it and to the flat way out of it)
      const room = new Set(floorCells(hub, direction, 1, true, { forward: 0, right: 0, left: 0, back: 0 }, false).map(String));
      for (const c of above) expect([way, c, flight.has(c) && !room.has(c)]).toEqual([way, c, false]);
      ends.add(stepAt(START, direction, hubStep(2), turns).toString());
      // Going on down from there keeps the turn
      expect(turnsFor({ ...rec, turns, level: 2, stairs: hubStep(2) + 1 }, 2, way)).toEqual(turns);
    }
    expect(ends.size).toBe(4);
  }
});

test("looking along the stairs: a cave, water or lava in them or against them; a small pocket and its own mine are nothing", () => {
  const rec = record();
  const cells: Vec3[] = flightCells(rec, 0, "west");
  const mid = cells[Math.floor(cells.length / 2)]!;
  const world = (at: (p: any) => string | null) => (p: any): string | null => at(p) ?? "stone";
  const none = new Set<string>();
  const cave = (size: number) => (p: any): string | null => (p.x <= mid.x && p.x > mid.x - size && p.y === mid.y && p.z >= mid.z && p.z < mid.z + 10 ? "cave_air" : null);
  expect(flightMeets(cells, none, world(() => null))).toBeNull();
  expect(flightMeets(cells, none, world(cave(12)))).toBe("a cave");
  expect(flightMeets(cells, none, world(cave(5)))).toBeNull(); // 50 blocks
  expect(flightMeets(cells, none, world((p) => (p.x === mid.x && p.z === 1 && p.y === mid.y ? "water" : null)))).toBe("water"); // beside it
  expect(flightMeets(cells, none, world((p) => (p.x === mid.x && p.z === 3 && p.y === mid.y ? "lava" : null)))).toBeNull(); // further off
  expect(flightMeets(cells, none, world((p) => (mid.equals(new Vec3(p.x, p.y, p.z)) ? "lava" : null)))).toBe("lava");
  expect(flightMeets(cells, new Set(cells.map(String)), (p) => (cells.some((c) => c.x === p.x && c.y === p.y && c.z === p.z) ? "air" : "stone"))).toBeNull();
  expect(flightMeets(cells, none, () => null)).toBeNull();
});

test("a floor from before each kept its sleeves: one cut short is open again; one it knows nothing of is left alone", () => {
  const rec = record({ level: 2, stairs: hubStep(2) + 1, arms: arms(done, done, done, done), tried: { [hubStep(2)]: ["west", "north", "south", "east"] }, floorsDug: { "1": { forward: 29, right: 0, left: 50, back: 0 } } });
  expect(armsAt(rec, 1).forward).toMatchObject({ dug: 29, blocked: false });
  expect(nextJob(rec)).toEqual({ do: "sleeve", level: 1, arm: "forward" });
  expect(nextJob({ ...rec, floorArms: { "1": arms(short, done, done, done) } })).toEqual({ do: "down", level: 1 });
  expect(nextJob({ ...rec, floorsDug: {}, tried: { ...rec.tried, [hubStep(1)]: ["north", "south", "east"], [hubStep(0)]: ["north", "south", "east"] } })).toBeNull();
});
