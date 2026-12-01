// Path: src/core/shifted.ts
// Where bamboo and pointed dripstone really stand. The game moves each one
// off the middle of its block by its x and z (bamboo up to a quarter of a
// block each way, dripstone up to an eighth). mineflayer gives them all the
// shape of the one at 0, 0: the bot walked into ones that weren't there for
// it, and the server put it back each time. Its physics gets the real ones
// from blockAt.

import type { Bot } from "mineflayer";
import { onLogin } from "./body";

/** How far off the middle of its block what grows at x, z stands, `most` at most (the game's own sum). Pure. */
export function offMiddle(x: number, z: number, most: number): { x: number; z: number } {
  let n = BigInt(Math.imul(x, 3129871)) ^ BigInt.asIntN(64, BigInt(z) * 116129781n);
  n = BigInt.asIntN(64, n * n * 42317861n + n * 11n) >> 16n;
  const off = (bits: bigint): number => Math.max(-most, Math.min(most, (Number(bits & 15n) / 15 - 0.5) * 0.5));
  return { x: off(n), z: off(n >> 8n) };
}

// The most each is moved
const SHIFTED: Record<string, number> = { bamboo: 0.25, pointed_dripstone: 0.125 };

// Asked for many times over by each search (a few thousand of them round it)
const MOST_KEPT = 20_000;
const kept = new Map<string, { x: number; z: number }>();

/** How far the one at x, z is from where mineflayer has it. */
function shift(x: number, z: number, most: number): { x: number; z: number } {
  const key = `${x},${z},${most}`;
  let by = kept.get(key);
  if (!by) {
    const here = offMiddle(x, z, most);
    const drawn = offMiddle(0, 0, most);
    if (kept.size >= MOST_KEPT) kept.clear();
    kept.set(key, (by = { x: here.x - drawn.x, z: here.z - drawn.z }));
  }
  return by;
}

/** From now on `bot` sees each of them where it really stands (each block it's given is its own copy). */
export function seeRealPlaces(bot: Bot): void {
  if (typeof bot.blockAt !== "function") return;
  const moved = new Map<number, number>();
  for (const [name, most] of Object.entries(SHIFTED)) {
    const id = bot.registry?.blocksByName[name]?.id;
    if (id !== undefined) moved.set(id, most);
  }
  const blockAt = bot.blockAt.bind(bot);
  bot.blockAt = (...args: Parameters<Bot["blockAt"]>): ReturnType<Bot["blockAt"]> => {
    const block = blockAt(...args);
    const most = block ? moved.get(block.type) : undefined;
    if (block && most !== undefined && block.position) {
      const by = shift(block.position.x, block.position.z, most);
      block.shapes = block.shapes.map(([x0, y0, z0, x1, y1, z1]) => [x0 + by.x, y0, z0 + by.z, x1 + by.x, y1, z1 + by.z]);
    }
    return block;
  };
}

onLogin(seeRealPlaces);
