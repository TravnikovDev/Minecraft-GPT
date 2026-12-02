// Path: src/skills/endgame/blazes.ts
// Blaze rods from the spawner of the fortress its way down leads to, on a
// trip of its own (./netherTrip, packed for blazes: its diamond sword and
// golden food). Down its ladder onto the fortress's bridge, to the spawner
// found a chunk at a time, and there it stands right by it: near their
// spawner blazes hover low, in reach of a sword. It hits those within reach
// with its shield up in between (their fireballs), heals with golden food,
// and picks up rods only close by. It never breaks the spawner (nothing it
// walks with digs what isn't natural).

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
import { consumeItem, goTo, hitEntity, lookAt, stopUsingItem } from "../../core/primitives";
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
// Golden carrots while it can eat; a golden apple once this hurt
const EAT_AT = 14;
const APPLE_AT = 8;
// Rods dropped this close to it are picked up (only on the spawner's platform)
const PICK_UP = 4;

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
  const goal = STOP_COLLECTING.blazeRods;
  const { netherTrip } = await import("./netherTrip");
  const went = await netherTrip((turnBack) => blazeJob(turnBack, goal), { blazes: true });
  if (rodsOwned() >= goal) return ok();
  return went.ok ? fail("partial", `${rodsOwned()} of ${goal} blaze rods`) : went;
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

/** Eats to heal when it can: a golden apple when badly hurt, a golden carrot (else its other food) while it isn't full. */
async function heal(): Promise<void> {
  const apple = ["enchanted_golden_apple", "golden_apple"].find((a) => count(a) > 0);
  const food = bot.food ?? 20;
  // (not full: a golden carrot, else what else it has, so it goes on healing by itself)
  const meal = count("golden_carrot") > 0 ? "golden_carrot" : bot.inventory.items().find((i) => catalog().isFood(i.name) && !/golden|rotten|spider_eye|poisonous|pufferfish/.test(i.name))?.name ?? null;
  const what = bot.health <= APPLE_AT && apple ? apple : bot.health <= EAT_AT && food < 20 ? meal : null;
  if (!what) return;
  // (the shield down: nothing else is used while it's up)
  fighting.stop();
  stopUsingItem();
  const ate = await consumeItem(what);
  if (ate.ok) console.log(`Blazes: ate a ${what.replace(/_/g, " ")} (health ${bot.health.toFixed(0)}).`);
}

/** The blaze nearest it within reach that it can hit. */
function blazeInReach(): Entity | null {
  const me = bot.entity.position;
  return (
    Object.values(bot.entities)
      .filter((e) => e.name === "blaze" && e.isValid && e.position.distanceTo(me) <= REACH)
      .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me))[0] ?? null
  );
}

/** Rods lying close by. */
const rodsNear = (): boolean =>
  Object.values(bot.entities).some((e) => e.name === "item" && e.position.distanceTo(bot.entity.position) <= PICK_UP && (e.getDroppedItem?.()?.name ?? "") === "blaze_rod");

/** By the spawner till it has `goal` rods or `turnBack()` says; true once it has them. */
async function blazeJob(turnBack: () => string | null, goal: number): Promise<boolean> {
  if (dimensionNow() !== "the_nether") return false;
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
  const { equipItem } = await import("../../core/primitives");
  let lastSwing = 0;
  while (!isCommandCancelled() && dimensionNow() === "the_nether" && rodsOwned() < goal) {
    const why = turnBack();
    if (why) {
      report(`Leaving the blazes: ${why}.`);
      break;
    }
    holdPosition(5_000); // waiting for blazes by their spawner is standing still on purpose
    await heal();
    const blaze = blazeInReach();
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
