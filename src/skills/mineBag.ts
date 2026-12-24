// Path: src/skills/mineBag.ts
// Its bag emptied on a trip to its mine, before it's full (core/bag): into
// the chests on its floors, the nearest with room first, cleaned out and with
// another one put in where its floor has a place left for it; or else at
// home. What's over its limits is thrown away into a finished sleeve, where
// it won't come by and pick it up again. Its floors' chests are also seen to
// on the way down.

import { Vec3 } from "vec3";
import { oreProducts } from "../core/ore";
import { gathering } from "../core/stockLimits";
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
import { allStairs, chestsByRoom, chestsMissing, floorHolding, floorName, furnishFloor, goToRoom, mendFloor, mineFloors, minePlace, mineRecord, furnitureInStairs, needsFurniture, needsSign, onErrand, roomUndug, putFloorChests, putFloorSign, throwSpot, upFromTheMine, type MineFloor } from "./mine";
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
// How near its mine's top the chests of its entrance house are
const ENTRANCE_CHESTS = 12;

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
async function throwFrom(floor: MineFloor, what: Array<{ name: string; count: number }>): Promise<Array<{ name: string; count: number }>> {
  const { path, level } = floor;
  if (!mineRecord() || what.length === 0) return [];
  for (let from = level; from >= 0; from--) {
    const at = throwSpot(path, from);
    if (!at) continue;
    const there = await goToRoom(from, at.stand, path);
    const thrown = there.ok ? await throwAway(what, { toward: at.toward }) : [];
    if (from !== level && !isCommandCancelled()) await goToRoom(level, undefined, path);
    return thrown;
  }
  // (only into a sleeve that's dug out: with none, nothing is thrown away down here)
  return [];
}

// Raw ore goes in the floor's furnace before anything goes in its chests,
// the most precious first; a furnace with room left gets more from the
// floor's chests (raw ore stood in them and was never smelted)
const ORE_INPUTS = ["raw_gold", "raw_iron", "raw_copper", ...oreProducts.keys()];
const FURNACE_HOLDS = 64;
const FLOOR_CHESTS_NEAR = 8;

/** The raw ore it carries into the furnace on this floor (with fuel), and more from the floor's chests while it has room. */
async function smeltOnFloor(keep: string[], inputs = ORE_INPUTS): Promise<void> {
  const { ovensNear, smeltHere, roomForInput } = await import("../actions/furnaces");
  const ovens = ovensNear(["blast_furnace", "furnace"]);
  if (!ovens.length) return;
  // The job that sent it for ore counts what is still in the bag on return.
  const spare = inputs.filter(input => !keep.includes(input));
  // A craft can need room after making planks. Keep its ingredients out of the fuel slot too.
  let put = await smeltHere(spare, keep);
  const { storedNear, takeItems } = await import("../actions/storage");
  for (const input of spare) {
    if (put >= FURNACE_HOLDS || isCommandCancelled() || !bot.inventory.emptySlotCount()) break;
    if (storedNear(input, FLOOR_CHESTS_NEAR) <= 0) continue;
    // A single input slot cannot accept another ore while the first is cooking.
    const room = ovens.reduce((n, oven) => n + roomForInput(oven, input), 0);
    if (!room) continue;
    await takeItems([{ name: input, count: Math.min(room, FURNACE_HOLDS - put) }], true, undefined, FLOOR_CHESTS_NEAR);
    const loaded = await smeltHere([input], keep);
    if (!loaded) break;
    put += loaded;
  }
  if (put > 0) console.log(`Mine: ${put} ore smelting in the furnace on this floor.`);
}

/** One floor: what it has too much of thrown away, its raw ore in the floor's furnace, its bag into the chests there, another one if there's a place for it. How many things it put in chests. */
async function emptyAt(floor: MineFloor, keep: string[], enough: number): Promise<number> {
  const { path, level, hub } = floor;
  if (!(await goToRoom(level, undefined, path)).ok || isCommandCancelled()) return 0;
  await mendFloor(hub);
  await smeltOnFloor(keep);
  const thrown = await throwFrom(floor, toThrow(keep));
  if (thrown.length > 0) console.log(`Mine: threw away ${thrown.map((t) => `${t.count} ${t.name.replace(/_/g, " ")}`).join(", ")}.`);
  const chests = (): KnownChest[] => {
    const rec = mineRecord();
    return rec ? chestsByRoom(rec, hub) : [];
  };
  let put = 0;
  for (let go = 0; go < 3 && slotsInUse() > enough && !isCommandCancelled(); go++) {
    // As it is; then with the chests cleaned out; then with another one
    if (go === 1) {
      if (!(await needCare(chests()))) continue;
      await careForMineChests(chests, (what) => throwFrom(floor, what));
    }
    if (go === 2 && (keep.includes("chest") || (await putFloorChests(hub)).put === 0)) break;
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

async function empty(also: string[], enough: number, home: boolean): Promise<void> {
  // (and what a job is gathering: not thrown away, nor left in a chest down here)
  const keep = [...also, ...gathering];
  const before = slotsInUse();
  // Part-filled stacks of one item first: they may be all that fills it
  const merged = await mergeStacks();
  if (merged.ok && merged.value > 0) console.log(`Bag: put part-filled stacks together, ${merged.value} slot(s) free again.`);
  if (slotsInUse() <= enough) return done(before);
  const rec = mineRecord();
  const where = minePlace(bot.entity.position)?.where;
  const inMine = rec !== null && where === "in";
  if (inMine) {
    const here = floorHolding(rec, bot.entity.position);
    const from = here === null ? bot.entity.position : here.hub;
    const away = (f: MineFloor): number => f.hub.distanceTo(from);
    for (const floor of mineFloors(rec).filter((f) => away(f) <= NEAR_FLOOR).sort((a, b) => away(a) - away(b))) {
      if (isCommandCancelled()) return;
      const chests = chestsByRoom(rec, floor.hub);
      const thrownHere = here !== null && floor.hub.equals(here.hub) && toThrow(keep).length > 0;
      const missing = chestsMissing(floor.path, floor.level) > 0;
      if (!thrownHere && !missing && !chests.some(hasRoom) && !(await needCare(chests))) continue;
      console.log(`Mine: my bag is nearly full (${slotsInUse()} slots); emptying it on the ${floorName(floor.level, floor.path)}.`);
      const had = slotsInUse();
      // (its lava goes home, where it makes obsidian from it)
      await emptyAt(floor, [...keep, "lava_bucket"], enough);
      // (what it got rid of is worth the stop: not home as well for the last few)
      if (slotsInUse() <= (slotsInUse() < had ? Math.max(enough, NOT_HOME) : enough)) return done(before);
    }
  }
  if (!home || isCommandCancelled()) return done(before);
  // A mine with its own entrance: into its entrance house's chests, by its stairs' top
  const { ownEntrance, intoMineTop } = await import("./mine");
  if (rec && ownEntrance(rec)) {
    const { houseChestCells } = await import("../building/project");
    const top = new Vec3(rec.start.x, rec.start.y, rec.start.z);
    const chests = houseChestCells().filter((c) => c.distanceTo(top) <= ENTRANCE_CHESTS);
    if (chests.length > 0) {
      console.log(`Mine: my bag is nearly full (${slotsInUse()} slots); emptying it in my mine's entrance house.`);
      await upFromTheMine();
      if (!isCommandCancelled() && (await intoMineTop(rec)).ok) await putAwayAt(chests, keep);
      if (slotsInUse() <= enough || isCommandCancelled()) return done(before);
    }
  }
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
const nextLook = new Map<string, number>();
// Rooms where a table or furnace had no place to go (until it's restarted)
const leftBare = new Set<string>();

/** For the tests. */
export function resetMineBag(): void {
  nextLook.clear();
  leftBare.clear();
  busy = false;
}

/**
 * Its floors seen to, the top floor first, whichever stairs led to them: the
 * chests missing put in, and those with something to throw away or put
 * together cleaned out. A floor with no table, furnace or sign gets them. All
 * from what it carries and remembers: nothing to do, nowhere it goes.
 */
export async function seeToFloorChests(): Promise<void> {
  const first = mineRecord();
  if (!first) return;
  // Every room shares the same stairs until the mine changes.
  let stairs = allStairs(first);
  let savedAt = first.savedAt;
  // Every floor of its mine, the top ones first
  for (const { hub } of [...mineFloors(first)].reverse()) {
    const rec = mineRecord();
    if (!rec || isCommandCancelled()) return;
    // (by the newest record: putting a chest in writes it anew)
    const floor = mineFloors(rec).find((f) => f.hub.equals(hub));
    if (!floor) continue;
    const { path, level } = floor;
    const chests = (): KnownChest[] => chestsByRoom(mineRecord() ?? rec, hub, WHOLE_FLOOR);
    const missing = chestsMissing(path, level) > 0;
    const care = bot.inventory.emptySlotCount() > 1 && (await needCare(chests()));
    // A tidy room may still have intact ore from an earlier trip.
    const storedOre = bot.inventory.emptySlotCount() > 1 && chestsByRoom(rec, hub).some(c =>
      Object.entries(c.contents ?? {}).some(([name, n]) => n > 0 && oreProducts.has(name) && !gathering.has(name)));
    const sign = needsSign(floor);
    const bare = !leftBare.has(hub.toString()) && needsFurniture(floor);
    // (a room its stairs only passed through: dug out now, see mendFloor)
    const undug = roomUndug(floor);
    // (and its table or furnace standing in its way down: out of it)
    if (rec.savedAt !== savedAt) {
      stairs = allStairs(rec);
      savedAt = rec.savedAt;
    }
    const inTheWay = furnitureInStairs(floor, stairs);
    if ((!missing && !care && !storedOre && !sign && !bare && !undug && !inTheWay) || Date.now() < (nextLook.get(hub.toString()) ?? 0)) continue;
    nextLook.set(hub.toString(), Date.now() + AGAIN_MS);
    if (!(await goToRoom(level, undefined, path)).ok) continue;
    if (undug || inTheWay) await mendFloor(hub);
    if (isCommandCancelled()) return;
    if (bare) {
      // (its chests and sign with its table and furnace)
      if ((await furnishFloor(hub)) && !isCommandCancelled() && needsFurniture(floor)) leftBare.add(hub.toString());
    } else {
      const { put } = missing ? await putFloorChests(hub) : { put: 0 };
      if (put > 0) report(`Put ${put === 1 ? "a chest" : `${put} chests`} on the ${floorName(level, path)} of my mine.`);
      if (sign && !isCommandCancelled()) await putFloorSign(hub);
    }
    if (storedOre && !isCommandCancelled()) await smeltOnFloor([...gathering], [...oreProducts.keys()]);
    if (care && !isCommandCancelled()) await pathing.withRules({ digCost: 100 }, () => careForMineChests(chests, (what) => throwFrom(floor, what)));
  }
}
