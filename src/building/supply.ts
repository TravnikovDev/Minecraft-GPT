// Path: src/building/supply.ts
// A house's materials: what there is to build with (its own needs aside) and
// what's about to be found, for the architect; and then, a load at a time,
// what the next pieces take: out of its chests, gathered (the wood the house
// is made of, sand, flowers), smelted and crafted in order.

import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { catalog } from "../core/catalog";
import { isCommandCancelled } from "../core/commandContext";
import { carried, syncInventory } from "../core/primitives";
import { describeFailure } from "../core/result";
import { loadChests } from "../core/session";
import { craftNow } from "../actions/craftPlanner";
import { knownAnimals } from "../actions/hunting";
import { ownChest, storedNear, takeItems } from "../actions/storage";
import { acquire } from "../skills/acquire";
import { shelter } from "../skills/capabilities";
import { liveWorld } from "../skills/world";
import { billFor, recipesOf, type RecipeOf, type Supplies } from "./materials";
import { kindOf } from "./pieces";

// What it keeps for itself, whatever it builds
const KEEP: Record<string, number> = { cobblestone: 256, cobbled_deepslate: 192, coal: 48, iron_ingot: 32 };
const KEEP_LOGS = 20;
// Other things it may build with that aren't blocks of a house themselves
const PARTS = /^(coal|iron_ingot|sand|clay_ball|[a-z_]+_wool|dandelion|poppy|blue_orchid|allium|azure_bluet|[a-z]+_tulip|oxeye_daisy|cornflower|lily_of_the_valley)$/;
// What's never offered: finished furniture it uses, and odd bits
const NOT_OFFERED = /^(torch|chest|furnace|crafting_table|ladder|[a-z_]+_(bed|door|fence|fence_gate|trapdoor))$/;

const tally = (into: Map<string, number>, name: string, n: number): void => void into.set(name, (into.get(name) ?? 0) + n);

/** Everything in all its chests and its bag (`far`: in those a long way under its home). */
export function everything(): { all: Map<string, number>; far: Map<string, number> } {
  const all = new Map<string, number>();
  const far = new Map<string, number>();
  const home = shelter();
  for (const c of loadChests().filter(ownChest))
    for (const [name, n] of Object.entries(c.contents ?? {})) {
      tally(all, name, n);
      if (home && c.y < home.y - 10) tally(far, name, n);
    }
  for (const i of bot.inventory.items()) tally(all, i.name, i.count);
  return { all, far };
}

/** What of all that a house may be built with. Pure. */
export function offered(all: Map<string, number>, isLog: (name: string) => boolean): Map<string, number> {
  const out = new Map<string, number>();
  let logs = [...all].filter(([name]) => isLog(name)).reduce((n, [, k]) => n + k, 0) - KEEP_LOGS;
  for (const [name, n] of all) {
    if (NOT_OFFERED.test(name) || !(kindOf(name) || PARTS.test(name))) continue;
    let k = n - (KEEP[name] ?? 0);
    if (isLog(name)) {
      k = Math.min(n, Math.max(0, logs));
      logs -= k;
    }
    if (k > 0) out.set(name, k);
  }
  const wool = [...out].filter(([name]) => name.endsWith("_wool")).reduce((n, [, k]) => n + k, 0);
  if (wool > 0) out.set("wool", wool);
  return out;
}

const SIGHT = 64;
// Sand and clay (a river's, a beach's) are worth a longer walk
const FAR_SIGHT = 160;
const MOST_LOGS = 128;
const FLOWERS = ["dandelion", "poppy", "blue_orchid", "allium", "azure_bluet", "red_tulip", "orange_tulip", "white_tulip", "pink_tulip", "oxeye_daisy", "cornflower", "lily_of_the_valley"];
/** Smelts for a house, at most (its one furnace does about 360 an hour). */
const MOST_SMELTS = 128;

/** What can be found round where it stands, and how much of it. */
function findsHere(): Map<string, number> {
  const out = new Map<string, number>();
  const count = (names: string[], most: number, range = SIGHT): Map<string, number> => {
    const ids = names.map((n) => bot.registry.blocksByName[n]?.id).filter((id): id is number => id !== undefined);
    const seen = new Map<string, number>();
    for (const p of bot.findBlocks({ matching: ids, maxDistance: range, count: most })) tally(seen, bot.blockAt(p)?.name ?? "", 1);
    return seen;
  };
  const home = shelter();
  const logs = new Map<string, number>();
  for (const p of bot.findBlocks({ matching: (b) => catalog().isTreeLog(b.name), maxDistance: SIGHT, count: 600 })) {
    if (home && p.y < home.y - 8) continue; // a mineshaft's
    tally(logs, bot.blockAt(p)?.name ?? "", 1);
  }
  // (not every tree can be got to, and there are more further on)
  for (const [name, n] of logs) if (n >= 12) out.set(name, Math.min(MOST_LOGS, n));
  for (const [name, n] of count(FLOWERS, 200)) if (n >= 2) out.set(name, Math.min(12, n));
  for (const [name, n] of count(["sand"], 120, FAR_SIGHT)) if (n >= 8) out.set(name, Math.min(48, Math.floor(n * 0.6)));
  for (const [, n] of count(["clay"], 40, FAR_SIGHT)) out.set("clay_ball", Math.min(24, n * 4));
  if (knownAnimals().some((a) => a.name === "sheep")) out.set("wool", 3);
  return out;
}

/** What there is to build with now, as the architect is told. */
export function suppliesNow(): { supplies: Supplies; far: Map<string, number>; wood: string } {
  const { all, far } = everything();
  const stock = offered(all, (n) => catalog().isLog(n));
  const finds = findsHere();
  // The wood there's most of makes its chests and tables
  const woods = [...new Set([...stock.keys(), ...finds.keys()])].filter((n) => /^[a-z_]+_log$/.test(n));
  const most = (n: string): number => (stock.get(n) ?? 0) + (finds.get(n) ?? 0);
  const wood = (woods.sort((a, b) => most(b) - most(a))[0] ?? "oak_log").replace(/_log$/, "");
  // A coal smelts 8
  const smelts = Math.min(MOST_SMELTS, 8 * (stock.get("coal") ?? 0));
  return { supplies: { stock, finds, smelts }, far, wood };
}

export const recipes = (wood: string): RecipeOf => recipesOf(bot.registry as unknown as Parameters<typeof recipesOf>[0], wood);

// --- A load of materials ---------------------------------------------------------------

const HOME_CHESTS = 96;
// This many go through the furnace while it waits; more are made in the background
const SMELT_HERE = 16;

/** Takes up to `n` more of an item out of its chests, from one after another; `within`: how far off they may be. */
async function fromChests(item: string, n: number, within: number): Promise<number> {
  const had = carried(item);
  for (let tries = 0; tries < 8 && carried(item) < had + n && !isCommandCancelled(); tries++) {
    if (storedNear(item, within) <= 0) break;
    const before = carried(item);
    const took = await takeItems([{ name: item, count: had + n - before }], true, undefined, within);
    if (!took || took.full || (carried(item) <= before && took.taken.size === 0)) break;
  }
  return carried(item) - had;
}

/** Finds up to `n` more of something raw. Why not, when it couldn't. */
async function gather(item: string, n: number): Promise<string | null> {
  const had = carried(item);
  const short = (): number => n - (carried(item) - had);
  // Deep in its mine there may be more of it
  if (storedNear(item) > 0) await fromChests(item, n, Infinity);
  if (short() <= 0 || isCommandCancelled()) return null;
  if (catalog().isLog(item)) {
    const { gatherWood } = await import("../actions/gatherWood");
    await gatherWood(short(), SIGHT, item);
  } else if (FLOWERS.includes(item) || item === "sand" || item === "clay_ball") {
    await (await import("../skills/mine")).upFromTheMine();
    const { collectBlock } = await import("../actions/collectBlock");
    const block = item === "clay_ball" ? "clay" : item;
    // None near: to the nearest it can see from here first
    const id = bot.registry.blocksByName[block]!.id;
    const [spot] = bot.findBlocks({ matching: id, maxDistance: FAR_SIGHT, count: 1 });
    if (spot && spot.distanceTo(bot.entity.position) > SIGHT) {
      const { goToKnown } = await import("../actions/goToKnown");
      console.log(`Building: going to the ${item.replace(/_/g, " ")} at ${spot}.`);
      const there = await goToKnown(spot);
      if (!there.ok) return describeFailure(there);
    }
    await collectBlock(block, block === "clay" ? Math.ceil(short() / 4) : short(), SIGHT);
  } else {
    const got = await acquire(item, carried(item) + short(), liveWorld);
    if (!got.ok) return short() <= 0 ? null : describeFailure(got);
  }
  return short() <= 0 ? null : `only ${carried(item) - had} of ${n} found`;
}

const CRAFT_TRIES = 3;

/** What it thinks it carries is what it does: right after a chest is closed it may lag behind (crafts then fail). */
async function settle(): Promise<void> {
  await syncInventory();
  await bot.waitForTicks(5);
}

/** Crafts `n` more of an item from what it carries, trying again with what's left when a craft breaks off. */
async function craftMore(item: string, n: number): Promise<boolean> {
  const target = carried(item) + n;
  // (a long run of crafts may break off a few times: as long as it gets on)
  for (let tries = 0; tries < CRAFT_TRIES && carried(item) < target && !isCommandCancelled(); ) {
    const before = carried(item);
    const made = await craftNow(item, target - before);
    if (carried(item) < target) await settle();
    tries = carried(item) > before ? 0 : tries + 1;
    if (!made.ok && tries > 0 && carried(item) < target)
      console.log(`Building: ${target - carried(item)} ${item} not crafted; missing ${made.missing.map((m) => `${m.count} ${m.name}`).join(", ") || "nothing"}; carrying ${bot.inventory.items().map((i) => `${i.count} ${i.name}`).join(", ")}.`);
  }
  return carried(item) >= target;
}

/** What a load came short of: `short`, with why (`uncrafted`: those it had everything for); `waiting`, for something still in the furnace. */
export type Load = { short: Map<string, string>; uncrafted: Set<string>; waiting: Set<string> };

/**
 * Gets what the next pieces take (`wanted`, with what it carries counted):
 * from its chests at home, gathered, smelted and crafted. One thing it can't
 * get never stops the others.
 */
export async function bring(wanted: Map<string, number>, wood: string): Promise<Load> {
  const load: Load = { short: new Map(), uncrafted: new Set(), waiting: new Set() };
  const recipeOf = recipes(wood);
  const todo = new Map(wanted);

  if ((todo.get("bed") ?? 0) > 0) {
    const beds = (): number => bot.inventory.items().filter((i) => i.name.endsWith("_bed")).length;
    if (beds() === 0) {
      const { bedInHand } = await import("../skills/milestones");
      const got = await bedInHand();
      if (!got.ok) load.short.set("bed", describeFailure(got));
    }
  }
  todo.delete("bed");

  // What it carries and what's in the chests at home is the stock (each trip
  // to one finds its own way there)
  const stock = new Map<string, number>();
  for (const i of bot.inventory.items()) tally(stock, i.name, i.count);
  for (const c of loadChests().filter((c) => ownChest(c) && bot.entity.position.distanceTo(new Vec3(c.x, c.y, c.z)) <= HOME_CHESTS && !isDeep(c)))
    for (const [name, n] of Object.entries(c.contents ?? {})) tally(stock, name, n);
  const bill = billFor(todo, recipeOf, stock);
  for (const [item, n] of bill.uses) {
    if (isCommandCancelled()) return load;
    if (carried(item) < n) await fromChests(item, n - carried(item), HOME_CHESTS);
  }

  await settle();

  const missed = new Map<string, string>(); // steps that didn't come off
  const uncrafted = new Set<string>();
  for (const step of bill.steps) {
    if (isCommandCancelled()) return load;
    const item = step.item === "planks" ? `${wood}_planks` : step.item;
    if (step.how === "get") {
      const why = await gather(item, step.count);
      await settle();
      if (why) missed.set(step.item, why);
    } else if (step.how === "smelt") {
      if (step.count > SMELT_HERE) {
        load.waiting.add(step.item);
        await (await import("../skills/workshop")).tendFurnace();
      } else {
        // Coal for it, or the house's own wood would burn
        const coal = Math.ceil(step.count / 8);
        if (carried("coal") < coal) await fromChests("coal", coal - carried("coal"), HOME_CHESTS);
        const got = await acquire(item, carried(item) + step.count, liveWorld);
        if (!got.ok) missed.set(step.item, describeFailure(got));
      }
    } else if (!(await craftMore(item, step.count))) {
      missed.set(step.item, "I couldn't craft it");
      uncrafted.add(step.item);
    }
  }
  // What's short, and for want of what
  for (const [item, n] of todo) {
    if (carried(item) >= n) continue;
    const parts = new Set(billFor(new Map([[item, n]]), recipeOf).steps.map((s) => s.item));
    const waits = [...parts].find((p) => load.waiting.has(p));
    const why = [...parts].find((p) => missed.has(p));
    if (waits !== undefined && why === undefined) load.waiting.add(item);
    else {
      if ([...parts].every((p) => !missed.has(p) || uncrafted.has(p))) load.uncrafted.add(item);
      load.short.set(item, why !== undefined ? `${why.replace(/_/g, " ")}: ${missed.get(why)}` : "there isn't enough of it");
    }
  }
  return load;
}

function isDeep(c: { y: number }): boolean {
  const home = shelter();
  return home !== null && c.y < home.y - 10;
}
