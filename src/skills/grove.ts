// Path: src/skills/grove.ts
// Trees planted near its home, so wood keeps growing close by: its saplings
// go in any good place NEAREST to FARTHEST blocks from its shelter or its
// house, a patch at a time, each time somewhere else. Not where the trees it
// cut stood: those get further and further off. What it planted is
// remembered, so there are only so many at once.

import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import { bot } from "../core/body";
import { Bucket, type TaskSpec } from "../core/arbiter";
import { breathe } from "../core/chunks";
import { isCommandCancelled } from "../core/commandContext";
import { workingTime } from "../core/daylight";
import { forbiddenAt } from "../core/forbidden";
import { isNatural, isProtected } from "../core/movements";
import { report } from "../core/narrator";
import { overGround } from "../core/overGround";
import { goTo, knownBlock } from "../core/primitives";
import { fail, ok, wasStopped, type ActionResult } from "../core/result";
import { describePlanted, isPlantable, plantAt, saplingSpace, SOIL } from "../actions/forestry";
import { travelToResult } from "../actions/movement";
import { currentDimension } from "../actions/perception";
import { inventoryFull, storedInReach, takeItems } from "../actions/storage";
import { SPACE } from "../building/space";
import { getMemory, updateMemory } from "../managers/persistenceManager";
import { note } from "../planner/diary";
import { shelter } from "./capabilities";
import { myFarms } from "./farm";

type Spot = { x: number; z: number };
type Box = Spot & { width: number; depth: number };

const NEAREST = 30;
const FARTHEST = 80;
// Room for each to grow: between two of them, and free over each (leaves
// spread 2 blocks; a tall spruce needs the most)
const APART = 5;
const CROWN = 2;
const HEADROOM = 9;
// Nothing made by anyone this close
const CLEAR_OF_MADE = 3;
// Off its fields and the clear space round them
const OFF_FIELDS = 4;
// A patch is this big, and this many places for one are looked at
const PATCH = 10;
const PLACES = 24;
// How many in one go, the fewest worth a trip, and the most growing at once
const A_GO = 16;
const WORTH_A_TRIP = 4;
const MOST_GROWING = 48;
const EVERY_MS = 20 * 60_000;
const AGAIN_MS = 5 * 60_000;
const MAX_MS = 8 * 60_000;

/** How far a place is from a box across the ground (0: in it). Pure. */
export function offBox(b: Box, p: Spot): number {
  return Math.hypot(Math.max(b.x - p.x, 0, p.x - (b.x + b.width - 1)), Math.max(b.z - p.z, 0, p.z - (b.z + b.depth - 1)));
}

/** True for a place far enough from all its homes, and near enough to one of those it lives in. Pure. */
export const nearHomes = (p: Spot, lived: Box[], all: Box[]): boolean => all.every((b) => offBox(b, p) >= NEAREST) && lived.some((b) => offBox(b, p) <= FARTHEST);

/** Its shelter and the house it lives in, and with them all its other houses (one it's building too). */
async function homes(): Promise<{ lived: Box[]; all: Box[] } | null> {
  const room = shelter();
  if (!room) return null;
  const start = (room.details?.["start"] ?? room) as Spot;
  const { houseGrounds } = await import("../building/project");
  const houses = houseGrounds();
  const mine: Box[] = [{ x: room.x, z: room.z, width: 1, depth: 1 }, { x: start.x, z: start.z, width: 1, depth: 1 }];
  return { lived: [...mine, ...houses.filter((h) => h.home)], all: [...mine, ...houses] };
}

/** The top of the ground there (its level), or null: out of sight, or a tree or water. */
function groundTop(x: number, z: number, from: number): number | null {
  for (let y = from + 48; y >= from - 48; y--) {
    const b = knownBlock(new Vec3(x, y, z));
    if (!b || b.name === "water" || b.name === "lava") return null;
    if (b.boundingBox === "block") return SOIL.has(b.name) ? y : null;
  }
  return null;
}

/** Where a sapling goes in that column, or null: good soil under open sky, with room to grow, and nothing of anyone's close by. */
function spotAt(x: number, z: number, from: number): Vec3 | null {
  const top = groundTop(x, z, from);
  if (top === null) return null;
  const spot = new Vec3(x, top + 1, z);
  if (isProtected(spot) || isProtected(spot.offset(0, -1, 0)) || forbiddenAt(spot)) return null;
  const empty = (dx: number, dy: number, dz: number): boolean => knownBlock(spot.offset(dx, dy, dz))?.boundingBox === "empty";
  if (!saplingSpace(knownBlock(spot))) return null;
  for (let dy = 1; dy < HEADROOM; dy++) if (!empty(0, dy, 0)) return null;
  for (let dy = 2; dy < HEADROOM; dy++) for (let dx = -CROWN; dx <= CROWN; dx++) for (let dz = -CROWN; dz <= CROWN; dz++) if (!empty(dx, dy, dz)) return null;
  for (let dx = -CLEAR_OF_MADE; dx <= CLEAR_OF_MADE; dx++)
    for (let dz = -CLEAR_OF_MADE; dz <= CLEAR_OF_MADE; dz++)
      for (let dy = -1; dy <= 2; dy++) {
        const b = knownBlock(spot.offset(dx, dy, dz));
        if (!b || /_(sapling|log)$/.test(b.name) || b.name === "farmland" || (b.boundingBox === "block" && !isNatural(b.name))) return null;
      }
  return spot;
}

/** The places for saplings in a patch, the nearest to its middle first. */
async function patchAt(middle: Spot, from: number, fits: (p: Spot) => boolean): Promise<Vec3[]> {
  const spots: Vec3[] = [];
  for (let dx = -PATCH; dx <= PATCH; dx += APART)
    for (let dz = -PATCH; dz <= PATCH; dz += APART) {
      const p = { x: middle.x + dx, z: middle.z + dz };
      const spot = fits(p) ? spotAt(p.x, p.z, from) : null;
      if (spot) spots.push(spot);
      await breathe();
    }
  return spots.sort((a, b) => Math.hypot(a.x - middle.x, a.z - middle.z) - Math.hypot(b.x - middle.x, b.z - middle.z));
}

/** A patch picked at random, with room for `want` if there's one, else the one with the most room; none: empty. */
async function pickPatch(want: number): Promise<Vec3[]> {
  const home = await homes();
  if (!home) return [];
  const fields = myFarms();
  const offFields = (p: Spot): boolean => fields.every((f) => Math.max(Math.abs(p.x - f.x), Math.abs(p.z - f.z)) > f.reserve + 1 + SPACE + OFF_FIELDS);
  const fits = (p: Spot): boolean => nearHomes(p, home.lived, home.all) && offFields(p);
  const from = Math.floor(shelter()!.y);
  let best: Vec3[] = [];
  for (let i = 0; i < PLACES && best.length < want && !isCommandCancelled(); i++) {
    const round = home.lived[Math.floor(Math.random() * home.lived.length)]!;
    const angle = Math.random() * 2 * Math.PI;
    const far = NEAREST + PATCH / 2 + Math.random() * (FARTHEST - NEAREST - PATCH);
    const middle = { x: Math.round(round.x + far * Math.cos(angle)), z: Math.round(round.z + far * Math.sin(angle)) };
    const patch = fits(middle) ? await patchAt(middle, from, fits) : [];
    if (patch.length > best.length) best = patch;
  }
  return best;
}

// --- What it has, and what grows -------------------------------------------------------

const kinds = (): string[] => Object.keys(bot.registry?.itemsByName ?? {}).filter(isPlantable);
const carried = (name: string): number => bot.inventory.items().filter((i) => i.name === name).reduce((n, i) => n + i.count, 0);

/** The saplings it has, on it and in its chests. */
export const saplingsOwned = (): number => kinds().reduce((n, k) => n + carried(k) + storedInReach(k), 0);

/** What it planted that still grows or stands (out of sight: still there). */
const growing = (): NonNullable<ReturnType<typeof getMemory>["planted"]> =>
  (getMemory().planted ?? []).filter((p) => {
    if (p.dimension !== currentDimension()) return true;
    const b = knownBlock(new Vec3(p.x, p.y, p.z));
    return !b || /_(sapling|log)$/.test(b.name);
  });

/** True when it has enough saplings for a trip, and room among what grows. */
export const worthPlanting = (least = WORTH_A_TRIP): boolean => saplingsOwned() >= least && growing().length < MOST_GROWING;

/**
 * Plants up to `most` of its saplings (from its chests too) in a patch near
 * its home. `kind`: only these. What it planted, by kind.
 */
export async function plantNearHome(most = A_GO, kind: (name: string) => boolean = () => true): Promise<{ result: ActionResult; planted: Map<string, number> }> {
  const planted = new Map<string, number>();
  const done = (result: ActionResult): { result: ActionResult; planted: Map<string, number> } => ({ result, planted });
  if (currentDimension() !== "overworld" || !shelter()) return done(fail("not_found", "I have no home to plant trees near"));
  const { comeHome } = await import("./choreTurns");
  const home = await comeHome();
  if (!home.ok) return done(home);
  const count = Math.min(most, MOST_GROWING - growing().length);
  if (count <= 0) return done(fail("full", "enough of my trees are growing"));
  const mine = kinds().filter(kind);
  const onMe = (): number => mine.reduce((n, k) => n + carried(k), 0);
  const { makeRoom } = await import("../actions/overflow");
  let full = false;
  for (const name of mine) {
    if (full || onMe() >= count || isCommandCancelled()) break;
    if (storedInReach(name) <= 0) continue;
    // A pickup on the way to the chest can take the last slot.
    for (let attempt = 0; attempt < 2; attempt++) {
      if (inventoryFull() && (onMe() > 0 || !(await makeRoom("take saplings", mine)))) {
        full = true;
        break;
      }
      if (isCommandCancelled() || onMe() >= count) break;
      const took = await takeItems([{ name, count: count - onMe() }], true);
      full = took?.full ?? false;
      if (!full || onMe() > 0 || isCommandCancelled()) break;
    }
  }
  if (isCommandCancelled()) return done(fail("aborted", "stopped"));
  if (full && onMe() === 0) return done(fail("full", "no room for saplings", "saplings"));
  if (onMe() === 0) return done(fail("missing_items", "no saplings"));
  const spots = await pickPatch(Math.min(count, onMe()));
  if (spots.length === 0) return done(fail("not_found", "no good place for trees near my home"));
  const at = spots[0]!;
  console.log(`Grove: ${spots.length} places for trees round ${at}.`);
  const there = await overGround(() => travelToResult(() => ({ x: at.x, y: null, z: at.z }), { range: 4 }));
  if (!there.ok) return done(there);
  let total = 0;
  for (const spot of spots) {
    if (total >= count || isCommandCancelled()) break;
    const name = mine.filter((k) => carried(k) > 0).sort((a, b) => carried(b) - carried(a))[0];
    if (!name) break;
    const walked = await overGround(() => goTo(new pf.goals.GoalNear(spot.x, spot.y, spot.z, 2)));
    if (wasStopped(walked)) break;
    if (!walked.ok || !(await plantAt(spot, name))) continue;
    total++;
    planted.set(name, (planted.get(name) ?? 0) + 1);
    await updateMemory({ planted: [...growing(), { x: spot.x, y: spot.y, z: spot.z, dimension: currentDimension() }] });
  }
  if (total === 0) return done(isCommandCancelled() ? fail("aborted", "stopped") : fail("unreachable", "I couldn't plant any of them"));
  const what = describePlanted(planted);
  report(`Planted ${what} near home, round ${at.x}, ${at.z}.`);
  await note(`Planted ${what} near my home.`);
  return done(ok());
}

// --- Its turn --------------------------------------------------------------------------

let nextAt = 0;

/** A new connection: looks again at once. */
export function resetGrove(): void {
  nextAt = 0;
}

/** Planting what saplings it has, between its other jobs; null when there's nothing to plant, or it did lately. `goOn`: it's still its own life. */
export function plantingTask(goOn: () => boolean): TaskSpec | null {
  if (Date.now() < nextAt || currentDimension() !== "overworld" || !shelter()) return null;
  if (!worthPlanting()) {
    nextAt = Date.now() + 60_000;
    return null;
  }
  return planting(goOn);
}

function planting(goOn: () => boolean): TaskSpec {
  return {
    name: "planting trees near home",
    bucket: Bucket.Self,
    maxMs: MAX_MS,
    // Cut off by something more urgent (its harvest): on with the rest afterwards
    resume: () => (goOn() && workingTime() && worthPlanting(1) ? planting(goOn) : null),
    run: async () => {
      nextAt = Date.now() + AGAIN_MS;
      const { result, planted } = await plantNearHome();
      if (planted.size > 0 || (!result.ok && !wasStopped(result) && result.reason !== "full")) nextAt = Date.now() + EVERY_MS;
      if (!result.ok) console.log(`Grove: ${result.detail ?? result.reason}.`);
    },
  };
}
