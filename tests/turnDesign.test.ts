// Path: tests/turnDesign.test.ts
// A building turned so its door faces what it serves.

import { expect, test } from "bun:test";
import { readDesign, turnDesign, turnsToward, waysOut, type Design } from "../src/building/design";

// 5 wide, 6 deep: a door on its east wall (walked into facing west)
const shed: Design = {
  width: 5,
  depth: 6,
  height: 3,
  name: "shed",
  description: "a shed",
  key: [
    { symbol: "#", block: "oak_planks", facing: null, half: null, axis: null },
    { symbol: "D", block: "oak_door", facing: "west", half: null, axis: null },
    { symbol: "L", block: "oak_log", facing: null, half: null, axis: "x" },
  ],
  layers: [
    ["#####", "#####", "#####", "#####", "#####", "#####"],
    ["L####", "#...#", "#...D", "#...#", "#...#", "#####"],
    ["#####", "#...#", "#....", "#...#", "#...#", "#####"],
  ],
  rooms: [{ name: "store", use: "seeds", floor: 1, where: "the north-west corner" }],
};
const read = (d: Design) => readDesign(d, () => true).house;

test("its way out is the side its door opens to", () => {
  expect(waysOut(read(shed))).toEqual(["east"]);
});

test("turned toward a field to its west, the door opens west; to its east, it isn't turned", () => {
  expect(turnsToward(read(shed), -15, 2)).toBe(2);
  expect(turnsToward(read(shed), 15, 0)).toBe(0);
  expect(turnsToward(read(shed), 0, 20)).toBe(1);
});

test("a quarter turn clockwise: sizes swap, cells, facing, grain and rooms turn with it", () => {
  const t = turnDesign(shed, 1);
  expect([t.width, t.depth, t.height]).toEqual([6, 5, 3]);
  expect(waysOut(read(t))).toEqual(["south"]);
  // The log in the north-west corner is in the north-east one, lying north-south
  expect(t.layers[1]![0]![5]).toBe("L");
  expect(t.key.find((k) => k.symbol === "L")!.axis).toBe("z");
  expect(t.key.find((k) => k.symbol === "D")!.facing).toBe("north");
  expect(t.rooms![0]!.where).toBe("the north-east corner");
  expect(readDesign(t, () => true).problems.filter((p) => !p.startsWith("height"))).toEqual([]);
  // Four turns: as it was
  expect(turnDesign(turnDesign(t, 2), 1)).toEqual(shed);
});
