// Path: src/skills/mineBag.ts
// Its bag emptied on a trip to its mine, before it's full (core/bag): into
// the chests on its floors, the nearest with room first, cleaned out and with
// another one put in where its floor has a place left for it; or else at
// home. What's over its limits is thrown away into a finished sleeve, where
// it won't come by and pick it up again. Its floors' chests are also seen to
// on the way down.

import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { slotsInUse } from "../core/bag";
import { isCommandCancelled } from "../core/commandContext";
import { report } from "../core/narrator";
import { pathing } from "../core/plugins";
import { mergeStacks } from "../core/primitives";
import { throwAway, surplusCarried } from "../actions/surplus";
import { clutterToDrop } from "../actions/pickup";
import { slotsOf, slotsUsed, storedOwn, tally } from "../actions/storage";
import type { KnownChest } from "../core/session";
import { chestsMissing, dugRooms, floorAtHeight, floorChests, floorName, goToRoom, mendFloorOf, minePlace, mineRecord, needsSign, onErrand, putFloorChests, putFloorSign, roomAt, throwSpot, upFromTheMine } from "./mine";
import { careForMineChests, needCare } from "./chestCare";
import { putAwayAt, putAwayHaul } from "./homeChores";

// Emptied enough once it uses no more slots than this: room to work on for a while
export const EMPTIED = 28;
// What its floors' chests took is enough with this few in use, rather than a
// climb all the way home for the last few
const NOT_HOME = 30;
// A chest of its mine this near (by its floors' rooms) is gone to before the ones at home
const NEAR_FLOOR = 40;
// All along a floor's sleeves
const WHOLE_FLOOR = 60;

let busy = false;

/** True while it's emptying its bag (what it does for that must not start it again). */
export const isEmptyingBag = (): boolean => busy;

const hasRoom = (c: KnownChest): boolean => c.contents === null || slotsUsed(c.contents) < slotsOf(c);
const spot = (c: KnownChest): Vec3 => new Vec3(c.x, c.y, c.z);

/** What it carries that it throws away: what's over its limits, and the clutter from mining (never what its job needs). */
function toThrow(keep: string[]): Array<{ name: string; count: number }> {
  const out = new Map(surplusCarried(keep).map((s) => [s.name, s.count]));
  for (const { name, count } of clutterToDrop(tally(bot.inventory.items()), storedOwn)) if (!keep.includes(name)) out.set(name, Math.max(count, out.get(name) ?? 0));
  return [...out].map(([name, count]) => ({ name, count }));
}

/**
 * Throws things away from a floor's room, into a sleeve it doesn't come by.
 * With none there yet (a new floor only has the one it works in), from the
 * next floor up that has one, and back.
 */
async function throwFrom(level: number, what: Array<{ name: string; count: number }>): Promise<Array<{ name: string; count: number }>> {
  const rec = mineRecord();
  if (!rec || what.length === 0) return [];
  for (let from = level; from >= 0; from--) {
    const at = throwSpot(rec, from);
    if (!at) continue;
    const there = await goToRoom(from, at.stand);
    const thrown = there.ok ? await throwAway(what, { toward: at.toward }) : [];
    if (from !== level && !isCommandCancelled()) await goToRoom(level);
    return thrown;
  }
  return throwAway(what);
}

// Raw ore goes in the floor's furnace before anything goes in its chests,
// the most precious first; a furnace with room left gets more from the
// floor's chests (raw ore stood in them and was never smelted)
const RAW_ORE = ["raw_gold", "raw_iron", "raw_copper"];
const FURNACE_HOLDS = 64;
const FLOOR_CHESTS_NEAR = 8;

/** The raw ore it carries into the furnace on this floor (with fuel), and more from the floor's chests while it has room. */
async function smeltOnFloor(): Promise<void> {
  const { ovensNear, smeltHere } = await import("../actions/furnaces");
  if (ovensNear(["furnace"]).length === 0) return;
  let put = await smeltHere(RAW_ORE);
  const { storedNear, takeItems } = await import("../actions/storage");
  for (const raw of RAW_ORE) {
    if (put >= FURNACE_HOLDS || isCommandCancelled()) break;
    if (storedNear(raw, FLOOR_CHESTS_NEAR) <= 0) continue;
    await takeItems([{ name: raw, count: FURNACE_HOLDS - put }], true, undefined, FLOOR_CHESTS_NEAR);
    put += await smeltHere([raw]);
  }
  if (put > 0) console.log(`Mine: ${put} raw ore smelting in the furnace on this floor.`);
}

/** One floor: what it has too much of thrown away, its raw ore in the floor's furnace, its bag into the chests there, another one if there's a place for it. How many things it put in chests. */
async function emptyAt(level: number, keep: string[], enough: number): Promise<number> {
  if (!(await goToRoom(level)).ok || isCommandCancelled()) return 0;
  await mendFloorOf(level);
  await smeltOnFloor();
  const thrown = await throwFrom(level, toThrow(keep));
  if (thrown.length > 0) console.log(`Mine: threw away ${thrown.map((t) => `${t.count} ${t.name.replace(/_/g, " ")}`).join(", ")}.`);
  const chests = (): KnownChest[] => {
    const rec = mineRecord();
    return rec ? floorChests(rec, level) : [];
  };
  let put = 0;
  for (let go = 0; go < 3 && slotsInUse() > enough && !isCommandCancelled(); go++) {
    // As it is; then with the chests cleaned out; then with another one
    if (go === 1) {
      if (!(await needCare(chests()))) continue;
      await careForMineChests(chests, (what) => throwFrom(level, what));
    }
    if (go === 2 && (await putFloorChests(level)).put === 0) break;
    if (chests().length > 0 && !isCommandCancelled()) put += await putAwayAt(chests().map(spot), keep);
  }
  return put;
}

/**
 * Its bag emptied down to `enough` slots (see above). `keep`: what the job
 * needs stays in it. `home`: home too, if its floors' chests don't do it.
 */
export async function emptyBag(keep: string[], enough = EMPTIED, { home = true } = {}): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    await onErrand(() => empty(keep, enough, home));
  } finally {
    busy = false;
  }
}

async function empty(keep: string[], enough: number, home: boolean): Promise<void> {
  const before = slotsInUse();
  // Part-filled stacks of one item first: they may be all that fills it
  const merged = await mergeStacks();
  if (merged.ok && merged.value > 0) console.log(`Bag: put part-filled stacks together, ${merged.value} slot(s) free again.`);
  if (slotsInUse() <= enough) return done(before);
  const rec = mineRecord();
  const where = minePlace(bot.entity.position)?.where;
  const inMine = rec !== null && where === "in";
  if (inMine) {
    const here = floorAtHeight(rec, bot.entity.position.y);
    const from = here === null ? bot.entity.position : roomAt(rec, here);
    const away = (l: number): number => roomAt(rec, l).distanceTo(from);
    for (const level of dugRooms(rec).filter((l) => away(l) <= NEAR_FLOOR).sort((a, b) => away(a) - away(b))) {
      if (isCommandCancelled()) return;
      const chests = floorChests(rec, level);
      const thrownHere = level === here && toThrow(keep).length > 0;
      if (!thrownHere && chestsMissing(rec, level) === 0 && !chests.some(hasRoom) && !(await needCare(chests))) continue;
      console.log(`Mine: my bag is nearly full (${slotsInUse()} slots); emptying it on the ${floorName(level)}.`);
      const had = slotsInUse();
      // (its lava goes home, where it makes obsidian from it)
      await emptyAt(level, [...keep, "lava_bucket"], enough);
      // (what it got rid of is worth the stop: not home as well for the last few)
      if (slotsInUse() <= (slotsInUse() < had ? Math.max(enough, NOT_HOME) : enough)) return done(before);
    }
  }
  if (!home || isCommandCancelled()) return done(before);
  console.log(`Mine: my bag is nearly full (${slotsInUse()} slots); emptying it at home.`);
  await upFromTheMine();
  if (!isCommandCancelled()) await putAwayHaul(keep, { fromMine: inMine || where === "under" }); // (a few blocks off it, too)
  done(before);
}

const done = (before: number): void => {
  // (what takes more than one slot, when that's all there is)
  const slots = new Map<string, number>();
  for (const i of bot.inventory.items()) slots.set(i.name, (slots.get(i.name) ?? 0) + 1);
  const split = [...slots].filter(([, n]) => n > 1).map(([name, n]) => `${name} ${n}`);
  console.log(`Mine: emptied my bag, ${before} to ${slotsInUse()} slots.${split.length > 0 ? ` In more than one slot: ${split.join(", ")}.` : ""}`);
};

// A floor whose chests it couldn't make or clean out is left for a while
const AGAIN_MS = 10 * 60_000;
const nextLook = new Map<number, number>();

/** For the tests. */
export function resetMineBag(): void {
  nextLook.clear();
  busy = false;
}

/**
 * Its floors' chests seen to, the top floor first: the ones missing put in,
 * and those with something to throw away or put together cleaned out. A
 * floor with no sign (its stairs turned through its wall) gets one too. All
 * from what it carries and remembers: nothing to do, nowhere it goes.
 */
export async function seeToFloorChests(): Promise<void> {
  for (const level of dugRooms(mineRecord() ?? { level: -1, stairs: 0, roomsDone: -1 })) {
    const rec = mineRecord();
    if (!rec || isCommandCancelled()) return;
    const chests = (): KnownChest[] => floorChests(mineRecord() ?? rec, level, WHOLE_FLOOR);
    const missing = chestsMissing(rec, level) > 0;
    const care = bot.inventory.emptySlotCount() > 1 && (await needCare(chests()));
    const sign = needsSign(rec, level);
    if ((!missing && !care && !sign) || Date.now() < (nextLook.get(level) ?? 0)) continue;
    nextLook.set(level, Date.now() + AGAIN_MS);
    if (!(await goToRoom(level)).ok) continue;
    const { put } = missing ? await putFloorChests(level) : { put: 0 };
    if (put > 0) report(`Put ${put === 1 ? "a chest" : `${put} chests`} on the ${floorName(level)} of my mine.`);
    if (sign && !isCommandCancelled()) await putFloorSign(level);
    if (care && !isCommandCancelled()) await pathing.withRules({ digCost: 100 }, () => careForMineChests(chests, (what) => throwFrom(level, what)));
  }
}
