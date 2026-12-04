// Path: src/building/kinds.ts
// What it builds: one building at a time, each of a kind with a job, so its
// settlement grows into homes, buildings to work in and a castle that keeps
// its most valuable things. The bot picks the kind (what it lacks most,
// never the same twice in a row, what suits the place); the architect only
// draws how it looks. Each kind says how big it is, how many floors it has,
// what rooms it needs and what it's for. Pure.

/** A range: the least and the most. */
export type Range = [min: number, max: number];

/** A kind of building. */
export type Kind = {
  id: string;
  /** In words, for the architect and for what it says. */
  name: string;
  group: "home" | "work" | "treasury";
  /** Blocks a side, its garden included. */
  side: Range;
  floors: Range;
  /** Layers high, roof included. */
  height: Range;
  /** Its rooms, each with its use. */
  rooms: string[];
  /** What it's for, in a sentence for the architect. */
  job: string;
  /** What such a building looks like, as people built them: told to the architect first, before the biome's materials. */
  look: string;
  /** The biomes it suits best (by their names). */
  suits?: RegExp;
  /** Where it goes: by its fields, by its shelter (its mine and workshop), or by its home. */
  near: "fields" | "shelter" | "home";
};

export const KINDS: Kind[] = [
  // --- Homes ---
  {
    id: "cottage", name: "cottage", group: "home", side: [7, 9], floors: [1, 2], height: [6, 9], near: "home",
    rooms: ["main room with a hearth and a kitchen corner", "bedroom", "an attic under the roof"],
    job: "A small home: one floor and an attic.",
    look: "A small cottage: a low stone footing, a timber frame with plank walls between its posts, a steep gable roof of stairs that comes down low over the walls, a chimney, small windows with shutters, and a little porch over its door.",
  },
  {
    id: "farmhouse", name: "farmhouse", group: "home", side: [9, 11], floors: [2, 2], height: [9, 12], near: "fields", suits: /plains|meadow|sunflower|forest/,
    rooms: ["kitchen", "main room", "pantry", "bedrooms upstairs"],
    job: "A home by its fields, of two floors.",
    look: "A two-storey farmhouse: a stone ground floor, a timber upper floor that juts out a little over it, a big gable roof with a dormer or two, a chimney, and a porch facing its fields.",
  },
  {
    id: "stilt_house", name: "stilt house", group: "home", side: [7, 11], floors: [1, 2], height: [8, 12], near: "home", suits: /jungle|swamp|mangrove|river|beach/,
    rooms: ["main room", "kitchen", "bedroom", "a porch round it"],
    job: "A home standing on legs three or four blocks above the ground, with steps up to it.",
    look: "A wooden house on stilts: log legs three or four blocks high, a plank deck with a railing all round, steps up to it, plank walls with wide open windows, and a steep roof with deep eaves against the rain.",
  },
  {
    id: "adobe_house", name: "adobe house", group: "home", side: [9, 11], floors: [1, 2], height: [5, 9], near: "home", suits: /desert|savanna|badlands/,
    rooms: ["main room or a small courtyard", "kitchen", "bedroom", "storeroom"],
    job: "A home with thick walls and a flat roof to stand on.",
    look: "An adobe house: thick earthen walls (terracotta, sandstone or mud bricks), a flat roof with a low wall round it to stand on, wooden beams sticking out under the roof's edge, small deep windows, and a shaded porch or courtyard.",
  },
  // --- Work buildings ---
  {
    id: "smelting_house", name: "smelting house", group: "work", side: [8, 11], floors: [1, 2], height: [6, 10], near: "shelter",
    rooms: ["furnace room with a row of 4 to 6 furnaces", "store for fuel and ore", "a room above"],
    job: "Where it smelts: a row of furnaces with chests for fuel, ore and what comes out.",
    look: "A smelting house: a stone-built hall with a wide chimney over its furnaces, a big open doorway to carry ore in, a lean-to fuel shed on one side, few windows, and a heavy roof of stone stairs.",
  },
  {
    id: "smithy", name: "smithy", group: "work", side: [7, 10], floors: [1, 1], height: [6, 9], near: "shelter",
    rooms: ["the forge: a blast furnace, an anvil, a smithing table and a grindstone", "a store for ingots and gear at the back"],
    job: "Where it mends and upgrades its tools, weapons and armour: anvil, smithing table, grindstone, blast furnace.",
    look: "A smithy: an open-fronted forge under a heavy roof on stone pillars, a big stone chimney over its blast furnace, an anvil and a water trough (a cauldron) by the forge, and a walled store at the back.",
  },
  {
    id: "workshop", name: "workshop", group: "work", side: [8, 11], floors: [1, 2], height: [6, 10], near: "shelter",
    rooms: ["workshop with crafting tables, a stonecutter, a loom and a cartography table", "a store for wood, stone and wool", "a room above"],
    job: "Where it crafts: crafting tables, a stonecutter, a loom, a cartography table.",
    look: "A workshop: a stone ground floor with wide doors, timber above, a gable roof, a workbench under an awning outside, and stacks of wood and stone by its walls.",
  },
  {
    id: "farm_building", name: "field shed", group: "work", side: [6, 9], floors: [1, 2], height: [5, 7], near: "fields", suits: /plains|meadow|sunflower|savanna|desert|forest/,
    rooms: ["a closed crop and seed store", "an open-sided work bay under the roof, with composters and hay"],
    job: "By its fields: where its harvest and seeds are kept, and where it works in the shade.",
    look: "A small field shed, as farmers build them: one roof on posts of logs over a closed store at one end and an open work bay at the other, a low pitched roof with wide eaves for shade, walls of whatever the land gives (planks, or sandstone and terracotta in dry country).",
  },
  {
    id: "fishing_house", name: "fishing house", group: "work", side: [7, 10], floors: [1, 2], height: [6, 9], near: "home", suits: /river|ocean|beach|swamp|mangrove/,
    rooms: ["a tackle room with barrels for rods and the catch", "a smoker kitchen for the fish", "a bunk room", "a porch or jetty on posts"],
    job: "Where it keeps its fishing rods, boats and catch, and smokes the fish.",
    look: "A fishing house: a timber hut on a stone footing with a porch or jetty on log posts, barrels and crates stacked by its door, a smoker's chimney, a low roof with wide eaves, and lanterns on posts.",
  },
  {
    id: "potion_house", name: "potion house", group: "work", side: [7, 10], floors: [1, 2], height: [7, 11], near: "home",
    rooms: ["brewing room with brewing stands and a cauldron of water", "ingredient store with shelves of barrels and chests", "a little garden of flowers and nether wart (on soul sand) by its door", "a back room"],
    job: "Where it brews potions: brewing stands, a cauldron, its ingredients, and a little garden for what goes into them.",
    look: "A potion house: a narrow, tall-roofed little house of dark wood and mossy stone, a steep pointed roof with a crooked chimney, small windows of coloured glass, leaves and vines hanging under its eaves, and a herb garden by its door.",
  },
  {
    id: "storehouse", name: "storehouse", group: "work", side: [9, 13], floors: [1, 2], height: [8, 12], near: "home",
    rooms: ["big storeroom with rows of double chests and barrels", "a second storeroom upstairs", "small office"],
    job: "Where its everyday goods are kept: wood, stone, food.",
    look: "A storehouse: a long sturdy hall, stone below and timber above, a big gable roof, wide double doors in its gable end, small high windows, and a loading door high in the gable.",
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
    look: "A library: a tall stone hall with buttresses, tall narrow arched windows, a steep roof of dark stone stairs, and a round or eight-sided tower over its enchanting room; inside, a gallery of bookshelves round its two-storey hall. The most detailed building after the castle.",
  },
  {
    id: "watchtower", name: "watchtower", group: "work", side: [5, 7], floors: [3, 5], height: [12, 18], near: "home", suits: /hill|mountain|peak|slope|plateau|windswept/,
    rooms: ["guard room", "bunk room", "storeroom", "a lookout on top"],
    job: "A tall tower to look out over its settlement, lit all round.",
    look: "A watchtower: a narrow tall tower of stone, a little wider at its foot, a ladder or a stair winding up inside, narrow windows, and a roofed lookout on top with a railing and lanterns all round.",
  },
  // --- Its treasury ---
  {
    id: "castle", name: "castle", group: "treasury", side: [15, 16], floors: [2, 3], height: [14, 18], near: "home", suits: /meadow|plains|hill|mountain|forest/,
    rooms: ["great hall", "kitchen", "armoury with armour stands", "treasury storerooms", "a guard room", "a courtyard"],
    job: "Its treasury: where its most valuable things are kept (diamonds, gold, enchanted gear, ender pearls, blaze rods).",
    look: "A castle keep: thick stone walls with battlements, towers at its corners, a gatehouse with a heavy door, and a courtyard inside: the biggest and strongest building it has, the only one with battlements.",
  },
];

export const kindById = (id: string | undefined): Kind | undefined => KINDS.find((k) => k.id === id);

/** True for a kind of building people sleep in: only homes have beds. */
export const hasBeds = (id: string | undefined): boolean => kindById(id)?.group === "home";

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
export function nextKind(built: string[], biomes: string, needs: Needs): Kind {
  const stage = built.length;
  const allowed = KINDS.filter((k) => {
    if (stage === 0) return k.group === "home" && k.side[1] <= 11;
    if (stage === 1) return k.group !== "treasury";
    return true;
  }).filter((k) => k.id !== built.at(-1) && !(k.group === "treasury" && built.includes(k.id)));
  const pool = allowed.length > 0 ? allowed : KINDS.filter((k) => k.group === "home");
  const score = (k: Kind): number => (built.includes(k.id) ? 0 : 100) + 10 * wanted(k, needs) + (k.suits?.test(biomes.toLowerCase()) ? 5 : 0);
  return [...pool].sort((a, b) => score(b) - score(a) || KINDS.indexOf(a) - KINDS.indexOf(b))[0]!;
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
