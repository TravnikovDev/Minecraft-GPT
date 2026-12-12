// For diamonds it digs its stairs straight down till its floor is below -42
import "./setup";
import { expect, test } from "bun:test";
import { diamondDepthJob } from "../src/skills/mine";

const mine = (y: number, level = 0): Parameters<typeof diamondDepthJob>[0] =>
  ({ start: { x: 0, y, z: 0 }, direction: "east", turns: [], tried: {}, stairs: 40, level, deepest: false }) as unknown as Parameters<typeof diamondDepthJob>[0];

test("from a high floor the next job is the stairs down, its sleeves left for later", () => {
  expect(diamondDepthJob(mine(97))).toEqual({ do: "down", level: 0 });
});

test("with its floor already below -42 it mines there", () => {
  expect(diamondDepthJob(mine(-44))).toBeNull();
});
