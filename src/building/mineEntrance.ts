// Path: src/building/mineEntrance.ts
// Its next mine, once the one it has is dug out (every way down blocked): a
// house the architect designs over its mouth (the "mine_entrance" kind),
// at least 50 blocks off the old one and on its far side, its stairs going
// the other way so the two never meet, and its first floor 40 steps down.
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

// How far off the old mine's mouth it goes, at least and at most (in steps
// of LOOK_STEP), how deep its first floor is, and the old mine's name kept
const LEAST_OFF = 50;
const MOST_OFF = 90;
const LOOK_STEP = 10;
export const NEW_MINE_DEPTH = 40;
const FIRST_MINE = "first mine";
// How far over and under the old mine's mouth the ground there is looked for
const GROUND_UP = 48;
const GROUND_DOWN = 24;
// After a look that found no site, how long before the next
const LOOK_AGAIN_MS = 10 * 60_000;
let lookedInVain = 0;

/** Its last look for a site found none: the next one waits a while (its other work goes on). */
export const noSiteFound = (): void => void (lookedInVain = Date.now());

const OFFSET: Record<DirectionType, { x: number; z: number }> = { north: { x: 0, z: -1 }, south: { x: 0, z: 1 }, east: { x: 1, z: 0 }, west: { x: -1, z: 0 } };
const OPPOSITE: Record<DirectionType, DirectionType> = { north: "south", south: "north", east: "west", west: "east" };

/**
 * The same, from its memory alone (for what can't wait on a load): its mine
 * dug out and starting by its shelter still.
 */
export function mineEntranceWantedNow(): boolean {
  const dim = currentDimension();
  const mine = (getMemory().places ?? []).find((p) => p.kind === "mine" && p.name === "shelter mine" && p.dimension === dim);
  const home = (getMemory().places ?? []).find((p) => p.kind === "basement" && p.dimension === dim);
  if (!mine || mine.details?.["exhausted"] !== true || Date.now() - lookedInVain < LOOK_AGAIN_MS) return false;
  return !!home && Math.hypot(mine.x - home.x, mine.z - home.z) <= 16;
}

/** True when its mine is dug out and its next one isn't begun: a mine entrance house comes before any other building. */
export async function mineEntranceWanted(): Promise<boolean> {
  const { mineRecord, ownEntrance } = await import("../skills/mine");
  const rec = mineRecord();
  return rec !== null && rec.exhausted && !ownEntrance(rec);
}

/** The way its new mine's stairs go: the other way from its old one's. */
export async function newMineDirection(): Promise<DirectionType | null> {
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
 * Level ground for its mine entrance house, `side` a side: on the far side
 * of the old mine's mouth from its stairs (the new stairs go on away from
 * them), LEAST_OFF to MOST_OFF blocks off, the nearest that's good. Null
 * when there's none in sight.
 */
export async function entranceSite(side: number): Promise<{ x: number; y: number; z: number } | null> {
  const { mineRecord } = await import("../skills/mine");
  const { bestSite, liveGround } = await import("./site");
  const { topAt } = await import("./land");
  const rec = mineRecord();
  if (!rec) return null;
  const away = OFFSET[OPPOSITE[rec.direction]];
  for (let off = LEAST_OFF + side; off <= MOST_OFF; off += LOOK_STEP) {
    const x = rec.start.x + away.x * off;
    const z = rec.start.z + away.z * off;
    // (the ground there, not the old mine's height: it was a hill 20 higher)
    const top = topAt(x, z, rec.start.y, GROUND_UP, GROUND_DOWN);
    if (!top) continue; // out of sight, wet or built on
    const centre = { x, y: top.y, z };
    const site = bestSite(side, side, centre, LOOK_STEP, liveGround(centre), 4);
    if (!site) continue;
    const mid = { x: site.x + side / 2, z: site.z + side / 2 };
    if (Math.hypot(mid.x - rec.start.x, mid.z - rec.start.z) < LEAST_OFF) continue;
    if (stairsWet({ x: Math.floor(mid.x), y: site.y + 1, z: Math.floor(mid.z) }, OPPOSITE[rec.direction])) continue;
    return site;
  }
  return null;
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
  await updateMemory({ places });
  console.log(`Mine: my new mine starts at ${start.x}, ${start.y}, ${start.z}, its stairs going ${dir}; the old one is kept as my first mine.`);
}
