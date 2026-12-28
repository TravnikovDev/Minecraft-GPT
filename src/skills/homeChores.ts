// Path: src/skills/homeChores.ts
// Home chores (owner: after a death with a home, go to the bed, put goods in
// storage, cook food, make pickaxes): into the shelter, cheap things in the
// chests, raw meat cooked, raw iron smelted into an iron pickaxe, a stone
// pickaxe and sword if it has none. Ok only when all of it worked; otherwise
// a failure listing what didn't (the diary and the plan never get a false
// success).

import { bot } from "../core/body";
import { KEEP } from "../core/limits";
import { describeFailure, fail, ok, type ActionResult } from "../core/result";
import { report } from "../core/narrator";
import { isCommandCancelled } from "../core/commandContext";
import { catalog } from "../core/catalog";
import type { Vec3 } from "vec3";
import type { StoreResult } from "../actions/storage";

/**
 * What it carries put away in its chests at home (owner: keep things in the
 * shelter, not on it): all but its working kit (tools and armour, its food,
 * torches, 32 cobblestone, 16 dirt, 64 coal, sticks, a few logs) and
 * precious things. Raw iron stays while it has no iron pickaxe (it's for
 * that). Home first (the house it lives in, else its shelter); `fromMine`:
 * its shelter, right over its mine, if it can get in.
 */
export async function putAwayHaul(alsoKeep: string[] = [], { fromMine = false } = {}): Promise<void> {
  const { goHome } = await import("../building/home");
  const inShelter = fromMine ? await (await import("../actions/building")).enterShelter() : null;
  const home = inShelter?.ok ? inShelter : await goHome();
  if (!home.ok || isCommandCancelled()) return;
  await putSpareGearAway(alsoKeep);
  const { bagNearlyFull } = await import("../core/bag");
  const keep = await whatStays(alsoKeep);
  await putAwayIn(keep);
  if (isCommandCancelled() || !bagNearlyFull()) return;
  // Still nearly full: its chests are. They're cleaned out, or it adds one,
  // and what it has too much of itself goes
  const { storeItems, toStoreNow } = await import("../actions/storage");
  await lookAfterChests(toStoreNow("unload", keep), (cleared) => storeItems("unload", [], [...keep, ...cleared]), true);
  if (isCommandCancelled() || !bagNearlyFull()) return;
  const { throwSurplusOutside } = await import("./chestCare");
  await throwSurplusOutside();
}

/** What stays on it when it empties its bag, `alsoKeep` included; `seeds`: its seeds too. */
async function whatStays(alsoKeep: string[], seeds = true): Promise<string[]> {
  const { toolTier, TIER } = await import("../skills/capabilities");
  // Its seeds stay on it for its fields (owner: they sat in its chests while the fields stood bare)
  const { SEED_NAMES } = await import("./farm");
  return [...(seeds ? SEED_NAMES : []), ...(toolTier("pickaxe") < TIER.iron ? ["raw_iron"] : []), ...alsoKeep];
}

// It sets out for its mine with no more slots in use than this, if it can
const LIGHT = 18;
// Only its shelter's own chests and furnace, on its way down
const AT_HAND = 16;
// Meals it goes down with; with them, other food stays up
const MEALS_DOWN = 16;

/**
 * What it carries that's no use down its mine: seeds and saplings, a stone or
 * wooden tool it has an iron or better one of (never a stone pickaxe), and
 * with enough meals, any other food. Pure over the catalog.
 */
export function noUseDownThere(items: Array<{ name: string; count: number }>, meals: readonly string[], seeds: readonly string[]): Array<{ name: string; count: number }> {
  const c = catalog();
  const good = (kind: string): number => items.filter((i) => c.toolKind(i.name) === kind && c.toolTier(i.name) >= c.toolTier("iron_pickaxe")).length;
  const enough = items.reduce((n, i) => n + (meals.includes(i.name) ? i.count : 0), 0) >= MEALS_DOWN / 2;
  return items.filter((i) => {
    const kind = c.toolKind(i.name);
    // (stone pickaxes go down whatever else it has: they dig the plain rock)
    if (kind !== null) return i.name !== "stone_pickaxe" && /^(wooden|stone)_/.test(i.name) && good(kind) >= (kind === "pickaxe" ? 2 : 1);
    if (seeds.includes(i.name) || i.name.endsWith("_sapling")) return true;
    return enough && c.isFood(i.name) && !meals.includes(i.name) && !/golden/.test(i.name);
  });
}

/**
 * On its way down its mine, in its shelter: everything it has no use for down
 * there put in the chests there, so its bag isn't nearly full again a few
 * minutes later (and it climbs all the way home with a few things). Enough
 * meals come along, and the furnace there gets its next batch. `keep`: what
 * the job needs.
 */
export async function lightForTheMine(keep: string[]): Promise<void> {
  const { slotsInUse } = await import("../core/bag");
  if (slotsInUse() <= LIGHT) return;
  const { enterShelter } = await import("../actions/building");
  const { keepNear } = await import("../actions/goToKnown");
  const { SEED_NAMES } = await import("./farm");
  const { MEALS } = await import("./tripGear");
  // (a mine with its own entrance: its entrance house's chests, by its stairs' top)
  const { intoMineTop, mineRecord, ownEntrance } = await import("./mine");
  const rec = mineRecord();
  const there = rec && ownEntrance(rec) ? await intoMineTop(rec) : await enterShelter();
  if (!there.ok || isCommandCancelled()) return;
  const before = slotsInUse();
  await keepNear(AT_HAND, async () => {
    const { storedNear, storeItems, takeItems, inventoryFull } = await import("../actions/storage");
    const meals = (): number => bot.inventory.items().filter((i) => MEALS.includes(i.name)).reduce((n, i) => n + i.count, 0);
    // Keep the meals it still needs. A bigger stack of raw fish would
    // otherwise send its bread to a chest just to take it back out.
    const stays = await whatStays(keep, false);
    if (meals() <= MEALS_DOWN) stays.push(...MEALS);
    await putAwayIn(stays);
    if (isCommandCancelled()) return;
    for (const name of MEALS) {
      if (meals() >= MEALS_DOWN || inventoryFull() || isCommandCancelled()) break;
      if (storedNear(name, AT_HAND) > 0) await takeItems([{ name, count: MEALS_DOWN - meals() }], true, undefined, AT_HAND);
    }
    if (isCommandCancelled()) return;
    // (a door comes down with it: air, where the way is flooded)
    await (await import("./tripGear")).doorAlong();
    const rest = new Map<string, number>();
    for (const i of noUseDownThere(bot.inventory.items(), MEALS, SEED_NAMES)) if (!keep.includes(i.name)) rest.set(i.name, (rest.get(i.name) ?? 0) + i.count);
    if (rest.size > 0 && !isCommandCancelled()) await storeItems("items", [...rest].map(([name, count]) => ({ name, count })));
    if (!isCommandCancelled()) await (await import("./workshop")).tendFurnace();
  });
  console.log(`Mine: light for the way down, ${before} to ${slotsInUse()} slots.`);
}

/** Its bag emptied into the chests at `into` (a floor of its mine), as putAwayHaul. How many things. */
export async function putAwayAt(into: Vec3[], alsoKeep: string[] = [], seeds = true): Promise<number> {
  return putAwayIn(await whatStays(alsoKeep, seeds), into);
}

async function putAwayIn(keep: string[], into?: Vec3[]): Promise<number> {
  const { storeItems } = await import("../actions/storage");
  const stored = await storeItems("unload", [], keep, into);
  const n = stored ? [...stored.stored.values()].reduce((a, b) => a + b, 0) : 0;
  if (n > 0) report(`Put ${n} things away in my chests${stored?.chestAt ? ` at ${stored.chestAt}` : ""}.`);
  if (stored?.problem) console.log(`Home: couldn't put everything away (${stored.problem}).`);
  else if (stored && stored.leftOver.size > 0) console.log(`Home: my chests are full; ${[...stored.leftOver.values()].reduce((a, b) => a + b, 0)} things stay on me.`);
  return n;
}

/**
 * Its chests at home kept in order, and what didn't fit (`leftOver`) put
 * away again (`store`): no more chests go in its shelter, so it goes in the
 * nearest of its other chests with room, those in its buildings (those it
 * knows are full are skipped), and its stores are spread out to them by a
 * chore (spreadStores). `now`: they're cleaned out whatever was done today,
 * and it stores again after.
 */
async function lookAfterChests(leftOver: number, store: (cleared: string[]) => Promise<StoreResult>, now = false): Promise<void> {
  const { careForChests } = await import("./chestCare");
  const cleared = await careForChests(now);
  // Its extra chests in its shelter (stacked on its chests) go, and what's in them
  const { extraShelterChests, takeOutExtraChests } = await import("./spreadStores");
  if (extraShelterChests().length > 0) await takeOutExtraChests();
  if (isCommandCancelled() || (!now && leftOver === 0)) return;
  const put = await store(cleared);
  const still = put ? [...put.leftOver.values()].reduce((a, b) => a + b, 0) : 0;
  if (still > 0) console.log(`Home: no room for ${still} things in my shelter's chests or my buildings'.`);
}

/**
 * Gear it doesn't work with in its chests: of each tool kind the best and a
 * stone fallback stay, armour no better than what it wears goes (old wooden
 * tools stay for the furnace to burn). Why it couldn't, or null.
 */
async function putSpareGearAway(keep: string[] = []): Promise<string | null> {
  const { describeContents, spareGear, storeItems } = await import("../actions/storage");
  const worn = (): string[] => bot.inventory.slots.slice(5, 9).filter((i): i is NonNullable<typeof i> => i !== null).map((i) => i.name);
  // Its better armour back off its stands first (left there for a trip), then
  // its good armour on the armor stands in its house, where it has any
  const { betterOnStands, displayArmour, takeFromStands } = await import("./armorStands");
  const better = betterOnStands();
  if (better.length > 0 && (await takeFromStands(better)).length > 0) {
    const { wearBestArmor } = await import("../actions/armor");
    await wearBestArmor();
  }
  const extras = () => spareGear(bot.inventory.items(), worn()).filter((w) => !keep.includes(w.name));
  const good = extras().filter((w) => /^(netherite|diamond|iron|golden)_(helmet|chestplate|leggings|boots)$/.test(w.name));
  if (good.length > 0) await displayArmour(good.map((w) => w.name));
  const spare = extras();
  if (spare.length === 0) return null;
  const put = await storeItems("items", spare);
  if (!put) return "no chest available";
  if (put.stored.size > 0) console.log(`Home: put my spare gear away (${describeContents(put.stored)}).`);
  if (put.problem) return put.problem;
  if (put.leftOver.size > 0) return `no room for ${describeContents(put.leftOver)}`;
  return null;
}

export async function homeChores(): Promise<ActionResult> {
  const { goHome } = await import("../building/home");
  const { shelter, toolTier, TIER } = await import("../skills/capabilities");
  if (!shelter()) return fail("not_found", "I have no shelter to go home to yet");
  const { repairShelter, shelterIntact } = await import("../actions/building");
  // A distant shelter only becomes visible on the way home.
  let home = await goHome();
  if (isCommandCancelled()) return fail("aborted", "stopped");
  const damaged = !shelterIntact();
  const mended = damaged ? await repairShelter() : ok();
  if (damaged && mended.ok && !isCommandCancelled()) home = await goHome();
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (!home.ok) return fail(home.reason, `I couldn't get home: ${describeFailure(home)}`);
  report("Home. Putting things away, cooking and checking my tools.");
  // What didn't work, said at the end (never a plain "done" when it wasn't)
  const problems: string[] = [];
  if (!mended.ok) problems.push(`my shelter isn't mended (${describeFailure(mended)})`);

  // Raw iron first into an iron pickaxe if it has none (storing would put
  // the raw iron away first and the pickaxe step found none: review)
  const { toolTier: tier0, TIER: T0 } = await import("../skills/capabilities");
  const rawIronNow = bot.inventory.items().filter((i) => i.name === "raw_iron").reduce((n, i) => n + i.count, 0);
  if (rawIronNow > 0 && tier0("pickaxe") < T0.iron) {
    const { smeltIronAndMakePickaxe } = await import("../skills/milestones");
    const made = await smeltIronAndMakePickaxe();
    if (!made.ok) console.log(`Home: no iron pickaxe yet (${describeFailure(made)}).`);
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");

  // Its spare gear first
  const { storeItems } = await import("../actions/storage");
  const gearStays = await putSpareGearAway();
  if (gearStays) problems.push(`couldn't put my spare tools away (${gearStays})`);
  if (isCommandCancelled()) return fail("aborted", "stopped");
  // Cheap stuff and half of the valuable things in the chests (it keeps its working supply)
  const stored = await storeItems("half");
  if (stored?.problem) problems.push(`couldn't put things away (${stored.problem})`);
  if (isCommandCancelled()) return fail("aborted", "stopped");
  try {
    await (await import("./chestCare")).careForHouseChests();
    if (isCommandCancelled()) return fail("aborted", "stopped");
    await lookAfterChests(stored ? [...stored.leftOver.values()].reduce((a, b) => a + b, 0) : 0, (cleared) => storeItems("half", [], cleared));
  } catch (error) {
    console.log(`Home: looking after my chests failed: ${(error as Error).message}`);
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");
  // Its food stock from its chests (cooked first; raw is cooked below), review
  await (await import("../skills/milestones")).foodFromChests();
  // Stair blocks for its mine's bare steps, made here at the table (never a climb home for them)
  try {
    await (await import("../skills/mine")).makeStairBlocks();
  } catch (error) {
    console.log(`Home: stair blocks failed: ${(error as Error).message}`);
  }

  // Raw meat in the furnace, loaded and left: the chores below go on while
  // it cooks (owner: not standing by the furnace), collected between tasks
  const { cookFood, rawFoodInInventory } = await import("../actions/cooking");
  if (rawFoodInInventory().length > 0) {
    const cooked = await cookFood(null, 64, true);
    if (cooked !== null && cooked > 0) report(`Cooked ${cooked} food.`);
    else if (cooked === null) problems.push("no furnace or fuel to cook my raw food");
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");

  // Its furnace kept busy with the ores in its chests; torches from stored coal
  try {
    await (await import("./workshop")).workshop();
  } catch (error) {
    console.log(`Home: workshop failed: ${(error as Error).message}`);
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");

  // A few of its shelter's weak blocks changed for the smooth stone it has
  try {
    const { reinforceALittle } = await import("./reinforce");
    await reinforceALittle();
  } catch (error) {
    console.log(`Home: reinforcing failed: ${(error as Error).message}`);
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");

  // A hole dug into the ground beside its shelter (a shaft from the grass)
  // filled: the only way in is its door
  try {
    await (await import("../actions/building")).mendShelterGround();
  } catch (error) {
    console.log(`Home: mending the ground failed: ${(error as Error).message}`);
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");

  // Leather from its hunts becomes armour for the slots it has nothing in
  const { makeLeatherArmor } = await import("./leatherArmor");
  const leather = await makeLeatherArmor();
  if (!leather.ok) problems.push(`no leather armour (${describeFailure(leather)})`);
  if (isCommandCancelled()) return fail("aborted", "stopped");

  // The best tools it can have
  const tools = await (await import("./gearUp")).bestTools();
  if (!tools.ok && tools.reason !== "smelting") problems.push(`not all of my best tools yet (${describeFailure(tools)})`);
  if (isCommandCancelled()) return fail("aborted", "stopped");
  // Raw iron becomes an iron pickaxe; otherwise at least stone ones
  const { acquire } = await import("../skills/acquire");
  const { liveWorld } = await import("../skills/world");
  const rawIron = bot.inventory.items().filter((i) => i.name === "raw_iron").reduce((n, i) => n + i.count, 0);
  if (rawIron > 0 && toolTier("pickaxe") < TIER.iron) {
    const { smeltIronAndMakePickaxe } = await import("../skills/milestones");
    const made = await smeltIronAndMakePickaxe();
    if (!made.ok && made.reason !== "smelting") problems.push(`no iron pickaxe yet (${describeFailure(made)})`);
  }
  // With the night's mobs out, only from what it has, at home and on it: out
  // for wood with nothing in its hands (back from a death), it died again,
  // respawn after respawn; what's short waits for the morning
  const { mobsOut } = await import("../core/daylight");
  const world = mobsOut() ? { ...liveWorld, sources: liveWorld.sources.filter((source) => !source.collects) } : liveWorld;
  for (const [kind, item] of [["pickaxe", "stone_pickaxe"], ["sword", "stone_sword"]] as const) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    if (toolTier(kind) >= TIER.stone) continue;
    const made = await acquire(item, 1, world);
    if (!made.ok) problems.push(`no ${item.replace(/_/g, " ")} (${describeFailure(made)})`);
  }
  if (!isCommandCancelled() && liveWorld.have("bow")) {
    await (await import("./arrows")).restockArrows(KEEP.carried.arrows, "home");
  }
  return problems.length === 0 ? ok() : fail("missing_items", problems.join("; "));
}
