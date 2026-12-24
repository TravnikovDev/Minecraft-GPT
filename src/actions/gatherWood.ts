import { bot } from "../core/body";
import { Vec3 } from "vec3";
import { catalog } from "../core/catalog";
import { breathe, findStates, statesOf } from "../core/chunks";
import { overGround } from "../core/overGround";
import { placingOnly } from "../core/movements";
import { breakBlockAt } from "./blockBreaking";
import { pickupNearbyItems } from "./pickup";
import { climbDownTree, REACH } from "../core/primitives";
import { goToPosition, moveAway } from "../actions/movement";
import { isCommandCancelled, reportProgress } from "../core/commandContext";
import { forbiddenAt } from "../core/forbidden";
import { underRock } from "../core/underRock";
import { walkCost } from "../core/walkCost";
import { currentDimension, recordSighting } from "./perception";
import { findTrunk, firstDayUnderway, isNaturalTree, pickUpSaplings } from "./forestry";
import { Bucket, currentTask } from "../core/arbiter";
import { reachHanging, takeDownScaffolding } from "./scaffolding";
import pf from "mineflayer-pathfinder";
import type { Block } from "prismarine-block";
import { goTo } from "../core/primitives";
import { pathing } from "../core/plugins";

// Give up after this many failed attempts in a row to find or reach a tree
const MAX_FAILED_ATTEMPTS = 5;
// Never a trip for a few logs: at least what 3 or 4 medium trees give
const LEAST_LOGS = 24;
// Told to look this far or more, it goes further when there's no tree; told
// to look less far, there's none to be had
const FAR_LOOK = 64;
// This far from where it last looked for logs, it looks again
const LOOK_AGAIN = 16;
// A tree with fewer logs is a bush: cut only with no other tree near (one
// after another, with a log each, they led it up a mountain past whole trees)
const A_TREE = 3;
// Rounds of a tree's logs that are still up
const ROUNDS = 3;
// How far under a half-cut top the ground is looked for
const MOST_UNDER = 16;

/**
 * Gather wood blocks nearby to collect logs: whole trees, and never just a
 * few logs (LEAST_LOGS).
 * @param asked The number of wood logs that are needed.
 * @param maxDistance The maximum distance to search for wood blocks.
 * @param only Just this kind of log ("acacia_log"), for something built of it.
 * @param stored For stocking up, logs put away to make room still count.
 * @returns Whether it got as many as are needed.
 */
export async function gatherWood(
  asked: number,
  maxDistance = 64,
  only: string | null = null,
  stored?: () => number
): Promise<boolean> {
  // Never from down in its mine or a cave: the logs near there hold up a
  // mineshaft. Up first, and without a way up there's no wood to be had
  const { downInMyMine, isTrapped, upFromTheMine } = await import("../skills/mine");
  await upFromTheMine();
  if (isCommandCancelled()) return false;
  if (downInMyMine(bot.entity.position) || isTrapped(bot.entity.position)) {
    console.log(`No wood gathering from under ground (at ${bot.entity.position.floored()}).`);
    return false;
  }
  const num = Math.max(asked, LEAST_LOGS);
  // (told one kind of tree, it says which: it walked past whole oak forests
  // after dark oak and said it found no trees)
  const kind = only ? `${only.replace(/_(log|stem|wood|hyphae)$/, "").replace(/_/g, " ")} ` : "";
  console.log(`Gathering ${kind}wood... I need to collect ${num} logs.`);
  bot.chat(`Gathering ${kind}wood... I need to collect ${num} logs.`);
  // Up a tree (spawned on top of one): chop down the trunk under it first,
  // top to bottom, like a player would (owner)
  const logsNow = (): number => only
    ? bot.inventory.items().filter((i) => i.name === only).reduce((n, i) => n + i.count, 0)
    : getLogsCount() + (stored?.() ?? 0);
  const startingLogs = logsNow(); // the trunk's logs count toward `num`
  await climbDownTree();
  let lastCutAt = 0;

  try {
    let logsCount = logsNow();
    const targetLogs = startingLogs + num; // Collect `num` new logs
    let failedAttempts = 0;
    // Logs it couldn't walk to (up a jungle trunk, behind leaves); without
    // this the nearest-log search returns the same one until it gives up
    const unreachable = new Set<string>();
    // Trees with nothing dry beside them (owner: it stood in the water to
    // chop, 15 s a log): only once there's no other tree
    const wet = new Set<string>();
    let wetOk = false;
    const bushes = new Set<string>();
    let bushesOk = false;
    const tree = treeCheck();
    const wanted = (name: string): boolean => (only ? name === only : catalog().isTreeLog(name)); // nether stems too, never stripped logs in builds
    // Not one it couldn't reach, nor one in an area it must keep out of
    // Told to be a tree from here, before it walks to it
    const mayCut = (block: Block): boolean =>
      !unreachable.has(block.position.toString()) && (wetOk || !wet.has(block.position.toString())) && (bushesOk || !bushes.has(block.position.toString())) && !forbiddenAt(block.position) && tree(block);
    const { treeSearch } = await import("../skills/forest");
    const names = Object.keys(bot.registry.blocksByName).filter(wanted);
    const further = treeSearch(names, mayCut);
    // The trees in view further off have been looked for: they come before
    // bushes, and before what costs too much to walk to (the last of all)
    let viewed = false;
    let dearOk = false;
    let logs: Vec3[] = [];
    let lookedFrom: Vec3 | null = null;
    // The log of a tree it may cut that costs the least to walk to (core/walkCost)
    const nextLog = async (): Promise<Block | null> => {
      for (;;) {
        const me = bot.entity.position.clone();
        const fresh = lookedFrom === null || lookedFrom.distanceTo(me) > LOOK_AGAIN;
        if (fresh) {
          const found = await findStates(me, Math.ceil(maxDistance / 16), statesOf(names), () => !isCommandCancelled(), Math.floor(me.y - maxDistance), Math.ceil(me.y + maxDistance));
          if (!found) return null;
          logs = found.map((f) => f.at);
          lookedFrom = me;
        }
        const near = logs.filter((p) => p.distanceTo(me) <= maxDistance).map((p) => ({ p, cost: walkCost(me, p) }));
        for (const { p } of near.sort((a, b) => a.cost - b.cost)) {
          const block = bot.blockAt(p);
          if (block && wanted(block.name) && mayCut(block)) return block;
        }
        if (fresh || lookedFrom?.equals(me)) return null;
        lookedFrom = null; // none of those: once more, from here
      }
    };
    console.log(`I currently have ${logsCount} logs${stored ? " including my chests" : ""}.`);

    while (logsCount < targetLogs) {
      if (isCommandCancelled()) {
        console.log("Wood gathering cancelled.");
        return false;
      }
      if (failedAttempts >= MAX_FAILED_ATTEMPTS) {
        const collected = logsCount - startingLogs;
        console.log(`Giving up on wood after ${failedAttempts} failed attempts (${collected} of ${num} logs, ${asked} needed).`);
        if (collected >= asked) return true;
        // Say what really happened: trees it couldn't get to are not "no trees"
        bot.chat(
          collected > 0
            ? `I could only get ${collected} of ${num} ${kind}logs around here.`
            : unreachable.size > 0
              ? `I couldn't get to the ${kind}trees around here.`
              : `I couldn't find any ${kind}trees nearby.`
        );
        return false;
      }

      console.log(`Looking for wood blocks nearby... (${logsCount}/${targetLogs})`);
      // (it may look many times in a row, past one tree after another)
      await breathe();

      const nearest = await nextLog();
      if (isCommandCancelled()) continue;
      const dear = nearest !== null && !dearOk && maxDistance >= FAR_LOOK && walkCost(bot.entity.position, nearest.position) > maxDistance;
      const woodBlock = dear ? null : nearest;

      if (woodBlock) recordSighting(woodBlock.name, woodBlock.position);
      if (!woodBlock && !viewed && maxDistance >= FAR_LOOK && (dear || bushes.size > 0 || wet.size > 0)) {
        console.log("Trees: none near that's worth the walk; looking for others in view first.");
        if ((await further(true)) !== "there") viewed = true;
        continue;
      }
      if (!woodBlock && bushes.size > 0 && !bushesOk) {
        console.log("Only bushes left near: cutting those.");
        bushesOk = true;
        continue;
      }
      if (!woodBlock && wet.size > 0 && !wetOk) {
        console.log("Only trees in the water left near: chopping those.");
        wetOk = true;
        continue;
      }
      if (!woodBlock && dear) {
        dearOk = true;
        continue;
      }
      if (!woodBlock) {
        console.log("No wood blocks found nearby.");
        const found = maxDistance >= FAR_LOOK ? await further() : "none";
        if (found === "there") {
          // Other trees here: those first again
          bushesOk = false;
          viewed = false;
          dearOk = false;
          continue;
        }
        // (nowhere left to look: wandering about won't find any either)
        failedAttempts = found === "none" ? MAX_FAILED_ATTEMPTS : failedAttempts + 1;
        if (found === "none") continue;
        await moveAway(50);
        continue;
      }

      // Giant 2x2 trees and tall jungle trees are never cut, like part of the
      // landscape (owner): checked before walking there. With no other tree
      // within reach it goes looking further (moveAway above)
      const seen = findTrunk(woodBlock, (p: Vec3) => bot.blockAt(p));
      if (leftStanding(seen, (p: Vec3) => bot.blockAt(p))) {
        for (const log of seen) unreachable.add(log.position.toString());
        continue;
      }
      if (seen.length < A_TREE && !bushesOk) {
        for (const log of seen) bushes.add(log.position.toString());
        continue;
      }

      // Dry ground beside the trunk to stand on: digging in water is 5 times slower
      // (a half-cut top: from the ground under it)
      const base = groundUnder(seen[0]?.position ?? woodBlock.position, (p: Vec3) => bot.blockAt(p));
      const stands = dryStandSpots(base, (p: Vec3) => bot.blockAt(p));
      if (stands.length === 0 && !wetOk) {
        for (const log of seen) wet.add(log.position.toString());
        console.log(`The ${woodBlock.name} tree at ${base} has only water beside it; another tree first.`);
        continue;
      }
      const destinationReached = await overGround(async () =>
        // (any of them: one may be shut in, by bamboo all round it)
        stands.length > 0
          ? (await goTo(new pf.goals.GoalCompositeAny(stands.map((s) => new pf.goals.GoalBlock(s.x, s.y, s.z))))).ok
          : await goToPosition(base.x, base.y, base.z, 2)
      );

      if (!destinationReached) {
        // The whole tree, not just this log: from where it got stuck the
        // other logs of that tree were unreachable too, and four of them used
        // up every try ("no trees nearby" with a forest around)
        const trunk = findTrunk(woodBlock, (p: Vec3) => bot.blockAt(p));
        for (const log of trunk) unreachable.add(log.position.toString());
        console.log(`Unable to reach the ${woodBlock.name} tree at ${woodBlock.position}; trying another tree.`);
        failedAttempts++;
        continue;
      }

      // The whole trunk, bottom up: a floating top keeps its leaves forever,
      // so no saplings would fall and the tree couldn't be replanted
      const at = (p: Vec3) => bot.blockAt(p);
      const aTree = findTrunk(woodBlock, at);
      if (!isNaturalTree(aTree, at)) {
        console.log(`The ${woodBlock.name} at ${woodBlock.position} has no leaves: something built, leaving it.`);
        for (const log of aTree) unreachable.add(log.position.toString());
        continue;
      }

      try {
        if (!(await overGround(() => fellTree(aTree)))) return false;
        // Off the pillar it built to reach the top, and all its scaffolding
        // round there gone before it moves on, the pillars too tall to reach
        // from the ground as well (otherwise they stand about the land for good)
        await takeDownScaffolding(true, undefined, true);
        for (const log of stillUp(aTree)) unreachable.add(log.position.toString()); // not again this time
        lastCutAt = Date.now();
        // From here there may be a tree near again: that before the next bush, or what's dear
        bushesOk = false;
        dearOk = false;
        await overGround(() => pickupNearbyItems(bot));
        const newCount = logsNow();
        failedAttempts = newCount > logsCount ? 0 : failedAttempts + 1;
        logsCount = newCount;
        reportProgress(logsCount - startingLogs); // cut off now, it gathers only what's left
        console.log(`Collected logs. Total logs now: ${logsCount}.`);
      } catch (digError) {
        console.error("Failed to break the wood block:", digError);
        failedAttempts++;
        continue; // Attempt to find and break another wood block
      }
    }

    console.log(`Wood gathering complete! Total logs collected: ${logsCount - startingLogs}.`);
    return true;
  } catch (error) {
    console.error("Failed to gather wood:", error);
    return false;
  } finally {
    // A cut-in can arrive after a pickup but before the tree is finished.
    if (isCommandCancelled()) reportProgress(Math.max(0, logsNow() - startingLogs));
    // (on an order it doesn't wait for the last leaves, nor for its things after a death)
    if (lastCutAt > 0 && !isCommandCancelled() && !firstDayUnderway()) {
      const own = (currentTask()?.bucket ?? Bucket.Owner) > Bucket.Owner;
      await pickUpSaplings(lastCutAt, own).catch((error: Error) => console.error(`Picking up saplings failed: ${error.message}`));
    }
  }
}

/**
 * Tells trees from other logs, each trunk looked at once: one with leaves
 * round its top that isn't under ground (the wood of a mineshaft, a house or
 * a ruin isn't a tree). `under`: under rock (nothing is, but in the Overworld).
 */
export function treeCheck(
  at: (p: Vec3) => Block | null = (p) => bot.blockAt(p),
  under: (p: Vec3) => boolean = (p) => currentDimension() === "overworld" && underRock(p)
): (log: Block) => boolean {
  const told = new Map<string, boolean>();
  return (log) => {
    const known = told.get(log.position.toString());
    if (known !== undefined) return known;
    const trunk = findTrunk(log, at);
    const isTree = isNaturalTree(trunk, at) && !under(trunk[0]!.position);
    for (const l of trunk) told.set(l.position.toString(), isTree);
    told.set(log.position.toString(), isTree);
    return isTree;
  };
}

/**
 * The top of a tree's crown over its trunk: the highest leaf in the column
 * right over the top log (the top log's own height when there's none). Pure
 * over `blockAt`.
 */
export function crownTop(top: { x: number; y: number; z: number }, blockAt: (p: Vec3) => { name: string } | null): number {
  let y = top.y;
  while (y < top.y + 6 && (blockAt(new Vec3(top.x, y + 1, top.z))?.name.endsWith("_leaves") ?? false)) y++;
  return y;
}

// A short walk down a steep bank can turn into a single fall.
const SAFE_DROP = 3;

/**
 * Where its pillar goes (owner: beside the crown, not against the trunk):
 * a spot on the ground 2 to 4 blocks out from the trunk with nothing but air
 * from its feet up over `standY`, nearest the trunk first. Pure over `blockAt`.
 */
export function pillarSpot(top: { x: number; y: number; z: number }, standY: number, blockAt: (p: Vec3) => { boundingBox: string; name: string } | null, baseY: number): Vec3 | null {
  const lowest = Math.max(top.y - MOST_UNDER, baseY - SAFE_DROP);
  for (const r of [2, 3, 4]) {
    // A corner can leave the pillar too far from the leaves to step across.
    let closest: Vec3 | null = null;
    let steps = Infinity;
    for (let dx = -r; dx <= r; dx++) {
      for (const dz of Math.abs(dx) === r ? Array.from({ length: 2 * r + 1 }, (_, k) => k - r) : [-r, r]) {
        const across = Math.abs(dx) + Math.abs(dz);
        if (across >= steps) continue;
        const x = top.x + dx;
        const z = top.z + dz;
        // The ground under this column: the first solid block going down
        let feet: number | null = null;
        for (let y = top.y; y >= lowest; y--) {
          const below = blockAt(new Vec3(x, y - 1, z));
          if (below && below.boundingBox === "block" && !below.name.endsWith("_leaves")) {
            feet = y;
            break;
          }
        }
        if (feet === null || feet > standY) continue;
        let clear = true;
        // Water above a riverbed has an empty collision box too.
        for (let y = feet; y <= standY + 1 && clear; y++) clear = /^(air|cave_air|void_air)$/.test(blockAt(new Vec3(x, y, z))?.name ?? "");
        if (!clear) continue;
        closest = new Vec3(x, feet, z);
        if (across === r) return closest;
        steps = across;
      }
    }
    if (closest) return closest;
  }
  return null;
}

/**
 * Up to the top of a tree's crown the way a player does it: a pillar on the
 * ground just outside the crown, up to the crown's top, then across the
 * leaves to stand over the trunk. The pillar is its scaffolding (taken down
 * after). True when it stands over the trunk.
 */
async function climbBesideCrown(top: Vec3, crown: number, baseY: number): Promise<boolean> {
  const standY = crown + 1;
  const spot = pillarSpot(top, standY, (p) => bot.blockAt(p), baseY);
  if (!spot) return false;
  if (!(await goTo(new pf.goals.GoalBlock(spot.x, spot.y, spot.z), { timeoutMs: 20_000 })).ok) return false;
  const name = pillarBlockName();
  if (!name) return false;
  const { pillarUp } = await import("../core/primitives");
  const { recordScaffold } = await import("../core/scaffold");
  while (bot.entity.position.y < standY - 0.01) {
    if (isCommandCancelled()) return false;
    const feet = bot.entity.position.floored();
    if (!(await pillarUp(name)).ok) return false;
    recordScaffold(feet, name);
  }
  // It may walk round on leaves, but only bridge the gap to the trunk.
  const over = await placingOnly(
    (p) => p.x >= Math.min(spot.x, top.x) && p.x <= Math.max(spot.x, top.x) &&
      p.z >= Math.min(spot.z, top.z) && p.z <= Math.max(spot.z, top.z),
    () => pathing.withRules({ digCost: 100 }, () => goTo(new pf.goals.GoalBlock(top.x, standY, top.z), { timeoutMs: 15_000, offLedge: true }))
  );
  return over.ok;
}

/** A block it pillars up with (dirt, cobblestone...), or null. */
function pillarBlockName(): string | null {
  const ids = (bot.pathfinder?.movements as unknown as { scafoldingBlocks?: number[] } | undefined)?.scafoldingBlocks ?? [];
  // (in the walks' own order: dirt first, which comes down again by hand in a moment)
  const items = bot.inventory.items();
  for (const id of ids) {
    const item = items.find((i) => i.type === id);
    if (item) return item.name;
  }
  return null;
}

/** How much dirt it carries. */
const dirtCarried = (): number => bot.inventory.items().filter((i) => i.name === "dirt").reduce((n, i) => n + i.count, 0);

/** Blocks it carries that the walks pillar up on (dirt, cobblestone...). */
function pillarBlocks(): number {
  const ids = ((bot.pathfinder?.movements as unknown as { scafoldingBlocks?: number[] } | undefined)?.scafoldingBlocks ?? []);
  return bot.inventory.items().filter((i) => ids.includes(i.type)).reduce((n, i) => n + i.count, 0);
}

/** Waits (up to 1.5 s) until it stands on the ground again. */
async function landed(): Promise<void> {
  for (let t = 0; t < 30 && bot.entity && !bot.entity.onGround; t++) await new Promise((r) => setTimeout(r, 50));
}

// A trunk this tall or more is felled from its top
const TOP_DOWN_FROM = 3;
// From the ground it reaches the logs this far over a trunk's foot
const REACH_UP = 4;
// How far round a tree the dirt it climbs on is taken
const DIRT_ROUND = 12;

/**
 * Dirt to pillar up on, with too little in its bag: taken off the
 * edges of the ground right round the tree, as ground is taken anywhere (no
 * holes, never by a cliff or on land it keeps). On flat land there's none to
 * take, and the tree is cut from the ground.
 */
async function dirtToClimb(base: Vec3, needs: number): Promise<void> {
  const { landNear, takeGround } = await import("../building/land");
  console.log(`Trees: too little dirt to pillar up on; taking ${needs - dirtCarried()} round the tree at ${base} first.`);
  await takeGround("dirt", () => needs - dirtCarried(), base, () => !isCommandCancelled(), landNear(base, DIRT_ROUND));
}

/**
 * Whether a trunk is felled from the top: one straight column of logs (not
 * acacia's crooked savanna trunk, not a wide 2x2 one), at least 3 tall.
 * Pure.
 */
export function fellFromTop(trunk: Array<{ name: string; position: { x: number; z: number } }>): boolean {
  if (trunk.length < TOP_DOWN_FROM || trunk.some((l) => l.name.startsWith("acacia"))) return false;
  const { x, z } = trunk[0]!.position;
  return trunk.every((l) => l.position.x === x && l.position.z === z);
}

/**
 * Fells a whole trunk (`trunk` bottom to top). From the top where it can
 * (owner: it stands on top of the trunk and grinds it down, no reaching up
 * through the leaves): it gets onto the top log (pillaring up beside it if
 * it must), then breaks the log under its feet, one after another, down to
 * the ground. Acacia (savanna), wide trunks, short ones, or no way up: from
 * the bottom as before. False when it was stopped.
 */
export async function fellTree(trunk: Block[]): Promise<boolean> {
  const top = trunk[trunk.length - 1]!.position;
  const at = (p: Vec3) => bot.blockAt(p);
  const crown = crownTop(top, at);
  const needs = crown + 1 - trunk[0]!.position.y;
  // A trunk taller than it reaches from the ground, and nothing to pillar up
  // on: some dirt first, or its top logs and leaves stay up
  // (dirt is what it pillars up on by choice: short of it, it takes some there even with stone in its bag)
  if (fellFromTop(trunk) && dirtCarried() < needs && top.y > trunk[0]!.position.y + REACH_UP) await dirtToClimb(trunk[0]!.position, needs);
  if (isCommandCancelled()) return false;
  // Only with blocks to pillar up on (game test: its first tree, empty bag,
  // it worked out a way up for 8 s, stalled, then cut it from the bottom)
  if (fellFromTop(trunk) && pillarBlocks() >= needs) {
    if (await climbBesideCrown(top, crown, groundUnder(trunk[0]!.position, at).y)) {
      // Down the column: the leaves over the trunk, then log after log
      for (let y = crown; y >= trunk[0]!.position.y; y--) {
        if (isCommandCancelled()) return false;
        const p = new Vec3(top.x, y, top.z);
        const b = at(p);
        if (!b || b.boundingBox === "empty") continue;
        if (!b.name.endsWith("_leaves") && !catalog().isTreeLog(b.name)) break;
        // Landed first: digging in the air is 5 times slower (game test:
        // every log took 4 seconds with a stone axe, started mid-drop)
        await landed();
        // The block under its feet (each break waits for the server; it drops onto the next)
        await breakBlockAt(p.x, p.y, p.z);
      }
    } else console.log(`Couldn't get up beside the ${trunk[0]!.name}'s crown at ${trunk[0]!.position}; from the bottom instead.`);
  }
  if (isCommandCancelled()) return false;
  // A giant 2x2 trunk (jungle, dark oak, big spruce): only what it can reach
  // from the ground (game test: pillaring up a giant jungle tree for 2 logs,
  // it went round in circles placing and breaking one block for minutes)
  const wide = isGiant(trunk);
  const reach = trunk[0]!.position.y + 4;
  if (wide) console.log(`A giant ${trunk[0]!.name.replace(/_/g, " ")} tree: cutting what I can reach from the ground.`);
  // Every log of it, branches too: with one left up its leaves stay, a roof
  // that mobs appear under. One that was out of reach may not be once the
  // rest is down
  const left = (): Block[] => stillUp(trunk).filter((l) => !wide || l.position.y <= reach);
  // One it found no way to is tried again only once another has come down:
  // with nothing changed there's still no way, and each try costs a search
  let down = 0;
  let needsPillar = false;
  const noWay = new Map<string, number>();
  for (let round = 0; round < ROUNDS && left().length > 0; round++)
    for (const aLog of left()) {
      if (isCommandCancelled()) return false;
      const key = aLog.position.toString();
      if (noWay.get(key) === down) continue;
      // From the empty space left by the trunk there is no step up.
      // Cut the reachable branches before gathering dirt for the rest.
      const eyeY = bot.entity.position.y + (bot.entity.height ?? 1.62);
      if (!wide && aLog.position.y + 0.5 - eyeY > REACH && !pillarBlocks()) {
        needsPillar = true;
        continue;
      }
      // Log after log, like a player (each break already waits for the server)
      if (await breakBlockAt(aLog.position.x, aLog.position.y, aLog.position.z)) down++;
      else noWay.set(key, down);
    }
  // What's left of it hangs in the air (a branch out of reach, the top over
  // logs cut from below): up to it from the ground under it, like a player
  if (!wide && left().length > 0 && !isCommandCancelled()) {
    if (needsPillar && !pillarBlocks()) {
      const base = groundUnder(trunk[0]!.position, at);
      const height = Math.max(...left().map(l => l.position.y)) - base.y - REACH_UP;
      if (height > 0) await dirtToClimb(base, height);
      if (isCommandCancelled()) return false;
    }
    await reachHanging(left().map((l) => l.position));
    if (isCommandCancelled()) return false;
  }
  if (left().length > 0) console.log(`Trees: ${left().length} logs of the ${trunk[0]!.name} at ${trunk[0]!.position} are still up: ${left().map((l) => l.position).join("; ")}.`);
  return true;
}

/** A tree's logs that are still there. */
const stillUp = (trunk: Block[]): Block[] => trunk.filter((l) => bot.blockAt(l.position)?.name === l.name);

/** The cell on the ground under a tree's foot: that of its foot, but for a half-cut top. Pure over `blockAt`. */
function groundUnder(foot: Vec3, blockAt: (p: Vec3) => { boundingBox: string; name: string } | null): Vec3 {
  for (let d = 1; d <= MOST_UNDER; d++) {
    const b = blockAt(foot.offset(0, -d, 0));
    if (b && b.boundingBox === "block" && !b.name.endsWith("_leaves")) return foot.offset(0, 1 - d, 0);
  }
  return foot;
}

const WATERY = /^(water|bubble_column|seagrass|tall_seagrass|kelp|kelp_plant)$/;

/**
 * Where to stand to cut a tree from the ground: the cells beside its trunk's
 * foot (within 2 across, a block up or down) with dry feet and head, and
 * solid ground under them; none when every one is in water (chopping from
 * the water takes five times as long). Pure over `blockAt`.
 */
export function dryStandSpots(base: { x: number; y: number; z: number }, blockAt: (p: Vec3) => { name: string; boundingBox: string; getProperties?: () => Record<string, unknown> } | null): Vec3[] {
  const dry = (b: { name: string; boundingBox: string; getProperties?: () => Record<string, unknown> } | null): boolean =>
    b !== null && b.boundingBox === "empty" && !WATERY.test(b.name) && b.getProperties?.()["waterlogged"] !== true;
  const spots: Vec3[] = [];
  for (let dx = -2; dx <= 2; dx++) {
    for (let dz = -2; dz <= 2; dz++) {
      if (dx === 0 && dz === 0) continue;
      for (const dy of [0, 1, -1]) {
        const feet = new Vec3(base.x + dx, base.y + dy, base.z + dz);
        const under = blockAt(feet.offset(0, -1, 0));
        if (!under || under.boundingBox !== "block" || WATERY.test(under.name)) continue;
        if (!dry(blockAt(feet)) || !dry(blockAt(feet.offset(0, 1, 0)))) continue;
        spots.push(feet);
        break;
      }
    }
  }
  return spots;
}

// Jungle trees taller than this (one trunk) are left standing (owner)
export const JUNGLE_LOGS_MAX = 6;
const GROWS_GIANT = /^(jungle|spruce|dark_oak|pale_oak)_/;

/**
 * True for a giant tree: a 2x2 trunk (jungle, dark oak, big spruce), four
 * logs in a square at some height. Anywhere up the tree, not only at its
 * foot (game test: the top of a giant whose lower logs were already cut
 * starts with one branch log, and it pillared up to it). Acacia's crooked
 * trunk and big oaks' branches never make a square. Pure.
 */
export function isGiant(trunk: Array<{ position: { x: number; y: number; z: number } }>): boolean {
  const logs = new Set(trunk.map((l) => `${l.position.x},${l.position.y},${l.position.z}`));
  return trunk.some(({ position: { x, y, z } }) => logs.has(`${x + 1},${y},${z}`) && logs.has(`${x},${y},${z + 1}`) && logs.has(`${x + 1},${y},${z + 1}`));
}

/**
 * True for a tree it never cuts (owner, 2026-11-27): a giant 2x2 one, or a
 * jungle tree of more than JUNGLE_LOGS_MAX logs. With `at` (the block at a
 * spot), also what's left up in the air, its foot standing on nothing, of a
 * kind that grows giants (a half-cut giant's top: game test); of any other
 * it's a tree to finish. Pure but for `at`.
 */
export function leftStanding(
  trunk: Array<{ name: string; position: { x: number; y: number; z: number } }>,
  at?: (p: Vec3) => { name: string; boundingBox: string } | null
): boolean {
  if (trunk.length === 0) return false;
  if (isGiant(trunk)) return true;
  if (trunk.length > JUNGLE_LOGS_MAX && trunk.some((l) => l.name.startsWith("jungle"))) return true;
  if (!at || !GROWS_GIANT.test(trunk[0]!.name)) return false;
  // (a spruce's top in one column is no giant's: a tree to finish)
  if (trunk[0]!.name.startsWith("spruce") && !isWide(trunk)) return false;
  const foot = trunk.reduce((a, b) => (b.position.y < a.position.y ? b : a));
  const under = at(new Vec3(foot.position.x, foot.position.y - 1, foot.position.z));
  return under !== null && (under.boundingBox === "empty" || under.name.endsWith("_leaves"));
}

/** True for a trunk of more than one column of logs (a giant 2x2 tree). Pure. */
export function isWide(trunk: Array<{ position: { x: number; z: number } }>): boolean {
  return new Set(trunk.map((l) => `${l.position.x},${l.position.z}`)).size > 1;
}

/**
 * Helper function to count the number of logs in the inventory.
 * @returns The total number of logs.
 */
export function getLogsCount(): number {
  return bot.inventory
    .items()
    .filter((item) => catalog().isLog(item.name))
    .reduce((acc, item) => acc + item.count, 0);
}
