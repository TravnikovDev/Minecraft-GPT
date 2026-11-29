// Which death it goes back for, when it doesn't, where wood comes from, and
// what it takes out of which chests.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { Vec3 } from "vec3";
import { useFakeBot } from "./fakeBody";

const ROOT = `${import.meta.dir}/..`;
const registry = require(`${ROOT}/node_modules/prismarine-registry`)("1.20.4");
const key = (p: any): string => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
const HOME = { x: 0, y: 90, z: 0 };
const blocks = new Map<string, string>();
let rockUnder = -1000; // solid stone below this
const blockAt = (p: any): any => {
  const name = blocks.get(key(p)) ?? (p.y < rockUnder ? "stone" : "air");
  return { name, boundingBox: name === "air" ? "empty" : "block", position: new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)), getProperties: () => ({}) };
};
let bag: Array<{ name: string; count: number }> = [];
const found: string[] = [];
const fake: any = {
  entity: { position: new Vec3(0.5, 90, 0.5) }, entities: {}, health: 20, food: 20, time: { timeOfDay: 1000, day: 1 },
  registry, version: "1.20.4", game: { dimension: "overworld", gameMode: "survival" },
  inventory: { items: () => bag, slots: [], emptySlotCount: () => 20 }, blockAt,
  findBlock: ({ useExtraInfo }: any) => {
    for (const [k, name] of blocks) {
      if (!name.endsWith("_log")) continue;
      const [x, y, z] = k.split(",").map(Number);
      const b = blockAt(new Vec3(x!, y!, z!));
      if (useExtraInfo(b)) {
        found.push(k);
        return b;
      }
    }
    return null;
  },
  findBlocks: () => [], on() {}, off() {}, once() {}, removeListener() {}, chat() {}, whisper() {}, clearControlStates() {},
};
useFakeBot(fake);
const persistence = await import(`${ROOT}/src/managers/persistenceManager.ts`);
const { lootWorth, VALUABLE } = await import(`${ROOT}/src/core/lootWorth.ts`);
const recovery = await import(`${ROOT}/src/actions/recovery.ts`);
const session = await import(`${ROOT}/src/core/session.ts`);
const storage = await import(`${ROOT}/src/actions/storage.ts`);
const { shutUnderground, underRock } = await import(`${ROOT}/src/core/underRock.ts`);
const { clearLastDeath, getLastDeath, keepsEarlier, MOST_TRIES, recordDeath, worthGoingBack } = recovery;

const log = console.log;
beforeEach(async () => {
  useFakeBot(fake);
  blocks.clear();
  found.length = 0;
  rockUnder = -1000;
  bag = [];
  fake.entity.position = new Vec3(0.5, 90, 0.5);
  fake.game.dimension = "overworld";
  clearLastDeath();
  await persistence.updateMemory({ places: [], chests: [], deaths: [], carried: undefined });
  await persistence.addPlace({ kind: "basement", name: "shelter", ...HOME, details: {} });
  console.log = () => {};
});
afterAll(async () => {
  console.log = log;
  clearLastDeath();
  await persistence.updateMemory({ places: [], chests: [], deaths: [], carried: undefined });
});

const GEAR = { diamond_chestplate: 1, diamond_pickaxe: 1, diamond: 1, cobbled_deepslate: 225 };
const CHEAP = { cobblestone: 140, iron_ingot: 3, coal: 22, iron_sword: 1, bread: 8 };
const at = (x: number, y: number, z: number, items: Record<string, number> | undefined, over: object = {}): any => ({ position: new Vec3(x, y, z), dimension: "overworld", at: Date.now(), itemCount: 1, items, under: false, ...over });
const die = (x: number, y: number, z: number, items: Record<string, number>): void => {
  bag = Object.entries(items).map(([name, count]) => ({ name, count }));
  fake.entity.position = new Vec3(x, y, z);
  recordDeath();
  bag = [];
  Bun.sleepSync(2); // deaths are told apart by when they were
};

test("what a death's things are worth: gear and minerals, not blocks and food", () => {
  expect(lootWorth(CHEAP)).toBeLessThan(VALUABLE);
  expect(lootWorth({ cobblestone: 2000, bread: 64 })).toBe(0);
  for (const one of [{ diamond_sword: 1 }, { diamond: 2 }, { netherite_boots: 1 }, { elytra: 1 }, { iron_helmet: 1, iron_chestplate: 1, iron_leggings: 1, iron_boots: 1 }]) expect(lootWorth(one)).toBeGreaterThanOrEqual(VALUABLE);
  expect(lootWorth(undefined)).toBe(Infinity); // from before it was kept
});

test("it goes back for valuable things anywhere, for cheap ones only where it's safe", async () => {
  expect(worthGoingBack(at(-400, -50, 200, GEAR))).toBe(true);
  expect(worthGoingBack(at(50, 88, 50, CHEAP))).toBe(true);
  expect(worthGoingBack(at(-350, -40, 210, CHEAP))).toBe(false); // deep
  expect(worthGoingBack(at(50, 88, 50, CHEAP, { under: true }))).toBe(false);
  rockUnder = 110;
  expect(worthGoingBack(at(50, 88, 50, CHEAP))).toBe(false); // under rock
  rockUnder = -1000;
  // It died there a little while ago
  const now = Date.now();
  await persistence.updateMemory({ deaths: [{ x: 60, y: 88, z: 50, dimension: "overworld", at: now - 60_000, items: CHEAP }] });
  expect(worthGoingBack(at(50, 88, 50, CHEAP, { at: now }))).toBe(false);
  expect(worthGoingBack(at(50, 88, 50, GEAR, { at: now }))).toBe(true);
  expect(worthGoingBack(at(50, 88, 50, CHEAP, { at: now + 3_600_000 }))).toBe(true);
  expect(worthGoingBack(at(50, 88, 50, GEAR, { tries: MOST_TRIES }))).toBe(false);
});

test("dying again with less doesn't take the place of what's worth more, until it's died for it too often", () => {
  die(-400, -50, 200, GEAR);
  for (let n = 1; n <= MOST_TRIES; n++) {
    die(-350 + n, -40, 210, CHEAP);
    expect([getLastDeath().position.x, getLastDeath().tries]).toEqual([-400, n]);
    expect(worthGoingBack(getLastDeath())).toBe(n < MOST_TRIES);
    expect(persistence.getMemory().lastDeath).toMatchObject({ x: -400, tries: n, items: { diamond_pickaxe: 1 } });
  }
  // Something valuable lost since then is what it goes for
  die(-100, 60, 0, { diamond_sword: 1 });
  expect(getLastDeath().position.x).toBe(-100);
  // More than before, always
  die(-90, 60, 0, GEAR);
  expect(getLastDeath().position.x).toBe(-90);
  expect(keepsEarlier({ items: CHEAP }, { items: {} })).toBe(false);
  // And of the deaths it remembers, the one that dropped the least goes first
  expect(session.loadDeaths().map((d: any) => d.x)).toEqual([-400, -100, -90]);
});

test("what the world let it keep at a newer death says nothing about the earlier one's things", async () => {
  die(-400, -50, 200, GEAR);
  die(50, 88, 50, { iron_sword: 1, bread: 4 });
  bag = [{ name: "iron_sword", count: 1 }, { name: "diamond_pickaxe", count: 1 }];
  expect(await recovery.noteWhatItKept()).toBe(4);
  expect(getLastDeath().items).toEqual(GEAR);
  expect(persistence.getMemory().lastDeath.items).toEqual(GEAR);
  expect(session.loadDeaths().map((d: any) => d.items)).toEqual([GEAR, { bread: 4 }]);
});

test("a deep cavern's roof counts however high it is", () => {
  rockUnder = 100;
  for (let y = -52; y < 60; y++) for (const [x, z] of [[5, 5], [6, 5], [4, 5], [5, 6], [5, 4]]) blocks.set(`${x},${y},${z}`, "air");
  expect(underRock({ x: 5, y: -52, z: 5 })).toBe(true);
  expect(shutUnderground({ x: 5, y: -52, z: 5 })).toBe(true);
  expect(underRock({ x: 5, y: 100, z: 5 })).toBe(false);
});

// A trunk of 4 logs, with or without leaves round its top
const logs = (x: number, y: number, leaves: boolean): void => {
  for (let k = 0; k < 4; k++) blocks.set(`${x},${y + k},0`, "oak_log");
  blocks.set(`${x},${y - 1},0`, "dirt");
  if (leaves) blocks.set(`${x},${y + 4},0`, "oak_leaves");
};

test("wood is trees above ground, told before it walks to one; from under ground none is looked for", async () => {
  const { gatherWood, treeCheck } = await import(`${ROOT}/src/actions/gatherWood.ts`);
  const tree = treeCheck();
  rockUnder = 60;
  logs(10, -40, false); // a mineshaft's supports
  logs(20, 30, true); // leaves or not, under ground
  for (let y = 30; y < 36; y++) blocks.set(`20,${y},1`, "air");
  logs(30, 90, true);
  logs(40, 90, false); // a cabin's wall
  const is = (x: number, y: number): boolean => tree(blockAt(new Vec3(x, y, 0)));
  expect([is(10, -40), is(20, 30), is(30, 90), is(30, 92), is(40, 90)]).toEqual([false, false, true, true, false]);
  // What the search itself may give
  const mine = { ...(await import(`${ROOT}/src/skills/mine.ts`)) };
  let down = true;
  let ups = 0;
  mock.module(`${ROOT}/src/skills/mine.ts`, () => ({ ...mine, upFromTheMine: async () => void ups++, downInMyMine: () => down, isTrapped: () => false }));
  try {
    expect(await gatherWood(2)).toBe(false);
    expect([ups, found.length]).toEqual([1, 0]);
    down = false;
    const { runWithSignal } = await import(`${ROOT}/src/core/commandContext.ts`);
    const stop = new AbortController();
    const find = fake.findBlock;
    fake.findBlock = (o: any) => {
      const b = find(o);
      stop.abort(); // once is enough
      return b;
    };
    await runWithSignal(stop.signal, () => gatherWood(2).then(() => undefined));
    fake.findBlock = find;
    expect(found[0]).toStartWith("30,");
  } finally {
    mock.module(`${ROOT}/src/skills/mine.ts`, () => mine);
  }
});

test("up at home, ordinary things aren't fetched from down its mine; precious ones are, and from down there all are", async () => {
  const chest = (x: number, y: number, contents: Record<string, number>): any => ({ x, y, z: 0, dimension: "overworld", contents, seenAt: 1, own: true });
  await persistence.updateMemory({ chests: [chest(-30, 41, { acacia_planks: 9, diamond: 2, oak_log: 8 }), chest(3, 90, { oak_log: 4 })] });
  const reach = (): number[] => ["acacia_planks", "logs", "diamond"].map((n) => storage.storedInReach(n));
  expect(reach()).toEqual([0, 4, 2]);
  expect(storage.storedNear("acacia_planks")).toBe(9); // still known
  fake.entity.position = new Vec3(-30.5, 41, 5.5);
  expect(reach()).toEqual([9, 12, 2]);
});

test("on the way back it takes a spare pickaxe, wood and stone, and its armor goes on; it's asked before setting off by itself", async () => {
  const text = (file: string): Promise<string> => Bun.file(`${ROOT}/src/${file}.ts`).text();
  const recover = await text("commands/RecoverItems");
  expect(recover.indexOf("await spareKit();")).toBeGreaterThan(recover.indexOf(").gearUp();"));
  for (const part of ["autoWearArmor()", "SPARE_PICKAXES", "SPARE_LOGS", "SPARE_STONE", '"helmet", "chestplate", "leggings", "boots"']) expect(recover).toContain(part);
  expect(await text("index")).toContain("death !== null && worthGoingBack(death)");
  expect(await text("skills/opportunities")).toContain("!worthGoingBack(death)");
});
