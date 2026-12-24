// Path: src/skills/nightHunt.ts
// At home it hunts only for supplies it still needs after restocking.
// On a pearl patrol it seeks only endermen. It stays near its torches up
// on the ground round its home (`lightsRound`; its buildings and shelter
// count too), a stop at a time, dark stops first (where mobs come: never
// round its lit village), waiting a little at each for what comes.
// Only on open ground (no dark caves, no pits: keepOutside). It hunts
// until supplied, dawn or badly hurt (LEAVE_HEALTH).
// While its eyes of ender wait for pearls (blaze rods in), an
// enderman in sight comes first. A hit doesn't end a hunt (that's
// what it's out for); what else comes at it the fight reflexes deal with
// as always. Out for string only (no iron armour yet) it hunts spiders alone.

import pf from "mineflayer-pathfinder";
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { storedNear } from "../actions/storage";
import { isCommandCancelled } from "../core/commandContext";
import { daylight, mobsOut } from "../core/daylight";
import { dimensionNow, endgame, forestLocated } from "./endgame/state";
import { EYES_TO_LOOK, eyesWanted } from "./endgame/milestones";
import { KEEP, STOP_COLLECTING } from "../core/limits";
import { placingOnly } from "../core/movements";
import { report } from "../core/narrator";
import { describeFailure } from "../core/result";
import { keepOutside, overGround } from "../core/overGround";
import { isAnyReflexActive } from "../core/reflexes";
import { groundTop, inAPit } from "../core/pits";
import { underRock } from "../core/underRock";
import { breathe, findStates, statesOf } from "../core/chunks";
import { fighting } from "../core/plugins";
import { equipItem, goTo, lookAt, toLand } from "../core/primitives";
import { inWater, isWater } from "../core/water";
import { canSeePoint, type SightWorld } from "../actions/sight";
import { gameDay } from "../planner/diary";
import { getMemory, getPlaces, updateMemory } from "../managers/persistenceManager";
import { foodPoints, shelter } from "./capabilities";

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
// Check the view often on a patrol. A failed look gets another try from
// different ground instead of spending the night staring through a tree.
const PATROL_PAUSE_MS = 1_000;
const PATROL_LEG_MS = 12_000;
const LOOK_AGAIN_MS = 15_000;
// Another mob can close in while the enderman teleports to the hunter.
const LURE_CLEAR = 16;
const AFTER_FIGHT_MS = 4_000;
// What lies this close after a fight is picked up, then looked for again this much later
const DROPS_ROUND = 16;
const DROPS_EVERY_MS = 5_000;
// With no stop to walk on to this many times in a row, the hunt is over
const NOWHERE_TRIES = 3;
// A stop on land this much higher or lower than where it is isn't one
const MOST_CLIMB = 16;
// A lookout is expendable. A steep climb costs most of a patrol leg.
const PATROL_RISE = 4;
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
// Endermen: with diamond gear only, seen this near, provoked only this well
const ENDER_SIGHT = 24;
const ENDER_HEALTH = 16;
// While its eyes of ender wait for pearls (its blaze rods are in): endermen
// first, looked for this far off, fought this long (40 health, and they teleport)
const PEARL_SIGHT = 48;
// ... and gone for this far from its ground, out in the dark past its lights
// where they spawn (everything else stays within farOut)
const PEARL_FAR_OUT = 100;
const ENDER_FIGHT_MS = 25_000;
// Tonight's: endermen first
let forPearls = false;
// Free slots it sets out with: fewer, and it empties its bag at home first
const ROOM_TO_HUNT = 9;
// Tonight's ground: its buildings, its shelter and its torches up top (lightsRound)
let ground: Vec3[] = [];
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
// Nearby threats can interrupt a fight even when their drops are not wanted.
const HUNTABLE = new Set(["zombie", "zombie_villager", "husk", "drowned", "skeleton", "stray", "spider"]);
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

/** An extra hunt only for the arrows it needs to leave for the spawner. */
export function blazeArrowsDue(): boolean {
  const done = getMemory().milestones ?? {};
  const e = endgame();
  return !!done["fortress"] && !done["blaze_rods"] && !!e.netherWay?.open && !e.netherDropped &&
    dimensionNow() === "overworld" && count("bow") + storedNear("bow") > 0 &&
    count("arrow") + storedNear("arrow") < KEEP.trip.minBlazeArrows;
}

const daysSinceHunt = () => gameDay() - (getMemory().nightHunt?.day ?? -Infinity);

/** What it hunts for tonight: skeletons while short of arrows, endermen with diamond gear while short of pearls, spiders while short of string. */
function quarry(arrowTarget: number = KEEP.carried.arrows): { skeletons: boolean; endermen: boolean; spiders: boolean } {
  return {
    skeletons: count("arrow") < arrowTarget,
    // (spiders come out at night only: its string for a fishing rod or a bow)
    spiders: owned("string") + 2 * owned("fishing_rod") < STOP_COLLECTING.nightHunt.string,
    // (an eye of ender is a pearl made into one: it counts)
    endermen: !forestLocated() && diamondGear() && owned("ender_pearl") + owned("ender_eye") < STOP_COLLECTING.nightHunt.enderPearls,
  };
}

/** True while its eyes of ender wait only for pearls: its blaze rods are in, the eyes aren't made, and it's geared for endermen. */
function pearlsWanted(q: { endermen: boolean }): boolean {
  const done = getMemory().milestones ?? {};
  if (!q.endermen || !done["blaze_rods"] || dimensionNow() !== "overworld") return false;
  const e = endgame();
  // Once the stronghold is located, finding its portal room costs no eyes.
  const target = e.endPortal ? eyesWanted(e) : e.stronghold ? 0 : Math.min(eyesWanted(e), EYES_TO_LOOK);
  return owned("ender_pearl") + owned("ender_eye") < target;
}

/** True while its eyes of ender wait for pearls (its night hunts go for endermen first then, and it hunts more nights). */
export function huntingForPearls(): boolean {
  return pearlsWanted(quarry());
}

/** Keep the post as shelter when it lacks protection or food for an open fight. */
export function readyToPatrol(): boolean {
  return diamondGear() && /^(iron|diamond|netherite)_leggings$/.test(bot.inventory.slots[7]?.name ?? "") &&
    (fighting.hasShield() || count("shield") > 0) && foodPoints() > 0;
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
  if (!q.skeletons && !q.spiders && !q.endermen) return "no supplies needed";
  const every = pearlsWanted(q) || blazeArrowsDue() ? QUEST_EVERY_DAYS : EVERY_DAYS;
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

/** The next one to go for: a skeleton first, else (with diamond gear and well) an enderman; null with none. */
function nextQuarry(home: Vec3, q: { skeletons: boolean; endermen: boolean; spiders: boolean }, patrol: boolean): Entity | null {
  const me = bot.entity.position;
  const reach = (e: Entity): number => (forPearls && e.name === "enderman" ? Math.max(farOut, PEARL_FAR_OUT) : farOut);
  // A patrol can start far from home. It draws nearby endermen to the
  // hunter, so the boundary for walking stops doesn't limit its sight.
  const near = Object.values(bot.entities).filter((e) =>
    e.isValid && (outOfReach.get(e.id) ?? 0) < Date.now() &&
    (patrol ? e.name === "enderman" : fromHome(e.position, home) <= reach(e)));
  const byDistance = (a: Entity, b: Entity): number => a.position.distanceTo(me) - b.position.distanceTo(me);
  // (not one stood in water or by it: it would only teleport off)
  const dry = (e: Entity): boolean => !/water/.test(bot.blockAt(e.position.floored())?.name ?? "");
  const enderman = (sight: number): Entity | null =>
    q.endermen && bot.health >= ENDER_HEALTH
      ? (near.filter((e) => e.name === "enderman" && e.position.distanceTo(me) <= sight && dry(e) && inSight(e, ENDER_HEAD)).sort(byDistance)[0] ?? null)
      : null;
  // Out for pearls: an enderman in sight comes before everything else
  const first = forPearls ? enderman(PEARL_SIGHT) : null;
  if (first || patrol) return first;
  const skeleton = q.skeletons ? near.filter((e) => SKELETONS.has(e.name ?? "") && e.position.distanceTo(me) <= SIGHT && inSight(e, 1)).sort(byDistance)[0] : undefined;
  if (skeleton) return skeleton;
  const spider = q.spiders ? near.filter((e) => e.name === "spider" && e.position.distanceTo(me) <= SIGHT && inSight(e, 0.5)).sort(byDistance)[0] : undefined;
  if (spider) return spider;
  return enderman(ENDER_SIGHT);
}

/** A skipped look doesn't count as an attempt. */
async function provoke(enderman: Entity, patrol: boolean): Promise<boolean | null> {
  const { isAngry, getPriorityTargets } = await import("../actions/combat");
  const until = Date.now() + STARE_MS;
  let looked = false;
  while (Date.now() < until && enderman.isValid && !isAngry(enderman) && !isCommandCancelled()) {
    if (patrol && (isAnyReflexActive() || bot.health < ENDER_HEALTH || !inSight(enderman, ENDER_HEAD) ||
        getPriorityTargets(LURE_CLEAR).some(e => e !== enderman && inSight(e, e.height / 2)) ||
        bot.nearestEntity(e => e.name === "creeper" && e.position.distanceTo(bot.entity.position) <= LURE_CLEAR && inSight(e, 0.85)))) break;
    await lookAt(enderman.position.offset(0, ENDER_HEAD, 0)).catch(() => {});
    looked = true;
    await sleep(100);
  }
  if (!looked && !isAngry(enderman)) return null;
  return enderman.isValid && isAngry(enderman);
}

/** Fights `mob` till it's gone, it's too hurt, or FIGHT_MS; then picks up what lies round it. */
async function fight(mob: Entity, patrol = false): Promise<void> {
  const { attackEntity } = await import("../actions/combat");
  const { collectValuables, pickupNearbyItems } = await import("../actions/pickup");
  const { holdPosition } = await import("../managers/stuckWatch");
  if (!patrol) await attackEntity(mob, false);
  let until = Date.now() + (mob.name === "enderman" ? ENDER_FIGHT_MS : FIGHT_MS);
  let target = mob;
  let nearest = mob.position.distanceTo(bot.entity.position);
  const { combatHasBody, isShooter } = await import("../actions/combatReflex");
  const { isCreeperReflexActive } = await import("../actions/creeperReflex");
  let interrupted = false;
  let waiting = false;
  while (Date.now() < until && bot.entities[mob.id] && bot.health > leaveHealth && !isCommandCancelled()) {
    nearest = Math.min(nearest, mob.position.distanceTo(bot.entity.position));
    // While a reflex has the body (a zombie on it, a creeper) this fight has
    // no go at its mob: that time doesn't count, or skeletons on open ground
    // were written off as out of reach and shot it as it walked on
    if (combatHasBody() || isCreeperReflexActive() || (patrol && isAnyReflexActive())) {
      interrupted = true;
      if (!patrol) until += 250;
      await sleep(250);
      continue;
    }
    // Both the melee tactics and PvP start following as soon as we attack.
    // Hold the clear spot and look below its eyes while it closes the gap.
    if (patrol && mob.position.distanceTo(bot.entity.position) > GOT_AT) {
      if (fighting.target() === mob) fighting.stop({ keepShield: true });
      if (!waiting) console.log("Pearl patrol: waiting with my shield for the enderman to come closer.");
      waiting = true;
      holdPosition(1_000);
      fighting.guard();
      await lookAt(mob.position);
      await sleep(100);
      continue;
    }
    if (interrupted || (patrol && fighting.target() !== mob)) {
      interrupted = false;
      waiting = false;
      await attackEntity(target, false);
    }
    if (patrol) {
      // Defensive reflexes handle other mobs. Keep the original target
      // when a zombie runs past while the enderman teleports.
      fighting.unstick();
      await sleep(250);
      continue;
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
  if (!patrol || (!isAnyReflexActive() && fighting.target() === mob)) fighting.stop();
  if (patrol) {
    if (waiting && !isAnyReflexActive() && !fighting.target()) fighting.lower();
    if (bot.entities[mob.id]) outOfReach.set(mob.id, Date.now() + LOOK_AGAIN_MS);
    return;
  }
  if (bot.entities[mob.id]) {
    if (nearest > GOT_AT && !isCommandCancelled()) {
      outOfReach.set(mob.id, Date.now() + UNREACHABLE_MS);
      console.log(`Night hunt: can't get at the ${mob.name} (${nearest.toFixed(1)} away at the nearest); leaving it be for now.`);
    }
    return;
  }
  await pickupNearbyItems(bot, 8);
  // What's worth the most (an enderman's pearl) it makes room for, throwing
  // out what it can best do without: with its bag full the pearl lay there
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

type Patrol = { seekShade: boolean; recent: Vec3[]; outsidePlots: (p: { x: number; z: number }) => boolean };

// A ravine floor can have full skylight and room for short walks in both
// directions. Check the surrounding heights between walks, not at each step.
const inPatrolPit = (at: Vec3): boolean => inAPit(at) || inAPit(at, groundTop, LEG);

// Close enough to a dry stop can still be several blocks out in the water.
class PatrolStop extends pf.goals.GoalNear {
  override isEnd(node: pf.Move): boolean {
    if (!super.isEnd(node)) return false;
    const feet = bot.blockAt(new Vec3(node.x, node.y, node.z));
    return !!feet && !isWater(feet.name) && !isWater(bot.blockAt(feet.position.offset(0, -1, 0))?.name);
  }
}

async function patrolGround(): Promise<Patrol> {
  // A roof can be dark and open to the sky. Read the plots once, since
  // the pathfinder also checks every proposed scaffold against them.
  const plots = (await import("../building/project")).houseGrounds();
  return {
    seekShade: false,
    recent: [],
    outsidePlots: (p) => !plots.some((h) => p.x >= h.x && p.x < h.x + h.width && p.z >= h.z && p.z < h.z + h.depth),
  };
}

/**
 * The next stop out from where it is, a leg on (`bearing`: the way it's
 * going, in radians), on dry ground within FAR_OUT of home; the way it
 * went is kept as long as it can be. Null: nowhere.
 */
function nextStop(home: Vec3, bearing: number, patrol?: Patrol): { at: Vec3; bearing: number } | null {
  const me = bot.entity.position;
  const distance = fromHome(me, home);
  const outside = distance > farOut;
  const seekShade = patrol && daylight() && patrol.seekShade;
  let fallback: { at: Vec3; bearing: number } | null = null;
  let alongBank: { at: Vec3; bearing: number } | null = null;
  const why = { far: 0, unknown: 0, climb: 0, wet: 0, lit: 0 };
  // Dark stops first (no light of torches or lamps there): mobs only come
  // where it's dark, and it wandered round its lit village finding none;
  // anywhere only with none dark in reach. A shorter leg where a full one
  // finds nowhere: by water or a slope
  const legs: [number, boolean][] = [[LEG, true], [LEG / 2, true], [LEG, false], [LEG / 2, false]];
  if (patrol) legs.push([LEG / 4, false]);
  for (const [leg, darkOnly] of legs) {
    for (const turn of TURNS) {
      const a = bearing + turn;
      const x = Math.floor(me.x + leg * Math.cos(a));
      const z = Math.floor(me.z + leg * Math.sin(a));
      const at = new Vec3(x, 0, z);
      if (patrol && !patrol.outsidePlots(at)) continue;
      // (out past its ground when night came: any stop that brings it nearer, so it hunts its way back)
      const away = fromHome(at, home);
      const sideways = outside && away > distance - leg / 2;
      if ((!outside && away > farOut) || (sideways && (!patrol || away >= distance))) {
        why.far++;
        continue;
      }
      const top = groundTop(x, z);
      if (top === null) {
        why.unknown++;
        continue;
      }
      if (patrol ? Math.abs(top + 1 - me.y) > PATROL_RISE : Math.abs(top - me.y) > MOST_CLIMB) {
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
      if (patrol) {
        // Look from open ground and from the shade where endermen
        // can linger in daylight. Never choose a stop under rock.
        const feet = bot.blockAt(stop.at);
        if (!feet || feet.boundingBox === "block" || bot.blockAt(stop.at.offset(0, 1, 0))?.boundingBox !== "empty") continue;
        if ((feet.skyLight < 15 && underRock(stop.at)) || inPatrolPit(stop.at)) continue;
        const recent = patrol.recent.some((p) => flat(p, stop.at) < LEG / 2);
        if (sideways) {
          // A river can rule out every direct leg. Follow new dry ground
          // along the bank if it still brings the patrol closer to home.
          if (!recent && feet.skyLight === 15) alongBank ??= stop;
          continue;
        }
        if (recent || (seekShade ? feet.skyLight === 15 : feet.skyLight < 15)) {
          fallback ??= stop;
          continue;
        }
      }
      return stop;
    }
  }
  if (fallback) return fallback;
  if (alongBank) return alongBank;
  console.log(`Night hunt: no stop from ${me.floored()} (${fromHome(me, home).toFixed(0)} from my torches): ${why.far} too far, ${why.unknown} not loaded, ${why.climb} too high or low, ${why.wet} in water, ${why.lit} lit.`);
  return null;
}

// Use the shelter's nearby supplies without starting another trip for a spare.
const SHELTER_REACH = 16;

function patrolSword() {
  return bot.inventory.items().find((i) => /^(diamond|netherite)_sword$/.test(i.name) &&
    (i.maxDurability ?? 0) - (i.durabilityUsed ?? 0) >= KEEP.patrolSwordUses);
}

/** Return for a replacement before a worn sword breaks in a fight. */
async function armForPatrol(): Promise<boolean> {
  if (!patrolSword()) {
    console.log("Pearl patrol: going home for a fresh sword.");
    const back = await (await import("./choreTurns")).comeHome();
    if (!back.ok || isCommandCancelled()) return false;
    const { acquire } = await import("./acquire");
    const { liveWorld, SOURCES } = await import("./world");
    const made = await acquire("diamond_sword", count("diamond_sword") + 1, {
      ...liveWorld, sources: SOURCES.filter((s) => s.name === "taking from my chests"),
    });
    if (!made.ok) console.log(`Pearl patrol: could not replace my sword (${describeFailure(made)}).`);
    if (isCommandCancelled() || !patrolSword()) return false;
    await spareShield();
  } else if (count("shield") === 0 && bot.inventory.emptySlotCount() > 0 && !isCommandCancelled()) {
    // The shield can wear out before the sword. Restock while already
    // at the table, including after replacing a broken shield.
    const { inShelterRoom } = await import("../actions/building");
    if (inShelterRoom(bot.entity.position)) {
      const { keepNear, reachNow } = await import("../actions/goToKnown");
      await keepNear(Math.min(SHELTER_REACH, reachNow()), spareShield);
    }
  }
  const sword = patrolSword();
  return !!sword && !isCommandCancelled() && (await equipItem(sword.name)).ok;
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
export async function huntTonight(mode: "ordinary" | "pearls" = "ordinary", shiftEnded: () => boolean = () => false): Promise<string | undefined> {
  const q = quarry();
  const patrol = mode === "pearls";
  if (patrol && (!pearlsWanted(q) || !readyToPatrol())) return;
  // Out for string only (no iron armour or shield yet): nothing else is gone
  // after, near home, and home sooner
  const onlyString = !patrol && stringOnly();
  const arrowsOnly = !patrol && !onlyString && daysSinceHunt() < EVERY_DAYS && blazeArrowsDue();
  const arrowTarget = arrowsOnly ? KEEP.trip.minBlazeArrows : KEEP.carried.arrows;
  if (arrowsOnly) {
    q.endermen = false;
    q.spiders = false;
  }
  farOut = patrol ? PEARL_FAR_OUT : onlyString ? STRING_FAR_OUT : FAR_OUT;
  leaveHealth = onlyString ? STRING_LEAVE_HEALTH : LEAVE_HEALTH;
  if (onlyString) {
    q.skeletons = false;
    q.endermen = false;
  }
  forPearls = pearlsWanted(q);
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
  if (bot.inventory.emptySlotCount() < ROOM_TO_HUNT && (!patrol || bot.inventory.emptySlotCount() === 0)) {
    const { storeItems } = await import("../actions/storage");
    await storeItems("unload");
    if (isCommandCancelled()) return;
    console.log(`Night hunt: ${bot.inventory.emptySlotCount()} slots free to set out with.`);
  }
  const { downInMyMine, downInTheMine, upFromTheMine } = await import("./mine");
  // A patrol can start under rock far from any of the mine's passages.
  const needsStairs = () => patrol ? downInMyMine(bot.entity.position) : downInTheMine();
  if (q.skeletons) {
    q.skeletons = false;
    if (!patrol && !forPearls) {
      if (needsStairs()) {
        await upFromTheMine();
        if (isCommandCancelled() || !bot.entity || needsStairs()) return;
      }
      const supply = await (await import("./arrows")).restockArrows(arrowTarget, "hunt");
      if (isCommandCancelled() || !bot.entity || bot.health < START_HEALTH || bot.food < START_FOOD) return;
      q.skeletons = !supply.ok && supply.reason === "missing_items" && count("arrow") < arrowTarget;
    }
  }
  if (!q.skeletons && !q.spiders && !q.endermen) return;
  // A spare shield in its bag (a shield wears out in a couple of hunts, and
  // with none it can't stop the arrows): from its chests, or made from their
  // planks and an iron ingot. Short of it, it goes with the one it holds
  // (a hunt for string too: a shield it needs, armour only helps)
  if (patrol) {
    if (!fighting.hasShield()) await (await import("../actions/armor")).wearBestArmor();
    if (!fighting.hasShield() || !(await armForPatrol())) return;
  } else await spareShield();
  if (isCommandCancelled()) return;
  if (bot.inventory.slots[45]?.name !== "shield" && count("shield") === 0) {
    console.log("Night hunt: not tonight (no shield to be had).");
    return;
  }
  if (needsStairs()) {
    await upFromTheMine();
    if (isCommandCancelled() || !bot.entity) return;
    if (needsStairs()) {
      console.log("Night hunt: not tonight (no way up out of my mine).");
      return;
    }
  }
  // Gathering or packing a shield can take the rest of the night.
  if (!patrol && (bot.time.timeOfDay < EVENING_FROM || bot.time.timeOfDay > EVENING_TO)) return;
  const lastHunt = getMemory().nightHunt?.day ?? gameDay() - EVERY_DAYS;
  if (shiftEnded() || (patrol && !huntingForPearls())) return;
  const byDay = patrol && daylight();
  if (!byDay) await updateMemory({ nightHunt: { day: gameDay() } });
  const what = patrol ? "endermen on foot, across open ground" : [
    q.endermen ? "endermen for their pearls" : null,
    q.skeletons ? "skeletons for their arrows" : null,
    q.spiders ? "spiders for their string" : null,
  ].filter(Boolean).join(", ");
  report(patrol ? `I'm hunting ${what}.` : `I'm out hunting tonight: ${what}.`);
  const at = shelter();
  const home = at ? new Vec3(at.x, at.y, at.z) : bot.entity.position.clone();
  const connection = bot;
  const goOn = () => bot === connection && !!bot.entity && bot.health > 0 && !isCommandCancelled() && !shiftEnded();
  const spots = await lightsRound(home, goOn);
  if (!spots || !goOn()) return;
  ground = spots;
  console.log(`Night hunt: my ground is within ${farOut} of ${ground.length} spots (my buildings, my shelter and my torches up top).`);
  const before = { arrows: count("arrow"), bows: count("bow"), pearls: count("ender_pearl"), string: count("string") };
  const { holdPosition } = await import("../managers/stuckWatch");
  // Only ordinary hunts wait for mobs to come out at dusk.
  const dark = Date.now() + WAIT_FOR_DARK_MS;
  while (!patrol && !mobsOut() && Date.now() < dark && !isCommandCancelled()) {
    holdPosition(5_000);
    await sleep(2_000);
  }
  const until = Date.now() + HUNT_MS;
  let bearing = Math.random() * 2 * Math.PI;
  let waitedHere = Date.now();
  let furthest = 0;
  let nowhere = 0;
  let failedLegs = 0;
  let triedBoat = false;
  let gatherAt = 0;
  let healingSince = 0;
  const { dropsLyingNear, pickupNearbyItems, collectValuables, valuablesLeft } = await import("../actions/pickup");
  const { combatHasBody } = await import("../actions/combatReflex");
  const { isCreeperReflexActive } = await import("../actions/creeperReflex");
  const route = patrol ? await patrolGround() : undefined;
  const engaged = new Set<Entity>();
  const killed = new Set<Entity>();
  let lureAfter = 0;
  // A defensive fight can interrupt the look before the enderman shows anger.
  const stopWatchingSwings = patrol ? fighting.onSwing((target) => {
    lureAfter = Date.now() + AFTER_FIGHT_MS;
    if (target.name === "enderman") engaged.add(target);
  }) : undefined;
  const died = (e: Entity): void => {
    if (engaged.has(e)) killed.add(e);
  };
  const pearl = (name: string): boolean => name === "ender_pearl";
  let looks = 0;
  let stops = 0;
  keepOutside("nightHunt", true);
  if (patrol) connection.on("entityDead", died);
  try {
    while (!isCommandCancelled() && (patrol ? !shiftEnded() : mobsOut()) && Date.now() < until && bot.health > leaveHealth) {
      holdPosition(5_000); // waiting for what comes is standing still on purpose
      if (!patrol) {
        const needed = quarry(arrowTarget);
        q.skeletons &&= needed.skeletons;
        q.spiders &&= needed.spiders;
        q.endermen &&= needed.endermen;
        if (!q.skeletons && !q.spiders && !q.endermen) break;
      }
      if (patrol) {
        if (isAnyReflexActive()) {
          lureAfter = Date.now() + AFTER_FIGHT_MS;
          await sleep(250);
          continue;
        }
        if (Date.now() >= gatherAt && valuablesLeft(bot.entity.position, DROPS_ROUND, pearl)["ender_pearl"]) {
          await collectValuables(bot.entity.position.clone(), DROPS_ROUND, pearl);
          gatherAt = Date.now() + DROPS_EVERY_MS;
          continue;
        }
        if (!huntingForPearls() || !readyToPatrol() || !patrolSword()) break;
        if (!fighting.hasShield()) {
          await (await import("../actions/armor")).wearBestArmor();
          if (!fighting.hasShield()) break;
        }
        if (bot.food < START_FOOD) {
          if (!(await eatToHeal())) break;
          await sleep(250);
          continue;
        }
        if (bot.health < ENDER_HEALTH) {
          healingSince ||= Date.now();
          if (Date.now() - healingSince > HEAL_MS) break;
          await sleep(1_000);
          continue;
        }
        healingSince = 0;
      }
      // What a fight left: its reflexes kill most of what comes at it and
      // pick nothing up, and the arrows lay there
      if (!patrol && !combatHasBody() && !isCreeperReflexActive() && Date.now() >= gatherAt && dropsLyingNear(DROPS_ROUND) > 0) {
        await pickupNearbyItems(bot, DROPS_ROUND);
        gatherAt = Date.now() + DROPS_EVERY_MS;
        continue;
      }
      const mob = Date.now() < lureAfter ? null : nextQuarry(home, q, patrol);
      if (mob?.name === "enderman") {
        const distance = Math.round(mob.position.distanceTo(bot.entity.position));
        const angry = await provoke(mob, patrol);
        if (angry === null) {
          if (patrol) console.log("Pearl patrol: leaving this look for a safer spot.");
          outOfReach.set(mob.id, Date.now() + LOOK_AGAIN_MS);
          continue;
        }
        if (patrol) {
          looks++;
          console.log(`Pearl patrol: looked at an enderman ${distance} blocks away (${angry ? "angry" : "no reaction"}).`);
          if (angry) engaged.add(mob);
          else outOfReach.set(mob.id, Date.now() + LOOK_AGAIN_MS);
        }
        if (angry) await fight(mob, patrol);
        waitedHere = Date.now();
        continue;
      }
      if (mob) {
        await fight(mob);
        waitedHere = Date.now();
        continue;
      }
      // Nothing here: a while at this stop for what comes, then on
      if (Date.now() - waitedHere < (patrol ? PATROL_PAUSE_MS : WAIT_AT_STOP_MS)) {
        await sleep(1_000);
        continue;
      }
      const inPit = route && !inWater() && inPatrolPit(bot.entity.position);
      const stop = inPit || failedLegs >= NOWHERE_TRIES ? null : nextStop(home, bearing, route);
      // Outside the patrol area every stop must bring it closer. On the
      // far bank the only such stops can be across a river too wide to swim.
      if (route && !inPit && !triedBoat && (!stop || failedLegs > 0) && fromHome(bot.entity.position, home) > farOut) {
        const { hasBoat, waterAhead, crossWaterByBoat } = await import("../actions/boat");
        if (isCommandCancelled() || isAnyReflexActive() || shiftEnded()) continue;
        if (hasBoat() && waterAhead(home)) {
          triedBoat = true;
          const crossed = await placingOnly(route.outsidePlots, () => crossWaterByBoat(home));
          if (isCommandCancelled() || bot !== connection || !bot.entity) break;
          if (crossed) failedLegs = nowhere = 0;
          // Even a failed launch can leave it on a different bank.
          continue;
        }
      }
      if (!stop) {
        if (inPit || ++nowhere >= NOWHERE_TRIES || failedLegs >= NOWHERE_TRIES) {
          if (!route) break;
          if (inWater()) {
            const ashore = await placingOnly(route.outsidePlots, () => toLand("no patrol stop", 0));
            if (!ashore || isCommandCancelled() || bot !== connection || !bot.entity || inWater()) break;
            failedLegs = nowhere = 0;
            continue;
          }
          // A patrol leg stays level. Getting back to the surface can take
          // a staircase through rock before there's anywhere to patrol.
          const { climbToRim } = await import("../actions/movement");
          const interrupt = () => shiftEnded() || !!nextQuarry(home, q, true);
          const out = await placingOnly(route.outsidePlots, () => climbToRim(home, route.outsidePlots, interrupt));
          if (isCommandCancelled() || bot !== connection || !bot.entity) break;
          if (!out && !isAnyReflexActive() && !interrupt()) break;
          failedLegs = nowhere = 0;
          continue;
        }
        bearing += Math.PI;
        await sleep(1_000);
        continue;
      }
      nowhere = 0;
      bearing = stop.bearing;
      const Goal = route ? PatrolStop : pf.goals.GoalNear;
      const goal = new Goal(stop.at.x, stop.at.y, stop.at.z, 3);
      if (route) {
        route.seekShade = !route.seekShade;
        route.recent.push(bot.entity.position.clone());
        if (route.recent.length > 8) route.recent.shift();
      }
      // An enderman may teleport away before the end of a long walk.
      let spotted = false;
      const stopWhen = () => (spotted = Date.now() >= lureAfter && !!nextQuarry(home, q, true));
      // Cross gaps at foot level. The pathfinder can otherwise stack two
      // columns beside a cliff even with single-block towers disabled.
      const level = Math.floor(bot.entity.position.y);
      const went = route
        ? await placingOnly((p) => p.y < level && route.outsidePlots(p),
            () => overGround(() => goTo(goal, { timeoutMs: PATROL_LEG_MS, stopWhen })))
        : await goTo(goal);
      if (spotted) continue;
      if (isCommandCancelled() || bot !== connection || !bot.entity) break;
      if (route && went.ok && (inWater() || inPatrolPit(bot.entity.position))) {
        failedLegs++;
        continue;
      }
      if (route && !isAnyReflexActive()) failedLegs = went.ok ? 0 : failedLegs + 1;
      if (patrol && went.ok) {
        triedBoat = false;
        stops++;
      }
      if (patrol && (!went.ok || stops % 5 === 1))
        console.log(`Pearl patrol: ${stops} stops, at ${bot.entity.position.floored()} (${went.ok ? "there" : went.reason}), ${looks} looks, ${killed.size} deaths, ${count("ender_pearl") - before.pearls} pearls.`);
      if (!went.ok) bearing += Math.PI / 2;
      const out = Math.round(fromHome(bot.entity.position, home));
      // (past its ground: where, and how it got there, so a hunt that strays can be told from one a fight took out)
      if (out > farOut) console.log(`Night hunt: ${out} from my torches at ${bot.entity.position.floored()}, after a walk to ${stop.at} (${went.ok ? "there" : went.reason}).`);
      furthest = Math.max(furthest, out);
      waitedHere = Date.now();
    }
    // A retreat ends the patrol before the defensive fight is over. Keep
    // listening for the target's death while the reflex still has the body.
    if (patrol && engaged.size > killed.size && combatHasBody()) {
      const end = Date.now() + ENDER_FIGHT_MS;
      let clearSince = 0;
      while (!isCommandCancelled() && bot === connection && bot.health > 0 && Date.now() < end) {
        // The reflex can release the body briefly when the mob teleports.
        if (combatHasBody()) clearSince = 0;
        else if (!clearSince) clearSince = Date.now();
        else if (Date.now() - clearSince >= 500) break;
        await sleep(100);
      }
    }
  } finally {
    stopWatchingSwings?.();
    if (patrol) connection.off("entityDead", died);
    keepOutside("nightHunt", false);
    if (!patrol || !isAnyReflexActive()) fighting.stop();
  }
  // Cut off by other work (new gear made, a job of the owner's) with the
  // night still on: not counted, so the night routine hunts on once it's
  // back (it took the night for hunted, and spent it on other work)
  if (isCommandCancelled() && byDay) return;
  if (isCommandCancelled() && mobsOut() && bot.health > leaveHealth) {
    await updateMemory({ nightHunt: { day: lastHunt } });
    console.log("Night hunt: cut off; it goes on once I'm back.");
    return;
  }
  const got = { arrows: count("arrow") - before.arrows, bows: count("bow") - before.bows, pearls: count("ender_pearl") - before.pearls, string: count("string") - before.string };
  if (patrol) {
    // No hunt took place. Let patrolTask back off before it tries again.
    if (!stops && !looks && !killed.size && got.pearls <= 0) return;
    const summary = `Hunted endermen on foot. I made ${stops} stops, tried ${looks} ${looks === 1 ? "time" : "times"} to draw them in, saw ${killed.size} die and picked up ${got.pearls} ${got.pearls === 1 ? "pearl" : "pearls"}.`;
    report(summary);
    return summary;
  }
  report(`Done hunting${bot.health <= leaveHealth ? " (hurt)" : ""}, ${furthest} blocks from my torches at most: ${got.arrows} arrows, ${got.bows} bows${got.string > 0 ? `, ${got.string} string` : ""}${got.pearls > 0 ? `, ${got.pearls} ender pearls` : ""}.`);
  return "Hunted near home.";
}
