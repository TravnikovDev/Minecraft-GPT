// Path: src/core/lowBlocks.ts
// Where a walk's search starts on a block that isn't full (soul sand, mud, a
// slab). The pathfinder starts from the cell over it only while the game says
// it stands; on soul sand it can hang a hair over it, "in the air" for as long
// as it waits, so the search began inside the block and found no way anywhere.

import { createRequire } from "node:module";
import type { Bot } from "mineflayer";

const Move = createRequire(import.meta.url)("mineflayer-pathfinder/lib/move.js") as new (x: number, y: number, z: number, blocks: number, cost: number) => unknown;

type Under = { name: string; boundingBox: string } | null;

/**
 * True when at height `y` its feet are in the upper half of a block's cell,
 * on top of a block that isn't full, though the game says it's in the air:
 * its search starts from the cell over that block. Pure.
 */
export function onALowBlock(y: number, block: Under, onGround: boolean): boolean {
  return !onGround && y - Math.floor(y) >= 0.5 && block !== null && block.boundingBox === "block" && !/ladder|vine|scaffolding/.test(block.name);
}

type Search = (movements: { countScaffoldingItems: () => number }, from: { x: number; y: number; z: number; floored: () => { x: number; y: number; z: number } }, goal: unknown, options?: Record<string, unknown>) => unknown;

/** Has every search of this connection's pathfinder start so. Call it once the pathfinder is loaded (core/setup). */
export function searchFromLowBlocks(bot: Bot): void {
  const pathfinder = (bot as unknown as { pathfinder?: { getPathFromTo?: Search } }).pathfinder;
  const search = pathfinder?.getPathFromTo;
  if (!pathfinder || !search) throw new Error("the pathfinder isn't loaded yet");
  pathfinder.getPathFromTo = (movements, from, goal, options = {}) => {
    const cell = from.floored();
    const under = bot.blockAt?.(cell as never) as Under;
    const start = !options["startMove"] && bot.entity && onALowBlock(from.y, under, bot.entity.onGround) ? { startMove: new Move(cell.x, cell.y + 1, cell.z, movements.countScaffoldingItems(), 0) } : {};
    return search.call(pathfinder, movements, from, goal, { ...options, ...start });
  };
}
