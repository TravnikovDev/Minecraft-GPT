// Path: src/skills/roadGrade.ts
// Roads graded like real ones (pure). A road has a height of its own at each
// cell of its middle, the same right across it, and never more than a block
// up or down from one cell to the next (a slab on the lower one). The land
// is cut down to it where it's higher and filled up to it where it's lower,
// never more than MAX_CUT or MAX_FILL anywhere on its width. Paved at the
// height of the ground under each of its cells, as before, a road on wavy
// land had its lanes at different heights side by side, ran into steps, and
// often found no way at all.
//
// `planRoad` works out the way and its heights together, the way over the
// land from above (cells and heights at once: a search over x, z and the
// road's height); `gradeAlong` gives heights to a way already laid.

export type XZ = { x: number; z: number };

/** The land as a road is worked out over it: its height, and what a cell costs (Infinity: never). */
export type Land = { top: (x: number, z: number) => number | null; cost: (x: number, z: number) => number; why?: (x: number, z: number) => string };

/** At most this many blocks cut out of the land under a road, or filled in. */
export const MAX_CUT = 2;
export const MAX_FILL = 2;
// A block up or down costs this much along the way, a block cut or filled this much
const UP_DOWN = 3;
const EARTH = 1;
// The search gives up after this many states looked at
const MOST_LOOKED = 250_000;

/** The cells across a road at a cell its way goes through in direction (dx, dz): its middle first. Pure. */
export function lanesAt(at: XZ, dx: number, dz: number, width: number): XZ[] {
  const side = { x: -Math.sign(dz), z: Math.sign(dx) };
  const offs = width >= 3 ? [0, -1, 1] : width === 2 ? [0, 1] : [0];
  return offs.map((o) => ({ x: at.x + side.x * o, z: at.z + side.z * o }));
}

/**
 * Every cell a road covers at its middle's cell `i`: across it the way it
 * comes in and the way it goes on (on a turn both, so the corner is whole).
 * Pure.
 */
export function roadLanes(cells: XZ[], i: number, width: number): XZ[] {
  const c = cells[i]!;
  const dirs: Array<[number, number]> = [];
  const prev = cells[i - 1];
  const next = cells[i + 1];
  if (prev) dirs.push([Math.sign(c.x - prev.x), Math.sign(c.z - prev.z)]);
  if (next) dirs.push([Math.sign(next.x - c.x), Math.sign(next.z - c.z)]);
  if (dirs.length === 0) dirs.push([1, 0]);
  const out = new Map<string, XZ>();
  for (const [dx, dz] of dirs) for (const l of lanesAt(c, dx, dz, width)) out.set(`${l.x},${l.z}`, l);
  return [...out.values()];
}

/**
 * What a road cell of height `h` costs over lanes `lanes`: the earth moved,
 * or Infinity where a lane can't be (no land, never there, too far to cut
 * or fill). Pure over `land`.
 */
function laneCost(land: Land, lanes: XZ[], h: number): number {
  let moved = 0;
  for (const c of lanes) {
    const g = land.top(c.x, c.z);
    if (g === null || !Number.isFinite(land.cost(c.x, c.z))) return Infinity;
    const dev = h - g;
    if (dev > MAX_FILL || -dev > MAX_CUT) return Infinity;
    moved += Math.abs(dev);
  }
  return EARTH * moved;
}

/**
 * The cheapest graded road over `land` from `from` (at the land's height
 * there) to a cell `to` says is the end, reached at its land's height give
 * or take a block: its middle's cells, and the road's height at each. Null
 * with no way. Pure.
 */
// The search gives everything else a turn this often (cells looked at): worked
// out in one go, it froze the bot for 7 s
const TURN_EVERY = 1_500;

export async function planRoad(
  land: Land,
  from: XZ,
  to: (p: XZ) => boolean,
  aim: XZ,
  width: number,
  breathe: () => Promise<void> = async () => {},
  // Says why there was no way (how far it got, and what stopped it there)
  report: (why: string) => void = () => {},
): Promise<{ cells: XZ[]; heights: number[] } | null> {
  const h0 = land.top(from.x, from.z);
  if (h0 === null) {
    report(`no land known at the start ${from.x}, ${from.z}`);
    return null;
  }
  let closest = { x: from.x, z: from.z, d: Math.abs(from.x - aim.x) + Math.abs(from.z - aim.z) };
  const key = (x: number, z: number, h: number): string => `${x},${z},${h}`;
  // (`lev`: it came to this cell level: only from such a cell may it turn,
  // and only on at its height, or the corner's lanes would need two heights)
  type Node = { x: number; z: number; h: number; dx: number; dz: number; lev: boolean };
  const dist = new Map<string, number>([[key(from.x, from.z, h0), 0]]);
  const back = new Map<string, Node>();
  const nodes = new Map<string, Node>([[key(from.x, from.z, h0), { x: from.x, z: from.z, h: h0, dx: 0, dz: 0, lev: true }]]);
  const est = (x: number, z: number): number => Math.abs(x - aim.x) + Math.abs(z - aim.z);
  const heap: Array<[number, string]> = [[est(from.x, from.z), key(from.x, from.z, h0)]];
  const push = (e: [number, string]): void => {
    heap.push(e);
    for (let i = heap.length - 1; i > 0; ) {
      const j = (i - 1) >> 1;
      if (heap[j]![0] <= heap[i]![0]) break;
      [heap[i], heap[j]] = [heap[j]!, heap[i]!];
      i = j;
    }
  };
  const pop = (): [number, string] => {
    const top = heap[0]!;
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      for (let i = 0; ; ) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && heap[l]![0] < heap[m]![0]) m = l;
        if (r < heap.length && heap[r]![0] < heap[m]![0]) m = r;
        if (m === i) break;
        [heap[i], heap[m]] = [heap[m]!, heap[i]!];
        i = m;
      }
    }
    return top;
  };
  const done = new Set<string>();
  let looked = 0;
  while (heap.length > 0 && looked++ < MOST_LOOKED) {
    if (looked % TURN_EVERY === 0) await breathe();
    const [, k] = pop();
    if (done.has(k)) continue;
    done.add(k);
    const n = nodes.get(k)!;
    const g = dist.get(k)!;
    const near = Math.abs(n.x - aim.x) + Math.abs(n.z - aim.z);
    if (near < closest.d) closest = { x: n.x, z: n.z, d: near };
    const ground = land.top(n.x, n.z);
    if (k !== key(from.x, from.z, h0) && to(n) && ground !== null && Math.abs(n.h - ground) <= 1) {
      const cells: XZ[] = [];
      const heights: number[] = [];
      for (let c: Node | undefined = n; c; c = back.get(key(c.x, c.z, c.h))) {
        cells.push({ x: c.x, z: c.z });
        heights.push(c.h);
      }
      return { cells: cells.reverse(), heights: heights.reverse() };
    }
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      // (never straight back the way it came)
      if (dx === -n.dx && dz === -n.dz) continue;
      const nx = n.x + dx;
      const nz = n.z + dz;
      const step = land.cost(nx, nz);
      if (!Number.isFinite(step)) continue;
      const turn = (n.dx !== 0 || n.dz !== 0) && (dx !== n.dx || dz !== n.dz);
      if (turn && !n.lev) continue;
      // A turn: the corner's lanes the new way too, at its height
      const corner = turn ? laneCost(land, lanesAt(n, dx, dz, width), n.h) : 0;
      if (!Number.isFinite(corner)) continue;
      for (const nh of turn ? [n.h] : [n.h - 1, n.h, n.h + 1]) {
        const moved = laneCost(land, lanesAt({ x: nx, z: nz }, dx, dz, width), nh);
        if (!Number.isFinite(moved)) continue;
        const nk = key(nx, nz, nh);
        if (done.has(nk)) continue;
        const ng = g + step + UP_DOWN * Math.abs(nh - n.h) + moved + corner;
        if (ng >= (dist.get(nk) ?? Infinity)) continue;
        dist.set(nk, ng);
        back.set(nk, n);
        nodes.set(nk, { x: nx, z: nz, h: nh, dx, dz, lev: nh === n.h });
        push([ng + est(nx, nz), nk]);
      }
    }
  }
  // Nothing found: where it got to, and what the cells round there are
  const round: string[] = [];
  for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
    const x = closest.x + dx;
    const z = closest.z + dz;
    round.push(`${x},${z}: ${land.why?.(x, z) ?? `land ${land.top(x, z) ?? "unknown"}, cost ${land.cost(x, z)}`}`);
  }
  report(`looked at ${looked} states, started at height ${h0}, got to ${closest.x}, ${closest.z} (${closest.d} off its end); there: ${round.join("; ")}`);
  return null;
}

/**
 * Heights for a road whose way is already laid (`cells`, its middle): a
 * block up or down at most from one to the next, as little earth moved as
 * can be (dynamic programming over each cell's heights near its land).
 * Cells with no land known keep the height before them. Pure.
 */
export function gradeAlong(cells: XZ[], width: number, top: (x: number, z: number) => number | null): number[] {
  if (cells.length === 0) return [];
  const lanes = cells.map((_, i) => roadLanes(cells, i, width));
  const grounds = lanes.map((ls) => ls.map((c) => top(c.x, c.z)).filter((g): g is number => g !== null));
  // Each cell's heights to choose from: round its land, a few either way
  const SPREAD = Math.max(MAX_CUT, MAX_FILL) + 2;
  const mid = (gs: number[], fallback: number): number => (gs.length === 0 ? fallback : gs.slice().sort((a, b) => a - b)[gs.length >> 1]!);
  let fallback = mid(grounds.find((gs) => gs.length > 0) ?? [], 64);
  const choices: number[][] = grounds.map((gs) => {
    const m = mid(gs, fallback);
    fallback = m;
    const out: number[] = [];
    for (let h = m - SPREAD; h <= m + SPREAD; h++) out.push(h);
    return out;
  });
  const moved = (i: number, h: number): number => grounds[i]!.reduce((n, g) => n + Math.abs(h - g), 0);
  // A turn is level with the cells either side of it (its corner's lanes reach them)
  const turnAt = (i: number): boolean => {
    const p = cells[i - 1];
    const n = cells[i + 1];
    return p !== undefined && n !== undefined && (Math.sign(cells[i]!.x - p.x) !== Math.sign(n.x - cells[i]!.x) || Math.sign(cells[i]!.z - p.z) !== Math.sign(n.z - cells[i]!.z));
  };
  const most = (i: number): number => (turnAt(i) || turnAt(i - 1) ? 0 : 1);
  // best[i][j]: the least earth moved up to cell i with height choices[i][j]
  const best: number[][] = [choices[0]!.map((h) => moved(0, h))];
  const from: number[][] = [choices[0]!.map(() => -1)];
  for (let i = 1; i < cells.length; i++) {
    const row: number[] = [];
    const via: number[] = [];
    for (const h of choices[i]!) {
      let b = Infinity;
      let bj = -1;
      choices[i - 1]!.forEach((ph, j) => {
        if (Math.abs(ph - h) > most(i)) return;
        const c = best[i - 1]![j]! + UP_DOWN * Math.abs(ph - h);
        if (c < b) {
          b = c;
          bj = j;
        }
      });
      row.push(b + moved(i, h));
      via.push(bj);
    }
    // No height reachable from the cell before (its land jumps): the nearest one to it
    if (row.every((c) => !Number.isFinite(c))) {
      const prev = choices[i - 1]!;
      const pj = best[i - 1]!.indexOf(Math.min(...best[i - 1]!));
      const ph = prev[pj]!;
      choices[i] = most(i) === 0 ? [ph] : [ph - 1, ph, ph + 1];
      best.push(choices[i]!.map((h) => best[i - 1]![pj]! + UP_DOWN * Math.abs(h - ph) + moved(i, h)));
      from.push(choices[i]!.map(() => pj));
      continue;
    }
    best.push(row);
    from.push(via);
  }
  const last = best[cells.length - 1]!;
  let j = last.indexOf(Math.min(...last));
  const heights: number[] = new Array(cells.length);
  for (let i = cells.length - 1; i >= 0; i--) {
    heights[i] = choices[i]![j]!;
    j = from[i]![j]!;
  }
  return heights;
}
