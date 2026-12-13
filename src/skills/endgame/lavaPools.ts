// Path: src/skills/endgame/lavaPools.ts
// Lava lying open to the sky: obsidian without going under ground for it.
// - It never goes looking. Whatever it's out for, the land that comes in is
//   looked at (with the ruined portals, ./ruins), and lava in the daylight is
//   kept in world memory.
// - It fills its buckets from the rim, two cells back from the lava, where no
//   step drops into it (./lavaObsidian fromPool).

import { Vec3 } from "vec3";
import { bot } from "../../core/body";
import { columnAt, statesIn } from "../../core/chunks";
import { shelter } from "../capabilities";
import { openToSky } from "../surfaceOres";
import { aimAt, looksAt, type NameAt } from "./lavaWay";
import { endgame, noteEndgame } from "./state";

/** A pool it saw: a source of it, and how many it counted. */
export type Pool = { x: number; y: number; z: number; sources: number };

// How far from home it goes for one
export const POOL_FAR = 300;
// Only lava this high is out on the land (lower, it's down a ravine or a cave)
const ABOVE = 60;
// Sources this near a pool it knows are that pool's
const ONE_POOL = 16;
const DAYLIGHT = 8;

const away = (a: { x: number; z: number }, b: { x: number; z: number }): number => Math.hypot(a.x - b.x, a.z - b.z);

export const pools = (): Pool[] => endgame().pools ?? [];

/** The one to go to: the nearest to home within POOL_FAR of it, or null. */
export function poolToGoTo(from: { x: number; z: number } | null = shelter(), known: Pool[] = pools()): Pool | null {
  if (!from) return null;
  return known.filter((p) => away(p, from) <= POOL_FAR).sort((a, b) => away(a, from) - away(b, from))[0] ?? null;
}

/** The state of a lava source (flowing lava can't be taken). */
export const sourceState = (): number | undefined => bot.registry.blocksByName["lava"]?.minStateId;

/** The lava sources open to the sky in a chunk. */
export function openLavaIn(cx: number, cz: number): Vec3[] {
  const column = columnAt(cx, cz);
  const state = sourceState();
  if (!column || state === undefined) return [];
  const look = (p: { x: number; y: number; z: number }): ReturnType<typeof bot.blockAt> => bot.blockAt(new Vec3(p.x, p.y, p.z));
  return statesIn(column, cx, cz, new Set([state]), ABOVE).map((f) => f.at).filter((p) => openToSky(p, look, DAYLIGHT));
}

/** Keeps the pool these sources are of. True when it didn't know it. */
export async function notePool(sources: Vec3[]): Promise<boolean> {
  const first = sources[0];
  if (!first) return false;
  const known = pools();
  const same = known.find((p) => away(p, first) <= ONE_POOL);
  if (same && same.sources >= sources.length) return false;
  const now: Pool = { x: first.x, y: first.y, z: first.z, sources: sources.length };
  await noteEndgame({ pools: same ? known.map((p) => (p === same ? now : p)) : [...known, now] });
  return !same;
}

/** Nothing left to take there, or no way to stand by it. */
export async function forgetPool(pool: Pool): Promise<void> {
  await noteEndgame({ pools: pools().filter((p) => away(p, pool) >= 1) });
}

const OPEN = /^((cave_)?air|short_grass|tall_grass|fern|large_fern|dead_bush|pink_petals|dandelion|poppy)$/;
// Never stood on by lava: it falls, burns or gives way
const NO_FLOOR = /(^|_)(sand|gravel)$|leaves|_log$|_planks$|^(water|lava|magma_block|powder_snow)$/;
const EYES = 1.62;
const REACH = 4.4;
const SEES = 4.8;

/** True with no lava at its feet's level or the ground's in any cell round `feet`: no step from it goes into lava. */
export const clearOfLava = (nameAt: NameAt, feet: Vec3): boolean =>
  [-1, 0, 1].every((dy) => [-1, 0, 1].every((dx) => [-1, 0, 1].every((dz) => nameAt(feet.offset(dx, dy, dz)) !== "lava")));

/** Where to stand to take the source at `lava` with a bucket, and where to look; null: nowhere safe. */
export function standByLava(nameAt: NameAt, lava: Vec3): { feet: Vec3; aim: Vec3 } | null {
  const source = (p: { x: number; y: number; z: number }): boolean => lava.equals(new Vec3(p.x, p.y, p.z));
  const spots: Vec3[] = [];
  for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) for (let dy = 1; dy <= 3; dy++) if (Math.max(Math.abs(dx), Math.abs(dz)) >= 2) spots.push(lava.offset(dx, dy, dz));
  spots.sort((a, b) => a.distanceTo(lava) - b.distanceTo(lava));
  for (const feet of spots) {
    const floor = nameAt(feet.offset(0, -1, 0));
    if (floor === null || OPEN.test(floor) || NO_FLOOR.test(floor)) continue;
    if (!OPEN.test(nameAt(feet) ?? "") || !OPEN.test(nameAt(feet.offset(0, 1, 0)) ?? "") || !clearOfLava(nameAt, feet)) continue;
    const eyes = feet.offset(0.5, EYES, 0.5);
    const aim = aimAt(eyes, [lava], 0.8, REACH, (to) => looksAt(eyes, to, SEES, nameAt, source), (hit) => source(hit.cell));
    if (aim) return { feet, aim };
  }
  return null;
}
