// Path: src/building/whole.ts
// A whole building out of its two plans, as it's to stand in the world: the
// building itself, then what goes in it, each in the layers it goes up in.
// What couldn't be had is changed or left out.

import { bot } from "../core/body";
import { buildOrder, cellOf, DesignSchema, FurnishingSchema, propUp, readDesign, readFurnishing, type House } from "./design";
import { at, isEntityPiece, key, kindOf, waysToPlace, type Piece } from "./pieces";

// (a painting or an armor stand is an item and an entity, never a block)
export const knownToGame = (block: string): boolean => isEntityPiece(block) || bot.registry.blocksByName[block] !== undefined;

/** The house with what couldn't be had changed. Pure. */
export function withSwaps(house: House, swaps: Record<string, string>, skipped: string[] = []): House {
  const cells = new Map<string, Piece>();
  for (const [k, piece] of house.cells) {
    const swap = swaps[piece.block];
    if (skipped.includes(k) || swap === "") continue;
    cells.set(k, swap === undefined ? piece : { ...piece, block: swap, ...(kindOf(swap) === "pillar" ? {} : { axis: undefined }) });
  }
  return { ...house, cells };
}

// What's made of wool, which may be a long way off: it goes in last, all of
// it together, so it never holds up the rest
const OF_WOOL = new Set<string>(["painting", "carpet", "bed"]);

/**
 * `house`: all of it; `layers`: the first `walls` of them are the building's
 * own, the rest what goes in it. `stuck`: what nothing holds; `problems`:
 * what couldn't be read (it's built without).
 */
export type Whole = { house: House; decor: Set<string>; order: string[]; layers: string[][]; walls: number; stuck: string[]; problems: string[] };

/**
 * `was`: what may be taken out of these cells for what goes in them
 * (building/renew). `laying`: what goes in the floor's layer (a garden) is
 * laid in the ground there; not when it's only mended.
 */
export type Plans = { design: unknown; furnishing?: unknown; swaps?: Record<string, string>; skipped?: string[]; was?: Record<string, string>; laying?: boolean };

// Furniture made of ordinary blocks can wait. A post holding a light,
// a work surface and anything else a required piece stands on must go in.
function decorations(cells: Map<string, Piece>, furniture: Map<string, Piece>): Set<string> {
  const decor = new Set<string>();
  const required = new Set<string>();
  for (const [k, piece] of cells) {
    const kind = kindOf(piece.block)!;
    if (["leaves", "flower", "pot", "plant", "painting", "carpet"].includes(kind) ||
        (furniture.has(k) && piece.block !== "bookshelf" && ["stairs", "slab", "cube", "pillar", "stand", "trapdoor", "fence", "wall"].includes(kind))) decor.add(k);
    else required.add(k);
  }
  for (const k of required) {
    const piece = cells.get(k)!;
    if (piece.part || kindOf(piece.block) === "cube") continue;
    const ways = waysToPlace(piece);
    if (ways.length !== 1) continue;
    const support = key(at(cellOf(k), ways[0]!.against));
    if (decor.delete(support)) required.add(support);
  }
  return decor;
}

/** Reads a building's plans; null when there's no reading the building's own. */
export function wholeOf({ design, furnishing, swaps = {}, skipped = [], was = {}, laying = false }: Plans): Whole | null {
  const building = DesignSchema.safeParse(design);
  if (!building.success) return null;
  const { house: drawn, problems } = readDesign(building.data, knownToGame);
  const within = FurnishingSchema.safeParse(furnishing);
  const inside = within.success ? readFurnishing(within.data, drawn, knownToGame, (furnishing as { whole?: unknown } | undefined)?.whole === true) : { cells: new Map<string, Piece>(), problems: [] };
  const things = withSwaps({ ...drawn, cells: inside.cells }, swaps, skipped);
  // (what nothing holds of the building gets a column under it: never where something goes in it)
  const { house: shell, owed, order: first } = propUp(withSwaps(drawn, swaps, skipped), (k) => things.cells.has(k));
  const part = (wool: boolean): House => ({ ...things, cells: new Map([...things.cells].filter(([, piece]) => OF_WOOL.has(kindOf(piece.block) ?? "") === wool)) });
  const rest = part(false);
  const then = buildOrder(rest, shell);
  const last = buildOrder(part(true), { ...shell, cells: new Map([...shell.cells, ...rest.cells]) });
  const cells = new Map([...shell.cells, ...things.cells]);
  if (laying) for (const k of things.cells.keys()) if (cellOf(k).y === 0) cells.set(k, { ...cells.get(k)!, ground: true });
  for (const [k, block] of Object.entries(was)) if (cells.has(k)) cells.set(k, { ...cells.get(k)!, was: block });
  return {
    decor: decorations(cells, things.cells),
    house: { ...shell, cells, ...(owed.size > 0 ? { owed } : {}) },
    order: [...first.order, ...then.order, ...last.order],
    layers: [...first.layers, ...[...then.layers, last.order].filter((layer) => layer.length > 0)],
    walls: first.layers.length,
    stuck: [...first.stuck, ...then.stuck, ...last.stuck],
    problems: [...problems, ...inside.problems],
  };
}
