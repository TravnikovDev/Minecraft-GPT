// Path: src/building/site.ts
// Where a house goes: level ground by its home, or ground it can level with
// a little digging and filling; never on anything that's there already (its
// fields, its shelter, the way to its mine, a bridge, whatever anyone
// built), water or a cave's roof. Trees on it are felled first (space.ts
// fellTreesOn): in a forest every plot has some, and none was ever found.

import { MARKET_SIDE } from "./commons";
import { onLightGrid } from "../skills/lighting";
import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { forbiddenAt } from "../core/forbidden";
import { GROWTH } from "../core/growth";
import { inOwnPassage, isNatural, isProtected, nearOwnPassage, noDig } from "../core/movements";
import { knownBlock } from "../core/primitives";
import { isOwnScaffold } from "../core/scaffold";
import { inACave } from "../core/underRock";
import { walkCost } from "../core/walkCost";
import { getMemory, getPlaces } from "../managers/persistenceManager";
import { currentDimension } from "../actions/perception";
import { myFarms } from "../skills/farm";
import { MAX_FILL } from "./construct";
import type { P3 } from "./pieces";

/** How high the ground is in a column (its top block), or null where nothing can be built. */
export type GroundAt = (x: number, z: number) => number | null;

// The most it cuts off a bump, and fills a dip (under the floor, MAX_FILL in all)
const MAX_CUT = 4;
const MAX_DIP = MAX_FILL - 1;
// Blocks to move for each block of ground, on average, at most
const WORK = 1.2;

/** How much work levelling this ground is, and the level of its floor; null when it can't be. With a block's margin round it. Pure. */
export function levelled(x0: number, z0: number, width: number, depth: number, groundAt: GroundAt): { y: number; work: number } | null {
  const heights: number[] = [];
  for (let x = x0 - 1; x <= x0 + width; x++)
    for (let z = z0 - 1; z <= z0 + depth; z++) {
      const h = groundAt(x, z);
      if (h === null) return null;
      heights.push(h);
    }
  const y = [...heights].sort((a, b) => a - b)[Math.floor(heights.length / 2)]!;
  let work = 0;
  for (const h of heights) {
    if (h - y > MAX_CUT || y - h > MAX_DIP) return null;
    work += Math.abs(h - y);
  }
  return work <= heights.length * WORK ? { y, work } : null;
}

const STEP = 2;

/** The best place for a house this size within `range` of `home` (not right on it): the least work, then the nearest. Pure. */
export function bestSite(width: number, depth: number, home: { x: number; y?: number; z: number }, range: number, groundAt: GroundAt, awayCost = AWAY_COST, accepts?: (site: P3) => boolean): P3 | null {
  let best: { site: P3; cost: number } | null = null;
  // How far off is the walk there: a block up or down counts as UP_DOWN
  // along the ground, as for its trees (a site 20 over its home was "near")
  const homeY = groundAt(Math.floor(home.x), Math.floor(home.z)) ?? home.y;
  for (let x = home.x - range; x + width <= home.x + range; x += STEP)
    for (let z = home.z - range; z + depth <= home.z + range; z += STEP) {
      // (a quick look at its corners first)
      if (groundAt(x, z) === null || groundAt(x + width - 1, z + depth - 1) === null || groundAt(x, z + depth - 1) === null || groundAt(x + width - 1, z) === null) continue;
      const level = levelled(x, z, width, depth, groundAt);
      if (!level) continue;
      const middle = { x: x + width / 2, y: level.y, z: z + depth / 2 };
      const away = homeY === undefined ? Math.hypot(middle.x - home.x, middle.z - home.z) : walkCost({ x: home.x, y: homeY, z: home.z }, middle);
      const cost = level.work + away * awayCost;
      if (best && cost >= best.cost) continue;
      const site = { x, y: level.y, z };
      if (!accepts || accepts(site)) best = { site, cost };
    }
  return best?.site ?? null;
}

// A fishing house needs a dry bank with a stretch of exposed water at
// floor level. A frozen surface counts too. A farm ditch or well is too small.
export function shoreFinder() {
  const seen = new Map<string, boolean>();
  const wet = (x: number, y: number, z: number): boolean => {
    const k = [x, y, z].join();
    if (!seen.has(k)) {
      const surface = knownBlock(new Vec3(x, y, z));
      const open = surface && (surface.name === "ice" || surface.name === "water" && Number(surface.getProperties()["level"] ?? 0) === 0)
        && [1, 2, 3, 4].every(d => /^(air|snow)$/.test(knownBlock(new Vec3(x, y + d, z))?.name ?? ""));
      seen.set(k, !!open);
    }
    return seen.get(k)!;
  };
  return (site: P3, width: number, depth: number): P3 | null => {
    for (const gap of [2, 3, 4]) for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const x = site.x + (dx ? dx > 0 ? width - 1 + gap : -gap : Math.floor(width / 2));
      const z = site.z + (dz ? dz > 0 ? depth - 1 + gap : -gap : Math.floor(depth / 2));
      for (let y = site.y; y >= site.y - 2; y--) {
        if (!wet(x, y, z)) continue;
        if ([-1, 0, 1].every(i => [0, 1, 2, 3, 4].every(j => wet(x + i * dz + j * dx, y, z + i * dx + j * dz)))) return { x, y, z };
      }
    }
    return null;
  };
}

/** The biggest square there's a site for, from `max` down to `min`; 0 for none. Pure. */
export function biggestPlot(min: number, max: number, home: { x: number; z: number }, range: number | ((side: number) => number), groundAt: GroundAt): number {
  for (let side = max; side >= min; side--) if (bestSite(side, side, home, typeof range === "number" ? range : range(side), groundAt)) return side;
  return 0;
}

// What a block further from its home costs against a block of ground to level
const AWAY_COST = 1.5;
// Its first house goes right by its shelter: its plot (walls and ring) this
// far from the top of its shelter's stairs at most, past its own size, so the
// space cleared round it meets its shelter's; there, being near counts more
export const FIRST_HOUSE_REACH = 8;
export const FIRST_AWAY_COST = 4;

/** How far from its home it builds. */
export const SITE_RANGE = 50;
const UP = 16; // how far over and under its home it looks for the ground
const FIELD_GAP = 4;
const HOUSE_GAP = 4;
const SOLID_UNDER = 4; // no cave this close under a floor

type Laid = { x: number; z: number; width: number; depth: number };
/** The ground its houses stand on. */
const houses = (): Laid[] => [
  ...getPlaces("house")
    .filter((p) => p.dimension === currentDimension())
    .map((p) => ({ x: p.x, z: p.z, width: Number(p.details?.["width"] ?? 20), depth: Number(p.details?.["depth"] ?? 20) })),
  // (its village's square too: nothing is built on it)
  ...getPlaces("square")
    .filter((p) => p.dimension === currentDimension())
    .map((p) => {
      const side = p.details?.["market"] ? MARKET_SIDE : p.details?.["round"] ? 9 : 7;
      return { x: p.x, z: p.z, width: side, depth: side };
    }),
];

/** The live ground round its home, each column looked at once. */
export function liveGround(home: P3, alsoGround?: RegExp): GroundAt {
  const fields = myFarms();
  const built = houses();
  // An unfinished library keeps its plot even when another house can go up first.
  const waiting = getMemory().deferredLibrary;
  const job = waiting?.building;
  const plot = waiting?.housePlace;
  if (job) built.push({ ...job.site, width: Number(job.design["width"]), depth: Number(job.design["depth"]) });
  else if (plot) built.push({ ...plot.site, width: plot.side, depth: plot.side });
  const seen = new Map<string, number | null>();
  const kept = (x: number, y: number, z: number): boolean => {
    const p = { x, y, z };
    return isProtected(p) || inOwnPassage(p) || nearOwnPassage(p) || noDig(p) || forbiddenAt(new Vec3(x, y, z)) !== null;
  };
  const look = (x: number, z: number): number | null => {
    if (fields.some((f) => Math.max(Math.abs(x - f.x), Math.abs(z - f.z)) <= f.reserve + FIELD_GAP)) return null;
    // Back in a cave there: that's its floor, with a mountain over it
    if (inACave(new Vec3(x, home.y + UP, z))) return null;
    if (built.some((h) => x >= h.x - HOUSE_GAP && x < h.x + h.width + HOUSE_GAP && z >= h.z - HOUSE_GAP && z < h.z + h.depth + HOUSE_GAP)) return null;
    for (let y = home.y + UP; y >= home.y - UP; y--) {
      const b = knownBlock(new Vec3(x, y, z));
      if (!b || /^(water|lava)$/.test(b.name) || b.getProperties()["waterlogged"] === true) return null;
      if (b.boundingBox !== "block") {
        // (its own lights round its home are no one's building: with one every
        // 9 blocks, no plot for a house ever fitted near its shelter; they're
        // taken up where its house goes)
        if (b.name === "torch" && onLightGrid({ x, z })) continue;
        // (a torch, a sign: someone put it there)
        if (/torch|_sign$|rail|redstone/.test(b.name)) return null;
        continue;
      }
      // (bamboo, cactus and the like are cleared away, and trees felled)
      if (/_leaves$|_log$/.test(b.name) || GROWTH.test(b.name)) continue;
      // Solid right where it starts looking: inside a mountain, whose ground is higher up
      if (y === home.y + UP || (!isNatural(b.name) && !alsoGround?.test(b.name))) return null;
      for (let d = -2; d <= SOLID_UNDER; d++) {
        if (kept(x, y - d, z)) return null;
        if (d > 0 && knownBlock(new Vec3(x, y - d, z))?.boundingBox !== "block") return null;
      }
      return y;
    }
    return null;
  };
  return (x, z) => {
    const k = `${x},${z}`;
    let y = seen.get(k);
    if (y === undefined) seen.set(k, (y = look(x, z)));
    return y;
  };
}

// With ground too high to level over more than this much of what's round it, a place is inside a mountain
const MOST_HIGH = 0.5;

/**
 * True for a place inside a mountain: round it (where nothing of a house
 * goes) most of the ground is higher than it levels. What's out of sight
 * and its scaffolding say nothing.
 */
export function inAMountain(site: P3, width: number, depth: number): boolean {
  let high = 0;
  let all = 0;
  for (let x = site.x - 1; x <= site.x + width; x++)
    for (let z = site.z - 1; z <= site.z + depth; z++) {
      if (x >= site.x && x < site.x + width && z >= site.z && z < site.z + depth) continue;
      all++;
      const p = new Vec3(x, site.y + MAX_CUT + 1, z);
      const b = knownBlock(p);
      if (b?.boundingBox === "block" && isNatural(b.name) && !/_leaves$/.test(b.name) && !isOwnScaffold(p)) high++;
    }
  return high > all * MOST_HIGH;
}

/** Its home's entrance, where the search starts; null without a home or with it out of sight. */
export async function homeCentre(): Promise<P3 | null> {
  const { shelterEntrance } = await import("../actions/building");
  const top = shelterEntrance();
  return top && bot.blockAt(new Vec3(top.x, top.y, top.z)) ? { x: top.x, y: top.y, z: top.z } : null;
}
