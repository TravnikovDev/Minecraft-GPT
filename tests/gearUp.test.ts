// Its tools back after a death: the best it can make from what it owns.
import { expect, test } from "bun:test";
import { useFakeBot } from "./fakeBody";
useFakeBot({});
const ROOT = `${import.meta.dir}/..`;
const { bestTier } = await import(`${ROOT}/src/skills/gearUp.ts`);

test("the best tool it can make from what it owns: diamond, iron, stone, wooden only with nothing else", () => {
  expect(bestTier("pickaxe", { diamond: 10, iron: 12, stone: 300 })).toBe("diamond");
  expect(bestTier("pickaxe", { diamond: 2, iron: 12, stone: 300 })).toBe("iron");
  expect(bestTier("sword", { diamond: 2, iron: 0, stone: 0 })).toBe("diamond");
  expect(bestTier("pickaxe", { diamond: 0, iron: 2, stone: 300 })).toBe("stone");
  expect(bestTier("pickaxe", { diamond: 0, iron: 0, stone: 2 })).toBe("wooden");
});
