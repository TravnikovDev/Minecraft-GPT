// Re-coloring with a dye is never how something is made; a block made of one
// with a like name is (polished deepslate, from cobbled deepslate).
import { expect, test } from "bun:test";
import { useFakeBot } from "./fakeBody";
const ROOT = `${import.meta.dir}/..`;
const registry = require(`${ROOT}/node_modules/prismarine-registry`)("1.20.4");
const { Recipe } = require(`${ROOT}/node_modules/prismarine-recipe`)(registry);
let bag: any[] = [];
const item = (name: string, count: number): any => ({ name, count, type: registry.itemsByName[name].id });
useFakeBot({ registry, version: "1.20.4", inventory: { items: () => bag }, recipesAll: (id: number) => Recipe.find(id, null) });
const { planCraft } = await import(`${ROOT}/src/actions/craftPlanner.ts`);

test("polished deepslate, and all that's made from it, comes from cobbled deepslate", () => {
  bag = [item("cobbled_deepslate", 64)];
  expect(planCraft("polished_deepslate", 8)).toMatchObject({ missing: [], steps: [{ name: "polished_deepslate", count: 8 }] });
  bag = [item("polished_deepslate", 8)];
  expect(planCraft("deepslate_bricks", 8).missing).toEqual([]);
});

test("a bed is never made by dyeing another", () => {
  bag = [item("black_bed", 1), item("white_dye", 1)];
  expect(planCraft("white_bed", 1).missing.length).toBeGreaterThan(0);
  bag = [item("white_wool", 3), item("oak_planks", 3)];
  expect(planCraft("white_bed", 1).missing).toEqual([]);
});
