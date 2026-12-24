// Path: src/skills/sandTrip.ts
// Its day trips for sand and clay, which its buildings take (glass; bricks and
// flower pots) and the land round its home often hasn't.
// - It sets out in the morning, once a game day at most, when it has less
//   than STOP_COLLECTING.groundTrips of either, with a shovel and a sword of
//   stone or better and its meals. Never with a house begun or around
//   another trip, and only once a trip for ore isn't due (skills/curriculum).
// - It goes light (skills/tripGear), round its home a ring at a time, never
//   further off than FURTHEST, and is back by the evening (oreTrip's
//   homeInTime): the further off it is, the sooner it turns back. Hurt, short
//   of food or attacked at night, it goes home too.
// - Sand comes off dry, open ground. Clay only where it lies dry, or under
//   one block of water: it never goes in deeper after it.
// - Where it found some is kept (memory.sandTrip.seen): its next trip goes
//   straight there. A trip that brings nothing means some days' rest, twice
//   as long for each more in a row, and the next ring out.

import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { STOP_COLLECTING } from "../core/limits";
import { bot } from "../core/body";
import { Bucket, isGivenUp, type TaskSpec } from "../core/arbiter";
import { bagNearlyFull } from "../core/bag";
import { catalog } from "../core/catalog";
import { findStates, statesOf } from "../core/chunks";
import { currentSignal, isCommandCancelled } from "../core/commandContext";
import { daylight, workingTime } from "../core/daylight";
import { forbiddenAt } from "../core/forbidden";
import { isProtected } from "../core/movements";
import { report } from "../core/narrator";
import { overGround } from "../core/overGround";
import { breakBlock, goTo, knownBlock } from "../core/primitives";
import { describeFailure, fail, ok, wasStopped, type ActionResult } from "../core/result";
import { openSky } from "../core/underRock";
import { holdAutoArmor, wornArmor } from "../actions/armor";
import { isOpenWater } from "../actions/boat";
import { longTripsWait } from "../actions/goToKnown";
import { hasBadOmen } from "./badOmen";
import { travelToResult } from "../actions/movement";
import { storedOwn, storeItems } from "../actions/storage";
import { getMemory, updateMemory } from "../managers/persistenceManager";
import { gameDay, note } from "../planner/diary";
import { shelter, TIER, toolTier } from "./capabilities";
import { count, dimensionNow } from "./endgame/state";
import { reachedAt } from "./milestones";
import { flat, outside, stopsRound } from "./oreSpots";
import { homeInTime, restDays, sinceDawn } from "./oreTrip";
import { boatAlong, CLIMB, doorAlong, fromMyChests, gearIsLeft, IRON, keepSome, leaveTheRest, MEALS, myChestsHere, putInMine, takeGearBack, wearIron } from "./tripGear";

type P3 = { x: number; y: number; z: number };
type Kind = "sand" | "clay";

// What each is owned as, and how many of it one of those is
// (what its workshop has made of them counts too, or every batch of glass or bricks would send it out again the next morning)
const OWNED_AS: Record<Kind, [string, number][]> = {
  sand: [["sand", 1], ["red_sand", 1], ["glass", 1], ["glass_pane", 6 / 16]],
  clay: [["clay_ball", 1], ["clay", 4], ["brick", 1], ["bricks", 4], ["flower_pot", 3]],
};
// How much of each is enough (core/limits)
const ENOUGH: Record<Kind, number> = { sand: STOP_COLLECTING.groundTrips["sand"]!, clay: STOP_COLLECTING.groundTrips["clay_ball"]! };
// The blocks it looks for
const BLOCKS_OF: Record<Kind, string[]> = { sand: ["sand", "red_sand"], clay: ["clay"] };
// A trip that brings less than this of everything it was short of was a poor one
const POOR: Record<Kind, number> = { sand: 16, clay: 8 };

// What goes along
const MEALS_ALONG = 16;
const BLOCKS_ALONG = 64;
// How far round its home it looks, trip after trip, and never further off than this
const RINGS = [128, 256, 384, 480];
const FURTHEST = 500;
// It sets out by this time of the day (in ticks: a day's light is 12,000 of them)
const MORNING = 4_000;
const OUT_MS = 12 * 60_000; // whatever the time of day says
const ENOUGH_HEALTH = 12; // under this it goes home
const FIT_HEALTH = 16; // to set out with
const HUNGRY = 6;
// Given up this often (stuck, took too long), the trip is over
const GIVEN_UP = 2;
// How far round it looks from where it stands (in chunks), over and under its feet
const SIGHT = 5;
const UNDER = 24;
const OVER = 48;
// Places it gets nothing at before it leaves the rest there, and how far round one of those the rest is left too
const MOST_MISSED = 4;
const ROUND = 6;
// So many places it keeps in mind, no two of a kind nearer each other than this
const MOST_SEEN = 6;
const APART = 48;

type Trip = NonNullable<ReturnType<typeof getMemory>["sandTrip"]>;
const trip = (): Trip => getMemory().sandTrip ?? {};
const noteTrip = (patch: Partial<Trip>): Promise<void> => updateMemory({ sandTrip: { ...trip(), ...patch } });
const here = (): Vec3 => bot.entity.position;
const timeOfDay = (): number => bot.time?.timeOfDay ?? 0;
const morning = (): boolean => daylight() && sinceDawn(timeOfDay()) < MORNING;

// --- How much, and when -------------------------------------------------------------------

/** How much it has of sand or clay: carried, and in its own chests. */
const owned = (kind: Kind): number => Math.floor(OWNED_AS[kind].reduce((n, [item, each]) => n + each * (count(item) + storedOwn(item)), 0));
const short = (kind: Kind): number => Math.max(0, ENOUGH[kind] - owned(kind));
const shortOf = (): Kind[] => (Object.keys(ENOUGH) as Kind[]).filter((kind) => short(kind) > 0);
const equipped = (): boolean => toolTier("shovel") >= TIER.stone && toolTier("sword") >= TIER.stone;
const mealsOwned = (): number => MEALS.reduce((n, name) => n + count(name) + storedOwn(name), 0);
const hasShield = (): boolean => bot.inventory.slots[45]?.name === "shield" || count("shield") > 0;

const wanted = (): boolean =>
  !hasBadOmen() &&
  !bot.isSleeping && morning() && trip().day !== gameDay() && gameDay() >= (trip().notBefore ?? 0) && !gearIsLeft() && workingTime() && !longTripsWait() && bot.health >= FIT_HEALTH && reachedAt()["tier1"] !== undefined && equipped() && mealsOwned() >= MEALS_ALONG && shortOf().length > 0;

/** A death ends its trip: its things come first (actions/recovery). Called for each new connection. */
export function watchSandTrips(): void {
  bot.on("death", () => {
    if (trip().out !== undefined) void noteTrip({ out: undefined, givenUp: undefined, had: undefined });
  });
}

/** The trip it's out on, as a task; null when there's none. `on`: it lives its own life. */
export const sandTripOn = (on: () => boolean): TaskSpec | null => (bot.entity && trip().out !== undefined && dimensionNow() === "overworld" && shelter() ? tripTask(on) : null);

/** A new trip, as a task, when it's time for one. */
export const newSandTrip = (on: () => boolean): TaskSpec | null => (bot.entity && trip().out === undefined && dimensionNow() === "overworld" && shelter() && wanted() ? tripTask(on) : null);

const NAME = "my trip for sand and clay";
/** True for this task: part of its own life, ended by "stay with me". */
export const isSandTrip = (name: string): boolean => name === NAME;

function tripTask(on: () => boolean): TaskSpec {
  let signal: AbortSignal | undefined;
  return {
    bucket: Bucket.Upkeep,
    name: NAME,
    maxMs: 25 * 60_000,
    resume: () => (on() && trip().out !== undefined ? tripTask(on) : null),
    // Given up (stuck, took too long) again and again: it's over, and its gear comes back as its own job
    onEnd: () => {
      if (trip().out === undefined || !isGivenUp(String(signal?.reason ?? ""))) return;
      const givenUp = (trip().givenUp ?? 0) + 1;
      if (givenUp < GIVEN_UP) return void noteTrip({ givenUp });
      console.log(`Sand trip: given up ${givenUp} times; it's over.`);
      void noteTrip({ out: undefined, givenUp: undefined, had: undefined });
    },
    run: async () => {
      signal = currentSignal();
      if (trip().out === undefined) {
        await noteTrip({ day: gameDay() }); // one go a day
        const low = shortOf();
        let packed: ActionResult;
        try {
          packed = await pack();
        } finally {
          holdAutoArmor(0);
        }
        if (!packed.ok) {
          if (wasStopped(packed) || isCommandCancelled()) return;
          console.log(`Sand trip: not today (${describeFailure(packed)}).`);
          await note(`Didn't set out for sand and clay: ${describeFailure(packed)}.`);
          if (gearIsLeft()) await takeGearBack();
          return;
        }
        await noteTrip({ out: Date.now(), givenUp: undefined, had: { sand: owned("sand"), clay: owned("clay") } });
        report(`I'm off to look for ${low.join(" and ")} for my buildings. Back by the evening.`);
        await note(`Set out to look for ${low.join(" and ")}.`);
      }
      const ring = (trip().ring ?? 0) % RINGS.length;
      const seenAll = await look(ring);
      if (isCommandCancelled()) return;
      await comeBack(seenAll, ring);
    },
  };
}

// --- Packing ------------------------------------------------------------------------------

/** Its iron armour on if it has any, what it takes along, and everything else in its chests. */
async function pack(): Promise<ActionResult> {
  const { comeHome } = await import("./choreTurns");
  const back = await comeHome();
  if (!back.ok) return back;
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (bot.health < FIT_HEALTH || longTripsWait()) return fail("refused", "I'm not fit for a long trip");
  // Room for what it takes out
  await storeItems("unload", [], [], myChestsHere());
  if (isCommandCancelled()) return fail("aborted", "stopped");
  const has = (piece: string): boolean => count(piece) > 0 || wornArmor().includes(piece);
  for (const [piece] of IRON) if (!has(piece)) await fromMyChests(piece, 1);
  const meals = (): number => count(...MEALS);
  for (const name of MEALS) {
    if (meals() >= MEALS_ALONG || isCommandCancelled()) break;
    await fromMyChests(name, MEALS_ALONG - meals());
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (meals() < MEALS_ALONG) return fail("missing_items", `only ${meals()} of ${MEALS_ALONG} meals`);
  if (!hasShield()) await fromMyChests("shield", 1);
  if (count(...CLIMB) < BLOCKS_ALONG) await fromMyChests("cobblestone", BLOCKS_ALONG - count(...CLIMB));
  const boat = await boatAlong();
  const door = await doorAlong();
  if (isCommandCancelled()) return fail("aborted", "stopped");

  // What goes along: its best shovel, sword and pickaxe, its meals, some blocks, a shield and a boat
  const keep = new Map<string, number>([["shield", 1]]);
  if (boat) keep.set(boat, 1);
  if (door) keep.set(door, 1);
  const c = catalog();
  const best = (kind: string): string | undefined =>
    bot.inventory.items().filter((i) => c.toolKind(i.name) === kind).sort((a, b) => c.toolTier(b.name) - c.toolTier(a.name))[0]?.name;
  for (const tool of ["shovel", "sword", "pickaxe"].map(best)) if (tool) keep.set(tool, (keep.get(tool) ?? 0) + 1);
  keepSome(keep, MEALS, MEALS_ALONG);
  keepSome(keep, CLIMB, BLOCKS_ALONG);

  const worn = await wearIron(IRON.map(([piece]) => piece).filter(has));
  if (!worn.ok) return worn;
  const put = await leaveTheRest(keep);
  if (!put.ok) return put;
  if (!equipped()) return fail("no_tool", "I don't have my shovel and sword on me");
  if (bagNearlyFull()) return fail("full", "there's no room in my chests for what I carry");
  if (!homeInTime(timeOfDay(), 2 * RINGS[0]!)) return fail("refused", "it's too late in the day by now");
  console.log(`Sand trip: packed ${bot.inventory.items().map((i) => `${i.count} ${i.name}`).join(", ")}; wearing ${wornArmor().join(", ") || "no armour"}.`);
  return ok();
}

// --- Out there ----------------------------------------------------------------------------

const nameAt = (p: P3): string | null => knownBlock(new Vec3(p.x, p.y, p.z))?.name ?? null;
const isWater = (p: P3): boolean => nameAt(p) === "water";
const SIDES: P3[] = [{ x: 1, y: 0, z: 0 }, { x: -1, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }, { x: 0, y: 0, z: -1 }];

/** Sand it can take: under the open sky, nothing but air over it and no water beside it (wet, it would flood where it stands). */
const drySand = (p: Vec3): boolean => {
  const over = knownBlock(p.offset(0, 1, 0));
  return over !== null && over.boundingBox === "empty" && over.name !== "water" && openSky(p) && !SIDES.some((d) => isWater(p.plus(new Vec3(d.x, d.y, d.z))));
};

/** Clay it can take: dry and open, or under one block of water with air over that (never deeper). */
const bankClay = (p: Vec3): boolean => {
  const over = p.offset(0, 1, 0);
  if (!openSky(p)) return false;
  return isWater(over) ? knownBlock(over.offset(0, 1, 0))?.boundingBox === "empty" && !isWater(over.offset(0, 1, 0)) : knownBlock(over)?.boundingBox === "empty";
};

// Never this near its home: the ground round it isn't dug up for this (its buildings take that off the edges: building/land)
const OFF_HOME = 48;

/** True for a block of that kind it may take now: as above, not its own or kept, and away from its home. */
function takeable(kind: Kind, p: Vec3): boolean {
  const home = shelter();
  if (!BLOCKS_OF[kind].includes(nameAt(p) ?? "") || isProtected(p) || forbiddenAt(p) !== null) return false;
  if (home && flat(p, home) < OFF_HOME) return false;
  return kind === "sand" ? drySand(p) : bankClay(p);
}

/** Every block of a kind within sight of where it stands; null when the look was cut short. */
async function inSight(kind: Kind, goOn: () => boolean): Promise<Vec3[] | null> {
  const feet = here().floored();
  const found = await findStates(feet, SIGHT, statesOf(BLOCKS_OF[kind]), goOn, feet.y - UNDER, feet.y + OVER);
  return found ? found.map((f) => f.at) : null;
}

/**
 * Takes what it's short of from what's in sight, the nearest first: up to
 * each block, that very one broken (clay through its one block of water), and
 * what it drops picked up. One look does for all of them: what a block it
 * took lays bare is among them. How much it took, in blocks.
 */
async function take(kind: Kind, goOn: () => boolean): Promise<number> {
  const { pickupNearbyItems } = await import("../actions/pickup");
  const all = (await inSight(kind, goOn)) ?? [];
  const left: Vec3[] = [];
  let took = 0;
  // Nothing deeper than the block under its feet where it began: the nearest
  // sand was always the next one down the pit it had just dug, 4 deep in a
  // dune with walls of sand it couldn't climb or dig (sand falls in)
  const lowest = here().y - 1;
  while (short(kind) > 0 && left.length < MOST_MISSED && goOn()) {
    const feet = here();
    const next = all.filter((p) => p.y >= lowest && takeable(kind, p) && !left.some((l) => l.distanceTo(p) <= ROUND)).sort((a, b) => a.distanceTo(feet) - b.distanceTo(feet))[0];
    if (!next) break;
    if (took === 0) await remember(kind, next);
    const before = owned(kind);
    const there = await goTo(new pf.goals.GoalNear(next.x, next.y, next.z, 2));
    if (wasStopped(there)) return took;
    if (there.ok) {
      const broken = await breakBlock(next, { allowWithoutHarvest: true, intoLiquid: kind === "clay" });
      if (broken.ok) await pickupNearbyItems(bot, ROUND);
    }
    if (owned(kind) > before) took++;
    else left.push(next);
  }
  return took;
}

/** A place it found some at, kept for its next trips (one for each spot, the newest first). */
async function remember(kind: Kind, at: Vec3): Promise<void> {
  const seen = (trip().seen ?? []).filter((s) => s.kind !== kind || flat(s, at) > APART);
  await noteTrip({ seen: [{ x: at.x, y: at.y, z: at.z, kind }, ...seen].slice(0, MOST_SEEN) });
}

/** Looks for sand and clay till it has enough or has to go home. True when it went all the way round its ring and nothing but the time cut it short. */
async function look(ring: number): Promise<boolean> {
  const home = shelter();
  if (!home) return false;
  const out = trip().out ?? Date.now();
  const fit = (): boolean => !isCommandCancelled() && bot.entity !== undefined && bot.health >= ENOUGH_HEALTH && bot.food > HUNGRY && workingTime() && !bagNearlyFull();
  const inTime = (): boolean => daylight() && Date.now() - out < OUT_MS && homeInTime(timeOfDay(), flat(here(), home));
  const goOn = (): boolean => fit() && !hasBadOmen() && inTime() && shortOf().length > 0;
  // There, and home from there, by the evening
  const mayGo = (p: { x: number; z: number }): boolean => flat(p, home) <= FURTHEST && homeInTime(timeOfDay(), flat(here(), p) + flat(p, home));
  const takeHere = async (): Promise<void> => {
    for (const kind of shortOf()) {
      if (!goOn()) return;
      const took = await take(kind, goOn);
      if (took > 0) console.log(`Sand trip: took ${took} ${kind} block${took === 1 ? "" : "s"} at ${here().floored()}; ${owned(kind)} of ${ENOUGH[kind]} now.`);
    }
  };
  const stops = stopsRound(home, RINGS[ring]!, { x: home.x + RINGS[ring]!, z: home.z });
  let at = (trip().stop ?? 0) % stops.length;
  let round = false; // been all the way round
  let noWay = false;
  await overGround(() =>
    outside(async () => {
      // Where it found some before, first
      for (const spot of trip().seen ?? []) {
        if (!goOn()) return;
        if (short(spot.kind as Kind) <= 0 || !mayGo(spot)) continue;
        const walked = await travelToResult(() => goOn() ? { x: spot.x, y: spot.y, z: spot.z } : null, { range: 8 });
        if (wasStopped(walked)) return;
        if (walked.ok) await takeHere();
      }
      // Then round its ring, looking from each stop
      while (goOn() && !round) {
        await takeHere();
        if (!goOn()) return;
        const stop = stops[at]!;
        if (!mayGo(stop)) return; // too far for what's left of the day
        // These are scouting points. The crossing can reveal open water
        // at the next one, or use up the daylight needed to get home.
        const walked = await travelToResult(() => {
          if (!goOn() || isOpenWater(stop.x, stop.z, here().y)) return null;
          return { x: stop.x, y: null, z: stop.z };
        }, { range: 8 });
        if (wasStopped(walked)) return;
        if (!walked.ok) noWay = true;
        at = (at + 1) % stops.length;
        round = at === 0;
        await noteTrip(round ? { ring: (ring + 1) % RINGS.length, stop: 0 } : { stop: at });
      }
      if (goOn()) await takeHere();
    })
  );
  if (noWay) console.log("Sand trip: no way to some of its stops.");
  return round && fit();
}

// --- Home ---------------------------------------------------------------------------------

/** Home over the ground, what it brought in its chests, and its gear back. */
async function comeBack(seenAll: boolean, ring: number): Promise<void> {
  const home = shelter();
  const minutes = Math.round((Date.now() - (trip().out ?? Date.now())) / 60_000);
  const had = trip().had ?? {};
  const got = (kind: Kind): number => owned(kind) - (had[kind] ?? owned(kind));
  console.log(`Sand trip: going home with ${got("sand")} sand and ${got("clay")} clay (health ${Math.round(bot.health)}, food ${bot.food}, time ${timeOfDay()}, out ${minutes} min).`);
  if (home && flat(home, here()) > 48) await overGround(() => outside(() => travelToResult(() => ({ x: home.x, y: home.y, z: home.z }), { range: 6 })));
  if (isCommandCancelled()) return;
  const { enterShelter } = await import("../actions/building");
  const inside = await enterShelter();
  if (isCommandCancelled()) return;
  // The trip is over here, home or not: from now on it's ordinary work, and its gear still comes back
  const brought = (Object.keys(POOR) as Kind[]).some((kind) => got(kind) >= POOR[kind]);
  const poor = (seenAll || Date.now() - (trip().out ?? Date.now()) >= OUT_MS) && !brought;
  const inARow = poor ? (trip().poor ?? 0) + 1 : brought ? 0 : (trip().poor ?? 0);
  const rest = restDays(inARow);
  const what = `${got("sand")} sand and ${got("clay")} clay`;
  await noteTrip({ out: undefined, givenUp: undefined, had: undefined, poor: inARow, ...(poor ? { notBefore: gameDay() + rest, ring: (ring + 1) % RINGS.length, stop: 0 } : {}) });
  report(inside.ok ? `I'm back from my trip with ${what}.` : `My trip for sand and clay is over, with ${what}, but I couldn't get home (${describeFailure(inside)}).`);
  await note(`Back from my trip for sand and clay with ${what}${poor ? ` (none near: next one in ${rest} days at the soonest, further out)` : ""}.`);
  if (!inside.ok) return;
  const loot = ["sand", "red_sand", "clay_ball", "clay"].filter((name) => count(name) > 0);
  if (loot.length > 0) await putInMine(loot.map((name) => ({ name, count: null })));
  if (!isCommandCancelled()) await takeGearBack();
}
