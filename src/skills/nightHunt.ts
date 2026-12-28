// Path: src/skills/nightHunt.ts
// Hunt skeletons for arrows and spiders for string near home.

import pf from "mineflayer-pathfinder";
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { storedNear } from "../actions/storage";
import { isCommandCancelled } from "../core/commandContext";
import { mobsOut } from "../core/daylight";
import { canVisitWithSword, dimensionNow, endgame } from "./endgame/state";
import { KEEP, STOP_COLLECTING } from "../core/limits";
import { report } from "../core/narrator";
import { describeFailure } from "../core/result";
import { keepOutside } from "../core/overGround";
import { underRock } from "../core/underRock";
import { groundTop } from "../core/pits";
import { breathe, findStates, statesOf } from "../core/chunks";
import { fighting } from "../core/plugins";
import { equipItem, goTo } from "../core/primitives";
import { isWater } from "../core/water";
import { canSeePoint, type SightWorld } from "../actions/sight";
import { gameDay } from "../planner/diary";
import { getMemory, getPlaces, updateMemory } from "../managers/persistenceManager";
import { shelter } from "./capabilities";

// Only a shortage blocking the main quest calls for a hunt sooner.
const EVERY_DAYS = 5;
const QUEST_EVERY_DAYS = 1;
// How long one lasts at most: till dawn (a whole night is about 9 minutes); this is only a stop for a night that never ends
const HUNT_MS = 12 * 60_000;
// Its torches up on the ground this near its buildings and shelter count for its ground (a village's or a ruin's further off don't)
const LIGHTS_FROM_HOME = 64;
// One torch this near another one kept adds nothing
const LIGHTS_APART = 8;
// Coming home a little hungry, it eats this many times at most before it sets off
const BITES = 4;
// And waits this long at most for its health to come back once it's full
const HEAL_MS = 40_000;
// It sets off this well, and goes home this hurt
const START_HEALTH = 18;
const START_FOOD = 18;
const LEAVE_HEALTH = 10;
// It hunts within this far of its buildings and its shelter, and goes for what it sees this near
const HUNT_ROUND = 50;
const FAR_OUT = HUNT_ROUND;
// Out for string only, with no iron armour or shield: this near home, and
// home this hurt (the first went 270 blocks out, three mobs came at once at
// 13 health, and it died with all it had on it)
const STRING_FAR_OUT = 100;
const STRING_LEAVE_HEALTH = 14;
// Tonight's: how far out it goes, and how hurt it comes home
let farOut = FAR_OUT;
let leaveHealth = LEAVE_HEALTH;
const SIGHT = 32;
// It wanders in legs this long, and waits this long at each stop for what comes
const LEG = 24;
const WAIT_AT_STOP_MS = 10_000;
// What lies this close after a fight is picked up, then looked for again this much later
const DROPS_ROUND = 16;
const DROPS_EVERY_MS = 5_000;
// With no stop to walk on to this many times in a row, the hunt is over
const NOWHERE_TRIES = 3;
// A stop on land this much higher or lower than where it is isn't one
const MOST_CLIMB = 16;
// One fight at most this long (one it can't get at mustn't take the night)
const FIGHT_MS = 12_000;
// Something else this close that's at it comes first: it never stands hitting at a skeleton with a zombie on it
const CLOSE_ROUND = 3.5;
// A mob it never got this near in a whole fight it can't get at (up on a
// ledge, shooting down into a pit it's in): left alone for UNREACHABLE_MS,
// or it was picked again and again and the hunt never walked on
const GOT_AT = 4;
const UNREACHABLE_MS = 60_000;
const outOfReach = new Map<number, number>();
// Free slots it sets out with: fewer, and it empties its bag at home first
const ROOM_TO_HUNT = 9;
// Tonight's ground: its buildings, its shelter and its torches up top (lightsRound)
let ground: Vec3[] = [];
const EYES = 1.62;
// The evening it may set off in (game ticks of the day: dusk to before dawn),
// and how long it waits for the mobs to come out
const EVENING_FROM = 11_500;
const EVENING_TO = 22_000;
const WAIT_FOR_DARK_MS = 2 * 60_000;

const SKELETONS = new Set(["skeleton", "stray"]);
// Nearby threats can interrupt a fight even when their drops are not wanted.
const HUNTABLE = new Set(["zombie", "zombie_villager", "husk", "drowned", "skeleton", "stray", "spider"]);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const count = (name: string): number => bot.inventory.items().filter((i) => i.name === name).reduce((n, i) => n + i.count, 0);

/** How many of `name` it has, carried and in its chests (as last seen). */
function owned(name: string): number {
  const stored = (getMemory().chests ?? []).reduce((n, c) => n + ((c.contents as Record<string, number> | null)?.[name] ?? 0), 0);
  return count(name) + stored;
}

/** The arrow target for a blocked trip, or zero when ordinary upkeep is enough. */
export function tripArrowsDue(): number {
  const done = getMemory().milestones ?? {};
  const e = endgame();
  if (dimensionNow() !== "overworld" || e.netherDropped) return 0;
  let target = 0;
  if (done["fortress"] && !done["blaze_rods"] && e.netherWay?.open && !canVisitWithSword()) target = KEEP.trip.minBlazeArrows;
  if (e.shortcut?.verified && e.portalDry && e.endPortalOpened && !e.dragonKitChecked && !e.endVisited && !e.dragonDefeated)
    target = STOP_COLLECTING.dragon.arrows;
  if (!target || (!count("bow") && !storedNear("bow"))) return 0;
  return count("arrow") + storedNear("arrow") < target ? target : 0;
}

const daysSinceHunt = () => gameDay() - (getMemory().nightHunt?.day ?? -Infinity);

/** Supplies still needed for the night hunt. */
function quarry(arrowTarget: number = KEEP.carried.arrows): { skeletons: boolean; spiders: boolean } {
  return {
    skeletons: count("arrow") < arrowTarget,
    // (spiders come out at night only: its string for a fishing rod or a bow)
    spiders: owned("string") + 2 * owned("fishing_rod") < STOP_COLLECTING.nightHunt.string,
  };
}

/** True when it has a shield, or one in its chests, or the iron ingot one takes (`spareShield` gets it before it sets off). */
function shieldAtHand(): boolean {
  return bot.inventory.slots[45]?.name === "shield" || count("shield") > 0 || owned("shield") > 0 || owned("iron_ingot") > 0;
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
  if (!q.skeletons && !q.spiders) return "no supplies needed";
  const every = tripArrowsDue() ? QUEST_EVERY_DAYS : EVERY_DAYS;
  if (daysSinceHunt() < every) return `hunted ${daysSinceHunt()} days ago`;
  // (a little hungry or hurt is fine: it eats and heals before it sets off)
  if (bot.health < LEAVE_HEALTH + 2) return `hurt (health ${Math.round(bot.health)})`;
  const shield = shieldAtHand();
  if (!shield) return "no shield";
  return bot.inventory.items().some((i) => /_sword$/.test(i.name)) ? null : "no sword";
}

/** True when string is all it would hunt for, and it isn't geared for the rest of a hunt yet. */
function stringOnly(): boolean {
  const q = quarry();
  if (!q.spiders) return false;
  const shield = shieldAtHand();
  return !(getMemory().milestones ?? {})["iron_armor"] || !shield;
}

/** Why tonight is no night for spiders (string only), or null when it is: every evening while it's short, with a sword. */
function spiderNightBecause(): string | null {
  if (!/overworld/.test(String((bot.game as { dimension?: string }).dimension ?? "overworld"))) return "not in the overworld";
  const t = bot.time?.timeOfDay ?? 0;
  if (t < EVENING_FROM || t > EVENING_TO) return "not the evening";
  if (daysSinceHunt() < EVERY_DAYS) return `hunted ${daysSinceHunt()} days ago`;
  if (bot.health < LEAVE_HEALTH + 2) return `hurt (health ${Math.round(bot.health)})`;
  // (a shield it must have, armour or not: with none, two skeletons' arrows killed it)
  if (!shieldAtHand()) return "no shield";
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

function nextQuarry(home: Vec3, q: ReturnType<typeof quarry>): Entity | null {
  const me = bot.entity.position;
  const near = Object.values(bot.entities).filter((e) =>
    e.isValid && (outOfReach.get(e.id) ?? 0) < Date.now() &&
    fromHome(e.position, home) <= farOut);
  const byDistance = (a: Entity, b: Entity): number => a.position.distanceTo(me) - b.position.distanceTo(me);
  const skeleton = q.skeletons ? near.filter((e) => SKELETONS.has(e.name ?? "") && e.position.distanceTo(me) <= SIGHT && inSight(e, 1)).sort(byDistance)[0] : undefined;
  if (skeleton) return skeleton;
  const spider = q.spiders ? near.filter((e) => e.name === "spider" && e.position.distanceTo(me) <= SIGHT && inSight(e, 0.5)).sort(byDistance)[0] : undefined;
  return spider ?? null;
}

async function fight(mob: Entity): Promise<void> {
  const { attackEntity } = await import("../actions/combat");
  const { collectValuables, pickupNearbyItems } = await import("../actions/pickup");
  await attackEntity(mob, false);
  let until = Date.now() + FIGHT_MS;
  let target = mob;
  let nearest = mob.position.distanceTo(bot.entity.position);
  const { combatHasBody, isShooter } = await import("../actions/combatReflex");
  const { isCreeperReflexActive } = await import("../actions/creeperReflex");
  let interrupted = false;
  while (Date.now() < until && bot.entities[mob.id] && bot.health > leaveHealth && !isCommandCancelled()) {
    nearest = Math.min(nearest, mob.position.distanceTo(bot.entity.position));
    if (combatHasBody() || isCreeperReflexActive()) {
      interrupted = true;
      until += 250;
      await sleep(250);
      continue;
    }
    if (interrupted) {
      interrupted = false;
      await attackEntity(target, false);
    }
    // Shield up on the way to what shoots (the hunt walked at skeletons with it down, and took an arrow every few seconds)
    if (isShooter(target) && target.position.distanceTo(bot.entity.position) > GOT_AT) fighting.guard();
    // (the nearest mob at it, if it isn't the one it's after)
    const close = Object.values(bot.entities)
      .filter((e) => e.isValid && HUNTABLE.has(e.name ?? "") && e.position.distanceTo(bot.entity.position) <= CLOSE_ROUND)
      .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))[0];
    if (close && close.id !== target.id) {
      target = close;
      await attackEntity(close, false);
    }
    await sleep(250);
  }
  fighting.stop();
  if (bot.entities[mob.id]) {
    if (nearest > GOT_AT && !isCommandCancelled()) {
      outOfReach.set(mob.id, Date.now() + UNREACHABLE_MS);
      console.log(`Night hunt: can't get at the ${mob.name} (${nearest.toFixed(1)} away at the nearest); leaving it be for now.`);
    }
    return;
  }
  await pickupNearbyItems(bot, 8);
  await collectValuables(mob.position, 8, () => true);
}

/** How far apart two places are, along the ground. */
const flat = (a: Vec3, b: Vec3): number => Math.hypot(a.x - b.x, a.z - b.z);

/** Its buildings (houses, fields' not) in this dimension, and `home`. */
function buildingsAnd(home: Vec3): Vec3[] {
  // (the game says "minecraft:overworld", its places "overworld")
  const dim = String((bot.game as { dimension?: string }).dimension ?? "overworld").replace(/^minecraft:/, "");
  const spots = getPlaces("house").filter((h) => h.dimension === undefined || String(h.dimension).replace(/^minecraft:/, "") === dim).map((h) => new Vec3(h.x, h.y ?? home.y, h.z));
  return [home, ...spots];
}

/**
 * Its ground for the night: its buildings and shelter, and the torches and
 * lanterns up on the ground (no rock over them: never its mine's) within
 * LIGHTS_FROM_HOME of them, one every LIGHTS_APART. Looked for once a hunt:
 * its lights don't move at night.
 */
async function lightsRound(home: Vec3, goOn: () => boolean): Promise<Vec3[] | null> {
  const built = buildingsAnd(home);
  const reach = Math.max(...built.map((b) => flat(b, home))) + LIGHTS_FROM_HOME;
  const found = await findStates(home, Math.ceil(reach / 16), statesOf(["torch", "wall_torch", "lantern"]),
    goOn, Math.floor(home.y - reach), Math.ceil(home.y + reach));
  if (!found || !goOn()) return null;
  const lights = found.map(({ at }) => at).filter((t) => t.distanceTo(home) <= reach)
    .sort((a, b) => a.distanceTo(home) - b.distanceTo(home));
  const kept = [...built];
  let checked = 0;
  for (const t of lights) {
    if (!built.some((b) => flat(t, b) <= LIGHTS_FROM_HOME)) continue;
    if (kept.some((k) => flat(k, t) < LIGHTS_APART)) continue;
    // A surface light can take a whole column of block reads up to the sky.
    if (++checked % 8 === 0) {
      await breathe();
      if (!goOn()) return null;
    }
    if (!underRock(t, (p) => bot.blockAt(p, false))) kept.push(t);
  }
  return kept;
}

/** How far `p` is from its ground: the nearest of its buildings, its shelter and its torches up top. */
function fromHome(p: Vec3, home: Vec3): number {
  const spots = ground.length ? ground : buildingsAnd(home);
  return Math.min(...spots.map((h) => flat(p, h)));
}

// Block light this low or lower is dark: where mobs come (0 since 1.18)
const DARK_LIGHT = 0;
/** True where no torch or lamp lights `p` (the cell its feet would be in). */
const darkAt = (p: Vec3): boolean => ((bot.blockAt(p) as unknown as { light?: number } | null)?.light ?? 0) <= DARK_LIGHT;

// Turns tried from the way it's going, in order (radians)
const TURNS = [0, 0.5, -0.5, 1, -1, 1.6, -1.6, 2.2, -2.2, Math.PI];

function nextStop(home: Vec3, bearing: number): { at: Vec3; bearing: number } | null {
  const me = bot.entity.position;
  const distance = fromHome(me, home);
  const outside = distance > farOut;
  const why = { far: 0, unknown: 0, climb: 0, wet: 0, lit: 0 };
  // Dark stops first (no light of torches or lamps there): mobs only come
  // where it's dark, and it wandered round its lit village finding none;
  // anywhere only with none dark in reach. A shorter leg where a full one
  // finds nowhere: by water or a slope
  const legs: [number, boolean][] = [[LEG, true], [LEG / 2, true], [LEG, false], [LEG / 2, false]];
  for (const [leg, darkOnly] of legs) {
    for (const turn of TURNS) {
      const a = bearing + turn;
      const x = Math.floor(me.x + leg * Math.cos(a));
      const z = Math.floor(me.z + leg * Math.sin(a));
      const at = new Vec3(x, 0, z);
      // (out past its ground when night came: any stop that brings it nearer, so it hunts its way back)
      const away = fromHome(at, home);
      const sideways = outside && away > distance - leg / 2;
      if ((!outside && away > farOut) || sideways) {
        why.far++;
        continue;
      }
      const top = groundTop(x, z);
      if (top === null) {
        why.unknown++;
        continue;
      }
      if (Math.abs(top - me.y) > MOST_CLIMB) {
        why.climb++;
        continue;
      }
      const floorCover = bot.blockAt(new Vec3(x, top + 1, z))?.name;
      if (isWater(floorCover) || floorCover === "lava") {
        why.wet++;
        continue;
      }
      if (darkOnly && !darkAt(new Vec3(x, top + 1, z))) {
        why.lit++;
        continue;
      }
      const stop = { at: new Vec3(x, top + 1, z), bearing: a };
      return stop;
    }
  }
  console.log(`Night hunt: no stop from ${me.floored()} (${fromHome(me, home).toFixed(0)} from my torches): ${why.far} too far, ${why.unknown} not loaded, ${why.climb} too high or low, ${why.wet} in water, ${why.lit} lit.`);
  return null;
}

/** Takes or makes the shields it's short of for a hunt, from its chests only (never a trip for iron at dusk). */
async function spareShield(): Promise<void> {
  await packShields("Night hunt");
}

/** At home take a spare too. Out on the road only replace a missing shield from the bag. */
export async function packShields(job: string, onRoad = false): Promise<void> {
  const offhand = () => bot.inventory.slots[45]?.name;
  if (offhand() === "totem_of_undying" || isCommandCancelled()) return;
  const held = offhand() === "shield" ? 1 : 0;
  const want = (onRoad ? 1 : KEEP.trip.shields) - held;
  if (held && count("shield") >= want) return;
  const { acquire } = await import("./acquire");
  const { liveWorld, SOURCES } = await import("./world");
  const world = { ...liveWorld, sources: onRoad ? [] : SOURCES.filter((s) => s.name === "taking from my chests") };
  if (onRoad && !count("shield") && liveWorld.plan("shield", 1).missing.length) return;
  // One at a time: with the iron for only one, asked for both it made none
  let got = await acquire("shield", Math.min(want, count("shield") + 1), world);
  if (got.ok && count("shield") < want && !isCommandCancelled()) got = await acquire("shield", want, world);
  if (isCommandCancelled() || offhand() === "totem_of_undying") return;
  if (offhand() !== "shield" && count("shield") > 0) await equipItem("shield", "off-hand");
  if (!got.ok) console.log(`${job}: couldn't finish packing shields (${describeFailure(got)}).`);
  console.log(`${job}: shield in hand ${offhand() === "shield"}, ${count("shield")} in my bag.`);
}

/** Returns a diary line if it went out hunting. */
export async function huntTonight(): Promise<string | undefined> {
  const q = quarry();
  // Out for string only (no iron armour or shield yet): nothing else is gone
  // after, near home, and home sooner
  const onlyString = stringOnly();
  const tripTarget = !onlyString && daysSinceHunt() < EVERY_DAYS ? tripArrowsDue() : 0;
  const arrowTarget = tripTarget || KEEP.carried.arrows;
  if (tripTarget) q.spiders = false;
  farOut = onlyString ? STRING_FAR_OUT : FAR_OUT;
  leaveHealth = onlyString ? STRING_LEAVE_HEALTH : LEAVE_HEALTH;
  if (onlyString) q.skeletons = false;
  outOfReach.clear();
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
  // Its bag emptied into its chests first (what it carries to work with
  // stays): from a day in its mine it set out nearly full, and what the mobs
  // dropped had no room
  if (bot.inventory.emptySlotCount() < ROOM_TO_HUNT) {
    const { storeItems } = await import("../actions/storage");
    await storeItems("unload");
    if (isCommandCancelled()) return;
    console.log(`Night hunt: ${bot.inventory.emptySlotCount()} slots free to set out with.`);
  }
  const { downInTheMine, upFromTheMine } = await import("./mine");
  if (q.skeletons) {
    if (downInTheMine()) {
      await upFromTheMine();
      if (isCommandCancelled() || !bot.entity || downInTheMine()) return;
    }
    const supply = await (await import("./arrows")).restockArrows(arrowTarget, "hunt");
    if (isCommandCancelled() || !bot.entity || bot.health < START_HEALTH || bot.food < START_FOOD) return;
    q.skeletons = !supply.ok && supply.reason === "missing_items" && count("arrow") < arrowTarget;
  }
  if (!q.skeletons && !q.spiders) return;
  // A spare shield in its bag (a shield wears out in a couple of hunts, and
  // with none it can't stop the arrows): from its chests, or made from their
  // planks and an iron ingot. Short of it, it goes with the one it holds
  // (a hunt for string too: a shield it needs, armour only helps)
  await spareShield();
  if (isCommandCancelled()) return;
  if (bot.inventory.slots[45]?.name !== "shield" && count("shield") === 0) {
    console.log("Night hunt: not tonight (no shield to be had).");
    return;
  }
  if (downInTheMine()) {
    await upFromTheMine();
    if (isCommandCancelled() || !bot.entity) return;
    if (downInTheMine()) {
      console.log("Night hunt: not tonight (no way up out of my mine).");
      return;
    }
  }
  // Gathering or packing a shield can take the rest of the night.
  if (bot.time.timeOfDay < EVENING_FROM || bot.time.timeOfDay > EVENING_TO) return;
  const lastHunt = getMemory().nightHunt?.day ?? gameDay() - EVERY_DAYS;
  await updateMemory({ nightHunt: { day: gameDay() } });
  const what = [
    q.skeletons ? "skeletons for their arrows" : null,
    q.spiders ? "spiders for their string" : null,
  ].filter(Boolean).join(", ");
  report(`I'm out hunting tonight: ${what}.`);
  const at = shelter();
  const home = at ? new Vec3(at.x, at.y, at.z) : bot.entity.position.clone();
  const connection = bot;
  const goOn = () => bot === connection && !!bot.entity && bot.health > 0 && !isCommandCancelled();
  const spots = await lightsRound(home, goOn);
  if (!spots || !goOn()) return;
  ground = spots;
  console.log(`Night hunt: my ground is within ${farOut} of ${ground.length} spots (my buildings, my shelter and my torches up top).`);
  const before = { arrows: count("arrow"), bows: count("bow"), string: count("string") };
  const { holdPosition } = await import("../managers/stuckWatch");
  // Only ordinary hunts wait for mobs to come out at dusk.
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
  let gatherAt = 0;
  const { dropsLyingNear, pickupNearbyItems } = await import("../actions/pickup");
  const { combatHasBody } = await import("../actions/combatReflex");
  const { isCreeperReflexActive } = await import("../actions/creeperReflex");
  keepOutside("nightHunt", true);
  try {
    while (goOn() && mobsOut() && Date.now() < until && bot.health > leaveHealth) {
      holdPosition(5_000); // waiting for what comes is standing still on purpose
      const needed = quarry(arrowTarget);
      q.skeletons &&= needed.skeletons;
      q.spiders &&= needed.spiders;
      if (!q.skeletons && !q.spiders) break;
      // What a fight left: its reflexes kill most of what comes at it and
      // pick nothing up, and the arrows lay there
      if (!combatHasBody() && !isCreeperReflexActive() && Date.now() >= gatherAt && dropsLyingNear(DROPS_ROUND) > 0) {
        await pickupNearbyItems(bot, DROPS_ROUND);
        gatherAt = Date.now() + DROPS_EVERY_MS;
        continue;
      }
      const mob = nextQuarry(home, q);
      if (mob) {
        await fight(mob);
        waitedHere = Date.now();
        continue;
      }
      // Nothing here: a while at this stop for what comes, then on
      if (Date.now() - waitedHere < WAIT_AT_STOP_MS) {
        await sleep(1_000);
        continue;
      }
      const stop = nextStop(home, bearing);
      if (!stop) {
        if (++nowhere >= NOWHERE_TRIES) break;
        bearing += Math.PI;
        await sleep(1_000);
        continue;
      }
      nowhere = 0;
      bearing = stop.bearing;
      const goal = new pf.goals.GoalNear(stop.at.x, stop.at.y, stop.at.z, 3);
      const went = await goTo(goal);
      if (isCommandCancelled() || bot !== connection || !bot.entity) break;
      if (!went.ok) bearing += Math.PI / 2;
      const out = Math.round(fromHome(bot.entity.position, home));
      // (past its ground: where, and how it got there, so a hunt that strays can be told from one a fight took out)
      if (out > farOut) console.log(`Night hunt: ${out} from my torches at ${bot.entity.position.floored()}, after a walk to ${stop.at} (${went.ok ? "there" : went.reason}).`);
      furthest = Math.max(furthest, out);
      waitedHere = Date.now();
    }
  } finally {
    keepOutside("nightHunt", false);
    fighting.stop();
  }
  if (isCommandCancelled() && mobsOut() && bot.health > leaveHealth) {
    await updateMemory({ nightHunt: { day: lastHunt } });
    console.log("Night hunt: cut off; it goes on once I'm back.");
    return;
  }
  const got = { arrows: count("arrow") - before.arrows, bows: count("bow") - before.bows, string: count("string") - before.string };
  report(`Done hunting${bot.health <= leaveHealth ? " (hurt)" : ""}, ${furthest} blocks from my torches at most: ${got.arrows} arrows, ${got.bows} bows${got.string > 0 ? `, ${got.string} string` : ""}.`);
  return "Hunted near home.";
}
