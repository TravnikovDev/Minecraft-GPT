// Path: src/skills/endgame/lavaWay.ts
// Where it can get lava safely from its mine, and where it can turn it to
// obsidian: worked out before anything is dug, pure over the blocks.
// - To the lava: a way of its own from one of its tunnels, level or a step
//   down at a time, then straight on over the lava, with a layer of rock
//   between. Everything round it is solid rock: no cave, no water, no lava.
// - The lava is taken through a hole in the floor beside it (`Hole`), at the
//   bottom of an opening one block high: nothing can walk or fall in there,
//   and lava never rises.
// - Obsidian is made in a niche of its own (`Niche`): two holes side by side
//   in its floor, in rock all round. Water stays in the one at the back; the
//   lava poured into the other turns to obsidian at once and never flows.

import { Vec3 } from "vec3";
import { breathe } from "../../core/chunks";

type Pos = { x: number; y: number; z: number };
/** What's there, by name; null: not loaded. */
export type NameAt = (p: Pos) => string | null;
export type Blocks = {
  nameAt: NameAt;
  /** A lava source (lava that flows gives nothing). */
  source: (p: Pos) => boolean;
  /** Its mine's own cells (Vec3 strings), and those of its tunnels. */
  own: Set<string>;
  tunnels: Vec3[];
  /** Rock it may dig. */
  mayDig: (p: Pos) => boolean;
};

/** An opening beside `stand`, one block high (`window`), over the hole in its floor (`floor`) with lava under it. */
export type Hole = { stand: Vec3; window: Vec3; floor: Vec3; lava: Vec3; sources: number };
/** One column of a way: the cell to stand in, and what's dug of it from the top down. */
export type Column = { feet: Vec3; cells: Vec3[] };
/** From a tunnel's cell `from`, column by column; `holes`: where it takes lava. */
export type LavaWay = { from: Vec3; columns: Column[]; holes: Hole[]; sources: number };
/** One block into the rock from a tunnel's cell `from`, to stand in; then the hole for lava, and the one for water. */
export type Niche = { from: Vec3; way: Vec3; stand: Vec3; lava: Vec3; water: Vec3 };

const OPEN = /^(cave_|void_)?air$|torch$/;
const LIQUID = /^(water|lava|bubble_column)$/;
const FALLS = /(^|_)(sand|gravel|concrete_powder)$|^suspicious_/;
export const WAYS = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];
const SIX = [...WAYS, new Vec3(0, 1, 0), new Vec3(0, -1, 0)];
const UP = new Vec3(0, 1, 0);

// The lowest it stands (its floor is as low as its mine's lowest may be)
const LOWEST = -53;
// How far it goes along over the lava, and what's counted on from one hole
const MOST_RUN = 10;
const MOST_A_HOLE = 3;
// How far off its tunnels it goes for lava, how many columns a way has at
// most, and how many places one is looked for through
const MOST_OFF = 80;
const MOST_COLUMNS = 72;
const MOST_PLACES = 40_000;
// Of all the places over lava, how many (this far apart) a way to is looked for
const RUNS = 8;
const APART = 8;

const rock = (b: Blocks, p: Pos): boolean => {
  const name = b.nameAt(p);
  return name !== null && !OPEN.test(name) && !LIQUID.test(name) && !FALLS.test(name) && !b.own.has(new Vec3(p.x, p.y, p.z).toString());
};

/** True when all that's round `c` is rock, but for the cells in `besides`. */
export const closedIn = (b: Blocks, c: Vec3, besides: Set<string>): boolean => SIX.every((d) => besides.has(c.plus(d).toString()) || rock(b, c.plus(d)));

const column = (feet: Vec3, high: number): Column => ({ feet, cells: Array.from({ length: high }, (_, i) => feet.offset(0, high - 1 - i, 0)) });

/** True when a column can be dug: rock it may dig, over solid ground, with nothing open or wet by it but `besides`. */
const canBe = (b: Blocks, c: Column, besides: Set<string>): boolean => {
  const mine = new Set([...besides, ...c.cells.map(String)]);
  return rock(b, c.feet.minus(UP)) && c.cells.every((q) => b.mayDig(q) && rock(b, q) && closedIn(b, q, mine));
};

/** The lava a hole reaches: right under it, on ahead of that, and a block deeper. */
export const inReach = (h: Pick<Hole, "stand" | "window" | "lava">): Vec3[] => [h.lava, h.lava.minus(UP)].flatMap((c) => [c, c.plus(h.window).minus(h.stand)]);

/** The hole beside `stand` on `side`, if there's lava to take there and it's safe to. */
function holeAt(b: Blocks, stand: Vec3, side: Vec3): Hole | null {
  const window = stand.plus(side);
  const floor = window.minus(UP);
  const lava = floor.minus(UP);
  if (!b.source(lava) || !b.mayDig(window) || !b.mayDig(floor)) return null;
  if (!closedIn(b, window, new Set([stand, floor].map(String))) || !closedIn(b, floor, new Set([window, lava].map(String)))) return null;
  return { stand, window, floor, lava, sources: Math.min(MOST_A_HOLE, inReach({ stand, window, lava }).filter(b.source).length) };
}

type Run = { cells: Vec3[]; way: Vec3; sources: number };

/** The holes beside these cells, none of them where it dug. */
function holesBy(b: Blocks, cells: Vec3[], dug: Set<string>): Hole[] {
  const out: Hole[] = [];
  const taken = new Set<string>();
  for (const stand of cells) {
    for (const side of WAYS) {
      const hole = holeAt(b, stand, side);
      if (!hole) continue;
      const its = [hole.window, hole.floor, hole.lava].map(String);
      // (nor beside what it dug elsewhere, or on another hole)
      const free = [hole.window, hole.floor].every((c) => SIX.every((d) => !dug.has(c.plus(d).toString()) || (c.equals(hole.window) && c.plus(d).equals(stand))));
      if (!free || its.some((c) => dug.has(c) || taken.has(c))) continue;
      for (const c of its) taken.add(c);
      out.push(hole);
    }
  }
  return out;
}

/** Straight stretches over the lava, each from its first cell on: the ones that give the most, up to `wanted`, first, then the nearest. */
async function runsOver(b: Blocks, lava: Pos[], wanted: number): Promise<Run[]> {
  const stands = new Set<string>();
  const at: Vec3[] = [];
  for (let i = 0; i < lava.length; i++) {
    if (i % 500 === 499) await breathe();
    const p = new Vec3(lava[i]!.x, lava[i]!.y, lava[i]!.z);
    if (p.y + 2 < LOWEST || !rock(b, p.plus(UP)) || !rock(b, p.offset(0, 2, 0))) continue;
    for (const side of WAYS) {
      const stand = p.plus(side).offset(0, 2, 0);
      if (stands.has(stand.toString())) continue;
      stands.add(stand.toString());
      at.push(stand);
    }
  }
  // Its tunnels, roughly
  const rough = [...new Map(b.tunnels.map((t) => [`${t.x >> 3},${t.y >> 3},${t.z >> 3}`, t])).values()];
  const off = (p: Vec3): number => rough.reduce((n, t) => (t.y + 1 < p.y ? n : Math.min(n, Math.abs(t.x - p.x) + Math.abs(t.y - p.y) + Math.abs(t.z - p.z))), Infinity);
  const runs: (Run & { off: number })[] = [];
  for (let i = 0; i < at.length; i++) {
    if (i % 20 === 19) await breathe();
    const first = at[i]!;
    const far = off(first);
    if (far > MOST_OFF) continue;
    for (const way of WAYS) {
      const cells: Vec3[] = [];
      const open = new Set<string>();
      for (let k = 0; k < MOST_RUN; k++) {
        const next = column(first.plus(way.scaled(k)), 2);
        if (!canBe(b, next, open)) break;
        cells.push(next.feet);
        for (const c of next.cells) open.add(c.toString());
      }
      // As short as gives as much
      const holes = holesBy(b, cells, open);
      let sources = 0;
      let length = 0;
      for (let k = 0; k < cells.length && sources < wanted; k++) {
        const more = holes.filter((h) => h.stand.equals(cells[k]!)).reduce((n, h) => n + h.sources, 0);
        sources += more;
        if (more > 0) length = k + 1;
      }
      if (sources > 0) runs.push({ cells: cells.slice(0, length), way, sources: Math.min(wanted, sources), off: far });
    }
  }
  runs.sort((p, q) => q.sources - p.sources || p.off + 2 * p.cells.length - (q.off + 2 * q.cells.length));
  const out: Run[] = [];
  for (const run of runs) {
    if (out.length >= RUNS) break;
    if (out.every((o) => o.cells[0]!.distanceTo(run.cells[0]!) >= APART)) out.push(run);
  }
  return out;
}

/**
 * The way from its nearest tunnel to the start of a run, looked for from
 * there back up; null: none. In order from the tunnel, the run's own cells left out.
 */
async function wayBackUp(b: Blocks, run: Run, starts: Set<string>): Promise<{ from: Vec3; columns: Column[] } | null> {
  const first = run.cells[0]!;
  const nearest = b.tunnels.filter((t) => t.y >= first.y).sort((p, q) => p.manhattanDistanceTo(first) - q.manhattanDistanceTo(first))[0];
  if (!nearest) return null;
  const runs = new Set(run.cells.flatMap((c) => [c, c.plus(UP)]).map(String));
  type Place = { feet: Vec3; next: Place | null; cost: number; length: number; apart: boolean };
  const open: Place[][] = [];
  const put = (p: Place): void => void (open[Math.floor(p.cost + 2 * p.feet.manhattanDistanceTo(nearest))] ??= []).push(p);
  const seen = new Set<string>();
  put({ feet: first, next: null, cost: 0, length: 0, apart: true });
  for (let f = 0, looked = 0; f < open.length && looked < MOST_PLACES; ) {
    const here = open[f]?.pop();
    if (!here) {
      f++;
      continue;
    }
    if (seen.has(here.feet.toString())) continue;
    seen.add(here.feet.toString());
    if (++looked % 100 === 0) await breathe();
    if (here.length >= MOST_COLUMNS) continue;
    // Out into its tunnel from here: what's by it of that may be open
    const ahead = here.next ? [here.next.feet, here.next.feet.plus(UP)] : [];
    for (const way of WAYS) {
      for (const up of [0, 1]) {
        const from = here.feet.plus(way).offset(0, up, 0);
        if (!starts.has(from.toString())) continue;
        const last = column(here.feet, 2 + up);
        if (!canBe(b, last, new Set([...ahead, from, from.plus(UP)].map(String)))) continue;
        const columns = [last];
        for (let p = here, q = here.next; q; p = q, q = q.next) columns.push(column(q.feet, p.feet.y > q.feet.y ? 3 : 2));
        return { from, columns };
      }
    }
    if (here.next && !here.apart) continue; // too near its tunnel to go on through
    for (const way of WAYS) {
      for (const up of [0, 1]) {
        const before = here.feet.plus(way).offset(0, up, 0);
        if (seen.has(before.toString()) || runs.has(before.toString())) continue;
        const over = here.feet.offset(0, 2, 0);
        if (up === 1 && !(b.mayDig(over) && rock(b, over) && closedIn(b, over, new Set([here.feet.plus(UP), before.plus(UP)].map(String))))) continue;
        const its = column(before, 2);
        const beside = new Set([here.feet, here.feet.plus(UP), over].map(String));
        const apart = canBe(b, its, beside);
        // (by its tunnel, it can only be the last one, going straight into it)
        if (!apart && !WAYS.some((w) => [0, 1].some((y) => starts.has(before.plus(w).offset(0, y, 0).toString())))) continue;
        put({ feet: before, next: here, cost: here.cost + 2 + up, length: here.length + 1, apart });
      }
    }
  }
  return null;
}

/** True when all of a way can be dug as it is: nothing of it opens another part of it, or anything else. */
export function safe(b: Blocks, from: Vec3, columns: Column[]): boolean {
  const mine = new Set([...columns.flatMap((c) => c.cells), from, from.plus(UP), from.offset(0, 2, 0)].map(String));
  return columns.every((c) => !mine.has(c.feet.minus(UP).toString()) && rock(b, c.feet.minus(UP)) && c.cells.every((q) => b.mayDig(q) && rock(b, q) && closedIn(b, q, mine)));
}

/**
 * The best way to lava among these sources (`lava`): the most it gives, up
 * to `wanted`, then the shortest. Null: there's none. With turns for
 * everything else in between.
 */
export async function wayToLava(blocks: Blocks, lava: Pos[], wanted: number): Promise<LavaWay | null> {
  const names = new Map<string, string | null>();
  const nameAt: NameAt = (p) => {
    const key = `${p.x},${p.y},${p.z}`;
    let name = names.get(key);
    if (name === undefined) names.set(key, (name = blocks.nameAt(p)));
    return name;
  };
  const b = { ...blocks, nameAt };
  const starts = new Set(b.tunnels.filter((t) => b.own.has(t.plus(UP).toString()) && rock(b, t.minus(UP))).map(String));
  let best: LavaWay | null = null;
  const size = (w: LavaWay): number => w.columns.reduce((n, c) => n + c.cells.length, 0);
  for (const run of await runsOver(b, lava, wanted)) {
    if (best && (best.sources >= wanted || best.sources > run.sources)) break;
    const up = await wayBackUp(b, run, starts);
    if (!up) continue;
    const columns = [...up.columns, ...run.cells.slice(1).map((c) => column(c, 2))];
    if (!safe(b, up.from, columns)) continue;
    const dug = new Set([...columns.flatMap((c) => c.cells), up.from, up.from.plus(UP)].map(String));
    const holes = holesBy(b, run.cells, dug);
    const found = { from: up.from, columns, holes, sources: Math.min(wanted, holes.reduce((n, h) => n + h.sources, 0)) };
    if (found.sources > 0 && (!best || found.sources > best.sources || (found.sources === best.sources && size(found) < size(best)))) best = found;
  }
  return best;
}

/** The niche nearest to `near`, off one of its tunnels; null: nowhere. */
export function nicheFor(b: Blocks, near: Vec3): Niche | null {
  for (const from of [...b.tunnels].sort((p, q) => p.distanceTo(near) - q.distanceTo(near))) {
    if (!b.own.has(from.plus(UP).toString()) || !rock(b, from.minus(UP))) continue;
    for (const way of WAYS) {
      const n = { from, way, stand: from.plus(way), lava: from.plus(way.scaled(2)).minus(UP), water: from.plus(way.scaled(3)).minus(UP) };
      const cells = nicheCells(n);
      const mine = new Set([...cells, from, from.plus(UP)].map(String));
      if (rock(b, n.stand.minus(UP)) && cells.every((c) => b.mayDig(c) && !b.own.has(c.toString()) && closedIn(b, c, mine))) return n;
    }
  }
  return null;
}

/** What's dug of a niche, in order. */
export const nicheCells = (n: Niche): Vec3[] => [n.stand.plus(UP), n.stand, ...[n.lava, n.water].flatMap((c) => [c.offset(0, 2, 0), c.plus(UP)]), n.lava, n.water];

const FLUID_TOP = 0.88;
const STEP = 0.02;

/**
 * What a look from `eyes` towards `to` comes to first, up to `far` off: the
 * cell, and from which side (`into`: the cell before it). With `fluid`, a
 * fluid it picks out counts as well as blocks (a bucket takes only sources).
 */
export function looksAt(eyes: Vec3, to: Vec3, far: number, nameAt: NameAt, fluid: (p: Pos) => boolean = () => false): { cell: Vec3; before: Vec3 } | null {
  const way = to.minus(eyes).normalize();
  let before = eyes.floored();
  for (let d = 0; d <= far; d += STEP) {
    const at = eyes.plus(way.scaled(d));
    const cell = at.floored();
    const name = nameAt(cell);
    if (name === null) return null;
    if (LIQUID.test(name) ? fluid(cell) && at.y - cell.y <= FLUID_TOP : !OPEN.test(name)) return { cell, before };
    if (!cell.equals(before)) before = cell;
  }
  return null;
}

const SPREAD = [-0.06, 0, 0.06];
const ACROSS = [0.5, 0.35, 0.65, 0.2, 0.8];

/**
 * Where to look from `eyes` so it comes to one of `cells` first, and still
 * does when it's a little off; null: nowhere. `ok`: whether what it comes to is right.
 */
export function aimAt(eyes: Vec3, cells: Vec3[], height: number, far: number, look: (to: Vec3) => ReturnType<typeof looksAt>, right: (hit: NonNullable<ReturnType<typeof looksAt>>) => boolean): Vec3 | null {
  for (const cell of cells) {
    for (const dx of ACROSS) {
      for (const dz of ACROSS) {
        const to = cell.offset(dx, height, dz);
        if (eyes.distanceTo(to) > far) continue;
        const sure = SPREAD.every((x) => SPREAD.every((z) => {
          const hit = look(to.offset(x, 0, z));
          return hit !== null && right(hit);
        }));
        if (sure) return to;
      }
    }
  }
  return null;
}

// --- Peek holes ------------------------------------------------------------------------
// Most lava by its mine lies open, at the bottom of the caves its tunnels
// were closed off from, with air over it: no rock to stand on over it. From
// a cell of its tunnel it opens a block or two of rock and takes the lava
// below through them with its bucket, as players do from a cave's edge; then
// it closes them again.

/** From `stand` (a cell of its tunnel), the cells it opens (nearest first) to take these lava sources. */
export type Peek = { stand: Vec3; opened: Vec3[]; lava: Vec3[] };

// At most this many blocks opened for a peek
const MOST_OPENED = 2;
// A bucket's reach from its eyes, and where it aims on a source
const PEEK_REACH = 4.4;
const EYES_UP = 1.62;
const AIM_UP = 0.8;
// Where it aims across a source's top
const ON_TOP = [0.5, 0.25, 0.75, 0.1, 0.9];

/**
 * True when these cells can be opened from `stand`: rock it may dig, with
 * nothing that falls over them, and no water or lava beside or over any of
 * them (what's under one never rises into it).
 */
export function peekSafe(b: Blocks, opened: Vec3[], stand: Vec3): boolean {
  const its = new Set([...opened, stand, stand.plus(UP)].map(String));
  return opened.every((c) => {
    if (!b.mayDig(c) || !rock(b, c)) return false;
    const over = c.plus(UP);
    if (!its.has(over.toString()) && FALLS.test(b.nameAt(over) ?? "")) return false;
    return SIX.every((d) => {
      const n = c.plus(d);
      if (d.y < 0 || its.has(n.toString())) return true;
      const name = b.nameAt(n);
      return name !== null && !LIQUID.test(name);
    });
  });
}

/** The cells a look from `eyes` to `to` goes through that aren't open, before it comes to the lava at `lava`; null: it comes to other water or lava, or what isn't loaded. */
function rockAlong(b: Blocks, eyes: Vec3, to: Vec3, lava: Vec3): Vec3[] | null {
  const far = eyes.distanceTo(to);
  const way = to.minus(eyes).scaled(1 / far);
  const out: Vec3[] = [];
  let last = "";
  for (let d = 0; d <= far + 0.1; d += STEP) {
    const at = eyes.plus(way.scaled(d));
    const cell = at.floored();
    const name = b.nameAt(cell);
    if (name === null) return null;
    // (a fluid only from its top down: a look goes over it above that)
    if (LIQUID.test(name) && at.y - cell.y > FLUID_TOP) continue;
    if (cell.equals(lava)) return out;
    const key = cell.toString();
    if (key === last) continue;
    last = key;
    if (OPEN.test(name) || (b.own.has(key) && !LIQUID.test(name))) continue;
    if (LIQUID.test(name)) return null;
    out.push(cell);
  }
  return null;
}

/** The cells to open from `stand` for the lava at `lava`, with a look through them that still comes to it a little off; null: none. */
function peekFrom(b: Blocks, stand: Vec3, lava: Vec3): Vec3[] | null {
  const eyes = stand.offset(0.5, EYES_UP, 0.5);
  for (const dx of ON_TOP) {
    for (const dz of ON_TOP) {
      const to = lava.offset(dx, AIM_UP, dz);
      if (eyes.distanceTo(to) > PEEK_REACH) continue;
      const opened = rockAlong(b, eyes, to, lava);
      if (!opened || opened.length > MOST_OPENED || !peekSafe(b, opened, stand)) continue;
      const gone = new Set(opened.map(String));
      const view: NameAt = (p) => (gone.has(`(${p.x}, ${p.y}, ${p.z})`) ? "air" : b.nameAt(p));
      const aim = aimAt(eyes, [lava], AIM_UP, PEEK_REACH, (t) => looksAt(eyes, t, PEEK_REACH + 0.5, view, b.source), (hit) => hit.cell.equals(lava));
      if (aim) return opened;
    }
  }
  return null;
}

/**
 * Peek holes from its tunnels to these lava sources (`lava`), enough for
 * `wanted` buckets if there are: the ones that give the most first, those
 * that open the least next; no source counted twice. Each source is lower
 * than its feet, so nothing can flow to where it stands.
 */
export async function peeksInto(blocks: Blocks, lava: Pos[], wanted: number): Promise<Peek[]> {
  const names = new Map<string, string | null>();
  const nameAt: NameAt = (p) => {
    const key = `${p.x},${p.y},${p.z}`;
    let name = names.get(key);
    if (name === undefined) names.set(key, (name = blocks.nameAt(p)));
    return name;
  };
  const b = { ...blocks, nameAt };
  const box = (x: number, y: number, z: number): string => `${x >> 2},${y >> 2},${z >> 2}`;
  const stands = new Map<string, Vec3[]>();
  for (const t of b.tunnels) {
    if (!b.own.has(t.plus(UP).toString()) || !rock(b, t.minus(UP))) continue;
    const k = box(t.x, t.y, t.z);
    (stands.get(k) ?? stands.set(k, []).get(k)!).push(t);
  }
  const peeks = new Map<string, Peek>();
  for (let i = 0; i < lava.length; i++) {
    if (i % 100 === 99) await breathe();
    const l = new Vec3(lava[i]!.x, lava[i]!.y, lava[i]!.z);
    if (!b.source(l)) continue;
    for (let gx = -2; gx <= 2; gx++) {
      for (let gy = 0; gy <= 2; gy++) {
        for (let gz = -2; gz <= 2; gz++) {
          for (const s of stands.get(box(l.x + 4 * gx, l.y + 4 * gy, l.z + 4 * gz)) ?? []) {
            if (s.y <= l.y || s.offset(0.5, EYES_UP, 0.5).distanceTo(l.offset(0.5, AIM_UP, 0.5)) > PEEK_REACH + 0.6) continue;
            const opened = peekFrom(b, s, l);
            if (!opened) continue;
            const key = `${s}|${opened.join(";")}`;
            const peek = peeks.get(key) ?? peeks.set(key, { stand: s, opened, lava: [] }).get(key)!;
            peek.lava.push(l);
          }
        }
      }
    }
  }
  const all = [...peeks.values()].sort((p, q) => q.lava.length - p.lava.length || p.opened.length - q.opened.length);
  const out: Peek[] = [];
  const taken = new Set<string>();
  let got = 0;
  for (const p of all) {
    if (got >= wanted) break;
    const fresh = p.lava.filter((l) => !taken.has(l.toString()));
    if (fresh.length === 0) continue;
    for (const l of fresh) taken.add(l.toString());
    out.push({ ...p, lava: fresh });
    got += fresh.length;
  }
  return out;
}
