// Path: src/skills/chestCare.ts
// Keeping its chests in order, like a player: once they're filling up,
// what's over its limits (core/stockLimits) and odds and ends are taken out
// and thrown away, and half-used stacks of one thing spread over several
// chests are put together. It looks into them first: what it remembers may
// be old (someone took things out), and going by that it would throw away
// what it should keep. Planned from what it saw (planCare, pure); only its
// own chests, and nothing without a limit is ever thrown away.

import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import { bot } from "../core/body";
import { depositInto, STORAGE_BLOCKS, withdrawFrom, type OpenContainer } from "../core/containers";
import { goTo, knownBlock } from "../core/primitives";
import { explain } from "../core/result";
import { forbiddenAt } from "../core/forbidden";
import { isCommandCancelled } from "../core/commandContext";
import { chatter, report } from "../core/narrator";
import { workingTime } from "../core/daylight";
import { oddAndEnd, stockLimit, trimmed } from "../core/stockLimits";
import type { KnownChest } from "../core/session";
import { depositAt, homeChests, lookInChest, ownMineChestNear, slotsOf, slotsUsed, stackSize, storeItems, storedOwn, toStoreNow, withChest } from "../actions/storage";
import { surplusCarried, throwAway } from "../actions/surplus";

// --- What to do (pure) ---------------------------------------------------------

/** A chest as it's remembered. */
export type Stored = { id: string; slots: number; items: Record<string, number> };
/** Some of one thing, to take out of a chest (and put in another). */
export type Pile = { from: string; name: string; count: number };
export type Move = Pile & { to: string };

// Things that don't stack with others of the same name (what's written on
// them, or in them, differs)
const OWN_KIND = /^(tipped_arrow|filled_map|written_book|firework_(rocket|star)|[a-z_]*(banner|_head|_skull))$/;
// Up to this many stacks of a thing in all are kept together in one chest
const FEW_STACKS = 2;

/**
 * What to take out and throw away (`mayThrow`), then what to put together,
 * `budget` stacks at most. Of each thing over its limit, the thing with the
 * most to throw first, from the chests that hold the least of it. A part
 * stack goes to the chest with the most of that thing when it frees a slot,
 * or when there's little of it and it belongs together.
 */
export function planCare(chests: Stored[], stack: (name: string) => number, budget: number, { mayThrow = true, paving = false } = {}): { toss: Pile[]; moves: Move[] } {
  const now = chests.map((c) => ({ ...c, items: { ...c.items } }));
  const slots = (n: number, name: string): number => Math.ceil(n / stack(name));
  const free = (c: Stored): number => c.slots - Object.entries(c.items).reduce((n, [name, k]) => n + slots(k, name), 0);
  const names = [...new Set(now.flatMap((c) => Object.keys(c.items)))];
  const total = (name: string): number => now.reduce((n, c) => n + (c.items[name] ?? 0), 0);
  const holding = (name: string): Stored[] => now.filter((c) => (c.items[name] ?? 0) > 0);
  let left = budget;

  const toss: Pile[] = [];
  const tooMany = (name: string): number => {
    const all = total(name);
    if (oddAndEnd(name, all, paving)) return all;
    const limit = stockLimit(name);
    const over = limit === null ? 0 : Math.max(0, all - limit);
    return over + trimmed(name, all - over, stack(name));
  };
  if (mayThrow) {
    const over = names.map((name) => ({ name, n: tooMany(name) })).filter((o) => o.n > 0).sort((a, b) => b.n - a.n);
    for (const { name, n } of over) {
      let more = n;
      for (const c of holding(name).sort((a, b) => a.items[name]! - b.items[name]!)) {
        const count = Math.min(more, c.items[name]!, left * stack(name));
        if (count <= 0) break;
        toss.push({ from: c.id, name, count });
        c.items[name]! -= count;
        more -= count;
        left -= slots(count, name);
      }
    }
  }

  const moves: Move[] = [];
  for (const name of names) {
    if (stack(name) === 1 || OWN_KIND.test(name)) continue;
    const [to, ...others] = holding(name).sort((a, b) => b.items[name]! - a.items[name]!);
    if (!to) continue;
    const little = total(name) <= FEW_STACKS * stack(name);
    for (const c of others.reverse()) {
      if (left <= 0) break;
      const has = c.items[name]!;
      const part = has < stack(name) ? has : has % stack(name);
      if (part === 0) continue;
      const takes = slots(to.items[name]! + part, name) - slots(to.items[name]!, name);
      if (takes > free(to) || (takes > 0 && !(little && part === has))) continue;
      moves.push({ from: c.id, to: to.id, name, count: part });
      to.items[name]! += part;
      c.items[name]! -= part;
      left--;
    }
  }
  return { toss, moves };
}

// Filled this much, its chests are seen to
const FILLING_UP = 0.8;

/** True when these chests are filling up (none: false). Pure. */
export function fillingUp(chests: Stored[], stack: (name: string) => number): boolean {
  const all = chests.reduce((n, c) => n + c.slots, 0);
  const used = chests.reduce((n, c) => n + Object.entries(c.items).reduce((m, [name, k]) => m + Math.ceil(k / stack(name)), 0), 0);
  return all > 0 && used >= all * FILLING_UP;
}

/**
 * How many of `name` to throw away out of one of its mine's chests: its
 * chests at home have the first claim on what's kept. Pure.
 */
export function mineTooMany(name: string, inChest: number, inAll: number, atHome: number): number {
  const limit = stockLimit(name);
  if (limit === null) return 0;
  return Math.min(inChest, Math.max(0, inAll - Math.max(limit, atHome)));
}

// --- Doing it -------------------------------------------------------------------

const idOf = (c: { x: number; y: number; z: number }): string => `${c.x},${c.y},${c.z}`;
const spotOf = (id: string): Vec3 => new Vec3(...(id.split(",").map(Number) as [number, number, number]));
const carried = (name: string): number => bot.inventory.items().filter((i) => i.name === name).reduce((n, i) => n + i.count, 0);
const listed = (what: Array<{ name: string; count: number }>): string => what.map((w) => `${w.count} ${w.name.replace(/_/g, " ")}`).join(", ");
const seen = (chests: KnownChest[]): Stored[] => chests.filter((c) => c.contents !== null).map((c) => ({ id: idOf(c), slots: slotsOf(c), items: { ...(c.contents as Record<string, number>) } }));

/**
 * Takes `count` of `name` out: whole stacks, and what's too many put back,
 * where it fills up the part stacks (taking just some of a stack would
 * leave another part stack). How many it has now from there.
 */
async function takeOut(open: OpenContainer, name: string, count: number): Promise<number> {
  let took = 0;
  while (took < count && !isCommandCancelled()) {
    const item = open.containerItems().find((i) => i.name === name);
    const moved = item ? await withdrawFrom(open, item, item.count) : null;
    if (!moved?.ok) break;
    took += moved.value;
  }
  while (took > count && !isCommandCancelled()) {
    // (while it's open, only the window knows what it carries)
    const item = (open.items?.() ?? bot.inventory.items()).find((i) => i.name === name);
    const moved = item ? await depositInto(open, item, Math.min(took - count, item.count)) : null;
    if (!moved?.ok) break;
    took -= moved.value;
  }
  return took;
}

/** Takes these out of the chest they're in. What it got of each. */
async function takePiles<T extends Pile>(id: string, piles: T[]): Promise<T[]> {
  const block = knownBlock(spotOf(id));
  if (!block || !STORAGE_BLOCKS.has(block.name)) return [];
  const got: T[] = [];
  await withChest(block, async (open) => {
    for (const pile of piles) {
      const count = await takeOut(open, pile.name, pile.count);
      if (count > 0) got.push({ ...pile, count });
    }
  });
  return got;
}

/** Puts `count` of `name` in the chest at `id`. How many went in. */
async function putIn(id: string, name: string, count: number): Promise<number> {
  return (await depositAt(spotOf(id), (n) => n === name, { [name]: Math.max(0, carried(name) - count) })).stored;
}

// How far from its shelter's entrance it throws things away, and how far from its fields
const AWAY = [10, 14];
const FROM_FIELDS = 6;

/** A spot out in the open, off to the side of its shelter and away from its fields, to throw things away at. */
async function tossSpot(): Promise<Vec3 | null> {
  const { shelterEntrance } = await import("../actions/building");
  const { myFarms } = await import("./farm");
  const top = shelterEntrance();
  if (!top) return null;
  const fields = myFarms();
  const nearField = (p: Vec3): boolean => fields.some((f) => Math.max(Math.abs(p.x - f.x), Math.abs(p.z - f.z)) <= f.reserve + FROM_FIELDS);
  const ground = (x: number, z: number): Vec3 | null => {
    for (let y = top.y + 6; y >= top.y - 6; y--) {
      const b = knownBlock(new Vec3(x, y, z));
      if (!b) return null;
      if (b.name === "water" || b.name === "lava") return null;
      if (b.boundingBox !== "block") continue;
      return b.name.endsWith("_leaves") || b.name.endsWith("_log") ? null : new Vec3(x, y + 1, z);
    }
    return null;
  };
  // To either side of where its stairs start, then behind it (never over the shelter itself)
  for (const away of AWAY)
    for (const way of [top.away.offset(top.away.z, 0, top.away.x), top.away.offset(-top.away.z, 0, -top.away.x), top.away]) {
      const spot = ground(top.x + way.x * away, top.z + way.z * away);
      if (spot && !nearField(spot) && !forbiddenAt(spot)) return spot;
    }
  return null;
}

/** Takes these outside, throws them away and comes back in. What really went. */
async function throwOutside(what: Array<{ name: string; count: number }>): Promise<Array<{ name: string; count: number }>> {
  const spot = await tossSpot();
  if (!spot) {
    console.log("Chests: no good spot outside to throw things away at.");
    return [];
  }
  const there = await goTo(new pf.goals.GoalNear(spot.x, spot.y, spot.z, 1));
  if (!there.ok) return [];
  const thrown = await throwAway(what);
  if (isCommandCancelled()) return thrown;
  const { enterShelter } = await import("../actions/building");
  await enterShelter();
  return thrown;
}

// Seen this lately, a chest isn't looked into again
const JUST_SEEN_MS = 30_000;

/** Looks into a chest it hasn't just seen inside. False when it can't. */
async function lookAgain(chest: KnownChest): Promise<boolean> {
  if (chest.contents !== null && Date.now() - chest.seenAt < JUST_SEEN_MS) return true;
  const block = knownBlock(new Vec3(chest.x, chest.y, chest.z));
  if (!block || !STORAGE_BLOCKS.has(block.name)) return false;
  try {
    await lookInChest(block);
    return true;
  } catch (error) {
    console.log(`Chests: couldn't look into the one at ${idOf(chest)} (${explain(error)}).`);
    return false;
  }
}

/** Looks into each of its chests at home, as they are now. False when it couldn't look into them all. */
export async function lookInHomeChests(): Promise<boolean> {
  for (const chest of homeChests()) if (isCommandCancelled() || !(await lookAgain(chest))) return false;
  return true;
}

// At most this many stacks a day, in as many goes as its bag has room for
const MOST_STACKS = 16;
const ROUNDS = 5;
let caredOn = -1;

/** For the tests. */
export function resetCare(): void {
  caredOn = -1;
}

/**
 * Sees to its chests at home, once a game day while they're filling up (it
 * stands in its shelter): too many and odds and ends out and thrown away
 * outside (not once a mob has attacked it tonight), part stacks put
 * together. What it can't throw away or put in goes back. Its bag is often
 * nearly full just then (nothing more fits in its chests): it takes out what
 * it has room for, puts away what now fits, and goes on. With no room at
 * all, it waits for some.
 */
export async function careForChests(): Promise<void> {
  const day = bot.time?.day ?? 0;
  if (caredOn === day || !fillingUp(seen(homeChests()), stackSize)) return;
  let left = MOST_STACKS;
  for (let round = 0; round < ROUNDS && left > 0 && !isCommandCancelled(); round++) {
    if (round > 0 && toStoreNow("half") > 0) await storeItems("half");
    // As they really are now
    if (!(await lookInHomeChests())) return;
    const chests = seen(homeChests());
    if (round === 0 && !fillingUp(chests, stackSize)) return;
    // (whole stacks come out: one more than it takes away)
    const budget = Math.min(left, bot.inventory.emptySlotCount() - 1);
    if (budget <= 0) return console.log("Chests: no room in my bag to clean them out; later.");
    const { PAVING } = await import("./mine");
    const plan = planCare(chests, stackSize, budget, { mayThrow: workingTime(), paving: PAVING });
    if (plan.toss.length === 0 && plan.moves.length === 0) return;
    caredOn = day;
    const done = await careRound(chests, plan.toss, plan.moves);
    if (done === 0) return;
    left -= done;
  }
}

/** One go at its chests at home: out, together, the rest thrown away. How many stacks it dealt with (0: it can't go on). */
async function careRound(chests: Stored[], toss: Pile[], moves: Move[]): Promise<number> {
  console.log(`Chests: out to throw away: ${listed(toss) || "nothing"}; to put together: ${listed(moves) || "nothing"}.`);
  const slots = (piles: Pile[]): number => piles.reduce((n, p) => n + Math.ceil(p.count / stackSize(p.name)), 0);

  // Out of each chest once
  const out: Pile[] = [];
  const moving: Move[] = [];
  for (const { id } of chests) {
    if (isCommandCancelled()) return 0;
    const piles: Array<Pile & { to?: string }> = [...toss, ...moves].filter((p) => p.from === id);
    if (piles.length === 0) continue;
    try {
      for (const got of await takePiles(id, piles)) {
        if (got.to === undefined) out.push(got);
        else moving.push({ ...got, to: got.to });
      }
    } catch (error) {
      console.log(`Chests: couldn't use the one at ${id} (${explain(error)}).`);
    }
  }
  let together = 0;
  for (const m of moving) {
    if (isCommandCancelled()) return 0;
    const put = await putIn(m.to, m.name, m.count);
    if (put > 0) together++;
    if (put < m.count) await putIn(m.from, m.name, m.count - put);
  }
  if (together > 0) chatter(`Put ${together} part stack${together === 1 ? "" : "s"} together in my chests.`, "chests");
  if (isCommandCancelled()) return 0;
  if (out.length === 0) return together;

  // With what it carries over its limits
  const going = new Map<string, number>();
  for (const { name, count } of [...out, ...surplusCarried(out.map((p) => p.name))]) going.set(name, (going.get(name) ?? 0) + count);
  const thrown = await throwOutside([...going].map(([name, count]) => ({ name, count })));
  if (thrown.length > 0) {
    report(`Cleaned out my chests: threw away ${listed(thrown)}.`);
    return slots(out) + together;
  }
  if (!isCommandCancelled()) await storeItems("items", out.map(({ name, count }) => ({ name, count })));
  return 0;
}

// Rounds of taking out and throwing away at a chest of its mine (its bag is nearly full there)
const MINE_ROUNDS = 4;

/**
 * At a chest of its mine it's about to use, filling up: what's too many in
 * it thrown away right there. Never a trip of its own.
 */
export async function clearMineChest(): Promise<void> {
  for (let round = 0; round < MINE_ROUNDS && !isCommandCancelled(); round++) {
    const known = ownMineChestNear();
    if (!known || !fillingUp(seen([known]), stackSize) || !(await lookAgain(known))) return;
    const chest = ownMineChestNear();
    const [view] = chest ? seen([chest]) : [];
    if (!view || !fillingUp([view], stackSize)) return;
    let room = bot.inventory.emptySlotCount() - 1; // (whole stacks come out: one more than it throws away)
    const piles: Pile[] = [];
    for (const [name, n] of Object.entries(view.items)) {
      const atHome = homeChests().reduce((sum, c) => sum + ((c.contents as Record<string, number> | null)?.[name] ?? 0), 0);
      const count = Math.min(mineTooMany(name, n, storedOwn(name), atHome), room * stackSize(name));
      if (count <= 0) continue;
      piles.push({ from: view.id, name, count });
      room -= Math.ceil(count / stackSize(name));
    }
    if (piles.length === 0) return;
    try {
      const got = await takePiles(view.id, piles);
      const thrown = await throwAway(got);
      if (thrown.length === 0) return;
      console.log(`Chests: threw away ${listed(thrown)} from my mine's chest at ${view.id}.`);
    } catch (error) {
      console.log(`Chests: couldn't clear out my mine's chest at ${view.id} (${explain(error)}).`);
      return;
    }
  }
}

/** Slots free in its chests at home, as remembered. */
export function homeSlotsFree(): number {
  return homeChests().reduce((n, c) => n + (c.contents === null ? slotsOf(c) : slotsOf(c) - slotsUsed(c.contents as Record<string, number>)), 0);
}
