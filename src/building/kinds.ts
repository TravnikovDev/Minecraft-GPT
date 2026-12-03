// Path: src/building/kinds.ts
// What it builds: one building at a time, each of a kind with a job, so its
// settlement grows into homes, buildings to work in and a castle that keeps
// its most valuable things. The bot picks the kind (what it lacks most,
// never the same twice in a row, what suits the place); the architect only
// draws how it looks. Each kind says how big it is, how many floors it has,
// what rooms it needs and what it's for. Pure.

/** A kind of building. */
export type Kind = {
  id: string;
  /** In words, for the architect and for what it says. */
  name: string;
  group: "home" | "work" | "treasury";
  /** The smallest and the biggest side, its garden included. */
  side: [number, number];
  floors: [number, number];
  /** Layers high at most, roof included. */
  height: number;
  /** Its rooms, each with its use. */
  rooms: string[];
  /** What it's for, in a sentence for the architect. */
  job: string;
  /** The biomes it suits best (by their names). */
  suits?: RegExp;
  /** Where it goes: by its fields, by its shelter (its mine and workshop), or by its home. */
  near: "fields" | "shelter" | "home";
};

export const KINDS: Kind[] = [
  { id: "cottage", name: "cottage", group: "home", side: [7, 9], floors: [1, 1], height: 9, near: "home", rooms: ["main room with a hearth and a kitchen corner", "bedroom"], job: "A small home of one floor and an attic." },
  { id: "farmhouse", name: "farmhouse", group: "home", side: [9, 11], floors: [2, 2], height: 12, near: "fields", suits: /plains|meadow|sunflower|forest/, rooms: ["kitchen", "main room", "pantry", "bedrooms upstairs"], job: "A home by its fields, of two floors." },
  { id: "stilt_house", name: "stilt house", group: "home", side: [7, 11], floors: [1, 2], height: 12, near: "home", suits: /jungle|swamp|mangrove|river|beach/, rooms: ["main room", "kitchen", "bedroom", "a porch round it"], job: "A home standing on legs three or four blocks above the ground, with steps up to it." },
  { id: "adobe_house", name: "adobe house", group: "home", side: [9, 11], floors: [1, 2], height: 10, near: "home", suits: /desert|savanna|badlands/, rooms: ["main room or a small courtyard", "kitchen", "bedroom", "storeroom"], job: "A home with thick walls and a flat roof to stand on." },
  { id: "smelting_house", name: "smelting house", group: "work", side: [9, 11], floors: [1, 2], height: 10, near: "shelter", rooms: ["furnace room with a row of 4 to 6 furnaces", "store for fuel and ore", "a room above"], job: "Where it smelts: a row of furnaces with chests for fuel, ore and what comes out." },
  { id: "workshop", name: "workshop", group: "work", side: [9, 11], floors: [1, 2], height: 10, near: "shelter", rooms: ["workshop with crafting tables and a smithing table", "tool storeroom", "a room above"], job: "Where it crafts and mends its tools and gear." },
  { id: "farm_building", name: "farm building", group: "work", side: [9, 13], floors: [1, 2], height: 11, near: "fields", suits: /plains|meadow|sunflower|savanna|forest/, rooms: ["crop and seed storeroom", "composter corner", "a hay loft"], job: "By its fields: where its harvest and seeds are kept." },
  { id: "storehouse", name: "storehouse", group: "work", side: [9, 13], floors: [2, 2], height: 12, near: "home", rooms: ["big storeroom with rows of double chests and barrels", "a second storeroom upstairs", "small office"], job: "Where its everyday goods are kept: wood, stone, food." },
  { id: "watchtower", name: "watchtower", group: "work", side: [5, 7], floors: [4, 5], height: 18, near: "home", suits: /hill|mountain|peak|slope|plateau|windswept/, rooms: ["guard room", "bunk room", "storeroom", "a lookout on top"], job: "A tall tower to look out over its settlement, lit all round." },
  { id: "castle", name: "castle", group: "treasury", side: [15, 16], floors: [2, 3], height: 18, near: "home", suits: /meadow|plains|hill|mountain|forest/, rooms: ["great hall", "kitchen", "armoury with armour stands", "treasury storerooms", "bedrooms", "a courtyard"], job: "Its treasury: where its most valuable things are kept (diamonds, gold, enchanted gear, ender pearls, blaze rods)." },
];

export const kindById = (id: string | undefined): Kind | undefined => KINDS.find((k) => k.id === id);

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
