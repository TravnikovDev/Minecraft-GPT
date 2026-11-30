// Path: src/core/underRock.ts
// Under ground or out in the open: told by what's over it and whether it can
// walk out from there, never by its height (a home on a hill has open
// valleys lower than its mine's top; a cave's mouth has rock over it too).

import { Vec3 } from "vec3";
import { bot } from "./body";
import { isNatural, isWoodenDoor } from "./movements";

type Pos = { x: number; y: number; z: number };

// This much natural rock or ground over it (a tree, a house's roof or a
// single ledge isn't underground), looked for all the way up: a deep cavern's
// roof can be a long way over it
const ROCK_OVER = 3;

/** True when there's ROCK_OVER of natural ground over `p` (its feet). Pure over `at`. */
export function underRock(p: Pos, at: (p: Vec3) => { name: string; boundingBox: string } | null = (c) => bot.blockAt(c)): boolean {
  let rock = 0;
  for (let dy = 2; Math.floor(p.y) + dy < SKY_TOP && rock < ROCK_OVER; dy++) {
    const b = at(new Vec3(Math.floor(p.x), Math.floor(p.y) + dy, Math.floor(p.z)));
    if (b && b.boundingBox === "block" && isNatural(b.name) && !/_(leaves|log|wood|stem|hyphae)$|mushroom/.test(b.name)) rock++;
  }
  return rock >= ROCK_OVER;
}

export type Look = { name: string; boundingBox: string } | null;
const LIQUID = /^(water|lava|bubble_column)$/;
const isOpen = (b: Look): boolean => b !== null && b.boundingBox === "empty" && !LIQUID.test(b.name);

/** True with nothing solid (but leaves) over `p`, as far up as a cave's roof could be. Pure over `at`. */
export function openSky(p: Pos, at: (p: Vec3) => Look = (c) => bot.blockAt(c)): boolean {
  for (let y = Math.floor(p.y) + 1; y < SKY_TOP; y++) {
    const b = at(new Vec3(Math.floor(p.x), y, Math.floor(p.z)));
    if (b && b.boundingBox === "block" && !b.name.endsWith("_leaves")) return false;
  }
  return true;
}
// Above everything a world's ground reaches
const SKY_TOP = 200;

// A way out is looked for this many steps, over this many cells at most
export const WAY_OUT_STEPS = 24;
const WAY_OUT_CELLS = 3000;
// The same for a long walk out (a big cave, a tunnel it dug down itself)
export const LONG_WAY_OUT = { steps: 256, cells: 30_000 };

/**
 * True when it can walk from `from` (its feet) out to open sky within
 * `steps`, over at most `cells`: along open floors, a block up (with room to jump) or up to 3
 * down, nothing dug. What isn't loaded is no way out. Pure over `at`.
 */
export function wayToOpenSky(from: Pos, at: (p: Vec3) => Look = (c) => bot.blockAt(c), steps = WAY_OUT_STEPS, cells = WAY_OUT_CELLS): boolean {
  const start = new Vec3(Math.floor(from.x), Math.floor(from.y), Math.floor(from.z));
  const canStand = (c: Vec3): boolean => isOpen(at(c)) && isOpen(at(c.offset(0, 1, 0))) && at(c.offset(0, -1, 0))?.boundingBox === "block";
  const seen = new Set<string>([start.toString()]);
  let edge = [start];
  for (let n = 0; n <= steps && edge.length > 0 && seen.size <= cells; n++) {
    const next: Vec3[] = [];
    for (const c of edge) {
      if (!underRock(c, at) && openSky(c.offset(0, 1, 0), at)) return true;
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        for (let dy = 1; dy >= -3; dy--) {
          const to = c.offset(dx, dy, dz);
          if (!canStand(to)) continue;
          // Up: room to jump where it stands. Down: the side it drops past open
          if (dy === 1 && !isOpen(at(c.offset(0, 2, 0)))) break;
          if (dy < 0 && !Array.from({ length: 2 - dy }, (_, k) => to.offset(0, k, 0)).every((q) => isOpen(at(q)))) break;
          if (!seen.has(to.toString())) {
            seen.add(to.toString());
            next.push(to);
          }
          break;
        }
      }
    }
    edge = next;
  }
  return false;
}

// Fewer cells than this to walk to: it's in a hole (a pit, a crater)
const HOLE_CELLS = 60;

/**
 * True in a hole: hardly anywhere to walk to from `from` (its feet), along
 * open floors, a block up or down. Up on a pillar or in a tree there are
 * ways down, so that's none; nor is water it can swim off in, or a
 * room with a door. Pure over `at`.
 */
export function inAHole(from: Pos, at: (p: Vec3) => Look = (c) => bot.blockAt(c)): boolean {
  const start = new Vec3(Math.floor(from.x), Math.floor(from.y), Math.floor(from.z));
  const open = (c: Vec3): boolean => {
    const b = at(c);
    return b !== null && b.name !== "lava" && (b.boundingBox === "empty" || isWoodenDoor(b.name));
  };
  const seen = new Set<string>([start.toString()]);
  const todo = [start];
  for (let c = todo.pop(); c && seen.size < HOLE_CELLS; c = todo.pop()) {
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const beside = c.offset(dx, 0, dz);
      // Over an edge with no floor close under it: not a hole
      if (open(beside) && open(beside.offset(0, 1, 0))) {
        if (open(beside.offset(0, -1, 0)) && open(beside.offset(0, -2, 0))) return false;
        const to = open(beside.offset(0, -1, 0)) ? beside.offset(0, -1, 0) : beside;
        if (!seen.has(to.toString())) todo.push(to);
        seen.add(to.toString());
      } else if (open(beside.offset(0, 1, 0)) && open(beside.offset(0, 2, 0)) && open(c.offset(0, 2, 0))) {
        const to = beside.offset(0, 1, 0);
        if (!seen.has(to.toString())) todo.push(to);
        seen.add(to.toString());
      }
    }
  }
  return seen.size < HOLE_CELLS;
}

/** True for a place under ground with no way to just walk out from it. */
export const shutUnderground = (p: Pos, at: (p: Vec3) => Look = (c) => bot.blockAt(c)): boolean => underRock(p, at) && !wayToOpenSky(p, at);
