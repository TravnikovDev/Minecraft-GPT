// Path: src/skills/square.ts
// Its village's gathering square: a disc 9 across, in the middle of its
// buildings (their middle, on level ground nearest it), paved like its roads
// (a dirt path worn into the ground), made once it has a few buildings and its
// shelter has stood 5 game days. The architect is asked, once, what stands on
// it (seats, lamp posts, planters, a ring round the fire), the campfire goes
// in its middle and, once it owns a bell, the bell beside it. Kept as a
// "square" place: its roads join it, nothing else is built on it, and it's
// protected from its walks. A square from before (7 by 7, between its fields)
// is given up: its campfire taken up for the new one.

import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { isCommandCancelled } from "../core/commandContext";
import { protectCells } from "../core/movements";
import { report } from "../core/narrator";
import { carried, goTo, knownBlock } from "../core/primitives";
import { fail, ok, type ActionResult } from "../core/result";
import { loadChests } from "../core/session";
import { addPlace, forgetPlaces, getMemory, getPlaces, type Place } from "../managers/persistenceManager";
import { currentDimension } from "../actions/perception";
import { overBudget, buildingPaced } from "../planner/cost";
import { gameDay } from "../planner/diary";

// Its size (a disc 9 across), how many buildings it waits for, how long
// after its shelter it's made, how far from their middle it may be, and a
// game day in real time
export const SQUARE_SIDE = 9;
const RADIUS = 4.5;
const HEIGHT = 5;
const MIN_BUILDINGS = 3;
const AFTER_DAYS = 5;
// Keep the fire within a short walk of the middle, even on uneven ground.
const CENTRE_RADIUS = 18;
const GAME_DAY_MS = 20 * 60 * 1000;
// How much more a block further off counts than a block of ground to level: near their middle first
const NEAR_FIRST = 4;
// Tries at what's drawn for it before the rest is left out
const DECOR_TRIES = 3;

/** True for a cell of the square's 9 by 9 box (column dx, row dz) that's on the disc. Pure. */
export const onDisc = (dx: number, dz: number): boolean => Math.hypot(dx - 4, dz - 4) <= RADIUS;

/** Its round square here, if it has one (a square from before is none). */
export const theSquare = (): Place | undefined => getPlaces("square").find((p) => p.dimension === currentDimension() && p.details?.["round"] === true);

/** A square from before: 7 by 7 and where the fields were. */
const oldSquare = (): Place | undefined => getPlaces("square").find((p) => p.dimension === currentDimension() && p.details?.["round"] !== true);

/** Its square's middle (where the campfire stands, a block over its paving). */
const middleOf = (s: Place): Vec3 => new Vec3(s.x + 4, s.y, s.z + 4);

/** The cells of the disc, by x and z. */
function discOf(s: Place): Array<{ x: number; z: number }> {
  const out: Array<{ x: number; z: number }> = [];
  for (let dx = 0; dx < SQUARE_SIDE; dx++) for (let dz = 0; dz < SQUARE_SIDE; dz++) if (onDisc(dx, dz)) out.push({ x: s.x + dx, z: s.z + dz });
  return out;
}

/** Its buildings' middles (houses, and its shelter): what its square is in the middle of. */
function buildingMiddles(): Array<{ x: number; y: number; z: number }> {
  const dim = currentDimension();
  const out = getPlaces("house")
    .filter((p) => p.dimension === dim)
    .map((p) => ({ x: p.x + Math.floor(Number(p.details?.["width"] ?? 0) / 2), y: p.y, z: p.z + Math.floor(Number(p.details?.["depth"] ?? 0) / 2) }));
  const shelter = getPlaces("basement").find((p) => p.dimension === "overworld");
  if (shelter && dim === "overworld") {
    const start = (shelter.details?.["start"] as { x: number; y: number; z: number } | undefined) ?? shelter;
    out.push({ x: start.x, y: start.y, z: start.z });
  }
  return out;
}

/** The middle of all its buildings; null while there are too few. Pure over the list. */
export function middleOfAll(spots: Array<{ x: number; y: number; z: number }>): { x: number; y: number; z: number } | null {
  if (spots.length < MIN_BUILDINGS) return null;
  const n = spots.length;
  return { x: Math.round(spots.reduce((a, p) => a + p.x, 0) / n), y: Math.round(spots.reduce((a, p) => a + p.y, 0) / n), z: Math.round(spots.reduce((a, p) => a + p.z, 0) / n) };
}

/** Build around the gathering place. An old outlying square shouldn't pull the next houses away. */
export function gatheringCentre() {
  const square = theSquare();
  if (!square) return null;
  const fire = middleOf(square);
  const centre = middleOfAll(buildingMiddles());
  return centre && Math.hypot(fire.x - centre.x, fire.z - centre.z) > CENTRE_RADIUS ? centre : fire;
}

/** True when its square is due: none yet, a few buildings stand, and its shelter stands 5 game days. */
function squareDue(): boolean {
  if (theSquare()) return false;
  const shelter = getPlaces("basement").find((p) => p.dimension === "overworld");
  return shelter !== undefined && Date.now() - shelter.at >= AFTER_DAYS * GAME_DAY_MS && middleOfAll(buildingMiddles()) !== null;
}

type Decor = { description: string; key: unknown[]; layers: string[][] };
const decorOf = (s: Place): Decor | undefined => s.details?.["decor"] as Decor | undefined;

/** True when what's drawn for it still has to go in (or be asked for today). */
function decorLeft(s: Place): boolean {
  if (s.details?.["decorDone"] === true) return false;
  return decorOf(s) !== undefined || (s.details?.["decorAsked"] !== gameDay() && decorMayBeAsked());
}

const decorMayBeAsked = (): boolean => !asking && !overBudget() && !buildingPaced();

/** Work left on its square: making it, what's drawn for it, or putting up its bell (1 or 0). */
export function squareLeft(): number {
  if (squareDue()) return 1;
  const s = theSquare();
  if (!s) return 0;
  if (s.details?.["built"] !== true) return 1;
  if (decorLeft(s)) return 1;
  // (a bell is looked for once its square stands; see bellToPut)
  return s.details?.["bell"] !== true && bellOwned() ? 1 : 0;
}

/** Whether it owns a bell, from its memory alone (its bag and chests). */
const bellOwned = (): boolean => carried("bell") > 0 || loadChests().some((c) => (c.contents?.["bell"] ?? 0) > 0);

/** Its square's cells, kept from its walks and from anything built (its paving and what stands on it). */
export function protectSquare(): void {
  const s = theSquare();
  // (only once it's made: kept before, it couldn't be paved)
  if (!s || s.details?.["built"] !== true) return;
  const cells: Array<{ x: number; y: number; z: number }> = [];
  for (const c of discOf(s)) for (let y = s.y; y <= s.y + 2; y++) cells.push({ x: c.x, y, z: c.z });
  protectCells(cells, "square");
}

// How far off a cell it paves one
const REACH = 3.5;

// What its roads are paved with
const PATHS = /^(dirt_path|coarse_dirt)$/;

/** The chore: its square picked and made, what's drawn for it put in, or its bell put up. */
export async function buildSquare(): Promise<ActionResult<unknown>> {
  if (squareDue()) {
    const picked = await pickSquare();
    if (!picked.ok) return picked;
  }
  const s = theSquare();
  if (!s) return fail("not_found", "no square");
  // (what it says it did: its square made, what's drawn for it in, its bell up; what's left alone can't tell, as the next step is left after each)
  const did = (made: ActionResult<unknown>, now: boolean): ActionResult<unknown> => (made.ok && now ? ok({ did: 1 }) : made);
  if (s.details?.["built"] !== true) {
    const made = await makeSquare(s);
    return did(made, theSquare()?.details?.["built"] === true);
  }
  if (decorOf(s) === undefined && s.details?.["decorDone"] !== true) {
    if (s.details?.["decorAsked"] !== gameDay() && decorMayBeAsked()) void askForDecor(s);
    return ok();
  }
  if (s.details?.["decorDone"] !== true) {
    const put = await putDecor(s);
    if (!put.ok) return put;
    if (s.details?.["bell"] === true || !bellOwned()) return did(put, theSquare()?.details?.["decorDone"] === true);
  }
  if (s.details?.["bell"] !== true && bellOwned()) return did(await putUpBell(theSquare() ?? s), true);
  return ok();
}

let asking = false;

/** What its square is asked for, once a game day, apart from any task: the answer is kept with it. */
async function askForDecor(s: Place): Promise<void> {
  if (asking) return;
  asking = true;
  try {
    const { askForSquare, mayDesign } = await import("../building/architect");
    if (!mayDesign()) return;
    const { aboutPlace } = await import("../building/project");
    const about = await aboutPlace({ x: s.x + 4, y: s.y, z: s.z + 4 });
    await addPlace({ ...s, details: { ...s.details, decorAsked: gameDay() } });
    if (!about) return console.log("Square: can't see the land round it to ask for what stands on it; another day.");
    const buildings = getPlaces("house")
      .filter((p) => p.dimension === currentDimension())
      .map((p) => `${p.name ?? "a building"} (${String(p.details?.["kind"] ?? "house").replace(/_/g, " ")})`);
    const answer = await askForSquare(about.brief, buildings);
    if (!answer) return report("I didn't get a plan for what goes on my square. I'll ask again another day.");
    const now = theSquare() ?? s;
    await addPlace({ ...now, details: { ...now.details, decor: answer, decorWood: about.wood, decorTries: 0 } });
    report(`I know what I'll put on my square: ${answer.description}`);
  } catch (error) {
    console.error(`Square: asking for what stands on it failed: ${(error as Error).message}`);
  } finally {
    asking = false;
  }
}

/** Puts in what's drawn for its square, layer by layer; a try that leaves some out is another day's. */
async function putDecor(s: Place): Promise<ActionResult> {
  const decor = decorOf(s)!;
  const { readFurnishing } = await import("../building/design");
  const { knownToGame } = await import("../building/whole");
  const { bring } = await import("../building/supply");
  const { putIn, isInPlace } = await import("../building/construct");
  const { countPieces } = await import("../building/materials");
  const { cellOf } = await import("../building/design");
  const empty = { width: SQUARE_SIDE, depth: SQUARE_SIDE, height: HEIGHT, cells: new Map() };
  const read = readFurnishing(decor as never, empty, knownToGame);
  if (read.problems.length > 0) console.log(`Square: read what's drawn for it as well as it can be: ${read.problems.join("; ")}.`);
  // Only the disc, above its paving, and never where the campfire, the bell and the four roads go
  const free = (x: number, z: number): boolean => onDisc(x, z) && !(x === 4 && (z === 4 || z === 2 || z === 0 || z === 8)) && !(z === 4 && (x === 0 || x === 8));
  const cells = new Map([...read.cells].filter(([k]) => {
    const c = cellOf(k);
    return c.y >= 1 && free(c.x, c.z);
  }));
  const house = { ...empty, cells };
  const site = { x: s.x, y: s.y, z: s.z };
  const wood = String(s.details?.["decorWood"] ?? "oak");
  // (outer cells first: it works its way in over its paving)
  const order = [...cells.keys()].sort((a, b) => {
    const [p, q] = [cellOf(a), cellOf(b)];
    return p.y - q.y || Math.hypot(q.x - 4, q.z - 4) - Math.hypot(p.x - 4, p.z - 4);
  });
  let left = 0;
  const layers = [...new Set(order.map((k) => cellOf(k).y))];
  for (const y of layers) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    const these = order.filter((k) => cellOf(k).y === y && !isInPlace(site, house, k));
    if (these.length === 0) continue;
    // The workshop plans large batches for houses. The square needs its own batch and finish time.
    const load = await bring(countPieces(these.map((k) => cells.get(k)!)), wood, "square");
    if (load.smelting) return load.smelting;
    if (load.short.size > 0) console.log(`Square: short for its layer ${y}: ${[...load.short].map(([i, why]) => `${i} (${why})`).join(", ")}.`);
    for (const k of these) {
      if (isCommandCancelled()) return fail("aborted", "stopped");
      const put = await putIn(site, house, k);
      if (!put.ok && !isInPlace(site, house, k)) left++;
    }
  }
  const tries = Number(s.details?.["decorTries"] ?? 0) + 1;
  const done = left === 0 || tries >= DECOR_TRIES;
  await addPlace({ ...(theSquare() ?? s), details: { ...(theSquare() ?? s).details, decorTries: tries, decorDone: done } });
  protectSquare();
  if (done) report(left === 0 ? "My square is furnished: what I'd drawn for it stands." : `My square is furnished; ${left} things of it I couldn't put in are left out.`);
  return ok();
}

/** The middle of its buildings, then level ground for the square nearest it. */
async function pickSquare(): Promise<ActionResult> {
  const { levelled, liveGround } = await import("../building/site");
  const centre = middleOfAll(buildingMiddles());
  if (!centre) return fail("not_found", "too few buildings for a square yet");
  // (looked at from there: the land has to be in view)
  const there = await goTo(new pf.goals.GoalNear(centre.x, centre.y, centre.z, 10));
  if (!there.ok && bot.entity.position.distanceTo(new Vec3(centre.x, centre.y, centre.z)) > 24) return there;
  // (its own paths count as ground here: the square is paved as one, where its roads meet)
  if (isCommandCancelled()) return fail("aborted", "stopped");
  const ground = liveGround(centre, PATHS);
  const { building, housePlace } = getMemory();
  const reserved = building ? { ...building.site, width: Number(building.design["width"]), depth: Number(building.design["depth"]) }
    : housePlace && { ...housePlace.site, width: housePlace.side, depth: housePlace.side };
  let site = null;
  let best = Infinity;
  // Check every offset so a narrow gap between two houses isn't missed.
  for (let dx = -CENTRE_RADIUS; dx <= CENTRE_RADIUS; dx++) for (let dz = -CENTRE_RADIUS; dz <= CENTRE_RADIUS; dz++) {
    const distance = Math.hypot(dx, dz);
    if (distance > CENTRE_RADIUS || distance * NEAR_FIRST >= best) continue;
    const x = centre.x + dx - 4, z = centre.z + dz - 4;
    if (reserved && x < reserved.x + reserved.width + 4 && x + SQUARE_SIDE + 4 > reserved.x &&
        z < reserved.z + reserved.depth + 4 && z + SQUARE_SIDE + 4 > reserved.z) continue;
    const level = levelled(x, z, SQUARE_SIDE, SQUARE_SIDE, ground);
    if (!level) continue;
    const cost = distance * NEAR_FIRST + level.work / SQUARE_SIDE + Math.abs(level.y - centre.y);
    if (cost < best) {
      best = cost;
      site = { x, y: level.y, z };
    }
  }
  if (!site) return fail("not_found", "no level ground for a square in the middle of my buildings");
  await addPlace({ kind: "square", name: "the square", x: site.x, y: site.y, z: site.z, details: { built: false, round: true } });
  report(`I'm making a round square in the middle of my buildings, a place to gather, at ${site.x}, ${site.y}, ${site.z}.`);
  return ok();
}

/** Its square from before given up: the campfire taken up (for the new one), the place forgotten. Its paving stays. */
async function giveUpOld(): Promise<void> {
  const old = oldSquare();
  if (!old) return;
  const fire = new Vec3(old.x + 3, old.y + 1, old.z + 3);
  if (knownBlock(fire)?.name === "campfire") {
    const { breakBlockAtResult } = await import("../actions/blockBreaking");
    await goTo(new pf.goals.GoalNear(fire.x, fire.y, fire.z, 2));
    await breakBlockAtResult(fire.x, fire.y, fire.z);
    const { pickupNearbyItems } = await import("../actions/pickup");
    await pickupNearbyItems(bot, 4);
  }
  await forgetPlaces((p) => p.kind === "square" && p.details?.["round"] !== true);
  console.log("Square: the old one, between my fields, is given up.");
}

/** Paves its square, a worn dirt path, and puts a campfire in its middle. */
async function makeSquare(s: Place): Promise<ActionResult> {
  const { fromMyChests } = await import("./tripGear");
  const { craftNow } = await import("../actions/craftPlanner");
  const { pathDirt, paveGraded, paveSkips } = await import("./roads");
  const { placeBlockResult } = await import("../actions/blockPlacing");
  await giveUpOld();
  const m = middleOf(s);
  const fire = m.offset(0, 1, 0);
  const cells = discOf(s);
  const dirt = cells.reduce((n, c) => n + pathDirt(new Vec3(c.x, s.y, c.z)), 0);
  if (carried("dirt") < dirt) await fromMyChests("dirt", dirt - carried("dirt"));
  if (carried("campfire") === 0 && knownBlock(fire)?.name !== "campfire") {
    // (3 sticks, coal or charcoal, and 3 logs of any wood)
    const { takeItems } = await import("../actions/storage");
    if (carried("coal") + carried("charcoal") === 0 && (await fromMyChests("coal", 1)) === 0) await fromMyChests("charcoal", 1);
    if (carried("stick") < 3) await fromMyChests("stick", 3 - carried("stick"));
    await takeItems([{ name: "logs", count: 3 }], true);
    await craftNow("campfire", 1);
  }
  // Its middle first, then each cell from in reach of it
  const there = await goTo(new pf.goals.GoalNear(m.x, m.y + 1, m.z, 1));
  if (!there.ok) return there;
  let left = 0;
  paveSkips();
  for (const c of cells) {
    if (isCommandCancelled()) break;
    // (the campfire's own cell: a path turns to dirt under it anyway)
    if (c.x === m.x && c.z === m.z && knownBlock(new Vec3(c.x, s.y + 1, c.z))?.name === "campfire") continue;
    // (in reach of it first: from near its middle the far side wasn't, and stayed grass)
    if (bot.entity.position.distanceTo(new Vec3(c.x + 0.5, s.y + 1, c.z + 0.5)) > REACH) await goTo(new pf.goals.GoalNear(c.x, s.y + 1, c.z, 2));
    if (!(await paveGraded(c.x, c.z, s.y, "dirt_path"))) left++;
  }
  const skips = paveSkips();
  if (skips.length > 0) console.log(`Square: ${skips.length} cells not paved: ${skips.slice(0, 8).join("; ")}.`);
  if (isCommandCancelled()) return fail("aborted", "stopped");
  // The campfire in its middle, on its paving (off that cell first)
  if (knownBlock(fire)?.name !== "campfire") {
    if (carried("campfire") === 0) return fail("missing_items", "no campfire for my square (coal, sticks and logs make one)");
    await goTo(new pf.goals.GoalNear(m.x + 2, m.y + 1, m.z, 0));
    const put = await placeBlockResult("campfire", fire.x, fire.y, fire.z);
    if (!put.ok) return put;
  }
  await addPlace({ ...s, details: { ...s.details, built: left === 0 } });
  protectSquare();
  report(left === 0 ? "My round square is made, with a campfire in the middle, a place to gather." : `My square has its campfire; ${left} of its cells are still to pave.`);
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

/** The cells of its square that its roads join (its disc), by x and z; none without one. */
export function squareCells(): Array<[number, number]> {
  const s = theSquare();
  if (!s || s.details?.["built"] !== true) return [];
  return discOf(s).map((c) => [c.x, c.z]);
}

/** Where its roads come to its square: the middle of its side nearest its shelter's door, a step off the disc. Null with none. */
export function squareEntrance(door: { x: number; z: number } | null): { x: number; y: number; z: number } | null {
  const s = theSquare();
  if (!s || s.details?.["built"] !== true) return null;
  const m = middleOf(s);
  const half = 5;
  const sides = [
    { x: m.x, z: m.z - half },
    { x: m.x, z: m.z + half },
    { x: m.x - half, z: m.z },
    { x: m.x + half, z: m.z },
  ];
  const near = door ? sides.sort((a, b) => Math.hypot(a.x - door.x, a.z - door.z) - Math.hypot(b.x - door.x, b.z - door.z))[0]! : sides[0]!;
  return { x: near.x, y: s.y + 1, z: near.z };
}
