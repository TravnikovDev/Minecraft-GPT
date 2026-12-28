// Path: src/skills/endgame/blazes.ts
// Blaze rods from the spawner of the fortress its way down leads to, on a
// trip of its own (./netherTrip, packed for blazes: its diamond sword and
// golden food). Down its ladder onto the fortress's bridge, to the spawner
// found a chunk at a time, lit up with torches first (no swarm from it), and
// there it stands right by it: it hits blazes within reach with its sword and
// shoots those further off, its shield up in between (their fireballs),
// heals with golden food, and picks up rods only close by. It never breaks
// the spawner (nothing it walks with digs what isn't natural). After a death
// there a trip only picks up its things and goes home to heal.

import pf from "mineflayer-pathfinder";
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import { bot } from "../../core/body";
import { catalog } from "../../core/catalog";
import { findStates, statesOf, waitForLand } from "../../core/chunks";
import { isCommandCancelled } from "../../core/commandContext";
import { KEEP, STOP_COLLECTING } from "../../core/limits";
import { setWalkingSurface } from "../../core/movements";
import { allOf, itemsNow } from "../../core/ownItems";
import { chatter, report } from "../../core/narrator";
import { fighting, shieldInHand, shieldUsesLeft } from "../../core/plugins";
import { isAnyReflexActive, reflexTakeovers } from "../../core/reflexes";
import { breakBlock, equipItem, goTo, hitEntity, knownBlock, lookAt, REACH, stopUsingItem } from "../../core/primitives";
import { BACK_TO_HEAL, BLAZE_CLOSE, blazeWithin, blazesWithin, chargingBlaze, guardFrom, hasBlazeBow, shoot, SHOOT_RANGE, visibleBlaze, withBlazeLure } from "../../actions/blazeCombat";
import { canSee, canSeePoint, type SightWorld } from "../../actions/sight";
import { type ActionResult, type Failed, describeFailure, fail, ok } from "../../core/result";
import { getMemory } from "../../managers/persistenceManager";
import { count, dimensionNow, endgame, noteEndgame } from "./state";
import { carriedHealing, HEAL_SATURATION } from "./healing";
import { filling, saturation } from "../tripGear";
import { aboutToEat, eatMeal, regenerating } from "../../actions/upkeep";
import { APPROACH, enclosedPlatform, spawnerPassage } from "./spawnerPassage";
import type { P3 } from "./geometry";

// How far round the bottom of its shaft it looks for the spawner (chunks: all it has in view; a fortress spreads that far)
const SPAWNER_ROUND = 10;
const POST = 2;
// Swords hit hardest once their swing is back (diamond: 1.6 a second)
const SWING_MS = 650;
// A golden apple below 8 hearts (eating takes a while, and a burst of
// fireballs and the burning take 10 in a few seconds: at 4 hearts the apple
// was eaten too late); golden carrots while it isn't full; other food
// mid-fight only with no golden apples left
const EAT_AT = 15;
const APPLE_AT = 15;
// This hurt with fewer golden apples than this, it leaves the blazes
const LEAVE_AT = 12;
const LEAVE_APPLES = 2;
// With no golden apples but the food it packed for healing (see healing.ts), this hurt
const LEAVE_AT_ON_FOOD = 8;
// Rods dropped this close to it are picked up (only on the spawner's
// platform); on getting there, what lies round it (its own things, from a
// death there) this far
const PICK_UP = 4;
const PICK_UP_ARRIVING = 6;
// Its spot in its covered way this many steps back from the end at least,
// at most (see trapSpot)
const TRAP_MIN = 3;
const TRAP_MAX = 8;
// No blaze in sight this long: out to the rods lying by the end of its way
// and in the spawner's room (this far from that end), and back
const QUIET_MS = 8_000;
const RODS_ROUND = 10;
// Torches put on and round the spawner as soon as it gets there: blazes come
// only where block light is 11 or less, a torch gives 14, one less a block.
// With it lit, no swarm comes from it; those the fortress makes in its dark
// parts still come by, a few at a time
const TORCH_RING = 3;
// It sets off for blazes only this well (healed at home first)
const SET_OFF_HEALTH = 18;
const HEAL_MS = 90_000;
// A line in the log this often while it waits by the spawner
const NOTE_MS = 30_000;
// Quiet this long with blazes about: out to its spot to be seen, for this long, at most this often
const LURE_AFTER_MS = 20_000;
const LURE_MS = 8_000;
const SHOW_SHIELD_MS = 1_500;
const LURE_EVERY_MS = 30_000;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Blaze rods it has, carried and in its chests (as last seen). */
export function rodsOwned(): number {
  const stored = (getMemory().chests ?? []).reduce((n, c) => n + ((c.contents as Record<string, number> | null)?.["blaze_rod"] ?? 0), 0);
  return count("blaze_rod") + stored;
}

/** Each rod makes two powder. Turning that powder into eyes keeps the same credit. */
export function rodsForEyes(): number {
  let made = count("blaze_powder", "ender_eye") + (endgame().framesFilled ?? 0);
  for (const chest of getMemory().chests ?? []) {
    const items = chest.contents as Record<string, number> | null;
    made += (items?.["blaze_powder"] ?? 0) + (items?.["ender_eye"] ?? 0);
  }
  return rodsOwned() + Math.floor(made / 2);
}

/** True while it wants more blaze rods and its way down to the fortress is open. */
export const blazesDue = (): boolean => Boolean(endgame().netherWay?.open) && rodsForEyes() < STOP_COLLECTING.blazeRods;

/** A trip to the fortress's blaze spawner for its rods. */
export async function blazeTrip(): Promise<ActionResult> {
  if (!endgame().netherWay?.open) return fail("not_ready", "my way down to the fortress isn't open yet");
  if (dimensionNow() === "overworld" && !(await healFirst())) return fail("refused", `I'm not healed yet (health ${Math.round(bot.health)} of 20)`);
  const goal = STOP_COLLECTING.blazeRods;
  const { netherTrip } = await import("./netherTrip");
  const before = rodsOwned();
  const steps = endgame().spawnerWay?.done ?? 0;
  const went = await netherTrip((turnBack) => blazeJob(turnBack, goal), { blazes: true });
  if (rodsOwned() >= goal) return ok();
  if (!went.ok && went.reason !== "partial") return went;
  const progress = (endgame().spawnerWay?.done ?? 0) > steps || rodsOwned() > before;
  const rods = `${rodsOwned()} of ${goal} blaze rods`;
  if (progress) return { ...fail("partial", `${rods}, ${endgame().spawnerWay?.done ?? 0} steps covered`), advanced: true };
  return went.ok ? fail("partial", rods) : went;
}

/** At home before a trip: eats if it isn't full and waits to heal, up to HEAL_MS; true once it's well. */
async function healFirst(): Promise<boolean> {
  if (bot.health >= SET_OFF_HEALTH) return true;
  report("Healing up before I go for the blazes.");
  const { holdPosition } = await import("../../managers/stuckWatch");
  const until = Date.now() + HEAL_MS;
  while (Date.now() < until && bot.health < SET_OFF_HEALTH && !isCommandCancelled()) {
    holdPosition(5_000); // healing on purpose
    const meal = bot.inventory.items().find((i) => catalog().isFood(i.name) && !/golden|rotten|spider_eye|poisonous|pufferfish/.test(i.name))?.name;
    if ((bot.food ?? 20) < 20 && meal) await eatMeal(meal);
    await sleep(1_000);
  }
  return bot.health >= SET_OFF_HEALTH;
}

/**
 * The spawner by the fortress, found once from the bottom of its shaft and
 * kept: the nearest of those a way along the fortress's floor leads to (a
 * fortress has several, and the nearest in a straight line may sit in a room
 * no floor of the fortress joins to its way down). With none reachable, the
 * nearest, and its covered way says so.
 */
async function findSpawner(turnBack: () => string | null): Promise<Vec3 | null> {
  const known = endgame().blazeSpawner;
  // (a spawner kept before its way was ever planned is looked at again: a way along the floor may not lead to it)
  if (known && endgame().spawnerWay) return new Vec3(known.x, known.y, known.z);
  const here = () => !isCommandCancelled() && Boolean(bot.entity) && dimensionNow() === "the_nether";
  const scan = () => findStates(bot.entity.position, SPAWNER_ROUND, statesOf(["spawner"]), here);
  let found = await scan();
  // After the long walk, the server may still be sending the far side of the fortress.
  // The corners of the full search square can lie outside the server's view distance.
  if (!known && found?.length === 0 && here()) {
    const loaded = await waitForLand(7, () => !here() || Boolean(turnBack()));
    if (!here() || turnBack()) return null;
    console.log(`Blazes: checking again for spawners (nearby chunks loaded: ${loaded}).`);
    found = await scan();
  }
  if (!found || !here()) return null;
  const near = found.map((f) => f.at).sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position));
  if (near.length === 0) return known ? new Vec3(known.x, known.y, known.z) : null;
  const { planSpawnerWay } = await import("./netherTunnels");
  const way = endgame().netherWay;
  const start = (way?.hall && way.hall.room.length > 0 ? way.hall.mouth : way?.exit) as P3 | undefined;
  const room = (way?.hall?.room ?? []) as P3[];
  let at = near[0]!;
  if (start) {
    for (const c of near) {
      if (planSpawnerWay(start, c, undefined, room)) {
        at = c;
        break;
      }
      await sleep(0);
    }
  }
  if (known && known.x === at.x && known.y === at.y && known.z === at.z) return at;
  await noteEndgame({ enclosedBlazeRoom: undefined, blazeSpawner: { x: at.x, y: at.y, z: at.z } });
  console.log(`Blazes: their spawner is at ${at.x}, ${at.y}, ${at.z} (${near.length} found).`);
  return at;
}

/** The most filling food it carries, golden carrots first; null with none. */
const bestMeal = (): string | null =>
  [...new Set(bot.inventory.items().map((i) => i.name))].filter(filling).sort((a, b) => saturation(b) - saturation(a))[0] ?? null;

/** Eats to heal when it can: a golden apple when badly hurt, else its most filling food while it isn't full (with no blaze about, or hurt). */
async function heal(): Promise<void> {
  // (none while one is still at work: two went in two seconds, the second for nothing)
  const apple = regenerating() ? undefined : ["enchanted_golden_apple", "golden_apple"].find((a) => count(a) > 0);
  const food = bot.food ?? 20;
  const meal = bestMeal();
  // (full, it heals by itself: eating with no blaze about keeps it full)
  const quiet = blazeWithin(SHOOT_RANGE) === null;
  const what = bot.health <= APPLE_AT && apple ? apple : food < 20 && meal && (bot.health <= EAT_AT || quiet) ? meal : null;
  if (!what || aboutToEat()) return;
  // (the shield down: nothing else is used while it's up)
  fighting.stop();
  stopUsingItem();
  if (await eatMeal(what)) console.log(`Blazes: ate a ${what.replace(/_/g, " ")} (health ${bot.health.toFixed(0)}).`);
}

// Only the natural cluster inside the room. A block of glowstone can
// also be part of the checked roof or side of the covered way.
function spawnerClearing(spawner: Vec3): { cells: Vec3[]; approach: Vec3[] } {
  const { spawnerWay, netherWay, spawnerNook } = endgame();
  const post = spawnerWay?.path.at(-1);
  if (!spawnerWay?.whole || !post) return { cells: [], approach: [] };
  const { steps, mouth } = spawnerPassage(spawnerWay.path, spawner, netherWay?.stairs ? netherWay.path : [], spawnerNook);
  const cover = new Set(steps.flatMap(s => s.cover.map(p => `${p.x},${p.y},${p.z}`)));
  const cells: Vec3[] = [];
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (let dy = 0; dy <= 2; dy++) {
    const p = spawner.offset(dx, dy, dz);
    if (!p.equals(spawner) && !cover.has(`${p.x},${p.y},${p.z}`) && knownBlock(p)?.name === "glowstone") cells.push(p);
  }
  const start = new Vec3(post.x, post.y, post.z);
  const dx = mouth[0]!.x - post.x, dz = mouth[0]!.z - post.z;
  const approach = [start];
  for (const n of [1, 2]) {
    const p = start.offset(dx * n, spawner.y - post.y, dz * n);
    if (Math.abs(p.y - post.y) > 1 || p.distanceTo(spawner) >= approach.at(-1)!.distanceTo(spawner)) break;
    approach.push(p);
  }
  return { cells: cells.sort((a, b) => a.distanceTo(spawner) - b.distanceTo(spawner)), approach };
}

const neighbours = [
  [0, 1, 0, "up"], [0, -1, 0, "down"], [1, 0, 0, "east"], [-1, 0, 0, "west"], [0, 0, 1, "south"], [0, 0, -1, "north"],
] as const;

function safeGlowstone(p: Vec3): boolean {
  const feet = bot.entity.position;
  if (feet.y >= p.y + 1 && Math.abs(feet.x - p.x - 0.5) < 0.8 && Math.abs(feet.z - p.z - 0.5) < 0.8) return false;
  return neighbours.every(([x, y, z, side]) => {
    const b = knownBlock(p.offset(x, y, z));
    if (!b || b.name === "lava" || b.name === "water") return false;
    if (y === 1 && /^(gravel|sand|red_sand)$/.test(b.name)) return false;
    if (!b.name.endsWith("torch")) return true;
    return (b.getProperties()["facing"] ?? "up") !== side;
  });
}

// Use the nearest spot that can see more of the cluster. Check every step
// from the post so a gap or a low ceiling cannot send the walk round a side.
function clearingWalk(approach: Vec3[], cells: Vec3[]): Vec3[] | null {
  const post = approach[0];
  if (!post || !bot.entity.position.floored().equals(post)) return null;
  const world = bot.world as unknown as SightWorld;
  const visible = (eyes: Vec3) => cells.some(p => {
    const b = knownBlock(p);
    return b?.name === "glowstone" && canSee(world, eyes, b, REACH) && safeGlowstone(p);
  });
  if (visible(bot.entity.position.offset(0, 1.62, 0))) return null;
  const open = (p: Vec3) => /^(air|cave_air|torch|wall_torch)$/.test(knownBlock(p)?.name ?? "");
  for (let i = 1; i < approach.length; i++) {
    const p = approach[i]!;
    if (knownBlock(p.offset(0, -1, 0))?.name !== "nether_bricks" || !open(p) || !open(p.offset(0, 1, 0))) break;
    if (p.y !== post.y && !open((p.y > post.y ? post : p).offset(0, 2, 0))) break;
    if (visible(p.offset(0.5, 1.62, 0.5))) return approach.slice(0, i + 1);
  }
  return null;
}

/** Work from where the bot already stands. Recheck sight and danger after each break. */
async function clearSpawner(spawner: Vec3, cells: Vec3[], stop: () => boolean, until = Date.now() + LURE_MS): Promise<void> {
  if (!cells.length || stop()) return;
  const world = bot.world as unknown as SightWorld;
  const health = bot.health;
  const safe = () => !stop() && bot.health >= health && shieldInHand() && Date.now() < until &&
    knownBlock(spawner)?.name === "spawner";
  const tried = new Set<Vec3>();
  while (safe()) {
    const eyes = bot.entity.position.offset(0, 1.62, 0);
    const target = cells.find(p => {
      if (tried.has(p)) return false;
      const block = knownBlock(p);
      if (block?.name !== "glowstone" || !canSee(world, eyes, block, REACH)) return false;
      return safeGlowstone(p);
    });
    if (!target || !safe()) break;
    tried.add(target);
    fighting.lower();
    const dug = await breakBlock(target, {
      stillWanted: block => block.name === "glowstone" && safe() && safeGlowstone(target) &&
        canSee(world, bot.entity.position.offset(0, 1.62, 0), block, REACH),
    });
    if (!isCommandCancelled() && !isAnyReflexActive() && dimensionNow() === "the_nether") guardFrom();
    if (!dug.ok) {
      console.log(`Blazes: left glowstone at ${target} (${describeFailure(dug)}).`);
      break;
    }
    if (!dug.value.alreadyGone && /air$/.test(knownBlock(target)?.name ?? "")) console.log(`Blazes: cleared glowstone at ${target} by the spawner.`);
  }
}

/** Only the checked floor on the way out. Give the retreat its full route back. */
async function clearFromEntrance(walk: Vec3[], corner: P3, spawner: Vec3, cells: Vec3[], stop: () => boolean): Promise<void> {
  const at = walk.at(-1)!;
  const taken = reflexTakeovers();
  const lostControl = () => taken !== reflexTakeovers() || isAnyReflexActive() || isCommandCancelled() ||
    !bot.entity || bot.health <= 0 || dimensionNow() !== "the_nether";
  fighting.guard();
  setWalkingSurface(walk);
  try {
    const out = await goTo(new pf.goals.GoalBlock(at.x, at.y, at.z), { timeoutMs: 3_000, stopWhen: stop, offLedge: true });
    if (out.ok && !stop()) await clearSpawner(spawner, cells, stop);
    else if (!out.ok && !stop()) console.log(`Blazes: couldn't reach the room entrance at ${at} (${describeFailure(out)}).`);
  } finally {
    setWalkingSurface(null);
  }
  if (lostControl()) return;
  guardFrom();
  const back = await goTo(new pf.goals.GoalBlock(corner.x, corner.y, corner.z), { timeoutMs: LURE_MS, stopWhen: lostControl });
  console.log(`Blazes: back from clearing at ${at}: ${back.ok ? "yes" : describeFailure(back)}.`);
}

/** Torches on and round the spawner (see TORCH_RING); how many went up. */
async function lightUp(spawner: Vec3): Promise<number> {
  const { placeBlockResult } = await import("../../actions/blockPlacing");
  let put = 0;
  // On it: its top and its four sides
  const faces: Array<[Vec3, string]> = [[spawner.offset(0, 1, 0), "bottom"], [spawner.offset(1, 0, 0), "west"], [spawner.offset(-1, 0, 0), "east"], [spawner.offset(0, 0, 1), "north"], [spawner.offset(0, 0, -1), "south"]];
  // Round it: on the floor TORCH_RING off, eight ways
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]] as const) {
    for (let dy = 1; dy >= -2; dy--) {
      const at = spawner.offset(dx * TORCH_RING, dy, dz * TORCH_RING);
      if (/air$/.test(knownBlock(at)?.name ?? "") && knownBlock(at.offset(0, -1, 0))?.boundingBox === "block") {
        faces.push([at, "bottom"]);
        break;
      }
    }
  }
  for (const [at, face] of faces) {
    if (count("torch") === 0 || isCommandCancelled()) break;
    if (!/air$/.test(knownBlock(at)?.name ?? "")) continue;
    if ((await placeBlockResult("torch", at.x, at.y, at.z, face)).ok) put++;
  }
  return put;
}

/** Rods lying close by. */
/**
 * Where it waits for blazes: a few steps back along its covered way from its
 * end, the first round its last turn, out of sight of the spawner's room.
 * At the open end three of them could fire at it at once and their rods fell
 * by the spawner; in its way they come in to it one at a time, close, for its
 * sword, and drop their rods where it stands.
 */
function trapSpot(spawner: Vec3): P3 | null {
  const nook = endgame().spawnerNook;
  if (nook) return nook;
  const path = (endgame().spawnerWay?.path ?? []) as P3[];
  if (path.length === 0) return null;
  const end = path.length - 1;
  const room = spawner.offset(0.5, 0.5, 0.5);
  for (let k = end - TRAP_MIN; k >= Math.max(0, end - TRAP_MAX); k--) {
    const p = path[k]!;
    const eyes = new Vec3(p.x + 0.5, p.y + 1.62, p.z + 0.5);
    if (!canSeePoint(bot.world as unknown as SightWorld, eyes, room, eyes.distanceTo(room) + 1)) return p;
  }
  return path[Math.max(0, end - TRAP_MIN)]!;
}

/** Blaze rods lying within `range` of `at`, nearest it first. */
const rodsLying = (at: Vec3, range: number): Entity[] =>
  Object.values(bot.entities)
    .filter((e) => e.name === "item" && e.position.distanceTo(at) <= range && (e.getDroppedItem?.()?.name ?? "") === "blaze_rod")
    .sort((a, b) => a.position.distanceTo(at) - b.position.distanceTo(at));

const rodsNear = (left: Set<number> = new Set()): boolean =>
  Object.values(bot.entities).some((e) => e.name === "item" && !left.has(e.id) && e.position.distanceTo(bot.entity.position) <= PICK_UP && (e.getDroppedItem?.()?.name ?? "") === "blaze_rod");
/** Anything lying within `range`. */
const itemsNear = (range: number): boolean => Object.values(bot.entities).some((e) => e.name === "item" && e.position.distanceTo(bot.entity.position) <= range);

/** Its stomach filled with its most filling food before the fight: full, it heals by itself. */
async function fillUp(): Promise<void> {
  for (let k = 0; k < 4 && (bot.food ?? 20) < 20 && !isCommandCancelled(); k++) {
    const meal = bestMeal();
    if (!meal || !(await eatMeal(meal))) break;
  }
}

/** A recovery trip ends with the pickup, even if the spawner is close. */
async function recoverNetherDrops(at: Vec3, turnBack: () => string | null): Promise<void> {
  const { nearFortress } = await import("./netherTrip");
  const { alongCoveredWay, downToTheFortress, nearestStep } = await import("./netherTunnels");
  const { clearLastDeath, getLastDeath } = await import("../../actions/recovery");
  const { collectDrops, valuablesLeft } = await import("../../actions/pickup");
  const death = getLastDeath();
  const e = endgame();
  const way = e.spawnerWay;
  const built = way ? way.path.slice(0, way.done) : [];
  const step = nearestStep(built, at);
  const closest = built[step];
  const byWay = closest && new Vec3(closest.x, closest.y, closest.z).distanceTo(at) <= PICK_UP_ARRIVING;
  const fortress = nearFortress(at) || byWay;
  report(`Going for my things where I died, at ${at.floored()}, first.`);
  const down = !fortress || await downToTheFortress();
  const stop = () => isCommandCancelled() || !bot.entity || dimensionNow() !== "the_nether" || bot.health <= 0;
  if (stop() || turnBack()) return;
  if (down && fortress) await alongCoveredWay(built.slice(0, step + 1));
  if (stop() || turnBack()) return;
  const before = allOf(itemsNow());
  const went = down ? await goTo(new pf.goals.GoalNear(at.x, at.y, at.z, 1)) : fail("unreachable", "I couldn't get down my way to the fortress");
  if (stop()) return;
  const close = () => bot.entity.position.distanceTo(at) <= PICK_UP_ARRIVING;
  if (close()) {
    await collectDrops(PICK_UP_ARRIVING * 2, {
      leave: (item) => item.position.distanceTo(at) > PICK_UP_ARRIVING,
      keepGoing: () => !stop() && !turnBack(),
    });
  }
  if (stop() || getLastDeath() !== death) return;
  const gained = Object.entries(allOf(itemsNow())).filter(([name, n]) => n > (before[name] ?? 0));
  const remaining = Object.keys(valuablesLeft(at, PICK_UP_ARRIVING, () => true));
  const failure = !went.ok && (!close() || !gained.length) ? describeFailure(went) : null;
  const missed = failure || remaining.length > 0;
  // One more trip for a failed approach or gear still lying there. A blocked way cannot hold up every trip.
  const retry = missed && !e.netherDropped?.retry;
  await noteEndgame({ netherDropped: retry ? { x: at.x, y: at.y, z: at.z, retry: true } : undefined });
  if (!retry && death && /nether/.test(death.dimension) && death.position.distanceTo(at) < 2 && getLastDeath() === death) clearLastDeath();
  if (gained.length) report(`Picked up near where I died: ${gained.map(([name, n]) => `${n - (before[name] ?? 0)} ${name}`).join(", ")}.`);
  if (missed) {
    const why = remaining.length ? `still lying there: ${remaining.join(", ")}` : failure;
    report(`I couldn't finish picking up my things (${why}). ${retry ? "I'll try once more next trip." : "I'm giving up on the rest."}`);
  } else if (!gained.length) report("I reached the spot but saw no new items in my bag.");
}

/** A short fight on a roofed platform. Every destination is a clear place to
 * stand, including when a rod is behind the cage or a blaze is in the air. */
async function fightInRoom(spawner: Vec3, post: P3, nook: P3, clearing: Vec3[], goal: number,
    interrupted: () => boolean, turnBack: () => string | null, skeleton: () => boolean): Promise<void> {
  const world = bot.world as unknown as SightWorld;
  const until = Date.now() + 2 * LURE_MS;
  const health = bot.health;
  let reason = "";
  const stop = () => {
    if (interrupted()) return true;
    reason ||= turnBack() || (bot.health < health ? "hurt" : !shieldInHand() ? "shield down" :
      skeleton() ? "wither skeleton" : Date.now() >= until ? "time to rest" : "");
    return !!reason;
  };
  // The last stretch has two lanes. Keep only the lowest cell of each
  // column so a fire on one stair leaves the other available.
  const path = endgame().spawnerWay!.path;
  const { steps } = spawnerPassage(path.slice(-APPROACH), spawner, [], nook);
  const lanes = new Map<string, Vec3>();
  for (const { room } of steps) for (const p of room) {
    const key = `${p.x},${p.z}`;
    if (!lanes.has(key) || lanes.get(key)!.y > p.y) lanes.set(key, new Vec3(p.x, p.y, p.z));
  }
  const passage = [...lanes.values()].filter(p => knownBlock(p.offset(0, -1, 0))?.boundingBox === "block");
  const posts = passage.filter(p => p.y === post.y && Math.abs(p.x - post.x) + Math.abs(p.z - post.z) <= 1 &&
    (p.x - post.x) * (spawner.x - post.x) + (p.z - post.z) * (spawner.z - post.z) === 0);
  let blocked = "";
  const floor = () => {
    const open = (p: Vec3) => /^(air|cave_air|torch|wall_torch)$/.test(knownBlock(p)?.name ?? "");
    const free: Vec3[] = [];
    for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) {
      const p = spawner.offset(x, 0, z);
      if (knownBlock(p.offset(0, -1, 0))?.name === "nether_bricks" && open(p) && open(p.offset(0, 1, 0))) free.push(p);
    }
    return free;
  };
  const walk = async (spots: P3[], halt: () => boolean) => {
    if (!spots.length || halt()) return false;
    guardFrom();
    setWalkingSurface([...path, ...passage, nook, ...floor()]);
    try {
      const goals = spots.map(p => new pf.goals.GoalBlock(p.x, p.y, p.z));
      const went = await goTo(new pf.goals.GoalCompositeAny(goals), { timeoutMs: LURE_MS, offLedge: true, stopWhen: halt });
      if (!went.ok && !halt()) blocked = describeFailure(went);
      return went.ok;
    } finally {
      setWalkingSurface(null);
    }
  };
  const center = (p: Vec3) => p.offset(0.5, 0, 0.5);
  const seen = () => blazeWithin(SHOOT_RANGE);
  const danger = () => !!chargingBlaze() || !!blazeWithin(BLAZE_CLOSE);
  const several = () => blazesWithin(SHOOT_RANGE).length > 1;
  const pauseWork = () => stop() || danger() || several();
  const had = count("blaze_rod");
  let swung = 0;
  let checked = false;
  let lookedInside = false;
  let lastHit = 0;
  const missed = new Set<number>();
  const tried = new Set<string>();
  while (!stop() && rodsOwned() < goal && count("blaze_rod") === had) {
    const blaze = seen();
    if (blaze && several() && !visibleBlaze(blaze, BLAZE_CLOSE)) {
      // No rush against a group. Take one clear shot from the passage.
      const here = bot.entity.position.floored();
      if (passage.some(p => p.equals(here)) && hasBlazeBow()) {
        const wait = Date.now() + SHOW_SHIELD_MS;
        while (!stop() && chargingBlaze() && !blazeWithin(BLAZE_CLOSE) && Date.now() < wait) {
          guardFrom();
          await sleep(100);
        }
        await shoot(blaze, () => !stop() && !danger());
      }
      reason ||= "several blazes";
      break;
    }
    if (blaze && visibleBlaze(blaze, BLAZE_CLOSE)) {
      if (Date.now() - swung < SWING_MS) {
        guardFrom();
        await sleep(80);
        continue;
      }
      const sword = count("diamond_sword") ? "diamond_sword" : "iron_sword";
      if (!(await equipItem(sword)).ok || stop()) break;
      if (!(await lookAt(blaze.position.offset(0, 0.9, 0))).ok || stop()) break;
      if (!visibleBlaze(blaze, BLAZE_CLOSE)) continue;
      if (!swung) console.log("Blazes: in reach, attacking with my sword.");
      stopUsingItem();
      hitEntity(blaze);
      lastHit = swung = Date.now();
      guardFrom();
      if (several()) {
        reason = "several blazes";
        break;
      }
      continue;
    }
    if (chargingBlaze()) {
      guardFrom();
      await sleep(100);
      continue;
    }
    // Never follow a target beyond the railing. A shot is also useful
    // when the cage cuts off every stand with a clear swing.
    if (blaze) {
      const at = blaze.position.floored();
      const inside = Math.max(Math.abs(at.x - spawner.x), Math.abs(at.z - spawner.z)) <= 2 &&
        at.y >= spawner.y && at.y <= spawner.y + 2;
      if (inside) {
        const here = bot.entity.position.floored();
        const stands = floor().filter(p => !p.equals(here) && center(p).distanceTo(blaze.position) < BLAZE_CLOSE - 0.25 &&
          canSeePoint(world, center(p).offset(0, 1.62, 0), blaze.position.offset(0, 0.9, 0), BLAZE_CLOSE + 1));
        if (await walk(stands, () => pauseWork() || !visibleBlaze(blaze)) || danger()) continue;
        if (stop()) break;
        if (!visibleBlaze(blaze)) continue;
      }
      if (stop()) break;
      if (hasBlazeBow() && (inside || lastHit || !clearing.some(p => knownBlock(p)?.name === "glowstone"))) {
        const shot = await shoot(blaze, () => !pauseWork());
        if (interrupted()) return;
        guardFrom();
        if (shot) {
          lastHit = Date.now();
          continue;
        }
        if (danger()) continue;
      }
      if (inside || lastHit) break;
    }
    const rod = rodsLying(spawner, PICK_UP_ARRIVING).find(r => !missed.has(r.id));
    if (!checked && !lastHit && (!rod || blaze)) {
      checked = await walk(posts, () => pauseWork() || (!blaze && !!seen()));
      if (!checked && !pauseWork() && (blaze || !seen())) break;
      continue;
    }
    if (rod && !blaze) {
      const near = [...floor(), ...passage].filter(p => center(p).distanceTo(rod.position) <= 1.25);
      const same = near.filter(p => p.equals(rod.position.floored()));
      for (const spots of [same, near.filter(p => !same.includes(p))]) {
        if (!rod.isValid || stop() || seen()) break;
        if (await walk(spots, () => stop() || !!seen() || !rod.isValid)) await sleep(250);
      }
      if (!interrupted() && !seen()) missed.add(rod.id);
      continue;
    }
    // Allow a killed blaze's drop to appear before going back to heal.
    if (lastHit) {
      if (Date.now() - lastHit < SWING_MS * 2) {
        await sleep(100);
        continue;
      }
      break;
    }
    const left = clearing.filter(p => knownBlock(p)?.name === "glowstone" && safeGlowstone(p));
    if (!left.length) {
      // The cage can hide a blaze or a drop from the bottom of the stairs.
      if (!lookedInside && !blaze) {
        lookedInside = true;
        const front = floor().filter(p => p.distanceTo(spawner) <= 1.5);
        await walk(front, () => stop() || !!seen());
        continue;
      }
      break;
    }
    const here = bot.entity.position.floored();
    const key = here.toString();
    if (!tried.has(key)) {
      tried.add(key);
      await clearSpawner(spawner, left, pauseWork, until);
      if (pauseWork()) continue;
      if (left.some(p => knownBlock(p)?.name !== "glowstone")) {
        missed.clear();
        continue;
      }
    }
    const stands = floor().filter(p => !tried.has(p.toString()) && left.some(q => {
      const block = knownBlock(q);
      return block && canSee(world, center(p).offset(0, 1.62, 0), block, REACH);
    }));
    if (!await walk(stands, pauseWork) && !danger()) break;
  }
  if (interrupted()) return;
  const at = bot.entity.position.floored();
  const picked = count("blaze_rod") - had;
  const back = await walk([nook], interrupted);
  if (interrupted()) return;
  const left = rodsLying(spawner, PICK_UP_ARRIVING).map(r => r.position.floored()).join(", ");
  const why = reason || blocked || (picked ? "rod collected" : left ? "rod beyond reach" : "room checked");
  console.log(`Blazes: back from ${at} (${why}), ${picked} rods picked up, in cover: ${back}, rods left: ${left || "none"}.`);
}

/** By the spawner till it has `goal` rods or `turnBack()` says; true once it has them. */
async function blazeJob(tripStop: () => string | null, goal: number): Promise<boolean | Failed> {
  if (dimensionNow() !== "the_nether") return false;
  const { getLastDeath } = await import("../../actions/recovery");
  const death = getLastDeath();
  const lying = endgame().netherDropped ?? (death && /nether/.test(death.dimension) && !death.burned ? death.position : null);
  if (lying) {
    await recoverNetherDrops(new Vec3(lying.x, lying.y, lying.z), tripStop);
    return false;
  }
  const turnBack = () => tripStop() ?? (!count("shield") && shieldUsesLeft() <= KEEP.trip.shieldUsesForReturn
    ? "saving my last shield for the way home" : null);
  const { alongCoveredWay, downToTheFortress } = await import("./netherTunnels");
  if (!(await downToTheFortress())) {
    console.log("Blazes: couldn't get down my way to the fortress.");
    return false;
  }
  const spawner = await findSpawner(turnBack);
  if (isCommandCancelled() || !bot.entity || dimensionNow() !== "the_nether" || turnBack()) return false;
  if (!spawner) {
    report("I checked the loaded part of the fortress twice. No blaze spawner in sight yet.");
    return false;
  }
  // Its way there walled in and roofed first: never along the open bridge
  const { coverWayToSpawner } = await import("./netherTunnels");
  const stopBuilding = () => turnBack() ?? (bot.health < BACK_TO_HEAL ? "too hurt to keep building" : null);
  const covered = await coverWayToSpawner(spawner, stopBuilding);
  if (covered !== true) return covered;
  // (its walled-in spot once there is one, else the end of its covered way,
  // walled already: it goes nowhere off that)
  const wayEnd = (endgame().spawnerWay?.path ?? []).at(-1);
  const toPost = (stopWhen?: () => boolean): Promise<ActionResult> => {
    const post = endgame().blazePost ?? wayEnd;
    return goTo(post ? new pf.goals.GoalBlock(post.x, post.y, post.z) : new pf.goals.GoalNear(spawner.x, spawner.y, spawner.z, POST),
      stopWhen ? { stopWhen, timeoutMs: LURE_MS } : {});
  };
  await alongCoveredWay(endgame().spawnerWay?.path ?? []);
  const enclosed = () => !!wayEnd && !!endgame().blazeSpawnerLit && !!endgame().spawnerNook &&
    knownBlock(spawner)?.name === "spawner" && enclosedPlatform(spawner, wayEnd, p => knownBlock(p)?.name);
  // Start the next visit behind the bend. The room walk takes over from there.
  const waiting = enclosed() ? endgame().spawnerNook : null;
  const atPost = waiting ? await goTo(new pf.goals.GoalBlock(waiting.x, waiting.y, waiting.z)) : await toPost();
  if (isCommandCancelled() || !bot.entity || dimensionNow() !== "the_nether" || turnBack()) return false;
  if (waiting ? !atPost.ok : bot.entity.position.distanceTo(spawner.offset(0.5, 0.5, 0.5)) > POST + 2) {
    report("I couldn't get to the blaze spawner.");
    console.log(`Blazes: to my spot from ${bot.entity.position.floored()}: ${atPost.ok ? "got there, but not by the spawner" : describeFailure(atPost)}.`);
    return false;
  }
  report("I'm by the blaze spawner.");
  const { holdPosition } = await import("../../managers/stuckWatch");
  const { collectDrops } = await import("../../actions/pickup");
  const fitToFetch = () => bot.entity && dimensionNow() === "the_nether" && bot.health >= BACK_TO_HEAL && !isAnyReflexActive() && !isCommandCancelled();
  const pickupStop = () => {
    const before = reflexTakeovers();
    return () => before !== reflexTakeovers() || !fitToFetch();
  };
  const { bestMeleeWeapon } = await import("../../actions/combat");
  // No swarm from it: the spawner lit up first
  if (!endgame().blazeSpawnerLit) {
    if (itemsNear(PICK_UP_ARRIVING)) await collectDrops(PICK_UP_ARRIVING, { stopWhen: pickupStop() });
    await toPost();
    const lit = await lightUp(spawner);
    if (lit > 0) await noteEndgame({ blazeSpawnerLit: true });
    report(`I've put ${lit} torches on and round the blaze spawner, so no swarm comes from it.`);
  }
  // (its covered way bent into an L: a nook off it, out of the room's sight, to wait in)
  const { buildNook } = await import("./netherTunnels");
  await buildNook();
  const { cells: clearing, approach } = spawnerClearing(spawner);
  const skeleton = () => {
    const eyes = bot.entity.position.offset(0, 1.62, 0);
    return Object.values(bot.entities).some(e => e.name === "wither_skeleton" && e.isValid &&
      canSeePoint(bot.world as unknown as SightWorld, eyes, e.position.offset(0, 1.2, 0), SHOOT_RANGE));
  };
  const clearHere = (stop: () => boolean) => clearSpawner(spawner, clearing,
    () => stop() || !!turnBack() || skeleton() || !!blazeWithin(SHOOT_RANGE));

  // Then back round its last turn, to wait for them in its way
  const trap = trapSpot(spawner) ?? wayEnd ?? null;
  // The corner of its L: the cell of its way beside its nook. Seen at its spot, it steps back there, so a blaze
  // has to come into line with its way to see it again, one at a time, and it fights from there
  const nook = endgame().spawnerNook;
  const corner = nook ? ((endgame().spawnerWay?.path ?? []) as P3[]).find((p) => p.y === nook.y && Math.abs(p.x - nook.x) + Math.abs(p.z - nook.z) === 1) ?? null : null;
  const closeRoom = !!corner && enclosed();
  console.log(`Blazes: ${closeRoom ? "sword inside the enclosed room" : "bow from cover"}, ${count("arrow")} arrows.`);
  if (endgame().enclosedBlazeRoom !== closeRoom) await noteEndgame({ enclosedBlazeRoom: closeRoom });
  if (!closeRoom && !waiting && atPost.ok && hasBlazeBow()) await clearHere(pickupStop());
  const leftToClear = () => clearing.filter(p => knownBlock(p)?.name === "glowstone").length;
  let cleanupDue = !!corner && leftToClear() > 0;
  const toTrap = async (): Promise<void> => {
    if (trap) await goTo(new pf.goals.GoalBlock(trap.x, trap.y, trap.z));
    else await toPost();
  };
  if (!closeRoom || bot.health < SET_OFF_HEALTH) await toTrap();
  if (!closeRoom && trap) console.log(`Blazes: waiting for them in my covered way at ${trap.x}, ${trap.y}, ${trap.z}.`);
  if (!closeRoom || waiting) await fillUp();
  let lastSwing = 0;
  let blazeSeenAt = Date.now();
  let lastNote = 0;
  let lastLure = 0;
  // (the last time it shot or swung at one: one hovering out of reach with no arrows left doesn't count as a fight)
  let lastEngaged = Date.now();
  const outOfReach = new Set<number>();
  let nextVisit = 0;
  while (!isCommandCancelled() && dimensionNow() === "the_nether" && rodsOwned() < goal) {
    const why = turnBack();
    if (why) {
      report(`Leaving the blazes: ${why}.`);
      break;
    }
    holdPosition(5_000); // waiting for blazes by their spawner is standing still on purpose
    if (isAnyReflexActive()) {
      blazeSeenAt = lastEngaged = Date.now();
      await sleep(100);
      continue;
    }
    // (its shield broke: the spare up at once)
    if (!shieldInHand() && count("shield") > 0) await equipItem("shield", "off-hand");
    if (closeRoom && nook && wayEnd) {
      const inCover = () => bot.entity.position.floored().equals(new Vec3(nook.x, nook.y, nook.z));
      if (!inCover() && (bot.health < SET_OFF_HEALTH || nextVisit > 0)) {
        guardFrom();
        await toTrap();
        if (isCommandCancelled() || !bot.entity || dimensionNow() !== "the_nether" || !inCover()) break;
      }
      if (inCover()) await heal();
      if (isCommandCancelled() || isAnyReflexActive() || turnBack()) continue;
      if (bot.health < SET_OFF_HEALTH || Date.now() < nextVisit) {
        guardFrom();
        await sleep(250);
        continue;
      }
      if (!count("diamond_sword", "iron_sword")) break;
      if (!enclosed()) {
        await noteEndgame({ enclosedBlazeRoom: false });
        break;
      }
      const before = reflexTakeovers();
      const interrupted = () => before !== reflexTakeovers() || isAnyReflexActive() || isCommandCancelled() ||
        !bot.entity || bot.health <= 0 || dimensionNow() !== "the_nether";
      const had = count("blaze_rod");
      const remaining = leftToClear();
      holdPosition(3 * LURE_MS);
      await withBlazeLure(3 * LURE_MS, () => fightInRoom(spawner, wayEnd, nook, clearing, goal, interrupted, turnBack, skeleton));
      if (!bot.entity || dimensionNow() !== "the_nether" || isCommandCancelled()) break;
      if (!interrupted() && count("blaze_rod") > had) chatter(`${count("blaze_rod")} blaze rods so far.`, "blazes");
      // A guarded drop can stay visible through many visits. Only hurry
      // back when the last trip actually opened space or brought a rod.
      const progress = leftToClear() < remaining || count("blaze_rod") > had;
      nextVisit = Date.now() + (progress && (leftToClear() || rodsLying(spawner, PICK_UP_ARRIVING).length) ? 1_000 : QUIET_MS);
      continue;
    }
    if (!hasBlazeBow() && !blazeWithin(BLAZE_CLOSE)) {
      report("I need arrows for the open blaze platform. Heading home.");
      break;
    }
    await heal();
    // Hurt at its spot: back round the bend out of their sight to heal, out again later
    const postAt = endgame().blazePost ?? wayEnd;
    const near = (c: P3 | null | undefined): boolean => !!c && bot.entity.position.distanceTo(new Vec3(c.x + 0.5, c.y, c.z + 0.5)) < 2;
    if (trap && bot.health < BACK_TO_HEAL && (near(postAt) || (near(corner) && !near(trap)))) {
      console.log(`Blazes: back round the bend to heal (health ${bot.health.toFixed(0)}).`);
      await toTrap();
      lastEngaged = Date.now();
      continue;
    }
    const apples = count("golden_apple", "enchanted_golden_apple");
    // (the food it packed to heal by instead of golden apples keeps it fighting longer, as that was its point)
    const onFood = apples < LEAVE_APPLES && carriedHealing() >= HEAL_SATURATION / 2;
    if (apples < LEAVE_APPLES && bot.health <= (onFood ? LEAVE_AT_ON_FOOD : LEAVE_AT)) {
      report(`Leaving the blazes: I'm hurt with ${apples} golden apple${apples === 1 ? "" : "s"} left${onFood ? " and little else to heal by" : ""}.`);
      break;
    }
    const blaze = blazeWithin(SHOOT_RANGE);
    if (blaze) blazeSeenAt = Date.now();
    // (a line every half minute: what it sees, so a quiet trip can be told from a busy one)
    if (Date.now() - lastNote >= NOTE_MS) {
      lastNote = Date.now();
      const all = Object.values(bot.entities).filter((e) => e.name === "blaze" && e.isValid);
      const near = all.filter((e) => e.position.distanceTo(bot.entity.position) <= 32).length;
      console.log(`Blazes: ${all.length} loaded, ${near} within 32, ${blazesWithin(SHOOT_RANGE).length} in sight; ${count("blaze_rod")} rods on me, ${rodsLying(bot.entity.position, 12).length} lying near${rodsLying(bot.entity.position, 12).map((r) => ` (${r.position.x.toFixed(0)}, ${r.position.y.toFixed(0)}, ${r.position.z.toFixed(0)}${outOfReach.has(r.id) ? ", left" : ""})`).join("")}; health ${bot.health.toFixed(0)}, ${count("arrow")} arrows.`);
    }
    if (blaze) {
      const interrupted = pickupStop();
      const distance = () => blaze.position.distanceTo(bot.entity.position);
      if (distance() > BLAZE_CLOSE && hasBlazeBow()) {
        if (!interrupted() && !chargingBlaze() && await shoot(blaze, () => !interrupted() && !turnBack())) lastEngaged = Date.now();
      } else if (distance() <= 3.5 && Date.now() - lastSwing >= SWING_MS) {
        const sword = bestMeleeWeapon(bot.inventory.items(), true);
        if (sword && (await equipItem(sword.name, "hand")).ok && !isAnyReflexActive() &&
            (await lookAt(blaze.position.offset(0, 0.9, 0))).ok && !isAnyReflexActive() && !isCommandCancelled() &&
            visibleBlaze(blaze, hasBlazeBow() ? BLAZE_CLOSE : 3.5)) {
          stopUsingItem();
          hitEntity(blaze);
          lastSwing = lastEngaged = Date.now();
        }
      }
      if (!isAnyReflexActive() && !isCommandCancelled()) guardFrom();
      await sleep(100);
      continue;
    }
    guardFrom();
    if (fitToFetch() && rodsNear(outOfReach)) {
      const here = rodsLying(bot.entity.position, PICK_UP).filter((r) => !outOfReach.has(r.id));
      const stopWhen = pickupStop();
      await collectDrops(PICK_UP, { stopWhen });
      // A fight can take over before the pickup walk reaches the rod.
      if (!stopWhen()) {
        for (const r of here) if (r.isValid && bot.entities[r.id]) outOfReach.add(r.id);
      } else blazeSeenAt = lastEngaged = Date.now();
      if (fitToFetch()) await toTrap();
      chatter(`${count("blaze_rod")} blaze rods so far.`, "blazes");
      continue;
    }
    // Quiet a while: out to the rods by the end of its way and back
    const end = wayEnd ? new Vec3(wayEnd.x, wayEnd.y, wayEnd.z) : null;
    // (one it found no way to, on top of the spawner or behind its fence, is left)
    const fetchable = (): Entity[] => (end ? rodsLying(end, RODS_ROUND).filter((r) => !outOfReach.has(r.id)) : []);
    const fetch = fitToFetch() && Date.now() - blazeSeenAt > QUIET_MS && fetchable().length > 0;
    // Blazes only go for what they can see, and its spot round the turn is out of sight of their room: with some
    // about and none come, out to its walled spot a few seconds with its shield up, back round the turn once one sees it
    const about = Object.values(bot.entities).filter((e) => e.name === "blaze" && e.isValid && e.position.distanceTo(bot.entity.position) <= 32).length;
    // The bend hides the room. Eight quiet seconds there can come before
    // the first lure, even with several blazes watching the dropped rods.
    const lureDue = (about > 0 || cleanupDue) && bot.health >= BACK_TO_HEAL && Date.now() - lastEngaged > LURE_AFTER_MS && Date.now() - lastLure > LURE_EVERY_MS;
    // Repeated checks for a guarded rod must not reset the lure timer.
    const checkRoom = !!corner && fetch && !lureDue;
    if (checkRoom || lureDue) {
      const interrupted = pickupStop();
      let clear = false;
      if (lureDue) lastLure = Date.now();
      const lure = async (): Promise<void> => {
        // A nearby blaze behind the wall cannot see the bot yet.
        let seen: string | undefined;
        const inSight = (): boolean => {
          if (seen) return true;
          if (skeleton()) seen = "wither skeleton";
          else if (blazesWithin(SHOOT_RANGE).length) seen = "blaze";
          return !!seen;
        };
        fighting.guard();
        const reached = await toPost(corner ? () => interrupted() || inSight() : undefined);
        if (checkRoom && reached.ok && !interrupted() && !inSight()) {
          clear = true;
          return;
        }
        const until = Date.now() + LURE_MS;
        if (!checkRoom && reached.ok && !interrupted() && !inSight() && clearing.length) {
          const before = leftToClear();
          const health = bot.health;
          const stop = () => interrupted() || inSight() || !!turnBack() || !shieldInHand() || bot.health < health || Date.now() >= until;
          const walk = corner && cleanupDue && !stop() ? clearingWalk(approach, clearing) : null;
          if (walk && corner) {
            await clearFromEntrance(walk, corner, spawner, clearing, stop);
            blazeSeenAt = Date.now();
          } else await clearHere(stop);
          const left = leftToClear();
          cleanupDue = !!corner && left > 0 && (left < before || !!seen || interrupted());
          if (walk) return;
        }
        while (!checkRoom && Date.now() < until && !interrupted() && !inSight()) {
          guardFrom();
          await sleep(100);
        }
        // Take one clear shot during the short look round the corner.
        // A check for dropped rods never keeps the bot out in the open.
        if (corner && !checkRoom && seen === "blaze") {
          const showUntil = Date.now() + SHOW_SHIELD_MS;
          const health = bot.health;
          const safe = () => Date.now() < showUntil && !interrupted() && !turnBack() &&
            shieldInHand() && bot.health >= health && !skeleton();
          const [one, other] = blazesWithin(SHOOT_RANGE);
          if (one && !other) {
            const alone = () => safe() && one.position.distanceTo(bot.entity.position) > 3 &&
              blazesWithin(SHOOT_RANGE).length === 1;
            if (hasBlazeBow()) {
              if (await shoot(one, alone)) lastEngaged = Date.now();
            } else {
              while (alone() && !chargingBlaze()) {
                guardFrom();
                await sleep(100);
              }
            }
          }
          if (!interrupted()) guardFrom();
        }
        if (interrupted()) {
          blazeSeenAt = lastEngaged = Date.now();
          return;
        }
        blazeSeenAt = Date.now();
        if (!seen) {
          console.log("Blazes: back to cover (none came in sight).");
          return toTrap();
        }
        if (!corner) return;
        fighting.guard();
        const back = await goTo(new pf.goals.GoalBlock(corner.x, corner.y, corner.z), { timeoutMs: LURE_MS, stopWhen: interrupted });
        console.log(`Blazes: saw a ${seen}. Back at the corner: ${back.ok ? "yes" : describeFailure(back)}.`);
      };
      if (corner) await withBlazeLure(3 * LURE_MS, lure);
      else await lure();
      if (!clear || interrupted() || turnBack()) continue;
      console.log("Blazes: room looks clear from the post, going for rods.");
    }
    if (fetch) {
      const had = count("blaze_rod");
      const stopWhen = pickupStop();
      for (const rod of fetchable()) {
        if (stopWhen() || blazesWithin(SHOOT_RANGE).length) break;
        if (!rod.isValid || bot.entities[rod.id] !== rod) continue;
        const went = await goTo(new pf.goals.GoalNear(rod.position.x, rod.position.y, rod.position.z, 1), { timeoutMs: 8_000, stopWhen });
        // The walk's time limit keeps running while combat has the body.
        if (isCommandCancelled() || !bot.entity || dimensionNow() !== "the_nether") break;
        if (!went.ok && rod.isValid && bot.entities[rod.id] === rod) {
          const interrupted = stopWhen() || went.reason === "interrupted";
          console.log(`Blazes: walk to a rod at ${rod.position.floored()} failed (${describeFailure(went)}). ${interrupted ? "Trying again after the fight." : "Leaving it."}`);
          if (interrupted) break;
          outOfReach.add(rod.id);
        }
        if (stopWhen()) break;
        await collectDrops(PICK_UP, { stopWhen });
        if (went.ok) await clearHere(stopWhen);
      }
      if (fitToFetch()) await toTrap();
      if (count("blaze_rod") > had) chatter(`${count("blaze_rod")} blaze rods so far.`, "blazes");
      blazeSeenAt = Date.now();
      continue;
    }
    await sleep(250);
  }
  stopUsingItem();
  if (!closeRoom && fitToFetch() && !turnBack() && rodsNear()) await collectDrops(PICK_UP, { stopWhen: pickupStop() });
  const have = rodsOwned();
  if (have >= goal) report(`I have ${have} blaze rods.`);
  return have >= goal;
}
