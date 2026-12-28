// Path: src/skills/endgame/nether.ts
// The Nether (Phase 9): a fortress found by walking out from its portal in
// legs until nether bricks are in sight (remembered, and the way home is the
// portal it came through); blaze rods from the blazes by a fortress's
// spawner (it backs off and eats when hurt).

import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import type { Entity } from "prismarine-entity";
import { bot } from "../../core/body";
import { isCommandCancelled } from "../../core/commandContext";
import { fighting } from "../../core/plugins";
import { goTo } from "../../core/primitives";
import { fail, ok, type ActionResult } from "../../core/result";
import { chatter, report } from "../../core/narrator";
import { count, endgame, noteEndgame } from "./state";
import { chickenPenReady } from "../penned";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
// Health below this: off from the fight to eat and heal
const RETREAT_HEALTH = 10;

// How far round it looks for nether bricks, in chunks (the land the server sends)
const LOOK_CHUNKS = 8;

/**
 * Finds a fortress on a trip of its own into the Nether (./netherTrip): the
 * land round its portal looked over a chunk at a time for nether bricks,
 * then walks out in legs within NETHER_LEASH of it, looking again after each.
 */
export async function findFortress(): Promise<ActionResult> {
  if (endgame().fortress) return ok();
  if (!chickenPenReady()) return fail("not_ready", "I need a breeding pair of chickens in a pen before searching for a fortress");
  // (no trip with nowhere left to look)
  const { lookedEveryWay, exploreForFortress, fortressSearchLoad } = await import("./netherTunnels");
  if (lookedEveryWay()) return fail("not_found", "I saw no fortress out of any of my base's doors, as far as I tunnel");
  const { netherTrip, bricksNear } = await import("./netherTrip");
  return netherTrip(async (turnBack) => {
    const seen = async (): Promise<boolean> => {
      const bricks = await bricksNear(bot.entity.position, LOOK_CHUNKS);
      const at = bricks?.[0];
      if (!at) return false;
      await noteEndgame({ fortress: { x: at.x, y: at.y, z: at.z } });
      report(`Found a Nether fortress at ${at.x}, ${at.y}, ${at.z}!`);
      return true;
    };
    if (await seen()) return true;
    // None in the land round its portal: a tunnel out from its base till it sees one
    return exploreForFortress(turnBack);
  }, fortressSearchLoad());
}

const isBlaze = (e: Entity): boolean => e.name === "blaze";

/** Backs off from the fight and eats until health is back up. */
async function recover(from: Vec3): Promise<void> {
  fighting.stop();
  const me = bot.entity.position;
  const away = me.minus(from).normalize().scaled(12).plus(me);
  await goTo(new pf.goals.GoalNear(away.x, away.y, away.z, 3));
  const { eatWhenHungry } = await import("../../actions/upkeep");
  for (let i = 0; i < 20 && bot.health < 16 && !isCommandCancelled(); i++) {
    await eatWhenHungry();
    await sleep(1_500);
  }
}

/** Blaze rods: waits by the fortress's blaze spawner and fights the blazes that come near (`want`: more rods). */
export async function getBlazeRods(want: number): Promise<ActionResult> {
  if (want <= 0) return ok();
  const goal = count("blaze_rod") + want;
  const found = await findFortress();
  if (!found.ok) return found;
  const f = endgame().fortress!;
  const spawnerId = bot.registry.blocksByName["spawner"]?.id;
  await goTo(new pf.goals.GoalNear(f.x, f.y, f.z, 4));
  const spawner = spawnerId === undefined ? null : bot.findBlock({ matching: spawnerId, maxDistance: 48 });
  const post = spawner ? spawner.position : new Vec3(f.x, f.y, f.z);
  // Near the spawner, not on it (blazes spawn around it)
  await goTo(new pf.goals.GoalNear(post.x, post.y, post.z, 6));
  const { attackEntity } = await import("../../actions/combat");
  const { pickupNearbyItems } = await import("../../actions/pickup");
  const until = Date.now() + 10 * 60_000;
  chatter("Waiting for blazes by the spawner.", "blazes");
  const { holdPosition } = await import("../../managers/stuckWatch");
  while (!isCommandCancelled() && Date.now() < until && count("blaze_rod") < goal) {
    holdPosition(5_000); // waiting for blazes is standing still on purpose
    if (bot.health < RETREAT_HEALTH) {
      await recover(post);
      await goTo(new pf.goals.GoalNear(post.x, post.y, post.z, 6));
      continue;
    }
    const blaze = bot.nearestEntity((e) => isBlaze(e) && e.position.distanceTo(bot.entity.position) < 16);
    if (blaze && blaze.position.distanceTo(bot.entity.position) < 4) {
      await attackEntity(blaze, false);
      await sleep(600);
    } else {
      await sleep(500);
    }
    if (!blaze || !bot.entities[blaze.id]) await pickupNearbyItems(bot, 8);
  }
  fighting.stop();
  await pickupNearbyItems(bot, 8);
  const have = count("blaze_rod");
  return have >= goal ? ok() : fail("missing_items", `only ${have} of ${goal} blaze rods`);
}
