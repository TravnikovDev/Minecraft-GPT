// Path: src/skills/acquire.ts
// Getting an item from scratch (Phase 6): the one planner the skills share.
// acquire(item, n) asks the craft planner what's missing, gets each missing
// raw material from a source (logs from trees, cobblestone from stone, wool
// from sheep...), makes sure there's a crafting table when a recipe needs
// one, crafts, and checks again. Bounded: a few rounds at most, and a source
// that just failed is set aside for a while (the next one is tried).
//
// Nothing here calls the ensure* helpers, and they call this (actions/ensure):
// the old ensure -> tools -> crafting -> gathering recursion is gone.

import { AsyncLocalStorage } from "node:async_hooks";
import { fail, isMineTrouble, ok, type ActionResult } from "../core/result";
import { isCommandCancelled } from "../core/commandContext";

// A material the planner went out for may otherwise look like incidental loot.
export const collecting = new AsyncLocalStorage<string>();

const MAX_ROUNDS = 6;
const MAX_DEPTH = 6;
// A source that failed twice in a row waits a minute. Once for five minutes
// was far too harsh: one tree it couldn't reach blocked all wood, and every
// milestone failed in a row (fresh-world test)
const DEMOTED_FOR_MS = 60_000;
const FAILS_BEFORE_DEMOTION = 2;
const failsInARow = new Map<string, number>();
// How many tries at a material in a row came to nothing near by (for `last`)
const triesFailed = new Map<string, number>();
const TRIES_BEFORE_LAST = 2;

/** A way to get a raw material. */
export type Source = {
  name: string;
  /** Which missing material (exact name or group like "logs") it gets. */
  gets: (material: string) => boolean;
  /** What it needs first for `count` of `material` (a pickaxe to mine stone, a furnace and logs for charcoal): items to acquire. */
  needs?: (material: string, count: number) => { item: string; count: number }[];
  /**
   * What's under way already, looked at before its `needs` (or they'd be got
   * a second time): ok when it got some, a failure to wait with, null when
   * there's nothing.
   */
  underway?: (material: string, count: number) => Promise<ActionResult<unknown> | null>;
  /** Gets about `count` of it; ok when it got any. */
  run: (material: string, count: number, stopWhen?: () => boolean) => Promise<ActionResult>;
  /** It collects from the world (trees, stone, ores, animals): those get the margin; making things (smelting) doesn't. */
  collects?: boolean;
  /**
   * A last resort (a long trip): used only for what nothing nearer gets, or
   * what its nearer ways really failed at (not a wait: night, hurt, its mine
   * not ready) in two tries at it; never for something it can make or
   * collect near by.
   */
  last?: boolean;
};

/** What acquire works with: the live game by default, a fake in tests. */
export type AcquireWorld = {
  /** How many it has (exact name or group). */
  have: (item: string) => number;
  /** What crafting `count` more would still need (raw materials), and whether a recipe on the way needs a table. */
  plan: (item: string, count: number) => { missing: { name: string; count: number }[]; needsTable: boolean };
  /** Crafts it (and its parts) from what it carries. */
  craft: (item: string, count: number) => Promise<boolean>;
  /** A failed craft already tried to make room. */
  inventoryFull?: () => boolean;
  /** A crafting table carried or close by. */
  tableAccess: () => boolean;
  sources: Source[];
  /** One gathering trip for its own sake, even if the item can be crafted. */
  collectOnce?: { source: string; stopWhen: () => boolean };
};

const demotedUntil = new Map<string, number>();

/**
 * Gets `count` of `item` (an exact item, or "logs"), crafting and gathering
 * what's needed. `depth` guards the prerequisites (a table, a pickaxe).
 */
/**
 * How much to collect when `n` raw resources are missing: about 20% more,
 * at least one spare (owner: a 10-30% margin, only for collecting from the
 * world, never for items or furniture it makes). Pure.
 */
export const withMargin = (n: number): number => Math.ceil(n * GATHER_MARGIN);
const GATHER_MARGIN = 1.2;

export async function acquire(item: string, count: number, world: AcquireWorld, depth = 0): Promise<ActionResult> {
  // Deep enough for diamonds: iron pickaxe -> ingots -> furnace -> stone -> wooden pickaxe -> table
  if (depth > MAX_DEPTH) return fail("missing_items", `${item}: too many things needed first`);
  // Tools for the trip still use the ordinary planner.
  const trip = depth === 0 ? world.collectOnce : undefined;
  // Only rounds that got nothing count against it: a craft that makes 1 of 6
  // chests at a time is progress (it gave up on the 6th, fresh-world test)
  let lastHave = -1;
  // Why the last source failed: said instead of a recipe it fell back to
  // (game test: mining refused, it was hurt, and it said "I don't know how
  // to get raw iron block")
  let lastFailure: ActionResult | null = null;
  // The last resort for a material, when its nearer ways are out of it
  const counted = new Set<string>();
  const lastResort = (material: string): Source | undefined => {
    const far = world.sources.find((s) => s.last && s.gets(material) && !demoted(s, material));
    if (!far || !world.sources.some((s) => !s.last && s.gets(material))) return far;
    if (!lastFailure || lastFailure.ok || isWaiting(lastFailure)) return undefined;
    if (!counted.has(material)) triesFailed.set(material, (triesFailed.get(material) ?? 0) + 1);
    counted.add(material);
    return (triesFailed.get(material) ?? 0) >= TRIES_BEFORE_LAST ? far : undefined;
  };
  // It can't be made or collected: the item itself out of its last resort
  const orElse = async (result: ActionResult): Promise<ActionResult> => {
    const failed = lastFailure && !lastFailure.ok ? lastFailure : null;
    if (depth > 0 || result.ok || isCommandCancelled() || isWaiting(result) || (failed && isWaiting(failed))) return result;
    const far = world.sources.find((s) => s.last && s.gets(item) && !demoted(s, item));
    if (!far) return result;
    const tries = (triesFailed.get(`made ${item}`) ?? 0) + 1;
    triesFailed.set(`made ${item}`, tries);
    if (failed && tries < TRIES_BEFORE_LAST) return result;
    await far.run(item, count - world.have(item));
    if (world.have(item) < count) return result;
    triesFailed.delete(`made ${item}`);
    return ok();
  };
  for (let round = 0, stalled = 0; stalled < MAX_ROUNDS && round < MAX_ROUNDS * 4; round++) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    const have = world.have(item);
    if (have >= count) return ok();
    if (have <= lastHave) stalled++;
    lastHave = have;
    const want = count - have;

    // A table first when a recipe on the way needs one (its planks would
    // otherwise be counted for the item and then used up by the table)
    const plan = trip ? { missing: [{ name: item, count: want }], needsTable: false } : world.plan(item, want);
    if (plan.needsTable && !world.tableAccess()) {
      const table = await acquire("crafting_table", 1, world, depth + 1);
      if (!table.ok) return table;
      continue; // plan again with the table
    }

    // A raw material itself (logs, cobblestone, wool, coal): straight from
    // its source, not through some recipe for it (wool from string, coal
    // from a coal block) unless that recipe can be made right now
    const direct = trip
      ? world.sources.find((s) => s.name === trip.source && s.collects && s.gets(item))
      : world.sources.find((s) => !s.last && s.gets(item) && !demoted(s, item));
    if (trip && !direct) return fail("missing_items", `I can't get ${item} by ${trip.source}`);
    let raw = direct && plan.missing.length > 0 ? [{ name: item, count: want }] : plan.missing;
    console.log(`Getting ${want} ${item} (round ${round + 1}): ${raw.length ? `missing ${raw.map((m) => `${m.count} ${m.name}`).join(", ")}` : "crafting it"}.`);

    if (raw.length === 0) {
      // A craft only counts if the item really came out (a planner that thinks
      // the third wool can be crafted from two burned every round silently)
      const crafted = await world.craft(item, want);
      if (crafted && world.have(item) > have) continue;
      if (isCommandCancelled()) return fail("aborted", "stopped");
      if (world.have(item) <= have && world.inventoryFull?.()) return fail("full", `no room to craft ${item}`);
      console.log(`Crafting ${item} didn't work${direct ? `; getting it by ${direct.name} instead` : "; planning again"}.`);
      if (!direct) continue;
      raw = [{ name: item, count: want }];
    }

    for (const m of raw) {
      const source = trip ? direct : world.sources.find((s) => !s.last && s.gets(m.name) && !demoted(s, m.name)) ?? lastResort(m.name);
      // A part nothing gives but a recipe (a bowl for soup, planned as
      // missing with no planks on it): made first, from what that takes
      // A missing block made from the very material we're after can't
      // supply it. Keep the reason the original source failed.
      if (!source && m.name !== item && depth < MAX_DEPTH &&
          !world.plan(m.name, m.count).missing.some((x) => x.name === m.name || x.name === item)) {
        const made = await acquire(m.name, world.have(m.name) + m.count, world, depth + 1);
        if (!made.ok) return made;
        continue;
      }
      if (!source) return orElse(lastFailure ?? fail("missing_items", `I don't know how to get ${m.name.replace(/_/g, " ")}`));
      const underway = (await source.underway?.(m.name, m.count)) ?? null;
      if (isCommandCancelled()) return fail("aborted", "stopped");
      if (underway?.ok) break; // planned again with what that brought
      if (underway) return underway;
      for (const need of source.needs?.(m.name, m.count) ?? []) {
        if (world.have(need.item) >= need.count) continue;
        const got = await acquire(need.item, need.count, world, depth + 1);
        if (!got.ok) return got;
      }
      // The margin only for collecting raw resources, never for making things
      const result = await collecting.run(m.name, () => source.run(m.name, source.collects ? withMargin(m.count) : m.count, trip?.stopWhen));
      if (isCommandCancelled()) return fail("aborted", "stopped");
      // Unloading during a trip must not add the old stock to the next batch.
      if (trip) {
        if (world.have(item) >= count) return ok();
        return result.ok ? fail("partial", `finished one trip for ${item}`) : result;
      }
      // A trip can run out of chest space even with room in the bag.
      // Packing again won't help with that, nightfall or a busy furnace.
      if (!result.ok && (result.reason === "full" || result.reason === "after_dark" || result.reason === "smelting")) return result;
      const key = `${source.name}:${m.name}`;
      if (result.ok) {
        failsInARow.delete(key);
        triesFailed.delete(m.name);
      } else {
        // What it came short of goes with the failure (its failures are
        // counted by that item too, whatever was being made)
        // (but its mine not being ready is nothing about the item)
        lastFailure = result.item || isMineTrouble(result) ? result : { ...result, item: m.name };
        const fails = (failsInARow.get(key) ?? 0) + 1;
        failsInARow.set(key, fails);
        if (fails >= FAILS_BEFORE_DEMOTION) {
          console.log(`Getting ${m.name} by ${source.name} failed ${fails} times; trying something else for a minute.`);
          demotedUntil.set(key, Date.now() + DEMOTED_FOR_MS);
          failsInARow.delete(key);
        } else {
          console.log(`Getting ${m.name} by ${source.name} failed; trying again.`);
        }
      }
    }
  }
  if (world.have(item) >= count) return ok();
  if (lastFailure && !lastFailure.ok && isMineTrouble(lastFailure)) return lastFailure;
  const short = lastFailure && !lastFailure.ok ? lastFailure.item : undefined;
  return orElse(fail("missing_items", `couldn't get ${count} ${item.replace(/_/g, " ")}`, short ?? item));
}

/** A failure that's only a wait (night, hurt, its mine not ready, its furnaces at work): no reason for a long trip. */
const isWaiting = (result: ActionResult): boolean => !result.ok && (isMineTrouble(result) || result.reason === "refused" || result.reason === "smelting");

/** Set aside for this material only: no coal ore around says nothing about iron. */
function demoted(source: Source, material: string): boolean {
  return (demotedUntil.get(`${source.name}:${material}`) ?? 0) > Date.now();
}

/** Forgets which sources failed lately (an order tries them all again); `all`: how many tries came to nothing too. */
export function clearDemotions(all = false): void {
  demotedUntil.clear();
  failsInARow.clear();
  if (all) triesFailed.clear();
}
