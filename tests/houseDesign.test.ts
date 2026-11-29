// A house as the model draws it: read into cells, looked over like a player
// would before building it, what it takes worked out to the last log, and
// the order and the way every piece goes in.
import { expect, test } from "bun:test";
import { useFakeBot } from "./fakeBody";
const ROOT = `${import.meta.dir}/..`;
const registry = require(`${ROOT}/node_modules/prismarine-registry`)("1.20.4");
useFakeBot({});
const D = await import(`${ROOT}/src/building/design.ts`);
const M = await import(`${ROOT}/src/building/materials.ts`);
const P = await import(`${ROOT}/src/building/pieces.ts`);
const A = await import(`${ROOT}/src/building/architect.ts`);

const known = (b: string): boolean => registry.blocksByName[b] !== undefined;
const k = (symbol: string, block: string, over: object = {}): any => ({ symbol, block, facing: null, half: null, axis: null, ...over });
const KEY = [
  k("#", "cobblestone"), k("g", "glass_pane"), k("D", "oak_door", { facing: "north" }), k("C", "crafting_table"), k("F", "furnace", { facing: "south" }),
  k("H", "chest", { facing: "south" }), k("b", "white_bed", { facing: "north" }), k("t", "torch"), k("s", "oak_slab", { half: "bottom" }),
];
/** A 7 by 7 hut, 5 high, that has everything; `change` makes it wrong. */
function hut(change: (layers: string[][]) => void = () => {}, over: object = {}): any {
  const full = Array(7).fill("#######");
  const layers = [
    [...full],
    ["#######", "#CFHH.#", "#.....#", "#b....#", "#....t#", "#.....#", "###D###"],
    ["##g#g##", "#.....#", "g.....g", "#.....#", "#.....#", "#.....#", "###.###"],
    ["#######", "#.....#", "#.....#", "#.....#", "#.....#", "#.....#", "#######"],
    [...full],
  ];
  change(layers);
  return { width: 7, depth: 7, height: 5, name: "Hut", description: "A hut.", key: KEY, layers, ...over };
}
const read = (d: any): any => D.readDesign(d, known);
const wrong = (d: any): string[] => {
  const { house, problems } = read(d);
  return problems.length > 0 ? problems : D.lookOver(house);
};

test("a good hut has nothing wrong with it; its door and bed fill their other cells", () => {
  const { house, problems } = read(hut());
  expect(problems).toEqual([]);
  expect(D.lookOver(house)).toEqual([]);
  expect(house.cells.get("3,2,6")).toMatchObject({ block: "oak_door", part: "upper" });
  expect(house.cells.get("1,1,2")).toMatchObject({ block: "white_bed", part: "head" });
});

test("what's drawn wrong is told: sizes, rows, characters, blocks, facings", () => {
  expect(wrong(hut(undefined, { width: 6 }))[0]).toContain("width is 6; it must be 7 to 20");
  expect(wrong(hut(undefined, { depth: 21 }))[0]).toContain("7 to 20");
  expect(wrong(hut((l) => (l[3]![2] = "#....#"))).join()).toContain("layer 3 row 2 has 6 characters, not 7");
  expect(wrong(hut((l) => l.pop())).join()).toContain("there are 4 layers; height says 5");
  expect(wrong(hut((l) => (l[3]![2] = "#..?..#"))).join()).toContain("Characters not in the key: ?");
  const keyed = (...more: any[]): string => wrong(hut(undefined, { key: [...KEY, ...more] })).join();
  for (const b of ["tnt", "sand", "lava", "diamond_block", "no_such_block", "oak_sign"]) expect(keyed(k("x", b))).toContain(`${b} can't be built with`);
  expect(keyed(k("x", "oak_stairs", { half: "top" }))).toContain("needs a facing");
  expect(keyed(k("x", "oak_stairs", { facing: "east" }))).toContain("needs a half");
  expect(keyed(k("#", "stone"))).toContain("twice");
  expect(keyed(k("xy", "stone"))).toContain("one character");
  // Something where the bed's head goes; a door drawn in both its cells is fine
  expect(wrong(hut((l) => (l[1]![2] = "#C....#"))).join()).toContain("also fills layer 1 row 2 column 1");
  expect(wrong(hut((l) => (l[2]![6] = "###D###")))).toEqual([]);
});

test("a house that isn't one: no way in, a gap, dark, no furniture, no windows", () => {
  expect(wrong(hut((l) => ((l[1]![6] = "#######"), (l[2]![6] = "#######")))).join()).toContain("No way in");
  const open = wrong(hut((l) => (l[4]![3] = "###.###"))).join();
  expect(open).toContain("isn't closed");
  expect(open).toContain("layer 4 row 3 column 3"); // where it gets in
  expect(wrong(hut((l) => (l[1]![4] = "#.....#"))).join()).toContain("Dark inside");
  expect(wrong(hut((l) => (l[1]![1] = "#CF...#"))).join()).toContain("every house needs a chest");
  expect(wrong(hut((l) => (l[2] = l[2]!.map((r) => r.replace(/g/g, "#"))))).join()).toContain("no windows");
  // The bed walled off
  expect(wrong(hut((l) => ((l[1] = ["#######", "#CFHH.#", "###...#", "#b#...#", "#.#..t#", "###...#", "###D###"]), (l[2]![1] = "#.....#"), (l[2]![2] = "###...g"), (l[2]![3] = "#.#...#"), (l[2]![4] = "#.#...#"), (l[2]![5] = "###...#")))).join()).toMatch(/Can't be walked up to|also fills/);
});

test("what wouldn't stay up, or has nothing to go against", () => {
  const add = (key: any[], change: (l: string[][]) => void): string => wrong(hut(change, { key: [...KEY, ...key] })).join();
  expect(add([k("w", "wall_torch", { facing: "south" })], (l) => (l[2]![3] = "#..w..#"))).toContain("needs a full block on its north side");
  expect(add([k("w", "wall_torch", { facing: "south" })], (l) => (l[2]![1] = "#..w..#"))).toBe("");
  expect(add([k("L", "lantern", { half: "top" })], (l) => (l[2]![3] = "#..L..#"))).toContain("lantern needs a block over it");
  expect(add([k("c", "red_carpet")], (l) => (l[2]![3] = "#..c..#"))).toContain("needs a full block under it");
  expect(add([], (l) => (l[2]![1] = "#..##.#"))).toContain("chest can't open");
  expect(add([], (l) => (l[2]![3] = "#..#..#"))).toContain("Floating");
  // A log lying north-south goes against its north or south side only
  expect(add([k("z", "oak_log", { axis: "z" })], (l) => (l[3]![3] = "#z....#"))).toContain("Floating");
  expect(add([k("z", "oak_log", { axis: "z" })], (l) => (l[3]![1] = "#z....#"))).toBe("");
});

test("every piece is placed after what it goes against, bottom up, the furniture last", () => {
  const { house } = read(hut());
  const { order, stuck } = D.buildOrder(house);
  expect(stuck).toEqual([]);
  expect(order.length).toBe([...house.cells.values()].filter((p: any) => !p.part).length);
  const filled = new Set<string>();
  for (const c of order) {
    const p = D.cellOf(c);
    expect(P.waysToPlace(house.cells.get(c)).some((w: any) => p.y === 0 || filled.has(P.key(P.at(p, w.against))))).toBe(true);
    filled.add(c);
  }
  const kinds = order.map((c: string) => D.phaseOf(house.cells.get(c)));
  expect(kinds).toEqual([...kinds].sort());
});

test("which way it looks and where it clicks, so everything faces as drawn", () => {
  const way = (block: string, over: object = {}): any => P.waysToPlace({ block, ...over })[0];
  expect(way("oak_stairs", { facing: "east", half: "bottom" })).toEqual({ against: "down", look: "east" });
  expect(way("oak_stairs", { facing: "east", half: "top" })).toEqual({ against: "up", look: "east" });
  expect(P.waysToPlace({ block: "oak_stairs", facing: "east", half: "top" })).toContainEqual({ against: "north", half: "top", look: "east" });
  expect(way("chest", { facing: "south" })).toEqual({ against: "down", look: "north" }); // it turns to whoever places it
  expect(way("white_bed", { facing: "west" })).toEqual({ against: "down", look: "west" });
  expect(way("oak_door", { facing: "north" })).toEqual({ against: "down", look: "north" });
  expect(way("wall_torch", { facing: "south" })).toEqual({ against: "north" });
  expect(way("ladder", { facing: "east" })).toEqual({ against: "west" });
  expect(way("oak_trapdoor", { facing: "east", half: "top" })).toEqual({ against: "west", half: "top" });
  expect(way("lantern", { half: "top" })).toEqual({ against: "up" });
  expect(P.waysToPlace({ block: "oak_log", axis: "x" }).map((w: any) => w.against)).toEqual(["east", "west"]);
  // Never against what would open instead
  for (const b of ["chest", "crafting_table", "furnace", "oak_door", "white_bed", "oak_trapdoor"]) expect([b, P.holds(b)]).toEqual([b, false]);
  for (const b of ["cobblestone", "oak_stairs", "glass_pane", "grass_block"]) expect([b, P.holds(b)]).toEqual([b, true]);
});

test("it's only in when it's the right way round; any bed will do", () => {
  expect(P.isPiece({ block: "oak_stairs", facing: "east", half: "top" }, "oak_stairs", { facing: "east", half: "top" })).toBe(true);
  expect(P.isPiece({ block: "oak_stairs", facing: "east", half: "top" }, "oak_stairs", { facing: "west", half: "top" })).toBe(false);
  expect(P.isPiece({ block: "oak_stairs", facing: "east", half: "top" }, "oak_stairs", { facing: "east", half: "bottom" })).toBe(false);
  expect(P.isPiece({ block: "oak_slab", half: "top" }, "oak_slab", { type: "bottom" })).toBe(false);
  expect(P.isPiece({ block: "oak_log", axis: "x" }, "oak_log", { axis: "y" })).toBe(false);
  expect(P.isPiece({ block: "white_bed", facing: "east" }, "red_bed", { facing: "east" })).toBe(true);
  expect(P.isPiece({ block: "lantern", half: "top" }, "lantern", { hanging: true })).toBe(true);
});

// --- Materials ---

const recipeOf = M.recipesOf(registry, "acacia");
const bill = (wanted: Record<string, number>, stock: Record<string, number> = {}): any => M.billFor(new Map(Object.entries(wanted)), recipeOf, new Map(Object.entries(stock)));
const obj = (m: Map<string, number>): object => Object.fromEntries(m);

test("what it takes, all the way down, with what there is used first", () => {
  // 8 tile stairs: 12 tiles, so 12 bricks, 12 polished, 12 cobbled deepslate
  expect(obj(bill({ deepslate_tile_stairs: 8 }).raw)).toEqual({ cobbled_deepslate: 12 });
  expect(bill({ deepslate_tile_stairs: 8 }).steps.map((s: any) => s.item)).toEqual(["cobbled_deepslate", "polished_deepslate", "deepslate_bricks", "deepslate_tiles", "deepslate_tile_stairs"]);
  expect(obj(bill({ stone_bricks: 8 }).smelts)).toEqual({ stone: 8 });
  expect(obj(bill({ smooth_stone: 10 }, { smooth_stone: 4 }).smelts)).toEqual({ stone: 6, smooth_stone: 6 });
  // 16 panes are 6 glass; what's over from one craft goes into the next
  expect(obj(bill({ glass_pane: 17 }).raw)).toEqual({ sand: 12 });
  expect(obj(bill({ acacia_planks: 1, acacia_slab: 6 }).raw)).toEqual({ acacia_log: 1 });
  expect(obj(bill({ polished_diorite: 10 }, { diorite: 9 }).raw)).toEqual({ diorite: 3 });
  // Furniture from any wood, so from the wood there is
  expect(obj(bill({ chest: 1, bed: 1 }).raw)).toEqual({ acacia_log: 3, wool: 3 });
  const used = bill({ cobblestone_stairs: 8 }, { cobblestone: 100 });
  expect([obj(used.raw), obj(used.uses)]).toEqual([{}, { cobblestone: 12 }]);
});

test("every block it can be drawn with can be made from raw things alone", () => {
  const raw = /_log$|_wool$|^(wool|cobblestone|cobbled_deepslate|andesite|diorite|granite|tuff|sand|coal|clay_ball|iron_ingot)$/;
  const odd: string[] = [];
  for (const b of registry.blocksArray) {
    if (!/^(acacia|oak|stone|cobble|deepslate|polished|smooth_stone|glass|brick|furnace|chest|barrel|lantern|torch|ladder|crafting)/.test(b.name) || !P.kindOf(b.name)) continue;
    if (/_bed$/.test(b.name) || !registry.itemsByName[P.itemOf(b.name)]) continue;
    for (const item of bill({ [P.itemOf(b.name)]: 1 }).raw.keys()) if (!raw.test(item)) odd.push(`${b.name}: ${item}`);
  }
  expect(odd.filter((o) => !/blackstone|copper|prismarine|_coral|exposed|basalt|tuff_|red_sand/.test(o))).toEqual([]);
});

test("what can't be had, and too much for the furnace, are told", () => {
  const supplies = { stock: new Map([["acacia_log", 5]]), finds: new Map([["acacia_log", 10]]), smelts: 20 };
  expect(M.cantHave(bill({ acacia_planks: 60 }, { acacia_log: 5 }), supplies)).toEqual([]);
  expect(M.cantHave(bill({ acacia_planks: 80 }, { acacia_log: 5 }), supplies)[0]).toContain("It takes 20 acacia_log: there are 5, and about 10 more can be found. Use 5 less");
  expect(M.cantHave(bill({ flower_pot: 1 }), supplies).join()).toContain("clay_ball");
  expect(M.cantHave(bill({ stone: 21 }, { cobblestone: 64 }), supplies).join()).toContain("It takes 21 smelts");
});

test("the whole check: it must fit the ground there is, and be made of what there is", () => {
  const supplies = { stock: new Map([["cobblestone", 400], ["oak_log", 10], ["acacia_log", 10], ["coal", 5]]), finds: new Map([["sand", 20], ["wool", 3]]), smelts: 32 };
  const check = (d: any, plot = 10, s: any = supplies): any => A.checkDesign(d, { plot, supplies: s }, known, recipeOf);
  const { plan, problems } = check(hut());
  expect(problems).toEqual([]);
  expect(plan.order.length).toBeGreaterThan(100);
  expect(check(hut(), 6).problems.join()).toContain("there's ground for 6 by 6 at most");
  expect(check(hut(), 10, { ...supplies, stock: new Map() }).problems.join()).toContain("cobblestone");
});

test("the architect is told the size there's room for, the stock, what's far, what's near, and lately", () => {
  const text = A.briefText({
    biome: "savanna", nearBiomes: ["plains (32 blocks off)"], plot: 14,
    supplies: { stock: new Map([["cobblestone", 3000], ["cobbled_deepslate", 6000]]), finds: new Map([["acacia_log", 60], ["poppy", 5]]), smelts: 100 },
    farStock: new Map([["cobbled_deepslate", 4500]]), history: ["Day 3: I dug."], before: ["Old House: grey"],
  });
  for (const part of ["Biome: savanna", "plains (32 blocks off)", "7 to 14 each", "6000 cobbled_deepslate, 3000 cobblestone", "deep in the mine, a long way to carry (use what's at home first): 4500 cobbled_deepslate", "60 acacia_log, 5 poppy", "100 items", "Day 3: I dug.", "Old House: grey"]) expect(text).toContain(part);
  expect(A.ARCHITECT).toContain("BEAUTIFUL");
});

test("with no glass to be had, fences in the walls are its windows, and it's told so; with some, they aren't", () => {
  const none = { stock: new Map([["cobblestone", 400], ["oak_log", 30], ["acacia_log", 30], ["coal", 5]]), finds: new Map([["wool", 3]]), smelts: 32 };
  const sandy = { ...none, finds: new Map([["wool", 3], ["sand", 20]]) };
  expect([M.canGlaze(none), M.canGlaze(sandy), M.canGlaze({ ...none, stock: new Map([["glass_pane", 8]]) }), M.canGlaze({ ...none, finds: new Map([["sand", 3]]) })]).toEqual([false, true, true, false]);
  const fenced = hut(undefined, { key: [...KEY.filter((e) => e.symbol !== "g"), k("g", "oak_fence")] });
  const check = (d: any, supplies: any): any => A.checkDesign(d, { plot: 10, supplies }, known, recipeOf);
  expect(check(fenced, none).problems).toEqual([]);
  expect(check(fenced, sandy).problems.join()).toContain("no windows");
  const brief = (supplies: any): string => A.briefText({ biome: "savanna", nearBiomes: [], plot: 14, supplies, farStock: new Map(), history: [], before: [] });
  expect(brief(none)).toContain("Its windows are fences");
  expect(brief(sandy)).not.toContain("Its windows are fences");
  // There's none at all: it's told to leave it out, not to use a few less
  expect(check(hut(), none).problems.join()).toContain("there's none to be had at all: leave out everything made from it (glass, glass_pane)");
});

test("a house only a few things short can still be built, never one that's wrong, far short, or too much to smelt", () => {
  const supplies = (cobblestone: number, over: object = {}): any => ({ stock: new Map([["cobblestone", cobblestone], ["oak_log", 30], ["acacia_log", 30], ["coal", 5]]), finds: new Map([["wool", 3], ["sand", 20]]), smelts: 32, ...over });
  const check = (d: any, s: any): any => A.checkDesign(d, { plot: 10, supplies: s }, known, recipeOf);
  const needs = check(hut(), supplies(0)).problems.join().match(/It takes (\d+) cobblestone/)![1];
  const few = check(hut(), supplies(Number(needs) - 10));
  expect([few.plan, few.nearly?.order.length > 100, few.problems.length]).toEqual([null, true, 1]);
  expect(check(hut(), supplies(Number(needs) - 40)).nearly).toBeUndefined();
  expect(check(hut(), supplies(Number(needs) - 10, { smelts: 0 })).nearly).toBeUndefined();
  const dark = hut((l) => (l[1]![4] = "#.....#"));
  expect(check(dark, supplies(Number(needs) - 10)).nearly).toBeUndefined();
});
