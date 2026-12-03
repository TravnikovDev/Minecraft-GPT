// Path: src/core/keptOpen.ts
// The ways through its mine that nothing is ever put in: its stairs, the
// rooms and sleeves it dug, and the space over its floors' chests (a chest
// won't open under a block). Every block it places is checked against them
// (core/primitives), whatever it's for, so a wrong idea of what's a cave or a
// way in from outside can't wall up its own mine. Its walks' scaffolding
// keeps out too (core/movements).
//
// What isn't a full block (torches, signs) may go in, and so may a block
// that stops water or lava. Things planned there (a floor's table and
// furnace, the cap over stairs it gave up) say so with `plannedInMine`.

type Pos = { x: number; y: number; z: number };

const key = (p: Pos): string => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
let kept = new Set<string>();
// (the ways down it went on from: set once, as they rarely change)
let keptPast = new Set<string>();
let planned = 0;

/** The cells kept open from now on (replaces the ones before); `past`: those of the ways down it went on from. */
export function setKeptOpen(cells: Pos[], past = false): void {
  if (past) keptPast = new Set(cells.map(key));
  else kept = new Set(cells.map(key));
}

/** True for a cell of its mine that's kept open. */
export const isKeptOpen = (p: Pos): boolean => kept.has(key(p)) || keptPast.has(key(p));

/** Runs `fn`, which places something planned inside its mine. */
export async function plannedInMine<T>(fn: () => Promise<T>): Promise<T> {
  planned++;
  try {
    return await fn();
  } finally {
    planned--;
  }
}

const AROUND = [[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const;

/**
 * Why a full block can't go at `p`, or null when it can. `nameAt`: the block
 * there now (water or lava in it, or beside it: the block stops that).
 */
export function blocksMyMine(p: Pos, nameAt: (p: Pos) => string | undefined): string | null {
  if (planned > 0 || !isKeptOpen(p)) return null;
  if (AROUND.some(([x, y, z]) => /^(water|lava|bubble_column)$/.test(nameAt({ x: p.x + x, y: p.y + y, z: p.z + z }) ?? ""))) return null;
  return `(${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)}) is a way through my mine; nothing goes there`;
}
