// Crafting by hand or at a table: a table is only gone to when a table is
// what's missing. A craft that fits the bot's own 2x2 grid and fails ends
// there, so making planks can never start making a table (whose planks would
// start making another).
import { EventEmitter } from "node:events";
import { beforeEach, expect, test } from "bun:test";
import { useFakeBot } from "./fakeBody";
const ROOT = `${import.meta.dir}/..`;
const registry = require(`${ROOT}/node_modules/prismarine-registry`)("1.20.4");
const { Recipe } = require(`${ROOT}/node_modules/prismarine-recipe`)(registry);
const { Vec3 } = require(`${ROOT}/node_modules/vec3`);

const id = (name: string): number => registry.itemsByName[name].id;
const item = (name: string, count: number) => ({ name, count, type: id(name), stackSize: 64, metadata: 0 });
const all = (name: string): any[] => Recipe.find(id(name), null);

let inv: any[] = [];
let crafts = 0;
let tableSearches = 0;

/** True when the bag holds everything one run of the recipe takes. */
const fits = (recipe: any): boolean =>
  (recipe.delta as { id: number; count: number }[])
    .filter((d) => d.count < 0)
    .every((d) => inv.filter((i) => i.type === d.id).reduce((n, i) => n + i.count, 0) >= -d.count);

const fake: any = Object.assign(new EventEmitter(), {
  registry,
  game: { gameMode: "survival", dimension: "overworld" },
  entity: { position: new Vec3(0.5, 64, 0.5), height: 1.62 },
  player: { ping: 5 },
  heldItem: null,
  currentWindow: null,
  inventory: { items: () => inv, emptySlotCount: () => 30, slots: [], selectedItem: null },
  blockAt: () => null,
  recipesFor: (type: number, _meta: unknown, _min: unknown, table: unknown) =>
    Recipe.find(type, null).filter((r: any) => (!r.requiresTable || table) && fits(r)),
  recipesAll: (type: number, _meta: unknown, table: unknown) => Recipe.find(type, null).filter((r: any) => !r.requiresTable || table),
  // The craft window never answers: every craft fails
  craft: async () => {
    crafts++;
    throw new Error("the crafting window didn't answer");
  },
  // Looking for a crafting table is the first thing a trip to one does
  findBlocks: () => {
    tableSearches++;
    return [];
  },
  findBlock: () => {
    tableSearches++;
    return null;
  },
  closeWindow: () => {},
  _client: { write: () => {} },
  clearControlStates: () => {},
  pathfinder: { goal: null, setGoal: () => {}, isMoving: () => false },
});
useFakeBot(fake);
// Its own copy of the module: other test files replace crafting.ts with a
// stand-in for the whole run, and this file tests the real one
const { craftRecipe, hasTableRecipe } = await import(`${ROOT}/src/actions/crafting.ts?real`);

beforeEach(() => {
  useFakeBot(fake);
  inv = [];
  crafts = 0;
  tableSearches = 0;
});

test("planks, sticks and the table itself have no recipe that needs a table; a pickaxe has", () => {
  for (const name of ["acacia_planks", "oak_planks", "stick", "crafting_table", "torch"]) {
    expect([name, hasTableRecipe(all(name))]).toEqual([name, false]);
  }
  for (const name of ["stone_pickaxe", "chest", "furnace", "iron_helmet"]) {
    expect([name, hasTableRecipe(all(name))]).toEqual([name, true]);
  }
  // By hand from a block of iron, at a table from nuggets: a table can be what's missing
  expect(hasTableRecipe(all("iron_ingot"))).toBe(true);
});

test("planks that fail by hand end there: no table is looked for or made", async () => {
  inv = [item("acacia_log", 4)];
  expect(await craftRecipe("acacia_planks", 4)).toBe(false);
  expect(crafts).toBe(1);
  expect(tableSearches).toBe(0);
});

test("planks with no logs don't go to a table either", async () => {
  inv = [item("cobblestone", 8)];
  expect(await craftRecipe("acacia_planks", 4)).toBe(false);
  expect(crafts).toBe(0);
  expect(tableSearches).toBe(0);
});

test("a table that fails by hand doesn't start making another table", async () => {
  inv = [item("acacia_planks", 8)];
  expect(await craftRecipe("crafting_table", 1)).toBe(false);
  expect(crafts).toBe(1);
  expect(tableSearches).toBe(0);
});

test("a pickaxe (3x3) does go looking for a table", async () => {
  inv = [item("cobblestone", 3), item("stick", 2)];
  expect(await craftRecipe("stone_pickaxe", 1)).toBe(false); // no table, nothing to make one from
  expect(tableSearches).toBeGreaterThan(0);
  expect(crafts).toBe(0);
});
