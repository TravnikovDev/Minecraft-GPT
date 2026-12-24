// Path: src/skills/tripGear.ts
// Going light on a trip of its own (the ruined portals, ore outside): its
// iron armour on, and everything it doesn't take along in its own chests. The
// gear it leaves is written down before any of it goes, with the chests it
// may go in, and stays written down until it's back, until it has something
// as good, or until every one of them has been looked in (those it has
// looked in are kept as well, so being cut off doesn't start it over): it's
// all kept in one place for every trip
// (`endgame.obsidianTrip`: `left` and `chests`), so none of it is ever lost
// between two. While any of it is left, no tools are made in its place
// (skills/gearUp), and it comes back as a job of its own if need be.

import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { catalog } from "../core/catalog";
import { isCommandCancelled } from "../core/commandContext";
import { bestBowQuality } from "../core/commonTools";
import { KEEP } from "../core/limits";
import { report } from "../core/narrator";
import { allOf, itemsNow } from "../core/ownItems";
import { equipItem, unequipSlot, type EquipSlot } from "../core/primitives";
import { fail, ok, type ActionResult } from "../core/result";
import { loadChests } from "../core/session";
import { holdAutoArmor, isArmorPiece, wearBestArmor, wornArmor } from "../actions/armor";
import { goToKnown } from "../actions/goToKnown";
import { gearKind, otherHalf, ownChestsWith, storedNear, storeItems, takeItems } from "../actions/storage";
import { displayArmour, onMyStands, slotOf, takeFromStands } from "./armorStands";
import { shelter } from "./capabilities";
import { count, endgame, noteEndgame } from "./endgame/state";

export const IRON: [string, EquipSlot][] = [["iron_helmet", "head"], ["iron_chestplate", "torso"], ["iron_leggings", "legs"], ["iron_boots", "feet"]];
/** Pack from nearby stores only. A shortfall mid-trip is no reason to turn back. */
export async function packMeals(): Promise<void> {
  const topUp = async (name: string, goal: number) => {
    while (bot.inventory.emptySlotCount() && count(name) < goal && storedNear(name, CHESTS_NEAR) && !isCommandCancelled()) {
      const before = count(name);
      await takeItems([{ name, count: goal - before }], true, undefined, CHESTS_NEAR);
      if (count(name) <= before) break;
    }
  };
  await topUp("bread", KEEP.carried.food);
  const missing = KEEP.carried.food - count("bread");
  if (missing > 0 && count("wheat") + storedNear("wheat", CHESTS_NEAR) >= 3 && !isCommandCancelled()) {
    await topUp("wheat", missing * 3);
    const bake = Math.min(missing, Math.floor(count("wheat") / 3));
    if (bake && !isCommandCancelled()) {
      const { acquire } = await import("./acquire");
      const { liveWorld } = await import("./world");
      await acquire("bread", count("bread") + bake, { ...liveWorld, sources: [] });
    }
  }
  await topUp("golden_carrot", KEEP.trip.goldenFood - count("golden_apple"));
  await topUp("golden_apple", KEEP.trip.goldenFood - count("golden_carrot"));
}

/** Cooked meat first, then bread. */
export const MEALS = ["cooked_beef", "cooked_porkchop", "cooked_mutton", "cooked_chicken", "cooked_rabbit", "cooked_salmon", "cooked_cod", "bread"];
// Food it heals by: this much saturation or more (bread 6, cooked meat 7 to
// 12.8, golden carrots 14.4). Full and with saturation, it heals about a
// heart a second by itself; melon slices (1.2) hardly heal at all
const FILLING = 6;
/** How much saturation a food gives (0 for what isn't food). */
export const saturation = (name: string): number => (bot.registry.foodsByName as Record<string, { saturation?: number } | undefined>)[name]?.saturation ?? 0;
/** True for food that keeps it healing (golden apples aside: those are for when it's badly hurt). */
export const filling = (name: string): boolean => saturation(name) >= FILLING && !/golden_apple/.test(name);

/** Blocks to climb with. */
export const CLIMB = ["cobblestone", "cobbled_deepslate"];
// Its chests for its gear: this near, no deeper than this under its home, so many at a time
const CHESTS_NEAR = 96;
const CHESTS_DOWN = 10;
const CHESTS_A_GO = 6;

const kept = (): { left?: Record<string, number>; chests?: { x: number; y: number; z: number }[]; looked?: string[] } => endgame().obsidianTrip ?? {};
const keepNote = (patch: ReturnType<typeof kept>): Promise<void> => noteEndgame({ obsidianTrip: { ...endgame().obsidianTrip, ...patch } as NonNullable<ReturnType<typeof endgame>["obsidianTrip"]> });
const here = (): Vec3 => bot.entity.position;

/** The gear it left for a trip, still to come back. */
export const leftGear = (): Record<string, number> => kept().left ?? {};
export const gearIsLeft = (): boolean => Object.keys(leftGear()).length > 0;

/** Takes `n` of an item out of its own chests, from one after another; how much it got. */
export async function fromMyChests(name: string, n: number): Promise<number> {
  const before = count(name);
  // Armour it put on a stand in its house comes off that first
  if (slotOf(name) && onMyStands(name) > 0) await takeFromStands([name]);
  for (let got = -1; n > count(name) - before && count(name) - before > got && storedNear(name) > 0 && !isCommandCancelled(); ) {
    got = count(name) - before;
    await takeItems([{ name, count: n - got }], true, undefined, Infinity);
  }
  return count(name) - before;
}

/** What it works with every day (materials come out of its chests when they're wanted). */
// The armour worth a stand of its own
const SHOWN = /^(netherite|diamond|iron|golden)_(helmet|chestplate|leggings|boots)$/;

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
  console.log(`Trip gear: ${chests.length} of my chests near to leave ${what.length} kinds of things in (${chests.slice(0, 8).map((c) => `${c.x},${c.y},${c.z}`).join("; ")}).`);
  for (let i = 0; i < chests.length && !isCommandCancelled(); i += CHESTS_A_GO) {
    const put = await storeItems("items", what, [], chests.slice(i, i + CHESTS_A_GO));
    console.log(`Trip gear: chests ${i + 1}-${Math.min(chests.length, i + CHESTS_A_GO)}: put ${[...(put?.stored.values() ?? [])].reduce((a, b) => a + b, 0)}, left ${[...(put?.leftOver.values() ?? [])].reduce((a, b) => a + b, 0)}${put?.problem ? ` (${put.problem})` : ""}.`);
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

/** The door it carries, if any. */
export const doorOnIt = (): string | undefined => bot.inventory.items().find((i) => i.name.endsWith("_door"))?.name;

/**
 * A door to take along (it makes air under water): one it carries, one out of
 * its chests (`fetch`), or made of the planks or logs it has on it.
 */
export async function doorAlong(fetch = true): Promise<string | undefined> {
  if (!doorOnIt() && fetch) {
    const stored = WOODS.map((w) => `${w}_door`).find((n) => storedNear(n) > 0);
    if (stored) await fromMyChests(stored, 1);
  }
  if (!doorOnIt()) {
    // (6 planks: no tree is cut for it)
    const wood = WOODS.find((w) => count(`${w}_planks`) + 4 * count(`${w}_log`) >= 6);
    if (wood) {
      const { acquire } = await import("./acquire");
      const { liveWorld } = await import("./world");
      await acquire(`${wood}_door`, 1, liveWorld);
    }
  }
  return doorOnIt();
}

// Logs a boat takes (5 planks)
const BOAT_LOGS = 2;

/** A boat to take along: the one it carries, one out of its chests, or one made of logs out of them (no tree is cut for it). Which, if it has any. */
export async function boatAlong(): Promise<string | undefined> {
  const boat = (): string | undefined => bot.inventory.items().find((i) => /_boat$/.test(i.name) && !i.name.includes("chest"))?.name;
  const stored = boat() ? undefined : Object.keys(bot.registry.itemsByName).find((n) => /_boat$/.test(n) && !n.includes("chest") && storedNear(n) > 0);
  if (stored) await fromMyChests(stored, 1);
  if (!boat()) {
    const wood = WOODS.find((w) => count(`${w}_log`) >= BOAT_LOGS || storedNear(`${w}_log`) >= BOAT_LOGS);
    if (wood && count(`${wood}_log`) < BOAT_LOGS) await fromMyChests(`${wood}_log`, BOAT_LOGS - count(`${wood}_log`));
    const { ensureBoat } = await import("../actions/boat");
    if (wood) await ensureBoat(false);
  }
  return boat();
}

/**
 * Its iron armour on and what's better off (the armour it carries goes on by
 * itself: not for a while). Stops at the first piece it can't change. With
 * `only`, just these pieces; in the other places diamond and better comes off.
 */
export async function wearIron(only: string[] = IRON.map(([piece]) => piece)): Promise<ActionResult> {
  // A missing piece must leave both the current armour and automatic upgrades intact.
  const missing = only.find((piece) => !wornArmor().includes(piece) && !count(piece));
  if (missing) return fail("missing_items", `no ${missing}`);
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
export async function leaveTheRest(keep: Map<string, number>, { packFood = true } = {}): Promise<ActionResult> {
  if (keep.has("bow")) await (await import("../actions/tripInventory")).stashSpares(false);
  for (const name of ["bread", "golden_carrot", "golden_apple"]) {
    const reserve = name === "bread" ? KEEP.carried.food : KEEP.trip.goldenFood;
    keep.set(name, Math.max(keep.get(name) ?? 0, reserve));
  }
  // Its good armour on the stands in its house, where it has any (a piece left there is gear left too)
  const shown = await displayArmour(bot.inventory.items().filter((i) => SHOWN.test(i.name) && count(i.name) > (keep.get(i.name) ?? 0)).map((i) => i.name));
  if (shown.length > 0) {
    const left = { ...leftGear() };
    for (const name of shown) left[name] = (left[name] ?? 0) + 1;
    await keepNote({ left });
  }
  const all = new Map<string, number>();
  for (const i of bot.inventory.items()) all.set(i.name, (all.get(i.name) ?? 0) + i.count);
  const put = [...all].map(([name, n]) => ({ name, count: n - (keep.get(name) ?? 0) })).filter((w) => w.count > 0);
  const left = { ...leftGear() };
  for (const w of put) if (isGear(w.name)) left[w.name] = (left[w.name] ?? 0) + w.count;
  // (both halves of a double one: what's in it may be in either, with the other gone)
  const halves = new Map(loadChests().map((c) => [`${c.x},${c.y},${c.z}`, c.half]));
  const chests = [...(kept().chests ?? []), ...myChestsHere().flatMap(({ x, y, z }) => [{ x, y, z }, ...(halves.get(`${x},${y},${z}`) ? [halves.get(`${x},${y},${z}`)!] : [])])].map(({ x, y, z }) => ({ x, y, z }));
  if (chests.length === 0) return fail("not_found", "I have no chest of my own here");
  await keepNote({ left, looked: undefined, chests: chests.filter((c, i) => chests.findIndex((d) => d.x === c.x && d.y === c.y && d.z === c.z) === i) });
  await putInMine(put);
  if (packFood && !isCommandCancelled()) await packMeals();
  return isCommandCancelled() ? fail("aborted", "stopped") : ok();
}

const keyOf = (p: { x: number; y: number; z: number }): string => `${p.x},${p.y},${p.z}`;
// What it last said it was looking for
let saidFor = "";

/** What of the gear it left is still worth looking for, with what it `has` on it: a tool or a piece of armour only when that's better than its own, the rest only when it has fewer. Pure. */
export function worthFinding(left: Record<string, number>, has: Record<string, number>): Record<string, number> {
  const c = catalog();
  const own = Object.keys(has).filter((name) => has[name]! > 0);
  const asGood = (name: string, n: number): boolean => {
    const [tool, slot] = [c.toolKind(name), c.armorSlot(name)];
    if (tool) return own.some((o) => c.toolKind(o) === tool && c.toolTier(o) >= c.toolTier(name));
    if (slot) return own.some((o) => c.armorSlot(o) === slot && c.armorTier(o) >= c.armorTier(name));
    return (has[name] ?? 0) >= n;
  };
  return Object.fromEntries(Object.entries(left).filter(([name, n]) => !asGood(name, n)));
}

// A spare picked up on the way home can be worse than the bow left behind.
function tripBows(): Map<string, number> {
  const { chests = [], looked = [] } = kept();
  const pending = new Set(chests.map(keyOf).filter((key) => !looked.includes(key)));
  const scores = new Map<string, number>();
  for (const chest of ownChestsWith((has) => !!has["bow"])) {
    if (!chest.bestBow) continue;
    for (const cell of chest.half ? [chest, chest.half] : [chest]) {
      if (pending.has(keyOf(cell))) scores.set(keyOf(cell), chest.bestBow);
    }
  }
  return scores;
}

/** Gear it has something as good as isn't looked for any more: it stays in its chests, like anything there. */
async function leaveOutWhatItHas(): Promise<void> {
  const left = leftGear();
  const still = worthFinding(left, allOf(itemsNow()));
  if (left["bow"] && !still["bow"] && bestBowQuality(bot.inventory.items()) < Math.max(0, ...tripBows().values())) {
    still["bow"] = left["bow"];
  }
  const out = Object.keys(left).filter((name) => !(name in still));
  if (out.length === 0) return;
  console.log(`Trip: not looking for ${out.join(", ")} any more: I have something as good.`);
  await keepNote({ left: still });
}

/**
 * The gear it left back out of the chests it went in, and its best armour on.
 * Each piece stays written down until it's back, or every one of those
 * chests has been looked in and hasn't got it: what it remembers of them
 * proves nothing. True when none of it is left there.
 */
export async function takeGearBack(): Promise<boolean> {
  await leaveOutWhatItHas();
  // Off its armor stands first
  const onStands = Object.keys(kept().left ?? {}).filter((name) => onMyStands(name) > 0);
  if (onStands.length > 0) {
    // (its iron and gold off to make room: they go on the stands after)
    const off = await takeFromStands(onStands);
    const left = { ...kept().left };
    for (const name of off) if (left[name] !== undefined && --left[name]! <= 0) delete left[name];
    await keepNote({ left });
  }
  const started = { ...kept().left };
  const names = Object.keys(started).sort().map((name) => name.replace(/_/g, " ")).join(", ");
  if (names && names !== saidFor) report(`I'm looking in my chests for the gear I left for my trip: ${names}.`);
  saidFor = names || saidFor;
  // (those it remembers having it first)
  const likely = new Set(ownChestsWith((has) => Object.keys(started).some((name) => (has[name] ?? 0) > 0)).map(keyOf));
  const bows = started["bow"] ? tripBows() : new Map<string, number>();
  const rank = (c: Vec3): number => {
    const key = keyOf(c);
    return bows.has(key) ? -bows.get(key)! : likely.has(key) ? 0 : 1;
  };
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
      if ((kept().looked ?? []).includes(keyOf(at))) continue;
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
      // (cut off while it was open: not looked in)
      const seen = got !== null && !got.problem && !got.full && !got.failed && !isCommandCancelled();
      if (!seen) allSeen = false;
      const left = { ...kept().left };
      for (const [name, n] of got?.taken ?? []) {
        if (left[name] === undefined) continue;
        left[name]! -= n;
        if (left[name]! <= 0) delete left[name];
      }
      // (a double one is looked in once)
      const half = otherHalf(block);
      const its = seen ? [keyOf(at), ...(half ? [keyOf(half)] : [])] : [];
      await keepNote({ left, looked: [...new Set([...(kept().looked ?? []), ...its])] });
      await leaveOutWhatItHas();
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
  await keepNote({ left: undefined, chests: undefined, looked: undefined });
  // The iron armour it wore goes away again: on its armor stands (and its
  // gold on another), else in its chests
  await displayArmour(bot.inventory.items().filter((i) => /^(iron|golden)_/.test(i.name) && slotOf(i.name)).map((i) => i.name));
  const iron = IRON.filter(([piece]) => count(piece) > 0).map(([name]) => ({ name, count: null }));
  if (iron.length > 0 && !isCommandCancelled()) await putInMine(iron);
  return true;
}

const WOODS = ["oak", "spruce", "birch", "jungle", "acacia", "dark_oak", "mangrove", "cherry"];

/**
 * The wood its sign can be made of right now: a sign or two logs it has on it
 * or in its chests, whatever the tree. Null with none.
 */
export function signWood(): string | null {
  return WOODS.find((w) => count(`${w}_sign`) > 0 || storedNear(`${w}_sign`) > 0 || count(`${w}_log`) + storedNear(`${w}_log`) >= 2) ?? null;
}
