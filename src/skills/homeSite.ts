// A home needs a usable biome, trees, animals and a clear mine route.
// The search can yield or be interrupted without relaxing any check.

import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { catalog } from "../core/catalog";
import { findStates, statesOf } from "../core/chunks";
import { goTo } from "../core/primitives";
import { isCommandCancelled } from "../core/commandContext";
import { report } from "../core/narrator";
import { fail, ok, wasStopped, type ActionResult } from "../core/result";
import { getMemory, updateMemory } from "../managers/persistenceManager";
import { getAllBiomes, isHuntable } from "../utils/minecraftData";
import type { DirectionType } from "../actions/digging";
import { hubStep, stepAt } from "./mine";

export const LOGS_WANTED = 24;
export const ANIMALS_WANTED = 3;
// More logs than this within LOOK is a dense forest: no place for a home.
// (A fresh world's save: an ordinary forest had 127 to 1,142 within 48 of a
// spot, 745 in the middle; plains 0 to 547; so its edges and clearings pass.)
export const LOGS_MOST = 400;
const LOOK = 48; // how far round it counts trees
const ANIMALS_LOOK = 96; // and animals
const LEG = 48;
const LEGS_PER_TURN = 8;
const REMEMBER = 64;
const BAD_BIOME = /snowy|ice|frozen|desert|ocean|badlands/;

/** What it found where it stands. */
export type AreaCheck = { biome: string; goodBiome: boolean; logs: number; animals: number; dryMine: boolean };

/** True for a biome it can live in (not cold, desert or sea). Pure. */
export const goodBiome = (name: string): boolean => !!name && name !== "unknown" && !BAD_BIOME.test(name);

/** True when every check passes. Pure. */
export function areaGood(a: AreaCheck): boolean {
  return a.goodBiome && a.logs >= LOGS_WANTED && a.logs <= LOGS_MOST && a.animals >= ANIMALS_WANTED && a.dryMine;
}

/** What's wrong with a place, for the owner. Pure. */
export function areaIssues(a: AreaCheck): string {
  const out: string[] = [];
  if (!a.goodBiome) out.push(`${a.biome.replace(/_/g, " ")} is a hard place to live`);
  if (a.logs < LOGS_WANTED) out.push(`only ${a.logs} logs near`);
  if (a.logs > LOGS_MOST) out.push(`a dense forest (over ${LOGS_MOST} logs near)`);
  if (a.animals < ANIMALS_WANTED) out.push(`${a.animals} animals near`);
  if (!a.dryMine) out.push("no clear route for my mine");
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

/** A mine route must be loaded and free of liquids and roofed cavities. */
export function mineWayProblem(exit: { x: number; y: number; z: number }, dir: DirectionType, look: SiteLook): "water" | "cave" | "unknown" | null {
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
        if (name === null) return "unknown";
        if (WET.test(name)) return "water";
        // Open with ground somewhere over it: a cave, not the open air the first steps come out of
        if (!cave && name && OPEN.test(name)) {
          for (let up = 1; up <= ROOF_LOOK; up++) {
            const over = look(x, y + up, z);
            if (over === null) return "unknown";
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

function biomeAt(at: Vec3): string {
  try {
    const id = bot.world.getBiome(at);
    return String(getAllBiomes()[id]?.name ?? "unknown");
  } catch {
    return "unknown";
  }
}

/** The stairs themselves can be across a biome boundary from the survey. */
export function suitableEntrance(exit: Vec3, dir: DirectionType, start: Vec3): boolean {
  return goodBiome(biomeAt(start)) && mineWayDry(exit, dir);
}

type Point = { x: number; z: number };
const STEPS = [[0, -1], [1, 0], [0, 1], [-1, 0], [1, -1], [1, 1], [-1, 1], [-1, -1]] as const;

/** Prefer fresh ground with enough trees. Try shorter walks around obstacles. */
function nextLeg(from: Vec3, recent: Point[], trees: Vec3[], length: number): Vec3 {
  const look: SiteLook = (x, y, z) => bot.blockAt(new Vec3(x, y, z))?.name ?? null;
  const options = STEPS.map(([dx, dz]) => {
    const to = from.offset(dx * length, 0, dz * length);
    const wet = legOverWater(from, dx * length / LEG, dz * length / LEG, look);
    const logs = trees.filter(p => p.distanceTo(to) <= LOOK).length;
    const fresh = Math.min(LEG, ...recent.map((p, i) => Math.hypot(p.x - to.x, p.z - to.z) + (recent.length - i) / 2));
    const score = fresh + (goodBiome(biomeAt(to)) ? 8 : 0) + (logs > LOGS_MOST ? 0 : Math.min(logs, LOGS_WANTED));
    return { to, wet, score };
  });
  options.sort((a, b) => Number(a.wet) - Number(b.wet) || b.score - a.score);
  return options[0]!.to;
}

/** Each turn has a walk budget. Only a passing survey ends the search. */
export async function findHomeArea(dryMine: () => boolean): Promise<ActionResult> {
  const names = Object.keys(bot.registry.blocksByName).filter(n => catalog().isTreeLog(n));
  const states = statesOf(names);
  const { rejected } = getMemory().homeSearch ?? {};
  let recent = getMemory().homeSearch?.recent ?? [];
  let moved = false;
  let blocked = 0;
  for (let leg = 0; leg <= LEGS_PER_TURN; leg++) {
    if (isCommandCancelled() || !bot.entity) return fail("aborted", "stopped");
    const at = bot.entity.position.floored();
    const found = await findStates(at, 6, states, () => !isCommandCancelled(), at.y - LOOK, at.y + LOOK);
    if (!found || isCommandCancelled() || !bot.entity) return fail("aborted", "stopped");
    if (!bot.entity.position.floored().equals(at)) continue;
    const trees = found.map(b => b.at);
    const logs = trees.filter(p => p.distanceTo(at) <= LOOK).length;
    const animals = Object.values(bot.entities).filter(e => e !== bot.entity && e.position.distanceTo(at) <= ANIMALS_LOOK && isHuntable(e)).length;
    const biome = biomeAt(at);
    const check = { biome, goodBiome: goodBiome(biome), logs, animals, dryMine: dryMine() };
    console.log(`Home site at ${at}: ${biome}, ${logs} logs, ${animals} animals, mine way ${check.dryMine ? "clear" : "not clear"}.`);
    const nearFailedStairs = rejected && Math.hypot(at.x - rejected.x, at.z - rejected.z) <= 36;
    if (areaGood(check) && !nearFailedStairs) {
      await updateMemory({ homeSite: { x: at.x, y: at.y, z: at.z }, homeSearch: undefined });
      report(`Found a good place for my home: ${biome.replace(/_/g, " ")}, trees and animals near, a dry way down.`);
      return ok();
    }
    if (leg === LEGS_PER_TURN) break;
    if (!recent.length && !nearFailedStairs) report(`I'll keep looking for a better place for my home (${areaIssues(check)}).`);
    const to = nextLeg(at, recent, trees, blocked >= 2 ? LEG / 2 : LEG);
    // Remember blocked targets too, so a restart or a death can change the route.
    recent = [...recent, { x: at.x, z: at.z }, { x: to.x, z: to.z }].slice(-REMEMBER);
    await updateMemory({ homeSearch: { recent, rejected } });
    if (isCommandCancelled()) return fail("aborted", "stopped");
    const went = await goTo(new pf.goals.GoalNearXZ(to.x, to.z, 6), { timeoutMs: 45_000 });
    if (wasStopped(went) || isCommandCancelled() || !bot.entity) return fail("aborted", "stopped");
    if (bot.entity.position.distanceTo(at) >= 8) {
      blocked = 0;
      moved = true;
    } else blocked++;
  }
  if (!moved) return fail("unreachable", "no way through here yet, still looking for a home");
  return { ...fail("partial", "explored further, still looking for a suitable home"), advanced: true };
}

/** Older worlds may already have a shelter without a separate survey. */
export const homeChosen = (): boolean => getMemory().homeSite !== undefined || getMemory().milestones?.["shelter"] !== undefined;

export async function goToHomeSite(): Promise<boolean> {
  const at = getMemory().homeSite;
  if (!at) return false;
  const target = new Vec3(at.x, at.y, at.z);
  if (bot.entity.position.distanceTo(target) > 5) {
    const walk = await goTo(new pf.goals.GoalNear(at.x, at.y, at.z, 4));
    if (!walk.ok) return false;
  }
  return !isCommandCancelled() && bot.entity.position.distanceTo(target) <= 5;
}

export async function chooseHome(): Promise<ActionResult> {
  const { chooseSite, DEFAULT_DEPTH, DEFAULT_ROOM } = await import("../actions/building");
  return findHomeArea(() => chooseSite(bot.entity.position.floored(), DEFAULT_ROOM, DEFAULT_DEPTH, suitableEntrance) !== null);
}
