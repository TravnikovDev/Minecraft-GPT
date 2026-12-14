// Path: src/building/concept.ts
// What makes one building unlike the next of its kind: how its parts are put
// together, the shape of its roof and one feature of its own. A request that
// is the same in every world gets the same building back, so these are drawn
// here, by the world and by how many buildings it has, and told to the
// architect as part of what to build: one card a building, never a list to
// choose from. A kind says what shows its job (building/kinds); this says
// the rest of its shape. Nothing here names a material. Pure.

import type { Kind } from "./kinds";

/** What a drawing goes by: the world, and how many buildings it has put up before this one. */
export type Draw = { seed: string; turn: number };

/** A building's card: each "" where its kind fixes that itself. */
export type Concept = { massing: string; roof: string; feature: string };

// What a line needs of the building it's drawn for (levels, and walls so wide), the roofs it doesn't go
// with, and whether it says what the roof is itself
type Line = { text: string; floors?: number; side?: number; notWith?: RegExp; roofed?: true };
// A building under this high, roof included, has one level whatever its kind allows
const TWO_LEVELS_HIGH = 9;

const MASSINGS: Line[] = [
  { text: "one long hall, about twice as long as it's wide, its door in a long side, and a lower, narrower part across one end" },
  { text: "two wings of unlike height and width meeting in an L, the door in the angle between them, the angle itself a small paved or planted yard", side: 9 },
  { text: "a main hall with a shorter cross wing through it that stands out a cell or two on both sides, one gable of the cross wing to the front with the door in it", side: 10 },
  { text: "stacked and stepped back: each level smaller than the one under it, set back on one or two sides, what's left of the roof below a railed terrace", floors: 2 },
  { text: "top-heavy: its upper level bigger than its ground level, standing out a cell on two or three sides on upside-down stairs and posts", floors: 2 },
  { text: "raised: its main rooms a level up on stout pillars and a closed core, the ground level under them half open as a place to work and store, an outside stair up to them", floors: 2 },
  { text: "round at heart: its main part round or eight-sided (its corners set in a cell or two), with a low straight wing off one side", side: 10 },
  { text: "two unlike parts a few cells apart, joined at the upper level by a covered bridge with a way through under it", floors: 2, side: 13 },
  { text: "a low wall and a great roof: walls only 2 or 3 high, the roof taller than they are and coming down close to the ground along the long sides, its upper rooms under the roof, and an entrance bay with a small gable of its own breaking one slope", roofed: true },
  { text: "a tall, narrow front part and two lower parts stepping down behind it, each a little lower and of another width than the last, like a row of buildings grown together" },
  { text: "a way right through it: an open passage 2 or 3 wide through the middle of the ground level, rooms on each side with their doors in the passage, the level above bridging it", floors: 2, side: 13 },
  { text: "on a podium 2 high and wider than itself: its walls set back on it, leaving a railed walk along two sides, with broad steps up to the door", side: 10 },
];

const ROOFS: Line[] = [
  { text: "a steep gable roof, as high as its walls or higher" },
  { text: "a hipped roof: four slopes up to a short ridge, no gable ends" },
  { text: "a barn roof in two pitches: steep at the sides, flatter on top" },
  { text: "a single slope on each part, high at the front and low at the back, with a strip of small windows under the high edge" },
  { text: "crossed gables: two ridges crossing, a gable to each of its four sides", side: 10 },
  { text: "flat roofs at different heights, each with a low wall or a railing round it and one of them to stand on; only its tallest part has a small pitched cap" },
  { text: "a lopsided gable: a short slope to the front and a long one down to a low wall at the back" },
  { text: "a roof in two tiers: a skirt roof round the walls, over it a band of wall with small windows, and a second roof on top", floors: 2 },
  { text: "a curved roof: stairs at the eaves, then slabs rising in half steps to a flat top, like a barrel" },
  { text: "a pyramid roof on each part, up to a point with a post or a block on it" },
];

const FEATURES: Line[] = [
  { text: "an outside stair up one side to a door on the upper level, with a landing under a little roof of its own", floors: 2 },
  { text: "a gallery along one long side at the upper level: a railed walk on posts or brackets, under the eaves", floors: 2 },
  { text: "a bay that stands out a cell from the front on upside-down stairs, with the building's biggest window in it" },
  { text: "one great arched opening, 3 wide and 3 or 4 high, as its main way in or as an open porch" },
  { text: "a lantern on its roof: a small open-sided turret on the ridge or the top, with a light in it and a cap of its own" },
  { text: "a great chimney on the outside of a wall: wide at its foot, stepping in as it rises, well past the roof" },
  { text: "buttresses: a row of piers along one long wall, 2 or 3 cells apart, stepping in near the top", side: 8 },
  { text: "a covered walk along its front: a row of posts a cell or two before the wall, carrying a lean-to roof or the floor above", side: 8 },
  { text: "dormers: two or three small gabled windows standing out of one slope of its roof", side: 8, notWith: /flat|single slope|lookout/ },
  { text: "stepped gable ends: its end walls rise past the roof in steps, each step capped with a slab", side: 8, notWith: /hipped|flat|pyramid|curved|tiers|lookout|tower/ },
  { text: "a pergola: fence posts carrying beams with leaves on them, over a seat, on a terrace or beside the door" },
  { text: "a hoist: a beam sticking out under its highest gable or eave, over a loading door on the upper level, with a fence post hanging from its end", floors: 2 },
  { text: "a deep porch across its whole front, 2 deep, under the main roof on posts, with a bench on it", side: 8 },
  { text: "a corner cut open: one corner of the ground level is an open, roofed corner porch on a single stout post, with the door inside it" },
  { text: "a small lookout box at an upper corner: 3 by 3, standing out on upside-down stairs, latticed or glazed on its outer sides", floors: 2 },
  { text: "a framed doorway: its door set back a cell in a deep frame of the structure's material, with a little gable or a lintel that stands out over it" },
  { text: "a band of pattern: one course of its walls laid in two materials turn by turn (the fill and the accent), right round it under the eaves" },
];

// FNV-1a over the seed's characters, then mulberry32: the same seed gives the same order everywhere
function rng(seed: string): () => number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `items` in an order of the seed's own (the same for the same seed). Pure. */
export function shuffled<T>(items: readonly T[], seed: string): T[] {
  const out = [...items];
  const next = rng(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/**
 * One of `items` for a turn: a world goes through them in its own order, one
 * a building, so two buildings in a row never share one and two worlds
 * rarely start alike. Null of none. Pure.
 */
export function drawn<T>(items: readonly T[], draw: Draw, what: string): T | null {
  if (items.length === 0) return null;
  return shuffled(items, `${draw.seed}:${what}`)[((draw.turn % items.length) + items.length) % items.length]!;
}

/**
 * The card of a building of this kind whose walls are up to `inner` wide:
 * how it's put together, its roof and its one feature. A kind with its own
 * ways (a tower, a castle) is drawn from those. Pure.
 */
export function conceptFor(kind: Kind, inner: number, draw: Draw): Concept {
  const side = Math.min(kind.side[1], inner);
  const levels = kind.height[1] < TWO_LEVELS_HIGH ? 1 : kind.floors[1];
  const fits = (l: Line): boolean => (l.floors ?? 1) <= levels && (l.side ?? 0) <= side;
  const own = (lines: string[] | undefined, all: Line[]): Line[] => (lines ? lines.map((text) => ({ text })) : all.filter(fits));
  // (a small building drawn whole has no room for parts: its shape is its kind's)
  const parts = kind.massings || side > 9 ? drawn(own(kind.massings, MASSINGS), draw, "massing") : null;
  const massing = parts?.text ?? "";
  const roof = kind.roofs?.length === 0 || parts?.roofed ? "" : (drawn(own(kind.roofs, ROOFS), draw, "roof")?.text ?? "");
  const feature = drawn(FEATURES.filter((l) => fits(l) && !l.notWith?.test(`${massing} ${roof}`)), draw, "feature")?.text ?? "";
  return { massing, roof, feature };
}

/** A card in words for the architect ("" with nothing on it). Pure. */
export function conceptText(c: Concept): string {
  const lines = [c.massing && `how it's put together: ${c.massing}`, c.roof && `its roof: ${c.roof}`, c.feature && `its one feature of its own: ${c.feature}`].filter(Boolean);
  return lines.length > 0 ? `This one's shape, drawn for this building alone: ${lines.join("; ")}.` : "";
}
