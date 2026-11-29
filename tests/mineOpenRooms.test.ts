// The mine's rooms closed off from caves: which ones are open, on every floor
// the stairs cross, and where it stands to plug an opening.
import { beforeEach, expect, test } from "bun:test";
import { Vec3 } from "vec3";
import { useFakeBot } from "./fakeBody";

const ROOT = `${import.meta.dir}/..`;
const AIR = { name: "air", boundingBox: "empty" };
const STONE = { name: "stone", boundingBox: "block" };
const air = new Set<string>();
let bag: Array<{ name: string; count: number }> = [];
const fakeBot: any = {
  entity: { position: new Vec3(0, 64, 0) },
  entities: {},
  health: 20,
  game: { dimension: "overworld" },
  registry: require(`${ROOT}/node_modules/prismarine-registry`)("1.20.4"),
  inventory: { items: () => bag, emptySlotCount: () => 36 - bag.length, slots: [] },
  findBlocks: () => [],
  blockAt: (p: Vec3) => (air.has(`(${p.x}, ${p.y}, ${p.z})`) ? AIR : STONE),
};
const persistence = await import(`${ROOT}/src/managers/persistenceManager.ts`);
const mine = await import(`${ROOT}/src/skills/mine.ts`);
const { airPockets, ARMS, armDirection, caveHooks, caveOpenings, dirAt, floorCells, floorChestSpots, hubStep, judgeRun, measurePokes, mineStairCells, openRooms, ownCells, ownCellsForRooms, passageCells, pokeDug, plugStands, PLUGS_AT_ONCE, roomSpace, sleeveBase, stepAt, STAIR_HEADROOM, throwSpot, TOO_MANY_OPENINGS, tunnelCells, TOO_MANY_ROOM_OPENINGS } = mine;

const START = { x: 0, y: 91, z: 0 };
const arm = (dug: number, blocked = false) => ({ dug, blocked });
const fresh = () => ({ forward: arm(0), right: arm(0), left: arm(0), back: arm(0) });
// On the 6th floor, its room dug; the 5th floor left with none of its sleeves dug
const record = (over: object = {}) => ({
  start: START, direction: "west", stairs: hubStep(5) + 1, branches: 0, bottom: null, level: 5, arms: fresh(), deepest: false,
  turns: [], tried: {}, seals: [], exhausted: false, sidesDone: 0, roomsDone: 5, sideFrom: 0, cavePlugs: [], repairs: [], floorArms: {},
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
  useFakeBot(fakeBot);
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
  expect(measurePokes(rec)).toEqual({});
  expect(tunnelCells(rec)).toEqual([]);
  // A sleeve it did dig there has its pokeholes, the length they were dug
  air.clear();
  const sleeves = { forward: 0, right: 12, left: 0, back: 0 };
  dig(floorCells(hub, "west", 4, true, sleeves, (_a: string, k: number, sd: number) => (k === 6 && sd === 1 ? 2 : 5)));
  const dug = record({ floorsDug: { ...record().floorsDug, "4": sleeves } });
  expect(measurePokes(dug)).toEqual({ "4 right": "55255555" });
  expect(tunnelCells({ ...dug, pokesDug: measurePokes(dug) }).length).toBe(12 * 3 + (7 * 5 + 2) * 3);
});

// A floor whose right sleeve is 12 long, one pokehole of it `length` long with
// a cavern right beyond, where the rest of the pokehole was planned
const intoCavern = (length: number): { rec: any; cell: Vec3; across: Vec3 } => {
  const hub = hubOf(4);
  const sleeves = { forward: 0, right: 12, left: 0, back: 0 };
  dig(floorCells(hub, "west", 4, true, sleeves, (_a: string, k: number, sd: number) => (k === 6 && sd === 1 ? length : 5)));
  // The right sleeve goes north: its right side is east
  const cell: Vec3 = sleeveBase(hub, "west", "right").offset(0, 0, -6);
  const across = new Vec3(1, 0, 0);
  for (let q = length + 1; q <= length + 8; q++) for (let y = -2; y <= 5; y++) for (let z = -1; z <= 1; z++) air.add(cell.plus(across.scaled(q)).offset(0, y, z).toString());
  return { rec: record({ floorsDug: { ...record().floorsDug, "4": sleeves } }), cell, across };
};
const bigHoles = (rec: any): string[] => {
  const own = ownCells(rec);
  const open = (p: any): boolean => air.has(`(${p.x}, ${p.y}, ${p.z})`);
  const holes = airPockets(caveOpenings(tunnelCells(rec), own, open), own, (p: any) => (open(p) ? "air" : "stone")).filter((p: any) => p.big).flatMap((p: any) => p.holes);
  return [...new Set<string>(holes.map((h: any) => `(${h.x}, ${h.y}, ${h.z})`))].sort();
};

test("cave air where a pokehole was only planned is never its own: the whole way out into the cave is found, and plugged it's closed", () => {
  for (const length of [1, 3]) {
    air.clear();
    const { rec, cell, across } = intoCavern(length);
    const known = { ...rec, pokesDug: measurePokes(rec) };
    expect(pokeDug(known, 4, "right", 6, 1)).toBe(length);
    const face = [0, 1, 2].map((dy) => cell.plus(across.scaled(length + 1)).offset(0, dy, 0).toString()).sort();
    expect(bigHoles(known)).toEqual(face);
    for (const h of face) air.delete(h);
    expect(bigHoles(known)).toEqual([]);
  }
  // By its record alone too, however it looks now
  air.clear();
  const { rec, cell, across } = intoCavern(2);
  expect(bigHoles({ ...rec, pokesDug: { "4 right": "55255555" } })).toContain(cell.plus(across.scaled(3)).toString());
  // One never dug, with the cave right beside its sleeve: the sleeve opens into it
  air.clear();
  const bare = intoCavern(0);
  expect(bigHoles({ ...bare.rec, pokesDug: { "4 right": "55-55555" } })).toContain(bare.cell.plus(bare.across).toString());
  air.clear();
  intoCavern(2);
  // Closed at its mouth: it's no tunnel of its own any more
  const mouth = [0, 1, 2].map((dy) => cell.plus(across).offset(0, dy, 0));
  for (const c of mouth) air.delete(c.toString());
  expect(bigHoles({ ...rec, pokesDug: { "4 right": "55055555" } })).toEqual([]);
});

test("a pokehole not loaded yet isn't measured, and what isn't known is never looked out from", () => {
  const { rec } = intoCavern(1);
  const was = fakeBot.blockAt;
  fakeBot.blockAt = (p: Vec3) => (p.x > sleeveBase(hubOf(4), "west", "right").x ? null : was(p));
  try {
    const got = measurePokes(rec)["4 right"] ?? "";
    expect(got[2] ?? "-").toBe("-");
    expect(got[3]).toBe("5"); // its other side is loaded
  } finally {
    fakeBot.blockAt = was;
  }
  expect(tunnelCells(rec).length).toBe(12 * 3);
});

test("a pokehole stops before cave air in its plan, and any digging before a column its bag has no room for", async () => {
  const { rec, cell, across } = intoCavern(1);
  await persistence.addPlace({ kind: "mine", name: "shelter mine", dimension: "overworld", ...START, details: { ...rec, start: undefined, bottom: undefined, done: true, endsAt: hubOf(0), depth: hubStep(0), pokesDug: { "4 right": "55155555" } } });
  const log = console.log;
  const said: string[] = [];
  console.log = (l: unknown) => void said.push(String(l));
  try {
    const { before, after } = caveHooks("poke", "east", 3);
    expect(await before(cell.plus(across.scaled(2)), 2)).toBe("stop");
    // The one it digs out of the rock is still its own
    expect(await before(cell.plus(across), 1)).toBe("go");
    // As soon as it's dug, what's ahead of it is closed off (before the drops
    // are picked up: they may lie out in the cave)
    expect(await after(cell.plus(across), 1)).toBe("stop");
    expect(said.some((l) => l.includes("plugged 0 of 4"))).toBe(true); // (its whole face and the block under it; it has nothing to plug with here)
    // Dug again, it stops at its own plug (the cave behind it stays closed)
    const at = cell.plus(across.scaled(-1));
    for (const dy of [0, 1, 2]) air.delete(at.offset(0, dy, 0).toString());
    expect(await caveHooks("poke", "west", 3).before(at, 1)).toBe("go");
    await mine.patchMine(() => ({ cavePlugs: [{ x: at.x, y: at.y + 1, z: at.z }] }));
    expect(await caveHooks("poke", "west", 3).before(at, 1)).toBe("stop");
    for (const dy of [0, 1, 2]) air.add(at.offset(0, dy, 0).toString());
    expect(await caveHooks("poke", "west", 3).before(at, 1)).toBe("go"); // (dug out since)
    // Rock ahead: on it goes
    const other = caveHooks("poke", "west", 3);
    expect(await other.after(cell.minus(across), 1)).toBe("go");
    bag = Array.from({ length: 33 }, () => ({ name: "stone", count: 64 }));
    expect(await before(cell.plus(across), 1)).toBe("full");
    expect(await caveHooks("sleeve", "north", 3).before(cell.offset(0, 0, -1), 1)).toBe("full");
    bag = bag.slice(1);
    expect(await before(cell.plus(across), 1)).toBe("go");
  } finally {
    console.log = log;
    bag = [];
    await persistence.updateMemory({ places: [] });
  }
});

test("its walks' passages end where its tunnels do: never on into the rock or the cave past a pokehole or a sleeve it's done with, nor through a plug", () => {
  const { rec, cell, across } = intoCavern(1);
  const plug = cell.plus(across).offset(0, 1, 0);
  const has = (r: any, p: Vec3): boolean => passageCells(r).some((c: Vec3) => c.equals(p));
  const known = { ...rec, pokesDug: { "4 right": "55155555" }, cavePlugs: [{ x: plug.x, y: plug.y, z: plug.z }] };
  expect(has(known, cell)).toBe(true);
  expect(has(known, cell.plus(across))).toBe(true);
  expect(has(known, plug)).toBe(false);
  expect(has(known, cell.plus(across.scaled(2)))).toBe(false);
  // Not dug yet, it's still one to be
  expect(has(rec, cell.plus(across.scaled(2)))).toBe(true);
  const end = sleeveBase(hubOf(5), "west", "right");
  expect(has(record({ arms: { ...fresh(), right: arm(12) } }), end.offset(0, 0, -13))).toBe(true);
  expect(has(record({ arms: { ...fresh(), right: arm(12, true) } }), end.offset(0, 0, -13))).toBe(false);
  expect(has(record({ arms: { ...fresh(), right: arm(12, true) } }), end.offset(0, 0, -12))).toBe(true);
});

test("things are thrown away into a sleeve it's done with, never one it still works in", () => {
  const all = { forward: 50, right: 50, left: 50, back: 50 };
  const doneArm = { dug: 50, blocked: false, pokedTo: 50, pokesLeft: 50 };
  // On the floor it works on: the forward sleeve done, the right one's pokeholes still to dig
  const rec = record({ arms: { ...fresh(), forward: doneArm, right: { dug: 50, blocked: false, pokedTo: 0, pokesLeft: 12 } } });
  const at = throwSpot(rec, 5);
  expect(at.stand.equals(sleeveBase(hubOf(5), "west", "forward"))).toBe(true);
  expect(at.toward.x).toBeLessThan(at.stand.x - 4);
  expect(throwSpot(record({ arms: { ...fresh(), forward: { dug: 20, blocked: false } } }), 5)).toBe(null); // (it digs that one next)
  // None it's done with: one it doesn't dig next
  const later = throwSpot(record({ arms: { ...fresh(), forward: { dug: 20, blocked: false }, left: { dug: 20, blocked: false } } }), 5);
  expect(later.stand.equals(sleeveBase(hubOf(5), "west", "left"))).toBe(true);
  expect(throwSpot(record({ floorsDug: { ...record().floorsDug, "2": all } }), 2)).not.toBe(null);
  expect(throwSpot(record(), 2)).toBe(null);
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
  expect(measurePokes(rec)).toEqual({});
});

test("a floor's chest and the space over it are its own, never an opening", () => {
  // The 6th floor has a chest: its niche open into a cave behind it
  const hub = hubOf(5);
  const chest: Vec3 = floorChestSpots(hub, "west")[0];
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
