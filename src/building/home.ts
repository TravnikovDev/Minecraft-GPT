// Path: src/building/home.ts
// Living in the biggest house it built, by the floor inside: it moves there
// when that's finished (its bed there is its spawn point), spends its nights
// there, and goes there to rest and put things away. The others are its
// guest houses. Down its mine or in its shelter when the night
// begins, it sleeps in its shelter: that's shut off from outside, and the
// house is a walk away in the dark.

import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { catalog } from "../core/catalog";
import { isCommandCancelled } from "../core/commandContext";
import { knownBlock } from "../core/primitives";
import { report } from "../core/narrator";
import { describeFailure, fail, wasStopped, type ActionResult } from "../core/result";
import { loadBed } from "../core/session";
import { setHouseCheck, setSheltered } from "../core/sheltered";
import { currentDimension } from "../actions/perception";
import { getPlaces, updateMemory, type Place } from "../managers/persistenceManager";
import { gameDay, note } from "../planner/diary";
import { goInside, worldOf } from "./construct";
import { cellOf, DesignSchema, floorSpace, readDesign, type House } from "./design";
import { inMyHouse, myHouse } from "./myHouse";
import { kindOf } from "./pieces";
import { knownToGame, wholeOf } from "./whole";

setHouseCheck(inMyHouse);

/** A house of its own as it stands, and where its beds and chests are. */
function readHouse(p: Place): { house: House; beds: Vec3[]; chests: Vec3[] } | null {
  const d = p.details ?? {};
  const whole = wholeOf({ design: d["design"], furnishing: d["furnishing"], swaps: d["swaps"] as Record<string, string>, skipped: d["skipped"] as string[] });
  if (!whole) return null;
  const all = (...kinds: string[]): Vec3[] => [...whole.house.cells].filter(([, piece]) => !piece.part && kinds.includes(kindOf(piece.block)!)).map(([k]) => worldOf(p, cellOf(k)));
  return { house: whole.house, beds: all("bed"), chests: all("chest", "barrel") };
}

const isBed = (p: Vec3): boolean => catalog().isBed(knownBlock(p)?.name ?? "");

/** Into a house of its own: by its bed, if it has one. */
async function enter(p: Place): Promise<ActionResult> {
  const read = readHouse(p);
  if (!read) return fail("not_found", "I don't have the plan of my house");
  return goInside(p, read.house, read.beds[0] ?? new Vec3(p.x, p.y + 1, p.z), true);
}

/** Home: the house it lives in, else (or when it can't get in) its shelter. */
export async function goHome(): Promise<ActionResult> {
  const house = myHouse();
  if (house) {
    if (inMyHouse(bot.entity.position)) return { ok: true, value: undefined };
    const there = await enter(house);
    if (there.ok || wasStopped(there)) return there;
    console.log(`Home: I can't get into my house (${describeFailure(there)}); to my shelter.`);
  }
  return (await import("../actions/building")).enterShelter();
}

// --- Moving in ---------------------------------------------------------------------------

const spaces = new Map<string, number>();

/** The floor inside a house, as it was drawn; worked out once. */
function spaceIn(p: Place): number {
  const k = `${p.name},${p.dimension},${p.x},${p.y},${p.z}`;
  let space = spaces.get(k);
  if (space === undefined) {
    const design = DesignSchema.safeParse(p.details?.["design"]);
    spaces.set(k, (space = design.success ? floorSpace(readDesign(design.data, knownToGame).house) : 0));
  }
  return space;
}

const sameSpot = (a: Place, b: Place): boolean => a.dimension === b.dimension && a.x === b.x && a.y === b.y && a.z === b.z;

const triedOn = new Map<string, number>(); // by place: the game day
let sleptElsewhere = false;

/** A new connection. */
export function resetHome(): void {
  triedOn.clear();
  sleptElsewhere = false;
}

/** The closest bed after workshop jobs can be in the house. Only return to it if it slept elsewhere. */
export function noteNightBed(): "house" | "shelter" {
  const bed = loadBed();
  const home = bed !== null && bed.dimension === currentDimension() && inMyHouse(bed);
  sleptElsewhere = !home && myHouse() !== null;
  return home ? "house" : "shelter";
}

/**
 * The house to move into (the biggest inside; of two as big, the newer one),
 * or back to the bed of; null when there's none. A try a day for each: one
 * it can't live in leaves it the next one down, never one smaller than its own.
 */
export function toMoveInto(): Place | null {
  const live = myHouse();
  const ready = (p: Place): boolean =>
    triedOn.get(`${p.x},${p.y},${p.z}`) !== gameDay() && knownBlock(new Vec3(p.x, p.y, p.z)) !== null && (readHouse(p)?.beds ?? []).some(isBed);
  const biggest = getPlaces("house").filter((p) => p.dimension === currentDimension()).reverse().sort((a, b) => spaceIn(b) - spaceIn(a));
  for (const p of biggest) {
    if (live && sameSpot(p, live)) return sleptElsewhere && ready(p) ? p : null;
    if (ready(p)) return p;
  }
  return null;
}

/** Moves into a house: in by its door, its bed its own from now on. Without both, it isn't its home yet. */
export async function moveInto(p: Place): Promise<void> {
  triedOn.set(`${p.x},${p.y},${p.z}`, gameDay());
  const inside = await enter(p);
  if (isCommandCancelled()) return;
  if (!inside.ok) return console.log(`Home: I can't get into "${p.name}" (${describeFailure(inside)}); I'll try again tomorrow.`);
  const bed = readHouse(p)?.beds.find(isBed);
  const block = bed ? knownBlock(bed) : null;
  if (!bed || !block) return;
  await (await import("../commands/Sleep")).sleepAt(block);
  if (isCommandCancelled()) return;
  const own = loadBed();
  if (!own || new Vec3(own.x, own.y, own.z).distanceTo(bed) > 1.5) return console.log(`Home: the bed in "${p.name}" isn't my spawn point; I'll try again tomorrow.`);
  sleptElsewhere = false;
  const before = myHouse();
  if (before && sameSpot(before, p)) return;
  // The only one it lives in
  await updateMemory({
    places: getPlaces().map((q) => (q.kind === "house" && q.dimension === p.dimension ? { ...q, details: { ...q.details, home: sameSpot(q, p) } } : q)),
  });
  report(`I've moved into "${p.name}", with ${spaceIn(p)} square metres inside: it's my main home now. ${before ? `"${before.name}" is a guest house now. ` : ""}My old shelter stays my way down to the mine, with my workshop.`);
  await note(`Moved into my house, "${p.name}": my main home now.`);
}

// --- Its nights ---------------------------------------------------------------------------

/** True when it spends this night in its house: it lives in one, and isn't down its mine or in its shelter. */
export async function nightInHouse(): Promise<boolean> {
  if (!myHouse()) return false;
  if (inMyHouse(bot.entity.position)) return true;
  return (await (await import("../actions/goToKnown")).areaOf(bot.entity.position)) === "outside";
}

const BED_EVERY_MS = 30_000;

/** In its house: the day's things put away there, then to bed until \`over\` says the night is. */
export async function stayTheNight(over: () => boolean, keep: string[]): Promise<void> {
  const house = myHouse();
  const read = house ? readHouse(house) : null;
  if (!read) return;
  // Shut in: the reflexes leave what's outside alone until morning
  setSheltered(true);
  try {
    try {
      const { storeItems } = await import("../actions/storage");
      const stored = await storeItems("half", [], keep, read.chests);
      const n = stored ? [...stored.stored.values()].reduce((a, b) => a + b, 0) : 0;
      if (n > 0) console.log(`Night: put ${n} things away in my house.`);
    } catch (error) {
      console.log(`Night: putting things away in my house failed: ${(error as Error).message}`);
    }
    const { sleepAt } = await import("../commands/Sleep");
    let lastTry = 0;
    while (!over() && !isCommandCancelled()) {
      const bed = read.beds.find(isBed);
      const block = bed && !bot.isSleeping && Date.now() - lastTry > BED_EVERY_MS ? knownBlock(bed) : null;
      if (block) {
        lastTry = Date.now();
        await sleepAt(block);
      }
      await new Promise((r) => setTimeout(r, 2_000));
    }
  } finally {
    setSheltered(false);
  }
}
