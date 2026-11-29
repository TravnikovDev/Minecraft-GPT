// The mine's rooms closed off from caves: which ones are open, on every floor
// the stairs cross, and where it stands to plug an opening.
import { beforeEach, expect, test } from "bun:test";
import { Vec3 } from "vec3";
import { useFakeBot } from "./fakeBody";

const ROOT = `${import.meta.dir}/..`;
const AIR = { name: "air", boundingBox: "empty" };
const STONE = { name: "stone", boundingBox: "block" };
const air = new Set<string>();
useFakeBot({
  entity: { position: new Vec3(0, 64, 0) },
  game: { dimension: "overworld" },
  blockAt: (p: Vec3) => (air.has(`(${p.x}, ${p.y}, ${p.z})`) ? AIR : STONE),
});
const mine = await import(`${ROOT}/src/skills/mine.ts`);
const { ARMS, armDirection, dirAt, floorCells, floorChestSpot, hubStep, judgeRun, mineStairCells, openRooms, ownCellsForRooms, plugStands, PLUGS_AT_ONCE, pokeCellsAsDug, roomSpace, sleeveBase, stepAt, STAIR_HEADROOM, TOO_MANY_OPENINGS, TOO_MANY_ROOM_OPENINGS } = mine;

const START = { x: 0, y: 91, z: 0 };
const arm = (dug: number, blocked = false) => ({ dug, blocked });
const fresh = () => ({ forward: arm(0), right: arm(0), left: arm(0), back: arm(0) });
// On the 6th floor, its room dug; the 5th floor left with none of its sleeves dug
const record = (over: object = {}) => ({
  start: START, direction: "west", stairs: hubStep(5) + 1, branches: 0, bottom: null, level: 5, arms: fresh(), deepest: false,
  turns: [], tried: {}, seals: [], exhausted: false, sidesDone: 0, roomsDone: 5, sideFrom: 0, cavePlugs: [], repairs: [],
  // Nothing but their rooms dug on the floors above
  floorsDug: Object.fromEntries([0, 1, 2, 3, 4].map((l) => [String(l), { forward: 0, right: 0, left: 0, back: 0 }])), ...over,
});
const dig = (cells: Vec3[]): void => { for (const c of cells) air.add(c.toString()); };
const hubOf = (level: number): Vec3 => stepAt(START, "west", hubStep(level));
// A cave 8 by 6 by 8 (big) out from the north side of a floor's room
const caveNorth = (hub: Vec3): void => {
  for (let x = -6; x <= 1; x++) for (let y = -2; y <= 3; y++) for (let z = -9; z <= -2; z++) air.add(hub.offset(x, y, z).toString());
};

beforeEach(() => {
  air.clear();
  const rec = record();
  dig(mineStairCells(START, "west", rec.stairs, rec.level).walk);
  for (let l = 0; l <= 5; l++) dig(roomSpace(START, "west", rec.stairs, l));
});

test("rooms in solid rock are closed", () => {
  const rec = record();
  expect(openRooms(rec, ownCellsForRooms(rec))).toEqual([]);
});

test("a cave beside the room of a floor it's done with is found, though a sleeve was never dug there", () => {
  caveNorth(hubOf(4));
  const rec = record();
  const open = openRooms(rec, ownCellsForRooms(rec));
  expect(open.map((r: any) => r.level)).toEqual([4]);
  // Where the right sleeve would start too: that's cave, not a tunnel of its own
  const right = sleeveBase(hubOf(4), "west", "right").plus(new Vec3(0, 0, -1));
  expect(open[0].holes.some((h: any) => h.x === right.x && h.y === right.y && h.z === right.z)).toBe(true);
  // Plugged, the room is closed
  for (const h of open[0].holes) air.delete(`(${h.x}, ${h.y}, ${h.z})`);
  expect(openRooms(rec, ownCellsForRooms(rec))).toEqual([]);
});

test("a cave where a sleeve was never dug has no pokeholes of its own to plug", () => {
  // Big enough that a sleeve's and its pokeholes' cells are all open in it
  const hub = hubOf(4);
  for (let x = -8; x <= 6; x++) for (let y = -2; y <= 3; y++) for (let z = -30; z <= -2; z++) air.add(hub.offset(x, y, z).toString());
  const rec = record();
  const open = (p: any): boolean => air.has(`(${p.x}, ${p.y}, ${p.z})`);
  expect(pokeCellsAsDug(rec, open)).toEqual([]);
  // A sleeve it did dig there has its pokeholes
  air.clear();
  const sleeves = { forward: 0, right: 12, left: 0, back: 0 };
  dig(floorCells(hub, "west", 4, true, sleeves));
  const dug = record({ floorsDug: { ...record().floorsDug, "4": sleeves } });
  expect(pokeCellsAsDug(dug, open).length).toBe(4 * 2 * 5 * 3);
});

test("the floor it works on counts once its room is dug, whatever else is left to do there", () => {
  caveNorth(hubOf(5));
  const before = record({ roomsDone: 4 });
  expect(openRooms(before, ownCellsForRooms(before))).toEqual([]);
  const after = record();
  expect(openRooms(after, ownCellsForRooms(after)).map((r: any) => r.level)).toEqual([5]);
});

test("the sleeves it dug, on the floors above and on this one, are never openings", () => {
  for (const level of [1, 5]) {
    const hub = hubOf(level);
    dig(floorCells(hub, dirAt("west", hubStep(level)), level, true, { forward: 50, right: 50, left: 50, back: 50 }));
  }
  const all = { forward: 50, right: 50, left: 50, back: 50 };
  const rec = record({ arms: { forward: arm(50), right: arm(50), left: arm(50), back: arm(50) }, floorsDug: { ...record().floorsDug, "1": all } });
  expect(openRooms(rec, ownCellsForRooms(rec))).toEqual([]);
  // Holes knocked in a sleeve's wall by its room don't make it a cave
  const left = sleeveBase(hubOf(1), "west", "left");
  for (const k of [1, 2]) air.add(left.offset(1, 0, k).toString());
  expect(openRooms(rec, ownCellsForRooms(rec))).toEqual([]);
});

test("the stairs' space over the room, higher than the room, is part of what's closed", () => {
  const hub = hubOf(4);
  const top = hub.offset(0, STAIR_HEADROOM, 0);
  expect(roomSpace(START, "west", hubStep(5) + 1, 4).some((c: Vec3) => c.equals(top))).toBe(true);
  // A cave that only meets the stairs up there
  for (let x = -2; x <= 5; x++) for (let y = 0; y <= 5; y++) for (let z = 1; z <= 8; z++) air.add(top.offset(x, y, z).toString());
  const rec = record();
  const open = openRooms(rec, ownCellsForRooms(rec));
  expect(open.find((r: any) => r.level === 4)?.holes.some((h: any) => h.y === top.y && h.z === top.z + 1)).toBe(true);
});

test("a floor with no record of its sleeves is left alone, its room and its pokeholes", () => {
  caveNorth(hubOf(4));
  const { "4": _gone, ...rest } = record().floorsDug as Record<string, unknown>;
  const rec = record({ floorsDug: rest });
  expect(openRooms(rec, ownCellsForRooms(rec))).toEqual([]);
  expect(pokeCellsAsDug(rec, (p: any) => air.has(`(${p.x}, ${p.y}, ${p.z})`))).toEqual([]);
});

test("a floor's chest and the space over it are its own, never an opening", () => {
  // The 6th floor has a chest: its niche open into a cave behind it
  const hub = hubOf(5);
  const chest: Vec3 = floorChestSpot(hub, "west");
  air.add(chest.offset(0, 1, 0).toString());
  for (let x = -4; x <= 4; x++) for (let y = 0; y <= 4; y++) for (let z = 1; z <= 6; z++) air.add(chest.offset(x, y, z).toString());
  const rec = record();
  for (const r of openRooms(rec, ownCellsForRooms(rec))) for (const h of r.holes) expect(new Vec3(h.x, h.y, h.z).equals(chest.offset(0, 1, 0))).toBe(false);
});

test("a tunnel it dug is told from a cave by its walls, over its whole length; in between it can't tell", () => {
  const hub = hubOf(4);
  for (const a of ARMS) {
    const base = sleeveBase(hub, "west", a);
    const way = armDirection(a, "west");
    expect(judgeRun(base, way, 10, () => true)).toBe("dug");
    expect(judgeRun(base, way, 10, () => false)).toBe("cave");
    expect(judgeRun(base, way, 0, () => true)).toBe("cave");
    // Holes by the room don't matter in a long sleeve; a wall gone half its length is neither
    const gone = (n: number) => (p: Vec3) => Math.max(Math.abs(p.x - base.x), Math.abs(p.z - base.z)) > n;
    expect(judgeRun(base, way, 50, gone(5))).toBe("dug");
    expect(judgeRun(base, way, 50, gone(28))).toBe("unsure");
    // Nearly all its walls gone: still not called a cave
    expect(judgeRun(base, way, 15, gone(13))).toBe("unsure");
  }
});

test("it plugs from beside the opening, else from in reach; never from its own column or where it can't stand", () => {
  // A 3 by 3 room with its floor at y 31
  const columns = new Map<string, number>();
  for (let x = 0; x <= 2; x++) for (let z = 0; z <= 2; z++) columns.set(`${x},${z}`, 31);
  const hole = { x: 3, y: 31, z: 0 };
  expect(plugStands(hole, columns, () => true)[0]).toEqual(new Vec3(2, 31, 0));
  // A furnace stands there: from another column
  const others = plugStands(hole, columns, (p: any) => !(p.x === 2 && p.z === 0));
  expect(others.length).toBeGreaterThan(0);
  expect(others.some((p: Vec3) => p.x === 2 && p.z === 0)).toBe(false);
  // A hole in the floor under (1, 1)
  expect(plugStands({ x: 1, y: 30, z: 1 }, columns, () => true).some((p: Vec3) => p.x === 1 && p.z === 1)).toBe(false);
  expect(plugStands(hole, columns, () => false)).toEqual([]);
});

test("a room in the middle of a cave, its floor and stairs whole, has more than 64 openings and can still be closed", async () => {
  const { stairFloorCells } = mine;
  // The deepest floor, with no chest: no stairs going on down cover a side of it
  const hub = hubOf(4);
  const stairs = hubStep(4) + 1;
  air.clear();
  dig(mineStairCells(START, "west", stairs, 4).walk);
  for (let l = 0; l <= 4; l++) dig(roomSpace(START, "west", stairs, l));
  const space: Vec3[] = roomSpace(START, "west", stairs, 4);
  const keep = new Set<string>([...mineStairCells(START, "west", stairs, 4).keep.map((c: Vec3) => c.toString()), ...stairFloorCells(START, "west", stairs)]);
  for (const c of space) if (c.y === hub.y) keep.add(c.offset(0, -1, 0).toString());
  for (let x = -12; x <= 10; x++) for (let y = -3; y <= 8; y++) for (let z = -8; z <= 8; z++) {
    const c = hub.offset(x, y, z);
    if (!keep.has(c.toString())) air.add(c.toString());
  }
  const rec = record({ stairs, level: 4, roomsDone: 4 });
  const room = openRooms(rec, ownCellsForRooms(rec)).find((r: any) => r.level === 4);
  expect(room.holes.length).toBeGreaterThan(TOO_MANY_OPENINGS);
  expect(room.holes.length).toBeLessThanOrEqual(TOO_MANY_ROOM_OPENINGS);
  expect(TOO_MANY_ROOM_OPENINGS).toBeLessThanOrEqual(3 * PLUGS_AT_ONCE);
});

test("a floor it has no record of: nothing there is a way in from outside, however open it is", async () => {
  const { unknownFloorCells, waysInFromOutside, mineSpace } = mine;
  // A sleeve dug there, its far end open to the sky; no record of it
  const hub = hubOf(3);
  const right = sleeveBase(hub, "west", "right");
  for (let k = 1; k <= 12; k++) for (let dy = 0; dy < 3; dy++) air.add(right.offset(0, dy, -k).toString());
  for (let dy = 3; dy <= 60; dy++) air.add(right.offset(0, dy, -12).toString());
  const { "3": _gone, ...rest } = record().floorsDug as Record<string, unknown>;
  const rec = record({ floorsDug: rest });
  const unknown: Vec3[] = unknownFloorCells(rec);
  const keys = new Set(unknown.map((c) => c.toString()));
  const space: Vec3[] = mineSpace(rec);
  const openCells = space.filter((c) => air.has(c.toString()));
  // Its room and the stairs through it looked out from, as before: the sleeve's mouth would be sealed
  expect(waysInFromOutside(space, openCells, () => false).length).toBeGreaterThan(0);
  expect(waysInFromOutside(space, openCells.filter((c) => !keys.has(c.toString())), () => false, unknown)).toEqual([]);
});
