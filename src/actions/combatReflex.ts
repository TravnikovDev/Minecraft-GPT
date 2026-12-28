// Path: src/actions/combatReflex.ts
// Survival reflex: when a hostile mob hits the bot or gets into melee range,
// the bot pauses its task, takes out its best weapon and fights until the mob
// is dead or gone, then the task carries on. Before this, self-defense started
// an attack but the running task kept setting new walking goals, cancelling
// the fight while zombies and spiders hit the bot.
// Creepers are left to the creeper reflex, and running out of air wins over
// fighting. Losing a fight (4 hearts or less) it backs off like a player:
// stops swinging and runs from the mobs until they're far or it has healed.

import type { Entity } from "prismarine-entity";
import pf, { type goals } from "mineflayer-pathfinder";
import type { Vec3 } from "vec3";
import { bot, listen, onConnectionEnd } from "../core/body";
import { breathClearance } from "../core/dragonBreath";
import { setHurry } from "../core/movements";
import { report } from "../core/narrator";
import { equipItem, faceNow, setControl, hitEntity, lookAt, useHeldItemToward } from "../core/primitives";
import { on } from "../core/events";
import { keepOutside } from "../core/overGround";
import { fighting, pathing, takeOverBody, watchBlocking } from "../core/plugins";
import { areReflexesMuted, asReflex, registerReflexStopper, setReflexActive } from "../core/reflexes";
import { bestMeleeWeapon, fightingPatrols, getPriorityTargets, isAngry, isCaptain, isPatrol } from "./combat";
import { hitTheOwner, ownerAttackers, ownerEntity, watchOwnerAttackers } from "./ownerAttackers";
import { combatFooting, downOrWet, netherCover } from "./edges";
import { canSeePoint, type SightWorld } from "./sight";
import { BACK_TO_HEAL, BLAZE_CLOSE, cancelBlazeDraw, chargingBlaze, guardFrom, hasBlazeBow, luringBlazes, shoot, visibleBlaze } from "./blazeCombat";
import { isSheltered } from "../core/sheltered";
import { isCreeperReflexActive } from "./creeperReflex";
import { isDrowningReflexActive } from "./drowningReflex";
import { isFallReflexActive } from "./fallReflex";
import { isLavaReflexActive } from "./lavaReflex";
import { aboutToEat, eatGoldenApple, eatToHeal, goldenAppleDue, isEating } from "./upkeep";
import { mobsOut } from "../core/daylight";

const CHECK_MS = 300;
const MELEE_RANGE = 3.5; // a mob this close is about to hit
const HIT_BACK_RANGE = 6; // after taking damage, fight what's this close
const NIGHT_RANGE = 8; // at night, deal with mobs before they reach the bot
const GIVE_UP_RANGE = 14; // stop chasing a mob that runs this far
// Lost from sight (round a corner, an enderman that teleported), a mob is
// waited for this long: going straight back to work turns its back on it
const LOST_MS = 2_500;
const MAX_FIGHT_MS = 30_000; // a mob the bot can't reach (on a wall, behind a fence)

const IGNORE_MS = 60_000; // after giving up on a mob, leave it alone this long
const RETREAT_HEALTH = 8; // 4 hearts: losing, back off
// Several at it at once: it backs off from half its health, cornered or not.
// It can't block what comes from its sides, and standing it out it went from
// 18 to 0 in eleven seconds (three zombies in a cave, its iron gear on);
// backing off along its way puts them all in front of it, one after another
const OUTNUMBERED_HEALTH = 10;
const SWARM_RANGE = MELEE_RANGE + 0.5;
// Backing off with nothing this near: it eats to heal as it goes
const EAT_CLEAR = 5;
const SAFE_HEALTH = 14; // healed enough to fight again
const FLEE_DISTANCE = 16; // how far to get from the mobs
const CORNERED_RANGE = 1.5; // a mob this close while running: hit it
const MAX_FLEE_MS = 25_000;
// It backs off at least this long once it starts
const MIN_FLEE_MS = 3_000;
const RETREAT_NOTICE_MS = 60_000;
// Archers shoot from further than it hits back: one hitting it from up to
// here is fought (when it can) or run from. Game test: a skeleton 6-7 blocks
// off shot it for a minute while it stood still eating, and killed it
export const ARCHERS = new Set(["skeleton", "stray", "pillager", "witch", "piglin", "blaze"]);
const ARCHER_RANGE = 16;
// Their arrows are stopped by a shield (not a witch's potions), and so are a blaze's fireballs
export const SHOOTERS = new Set(["skeleton", "stray", "pillager", "blaze"]);
// A drowned with a trident can stand outside sword reach and keep
// throwing. An unarmed one closes the gap like any other zombie.
export const throwsTridents = (e: Entity): boolean => e.name === "drowned" && e.heldItem?.name === "trident";
const isArcher = (e: Entity): boolean => ARCHERS.has(e.name ?? "") || throwsTridents(e);
export const isShooter = (e: Entity): boolean => SHOOTERS.has(e.name ?? "") || throwsTridents(e);
// How far off a shooter still hits it
export const SHOT_FROM = 24;
// An archer this close is charged even when hurt: running from it down a
// tunnel only gets it shot in the back (game test: at 8 health it backed off
// from a skeleton 4 blocks away, barely moved, took four arrows and died)
const ARCHER_CHARGE = 8;

// A creeper this close: the creeper reflex keeps the body, whatever else is about
const CREEPER_TOO_CLOSE = 5;

// Mobs faster than it: running from one only gets it bitten in the back
// (game test: backing off from a spider in a cave, a cave spider bit it from
// 4 health to 0 and it never hit back), so one this close is fought
export const FAST = new Set(["spider", "cave_spider", "silverfish", "endermite", "enderman"]);
const FAST_CHARGE = 4;
// A baby is faster than it too, and what its data says (the same place for each)
const BABIES = new Set(["zombie", "zombie_villager", "husk", "drowned", "zombified_piglin"]);
const BABY = 16;
/** True for a mob it can't outrun. */
const isFast = (e: Entity): boolean => FAST.has(e.name ?? "") || (BABIES.has(e.name ?? "") && (e.metadata as unknown[] | undefined)?.[BABY] === true);
// Caught while it ran, it fights on this long before it may run again: it
// was caught, so running on only gets it hit in the back
const STAND_MS = 6_000;
let standUntil = 0;
let counted: number | null = null; // the mob last counted as gone

// The owner is defended from whatever attacks them, whatever the bot was
// doing: what hit them lately within this far of it (gone after this far
// too), and a hostile mob this close to them, about to hit them
const DEFEND_RANGE = 24;
const BY_OWNER = 3;

/** True for a mob it fights for the owner: one that hit them lately, or a hostile one right by them. */
const forOwner = (e: Entity): boolean => {
  if (hitTheOwner(e)) return true;
  const owner = ownerEntity();
  return owner !== null && e.position.distanceTo(owner.position) <= BY_OWNER;
};

/** The mob attacking the owner it should fight now, if any (never a flyer, a patrol's captain or one it can't get at). */
function ownerThreat(): Entity | null {
  if (bot.health <= RETREAT_HEALTH) return null;
  const now = Date.now();
  const owner = ownerEntity();
  const usable = (e: Entity): boolean => isAlive(e) && !flies(e) && !isCaptain(e) && canFight(e) && (ignored.get(e.id) ?? 0) < now;
  const attacker = ownerAttackers(DEFEND_RANGE).find(usable);
  if (attacker || !owner) return attacker ?? null;
  return getPriorityTargets(DEFEND_RANGE).find((e) => e.position.distanceTo(owner.position) <= BY_OWNER && usable(e) && !outOfItsWay(e)) ?? null;
}

/** Fights for the owner when something attacks them; true when it does. */
function defendOwner(): boolean {
  const mob = ownerThreat();
  if (!mob) return false;
  console.log(`Combat reflex: defending the owner from ${mob.name} ${distanceTo(mob).toFixed(1)} blocks from me.`);
  engage(mob);
  return true;
}

/** One of a patrol this far off is never gone after, only hit back close by (it keeps away: see patrolReflex). */
const outOfItsWay = (e: Entity): boolean => isPatrol(e) && !fightingPatrols() && distanceTo(e) > HIT_BACK_RANGE;

/** True for an archer (or a fast mob) close enough to fight rather than run from (not one it gave up on reaching). */
function chargeArcher(e: Entity | null): boolean {
  if (e?.name === "blaze" && distanceTo(e) > BLAZE_CLOSE) return false;
  if (!e || (ignored.get(e.id) ?? 0) > Date.now() || downOrWet(e) || outOfItsWay(e)) return false;
  if (isFast(e)) return distanceTo(e) <= FAST_CHARGE;
  return isArcher(e) && distanceTo(e) <= ARCHER_CHARGE;
}

/** The nearest mob right on it (any kind it may fight), or null: cornered. */
function rightOnMe(): Entity | null {
  return getPriorityTargets(CORNERED_RANGE + 0.5)
    .filter((e) => isAlive(e) && !flies(e) && canFight(e))
    .sort((a, b) => distanceTo(a) - distanceTo(b))[0] ?? null;
}

// A mob hitting it this much nearer than the one it fights is fought first
const NEARER_HITTER = 1;
/** One that hit it lately, in reach and nearer than `fought` by NEARER_HITTER, or null. */
function hittingFromNearer(fought: Entity): Entity | null {
  const now = Date.now();
  return getPriorityTargets(MELEE_RANGE)
    // (one that hit it, or any right by it while what it fights is out of
    // reach: a spider bit it to death in 15 seconds, its hits never put down
    // to it, while it stood after a skeleton 15 blocks off)
    .filter((e) => e.id !== fought.id && ((hitBy.get(e.id) ?? 0) > now || distanceTo(fought) > MELEE_RANGE + 1) && isAlive(e) && !flies(e) && canFight(e))
    .filter((e) => distanceTo(e) + NEARER_HITTER <= distanceTo(fought))
    .sort((a, b) => distanceTo(a) - distanceTo(b))[0] ?? null;
}

let fleeing: Entity | null = null; // the mob it's running from
let coverGoal: goals.GoalBlock | null = null;
let fleeStartedAt = 0;
let lastRetreatNotice = 0;
// Where that mob was when its way was set, and when. The way ends far enough
// from there, not from the mob: once at its end it stood still while a
// skeleton came after it and shot it
let ranFrom: { at: Vec3; when: number } | null = null;
let ranSince: Vec3 | null = null; // where it started running
const RUN_ON_MS = 1_000;
// Runs on from the same mob until another is this much nearer
const NEARER = 2;

let target: Entity | null = null;
// Mobs the bot gave up on (id -> until when), so it doesn't re-engage forever
const ignored = new Map<number, number>();
// At a bank a drowned can come back into sight on each step into the
// water. Let it close the gap after a failed chase instead of stopping
// the walk for another chase each time.
const letApproach = new WeakSet<Entity>();
let startedAt = 0;
// This fight so far, for the log: how many swings, and mobs gone (killed, most likely)
let fought = { since: 0, swings: 0, gone: 0 };
const howItWent = (): string => fought.since === 0 ? "no fight yet" : `${fought.swings} swings in ${Math.round((Date.now() - fought.since) / 1000)} s, ${fought.gone} gone`;
let lostAt: number | null = null; // since when the mob it fights is out of sight or too far off
let unsubscribe: (() => void) | null = null;
let unsubscribeHits: (() => void) | null = null;

/** True while the bot is fighting off a mob (other code should wait). */
export function isCombatReflexActive(): boolean {
  return target !== null;
}

/** True while it fights or runs from a fight. */
export const combatHasBody = (): boolean => target !== null || fleeing !== null;

function isNight(): boolean {
  return mobsOut();
}

const distanceTo = (e: Entity): number => e.position.distanceTo(bot.entity.position);
const isAlive = (e: Entity): boolean => Boolean(bot.entities[e.id]) && (e.health === undefined || e.health > 0);

// Mobs that fly: chasing one builds dirt pillars after it and keeps the bot
// out in the open (a phantom kept it from its shelter all night, first game
// test). A player swings when one swoops in and goes on; so does the bot.
export const FLYING = new Set(["phantom", "vex", "ghast", "blaze", "bee"]);
// But for blazes in the Nether: in a fortress's corridors they hover within
// reach and shoot; taken for flyers it was only swatted at, its shield never
// up, while two of them burned it from 17 health to 3
const flies = (e: Entity): boolean => FLYING.has(e.name ?? "") && !(e.name === "blaze" && /nether/.test(String(bot.game?.dimension ?? "")));
const SWAT_RANGE = 3.2;
const SWAT_COOLDOWN_MS = 650;
let lastSwatAt = 0;

// This close nothing fits in between (a mob under the floor or behind a wall is further off)
const TOUCHING = 1.5;
// What hit it lately (id -> until when), seen or not
const hitBy = new Map<number, number>();
const HIT_BY_MS = 3_000;

/**
 * A mob it could fight from here: in plain sight, right against it, or one
 * in reach that just hit it. Through ground or walls it's no reason to go
 * anywhere (it dug out of its shelter to fight a phantom 5 blocks of earth
 * away), and in reach it's none either: mobs need to see it to hit it, and
 * going after one under the ground takes it down into its cave. Shut in its
 * shelter: only what is in the room with it.
 */
function canFight(e: Entity): boolean {
  return !arenaEnderman(e) && canGetAt(e) && !downOrWet(e);
}

// Following a teleport takes the bot away from its gear and the crystals.
const arenaEnderman = (e: Entity) => e.name === "enderman" && /the_end$/.test(String(bot.game?.dimension));

/** The same, wherever it stands: an archer down in a ravine still shoots. */
function canGetAt(e: Entity): boolean {
  const d = distanceTo(e);
  if (d <= TOUCHING || (d <= MELEE_RANGE && (hitBy.get(e.id) ?? 0) > Date.now())) return true;
  if (isSheltered() && d > MELEE_RANGE) return false;
  const eyes = bot.entity.position.offset(0, 1.62, 0);
  const height = e.height ?? 1.8;
  // Up close any of it will do (over a step, round a corner)
  const parts = d <= MELEE_RANGE ? [height / 2, height * 0.9, 0.2] : [height / 2];
  return parts.some((up) => canSeePoint(bot.world as unknown as SightWorld, eyes, e.position.offset(0, up, 0), d + 2));
}

// Still defend against a blaze blocking the way and allow emergency retreats.
const beingLured = (e: Entity): boolean => e.name === "blaze" && luringBlazes() &&
  bot.health > RETREAT_HEALTH && !witheredNow() && distanceTo(e) > CORNERED_RANGE;

/** The mob to fight within range, or null (never a flying one: those get swatted). */
function pickTarget(range: number): Entity | null {
  const now = Date.now();
  return getPriorityTargets(range).find((e) => {
    if (letApproach.has(e) && distanceTo(e) > MELEE_RANGE && !throwsTridents(e) && (hitBy.get(e.id) ?? 0) <= now) return false;
    return isAlive(e) && !flies(e) && !beingLured(e) && canFight(e) && !outOfItsWay(e) && (ignored.get(e.id) ?? 0) < now;
  }) ?? null;
}

/** A swing at a flying mob within reach, without chasing it or stopping the task's walk. */
function swatFlyer(): void {
  if (Date.now() - lastSwatAt < SWAT_COOLDOWN_MS || bot.isSleeping) return;
  // (what may be attacked: never a calm bee, its whole hive would come)
  const flyer = getPriorityTargets(SWAT_RANGE).find((e) => flies(e) && isAlive(e));
  if (!flyer) return;
  lastSwatAt = Date.now();
  // The swing counts whichever way it faces, and it's gone in a moment
  hitEntity(flyer);
  void lookAt(flyer.position.offset(0, (flyer.height ?? 0.5) / 2, 0)).catch(() => {});
}

let equipping: Promise<void> | null = null;

// The armour timer waits for combat to release the hands. A broken shield
// leaves the off hand empty, so a totem or another held item stays in place.
function spareShieldReady(): boolean {
  if (bot.currentWindow || eatingInFight || isEating() || bot.pathfinder?.isBuilding() || bot.pathfinder?.isMining()) return false;
  return bot.inventory.items().some((i) => i.name === "shield") && !bot.inventory.slots[bot.getEquipmentDestSlot("off-hand")];
}

/** Change one hand at a time. Both swaps use the same inventory cursor. */
function equipForCombat(recovering = false): Promise<void> {
  if (equipping) return equipping;
  const best = bestMeleeWeapon(bot.inventory.items(), true);
  const held = bot.heldItem?.name;
  const weapon = best && held !== best.name ? best.name : null;
  if (!weapon && !spareShieldReady()) return Promise.resolve();
  const pending = (weapon ? equipItem(weapon, "hand") : equipItem("shield", "off-hand"))
    .then((result) => {
      if (!result.ok) return;
      if (!weapon) {
        console.log("Combat reflex: took up the spare shield.");
        if (target && !isFallReflexActive() && !isEating()) fighting.guard();
      } else if (recovering) console.log(`Combat reflex: switched from ${held ?? "empty hand"} back to ${weapon}.`);
    })
    .catch((error) => console.error("Combat reflex: equipping combat gear failed:", error))
    .finally(() => {
      if (equipping === pending) equipping = null;
    });
  equipping = pending;
  return pending;
}

// A hovering blaze has no walkable spot at its feet. PvP only turns to
// swing in melee range, so following it can also leave the shield facing away.
let volley: { drawing: boolean } | null = null;

function endVolley(): void {
  if (!volley) return;
  if (volley.drawing) cancelBlazeDraw();
  volley = null;
  fighting.lower();
}

function fightBlaze(mob: Entity): boolean {
  if (mob.name !== "blaze" || distanceTo(mob) <= BLAZE_CLOSE || !visibleBlaze(mob)) return false;
  if (volley?.drawing) return true;
  if (!hasBlazeBow()) {
    if (!netherCover(mob.position)) return false;
    if (Date.now() >= standUntil) retreat(mob);
    else guardFrom();
    return true;
  }
  if (fighting.target()) fighting.stop();
  if (!volley) {
    console.log("Combat reflex: shooting the blaze from here between fireballs.");
    volley = { drawing: false };
  }
  if (chargingBlaze() || equipping || spareShieldReady()) {
    guardFrom();
    if (spareShieldReady()) void equipForCombat();
    return true;
  }
  const current = volley;
  current.drawing = true;
  void shoot(mob, () => volley === current)
    .catch(error => console.error("Combat reflex: bow shot failed", error))
    .finally(() => {
      if (volley !== current) return;
      current.drawing = false;
      guardFrom();
    });
  return true;
}

function engage(mob: Entity): void {
  if (target?.id === mob.id) return;
  endVolley();
  const first = target === null;
  target = mob;
  lostAt = null;
  startedAt = Date.now(); // each mob gets its own time limit
  if (first) {
    stood = null;
    fought = { since: Date.now(), swings: 0, gone: 0 };
    setReflexActive("combat", true);
    takeOverBody(); // pause the task's walking; it resumes when we're done
    console.log(`Combat reflex: fighting ${mob.name}${throwsTridents(mob) ? " with a trident" : ""} ${distanceTo(mob).toFixed(1)} blocks away.`);
  }
  if (refuge || eatingInFight || isEating() || fightBlaze(mob)) return;
  void equipForCombat().then(() => {
    if (isFallReflexActive() || target !== mob || refuge || eatingInFight || isEating() || fightBlaze(mob)) return;
    if (isShooter(mob) && distanceTo(mob) > MELEE_RANGE) fighting.guard();
    fighting.chase(mob, isArcher(mob));
  });
}

// In a fight it stood still this long with the mob out of reach: the log says what its walk was doing
const STOOD_MS = 2_000;
const IN_REACH = 3;
let stood: { at: Vec3; since: number; told: boolean } | null = null;
// A lost walk to its mob is set again at most this often
const REGOAL_MS = 1_000;
let regoalAt = 0;

/** Writes down what its walk is doing when it doesn't go after the mob it fights (each fight once). */
function noteStanding(mob: Entity): void {
  const me = bot.entity.position;
  if (!stood || distanceTo(mob) <= IN_REACH || stood.at.distanceTo(me) > 1) {
    stood = { at: me.clone(), since: Date.now(), told: stood?.told ?? false };
    return;
  }
  if (stood.told || Date.now() - stood.since < STOOD_MS) return;
  stood.told = true;
  const at = mob.position;
  console.log(`Combat reflex: standing at ${me.floored()}, ${distanceTo(mob).toFixed(1)} blocks from the ${mob.name} at ${at.floored()} (goal ${bot.pathfinder?.goal?.constructor.name ?? "none"}, moving ${pathing.isMoving()}, forward ${bot.getControlState("forward")}, fighting it ${fighting.target()?.id === mob.id}; ${howItWent()}).`);
}

function finish(reason: string): void {
  endVolley();
  if (refuge) fighting.lower();
  refuge = null;
  if (!target) return;
  target = null;
  lostAt = null;
  fighting.stop();
  setReflexActive("combat", false);
  pathing.resumeAfterReflex();
  console.log(`Combat reflex: ${reason} (${howItWent()}).`);
}

/** An archer it cannot chase can still shoot it at full health. */
function unreachableArcher(e: Entity): boolean {
  return isArcher(e) && ((ignored.get(e.id) ?? 0) > Date.now() || downOrWet(e));
}

/** Stops fighting and runs from `threat` (the task stays paused). */
function retreat(threat: Entity, clouds?: Entity[]): void {
  endVolley();
  if (refuge) fighting.lower();
  refuge = null;
  if (target) {
    target = null;
    fighting.stop();
  } else if (!fleeing) {
    fought = { since: 0, swings: 0, gone: 0 };
    setReflexActive("combat", true);
    takeOverBody();
  }
  if (!fleeing) keepOutside("running", true); // not into a cave: there are more of them in there
  const followed = ranFrom !== null && !pathing.isMoving() && Date.now() - ranFrom.when >= RUN_ON_MS && threat.position.distanceTo(ranFrom.at) >= 1;
  const stalled = clouds && ranFrom && !pathing.isMoving() && Date.now() - ranFrom.when >= RUN_ON_MS;
  if (fleeing?.id !== threat.id || followed || stalled) {
    ranFrom = { at: threat.position.clone(), when: Date.now() };
    const cover = clouds ? null : netherCover(threat.position);
    coverGoal = cover && new pf.goals.GoalBlock(cover.x, cover.y, cover.z);
    if (coverGoal) {
      pathing.setReflexGoal(coverGoal);
      console.log("Combat reflex: backing into my covered way.");
    } else if (clouds) {
      // Breath spreads along the ground. Climbing a step doesn't get us out.
      setHurry(bot, "breath", true);
      pathing.setReflexGoal(new pf.goals.GoalCompositeAll(clouds.map(e =>
        new pf.goals.GoalInvert(new pf.goals.GoalNearXZ(e.position.x, e.position.z, breathClearance(e) + 2)))));
      console.log("Combat reflex: escaping dragon breath.");
    } else pathing.setReflexGoal(new pf.goals.GoalInvert(new pf.goals.GoalFollow(threat, FLEE_DISTANCE)), true);
  }
  if (!fleeing) {
    fleeStartedAt = Date.now();
    ranSince = bot.entity.position.clone();
    console.log(`Combat reflex: health ${Math.round(bot.health)}, backing off from ${threat.name}${isFast(threat) ? " (a fast one)" : ""} (${howItWent()}).`);
    if (bot.health <= OUTNUMBERED_HEALTH && Date.now() - lastRetreatNotice > RETREAT_NOTICE_MS) {
      lastRetreatNotice = Date.now();
      report("I\'m badly hurt, backing off!");
    }
  }
  fleeing = threat;
}

function stopRetreat(reason: string): void {
  if (!fleeing) return;
  setHurry(bot, "breath", false);
  fleeing = null;
  coverGoal = null;
  keepOutside("running", false);
  pathing.setReflexGoal(null);
  setReflexActive("combat", false);
  pathing.resumeAfterReflex();
  const far = ranSince ? Math.round(ranSince.distanceTo(bot.entity.position)) : 0;
  console.log(`Combat reflex: ${reason} (${far} blocks from where it began to back off).`);
}

/** An archer within ARCHER_RANGE that can see it (so it's the one shooting), ignored ones too. */
function nearestArcher(): Entity | null {
  return getPriorityTargets(ARCHER_RANGE).find((e) => isAlive(e) && isArcher(e) && !beingLured(e) && canGetAt(e)) ?? null;
}

/**
 * The archer it goes at though it's hurt (chargeArcher), any of those that
 * can see it: asked the same way when it starts to run and while it runs.
 * Backing off from one mob and charging another by turns, twice a second, it
 * stood where it was, never swung, and was shot.
 */
function archerToCharge(): Entity | null {
  return getPriorityTargets(ARCHER_RANGE).find((e) => isAlive(e) && isArcher(e) && canGetAt(e) && chargeArcher(e)) ?? null;
}

/** True with two or more that hit in close (not archers) on it at once. */
const outnumbered = (): boolean => threatsWithin(SWARM_RANGE).filter((e) => !isArcher(e)).length >= 2;

// A step can put a pursuer just outside melee range. Keep the same health
// threshold while backing off so a nearby archer cannot draw it back in.
const swarmed = (): boolean => outnumbered() || (bot.health <= OUTNUMBERED_HEALTH && threatsWithin(ARCHER_CHARGE).length >= 2);

/** Backing off with the mobs some way behind: food that heals, eaten as it goes (food not full: it can't eat then). */
function eatOnTheRun(): boolean {
  if (bot.food >= 20 || bot.health >= SAFE_HEALTH) return false;
  const nearest = threatsWithin(EAT_CLEAR)[0];
  if (nearest) return false;
  if (aboutToEat()) return true; // (eating already: no second go, which said it ate)
  eatingInFight = true;
  void eatToHeal()
    .then((ate) => ate && console.log(`Combat reflex: ate while backing off (health ${Math.round(bot.health)}/20).`))
    .finally(() => (eatingInFight = false));
  return true;
}

/** The hostile mobs within `range` (ignored ones too: they still hurt), nearest first. */
function threatsWithin(range: number): Entity[] {
  // Running from a flyer is no use: it follows; going on (inside) is
  // Shut in, there's nowhere better to be: no running out into the night
  return getPriorityTargets(range)
    .filter((e) => !arenaEnderman(e) && isAlive(e) && !flies(e) && canGetAt(e))
    .sort((a, b) => distanceTo(a) - distanceTo(b));
}

// Eating a golden apple mid-fight (see tick)
let eatingInFight = false;

/** True while it has the Wither effect (a wither skeleton's hit). */
function witheredNow(): boolean {
  const id = (bot.registry.effectsByName as Record<string, { id: number } | undefined> | undefined)?.["Wither"]?.id;
  return id !== undefined && (bot.entity?.effects as unknown as Record<number, unknown> | undefined)?.[id] !== undefined;
}

// A shield can't block breath. Leave the cloud even when a fast mob
// would normally make us stand and fight. Stay off the approach and pillars.
function escapeBreath(): boolean {
  const running = fleeing?.name === "area_effect_cloud";
  const p = bot.entity.position;
  if (!areReflexesMuted() && /the_end$/.test(String(bot.game?.dimension)) && Math.hypot(p.x, p.z) <= 60) {
    const clouds = Object.values(bot.entities).filter((e) => e.name === "area_effect_cloud" &&
      Math.abs(e.position.y - p.y) <= 3 && distanceTo(e) < 20);
    const close = clouds.find((e) => p.xzDistanceTo(e.position) < breathClearance(e) + (running ? 1 : 0));
    if (close && (running || ["bedrock", "end_stone"].includes(bot.blockAt(p.offset(0, -1, 0))?.name ?? ""))) {
      retreat(close, clouds);
      return true;
    }
  }
  if (running) stopRetreat("clear of dragon breath");
  return false;
}

// PvP follows a teleporting target out of the water. Hold the source
// ourselves until the attackers have stayed away for a few seconds.
type Refuge = { at: Vec3; since: number; lastThreat: number; busy: boolean; poured: boolean; shieldOnly: boolean };
let refuge: Refuge | null = null;
let retryWaterAt = 0;

function waterSource(p: Vec3): boolean {
  const block = bot.blockAt(p);
  return block?.name === "water" && Number(block.getProperties()["level"]) === 0;
}

async function useWater(r: Refuge, collect: boolean): Promise<void> {
  r.busy = true;
  if (collect) r.since = Date.now();
  const current = () => refuge === r && bot.health > 0 && !areReflexesMuted() &&
    bot.entity.position.floored().equals(r.at) && /the_end$/.test(String(bot.game.dimension));
  try {
    if (equipping) await equipping;
    if (!current()) return;
    fighting.lower();
    const item = collect ? "bucket" : "water_bucket";
    if (!(await equipItem(item)).ok || !current() || bot.heldItem?.name !== item) return;
    if (collect ? !waterSource(r.at) : bot.blockAt(r.at)?.name !== "air") return;
    if (!(await useHeldItemToward(r.at.offset(0.5, collect ? 0.8 : 0, 0.5), current)).ok) return;
    for (let i = 0; i < 10 && current(); i++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      if (!current()) return;
      if (collect) {
        if (!waterSource(r.at) && bot.inventory.items().some(i => i.name === "water_bucket")) {
          console.log("Combat reflex: recovered the water bucket.");
          return;
        }
      } else if (waterSource(r.at)) {
        r.poured = true;
        console.log(`Combat reflex: holding water at ${r.at} against Endermen.`);
        await equipForCombat();
        return;
      }
    }
  } catch (error) {
    console.log("Combat reflex: water bucket failed", error);
  } finally {
    r.busy = false;
    if (refuge === r && (collect || !r.poured)) {
      retryWaterAt = Date.now() + LOST_MS;
      finish(collect ? "leaving the water" : "no water at my feet");
    }
  }
}

function holdWater(): boolean {
  if (!/the_end$/.test(String(bot.game?.dimension)) || areReflexesMuted() || fleeing) return false;
  const now = Date.now();
  const p = bot.entity.position.floored();
  const attacker = (range: number) => bot.nearestEntity(e => e.name === "enderman" && isAlive(e) &&
    (isAngry(e) || (hitBy.get(e.id) ?? 0) > now) && distanceTo(e) <= range);
  if (!refuge) {
    if (now < retryWaterAt || !bot.entity.onGround) return false;
    const foe = attacker(NIGHT_RANGE);
    if (!foe || !canGetAt(foe)) return false;
    // Stay off the bridge, the shelter stair and the tops of pillars.
    if (Math.hypot(p.x, p.z) > 60 || bot.blockAt(p.offset(0, -1, 0))?.name !== "end_stone") return false;
    // Water slows the escape from a breath cloud beside the fountain.
    const pour = Math.hypot(p.x, p.z) > 16 && bot.inventory.items().some(i => i.name === "water_bucket") &&
      bot.blockAt(p)?.name === "air" && bot.blockAt(p.offset(0, 2, 0))?.name === "air" &&
      [p.offset(1, 0, 0), p.offset(-1, 0, 0), p.offset(0, 0, 1), p.offset(0, 0, -1)]
        .every((q) => bot.blockAt(q.offset(0, -1, 0))?.name === "end_stone");
    if (!pour && (distanceTo(foe) > MELEE_RANGE || !fighting.hasShield())) return false;
    if (!target) {
      fought = { since: now, swings: 0, gone: 0 };
      setReflexActive("combat", true);
      takeOverBody();
    }
    target = foe;
    fighting.stop();
    pathing.setReflexGoal(null);
    refuge = { at: p, since: now, lastThreat: now, busy: false, poured: false, shieldOnly: !pour };
    if (pour) void useWater(refuge, false);
    else {
      void lookAt(foe.position.offset(0, 0.5, 0));
      fighting.guard();
    }
    return true;
  }
  const r = refuge;
  if (r.shieldOnly) {
    if (now - r.since < 1000 && fighting.hasShield() && attacker(MELEE_RANGE)) return true;
    retryWaterAt = now + LOST_MS;
    finish("leaving the Enderman behind");
    return false;
  }
  if (r.busy && now - r.since < MAX_FIGHT_MS) return true;
  if (r.busy || !p.equals(r.at) || !waterSource(p)) {
    finish("left the Enderman refuge");
    return false;
  }
  const foe = attacker(GIVE_UP_RANGE);
  if (now - r.since >= MAX_FIGHT_MS) void useWater(r, true);
  else if (foe) {
    r.lastThreat = now;
    void lookAt(foe.position.offset(0, 0.5, 0));
    fighting.guard();
  } else if (now - r.lastThreat >= LOST_MS) void useWater(r, true);
  return true;
}

function tick(): void {
  if (!bot.entity || !(bot.health > 0)) return;
  if (bot.vehicle) return; // no melee from a boat (and rowing owns movement)
  // The creeper reflex has the body, unless something is right on it and
  // the creeper isn't close (game test: a creeper 10 blocks off kept the
  // creeper reflex on, the fight stepped aside every half second, and a
  // zombie biting it from under a block away killed it)
  const creeper = bot.nearestEntity((e) => e.name === "creeper" && isAlive(e));
  const creeperClose = creeper !== null && distanceTo(creeper) <= CREEPER_TOO_CLOSE;
  const onMeNow = isCreeperReflexActive() && !creeperClose ? rightOnMe() : null;
  if ((isCreeperReflexActive() && !onMeNow) || isDrowningReflexActive() || isLavaReflexActive() || isFallReflexActive()) {
    finish("stepping aside for another reflex");
    stopRetreat("stepping aside for another reflex");
    return;
  }

  if (escapeBreath()) return;
  // Badly hurt in a fight: a golden apple now, from here, before fighting
  // on or backing off (eating otherwise waits for its hands, which the
  // fight keeps: it died with six in its bag)
  // (nor while it eats any other way: a swing, a sword taken out or the
  // shield raised stops the eating, and cornered at 5 hearts it never ate)
  if (eatingInFight || isEating()) return;
  if (holdWater()) return;
  // Stopping PvP lowers the shield. Keep fighting until the meal slot is free.
  if ((target || fleeing) && !aboutToEat() && goldenAppleDue()) {
    endVolley();
    eatingInFight = true;
    if (fighting.target()) fighting.stop();
    void eatGoldenApple().finally(() => (eatingInFight = false));
    return;
  }
  // Withered by a wither skeleton (it can't heal while that lasts): it backs
  // off, never fights it out; its trip there turns back home
  if (target && !fleeing && witheredNow() && (target.name === "wither_skeleton" || netherCover(target.position))) {
    report("A wither skeleton withered me: backing off.");
    retreat(target);
    return;
  }

  if (target?.name === "blaze" && !fleeing && bot.health < BACK_TO_HEAL && Date.now() >= standUntil &&
      isAlive(target) && distanceTo(target) > 2 && netherCover(target.position)) {
    retreat(target);
    return;
  }

  // Running from a fight it was losing
  if (fleeing) {
    // A nearby blaze or a change of attacker must not cancel a working
    // retreat. If blocked, fall back to the usual close defence.
    if (coverGoal) {
      if (pathing.currentGoal() === coverGoal && Date.now() - fleeStartedAt < MAX_FLEE_MS &&
          (pathing.isMoving() || Date.now() - fleeStartedAt < RUN_ON_MS)) return;
      coverGoal = null;
    }
    const threats = threatsWithin(FLEE_DISTANCE);
    const nearest = threats[0];
    // (once off, it goes on a moment though it can't be seen: an archer behind
    // a trunk for a step was "got away" from, then run from again, three times
    // a second, and it stood there being shot without ever moving)
    const unseen = Date.now() - fleeStartedAt < MIN_FLEE_MS && isAlive(fleeing) ? fleeing : undefined;
    const threat = threats.find((e) => e.id === fleeing!.id && distanceTo(e) < distanceTo(nearest!) + NEARER) ?? nearest ?? unseen;
    if (!threat) return stopRetreat("got away");
    // A retreat from an unreachable shooter can start while healthy. The
    // next tick must not cancel that walk just because it has enough hearts.
    if (bot.health >= SAFE_HEALTH && !witheredNow() && !unreachableArcher(threat)) return stopRetreat("ready to fight again if needed");
    // Several on it: on along its way, never standing to fight one of them
    const many = swarmed();
    // An archer close by: at it, not away from it (not with several on it:
    // charging it ended the backing off, which several on it began again the
    // next moment, by turns three times a second till it was dead)
    const archer = many ? null : archerToCharge();
    if (archer) {
      stopRetreat(`charging the ${archer.name}`);
      engage(archer);
      return;
    }
    if (Date.now() - fleeStartedAt > MAX_FLEE_MS) return stopRetreat("can't get away, standing my ground");
    // Cornered by whatever is right on it, not only the one it runs from
    const onMe = many ? null : rightOnMe() ?? (distanceTo(threat) <= CORNERED_RANGE ? threat : null);
    if (onMe) {
      stopRetreat(`cornered by ${onMe.name}`);
      standUntil = Date.now() + STAND_MS;
      engage(onMe);
      return;
    }
    // A fast mob close by: no running from it
    const fast = many ? undefined : threatsWithin(FAST_CHARGE).find((e) => isFast(e) && chargeArcher(e));
    if (fast) {
      stopRetreat(`fighting the ${fast.name} (it's faster than me)`);
      // It caught up. Turning away again as soon as a second mob arrives
      // leaves the shield facing away from the one it cannot outrun.
      standUntil = Date.now() + STAND_MS;
      engage(fast);
      return;
    }
    retreat(threat); // the nearest one may have changed
    eatOnTheRun();
    return;
  }
  // Several at it and down to half: backing off, whatever is right on it
  if (bot.health <= OUTNUMBERED_HEALTH && outnumbered() && Date.now() >= standUntil) {
    const threat = threatsWithin(SWARM_RANGE)[0]!;
    console.log(`Combat reflex: ${threatsWithin(SWARM_RANGE).length} at me at once (health ${Math.round(bot.health)}): backing off along my way.`);
    retreat(threat);
    return;
  }
  if (bot.health <= RETREAT_HEALTH && Date.now() >= standUntil) {
    const threat = threatsWithin(HIT_BACK_RANGE)[0] ?? nearestArcher();
    // Badly hurt with nothing on it: no going after what's further off. It
    // stood 80 seconds at 2 health after a skeleton it couldn't get at, its
    // shield up, its hunt held up, till a zombie came; its task now goes on
    // (home, to heal)
    if (!threat && target) {
      // (not a fast one: an enderman that teleported off comes straight back,
      // and ignored, it wasn't fought while it hit from behind all the way)
      if (!isFast(target)) ignored.set(target.id, Date.now() + IGNORE_MS);
      finish(`too hurt to go after the ${target.name} (health ${Math.round(bot.health)})`);
      return;
    }
    const many = swarmed();
    if (threat && (many || distanceTo(threat) > CORNERED_RANGE)) {
      // Hurt, but an archer close by is charged: its arrows hit a back too
      // (and the fight below goes on); anything else, it backs off from
      // (the one it would turn on the moment it ran, not only the nearest mob)
      const charged = many ? null : chargeArcher(threat) ? threat : archerToCharge();
      if (!charged) {
        retreat(threat);
        return;
      }
      if (target?.id !== charged.id) engage(charged);
    }
  }

  if (target && flies(target)) {
    finish(`not chasing the ${target.name}`);
    return;
  }
  if (target) {
    // Gone behind a wall or ground (or it's shut in and the mob is outside): let it be
    const mine = forOwner(target);
    const over = !isAlive(target) ? "gone" : outOfItsWay(target) && !mine ? "left alone, further off" : distanceTo(target) > (mine ? DEFEND_RANGE : GIVE_UP_RANGE) ? "far off" : downOrWet(target) ? "down there, in the water or in a cave" : !canFight(target) ? "out of sight" : null;
    if (Date.now() - startedAt > MAX_FIGHT_MS) {
      ignored.set(target.id, Date.now() + IGNORE_MS);
      finish(`gave up on ${target.name} (couldn't finish it)`);
      return;
    }
    if (!over) {
      lostAt = null;
      // Another one hitting it from nearer: that one first (it stood after a
      // skeleton up a slope, its shield the wrong way, while a zombie at its
      // back hit it every second from 17 health to 4)
      const hitter = hittingFromNearer(target);
      if (hitter) {
        console.log(`Combat reflex: the ${hitter.name} ${distanceTo(hitter).toFixed(1)} blocks off is hitting me, not the ${target.name} ${distanceTo(target).toFixed(1)} off: at it first.`);
        engage(hitter);
        return;
      }
      if (fightBlaze(target)) return;
      endVolley();
      noteStanding(target);
      // Pathfinder equips blocks and tools during a chase. PvP swings whatever it left in hand.
      if ((distanceTo(target) <= MELEE_RANGE || spareShieldReady()) && !bot.pathfinder?.isBuilding() && !bot.pathfinder?.isMining()) {
        void equipForCombat(true);
      }
      // Re-assert every tick: if something else cleared pvp's target, attack
      // again instead of standing "in combat" doing nothing
      if (isShooter(target) && distanceTo(target) > MELEE_RANGE) fighting.guard();
      if (fighting.target()?.id !== target.id) fighting.chase(target, isArcher(target));
      else if (fighting.unstick()) console.log(`Combat reflex: the attack timer was stuck; hitting the ${target.name} again (${howItWent()}).`);
      // Another reflex cleared the walk after it: the fight still "had" its
      // mob, so it stood 30 seconds being shot without a step or a swing
      else if (!braced && distanceTo(target) > IN_REACH && !pathing.hasGoal() && Date.now() - regoalAt > REGOAL_MS) {
        regoalAt = Date.now();
        console.log(`Combat reflex: my walk to the ${target.name} was gone; after it again.`);
        fighting.chase(target, isArcher(target));
      }
      return;
    }
    endVolley();
    if (over === "gone" && counted !== target.id) {
      counted = target.id;
      fought.gone++;
    }
    // Next mob, if another one is close
    const next = pickTarget(isNight() ? NIGHT_RANGE : HIT_BACK_RANGE);
    if (next) {
      engage(next);
      return;
    }
    if (!areReflexesMuted() && defendOwner()) return;
    // It may be back in a moment: ready where it stands, not after it
    if (over !== "gone" && !isSheltered() && !isPatrol(target)) {
      lostAt ??= Date.now();
      if (Date.now() - lostAt < LOST_MS) {
        if (fighting.target()) fighting.stop();
        return;
      }
    }
    if (target.name === "drowned" && !mine && !throwsTridents(target) && isAlive(target) && downOrWet(target)) letApproach.add(target);
    finish(`all clear (the ${target.name} is ${over})`);
    return;
  }

  if (areReflexesMuted()) return; // the owner said stop: leave nearby mobs alone
  const mob = pickTarget(isNight() ? NIGHT_RANGE : MELEE_RANGE);
  if (mob) engage(mob);
  else defendOwner();
}

/**
 * Every game tick: one swooping past is in reach for a few of them, so a look
 * as often as the rest of this (CHECK_MS) mostly misses it.
 */
function watchFlyers(): void {
  if (!bot.entity || !(bot.health > 0) || bot.vehicle || target || fleeing || areReflexesMuted()) return;
  if (isCreeperReflexActive() || isDrowningReflexActive() || isLavaReflexActive() || isFallReflexActive()) return;
  swatFlyer();
}

// Stop only the follow goal. PvP can still block and strike a mob that
// comes to the edge, without resetting its swing timer on every tick.
let braced: { mob: Entity; since: number; from: Vec3 } | null = null;
let stepping: ReturnType<typeof combatFooting> = null;

function releaseFooting(): void {
  if (stepping && stepping !== "hold") setControl(stepping, false);
  stepping = null;
  if (braced) setControl("sneak", false);
  braced = null;
}

function watchFooting(): void {
  const mob = fighting.target();
  if (!mob || !bot.entity?.onGround || bot.health <= 0 || bot.vehicle || fleeing || refuge || volley ||
      isCreeperReflexActive() || isDrowningReflexActive() || isLavaReflexActive() || isFallReflexActive()) {
    return releaseFooting();
  }
  if (braced && braced.mob !== mob) releaseFooting();
  const move = combatFooting(mob.position);
  if (!move) {
    const resume = braced?.mob === mob && !pathing.hasGoal() && distanceTo(mob) > IN_REACH;
    releaseFooting();
    if (resume && !isEating() && !eatingInFight) fighting.chase(mob, isArcher(mob));
    return;
  }
  if (!braced) {
    braced = { mob, since: Date.now(), from: bot.entity.position.clone() };
    console.log(`Combat: stopping at an edge facing the ${mob.name}.`);
  }
  if (pathing.hasGoal()) pathing.setReflexGoal(null);
  for (const key of ["jump", "sprint", "forward", "back", "left", "right"] as const) setControl(key, false);
  faceNow(mob.position.offset(0, mob.height * 0.8, 0));
  setControl("sneak", true);
  // Leave PvP's brief opening to swing with the shield down.
  if (distanceTo(mob) > MELEE_RANGE && !isEating()) fighting.guard();
  stepping = move;
  if (move !== "hold" && Date.now() - braced.since < 1500 && bot.entity.position.xzDistanceTo(braced.from) < 0.85) {
    setControl(move, true);
  }
}

/** Starts the reflex for the current bot instance. */
export function registerCombatReflex(): void {
  volley = null;
  refuge = null;
  retryWaterAt = 0;
  target = null; // fresh state for this connection
  equipping = null;
  eatingInFight = false;
  ignored.clear();
  setReflexActive("combat", false);
  // Its moves run as the combat reflex: they never wait for the task it paused
  const timer = setInterval(() => asReflex("combat", tick), CHECK_MS);
  onConnectionEnd(bot, () => clearInterval(timer));
  // A fresh cloud can hit before the next combat check.
  listen(bot, "entitySpawn", (e: Entity) => {
    if (e.name === "area_effect_cloud" && bot.entity && bot.health > 0 && !bot.vehicle &&
        !isCreeperReflexActive() && !isDrowningReflexActive() && !isLavaReflexActive() && !isFallReflexActive()) {
      asReflex("combat", escapeBreath);
    }
  });
  bot.on("physicsTick", () => asReflex("combat", watchFlyers));
  fleeing = null;
  coverGoal = null;
  keepOutside("running", false);
  hitBy.clear();
  standUntil = 0;
  watchOwnerAttackers();
  watchBlocking();
  braced = null;
  stepping = null;
  listen(bot, "physicsTick", () => asReflex("combat", watchFooting));
  listen(bot, "stoppedAttacking", releaseFooting);
  // (mineflayer-pvp's event, not in mineflayer's event types)
  bot.on("attackedTarget" as never, (() => void fought.swings++) as never);
  bot.on("death", () =>
    asReflex("combat", () => {
      finish("died");
      stopRetreat("died");
    })
  );
  registerReflexStopper("combat", () => {
    finish("stopped by the owner");
    stopRetreat("stopped by the owner");
  });

  // Hit back when hurt, even by a mob that isn't in melee range yet (skeletons)
  unsubscribeHits?.();
  unsubscribeHits = on("bot:hurtBy", ({ id }) => void hitBy.set(id, Date.now() + HIT_BY_MS));
  unsubscribe?.();
  unsubscribe = on("bot:damaged", () =>
    asReflex("combat", () => {
      if (!bot.entity || !(bot.health > 0) || bot.vehicle || isCreeperReflexActive() || isDrowningReflexActive() || isLavaReflexActive() || isFallReflexActive()) return;
      if (escapeBreath() || target || fleeing) return;
      const near = bot.health > RETREAT_HEALTH ? pickTarget(HIT_BACK_RANGE) : null;
      if (near) return engage(near);
      // Shot from further off: at the archer if it can, out of its way if it's
      // hurt or gave up on reaching it (it stood and took arrows till it died)
      const archer = nearestArcher();
      // (from a patrol it keeps away: see patrolReflex)
      if (!archer || isPatrol(archer)) return;
      // Healthy, or hurt but it's close: at it; hurt and it's far, or out of reach: away
      if (!unreachableArcher(archer) && (bot.health > RETREAT_HEALTH || chargeArcher(archer))) engage(archer);
      else retreat(archer);
    })
  );
}
