// Path: src/core/scaffold.ts
// Blocks the bot put down only to get somewhere: the pathfinder's pillars
// (to reach the top of a tall tree) and bridges. A player takes those down
// again; the bot may break these (and only these) even though they're
// cobblestone or dirt, which the walking rules otherwise never break.
//
// Placements the bot makes on purpose (a chest, a torch, a tunnel floor)
// run inside placingOnPurpose and are never counted as scaffolding.

import { Vec3 } from "vec3";
import { bot } from "./body";
import { emit, on } from "./events";
import { forbiddenAt } from "./forbidden";
import { getMemory, updateMemory } from "../managers/persistenceManager";

type Placed = { x: number; y: number; z: number; name: string | null; holdsLiquid?: boolean; overWater?: boolean; blocked?: boolean };
const placed = new Map<string, Placed>();
let onPurpose = 0;
const key = (p: { x: number; y: number; z: number }): string => `${p.x},${p.y},${p.z}`;

/** Runs a deliberate placement (not scaffolding). */
export async function placingOnPurpose<T>(place: () => Promise<T>): Promise<T> {
  onPurpose++;
  try {
    return await place();
  } finally {
    onPurpose--;
  }
}

/** True while a deliberate placement is running. */
export function isPlacingOnPurpose(): boolean {
  return onPurpose > 0;
}

/** Records a block the pathfinder placed to get somewhere, and what it was (cobblestone, dirt). */
export function recordScaffold(p: { x: number; y: number; z: number }, name: string | null = null): void {
  placed.set(key(p), { x: p.x, y: p.y, z: p.z, name });
  emit("scaffold:placed", p);
  saveSoon();
}

// How long after a placement that failed the block can still turn up
const LATE_MS = 1_500;

/**
 * A walk's placement that was said to have failed: the server's answer can
 * come late, with the block in after all. It's recorded then, or nothing
 * would ever take it down. `before`: what was there; `held`: what it was
 * placing. True when it went in.
 */
export async function recordIfItWentIn(p: { x: number; y: number; z: number }, before: string | undefined, held: string | undefined, waitMs = LATE_MS): Promise<boolean> {
  await new Promise((r) => setTimeout(r, waitMs));
  const now = bot.blockAt?.(new Vec3(p.x, p.y, p.z))?.name;
  if (!held || now !== held || before === held || isOwnScaffold(p)) return false;
  recordScaffold(p, now);
  return true;
}

// Remembered in the world's memory, so a restart still knows which blocks are
// its scaffolding (a block left in its tunnel before a restart stayed there)
let saveTimer: ReturnType<typeof setTimeout> | null = null;
function saveSoon(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    updateMemory({ scaffolds: [...placed.values()] }).catch((error: Error) => console.error(`Saving my scaffolding failed: ${error.message}`));
  }, 2_000);
}

/**
 * True for a block the bot placed as scaffolding and that is still that
 * block (it may take it down). A different block there now (the owner built
 * on the spot) is not its own: that spot is forgotten.
 */
export function isOwnScaffold(p: { x: number; y: number; z: number }, nameNow?: string): boolean {
  const entry = placed.get(key(p));
  if (!entry) return false;
  if (entry.name === null) return true; // placed before names were kept
  const now = nameNow ?? bot.blockAt?.(new Vec3(p.x, p.y, p.z))?.name;
  if (now === undefined) return true; // not loaded: unknown, keep it
  if (now === entry.name) return true;
  placed.delete(key(p));
  saveSoon();
  return false;
}

/** The block is gone (the bot broke it, or it was replaced). */
export function forgetScaffold(p: { x: number; y: number; z: number }): void {
  if (placed.delete(key(p))) saveSoon();
}

// A bridge can stand several blocks above water without holding any back.
// Keep both observations when the land goes out of sight.
function rememberGround(p: P3, field: "holdsLiquid" | "overWater" | "blocked", seen?: boolean): boolean {
  const k = key(p);
  const entry = placed.get(k);
  if (!entry || seen === undefined || !!entry[field] === seen) return !!entry?.[field];
  placed.set(k, { ...entry, [field]: seen });
  saveSoon();
  return seen;
}

export const scaffoldByLiquid = (p: P3, seen?: boolean): boolean => rememberGround(p, "holdsLiquid", seen);
export const scaffoldOverWater = (p: P3, seen?: boolean): boolean => rememberGround(p, "overWater", seen);
export const scaffoldBlocked = (p: P3, seen?: boolean): boolean => rememberGround(p, "blocked", seen);

// --- Doors: blocks it closes its shelter with -----------------------------------
// Not scaffolding (the idle cleanup never takes them down), but the walking
// rules may dig through them, so "come here" at night gets it out.
const doors = new Map<string, Placed>();

/** Records a block it closed its shelter with. */
export function markDoor(p: { x: number; y: number; z: number }, name: string | null): void {
  doors.set(key(p), { x: p.x, y: p.y, z: p.z, name });
}

/** Forgets a door block (opened, or someone else changed it). */
export function forgetDoor(p: { x: number; y: number; z: number }): void {
  doors.delete(key(p));
}

/** True for its own scaffolding or shelter door, still what it placed: the walking rules may break it. */
export function isOwnBlock(p: { x: number; y: number; z: number }, nameNow?: string): boolean {
  if (isOwnScaffold(p, nameNow)) return true;
  const door = doors.get(key(p));
  if (!door) return false;
  const now = nameNow ?? bot.blockAt?.(new Vec3(p.x, p.y, p.z))?.name;
  return door.name === null || now === undefined || now === door.name;
}

// --- What holds it up ---------------------------------------------------------------
// Its scaffolding is never left hanging in the air: a block that the rest of
// a pillar or a walkway stands on through comes down only after what's on
// it. Taken from the ground up, a pillar's top was left floating over the
// trees (its tidy-up broke what it reached from the ground)

const SIDES6 = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
] as const;
// Past this many blocks of one piece (a long walkway) it counts as held
const MOST_FOLLOWED = 256;

type P3 = { x: number; y: number; z: number };
const offset = (p: P3, d: readonly number[]): P3 => ({ x: p.x + d[0]!, y: p.y + d[1]!, z: p.z + d[2]! });

/** True when what's under `q` holds it up: solid ground that isn't its own scaffolding or leaves (they rot), or water or lava. Not loaded: held. */
function standsOnSomething(q: P3): boolean {
  const under = { x: q.x, y: q.y - 1, z: q.z };
  if (placed.has(key(under))) return false;
  const b = bot.blockAt?.(new Vec3(under.x, under.y, under.z));
  if (!b) return true;
  if (b.name.endsWith("_leaves")) return false;
  return b.boundingBox === "block" || b.name === "water" || b.name === "lava";
}

/** The piece of its scaffolding `from` belongs to (without the cells in `gone`), and whether any of it stands on something. */
function pieceFrom(from: P3, gone: Set<string>): { cells: P3[]; held: boolean } {
  const cells: P3[] = [];
  const seen = new Set<string>([key(from), ...gone]);
  const queue: P3[] = [from];
  while (queue.length > 0) {
    const q = queue.shift()!;
    cells.push(q);
    if (standsOnSomething(q) || cells.length > MOST_FOLLOWED) return { cells, held: true };
    for (const d of SIDES6) {
      const n = offset(q, d);
      const k = key(n);
      if (seen.has(k) || !placed.has(k)) continue;
      seen.add(k);
      queue.push(n);
    }
  }
  return { cells, held: false };
}

/**
 * True when taking its scaffolding at `p` away would leave more of it hanging
 * in the air: a block on it or beside it that stood on the ground only
 * through `p`. What hung already doesn't count.
 */
export function strands(p: P3): boolean {
  if (!placed.has(key(p))) return false;
  const gone = new Set([key(p)]);
  for (const d of SIDES6) {
    const n = offset(p, d);
    if (!placed.has(key(n))) continue;
    if (!pieceFrom(n, gone).held && pieceFrom(n, new Set()).held) return true;
  }
  return false;
}

/** The piece of its scaffolding `p` is in when nothing of it stands on anything (hanging in the air), else null. */
export function hangingPiece(p: P3): P3[] | null {
  if (!placed.has(key(p))) return null;
  const piece = pieceFrom(p, new Set());
  return piece.held ? null : piece.cells;
}

/** True for a cell right in front of or behind a door (beside one, at its height): a block there shuts the way through. */
export function besideADoor(p: P3): boolean {
  const door = (dx: number, dz: number): boolean => /_door$/.test(bot.blockAt?.(new Vec3(p.x + dx, p.y, p.z + dz), false)?.name ?? "");
  return door(1, 0) || door(-1, 0) || door(0, 1) || door(0, -1);
}

/** Every scaffolding block still standing (and still what it placed), highest first. */
export function ownScaffolds(): { x: number; y: number; z: number }[] {
  return [...placed.values()]
    .filter((p) => isOwnScaffold(p) && !forbiddenAt(p)) // inside a keep-out area: left alone
    .map(({ x, y, z }) => ({ x, y, z }))
    .sort((a, b) => b.y - a.y);
}

/**
 * A new connection: the scaffolding it remembers for this world (each is
 * checked against what's there when used: a changed block is forgotten),
 * and no doors (those are found again).
 */
export function clearScaffolds(): void {
  placed.clear();
  doors.clear();
  for (const s of getMemory().scaffolds ?? []) placed.set(key(s), s);
}

// Someone else changed the block (the owner broke it, or built on the spot):
// it's not the bot's scaffolding any more. The bot's own digs and placements
// don't count (they're marked self-caused, or recorded right after).
on("block:changed", ({ position, selfCaused }) => {
  if (!selfCaused) {
    forgetScaffold(position);
    forgetDoor(position);
  }
});
