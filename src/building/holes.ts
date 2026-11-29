// Path: src/building/holes.ts
// Holes to fill in again (memory.holes): each one's cells in order from its
// way in, and what each is filled with. It fills a hole from its far end back
// to the way in, and only ever stands nearer the way in than what it fills,
// or outside by it under the open sky, so it can't shut itself in. Its walks
// dig nothing and put nothing down.

import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { isCommandCancelled } from "../core/commandContext";
import { diggingOnly } from "../core/movements";
import { report } from "../core/narrator";
import { overGround } from "../core/overGround";
import { pathing } from "../core/plugins";
import { bodyReaches, breakBlock, carried, goTo, knownBlock, placeBlockAt } from "../core/primitives";
import { describeFailure, fail, ok, wasStopped, type ActionResult } from "../core/result";
import { openSky } from "../core/underRock";
import { currentDimension } from "../actions/perception";
import { getMemory, updateMemory } from "../managers/persistenceManager";
import { fromChests } from "./supply";

type P3 = { x: number; y: number; z: number };
/** `fill`: what goes in it; null for a cell that was open anyway (it may stand there, and leaves it). */
export type HoleCell = P3 & { fill: string | null };
type Hole = NonNullable<ReturnType<typeof getMemory>["holes"]>[number];

const REACH = 4;
const REACH_UNDER = 4.4; // the block it's placed on
// Outside, it fills what's this near the way in
const BY_MOUTH = 6;
const ROUND = 4;
const SPOTS = 4;
const HOME_CHESTS = 96;
const OTHERS = ["dirt", "cobblestone", "cobbled_deepslate"];
const ENOUGH_HEALTH = 12;
// A block it can't fill is tried this often, this long apart, then left
const TRIES = 3;
const WAIT_MS = 2 * 60_000;

const key = (p: P3): string => `${p.x},${p.y},${p.z}`;
const vec = (p: P3): Vec3 => new Vec3(p.x, p.y, p.z);
const away = (a: P3, b: P3): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

/**
 * Where it can stand (its feet) to fill `cells[i]`, the best first: in a cell
 * nearer the way in, or outside by the way in. `taken`: the cells of every
 * hole. Pure over `free` (there's room to stand) and `sky` (open sky over it).
 */
export function spotsFor(cells: P3[], i: number, taken: Set<string>, free: (p: P3) => boolean, sky: (p: P3) => boolean): P3[] {
  const target = cells[i]!;
  const inReach = (p: P3): boolean => {
    const eye = { x: p.x, y: p.y + 1.12, z: p.z }; // (from middle to middle)
    const inIt = p.x === target.x && p.z === target.z && (p.y === target.y || p.y + 1 === target.y);
    return !inIt && away(eye, target) <= REACH && away(eye, { ...target, y: target.y - 1 }) <= REACH_UNDER;
  };
  const spots = cells.slice(0, i).filter((p) => inReach(p) && free(p));
  if (away(target, cells[0]!) <= BY_MOUTH)
    for (let dx = -ROUND; dx <= ROUND; dx++)
      for (let dy = -ROUND; dy <= ROUND; dy++)
        for (let dz = -ROUND; dz <= ROUND; dz++) {
          const p = { x: target.x + dx, y: target.y + dy, z: target.z + dz };
          if (!taken.has(key(p)) && inReach(p) && free(p) && sky(p)) spots.push(p);
        }
  // Not right beside it: its body may reach over the edge
  const beside = (p: P3): number => (Math.abs(p.x - target.x) + Math.abs(p.z - target.z) < 2 ? 1 : 0);
  return spots.sort((a, b) => beside(a) - beside(b) || away(a, target) - away(b, target));
}

const isOpen = (p: Vec3): boolean => {
  const b = knownBlock(p);
  return b !== null && b.boundingBox === "empty" && !/^(water|lava)$/.test(b.name);
};
const canStand = (p: P3): boolean => isOpen(vec(p)) && isOpen(vec(p).offset(0, 1, 0)) && knownBlock(vec(p).offset(0, -1, 0))?.boundingBox === "block";
const toFill = (c: HoleCell): boolean => c.fill !== null && knownBlock(vec(c))?.boundingBox !== "block";
const here = (): Hole[] => (getMemory().holes ?? []).filter((h) => h.dimension === currentDimension());

const tries = new Map<string, number>();
let notBefore = 0;

/** Whether there's a hole to fill in now. */
export const holesToFill = (): boolean => Date.now() >= notBefore && (bot.health ?? 0) >= ENOUGH_HEALTH && here().length > 0;

/** A walk as things stand: nothing dug, nothing put down. */
const walk = (p: P3): Promise<ActionResult> =>
  diggingOnly(() => false, () => pathing.withRules({ allow1by1towers: false, scafoldingBlocks: [], digCost: 100 }, () => goTo(new pf.goals.GoalBlock(p.x, p.y, p.z))));

async function fillOne(cells: HoleCell[], i: number, taken: Set<string>): Promise<ActionResult> {
  const c = cells[i]!;
  const at = vec(c);
  if (!knownBlock(at)) return fail("unknown_block", `${at} isn't loaded`);
  const spots = spotsFor(cells, i, taken, canStand, (p) => openSky(p));
  let last: ActionResult = fail("unreachable", `there's nowhere to stand for ${at}`);
  const me = bot.entity.position.floored();
  const inOne = spots.some((p) => key(p) === key(me)) && !bodyReaches(bot.entity.position, [c]);
  for (const spot of inOne ? [me] : spots.slice(0, SPOTS)) {
    const there = inOne ? ok() : await walk(spot);
    if (wasStopped(there) || isCommandCancelled()) return there;
    if (!there.ok) {
      last = there;
      continue;
    }
    // (a torch it put up in there comes down)
    if (/^(wall_)?torch$/.test(knownBlock(at)?.name ?? "")) await breakBlock(at, { allowWithoutHarvest: true });
    const item = [c.fill!, ...OTHERS].find((n) => carried(n) > 0);
    if (!item) return fail("missing_items", "nothing left to fill it with");
    const placed = await placeBlockAt(item, at);
    if (placed.ok) return ok();
    last = placed;
    if (wasStopped(placed)) return placed;
  }
  return last;
}

/** Fills its holes in, one after another: what that takes out of its chests first. */
export async function fillHoles(): Promise<void> {
  const later = (why: string): void => {
    notBefore = Date.now() + WAIT_MS;
    console.log(`Holes: ${why}; on with it in a while.`);
  };
  await (await import("../skills/mine")).upFromTheMine();
  if (isCommandCancelled()) return;
  await overGround(async () => {
    for (const hole of here()) {
      const { cells } = hole;
      const need = new Map<string, number>();
      for (const c of cells) if (toFill(c)) need.set(c.fill!, (need.get(c.fill!) ?? 0) + 1);
      for (const [item, n] of need) if (carried(item) < n) await fromChests(item, n - carried(item), HOME_CHESTS);
      if (isCommandCancelled()) return;
      const { goToKnown } = await import("../actions/goToKnown");
      const there = await goToKnown(vec(cells[0]!));
      if (isCommandCancelled() || wasStopped(there)) return;
      if (!there.ok) return later(`couldn't get to the one at ${vec(cells[0]!)} (${describeFailure(there)})`);
      const taken = new Set(here().flatMap((h) => h.cells.map(key)));
      const todo = cells.filter(toFill).length;
      console.log(`Holes: filling in the one at ${vec(cells[0]!)}, ${todo} blocks.`);
      const left: string[] = [];
      for (let i = cells.length - 1; i >= 0; i--) {
        const c = cells[i]!;
        if (!toFill(c)) continue;
        if ((bot.health ?? 0) < ENOUGH_HEALTH) return later("I'm hurt");
        const done = await fillOne(cells, i, taken);
        if (isCommandCancelled() || wasStopped(done)) return;
        if (done.ok) continue;
        const times = (tries.get(key(c)) ?? 0) + 1;
        tries.set(key(c), times);
        const why = `couldn't fill ${vec(c)} (${describeFailure(done)}), ${times} of ${TRIES}`;
        // Filling on towards the way in would shut it off
        if (times < TRIES || done.reason === "missing_items") return later(why);
        console.log(`Holes: ${why}; left open.`);
        left.push(key(c));
      }
      await updateMemory({ holes: (getMemory().holes ?? []).filter((h) => key(h.cells[0]!) !== key(cells[0]!)) });
      console.log(`Holes: the one at ${vec(cells[0]!)} is filled in${left.length > 0 ? `, but for ${left.join("; ")}` : ""}.`);
      report(left.length === 0 ? `I filled in the hole at ${key(cells[0]!)}.` : `I filled in the hole at ${key(cells[0]!)}, all but ${left.length} of its blocks.`);
    }
  });
}
