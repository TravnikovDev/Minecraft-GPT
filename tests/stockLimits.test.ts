// How much of the cheap things it keeps: over the limit it's never put in a
// chest, and only that much of what it carries is thrown away.
import { expect, test } from "bun:test";
import { useFakeBot } from "./fakeBody";
const ROOT = `${import.meta.dir}/..`;
useFakeBot({});
const { stockLimit, carriedSurplus, oddAndEnd, trimmed } = await import(`${ROOT}/src/core/stockLimits.ts`);
const { withinLimits } = await import(`${ROOT}/src/actions/storage.ts`);
const { clutterToDrop } = await import(`${ROOT}/src/actions/pickup.ts`);

// Building material, and things worth having: never thrown away for being too much
const KEPT = ["coal", "iron_ingot", "diamond", "lapis_lazuli", "obsidian", "bread", "wheat", "diamond_ore", "special bow"];

test("the limits: 128 seeds, 512 dirt, 256 smooth basalt and each kind of stone it digs through, 64 gravel and saplings, 32 of each flower, 6 stacks of anything else that stacks; amethyst, calcite and what's worth having none", () => {
  expect(stockLimit("wheat_seeds")).toBe(128);
  for (const n of ["poppy", "peony"]) expect(stockLimit(n)).toBe(32);
  for (const n of ["andesite", "diorite", "granite", "tuff"]) expect(stockLimit(n)).toBe(256);
  expect(stockLimit("dirt")).toBe(512);
  expect(stockLimit("gravel")).toBe(64);
  for (const n of ["oak_sapling", "dark_oak_sapling", "mangrove_propagule"]) expect(stockLimit(n)).toBe(64);
  expect(["amethyst_block", "calcite", "smooth_basalt"].map(stockLimit)).toEqual([null, null, 256]);
  for (const n of ["pink_petals", "bone", "stone", "string"]) expect(stockLimit(n)).toBe(384);
  for (const n of ["cobblestone", "cobbled_deepslate"]) expect(stockLimit(n)).toBe(1280);
  expect(["cooked_beef", "baked_potato", "golden_carrot", "potato", "cod"].map(stockLimit)).toEqual([64, 64, 64, 128, 128]);
  // (and a stack of it stays on it)
  expect([carriedSurplus("bone", 64, 5000), carriedSurplus("bone", 100, 384)]).toEqual([0, 36]);
  for (const n of KEPT) {
    expect([n, stockLimit(n), carriedSurplus(n, 5000, 5000), oddAndEnd(n, 5000, false), trimmed(n, 5001, 64)]).toEqual([n, null, 0, false, 0]);
  }
});

test("of what it carries, only what its chests have no room for under the limit is too much", () => {
  expect(carriedSurplus("tuff", 50, 0)).toBe(0);
  expect(carriedSurplus("tuff", 50, 228)).toBe(22);
  expect(carriedSurplus("tuff", 50, 400)).toBe(50);
  // Its bag counts too
  expect(carriedSurplus("dirt", 80, 456)).toBe(24);
  expect(carriedSurplus("wheat_seeds", 64, 100)).toBe(36);
  expect(carriedSurplus("oak_sapling", 10, 64)).toBe(10);
  // The tools it carries for its work stay on it, however many are stored
  expect(carriedSurplus("stone_pickaxe", 3, 10)).toBe(0);
});

test("odds and ends: stair blocks while nothing is paved, a fence or two", () => {
  expect(oddAndEnd("poppy", 1, false)).toBe(false);
  expect(oddAndEnd("cobblestone_stairs", 40, false)).toBe(true);
  expect(oddAndEnd("cobblestone_stairs", 40, true)).toBe(false);
  expect(oddAndEnd("oak_fence", 3, false)).toBe(true);
  expect(oddAndEnd("oak_fence", 4, false)).toBe(false);
  expect(oddAndEnd("oak_fence_gate", 1, false)).toBe(false);
  expect(oddAndEnd("stone_stairs", 1, false)).toBe(false);
  // A few past whole stacks go, never all it has of something
  expect([trimmed("dirt", 71, 64), trimmed("andesite", 67, 64), trimmed("andesite", 64, 64), trimmed("dirt", 75, 64), trimmed("dirt", 5, 64)]).toEqual([7, 3, 0, 0, 0]);
});

test("putting away stops at the limit, over several stacks; no limit, no stop", () => {
  const d = (name: string, count: number): any => ({ stack: { name, count, type: 1 }, count });
  const got = withinLimits([d("granite", 64), d("granite", 64), d("cobblestone", 64), d("tuff", 10)], (n: string) => ({ granite: 178, cobblestone: 1270, tuff: 256 })[n] ?? 0);
  expect(got.map((x: any) => [x.stack.name, x.count])).toEqual([["granite", 64], ["granite", 14], ["cobblestone", 10]]);
});

test("with full pockets, of the stones it keeps some of only what's over the limit is dropped; the other clutter all goes", () => {
  const bag = new Map([["andesite", 70], ["tuff", 30], ["calcite", 20], ["dripstone_block", 5], ["cobblestone", 640], ["dirt", 300]]);
  expect(clutterToDrop(bag, (n: string) => ({ andesite: 228, tuff: 20 })[n] ?? 0)).toEqual([{ name: "andesite", count: 42 }, { name: "dripstone_block", count: 5 }]);
});
