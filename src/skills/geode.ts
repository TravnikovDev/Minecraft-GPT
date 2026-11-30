// Path: src/skills/geode.ts
// Geodes its mine meets, for its houses' blocks: amethyst and calcite, as much
// as it keeps of them (core/stockLimits).
// - It knows of one once a tunnel of its own lays its shell or its amethyst
//   bare. It goes in when it's on that floor anyway, or as a chore (choreTurns)
//   once its houses have used what it had.
// - Only into one that's closed and dry all round: no cave, water or lava
//   joined to its inside. Any other is left alone (its mine closes off caves).
// - By the shortest straight way from one of its own tunnels. That stays open
//   (`door`) as long as the geode is closed and dry, with no dark floor in
//   there for mobs to appear on: it puts up what torches that takes. Its
//   mine's checks leave it alone (waysKept); else it's closed off again, like
//   any cave. One it closed off before is opened on its next trip down.
// - It takes nothing that would open it to anything outside. The budding
//   blocks stay (they drop nothing, and crystals grow on them again), and so
//   does its shell, but for what's in the way in.

import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import { bot } from "../core/body";
import { bagNearlyFull } from "../core/bag";
import { breathe, findStates, rareNear, statesOf } from "../core/chunks";
import { isCommandCancelled } from "../core/commandContext";
import { forbiddenAt } from "../core/forbidden";
import { diggingOnly, isNatural, placingOnly, protectedBy, setStepRule } from "../core/movements";
import { chatter, report } from "../core/narrator";
import { goTo, withinReach } from "../core/primitives";
import { fail, ok, wasStopped, type ActionResult } from "../core/result";
import { stockLimit } from "../core/stockLimits";
import { breakBlockAtResult } from "../actions/blockBreaking";
import { reachableFromHere } from "../actions/collectBlock";
import { setClosedOff } from "../actions/caveLighting";
import { ensureBlock, placeWallTorch } from "../actions/digging";
import { pickupNearbyItems } from "../actions/pickup";
import { takeDownScaffolding } from "../actions/scaffolding";
import { storedOwn } from "../actions/storage";
import { getMemory, updateMemory } from "../managers/persistenceManager";
import { gameDay } from "../planner/diary";
import type { MemoryType } from "../schemas/types";
import { backTo, floorAtHeight, floorName, mineRecord, onErrand, ownCells, patchMine, sealTunnelCaves, setWaysKept, tunnelCells } from "./mine";

type Pos = { x: number; y: number; z: number };
type NameAt = (p: Pos) => string | null;
type Known = NonNullable<MemoryType["geodes"]>[number];

/** What it takes of a geode, for its houses. */
export const TAKES = ["amethyst_block", "calcite"] as const;
const SHELL_NAMES = ["smooth_basalt", "calcite", "amethyst_block", "budding_amethyst"];
const PART = /^(smooth_basalt|calcite|amethyst_block|budding_amethyst)$/;
const CRYSTAL = /^(amethyst_cluster|(small|medium|large)_amethyst_bud)$/;
const AIR = /^(cave_)?air$/;
const LIQUID = /^(water|lava|bubble_column)$/;
const FALLS = /^(gravel|sand|red_sand|suspicious_gravel|suspicious_sand)$/;
const isOpen = (name: string): boolean => AIR.test(name) || /torch$/.test(name) || CRYSTAL.test(name);

// A geode is all this near to any block of it, and has this much amethyst
const ACROSS = 20;
const LEAST_AMETHYST = 16;
const MOST_PARTS = 8_000;
// More open space joined to its inside than this, and it's open to caves (the
// biggest have about 1,000, and what it takes makes that more)
const MOST_OPEN = 2_500;
// A torch's light gets this many steps on (14, and mobs need 0: one to spare),
// and it puts up this many more at most in one go
const LIT_STEPS = 12;
const MORE_TORCHES = 8;
// How long what stays open is good for, before it's looked at again
const KEPT_MS = 60_000;
// The way in is this long at most; and where it comes out, a drop of this many at most
const WAY_IN = 8;
const DROP_IN = 2;
// Found this near to one it knows, it's that one
const SAME = 12;
// How many chunks round it are looked over for geodes
const LOOK_CHUNKS = 6;
// Torches it goes in with, at least
const TORCHES = 1;
// One visit takes this long at most; this many walks to nothing in a row, and
// that's all it can get (each takes a moment: see inThere)
const VISIT_MS = 6 * 60_000;
const WALK_MS = 15_000;
const MOST_FAILS = 20;
// Under this health it comes out; and to go in it has this much
const LEAVE_UNDER = 10;
const FIT = 14;
// How high over the way in it builds to get at something
const CLIMB = 2;
const PICK_UP_EVERY = 8;
const CLOSE_TRIES = 2;

const SIX = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const;
const WAYS = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];
const beside = (p: Vec3): Vec3[] => SIX.map(([x, y, z]) => p.offset(x, y, z));
const at = (p: Pos): Vec3 => new Vec3(p.x, p.y, p.z);

// --- What it is (pure) ----------------------------------------------------------------

/** A geode: its blocks, the middle of its amethyst, and its open inside (cells as Vec3 strings), or null when that isn't closed and dry. */
export type Geode = { blocks: Vec3[]; middle: Vec3; inside: Set<string> | null };

/**
 * The geode a block of it (`seed`) belongs to, or null when it's none. `own`:
 * its mine's cells, which are no part of it. `turn`: a turn for everything
 * else. Pure over `nameAt` (null: not loaded).
 */
export async function geodeAt(seed: Pos, own: Set<string>, nameAt: NameAt, turn: () => Promise<void> = async () => {}): Promise<Geode | null> {
  const start = at(seed);
  if (!PART.test(nameAt(start) ?? "")) return null;
  const seen = new Set<string>([start.toString()]);
  const blocks = [start];
  for (let i = 0; i < blocks.length && blocks.length < MOST_PARTS; i++) {
    if (i % 200 === 0) await turn();
    const p = blocks[i]!;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
      const q = p.offset(dx, dy, dz);
      if (seen.has(q.toString()) || Math.max(Math.abs(q.x - start.x), Math.abs(q.y - start.y), Math.abs(q.z - start.z)) > ACROSS) continue;
      seen.add(q.toString());
      if (PART.test(nameAt(q) ?? "")) blocks.push(q);
    }
  }
  const amethyst = blocks.filter((p) => /amethyst/.test(nameAt(p) ?? ""));
  if (amethyst.length < LEAST_AMETHYST) return null;
  const mean = (of: (p: Vec3) => number): number => Math.round(amethyst.reduce((n, p) => n + of(p), 0) / amethyst.length);
  return { blocks, middle: new Vec3(mean((p) => p.x), mean((p) => p.y), mean((p) => p.z)), inside: closedInside(amethyst.flatMap(beside), own, nameAt) };
}

/** All the open space joined to these places; null when it isn't closed and dry. */
function closedInside(from: Vec3[], own: Set<string>, nameAt: NameAt): Set<string> | null {
  const { cells, end } = openSpace(from, own, nameAt);
  return end === "closed" && cells.size > 0 ? cells : null;
}

/**
 * The open space joined to these places, and how it ends: "closed" (and dry
 * all round), "open" (to caves, water or lava) or "unseen" (not all loaded).
 * Pure over `nameAt`.
 */
export function openSpace(from: Vec3[], own: Set<string>, nameAt: NameAt): { cells: Set<string>; end: "closed" | "open" | "unseen" } {
  const cells = new Set<string>();
  const todo: Vec3[] = [];
  let end: "closed" | "open" | "unseen" = "closed";
  const look = (p: Vec3): boolean => {
    const k = p.toString();
    if (cells.has(k) || own.has(k)) return true;
    const name = nameAt(p);
    if (name === null || LIQUID.test(name)) {
      end = name === null ? "unseen" : "open";
      return false;
    }
    if (isOpen(name)) {
      cells.add(k);
      todo.push(p);
    }
    return true;
  };
  if (!from.every(look)) return { cells, end };
  for (const p of todo) {
    if (cells.size > MOST_OPEN) return { cells, end: "open" };
    if (!beside(p).every(look)) break;
  }
  return { cells, end };
}

const cellOf = (k: string): Vec3 => new Vec3(...(k.match(/-?\d+/g)!.map(Number) as [number, number, number]));

/**
 * Floor in there (`inside`) a mob could appear on: no torch's light gets
 * that far (the crystals' isn't counted). Pure over `nameAt`.
 */
export function darkFloor(inside: Set<string>, nameAt: NameAt): Vec3[] {
  const all = [...inside].map(cellOf);
  let edge = all.filter((p) => /torch$/.test(nameAt(p) ?? ""));
  const lit = new Set(edge.map(String));
  for (let steps = 0; steps < LIT_STEPS && edge.length > 0; steps++) {
    const next: Vec3[] = [];
    for (const p of edge) for (const q of beside(p)) {
      const k = q.toString();
      if (lit.has(k) || !inside.has(k)) continue;
      lit.add(k);
      next.push(q);
    }
    edge = next;
  }
  const solid = (p: Vec3): boolean => {
    const name = nameAt(p);
    return name !== null && !isOpen(name) && !LIQUID.test(name);
  };
  return all.filter((p) => !lit.has(p.toString()) && !CRYSTAL.test(nameAt(p) ?? "") && inside.has(p.offset(0, 1, 0).toString()) && solid(p.offset(0, -1, 0)));
}

/**
 * The straight way into it: from a cell of its own tunnels (`from`), `length`
 * blocks along `way`, to where it comes out inside (`to`).
 */
export type WayIn = { from: Vec3; way: Vec3; length: number; to: Vec3 };

/** The cells of the way in, two high, from its tunnel on. */
export const wayCells = (w: WayIn): Vec3[] => Array.from({ length: w.length }, (_, i) => w.from.plus(w.way.scaled(i + 1))).flatMap((c) => [c.offset(0, 1, 0), c]);

/**
 * The shortest way in from its own tunnels (`tunnels`: never its rooms or
 * its stairs), or null, one that's open already first: two high, over solid
 * floor, through nothing but what `mayDig` allows, with no water or lava by
 * it and nothing that would fall in. Pure over `nameAt`.
 */
export function wayInto(g: Geode, own: Set<string>, tunnels: Set<string>, nameAt: NameAt, mayDig: (p: Vec3) => boolean): WayIn | null {
  const { inside } = g;
  if (!inside) return null;
  const name = (p: Vec3): string => nameAt(p) ?? "";
  const solid = (p: Vec3): boolean => nameAt(p) !== null && !isOpen(name(p)) && !LIQUID.test(name(p));
  // Both cells of a column of the way: dug or open already, over solid floor
  const passes = (c: Vec3): boolean =>
    solid(c.offset(0, -1, 0)) && !own.has(c.offset(0, -1, 0).toString()) && !FALLS.test(name(c.offset(0, 2, 0))) &&
    [c, c.offset(0, 1, 0)].every((p) => !own.has(p.toString()) && (inside.has(p.toString()) ? !CRYSTAL.test(name(p)) : mayDig(p)) && beside(p).every((q) => nameAt(q) !== null && !LIQUID.test(name(q))));
  const standsIn = (c: Vec3): boolean => [c, c.offset(0, 1, 0)].every((p) => inside.has(p.toString()) && AIR.test(name(p)));
  // (one column at least, to be closed off again)
  const reach = (from: Vec3, way: Vec3): WayIn | null => {
    for (let length = 1; length <= WAY_IN; length++) {
      if (!passes(from.plus(way.scaled(length)))) return null;
      const out = from.plus(way.scaled(length + 1));
      if (!standsIn(out)) continue;
      for (let drop = 0; drop <= DROP_IN; drop++) {
        const to = out.offset(0, -drop, 0);
        if (!standsIn(to)) return null;
        if (solid(to.offset(0, -1, 0))) return { from, way, length, to };
      }
      return null;
    }
    return null;
  };
  const toDig = (w: WayIn): number => wayCells(w).filter((c) => !inside.has(c.toString())).length;
  const before = (a: WayIn, b: WayIn): boolean => toDig(a) < toDig(b) || (toDig(a) === toDig(b) && a.length < b.length);
  let best: WayIn | null = null;
  for (const b of nearGeode(g, tunnels)) {
    if (!own.has(b.offset(0, 1, 0).toString()) || !solid(b.offset(0, -1, 0)) || own.has(b.offset(0, -1, 0).toString())) continue;
    for (const way of WAYS) {
      const w = reach(b, way);
      if (w && (!best || before(w, best))) best = w;
    }
  }
  return best;
}

/** Which of these cells are near the geode. */
function nearGeode(g: Geode, own: Set<string>): Vec3[] {
  const out: Vec3[] = [];
  const far = ACROSS / 2 + WAY_IN;
  for (let x = -far; x <= far; x++) for (let y = -far; y <= far; y++) for (let z = -far; z <= far; z++) {
    const c = g.middle.offset(x, y, z);
    if (own.has(c.toString())) out.push(c);
  }
  return out;
}

/**
 * True for a block it may take: nothing round it but the geode's inside
 * (`inside`) and what's solid, no tunnel of its own behind it, no torch on it
 * and nothing that would fall. Pure over `nameAt`.
 */
export function safeToTake(p: Vec3, inside: Set<string>, own: Set<string>, nameAt: NameAt): boolean {
  if (FALLS.test(nameAt(p.offset(0, 1, 0)) ?? "")) return false;
  return beside(p).every((q) => {
    const name = nameAt(q);
    if (name === null || own.has(q.toString()) || LIQUID.test(name) || /torch$/.test(name)) return false;
    return !isOpen(name) || inside.has(q.toString());
  });
}

// --- What it knows ---------------------------------------------------------------------

const nameHere: NameAt = (p) => bot.blockAt(at(p))?.name ?? null;
const known = (): Known[] => getMemory().geodes ?? [];
const isIt = (k: Known, p: Pos): boolean => Math.max(Math.abs(k.x - p.x), Math.abs(k.y - p.y), Math.abs(k.z - p.z)) <= SAME;
const note = (geode: Known, part: Partial<Known>): Promise<void> => updateMemory({ geodes: known().map((k) => (k.x === geode.x && k.y === geode.y && k.z === geode.z ? { ...k, ...part } : k)) });

const carried = (name: string): number => bot.inventory.items().filter((i) => i.name === name).reduce((n, i) => n + i.count, 0);
/** How many more of a block it wants: up to what it keeps, all its chests and its bag counted. */
const wanted = (name: string): number => (TAKES.some((t) => t === name) ? Math.max(0, (stockLimit(name) ?? 0) - storedOwn(name) - carried(name)) : 0);
const wantedInAll = (): number => TAKES.reduce((n, name) => n + wanted(name), 0);

/** How many blocks it's short of that a geode it knows may have (its chore). From memory: the same wherever it stands. */
export const geodeBlocksLeft = (): number => (known().some((k) => !k.done) ? wantedInAll() : 0);

/** The chore: to the first geode that may have some, and home with them. */
export async function geodeChore(): Promise<ActionResult> {
  const next = known().find((k) => !k.done && k.off !== gameDay());
  if (!next) return fail("not_found", "there's no geode I can get into today");
  return (await import("./mine")).tripToGeode(next.level);
}

/** The geodes its own tunnels have laid bare, written down. */
export async function lookForGeodes(): Promise<void> {
  const rec = mineRecord();
  if (!rec || !bot.entity) return;
  const own = ownCells(rec);
  const found = await findStates(bot.entity.position, LOOK_CHUNKS, statesOf(["smooth_basalt", "amethyst_block"]), () => !isCommandCancelled(), -Infinity, rec.start.y);
  for (const { at: p } of found ?? []) {
    if (isCommandCancelled()) return;
    if (known().some((k) => isIt(k, p)) || !beside(p).some((q) => own.has(q.toString()))) continue;
    const g = await geodeAt(p, own, nameHere, breathe);
    const level = floorAtHeight(rec, p.y);
    if (!g || level === null || known().some((k) => isIt(k, g.middle))) continue;
    await updateMemory({ geodes: [...known(), { x: g.middle.x, y: g.middle.y, z: g.middle.z, level }] });
    report(`There's an amethyst geode by my mine's ${floorName(level)}, at ${g.middle.x}, ${g.middle.y}, ${g.middle.z}.`);
  }
}

// --- A visit -----------------------------------------------------------------------------

/**
 * Into a geode by this floor for what it wants of it, and out again. Null
 * when there's none to go to now; a failure when it had to be closed off and
 * couldn't be.
 */
export async function visitGeode(level: number): Promise<ActionResult | null> {
  const geode = known().find((k) => k.level === level && !k.done && k.off !== gameDay());
  return geode && wantedInAll() > 0 ? goInto(geode, () => true) : null;
}

/** The geodes it closed off itself (by their way in, or a tunnel that met one) opened again, to stay open. */
export async function openGeodes(): Promise<ActionResult> {
  for (const geode of known().filter((k) => !k.door && k.off !== gameDay())) {
    const went = await goInto(geode, (cells, plugs) => cells.every((c) => isOpen(nameHere(c) ?? "") || plugs.has(c.toString())));
    if (went && !went.ok) return went;
    if (isCommandCancelled()) return fail("aborted", "stopped");
  }
  return ok();
}

/** Into this geode, if it can and `may` says so for its way in (its cells, and its mine's plugs). */
async function goInto(geode: Known, may: (cells: Vec3[], plugs: Set<string>) => boolean): Promise<ActionResult | null> {
  const rec = mineRecord();
  if (!rec || bagNearlyFull() || bot.health < FIT || carried("torch") < TORCHES) return null;
  const own = ownCells(rec);
  const seed = rareNear(geode, SAME, statesOf(SHELL_NAMES)).find((p) => /amethyst/.test(nameHere(p) ?? ""));
  if (!seed) {
    // (out of sight from here, or none of its amethyst is left)
    if (nameHere(geode) !== null) await note(geode, { done: true });
    return null;
  }
  const g = await geodeAt(seed, own, nameHere, breathe);
  if (!g) {
    await note(geode, { done: true });
    return null;
  }
  const plugs = new Set([...rec.cavePlugs, ...rec.seals].map((p) => at(p).toString()));
  const mayDig = (p: Vec3): boolean => {
    const name = nameHere(p) ?? "";
    return protectedBy(p) === null && !forbiddenAt(p) && name !== "budding_amethyst" && (isNatural(name) || (plugs.has(p.toString()) && /^(cobblestone|cobbled_deepslate|dirt)$/.test(name)));
  };
  const way = wayInto(g, own, new Set(tunnelCells(rec).map(String)), nameHere, mayDig);
  if (way && !may(wayCells(way), plugs)) return null;
  if (!g.inside || !way) {
    console.log(`Geode at ${g.middle}: ${g.inside ? "no straight way into it from my tunnels" : "open to a cave, or water or lava by it"}; leaving it alone today.`);
    await note(geode, { off: gameDay() });
    return null;
  }
  const what = TAKES.filter((t) => wanted(t) > 0).map((t) => t.replace("_block", "")).join(" and ");
  report(what ? `Into the geode by my ${floorName(geode.level)} for ${what}, for my houses.` : `Opening up the geode by my ${floorName(geode.level)}.`);
  setClosedOff(true);
  try {
    return await onErrand(() => visit(geode, g, g.inside!, way, own));
  } finally {
    setClosedOff(false);
  }
}

async function visit(geode: Known, g: Geode, inside: Set<string>, way: WayIn, own: Set<string>): Promise<ActionResult> {
  const had = new Map(TAKES.map((t) => [t as string, carried(t)]));
  const there = await backTo(way.from);
  if (!there.ok) {
    if (!wasStopped(there)) await note(geode, { off: gameDay() });
    return wasStopped(there) ? there : ok();
  }
  const cells = wayCells(way);
  let all: boolean | null = null;
  let lit = false;
  if (await openWay(way, cells)) {
    for (const c of cells) inside.add(c.toString());
    all = await take(g, inside, own, way);
    if (!isCommandCancelled()) {
      await takeDownScaffolding(false);
      await inThere(inside, way, () => pickupNearbyItems(bot, 6));
      lit = await lightUp(inside, way);
    }
  } else if (!isCommandCancelled()) await note(geode, { off: gameDay() });
  if (isCommandCancelled()) return fail("aborted", "stopped");
  const stays = lit && (await leaveOpen(geode, inside, way, cells, own));
  if (!stays && geode.door) await note(geode, { door: undefined });
  const closed = !stays && !isCommandCancelled() && (await closeWay(inside, way, cells));
  if (isCommandCancelled()) return fail("aborted", "stopped");
  const got = [...had].map(([name, n]) => `${carried(name) - n} ${name.replace(/_/g, " ")}`).join(", ");
  console.log(`Geode at ${g.middle}: got ${got}; ${stays ? "its way in stays open" : closed ? "closed off again" : "NOT closed off"}${all && wantedInAll() > 0 ? ", and that's all I can get now" : ""}.`);
  // (with all it wants, there may be more for later)
  if (all && wantedInAll() > 0) await note(geode, { done: true });
  // (closed off, it's tried again another day)
  if (!stays) await note(geode, { off: gameDay() });
  if (!stays && !closed) {
    return fail("not_ready", "the way into the geode by my mine is still open, and I couldn't close it off yet");
  }
  const some = [...had].some(([name, n]) => carried(name) > n);
  chatter(some ? `Out of the geode with ${got}.` : `The geode by my ${floorName(geode.level)} is ${stays ? "open now" : "closed off"}.`, "mining");
  return ok();
}

/**
 * Runs `fn` with its walks only through the geode's open inside, built only
 * a little way up: nothing else is even looked at, so its shell is safe
 * (picking up allows digging by what it's after), and what there's no way to
 * is known at once. With its way in open, a search would go on through its
 * whole mine.
 */
async function inThere<T>(inside: Set<string>, way: WayIn, fn: () => Promise<T>): Promise<T> {
  const open = (p: Pos): boolean => inside.has(at(p).toString());
  setStepRule("geode", (b) => open(b.position));
  try {
    return await diggingOnly(() => false, () => placingOnly((p) => p.y <= way.from.y + CLIMB && open(p), fn));
  } finally {
    setStepRule("geode", null);
  }
}

/** The way in dug, and in by it. */
async function openWay(way: WayIn, cells: Vec3[]): Promise<boolean> {
  for (const c of cells) {
    if (isCommandCancelled()) return false;
    const name = nameHere(c);
    if (name === null) return false;
    if (isOpen(name)) continue;
    if (!withinReach(c)) {
      const near = c.minus(way.way.scaled(2));
      if (!(await goTo(new pf.goals.GoalBlock(near.x, way.from.y, near.z), { timeoutMs: WALK_MS })).ok) return false;
    }
    if (!(await breakBlockAtResult(c.x, c.y, c.z)).ok) return false;
  }
  return (await diggingOnly(() => false, () => goTo(new pf.goals.GoalBlock(way.to.x, way.to.y, way.to.z), { timeoutMs: WALK_MS }))).ok;
}

/** Torches put up till no floor in there is dark. True when none is. */
async function lightUp(inside: Set<string>, way: WayIn): Promise<boolean> {
  const tried = new Set<string>();
  for (let n = 0; n < MORE_TORCHES && !isCommandCancelled() && carried("torch") > 0; n++) {
    const dark = darkFloor(inside, nameHere);
    const next = dark.filter((p) => !tried.has(p.toString())).sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position))[0];
    if (!next) return dark.length === 0;
    tried.add(next.toString());
    await inThere(inside, way, () => goTo(new pf.goals.GoalNear(next.x, next.y, next.z, 1), { timeoutMs: WALK_MS }));
    await placeWallTorch(bot.entity.position.floored());
  }
  return darkFloor(inside, nameHere).length === 0;
}

/** Out by its way in, through the open inside only (a plain walk takes the shell for rock to dig). True when it's out. */
async function walkOut(inside: Set<string>, way: WayIn): Promise<boolean> {
  const to = new Set([...inside, way.from.toString(), way.from.offset(0, 1, 0).toString()]);
  const out = await inThere(to, way, () => goTo(new pf.goals.GoalBlock(way.from.x, way.from.y, way.from.z)));
  if (isCommandCancelled()) return false;
  return out.ok || (await backTo(way.from)).ok;
}

/**
 * Out of it, and its way in stays open from now on: nothing of that is a plug
 * to put back any more. False when the geode isn't closed and dry now.
 */
async function leaveOpen(geode: Known, inside: Set<string>, way: WayIn, cells: Vec3[], own: Set<string>): Promise<boolean> {
  if (openSpace(cells, own, nameHere).end !== "closed" || !(await walkOut(inside, way))) return false;
  const door = cells.map(({ x, y, z }) => ({ x, y, z }));
  const isDoor = (p: Pos): boolean => door.some((c) => c.x === p.x && c.y === p.y && c.z === p.z);
  await note(geode, { door });
  kept = null;
  await patchMine((now) => ({ cavePlugs: now.cavePlugs.filter((p) => !isDoor(p)), seals: now.seals.filter((p) => !isDoor(p)) }));
  return true;
}

// What stays open, as it was when it was last looked at
let kept: { when: number; of: unknown; ways: Set<string> } | null = null;

/** The ways into its geodes that stay open: each as long as it's closed and dry in there (or out of sight). */
function waysIn(): Set<string> {
  const of = getMemory().geodes;
  if (kept && kept.of === of && Date.now() - kept.when < KEPT_MS) return kept.ways;
  const ways = new Set<string>();
  const rec = mineRecord();
  const doors = known().flatMap((k) => (k.door ? [k.door.map(at)] : []));
  const own = rec && doors.length > 0 ? ownCells(rec) : new Set<string>();
  for (const door of doors) if (openSpace(door, own, nameHere).end !== "open") for (const c of door) ways.add(c.toString());
  kept = { when: Date.now(), of, ways };
  return ways;
}
setWaysKept(waysIn);

/** The geode's first torch, on a wall beside it, if there's none in there yet. */
async function lightHere(g: Geode, inside: Set<string>): Promise<void> {
  if (carried("torch") === 0 || rareNear(g.middle, ACROSS, statesOf(["torch", "wall_torch"])).some((p) => inside.has(p.toString()))) return;
  await placeWallTorch(bot.entity.position.floored());
}

/** Takes what it wants that it can get at. True when there's no more to get now; false when something else ended it. */
async function take(g: Geode, inside: Set<string>, own: Set<string>, way: WayIn): Promise<boolean> {
  const until = Date.now() + VISIT_MS;
  const goOn = (): boolean => !isCommandCancelled() && bot.health >= LEAVE_UNDER && !bagNearlyFull() && Date.now() < until;
  const left = new Set<string>(); // taken, or not to be had
  const far = (p: Vec3): number => p.distanceTo(bot.entity.position);
  const wants = (p: Vec3): boolean => !left.has(p.toString()) && wanted(nameHere(p) ?? "") > 0 && safeToTake(p, inside, own, nameHere);
  // Never the block it stands on, nor the floor of its way out
  const floor = new Set([way.to, ...wayCells(way)].map((c) => c.offset(0, -1, 0).toString()));
  const under = (p: Vec3): boolean => floor.has(p.toString()) || (p.y < Math.floor(bot.entity.position.y) && Math.hypot(p.x + 0.5 - bot.entity.position.x, p.z + 0.5 - bot.entity.position.z) < 0.8);
  const byNearest = (): Vec3[] => g.blocks.filter((p) => !left.has(p.toString())).sort((a, b) => far(a) - far(b));
  const inReach = (): Vec3 | undefined =>
    byNearest().find((p) => {
      const block = withinReach(p) ? bot.blockAt(p) : null;
      return block !== null && !under(p) && wants(p) && reachableFromHere(block);
    });
  await lightHere(g, inside);
  let fails = 0;
  let since = 0;
  while (goOn() && wantedInAll() > 0) {
    const here = inReach();
    if (here) {
      const broken = await breakBlockAtResult(here.x, here.y, here.z);
      if (wasStopped(broken)) return false;
      left.add(here.toString());
      if (broken.ok) {
        inside.add(here.toString());
        fails = 0;
        if (++since >= PICK_UP_EVERY) {
          since = 0;
          await inThere(inside, way, () => pickupNearbyItems(bot, 5));
          await lightHere(g, inside);
        }
      }
      continue;
    }
    const next = fails < MOST_FAILS ? byNearest().find((p) => !floor.has(p.toString()) && wants(p) && beside(p).some((q) => inside.has(q.toString()))) : undefined;
    if (!next) return goOn();
    const walked = await inThere(inside, way, () => goTo(new pf.goals.GoalNear(next.x, next.y, next.z, 2), { timeoutMs: WALK_MS }));
    if (wasStopped(walked)) return false;
    if (!inReach()) {
      left.add(next.toString());
      fails++;
    }
    await breathe();
  }
  return goOn();
}

/** Back out by its way in, which is closed off from its tunnel (there's a dark place in there, or it isn't closed all round). True when it is. */
async function closeWay(inside: Set<string>, way: WayIn, cells: Vec3[]): Promise<boolean> {
  const door = cells.slice(0, 2);
  const shut = (): boolean => door.every((c) => !isOpen(nameHere(c) ?? "air"));
  for (let go = 0; go < CLOSE_TRIES && !isCommandCancelled() && !shut(); go++) {
    if (!(await walkOut(inside, way))) continue;
    const rec = mineRecord();
    const own = rec ? ownCells(rec) : new Set<string>();
    const put: Pos[] = [];
    for (const c of [...door].reverse()) {
      if (isCommandCancelled()) return false;
      if (isOpen(nameHere(c) ?? "air") && (await ensureBlock(c, (p) => own.has(p.toString()), ["cobblestone", "cobbled_deepslate", "dirt"]))) put.push({ x: c.x, y: c.y, z: c.z });
    }
    if (put.length > 0) await patchMine((now) => ({ cavePlugs: [...now.cavePlugs.filter((p) => !put.some((q) => q.x === p.x && q.y === p.y && q.z === p.z)), ...put] }));
  }
  // And anything else of its tunnel open there (a hole over the way in)
  if (shut() && !isCommandCancelled()) await sealTunnelCaves((c) => c.distanceTo(way.from) <= 3);
  return shut();
}
