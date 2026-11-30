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
  (bot.world as unknown as { getColumn: (x: number, z: number) => Column | null | undefined }).getColumn(cx, cz) ?? null;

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
