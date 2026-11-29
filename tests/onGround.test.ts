// What a house takes from the ground (flowers, sand, clay): only in the open
// and walked to; no way there on foot never becomes a tunnel.
import { EventEmitter } from "node:events";
import { beforeEach, expect, test } from "bun:test";
import { Vec3 } from "vec3";
import { useFakeBot } from "./fakeBody";

const ROOT = `${import.meta.dir}/..`;
const registry = require(`${ROOT}/node_modules/prismarine-registry`)("1.20.4");
const Block = require(`${ROOT}/node_modules/prismarine-block`)(registry);
const { openOnes, takeFromGround } = await import(`${ROOT}/src/building/onGround.ts`);
const { walksMayDig } = await import(`${ROOT}/src/core/movements.ts`);

let flowers: Vec3[] = [];
let roofed: Vec3[] = [];
const goals: Vec3[] = [];
const dug: string[] = [];
const mayDig: boolean[] = [];
const GROUND = 63;
const blockAt = (p: any): any => {
  const on = (list: Vec3[], dy = 0): boolean => list.some((f) => f.x === p.x && f.y + dy === p.y && f.z === p.z);
  const name = on(flowers) ? "dandelion" : on(roofed, 3) ? "stone" : p.y <= GROUND ? "grass_block" : "air";
  const b = Block.fromStateId(registry.blocksByName[name].defaultState, 0);
  b.position = new Vec3(p.x, p.y, p.z);
  return b;
};
const fake: any = Object.assign(new EventEmitter(), {
  registry, version: "1.20.4", vehicle: null, health: 20, game: { gameMode: "survival", dimension: "overworld" },
  entity: { position: new Vec3(0.5, 64, 0.5), eyeHeight: 1.62, metadata: [], onGround: true }, entities: {}, players: {}, controlState: {},
  inventory: { items: () => [], slots: [], emptySlotCount: () => 30 },
  findBlocks: () => flowers,
  blockAt,
  world: { getBlock: blockAt, raycast: () => null },
  dig: async (b: any) => void dug.push(b.position.toString()),
  pathfinder: {
    movements: {},
    goto: async (goal: any) => {
      goals.push(new Vec3(goal.x, goal.y, goal.z));
      mayDig.push(walksMayDig(new Vec3(4, GROUND, 0)));
      throw Object.assign(new Error("No path to the goal!"), { name: "NoPath" });
    },
    setGoal: () => {}, stop: () => {}, isMoving: () => false, isMining: () => false,
  },
});

beforeEach(() => {
  useFakeBot(fake);
  for (const list of [goals, dug, mayDig]) list.length = 0;
  roofed = [];
});

test("the nearest in the open and not kept comes first", () => {
  const [near, kept, far] = [{ x: 2, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 9, y: 0, z: 0 }];
  const buried = { x: 0, y: -5, z: 0 };
  expect(openOnes([far, kept, buried, near], { x: 0, y: 0, z: 0 }, (p: any) => p !== buried, (p: any) => p === kept)).toEqual([near, far]);
});

test("a flower it can't walk to is left: no ground is dug on the way, and no tunnel", async () => {
  flowers = [new Vec3(40, 64, 0)];
  await takeFromGround("dandelion", () => 3, 64);
  expect(goals.length).toBeGreaterThan(0);
  for (const g of goals) expect(g).toEqual(new Vec3(40, 64, 0));
  expect(mayDig.every((may) => !may)).toBe(true);
  expect(dug).toEqual([]);
});

test("one under a roof isn't gone for at all", async () => {
  flowers = roofed = [new Vec3(10, 64, 0)];
  await takeFromGround("dandelion", () => 3, 64);
  expect(goals).toEqual([]);
  expect(dug).toEqual([]);
});
