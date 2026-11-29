// Path: src/building/depot.ts
// Its store by a house it builds: two chests and a crafting table, on the
// ground beside it. What many layers are made of is brought there together,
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

export type Depot = { table: P3; chests: P3[] };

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

/**
 * Where it goes: three cells in a row along a wall, on level open ground,
 * with the same ground in front of them (away from the house). The nearest
 * to `from`, close to the walls first. Null when there's no such place.
 */
export function depotPlace(h: Box, from: P3): Place | null {
  const free = (p: P3): boolean => !forbiddenAt(vec(p)) && !isProtected(p) && !isProtected({ ...p, y: p.y - 1 });
  for (const out of FROM_WALLS) {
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
  const place = depotPlace(h, bot.entity.position);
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
  return { table, chests };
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
  return d.chests.every((p) => !chestAt(p)) && knownBlock(vec(d.table))?.name !== "crafting_table";
}
