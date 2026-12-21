// Path: src/core/pits.ts
// Deep pits open to the sky (ravines, sinkholes): in daylight they aren't
// dark caves, but a walk over the land that goes down into one finds walls
// too high to climb, drops and dripstone at the bottom. Walks that keep
// outside keep out of them too (core/overGround keepOutside).

import { bot } from "./body";
import { columnAt, type Column } from "./chunks";

type P = { x: number; y: number; z: number };

// A pit: the ground round it at least this much higher...
export const PIT_DEEP = 10;
// ... this far off, on at least PIT_WALLS of PIT_SIDES sides
const PIT_ROUND = 12;
const PIT_SIDES = 16;
const PIT_WALLS = 10;
// The tops of the land are kept this long
const TOPS_MS = 30_000;

let ground: Uint8Array | null = null;
/** Which block states are ground (full blocks but trees). */
function groundStates(): Uint8Array {
  if (ground) return ground;
  const blocks = Object.values(bot.registry.blocksByName) as Array<{ name: string; boundingBox?: string; minStateId?: number; maxStateId?: number }>;
  const out = new Uint8Array(Math.max(...blocks.map((b) => b.maxStateId ?? 0)) + 1);
  for (const b of blocks) {
    if (b.boundingBox !== "block" || /leaves|_log$|_wood$|_stem$|_hyphae$/.test(b.name)) continue;
    for (let s = b.minStateId ?? 0; s <= (b.maxStateId ?? -1); s++) out[s] = 1;
  }
  return (ground = out);
}

let surface: Uint8Array | null = null;
/** Which block states a walk stands on or in at the top of the land: ground, and water or lava over it. */
function surfaceStates(): Uint8Array {
  if (surface) return surface;
  const out = groundStates().slice();
  for (const name of ["water", "lava"]) {
    const b = bot.registry.blocksByName[name] as { minStateId?: number; maxStateId?: number } | undefined;
    for (let s = b?.minStateId ?? 0; b && s <= (b.maxStateId ?? -1); s++) out[s] = 1;
  }
  return (surface = out);
}

/** The top of the land at a column, water on it included (trees and plants not); null where it isn't loaded. Not kept. */
export function surfaceTop(x: number, z: number): number | null {
  const column: Column | null = columnAt(x >> 4, z >> 4);
  if (!column) return null;
  const states = surfaceStates();
  const minY = Number((bot.game as { minY?: number }).minY ?? 0);
  const maxY = minY + Number((bot.game as { height?: number }).height ?? 256) - 1;
  for (let y = maxY; y >= minY; y--) if (states[column.getBlockStateId({ x: x & 15, y, z: z & 15 })]) return y;
  return null;
}

const tops = new Map<string, number | null>();
let topsFrom = 0;

/** The top of the ground at a column (trees not counted); null where the land isn't loaded. */
export function groundTop(x: number, z: number): number | null {
  if (Date.now() - topsFrom > TOPS_MS) {
    tops.clear();
    topsFrom = Date.now();
  }
  const key = `${x},${z}`;
  if (tops.has(key)) return tops.get(key)!;
  const column: Column | null = columnAt(x >> 4, z >> 4);
  let top: number | null = null;
  if (column) {
    const states = groundStates();
    const minY = Number((bot.game as { minY?: number }).minY ?? 0);
    const maxY = minY + Number((bot.game as { height?: number }).height ?? 256) - 1;
    for (let y = maxY; y >= minY; y--)
      if (states[column.getBlockStateId({ x: x & 15, y, z: z & 15 })]) {
        top = y;
        break;
      }
  }
  tops.set(key, top);
  return top;
}

/**
 * True for a cell in a deep pit: the ground PIT_ROUND off is PIT_DEEP or
 * more higher than it on most sides. `top`: the ground's top at a column.
 * Pure over `top`.
 */
export function inAPit(p: P, top: (x: number, z: number) => number | null = groundTop, radius = PIT_ROUND): boolean {
  let high = 0;
  for (let k = 0; k < PIT_SIDES; k++) {
    const a = (2 * Math.PI * k) / PIT_SIDES;
    const t = top(Math.floor(p.x + radius * Math.cos(a)), Math.floor(p.z + radius * Math.sin(a)));
    if (t !== null && t >= Math.floor(p.y) + PIT_DEEP) high++;
    // (can't make it any more)
    if (high + PIT_SIDES - 1 - k < PIT_WALLS) return false;
  }
  return high >= PIT_WALLS;
}

/**
 * True for ore (or any block) down in an open hole, a ravine or a sinkhole:
 * the open space beside it is in a pit. Never gone for: one slip in there
 * and it falls, and loses all it has. Ore up a cliff or a wall above the
 * land isn't in one (the ground round it isn't higher on most sides), and
 * it may climb for that. Pure over `open` and `top`.
 */
export function downInAHole(p: P, open: (q: P) => boolean, top: (x: number, z: number) => number | null = groundTop): boolean {
  const beside: P[] = [
    { x: p.x + 1, y: p.y, z: p.z },
    { x: p.x - 1, y: p.y, z: p.z },
    { x: p.x, y: p.y, z: p.z + 1 },
    { x: p.x, y: p.y, z: p.z - 1 },
    { x: p.x, y: p.y + 1, z: p.z },
  ];
  return beside.some((q) => open(q) && inAPit(q, top));
}
