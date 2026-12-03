// Path: src/building/depot.ts
// Its store by a house it builds: two chests and a crafting table, on the
// ground beside it, with cobblestone behind it, at its sides and over it,
// for creepers (its front stays open). What many layers are made of is brought there together,
// so they're crafted and built one after another with no trips between. Once
// the house is finished, what's left goes home and the store is taken away.

import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { isCommandCancelled } from "../core/commandContext";
import { forbiddenAt } from "../core/forbidden";
import { isProtected } from "../core/movements";
import { overGround } from "../core/overGround";
import { breakBlock, carried, goTo, knownBlock, placeBlockAt } from "../core/primitives";
import { describeFailure } from "../core/result";
import { isChestAt, loadChests } from "../core/session";
import { openSky } from "../core/underRock";
import { currentDimension } from "../actions/perception";
import { pickupNearbyItems } from "../actions/pickup";
import { noteChest, takeItems } from "../actions/storage";
import { saveCraftingTableLocation } from "../managers/persistenceManager";
import { groundCellAt, groundSpot, type GroundCell } from "../skills/lighting";
import type { Box } from "./lights";
import type { P3 } from "./pieces";

/** `front`: the way it opens (away from the house); `cover`: the blocks it put round it. */
export type Depot = { table: P3; chests: P3[]; front?: { x: number; z: number }; cover?: P3[] };

// How far from its walls (it builds from right beside them), and how much
// higher or lower than the house it may stand
const FROM_WALLS = [4, 5, 6, 7, 3];
const LEVEL = 4;

const vec = (p: P3): Vec3 => new Vec3(p.x, p.y, p.z);
const chestAt = (p: P3): boolean => knownBlock(vec(p))?.name === "chest";

/** Open ground under the sky, never a cave's floor under it. */
const look = (x: number, y: number, z: number): GroundCell => {
  const cell = groundCellAt(x, y, z);
  return cell?.open && !openSky({ x, y, z }) ? { ...cell, open: false } : cell;
};

type Place = { row: P3[]; front: P3 };

// What's put round it, and how high. Its roof is a block over the chests:
// they don't open with one right on them
// (cobbled deepslate does as well: its deep floors give nothing else, and nobody sees it behind the store)
const COVERS = ["cobblestone", "cobbled_deepslate"];
const ROOF = 2;
/** How many blocks go round it. */
export const COVER_BLOCKS = 24;
// With its cover it stands this far from the house at least: it builds from the ground between them
const COVERED_FROM = 4;

/**
 * The cells round a store (its `row` of chests and table) that are closed:
 * behind it with the corners, both its sides, and over it. From the bottom
 * up, its roof last; nothing in front, nor right over the chests. Pure.
 */
export function coverCells(row: P3[], front: { x: number; z: number }): P3[] {
  const [first, last] = [row[0]!, row[row.length - 1]!];
  const along = { x: Math.sign(last.x - first.x), z: Math.sign(last.z - first.z) };
  const cells: P3[] = [];
  for (let up = 0; up <= ROOF; up++) {
    for (let i = -1; i <= row.length; i++) cells.push({ x: first.x + along.x * i - front.x, y: first.y + up, z: first.z + along.z * i - front.z });
    cells.push({ x: first.x - along.x, y: first.y + up, z: first.z - along.z }, { x: last.x + along.x, y: last.y + up, z: last.z + along.z });
  }
  return [...cells, ...row.map((p) => ({ ...p, y: p.y + ROOF }))];
}

/** True with room for all of it: open, and on the ground. */
const roomForCover = (row: P3[], front: { x: number; z: number }): boolean =>
  coverCells(row, front).every((p) => look(p.x, p.y, p.z)?.open && !isProtected(p) && !forbiddenAt(vec(p)) && (p.y > row[0]!.y || look(p.x, p.y - 1, p.z)?.ground));

/**
 * Where it goes: three cells in a row along a wall, on level open ground,
 * with the same ground in front of them (away from the house), and room for
 * its cover (`covered`). The nearest to `from`, close to the walls first.
 * Null when there's no such place.
 */
export function depotPlace(h: Box, from: P3, covered = false): Place | null {
  const free = (p: P3): boolean => !forbiddenAt(vec(p)) && !isProtected(p) && !isProtected({ ...p, y: p.y - 1 });
  for (const out of FROM_WALLS.filter((n) => !covered || n >= COVERED_FROM)) {
    const places: Place[] = [];
    const along = (n: number, cell: (i: number) => { x: number; z: number }, front: { x: number; z: number }): void => {
      for (let i = 0; i + 2 < n; i++) {
        const row = [0, 1, 2].map((k) => {
          const c = cell(i + k);
          return groundSpot(c.x, c.z, h.y + 1, look, LEVEL);
        });
        const y = row[0]?.y;
        if (y === undefined || row.some((p) => p === null || p.y !== y || !free(p))) continue;
        const before = row.map((p) => ({ x: p!.x + front.x, y, z: p!.z + front.z }));
        if (before.some((p) => !look(p.x, p.y, p.z)?.open || !look(p.x, p.y + 1, p.z)?.open || !look(p.x, p.y - 1, p.z)?.ground)) continue;
        if (covered && !roomForCover(row as P3[], front)) continue;
        places.push({ row: row as P3[], front: { x: front.x, y: 0, z: front.z } });
      }
    };
    along(h.width, (i) => ({ x: h.x + i, z: h.z - out }), { x: 0, z: -1 });
    along(h.width, (i) => ({ x: h.x + i, z: h.z + h.depth - 1 + out }), { x: 0, z: 1 });
    along(h.depth, (i) => ({ x: h.x - out, z: h.z + i }), { x: -1, z: 0 });
    along(h.depth, (i) => ({ x: h.x + h.width - 1 + out, z: h.z + i }), { x: 1, z: 0 });
    const far = (p: Place): number => Math.hypot(p.row[1]!.x - from.x, p.row[1]!.z - from.z);
    const [best] = places.sort((a, b) => far(a) - far(b));
    if (best) return best;
  }
  return null;
}

/** Puts it up, with the two chests and the table it carries. Null when it couldn't (what it did put down stays its own). */
export async function putUpDepot(h: Box): Promise<Depot | null> {
  // (with no room for all of its cover anywhere, as much of it as goes)
  const place = depotPlace(h, bot.entity.position, true) ?? depotPlace(h, bot.entity.position);
  if (!place) {
    console.log("Building: no level ground by the house for a store.");
    return null;
  }
  const chests = place.row.slice(0, 2);
  const table = place.row[2]!;
  const front = vec(place.front);
  const there = await overGround(() => goTo(new pf.goals.GoalBlock(place.row[1]!.x + front.x, place.row[1]!.y, place.row[1]!.z + front.z)));
  if (!there.ok) {
    console.log(`Building: couldn't get to the place for my store (${describeFailure(there)}).`);
    return null;
  }
  for (const [name, p] of [["chest", chests[0]!], ["chest", chests[1]!], ["crafting_table", table]] as const) {
    if (isCommandCancelled()) return null;
    // (a plant there)
    const now = knownBlock(vec(p));
    if (now && now.name !== "air" && now.boundingBox === "empty") await breakBlock(vec(p), { allowWithoutHarvest: true });
    // It faces whoever put it down: looking at the house, it opens away from it
    const put = await placeBlockAt(name, vec(p), { against: new Vec3(0, -1, 0), look: front.scaled(-1) });
    if (!put.ok) {
      console.log(`Building: couldn't put the ${name.replace(/_/g, " ")} of my store down (${describeFailure(put)}).`);
      return null;
    }
    const block = knownBlock(vec(p));
    if (name === "chest" && block) await noteChest(block, "placed");
    if (name === "crafting_table") await saveCraftingTableLocation(p, currentDimension());
  }
  return { table, chests, front: { x: front.x, z: front.z } };
}

/** In front of the middle of it: all of its cover is in reach from there. */
const inFront = (d: Depot, front: { x: number; z: number }): pf.goals.Goal => {
  const middle = d.chests[1] ?? d.table;
  return new pf.goals.GoalBlock(middle.x + front.x, middle.y, middle.z + front.z);
};

/**
 * Puts what's missing of its cover up, out of what it carries and what's in
 * it. Natural ground that's there already does. `save`: keeps the blocks it
 * put there, each as it goes up. `short`: there weren't enough blocks.
 */
export async function coverDepot(d: Depot, goOn: () => boolean, save: (cover: P3[]) => Promise<void>): Promise<{ put: number; short: boolean }> {
  const { front } = d;
  if (!front) return { put: 0, short: false };
  const open = (p: P3): boolean => {
    const b = knownBlock(vec(p));
    return b !== null && b.boundingBox === "empty" && !/^(water|lava|bubble_column)$/.test(b.name);
  };
  const todo = coverCells([...d.chests, d.table], front).filter(open);
  if (todo.length === 0) return { put: 0, short: false };
  // The kind it has the most of, on it and in its store
  const stock = depotStock(d.chests);
  const COVER = [...COVERS].sort((a, b) => carried(b) + (stock.get(b) ?? 0) - (carried(a) + (stock.get(a) ?? 0)))[0]!;
  if (carried(COVER) < todo.length) await fromDepot(d.chests, COVER, todo.length - carried(COVER));
  if (carried(COVER) < todo.length || !goOn()) return { put: 0, short: true };
  const there = await overGround(() => goTo(inFront(d, front)));
  if (!there.ok) {
    console.log(`Building: couldn't get to my store to cover it (${describeFailure(there)}).`);
    return { put: 0, short: false };
  }
  const cover = [...(d.cover ?? [])];
  let put = 0;
  for (const p of todo) {
    if (!goOn()) break;
    // (a plant or a torch there)
    const now = knownBlock(vec(p));
    if (now && !/air$/.test(now.name)) await breakBlock(vec(p), { allowWithoutHarvest: true });
    const done = await placeBlockAt(COVER, vec(p));
    if (!done.ok) {
      console.log(`Building: ${COVER} of my store's cover at ${vec(p)} isn't in: ${describeFailure(done)}.`);
      continue;
    }
    put++;
    if (!cover.some((c) => vec(c).equals(vec(p)))) cover.push(p);
    await save([...cover]);
  }
  console.log(`Building: ${put} of ${todo.length} blocks of ${COVER.replace(/_/g, " ")} up round my store.`);
  return { put, short: false };
}

/** Takes its cover away, from the top: only the blocks it put there. True when all of them are gone. */
export async function takeCoverDown(d: Depot, goOn: () => boolean): Promise<boolean> {
  const up = (): P3[] => (d.cover ?? []).filter((p) => COVERS.includes(knownBlock(vec(p))?.name ?? "")).sort((a, b) => b.y - a.y);
  if (!d.front || up().length === 0) return true;
  await overGround(() => goTo(inFront(d, d.front!)));
  for (const p of up()) {
    if (!goOn()) return false;
    const done = await breakBlock(vec(p), { allowWithoutHarvest: true });
    if (done.ok || !goOn()) continue;
    // Out of reach from there
    if ((await overGround(() => goTo(new pf.goals.GoalNear(p.x, d.table.y, p.z, 2)))).ok) await breakBlock(vec(p), { allowWithoutHarvest: true });
  }
  if (goOn()) await pickupNearbyItems(bot, 8);
  return up().length === 0;
}

/** True when its chests still stand, as far as can be seen. */
export const depotStands = (d: Depot): boolean => d.chests.some((p) => knownBlock(vec(p)) === null || chestAt(p));

/** What's in it, as last seen. */
export function depotStock(chests: P3[]): Map<string, number> {
  const out = new Map<string, number>();
  const dimension = currentDimension();
  for (const c of loadChests().filter((k) => chests.some((p) => isChestAt(k, { ...p, dimension }))))
    for (const [name, n] of Object.entries(c.contents ?? {})) out.set(name, (out.get(name) ?? 0) + n);
  return out;
}

/** Takes up to `n` more of an item out of it. */
export async function fromDepot(chests: P3[], item: string, n: number): Promise<void> {
  const target = carried(item) + n;
  for (const p of chests) {
    const block = carried(item) < target && !isCommandCancelled() && chestAt(p) ? knownBlock(vec(p)) : null;
    if (block) await takeItems([{ name: item, count: target - carried(item) }], true, block);
  }
}

// Trips home with what's left in it, at most
const MOST_TRIPS = 8;

/**
 * Takes it away: all that's in it home first, as many loads as it takes,
 * then the chests and the table. A chest is only broken once it has been
 * opened and seen empty; with no room for what's in one, it stays, as a
 * chest of its own. True when all of it is gone.
 */
export async function takeDownDepot(d: Depot, goOn: () => boolean, toSite: () => Promise<boolean>): Promise<boolean> {
  const empty = new Set<P3>();
  for (let trip = 0; trip < MOST_TRIPS; trip++) {
    if (!goOn() || !(await toSite())) return false;
    let got = 0;
    for (const p of d.chests.filter(chestAt)) {
      const took = await takeItems(null, true, knownBlock(vec(p))!);
      if (!goOn()) return false;
      if (!took || took.problem) continue;
      got += [...took.taken.values()].reduce((n, k) => n + k, 0);
      // (looked into just now, with nothing left in it)
      if (!took.full && depotStock([p]).size === 0) empty.add(p);
    }
    if (d.chests.filter(chestAt).every((p) => empty.has(p))) break;
    if (got === 0) return false;
    const { putAwayHaul } = await import("../skills/homeChores");
    await putAwayHaul();
  }
  if (!goOn() || !d.chests.filter(chestAt).every((p) => empty.has(p) && depotStock([p]).size === 0)) return false;
  for (const p of [...d.chests.filter(chestAt), ...(knownBlock(vec(d.table))?.name === "crafting_table" ? [d.table] : [])]) {
    if (!goOn()) return false;
    const there = await overGround(() => goTo(new pf.goals.GoalNear(p.x, p.y, p.z, 2)));
    if (there.ok) await breakBlock(vec(p), { allowWithoutHarvest: true });
  }
  await pickupNearbyItems(bot, 8);
  const uncovered = await takeCoverDown(d, goOn);
  return uncovered && d.chests.every((p) => !chestAt(p)) && knownBlock(vec(d.table))?.name !== "crafting_table";
}
