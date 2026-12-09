// Path: src/building/mineEntrance.ts
// Its next mine, once the one it has is dug out (every way down blocked): a
// house the architect designs over its mouth (the "mine_entrance" kind),
// 20 to 50 blocks off the old one's mouth (90 where there's no level ground
// that near), where the walk from home costs
// least (a block up or down counts as UP_DOWN along the ground, as for its
// trees: on its home's level, not up a hill), its stairs going the way that
// keeps furthest from the old mine's tunnels, and its first floor 40 steps
// down.
// The house is built like any other, but at once (no wait for its next
// building) and its stairs' strip is left out of its plan; once it stands,
// the old mine is kept as "first mine" and the new one starts in it.

import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { getMemory, updateMemory } from "../managers/persistenceManager";
import { currentDimension } from "../actions/perception";
import type { DirectionType } from "../actions/digging";
import type { Design } from "./design";
import type { P3 } from "./pieces";

// How far off the old mine's mouth it goes, at least and at most, how far
// its new stairs keep from the old mine's space, and how many sites it tries
const NEAR_MINE = 20;
const FAR_MINE = 50;
// (round a home whose land is all built on, roads and fields, there may be
// no level ground that near: then further off, up to this far)
const FURTHEST = 90;
const APART = 10;
const SITE_TRIES = 6;
export const NEW_MINE_DEPTH = 40;
const FIRST_MINE = "first mine";
// After a look that found no site, how long before the next
const LOOK_AGAIN_MS = 10 * 60_000;
let lookedInVain = 0;

/** Its last look for a site found none: the next one waits a while (its other work goes on). */
export const noSiteFound = (): void => void (lookedInVain = Date.now());

const OFFSET: Record<DirectionType, { x: number; z: number }> = { north: { x: 0, z: -1 }, south: { x: 0, z: 1 }, east: { x: 1, z: 0 }, west: { x: -1, z: 0 } };
const OPPOSITE: Record<DirectionType, DirectionType> = { north: "south", south: "north", east: "west", west: "east" };

/**
 * The same, from its memory alone (for what can't wait on a load): its mine
 * dug out (whichever it is: the new one is in its record once it's begun).
 */
export function mineEntranceWantedNow(): boolean {
  const dim = currentDimension();
  const mine = (getMemory().places ?? []).find((p) => p.kind === "mine" && p.name === "shelter mine" && p.dimension === dim);
  return !!mine && mine.details?.["exhausted"] === true && Date.now() - lookedInVain >= LOOK_AGAIN_MS;
}

/** True when its mine is dug out and its next one isn't begun: a mine entrance house comes before any other building. */
export async function mineEntranceWanted(): Promise<boolean> {
  const { mineRecord } = await import("../skills/mine");
  const rec = mineRecord();
  return rec !== null && rec.exhausted;
}

/** The way its new mine's stairs go: as picked with its place, else the other way from its old one's. */
export async function newMineDirection(): Promise<DirectionType | null> {
  const picked = getMemory().nextMine?.direction;
  if (picked) return picked;
  const { mineRecord } = await import("../skills/mine");
  const rec = mineRecord();
  return rec ? OPPOSITE[rec.direction] : null;
}

/** Where its new mine's stairs start in a design: the middle of its floor, a layer over the ground. Pure. */
export const stairsTop = (d: Pick<Design, "width" | "depth">): P3 => ({ x: Math.floor(d.width / 2), y: 1, z: Math.floor(d.depth / 2) });

/**
 * The cells its stairs go down through, in a design's own cells: from the
 * middle of its floor going `dir`, each step a block lower, with room for
 * its head (3 high). Pure.
 */
export function stairCellsIn(d: Pick<Design, "width" | "depth">, dir: DirectionType): P3[] {
  const top = stairsTop(d);
  const o = OFFSET[dir];
  const out: P3[] = [];
  // (the way onto its top step too, feet and head)
  for (const y of [top.y, top.y + 1]) out.push({ x: top.x - o.x, y, z: top.z - o.z });
  for (let k = 0; k <= 3; k++) {
    const feet = top.y - k;
    for (let y = Math.max(0, feet); y <= feet + 2; y++) out.push({ x: top.x + o.x * k, y, z: top.z + o.z * k });
  }
  return out.filter((c) => c.x >= 0 && c.x < d.width && c.z >= 0 && c.z < d.depth);
}

/** A design with nothing drawn in its stairs' cells (they're dug, not built). Pure. */
export function withStairsOpen<T extends Pick<Design, "width" | "depth" | "layers">>(d: T, dir: DirectionType): T {
  const open = stairCellsIn(d, dir);
  const layers = d.layers.map((rows, y) =>
    rows.map((row, z) => [...row].map((ch, x) => (open.some((c) => c.x === x && c.y === y && c.z === z) ? "." : ch)).join(""))
  );
  return { ...d, layers };
}

/**
 * Level ground for its mine entrance house, `side` a side: NEAR_MINE to
 * FAR_MINE blocks off the old mine's mouth (else up to FURTHEST), where levelling it and the walk
 * from home cost least (a block up or down counting as UP_DOWN, so on its
 * home's level), with a way down from there that keeps APART from all of the
 * old mine and meets no water or lava where it can see. The way is kept in
 * `nextMine`. Null when there's none in sight.
 */
export async function entranceSite(side: number): Promise<{ x: number; y: number; z: number } | null> {
  const { mineRecord, mineSpace } = await import("../skills/mine");
  const { bestSite, homeCentre, liveGround } = await import("./site");
  const rec = mineRecord();
  if (!rec) return null;
  const home = (await homeCentre()) ?? rec.start;
  const old = mineSpace(rec);
  const ground = liveGround(home);
  const tried: Array<{ x: number; z: number }> = [];
  let far = FAR_MINE;
  const inRing = (x: number, z: number): boolean => {
    const d = Math.hypot(x - rec.start.x, z - rec.start.z);
    return d >= NEAR_MINE && d <= far;
  };
  // (its plot's every cell in the ring, off the sites tried already)
  const groundAt = (x: number, z: number): number | null =>
    inRing(x, z) && !tried.some((t) => x >= t.x && x < t.x + side && z >= t.z && z < t.z + side) ? ground(x, z) : null;
  for (far of [FAR_MINE, FURTHEST]) {
    const range = Math.ceil(Math.hypot(home.x - rec.start.x, home.z - rec.start.z)) + far;
    for (let n = 0; n < SITE_TRIES; n++) {
      const site = bestSite(side, side, home, range, groundAt);
      if (!site) break;
      const top = { x: site.x + Math.floor(side / 2), y: site.y + 1, z: site.z + Math.floor(side / 2) };
      const way = stairsWay(top, old);
      if (way) {
        await updateMemory({ nextMine: { direction: way } });
        return site;
      }
      tried.push(site);
    }
  }
  return null;
}

/** Which way stairs from `top` keep furthest from the old mine's space (APART at least), dry where it can see; null for none. */
function stairsWay(top: P3, old: Vec3[]): DirectionType | null {
  let best: { dir: DirectionType; apart: number } | null = null;
  for (const dir of Object.keys(OFFSET) as DirectionType[]) {
    if (stairsWet(top, dir)) continue;
    const o = OFFSET[dir];
    let apart = Infinity;
    for (let k = 0; k <= NEW_MINE_DEPTH; k++) {
      const step = new Vec3(top.x + o.x * k, top.y - k, top.z + o.z * k);
      for (const c of old) apart = Math.min(apart, c.distanceTo(step));
    }
    if (apart >= APART && (!best || apart > best.apart)) best = { dir, apart };
  }
  return best?.dir ?? null;
}

/** True when the first 40 steps of stairs from `top` going `dir` would meet water or lava, where it can see. */
function stairsWet(top: P3, dir: DirectionType): boolean {
  const o = OFFSET[dir];
  for (let k = 1; k <= NEW_MINE_DEPTH; k++) {
    for (let dy = 0; dy <= 2; dy++) {
      const name = bot.blockAt(new Vec3(top.x + o.x * k, top.y - k + dy, top.z + o.z * k))?.name ?? "";
      if (/^(water|lava)$/.test(name)) return true;
    }
  }
  return false;
}

/**
 * Its new mine begun in its finished entrance house (`site`, `design`): the
 * old one kept as "first mine", the new one's record with its stairs' top
 * in the middle of the house's floor, going the other way, its first floor
 * 40 steps down.
 */
export async function startNewMine(site: { x: number; y: number; z: number }, design: Pick<Design, "width" | "depth">): Promise<void> {
  const { MINE_NAME } = await import("../skills/mine");
  const dir = await newMineDirection();
  if (!dir) return;
  const top = stairsTop(design);
  const start = { x: site.x + top.x, y: site.y + top.y, z: site.z + top.z };
  const dim = currentDimension();
  const places = (getMemory().places ?? []).map((p) => (p.kind === "mine" && p.name === MINE_NAME && p.dimension === dim ? { ...p, name: FIRST_MINE } : p));
  places.push({ kind: "mine", name: MINE_NAME, ...start, dimension: dim, at: Date.now(), details: { direction: dir, depth: NEW_MINE_DEPTH, stairs: 0 } });
  await updateMemory({ places, nextMine: undefined });
  console.log(`Mine: my new mine starts at ${start.x}, ${start.y}, ${start.z}, its stairs going ${dir}; the old one is kept as my first mine.`);
}
