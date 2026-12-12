// Path: src/core/forbidden.ts
// Places the bot must not dig or build in (Phase 5): areas the owner marked
// ("keep out of here"), and areas the server protects (a land claim, spawn
// protection). Saved with the rest of its memory. The checked primitives
// refuse to dig or place inside one, the walking rules never dig or build
// there, and the finders skip targets inside one.
//
// A server area is noticed only from what the server does, not from any
// "refused": a block it dug coming back, or a block it placed not staying,
// twice within a few blocks and a couple of minutes. Falling sand, flowing
// water or a bad support once is not a claim.

import { bot } from "./body";
import { getMemory, updateMemory } from "../managers/persistenceManager";
import type { MemoryType } from "../schemas/types";

export type ForbiddenArea = NonNullable<MemoryType["forbidden"]>[number];
type Pos = { x: number; y: number; z: number };

const REVERT_RADIUS = 8;
// Reverts nearby before it guesses "protected": two were too few (a placement
// the server refused twice in its own mine, fresh-world test, kept it out of
// its mine for half an hour)
const REVERTS_FOR_AREA = 4;
const REVERT_WINDOW_MS = 2 * 60_000;
const SERVER_AREA_RADIUS = 4;
const SERVER_AREA_MS = 30 * 60_000;

const reverts: (Pos & { at: number })[] = [];
const changeHooks: Array<() => void> = [];

const dimension = (): string => ((bot.game as { dimension?: string } | undefined)?.dimension ?? "overworld").replace(/^minecraft:/, "");
const distance = (a: Pos, b: Pos): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

/** Runs when the areas change (the walking rules plan again). */
export function onForbiddenChange(hook: () => void): void {
  changeHooks.push(hook);
}

/** The areas in force now (expired server areas are dropped). */
export function forbiddenAreas(): ForbiddenArea[] {
  const now = Date.now();
  return (getMemory().forbidden ?? []).filter((a) => a.until === undefined || a.until > now);
}

/**
 * The area `pos` lies in (in the current dimension), or null. The path search
 * asks this for every block it considers, so with no areas it's one check.
 */
export function forbiddenAt(pos: Pos): ForbiddenArea | null {
  const stored = getMemory().forbidden;
  if (!stored || stored.length === 0) return null;
  const here = dimension();
  const now = Date.now();
  for (const a of stored) {
    if ((a.until === undefined || a.until > now) && a.dimension === here && distance(a, pos) <= a.radius) return a;
  }
  return null;
}

async function save(areas: ForbiddenArea[]): Promise<void> {
  await updateMemory({ forbidden: areas });
  for (const hook of changeHooks) {
    try {
      hook();
    } catch (error) {
      console.error("Forbidden-area hook failed:", error);
    }
  }
}

/**
 * True while an area it only guessed is protected reaches into this box: the
 * guess runs out, so what's to go there waits for that and is never given up.
 */
export function guessedKeepOutIn(min: Pos, max: Pos): boolean {
  const here = dimension();
  const within = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
  return forbiddenAreas().some(
    (a) => a.source === "server" && a.dimension === here && distance(a, { x: within(a.x, min.x, max.x), y: within(a.y, min.y, max.y), z: within(a.z, min.z, max.z) }) <= a.radius
  );
}

/** The owner marks an area (default 16 blocks around `center`). */
export async function markForbidden(center: Pos, radius: number, reason: string, source: "owner" | "server" = "owner", forMs?: number): Promise<void> {
  const area: ForbiddenArea = {
    x: Math.floor(center.x),
    y: Math.floor(center.y),
    z: Math.floor(center.z),
    radius,
    dimension: dimension(),
    reason,
    source,
    ...(forMs ? { until: Date.now() + forMs } : {}),
  };
  console.log(`Keeping out of ${area.x}, ${area.y}, ${area.z} (radius ${radius}): ${reason}.`);
  await save([...forbiddenAreas(), area]);
}

/** Clears the areas covering `pos` (the owner: "you can work here again"). Returns how many. */
export async function clearForbiddenAt(pos: Pos): Promise<number> {
  const all = forbiddenAreas();
  const here = dimension();
  const kept = all.filter((a) => !(a.dimension === here && distance(a, pos) <= a.radius));
  if (kept.length !== all.length) await save(kept);
  return all.length - kept.length;
}

/**
 * The server put a block back (it dug it, and it came back; or placed it,
 * and it didn't stay). Twice close together: a protected area, kept out of
 * for a while. Returns true when it just marked one.
 */
export async function noteRevert(pos: Pos): Promise<boolean> {
  const now = Date.now();
  while (reverts.length > 0 && now - reverts[0]!.at > REVERT_WINDOW_MS) reverts.shift();
  const near = reverts.filter((r) => distance(r, pos) <= REVERT_RADIUS);
  reverts.push({ x: pos.x, y: pos.y, z: pos.z, at: now });
  if (near.length < REVERTS_FOR_AREA - 1 || forbiddenAt(pos)) return false;
  const all = [...near, pos];
  const center = { x: all.reduce((s, p) => s + p.x, 0) / all.length, y: all.reduce((s, p) => s + p.y, 0) / all.length, z: all.reduce((s, p) => s + p.z, 0) / all.length };
  await markForbidden(center, SERVER_AREA_RADIUS, "the server keeps putting blocks back (a protected area?)", "server", SERVER_AREA_MS);
  return true;
}

/**
 * Forgets areas it only guessed were protected (a new connection: a fresh
 * look; areas the owner marked stay).
 */
export async function forgetServerGuesses(): Promise<void> {
  const areas = getMemory().forbidden ?? [];
  const kept = areas.filter((a) => a.source !== "server");
  if (kept.length !== areas.length) await updateMemory({ forbidden: kept });
}

/** Forgets recent reverts (tests). */
export function clearReverts(): void {
  reverts.length = 0;
}
