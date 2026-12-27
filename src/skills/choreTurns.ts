// Path: src/skills/choreTurns.ts
// Chores that get their turn however busy it is. Its low-priority jobs run
// only when there's nothing else to do, and with a day plan there always
// is. So each one's wait is counted, in game days it played with work left
// for it, and it rises: low, then normal (done between two plans), then high
// (done after the plan step it's on). Done, by whatever way, it's low again.
//
// A turn never cuts in on anything, and there is one a game day at most.
// Survival, orders, its basics (food, tools, a home) and a night it was
// attacked in always come first (see mayHaveTurn and the curriculum).

import { Vec3 } from "vec3";
import { STOP_COLLECTING } from "../core/limits";
import { bot } from "../core/body";
import { Bucket, type TaskSpec } from "../core/arbiter";
import { isCommandCancelled } from "../core/commandContext";
import { daylightFor, workingTime } from "../core/daylight";
import { report } from "../core/narrator";
import { describeFailure, fail, ok, type ActionResult } from "../core/result";
import { getMemory, updateMemory } from "../managers/persistenceManager";
import { enterShelter } from "../actions/building";
import { CARRIED_LOGS, lookIntoAt, storedInReach, storedNear, storeItems, takeItems } from "../actions/storage";
import { houseChestCells } from "../building/project";
import { isChestAt, loadChests, type KnownChest } from "../core/session";
import { catalog } from "../core/catalog";
import { gameDay, note } from "../planner/diary";
import { scaffoldsLeft, tidyScaffolds } from "../building/tidy";
import { acquire } from "./acquire";
import { bridgeLeft, buildBridge } from "./bridge";
import { buildRoads, roadsLeft } from "./roads";
import { entranceLightsLeft, markEntrance } from "./entranceLights";
import { buildSquare, squareLeft } from "./square";
import { addShelves, enchantGear, enchantingLeft, shelvesLeft } from "./enchanting";
import { buildingChestsToTidy, tidyBuildingChests } from "./chestCare";
import { spreadStores, storesToSpread } from "./spreadStores";
import { foodPoints, shelter, TIER, toolTier } from "./capabilities";
import { clearAroundHome, treeLogsLeft } from "./clearing";
import { dimensionNow } from "./endgame/state";
import { breakGrass, farmedEnough, FIELDS_WANTED, gatherLocalCrops, makeFarm, myFarms, nextFieldShort, tendFarm } from "./farm";
import { darkSpots, lightUpHome } from "./lighting";
import { fitForTheMine } from "./mine";
import { mineDiamonds, owned, reachedAt, REINFORCE_COAL, STARVING_FOOD, stockIngots, tier1Reached } from "./milestones";
import { reinforceShelter, shelterSeen, shelterWeakCells } from "./reinforce";
import { kindsToLookAt, mergeToolsInChests } from "./mergeTools";
import { cookAtHome, kitchenLeft } from "./kitchen";
import { woodShortNow, woodStored } from "./woodStock";
import { liveWorld } from "./world";
import { paperLeft } from "../building/library";

// --- The rules (pure) -------------------------------------------------------------

/** Game days of waiting that raise a chore one level. */
export const RAISE_AFTER = 5;

export type Level = "low" | "normal" | "high";

export const levelOf = (waited: number): Level => (waited >= 2 * RAISE_AFTER ? "high" : waited >= RAISE_AFTER ? "normal" : "low");

/**
 * How a chore's wait stands: the last game day counted, the days waited, how
 * much work was left (as last seen, before the part done since), the day it
 * was last tried, and whether that try failed.
 */
export type Wait = { day: number; waited: number; left?: number; tried?: number; failed?: boolean };

/**
 * A chore's wait after a look at it on game day `day`: `left` is the work
 * left (null: it can't tell from here, so as last seen). A new day with work
 * left counts. Done is all of it, or a useful part (`batch`) since the last
 * time it counted as done: the wait starts over.
 */
export function afterLook(before: Wait | undefined, day: number, left: number | null, batch: number): { wait: Wait; done: boolean } {
  if (!before) return { wait: { day, waited: 0, ...(left !== null ? { left } : {}) }, done: false };
  const had = before.left;
  // (the day it was last tried stays: a daily chore's one turn a day goes by it, and one done with work
  // still left, a chest it couldn't get to, went again every minute)
  if (left !== null && had !== undefined && had > 0 && (left === 0 || had - left >= batch))
    return { wait: { day, waited: 0, left, ...(before.tried !== undefined ? { tried: before.tried } : {}) }, done: true };
  const work = left ?? had ?? 0;
  const waited = before.waited + (day > before.day && work > 0 ? 1 : 0);
  return { wait: { ...before, day, waited, ...(left !== null ? { left: Math.max(left, had ?? 0) } : {}) }, done: false };
}

/** A chore as its turn is decided. `missing`: it lacks what it's made with. */
export type Waiting = { id: string; wait: Wait; missing: boolean; least?: Level; most?: Level };

const RANK: Record<Level, number> = { low: 0, normal: 1, high: 2 };
/** A chore's level by its wait, never under its own lowest nor over its own highest. Pure. */
export const levelFor = (waited: number, least: Level = "low", most: Level = "high"): Level => {
  const raised = RANK[levelOf(waited)] >= RANK[least] ? levelOf(waited) : least;
  return RANK[raised] <= RANK[most] ? raised : most;
};

/**
 * The days a chore counts as waiting. One that's never low has its wait set
 * back whenever part of its work gets done some other way, so it would never
 * rise nor be the one that waited longest: it counts by the days since its
 * own last turn as well. Pure.
 */
export const waitedFor = (wait: Wait, day: number, least?: Level): number => (least ? Math.max(wait.waited, day - (wait.tried ?? day - RAISE_AFTER)) : wait.waited);

/**
 * Whose turn it is on game day `day`, or null. `between`: no plan step is
 * left, so normal ones may go too. Only a high one goes without what it
 * needs (it gets that first). One whose last try failed lets the others go
 * first, and of those that failed the one tried longest ago goes first (the
 * same one failing every day kept the day's turn from all the rest); then
 * the one that has waited longest.
 */
export function whoseTurn(chores: Waiting[], day: number, between: boolean): string | null {
  const waited = (w: Waiting): number => waitedFor(w.wait, day, w.least);
  const may = chores.filter((w) => {
    const { wait, missing, least } = w;
    if ((wait.left ?? 0) === 0 || wait.tried === day) return false;
    const level = levelFor(waited(w), least, w.most);
    return level === "high" || (level === "normal" && between && !missing);
  });
  const failed = (w: Waiting): number => Number(w.wait.failed ?? false);
  const tried = (w: Waiting): number => (failed(w) ? (w.wait.tried ?? -1) : 0);
  return may.sort((a, b) => failed(a) - failed(b) || tried(a) - tried(b) || waited(b) - waited(a))[0]?.id ?? null;
}

// --- The chores -------------------------------------------------------------------

type Chore = {
  id: string;
  title: string;
  /** Work left (blocks, spots, trees...); null when it can't tell from here. */
  left: () => number | null;
  /** How much of it done counts as a turn's work. */
  batch: number;
  /** Its turn's work. Ok with `{ did }`: how much of it got done, when that says more than what's left (the next road planned at once). */
  run: () => Promise<ActionResult<unknown>>;
  /** What it lacks, in words ("40 of 64 coal"); null when it can start. From memory: the same wherever it stands. */
  missing?: () => string | null;
  /** Gets what's missing. */
  get?: () => Promise<ActionResult>;
  /** False when now is no time for it (fishing too near dusk): it waits, and its turn isn't used. */
  now?: () => boolean;
  /** A turn of its own every game day with work left, besides the day's one chore (the roads). */
  daily?: boolean;
  /** The lowest level it ever has, however short it has waited. */
  least?: Level;
  /** The highest it ever gets, however long it has waited: "normal" never goes ahead of a planned step. */
  most?: Level;
};

const WALLS = 8; // blocks of its shelter
/** How much a reserve is short; nothing before its diamond armour is done. */
const reserveShort = (item: string, goal: number): number => (reachedAt()["diamond_armor"] ? Math.max(0, goal - owned([item])) : 0);
const LIGHTS = 4; // torches round its home
const COAL_OR_CHARCOAL = ["coal", "charcoal"]; // its furnace burns either
const LOGS = 64; // logs: a useful part of its stock of wood
const NEAR_HOME = 24;
const carried = (names: string[]): number => bot.inventory.items().filter((i) => names.includes(i.name)).reduce((n, i) => n + i.count, 0);
const left = (id: string): number => getMemory().choreWaits?.[id]?.left ?? 0;

const planksCarried = (): number => bot.inventory.items().filter((i) => catalog().isPlanks(i.name)).reduce((n, i) => n + i.count, 0);
const logsCarried = (): number => bot.inventory.items().filter((i) => catalog().isLog(i.name)).reduce((n, i) => n + i.count, 0);

/** What's left to do for its stock of wood, in logs. */
const woodLeft = (): number => {
  const short = woodShortNow();
  return short.logs + Math.ceil(short.planks / 4);
};

/** Puts this much of "logs" or "planks" in its chests; how much went in. */
async function putAway(what: "logs" | "planks", count: number): Promise<{ stored: number; problem?: string }> {
  if (count <= 0) return { stored: 0 };
  const put = await storeItems("items", [{ name: what, count }]);
  return { stored: [...(put?.stored.values() ?? [])].reduce((n, k) => n + k, 0), ...(put?.problem ? { problem: put.problem } : {}) };
}

/** Makes `n` planks (or a few more) out of at most `logs` of its logs, the kinds it has most of first; how many it made. */
async function makePlanks(n: number, logs: number): Promise<number> {
  const had = planksCarried();
  const { craftNow } = await import("../actions/craftPlanner");
  for (let left = logs; left > 0 && planksCarried() - had < n && !isCommandCancelled(); ) {
    const kinds = new Map<string, number>();
    for (const i of bot.inventory.items()) if (catalog().isLog(i.name)) kinds.set(i.name, (kinds.get(i.name) ?? 0) + i.count);
    const [kind, count] = [...kinds].sort((a, b) => b[1] - a[1])[0] ?? [];
    const planks = kind ? catalog().planksFor(kind) : null;
    if (!planks || !count) break;
    const use = Math.min(left, count, Math.ceil((n - (planksCarried() - had)) / 4));
    const before = planksCarried();
    await craftNow(planks, 4 * use);
    if (planksCarried() <= before) break;
    left -= Math.ceil((planksCarried() - before) / 4);
  }
  return planksCarried() - had;
}

/**
 * Fills its stock of wood: cuts what it's short of for the logs and the
 * planks, puts the logs in, then makes the rest into planks. What it carries
 * for itself stays on it.
 */
export async function stockWood(): Promise<ActionResult> {
  // What it keeps on it (CARRIED_LOGS at most): the rest goes in, and counts
  // for what's still to cut. Counting all it carries as its own, a job cut
  // off and gone on with cut everything again, and what it had cut stayed on it
  const had = Math.min(logsCarried(), CARRIED_LOGS);
  const cut = woodShortNow().cut - (logsCarried() - had);
  if (cut > 0) {
    const { gatherWood } = await import("../actions/gatherWood");
    await gatherWood(cut);
    if (isCommandCancelled()) return fail("aborted", "stopped");
    // (what it got goes in, if not all of it was to be had)
    if (logsCarried() <= had) return fail("not_found", "I couldn't get to any trees");
  }
  const { goHome } = await import("../building/home");
  const home = await goHome();
  if (!home.ok || isCommandCancelled()) return home;
  const extra = (): number => Math.max(0, logsCarried() - had);
  const logs = await putAway("logs", Math.min(extra(), woodShortNow().logs));
  if (isCommandCancelled()) return fail("aborted", "stopped");
  // Planks: from the rest of what it cut, else from logs its chests have too many of
  const { logs: stored } = woodStored();
  const over = Math.min(stored - STOP_COLLECTING.logs, Math.ceil(woodShortNow().planks / 4) - extra());
  if (over > 0) await takeItems([{ name: "logs", count: over }], true);
  if (isCommandCancelled()) return fail("aborted", "stopped");
  const made = woodShortNow().planks > 0 ? await makePlanks(woodShortNow().planks, extra()) : 0;
  const planks = await putAway("planks", made);
  if (isCommandCancelled()) return fail("aborted", "stopped");
  return logs.stored + planks.stored > 0 ? ok() : fail("full", logs.problem ?? planks.problem ?? "there's no room for wood in my chests");
}

/** Torches it has, and can make from its coal. */
const torchesOwned = (): number => owned(["torch"]) + 4 * owned(["coal", "charcoal"]);

/** What's short of the torches `id` takes (a few are enough to go out with). */
function torchesMissing(id: string): string | null {
  const want = Math.min(left(id), LIGHTS);
  const have = torchesOwned();
  return have >= want ? null : `${have} of ${want} torches`;
}

const lighting = (id: string, title: string, grades: number[]): Chore => ({
  id,
  title,
  batch: LIGHTS,
  left: () => {
    const dark = grades.map((g) => darkSpots(g));
    return dark.includes(null) ? null : dark.reduce<number>((n, d) => n + d!, 0);
  },
  missing: () => torchesMissing(id),
  get: () => acquire("torch", carried(["torch"]) + LIGHTS, liveWorld),
  run: async () => {
    // From its chests too (as it goes it makes more only from what it
    // carries), as far as its coal goes: no trip for more
    await acquire("torch", Math.min(left(id), 32, torchesOwned()), liveWorld);
    let result: ActionResult = ok();
    for (const g of grades) {
      if (isCommandCancelled()) return fail("aborted", "stopped");
      if (darkSpots(g) !== 0) result = await lightUpHome(workingTime(), g);
    }
    return result;
  },
});

/** The chores, all but one of them done up top by its home. */
export const CHORES: Chore[] = [
  {
    id: "more_fields",
    title: "another field",
    batch: 1,
    // (its first field isn't a chore, and none is made with all the bread and wheat it keeps)
    left: () => (myFarms().length === 0 || farmedEnough() ? 0 : FIELDS_WANTED - myFarms().length),
    missing: () => {
      const { bare, seeds, want } = nextFieldShort((n) => owned([n]));
      if (bare > 0) return `my fields sown all over (${bare} spots are bare)`;
      return seeds >= want ? null : `${seeds} of ${want} seeds`;
    },
    get: async () => {
      const home = await comeHome();
      if (!home.ok) return home;
      // (what grows round here before wheat)
      if (nextFieldShort((n) => owned([n])).seeds < nextFieldShort((n) => owned([n])).want) await gatherLocalCrops();
      if (isCommandCancelled()) return fail("aborted", "stopped");
      const { bare, seeds, want } = nextFieldShort((n) => owned([n]));
      const short = seeds >= want ? 0 : want + bare - owned(["wheat_seeds"]);
      if (short > 0) await breakGrass(carried(["wheat_seeds"]) + short);
      if (bare > 0 && !isCommandCancelled()) await tendFarm();
      return ok();
    },
    run: makeFarm,
  },
  {
    id: "stone_shelter",
    title: "my shelter's stone walls",
    batch: WALLS,
    left: () => (shelterSeen() ? shelterWeakCells().length : null),
    missing: () => {
      // (what it can use up here: see smoothStoneAtHand in skills/reinforce)
      if (carried(["smooth_stone"]) + storedInReach("smooth_stone") > 0) return null;
      const coal = owned(COAL_OR_CHARCOAL);
      return coal < REINFORCE_COAL ? `${coal} of ${REINFORCE_COAL} coal` : "smooth stone (my furnace makes it first)";
    },
    get: async () => {
      const short = REINFORCE_COAL - owned(COAL_OR_CHARCOAL);
      if (short > 0) return (await import("./getCoal")).getCoal(short);
      const home = await enterShelter();
      if (!home.ok) return home;
      await (await import("./workshop")).workshop();
      return ok();
    },
    run: () => reinforceShelter(workingTime()),
  },
  // The first grade is its first day's: what's dark of it again goes first
  lighting("lit_home_2", "the lights twice as far round my home", [0, 1]),
  lighting("lit_home_3", "the lights three times as far round my home", [2]),
  // Its reserves, once its diamond armour is done: side jobs of middle priority
  // that nothing on its way waits for (chests counted; used, filled up again).
  // The stock jobs take long: none of them ever goes ahead of a planned step
  { id: "iron_reserve", title: `the reserve of ${STOP_COLLECTING.reserves.iron_ingot} iron ingots`, batch: 16, left: () => reserveShort("iron_ingot", STOP_COLLECTING.reserves.iron_ingot), run: () => stockIngots(STOP_COLLECTING.reserves.iron_ingot), least: "normal", most: "normal" },
  { id: "diamond_reserve", title: `the reserve of ${STOP_COLLECTING.reserves.diamond} diamonds`, batch: 8, left: () => reserveShort("diamond", STOP_COLLECTING.reserves.diamond), run: () => mineDiamonds(STOP_COLLECTING.reserves.diamond), least: "normal", most: "normal" },
  { id: "logs", title: `the stock of ${STOP_COLLECTING.logs} logs and ${STOP_COLLECTING.planks} planks in my chests`, batch: LOGS, left: woodLeft, run: stockWood, most: "normal" },
  { id: "bridge", title: "the bridges round my home", batch: 1, left: bridgeLeft, run: buildBridge },
  { id: "roads", title: "the roads between my buildings", batch: 16, left: roadsLeft, run: buildRoads, daily: true },
  { id: "entrance_lights", title: "building the shed over my shelter stairs", batch: 1, left: entranceLightsLeft, run: markEntrance, daily: true },
  // Its village's gathering square by its shelter, with a campfire, then its bell (skills/square)
  { id: "square", title: "the square in my village", batch: 1, left: squareLeft, run: buildSquare },
  // Bookshelves round its enchanting table, a few a day till there are 15;
  // then its gear enchanted whenever it's at level 30 (skills/enchanting)
  // The paper its library's books take, as sugar cane it plants by the
  // water near home and cuts as it grows (skills/canes), after the stronghold
  // books come home: its library is begun only with all of it (building/library).
  // With none of its own yet, from what grows wild near home
  {
    id: "paper",
    title: "sugar cane for my library's books",
    // (a few canes picked up on the way are no turn's work: they set it back to low for days, nothing planted)
    batch: 16,
    left: paperLeft,
    // (its canes want planting soon: they take days to grow)
    least: "normal",
    run: async () => {
      const { myCanes, tendCanes } = await import("./canes");
      const tended = await tendCanes();
      if (tended.ok || myCanes().length > 0) return tended;
      const r = await acquire("sugar_cane", carried(["sugar_cane"]) + Math.min(paperLeft(), 32), liveWorld);
      return r.ok ? ok() : r;
    },
  },
  { id: "bookshelves", title: "bookshelves round my enchanting table", batch: 3, left: () => shelvesLeft() ?? 0, run: () => addShelves(5), daily: true },
  { id: "enchanting", title: "enchanting my gear", batch: 1, left: enchantingLeft, run: enchantGear },
  // The chests in each of its buildings, tidied like its shelter's (skills/chestCare)
  { id: "building_chests", title: "tidying the chests in my buildings", batch: 1, left: buildingChestsToTidy, run: tidyBuildingChests, daily: true },
  // Its shelter's bulky stock out to its buildings' chests once it's nearly full (skills/spreadStores)
  { id: "spread_stores", title: "moving stock from my shelter to my buildings' chests", batch: 9, left: storesToSpread, run: spreadStores },
  {
    id: "scaffolding",
    title: "taking down my scaffolding",
    batch: 8,
    left: scaffoldsLeft,
    run: async () => {
      const did = await tidyScaffolds();
      return did > 0 ? ok({ did }) : fail("unreachable", "I couldn't take any of it down");
    },
    // (never low: what stands about the land is blocks it left there, and the first thing one sees)
    least: "normal",
  },
  { id: "clearing", title: "clearing the trees and other plants round my home", batch: 4, left: treeLogsLeft, run: clearAroundHome },
  // Worn tools of a kind in its chests put together (skills/mergeTools)
  { id: "worn_tools", title: "putting my worn tools together", batch: 1, left: () => kindsToLookAt().length, run: mergeToolsInChests },
  // Its raw food cooked, its beetroot made into soup, its wheat into bread (skills/kitchen)
  {
    id: "kitchen",
    title: "cooking at home",
    batch: 6,
    left: kitchenLeft,
    run: cookAtHome,
  },
  // Fish from open water near home, by day, till it has its stock of them (skills/fishing)
  {
    id: "fishing",
    title: "fishing",
    // (a bite comes every 5 to 30 seconds: 4 fish is a useful turn's work)
    batch: 4,
    left: fishLeft,
    missing: () => (carried(["fishing_rod"]) + storedNear("fishing_rod") > 0 || carried(["string"]) + storedNear("string") >= 2 ? null : "a fishing rod (2 string)"),
    get: async () => acquire("fishing_rod", 1, liveWorld),
    // (with time to get there and fish before dusk: set off just before, it cast once and went home)
    now: () => bot.time?.timeOfDay === undefined || daylightFor(bot.time.timeOfDay, FISHING_TICKS),
    run: async () => {
      const { fishingTrip } = await import("./fishing");
      const caught = await fishingTrip();
      return caught > 0 ? ok({ did: caught }) : fail("not_found", "caught no fish (no open water near home with a shore, it got dark, or mobs came close)");
    },
  },
  // Every chest of its home looked into once a week, and one it has never opened at once: what it plans by is what's really there
  { id: "home_chests", title: "looking into my chests at home", batch: 1, left: () => chestsDue().length, run: checkHomeChests },
];

// Fish it keeps, raw and cooked; with no water near home, it looks again after this many game days
const FISH = ["cod", "salmon", "cooked_cod", "cooked_salmon"];
// Daylight a fishing turn wants left when it sets off (ticks: 4 minutes)
const FISHING_TICKS = 4_800;
const NO_WATER_DAYS = 7;

/** Fish still to catch for its stock; 0 with no open water near its home (looked for lately). */
function fishLeft(): number {
  const known = getMemory().fishing;
  if (known?.none !== undefined && gameDay() - known.none < NO_WATER_DAYS) return 0;
  const have = FISH.reduce((n, f) => n + carried([f]) + storedNear(f), 0);
  return Math.max(0, STOP_COLLECTING.fish - have);
}

// Its chests at home are all looked into this often (game days)
const CHESTS_EVERY = 7;
// Its shelter's chests are this near its shelter
const SHELTER_CHESTS = 8;
// One looked into this lately (stored into, taken from) is known already
const SEEN_LATELY_MS = 20 * 60_000;

/**
 * Its chests and barrels at home: its shelter's, and every one in the plans
 * of the houses it built (never its mine's), with what it remembers of each
 * (nothing: it placed it and never looked in, or never knew of it).
 */
export function chestsAtHome(): Array<{ at: Vec3; known: KnownChest | null }> {
  const home = shelter();
  const known = loadChests().filter((c) => c.dimension === "overworld");
  const find = (p: Vec3): KnownChest | null => known.find((c) => isChestAt(c, { x: p.x, y: p.y, z: p.z, dimension: "overworld" })) ?? null;
  const byShelter = home ? known.filter((c) => new Vec3(home.x, home.y, home.z).distanceTo(new Vec3(c.x, c.y, c.z)) <= SHELTER_CHESTS).map((c) => new Vec3(c.x, c.y, c.z)) : [];
  const out: Array<{ at: Vec3; known: KnownChest | null }> = [];
  // (and its store by the house it's building: things are put in there too)
  const depot = (getMemory().building?.depot?.chests ?? []).map((c) => new Vec3(c.x, c.y, c.z));
  for (const p of [...byShelter, ...houseChestCells(), ...depot]) {
    const c = find(p);
    // (a double chest once: by its record, either half)
    if (out.some((o) => o.at.equals(p) || (c !== null && o.known === c))) continue;
    out.push({ at: p, known: c });
  }
  return out;
}

/** Those due a look: all of them once a week, else the ones it has never looked into. */
function chestsDue(): Array<{ at: Vec3; known: KnownChest | null }> {
  const all = chestsAtHome();
  if (gameDay() - (getMemory().chestsChecked ?? 0) >= CHESTS_EVERY) return all;
  return all.filter((c) => c.known === null || c.known.contents === null);
}

/** Every chest of its home that's due looked into, the nearest next each time. */
async function checkHomeChests(): Promise<ActionResult> {
  const back = await comeHome();
  if (!back.ok) return back;
  const weekly = gameDay() - (getMemory().chestsChecked ?? 0) >= CHESTS_EVERY;
  let todo = chestsDue().filter((c) => c.known === null || c.known.contents === null || Date.now() - c.known.seenAt > SEEN_LATELY_MS);
  let looked = 0;
  let failed = 0;
  while (todo.length > 0) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    const me = bot.entity.position;
    todo.sort((a, b) => me.distanceTo(a.at) - me.distanceTo(b.at));
    const c = todo.shift()!;
    if (await lookIntoAt(c.at)) looked++;
    else failed++;
    // (the other half of a double chest it just looked into)
    todo = todo.filter((o) => !(o.known && c.known && o.known === c.known));
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (failed && !looked) return fail("unreachable", `I couldn't open any of the ${failed} remaining chests`);
  if (weekly) await updateMemory({ chestsChecked: gameDay() });
  report(`I've looked into ${looked} of my chests at home.${failed ? ` I couldn't open ${failed} others.` : ""}`);
  return ok();
}

/** Up out of its mine by its stairs, and home from further off. */
export async function comeHome(): Promise<ActionResult> {
  await (await import("./mine")).upFromTheMine();
  if (isCommandCancelled()) return fail("aborted", "stopped");
  const home = shelter();
  return home && bot.entity.position.distanceTo(new Vec3(home.x, home.y, home.z)) > NEAR_HOME ? enterShelter() : ok();
}

// --- Their turns --------------------------------------------------------------------

export const CHORE_PREFIX = "chore: ";
const TURN_MAX_MS = 15 * 60_000;
const LOOK_EVERY_MS = 2 * 60_000;
let lookedAt = 0;

/** A new connection: looks again at once. */
export function resetChoreLooks(): void {
  lookedAt = 0;
}

function leftNow(c: Chore): number | null {
  try {
    return dimensionNow() === "overworld" && shelter() !== null ? c.left() : null;
  } catch (error) {
    console.log(`Chores: couldn't look at ${c.title}: ${(error as Error).message}`);
    return null;
  }
}

/** Looks at one chore and keeps its wait. True when it counts as done since the last look. */
async function look(c: Chore): Promise<boolean> {
  const before = getMemory().choreWaits?.[c.id];
  const { wait, done } = afterLook(before, gameDay(), leftNow(c), c.batch);
  if (JSON.stringify(wait) === JSON.stringify(before)) return false;
  await setWait(c.id, wait);
  const [was, now] = [levelFor(before?.waited ?? 0, "low", c.most), levelFor(wait.waited, "low", c.most)];
  if (now !== was && now !== "low") report(`${capital(c.title)}: waited ${wait.waited} days, ${now} priority now.`);
  else if (done && was !== "low") console.log(`Chores: ${c.title} done; low priority again.`);
  return done;
}

const capital = (s: string): string => s[0]!.toUpperCase() + s.slice(1);
const setWait = (id: string, wait: Wait): Promise<void> => updateMemory({ choreWaits: { ...getMemory().choreWaits, [id]: wait } });
const change = (id: string, part: Partial<Wait>): Promise<void> => setWait(id, { day: gameDay(), waited: 0, ...getMemory().choreWaits?.[id], ...part });

/** Counts its chores' waits (called often; it looks every couple of minutes). */
export async function lookAtChores(): Promise<void> {
  // (past its first day: a dark spot or a hole at home holds their turns up, not the count)
  if (!(tier1Reached() || reachedAt()["tier1"]) || Date.now() - lookedAt < LOOK_EVERY_MS) return;
  lookedAt = Date.now();
  // (a turn for everything else between them, and the slow one named: one
  // look of 42 seconds froze it till the server dropped it)
  const { breathe } = await import("../core/chunks");
  for (const c of CHORES) {
    const t0 = Date.now();
    await look(c);
    if (Date.now() - t0 > SLOW_LOOK_MS) console.log(`Chores: looking at "${c.id}" took ${Date.now() - t0} ms.`);
    await breathe();
  }
}

// A chore's look this long or longer is logged
const SLOW_LOOK_MS = 1_000;

/** True when a chore may go before its plan: its basics are fine, and it hasn't had one today. */
const mayHaveTurn = (): boolean => getMemory().choreTurn?.day !== gameDay() && basicsFine();

/** True with its basics fine (food, tools, a home) and nothing after it: the rest of its life may go on. */
export function basicsFine(): boolean {
  return (
    dimensionNow() === "overworld" &&
    workingTime() &&
    tier1Reached() &&
    shelter() !== null &&
    toolTier("pickaxe") >= TIER.stone &&
    foodPoints() >= STARVING_FOOD &&
    fitForTheMine(bot.health ?? 20, foodPoints()).ok
  );
}

/** The chore whose turn it is now, as a task; null when there's none. `between`: no plan step is left to do. */
export function choreTurn(between: boolean, goOn: () => boolean): TaskSpec | null {
  for (const [id, until] of furnacesUntil) if (Date.now() > until + FURNACES_FORGET_MS) furnacesUntil.delete(id);
  const daily = dailyTurn(goOn);
  if (daily) return daily;
  if (!mayHaveTurn()) return null;
  const waiting = CHORES.flatMap((c) => {
    const wait = getMemory().choreWaits?.[c.id];
    if ((furnacesUntil.get(c.id) ?? 0) > Date.now()) return []; // what it takes is in its furnaces
    if (c.now && !c.now()) return [];
    return wait && levelFor(wait.waited, c.least) !== "low" ? [{ id: c.id, wait, missing: (c.missing?.() ?? null) !== null, ...(c.least ? { least: c.least } : {}), ...(c.most ? { most: c.most } : {}) }] : [];
  });
  const id = whoseTurn(waiting, gameDay(), between);
  const chore = CHORES.find((c) => c.id === id);
  return chore ? turnTask(chore, goOn) : null;
}

/** A daily chore with work left that hasn't had today's turn, as a task; null when there's none. */
function dailyTurn(goOn: () => boolean): TaskSpec | null {
  if (!basicsFine()) return null;
  const day = gameDay();
  const c = CHORES.find((k) => {
    const wait = getMemory().choreWaits?.[k.id];
    return k.daily && (wait?.left ?? 0) > 0 && wait?.tried !== day && (!k.now || k.now()) && (k.missing?.() ?? null) === null;
  });
  return c ? turnTask(c, goOn) : null;
}

// Chores whose things are in its furnaces, and until when
const furnacesUntil = new Map<string, number>();
const FURNACES_FORGET_MS = 30 * 60_000;

/**
 * True while it's still the game day a turn began on (`day`, at time of day
 * `time`): the day's count goes up with the clock's next tick, after a turn
 * cut off by the night is taken up again, so a clock that reads earlier than
 * at the start went round as well. Pure.
 */
export const sameGameDay = (day: number, time: number, dayNow: number, timeNow: number): boolean => dayNow === day && timeNow >= time;

// Times it has woken from its bed (the game's own word, at once: the day's
// count and the note of its rest day both caught up only after the turn cut
// off by the night was back in line, and fishing went on into the next day)
let wakes = 0;
/** It woke from its bed (index: the bot's "wake" event). */
export const noteWake = (): void => {
  wakes++;
};

function turnTask(c: Chore, goOn: () => boolean, day = gameDay(), time = bot.time?.timeOfDay ?? 0, woke = wakes): TaskSpec {
  return {
    name: `${CHORE_PREFIX}${c.title}`,
    bucket: Bucket.Self,
    maxMs: TURN_MAX_MS,
    run: () => takeTurn(c),
    // Cut off by something more urgent: on with it afterwards, the same game
    // day only (a turn is one a day: fishing, hunting spiders for its rod's
    // string, was cut off each night and went on each morning, all day long)
    // (and no night slept since: woken, the turn was back before the clock
    // or the day's count had moved on)
    resume: () => (sameGameDay(day, time, gameDay(), bot.time?.timeOfDay ?? time) && wakes === woke && goOn() && workingTime() && (c.daily || c.least !== undefined || (getMemory().choreWaits?.[c.id]?.waited ?? 0) >= RAISE_AFTER) ? turnTask(c, goOn, day, time, woke) : null),
  };
}

async function takeTurn(c: Chore): Promise<void> {
  const day = gameDay();
  const wait = getMemory().choreWaits?.[c.id];
  const tried = wait?.tried;
  const waited = wait ? waitedFor(wait, day, c.least) : 0;
  // Its day's turn, failed until it's done: cut short (stuck, too long), it waits for another day
  // (a daily one's turn is its own: the day's one chore still goes)
  if (!c.daily) await updateMemory({ choreTurn: { day } });
  await change(c.id, { tried: day, failed: true });
  // (cut off and on with it now: said already)
  if (tried !== day && !furnacesUntil.has(c.id)) report(c.daily ? `${capital(c.title)}: today's turn.` : `${capital(c.title)}: waited ${waited} days, so that's next.`);
  const done = async (): Promise<void> => {
    report(c.daily ? `Done for today: ${c.title}.` : `Done for now: ${c.title}. It's low priority again.`);
    await note(`Did a chore that had waited ${waited} days: ${c.title}.`);
  };

  const missing = c.missing?.() ?? null;
  if (missing !== null && c.get) {
    report(`${capital(c.title)}: I need more first (${missing}).`);
    const got = await c.get();
    if (isCommandCancelled()) return;
    if (await look(c)) return done();
    if (await inFurnaces(c, got, tried)) return;
    const still = c.missing?.() ?? null;
    if (still !== null) return failed(c, `still missing: ${still}${got.ok ? "" : ` (${describeFailure(got)})`}`);
  }

  // All of them are up top by its home
  const home = await comeHome();
  if (isCommandCancelled()) return;
  if (!home.ok) return failed(c, `I couldn't get home (${describeFailure(home)})`);
  // Seen from here, done already or nothing to do: another may have today's turn
  const before = await look(c);
  const nothing = leftNow(c) === 0;
  if (nothing) await setWait(c.id, { day, waited: 0, left: 0, tried: day });
  if (before || nothing) return c.daily ? undefined : updateMemory({ choreTurn: undefined });
  const leftBefore = leftNow(c);
  const result = await c.run();
  if (isCommandCancelled()) return;
  // A visit can rule out every remaining block without removing one.
  // Don't let the smaller list count as a successful turn.
  if (c.id === "scaffolding" && !result.ok) {
    const left = leftNow(c);
    if (left !== null) await change(c.id, { left });
    return failed(c, describeFailure(result));
  }
  if (await look(c)) return done();
  // (what it says it did: what's left counts the next road too, planned as soon as one is paved;
  // or what's left now against before: the count between tasks may have taken it in already)
  const said = result.ok ? Number((result.value as { did?: number } | undefined)?.did ?? 0) : 0;
  const leftAfter = leftNow(c);
  const did = Math.max(said, leftBefore !== null && leftAfter !== null ? leftBefore - leftAfter : 0);
  // (a turn's work, or all there was: 2 raw beef in its furnaces was all of its kitchen's)
  if (did >= c.batch || (did > 0 && leftBefore !== null && did >= leftBefore)) {
    const left = leftNow(c);
    await setWait(c.id, { day, waited: 0, tried: day, ...(left !== null ? { left } : {}) });
    return done();
  }
  if (await inFurnaces(c, result, tried)) return;
  await failed(c, result.ok ? "not enough of it got done" : describeFailure(result));
}

/** True when what a chore takes is still in its furnaces: that was no turn (`tried`: its last one), it has it once that's done. */
async function inFurnaces(c: Chore, result: ActionResult<unknown>, tried: number | undefined): Promise<boolean> {
  if (result.ok || result.reason !== "smelting") return false;
  furnacesUntil.set(c.id, result.until ?? Date.now() + 60_000);
  await change(c.id, { tried, failed: undefined });
  await updateMemory({ choreTurn: undefined });
  return true;
}

/** Its turn came to nothing: it keeps its level and goes again another day. */
async function failed(c: Chore, why: string): Promise<void> {
  report(`Couldn't do ${c.title}: ${why}. I'll try again another day.`);
  await note(`Couldn't do the chore ${c.title}: ${why}.`);
}
