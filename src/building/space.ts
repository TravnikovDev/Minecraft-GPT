// Path: src/building/space.ts
// Room round a finished house or a field: SPACE blocks on every side at its own level,
// open to the sky, and a slope of one-block steps where the ground past them
// is higher. All of it from the top, like its fields; nothing built or
// planted is touched, nor the ground right beside it.

import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { isCommandCancelled } from "../core/commandContext";
import { isTheirs } from "../core/changes";
import { forbiddenAt } from "../core/forbidden";
import { comesDown, GROWTH } from "../core/growth";
import { isNatural, isProtected } from "../core/movements";
import { overGround } from "../core/overGround";
import { breakBlock, carried, knownBlock, placeBlockAt } from "../core/primitives";
import { forgetScaffold, isOwnScaffold } from "../core/scaffold";
import { describeFailure, wasStopped } from "../core/result";
import { findTrunk, isNaturalTree } from "../actions/forestry";
import { fellTree, leftStanding } from "../actions/gatherWood";
import { goToPosition } from "../actions/movement";
import { pickupNearbyItems } from "../actions/pickup";
import { takeDownScaffolding } from "../actions/scaffolding";
import { clearAt, within } from "./construct";
import { fillersFor, givenBy, groundRound, takeGround } from "./land";
import type { Box } from "./lights";
import type { P3 } from "./pieces";
import { fromChests } from "./supply";

/** Blocks kept clear on every side of a house or a field. */
export const SPACE = 3;
// How far past them the ground is cut into steps, and how high up it looks
const SLOPE = 6;
const TALL = 24;
// The deepest it's filled up; a deeper drop stays
const MOST_DEEP = 5;

/** A cell as this sees it (null: out of sight). "built": made or planted by someone, or kept. */
export type Seen = "ground" | "tree" | "open" | "liquid" | "built" | null;
export type SpaceWork = { empty: P3[]; fill: P3[]; trees: P3[]; unseen: boolean };

/**
 * What's to be dug (from the top) and filled (from the bottom) round a
 * house, and the trees that stand there. A column with anything built in it,
 * or right beside it, is left as it is. Past them, `slope` blocks out, the
 * ground is cut into steps. Pure over `look`.
 */
export function spaceWork(h: Box, look: (p: P3) => Seen, slope = SLOPE): SpaceWork {
  const work: SpaceWork = { empty: [], fill: [], trees: [], unseen: false };
  const floor = h.y; // the ground's own level: one walks on it
  const far = SPACE + slope;
  const out = (x: number, z: number): number => Math.max(h.x - x, x - (h.x + h.width - 1), h.z - z, z - (h.z + h.depth - 1), 0);
  const kept = new Set<string>();
  for (let x = h.x - far - 1; x <= h.x + h.width + far; x++)
    for (let z = h.z - far - 1; z <= h.z + h.depth + far; z++) {
      if (out(x, z) === 0) continue;
      // From the top down to the ground: what's built under it doesn't matter
      for (let y = floor + TALL; y >= floor - MOST_DEEP; y--) {
        const seen = look({ x, y, z });
        if (seen === null) work.unseen = true;
        if (y <= floor && seen === "ground") break;
        if (seen !== "built") continue;
        // (level with the ground it's footing, or a path)
        if (y !== floor) kept.add(`${x},${z}`);
        else break;
      }
    }
  const leave = (x: number, z: number): boolean => [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => kept.has(`${x + dx!},${z + dz!}`));
  for (let x = h.x - far; x < h.x + h.width + far; x++)
    for (let z = h.z - far; z < h.z + h.depth + far; z++) {
      const r = out(x, z);
      if (r === 0 || r > far || leave(x, z)) continue;
      for (let y = floor + Math.max(0, r - SPACE) + 1; y <= floor + TALL; y++) {
        const seen = look({ x, y, z });
        if (seen === "ground") work.empty.push({ x, y, z });
        else if (seen === "tree" && r <= SPACE) work.trees.push({ x, y, z });
      }
      // Ease a drop at the edge of the level ground into two descending
      // steps. Leave deep drops, water and the ground around fields alone.
      const step = Math.max(0, r - SPACE);
      if (step > 2 || (step > 0 && look({ x, y: floor, z }) !== "open")) continue;
      if (step === 2 && look({ x, y: floor - 1, z }) !== "open") continue;
      const column: P3[] = [];
      const level = floor - step;
      const depth = step ? 2 : MOST_DEEP;
      let y = level;
      for (; y >= level - depth && look({ x, y, z }) === "open"; y--) column.push({ x, y, z });
      if (column.length <= depth && look({ x, y, z }) === "ground") work.fill.push(...column);
    }
  work.empty.sort((a, b) => b.y - a.y);
  work.fill.sort((a, b) => a.y - b.y);
  return work;
}

const OPEN = /^((cave_|void_)?air|short_grass|grass|tall_grass|fern|large_fern|dead_bush|vine|snow|torch|wall_torch|dandelion|poppy|blue_orchid|allium|azure_bluet|[a-z]+_tulip|oxeye_daisy|cornflower|lily_of_the_valley|pink_petals|torchflower|sunflower|lilac|rose_bush|peony)$/;

// What low places may be filled with where it can't be seen: under the
// floor's level it's ground like any other, or a column it didn't finish
// would look built, and stay low
const STONE = ["cobblestone", "cobbled_deepslate"];

/** What's there, for a house whose floor is at `floor`. */
const seenFrom = (floor: number) => (p: P3): Seen => {
  const at = new Vec3(p.x, p.y, p.z);
  const b = knownBlock(at);
  if (!b) return null;
  if (b.name === "air" && p.y > floor) return "open";
  if (isProtected(p) || isTheirs(p) || forbiddenAt(at)) return "built";
  if (p.y <= floor && /^(torch|wall_torch)$/.test(b.name)) return "built";
  if (OPEN.test(b.name)) return "open";
  if (/^(water|lava|bubble_column)$/.test(b.name)) return "liquid";
  if (/_(log|leaves)$/.test(b.name) || GROWTH.test(b.name)) return "tree";
  // (its scaffolding in a low place is still to be filled, or kept as that)
  if (isOwnScaffold(at)) return p.y <= floor ? "open" : "ground";
  if (p.y < floor && STONE.includes(b.name)) return "ground";
  return isNatural(b.name) && b.boundingBox === "block" ? "ground" : "built";
};

/** Level by level, each on to its nearest. */
function inOrder(cells: P3[]): P3[] {
  const left = [...cells];
  const out: P3[] = [];
  let last: P3 = bot.entity.position;
  while (left.length > 0) {
    let best = 0;
    for (let i = 0; i < left.length && left[i]!.y === left[0]!.y; i++)
      if (Math.abs(left[i]!.x - last.x) + Math.abs(left[i]!.z - last.z) < Math.abs(left[best]!.x - last.x) + Math.abs(left[best]!.z - last.z)) best = i;
    last = left.splice(best, 1)[0]!;
    out.push(last);
  }
  return out;
}

// Its drops are picked up this often
const PICK_UP_EVERY = 24;
// Slots it wants free to begin with, and the most it fetches of one thing
const ROOMY = 16;
const MOST_FETCHED = 384;

/** The whole trees round it, from the ground, and the other plants that grow up there. */
async function fellTrees(trees: P3[], goOn: () => boolean): Promise<void> {
  const at = (p: Vec3) => bot.blockAt(p);
  await cutDown(trees.map((p) => new Vec3(p.x, p.y, p.z)), goOn);
  const seen = new Set<string>();
  for (const p of trees) {
    if (!goOn()) return;
    const log = at(new Vec3(p.x, p.y, p.z));
    if (!log || !log.name.endsWith("_log") || seen.has(log.position.toString())) continue;
    const trunk = findTrunk(log, at);
    for (const l of trunk) seen.add(l.position.toString());
    if (!isNaturalTree(trunk, at) || leftStanding(trunk, at)) continue;
    const foot = trunk[0]!.position;
    if (!(await overGround(() => goToPosition(foot.x, foot.y, foot.z, 2)))) continue;
    if (!(await overGround(() => fellTree(trunk)))) return;
    await takeDownScaffolding();
    await overGround(() => pickupNearbyItems(bot));
  }
}

/** The leaves and logs left round a house (within SPACE of its walls, from its floor to over its roof), broken. How many. */
async function clearLeaves(h: Box, goOn: () => boolean, notIn?: (p: P3) => boolean): Promise<number> {
  let n = 0;
  for (let y = h.y + h.height + 1; y > h.y; y--)
    for (let x = h.x - SPACE; x < h.x + h.width + SPACE; x++)
      for (let z = h.z - SPACE; z < h.z + h.depth + SPACE; z++) {
        if (!goOn()) return n;
        const p = new Vec3(x, y, z);
        const b = knownBlock(p);
        if (!b || !/_(leaves|log)$/.test(b.name) || isProtected(p) || isTheirs(p) || forbiddenAt(p)) continue;
        if ((await clearAt(p, h.y, notIn)).ok) n++;
      }
  if (n > 0) await overGround(() => pickupNearbyItems(bot, 12));
  return n;
}

/** The trees standing on a house's plot (its footprint and a block round it), felled whole before its ground is made ready. */
export async function fellTreesOn(h: Box, goOn: () => boolean): Promise<void> {
  const logs: P3[] = [];
  for (let x = h.x - 1; x <= h.x + h.width; x++)
    for (let z = h.z - 1; z <= h.z + h.depth; z++)
      for (let y = h.y - 2; y <= h.y + TALL; y++) if (knownBlock(new Vec3(x, y, z))?.name.endsWith("_log")) logs.push({ x, y, z });
  if (logs.length === 0) return;
  console.log(`Building: ${logs.length} logs of trees on the plot at ${h.x}, ${h.z}: felling them first.`);
  await fellTrees(logs, goOn);
}

/** Cuts down these of a biome's bigger plants (core/growth), the nearest first, by their lowest block. How many. */
export async function cutDown(plants: Vec3[], goOn: () => boolean): Promise<number> {
  const nameAt = (p: Vec3): string => knownBlock(p)?.name ?? "";
  let cut = 0;
  for (const p of inOrder(plants.filter((p) => GROWTH.test(nameAt(p)) && !comesDown(nameAt(p), nameAt(p.offset(0, -1, 0)))))) {
    if (!goOn()) break;
    const at = new Vec3(p.x, p.y, p.z);
    if (!GROWTH.test(nameAt(at))) continue; // (it went with another)
    const done = await overGround(async () => {
      const there = await within(at.y - 2, at);
      return there.ok ? breakBlock(at, { allowWithoutHarvest: true }) : there;
    });
    if (wasStopped(done)) break;
    if (done.ok && ++cut % PICK_UP_EVERY === 0) await overGround(() => pickupNearbyItems(bot, 8));
  }
  if (cut > 0) await overGround(() => pickupNearbyItems(bot, 12));
  return cut;
}

const BESIDE = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
const spotKey = (p: P3): string => `${p.x},${p.y},${p.z}`;

/**
 * What each place is filled with, the best first: the ground there is round
 * it. Only what nobody sees, with more of it or ground on every side and on
 * top, may be any stone. Pure over `ground` and `solid`.
 */
export function fillWith(fill: P3[], level: number, ground: (p: P3) => string | null, solid: (p: P3) => boolean): Map<string, string[]> {
  const filled = new Set(fill.map(spotKey));
  const covered = (p: P3): boolean => filled.has(spotKey(p)) || solid(p);
  const hidden = (p: P3): boolean =>
    p.y < level && covered({ ...p, y: p.y + 1 }) && BESIDE.every(([dx, dz]) => covered({ ...p, x: p.x + dx, z: p.z + dz }));
  const of = new Map<string, string[]>(); // by column
  return new Map(
    fill.map((p) => {
      const column = `${p.x},${p.z}`;
      let local = of.get(column);
      if (!local) of.set(column, (local = fillersFor(ground({ x: p.x, y: level, z: p.z }))));
      return [spotKey(p), hidden(p) ? [...STONE, ...local] : local];
    })
  );
}

/** True for an open place with the ground right over and under it. */
const isGap = (p: Vec3): boolean =>
  /^(cave_)?air$/.test(knownBlock(p)?.name ?? "") && [1, -1].every((dy) => knownBlock(p.offset(0, dy, 0))?.boundingBox === "block" && isNatural(knownBlock(p.offset(0, dy, 0))!.name));

/**
 * The stone it once filled low places round here with that shows, at a side:
 * it's changed for the ground there is round it. Only within its SPACE, and
 * only under the level, where nothing else puts it. With it, what's open
 * right under the top of the ground: from above that's no low place to fill.
 */
function patches(h: Box): P3[] {
  const out: P3[] = [];
  const open = (p: Vec3): boolean => knownBlock(p)?.boundingBox === "empty";
  for (let x = h.x - SPACE; x < h.x + h.width + SPACE; x++)
    for (let z = h.z - SPACE; z < h.z + h.depth + SPACE; z++) {
      if (x >= h.x && x < h.x + h.width && z >= h.z && z < h.z + h.depth) continue;
      for (let y = h.y - 1; y >= h.y - MOST_DEEP; y--) {
        const p = new Vec3(x, y, z);
        if (isOwnScaffold(p) || isProtected(p) || isTheirs(p) || forbiddenAt(p)) continue;
        const shows = STONE.includes(knownBlock(p)?.name ?? "") && BESIDE.some(([dx, dz]) => open(p.offset(dx, 0, dz)));
        if (shows || (y === h.y - 1 && isGap(p))) out.push({ x, y, z });
      }
    }
  return out;
}

/**
 * Makes the room round a house: its trees, then what's too high from the
 * top down, then what's too low from the bottom up, with the ground there is
 * round it (stone only where nobody sees it). `moved`: how many blocks; `left`: how many are still to
 * do. Null when it couldn't get there, or can't see all of it. `what`: what
 * it's round, for the log. `short`: it had nothing left to fill some with.
 * `notIn`: where it never stands to do it.
 */
export async function makeSpace(h: Box, goOn: () => boolean, toSite: () => Promise<boolean>, what = "house", slope = SLOPE, notIn?: (p: P3) => boolean): Promise<{ moved: number; left: number; short?: boolean } | null> {
  if (bot.inventory.emptySlotCount() < ROOMY) {
    await (await import("../skills/homeChores")).putAwayHaul();
    if (!goOn()) return null;
  }
  if (!(await toSite())) return null;
  const seenAt = seenFrom(h.y);
  const work = (): SpaceWork => spaceWork(h, seenAt, slope);
  const first = work();
  if (first.unseen) {
    console.log(`Space: some of the ground round the ${what} is out of sight.`);
    return null;
  }
  const old = patches(h);
  console.log(`Space: round the ${what} at ${h.x}, ${h.z}: ${first.empty.length} blocks to dig, ${first.fill.length} to fill, ${first.trees.filter((p) => knownBlock(new Vec3(p.x, p.y, p.z))?.name.endsWith("_log")).length} logs, ${old.length} old stone or gaps under the top to change.`);
  if (first.empty.length + first.fill.length + first.trees.length + old.length === 0) return { moved: 0, left: 0 };

  // What it's filled with, before it starts (digging gives some of it)
  const solidAt = (p: P3): boolean => knownBlock(new Vec3(p.x, p.y, p.z))?.boundingBox === "block";
  // (what round it is ground of its own making says nothing)
  const items = fillWith([...first.fill, ...old], h.y, (p) => groundRound(p), solidAt);
  // A gap and the stone beside it can hide each other on the plan.
  // Both repairs need local ground even when ordinary fill could use stone.
  const repairs = new Set(old.map(spotKey));
  const wants = new Map<string, number>();
  for (const [key, choices] of items) {
    const item = repairs.has(key) ? choices.find((name) => !STONE.includes(name)) : choices[0];
    if (item) wants.set(item, (wants.get(item) ?? 0) + 1);
  }
  const dugUp = first.empty.map((p) => knownBlock(new Vec3(p.x, p.y, p.z))?.name ?? "");
  for (const [item, n] of wants) {
    const want = Math.min(MOST_FETCHED, n);
    if (goOn() && carried(item) < want) await overGround(() => fromChests(item, want - carried(item), 96));
    // Off higher ground further away, less what digging here gives
    const here = dugUp.filter((name) => givenBy(item).includes(name)).length;
    if (goOn() && !STONE.includes(item) && carried(item) + here < want) await takeGround(item, () => want - here - carried(item), h, goOn);
  }
  // (what it has got by now is there for the next time)
  if (!goOn()) return { moved: 0, left: 1, short: true };
  if (!(await toSite())) return null;

  await fellTrees(first.trees, goOn);
  // What's left of trees there (leaves of those further out hanging over it,
  // as high as the house): taken away too, or they stood in its walls
  let moved = await clearLeaves(h, goOn, notIn);
  const dig = work();
  for (const [i, p] of inOrder(dig.empty).entries()) {
    if (!goOn()) return { moved, left: 1 };
    const target = new Vec3(p.x, p.y, p.z);
    const there = await within(h.y, target, target, [], notIn);
    if (!there.ok || !goOn() || seenAt(p) !== "ground") continue;
    const cleared = await breakBlock(target, { allowWithoutHarvest: true });
    if (wasStopped(cleared)) return { moved, left: 1 };
    if (cleared.ok) moved++;
    if (i % PICK_UP_EVERY === PICK_UP_EVERY - 1) await overGround(() => pickupNearbyItems(bot, 8));
  }
  if (dig.empty.length > 0) await overGround(() => pickupNearbyItems(bot, 12));

  let short = false; // of something to fill with
  const todo = work().fill;
  const fill = fillWith(todo, h.y, (p) => groundRound(p), solidAt);
  for (const p of inOrder(todo)) {
    if (!goOn()) return { moved, left: 1 };
    const item = fill.get(spotKey(p))!.find((name) => carried(name) > 0);
    if (!item) {
      short = true;
      continue;
    }
    const target = new Vec3(p.x, p.y, p.z);
    const under = target.offset(0, -1, 0);
    // Never over a hole that's still open
    if (knownBlock(under)?.boundingBox !== "block") continue;
    if (isOwnScaffold(target)) {
      if (fill.get(spotKey(p))!.includes(knownBlock(target)?.name ?? "")) {
        forgetScaffold(target); // it's the ground now
        moved++;
        continue;
      }
      if (wasStopped(await clearAt(target, p.y, notIn))) return { moved, left: 1 };
    }
    // Down to its level (a deep place's bottom is out of reach from above), and
    // near what it's placed against, the block under it
    const there = await within(p.y, target, under, [target], notIn);
    if (wasStopped(there)) return { moved, left: 1 };
    if (!there.ok) {
      console.log(`Space: no way to ${target}: ${describeFailure(there)}.`);
      continue;
    }
    if (seenAt(p) !== "open" || !goOn()) continue;
    const now = knownBlock(target);
    if (now && now.name !== "air" && now.boundingBox === "empty") await breakBlock(target, { allowWithoutHarvest: true });
    const put = await placeBlockAt(item, target);
    if (put.ok) moved++;
    else console.log(`Space: ${item} not placed at ${target}: ${describeFailure(put)}.`);
  }
  let undone = 0; // for want of what to put there
  // Then the stone that shows, where there's what to put there instead. It's
  // only broken from where the new one can be put too: never a hole for it
  for (const p of inOrder(old)) {
    if (!goOn()) return { moved, left: 1 };
    const at = new Vec3(p.x, p.y, p.z);
    const under = at.offset(0, -1, 0);
    const item = items.get(spotKey(p))!.find((name) => !STONE.includes(name) && carried(name) > 0);
    const gap = isGap(at);
    if (!item) {
      undone++;
      short = true;
    }
    if (!item || !(gap || STONE.includes(knownBlock(at)?.name ?? "")) || knownBlock(under)?.boundingBox !== "block") continue;
    const there = await within(p.y, at, under, [at], notIn);
    if (wasStopped(there)) return { moved, left: 1 };
    // (never where it stands: what goes there instead can't be put in its own
    // cells, and broken under its feet it stood in a hole it had dug, 1 wide
    // in sand on every side, with no way out)
    const feet = bot.entity.position.floored();
    if (at.equals(feet) || at.equals(feet.offset(0, 1, 0)) || at.equals(feet.offset(0, -1, 0))) continue;
    if (!there.ok || isProtected(at) || isTheirs(at) || forbiddenAt(at) || !goOn()) continue;
    if (gap ? !isGap(at) : !STONE.includes(knownBlock(at)?.name ?? "") || !(await breakBlock(at)).ok) continue;
    const put = await placeBlockAt(item, at, { against: new Vec3(0, -1, 0) });
    if (put.ok) moved++;
    else {
      // (something came in between: whatever it has goes there now, or it's a hole to fill the next time)
      console.log(`Space: ${item} not placed at ${at} where the stone was: ${describeFailure(put)}.`);
      const any = [...items.get(spotKey(p))!, ...STONE].find((name) => carried(name) > 0);
      if (any && !wasStopped(put)) await placeBlockAt(any, at);
    }
  }
  await takeDownScaffolding(true, () => goOn() && !isCommandCancelled());
  const end = work();
  console.log(`Space: ${moved} blocks moved round the ${what} at ${h.x}, ${h.z}; ${end.empty.length} left to dig, ${end.fill.length} to fill.`);
  return { moved, left: end.empty.length + end.fill.length + undone, short };
}
