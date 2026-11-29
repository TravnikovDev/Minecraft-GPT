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
const R = await import(`${ROOT}/src/building/renew.ts`);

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

test("paintings, armor stands and flowers: what they go on, and nothing goes on them", () => {
  expect(["painting", "armor_stand", "poppy", "composter", "cauldron", "smithing_table", "dirt"].map((b) => P.kindOf(b))).toEqual(["painting", "stand", "flower", "table", "table", "table", "cube"]);
  expect(P.waysToPlace({ block: "painting", facing: "south" })).toEqual([{ against: "north" }]);
  for (const b of ["armor_stand", "poppy"]) expect(P.waysToPlace({ block: b })).toEqual([{ against: "down" }]);
  for (const b of ["painting", "armor_stand", "poppy", "composter", "cauldron", "smithing_table"]) expect([b, P.holds(b)]).toEqual([b, false]);
  expect(["painting", "armor_stand", "lantern"].map((b) => P.isEntityPiece(b))).toEqual([true, true, false]);
  // Grass grows over its soil
  expect([P.isPiece({ block: "dirt" }, "grass_block", {}), P.isPiece({ block: "stone" }, "grass_block", {})]).toEqual([true, false]);
  expect(D.readDesign(hut(undefined, { key: [...KEY, k("P", "painting")] }), () => true).problems.join()).toContain("needs a facing");
});

/** A furnishing for the hut: nothing but what `change` puts in. */
function things(change: (layers: string[][]) => void, key: any[]): any {
  const layers = Array.from({ length: 10 }, () => Array(7).fill("......."));
  change(layers);
  return { description: "Things.", key, layers };
}

test("what goes in a building only goes in its empty cells; what's drawn on it is left out, and told", () => {
  const { house } = read(hut());
  const known2 = (b: string): boolean => P.isEntityPiece(b) || known(b);
  const key = [k("P", "painting", { facing: "west" }), k("l", "lantern", { half: "top" }), k("b", "red_bed", { facing: "east" }), k("o", "oak_planks")];
  const inside = D.readFurnishing(things((l) => {
    l[2]![3] = ".....P.";
    l[3]![2] = "..l....";
    l[5]![3] = "..b....";
    l[0]![0] = "o......"; // the floor
    l[5]![1] = "b......"; // its wall
    l[5]![5] = ".....b."; // its head would be in the wall
  }, key), house, known2);
  expect([...inside.cells.keys()].sort()).toEqual(["2,3,2", "2,5,3", "3,5,3", "5,2,3"]);
  expect(inside.cells.get("3,5,3")).toMatchObject({ block: "red_bed", part: "head" });
  expect(inside.problems.join()).toContain("Drawn where the building is: oak_planks at layer 0 row 0 column 0");
  expect(inside.problems.join()).toContain("red_bed at layer 5 row 5 column 5");
  // In the order it goes in: from the bottom up, hung from what stands
  const { layers, stuck } = D.buildOrder({ ...house, cells: inside.cells }, house);
  expect(stuck).toEqual([]);
  expect(layers.filter((l: string[]) => l.length > 0)).toEqual([["5,2,3"], ["2,3,2"], ["2,5,3"]]);
});

test("a garden: flowers on the ground where the building leaves it, and on soil put there", () => {
  const { house } = read(hut((l) => (l[0] = [...Array(6).fill("#######"), "......."]).length && void (l[1]![6] = ".......")));
  const inside = D.readFurnishing(things((l) => ((l[1]![6] = "p..d..."), (l[2]![6] = "...p...")), [k("p", "poppy"), k("d", "dirt")]), house, known);
  const { order, stuck } = D.buildOrder({ ...house, cells: inside.cells }, house);
  expect([[...order.slice(0, 2)].sort(), order.slice(2), stuck]).toEqual([["0,1,6", "3,1,6"], ["3,2,6"], []]);
});

test("its rooms are walked to from the door, up its steps, whatever opens to the sky; a roof terrace isn't one of them", () => {
  const rooms = (d: any): Map<number, number> => {
    const at = new Map<number, number>();
    for (const c of D.walkable(read(d).house).inside) at.set(D.cellOf(c).y, (at.get(D.cellOf(c).y) ?? 0) + 1);
    return at;
  };
  const closed = rooms(hut());
  expect([closed.get(1)! > 9, closed.get(5)! > 9]).toEqual([true, true]); // both floors
  // The way out onto the roof, open over the steps: the rooms are still inside
  const opened = rooms(hut((l) => (l[8]![2] = "#...###")));
  expect([opened.get(1), opened.get(5)! >= closed.get(5)! - 3]).toEqual([closed.get(1), true]);
  expect([...closed.keys()].some((y) => y >= 9)).toBe(false); // on the roof, under the sky
  // No door, no way in
  expect(D.walkable(read(hut((l) => (l[1]![6] = "#######"))).house).inside.size).toBe(0);
});

test("brought up to date: the walls in its windows become fences and its standing lanterns go, nothing else", () => {
  const key = [...KEY, k("w", "cobblestone_wall"), k("L", "lantern", { half: "bottom" }), k("h", "lantern", { half: "top" })];
  const old = hut((l) => {
    l[2] = l[2]!.map((row) => row.replace(/g/g, "w")); // windows one high
    l[5]![2] = "w.....w"; // two high, one over the other
    l[6]![2] = "w..h..w";
    l[5]![4] = "#L..w.#"; // a lantern on the floor, and a post in the room
    l[9] = ["w.w.w.w", ...Array(5).fill("......."), "w.w.w.w"]; // battlements
  }, { key });
  const { house } = read(old);
  expect(R.wallWindows(house).sort()).toEqual(["0,2,2", "0,5,2", "0,6,2", "2,2,0", "4,2,0", "6,2,2", "6,5,2", "6,6,2"]);
  const { design, was } = R.renewed(old, "acacia", known);
  expect(was).toEqual({ ...Object.fromEntries(R.wallWindows(house).map((c: string) => [c, "cobblestone_wall"])), "1,5,4": "lantern" });
  const next = read(design);
  expect(next.problems).toEqual([]);
  for (const [c, piece] of house.cells as Map<string, any>) {
    const now = next.house.cells.get(c);
    if (was[c] === "lantern") expect(now).toBeUndefined();
    else expect([c, now.block]).toEqual([c, was[c] ? "acacia_fence" : piece.block]);
  }
  // The second request is told it's lived in
  const brief = { biome: "savanna", nearBiomes: [], supplies: { stock: new Map(), finds: new Map(), smelts: 0 }, farStock: new Map(), history: [] };
  expect([A.furnishingText(brief, design, true).includes("stay where they are"), A.furnishingText(brief, design).includes("lived in")]).toEqual([true, false]);
  // An old light only goes with a new one near it, on its own floor
  const at = { x: 5, y: 1, z: 5 };
  expect([R.litBy(at, [{ x: 8, y: 4, z: 9 }]), R.litBy(at, [{ x: 5, y: 9, z: 5 }]), R.litBy(at, [{ x: 13, y: 4, z: 5 }]), R.litBy(at, [])]).toEqual([true, false, false, false]);
});

test("two requests: the building with fenced windows and no furniture, then what goes in it", () => {
  for (const part of ["WINDOWS ARE WOODEN FENCES", "Never wall blocks", "Draw NO furniture", "PLAIN FULL BLOCKS ON A WALL", "ROOM FOR A GARDEN"]) expect(A.ARCHITECT).toContain(part);
  for (const part of ["glass_pane", "crafting_table", "armor_stand", "carpets"]) expect(A.ARCHITECT).not.toContain(part);
  for (const part of ["LOTS OF STORAGE", "at least FOUR double chests", "EVERY ROOM", "PAINTINGS on the walls", "LIGHTS HANG", "NEVER on the floor", "FLOWERS AND A GARDEN", "armor_stand", "8 sticks and 1 wool -> a painting", "Only cells that are '.'"]) expect(A.FURNISHER).toContain(part);
  expect(P.waysToPlace({ block: "lantern", half: "top" })).toEqual([{ against: "up" }]);
  // The second is told the building as it was drawn, and what's left
  const design = hut();
  const text = A.furnishingText({ biome: "savanna", nearBiomes: [], supplies: { stock: new Map([["oak_log", 40]]), finds: new Map([["poppy", 5]]), smelts: 9 }, farStock: new Map(), history: ["Day 3: I dug."] }, design);
  for (const part of ['"Hut", 7 wide, 7 deep, 10 layers', "D = oak_door, facing north", "s = oak_slab, bottom", `Layer 4:\n${design.layers[4].join("\n")}`, "Layer 9:", "40 oak_log", "5 poppy", "Day 3: I dug."]) expect(text).toContain(part);
});

test("what's left for the furniture is what the building doesn't take", () => {
  const supplies = { stock: new Map([["cobblestone", 100], ["oak_log", 3]]), finds: new Map([["oak_log", 20], ["poppy", 2]]), smelts: 32 };
  const left = M.suppliesAfter(supplies, { uses: new Map([["cobblestone", 60], ["oak_log", 3]]), raw: new Map([["oak_log", 5]]), smelts: new Map([["stone", 12]]), steps: [] });
  expect([obj(left.stock), obj(left.finds), left.smelts]).toEqual([{ cobblestone: 40 }, { oak_log: 15, poppy: 2 }, 20]);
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

test("one barrel is counted with all the planks its slabs take", () => {
  expect([...M.billFor(new Map([["barrel", 1]]), recipeOf, new Map()).raw]).toEqual([["acacia_log", 3]]);
});

test("carpets are made of wool of their own colour, never by dyeing others", () => {
  expect(recipeOf("white_carpet")).toEqual({ makes: 3, takes: { white_wool: 2 } });
  expect([...M.billFor(new Map([["white_carpet", 7]]), recipeOf, new Map()).raw]).toEqual([["white_wool", 6]]);
  expect(recipeOf("no_such_carpet")).toBeNull();
});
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

test("a castle with more stone than wood, else a house; another idea each time", () => {
  const stone = { stock: new Map([["cobblestone", 400], ["oak_log", 30]]), finds: new Map([["wool", 3]]), smelts: 32 };
  const brief = (supplies: any, plot = 14): string => A.briefText({ biome: "savanna", nearBiomes: [], plot, supplies, farStock: new Map(), history: [], before: [] });
  expect(brief(stone, 20)).toContain("7 to 15 each");
  const wood = { ...stone, stock: new Map([["cobblestone", 300], ["oak_log", 100]]) }; // 400 planks of it
  expect([M.castle(stone), M.castle(wood)]).toEqual([true, false]);
  expect(brief(stone)).toContain("Build a CASTLE");
  expect(brief(wood)).toContain("Build a HOUSE");
  const ideas = Array.from({ length: 8 }, () => brief(stone).match(/starting idea: (.*)/)![1]);
  expect(new Set(ideas).size).toBe(8);
});

