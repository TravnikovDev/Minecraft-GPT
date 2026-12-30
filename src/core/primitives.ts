// Path: src/core/primitives.ts
// The checked game actions (Phase 3). Each one checks what it can before it
// starts (is that part of the world loaded, is it within reach, does the bot
// carry the item, does it have a tool), runs the game call with a time limit,
// the stop signal and the connection watched (core/guard), and then checks the
// world again: success means the server agreed. Actions in src/actions/ use
// these instead of calling bot.dig, bot.placeBlock, bot.equip... directly.

import type { Block } from "prismarine-block";
import type { Item } from "prismarine-item";
import type { Entity } from "prismarine-entity";
import type { Recipe } from "prismarine-recipe";
import type { goals } from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { bot, isOnline } from "./body";
import { bowQuality } from "./commonTools";
import { STOP_COLLECTING } from "./limits";
import { guarded } from "./guard";
import { paceClicks } from "./pace";
import { pathing, setMeal, shieldInHand, tools } from "./plugins";
import { adrift, inEmergency, inWater, isWater, MOST_WATER, nearestLand, swamTooFar } from "./water";
import { landLoaded, waitForLand } from "./chunks";
import { tooNear } from "./monuments";
import { couldNotGetOff, isCutOff, keepOutside, offTheLedge, wayOffTo } from "./overGround";
import { cutOff, inACave, underRock } from "./underRock";
import { avoidStep, byOwnPassage, inMinePassage, inOwnPassage, isNatural, isProtected, liquidBehind, setWalledIn, stepAllowed, walksMayDig, walledIn } from "./movements";
import { isAnyReflexActive } from "./reflexes";
import { placeKey, recentFailure } from "./failures";
import { forbiddenAt, noteRevert } from "./forbidden";
import { beginUse, holderOf, takeoverCount, waitTurn, type Resource } from "./leases";
import { currentSignal } from "./commandContext";
import { blocksMyMine } from "./keptOpen";
import { isOwnBlock, isOwnScaffold, placingOnPurpose, strands } from "./scaffold";
import { markSelfAction, on } from "./events";
import { describeFailure, fail, ok, wasStopped, type ActionResult } from "./result";
import pf from "mineflayer-pathfinder";

type Goal = goals.Goal;
type Pos = { x: number; y: number; z: number };

/** How far the bot can touch a block (from its eyes to the block's middle). */
export const REACH = 4.5;
// Blocks that fall: a new one dropping into the gap isn't the server putting it back
const FALLING = new Set(["sand", "red_sand", "gravel", "suspicious_sand", "suspicious_gravel", "anvil", "chipped_anvil", "damaged_anvil", "pointed_dripstone", "scaffolding"]);
const DIG_SLACK_MS = 3_000; // on top of the dig's own time (bot.digTime), which already counts water and air
const PLACE_TIMEOUT_MS = 5_000;
const EQUIP_TIMEOUT_MS = 5_000;
const CONSUME_TIMEOUT_MS = 8_000;
// A meal takes 32 of the server's ticks: 1.6 s, and longer when it's slow
// (letting go before that starts it over). Not over after this long, it's
// begun again, so often
const EAT_MS = 6_000;
const BITES = 2;
const EATEN_WHEN_FULL = new Set(["potion", "milk_bucket", "enchanted_golden_apple", "golden_apple", "chorus_fruit", "honey_bottle", "suspicious_stew"]);
const TOSS_TIMEOUT_MS = 3_000;
// mineflayer gives up waiting for a crafting table's window after 20 s; waiting
// longer than that lets its own timeout fire first, so no stale wait is left
// to grab the next window that opens (a chest)
const CRAFT_TIMEOUT_MS = 25_000;
// Recipe runs per craft call: one. Several runs in one open window stall
// after the first or second (mineflayer waits for a result slot that never
// updates): 47 cobblestone stairs took a 25 s timeout every 4 or 8 of them
// (game test). One run per call opens the window afresh each time, paced
const CRAFT_BATCH = 1;
const USE_TIMEOUT_MS = 5_000;
const CONFIRM_MS = 1_000; // how long the server gets to show the change
// A walk that gets nowhere for this long is stuck (owner: 8 s at most; a
// player notices in a few seconds). Digging or building a step counts as going
export const WALK_NO_PROGRESS_MS = 8_000;
// A rejected jump can take several physics ticks before the next attempt.
const PUSHBACK_BURST = 8;
const REJECTED_STEP = "server keeps rejecting the step";
// Digging or building its way along counts as progress, but not for ever in
// one spot: it placed the same scaffold block by a tree for over a minute
// (fresh-world test) and the 8 s limit never came: 8 s of it at most
const WORK_IN_PLACE_MS = 8_000;
const STUCK_PLACING = "stuck placing the next step";
// A walk that hasn't got 1.5 blocks anywhere, nor dug or built, in this long ends
export const WALK_NOWHERE_MS = 60_000;
// And one that's on the move but hasn't stepped anywhere new in this long:
// with no way there, the pathfinder walks to the nearest spot it can reach,
// searches again, goes to another, and back
export const WALK_PACING_MS = 45_000;
const PACING = "went back and forth";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const floor = (p: Pos): Vec3 => new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z));
const eyes = (): Vec3 => bot.entity.position.offset(0, bot.entity.height ?? 1.62, 0);
const middle = (p: Pos): Vec3 => new Vec3(p.x + 0.5, p.y + 0.5, p.z + 0.5);

/** Waits until `check` is true, up to `ms`. */
async function until(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await sleep(50);
  }
  return check();
}

// --- Reading the world: unknown is unknown -------------------------------------

/**
 * The block at a spot, or null when that part of the world isn't loaded.
 * Null means "unknown", never "air": callers must not walk, dig or build on it.
 */
export function knownBlock(pos: Pos): Block | null {
  return bot.blockAt(floor(pos)) ?? null;
}

/** True when the spot is loaded and empty (air, a plant, water or lava): something can be placed there. */
export function isReplaceable(block: Block | null): boolean {
  return block !== null && block.boundingBox === "empty";
}

/** True when the bot can touch the block at `pos` from where it stands. */
export function withinReach(pos: Pos, reach = REACH): boolean {
  return eyes().distanceTo(middle(floor(pos))) <= reach;
}

// --- Walking -----------------------------------------------------------------

/** The server's round trip, for how long to wait before trusting what the world shows. */
function settleMs(): number {
  const ping = (bot.player as { ping?: number } | undefined)?.ping ?? 100;
  return Math.max(100, 2 * ping + 50);
}

/** True when the bot stands at the goal, as the pathfinder itself judges it (a slab, farmland or a chest is fine). */
function atGoal(goal: Goal): boolean {
  const feet = bot.entity.position.floored();
  return goal.isEnd(feet as never) || goal.isEnd(feet.offset(0, 1, 0) as never);
}

/**
 * Tells a walk that goes back and forth over the same ground: call it with
 * the cell it's in; true once it hasn't been anywhere new for `ms`. Time
 * spent `busy` (digging, building, a reflex holding it) doesn't count. Pure.
 */
export function pacingWatch(now: number, ms = WALK_PACING_MS): (cell: Pos, busy: boolean, now: number) => boolean {
  const been = new Set<string>();
  let lastNew = now;
  return (cell, busy, at) => {
    const k = `${cell.x},${cell.y},${cell.z}`;
    if (busy || !been.has(k)) lastNew = at;
    been.add(k);
    return at - lastNew > ms;
  };
}

/**
 * Watches a walk: gives up when the bot gets no closer for a while (not
 * counting time a reflex holds it: running from a creeper, a fight).
 */
function walkWatchdog(checkRoute: () => string | undefined, explain: () => string, allowHandDig = false): { signal: AbortSignal; stop: () => void } {
  const controller = new AbortController();
  let last = bot.entity.position.clone();
  let lastProgress = Date.now();
  // Where and when it last really moved (digging or building in place isn't moving)
  let anchor = bot.entity.position.clone();
  let lastMoved = Date.now();
  let hopped = false;
  // Where it last really got somewhere (a reflex holding it doesn't count):
  // a walk that gets nowhere for a minute ends, whatever kept it "busy"
  // (game test: "thinking longer" by a tree, 4.5 minutes, no stall noticed)
  let lastGotSomewhere = Date.now();
  let workedAt = 0;
  const pacing = pacingWatch(Date.now());
  // A bare hand takes 15 seconds for deepslate. Only the actual dig
  // gets that time, once per cell even if the server puts it back.
  const handDigs = new Map<string, number>();
  const timer = setInterval(() => {
    if (!bot.entity || controller.signal.aborted) return;
    const stop = checkRoute();
    if (stop) {
      controller.abort(stop);
      return;
    }
    const here = bot.entity.position;
    const digging = Boolean(bot.pathfinder?.isMining?.() || bot.pathfinder?.isBuilding?.());
    if (swamTooFar()) {
      console.log(`Walk stopped: more than ${MOST_WATER} blocks of water, now at ${here.floored()}.`);
      controller.abort(TOO_MUCH_WATER);
      return;
    }
    if (pacing(here.floored(), digging || isAnyReflexActive(), Date.now())) {
      console.log(`Walk went back and forth for ${WALK_PACING_MS / 1000}s, now at ${here.floored()}: ${explain()}`);
      controller.abort(`${PACING} for ${WALK_PACING_MS / 1000}s`);
      return;
    }
    if (here.distanceTo(anchor) > 1.5) {
      anchor = here.clone();
      lastMoved = Date.now();
      lastGotSomewhere = Date.now();
    }
    if (bot.pathfinder?.isMining?.() || bot.pathfinder?.isBuilding?.()) workedAt = Date.now();
    if (Date.now() - lastGotSomewhere > WALK_NOWHERE_MS && Date.now() - workedAt > WORK_IN_PLACE_MS) {
      const holders = (["movement", "hands"] as const).map((r) => `${r}: ${holderOf(r)?.name ?? "free"}`).join(", ");
      console.log(`Walk got nowhere for ${WALK_NOWHERE_MS / 1000}s at ${here.floored()} (${holders}): ${explain()}`);
      controller.abort(`no progress for ${WALK_NOWHERE_MS / 1000}s`);
      return;
    }
    const working = Boolean(bot.pathfinder?.isMining?.() || bot.pathfinder?.isBuilding?.()) && Date.now() - lastMoved < WORK_IN_PLACE_MS;
    const target = allowHandDig && bot.pathfinder?.isMining?.() && bot.targetDigBlock;
    let breakingByHand = false;
    if (target) {
      const key = target.position.toString();
      if (!handDigs.has(key)) handDigs.set(key, Date.now() + Math.min(15_000, bot.digTime(target)));
      breakingByHand = Date.now() < handDigs.get(key)!;
    }
    if (here.distanceTo(last) > 0.5 || isAnyReflexActive() || working || breakingByHand) {
      last = here.clone();
      lastProgress = Date.now();
      if (isAnyReflexActive()) lastMoved = Date.now();
    } else if (Date.now() - lastProgress > WALK_NO_PROGRESS_MS) {
      // What it was doing, so a stall in a game test can be explained from the log
      const where = `${here.x.toFixed(2)}, ${here.y.toFixed(2)}, ${here.z.toFixed(2)}, ${bot.entity.onGround ? "on the ground" : "not on the ground"}`;
      if (!hopped) {
        // A player hops when stuck (wedged on a tree's leaves after chopping
        // its top, first game test): once, then a few more seconds to move
        hopped = true;
        console.log(`Walk stuck at ${where}: hopping. ${explain()}`);
        bot.setControlState("jump", true);
        setTimeout(() => bot.setControlState?.("jump", false), 400);
        lastProgress = Date.now() - WALK_NO_PROGRESS_MS / 2;
        return;
      }
      console.log(`Walk stalled at ${here.floored()} (${where}): ${explain()}`);
      controller.abort(`no progress for ${WALK_NO_PROGRESS_MS / 1000}s`);
    }
  }, 1_000);
  return { signal: controller.signal, stop: () => clearInterval(timer) };
}

/**
 * Walks to a goal and checks it really got there. Unreachable goals, a stop,
 * no progress for a while, a time limit or a dropped connection end it with
 * the matching reason. A goal changed by something else is "interrupted".
 */
// Where the last walk was headed (the stuck watcher remembers it when giving up)
let lastGoal: Pos | null = null;

/** The spot the last walk was headed for, if its goal has one. */
export function lastWalkGoal(): Pos | null {
  return lastGoal;
}

// Off a tree with no other way down: a drop up to this long (blocks), only
// keeping this much health after it
const MOST_TREE_DROP = 12;
const TREE_DROP_HEALTH = 10;
// Leaves and trunks: what it stands on when it spawned on top of a tree
const TREE_BLOCK = /_leaves$|_log$|_wood$|_stem$/;
// Blocks a right-click uses (the pathfinder's own list)
const INTERACTABLE: string[] = require("mineflayer-pathfinder/lib/interactable.json");

/** A real tree: leaves around it (a log cabin's roof has none), and nothing it or the owner built. */
function naturalTreeAround(at: Vec3): boolean {
  if (isProtected(at) || isOwnBlock(at)) return false;
  for (let dx = -2; dx <= 2; dx++)
    for (let dy = -2; dy <= 2; dy++)
      for (let dz = -2; dz <= 2; dz++) {
        if (bot.blockAt(at.offset(dx, dy, dz))?.name.endsWith("_leaves")) return true;
      }
  return false;
}

/**
 * The top of the trunk under or next to it: the nearest log column within 3
 * blocks sideways and 12 below its feet (null when it isn't up a tree).
 */
function trunkBelow(): Vec3 | null {
  if (!bot.entity || !bot.blockAt) return null;
  const feet = bot.entity.position.floored();
  let best: { at: Vec3; d: number } | null = null;
  for (let dx = -3; dx <= 3; dx++)
    for (let dz = -3; dz <= 3; dz++)
      for (let dy = 1; dy <= 12; dy++) {
        const at = feet.offset(dx, -dy, dz);
        if (!/_log$|_stem$/.test(bot.blockAt(at)?.name ?? "")) continue;
        const d = dx * dx + dz * dz;
        if (!best || d < best.d || (d === best.d && at.y > best.at.y)) best = { at, d };
        break; // the highest log of this column
      }
  return best?.at ?? null;
}

/**
 * Up a tree (it spawned on top of a spruce, fresh-world test): onto the top
 * of the trunk under it, then chops straight down it, a block at a time,
 * leaves and logs, until it stands on the ground; the logs come with it.
 * True if it got any lower.
 */
export async function climbDownTree(): Promise<boolean> {
  if (!onTree()) return false;
  // Only a real tree, never a wooden roof someone built
  const under = blockUnderMe();
  if (!under || !naturalTreeAround(under.position)) return false;
  const start = bot.entity.position.floored();
  const trunk = trunkBelow();
  console.log(`Up a tree at ${start}: ${trunk ? `chopping down the trunk at ${trunk.x}, ${trunk.z}` : "no trunk under me; digging straight down"}.`);
  // Onto the trunk's column: across the leaves at this height (breaking
  // leaves in the way is fine; they're natural)
  if (trunk && (start.x !== trunk.x || start.z !== trunk.z)) {
    const over = await walkTo(new pf.goals.GoalBlock(trunk.x, start.y, trunk.z));
    if (!over.ok) console.log(`Couldn't step over the trunk (${describeFailure(over)}); digging down from here.`);
  }
  let lower = false;
  for (let i = 0; i < 60 && bot.entity; i++) {
    if (currentSignal()?.aborted) break;
    const below = blockUnderMe();
    if (!below || !TREE_BLOCK.test(below.name)) break; // on the ground
    if (isProtected(below.position) || isOwnBlock(below.position)) break;
    const p = below.position;
    let drop = 0;
    while (drop < MOST_TREE_DROP && bot.blockAt(p.offset(0, -1 - drop, 0))?.boundingBox === "empty") drop++;
    // A drop it can take: onto something solid, and well enough for the fall
    // (a fall of drop + 1 hurts drop - 2): on top of a jungle tree a layer of
    // leaves is often all there is over a long drop, and with no blocks after
    // a death it stood up there for good
    if (drop > 3) {
      const landing = bot.blockAt(p.offset(0, -1 - drop, 0));
      const hurts = drop - 2;
      const ok = drop < MOST_TREE_DROP && landing !== null && landing.boundingBox === "block" && !/lava|magma|cactus/.test(landing.name) && bot.health - hurts >= TREE_DROP_HEALTH;
      if (!ok) {
        console.log(`Breaking the ${below.name} under me would drop me ${drop}+ blocks; stopping here.`);
        break;
      }
      console.log(`Breaking the ${below.name} under me drops me ${drop} blocks onto ${landing!.name} (health ${Math.round(bot.health)}): the only way down.`);
    }
    const broken = await breakBlock(p, { allowWithoutHarvest: true });
    if (!broken.ok) {
      console.log(`Couldn't break the ${below.name} under me (${describeFailure(broken)}).`);
      break;
    }
    lower = true;
    await sleep(350 + drop * 150); // falling onto the next block
  }
  if (lower) console.log(`Climbed down the tree, to ${bot.entity?.position.floored()}.`);
  return lower;
}

/**
 * A step two blocks straight ahead across an open gap (nothing under the
 * block between): a jump the walk plans and never takes (it stood on its
 * own scaffolding by a terracotta slope for minutes, again and again). The
 * gap's floor gets one of its building blocks, as a player would do, and
 * it's a plain step next time.
 */
async function fillGapBefore(step: Vec3): Promise<void> {
  const me = bot.entity?.position.floored();
  if (!me || !bot.blockAt) return;
  const dx = step.x - me.x;
  const dz = step.z - me.z;
  if (!((Math.abs(dx) === 2 && dz === 0) || (Math.abs(dz) === 2 && dx === 0)) || step.y - me.y > 1 || step.y < me.y) return;
  const mid = me.offset(Math.sign(dx), 0, Math.sign(dz));
  const floor = mid.offset(0, -1, 0);
  const open = (p: Vec3): boolean => bot.blockAt(p)?.boundingBox === "empty" && !/water|lava/.test(bot.blockAt(p)?.name ?? "");
  if (!open(mid) || !open(mid.offset(0, 1, 0)) || !open(floor)) return;
  const block = ["cobblestone", "cobbled_deepslate", "dirt"].find((n) => carried(n) > 0);
  if (!block) return;
  const put = await placeBlockAtNow(block, floor);
  console.log(`Gap before ${step}: ${put.ok ? `filled at ${floor} with ${block}` : `couldn't fill it (${describeFailure(put)})`}.`);
}

/**
 * A step it keeps failing to enter though its map says it's open: likely a
 * "ghost" (the server put back a block it dug and the bot never heard; it
 * pushed against a step of its own stairs for minutes, fresh-world test).
 * Like a player, it right-clicks there with a pickaxe or sword in hand
 * (they do nothing to a block): the server answers every click by sending
 * the clicked block and the one next to it, so the map is right again and
 * the next path digs it.
 */
async function resyncStep(step: Vec3, stopped: () => boolean): Promise<void> {
  if (stopped()) return;
  const tool = bot.inventory?.items().find((i) => /_pickaxe$|_sword$/.test(i.name));
  if (!tool || !bot.blockAt) return;
  const before = [step, step.offset(0, 1, 0)].map((c) => bot.blockAt(c)?.name ?? "?");
  // Only air or a plain block is clicked: never a door, chest, bed, gate or
  // anything else a right-click would use
  const usable = new Set<string>(INTERACTABLE);
  const harmless = (b: Block): boolean => b.name.endsWith("air") || (b.boundingBox === "block" && !usable.has(b.name) && !/_door$|_trapdoor$|_bed$|chest|barrel|furnace|_gate$/.test(b.name));
  try {
    if (bot.heldItem?.name !== tool.name) {
      const held = await equipItem(tool.name);
      if (!held.ok) return;
    }
    // Its floor's top (answers: floor and feet), then the feet cell's top (feet and head)
    for (const cell of [step.offset(0, -1, 0), step]) {
      if (stopped()) return;
      const b = bot.blockAt(cell);
      // Turning to click needs physics ticks. A disconnect stops the ticks,
      // so use the guarded click or the walk can hold its mine rules forever.
      if (b && harmless(b) && !(await useBlockNow(b)).ok) return;
    }
    await sleep(300); // the answers
  } catch (error) {
    console.log(`Couldn't check the step at ${step} with the server: ${(error as Error).message}`);
    return;
  }
  if (stopped()) return;
  const after = [step, step.offset(0, 1, 0)].map((c) => bot.blockAt(c)?.name ?? "?");
  const changed = after.some((n, i) => n !== before[i]);
  console.log(`Checked the step at ${step} with the server: ${changed ? `it was really ${after.join(" / ")} (I had ${before.join(" / ")})` : `still ${after.join(" / ")}`}.`);
}

/**
 * Stuck climbing a step in a tunnel (a 3-high diagonal stair: it hung at the
 * riser twice, fresh-world tests): a player digs out the block over their
 * head and jumps again. Breaks the block above its head here and above the
 * next step's head, when they're natural and solid, and its walks may dig them.
 */
async function headroomForStep(next: Vec3): Promise<void> {
  if (!bot.entity || !bot.blockAt) return;
  const feet = bot.entity.position.floored();
  if (next.y <= feet.y) return; // not a climb
  // (the cell right over its head first: a jump onto the step needs it free)
  for (const cell of [feet.offset(0, 2, 0), feet.offset(0, 3, 0), next.offset(0, 2, 0)]) {
    const b = bot.blockAt(cell);
    if (!b || b.boundingBox !== "block" || !isNatural(b.name) || isProtected(cell) || !walksMayDig(cell)) continue;
    // (by hand too: with no pickaxe left it only has to be gone)
    const broken = await breakBlock(cell, { allowWithoutHarvest: true });
    console.log(broken.ok ? `Dug out the ${b.name} over my head at ${cell} to get up the step.` : `Couldn't dig the ${b.name} over my head at ${cell}: ${describeFailure(broken)}.`);
  }
}

/** What the bot's keys and body were doing when a walk stalled (to explain it from the log). */
function controlsNow(next: { x: number; z: number } | null): string {
  const c = (bot.controlState ?? {}) as unknown as Record<string, boolean>;
  const held = (["forward", "back", "left", "right", "jump", "sprint", "sneak"] as const).filter((k) => c[k]);
  const deg = (r: number): number => Math.round((r * 180) / Math.PI);
  const p = bot.entity.position;
  const want = next ? `, path wants ${deg(Math.atan2(-(Math.floor(next.x) + 0.5 - p.x), -(Math.floor(next.z) + 0.5 - p.z)))}` : "";
  const effects = Object.keys(bot.entity.effects ?? {}).length;
  // Every block whose collision box touches its body (within 0.1): what physics bumps into
  const touching: string[] = [];
  const w = 0.3 + 0.1;
  for (let x = Math.floor(p.x - w); x <= Math.floor(p.x + w); x++)
    for (let y = Math.floor(p.y - 0.1); y <= Math.floor(p.y + 1.9); y++)
      for (let z = Math.floor(p.z - w); z <= Math.floor(p.z + w); z++) {
        const b = bot.blockAt(new Vec3(x, y, z), false);
        for (const sh of (b?.shapes ?? []) as number[][]) {
          const [x0, y0, z0, x1, y1, z1] = [x + sh[0]!, y + sh[1]!, z + sh[2]!, x + sh[3]!, y + sh[4]!, z + sh[5]!];
          if (x1 >= p.x - w && x0 <= p.x + w && z1 >= p.z - w && z0 <= p.z + w && y1 >= p.y - 0.1 && y0 <= p.y + 1.9) {
            touching.push(`${b!.name} ${x},${y},${z}`);
            break;
          }
        }
      }
  return `keys ${held.join("+") || "none"}, facing ${deg(bot.entity.yaw)}${want}${effects ? `, ${effects} effects` : ""}; touching ${touching.join("; ") || "nothing"}`;
}

/** The block it stands on: under its middle, or (on an edge) under a corner of its body. */
function blockUnderMe(): Block | null {
  if (!bot.entity || !bot.blockAt) return null;
  const { x, y, z } = bot.entity.position;
  for (const [dx, dz] of [[0, 0], [0.29, 0.29], [0.29, -0.29], [-0.29, 0.29], [-0.29, -0.29]] as const) {
    const b = bot.blockAt(new Vec3(x + dx!, y - 0.5, z + dz!).floored());
    if (b && b.boundingBox === "block") return b;
  }
  return null;
}

/** True when it stands on a tree's leaves or trunk. */
const onTree = (): boolean => TREE_BLOCK.test(blockUnderMe()?.name ?? "");

// A path search that ran out of time gets one more go with this much (down
// its mine, the way back to an ore "took too long to decide", fresh-world test)
const LONG_THINK_MS = 15_000;

// Walled in: every walk "no path" for this long without it moving from the
// spot (game test: three hours in a pocket of its mine shut by its own
// seals); then for a while its walks break through its own fillers
const WALLED_IN_AFTER_MS = 2 * 60_000;
const WALLED_IN_FOR_MS = 5 * 60_000;
let noPathSince: { at: number; pos: Vec3 } | null = null;

/**
 * Keeps count of walks with no path from one spot; true when that's gone on
 * long enough that it's walled in (its walks now break its own fillers).
 */
function noteWalk(result: ActionResult): boolean {
  if (!bot.entity) return false;
  const here = bot.entity.position;
  const moved = !noPathSince || noPathSince.pos.distanceTo(here) > 4;
  if (result.ok) {
    if (moved) noPathSince = null;
    return false;
  }
  // No path, or a walk that stalls on the spot every time (game test: on its
  // own cobblestone bridge in a cave by its mine, "path partial, 0 moves",
  // every walk timed out for 5 minutes and none ever said "no path")
  const noWay = (result.reason === "unreachable" && /no path/i.test(result.detail ?? "")) || (result.reason === "timeout" && /no progress/i.test(result.detail ?? ""));
  if (!noWay || walledIn()) return false;
  if (moved) {
    noPathSince = { at: Date.now(), pos: here.clone() };
    return false;
  }
  if (Date.now() - noPathSince!.at < WALLED_IN_AFTER_MS) return false;
  noPathSince = null;
  setWalledIn(WALLED_IN_FOR_MS);
  console.log(`Walled in at ${here.floored()}: no way anywhere for ${WALLED_IN_AFTER_MS / 60_000} minutes; breaking through my own cobblestone and dirt, and my mine's walls, to get out.`);
  return true;
}

export const TOO_MUCH_WATER = `that takes me through more than ${MOST_WATER} blocks of water without a boat`;

/** Out in water it may not be in, or can't get out of by the rule: to the nearest land, however far. True when it's there. */
export async function toLand(why = "too far out", range = 1): Promise<boolean> {
  // Land a swimmer can climb onto first (a block over the water at most):
  // its own walkway a block higher in a lake was the nearest, and there was
  // no way up onto it from the water
  let last: Vec3 | null = null;
  for (const highest of [CLIMBS_OUT, 3]) {
    const land = await nearestLand(highest, stepAllowed);
    if (!land || (last && land.equals(last))) continue;
    last = land;
    console.log(`In the water at ${bot.entity.position.floored()}, ${why}: to land at ${land}.`);
    const there = await inEmergency(() => goTo(new pf.goals.GoalNear(land.x, land.y, land.z, range), { ashore: true }));
    if (there.ok) return true;
    console.log(`Couldn't get to land at ${land}: ${describeFailure(there)}.`);
    if (wasStopped(there)) return false;
    if (!bot.entity || bot.vehicle) return false;
    if (!inWater()) return bot.entity.onGround;
  }
  if (!last) console.log(`In the water at ${bot.entity.position.floored()}, ${why}: I see no land.`);
  return false;
}

// How far over its feet in the water land may be for it to climb out onto it
const CLIMBS_OUT = 1;

type GoOptions = { allowHandDig?: boolean; timeoutMs?: number; stopWhen?: () => boolean; climbedDown?: boolean; thoughtLonger?: boolean; offLedge?: boolean; ashore?: boolean };
export async function goTo(goal: Goal, options: GoOptions = {}): Promise<ActionResult> {
  // From out in the water, to land first; a way on through it would go on and on
  const may = (): boolean => !options.ashore && !isAnyReflexActive() && !currentSignal()?.aborted;
  if (may() && adrift()) await toLand();
  const result = await darkKeptOut(goal, () => goThere(goal, options));
  if (result.ok || !may()) return result;
  if (adrift()) await toLand();
  // In the water with no way on: its banks are too steep, or what it has swum
  // already leaves too little for the way out. To land first, then once more
  else if (result.reason === "unreachable" && bot.entity && typeof bot.blockAt === "function" && inWater() && (await toLand("with no way on")) && may()) return goThere(goal, options);
  return result;
}

/**
 * `walk`, keeping out of what isn't lit (a dark cave: rock over it and little
 * light) when it sets out up on the ground: never into the dark on the way,
 * but for its own passages. Not when it goes into the dark on purpose (what's
 * there is what it's after) or is in it already (it gets out the nearest way).
 */
async function darkKeptOut(goal: Goal, walk: () => Promise<ActionResult>): Promise<ActionResult> {
  const at = goal as unknown as { x?: number; y?: number; z?: number };
  const me = bot.entity?.position;
  const overworld = /overworld$/.test(String(bot.game?.dimension ?? ""));
  // (under rock in its own shelter or tunnels it sets out all the same: from
  // its shelter a way up to its mine's entrance went by the caves)
  const feet = me?.offset(0, 0.5, 0);
  if (!me || !feet || !overworld || typeof bot.blockAt !== "function" || (underRock(feet) && !inOwnPassage(feet.floored()) && !inMinePassage(feet.floored()))) return walk();
  if (at.x !== undefined && at.y !== undefined && at.z !== undefined && inACave(new Vec3(at.x, at.y, at.z))) return walk();
  keepOutside("walk", true, (p) => inOwnPassage(p) || inMinePassage(p));
  try {
    return await walk();
  } finally {
    keepOutside("walk", false);
  }
}

/** Why it doesn't go there. */
export const NEAR_MONUMENT = "there's an ocean monument near there, and I keep away from its guardians";

// Digging up a bank can remove the very block it meant to stand on.
// A neighbouring spot on the rim is enough if it can walk on from there.
class GoalOffLedge extends pf.goals.GoalBlock {
  override isEnd(node: pf.Move): boolean {
    if (super.isEnd(node)) return true;
    if (node.y !== this.y || Math.abs(node.x - this.x) + Math.abs(node.z - this.z) !== 1) return false;
    if (bot.blockAt(new Vec3(this.x, this.y - 1, this.z))?.boundingBox !== "empty") return false;
    const feet = new Vec3(node.x, node.y, node.z);
    if (bot.blockAt(feet.offset(0, -1, 0))?.boundingBox !== "block") return false;
    for (const p of [feet, feet.offset(0, 1, 0)]) {
      const b = bot.blockAt(p);
      if (b?.boundingBox !== "empty" || isWater(b.name) || b.name === "lava") return false;
    }
    return !cutOff(feet);
  }
}

async function goThere(goal: Goal, options: GoOptions): Promise<ActionResult> {
  // (no land under it yet: every way would be taken for none)
  if (!landLoaded(0)) {
    const signal = currentSignal();
    await waitForLand(0, () => signal?.aborted === true);
    if (signal?.aborted) return fail("aborted", "stopped");
  }
  // Too near to an ocean monument: it'd look for a way for seconds
  const to = goal as unknown as { x?: unknown; z?: unknown };
  if (bot.entity && typeof to.x === "number" && typeof to.z === "number" && !isAnyReflexActive() && tooNear({ x: to.x, z: to.z }, bot.entity.position)) return fail("refused", NEAR_MONUMENT);
  // In bed with somewhere to go: up first (game test: its new bed's
  // milestone put it to sleep in the evening, and the next task walked 60 s
  // on the spot, the server pulling it back into the bed 147 times)
  if (bot.isSleeping) {
    console.log("In bed with somewhere to go: getting up first.");
    const up = await wakeUp();
    if (!up.ok) return up;
  }
  // Walled in, a pillar of its blocks is a way too (in a pit 1 wide with sand
  // on every side nothing could be dug, sand falls, and with pillars off it
  // stood in it for good, 126 cobblestone in its bag)
  const walk = (): Promise<ActionResult> => (walledIn() ? pathing.withRules({ allow1by1towers: true }, () => walkTo(goal, options)) : walkTo(goal, options));
  let result = await walk();
  if (noteWalk(result)) result = await walk();
  if (!result.ok && result.reason === "unreachable" && !options.thoughtLonger && /too? long to decide/i.test(result.detail ?? "")) {
    const saved = pathing.thinkTimeout;
    pathing.thinkTimeout = Math.max(saved, LONG_THINK_MS);
    try {
      console.log("The way there took too long to work out; thinking longer.");
      result = await walkTo(goal, options);
    } finally {
      pathing.thinkTimeout = saved;
    }
  }
  // No way from up a tree: down the trunk, then once more
  if (!result.ok && result.reason === "unreachable" && !options.climbedDown && bot.entity && onTree() && (await climbDownTree())) {
    return goTo(goal, { ...options, climbedDown: true });
  }
  // No way, and cut off where it stands: first to the open ground beyond,
  // which it may dig its way to, then on as ever
  if (!result.ok && result.reason === "unreachable" && !options.offLedge && /no path/i.test(result.detail ?? "") && isCutOff()) {
    // (shut in by something of its own that it can simply take down again)
    if (!currentSignal()?.aborted && (await unhem())) return goTo(goal, { ...options, offLedge: true });
    if (swimmingOn() !== null) {
      const up = await using(["movement"], cutLedge);
      if (!up.ok && wasStopped(up)) return result;
    }
    const beyond = await wayOffTo();
    console.log(`Cut off at ${bot.entity.position.floored()}: I can't walk away from here${beyond ? `; digging my way to ${beyond}` : ", and I see no open ground to get to"}.`);
    // (stopped, or cut in on by a reflex, it may well try again at once)
    if (currentSignal()?.aborted) return result;
    if (!beyond) {
      couldNotGetOff();
      return result;
    }
    const off = await offTheLedge(() => goTo(new GoalOffLedge(beyond.x, beyond.y, beyond.z), { offLedge: true }));
    if (!off.ok) {
      console.log(`Couldn't get to ${beyond}: ${describeFailure(off)}.`);
      if (!wasStopped(off) && off.reason !== "interrupted") couldNotGetOff();
      return off;
    }
    return goTo(goal, { ...options, offLedge: true });
  }
  return result;
}

// What of its own work shuts it in where it stands, taken out of its way; true when anything was (building/ sets it)
let unhem: () => Promise<boolean> = async () => false;
/** Says what to take down when it's shut in by its own work. */
export const setUnhem = (fn: () => Promise<boolean>): void => {
  unhem = fn;
};

const isWaterAt = (p: Vec3): boolean => /^(water|bubble_column)$/.test(bot.blockAt(p)?.name ?? "");

/** The top cell of the water it swims in (nothing solid right under it), or null. */
function swimmingOn(): Vec3 | null {
  let top = bot.entity.position.floored();
  if (!isWaterAt(top)) top = top.offset(0, -1, 0);
  if (!isWaterAt(top) || bot.entity.onGround) return null;
  while (isWaterAt(top.offset(0, 1, 0))) top = top.offset(0, 1, 0);
  return top;
}

// How much of the water's surface it looks along for a place to get out
const SURFACE_CELLS = 600;
const SIDES = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];
const CLIMB_OUT_MS = 5_000;
const LOOSE = /^(sand|red_sand|gravel|suspicious_sand|suspicious_gravel)$|_concrete_powder$/;

/**
 * Out of water with walls all round: the two blocks over the water's level
 * dug out of a wall, and up onto that ledge. A reflex that needs the body
 * ends it (and its keys are then left alone).
 */
async function cutLedge(): Promise<ActionResult> {
  const top = swimmingOn();
  if (!top) return ok();
  const before = takeoverCount("movement");
  const me = bot.entity;
  const mine = (): boolean => takeoverCount("movement") === before && bot.entity === me && !currentSignal()?.aborted;
  const open = (p: Vec3): boolean => bot.blockAt(p)?.boundingBox === "empty" && !isWaterAt(p) && bot.blockAt(p)?.name !== "lava";
  const name = (p: Vec3): string => bot.blockAt(p)?.name ?? "";
  const mayDig = (p: Vec3): boolean =>
    isNatural(name(p)) && !LOOSE.test(name(p)) && !isProtected(p) && !forbiddenAt(p) && !liquidBehind(p, (x, y, z) => bot.blockAt(new Vec3(x, y, z))?.name ?? null);
  // Along the surface, the nearest first
  const seen = new Set([top.toString()]);
  const todo = [top];
  const spots: { water: Vec3; ledge: Vec3 }[] = [];
  for (let c = todo.shift(); c && seen.size < SURFACE_CELLS && spots.length < 6; c = todo.shift()) {
    const room = open(c.offset(0, 1, 0)) && open(c.offset(0, 2, 0));
    for (const side of SIDES) {
      const next = c.plus(side);
      if (isWaterAt(next)) {
        if (!seen.has(next.toString()) && open(next.offset(0, 1, 0))) todo.push(next);
        seen.add(next.toString());
        continue;
      }
      const [feet, head] = [next.offset(0, 1, 0), next.offset(0, 2, 0)];
      if (room && bot.blockAt(next)?.boundingBox === "block" && !LOOSE.test(name(next.offset(0, 3, 0))) && [feet, head].every((p) => open(p) || mayDig(p))) spots.push({ water: c, ledge: feet });
    }
  }
  for (const { water, ledge } of spots) {
    if (!mine()) return fail("interrupted", "something else needed the body");
    if (bot.entity.position.distanceTo(water.offset(0.5, 0.5, 0.5)) > 1.5) {
      const there = await walkTo(new pf.goals.GoalNear(water.x, water.y, water.z, 1));
      if (!mine()) return wasStopped(there) ? there : fail("interrupted", "something else needed the body");
    }
    try {
      for (const p of [ledge.offset(0, 1, 0), ledge]) {
        if (!mine()) return fail("interrupted", "something else needed the body");
        bot.setControlState("jump", true); // keeps it at the top of the water
        if (!open(p)) await breakBlock(p, { allowWithoutHarvest: true });
      }
      if (!open(ledge) || !open(ledge.offset(0, 1, 0))) continue;
      for (const end = Date.now() + CLIMB_OUT_MS; Date.now() < end && mine(); ) {
        await bot.lookAt(ledge.offset(0.5, 1.2, 0.5), true);
        if (!mine()) break;
        bot.setControlState("jump", true);
        bot.setControlState("forward", true);
        await sleep(100);
        if (mine() && bot.entity.onGround && bot.entity.position.y >= ledge.y - 0.1) {
          console.log(`Cut a ledge out of the water at ${ledge}, and got up on it.`);
          return ok();
        }
      }
    } finally {
      if (takeoverCount("movement") === before && bot.entity === me) {
        bot.setControlState("jump", false);
        bot.setControlState("forward", false);
      }
    }
    console.log(`Couldn't get up out of the water at ${ledge}.`);
  }
  if (spots.length === 0) console.log(`No place to cut a ledge out of the water round ${top}.`);
  return fail("unreachable", "no way up out of the water");
}

async function walkTo(goal: Goal, options: GoOptions = {}): Promise<ActionResult> {
  const connection = bot;
  const g = goal as unknown as Partial<Pos>;
  const spot = typeof g.x === "number" && typeof g.y === "number" && typeof g.z === "number" ? { x: g.x, y: g.y, z: g.z } : null;
  if (spot) {
    // Got stuck going there a little while ago: don't walk into the same dead end
    const failed = recentFailure(placeKey(spot));
    if (failed) return fail("unreachable", `${failed} a little while ago`);
    lastGoal = spot;
  }
  // The pathfinder's last word on this walk (a path, no path, a timeout)
  type Route = { status: string; visitedNodes?: number; time?: number; path: Array<Pos & { toBreak?: unknown[]; toPlace?: unknown[] }> };
  let route: Route | undefined;
  let replanned = false;
  let detoured = false;
  let placing: { step: Vec3; left: number; since: number } | undefined;
  let retriedPlacement = false;
  let pushback: { step: Vec3; at: Vec3; since: number; count: number } | undefined;
  // Searches reported and goals set, for a walk that stands still with no way
  // worked out: still searching, or begun again and again
  let searches = 0;
  let goalsSet = 0;
  const onGoal = (): void => {
    goalsSet++;
    route = undefined;
    placing = undefined;
    pushback = undefined;
  };
  bot.on?.("goal_updated" as never, onGoal as never);
  const onPath = (r: Route): void => {
    if (pathing.currentGoal() !== goal) return;
    searches++;
    // The pathfinder shifts each step off this very array as it walks.
    route = r;
  };
  const checkRoute = (): string | undefined => {
    const next = route?.path[0];
    // The pathfinder can replace a route while the bot is still jumping
    // against the same block. Compare cells and allow for the jump height.
    if (pushback && (
      Date.now() - pushback.since > WALK_NO_PROGRESS_MS || !next || !pushback.step.equals(floor(next)) ||
      bot.entity.position.xzDistanceTo(pushback.at) > 0.5 || Math.abs(bot.entity.position.y - pushback.at.y) > 1.5 ||
      isAnyReflexActive() || bot.pathfinder?.isMining?.() || bot.pathfinder?.isBuilding?.()
    )) pushback = undefined;
    if (options.stopWhen && pathing.currentGoal() === goal && !isAnyReflexActive() && !currentSignal()?.aborted && options.stopWhen()) {
      pathing.stopIf(goal);
      return;
    }
    // Jumping to place a scaffold can keep both movement and building
    // active. The pathfinder takes each placement off the step's list.
    if (next && pathing.currentGoal() === goal && bot.pathfinder?.isBuilding?.() && !isAnyReflexActive() && !currentSignal()?.aborted) {
      const left = next.toPlace?.length ?? 0;
      if (!placing || !placing.step.equals(floor(next)) || placing.left !== left) {
        placing = { step: floor(next), left, since: Date.now() };
      } else if (Date.now() - placing.since >= WORK_IN_PLACE_MS) {
        if (retriedPlacement) return STUCK_PLACING;
        console.log(`Walk stuck placing a step at ${placing.step}. Finding a fresh path.`);
        retriedPlacement = true;
        placing = undefined;
        pathing.replan();
        return;
      }
    } else placing = undefined;
    // The pathfinder keeps walking into a rejected step after a position
    // correction. Try another route once while the original goal still owns it.
    if (pushback && pushback.count >= PUSHBACK_BURST &&
        pathing.currentGoal() === goal && pathing.isMoving() && !currentSignal()?.aborted && !atGoal(goal)) {
      if (detoured) return REJECTED_STEP;
      detoured = true;
      avoidStep(pushback.step);
      console.log(`Server pushed me back ${pushback.count} times. Trying a way around ${pushback.step}.`);
      pushback = undefined;
      pathing.replan();
      return;
    }
    // The last step can be close enough to leave the path, yet the bot's
    // feet are still in the next cell over. An empty path then waits for
    // the goal forever. Start once more from where it actually stopped.
    if (replanned || route?.status !== "success" || route.path.length || pathing.currentGoal() !== goal) return;
    if (pathing.isMoving() || isAnyReflexActive() || currentSignal()?.aborted || atGoal(goal)) return;
    replanned = true;
    console.log(`Walk ended short at ${bot.entity.position.floored()}. Finding the last steps again.`);
    pathing.replan();
  };
  const describePath = (): string => {
    const r = route;
    if (!r) return "no path computed yet";
    const next = r.path[0];
    const how = next ? ` (next ${Math.floor(next.x)}, ${Math.floor(next.y)}, ${Math.floor(next.z)}${next.toBreak?.length ? `, breaking ${next.toBreak.length}` : ""}${next.toPlace?.length ? `, placing ${next.toPlace.length}` : ""})` : "";
    let lastPath = `${r.status}, ${r.path.length} moves${how}`;
    if (r.path.length === 0) lastPath += `; ${searches} searches, ${goalsSet} goals set, ${r.visitedNodes ?? "?"} nodes in ${Math.round(r.time ?? 0)} ms`;
    return lastPath;
  };
  bot.on?.("path_update" as never, onPath as never);
  // Times the server put it back where it was (it refused a move): a stall
  // against an open step may be the server saying no
  let movedBack = 0;
  const onForced = (): void => {
    movedBack++;
    const step = route?.path[0];
    if (!step || !bot.entity || pathing.currentGoal() !== goal || isAnyReflexActive()) return;
    const cell = floor(step);
    if (pushback?.step.equals(cell) && bot.entity.position.distanceTo(pushback.at) <= 0.5) pushback.count++;
    else pushback = { step: cell, at: bot.entity.position.clone(), since: Date.now(), count: 1 };
  };
  bot.on?.("forcedMove" as never, onForced as never);
  // The first few server teleports of a walk, raw, with where the bot was
  // just before (it keeps getting put back at a step it's pushing into)
  let shown = 0;
  const client = (bot as unknown as { _client?: { prependListener?: (e: string, f: (p: unknown) => void) => void; removeListener?: (e: string, f: (p: unknown) => void) => void } })._client;
  const onTeleport = (packet: unknown): void => {
    if (shown++ >= 3 || !bot.entity) return;
    const p = bot.entity.position;
    const v = bot.entity.velocity;
    console.log(`Server teleport ${shown}: ${JSON.stringify(packet)}; I was at ${p.x.toFixed(3)}, ${p.y.toFixed(3)}, ${p.z.toFixed(3)} moving ${v.x.toFixed(3)}, ${v.y.toFixed(3)}, ${v.z.toFixed(3)}, ${bot.entity.onGround ? "on the ground" : "in the air"}.`);
  };
  client?.prependListener?.("position", onTeleport);
  const block = (dy: number): string => bot.blockAt(bot.entity.position.floored().offset(0, dy, 0))?.name ?? "?";
  const watchdog = walkWatchdog(checkRoute, () => {
    const next = route?.path[0];
    const at = (dy: number): string => next ? bot.blockAt(floor(next).offset(0, dy, 0))?.name ?? "?" : "?";
    return (
      `goal ${spot ? `${spot.x}, ${spot.y}, ${spot.z}` : goal.constructor.name}; path ${describePath()}; ` +
      `moving ${bot.pathfinder?.isMoving() ?? "?"}, mining ${bot.pathfinder?.isMining() ?? "?"}, building ${bot.pathfinder?.isBuilding() ?? "?"}; ` +
      `below ${block(-1)}, feet ${block(0)}, head ${block(1)}, over head ${block(2)}` +
      // And around the step it's trying to reach: why it can't get onto it
      (next ? `; next step: floor ${at(-1)}, feet ${at(0)}, head ${at(1)}, over head ${at(2)}` : "") +
      `; ${controlsNow(next ?? null)}, server moved me back ${movedBack} times`
    );
  }, options.allowHandDig);
  try {
    let stoppedOn: Pos | undefined;
    const walked = await guarded("walking", (signal) => pathing.goto(goal, signal, options.stopWhen), {
      timeoutMs: options.timeoutMs ?? 10 * 60_000, // the watchdog ends stuck walks long before this
      watchdog: watchdog.signal,
      onStop: () => {
        if (pathing.currentGoal() === goal && pathing.isMoving()) stoppedOn = route?.path[0];
        pathing.stopIf(goal); // never clear a reflex's goal or a paused follow
      },
    });
    if (!walked.ok) {
      // A walk with no path leaves its goal set in the pathfinder, which goes
      // on walking and digging toward it, cutting off every dig after it
      pathing.stopIf(goal);
      if (walked.reason === "timeout" && walked.detail.includes(TOO_MUCH_WATER)) return fail("unreachable", TOO_MUCH_WATER);
      // Not stuck on a step, nor walled in: there's no way there
      if (walked.reason === "timeout" && walked.detail.includes(PACING)) return fail("unreachable", `no way there (${PACING})`);
      // Stuck on a step: the next walk routes around it, and the bot asks the
      // server what's really there (it may be a block it thinks it dug)
      if (walked.reason === "timeout" && stoppedOn) {
        const next = floor(stoppedOn);
        const stopped = () => connection !== bot || !isOnline() || Boolean(currentSignal()?.aborted);
        await resyncStep(next, stopped);
        if (stopped()) return fail("aborted", "stopped while checking the step");
        if (!walked.detail.includes(REJECTED_STEP) && !walked.detail.includes(STUCK_PLACING)) {
          await headroomForStep(next);
          if (stopped()) return fail("aborted", "stopped while clearing the step");
          await fillGapBefore(next);
        }
        avoidStep(stoppedOn);
      }
      return walked;
    }
  } finally {
    watchdog.stop();
    bot.removeListener?.("path_update" as never, onPath as never);
    bot.removeListener?.("goal_updated" as never, onGoal as never);
    bot.removeListener?.("forcedMove" as never, onForced as never);
    client?.removeListener?.("position", onTeleport);
    // Only a walk in progress can be blamed for being stuck (not one that ended, at a chest or a table)
    if (spot && lastGoal === spot) lastGoal = null;
  }
  if (!bot.entity) return fail("disconnected", "no body after walking");
  if (!atGoal(goal)) return fail("unreachable", "stopped short of the goal");
  return ok();
}

// --- Breaking blocks ------------------------------------------------------------

export type BreakOptions = {
  /** Recheck the target and the danger after waiting for hands or a tool. */
  stillWanted?: (block: Block) => boolean;
  /** Break it even if the drop is lost (leaves, or clearing the way). Default: a tool that harvests it is required. */
  allowWithoutHarvest?: boolean;
  /** Break it even with water or lava behind it (the drowning reflex digging up for air). */
  intoLiquid?: boolean;
  /** Don't wait for the server to put it back: the caller checks several together (cameBack). */
  checkLater?: boolean;
  /** The item it holds for it, in place of its best tool (shears: only they give a leaf block, and a hoe is as quick). */
  holding?: string;
};

/**
 * Breaks the block at `pos` with the best tool it carries, and checks it is
 * really gone. The bot must already be within reach. Air, water and lava are
 * "nothing to break" (ok, with `alreadyGone`).
 */
async function breakBlockNow(pos: Pos, options: BreakOptions = {}): Promise<ActionResult<{ name: string; alreadyGone: boolean }>> {
  const at = floor(pos);
  const block = knownBlock(at);
  if (!block) return fail("unknown_block", `${at} isn't loaded`);
  if (block.name === "air" || block.name === "cave_air" || block.name === "water" || block.name === "lava") {
    return ok({ name: block.name, alreadyGone: true });
  }
  if (options.stillWanted && !options.stillWanted(block)) return fail("interrupted", "the dig is no longer safe");
  const keepOut = forbiddenAt(at);
  if (keepOut) return fail("forbidden", keepOut.reason);
  // Never its scaffolding that more of it stands on: that would hang in the air
  if (isOwnScaffold(at, block.name) && strands(at)) return fail("refused", `more of my scaffolding stands on the ${block.name} at ${at}`);
  // Never a block with water or lava behind it (owner): it floods in
  if (!options.intoLiquid && liquidBehind(at, (x, y, z) => knownBlock(new Vec3(x, y, z))?.name ?? null)) return fail("refused", `water or lava behind the ${block.name} at ${at}`);
  if (!withinReach(at)) return fail("out_of_reach", `${block.name} at ${at}`);
  if (bot.game.gameMode !== "creative") {
    if (options.holding) {
      const inHand = await equipItemNow(options.holding);
      if (!inHand.ok) return inHand;
    } else {
      const tool = await guarded("taking a tool", () => tools.equipForBlock(block), { timeoutMs: CONFIRM_MS * 5 });
      if (!tool.ok && tool.reason !== "error") return tool;
    }
    const held = bot.heldItem ? bot.heldItem.type : null;
    if (!options.allowWithoutHarvest && !block.canHarvest(held)) return fail("no_tool", `nothing I carry harvests ${block.name}`);
  }
  if (options.stillWanted) {
    const current = knownBlock(at);
    if (!current || current.stateId !== block.stateId || !options.stillWanted(current)) return fail("interrupted", "the dig is no longer safe");
  }
  if (!bot.canDigBlock(block)) return fail("refused", `${block.name} can't be broken`);
  const before = block.stateId;
  markSelfAction(at);
  const dug = await guarded(`digging ${block.name}`, () => bot.dig(block, true), {
    timeoutMs: bot.digTime(block) * 1.5 + DIG_SLACK_MS,
    onStop: () => bot.stopDigging(),
  });
  if (!dug.ok) return dug;
  // mineflayer writes air into its own world copy the moment the dig ends;
  // the server's answer comes a round trip later, and a protected area puts
  // the block back then. Only the state after that counts.
  if (!options.checkLater && (await cameBack([{ at, name: block.name, stateId: before }]))) return fail("reverted", `${block.name} at ${at} came back`);
  return ok({ name: block.name, alreadyGone: false });
}

/** A block as it was before it was broken. */
export type Broken = { at: Vec3; name: string; stateId: number };

/** The first of these blocks, broken just now, that the server put back, or null: one wait for all of them. */
export async function cameBack(broken: Broken[]): Promise<Broken | null> {
  if (broken.length === 0) return null;
  await sleep(settleMs());
  // Sand or gravel from above falls into the gap: that's not the server
  const back = broken.find((b) => knownBlock(b.at)?.stateId === b.stateId && !FALLING.has(b.name) && !b.name.endsWith("_concrete_powder"));
  if (back) await noteUndone(back.at);
  return back ?? null;
}

// This near its own passages the server lets it build: it dug them
const BY_PASSAGES = 8;

// How long the server's clock is watched, and the ticks it must move on in that time (60 when it keeps up)
const LAG_LOOK_MS = 3_000;
const LAG_TICKS = 45;

/** True while the server is well behind: what it hasn't got to yet looks like something it undid. */
async function serverLagging(): Promise<boolean> {
  const before = Number(bot.time.age);
  await sleep(LAG_LOOK_MS);
  return Number(bot.time.age) - before < LAG_TICKS;
}

/** The server undid something at `at`: several close together are a protected area, but never by its own passages, nor while it lags. */
async function noteUndone(at: Vec3): Promise<void> {
  if (byOwnPassage(at, BY_PASSAGES)) return;
  // (a server 10 seconds behind had it keeping out of half its own building site)
  if (await serverLagging()) return console.log(`The server is behind: not taking what didn't stay at ${at} for a protected area.`);
  await noteRevert(at);
}

// --- Placing blocks -------------------------------------------------------------

const FACES = [new Vec3(0, -1, 0), new Vec3(0, 0, -1), new Vec3(0, 0, 1), new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 1, 0)];

const TORCH = /torch$/;

// Clicked on, these open or turn and nothing is placed
// The server knows it sneaks a tick after it starts to
const SNEAK_SETTLE_MS = 100;
const CLICKED = /_door$|_trapdoor$|_fence_gate$|chest$|barrel$|shulker_box$|furnace$|smoker$|_table$|_bed$|anvil$|grindstone$|stonecutter$|loom$|brewing_stand$|hopper$|dispenser$|dropper$|lectern$|note_block$|jukebox$/;

/**
 * A solid block next to `at` to place against: the side asked for, else the
 * bottom first. What does something when it's clicked (a door under a cell
 * opens, and the block isn't placed) only where there's nothing else.
 */
function supportFor(at: Vec3, prefer?: Vec3, itemName = ""): { reference: Block; face: Vec3 } | null {
  const sides = prefer ? [prefer, ...FACES.filter((f) => !f.equals(prefer))] : FACES;
  // A torch never hangs, and leaves don't hold one: the server refuses it
  // there every time
  const torch = TORCH.test(itemName);
  const order = torch ? sides.filter((f) => f.y <= 0) : sides;
  let last: { reference: Block; face: Vec3 } | null = null;
  for (const d of order) {
    const reference = knownBlock(at.plus(d));
    if (!reference || reference.boundingBox !== "block" || (torch && reference.name.endsWith("_leaves"))) continue;
    const support = { reference, face: d.scaled(-1) };
    if (d === prefer || !CLICKED.test(reference.name)) return support;
    last ??= support;
  }
  return last;
}

/**
 * True when a body at `pos` (0.6 wide, 1.8 tall) reaches into any of these
 * cells. Pure. Game test: standing at the edge of its shelter's doorway, its
 * feet cell beside it, the server refused the door again and again ("still air"),
 * most likely because its own body was in the door's space.
 */
export function bodyReaches(pos: Pos, cells: Pos[], halfWidth = 0.3, height = 1.8): boolean {
  return cells.some(
    (c) =>
      pos.x + halfWidth > c.x && pos.x - halfWidth < c.x + 1 &&
      pos.z + halfWidth > c.z && pos.z - halfWidth < c.z + 1 &&
      pos.y + height > c.y && pos.y < c.y + 1
  );
}

/**
 * Who (a player or a mob, never itself, an item or an orb) has a body in
 * any of `cells`: its name, or null when they're all free.
 */
export function someoneIn(cells: Pos[]): string | null {
  const e = Object.values(bot.entities).find(
    (e) => e !== bot.entity && e.name !== "item" && e.name !== "experience_orb" && e.name !== "arrow" && bodyReaches(e.position, cells, (e.width ?? 0.6) / 2, e.height ?? 1.8)
  );
  return e ? (e.username ?? `a ${(e.name ?? "mob").replace(/_/g, " ")}`) : null;
}

/** The cells a placed block takes up: a door is two tall. */
const cellsTaken = (itemName: string, at: Vec3): Vec3[] => (itemName.endsWith("_door") ? [at, at.offset(0, 1, 0)] : [at]);

/** True when the bot's own body is in the space the block would take (a full block or a door can't go there). */
function standingIn(at: Vec3, itemName = ""): boolean {
  return bodyReaches(bot.entity.position, cellsTaken(itemName, at));
}

export type PlaceOptions = {
  /** Place against the block on this side of the spot (e.g. (0,-1,0): on the floor). */
  against?: Vec3;
  /** Against that block or not at all (what it faces, or hangs on, depends on it), whatever shape it has. */
  exactly?: boolean;
  /** Where on that block's side it clicks: stairs, slabs and trapdoors go in the same half of their cell. */
  half?: "top" | "bottom";
  /** Looks along this (level) while it places: stairs, doors, beds, chests... turn by it. */
  look?: Vec3;
  /** A door put round itself for air under water: into the cell it stands in (the panel keeps to the edge), in a way through its mine too (it comes out again). */
  around?: boolean;
};

/** Looks level along `way`, and waits until the server knows (it's told on the next ticks; what's placed faces by it). */
async function lookAlong(way: Vec3): Promise<void> {
  await bot.look(Math.atan2(-way.x, -way.z), 0, true);
  await bot.waitForTicks(2);
}

/**
 * Places the exact item `itemName` at `pos` and checks the block is there.
 * The spot must be free, the bot within reach, and something solid next to
 * it. A server that refuses (a protected area) gives "refused".
 */
async function placeBlockAtNow(itemName: string, pos: Pos, options: PlaceOptions = {}): Promise<ActionResult<{ name: string }>> {
  const first = await placeOnce(itemName, pos, options);
  if (first.ok || first.reason !== "reverted") return first;
  // What it takes itself to hold may not be what the server says it does:
  // asked, then once more (nothing else says why the server refused)
  await syncInventory();
  const at = floor(pos);
  const there = knownBlock(at);
  if (there && !isReplaceable(there)) return ok({ name: there.name }); // it went in after all
  const again = await placeOnce(itemName, pos, options);
  // (a refused torch says nothing about the place: most shapes don't hold one,
  // and taken for protected, where it stands could leave it no way out)
  if (!again.ok && again.reason === "reverted" && !TORCH.test(itemName)) await noteUndone(at);
  return again;
}

/** One go at placing it. "reverted": nothing in the way, and the server still didn't keep it. */
async function placeOnce(itemName: string, pos: Pos, options: PlaceOptions): Promise<ActionResult<{ name: string }>> {
  const at = floor(pos);
  const item = bot.inventory.items().find((i) => i.name === itemName);
  if (!item) return fail("missing_items", `no ${itemName} to place`);
  const target = knownBlock(at);
  if (!target) return fail("unknown_block", `${at} isn't loaded`);
  const keepOut = forbiddenAt(at);
  if (keepOut) return fail("forbidden", keepOut.reason);
  // Never a full block in a way through its own mine
  const inMine = !options.around && bot.registry?.blocksByName?.[itemName]?.boundingBox === "block" ? blocksMyMine(at, (p) => knownBlock(p)?.name) : null;
  if (inMine) return fail("refused", inMine);
  if (!isReplaceable(target)) return fail("occupied", `${target.name} at ${at}`);
  const exact = options.exactly && options.against ? knownBlock(at.plus(options.against)) : undefined;
  const support = exact === undefined ? supportFor(at, options.against, itemName) : exact && !isReplaceable(exact) ? { reference: exact, face: options.against!.scaled(-1) } : null;
  if (!support) return fail("no_support", `nothing solid next to ${at}`);
  if (!withinReach(support.reference.position)) return fail("out_of_reach", `${at}`);
  // A solid block can't go where the bot stands; torches, rails, seeds and the
  // like can (an item that isn't a block by the same name is never solid here)
  if (!options.around && standingIn(at, itemName) && bot.registry.blocksByName[itemName]?.boundingBox === "block") return fail("occupied", "I'm standing there");
  const equipped = await equipItem(itemName, "hand");
  if (!equipped.ok) return equipped;
  await guarded("looking", () => (options.look ? lookAlong(options.look) : bot.lookAt(middle(support.reference.position), true)), { timeoutMs: 2_000 });
  const before = target.stateId;
  markSelfAction(at);
  const place = (): Promise<void> => {
    if (!options.look && !options.half) return bot.placeBlock(support.reference, support.face);
    const precise = bot as unknown as { _placeBlockWithOptions: (ref: Block, face: Vec3, o: object) => Promise<void> };
    return precise._placeBlockWithOptions(support.reference, support.face, { swingArm: "right", half: options.half, forceLook: options.look ? "ignore" : true });
  };
  // Against a door, a chest, a table...: sneaking, or the click opens it and
  // nothing is placed (over its base's doorways the server refused each block,
  // and four refusals made it take its own base for a protected area)
  const sneak = CLICKED.test(support.reference.name) && !bot.getControlState("sneak");
  if (sneak) {
    bot.setControlState("sneak", true);
    await sleep(SNEAK_SETTLE_MS);
  }
  const placed = await guarded(`placing ${itemName}`, () => placingOnPurpose(place), {
    timeoutMs: PLACE_TIMEOUT_MS,
  }).finally(() => {
    if (sneak) bot.setControlState("sneak", false);
  });
  // mineflayer throws when the server's answer doesn't show the block; check the world either way
  // Torches, rails and flowers have no collision box, so "a different block,
  // not air" is the test (water rising or falling there doesn't count)
  const changed = (): boolean => {
    const b = knownBlock(at);
    return b !== null && b.stateId !== before && b.name !== target.name && b.name !== "air" && b.name !== "cave_air";
  };
  await until(changed, placed.ok ? CONFIRM_MS : 300);
  if (changed()) await sleep(settleMs()); // the server may still take it back
  const now = changed();
  if (now) return ok({ name: knownBlock(at)!.name });
  if (!placed.ok && placed.reason !== "error" && placed.reason !== "refused") return placed;
  // (a mob standing in the spot isn't the server undoing it)
  // A living thing in the spot (a dropped item or an orb never blocks a
  // block: counting them hid why a bed didn't go down, fresh-world test)
  const blocker = someoneIn(cellsTaken(itemName, at));
  const why = placed.ok ? "" : ` (${describeFailure(placed)})`;
  return fail(blocker ? "occupied" : "reverted", blocker ? `${blocker} is standing at ${at}` : `${itemName} at ${at} didn't stay${why}`);
}

// --- Paintings and armor stands ----------------------------------------------------

/** True when a painting or an armor stand is at `at`, where it was put up (entities, not blocks). */
export function putUpAt(name: string, at: Pos): boolean {
  const cell = floor(at);
  return Object.values(bot.entities).some((e) => e.name === name && (e.position.floored().equals(cell) || e.position.distanceTo(middle(cell)) < 0.75));
}

/**
 * Puts up a painting or an armor stand on the `side` of the block `on` and
 * checks it's there (the game picks the biggest painting that fits).
 */
async function putUpNow(name: string, on: Block, side: Vec3): Promise<ActionResult> {
  const at = on.position.plus(side);
  const keepOut = forbiddenAt(at);
  if (keepOut) return fail("forbidden", keepOut.reason);
  if (putUpAt(name, at)) return ok();
  if (!withinReach(on.position)) return fail("out_of_reach", `${on.position}`);
  const equipped = await equipItem(name, "hand");
  if (!equipped.ok) return equipped;
  const precise = bot as unknown as { _genericPlace: (ref: Block, face: Vec3, o: object) => Promise<void> };
  const hung = await guarded(`putting up the ${name}`, () => precise._genericPlace(on, side, { swingArm: "right", forceLook: true }), { timeoutMs: PLACE_TIMEOUT_MS });
  if (!hung.ok) return hung;
  if (await until(() => putUpAt(name, at), CONFIRM_MS)) return ok();
  return fail("refused", `the ${name} didn't stay at ${at}`);
}

// --- Hands and inventory ---------------------------------------------------------

export type EquipSlot = "hand" | "off-hand" | "head" | "torso" | "legs" | "feet";

/** The item in an equipment slot right now. */
function equippedIn(slot: EquipSlot): Item | null {
  if (slot === "hand") return bot.heldItem ?? null;
  return bot.inventory.slots[bot.getEquipmentDestSlot(slot)] ?? null;
}

/** Puts the exact item `itemName` in a hand or armor slot and checks it's there. */
async function equipItemNow(itemName: string, slot: EquipSlot = "hand", leastWorn = false): Promise<ActionResult> {
  const held = equippedIn(slot);
  const preferFresh = leastWorn || (slot === "hand" && itemName.endsWith("_sword"));
  const inEnd = slot === "hand" && !leastWorn && /the_end$/.test(String(bot.game?.dimension));
  const endBow = inEnd && itemName === "bow";
  if (held?.name === itemName && !preferFresh && !endBow) return ok();
  const matches = bot.inventory.items().filter((i) => i.name === itemName);
  // A plain spare can be fresher than the weapon or helmet prepared for the End.
  const kit = STOP_COLLECTING.dragon;
  const armour = slot !== "hand" && slot !== "off-hand" && !leastWorn;
  const minimum = endBow ? kit.bowUses : inEnd && preferFresh ? kit.swordUses : armour ? kit.armourUses : 0;
  const preferred = (i: Item) => minimum > 0 && (i.maxDurability ?? 0) - (i.durabilityUsed ?? 0) >= minimum && !!i.enchants?.length;
  const compare = (a: Item, b: Item): number => {
    if (preferred(a) !== preferred(b)) return preferred(a) ? -1 : 1;
    if (endBow) return bowQuality(b) - bowQuality(a);
    return preferFresh ? (a.durabilityUsed ?? 0) - (b.durabilityUsed ?? 0) : 0;
  };
  const item = matches.sort(compare)[0];
  if (held?.name === itemName && (!item || compare(held, item) <= 0)) return ok();
  if (!item) return fail("missing_items", `no ${itemName}`);
  const done = await guarded(`equipping ${itemName}`, () => bot.equip(item, slot), { timeoutMs: EQUIP_TIMEOUT_MS });
  if (!done.ok) return done;
  // Armour: by the server's word (with chests opened in between, its own view of what it wears went wrong)
  if (slot !== "hand" && slot !== "off-hand") await syncInventory().catch(() => {});
  if (!(await until(() => equippedIn(slot)?.name === itemName, CONFIRM_MS))) return fail("refused", `${itemName} isn't in my ${slot}`);
  return ok();
}

/** Takes off what's in an equipment slot. */
async function unequipSlotNow(slot: EquipSlot): Promise<ActionResult> {
  if (!equippedIn(slot)) return ok();
  if (bot.inventory.emptySlotCount() === 0) return fail("full", "no room to take it off");
  const done = await guarded(`taking off ${slot}`, () => bot.unequip(slot), { timeoutMs: EQUIP_TIMEOUT_MS });
  if (!done.ok) return done;
  if (slot !== "hand" && slot !== "off-hand") await syncInventory().catch(() => {});
  if (!(await until(() => !equippedIn(slot), CONFIRM_MS))) return fail("refused", `${slot} is still on`);
  return ok();
}

/** How many of an exact item the bot carries. */
export function carried(itemName: string): number {
  return bot.inventory.items().filter((i) => i.name === itemName).reduce((n, i) => n + i.count, 0);
}

/** Eats or drinks the exact item `itemName` and checks one is gone. */
async function consumeItemNow(itemName: string, stopped: () => boolean): Promise<ActionResult> {
  const connection = bot;
  const interrupted = () => fail("aborted", "meal interrupted");
  if (stopped()) return interrupted();
  const before = carried(itemName);
  if (before === 0) return fail("missing_items", `no ${itemName}`);
  if (bot.food >= 20 && bot.game.gameMode !== "creative" && !EATEN_WHEN_FULL.has(itemName)) return fail("refused", "I'm not hungry");
  // Not bot.consume(): it takes any update of the held slot (the server
  // confirms it right after the food is taken in hand) for the end of the
  // meal. A meal is over once the food is gone
  const eaten = (): boolean => carried(itemName) < before;
  for (let bite = 1; bite <= BITES; bite++) {
    // A reflex can take the hands between bites. Check again when it lets go.
    const equipped = await using(["hands"], async () => stopped() ? interrupted() : equipItemNow(itemName, "hand"));
    if (stopped()) return interrupted();
    if (!equipped.ok) return equipped;
    const started = Date.now();
    // A shield still up from a fight: nothing else can be used until it's down
    if (shieldInHand()) bot.deactivateItem();
    setMeal(true);
    const done = await guarded(
      `eating ${itemName}`,
      async signal => {
        if (stopped()) return;
        connection.activateItem();
        await until(() => signal.aborted || stopped() || eaten() || connection.heldItem?.name !== itemName, EAT_MS);
      },
      { timeoutMs: CONSUME_TIMEOUT_MS, onStop: () => connection.deactivateItem() }
    ).finally(() => setMeal(false));
    if (!done.ok) return done;
    if (stopped()) return interrupted();
    if (connection.heldItem?.name !== itemName) await until(() => stopped() || eaten(), CONFIRM_MS);
    if (stopped()) return interrupted();
    if (eaten()) return ok();
    console.log(`Eating ${itemName}: not eaten after ${((Date.now() - started) / 1000).toFixed(1)} s (try ${bite} of ${BITES}), ${bot.heldItem?.name ?? "nothing"} in hand, food ${bot.food}.`);
    bot.deactivateItem();
    // The server may have something else in its hand: what it really has, and
    // the slot it holds, again
    await syncInventory();
    if (stopped()) return interrupted();
    if (eaten()) return ok();
    bot.setQuickBarSlot((bot.quickBarSlot + 1) % 9);
    bot.setQuickBarSlot((bot.quickBarSlot + 8) % 9);
  }
  return fail("refused", `still have the ${itemName}`);
}

/** Throws `count` of the exact item stack `item` on the ground in front, and checks they left. */
async function tossStackNow(item: Item, count: number, wholeSlot: boolean): Promise<ActionResult<number>> {
  const before = carried(item.name);
  const n = Math.min(count, item.count);
  // (mineflayer's toss takes any item of that kind: a tool is thrown from its
  // own slot, as another one of them may be enchanted)
  if (wholeSlot && (bot.currentWindow || bot.inventory.slots[item.slot] !== item || count !== item.count)) {
    return fail("refused", "the stack changed before I could throw it");
  }
  const fromItsSlot = wholeSlot || (item.stackSize === 1 && !bot.currentWindow);
  if (fromItsSlot && bot.inventory.slots[item.slot]?.type !== item.type) return fail("not_found", `the ${item.name} isn't where it was`);
  const done = await guarded(`throwing ${item.name}`, () => (fromItsSlot ? bot.tossStack(item) : bot.toss(item.type, null, n)), { timeoutMs: TOSS_TIMEOUT_MS });
  if (!done.ok) return done;
  // A toss is window clicks mineflayer applies to its own copy right away;
  // ask the server for the real inventory before counting
  await syncInventory();
  if (!(await until(() => carried(item.name) <= before - n, CONFIRM_MS))) return fail("refused", `the ${item.name} came back`);
  return ok(n);
}

/**
 * Asks the server for the true contents of a window (the inventory by
 * default). On 1.17.1+ mineflayer applies clicks to its own copy and the
 * server stays silent about clicks it ignored; this makes it answer.
 */
export async function syncInventory(window: unknown = bot.inventory): Promise<void> {
  const sync = (bot as unknown as { _syncWindow?: (w: unknown) => Promise<void> })._syncWindow;
  if (!sync) return;
  await guarded("checking the inventory", () => sync(window), { timeoutMs: 2_000 });
}

/** Lets go of the item being used (lowers a shield, stops eating, after placing a boat). */
export function stopUsingItem(): void {
  bot.deactivateItem();
}

// Releasing a bow shoots. Switching slots cancels the draw instead.
export function cancelBowDraw(): void {
  // Mineflayer clears usingHeldItem on unrelated entity status packets.
  if (bot.heldItem?.name !== "bow") return;
  const slot = bot.quickBarSlot;
  bot.setQuickBarSlot((slot + 1) % 9);
  bot.setQuickBarSlot(slot);
}

/** Creative mode only: puts an item straight into a hotbar slot. */
export async function giveCreativeItem(slot: number, item: Item): Promise<ActionResult> {
  return guarded("taking it from the creative menu", () => bot.creative.setInventorySlot(slot, item), { timeoutMs: USE_TIMEOUT_MS });
}

// --- Using blocks and looking -------------------------------------------------------

/** Looks at a point (turns the head). */
export async function lookAt(point: Pos): Promise<ActionResult> {
  return guarded("looking", () => bot.lookAt(new Vec3(point.x, point.y, point.z), true), { timeoutMs: 2_000 });
}

/**
 * Looks at a point and waits until the server knows: it's told on the next
 * ticks, and what's thrown before that goes the way it looked until then.
 */
export async function turnTo(point: Pos): Promise<void> {
  await lookAt(point);
  await bot.waitForTicks(2);
}

/** Right-clicks a block within reach (a lever, a door, a bed, a farmland with seeds in hand). */
async function useBlockNow(block: Block): Promise<ActionResult> {
  if (!withinReach(block.position)) return fail("out_of_reach", `${block.name} at ${block.position}`);
  return guarded(`using ${block.name}`, () => bot.activateBlock(block), { timeoutMs: USE_TIMEOUT_MS });
}

// --- Crafting --------------------------------------------------------------------

/**
 * Runs `recipe` `times` times (at `table`, or in the inventory grid) and
 * checks the result appeared. mineflayer waits for the crafting window with
 * no time limit; this gives up and closes the window instead.
 */
async function craftWithNow(recipe: Recipe, times: number, table: Block | null): Promise<ActionResult<number>> {
  const resultId = recipe.result.id;
  const resultName = bot.registry.items[resultId]?.name ?? String(resultId);
  if (table && !withinReach(table.position)) return fail("out_of_reach", `crafting table at ${table.position}`);
  // Leftovers in the inventory's own grid or on the cursor make the recipe
  // come out as something else (or nothing): put back first, every time. The
  // client can think the grid is empty while the server still has the last
  // craft's leftovers in it: the grid crafts that failed ("no stick
  // appeared") were exactly the ones not resynced first (game test)
  if (!table) await settleInventory(inventoryGridBusy() ? "leftovers in my crafting grid" : null);
  const before = carried(resultName);
  // In batches: each recipe run is several window clicks, and servers kick
  // players who click too fast
  for (let left = times; left > 0; left -= CRAFT_BATCH) {
    const batch = Math.min(CRAFT_BATCH, left);
    await paceClicks();
    const done = await guarded(`crafting ${resultName}`, () => bot.craft(recipe, batch, table ?? undefined), {
      timeoutMs: CRAFT_TIMEOUT_MS,
      onStop: () => {
        if (bot.currentWindow) bot.closeWindow(bot.currentWindow);
      },
    });
    if (!done.ok) {
      // A craft that broke off leaves its ingredients in the grid or on the
      // cursor, where they don't count as carried: back into the inventory
      if (done.reason !== "disconnected") await settleInventory(`crafting ${resultName} broke off`);
      const made = carried(resultName) - before;
      return made > 0 && !(done.reason === "aborted" || done.reason === "disconnected") ? ok(made) : done;
    }
  }
  // mineflayer resyncs the window after crafting, so the inventory is the server's
  const expected = (recipe.result.count ?? 1) * times;
  if (!(await until(() => carried(resultName) >= before + expected, CONFIRM_MS))) {
    const made = carried(resultName) - before;
    if (made <= 0) return fail("refused", `no ${resultName} appeared`);
    return ok(made); // made fewer than asked (e.g. a stack was full): say how many
  }
  return ok(carried(resultName) - before);
}

/** True when the inventory's own 2x2 grid (slots 1-4) or the cursor holds something. */
function inventoryGridBusy(): boolean {
  const slots = bot.inventory?.slots ?? [];
  return [1, 2, 3, 4].some((i) => slots[i]) || Boolean(bot.inventory?.selectedItem);
}

/**
 * Puts what a broken-off craft left in the inventory's grid or on the cursor
 * back into the inventory, and takes the server's view of it. Closing the
 * inventory makes the server return those items; then the whole window is
 * asked for again. Game test: a plank craft timed out in the grid, the next
 * crafts said "missing ingredient" and 4 sticks it had just made were gone
 * from what it counted, three times in one session.
 */
async function settleInventory(why: string | null): Promise<void> {
  // A chest or furnace open: closing "the inventory" would close that on
  // the server only, and the bot's view would go stale (review)
  if (bot.currentWindow) return;
  if (why) console.log(`Inventory: ${why}; putting the grid back and resyncing.`);
  try {
    bot._client.write("close_window", { windowId: 0 });
  } catch (error) {
    console.error("Inventory: couldn't close the grid:", error);
  }
  const sync = (bot as unknown as { _syncWindow?: (w: unknown) => Promise<void> })._syncWindow;
  if (sync) await guarded("resyncing my inventory", () => sync(bot.inventory), { timeoutMs: 3_000 });
}

// --- Beds ------------------------------------------------------------------------

/**
 * Lies down in a bed within reach and checks it's really asleep. The server's
 * reason when it can't (not night, monsters nearby, occupied) is the detail.
 */
export async function sleepIn(bed: Block): Promise<ActionResult> {
  if (!withinReach(bed.position)) return fail("out_of_reach", `bed at ${bed.position}`);
  const done = await guarded("going to bed", () => bot.sleep(bed), { timeoutMs: USE_TIMEOUT_MS });
  // "it's not night", "monsters nearby", "occupied": the server's answer is the detail
  if (!done.ok) return done.reason === "error" ? fail("refused", done.detail) : done;
  if (!(await until(() => bot.isSleeping, CONFIRM_MS))) return fail("refused", "not asleep");
  return ok();
}

/** Gets out of bed and checks it's up. */
export async function wakeUp(): Promise<ActionResult> {
  if (!bot.isSleeping) return ok();
  const done = await guarded("getting out of bed", async () => bot.wake(), { timeoutMs: USE_TIMEOUT_MS });
  if (!done.ok) return done;
  if (!(await until(() => !bot.isSleeping, CONFIRM_MS))) return fail("refused", "still in bed");
  return ok();
}

// --- Riding and using things ---------------------------------------------------------

/** Gets on a boat, minecart or animal and checks it's riding. */
export async function mountEntity(entity: Entity): Promise<ActionResult> {
  if (bot.vehicle === entity) return ok();
  if (entity.position.distanceTo(bot.entity.position) > REACH + 1) return fail("out_of_reach", `${entity.name ?? "vehicle"} is too far`);
  const done = await guarded(`getting on the ${entity.name ?? "vehicle"}`, async () => bot.mount(entity), { timeoutMs: USE_TIMEOUT_MS });
  if (!done.ok) return done;
  if (!(await until(() => Boolean(bot.vehicle), 2_000))) return fail("refused", `couldn't get on the ${entity.name ?? "vehicle"}`);
  return ok();
}

/** Gets off whatever it rides and checks it's off. */
export async function dismountVehicle(): Promise<ActionResult> {
  if (!bot.vehicle) return ok();
  const done = await guarded("getting off", async () => bot.dismount(), { timeoutMs: USE_TIMEOUT_MS });
  if (!done.ok) return done;
  if (!(await until(() => !bot.vehicle, 3_000))) return fail("refused", "still riding");
  return ok();
}

/** Right-clicks with the held item (place a boat, a minecart; raise a shield with `offHand`). */
/**
 * Uses the held item (a bucket, an eye of ender) toward a point, once the
 * server knows of the turn: it goes out on the next physics tick, and until
 * then the server aims the bucket with the old look.
 */
export async function useHeldItemToward(point: Pos, stillReady?: () => boolean): Promise<ActionResult> {
  // (turned all at once: a turn in steps counts as done as soon as it faces the
  // right way, still tipping down, and its water landed on its crops)
  const looked = await guarded("looking", () => bot.lookAt(new Vec3(point.x, point.y, point.z), true), { timeoutMs: 2_000 });
  if (!looked.ok) return looked;
  await bot.waitForTicks(2); // the turn is on its way to the server
  if (stillReady && !stillReady()) return fail("aborted", "no longer ready to use the item");
  bot.activateItem();
  return ok();
}

export function useHeldItem(offHand = false): void {
  bot.activateItem(offHand);
}

/** Right-clicks an entity (saddle a horse, push a boat). */
export async function useEntity(entity: Entity): Promise<ActionResult> {
  if (entity.position.distanceTo(bot.entity.position) > REACH + 1) return fail("out_of_reach", `${entity.name ?? "entity"} is too far`);
  return guarded(`using the ${entity.name ?? "entity"}`, () => bot.activateEntity(entity), { timeoutMs: USE_TIMEOUT_MS });
}

/** Hits an entity once (breaking a boat to pick it up). */
export function hitEntity(entity: Entity): void {
  bot.attack(entity);
}

/**
 * Hits an entity by its id, for the parts of a many-part mob mineflayer
 * doesn't know as entities: the ender dragon is hit through its parts (its
 * head is the dragon's id + 1), never its own id (Phase 9).
 */
export function hitEntityId(id: number): void {
  // mineflayer's attack only reads the target's id, and picks the packet for
  // the server's version (use_entity on 1.20, its own attack packet on 26.x)
  bot.attack({ id } as Entity);
}

/**
 * Skips the credits after the End's exit portal: the server waits for the
 * client to say it's done before sending it home. mineflayer's own answer
 * names the field "action", which 1.20.3+ calls "actionId", so it hangs on
 * the credits; this answers with both.
 */
export function registerCreditsSkip(): void {
  const client = (bot as unknown as { _client: { on: (e: string, f: (p: { reason?: number; gameMode?: number }) => void) => void; write: (n: string, d: unknown) => void } })._client;
  client.on("game_state_change", (packet) => {
    if (packet.reason !== 4) return; // 4: "win game" (the credits)
    console.log("Skipping the credits.");
    client.write("client_command", { action: 0, actionId: 0 });
  });
}

/** Holds or lets go of a movement key (sneak, jump, forward...). */
export function setControl(control: "forward" | "back" | "left" | "right" | "jump" | "sprint" | "sneak", on: boolean): void {
  bot.setControlState(control, on);
}

/** Set the look during this physics tick, before the movement packet goes out. */
export function faceNow(point: Vec3): void {
  void bot.lookAt(point, true).catch((error) => console.error("Turning failed:", error));
}

/** Turns to a direction (yaw, pitch in radians). */
export async function lookToward(yaw: number, pitch: number): Promise<ActionResult> {
  return guarded("turning", () => bot.look(yaw, pitch, true), { timeoutMs: 2_000 });
}

// --- Taking turns with reflexes (core/leases) --------------------------------------

/**
 * Runs a hands/window action when it's this code's turn: waits while a reflex
 * (or a borrower, eating) has the resource, marks it in use so borrowers wait
 * for it to finish, and if a reflex cut in mid-way (a creeper: the dig was
 * stopped), waits for it to let go and tries again (up to 3 times).
 */
async function using<T>(resources: Resource[], act: () => Promise<ActionResult<T>>): Promise<ActionResult<T>> {
  const signal = currentSignal();
  let result: ActionResult<T> = fail("interrupted", "never ran");
  for (let attempt = 0; attempt < 3; attempt++) {
    for (const r of resources) {
      if (!(await waitTurn(r, () => Boolean(signal?.aborted), undefined, signal))) return fail("aborted", "stopped while waiting for my turn");
    }
    const before = resources.map((r) => takeoverCount(r));
    const ends = resources.map((r) => beginUse(r));
    try {
      result = await act();
    } finally {
      for (const end of ends) end();
    }
    const cutIn = resources.some((r, i) => takeoverCount(r) !== before[i]);
    if (result.ok || !cutIn || signal?.aborted) return result;
    console.log(`A reflex cut in (${result.reason}); trying again once it's done.`);
  }
  return result;
}

/** breakBlock, waiting its turn while a reflex or a borrower has the body (core/leases). */
export function breakBlock(pos: Pos, options: BreakOptions = {}): Promise<ActionResult<{ name: string; alreadyGone: boolean }>> {
  return using(["hands"], () => breakBlockNow(pos, options));
}

/** placeBlockAt, waiting its turn while a reflex or a borrower has the body (core/leases). */
export function placeBlockAt(itemName: string, pos: Pos, options: PlaceOptions = {}): Promise<ActionResult<{ name: string }>> {
  return using(["hands"], () => placeBlockAtNow(itemName, pos, options));
}

/** Puts up a painting or an armor stand, with its hands free. */
export function putUp(name: string, on: Block, side: Vec3): Promise<ActionResult> {
  return using(["hands"], () => putUpNow(name, on, side));
}

/** equipItem, waiting its turn while a reflex or a borrower has the body (core/leases). */
export function equipItem(itemName: string, slot: EquipSlot = "hand", leastWorn = false): Promise<ActionResult> {
  return using(["hands"], () => equipItemNow(itemName, slot, leastWorn));
}

/** unequipSlot, waiting its turn while a reflex or a borrower has the body (core/leases). */
export function unequipSlot(slot: EquipSlot): Promise<ActionResult> {
  return using(["hands"], () => unequipSlotNow(slot));
}

/** consumeItem, waiting its turn while a reflex or a borrower has the body (core/leases). */
export async function consumeItem(itemName: string): Promise<ActionResult> {
  // A new connection starts with an empty bag. Losing the stack there
  // or on death cannot confirm a bite from the previous life.
  const connection = bot;
  let died = false;
  const off = on("bot:died", () => { died = true; });
  const stopped = () => died || connection !== bot || !isOnline();
  try {
    const result = await using(["hands"], () => consumeItemNow(itemName, stopped));
    if (died) return fail("aborted", "died while eating");
    return stopped() ? fail("disconnected", "lost connection while eating") : result;
  } finally {
    off();
  }
}

/**
 * Puts part-filled stacks of the same item together (the bag keeps what it
 * took from chests in slots of their own), so they take as few slots as they
 * can. Items with a name or enchantments are left as they are. Ok with how
 * many slots it freed.
 */
async function mergeStacksNow(): Promise<ActionResult<number>> {
  if (bot.currentWindow) return fail("occupied", "a window is open");
  const before = bot.inventory.emptySlotCount();
  for (let move = 0; move < MOST_MERGES; move++) {
    const part = bot.inventory.items().filter((i) => i.stackSize > 1 && i.count < i.stackSize && !i.nbt && i.slot < 45);
    let pair: [Item, Item] | null = null;
    for (const a of part) {
      const b = part.find((o) => o !== a && o.type === a.type && o.metadata === a.metadata && o.count >= a.count);
      if (b) {
        pair = [a, b];
        break;
      }
    }
    if (!pair) break;
    const [from, to] = pair;
    const moved = await guarded(`putting my ${from.name} together`, () => bot.moveSlotItem(from.slot, to.slot), { timeoutMs: CONFIRM_MS });
    if (!moved.ok) return moved;
  }
  await syncInventory();
  return ok(bot.inventory.emptySlotCount() - before);
}
const MOST_MERGES = 36;

/**
 * Puts two worn tools of the same kind together in its inventory's crafting
 * grid: the game makes one of them, with what's left of both and 5% more.
 * Enchantments go with it, so give only plain ones. Ok with the uses the
 * mended one has left.
 */
async function combineToolsNow(a: Item, b: Item): Promise<ActionResult<number>> {
  if (bot.currentWindow) return fail("occupied", "a window is open");
  if (a.name !== b.name || a.slot === b.slot) return fail("refused", "not two of the same tool");
  if ([0, 1, 2, 3, 4].some((s) => bot.inventory.slots[s])) return fail("occupied", "my crafting grid isn't empty");
  const before = carried(a.name);
  // What's left in the grid goes back into the bag
  const clearGrid = async (): Promise<void> => {
    for (const s of [0, 1, 2, 3, 4]) {
      if (!bot.inventory.slots[s]) continue;
      const free = bot.inventory.firstEmptyInventorySlot();
      if (free !== null) await guarded("emptying my crafting grid", () => bot.moveSlotItem(s, free), { timeoutMs: CONFIRM_MS });
    }
    await syncInventory();
  };
  const put = await guarded(`putting my two ${a.name} in my crafting grid`, async () => {
    await bot.moveSlotItem(a.slot, 1);
    await bot.moveSlotItem(b.slot, 2);
  }, { timeoutMs: CONFIRM_MS * 2 });
  if (!put.ok) {
    await clearGrid();
    return put;
  }
  if (!(await until(() => bot.inventory.slots[0]?.name === a.name, CONFIRM_MS))) {
    await clearGrid();
    return fail("refused", `the game made nothing of my two ${a.name}`);
  }
  // Shift-click: the mended one into the bag, the two worn ones used up
  const took = await guarded(`taking my mended ${a.name}`, () => bot.clickWindow(0, 0, 1), { timeoutMs: CONFIRM_MS });
  await syncInventory();
  if (!took.ok || carried(a.name) !== before - 1) {
    await clearGrid();
    return fail("refused", `my two ${a.name} weren't put together`);
  }
  const mended = bot.inventory.items().filter((i) => i.name === a.name).sort((x, y) => (x.durabilityUsed ?? 0) - (y.durabilityUsed ?? 0))[0];
  return ok(mended?.maxDurability !== undefined ? mended.maxDurability - (mended.durabilityUsed ?? 0) : 0);
}

export type ArmourSlot = "head" | "torso" | "legs" | "feet";
// An armor stand's armour: where the game keeps each piece (its equipment
// slots), and the height on the stand a bare-handed click takes it off at
const ON_STAND: Record<ArmourSlot, { index: number; y: number }> = {
  feet: { index: 2, y: 0.3 },
  legs: { index: 3, y: 0.75 },
  torso: { index: 4, y: 1.3 },
  head: { index: 5, y: 1.8 },
};
// A stand is worked from this near
const STAND_REACH = 3.5;

/** What an armor stand wears in a slot (as the server last sent it), or null. */
export function onStand(stand: Entity, slot: ArmourSlot): string | null {
  return (stand.equipment?.[ON_STAND[slot].index] as Item | null | undefined)?.name ?? null;
}

/**
 * Puts `piece` from its bag on an armor stand (its slot must be empty), or
 * with null takes off what the stand wears in `slot`. Checked by the
 * stand's equipment and its bag.
 */
async function dressStandNow(stand: Entity, slot: ArmourSlot, piece: string | null): Promise<ActionResult> {
  if (!stand.isValid) return fail("not_found", "the armor stand is gone");
  if (stand.position.distanceTo(bot.entity.position) > STAND_REACH) return fail("unreachable", "the armor stand is out of my reach");
  const there = onStand(stand, slot);
  if (piece !== null && there !== null) return fail("occupied", `the armor stand already wears ${there.replace(/_/g, " ")}`);
  if (piece === null && there === null) return ok();
  const before = carried(piece ?? there!);
  if (piece !== null) {
    const item = bot.inventory.items().find((i) => i.name === piece);
    if (!item) return fail("missing_items", `no ${piece}`);
    const held = await guarded(`holding my ${piece}`, () => bot.equip(item, "hand"), { timeoutMs: EQUIP_TIMEOUT_MS });
    if (!held.ok) return held;
  } else if (bot.heldItem) {
    // A bare hand takes off; holding something, the stand would get it
    const empty = [36, 37, 38, 39, 40, 41, 42, 43, 44].find((s) => !bot.inventory.slots[s]);
    if (empty !== undefined) bot.setQuickBarSlot(empty - 36);
    else {
      if (bot.inventory.emptySlotCount() === 0) return fail("full", "no room in my bag");
      const bare = await guarded("emptying my hand", () => bot.unequip("hand"), { timeoutMs: EQUIP_TIMEOUT_MS });
      if (!bare.ok) return bare;
    }
    if (!(await until(() => !bot.heldItem, CONFIRM_MS))) return fail("refused", "my hand isn't empty");
  }
  const at = stand.position.offset(0, ON_STAND[slot].y, 0);
  await bot.lookAt(at, true).catch(() => {});
  const used = await guarded("using the armor stand", () => bot.activateEntityAt(stand, at), { timeoutMs: CONFIRM_MS });
  if (!used.ok) return used;
  const done = await until(() => onStand(stand, slot) === piece, CONFIRM_MS);
  await syncInventory().catch(() => {});
  if (!done) return fail("refused", piece ? `the armor stand didn't take my ${piece.replace(/_/g, " ")}` : "nothing came off the armor stand");
  if (piece === null && carried(there!) <= before) return fail("refused", `the ${there!.replace(/_/g, " ")} didn't come into my bag`);
  return ok();
}

/** dressStand, waiting its turn while a reflex or a borrower has the body (core/leases). */
export function dressStand(stand: Entity, slot: ArmourSlot, piece: string | null): Promise<ActionResult> {
  return using(["hands"], () => dressStandNow(stand, slot, piece));
}

/** combineTools, waiting its turn while a reflex or a borrower has the body (core/leases). */
export function combineTools(a: Item, b: Item): Promise<ActionResult<number>> {
  return using(["hands"], () => combineToolsNow(a, b));
}

/** mergeStacks, waiting its turn while a reflex or a borrower has the body (core/leases). */
export function mergeStacks(): Promise<ActionResult<number>> {
  return using(["hands"], () => mergeStacksNow());
}

/** tossStack, waiting its turn while a reflex or a borrower has the body (core/leases). */
export function tossStack(item: Item, count: number, wholeSlot = false): Promise<ActionResult<number>> {
  return using(["hands"], () => tossStackNow(item, count, wholeSlot));
}

/** useBlock, waiting its turn while a reflex or a borrower has the body (core/leases). */
export function useBlock(block: Block): Promise<ActionResult> {
  return using(["hands"], () => useBlockNow(block));
}

// A fish bites within 5-30 s in open water; past this, reel in and cast again
const FISH_TIMEOUT_MS = 45_000;

/** Casts the fishing rod it holds and waits for a bite (mineflayer reels in when one bites). */
async function fishOnceNow(): Promise<ActionResult> {
  if (bot.heldItem?.name !== "fishing_rod") return fail("missing_items", "no fishing rod in hand");
  // No bite in time: the float is reeled in (left in the water, the next
  // cast's use of the rod reels it in and cancels that cast, review)
  return guarded("fishing", () => bot.fish(), { timeoutMs: FISH_TIMEOUT_MS, onStop: () => bot.activateItem() });
}

/**
 * Up one block where it stands, like a player stuck at a step: looks down,
 * jumps and puts `itemName` under its feet at the top of the jump. Needs
 * solid ground under it and room over its head (owner: stuck on its stairs,
 * place a stair under you, jump and place).
 */
async function pillarUpNow(itemName: string): Promise<ActionResult> {
  if (!bot.entity) return fail("disconnected", "no body");
  const feet = bot.entity.position.floored();
  const ground = knownBlock(feet.offset(0, -1, 0));
  if (!ground || ground.boundingBox !== "block") return fail("no_support", "nothing solid under me to build up from");
  const head = knownBlock(feet.offset(0, 2, 0));
  if (head && head.boundingBox === "block") return fail("occupied", `${head.name} over my head: no room to jump`);
  if (!bot.inventory.items().some((i) => i.name === itemName)) return fail("missing_items", `no ${itemName} to put under me`);
  const keepOut = forbiddenAt(feet);
  if (keepOut) return fail("forbidden", keepOut.reason);
  const inMine = blocksMyMine(feet, (p) => knownBlock(p)?.name);
  if (inMine) return fail("refused", inMine);
  const equipped = await equipItem(itemName, "hand");
  if (!equipped.ok) return equipped;
  await guarded("looking down", () => bot.look(bot.entity.yaw, -Math.PI / 2, true), { timeoutMs: 2_000 });
  markSelfAction(feet);
  bot.setControlState("jump", true);
  try {
    // At the top of the jump the cell it stood in is free for the block
    await until(() => bot.entity.position.y >= feet.y + 1.0, 800);
    // (its look there at once: turned to at the usual speed, a bot standing off the middle of its cell was
    // back down before the block was sent, and the server refused it)
    const precise = bot as unknown as { _placeBlockWithOptions: (ref: Block, face: Vec3, o: object) => Promise<void> };
    await guarded(`putting ${itemName} under me`, () => placingOnPurpose(() => precise._placeBlockWithOptions(ground, new Vec3(0, 1, 0), { swingArm: "right", forceLook: true })), { timeoutMs: PLACE_TIMEOUT_MS });
  } finally {
    bot.setControlState("jump", false);
  }
  await until(() => knownBlock(feet)?.boundingBox === "block", CONFIRM_MS);
  return knownBlock(feet)?.boundingBox === "block" ? ok() : fail("refused", `the ${itemName} didn't go in under me`);
}

/** Writes `text` on the sign at `pos` (lines split by newlines). */
export async function writeSign(pos: Pos, text: string): Promise<ActionResult> {
  const block = knownBlock(new Vec3(pos.x, pos.y, pos.z));
  if (!block || !/_sign$/.test(block.name)) return fail("not_found", `no sign at ${floor(pos)}`);
  return guarded("writing a sign", async () => {
    bot.updateSign(block, text);
  }, { timeoutMs: 3_000 });
}

/** pillarUp, waiting its turn while a reflex or a borrower has the body (core/leases). */
export function pillarUp(itemName: string): Promise<ActionResult> {
  return using(["hands", "movement"], () => pillarUpNow(itemName));
}

/** fishOnce, waiting its turn while a reflex or a borrower has the body (core/leases). */
export function fishOnce(): Promise<ActionResult> {
  return using(["hands", "movement"], fishOnceNow);
}

/** craftWith, waiting its turn while a reflex or a borrower has the body (core/leases). */
export function craftWith(recipe: Recipe, times: number, table: Block | null): Promise<ActionResult<number>> {
  return using(["hands", "window"], () => craftWithNow(recipe, times, table));
}
