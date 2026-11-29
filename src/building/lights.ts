// Path: src/building/lights.ts
// Torches on the ground all round a house, up as soon as its walls and its
// roof stand, so nothing spawns by it; one that's knocked out goes up again.

import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { isCommandCancelled } from "../core/commandContext";
import { forbiddenAt } from "../core/forbidden";
import { isProtected } from "../core/movements";
import { overGround } from "../core/overGround";
import { carried, knownBlock } from "../core/primitives";
import { openSky } from "../core/underRock";
import { failedLately, groundCellAt, groundSpot, lightGround, torchesAround, torchNear, type GroundCell } from "../skills/lighting";
import type { P3 } from "./pieces";

/** A house's north-west corner at its floor, and its size. */
export type Box = P3 & { width: number; depth: number; height: number };
type P2 = { x: number; z: number };

// A torch lights 13 blocks round it: this far out from the walls and this far
// apart, all the ground by the house is lit, and a good way past it
export const OUT = 4;
export const APART = 6;
// The ground there may be this much higher or lower than the house's
const SEARCH = 10;
// Where nothing can stand, right beside it does as well
const BESIDE: P2[] = [{ x: 0, z: 0 }, { x: 1, z: 0 }, { x: -1, z: 0 }, { x: 0, z: 1 }, { x: 0, z: -1 }];

/** Where its torches go, seen from above: all the way round it, the corners too. Pure. */
export function ringRound(h: Box): P2[] {
  const [west, east, north, south] = [h.x - OUT, h.x + h.width - 1 + OUT, h.z - OUT, h.z + h.depth - 1 + OUT];
  const along = (from: number, to: number): number[] => {
    const parts = Math.ceil((to - from) / APART);
    return Array.from({ length: parts }, (_, i) => Math.round(from + ((to - from) * i) / parts));
  };
  return [
    ...along(west, east).map((x) => ({ x, z: north })),
    ...along(north, south).map((z) => ({ x: east, z })),
    ...along(west, east).map((x) => ({ x: west + east - x, z: south })),
    ...along(north, south).map((z) => ({ x: west, z: north + south - z })),
  ];
}

// (one behind its wall, or under the ground, lights nothing out there)
const isIn = (h: Box, p: P3): boolean => p.x >= h.x && p.x < h.x + h.width && p.z >= h.z && p.z < h.z + h.depth;

/** The ground in the open: never a cave's floor under it. */
const look = (x: number, y: number, z: number): GroundCell => {
  const cell = groundCellAt(x, y, z);
  return cell?.open && !openSky({ x, y, z }) ? { ...cell, open: false } : cell;
};

/** Where a torch is still wanted round a house; none while some of the ground there is out of sight. */
export function darkRound(h: Box): P3[] {
  const ring = ringRound(h);
  if (!bot.entity || h.width === 0 || ring.some((p) => !knownBlock(new Vec3(p.x, h.y, p.z)))) return [];
  const middle = new Vec3(h.x + Math.floor(h.width / 2), h.y, h.z + Math.floor(h.depth / 2));
  const torches = torchesAround(middle, Math.ceil(Math.hypot(h.width, h.depth) / 2) + OUT * 2 + SEARCH).filter((t) => !isIn(h, t) && openSky(t));
  const dark: P3[] = [];
  for (const p of ring) {
    for (const d of BESIDE) {
      const spot = groundSpot(p.x + d.x, p.z + d.z, h.y + 1, look, SEARCH);
      if (!spot) continue;
      if (torchNear(spot, torches)) break;
      if (forbiddenAt(new Vec3(spot.x, spot.y, spot.z)) || isProtected(spot) || isProtected({ ...spot, y: spot.y - 1 }) || failedLately(spot)) continue;
      dark.push(spot);
      break;
    }
  }
  return dark;
}

/** Puts up the torches it carries at these spots, with no ground dug on the way. How many went up. */
export async function lightRound(spots: P3[], goOn: () => boolean): Promise<number> {
  let placed = 0;
  await overGround(async () => {
    for (const spot of spots) {
      if (!goOn() || isCommandCancelled() || carried("torch") === 0) return;
      if (await lightGround(spot)) placed++;
    }
  });
  return placed;
}
