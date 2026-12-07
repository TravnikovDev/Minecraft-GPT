// Path: src/skills/nightHunt.ts
// Night hunts round its home, once its iron armour is done and at most once
// every EVERY_DAYS game days (every night while it's short of ender pearls
// and has the diamond gear for endermen): skeletons (and strays) for their arrows and
// now and then a bow (worn ones are put together, skills/mergeTools), and
// with diamond gear endermen for their pearls: one it sees is looked at in
// the head (that angers it, and it comes) and fought. Its own land is lit,
// and hardly anything spawns there: it walks out in legs, away from home,
// up to FAR_OUT, and waits a little at each stop for what comes. Only on
// open ground (no dark caves, no pits: keepOutside), and home again hurt,
// after HUNT_MS or at dawn. A hit doesn't end a hunt (that's what it's out
// for); what else comes at it the fight reflexes deal with as always.

import pf from "mineflayer-pathfinder";
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { isCommandCancelled } from "../core/commandContext";
import { mobsOut } from "../core/daylight";
import { STOP_COLLECTING } from "../core/limits";
import { report } from "../core/narrator";
import { keepOutside } from "../core/overGround";
import { groundTop } from "../core/pits";
import { fighting } from "../core/plugins";
import { goTo, lookAt } from "../core/primitives";
import { canSeePoint, type SightWorld } from "../actions/sight";
import { gameDay } from "../planner/diary";
import { getMemory, updateMemory } from "../managers/persistenceManager";
import { shelter } from "./capabilities";

// At most one hunt in this many game days
const EVERY_DAYS = 5;
// How long one lasts at most: the night (mobs are out for about 8 minutes)
const HUNT_MS = 9 * 60_000;
// Coming home a little hungry, it eats this many times at most before it sets off
const BITES = 4;
// And waits this long at most for its health to come back once it's full
const HEAL_MS = 40_000;
// It sets off this well, and goes home this hurt
const START_HEALTH = 18;
const START_FOOD = 18;
const LEAVE_HEALTH = 10;
// It hunts out to this far from its home, and goes for what it sees this near
const FAR_OUT = 600;
// Out for string only, with no iron armour or shield: this near home, and
// home this hurt (the first went 270 blocks out, three mobs came at once at
// 13 health, and it died with all it had on it)
const STRING_FAR_OUT = 100;
const STRING_LEAVE_HEALTH = 14;
// Tonight's: how far out it goes, and how hurt it comes home
let farOut = FAR_OUT;
let leaveHealth = LEAVE_HEALTH;
const SIGHT = 32;
// Its lit land round home: it walks out past this before it waits anywhere
const LIT_ROUND_HOME = 64;
// It walks out in legs this long, and waits this long at each stop for what comes
const LEG = 48;
const WAIT_AT_STOP_MS = 15_000;
// With no stop to walk on to this many times in a row, the hunt is over
const NOWHERE_TRIES = 3;
// A stop on land this much higher or lower than where it is isn't one
const MOST_CLIMB = 16;
// One fight at most this long (one it can't get at mustn't take the night)
const FIGHT_MS = 20_000;
// Endermen: with diamond gear only, seen this near, provoked only this well
const ENDER_SIGHT = 24;
const ENDER_HEALTH = 16;
// It looks at one's head this long at most to anger it
const STARE_MS = 4_000;
// Its eyes and an enderman's head
const EYES = 1.62;
const ENDER_HEAD = 2.55;
// The evening it may set off in (game ticks of the day: dusk to before dawn),
// and how long it waits for the mobs to come out
const EVENING_FROM = 11_500;
const EVENING_TO = 22_000;
const WAIT_FOR_DARK_MS = 2 * 60_000;

const SKELETONS = new Set(["skeleton", "stray"]);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const count = (name: string): number => bot.inventory.items().filter((i) => i.name === name).reduce((n, i) => n + i.count, 0);

/** How many of `name` it has, carried and in its chests (as last seen). */
function owned(name: string): number {
  const stored = (getMemory().chests ?? []).reduce((n, c) => n + ((c.contents as Record<string, number> | null)?.[name] ?? 0), 0);
  return count(name) + stored;
}

/** Diamond armour on and a diamond (or better) sword: enough for endermen. */
function diamondGear(): boolean {
  const chest = bot.inventory.slots[6]?.name ?? "";
  return /^(diamond|netherite)_chestplate$/.test(chest) && bot.inventory.items().some((i) => /^(diamond|netherite)_sword$/.test(i.name));
}

/** What it hunts for tonight: skeletons while short of arrows, endermen with diamond gear while short of pearls, spiders while short of string. */
function quarry(): { skeletons: boolean; endermen: boolean; spiders: boolean } {
  return {
    skeletons: owned("arrow") < STOP_COLLECTING.nightHunt.arrows,
    // (spiders come out at night only: its string for a fishing rod or a bow)
    spiders: owned("string") + 2 * owned("fishing_rod") < STOP_COLLECTING.nightHunt.string,
    // (an eye of ender is a pearl made into one: it counts)
    endermen: diamondGear() && owned("ender_pearl") + owned("ender_eye") < STOP_COLLECTING.nightHunt.enderPearls,
  };
}

/** Why tonight is no night to hunt, or null when it is (see the file's header). */
export function noHuntBecause(): string | null {
  // (spiders for string: any night, with a sword; the rest once its iron armour and a shield are done)
  if (stringOnly()) return spiderNightBecause();
  if (!(getMemory().milestones ?? {})["iron_armor"]) return "no iron armour yet";
  if (!/overworld/.test(String((bot.game as { dimension?: string }).dimension ?? "overworld"))) return "not in the overworld";
  // (its night routine starts at dusk, before mobs are out: the evening counts)
  const t = bot.time?.timeOfDay ?? 0;
  if (t < EVENING_FROM || t > EVENING_TO) return "not the evening";
  const q = quarry();
  if (!q.skeletons && !q.endermen && !q.spiders) return diamondGear() ? "arrows and pearls enough" : "arrows enough, and no diamond chestplate and sword for endermen";
  // (endermen every night while short of pearls)
  const every = q.endermen || q.spiders ? 1 : EVERY_DAYS;
  if (gameDay() - (getMemory().nightHunt?.day ?? -Infinity) < every) return `hunted ${gameDay() - (getMemory().nightHunt?.day ?? 0)} days ago`;
  // (a little hungry or hurt is fine: it eats and heals before it sets off)
  if (bot.health < LEAVE_HEALTH + 2) return `hurt (health ${Math.round(bot.health)})`;
  const shield = bot.inventory.slots[45]?.name === "shield" || count("shield") > 0;
  if (!shield) return "no shield";
  return bot.inventory.items().some((i) => /_sword$/.test(i.name)) ? null : "no sword";
}

/** True when string is all it would hunt for, and it isn't geared for the rest of a hunt yet. */
function stringOnly(): boolean {
  const q = quarry();
  if (!q.spiders) return false;
  const shield = bot.inventory.slots[45]?.name === "shield" || count("shield") > 0;
  return !(getMemory().milestones ?? {})["iron_armor"] || !shield;
}

/** Why tonight is no night for spiders (string only), or null when it is: every evening while it's short, with a sword. */
function spiderNightBecause(): string | null {
  if (!/overworld/.test(String((bot.game as { dimension?: string }).dimension ?? "overworld"))) return "not in the overworld";
  const t = bot.time?.timeOfDay ?? 0;
  if (t < EVENING_FROM || t > EVENING_TO) return "not the evening";
  if (bot.health < LEAVE_HEALTH + 2) return `hurt (health ${Math.round(bot.health)})`;
  return bot.inventory.items().some((i) => /_sword$/.test(i.name)) ? null : "no sword";
}

/** True on an evening it goes out for spiders' string only (no iron armour or shield yet). */
export function stringHuntTonight(): boolean {
  return stringOnly() && spiderNightBecause() === null;
}

/** True when tonight is a night to hunt (see the file's header). */
export function huntDue(): boolean {
  return noHuntBecause() === null;
}

/** True when it can see `e` from where it stands. */
function inSight(e: Entity, up: number): boolean {
  const eyes = bot.entity.position.offset(0, EYES, 0);
  const d = e.position.distanceTo(bot.entity.position);
  return d <= 3 || canSeePoint(bot.world as unknown as SightWorld, eyes, e.position.offset(0, up, 0), d + 1);
}

/** The next one to go for: a skeleton first, else (with diamond gear and well) an enderman; null with none. */
function nextQuarry(home: Vec3, q: { skeletons: boolean; endermen: boolean; spiders: boolean }): Entity | null {
  const me = bot.entity.position;
  const near = Object.values(bot.entities).filter((e) => e.isValid && flat(e.position, home) <= FAR_OUT + SIGHT);
  const byDistance = (a: Entity, b: Entity): number => a.position.distanceTo(me) - b.position.distanceTo(me);
  const skeleton = q.skeletons ? near.filter((e) => SKELETONS.has(e.name ?? "") && e.position.distanceTo(me) <= SIGHT && inSight(e, 1)).sort(byDistance)[0] : undefined;
  if (skeleton) return skeleton;
  const spider = q.spiders ? near.filter((e) => e.name === "spider" && e.position.distanceTo(me) <= SIGHT && inSight(e, 0.5)).sort(byDistance)[0] : undefined;
  if (spider) return spider;
  if (!q.endermen || bot.health < ENDER_HEALTH) return null;
  // (not one stood in water or by it: it would only teleport off)
  const dry = (e: Entity): boolean => !/water/.test(bot.blockAt(e.position.floored())?.name ?? "");
  return near.filter((e) => e.name === "enderman" && e.position.distanceTo(me) <= ENDER_SIGHT && dry(e) && inSight(e, ENDER_HEAD)).sort(byDistance)[0] ?? null;
}

/** Looks an enderman in the head till it's angry (it comes then); true once it is. */
async function provoke(enderman: Entity): Promise<boolean> {
  const { isAngry } = await import("../actions/combat");
  const until = Date.now() + STARE_MS;
  while (Date.now() < until && enderman.isValid && !isAngry(enderman) && !isCommandCancelled()) {
    await lookAt(enderman.position.offset(0, ENDER_HEAD, 0)).catch(() => {});
    await sleep(100);
  }
  return enderman.isValid && isAngry(enderman);
}

/** Fights `mob` till it's gone, it's too hurt, or FIGHT_MS; then picks up what lies round it. */
async function fight(mob: Entity): Promise<void> {
  const { attackEntity } = await import("../actions/combat");
  const { pickupNearbyItems } = await import("../actions/pickup");
  await attackEntity(mob, false);
  const until = Date.now() + FIGHT_MS;
  while (Date.now() < until && bot.entities[mob.id] && bot.health > leaveHealth && !isCommandCancelled()) await sleep(250);
  fighting.stop();
  if (!bot.entities[mob.id]) await pickupNearbyItems(bot, 8);
}

/** How far apart two places are, along the ground. */
const flat = (a: Vec3, b: Vec3): number => Math.hypot(a.x - b.x, a.z - b.z);

// Turns tried from the way it's going, in order (radians)
const TURNS = [0, 0.5, -0.5, 1, -1, 1.6, -1.6, 2.2, -2.2, Math.PI];

/**
 * The next stop out from where it is, a leg on (`bearing`: the way it's
 * going, in radians), on dry ground within FAR_OUT of home; the way it
 * went is kept as long as it can be. Null: nowhere.
 */
function nextStop(home: Vec3, bearing: number): { at: Vec3; bearing: number } | null {
  const me = bot.entity.position;
  // Still in its own lit land: straight out, away from home
  const out = flat(me, home) < LIT_ROUND_HOME && flat(me, home) > 2 ? Math.atan2(me.z - home.z, me.x - home.x) : bearing;
  for (const turn of TURNS) {
    const a = out + turn;
    const x = Math.floor(me.x + LEG * Math.cos(a));
    const z = Math.floor(me.z + LEG * Math.sin(a));
    const at = new Vec3(x, 0, z);
    if (flat(at, home) > farOut) continue;
    const top = groundTop(x, z);
    if (top === null || Math.abs(top - me.y) > MOST_CLIMB) continue;
    if (/water|lava/.test(bot.blockAt(new Vec3(x, top + 1, z))?.name ?? "")) continue;
    return { at: new Vec3(x, top + 1, z), bearing: a };
  }
  return null;
}

/** Tonight's hunt (see the file's header); home again after. */
export async function huntTonight(): Promise<void> {
  const q = quarry();
  // Out for string only (no iron armour or shield yet): nothing else is gone
  // after, near home, and home sooner
  const onlyString = stringOnly();
  farOut = onlyString ? STRING_FAR_OUT : FAR_OUT;
  leaveHealth = onlyString ? STRING_LEAVE_HEALTH : LEAVE_HEALTH;
  if (onlyString) {
    q.skeletons = false;
    q.endermen = false;
  }
  // Full first, then well: it came home from work a little hungry most evenings
  const { eatToHeal } = await import("../actions/upkeep");
  for (let k = 0; k < BITES && (bot.food ?? 0) < START_FOOD && !isCommandCancelled(); k++) if (!(await eatToHeal())) break;
  const healed = Date.now() + HEAL_MS;
  while (bot.health < START_HEALTH && (bot.food ?? 0) >= START_FOOD && Date.now() < healed && !isCommandCancelled()) await sleep(2_000);
  if (isCommandCancelled()) return;
  if (bot.health < START_HEALTH || (bot.food ?? 0) < START_FOOD) {
    console.log(`Night hunt: not well enough tonight (health ${Math.round(bot.health)}, food ${bot.food}).`);
    return;
  }
  // Down in its mine at dusk: up its stairs first. The hunt walks out from
  // home over the ground, and from down there no stop up top is in reach
  const { downInTheMine, upFromTheMine } = await import("./mine");
  if (downInTheMine()) {
    await upFromTheMine();
    if (isCommandCancelled()) return;
    if (downInTheMine()) {
      console.log("Night hunt: not tonight (no way up out of my mine).");
      return;
    }
  }
  await updateMemory({ nightHunt: { day: gameDay() } });
  const what = [q.skeletons ? "skeletons for their arrows" : null, q.spiders ? "spiders for their string" : null, q.endermen ? "endermen for their pearls" : null].filter(Boolean).join(" and ");
  report(`I'm out hunting ${what} tonight.`);
  const at = shelter();
  const home = at ? new Vec3(at.x, at.y, at.z) : bot.entity.position.clone();
  const before = { arrows: count("arrow"), bows: count("bow"), pearls: count("ender_pearl"), string: count("string") };
  const { holdPosition } = await import("../managers/stuckWatch");
  // Dusk: it waits for the mobs to come out
  const dark = Date.now() + WAIT_FOR_DARK_MS;
  while (!mobsOut() && Date.now() < dark && !isCommandCancelled()) {
    holdPosition(5_000);
    await sleep(2_000);
  }
  const until = Date.now() + HUNT_MS;
  let bearing = Math.random() * 2 * Math.PI;
  let waitedHere = Date.now();
  let furthest = 0;
  let nowhere = 0;
  keepOutside("nightHunt", true);
  try {
    while (!isCommandCancelled() && mobsOut() && Date.now() < until && bot.health > leaveHealth) {
      holdPosition(5_000); // waiting for what comes is standing still on purpose
      // (out for string only: home once it has enough)
      if (!q.skeletons && !q.endermen && !quarry().spiders) break;
      const mob = nextQuarry(home, q);
      if (mob?.name === "enderman") {
        if (await provoke(mob)) await fight(mob);
        waitedHere = Date.now();
        continue;
      }
      if (mob) {
        await fight(mob);
        waitedHere = Date.now();
        continue;
      }
      // Nothing here: a while out in the dark land, then on
      const lit = flat(bot.entity.position, home) < LIT_ROUND_HOME;
      if (!lit && Date.now() - waitedHere < WAIT_AT_STOP_MS) {
        await sleep(1_000);
        continue;
      }
      const stop = nextStop(home, bearing);
      if (!stop) {
        // (nowhere on from here: back the other way; nowhere at all, and the hunt is over)
        if (++nowhere >= NOWHERE_TRIES) break;
        bearing += Math.PI;
        await sleep(1_000);
        continue;
      }
      nowhere = 0;
      bearing = stop.bearing;
      const went = await goTo(new pf.goals.GoalNear(stop.at.x, stop.at.y, stop.at.z, 3));
      if (!went.ok) bearing += Math.PI / 2;
      furthest = Math.max(furthest, Math.round(flat(bot.entity.position, home)));
      waitedHere = Date.now();
    }
  } finally {
    keepOutside("nightHunt", false);
    fighting.stop();
  }
  const got = { arrows: count("arrow") - before.arrows, bows: count("bow") - before.bows, pearls: count("ender_pearl") - before.pearls, string: count("string") - before.string };
  report(`Done hunting, ${furthest} blocks out at most: ${got.arrows} arrows, ${got.bows} bows${q.spiders ? `, ${got.string} string` : ""}${q.endermen ? `, ${got.pearls} ender pearls` : ""}.`);
}
