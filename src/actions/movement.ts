// src/actions/movement.ts

import { inMinePassage, inOwnPassage, setStepRule, stepAllowed } from "../core/movements";
import { keepOutside, wayDownTo } from "../core/overGround";
import { shutUnderground, underRock } from "../core/underRock";
import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import * as world from "./world.js";
import { bot } from "../core/body";
import { __actionsDelay, getRandomInt } from "../utils/utility.js";
import { isCommandCancelled } from "../core/commandContext";
import { isAnyReflexActive, reflexTakeovers, waitForReflexes } from "../core/reflexes";
import { mayGo, monuments, nearMonument, wayRound } from "../core/monuments";
import { goTo, knownBlock, NEAR_MONUMENT, TOO_MUCH_WATER } from "../core/primitives";
import { describeFailure, fail, ok, wasStopped, type ActionResult } from "../core/result";
import { pathing } from "../core/plugins";
import { breathe } from "../core/chunks";
import { groundTop, inAPit, PIT_DEEP, surfaceTop } from "../core/pits";
import { BOAT_TRIP_BLOCKS, crossWaterByBoat, ensureBoat, hasBoat, isOpenWater, waterAhead } from "./boat";

/** Distance beyond which a trip is walked in legs instead of one path search. */
export const LONG_TRIP_BLOCKS = 48;
const LEG_BLOCKS = 48;
const MAX_LEG_FAILURES = 6;
const MAX_BOAT_CROSSINGS = 4; // per trip

type XZ = { x: number; z: number };
const distXZ = (a: XZ, b: XZ): number => Math.hypot(a.x - b.x, a.z - b.z);

// The bottom of a broad ravine can be flat and open to the sky. Check
// the wider ring at a halt, keeping it out of the pathfinder's inner loop.
export function belowRim(p: Vec3): boolean {
  return underRock(p) || inAPit(p) || inAPit(p, groundTop, 24);
}

/** Aim for dry ground at its actual height. Ordinary walks can cut steps up through natural rock. */
export async function climbToRim(toward: XZ, allowed: (p: XZ) => boolean, stopWhen: () => boolean): Promise<boolean> {
  const from = bot.entity.position.clone();
  if (inMinePassage(from.floored()) || inOwnPassage(from.floored()) || !belowRim(from)) return false;
  const bearing = Math.atan2(toward.z - from.z, toward.x - from.x);
  let tries = 0;
  for (const turn of [0, Math.PI / 2, -Math.PI / 2, Math.PI, 0.7, -0.7, 2.4, -2.4]) {
    if (isCommandCancelled() || isAnyReflexActive() || stopWhen()) return false;
    const x = Math.floor(from.x + 24 * Math.cos(bearing + turn));
    const z = Math.floor(from.z + 24 * Math.sin(bearing + turn));
    const top = groundTop(x, z);
    if (top === null || top < from.y || !allowed({ x, z })) continue;
    const at = new Vec3(x, top + 1, z);
    if (![at, at.offset(0, 1, 0)].every((p) => {
      const b = bot.blockAt(p);
      return b?.boundingBox === "empty" && !/water|lava|fire|bubble_column/.test(b.name);
    }) || inAPit(at)) continue;
    console.log(`Climbing from ${bot.entity.position.floored()} toward the rim at ${at}.`);
    await goTo(new pf.goals.GoalNear(x, top + 1, z, 2), { timeoutMs: 35_000, stopWhen });
    if (isCommandCancelled() || !bot.entity || isAnyReflexActive() || stopWhen()) return false;
    if (!belowRim(bot.entity.position)) return true;
    if (++tries >= 2) break;
  }
  return false;
}

/**
 * Within `range` of (x, z), and not under natural rock there (on the land,
 * in a building or under trees, never in a cave under the spot). `y`: the
 * top of the land there, where it's known, for the way to it.
 */
class GoalOnTheLand extends pf.goals.Goal {
  constructor(private readonly x: number, readonly y: number | null, private readonly z: number, private readonly range: number) {
    super();
  }
  override heuristic(node: { x: number; y: number; z: number }): number {
    return Math.hypot(node.x - this.x, node.z - this.z) + (this.y === null ? 0 : Math.abs(node.y - this.y));
  }
  override isEnd(node: { x: number; y: number; z: number }): boolean {
    if (Math.hypot(node.x - this.x, node.z - this.z) > this.range) return false;
    // Over the top of the land at its column: no rock over it, known at once;
    // in its own passages (its shelter, its mine's stairs) it's arrived too
    const top = groundTop(Math.floor(node.x), Math.floor(node.z));
    if (inOwnPassage(node) || inMinePassage(node)) return true;
    // A ravine can be open to the sky all the way to its bottom.
    if (this.y !== null && this.y - node.y >= PIT_DEEP && inAPit(node)) return false;
    if (top !== null && Math.floor(node.y) > top) return true;
    // (looking up no further than the top of its column)
    return !underRock(node, (c) => (top !== null && c.y > top ? null : bot.blockAt(c)));
  }
}

// A pass can start behind the bot, beyond every short sidestep at the
// foot of a cliff. Trace the surface back to the failed leg first. The
// ordinary walker still checks each stretch for obstacles and hazards.
async function slopeRoute(from: Vec3, goal: GoalOnTheLand, stopped: () => boolean): Promise<Vec3[]> {
  if (goal.y === null) return [];
  const known = monuments();
  const cells = [from];
  const parent = [-1];
  const seen = new Set([`${from.x},${from.z}`]);
  const around = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
  for (let i = 0; i < cells.length && i < 65_536; i++) {
    if (i % 64 === 0) {
      await breathe();
      if (stopped()) return [];
    }
    const p = cells[i]!;
    if (p.y > goal.y - PIT_DEEP && goal.isEnd(p)) {
      const path: Vec3[] = [];
      for (let j = i; j > 0; j = parent[j]!) path.push(cells[j]!);
      return path.reverse();
    }
    for (const [dx, dz] of around) {
      const x = p.x + dx, z = p.z + dz;
      const key = `${x},${z}`;
      if (seen.has(key)) continue;
      const y = groundTop(x, z);
      // A ledge too high from here may have a step up on another side.
      if (y === null || y > p.y || y + 1 < p.y - 3) continue;
      seen.add(key);
      const feet = new Vec3(x, y + 1, z);
      if (!mayGo(known, feet, from) || inAPit(feet)) continue;
      const floor = bot.blockAt(feet.offset(0, -1, 0), false);
      if (floor?.boundingBox !== "block" || /magma|powder_snow|cactus|dripstone/.test(floor.name)) continue;
      // A patrol can close an entire pass to the walker.
      if (![feet, feet.offset(0, 1, 0)].every(q => {
        const b = bot.blockAt(q, false);
        return b?.boundingBox === "empty" && !/water|lava|fire|bubble_column|powder_snow/.test(b.name) && stepAllowed(b);
      })) continue;
      cells.push(feet);
      parent.push(i);
    }
  }
  return [];
}

/**
 * A leg's goal: on the land at (x, z). A goal with no height may end in a
 * cave under the spot (a dripstone cave under its home took it round and
 * round).
 */
export function onTheLand(x: number, z: number, range: number): pf.goals.Goal {
  // (in the Nether and the End there's no land under the sky: anywhere does)
  if (!/overworld$/.test(String(bot.game?.dimension ?? ""))) return new pf.goals.GoalNearXZ(x, z, range);
  const top = surfaceTop(Math.floor(x), Math.floor(z));
  return new GoalOnTheLand(x, top === null ? null : top + 1, z, range);
}

/**
 * Travels to a far target by walking short legs toward it, so each path search
 * stays small. On a failed leg it tries sidesteps to route around obstacles.
 * `getTarget` is re-read every leg, so a moving target (a player) works too.
 * `onProgress` fires at 20%, 40%, 60% and 80% of the distance.
 * Returns whether it arrived; travelToResult says why not.
 */
export async function travelTo(
  getTarget: () => { x: number; y: number | null; z: number } | null,
  options: { range?: number; onProgress?: (percent: number) => void } = {}
): Promise<boolean> {
  return (await travelToResult(getTarget, options)).ok;
}

/** travelTo, with the reason when it didn't arrive. */
// A trip this long from home counts as "away", out over the land
const AWAY_BLOCKS = 32;

/**
 * Whether a trip should start by going up and out of its home: it's below
 * the top of its stairs (in its shelter or its mine, near home), and the
 * place it's going is on the surface (no height given, or not far below the
 * top of its stairs) and far. `under`: under rock or in its own passages
 * (a hillside can be lower than its home). Pure.
 */
export function startsOutByTheFront(me: { x: number; y: number; z: number }, top: { x: number; y: number; z: number }, target: { x: number; z: number; y: number | null }, distance: number, under = true): boolean {
  if (distance < AWAY_BLOCKS || !under) return false;
  const nearHome = Math.hypot(me.x - top.x, me.z - top.z) <= 64;
  const belowHome = me.y < top.y - 2;
  const toSurface = target.y === null || target.y >= top.y - 8;
  return nearHome && belowHome && toSurface;
}

/**
 * From down in its mine to somewhere off it: up its stairs first, at any
 * depth and however far off they are. Still down there, it doesn't set off:
 * no way out is dug. Not for a place shut in under ground (the owner in a
 * cave), nor for a few steps.
 */
async function outOfTheMine(target: { x: number; y: number | null; z: number }, distance: number): Promise<ActionResult> {
  const { downInMyMine, minePlace, upFromTheMine } = await import("../skills/mine");
  if (distance < AWAY_BLOCKS || !downInMyMine(bot.entity.position)) return ok();
  if (target.y !== null) {
    const to = new Vec3(target.x, target.y, target.z);
    if (minePlace(to)?.where === "in" || (bot.blockAt(to) && shutUnderground(to))) return ok();
  }
  await upFromTheMine();
  if (isCommandCancelled()) return fail("aborted", "stopped");
  return downInMyMine(bot.entity.position) ? fail("unreachable", "I can't get up out of my mine") : ok();
}

/** Up its stairs to the top (out the front door) when the trip calls for it. */
async function outByTheFront(target: { x: number; y: number | null; z: number }, distance: number): Promise<void> {
  const { shelterLayout } = await import("./building");
  const top = shelterLayout()?.start;
  if (!top || !startsOutByTheFront(bot.entity.position, top, target, distance, underRock(bot.entity.position) || inOwnPassage(bot.entity.position))) return;
  console.log(`Long trip: out by the front of my home first (up to ${top.x}, ${top.y}, ${top.z}).`);
  const out = await goTo(new pf.goals.GoalNear(top.x, top.y, top.z, 1));
  if (!out.ok) console.log(`Long trip: couldn't get out by the front (${out.ok ? "" : out.detail}); going as I can.`);
}

// Which way a leg goes when straight on ends on the water (radians off it),
// and how many such legs in a row get it no closer before it gives up
const LEG_TURNS = [0, 0.5, -0.5, 1, -1, 1.5, -1.5, 2, -2];
const MOST_DETOURS = 8;
const CLOSER = 8;
const MOST_ROUND = 30;

export async function travelToResult(
  getTarget: () => { x: number; y: number | null; z: number } | null,
  options: { range?: number; onProgress?: (percent: number) => void; tries?: number; atSea?: () => Promise<void>; bridgeRavines?: boolean } = {}
): Promise<ActionResult> {
  const range = options.range ?? 2;
  const tries = options.tries ?? MAX_LEG_FAILURES;
  const first = getTarget();
  if (!first) return fail("not_found", "no target to travel to");
  if (nearMonument(first)) return fail("refused", NEAR_MONUMENT);
  const total = Math.max(1, distXZ(bot.entity.position, first));
  const reported = new Set<number>();
  const savedThink = pathing.thinkTimeout;
  // A leg of rough terrain can need more than the 5 s default, but planning
  // must stay under the 8 s a walk may stand still (core/primitives)
  pathing.thinkTimeout = 6000;
  let failures = 0;
  // The supply leg can continue under healing after a fight. Between
  // legs try once per lost shield, without a separate trip for materials.
  const { currentTask, Bucket } = await import("../core/arbiter");
  const task = currentTask();
  const replaceShield = total >= LONG_TRIP_BLOCKS && (task?.bucket === Bucket.Self || task?.name === "healing") &&
    (await import("../skills/endgame/state")).shortcutDue();
  let triedShield = false;
  let crossings = 0;
  const boatSearches: XZ[] = [];
  // Legs round water since it was this close
  let closest = Infinity;
  let detours = 0;
  // A short sidestep can succeed on the same bank without getting past
  // the drop. Remember where the stalled walks were headed until we gain ground.
  const stalled: XZ[] = [];
  const missedBanks = new Set<string>();
  let interruptedApproaches = 0;
  let round = 0; // legs round ocean monuments
  let last: ActionResult = fail("unreachable", "no way found");

  // A long trip: take a boat along for any water on the way (much faster
  // than swimming, and no drowning), made from the wood it carries: never a
  // tree cut for it at the start of a trip (packed for one with no axe, it
  // set out to cut 24 logs by hand); its trips pack one at home
  // Long Nether tunnels have no water to cross. Save the wood for the trip.
  const packForWater = total >= BOAT_TRIP_BLOCKS && !/the_nether$/.test(String(bot.game?.dimension ?? ""));
  if (packForWater && !hasBoat()) {
    console.log("Long trip: getting a boat first.");
    if (!(await ensureBoat(false))) console.log("Long trip: couldn't make a boat; going without.");
    if (isCommandCancelled()) return fail("aborted", "stopped");
  }
  // And a door, for air if it goes under (from the wood on it: no walk for one)
  if (packForWater) await (await import("../skills/tripGear")).doorAlong(false);
  if (isCommandCancelled()) return fail("aborted", "stopped");

  // Out by the front first: a long trip to somewhere on the surface, starting
  // down in its shelter or its mine, goes up its stairs and over the land,
  // not through its mine and on through the rock (game test: off to a
  // chicken in a field it went down its mine and dug along at y 5)
  const out = await outOfTheMine(first, total);
  if (!out.ok) return out;
  await outByTheFront(first, total);

  // Over the land it keeps out of dark caves and deep pits (core/overGround
  // keepOutside), but for its own passages: a way down through the
  // dripstone cave under its home was shorter, and full of drops
  const overworld = /overworld$/.test(String(bot.game?.dimension ?? ""));
  // A long errand or the walk home can cross the same cut as an expedition.
  // Leave short walks and deliberate descents to their own goals.
  const guardRim = options.bridgeRavines || (overworld && bot.entity && total >= LONG_TRIP_BLOCKS &&
    (first.y === null || first.y > bot.entity.position.y - PIT_DEEP));
  let upTop = false;
  try {
    // The surface can be directly overhead even when the map distance is zero.
    if (overworld && bot.entity && !bot.vehicle && (guardRim || first.y === null || first.y >= bot.entity.position.y + PIT_DEEP)) {
      const feet = bot.entity.position.floored();
      if (!inOwnPassage(feet) && !inMinePassage(feet) && (inAPit(feet) || inAPit(feet, groundTop, 24))) {
        const { crossRavine, pillarToBank } = await import("../skills/bridge");
        const connection = bot;
        for (let attempt = 0; ; attempt++) {
          await waitForReflexes(isCommandCancelled);
          if (isCommandCancelled() || bot !== connection || !bot.entity || bot.health <= 0) return fail("aborted", "stopped");
          if (!belowRim(bot.entity.position)) break;
          const before = reflexTakeovers();
          const deck = options.bridgeRavines ? await crossRavine(first, LEG_BLOCKS, "ledge") : null;
          const out = deck ?? await pillarToBank(first)
            ?? await climbToRim(first, (p) => !nearMonument(p), isCommandCancelled);
          if (isCommandCancelled() || bot !== connection || !bot.entity || bot.health <= 0) return fail("aborted", "stopped");
          if (out) break;
          // A fight can move it away from the foot of the pillar.
          if (before === reflexTakeovers() || attempt >= tries - 1) return fail("unreachable", "I couldn't reach the rim of the ravine");
          console.log("Ravine: interrupted on the climb, checking the banks again.");
        }
      }
    }
    upTop = overworld && !underRock(bot.entity.position.offset(0, 0.5, 0));
    if (upTop) keepOutside("travel", true, (p) => inOwnPassage(p) || inMinePassage(p));
    // A broad ravine can have a flat floor beyond the ordinary pit check.
    const walk = async (goal: Parameters<typeof goTo>[0]) => {
      if (!guardRim || !upTop) return goTo(goal);
      const low = Math.floor(bot.entity.position.y) - PIT_DEEP;
      setStepRule("travelRim", (b) => b.position.y > low || isAnyReflexActive() || !inAPit(b.position, groundTop, 24));
      try {
        return await goTo(goal);
      } finally {
        setStepRule("travelRim", null);
      }
    };
    const walkLeg = async (goal: Parameters<typeof goTo>[0]) => {
      const result = await walk(goal);
      if (result.ok || !options.bridgeRavines || !upTop || !(goal instanceof GoalOnTheLand) ||
          goal.y === null || !bot.entity || goal.y - bot.entity.position.y < PIT_DEEP ||
          (result.reason !== "timeout" && result.reason !== "unreachable") || result.detail === TOO_MUCH_WATER) return result;
      const connection = bot;
      const stopped = () => bot !== connection || !bot.entity || bot.health <= 0 || !!bot.vehicle ||
        isCommandCancelled() || isAnyReflexActive();
      const from = bot.entity.position.floored();
      const route = await slopeRoute(from, goal, stopped);
      if (isCommandCancelled()) return fail("aborted", "stopped");
      if (!route.length || stopped()) return result;
      console.log(`Stronghold: going round the cliff from ${from} to ${route.at(-1)} along ${route.length} surface steps.`);
      for (let i = 0; i < route.length; i += 16) {
        if (stopped()) return fail("interrupted", "stopped on the way up the slope");
        if (bot.entity.position.y > goal.y - PIT_DEEP && goal.isEnd(bot.entity.position.floored())) return ok();
        const p = route[Math.min(i + 15, route.length - 1)]!;
        const step = await walk(new pf.goals.GoalNear(p.x, p.y, p.z, 1));
        if (!step.ok) {
          console.log(`Stronghold: couldn't follow the slope to ${p} from ${bot.entity?.position.floored()} (${describeFailure(step)}).`);
          return step;
        }
      }
      if (stopped()) return fail("interrupted", "stopped on the way up the slope");
      return goal.isEnd(bot.entity.position.floored()) ? ok() : walk(goal);
    };
    while (failures < tries) {
      if (isCommandCancelled()) return fail("aborted", "stopped");
      await waitForReflexes(isCommandCancelled); // creepers, mobs and running out of air come first
      if (replaceShield && bot.entity && !isCommandCancelled()) {
        if (bot.inventory.slots[45]?.name === "shield") triedShield = false;
        else if (!triedShield && bot.entity.onGround && !bot.vehicle && !bot.currentWindow && !isAnyReflexActive()) {
          triedShield = true;
          const { packShields } = await import("../skills/nightHunt");
          await packShields("Stronghold", true);
          if (isCommandCancelled()) return fail("aborted", "stopped");
          await waitForReflexes(isCommandCancelled);
        }
      }
      const target = getTarget();
      if (!target) return fail("not_found", "lost the target");
      if (nearMonument(target)) return fail("refused", NEAR_MONUMENT);
      // (not in the world: the server's gone, it's reconnecting)
      if (!bot.entity) return fail("aborted", "I'm not in the world");
      const pos = bot.entity.position;
      const remaining = distXZ(pos, target);
      // Round any ocean monument it would come too near to
      const toward = wayRound(monuments(), pos, target);
      const straight = toward === target;

      const percent = Math.floor(((total - remaining) / total) * 5) * 20;
      if (percent >= 20 && percent < 100 && !reported.has(percent)) {
        reported.add(percent);
        options.onProgress?.(percent);
      }

      // Close enough horizontally: arrived. The owner's y is often approximate
      // (e.g. 100 for ground at 70), so never insist on reaching an exact height.
      if (remaining <= range + 1) {
        if (target.y !== null) return ok();
        const land = onTheLand(target.x, target.z, range + 1);
        if (!(land instanceof GoalOnTheLand) || land.isEnd(pos.floored())) return ok();
      }

      // Water in the way: row across, in a boat made for it if need be; it
      // doesn't swim that far (core/water)
      const stoppedByWater = failures > 0 && !last.ok && last.detail === TOO_MUCH_WATER;
      const water = remaining > 24 && crossings < MAX_BOAT_CROSSINGS && (stoppedByWater || waterAhead(toward));
      // Wood is sought locally. A bare bank says nothing about trees a
      // whole leg away. Remember each stop so a detour cannot repeat it.
      if (water && !hasBoat() &&
          boatSearches.length < MAX_BOAT_CROSSINGS && boatSearches.every(p => distXZ(p, pos) >= LEG_BLOCKS)) {
        boatSearches.push({ x: pos.x, z: pos.z });
        console.log("Water in the way: getting a boat.");
        if (!(await ensureBoat())) console.log("No boat available. Looking for a way round the water.");
        // The walk to a crafting table can cross the water or reach the goal.
        continue;
      }
      if (water && hasBoat()) {
        crossings++;
        let visited = false;
        const atSea = options.atSea;
        const crossed = await crossWaterByBoat(target, atSea && (async () => {
          visited = true;
          await atSea();
        }));
        if (visited) return isCommandCancelled() ? fail("aborted", "stopped") : ok();
        if (crossed) {
          failures = 0;
          continue;
        }
        if (isCommandCancelled()) return fail("aborted", "stopped");
      }

      if (guardRim && upTop && straight && !failures && remaining > range + 1) {
        const { crossRavine } = await import("../skills/bridge");
        const before = missedBanks.size;
        const build = options.bridgeRavines && missedBanks.size < tries;
        const takeovers = reflexTakeovers();
        const crossed = await crossRavine(target, LEG_BLOCKS, build ? "build" : "saved", missedBanks);
        if (isCommandCancelled() || !bot.entity) return fail("aborted", "stopped");
        if (crossed === null && takeovers !== reflexTakeovers()) {
          if (++interruptedApproaches >= tries) return fail("unreachable", "I kept getting interrupted near the ravine");
          console.log("Ravine: interrupted on the way to the bank, checking the route again.");
          continue;
        }
        if (crossed || isAnyReflexActive()) continue;
        if (crossed === false) return fail("unreachable", "I couldn't finish crossing the ravine safely");
        // The walk to the bank may have changed the starting point of this leg.
        if (missedBanks.size > before) continue;
      }

      // Last stretch: walk to the spot on the ground. Use the height only when
      // it is close to the bot's own level; otherwise aim for x/z alone.
      if (remaining <= LEG_BLOCKS && straight) {
        const useHeight = target.y !== null && Math.abs(target.y - pos.y) <= 6;
        const goal = useHeight
          ? new pf.goals.GoalNear(target.x, target.y!, target.z, range)
          : onTheLand(target.x, target.z, range);
        last = await walkLeg(goal);
        if (last.ok) return last;
        if (wasStopped(last)) return last;
        if (isAnyReflexActive()) continue; // interrupted by a reflex, not a real failure
        // The final leg has no sidesteps. From a pit, repeating the same
        // failed climb keeps a search from trying another part of the rim.
        if (target.y === null && goal instanceof GoalOnTheLand && bot.entity && inAPit(bot.entity.position) && (last.reason === "unreachable" || last.reason === "timeout")) return last;
        failures++;
        console.log(`travelTo final leg failed (${describeFailure(last)}), retry ${failures}`);
        continue;
      }

      // A leg toward the target; after a failure try sidesteps left/right
      const side = failures === 0 ? 0 : (failures % 2 ? 1 : -1) * 0.5 * Math.ceil(failures / 2);
      const angle = Math.atan2(toward.z - pos.z, toward.x - pos.x) + side;
      const step = failures > 0 ? LEG_BLOCKS / 2 : LEG_BLOCKS;
      const from = { x: pos.x, z: pos.z };
      if (remaining < closest - CLOSER) {
        closest = remaining;
        detours = 0;
        interruptedApproaches = 0;
        stalled.length = 0;
      }
      // Never to a place out on the water: round it, by land
      const turn = LEG_TURNS.find((t) => {
        const end = { x: pos.x + Math.cos(angle + t) * step, z: pos.z + Math.sin(angle + t) * step };
        if (stalled.some(p => distXZ(p, end) < CLOSER)) return false;
        if (guardRim && upTop) {
          const x = Math.round(end.x), z = Math.round(end.z);
          const y = surfaceTop(x, z);
          if (y !== null && y + 1 <= pos.y - PIT_DEEP && inAPit({ x, y: y + 1, z }, groundTop, 24)) return false;
        }
        return !isOpenWater(end.x, end.z, pos.y) && mayGo(monuments(), end, pos);
      });
      if (!straight && ++round > MOST_ROUND) return fail("unreachable", "I found no way round the ocean monument");
      if (turn === undefined || (turn !== 0 && ++detours > MOST_DETOURS))
        return fail("unreachable", stalled.length ? "I couldn't find a way around the obstacle" : "there's too much water on the way, and I have no boat on it");
      const legX = Math.round(pos.x + Math.cos(angle + turn) * step);
      const legZ = Math.round(pos.z + Math.sin(angle + turn) * step);
      last = await walkLeg(onTheLand(legX, legZ, 3));
      if (last.ok) {
        // A leg that got it nowhere is no progress, or this could go on for good
        failures = distXZ(bot.entity.position, from) < 1 ? failures + 1 : 0;
        continue;
      }
      if (wasStopped(last)) return last;
      if (isAnyReflexActive()) continue; // interrupted by a reflex, not a real failure
      if (options.bridgeRavines && upTop && straight && last.reason === "timeout" && /no progress/i.test(last.detail ?? ""))
        stalled.push({ x: legX, z: legZ });
      failures++;
      console.log(`travelTo leg failed (${describeFailure(last)}), retry ${failures}`);
    }
    return last;
  } finally {
    pathing.thinkTimeout = savedThink;
    if (upTop) keepOutside("travel", false);
  }
}

/** Walks to within `minDistance` of a spot. Returns whether it got there (the reason is logged). */
export async function goToPosition(x: number, y: number, z: number, minDistance = 2): Promise<boolean> {
  return (await goToPositionResult(x, y, z, minDistance)).ok;
}

/** goToPosition, with the reason when it didn't get there. */
export async function goToPositionResult(x: number, y: number, z: number, minDistance = 2): Promise<ActionResult> {
  const result = await goTo(new pf.goals.GoalNear(x, y, z, minDistance));
  if (result.ok) console.log(`You have reached at ${x}, ${y}, ${z}.`);
  else console.log(`Failed to go to position: ${describeFailure(result)}`);
  return result;
}

export async function goToNearestBlock(blockType: string, minDistance = 2, range = 64): Promise<boolean> {
  const MAX_RANGE = 512;
  if (range > MAX_RANGE) {
    console.log(`Maximum search range capped at ${MAX_RANGE}.`);
    range = MAX_RANGE;
  }
  const block = world.getNearestBlock(blockType, range);
  if (!block) {
    console.log(`Could not find any ${blockType} in ${range} blocks.`);
    return false;
  }
  console.log(`Found ${blockType} at ${block.position}.`);
  return goToPosition(block.position.x, block.position.y, block.position.z, minDistance);
}

/** Walks up to a player. Returns whether it got there (the reason is logged). */
export async function goToPlayer(username: string, distance = 3): Promise<boolean> {
  const playerEntity = bot.players[username]?.entity;
  if (!playerEntity) {
    console.log(`Could not find ${username}.`);
    return false;
  }
  // Fixed legs toward where the player is now, re-aimed each leg. A
  // GoalFollow throws its path away whenever the player moves a couple of
  // blocks, so with the owner walking about it kept planning and never set
  // off (20 s of standing still, then "stuck")
  const result = await wayDownTo(playerEntity.position, () => travelToResult(() => {
    const p = bot.players[username]?.entity?.position;
    return p ? { x: p.x, y: p.y, z: p.z } : null;
  }, { range: distance }));
  if (!result.ok) {
    console.log(`Couldn't get to ${username}: ${describeFailure(result)}`);
    return false;
  }
  console.log(`You have reached ${username}.`);
  return true;
}

export async function followPlayer(
  username: string,
  distance = 4
): Promise<boolean> {
  const playerEntity = bot.players[username]?.entity;
  if (!playerEntity) {
    return false;
  }

  pathing.setGoal(new pf.goals.GoalFollow(playerEntity, distance), true);
  console.log(`You are now actively following player ${username}.`);

  return true;
}

/** Walks to a random spot about `distance` blocks away on known, dry ground. */
export async function moveAway(distance: number): Promise<boolean> {
  const pos = bot.entity.position;
  for (let attempt = 0; attempt < 20; attempt++) {
    const newX = Math.floor(pos.x + ((distance * getRandomInt(0, 100)) / 100) * (getRandomInt(0, 1) ? 1 : -1));
    const newZ = Math.floor(pos.z + ((distance * getRandomInt(0, 100)) / 100) * (getRandomInt(0, 1) ? 1 : -1));
    // Unknown ground (not loaded) is not dry ground
    const ground = knownBlock(new Vec3(newX, pos.y - 1, newZ));
    if (!ground || ground.name === "water" || ground.name === "lava") continue;
    const result = await goTo(new pf.goals.GoalXZ(newX, newZ));
    if (!result.ok) {
      console.log(`Failed to move away: ${describeFailure(result)}`);
      return false;
    }
    console.log(`Moved away to ${bot.entity.position}.`);
    await __actionsDelay(500);
    return true;
  }
  console.log("Failed to move away: no known dry ground nearby.");
  return false;
}

export function getBotPosition(): { x: number, y: number, z: number } {
  const position = bot.entity.position;
  return {
    x: Math.floor(position.x), 
    y: Math.floor(position.y),
    z: Math.floor(position.z)
  };
}
