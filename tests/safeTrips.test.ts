// Long trips to what it knows of: the way goes by where it is and where that
// is, they need health and food, and no attack that night, what it couldn't get to is
// left for a while, and a far chest is only ever the last resort.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { Vec3 } from "vec3";
import { useFakeBot } from "./fakeBody";

const ROOT = `${import.meta.dir}/..`;
const registry = require(`${ROOT}/node_modules/prismarine-registry`)("1.20.4");
const HOME = { x: 0, y: 64, z: 0 };
const key = (p: any): string => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
let sight = 150;
let bag: Array<{ name: string; count: number }> = [];
const fake: any = {
  entity: { position: new Vec3(40.5, 64, 0.5) },
  entities: {}, health: 20, food: 20, time: { timeOfDay: 1000, day: 1 },
  registry, version: "1.20.4",
  game: { dimension: "overworld", gameMode: "survival" },
  inventory: { items: () => bag, emptySlotCount: () => 20, slots: [] },
  findBlock: () => null, findBlocks: () => [],
  blockAt: (p: any) => {
    if (fake.entity.position.distanceTo(p) > sight) return null;
    const there = chests().some((c: any) => c.dimension === fake.game.dimension && key(c) === key(p)) && !gone.has(key(p));
    return { name: there ? "chest" : "air", boundingBox: there ? "block" : "empty", position: new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)), getProperties: () => shape };
  },
  on() {}, off() {}, once() {}, removeListener() {}, chat() {}, whisper() {},
};
useFakeBot(fake);

// Each part of the way, as it's asked for; `fails`: the ones that don't work
const way: string[] = [];
const fails = new Set<string>();
const gone = new Set<string>();
const moveTo = (p: any): void => void (fake.entity.position = new Vec3(p.x + 1.5, p.y, p.z + 0.5));
const real: Record<string, any> = {};
const swap = async (path: string, over: (was: any) => object): Promise<void> => {
  real[path] = { ...(await import(`${ROOT}/src/${path}.ts`)) };
  mock.module(`${ROOT}/src/${path}.ts`, () => ({ ...real[path], ...over(real[path]) }));
};
const { fail, ok } = await import(`${ROOT}/src/core/result.ts`);
const step = (name: string, to: any): any => {
  way.push(name);
  if (fails.has(name)) return fail("unreachable", `no ${name}`);
  moveTo(to);
  return ok();
};
let trapped = false;
// Its mine: x from -60 to -20, down at y 20
const inMine = (p: any): boolean => p.y < 40 && p.x <= -20 && p.x >= -60;
await swap("skills/mine", () => ({
  minePlace: (p: any) => (inMine(p) ? { where: "in", off: 0 } : trapped && key(p) === key(fake.entity.position) ? { where: "under", off: 30 } : { where: "out", off: 50 }),
  isTrapped: () => trapped,
  upFromTheMine: async () => {
    if (step("up my stairs", HOME).ok) trapped = false;
  },
  downIntoTheMine: async (at: any) => step("down my stairs", { x: -40, y: at.y, z: at.z }).ok,
}));
await swap("actions/building", () => ({ walkIntoShelter: async () => step("in by my door", HOME) }));
await swap("actions/movement", () => ({ travelToResult: async (to: any) => step("over the land", to()) }));
await swap("core/primitives", () => ({
  goTo: async (g: any) => (way.push(`walk to ${g.x},${g.y},${g.z}`), fails.has("walk") ? fail("unreachable", "no path") : (moveTo(g), ok())),
}));
let shape: Record<string, string> = { type: "single", facing: "north" };
let inside: Record<string, Record<string, number>> = {};
await swap("core/containers", () => ({
  openStorage: async (b: any) => {
    way.push(`open ${key(b.position)}`);
    return ok({ containerItems: () => Object.entries(inside[key(b.position)] ?? {}).map(([name, count]) => ({ name, count, type: registry.itemsByName[name].id })) });
  },
  closeStorage: async () => undefined,
  withdrawFrom: async (_w: any, item: any, n: number) => (bag.push({ name: item.name, count: n }), ok(n)),
}));
const persistence = await import(`${ROOT}/src/managers/persistenceManager.ts`);
const session = await import(`${ROOT}/src/core/session.ts`);
const chests = (): any[] => session.loadChests();
const trips = await import(`${ROOT}/src/actions/goToKnown.ts`);
const storage = await import(`${ROOT}/src/actions/storage.ts`);
const { noteAttacked } = await import(`${ROOT}/src/core/daylight.ts`);
const { acquire, clearDemotions } = await import(`${ROOT}/src/skills/acquire.ts`);
const { goToKnown, tripWaits, resetTrips, keepNear } = trips;

const chest = (x: number, contents: Record<string, number> | null, over: object = {}) => ({ x, y: 64, z: 0, dimension: "overworld", contents, seenAt: 1000, own: true, ...over });
const know = async (...list: any[]): Promise<void> => {
  await persistence.updateMemory({ chests: list });
  inside = Object.fromEntries(list.map((c) => [key(c), c.contents ?? {}]));
};
const log = console.log;
beforeEach(async () => {
  useFakeBot(fake);
  way.length = 0;
  fails.clear();
  gone.clear();
  bag = [];
  trapped = false;
  sight = 150;
  Object.assign(fake, { health: 20, food: 20, time: { timeOfDay: 1000, day: 1 } });
  fake.game.dimension = "overworld";
  fake.entity.position = new Vec3(40.5, 64, 0.5);
  resetTrips();
  clearDemotions(true);
  await persistence.updateMemory({ places: [], chests: [], deaths: [] });
  await persistence.addPlace({ kind: "basement", name: "shelter", ...HOME, details: {} });
  console.log = () => {};
});
afterAll(async () => {
  console.log = log;
  for (const [path, was] of Object.entries(real)) mock.module(`${ROOT}/src/${path}.ts`, () => was);
  await persistence.updateMemory({ places: [], chests: [] });
  resetTrips();
  clearDemotions(true);
});

const FLOOR = { x: -50, y: 20, z: 0 };
const from = (p: any): void => void (fake.entity.position = new Vec3(p.x + 0.5, p.y, p.z + 0.5));

test("the way there goes by where it is and where that is, though it can see it from here", async () => {
  const go = async (start: any, to: any): Promise<string[]> => {
    way.length = 0;
    from(start);
    expect(fake.blockAt(to)).not.toBeNull();
    expect((await goToKnown(new Vec3(to.x, to.y, to.z))).ok).toBe(true);
    return [...way];
  };
  const home = { x: 3, y: 64, z: 0 };
  const field = { x: 70, y: 64, z: 0 };
  expect(await go(FLOOR, home)).toEqual(["up my stairs", "in by my door"]);
  expect(await go(FLOOR, field)).toEqual(["up my stairs", "over the land"]);
  expect(await go(home, FLOOR)).toEqual(["down my stairs", "walk to -50,20,0"]);
  expect(await go(field, FLOOR)).toEqual(["down my stairs", "walk to -50,20,0"]);
  expect(await go(field, home)).toEqual(["in by my door"]);
  expect(await go({ x: -25, y: 30, z: 0 }, FLOOR)).toEqual(["walk to -50,20,0"]); // another floor
  expect(await go({ x: 20, y: 64, z: 0 }, { x: 90, y: 64, z: 0 })).toEqual(["over the land"]);
  // Right here, in the same part: just walked to
  expect(await go({ x: -52, y: 20, z: 0 }, FLOOR)).toEqual([]);
  expect(await go(home, HOME)).toEqual([]);
  expect(await go({ x: 60, y: 64, z: 0 }, field)).toEqual([]);
});

test("out of sight it goes there too; opening a chest always goes that way first", async () => {
  sight = 30;
  expect((await goToKnown(new Vec3(400, 64, 0))).ok).toBe(true);
  expect(way).toEqual(["over the land"]);
  sight = 150;
  way.length = 0;
  await know(chest(3, { coal: 5 }));
  from(FLOOR);
  await storage.withChest(fake.blockAt(new Vec3(3, 64, 0)), async () => undefined);
  expect(way).toEqual(["up my stairs", "in by my door", "walk to 3,64,0", "open 3,64,0"]);
  way.length = 0;
  from(FLOOR);
  await storage.takeItems([{ name: "coal", count: 2 }], true);
  expect(way.slice(0, 2)).toEqual(["up my stairs", "in by my door"]);
  way.length = 0;
  from(FLOOR);
  sight = 20;
  bag = [{ name: "wheat", count: 9 }];
  await storage.depositAt({ x: 3, y: 64, z: 0 }, () => true);
  expect(way.slice(0, 2)).toEqual(["up my stairs", "in by my door"]);
  // Held back, that's why: not that there's no chest
  from({ x: 800, y: 64, z: 0 });
  fake.health = 4;
  expect((await storage.depositAt({ x: 3, y: 64, z: 0 }, () => true)).problem).toContain("hurt");
});

test("the owner's command is an order", async () => {
  bag = [{ name: "cooked_beef", count: 64 }];
  await know(chest(1000, { oak_log: 20 }, { own: undefined }));
  fake.time = { timeOfDay: 15_000, day: 78 };
  noteAttacked();
  const { execute } = await import(`${ROOT}/src/commands/TakeFromChest.ts`);
  await execute({ items: [{ name: "oak_log", count: 5 }] });
  expect(way).toContain("open 1000,64,0");
});

test("the hauler sorts only the chests of the dimension it's in", async () => {
  const { haulHasWork } = await import(`${ROOT}/src/roles/hauler.ts`);
  const post = { name: "hauler", radius: 16, anchor: { x: 50, y: 64, z: 0, dimension: "overworld" } };
  const mixed = { cobblestone: 64, oak_log: 1 };
  await know(chest(50, mixed), chest(54, { oak_log: 64 }));
  expect(haulHasWork(post)).toBe(true);
  await know(chest(50, mixed), chest(54, { oak_log: 64 }, { dimension: "the_nether" }));
  expect(haulHasWork(post)).toBe(false);
  // The same spot in the Nether says nothing about this one
  await know(chest(50, { cobblestone: 64 }), chest(54, { oak_log: 64 }), chest(50, mixed, { dimension: "the_nether" }));
  expect(haulHasWork(post)).toBe(false);
});

test("it doesn't go on from under ground when it can't get up: from its mine, or a cave it's trapped in", async () => {
  for (const where of [FLOOR, { x: 200, y: 20, z: 0 }]) {
    way.length = 0;
    trapped = where !== FLOOR;
    from(where);
    fails.add("up my stairs");
    sight = 20;
    const went = await goToKnown(new Vec3(260, 64, 0));
    expect(went).toMatchObject({ ok: false, reason: "unreachable" });
    expect(way).toEqual(["up my stairs"]);
    // Not again at once for another one, which is none the worse for it
    expect(await goToKnown(new Vec3(230, 64, 0))).toMatchObject({ ok: false, reason: "unreachable" });
    expect(way.length).toBe(1);
    for (const x of [260, 230]) expect(await trips.tripHeldBack({ x, y: 64, z: 0 })).toBeNull();
    resetTrips();
  }
  // From a trap it can get out of: on from there
  resetTrips();
  fails.clear();
  way.length = 0;
  trapped = true;
  from({ x: 200, y: 20, z: 0 });
  expect((await goToKnown(new Vec3(260, 64, 0))).ok).toBe(true);
  expect(way).toEqual(["up my stairs", "over the land"]);
});

test("its mine's stairs needing blocks from a chest on the way don't start another way there", async () => {
  from(FLOOR);
  const mine = await import(`${ROOT}/src/skills/mine.ts`);
  let nested: any;
  mock.module(`${ROOT}/src/skills/mine.ts`, () => ({ ...real["skills/mine"], ...mine, upFromTheMine: async () => {
    nested ??= await goToKnown(new Vec3(3, 64, 0));
    moveTo(HOME);
  } }));
  expect((await goToKnown(new Vec3(3, 64, 0))).ok).toBe(true);
  expect(nested).toMatchObject({ ok: false, reason: "unreachable" });
  mock.module(`${ROOT}/src/skills/mine.ts`, () => ({ ...mine, upFromTheMine: async () => void (step("up my stairs", HOME).ok && (trapped = false)) }));
  // And nothing is left over: the next one goes
  from(FLOOR);
  expect((await goToKnown(new Vec3(3, 64, 0))).ok).toBe(true);
});

test("what a long trip waits for", () => {
  const fine = { health: 20, food: 60, working: true };
  expect(tripWaits(6000, fine)).toBeNull();
  expect(tripWaits(90, { health: 2, food: 0, working: false })).toBeNull(); // near
  expect(tripWaits(100, { ...fine, health: 8 })).toContain("hurt");
  expect(tripWaits(100, { ...fine, food: 4 })).toContain("food");
  expect(tripWaits(100, { ...fine, food: 12 })).toBeNull();
  expect(tripWaits(1000, { ...fine, food: 20 })).toContain("food");
  expect(tripWaits(100, { ...fine, working: false })).toContain("attacked tonight");
  // An order: after an attack too, but not hurt or hungry
  expect(tripWaits(1000, { ...fine, working: false }, true)).toBeNull();
  expect(tripWaits(1000, { ...fine, health: 4 }, true)).toContain("hurt");
  expect(tripWaits(1000, { ...fine, food: 2 }, true)).toContain("food");
});

test("attacked that night, hurt or hungry it doesn't set off for a far chest, seen or not, and doesn't count on it; its home and mine stay in reach", async () => {
  await know(chest(1000, { diamond: 3 }), chest(160, { diamond: 1 }));
  bag = [{ name: "cooked_beef", count: 8 }];
  // Night alone is no reason to wait
  fake.time = { timeOfDay: 15_000, day: 77 };
  expect(storage.storedInReach("diamond")).toBe(4);
  expect((await goToKnown(new Vec3(160, 64, 0))).ok).toBe(true);
  noteAttacked();
  const tries = async (): Promise<any> => {
    way.length = 0;
    from({ x: 40, y: 64, z: 0 });
    return [storage.storedInReach("diamond"), await storage.takeItems([{ name: "diamond", count: 1 }], true), [...way]];
  };
  for (const bad of [{ time: { timeOfDay: 15_000, day: 77 } }, { health: 4 }, { food: 2, noFood: true }]) {
    Object.assign(fake, { health: 20, food: 20, time: { timeOfDay: 1000, day: 1 } }, bad);
    if ("noFood" in bad) bag = [];
    expect(await tries()).toEqual([0, null, []]);
    expect(await goToKnown(new Vec3(1000, 64, 0))).toMatchObject({ ok: false, reason: "refused" });
    expect(way).toEqual([]);
    expect(chests().length).toBe(2);
  }
  Object.assign(fake, { health: 20, food: 20 });
  bag = [{ name: "cooked_beef", count: 8 }];
  expect((await tries())[0]).toBe(4);
  expect(way).toContain("open 160,64,0");
  // From deep in its mine home isn't over the land
  fake.time = { timeOfDay: 15_000, day: 77 };
  way.length = 0;
  from({ x: -58, y: -60, z: 0 });
  await know(chest(3, { coal: 5 }));
  expect(fake.entity.position.distanceTo(new Vec3(3, 64, 0))).toBeGreaterThan(trips.NEAR_TRIP);
  expect((await goToKnown(new Vec3(3, 64, 0))).ok).toBe(true);
});

test("chests it can't get to are left for a while, across calls, and never forgotten; an order tries again", async () => {
  bag = [{ name: "cooked_beef", count: 64 }];
  await know(...[1, 2, 3, 4, 5].map((k) => chest(300 + k * 100, { diamond: 1 })));
  fails.add("over the land");
  for (let call = 0; call < 4; call++) await storage.takeItems([{ name: "diamond", count: 1 }], true);
  expect(way.length).toBe(5); // each once
  expect(chests().length).toBe(5);
  way.length = 0;
  const told = await storage.takeItems([{ name: "diamond", count: 1 }], false, undefined, undefined, true);
  expect(way.length).toBe(3); // no more than that in one go
  expect(told).toMatchObject({ chestAt: "400, 64, 0" });
  expect(told.problem).toContain("no over the land");
  // Seen, but no way up to it
  fails.clear();
  resetTrips();
  fails.add("walk");
  await know(chest(100, { diamond: 1 }));
  await storage.takeItems([{ name: "diamond", count: 1 }], true);
  way.length = 0;
  from({ x: 40, y: 64, z: 0 });
  expect(await storage.takeItems([{ name: "diamond", count: 1 }], true)).toBeNull();
  expect(way).toEqual([]);
  resetTrips();
  expect(await trips.tripHeldBack({ x: 100, y: 64, z: 0 })).toBeNull();
});

test("opening a double chest keeps both its halves", async () => {
  await know(chest(50, { coal: 5 }));
  shape = { type: "left", facing: "north" };
  try {
    await storage.withChest(fake.blockAt(new Vec3(50, 64, 0)), async () => undefined);
  } finally {
    shape = { type: "single", facing: "north" };
  }
  expect(chests()).toMatchObject([{ x: 50, half: { x: 51, y: 64, z: 0 }, block: "chest", contents: { coal: 5 }, own: true }]);
});

test("stopped, it looks at no more chests", async () => {
  const { runWithSignal } = await import(`${ROOT}/src/core/commandContext.ts`);
  bag = [{ name: "cooked_beef", count: 64 }];
  await know(chest(50, { diamond: 1 }), chest(60, { diamond: 1 }));
  const stop = new AbortController();
  stop.abort();
  await runWithSignal(stop.signal, async () => {
    expect(await storage.chooseChest(() => true, true)).toBeNull();
  });
  expect((await storage.chooseChest(() => true, true))?.position.x).toBe(50);
});

test("each thing is fetched from as far as it's worth itself", async () => {
  bag = [{ name: "cooked_beef", count: 64 }];
  await know(chest(2000, { cobblestone: 64 }));
  expect(await storage.takeItems([{ name: "diamond", count: 1 }, { name: "cobblestone", count: 9 }], true)).toBeNull();
  expect(way).toEqual([]);
  for (const precious of ["diamond", "diamond_pickaxe", "netherite_chestplate", "elytra", "red_shulker_box", "shulker_box", "ender_eye"]) expect(storage.worthTrip(precious)).toBe(Infinity);
  expect(storage.worthTrip("cobblestone")).toBe(96);
});

test("the owner's order goes any distance, after an attack that night too, to a chest that has it and no other; else it says which and why", async () => {
  bag = [{ name: "cooked_beef", count: 64 }];
  const order = (name: string): Promise<any> => storage.takeItems([{ name, count: 5 }], false, undefined, undefined, true);
  await know(chest(60, { dirt: 9 }, { own: undefined }), chest(3000, { oak_log: 20 }, { own: undefined }));
  fake.time = { timeOfDay: 15_000, day: 78 };
  noteAttacked();
  expect((await order("logs")).taken.get("oak_log")).toBe(5);
  expect(way.filter((w) => w.startsWith("open"))).toEqual(["open 3000,64,0"]);
  way.length = 0;
  from({ x: 40, y: 64, z: 0 });
  fake.health = 4;
  expect(await order("logs")).toMatchObject({ chestAt: "3000, 64, 0" });
  expect((await order("logs")).problem).toContain("hurt");
  expect(way).toEqual([]);
  fake.health = 20;
  await know(chest(60, { dirt: 9 }), chest(5, { gold_ingot: 2 }, { dimension: "the_nether" }));
  expect((await order("gold_ingot")).problem).toBe("it's in the Nether");
  expect(way).toEqual([]);
});

test("while it gears up to get its things back, only what's right by it counts or is gone to", async () => {
  bag = [{ name: "cooked_beef", count: 64 }];
  await know(chest(50, { iron_ingot: 1 }), chest(400, { iron_ingot: 30 }));
  expect(storage.storedNear("iron_ingot")).toBe(31);
  gone.add("50,64,0"); // the near one isn't there any more
  await keepNear(32, async () => {
    expect([storage.storedNear("iron_ingot"), storage.storedInReach("iron_ingot")]).toEqual([1, 1]);
    expect(await storage.takeItems([{ name: "iron_ingot", count: 3 }], true)).toBeNull();
  });
  expect(way).toEqual([]);
  expect(storage.storedNear("iron_ingot")).toBe(30);
  // Both of these are run that way
  for (const [file, call] of [["skills/gearUp", "keepNear(GEAR_REACH"], ["commands/RecoverItems", "keepNear(32, () => takeItems(wanted"]]) {
    expect(await Bun.file(`${ROOT}/src/${file}.ts`).text()).toContain(call!);
  }
});

// --- The last resort ---------------------------------------------------------

type Ran = string[];
const world = (ran: Ran, over: object = {}): any => {
  const have: Record<string, number> = {};
  return {
    have: (i: string) => have[i] ?? 0,
    plan: (item: string) => ({ missing: item === "stick" && !have["logs"] ? [{ name: "logs", count: 1 }] : item === "stick" ? [] : [{ name: item, count: 1 }], needsTable: false }),
    craft: async (i: string, n: number) => ((have[i] = (have[i] ?? 0) + n), true),
    tableAccess: () => true,
    give: (i: string, n: number) => void (have[i] = (have[i] ?? 0) + n),
    ...over,
  };
};
const sourcesOf = (w: any, ran: Ran, trees: () => any, farHas: string[]): any[] => [
  { name: "trees", gets: (m: string) => m === "logs", run: async (_m: string, n: number) => (ran.push("trees"), trees() ?? (w.give("logs", n), ok())) },
  { name: "far", last: true, gets: (m: string) => farHas.includes(m), run: async (m: string, n: number) => (ran.push(`far ${m}`), w.give(m, n), ok()) },
];
const attempt = async (item: string, trees: () => any, farHas: string[]): Promise<[any, Ran]> => {
  const ran: Ran = [];
  const w = world(ran);
  w.sources = sourcesOf(w, ran, trees, farHas);
  return [await acquire(item, 1, w), ran];
};

test("a far chest is never first: what's missing is collected and it's made", async () => {
  expect((await attempt("stick", () => null, ["stick", "logs"]))[1]).toEqual(["trees"]);
  expect((await attempt("logs", () => null, ["logs"]))[1]).toEqual(["trees"]);
});

test("nor because of a wait: night, or its mine not ready", async () => {
  for (const reason of ["refused", "not_ready"] as const) {
    for (let go = 0; go < 4; go++) {
      clearDemotions();
      const [result, ran] = await attempt("stick", () => fail(reason, "later"), ["stick", "logs"]);
      expect(result.ok).toBe(false);
      expect(ran.filter((r) => r.startsWith("far"))).toEqual([]);
    }
  }
});

test("nor one setback: only when the ways near by came to nothing twice; what nothing near by gets comes from it at once", async () => {
  const none = (): any => fail("not_found", "no trees");
  const [first, ran1] = await attempt("stick", none, ["logs"]);
  expect([first.ok, ran1]).toEqual([false, ["trees", "trees"]]);
  clearDemotions(); // a minute later
  const [second, ran2] = await attempt("stick", none, ["logs"]);
  expect([second.ok, ran2]).toEqual([true, ["trees", "trees", "far logs"]]);
  // Once it worked near by, it starts over
  clearDemotions();
  await attempt("logs", () => null, ["logs"]);
  expect((await attempt("logs", none, ["logs"]))[0].ok).toBe(false);
  // The thing itself, when it can't be made
  clearDemotions(true);
  expect((await attempt("stick", none, ["stick"]))[0].ok).toBe(false);
  clearDemotions();
  expect(await attempt("stick", none, ["stick"])).toEqual([ok(), ["trees", "trees", "far stick"]]);
  // No other way at all
  clearDemotions(true);
  expect(await attempt("elytra", none, ["elytra"])).toEqual([ok(), ["far elytra"]]);
  const { SOURCES } = await import(`${ROOT}/src/skills/world.ts`);
  expect(SOURCES.filter((s: any) => s.last).map((s: any) => s.name)).toEqual(["fetching from my far chests"]);
});
