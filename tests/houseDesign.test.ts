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
  k("H", "chest", { facing: "south" }), k("b", "white_bed", { facing: "north" }), k("t", "torch"), k("s", "oak_slab", { half: "bottom" }), k("S", "cobblestone_stairs", { facing: "north", half: "bottom" }),
];
/** A 7 by 7 house with two floors and a flat roof that has everything; `change` makes it wrong. */
function hut(change: (layers: string[][]) => void = () => {}, over: object = {}): any {
  const full = Array(7).fill("#######");
  const layers = [
    [...full],
    ["#######", "#CFHH.#", "#.....#", "#b....#", "#...t.#", "#....S#", "###D###"],
    ["##g#g##", "#.....#", "g.....g", "#.....#", "#....S#", "#.....#", "###.###"],
    ["#######", "#.....#", "#.....#", "#....S#", "#.....#", "#.....#", "#######"],
    ["#######", "#######", "#####S#", "#####.#", "#####.#", "#####.#", "#######"],
    ["#######", "#t....#", ...Array(4).fill("#.....#"), "#######"],
    ...Array.from({ length: 2 }, () => ["#######", ...Array(5).fill("#.....#"), "#######"]),
    [...full],
    [...Array(3).fill("......."), "...t...", ...Array(3).fill(".......")],
  ];
  change(layers);
  return { width: 7, depth: 7, height: 10, name: "Hut", description: "A hut.", key: KEY, layers, ...over };
}
const read = (d: any): any => D.readDesign(d, known);
const wrong = (d: any): string[] => read(d).problems;

test("a house is read as it's drawn; its door and bed fill their other cells", () => {
  const { house, problems } = read(hut());
  expect(problems).toEqual([]);
  expect(house.cells.get("3,2,6")).toMatchObject({ block: "oak_door", part: "upper" });
  expect(house.cells.get("1,1,2")).toMatchObject({ block: "white_bed", part: "head" });
});

test("what's drawn wrong is told: sizes, rows, characters, blocks, facings", () => {
  expect(wrong(hut(undefined, { width: 6 }))[0]).toContain("width is 6; it must be 7 to 15");
  expect(wrong(hut(undefined, { depth: 16 }))[0]).toContain("7 to 15");
  expect(wrong(hut((l) => (l[3]![2] = "#....#"))).join()).toContain("layer 3 row 2 has 6 characters, not 7");
  // (a longer row counts in its size, so there's ground for it)
  const long = read(hut((l) => (l[3]![2] = "#.....##"))).house;
  expect([long.width, long.depth, long.height, long.cells.has("7,3,2")]).toEqual([8, 7, 10, true]);
  expect(wrong(hut((l) => l.pop())).join()).toContain("there are 9 layers; height says 10");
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

test("layer by layer, each piece after what it goes against, the furniture and the lights last", () => {
  const { house } = read(hut());
  const { order, layers, stuck } = D.buildOrder(house);
  expect(stuck).toEqual([]);
  expect(order).toEqual(layers.flat());
  expect(order.length).toBe([...house.cells.values()].filter((p: any) => !p.part).length);
  expect(layers.map((cells: string[]) => [...new Set(cells.map((c) => D.cellOf(c).y))])).toEqual(Array.from({ length: 10 }, (_, y) => [y]));
  const filled = new Set<string>();
  for (const c of order) {
    const p = D.cellOf(c);
    expect(P.waysToPlace(house.cells.get(c)).some((w: any) => p.y === 0 || filled.has(P.key(P.at(p, w.against))))).toBe(true);
    filled.add(c);
  }
  for (const cells of layers) {
    const kinds = cells.map((c: string) => D.phaseOf(house.cells.get(c)));
    expect(kinds).toEqual([...kinds].sort());
  }
  expect(layers[1].at(-1)).toBe("4,1,4");
  // A lantern under the next layer goes in with it; what's in the air never does
  const hung = read(hut((l) => ((l[3]![2] = "#.L...#"), (l[6]![3] = "#..#..#")), { key: [...KEY, k("L", "lantern", { half: "top" })] })).house;
  const built = D.buildOrder(hung);
  expect(built.layers[3]).not.toContain("2,3,2");
  expect(built.layers[4].at(-1)).toBe("2,3,2");
  expect(built.stuck).toEqual(["3,6,3"]);
});

test("a painting hangs on a wall, goes in with the layer over it, and holds nothing", () => {
  expect(P.kindOf("painting")).toBe("painting");
  expect(P.waysToPlace({ block: "painting", facing: "south" })).toEqual([{ against: "north" }]);
  expect([P.holds("painting"), P.itemOf("painting")]).toEqual([false, "painting"]);
  const { house, problems } = D.readDesign(hut((l) => (l[2]![1] = "#..P..#"), { key: [...KEY, k("P", "painting", { facing: "south" })] }), (b: string) => b === "painting" || known(b));
  expect(problems).toEqual([]);
  const { layers, stuck } = D.buildOrder(house);
  expect(stuck).toEqual([]);
  expect(layers[2]).not.toContain("3,2,1");
  expect(layers[3].at(-1)).toBe("3,2,1"); // after that layer's walls
  expect(D.readDesign(hut(undefined, { key: [...KEY, k("P", "painting")] }), () => true).problems.join()).toContain("needs a facing");
});

test("the architect is asked for storage, paintings and hanging lights, and for nothing that can't be put in", () => {
  for (const part of ["LOTS OF STORAGE", "at least FOUR double chests", "RICHLY FURNISHED", "PAINTINGS on the walls", "LIGHTS HANG", "NEVER on the floor", "8 sticks and 1 wool -> a painting"]) expect(A.ARCHITECT).toContain(part);
  // Nothing can go against a barrel: it would open
  expect(P.holds("barrel")).toBe(false);
  expect(A.ARCHITECT).not.toMatch(/[Bb]arrels can be stacked|sides of barrels/);
  expect(P.waysToPlace({ block: "lantern", half: "top" })).toEqual([{ against: "up" }]);
});

test("the layer it's on is the lowest one with anything left, and only that one's blocks", () => {
  const layers = [["a", "b"], ["c"], ["d", "e"]];
  expect(D.layerNow(layers, ["a", "c", "e"])).toEqual({ layer: 0, cells: ["a"] });
  expect(D.layerNow(layers, ["e", "d"])).toEqual({ layer: 2, cells: ["d", "e"] });
  expect(D.layerNow(layers, [])).toBeNull();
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

test("the architect is told the size there's room for, the stock, what's far, what's near, and lately", () => {
  const text = A.briefText({
    biome: "savanna", nearBiomes: ["plains (32 blocks off)"], plot: 14,
    supplies: { stock: new Map([["cobblestone", 3000], ["cobbled_deepslate", 6000]]), finds: new Map([["acacia_log", 60], ["poppy", 5]]), smelts: 100 },
    farStock: new Map([["cobbled_deepslate", 4500]]), history: ["Day 3: I dug."], before: ["Old House: grey"],
  });
  for (const part of ["Biome: savanna", "plains (32 blocks off)", "7 to 14 each", "6000 cobbled_deepslate, 3000 cobblestone", "deep in the mine, a long way to carry (use what's at home first): 4500 cobbled_deepslate", "60 acacia_log, 5 poppy", "100 items", "Day 3: I dug.", "Old House: grey"]) expect(text).toContain(part);
  expect(A.ARCHITECT).toContain("BEAUTIFUL");
});

test("no glass nor sand for it: none is to be used; a castle with more stone than wood, else a house; another idea each time", () => {
  const none = { stock: new Map([["cobblestone", 400], ["oak_log", 30]]), finds: new Map([["wool", 3]]), smelts: 32 };
  const sandy = { ...none, finds: new Map([["wool", 3], ["sand", 20]]) };
  expect([M.canGlaze(none), M.canGlaze(sandy), M.canGlaze({ ...none, stock: new Map([["glass_pane", 8]]) }), M.canGlaze({ ...none, finds: new Map([["sand", 3]]) })]).toEqual([false, true, true, false]);
  const brief = (supplies: any, plot = 14): string => A.briefText({ biome: "savanna", nearBiomes: [], plot, supplies, farStock: new Map(), history: [], before: [] });
  expect(brief(none)).toContain("NO glass");
  expect(brief(sandy)).not.toContain("NO glass");
  expect(brief(none, 20)).toContain("7 to 15 each");
  const wood = { ...none, stock: new Map([["cobblestone", 300], ["oak_log", 100]]) }; // 400 planks of it
  expect([M.castle(none), M.castle(wood)]).toEqual([true, false]);
  expect(brief(none)).toContain("Build a CASTLE");
  expect(brief(wood)).toContain("Build a HOUSE");
  const ideas = Array.from({ length: 8 }, () => brief(none).match(/starting idea: (.*)/)![1]);
  expect(new Set(ideas).size).toBe(8);
});
