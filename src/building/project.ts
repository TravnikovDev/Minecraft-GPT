// Path: src/building/project.ts
// Building houses. With its chests half full it has something to build
// with: it looks at the ground round its home and what's about, and asks the
// architect for a house (building/architect), living on meanwhile. The house
// is kept in world memory and built in shifts, in turns with its plan:
// the ground first, then load after load of its next pieces, from what the
// world itself says is still missing. What can't be had after a few tries is
// changed for something like it, or left out, so every house gets finished.

import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { Bucket, type TaskSpec } from "../core/arbiter";
import { isCommandCancelled } from "../core/commandContext";
import { chatter, report } from "../core/narrator";
import { carried, goTo, knownBlock } from "../core/primitives";
import { describeFailure, wasStopped } from "../core/result";
import { loadChests, type KnownChest } from "../core/session";
import { addPlace, getMemory, getPlaces, updateMemory } from "../managers/persistenceManager";
import { currentDimension } from "../actions/perception";
import { homeChests, noteChest, ownChest, slotsOf, slotsUsed } from "../actions/storage";
import { gameDay, note, renderDay, rawDays, summaries } from "../planner/diary";
import { SMELTING } from "../skills/techTree";
import { basicsFine, comeHome } from "../skills/choreTurns";
import pf from "mineflayer-pathfinder";
import { askForHouse, mayDesign, type Brief, type Plan } from "./architect";
import { clearScaffolding, groundLeft, itemCarried, keepHouse, makeGround, putIn, stillToPlace, worldOf, type Site } from "./construct";
import { buildOrder, cellOf, DesignSchema, MAX_SIDE, MIN_SIDE, readDesign, type Design, type House } from "./design";
import { billFor, countPieces } from "./materials";
import { kindOf, type Piece } from "./pieces";
import { bestSite, biggestPlot, homeCentre, liveGround, SITE_RANGE } from "./site";
import { bring, everything, recipes, suppliesNow } from "./supply";

export const BUILD_PREFIX = "building: ";
const SHIFT_MAX_MS = 15 * 60_000;
// A shift ends by itself before that, between two pieces
const SHIFT_MS = 12 * 60_000;

// --- When ---------------------------------------------------------------------------

/** How full its chests have to be: those at home, or all of them together. */
export const FULL_ENOUGH = 0.5;
// Game days between finishing a house and starting on another
const REST_DAYS = 5;

/**
 * How full its own chests are: those at home together, or all of them when
 * that's more (new ones put down in its mine are empty for a long time). 0
 * without any.
 */
export function chestsFull(): number {
  const seen = (chests: KnownChest[]): KnownChest[] => chests.filter((c) => ownChest(c) && c.contents !== null);
  const full = (chests: KnownChest[]): number => {
    const slots = chests.reduce((n, c) => n + slotsOf(c), 0);
    return slots === 0 ? 0 : chests.reduce((n, c) => n + slotsUsed(c.contents!), 0) / slots;
  };
  return Math.max(full(seen(homeChests())), full(seen(loadChests())));
}

/** True when it's time for a new house: full chests, one try a game day, and a rest after the last one. Pure. */
export function timeToBuild(full: number, day: number, days: { asked?: number; done?: number }): boolean {
  return full >= FULL_ENOUGH && days.asked !== day && (days.done === undefined || day - days.done >= REST_DAYS);
}

// --- The house it's on ----------------------------------------------------------------

type Job = NonNullable<ReturnType<typeof getMemory>["building"]>;
const job = (): Job | null => getMemory().building ?? null;
const saveJob = (part: Partial<Job>): Promise<void> => {
  const now = job();
  return now ? updateMemory({ building: { ...now, ...part } }) : Promise.resolve();
};

const knownToGame = (block: string): boolean => bot.registry.blocksByName[block] !== undefined;

/** What a piece is changed for when it can't be had: the same shape in cobblestone or any wood; null to leave it out. Pure. */
export function insteadOf(piece: Piece, wood: string): string | null {
  const [cube, stairs, slab, wall] = ["cobblestone", "cobblestone_stairs", "cobblestone_slab", "cobblestone_wall"];
  const swap = { cube, pillar: cube, stairs, slab, wall, fence: wall, pane: `${wood}_fence`, door: `${wood}_door` }[kindOf(piece.block) as string] ?? null;
  return swap === piece.block ? null : piece.block === "glass" ? `${wood}_fence` : swap;
}

/** The house with what couldn't be had changed. Pure. */
export function withSwaps(house: House, swaps: Record<string, string>, skipped: string[] = []): House {
  const cells = new Map<string, Piece>();
  for (const [k, piece] of house.cells) {
    const swap = swaps[piece.block];
    if (skipped.includes(k) || swap === "") continue;
    cells.set(k, swap === undefined ? piece : { ...piece, block: swap, ...(kindOf(swap) === "pillar" ? {} : { axis: undefined }) });
  }
  return { ...house, cells };
}

let read: { of: Job; house: House; order: string[] } | null = null;

/** The house being built, as it's to be now, and the order it's built in. */
function houseNow(j: Job): { house: House; order: string[] } {
  if (read && read.of.design === j.design && read.of.swaps === j.swaps && read.of.skipped === j.skipped) return read;
  const { house: drawn } = readDesign(j.design as Design, knownToGame);
  const house = withSwaps(drawn, j.swaps, j.skipped);
  read = { of: j, house, order: buildOrder(house).order };
  return read;
}

/** Keeps its houses (built and being built) from its walks and digging; on joining, and when one changes. */
export function protectHouses(): void {
  const j = job();
  if (j) keepHouse(j.site, houseNow(j).house, "house");
  for (const p of getPlaces("house")) {
    const design = DesignSchema.safeParse(p.details?.["design"]);
    if (!design.success || p.dimension !== currentDimension()) continue;
    const { house } = readDesign(design.data, knownToGame);
    keepHouse(p, withSwaps(house, (p.details?.["swaps"] as Record<string, string>) ?? {}), `house ${p.x},${p.z}`);
  }
}

// This far round a house (and over it) it builds from
const ROUND_HOUSE = 2;

/** True in or right by one of its houses, built or being built (their lights are in their designs). */
export function byMyHouse(p: { x: number; y: number; z: number }): boolean {
  const j = job();
  const houses: Array<Site & { width: number; depth: number; height: number }> = [];
  if (j) houses.push({ ...j.site, ...sizeOf(j.design) });
  for (const h of getPlaces("house")) if (h.dimension === currentDimension()) houses.push({ x: h.x, y: h.y, z: h.z, ...sizeOf(h.details?.["design"]) });
  return houses.some(
    (h) =>
      p.x >= h.x - ROUND_HOUSE && p.x < h.x + h.width + ROUND_HOUSE &&
      p.z >= h.z - ROUND_HOUSE && p.z < h.z + h.depth + ROUND_HOUSE &&
      p.y >= h.y && p.y <= h.y + h.height + ROUND_HOUSE
  );
}

/** A design's size (none, if it can't be read). */
function sizeOf(design: unknown): { width: number; depth: number; height: number } {
  const read = DesignSchema.safeParse(design);
  return read.success ? { width: read.data.width, depth: read.data.depth, height: read.data.height } : { width: 0, depth: 0, height: 0 };
}

/**
 * What the house it's building still has to have smelted, for its home
 * furnace: the last step that can be done with what there is (`have`).
 */
export function smeltForHouse(have: (item: string) => number): { input: string; output: string; count: number } | null {
  const j = job();
  if (!j) return null;
  const { house, order } = houseNow(j);
  const left = stillToPlace(j.site, house, order) ?? order;
  const { smelts } = billFor(countPieces(left.map((k) => house.cells.get(k)!)), recipes(j.wood), everything().all);
  for (const [output, count] of [...smelts].reverse()) {
    const input = SMELTING[output];
    if (input && have(input) > 0) return { input, output, count: Math.min(64, count, have(input)) };
  }
  return null;
}

// --- Asking for one -------------------------------------------------------------------

let asking = false;

/** A new connection. */
export function resetBuilding(): void {
  read = null;
}

/** The biomes round where it stands, the nearest first, with how far off; the first is the one it's in. */
export function biomesHere(): { biome: string; near: string[] } {
  // (by its number: the name a block gives its biome can be empty)
  const biomes = bot.registry.biomes as unknown as Record<number, { name?: string } | undefined>;
  const name = (p: Vec3): string | null => {
    try {
      const b = bot.blockAt(p)?.biome;
      return (b && (b.name || biomes[b.id]?.name)) || null;
    } catch {
      return null;
    }
  };
  const me = bot.entity.position.floored();
  const biome = name(me) ?? "unknown";
  const found = new Map<string, number>();
  for (let r = 16; r <= 144; r += 16)
    for (let a = 0; a < 16; a++) {
      const p = me.offset(Math.round(r * Math.cos((a * Math.PI) / 8)), 0, Math.round(r * Math.sin((a * Math.PI) / 8)));
      const there = name(p);
      if (there && there !== biome && !found.has(there)) found.set(there, r);
    }
  return { biome, near: [...found].map(([b, r]) => `${b} (${r} blocks off)`) };
}

/** Everything the architect is told; null when it can't see its home's surroundings, or there's no ground to build on. */
async function briefNow(): Promise<{ brief: Brief; wood: string; home: Site } | null> {
  const home = await homeCentre();
  if (!home) return null;
  const plot = biggestPlot(MIN_SIDE, MAX_SIDE, home, SITE_RANGE, liveGround(home));
  if (plot === 0) return null;
  const { supplies, far, wood } = suppliesNow();
  const { biome, near } = biomesHere();
  const today = rawDays().find((d) => d.day === gameDay());
  const history = [...summaries().slice(-5).map((s) => `Day ${s.day}: ${s.text}`), ...(today ? [`Today: ${renderDay(today)}`] : [])];
  const before = getPlaces("house").map((p) => `${p.name ?? "a house"}: ${String(p.details?.["description"] ?? "")}`);
  return { brief: { biome, nearBiomes: near, plot, supplies, farStock: far, history, before }, wood, home };
}

/** Looks round its home and sends off for a house; it comes while it lives on. */
async function askForOne(): Promise<void> {
  const home = await comeHome();
  if (!home.ok || isCommandCancelled()) return;
  // Up on the ground, where it sees what's round it
  const top = await homeCentre();
  if (top) await goTo(new pf.goals.GoalNear(top.x, top.y, top.z, 2));
  if (isCommandCancelled()) return;
  await updateMemory({ houseDays: { ...getMemory().houseDays, asked: gameDay() } });
  const asked = await briefNow();
  if (!asked) {
    report("My chests are full enough to build a house, but I found no ground for one near my home.");
    return;
  }
  const { brief, wood } = asked;
  console.log(`Building: ground for up to ${brief.plot} by ${brief.plot}; ${brief.biome}, near ${brief.nearBiomes.join(", ") || "nothing else"}; finds ${JSON.stringify([...brief.supplies.finds])}.`);
  report(`My chests are ${Math.round(chestsFull() * 100)}% full: time to build a house! I'm having one designed for what I've got.`);
  asking = true;
  void askForHouse(brief, knownToGame, recipes(wood))
    .then((plan) => start(plan, wood))
    .catch((error: Error) => console.error(`Building: asking for a house failed: ${error.message}`))
    .finally(() => (asking = false));
}

/** Takes the house on: its place picked for its size, and kept. */
async function start(plan: Plan | null, wood: string): Promise<void> {
  if (!plan) return report("I didn't get a house design I can build. I'll ask again tomorrow.");
  const { design, house } = plan;
  const home = await homeCentre();
  const site = home && bestSite(house.width, house.depth, home, SITE_RANGE, liveGround(home));
  if (!site) {
    // (out of sight of its home by now: the design is kept for when it's back)
    waitingPlan = { plan, wood };
    return;
  }
  waitingPlan = null;
  await updateMemory({ building: { design: design as unknown as Record<string, unknown>, site, wood, day: gameDay(), swaps: {}, skipped: [], short: {} } });
  protectHouses();
  report(`I'm going to build "${design.name}": ${house.width} by ${house.depth} and ${house.height} high, ${plan.order.length} blocks, at ${site.x}, ${site.y}, ${site.z}. ${design.description}`);
  await note(`Started building a house, "${design.name}" (${house.width} by ${house.depth}), at ${site.x}, ${site.y}, ${site.z}.`);
}

let waitingPlan: { plan: Plan; wood: string } | null = null;

// --- Building it ------------------------------------------------------------------------

/** The next thing to do about a house, as a task; null when there's none. */
export function buildingTask(goOn: () => boolean): TaskSpec | null {
  if (!basicsFine() || asking) return null;
  const j = job();
  if (j) return task(`${String(j.design["name"])}`, shift, goOn);
  if (waitingPlan) {
    const { plan, wood } = waitingPlan;
    return task("picking the place for my house", async () => {
      const home = await comeHome();
      if (home.ok && !isCommandCancelled()) await start(plan, wood);
    }, goOn);
  }
  if (!timeToBuild(chestsFull(), gameDay(), getMemory().houseDays ?? {}) || !mayDesign()) return null;
  return task("looking for a place for a house", askForOne, goOn);
}

function task(what: string, run: () => Promise<void>, goOn: () => boolean): TaskSpec {
  return { name: `${BUILD_PREFIX}${what}`, bucket: Bucket.Self, maxMs: SHIFT_MAX_MS, run, resume: () => (goOn() && basicsFine() ? task(what, run, goOn) : null) };
}

// The slots of its bag a load may take, and the pieces in one
const LOAD_SLOTS = 9;
const LOAD_PIECES = 256;
// Blocks for scaffolding and filling up the ground
const SCAFFOLD = 64;

/** What to bring for the next pieces: in building order, as much as fits, without what can't be had now. Pure. */
export function nextLoad(pieces: Piece[], slots: number, without: Set<string>, stack: (item: string) => number): Map<string, number> {
  const load = new Map<string, number>();
  let n = 0;
  for (const piece of pieces) {
    const more = [...countPieces([piece]).keys()];
    if (more.some((item) => without.has(item))) continue;
    const next = new Map(load);
    for (const item of more) next.set(item, (next.get(item) ?? 0) + 1);
    const takes = [...next].reduce((sum, [item, k]) => sum + Math.ceil(k / stack(item)), 0);
    if (takes > slots || ++n > LOAD_PIECES) break;
    for (const [item, k] of next) load.set(item, k);
  }
  return load;
}

const stack = (item: string): number => (item === "bed" ? 1 : bot.registry.itemsByName[item]?.stackSize ?? 64);
// Times something can't be had, or a piece can't be put in, before the house goes on without
const TRIES = 3;
// (and a craft that only breaks off, with all it takes in its bag)
const CRAFT_TRIES = 8;
const failedIn = new Map<string, number>(); // by cell, for pieces that wouldn't go in

async function shift(): Promise<void> {
  const until = Date.now() + SHIFT_MS;
  const goOn = (): boolean => !isCommandCancelled() && Date.now() < until;
  const j = job();
  if (!j) return;
  await (await import("../skills/mine")).upFromTheMine();
  if (!goOn()) return;

  // The ground first (with something to fill it and to climb with)
  const blocks = (): number => carried("cobblestone") + carried("dirt");
  if (blocks() < SCAFFOLD) await bring(new Map([["cobblestone", carried("cobblestone") + SCAFFOLD]]), j.wood);
  if (!(await goThere(j.site, houseNow(j).house))) return console.log(`Building: I can't get to the site at ${j.site.x}, ${j.site.z}.`);
  const ground = groundLeft(j.site, houseNow(j).house);
  if (ground && ground.empty.length + ground.fill.length > 0 && (stillToPlace(j.site, houseNow(j).house, houseNow(j).order)?.length ?? 0) > 0) {
    const moved = await makeGround(j.site, houseNow(j).house, goOn);
    if (moved > 0) chatter(`Made the ground ready for my house: ${moved} blocks moved.`, "building");
  }

  const without = new Set<string>(); // can't be had this shift
  let placed = 0;
  while (goOn()) {
    const now = job();
    if (!now) return;
    const { house, order } = houseNow(now);
    const todo = stillToPlace(now.site, house, order);
    if (todo === null) {
      if (!(await goThere(now.site, house))) return;
      continue;
    }
    if (todo.length === 0) return finish(now, house);

    // What it has goes in first
    const before = placed;
    for (const k of todo) {
      if (!goOn()) break;
      if (!itemCarried(house.cells.get(k)!) || (failedIn.get(k) ?? 0) >= TRIES) continue;
      const put = await putIn(now.site, house, k);
      if (put.ok) {
        placed++;
        failedIn.delete(k);
      } else if (wasStopped(put)) break;
      // (nothing to go against yet: its turn comes)
      else if (put.reason !== "no_support" && put.reason !== "missing_items") {
        failedIn.set(k, (failedIn.get(k) ?? 0) + 1);
        console.log(`Building: ${house.cells.get(k)!.block} at ${worldOf(now.site, cellOf(k))} isn't in: ${describeFailure(put)}.`);
      }
    }
    if (!goOn()) break;
    const left = stillToPlace(now.site, house, order);
    if (left === null || left.length === 0) continue;
    const gaveUp = left.filter((k) => (failedIn.get(k) ?? 0) >= TRIES);
    const next = left.filter((k) => !gaveUp.includes(k)).map((k) => house.cells.get(k)!);
    const load = nextLoad(next, Math.min(LOAD_SLOTS, bot.inventory.emptySlotCount()), without, stack);
    const missing = new Map([...load].filter(([item, n]) => (item === "bed" ? !itemCarried({ block: "white_bed" }) : carried(item) < n)));
    if (missing.size === 0) {
      if (placed > before) continue;
      // Nothing more to bring and nothing more goes in
      if (load.size > 0 || next.length === 0) await giveUp(now, left);
      break;
    }
    // Room for it
    if (bot.inventory.emptySlotCount() < LOAD_SLOTS) {
      const { putAwayHaul } = await import("../skills/homeChores");
      await putAwayHaul([...countPieces(next).keys()]);
      if (!goOn()) break;
    }
    const got = await bring(missing, now.wood);
    if (!goOn()) break;
    for (const item of got.waiting) without.add(item);
    for (const [item, why] of got.short) {
      without.add(item);
      await cameShort(item, why, got.uncrafted.has(item) ? CRAFT_TRIES : TRIES);
    }
    // Had after all: whatever went wrong before doesn't count any more
    await saveJob({ short: Object.fromEntries(Object.entries(job()?.short ?? {}).filter(([item]) => !missing.has(item) || without.has(item))) });
    if (!(await goThere(now.site, house))) break;
  }
  await afterShift(placed);
}

/** Walks up to its house (by its edge nearest to where it is). */
async function goThere(site: Site, house: House): Promise<boolean> {
  const me = bot.entity.position;
  const x = Math.min(Math.max(me.x, site.x - 2), site.x + house.width + 1);
  const z = Math.min(Math.max(me.z, site.z - 2), site.z + house.depth + 1);
  if (Math.hypot(me.x - x, me.z - z) <= 3 && Math.abs(me.y - site.y) < house.height + 4) return true;
  return (await goTo(new pf.goals.GoalNearXZ(Math.floor(x), Math.floor(z), 3))).ok;
}

/** Something couldn't be had: after a few times the house is changed to do without it. */
async function cameShort(item: string, why: string, most: number): Promise<void> {
  const j = job();
  if (!j) return;
  const times = (j.short[item] ?? 0) + 1;
  console.log(`Building: no ${item.replace(/_/g, " ")} (${why}), ${times} of ${most}.`);
  if (times < most) return saveJob({ short: { ...j.short, [item]: times } });
  const { house } = houseNow(j);
  const swaps = { ...j.swaps };
  const { [item]: _done, ...short } = j.short;
  for (const block of new Set([...house.cells.values()].filter((p) => [...countPieces([p]).keys()].includes(item)).map((p) => p.block))) {
    const swap = insteadOf({ block: block }, j.wood);
    // (one drawn as that block already swapped: the drawn name is what's changed)
    const drawn = Object.keys(swaps).find((d) => swaps[d] === block) ?? block;
    swaps[drawn] = swap ?? "";
    report(swap ? `I can't get ${block.replace(/_/g, " ")} for my house, so it's ${swap.replace(/_/g, " ")} instead.` : `I can't get ${block.replace(/_/g, " ")} for my house, so it does without.`);
  }
  await saveJob({ swaps, short });
  protectHouses();
}

/** Pieces that won't go in, however often it tried, are left out. */
async function giveUp(j: Job, left: string[]): Promise<void> {
  for (const k of left) failedIn.set(k, (failedIn.get(k) ?? 0) + 1);
  const out = left.filter((k) => (failedIn.get(k) ?? 0) > TRIES);
  if (out.length === 0) return;
  const { house } = houseNow(j);
  console.log(`Building: leaving out ${out.map((k) => `${house.cells.get(k)!.block} at ${worldOf(j.site, cellOf(k))}`).join("; ")}.`);
  for (const k of out) failedIn.delete(k);
  await saveJob({ skipped: [...j.skipped, ...out] });
}

async function afterShift(placed: number): Promise<void> {
  const j = job();
  if (!j || placed === 0) return;
  const { house, order } = houseNow(j);
  const left = stillToPlace(j.site, house, order);
  console.log(`Building: ${placed} pieces in this shift; ${left?.length ?? "?"} of ${order.length} to go.`);
  if (left) chatter(`My house is ${Math.round((100 * (order.length - left.length)) / order.length)}% built (${left.length} of ${order.length} blocks to go).`, "building");
}

/** The last piece is in: its scaffolding down, and the house kept as a place of its own. */
async function finish(j: Job, house: House): Promise<void> {
  const up = await clearScaffolding(j.site, house, () => !isCommandCancelled());
  if (isCommandCancelled()) return;
  if (up > 0) console.log(`Building: ${up} of my scaffolding blocks are still up; they go when I'm idle.`);
  const rest = groundLeft(j.site, house);
  if (rest && rest.empty.length > 0) await makeGround(j.site, house, () => !isCommandCancelled());
  if (isCommandCancelled()) return;
  const design = j.design as Design;
  await addPlace({
    kind: "house",
    name: design.name,
    ...j.site,
    details: { width: house.width, depth: house.depth, height: house.height, description: design.description, design: j.design, swaps: j.swaps, skipped: j.skipped },
  });
  for (const [k, piece] of house.cells) {
    if (!["chest", "barrel"].includes(kindOf(piece.block)!)) continue;
    const b = knownBlock(worldOf(j.site, cellOf(k)));
    if (b) await noteChest(b, "placed");
  }
  await updateMemory({ building: undefined, houseDays: { ...getMemory().houseDays, done: gameDay() } });
  protectHouses();
  failedIn.clear();
  report(`My house is finished! "${design.name}", ${house.width} by ${house.depth}, at ${j.site.x}, ${j.site.y}, ${j.site.z}. Come and see it!`);
  await note(`Finished my house, "${design.name}", at ${j.site.x}, ${j.site.y}, ${j.site.z}.`);
}

/** How its house is coming along, in words; null when there's none. */
export function houseProgress(): string | null {
  const j = job();
  if (!j) return asking ? "a house is being designed for me" : null;
  const { house, order } = houseNow(j);
  const left = stillToPlace(j.site, house, order);
  return `building "${String(j.design["name"])}" (${house.width} by ${house.depth}) at ${j.site.x}, ${j.site.y}, ${j.site.z}${left ? `, ${Math.round((100 * (order.length - left.length)) / order.length)}% done` : ""}`;
}

