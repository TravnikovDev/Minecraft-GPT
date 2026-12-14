// Path: src/skills/homeSite.ts
// Where to make its home, like a player who looks around before settling
// (owner, 2026-11-27: "it just built straight in the bloody cold snow
// taiga"; the 2024 site check in actions/ensureLocation was never used by
// its own life). Before its first shelter it checks the place it stands:
// - the biome: not snowy, icy, frozen, desert, ocean or badlands
//   (beaches, swamps and mountains are fine);
// - trees (about 24 logs; it replants), but not a dense forest (more than
//   LOGS_MOST round it), and a few animals within ANIMALS_LOOK (only for a
//   bed's wool and feathers: its food comes from its fields and fishing);
// - the way down for its mine, the diagonal to the 2nd floor (about 30
//   blocks), free of water, lava and caves.
// Not good: it walks on, checking as it goes, as far as it takes (owner),
// by day. It's the first thing it does (the home_site milestone), so it has
// the whole morning. With nothing good by dusk it digs in for the night and
// looks again next day; after LOOK_DAYS it settles for the best it sees.

import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { catalog } from "../core/catalog";
import { daylight, daylightFor } from "../core/daylight";
import { breakBlock, goTo, knownBlock } from "../core/primitives";
import { pathing } from "../core/plugins";
import { isCommandCancelled } from "../core/commandContext";
import { chatter, report } from "../core/narrator";
import { fail, ok, type ActionResult } from "../core/result";
import { holdPosition } from "../managers/stuckWatch";
import { getMemory, updateMemory } from "../managers/persistenceManager";
import { getAllBiomes, isHuntable } from "../utils/minecraftData";
import type { DirectionType } from "../actions/digging";
import { hubStep, stepAt } from "./mine";

// Owner's numbers
export const LOGS_WANTED = 24;
export const ANIMALS_WANTED = 3;
// More logs than this within LOOK is a dense forest: no place for a home.
// (A fresh world's save: an ordinary forest had 127 to 1,142 within 48 of a
// spot, 745 in the middle; plains 0 to 547; so its edges and clearings pass.)
export const LOGS_MOST = 400;
const LOOK = 48; // how far round it counts trees
const ANIMALS_LOOK = 96; // and animals
// Blocks it walks looking: no limit (owner: it may start in a desert or
// badlands); it searches by day and, with the afternoon ending (timeToLook), settles for the best near
export const SEARCH_MAX = Infinity;
const LEG = 48; // blocks per leg of the search
const BAD_BIOME = /snowy|ice|frozen|desert|ocean|badlands/;
// Daylight it keeps for building its first shelter (2 minutes): it has none yet, and a night in the open kills it
const BUILD_TICKS = 2_400;
// Days it looks for a good place before it takes the best it sees
const LOOK_DAYS = 3;
/** True while it can look further and still build before dark (true before the server has sent the time). */
export const timeToLook = (): boolean => {
  const t = bot.time?.timeOfDay;
  return t === undefined || (daylight() && daylightFor(t, BUILD_TICKS));
};

/** What it found where it stands. */
export type AreaCheck = { biome: string; goodBiome: boolean; logs: number; animals: number; dryMine: boolean };

/** True for a biome it can live in (not cold, desert or sea). Pure. */
export const goodBiome = (name: string): boolean => !BAD_BIOME.test(name);

/** True when every check passes. Pure. */
export function areaGood(a: AreaCheck): boolean {
  return a.goodBiome && a.logs >= LOGS_WANTED && a.logs <= LOGS_MOST && a.animals >= ANIMALS_WANTED && a.dryMine;
}

/** How good a place is, to keep the best seen: the biome and a dry way down first. Pure. */
export function areaScore(a: AreaCheck): number {
  return (a.goodBiome ? 100 : 0) + (a.dryMine ? 60 : 0) + Math.min(a.logs, LOGS_WANTED) - (a.logs > LOGS_MOST ? 40 : 0) + Math.min(a.animals, 6) * 4;
}

/** What's wrong with a place, for the owner. Pure. */
export function areaIssues(a: AreaCheck): string {
  const out: string[] = [];
  if (!a.goodBiome) out.push(`${a.biome.replace(/_/g, " ")} is a hard place to live`);
  if (a.logs < LOGS_WANTED) out.push(`only ${a.logs} logs near`);
  if (a.logs > LOGS_MOST) out.push(`a dense forest (over ${LOGS_MOST} logs near)`);
  if (a.animals < ANIMALS_WANTED) out.push(`${a.animals} animals near`);
  if (!a.dryMine) out.push("water, lava or a cave on the way down for my mine");
  return out.join(", ");
}

const WET = /^(water|lava|bubble_column)$/;
const OPEN = /^(air|cave_air)$/;
// Blocks over an open cell that make it a cave (a roof of ground, not a tree's leaves)
const NOT_A_ROOF = /^(air|cave_air|void_air)$|_leaves$|_log$|_wood$|vine|short_grass|tall_grass|fern|snow$/;
// How far up it looks for a roof over an open cell
const ROOF_LOOK = 16;

/** A block as the site check sees it (null: not loaded). */
export type SiteLook = (x: number, y: number, z: number) => string | null;

/**
 * What's wrong with its mine's diagonal from `exit` going `dir`, down to the
 * 2nd floor, or null: water or lava in it or beside it, or a cave (an open
 * cell with ground over it) in it or beside it (owner, 2026-11-28: "pick a
 * place where the diagonal tunnel won't hit any cave until the second
 * floor"). Unknown blocks don't count against it. Pure over `look`.
 */
export function mineWayProblem(exit: { x: number; y: number; z: number }, dir: DirectionType, look: SiteLook): "water" | "cave" | null {
  const last = hubStep(1);
  let cave = false;
  for (let i = 1; i <= last; i++) {
    const s = stepAt(exit, dir, i);
    for (let dy = -1; dy <= 5; dy++) {
      for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const x = s.x + dx;
        const y = s.y + dy;
        const z = s.z + dz;
        const name = look(x, y, z);
        if (name && WET.test(name)) return "water";
        // Open with ground somewhere over it: a cave, not the open air the first steps come out of
        if (!cave && name && OPEN.test(name)) {
          for (let up = 1; up <= ROOF_LOOK; up++) {
            const over = look(x, y + up, z);
            if (over === null) break;
            if (!NOT_A_ROOF.test(over)) {
              cave = true;
              break;
            }
          }
        }
      }
    }
  }
  return cave ? "cave" : null;
}

/** The live check: true when the way down is dry and has no cave. */
export function mineWayDry(exit: { x: number; y: number; z: number }, dir: DirectionType): boolean {
  return mineWayProblem(exit, dir, (x, y, z) => bot.blockAt(new Vec3(x, y, z))?.name ?? null) === null;
}

// Where along a leg it looks for water (blocks from the start)
const LEG_LOOKS = [12, 24, 36, 48];

/** The top block of a column near `y` (looking 24 up and down), or null when not loaded. Pure over `look`. */
export function surfaceAt(x: number, y: number, z: number, look: SiteLook): string | null {
  for (let yy = y + 24; yy >= y - 24; yy--) {
    const name = look(x, yy, z);
    if (name === null) return null;
    if (!/^(air|cave_air|void_air)$/.test(name)) return name;
  }
  return null;
}

/** True when a leg from `from` going (sx, sz) runs over water at any of its look points (unknown ground isn't water). Pure over `look`. */
export function legOverWater(from: { x: number; y: number; z: number }, sx: number, sz: number, look: SiteLook): boolean {
  return LEG_LOOKS.some((k) => {
    const top = surfaceAt(Math.floor(from.x + sx * k), Math.floor(from.y), Math.floor(from.z + sz * k), look);
    return top !== null && /^(water|bubble_column|seagrass|tall_seagrass|kelp|kelp_plant|ice)$/.test(top);
  });
}

function biomeHere(): string {
  try {
    const id = bot.world.getBiome(bot.entity.position.floored());
    return String(getAllBiomes()[id]?.name ?? "unknown");
  } catch {
    return "unknown";
  }
}

/** Looks round where it stands. `dryMine`: whether some shelter spot here has a dry way down. */
export function checkArea(dryMine: () => boolean): AreaCheck {
  const biome = biomeHere();
  // (one over the most is enough to know it's too many)
  const logs = bot.findBlocks({ matching: (b) => catalog().isTreeLog(b.name), maxDistance: LOOK, count: LOGS_MOST + 1 }).length;
  const me = bot.entity.position;
  const animals = Object.values(bot.entities).filter((e) => e !== bot.entity && e.position.distanceTo(me) <= ANIMALS_LOOK && isHuntable(e)).length;
  return { biome, goodBiome: goodBiome(biome), logs, animals, dryMine: dryMine() };
}

const STEPS: Record<string, [number, number]> = { n: [0, -1], ne: [1, -1], e: [1, 0], se: [1, 1], s: [0, 1], sw: [-1, 1], w: [-1, 0], nw: [-1, -1] };
const ORDER = ["n", "e", "s", "w", "ne", "se", "sw", "nw"];

/**
 * A good place for its home, here or as far on as the day lets it walk.
 * Leaves the bot standing where it should build and returns true; false when
 * dusk comes with nothing good and `settle` is off (else it takes the best it
 * saw). `dryMine` says whether a shelter spot where it stands has a dry way
 * down for its mine.
 */
export async function findHomeArea(dryMine: () => boolean, settle = true): Promise<boolean> {
  let here = checkArea(dryMine);
  console.log(`Home site: ${here.biome}, ${here.logs} logs, ${here.animals} animals, mine way ${here.dryMine ? "clear" : "not clear"}.`);
  if (areaGood(here)) return true;
  let best = { pos: bot.entity.position.clone(), check: here, score: areaScore(here) };
  report(`This isn't a good place for my home (${areaIssues(here)}); I'll look for a better one.`);
  let walked = 0;
  let d = 0;
  let sinceBetter = 0;
  let wetInARow = 0;
  while (walked < SEARCH_MAX && timeToLook() && !isCommandCancelled()) {
    const [sx, sz] = STEPS[ORDER[d % ORDER.length]!]!;
    const from = bot.entity.position.clone();
    const to = from.offset(sx * LEG, 0, sz * LEG);
    // Never out over the sea or a lake (owner: "walking on the water like
    // Jesus to find a place"): a leg that ends or runs over water is skipped,
    // unless every way is water
    const look: SiteLook = (x, y, z) => bot.blockAt(new Vec3(x, y, z))?.name ?? null;
    if (wetInARow < ORDER.length && legOverWater(from, sx, sz, look)) {
      d++;
      wetInARow++;
      continue;
    }
    wetInARow = 0;
    const went = await goTo(new pf.goals.GoalNearXZ(Math.floor(to.x), Math.floor(to.z), 6));
    const moved = bot.entity.position.distanceTo(from);
    walked += moved;
    if (!went.ok && moved < 8) {
      d++; // that way's blocked (water, cliffs): another
      walked += 8; // and it counts, so a stuck search still ends
      continue;
    }
    here = checkArea(dryMine);
    const score = areaScore(here);
    console.log(`Home site at ${bot.entity.position.floored()}: ${here.biome}, ${here.logs} logs, ${here.animals} animals, mine way ${here.dryMine ? "clear" : "not clear"} (score ${score}).`);
    if (score > best.score) {
      best = { pos: bot.entity.position.clone(), check: here, score };
      sinceBetter = 0;
    } else if (++sinceBetter >= 3) {
      d++; // no better this way: try another
      sinceBetter = 0;
    }
    if (areaGood(here)) {
      report(`Found a good place for my home: ${here.biome.replace(/_/g, " ")}, trees and animals near, a dry way down.`);
      return true;
    }
  }
  if (!settle || isCommandCancelled()) return false;
  // Not perfect anywhere it looked: the best it saw (near enough at dusk)
  const far = bot.entity.position.distanceTo(best.pos);
  if (far > 6 && (daylight() || far <= 64)) await goTo(new pf.goals.GoalNear(Math.floor(best.pos.x), Math.floor(best.pos.y), Math.floor(best.pos.z), 4));
  const settled = checkArea(dryMine);
  chatter(areaGood(settled) ? "Settling here for my home." : `Settling here for my home, the best I saw (${areaIssues(settled) || "fine"}).`, "home");
  return true;
}

/** True once it has a place for its home (or had a shelter before places were chosen). */
export const homeChosen = (): boolean => getMemory().homeSite !== undefined || getMemory().milestones?.["shelter"] !== undefined;

// Near enough to its chosen place to build there
const AT_HOME_SITE = 24;

/** Back to the place it chose for its home; false when it has chosen none. */
export async function goToHomeSite(): Promise<boolean> {
  const at = getMemory().homeSite;
  if (!at) return false;
  if (bot.entity.position.distanceTo(new Vec3(at.x, at.y, at.z)) > AT_HOME_SITE) await goTo(new pf.goals.GoalNear(at.x, at.y, at.z, 8));
  return true;
}

/**
 * Its first step, before anything is gathered: a good place for its home,
 * looked for on foot. With none by dusk, a night dug in and again tomorrow.
 */
export async function chooseHome(): Promise<ActionResult> {
  const { chooseSite, DEFAULT_DEPTH, DEFAULT_ROOM } = await import("../actions/building");
  const days = (getMemory().homeSearch?.days ?? 0) + 1;
  const found = await findHomeArea(() => chooseSite(bot.entity.position.floored(), DEFAULT_ROOM, DEFAULT_DEPTH, mineWayDry) !== null, days >= LOOK_DAYS);
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (found) {
    const at = bot.entity.position.floored();
    await updateMemory({ homeSite: { x: at.x, y: at.y, z: at.z } });
    return ok();
  }
  await updateMemory({ homeSearch: { days } });
  // (its night routine digs it in: digInTillMorning)
  report("No good place for my home before dark: I'll dig in for the night and look on tomorrow.");
  return fail("held_back", "nowhere good for my home before dark");
}

// --- A night dug in --------------------------------------------------------------

// How deep its hole for a night is: its head then well under the lid
const HOLE_DEPTH = 3;
// How far round it looks for ground to dig one in
const HOLE_ROUND = 8;
// What it digs by hand in moments and gets a block back from
const SOFT = /^(dirt|grass_block|coarse_dirt|rooted_dirt|podzol|mycelium|mud|sand|red_sand|gravel|clay)$/;
const LIDS = ["dirt", "coarse_dirt", "rooted_dirt", "cobblestone", "cobbled_deepslate", "oak_planks", "jungle_planks", "spruce_planks"];
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;

/** True where a hole may go down from feet cell `c`: soft ground to dig, solid all round it and under it, no water or lava by it. Pure over `look`. */
export function holeFits(c: { x: number; y: number; z: number }, look: SiteLook): boolean {
  const solid = (n: string | null): boolean => n !== null && !/^(air|cave_air|water|lava|bubble_column)$|_leaves$|short_grass|tall_grass|fern|vine/.test(n);
  if (solid(look(c.x, c.y, c.z)) || solid(look(c.x, c.y + 1, c.z))) return false;
  // (water beside its top would run in after it)
  for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) for (let dy = -HOLE_DEPTH; dy <= 1; dy++) if (WET.test(look(c.x + dx, c.y + dy, c.z + dz) ?? "")) return false;
  for (let d = 1; d <= HOLE_DEPTH; d++) {
    const name = look(c.x, c.y - d, c.z);
    // (the first two by hand; under them anything solid)
    if (!(d < HOLE_DEPTH ? SOFT.test(name ?? "") : solid(name))) return false;
    if (!SIDES.every(([dx, dz]) => solid(look(c.x + dx, c.y - d, c.z + dz)))) return false;
  }
  return solid(look(c.x, c.y - HOLE_DEPTH - 1, c.z));
}

/** The nearest feet cell round it a hole may go down from, or null. */
function holeSpot(): Vec3 | null {
  const me = bot.entity.position.floored();
  const look: SiteLook = (x, y, z) => knownBlock(new Vec3(x, y, z))?.name ?? null;
  let best: Vec3 | null = null;
  for (let dx = -HOLE_ROUND; dx <= HOLE_ROUND; dx++) {
    for (let dz = -HOLE_ROUND; dz <= HOLE_ROUND; dz++) {
      for (let dy = -2; dy <= 2; dy++) {
        const c = me.offset(dx, dy, dz);
        if ((!best || c.distanceTo(me) < best.distanceTo(me)) && holeFits(c, look)) best = c;
      }
    }
  }
  return best;
}

/** Waits, standing still, till there's daylight to look again. */
async function waitForLight(): Promise<void> {
  while (!timeToLook() && !isCommandCancelled()) {
    holdPosition(10_000);
    await new Promise((r) => setTimeout(r, 3_000));
  }
}

/**
 * A night with no home: straight down into the ground, a block over its head,
 * and out again when it's light. With nowhere to dig it waits where it is.
 */
export async function digInTillMorning(): Promise<void> {
  if (timeToLook()) return;
  const spot = holeSpot();
  if (!spot || !(await goTo(new pf.goals.GoalBlock(spot.x, spot.y, spot.z))).ok || isCommandCancelled()) {
    console.log("Night: nowhere to dig in; waiting here.");
    return waitForLight();
  }
  for (let d = 1; d <= HOLE_DEPTH && !isCommandCancelled(); d++) {
    if (!(await breakBlock(spot.offset(0, -d, 0))).ok) break;
    await new Promise((r) => setTimeout(r, 600));
  }
  const lid = spot.offset(0, -1, 0);
  const block = LIDS.find((n) => bot.inventory.items().some((i) => i.name === n));
  if (block && !isCommandCancelled()) {
    const { placeBlockResult } = await import("../actions/blockPlacing");
    await placeBlockResult(block, lid.x, lid.y, lid.z, "side");
  }
  console.log(`Night: dug in at ${spot.offset(0, -HOLE_DEPTH, 0)}${block ? `, ${block} over my head` : ", nothing to close it with"}.`);
  await waitForLight();
  if (isCommandCancelled()) return;
  if (knownBlock(lid)?.boundingBox === "block") await breakBlock(lid);
  const out = await pathing.withRules({ allow1by1towers: true }, () => goTo(new pf.goals.GoalBlock(spot.x, spot.y, spot.z)));
  if (!out.ok) console.log("Night: I couldn't climb straight out of my hole.");
}
