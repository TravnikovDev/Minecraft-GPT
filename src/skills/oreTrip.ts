// Path: src/skills/oreTrip.ts
// Its trips to find out what ore there is outside: coal, iron, emeralds,
// gold, whatever shows, all on one trip (skills/oreSpots).
// - They're for its first days in a world, while it has little: it sets out
//   in the morning, once its first day's work is done, with a stone pickaxe
//   and sword or better and its meals, when it has under two stacks of iron or
//   coal. Once a game day at most, and never with a house begun or around a
//   trip to the ruined portals.
// - They don't cut in on its own work: one waits for what it's doing, and
//   only goes before its plan's next step (skills/curriculum).
// - It goes light (skills/tripGear): its best pickaxes and sword, food, blocks
//   to climb with, and iron armour, a shield, a boat and a water bucket if it
//   has them. What its pickaxe can't mine is kept in mind for later.
// - It's back by the evening: the further off it is, the sooner it turns
//   back. Hurt, short of food, attacked at night or with its bag nearly full,
//   it goes home too.
// - Each trip goes on round its home from where the last one got to, then
//   further out. Cut off by anything, it goes on from where it is.

import { Vec3 } from "vec3";
import { STOP_COLLECTING } from "../core/limits";
import { bot } from "../core/body";
import { Bucket, isGivenUp, type TaskSpec } from "../core/arbiter";
import { bagNearlyFull } from "../core/bag";
import { catalog } from "../core/catalog";
import { currentSignal, isCommandCancelled } from "../core/commandContext";
import { daylight, workingTime } from "../core/daylight";
import { report } from "../core/narrator";
import { overGround } from "../core/overGround";
import { isAnyReflexActive } from "../core/reflexes";
import { describeFailure, fail, ok, wasStopped, type ActionResult } from "../core/result";
import { holdAutoArmor, wornArmor } from "../actions/armor";
import { longTripsWait } from "../actions/goToKnown";
import { travelToResult } from "../actions/movement";
import { storedOwn, storeItems } from "../actions/storage";
import { eatToHeal } from "../actions/upkeep";
import { getMemory, updateMemory } from "../managers/persistenceManager";
import { holdPosition } from "../managers/stuckWatch";
import { gameDay, note } from "../planner/diary";
import { hasBadOmen } from "./badOmen";
import { acquire } from "./acquire";
import { onMyStands } from "./armorStands";
import { shelter, TIER, toolTier } from "./capabilities";
import { count, dimensionNow } from "./endgame/state";
import { armorPiecesNow, reachedAt } from "./milestones";
import { oreCapped } from "./oreCaps";
import { carriedItems, flat, gained, outside, searchForOre, stopsRound } from "./oreSpots";
import { boatAlong, CLIMB, doorAlong, fromMyChests, gearIsLeft, IRON, keepSome, leaveTheRest, MEALS, myChestsHere, putInMine, takeGearBack, wearIron } from "./tripGear";
import { liveWorld, SOURCES } from "./world";

// What a block of each is worth to it: the best come first
const WORTH: Record<string, number> = { diamond: 40, emerald: 15, gold: 8, iron: 5, lapis: 2, redstone: 2, copper: 1, coal: 1 };
// What each is owned as, and how much of it is enough (none said: no limit
// but skills/oreCaps)
const OWNED_AS: Record<string, string[]> = {
  iron: ["raw_iron", "iron_ingot"],
  coal: ["coal", "charcoal"],
  lapis: ["lapis_lazuli"],
  redstone: ["redstone"],
};
// Under this much of either (two stacks), it sets out
const SHORT_OF: Record<string, number> = { iron: 128, coal: 128 };
// A trip that brings less than this of each was a poor one: some days' rest,
// and further out. Each more in a row, twice as long: there's little left
// out there
const POOR: Record<string, number> = { iron: 16, coal: 32 };
const REST_DAYS = 3;
const MOST_REST_DAYS = 12;

// What goes along
const TOOLS_ALONG = ["pickaxe", "sword"] as const;
const MEALS_ALONG = 16;
const BLOCKS = 128;
const PICKAXES = 2;
// Not without these in iron, if it wears them as good or better now (its
// diamond armour stays home)
const BODY = ["iron_chestplate", "iron_leggings"];

// How far round its home it looks, trip after trip, and never further off than this
const RINGS = [96, 192, 272];
const FURTHEST = 300;
const CLIMB_UP = 8;

// It sets out by this time of the day, and is home by this one (in ticks; a
// day's light is 12,000 of them, 10 minutes)
const DAWN = 23_000;
const MORNING = 4_000;
const EVENING = 12_000;
// It covers this much ground in a second on the way (measured on a trip), and
// allows this much for what gets in its way home
const BLOCKS_A_SECOND = 2.8;
const SPARE_SECONDS = 90;
const TICKS = 20;
const OUT_MS = 12 * 60_000; // whatever the time of day says
const ENOUGH_HEALTH = 12; // under this it goes home
const FIT_HEALTH = 16; // to set out with
const HUNGRY = 6;
const LEG = 48;
// Given up this often (stuck, took too long), the trip is over
const GIVEN_UP = 2;

type Trip = NonNullable<ReturnType<typeof getMemory>["oreTrip"]>;
const trip = (): Trip => getMemory().oreTrip ?? {};
const noteTrip = (patch: Partial<Trip>): Promise<void> => updateMemory({ oreTrip: { ...trip(), ...patch } });
const here = (): Vec3 => bot.entity.position;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// --- How much, and when (pure) ---------------------------------------------------------

/** How much one block of an ore is worth now, with `owned` of it: nothing once there's enough. Pure. */
export function worthOf(kind: string, owned: number): number {
  return owned >= (STOP_COLLECTING.oreTrips[kind] ?? Infinity) ? 0 : (WORTH[kind] ?? 0);
}

/** The time of day counted on from dawn (just before 0). Pure. */
export const sinceDawn = (timeOfDay: number): number => (timeOfDay >= DAWN ? timeOfDay - 24_000 : timeOfDay);

/** True when it can walk `blocks` more from now (`timeOfDay`), all the way home included, and be there by the evening. Pure. */
export function homeInTime(timeOfDay: number, blocks: number): boolean {
  return sinceDawn(timeOfDay) + TICKS * (blocks / BLOCKS_A_SECOND + SPARE_SECONDS) < EVENING;
}

/** How many game days it rests after this many poor trips in a row. Pure. */
export const restDays = (poor: number): number => Math.min(MOST_REST_DAYS, REST_DAYS * 2 ** Math.max(0, poor - 1));

/** Where its next trip goes on round its home from, after this stop: round the next ring once it's been all round. Pure. */
export function afterStop(ring: number, stop: number, stops: number): { ring: number; stop: number } {
  return stop + 1 < stops ? { ring, stop: stop + 1 } : { ring: (ring + 1) % RINGS.length, stop: 0 };
}

// --- When -------------------------------------------------------------------------------

/** How much it has of an ore: carried, and in its own chests. */
const owned = (kind: string): number => (OWNED_AS[kind] ?? []).reduce((n, item) => n + count(item) + storedOwn(item), 0);
const worth = (kind: string): number => (oreCapped(`${kind}_ore`) ? 0 : worthOf(kind, owned(kind)));
const shortOf = (): string[] => Object.entries(SHORT_OF).flatMap(([kind, n]) => (owned(kind) < n ? [kind] : []));
const timeOfDay = (): number => bot.time?.timeOfDay ?? 0;
const morning = (): boolean => daylight() && sinceDawn(timeOfDay()) < MORNING;
const hasShield = (): boolean => bot.inventory.slots[45]?.name === "shield" || count("shield") > 0;

/** Body and leg armour it wears iron or better of now. */
function bodyArmour(): string[] {
  const c = catalog();
  return BODY.filter((piece) => wornArmor().some((w) => c.armorSlot(w) === c.armorSlot(piece) && c.armorTier(w) >= c.armorTier(piece)));
}

// Packing can craft from stock but cannot mine the iron it is setting out for.
// Check before leaving the mine. A first trip without armour still needs none.
function canPackArmour(): boolean {
  const missing = bodyArmour().filter((piece) =>
    !wornArmor().includes(piece) && !count(piece) && !storedOwn(piece) && !onMyStands(piece));
  if (!missing.length) return true;
  const stock = (name: string) => count(name) + storedOwn(name);
  const ingots = stock("iron_ingot") + 9 * stock("iron_block") + Math.floor(stock("iron_nugget") / 9);
  return armorPiecesNow(ingots, (piece) => !missing.includes(piece)).length === missing.length;
}

/** True with what such a trip takes: a stone pickaxe and sword or better. */
const equipped = (): boolean => TOOLS_ALONG.every((kind) => toolTier(kind) >= TIER.stone);
/** Meals it has, on it and in its chests: enough for a trip is known before it goes home to pack. */
const mealsOwned = (): number => MEALS.reduce((n, name) => n + count(name) + storedOwn(name), 0);

const wanted = (): boolean =>
  !hasBadOmen() &&
  !bot.isSleeping && morning() && trip().day !== gameDay() && gameDay() >= (trip().notBefore ?? 0) && !gearIsLeft() && workingTime() && !longTripsWait() && bot.health >= FIT_HEALTH && reachedAt()["tier1"] !== undefined && equipped() && mealsOwned() >= MEALS_ALONG && shortOf().length > 0 && canPackArmour();

/** A death ends its trip: its things come first (actions/recovery). Called for each new connection. */
export function watchOreTrips(): void {
  bot.on("death", () => {
    if (trip().out !== undefined) void noteTrip({ out: undefined, givenUp: undefined, had: undefined });
  });
}

/** The trip it's out on, as a task; null when there's none. `on`: it lives its own life. */
export const oreTripOn = (on: () => boolean): TaskSpec | null => (bot.entity && trip().out !== undefined && dimensionNow() === "overworld" && shelter() ? tripTask(on) : null);

/** A new trip, as a task, when it's time for one. */
export const newOreTrip = (on: () => boolean): TaskSpec | null => (bot.entity && trip().out === undefined && dimensionNow() === "overworld" && shelter() && wanted() ? tripTask(on) : null);

const NAME = "my trip for ore outside";
/** True for this task: part of its own life, ended by "stay with me". */
export const isOreTrip = (name: string): boolean => name === NAME;

function tripTask(on: () => boolean): TaskSpec {
  let signal: AbortSignal | undefined;
  return {
    // It comes before its own work, and cuts in on it; orders come first
    bucket: Bucket.Upkeep,
    name: NAME,
    maxMs: 25 * 60_000,
    resume: () => (on() && trip().out !== undefined ? tripTask(on) : null),
    // Given up (stuck, took too long) again and again: it's over, and its
    // gear comes back as its own job
    onEnd: () => {
      if (trip().out === undefined || !isGivenUp(String(signal?.reason ?? ""))) return;
      const givenUp = (trip().givenUp ?? 0) + 1;
      if (givenUp < GIVEN_UP) return void noteTrip({ givenUp });
      console.log(`Ore trip: given up ${givenUp} times; it's over.`);
      void noteTrip({ out: undefined, givenUp: undefined, had: undefined });
    },
    run: async () => {
      signal = currentSignal();
      if (trip().out === undefined) {
        await noteTrip({ day: gameDay() }); // one go a day
        const short = shortOf();
        let packed: ActionResult;
        try {
          packed = await pack();
        } finally {
          holdAutoArmor(0);
        }
        if (!packed.ok) {
          if (wasStopped(packed) || isCommandCancelled()) return;
          console.log(`Ore trip: not today (${describeFailure(packed)}).`);
          await note(`Didn't set out for ore outside: ${describeFailure(packed)}.`);
          if (gearIsLeft()) await takeGearBack();
          return;
        }
        await noteTrip({ out: Date.now(), givenUp: undefined, had: Object.fromEntries(Object.keys(POOR).map((kind) => [kind, owned(kind)])) });
        report(`I'm off to find out what ore there is outside: coal, iron, emeralds, gold, whatever shows (I'm low on ${short.join(" and ")}). Back by the evening.`);
        await note(`Set out to find ore outside (low on ${short.join(" and ")}).`);
      }
      const ring = (trip().ring ?? 0) % RINGS.length;
      const seenAll = await look(ring);
      if (isCommandCancelled()) return;
      await comeBack(seenAll, ring);
    },
  };
}

// --- Packing ------------------------------------------------------------------------------

/** Its iron armour on, what it takes along, and everything else in its chests. */
async function pack(): Promise<ActionResult> {
  const { comeHome } = await import("./choreTurns");
  const back = await comeHome();
  if (!back.ok) return back;
  for (let i = 0; i < 30 && bot.health < FIT_HEALTH && morning() && !isCommandCancelled(); i++) {
    if (bot.food < 20) await eatToHeal();
    await sleep(2_000);
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (bot.health < FIT_HEALTH || longTripsWait()) return fail("refused", "I'm not fit for a long trip");
  // Room for what it takes out
  await storeItems("unload", [], [], myChestsHere());
  if (isCommandCancelled()) return fail("aborted", "stopped");

  // Iron armour: what it has of it, and in place of any better on its body and legs
  const needed = bodyArmour();
  const has = (piece: string): boolean => count(piece) > 0 || wornArmor().includes(piece);
  for (const [piece] of IRON) {
    if (has(piece) || (await fromMyChests(piece, 1)) > 0 || !needed.includes(piece)) continue;
    const made = await acquire(piece, 1, { ...liveWorld, sources: SOURCES.filter((s) => s.name === "taking from my chests") });
    if (!made.ok) return made;
  }
  const meals = (): number => count(...MEALS);
  for (const name of MEALS) {
    if (meals() >= MEALS_ALONG || isCommandCancelled()) break;
    await fromMyChests(name, MEALS_ALONG - meals());
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (meals() < MEALS_ALONG) return fail("missing_items", `only ${meals()} of ${MEALS_ALONG} meals`);
  if (!hasShield()) await fromMyChests("shield", 1);
  if (count("water_bucket") === 0) await fromMyChests("water_bucket", 1);
  if (count(...CLIMB) < BLOCKS) await fromMyChests("cobblestone", BLOCKS - count(...CLIMB));
  const boat = await boatAlong();
  const door = await doorAlong();
  if (isCommandCancelled()) return fail("aborted", "stopped");

  // Collecting supplies can take it down to a mine chest, away from its gear stores.
  const returned = await comeHome();
  if (!returned.ok) return returned;
  if (!myChestsHere().length) return fail("not_found", "I have no chest here for my gear");

  // What goes along
  const keep = new Map<string, number>([["shield", 1], ["water_bucket", 1]]);
  if (boat) keep.set(boat, 1);
  if (door) keep.set(door, 1);
  const c = catalog();
  const best = (kind: string, n: number): string[] =>
    bot.inventory.items().filter((i) => c.toolKind(i.name) === kind).sort((a, b) => c.toolTier(b.name) - c.toolTier(a.name)).slice(0, n).map((i) => i.name);
  for (const tool of [...best("pickaxe", PICKAXES), ...best("sword", 1)]) keep.set(tool, (keep.get(tool) ?? 0) + 1);
  keepSome(keep, MEALS, MEALS_ALONG);
  keepSome(keep, CLIMB, BLOCKS);

  const worn = await wearIron(IRON.map(([piece]) => piece).filter(has));
  if (!worn.ok) return worn;
  const put = await leaveTheRest(keep);
  if (!put.ok) return put;
  const precious = bot.inventory.items().find((i) => /^(diamond|netherite)/.test(i.name) && !keep.has(i.name));
  if (precious) return fail("full", `there's no room in my chests for my ${precious.name.replace(/_/g, " ")}`);
  const bare = needed.find((piece) => !wornArmor().includes(piece));
  if (bare) return fail("missing_items", `I'm not wearing my ${bare.replace(/_/g, " ")}`);
  if (!equipped()) return fail("no_tool", "I don't have my pickaxe and sword on me");
  if (bagNearlyFull()) return fail("full", "there's no room in my chests for what I carry");
  if (!homeInTime(timeOfDay(), 2 * RINGS[0]!)) return fail("refused", "it's too late in the day by now");
  console.log(`Ore trip: packed ${bot.inventory.items().map((i) => `${i.count} ${i.name}`).join(", ")}; wearing ${wornArmor().join(", ") || "no armour"}.`);
  return ok();
}

// --- Out there ----------------------------------------------------------------------------

/** Looks for ore till it has to go home. True when that's all there was to look at: nothing cut it short but the time (no way to its stops does). */
async function look(ring: number): Promise<boolean> {
  const home = shelter();
  if (!home) return false;
  const out = trip().out ?? Date.now();
  const fit = (): boolean => !isCommandCancelled() && bot.entity !== undefined && bot.health >= ENOUGH_HEALTH && bot.food > HUNGRY && workingTime() && !bagNearlyFull() && toolTier("pickaxe") >= TIER.stone;
  const inTime = (): boolean => daylight() && Date.now() - out < OUT_MS && homeInTime(timeOfDay(), flat(here(), home));
  const stops = stopsRound(home, RINGS[ring]!, { x: home.x + RINGS[ring]!, z: home.z });
  let at = (trip().stop ?? 0) % stops.length;
  let round = false; // been all the way round
  let noWay = false;
  await overGround(() => outside(() =>
    searchForOre({
      name: "Ore trip",
      worth,
      goOn: () => fit() && !hasBadOmen() && inTime(),
      enough: () => false,
      nextStop: () => (round ? null : stops[at]!),
      stopDone: () => {
        const next = afterStop(ring, at, stops.length);
        round = next.ring !== ring || next.stop === 0;
        at = next.stop;
        void noteTrip(next);
      },
      noWay: () => {
        noWay = true;
      },
      // There, and home from there, by the evening
      mayGo: (p) => flat(p, home) <= FURTHEST && homeInTime(timeOfDay(), flat(here(), p) + flat(p, home)),
      climb: CLIMB_UP,
    })
  ));
  if (noWay) console.log("Ore trip: no way to the next stops; that says nothing about the ore out there.");
  return fit() && !noWay;
}

// --- Home ---------------------------------------------------------------------------------

/** Home over the ground, what it brought in its chests, its gear back, and the furnaces loaded. */
async function comeBack(seenAll: boolean, ring: number): Promise<void> {
  const home = shelter();
  const minutes = Math.round((Date.now() - (trip().out ?? Date.now())) / 60_000);
  console.log(`Ore trip: going home with ${gained(new Map())} (health ${Math.round(bot.health)}, food ${bot.food}, time ${timeOfDay()}, out ${minutes} min).`);
  // Badly hurt, with nothing after it: something to eat first, and a moment for it to help
  for (let i = 0; i < 30 && bot.health < ENOUGH_HEALTH && !isAnyReflexActive() && !isCommandCancelled(); i++) {
    if (bot.food < 20) await eatToHeal();
    holdPosition(5_000); // on purpose: not stuck
    await sleep(2_000);
  }
  if (isCommandCancelled()) return;
  if (home && flat(home, here()) > LEG) await overGround(() => outside(() => travelToResult(() => ({ x: home.x, y: home.y, z: home.z }), { range: 6 })));
  if (isCommandCancelled()) return;
  const { enterShelter } = await import("../actions/building");
  const inside = await enterShelter();
  if (isCommandCancelled()) return;
  // The trip is over here, home or not: from now on it's ordinary work, and its gear still comes back
  const brought = Object.entries(POOR).some(([kind, n]) => owned(kind) - (trip().had?.[kind] ?? owned(kind)) >= n);
  const poor = (seenAll || Date.now() - (trip().out ?? Date.now()) >= OUT_MS) && !brought;
  const inARow = poor ? (trip().poor ?? 0) + 1 : brought ? 0 : (trip().poor ?? 0);
  const rest = restDays(inARow);
  await noteTrip({ out: undefined, givenUp: undefined, had: undefined, poor: inARow, ...(poor ? { notBefore: gameDay() + rest, ring: (ring + 1) % RINGS.length, stop: 0 } : {}) });
  const got = [...carriedItems()].map(([name, n]) => `${n} ${name.replace(/_/g, " ")}`).join(", ") || "nothing";
  report(inside.ok ? `I'm back from my ore trip with ${got}.` : `My ore trip is over, with ${got}, but I couldn't get home (${describeFailure(inside)}).`);
  await note(`Back from my ore trip with ${got}${poor ? ` (not much out there: next one in ${rest} days at the soonest, further out)` : ""}.`);
  if (!inside.ok) return;
  const loot = [...carriedItems().keys()];
  if (loot.length > 0) await putInMine(loot.map((name) => ({ name, count: null })));
  if (!isCommandCancelled()) await takeGearBack();
  if (!isCommandCancelled()) {
    const { tendFurnace } = await import("./workshop");
    const did = await tendFurnace();
    if (did.ok && did.value) console.log(`Ore trip: ${did.value}.`);
  }
}
