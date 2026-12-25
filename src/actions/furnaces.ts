// Path: src/actions/furnaces.ts
// Its furnaces: loaded, left to work, and come back to. What it smelts or
// cooks is shared between up to MOST_FURNACES near it, in whole lots of
// LOT (what one coal does), and it goes on with something else. Each one it
// left is kept in its world's memory, with what's in it and when that's done,
// so a restart forgets none. A job that needs what's in them waits for it
// ("smelting", with when it's done) while the rest of its life goes on, and
// takes it from there instead of getting it all again. It only stands and
// waits for what's done in WORTH_WAITING_MS, for the owner's order, or
// hungry.

import type { Block } from "prismarine-block";
import type { Furnace } from "mineflayer";
import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { Bucket, currentTask } from "../core/arbiter";
import { bot } from "../core/body";
import { closeWindow, openFurnaceAt, takeFromFurnace, windowStep } from "../core/containers";
import { isCommandCancelled } from "../core/commandContext";
import { diggingOnly, placingOnly } from "../core/movements";
import { pathing } from "../core/plugins";
import { fail, ok, type ActionResult, type Failed } from "../core/result";
import { getMemory, getPlaces, updateMemory } from "../managers/persistenceManager";
import type { MemoryType } from "../schemas/types";
import { isBlastInput, oreProducts } from "../core/ore";
import { SMELTING } from "../skills/techTree";
import { catalog } from "../core/catalog";
import { isFuelKind, pickFuel, SMELTS_PER } from "./fuel";
import { goToKnown, reachNow } from "./goToKnown";
import { goToPosition } from "./movement";
import { currentDimension } from "./perception";
import { placeOutOfTheWay } from "./placement";

/** Raw food -> what it cooks into. */
export const RAW_FOODS: Record<string, string> = {
  beef: "cooked_beef",
  porkchop: "cooked_porkchop",
  chicken: "cooked_chicken",
  mutton: "cooked_mutton",
  rabbit: "cooked_rabbit",
  cod: "cooked_cod",
  salmon: "cooked_salmon",
  potato: "baked_potato",
  kelp: "dried_kelp",
};

/** Wood a furnace never smelts (bamboo blocks, the Nether's stems): it only sits there. */
const neverSmelts = (input: string): boolean => catalog().isLog(input) && !catalog().makesCharcoal(input);

/** What a furnace makes of `input`, or null. */
export function madeOf(input: string): string | null {
  const product = oreProducts.get(input);
  if (product) return product;
  if (RAW_FOODS[input]) return RAW_FOODS[input]!;
  if (catalog().makesCharcoal(input)) return "charcoal";
  return Object.entries(SMELTING).find(([, from]) => from === input)?.[0] ?? null;
}

// --- How it's shared out (pure) -------------------------------------------------

/** This many furnaces work at once for it. */
export const MOST_FURNACES = 3;
// What one coal smelts: lots of that many, so none of it is wasted
const LOT = 8;
const SLOT = 64;
/** What's done this soon is worth standing there for (three items in one furnace). */
export const WORTH_WAITING_MS = 30_000;
// How long a furnace and a smoker take for an item
const ITEM_MS: Record<string, number> = { furnace: 10_000, blast_furnace: 5_000, smoker: 5_000 };
const itemMs = (oven: string): number => ITEM_MS[oven] ?? 10_000;

/** How much of `n` goes in the next of `open` furnaces: an even share, in whole lots. Pure. */
export function shareOf(n: number, open: number): number {
  return Math.min(n, SLOT, LOT * Math.ceil(Math.ceil(n / LOT) / Math.max(1, open)));
}

/** A batch in a furnace: how many are left to do, how long each takes, and when the last of them is done. */
export type Batch = { count: number; itemMs: number; readyAt: number };

/** How many of a batch are done. Pure. */
export const doneOf = (b: Batch, now: number): number => Math.min(b.count, Math.max(0, b.count - Math.ceil((b.readyAt - now) / b.itemMs)));

/** When `need` of what's in these furnaces are done together (all of it, if that's less). Pure. */
export function readyFor(batches: Batch[], need: number, now: number): number {
  const ends = batches.flatMap((b) => Array.from({ length: b.count }, (_, i) => b.readyAt - i * b.itemMs)).sort((a, b) => a - b);
  return ends.length === 0 ? now : Math.max(now, ends[Math.min(Math.max(1, need), ends.length) - 1]!);
}

// --- The furnaces it left ---------------------------------------------------------

/** A furnace or smoker it loaded and left: where, what's in it, when it's done. */
export type LeftOven = NonNullable<MemoryType["ovens"]>[number];

// A furnace it couldn't get to or open is tried again this much later; after
// a few tries, only now and then (it's never forgotten while it stands)
const RETRY_MS = 2 * 60_000;
const SELDOM_MS = 20 * 60_000;
const TRIES = 3;
// Food left cooking stops counting as food it has this long after it was done (it's far off)
const FOOD_FORGET_MS = 10 * 60_000;
// How far it walks between tasks to a furnace it left (and not up or down its mine for it)
export const OVEN_VISIT_RANGE = 48;
const OVEN_VISIT_DY = 6;

const all = (): LeftOven[] => getMemory().ovens ?? [];
const save = (list: LeftOven[]): void => void updateMemory({ ovens: list });
const sameSpot = (o: LeftOven, p: { x: number; y: number; z: number }): boolean => o.x === p.x && o.y === p.y && o.z === p.z && o.dimension === currentDimension();
const noted = (p: Vec3): LeftOven | undefined => all().find((o) => sameSpot(o, p));
const batch = (o: LeftOven): Batch => ({ count: o.count, itemMs: itemMs(o.oven), readyAt: o.readyAt });

/** Remembers a furnace it left with `count` of `input` in it (0: nothing, forgotten). */
export function noteOvenLeft(oven: Block, input: string, count: number): void {
  const { x, y, z } = oven.position;
  const rest = all().filter((o) => !sameSpot(o, oven.position));
  save(count <= 0 ? rest : [...rest, { x, y, z, dimension: currentDimension(), oven: oven.name, input, count, readyAt: Date.now() + count * itemMs(oven.name), tries: 0 }]);
}

const forget = (o: LeftOven): void => save(all().filter((k) => !sameSpot(k, o)));

/** It couldn't see to this one now: again later. `wait`: only not just now (night), not counted. */
function later(o: LeftOven, wait = false): void {
  const tries = o.tries + (wait ? 0 : 1);
  save(all().map((k) => (sameSpot(k, o) ? { ...k, tries, readyAt: Date.now() + (tries >= TRIES ? SELDOM_MS : RETRY_MS) } : k)));
}

/** The furnaces it left working (a copy). */
export const ovensLeft = (): LeftOven[] => all().map((o) => ({ ...o }));

/** True for one it left that's still at it. */
export const busyNow = (oven: Block): boolean => (noted(oven.position)?.readyAt ?? 0) > Date.now();

/** Leave other inputs in storage until a furnace is free for them. */
export function roomForInput(oven: Block, input: string): number {
  const batch = noted(oven.position);
  if (!batch || batch.readyAt <= Date.now()) return SLOT;
  return batch.input === input ? Math.max(0, SLOT - batch.count) : 0;
}

/** How many of `output` its furnaces are still making. */
export const beingMade = (output: string): number => all().filter((o) => madeOf(o.input) === output).reduce((n, o) => n + o.count, 0);

/** True when a furnace it left is done and near enough for a visit between tasks. Pure over its inputs. */
export function ovenDue(o: LeftOven, at: { x: number; y: number; z: number }, now: number): boolean {
  return now >= o.readyAt && Math.hypot(o.x - at.x, o.z - at.z) <= OVEN_VISIT_RANGE && Math.abs(o.y - at.y) <= OVEN_VISIT_DY;
}

/** Those near it (done, or all of them). */
const near = (everything = false): LeftOven[] =>
  bot.entity ? all().filter((o) => o.dimension === currentDimension() && ovenDue(o, bot.entity.position, everything ? Infinity : Date.now())) : [];

/** A furnace it left that's done and near: worth a visit now. */
export const ovenToCheck = (): boolean => near().length > 0;

/** Food points of the raw food it left cooking (what it will have once it's collected). */
export function cookingFoodPoints(): number {
  const foods = (bot.registry?.foodsByName ?? {}) as Record<string, { foodPoints?: number }>;
  // One it hasn't been back to long after it was done no longer counts (it went off elsewhere)
  const now = Date.now();
  return all()
    .filter((o) => now < o.readyAt + FOOD_FORGET_MS)
    .reduce((n, o) => n + o.count * (foods[RAW_FOODS[o.input] ?? ""]?.foodPoints ?? 0), 0);
}

// --- Using one -----------------------------------------------------------------------

const count = (name: string): number => bot.inventory.items().filter((i) => i.name === name).reduce((n, i) => n + i.count, 0);

const OVEN_RANGE = 2;
const closeToOven = (p: Vec3): boolean => bot.entity.position.distanceTo(p) <= 3.5;

export async function walkToOven(block: Block): Promise<boolean> {
  if (closeToOven(block.position)) return true;
  return goToPosition(block.position.x, block.position.y, block.position.z, OVEN_RANGE);
}

/** Runs `use` with a furnace it walked to open; null when it couldn't. */
async function withOven<T>(block: Block, use: (window: Furnace) => Promise<T>): Promise<T | null> {
  if (!(await walkToOven(block))) return null;
  const opened = await openFurnaceAt(block);
  if (!opened.ok) return null;
  try {
    return await use(opened.value);
  } finally {
    closeWindow(opened.value);
  }
}

/** The last piece of fuel leaves its slot as soon as it catches.
 * A reopened window can miss the initial burn time, so check the live block too. */
export async function burning(window: Furnace, block: Block): Promise<boolean> {
  const lit = () => bot.blockAt(block.position)?.getProperties()["lit"] === true;
  if (window.fuelItem() || lit()) return true;
  await bot.waitForTicks(5);
  return (window.fuel ?? 0) > 0 || lit();
}

/** How many items one of this fuel smelts. */
export function smeltsEach(fuel: string): number {
  const kind = (Object.keys(SMELTS_PER) as Array<keyof typeof SMELTS_PER>).find((k) => isFuelKind(fuel, k));
  return kind ? SMELTS_PER[kind] : 1;
}

/** Fuel for `total` of `input`, with what it carries on top of what's in there. How many that does. */
async function fuelFor(window: Furnace, total: number, input: string, keep: string[] = []): Promise<number> {
  const inIt = window.fuelItem();
  let does = inIt ? inIt.count * smeltsEach(inIt.name) : 0;
  const fuel = does < total ? pickFuel(total - does, input, inIt?.name, keep) : null;
  if (fuel) {
    const n = Math.min(fuel.amount, SLOT - (inIt?.count ?? 0));
    const id = bot.registry.itemsByName[fuel.name]!.id;
    if (n > 0 && (await windowStep("fuelling", () => window.putFuel(id, null, n))).ok) does += n * smeltsEach(fuel.name);
  }
  return Math.floor(does);
}

/**
 * Takes out what's done in a furnace it left, adds fuel if it ran out, and
 * notes what's still in it. With nothing to burn, what's left in it comes
 * out too: it would never be done. How many it took out; null when it
 * couldn't, or had no room for all of it (tried again later).
 */
async function emptyOven(o: LeftOven): Promise<number | null> {
  const block = bot.blockAt(new Vec3(o.x, o.y, o.z));
  if (block && !(block.name in ITEM_MS)) {
    forget(o); // it's gone
    return 0;
  }
  const took = block
    ? await withOven(block, async (window) => {
        const n = (await takeFromFurnace(window, "output", "taking out what's done"))?.count ?? 0;
        const input = window.inputItem();
        // What smelts into nothing comes out at once; with nothing to burn, the rest too
        if (input && neverSmelts(input.name)) await takeFromFurnace(window, "input", `taking out the ${input.name.replace(/_/g, " ")} that never smelts`);
        else if (input && (await fuelFor(window, input.count, input.name)) === 0 && !(await burning(window, block))) {
          await takeFromFurnace(window, "input", "taking out what its fuel didn't do");
        }
        const left = window.inputItem();
        noteOvenLeft(block, left?.name ?? o.input, left?.count ?? 0);
        if (!window.outputItem()) return n;
        // No room for all that's done: it stays noted, even with nothing more to make
        if (!left) save([...all().filter((k) => !sameSpot(k, o)), { ...o, count: window.outputItem()!.count }]);
        return n > 0 ? n : null;
      })
    : null;
  const now = all().find((k) => sameSpot(k, o));
  if (now && (took === null || (block && now.tries === o.tries && now.readyAt <= Date.now()))) later(now);
  return took;
}

/**
 * Visits the furnaces it left near it (only the done ones, unless
 * `everything`: a starving bot takes whatever is ready already). How many
 * items it took out.
 */
export async function collectFromOvens(everything = false): Promise<number> {
  let took = 0;
  for (const o of near(everything)) {
    if (isCommandCancelled()) break;
    took += (await emptyOven(o)) ?? 0;
  }
  if (took > 0) console.log(`Furnaces: took ${took} done items out of the ones I left working.`);
  return took;
}

// --- Loading them ----------------------------------------------------------------------

const RANGE = 24;
const LEVELS = 6; // up or down from it: the floors of a house, never another floor of its mine

/** A furnace of its own: in its shelter, its houses or its mine, or one it put down. */
function ownOven(p: Vec3): boolean {
  if (noted(p)) return true;
  const at = (q: { x: number; y: number; z: number } | undefined): boolean => q !== undefined && q.x === p.x && q.y === p.y && q.z === p.z;
  if (getPlaces("furnace").some((f) => f.dimension === currentDimension() && at(f))) return true;
  if (getPlaces("basement").some((b) => at(b.details?.["furnace"] as { x: number; y: number; z: number } | undefined))) return true;
  return houseOven(p);
}

function houseOven(p: Vec3): boolean {
  return getPlaces("house").some((h) => {
    const size = (k: string): number => Number(h.details?.[k] ?? 0);
    return h.dimension === currentDimension() && p.x >= h.x && p.x < h.x + size("width") && p.z >= h.z && p.z < h.z + size("depth") && p.y >= h.y && p.y < h.y + size("height");
  });
}

/** The furnaces (or smokers: `kinds`) near it, nearest first. */
export function ovensNear(kinds: string[], range = RANGE): Block[] {
  const ids = kinds.map((n) => bot.registry.blocksByName[n]?.id).filter((id): id is number => id !== undefined);
  const me = bot.entity.position;
  return bot
    .findBlocks({ matching: ids, maxDistance: range, count: 16 })
    .filter((p) => Math.abs(p.y - me.y) <= LEVELS)
    .map((p) => bot.blockAt(p))
    .filter((b): b is Block => b !== null)
    .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me));
}

/** A nearby blast furnace first for ore. A workshop can be across the village from the shelter. */
export function ovensFor(input: string): Block[] {
  const ordinary = ovensNear(["furnace"]);
  if (!isBlastInput(input)) return ordinary;
  const blast = ovensNear(["blast_furnace"], OVEN_VISIT_RANGE)
    .filter(b => b.position.distanceTo(bot.entity.position) <= RANGE || ownOven(b.position));
  return [...blast, ...ordinary];
}

/** Its own ones near it. */
export const ownOvensNear = (range = RANGE, kind = "furnace"): Block[] => ovensNear([kind], range).filter((b) => ownOven(b.position));

/** Puts a furnace (or smoker) it carries down out of the way, with none near. */
async function placeOven(kinds: string[]): Promise<Block | null> {
  const item = kinds.find(kind => count(kind) > 0);
  return item ? placeOutOfTheWay(item) : null;
}

/**
 * Puts up to `want` of `input` in one, with fuel for all that's in it. What's
 * done in it comes out first (`took`: of what `input` makes). Not in one
 * that's busy with something else, nor in one that isn't its own with
 * anything in it. `put`: null when it can't be used.
 */
async function loadOne(block: Block, input: string, want: number, keep: string[]): Promise<{ put: number | null; took: number }> {
  const own = ownOven(block.position);
  const result = await withOven(block, async (window): Promise<{ put: number | null; took: number }> => {
    let took = 0;
    const out = window.outputItem();
    const inIt = window.inputItem();
    if (!own && (out || inIt)) return { put: null, took };
    if (out) {
      const moved = await takeFromFurnace(window, "output", "taking out what's done");
      if (moved && moved.name === madeOf(input)) took = moved.count;
      if (!moved || window.outputItem()) return { put: null, took };
    }
    if (inIt && inIt.name !== input) {
      // Out of fuel, it never gets done: that comes out (and what smelts into nothing, at once)
      if (!neverSmelts(inIt.name) && (await burning(window, block))) return { put: null, took };
      const moved = await takeFromFurnace(window, "input", `taking out the ${inIt.name.replace(/_/g, " ")} left in it`);
      if (!moved || window.inputItem()) return { put: null, took };
    }
    const already = inIt?.name === input ? inIt.count : 0;
    const asked = Math.min(want, SLOT - already, count(input));
    const does = await fuelFor(window, already + asked, input, keep);
    // (no more than there's fuel for)
    const put = Math.max(0, Math.min(asked, does - already));
    if (put > 0) await windowStep(`putting ${input} in`, () => window.putInput(bot.registry.itemsByName[input]!.id, null, put));
    const now = window.inputItem();
    noteOvenLeft(block, input, now?.name === input ? now.count : 0);
    const really = Math.max(0, (now?.name === input ? now.count : 0) - already);
    return { put: really > 0 || already > 0 ? really : null, took };
  });
  return result ?? { put: null, took: 0 };
}

/**
 * Shares up to `n` of `input` out between the furnaces near it. `took`: what
 * was done in them already, of what `input` makes; `used`: the ones working
 * on it now.
 */
export async function loadFurnaces(input: string, n: number, kinds?: string[], keep: string[] = []): Promise<{ took: number; used: Block[]; loaded: number }> {
  const now = Date.now();
  // A cold furnace may have run out of fuel before its batch was due.
  const open = (kinds ? ovensNear(kinds) : ovensFor(input)).filter((b) => {
    const o = noted(b.position);
    return !o || o.input === input || o.readyAt <= now || (o.tries === 0 && b.getProperties()["lit"] === false);
  });
  const used: Block[] = [];
  let [took, loaded] = [0, 0];
  for (const [i, block] of open.entries()) {
    if (used.length >= MOST_FURNACES || loaded >= n || count(input) === 0 || isCommandCancelled()) break;
    // Share ore between the blast furnaces first. The ordinary ones take any left over.
    const left = open.slice(i).filter(b => block.name !== "blast_furnace" || b.name === block.name).length;
    const load = () => loadOne(block, input, shareOf(n - loaded, Math.min(MOST_FURNACES - used.length, left)), keep);
    // A partial path can end under the workshop floor. While another
    // furnace is available, try the existing ways in before building a way up.
    const p = block.position;
    const one = i + 1 < open.length && !closeToOven(p) && houseOven(p)
      ? await diggingOnly(() => false, () => placingOnly(() => false, async () => {
          if (!(await pathing.foundWayTo(new pf.goals.GoalNear(p.x, p.y, p.z, OVEN_RANGE))) || isCommandCancelled()) return null;
          return load();
        }))
      : await load();
    if (!one) continue;
    took += one.took;
    if (one.put === null) continue;
    used.push(block);
    loaded += one.put;
  }
  // What was meant for one that couldn't be used goes in the others
  for (const block of used) {
    if (loaded >= n || count(input) === 0 || isCommandCancelled()) break;
    const one = await loadOne(block, input, n - loaded, keep);
    loaded += one.put ?? 0;
    took += one.took;
  }
  const words = input.replace(/_/g, " ");
  if (loaded > 0) console.log(`Furnaces: ${loaded} ${words} in ${used.length} furnace${used.length === 1 ? "" : "s"} (${used.map((b) => `${noted(b.position)?.count ?? 0} at ${b.position}`).join(", ")}).`);
  return { took, used, loaded };
}

// --- Getting something made in them -------------------------------------------------------

/** True for work of its own: it leaves its furnaces and goes on with something else (an order or a role's work waits for them). */
export const leavesThem = (): boolean => (currentTask()?.bucket ?? Bucket.Owner) >= Bucket.Upkeep;

/** It's in its furnaces, done at `until`. */
const stillSmelting = (what: string, until: number): Failed => ({
  ...fail("smelting", `${what.replace(/_/g, " ")}, done in about ${Math.max(1, Math.ceil((until - Date.now()) / 60_000))} min`),
  until,
});

/** Before fetching supplies, check whether every furnace is busy with another batch. */
export function waitingForOven(output: string): Failed | null {
  if (!leavesThem()) return null;
  const now = Date.now();
  let until = Infinity;
  for (const oven of ovensNear(["furnace"])) {
    const batch = noted(oven.position);
    if (!batch || batch.readyAt <= now || madeOf(batch.input) === output) return null;
    until = Math.min(until, batch.readyAt);
  }
  // With no furnace nearby it can still put one down.
  return until === Infinity ? null : stillSmelting("the first furnace I can use", until);
}

/** Stands by these furnaces until `need` are done (or all of it), and takes them out. How many. */
async function waitAt(blocks: Block[], need: number): Promise<number> {
  const { holdPosition } = await import("../managers/stuckWatch");
  const mine = (): LeftOven[] => blocks.flatMap((b) => noted(b.position) ?? []);
  let took = 0;
  for (let rounds = 0; rounds < 4 && took < need && mine().length > 0 && !isCommandCancelled(); rounds++) {
    for (const until = readyFor(mine().map(batch), need - took, Date.now()) + 1_000; Date.now() < until && !isCommandCancelled(); ) {
      holdPosition(20_000); // on purpose: not stuck
      await new Promise((r) => setTimeout(r, Math.min(2_000, until - Date.now())));
    }
    for (const o of mine()) if (!isCommandCancelled()) took += (await emptyOven(o)) ?? 0;
  }
  return took;
}

/**
 * What its furnaces have made of `output`, or are making: `need` taken out
 * once they're done, wherever they are. Ok with how many it took; "smelting"
 * while it's still being made (with when it's done); null when there's
 * nothing to wait for.
 */
export async function fromFurnaces(output: string, need: number): Promise<ActionResult<number> | null> {
  // (one it can't get to, or too far off for what it's doing, doesn't hold anything up)
  const inReach = (o: LeftOven): boolean => bot.entity.position.distanceTo(new Vec3(o.x, o.y, o.z)) <= reachNow();
  const making = (): LeftOven[] => all().filter((o) => o.dimension === currentDimension() && madeOf(o.input) === output && o.tries < TRIES && inReach(o));
  const now = Date.now();
  const done = making().reduce((n, o) => n + doneOf(batch(o), now), 0);
  if (making().length === 0) return null;
  const until = readyFor(making().map(batch), need, now);
  if (done < need && until > now) {
    if (leavesThem() && until - now > WORTH_WAITING_MS) return stillSmelting(output, until);
    const { holdPosition } = await import("../managers/stuckWatch");
    while (Date.now() < until && !isCommandCancelled()) {
      holdPosition(20_000);
      await new Promise((r) => setTimeout(r, Math.min(2_000, until - Date.now())));
    }
  }
  let took = 0;
  for (const o of making()) {
    if (took >= need || isCommandCancelled()) break;
    if (doneOf(batch(o), Date.now()) === 0 && o.readyAt > Date.now()) continue;
    const there = await goToKnown(new Vec3(o.x, o.y, o.z));
    if (there.ok) took += (await emptyOven(o)) ?? 0;
    else later(o, there.reason === "refused" || there.reason === "aborted");
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (took > 0) return ok(took);
  return making().length > 0 && leavesThem() ? stillSmelting(output, readyFor(making().map(batch), need, Date.now())) : null;
}

// Coal is taken out of a chest this near for a batch
const AT_HAND = 16;

/** Coal for `n` smelts out of its chests right here, when it carries too little: a batch that runs out of fuel waits for it. */
async function coalFor(n: number): Promise<void> {
  const short = Math.ceil(n / LOT) - count("coal") - count("charcoal");
  const { storedNear, takeItems } = await import("./storage");
  if (short > 0 && storedNear("coal", AT_HAND) > 0) await takeItems([{ name: "coal", count: short }], true, undefined, AT_HAND);
}

/**
 * What it carries of `inputs` (raw ore, in that order) put in the furnaces
 * right here, with fuel (coal from a chest this near when it carries too
 * little), and what's done in them taken out first; it leaves them to it
 * and takes what's done another time. How many it put in.
 */
export async function smeltHere(inputs: string[], keep: string[] = []): Promise<number> {
  let put = 0;
  for (const input of inputs) {
    const n = count(input);
    if (n === 0 || isCommandCancelled()) continue;
    await coalFor(n);
    if (!pickFuel(1, input, undefined, keep)) {
      console.log(`Furnaces: no fuel for my ${input.replace(/_/g, " ")}.`);
      break;
    }
    put += (await loadFurnaces(input, n, undefined, keep)).loaded;
  }
  return put;
}

/**
 * Smelts up to `n` of `input` in the furnaces near it (or one it carries,
 * put down), where `need` of what it makes will do. Ok with how many came
 * out; "smelting" when it left them to it (its own work), with when they're
 * done; "missing_items" with no furnace or no fuel. `fallback`: for when it
 * waits and every furnace is busy with something else.
 */
export async function smeltIn(input: string, n: number, need: number, fallback: (oven: Block) => Promise<number>): Promise<ActionResult<number>> {
  if (neverSmelts(input)) return fail("missing_items", `${input.replace(/_/g, " ")} never smelts`);
  const oven = ovensFor(input)[0] ?? (await placeOven(isBlastInput(input) ? ["blast_furnace", "furnace"] : ["furnace"]));
  if (!oven || !pickFuel(1, input)) return fail("missing_items", "no furnace or no fuel");
  await coalFor(n);
  const { took, used } = await loadFurnaces(input, n);
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (took >= need) return ok(took);
  const output = madeOf(input) ?? input;
  if (used.length === 0) {
    if (!leavesThem()) return ok(took + (await fallback(oven)));
    if (took > 0) return ok(took);
    // All of them are busy: again once the first is done
    const free = ovensFor(input).flatMap((b) => noted(b.position)?.readyAt ?? []);
    return stillSmelting(`my furnaces are busy; ${output}`, Math.max(Date.now() + 60_000, Math.min(...free, Date.now() + 5 * 60_000)));
  }
  const batches = used.flatMap((b) => noted(b.position) ?? []).map(batch);
  const until = readyFor(batches, need - took, Date.now());
  if (leavesThem() && until - Date.now() > WORTH_WAITING_MS) return stillSmelting(output, until);
  return ok(took + (await waitAt(used, need - took)));
}

/**
 * Cooks raw food in the furnaces and smokers near it (or one it carries, put
 * down): each kind in its own, as far as they go. `leave`: left to cook.
 * How many it cooked; null with nowhere to cook or nothing to burn.
 */
export async function cookIn(foods: string[], limit: number, leave: boolean, fallback: (oven: Block) => Promise<number>): Promise<number | null> {
  const kinds = ["smoker", "furnace"];
  const oven = ovensNear(kinds)[0] ?? (await placeOven(kinds));
  if (!oven || !pickFuel(1)) return null;
  let cooked = 0;
  const used = new Map<string, Block>();
  let loaded = 0;
  for (const food of foods) {
    if (loaded >= limit || isCommandCancelled()) break;
    const one = await loadFurnaces(food, Math.min(count(food), limit - loaded), kinds);
    cooked += one.took;
    loaded += one.loaded;
    for (const b of one.used) used.set(String(b.position), b);
  }
  if (isCommandCancelled()) return cooked;
  if (used.size === 0) {
    if (!leave) return cooked + (await fallback(oven));
    console.log("Furnaces: all of them are busy; my food is cooked later.");
    return cooked;
  }
  // (hungry, in work of its own: till there's something to eat, the rest is left)
  return leave ? cooked : cooked + (await waitAt([...used.values()], leavesThem() ? Math.min(loaded, LOT) : loaded));
}
