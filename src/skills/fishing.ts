// Path: src/skills/fishing.ts
// Fishing for food, like a player (owner: if the bot gets string it can make
// a rod and fish during the day). A rod from 3 sticks and 2 string; then, by
// day, from the shore of open water close by (a pond, a river: never water
// in a cave, nothing hostile about), cast after cast until it has a few
// fish or time's up. The fish are cooked like any raw meat.

import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import type { Block } from "prismarine-block";
import { bot } from "../core/body";
import { catalog } from "../core/catalog";
import { equipItem, fishOnce, goTo, lookAt } from "../core/primitives";
import { isCommandCancelled } from "../core/commandContext";
import { chatter } from "../core/narrator";
import { skyAbove } from "../actions/hunting";
import { daylight } from "../core/daylight";

// How far it looks for water, and how long it fishes at most
const WATER_RANGE = 24;
const MAX_MS = 6 * 60_000;
// A cast waits up to this long for a bite (the game's longest wait, and a bit)
const CAST_HOLD_MS = 50_000;
const ENOUGH = 6;
// Nothing hostile this close (it stands still, eyes on the float)
const SAFE_RANGE = 12;
const CATCH = ["cod", "salmon", "tropical_fish", "pufferfish"];

const count = (names: string[]): number => bot.inventory.items().filter((i) => names.includes(i.name)).reduce((n, i) => n + i.count, 0);

// By day (sunset counts as evening: it.s home by then)
const daytime = daylight;

/** A fishing rod in its pocket: carried, or made from 3 sticks and 2 string (its chests' too). */
async function haveRod(): Promise<boolean> {
  if (count(["fishing_rod"]) > 0) return true;
  const { storedInReach } = await import("../actions/storage");
  if (storedInReach("fishing_rod") === 0 && count(["string"]) + storedInReach("string") < 2) return false;
  const { acquire } = await import("./acquire");
  const { liveWorld } = await import("./world");
  const made = await acquire("fishing_rod", 1, liveWorld);
  if (made.ok) chatter("Made a fishing rod from my string.", "fishing");
  return made.ok;
}

/** A cell as the shore search sees it (null: not loaded). */
export type ShoreCell = { water: boolean; solid: boolean; open: boolean } | null;
type P3 = { x: number; y: number; z: number };

/**
 * Where to stand to fish `water` (a water source with open sky over it):
 * a solid block beside it, level with its surface, with room over it to
 * stand. Null when there's none. Pure over `look`.
 */
export function shoreFor(water: P3, look: (x: number, y: number, z: number) => ShoreCell): P3 | null {
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
    const ground = look(water.x + dx, water.y, water.z + dz);
    const feet = look(water.x + dx, water.y + 1, water.z + dz);
    const head = look(water.x + dx, water.y + 2, water.z + dz);
    if (ground?.solid && feet?.open && head?.open) return { x: water.x + dx, y: water.y + 1, z: water.z + dz };
  }
  return null;
}

/** Open water close by to fish in: still water with sky over it and a shore beside it. */
function fishingSpot(): { water: Block; stand: P3 } | null {
  const id = bot.registry.blocksByName["water"]?.id;
  if (id === undefined) return null;
  const look = (x: number, y: number, z: number): ShoreCell => {
    const b = bot.blockAt(new Vec3(x, y, z));
    if (!b) return null;
    return { water: b.name === "water", solid: b.boundingBox === "block", open: b.boundingBox === "empty" && b.name !== "water" && b.name !== "lava" };
  };
  for (const p of bot.findBlocks({ matching: id, maxDistance: WATER_RANGE, count: 128 })) {
    const b = bot.blockAt(p);
    if (!b || Number(b.getProperties()["level"] ?? 0) !== 0) continue;
    // Open water (a pond, a river), not a cave's: the sky over it
    if (!skyAbove(p, (x, y, z) => bot.blockAt(new Vec3(x, y, z)), 32)) continue;
    // And water out from the shore for the float to land in
    if (bot.blockAt(p.offset(0, -1, 0))?.name !== "water") continue;
    const stand = shoreFor(p, look);
    if (stand) return { water: b, stand };
  }
  return null;
}

/** True for a still water source with the sky over it and water under it (the float lands in open water). */
function openWater(p: Vec3): boolean {
  const b = bot.blockAt(p);
  if (!b || b.name !== "water" || Number(b.getProperties()["level"] ?? 0) !== 0) return false;
  return skyAbove(p, (x, y, z) => bot.blockAt(new Vec3(x, y, z)), 32) && bot.blockAt(p.offset(0, -1, 0))?.name === "water";
}

const shoreLook = (x: number, y: number, z: number): ShoreCell => {
  const b = bot.blockAt(new Vec3(x, y, z));
  if (!b) return null;
  return { water: b.name === "water", solid: b.boundingBox === "block", open: b.boundingBox === "empty" && b.name !== "water" && b.name !== "lava" };
};

// Its fishing place is this near home at most; with none, looked for again after this many game days
export const FISH_FROM_HOME = 80;
const LOOK_AGAIN_DAYS = 7;

/** Its fish, raw and cooked, on it and in its chests. */
export async function fishOwned(): Promise<number> {
  const { storedNear } = await import("../actions/storage");
  return ALL_FISH.reduce((n, f) => n + count([f]) + storedNear(f), 0);
}
const ALL_FISH = ["cod", "salmon", "cooked_cod", "cooked_salmon"];

/**
 * Its place to fish from near home: the one it remembers, while it's still
 * open water with a shore (out of sight: still believed), else the open
 * water nearest home within FISH_FROM_HOME, looked for a chunk at a time and
 * remembered. Null with none (not looked for again for a while).
 */
export async function fishingPlace(): Promise<{ water: Vec3; stand: Vec3 } | null> {
  const { getMemory, updateMemory } = await import("../managers/persistenceManager");
  const { shelter } = await import("./capabilities");
  const { gameDay } = await import("../planner/diary");
  const kept = getMemory().fishing;
  if (kept?.water && kept.stand) {
    const water = new Vec3(kept.water.x, kept.water.y, kept.water.z);
    if (!bot.blockAt(water) || (openWater(water) && shoreFor(water, shoreLook))) return { water, stand: new Vec3(kept.stand.x, kept.stand.y, kept.stand.z) };
  }
  const home = shelter();
  if (!home || (kept?.none !== undefined && gameDay() - kept.none < LOOK_AGAIN_DAYS)) return null;
  const { findStates, statesOf } = await import("../core/chunks");
  const found = await findStates(new Vec3(home.x, home.y, home.z), Math.ceil(FISH_FROM_HOME / 16), statesOf(["water"]), () => !isCommandCancelled() && !!bot.entity);
  if (!found) return null;
  const centre = new Vec3(home.x, home.y, home.z);
  for (const { at } of found.filter((f) => f.at.distanceTo(centre) <= FISH_FROM_HOME).sort((a, b) => a.at.distanceTo(centre) - b.at.distanceTo(centre))) {
    if (!openWater(at)) continue;
    const stand = shoreFor(at, shoreLook);
    if (!stand) continue;
    await updateMemory({ fishing: { water: { x: at.x, y: at.y, z: at.z }, stand } });
    console.log(`Fishing: my place to fish is at ${stand.x}, ${stand.y}, ${stand.z}, ${Math.round(at.distanceTo(centre))} blocks from home.`);
    return { water: at, stand: new Vec3(stand.x, stand.y, stand.z) };
  }
  await updateMemory({ fishing: { none: gameDay() } });
  console.log(`Fishing: no open water to fish in within ${FISH_FROM_HOME} blocks of home.`);
  return null;
}

/** A turn of fishing at its place near home, by day: there by its usual ways, then cast after cast. How many fish it caught. */
export async function fishingTrip(): Promise<number> {
  if (!daytime() || !bot.entity) return 0;
  const place = await fishingPlace();
  if (!place || !(await haveRod())) return 0;
  const { goToKnown } = await import("../actions/goToKnown");
  if (!(await goToKnown(place.stand)).ok || isCommandCancelled()) return 0;
  if (!(await goTo(new pf.goals.GoalBlock(place.stand.x, place.stand.y, place.stand.z))).ok) return 0;
  const water = bot.blockAt(place.water);
  return water ? fishAt(water) : 0;
}

/** True when there's open water with a shore to fish from within reach of where it stands. */
export const fishingWaterNear = (): boolean => !!bot.entity && fishingSpot() !== null;

/** Nothing hostile close by (it stands still with its eyes on the float). */
function safeHere(): boolean {
  return !bot.nearestEntity((e) => !!e.name && catalog().isHostile(e.name) && e.position.distanceTo(bot.entity.position) <= SAFE_RANGE);
}

/**
 * Fishes for food by day, from the shore of open water close by, with a
 * rod it has or makes from string. How many fish it caught.
 */
export async function goFishing(): Promise<number> {
  if (!daytime() || !bot.entity) return 0;
  const spot = fishingSpot();
  if (!spot) return 0;
  if (!(await haveRod())) return 0;
  if (!(await goTo(new pf.goals.GoalBlock(spot.stand.x, spot.stand.y, spot.stand.z))).ok) return 0;
  return fishAt(spot.water);
}

/** Cast after cast at `water` from where it stands, till it has ENOUGH more, time's up, it gets dark or something hostile comes. How many it caught. */
async function fishAt(water: Block): Promise<number> {
  chatter("Fishing for food at the water here.", "fishing");
  const start = count(CATCH);
  const until = Date.now() + MAX_MS;
  let casts = 0;
  while (count(CATCH) - start < ENOUGH && Date.now() < until && daytime() && !isCommandCancelled()) {
    if (!safeHere()) {
      console.log("Fishing: something hostile close by; stopping.");
      break;
    }
    if (count(["fishing_rod"]) === 0 || !(await equipItem("fishing_rod")).ok) break; // the rod broke
    // Eyes on the water a couple of blocks out from the shore
    await lookAt(water.position.offset(0.5, 1, 0.5));
    // (standing still on purpose: taken for stuck, it was nudged aside every
    // 45 seconds, each cast reeled in and its spot lost)
    const { holdPosition } = await import("../managers/stuckWatch");
    holdPosition(CAST_HOLD_MS);
    casts++;
    const caught = await fishOnce();
    // No bite in time, or the cast cancelled (the float reeled in, a reflex
    // took the hands for a moment): cast again
    if (!caught.ok && caught.reason !== "timeout" && !/cancel/i.test(caught.detail)) {
      console.log(`Fishing: ${caught.detail}.`);
      break;
    }
  }
  const got = count(CATCH) - start;
  console.log(`Fishing: ${got} fish in ${casts} casts.`);
  if (got > 0) chatter(`Caught ${got} fish.`, "fishing");
  return got;
}
