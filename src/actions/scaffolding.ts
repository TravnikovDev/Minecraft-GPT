// Path: src/actions/scaffolding.ts
// Taking down the bot's own scaffolding, like a player: after chopping the
// top of a tall tree it digs its pillar away from the top while standing on
// it (nothing is left floating), then breaks the bits it can reach. Pieces
// left elsewhere are cleaned up when it's idle.

import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import { bot } from "../core/body";
import { KEEP } from "../core/limits";
import { byACliff } from "../core/cliffs";
import { liquidBehind } from "../core/movements";
import { overGround } from "../core/overGround";
import { PIT_DEEP } from "../core/pits";
import { buried } from "../core/underRock";
import { pathing } from "../core/plugins";
import { goTo, pillarUp } from "../core/primitives";
import { describeFailure, wasStopped, type ActionResult } from "../core/result";
import { besideADoor, hangingPiece, isOwnScaffold, ownScaffolds, recordScaffold, scaffoldByLiquid, strands } from "../core/scaffold";
import { isCommandCancelled, markOwnWork } from "../core/commandContext";
import { asBackgroundJob, isIdle, mayWanderTo, noRealWork } from "./pickup";
import { breakBlockAt } from "./blockBreaking";

type Column = { x: number; z: number };
type Area = (p: Column) => boolean;
const anywhere: Area = () => true;

/** A cleanup trip stays near home. A job can still dismantle its own pillar as it comes down. */
export const scaffoldArea = (home: Column): Area =>
  p => Math.hypot(p.x - home.x, p.z - home.z) <= KEEP.scaffoldRadius;

const REACH = 4.5;
// Scaffolding a walk couldn't get to: left alone till that game day
const unreachable = new Map<string, number>();
const LEAVE_DAYS = 3;
const CLEANUP_RADIUS = 24;
const MAX_PILLAR = 64;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const eyes = (): Vec3 => bot.entity.position.offset(0, 1.62, 0);
const center = (p: { x: number; y: number; z: number }): Vec3 => new Vec3(p.x + 0.5, p.y + 0.5, p.z + 0.5);

/** The dirt in a pillar can come down with it. Natural ground stays in place. */
export function buriedScaffold(p: { x: number; y: number; z: number }): boolean {
  return buried(p, (q) => isOwnScaffold(q) ? null : bot.blockAt(q));
}

/** Waits until it has dropped onto the block below (after digging the one it stood on). */
async function landed(fromY: number): Promise<void> {
  const until = Date.now() + 1500;
  while (Date.now() < until && !(bot.entity.onGround && bot.entity.position.y < fromY - 0.5)) await sleep(50);
}

// A fall this far does no harm
const SAFE_FALL = 3;

/** True when it stands high up on the block at `p` (no more than SAFE_FALL over something solid: not high). */
export function highOn(p: Vec3): boolean {
  for (let dy = 1; dy <= SAFE_FALL; dy++) if (bot.blockAt(p.offset(0, -dy, 0))?.boundingBox === "block") return false;
  return true;
}

const WATER = /^(water|bubble_column)$/;
const isWater = (p: Vec3): boolean => {
  const b = bot.blockAt(p);
  return !!b && (WATER.test(b.name) || b.getProperties?.()["waterlogged"] === true);
};

/**
 * True when its scaffolding at `p` stands over water, on its own blocks or
 * none (a walkway it built across a lake): taken down from on it, it ends up
 * in the water, under what's left of it, and what it carries sinks.
 */
export function overWater(p: Vec3): boolean {
  for (let dy = 1; dy <= SAFE_FALL + 2; dy++) {
    const at = p.offset(0, -dy, 0);
    if (isWater(at)) return true;
    const b = bot.blockAt(at);
    if (!b) return false;
    if (b.boundingBox === "block" && !isOwnScaffold(at)) return false;
  }
  return false;
}

/** In water or on a walkway over water or a long drop, it needs the blocks for its way back. */
function canTakeDownFrom(feet: Vec3): boolean {
  const under = feet.offset(0, -0.1, 0).floored();
  if (isOwnScaffold(under) && (highOn(under) || overWater(under))) return false;
  return !isWater(feet.floored()) && !isWater(feet.offset(0, 1, 0).floored());
}

/** A walk to the shore can come within reach while still out on the walkway. */
class GoalNearScaffold extends pf.goals.GoalNear {
  override isEnd(node: pf.Move): boolean {
    // A block overhead can be in reach from the head even when the feet
    // are a block outside the goal. The footing check still uses the feet.
    if (!super.isEnd(node)) {
      const dy = this.y - node.y;
      if (dy <= 0 || (this.x - node.x) ** 2 + (dy - 1) ** 2 + (this.z - node.z) ** 2 > this.rangeSq) return false;
    }
    const feet = new Vec3(node.x, node.y, node.z);
    // The pathfinder also tries the cell above its feet when checking arrival.
    return bot.blockAt(feet.offset(0, -1, 0))?.boundingBox === "block" && canTakeDownFrom(feet);
  }
}

/** Keep liquid barriers and footing over lava. A missing chunk cannot show that the liquid is gone. */
export function holdsBackLiquid(p: { x: number; y: number; z: number }): boolean {
  if (!bot.blockAt(new Vec3(p.x, p.y, p.z))) return scaffoldByLiquid(p);
  // Lava below cannot flow up, but a short drop into it still burns.
  for (let dy = 1; dy <= SAFE_FALL; dy++) {
    const below = bot.blockAt(new Vec3(p.x, p.y - dy, p.z));
    if (!below) return scaffoldByLiquid(p);
    if (below.name === "lava") return scaffoldByLiquid(p, true);
    if (below.boundingBox === "block") break;
  }
  let complete = true;
  const wet = liquidBehind(p, (x, y, z) => {
    const b = bot.blockAt(new Vec3(x, y, z));
    if (!b) complete = false;
    return b?.name ?? null;
  });
  return scaffoldByLiquid(p, wet || complete ? wet : undefined);
}

/**
 * Standing on its own pillar: digs the block underfoot, drops onto the next,
 * and so on down to the ground. Never digs into lava or water below, nor
 * where it would fall far.
 */
export async function climbDownOwnPillar(keepGoing: () => boolean, within: Area = anywhere): Promise<number> {
  let removed = 0;
  for (let i = 0; i < MAX_PILLAR && keepGoing(); i++) {
    const below = bot.entity.position.floored().offset(0, -1, 0);
    if (!within(below) || !isOwnScaffold(below) || highOn(below) || holdsBackLiquid(below)) break;
    // What stands on it beside it (a walkway off its top) first, from up here
    if (strands(below)) removed += await breakWithinReach(keepGoing, within);
    if (strands(below)) break;
    const under = bot.blockAt(below.offset(0, -1, 0));
    if (under && (under.name === "lava" || under.name === "water")) break;
    const y = bot.entity.position.y;
    if (!(await breakBlockAt(below.x, below.y, below.z))) break;
    removed++;
    await landed(y);
  }
  return removed;
}

/**
 * Breaks its scaffolding it can reach from where it stands (only `which`,
 * when given), never a block more of it stands on: round after round, what's
 * on top first, so nothing is left hanging out of reach.
 */
async function breakWithinReach(keepGoing: () => boolean, which: (p: Vec3) => boolean = () => true): Promise<number> {
  let removed = 0;
  for (let round = 0; round < MAX_PILLAR && keepGoing(); round++) {
    let now = 0;
    // (a walkway over water comes down only from the land: from on it, it
    // took down the blocks it stood on and was left out in a lake)
    const under = bot.entity.position.offset(0, -0.1, 0).floored();
    const onLand = !isOwnScaffold(under) && !overWater(under);
    for (const s of ownScaffolds()) {
      if (!keepGoing() || !canTakeDownFrom(bot.entity.position)) return removed + now;
      if (!which(new Vec3(s.x, s.y, s.z))) continue;
      if (!onLand && overWater(new Vec3(s.x, s.y, s.z))) continue;
      if (eyes().distanceTo(center(s)) > REACH || strands(s) || holdsBackLiquid(s)) continue;
      if (await breakBlockAt(s.x, s.y, s.z)) now++;
    }
    removed += now;
    if (now === 0) break;
  }
  return removed;
}

// How far under what hangs it looks for ground to build up from
const HANG_DOWN = 24;
// Its head is in the cell this far over its feet
const HEAD = 2;

/** The ground under `p` that it can stand on and build up from to it (the cell it stands in), or null: only air or leaves between. */
function groundUnderneath(p: { x: number; y: number; z: number }, part: (q: Vec3) => boolean): Vec3 | null {
  for (let y = p.y - 1; y >= p.y - HANG_DOWN; y--) {
    const at = new Vec3(p.x, y, p.z);
    const b = bot.blockAt(at);
    if (!b) return null;
    if (b.boundingBox === "empty" || b.name.endsWith("_leaves") || part(at)) continue;
    if (b.boundingBox !== "block") return null;
    const feet = at.offset(0, 1, 0);
    // A low overhang can occupy the head space of the very spot below it.
    // Approach from the side so the walk need not dig the target to arrive.
    const blocked = [feet, feet.offset(0, 1, 0)].some((q) => part(q) && bot.blockAt(q)?.boundingBox === "block");
    return feet.y < p.y && !blocked ? feet : null;
  }
  return null;
}

/**
 * Takes down what hangs in the air (`cells`: its scaffolding, or a tree's
 * logs left up), like a player: up a pillar of its own from the ground under
 * the lowest of it (or beside that), breaking leaves in the way, everything
 * of it in reach broken, then down its pillar again, which goes as it comes
 * down. Round after round while that gets any. How many it broke.
 */
export async function reachHanging(cells: Array<{ x: number; y: number; z: number }>, keepGoing: () => boolean = () => !isCommandCancelled(), lowest = -Infinity, within: Area = anywhere): Promise<number> {
  if (!cells.every(within)) return 0;
  const all = new Set(cells.map((c) => `${c.x},${c.y},${c.z}`));
  const part = (q: Vec3): boolean => all.has(`${q.x},${q.y},${q.z}`);
  const left = (): Vec3[] => cells.map((c) => new Vec3(c.x, c.y, c.z)).filter((c) => bot.blockAt(c)?.boundingBox === "block");
  let broken = 0;
  let why = "nothing of it in reach";
  for (let round = 0; round < 4 && keepGoing(); round++) {
    const still = left();
    if (still.length === 0) break;
    const filler = (): string | null => CLIMB_WITH.find((n) => bot.inventory.items().some((i) => i.name === n)) ?? null;
    if (!filler()) {
      why = "nothing to climb with";
      break;
    }
    const low = still.reduce((a, b) => (b.y < a.y ? b : a));
    // Right under it, else beside it
    let stand: Vec3 | null = null;
    for (const d of [new Vec3(0, 0, 0), ...SIDES]) {
      const feet = groundUnderneath(low.plus(d), part);
      if (!feet || feet.y < lowest || !within(feet)) continue;
      const walked = await walkWithoutBuilding(new pf.goals.GoalBlock(feet.x, feet.y, feet.z));
      if (wasStopped(walked)) return broken;
      if (walked.ok) {
        stand = feet;
        break;
      }
    }
    if (!stand) {
      why = "no ground under it that I can walk to";
      break;
    }
    const before = broken;
    // Up till its head is right under it: from there it reaches the most of it
    while (keepGoing() && bot.entity.position.y + HEAD < low.y) {
      const feet = bot.entity.position.floored();
      const over = feet.offset(0, 2, 0);
      if (part(over)) break;
      const b = bot.blockAt(over);
      if (b && b.boundingBox !== "empty") {
        if (!b.name.endsWith("_leaves") || !(await breakBlockAt(over.x, over.y, over.z))) break;
      }
      const name = filler();
      if (!name) break;
      const up = await pillarUp(name);
      if (!up.ok) {
        why = describeFailure(up);
        break;
      }
      recordScaffold(feet, name);
    }
    // All of it in reach, from the top down
    for (const c of left().sort((a, b) => b.y - a.y)) {
      if (!keepGoing()) break;
      if (eyes().distanceTo(c.offset(0.5, 0.5, 0.5)) > REACH) continue;
      if (await breakBlockAt(c.x, c.y, c.z)) broken++;
    }
    await climbDownOwnPillar(keepGoing, within);
    if (broken === before) break;
  }
  if (broken > 0) console.log(`Took down ${broken} block(s) left hanging in the air.`);
  else if (keepGoing() && left().length > 0) {
    const [first] = left();
    console.log(`What hangs at (${first!.x}, ${first!.y}, ${first!.z}), ${left().length} blocks, stays: ${why}.`);
  }
  return broken;
}

// Blocks it climbs a column of its own with (cheap ones), to reach a tall pillar's top
const CLIMB_WITH = ["dirt", "cobblestone", "cobbled_deepslate", "netherrack"];
// How far off a pillar's top what it built there still comes down with it
const ARM = 3;
// A pillar this many blocks over the ground it stands on is out of reach from there
const GROUND_REACH = 4;
const SIDES = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];
// Walks to its scaffolding never put blocks down (game test: walking to a
// pillar placed new blocks, which were scaffolding too; it took the new ones
// down first and went round in a loop, wasting minutes)
const NO_BUILDING = { allow1by1towers: false, scafoldingBlocks: [] as number[], digCost: 100 };

/**
 * A walk that builds nothing. At that cost it digs nothing either, so with no
 * way so it goes once more breaking what a walk over the ground may: the
 * leaves of the tree it just cut shut it in, and its pillars stayed up.
 */
async function walkWithoutBuilding(goal: InstanceType<typeof pf.goals.Goal>): Promise<ActionResult> {
  const first = await pathing.withRules(NO_BUILDING, () => goTo(goal));
  if (first.ok || wasStopped(first)) return first;
  return overGround(() => pathing.withRules({ allow1by1towers: false, scafoldingBlocks: [] as number[] }, () => goTo(goal)));
}

/** The cells of its scaffolding in one column (x, z), highest first. Pure. */
export function columnOf(cells: Array<{ x: number; y: number; z: number }>, x: number, z: number): Array<{ x: number; y: number; z: number }> {
  return cells.filter((c) => c.x === x && c.z === z).sort((a, b) => b.y - a.y);
}

/** True for its scaffolding by a deep drop, by the foot of its pillar: it stays (putting up more to get to it, it fell). */
export function onACliff(p: { x: number; y: number; z: number }): boolean {
  const own = new Set(columnOf(ownScaffolds(), p.x, p.z).map((c) => c.y));
  let foot = p.y;
  while (own.has(foot - 1)) foot--;
  return byACliff(p.x, p.z, foot);
}

/** True when a pillar's top is out of reach from the ground at its foot. Pure. */
export function tooTallFromGround(column: Array<{ y: number }>): boolean {
  if (column.length === 0) return false;
  const foot = Math.min(...column.map((c) => c.y));
  const top = Math.max(...column.map((c) => c.y));
  return top - foot >= GROUND_REACH;
}

// How many of the cells round a pillar's foot it tries to walk to
const MOST_STANDS = 4;
// Flowers have no collision box but a block placed underfoot cannot replace them.
const PILLAR_SPACE = /^(air|cave_air|void_air|grass|short_grass|tall_grass|fern|large_fern|dead_bush|snow|vine)$/;
// Beside a pillar's foot first, then cornerwise; at its foot's level first, then a block down, up, two down
const ROUND = [...SIDES, new Vec3(1, 0, 1), new Vec3(-1, 0, 1), new Vec3(1, 0, -1), new Vec3(-1, 0, -1)];
const standsBeside = (foot: { x: number; y: number; z: number }): Vec3[] => [0, -1, 1, -2].flatMap((dy) => ROUND.map((d) => new Vec3(foot.x + d.x, foot.y + dy, foot.z + d.z)));

/**
 * A pillar of its scaffolding too tall to reach from the ground: like a
 * player, up a column of its own right beside it (recorded as scaffolding),
 * then down that column a block at a time, breaking the old pillar beside it
 * on the way; nothing is left standing. How many blocks it removed.
 */
async function takeDownTallPillar(column: Array<{ x: number; y: number; z: number }>, keepGoing: () => boolean, within: Area): Promise<number> {
  const top = column[0]!;
  const foot = column[column.length - 1]!;
  const old = new Set(column.map((c) => `${c.x},${c.y},${c.z}`));
  // (with what it built off its top: an arm, a few steps of a walkway to a trunk; left, those would hang)
  for (const s of ownScaffolds()) if (within(s) && s.y >= top.y - 1 && Math.max(Math.abs(s.x - top.x), Math.abs(s.z - top.z)) <= ARM) old.add(`${s.x},${s.y},${s.z}`);
  const inOld = (p: Vec3): boolean => old.has(`${p.x},${p.y},${p.z}`);
  // Free cells beside its foot, on solid ground (not on what's coming down): the ground there is often a
  // block lower or higher than the pillar's foot
  const stands = standsBeside(foot).filter(within).filter((c) => {
    const at = (dy: number) => bot.blockAt(c.offset(0, dy, 0));
    const feet = at(0);
    return at(-1)?.boundingBox === "block" && !inOld(c.offset(0, -1, 0))
      && feet?.boundingBox === "empty" && PILLAR_SPACE.test(feet.name) && at(1)?.boundingBox === "empty";
  });
  const filler = (): string | null => CLIMB_WITH.find((n) => bot.inventory.items().some((i) => i.name === n)) ?? null;
  const stays = (why: string): number => {
    console.log(`The pillar at (${foot.x}, ${foot.y}, ${foot.z}), ${column.length} blocks, stays: ${why}.`);
    return 0;
  };
  if (stands.length === 0) return stays("no room to stand beside its foot");
  if (!filler()) return stays("nothing to climb with");
  // The first of them it finds a way to
  let there: ActionResult | null = null;
  for (const stand of stands.slice(0, MOST_STANDS)) {
    there = await walkWithoutBuilding(new pf.goals.GoalBlock(stand.x, stand.y, stand.z));
    if (there.ok || wasStopped(there)) break;
  }
  const me = bot.entity.position;
  const on = bot.blockAt(me.offset(0, -0.1, 0))?.name ?? "?";
  if (!there?.ok) return there && wasStopped(there) ? 0 : stays(`no way to its foot (${there ? describeFailure(there) : "nowhere to stand"}), from ${me.x.toFixed(2)}, ${me.y.toFixed(2)}, ${me.z.toFixed(2)} on ${on}`);
  // Up its own column till the old top is within reach
  let stopped = "";
  while (keepGoing() && bot.entity.position.y < top.y - 2) {
    const name = filler();
    if (!name) {
      stopped = ": nothing left to climb with";
      break;
    }
    const feet = bot.entity.position.floored();
    // (a felled tree's leaves over its head leave no room to jump: they come out first)
    const over = feet.offset(0, 2, 0);
    const above = bot.blockAt(over);
    if (above && above.boundingBox !== "empty" && above.name.endsWith("_leaves")) await breakBlockAt(over.x, over.y, over.z);
    const up = await pillarUp(name);
    if (!up.ok) {
      stopped = `: ${describeFailure(up)}`;
      break;
    }
    recordScaffold(feet, name);
  }
  const climbed = Math.floor(bot.entity.position.y);
  // Down again: what of the old pillar is in reach, then the block underfoot
  let removed = 0;
  for (let i = 0; i < MAX_PILLAR && keepGoing(); i++) {
    removed += await breakWithinReach(keepGoing, inOld);
    const below = bot.entity.position.floored().offset(0, -1, 0);
    if (!isOwnScaffold(below) || inOld(below) || highOn(below)) break;
    const y = bot.entity.position.y;
    if (!(await breakBlockAt(below.x, below.y, below.z))) break;
    removed++;
    await landed(y);
  }
  removed += await breakWithinReach(keepGoing, inOld);
  if (removed === 0 && keepGoing()) return stays(`nothing of it came down from up at y ${climbed} (from ${foot.y}, its top at ${top.y})${stopped}`);
  return removed;
}

/**
 * Out on an arm off its own pillar (it cut a trunk from there): back onto the
 * column it came up, to take it all down from. From out there nothing comes
 * down, no walk led to the pillar's foot, and it was left standing.
 */
async function backOntoItsColumn(within: Area): Promise<void> {
  const middle = bot.entity.position.offset(0, -0.1, 0).floored();
  if (isOwnScaffold(middle) && !highOn(middle)) return;
  // (it may stand out over an edge: all that's under its feet is looked at)
  const under = [-0.3, 0.3]
    .flatMap((dx) => [-0.3, 0.3].map((dz) => bot.entity.position.offset(dx, -0.1, dz).floored()))
    .find((c) => isOwnScaffold(c));
  if (!under || overWater(under)) return;
  const away = (s: { x: number; z: number }): number => Math.max(Math.abs(s.x - under.x), Math.abs(s.z - under.z));
  const column = ownScaffolds()
    .filter((s) => within(s) && s.y === under.y && away(s) <= ARM && !highOn(new Vec3(s.x, s.y, s.z)))
    .sort((a, b) => away(a) - away(b))[0];
  if (column) await walkWithoutBuilding(new pf.goals.GoalBlock(column.x, column.y + 1, column.z));
}

// A pillar can end beside a tree on the bank and start on the ravine floor.
// Local cleanup walks to its foot, so check that height before choosing the top.
function nearbyScaffolds(me: Vec3) {
  const lowest = Math.floor(me.y) - PIT_DEEP + 1;
  const all = ownScaffolds();
  const deep = new Set(all.filter((p) => p.y < lowest).map((p) => `${p.x},${p.z}`));
  const nearby = all.filter((p) => me.distanceTo(center(p)) <= CLEANUP_RADIUS && !deep.has(`${p.x},${p.z}`));
  return { nearby, lowest };
}

/**
 * Takes down its own scaffolding around it: the pillar it stands on first,
 * then what it can reach, then (when `walk`) what it can walk up to without
 * building anything new, a pillar too tall for that by one of its own beside
 * it. `ownJob`: part of its own work (after a tree, a chore), so not kept
 * near the owner as an idle chore is. Returns how many blocks it removed.
 */
export async function takeDownScaffolding(walk = false, keepGoing: () => boolean = () => !isCommandCancelled(), ownJob = false, within: Area = anywhere): Promise<number> {
  await backOntoItsColumn(within);
  let removed = await climbDownOwnPillar(keepGoing, within);
  removed += await breakWithinReach(keepGoing, within);
  if (walk) {
    const { nearby, lowest } = nearbyScaffolds(bot.entity.position);
    const done = new Set<string>();
    // (over water it's never walked to: it would stand on what it takes down,
    // or swim under it; what of it is in reach from the land goes from there)
    const { gameDay } = await import("../planner/diary");
    const today = gameDay();
    for (const s of nearby) {
      if (!keepGoing()) break;
      if (!within(s) || done.has(`${s.x},${s.z}`) || !isOwnScaffold(new Vec3(s.x, s.y, s.z))) continue;
      if ((!ownJob && !mayWanderTo(s)) || holdsBackLiquid(s) || onACliff(s) || overWater(new Vec3(s.x, s.y, s.z))) continue;
      if (ownJob && buriedScaffold(s)) continue;
      if ((unreachable.get(`${s.x},${s.y},${s.z}`) ?? -Infinity) > today) continue;
      done.add(`${s.x},${s.z}`);
      // Left hanging in the air (from before it kept to what stands on what): up to it from the ground
      const hanging = hangingPiece(s);
      if (hanging) {
        if (!hanging.every(within)) continue;
        for (const c of hanging) done.add(`${c.x},${c.z}`);
        const taken = await reachHanging(hanging, keepGoing, lowest, within);
        removed += taken;
        if (!taken && keepGoing()) {
          for (const c of hanging) unreachable.set(`${c.x},${c.y},${c.z}`, today + LEAVE_DAYS);
        }
        continue;
      }
      // A pillar too tall to reach from the ground: up beside it and down again
      const column = columnOf(ownScaffolds(), s.x, s.z);
      if (tooTallFromGround(column)) {
        removed += await takeDownTallPillar(column, keepGoing, within);
        continue;
      }
      // The middle of a walkway cannot come down before its free end.
      // breakWithinReach checks the supports again after each round.
      if (strands(s)) continue;
      const walked = await walkWithoutBuilding(new GoalNearScaffold(s.x, s.y, s.z, 3));
      if (!walked.ok) {
        if (wasStopped(walked)) break;
        // Out of reach from the ground (a pillar standing alone, a block down
        // in its shelter's passages): left alone a few days, or every walk
        // that tidies up as it goes tried again, a minute of stalls each time
        unreachable.set(`${s.x},${s.y},${s.z}`, today + LEAVE_DAYS);
        continue;
      }
      removed += await climbDownOwnPillar(keepGoing, within);
      removed += await breakWithinReach(keepGoing, within);
    }
  }
  if (removed > 0) console.log(`Took down ${removed} block(s) of my scaffolding.`);
  return removed;
}

// What's taken down with a block in a doorway: its scaffolding this near it
const DOORWAY_PIECE = 3;

/**
 * Its scaffolding in the doorways near `near` taken down, with what of it
 * stands round there (the top and what's beside first: nothing is left
 * hanging). A walk can't: a pillar on a house's doorstep with a block off its
 * side shut it out of that house, its bed and its chests. How many blocks.
 */
export async function clearDoorways(near: Vec3, radius = CLEANUP_RADIUS, keepGoing: () => boolean = () => !isCommandCancelled()): Promise<number> {
  let removed = 0;
  const left = new Set<string>();
  for (let tries = 0; tries < 4 && keepGoing(); tries++) {
    const s = ownScaffolds().find((p) => near.distanceTo(center(p)) <= radius && besideADoor(p) && !left.has(`${p.x},${p.y},${p.z}`));
    if (!s) break;
    const round = (p: { x: number; y: number; z: number }): boolean => Math.max(Math.abs(p.x - s.x), Math.abs(p.y - s.y), Math.abs(p.z - s.z)) <= DOORWAY_PIECE;
    const walked = await walkWithoutBuilding(new GoalNearScaffold(s.x, s.y, s.z, 3));
    if (wasStopped(walked)) break;
    const now = await breakWithinReach(keepGoing, round);
    removed += now;
    if (isOwnScaffold(new Vec3(s.x, s.y, s.z))) left.add(`${s.x},${s.y},${s.z}`);
  }
  if (removed > 0) console.log(`Took down ${removed} block(s) of my scaffolding in a doorway.`);
  return removed;
}

/** Called every few seconds: while idle, takes down scaffolding it left nearby. */
export async function cleanUpScaffoldingWhenIdle(): Promise<void> {
  if (!isIdle()) return;
  const home = (await import("../skills/capabilities")).shelter();
  if (!home) return;
  const within = scaffoldArea(home);
  if (!within(bot.entity.position.floored())) return;
  const { gameDay } = await import("../planner/diary");
  const today = gameDay();
  if (!isIdle() || !nearbyScaffolds(bot.entity.position).nearby.some((p) => within(p) &&
    (unreachable.get(`${p.x},${p.y},${p.z}`) ?? -Infinity) <= today && mayWanderTo(p) && !holdsBackLiquid(p) && !onACliff(p))) return;
  // A pause between walks up the shore passage can leave the bot standing
  // on the very steps it needs to reach the next landing.
  const { inStrongholdApproach } = await import("../skills/endgame/stronghold");
  if (!isIdle() || inStrongholdApproach(true)) return;
  await asBackgroundJob("taking down scaffolding", async () => {
    try {
      await takeDownScaffolding(true, () => {
        markOwnWork();
        return noRealWork();
      }, false, within);
    } catch (error) {
      console.log(`Taking down scaffolding stopped: ${(error as Error).message}`);
    }
  });
}
