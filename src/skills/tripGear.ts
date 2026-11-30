// Path: src/skills/tripGear.ts
// Going light on a trip of its own (the ruined portals, ore outside): its
// iron armour on, and everything it doesn't take along in its own chests. The
// gear it leaves is written down before any of it goes, with the chests it
// may go in, and stays written down until it's back, or every one of them
// has been looked in: kept in one place for every trip
// (`endgame.obsidianTrip`: `left` and `chests`), so none of it is ever lost
// between two. While any of it is left, no tools are made in its place
// (skills/gearUp), and it comes back as a job of its own if need be.

import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { isCommandCancelled } from "../core/commandContext";
import { equipItem, unequipSlot, type EquipSlot } from "../core/primitives";
import { fail, ok, type ActionResult } from "../core/result";
import { loadChests } from "../core/session";
import { holdAutoArmor, isArmorPiece, wearBestArmor, wornArmor } from "../actions/armor";
import { goToKnown } from "../actions/goToKnown";
import { gearKind, ownChestsWith, storedNear, storeItems, takeItems } from "../actions/storage";
import { shelter } from "./capabilities";
import { count, endgame, noteEndgame } from "./endgame/state";

export const IRON: [string, EquipSlot][] = [["iron_helmet", "head"], ["iron_chestplate", "torso"], ["iron_leggings", "legs"], ["iron_boots", "feet"]];
/** Cooked meat first, then bread. */
export const MEALS = ["cooked_beef", "cooked_porkchop", "cooked_mutton", "cooked_chicken", "cooked_rabbit", "cooked_salmon", "cooked_cod", "bread"];
/** Blocks to climb with. */
export const CLIMB = ["cobblestone", "cobbled_deepslate"];
// Its chests for its gear: this near, no deeper than this under its home, so many at a time
const CHESTS_NEAR = 96;
const CHESTS_DOWN = 10;
const CHESTS_A_GO = 6;

const kept = (): { left?: Record<string, number>; chests?: { x: number; y: number; z: number }[] } => endgame().obsidianTrip ?? {};
const keepNote = (patch: ReturnType<typeof kept>): Promise<void> => noteEndgame({ obsidianTrip: { ...endgame().obsidianTrip, ...patch } as NonNullable<ReturnType<typeof endgame>["obsidianTrip"]> });
const here = (): Vec3 => bot.entity.position;

/** The gear it left for a trip, still to come back. */
export const leftGear = (): Record<string, number> => kept().left ?? {};
export const gearIsLeft = (): boolean => Object.keys(leftGear()).length > 0;

/** Takes `n` of an item out of its own chests, from one after another; how much it got. */
export async function fromMyChests(name: string, n: number): Promise<number> {
  const before = count(name);
  for (let got = -1; n > count(name) - before && count(name) - before > got && storedNear(name) > 0 && !isCommandCancelled(); ) {
    got = count(name) - before;
    await takeItems([{ name, count: n - got }], true, undefined, Infinity);
  }
  return count(name) - before;
}

/** What it works with every day (materials come out of its chests when they're wanted). */
const isGear = (name: string): boolean => gearKind(name) !== null || isArmorPiece(name) || /^(torch|arrow|crafting_table|bucket|.*_bed)$/.test(name);

/**
 * Its own chests near here, the nearest first (none down its mine). Its gear
 * only ever goes in these: they're the ones it takes from.
 */
export function myChestsHere(): Vec3[] {
  const h = shelter();
  return ownChestsWith(() => true)
    .map((c) => new Vec3(c.x, c.y, c.z))
    .filter((c) => c.distanceTo(here()) <= CHESTS_NEAR && (!h || c.y >= h.y - CHESTS_DOWN))
    .sort((a, b) => a.distanceTo(here()) - b.distanceTo(here()));
}

/** Puts these away in its own chests, as many as it takes. */
export async function putInMine(what: { name: string; count: number | null }[]): Promise<void> {
  const chests = myChestsHere();
  for (let i = 0; i < chests.length && !isCommandCancelled(); i += CHESTS_A_GO) {
    const put = await storeItems("items", what, [], chests.slice(i, i + CHESTS_A_GO));
    if (put && put.leftOver.size === 0) return;
    // (what's left of each, counted again for the next chests)
    for (const w of what) if (w.count !== null) w.count = Math.max(0, w.count - (put?.stored.get(w.name) ?? 0));
  }
}

/** Adds up to `n` in all of these to what stays on it, as they come. */
export function keepSome(keep: Map<string, number>, names: string[], n: number): void {
  for (const name of names) {
    const take = Math.min(count(name), n);
    if (take > 0) keep.set(name, (keep.get(name) ?? 0) + take);
    n -= take;
  }
}

/** A boat to take along: the one it carries, or one out of its chests. Which, if it has any. */
export async function boatAlong(): Promise<string | undefined> {
  const boat = (): string | undefined => bot.inventory.items().find((i) => /_boat$/.test(i.name) && !i.name.includes("chest"))?.name;
  const stored = boat() ? undefined : Object.keys(bot.registry.itemsByName).find((n) => /_boat$/.test(n) && !n.includes("chest") && storedNear(n) > 0);
  if (stored) await fromMyChests(stored, 1);
  return boat();
}

/**
 * Its iron armour on and what's better off (the armour it carries goes on by
 * itself: not for a while). Stops at the first piece it can't change. With
 * `only`, just these pieces; in the other places diamond and better comes off.
 */
export async function wearIron(only: string[] = IRON.map(([piece]) => piece)): Promise<ActionResult> {
  holdAutoArmor(10 * 60_000);
  for (const [piece, slot] of IRON) {
    if (wornArmor().includes(piece)) continue;
    if (!only.includes(piece)) {
      if (!wornArmor().some((w) => /^(diamond|netherite)_/.test(w) && w.endsWith(piece.slice(piece.indexOf("_"))))) continue;
      const bare = await unequipSlot(slot);
      if (!bare.ok) return bare;
      continue;
    }
    const off = wornArmor().find((w) => w.endsWith(piece.slice(piece.indexOf("_"))));
    if (off) {
      const bare = await unequipSlot(slot);
      if (!bare.ok) return bare;
    }
    const on = await equipItem(piece, slot);
    if (!on.ok) return on;
  }
  return ok();
}

/** Everything it carries but `keep` (how many of each stays on it) in its chests near home. Its gear is written down first. */
export async function leaveTheRest(keep: Map<string, number>): Promise<ActionResult> {
  const all = new Map<string, number>();
  for (const i of bot.inventory.items()) all.set(i.name, (all.get(i.name) ?? 0) + i.count);
  const put = [...all].map(([name, n]) => ({ name, count: n - (keep.get(name) ?? 0) })).filter((w) => w.count > 0);
  const left = { ...leftGear() };
  for (const w of put) if (isGear(w.name)) left[w.name] = (left[w.name] ?? 0) + w.count;
  // (both halves of a double one: what's in it may be in either, with the other gone)
  const halves = new Map(loadChests().map((c) => [`${c.x},${c.y},${c.z}`, c.half]));
  const chests = [...(kept().chests ?? []), ...myChestsHere().flatMap(({ x, y, z }) => [{ x, y, z }, ...(halves.get(`${x},${y},${z}`) ? [halves.get(`${x},${y},${z}`)!] : [])])].map(({ x, y, z }) => ({ x, y, z }));
  if (chests.length === 0) return fail("not_found", "I have no chest of my own here");
  await keepNote({ left, chests: chests.filter((c, i) => chests.findIndex((d) => d.x === c.x && d.y === c.y && d.z === c.z) === i) });
  await putInMine(put);
  return isCommandCancelled() ? fail("aborted", "stopped") : ok();
}

/**
 * The gear it left back out of the chests it went in, and its best armour on.
 * Each piece stays written down until it's back, or every one of those
 * chests has been looked in and hasn't got it: what it remembers of them
 * proves nothing. True when none of it is left there.
 */
export async function takeGearBack(): Promise<boolean> {
  const started = { ...kept().left };
  // (those it remembers having it first)
  const likely = ownChestsWith((has) => Object.keys(started).some((name) => (has[name] ?? 0) > 0)).map((c) => `${c.x},${c.y},${c.z}`);
  const rank = (c: Vec3): number => (likely.includes(`${c.x},${c.y},${c.z}`) ? 0 : 1);
  const chests = (kept().chests ?? []).map((c) => new Vec3(c.x, c.y, c.z)).sort((a, b) => rank(a) - rank(b));
  // Room for it
  if (Object.keys(started).length > 0 && bot.inventory.emptySlotCount() < Object.keys(started).length + 1) {
    await storeItems("unload", [], Object.keys(started), myChestsHere());
    if (isCommandCancelled()) return false;
  }
  holdAutoArmor(10 * 60_000); // (what it puts on isn't counted as carried)
  let allSeen = true;
  try {
    for (const at of chests) {
      const want = Object.entries(kept().left ?? {}).map(([name, count]) => ({ name, count }));
      if (want.length === 0) break;
      if (isCommandCancelled()) return false;
      const there = bot.blockAt(at) ? ok() : await goToKnown(at);
      const block = bot.blockAt(at);
      if (!there.ok || !block) {
        allSeen = false;
        continue;
      }
      if (!/chest$|barrel$/.test(block.name)) continue; // gone
      const got = await takeItems(want, false, block);
      if (!got || got.problem || got.full || got.failed) allSeen = false;
      const left = { ...kept().left };
      for (const [name, n] of got?.taken ?? []) {
        if (left[name] === undefined) continue;
        left[name]! -= n;
        if (left[name]! <= 0) delete left[name];
      }
      await keepNote({ left });
    }
  } finally {
    holdAutoArmor(0);
  }
  if (isCommandCancelled()) return false;
  await wearBestArmor();
  const still = Object.keys(kept().left ?? {});
  if (still.length > 0 && !allSeen) {
    console.log(`Trip: not back yet: ${still.join(", ")} (some of those chests I couldn't get to or open, or my bag is full).`);
    return false;
  }
  // (put away but never reached the chest, or taken out by someone)
  if (still.length > 0) console.log(`Trip: ${still.join(", ")} isn't in any chest I put my gear in.`);
  if (Object.keys(started).length > 0) console.log("Trip: I have my gear back.");
  await keepNote({ left: undefined, chests: undefined });
  // The iron armour it wore goes away again
  const iron = IRON.filter(([piece]) => count(piece) > 0).map(([name]) => ({ name, count: null }));
  if (iron.length > 0 && !isCommandCancelled()) await putInMine(iron);
  return true;
}
