// Path: src/skills/clearing.ts
// The trees round its home cut down, like a player making a clearing (owner,
// 2026-11-27: in the woods, the trees round the shelter make shade where
// skeletons and zombies hide by day; and they're wood). After its stone
// tools, every natural tree within CLEAR_RADIUS of its shelter's entrance is
// felled, whole trunk, bottom up. They aren't replanted there (that would
// bring the shade back); saplings it picks up are planted elsewhere. What
// else grows up there, whatever the biome (bamboo, cactus, giant mushrooms:
// core/growth), goes with them, and low vines.

import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { breathe, rareNear, statesOf } from "../core/chunks";
import { catalog } from "../core/catalog";
import { isCommandCancelled } from "../core/commandContext";
import { forbiddenAt } from "../core/forbidden";
import { comesDown, GROWTH, VINES } from "../core/growth";
import { isProtected } from "../core/movements";
import { breakBlock, goTo, knownBlock, withinReach } from "../core/primitives";
import { wasStopped } from "../core/result";
import { overGround } from "../core/overGround";
import { chatter } from "../core/narrator";
import { fail, ok, type ActionResult } from "../core/result";
import { fellTree, leftStanding } from "../actions/gatherWood";
import { findTrunk, isNaturalTree } from "../actions/forestry";
import { goToPosition } from "../actions/movement";
import { pickupNearbyItems } from "../actions/pickup";
import { takeDownScaffolding } from "../actions/scaffolding";
import { nearMyHouses } from "../building/myHouse";
import { getMemory, getPlaces } from "../managers/persistenceManager";
import { shelter } from "./capabilities";

// How far round its shelter's entrance the trees are cleared
export const CLEAR_RADIUS = 16;
// Trees per go (a forest is cleared over a few visits)
const TREES_PER_RUN = 25;
// Fewer logs than this left round its home: cleared (owner: "most of the
// trees"; game test, one stray log it couldn't fell brought it up out of its
// mine again and again)
export const CLEARED_BELOW = 5;

/** True when the trees and the other plants round its home are cleared (a stray one or two don't count). */
export const homeCleared = (): boolean => treesNearHome().length < CLEARED_BELOW && growthLeft() < CLEARED_BELOW;

// There can be a lot of it (bamboo), and it's asked about often: looked for
// this often
const LOOK_MS = 10_000;
let looked = { at: 0, n: 0 };
function growthLeft(): number {
  if (Date.now() - looked.at > LOOK_MS) looked = { at: Date.now(), n: growthNearHome(false).length };
  return looked.n;
}

/** The logs of trees, and the other plants, still to clear round its home (a stray one or two don't count); null when it can't see it all from here. */
export function treeLogsLeft(): number | null {
  const c = homeCentre();
  if (!c || [-1, 1].some((x) => [-1, 1].some((z) => !bot.blockAt(c.offset(x * CLEAR_RADIUS, 0, z * CLEAR_RADIUS))))) return null;
  const counted = (n: number): number => (n < CLEARED_BELOW ? 0 : n);
  return counted(treesNearHome().length) + counted(growthLeft());
}

// Vines this far over what they hang down to are in nobody's way
const LOW_VINES = 2;
// Off its fields, with their fence
const OFF_FIELDS = 2;

/**
 * The plants to clear round its home besides the trees, each by its lowest
 * block, the nearest to the bot first. Never in its fields, gardens and
 * houses, nor what it planted. Vines are left alone (they're fine where
 * they are, and back in no time): `vines` only for a look that counts them.
 */
export function growthNearHome(vines = false): Vec3[] {
  const centre = homeCentre();
  if (!centre || !bot.entity) return [];
  const nameAt = (p: Vec3): string => bot.blockAt(p)?.name ?? "";
  const planted = new Set((getMemory().planted ?? []).map((p) => `${p.x},${p.z}`));
  const fields = getPlaces("farm").map((f) => ({ x: f.x, z: f.z, far: Number(f.details?.["reserve"] ?? f.details?.["half"] ?? 4) + OFF_FIELDS }));
  const kept = (p: Vec3): boolean =>
    isProtected(p) || forbiddenAt(p) !== null || nearMyHouses(p, 0) || planted.has(`${p.x},${p.z}`) || fields.some((f) => Math.max(Math.abs(p.x - f.x), Math.abs(p.z - f.z)) <= f.far);
  const low = (p: Vec3): boolean => [...Array(LOW_VINES + 1).keys()].some((d) => bot.blockAt(p.offset(0, -d - 1, 0))?.boundingBox === "block");
  return rareNear(centre, CLEAR_RADIUS, statesOf(Object.keys(bot.registry.blocksByName).filter((n) => GROWTH.test(n) || (vines && VINES.test(n)))))
    .filter((p) => {
      const name = nameAt(p);
      if (VINES.test(name)) return low(p) && !kept(p);
      return !comesDown(name, nameAt(p.offset(0, -1, 0))) && !kept(p);
    })
    .sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position));
}

// Picked up this often, and this many it can't get to end a run
const PICK_UP_EVERY = 16;
const MOST_FAILED = 8;
const GROWTH_PER_RUN = 160;

/** Cuts down the other plants round its home. How many. */
async function clearGrowth(): Promise<number> {
  let cut = 0;
  let failed = 0;
  // (looked for once: cutting one only takes what stands on it)
  const todo = growthNearHome(false);
  const { roomFor } = await import("../building/land");
  const kinds = new Set<string>(); // of what's cut since it last picked up
  const pickUp = async (): Promise<void> => {
    if ([...kinds].some((name) => roomFor(name) > 0)) await overGround(() => pickupNearbyItems(bot));
    kinds.clear();
  };
  while (todo.length > 0 && cut < GROWTH_PER_RUN && failed < MOST_FAILED && !isCommandCancelled()) {
    const me = bot.entity.position;
    let i = 0;
    for (let k = 1; k < todo.length; k++) if (todo[k]!.distanceTo(me) < todo[i]!.distanceTo(me)) i = k;
    const at = todo.splice(i, 1)[0]!;
    const name = knownBlock(at)?.name ?? "";
    if (!(GROWTH.test(name) || VINES.test(name))) continue;
    if (!withinReach(at)) {
      const there = await overGround(() => goTo(new pf.goals.GoalNear(at.x, at.y, at.z, 3)));
      if (wasStopped(there)) return cut;
      if (!there.ok) {
        failed++;
        continue;
      }
    }
    const gone = await breakBlock(at, { allowWithoutHarvest: true });
    if (wasStopped(gone)) return cut;
    if (!gone.ok) {
      failed++;
      continue;
    }
    failed = 0;
    if (!VINES.test(name)) kinds.add(name);
    if (++cut % PICK_UP_EVERY === 0) await pickUp();
    await breathe();
  }
  looked.at = 0;
  if (cut > 0) {
    await pickUp();
    chatter(`Cleared ${cut} plant${cut === 1 ? "" : "s"} round my home.`, "clearing");
  }
  return cut;
}

/** Its shelter's entrance (where the clearing is centred), or null. */
function homeCentre(): Vec3 | null {
  const start = shelter()?.details?.["start"] as { x: number; y: number; z: number } | undefined;
  return start ? new Vec3(start.x, start.y, start.z) : null;
}

/**
 * Tree logs within the clearing round its home (what's loaded), nearest the
 * bot first. Not giant 2x2 trees nor tall jungle ones: never cut (owner), so
 * they don't keep the clearing "not done".
 */
export function treesNearHome(skip: Set<string> = new Set()): Vec3[] {
  const centre = homeCentre();
  if (!centre || !bot.entity) return [];
  const at = (p: Vec3) => bot.blockAt(p);
  const standing = new Set<string>();
  const checked = new Set<string>();
  const logs = rareNear(centre, CLEAR_RADIUS, statesOf(bot.registry.blocksArray.map((b) => b.name).filter((n) => catalog().isTreeLog(n))))
    .filter((p) => !skip.has(p.toString()) && !forbiddenAt(p));
  for (const p of logs) {
    if (checked.has(p.toString())) continue;
    const log = at(p);
    if (!log) continue;
    const trunk = findTrunk(log, at);
    // (what a run leaves alone as something built isn't a tree to clear: counted, the clearing was never done)
    const keep = leftStanding(trunk, at) || !isNaturalTree(trunk, at);
    for (const l of trunk) {
      checked.add(l.position.toString());
      if (keep) standing.add(l.position.toString());
    }
  }
  return logs.filter((p) => !standing.has(p.toString())).sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position));
}

/** Fells the trees round its home, a run at a time. ok when none are left. */
export async function clearAroundHome(): Promise<ActionResult> {
  if (!homeCentre()) return fail("not_found", "no shelter to clear round yet");
  const skip = new Set<string>();
  let felled = 0;
  for (let n = 0; n < TREES_PER_RUN; n++) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    const next = treesNearHome(skip)[0];
    if (!next) break;
    const at = (p: Vec3) => bot.blockAt(p);
    const log = at(next);
    if (!log) break;
    const trunk = findTrunk(log, at);
    // Logs with no leaves round their top are something built: left alone
    if (!isNaturalTree(trunk, at)) {
      for (const l of trunk) skip.add(l.position.toString());
      continue;
    }
    if (!(await overGround(() => goToPosition(next.x, next.y, next.z, 2)))) {
      for (const l of trunk) skip.add(l.position.toString());
      continue;
    }
    if (!(await overGround(() => fellTree(trunk)))) return fail("aborted", "stopped");
    await takeDownScaffolding();
    await overGround(() => pickupNearbyItems(bot));
    felled++;
    // A log it couldn't break stays: never the same tree again this run
    for (const l of trunk) skip.add(l.position.toString());
  }
  if (felled > 0) chatter(`Cut down ${felled} tree${felled === 1 ? "" : "s"} round my home (no shade for mobs to hide in).`, "clearing");
  // Its logs piling up: charcoal in its home furnace for torches, and torches
  // made (owner, 2026-11-28: "after the clearing chore, if there's a lot of
  // wood, make charcoal: we need a lot of torches")
  if (felled > 0 && !isCommandCancelled()) {
    try {
      await (await import("./workshop")).workshop();
    } catch (error) {
      console.log(`Clearing: the workshop failed: ${(error as Error).message}`);
    }
  }
  const plants = await clearGrowth();
  if (isCommandCancelled()) return fail("aborted", "stopped");
  const left = treesNearHome().length;
  if (left >= CLEARED_BELOW) return fail("not_found", `${left} logs of trees round my home still standing`);
  const growing = growthNearHome(false).length;
  return growing < CLEARED_BELOW ? ok() : plants > 0 ? fail("partial", `${growing} plants round my home still to clear`) : fail("not_found", `${growing} plants round my home I can't get to`);
}
