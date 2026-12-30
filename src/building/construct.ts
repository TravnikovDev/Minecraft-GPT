// Path: src/building/construct.ts
// Building a house in the world: which of its pieces are in, the ground made
// ready for it, and one piece put in its place the right way round. Where it
// stands for each is the pathfinder's to find, with pillars of scaffolding
// outside and on what's built already; those come down again afterwards. All
// of it is done from on top or outside, as its fields are: its walks there
// dig nothing but that scaffolding, and it never works from under the floor.

import { onLightGrid } from "../skills/lighting";
import { Vec3 } from "vec3";
import type { Block } from "prismarine-block";
import pf from "mineflayer-pathfinder";
import { bot } from "../core/body";
import { pathing } from "../core/plugins";
import { catalog } from "../core/catalog";
import { GROWTH } from "../core/growth";
import { on } from "../core/events";
import { diggingOnly, isNatural, placingOnly, protectCells } from "../core/movements";
import { breakBlock, carried, equipItem, goTo, isReplaceable, knownBlock, lookAt, placeBlockAt, putUp, putUpAt, REACH as DIG_REACH, setControl, useBlock, withinReach } from "../core/primitives";
import { describeFailure, fail, ok, wasStopped, type ActionResult } from "../core/result";
import { isBlasted, isTheirs } from "../core/changes";
import { isOwnScaffold, ownScaffolds } from "../core/scaffold";
import { isCommandCancelled } from "../core/commandContext";
import { unsafeDrop } from "../actions/blockBreaking";
import { pickupNearbyItems } from "../actions/pickup";
import { climbDownOwnPillar, highOn, holdsBackLiquid, overWater, takeDownScaffolding } from "../actions/scaffolding";
import { buildOrder, cellOf, walkable, type House } from "./design";
import { fillersFor, groundRound } from "./land";
import { at, fallbackWays, flowerOf, holds, isEntityPiece, isPiece, isStripped, itemOf, key, kindOf, OFFSET, otherCell, waysToPlace, type P3, type Piece, type Side } from "./pieces";

/** Where a house stands: its north-west corner, at the level of its floor. */
export type Site = P3;

export const worldOf = (site: Site, p: P3): Vec3 => new Vec3(site.x + p.x, site.y + p.y, site.z + p.z);
const vec = (side: Side): Vec3 => new Vec3(OFFSET[side].x, OFFSET[side].y, OFFSET[side].z);

/** Plants and the like, cleared without a thought. */
const PLANT = /^(short_grass|tall_grass|grass|fern|large_fern|dead_bush|dandelion|poppy|[a-z_]+_tulip|azure_bluet|oxeye_daisy|cornflower|lily_of_the_valley|allium|blue_orchid|sunflower|lilac|rose_bush|peony|[a-z_]+_sapling|sweet_berry_bush|vine|snow|[a-z_]+_mushroom|sugar_cane|bush|firefly_bush|leaf_litter|pink_petals|torchflower|wither_rose|wildflowers|short_dry_grass|tall_dry_grass|pumpkin)$/;
export const isAir = (b: { name: string } | null): boolean => b !== null && /^(cave_|void_)?air$/.test(b.name);

/** How a cell of the house stands now: in, still to put in (with nothing in the way), to clear first, in the way for good (never broken), or out of sight. */
export type State = "in" | "open" | "clear" | "blocked" | "unseen";

/** Pure over the block there: `own`, its own scaffolding. A piece turned the wrong way is to be taken out again. */
export function stateOf(piece: Piece, b: Pick<Block, "name"> & { props: Record<string, unknown> } | null, own: boolean): State {
  if (b === null) return "unseen";
  if (isPiece(piece, b.name, b.props)) return "in";
  if (piece.was !== undefined && b.name === piece.was) return "clear";
  // (the ground, or what it filled it up with)
  if (piece.ground && (isNatural(b.name) || FILLERS.includes(b.name)) && !PLANT.test(b.name)) return "clear";
  if (isAir(b) || PLANT.test(b.name) || /^(water|lava)$/.test(b.name)) return "open";
  if (own || isNatural(b.name) || GROWTH.test(b.name) || b.name === piece.block || (piece.block.startsWith("potted_") && b.name === "flower_pot")) return b.name === "flower_pot" ? "open" : "clear";
  return "blocked";
}

function stateNow(site: Site, k: string, piece: Piece): State {
  const p = worldOf(site, cellOf(k));
  const b = knownBlock(p);
  if (isEntityPiece(piece.block) && b && putUpAt(piece.block, p)) return "in";
  return stateOf(piece, b && { name: b.name, props: b.getProperties() }, isOwnScaffold(p));
}

/** The cells of `order` not in yet, in order. Null when some of the house is out of sight. */
export function stillToPlace(site: Site, house: House, order: string[]): string[] | null {
  const out: string[] = [];
  for (const k of order) {
    const state = stateNow(site, k, house.cells.get(k)!);
    if (state === "unseen") return null;
    if (state !== "in" && state !== "blocked") out.push(k);
  }
  return out;
}

/**
 * The cells of `order` whose piece is gone, with nothing in its place, or
 * still what goes for it (`was`, or the ground for what's laid in it). What
 * someone put there since is theirs. Null when some of the house is out of sight.
 */
export function goneFrom(site: Site, house: House, order: string[]): string[] | null {
  const states = order.map((k) => stateNow(site, k, house.cells.get(k)!));
  const old = (k: string): boolean => {
    const { was, ground } = house.cells.get(k)!;
    return ground === true || (was !== undefined && knownBlock(worldOf(site, cellOf(k)))?.name === was);
  };
  return states.includes("unseen") ? null : order.filter((k, i) => states[i] === "open" || (states[i] === "clear" && old(k)));
}

/** What's gone from a house that stands, where an explosion broke it: whatever else is gone or different, someone changed. */
export const brokenIn = (site: Site, house: House, order: string[]): string[] | null => goneFrom(site, house, order)?.filter((k) => isBlasted(worldOf(site, cellOf(k)))) ?? null;

/**
 * What's missing of a house that stands because it could never go in: a log
 * with nothing at either end (a roof's ridge), left out before such a log
 * could go in another way. Never built, so nobody changed it.
 */
export function neverBuilt(site: Site, house: House, order: string[], building: (k: string) => boolean): string[] | null {
  const gone = goneFrom(site, house, order);
  if (!gone) return null;
  if (gone.length === 0) return [];
  // (what goes in now that a log may go in another way: the rest still can't, and its furniture stays as it is)
  const { stuck, now } = stuckOf(house);
  // (and what's put in under what nothing held, with what that holds: owed by every house that stands)
  return gone.filter((k) => building(k) && ((stuck.has(k) && !now.has(k)) || (house.owed?.has(k) ?? false)));
}

// What could never go in of a plan, before and now: working it out goes
// over its whole building order twice, and finished houses are looked at
// every minute (seconds each time). Kept for as long as the plan is the same.
const stuckCells = new WeakMap<House, { stuck: Set<string>; now: Set<string> }>();
function stuckOf(house: House): { stuck: Set<string>; now: Set<string> } {
  let known = stuckCells.get(house);
  if (!known) stuckCells.set(house, (known = { stuck: new Set(buildOrder(house, undefined, false).stuck), now: new Set(buildOrder(house).stuck) }));
  return known;
}

/** What a house that stands is to get back: what an explosion broke, and what could never go in before. */
export function toMend(site: Site, house: House, order: string[], building: (k: string) => boolean): string[] | null {
  const broken = brokenIn(site, house, order);
  const owed = neverBuilt(site, house, order, building);
  return broken === null || owed === null ? null : [...new Set([...broken, ...owed])];
}

/** Keeps a house from its own walks and digging (`name`: whose cells they are), what's still to be built too. */
export function keepHouse(site: Site, house: House, name: string): void {
  protectCells([...house.cells.keys()].map((k) => worldOf(site, cellOf(k))), name);
}

/** A walk to or round a house it builds: over the ground, never a way dug to it. */
// A walk round its house takes seconds: one that placed and took down the same pillar for a
// torch out of reach ran on for minutes at a time, and was cut off before it ever counted as failed
const WALK_MS = 60_000;
const walk = (goal: unknown, rules: Parameters<typeof pathing.withRules>[0]): Promise<ActionResult> =>
  diggingOnly((p) => isOwnScaffold(new Vec3(p.x, p.y, p.z)), () => pathing.withRules(rules, () => goTo(goal as pf.goals.Goal, { timeoutMs: WALK_MS })));

// Its ground may lie this much lower than its floor, before it's made ready
const LOWER = 2;
const BESIDE = 3;

/** True at a house: by it or on it, on its own level or higher, never under it. Pure. */
export function atHouse(site: Site, house: Pick<House, "width" | "depth" | "height">, p: P3): boolean {
  const x = Math.max(site.x - p.x, 0, p.x - (site.x + house.width - 1));
  const z = Math.max(site.z - p.z, 0, p.z - (site.z + house.depth - 1));
  return Math.hypot(x, z) <= BESIDE && p.y >= site.y - LOWER && p.y <= site.y + house.height + 4;
}

/** By a house, or where it's to stand, up on its ground. */
class AtHouse extends pf.goals.Goal {
  constructor(private readonly site: Site, private readonly house: House) {
    super();
  }
  override heuristic(node: P3): number {
    const { site, house } = this;
    const x = Math.max(site.x - node.x, 0, node.x - (site.x + house.width - 1));
    const z = Math.max(site.z - node.z, 0, node.z - (site.z + house.depth - 1));
    return Math.max(0, Math.hypot(x, z) - BESIDE) + Math.max(0, site.y - LOWER - node.y);
  }
  override isEnd(node: P3): boolean {
    return atHouse(this.site, this.house, node);
  }
}

/** Over the ground up to a house, or where it's to stand: out of its mine by its stairs, out of its home by its door. */
export async function goToHouse(site: Site, house: House, home = false): Promise<boolean> {
  if (atHouse(site, house, bot.entity.position.floored())) return true;
  await (await import("../skills/mine")).upFromTheMine();
  if (isCommandCancelled()) return false;
  const { goToKnown } = await import("../actions/goToKnown");
  const middle = new Vec3(site.x + Math.floor(house.width / 2), site.y + 1, site.z + Math.floor(house.depth / 2));
  const known = await diggingOnly((p) => isOwnScaffold(new Vec3(p.x, p.y, p.z)), () => goToKnown(middle, false, home));
  return known.ok && (await walk(new AtHouse(site, house), {})).ok;
}

/**
 * Into a house by its door, to where one can stand nearest to \`near\`: over
 * the ground, with nothing dug or put down. `home`: it's on its way home,
 * which never waits for anything.
 */
export async function goInside(site: Site, house: House, near: Vec3, home = false): Promise<ActionResult> {
  if (!(await goToHouse(site, house, home))) return fail("unreachable", "I can't get to my house");
  const spots = standsIn(site, house).sort((a, b) => a.distanceTo(near) - b.distanceTo(near));
  let last: ActionResult = fail("not_found", "there's nowhere to stand in my house");
  for (const spot of spots.slice(0, 3)) {
    last = await walk(new pf.goals.GoalBlock(spot.x, spot.y, spot.z), AS_IT_STANDS);
    if (last.ok || wasStopped(last)) return last;
  }
  // The nearest can't be got to: at least in by the door
  const [first] = standsIn(site, house).sort((a, b) => a.y - b.y || a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position));
  return first ? walk(new pf.goals.GoalBlock(first.x, first.y, first.z), AS_IT_STANDS) : last;
}

const REACH = 4;

/** Somewhere to stand, no lower than `low`, with `near` (what's clicked) and `target` in reach, and none of `clear` (what's about to fill) in its way. */
export class WithinReach extends pf.goals.Goal {
  constructor(private readonly target: Vec3, private readonly near: Vec3, private readonly clear: Vec3[], private readonly low: number, private readonly notIn?: (p: P3) => boolean, private readonly reach = REACH) {
    super();
  }
  // A partial path ends at the smallest estimate. Use the same eye height
  // as the arrival check so a block just beyond reach still calls for a step.
  private distance(node: P3, p: P3): number {
    return Math.hypot(node.x - p.x, node.y + 1.62 - (p.y + 0.5), node.z - p.z);
  }
  override heuristic(node: P3): number {
    return Math.max(0, this.low - node.y, this.distance(node, this.target) - this.reach, this.distance(node, this.near) - this.reach);
  }
  override isEnd(node: P3): boolean {
    if (node.y < this.low || this.notIn?.(node)) return false;
    if (this.clear.some((c) => c.x === node.x && c.z === node.z && (c.y === node.y || c.y === node.y + 1))) return false;
    return this.distance(node, this.target) <= this.reach && this.distance(node, this.near) <= this.reach;
  }
}

// Up and over what it's building: pillars where there's no way up
const CLIMBING = { allow1by1towers: true };

/** Check the route as a resident would use it, without building or digging. */
export async function visitFloor(site: Site, p: P3): Promise<boolean> {
  const { x, y, z } = worldOf(site, p);
  const result = await diggingOnly(() => false, () => placingOnly(() => false, () =>
    goTo(new pf.goals.GoalBlock(x, y, z), { timeoutMs: WALK_MS })));
  return result.ok && bot.entity.position.floored().equals(new Vec3(x, y, z));
}

// Nothing put down on the way, nothing dug but its own scaffolding
const AS_IT_STANDS = { allow1by1towers: false, scafoldingBlocks: [] as number[], digCost: 100 };
// This much higher or lower is a block or two of climbing; more is a way by its stairs
const SAME_LEVEL = 4;
const spotsIn = new WeakMap<House, P3[]>();

/** Where one can stand in a house now, as far as it's built, in the world. */
function standsIn(site: Site, house: House): Vec3[] {
  let cells = spotsIn.get(house);
  if (!cells) spotsIn.set(house, (cells = [...walkable(house).inside].map(cellOf)));
  const is = (p: Vec3, box: string): boolean => knownBlock(p)?.boundingBox === box;
  return cells.map((c) => worldOf(site, c)).filter((p) => is(p, "empty") && is(p.offset(0, 1, 0), "empty") && is(p.offset(0, -1, 0), "block"));
}

// Looking for a way there isn't takes long: not again for every block
const NO_WAY_MS = 30_000;
let noWayUntil = 0;

const across = (a: P3, b: P3): number => Math.hypot(a.x - b.x, a.z - b.z);

/**
 * To the level of `target` by the house's own floors and stairs, with
 * nothing put down. Its walks think nothing of a pillar up the outside for
 * every load: they run out of blocks up there, with no way down.
 */
export async function toLevel(site: Site, house: House, target: Vec3): Promise<void> {
  if (Math.abs(bot.entity.position.y - target.y) <= SAME_LEVEL || Date.now() < noWayUntil) return;
  const spots = standsIn(site, house)
    .filter((p) => p.y >= target.y - SAME_LEVEL && p.y <= target.y + 1)
    .sort((a, b) => b.y - a.y || across(a, target) - across(b, target));
  // The highest floor there is for it, its nearest spot
  const [best] = spots;
  if (!best) return;
  const there = await walk(new pf.goals.GoalNear(best.x, best.y, best.z, 1), AS_IT_STANDS);
  if (!there.ok && !wasStopped(there)) noWayUntil = Date.now() + NO_WAY_MS;
}

/** Down on the ground by a house, or on its ground floor (never under it). */
class OnTheGround extends pf.goals.Goal {
  constructor(private readonly top: number) {
    super();
  }
  override heuristic(node: P3): number {
    return Math.max(0, node.y - this.top);
  }
  override isEnd(node: P3): boolean {
    return node.y <= this.top && node.y >= this.top - 2 - MAX_FILL;
  }
}

/**
 * Down from a house it builds, before it goes for more: by its stairs, else
 * any way it can make, else in through its own wall beside it (what comes
 * out of it goes back in as it builds on). False when it's stuck up there.
 */
export async function comeDown(site: Site, house: House): Promise<boolean> {
  const top = site.y + 2;
  const down = async (): Promise<boolean> =>
    bot.entity.position.y < top + 1 || (await walk(new OnTheGround(top), AS_IT_STANDS)).ok || (await walk(new OnTheGround(top), CLIMBING)).ok;
  if (await down()) return true;
  if (isCommandCancelled()) return false;
  // By the house's own ladder, where a walk finds no way onto it (a tower: its ladder is its only way)
  if ((await downItsLadder(site, house)) && (await down())) return true;
  if (isCommandCancelled()) return false;
  // A short pillar can end on a walkway above a long drop. From
  // there another pillar may lead down the rest of the way.
  let level = Math.floor(bot.entity.position.y);
  while (!isCommandCancelled() && (await downItsScaffold(site, house))) {
    if (await down()) return true;
    const here = Math.floor(bot.entity.position.y);
    if (here >= level) break;
    level = here;
  }
  if (isCommandCancelled()) return false;
  // Straight into the nearest room at its level, a few blocks of wall off
  const feet = bot.entity.position.floored();
  const rooms = standsIn(site, house)
    .filter((p) => p.y === feet.y && (p.x === feet.x) !== (p.z === feet.z) && across(p, feet) <= SAME_LEVEL)
    .sort((a, b) => across(a, feet) - across(b, feet));
  for (const room of rooms.slice(0, 2)) {
    const step = new Vec3(Math.sign(room.x - feet.x), 0, Math.sign(room.z - feet.z));
    for (let c = feet.plus(step); !c.equals(room); c = c.plus(step))
      for (const p of [c.offset(0, 1, 0), c]) if (knownBlock(p)?.boundingBox === "block") await breakBlock(p, { allowWithoutHarvest: true });
    console.log(`Building: no way down from ${feet}; in through the wall to ${room}.`);
    if ((await walk(new pf.goals.GoalBlock(room.x, room.y, room.z), AS_IT_STANDS)).ok && (await down())) return true;
    if (isCommandCancelled()) return false;
  }
  // On a roof with no way in: down through it into the room below
  for (const top of [feet, ...AROUND.map((d) => feet.plus(d))].map((p) => p.offset(0, -1, 0))) {
    const floor = roomUnder(top);
    if (!floor || (bot.health ?? 20) < SAFE_TO_DROP || isCommandCancelled()) continue;
    // The pathfinder rounds feet on a slab up and counts down to the
    // supporting block. The actual fall ends on its upper face.
    const maxDropDown = Math.ceil(bot.entity.position.y) - floor.y;
    console.log(`Building: no way down from ${feet}; down through ${top}.`);
    if (!isAir(knownBlock(top)) && !(await breakBlock(top, { allowWithoutHarvest: true })).ok) continue;
    if (isCommandCancelled()) return false;
    await walk(new pf.goals.GoalBlock(floor.x, floor.y + 1, floor.z), { ...AS_IT_STANDS, canDig: false, maxDropDown });
    if (bot.entity.position.y < feet.y - 1) return down();
  }
  return false;
}

const AROUND = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];

// A bottom slab between two raised rows leaves a jump of a block and
// a half. Open one step onto the rim, keeping the roof under it intact.
export async function outOfRoofChannel(site: Site, house: House): Promise<boolean> {
  const feet = bot.entity.position.floored();
  const slab = knownBlock(feet);
  const planned = (p: Vec3) => isInPlace(site, house, key(p.offset(-site.x, -site.y, -site.z))) && !isTheirs(p);
  if (!bot.entity.onGround || feet.y < site.y + 3 || !slab?.name.endsWith("_slab") ||
      slab.getProperties()["type"] !== "bottom" || !planned(feet)) return false;
  const solid = (p: Vec3) => kindOf(knownBlock(p)?.name ?? "") === "cube";
  const clear = (p: Vec3) => isAir(knownBlock(p.offset(0, 1, 0))) && isAir(knownBlock(p.offset(0, 2, 0)));
  for (const d of AROUND) {
    const step = feet.plus(d);
    const rim = step.offset(0, 1, 0);
    if (!solid(step) || !solid(rim) || !planned(rim) || !clear(rim)) continue;
    if (/glass|bookshelf|snow_block/.test(knownBlock(rim)!.name)) continue;
    const next = AROUND.map((side) => rim.plus(side)).find((p) => solid(p) && planned(p) && clear(p));
    if (!next || isCommandCancelled()) continue;
    if (!(await breakBlock(rim)).ok || !clear(step) || isCommandCancelled()) return false;
    console.log(`Building: opened a step at ${rim} to get off the slab at ${feet}.`);
    const there = await walk(new pf.goals.GoalBlock(next.x, next.y + 1, next.z), { ...AS_IT_STANDS, canDig: false });
    return there.ok && bot.entity.position.y >= next.y + 1;
  }
  return false;
}

// A route all the way to the ground can depend on taking a pillar down
// from above. First find a way onto it without changing any blocks.
async function downItsScaffold(site: Site, house: House): Promise<boolean> {
  const feet = bot.entity.position.floored();
  const landings = ownScaffolds()
    .filter((p) => p.y >= site.y && p.y < feet.y && atHouse(site, house, p))
    .map((p) => new Vec3(p.x, p.y, p.z))
    .filter((p) => knownBlock(p)?.boundingBox === "block" && isAir(knownBlock(p.offset(0, 1, 0))) &&
      isAir(knownBlock(p.offset(0, 2, 0))) && !highOn(p) && !overWater(p) && !holdsBackLiquid(p))
    .map((p) => new pf.goals.GoalBlock(p.x, p.y + 1, p.z));
  if (!landings.length) return false;
  const goal = new pf.goals.GoalCompositeAny(landings);
  const rules = { ...AS_IT_STANDS, canDig: false };
  if (!(await pathing.withRules(rules, () => pathing.foundWayTo(goal))) || isCommandCancelled()) return false;
  const there = await walk(goal, rules);
  if (!there.ok || isCommandCancelled() || !bot.entity.onGround) return false;
  const start = bot.entity.position.floored();
  if (!landings.some((p) => p.x === start.x && p.y === start.y && p.z === start.z)) return false;
  const removed = await climbDownOwnPillar(() => !isCommandCancelled() && bot.entity.position.y >= site.y + 3 &&
    !overWater(bot.entity.position.floored().offset(0, -1, 0)));
  if (removed) console.log(`Building: took down ${removed} scaffolding blocks to get down from ${start}.`);
  return !isCommandCancelled() && bot.entity.position.y < feet.y;
}

/**
 * Up on its own furniture indoors, a lantern hung beside it at head height
 * shuts every step off (it stood on two barrels for good, and left out of the
 * house all it couldn't walk to). The lanterns of its plan right round it come
 * down; the building hangs them again. With none, the nearest piece of its
 * furniture (`furniture`) by it comes out and is left out: a smoker and the
 * stairs over a gap boxed it in. `out`: what's left out; `freed`: any came down.
 */
export async function unhemmed(site: Site, house: House, furniture: Set<string> = new Set()): Promise<{ freed: boolean; out: string[] }> {
  const feet = bot.entity.position.floored();
  const lanterns = [...house.cells]
    .filter(([, p]) => /lantern$/.test(p.block))
    .map(([k]) => worldOf(site, cellOf(k)))
    .filter((p) => Math.max(Math.abs(p.x - feet.x), Math.abs(p.z - feet.z)) === 1 && p.y >= feet.y && p.y <= feet.y + 2 && /lantern$/.test(knownBlock(p)?.name ?? ""));
  let down = 0;
  for (const p of lanterns) if ((await breakBlock(p, { allowWithoutHarvest: true })).ok) down++;
  if (down > 0) {
    console.log(`Building: shut in at ${feet} by my own lantern${down > 1 ? "s" : ""}; taken down, to hang again.`);
    return { freed: true, out: [] };
  }
  const near = [...furniture]
    .map((k) => ({ k, at: worldOf(site, cellOf(k)) }))
    .filter(({ k, at }) => house.cells.has(k) && Math.max(Math.abs(at.x - feet.x), Math.abs(at.z - feet.z)) <= 2 && at.y >= feet.y && at.y <= feet.y + 1 && knownBlock(at)?.boundingBox === "block")
    .sort((a, b) => a.at.distanceTo(feet) - b.at.distanceTo(feet));
  for (const { k, at } of near) {
    const name = knownBlock(at)?.name ?? "thing";
    if (!(await breakBlock(at, { allowWithoutHarvest: true })).ok) continue;
    console.log(`Building: shut in at ${feet} by my own furniture; took out the ${name} at ${at} and left it out.`);
    return { freed: true, out: [k] };
  }
  return { freed: false, out: [] };
}

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Down the house's ladder from the floor it stands on: up to the opening the
 * ladder comes up through, onto the ladder, and let go. A ladder lets it
 * down slowly, through every floor it passes, to its foot. False with no
 * ladder under its floor or no way to its opening.
 */
async function downItsLadder(site: Site, house: House): Promise<boolean> {
  const feet = bot.entity.position.floored();
  const rungs = [...house.cells].filter(([, p]) => p.block === "ladder").map(([k]) => worldOf(site, cellOf(k))).filter((p) => knownBlock(p)?.name === "ladder");
  const top = rungs.filter((p) => p.y === feet.y - 1).sort((a, b) => a.distanceTo(feet) - b.distanceTo(feet))[0];
  if (!top) return false;
  let foot = top.y;
  while (rungs.some((p) => p.x === top.x && p.z === top.z && p.y === foot - 1)) foot--;
  const there = await walk(new pf.goals.GoalNear(top.x, feet.y, top.z, 1), AS_IT_STANDS);
  if (!there.ok) return false;
  const from = bot.entity.position.y;
  const over = (): boolean => Math.floor(bot.entity.position.x) === top.x && Math.floor(bot.entity.position.z) === top.z;
  await lookAt(new Vec3(top.x + 0.5, bot.entity.position.y, top.z + 0.5));
  setControl("forward", true);
  for (const until = Date.now() + 3_000; Date.now() < until && !over(); ) await pause(20);
  setControl("forward", false);
  if (!over()) return false;
  console.log(`Building: down my ladder at ${top.x}, ${top.z}, from ${Math.round(from)} to ${foot}.`);
  for (const until = Date.now() + 30_000; Date.now() < until && bot.entity.position.y > foot + 0.2 && !isCommandCancelled(); ) await pause(50);
  return bot.entity.position.y < from - 1;
}
// A drop into a room: this far at most (a fall of 6 costs 3 health), with this much health
const MOST_DROP = 6;
const SAFE_TO_DROP = 12;

/** The floor below a roof piece, or an opening onto its own pillar from an earlier attempt. */
function roomUnder(p: Vec3): Vec3 | null {
  const roof = knownBlock(p);
  if ((!isAir(roof) && roof?.boundingBox !== "block") || knownBlock(p.offset(0, 1, 0))?.boundingBox !== "empty") return null;
  for (let d = 1; d <= MOST_DROP; d++) {
    const b = knownBlock(p.offset(0, -d, 0));
    if (!b || /water|lava/.test(b.name)) return null;
    if (b.boundingBox !== "block") continue;
    if (d <= 2 || (isAir(roof) && !isOwnScaffold(b.position, b.name))) return null;
    const surface = b.position.y + Math.max(0, ...b.shapes.map(shape => shape[4]));
    return bot.entity.position.y - surface <= MOST_DROP ? b.position : null;
  }
  return null;
}

// Replanning a climb can send it through the pillar it just built, then
// straight back up it. After one rebuild, look for another way up.
async function climbWithinReach(goal: WithinReach): Promise<ActionResult> {
  const placed = new Map<string, number>();
  const stop = on("scaffold:placed", (p) => {
    const k = key(p);
    placed.set(k, (placed.get(k) ?? 0) + 1);
  });
  try {
    return await placingOnly((p) => (placed.get(key(p)) ?? 0) < 2, () => walk(goal, CLIMBING));
  } finally {
    stop();
  }
}

/** Walks to where it can reach `target` (and `near`, what it clicks on), standing no lower than `low`, not in `clear` and not where `notIn` says. */
export async function within(low: number, target: Vec3, near: Vec3 = target, clear: Vec3[] = [], notIn?: (p: P3) => boolean, reach = REACH): Promise<ActionResult> {
  const goal = new WithinReach(target, near, clear, low, notIn, reach);
  // (where it stands now may do; its body has some width)
  const here = goal.isEnd(bot.entity.position.floored()) && !clear.some((c) => bodyIn(c));
  const there = here ? ok() : await climbWithinReach(goal);
  if (!there.ok || withinReach(near)) return there;
  if (isCommandCancelled()) return fail("aborted", "stopped");
  // The walk measures from the centre of a cell. At its edge the block
  // under a hole can still be too far to click. Try once from closer in.
  const closer = await climbWithinReach(new WithinReach(target, near, clear, low, notIn, REACH - 0.5));
  if (!closer.ok || withinReach(near)) return closer;
  return fail("out_of_reach", String(near));
}

function bodyIn(c: Vec3): boolean {
  const p = bot.entity.position;
  return p.x + 0.31 > c.x && p.x - 0.31 < c.x + 1 && p.z + 0.31 > c.z && p.z - 0.31 < c.z + 1 && p.y + 1.8 > c.y && p.y < c.y + 1;
}

/** Breaks the block at `p` from within reach, standing no lower than `low` (nor where `notIn` says); fine when it's gone already. */
export async function clearAt(p: Vec3, low: number, notIn?: (p: P3) => boolean): Promise<ActionResult> {
  const b = knownBlock(p);
  if (!b || isAir(b) || /^(water|lava)$/.test(b.name)) return ok();
  // A dig needs no room for a placement. Use the full reach before
  // building another pillar to remove a hanging scaffold.
  const there = await within(low, p, p, [], notIn, DIG_REACH);
  if (!there.ok) return there;
  if (unsafeDrop(p)) {
    const moved = await within(low, p, p, [p.offset(0, 1, 0)], notIn);
    if (!moved.ok) return moved;
    if (unsafeDrop(p)) return fail("refused", `removing the ${b.name} at ${p} would cause a fall`);
  }
  const broken = await breakBlock(p, { allowWithoutHarvest: true });
  return broken.ok ? ok() : broken;
}

/** True when this piece is in, the right way round. */
export const isInPlace = (site: Site, house: House, k: string): boolean => house.cells.has(k) && stateNow(site, k, house.cells.get(k)!) === "in";

/** Takes the block `was` out of a cell of the house; fine when it's something else by now. */
export async function takeOut(site: Site, k: string, was: string): Promise<ActionResult> {
  const p = worldOf(site, cellOf(k));
  return knownBlock(p)?.name === was ? clearAt(p, site.y + 1) : ok();
}

/** The item it has for a piece: any bed for a bed. */
export function itemCarried(piece: Piece): string | null {
  if (kindOf(piece.block) === "bed") return bot.inventory.items().find((i) => i.name.endsWith("_bed"))?.name ?? null;
  const item = itemOf(piece.block);
  return carried(item) > 0 ? item : null;
}

// Small flowers grow on the game's dirt blocks and on farmland.
const FLOWER_SOIL = new Set(["dirt", "grass_block", "podzol", "coarse_dirt", "mycelium", "rooted_dirt", "moss_block", "mud", "muddy_mangrove_roots", "farmland"]);

/** Puts one piece of the house in (it must carry it). Ok when it's in, the right way round. */
export async function putIn(site: Site, house: House, k: string): Promise<ActionResult> {
  const p = cellOf(k);
  const piece = house.cells.get(k)!;
  const target = worldOf(site, p);
  const isIn = (): boolean => stateNow(site, k, piece) === "in";
  if (isIn()) return ok();
  if (kindOf(piece.block) === "flower") {
    const below = knownBlock(target.offset(0, -1, 0));
    if (below && !FLOWER_SOIL.has(below.name)) return fail("no_support", `the ${piece.block} at ${target} can't grow on ${below.name}`);
  }
  // From on top of its floor, never from under it
  const low = site.y + 1;
  if (piece.block.startsWith("potted_") && knownBlock(target)?.name === "flower_pot") return potFlower(target, piece, low);
  const item = itemCarried(piece);
  if (!item) return fail("missing_items", `no ${itemOf(piece.block)}`, itemOf(piece.block));
  await toLevel(site, house, target);
  if (stateNow(site, k, piece) === "clear") {
    const cleared = await clearAt(target, low);
    if (!cleared.ok) return cleared;
  }
  const other = otherCell(p, piece);
  const fills = [target, ...(other ? [worldOf(site, other.cell)] : [])];
  for (const cell of fills) {
    const b = knownBlock(cell);
    if (b && !isReplaceable(b)) {
      if (!isNatural(b.name) && !isOwnScaffold(cell)) return fail("occupied", `${b.name} at ${cell}`);
      const cleared = await clearAt(cell, low);
      if (!cleared.ok) return cleared;
    }
  }
  let last: ActionResult = fail("no_support", `nothing to put the ${piece.block} at ${target} against yet`);
  for (const way of [...waysToPlace(piece), ...fallbackWays(piece)]) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    const near = worldOf(site, at(p, way.against));
    const support = knownBlock(near);
    if (!support || isReplaceable(support) || !holds(support.name)) continue;
    const there = await within(low, target, near, fills);
    if (!there.ok) {
      if (wasStopped(there)) return there;
      last = there;
      continue;
    }
    // A scaffold in place of a lamp post would take the torch down with it.
    const post = piece.block === "torch" && kindOf(house.cells.get(key(at(p, "down")))?.block ?? "") === "fence";
    if (post && !knownBlock(near)?.name.endsWith("_fence")) continue;
    const placed = isEntityPiece(piece.block) ? await putUp(piece.block, support, vec(way.against).scaled(-1)) : await placeBlockAt(item, target, { against: vec(way.against), exactly: true, half: way.half, look: way.look && vec(way.look) });
    if (isIn()) {
      await strip(target, piece);
      await openUp(target, piece);
      return ok();
    }
    if (piece.block.startsWith("potted_") && knownBlock(target)?.name === "flower_pot") return potFlower(target, piece, low);
    if (!placed.ok) {
      if (wasStopped(placed)) return placed;
      last = placed;
      continue;
    }
    // In, but the wrong way round: out again, and the next way
    const b = knownBlock(target);
    last = fail("refused", `the ${piece.block} at ${target} went in as ${b?.name} ${JSON.stringify(b?.getProperties() ?? {})}`);
    console.log(`Building: ${last.ok ? "" : last.detail}.`);
    const out = await clearAt(target, low);
    if (!out.ok) return out;
    await pickupNearbyItems(bot, 4);
    if (!itemCarried(piece)) return last;
  }
  return last;
}

/** Takes the bark off a log just put in for a stripped one, with the axe it carries: with none, or refused, the log stays as it is. */
async function strip(target: Vec3, piece: Piece): Promise<void> {
  const log = knownBlock(target);
  if (!isStripped(piece.block) || !log || log.name !== itemOf(piece.block)) return;
  const axe = bot.inventory.items().find((i) => catalog().toolKind(i.name) === "axe");
  if (!axe || !(await equipItem(axe.name, "hand")).ok) return;
  if ((await useBlock(log)).ok) await bot.waitForTicks(4);
}

/**
 * The logs of a house that were to be stripped and still have their bark
 * (put in from too far off to use an axe on, or with none on it then): gone
 * up to one at a time and stripped. How many it did.
 */
export async function stripLeft(site: Site, house: House, goOn: () => boolean = () => !isCommandCancelled()): Promise<number> {
  let done = 0;
  for (const [k, piece] of house.cells) {
    if (!goOn()) break;
    if (!isStripped(piece.block)) continue;
    const target = worldOf(site, cellOf(k));
    if (knownBlock(target)?.name !== itemOf(piece.block)) continue;
    const there = await within(site.y + 1, target);
    if (wasStopped(there)) break;
    if (!there.ok) continue;
    await strip(target, piece);
    if (knownBlock(target)?.name === piece.block) done++;
  }
  return done;
}

/** Opens a trapdoor just put in that's drawn open (a shutter, a planter's side): as well as it can, one that stays shut is still in. */
async function openUp(target: Vec3, piece: Piece): Promise<void> {
  const b = knownBlock(target);
  if (!piece.open || !b || b.name !== piece.block || b.getProperties()["open"] === true) return;
  if ((await useBlock(b)).ok) await bot.waitForTicks(4);
}

/** Puts the flower in its pot. */
async function potFlower(target: Vec3, piece: Piece, low: number): Promise<ActionResult> {
  const flower = flowerOf(piece.block)!;
  if (carried(flower) === 0) return fail("missing_items", `no ${flower}`, flower);
  const there = await within(low, target);
  if (!there.ok) return there;
  const held = await equipItem(flower, "hand");
  const pot = knownBlock(target);
  if (!held.ok || !pot) return held.ok ? fail("unknown_block", `${target} isn't loaded`) : held;
  const used = await useBlock(pot);
  if (!used.ok) return used;
  await bot.waitForTicks(4);
  return knownBlock(target)?.name === piece.block ? ok() : fail("refused", `the ${flower} didn't go in its pot`);
}

// --- The ground --------------------------------------------------------------------

// Room round the house to walk and build in, and how high
const MARGIN = 1;
const MARGIN_HEIGHT = 3;
// The deepest its ground is filled up under it
export const MAX_FILL = 4;

/**
 * What's to be done to the ground for a house, all of it before its first
 * layer: everything over its floor emptied (top down, where its blocks go
 * too), the top of the ground taken where its floor goes, and what's
 * missing under it filled (bottom up). Pure over the blocks:
 * `solid`, something to stand on; `clears`, something in the way that may go
 * (never what someone built, nor what's in of the house).
 */
export function groundWork(house: House, solid: (p: P3) => boolean, clears: (p: P3) => boolean): { empty: P3[]; fill: P3[] } {
  const empty: P3[] = [];
  const fill: P3[] = [];
  for (let x = -MARGIN; x < house.width + MARGIN; x++)
    for (let z = -MARGIN; z < house.depth + MARGIN; z++) {
      const inside = x >= 0 && z >= 0 && x < house.width && z < house.depth;
      const floor = inside && house.cells.has(key({ x, y: 0, z }));
      for (let y = floor ? 0 : 1; y < (inside ? house.height : MARGIN_HEIGHT + 1); y++) {
        const p = { x, y, z };
        if (clears(p)) empty.push(p);
      }
      // Under its floor, and the floor itself where the ground is to stay
      const top = floor ? -1 : 0;
      const column: P3[] = [];
      for (let y = top; y > top - MAX_FILL && !solid({ x, y, z }); y--) column.push({ x, y, z });
      fill.push(...column.reverse());
    }
  empty.sort((a, b) => b.y - a.y);
  fill.sort((a, b) => a.y - b.y);
  return { empty, fill };
}

// What grows back on its own where it was cut
const REGROWS = /^(vine|glow_lichen|cave_vines|cave_vines_plant|weeping_vines|weeping_vines_plant|twisting_vines|twisting_vines_plant)$/;
// What's under a house, where nobody sees it
const FILLERS = ["cobblestone", "cobbled_deepslate", "dirt"];
const PICK_UP_EVERY = 24;

/**
 * The ground work left (see groundWork); null when some of it is out of
 * sight. `mending`: only what an explosion took from under its floor.
 */
export function groundLeft(site: Site, house: House, mending = false): { empty: P3[]; fill: P3[] } | null {
  // (grass over its soil is that soil)
  const isThere = (p: P3, name: string): boolean => {
    const piece = house.cells.get(key(p));
    return piece !== undefined && (name === piece.block || stateNow(site, key(p), piece) === "in");
  };
  let unseen = false;
  const look = (p: P3): Block | null => {
    const b = knownBlock(worldOf(site, p));
    if (!b) unseen = true;
    return b;
  };
  const work = groundWork(
    house,
    (p) => look(p)?.boundingBox === "block" && !/_leaves$/.test(look(p)!.name),
    (p) => {
      const b = look(p);
      if (b === null || isAir(b) || /^(water|lava)$/.test(b.name) || isThere(p, b.name) || isTheirs(worldOf(site, p))) return false;
      // (its scaffolding where a block goes comes out when that goes in)
      if (isOwnScaffold(worldOf(site, p))) return !house.cells.has(key(p));
      // Vines are left as they are: they're fine there, they grow back (it
      // went back for one or two on the tree by its site, shift after shift),
      // and a block goes in where one hangs
      if (REGROWS.test(b.name)) return false;
      // (and what's left of the trees felled on its plot: the branches of a
      // big oak stayed up in the air where its walls go)
      // (and its own light where its house goes: put up again round it once it stands)
      if (b.name === "torch" && onLightGrid(worldOf(site, p))) return true;
      return PLANT.test(b.name) || GROWTH.test(b.name) || isNatural(b.name) || /_log$/.test(b.name);
    }
  );
  if (unseen) return null;
  return mending ? { empty: [], fill: work.fill.filter((p) => p.y < 0 && house.cells.has(key({ x: p.x, y: 0, z: p.z })) && isBlasted(worldOf(site, p))) } : work;
}

/** Makes the ground ready until it's done or `goOn` says stop. How many blocks it moved. */
export async function makeGround(site: Site, house: House, goOn: () => boolean, mending = false): Promise<number> {
  const work = groundLeft(site, house, mending);
  if (!work) return 0;
  let moved = 0;
  // Spots it can't get to now are left for the next go
  const near = (cells: P3[]): P3[] => {
    // Level by level, each on to its nearest
    const out: P3[] = [];
    const left = [...cells];
    let last: P3 = { x: 0, y: 0, z: 0 };
    while (left.length > 0) {
      const y = left[0]!.y;
      let best = 0;
      for (let i = 0; i < left.length && left[i]!.y === y; i++)
        if (Math.abs(left[i]!.x - last.x) + Math.abs(left[i]!.z - last.z) < Math.abs(left[best]!.x - last.x) + Math.abs(left[best]!.z - last.z)) best = i;
      last = left.splice(best, 1)[0]!;
      out.push(last);
    }
    return out;
  };
  for (const p of near(work.empty)) {
    if (!goOn()) return moved;
    await toLevel(site, house, worldOf(site, p));
    // (all of it is kept, to build with)
    if ((await clearAt(worldOf(site, p), site.y - LOWER)).ok && ++moved % PICK_UP_EVERY === 0) await pickupNearbyItems(bot, 8);
  }
  if (moved > 0) await pickupNearbyItems(bot, 12);
  for (const p of near(work.fill)) {
    if (!goOn()) return moved;
    const target = worldOf(site, p);
    // Where it shows (round it, and in its garden), the ground there is round
    // here; anything else only where there's none of that, or nobody sees it
    const inside = p.x >= 0 && p.z >= 0 && p.x < house.width && p.z < house.depth;
    const local = inside && p.y < 0 ? [] : fillersFor(groundRound({ x: target.x, y: site.y, z: target.z }));
    const item = [...local, ...(local.length > 0 ? ["dirt"] : []), ...FILLERS].find((n) => carried(n) > 0);
    if (!item) return moved;
    // A low spot can be in reach while the block under it is too far to click.
    const under = target.offset(0, -1, 0);
    const support = knownBlock(under)?.boundingBox === "block" ? under : target;
    const there = await within(target.y, target, support, [target]);
    if (!goOn() || isTheirs(target)) continue;
    if (!there.ok) {
      console.log(`Building: no way to fill ${target}: ${describeFailure(there)}.`);
      continue;
    }
    // Where the plan leaves the ground showing, clearing starts one block
    // above it. A torch has no collision box but still blocks the fill.
    const block = knownBlock(target);
    if (block?.name === "wall_torch") continue;
    if (block?.name === "torch") {
      if (mending || !onLightGrid(target)) continue;
      if (!(await breakBlock(target, { allowWithoutHarvest: true })).ok || !goOn()) continue;
    }
    const placed = await placeBlockAt(item, target);
    if (placed.ok) moved++;
    else console.log(`Building: ${item} not placed at ${target}: ${describeFailure(placed)}.`);
  }
  return moved;
}

// --- Its scaffolding -----------------------------------------------------------------

// How far round the house its scaffolding may stand
const SCAFFOLD_ROUND = 8;
const CLEAR_PASSES = 4;

/**
 * Takes down the scaffolding in and round a house, the highest first. What
 * can't be reached otherwise (under a high roof) it climbs up to on a
 * pillar, which goes as it comes down: pass after pass, until none is left
 * or a pass takes nothing down. How many are left.
 */
export async function clearScaffolding(site: Site, house: House, goOn: () => boolean): Promise<number> {
  const mine = (): P3[] =>
    ownScaffolds().filter(
      (s) =>
        s.x >= site.x - SCAFFOLD_ROUND && s.x < site.x + house.width + SCAFFOLD_ROUND &&
        s.z >= site.z - SCAFFOLD_ROUND && s.z < site.z + house.depth + SCAFFOLD_ROUND &&
        s.y >= site.y - MAX_FILL && s.y <= site.y + house.height + SCAFFOLD_ROUND
    );
  for (let pass = 0; pass < CLEAR_PASSES && mine().length > 0 && goOn(); pass++) {
    let down = 0;
    for (const s of mine()) {
      if (!goOn()) return mine().length;
      const p = new Vec3(s.x, s.y, s.z);
      if (!isOwnScaffold(p)) continue;
      // (not the one it stands on: that goes when it climbs down)
      if (p.equals(bot.entity.position.floored().offset(0, -1, 0))) continue;
      await toLevel(site, house, p);
      if ((await clearAt(p, Math.min(p.y, site.y - LOWER))).ok) down++;
    }
    down += await takeDownScaffolding();
    if (down === 0) break;
  }
  return mine().length;
}
