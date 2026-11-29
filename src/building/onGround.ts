// Path: src/building/onGround.ts
// Flowers, sand and clay for a house: only what lies in the open, walked to
// over the ground. Nothing is dug to get to it: buried, or with no way
// there on foot, it's left.

import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { isCommandCancelled } from "../core/commandContext";
import { forbiddenAt } from "../core/forbidden";
import { isProtected } from "../core/movements";
import { overGround } from "../core/overGround";
import { goTo } from "../core/primitives";
import { wasStopped } from "../core/result";
import { openSky } from "../core/underRock";

type P3 = { x: number; y: number; z: number };

// How near it stands to take it, and how far round there it takes more
const BESIDE = 2;
const ROUND = 6;
const MOST_FOUND = 200;
// Places it can't get to, or gets nothing at, before it leaves the rest
const MOST_FAILED = 4;

/** Those in the open and free to take, the nearest first. Pure. */
export function openOnes<T extends P3>(found: T[], from: P3, open: (p: T) => boolean, kept: (p: T) => boolean): T[] {
  const far = (p: T): number => Math.hypot(p.x - from.x, p.y - from.y, p.z - from.z);
  return found.filter((p) => open(p) && !kept(p)).sort((a, b) => far(a) - far(b));
}

/** Takes blocks of a kind from the open ground within `range`, as long as it's short of them. */
export async function takeFromGround(block: string, short: () => number, range: number): Promise<void> {
  const id = bot.registry.blocksByName[block]?.id;
  if (id === undefined) return;
  const { collectBlock } = await import("../actions/collectBlock");
  const left: Vec3[] = [];
  while (short() > 0 && left.length < MOST_FAILED && !isCommandCancelled()) {
    const found = bot.findBlocks({ matching: id, maxDistance: range, count: MOST_FOUND });
    const kept = (p: Vec3): boolean => isProtected(p) || forbiddenAt(p) !== null || left.some((l) => l.distanceTo(p) <= ROUND);
    const [next] = openOnes(found, bot.entity.position, (p) => openSky(p), kept);
    if (!next) break;
    const before = short();
    const there = await overGround(async () => {
      const walked = await goTo(new pf.goals.GoalNear(next.x, next.y, next.z, BESIDE));
      if (walked.ok) await collectBlock(block, before, ROUND, { seenOnly: true });
      return walked;
    });
    if (wasStopped(there)) return;
    if (short() >= before) left.push(next);
  }
  if (short() > 0) console.log(`Building: no more ${block.replace(/_/g, " ")} on open ground I can walk to (${short()} short).`);
}
