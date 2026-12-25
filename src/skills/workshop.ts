// Path: src/skills/workshop.ts
// Keeping its furnaces at home busy (its shelter's and its houses'), like a
// player: the ores in its chests are smelted, and what there's a lot of is
// made into something better (glass; only past a pile, when it piles up;
// stone only for the smooth stone it wants). A furnace smelts on its own, so it's loaded and left: each
// visit takes out what's done, puts in the next batch from its chests (raw
// ores first; sand into glass once it piles up)
// and fuel for it, and goes. And torches are made from stored coal when its
// torches run low.

import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { getMemory } from "../managers/persistenceManager";
import { bot } from "../core/body";
import type { Block } from "prismarine-block";
import type { Furnace } from "mineflayer";
import { goTo, knownBlock } from "../core/primitives";
import { fail, ok, type ActionResult } from "../core/result";
import { isCommandCancelled } from "../core/commandContext";
import { chatter } from "../core/narrator";
import { isBlastInput, oreProducts } from "../core/ore";
import { catalog } from "../core/catalog";
import { CARRIED_LOGS, inventoryFull } from "../actions/storage";

// What it smelts, first first: raw ores always; the rest only past a pile
export const SMELT_JOBS: Array<{ input: string; output: string; above: number }> = [
  { input: "raw_iron", output: "iron_ingot", above: 0 },
  { input: "raw_gold", output: "gold_ingot", above: 0 },
  { input: "raw_copper", output: "copper_ingot", above: 0 },
  ...Array.from(oreProducts, ([input, output]) => ({ input, output, above: 0 })),
  // Smooth stone for its shelter's walls (stone smelted again; only while it's wanted, see tendFurnace)
  { input: "stone", output: "smooth_stone", above: 0 },
  { input: "sand", output: "glass", above: 32 },
  // (only for smooth stone it wants: past a pile it smelted thousands for
  // nothing, a coal for every 8)
  { input: "cobblestone", output: "stone", above: Infinity },
];
// A batch: at most a stack; one coal (or charcoal) smelts 8
const BATCH = 64;
const PER_FUEL = 8;
// Items a plank smelts
const PER_PLANK = 1.5;

// How far off a chest still counts as here at home
const AT_HAND = 16;

/**
 * Planks to burn, `want` of them: what it carries, or makes from the logs it
 * carries beyond its stock, topped up from its chests right here. Never a
 * trip for wood: fuel isn't worth one. Which planks, or null when there are
 * none, or not enough and it `hasCoal` to burn instead. `smelting`: the logs
 * going in the furnace.
 */
export async function planksForFurnace(want: number, hasCoal: boolean, smelting: { name: string; count: number } | null = null): Promise<string | null> {
  const { planksToBurn } = await import("../actions/fuel");
  const { storedNear, takeItems } = await import("../actions/storage");
  const look = (): ReturnType<typeof planksToBurn> => planksToBurn(bot.inventory.items(), want, smelting);
  let pick = look();
  const short = (): number => want - (pick?.total ?? 0);
  const planks = pick?.name ?? "planks";
  if (short() > 0 && !inventoryFull() && storedNear(planks, AT_HAND) > 0) {
    await takeItems([{ name: planks, count: short() }], true, undefined, AT_HAND);
    pick = look();
  }
  if (short() > 0 && !inventoryFull() && storedNear("logs", AT_HAND) > 0) {
    const stockShort = Math.max(0, CARRIED_LOGS + (smelting?.count ?? 0) - carriedLogs());
    await takeItems([{ name: "logs", count: Math.ceil(short() / 4) + stockShort }], true, undefined, AT_HAND);
    pick = look();
  }
  if (!pick || (short() > 0 && hasCoal) || isCommandCancelled()) return null;
  if (pick.make > 0) {
    const { craftRecipe } = await import("../actions/crafting");
    await craftRecipe(pick.name, pick.make);
  }
  const made = carried(pick.name);
  return made === 0 || (made < want && hasCoal) ? null : pick.name;
}
// Torches kept on hand and in its chests (owner, 2026-11-28: "we need a lot of torches")
const TORCH_STOCK = 64;
// Charcoal from spare logs (owner, 2026-11-28: "after the clearing chore, if
// there's a lot, make charcoal: we need a lot of torches"): while its light
// (torches, and coal and charcoal at 4 torches each; bag and chests) is under
// LIGHT_WANTED and it has CHARCOAL_LOGS spare logs (beyond its 20) or more
export const LIGHT_WANTED = 128;
export const CHARCOAL_LOGS = 32;

/**
 * How many logs to smelt into charcoal now: what its light is short of, at
 * most a stack, and only what its spare logs cover with the planks to burn
 * (a log makes 4 planks, a plank smelts 1.5: a log of fuel for 6). 0 when its
 * light is enough or its spare logs are few. Pure.
 */
export function charcoalBatch(light: number, spareLogs: number): number {
  if (light >= LIGHT_WANTED || spareLogs < CHARCOAL_LOGS) return 0;
  return Math.max(0, Math.min(BATCH, Math.ceil((LIGHT_WANTED - light) / 4), Math.floor((spareLogs * 6) / 7)));
}
// What it keeps carrying for its own work: the workshop never takes the
// carried stock below this (review: it burned the coal it carried, the coal
// milestone reopened and sent it down the mine; it smelted the cobblestone
// it keeps for plugs and floors)
const KEEP_CARRIED: Record<string, number> = { coal: 16, charcoal: 16, cobblestone: 32 };
// Milestones that use iron: raw iron stays out of the furnace while one is open (it smelts it itself)
const IRON_MILESTONES = ["iron_pickaxe", "iron_sword", "shield", "iron_spares", "bucket", "iron_armor", "iron_tools"];

/** Part of making smooth stone: cobblestone into stone, stone into smooth stone. */
export const isStoneJob = (job: { output: string }): boolean => job.output === "stone" || job.output === "smooth_stone";
// While smooth stone is wanted, the stone jobs and the rest take turns (the
// ores never run out: behind them, stone was never smelted)
let stoneNext = true;

/**
 * What to put in the furnace next, from what it has (carried and stored):
 * the first job with something past its pile, the stone jobs before the
 * rest when it's their turn (`stoneFirst`). Pure.
 */
export function pickSmeltJob(
  have: (name: string) => number,
  pileOf: (job: (typeof SMELT_JOBS)[number]) => number = (job) => job.above,
  stoneFirst = false
): { input: string; output: string; count: number } | null {
  const jobs = stoneFirst ? [...SMELT_JOBS.filter(isStoneJob), ...SMELT_JOBS.filter((j) => !isStoneJob(j))] : SMELT_JOBS;
  for (const job of jobs) {
    const spare = have(job.input) - pileOf(job);
    if (spare > 0) return { input: job.input, output: job.output, count: Math.min(BATCH, spare) };
  }
  return null;
}

const carried = (name: string): number => bot.inventory.items().filter((i) => i.name === name).reduce((n, i) => n + i.count, 0);
const isLog = (name: string): boolean => catalog().isLog(name);
const carriedLogs = (): number => bot.inventory.items().filter((i) => isLog(i.name)).reduce((n, i) => n + i.count, 0);
/** What it carries beyond what it keeps for its own work (logs: beyond its 20, whatever the kind). */
const spare = (name: string): number => {
  if (isLog(name)) return Math.max(0, Math.min(carried(name), carriedLogs() - CARRIED_LOGS));
  return Math.max(0, carried(name) - (KEEP_CARRIED[name] ?? 0));
};

/**
 * Brings `want` spare of `name` from its chests: what it keeps carrying is
 * topped up first, so chest stock is spare on top of it.
 */
async function fetchSpare(name: string, want: number): Promise<void> {
  const short = want - spare(name);
  if (short <= 0 || inventoryFull()) return;
  const { takeItems } = await import("../actions/storage");
  await takeItems([{ name, count: short + Math.max(0, (KEEP_CARRIED[name] ?? 0) - carried(name)) }], true);
}

/**
 * How much more smooth stone its shelter's weak walls want, with coal
 * enough to make it (REINFORCE_COAL); 0 when none.
 */
async function smoothStoneWanted(): Promise<number> {
  const { owned, REINFORCE_COAL } = await import("./milestones");
  if (owned(["coal", "charcoal"]) < REINFORCE_COAL) return 0;
  const { shelterWeakCells, smoothStoneAtHand } = await import("./reinforce");
  return Math.max(0, shelterWeakCells().length - (await smoothStoneAtHand()));
}

/** Its home furnace (the block), or null. */
async function homeFurnace(): Promise<Block | null> {
  const { shelterSlots } = await import("../actions/building");
  const spot = shelterSlots()?.furnace;
  const furnace = spot ? knownBlock(new Vec3(spot.x, spot.y, spot.z)) : null;
  return furnace?.name === "furnace" ? furnace : null;
}

/** Opens its home furnace (walking there); null when it can't. */
async function openHome(furnace: Block): Promise<Furnace | null> {
  const p = furnace.position;
  if (!(await goTo(new pf.goals.GoalNear(p.x, p.y, p.z, 2))).ok) return null;
  const { openFurnaceAt } = await import("../core/containers");
  const opened = await openFurnaceAt(furnace);
  return opened.ok ? opened.value : null;
}

/**
 * Takes `names` (done or still waiting) out of its home furnace: iron a
 * milestone needs is fetched from there before a trip down for more
 * (review). How many it took.
 */
export async function takeFromHomeFurnace(names: string[]): Promise<number> {
  const furnace = await homeFurnace();
  if (!furnace) return 0;
  const window = await openHome(furnace);
  if (!window) return 0;
  const { closeWindow, takeFromFurnace } = await import("../core/containers");
  let took = 0;
  try {
    const out = window.outputItem();
    if (out && names.includes(out.name)) took += (await takeFromFurnace(window, "output", "taking out what's done"))?.count ?? 0;
    const input = window.inputItem();
    if (input && names.includes(input.name)) took += (await takeFromFurnace(window, "input", "taking out what's waiting"))?.count ?? 0;
    const left = window.inputItem();
    if (!window.outputItem()) (await import("../actions/furnaces")).noteOvenLeft(furnace, left?.name ?? "", left?.count ?? 0);
  } finally {
    closeWindow(window);
  }
  return took;
}

/** Its light now, in torches: torches, coal and charcoal (4 each), carried and in its chests. */
async function lightOwned(): Promise<number> {
  const { storedInReach } = await import("../actions/storage");
  // (looking for coal in its chests finds charcoal too)
  const { beingMade } = await import("../actions/furnaces");
  return carried("torch") + storedInReach("torch") + 4 * (carried("coal") + carried("charcoal") + storedInReach("coal") + beingMade("charcoal"));
}

/** Charcoal from spare logs while its light is short (see charcoalBatch), or null. */
async function charcoalJob(): Promise<{ input: string; output: string; count: number } | null> {
  const { storedInReach } = await import("../actions/storage");
  const spareLogs = Math.max(0, carriedLogs() - CARRIED_LOGS) + storedInReach("logs");
  const count = charcoalBatch(await lightOwned(), spareLogs);
  return count > 0 ? { input: "logs", output: "charcoal", count } : null;
}

// Its own furnaces this near it are tended together
const TEND_RANGE = 32;
const DULL = ["nothing to smelt", "the furnace is still busy", "nothing more is wanted"];

/**
 * A visit to its furnaces near it, MOST_FURNACES at most (its shelter's one
 * with none near): see tendOne. The first takes any batch, the others only
 * what's wanted now. What it did, or why not.
 */
export async function tendFurnace(): Promise<ActionResult<string>> {
  // The list of furnaces belongs to this floor. Fetching a batch from
  // home would leave the next furnace a whole staircase below it.
  if ((await import("./mine")).downInTheMine()) {
    const { keepNear, reachNow } = await import("../actions/goToKnown");
    return keepNear(Math.min(SAME_BUILDING, reachNow()), () => tendNearby(null));
  }
  return tendNearby(await homeFurnace());
}

async function tendNearby(home: Block | null): Promise<ActionResult<string>> {
  const { busyNow, MOST_FURNACES, ownOvensNear, OVEN_VISIT_RANGE } = await import("../actions/furnaces");
  const near = ownOvensNear(TEND_RANGE).slice(0, MOST_FURNACES);
  const { storedInReach } = await import("../actions/storage");
  const hasOre = () => SMELT_JOBS.some(j => isBlastInput(j.input) && (spare(j.input) > 0 || storedInReach(j.input) > 0));
  const blast = hasOre() ? ownOvensNear(OVEN_VISIT_RANGE, "blast_furnace").filter(b => !busyNow(b)) : [];
  const furnaces = [...blast, ...(near.length > 0 ? near : home ? [home] : [])];
  if (furnaces.length === 0) return fail("not_found", "no furnace at home");
  const said: string[] = [];
  let failed: ActionResult<string> | null = null;
  let visits = 0;
  for (const [i, furnace] of furnaces.entries()) {
    if (visits >= MOST_FURNACES) break;
    if (furnace.name === "blast_furnace" && !hasOre()) continue;
    if (isCommandCancelled()) return fail("aborted", "stopped");
    // (the free ones still to come share what there is with it)
    const open = 1 + furnaces.slice(i + 1).filter(f => f.name === furnace.name && !busyNow(f)).length;
    const did = await tendOne(furnace, i > blast.length, Math.min(open, MOST_FURNACES - visits));
    if (did.ok && (furnace.name !== "blast_furnace" || !DULL.includes(did.value))) visits++;
    if (did.ok) said.push(did.value);
    else failed ??= did;
  }
  if (said.length === 0 && failed) return failed;
  const news = said.filter((t) => t && !DULL.includes(t));
  return ok(news.length > 0 ? news.join("; ") : (said[0] ?? ""));
}

/**
 * One furnace: what's done taken out, the next batch and fuel (from its
 * chests, and what it carries beyond its own stock) put in, left smelting.
 * `wanted`: only what something takes now (its house, its shelter's walls,
 * ingots, light), never more of what it has piles of: that would only burn
 * its coal faster. What's in its other furnaces already counts. `open`: how
 * many furnaces, with this one, there are to share what's wanted between.
 */
async function tendOne(furnace: Block, wanted: boolean, open: number): Promise<ActionResult<string>> {
  const { beingMade, burning, noteOvenLeft, shareOf, smeltsEach } = await import("../actions/furnaces");
  const { closeWindow, takeFromFurnace, windowStep } = await import("../core/containers");
  const done: string[] = [];
  // First a look: what's done comes out; a furnace still busy is left to it
  // (nothing fetched from the chests for it, review)
  let window = await openHome(furnace);
  if (!window) return fail("unreachable", "can't get to my furnace");
  let busy = false;
  let fueled = false;
  try {
    const out = await takeFromFurnace(window, "output", "taking out what's done");
    if (out) done.push(`took out ${out.count} ${out.name.replace(/_/g, " ")}`);
    let left = window.inputItem();
    fueled = window.fuelItem() !== null;
    // Its fuel ran out with some still in it: that never gets done, and taken
    // for a busy furnace it was never loaded again. Out, and a new batch in
    if (left && !fueled && !(await burning(window, furnace))) {
      const took = await takeFromFurnace(window, "input", "taking out what its fuel didn't do");
      if (took) done.push(`took back ${took.count} ${took.name.replace(/_/g, " ")} its fuel didn't do`);
      left = window.inputItem();
    }
    // As it is now (one it hadn't written down, too)
    busy = !!left || !!window.outputItem();
    if (!window.outputItem()) noteOvenLeft(furnace, left?.name ?? "", left?.count ?? 0);
  } finally {
    closeWindow(window);
  }
  if (busy) return ok(done.concat("the furnace is still busy").join("; "));
  const { storedInReach } = await import("../actions/storage");
  const { MILESTONES } = await import("./milestones");
  const ironOpen = MILESTONES.some((m) => IRON_MILESTONES.includes(m.id) && !m.done());
  // Smooth stone its shelter still needs (only with coal to spare): stone
  // smelted into it, and cobblestone into stone past no pile instead of 256
  const smooth = Math.max(0, (await smoothStoneWanted()) - beingMade("smooth_stone"));
  const stoneTurn = smooth > 0 && stoneNext;
  const blast = furnace.name === "blast_furnace";
  const stock = (name: string) => blast && !isBlastInput(name) ? 0 : spare(name) + storedInReach(name);
  const have = (name: string): number => {
    if (name === "raw_iron" && ironOpen) return 0;
    // (what its next house makes of its sand is for its plan to say)
    if (name === "sand" && (getMemory().housePlace || getMemory().building)) return 0;
    const n = stock(name);
    return name === "stone" ? Math.min(n, smooth) : n;
  };
  // What the house it's building takes comes first: it waits for it
  const forHouse = (await import("../building/project")).smeltForHouse(stock, beingMade);
  // (stone for its walls, past no pile, only as long as too little is on its way)
  const stoneShort = smooth > beingMade("stone") + have("stone");
  const pileOf = (j: (typeof SMELT_JOBS)[number]): number => (j.input === "cobblestone" && stoneShort ? 0 : wanted && j.above > 0 ? Infinity : j.above);
  let job = forHouse ?? pickSmeltJob(have, pileOf, stoneTurn);
  // Raw ores first; then charcoal from spare logs while its light is short
  const priority = forHouse || (job && (isBlastInput(job.input) || (stoneTurn && isStoneJob(job))));
  if (!blast && !priority) job = (await charcoalJob()) ?? job;
  if (!job) return ok(done.concat(wanted ? "nothing more is wanted" : "nothing to smelt").join("; "));
  // Its even share of what's wanted (what there's only a pile of goes in one)
  const listed = SMELT_JOBS.find((j) => j.input === job!.input && j.output === job!.output);
  if (job === forHouse) job = { ...job, count: shareOf(forHouse.total, open) };
  else if (job.output === "charcoal") job = { ...job, count: shareOf(job.count, open) };
  else if (listed && pileOf(listed) === 0) job = { ...job, count: shareOf(have(job.input), open) };
  // A wooden tool fills the fuel slot by itself and burns for just one item.
  const { oldWoodenTool } = await import("../actions/fuel");
  const oldTool = fueled ? null : oldWoodenTool(bot.inventory.items());
  if (oldTool) job = { ...job, count: 1 };
  // The batch from the chests (what it carries beyond its stock counts too)
  if (job.input === "logs") {
    // Logs of any kind from its chests (its own 20 kept), then the kind it has most of
    const short = job.count + Math.ceil(job.count / 6) - Math.max(0, carriedLogs() - CARRIED_LOGS);
    if (short > 0 && !inventoryFull() && storedInReach("logs") > 0) {
      const { takeItems } = await import("../actions/storage");
      await takeItems([{ name: "logs", count: short + Math.max(0, CARRIED_LOGS - carriedLogs()) }], true);
    }
    const kinds = [...new Set(bot.inventory.items().filter((i) => catalog().makesCharcoal(i.name)).map((i) => i.name))].sort((a, b) => carried(b) - carried(a));
    if (!kinds[0]) return ok(done.concat("no spare logs for charcoal").join("; "));
    job = { ...job, input: kinds[0] };
  } else if (storedInReach(job.input) > 0) await fetchSpare(job.input, job.count);
  const charcoal = job.output === "charcoal";
  // (of the logs for charcoal, one in seven is the fuel for the rest)
  const n = Math.min(spare(job.input), job.count, charcoal && !fueled ? Math.floor(((carriedLogs() - CARRIED_LOGS) * 6) / 7) : Infinity);
  if (n <= 0) return ok(done.concat("nothing to smelt").join("; "));
  // With a lot of wood about, planks burn and the coal is kept for torches
  // (owner); else coal, then charcoal
  const { woodPlenty, woodNow } = await import("../actions/fuel");
  const plenty = woodPlenty(woodNow());
  const coal = spare("coal") + spare("charcoal") + storedInReach("coal") > 0;
  const needsFuel = !fueled && !oldTool;
  const planksName = plenty && needsFuel ? await planksForFurnace(Math.ceil(n / PER_PLANK), coal && !charcoal, charcoal ? { name: job.input, count: n } : null) : null;
  // Charcoal burns planks, never the coal it's there to save
  if (charcoal && (!plenty || (needsFuel && !planksName))) return ok(done.concat("not enough wood to burn for charcoal").join("; "));
  const fuelNeeded = needsFuel ? Math.ceil(n / (planksName ? PER_PLANK : PER_FUEL)) : 0;
  // (looking for coal in its chests finds charcoal too: what it has in hand decides)
  let fuelName = planksName ?? "coal";
  if (fuelNeeded > 0 && !planksName && storedInReach(fuelName) > 0 && spare(fuelName) < fuelNeeded) await fetchSpare(fuelName, fuelNeeded);
  if (!planksName && spare("coal") === 0 && spare("charcoal") > 0) fuelName = "charcoal";
  if (fuelNeeded > 0 && spare(fuelName) === 0) return ok(done.concat("no spare fuel").join("; "));
  if (isCommandCancelled()) return fail("aborted", "stopped");
  window = await openHome(furnace);
  if (!window) return fail("unreachable", "can't get to my furnace");
  try {
    if (window.inputItem()) return ok(done.concat("the furnace is busy now").join("; "));
    let batch = Math.min(n, spare(job.input));
    if (batch <= 0) return ok(done.concat("nothing to smelt").join("; "));
    const existing = window.fuelItem();
    if (existing) {
      batch = Math.min(batch, Math.floor(existing.count * smeltsEach(existing.name)));
    } else {
      const per = planksName ? PER_PLANK : PER_FUEL;
      const fuel = Math.min(spare(fuelName), Math.ceil(batch / per));
      if (!oldTool && !fuel) return ok(done.concat("no spare fuel").join("; "));
      const put = oldTool
        ? await windowStep(`burning my old ${oldTool.replace(/_/g, " ")}`, () => window!.putFuel(bot.registry.itemsByName[oldTool]!.id, null, 1))
        : await windowStep("fuelling", () => window!.putFuel(bot.registry.itemsByName[fuelName]!.id, null, fuel));
      if (!put.ok) return put;
      if (oldTool) console.log(`Workshop: burning my old ${oldTool.replace(/_/g, " ")} as fuel.`);
      else batch = Math.min(batch, Math.floor(fuel * per));
    }
    const loaded = await windowStep(`putting ${job.input} in`, () => window!.putInput(bot.registry.itemsByName[job.input]!.id, null, batch));
    if (!loaded.ok) return loaded;
    stoneNext = !forHouse && !isStoneJob(job);
    done.push(`left ${batch} ${job.input.replace(/_/g, " ")} smelting into ${job.output.replace(/_/g, " ")}`);
    // Checked between its tasks once it should be done (actions/furnaces)
    const inIt = window.inputItem();
    if (inIt) noteOvenLeft(furnace, inIt.name, inIt.count);
  } finally {
    closeWindow(window);
  }
  return ok(done.join("; "));
}

/**
 * Torches made from coal it doesn't need for its own stock (stored, or
 * carried beyond it) when its torches run low, only as many as the coal and
 * the wood it has make: never a trip out or down for more (review: asking
 * for 32 torches with 2 coal sent it mining from inside its night routine).
 */
export async function topUpTorches(): Promise<void> {
  const { storedInReach } = await import("../actions/storage");
  const torches = carried("torch") + storedInReach("torch");
  if (torches >= TORCH_STOCK) return;
  const coalWanted = Math.ceil((TORCH_STOCK - torches) / 4);
  // (coal from its chests finds charcoal too: whichever it takes is spare)
  if (storedInReach("coal") > 0) {
    await fetchSpare("coal", coalWanted);
    if (spare("coal") + spare("charcoal") < coalWanted) await fetchSpare("charcoal", coalWanted - spare("coal"));
  }
  const { catalog } = await import("../core/catalog");
  const items = bot.inventory.items();
  const planks = items.filter((i) => i.name.endsWith("_planks")).reduce((n, i) => n + i.count, 0);
  const logs = items.filter((i) => catalog().isLog(i.name)).reduce((n, i) => n + i.count, 0);
  const sticks = carried("stick") + 2 * planks + 8 * logs;
  const make = Math.min(TORCH_STOCK - torches, 4 * (spare("coal") + spare("charcoal")), 4 * sticks);
  if (make < 4) return;
  const { acquire } = await import("./acquire");
  const { liveWorld } = await import("./world");
  if ((await acquire("torch", carried("torch") + make, liveWorld)).ok) console.log(`Workshop: made torches (${carried("torch")} carried).`);
}
/** The workshop round: the furnace tended, torches topped up. Says what it did. */
// Only what's in the building it's in: ore and coal carried over from another
// one took minutes for a few ingots (its shelter's furnace gets its batch on
// the way down its mine, homeChores)
const SAME_BUILDING = 24;

export async function workshop(): Promise<void> {
  const { keepNear } = await import("../actions/goToKnown");
  await keepNear(SAME_BUILDING, theRound);
}

async function theRound(): Promise<void> {
  const furnace = await tendFurnace();
  if (furnace.ok && furnace.value && !DULL.includes(furnace.value)) chatter(`Workshop: ${furnace.value}.`, "workshop");
  else if (!furnace.ok) console.log(`Workshop: ${furnace.ok ? "" : furnace.detail}.`);
  if (!isCommandCancelled()) await topUpTorches();
}
