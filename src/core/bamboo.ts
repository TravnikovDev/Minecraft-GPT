// Path: src/core/bamboo.ts
// Where each stalk of bamboo really stands. The game moves every one off the
// middle of its block, up to a quarter of a block each way, by its x and z.
// mineflayer gives them all one shape (right only for one of those places):
// the bot walked into stalks that weren't there for it, and the server put it
// back each time. Its physics gets the real ones from blockAt.

import type { Bot } from "mineflayer";
import { onLogin } from "./body";

/** How far off the middle of its block what grows at x, z stands (the game's own sum). Pure. */
export function offMiddle(x: number, z: number): { x: number; z: number } {
  let n = BigInt(Math.imul(x, 3129871)) ^ BigInt.asIntN(64, BigInt(z) * 116129781n);
  n = BigInt.asIntN(64, n * n * 42317861n + n * 11n) >> 16n;
  const off = (bits: bigint): number => (Number(bits & 15n) / 15 - 0.5) * 0.5;
  return { x: off(n), z: off(n >> 8n) };
}

const FROM = 6.5 / 16; // a stalk is 3 of a block's 16 wide
const TO = 9.5 / 16;
/** A stalk's box in its block at x, z. Pure. */
export function stalkAt(x: number, z: number): [number, number, number, number, number, number] {
  const off = offMiddle(x, z);
  return [FROM + off.x, 0, FROM + off.z, TO + off.x, 1, TO + off.z];
}

// Asked for many times over by each search (a few thousand stalks round it)
const MOST = 20_000;
const stalks = new Map<string, ReturnType<typeof stalkAt>>();
function stalk(x: number, z: number): ReturnType<typeof stalkAt> {
  const key = `${x},${z}`;
  let box = stalks.get(key);
  if (!box) {
    if (stalks.size >= MOST) stalks.clear();
    stalks.set(key, (box = stalkAt(x, z)));
  }
  return box;
}

/** From now on `bot` sees each stalk where it really stands (each block it's given is its own copy). */
export function seeRealBamboo(bot: Bot): void {
  const id = bot.registry?.blocksByName["bamboo"]?.id;
  if (id === undefined || typeof bot.blockAt !== "function") return;
  const blockAt = bot.blockAt.bind(bot);
  bot.blockAt = (...args: Parameters<Bot["blockAt"]>): ReturnType<Bot["blockAt"]> => {
    const block = blockAt(...args);
    if (block && block.type === id && block.position) block.shapes = [stalk(block.position.x, block.position.z)];
    return block;
  };
}

onLogin(seeRealBamboo);
