// Path: src/actions/pickup.ts
// Picking up items from the ground, like a player: walk to each one, wait
// until the game hands it over, then go to the next. Also tidies up items it
// can see while it has nothing else to do (saplings and apples from decaying
// leaves, drops it missed), and never grabs back what it threw away itself.
//
// Why the old pickup missed most drops (36 of 44 pickups in one session got
// nothing): it only looked at items lying still, but fresh drops are still
// flying; and it gave up when an item was still there after it walked over,
// but the game won't let anyone pick up a fresh drop for its first half second.

import type { Entity } from "prismarine-entity";
import type { Item } from "prismarine-item";
import type { Bot } from "mineflayer";
import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { Bucket, currentTask } from "../core/arbiter";
import { fromOre, lootWorth } from "../core/lootWorth";
import { pathing } from "../core/plugins";
import { isOwnScaffold } from "../core/scaffold";
import { goTo, tossStack } from "../core/primitives";
import { describeFailure, wasStopped, type ActionResult } from "../core/result";
import { isCommandCancelled, getCurrentCommandName, markOwnWork } from "../core/commandContext";
import { isAnyReflexActive } from "../core/reflexes";
import { areChoresMuted, inChore, isChoreRunning, runChore } from "../core/chores";
import { canSeePoint, type SightWorld } from "./sight";
import { KEEP, STOP_COLLECTING } from "../core/limits";
import { carriedSurplus, isSapling, isStone } from "../core/stockLimits";
import { storedOwnWhere } from "./storage";
import { canFillIn, goByWay, handedOver, wayFromHere } from "./dropWay";
import { ownerEntity } from "../managers/ownerDialog";
import { leaveDrop, trimBag } from "./tripInventory";
import { penned } from "../skills/penned";

const PICKUP_WAIT_MS = 1500; // after arriving: the half-second pickup delay, plus slack
const SETTLE_MS = 600; // fresh drops fly before they land
const MAX_TRIES_PER_ITEM = 2;
const MAX_ITEMS = 40;
const IDLE_RADIUS = 12;


// Items the bot threw itself (discard, give): never picked back up
const tossedByMe = new WeakSet<Entity>();
let tossCount = 0;
// Items it set down only to make room for a moment (crafting a chest): picked up again afterwards
const setDownForLater = new WeakSet<Entity>();

/** Items it set down to make room, still lying there. */
export function itemsSetDownForLater(): Entity[] {
  return Object.values(bot.entities).filter((e) => setDownForLater.has(e));
}
// Items it couldn't walk to: left alone for a while (the idle tidy runs every few seconds)
const UNREACHABLE_MS = 60_000;
const unreachableUntil = new WeakMap<Entity, number>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Says so when it picked up again what it threw away (the game hands a
 * dropped stack back to whoever stands by it once 2 seconds are up), with
 * where, so a throw spot it walks over shows in the log.
 */
export function noteCollected(e: Entity): void {
  if (!tossedByMe.has(e)) return;
  const item = (e as Entity & { getDroppedItem?: () => { name: string; count: number } | null }).getDroppedItem?.();
  console.log(`Picked up again ${item ? `${item.count} ${item.name}` : "something"} I had thrown away, at ${e.position.floored()}.`);
}

/** A dropped item entity. */
export const isDroppedItem = (e: Entity): boolean => e.name === "item";

/**
 * Runs a toss (discard, give) and marks the item entities it throws, so no
 * pickup ever grabs them back.
 */
export async function tossing(item: Item, count: number, { pickUpLater = false, wholeSlot = false } = {}): Promise<ActionResult<number>> {
  // Each toss listens for its item for a second; when two tosses overlap
  // (junk thrown away, then a stack set down for later), the newest one owns
  // what spawns, so the stack isn't taken for junk
  const mine = ++tossCount;
  const current = bot;
  let left = Math.min(count, item.count);
  const nearby = new WeakSet<Entity>();
  const onSpawn = (e: Entity): void => {
    if (mine !== tossCount) return;
    if (isDroppedItem(e) && e.position.distanceTo(current.entity.position) < 3) nearby.add(e);
  };
  // The stack comes in the metadata after spawn. Fresh crops can land beside
  // the bot in the same second it throws something away to make room.
  const onDrop = (e: Entity): void => {
    if (!nearby.delete(e)) return;
    const stack = dropped(e);
    if (stack?.name !== item.name) return;
    if (pickUpLater) setDownForLater.add(e);
    else tossedByMe.add(e);
    left -= stack.count;
    if (left <= 0) stop();
  };
  const stop = (): void => {
    current.removeListener("entitySpawn", onSpawn);
    current.removeListener("itemDrop", onDrop);
  };
  current.on("entitySpawn", onSpawn);
  current.on("itemDrop", onDrop);
  try {
    return await tossStack(item, count, wholeSlot);
  } finally {
    // The item entity arrives a tick or two after the toss
    if (left > 0) setTimeout(stop, 1000);
  }
}

/**
 * True when there's room for this item: a free slot, or a stack of the same
 * thing that isn't full yet. Unknown items count as fitting only with a free slot.
 */
function hasRoomFor(e: Entity): boolean {
  if (bot.inventory.emptySlotCount() > 0) return true;
  const dropped = (e as Entity & { getDroppedItem?: () => { name: string; count: number } | null }).getDroppedItem?.();
  if (!dropped) return false;
  return bot.inventory.items().some((i) => i.name === dropped.name && i.count < i.stackSize);
}

/** Loose stacks that fit without discarding anything, including ordinary blocks. */
export function pickupCandidates(): Entity[] {
  return Object.values(bot.entities).filter((e) =>
    isDroppedItem(e) && e.isValid && !tossedByMe.has(e) && dropped(e) && hasRoomFor(e) && !byLava(e) && !underCover(e)
  );
}

/** The open cell on solid ground at or under `p` (down at most 4), or `p` itself. */
function groundUnder(p: { x: number; y: number; z: number }): Vec3 {
  let c = new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z));
  // Farmland is a sixteenth short of a full block. A drop rests inside
  // its cell, but the pathfinder puts the walker's feet one cell higher.
  if (bot.blockAt?.(c)?.name === "farmland") return c.offset(0, 1, 0);
  for (let k = 0; k < 4; k++) {
    const below = bot.blockAt?.(c.offset(0, -1, 0));
    // (never down through water: a drop floats on it, and the walk went for the lake's bed)
    if (!below || below.boundingBox === "block" || below.name === "water") break;
    c = c.offset(0, -1, 0);
  }
  return c;
}

/** Items within `radius` it may pick up, nearest first. */
/**
 * True for a drop lying on leaves (up in a tree's canopy after its trunk is
 * felled): left until the leaves decay and it falls (game test: four walks
 * of 16 s each to saplings 4 blocks up in the leaves, none got there).
 */
function onLeaves(e: Entity): boolean {
  const under = bot.blockAt?.(e.position.offset(0, -0.3, 0).floored());
  return under?.name.endsWith("_leaves") ?? false;
}

/**
 * True for a drop lying in lava or within a block of it (beside it, over
 * it or under it): left where it lies. Going for its things beside a lava
 * stream on a slope, it stepped in after one more and burned to death.
 */
function byLava(e: Entity): boolean {
  if (typeof bot.blockAt !== "function") return false;
  const at = e.position.floored();
  for (let dx = -1; dx <= 1; dx++)
    for (let dy = -1; dy <= 1; dy++)
      for (let dz = -1; dz <= 1; dz++) if (bot.blockAt(at.offset(dx, dy, dz))?.name === "lava") return true;
  return false;
}

/**
 * True for a drop inside one of its pens (eggs, wool): its walks never go
 * in, so a walk for it searched for long and stalled, again and again.
 */
const inMyPen = (e: Entity): boolean => penned(e);

// This close it's picked up from beside it, whatever is over it
const BESIDE = 2;

/**
 * True for a drop in water with a block right over it (under ice, or under a
 * walkway across a lake), not right by it: nothing can swim in there, and each
 * walk for it stalled, laying more blocks across the water as it tried.
 */
function underCover(e: Entity): boolean {
  if (typeof bot.blockAt !== "function" || e.position.distanceTo(bot.entity.position) <= BESIDE) return false;
  const at = e.position.floored();
  return bot.blockAt(at)?.name === "water" && bot.blockAt(at.offset(0, 1, 0))?.boundingBox === "block";
}

type Cell = { x: number; y: number; z: number };
const FACES = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const;

/** Steps from `from` to `to` through open cells, or null when there's no way within `max`. Pure over `open`. */
export function walkSteps(from: Cell, to: Cell, open: (c: Cell) => boolean, max: number): number | null {
  const key = (c: Cell): string => `${c.x},${c.y},${c.z}`;
  const goal = key(to);
  if (key(from) === goal) return 0;
  const seen = new Set([key(from)]);
  let edge = [from];
  for (let steps = 1; steps <= max && edge.length > 0; steps++) {
    const next: Cell[] = [];
    for (const c of edge) {
      for (const [dx, dy, dz] of FACES) {
        const n = { x: c.x + dx, y: c.y + dy, z: c.z + dz };
        const k = key(n);
        if (seen.has(k) || !open(n)) continue;
        if (k === goal) return steps;
        seen.add(k);
        next.push(n);
      }
    }
    edge = next;
  }
  return null;
}

// How much longer than the straight line the way to a drop may be, in a tunnel
const DETOUR = 4;

/** The most steps worth walking to a drop `distance` blocks off in a straight line. Pure. */
export const directSteps = (distance: number): number => Math.ceil(distance) + DETOUR;

/**
 * True for a drop close in a straight line but a long way round: at the end
 * of the next pokehole, 3 blocks off through the rock, it's out along one
 * pokehole, along the sleeve and in along the other.
 */
function longWayRound(e: Entity): boolean {
  const open = (c: Cell): boolean => bot.blockAt(new Vec3(c.x, c.y, c.z))?.boundingBox === "empty";
  // A drop on a low block (farmland, a slab) is in that block's cell or the one over it
  const at = e.position.offset(0, 0.25, 0).floored();
  const cell = open(at) ? at : at.offset(0, 1, 0);
  return walkSteps(bot.entity.position.floored(), cell, open, directSteps(e.position.distanceTo(bot.entity.position))) === null;
}

// Further down than this, it isn't gone after: over an edge there may be no
// way back up (a ravine with water in it)
const MOST_DOWN = 4;

/** True for a drop too far down to go after, but on an order (its own things after a death too) or when it's worth something. */
function tooFarDown(e: Entity): boolean {
  if (bot.entity.position.y - e.position.y <= MOST_DOWN || (currentTask()?.bucket ?? Bucket.Idle) <= Bucket.Owner) return false;
  const dropped = (e as Entity & { getDroppedItem?: () => { name: string; count: number } | null }).getDroppedItem?.();
  return !dropped || lootWorth({ [dropped.name]: dropped.count }) === 0;
}

/** How many more saplings it collects, all kinds together, on it and in its chests (core/stockLimits). */
export function saplingsWanted(): number {
  const carried = bot.inventory.items().filter((i) => isSapling(i.name)).reduce((n, i) => n + i.count, 0);
  return Math.max(0, STOP_COLLECTING.saplings - carried - storedOwnWhere(isSapling));
}

/** Tells the saplings it has no more use for (looked up once, and only when there's one). */
function tooManySaplings(): (e: Entity) => boolean {
  let wanted: number | null = null;
  return (e) => {
    const d = dropped(e);
    return d !== null && isSapling(d.name) && d.count > (wanted ??= saplingsWanted());
  };
}

function looseItems(radius: number, skip: Map<number, number>, onlyVisible: boolean, leave: (e: Entity) => boolean = () => false, allSaplings = false): Entity[] {
  const tooMany = allSaplings ? () => false : tooManySaplings();
  const eyes = bot.entity.position.offset(0, 1.62, 0);
  const world = bot.world as unknown as SightWorld;
  return Object.values(bot.entities)
    .filter((e) => isDroppedItem(e) && !tossedByMe.has(e) && !leaveDrop(dropped(e)?.name ?? "") && !leave(e) && !tooFarDown(e) && (skip.get(e.id) ?? 0) < MAX_TRIES_PER_ITEM)
    .filter((e) => (unreachableUntil.get(e) ?? 0) < Date.now() && hasRoomFor(e) && !onLeaves(e) && !tooMany(e) && !byLava(e) && !underCover(e) && !inMyPen(e))
    .map((e) => ({ e, d: e.position.distanceTo(bot.entity.position) }))
    .filter(({ e, d }) => d <= radius && (!onlyVisible || d <= 3 || canSeePoint(world, eyes, e.position.offset(0, 0.25, 0), radius)))
    .sort((a, b) => a.d - b.d)
    .map(({ e }) => e);
}

/** What a dropped item is ("oak sapling"), for the log. */
function itemName(e: Entity): string {
  const item = (e as Entity & { getDroppedItem?: () => { name: string } | null }).getDroppedItem?.();
  return item?.name.replace(/_/g, " ") ?? "item";
}

/** Resolves true once the item is gone (picked up), false after `ms`. */
async function waitGone(item: Entity, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (!bot.entities[item.id]) return true;
    await sleep(100);
  }
  return !bot.entities[item.id];
}

// This near its mine's passages (in a small cave beside one too), drops are fetched without tunnels
const BY_PASSAGE = 6;
// Outside its mine, what ore gives is fetched by a way of its own this close
const ORE_DROP_NEAR = 8;
// How close a drop is to be fetched with ordinary walking (a block dug if need be)
const NEAR_DROP = 3;

// Coming back for a shallow drop fills the steps it dug on the way.
// Reach the bottom of the same vein first, picking up the rest on the way.
function firstDrop(nearby: Entity[], vein?: ReadonlySet<string>): Entity | undefined {
  if (!vein) return nearby[0];
  let lowest: Entity | undefined;
  let y = Math.floor(bot.entity.position.y);
  for (const e of nearby) {
    const at = e.position.offset(0, 0.25, 0).floored();
    if (at.y >= y || !vein.has(at.toString()) || !fromOre(dropped(e)?.name ?? "")) continue;
    lowest = e;
    y = at.y;
  }
  return lowest ?? nearby[0];
}

/**
 * Picks up the items lying within `radius`, nearest first except for the
 * bottom of a freshly mined vein. Counts the stacks the game handed over.
 * `keepGoing` checks between drops. `stopWhen` also stops a walk in progress.
 * `makeSpace`: with its bag full, it makes room and goes on. `allSaplings`:
 * also those over what it collects (an order).
 */
export async function collectDrops(
  radius = 8,
  {
    onlyVisible = false,
    stopWhen,
    keepGoing: more = () => true,
    leave = () => false,
    makeSpace = true,
    allSaplings = false,
    vein,
  }: {
    onlyVisible?: boolean;
    stopWhen?: () => boolean;
    keepGoing?: () => boolean;
    leave?: (e: Entity) => boolean;
    makeSpace?: boolean;
    allSaplings?: boolean;
    vein?: ReadonlySet<string>;
  } = {}
): Promise<number> {
  const keepGoing = () => more() && !stopWhen?.();
  if (stopWhen?.()) return 0;
  if (bot.inventory.items().length >= KEEP.fullBag) await trimBag();
  const skip = new Map<number, number>();
  let collected = 0;
  // Reach for mining is measured from the eyes. A drop in the roof can
  // land beyond the usual pickup radius measured from the feet.
  if (vein && radius < ORE_DROP_NEAR) {
    const near = radius;
    const excluded = leave;
    radius = ORE_DROP_NEAR;
    leave = (e) => {
      const d = e.position.distanceTo(bot.entity.position);
      return d > radius || excluded(e) || (d > near && (!fromOre(dropped(e)?.name ?? "") || longWayRound(e)));
    };
  }
  // Give flying drops time to land. The last ore can be the lowest,
  // and its drop might not have appeared yet.
  if (vein || looseItems(radius, skip, onlyVisible, leave, allSaplings).some((e) => !e.onGround)) await sleep(SETTLE_MS);

  // One more try for what it stood at and wasn't given (it rolled away, or
  // it's still flying), then it's left alone, past this call too: the next
  // one, a column on, would walk back for it
  const missed = (item: Entity): void => {
    const tries = (skip.get(item.id) ?? 0) + 1;
    skip.set(item.id, tries);
    if (tries < MAX_TRIES_PER_ITEM) return;
    unreachableUntil.set(item, Date.now() + UNREACHABLE_MS);
    console.log(`Couldn't pick up the ${itemName(item)} at ${item.position}, standing at ${bot.entity.position}; leaving it for a minute.`);
  };
  const { downInMyMine, miningTrip } = await import("../skills/mine");

  for (let i = 0; i < MAX_ITEMS; i++) {
    if (isCommandCancelled() || !keepGoing()) break;
    const item = firstDrop(looseItems(radius, skip, onlyVisible, leave, allSaplings), vein);
    if (!item) break; // nothing left it has room for
    // Where one stands to reach it: the ground under it (an item still in the
    // air, tossed or falling, is no place to walk to; a walk there searched
    // for its full time and found no way)
    const p = groundUnder(item.position);
    // Up on a ledge it can't step onto (a drop in the hole left by ore mined
    // out of a tunnel's wall, up a tree): with no pillars there's no way up,
    // and the walk searched for its full time. A low ledge in reach: the block
    // under it broken so the drop falls down to it; anything higher is left
    const up = p.y - Math.floor(bot.entity.position.y);
    // Down in its mine, and for what ore gives close by anywhere else, by a
    // way worked out first (actions/dropWay): what ore gives and what's
    // valuable may be dug out of the hole it's in, and what there's no way to
    // is left at once
    const oreDrop = fromOre(dropped(item)?.name ?? "");
    const down = downInMyMine(bot.entity.position);
    // A drop two blocks up can be on the lip of a crater. Walk up the
    // steps beside it before deciding that the block under it has to go.
    const ledge = up >= 2 && worthOf(item) > 0;
    // Building more bridges to fetch loose blocks on scaffolding leaves
    // more to clear. Use existing steps and try again as the pile comes down.
    const onScaffold = !down && !oreDrop && bot.game.dimension === "overworld" && worthOf(item) === 0 && isOwnScaffold(p.offset(0, -1, 0));
    if (down || ((oreDrop || ledge || onScaffold) && item.position.distanceTo(bot.entity.position) <= ORE_DROP_NEAR)) {
      const drop = { x: item.position.x, y: Math.max(p.y, Math.min(item.position.y, p.y + 1)), z: item.position.z };
      const first = (skip.get(item.id) ?? 0) === 0 ? wayFromHere(drop, { sure: false, dig: false }) : null;
      const way = first ?? wayFromHere(drop, { sure: true, dig: oreDrop || (down && worthOf(item) > 0) });
      if (way !== null && way !== "unknown" && canFillIn(way)) {
        const got = await goByWay(item, way, () => waitGone(item, PICKUP_WAIT_MS), () => isCommandCancelled() || !keepGoing());
        if (!bot.entities[item.id]) collected++;
        else if (isCommandCancelled() || !keepGoing() || (!got.ok && wasStopped(got))) break;
        else {
          if (!got.ok) console.log(`Couldn't get to the ${itemName(item)} at ${item.position}: ${describeFailure(got)}.`);
          missed(item);
        }
        continue;
      }
      if (onScaffold) {
        skip.set(item.id, MAX_TRIES_PER_ITEM);
        continue;
      }
      if (way !== "unknown" && up < 2) {
        console.log(`No way to the ${itemName(item)} at ${item.position} from ${bot.entity.position.floored()}; leaving it.`);
        unreachableUntil.set(item, Date.now() + UNREACHABLE_MS);
        continue;
      }
    }
    if (up >= 2) {
      const under = p.offset(0, -1, 0);
      const b = bot.blockAt(under);
      const { isNatural, isProtected, walksMayDig } = await import("../core/movements");
      if (up <= 3 && b && b.boundingBox === "block" && isNatural(b.name) && !isProtected(under) && walksMayDig(under) && bot.entity.position.offset(0, 1.62, 0).distanceTo(under.offset(0.5, 0.5, 0.5)) <= 4.5) {
        const { breakBlock } = await import("../core/primitives");
        await breakBlock(under);
        await sleep(SETTLE_MS);
        skip.set(item.id, (skip.get(item.id) ?? 0) + 1);
      } else {
        unreachableUntil.set(item, Date.now() + UNREACHABLE_MS);
      }
      continue;
    }
    // Picking up never digs its own way round (game test: a drop at head
    // height in its mine, and the walk to it cut a new path through the rock
    // beside the tunnel): digging only when there's no other way
    // A drop right beside it (ore it just mined out of a tunnel wall, in the
    // 1-high hole it left) is a block's dig away at most: the usual cost
    // (game test: with digging that dear, working out the way timed out and
    // it gave up on every raw copper, 20 seconds each, "no progress")
    // Never dug down to: a drop below its feet is walked to, not tunnelled to
    // (one after another they took it a shaft down through its mine's floors)
    const near = p.distanceTo(bot.entity.position) <= NEAR_DROP && p.y >= bot.entity.position.y - 1;
    // Beside it first; still lying there, right onto its cell (from the far
    // side of the next cell, a drop against the end wall is out of reach).
    // Only a cell it can stand in: a walk into a 1-high hole searches in vain
    const empty = (c: Vec3): boolean => bot.blockAt?.(c)?.boundingBox === "empty";
    const again = (skip.get(item.id) ?? 0) > 0 && empty(p) && empty(p.offset(0, 1, 0)) && !empty(p.offset(0, -1, 0));
    const goal = again ? new pf.goals.GoalBlock(p.x, p.y, p.z) : new pf.goals.GoalNear(p.x, p.y, p.z, 1);
    // Up on the ground it digs only leaves and plants (core/overGround): at
    // that cost, a drop under the leaves it stood on was searched for in vain
    const { isUpTop, overGround } = await import("../core/overGround");
    const onGround = isUpTop(bot.entity.position.floored());
    const walk = () => goTo(goal, { stopWhen });
    const fetch = (): Promise<ActionResult> => (onGround ? overGround(walk) : near && !again ? walk() : pathing.withRules({ digCost: 100 }, walk));
    // By its mine's passages it never tunnels to a drop: at most the blocks
    // right round one close by, and never under it
    const { byOwnPassage, diggingOnly, inOwnPassage } = await import("../core/movements");
    const walked = byOwnPassage(bot.entity.position.floored(), BY_PASSAGE)
      ? await diggingOnly((c) => inOwnPassage(c) || (near && c.y >= p.y && p.distanceTo(new Vec3(c.x, c.y, c.z)) <= 2), fetch)
      : await fetch();
    if (!walked.ok) {
      if (wasStopped(walked) || isCommandCancelled() || !keepGoing()) break; // stopped, or real work started
      if (!bot.entities[item.id]) {
        collected++; // picked it up on the way (it rolled to the bot)
        continue;
      }
      console.log(`Can't get to the ${itemName(item)} on the ground: ${describeFailure(walked)}`);
      unreachableUntil.set(item, Date.now() + UNREACHABLE_MS); // ledge, lava, no path: leave it
      continue;
    }
    if (await waitGone(item, PICKUP_WAIT_MS)) collected++;
    else missed(item);
  }
  if (collected > 0) console.log(`Picked up ${collected} item stack(s).`);
  // Full: make room (store in a chest, or make one) and go back for the rest, once
  const tooMany = allSaplings ? () => false : tooManySaplings();
  const left = leftForLackOfRoom(radius, (e) => leave(e) || tooMany(e));
  if (left.length > 0 && makeSpace && keepGoing() && !isCommandCancelled()) {
    // A tunnel can shed a different colour of clay at every step. Making
    // a chest for it uses the wood for torches and replacement picks.
    if (currentTask()?.name === "milestone: the stronghold" && left.every((e) => {
      const item = e.getDroppedItem?.();
      return item && !item.nbt && (isStone(item.name) || item.name in KEEP.rock ||
        /^(dirt|sand|red_sand|(?:[a-z_]+_)?terracotta)$/.test(item.name));
    })) return collected;
    console.log(`Inventory is full; ${left.length} item(s) still on the ground.`);
    // Outside, drop clutter to make room. In the mine makeRoom uses the
    // floor chests so the bot won't walk back over its own drops.
    if (!miningTrip() && !downInMyMine(bot.entity.position) && (await dropClutter())) {
      collected += await collectDrops(radius, { onlyVisible, keepGoing: more, stopWhen, leave, allSaplings, vein });
      if (leftForLackOfRoom(radius, leave).length === 0) return collected;
    }
    const { makeRoom } = await import("./overflow");
    // A chore leaves it there: making room (a chest, tossing junk) is for real tasks
    if (!inChore() && (await makeRoom("pick up what's on the ground"))) collected += await collectDrops(radius, { onlyVisible, keepGoing: more, stopWhen, leave, allSaplings, vein });
  }
  return collected;
}

/** What a dropped item is, and how many (null: not known yet). */
const dropped = (e: Entity): { name: string; count: number } | null => (e as Entity & { getDroppedItem?: () => { name: string; count: number } | null }).getDroppedItem?.() ?? null;

// In a pile its bag can fill up again on the way to what it's going for
const VALUABLE_TRIES = 4;

/** Loose coal still in the straight, open tunnel behind the digger. */
export function tunnelCoal(here: Vec3, back: Vec3, range: number): Entity | undefined {
  const coal = Object.values(bot.entities).filter((e) => isDroppedItem(e) && !tossedByMe.has(e) &&
    e.position.distanceTo(here) <= range && dropped(e)?.name === "coal" && !byLava(e));
  if (!coal.length) return;
  for (let i = 0; i <= range; i++) {
    const p = here.plus(back.scaled(i));
    const floor = bot.blockAt(p.offset(0, -1, 0));
    if (floor?.boundingBox !== "block" || /magma|campfire|dripstone|powder_snow/.test(floor.name)) return;
    if (![p, p.offset(0, 1, 0)].every((at) => /^(air|cave_air|torch|wall_torch)$/.test(bot.blockAt(at)?.name ?? ""))) return;
    const item = coal.find((e) => e.position.floored().equals(p));
    if (item) return item;
  }
  return;
}

/** What one of a drop is worth going back for (core/lootWorth). */
const worthOf = (e: Entity): number => {
  const d = dropped(e);
  return d ? lootWorth({ [d.name]: 1 }) : 0;
};

type Which = (name: string) => boolean;

/** What's lying within `radius` of `at` that's worth going back for, the most valuable first. */
function valuablesLying(at: Vec3, radius: number, which: Which): Entity[] {
  return Object.values(bot.entities)
    .filter((e) => isDroppedItem(e) && !tossedByMe.has(e) && e.position.distanceTo(at) <= radius && worthOf(e) > 0 && which(dropped(e)!.name) && !byLava(e))
    .sort((a, b) => worthOf(b) - worthOf(a) || a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position));
}

/** The same, by name and how many. */
export function valuablesLeft(at: Vec3, radius: number, which: Which): Record<string, number> {
  const left: Record<string, number> = {};
  for (const e of valuablesLying(at, radius, which)) {
    const d = dropped(e)!;
    left[d.name] = (left[d.name] ?? 0) + d.count;
  }
  return left;
}

/**
 * Picks up what's worth going back for within `radius` of `at` (of those it
 * wants: `which`), the most valuable first. With no room, it throws away what it can best do without:
 * cheap things it walks over fill its bag first otherwise.
 */
export async function collectValuables(at: Vec3, radius: number, which: Which): Promise<void> {
  if (valuablesLying(at, radius, which).some((e) => !e.onGround)) await sleep(SETTLE_MS);
  const { throwLeastNeeded } = await import("./surplus");
  const tries = new Map<number, number>();
  for (let i = 0; i < MAX_ITEMS && !isCommandCancelled(); i++) {
    // A failed walk can take most of a minute. Other drops are ageing too.
    // Keep the value order, but try another route before repeating a failed one.
    const left = valuablesLying(at, radius, which).filter((e) => (tries.get(e.id) ?? 0) < VALUABLE_TRIES);
    const item = left.find((e) => (unreachableUntil.get(e) ?? 0) <= Date.now()) ?? left[0];
    if (!item) return;
    tries.set(item.id, (tries.get(item.id) ?? 0) + 1);
    unreachableUntil.delete(item);
    if (!hasRoomFor(item) && !(await throwLeastNeeded(item.position))) {
      console.log(`No room for the ${itemName(item)}, and nothing I can do without.`);
      continue;
    }
    await collectDrops(Math.ceil(item.position.distanceTo(bot.entity.position)) + 2, { leave: (e) => e.id !== item.id, makeSpace: false });
  }
}

// Stone it digs through and never uses (and the junk mobs drop): what a
// player throws out first when their pockets are full. Not rotten flesh: it's
// food when there's nothing else (owner)
const isClutter = (name: string): boolean => isStone(name) || [...KEEP.noUse, ...KEEP.junk].some((n) => n === name);

/**
 * How much of its clutter to drop: of the stones it keeps some of
 * (core/stockLimits), only what its chests (`stored`) have no more room for
 * under the limit; all of the rest. Pure.
 */
export function clutterToDrop(carried: Map<string, number>, stored: (name: string) => number): Array<{ name: string; count: number }> {
  return [...carried]
    .filter(([name]) => isClutter(name))
    .map(([name, n]) => ({ name, count: isStone(name) ? carriedSurplus(name, n, stored(name)) : n }))
    .filter((c) => c.count > 0);
}

/** Drops the clutter it carries (never to be picked up again). True when a slot came free. */
async function dropClutter(): Promise<boolean> {
  const { storedOwn, tally } = await import("./storage");
  const clutter = clutterToDrop(tally(bot.inventory.items()), storedOwn);
  if (clutter.length === 0) return false;
  const before = bot.inventory.emptySlotCount();
  const { throwAway } = await import("./surplus");
  const dropped = await throwAway(clutter);
  const freed = bot.inventory.emptySlotCount() - before;
  if (freed > 0) console.log(`Full: dropped ${dropped.map((d) => `${d.count} ${d.name.replace(/_/g, " ")}`).join(", ")} (${freed} slots free).`);
  return freed > 0;
}

/** Items still lying within `radius` that it has no room for. */
function leftForLackOfRoom(radius: number, leave: (e: Entity) => boolean): Entity[] {
  return Object.values(bot.entities).filter(
    (e) => isDroppedItem(e) && !tossedByMe.has(e) && !leaveDrop(dropped(e)?.name ?? "") && !leave(e) && e.position.distanceTo(bot.entity.position) <= radius && !hasRoomFor(e)
  );
}

// --- Tidying up while idle ---------------------------------------------------

/**
 * Runs a background job as the one idle chore (see core/chores). Returns
 * false if it didn't run. Not at night unless it's well equipped: chores
 * (scaffolding, replanting, tidying) wait for the morning (game test: taking
 * down its scaffolding at dusk it was out among the mobs, and a creeper got it).
 */
export async function asBackgroundJob(name: string, job: () => Promise<void>): Promise<boolean> {
  // Not once a mob has attacked it tonight (owner: then it's off to its shelter)
  const { workingTime } = await import("../core/daylight");
  if (!workingTime() || (await import("../building/project")).buildingFirst()) return false;
  return runChore(name, job);
}

/** True while no command or reflex wants the bot and this chore wasn't stopped. */
export const noRealWork = (): boolean => !isCommandCancelled() && getCurrentCommandName() === null && !isAnyReflexActive();

/** True when nothing else wants the bot: no task, no reflex, not following or riding. */
/** How far an idle chore may take the bot from the owner while the owner is around. */
const STAY_NEAR_OWNER = 16;

/**
 * Whether an idle chore (replanting, taking down scaffolding) may walk to
 * `pos`: while the owner is around, only near them, so the bot doesn't
 * wander off right after being called over.
 */
export function mayWanderTo(pos: { x: number; y: number; z: number }): boolean {
  const owner = ownerEntity();
  if (!owner) return true;
  return owner.position.distanceTo(new Vec3(pos.x, pos.y, pos.z)) <= STAY_NEAR_OWNER;
}

export function isIdle(): boolean {
  return getCurrentCommandName() === null && !isAnyReflexActive() && !areChoresMuted() && !pathing.hasGoal() && !bot.vehicle;
}

/**
 * Called every few seconds: while idle, picks up items it can see nearby.
 * Items lying next to the owner are left alone (the owner may be sorting
 * things out, or about to hand them over).
 */
export async function tidyUpWhileIdle(): Promise<void> {
  if (isChoreRunning() || !isIdle()) return;
  // On reconnect the trip has yet to restore its walking rules. Drops
  // beside a half-built bridge can be on the ground far below it.
  if (bot.game.dimension === "the_nether") return;
  const owner = ownerEntity();
  const nearOwner = (e: Entity): boolean => owner !== null && e.position.distanceTo(owner.position) < 3;
  const items = looseItems(IDLE_RADIUS, new Map(), true, nearOwner);
  if (items.length === 0) return;
  await asBackgroundJob("tidying up", async () => {
    try {
      console.log(`Tidying up: ${items.length} item(s) on the ground nearby.`);
      const stillIdle = (): boolean => {
        markOwnWork(); // its own leftovers, not gifts to thank the owner for
        return noRealWork();
      };
      await collectDrops(IDLE_RADIUS, { onlyVisible: true, keepGoing: stillIdle, leave: nearOwner });
      markOwnWork();
    } catch (error) {
      console.log(`Tidying up stopped: ${(error as Error).message}`);
    }
  });
}

/** How many drops it can see lying within `radius` (not on leaves, not its own tossed ones). */
export function dropsLyingNear(radius: number): number {
  if (!bot.entity) return 0;
  return looseItems(radius, new Map(), true).length;
}

/** Picks up the items within `distance` (see collectDrops above). */
export async function pickupNearbyItems(_bot: Bot, distance = 8): Promise<boolean> {
  await collectDrops(distance);
  return true;
}

/**
 * Picks up what a tunnel's digging dropped close by, never going the long way
 * round to another tunnel for it. `next`: the cell it steps into next; what
 * it's handed there anyway is left till then (a fresh drop can't be picked
 * up for half a second, and it stood there waiting after every column).
 */
export async function pickupInTunnel({ distance = 4, next = null, vein }: { distance?: number; next?: Vec3 | null; vein?: ReadonlySet<string> } = {}): Promise<void> {
  await trimBag(next ?? undefined);
  // (only those close enough to be picked up at all: the way to one far off isn't searched)
  // (a drop still in the air counts by where it lands)
  const landing = (e: Entity): Cell => ({ x: e.position.x, y: Math.min(e.position.y, groundUnder(e.position).y + 1), z: e.position.z });
  await collectDrops(distance, {
    vein,
    leave: (e) => (next !== null && handedOver(next, landing(e))) || (e.position.distanceTo(bot.entity.position) <= distance && longWayRound(e)),
  });
}
