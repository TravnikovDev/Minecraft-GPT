// Path: src/core/underRock.ts
// Under ground or out in the open: told by what's over it and whether it can
// walk out from there, never by its height (a home on a hill has open
// valleys lower than its mine's top; a cave's mouth has rock over it too).

import { Vec3 } from "vec3";
import { bot } from "./body";
import { breathe } from "./chunks";
import { isNatural, isWoodenDoor } from "./movements";

type Pos = { x: number; y: number; z: number };

// This much natural rock or ground over it (a tree, a house's roof or a
// single ledge isn't underground), looked for all the way up: a deep cavern's
// roof can be a long way over it
const ROCK_OVER = 3;

const ground = (b: Look): boolean =>
  b !== null && b.boundingBox === "block" && isNatural(b.name) && !/_(leaves|log|wood|stem|hyphae)$|mushroom/.test(b.name);

/** Solid ground directly over a block, with no space for feet or a head. */
export function buried(p: Pos, at: (p: Vec3) => Look): boolean {
  for (let dy = 1; dy <= ROCK_OVER; dy++) {
    if (!ground(at(new Vec3(p.x, p.y + dy, p.z)))) return false;
  }
  return true;
}

/** True when there's ROCK_OVER of natural ground over `p` (its feet). Pure over `at`. */
export function underRock(p: Pos, at: (p: Vec3) => { name: string; boundingBox: string } | null = (c) => bot.blockAt(c)): boolean {
  let rock = 0;
  for (let dy = 2; Math.floor(p.y) + dy < SKY_TOP && rock < ROCK_OVER; dy++) {
    const b = at(new Vec3(Math.floor(p.x), Math.floor(p.y) + dy, Math.floor(p.z)));
    if (ground(b)) rock++;
  }
  return rock >= ROCK_OVER;
}

// With less of the sky's light than this, mobs appear by day too
export const DARK = 8;

/**
 * True back in a cave: rock over `p` (its feet) and hardly any daylight. Its
 * mouth, under an overhang or under trees is still outside. `light`: the
 * sky's light there, if it's known already. Pure over `at`.
 */
export function inACave(p: Pos, at: (p: Vec3) => { name: string; boundingBox: string; skyLight?: number } | null = (c) => bot.blockAt(c), light?: number): boolean {
  const sky = light ?? at(new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)))?.skyLight;
  return sky !== undefined && sky < DARK && underRock(p, at);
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
// Above everything a world's ground reaches, and its lowest block
const SKY_TOP = 200;
const WORLD_BOTTOM = -64;

/**
 * openSky for a lot of places at one time: every column is looked down only
 * once, however many of its places are asked about. Pure over `at`.
 */
export function openSkyOnce(at: (p: Vec3) => Look = (c) => bot.blockAt(c)): (p: Pos) => boolean {
  const tops = new Map<string, number>(); // the highest solid block (but leaves) of each
  return (p) => {
    const [x, z] = [Math.floor(p.x), Math.floor(p.z)];
    const k = `${x},${z}`;
    let top = tops.get(k);
    if (top === undefined) {
      const covers = (b: Look): boolean => b !== null && b.boundingBox === "block" && !b.name.endsWith("_leaves");
      for (top = SKY_TOP - 1; top >= WORLD_BOTTOM && !covers(at(new Vec3(x, top, z))); ) top--;
      tops.set(k, top);
    }
    return top <= Math.floor(p.y);
  };
}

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
    return b !== null && b.name !== "lava" && (b.boundingBox === "empty" || isWoodenDoor(b.name) || b.name.endsWith("_leaves"));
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

// A walk drops this far at most
const MOST_DROP = 4;
// A place with fewer cells than this to walk to is one it can't leave
const CUT_OFF_CELLS = 1500;

/**
 * All the places it can walk to from `from` (its feet), or null when there
 * are more than it could be cut off in: along open floors, a block up,
 * MOST_DROP down (into water too), and through doors and leaves. What isn't
 * loaded is a way out (null). `shut`: places it may not go to. Pure over `at`.
 */
function reachable(from: Pos, at: (p: Vec3) => Look, shut: (p: Vec3) => boolean = () => false, most = CUT_OFF_CELLS): Set<string> | null {
  const start = new Vec3(Math.floor(from.x), Math.floor(from.y), Math.floor(from.z));
  const seen = new Set<string>([start.toString()]);
  const todo = [start];
  const free = (b: NonNullable<Look>): boolean => b.name !== "lava" && (b.boundingBox === "empty" || isWoodenDoor(b.name) || b.name.endsWith("_leaves"));
  for (let c = todo.pop(); c; c = todo.pop()) {
    if (seen.size >= most) return null;
    const over = at(c.offset(0, 2, 0));
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const feet = at(c.offset(dx, 0, dz));
      const head = at(c.offset(dx, 1, dz));
      if (!feet || !head) return null;
      let to: Vec3 | null = null;
      if (free(feet) && free(head)) {
        for (let drop = 0; ; drop++) {
          const floor = at(c.offset(dx, -drop - 1, dz));
          if (!floor) return null;
          if (floor.name === "lava") break;
          // (into water no further than onto land, as the walks drop: counted
          // further, up on a walkway over a lake it never looked cut off, and
          // stood there for minutes)
          if ((floor.name === "water" || floor.boundingBox === "block") && drop <= MOST_DROP) to = c.offset(dx, -drop, dz);
          if (to || floor.name === "water" || floor.boundingBox === "block") break;
        }
      } else if (free(head) && over && free(over)) {
        const top = at(c.offset(dx, 2, dz));
        if (top && free(top)) to = c.offset(dx, 1, dz);
      }
      if (to && !seen.has(to.toString()) && !shut(to)) {
        seen.add(to.toString());
        todo.push(to);
      }
    }
  }
  return seen;
}

// Asked for on its walks, so it's only told of a small place
const PEN_CELLS = 150;

/** True when keeping out of `shut` leaves it hardly anywhere to walk to from `from` (its feet). Pure over `at` and `shut`. */
export const pennedIn = (from: Pos, shut: (p: Vec3) => boolean, at: (p: Vec3) => Look = (c) => bot.blockAt(c), most = PEN_CELLS): boolean =>
  reachable(from, at, shut, most) !== null;

/**
 * True when it can't walk away from `from` (its feet): a ledge, a mountain
 * top, a ravine, with only drops too deep for a walk and walls too high for
 * it all round. Worked out only when a walk found no way: it looks at a lot.
 * Pure over `at`.
 */
export const cutOff = (from: Pos, at: (p: Vec3) => Look = (c) => bot.blockAt(c)): boolean => reachable(from, at) !== null;

// How far off it looks for a place to get to when it's cut off, how far up
// and down, and how many it checks
const OFF_RANGE = 24;
const OFF_UP = 40;
const OFF_DOWN = 24;
const OFF_CHECKS = 12;

/**
 * Where to get to from a place it's cut off in: the nearest open ground it
 * can't walk to from there, and can walk on from (a ravine's rim, the foot
 * of a cliff). A block up or down counts as two across. Null when there's
 * none. With turns for everything else in between. Pure over `at`.
 */
export async function placeBeyond(from: Pos, at: (p: Vec3) => Look = (c) => bot.blockAt(c)): Promise<Vec3 | null> {
  const own = reachable(from, at);
  if (!own) return null;
  const start = new Vec3(Math.floor(from.x), Math.floor(from.y), Math.floor(from.z));
  const found: { p: Vec3; cost: number }[] = [];
  for (let dx = -OFF_RANGE; dx <= OFF_RANGE; dx++) {
    if (dx % 4 === 0) await breathe();
    for (let dz = -OFF_RANGE; dz <= OFF_RANGE; dz++) {
      // The top of the ground there, under the open sky (and any leaves)
      for (let y = start.y + OFF_UP; y >= start.y - OFF_DOWN; y--) {
        const b = at(new Vec3(start.x + dx, y, start.z + dz));
        if (!b || LIQUID.test(b.name)) break;
        if (b.boundingBox !== "block" || /_(leaves|log)$/.test(b.name)) continue;
        const p = new Vec3(start.x + dx, y + 1, start.z + dz);
        if (isNatural(b.name) && isOpen(at(p)) && isOpen(at(p.offset(0, 1, 0))) && !own.has(p.toString())) found.push({ p, cost: Math.hypot(dx, dz) + 2 * Math.abs(p.y - start.y) });
        break;
      }
    }
  }
  found.sort((a, b) => a.cost - b.cost);
  // (those next to one that's no good are no good either)
  const bad: Vec3[] = [];
  let checks = 0;
  for (const { p } of found) {
    if (bad.some((q) => q.distanceTo(p) <= 2)) continue;
    if (++checks > OFF_CHECKS) return null;
    await breathe();
    if (!cutOff(p, at)) return p;
    bad.push(p);
  }
  return null;
}

/** True for a place under ground with no way to just walk out from it. */
export const shutUnderground = (p: Pos, at: (p: Vec3) => Look = (c) => bot.blockAt(c)): boolean => underRock(p, at) && !wayToOpenSky(p, at);
