// Path: src/building/kinds.ts
// What it builds: one building at a time, each of a kind with a job, so its
// settlement grows into homes, buildings to work in and a castle that keeps
// its most valuable things. The bot picks the kind (what it lacks most,
// never the same twice in a row, what suits the place); the architect only
// draws how it looks. Each kind says how big it is, how many floors it has,
// what rooms it needs, what it's for and what shows that from outside; how
// one building of a kind is put together is drawn apart for each
// (building/concept), so no two worlds get the same one. Pure.

/** A range: the least and the most. */
export type Range = [min: number, max: number];

/** A kind of building. */
export type Kind = {
  id: string;
  /** In words, for the architect and for what it says. */
  name: string;
  group: "home" | "work" | "treasury";
  /** Blocks a side: its own walls (its plot has a ring round them on every side, RING). */
  side: Range;
  floors: Range;
  /** Layers high, roof included. */
  height: Range;
  /** Its rooms, each with its use. */
  rooms: string[];
  /** What it's for, in a sentence for the architect. */
  job: string;
  /** What shows its job from outside, never how its parts are put together or what it's made of (those are drawn for each building: building/concept, building/tones). Told to the architect first. */
  look: string;
  /** Its own ways of being put together, where the general ones don't suit it (a tower, a castle); one is drawn for each building. */
  massings?: string[];
  /** Its own roofs, drawn the same way; empty where its look fixes its roof. */
  roofs?: string[];
  /** What goes in it: its furniture and what shows its job, told to whoever furnishes it. */
  inside: string;
  /** The biomes it suits best (by their names). */
  suits?: RegExp;
  /** Where it goes: by its fields, by its shelter (its mine and workshop), or by its home. */
  near: "fields" | "shelter" | "home";
  /** The types the architect chooses its look from, where it has more than one. */
  types?: HomeType[];
  /** Built only when its need comes (a mine's entrance once its mine is dug out), never as its next building otherwise. */
  special?: true;
};

/**
 * A way a small home can be put together. The architect is given them all,
 * with each one's size and the step of the bot's journey it suits, and
 * chooses: no world starts with the same house as another.
 */
export type HomeType = { name: string; walls: string; levels: string; fits: string; look: string };

export const HOME_TYPES: HomeType[] = [
  {
    name: "framed cottage", walls: "6 to 9 by 5 to 7", levels: "1 level, 5 to 7 high",
    fits: "a first home: quick to build, mostly wood",
    look: "a low stone footing, posts of logs at its corners and between, plank walls between the posts, a gable roof of another colour with its rim past the gable ends, a chimney, and at one end a porch under the same roof with the door opening onto it",
  },
  {
    name: "porch house", walls: "8 to 9 by 6 to 7", levels: "1 level, 5 to 6 high",
    fits: "a first or second home on open, level ground",
    look: "one room and a railed porch strip along its front, both on a stone plinth 1 high; its front in two planes, darker panels a block forward of the paler wall, each with one tall narrow window; a flat roof on the room and a stepped one over the porch; the door at the side, up two steps",
  },
  {
    name: "stacked house", walls: "5 to 7 by 5 to 7", levels: "2 levels, 8 to 10 high",
    fits: "a first or second home where it has stone or another pale block to spare",
    look: "a closed, pale ground level used as its store, with only the door in it; a room above in wood with one wide window to the front; stairs outside along one side up to that room's door, or a ladder inside; a ledge of slabs between the levels; a flat roof slab that stands out past the walls",
  },
  {
    name: "podium house", walls: "7 by 9", levels: "2 levels on a podium, 9 to 11 high",
    fits: "a second or third home, once it farms",
    look: "a stone podium 2 high; on its back part a wooden box of two levels (store and furnaces below, bedroom above, a ladder between), on its front part a raised bed of soil with a fence round it; stone steps up the side to the door; a wide window on each level's front; a ledge and a roof slab that stand out",
  },
  {
    name: "terrace house", walls: "6 to 7 by 8 to 9", levels: "2 levels, 8 to 10 high",
    fits: "a second or third home, with plenty of wood",
    look: "wooden pillars every third cell with windows or pale panels between them; a thick band round the top of each level that stands out a cell; the upper level only half the footprint, the rest of the lower roof a railed terrace with green on it",
  },
  {
    name: "tower home", walls: "5 by 5", levels: "3 levels, 10 to 12 high",
    fits: "a later small home, with plenty of blocks and little ground",
    look: "one dark wall at the back the whole height with a ladder up its middle; a pale band round each level and windows between the bands on the other three sides; one job a level (table and seats, then chests and furnace, then bed); a roof slab that stands out; a post with a light at each level",
  },
  {
    name: "tower and hall", walls: "9 by 7 to 9", levels: "a tower of 3 levels, 10 to 12 high, and a hall of 1",
    fits: "a later home, once it has stone bricks or another strong block in plenty",
    look: "a small round tower (5 across, its corners set in a cell, a band between its levels, a pointed roof with wide eaves or a top that flares out) joined at a corner to a low framed hall with a gable roof; the door in the angle between them; a ladder up the tower, the bed at its top",
  },
  {
    name: "open-bay house", walls: "7 to 9 by 6 to 7", levels: "1 level and a loft, 6 to 8 high",
    fits: "a first or second home by its fields",
    look: "one roof on a frame of logs over a closed room at one end and an open bay at the other, the bay fenced as a bed for crops or flowers; the frame's beams run past the corners; a loft for the bed under the roof, up a ladder",
  },
];

/** Its very first building: a small home, of the type the architect chooses for it. */
export const FIRST_HOME = "first_home";

/**
 * The ring of its plot round a building's own walls, on every side: only for
 * what sticks out and stands at its foot (eaves, ledges, steps, a porch, a
 * hedge). With its walls on its plot's edge nothing could.
 */
export const RING = 2;
/** A kind's plot for a building `side` wide: its walls and the ring round them. */
export const plotFor = (side: number): number => side + 2 * RING;
// Up to so wide (its walls), a building is drawn in one request: itself, what's in it and what's round it
const IN_ONE = 9;
/** True for a kind small enough to be drawn whole in one request. Pure. */
export const inOne = (kind: Kind | undefined): boolean => kind !== undefined && kind.side[1] <= IN_ONE;

export const KINDS: Kind[] = [
  // --- Homes ---
  {
    id: FIRST_HOME, name: "small home", group: "home", side: [7, 9], floors: [1, 3], height: [5, 12], near: "home", types: HOME_TYPES,
    rooms: ["where it stores and works: a hearth, a kitchen corner, its chests", "where it sleeps"],
    job: "Its first home.",
    look: "A small home of the type you choose below.",
    inside: "A hearth with its furnaces in it, a crafting table, a table with seats by a window, a bed, chests and barrels along the walls, a rug.",
  },
  {
    id: "cottage", name: "small home", group: "home", side: [7, 9], floors: [1, 3], height: [6, 12], near: "home", types: HOME_TYPES,
    rooms: ["where it stores and works: a hearth, a kitchen corner, its chests", "where it sleeps"],
    job: "A small home: a guest house, or a better one than its first.",
    look: "A small home of the type you choose below.",
    inside: "A hearth with its furnaces in it, a crafting table, a table with seats by a window, a bed with a table beside it, chests and barrels along the walls, a bookshelf, a rug.",
  },
  {
    id: "stacked_house", name: "small home", group: "home", side: [5, 9], floors: [2, 3], height: [8, 12], near: "home", types: HOME_TYPES,
    rooms: ["a store and workroom on the ground level", "a bedroom on the level above", "on a third level, a study or a lookout"],
    job: "A small home on two or three levels, one job a level: its store below, its bed above.",
    look: "A small home of the type you choose below, one of those with two levels or more.",
    inside: "Below: chests along one wall, furnaces and a crafting table. Above: a bed, a small table, a carpet. A light in every room.",
  },
  {
    id: "farmhouse", name: "farmhouse", group: "home", side: [9, 11], floors: [2, 2], height: [9, 12], near: "fields", suits: /plains|meadow|sunflower|forest/,
    rooms: ["kitchen", "main room", "pantry", "bedrooms upstairs"],
    job: "A home by its fields, of two floors.",
    look: "A farmhouse: a home that faces its fields, with a porch or a sheltered door on that side, a chimney over its kitchen, and room under its roof for the harvest.",
    inside: "A big kitchen table with seats, furnaces and a smoker by the hearth, a pantry of barrels, hay bales by the back door, beds upstairs (a double bed in the main bedroom), rugs and paintings.",
  },
  {
    id: "adobe_house", name: "adobe house", group: "home", side: [9, 11], floors: [1, 2], height: [5, 9], near: "home", suits: /desert|savanna|badlands/,
    rooms: ["main room or a small courtyard", "kitchen", "bedroom", "storeroom"],
    job: "A home with thick walls and a flat roof to stand on.",
    look: "An adobe house: thick earthen walls (terracotta, sandstone or mud bricks), a flat roof with a low wall round it to stand on, wooden beams sticking out under the roof's edge, small deep windows, and a shaded porch or courtyard.",
    roofs: [],
    inside: "A courtyard with a cauldron of water and potted cacti, a kitchen with a smoker, barrels and chests in its storeroom, a bed, and rugs of warm colours.",
  },
  // --- Work buildings ---
  {
    // Over the top of a new mine's stairs, once its first mine is dug out (building/mineEntrance)
    id: "mine_entrance", name: "mine entrance house", group: "work", side: [7, 9], floors: [1, 1], height: [5, 8], near: "shelter", special: true,
    rooms: ["the stairwell: the stairs down into the mine start in the middle of its floor and go down toward its back wall, under it", "a store along its walls for what comes up from the mine"],
    job: "The house over the mouth of the bot's new mine: the stairs go down from inside it, and what comes up is kept here.",
    look: "A miner's house over a mine's mouth: low and sturdy, thick walls of stone and earth, one wide door in its front, a small roof, a lantern by the door; plain and strong rather than fine.",
    inside: "Chests and barrels along its side walls for ore, stone and coal, a crafting table and a furnace, torches on the walls. The middle of its floor, the way from its door to it, and the strip from there to its back wall stay empty: the stairs go down there.",
  },
  {
    id: "library", name: "library", group: "work", side: [9, 9], floors: [1, 1], height: [7, 10], near: "home", special: true,
    rooms: ["the study: one open room with the enchanting table's place in the middle of its floor, and room for bookshelves all round it two blocks away"],
    job: "Where it enchants: its enchanting table in the middle, later ringed by bookshelves.",
    look: "A library: tall and quiet, with high narrow windows, a fine doorway and a roof that shows it's more than a shed.",
    inside: "The middle of the floor is left empty, five blocks by five, floor to two blocks up: no furniture, rug or light there, as the table and its bookshelves go there later. Against the walls beyond: a lectern, a desk and chair, chests and barrels, lanterns on the walls, a few plants. Draw no enchanting table and no bookshelves: the bot puts those in itself.",
  },
  {
    id: "smelting_house", name: "smelting house", group: "work", side: [8, 11], floors: [1, 2], height: [6, 10], near: "shelter",
    rooms: ["furnace room with a row of 4 to 6 furnaces", "store for fuel and ore", "a room above"],
    job: "Where it smelts: a row of furnaces with chests for fuel, ore and what comes out.",
    look: "A smelting house: a wide chimney over its furnaces, a big open doorway to carry ore in, a fuel store on one side, and few windows.",
    inside: "A row of 4 to 6 furnaces and blast furnaces with chests beside them for fuel, ore and ingots, barrels of coal, and a crafting table.",
  },
  {
    id: "smithy", name: "smithy", group: "work", side: [7, 10], floors: [1, 1], height: [6, 9], near: "shelter",
    rooms: ["the forge: a blast furnace, an anvil, a smithing table and a grindstone", "a store for ingots and gear at the back"],
    job: "Where it mends and upgrades its tools, weapons and armour: anvil, smithing table, grindstone, blast furnace.",
    look: "A smithy: a forge open to the front on stout pillars, a big chimney over its blast furnace, an anvil and a water trough (a cauldron) by the forge, and a walled store behind it.",
    inside: "An anvil, a smithing table, a blast furnace, a cauldron of water by the forge, armour stands, and chests for ingots and tools.",
  },
  {
    id: "workshop", name: "workshop", group: "work", side: [8, 11], floors: [1, 2], height: [6, 10], near: "shelter",
    rooms: ["workshop with crafting tables, a stonecutter, a loom and a cartography table", "a store for wood, stone and wool", "a room above"],
    job: "Where it crafts: crafting tables, a stonecutter, a loom, a cartography table.",
    look: "A workshop: wide doors on its ground floor, a workbench under an awning outside, and stacks of wood and stone by its walls.",
    inside: "Crafting tables, a stonecutter, a loom, a cartography table and a fletching table, each with room round it, and chests and barrels of wood, stone and wool.",
  },
  {
    id: "farm_building", name: "field shed", group: "work", side: [6, 9], floors: [1, 2], height: [5, 7], near: "fields", suits: /plains|meadow|sunflower|savanna|desert|forest/,
    rooms: ["a closed crop and seed store", "an open-sided work bay under the roof, with composters and hay"],
    job: "By its fields: where its harvest and seeds are kept, and where it works in the shade.",
    look: "A small field shed, as farmers build them: one roof on posts over a closed store at one end and an open work bay at the other, with wide eaves for shade, walls of whatever the land gives.",
    roofs: [
      "a low gable roof",
      "a single slope, high over its open bay and low over its store",
      "a hipped roof: four slopes up to a short ridge",
      "a barn roof in two pitches: steep at the sides, flatter on top",
      "a nearly flat roof of slabs on stout beams that run past its posts",
    ],
    inside: "Hay bales stacked in its work bay (and up to the roof in a corner), composters, barrels and chests for crops and seeds, a smoker for food, a crafting table, a cauldron of water and flower pots: a place to work the harvest, nothing for sleeping.",
  },
  {
    id: "fishing_house", name: "fishing house", group: "work", side: [7, 10], floors: [1, 2], height: [6, 9], near: "home", suits: /river|ocean|beach|swamp|mangrove/,
    rooms: ["a tackle room with barrels for rods and the catch", "a smoker kitchen for the fish", "a bunk room", "a porch or jetty on posts"],
    job: "Where it keeps its fishing rods, boats and catch, and smokes the fish.",
    look: "A fishing house: a porch or jetty on posts, barrels and crates stacked by its door, a smoker's chimney, and lights on posts.",
    inside: "Barrels for the catch, a smoker, chests for rods and boats' gear, a crafting table, a cauldron of water, and lanterns along its porch or jetty.",
  },
  {
    id: "potion_house", name: "potion house", group: "work", side: [7, 10], floors: [1, 2], height: [7, 11], near: "home",
    rooms: ["brewing room with brewing stands and a cauldron of water", "ingredient store with shelves of barrels and chests", "a little garden of flowers and nether wart (on soul sand) by its door", "a back room"],
    job: "Where it brews potions: brewing stands, a cauldron, its ingredients, and a little garden for what goes into them.",
    look: "A potion house: narrow and tall for its size, a crooked chimney, small windows (of coloured glass where there is any), leaves hanging under its eaves, and a herb garden by its door.",
    inside: "A brewing stand on a counter (where it has what it takes), a cauldron of water, shelves of barrels and chests for ingredients, bookshelves, a lectern, and potted flowers and herbs.",
  },
  {
    id: "storehouse", name: "storehouse", group: "work", side: [9, 13], floors: [1, 2], height: [8, 12], near: "home",
    rooms: ["big storeroom with rows of double chests and barrels", "a second storeroom upstairs", "small office"],
    job: "Where its everyday goods are kept: wood, stone, food.",
    look: "A storehouse: sturdy, on two levels, with wide double doors, small high windows, and a loading door high up.",
    inside: "Rows of double chests and barrels along every wall and down the middle, hay bales and wood stacked by its doors, a crafting table, and ladders up to its loft.",
  },
  {
    id: "library", name: "library", group: "work", side: [11, 15], floors: [2, 3], height: [10, 16], near: "home",
    rooms: [
      "the enchanting room: an enchanting table in the middle of a 5 by 5 floor with 15 bookshelves round it, two high, one block of air between them and the table (so it gives the best enchantments), the way in through a gap in that ring",
      "a two-storey reading hall: walls of bookshelves on both floors, a gallery round it upstairs, ladders, lecterns and tables",
      "a scriptorium with a lectern and a cartography table",
      "a study upstairs",
    ],
    job: "Where it enchants its gear (an enchanting table with all 15 bookshelves) and keeps its books.",
    look: "A library: tall narrow windows, its enchanting room showing from outside as a part of its own, and inside a gallery of bookshelves round its two-storey hall. The most detailed building after the castle.",
    inside: "In the enchanting room, the enchanting table among its 15 bookshelves as the room says; elsewhere walls of bookshelves, lecterns, tables with seats, a cartography table, rugs and hanging lanterns.",
  },
  {
    id: "watchtower", name: "watchtower", group: "work", side: [5, 7], floors: [3, 5], height: [12, 18], near: "home", suits: /hill|mountain|peak|slope|plateau|windswept/,
    rooms: ["guard room", "a room to rest in", "storeroom", "a lookout on top"],
    job: "A tall tower to look out over its settlement, lit all round.",
    look: "A watchtower: a narrow tall tower with narrow windows, a ladder or a stair winding up inside, and a lookout on top with a railing and lanterns all round.",
    massings: [
      "a straight shaft, a little wider at its foot, its lookout a cell wider than the shaft all round on upside-down stairs",
      "stepping in as it rises: its upper levels a cell narrower all round than its lower ones, with a ledge at the step",
      "a slim shaft growing out of a low, wider guard house at its foot, whose roof wraps round it",
      "a timber tower: four stout posts its whole height, closed rooms only at its foot and under its lookout, the levels between them open platforms with railings",
      "a shaft with a narrow stair turret up one side, ending beside the lookout under a small cap of its own",
    ],
    roofs: [
      "over its lookout, a pointed cap with wide eaves on four posts",
      "its lookout open to the sky behind a railing, with a small roofed shelter in its middle",
      "over its lookout, a low pyramid of slabs on posts, with a light hung under its middle",
      "its lookout closed in, with a window to each side, under a steep roof in two tiers",
    ],
    inside: "Ladders or a stair up through it, a guard room with an armour stand and a chest of arrows and food, seats to rest on, and lanterns all round its lookout.",
  },
  // --- Its treasury ---
  {
    id: "castle", name: "castle", group: "treasury", side: [10, 12], floors: [2, 4], height: [12, 18], near: "home", suits: /meadow|plains|hill|mountain|forest/,
    rooms: ["in the tower, at its foot, the treasury: double chests round its walls", "above it the armoury, with armour stands", "a lookout at the tower's top", "in the hall, a great hall with a long table and a hearth", "a store in the hall's loft"],
    job: "Its treasury: where its most valuable things are kept (diamonds, gold, enchanted gear, ender pearls, blaze rods).",
    look: "A small castle, made of a tower and a hall. The tower is what makes it a castle: about 7 across and at least twice as high as the hall's walls, round (its corners set in a cell) or eight-sided, with a band of a darker material or a ledge between its storeys, a window on each storey, and a crown that stands out past its walls, with a flag of wool on a pole where there's wool. The hall is a framed house: a footing in the tower's material, posts, lighter walls between them. Never a square keep and never walls round a courtyard. The only building with battlements.",
    massings: [
      "the tower at a corner of the hall, the door in the angle between them",
      "the tower in the middle of the hall's long front, standing half out of it, the door at its foot and the hall's two halves reaching out left and right",
      "the tower at one end of a long hall, on its axis, the hall's roof running into the tower's side",
      "the tower free of the hall, 2 or 3 cells off, joined to it at the upper level by a covered bridge with a way through under it",
      "the hall bent in an L round the tower's foot, the tower rising out of the angle",
      "the tower rising out of the hall itself: the hall wraps its foot on three sides, and only its upper storeys stand free",
    ],
    roofs: [
      "the tower's top flares out a cell on upside-down stairs and ends in battlements; the hall has a gable roof",
      "the tower ends in a tall pointed roof in two tiers with wide eaves; the hall has a steep gable roof",
      "the tower ends in an open lookout of posts and a railing under a low pointed cap; the hall has a hipped roof",
      "the tower's top storey is a cell wider than its shaft, under a pyramid roof; the hall has a barn roof in two pitches",
      "the tower ends in battlements round a smaller top room set back from them, with a pointed cap of its own; the hall has a lopsided gable, its long slope away from the tower",
    ],
    inside: "In the tower: the treasury's double chests and barrels round its lowest room, armour stands on the level above, a ladder up one wall, a lantern hung on every level. In the hall: a long table with seats, a hearth with furnaces and a smoker, chests in its loft, rugs and paintings.",
  },
];

export const kindById = (id: string | undefined): Kind | undefined => KINDS.find((k) => k.id === id);

/** True for a kind of building people sleep in: only homes have beds. */
// (a kind no longer built, the stilt house, keeps the beds it has)
export const hasBeds = (id: string | undefined): boolean => {
  const kind = kindById(id);
  return kind ? kind.group === "home" : id !== undefined;
};

/** A furnishing plan with its beds taken out (for a building that isn't a home). Pure. */
export function withoutBeds(f: Record<string, unknown>): Record<string, unknown> {
  const key = (f["key"] as { symbol: string; block: string }[] | undefined) ?? [];
  const beds = new Set(key.filter((k) => /_bed$/.test(k.block)).map((k) => k.symbol));
  if (beds.size === 0) return f;
  const layers = (f["layers"] as string[][] | undefined) ?? [];
  return { ...f, key: key.filter((k) => !beds.has(k.symbol)), layers: layers.map((rows) => rows.map((r) => [...r].map((ch) => (beds.has(ch) ? "." : ch)).join(""))) };
}

/** What its settlement needs, as seen from its memory. */
export type Needs = {
  /** Its chests and barrels together, how full (0..1). */
  full: number;
  /** How many fields it has. */
  fields: number;
  /** How many furnaces it uses (its ovens). */
  furnaces: number;
};

/** How much a kind is wanted now, from what it lacks. Pure. */
function wanted(kind: Kind, needs: Needs): number {
  switch (kind.id) {
    case "storehouse":
      return needs.full >= 0.6 ? 3 : 1;
    case "smelting_house":
      return needs.furnaces >= 2 ? 3 : 1;
    case "farm_building":
      return needs.fields >= 2 ? 2 : 0;
    case "farmhouse":
      return needs.fields >= 1 ? 1 : 0;
    case "workshop":
      return 1;
    default:
      return 1;
  }
}

/**
 * The kind of its next building (see the file's header): `built`, the kinds
 * it has built in order; `biomes`, the place's biomes in words. Its first is
 * a small home; its second a home or a building to work in; from its third
 * on, any. Never the one it built last, and never a second treasury. Of
 * those, the ones it hasn't built yet first, then what it lacks most, then
 * what suits the place. Pure.
 */
export function nextKinds(built: string[], biomes: string, needs: Needs): Kind[] {
  const stage = built.length;
  // (the first is always a small home, and only the first)
  if (stage === 0) return [KINDS.find((k) => k.id === FIRST_HOME)!];
  const allowed = KINDS.filter((k) => k.id !== FIRST_HOME && !k.special)
    .filter((k) => (stage === 1 ? k.group !== "treasury" : true))
    .filter((k) => k.id !== built.at(-1) && !(k.group === "treasury" && built.includes(k.id)));
  const pool = allowed.length > 0 ? allowed : KINDS.filter((k) => k.group === "home" && !k.special);
  const score = (k: Kind): number => (built.includes(k.id) ? 0 : 100) + 10 * wanted(k, needs) + (k.suits?.test(biomes.toLowerCase()) ? 5 : 0);
  return [...pool].sort((a, b) => score(b) - score(a) || KINDS.indexOf(a) - KINDS.indexOf(b));
}

/** The kind of its next building: the first of `nextKinds`. Pure. */
export const nextKind = (built: string[], biomes: string, needs: Needs): Kind => nextKinds(built, biomes, needs)[0]!;

// How many kinds the architect is given to choose from, for a building that isn't a small home
export const KINDS_OFFERED = 3;

/** Why a kind would suit now, in words for the architect who chooses between kinds. Pure. */
export function whyNow(kind: Kind, built: string[], biomes: string, needs: Needs): string {
  const why: string[] = [];
  if (!built.includes(kind.id)) why.push("it has none yet");
  if (kind.id === "storehouse" && needs.full >= 0.6) why.push(`its chests are ${Math.round(needs.full * 100)}% full`);
  if (kind.id === "smelting_house" && needs.furnaces >= 2) why.push(`it runs ${needs.furnaces} furnaces`);
  if ((kind.id === "farm_building" || kind.id === "farmhouse") && needs.fields >= 1) why.push(`it has ${needs.fields} field${needs.fields === 1 ? "" : "s"}`);
  if (kind.suits?.test(biomes.toLowerCase())) why.push("it suits the land here");
  return why.join(", ") || "it has one already";
}

/** The kind a house built before kinds were kept was, guessed from its description. Pure. */
export function kindOfOld(description: string): string {
  const d = description.toLowerCase();
  if (/castle|fortress|keep|citadel|battlement/.test(d)) return "castle";
  if (/granary|store|barn/.test(d)) return "storehouse";
  if (/smelt|forge|furnace/.test(d)) return "smelting_house";
  if (/tower/.test(d)) return "watchtower";
  return "farmhouse";
}
