// Path: src/skills/endgame/obsidianTrip.ts
// The obsidian for its Nether portal, from ruined portals (./ruins): a trip
// of its own, a long way from home.
// - It sets out in the morning, after a night in its bed. The evening before,
//   it goes to bed early for it.
// - It goes light: iron armour (its diamond armour stays in its chests), its
//   diamond pickaxe and sword, food, and a few things to get about with.
//   Everything else is put away first.
// - At a portal it empties the chest, then mines the obsidian it can get at
//   safely; what's still short is made from the lava there with its water.
// - Home, what it brought goes in its chests, and it takes back the gear it
//   left. Cut off by anything, it goes on from where it is.

import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import type { Block } from "prismarine-block";
import { bot } from "../../core/body";
import { Bucket, isGivenUp, type TaskSpec } from "../../core/arbiter";
import { catalog } from "../../core/catalog";
import { currentSignal, isCommandCancelled } from "../../core/commandContext";
import { daylight, workingTime } from "../../core/daylight";
import { forbiddenAt } from "../../core/forbidden";
import { loadChests } from "../../core/session";
import { isProtected } from "../../core/movements";
import { chatter, report } from "../../core/narrator";
import { overGround } from "../../core/overGround";
import { breakBlock, equipItem, goTo, unequipSlot, type EquipSlot } from "../../core/primitives";
import { describeFailure, fail, ok, wasStopped, type ActionResult } from "../../core/result";
import { holdAutoArmor, isArmorPiece, wearBestArmor, wornArmor } from "../../actions/armor";
import { goToKnown, longTripsWait } from "../../actions/goToKnown";
import { travelToResult } from "../../actions/movement";
import { canSee, type SightWorld } from "../../actions/sight";
import { gearKind, ownChestsWith, storedNear, storeItems, takeItems } from "../../actions/storage";
import { eatToHeal } from "../../actions/upkeep";
import { gameDay, note } from "../../planner/diary";
import { acquire } from "../acquire";
import { shelter, TIER, toolTier } from "../capabilities";
import { liveWorld } from "../world";
import { lookForRuins, ruinKey, ruinToGoTo, squareOf, usedUp, whereToLook, type Ruin } from "./ruins";
import { count, dimensionNow, endgame, noteEndgame } from "./state";

/** A portal's obsidian (without its corners). */
export const OBSIDIAN = 10;
const IRON: [string, EquipSlot][] = [["iron_helmet", "head"], ["iron_chestplate", "torso"], ["iron_leggings", "legs"], ["iron_boots", "feet"]];
const FOOD = 32;
// Cooked meat first, then bread
const MEALS = ["cooked_beef", "cooked_porkchop", "cooked_mutton", "cooked_chicken", "cooked_rabbit", "cooked_salmon", "cooked_cod", "bread"];
// Blocks to climb with
const BLOCKS = 64;
const CLIMB = ["cobblestone", "cobbled_deepslate"];
// What's worth taking out of a ruined portal's chest (what the game puts in them)
const LOOT = [
  "obsidian", "flint_and_steel", "flint", "fire_charge", "iron_nugget", "gold_nugget", "gold_ingot", "gold_block", "golden_apple", "enchanted_golden_apple", "golden_carrot", "glistering_melon_slice",
  "golden_sword", "golden_axe", "golden_hoe", "golden_shovel", "golden_pickaxe", "golden_helmet", "golden_chestplate", "golden_leggings", "golden_boots", "golden_horse_armor", "bell", "clock", "light_weighted_pressure_plate",
];

// It slept this long at least, and sets out this soon after
const SLEPT_MS = 3_000;
const UP_FOR_MS = 4 * 60_000;
const MORNING = 4_000; // ticks
// To bed for it once the bed lets it
const BEDTIME = [12_600, 22_500] as const;
const OUT_MS = 25 * 60_000; // then home, whatever it has
const REST_DAYS = 3; // game days after a trip that brought too little
const ENOUGH_HEALTH = 10; // under this it goes home
const FIT_HEALTH = 16; // to set out with
const LEG = 48;
const LEG_FAILS = 6;
const AT_RUIN = 28; // how far round a portal its things are
const REACH = 4.3;
const LAVA_POURS = 4;
// Its chests for its gear: this near, no deeper than this under its home, so many at a time
const CHESTS_NEAR = 96;
const CHESTS_DOWN = 10;
const CHESTS_A_GO = 6;
// Gear it can't get back yet: tried again after this, twice as long each time
const GEAR_AGAIN_MS = 2 * 60_000;
const GEAR_MOST_MS = 30 * 60_000;
// Given up this often (stuck, took too long), the trip is over
const GIVEN_UP = 2;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const trip = (): NonNullable<ReturnType<typeof endgame>["obsidianTrip"]> => endgame().obsidianTrip ?? {};
const home = (): { x: number; y: number; z: number } | null => shelter();
const here = (): Vec3 => bot.entity.position;

// --- When ---------------------------------------------------------------------------------

/** What it has of an item: carried, and in its own chests (the only ones it takes from), however far off. */
const have = (name: string): number => count(name) + storedNear(name);

/** The obsidian it's short of for its portal, with what its chests have. */
export const obsidianShort = (): number => Math.max(0, OBSIDIAN - have("obsidian"));

/** True when there's a portal to go to, or land to look for one in. */
function somewhereToGo(): boolean {
  const h = home();
  return h !== null && (ruinToGoTo(h, h) !== null || whereToLook(h, h, null) !== null);
}

/** How many meals it's short of for the trip. */
const mealsShort = (): number => Math.max(0, FOOD - MEALS.reduce((n, name) => n + have(name), 0));

/** Why its portal waits (its obsidian comes from this trip), or null. */
export const portalWaits = (): string | null =>
  !endgame().overworldPortal && obsidianShort() > 0 && dimensionNow() === "overworld" && somewhereToGo()
    ? `it waits for ${obsidianShort()} more obsidian, from my trip to the ruined portals: I set out in the morning, after a night's sleep${mealsShort() > 0 ? `, once I have ${mealsShort()} more cooked meat or bread` : ""}`
    : null;

/** True when it wants to make the trip, the portal being what comes next (`next`). */
function wanted(next: boolean): boolean {
  return next && portalWaits() !== null && mealsShort() === 0 && toolTier("pickaxe") >= TIER.diamond && toolTier("sword") >= TIER.diamond && gameDay() >= (trip().notBefore ?? 0);
}

let sleptAt = 0;
let upAt = 0;
let gearAfter = 0;
let gearWait = GEAR_AGAIN_MS;

/** Watches when it sleeps and wakes up (a new connection). */
export function watchItsSleep(): void {
  sleptAt = upAt = 0;
  gearAfter = 0;
  gearWait = GEAR_AGAIN_MS;
  holdAutoArmor(0);
  bot.on("sleep", () => void (sleptAt = Date.now()));
  bot.on("wake", () => {
    if (sleptAt > 0 && Date.now() - sleptAt >= SLEPT_MS) upAt = Date.now();
    sleptAt = 0;
  });
  bot.on("death", () => {
    // Its things come first (actions/recovery); the next trip is another day's
    if (trip().out !== undefined) void noteTrip({ out: undefined, givenUp: undefined, notBefore: gameDay() + REST_DAYS });
  });
}

const noteTrip = (patch: Partial<ReturnType<typeof trip>>): Promise<void> => noteEndgame({ obsidianTrip: { ...trip(), ...patch } });
const timeOfDay = (): number => bot.time?.timeOfDay ?? 0;
const justUp = (): boolean => upAt > 0 && Date.now() - upAt < UP_FOR_MS && daylight() && (timeOfDay() < MORNING || timeOfDay() >= 23_000);

/**
 * The next thing to do for the trip, as a task: the trip itself, the early
 * night before it, or getting back the gear it left. Null when there's none.
 * `next`: its portal is what comes next in its own life, and nothing it's
 * building comes first. `free`: no work of its own is on (its gear waits for
 * that). `on`: it lives its own life.
 */
export function obsidianTripTask(next: boolean, free: boolean, on: () => boolean): TaskSpec | null {
  if (!bot.entity || dimensionNow() !== "overworld" || !home()) return null;
  if (trip().out !== undefined) return tripTask(on);
  if (Object.keys(trip().left ?? {}).length > 0) return free && Date.now() >= gearAfter ? gearTask(on) : null;
  if (!wanted(next)) return null;
  if (justUp()) return tripTask(on);
  // (one try a day: a bed it can't get to mustn't take its whole night)
  return !bot.isSleeping && trip().bedOn !== gameDay() && timeOfDay() >= BEDTIME[0] && timeOfDay() < BEDTIME[1] ? earlyNight(on) : null;
}

const NAMES = { night: "an early night before my trip", gear: "taking back the gear I left for my trip", trip: "my trip to the ruined portals" };
/** True for one of these tasks: part of its own life, ended by "stay with me". */
export const isTripTask = (name: string): boolean => Object.values(NAMES).includes(name);

// These come before its own work, and cut in on it; orders come first
const base = { bucket: Bucket.Upkeep };

function earlyNight(on: () => boolean): TaskSpec {
  return {
    ...base,
    name: NAMES.night,
    watchProgress: false,
    maxMs: 15 * 60_000,
    resume: () => (!daylight() && on() ? earlyNight(on) : null),
    run: async () => {
      await noteTrip({ bedOn: gameDay() });
      chatter("I'm off to bed: in the morning I go to look for ruined portals, for their obsidian.", "trip");
      const { sleepTillMorning } = await import("../../commands/Sleep");
      await sleepTillMorning();
    },
  };
}

function gearTask(on: () => boolean): TaskSpec {
  return {
    bucket: Bucket.Self,
    name: NAMES.gear,
    resume: () => (on() && Object.keys(trip().left ?? {}).length > 0 ? gearTask(on) : null),
    run: async () => {
      const before = Object.keys(trip().left ?? {}).length;
      gearAfter = Date.now() + gearWait;
      const back = await takeGearBack();
      if (isCommandCancelled()) return;
      const better = back || Object.keys(trip().left ?? {}).length < before;
      gearWait = better ? GEAR_AGAIN_MS : Math.min(GEAR_MOST_MS, 2 * gearWait);
      gearAfter = Date.now() + gearWait;
    },
  };
}

function tripTask(on: () => boolean): TaskSpec {
  let signal: AbortSignal | undefined;
  return {
    ...base,
    name: NAMES.trip,
    maxMs: 60 * 60_000,
    resume: () => (on() && trip().out !== undefined ? tripTask(on) : null),
    // Given up (stuck, took too long) again and again: it's over, and its
    // gear comes back as its own job
    onEnd: () => {
      if (trip().out === undefined || !isGivenUp(String(signal?.reason ?? ""))) return;
      const givenUp = (trip().givenUp ?? 0) + 1;
      if (givenUp < GIVEN_UP) return void noteTrip({ givenUp });
      console.log(`Trip: given up ${givenUp} times; it's over.`);
      void noteTrip({ out: undefined, givenUp: undefined, notBefore: gameDay() + REST_DAYS });
    },
    run: async () => {
      signal = currentSignal();
      if (trip().out === undefined) {
        upAt = 0; // one go a morning
        let packed: ActionResult;
        try {
          packed = await pack();
        } finally {
          holdAutoArmor(0);
        }
        if (!packed.ok) {
          if (wasStopped(packed) || isCommandCancelled()) return;
          console.log(`Trip: not today (${describeFailure(packed)}).`);
          await note(`Didn't set out for the ruined portals: ${describeFailure(packed)}.`);
          await noteTrip({ notBefore: gameDay() + 1 });
          return void (await takeGearBack());
        }
        await noteTrip({ out: Date.now(), givenUp: undefined });
        report(`I'm off to the ruined portals for ${obsidianShort()} obsidian. My diamond armour and the rest stay in my chests.`);
        await note("Set out for the ruined portals, for obsidian.");
      }
      await overGround(getIt);
      if (isCommandCancelled()) return;
      await comeBack();
    },
  };
}

// --- Packing ------------------------------------------------------------------------------

/** Takes `n` of an item out of its own chests, from one after another; how much it got. */
export async function fromMyChests(name: string, n: number): Promise<number> {
  const before = count(name);
  for (let got = -1; n > count(name) - before && count(name) - before > got && storedNear(name) > 0 && !isCommandCancelled(); ) {
    got = count(name) - before;
    await takeItems([{ name, count: n - got }], true, undefined, Infinity);
  }
  return count(name) - before;
}

/** Its light gear on, and everything else in its chests. What it leaves of its gear is written down first. */
async function pack(): Promise<ActionResult> {
  const { comeHome } = await import("../choreTurns");
  const back = await comeHome();
  if (!back.ok) return back;
  for (let i = 0; i < 60 && bot.health < FIT_HEALTH && !isCommandCancelled(); i++) {
    if (bot.food < 20) await eatToHeal();
    await sleep(2_000);
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (bot.health < FIT_HEALTH || longTripsWait()) return fail("refused", "I'm not fit for a long trip");
  // Room for what it takes out
  await storeItems("unload", [], [], myChestsHere());
  if (isCommandCancelled()) return fail("aborted", "stopped");

  for (const [piece] of IRON) {
    if (count(piece) > 0 || wornArmor().includes(piece)) continue;
    if ((await fromMyChests(piece, 1)) === 0) {
      const made = await acquire(piece, 1, liveWorld);
      if (!made.ok) return made;
    }
  }
  const food = (): number => count(...MEALS);
  for (const name of MEALS) {
    if (food() >= FOOD || isCommandCancelled()) break;
    await fromMyChests(name, FOOD - food());
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (food() < FOOD) return fail("missing_items", `only ${food()} of ${FOOD} meals`);
  for (const [name, n] of [["shield", 1], ["water_bucket", 1], ["cobblestone", BLOCKS - count(...CLIMB)]] as const) {
    if (n <= 0 || count(name) > 0 || (name === "shield" && bot.inventory.slots[45]?.name === "shield")) continue;
    await fromMyChests(name, n);
  }
  const boat = (): string | undefined => bot.inventory.items().find((i) => /_boat$/.test(i.name) && !i.name.includes("chest"))?.name;
  const stored = boat() ? undefined : Object.keys(bot.registry.itemsByName).find((n) => /_boat$/.test(n) && !n.includes("chest") && storedNear(n) > 0);
  if (stored) await fromMyChests(stored, 1);
  if (isCommandCancelled()) return fail("aborted", "stopped");

  // What goes along
  const keep = new Map<string, number>([["diamond_pickaxe", 1], ["diamond_sword", 1], ["shield", 1], ["water_bucket", 1]]);
  const rest = boat();
  if (rest) keep.set(rest, 1);
  const some = (names: string[], n: number): void => {
    for (const name of names) {
      const take = Math.min(count(name), n);
      if (take > 0) keep.set(name, take);
      n -= take;
    }
  };
  some(MEALS, FOOD);
  some(CLIMB, BLOCKS);

  // Iron on, diamond off (the armour it carries goes on by itself: not now)
  holdAutoArmor(10 * 60_000);
  for (const [piece, slot] of IRON) {
    if (wornArmor().includes(piece)) continue;
    const off = wornArmor().find((w) => w.endsWith(piece.slice(piece.indexOf("_"))));
    if (off) {
      const bare = await unequipSlot(slot);
      if (!bare.ok) return bare;
    }
    const on = await equipItem(piece, slot);
    if (!on.ok) return on;
  }

  // Everything else away. Its gear is written down first: what's left there comes back after the trip
  const all = new Map<string, number>();
  for (const i of bot.inventory.items()) all.set(i.name, (all.get(i.name) ?? 0) + i.count);
  const put = [...all].map(([name, n]) => ({ name, count: n - (keep.get(name) ?? 0) })).filter((w) => w.count > 0);
  const left = { ...trip().left };
  for (const w of put) if (isGear(w.name)) left[w.name] = (left[w.name] ?? 0) + w.count;
  // (both halves of a double one: what's in it may be in either, with the other gone)
  const halves = new Map(loadChests().map((c) => [`${c.x},${c.y},${c.z}`, c.half]));
  const chests = [...(trip().chests ?? []), ...myChestsHere().flatMap(({ x, y, z }) => [{ x, y, z }, ...(halves.get(`${x},${y},${z}`) ? [halves.get(`${x},${y},${z}`)!] : [])])].map(({ x, y, z }) => ({ x, y, z }));
  if (chests.length === 0) return fail("not_found", "I have no chest of my own here");
  await noteTrip({ left, chests: chests.filter((c, i) => chests.findIndex((d) => d.x === c.x && d.y === c.y && d.z === c.z) === i) });
  await putInMine(put);
  if (isCommandCancelled()) return fail("aborted", "stopped");
  const precious = bot.inventory.items().find((i) => /^(diamond|netherite)/.test(i.name) && !keep.has(i.name));
  if (precious) return fail("full", `there's no room in my chests for my ${precious.name.replace(/_/g, " ")}`);
  const bare = IRON.find(([piece]) => !wornArmor().includes(piece));
  if (bare) return fail("missing_items", `I'm not wearing my ${bare[0].replace(/_/g, " ")}`);
  if (count("diamond_pickaxe") === 0 || count("diamond_sword") === 0) return fail("no_tool", "I don't have my diamond pickaxe and sword on me");
  console.log(`Trip: packed ${bot.inventory.items().map((i) => `${i.count} ${i.name}`).join(", ")}; wearing ${wornArmor().join(", ")}; left ${Object.entries(left).map(([n, k]) => `${k} ${n}`).join(", ") || "no gear"}.`);
  return ok();
}

/** What it works with every day (materials come out of its chests when they're wanted). */
const isGear = (name: string): boolean => gearKind(name) !== null || isArmorPiece(name) || /^(torch|arrow|crafting_table|bucket|.*_bed)$/.test(name);

/**
 * Its own chests near here, the nearest first (none down its mine). Its gear
 * only ever goes in these: they're the ones it takes from.
 */
function myChestsHere(): Vec3[] {
  const h = home();
  return ownChestsWith(() => true)
    .map((c) => new Vec3(c.x, c.y, c.z))
    .filter((c) => c.distanceTo(here()) <= CHESTS_NEAR && (!h || c.y >= h.y - CHESTS_DOWN))
    .sort((a, b) => a.distanceTo(here()) - b.distanceTo(here()));
}

/** Puts these away in its own chests, as many as it takes. */
async function putInMine(what: { name: string; count: number | null }[]): Promise<void> {
  const chests = myChestsHere();
  for (let i = 0; i < chests.length && !isCommandCancelled(); i += CHESTS_A_GO) {
    const put = await storeItems("items", what, [], chests.slice(i, i + CHESTS_A_GO));
    if (put && put.leftOver.size === 0) return;
    // (what's left of each, counted again for the next chests)
    for (const w of what) if (w.count !== null) w.count = Math.max(0, w.count - (put?.stored.get(w.name) ?? 0));
  }
}

/**
 * The gear it left back out of the chests it went in, and its best armour on.
 * Each piece stays written down until it's back, or every one of those
 * chests has been looked in and hasn't got it: what it remembers of them
 * proves nothing. True when none of it is left there.
 */
async function takeGearBack(): Promise<boolean> {
  const started = { ...trip().left };
  // (those it remembers having it first)
  const likely = ownChestsWith((has) => Object.keys(started).some((name) => (has[name] ?? 0) > 0)).map((c) => `${c.x},${c.y},${c.z}`);
  const rank = (c: Vec3): number => (likely.includes(`${c.x},${c.y},${c.z}`) ? 0 : 1);
  const chests = (trip().chests ?? []).map((c) => new Vec3(c.x, c.y, c.z)).sort((a, b) => rank(a) - rank(b));
  // Room for it
  if (Object.keys(started).length > 0 && bot.inventory.emptySlotCount() < Object.keys(started).length + 1) {
    await storeItems("unload", [], Object.keys(started), myChestsHere());
    if (isCommandCancelled()) return false;
  }
  holdAutoArmor(10 * 60_000); // (what it puts on isn't counted as carried)
  let allSeen = true;
  try {
    for (const at of chests) {
      const want = Object.entries(trip().left ?? {}).map(([name, count]) => ({ name, count }));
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
      const left = { ...trip().left };
      for (const [name, n] of got?.taken ?? []) {
        if (left[name] === undefined) continue;
        left[name]! -= n;
        if (left[name]! <= 0) delete left[name];
      }
      await noteTrip({ left });
    }
  } finally {
    holdAutoArmor(0);
  }
  if (isCommandCancelled()) return false;
  await wearBestArmor();
  const still = Object.keys(trip().left ?? {});
  if (still.length > 0 && !allSeen) {
    console.log(`Trip: not back yet: ${still.join(", ")} (some of those chests I couldn't get to or open, or my bag is full).`);
    return false;
  }
  // (put away but never reached the chest, or taken out by someone)
  if (still.length > 0) console.log(`Trip: ${still.join(", ")} isn't in any chest I put my gear in.`);
  if (Object.keys(started).length > 0) console.log("Trip: I have my gear back.");
  await noteTrip({ left: undefined, chests: undefined });
  // The iron armour it wore goes away again
  const iron = IRON.filter(([piece]) => count(piece) > 0).map(([name]) => ({ name, count: null }));
  if (iron.length > 0 && !isCommandCancelled()) await putInMine(iron);
  return true;
}

// --- Out there ----------------------------------------------------------------------------

const fit = (): boolean => !isCommandCancelled() && bot.entity !== undefined && bot.health >= ENOUGH_HEALTH && bot.food > 6 && workingTime();
const goOn = (): boolean => fit() && Date.now() - (trip().out ?? 0) < OUT_MS;

/** To a portal it knows, or on over the land till it sees one, until it has all it's short of. */
async function getIt(): Promise<void> {
  const h = home();
  if (!h) return;
  const seen = new Set<string>();
  const skipped = new Set<string>(); // couldn't get there this time
  let square: string | null = null;
  for (let fails = 0; goOn() && obsidianShort() > 0 && fails < LEG_FAILS; ) {
    await lookForRuins(seen);
    if (!goOn()) return;
    const ruin = ruinToGoTo(here(), h, skipped);
    if (ruin) {
      const there = await travelToResult(() => ({ x: ruin.x, y: null, z: ruin.z }), { range: 8 });
      if (wasStopped(there) || !goOn()) return;
      if (!there.ok) {
        // Left for this trip, not for good
        console.log(`Trip: couldn't get to the portal at ${ruin.x}, ${ruin.z} (${describeFailure(there)}).`);
        skipped.add(ruinKey(ruin));
        continue;
      }
      await workAt(ruin);
      // (cut short, there may be more to get there)
      if (!goOn()) return;
      if (obsidianShort() > 0) await usedUp(ruin);
      skipped.add(ruinKey(ruin));
      continue;
    }
    const next = whereToLook(here(), h, square, skipped);
    if (!next) return console.log("Trip: I've looked everywhere I go.");
    square = squareOf(next.at);
    // A stretch of the way, then another look round
    const d = Math.hypot(next.at.x - here().x, next.at.z - here().z);
    const step = Math.min(1, LEG / Math.max(1, d));
    const to = { x: here().x + (next.at.x - here().x) * step, y: null, z: here().z + (next.at.z - here().z) * step };
    const walked = await travelToResult(() => to, { range: 6 });
    if (wasStopped(walked)) return;
    if (walked.ok && d > LEG) {
      fails = 0;
      continue;
    }
    // Got to its middle and still can't see all of it, or can't get there: on to the next
    skipped.add(next.key);
    if (!walked.ok) fails++;
  }
}

const blocksNear = (name: string, at: Vec3, range: number): Vec3[] => {
  const id = bot.registry.blocksByName[name]?.id;
  return id === undefined ? [] : bot.findBlocks({ matching: id, point: at, maxDistance: range, count: 64 });
};

/** Its chest, then its obsidian, then more made from its lava. */
async function workAt(ruin: Ruin): Promise<void> {
  const at = new Vec3(ruin.x, ruin.y, ruin.z);
  if (blocksNear("nether_portal", at, AT_RUIN).length > 0) return console.log(`Trip: the portal at ${ruin.x}, ${ruin.z} is lit: someone uses it, so I leave it alone.`);
  const had = have("obsidian");
  console.log(`Trip: at the portal at ${ruin.x}, ${ruin.y}, ${ruin.z}: ${blocksNear("obsidian", at, AT_RUIN).length} obsidian, ${blocksNear("lava", at, AT_RUIN).length} lava.`);
  for (const p of blocksNear("chest", at, AT_RUIN)) {
    const chest = bot.blockAt(p);
    if (!goOn()) return;
    if (!chest || forbiddenAt(p) || isProtected(p)) continue;
    const got = await takeItems(LOOT.map((name) => ({ name, count: null })), false, chest);
    const what = [...(got?.taken ?? [])].map(([name, n]) => `${n} ${name.replace(/_/g, " ")}`);
    console.log(`Trip: the chest at ${p}: ${what.join(", ") || (got?.problem ?? "nothing I want")}.`);
  }
  const left = new Set<string>();
  await mineObsidian(at, left);
  const { obsidianFromLava } = await import("./portal");
  for (let pour = 0; pour < LAVA_POURS && goOn() && obsidianShort() > 0 && count("water_bucket") > 0; pour++) {
    if (blocksNear("lava", at, AT_RUIN).length === 0 || !(await obsidianFromLava())) break;
    left.clear(); // (what stood by lava may be free now)
    await mineObsidian(at, left);
  }
  const { takeDownScaffolding } = await import("../../actions/scaffolding");
  if (!isCommandCancelled()) await takeDownScaffolding(true);
  const got = have("obsidian") - had;
  console.log(`Trip: ${got} obsidian from there; ${obsidianShort()} still short.`);
  if (got > 0) await note(`Got ${got} obsidian at a ruined portal at ${ruin.x}, ${ruin.z}.`);
}

/** Mines what it can get at safely round `at`, as much as it's short of. What it can't goes in `left`. */
async function mineObsidian(at: Vec3, left: Set<string>): Promise<void> {
  const { pickupNearbyItems } = await import("../../actions/pickup");
  while (goOn() && obsidianShort() > 0) {
    const found = blocksNear("obsidian", at, AT_RUIN).filter((p) => !left.has(p.toString()) && !forbiddenAt(p) && !isProtected(p) && fallsSafely(p));
    const next = found.sort((a, b) => a.distanceTo(here()) - b.distanceTo(here()))[0];
    if (!next) return;
    left.add(next.toString());
    const stand = standFor(next);
    if (stand) {
      const there = await goTo(new pf.goals.GoalBlock(stand.x, stand.y, stand.z));
      if (wasStopped(there)) return;
      if (!there.ok) continue;
    } else if (!(await climbTo(next))) continue;
    const broken = await breakBlock(next);
    if (wasStopped(broken)) return;
    if (broken.ok) await pickupNearbyItems(bot, 6);
    else console.log(`Trip: the obsidian at ${next} stays (${describeFailure(broken)}).`);
  }
}

const isOpen = (b: Block | null): boolean => b !== null && b.boundingBox === "empty" && !/^(lava|water|fire|soul_fire)$/.test(b.name);
/** Ground to stand on: solid, and no magma (it burns). */
const isGround = (b: Block | null): boolean => b !== null && b.boundingBox === "block" && b.name !== "magma_block";

/** True when what's broken at `p` lands on something solid, never in lava. */
export function fallsSafely(p: Vec3, look: (p: Vec3) => Block | null = (c) => bot.blockAt(c)): boolean {
  for (let d = 1; d <= 12; d++) {
    const b = look(p.offset(0, -d, 0));
    if (!b || b.name === "lava") return false;
    if (b.boundingBox === "block") return true;
  }
  return false;
}

/** No lava at its feet's level, over them or under them, within `r` of `p`. */
function noLavaBy(p: Vec3, r: number): boolean {
  for (let dx = -r; dx <= r; dx++) for (let dz = -r; dz <= r; dz++) for (let dy = -1; dy <= 2; dy++) if (bot.blockAt(p.offset(dx, dy, dz))?.name === "lava") return false;
  return true;
}

/** The nearest spot to mine `p` from: on good ground with no lava beside it, in reach and in sight, and not on it. */
export function standFor(p: Vec3): Vec3 | null {
  const block = bot.blockAt(p);
  if (!block) return null;
  const spots: Vec3[] = [];
  for (let dx = -4; dx <= 4; dx++) for (let dz = -4; dz <= 4; dz++) for (let dy = -5; dy <= 2; dy++) {
    const c = p.offset(dx, dy, dz);
    if (c.offset(0, -1, 0).equals(p) || !isOpen(bot.blockAt(c)) || !isOpen(bot.blockAt(c.offset(0, 1, 0))) || !isGround(bot.blockAt(c.offset(0, -1, 0)))) continue;
    const eyes = c.offset(0.5, 1.62, 0.5);
    if (eyes.distanceTo(p.offset(0.5, 0.5, 0.5)) > REACH || !noLavaBy(c, 1) || !canSee(bot.world as unknown as SightWorld, eyes, block, REACH + 1)) continue;
    spots.push(c);
  }
  return spots.sort((a, b) => a.distanceTo(here()) - b.distanceTo(here()))[0] ?? null;
}

/** Up to one too high to reach, on its own blocks, with no lava anywhere near the foot of the climb. */
async function climbTo(p: Vec3): Promise<boolean> {
  let foot = p;
  while (p.y - foot.y < 12 && bot.blockAt(foot.offset(0, -1, 0))?.boundingBox !== "block") foot = foot.offset(0, -1, 0);
  if (count(...CLIMB) < 8 || !noLavaBy(foot, 4) || !noLavaBy(p, 3)) return false;
  const { pathing } = await import("../../core/plugins");
  const there = await pathing.withRules({ allow1by1towers: true }, () => goTo(new pf.goals.GoalNear(p.x, p.y, p.z, 3)));
  const { withinReach } = await import("../../core/primitives");
  return there.ok && withinReach(p);
}

// --- Home ---------------------------------------------------------------------------------

/** Home over the ground, what it brought in its chests, and its gear back. */
async function comeBack(): Promise<void> {
  const h = home();
  const short = obsidianShort();
  console.log(`Trip: going home with ${count("obsidian")} obsidian (${short} still short; health ${Math.round(bot.health)}, food ${bot.food}, out ${Math.round((Date.now() - (trip().out ?? Date.now())) / 60_000)} min).`);
  if (h) {
    const far = Math.hypot(h.x - here().x, h.z - here().z) > LEG;
    if (far) await overGround(() => travelToResult(() => ({ x: h.x, y: h.y, z: h.z }), { range: 6 }));
    if (isCommandCancelled()) return;
  }
  const { enterShelter } = await import("../../actions/building");
  const inside = await enterShelter();
  if (isCommandCancelled()) return;
  // The trip is over here, home or not: from now on it's ordinary work, and its gear still comes back
  await noteTrip({ out: undefined, givenUp: undefined, ...(short > 0 ? { notBefore: gameDay() + REST_DAYS } : {}) });
  const got = `${OBSIDIAN - short} of ${OBSIDIAN} obsidian`;
  report(inside.ok ? `I'm back from the ruined portals: I have ${got} for my portal now.` : `I have ${got} for my portal now, but I couldn't get home (${describeFailure(inside)}).`);
  await note(`Back from the ruined portals, with ${got} for my portal.`);
  if (!inside.ok) return;
  const loot = bot.inventory.items().filter((i) => LOOT.includes(i.name) && !catalog().isFood(i.name));
  if (loot.length > 0) await putInMine([...new Set(loot.map((i) => i.name))].map((name) => ({ name, count: null })));
  if (!isCommandCancelled()) await takeGearBack();
}
