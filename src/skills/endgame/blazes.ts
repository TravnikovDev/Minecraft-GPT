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
import { STOP_COLLECTING } from "../../core/limits";
import { chatter, report } from "../../core/narrator";
import { fighting, shieldInHand } from "../../core/plugins";
import { consumeItem, equipItem, goTo, hitEntity, knownBlock, lookAt, stopUsingItem, useHeldItemToward } from "../../core/primitives";
import { canSeePoint, type SightWorld } from "../../actions/sight";
import { type ActionResult, describeFailure, fail, ok } from "../../core/result";
import { getMemory } from "../../managers/persistenceManager";
import { count, dimensionNow, endgame, noteEndgame } from "./state";
import { carriedHealing, HEAL_SATURATION } from "./healing";
import { CLIMB, filling, saturation } from "../tripGear";
import { regenerating } from "../../actions/upkeep";
import type { P3 } from "./geometry";

// How far round the bottom of its shaft it looks for the spawner (chunks: all it has in view; a fortress spreads that far)
const SPAWNER_ROUND = 10;
// It stands this close to the spawner, and hits blazes this close to it
// (feet to feet: they hover a few blocks up, and the server takes a hit from
// up to 6 blocks off; at 3.4 they stayed just out of it and it only burned)
const POST = 2;
const REACH = 5.8;
// Swords hit hardest once their swing is back (diamond: 1.6 a second)
const SWING_MS = 650;
// Out of its sword's reach, blazes this near (and in sight) are shot
const SHOOT_RANGE = 16;
// A bow drawn this long shoots at full power
const DRAW_MS = 1_100;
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
// Its things from a death this near the spawner are walked to on the way
const DROPS_BY_SPAWNER = 16;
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
const LURE_EVERY_MS = 30_000;
// Its covered way is walked in legs this long
const WAY_LEG = 30;
// Fighting from its walled spot, it goes back round the bend below this health
const BACK_TO_HEAL = 12;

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
  const went = await netherTrip((turnBack) => blazeJob(turnBack, goal), { blazes: true });
  if (rodsOwned() >= goal) return ok();
  return went.ok ? fail("partial", `${rodsOwned()} of ${goal} blaze rods`) : went;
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
    if ((bot.food ?? 20) < 20 && meal) await consumeItem(meal);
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
  await noteEndgame({ blazeSpawner: { x: at.x, y: at.y, z: at.z } });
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
  if (!what) return;
  // (the shield down: nothing else is used while it's up)
  fighting.stop();
  stopUsingItem();
  const ate = await consumeItem(what);
  if (ate.ok) console.log(`Blazes: ate a ${what.replace(/_/g, " ")} (health ${bot.health.toFixed(0)}).`);
}

/** The blazes within `range` (in sight, past its sword's reach), nearest first. */
function blazesWithin(range: number): Entity[] {
  const me = bot.entity.position;
  const eyes = me.offset(0, 1.62, 0);
  return Object.values(bot.entities)
    .filter((e) => e.name === "blaze" && e.isValid && e.position.distanceTo(me) <= range && (e.position.distanceTo(me) <= REACH || canSeePoint(bot.world as unknown as SightWorld, eyes, e.position.offset(0, 0.9, 0), range + 1)))
    .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me));
}
/** The blaze nearest it within `range` (in sight, past its sword's reach). */
const blazeWithin = (range: number): Entity | null => blazesWithin(range)[0] ?? null;

// A blaze about to fire glows: the first bit of its flags (entity data 16)
const FLAGS = 16;
const charging = (e: Entity): boolean => (Number((e.metadata as unknown as unknown[])[FLAGS] ?? 0) & 1) === 1;
/** A blaze in sight about to fire at it, if any. */
const chargingBlaze = (): Entity | null => blazesWithin(SHOOT_RANGE).find(charging) ?? null;

/**
 * Its shield up, turned toward the blaze about to fire (else the nearest
 * one): a shield only stops what comes at its front, and a blocked fireball
 * doesn't set it alight.
 */
function guardFrom(): void {
  const toward = chargingBlaze() ?? blazeWithin(SHOOT_RANGE);
  if (toward) void lookAt(toward.position.offset(0, (toward.height ?? 1.8) / 2, 0)).catch(() => {});
  fighting.guard();
}

/** One full-power arrow at a blaze, aimed over it for the drop (a full-power arrow falls about d²/360 blocks over d). */
async function shoot(blaze: Entity): Promise<void> {
  const aim = (): Vec3 => {
    const d = blaze.position.distanceTo(bot.entity.position);
    return blaze.position.offset(0, 0.9 + (d * d) / 360, 0);
  };
  if (bot.heldItem?.name !== "bow" && !(await equipItem("bow", "hand")).ok) return;
  stopUsingItem(); // (the shield down: the bow is drawn instead)
  if (!(await useHeldItemToward(aim())).ok) return;
  // A blaze charging while it draws (a draw takes over a second, time enough
  // to charge and fire): the bow let go at once and the shield up toward it
  // (drawing, it took every fireball with its shield down)
  const until = Date.now() + DRAW_MS;
  while (Date.now() < until) {
    if (chargingBlaze()) {
      stopUsingItem();
      guardFrom();
      return;
    }
    await sleep(50);
  }
  // It has moved: aimed again just before it lets go
  if (blaze.isValid) await lookAt(aim()).catch(() => {});
  stopUsingItem();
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
    if (!meal || !(await consumeItem(meal)).ok) break;
  }
}

/**
 * Its spot by the spawner walled in: blazes fire at what they see, so with
 * both sides, its back (feet and head high) and a roof of its blocks, they
 * come only from the front, where its shield is. Only into air: nothing of
 * the fortress is broken. Kept (endgame.blazePost), and made whole again on
 * every trip. Where it stands is its spot the first time.
 */
async function walledIn(spawner: Vec3): Promise<void> {
  const kept = endgame().blazePost;
  const stand = kept ? new Vec3(kept.x, kept.y, kept.z) : bot.entity.position.floored();
  const air = (p: Vec3): boolean => /air$/.test(knownBlock(p)?.name ?? "");
  if (!kept && (knownBlock(stand.offset(0, -1, 0))?.boundingBox !== "block" || !air(stand.offset(0, 1, 0)))) return;
  const dx = spawner.x - stand.x;
  const dz = spawner.z - stand.z;
  const front = Math.abs(dx) >= Math.abs(dz) ? new Vec3(Math.sign(dx) || 1, 0, 0) : new Vec3(0, 0, Math.sign(dz) || 1);
  const sides = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)].filter((d) => !d.equals(front));
  const back = front.scaled(-1);
  // Walls bottom up, then a block over its back wall and the roof against it
  // Where the front is a step up (the spawner's room) the exit stays plain: its sides only, no roof of its own
  // (its way's roof is a block higher there, openFront), so it steps up and in for the rods
  const stepUp = knownBlock(stand.plus(front))?.boundingBox === "block";
  const walls = [...sides.map((d) => stand.plus(d)), ...sides.map((d) => stand.plus(d).offset(0, 1, 0))];
  const cells = stepUp ? walls : [...walls, stand.plus(back).offset(0, 2, 0), stand.offset(0, 2, 0)];
  if (!kept) await noteEndgame({ blazePost: { x: stand.x, y: stand.y, z: stand.z } });
  const { placeBlockResult } = await import("../../actions/blockPlacing");
  let put = 0;
  // (never where it walks in its covered way: its way back)
  const { wayRoom } = await import("./netherTunnels");
  const way = new Set(wayRoom((endgame().spawnerWay?.path ?? []) as { x: number; y: number; z: number }[]).map((c) => `${c.x},${c.y},${c.z}`));
  for (const c of cells) {
    if (isCommandCancelled()) break;
    if (!air(c) || way.has(`${c.x},${c.y},${c.z}`)) continue;
    const block = CLIMB.find((n) => count(n) > 0);
    if (!block) break;
    if ((await placeBlockResult(block, c.x, c.y, c.z, "side")).ok) put++;
  }
  if (put > 0) report(`I've walled in my spot by the blaze spawner (${put} blocks): blazes can only come at me from the front, where my shield is.`);
}

/** By the spawner till it has `goal` rods or `turnBack()` says; true once it has them. */
async function blazeJob(turnBack: () => string | null, goal: number): Promise<boolean> {
  if (dimensionNow() !== "the_nether") return false;
  // Its things where it died in the Nether (not in lava: those burned),
  // anywhere on its ways there: picked up first, then home with them to heal
  // and set off again whole. By the spawner, that's done once it's there.
  const { getLastDeath, clearLastDeath } = await import("../../actions/recovery");
  const death = getLastDeath();
  const diedThere = death && /nether/.test(death.dimension) && !death.burned ? death.position : null;
  const lying = endgame().netherDropped ?? diedThere;
  const known = endgame().blazeSpawner;
  if (lying && !(known && new Vec3(known.x, known.y, known.z).distanceTo(new Vec3(lying.x, lying.y, lying.z)) <= DROPS_BY_SPAWNER)) {
    const at = new Vec3(lying.x, lying.y, lying.z);
    report(`Going for my things where I died, at ${at.floored()}, first.`);
    // On the fortress side: down its tunnel and its ladder first (its walks
    // there keep to its own ways, and a walk can't plan down its ladder)
    const { onFortressSide } = await import("./netherTrip");
    const { downToTheFortress } = await import("./netherTunnels");
    const down = !onFortressSide(at) || (await downToTheFortress());
    // (from its tunnel or the bridge beside it)
    const went = down ? await goTo(new pf.goals.GoalNear(at.x, at.y, at.z, 3)) : fail("unreachable", "I couldn't get down my way to the fortress");
    if (isCommandCancelled()) return false;
    const { pickupNearbyItems } = await import("../../actions/pickup");
    await pickupNearbyItems(bot, PICK_UP_ARRIVING);
    // (one go: a way there that isn't there doesn't hold up every trip)
    await noteEndgame({ netherDropped: undefined });
    if (diedThere) clearLastDeath();
    report(went.ok ? "I have my things back from where I died; home with them before I try the blazes again." : `I couldn't get to my things where I died (${went.detail ?? went.reason}); on to the blazes next time.`);
    return false;
  }
  const { downToTheFortress } = await import("./netherTunnels");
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
  const { coverWayToSpawner, openFront } = await import("./netherTunnels");
  if (!(await coverWayToSpawner(spawner, turnBack))) return false;
  await openFront(spawner);
  // (its walled-in spot once there is one, else the end of its covered way,
  // walled already: it goes nowhere off that)
  const wayEnd = (endgame().spawnerWay?.path ?? []).at(-1);
  const toPost = (): Promise<ActionResult> => {
    const post = endgame().blazePost ?? wayEnd;
    return post ? goTo(new pf.goals.GoalBlock(post.x, post.y, post.z)) : goTo(new pf.goals.GoalNear(spawner.x, spawner.y, spawner.z, POST));
  };
  // Along its covered way in legs first (one walk of over a hundred blocks along it found no way in time)
  const wayPath = (endgame().spawnerWay?.path ?? []) as P3[];
  if (wayPath.length > 0) {
    const me = bot.entity.position;
    let from = 0;
    wayPath.forEach((p, k) => {
      if (new Vec3(p.x + 0.5, p.y, p.z + 0.5).distanceTo(me) < new Vec3(wayPath[from]!.x + 0.5, wayPath[from]!.y, wayPath[from]!.z + 0.5).distanceTo(me)) from = k;
    });
    for (let k = Math.min(from + WAY_LEG, wayPath.length - 1); k < wayPath.length - 1 && !isCommandCancelled(); k = Math.min(k + WAY_LEG, wayPath.length - 1)) {
      const p = wayPath[k]!;
      const went = await goTo(new pf.goals.GoalBlock(p.x, p.y, p.z));
      if (!went.ok && new Vec3(p.x + 0.5, p.y, p.z + 0.5).distanceTo(bot.entity.position) > 2) {
        console.log(`Blazes: along my covered way to step ${k} at (${p.x}, ${p.y}, ${p.z}) from ${bot.entity.position.floored()}: ${describeFailure(went)}.`);
        break;
      }
    }
  }
  const atPost = await toPost();
  if (bot.entity.position.distanceTo(spawner.offset(0.5, 0.5, 0.5)) > POST + 2) {
    report("I couldn't get to the blaze spawner.");
    console.log(`Blazes: to my spot from ${bot.entity.position.floored()}: ${atPost.ok ? "got there, but not by the spawner" : describeFailure(atPost)}.`);
    return false;
  }
  report("I'm by the blaze spawner.");
  const { holdPosition } = await import("../../managers/stuckWatch");
  const { pickupNearbyItems } = await import("../../actions/pickup");
  const { bestMeleeWeapon } = await import("../../actions/combat");
  // After a death there: only its things picked up, then home to heal and
  // set off again whole (never straight on into the fight it lost)
  const lastDeath = getLastDeath();
  const diedHere = lastDeath && /nether/.test(lastDeath.dimension) && !lastDeath.burned && lastDeath.position.distanceTo(spawner) <= DROPS_BY_SPAWNER ? lastDeath.position : null;
  const dropped = endgame().netherDropped ?? diedHere;
  if (dropped) {
    const at = new Vec3(dropped.x, dropped.y, dropped.z);
    if (at.distanceTo(spawner) <= DROPS_BY_SPAWNER) await goTo(new pf.goals.GoalNear(at.x, at.y, at.z, 1));
    await pickupNearbyItems(bot, PICK_UP_ARRIVING);
    await noteEndgame({ netherDropped: undefined });
    if (diedHere) clearLastDeath();
    report("I have my things back from where I died; home to heal before I try the blazes again.");
    return false;
  }
  // No swarm from it: the spawner lit up first
  if (!endgame().blazeSpawnerLit) {
    if (itemsNear(PICK_UP_ARRIVING)) await pickupNearbyItems(bot, PICK_UP_ARRIVING);
    await toPost();
    const lit = await lightUp(spawner);
    if (lit > 0) await noteEndgame({ blazeSpawnerLit: true });
    report(`I've put ${lit} torches on and round the blaze spawner, so no swarm comes from it.`);
  }
  await walledIn(spawner);
  // (its covered way bent into an L: a nook off it, out of the room's sight, to wait in)
  const { buildNook } = await import("./netherTunnels");
  await buildNook();
  // Then back round its last turn, to wait for them in its way
  const trap = trapSpot(spawner) ?? wayEnd ?? null;
  // The corner of its L: the cell of its way beside its nook. Seen at its spot, it steps back there, so a blaze
  // has to come into line with its way to see it again, one at a time, and it fights from there
  const nook = endgame().spawnerNook;
  const corner = nook ? ((endgame().spawnerWay?.path ?? []) as P3[]).find((p) => p.y === nook.y && Math.abs(p.x - nook.x) + Math.abs(p.z - nook.z) === 1) ?? null : null;
  const toCorner = async (): Promise<void> => {
    if (corner) await goTo(new pf.goals.GoalBlock(corner.x, corner.y, corner.z));
  };
  const toTrap = async (): Promise<void> => {
    if (trap) await goTo(new pf.goals.GoalBlock(trap.x, trap.y, trap.z));
    else await toPost();
  };
  await toTrap();
  if (trap) console.log(`Blazes: waiting for them in my covered way at ${trap.x}, ${trap.y}, ${trap.z}.`);
  await fillUp();
  let lastSwing = 0;
  let blazeSeenAt = Date.now();
  let lastNote = 0;
  let lastLure = 0;
  // (the last time it shot or swung at one: one hovering out of reach with no arrows left doesn't count as a fight)
  let lastEngaged = Date.now();
  const outOfReach = new Set<number>();
  while (!isCommandCancelled() && dimensionNow() === "the_nether" && rodsOwned() < goal) {
    const why = turnBack();
    if (why) {
      report(`Leaving the blazes: ${why}.`);
      break;
    }
    holdPosition(5_000); // waiting for blazes by their spawner is standing still on purpose
    // (its shield broke: the spare up at once)
    if (!shieldInHand() && count("shield") > 0) await equipItem("shield", "off-hand");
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
    // Out of its sword's reach (flown off): the bow
    if (blaze && blaze.position.distanceTo(bot.entity.position) > REACH) {
      // (never a bow drawn while one is about to fire: the shield goes its way)
      if (count("bow") > 0 && count("arrow") > 0 && !chargingBlaze()) {
        await shoot(blaze);
        lastEngaged = Date.now();
      } else guardFrom();
      await sleep(100);
      continue;
    }
    if (blaze) {
      const sword = bestMeleeWeapon(bot.inventory.items(), true);
      if (sword && bot.heldItem?.name !== sword.name) await equipItem(sword.name, "hand");
      if (Date.now() - lastSwing >= SWING_MS) {
        stopUsingItem(); // (shield down for the swing)
        await lookAt(blaze.position.offset(0, (blaze.height ?? 1.8) / 2, 0)).catch(() => {});
        hitEntity(blaze);
        lastSwing = Date.now();
        lastEngaged = Date.now();
      }
      guardFrom(); // shield up again against its fireballs
      await sleep(100);
      continue;
    }
    guardFrom();
    if (rodsNear(outOfReach)) {
      const here = rodsLying(bot.entity.position, PICK_UP).filter((r) => !outOfReach.has(r.id));
      await pickupNearbyItems(bot, PICK_UP);
      // (still there after it tried: behind its way's wall, left)
      for (const r of here) if (r.isValid && bot.entities[r.id]) outOfReach.add(r.id);
      await toTrap();
      chatter(`${count("blaze_rod")} blaze rods so far.`, "blazes");
      continue;
    }
    // Quiet a while: out to the rods by the end of its way and back
    const end = wayEnd ? new Vec3(wayEnd.x, wayEnd.y, wayEnd.z) : null;
    // (one it found no way to, on top of the spawner or behind its fence, is left)
    const fetchable = (): Entity[] => (end ? rodsLying(end, RODS_ROUND).filter((r) => !outOfReach.has(r.id)) : []);
    if (end && Date.now() - blazeSeenAt > QUIET_MS && fetchable().length > 0) {
      const had = count("blaze_rod");
      for (const rod of fetchable()) {
        if (isCommandCancelled() || blazeWithin(SHOOT_RANGE)) break;
        const went = await goTo(new pf.goals.GoalNear(rod.position.x, rod.position.y, rod.position.z, 1), { timeoutMs: 8_000 });
        if (!went.ok && rod.isValid) outOfReach.add(rod.id);
        await pickupNearbyItems(bot, PICK_UP);
      }
      await toTrap();
      if (count("blaze_rod") > had) chatter(`${count("blaze_rod")} blaze rods so far.`, "blazes");
      blazeSeenAt = Date.now();
      continue;
    }
    // Blazes only go for what they can see, and its spot round the turn is out of sight of their room: with some
    // about and none come, out to its walled spot a few seconds with its shield up, back round the turn once one sees it
    const about = Object.values(bot.entities).filter((e) => e.name === "blaze" && e.isValid && e.position.distanceTo(bot.entity.position) <= 32).length;
    if (about > 0 && Date.now() - lastEngaged > LURE_AFTER_MS && Date.now() - lastLure > LURE_EVERY_MS) {
      lastLure = Date.now();
      await toPost();
      const until = Date.now() + LURE_MS;
      while (Date.now() < until && !isCommandCancelled() && !blazeWithin(SHOOT_RANGE)) {
        guardFrom();
        await sleep(100);
      }
      const seen = blazeWithin(SHOOT_RANGE) !== null;
      console.log(`Blazes: out to my spot to be seen (${about} about): ${seen ? (corner ? "one saw me; back to the corner of my way to fight" : "one saw me; I fight from there") : "none came in sight"}.`);
      // (one in sight: back to the corner of its L, where only one in line with its way sees it, and it fights from there;
      // with no L, from its walled spot)
      if (seen) {
        blazeSeenAt = Date.now();
        await toCorner();
        continue;
      }
      await toTrap();
      continue;
    }
    await sleep(250);
  }
  stopUsingItem();
  if (rodsNear()) await pickupNearbyItems(bot, PICK_UP);
  const have = rodsOwned();
  if (have >= goal) report(`I have ${have} blaze rods.`);
  return have >= goal;
}
