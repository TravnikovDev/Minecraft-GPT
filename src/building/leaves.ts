// Path: src/building/leaves.ts
// Leaves for a house's hedges and bushes. Only shears give the block itself
// (broken by hand, a leaf drops nothing), so they're cut with shears from the
// trees round its place: a tree's own leaves, low enough to reach from the
// ground. Leaves someone put there, its own hedges too, are never taken: the
// game marks those (`persistent`), and they don't fall with a tree.

import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { catalog } from "../core/catalog";
import { breathe, columnAt, statesIn, statesOf } from "../core/chunks";
import { isCommandCancelled } from "../core/commandContext";
import { forbiddenAt } from "../core/forbidden";
import { isProtected } from "../core/movements";
import { overGround } from "../core/overGround";
import { breakBlock, carried, goTo, knownBlock, withinReach } from "../core/primitives";
import { wasStopped, type ActionResult } from "../core/result";

type P3 = { x: number; y: number; z: number };

/** Where it gets what a pair of shears takes: how many it has near, and a way to fetch them. */
export type Stores = { stored: (item: string) => number; fetch: (item: string, n: number) => Promise<number> };

export const SHEARS = "shears";
// What a pair takes
const SHEARS_IRON = 2;

/** True for a block of leaves. Pure. */
export const isLeaves = (name: string): boolean => /^[a-z_]+_leaves$/.test(name);

/** True when it has shears, or the iron for a pair, among `all` it has. Pure. */
export const shearsAtHand = (all: Map<string, number>): boolean => (all.get(SHEARS) ?? 0) > 0 || (all.get("iron_ingot") ?? 0) >= SHEARS_IRON;

// How far round its place it looks for them, and how many it looks at
const RANGE = 32;
const MOST_SEEN = 1500;
// How far over the ground a leaf may be to be cut from it
const UP = 4;
// How near it walks, how far round it picks up, and how far round one it couldn't get the rest is left too
const NEAR = 3;
const ROUND = 6;
// Places it gets nothing at before it leaves the rest
const MOST_MISSED = 4;

/** How far over the ground a leaf is: down its column to the first block that's no leaf or log (99 with none near). */
function heightOver(p: Vec3): number {
  for (let d = 1; d <= UP; d++) {
    const b = knownBlock(p.offset(0, -d, 0));
    if (!b) return 99;
    if (b.boundingBox === "block" && !/_(leaves|log)$/.test(b.name)) return d;
  }
  return 99;
}

function canCut(name: string, p: Vec3, left: Vec3[]): boolean {
  const b = knownBlock(p);
  if (b?.name !== name || b.getProperties()["persistent"] === true) return false;
  if (isProtected(p) || forbiddenAt(p) !== null || left.some((l) => l.distanceTo(p) <= ROUND)) return false;
  return heightOver(p) <= UP;
}

/** A tree's own leaves of that kind round `centre` that can be cut from the ground, the nearest to it first. */
function lowLeaves(name: string, centre: P3, left: Vec3[]): Vec3[] {
  const id = bot.registry.blocksByName[name]?.id;
  if (id === undefined) return [];
  const feet = bot.entity.position;
  return bot
    .findBlocks({ matching: id, point: new Vec3(centre.x, centre.y, centre.z), maxDistance: RANGE, count: MOST_SEEN })
    .filter((p) => canCut(name, p, left))
    .sort((a, b) => a.distanceTo(feet) - b.distanceTo(feet));
}

/** The chest with the shears can be well away from both the shelter and the plot. */
async function treeNearShears(name: string, feet: Vec3, left: Vec3[]): Promise<Vec3 | null> {
  const states = statesOf([name]);
  let best: Vec3 | null = null;
  let range = TREES_WITHIN;
  for (let x = (feet.x - TREES_WITHIN) >> 4; x <= (feet.x + TREES_WITHIN) >> 4; x++) {
    for (let z = (feet.z - TREES_WITHIN) >> 4; z <= (feet.z + TREES_WITHIN) >> 4; z++) {
      if (isCommandCancelled()) return null;
      const column = columnAt(x, z);
      if (!column) continue;
      for (const { at } of statesIn(column, x, z, states, feet.y - TREES_WITHIN, feet.y + TREES_WITHIN)) {
        const distance = at.distanceTo(feet);
        if (distance > range || !canCut(name, at, left)) continue;
        best = at;
        range = distance;
      }
      await breathe();
    }
  }
  return best;
}

/** Shears in its bag: its own from its chests, else a pair made of the iron it has. False with neither. */
export async function takeShears(stores: Stores): Promise<boolean> {
  if (carried(SHEARS) > 0) return true;
  if (stores.stored(SHEARS) > 0) await stores.fetch(SHEARS, 1);
  if (carried(SHEARS) > 0) return true;
  // (only out of the iron it has: never a trip to its mine for a pair)
  const short = SHEARS_IRON - carried("iron_ingot");
  if (short > 0 && stores.stored("iron_ingot") >= short) await stores.fetch("iron_ingot", short);
  if (carried("iron_ingot") < SHEARS_IRON) return false;
  const { craftNow } = await import("../actions/craftPlanner");
  const made = await craftNow(SHEARS, 1);
  console.log(made.ok ? "Building: made shears, for leaves." : "Building: couldn't make shears.");
  return carried(SHEARS) > 0;
}

/**
 * Cuts leaves of a kind with shears from the trees round `centre`, as long as
 * it's short of them: up to the nearest low one, then every one in reach from
 * there. Why not, when it's still short.
 */
export async function cutLeaves(name: string, short: () => number, centre: P3, stores: Stores, home?: P3 | null): Promise<string | null> {
  if (short() <= 0) return null;
  if (!(await takeShears(stores))) return "I have no shears, and no 2 iron ingots to make a pair";
  let whereEquipped = home ? bot.entity.position.floored() : null;
  const { pickupNearbyItems } = await import("../actions/pickup");
  const left: Vec3[] = [];
  let wornOut = false;
  while (short() > 0 && left.length < MOST_MISSED && !wornOut && !isCommandCancelled()) {
    const [next] = lowLeaves(name, centre, left);
    // A cleared plot can be far from the trees round the shelter.
    if (!next && home) {
      centre = home;
      home = null;
      continue;
    }
    if (!next && whereEquipped) {
      const tree = await treeNearShears(name, whereEquipped, left);
      whereEquipped = null;
      if (!tree) break;
      centre = tree;
      continue;
    }
    if (!next) break;
    const before = short();
    const there = await overGround(async (): Promise<ActionResult> => {
      const walked = await goTo(new pf.goals.GoalNear(next.x, next.y, next.z, NEAR));
      if (!walked.ok) return walked;
      let cut = 0;
      for (const p of [next, ...lowLeaves(name, centre, left).filter((q) => !q.equals(next) && withinReach(q))]) {
        if (cut >= before || isCommandCancelled()) break;
        const broken = await breakBlock(p, { holding: SHEARS, allowWithoutHarvest: true });
        if (broken.ok && !broken.value.alreadyGone) cut++;
        else if (!broken.ok && broken.reason === "missing_items") {
          wornOut = true;
          break;
        }
      }
      if (cut > 0) await pickupNearbyItems(bot, ROUND);
      return walked;
    });
    if (wasStopped(there)) return null;
    if (short() >= before) left.push(next);
  }
  if (short() <= 0) return null;
  return wornOut ? "my shears wore out" : `no more ${name.replace(/_/g, " ")} I can reach from the ground`;
}

// For a stock of leaves: how far round it the trees may stand, and how many of them it goes to
const TREES_WITHIN = 64;
const MOST_TREES = 6;
const leavesCarried = (): number => bot.inventory.items().filter((i) => isLeaves(i.name)).reduce((n, i) => n + i.count, 0);

/**
 * Leaves for its stock, before a building is asked for: up to `n`, cut with
 * shears from the nearest trees round where it stands, wherever those are
 * (the open land of its site may have none). How many it got.
 */
export async function cutLeavesNear(n: number, stores: Stores): Promise<number> {
  if (n <= 0) return 0;
  if (!(await takeShears(stores))) {
    console.log("Building: no shears and no 2 iron ingots for a pair; no leaves for now.");
    return 0;
  }
  const had = leavesCarried();
  const been: Vec3[] = [];
  for (let tree = 0; tree < MOST_TREES && leavesCarried() - had < n && !isCommandCancelled(); tree++) {
    const feet = bot.entity.position;
    // (not a mineshaft's: only what stands up on the ground)
    const trunk = bot
      .findBlocks({ matching: (b) => catalog().isTreeLog(b.name), maxDistance: TREES_WITHIN, count: 300 })
      .find((p) => p.y >= feet.y - 8 && !been.some((b) => b.distanceTo(p) < 10));
    if (!trunk) break;
    been.push(trunk);
    const leaf = bot.findBlocks({ matching: (b) => isLeaves(b.name), point: trunk, maxDistance: 6, count: 1 })[0];
    const name = leaf && knownBlock(leaf)?.name;
    if (!name) continue;
    const why = await cutLeaves(name, () => n - (leavesCarried() - had), trunk, stores);
    if (why) console.log(`Building: leaves at ${trunk}: ${why}.`);
  }
  return leavesCarried() - had;
}
