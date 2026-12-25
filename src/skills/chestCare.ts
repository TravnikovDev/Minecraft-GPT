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
import type { Item } from "prismarine-item";
import { bot } from "../core/body";
import { depositInto, STORAGE_BLOCKS, withdrawFrom, type OpenContainer } from "../core/containers";
import { breakBlock, goTo, knownBlock } from "../core/primitives";
import { pathing } from "../core/plugins";
import { isNatural } from "../core/movements";
import { explain, fail, ok, wasStopped, type ActionResult } from "../core/result";
import { forbiddenAt } from "../core/forbidden";
import { isCommandCancelled } from "../core/commandContext";
import { chatter, report } from "../core/narrator";
import { workingTime } from "../core/daylight";
import { isCommonTool, plainOnes, travelBoat } from "../core/commonTools";
import { KEEP } from "../core/limits";
import { limitKey, oddAndEnd, stockLimit, trimmed } from "../core/stockLimits";
import { loadChests, type KnownChest } from "../core/session";
import { getPlaces } from "../managers/persistenceManager";
import { currentDimension } from "../actions/perception";
import { inMyHouse } from "../building/myHouse";
import { depositAt, homeChests, lookInChest, otherHalf, ownChest, slotsOf, slotsUsed, stackSize, storeItems, storedLike, storedPlain, toStoreNow, withChest } from "../actions/storage";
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

/** How many of `name` to throw away when its chests hold `all` (`like`: with what shares its limit): odds and ends, what's over its limit, a few left over. Pure. */
function tooManyOf(name: string, all: number, like: number, stack: number, paving: boolean): number {
  if (oddAndEnd(name, all, paving)) return all;
  const limit = stockLimit(name);
  const over = limit === null ? 0 : Math.min(all, Math.max(0, like - limit));
  return over + trimmed(name, all - over, stack);
}

/**
 * How many of a thing are too many, when these chests hold `all` of it:
 * `like` with what shares its limit (saplings of all kinds), less the `gone`
 * of those that are already going.
 */
type TooMany = (name: string, all: number, like: number, gone: number) => number;

/**
 * What to take out and throw away (`mayThrow`), then what to put together,
 * `budget` stacks at most. Of each thing over its limit, the thing with the
 * most to throw first, from the chests that hold the least of it. A part
 * stack joins another it fits with, starting where there's most of that
 * item. Small supplies stay together even when that saves no space.
 */
export function planCare(
  chests: Stored[],
  stack: (name: string) => number,
  budget: number,
  { mayThrow = true, paving = false, tooMany = (name, all, like) => tooManyOf(name, all, like, stack(name), paving) }: { mayThrow?: boolean; paving?: boolean; tooMany?: TooMany } = {}
): { toss: Pile[]; moves: Move[] } {
  const now = chests.map((c) => ({ ...c, items: { ...c.items } }));
  const slots = (n: number, name: string): number => Math.ceil(n / stack(name));
  const free = (c: Stored): number => c.slots - Object.entries(c.items).reduce((n, [name, k]) => n + slots(k, name), 0);
  const names = [...new Set(now.flatMap((c) => Object.keys(c.items)))];
  const total = (name: string): number => now.reduce((n, c) => n + (c.items[name] ?? 0), 0);
  const holding = (name: string): Stored[] => now.filter((c) => (c.items[name] ?? 0) > 0);
  let left = budget;

  const toss: Pile[] = [];
  if (mayThrow) {
    // Of what shares a limit, the kind with the most goes first
    const going = new Map<string, number>();
    const over: Array<{ name: string; n: number }> = [];
    for (const name of [...names].sort((a, b) => total(b) - total(a))) {
      const key = limitKey(name);
      const gone = going.get(key) ?? 0;
      const like = names.filter((n) => limitKey(n) === key).reduce((sum, n) => sum + total(n), 0) - gone;
      const n = tooMany(name, total(name), like, gone);
      if (n <= 0) continue;
      going.set(key, gone + n);
      over.push({ name, n });
    }
    over.sort((a, b) => b.n - a.n);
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
    const holders = holding(name).sort((a, b) => b.items[name]! - a.items[name]!);
    const most = holders[0];
    if (!most) continue;
    const little = total(name) <= FEW_STACKS * stack(name);
    // The whole round comes out before anything goes in. Leave a stack
    // that's due to receive more in its chest.
    const receiving = new Set<Stored>();
    while (holders.length > 1 && left > 0) {
      const c = holders.pop()!;
      if (receiving.has(c)) continue;
      const has = c.items[name]!;
      const part = has % stack(name);
      if (part === 0) continue;
      const to = little && part === has && free(most) > 0
        ? most
        : holders.find((h) => slots(h.items[name]! + part, name) === slots(h.items[name]!, name));
      if (!to) continue;
      receiving.add(to);
      moves.push({ from: c.id, to: to.id, name, count: part });
      to.items[name]! += part;
      c.items[name]! -= part;
      left--;
    }
  }
  return { toss, moves };
}

// Filled this much, its chests are seen to

/** True when these chests are filling up (none: false). Pure. */
export function fillingUp(chests: Stored[], stack: (name: string) => number): boolean {
  const all = chests.reduce((n, c) => n + c.slots, 0);
  const used = chests.reduce((n, c) => n + Object.entries(c.items).reduce((m, [name, k]) => m + Math.ceil(k / stack(name)), 0), 0);
  return all > 0 && used >= all * KEEP.chestsFull;
}

/**
 * How many of `name` to throw away out of a floor's chests in its mine
 * (`here` of it, out of `inAll` in all its chests): the same as at home,
 * where its chests (`atHome`) have the first claim on what's kept. Pure.
 */
export function mineTooMany(name: string, here: number, inAll: number, atHome: number, stack = 64, paving = false): number {
  if (oddAndEnd(name, inAll, paving)) return here;
  const limit = stockLimit(name);
  const over = limit === null ? 0 : Math.min(here, Math.max(0, inAll - Math.max(limit, atHome)));
  return over + trimmed(name, here - over, stack);
}

// --- Doing it -------------------------------------------------------------------

const idOf = (c: { x: number; y: number; z: number }): string => `${c.x},${c.y},${c.z}`;
const spotOf = (id: string): Vec3 => new Vec3(...(id.split(",").map(Number) as [number, number, number]));
const carried = (name: string): number => bot.inventory.items().filter((i) => i.name === name).reduce((n, i) => n + i.count, 0);
const listed = (what: Array<{ name: string; count: number }>): string => what.map((w) => `${w.count} ${w.name.replace(/_/g, " ")}`).join(", ");
const seen = (chests: KnownChest[]): Stored[] => chests.filter((c) => c.contents !== null).map((c) => ({ id: idOf(c), slots: slotsOf(c), items: plainApart(c) }));

// What's enchanted or named goes by another name here: it takes up its slots,
// but there are never too many of it
const SPECIAL = "special ";
const stackOf = (name: string): number => (name.startsWith(SPECIAL) ? 1 : stackSize(name));
function plainApart(c: KnownChest): Record<string, number> {
  const items = { ...(c.contents as Record<string, number>) };
  for (const [name, n] of Object.entries(c.special ?? {})) {
    const plain = (items[name] ?? 0) - n;
    if (plain > 0) items[name] = plain;
    else delete items[name];
    items[SPECIAL + name] = n;
  }
  return items;
}

/** How many of a cheap tool are too many in chests that hold `here` of it, by what all its chests hold. */
const toolsOver = (name: string, here: number): number => Math.min(here, Math.max(0, storedPlain(name) - stockLimit(name)!));

// (fewer than toolsWorthAWalk aren't worth a walk out to throw them away: they wait for more)

/** What's over its limit by a whole stack or more: it goes, chests full or not. Pure. */
export function stacksOver(name: string, all: number, like: number): number {
  const limit = stockLimit(name);
  return limit === null || like - limit < stackOf(name) ? 0 : Math.min(all, like - limit);
}

// Only the working boat gets first claim over stored boats. The rest
// of a full bag may be on its way out to the discard spot.
function boatsOver(here: number, total: number): number {
  const carried = bot.inventory.items().filter((i) => travelBoat(i.name)).length;
  return Math.min(here, Math.max(0, total + Math.min(carried, KEEP.carried.boats) - KEEP.boats));
}

const anyStackOver = (chests: Stored[]): boolean =>
  planCare(chests, stackOf, 1, { tooMany: (name, all, like) => (travelBoat(name) ? boatsOver(all, like) : isCommonTool(name) ? 0 : stacksOver(name, all, like)) }).toss.length > 0;

/** True when these chests hold so many cheap tools too many that they're worth a walk out. */
function anyToolsOver(chests: Stored[]): boolean {
  const here = new Map<string, number>();
  for (const c of chests) for (const [name, n] of Object.entries(c.items)) if (isCommonTool(name)) here.set(name, (here.get(name) ?? 0) + n);
  return [...here].reduce((sum, [name, n]) => sum + toolsOver(name, n), 0) >= KEEP.toolsWorthAWalk;
}

/**
 * Takes `count` of `name` out: whole stacks, and what's too many put back,
 * where it fills up the part stacks (taking just some of a stack would
 * leave another part stack). How many it has now from there.
 */
async function takeOut(open: OpenContainer, name: string, count: number): Promise<number> {
  let took = 0;
  const next = (): Item | undefined => {
    const inIt = open.containerItems().filter((i) => i.name === name);
    if (!isCommonTool(name) && !travelBoat(name)) return inIt[0];
    // The most worn plain one. (one with no data of its own can't be told
    // from an enchanted one when it's taken out: left, with one of those there)
    const plain = plainOnes(inIt, name);
    return plain.length === inIt.length ? plain[0] : plain.find((i) => i.nbt);
  };
  while (took < count && !isCommandCancelled()) {
    const item = next();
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

// How far from its shelter's entrance it throws things away (out at the
// third ring of torches round its home, lighting's last grade: nearer, it
// walked over what it threw on its ways about home), how far from its
// fields, how far off its ways is far enough, and in how many directions it looks
const AWAY = [40, 44, 36];
const FROM_FIELDS = 6;
const OFF_THE_WAY = 10;
const DIRECTIONS = 16;

type Flat = { x: number; z: number };

/** How far a spot is from the closest straight way from `from` to one of these. Pure. */
export function offTheWays(spot: Flat, from: Flat, to: Flat[]): number {
  return Math.min(
    ...to.map((t) => {
      const [dx, dz] = [t.x - from.x, t.z - from.z];
      const along = Math.min(1, Math.max(0, ((spot.x - from.x) * dx + (spot.z - from.z) * dz) / (dx * dx + dz * dz || 1)));
      return Math.hypot(spot.x - from.x - along * dx, spot.z - from.z - along * dz);
    }),
  );
}

/** Where it often walks from its shelter: its houses, its fields and its chests that are off home. */
const goesTo = (fields: Flat[]): Flat[] => [
  ...getPlaces("house")
    .filter((h) => h.dimension === currentDimension())
    .map((h) => ({ x: h.x + Number(h.details?.["width"] ?? 0) / 2, z: h.z + Number(h.details?.["depth"] ?? 0) / 2 })),
  ...fields,
  ...loadChests().filter((c) => c.dimension === currentDimension() && ownChest(c)),
];

/**
 * A spot out in the open by its shelter (never over it) to throw things away
 * at, and where its shelter's entrance is: away from its fields, and off the
 * ways it walks, where it would pick it all up again as it goes by.
 */
async function tossSpot(skip: (p: Vec3) => boolean = () => false): Promise<{ spot: Vec3; entrance: Vec3 } | null> {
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
  const ways = goesTo(fields);
  let best: { spot: Vec3; off: number } | null = null;
  for (const away of AWAY)
    for (let i = 0; i < DIRECTIONS; i++) {
      const angle = (i * 2 * Math.PI) / DIRECTIONS;
      const [dx, dz] = [Math.round(Math.cos(angle) * away), Math.round(Math.sin(angle) * away)];
      if (dx * top.away.x + dz * top.away.z < 0) continue; // over the shelter
      const off = Math.min(OFF_THE_WAY, offTheWays({ x: top.x + dx, z: top.z + dz }, top, ways));
      if (best && off <= best.off) continue;
      const spot = ground(top.x + dx, top.z + dz);
      if (spot && !nearField(spot) && !forbiddenAt(spot) && !skip(spot)) best = { spot, off };
    }
  return best && { spot: best.spot, entrance: new Vec3(top.x, top.y, top.z) };
}

// Spots to throw at it found no way to: left till that game day; how many it tries a time
const noTossAt = new Map<string, number>();
const NO_TOSS_DAYS = 3;
const WALK_ONLY = { allow1by1towers: false, scafoldingBlocks: [] as number[], digCost: 100 };
const TOSS_TRIES = 3;

/** Takes these outside, throws them away and comes back in. What really went. */
async function throwOutside(what: Thrown): Promise<Thrown> {
  return (await atTossSpot((from) => throwAway(what, { from }))) ?? [];
}

/** Walk off the usual paths and let the caller choose the stacks once there. */
export async function atTossSpot<T>(toss: (entrance: Vec3) => Promise<T>): Promise<T | null> {
  const { gameDay } = await import("../planner/diary");
  const skip = (p: Vec3): boolean => (noTossAt.get(p.toString()) ?? -Infinity) > gameDay();
  let at: Awaited<ReturnType<typeof tossSpot>> = null;
  // A spot it can't get to (up a slope too steep, across water) is left a
  // few days, and the next best one tried: it stood under the same one
  // again and again and threw nothing away
  for (let tries = 0; tries < TOSS_TRIES && !isCommandCancelled(); tries++) {
    const spot = await tossSpot(skip);
    if (!spot) break;
    // (walking only, nothing built or dug: a spot it can only get to by
    // building up a slope isn't one to throw at, and that walk went on for
    // minutes, till the whole task was given up)
    const there = await pathing.withRules(WALK_ONLY, () => goTo(new pf.goals.GoalNear(spot.spot.x, spot.spot.y, spot.spot.z, 1)));
    if (there.ok) {
      at = spot;
      break;
    }
    if (wasStopped(there)) return null;
    console.log(`Chests: no way to ${spot.spot} to throw things away at; another spot.`);
    noTossAt.set(spot.spot.toString(), gameDay() + NO_TOSS_DAYS);
  }
  if (!at) {
    console.log("Chests: no good spot outside to throw things away at.");
    return null;
  }
  console.log(`Chests: throwing things away at ${at.spot}.`);
  // (it goes back by the entrance)
  const thrown = await toss(at.entrance);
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
  await freeTheLid(block);
  try {
    await lookInChest(block);
    return true;
  } catch (error) {
    console.log(`Chests: couldn't look into the one at ${idOf(chest)} (${explain(error)}).`);
    return false;
  }
}

/**
 * A chest won't open with a solid block on it (either half of a double
 * chest): one of the land's own there (its shelter was dug round a block it
 * couldn't reach, and the chest put under it never opened) is broken first.
 */
async function freeTheLid(block: NonNullable<ReturnType<typeof knownBlock>>): Promise<void> {
  if (!/chest$/.test(block.name)) return;
  const half = otherHalf(block as never);
  for (const p of [block.position, ...(half ? [new Vec3(half.x, half.y, half.z)] : [])]) {
    const lid = knownBlock(new Vec3(p.x, p.y + 1, p.z));
    if (!lid || lid.boundingBox !== "block" || !isNatural(lid.name) || forbiddenAt(lid.position)) continue;
    console.log(`Chests: the ${lid.name} on the chest at ${p} keeps it shut; breaking it.`);
    await goTo(new pf.goals.GoalNear(lid.position.x, lid.position.y, lid.position.z, 3));
    await breakBlock(lid.position, { allowWithoutHarvest: true });
  }
}

/**
 * Looks into each of its chests at home, as they are now. False when it was
 * stopped; one it couldn't open doesn't keep it from the others (nor from
 * adding a chest: what's in one never looked into isn't room).
 */
export async function lookInHomeChests(): Promise<boolean> {
  for (const chest of homeChests()) {
    if (isCommandCancelled()) return false;
    await lookAgain(chest);
  }
  return !isCommandCancelled();
}

// At most this many stacks a day, in as many goes as its bag has room for
const MOST_STACKS = 16;
const ROUNDS = 5;
let caredOn = -1;

/** For the tests. */
export function resetCare(): void {
  caredOn = -1;
  houseCaredOn = -1;
}

/**
 * Sees to its chests at home, once a game day while they're filling up, or
 * with too many cheap tools (then only for those) (it stands in its shelter): too many and odds and ends out and thrown away
 * outside (not once a mob has attacked it tonight), part stacks put
 * together. What it can't throw away or put in goes back. Its bag is often
 * nearly full just then (nothing more fits in its chests): it takes out what
 * it has room for, puts away what now fits, and goes on. With no room at
 * all, it waits for some. `now`: whatever it did today (they're full).
 * Returns what it cleared out so the last deposit leaves those slots free.
 */
export async function careForChests(now = false): Promise<string[]> {
  const day = bot.time?.day ?? 0;
  const due = (chests: Stored[]): boolean => fillingUp(chests, stackOf) || anyToolsOver(chests) || anyStackOver(chests);
  if ((caredOn === day && !now) || !due(seen(homeChests()))) return [];
  const cleared = new Set<string>();
  let full = false;
  let left = MOST_STACKS;
  for (let round = 0; round < ROUNDS && left > 0 && !isCommandCancelled(); round++) {
    // A local part stack just trimmed can still fit under the global limit.
    // Refilling it from the bag would mean another trip to throw it away.
    const keep = [...cleared];
    if (round > 0 && toStoreNow("half", keep) > 0) await storeItems("half", [], keep);
    // As they really are now
    if (!(await lookInHomeChests())) break;
    const chests = seen(homeChests());
    if (round === 0 && !due(chests)) break;
    if (round === 0) full = fillingUp(chests, stackOf);
    // (whole stacks come out: one more than it takes away)
    const budget = Math.min(left, bot.inventory.emptySlotCount() - 1);
    if (budget <= 0) {
      console.log("Chests: no room in my bag to clean them out; later.");
      break;
    }
    const { PAVING } = await import("./mine");
    const tooMany: TooMany = (name, all, like) => {
      if (travelBoat(name)) return boatsOver(all, like);
      if (isCommonTool(name)) return toolsOver(name, all);
      return full ? tooManyOf(name, all, like, stackOf(name), PAVING) : stacksOver(name, all, like);
    };
    const plan = planCare(chests, stackOf, budget, { mayThrow: workingTime(), paving: PAVING, tooMany });
    const moves = full ? plan.moves : [];
    if (plan.toss.length === 0 && moves.length === 0) break;
    caredOn = day;
    const done = await careRound(chests, plan.toss, moves, async (what) => {
      const thrown = await throwOutside(what);
      for (const { name } of thrown) if (plan.toss.some((p) => p.name === name)) cleared.add(name);
      return thrown;
    });
    if (done === 0) break;
    left -= done;
  }
  return [...cleared];
}

/** A night or an urgent task can interrupt a trip outside with a bag of boats. */
export function surplusBoatsAtHome(nearShelter: boolean): Thrown {
  if (bot.inventory.items().filter((i) => travelBoat(i.name)).length <= KEEP.carried.boats) return [];
  if (currentDimension() !== "overworld" || !(nearShelter || inMyHouse(bot.entity.position))) return [];
  return surplusCarried().filter((p) => travelBoat(p.name));
}

/** Takes the surplus outside, away from paths where it would pick it up again. */
export async function throwSurplusOutside(what = surplusCarried()): Promise<void> {
  const thrown = what.length > 0 && workingTime() ? await throwOutside(what) : [];
  if (thrown.length > 0) report(`Threw away what I had too much of: ${listed(thrown)}.`);
}

type Thrown = Array<{ name: string; count: number }>;

/** One go at some of its chests: out, together, the rest thrown away (`throwIt`). How many stacks it dealt with (0: it can't go on). */
async function careRound(chests: Stored[], toss: Pile[], moves: Move[], throwIt: (what: Thrown) => Promise<Thrown>): Promise<number> {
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
  // Boats taken out for disposal must not displace the working boat of another wood.
  const takingBoats = out.some((p) => travelBoat(p.name));
  const extras = surplusCarried(out.map((p) => p.name)).filter((p) => !takingBoats || !travelBoat(p.name));
  for (const { name, count } of [...out, ...extras]) going.set(name, (going.get(name) ?? 0) + count);
  const thrown = await throwIt([...going].map(([name, count]) => ({ name, count })));
  if (thrown.length > 0) {
    report(`Cleaned out my chests: threw away ${listed(thrown)}.`);
    return slots(out) + together;
  }
  if (!isCommandCancelled()) await storeItems("items", out.map(({ name, count }) => ({ name, count })), [], chests.map((c) => spotOf(c.id)));
  return 0;
}

// Rounds at a floor's chests in its mine (its bag is nearly full there, so each is small)
const MINE_ROUNDS = 12;

/** How many of `name` are too many in a floor's chests that hold `here` of it (`gone` of what shares its limit go already), with the rest of its chests as remembered. */
function mineTooManyNow(name: string, here: number, gone: number, paving: boolean): number {
  const key = limitKey(name);
  const atHome = seen(homeChests()).reduce((sum, c) => sum + Object.entries(c.items).reduce((m, [n, k]) => m + (limitKey(n) === key ? k : 0), 0), 0);
  if (travelBoat(name)) {
    const total = storedLike(name) - gone;
    // Leave the last spares at home where a crossing can start.
    return Math.min(boatsOver(here, total), Math.max(0, total - atHome));
  }
  return mineTooMany(name, here, (key === name ? storedPlain(name) : storedLike(name)) - gone, atHome, stackOf(name), paving);
}

/** True when, as remembered, these chests of a floor have something to throw away or put together. */
export async function needCare(chests: KnownChest[]): Promise<boolean> {
  const { PAVING } = await import("./mine");
  return setNeedsCare(chests, PAVING);
}

/**
 * Sees to a floor's chests in its mine, standing by them (`which`: them, as
 * remembered now), the same way as at home: looked into first, then too many
 * and odds and ends thrown away (`throwIt`), part stacks put together.
 */
export async function careForMineChests(which: () => KnownChest[], throwIt: (what: Thrown) => Promise<Thrown>): Promise<void> {
  const { PAVING } = await import("./mine");
  for (let round = 0; round < MINE_ROUNDS && !isCommandCancelled(); round++) {
    const left = [...which()];
    // Closing a chest records what is in it after the move. Use that only
    // to skip an empty round. Before moving anything, look inside as usual.
    if (round > 0 && left.every((c) => c.contents !== null) && !setNeedsCare(left, PAVING)) return;
    while (left.length > 0) {
      if (isCommandCancelled()) return;
      // Rooms on the same floor can be far apart. Start each walk from
      // where the last one ended, not in the order the chests were saved.
      const here = bot.entity.position;
      const distance = (c: KnownChest): number => (c.x + 0.5 - here.x) ** 2 + (c.y + 0.5 - here.y) ** 2 + (c.z + 0.5 - here.z) ** 2;
      left.sort((a, b) => distance(a) - distance(b));
      if (!(await lookAgain(left.shift()!))) return;
    }
    const budget = Math.min(MOST_STACKS, bot.inventory.emptySlotCount() - 1);
    if (budget <= 0) return;
    const chests = seen(which());
    const plan = planCare(chests, stackOf, budget, { tooMany: (name, here, _like, gone) => mineTooManyNow(name, here, gone, PAVING) });
    if (plan.toss.length === 0 && plan.moves.length === 0) return;
    if ((await careRound(chests, plan.toss, plan.moves, throwIt)) === 0) return;
  }
}

let houseCaredOn = -1;

/**
 * The same for the chests in the house it lives in, while it's in there, once
 * a game day while they're filling up or with too many cheap tools. By themselves: nothing is carried between them and its shelter's.
 */
export async function careForHouseChests(): Promise<void> {
  const day = bot.time?.day ?? 0;
  if (houseCaredOn === day || !inMyHouse(bot.entity.position)) return;
  const which = (): KnownChest[] => loadChests().filter((c) => c.dimension === currentDimension() && ownChest(c) && inMyHouse(c));
  // Like its shelter's: only once they're filling up, or hold too many cheap tools
  const chests = seen(which());
  if (chests.length === 0 || !(fillingUp(chests, stackOf) || anyToolsOver(chests) || anyStackOver(chests)) || !(await needCare(which()))) return;
  houseCaredOn = day;
  await careForMineChests(which, throwOutside);
}

/**
 * Its buildings' own chests and barrels, a set for each building (but what's
 * in its shelter, seen to by careForChests): their place's box, its garden
 * included.
 */
function buildingChestSets(): { name: string; chests: () => KnownChest[] }[] {
  const dim = currentDimension();
  const atShelter = new Set(homeChests().map(idOf));
  return getPlaces("house")
    .filter((h) => h.dimension === dim)
    .map((h) => {
      const size = (k: string, d: number): number => Number(h.details?.[k] ?? d);
      const inIt = (c: { x: number; y: number; z: number }): boolean =>
        c.x >= h.x && c.x < h.x + size("width", 16) && c.z >= h.z && c.z < h.z + size("depth", 16) && c.y >= h.y - 1 && c.y < h.y + size("height", 18);
      return { name: h.name ?? "my house", chests: () => loadChests().filter((c) => c.dimension === dim && ownChest(c) && inIt(c) && !atShelter.has(idOf(c))) };
    })
    .filter((set) => set.chests().length > 0);
}

/** Its own chests and barrels in its buildings (its shelter's aside). */
export function buildingChests(): KnownChest[] {
  return buildingChestSets().flatMap((set) => set.chests());
}

/** True when a set of chests, as remembered, has part stacks to put together or something to throw away. */
function setNeedsCare(chests: KnownChest[], paving: boolean): boolean {
  const plan = planCare(seen(chests), stackOf, MOST_STACKS, { tooMany: (name, here, _like, gone) => mineTooManyNow(name, here, gone, paving) });
  return plan.toss.length > 0 || plan.moves.length > 0;
}

/** How many of its buildings have chests to tidy (from memory: the weekly look keeps it fresh). */
export function buildingChestsToTidy(): number {
  return buildingChestSets().filter((set) => setNeedsCare(set.chests(), false)).length;
}

/**
 * The chests of each of its buildings tidied in turn, the same way as its
 * shelter's and its mine's: looked into first, part stacks put together,
 * what's over its limits and odds and ends thrown away. It went to its
 * shelter's chests only, and those of the house it slept in, and the rest
 * filled up with odd part stacks.
 */
export async function tidyBuildingChests(): Promise<ActionResult<{ did: number }>> {
  const { PAVING } = await import("./mine");
  let did = 0;
  for (const set of buildingChestSets()) {
    if (isCommandCancelled() || !workingTime()) break;
    if (!setNeedsCare(set.chests(), PAVING)) continue;
    const first = set.chests()[0]!;
    if (bot.entity.position.distanceTo(new Vec3(first.x, first.y, first.z)) > 6) await goTo(new pf.goals.GoalNear(first.x, first.y, first.z, 2));
    if (isCommandCancelled()) break;
    await careForMineChests(set.chests, throwOutside);
    console.log(`Chests: tidied the ones in "${set.name}".`);
    did++;
  }
  return did > 0 ? ok({ did }) : isCommandCancelled() ? fail("aborted", "stopped") : fail("refused", "no building's chests needed it, or I couldn't get to them");
}

/** Slots free in its chests at home, as remembered. */
export function homeSlotsFree(): number {
  // (one never looked into isn't counted as room: a chest that wouldn't open
  // counted as empty, and no chest was ever added with all the rest full)
  return homeChests().reduce((n, c) => n + (c.contents === null ? 0 : slotsOf(c) - slotsUsed(c.contents as Record<string, number>)), 0);
}
