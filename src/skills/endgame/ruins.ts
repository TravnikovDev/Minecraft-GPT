// Path: src/skills/endgame/ruins.ts
// Ruined portals in the overworld: obsidian standing in the open, and a chest.
// - The game puts one in each square of GRID chunks, in its first SPREAD
//   chunks each way: only those parts are searched, a tile at a time. A tile
//   is searched once all of its chunks have been seen; a square is done once
//   its portal is found.
// - What gives one away is the netherrack round it: the overworld has none
//   anywhere else.
// What it has searched and found is kept in world memory.

import { Vec3 } from "vec3";
import { bot } from "../../core/body";
import { isCommandCancelled } from "../../core/commandContext";
import { openToSky } from "../surfaceOres";
import { endgame, noteEndgame } from "./state";

type XZ = { x: number; z: number };
/** A ruined portal it found. `open`: out in the daylight, not buried or under water. `done`: nothing left to get there. */
export type Ruin = { x: number; y: number; z: number; open: boolean; done?: boolean };

// In chunks, as the game has them
const GRID = 40;
const SPREAD = 25;
// A tile's side, in chunks
const TILE = 5;
const TILES = GRID / TILE;
const TILES_IN = SPREAD / TILE;
/** How far from home it goes for one. */
export const FAR = 1000;
// Going on in the square it's in is worth this much of a longer walk
const SAME_SQUARE = 160;
// Netherrack this near to a portal it knows is that portal's
const ONE_RUIN = 64;
// How far it looks (chunks: as far as they're loaded)
const SEE_CHUNKS = 16;
const DAYLIGHT = 8;

const mod = (n: number, m: number): number => ((n % m) + m) % m;
const tileKey = (tx: number, tz: number): string => `${tx},${tz}`;
const squareKey = (tx: number, tz: number): string => `${Math.floor(tx / TILES)},${Math.floor(tz / TILES)}`;
const tileOf = (p: XZ): [number, number] => [Math.floor(p.x / 16 / TILE), Math.floor(p.z / 16 / TILE)];
const middle = (tx: number, tz: number): XZ => ({ x: (tx + 0.5) * TILE * 16, z: (tz + 0.5) * TILE * 16 });
const away = (a: XZ, b: XZ): number => Math.hypot(a.x - b.x, a.z - b.z);

/** True for a tile that can have a portal. Pure. */
export const canHaveRuin = (tx: number, tz: number): boolean => mod(tx, TILES) < TILES_IN && mod(tz, TILES) < TILES_IN;

/** The square of the game's grid a place is in. Pure. */
export const squareOf = (p: XZ): string => squareKey(...tileOf(p));

/**
 * Where to look next: the middle of the nearest tile not searched yet, within
 * FAR of home and in a square whose portal isn't known, going on in `square`
 * rather than starting on another. Null when all of it is searched. Pure.
 */
export function nextToSearch(from: XZ, home: XZ, searched: Set<string>, found: XZ[], square: string | null): { key: string; at: XZ } | null {
  const done = new Set(found.map(squareOf));
  const reach = Math.ceil(FAR / 16 / TILE);
  const [hx, hz] = tileOf(home);
  let best: { key: string; at: XZ; cost: number } | null = null;
  for (let tx = hx - reach; tx <= hx + reach; tx++) {
    for (let tz = hz - reach; tz <= hz + reach; tz++) {
      const key = tileKey(tx, tz);
      const at = middle(tx, tz);
      if (!canHaveRuin(tx, tz) || searched.has(key) || done.has(squareKey(tx, tz)) || away(at, home) > FAR) continue;
      const cost = away(at, from) - (squareKey(tx, tz) === square ? SAME_SQUARE : 0);
      if (!best || cost < best.cost) best = { key, at, cost };
    }
  }
  return best && { key: best.key, at: best.at };
}

// --- Looking round ------------------------------------------------------------------------

type Column = { sections?: ({ palette?: number[] } | null)[]; getBlockStateId: (p: { x: number; y: number; z: number }) => number };

/** The ruined portals it knows. */
export const ruins = (): Ruin[] => endgame().ruins ?? [];

/** The one to go to: the nearest that's open, not used up, and not too far from home. */
export const ruinToGoTo = (from: XZ, home: XZ): Ruin | null =>
  ruins().filter((r) => r.open && !r.done && away(r, home) <= FAR).sort((a, b) => away(a, from) - away(b, from))[0] ?? null;

/** Where to look next, by what it knows. */
export const whereToLook = (from: XZ, home: XZ, square: string | null, except: Set<string> = new Set()): { key: string; at: XZ } | null =>
  nextToSearch(from, home, new Set([...(endgame().ruinsSearched ?? []), ...except]), ruins(), square);

/** Nothing left to get there: never gone to again. */
export async function usedUp(ruin: Ruin): Promise<void> {
  await noteEndgame({ ruins: ruins().map((r) => (away(r, ruin) < 1 ? { ...r, done: true } : r)) });
}

/** The netherrack in a loaded chunk. Only parts whose own list of blocks has it are read: nearly all are skipped at once. */
function netherrackIn(column: Column, cx: number, cz: number, state: number): Vec3[] {
  const found: Vec3[] = [];
  const minY = Number((bot.game as { minY?: number }).minY ?? -64);
  (column.sections ?? []).forEach((section, i) => {
    if (!section?.palette?.includes(state)) return;
    for (let y = minY + i * 16; y < minY + (i + 1) * 16; y++) {
      for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) if (column.getBlockStateId({ x, y, z }) === state) found.push(new Vec3(cx * 16 + x, y, cz * 16 + z));
    }
  });
  return found;
}

/**
 * Looks over all the loaded land round it but what's in `seen` (chunks it has
 * looked at since it set out; added to), a chunk at a time so everything else
 * goes on. Portals it finds, and tiles it has now seen all of, are kept.
 */
export async function lookForRuins(seen: Set<string>): Promise<void> {
  const state = bot.registry.blocksByName["netherrack"]?.minStateId;
  if (state === undefined) return;
  const world = bot.world as unknown as { getColumn: (x: number, z: number) => Column | null | undefined };
  const me = bot.entity.position.floored();
  const [mx, mz] = [me.x >> 4, me.z >> 4];
  const known = ruins().map((r) => ({ ...r }));
  const before = JSON.stringify(known);
  const touched = new Set<string>();
  for (let cx = mx - SEE_CHUNKS; cx <= mx + SEE_CHUNKS; cx++) {
    for (let cz = mz - SEE_CHUNKS; cz <= mz + SEE_CHUNKS; cz++) {
      if (isCommandCancelled() || !bot.entity) return;
      const column = seen.has(`${cx},${cz}`) ? null : world.getColumn(cx, cz);
      if (!column) continue;
      seen.add(`${cx},${cz}`);
      touched.add(tileKey(Math.floor(cx / TILE), Math.floor(cz / TILE)));
      const cells = netherrackIn(column, cx, cz, state);
      if (cells.length > 0) {
        const look = (p: { x: number; y: number; z: number }): ReturnType<typeof bot.blockAt> => bot.blockAt(new Vec3(p.x, p.y, p.z));
        const open = cells.find((c) => openToSky(c, look, DAYLIGHT));
        const at = open ?? cells[0]!;
        const same = known.find((r) => away(r, at) <= ONE_RUIN);
        if (!same) known.push({ x: at.x, y: at.y, z: at.z, open: open !== undefined });
        else if (open && !same.open) Object.assign(same, { x: at.x, y: at.y, z: at.z, open: true });
      }
      await new Promise<void>((go) => setImmediate(go));
    }
  }
  const searched = new Set(endgame().ruinsSearched ?? []);
  const had = searched.size;
  for (const key of touched) {
    const [tx, tz] = key.split(",").map(Number) as [number, number];
    if (!canHaveRuin(tx, tz)) continue;
    let all = true;
    for (let i = 0; all && i < TILE * TILE; i++) all = seen.has(`${tx * TILE + (i % TILE)},${tz * TILE + Math.floor(i / TILE)}`);
    if (all) searched.add(key);
  }
  for (const r of known) if (!ruins().some((k) => away(k, r) <= ONE_RUIN)) console.log(`Ruins: a ruined portal at ${r.x}, ${r.y}, ${r.z}${r.open ? "" : " (buried or under water)"}.`);
  if (searched.size > had || JSON.stringify(known) !== before) await noteEndgame({ ruins: known, ruinsSearched: [...searched] });
}
