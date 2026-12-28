// Path: src/actions/creeperReflex.ts
// Survival reflex: creepers are handled the moment they get close, whatever the
// bot is doing. With a weapon it closes in, hits and steps back; without one,
// in the water, or once it hisses, it runs: a lit fuse only goes out with more
// than 7 blocks between them. At night it engages from farther away.

import type { Entity } from "prismarine-entity";
import { bestMeleeWeapon, getPriorityTargets } from "./combat";
import { catalog } from "../core/catalog";
import { canSeePoint, type SightWorld } from "./sight";
import { isSheltered } from "../core/sheltered";
import { inShelterRoom } from "./building";
import type { Item } from "prismarine-item";
import { bot, onConnectionEnd } from "../core/body";
import { equipItem, hitEntity, lookAt, lookToward, setControl } from "../core/primitives";
import { fighting, pathing, shieldState, takeOverBody } from "../core/plugins";
import { areReflexesMuted, asReflex, isAnyReflexActive, registerReflexStopper, setReflexActive } from "../core/reflexes";
import { isDrowningReflexActive } from "./drowningReflex";
import { isFallReflexActive } from "./fallReflex";
import { isLavaReflexActive } from "./lavaReflex";
import { mobsOut } from "../core/daylight";
import { mobCanReachMe } from "./airReach";
import { downOrWet, edgeToward, isSwimming, wayAwayFrom } from "./edges";

const CHECK_MS = 150;
const DAY_RADIUS = 9;
// (under SAFE_DISTANCE and a bit, where one it's dealing with stops counting)
const NIGHT_RADIUS = 12;
// Too hurt to fight one, it runs from further off
const NIGHT_RADIUS_HURT = 16;
const HIT_RANGE = 3.1;
const SAFE_DISTANCE = 9;
const HIT_COOLDOWN_MS = 650;
// Another mob hitting it while the creeper is still this far: that mob first
const CREEPER_FIRST_WITHIN = 5;
// ... and while another mob is hitting it
const CREEPER_FIRST_IN_A_FIGHT = 3;
const BRAWL_RANGE = 4;
const GIVE_WAY_MS = 4_000;
// A creeper it was dealing with stays its target this long after it last saw
// it: in water the bot bobs and its line of sight flickers every tick, and
// each flicker handed the legs back and forth (game test: 700 on/off switches
// in two minutes; every walk home failed with "the goal was changed")
const KEEP_SEEN_MS = 2_000;
// No hit landed and no closer than before for this long: it can't get at
// that creeper (behind a wall, across a ravine); it's let be for a while.
// Game test: a creeper outside the shelter wall, 4.8 blocks away, held the
// bot's body from 07:09 on; for 25 minutes it couldn't craft, walk or go
// home
const STALL_MS = 20_000;
const IGNORE_STALLED_MS = 60_000;
// In the water it can't step back, and a creeper there hardly moves: it swims
// away from one this close, for this long at most, and from any other its
// walk just goes on (out of the water)
const SWIM_FROM_WITHIN = 4.5;
const SWIM_STALL_MS = 5_000;
// A creeper left be is never left be once it's this close or hissing (it
// came round the wall after all)
// (6: the fuse starts at 3, so noticing at 3 was too late: review)
const IGNORED_UNTIL_WITHIN = 6;

let active = false;
let busy = false;
let lastHitAt = 0;
let givingWayUntil = 0;
let trackedId: number | null = null;
let trackedSeenAt = 0;
// While engaged: when it last got anywhere (a hit, or closer than ever)
let progressAt = 0;
let closest = Infinity;
const ignoredUntil = new Map<number, number>();
// How far it was when it was left be: one that comes nearer in sight is noticed again
const ignoredAtDistance = new Map<number, number>();
// Each time the same creeper stalls it, it's left be twice as long (up to 16 min)
const stalledTimes = new Map<number, number>();

/** True while the bot is dealing with a creeper (other code should wait). */
export function isCreeperReflexActive(): boolean {
  return active;
}


function isNight(): boolean {
  return mobsOut();
}

function bestWeapon(): Item | null {
  return bestMeleeWeapon(bot.inventory.items());
}

/** Best effort: creeper "state" metadata is 1 while its fuse is burning. */
function isFusing(creeper: Entity): boolean {
  const meta = creeper.metadata as unknown[];
  return meta?.[16] === 1;
}

function setOnly(states: Partial<Record<"forward" | "back" | "sprint" | "jump", boolean>>): void {
  for (const control of ["forward", "back", "left", "right", "sprint", "jump"] as const) {
    setControl(control, Boolean(states[control as keyof typeof states]));
  }
}

async function faceTo(to: { x: number; z: number }): Promise<void> {
  const dx = to.x - bot.entity.position.x;
  const dz = to.z - bot.entity.position.z;
  await lookToward(Math.atan2(-dx, -dz), 0);
}

/** A point behind it, when it faces `from`: where stepping back takes it. */
function behindMe(from: Entity): { x: number; z: number } {
  const me = bot.entity.position;
  return { x: 2 * me.x - from.position.x, z: 2 * me.z - from.position.z };
}

/**
 * True when the creeper it was dealing with still counts though it's out of
 * sight right now: seen under `keepMs` ago and still within `maxDistance`. Pure.
 */
export function stillTracked(seenAt: number, now: number, distance: number, maxDistance: number, keepMs = KEEP_SEEN_MS): boolean {
  return now - seenAt < keepMs && distance <= maxDistance;
}

/**
 * Whether a creeper counts at all: one it can see, or one right by it (the
 * sight line can miss a creeper at its side). Shut in its shelter, only one
 * it can see (in the room with it): through the walls neither can reach the
 * other. Pure.
 */
export function creeperCounts(distance: number, visible: boolean, sheltered: boolean, closeBy = CREEPER_FIRST_WITHIN): boolean {
  if (visible) return true;
  return !sheltered && distance <= closeBy;
}

// Within this, a creeper left be is dealt with whatever (its fuse range)
const FUSE_RANGE = 3;

/**
 * True when a creeper it left be (at `leftAt` blocks) has come closer: in
 * sight and nearer than where it was left by a block, or within 6 when it
 * was left from farther, or within fuse range. Pure. Game test: a creeper
 * 4 blocks off, in sight but out of reach, was left be and taken up again
 * a moment later for 12 minutes ("within 6" was true from the start), and
 * the bot stood frozen at the bottom of its mine all night.
 */
// Hurt this much (health of 20), a creeper is run from, never fought: one
// blast kills (game test: at 1 health it closed in with its sword on a
// creeper 9 blocks off, and it went off). Run this far before it's safe.
const RUN_WHEN_HEALTH_UNDER = 10;
const HURT_SAFE_DISTANCE = 16;
// Lit, its fuse burns on until there are more than 7 blocks between them:
// turning back sooner, it stood by it when it went off
const FUSE_OUT_AT = 8;

/**
 * Whether to run from the creeper rather than fight it: no weapon, a hissing
 * one close by, or itself too hurt to take a blast. Pure.
 */
export function runFromCreeper(hasWeapon: boolean, fusing: boolean, distance: number, health: number): boolean {
  return !hasWeapon || (fusing && distance < FUSE_OUT_AT) || health < RUN_WHEN_HEALTH_UNDER;
}

/** How far from the creeper it runs before it's safe. Pure. */
export const safeDistance = (health: number): number => (health < RUN_WHEN_HEALTH_UNDER ? HURT_SAFE_DISTANCE : SAFE_DISTANCE);

export function cameCloser(d: number, visible: boolean, leftAt: number): boolean {
  if (!visible) return false;
  if (d <= FUSE_RANGE) return true;
  if (d < leftAt - 1) return true;
  return d <= IGNORED_UNTIL_WITHIN && leftAt > IGNORED_UNTIL_WITHIN;
}

/** True when an engagement has gone nowhere for `stallMs` (no hit, no closer). Pure. */
export function engagementStalled(progressAt: number, now: number, stallMs = STALL_MS): boolean {
  return now - progressAt > stallMs;
}

// Hissing this near, it isn't outrun for sure (a slope, a wall behind it):
// its shield facing the blast takes all of it
const BRACE_WITHIN = 5;
let braced = false;

function unbrace(): void {
  if (!braced) return;
  braced = false;
  fighting.lower();
}

function finish(reason = "clear"): void {
  trackedId = null;
  unbrace();
  if (!active) return;
  active = false;
  setReflexActive("creeper", false);
  // Another reflex holding the body (air, lava) keeps its keys
  if (!isAnyReflexActive()) setOnly({});
  pathing.resumeAfterReflex();
  console.log(`Creeper reflex: ${reason}.`);
}

/** Another hostile mob at arm's length (a zombie hitting it while it watched a creeper). */
function brawler(): Entity | null {
  return bot.nearestEntity(
    (e) => e.name !== "creeper" && !!e.name && catalog().isHostile(e.name) && e.position.distanceTo(bot.entity.position) <= BRAWL_RANGE
  );
}

async function tick(): Promise<void> {
  if (busy || !bot.entity || !(bot.health > 0)) return;
  // In bed it can't move; a creeper in sight wakes it first (the server won't let it sleep)
  if (bot.isSleeping) {
    finish("in bed");
    return;
  }
  if (areReflexesMuted()) {
    finish(); // the owner said stop (e.g. penned-in creepers at a mob farm)
    return;
  }
  // Out of air or in lava comes first: its keys and looks would fight theirs
  // (sprinting from a creeper deeper into lava; jump let go of underwater)
  if (isFallReflexActive() || isLavaReflexActive() || isDrowningReflexActive()) {
    finish("stepping aside for another reflex");
    return;
  }
  const radius = !isNight() ? DAY_RADIUS : (bot.health ?? 20) < RUN_WHEN_HEALTH_UNDER ? NIGHT_RADIUS_HURT : NIGHT_RADIUS;
  // Only a creeper it can see (or one right by it): through ground it can't
  // reach the bot, and going for it digs the bot out of its shelter
  const eyes = bot.entity.position.offset(0, 1.62, 0);
  // (never less once it's on, or one further off switches it on and off)
  const range = active ? Math.max(radius, safeDistance(bot.health ?? 20) + 4) : radius;
  const now = Date.now();
  // Shut in: the night routine says so, or it stands in its whole shelter's room
  const shutIn = isSheltered() || inShelterRoom(bot.entity.position);
  const swimming = isSwimming();
  const seen = bot.nearestEntity((e) => {
    if (e.name !== "creeper") return false;
    const d = e.position.distanceTo(bot.entity.position);
    if (d > range) return false;
    // In the rock or a cave shut off from it: left be (hissing, it counts: a blast goes through walls)
    if (!isFusing(e) && !mobCanReachMe(e)) return false;
    // Down in a ravine, or in the water: it never goes down there to it
    if (!isFusing(e) && downOrWet(e)) return false;
    if (!isFusing(e) && swimming && !active && d > SWIM_FROM_WITHIN) return false;
    const visible = canSeePoint(bot.world as unknown as SightWorld, eyes, e.position.offset(0, 0.85, 0), d + 1);
    // Left be: unless it's hissing, or in sight and either near or nearer
    // than when it was left (it came round the wall). Behind a wall, however
    // near, it stays left be: noticing it again started the 20 s stall over
    // and over (the shelter wall, game test)
    const ignored = (ignoredUntil.get(e.id) ?? 0) > now;
    // (in the water only within reach: its walk may lead past it, and
    // swimming off each time it came closer, it never got by)
    if (ignored && !isFusing(e) && !(swimming ? visible && d <= HIT_RANGE : cameCloser(d, visible, ignoredAtDistance.get(e.id) ?? Infinity))) return false;
    return creeperCounts(d, visible, shutIn);
  });
  if (seen) {
    trackedId = seen.id;
    trackedSeenAt = Date.now();
  }
  // Out of sight for a moment: the one it was dealing with still counts
  const kept = !seen && active && trackedId !== null ? bot.entities[trackedId] : undefined;
  const creeper =
    seen ?? (kept && kept.isValid !== false && stillTracked(trackedSeenAt, Date.now(), kept.position.distanceTo(bot.entity.position), range) ? kept : null);
  if (!creeper) {
    finish();
    return;
  }
  const distance = creeper.position.distanceTo(bot.entity.position);
  // A mob already hitting it comes first, unless the creeper is close or hissing:
  // the combat reflex fights it (first game test: a zombie killed the bot while
  // this reflex walked toward a creeper 9 blocks away and ignored it)
  // With a mob hitting it, only a hissing creeper or one right by it takes
  // the body from the fight (running from a fast one only gets it hit in the
  // back), and once it has given way, a block nearer than where it did: at
  // one distance for both, a creeper at the edge of it had the two reflexes
  // take the body in turns twice a second, so it neither fought nor got
  // away, nor ate
  const giving = Date.now() < givingWayUntil;
  const near = (brawler() ? CREEPER_FIRST_IN_A_FIGHT : CREEPER_FIRST_WITHIN) - (giving ? 1 : 0);
  const closeCall = distance <= near || isFusing(creeper);
  if (!closeCall && (giving || brawler())) {
    if (Date.now() >= givingWayUntil) givingWayUntil = Date.now() + GIVE_WAY_MS;
    finish("giving way: another mob is attacking");
    return;
  }

  busy = true;
  try {
    const brace = isFusing(creeper) && distance < BRACE_WITHIN && !swimming && fighting.hasShield();
    if (!active) {
      active = true;
      progressAt = Date.now();
      closest = distance;
      console.log(`Creeper reflex: creeper ${distance.toFixed(1)} blocks away${isNight() ? " (night)" : ""}.`);
      setReflexActive("creeper", true);
      takeOverBody(); // take over movement from whatever task is running
      fighting.stop({ keepShield: brace });
    }

    // Getting anywhere? Closer than ever, or a hit (below)
    if (distance < closest - 0.5) {
      closest = distance;
      progressAt = Date.now();
    }
    if (brace) {
      fighting.guard();
      if (!braced) console.log(`Creeper reflex: it's hissing ${distance.toFixed(1)} blocks away: ${shieldState(creeper)}.`);
      braced = true;
      progressAt = Date.now();
      setOnly({});
      await lookAt(creeper.position.offset(0, 1.2, 0));
      return;
    }
    unbrace();
    const weapon = bestWeapon();
    const mustRun = runFromCreeper(weapon !== null && weapon !== undefined, isFusing(creeper), distance, bot.health ?? 20);
    const way = mustRun || swimming ? wayAwayFrom(creeper.position) : null;
    const running = mustRun && way !== null;
    // (a hissing one isn't left: it's about to go off; one close by but out
    // of reach, behind a wall, is. Running from it isn't stalling: the
    // distance grows on purpose, and one still chasing it isn't left: review)
    if (!running && !isFusing(creeper) && engagementStalled(progressAt, Date.now(), swimming ? SWIM_STALL_MS : STALL_MS)) {
      const times = (stalledTimes.get(creeper.id) ?? 0) + 1;
      stalledTimes.set(creeper.id, times);
      const forMs = IGNORE_STALLED_MS * 2 ** Math.min(times - 1, 4);
      ignoredUntil.set(creeper.id, Date.now() + forMs);
      ignoredAtDistance.set(creeper.id, distance);
      finish(`can't get at the creeper ${distance.toFixed(1)} blocks away; leaving it be for ${Math.round(forMs / 60_000)} min`);
      return;
    }
    if (running) progressAt = Date.now();
    if (way) {
      // Swimming it's slow: one within reach is hit too, which pushes it back
      if (swimming && weapon && distance <= HIT_RANGE && Date.now() - lastHitAt >= HIT_COOLDOWN_MS) {
        if (bot.heldItem?.name !== weapon.name) await equipItem(weapon.name, "hand");
        lastHitAt = Date.now();
        hitEntity(creeper);
      }
      // Run (or swim) until safe, round walls, edges and water
      await faceTo(way);
      // (a jump for speed only with ground under all of it: see edges.ts)
      setOnly({ forward: true, sprint: true, jump: swimming || way.stepUp || (distance < 3 && way.jumpOk) });
      if (distance > (mustRun ? Math.max(radius, safeDistance(bot.health ?? 20)) : safeDistance(bot.health ?? 20))) finish();
      return;
    }
    if (mustRun || swimming) {
      // Cornered: it hits the creeper once it's in reach, which pushes it back
      if (weapon && bot.heldItem?.name !== weapon.name) await equipItem(weapon.name, "hand");
      await lookAt(creeper.position.offset(0, 1.2, 0));
      if (distance <= HIT_RANGE && Date.now() - lastHitAt >= HIT_COOLDOWN_MS) {
        lastHitAt = Date.now();
        progressAt = Date.now();
        hitEntity(creeper);
      }
      setOnly({ jump: swimming });
      return;
    }

    if (bot.heldItem?.name !== weapon!.name) await equipItem(weapon!.name, "hand");
    // Out of reach for now, with another mob on it: that one is hit meanwhile
    const other = distance > HIT_RANGE ? getPriorityTargets(HIT_RANGE)[0] : undefined;
    if (other) {
      await lookAt(other.position.offset(0, (other.height ?? 1.8) * 0.7, 0));
      if (Date.now() - lastHitAt >= HIT_COOLDOWN_MS) {
        lastHitAt = Date.now();
        hitEntity(other);
      }
      setOnly({});
      return;
    }
    await lookAt(creeper.position.offset(0, 1.2, 0));

    if (distance <= HIT_RANGE) {
      if (Date.now() - lastHitAt >= HIT_COOLDOWN_MS) {
        lastHitAt = Date.now();
        progressAt = Date.now();
        hitEntity(creeper);
      }
      setOnly({ back: !edgeToward(behindMe(creeper)) }); // step back after the hit, never over an edge
    } else if (distance < HIT_RANGE + 1.5) {
      setOnly({}); // let it come into reach
    } else {
      // Close in at walking speed (easy to stop), never over an edge or into
      // water: these keys follow no path. There, it waits for it
      setOnly(edgeToward(creeper.position) ? {} : { forward: true });
    }
  } catch (error) {
    console.error("Creeper reflex error:", error);
  } finally {
    busy = false;
  }
}

/** Starts the reflex for the current bot instance. */
export function registerCreeperReflex(): void {
  // Fresh state for this connection
  active = false;
  busy = false;
  lastHitAt = 0;
  givingWayUntil = 0;
  trackedId = null;
  trackedSeenAt = 0;
  ignoredUntil.clear();
  ignoredAtDistance.clear();
  stalledTimes.clear();
  // Its moves run as the creeper reflex: they never wait for the task it paused
  const timer = setInterval(() => void asReflex("creeper", tick), CHECK_MS);
  onConnectionEnd(bot, () => clearInterval(timer));
  bot.on("death", () => asReflex("creeper", finish));
  registerReflexStopper("creeper", finish);
}
