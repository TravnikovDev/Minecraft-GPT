// Things with a recipe for every mix of woods (a barrel has 121) are made
// from whatever wood there is, not only from the first few the game lists.
import { expect, test } from "bun:test";
import { useFakeBot } from "./fakeBody";

const ROOT = `${import.meta.dir}/..`;
const registry = require(`${ROOT}/node_modules/prismarine-registry`)("1.20.4");
const { Recipe } = require(`${ROOT}/node_modules/prismarine-recipe`)(registry);
let bag: Record<string, number> = {};
useFakeBot({
  registry,
  version: "1.20.4",
  on: () => {},
  once: () => {},
  inventory: { items: () => Object.entries(bag).map(([name, count]) => ({ name, count, type: registry.itemsByName[name].id })) },
  recipesAll: (id: number) => Recipe.find(id, null),
});
const { planCraft } = await import(`${ROOT}/src/actions/craftPlanner.ts`);

test("a barrel is made of any one wood: acacia and cherry as well as oak", () => {
  for (const wood of ["oak", "acacia", "cherry"]) {
    bag = { [`${wood}_planks`]: 12, [`${wood}_log`]: 1 };
    const began = performance.now();
    const plan = planCraft("barrel", 1);
    expect(performance.now() - began).toBeLessThan(1000);
    expect(plan.missing).toEqual([]);
    expect(plan.steps.map((s: any) => s.name)).toEqual([`${wood}_slab`, "barrel"]);
  }
});

test("without any wood, it's wood that's missing", () => {
  bag = { cobblestone: 64 };
  expect(planCraft("barrel", 1).missing.length).toBeGreaterThan(0);
  expect(planCraft("barrel", 1).steps.length).toBeGreaterThan(0);
});
