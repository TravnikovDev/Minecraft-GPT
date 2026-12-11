// Path: src/skills/armorStands.ts
// The armor stands in its houses hold the armour it isn't wearing: going on
// a trip in iron (and gold in the Nether), its diamond armour goes on a
// stand; back home, the diamond comes off and the iron goes on one stand,
// the gold on another. Only with a stand in one of its own houses (else its
// chests as ever). What it put on a stand is kept in `endgame.stands`; a
// better piece than it wears on any stand in its own houses is taken too
// (its record can be lost, and the armour stood there while it went without).

import pf from "mineflayer-pathfinder";
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { isCommandCancelled } from "../core/commandContext";
import { carried, dressStand, goTo, onStand, type ArmourSlot } from "../core/primitives";
import { describeFailure } from "../core/result";
import { currentDimension } from "../actions/perception";
import { getPlaces } from "../managers/persistenceManager";
import { endgame, noteEndgame } from "./endgame/state";

// Its stands this near are used (they're in view: what it wears is known)
const STANDS_NEAR = 48;
// How many quarter seconds it waits for a stand it knows to show up
const ENTITIES_WAIT_TRIES = 12;

type Kept = { x: number; y: number; z: number; pieces: string[] };
const SLOTS: [RegExp, ArmourSlot][] = [[/_helmet$/, "head"], [/_chestplate$/, "torso"], [/_leggings$/, "legs"], [/_boots$/, "feet"]];

/** The slot an armour piece goes in, or null for anything else. */
export const slotOf = (name: string): ArmourSlot | null => SLOTS.find(([re]) => re.test(name))?.[1] ?? null;
const materialOf = (name: string): string => name.slice(0, name.lastIndexOf("_"));
const keyOf = (p: { x: number; y: number; z: number }): string => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
const kept = (): Kept[] => endgame().stands ?? [];
const keep = (stands: Kept[]): Promise<void> => noteEndgame({ stands: stands.filter((s) => s.pieces.length > 0) });

/** True when `p` is inside one of its houses here. */
function inAHouse(p: { x: number; y: number; z: number }): boolean {
  return getPlaces("house").some((h) => {
    if (h.dimension !== currentDimension()) return false;
    const size = (k: string): number => Number(h.details?.[k] ?? 0);
    return p.x >= h.x && p.x < h.x + size("width") && p.z >= h.z && p.z < h.z + size("depth") && p.y >= h.y && p.y < h.y + size("height");
  });
}

/** The armor stands in its houses near by, the nearest first. */
export function myStands(): Entity[] {
  const me = bot.entity?.position;
  if (!me) return [];
  return Object.values(bot.entities)
    .filter((e) => e.name === "armor_stand" && e.isValid && e.position.distanceTo(me) <= STANDS_NEAR && inAHouse(e.position))
    .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me));
}

/** How many of `name` it put on its stands and left there. */
export const onMyStands = (name: string): number => kept().reduce((n, s) => n + s.pieces.filter((p) => p === name).length, 0);

/** Walks up to a stand; true once it's in reach. */
async function goUpTo(stand: Entity): Promise<boolean> {
  const p = stand.position;
  if (p.distanceTo(bot.entity.position) <= 3) return true;
  await goTo(new pf.goals.GoalNear(p.x, p.y, p.z, 2));
  return stand.isValid && p.distanceTo(bot.entity.position) <= 3.4;
}

/**
 * Puts these armour pieces from its bag on its stands, a material to a stand
 * (one with those slots free); what it put on. Nothing without a stand.
 */
export async function displayArmour(names: string[]): Promise<string[]> {
  const pieces = [...new Set(names)].filter((n) => slotOf(n) && carried(n) > 0);
  const stands = myStands();
  if (pieces.length === 0 || stands.length === 0) return [];
  const put: string[] = [];
  const used = new Set<number>();
  for (const material of [...new Set(pieces.map(materialOf))]) {
    const set = pieces.filter((p) => materialOf(p) === material);
    // (a stand with all those slots free, one it hasn't dressed in another material just now)
    const stand = stands.find((s) => !used.has(s.id) && set.every((p) => onStand(s, slotOf(p)!) === null));
    if (!stand || isCommandCancelled()) continue;
    if (!(await goUpTo(stand))) {
      console.log(`Armor stands: couldn't get to the one at ${keyOf(stand.position)}.`);
      continue;
    }
    used.add(stand.id);
    for (const piece of set) {
      if (isCommandCancelled()) break;
      const done = await dressStand(stand, slotOf(piece)!, piece);
      if (!done.ok) {
        console.log(`Armor stands: my ${piece.replace(/_/g, " ")} didn't go on (${describeFailure(done)}).`);
        continue;
      }
      put.push(piece);
      const all = kept();
      const at = all.find((s) => keyOf(s) === keyOf(stand.position));
      if (at) at.pieces.push(piece);
      else all.push({ x: Math.floor(stand.position.x), y: Math.floor(stand.position.y), z: Math.floor(stand.position.z), pieces: [piece] });
      await keep(all);
    }
  }
  if (put.length > 0) console.log(`Armor stands: put my ${put.map((p) => p.replace(/_/g, " ")).join(", ")} on my armor stands.`);
  return put;
}

/**
 * Takes these pieces back off the stands it put them on; what it got. A
 * piece no longer on its stand (someone took it) is forgotten.
 */
export async function takeFromStands(names: string[]): Promise<string[]> {
  const got: string[] = [];
  for (const record of kept()) {
    const wanted = record.pieces.filter((p) => names.includes(p) && !got.includes(p));
    if (wanted.length === 0 || isCommandCancelled()) continue;
    const find = (): Entity | undefined => myStands().find((s) => keyOf(s.position) === keyOf(record));
    // (just back from a death, the server hasn't sent the entities round it
    // again yet: a stand in view is there a moment later)
    const inView = new Vec3(record.x, record.y, record.z).distanceTo(bot.entity.position) <= STANDS_NEAR;
    for (let t = 0; inView && !find() && t < ENTITIES_WAIT_TRIES && !isCommandCancelled(); t++) await new Promise((r) => setTimeout(r, 250));
    if (!find()) {
      // Out of sight from here (its shelter can be a way off): to where it stands, as to anything it knows
      const { goToKnown } = await import("../actions/goToKnown");
      await goToKnown(new Vec3(record.x, record.y, record.z));
    }
    const stand = find();
    if (!stand) {
      console.log(`Armor stands: the one at ${keyOf(record)} isn't there or I couldn't get to it.`);
      continue;
    }
    if (!(await goUpTo(stand))) continue;
    for (const piece of wanted) {
      if (isCommandCancelled()) break;
      const still = onStand(stand, slotOf(piece)!) === piece;
      const done = still ? await dressStand(stand, slotOf(piece)!, null) : null;
      if (done && !done.ok) {
        console.log(`Armor stands: my ${piece.replace(/_/g, " ")} didn't come off (${describeFailure(done)}).`);
        continue;
      }
      if (still) got.push(piece);
      // (taken off, or gone from it: no longer its there)
      const all = kept();
      const at = all.find((s) => keyOf(s) === keyOf(record));
      if (at) at.pieces = at.pieces.filter((p, i) => p !== piece || at.pieces.indexOf(p) !== i);
      await keep(all);
    }
  }
  // What's still wanted, off any stand in its houses: its record of what it
  // left on one can be lost, and the armour stood there while it went
  // without and couldn't make more
  for (const piece of names) {
    if (got.includes(piece) || isCommandCancelled()) continue;
    const stand = myStands().find((st) => onStand(st, slotOf(piece)!) === piece);
    if (!stand || !(await goUpTo(stand))) continue;
    const done = await dressStand(stand, slotOf(piece)!, null);
    if (done.ok) got.push(piece);
  }
  if (got.length > 0) console.log(`Armor stands: took my ${got.map((p) => p.replace(/_/g, " ")).join(", ")} off my armor stands.`);
  return got;
}

// How good a piece of armour is, by what it's made of
const RANK = ["leather", "golden", "chainmail", "iron", "diamond", "netherite"];
const rankOf = (name: string | undefined): number => (name ? RANK.indexOf(materialOf(name)) : -1);
// Where its armour is worn in its own slots
const WORN: Record<ArmourSlot, number> = { head: 5, torso: 6, legs: 7, feet: 8 };

/** The armour on the stands in its houses near by, as they show it (its own record of them can be lost, by a death or a stand moved). */
function seenOnStands(): string[] {
  const out: string[] = [];
  for (const stand of myStands()) for (const [, slot] of SLOTS) {
    const piece = onStand(stand, slot);
    if (piece) out.push(piece);
  }
  return out;
}

/** What it put on its stands that's better than what it wears in that slot (back from a trip, it wears worse). */
export function betterOnStands(): string[] {
  return [...new Set([...kept().flatMap((s) => s.pieces), ...seenOnStands()])].filter((piece) => {
    const slot = slotOf(piece);
    return slot !== null && rankOf(piece) > rankOf(bot.inventory.slots[WORN[slot]]?.name);
  });
}
