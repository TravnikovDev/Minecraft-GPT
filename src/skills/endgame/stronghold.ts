// Path: src/skills/endgame/stronghold.ts
// The stronghold (Phase 9): an eye of ender thrown flies toward it, so two
// throws from spots far apart cross over it (geometry.triangulate). Near it
// an eye goes down instead of on. Then it digs down and looks for the
// portal room's frame (or follows the stronghold's stone bricks to it),
// fills each empty frame block with an eye, and steps into the End.

import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import type { Block } from "prismarine-block";
import { bot } from "../../core/body";
import { isCommandCancelled } from "../../core/commandContext";
import { equipItem, goTo, knownBlock, lookToward, useBlock, useHeldItem } from "../../core/primitives";
import { fail, ok, type ActionResult } from "../../core/result";
import { findStates, rareNear, statesOf } from "../../core/chunks";
import { isProtected, setStepRule, walkingRules } from "../../core/movements";
import { pathing } from "../../core/plugins";
import { isAnyReflexActive } from "../../core/reflexes";
import { canSee, type SightWorld } from "../../actions/sight";
import { underRock } from "../../core/underRock";
import { report } from "../../core/narrator";
import { STOP_COLLECTING } from "../../core/limits";
import { triangulate } from "./geometry";
import { count, dimensionNow, endgame, goToDimension, noteEndgame, waitForDimension } from "./state";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

type Throw = { from: Vec3; dir: { x: number; z: number }; down: boolean };

/** Throws an eye of ender and watches it fly: where it went, and whether it went down (it's close). */
async function throwEye(): Promise<Throw | null> {
  if (count("ender_eye") === 0) return null;
  if (!(await equipItem("ender_eye")).ok) return null;
  const from = bot.entity.position.clone();
  await lookToward(bot.entity.yaw, 0.3);
  const before = new Set(Object.keys(bot.entities));
  useHeldItem();
  // Its flight: a new eye of ender entity near the bot
  let eye = null as ReturnType<typeof bot.nearestEntity>;
  for (let i = 0; i < 20 && !eye; i++) {
    await sleep(100);
    eye = bot.nearestEntity((e) => !before.has(String(e.id)) && /eye_of_ender|ender_eye/.test(e.name ?? "") && e.position.distanceTo(from) < 6);
  }
  if (!eye) return null;
  const first = eye.position.clone();
  let last = first;
  for (let i = 0; i < 15; i++) {
    await sleep(100);
    const now = bot.entities[eye.id];
    if (!now) break;
    last = now.position.clone();
  }
  const dir = { x: last.x - first.x, z: last.z - first.z };
  if (Math.hypot(dir.x, dir.z) < 0.2 && last.y >= first.y) return null; // didn't see it fly
  const bearing = { from, dir, down: last.y < first.y - 0.3 };
  await saveThrow(bearing);
  // The flying eye disappears before the item lands. A pickup while it is
  // still high in the air marks it as unreachable for the next minute.
  const { inBoat, rowToDrop } = await import("../../actions/boat");
  const afloat = inBoat();
  let sawDrop = false;
  const until = Date.now() + 6_000;
  while (!isCommandCancelled() && Date.now() < until) {
    await sleep(100);
    if (isCommandCancelled() || !bot.entity || afloat !== inBoat()) break;
    const drop = bot.nearestEntity((e) => e.name === "item" && !before.has(String(e.id)) &&
      e.getDroppedItem?.()?.name === "ender_eye" && e.position.distanceTo(from) <= 20);
    if (!drop) continue;
    sawDrop = true;
    const below = bot.blockAt(drop.position.offset(0, -0.25, 0).floored());
    // Item entities start with onGround true even while falling.
    if (below?.boundingBox !== "block" && below?.name !== "water") continue;
    if (afloat) {
      const start = drop.position.clone();
      await rowToDrop(drop);
      const remaining = bot.entities[drop.id]?.position;
      console.log(`Stronghold: floating eye at ${start}, now ${remaining ?? "gone"} with boat at ${bot.vehicle?.position ?? "shore"}.`);
    } else {
      const { collectDrops } = await import("../../actions/pickup");
      await collectDrops(20, { leave: (e) => e.id !== drop.id });
    }
    break;
  }
  if (!sawDrop) console.log("Stronghold: no dropped eye seen after the throw.");
  console.log(`Stronghold: eye from ${from.floored()}${afloat ? " by boat" : ""} went ${bearing.down ? "down" : "on"}, ${count("ender_eye")} eyes in the bag.`);
  return bearing;
}

/** Saves a throw (kept between tries: a retry goes on from it, eyes aren't wasted). */
async function saveThrow(t: Throw): Promise<void> {
  const throws = [...(endgame().throws ?? []), { x: t.from.x, z: t.from.z, dx: t.dir.x, dz: t.dir.z, down: t.down }].slice(-8);
  await noteEndgame({ throws });
}

/** Where the saved throws say the stronghold is: under a throw that went down, else where the last two cross. Pure over the throws. */
export function strongholdFromThrows(throws: { x: number; z: number; dx: number; dz: number; down: boolean }[]): { x: number; z: number; sure: boolean } | null {
  const down = [...throws].reverse().find((t) => t.down);
  if (down) return { x: down.x, z: down.z, sure: true };
  for (let i = throws.length - 1; i > 0; i--) {
    for (let j = i - 1; j >= 0; j--) {
      const a = throws[j]!;
      const b = throws[i]!;
      const at = triangulate({ x: a.x, z: a.z }, { x: a.dx, z: a.dz }, { x: b.x, z: b.z }, { x: b.dx, z: b.dz });
      if (at) return { ...at, sure: false };
    }
  }
  return null;
}

// How far it walks along an eye's way before it throws the next one
export const LEG = 250;
// Throws (each a walk of up to LEG) before it goes home and tries another day
const ROUNDS = 16;

/**
 * Where to throw from next, by the throws so far (as players do it): where
 * two crossed, else, once an eye has pointed back the way it came, between
 * the last two, else LEG further along the last one's way. Null with none
 * yet (it throws where it stands). Pure.
 */
export function nextThrowSpot(throws: { x: number; z: number; dx: number; dz: number; down: boolean }[]): { x: number; z: number } | null {
  const guess = strongholdFromThrows(throws);
  if (guess) return { x: guess.x, z: guess.z };
  const last = throws.at(-1);
  if (!last) return null;
  const prev = throws.at(-2);
  // It walked past it: it's between the two throws
  if (prev && prev.dx * last.dx + prev.dz * last.dz < 0) return { x: (prev.x + last.x) / 2, z: (prev.z + last.z) / 2 };
  const n = Math.hypot(last.dx, last.dz) || 1;
  return { x: last.x + (last.dx / n) * LEG, z: last.z + (last.dz / n) * LEG };
}

/**
 * Finds the stronghold's place on the map: an eye thrown, a walk of LEG the
 * way it flew and another throw, until two cross or one points back (then
 * where they say), and closer throws until one goes down. Saved as found
 * only when an eye went down over it.
 */
export async function locateStronghold(): Promise<ActionResult> {
  if (endgame().stronghold) return ok();
  const back = await goToDimension("overworld");
  if (!back.ok) return back;
  const { travelToResult, belowRim, climbToRim } = await import("../../actions/movement");
  for (let round = 0; round < ROUNDS && !isCommandCancelled(); round++) {
    const throws = endgame().throws ?? [];
    const guess = strongholdFromThrows(throws);
    if (guess?.sure) {
      const p = bot.entity.position.floored();
      await noteEndgame({ stronghold: { x: Math.round(guess.x), y: p.y, z: Math.round(guess.z) } });
      report(`My eye of ender went down: the stronghold is under ${Math.round(guess.x)}, ${Math.round(guess.z)}.`);
      return ok();
    }
    if (count("ender_eye") === 0) return fail("missing_items", "I've run out of eyes of ender to throw");
    const spot = nextThrowSpot(throws);
    if (spot) {
      let atSea = false;
      let measured = false;
      const went = await travelToResult(() => ({ x: spot.x, y: null, z: spot.z }), {
        range: 8,
        bridgeRavines: true,
        atSea: async () => {
          atSea = true;
          measured = Boolean(await throwEye());
        },
      });
      if (!went.ok) return went;
      if (atSea) {
        if (!measured) return fail("not_found", "I couldn't follow the eye from my boat");
        if (endgame().throws?.at(-1)?.down && bot.entity && !bot.vehicle) {
          const { x, y, z } = bot.entity.position.floored();
          await noteEndgame({ strongholdShore: { x, y, z } });
        }
        continue;
      }
    } else if (underRock(bot.entity.position)) {
      // The first bearing often starts at the chests in the shelter.
      const { shelterLayout } = await import("../../actions/building");
      const top = shelterLayout()?.start;
      if (top && Math.hypot(top.x - bot.entity.position.x, top.z - bot.entity.position.z) <= 64) {
        const out = await goTo(new pf.goals.GoalNear(top.x, top.y, top.z, 1));
        if (!out.ok) return out;
      }
    }
    if (isCommandCancelled() || !bot.entity) return fail("aborted", "stopped");
    if (belowRim(bot.entity.position)) {
      const last = throws.at(-1);
      const p = bot.entity.position;
      const ahead = { x: p.x + (last?.dx ?? 1), z: p.z + (last?.dz ?? 0) };
      if (!(await climbToRim(ahead, () => true, isCommandCancelled))) return fail("unreachable", "I need to get above ground to throw an eye of ender");
    }
    await throwEye();
  }
  return fail("not_found", "my eyes of ender haven't led me to the stronghold yet; I'll go on next time");
}

/** A frame block with its eye in. */
const hasEye = (f: Block): boolean => f.getProperties()["eye"] === true || f.getProperties()["eye"] === "true";

/** Walks to a spot; through the stronghold's walls (not terrain, so walks never dig them) by tunnelling. */
async function reach(p: Vec3, range: number): Promise<boolean> {
  if ((await goTo(new pf.goals.GoalNear(p.x, p.y, p.z, range))).ok) return true;
  const { tunnelTo } = await import("../../actions/digging");
  return tunnelTo(p.offset(0, 1, 0), "the End portal");
}

/** End portal frame blocks in sight. */
function framesInSight(range = 48): Block[] {
  const id = bot.registry.blocksByName["end_portal_frame"]?.id;
  if (id === undefined) return [];
  return bot.findBlocks({ matching: id, maxDistance: range, count: 16 }).map((p) => bot.blockAt(p)).filter((b): b is Block => b !== null);
}

/** Start far enough back from the landing for the stairs to pass under the water. */
async function startInland(shore: Vec3, target: Vec3): Promise<ActionResult> {
  const { directionToward, tunnelBlocked, wetStrongholdColumn } = await import("../../actions/digging");
  const { isNatural } = await import("../../core/movements");
  const { waitForReflexes } = await import("../../core/reflexes");
  const { breathe } = await import("../../core/chunks");
  const toward = (p: Vec3): Vec3 => {
    const d = directionToward(target.x - p.x, target.z - p.z);
    return new Vec3(d === "east" ? 1 : d === "west" ? -1 : 0, 0, d === "south" ? 1 : d === "north" ? -1 : 0);
  };
  const clear = (p: Vec3): boolean => {
    const step = toward(p);
    // A high bank can put the seabed well beyond the first few steps.
    // Check all four blocks dug by digDiagonalTunnel down to the first landing.
    const depth = p.y - descentLevels[0]!;
    if (depth < 2) return false;
    for (let i = 0; i <= depth; i++) {
      const feet = p.offset(step.x * i, -i, step.z * i);
      const floor = bot.blockAt(feet.offset(0, -1, 0));
      if (floor?.boundingBox !== "block" || !isNatural(floor.name) || floor.name.endsWith("_leaves")) return false;
      if (wetStrongholdColumn(feet) || wetStrongholdColumn(feet.offset(0, 2, 0))) return false;
      for (let h = 0; h <= 3; h++) if (tunnelBlocked(feet.offset(0, h, 0))) return false;
    }
    return true;
  };
  const step = toward(shore);
  let tries = 0;
  for (const back of [20, 26, 32, 40, 48, 14]) {
    for (const side of [0, 5, -5, 10, -10, 16, -16]) {
      await breathe();
      await waitForReflexes(isCommandCancelled);
      if (isCommandCancelled() || !bot.entity) return fail("aborted", "stopped");
      const column = shore.offset(-step.x * back + step.z * side, 0, -step.z * back - step.x * side);
      for (let dy = 12; dy >= -1; dy--) {
        const p = column.offset(0, dy, 0);
        if (bot.blockAt(p)?.boundingBox !== "empty" || bot.blockAt(p.offset(0, 1, 0))?.boundingBox !== "empty" || !clear(p)) continue;
        const walk = await goTo(new pf.goals.GoalBlock(p.x, p.y, p.z));
        await waitForReflexes(isCommandCancelled);
        if (isCommandCancelled() || !bot.entity) return fail("aborted", "stopped");
        if (walk.ok && bot.entity.position.floored().equals(p) && clear(p)) return ok();
        if (++tries >= 3) return fail("unreachable", "I couldn't reach a dry start for the stronghold stairs");
        break;
      }
    }
  }
  return fail("unreachable", "I couldn't find a dry start for the stronghold stairs");
}

/** The stronghold descent belongs to the expedition, even below the home mine entrance. */
export function inStrongholdApproach(returning = false): boolean {
  const { stronghold: target, strongholdShore: shore, endPortal } = endgame();
  if (Boolean(endPortal) !== returning) return false;
  const p = bot.entity?.position;
  if (!String(bot.game?.dimension ?? "overworld").endsWith("overworld") || !p || !target) return false;
  if (!shore) {
    // On land the last eye marks the surface. The room can be well
    // off to one side, and the stairs can extend past the eye.
    if (!returning || !endPortal) return false;
    const near = (at: { x: number; z: number }) => Math.hypot(at.x - p.x, at.z - p.z) <= 64;
    return (near(target) || near(endPortal)) && underRock(p);
  }
  if (p.y >= shore.y - 3) return false;
  const via = Math.hypot(target.x - p.x, target.z - p.z) + Math.hypot(shore.x - p.x, shore.z - p.z);
  if (via >= Math.abs(target.x - shore.x) + Math.abs(target.z - shore.z) + 80) return false;
  if (underRock(p) || (returning && p.y <= descentLevels[0]! + 5)) return true;
  // A low passage under the seabed can have just one block of roof.
  const feet = p.floored();
  return feet.y <= descentLevels[0]! && [0, 1].every((h) => /^(air|cave_air|torch|wall_torch)$/.test(knownBlock(feet.offset(0, h, 0))?.name ?? "")) &&
    [-1, 2].every((h) => knownBlock(feet.offset(0, h, 0))?.boundingBox === "block");
}

// The nearest few hundred stone bricks can all belong to the same wall.
// Check the rooms in the loaded stronghold, one chunk at a time. A partial
// frame at the edge of the loaded area doesn't tell us where the middle is.
async function portalRing(target: Vec3): Promise<Vec3 | null> {
  const connection = bot;
  const found = await findStates(target, 8, statesOf(["end_portal_frame"]), () => bot === connection && !isCommandCancelled());
  if (!found) return null;
  const cells = new Set(found.map(({ at }) => at.toString()));
  for (const { at } of found) {
    const middle = at.offset(0, 0, 2);
    if ([-1, 0, 1].every((i) => [-2, 2].every((j) =>
      cells.has(middle.offset(i, 0, j).toString()) && cells.has(middle.offset(j, 0, i).toString())))) return middle;
  }
  return null;
}

const masonry = ["stone_bricks", "cracked_stone_bricks", "mossy_stone_bricks"];

async function walkByRoom(center: Vec3, goal: Vec3 | pf.goals.Goal, climbing = false, stopWhen?: () => boolean, allowHandDig = false): Promise<ActionResult> {
  const offRing = (p: Vec3) => Math.max(Math.abs(p.x - center.x), Math.abs(p.z - center.z)) > 2;
  // Ordinary walks cannot cross even one brick. For this walk only, let
  // the pathfinder open plain walls below ground near the ring. Keep the
  // usual liquid, falling block and protection checks on each dig.
  const rules = walkingRules(bot);
  const blocksCantBreak = new Set(rules.blocksCantBreak);
  for (const name of masonry) {
    const id = bot.registry.blocksByName[name]?.id;
    if (id !== undefined) blocksCantBreak.delete(id);
  }
  const exclusionAreasBreak: typeof rules.exclusionAreasBreak = [...rules.exclusionAreasBreak];
  exclusionAreasBreak.push((b) => masonry.includes(b.name) &&
    (b.position.distanceTo(center) > 64 || !offRing(b.position) || b.skyLight > 0 || isProtected(b.position) || isAnyReflexActive()) ? 10000 : 0);
  const exclusionAreasStep: typeof rules.exclusionAreasStep = [...rules.exclusionAreasStep];
  exclusionAreasStep.push((b) => b.name === "end_portal" || (b.position && !offRing(b.position) && Math.abs(b.position.y - center.y) < 4) ? 10000 : 0);
  return pathing.withRules({ blocksCantBreak, exclusionAreasBreak, exclusionAreasStep, digCost: climbing ? 1 : 0.15, allow1by1towers: climbing || rules.allow1by1towers }, () =>
    goTo(goal instanceof Vec3 ? new pf.goals.GoalBlock(goal.x, goal.y, goal.z) : goal, { timeoutMs: 90_000, stopWhen, allowHandDig }));
}

const descentLevels = [40, 25, 10, -5, -20];

// The last leg of each tunnel runs along Z on the Eye's X coordinate.
// Look for its open floor, not the rock at the estimated destination.
function landingOnLine(x: number, y: number, z: number): Vec3 | null {
  const open = (p: Vec3) => /^(air|cave_air|torch|wall_torch)$/.test(bot.blockAt(p)?.name ?? "");
  for (let i = 0; i <= 16; i++) for (const dz of [i, -i]) {
    const p = new Vec3(x, y, z + dz);
    if (!open(p) || !open(p.offset(0, 1, 0))) continue;
    const floor = bot.blockAt(p.offset(0, -1, 0));
    if (floor?.boundingBox === "block" && !/magma|cactus|campfire|portal|dripstone|powder_snow/.test(floor.name)) return p;
  }
  return null;
}

// A return with no tools can end at a gap where the descent was a drop.
// Use the blocks in the bag on this climb only, including clay packed by hand.
async function climbWithoutPick(center: Vec3, goal: Vec3, stop: () => boolean): Promise<boolean> {
  let start = bot.entity.position.floored();
  if (stop() || goal.y <= start.y || goal.y > descentLevels[0]! || start.distanceTo(goal) > 48) return false;
  const clay = bot.registry.itemsByName["clay"]?.id;
  const blocks = Math.floor(count("clay_ball") / 4);
  if (clay !== undefined && blocks > 0) {
    const { acquire } = await import("../acquire");
    const { liveWorld } = await import("../world");
    await acquire("clay", count("clay") + blocks, { ...liveWorld, sources: [] });
    if (stop()) return false;
  }
  const scafoldingBlocks = [...walkingRules(bot).scafoldingBlocks];
  if (clay !== undefined && count("clay") && !scafoldingBlocks.includes(clay)) scafoldingBlocks.push(clay);
  const withoutDigging = (to: Vec3) => pathing.withRules({ canDig: false, scafoldingBlocks }, () =>
    walkByRoom(center, to, true, stop));
  // Try filling the gap first. A break exclusion alone permits mining
  // our own scaffolding, including the step just placed underfoot.
  if (bot.inventory.items().some((item) => scafoldingBlocks.includes(item.type))) {
    const step = await withoutDigging(goal);
    if (stop()) return false;
    if (step.ok && bot.entity.position.floored().equals(goal)) return true;
  }
  start = bot.entity.position.floored();
  let lowest = start.y;
  const { diggingOnly } = await import("../../core/movements");
  // Only clear natural obstructions beside the stair. Leave the floor,
  // the stronghold walls and the roof over the long passage intact.
  const alongStair = ({ x, y, z }: { x: number; y: number; z: number }) =>
    y >= lowest && y <= goal.y + 1 && Math.abs(x - goal.x) <= 4 && Math.abs(z - goal.z) <= 16 &&
    /^(stone|deepslate|andesite|granite|diorite|tuff|dirt|clay)$/.test(knownBlock(new Vec3(x, y, z))?.name ?? "");
  const clearTo = (to: Vec3) => pathing.withRules({ scafoldingBlocks }, () =>
    diggingOnly(alongStair, () => walkByRoom(center, to, true, stop, true)));
  // A short pillar above or beside the tunnel can leave the bot under a low
  // ceiling. Regain the lower landing before planning the full climb.
  const lower = descentLevels.find((y) => y < goal.y);
  if (lower !== undefined && start.y > lower && start.y <= lower + 4) {
    const foot = landingOnLine(goal.x, lower, goal.z);
    if (foot && foot.distanceTo(start) <= 16) {
      console.log(`Stronghold: rejoining the stair from ${start} at ${foot}.`);
      lowest = lower;
      let back = await withoutDigging(foot);
      if (!back.ok && !stop()) back = await clearTo(foot);
      if (stop()) return false;
      start = bot.entity.position.floored();
      if (back.ok && start.equals(foot)) {
        const up = await withoutDigging(goal);
        if (stop()) return false;
        if (up.ok && bot.entity.position.floored().equals(goal)) return true;
      }
    }
  }
  if (stop()) return false;
  const result = await clearTo(goal);
  return !stop() && result.ok && bot.entity.position.floored().equals(goal);
}

/** Leave by the local stairs on land or by the passage to shore offshore. */
export async function backToShore(): Promise<boolean> {
  const { stronghold: target, strongholdShore: shore, endPortal } = endgame();
  if (!target || !endPortal) return false;
  const center = new Vec3(endPortal.x, endPortal.y, endPortal.z);
  const connection = bot;
  const stop = () => isCommandCancelled() || bot !== connection || !bot.entity || bot.health <= 0;
  if (!shore) {
    const { onTheLand } = await import("../../actions/movement");
    if (stop()) return false;
    // Picking up the eye can move the start of the stairs a few blocks.
    const range = 12;
    const surface = onTheLand(target.x, target.z, range);
    console.log(`Stronghold: climbing from ${bot.entity.position.floored()} to the surface by the last eye.`);
    const result = await walkByRoom(center, surface, true, stop);
    if (stop() || !result.ok) return false;
    const p = bot.entity.position.floored();
    return Math.hypot(p.x - target.x, p.z - target.z) <= range && !underRock(p);
  }
  const coast = new Vec3(shore.x, shore.y, shore.z);
  const { openPassageToLevel } = await import("../../actions/digging");
  const { breathe } = await import("../../core/chunks");
  const { placingOnly } = await import("../../core/movements");
  const { toolTier, TIER } = await import("../capabilities");
  const missingPick = () => toolTier("pickaxe") < TIER.wooden;
  const walkOpen = (goal: Vec3) => pathing.withRules({ canDig: false, scafoldingBlocks: [] }, () =>
    placingOnly(() => false, () => walkByRoom(center, goal, true, stop)));
  const walk = async (goal: Vec3, open = false) => {
    console.log(`Stronghold: returning from ${bot.entity.position.floored()} to ${goal} on the way to shore.`);
    if (open) return !stop() && (await walkOpen(goal)).ok;
    // A pick can wear out between two steps. Stop the walk before
    // making a replacement, then resume from the last step reached.
    for (let attempt = 0; attempt < 2 && !stop(); attempt++) {
      if (missingPick()) {
        // An empty-handed respawn can still use the stairs already dug.
        const along = await walkOpen(goal);
        if (stop()) return false;
        if (along.ok) return true;
        const { tunnelPick } = await import("../curriculum");
        const made = await tunnelPick();
        if (stop()) return false;
        if (!made.ok || missingPick()) return climbWithoutPick(center, goal, stop);
      }
      const result = await walkByRoom(center, goal, true, missingPick);
      if (stop()) return false;
      if (result.ok || !missingPick()) return result.ok;
    }
    return false;
  };
  // Work up to the long passage first. A cave or a fall can leave a
  // gap between the lowest landing and the stronghold itself.
  for (const y of [...descentLevels].reverse()) {
    if (stop()) return false;
    const p = bot.entity.position;
    if (y <= p.y || Math.hypot(p.x - target.x, p.z - target.z) > 64) continue;
    const landing = landingOnLine(target.x, y, target.z);
    if (landing && !(await walk(landing))) return false;
  }
  // Follow existing passages in loaded chunks, checking for the upper
  // passage where the descent changed levels short of the destination.
  for (let leg = 0; leg < 32; leg++) {
    await breathe();
    if (stop()) return false;
    const p = bot.entity.position.floored();
    if (p.distanceTo(coast) <= 48) return await walk(coast) && !underRock(bot.entity.position);
    const upper = descentLevels[0]!;
    if (p.y < upper && Math.abs(p.x - target.x) <= 16) {
      const landing = landingOnLine(target.x, upper, p.z);
      if (landing && landing.distanceTo(p) <= 24) {
        if (!(await walk(landing))) return false;
        continue;
      }
    }
    // A detour around water can end several steps above the passage.
    // Aim for the passage height even when standing on a ledge.
    const path = await openPassageToLevel(p, new Vec3(coast.x, upper, coast.z), stop, true);
    if (stop()) return false;
    if (path.length) {
      let reached = true;
      for (let i = 0; i < Math.min(48, path.length); i += 8) {
        if (stop()) return false;
        if (!(await walk(path[Math.min(i + 7, path.length - 1)]!, true))) {
          reached = false;
          break;
        }
      }
      if (reached) continue;
    }
    // A broken stair can disconnect the two ends. Rejoin a nearby
    // open stretch on the shore side before looking for a longer walk.
    const here = bot.entity.position.floored();
    const west = Math.sign(coast.x - here.x);
    let landing: Vec3 | null = null;
    if (Math.abs(here.y - upper) <= 6 && Math.abs(here.x - coast.x) > 24) {
      for (let step = 6; step <= 32 && !landing; step++) {
        const x = here.x + step * west;
        const at = landingOnLine(x, upper, coast.z);
        if (at && [1, 2].every((dx) => landingOnLine(x + dx * west, upper, at.z)?.z === at.z)) landing = at;
      }
    }
    if (!landing || !(await walk(landing))) return false;
  }
  return false;
}

// Approach the stairs from the side. The middle of the ring is over lava
// and an open portal must never be a shortcut through the room.
async function approachRoom(center: Vec3): Promise<ActionResult> {
  const spawner = rareNear(center, 8, statesOf(["spawner"])).find((p) =>
    (p.x === center.x || p.z === center.z) && p.distanceTo(center) >= 3);
  const focus = spawner ?? center;
  const marker = spawner ? bot.blockAt(spawner) : bot.blockAt(center.offset(0, 0, -2));
  if (!marker) return fail("not_found", "the portal room isn't loaded");
  const world = bot.world as unknown as SightWorld;
  const clear = (p: Vec3) => /^(air|cave_air)$/.test(bot.blockAt(p)?.name ?? "");
  const offRing = (p: Vec3) => Math.max(Math.abs(p.x - center.x), Math.abs(p.z - center.z)) > 2;
  const places: Vec3[] = [];
  for (let x = -4; x <= 4; x++) for (let z = -4; z <= 4; z++) for (let y = -3; y <= 1; y++) {
    const p = focus.offset(x, y, z);
    if (!offRing(p) || !masonry.includes(bot.blockAt(p.offset(0, -1, 0))?.name ?? "") || !clear(p) || !clear(p.offset(0, 1, 0))) continue;
    if (canSee(world, p.offset(0.5, 1.62, 0.5), marker, spawner ? 4 : 8)) places.push(p);
  }
  const inSight = () => canSee(world, bot.entity.position.offset(0, 1.62, 0), marker, spawner ? 4 : 8);
  // A fight can move it away from the stairs while the dig is on hold.
  for (let attempt = 0; attempt < 3; attempt++) {
    if (isCommandCancelled() || !bot.entity) return fail("aborted", "stopped");
    if (!inSight()) {
      const from = bot.entity.position;
      const goal = places.sort((a, b) => a.distanceTo(from) - b.distanceTo(from))[0];
      if (!goal) return fail("unreachable", "I can't see dry footing by the portal stairs");
      console.log(`Stronghold: complete frame around ${center}, walking to ${goal} by ${marker.name} at ${focus}.`);
      const distance = from.distanceTo(goal);
      const walk = await walkByRoom(center, goal);
      if (isCommandCancelled() || !bot.entity) return fail("aborted", "stopped");
      if (!inSight()) {
        if (!walk.ok && walk.reason === "interrupted") continue;
        // A long descent through deepslate can use a whole walk while
        // still getting closer. Recheck the dry steps from the new level.
        if (!walk.ok && walk.reason === "timeout" && walk.detail.startsWith("walking took longer than ") &&
            bot.entity.position.distanceTo(goal) <= distance - 1 && attempt < 2) continue;
        return walk.ok ? fail("unreachable", "the portal stairs are still behind a wall") : walk;
      }
    }
    if (!spawner) return ok();
    const block = bot.blockAt(spawner);
    if (!block) return fail("unknown_block", "the portal stairs aren't loaded");
    if (block.name !== "spawner") return ok();
    const { breakBlock } = await import("../../core/primitives");
    const broken = await breakBlock(spawner, { allowWithoutHarvest: true });
    if (broken.ok) {
      report("Broke the silverfish spawner in the End portal room.");
      return ok();
    }
    if (broken.reason !== "out_of_reach" && broken.reason !== "interrupted") return broken;
  }
  return fail("interrupted", "I couldn't stay in reach of the portal stairs");
}

/** Digs down at the stronghold's spot and follows its stone bricks until the portal frame is in sight. */
export async function findPortalRoom(): Promise<ActionResult> {
  if (endgame().endPortal) return ok();
  return followApproach();
}

async function followApproach(): Promise<ActionResult> {
  const e = endgame();
  if (!e.stronghold) return fail("not_found", "I don't know where the stronghold is yet");
  const s = e.stronghold;
  const { tunnelTo } = await import("../../actions/digging");
  const target = new Vec3(s.x, s.y, s.z);
  const shore = e.strongholdShore;
  const approach = shore ?? s;
  const distance = (p: { x: number; z: number }): number => Math.hypot(p.x - bot.entity.position.x, p.z - bot.entity.position.z);
  // A retry can start at home. Walk back before digging, unless already
  // partway through the tunnel from shore.
  const below = inStrongholdApproach(Boolean(e.endPortal));
  if (e.endPortal && distance(e.endPortal) <= 48 && bot.entity.position.y <= e.endPortal.y + 32)
    return approachRoom(new Vec3(e.endPortal.x, e.endPortal.y, e.endPortal.z));
  if (!below && (distance(target) > 48 || (shore && bot.entity.position.y >= shore.y - 3))) {
    if (distance(approach) > 16) {
      const { travelToResult } = await import("../../actions/movement");
      const walk = await travelToResult(() => ({ x: approach.x, y: null, z: approach.z }), { range: 8, bridgeRavines: true });
      if (!walk.ok) return walk;
    }
    if (shore) {
      const start = await startInland(new Vec3(shore.x, shore.y, shore.z), target);
      if (!start.ok) return start;
    }
  }
  // Strongholds lie deep: down in steps, looking around at each
  for (const y of descentLevels) {
    if (isCommandCancelled() || !bot.entity || framesInSight().length > 0) break;
    // A side trip below the approach is no sign the descent at the
    // stronghold has begun. Regain the open tunnel before going deeper.
    const resume = y === 40 && below && distance(target) > 48;
    if ((resume || bot.entity.position.y > y) && !(await tunnelTo(new Vec3(s.x, y, s.z), "stronghold", { aroundWater: true, levels: descentLevels }))) break;
  }
  if (isCommandCancelled() || !bot.entity) return fail("aborted", "stopped");
  if (distance(target) > 48 && !framesInSight().length) return fail("unreachable", "my tunnel hasn't reached the stronghold yet");
  if (e.endPortal) return approachRoom(new Vec3(e.endPortal.x, e.endPortal.y, e.endPortal.z));
  const c = await portalRing(target);
  if (isCommandCancelled() || !bot.entity) return fail("aborted", "stopped");
  if (!c) return fail("not_found", "there is no complete portal frame in the loaded stronghold");
  const arrived = await approachRoom(c);
  if (!arrived.ok) return arrived;
  const frames = framesInSight(16).filter((f) => f.position.y === c.y && f.position.distanceTo(c) <= 3);
  if (frames.length !== 12) return fail("not_found", "I couldn't confirm all twelve frames from the room");
  await noteEndgame({ endPortal: { x: c.x, y: frames[0]!.position.y, z: c.z }, framesFilled: frames.filter(hasEye).length });
  report(`Found the End portal room at ${c.x}, ${frames[0]!.position.y}, ${c.z}!`);
  return ok();
}

/**
 * The portal room's silverfish spawner broken (every portal room has one,
 * on its stairs): it would fill the room with silverfish while it works
 * there and each time it comes back.
 */
async function breakSilverfishSpawner(room: Vec3): Promise<void> {
  const id = bot.registry.blocksByName["spawner"]?.id;
  if (id === undefined) return;
  const spawner = bot.findBlocks({ matching: id, maxDistance: 24, count: 4 }).find((p) => p.distanceTo(room) <= 16);
  if (!spawner) return;
  if (!(await reach(spawner, 3))) return;
  const { breakBlock } = await import("../../core/primitives");
  const broken = await breakBlock(spawner, { allowWithoutHarvest: true });
  if (broken.ok) report("Broke the silverfish spawner in the End portal room.");
  else console.log(`Stronghold: couldn't break the silverfish spawner at ${spawner} (${broken.detail}).`);
}

/** The original descent stays in use until the tunnel has passed its round trip. */
export async function toPortalRoom(): Promise<ActionResult> {
  const c = endgame().endPortal;
  if (!c) return fail("not_found", "I haven't found the End portal yet");
  const back = await goToDimension("overworld");
  if (!back.ok) return back;
  if (!endgame().shortcut?.verified) return followApproach();
  if (bot.entity.position.distanceTo(new Vec3(c.x, c.y, c.z)) > 48) {
    const trip = await (await import("./shortcut")).toStrongholdByTunnel();
    if (!trip.ok) return trip;
  }
  // Close enough when the frame is in sight (the room's lava and stairs can keep it a few blocks off the middle)
  if ((await reach(new Vec3(c.x, c.y, c.z), 4)) || framesInSight(12).length > 0) return ok();
  return fail("unreachable", "I couldn't get to the End portal room");
}

function ring(c: Vec3): Block[] {
  return framesInSight(16).filter(
    ({ position: p }) =>
      p.y === c.y && Math.max(Math.abs(p.x - c.x), Math.abs(p.z - c.z)) === 2 && Math.min(Math.abs(p.x - c.x), Math.abs(p.z - c.z)) <= 1,
  );
}

export async function secureFrame(): Promise<ActionResult> {
  const p = endgame().endPortal;
  if (!p || dimensionNow() !== "overworld") return fail("not_ready", "no portal room here");
  const c = new Vec3(p.x, p.y, p.z);
  if (ring(c).length !== 12) return fail("not_found", "I can't confirm all twelve frames");
  await breakSilverfishSpawner(c);
  if (isCommandCancelled() || rareNear(c, 8, statesOf(["spawner"])).length)
    return fail("refused", "I can't confirm the portal room is clear of spawners");
  return (await import("./portalLava")).removeRoomLava(c);
}

/** Only approach from outside the ring. Inspect each socket again after using an eye. */
async function lightEndPortal(c: Vec3): Promise<ActionResult> {
  const frames = ring(c);
  if (frames.length !== 12) return fail("not_found", "I can't confirm the frame");
  const empty = frames.filter((f) => !hasEye(f));
  await noteEndgame({ framesFilled: frames.length - empty.length });
  if (empty.length > count("ender_eye")) return fail("missing_items", "not enough eyes for the frame");
  for (const frame of empty) {
    if (isCommandCancelled() || dimensionNow() !== "overworld") return fail("aborted", "stopped");
    const p = frame.position;
    const world = bot.world as unknown as SightWorld;
    const visible = () => canSee(world, bot.entity.position.offset(0, 1.62, 0), frame, 4);
    // A patch of lava may occupy the nearest cell. Work from any dry
    // step on this side with a clear view of the socket.
    if (!visible()) {
      const dx = Math.abs(p.x - c.x) === 2 ? Math.sign(p.x - c.x) : 0;
      const dz = Math.abs(p.z - c.z) === 2 ? Math.sign(p.z - c.z) : 0;
      const spots: Vec3[] = [];
      for (const r of [3, 4])
        for (const d of [0, 1, -1, 2, -2])
          for (const h of [0, -1, -2, 1]) {
            const q = c.offset(dx * r - dz * d, h, dz * r + dx * d);
            if (
              knownBlock(q.offset(0, -1, 0))?.boundingBox === "block" &&
              [q, q.offset(0, 1, 0)].every((b) => /^(air|cave_air)$/.test(knownBlock(b)?.name ?? "")) &&
              canSee(world, q.offset(0.5, 1.62, 0.5), frame, 4)
            )
              spots.push(q);
          }
      for (const q of spots.sort((a, b) => a.distanceTo(p) - b.distanceTo(p)).slice(0, 3)) {
        if (isCommandCancelled() || visible()) break;
        await walkByRoom(c, q);
      }
      if (isCommandCancelled() || !visible()) return fail("unreachable", "no safe step beside the frame");
    }
    const live = knownBlock(p);
    if (live?.name !== "end_portal_frame") return fail("not_found", "the frame changed");
    if (hasEye(live)) continue;
    if (!(await equipItem("ender_eye")).ok || isCommandCancelled() || !(await useBlock(live)).ok)
      return fail("partial", "I couldn't fill this socket");
    await sleep(350);
    const after = ring(c);
    if (after.length !== 12 || !after.some((b) => b.position.equals(p) && hasEye(b))) return fail("partial", "the eye isn't in place");
    await noteEndgame({ framesFilled: after.filter(hasEye).length });
  }
  if (knownBlock(c)?.name !== "end_portal") return fail("refused", "the portal didn't open");
  await noteEndPortalOpen();
  return ok();
}

/** Remembers that the End portal is open: it stays open, so this is asked of memory from then on, wherever it stands. */
export async function noteEndPortalOpen(): Promise<void> {
  if (endgame().endPortalOpened) return;
  await noteEndgame({ endPortalOpened: Date.now() });
  report("The End portal is open!");
}

/** True when the End portal is open (remembered, or seen from where it stands). */
export function endPortalOpen(): boolean {
  if (endgame().endVisited || endgame().endPortalOpened) return true;
  const portalId = bot.registry.blocksByName["end_portal"]?.id;
  const c = endgame().endPortal;
  if (!c || portalId === undefined || !bot.entity) return false;
  if (bot.entity.position.distanceTo(new Vec3(c.x, c.y, c.z)) > 48) return false;
  return bot.findBlock({ matching: portalId, maxDistance: 48 }) !== null;
}

// The trip needs more health and food than would trigger an ordinary meal.
async function recoverForPortal(): Promise<ActionResult> {
  const connection = bot;
  const { minFood, minHealth } = STOP_COLLECTING.dragon;
  const { eatToHeal } = await import("../../actions/upkeep");
  const { holdPosition } = await import("../../managers/stuckWatch");
  const until = Date.now() + 30_000;
  const resting = bot.food < minFood || bot.health < minHealth;
  if (resting) console.log(`Portal trip: resting at home (health ${bot.health}, food ${bot.food}).`);
  for (;;) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    if (bot !== connection || !bot.entity || !(bot.health > 0) || isAnyReflexActive())
      return fail("interrupted", "I couldn't rest before the portal trip");
    if (bot.food >= minFood && bot.health >= minHealth) {
      if (resting) console.log(`Portal trip: recovered (health ${bot.health}, food ${bot.food}).`);
      return ok();
    }
    if (Date.now() >= until) return fail("timeout", "I still need to recover before the portal trip");
    holdPosition();
    if (bot.food < minFood && !await eatToHeal())
      return fail("missing_items", "I need a meal before the portal trip");
    await sleep(500);
  }
}

/** Light the frame from outside and retrace the checked route, even
 * when a socket needs another visit. Entry is a separate departure. */
export async function openPortalAndReturn(): Promise<ActionResult> {
  const { endPortal, shortcut, lightingTrip } = endgame();
  if (!endPortal || !shortcut?.verified) return fail("not_ready", "I need the checked stronghold route");
  const { nearBase } = await import("./strongholdBase");
  const { homeByShortcut, toStrongholdByTunnel } = await import("./shortcut");
  const c = new Vec3(endPortal.x, endPortal.y, endPortal.z);
  if (!nearBase() && dimensionNow() === "overworld") {
    if (lightingTrip) await noteEndgame({ lightingTrip: undefined });
    if (endgame().endPortalOpened && endgame().portalDry) return ok();
    const home = await (await import("../choreTurns")).comeHome();
    if (!home.ok) return home;
    const { need, crossingStone } = await import("./dragonPrep");
    const { eyesWanted, packEyes } = await import("./milestones");
    const { whilePacking } = await import("../../actions/overflow");
    const packed = await whilePacking(/^(cobblestone|cobbled_deepslate|ender_eye|golden_helmet|flint_and_steel|shield|diamond_.*)$/, async () => {
      await (await import("../tripGear")).packMeals();
      for (const name of ["golden_helmet", "flint_and_steel", "diamond_sword"]) {
        const got = await need(name);
        if (!got.ok) return got;
      }
      const stone = await crossingStone(STOP_COLLECTING.dragon.portalStone);
      if (!stone.ok) return stone;
      await packEyes(eyesWanted());
      if (count("ender_eye") < eyesWanted()) return fail("missing_items", "I need the remaining eyes for the frame", "ender_eye");
      return recoverForPortal();
    });
    if (!packed.ok) return packed;
    if (isCommandCancelled()) return fail("aborted", "stopped");
    await noteEndgame({ lightingTrip: "out" });
    const trip = await toStrongholdByTunnel();
    if (!trip.ok) return trip;
  }
  let result = endgame().endPortalOpened && endgame().portalDry ? ok() : fail("partial", "I need another trip to the frame");
  setStepRule("outsideFrame", ({ position: p }) => dimensionNow() !== "overworld" ||
    Math.abs(p.y - c.y) > 4 || Math.max(Math.abs(p.x - c.x), Math.abs(p.z - c.z)) > 2);
  try {
    if (nearBase() && lightingTrip !== "return" && !result.ok && !isCommandCancelled()) {
      const room = await secureFrame();
      result = room.ok ? await lightEndPortal(c) : room;
    }
    if (isCommandCancelled()) return fail("aborted", "stopped");
    await noteEndgame({ lightingTrip: "return" });
    const back = await homeByShortcut();
    if (!back.ok) return back;
    await noteEndgame({ lightingTrip: undefined });
    return result;
  } finally {
    setStepRule("outsideFrame", null);
  }
}

/** Repack at home. Neither opening nor stepping in follows from a saved gear check alone. */
export async function departForEnd(): Promise<ActionResult> {
  const { departureEnabled, returningForArmor } = await import("./expedition");
  const { dragonKitReady, dragonEnchantingDone, prepareDragonKit, prepareEndRecovery } = await import("./dragonPrep");
  const { tableInLibrary } = await import("../../building/library");
  const { nearBase, setDepartureSpawn, takeRescueKit, rescueReady } = await import("./strongholdBase");
  const { homeFromExpedition, toStrongholdByTunnel } = await import("./shortcut");
  const { droppedEndArmor, getLastDeath } = await import("../../actions/recovery");
  const p = endgame().endPortal;
  if (!departureEnabled() || !p || !endgame().shortcut?.verified || !endgame().strongholdBase?.ready ||
      !endgame().endPortalOpened || endgame().dragonDefeated || dimensionNow() === "the_end")
    return fail("not_ready", "I need an enabled expedition, checked route and recovery room");
  const repack = async (): Promise<ActionResult> => {
    if (isCommandCancelled()) return fail("aborted","stopped before returning");
    await noteEndgame({ expedition: "repack" });
    const back = await homeFromExpedition();
    if (!back.ok) return back;
    await noteEndgame({ expedition: undefined });
    return fail("partial", "back at the village to repack for the End");
  };
  if (dimensionNow() === "the_nether" || (endgame().expedition === "repack" && !returningForArmor())) return repack();
  const c = new Vec3(p.x, p.y, p.z);
  const base = endgame().strongholdBase!;
  // Recheck after packing and after the gold helmet comes off at the far gate.
  // A return for dropped gear must never wait for another round of enchanting.
  const canEnter = () => Boolean(endgame().endVisited || (endgame().scavenging?.done && tableInLibrary() && dragonEnchantingDone()));
  // A reconnect on the original stair can put the bot outside
  // the frame scan. Return to the doorway without crossing the ring.
  if (endgame().expedition === "out" && endgame().endVisited && dimensionNow() === "overworld" &&
      bot.entity.position.distanceTo(c) > 14 && inStrongholdApproach(true)) {
    const { door, inward } = base;
    const outside = new Vec3(door.x - inward.x, door.y, door.z - inward.z);
    const back = await walkByRoom(c, outside, true);
    if (!back.ok) return back;
    if (isCommandCancelled()) return fail("aborted", "stopped before reaching the recovery room");
    if (!nearBase()) return fail("partial", "still returning to the recovery room");
  }
  if (!nearBase()) {
    if (endgame().expedition) await noteEndgame({ expedition: undefined });
    const retry = returningForArmor();
    if (retry) report("I'm leaving spare gear here and going back for my armour in the End.");
    const got = retry ? await prepareEndRecovery() : await prepareDragonKit(true);
    if (!got.ok) return got;
    if (!canEnter()) return fail("not_ready", "I still need to check my gear at the library before leaving for the End");
    if (isCommandCancelled()) return fail("aborted","stopped packing");
    if (retry) {
      const rested = await recoverForPortal();
      if (!rested.ok) return rested;
    }
    await noteEndgame({ expedition: "out" });
    const trip = await toStrongholdByTunnel();
    if (!trip.ok) return trip;
  }
  await (await import("../../actions/armor")).wearBestArmor();
  const kit = STOP_COLLECTING.dragon;
  const death = getLastDeath();
  const direct = returningForArmor();
  const rescue = direct || (!dragonKitReady() && !!endgame().endShelter && droppedEndArmor(death));
  if (rescue && !direct && !(await takeRescueKit())) return repack();
  const equipped = () => {
    if (!rescue) return dragonKitReady();
    const current = getLastDeath();
    if (!current || current.at !== death?.at) return false;
    return direct ? returningForArmor() : droppedEndArmor(current) && rescueReady();
  };
  const ready = () => !isCommandCancelled() && nearBase() && equipped() && canEnter() &&
    bot.health >= kit.minHealth && bot.food >= kit.minFood;
  const rested = await recoverForPortal();
  if (!rested.ok) return rested.reason === "missing_items" ? repack() : rested;
  if (!ready()) return repack();
  const room = await secureFrame();
  if (!room.ok) return room.reason === "missing_items" ? repack() : room;
  const spawn = await setDepartureSpawn(rescue);
  if (!spawn.ok) return spawn.reason === "missing_items" && !isCommandCancelled() ? repack() : spawn;
  if (!ready()) return repack();
  const lit = await lightEndPortal(c);
  if (!lit.ok) return lit;
  const frame = ring(c).sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))[0];
  if (!frame || !ready()) return fail("not_ready", "not ready at the frame");
  await noteEndgame({ expedition: "out", landingPending: true, endStairPending: true, endPillar: undefined });
  const step = await goTo(new pf.goals.GoalBlock(frame.position.x, frame.position.y + 1, frame.position.z));
  if (dimensionNow() !== "the_end") {
    if (!step.ok || !ready() || knownBlock(c)?.name !== "end_portal") return fail("unreachable", "I couldn't step onto the open frame");
    const { lookAt, setControl } = await import("../../core/primitives");
    if (!(await lookAt(c.offset(0.5, 1, 0.5))).ok || !ready()) return fail("interrupted", "stopped at the frame");
    setControl("forward", true);
    try {
      for (let tick = 0; tick < 24 && !isCommandCancelled() && dimensionNow() === "overworld"; tick++) await sleep(50);
    } finally {
      setControl("forward", false);
    }
  }
  if (!(await waitForDimension("the_end", 15000))) return fail("refused", "the portal didn't take me");
  await noteEndgame({ endVisited: endgame().endVisited ?? Date.now(), lastEndEntry: Date.now(), landingPending: true });
  report("I'm in the End!");
  return ok();
}
