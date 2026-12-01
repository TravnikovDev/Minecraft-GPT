// Path: src/core/changes.ts
// Who changed what it built. A house or a bridge that stands is only mended
// where an explosion broke it: anything else that's gone or different was
// changed by someone, and stays the way they made it. What explosions break
// is written down as it happens (memory.blasted), so changes made while it's
// away, or not there at all, never count. Blocks people put by its houses
// (memory.theirs) are left alone by all its work.

import { Vec3 } from "vec3";
import { bot, onLogin } from "./body";
import { on } from "./events";
import { protectCells, protectedBy } from "./movements";
import { knownBlock } from "./primitives";
import { getMemory, updateMemory } from "../managers/persistenceManager";

type P = { x: number; y: number; z: number };
const keyOf = (p: P): string => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
const posOf = (k: string): P => {
  const [x, y, z] = k.split(",").map(Number) as [number, number, number];
  return { x, y, z };
};
const overworld = (): boolean => /overworld$/.test(String(bot.game?.dimension ?? ""));
const isAir = (name: string | undefined): boolean => name === undefined || /^(cave_|void_)?air$/.test(name);

// The oldest are forgotten first
const MOST = 4_000;

// --- Explosions ---------------------------------------------------------------------

const MINE = /^(house|bridge)/;
// How far down under a house's floor its ground is put back
const UNDER = 4;
const SIX: Array<[number, number, number]> = [[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
// How far one reaches, in its radius (versions that don't say which blocks it takes)
const REACH = 1.75;

let known: { of: string[] | undefined; set: Set<string> } = { of: undefined, set: new Set() };
/** The cells explosions broke (kept as a set for as long as the list is the same). */
function blastedCells(): Set<string> {
  const of = getMemory().blasted;
  if (known.of !== of) known = { of, set: new Set(of ?? []) };
  return known.set;
}

/** True where an explosion it saw broke something of its own, not put back yet. */
export const isBlasted = (p: P): boolean => overworld() && blastedCells().has(keyOf(p));

/** Forgets what explosions broke where `which` says: it's back, or it stands. */
export async function forgetBlasted(which: (p: P) => boolean): Promise<void> {
  const all = getMemory().blasted ?? [];
  const left = all.filter((k) => !which(posOf(k)));
  if (left.length < all.length) await updateMemory({ blasted: left });
}

const hung = (c: P): boolean => Object.values(bot.entities ?? {}).some((e) => /^(armor_stand|painting)$/.test(e?.name ?? "") && e.position && keyOf(e.position) === keyOf(c));

/**
 * What an explosion that takes `cells` breaks of its own: those of its
 * houses and bridges that are there now, what's next to them (it may hang on
 * one), and the ground under a house. Pure over the world as it still is.
 */
export function breaksOfMine(cells: P[]): string[] {
  const out = new Set<string>();
  for (const c of cells) {
    for (const [dx, dy, dz] of SIX) {
      const p = { x: c.x + dx, y: c.y + dy, z: c.z + dz };
      if (MINE.test(protectedBy(p) ?? "") && (!isAir(knownBlock(new Vec3(p.x, p.y, p.z))?.name) || hung(p))) out.add(keyOf(p));
    }
    if (protectedBy(c) !== null || knownBlock(new Vec3(c.x, c.y, c.z))?.boundingBox !== "block") continue;
    for (let up = 1; up <= UNDER; up++) if (/^house/.test(protectedBy({ x: c.x, y: c.y + up, z: c.z }) ?? "")) out.add(keyOf(c));
  }
  return [...out];
}

type Explosion = Partial<P> & { center?: P; radius?: number; affectedBlockOffsets?: P[]; block_interaction_type?: unknown };

/** The cells an explosion takes, as the server tells it (all in reach, where it doesn't say); none when it leaves blocks alone. Pure. */
export function takenBy(e: Explosion): P[] {
  const at = e.center ?? (e as P);
  if (e.block_interaction_type === 0 || ![at.x, at.y, at.z].every(Number.isFinite)) return [];
  // (each counts from the block it went off in)
  if (e.affectedBlockOffsets) return e.affectedBlockOffsets.map((o) => ({ x: Math.floor(at.x + o.x), y: Math.floor(at.y + o.y), z: Math.floor(at.z + o.z) }));
  const r = (e.radius ?? 3) * REACH;
  const out: P[] = [];
  for (let x = Math.floor(at.x - r); x <= at.x + r; x++)
    for (let y = Math.floor(at.y - r); y <= at.y + r; y++)
      for (let z = Math.floor(at.z - r); z <= at.z + r; z++) if (Math.hypot(x + 0.5 - at.x, y + 0.5 - at.y, z + 0.5 - at.z) <= r) out.push({ x, y, z });
  return out;
}

function sawExplosion(e: Explosion): void {
  if (!overworld()) return;
  const broken = breaksOfMine(takenBy(e)).filter((k) => !blastedCells().has(k));
  if (broken.length === 0) return;
  console.log(`An explosion broke up to ${broken.length} blocks of what I built, by ${broken[0]}.`);
  void updateMemory({ blasted: [...(getMemory().blasted ?? []), ...broken].slice(-MOST) });
}

// Before mineflayer takes those blocks out of its world: they're still there to be seen
onLogin((b) => {
  b._client.prependListener("explosion", (e: unknown) => {
    try {
      sawExplosion(e as Explosion);
    } catch (error) {
      console.error("Couldn't note an explosion:", error);
    }
  });
});

// --- People ------------------------------------------------------------------------

// A player reaches 4.5 blocks (5 or so in creative), from their eyes
const IN_REACH = 6.5;
const EYES = 1.62;

/** True with a player other than the bot who could reach `p`. */
export const someoneReaches = (p: P): boolean =>
  Object.values(bot.players ?? {}).some((one) => {
    const at = one?.username !== bot.username ? one?.entity?.position : undefined;
    return at !== undefined && Math.hypot(at.x - p.x - 0.5, at.y + EYES - p.y - 0.5, at.z - p.z - 0.5) <= IN_REACH;
  });

let theirSet: { of: string[] | undefined; set: Set<string> } = { of: undefined, set: new Set() };
/** True for a block someone put by one of its houses. */
export function isTheirs(p: P): boolean {
  const of = getMemory().theirs;
  if (theirSet.of !== of) theirSet = { of, set: new Set(of ?? []) };
  return overworld() && theirSet.set.has(keyOf(p));
}

/** Keeps the blocks people put by its houses from all its work; on joining, and when there are more. */
export const keepTheirs = (): void => protectCells((getMemory().theirs ?? []).map(posOf), "theirs");

/** Someone put a block there: it's theirs, and stays. */
export async function noteTheirs(p: P): Promise<void> {
  if (isTheirs(p)) return;
  await updateMemory({ theirs: [...(getMemory().theirs ?? []), keyOf(p)].slice(-MOST) });
  keepTheirs();
}

// It's gone, whoever took it: nothing of theirs is there any more
on("block:changed", ({ position, to }) => {
  if (!isAir(to) || !isTheirs(position)) return;
  void updateMemory({ theirs: (getMemory().theirs ?? []).filter((k) => k !== keyOf(position)) }).then(keepTheirs);
});
