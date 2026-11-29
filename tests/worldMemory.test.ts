// Everything it knows is kept for each world and used at any distance: its
// chests (each once, in their dimension), its own items, and where things are.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Vec3 } from "vec3";
import { useFakeBot } from "./fakeBody";

const ROOT = `${import.meta.dir}/..`;
const registry = require(`${ROOT}/node_modules/prismarine-registry`)("1.20.4");
const HOME = { x: 0, y: 64, z: 0 };
// What stands where; seen only within sight of it
const blocks = new Map<string, { name: string; props?: Record<string, string> }>();
const key = (p: any): string => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
const SIGHT = 80;
let bag: Array<{ name: string; count: number }> = [];
let worn: Record<number, { name: string }> = {};
const listeners: Array<() => void> = [];
const fake: any = {
  entity: { position: new Vec3(0.5, 64, 0.5) },
  entities: {},
  health: 20,
  registry,
  version: "1.20.4",
  game: { dimension: "overworld", gameMode: "survival" },
  inventory: { items: () => bag, emptySlotCount: () => 20, get slots() { return worn; }, on: (_e: string, f: () => void) => void listeners.push(f) },
  findBlock: () => null,
  findBlocks: () => [],
  blockAt: (p: any) => {
    if (Math.hypot(p.x - fake.entity.position.x, p.z - fake.entity.position.z) > SIGHT) return null;
    const b = blocks.get(key(p));
    return { name: b?.name ?? "air", boundingBox: b ? "block" : "empty", position: new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)), getProperties: () => b?.props ?? {} };
  },
  on() {}, off() {}, once() {}, removeListener() {}, chat() {}, whisper() {},
};
useFakeBot(fake);
// Where it went to see something it knows of
const wentTo: string[] = [];
const goToKnown = { ...(await import(`${ROOT}/src/actions/goToKnown.ts`)) };
mock.module(`${ROOT}/src/actions/goToKnown.ts`, () => ({
  ...goToKnown,
  goToKnown: async (at: any) => {
    wentTo.push(key(at));
    fake.entity.position = new Vec3(at.x + 2.5, at.y, at.z + 0.5);
    return { ok: true, value: undefined };
  },
}));
afterAll(() => void mock.module(`${ROOT}/src/actions/goToKnown.ts`, () => ({ ...goToKnown })));
const persistence = await import(`${ROOT}/src/managers/persistenceManager.ts`);
const session = await import(`${ROOT}/src/core/session.ts`);
const storage = await import(`${ROOT}/src/actions/storage.ts`);
const items = await import(`${ROOT}/src/core/ownItems.ts`);
const { chestLine, floorLine, placeLines, whereThings } = await import(`${ROOT}/src/skills/whereThings.ts`);
const { whereIs } = await import(`${ROOT}/src/commands/WhereIs.ts`);
const { floorNotes, hubStep, stepAt, writeDownFloors } = await import(`${ROOT}/src/skills/mine.ts`);

const NETHER = "the_nether";
const chest = (x: number, contents: Record<string, number> | null, over: object = {}) => ({ x, y: 64, z: 0, dimension: "overworld", contents, seenAt: 1000, own: true, ...over });
const stand = (x: number, name = "chest", props: Record<string, string> = { type: "single", facing: "north" }, z = 0): void => void blocks.set(`${x},64,${z}`, { name, props });

beforeEach(async () => {
  useFakeBot(fake);
  blocks.clear();
  wentTo.length = 0;
  bag = [];
  worn = {};
  listeners.length = 0;
  fake.health = 20;
  fake.game.dimension = "overworld";
  fake.entity.position = new Vec3(0.5, 64, 0.5);
  await persistence.updateMemory({ places: [], chests: [], carried: undefined, bed: undefined, endgame: undefined });
});
afterAll(() => persistence.updateMemory({ places: [], chests: [], carried: undefined, bed: undefined, endgame: undefined }));

test("a double chest's other half, from its block", () => {
  const half = (type: string, facing: string, name = "chest") => storage.otherHalf({ name, position: { x: 10, y: 64, z: 10 }, getProperties: () => ({ type, facing }) });
  expect(half("left", "north")).toEqual({ x: 11, y: 64, z: 10 });
  expect(half("right", "north")).toEqual({ x: 9, y: 64, z: 10 });
  expect(half("right", "south")).toEqual({ x: 11, y: 64, z: 10 });
  expect(half("left", "south")).toEqual({ x: 9, y: 64, z: 10 });
  expect(half("left", "east")).toEqual({ x: 10, y: 64, z: 11 });
  expect(half("left", "west")).toEqual({ x: 10, y: 64, z: 9 });
  expect(half("single", "north")).toBeNull();
  expect(half("left", "north", "barrel")).toBeNull();
});

test("a chest is remembered once under either half; one half gone leaves the other, not known any more; another dimension is another chest", async () => {
  await session.rememberChest(chest(5, { dirt: 1 }));
  await session.rememberChest(chest(6, { dirt: 2 }, { own: undefined, half: { x: 5, y: 64, z: 0 }, seenAt: 5 }));
  expect(session.loadChests()).toEqual([chest(6, { dirt: 2 }, { half: { x: 5, y: 64, z: 0 }, seenAt: 5 })]);
  await session.rememberChest(chest(5, { gold_ingot: 3 }, { dimension: NETHER }));
  expect(session.loadChests().length).toBe(2);
  await session.forgetChest({ x: 6, y: 64, z: 0, dimension: "overworld" });
  const left = session.loadChests();
  expect(left.find((c: any) => c.dimension === "overworld")).toMatchObject({ x: 5, contents: null, own: true });
  expect(left.find((c: any) => c.dimension === "overworld").half).toBeUndefined();
  expect(left.find((c: any) => c.dimension === NETHER).contents).toEqual({ gold_ingot: 3 });
});

test("the same spot in another dimension is another place", async () => {
  await persistence.addPlace({ kind: "furnace", x: 1, y: 2, z: 3, dimension: "overworld" });
  await persistence.addPlace({ kind: "furnace", x: 1, y: 2, z: 3, dimension: NETHER });
  expect(persistence.getPlaces("furnace").map((p: any) => p.dimension).sort()).toEqual(["overworld", NETHER]);
  // What it will build has its kinds already
  for (const kind of ["pier", "house", "storage"]) await persistence.addPlace({ kind, x: 9, y: 64, z: 9, details: { chests: [{ x: 9, y: 64, z: 10 }] } });
  expect(placeLines().join("; ")).toContain("my fishing pier at 9, 64, 9");
});

test("what it has stored counts at any distance, each chest once; how far off only says what a trip is worth", async () => {
  await persistence.updateMemory({ chests: [chest(10, { cobblestone: 100, diamond: 2, oak_log: 30 }, { half: { x: 11, y: 64, z: 0 } }), chest(700, { cobblestone: 50, diamond: 3, oak_log: 5 }), chest(10, { diamond: 64 }, { dimension: NETHER })] });
  expect([storage.storedNear("cobblestone"), storage.storedNear("diamond"), storage.storedNear("oak_log")]).toEqual([150, 5, 35]);
  fake.entity.position = new Vec3(2000.5, 64, 0.5);
  expect(storage.storedNear("diamond")).toBe(5);
  expect([storage.worthTrip("diamond"), storage.worthTrip("iron_ingot")]).toEqual([Infinity, Infinity]);
  expect(storage.worthTrip("oak_log")).toBeGreaterThan(storage.worthTrip("cobblestone"));
  expect([storage.storedInReach("diamond"), storage.storedInReach("oak_log"), storage.storedInReach("cobblestone")]).toEqual([5, 0, 0]);
  fake.game.dimension = NETHER;
  expect(storage.storedNear("diamond")).toBe(64);
  // Asked where they are: every dimension, and which one
  fake.game.dimension = "overworld";
  const told = storage.whereStored("diamond").join("; ");
  expect(told).toContain("10, 64, 0");
  expect(told).toContain("700, 64, 0");
  expect(told).toContain("in the Nether");
});

test("a chest out of sight is gone to and looked at; one that's gone is forgotten, and the next is used", async () => {
  await persistence.updateMemory({ chests: [chest(400, { diamond: 1 }), chest(600, { diamond: 2 }), chest(5, { dirt: 9 })] });
  stand(600);
  stand(5);
  const holds = (c: Record<string, number>): boolean => (c["diamond"] ?? 0) > 0;
  // Only looking: nothing is walked to, and nothing it can't see is forgotten
  expect(await storage.chooseChest(holds, true, [], { go: false })).toBeNull();
  expect([wentTo.length, session.loadChests().length]).toEqual([0, 3]);
  const found = await storage.chooseChest(holds, true);
  expect(found.position.x).toBe(600);
  expect(wentTo).toEqual(["400,64,0", "600,64,0"]);
  expect(session.loadChests().map((c: any) => c.x).sort()).toEqual([5, 600]);
  // Not further than it's worth, and never into another dimension
  wentTo.length = 0;
  fake.entity.position = new Vec3(0.5, 64, 0.5);
  expect(await storage.chooseChest(holds, true, [], { within: 100 })).toBeNull();
  fake.game.dimension = NETHER;
  expect(await storage.chooseChest(holds, true)).toBeNull();
  expect(wentTo).toEqual([]);
  // Putting things away: never a trip to what's out of sight
  fake.game.dimension = "overworld";
  fake.entity.position = new Vec3(590.5, 64, 100.5);
  await storage.chooseChest();
  expect(wentTo).toEqual([]);
});

test("a chest it skips is skipped under either half, but not one that only stands beside it", async () => {
  await persistence.updateMemory({ chests: [chest(5, { dirt: 1 }, { half: { x: 6, y: 64, z: 0 } }), chest(7, { dirt: 2 })] });
  for (const x of [5, 6, 7]) stand(x);
  const holds = (): boolean => true;
  expect((await storage.chooseChest(holds, true, [new Vec3(6, 64, 0)])).position.x).toBe(7);
});

test("ordinary things far off come from its chests only after the other ways; precious ones at once", async () => {
  const { SOURCES } = await import(`${ROOT}/src/skills/world.ts`);
  await persistence.updateMemory({ chests: [chest(900, { oak_log: 40, diamond: 3 })] });
  const way = (m: string): string[] => SOURCES.filter((s: any) => s.gets(m)).map((s: any) => s.name);
  const logs = way("oak_log");
  expect(logs[0]).not.toContain("chests");
  expect(logs.at(-1)).toBe("fetching from my far chests");
  expect(way("diamond")[0]).toBe("taking from my chests");
  // Close by: its chests first
  fake.entity.position = new Vec3(890.5, 64, 0.5);
  expect(way("oak_log")[0]).toBe("taking from my chests");
});

test("double chests it comes near are told by their blocks, and counted as two blocks", async () => {
  const { checkPlacesNearby, resetPlaceChecks } = await import(`${ROOT}/src/actions/placeCheck.ts`);
  const { chestsNear } = await import(`${ROOT}/src/skills/capabilities.ts`);
  // Too little in them to tell from memory
  await persistence.updateMemory({ chests: [chest(5, { dirt: 1 }, { seenAt: 1 }), chest(6, { dirt: 7 }, { seenAt: 9 }), chest(8, { dirt: 3 })] });
  stand(5, "chest", { type: "left", facing: "north" });
  stand(6, "chest", { type: "right", facing: "north" });
  stand(8);
  resetPlaceChecks();
  expect(chestsNear(HOME)).toBe(3);
  await checkPlacesNearby();
  expect(session.loadChests().length).toBe(2);
  expect(session.loadChests().find((c: any) => c.half)).toMatchObject({ x: 6, contents: { dirt: 7 }, half: { x: 5, y: 64, z: 0 } });
  expect(chestsNear(HOME)).toBe(3);
  expect(storage.storedNear("dirt")).toBe(10);
});

test("its own items are saved as they change, bag and worn, and are known at a death that emptied the bag", async () => {
  const stop = items.watchOwnItems(fake);
  bag = [{ name: "diamond", count: 3 }, { name: "cobblestone", count: 64 }, { name: "cobblestone", count: 10 }];
  worn = { 6: { name: "iron_chestplate" }, 45: { name: "shield" } };
  await items.saveItemsNow();
  expect(items.savedItems()).toMatchObject({ items: { diamond: 3, cobblestone: 74 }, worn: { torso: "iron_chestplate", "off-hand": "shield" }, x: 0, y: 64, z: 0, dimension: "overworld" });
  const at = items.savedItems().at;
  await items.saveItemsNow(); // nothing changed
  expect(items.savedItems().at).toBe(at);
  expect(listeners.length).toBe(1);
  stop();
  // Dead, its bag emptied already: not saved over, and still known
  bag = [];
  worn = {};
  expect(items.itemsAtDeath()).toEqual({ diamond: 3, cobblestone: 74, iron_chestplate: 1, shield: 1 });
  const { clearLastDeath, getLastDeath, recordDeath } = await import(`${ROOT}/src/actions/recovery.ts`);
  recordDeath();
  expect(getLastDeath()).toMatchObject({ itemCount: 79, items: { diamond: 3, iron_chestplate: 1 } });
  expect(persistence.getMemory().lastDeath.items.shield).toBe(1);
  expect(persistence.getMemory().deaths.at(-1).items.diamond).toBe(3);
  clearLastDeath();
});

test("where everything is: home, each floor with what's on it, fields, portals and chests, whatever the distance and dimension", async () => {
  const mine = { x: 0, y: 100, z: 0 };
  const room: Vec3 = stepAt(mine, "west", hubStep(1));
  await persistence.addPlace({ kind: "basement", name: "shelter", ...HOME, dimension: "overworld", details: { start: { x: 9, y: 70, z: 0 } } });
  await persistence.addPlace({ kind: "farm", name: "my farm", x: 20, y: 64, z: 5, dimension: "overworld", details: { seed: "wheat_seeds" } });
  const arm = { dug: 0, blocked: false };
  await persistence.addPlace({ kind: "mine", name: "shelter mine", ...mine, dimension: "overworld", details: { direction: "west", depth: 20, stairs: hubStep(1) + 1, done: true, endsAt: mine, level: 1, roomsDone: 1, arms: { forward: { dug: 12, blocked: false }, right: arm, left: arm, back: arm }, floorsDug: { "0": { forward: 50, right: 0, left: 0, back: 0 } } } });
  await persistence.addPlace({ kind: "crafting_table", x: room.x, y: room.y, z: room.z + 1, dimension: "overworld" });
  await session.rememberChest({ x: room.x - 1, y: room.y, z: room.z + 2, dimension: "overworld", contents: { coal: 5 }, seenAt: Date.now(), own: true });
  await session.rememberChest(chest(40, { gold_ingot: 7 }, { dimension: NETHER, seenAt: Date.now() }));
  await persistence.updateMemory({ endgame: { netherPortal: { x: 1, y: 2, z: 3 }, stronghold: { x: 1500, y: 30, z: -900 } } });
  fake.entity.position = new Vec3(5000.5, 64, 5000.5);
  const floors = floorNotes();
  expect(floors.map((f: any) => f.name)).toEqual(["1st floor", "2nd floor"]);
  expect(floors[1]).toMatchObject({ floor: 2, room: { x: room.x, y: room.y, z: room.z }, table: { x: room.x, y: room.y, z: room.z + 1 }, sleeves: { forward: 12 } });
  expect(floorLine(floors[1])).toContain(`the 2nd floor of my mine at ${room.x}, ${room.y}, ${room.z}: crafting table at`);
  // And written in this world's file, for anything that reads it
  await writeDownFloors();
  expect((persistence.getPlaces("mine")[0]!.details as any).floors).toEqual(floors);
  const all = whereThings();
  for (const part of ["my shelter at 0, 64, 0", "my farm, a field (wheat seeds) at 20, 64, 5", "2nd floor of my mine", "the stronghold at 1500, 30, -900", "5 coal", "40, 64, 0 (in the Nether): 7 gold ingot"]) expect(all).toContain(part);
  expect(whereIs("floor", "2nd")).toContain(`${room.x}, ${room.y}, ${room.z}`);
  expect(whereIs("floor", "9")).toContain("I have no floor 9 yet");
  expect(whereIs("home", null)).toContain("My shelter at 0, 64, 0");
  expect(whereIs("built", null)).toContain("field");
  expect(chestLine(chest(3, null, { seenAt: 0 }))).toContain("never looked in");
  expect(chestLine(chest(3, null))).toContain("not known since it changed");
  // In the Nether too: as written down with the mine
  fake.game.dimension = NETHER;
  expect(whereIs("floor", "2")).toContain(`${room.x}, ${room.y}, ${room.z} (in the Overworld)`);
  expect(whereThings()).toContain("2nd floor of my mine");
});

// The folder memory is really kept in (fixed when the first test file loaded it), from its own line
const worldsFolder = async (): Promise<string> => {
  const log = console.log;
  let line = "";
  console.log = (...a: unknown[]) => void (line ||= a.join(" "));
  await persistence.useWorld(`dddd${String(Date.now()).slice(-12)}`);
  console.log = log;
  const dir = dirname(/, (\/.*\.json)\)/.exec(line)![1]!);
  mkdirSync(dir, { recursive: true });
  return dir;
};

test("each world keeps its own; chests side by side stay as they are until their blocks are seen, whatever is in them", async () => {
  const before = persistence.currentWorldId();
  const dir = await worldsFolder();
  const [a, b] = ["aaaa000000000001", "bbbb000000000002"];
  const fish = { cod: 10, salmon: 5, pufferfish: 2 };
  const four = [5, 6, 7, 8].map((x) => chest(x, { ...fish, cobblestone: 250 }, { seenAt: x }));
  const file = join(dir, `${a}.json`);
  writeFileSync(file, JSON.stringify({ version: 2, memory: { chests: four }, lore: { events: [] } }));
  try {
    for (let go = 0; go < 2; go++) {
      await persistence.useWorld(a);
      expect(session.loadChests()).toEqual(four);
      expect(storage.storedNear("cobblestone")).toBe(1000);
      await persistence.useWorld(b);
      expect([session.loadChests().length, items.savedItems()]).toEqual([0, null]);
    }
    await persistence.useWorld(a);
    bag = [{ name: "diamond", count: 5 }];
    await items.saveItemsNow();
    await persistence.useWorld(b);
    await persistence.useWorld(a);
    expect(items.savedItems().items).toEqual({ diamond: 5 });
    // Seen: barrels are never halves of anything
    const { checkPlacesNearby, resetPlaceChecks } = await import(`${ROOT}/src/actions/placeCheck.ts`);
    for (const x of [5, 6, 7, 8]) stand(x, "barrel", {});
    resetPlaceChecks();
    await checkPlacesNearby();
    expect(session.loadChests().map((c: any) => [c.x, c.block, c.half, c.contents?.cobblestone]).sort()).toEqual([5, 6, 7, 8].map((x) => [x, "barrel", undefined, 250]));
    expect(readFileSync(file, "utf8")).toContain("barrel");
    expect(existsSync(`${file}.before-double-chests.bak`)).toBe(false);
  } finally {
    await persistence.useWorld(before ?? "cccc000000000003");
  }
});

const block = (x: number): any => fake.blockAt(new Vec3(x, 64, 0));
const known = (): any[] => session.loadChests().map((c: any) => [c.x, c.half?.x ?? null, c.contents]).sort((m: any, n: any) => m[0] - n[0]);

test("its blocks put a wrong pair right: each is a chest of its own, and neither is known inside", async () => {
  await persistence.updateMemory({ chests: [chest(5, { dirt: 9 }, { half: { x: 6, y: 64, z: 0 } })] });
  stand(5);
  stand(6);
  await storage.noteChest(block(5), null);
  expect(known()).toEqual([[5, null, null], [6, null, null]]);
  expect(session.loadChests().every((c: any) => c.own)).toBe(true);
  // Opened, it knows that one; the other is still a chest of its own
  await persistence.updateMemory({ chests: [chest(5, { dirt: 9 }, { half: { x: 6, y: 64, z: 0 } })] });
  await storage.noteChest(block(5), { dirt: 4 });
  expect(known()).toEqual([[5, null, { dirt: 4 }], [6, null, null]]);
  // Paired the other way: 6 with 7
  stand(6, "chest", { type: "left", facing: "north" });
  stand(7, "chest", { type: "right", facing: "north" });
  await persistence.updateMemory({ chests: [chest(6, { dirt: 9 }, { half: { x: 5, y: 64, z: 0 } })] });
  await storage.noteChest(block(6), null);
  expect(known()).toEqual([[5, null, null], [6, 7, null]]);
  // What it had for the other half is seen to be gone; not seen, it stays known
  await persistence.updateMemory({ chests: [chest(8, { dirt: 9 }, { half: { x: 9, y: 64, z: 0 } }), chest(300, { gold_ingot: 1 }, { half: { x: 301, y: 64, z: 0 } })] });
  stand(8);
  await storage.noteChest(block(8), null);
  expect(known()).toEqual([[8, null, null], [300, 301, { gold_ingot: 1 }]]);
  // Nothing changed: nothing is written; a chest it doesn't know isn't noted just for being seen
  const all = persistence.getMemory().chests;
  await storage.noteChest(block(8), null);
  await storage.noteChest(block(5), null);
  expect(persistence.getMemory().chests).toBe(all);
});

test("a chest put beside a full one joins it, with what's in it still known", async () => {
  await persistence.updateMemory({ chests: [chest(5, { dirt: 9 })] });
  stand(5, "chest", { type: "left", facing: "north" });
  stand(6, "chest", { type: "right", facing: "north" });
  await storage.noteChest(block(6), "placed");
  expect(known()).toEqual([[5, 6, { dirt: 9 }]]);
  // Its block not updated yet when it was put down: joined when seen, the same way
  await persistence.updateMemory({ chests: [chest(5, { dirt: 9 }, { seenAt: 1 }), chest(6, {}, { seenAt: 5 })] });
  await storage.noteChest(block(5), null);
  expect(known()).toEqual([[5, 6, { dirt: 9 }]]);
  // On its own it's empty; joined to one it doesn't know, it can't tell
  await persistence.updateMemory({ chests: [] });
  stand(9);
  await storage.noteChest(block(9), "placed");
  expect(known()).toEqual([[9, null, {}]]);
  await persistence.updateMemory({ chests: [] });
  await storage.noteChest(block(6), "placed");
  expect(known()).toEqual([[6, 5, null]]);
});

test("what it saves is saved in the dimension it's in, and what's gone is checked for in each", async () => {
  await persistence.saveCraftingTableLocation({ x: 1, y: 64, z: 1 }, NETHER);
  await persistence.saveFurnaceLocation({ x: 2, y: 64, z: 1 }, NETHER);
  await persistence.saveChestLocation({ x: 3, y: 64, z: 1 }, NETHER);
  await persistence.saveChestLocation({ x: 3, y: 64, z: 1 }, "overworld");
  expect(persistence.getPlaces().map((p: any) => p.dimension)).toEqual([NETHER, NETHER]);
  expect(session.loadChests().map((c: any) => c.dimension)).toEqual([NETHER, "overworld"]);
  // The same spot in both: both gone, both forgotten
  const { checkPlacesNearby, resetPlaceChecks } = await import(`${ROOT}/src/actions/placeCheck.ts`);
  await persistence.updateMemory({ places: [], chests: [chest(5, { dirt: 1 }), chest(5, { dirt: 2 }, { dimension: NETHER })] });
  resetPlaceChecks();
  await checkPlacesNearby();
  expect(session.loadChests().map((c: any) => c.dimension)).toEqual([NETHER]);
  fake.game.dimension = NETHER;
  await checkPlacesNearby();
  expect(session.loadChests()).toEqual([]);
  // A table gone in one dimension is still known in the other
  for (const dimension of ["overworld", NETHER]) await persistence.addPlace({ kind: "crafting_table", x: 4, y: 64, z: 0, dimension });
  await checkPlacesNearby();
  expect(persistence.getPlaces("crafting_table").map((p: any) => p.dimension)).toEqual(["overworld"]);
  // Checked in the one, it's still checked in the other
  fake.game.dimension = "overworld";
  await checkPlacesNearby();
  expect(persistence.getPlaces("crafting_table")).toEqual([]);
});

test("double chests are told apart from as far as their blocks are seen; tables only from near", async () => {
  const { checkPlacesNearby, resetPlaceChecks } = await import(`${ROOT}/src/actions/placeCheck.ts`);
  await persistence.updateMemory({ chests: [chest(60, { dirt: 1 }, { seenAt: 1 }), chest(61, { dirt: 7 }, { seenAt: 9 })] });
  await persistence.addPlace({ kind: "crafting_table", x: 50, y: 64, z: 0, dimension: "overworld" });
  stand(60, "chest", { type: "left", facing: "north" });
  stand(61, "chest", { type: "right", facing: "north" });
  resetPlaceChecks();
  await checkPlacesNearby();
  expect(known()).toEqual([[61, 60, { dirt: 7 }]]);
  expect(persistence.getPlaces("crafting_table").length).toBe(1);
});

test("one half of a double chest gone: the other is still used, as a chest of its own", async () => {
  await persistence.updateMemory({ chests: [chest(5, { dirt: 9 }, { half: { x: 6, y: 64, z: 0 } })] });
  stand(6);
  const found = await storage.chooseChest(() => true, true);
  expect(found?.position.x).toBe(6);
  expect(known()).toEqual([[6, null, null]]);
});

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 2_200));

test("a change in its items is saved on its own, before it disconnects, and only in the world it's from", async () => {
  const before = persistence.currentWorldId();
  const [a, b] = ["aaaa000000000011", "bbbb000000000012"];
  try {
    await persistence.useWorld(a);
    let stop = items.watchOwnItems(fake);
    bag = [{ name: "diamond", count: 9 }];
    listeners.forEach((f) => f());
    await settle();
    expect(items.savedItems().items).toEqual({ diamond: 9 });
    // Disconnected at once
    bag = [{ name: "diamond", count: 10 }];
    listeners.forEach((f) => f());
    stop();
    expect(items.savedItems().items).toEqual({ diamond: 10 });
    bag = [{ name: "dirt", count: 1 }];
    listeners.forEach((f) => f()); // after it ended
    await settle();
    expect(items.savedItems().items).toEqual({ diamond: 10 });
    // Another world on the same connection
    listeners.length = 0;
    bag = [{ name: "diamond", count: 11 }];
    stop = items.watchOwnItems(fake);
    await persistence.useWorld(b);
    await settle();
    expect(items.savedItems()).toBeNull();
    stop();
    await persistence.useWorld(a);
    expect(items.savedItems().items).toEqual({ diamond: 11 });
    // Dead: its empty bag isn't saved over what it had
    stop = items.watchOwnItems(fake);
    fake.health = 0;
    bag = [];
    stop();
    expect(items.savedItems().items).toEqual({ diamond: 11 });
  } finally {
    await persistence.useWorld(before ?? "cccc000000000003");
  }
}, 15_000);

test("each death drops what it had then; what the world let it keep wasn't dropped", async () => {
  const { clearLastDeath, getLastDeath, noteWhatItKept, recordDeath } = await import(`${ROOT}/src/actions/recovery.ts`);
  bag = [{ name: "diamond", count: 3 }, { name: "bread", count: 2 }];
  await items.saveItemsNow();
  bag = [];
  recordDeath();
  expect(getLastDeath().items).toEqual({ diamond: 3, bread: 2 });
  expect(await noteWhatItKept()).toBe(5); // back with nothing
  // Again, with nothing on it: it's kept as a death, but it still goes for the first one's things
  recordDeath();
  expect(persistence.getMemory().deaths.at(-1).items).toEqual({});
  expect([getLastDeath().items, getLastDeath().tries]).toEqual([{ diamond: 3, bread: 2 }, 1]);
  clearLastDeath();
  bag = [{ name: "diamond", count: 3 }, { name: "bread", count: 2 }];
  recordDeath();
  bag = [{ name: "diamond", count: 3 }];
  expect(await noteWhatItKept()).toBe(2);
  expect([getLastDeath().itemCount, getLastDeath().items]).toEqual([2, { bread: 2 }]);
  expect([persistence.getMemory().lastDeath.itemCount, persistence.getMemory().lastDeath.items]).toEqual([2, { bread: 2 }]);
  expect(persistence.getMemory().deaths.at(-1).items).toEqual({ bread: 2 });
  clearLastDeath();
});

test("what goes to the model: whose chest it is, its own first, whole lines that fit, and how many are left out; all of it is kept", async () => {
  const kinds = Object.fromEntries(["cobblestone", "dirt", "coal", "bread", "oak_log", "stick", "torch", "wheat"].map((n, k) => [n, 60 + k]));
  await persistence.updateMemory({ chests: [chest(30, { gold_ingot: 900 }, { own: undefined }), ...Array.from({ length: 300 }, (_, k) => chest(1000 + k * 3, kinds))] });
  const { chestLines, fitLines } = await import(`${ROOT}/src/skills/whereThings.ts`);
  expect(chestLines()[0]).toStartWith("chest at 1000");
  expect(chestLines().at(-1)).toStartWith("not mine: chest at 30, 64, 0: 900 gold ingot");
  const [whole, half] = [whereThings(), whereThings(6, 0.5)];
  expect(whole.length).toBeLessThan(11_000);
  expect(half.length).toBeLessThan(5_700);
  expect(whole).toMatch(/and \d+ more chests it knows/);
  expect(fitLines(["aaaa", "bbbb", "cc"], 12, "things")).toBe("aaaa; bbbb; and 1 more things it knows (look one up with the where-is tool)");
  expect(fitLines([], 12, "things")).toBe("none yet");
  // Who's told, and when the floors are written down
  for (const [file, part] of [["planner/planner", "whereThings()}`"], ["managers/aiManager", "${whereThings(6, 0.5)}"], ["index", "await m.writeDownFloors()"], ["index", "onConnectionEnd(currentBot, watchOwnItems(currentBot))"], ["index", "noteWhatItKept()"]]) {
    expect(await Bun.file(`${ROOT}/src/${file}.ts`).text()).toContain(part!);
  }
  expect(session.loadChests().length).toBe(301);
  expect(whereIs("item", "gold_ingot")).toContain("30, 64, 0");
});
