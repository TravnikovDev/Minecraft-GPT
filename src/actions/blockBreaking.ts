// Path: src/actions/blockBreaking.ts
// Breaking one block: walks within reach, digs with the best tool and makes a new tool when the old one broke.

import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import type { Block } from "prismarine-block";
import { bot } from "../core/body";
import { getMemory } from "../managers/persistenceManager";
import { catalog } from "../core/catalog";
import { pathing, tools } from "../core/plugins";
import { breakBlock, goTo, knownBlock, withinReach, type BreakOptions } from "../core/primitives";
import { describeFailure, fail, ok, type ActionResult } from "../core/result";
import { isOwnScaffold } from "../core/scaffold";
import { inChore } from "../core/chores";

let replacingTool = false;

/**
 * The right tool for `block` wore out (or it never had one): crafts a new one
 * from what it carries, the best it can, like a player does when a pickaxe
 * breaks mid-mine, and equips it. Never recursive: making the tool can't
 * start making another. Returns true if it can now harvest the block.
 */
export async function replaceBrokenTool(block: Block): Promise<boolean> {
  const kind = catalog().toolKindFor(block.name);
  // Never for an idle chore: crafting a tool can mean fetching wood far away
  if (replacingTool || inChore() || (kind !== "pickaxe" && kind !== "axe" && kind !== "shovel")) return false;
  replacingTool = true;
  try {
    // Only from what it carries (never going off for wood or stone: if it
    // can't, the "no_tool" failure goes up and the planner sorts it out)
    const { craftNow, planCraft } = await import("./craftPlanner");
    // Never back down to wood once it has had stone tools (a stone pickaxe
    // breaking in the mine must not turn into a wooden one; owner's rule)
    const hadStone = Boolean(getMemory().milestones?.["stone_tools"]);
    const best = ["netherite", "diamond", "iron", "stone", ...(hadStone ? [] : ["wooden"])]
      .map((tier) => `${tier}_${kind}`)
      .find((item) => bot.registry.itemsByName[item] && catalog().canHarvest(block.name, item) && planCraft(item, 1).missing.length === 0);
    if (!best) return false;
    console.log(`No ${kind} that can break ${block.name}: making a ${best.replace(/_/g, " ")}.`);
    // A stone pickaxe for the mine: a few at once when it can (owner: in bulk,
    // 3 in the bag; it walked to a table for each one)
    const n = kind === "pickaxe" && best === "stone_pickaxe" ? ([3, 2].find((k) => planCraft(best, k).missing.length === 0) ?? 1) : 1;
    if (!(await craftNow(best, n)).ok) return false;
    await tools.equipForBlock(block);
    return block.canHarvest(bot.heldItem ? bot.heldItem.type : null);
  } catch (error) {
    console.log(`Making a new ${kind} failed: ${(error as Error).message}`);
    return false;
  } finally {
    replacingTool = false;
  }
}

/**
 * Breaks the block at x, y, z: walks within reach (building up to it if it's
 * high, like a treetop), takes the best tool (or makes one if the old one
 * broke, never for an idle chore), digs, and checks it's really gone.
 * Returns false for air or liquid (nothing to break), as before.
 */
export async function breakBlockAt(x: number, y: number, z: number): Promise<boolean> {
  const result = await breakBlockAtResult(x, y, z);
  return result.ok && !result.value.alreadyGone;
}

// A fall further than this hurts
const SAFE_FALL = 3;
// How far down it looks: further than any tree
const MOST_FALL = 40;
// Half its width
const HALF = 0.3;
// How high a hop takes it
const HOP = 1.3;

const isSolid = (x: number, y: number, z: number): boolean => bot.blockAt(new Vec3(x, y, z))?.boundingBox === "block";

/** How many blocks it would fall with the block at `p` gone; 0 when it doesn't stand on that one, or on others too. Pure over `solid`. */
export function fallWithout(p: { x: number; y: number; z: number }, me: { x: number; y: number; z: number }, solid: (x: number, y: number, z: number) => boolean): number {
  // (on it, or a hop above it: it lands on it again)
  if (me.y - (p.y + 1) < -0.1 || me.y - (p.y + 1) > HOP) return 0;
  const under: { x: number; z: number }[] = [];
  for (const x of new Set([Math.floor(me.x - HALF), Math.floor(me.x + HALF)])) for (const z of new Set([Math.floor(me.z - HALF), Math.floor(me.z + HALF)])) under.push({ x, z });
  if (!under.some((c) => c.x === p.x && c.z === p.z)) return 0;
  for (let d = 0; d < MOST_FALL; d++) if (under.some((c) => !(d === 0 && c.x === p.x && c.z === p.z) && solid(c.x, p.y - d, c.z))) return d;
  return MOST_FALL;
}

/** Off the block at `p`, to a place beside it that's still in reach of it. True when it doesn't stand on it any more. */
async function stepOff(p: Vec3): Promise<boolean> {
  const spots: Vec3[] = [];
  for (let dx = -2; dx <= 2; dx++)
    for (let dz = -2; dz <= 2; dz++)
      for (let dy = 2; dy >= -2; dy--) {
        const c = p.offset(dx, dy, dz);
        if ((dx !== 0 || dz !== 0) && isSolid(c.x, c.y - 1, c.z) && !isSolid(c.x, c.y, c.z) && !isSolid(c.x, c.y + 1, c.z)) spots.push(c);
      }
  if (spots.length === 0) return false;
  await goTo(new pf.goals.GoalCompositeAny(spots.map((c) => new pf.goals.GoalBlock(c.x, c.y, c.z))), { timeoutMs: 10_000 });
  return withinReach(p) && fallWithout(p, bot.entity.position, isSolid) <= SAFE_FALL;
}

export function unsafeDrop(p: Vec3): number {
  const fall = fallWithout(p, bot.entity.position, isSolid);
  return fall > SAFE_FALL ? fall : 0;
}

/** How far it would fall with the block at `p` gone, when that's too far and it can't step off it first; else 0. */
export async function fallsWith(p: Vec3): Promise<number> {
  const fall = unsafeDrop(p);
  return fall && !(await stepOff(p)) ? fall : 0;
}

/** breakBlockAt, with the reason when it didn't break it. */
export async function breakBlockAtResult(
  x: number,
  y: number,
  z: number,
  options: BreakOptions = {}
): Promise<ActionResult<{ name: string; alreadyGone: boolean }>> {
  if (x == null || y == null || z == null) throw new Error("Invalid position to break block at.");
  const blockPos = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z));
  const block = knownBlock(blockPos);
  if (!block) {
    console.log(`No block known at ${blockPos} (not loaded).`);
    return fail("unknown_block", `${blockPos} isn't loaded`);
  }
  if (block.boundingBox === "empty" && ["air", "cave_air", "water", "lava"].includes(block.name)) {
    console.log(`Skipping block at ${blockPos} because it is ${block.name}.`);
    return ok({ name: block.name, alreadyGone: true });
  }
  if (!withinReach(blockPos)) {
    // Reaching a block up high (the top of a tree) is when a player builds up to it
    const walked = await pathing.withRules({ allow1by1towers: true }, async () => {
      // The pathfinder measures from the feet. A log four blocks above
      // them is already in reach from the top of a pillar or the leaves.
      if (catalog().isTreeLog(block.name)) {
        const near = await goTo(new pf.goals.GoalNear(blockPos.x, blockPos.y - 1, blockPos.z, 3));
        if (!near.ok || withinReach(blockPos)) return near;
      }
      return goTo(new pf.goals.GoalNear(blockPos.x, blockPos.y, blockPos.z, 2));
    });
    if (!walked.ok && !withinReach(blockPos)) {
      console.log(`Can't get to the ${block.name} at ${blockPos}: ${describeFailure(walked)}`);
      return walked;
    }
  }
  // Up on the log, or its own scaffolding, itself: off it first, or down it
  // goes with it (down a pillar it's a block at a time)
  const fall = catalog().isTreeLog(block.name) || isOwnScaffold(blockPos, block.name) ? await fallsWith(blockPos) : 0;
  if (fall > 0) {
    console.log(`The ${block.name} at ${blockPos} stays: I'm standing on it, and I'd fall ${fall} blocks.`);
    return fail("refused", `I'd fall ${fall} blocks`);
  }
  let result = await breakBlock(blockPos, options);
  // The pickaxe wore out, or it never had the right one: make one and try again
  const stood = bot.entity.position.floored();
  if (!result.ok && result.reason === "no_tool" && (await replaceBrokenTool(block))) {
    // Making it may have taken it off to a crafting table: back to where it
    // stood first, or the block is out of reach and its tunnel ends there
    if (!withinReach(blockPos)) await goTo(new pf.goals.GoalNear(stood.x, stood.y, stood.z, 1));
    result = await breakBlock(blockPos, options);
  }
  if (result.ok) console.log(`Broke ${block.name} at x:${blockPos.x}, y:${blockPos.y}, z:${blockPos.z}.`);
  else console.log(`Couldn't break the ${block.name} at ${blockPos}: ${describeFailure(result)}`);
  return result;
}
