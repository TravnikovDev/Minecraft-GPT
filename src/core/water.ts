// Path: src/core/water.ts
// Without a boat it goes through no more than MOST_WATER blocks of water:
// far out it's slow, and what lives there (guardians, drowned) kills it.
// - Its walks (core/movements) count the water on their way, and keep near
//   enough to land to cross it that short; blocks put down over water count
//   too.
// - A walk that swims further all the same is stopped (core/primitives), and
//   it goes to the nearest land.
// Only in an emergency it may go further: a reflex (running from a fight,
// short of air...), or getting to land from where it is.

import type { Block } from "prismarine-block";
import { Vec3 } from "vec3";
import { bot } from "./body";
import { breathe } from "./chunks";
import { mayGo, monuments } from "./monuments";
import { isAnyReflexActive } from "./reflexes";

type P = { x: number; y: number; z: number };
/** True where there's water at that place, or right under it (it would be bridged there). */
export type Wet = (x: number, y: number, z: number) => boolean;

export const MOST_WATER = 10;
// A way across of MOST_WATER blocks is never further off land than this
const BY_LAND = MOST_WATER / 2;
// What a walk stopped for swimming too far had over the limit (it's looked at twice a second)
const SLACK = 2;
const WATER = /^(water|bubble_column|kelp|kelp_plant|seagrass|tall_seagrass)$/;
// All round it, the nearest first
const ROUND = Array.from({ length: (2 * BY_LAND + 1) ** 2 }, (_, i) => ({ dx: (i % (2 * BY_LAND + 1)) - BY_LAND, dz: Math.floor(i / (2 * BY_LAND + 1)) - BY_LAND }))
  .map((d) => ({ ...d, off: Math.hypot(d.dx, d.dz) }))
  .filter((d) => d.off <= BY_LAND)
  .sort((a, b) => a.off - b.off);

/** True for water (with what only grows in it). */
export const isWater = (name: string | null | undefined): boolean => WATER.test(name ?? "");

/** True for a wet place near enough to land (`within`) to be on a way across that short. Pure over `wet`. */
export const mayCross = (p: P, wet: Wet, within = BY_LAND): boolean => ROUND.some((d) => d.off <= within && !wet(p.x + d.dx, p.y, p.z + d.dz));

// --- Where it is now -----------------------------------------------------------------

let swum = 0; // how far it has gone through water since it stood on land
let last: Vec3 | null = null;
let lastLand: Vec3 | null = null;
let emergencies = 0;

const nameAt = (x: number, y: number, z: number): string | null => bot.blockAt(new Vec3(x, y, z))?.name ?? null;
/** What isn't loaded may be water. */
export const wetIn = (name: (x: number, y: number, z: number) => string | null): Wet => (x, y, z) => {
  const [here, under] = [name(x, y, z), name(x, y - 1, z)];
  return here === null || isWater(here) || isWater(under);
};
const wetNow = wetIn(nameAt);
/** True in the water, and not in a boat. */
export const inWater = (): boolean => !bot.vehicle && isWater(nameAt(Math.floor(bot.entity.position.x), Math.floor(bot.entity.position.y), Math.floor(bot.entity.position.z)));

/** Called a few times a second: how far it has swum. */
export function noteWater(): void {
  if (!bot?.entity || typeof bot.blockAt !== "function") return;
  const me = bot.entity.position;
  if (bot.vehicle || (bot.entity.onGround && !inWater())) {
    swum = 0;
    if (!bot.vehicle) lastLand = me.floored();
  } else if (last && inWater()) swum += Math.min(4, Math.hypot(me.x - last.x, me.z - last.z));
  last = me.clone();
}

/** Nothing swum yet (a new connection). */
export function resetWater(): void {
  swum = 0;
  last = null;
  lastLand = null;
}

/** Runs `fn`, getting it to land: its walks may go through any water meanwhile. */
export async function inEmergency<T>(fn: () => Promise<T>): Promise<T> {
  emergencies++;
  try {
    return await fn();
  } finally {
    emergencies--;
  }
}

/** True while it may go through as much water as it takes. */
export const swimsFreely = (): boolean => emergencies > 0 || isAnyReflexActive();

/** How far it has swum already: a way on from here counts on from that. */
export const swumSoFar = (): number => swum;

/** True when it has swum too far by now, and not for an emergency. */
export const swamTooFar = (): boolean => !swimsFreely() && swum > MOST_WATER + SLACK;

/** True out in water it may not be in (a fight took it there, it fell in, its boat broke). */
export function adrift(): boolean {
  if (!bot?.entity || bot.vehicle || typeof bot.blockAt !== "function" || !inWater()) return false;
  return swum > MOST_WATER || !mayCross(bot.entity.position.floored(), wetNow);
}

const FAR = 64;
const SIDES = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];

// A dry floor at water level can be in a cave behind the bank. Follow
// the surface first so the swimmer can actually reach the step.
async function bankAlongWater(level: Vec3, dry: (p: Vec3) => boolean): Promise<Vec3 | null> {
  const queue = [level];
  const seen = new Set([level.toString()]);
  const hazards = monuments();
  for (let i = 0; i < queue.length && i < 600; i++) {
    if (i && i % 64 === 0) await breathe();
    if (!bot.entity) return null;
    const here = queue[i]!;
    for (const side of SIDES) {
      const next = here.plus(side);
      if (seen.has(next.toString())) continue;
      seen.add(next.toString());
      if (!mayGo(hazards, next, level)) continue;
      const above = next.offset(0, 1, 0);
      if (isWater(bot.blockAt(next)?.name)) {
        const head = bot.blockAt(above);
        if (head?.boundingBox === "empty" && !isWater(head.name) && head.name !== "lava") queue.push(next);
      } else if (dry(next)) return next;
      else if (dry(above) && bot.blockAt(here.offset(0, 2, 0))?.boundingBox === "empty") return above;
    }
  }
  return null;
}

/** The nearest land it can see to stand on, else where it last stood; null: neither. With turns for everything else in between. */
export async function nearestLand(highest = 3, allowed: (block: Block) => boolean = () => true): Promise<Vec3 | null> {
  const me = bot.entity.position.floored();
  // Just off a boat its feet can dip a block below the surface.
  const level = highest === 1 && isWater(nameAt(me.x, me.y + 1, me.z)) ? me.offset(0, 1, 0) : me;
  // A dry bank at the foot of a cliff can be inside a pit the current walk avoids.
  const dry = (p: Vec3): boolean => {
    const [feet, head, floor] = [p, p.offset(0, 1, 0), p.offset(0, -1, 0)].map((q) => bot.blockAt(q));
    return feet?.boundingBox === "empty" && head?.boundingBox === "empty" && !isWater(feet.name) && feet.name !== "lava" && floor?.boundingBox === "block" && !/magma/.test(floor.name) &&
      allowed(feet) && allowed(head);
  };
  if (highest === 1 && isWater(bot.blockAt(level)?.name)) {
    const bank = await bankAlongWater(level, dry);
    if (bank || !bot.entity) return bank;
  }
  for (let r = 1; r <= FAR; r++) {
    if (r % 4 === 0) await breathe();
    if (!bot.entity) return null;
    for (let k = -r; k <= r; k++)
      for (const [dx, dz] of [[k, -r], [k, r], [-r, k], [r, k]] as const)
        for (const dy of [1, 0, 2, 3].filter((d) => d <= highest)) {
          const p = level.offset(dx, dy, dz);
          if (dry(p) && mayGo(monuments(), p, me)) return p;
        }
  }
  return lastLand && dry(lastLand) && mayGo(monuments(), lastLand, me) ? lastLand : null;
}
