// Collecting down in the mine keeps near where it started. Each block is the
// nearest to where it stands then, so a trail of them would lead it on.
import { afterAll, beforeEach, expect, mock, setDefaultTimeout, test } from "bun:test";
import { arriveAt, useFakeBot } from "./fakeBody";

const ROOT = `${import.meta.dir}/..`;
setDefaultTimeout(60_000);
const registry = require(`${ROOT}/node_modules/prismarine-registry`)("1.20.4");
const Block = require(`${ROOT}/node_modules/prismarine-block`)(registry);
const { Vec3 } = require(`${ROOT}/node_modules/vec3`);

const utility = { ...(await import(`${ROOT}/src/utils/utility.ts`)) };
mock.module(`${ROOT}/src/utils/utility.ts`, () => ({ ...utility, __actionsDelay: async () => {} }));

// Open space with only these blocks in it
const blocks = new Map<string, string>();
const key = (p: any): string => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
const blockAt = (p: any) => {
  const b = Block.fromStateId(registry.blocksByName[blocks.get(key(p)) ?? "air"].defaultState, 0);
  b.position = new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z));
  return b;
};
const START = new Vec3(0.5, 40, 0.5);
let dug: any[] = [];
let free = 30;
const fake: any = {
  registry,
  version: "1.20.4",
  vehicle: null,
  health: 20,
  game: { gameMode: "creative", dimension: "overworld", minY: -64, height: 384 },
  entity: { position: START.clone(), eyeHeight: 1.62, yaw: 0 },
  entities: {},
  heldItem: null,
  inventory: { items: () => [], emptySlotCount: () => free },
  player: { ping: 5 },
  blockAt,
  findBlocks: ({ matching, maxDistance }: any) => {
    const ids = new Set([matching].flat());
    return [...blocks.entries()]
      .filter(([, n]) => ids.has(registry.blocksByName[n].id))
      .map(([k]) => new Vec3(...(k.split(",").map(Number) as [number, number, number])))
      .filter((p: any) => p.distanceTo(fake.entity.position) <= maxDistance)
      .sort((a: any, b: any) => a.distanceTo(fake.entity.position) - b.distanceTo(fake.entity.position));
  },
  world: {
    getBlock: blockAt,
    // The first block along the look
    raycast: (from: any, dir: any, range: number) => {
      for (let d = 0; d <= range; d += 0.05) {
        const b = blockAt(from.plus(dir.scaled(d)));
        if (b.name !== "air") return b;
      }
      return null;
    },
  },
  canDigBlock: () => true,
  digTime: () => 10,
  lookAt: async () => {},
  chat: () => {},
  whisper: () => {},
  on: () => {},
  off: () => {},
  once: () => {},
  removeListener: () => {},
  dig: async (b: any) => {
    dug.push(b.position);
    blocks.delete(key(b.position));
  },
  pathfinder: { goal: null, movements: {}, isMoving: () => false, setGoal: () => {}, goto: async (g: any) => arriveAt(fake, g) },
};
useFakeBot(fake);
const persistence = await import(`${ROOT}/src/managers/persistenceManager.ts`);
const { setOwnPassages } = await import(`${ROOT}/src/core/movements.ts`);
const overflow = { ...(await import(`${ROOT}/src/actions/overflow.ts`)) };
mock.module(`${ROOT}/src/actions/overflow.ts`, () => ({
  ...overflow,
  // Its chest is a walk away
  makeRoom: async () => {
    free = 30;
    fake.entity.position = new Vec3(-15.5, 40, 0.5);
    return true;
  },
}));
const { collectBlock, MINE_LEASH } = await import(`${ROOT}/src/actions/collectBlock.ts`);
const { downInMyMine } = await import(`${ROOT}/src/skills/mine.ts`);
const itsMine = (): Promise<void> => persistence.addPlace({ kind: "mine", name: "shelter mine", dimension: "overworld", x: 20, y: 60, z: 0, details: { direction: "west", depth: 20, stairs: 21, done: true, endsAt: { x: 0, y: 40, z: 0 }, level: 0, roomsDone: 0 } });

afterAll(async () => {
  await persistence.updateMemory({ places: [] });
  mock.module(`${ROOT}/src/actions/overflow.ts`, () => ({ ...overflow }));
});
beforeEach(async () => {
  useFakeBot(fake);
  // The test files share one memory: only this mine in it
  await persistence.updateMemory({ places: [] });
  await itsMine();
  blocks.clear();
  dug = [];
  free = 30;
  fake.health = 20;
  fake.entity.position = START.clone();
  setOwnPassages([], "mine");
});
const trail = (name: string, down = 0): void => {
  for (let i = 1; i <= 24; i++) blocks.set(`${i},${40 - Math.floor(i * down)},0`, name);
};
const farthest = (): number => Math.max(0, ...dug.map((p) => p.distanceTo(START)));

test("down in its mine, a trail of stone never leads it on; ordered in chat, it goes as far as it takes", async () => {
  expect(downInMyMine(START)).toBe(true);
  trail("stone");
  await collectBlock("stone", 24, 6, { seenOnly: true });
  expect(dug.length).toBeGreaterThan(0);
  expect(farthest()).toBeLessThanOrEqual(MINE_LEASH.reach);
  // The same trail, the owner's order
  blocks.clear();
  dug = [];
  fake.entity.position = START.clone();
  trail("stone");
  expect(await collectBlock("stone", 24, 6, { seenOnly: true, byOwner: true })).toBe(24);
  expect(farthest()).toBeGreaterThan(20);
});

test("nor down, a step at a time", async () => {
  trail("coal_ore", 1);
  await collectBlock("coal_ore", 24, 6, { seenOnly: true });
  expect(dug.length).toBeGreaterThan(0);
  expect(Math.min(...dug.map((p) => p.y))).toBeGreaterThanOrEqual(START.y - MINE_LEASH.down);
});

test("the kinds of ore one job takes are all measured from where the job started", async () => {
  for (let i = 1; i <= 24; i++) blocks.set(`${i},40,0`, i <= 8 ? "coal_ore" : "iron_ore");
  const from = fake.entity.position.clone();
  await collectBlock("coal_ore", 16, 6, { seenOnly: true, from });
  await collectBlock("iron_ore", 16, 6, { seenOnly: true, from });
  expect(farthest()).toBeLessThanOrEqual(MINE_LEASH.reach);
});

test("only ore comes out of its mine's walls", async () => {
  // Its tunnel where it stands; stone and ore in its walls
  setOwnPassages([0, 1, 2].map((x) => ({ x, y: 40, z: 0 })), "mine");
  blocks.set("1,40,1", "stone");
  blocks.set("2,40,1", "coal_ore");
  expect(await collectBlock("stone", 4, 6, { seenOnly: true })).toBe(0);
  expect(await collectBlock("coal_ore", 4, 6, { seenOnly: true })).toBe(1);
});

test("once it left to empty its bag, it doesn't go back for more", async () => {
  trail("coal_ore");
  free = 0;
  await collectBlock("coal_ore", 24, 40, { seenOnly: true });
  expect(dug.length).toBe(1);
});

test("badly hurt it stops, for itself down in its mine and for the owner", async () => {
  trail("coal_ore");
  fake.health = 9;
  expect(await collectBlock("coal_ore", 4, 6, { seenOnly: true })).toBe(0);
  expect(await collectBlock("coal_ore", 4, 6, { seenOnly: true, byOwner: true })).toBe(0);
});

test("up out of its mine nothing of this holds", async () => {
  fake.entity.position = new Vec3(0.5, 70, 0.5);
  for (let i = 1; i <= 12; i++) blocks.set(`${i},70,0`, "dirt");
  expect(downInMyMine(fake.entity.position)).toBe(false);
  fake.health = 9;
  expect(await collectBlock("dirt", 12, 6, { seenOnly: true })).toBe(12);
});

test("flint is one job: however many rounds of gravel, from one spot; buried gravel is never tunnelled to", async () => {
  const { SOURCES } = await import(`${ROOT}/src/skills/world.ts`);
  const flint = SOURCES.find((s: any) => s.gets("flint") && s.collects);
  for (let i = 1; i <= 40; i++) blocks.set(`${i},40,0`, "gravel");
  await flint.run("flint", 5);
  expect(dug.length).toBeGreaterThan(0);
  expect(farthest()).toBeLessThanOrEqual(MINE_LEASH.reach);
  // Shut in by other blocks: not in sight
  blocks.clear();
  dug = [];
  fake.entity.position = START.clone();
  blocks.set("4,40,0", "gravel");
  for (const [x, y, z] of [[3, 40, 0], [5, 40, 0], [4, 41, 0], [4, 39, 0], [4, 40, 1], [4, 40, -1]]) blocks.set(`${x},${y},${z}`, "bedrock");
  await collectBlock("gravel", 4, 8);
  expect(dug.length).toBe(0);
});
