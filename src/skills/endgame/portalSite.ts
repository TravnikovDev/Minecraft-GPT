// Path: src/skills/endgame/portalSite.ts
// Where its Nether portal goes, and the safe spot round its other side.
// In the overworld: PORTAL_FROM_HOME blocks from its shelter (near enough
// for quick trips, far enough that what comes through doesn't land at its
// door), on level open ground off its fields, houses, cliffs and everything
// it keeps, with a cobblestone floor of 4 by 5 under it. In the Nether: a
// floor and walls round its portal, with a way out, so it doesn't step out
// into lava or a drop.

import { Vec3 } from "vec3";
import { bot } from "../../core/body";
import { breathe } from "../../core/chunks";
import { byACliff } from "../../core/cliffs";
import { isCommandCancelled } from "../../core/commandContext";
import { forbiddenAt } from "../../core/forbidden";
import { nearMonument } from "../../core/monuments";
import { isProtected, protectCells } from "../../core/movements";
import { isUpTop } from "../../core/overGround";
import { knownBlock } from "../../core/primitives";
import { fail, ok, type ActionResult } from "../../core/result";
import { nearMyHouses } from "../../building/myHouse";
import { getPlaces } from "../../managers/persistenceManager";
import { portalFrame, type Axis, type P3 } from "./geometry";
import { count, dimensionNow, endgame, noteEndgame } from "./state";

/** How far from its shelter its portal stands. */
export const PORTAL_FROM_HOME = { least: 10, most: 30 };
const OFF_HOUSES = 3;
const OFF_FIELDS = 2;
// Blocks it builds with, in this order
const BUILD_WITH = ["cobblestone", "cobbled_deepslate", "netherrack", "blackstone"];

const cell = (inner: P3, axis: Axis, i: number, j: number, dy: number): P3 =>
  axis === "x" ? { x: inner.x + i, y: inner.y + dy, z: inner.z + j } : { x: inner.x + j, y: inner.y + dy, z: inner.z + i };
const v = (p: P3): Vec3 => new Vec3(p.x, p.y, p.z);

/** The floor under a portal (`inner`: its lower-left inside cell): 4 along it, 5 across, under its bottom row. Pure. */
export function floorOf(inner: P3, axis: Axis): P3[] {
  const out: P3[] = [];
  for (let i = -1; i <= 2; i++) for (let j = -2; j <= 2; j++) out.push(cell(inner, axis, i, j, -2));
  return out;
}

/** What must be open over its floor: the frame, its supports, inside it and the cells in front and behind. Pure. */
export function roomOver(inner: P3, axis: Axis): P3[] {
  const out: P3[] = [];
  for (let i = -1; i <= 2; i++) for (let j = -2; j <= 2; j++) for (let dy = -1; dy <= 3; dy++) out.push(cell(inner, axis, i, j, dy));
  return out;
}

/** The four cobblestone supports that hold its frame up while it's built. Pure. */
export function supportsOf(inner: P3, axis: Axis): P3[] {
  return [cell(inner, axis, -1, 0, -1), cell(inner, axis, 2, 0, -1), cell(inner, axis, -1, 0, 3), cell(inner, axis, 2, 0, 3)];
}

/**
 * The safe spot round a portal in the Nether: its floor (two rows in front
 * and behind, under where it stands), and walls round it 3 high, but for a
 * way out 2 wide and 2 high on one side. Pure.
 */
export function netherSpot(inner: P3, axis: Axis): { floor: P3[]; walls: P3[] } {
  const floor: P3[] = [];
  const walls: P3[] = [];
  for (let i = -1; i <= 2; i++) for (const j of [-2, -1, 1, 2]) floor.push(cell(inner, axis, i, j, -1));
  for (let i = -2; i <= 3; i++)
    for (let j = -3; j <= 3; j++) {
      if (i !== -2 && i !== 3 && j !== -3 && j !== 3) continue;
      for (let dy = 0; dy <= 2; dy++) {
        if (j === 3 && (i === 0 || i === 1) && dy <= 1) continue; // the way out
        walls.push(cell(inner, axis, i, j, dy));
      }
      floor.push(cell(inner, axis, i, j, -1));
    }
  return { floor, walls };
}

const isOpen = (p: P3): boolean => {
  const b = knownBlock(v(p));
  return b !== null && b.boundingBox === "empty" && !/^(water|lava)$/.test(b.name);
};
const isGround = (p: P3): boolean => {
  const b = knownBlock(v(p));
  return b !== null && b.boundingBox === "block" && !/leaves|_log$|_wood$/.test(b.name);
};
const inField = (p: P3): boolean =>
  getPlaces("farm").some((f) => Math.max(Math.abs(p.x - f.x), Math.abs(p.z - f.z)) <= Number(f.details?.["reserve"] ?? f.details?.["half"] ?? 4) + OFF_FIELDS);

/** True where its portal may stand, with its floor at the ground's level (or a block over it). */
function fits(inner: Vec3, axis: Axis): boolean {
  const floor = floorOf(inner, axis);
  // Level: each floor cell is ground, or open with ground right under it
  if (!floor.every((f) => isGround(f) || (isOpen(f) && isGround({ ...f, y: f.y - 1 })))) return false;
  if (!roomOver(inner, axis).every(isOpen)) return false;
  return floor.every((f) => {
    const p = v(f);
    return !isProtected(p) && forbiddenAt(p) === null && !inField(f) && !nearMyHouses(p, OFF_HOUSES) && !nearMonument(p) && isUpTop(p.offset(0, 1, 0)) && !byACliff(f.x, f.z, f.y);
  });
}

/** The ground's top at a column, near `y`; null when there's none in reach. */
function groundAt(x: number, z: number, y: number): number | null {
  for (let at = y + 12; at >= y - 12; at--) if (isGround({ x, y: at, z }) && isOpen({ x, y: at + 1, z })) return at;
  return null;
}

/** The nearest place for its portal round `home` (its shelter), PORTAL_FROM_HOME off; null when there's none, undefined once stopped. */
export async function findSite(home: P3): Promise<{ inner: Vec3; axis: Axis } | null | undefined> {
  for (let r = PORTAL_FROM_HOME.least; r <= PORTAL_FROM_HOME.most; r++) {
    for (let dx = -r; dx <= r; dx++) {
      for (let dz = -r; dz <= r; dz++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        const x = Math.floor(home.x) + dx;
        const z = Math.floor(home.z) + dz;
        const top = groundAt(x, z, Math.floor(home.y));
        if (top === null) continue;
        const inner = new Vec3(x, top + 2, z);
        for (const axis of ["x", "z"] as Axis[]) if (fits(inner, axis)) return { inner, axis };
      }
      await breathe();
      if (isCommandCancelled() || !bot.entity) return undefined;
    }
  }
  return null;
}

/** The portal it stands in or by, from the blocks round `near`: its lower-left inside cell and axis. */
export function portalAt(near: P3, range = 3): { inner: Vec3; axis: Axis } | null {
  const cells: Vec3[] = [];
  const c = v(near).floored();
  for (let dx = -range; dx <= range; dx++)
    for (let dy = -range; dy <= range; dy++)
      for (let dz = -range; dz <= range; dz++) if (knownBlock(c.offset(dx, dy, dz))?.name === "nether_portal") cells.push(c.offset(dx, dy, dz));
  if (cells.length === 0) return null;
  const axis: Axis = new Set(cells.map((p) => p.x)).size > 1 ? "x" : "z";
  const inner = new Vec3(Math.min(...cells.map((p) => p.x)), Math.min(...cells.map((p) => p.y)), Math.min(...cells.map((p) => p.z)));
  return { inner, axis };
}

/** Its portals' blocks, and what's round them, are off limits to its walks and digging. */
export function protectPortals(): void {
  const e = endgame();
  const cells: P3[] = [];
  if (e.overworldPortal && e.overworldAxis) {
    const { frame, inside } = portalFrame(e.overworldPortal, e.overworldAxis);
    cells.push(...frame, ...inside, ...floorOf(e.overworldPortal, e.overworldAxis));
  }
  if (e.netherPortal && e.netherAxis) {
    const { frame, inside } = portalFrame(e.netherPortal, e.netherAxis);
    const spot = netherSpot(e.netherPortal, e.netherAxis);
    cells.push(...frame, ...inside, ...spot.floor, ...spot.walls);
  }
  if (cells.length > 0) protectCells(cells, "portal");
}

const buildingBlock = (): string | null => BUILD_WITH.find((name) => count(name) > 0) ?? null;

/**
 * The safe spot round its portal in the Nether, once it's there: a floor
 * where there's none (or lava), and walls where it's open, with its way out.
 * Ok once it all stands; it's done again on the next visit when it ran out.
 */
export async function secureNetherSide(): Promise<ActionResult> {
  if (dimensionNow() !== "the_nether" || !bot.entity) return fail("refused", "I'm not in the Nether");
  const found = portalAt(bot.entity.position) ?? (endgame().netherPortal ? portalAt(endgame().netherPortal!) : null);
  if (!found) return fail("not_found", "I can't see my portal from here");
  const { inner, axis } = found;
  const at = { x: inner.x, y: inner.y, z: inner.z };
  if (!endgame().netherAxis || endgame().netherPortal?.x !== at.x || endgame().netherPortal?.y !== at.y || endgame().netherPortal?.z !== at.z) await noteEndgame({ netherPortal: at, netherAxis: axis });
  const { floor, walls } = netherSpot(inner, axis);
  const { placeBlockResult } = await import("../../actions/blockPlacing");
  let missing = 0;
  for (const p of [...floor, ...walls.sort((a, b) => a.y - b.y)]) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    const b = knownBlock(v(p));
    if (b && b.boundingBox === "block") continue;
    const block = buildingBlock();
    if (!block) {
      missing++;
      continue;
    }
    if (!(await placeBlockResult(block, p.x, p.y, p.z)).ok) missing++;
  }
  protectPortals();
  if (missing > 0) return fail("missing_items", `${missing} blocks of the safe spot round my portal aren't there yet`);
  await noteEndgame({ netherSafe: true });
  console.log(`Nether: the safe spot round my portal at ${inner} stands.`);
  return ok();
}
