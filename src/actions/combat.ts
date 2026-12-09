// Path: src/actions/combat.ts

import { bot } from "../core/body";
import { on } from "../core/events";
import { chatter } from "../core/narrator";
import { equipItem, lookAt } from "../core/primitives";
import { stopUsingItem, useHeldItem } from "../core/primitives";
import type { Item } from "prismarine-item";
import { catalog } from "../core/catalog";
import { Entity } from "prismarine-entity";
import { getAttackDamage, __actionsDelay } from "../utils/utility";
import { goals } from "mineflayer-pathfinder";
import { setHurry, walkingRules } from "../core/movements";
import vec3 from "vec3";
import { fighting, pathing } from "../core/plugins";
import { mobsOut } from "../core/daylight";
import { mobCanReachMe } from "./airReach";

// Mob types with threat levels
export enum ThreatLevel {
  HIGH = 3,    // Creepers, etc.
  MEDIUM = 2,  // Skeletons, etc.
  LOW = 1,     // Zombies, spiders, etc.
  NEUTRAL = 0  // Only hostile when provoked
}

// Define standardized hostile mob information
export const hostileMobsInfo = {
  creeper: { threatLevel: ThreatLevel.HIGH, preferredDistance: 5, preferredWeapon: "bow" },
  skeleton: { threatLevel: ThreatLevel.MEDIUM, preferredDistance: 4, preferredWeapon: "shield" },
  zombie: { threatLevel: ThreatLevel.LOW, preferredDistance: 2, preferredWeapon: "sword" },
  spider: { threatLevel: ThreatLevel.LOW, preferredDistance: 2, preferredWeapon: "sword" },
  witch: { threatLevel: ThreatLevel.MEDIUM, preferredDistance: 4, preferredWeapon: "bow" },
  enderman: { threatLevel: ThreatLevel.NEUTRAL, preferredDistance: 3, preferredWeapon: "sword" },
  pillager: { threatLevel: ThreatLevel.MEDIUM, preferredDistance: 5, preferredWeapon: "shield" },
  phantom: { threatLevel: ThreatLevel.MEDIUM, preferredDistance: 5, preferredWeapon: "bow" },
  drowned: { threatLevel: ThreatLevel.LOW, preferredDistance: 3, preferredWeapon: "sword" },
  husk: { threatLevel: ThreatLevel.LOW, preferredDistance: 2, preferredWeapon: "sword" },
  stray: { threatLevel: ThreatLevel.MEDIUM, preferredDistance: 4, preferredWeapon: "shield" }
};

/**
 * Mobs the game calls hostile that leave a player alone unless provoked (an
 * enderman looked at, a zombified piglin hit, a piglin without gold seen),
 * or that a fight goes badly with (the warden). Attacking one starts a war
 * the bot can't win: a guard never picks them (architect review: the guard
 * would start a pigman war in the Nether).
 */
export const NEUTRAL_MOBS = new Set(["enderman", "zombified_piglin", "piglin", "piglin_brute", "warden", "wolf", "bee", "polar_bear", "llama", "trader_llama", "panda", "dolphin", "goat", "iron_golem"]);

/**
 * Spiders and cave spiders leave players alone by day, in the light; in the
 * dark (a cave, its mine) they attack any time. Pure.
 */
export const isNeutralNow = (name: string, night: boolean, dark = false): boolean =>
  NEUTRAL_MOBS.has(name) || (!night && !dark && (name === "spider" || name === "cave_spider"));

/** True when the bot stands where the sky's light hardly reaches (a cave, its mine). */
function inTheDark(): boolean {
  const here = bot.entity && typeof bot.blockAt === "function" ? bot.blockAt(bot.entity.position.floored().offset(0, 1, 0)) : null;
  const sky = (here as unknown as { skyLight?: number } | null)?.skyLight;
  return sky !== undefined && sky < 8;
}

// Check if an Entity is Hostile - standardized function
/** A hostile mob: the game's own list (core/catalog), plus the ones the threat table knows. */
export function isHostile(entity: Entity): boolean {
  if (!entity || !entity.name) return false;
  const name = entity.name.toLowerCase();
  return catalog().isHostile(name) || name in hostileMobsInfo;
}

// Get mob threat info
export function getMobThreatInfo(entity: Entity) {
  if (!entity || !entity.name) return null;
  const mobName = entity.name.toLowerCase();
  return hostileMobsInfo[mobName as keyof typeof hostileMobsInfo] || null;
}

// A patrol's captain wears a banner on its head; killing it brings Bad Omen,
// and with that a raid on the next village
const ILLAGER = /^(pillager|vindicator|evoker|illusioner)$/;
const HEAD = 5;
/** True for the captain of a patrol. */
export const isCaptain = (e: Entity): boolean =>
  ILLAGER.test(e.name ?? "") && ((e.equipment as Array<{ name?: string } | null | undefined> | undefined)?.[HEAD]?.name ?? "").endsWith("_banner");

/** True for what lives in ocean monuments: never fought, only left (see monumentReflex). */
export const isGuardian = (e: { name?: string }): boolean => e.name === "guardian" || e.name === "elder_guardian";

/** True for one of a pillager patrol, its captain too: left alone, and only hit back (see patrolReflex). */
export const isPatrol = (e: Entity): boolean => RAIDERS.test(e.name ?? "") || isCaptain(e);
// A patrol's and a raid's mobs: a raid on its home (its houses' beds make it
// a village to the game) brings vindicators and ravagers, and a ravager took
// 5 hearts in three hits; they're all kept off like a patrol
const RAIDERS = /^(pillager|vindicator|evoker|ravager|illusioner)$/;
// How near villagers no patrol is fought (a village is round them)
const BY_A_VILLAGE = 64;
/**
 * True with villagers within BY_A_VILLAGE of it: no patrol is fought there.
 * A patrol's captain killed by a village brought a raid that killed every
 * villager in it (they don't come back).
 */
export const villagersNear = (): boolean => {
  const me = bot.entity?.position;
  return !!me && Object.values(bot.entities).some((e) => e.name === "villager" && e.position.distanceTo(me) <= BY_A_VILLAGE);
};

/** True for a raid's heavy mobs: with one about, a patrol is never fought (see patrolReflex). */
export const isRaidHeavy = (e: { name?: string }): boolean => /^(ravager|evoker|vindicator)$/.test(e.name ?? "");

// Till when a patrol that kept it from its way is fought like any hostile mob
let fightPatrolsUntil = 0;

/** Fights pillager patrols for `ms` from now (0: leaves them alone again): one stood in its way and wouldn't go. */
export function fightPatrols(ms: number): void {
  fightPatrolsUntil = ms > 0 ? Date.now() + ms : 0;
}

/** True while it's clearing a patrol out of its way. */
export const fightingPatrols = (): boolean => Date.now() < fightPatrolsUntil;

// Neutral mobs (and patrols) that hurt the bot lately (id -> until when): those it fights back
const provoked = new Map<number, number>();
const PROVOKED_MS = 15_000;
let watchingHurts = false;

// What hurts it up close is no further off than this
const HURT_FROM = 4.5;

// Where an enderman's data says it's after someone (its mouth is open then):
// a calm one's may never have been sent
const ENDERMAN_ANGRY = 17;
export const isAngry = (e: Entity): boolean => (e.metadata as unknown[] | undefined)?.[ENDERMAN_ANGRY] === true;

/** Remembers the neutral mobs right by the bot when it gets hurt: they're the ones attacking. */
function watchHurts(): void {
  if (watchingHurts) return;
  watchingHurts = true;
  // The one the server says did it, for sure
  on("bot:hurtBy", ({ id }) => {
    const by = bot.entities?.[id];
    if (by?.name && (isNeutralNow(by.name, false) || isPatrol(by))) provoked.set(id, Date.now() + PROVOKED_MS);
  });
  on("bot:damaged", () => {
    if (!bot.entity) return;
    const now = Date.now();
    const close = Object.values(bot.entities).filter((e) => e !== bot.entity && e.name && e.position.distanceTo(bot.entity.position) < HURT_FROM);
    for (const e of close) {
      // Any mob that leaves it alone now, spiders by day too (game test: a
      // spider in a cave bit it from 18 health to 0 and the reflex never
      // fought back: by day a spider only counted if it was on this list)
      if (!isNeutralNow(e.name!, false)) continue;
      // A calm enderman just stands there while something else (a zombie, a
      // fall) does the hurting; hitting it would start a fight it mostly loses
      if (e.name === "enderman" && !isAngry(e)) continue;
      provoked.set(e.id, now + PROVOKED_MS);
    }
  });
}

/**
 * A neutral mob is a target only when it attacked the bot (a piglin or a
 * zombified piglin it walks past, an enderman: never first; architect
 * review, the reflex started wars in the Nether). Pure over its inputs.
 */
export function mayAttackFirst(name: string, night: boolean, provokedNow: boolean, dark = false): boolean {
  // (however hurt it is: an enderman that's after it is faster, so leaving it
  // alone only means being hit without hitting back)
  return provokedNow || !isNeutralNow(name, night, dark);
}

// Get entities sorted by priority (threat level and distance)
// (`patrols`: those it leaves alone too)
export function getPriorityTargets(range = 16, { patrols = false } = {}): Entity[] {
  watchHurts();
  const night = mobsOut();
  const dark = inTheDark();
  const now = Date.now();
  const hostileEntities = Object.values(bot.entities).filter(
    (entity) =>
      // creepers are handled by the creeper reflex: rushing them in melee with
      // pvp is exactly how the bot got blown up
      entity.name !== "creeper" &&
      // Never an iron golem, even one that hit it (it hits whoever hurt it or a
      // villager, the owner too, and kills the bot in two hits): it gets away
      entity.name !== "iron_golem" &&
      !isGuardian(entity) &&
      entity.position.distanceTo(bot.entity.position) <= range &&
      isHostile(entity) &&
      // Behind the rock (its tunnel's wall, a plugged cave) it can't get at
      // it: not a target (owner: in its mine, never mind zombies behind the walls)
      mobCanReachMe(entity) &&
      mayAttackFirst(entity.name ?? "", night, (provoked.get(entity.id) ?? 0) > now, dark) &&
      // A patrol is only hit back
      (patrols || fightingPatrols() || !isPatrol(entity) || (provoked.get(entity.id) ?? 0) > now) &&
      // Never its captain by a village: killing it gives Bad Omen there,
      // which starts a raid on the villagers at once
      !(isCaptain(entity) && villagersNear())
  );

  // Sort by threat level (high to low) and then by distance (close to far)
  return hostileEntities.sort((a, b) => {
    const threatA = getMobThreatInfo(a)?.threatLevel || 0;
    const threatB = getMobThreatInfo(b)?.threatLevel || 0;
    
    // First sort by threat level
    if (threatB !== threatA) {
      return threatB - threatA;
    }
    
    // If same threat level, sort by distance
    return a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position);
  });
}

// Attack a Specific Entity
export async function attackEntity(targetEntity: Entity, announce = true): Promise<boolean> {
  try {
    // Choose appropriate weapon based on enemy type
    await chooseWeaponForTarget(targetEntity);
    
    // Choose appropriate tactics
    await useTacticsForTarget(targetEntity);
    
    // A fight is a hurry: it sprints after the target (ordinary errands walk)
    setHurry(bot, "fight", true);
    // (mineflayer-pvp's event, not in mineflayer's event types)
    (bot as unknown as { once: (event: string, fn: () => void) => void }).once("stoppedAttacking", () => setHurry(bot, "fight", false));
    // (and never for long, should the event not come)
    setTimeout(() => setHurry(bot, "fight", false), 60_000);
    // Attack
    await fighting.attack(targetEntity);
    if (announce) chatter(`Attacking ${targetEntity.name}!`, "combat");
    return true;
  } catch (error) {
    console.error("Error while attacking entity:", error);
    return false;
  }
}

// Choose the best weapon for a specific target
export async function chooseWeaponForTarget(target: Entity): Promise<boolean> {
  try {
    const threatInfo = getMobThreatInfo(target);
    if (!threatInfo) return await equipBestMeleeWeapon(); // Default if no specific info
    
    const preferredWeapon = threatInfo.preferredWeapon;
    
    // Try to equip preferred weapon type first
    if (preferredWeapon === "bow") {
      // Try to equip bow
      const bows = bot.inventory.items().filter(item => item.name === "bow"); // includes("bow") matched bowls
      
      if (bows.length > 0) {
        await equipItem(bows[0].name, "hand");
        // Check if we have arrows
        const arrows = bot.inventory.items().filter(item => catalog().isArrow(item.name));
        
        if (arrows.length > 0) {
          chatter(`Equipped ${bows[0].displayName} for ranged combat.`, "weapon");
          return true;
        }
      }
      
      // If no bow or arrows, try crossbow
      const crossbows = bot.inventory.items().filter(item => item.name === "crossbow");
      
      if (crossbows.length > 0 && bot.inventory.items().some(item => catalog().isArrow(item.name))) {
        await equipItem(crossbows[0].name, "hand");
        chatter(`Equipped ${crossbows[0].displayName} for ranged combat.`, "weapon");
        return true;
      }
    } 
    else if (preferredWeapon === "shield") {
      // Try to equip shield in offhand and best melee weapon in main hand
      const shields = bot.inventory.items().filter(item => item.name === "shield");
      if (shields.length > 0) {
        await equipItem(shields[0].name, "off-hand");
        chatter(`Equipped shield for defense.`, "weapon");
      }
      // Also equip best melee weapon
      return await equipBestMeleeWeapon();
    }
    
    // Default: equip best melee weapon
    return await equipBestMeleeWeapon();
  } catch (error) {
    console.error("Error while choosing weapon for target:", error);
    return false;
  }
}

/**
 * The hardest-hitting sword or axe among `items`; with `orTools`, a pickaxe or
 * shovel when there's no weapon. Null when there's nothing (fists).
 */
export function bestMeleeWeapon(items: Item[], orTools = false): Item | null {
  const c = catalog();
  let weapons = items.filter((i) => c.isMeleeWeapon(i.name));
  if (weapons.length === 0 && orTools) weapons = items.filter((i) => ["pickaxe", "shovel"].includes(c.toolKind(i.name) ?? ""));
  return weapons.sort((a, b) => getAttackDamage(b) - getAttackDamage(a))[0] ?? null;
}

// Equip best melee weapon
export async function equipBestMeleeWeapon(): Promise<boolean> {
  try {
    const best = bestMeleeWeapon(bot.inventory.items(), true);
    if (!best) {
      chatter("No weapon available to equip.", "weapon");
      return false;
    }
    const weapons = [best];
    const bestWeapon = weapons[0];
    await equipItem(bestWeapon.name, "hand");
    chatter(`Equipped ${bestWeapon.displayName} for combat.`, "weapon");
    return true;
  } catch (error) {
    console.error("Error while equipping best weapon:", error);
    return false;
  }
}

// Use appropriate tactics for different mob types
export async function useTacticsForTarget(target: Entity): Promise<void> {
  if (!target || !target.name) return;
  
  const threatInfo = getMobThreatInfo(target);
  if (!threatInfo) return;
  
  const targetName = target.name.toLowerCase();
  const preferredDistance = threatInfo.preferredDistance;
  
  // Stop any existing movement
  pathing.setGoal(null);
  
  try {
    // Use appropriate movement pattern based on mob type
    if (targetName === "creeper") {
      // For creepers: maintain distance, never get too close
      await maintainDistance(target, Math.max(preferredDistance, 4));
      chatter("Keeping distance from creeper!", "creeper");
    } 
    else if (targetName === "skeleton" || targetName === "stray") {
      // For skeletons: strafe to avoid arrows and use shield
      await strafeAroundTarget(target, preferredDistance);
      
      // Try to use shield when skeleton is about to shoot
      if (target.metadata && target.metadata[8]) { // 8 is the index for "is drawing bow" in metadata
        await useShield();
      }
    }
    else if (targetName === "phantom") {
      // For phantoms: they fly, so use ranged weapons and look up
      void lookAt(target.position);
    }
    else {
      // For other mobs: approach to attack or maintain optimal distance for ranged
      const equipment = bot.inventory.slots[bot.getEquipmentDestSlot('hand')];
      const isRanged = equipment && (equipment.name === "bow" || equipment.name === "crossbow");
      
      if (isRanged) {
        await maintainDistance(target, preferredDistance);
      } else {
        // For melee, get close but use optimal fighting position
        pathing.setMovements(walkingRules(bot));
        pathing.setGoal(new goals.GoalFollow(target, 2), true);
      }
    }
  } catch (error) {
    console.error("Error using tactics:", error);
  }
}

// Function to maintain a specific distance from target
async function maintainDistance(target: Entity, distance: number): Promise<void> {
  const currentDistance = bot.entity.position.distanceTo(target.position);
  
  if (Math.abs(currentDistance - distance) < 1) {
    // Already at good distance
    return;
  }
  
  if (currentDistance < distance) {
    // Too close, back away
    const vectorAway = bot.entity.position.minus(target.position).normalize().scale(distance);
    const targetPosition = bot.entity.position.plus(vectorAway);
    
    pathing.setMovements(walkingRules(bot));
    pathing.setGoal(new goals.GoalBlock(
      targetPosition.x, 
      targetPosition.y, 
      targetPosition.z
    ), true);
  } else {
    // Too far, get closer
    pathing.setMovements(walkingRules(bot));
    pathing.setGoal(new goals.GoalFollow(target, distance), true);
  }
}

// Function to strafe around a target to avoid projectiles
async function strafeAroundTarget(target: Entity, distance: number): Promise<void> {
  // Calculate a point to the side of the target
  const directionToTarget = target.position.minus(bot.entity.position).normalize();
  
  // Create a perpendicular vector (for strafing)
  const strafeVector = vec3(directionToTarget.z, 0, -directionToTarget.x).normalize().scale(distance);
  
  // Alternate strafing direction based on time
  const direction = Date.now() % 6000 < 3000 ? 1 : -1; 
  const targetPosition = target.position.plus(strafeVector.scale(direction));
  
  pathing.setMovements(walkingRules(bot));
  pathing.setGoal(new goals.GoalBlock(
    targetPosition.x, 
    targetPosition.y, 
    targetPosition.z
  ), true);
}

// Function to use shield for blocking
async function useShield(): Promise<boolean> {
  try {
    // Check if we have a shield in inventory
    const shields = bot.inventory.items().filter(item => item.name === "shield");
    
    if (shields.length > 0) {
      // Equip shield in off-hand if not already equipped
      const currentOffhand = bot.inventory.slots[bot.getEquipmentDestSlot('off-hand')];
      if (!currentOffhand || currentOffhand.name !== "shield") {
        await equipItem(shields[0].name, "off-hand");
      }
      
      // Activate shield (right click)
      useHeldItem(true); // true for offhand
      await __actionsDelay(500); // Block for a moment
      
      // Stop blocking
      stopUsingItem();
      return true;
    }
    return false;
  } catch (error) {
    console.error("Error using shield:", error);
    return false;
  }
}
