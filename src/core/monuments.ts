// Path: src/core/monuments.ts
// Ocean monuments are kept away from: their guardians kill it, in the water
// and in a boat. It keeps KEEP_OFF blocks off every one it knows of:
// - it knows one by its prismarine bricks, looked for once in each chunk the
//   server sends, or by a guardian it sees (actions/monumentReflex), and
//   keeps it in this world's memory;
// - its walks and its boat go no nearer, and long ways go round it;
// - nearer than that, it leaves at once.
// Not in its home or its mine. One nearer to a home of its own than that is
// kept off only so far that it can still get home.

import { getMemory, getPlaces, updateMemory } from "../managers/persistenceManager";
import { bot } from "./body";
// (nothing of actions/ here: its walks read this, core/movements)

type XZ = { x: number; z: number };
/** What's known of one, seen from above. `keep`: how far it keeps off it. */
export type Monument = { x1: number; z1: number; x2: number; z2: number; keep?: number };

export const KEEP_OFF = 90;
// Round its home it may be, if a monument isn't nearer than its guardians reach
const BY_HOME = 32;
const REACH = 20;
// What it finds this near to one it knows is part of that one
const SAME = 64;
// How much nearer than where it is it may step, to get round things on its way out
const ROOM = 4;
// How much further off than it must a way round one goes
const WIDE = 24;

const across = (m: Monument, p: XZ): number => Math.hypot(Math.max(m.x1 - p.x, 0, p.x - m.x2), Math.max(m.z1 - p.z, 0, p.z - m.z2));

/** How far a place is outside where it keeps off this one (inside: less than 0). Pure. */
export const outOfOne = (m: Monument, p: XZ): number => across(m, p) - (m.keep ?? KEEP_OFF);

/** The same for all of them (none: Infinity). Pure. */
export const outOfAll = (known: Monument[], p: XZ): number => known.reduce((n, m) => Math.min(n, outOfOne(m, p)), Infinity);

/** How far it keeps off one, with its homes there. Pure. */
export const keepFor = (m: Monument, homes: XZ[]): number => homes.reduce((n, h) => Math.max(REACH, Math.min(n, across(m, h) - BY_HOME)), KEEP_OFF);

/** What it knows with `found`, as part of one it knows or a new one. Pure. */
export function withFound(known: Monument[], found: Monument): Monument[] {
  const apart = (m: Monument): number => Math.hypot(Math.max(m.x1 - found.x2, 0, found.x1 - m.x2), Math.max(m.z1 - found.z2, 0, found.z1 - m.z2));
  const i = known.findIndex((m) => apart(m) <= SAME);
  if (i < 0) return [...known, found];
  const m = known[i]!;
  const both = { x1: Math.min(m.x1, found.x1), z1: Math.min(m.z1, found.z1), x2: Math.max(m.x2, found.x2), z2: Math.max(m.z2, found.z2) };
  return known.map((k, j) => (j === i ? both : k));
}

/** True for a place it may go to from `me`: far enough off all of them, or (too near already) no nearer than it is. Pure. */
export const mayGo = (known: Monument[], p: XZ, me: XZ): boolean => {
  const out = outOfAll(known, p);
  return out >= 0 || out >= outOfAll(known, me) - ROOM;
};

/** The first one a straight way would come too near to (nearer than it is already); undefined: none. Pure. */
function inTheWay(known: Monument[], from: XZ, to: XZ): Monument | undefined {
  const steps = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.z - from.z) / 4));
  for (let i = 1; i <= steps; i++) {
    const at = { x: from.x + ((to.x - from.x) * i) / steps, z: from.z + ((to.z - from.z) * i) / steps };
    const m = known.find((k) => outOfOne(k, at) < 0 && outOfOne(k, at) < outOfOne(k, from));
    if (m) return m;
  }
  return undefined;
}

// How far round one a stretch of a way round it goes at most (the furthest that's clear)
const TURNS = [Math.PI / 4, Math.PI / 6, Math.PI / 12, Math.PI / 24, 0];

/**
 * Where to head for from `from`, on the way to `to`: `to` itself when nothing
 * is in the way, else a place beside the monument it would come too near to,
 * on the side that's the shorter way round. Pure.
 */
export function wayRound(known: Monument[], from: XZ, to: XZ): XZ {
  const m = known.length > 0 ? inTheWay(known, from, to) : undefined;
  if (!m) return to;
  const middle = { x: (m.x1 + m.x2) / 2, z: (m.z1 + m.z2) / 2 };
  const radius = (m.keep ?? KEEP_OFF) + WIDE + Math.hypot(m.x2 - m.x1, m.z2 - m.z1) / 2;
  const here = Math.atan2(from.z - middle.z, from.x - middle.x);
  const there = Math.atan2(to.z - middle.z, to.x - middle.x);
  const turn = Math.atan2(Math.sin(there - here), Math.cos(there - here));
  const beside = (by: number): XZ => {
    const at = here + Math.sign(turn || 1) * Math.min(by, Math.abs(turn) || by);
    return { x: middle.x + Math.cos(at) * radius, z: middle.z + Math.sin(at) * radius };
  };
  return TURNS.map(beside).find((p) => inTheWay(known, from, p) === undefined) ?? beside(0);
}

/** A place far enough off all of them, straight away from the nearest; null when `from` is. Pure. */
export function wayOut(known: Monument[], from: XZ): XZ | null {
  const m = [...known].sort((a, b) => outOfOne(a, from) - outOfOne(b, from))[0];
  if (!m || outOfOne(m, from) >= 0) return null;
  const middle = { x: (m.x1 + m.x2) / 2, z: (m.z1 + m.z2) / 2 };
  const [dx, dz] = [from.x - middle.x, from.z - middle.z];
  const d = Math.hypot(dx, dz);
  const [ux, uz] = d < 1 ? [1, 0] : [dx / d, dz / d];
  const far = WIDE - outOfOne(m, from);
  return { x: from.x + ux * far, z: from.z + uz * far };
}

// --- The ones it knows ------------------------------------------------------------------

/** The ones it knows in the dimension it's in (they're only in the overworld). */
export function monuments(): Monument[] {
  const known = /overworld$/.test(String(bot.game?.dimension ?? "overworld")) ? (getMemory().monuments ?? []) : [];
  if (known.length === 0) return [];
  const homes = [...getPlaces("basement"), ...getPlaces("house")].filter((p) => /overworld$/.test(p.dimension));
  return known.map((m) => ({ ...m, keep: keepFor(m, homes) }));
}

/** Keeps what it found. True when it's one it didn't know. */
export async function noteMonument(found: Monument): Promise<boolean> {
  const known = getMemory().monuments ?? [];
  const now = withFound(known, found);
  if (JSON.stringify(now) !== JSON.stringify(known)) await updateMemory({ monuments: now });
  return now.length > known.length;
}

/** True for a place too near to one it knows. */
export const nearMonument = (p: XZ): boolean => outOfAll(monuments(), p) < 0;

let minding = false;
/** Whether its walks keep off them where it is now (see actions/monumentReflex). */
export const setMinding = (on: boolean): void => void (minding = on);

/** True for a place its walks and its boat may not go to from where it is now. */
export const tooNear = (p: XZ, me: XZ): boolean => minding && !mayGo(monuments(), p, me);
