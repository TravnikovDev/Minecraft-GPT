// Path: src/building/whole.ts
// A whole building out of its two plans, as it's to stand in the world: the
// building itself, then what goes in it, each in the layers it goes up in.
// What couldn't be had is changed or left out.

import { bot } from "../core/body";
import { buildOrder, cellOf, DesignSchema, FurnishingSchema, readDesign, readFurnishing, type House } from "./design";
import { isEntityPiece, kindOf, type Piece } from "./pieces";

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

/**
 * `house`: all of it; `layers`: the first `walls` of them are the building's
 * own, the rest what goes in it. `stuck`: what nothing holds; `problems`:
 * what couldn't be read (it's built without).
 */
export type Whole = { house: House; order: string[]; layers: string[][]; walls: number; stuck: string[]; problems: string[] };

/**
 * `was`: what may be taken out of these cells for what goes in them
 * (building/renew). `laying`: what goes in the floor's layer (a garden) is
 * laid in the ground there; not when it's only mended.
 */
export type Plans = { design: unknown; furnishing?: unknown; swaps?: Record<string, string>; skipped?: string[]; was?: Record<string, string>; laying?: boolean };

/** Reads a building's plans; null when there's no reading the building's own. */
export function wholeOf({ design, furnishing, swaps = {}, skipped = [], was = {}, laying = false }: Plans): Whole | null {
  const building = DesignSchema.safeParse(design);
  if (!building.success) return null;
  const { house: drawn, problems } = readDesign(building.data, knownToGame);
  const within = FurnishingSchema.safeParse(furnishing);
  const inside = within.success ? readFurnishing(within.data, drawn, knownToGame) : { cells: new Map<string, Piece>(), problems: [] };
  const shell = withSwaps(drawn, swaps, skipped);
  const things = withSwaps({ ...drawn, cells: inside.cells }, swaps, skipped);
  const first = buildOrder(shell);
  const then = buildOrder(things, shell);
  const cells = new Map([...shell.cells, ...things.cells]);
  if (laying) for (const k of things.cells.keys()) if (cellOf(k).y === 0) cells.set(k, { ...cells.get(k)!, ground: true });
  for (const [k, block] of Object.entries(was)) if (cells.has(k)) cells.set(k, { ...cells.get(k)!, was: block });
  return {
    house: { ...shell, cells },
    order: [...first.order, ...then.order],
    layers: [...first.layers, ...then.layers.filter((layer) => layer.length > 0)],
    walls: first.layers.length,
    stuck: [...first.stuck, ...then.stuck],
    problems: [...problems, ...inside.problems],
  };
}
