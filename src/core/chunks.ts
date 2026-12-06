// Path: src/core/chunks.ts
// Looking over a lot of land: bot.findBlocks reads it all in one go, and
// over a wide area that takes so long that nothing else gets a turn and the
// server drops the connection. Here it's read a chunk at a time, with a turn
// for everything else in between; parts of a chunk whose own list of blocks
// has none of those looked for are skipped.

import { Vec3 } from "vec3";
import { bot } from "./body";

type Cell = { x: number; y: number; z: number };
type Section = { palette?: number[] } | null;
export type Column = { sections?: Section[]; getBlockStateId: (p: Cell) => number };

/** A turn for everything else. */
export const breathe = (): Promise<void> => new Promise((go) => setImmediate(go));

/** A chunk, if it's loaded. */
export const columnAt = (cx: number, cz: number): Column | null =>
  (bot.world as unknown as { getColumn?: (x: number, z: number) => Column | null | undefined } | undefined)?.getColumn?.(cx, cz) ?? null;

// Its chests and what else it needs at once are this near (chunks each way)
const ROUND_IT = 2;
const LAND_MS = 15_000;

/** True when the land within `chunks` chunks of it is loaded. */
export function landLoaded(chunks = ROUND_IT): boolean {
  const p = bot.entity?.position;
  if (!p || typeof (bot.world as { getColumn?: unknown } | undefined)?.getColumn !== "function") return true;
  for (let dx = -chunks; dx <= chunks; dx++) for (let dz = -chunks; dz <= chunks; dz++) if (!columnAt((Math.floor(p.x) >> 4) + dx, (Math.floor(p.z) >> 4) + dz)) return false;
  return true;
}

/**
 * Waits till the server has sent the land round it: back from a death far
 * off, none of it is there yet, so there's no way anywhere, not even to the
 * chest beside it. False when it's still not there after a while.
 */
export async function waitForLand(chunks = ROUND_IT, stopped: () => boolean = () => false): Promise<boolean> {
  for (const till = Date.now() + LAND_MS; !landLoaded(chunks); await new Promise((r) => setTimeout(r, 100))) if (Date.now() > till || stopped()) return false;
  return true;
}

/** Every state of these blocks (by name). */
export function statesOf(names: string[]): Set<number> {
  const states = new Set<number>();
  for (const name of names) {
    const block = bot.registry.blocksByName[name];
    for (let s = block?.minStateId ?? 0; block && s <= (block.maxStateId ?? -1); s++) states.add(s);
  }
  return states;
}

/** The blocks of these states in a chunk, from `from` up to `to`. */
export function statesIn(column: Column, cx: number, cz: number, states: Set<number>, from = -Infinity, to = Infinity): { at: Vec3; state: number }[] {
  const found: { at: Vec3; state: number }[] = [];
  const minY = Number((bot.game as { minY?: number }).minY ?? 0);
  (column.sections ?? []).forEach((section, i) => {
    const bottom = minY + i * 16;
    if (!section || bottom > to || bottom + 15 < from) return;
    // (no list of its own: any block may be in it)
    if (section.palette && !section.palette.some((s) => states.has(s))) return;
    for (let y = Math.max(bottom, from); y <= Math.min(bottom + 15, to); y++) {
      for (let x = 0; x < 16; x++) {
        for (let z = 0; z < 16; z++) {
          const state = column.getBlockStateId({ x, y, z });
          if (states.has(state)) found.push({ at: new Vec3(cx * 16 + x, y, cz * 16 + z), state });
        }
      }
    }
  });
  return found;
}

/** The blocks of these states within `range` of `center`, nearest first, in one go: only for ones that are rare there. */
export function rareNear(center: Cell, range: number, states: Set<number>): Vec3[] {
  const from = new Vec3(center.x, center.y, center.z);
  const found: Vec3[] = [];
  for (let cx = Math.floor(center.x - range) >> 4; cx <= Math.floor(center.x + range) >> 4; cx++) {
    for (let cz = Math.floor(center.z - range) >> 4; cz <= Math.floor(center.z + range) >> 4; cz++) {
      const column = columnAt(cx, cz);
      if (column) for (const { at } of statesIn(column, cx, cz, states, Math.floor(center.y - range), Math.ceil(center.y + range))) if (at.distanceTo(from) <= range) found.push(at);
    }
  }
  return found.sort((a, b) => a.distanceTo(from) - b.distanceTo(from));
}

/** The blocks of these states in the loaded chunks within `chunks` of `around`; null once `goOn` says stop. */
export async function findStates(around: Cell, chunks: number, states: Set<number>, goOn: () => boolean, from = -Infinity, to = Infinity): Promise<{ at: Vec3; state: number }[] | null> {
  const found: { at: Vec3; state: number }[] = [];
  const [mx, mz] = [Math.floor(around.x) >> 4, Math.floor(around.z) >> 4];
  for (let cx = mx - chunks; cx <= mx + chunks; cx++) {
    for (let cz = mz - chunks; cz <= mz + chunks; cz++) {
      if (!goOn() || !bot.entity) return null;
      const column = columnAt(cx, cz);
      if (!column) continue;
      found.push(...statesIn(column, cx, cz, states, from, to));
      await breathe();
    }
  }
  return found;
}
