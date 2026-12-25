// Path: src/skills/milestones.ts
// The milestone list (Phase 6), replacing the two unused progression lists.
// Each milestone has a done-check computed from what the bot has right now
// (skills/capabilities: a lost pickaxe or a broken bed undoes it) and the
// steps that get it there. Tier 1 is a player's first day: wooden tools, a
// shelter, stone tools, food, a bed (spawn point set) and the shelter set up with its
// stuff put away. Later tiers are listed for Phase 7 to plan toward.

import { breedingPairs } from "./penned";
import { GAME_ANIMALS } from "../actions/hunting";
import { spareGear, storedInReach, storeItems } from "../actions/storage";
import { onMyStands } from "./armorStands";
import { gearIsLeft, leftGear, myChestsHere } from "./tripGear";
import { bagNearlyFull } from "../core/bag";
import { bot } from "../core/body";
import { STORAGE_BLOCKS } from "../core/containers";
import { describeFailure, fail, ok, type ActionResult } from "../core/result";
import { report } from "../core/narrator";
import { getMemory, updateMemory } from "../managers/persistenceManager";
import { acquire } from "./acquire";
import { TOOLS, type Tool } from "./gearUp";
import { liveWorld, SOURCES } from "./world";
import { clearAroundHome, homeCleared } from "./clearing";
import { bridgeBuilt, bridgeDone, buildBridge } from "./bridge";
import { isCommandCancelled } from "../core/commandContext";
import { bestWool, foodPoints, hasBed, RAW_FOOD, shelter, TIER, toolTier } from "./capabilities";
import { buildShelter, chestInPlace, enterShelter, inShelterRoom, placeShelterTable, setupTheShelter, shelterIntact, shelterSlots } from "../actions/building";
import { branchMine, COAL, digMine, IRON, myMine, PAVING, paveMineStairs, stairsPaved, unpavedSteps } from "./mine";
import { ENDGAME_MILESTONES } from "./endgame/milestones";
import { chooseHome, homeChosen, timeToLook } from "./homeSite";
import { knownPortalFirst } from "./endgame/obsidianTrip";
import { homeLit, homeLitSeen, lightUpHome } from "./lighting";
import { bakeBread, farmRipe, FIELDS_WANTED, makeFarm, myFarm, myFarms, nextFieldWaits, tendFarm } from "./farm";
import { reinforceShelter, shelterSeen, shelterWeakCells } from "./reinforce";
import { dimensionNow, endgame } from "./endgame/state";
import { goTo, knownBlock, someoneIn } from "../core/primitives";
import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { catalog } from "../core/catalog";
import { breakBlockAtResult } from "../actions/blockBreaking";
import { placeBlockResult } from "../actions/blockPlacing";
import { bedToMoveTo, firstHouseBuilt, firstHouseStep } from "../building/myHouse";
import { pickupNearbyItems } from "../actions/pickup";
import { daylight, workingTime } from "../core/daylight";
import { KEEP, STOP_COLLECTING } from "../core/limits";

export type Milestone = {
  id: string;
  /** For chat: "stone tools". */
  title: string;
  tier: number;
  /** Milestones that must be done first (the owner's order: shelter, stone tools, furniture, then the mine). */
  requires?: string[];
  done: () => boolean;
  /** Gets it done (bounded; a failure says why). */
  achieve: () => Promise<ActionResult>;
  /**
   * Where it's worked on: "overworld" (the default: its shelter, its mine,
   * its first day) or "any" (the late game's, which travel between
   * dimensions themselves). In the Nether or the End an overworld milestone
   * isn't even checked (its shelter's blocks aren't there).
   */
  dimension?: "overworld" | "any";
  /**
   * Really achieved, for the announcement and the record, when `done()`
   * also means "nothing to do yet" (paved stairs with under 200 cobblestone:
   * it announced them on a new world's first minute). Defaults to `done()`.
   */
  reached?: () => boolean;
  /**
   * Worth doing in its turn, but never holding its tier up when it can't be
   * done now (it failed and waits, or what it needs isn't there): the lit
   * ground's grades and the farm. Review: a grade with a spot it could
   * never reach held the bot's whole day.
   */
  optional?: boolean;
  /**
   * A supply that gets used up (food, the stone tools, coal, torches, the
   * bucket): restocked in its turn when it runs low, but once it has been
   * reached, running low never holds its tier (and what comes after) up.
   * Review: eating below the food mark reopened the first day, froze every
   * tier above it and switched the day planner off.
   */
  supply?: boolean;
  /**
   * What grows back (the plants round its home): done again in its turn, but
   * once reached, that never holds its tier up either.
   */
  growsBack?: boolean;
  /**
   * Low priority, like a player's chores on a quiet day: done only when
   * nothing else on its list can be done now (owner: reinforcing the
   * shelter with smooth stone ran ahead of iron, "it must be just a low
   * priority idle thing"). Never holds a tier up; the day plan can't put it
   * ahead of the rest of its tier either.
   */
  idle?: boolean;
  /** Why it waits for something else of its own (the portal for its obsidian trip), or null: no failure, and it isn't picked meanwhile. */
  waits?: () => string | null;
};

/** True when a milestone can be checked and worked on in the dimension it's in now. */
export function milestoneHere(m: Milestone): boolean {
  return m.dimension === "any" || dimensionNow() === "overworld";
}

const FOOD_STOCK = 20; // food points carried: a couple of days' eating
// Hunting for the stock: only animals this close (no long trips after them)
const NEAR_HUNT = 32;
// Carrying less than this: starving (apples from leaves are worth the trouble)
// Starving with nothing near: how far it may walk for an animal (by day)
const FAR_HUNT = 150; // owner: animals scanned for 150 blocks round
// Health it needs for a walk out to a herd by day (owner: cows and pigs 50
// to 80 blocks off while it starved for an hour at home; at 14 it never
// went, as starving kept its health down). Starving, it goes whatever its health.
const WALK_HEALTH = 8;
// With nothing left to eat, a single animal is worth a walk this long
const LONE_HUNT = 64;
// Its health only comes back from this much food up
const FOOD_TO_HEAL = 18;
// Food points kept in its chests at home on top of what it carries (owner:
// a reserve in the storages)
export const STORE_RESERVE = 30;
export const STARVING_FOOD = 6;
// Once stocked, eating doesn't undo it: only below half does it go hunting
// again (it announced the stock, ate while cooking, and reported "only 17")
const foodTarget = (): number => (reachedAt()["food"] ? FOOD_STOCK / 2 : FOOD_STOCK);

/** Gets each item in turn with the planner ("2 stone_pickaxe" for two); stops at the first it can't get. */
async function getAll(items: string[], world = liveWorld): Promise<ActionResult> {
  for (const entry of items) {
    const [n, item] = /^\d+ /.test(entry) ? [Number(entry.split(" ")[0]), entry.split(" ")[1]!] : [1, entry];
    const have = bot.inventory.items().filter((i) => i.name === item).reduce((c, i) => c + i.count, 0);
    if (have >= n) continue;
    const result = await acquire(item, n, world);
    if (!result.ok) return result;
  }
  return ok();
}

/** What it can get things with from its bag and its chests alone: nothing is mined, cut or hunted. */
const fromItsChests = (): typeof liveWorld => ({ ...liveWorld, sources: SOURCES.filter((s) => s.name === "taking from my chests") });

/** Pickaxes it carries of at least `tier` (a spare for mining: one wears out). */
const pickaxesOfTier = (tier: number): number =>
  bot.inventory.items().filter((i) => catalog().toolKind(i.name) === "pickaxe" && catalog().toolTier(i.name) >= tier).length;

const STONE_TOOL_COST: Record<"pickaxe" | "axe" | "shovel" | "sword", { stone: number; sticks: number }> = {
  pickaxe: { stone: 3, sticks: 2 },
  axe: { stone: 3, sticks: 2 },
  shovel: { stone: 1, sticks: 2 },
  sword: { stone: 2, sticks: 1 },
};
const TOOL_STONE = /^(cobblestone|cobbled_deepslate|blackstone)$/;

/**
 * True when what it carries makes the stone tools it still lacks (stone,
 * sticks or wood for them, and planks for its shelter's table if it has
 * none): work for the night in its shelter, no trip out (game test: no stone
 * tools yet at dusk, so no furnishing, and it stood in its room all night).
 */
export function stoneToolsFromBag(): boolean {
  const items = bot.inventory.items();
  const count = (test: (name: string) => boolean): number => items.filter((i) => test(i.name)).reduce((n, i) => n + i.count, 0);
  let stone = 0;
  let sticks = 0;
  const lack = (["axe", "shovel", "sword"] as const).filter((k) => toolTier(k) < TIER.stone);
  const picks = Math.max(0, 2 - pickaxesOfTier(TIER.stone));
  for (const k of lack) {
    stone += STONE_TOOL_COST[k].stone;
    sticks += STONE_TOOL_COST[k].sticks;
  }
  stone += picks * STONE_TOOL_COST.pickaxe.stone;
  sticks += picks * STONE_TOOL_COST.pickaxe.sticks;
  if (stone === 0) return false; // nothing to make
  const slots = shelterSlots();
  const tablePlanks = slots?.table && knownBlock(slots.table)?.name !== "crafting_table" && count((n) => n === "crafting_table") === 0 ? 4 : 0;
  // In stick-sized pieces: a plank makes 2 sticks, a log 4 planks
  const wood = count((n) => n === "stick") + 2 * count((n) => catalog().isPlanks(n)) + 8 * count((n) => catalog().isLog(n));
  return count((n) => TOOL_STONE.test(n)) >= stone && wood >= sticks + 2 * tablePlanks;
}

/** Food: berries, then hunting, then cooking what it caught. */
export async function stockFood(options: { emergency?: boolean } = {}): Promise<ActionResult> {
  // Starving is starving whoever asked: the day plan's food step too may go
  // further for animals (game test: the plan's step only picked leaves again)
  const emergency = options.emergency || (bot.food ?? 20) <= 6;
  const { pickBerries } = await import("../commands/StarterKit");
  const { execute: hunt } = await import("../commands/Hunting");
  const { cookFood } = await import("../actions/cooking");
  const { collectFromOvens, cookingFoodPoints } = await import("../actions/furnaces");
  // Food it left cooking counts, unless it's hungry now (then it's taken out first)
  const short = (): boolean => foodPoints() + (hungryNow() ? 0 : cookingFoodPoints()) < FOOD_STOCK && !isCommandCancelled();
  const byDay = daylight;
  const needsHunt = (): boolean => {
    if (!short() || (enoughForMeals() && !(emergency && foodPoints() === 0))) return false;
    const pairs = breedingPairs();
    return [...GAME_ANIMALS].some((name) => !pairs.has(name));
  };
  // What's done in a furnace it left cooking comes out first (all of what's
  // ready when hungry)
  await collectFromOvens(hungryNow());
  // Owner: a stock of cooked food, and hunting isn't a way to keep one (it
  // walked 100-plus blocks after single sheep and chickens, through caves,
  // and died). Lasting sources first, in this order:
  // 1. cooked food in its own chests; raw meat and fish (carried or stored) cooked
  await foodFromChests();
  if (short() && hasRawFood()) await cookTheMeat(cookFood);
  // Hungry (its own hunger, or next to nothing to eat): food it can eat
  // soon, nothing that only feeds it later (game test: starving, it broke
  // grass for seeds for 6 minutes to make a farm, then 107 oak leaves for
  // no apple, and starved to death without ever going for the animals near)
  if (hungryNow()) {
    // (the wheat it has first, in its chests too)
    if (short()) await bakeBread(true);
    if (short() && myFarm() && farmRipe(true) > 0) await tendFarm(true);
    if (short()) await pickBerries();
    if (short()) await cocoaAndCookies();
    if (short()) await wildFood();
    if (needsHunt()) await hunt({ maxDistance: NEAR_HUNT, mobType: null, count: 4, upTo: null, walkFar: false });
    // Starving with nothing near (game test: it starved twice, no animal
    // within 32): by day the walk may go further, to animals out under the
    // sky up to FAR_HUNT away; dying of hunger is the bigger risk
    if (emergency && foodPoints() === 0 && !hasRawFood() && byDay() && needsHunt()) {
      const { knownAnimals } = await import("../actions/hunting");
      const { isGame } = await import("../actions/hunting");
      // The one it would walk to (the nearest it would really take) within reach
      const near = knownAnimals().filter((p) => isGame(p, null))[0];
      const goFar = near !== undefined && near.distance <= FAR_HUNT;
      if (goFar) await huntTheHerd(true, hunt);
      // None known at all (game test: "0 in sight or earshot", starving):
      // it walks off to look, a few legs out, and hunts what it finds
      else {
        const { exploreFor, animalsInSight, ANIMAL_WALK } = await import("./explore");
        if (await exploreFor("animals", animalsInSight, 3, ANIMAL_WALK / 3)) await hunt({ maxDistance: NEAR_HUNT, mobType: null, count: 3, upTo: null, walkFar: true });
      }
    }
    if (hasRawFood()) await cookTheMeat(cookFood);
    if (short()) {
      const { goFishing } = await import("./fishing");
      if ((await goFishing()) > 0) await cookTheMeat(cookFood);
    }
    // Apples from oak leaves: off (owner, 2026-11-27: breaking leaves isn't
    // productive; one leaf in 200 drops an apple, and it eats rotten flesh now)
    // if (foodPoints() < STARVING_FOOD && byDay() && !isCommandCancelled()) {
    //   const { applesFromLeaves } = await import("./apples");
    //   await applesFromLeaves();
    // }
  }
  // Fed: the lasting sources. Its farm tended, or made now (a bucket, by day)
  if (short() && myFarm()) await tendFarm();
  if (short() && myFarms().length < FIELDS_WANTED && byDay() && !hungryNow()) {
    const made = await makeFarm();
    if (!made.ok) console.log(`Food: no farm yet (${describeFailure(made)}).`);
  }
  // Berries, cocoa (cookies with wheat); fishing (a rod, or string for one, and open water near)
  if (short()) await pickBerries();
  if (short()) await cocoaAndCookies();
  if (short()) await wildFood();
  if (short()) {
    const { goFishing } = await import("./fishing");
    if ((await goFishing()) > 0) await cookTheMeat(cookFood);
  }
  // Last: animals close by (no exploring for them); by day, one it knows of
  // out under the sky within RESTOCK_HUNT too (game test: pigs 47 blocks off,
  // the restock hunted only within 32, and it sat with no food, refusing
  // the mine)
  if (needsHunt()) await hunt({ maxDistance: NEAR_HUNT, mobType: null, count: null, upTo: huntCount(stockShortfall()), walkFar: false });
  // The herds it knows of, by day: enough for its stock and the reserve at home
  if (needsHunt() && !hasRawFood() && byDay() && !isCommandCancelled()) await huntTheHerd(emergency, hunt);
  if (hasRawFood()) await cookTheMeat(cookFood);
  // What's over its carried stock goes in its chests at home: the reserve
  await storeFoodReserve();
  return foodPoints() >= foodTarget() ? ok() : fail("missing_items", `only ${foodPoints()} food points ready to eat; nothing more near home today`);
}

/** Food points short of its carried stock and the reserve in its chests near home (as last seen). */
/** A full stock of ready meals is enough. Hunting just to fill the reserve can wait. */
export const enoughForMeals = (): boolean => foodPoints() >= FOOD_STOCK || stockShortfall() <= STORE_RESERVE;

function stockShortfall(): number {
  const foods = (bot.registry.foodsByName ?? {}) as Record<string, { foodPoints?: number }>;
  const stored = READY_FOOD.reduce((n, name) => n + (foods[name]?.foodPoints ?? 2) * storedInReach(name), 0);
  return Math.max(0, FOOD_STOCK + STORE_RESERVE - foodPoints() - stored);
}

/**
 * Animals to take for `need` food points: about 6 a head once cooked (a cow
 * or a pig 8 or more, a chicken or a sheep 6 or less), at least 3, at most
 * 10 in one go. Pure.
 */
export function huntCount(need: number): number {
  return Math.max(3, Math.min(10, Math.ceil(need / 6)));
}

/**
 * Whether to walk out to the animals it knows of: by day, the nearest within
 * FAR_HUNT, two or more animals together there (`herd`) unless it's
 * starving (owner: not 100 blocks after one chicken), and fit enough for the walk (starving it goes anyway: hunger
 * takes its health down too). With nothing to eat (`noFood`) one animal
 * within LONE_HUNT will do; when it can't heal without a meal either
 * (`cantHeal`), waiting for its health would be waiting for good. Pure.
 */
export function walkToHerd(nearest: number | null, herd: number, health: number, starving: boolean, noFood: boolean, cantHeal: boolean): boolean {
  if (nearest === null || nearest > FAR_HUNT) return false;
  if (nearest > (noFood ? LONE_HUNT : NEAR_HUNT) && herd < 2 && !starving) return false;
  return starving || cantHeal || health >= WALK_HEALTH;
}

/** Out to the herd it knows of, hunting enough for its stock and reserve (leaving a pair of each kind). */
async function huntTheHerd(emergency: boolean, hunt: (args: Record<string, unknown>) => Promise<unknown>): Promise<void> {
  const { knownAnimals, isGame } = await import("../actions/hunting");
  if (enoughForMeals() && foodPoints() > 0) return;
  const game = knownAnimals().filter((p) => isGame(p, null));
  const first = game[0];
  const at = first ? bot.entities[first.id]?.position : undefined;
  // The animals round the nearest one (it takes them all: no breeding pairs
  // left in the wild, owner)
  const there = at ? game.filter((p) => bot.entities[p.id]?.position && bot.entities[p.id]!.position.distanceTo(at) <= 32) : [];
  const herd = there.length;
  const starving = emergency || (bot.food ?? 20) <= STARVING_FOOD;
  const noFood = foodPoints() === 0 && !hasRawFood();
  const cantHeal = noFood && (bot.food ?? 20) < FOOD_TO_HEAL;
  // None within 150 blocks (owner): a walk of up to 75 in one direction over
  // dry land to look, then the hunt there
  if (!first && (starving || cantHeal || (bot.health ?? 20) >= WALK_HEALTH)) {
    const { exploreFor, animalsInSight, ANIMAL_WALK } = await import("./explore");
    if (!(await exploreFor("animals", animalsInSight, 3, ANIMAL_WALK / 3))) return;
    return huntTheHerd(emergency, hunt);
  }
  if (!walkToHerd(first?.distance ?? null, herd, bot.health ?? 20, starving, noFood, cantHeal)) {
    if (first) console.log(`Food: not walking to the ${first.name} ${Math.round(first.distance)} blocks off (${herd} there, health ${Math.round(bot.health ?? 0)}).`);
    return;
  }
  const count = huntCount(stockShortfall());
  console.log(`Food: out to the ${herd > 1 ? "herd" : first!.name} ${Math.round(first!.distance)} blocks off for ${count} animals (a stock and a reserve at home).`);
  await hunt({ maxDistance: NEAR_HUNT, mobType: null, count: null, upTo: count, walkFar: true });
}

/**
 * Put spare meals away at home. Keep the same stock the next visit would
 * take out. Raw meat waits for cooking.
 */
export async function storeFoodReserve(): Promise<void> {
  const foods = (bot.registry.foodsByName ?? {}) as Record<string, { foodPoints?: number }>;
  const carried = READY_FOOD.map((name) => ({ name, count: carriedOf([name]), points: foods[name]?.foodPoints ?? 2 })).filter((f) => f.count > 0);
  const { depositAt, MAX_CHESTS, ownChest, slotsOf, slotsUsed, stackSize, storedInReach } = await import("../actions/storage");
  const keep = foodToKeep(carried, FOOD_STOCK, mealStock(storedInReach));
  const surplus = () => carried.filter((f) => carriedOf([f.name]) > (keep[f.name] ?? 0));
  const home = shelterSlots();
  if (!home || !surplus().length || isCommandCancelled()) return;
  const { chestsAtHome } = await import("./choreTurns");
  const here = bot.entity.position;
  const chests = chestsAtHome()
    .filter(({ at, known }) => known && ownChest(known) && STORAGE_BLOCKS.has(knownBlock(at)?.name ?? ""))
    .sort((a, b) => here.distanceTo(a.at) - here.distanceTo(b.at));
  // A newly built shelter can have chests that have never been opened.
  if (!chests.length) {
    const first = home.chests.find((c) => knownBlock(c)?.name.endsWith("chest"));
    if (first) chests.push({ at: new Vec3(first.x, first.y, first.z), known: null });
  }
  let stored = 0;
  let tried = 0;
  for (const { at, known } of chests) {
    if (isCommandCancelled() || tried >= MAX_CHESTS) break;
    const left = surplus();
    if (!left.length) break;
    // A full chest may still have room in a stack of the same food.
    const items = known?.contents;
    if (known && items && slotsUsed(items) >= slotsOf(known) && !left.some(({ name }) => (items[name] ?? 0) % stackSize(name) > 0)) continue;
    tried++;
    const put = await depositAt(at, (name) => name in keep, keep, true);
    stored += put.stored;
    if (put.problem) console.log(`Food: couldn't store the reserve at ${at}: ${put.problem}.`);
  }
  if (stored > 0) report(`Put ${stored} food in my chests at home as a reserve.`);
}

/**
 * Keep the usual stack first. When it falls short, fill the gap with the
 * most nourishing meals left in the bag.
 */
export function foodToKeep(carried: Array<{ name: string; count: number; points: number }>, points: number, stock?: { name: string; count: number }): Record<string, number> {
  const keep: Record<string, number> = {};
  let left = points;
  const main = carried.find((f) => f.name === stock?.name);
  if (main && stock) {
    keep[main.name] = Math.min(main.count, stock.count);
    left -= keep[main.name] * main.points;
  }
  for (const f of [...carried].sort((a, b) => b.points - a.points)) {
    if (f === main) continue;
    const n = left > 0 ? Math.min(f.count, Math.ceil(left / f.points)) : 0;
    keep[f.name] = n;
    left -= n * f.points;
  }
  return keep;
}

// Its hunger bar this low (of 20) counts as hungry: it can't heal under 18,
// can't sprint at 6
const HUNGRY_BAR = 14;

/** Hungry now: its hunger bar low, or next to nothing ready to eat on it. */
export function isHungry(bar: number, points: number): boolean {
  return bar <= HUNGRY_BAR || points < STARVING_FOOD;
}
const hungryNow = (): boolean => isHungry(bot.food ?? 20, foodPoints());

/**
 * Ripe cocoa pods off the jungle trees round about (owner), and cookies
 * from them with its wheat: 2 wheat and a cocoa bean make 8.
 */
async function cocoaAndCookies(): Promise<void> {
  const { harvestCrops } = await import("../actions/farming");
  const picked = await harvestCrops({ only: ["cocoa"], maxDistance: 24 });
  if (picked > 0) console.log(`Food: picked ${picked} cocoa pods.`);
  const beans = carriedOf(["cocoa_beans"]);
  const wheat = carriedOf(["wheat"]);
  const batches = Math.min(beans, Math.floor(wheat / 2));
  if (batches === 0) return;
  const { acquire } = await import("./acquire");
  const { liveWorld } = await import("./world");
  const made = await acquire("cookie", carriedOf(["cookie"]) + batches * 8, liveWorld);
  if (made.ok) console.log(`Food: baked ${batches * 8} cookies.`);
}

// How far it goes for wild melons and mushrooms
const WILD_RANGE = 32;

/**
 * Wild food round about (owner): melons broken into slices, and brown and
 * red mushrooms picked and cooked with a bowl into mushroom stew (a bowl
 * from planks; the stew is a good meal, 6 food).
 */
async function wildFood(): Promise<void> {
  const { harvestCrops } = await import("../actions/farming");
  const melons = await harvestCrops({ only: ["melon"], maxDistance: WILD_RANGE });
  if (melons > 0) console.log(`Food: broke ${melons} wild melons into slices.`);
  // Mushrooms: one of each kind per stew
  const { collectBlock } = await import("../actions/collectBlock");
  for (const kind of ["brown_mushroom", "red_mushroom"]) {
    if (carriedOf([kind]) < 2 && !isCommandCancelled()) await collectBlock(kind, 2 - carriedOf([kind]), WILD_RANGE, { seenOnly: true });
  }
  const stews = Math.min(carriedOf(["brown_mushroom"]), carriedOf(["red_mushroom"]));
  if (stews === 0) return;
  const { acquire } = await import("./acquire");
  const { liveWorld } = await import("./world");
  const made = await acquire("mushroom_stew", carriedOf(["mushroom_stew"]) + stews, liveWorld);
  if (made.ok) console.log(`Food: made ${stews} mushroom stew.`);
}

/** True when it carries raw meat or fish. */
const hasRawFood = (): boolean => bot.inventory.items().some((i) => RAW_FOOD.has(i.name));

// Ready food worth taking out of its chests, best first, and raw food to cook
const READY_FOOD = ["cooked_beef", "cooked_porkchop", "cooked_mutton", "golden_carrot", "cooked_salmon", "cooked_chicken", "baked_potato", "cooked_rabbit", "bread", "cooked_cod", "pumpkin_pie", "apple", "carrot", "melon_slice", "sweet_berries"];

// The carried limit counts items. Both the minimum for eating and the
// reserve at home count food points. The same split works in either direction.
function mealStock(stored: (name: string) => number) {
  const foods = (bot.registry.foodsByName ?? {}) as Record<string, { foodPoints?: number }>;
  const ready = READY_FOOD.map((name) => ({
    name, count: carriedOf([name]) + stored(name), points: foods[name]?.foodPoints ?? 2,
  }));
  const main = ready.sort((a, b) => b.count - a.count || Number(b.name === "bread") - Number(a.name === "bread"))[0];
  if (!main?.count) return;
  const total = ready.reduce((sum, f) => sum + f.count * f.points, 0);
  const meals = Math.max(Math.ceil(FOOD_STOCK / main.points), Math.floor((total - STORE_RESERVE) / main.points));
  return { name: main.name, count: Math.min(main.count, KEEP.carried.food, meals) };
}

/** Take ready meals first and raw food to cook only when still short. */
export async function foodFromChests(): Promise<void> {
  const { storedInReach, takeItems } = await import("../actions/storage");
  const stock = mealStock(storedInReach);
  const kind = stock?.name;
  const take = stock ? stock.count - carriedOf([stock.name]) : 0;
  if (kind && take > 0 && !isCommandCancelled()) {
    const got = await takeItems([{ name: kind, count: take }], true);
    const n = got?.taken.get(kind) ?? 0;
    if (n > 0) console.log(`Food: took ${n} ${kind.replace(/_/g, " ")} from my chests.`);
  }
  const foods = (bot.registry.foodsByName ?? {}) as Record<string, { foodPoints?: number }>;
  for (const name of RAW_FOOD) {
    const short = FOOD_STOCK - foodPoints();
    if (short <= 0 || isCommandCancelled()) return;
    const stored = storedInReach(name);
    if (stored === 0) continue;
    const per = foods[name]?.foodPoints ?? 2;
    const got = await takeItems([{ name, count: Math.min(stored, Math.ceil(short / per) + 2) }], true);
    const n = got?.taken.get(name) ?? 0;
    if (n > 0) console.log(`Food: took ${n} ${name.replace(/_/g, " ")} from my chests, to cook.`);
  }
}

/**
 * Raw meat cooked like a player: in its shelter's furnace (walking home from
 * the hunt), with coal or wood from its chests when it carries no fuel. A
 * furnace of its own only without one at home, and never without fuel (80
 * blocks out it made a table and a furnace, then had nothing to burn).
 */
async function cookTheMeat(cookIt: (only: string | null, limit: number, leave: boolean) => Promise<number | null>): Promise<void> {
  // Not hungry: the furnace is loaded and left, and it gets on with its
  // restock (owner: not standing by the furnace); hungry, it waits for the food
  const leave = !hungryNow();
  const cookFood = (): Promise<number | null> => cookIt(null, 64, leave);
  if ((await cookFood()) !== null) return;
  const { carriesFuel } = await import("../actions/cooking");
  const home = shelterSlots()?.furnace;
  if (home) {
    const there = await goTo(new pf.goals.GoalNear(home.x, home.y, home.z, 2));
    if (!there.ok || isCommandCancelled()) return;
    if (!carriesFuel()) {
      const { storedInReach, takeItems } = await import("../actions/storage");
      const fuel = ["coal", "charcoal", "logs"].find((f) => storedInReach(f) > 0);
      if (fuel) await takeItems([{ name: fuel, count: fuel === "logs" ? 6 : 4 }], true);
    }
    if ((await cookFood()) !== null || knownBlock(home)?.name === "furnace") return;
  }
  if (!carriesFuel()) return;
  if ((await acquire("furnace", 1, liveWorld)).ok) await cookFood();
}

type Cell = { x: number; y: number; z: number };

/**
 * The cells its bed needs free: the foot (its slot), the head one further on
 * from where it's placed from, and that stand (the table's spot), where it
 * stands to place it. Pure.
 */
export function bedCells(slot: Cell, stand: Cell | null): Cell[] {
  if (!stand) return [slot];
  const head = { x: 2 * slot.x - stand.x, y: slot.y, z: 2 * slot.z - stand.z };
  return [slot, head, stand];
}

/** A bed to carry: one it has, else 3 wool of one colour (from sheep), crafted. */
export async function bedInHand(): Promise<ActionResult> {
  if (!bot.inventory.items().some((i) => i.name.endsWith("_bed"))) {
    let wool = bestWool();
    // One more wool at a time, the colour chosen again each time: any colour
    // reaching 3 makes the bed (game test: a tie of 1 brown and 1 white
    // picked brown, and it hunted on for brown with 4 white in its pocket)
    for (let tries = 0; (!wool || wool[1] < 3) && tries < 6 && !isCommandCancelled(); tries++) {
      // More of the colour it has most of; white on a tie (most sheep are white)
      const colour = wool?.[0] ?? "white";
      const got = await acquire(`${colour}_wool`, (wool?.[1] ?? 0) + 1, liveWorld);
      wool = bestWool();
      if (!got.ok && (!wool || wool[1] < 3)) {
        console.log(`Bed: no more ${colour} wool (${describeFailure(got)}); best is ${wool ? `${wool[1]} ${wool[0]}` : "none"}.`);
        return fail("missing_items", `I need 3 wool of one colour for a bed (${describeFailure(got)})`);
      }
    }
    if (!wool || wool[1] < 3) return fail("missing_items", "I need 3 wool of one colour for a bed");
    const made = await acquire(`${wool![0]}_bed`, 1, liveWorld);
    if (!made.ok) return made;
  }
  return ok();
}

/** Its bed, put in its slot in the shelter, used (spawn point). */
async function getBed(): Promise<ActionResult> {
  const inHand = await bedInHand();
  if (!inHand.ok) return inHand;
  // In the shelter, in the bed's own spot (never the nearest bed: that may be the owner's)
  const inside = await enterShelter();
  if (!inside.ok) return inside;
  const slots = shelterSlots();
  const slot = slots?.bed;
  if (!slot) return fail("not_found", "no spot for a bed in the shelter");
  if (!catalog().isBed(knownBlock(slot)?.name ?? "")) {
    const bedItem = bot.inventory.items().find((i) => i.name.endsWith("_bed"));
    if (!bedItem) return fail("missing_items", "no bed to put down");
    // Placed facing on from the cell behind it (the table's spot), so the
    // head goes along the wall; a table already there is moved for a moment.
    // Someone in the bed's two cells or the table's spot first: nothing is
    // touched (overnight test: the owner's AFK character stood on the bed's
    // spot, the table was broken for nothing and dropped by the owner, who
    // picked it up, and the shelter stood unfurnished for hours)
    const blocker = someoneIn(bedCells(slot, slots?.bedStand ?? null));
    if (blocker) return fail("occupied", `${blocker} is standing where my bed goes`);
    let tableMoved = false;
    if (slots?.bedStand) {
      if (knownBlock(slots.bedStand)?.name === "crafting_table") {
        tableMoved = (await breakBlockAtResult(slots.bedStand.x, slots.bedStand.y, slots.bedStand.z)).ok;
        if (tableMoved) await pickupNearbyItems(bot, 3);
      }
      const there = await goTo(new pf.goals.GoalBlock(slots.bedStand.x, slots.bedStand.y, slots.bedStand.z));
      if (!there.ok) console.log(`Couldn't stand behind the bed's spot (${describeFailure(there)}); placing it from here.`);
    }
    const placed = await placeBlockResult(bedItem.name, slot.x, slot.y, slot.z);
    if (tableMoved && slots?.bedStand) {
      // Back in its spot, from its row, whether the bed went down or not;
      // a table made again if the dropped one is gone (picked up by someone)
      const back = await placeShelterTable();
      if (!back.ok) console.log(`Couldn't put the shelter's table back (${describeFailure(back)}); the shelter set-up will.`);
    }
    if (!placed.ok) return placed;
  }
  const { goToBed: sleep } = await import("../commands/Sleep");
  await sleep({ newBed: false }); // its new bed is the nearest: uses it (by day too), so the spawn point is set
  // Lying in it to set the spawn point in the evening: back up while it's
  // working time (owner: it works at night until it's attacked)
  if (bot.isSleeping && workingTime()) await (await import("../core/primitives")).wakeUp();
  return hasBed() ? ok() : fail("refused", "the bed didn't take (the server said no)");
}

/** The shelter furnished (the owner's setupTheShelter), with the cheap stuff put away. */
async function furnishShelter(): Promise<ActionResult> {
  const set = await setupTheShelter();
  if (!set.ok) return set;
  const { lookInChest } = await import("../actions/storage");
  const first = shelterSlots()?.chests[0];
  const chest = first ? knownBlock(first) : null;
  if (chest?.name === "chest") await lookInChest(chest); // remembered from now on
  await storeItems("half");
  return furnished() ? ok() : fail("refused", "the chests, furnace or table didn't stay");
}

/** True when a player stands in one of these cells: nothing can go there till they've moved on. */
function playerStandsIn(cells: Cell[]): boolean {
  const who = someoneIn(cells);
  return who !== null && who in bot.players;
}

/** True for an open spot a player stands in. */
const playerIn = (spot: Cell): boolean => knownBlock(spot)?.boundingBox === "empty" && playerStandsIn([spot]);

/** With a bed on it to put down, and a player standing where it goes: that waits for them, and holds nothing up. */
function bedWaits(): boolean {
  const slots = shelterSlots();
  return !!slots?.bed && bot.inventory.items().some((i) => catalog().isBed(i.name)) && playerStandsIn(bedCells(slots.bed, slots.bedStand ?? null));
}

/**
 * Every spot in the shelter has its chest, furnace and table. One a player
 * stands in waits for them to move on: till then it doesn't hold up the rest
 * of its first day and its mine.
 */
function furnished(): boolean {
  const slots = shelterSlots();
  if (!slots) return false;
  const has = (spot: { x: number; y: number; z: number } | null, name: string): boolean => !spot || knownBlock(spot)?.name === name || !knownBlock(spot) || playerIn(spot);
  // The shelter always has its own table (owner: one outside and one inside is fine)
  const table = has(slots.table, "crafting_table");
  // Chests facing the middle (a wrong-facing pair never joins into a double chest)
  const chests = slots.chests.every((c) => !knownBlock(c) || playerIn(c) || (slots.direction ? chestInPlace(c, slots.stand, slots.direction) : has(c, "chest")));
  return chests && has(slots.furnace, "furnace") && table;
}

/** Every milestone, in the order the bot goes for them. */
export const MILESTONES: Milestone[] = [
  {
    // Before anything is gathered, so it has the morning to walk (it settled
    // in a jungle at dusk, with its first wood cut there)
    id: "home_site",
    title: "a place for my home",
    tier: 1,
    done: () => shelter() !== null || homeChosen(),
    reached: () => getMemory().homeSite !== undefined,
    waits: () => (timeToLook() ? null : "it's too late in the day to look for a home"),
    achieve: () => chooseHome(),
  },
  {
    id: "wooden_tools",
    title: "wooden tools",
    tier: 1,
    requires: ["home_site"],
    // A player's first set: dirt everywhere wants a shovel, trees an axe
    // Once it has had stone tools, never back to wood: worn-out tools are
    // remade as stone (or iron) by the stone tools milestone (owner: it made
    // wooden tools again after its pickaxes broke in the mine)
    done: () => Boolean(reachedAt()["stone_tools"]) || (["pickaxe", "axe", "shovel", "sword"] as const).every((k) => toolTier(k) >= TIER.wooden),
    achieve: () => getAll(["wooden_pickaxe", "wooden_axe", "wooden_shovel", "wooden_sword"]),
  },
  {
    id: "shelter",
    title: "a shelter",
    tier: 1,
    // Whole as the plan says now (walls, roof, floor, both doors): a creeper's
    // hole or a newer plan (the mine door) makes it not done, and it's mended
    requires: ["home_site"],
    done: () => shelter() !== null && shelterIntact(),
    achieve: () => buildShelter(),
  },
  {
    id: "stone_tools",
    title: "stone tools",
    tier: 1,
    supply: true,
    requires: ["shelter"],
    // Two pickaxes: mining wears one out
    done: () => (["axe", "shovel", "sword"] as const).every((k) => toolTier(k) >= TIER.stone) && pickaxesOfTier(TIER.stone) >= 2,
    achieve: async () => {
      // At night (from what it carries, see stoneToolsFromBag): the
      // shelter's own table first, so it crafts inside, not at one outside
      // (with a player in its spot, at the nearest one it knows)
      const spot = shelterSlots()?.table;
      if (!daylight() && shelter() && !(spot && playerIn(spot))) {
        const table = await placeShelterTable();
        if (!table.ok) return table;
      }
      // The best it can have, and stone ones only for what's still missing
      const best = await (await import("./gearUp")).bestTools();
      if (!best.ok) console.log(`Tools: stone ones for now (${describeFailure(best)}).`);
      const picks = 2 - pickaxesOfTier(TIER.stone);
      const missing = (["axe", "shovel", "sword"] as const).filter((k) => toolTier(k) < TIER.stone).map((k) => `stone_${k}`);
      return getAll([...(picks > 0 ? [`${carriedOf(["stone_pickaxe"]) + picks} stone_pickaxe`] : []), ...missing]);
    },
  },
  {
    id: "chests",
    title: "my shelter set up (chests, furnace, table)",
    tier: 1,
    requires: ["shelter", "stone_tools"],
    done: () => shelter() !== null && furnished(),
    achieve: furnishShelter,
  },
  {
    id: "bed",
    title: "a bed",
    tier: 1,
    requires: ["chests"],
    // (one in the house it's building does too: without that, with its only
    // bed put in there, the house was never finished for want of a bed)
    done: () => hasBed() || bedWaits() || bedToMoveTo(),
    achieve: getBed,
  },  // Owner (2026-11-27): in the woods, the trees round the shelter cut down
  // (shade where mobs hide by day; and wood), once its shelter is furnished
  // and has a bed (owner: furnishing the shelter is a strict procedure,
  // right after its stone tools)
  {
    id: "clearing",
    title: "a clearing round my home",
    tier: 1,
    optional: true,
    growsBack: true,
    requires: ["shelter", "stone_tools"],
    // (no home yet: not done, it waits for the shelter; game test: "done:
    // a clearing round my home" before it had one)
    done: () => shelter() !== null && homeCleared(),
    achieve: clearAroundHome,
  },
  // Owner (2026-11-27): after stone tools, at least 20 logs on hand (planks,
  // sticks, a table, chests, charcoal) before the shelter's furniture
  {
    id: "wood_stock",
    title: "a stock of wood",
    tier: 1,
    supply: true,
    requires: ["stone_tools"],
    done: () => carriedOf(LOG_NAMES()) >= WOOD_STOCK,
    achieve: () => acquire("logs", WOOD_STOCK, liveWorld),
  },
  {
    id: "lit_home",
    title: "a lit home",
    // Day one (owner: it's critical): mobs kept coming at the shelter
    // because nothing round it was lit. Torches on the room's walls and in a
    // grid on the ground round it (by day), made from coal or, before it has
    // any, charcoal from logs in its furnace; put back when a creeper knocks
    // them out
    tier: 1,
    // Skippable when it can't be done now (owner, 2026-11-27): never holds up the mine
    optional: true,
    requires: ["chests"],
    done: () => shelter() !== null && homeLit(),
    achieve: () => lightUpHome(workingTime()),
    reached: () => shelter() !== null && homeLitSeen(0),
  },

  {
    id: "food",
    title: "a food stock",
    tier: 1,
    supply: true,
    // Skippable (owner): it eats what it finds, rotten flesh too, rather than starve
    optional: true,
    requires: ["chests"],
    done: () => foodPoints() >= foodTarget(),
    achieve: stockFood,
  },
  // --- Tier 2: the mine under the shelter (owner's design) -----------------------
  {
    id: "mine",
    title: "a mine",
    tier: 2,
    requires: ["stone_tools", "chests"],
    done: () => myMine() !== null,
    achieve: digMine,
  },
  // Its first field, once the mine is started (owner, 2026-11-27: the
  // shelter furnished and a bed come first; fields are never given up, but
  // never hold up the mine either). Wheat from the grass's seeds is a good
  // source of food; water goes in its middle once it has a bucket. By day
  {
    id: "farm",
    title: "my first field",
    tier: 2,
    optional: true,
    requires: ["shelter"],
    // Waiting for seeds is "not yet": nothing to do now, no failure
    done: () => myFarms().length >= 1 || nextFieldWaits((n) => owned([n])),
    reached: () => myFarms().length >= 1,
    achieve: makeFarm,
  },
  {
    id: "coal",
    title: "coal",
    tier: 2,
    supply: true,
    requires: ["mine"],
    // Torches and smelting use it up: once found, only below 4 does it go back for more
    done: () => carriedOf(COAL.counts) >= (reachedAt()["coal"] ? 4 : COAL.enough),
    // Coal put away at home first, then as any coal is got (skills/getCoal)
    achieve: async () => {
      const short = (reachedAt()["coal"] ? 4 : COAL.enough) - carriedOf(COAL.counts);
      const { storedInReach, storedNear, takeItems } = await import("../actions/storage");
      if (short > 0 && storedInReach("coal") > 0) await takeItems([{ name: "coal", count: Math.max(short, COAL.enough - carriedOf(COAL.counts)) }], true);
      // (from its mine, its chests at home aren't "in reach": it goes up for them before it goes out looking)
      else if (short > 0 && storedNear("coal") > 0) await (await import("./tripGear")).fromMyChests("coal", Math.max(short, COAL.enough - carriedOf(COAL.counts)));
      if (carriedOf(COAL.counts) >= (reachedAt()["coal"] ? 4 : COAL.enough)) return ok();
      const { getCoal } = await import("./getCoal");
      return getCoal(COAL.enough - carriedOf(COAL.counts));
    },
  },
  {
    id: "torches",
    title: "torches",
    tier: 2,
    supply: true,
    requires: ["coal"],
    // A player lights the way down before going deep (a skeleton in its dark
    // stairs, mobs spawning in its tunnels): 16 made, and topped up below 8
    done: () => carriedOf(["torch"]) >= (reachedAt()["torches"] ? TORCHES_LOW : TORCHES),
    achieve: () => getAll([`${TORCHES} torch`]),
  },
  {
    id: "paved_stairs",
    title: "paved mine stairs",
    tier: 2,
    optional: true,
    idle: true,
    requires: ["mine"],
    // Owner: once 200 cobblestone have piled up, the mine's stairs get
    // cobblestone stair blocks (and a block more headroom); until then (or
    // with every step paved) there's nothing to do. In the mine stage,
    // needing only the mine: behind the iron pickaxe and the iron armour it
    // never came up, and it walked bare steps with over 1,400 cobblestone
    // in its chests (owner)
    // Paving is off (PAVING in skills/mine): nothing to do
    done: () => !PAVING || cobblestoneOwned() < PAVE_AFTER || unpavedSteps().length === 0,
    reached: () => stairsPaved(),
    achieve: paveMineStairs,
  },
  // More fields, up to FIELDS_WANTED: a low-priority job, after everything else
  {
    id: "more_fields",
    title: "more fields",
    tier: 2,
    optional: true,
    idle: true,
    requires: ["farm"],
    done: () => myFarms().length >= FIELDS_WANTED || nextFieldWaits((n) => owned([n])),
    reached: () => myFarms().length >= FIELDS_WANTED,
    achieve: async () => {
      const made = await makeFarm();
      if (!made.ok) return made;
      const fields = myFarms().length;
      if (fields >= FIELDS_WANTED || nextFieldWaits((n) => owned([n]))) return ok();
      return { ...fail("partial", `${fields} of ${FIELDS_WANTED} fields planted`), advanced: true };
    },
  },
  // Bridges over the water round its house, where it's far to walk round, one
  // at a time, and mended when something's gone. Low priority (skills/bridge)
  {
    id: "bridge",
    title: "the bridges round my home",
    tier: 2,
    optional: true,
    idle: true,
    requires: ["mine"],
    done: bridgeDone,
    // Nothing to do yet isn't a bridge (it said "Milestone: a bridge" on joining)
    reached: bridgeBuilt,
    achieve: buildBridge,
  },
  // Owner: the shelter's weak walls (dirt and sand blow out; stone holds
  // against a creeper) changed for smooth stone, a low-priority job, only
  // with smooth stone already made (the workshop makes it in the background,
  // with coal to spare). Its home chores do a few at a time too. Nothing to do before then ("not yet", no failure),
  // or when it's all strong. Its walls must be in sight to count as strong
  // (from far away they aren't loaded and read as "nothing weak": it was
  // marked reached before any reinforcing)
  {
    id: "stone_shelter",
    title: "a smooth stone shelter",
    tier: 2,
    optional: true,
    idle: true,
    requires: ["mine"],
    done: () => shelter() !== null && (!readyToReinforce() || (shelterSeen() && shelterWeakCells().length === 0)),
    waits: () => (shelterSeen() ? null : "I need to see the walls before I can check them"),
    reached: () => shelter() !== null && shelterSeen() && shelterWeakCells().length === 0,
    achieve: () => reinforceShelter(workingTime()),
  },
  {
    id: "iron",
    title: "iron",
    tier: 2,
    requires: ["mine"],
    // Made into tools later: found once is reached
    done: () => Boolean(reachedAt()["iron"]) || carriedOf(IRON.counts) >= IRON.enough,
    achieve: () => branchMine([IRON, COAL]),
  },
  {
    id: "iron_pickaxe",
    title: "an iron pickaxe",
    tier: 2,
    requires: ["iron"],
    done: () => toolTier("pickaxe") >= TIER.iron || awayWith("iron_pickaxe"),
    achieve: smeltIronAndMakePickaxe,
  },

  // --- Tier 3: iron and diamonds (a player's next steps) ----------------------
  // Tools first, the best it can make (skills/gearUp): they make everything
  // after them faster. Then safety: a shield (arrows and creeper blasts), a
  // water bucket (lava, fire, falls; the portal's obsidian later) and armour,
  // all before it goes deep
  {
    id: "iron_tools",
    title: "iron tools",
    tier: 3,
    requires: ["iron_pickaxe"],
    done: () => ironToolsMissing().length === 0 || awayWith("iron_tools"),
    achieve: async () => {
      for (const [tool, cost] of TOOLS) {
        if (toolTier(tool) >= TIER.iron || !toolInStock(tool, cost)) continue;
        await roomForGear();
        if (isCommandCancelled()) return fail("aborted", "stopped");
        const got = await (await import("./gearUp")).bestTools(tool);
        if (!got.ok && (got.reason === "full" || got.reason === "aborted")) return got;
      }
      return makeFromIron(ironToolsMissing());
    },
  },
  {
    id: "iron_sword",
    title: "an iron sword",
    tier: 3,
    requires: ["iron_pickaxe"],
    done: () => toolTier("sword") >= TIER.iron || awayWith("iron_sword"),
    achieve: () => makeFromIron([["iron_sword", 2]]),
  },
  {
    id: "shield",
    title: "a shield",
    tier: 3,
    dimension: "any",
    requires: ["iron_tools"],
    done: () => owns("shield") || awayWith("shield"),
    achieve: async () => {
      const made = await makeFromIron([["shield", 1]]);
      if (!made.ok) return made;
      const { equipItem } = await import("../core/primitives");
      await equipItem("shield", "off-hand");
      return ok();
    },
  },
  // Before any armour: a spare shield and two spare iron pickaxes (a death or
  // a worn pickaxe cost an hour of iron each time), the shield first
  {
    id: "iron_spares",
    title: "a spare shield and two spare iron pickaxes",
    tier: 3,
    dimension: "any",
    requires: ["shield"],
    // (once reached it stays: the pickaxes wear out in a trip or two, and made again at every check they took all the iron the armour was waiting for)
    done: () => Boolean(reachedAt()["iron_spares"]) || (shieldsOwned() >= SPARE_SHIELDS && owned(["iron_pickaxe"]) >= IRON_PICKAXES),
    achieve: async () => {
      // One at a time: with the iron for one only, asked for several it made none
      for (const [item, wanted, have] of [["shield", SPARE_SHIELDS, shieldsOwned], ["iron_pickaxe", IRON_PICKAXES, () => owned(["iron_pickaxe"])]] as const) {
        while (have() < wanted && !isCommandCancelled()) {
          const before = have();
          const got = await acquire(item, carriedOf([item]) + 1, liveWorld);
          if (!got.ok) return got;
          if (have() <= before) return fail("missing_items", `no ${item.replace(/_/g, " ")} made`);
        }
      }
      return ok();
    },
  },
  {
    id: "bucket",
    title: "a water bucket",
    tier: 3,
    supply: true,
    dimension: "any",
    requires: ["iron_tools"],
    // Any bucket counts (it pours the water out for obsidian and takes it
    // back), its chests' too: they wait there till a job takes one out
    done: () => owned(["bucket", "water_bucket", "lava_bucket"]) > 0,
    achieve: async () => {
      const made = await makeFromIron([["bucket", 3]]);
      if (!made.ok) return made;
      // Filled where there's water in sight (by day: at night that may be
      // out in the open); an empty one is filled later
      if (!workingTime()) return ok();
      const { fillWater } = await import("./endgame/portal");
      const filled = await fillWater(true); // out in the open: never dug down to water under ground
      if (!filled.ok) console.log(`Bucket: not filled yet (${describeFailure(filled)}).`);
      return ok();
    },
  },
  {
    id: "iron_armor",
    title: "iron armor",
    tier: 3,
    requires: ["iron_tools", "iron_spares"],
    // A better piece is as good: counting only iron ones, it made another each
    // time and took the diamond one off for it
    done: () => IRON_ARMOR.every(([piece]) => ownsArmor(piece)) || awayWith("iron_armor"),
    // Piece by piece (review: it waited for all 24 ingots before wearing
    // any): what the iron it has affords is made and worn first, best piece
    // first; then one trip down for the rest
    achieve: async () => {
      const { wearBestArmor } = await import("../actions/armor");
      const { storedNear } = await import("../actions/storage");
      const replacement = diamondArmorReplacement();
      if (replacement) {
        const made = await makeDiamondGear(replacement, false);
        if (isCommandCancelled() || (!made.ok && made.reason === "aborted")) return fail("aborted", "stopped");
        if (!made.ok) console.log(`Diamond gear: couldn't replace ${replacement} (${describeFailure(made)}). Trying iron.`);
      }
      const iron = (): number => carriedOf(["iron_ingot", "raw_iron"]) + storedNear("iron_ingot") + storedNear("raw_iron");
      for (const [piece, n] of armorPiecesNow(iron(), ownsArmor)) {
        if (isCommandCancelled()) return fail("aborted", "stopped");
        if (iron() < n) continue;
        if ((await makeFromIron([[piece, n]])).ok) await wearBestArmor();
      }
      const made = await makeFromIron(IRON_ARMOR.filter(([piece]) => !ownsArmor(piece)).map(([piece, n]) => [piece, n]));
      await wearBestArmor();
      return made;
    },
  },
  // The lit ground round its home, further out (owner: in grades, each once
  // the one before is done; by day)
  {
    id: "lit_home_2",
    title: "my home lit twice as far",
    tier: 3,
    optional: true,
    idle: true,
    requires: ["lit_home"],
    done: () => shelter() === null || homeLit(1),
    achieve: () => lightUpHome(workingTime(), 1),
    reached: () => shelter() !== null && homeLitSeen(1),
  },
  {
    id: "lit_home_3",
    title: "my home lit three times as far",
    tier: 3,
    optional: true,
    idle: true,
    requires: ["lit_home_2"],
    done: () => shelter() === null || homeLit(2),
    achieve: () => lightUpHome(workingTime(), 2),
    reached: () => shelter() !== null && homeLitSeen(2),
  },
  {
    id: "first_house",
    title: "my first house",
    tier: 3,
    // Diamonds can go ahead during the wait. The next tier needs a finished home.
    done: () => firstHouseBuilt(),
    waits: () => firstHouseStep() ? null : "waiting for the next shift on my first house",
    achieve: async () => {
      const step = firstHouseStep();
      if (step) await step.run();
      return firstHouseBuilt() ? ok() : fail("partial", "my first house is still unfinished");
    },
  },
  {
    id: "diamonds",
    title: "diamonds",
    tier: 3,
    // Deep down there's lava and more mobs: a shield, a water bucket and iron
    // armour first (review: the plan could send it after diamonds without them)
    requires: ["iron_pickaxe", "shield", "bucket", "iron_armor"],
    // Deep in the mine: its hubs go 20 steps deeper each time all three tunnels are done
    // Diamonds in its chests count (it puts half its valuables away at home)
    done: () => owned(["diamond"]) >= DIAMONDS || toolTier("pickaxe") >= TIER.diamond,
    achieve: () => mineDiamonds(DIAMONDS),
  },
  {
    id: "diamond_pickaxe",
    title: "a diamond pickaxe",
    tier: 3,
    requires: ["diamonds"],
    done: () => toolTier("pickaxe") >= TIER.diamond || awayWith("diamond_pickaxe"),
    achieve: () => makeDiamondGear("diamond_pickaxe"),
  },
  // All its diamond tools, then the armour, the chestplate first (it stops
  // the most damage). The Nether waits for the sword and the chestplate, the
  // End for the rest
  // Two more in its chests: one breaks or is lost in a death, and the mine
  // goes on with the next
  {
    id: "diamond_spares",
    title: "two spare diamond pickaxes",
    tier: 3,
    supply: true,
    dimension: "any",
    requires: ["diamond_pickaxe"],
    done: () => owned(["diamond_pickaxe"]) >= DIAMOND_PICKAXES || awayWith("diamond_spares"),
    achieve: () => makeSpareDiamondPickaxes(),
  },
  {
    id: "diamond_tools",
    title: "diamond tools",
    tier: 3,
    requires: ["diamond_spares"],
    done: () => DIAMOND_TOOLS.every(([piece]) => owns(piece)) || awayWith("diamond_tools"),
    achieve: async () => {
      for (const [piece] of DIAMOND_TOOLS) {
        if (owns(piece)) continue;
        const made = await makeDiamondGear(piece);
        if (!made.ok) return made;
      }
      return ok();
    },
  },
  {
    id: "diamond_sword",
    title: "a diamond sword",
    tier: 3,
    requires: ["diamond_pickaxe"],
    done: () => toolTier("sword") >= TIER.diamond || awayWith("diamond_sword"),
    achieve: () => makeDiamondGear("diamond_sword"),
  },
  {
    id: "diamond_chestplate",
    title: "a diamond chestplate",
    tier: 3,
    requires: ["diamond_tools"],
    done: () => owns("diamond_chestplate") || awayWith("diamond_chestplate"),
    achieve: () => makeDiamondGear("diamond_chestplate"),
  },
  {
    id: "diamond_armor",
    title: "diamond armour",
    tier: 3,
    requires: ["diamond_chestplate"],
    done: () => DIAMOND_GEAR.every(([piece]) => hasForGood(piece)),
    achieve: async () => {
      for (const [piece] of DIAMOND_GEAR) {
        if (hasForGood(piece)) continue;
        const made = await makeDiamondGear(piece);
        if (!made.ok) return made;
      }
      return ok();
    },
  },
  // Then obsidian for its portal, from lava under its mine: its buckets filled
  // one hole at a time in iron gear, then turned to obsidian beside water in
  // the rock. (Its reserves of ingots and diamonds are chores on the side,
  // skills/choreTurns: nothing on its way waits for them.)
  {
    id: "obsidian",
    title: `${STOP_COLLECTING.obsidian} obsidian`,
    tier: 3,
    optional: true,
    requires: ["diamond_armor"],
    // (what went into its portal counts: that's what it was for)
    done: () => owned(["obsidian"]) >= STOP_COLLECTING.obsidian || Boolean(endgame().overworldPortal),
    // (a ruined portal it has seen gives it instead)
    waits: () => (knownPortalFirst() ? "its obsidian comes from the ruined portal I know" : null),
    achieve: async () => (await import("./endgame/lavaObsidian")).makeObsidian(STOP_COLLECTING.obsidian - owned(["obsidian"])),
  },
  // Phase 9: the Nether and the End (skills/endgame)
  ...ENDGAME_MILESTONES,
];

const DIAMONDS = 3;

const DIAMOND_TOOLS: Array<[string, number]> = TOOLS.map(([tool, cost]) => [`diamond_${tool}`, cost]);

/**
 * Its diamond gear in the order it's made, with what each takes: all its
 * tools, the pickaxe first, then the armour, the chestplate first. 35
 * diamonds in all.
 */
export const DIAMOND_GEAR: Array<[string, number]> = [
  ...DIAMOND_TOOLS,
  ["diamond_chestplate", 8],
  ["diamond_leggings", 7],
  ["diamond_helmet", 5],
  ["diamond_boots", 4],
];
const DIAMOND_SLOTS: Record<string, "head" | "torso" | "legs" | "feet"> = {
  diamond_chestplate: "torso",
  diamond_leggings: "legs",
  diamond_helmet: "head",
  diamond_boots: "feet",
};

/** The next diamond piece it doesn't have, with its cost, or null when it has them all. Pure. */
export function nextDiamondPiece(has: (item: string) => boolean): [string, number] | null {
  return DIAMOND_GEAR.find(([piece]) => !has(piece)) ?? null;
}

/** The diamonds the pieces it hasn't made yet still take. Pure. */
export function diamondsStillWanted(has: (item: string) => boolean): number {
  return DIAMOND_GEAR.filter(([piece]) => !has(piece)).reduce((n, [, cost]) => n + cost, 0);
}

/** True when it carries the wood for a tool's 2 sticks (sticks, planks or a log). Pure. */
export function sticksCarried(items: Array<{ name: string; count: number }>): boolean {
  const n = (re: RegExp): number => items.filter((i) => re.test(i.name)).reduce((c, i) => c + i.count, 0);
  return n(/^stick$/) >= 2 || n(/_planks$/) >= 2 || n(/(_log|_stem|_wood|_hyphae)$/) >= 1;
}

/** True when it carries everything for this diamond piece (the diamonds, and the wood for a tool's sticks). Pure. */
export function diamondPieceCarried(piece: string, cost: number, items: Array<{ name: string; count: number }>): boolean {
  const diamonds = items.filter((i) => i.name === "diamond").reduce((n, i) => n + i.count, 0);
  return diamonds >= cost && (piece in DIAMOND_SLOTS || sticksCarried(items));
}

/** The diamond piece it can make now with the diamonds it owns (bag and chests), or null. */
export function diamondPieceDue(): [string, number] | null {
  const next = nextDiamondPiece(ownsAnywhere);
  return next && owned(["diamond"]) >= next[1] ? next : null;
}

/**
 * Mines diamonds until it owns `total` (bag and chests): a mining trip for
 * the ones its chests don't hold.
 */
export async function mineDiamonds(total: number): Promise<ActionResult> {
  // With floors still to go down for them, the reserve it takes that deep first (skills/mine: DIAMOND_BELOW)
  const { geared, shortOfDiamondDepth, DEPTH_IRON } = await import("./mine");
  if (shortOfDiamondDepth() && (await geared()) && owned(["iron_ingot"]) < DEPTH_IRON) {
    const stocked = await stockIngots(DEPTH_IRON);
    if (!stocked.ok) return stocked;
  }
  const inChests = owned(["diamond"]) - carriedOf(["diamond"]);
  return branchMine([{ item: "diamond", enough: Math.max(1, total - inChests), counts: ["diamond"] }], 20);
}

/**
 * A diamond piece: the diamonds mined first if it owns too few (bag and
 * chests); made at the nearest crafting table when it carries everything
 * for it (a floor of its mine has one), else at home, where its chests have
 * the diamonds and the wood; armour is put on at once. Nothing is mined
 * with `mine` off.
 */
export async function makeDiamondGear(piece: string, mine = true): Promise<ActionResult> {
  const cost = DIAMOND_GEAR.find(([p]) => p === piece)?.[1];
  if (cost === undefined) return fail("not_found", `no diamond piece called ${piece}`);
  if (hasForGood(piece)) return ok();
  if (ownsAnywhere(piece)) {
    // A chest entry prevents a duplicate, but the gear step needs the piece on hand.
    if (gearIsLeft()) return fail("refused", "my gear is put away for a trip");
    const taken = await takeFromAll(piece, 1);
    if (!taken.ok) return taken;
    if (!owns(piece)) return fail("missing_items", `I couldn't fetch my ${piece.replace(/_/g, " ")} from storage`);
    if (DIAMOND_SLOTS[piece]) await (await import("../actions/armor")).wearBestArmor();
    return isCommandCancelled() ? fail("aborted", "stopped") : ok();
  }
  if (owned(["diamond"]) < cost && !mine) return fail("missing_items", `${cost - owned(["diamond"])} diamonds short`);
  if (owned(["diamond"]) < cost) {
    const mined = await mineDiamonds(cost);
    if (!mined.ok && owned(["diamond"]) < cost) return mined;
  }
  const what = piece.replace(/_/g, " ");
  const carried = diamondPieceCarried(piece, cost, bot.inventory.items());
  if (carried) {
    console.log(`Diamond gear: everything for a ${what} is in my bag; at the nearest crafting table.`);
  } else {
    await enterShelter(); // its table, and its chests with the diamonds and wood
  }
  await roomForGear();
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (!carried) {
    const taken = await takeFromAll("diamond", cost - carriedOf(["diamond"]));
    if (!taken.ok) return taken;
    if (carriedOf(["diamond"]) < cost && !mine) return fail("missing_items", `${cost - carriedOf(["diamond"])} diamonds I couldn't take out`);
  }
  const made = await acquire(piece, 1, mine ? liveWorld : fromItsChests());
  if (!made.ok) return made;
  const slot = DIAMOND_SLOTS[piece];
  if (slot) {
    const { equipItem } = await import("../core/primitives");
    await equipItem(piece, slot);
  }
  report(`Made a ${what}!`);
  return ok();
}
// Diamond pickaxes it keeps: one in use, two spare
const DIAMOND_PICKAXES = 3;

/** The spare diamond pickaxes it's short of, made and left in its chests. */
async function makeSpareDiamondPickaxes(): Promise<ActionResult> {
  const missing = DIAMOND_PICKAXES - owned(["diamond_pickaxe"]);
  if (missing <= 0) return ok();
  if (owned(["diamond"]) < 3 * missing) {
    const mined = await mineDiamonds(3 * missing);
    if (!mined.ok && owned(["diamond"]) < 3) return mined;
  }
  await enterShelter(); // its table, and its chests with the diamonds and wood
  const taken = await takeFromAll("diamond", 3 * missing - carriedOf(["diamond"]));
  if (!taken.ok) return taken;
  for (let k = 0; k < missing && !isCommandCancelled(); k++) {
    const had = carriedOf(["diamond_pickaxe"]);
    const made = await acquire("diamond_pickaxe", had + 1, liveWorld);
    if (!made.ok) return made;
    if (carriedOf(["diamond_pickaxe"]) <= had) return fail("missing_items", "no diamond pickaxe made");
    report("Made a spare diamond pickaxe!");
  }
  // One stays on it; the spares wait in its chests
  const spare = carriedOf(["diamond_pickaxe"]) - 1;
  if (spare > 0) {
    await storeItems("items", [{ name: "diamond_pickaxe", count: spare }]);
  }
  return owned(["diamond_pickaxe"]) >= DIAMOND_PICKAXES ? ok() : fail("partial", "not all the spare pickaxes yet", "diamond_pickaxe");
}
const TORCHES = 16;
const TORCHES_LOW = 8;
const PAVE_AFTER = 200;

/** Cobblestone it carries and has in its chests (as last seen). */
/** How many of these items it has, carried and in its chests (as last seen). */
// Shields (one up, one spare) and iron pickaxes (one in use, two spare) it has before its armour
const SPARE_SHIELDS = 2;
const IRON_PICKAXES = 3;
/** Its shields: in its off hand, its bag and its chests. */
const shieldsOwned = (): number => owned(["shield"]) + (bot.inventory.slots[45]?.name === "shield" ? 1 : 0);

export function owned(names: string[]): number {
  const stored = (getMemory().chests ?? []).reduce((n, c) => n + names.reduce((m, name) => m + ((c.contents as Record<string, number> | null)?.[name] ?? 0), 0), 0);
  return carriedOf(names) + stored;
}
function cobblestoneOwned(): number {
  return owned(["cobblestone"]);
}
// Smooth stone for the shelter is only smelted (cobblestone, twice) with this
// much coal: the job's own (16 for a whole shelter) and enough left for torches
export const REINFORCE_COAL = 64;
// Logs it keeps on hand after its stone tools (owner)
export const WOOD_STOCK = 20;
const LOG_NAMES = (): string[] => Object.keys(bot.registry.itemsByName).filter((n) => catalog().isLog(n));
/** Ready to reinforce: smooth stone made (by the workshop, in the background); putting it in takes no coal. */
const readyToReinforce = (): boolean => owned(["smooth_stone"]) > 0;
// Each piece and the ingots it takes
export const IRON_ARMOR: Array<[string, number]> = [
  ["iron_helmet", 5],
  ["iron_chestplate", 8],
  ["iron_leggings", 7],
  ["iron_boots", 4],
];

// Armour by what it protects for the iron: chestplate, leggings, helmet, boots
const ARMOR_BEST_FIRST = ["iron_chestplate", "iron_leggings", "iron_helmet", "iron_boots"];

/**
 * The iron pieces it can make now with `iron` ingots (raw counts: it's
 * smelted), best first, each one paid for before the next; pieces it owns
 * are left out. Pure over `owns`.
 */
export function armorPiecesNow(iron: number, owned: (item: string) => boolean): Array<[string, number]> {
  const out: Array<[string, number]> = [];
  let left = iron;
  for (const name of ARMOR_BEST_FIRST) {
    const cost = IRON_ARMOR.find(([p]) => p === name)![1];
    if (owned(name) || cost > left) continue;
    out.push([name, cost]);
    left -= cost;
  }
  return out;
}

/** The iron tools of the kinds it has no iron or better one of, with what each takes. */
const ironToolsMissing = (): Array<[string, number]> => TOOLS.filter(([tool]) => toolTier(tool) < TIER.iron).map(([tool, cost]) => [`iron_${tool}`, cost]);

// Losing a piece brings the iron milestone back before the usual diamond
// upgrade can run. A replacement from stock also fills that armour slot.
function diamondArmorReplacement(): string | null {
  if (!reachedAt()["diamond_armor"] || gearIsLeft()) return null;
  for (const piece of Object.keys(DIAMOND_SLOTS)) {
    if (!ownsArmor(piece.replace(/^diamond_/, "iron_")) && !hasForGood(piece) && storedInReach(piece) > 0) return piece;
  }
  const due = diamondPieceDue();
  if (!due) return null;
  const [piece, cost] = due;
  if (!(piece in DIAMOND_SLOTS) || ownsArmor(piece.replace(/^diamond_/, "iron_"))) return null;
  return carriedOf(["diamond"]) + storedInReach("diamond") >= cost ? piece : null;
}

// A spare in a chest only counts toward the milestone once it is in the bag.
function toolInStock(tool: Tool, cost: number): boolean {
  return !gearIsLeft() && (storedInReach(`diamond_${tool}`) > 0 || storedInReach(`iron_${tool}`) > 0 ||
    carriedOf(["diamond"]) + storedInReach("diamond") >= cost);
}

/** A low ore reserve alone cannot put a trip ahead of a piece it can make now. */
export function needsIronTrip(id: string): boolean {
  const iron = () => carriedOf(["iron_ingot", "raw_iron"]) + storedInReach("iron_ingot") + storedInReach("raw_iron");
  switch (id) {
    case "iron": return true; // finding the ore itself is the milestone
    case "iron_pickaxe": return iron() < 3 && !toolInStock("pickaxe", 3);
    case "iron_sword": return iron() < 2;
    case "shield": return iron() < 1 && carriedOf(["iron_nugget"]) + storedInReach("iron_nugget") < 9;
    case "iron_spares": return iron() < (shieldsOwned() < SPARE_SHIELDS ? 1 : 3);
    case "iron_tools": return iron() < ironToolsMissing().reduce((n, [, cost]) => n + cost, 0) &&
      !TOOLS.some(([tool, cost]) => toolTier(tool) < TIER.iron && toolInStock(tool, cost));
    case "iron_armor": return !diamondArmorReplacement() && armorPiecesNow(iron(), ownsArmor).length === 0;
    default: return false;
  }
}

// Room for both the materials and the result. The usual overflow routine
// keeps every tool and armour piece, including the spare ones from a trip.
async function roomForGear(): Promise<void> {
  if (isCommandCancelled() || !bot.entity || !bagNearlyFull() || gearIsLeft() || !inShelterRoom(bot.entity.position)) return;
  const { wornArmor } = await import("../actions/armor");
  const spare = spareGear(bot.inventory.items(), wornArmor());
  if (spare.length) await storeItems("items", spare, [], myChestsHere());
}

/** Carried, worn or in the off-hand. */
function owns(item: string): boolean {
  return bot.inventory.slots.some((i) => i?.name === item);
}

// A gear step reached before stays done while gear is left at home for a trip:
// counted as not made, a plan drawn up then dropped the fortress for want of it
const awayWith = (id: string): boolean => gearIsLeft() && Boolean(reachedAt()[id]);

// Still its own though it isn't on it: put away for a trip (the lava's, where
// nothing of diamond goes along), or on one of its armor stands. Without that
// the armour counted as not made, and what needs it was dropped mid-trip
const hasForGood = (item: string): boolean => owns(item) || (leftGear()[item] ?? 0) > 0 || onMyStands(item) > 0;

/**
 * Carried, worn, on its armor stands or in its chests: packing for a trip
 * put its diamond helmet on a stand a moment before it wrote down what it
 * left, and it made a new one (5 diamonds) in between, each time.
 */
function ownsAnywhere(item: string): boolean {
  return owns(item) || owned([item]) > 0 || onMyStands(item) > 0;
}

/** This piece of armour, or a better one for the same place, carried or worn. */
function ownsArmor(piece: string): boolean {
  const c = catalog();
  return bot.inventory.slots.some((i) => i && c.armorSlot(i.name) === c.armorSlot(piece) && c.armorTier(i.name) >= c.armorTier(piece));
}

/** Takes up to `n` of an item out of its chests, from one after another: it may lie in several. */
async function takeFromAll(name: string, n: number): Promise<ActionResult> {
  const { storedInReach, takeItems } = await import("../actions/storage");
  // Even topping up an existing stack needs a free slot to withdraw.
  // A pickup on the way to the chest can fill the last slot again.
  let retried = false;
  for (let left = n; left > 0 && storedInReach(name) > 0 && !isCommandCancelled(); ) {
    if (bot.inventory.emptySlotCount() === 0) {
      const { makeRoom } = await import("../actions/overflow");
      const room = await makeRoom("fetch my materials", [name, "raw_iron", "iron_ingot", "coal", "charcoal", "stick"]);
      if (isCommandCancelled()) return fail("aborted", "stopped");
      if (!room) return fail("full", `no room for ${name}`);
    }
    const before = carriedOf([name]);
    const taken = await takeItems([{ name, count: left }], true);
    const got = carriedOf([name]) - before;
    if (taken?.full && got <= 0) {
      if (retried) return fail("full", `no room for ${name}`);
      retried = true;
      continue;
    }
    if (got <= 0) break;
    left -= got;
  }
  return isCommandCancelled() ? fail("aborted", "stopped") : ok();
}

// Raw iron taken out of its chests for its reserve, at least (a trip for a few isn't worth it)
const INGOTS_A_GO = 64;

/**
 * Down to its chest with raw iron, when those it would go to from here have
 * too little: from up top, what's down its mine is only gone to for what's
 * precious, and most of its raw iron is there. To the nearest with a whole
 * go of it, else with what's short (`n`), else with any.
 */
async function goForRawIron(n: number): Promise<ActionResult> {
  const { ownChestsWith, storedInReach } = await import("../actions/storage");
  if (storedInReach("raw_iron") >= n) return ok();
  const me = bot.entity.position;
  const away = (c: { x: number; y: number; z: number }): number => me.distanceTo(new Vec3(c.x, c.y, c.z));
  for (const least of [INGOTS_A_GO, n, 1]) {
    const chest = ownChestsWith((has) => (has["raw_iron"] ?? 0) >= least).sort((a, b) => away(a) - away(b))[0];
    if (!chest) continue;
    const { goToKnown } = await import("../actions/goToKnown");
    return goToKnown(new Vec3(chest.x, chest.y, chest.z));
  }
  return ok(); // (none of it is in its own chests: nothing to go to)
}

/**
 * Ingots up to `total`, on it and in its chests: what its furnaces make of
 * it first, then its raw iron from its chests, and only what's still short
 * from its mine. Smelted at the nearest furnace, at home with none or no fuel.
 */
export async function stockIngots(total: number): Promise<ActionResult> {
  const short = (): number => Math.max(0, total - owned(["iron_ingot"]));
  const { fromFurnaces } = await import("../actions/furnaces");
  const made = short() > 0 ? await fromFurnaces("iron_ingot", short()) : null;
  if (made && !made.ok) return made;
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (short() === 0) return ok();
  if (owned(["raw_iron"]) < short()) {
    const inChests = owned(["raw_iron"]) - carriedOf(["raw_iron"]);
    const mined = await branchMine([{ item: "raw_iron", enough: Math.max(1, short() - inChests), counts: ["raw_iron"] }], 20);
    if (!mined.ok) return mined;
  }
  const { makeRoom } = await import("../actions/overflow");
  const full = (): boolean => bot.inventory.emptySlotCount() === 0;
  const kept = ["raw_iron", "iron_ingot", "coal", "charcoal"];
  if (carriedOf(["raw_iron"]) < short()) {
    // Room for it before it goes there: with its bag full it went down for nothing
    await makeRoom("fetch my raw iron", kept, true);
    if (isCommandCancelled()) return fail("aborted", "stopped");
    if (full() && carriedOf(["raw_iron"]) === 0) return fail("full", "there's no room in my bag for my raw iron");
    if (!full()) {
      const there = await goForRawIron(short() - carriedOf(["raw_iron"]));
      if (!there.ok) return there;
      const taken = await takeFromAll("raw_iron", Math.max(INGOTS_A_GO, short()) - carriedOf(["raw_iron"]));
      if (!taken.ok && carriedOf(["raw_iron"]) === 0) return taken;
    }
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (short() === 0) return ok();
  if (carriedOf(["raw_iron"]) === 0) return full() ? fail("full", "there's no room in my bag for my raw iron") : fail("missing_items", "I couldn't get at my raw iron", "raw_iron");
  if (full()) await makeRoom("smelt my iron", kept);
  const { smelt } = await import("../actions/cooking");
  const smeltIt = (): Promise<ActionResult<number>> => smelt("raw_iron", carriedOf(["raw_iron"]), Math.min(short(), carriedOf(["raw_iron"])));
  const near = await toNearestFurnace();
  if (!near) await enterShelter();
  let smelted = await smeltIt();
  if (!smelted.ok && smelted.reason === "missing_items" && near) {
    await enterShelter(); // a furnace, and coal in its chests
    smelted = await smeltIt();
  }
  if (!smelted.ok) return smelted;
  return short() === 0 ? ok() : fail("partial", `${owned(["iron_ingot"])} of ${total} iron ingots so far`, "iron_ingot");
}

// Its mine's chests this near are gone to before the ones at home
const IN_MY_MINE = 60;

/** Only fetch nuggets if they cover the whole shortfall. No mining or smelting inside this attempt. */
export async function ironFromNuggets(short: number): Promise<ActionResult | null> {
  if (short <= 0 || isCommandCancelled()) return null;
  const needed = short * 9;
  const fetch = Math.max(0, needed - carriedOf(["iron_nugget"]));
  const { storedInReach } = await import("../actions/storage");
  if (fetch > storedInReach("iron_nugget")) return null;
  const fetched = await takeFromAll("iron_nugget", fetch);
  if (!fetched.ok) return fetched;
  if (carriedOf(["iron_nugget"]) < needed) return null;
  const before = carriedOf(["iron_ingot"]);
  const made = await acquire("iron_ingot", before + short, fromItsChests());
  if (!made.ok && (made.reason === "aborted" || made.reason === "full")) return made;
  return carriedOf(["iron_ingot"]) > before ? ok() : null;
}

/**
 * Makes these iron things (each with the ingots it takes) it doesn't have
 * yet: mines the raw iron missing (its mine; not with `mine` off: then only
 * from what it owns), smelts it at home and crafts them at the shelter's
 * table.
 */
export async function makeFromIron(things: Array<[string, number]>, mine = true): Promise<ActionResult> {
  const missing = things.filter(([item]) => !owns(item));
  const ingots = missing.reduce((n, [, cost]) => n + cost, 0);
  if (ingots === 0) return ok();
  await roomForGear();
  if (isCommandCancelled()) return fail("aborted", "stopped");
  const have = (): number => carriedOf(["iron_ingot"]) + carriedOf(["raw_iron"]);
  // Iron in its own chests first (put away at home), then the mine (review).
  // Down there with enough of it in the chests near by, smelted or not, from
  // those: its ingots are all at home, a long climb up and back down
  const { storedInReach } = await import("../actions/storage");
  const { keepNear, reachNow } = await import("../actions/goToKnown");
  const { downInMyMine } = await import("./mine");
  const IRON = ["iron_ingot", "raw_iron"];
  const takeIron = async (): Promise<ActionResult> => {
    for (const name of IRON) {
      if (have() >= ingots) break;
      const taken = await takeFromAll(name, ingots - have());
      if (!taken.ok) return taken;
    }
    return ok();
  };
  if (bot.entity && have() < ingots && downInMyMine(bot.entity.position)) {
    const near = await keepNear(Math.min(IN_MY_MINE, reachNow()), async () => {
      if (have() + IRON.reduce((n, name) => n + storedInReach(name), 0) >= ingots) return takeIron();
      return ok();
    });
    if (!near.ok) return near;
  }
  const taken = await takeIron();
  if (!taken.ok) return taken;
  if (isCommandCancelled()) return fail("aborted", "stopped");
  // ... and what its furnaces are making of it: taken out, or waited for
  if (have() < ingots) {
    const { fromFurnaces } = await import("../actions/furnaces");
    const made = await fromFurnaces("iron_ingot", ingots - have());
    if (made && !made.ok) return made;
  }
  // Recorded batches were checked above. A mining trip can resume below
  // ground without climbing home just to look in the workshop furnace.
  if (have() < ingots && bot.entity && (!mine || !downInMyMine(bot.entity.position))) {
    const { takeFromHomeFurnace } = await import("./workshop");
    await takeFromHomeFurnace(["iron_ingot", "raw_iron"]);
  }
  const nuggets = await ironFromNuggets(ingots - have());
  if (nuggets && !nuggets.ok) return nuggets;
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (have() < ingots && !mine) return fail("missing_items", `${ingots - have()} iron short`);
  if (have() < ingots) {
    const mined = await branchMine([{ item: "raw_iron", enough: ingots - carriedOf(["iron_ingot"]), counts: ["raw_iron"] }], 20);
    if (!mined.ok && have() < ingots) return mined;
  }
  return smeltAndCraft(missing, "raw_iron", () => getAll(missing.map(([item]) => item), mine ? liveWorld : fromItsChests()));
}

/**
 * Smelts its raw iron and makes the things. Everything carried (iron,
 * fuel, wood for sticks and planks): at the nearest furnace and table, down
 * in its mine its floor's; something short: home, where its chests are
 * (owner, 2026-11-28: "use the nearest first if the bot has everything for
 * that in its inventory; in case it needs something from the chest, go to
 * the shelter"; it had climbed 44 steps home for every armor piece).
 */
async function smeltAndCraft(things: Array<[string, number]>, raw: string, make: () => Promise<ActionResult>): Promise<ActionResult> {
  const carried = (): boolean => ironJobCarried(things, bot.inventory.items());
  let home = false;
  const goHome = async (): Promise<void> => {
    home = true;
    const there = await enterShelter(); // the furnace, the table and the chests are there
    if (!there.ok) console.log(`Couldn't get home to smelt (${describeFailure(there)}); smelting where I am.`);
    if (!carried()) await takeForIronJob(things);
  };
  const all = carried();
  if (!all || !(await toNearestFurnace())) {
    console.log(`Smelting at home: ${all ? "no furnace to be had from here" : `something for ${things.map(([t]) => t).join(", ")} isn't on me`} (${["iron_ingot", raw, "coal", "charcoal", "stick"].map((n) => `${carriedOf([n])} ${n}`).join(", ")}).`);
    await goHome();
  } else console.log(`Everything for ${things.map(([t]) => t).join(", ")} is in my bag: smelting and crafting at the nearest furnace and table.`);
  // Room in the bag for the ingots and what's crafted: with it full, the
  // furnace's output can't be taken and it waited there for ever
  if (bot.inventory.emptySlotCount() === 0) {
    const { makeRoom } = await import("../actions/overflow");
    await makeRoom("smelt my iron", [raw, "iron_ingot", "coal", "charcoal", "stick"]);
  }
  if (carriedOf([raw]) > 0) {
    const { smelt } = await import("../actions/cooking");
    // (as many as the job takes are enough to go on with, the rest is left)
    const short = Math.max(0, things.reduce((n, [, cost]) => n + cost, 0) - carriedOf(["iron_ingot"]));
    const smeltIt = (): Promise<ActionResult<number>> => smelt(raw, carriedOf([raw]), Math.min(short, carriedOf([raw])));
    let made = short > 0 ? await smeltIt() : ok(0);
    if (!made.ok && made.reason === "missing_items" && !home) {
      await goHome();
      made = await smeltIt();
    }
    if (!made.ok && made.reason === "missing_items") console.log("No furnace or fuel to smelt my iron.");
    else if (!made.ok) return made;
    else if (made.value > 0) report(`Smelted ${made.value} iron ingots.`);
  }
  return make();
}

// Sticks and planks each iron thing takes (the rest is iron)
const IRON_JOB_STICKS: Record<string, number> = { iron_sword: 1, iron_pickaxe: 2, iron_axe: 2, iron_shovel: 1, iron_hoe: 2 };
const IRON_JOB_PLANKS: Record<string, number> = { shield: 6 };

/**
 * True when it carries all an iron job needs: the iron (ingots and raw),
 * fuel for the raw (coal or charcoal 8 each, planks and logs 1.5), and wood
 * for the sticks and planks (a log is 4 planks, 2 planks 4 sticks). Pure.
 */
export function ironJobCarried(things: Array<[string, number]>, items: Array<{ name: string; count: number }>): boolean {
  const count = (re: RegExp): number => items.filter((i) => re.test(i.name)).reduce((n, i) => n + i.count, 0);
  const iron = things.reduce((n, [, cost]) => n + cost, 0);
  const ingots = count(/^iron_ingot$/);
  if (ingots + count(/^raw_iron$/) < iron) return false;
  const sticksShort = Math.max(0, things.reduce((n, [t]) => n + (IRON_JOB_STICKS[t] ?? 0), 0) - count(/^stick$/));
  const planksNeeded = Math.ceil(sticksShort / 4) * 2 + things.reduce((n, [t]) => n + (IRON_JOB_PLANKS[t] ?? 0), 0);
  let planks = count(/_planks$/);
  let logs = count(/(_log|_stem|_wood|_hyphae)$/);
  const fromPlanks = Math.min(planks, planksNeeded);
  planks -= fromPlanks;
  const logsCut = Math.ceil((planksNeeded - fromPlanks) / 4);
  if (logsCut > logs) return false;
  logs -= logsCut;
  const fuel = 8 * count(/^(coal|charcoal)$/) + 80 * count(/^coal_block$/) + 1.5 * (planks + logs);
  return fuel >= Math.max(0, iron - ingots);
}

/** At home: coal and wood from its chests for an iron job it's short for (best effort). */
async function takeForIronJob(things: Array<[string, number]>): Promise<void> {
  const { storedInReach, takeItems } = await import("../actions/storage");
  for (const [name, n] of [["coal", 8], ["charcoal", 8], ["logs", 4]] as const) {
    if (ironJobCarried(things, bot.inventory.items())) return;
    if (storedInReach(name) > 0) await takeItems([{ name, count: n }], true);
  }
}

/**
 * Near the nearest furnace on its own level (its floor's, down in its mine;
 * never the home one through the rock). False when there's none.
 */
async function toNearestFurnace(): Promise<boolean> {
  // (down in its mine, by its record and its stairs, however far along a sleeve it is)
  const { downInMyMine, toFloorFurnace } = await import("./mine");
  if (bot.entity && downInMyMine(bot.entity.position)) return toFloorFurnace();
  const id = bot.registry.blocksByName["furnace"]?.id;
  if (id === undefined || !bot.entity) return false;
  const me = bot.entity.position;
  const near = bot
    .findBlocks({ matching: [id], maxDistance: 64, count: 16 })
    // On its own level, or (down in its mine) a floor up or down: never the home one through the rock
    .filter((p) => Math.abs(p.y - me.y) <= (shelter() && me.y < shelter()!.y - 12 ? 12 : 3))
    .sort((a, b) => a.distanceTo(me) - b.distanceTo(me))[0];
  if (!near) return false;
  if (near.distanceTo(me) <= 16) return true;
  return (await goTo(new pf.goals.GoalNear(near.x, near.y, near.z, 2))).ok;
}

/**
 * With its raw iron it smelts it and makes an iron pickaxe: at the nearest
 * furnace and table when it carries everything, else at home (owner).
 */
export async function smeltIronAndMakePickaxe(): Promise<ActionResult> {
  if (toolTier("pickaxe") >= TIER.iron) return ok();
  if (toolInStock("pickaxe", 3)) {
    const got = await (await import("./gearUp")).bestTools("pickaxe");
    if (isCommandCancelled()) return fail("aborted", "stopped");
    if (toolTier("pickaxe") >= TIER.iron) return ok();
    if (!got.ok && got.reason === "full") return got;
  }
  return smeltAndCraft([["iron_pickaxe", 3]], "raw_iron", () => acquire("iron_pickaxe", 1, liveWorld));
}

const carriedOf = (names: string[]): number => bot.inventory.items().filter((i) => names.includes(i.name)).reduce((n, i) => n + i.count, 0);

/** The next milestone not done (and not blocked), lowest tier first; null when all are reached. */
export function nextMilestone(list: Milestone[], blocked: (id: string) => boolean = () => false, here: (m: Milestone) => boolean = milestoneHere): Milestone | null {
  // Its prerequisites done (a set-aside shelter must not let stone tools or the mine jump ahead)
  const ready = (m: Milestone): boolean => (m.requires ?? []).every((id) => list.find((x) => x.id === id)?.done() ?? true);
  const tiers = [...new Set(list.map((m) => m.tier))].sort((a, b) => a - b);
  const main = ((): Milestone | null => {
    for (const tier of tiers) {
      // Only what can be worked on in this dimension (in the Nether its first
      // day's milestones wait: their shelter and food checks would mislead);
      // low-priority (idle) ones wait for the end
      const open = list.filter((m) => m.tier === tier && !m.idle && here(m) && !m.done());
      if (open.length === 0) continue;
      const now = open.find((m) => !blocked(m.id) && ready(m) && !m.waits?.());
      if (now) return now;
      // A tier isn't skipped while any of it is left (a blocked one waits its
      // turn), unless all that's left of it is optional: lighting further out
      // or the farm, when they can't be done right now, never hold the day up
      // ... nor a supply it has had before that's running low again
      if (open.every((m) => m.optional || (m.supply && reachedAt()[m.id]))) continue;
      return null;
    }
    return null;
  })();
  if (main) return main;
  // Nothing else on its list can be done now (iron set aside after a failed
  // trip, say): a low-priority job, the earliest one whose earlier tiers are clear
  const earlierClear = (m: Milestone): boolean =>
    !list.some((x) => x.tier < m.tier && !x.idle && here(x) && !x.done() && !x.optional && !(x.supply && reachedAt()[x.id]));
  return list.find((m) => m.idle && here(m) && !m.done() && !blocked(m.id) && ready(m) && earlierClear(m) && !m.waits?.()) ?? null;
}

/**
 * What holds `m` back in the safety order: what it requires that isn't done,
 * and the milestones of an earlier tier still to do here (not optional, not
 * a supply it has had before), like the tier gate in `nextMilestone`. Empty when its tier is open. The day plan
 * goes by it too (review: a plan step could send it after diamonds or to the
 * Nether before its shield, bucket and armour).
 */
export function heldBy(m: Milestone, list: Milestone[] = MILESTONES, here: (m: Milestone) => boolean = milestoneHere): string[] {
  const needs = (m.requires ?? []).filter((id) => list.find((x) => x.id === id)?.done() === false);
  const stillToDo = (x: Milestone): boolean => here(x) && !x.done() && !x.optional && !(x.supply && reachedAt()[x.id]);
  // What its requirements require, all the way down: one done by something
  // better (diamonds, by a diamond pickaxe) no longer holds its own back, so a
  // shield lost since would let diamond armour send it deep without one
  const below: string[] = [];
  const seen = new Set<string>([m.id]);
  const walk = (ids: string[]): void => {
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const x = list.find((y) => y.id === id);
      if (!x) continue;
      if (stillToDo(x)) below.push(x.id);
      walk(x.requires ?? []);
    }
  };
  walk((m.requires ?? []).flatMap((id) => list.find((x) => x.id === id)?.requires ?? []));
  // (a low-priority job also waits for the rest of its own tier: the day
  // plan put the smooth stone shelter ahead of iron)
  const earlier = list
    .filter((x) => (x.tier < m.tier || (m.idle && x.tier === m.tier && !x.idle)) && stillToDo(x))
    .map((x) => x.id);
  return [...new Set([...needs, ...below, ...earlier])];
}

/**
 * True when its first day is done: every Tier 1 milestone done now, a
 * supply it has had before counting as done (food or tools running low
 * don't count: review, the day planner went off whenever food dropped).
 */
export function tier1Reached(list: Milestone[] = MILESTONES): boolean {
  // A supply it has had counts; a broken shelter, a lost bed or chests don't
  // (review: once reached, the day plan ran on with its home in pieces)
  // (nor does what has grown back since it was cleared)
  return list.filter((m) => m.tier === 1).every((m) => m.done() || ((m.supply || m.growsBack) && reachedAt()[m.id]));
}

// --- First reached (for the announcement, and the diary later) -------------------

/** When each milestone was first reached. */
export function reachedAt(): Record<string, number> {
  return getMemory().milestones ?? {};
}

/** Notes milestones done for the first time; returns them (to announce). */
export async function noteReached(list: Milestone[] = MILESTONES): Promise<Milestone[]> {
  const known = reachedAt();
  // Only what can be checked here, only what's really achieved, and only
  // once what it requires is done (game test: in a new world with no
  // shelter, "a lit home" and both wider grades were announced at once)
  const needsDone = (m: Milestone): boolean => (m.requires ?? []).every((id) => list.find((x) => x.id === id)?.done() ?? true);
  const fresh = list.filter((m) => !known[m.id] && milestoneHere(m) && needsDone(m) && (m.reached ?? m.done)());
  if (fresh.length === 0) return [];
  const next = { ...known };
  for (const m of fresh) next[m.id] = Date.now();
  await updateMemory({ milestones: next });
  return fresh;
}
