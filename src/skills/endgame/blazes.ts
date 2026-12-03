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
import { findStates, statesOf } from "../../core/chunks";
import { isCommandCancelled } from "../../core/commandContext";
import { STOP_COLLECTING } from "../../core/limits";
import { chatter, report } from "../../core/narrator";
import { fighting } from "../../core/plugins";
import { consumeItem, equipItem, goTo, hitEntity, knownBlock, lookAt, stopUsingItem, useHeldItemToward } from "../../core/primitives";
import { canSeePoint, type SightWorld } from "../../actions/sight";
import { type ActionResult, fail, ok } from "../../core/result";
import { getMemory } from "../../managers/persistenceManager";
import { count, dimensionNow, endgame, noteEndgame } from "./state";

// How far round the bottom of its shaft it looks for the spawner (chunks)
const SPAWNER_ROUND = 5;
// It stands this close to the spawner, and hits blazes this close to it
// (feet to feet: they hover a few blocks up, and the server takes a hit from
// up to 6 blocks off; at 3.4 they stayed just out of it and it only burned)
const POST = 2;
const REACH = 5;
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
// Rods dropped this close to it are picked up (only on the spawner's
// platform); on getting there, what lies round it (its own things, from a
// death there) this far
const PICK_UP = 4;
const PICK_UP_ARRIVING = 6;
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

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Blaze rods it has, carried and in its chests (as last seen). */
export function rodsOwned(): number {
  const stored = (getMemory().chests ?? []).reduce((n, c) => n + ((c.contents as Record<string, number> | null)?.["blaze_rod"] ?? 0), 0);
  return count("blaze_rod") + stored;
}

/** True while it wants more blaze rods and its way down to the fortress is open. */
export const blazesDue = (): boolean => Boolean(endgame().netherWay?.open) && rodsOwned() < STOP_COLLECTING.blazeRods;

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

/** The spawner by the fortress, found once from the bottom of its shaft and kept. */
async function findSpawner(): Promise<Vec3 | null> {
  const known = endgame().blazeSpawner;
  if (known) return new Vec3(known.x, known.y, known.z);
  const found = await findStates(bot.entity.position, SPAWNER_ROUND, statesOf(["spawner"]), () => !isCommandCancelled() && Boolean(bot.entity));
  const at = found?.map((f) => f.at).sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position))[0];
  if (!at) return null;
  await noteEndgame({ blazeSpawner: { x: at.x, y: at.y, z: at.z } });
  console.log(`Blazes: their spawner is at ${at.x}, ${at.y}, ${at.z}.`);
  return at;
}

/** Eats to heal when it can: a golden apple when hurt, a golden carrot (else, with no apple left, its other food) while it isn't full. */
async function heal(): Promise<void> {
  const apple = ["enchanted_golden_apple", "golden_apple"].find((a) => count(a) > 0);
  const food = bot.food ?? 20;
  // (not full: a golden carrot, else, with no golden apple left, what else it has, so it goes on healing by itself)
  const other = apple ? null : bot.inventory.items().find((i) => catalog().isFood(i.name) && !/golden|rotten|spider_eye|poisonous|pufferfish/.test(i.name))?.name ?? null;
  const meal = count("golden_carrot") > 0 ? "golden_carrot" : other;
  const what = bot.health <= APPLE_AT && apple ? apple : bot.health <= EAT_AT && food < 20 ? meal : null;
  if (!what) return;
  // (the shield down: nothing else is used while it's up)
  fighting.stop();
  stopUsingItem();
  const ate = await consumeItem(what);
  if (ate.ok) console.log(`Blazes: ate a ${what.replace(/_/g, " ")} (health ${bot.health.toFixed(0)}).`);
}

/** The blaze nearest it within `range` (in sight, past its sword's reach). */
function blazeWithin(range: number): Entity | null {
  const me = bot.entity.position;
  const eyes = me.offset(0, 1.62, 0);
  return (
    Object.values(bot.entities)
      .filter((e) => e.name === "blaze" && e.isValid && e.position.distanceTo(me) <= range && (e.position.distanceTo(me) <= REACH || canSeePoint(bot.world as unknown as SightWorld, eyes, e.position.offset(0, 0.9, 0), range + 1)))
      .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me))[0] ?? null
  );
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
  await sleep(DRAW_MS);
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
const rodsNear = (): boolean =>
  Object.values(bot.entities).some((e) => e.name === "item" && e.position.distanceTo(bot.entity.position) <= PICK_UP && (e.getDroppedItem?.()?.name ?? "") === "blaze_rod");
/** Anything lying within `range`. */
const itemsNear = (range: number): boolean => Object.values(bot.entities).some((e) => e.name === "item" && e.position.distanceTo(bot.entity.position) <= range);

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
    const went = await goTo(new pf.goals.GoalNear(at.x, at.y, at.z, 1));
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
  const spawner = await findSpawner();
  if (!spawner) {
    report("I can't find the blaze spawner near my way down to the fortress.");
    return false;
  }
  const toPost = (): Promise<unknown> => goTo(new pf.goals.GoalNear(spawner.x, spawner.y, spawner.z, POST));
  await toPost();
  if (bot.entity.position.distanceTo(spawner.offset(0.5, 0.5, 0.5)) > POST + 2) {
    report("I couldn't get to the blaze spawner.");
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
  let lastSwing = 0;
  while (!isCommandCancelled() && dimensionNow() === "the_nether" && rodsOwned() < goal) {
    const why = turnBack();
    if (why) {
      report(`Leaving the blazes: ${why}.`);
      break;
    }
    holdPosition(5_000); // waiting for blazes by their spawner is standing still on purpose
    await heal();
    const apples = count("golden_apple", "enchanted_golden_apple");
    if (bot.health <= LEAVE_AT && apples < LEAVE_APPLES) {
      report(`Leaving the blazes: I'm hurt with ${apples} golden apple${apples === 1 ? "" : "s"} left.`);
      break;
    }
    const blaze = blazeWithin(SHOOT_RANGE);
    // Out of its sword's reach (flown off): the bow
    if (blaze && blaze.position.distanceTo(bot.entity.position) > REACH) {
      if (count("bow") > 0 && count("arrow") > 0) await shoot(blaze);
      else fighting.guard();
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
      }
      fighting.guard(); // shield up again against its fireballs
      await sleep(100);
      continue;
    }
    fighting.guard();
    if (rodsNear()) {
      await pickupNearbyItems(bot, PICK_UP);
      await toPost();
      chatter(`${count("blaze_rod")} blaze rods so far.`, "blazes");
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
