// Path: src/skills/square.ts
// Its village's gathering square: 7 by 7 on level ground near its shelter,
// paved like its roads (a dirt path worn into the ground), a campfire in its
// middle, made from 5 game days after its shelter. Once it owns a bell (a
// bell can't be crafted: bought from a villager, or a village's), the bell
// goes up on it beside the campfire. Kept as a "square" place: its roads join
// it, nothing else is built on it, and it's protected from its walks.

import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { isCommandCancelled } from "../core/commandContext";
import { protectCells } from "../core/movements";
import { report } from "../core/narrator";
import { carried, goTo, knownBlock } from "../core/primitives";
import { fail, ok, type ActionResult } from "../core/result";
import { loadChests } from "../core/session";
import { addPlace, getPlaces, type Place } from "../managers/persistenceManager";
import { currentDimension } from "../actions/perception";

// Its size, how long after its shelter it's made, how far from its
// shelter's door it may be, and a game day in real time
export const SQUARE_SIDE = 7;
const AFTER_DAYS = 5;
const RANGE = 24;
const GAME_DAY_MS = 20 * 60 * 1000;
// How much more a block further off counts than a block of ground to level: near its shelter first
const NEAR_FIRST = 4;
// What it carries to pave it with (dirt, under the worn path) and to light it (a campfire)
const DIRT = 24;

/** Its square here, if it has one. */
export const theSquare = (): Place | undefined => getPlaces("square").find((p) => p.dimension === currentDimension());

/** Its square's middle (where the campfire stands, a block over its paving). */
const middleOf = (s: Place): Vec3 => new Vec3(s.x + Math.floor(SQUARE_SIDE / 2), s.y, s.z + Math.floor(SQUARE_SIDE / 2));

/** True when its square is due: none yet, and its shelter stands 5 game days. */
function squareDue(): boolean {
  if (theSquare()) return false;
  const shelter = getPlaces("basement").find((p) => p.dimension === "overworld");
  return shelter !== undefined && Date.now() - shelter.at >= AFTER_DAYS * GAME_DAY_MS;
}

/** Work left on its square: making it, or putting up its bell (1 or 0). */
export function squareLeft(): number {
  if (squareDue()) return 1;
  const s = theSquare();
  if (s && s.details?.["built"] !== true) return 1;
  // (a bell is looked for once its square stands; see bellToPut)
  return s && s.details?.["built"] === true && s.details?.["bell"] !== true && bellOwned() ? 1 : 0;
}

/** Whether it owns a bell, from its memory alone (its bag and chests). */
const bellOwned = (): boolean => carried("bell") > 0 || loadChests().some((c) => (c.contents?.["bell"] ?? 0) > 0);

/** Its square's cells, kept from its walks and from anything built (its paving and two over it). */
export function protectSquare(): void {
  const s = theSquare();
  // (only once it's made: kept before, it couldn't be paved)
  if (!s || s.details?.["built"] !== true) return;
  const cells: Array<{ x: number; y: number; z: number }> = [];
  for (let dx = 0; dx < SQUARE_SIDE; dx++) for (let dz = 0; dz < SQUARE_SIDE; dz++) cells.push({ x: s.x + dx, y: s.y, z: s.z + dz });
  const m = middleOf(s);
  cells.push({ x: m.x, y: m.y + 1, z: m.z });
  protectCells(cells, "square");
}

// How far off a cell it paves one
const REACH = 3.5;

// What its roads are paved with
const PATHS = /^(dirt_path|coarse_dirt)$/;

/** The chore: its square picked and made, or its bell put up. */
export async function buildSquare(): Promise<ActionResult> {
  if (squareDue()) {
    const picked = await pickSquare();
    if (!picked.ok) return picked;
  }
  const s = theSquare();
  if (!s) return fail("not_found", "no square");
  if (s.details?.["built"] !== true) return makeSquare(s);
  if (s.details?.["bell"] !== true && bellOwned()) return putUpBell(s);
  return ok();
}

/** Level ground for its square near its shelter's door, the nearest first. */
async function pickSquare(): Promise<ActionResult> {
  const { bestSite, homeCentre, liveGround } = await import("../building/site");
  const centre = await homeCentre();
  if (!centre) return fail("not_found", "I can't see my shelter from here");
  // (its own paths count as ground here: the square is paved as one, where its roads meet)
  // (the ring of a block round a house's plot isn't wanted: the square is
  // its inner part and that ring together, all of it level)
  const inner = bestSite(SQUARE_SIDE - 2, SQUARE_SIDE - 2, centre, RANGE, liveGround(centre, PATHS), NEAR_FIRST);
  if (!inner) return fail("not_found", "no level ground for a square near my shelter");
  const site = { x: inner.x - 1, y: inner.y, z: inner.z - 1 };
  await addPlace({ kind: "square", name: "the square", x: site.x, y: site.y, z: site.z, details: { built: false } });
  report(`I'm making a square by my shelter, a place to gather, at ${site.x}, ${site.y}, ${site.z}.`);
  return ok();
}

/** Paves its square, a worn dirt path, and puts a campfire in its middle. */
async function makeSquare(s: Place): Promise<ActionResult> {
  const { fromMyChests } = await import("./tripGear");
  const { craftNow } = await import("../actions/craftPlanner");
  const { paveGraded, paveSkips } = await import("./roads");
  const { placeBlockResult } = await import("../actions/blockPlacing");
  if (carried("dirt") < DIRT) await fromMyChests("dirt", DIRT - carried("dirt"));
  if (carried("campfire") === 0) {
    // (3 sticks, coal or charcoal, and 3 logs of any wood)
    const { takeItems } = await import("../actions/storage");
    if (carried("coal") + carried("charcoal") === 0 && (await fromMyChests("coal", 1)) === 0) await fromMyChests("charcoal", 1);
    if (carried("stick") < 3) await fromMyChests("stick", 3 - carried("stick"));
    await takeItems([{ name: "logs", count: 3 }], true);
    await craftNow("campfire", 1);
  }
  const m = middleOf(s);
  // Its middle first, then each cell from in reach of it
  const there = await goTo(new pf.goals.GoalNear(m.x, m.y + 1, m.z, 1));
  if (!there.ok) return there;
  let left = 0;
  paveSkips();
  for (let dx = 0; dx < SQUARE_SIDE && !isCommandCancelled(); dx++)
    for (let dz = 0; dz < SQUARE_SIDE && !isCommandCancelled(); dz++) {
      const x = s.x + dx;
      const z = s.z + dz;
      // (the campfire's own cell: a path turns to dirt under it anyway)
      if (x === m.x && z === m.z && knownBlock(new Vec3(x, s.y + 1, z))?.name === "campfire") continue;
      // (in reach of it first: from near its middle the far side wasn't, and stayed grass)
      if (bot.entity.position.distanceTo(new Vec3(x + 0.5, s.y + 1, z + 0.5)) > REACH) await goTo(new pf.goals.GoalNear(x, s.y + 1, z, 2));
      if (!(await paveGraded(x, z, s.y, "dirt_path"))) left++;
    }
  const skips = paveSkips();
  if (skips.length > 0) console.log(`Square: ${skips.length} cells not paved: ${skips.slice(0, 8).join("; ")}.`);
  if (isCommandCancelled()) return fail("aborted", "stopped");
  // The campfire in its middle, on its paving (off that cell first)
  const fire = new Vec3(m.x, m.y + 1, m.z);
  if (knownBlock(fire)?.name !== "campfire") {
    if (carried("campfire") === 0) return fail("missing_items", "no campfire for my square (coal, sticks and logs make one)");
    await goTo(new pf.goals.GoalNear(m.x + 2, m.y + 1, m.z, 0));
    const put = await placeBlockResult("campfire", fire.x, fire.y, fire.z);
    if (!put.ok) return put;
  }
  await addPlace({ ...s, details: { ...s.details, built: left === 0 } });
  protectSquare();
  report(left === 0 ? `My square is made: ${SQUARE_SIDE} by ${SQUARE_SIDE}, with a campfire in the middle, a place to gather.` : `My square has its campfire; ${left} of its cells are still to pave.`);
  return ok();
}

/** Its bell up on its square, beside the campfire. */
async function putUpBell(s: Place): Promise<ActionResult> {
  const { fromMyChests } = await import("./tripGear");
  const { placeBlockResult } = await import("../actions/blockPlacing");
  if (carried("bell") === 0) await fromMyChests("bell", 1);
  if (carried("bell") === 0) return fail("missing_items", "no bell");
  const m = middleOf(s);
  const at = new Vec3(m.x, m.y + 1, m.z - 2);
  const there = await goTo(new pf.goals.GoalNear(at.x, at.y, at.z + 3, 1));
  if (!there.ok) return there;
  const put = await placeBlockResult("bell", at.x, at.y, at.z);
  if (!put.ok) return put;
  await addPlace({ ...s, details: { ...s.details, bell: true } });
  report("My square has its bell now, by the campfire.");
  return ok();
}

/** Where its roads come to its square: the middle of its side nearest its shelter's door, a step off it. Null with none. */
export function squareEntrance(door: { x: number; z: number } | null): { x: number; y: number; z: number } | null {
  const s = theSquare();
  if (!s || s.details?.["built"] !== true) return null;
  const m = middleOf(s);
  const half = Math.floor(SQUARE_SIDE / 2) + 1;
  const sides = [
    { x: m.x, z: m.z - half },
    { x: m.x, z: m.z + half },
    { x: m.x - half, z: m.z },
    { x: m.x + half, z: m.z },
  ];
  const near = door ? sides.sort((a, b) => Math.hypot(a.x - door.x, a.z - door.z) - Math.hypot(b.x - door.x, b.z - door.z))[0]! : sides[0]!;
  return { x: near.x, y: s.y + 1, z: near.z };
}
