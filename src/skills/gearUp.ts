// Path: src/skills/gearUp.ts
// Its tools, the one place that says which to make: always the best it can
// from what it owns (its bag and its chests), and before anything else its
// materials could go into. Diamond with the diamonds for it, else iron (raw
// iron is smelted), else stone, and wooden only with nothing else. How much
// faster each is: docs/tool-speeds.md.

import { keepNear } from "../actions/goToKnown";
import { currentDimension } from "../actions/perception";
import { bot } from "../core/body";
import { catalog } from "../core/catalog";
import { isCommandCancelled } from "../core/commandContext";
import { describeFailure, fail, ok, type ActionResult } from "../core/result";
import { TIER, toolTier } from "./capabilities";

export type Tool = "pickaxe" | "shovel" | "axe" | "sword" | "hoe";
export type Material = "diamond" | "iron" | "stone" | "wooden";

/** The tools in the order they're made, with how much of its material each takes. */
export const TOOLS: Array<[Tool, number]> = [
  ["pickaxe", 3],
  ["shovel", 1],
  ["axe", 3],
  ["sword", 2],
  ["hoe", 2],
];
const costOf = (tool: Tool): number => TOOLS.find(([t]) => t === tool)![1];

export type Owned = { diamond: number; iron: number; stone: number };

/** The best material it can make a tool of from what it owns. Pure. */
export function bestTier(tool: Tool, owned: Owned): Material {
  const cost = costOf(tool);
  return (["diamond", "iron", "stone"] as const).find((m) => owned[m] >= cost) ?? "wooden";
}

/**
 * The iron and diamond tools to make now, in order: each one better than the
 * one it has of its kind (`tierOf`), as far as what it owns goes. `stored`:
 * those lying in its chests, which take nothing. Pure.
 */
export function toolsDue(owned: Owned, tierOf: (tool: Tool) => number, stored: (item: string) => boolean = () => false): Array<{ tool: Tool; material: "diamond" | "iron" }> {
  const left = { ...owned };
  const due: Array<{ tool: Tool; material: "diamond" | "iron" }> = [];
  for (const [tool, cost] of TOOLS)
    for (const material of ["diamond", "iron"] as const) {
      if (tierOf(tool) >= TIER[material]) break; // as good already
      const lying = stored(`${material}_${tool}`);
      if (!lying && left[material] < cost) continue;
      if (!lying) left[material] -= cost;
      due.push({ tool, material });
      break;
    }
  return due;
}

const has = (tool: Tool): boolean => bot.inventory.items().some((i) => catalog().toolKind(i.name) === tool);
const carried = (name: string): number => bot.inventory.items().filter((i) => i.name === name).reduce((n, i) => n + i.count, 0);

/** What it can make tools of, in its bag and its chests in reach. `ready`: what needs no smelting. */
async function ownedNow(ready = false): Promise<Owned> {
  const { storedInReach } = await import("../actions/storage");
  const all = (names: string[]): number => names.reduce((n, name) => n + carried(name) + storedInReach(name), 0);
  return {
    diamond: all(["diamond"]),
    iron: all(ready ? ["iron_ingot"] : ["iron_ingot", "raw_iron"]),
    stone: all(["cobblestone", "cobbled_deepslate", "blackstone"]),
  };
}

/** The iron and diamond tools it can have now and hasn't (none while what it left for a trip is still to come back, or away from the overworld: home is where they're made). */
export async function toolsDueNow(): Promise<Array<{ tool: Tool; material: "diamond" | "iron" }>> {
  const { endgame } = await import("./endgame/state");
  if (currentDimension() !== "overworld") return [];
  if (Object.keys(endgame().obsidianTrip?.left ?? {}).length > 0) return [];
  const { storedInReach } = await import("../actions/storage");
  return toolsDue(await ownedNow(), toolTier, (item) => storedInReach(item) > 0);
}

/** Gets this tool: out of its chests if one's there, else made. */
async function getTool(tool: Tool, material: Material): Promise<ActionResult> {
  const item = `${material}_${tool}`;
  const before = carried(item);
  const { storedInReach, takeItems } = await import("../actions/storage");
  if (storedInReach(item) > 0) {
    await takeItems([{ name: item, count: 1 }], true);
    if (carried(item) > before) return ok();
  }
  const { makeFromIron, makeDiamondGear } = await import("./milestones");
  // (from what it owns: never off to its mine for it)
  if (material === "diamond") return makeDiamondGear(item, false);
  if (material === "iron") return makeFromIron([[item, costOf(tool)]], false);
  // Stone: the cobblestone in its chests taken first (crafting only uses what it carries)
  if (material === "stone" && carried("cobblestone") + carried("cobbled_deepslate") + carried("blackstone") < costOf(tool)) await takeItems([{ name: "cobblestone", count: 8 }], true);
  const { acquire } = await import("./acquire");
  const { liveWorld } = await import("./world");
  return acquire(item, before + 1, liveWorld);
}

/** Upgrade all tools, or just the one needed for a milestone. */
export async function bestTools(only?: Tool): Promise<ActionResult> {
  for (const { tool, material } of await toolsDueNow()) {
    if (only && tool !== only) continue;
    if (isCommandCancelled()) return fail("aborted", "stopped");
    console.log(`Tools: the best ${tool} I can have is ${material}; getting it.`);
    const got = await getTool(tool, material);
    if (!got.ok) return got;
  }
  return ok();
}

/** One of a kind it has none of, the best it can have: the next material down when one can't be had after all. */
export async function getBest(tool: Tool): Promise<ActionResult> {
  const owned = await ownedNow();
  let last: ActionResult = fail("missing_items", `nothing to make a ${tool} of`);
  for (const material of ["diamond", "iron", "stone", "wooden"] as const) {
    if (has(tool)) return ok();
    if (isCommandCancelled()) return fail("aborted", "stopped");
    if (material !== "wooden" && owned[material] < costOf(tool)) continue;
    console.log(`Gear: no ${tool}; making a ${material} one from what I own.`);
    last = await getTool(tool, material);
  }
  return has(tool) ? ok() : last;
}

/** Spare pickaxes, up to `n` in all, each the best it can make from its bag and its chests alone (nothing is smelted or gone out for). */
export async function sparePickaxes(n: number): Promise<void> {
  const { acquire } = await import("./acquire");
  const { liveWorld, SOURCES } = await import("./world");
  const fromChests = { ...liveWorld, sources: SOURCES.filter((s) => s.name === "taking from my chests") };
  while (bot.inventory.items().filter((i) => catalog().toolKind(i.name) === "pickaxe").length < n && !isCommandCancelled()) {
    const item = `${bestTier("pickaxe", await ownedNow(true))}_pickaxe`;
    const got = await acquire(item, carried(item) + 1, fromChests);
    if (!got.ok) return console.log(`Gear: no spare ${item.replace(/_/g, " ")} (${describeFailure(got)}).`);
  }
}

// A trip to its mine takes about this many blocks out: as much pickaxe as
// that goes with it (three iron ones, or one good diamond one)
const TRIP_USES = 750;
const MOST_PICKAXES = 3;

/**
 * For a trip to its mine: its best tools, and as much iron or better pickaxe
 * as the trip takes, so it doesn't go on with a stone one. The ones in its
 * chests first, then the best it can make.
 */
export async function toolsForTheMine(): Promise<void> {
  const best = await bestTools();
  if (!best.ok) console.log(`Tools: not all of the best ones yet (${describeFailure(best)}).`);
  await enoughPickaxe();
}

/** As much iron or better pickaxe as a trip takes: out of its chests in reach, then the best it can make. */
export async function enoughPickaxe(): Promise<void> {
  const { storedInReach, takeItems } = await import("../actions/storage");
  const { acquire } = await import("./acquire");
  const { liveWorld, SOURCES } = await import("./world");
  const fromChests = { ...liveWorld, sources: SOURCES.filter((s) => s.name === "taking from my chests") };
  const c = catalog();
  const good = (): Array<{ maxDurability: number; durabilityUsed: number }> =>
    bot.inventory.items().filter((i) => c.toolKind(i.name) === "pickaxe" && c.toolTier(i.name) >= TIER.iron);
  const usesLeft = (): number => good().reduce((n, i) => n + (i.maxDurability ?? 0) - (i.durabilityUsed ?? 0), 0);
  while (good().length < MOST_PICKAXES && usesLeft() < TRIP_USES && !isCommandCancelled()) {
    const had = good().length;
    const stored = ["diamond_pickaxe", "iron_pickaxe"].find((item) => storedInReach(item) > 0);
    const material = bestTier("pickaxe", await ownedNow(true));
    if (stored) await takeItems([{ name: stored, count: 1 }], true);
    else if (material === "diamond" || material === "iron") await acquire(`${material}_pickaxe`, carried(`${material}_pickaxe`) + 1, fromChests);
    if (good().length <= had) return;
  }
}

/**
 * A pickaxe and a sword, each the best it can make from what it owns (bag
 * and chests), for the ones it lacks. True when it has both afterwards.
 */
export const gearUp = (): Promise<boolean> =>
  keepNear(GEAR_REACH, async () => {
    for (const tool of ["pickaxe", "sword"] as const) await getBest(tool);
    return has("pickaxe") && has("sword");
  });
// In its bag and its chests near (home, or a floor of its mine): nothing it
// would have to go mining for or fetch from far off
const GEAR_REACH = 32;
