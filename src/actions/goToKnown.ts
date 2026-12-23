// Path: src/actions/goToKnown.ts
// The one way it goes to something it has written down (a chest, a table),
// however far off and whether it can see it or not: the way a player would.
// Which way depends on where it is and where that is, never on what's
// loaded: out of its mine by its stairs, into its shelter by its door, down
// its mine by its stairs, over the land. A long way over the land needs
// health, food and no attack on it that night, and what it couldn't get to is left for a while.

import { AsyncLocalStorage } from "node:async_hooks";
import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import { bot } from "../core/body";
import { currentSignal, isCommandCancelled } from "../core/commandContext";
import { pathing } from "../core/plugins";
import { fail, ok, wasStopped, type ActionResult, type Failed } from "../core/result";
import { workingTime } from "../core/daylight";
import { currentDimension } from "./perception";
import { foodPoints, shelter } from "../skills/capabilities";

type Pos = { x: number; y: number; z: number };
export type Area = "shelter" | "mine" | "outside";

// Within this of its shelter's room, it's in its shelter; this near a cell
// of its mine, in its mine
const IN_SHELTER = 10;
const BY_MINE = 3;
// In the open, this near and in sight it's just walked to
const PLAIN_WALK = 48;
// In its mine, this near it's just walked to
const SAME_FLOOR = 8;

// A trip over the land longer than this needs what's below
export const NEAR_TRIP = 96;
const TRIP_HEALTH = 12;
// Hunger and food carried together: some left over, and a point for every
// 40 blocks of running, up to what's worth carrying
const FOOD_LEFT = 8;
const BLOCKS_PER_FOOD = 40;
const MOST_FOOD = 40;

/**
 * Why a trip of `blocks` over the land has to wait, or null. Night is no
 * reason until a mob has attacked it (`working`, core/daylight); `byOwner`:
 * an order goes then too. Pure.
 */
export function tripWaits(blocks: number, now: { health: number; food: number; working: boolean }, byOwner = false): string | null {
  if (blocks <= NEAR_TRIP) return null;
  if (now.health < TRIP_HEALTH) return `I'm hurt (health ${Math.round(now.health)} of 20), and it's ${Math.round(blocks)} blocks away`;
  if (now.food < FOOD_LEFT + Math.min(MOST_FOOD, blocks / BLOCKS_PER_FOOD)) return `I have too little food for ${Math.round(blocks)} blocks`;
  if (!byOwner && !now.working) return `I was attacked tonight, and it's ${Math.round(blocks)} blocks away`;
  return null;
}

/** Whether a long trip of its own could start now (what's further off than a near one is in reach). */
export const longTripsWait = (): boolean => whyNot(NEAR_TRIP + 1, false) !== null;

const whyNot = (blocks: number, byOwner: boolean): string | null =>
  tripWaits(blocks, { health: bot.health ?? 20, food: (bot.food ?? 20) + foodPoints(), working: workingTime() }, byOwner);

// Nothing further off than this counts as its own or is gone to, while it
// does something that can't wait (geared up to get its things back)
const onlyNear = new AsyncLocalStorage<number>();

/** Runs `fn` with only what's within `blocks` of it in reach of its chests. */
export const keepNear = <T>(blocks: number, fn: () => Promise<T>): Promise<T> => onlyNear.run(blocks, fn);

/** How far off its chests are in reach at all now (see keepNear). */
export const reachNow = (): number => onlyNear.getStore() ?? Infinity;

// --- What it couldn't get to ---------------------------------------------------------

const LEFT_ALONE_MS = 20 * 60_000;
const couldNot = new Map<string, { until: number; why: string }>();
const key = (p: Pos): string => `${currentDimension()} ${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;

// With no way to even this far off from where it stands, it's the bot that's
// shut in (a pit, a tree's leaves), not what it was going to
const SHUT_IN = 12;

/** It couldn't get to what's at `at`: left alone for a while (what it knows of it is kept), unless it can't get anywhere. */
export async function noteCouldNot(at: Pos, why: string): Promise<void> {
  const me = bot.entity.position;
  if (await pathing.noWayTo(new pf.goals.GoalInvert(new pf.goals.GoalNear(me.x, me.y, me.z, SHUT_IN)))) {
    console.log(`Couldn't get to ${at.x}, ${at.y}, ${at.z}: there's no way anywhere from ${me.floored()}.`);
    return;
  }
  console.log(`Couldn't get to ${at.x}, ${at.y}, ${at.z}: ${why}; leaving it for a while.`);
  couldNot.set(key(at), { until: Date.now() + LEFT_ALONE_MS, why });
}

// It couldn't get up out of the ground: no trip from down there for a while
// (every one would start with the same way up)
const STUCK_DOWN_MS = 5 * 60_000;
let stuckDownUntil = 0;

/** A new connection: everything may be tried again. */
export function resetTrips(): void {
  couldNot.clear();
  stuckDownUntil = 0;
}

/**
 * Why it doesn't set off for what's at `at` now (a long trip has to wait, or
 * it couldn't get there lately), or null. `home`: the way home never waits.
 */
export async function tripHeldBack(at: Pos, byOwner = false, home = false): Promise<Failed | null> {
  // A failed route from a pit says little about the next walk home.
  if (home) return null;
  const p = new Vec3(at.x, at.y, at.z);
  const blocks = bot.entity.position.distanceTo(p);
  if (blocks > NEAR_TRIP) {
    const waits = whyNot(await overTheLand(p), byOwner);
    if (waits) return fail("refused", waits);
  }
  const lately = couldNot.get(key(at));
  return !byOwner && lately && lately.until > Date.now() ? fail("unreachable", lately.why) : null;
}

// --- Getting there -------------------------------------------------------------------

/** Which part of its world `p` is in, by its records (its shelter, its mine), else outside. */
export async function areaOf(p: Vec3): Promise<Area> {
  const home = shelter();
  if (home && p.distanceTo(new Vec3(home.x, home.y, home.z)) <= IN_SHELTER) return "shelter";
  const { minePlace, mineSurfaceY, ownEntrance } = await import("../skills/mine");
  // (a mine with its own entrance: its own ground's height says what's under it)
  const ground = ownEntrance() ? mineSurfaceY() : home?.y;
  if (ground !== undefined && p.y >= ground - 3) return "outside";
  return (minePlace(p)?.off ?? Infinity) <= BY_MINE ? "mine" : "outside";
}

/** How far the way from here to `to` goes over the land: none of it between its shelter and its mine. */
async function overTheLand(to: Vec3): Promise<number> {
  const me = bot.entity.position;
  return (await areaOf(me)) !== "outside" && (await areaOf(to)) !== "outside" ? 0 : me.distanceTo(to);
}

// The tasks on such a way now: what they do on the way never sets off on another
const underway = new Set<AbortSignal | undefined>();

/**
 * Goes to within sight of `at`, close enough to just walk the rest. Ok when
 * it's there, else why not. `home`: it's the way home (see tripHeldBack).
 * A surface approach keeps the recorded height for identifying the place
 * but lets the walk follow the land even when it starts high on a hill.
 */
export async function goToKnown(at: Vec3, byOwner = false, home = false, approach: "block" | "surface" = "block"): Promise<ActionResult> {
  const seen = (): boolean => bot.blockAt(at) !== null;
  const me = bot.entity.position;
  const [from, to] = [await areaOf(me), await areaOf(at)];
  const far = me.distanceTo(at);
  if (seen() && from === to && (from === "shelter" || far <= (from === "mine" ? SAME_FLOOR : PLAIN_WALK))) return ok();
  const signal = currentSignal();
  if (underway.has(signal)) return fail("unreachable", "I'm on my way somewhere already");
  const held = await tripHeldBack(at, byOwner, home);
  if (held) return held;
  const { isTrapped, minePlace } = await import("../skills/mine");
  // Shut in under ground off its mine (a chest left on a dig of its own):
  // there's no way there but digging, and nothing tunnels in from outside
  if (to === "outside" && minePlace(at)?.where === "under") {
    const why = "it's shut in under ground, off my mine";
    await noteCouldNot(at, why);
    return fail("unreachable", why);
  }
  const down = to !== "mine" && (from === "mine" || isTrapped(me));
  if (down && !byOwner && Date.now() < stuckDownUntil) return fail("unreachable", NOT_UP);
  underway.add(signal);
  try {
    if (down) {
      // Up its stairs first (from a cave it's trapped in: by its mine)
      const up = await upOutOfTheGround();
      if (!up.ok) return up;
    }
    const went = await route(at, from, to, approach === "surface");
    if (isCommandCancelled()) return fail("aborted", "stopped");
    if (went.ok && seen()) return ok();
    const why = went.ok ? "I couldn't get there" : went.detail;
    if (!went.ok && wasStopped(went)) return went;
    await noteCouldNot(at, why);
    return went.ok ? fail("unreachable", why) : went;
  } finally {
    underway.delete(signal);
  }
}

const NOT_UP = "I can't get up out of the ground";

/** Up out of its mine or a cave; still down there, it goes nowhere: no way is dug from there. */
async function upOutOfTheGround(): Promise<ActionResult> {
  const { inEntranceHouse, minePlace, upFromTheMine } = await import("../skills/mine");
  await upFromTheMine();
  if (isCommandCancelled()) return fail("aborted", "stopped");
  const now = bot.entity.position;
  const still = minePlace(now);
  // (the top of its stairs is in its shelter, and a cell of its mine too)
  const area = await areaOf(now);
  // (or in its entrance house, for a mine with its own: its top step is in there)
  if (area === "shelter" || inEntranceHouse(now) || (area !== "mine" && (still === null || still.where === "out"))) return ok();
  stuckDownUntil = Date.now() + STUCK_DOWN_MS;
  console.log(`Couldn't get up out of the ground at ${now.floored()}; no trips from here for a while.`);
  return fail("unreachable", NOT_UP);
}

async function route(at: Vec3, from: Area, to: Area, surface: boolean): Promise<ActionResult> {
  const { downIntoTheMine } = await import("../skills/mine");
  if (to === "mine") {
    if (from !== "mine" && !(await downIntoTheMine(at, true))) return fail("unreachable", "I can't get into my mine");
    // Stairs it once closed off for nothing are opened first: what it's going for may be behind them
    const { mineRecord, openSeals, walkInMine } = await import("../skills/mine");
    if ((mineRecord()?.reopen.length ?? 0) > 0) await openSeals();
    // (along its mine: a plain walk to a deep chest went by a flooded cave)
    return walkInMine(at);
  }
  if (to === "shelter") return (await import("./building")).walkIntoShelter();
  const { travelToResult } = await import("./movement");
  const near = (): boolean => bot.blockAt(at) !== null && bot.entity.position.distanceTo(at) <= 16;
  const target = { x: at.x, y: surface ? null : at.y, z: at.z };
  return travelToResult(() => (near() ? { x: bot.entity.position.x, y: null, z: bot.entity.position.z } : target), { range: 3 });
}
