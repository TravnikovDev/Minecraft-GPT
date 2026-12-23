// Path: src/building/tidy.ts
// Tidying up after its work: a furnace or a crafting table it put down by a
// house to build it, and its scaffolding all round its home, however high
// it stands. A furnace is only taken once everything in it is out.

import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { isCommandCancelled } from "../core/commandContext";
import { closeWindow, openFurnaceAt, takeFromFurnace } from "../core/containers";
import { isTheirs } from "../core/changes";
import { forbiddenAt } from "../core/forbidden";
import { inOwnPassage, isProtected } from "../core/movements";
import { overGround } from "../core/overGround";
import { breakBlock, goTo, knownBlock } from "../core/primitives";
import { describeFailure, wasStopped } from "../core/result";
import { besideADoor, hangingPiece, isOwnScaffold, ownScaffolds, scaffoldBlocked, scaffoldByLiquid, scaffoldOverWater, strands } from "../core/scaffold";
import { inACave, openSky } from "../core/underRock";
import { currentDimension } from "../actions/perception";
import { pickupNearbyItems } from "../actions/pickup";
import { buriedScaffold, holdsBackLiquid, onACliff, overWater, reachHanging, takeDownScaffolding } from "../actions/scaffolding";
import { getPlaces } from "../managers/persistenceManager";
import { shelter } from "../skills/capabilities";
import { clearAt } from "./construct";
import type { Box } from "./lights";
import type { P3 } from "./pieces";

// How far round a house what it left is looked for, and up or down
const ROUND = 10;
const UP_OR_DOWN = 6;

const inBox = (h: Box, p: P3, round = 0): boolean => p.x >= h.x - round && p.x < h.x + h.width + round && p.z >= h.z - round && p.z < h.z + h.depth + round;

/** Takes all of a furnace's things out. True once it's empty. */
async function emptied(at: Vec3): Promise<boolean> {
  const block = knownBlock(at);
  const opened = block && (await openFurnaceAt(block));
  if (!block || !opened?.ok) return false;
  const window = opened.value;
  try {
    await takeFromFurnace(window, "output", "taking out what's done");
    await takeFromFurnace(window, "input", "taking out what's waiting");
    await takeFromFurnace(window, "fuel", "taking out its fuel");
    if (window.outputItem() || window.inputItem() || window.fuelItem()) return false;
  } finally {
    closeWindow(window);
  }
  (await import("../actions/furnaces")).noteOvenLeft(block, "", 0);
  return true;
}

/** Takes away the furnaces and its own crafting tables left outside a house it built. How many. */
export async function takeLeftOvers(h: Box, goOn: () => boolean): Promise<number> {
  const by = (p: P3): boolean => inBox(h, p, ROUND) && !inBox(h, p) && Math.abs(p.y - h.y) <= UP_OR_DOWN && !isProtected(p) && !isTheirs(p) && forbiddenAt(new Vec3(p.x, p.y, p.z)) === null && openSky(p);
  // A nearby furnace alone doesn't say who built it.
  const left = [...getPlaces("furnace"), ...getPlaces("crafting_table")];
  let taken = 0;
  for (const piece of left) {
    if ((piece.dimension ?? currentDimension()) !== currentDimension() || !by(piece)) continue;
    const at = new Vec3(piece.x, piece.y, piece.z);
    if (knownBlock(at)?.name !== piece.kind) continue;
    if (!goOn()) break;
    const there = await overGround(() => goTo(new pf.goals.GoalNear(at.x, at.y, at.z, 2)));
    if (wasStopped(there)) break;
    if (!there.ok || (knownBlock(at)?.name === "furnace" && !(await emptied(at)))) continue;
    if (goOn() && by(at) && knownBlock(at)?.name === piece.kind && (await breakBlock(at)).ok) taken++;
    await overGround(() => pickupNearbyItems(bot, 4));
  }
  if (taken > 0) console.log(`Tidying up: took away ${taken} thing${taken === 1 ? "" : "s"} I left by the house at ${h.x}, ${h.z}.`);
  return taken;
}

// How far round its home its scaffolding is seen to, and how far under its
// home's level (further down is its mine's business)
const HOME_ROUND = 72;
const UNDER_HOME = 2;
// It stands no lower than this under a block to take it down
const REACH_DOWN = 24;
const NEAR_IT = 4;
const MOST_FAILED = 4;
// What it couldn't get to, left alone until it joins again
const notNow = new Set<string>();
const key = (p: P3): string => `${p.x},${p.y},${p.z}`;

/** Its scaffolding round its home, the highest first; null without a home, or with that out of sight. */
async function scaffoldsHome(): Promise<P3[] | null> {
  const home = shelter();
  if (!home || currentDimension() !== "overworld" || !knownBlock(new Vec3(home.x, home.y, home.z))) return null;
  const near = ownScaffolds().filter((s) => Math.hypot(s.x - home.x, s.z - home.z) <= HOME_ROUND && s.y >= home.y - UNDER_HOME && !inOwnPassage(s) && !notNow.has(key(s)) && knownBlock(new Vec3(s.x, s.y, s.z)) !== null);
  return surfaceScaffolds(near);
}

/** Surface cleanup targets, yielding between groups of terrain checks. */
async function surfaceScaffolds(all: P3[], afterVisit = false): Promise<P3[]> {
  const { breathe } = await import("../core/chunks");
  const out: P3[] = [];
  for (let i = 0; i < all.length; i++) {
    if (i % DROP_TESTS_A_TURN === DROP_TESTS_A_TURN - 1) await breathe();
    const s = all[i]!;
    const unsafe = unsafeToTake(s);
    // A walkway can have its only free end by a cliff. The middle looks
    // safe but taking it down would leave the end hanging.
    if ((afterVisit || scaffoldBlocked(s)) && knownBlock(new Vec3(s.x, s.y, s.z))) {
      if (scaffoldBlocked(s, unsafe || strands(s))) continue;
    }
    if (!unsafe) out.push(s);
  }
  return out;
}
const DROP_TESTS_A_TURN = 16;

// Further off (where it cut wood, on its trips): how far under its home's
// level still counts as up on the ground, and how many places a turn goes to
const FAR_UNDER = 12;
const FAR_PLACES = 10;
const PLACE = 24;

// Testing for cliffs around hundreds of blocks can take seconds. When
// counting chores, use the last check and only revisit known wet blocks.
const TERRAIN_KEPT_MS = 30 * 60_000;
const terrain = new Map<string, { skip: boolean; at: number }>();
function unsafeToTake(s: P3, quick = false): boolean {
  if (scaffoldBlocked(s) && !knownBlock(new Vec3(s.x, s.y, s.z))) return true;
  if ((!quick || scaffoldByLiquid(s)) && holdsBackLiquid(s)) return true;
  const k = key(s);
  const known = terrain.get(k);
  if (known && Date.now() - known.at < TERRAIN_KEPT_MS) return known.skip;
  // Unknown ground looks like a cliff. Check it once the land is in sight.
  const wet = scaffoldOverWater(s);
  if (quick && !wet) return false;
  const at = new Vec3(s.x, s.y, s.z);
  if (!knownBlock(at)) return wet;
  const aboveWater = scaffoldOverWater(s, overWater(at));
  if (quick) return aboveWater;
  // A walk over the ground ends on the roof of a cave. What it left
  // down there can still come down when it works inside the cave.
  const skip = aboveWater || buriedScaffold(s) || onACliff(s) || inACave(new Vec3(s.x, s.y + 1, s.z));
  terrain.set(k, { skip, at: Date.now() });
  return skip;
}

/** All its scaffolding up on the ground, round its home and further off, by its record alone (most of it is out of sight). */
async function scaffoldsFar(): Promise<P3[]> {
  const home = shelter();
  if (!home || currentDimension() !== "overworld") return [];
  const up = ownScaffolds().filter((s) => s.y >= home.y - FAR_UNDER && !inOwnPassage(s) && !notNow.has(key(s)));
  return surfaceScaffolds(up);
}

/** How many blocks of its scaffolding are up, round its home and further off (null: it can't see its home's from here). */
export const scaffoldsLeft = (): number | null => {
  // (by quick checks only: the cliff test over hundreds of blocks, here
  // every time its chores were looked at, froze it till the server dropped
  // it; what's by a drop is set aside as it goes to them)
  const home = shelter();
  if (!home || currentDimension() !== "overworld" || !knownBlock(new Vec3(home.x, home.y, home.z))) return null;
  return ownScaffolds().filter((s) => s.y >= home.y - FAR_UNDER && !inOwnPassage(s) && !notNow.has(key(s)) && !unsafeToTake(s, true)).length;
};

/** Goes to the places further off where its scaffolding still stands (those `which` allows), the nearest first, and takes it down there. How many blocks. */
async function tidyFarScaffolds(goOn: () => boolean, which: (s: P3) => boolean): Promise<number> {
  const { goToKnown } = await import("../actions/goToKnown");
  // A walk can put back the very steps the previous stop took down.
  // Keep those on record without sending the bot back across the hill.
  const pending = new Set(ownScaffolds().filter(which).map(key));
  const targets = async () => (await scaffoldsFar()).filter((p) => pending.has(key(p)));
  let gone = 0;
  for (let place = 0; place < FAR_PLACES && goOn(); place++) {
    const me = bot.entity.position;
    const left = await targets();
    if (left.length === 0) break;
    const s = left.reduce((a, b) => (Math.hypot(b.x - me.x, b.z - me.z) < Math.hypot(a.x - me.x, a.z - me.z) ? b : a));
    const here = (p: P3): boolean => Math.hypot(p.x - s.x, p.z - s.z) <= PLACE;
    // (to the foot of its column: the ground there)
    const foot = left.filter((p) => p.x === s.x && p.z === s.z).reduce((a, b) => (b.y < a.y ? b : a));
    const there = await goToKnown(new Vec3(foot.x, foot.y, foot.z), false, false, "surface");
    if (wasStopped(there)) break;
    // (held back for now, by night or hurt: another day)
    if (!there.ok && there.reason === "refused") break;
    // The first view of the ground can rule out the whole visit before
    // any digging. Remember the hazards here too, while still in sight.
    if (unsafeToTake(foot)) {
      await surfaceScaffolds(ownScaffolds().filter(here), true);
      continue;
    }
    // (that only brings it within sight, up to 48 off, which counted as "couldn't get there": the rest on foot)
    if (there.ok && Math.hypot(foot.x - bot.entity.position.x, foot.z - bot.entity.position.z) > 2 * NEAR_IT) {
      const { onTheLand } = await import("../actions/movement");
      const closer = await overGround(() => goTo(onTheLand(foot.x, foot.z, NEAR_IT)));
      if (wasStopped(closer)) break;
    }
    // (counted from what stands there: land that has just loaded drops some from the list that never came down)
    const before = ownScaffolds().filter((p) => here(p) && pending.has(key(p)));
    const from = bot.entity.position.clone();
    const reached = Math.hypot(foot.x - from.x, foot.z - from.z) <= PLACE;
    if (reached) await overGround(() => takeDownScaffolding(true, goOn, true));
    await overGround(() => pickupNearbyItems(bot, 12));
    let down = 0;
    for (const p of before) {
      if (isOwnScaffold(p)) continue;
      pending.delete(key(p));
      down++;
    }
    gone += down;
    const why = reached ? "" : `, couldn't get there (${there.ok ? "still too far off" : describeFailure(there)})`;
    console.log(`Scaffolding at (${s.x}, ${s.y}, ${s.z}): ${down} of ${before.length} blocks down${why}.`);
    // What it couldn't get down there waits till it joins again (not what it was only called away from,
    // nor what was too far from where it stood to be tried: that's a place of its own)
    const tried = (p: P3): boolean => !reached || (p.x === s.x && p.z === s.z) || from.distanceTo(new Vec3(p.x + 0.5, p.y + 0.5, p.z + 0.5)) <= PLACE;
    // Check the ground even for pieces already tried, while the water below is visible.
    if (goOn()) {
      const remaining = ownScaffolds().filter(here);
      const safe = new Set((await surfaceScaffolds(remaining, reached)).map(key));
      for (const p of remaining) if (pending.has(key(p)) && (tried(p) || !safe.has(key(p)))) notNow.add(key(p));
    }
  }
  if (gone > 0) console.log(`Tidying up: ${gone} more blocks of my scaffolding are down, place by place; ${(await targets()).length} still eligible this turn.`);
  return gone;
}

/** What stands by a house: what building it left there. */
export const byHouse = (h: Box): ((s: P3) => boolean) => (s) => inBox(h, s, PLACE);

/**
 * Takes its scaffolding round its home down, the nearest first: what's out of
 * reach from the ground by a pillar, which goes as it comes down. Then place by
 * place where `further` allows: all it left about the land, by default. How many.
 */
export async function tidyScaffolds(goOn: () => boolean = () => !isCommandCancelled(), further: (s: P3) => boolean = () => true): Promise<number> {
  const nearby = async (): Promise<P3[]> => ((await scaffoldsHome()) ?? []).filter(further);
  const before = await nearby();
  let failed = 0;
  for (let left = await nearby(); left.length > 0 && failed < MOST_FAILED && goOn(); left = await nearby()) {
    const me = bot.entity.position;
    // (what stands in a doorway first: it shuts a way)
    const far = (s: P3): number => Math.hypot(s.x - me.x, s.z - me.z) - s.y / 100 - (besideADoor(s) ? 1000 : 0);
    // (never one more of it stands on: that would hang in the air)
    const free = left.filter((c) => !strands(c));
    if (free.length === 0) break;
    const s = free.reduce((a, b) => (far(b) < far(a) ? b : a));
    const at = new Vec3(s.x, s.y, s.z);
    if (Math.hypot(s.x - me.x, s.z - me.z) > 2 * NEAR_IT) {
      // (on the land: a goal with no height ends in a cave under the spot)
      const { onTheLand } = await import("../actions/movement");
      const there = await overGround(() => goTo(onTheLand(s.x, s.z, NEAR_IT)));
      if (wasStopped(there)) break;
    }
    // Hanging in the air already: up to it from the ground under it
    const hanging = hangingPiece(s);
    if (hanging) await overGround(() => reachHanging(hanging, goOn));
    else {
      const down = await clearAt(at, s.y - REACH_DOWN);
      if (wasStopped(down)) break;
    }
    if (!goOn()) break;
    // (its own pillar, and what else is in reach)
    await takeDownScaffolding();
    if (isOwnScaffold(at)) {
      notNow.add(key(s));
      failed++;
    } else failed = 0;
  }
  await overGround(() => pickupNearbyItems(bot, 12));
  // Setting a block aside for later doesn't take it down.
  const gone = before.filter((p) => !isOwnScaffold(p)).length;
  if (gone > 0) console.log(`Tidying up: ${gone} blocks of my scaffolding round home are down, ${before.length - gone} left.`);
  // Then place after place, the nearest first, round its home as well: there it takes down all that
  // stands, a pillar too tall to reach by one of its own beside it (the way that works after a tree)
  return gone + (goOn() ? await tidyFarScaffolds(goOn, further) : 0);
}

/** A new connection: all of it gets another try. */
export function resetTidy(): void {
  notNow.clear();
  terrain.clear();
}
