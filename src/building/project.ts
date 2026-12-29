// Path: src/building/project.ts
// Building houses. With its chests half full it has something to build
// with: it looks at the ground round its home and what's about, and asks the
// architect for a house (building/architect), living on meanwhile. The house
// is kept in world memory and built in shifts, in turns with its plan:
// the ground first, then load after load of its next pieces, from what the
// world itself says is still missing. What can't be had after a few tries is
// changed for something like it, or left out. The bot checks the result before moving in.

import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { pathing } from "../core/plugins";
import { catalog } from "../core/catalog";
import { Bucket, pendingTasks, type TaskSpec } from "../core/arbiter";
import { KEEP, STOP_COLLECTING } from "../core/limits";
import { currentSignal, isCommandCancelled, runWithSignal } from "../core/commandContext";
import { chatter, report } from "../core/narrator";
import { workingTime } from "../core/daylight";
import { on } from "../core/events";
import { GROWS_BACK, GROWTH } from "../core/growth";
import { forgetBlasted, isBlasted, isTheirs, keepTheirs, noteTheirs, someoneReaches } from "../core/changes";
import { isOwnScaffold } from "../core/scaffold";
import { protectCells } from "../core/movements";
import { overGround } from "../core/overGround";
import { carried, goTo, knownBlock, setUnhem } from "../core/primitives";
import { describeFailure, wasStopped } from "../core/result";
import { loadChests } from "../core/session";
import { forbiddenAt, guessedKeepOutIn } from "../core/forbidden";
import { addPlace, currentWorldId, getMemory, getPlaces, updateMemory, type Place } from "../managers/persistenceManager";
import { currentDimension } from "../actions/perception";
import { pickupNearbyItems } from "../actions/pickup";
import { homeChests, lookIntoAt, noteChest, otherHalf, slotsOf, slotsUsed, storedNear } from "../actions/storage";
import { gameDay, note, renderDay, rawDays, summaries } from "../planner/diary";
import { SMELTING } from "../skills/techTree";
import { basicsFine, comeHome } from "../skills/choreTurns";
import pf from "mineflayer-pathfinder";
import { askForHouse, mayDesign, type Brief, type SiteBrief } from "./architect";
import { homeWindows, postLights } from "./furnish";
import { localShell } from "./blueprint";
import { interior, planProblem } from "./inspection";
import { outfit } from "./outfit";
import { isPrecious, toneOf } from "./tones";
import { mineEntranceWantedNow } from "./mineEntrance";
import { libraryWanted } from "./library";
import { hasBeds, kindById, kindOfOld, nextKind, nextKinds, plotFor, withoutBeds, type Kind, type Needs } from "./kinds";
import { clearAt, clearScaffolding, comeDown, goneFrom, goToHouse, groundLeft, isInPlace, itemCarried, keepHouse, makeGround, putIn, neverBuilt, outOfRoofChannel, stillToPlace, stripLeft, takeOut, toLevel, toMend, unhemmed, visitFloor, worldOf, type Site } from "./construct";
import { cellOf, DesignSchema, layerNow, MAX_HEIGHT, MAX_SIDE, MIN_HEIGHT, MIN_SIDE, shellOnly, turnDesign, turnsToward, type Design, type House } from "./design";
import { billFor, billItem, countPieces, stockFit, type RecipeOf } from "./materials";
import { at, fullBlocks, key as cellKey, kindOf, opposite, type Piece } from "./pieces";
import { biomesRound, cutGrowth, groundRound, lookRound, takeGround } from "./land";
import { bestSite, biggestPlot, FIRST_AWAY_COST, FIRST_HOUSE_REACH, homeCentre, inAMountain, levelled, liveGround, shoreFinder, SITE_RANGE } from "./site";
import { atHand, onSite, bring, emptyIntoDepot, everything, gatherAll, haul, inDepot, isDeep, leavesForStock, leavesOwned, recipes, suppliesNow, usable, useDepot, useLandOf, worthHauling } from "./supply";
import { COVER_BLOCKS, coverDepot, depotStands, depotStock, fromDepot, putUpDepot, takeCoverDown, takeDownDepot } from "./depot";
import { fillHoles, holesToFill } from "./holes";
import { darkRound, lightRound, torchesRound } from "./lights";
import { goHome, moveInto, resetHome, toMoveInto } from "./home";
import { firstHouseBuilt, myHouse, nearMyHouses, setBedCheck, setFirstHouseStep, setNearCheck } from "./myHouse";
import { litBy, renewed } from "./renew";
import { fellTreesOn, makeSpace, SPACE } from "./space";
import { byHouse, resetTidy, takeLeftOvers, tidyScaffolds } from "./tidy";
import { knownToGame, wholeOf, type Whole } from "./whole";

export { wholeOf, withSwaps } from "./whole";

export const BUILD_PREFIX = "building: ";
const SHIFT_MAX_MS = 15 * 60_000;
// A shift ends by itself before that, between two pieces
const SHIFT_MS = 12 * 60_000;

// --- When ---------------------------------------------------------------------------

// Game days before its first building (from its first day in this world),
// and after each one it finishes
const FIRST_WAIT_DAYS = 7;
const WAIT_DAYS = 20;

/** Storage pressure at home. Mine rooms still supply building materials. */
export function chestsFull(): number {
  const shelter = new Set(homeChests());
  const homes = getPlaces("house").filter((h) => {
    const kind = h.details?.["kind"] ?? kindOfOld(String(h.details?.["description"] ?? ""));
    return h.dimension === currentDimension() && (h.details?.["home"] || hasBeds(String(kind)));
  });
  const own = loadChests().filter((c) => {
    if (c.contents === null) return false;
    if (shelter.has(c)) return true;
    return c.own && homes.some((h) =>
      c.dimension === h.dimension && c.x >= h.x && c.x < h.x + Number(h.details?.["width"]) &&
      c.z >= h.z && c.z < h.z + Number(h.details?.["depth"]) && c.y >= h.y - 1 && c.y < h.y + Number(h.details?.["height"])
    );
  });
  const slots = own.reduce((n, c) => n + slotsOf(c), 0);
  return slots === 0 ? 0 : own.reduce((n, c) => n + slotsUsed(c.contents!), 0) / slots;
}

/** How many game days it waits for its next building, with `built` finished. Pure. */
export const waitDays = (built: number): number => (built === 0 ? FIRST_WAIT_DAYS : WAIT_DAYS);

/**
 * True when it's time for a new building: one try a game day, and the wait
 * over, however full its chests are. The wait starts when the last one was
 * finished (or brought up to date), for the first one on its first day here
 * (`first`). Pure.
 */
export function timeToBuild(day: number, days: { asked?: number; done?: number }, built: number, first: number): boolean {
  return days.asked !== day && day - (days.done ?? first) >= waitDays(built);
}

/** Its first day in this world, as far as its diary goes back. */
function firstDay(): number {
  const m = getMemory();
  return Math.min(gameDay(), ...(m.diary ?? []).map((d) => d.day), ...(m.daySummaries ?? []).map((d) => d.day));
}

// --- The house it's on ----------------------------------------------------------------

type Job = NonNullable<ReturnType<typeof getMemory>["building"]>;
const job = (): Job | null => getMemory().building ?? null;
const saveJob = (part: Partial<Job>): Promise<void> => {
  const now = job();
  return now ? updateMemory({ building: { ...now, ...part } }) : Promise.resolve();
};

const GLASS = /glass/;

// Compare the parent materials as well as the shapes. Timber stairs
// and stone stairs have the same collision box but change an entire roof.
function sameMaterial(a: string, b: string): boolean {
  const family = (s: string) => s.replace(/_(stairs|wall|slab|fence)$/, "");
  const timber = (s: string) => /^(stripped_)?(oak|spruce|birch|dark_oak|acacia|jungle|mangrove|cherry|bamboo)(_|$)/.test(s);
  if (kindOf(a) !== kindOf(b) || timber(a) !== timber(b) || GLASS.test(a) !== GLASS.test(b)) return false;
  if (GLASS.test(a)) return true;
  const tone = (s: string) => toneOf(family(s)) ?? (timber(s) ? toneOf(family(s) + "_planks") : null);
  return tone(a) !== null && tone(a) === tone(b);
}
const FULL = new Set<string | null>(["cube", "pillar"]);

/**
 * What a piece is changed for when it can't be had, so the house still looks
 * as it was drawn: the same shape of what else it's made of (`others`, what
 * there's most of first) or of what its `land` is made of, and only then in
 * cobblestone or any wood; null to leave it out. Pure over `exists`.
 */
export function insteadOf(piece: Piece, wood: string, others: string[] = [], land: string | null = null, exists: (block: string) => boolean = () => true): string | null {
  if (piece.block === "bookshelf") return null;
  const kind = kindOf(piece.block);
  if (GLASS.test(piece.block)) return others.find((o) => o !== piece.block && GLASS.test(o) && kindOf(o) === kind) ?? `${wood}_fence`;
  const solid = [...others, ...(land ? [land] : [])].filter((o) => o !== piece.block && o !== "bookshelf" && !GLASS.test(o) && o !== "dirt");
  if (FULL.has(kind)) {
    const full = solid.find((o) => FULL.has(kindOf(o)));
    if (full) return full;
  }
  if (kind === "stairs" || kind === "slab" || kind === "wall") {
    const shaped = (o: string): string => `${o.replace(/_planks$/, "").replace(/bricks$/, "brick").replace(/tiles$/, "tile")}_${kind}`;
    const same = solid.find((o) => kindOf(o) === kind) ?? solid.filter((o) => kindOf(o) === "cube").map(shaped).find((o) => o !== piece.block && exists(o));
    if (same) return same;
  }
  const swap = { cube: "cobblestone", pillar: "cobblestone", stairs: "cobblestone_stairs", slab: "cobblestone_slab", wall: "cobblestone_wall", fence: `${wood}_fence`, door: `${wood}_door` }[kind as string] ?? null;
  return swap === piece.block ? null : swap;
}

// What of a building may come from outside its stock (the rest is changed for what's in stock): every
// such block is a trip, so it's for the local touch only. What its stock makes isn't from outside
const FROM_OUTSIDE = 0.05;
// A later building needs more than this share of the residential slots in use
const CHESTS_FOR_NEXT = 0.5;

/** Count the furniture and the shell together. Reserve the working pieces
 * first. Try another material only if the stock can pay for the whole swap. */
export function fromStock(house: House, wood: string, stock: Map<string, number>, recipeOf: RecipeOf, exists: (block: string) => boolean = () => true, palette?: { structure?: string; fill: string; roof: string }, fixed = new Set<string>()): Record<string, string> {
  const counts = new Map<string, number>();
  for (const piece of house.cells.values()) {
    if (!piece.part) counts.set(piece.block, (counts.get(piece.block) ?? 0) + 1);
  }
  const canSwap = (b: string): boolean => BUILT_WITH.has(kindOf(b)!) && !fixed.has(b) && b !== "bookshelf";
  const blocks = [...counts.keys()].sort((a, b) => Number(canSwap(a)) - Number(canSwap(b)) || counts.get(b)! - counts.get(a)!);
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  const { short, reserved } = stockFit(new Map(blocks.map((b) => [b, counts.get(b)!])), recipeOf, stock);
  let over = [...short.values()].reduce((a, b) => a + b, 0);
  const swaps: Record<string, string> = {};
  const inStock = blocks.filter((b) => !short.has(b) && !isPrecious(b) && BUILT_WITH.has(kindOf(b)!) && b !== "bookshelf");
  const out = blocks.filter((b) => isPrecious(b) || (canSwap(b) && short.has(b)));
  for (const block of out.sort((a, b) => Number(isPrecious(b)) - Number(isPrecious(a)) || (short.get(b) ?? 0) - (short.get(a) ?? 0))) {
    if (!isPrecious(block) && over <= total * FROM_OUTSIDE) break;
    const roof = palette && of(block, palette.roof);
    const options = inStock.filter((b) => !roof || !of(b, palette!.fill));
    if (roof && palette?.structure) options.sort((a, b) => Number(of(a, palette.structure!)) - Number(of(b, palette.structure!)));
    const n = counts.get(block)!;
    const item = billItem(block);
    const kept = reserved.get(item) ?? 0;
    reserved.set(item, kept - n + (short.get(block) ?? 0));
    const replacement = (materials: string[]): string | null => insteadOf({ block }, wood, materials, null, exists);
    const choices = new Set([replacement(options), ...options.map((o) => replacement([o])), replacement([])]);
    let chosen: string | undefined;
    for (const choice of choices) {
      if (!choice || !exists(choice) || choice === block || (!isPrecious(block) && !sameMaterial(block, choice)) || (roof && of(choice, palette!.fill))) continue;
      const next = billItem(choice);
      const was = reserved.get(next) ?? 0;
      reserved.set(next, was + n);
      if (!billFor(reserved, recipeOf, stock).raw.size) {
        chosen = choice;
        break;
      }
      reserved.set(next, was);
    }
    if (!chosen && !isPrecious(block)) {
      reserved.set(item, kept);
      continue;
    }
    swaps[block] = chosen ?? "cobblestone";
    over -= short.get(block) ?? 0;
  }
  return swaps;
}
/** True for a block of that material in any of its forms (planks, their stairs and slabs; a log of the same wood). Pure. */
const stem = (block: string): string => block.replace(/_(planks|log|block|stairs|slab|wall|fence)$/, "").replace(/(brick|tile)s$/, "$1");
const of = (block: string, material: string): boolean => stem(block) === stem(material);

// Materials with another block of the same shape
const BUILT_WITH = new Set(["cube", "pillar", "stairs", "slab", "wall", "fence", "glass", "pane"]);

/** The block of a house its land gives (sand as sandstone), or null. */
function landBlock(site: Site): string | null {
  const ground = groundRound(site);
  const block = ground === "sand" ? "sandstone" : ground === "red_sand" ? "red_sandstone" : ground === "stone" ? "stone" : ground;
  return block && kindOf(block) === "cube" ? block : null;
}

/** A house that stands already (mended, or brought up to date): what's in it stays as it is. */
const stands = (j: Job): boolean => j.mending !== undefined || j.renewing === true;

/** What's still to place: of one being mended, only what an explosion broke; of one brought up to date, what's gone or takes the place of something old. Null when some of it is out of sight. */
const leftOf = (j: Job, house: House, order: string[]): string[] | null =>
  j.mending !== undefined ? toMend(j.site, house, order, ofBuilding(j.design)) : (stands(j) ? goneFrom : stillToPlace)(j.site, house, order);

/** True for a cell of the building itself (not what goes in it), by its drawing. Pure. */
const ofBuilding =
  (design: Record<string, unknown>) =>
  (k: string): boolean => {
    const p = cellOf(k);
    const c = (design["layers"] as string[][] | undefined)?.[p.y]?.[p.z]?.[p.x];
    return c !== undefined && c !== ".";
  };

let read: { of: Job; whole: Whole } | null = null;
const NOTHING: Whole = { decor: new Set(), house: { width: 0, depth: 0, height: 0, cells: new Map() }, order: [], layers: [], walls: 0, stuck: [], problems: [] };

/** The house being built, as it's to be now, and the layers it's built in. */
function houseNow(j: Job): Whole {
  if (read && read.of.design === j.design && read.of.furnishing === j.furnishing && read.of.swaps === j.swaps && read.of.skipped === j.skipped) return read.whole;
  read = { of: j, whole: wholeOf({ ...j, laying: j.mending === undefined }) ?? NOTHING };
  return read.whole;
}

/** A finished house's plans, as they're kept with its place. */
const plansOf = (details: Record<string, unknown> | undefined): { design: unknown; furnishing?: unknown; swaps: Record<string, string>; skipped: string[] } => ({
  design: details?.["design"],
  furnishing: details?.["furnishing"],
  swaps: (details?.["swaps"] as Record<string, string>) ?? {},
  skipped: (details?.["skipped"] as string[]) ?? [],
});

// Putting a house's plans together takes a while, and they're looked at
// often: once for as long as they're the same (a change is a new `details`)
const wholes = new WeakMap<object, Whole | null>();
function wholeAt(p: Place): Whole | null {
  if (!p.details) return wholeOf(plansOf(p.details));
  let whole = wholes.get(p.details);
  if (whole === undefined) wholes.set(p.details, (whole = wholeOf(plansOf(p.details))));
  return whole;
}

/** Keeps its houses (built and being built) from its walks and digging; on joining, and when one changes. */
export function protectHouses(): void {
  keepTheirs();
  const j = job();
  if (j) keepHouse(j.site, houseNow(j).house, "house");
  const waiting = getMemory().deferredLibrary?.building;
  if (waiting) keepHouse(waiting.site, houseNow(waiting).house, "deferred library");
  else protectCells([], "deferred library");
  for (const p of getPlaces("house")) {
    const whole = p.dimension === currentDimension() ? wholeAt(p) : null;
    if (whole) keepHouse(p, whole.house, `house ${p.x},${p.z}`);
  }
}

const STORES = ["chest", "barrel"];

/** Where the chests and barrels of a house's plan stand. */
const chestCellsOf = (site: Site, house: House): Vec3[] =>
  [...house.cells].filter(([, piece]) => !piece.part && STORES.includes(kindOf(piece.block)!)).map(([k]) => worldOf(site, cellOf(k)));

/** Where the chests and barrels of all its finished houses here stand, by their plans. */
export function houseChestCells(): Vec3[] {
  return getPlaces("house").flatMap((p) => {
    const whole = p.dimension === currentDimension() ? wholeAt(p) : null;
    return whole ? chestCellsOf(p, whole.house) : [];
  });
}

/**
 * Every chest and barrel of a house looked into once it's built, furnished,
 * mended or renewed: one only placed was never opened, so it didn't know
 * what's in it, and filled other chests while those stood empty.
 */
async function lookIntoChests(site: Site, house: House): Promise<boolean> {
  let failed = 0;
  const tried = new Set<string>();
  let opened = 0;
  for (const p of chestCellsOf(site, house)) {
    if (isCommandCancelled()) return false;
    if (tried.has(p.toString())) continue;
    if (await lookIntoAt(p)) opened++;
    else failed++;
    tried.add(p.toString());
    // One walk tries both halves. A separate chest beside it gets its own walk.
    const block = knownBlock(p);
    const half = block && otherHalf(block);
    if (half) tried.add(new Vec3(half.x, half.y, half.z).toString());
  }
  if (tried.size) console.log(`Building: looked into ${opened} chests and barrels of the house at ${site.x}, ${site.y}, ${site.z}.`);
  return !failed && !isCommandCancelled();
}

// Where a house's beds go (looked at often: worked out once)
const bedCells = new WeakMap<Whole, string[]>();
function bedStandsIn(site: Site, whole: Whole): boolean {
  let cells = bedCells.get(whole);
  if (!cells) bedCells.set(whole, (cells = [...whole.house.cells].filter(([, piece]) => !piece.part && kindOf(piece.block) === "bed").map(([k]) => k)));
  return cells.some((k) => {
    const b = knownBlock(worldOf(site, cellOf(k)));
    return !b || catalog().isBed(b.name); // out of sight: still believed
  });
}

setBedCheck(() => {
  const j = job();
  if (j && bedStandsIn(j.site, houseNow(j))) return true;
  return getPlaces("house").some((p) => {
    const whole = p.dimension === currentDimension() ? wholeAt(p) : null;
    return whole !== null && bedStandsIn(p, whole);
  });
});

// This far round a house (and over it) it builds from
const ROUND_HOUSE = 2;

/** The ground each of its houses here takes up, built or being built, and which it lives in. */
export function houseGrounds(): Array<{ x: number; z: number; width: number; depth: number; home: boolean }> {
  const j = job();
  return [
    ...(j ? [{ ...j.site, ...sizeOf(j.design), home: false }] : []),
    ...getPlaces("house").filter((p) => p.dimension === currentDimension()).map((p) => ({ x: p.x, z: p.z, ...sizeOf(p.details?.["design"]), home: p.details?.["home"] === true })),
  ];
}

/** True in or right by one of its houses (`round`: this near), built or being built (their lights are in their designs). */
/** True on a house's plot (floor and all), the one it's building too: nothing of its own goes down there (actions/world keepFreeOf). */
const onAPlot = (p: { x: number; y: number; z: number }): boolean => byMyHouse({ x: p.x, y: p.y + 1, z: p.z }, 1);

export function byMyHouse(p: { x: number; y: number; z: number }, round = ROUND_HOUSE): boolean {
  const j = job();
  const houses: Array<Site & { width: number; depth: number; height: number }> = [];
  if (j) houses.push({ ...j.site, ...sizeOf(j.design) });
  for (const h of getPlaces("house")) if (h.dimension === currentDimension()) houses.push({ x: h.x, y: h.y, z: h.z, ...sizeOf(h.details?.["design"]) });
  return houses.some(
    (h) =>
      p.x >= h.x - round && p.x < h.x + h.width + round &&
      p.z >= h.z - round && p.z < h.z + h.depth + round &&
      p.y >= h.y && p.y <= h.y + h.height + ROUND_HOUSE
  );
}

setNearCheck((p, round) => houseGrounds().some((h) => p.x >= h.x - round && p.x < h.x + h.width + round && p.z >= h.z - round && p.z < h.z + h.depth + round));

/** A design's size (none, if it can't be read). */
function sizeOf(design: unknown): { width: number; depth: number; height: number } {
  const read = DesignSchema.safeParse(design);
  return read.success ? { width: read.data.width, depth: read.data.depth, height: read.data.height } : { width: 0, depth: 0, height: 0 };
}

/** What the house it's building still has to have smelted, step by step, and how many of each. */
function smeltsLeft(): Map<string, number> {
  const j = job();
  if (!j) return new Map();
  const { house, order, decor } = houseNow(j);
  const left = (leftOf(j, house, order) ?? order).filter((k) => !decor.has(k));
  // (never from the deep chests in its mine, so what's there saves no smelting:
  // counted, it never made the stone it came short of)
  const { all, far } = everything();
  const near = new Map([...all].map(([name, n]): [string, number] => [name, n - (far.get(name) ?? 0)]).filter(([, n]) => n > 0));
  return billFor(countPieces(left.map((k) => house.cells.get(k)!)), recipes(j.wood), near).smelts;
}

/**
 * What the house it's building still has to have smelted, for its furnaces:
 * the last step that can be done with what there is (`have`), less what
 * they're making already (`making`). `count`: a furnace's batch of it,
 * `total`: all of it.
 */
export function smeltForHouse(have: (item: string) => number, making: (item: string) => number = () => 0): { input: string; output: string; count: number; total: number } | null {
  const left = smeltsLeft();
  for (const [output, count] of [...left].reverse()) {
    const input = SMELTING[output];
    // Each smooth stone in progress has already used one stone from the bill.
    const used = output === "stone" ? Math.min(left.get("smooth_stone") ?? 0, making("smooth_stone")) : 0;
    const n = count - making(output) - used;
    if (input && n > 0 && have(input) > 0) return { input, output, count: Math.min(64, n, have(input)), total: Math.min(n, have(input)) };
  }
  return null;
}

// --- Asking for one -------------------------------------------------------------------

let asking = false;

/** A new connection. */
export function resetBuilding(lookAfter = LOOK_EVERY_MS): void {
  read = null;
  stalled = false;
  inShift = false;
  saidFurnishing = false;
  tooMany = 0;
  hauledFor = -1;
  noDepotUntil = 0;
  smeltingUntil = 0;
  nextSpaceAt = 0;
  useDepot([]);
  resetHome();
  nextLookAt = nextLightAt = Date.now() + lookAfter;
  mendLookedOn = -1;
  noTorchesUntil = 0;
  notToday.clear();
  nextTidyAt = 0;
  resetTidy();
}

/** How big its next house may be: a side of its ground, its garden included, and how high. */
export type Size = { side: number; height: number };

/**
 * Its first house is a small one, the next bigger, and from the third on it
 * may have all the room there is. Never less room than the biggest one
 * before it took, and more while there is more. Pure.
 */
export function sizeOfNext(before: Size[]): Size {
  const part = Math.min(1, (before.length + 1) / GROWN_AT);
  const size = (min: number, max: number, had: number[]): number => Math.min(max, Math.max(Math.round(min + (max - min) * part), ...had.map((n) => n + 1)));
  return { side: size(MIN_SIDE, MAX_SIDE, before.map((h) => h.side)), height: size(MIN_HEIGHT, MAX_HEIGHT, before.map((h) => h.height)) };
}
const GROWN_AT = 3;

/** The kinds of the buildings it has built, in order (those from before kinds were kept guessed). */
function kindsBuilt(): string[] {
  return getPlaces("house").map((p) => String(p.details?.["kind"] ?? kindOfOld(String(p.details?.["description"] ?? ""))));
}

/** What its settlement needs now, from its memory. */
function needsNow(): Needs {
  // The batch list forgets a furnace as soon as it is emptied.
  const installed = new Set(getPlaces("furnace").map(p => `${p.dimension}:${p.x},${p.y},${p.z}`));
  for (const home of getPlaces("house")) {
    const plan = wholeAt(home);
    if (!plan) continue;
    for (const [k, piece] of plan.house.cells) {
      if (piece.block !== "furnace" && piece.block !== "blast_furnace") continue;
      const { x, y, z } = worldOf(home, cellOf(k));
      installed.add(`${home.dimension}:${x},${y},${z}`);
    }
  }
  return { full: chestsFull(), fields: getPlaces("farm").length, furnaces: installed.size };
}

/** Where a kind of building goes: by its fields, by its shelter, or by the house it lives in. */
async function centreFor(kind: Kind): Promise<Site | null> {
  if (kind.near === "fields") {
    const farms = getPlaces("farm").filter((f) => f.dimension === currentDimension());
    if (farms.length > 0) {
      const at = (k: "x" | "y" | "z"): number => Math.round(farms.reduce((n, f) => n + f[k], 0) / farms.length);
      return { x: at("x"), y: at("y"), z: at("z") };
    }
  }
  if (kind.near === "home") {
    const square = kind.id !== "first_home" && (await import("../skills/square")).gatheringCentre();
    if (square) return { x: square.x, y: square.y, z: square.z };
    const h = myHouse();
    const n = (k: string): number => Number(h?.details?.[k] ?? 0);
    if (h) return { x: h.x + Math.floor(n("width") / 2), y: h.y, z: h.z + Math.floor(n("depth") / 2) };
  }
  return homeCentre();
}

/** What there is at a place and to build with there, and what it's been doing; null while it can't see the land there. */
export async function aboutPlace(site: Site): Promise<{ brief: SiteBrief; wood: string } | null> {
  const land = await lookRound(site);
  if (!land || land.tops.size === 0) return null;
  const { supplies, far, wood } = suppliesNow(new Map([...land.found].filter(([item]) => usable(item))));
  const today = rawDays().find((d) => d.day === gameDay());
  const history = [...summaries().slice(-5).map((s) => `Day ${s.day}: ${s.text}`), ...(today ? [`Today: ${renderDay(today)}`] : [])];
  return { brief: { version: bot.version, biomes: biomesRound(site), supplies, farStock: far, blocks: fullBlocks(Object.keys(bot.registry.blocksByName)).join(", "), history }, wood };
}

// The place it has picked for its next house, kept until that's begun
type HousePlace = NonNullable<ReturnType<typeof getMemory>["housePlace"]>;
const middleOf = (p: HousePlace): Site => ({ x: p.site.x + Math.floor(p.side / 2), y: p.site.y, z: p.site.z + Math.floor(p.side / 2) });

/** Looks round its home for the place its next house goes: that comes first, all else goes by it. */
async function pickPlace(): Promise<void> {
  const home = await comeHome();
  if (!home.ok || isCommandCancelled()) return;
  // Up on the ground, where it sees what's round it
  const top = await homeCentre();
  if (top) await goTo(new pf.goals.GoalNear(top.x, top.y, top.z, 2));
  if (isCommandCancelled()) return;
  const first = !firstHouseBuilt();
  // The next mine's entrance goes near the old mine.
  if (!first && mineEntranceWantedNow()) {
    const { entranceSite, noSiteFound } = await import("./mineEntrance");
    const kind = kindById("mine_entrance")!;
    const side = Math.min(MAX_SIDE, plotFor(kind.side[1]));
    const site = await entranceSite(side);
    if (!site) {
      noSiteFound();
      return report("I found no level ground for my next mine's entrance in sight of the old one.");
    }
    await updateMemory({ housePlace: { site, side, height: kind.height[1], kind: kind.id, gathered: true, kit: true } });
    report(`I'm building a mine entrance house at ${site.x}, ${site.y}, ${site.z}. My new mine goes down from inside it.`);
    return;
  }
  // The library has its own turn after scavenging the stronghold and gathering any missing materials.
  const library = !first && libraryWanted() ? kindById("library")! : null;
  // What it builds next, its size by its kind, and near what it serves
  const home0 = await homeCentre();
  const built = first ? [] : kindsBuilt();
  const biomes = home0 ? biomesRound(home0) : "";
  const choices = library ? [library] : nextKinds(built, biomes, needsNow());
  await updateMemory({ houseDays: { ...getMemory().houseDays, asked: gameDay() } });
  const plot = (n: number): number => Math.min(MAX_SIDE, plotFor(n));
  let kind = choices[0]!;
  if (kind.id === "fishing_house") {
    if (home0) {
      const ground = liveGround(home0);
      const shore = shoreFinder();
      const { breathe } = await import("../core/chunks");
      for (let side = plot(kind.side[1]); side >= plot(Math.max(MIN_SIDE, kind.side[0])); side--) {
        const site = bestSite(side, side, home0, SITE_RANGE, ground, undefined, p => !!shore(p, side, side));
        if (site) {
          await updateMemory({ housePlace: { site, side, height: kind.height[1], kind: kind.id } });
          report("I found a bank for my fishing house. I'll gather what I need for it.");
          return;
        }
        await breathe();
        if (isCommandCancelled()) return;
      }
    }
    // Defer it before spending a design request or gathering materials.
    if (!choices[1]) return;
    kind = choices[1];
  }
  const centre = (await centreFor(kind)) ?? home0;
  const ground = centre && liveGround(centre);
  const least = plot(Math.max(MIN_SIDE, kind.side[0]));
  const most = plot(kind.side[1]);
  const high = kind.height[1];
  const near = first ? (n: number): number => n + FIRST_HOUSE_REACH : SITE_RANGE;
  let side = centre && ground ? biggestPlot(least, most, centre, near, ground) : 0;
  let site = centre && ground && side > 0 ? bestSite(side, side, centre, typeof near === "number" ? near : near(side), ground, first ? FIRST_AWAY_COST : undefined) : null;
  if (first && !site && centre && ground) {
    console.log("Building: no ground for my first house right by my shelter; looking further off.");
    side = biggestPlot(least, most, centre, SITE_RANGE, ground);
    site = side > 0 ? bestSite(side, side, centre, SITE_RANGE, ground, FIRST_AWAY_COST) : null;
  }
  // Nothing that near (round a settlement its land is all built on, fields,
  // roads and houses: no farmhouse was built for days), further off a step
  // at a time; the walk there still weighs as ever
  for (const far of FURTHER_RANGES) {
    if (site || !centre || !ground) break;
    side = biggestPlot(least, most, centre, far, ground);
    site = side > 0 ? bestSite(side, side, centre, far, ground) : null;
    if (site) console.log(`Building: no ground for a ${kind.name} within ${SITE_RANGE} blocks of where it goes; found some within ${far}.`);
  }
  if (!site) {
    report(`My chests are full enough to build a ${kind.name}, but I found no ground for one near where it goes.`);
    return;
  }
  await updateMemory({ housePlace: { site, side, height: high, kind: kind.id } });
  console.log(`Building: a place for a ${kind.name} up to ${side} by ${side} and ${high} high at ${atSite(site)}. ${biomesRound(middleOf({ site, side, height: high }))}`);
  report(`Next I'm building a ${kind.name}: ${kind.job.toLowerCase()} I found a place for it at ${site.x}, ${site.y}, ${site.z}. First I'm collecting some of what there is round there.`);
}

// How far off it looks for a place for a building when there's none within SITE_RANGE
const FURTHER_RANGES = [75, 100, 125, 150];

// Slots of its bag left free, and this many tries to get there
const SPARE_SLOTS = 4;
let noWayThere = 0;

// Reserve the time before leaving. Even if the process exits on a trip,
// a restart cannot give that building another five minutes.
async function decorationTrip<T>(plan: HousePlace | Job, run: () => Promise<T>): Promise<T> {
  const left = plan.decorationMs ?? STOP_COLLECTING.decorationMs;
  const save = async (ms: number): Promise<void> => {
    if ("design" in plan) {
      if (job()?.design === plan.design) await saveJob({ decorationMs: ms });
    } else {
      const current = getMemory().housePlace;
      if (current?.site === plan.site) await updateMemory({ housePlace: { ...current, decorationMs: ms } });
    }
  };
  await save(0);
  const start = Date.now();
  const clock = new AbortController();
  const timer = setTimeout(() => clock.abort(), left);
  const parent = currentSignal();
  try {
    return await runWithSignal(parent ? AbortSignal.any([parent, clock.signal]) : clock.signal, run);
  } finally {
    clearTimeout(timer);
    await save(clock.signal.aborted ? 0 : Math.max(0, left - (Date.now() - start)));
  }
}

async function collectFor(place: HousePlace): Promise<void> {
  const done = place.decorationMs === 0 || await decorationTrip(place, () => samples(place));
  const current = getMemory().housePlace;
  if (current?.site === place.site && (done || current.decorationMs === 0)) await updateMemory({ housePlace: { ...current, gathered: true } });
}

/**
 * Collects some of everything its house could use that there is round its
 * place, whatever that is there, and puts it in its chests. One bagful,
 * shared out between them: as much of it as it gets, it needn't be all.
 */
async function samples(place: HousePlace): Promise<boolean | void> {
  const until = Date.now() + SHIFT_MS;
  const goOn = (): boolean => !isCommandCancelled() && Date.now() < until && workingTime() && bot.inventory.emptySlotCount() > SPARE_SLOTS;
  const { putAwayHaul } = await import("../skills/homeChores");
  await (await import("../skills/mine")).upFromTheMine();
  if (isCommandCancelled()) return;
  if (bot.inventory.emptySlotCount() < LOAD_SLOTS) await putAwayHaul();
  const middle = middleOf(place);
  const { goToKnown } = await import("../actions/goToKnown");
  const there = isCommandCancelled() ? null : await goToKnown(new Vec3(middle.x, middle.y + 1, middle.z));
  if (!there || isCommandCancelled() || wasStopped(there)) return;
  const land = there.ok ? await lookRound(middle, goOn) : null;
  if (!there.ok && ++noWayThere < TRIES) return console.log(`Building: I can't get to the place for my house (${describeFailure(there)}).`);
  if (there.ok && !land) return; // (night, or its time's up: another time)
  noWayThere = 0;
  // What there's least of first: that's what makes the place its own
  const kinds = [...(land?.found ?? [])].filter(([item]) => usable(item)).sort((a, b) => a[1] - b[1]);
  console.log(`Building: round my house's place there is ${kinds.map(([item, n]) => `${n} ${item}`).join(", ") || "nothing it could use"}.`);
  const got: string[] = [];
  for (const [i, [item, most]] of kinds.entries()) {
    if (!goOn()) break;
    const slots = Math.max(1, Math.floor((bot.inventory.emptySlotCount() - SPARE_SLOTS) / (kinds.length - i)));
    const had = carried(item);
    const want = had + Math.min(most, slots * stack(item));
    const short = (): number => want - carried(item);
    if (GROWS_BACK.test(item)) await cutGrowth(item, short, middle, goOn);
    else await takeGround(item, short, middle, goOn, land);
    if (carried(item) > had) got.push(`${carried(item) - had} ${item.replace(/_/g, " ")}`);
  }
  if (isCommandCancelled()) return;
  if (got.length > 0) await putAwayHaul([]);
  if (isCommandCancelled()) return;
  if (got.length > 0) report(`For my house I collected ${got.join(", ")}.`);
  return true;
}

// Before a building is asked for: a reserve of this much wood, and this many
// leaves, so the request has some to count on (a house drawn from a stock of
// stone alone has no timber, no shutters and no green; the trees round there
// are offered too). What its drawing then takes over that is cut once it's
// drawn, and only that (it cut 128 before a house of 64)
const LOGS_FIRST = 42;
const LEAVES_FIRST = 64;
// Shifts it spends on that before it asks with what it has
const KIT_SHIFTS = 4;

/** Stocks up on wood (till it has LOGS_FIRST logs, in its chests and on it) and on leaves cut with shears, then marks its place ready to ask for. */
async function kitFor(place: HousePlace): Promise<void> {
  const home = await comeHome();
  if (!home.ok || isCommandCancelled()) return;
  const { woodStored } = await import("../skills/woodStock");
  const shifts = place.kitTries ?? 0;
  // What it carries counts (cut off and gone on with, it cut it all again), and it cuts
  // only what this is short of, never its whole stock of wood (290 logs for a house of 125)
  const onMe = (): number => bot.inventory.items().filter((i) => catalog().isLog(i.name)).reduce((n, i) => n + i.count, 0);
  const have = (): number => woodStored().logs + onMe();
  if (have() < LOGS_FIRST && shifts < KIT_SHIFTS) {
    if (shifts === 0) report(`Before I have my house designed I'm cutting a little wood: ${LOGS_FIRST} logs to start with (I have ${have()}); the rest once I know what it takes.`);
    const { gatherWood } = await import("../actions/gatherWood");
    await gatherWood(LOGS_FIRST - have());
    if (isCommandCancelled()) return;
  }
  if (onMe() > 0) {
    const { putAwayHaul } = await import("../skills/homeChores");
    await putAwayHaul([]);
    if (isCommandCancelled()) return;
  }
  console.log(`Building: wood first: ${woodStored().logs} of ${LOGS_FIRST} logs in my chests, ${onMe()} on me.`);
  if (have() < LOGS_FIRST && shifts < KIT_SHIFTS) return void (await updateMemory({ housePlace: { ...place, kitTries: shifts + 1 } }));
  const short = LEAVES_FIRST - leavesOwned();
  if (short > 0 && workingTime() && place.decorationMs !== 0) {
    await (await import("../skills/mine")).upFromTheMine();
    if (isCommandCancelled()) return;
    const got = await decorationTrip(place, () => leavesForStock(short));
    if (isCommandCancelled()) return;
    console.log(`Building: leaves first: cut ${got}, ${leavesOwned()} of ${LEAVES_FIRST} now.`);
    if (got > 0) {
      const { putAwayHaul } = await import("../skills/homeChores");
      await putAwayHaul([]);
      if (isCommandCancelled()) return;
    }
  }
  const current = getMemory().housePlace;
  if (current?.site === place.site) await updateMemory({ housePlace: { ...current, kit: true } });
}

/** Looks at its place once more and sends off for a house for it; it comes while it lives on. */
async function askForOne(place: HousePlace): Promise<void> {
  const middle = middleOf(place);
  await (await import("../skills/mine")).upFromTheMine();
  if (isCommandCancelled()) return;
  const { goToKnown } = await import("../actions/goToKnown");
  const there = await goToKnown(new Vec3(middle.x, middle.y + 1, middle.z));
  if (isCommandCancelled() || wasStopped(there)) return;
  await updateMemory({ houseDays: { ...getMemory().houseDays, designed: gameDay() } });
  const about = await aboutPlace(middle);
  if (isCommandCancelled()) return;
  if (!about) return console.log("Building: I can't see the land round my house's place; I'll ask another day.");
  const before = getPlaces("house").map((p) => `${p.name ?? "a house"}: ${String(p.details?.["description"] ?? "")}`);
  const { wood } = about;
  const kind = kindById(place.kind) ?? nextKind(kindsBuilt(), about.brief.biomes, needsNow());
  const draw = { seed: currentWorldId() ?? "world", turn: before.length };
  const brief: Brief = { ...about.brief, size: { side: place.side, height: place.height }, before, kind, draw };
  const world = currentWorldId();
  const current = () => {
    const pending = getMemory().housePlace;
    return world === currentWorldId() && pending?.kind === place.kind && !!pending &&
      atSite(pending.site) === atSite(place.site) && !getMemory().houseDesign && !job();
  };
  if (!current()) return;
  asking = true;
  // Reserve the request before sending it. After a crash the plot can still
  // get a local plan even if this call used up the building budget.
  try {
    if (!place.designRequested) await updateMemory({ housePlace: { ...place, designRequested: true } }, true);
    if (!current() || isCommandCancelled()) {
      asking = false;
      return;
    }
  } catch (error) {
    asking = false;
    throw error;
  }
  if (!place.designRequested) report("I'm planning a " + kind.name + " for this spot.");
  const request = place.designRequested ? Promise.resolve(null) : askForHouse(brief, wood);
  void request.catch((error: Error) => {
    console.error("Building: using a local plan after a design error:", error.message);
    return null;
  }).then(async drawing => {
    if (!current()) return;
    const plan = await preparePlan(drawing, kind, wood, brief, current);
    if (!plan || !current()) return;
    await updateMemory({ houseDesign: { ...plan, decorationMs: place.decorationMs, wood, kind: kind.id } });
    await begin();
  }).catch((error: Error) => console.error("Building: preparing the drawing failed:", error.message))
    .finally(() => (asking = false));
}


async function preparePlan(drawn: Design | null, kind: Kind, wood: string, brief: Brief, current: () => boolean) {
  const { side, height } = brief.size;
  for (const custom of [true, false]) {
    if (!current()) return null;
    const candidate = custom ? drawn : localShell(kind, side, height, wood, brief.supplies.stock);
    if (!candidate) continue;
    if (candidate.width > side || candidate.depth > side || candidate.height > height ||
        candidate.width < MIN_SIDE || candidate.depth < MIN_SIDE || candidate.height < MIN_HEIGHT) continue;
    let turned = await facingWhatItServes(candidate);
    if (kind.id === "mine_entrance") {
      const { newMineDirection, withStairsOpen } = await import("./mineEntrance");
      const dir = await newMineDirection();
      if (dir) turned = withStairsOpen(turned, dir);
    }
    const shell = postLights(shellOnly(turned), knownToGame);
    const home = hasBeds(kind.id);
    const design = home ? homeWindows(shell, knownToGame) : shell;
    // Retry without optional furniture before giving up a usable shell.
    for (const simple of [false, true]) {
      const furnishing = outfit(design, kind.id, knownToGame, simple);
      const whole = wholeOf({ design, furnishing });
      if (!whole) continue;
      const problem = whole.problems[0] ?? (whole.stuck.length ? "unsupported blocks" : planProblem(whole.house, kind.id, home));
      if (!problem) return { design: { ...design, reviewed: true }, furnishing };
      console.log("Building: revising " + kind.name + " locally: " + problem);
    }
  }
  return null;
}

/**
 * The design turned so a way out of it faces what it serves (its fields,
 * its shelter or its home, `centreFor`), from the middle of its place,
 * before anything goes by it: drawn, its door was on whatever side the
 * architect liked, and a field shed turned its back on its field. Its
 * furniture is fitted after the turn.
 */
async function facingWhatItServes(design: Design): Promise<Design> {
  const place = getMemory().housePlace;
  const kind = place && kindById(place.kind);
  // (a mine entrance turns its back to where its stairs go: its door away from them)
  const away = kind?.id === "mine_entrance" ? await (await import("./mineEntrance")).newMineDirection() : null;
  const back: Record<string, { x: number; z: number }> = { north: { x: 0, z: -1 }, south: { x: 0, z: 1 }, east: { x: 1, z: 0 }, west: { x: -1, z: 0 } };
  const water = place?.kind === "fishing_house" ? shoreFinder()(place.site, place.side, place.side) : null;
  const served = water ?? (away && place ? { x: middleOf(place).x - back[away]!.x * 10, y: place.site.y, z: middleOf(place).z - back[away]!.z * 10 } : kind ? await centreFor(kind) : null);
  const house = wholeOf({ design })?.house;
  if (!place || !served || !house) return design;
  const middle = middleOf(place);
  const turns = turnsToward(house, served.x - middle.x, served.z - middle.z);
  if (turns === 0) return design;
  console.log(`Building: "${design.name}" turned ${turns * 90} degrees clockwise, its door toward what it serves at ${served.x}, ${served.z}.`);
  return turnDesign(design, turns);
}

let noPlace = 0;

/** Takes the house it has a design for on: its place picked for its size, and kept. */
async function begin(): Promise<void> {
  const waiting = getMemory().houseDesign;
  const read = DesignSchema.safeParse(waiting?.design);
  if (!waiting || !read.success) return void (await updateMemory({ houseDesign: undefined }));
  const design = read.data;
  const { house, order, layers, stuck, problems } = wholeOf({ design, furnishing: waiting.furnishing }) ?? NOTHING;
  if (problems.length > 0) console.log(`Building: read "${design.name}" as well as it can be: ${problems.join("; ")}.`);
  const { wood } = waiting;
  const home = await homeCentre();
  const ground = home && liveGround(home);
  // In the middle of the place it was designed for; another only if that's no good any more
  const place = getMemory().housePlace;
  // (its place's ground is read from the place's own height: a mine entrance
  // stood on a hill 20 over its home, out of reach of a look from there)
  const placeGround = place ? liveGround(place.site) : ground;
  const inIt = place && placeGround && house.width <= place.side && house.depth <= place.side ? { x: place.site.x + Math.floor((place.side - house.width) / 2), z: place.site.z + Math.floor((place.side - house.depth) / 2) } : null;
  const level = inIt && placeGround ? levelled(inIt.x, inIt.z, house.width, house.depth, placeGround) : null;
  // (a mine entrance goes only where it was designed for, never near home)
  const anywhere = (place?.kind ?? waiting.kind) !== "mine_entrance";
  let site = inIt && level ? { ...inIt, y: level.y } : null;
  if ((place?.kind ?? waiting.kind) === "fishing_house") {
    // A narrower drawing can leave too much land between its door and the water.
    const shore = shoreFinder();
    if (!site || !shore(site, house.width, house.depth)) {
      site = null;
      if (place && placeGround) {
        for (let x = place.site.x; !site && x + house.width <= place.site.x + place.side; x++) {
          for (let z = place.site.z; z + house.depth <= place.site.z + place.side; z++) {
            const fit = levelled(x, z, house.width, house.depth, placeGround);
            if (fit && shore({ x, y: fit.y, z }, house.width, house.depth)) {
              site = { x, y: fit.y, z };
              break;
            }
          }
        }
      }
    }
  } else if (!site && anywhere && home && ground) site = bestSite(house.width, house.depth, home, SITE_RANGE, ground);
  if (!site) {
    // (out of sight of its home by now: when it's back; not over and over)
    if (++noPlace < TRIES) return;
    noPlace = 0;
    report("There's no ground near my home any more for the house I had designed.");
    return void (await updateMemory({ houseDesign: undefined, housePlace: undefined }));
  }
  noPlace = 0;
  // All but FROM_OUTSIDE of it from what's in stock: what's over that from outside is changed
  const swaps = fromStock(house, wood, atHand(new Vec3(site.x, site.y, site.z), true), recipes(wood), knownToGame, design.palette ?? undefined);
  if (Object.keys(swaps).length > 0) console.log(`Building: from stock instead of gathering: ${Object.entries(swaps).map(([a, b]) => `${a} as ${b}`).join(", ")}.`);
  await updateMemory({ houseDesign: undefined, housePlace: undefined, building: { decorationMs: waiting.decorationMs ?? place?.decorationMs, design: design as unknown as Record<string, unknown>, ...(getMemory().houseDesign?.furnishing ? { furnishing: getMemory().houseDesign!.furnishing } : {}), ...(waiting.kind ? { kind: waiting.kind } : {}), site, wood, day: gameDay(), swaps, skipped: [], short: {} } });
  protectHouses();
  if (stuck.length > 0) console.log(`Building: nothing to place these against: ${stuck.join("; ")}.`);
  report(`I'm going to build "${design.name}": ${house.width} by ${house.depth} and ${house.height} high, ${order.length} blocks in ${layers.length} layers, at ${site.x}, ${site.y}, ${site.z}. ${design.description}`);
  await note(`Started building a house, "${design.name}" (${house.width} by ${house.depth}), at ${site.x}, ${site.y}, ${site.z}.`);
}

// --- Building it ------------------------------------------------------------------------

// --- Mending ----------------------------------------------------------------------------

// Between looks at its houses (and before the first one: its paintings come
// into sight a little after the blocks)
const LOOK_EVERY_MS = 60_000;
// With more than this much of it gone, someone took it down: it's not put up again
const MOST_GONE = 0.5;
let nextLookAt = 0;
let nextLightAt = 0;
// The game day it last looked whether a house needs mending
let mendLookedOn = -1;
// Houses something couldn't be put back in, and the game day: again on another
const notToday = new Map<string, number>();
const atSite = (p: Site): string => `${p.x},${p.y},${p.z}`;

/** True for a place in a house's box, or a little under it. */
const inHouse = (site: Site, house: House, p: Site): boolean =>
  p.x >= site.x && p.x < site.x + house.width && p.z >= site.z && p.z < site.z + house.depth && p.y >= site.y - UNDER_HOUSE && p.y < site.y + house.height;
const UNDER_HOUSE = 4;

/** True when an explosion broke some of the house it's mending. */
const blastedIn = (j: Job): boolean => (getMemory().blasted ?? []).length > 0 && [...houseNow(j).house.cells.keys()].some((k) => isBlasted(worldOf(j.site, cellOf(k))));

/** True when some of its building never went in and still can (a roof's ridge of logs: construct's neverBuilt). */
const owedIn = (j: Job): boolean => {
  const { house, order } = houseNow(j);
  return (neverBuilt(j.site, house, order, ofBuilding(j.design)) ?? []).length > 0;
};

/** The wood a design is made with (its recipes' planks). */
const woodOf = (design: Design): string => design.key.map((k) => k.block.match(/^(dark_oak|oak|spruce|birch|jungle|acacia|mangrove|cherry)_/)?.[1]).find((w) => w !== undefined) ?? "oak";

/** The beds standing in a finished building, as far as it can see (out of sight: none known). */
function bedsIn(p: Place): Vec3[] {
  const d = p.details ?? {};
  const [w, dp, h] = [Number(d["width"] ?? 0), Number(d["depth"] ?? 0), Number(d["height"] ?? 0)];
  const out: Vec3[] = [];
  for (let y = 0; y < h; y++) for (let z = 0; z < dp; z++) for (let x = 0; x < w; x++) {
    const at = new Vec3(p.x + x, p.y + y, p.z + z);
    if (knownBlock(at)?.name.endsWith("_bed")) out.push(at);
  }
  return out;
}

/** A finished building that isn't a home with a bed in it or in its plan (only homes have beds); null when there's none. */
function houseWithABed(): Place | null {
  return (
    getPlaces("house").find((p) => {
      if (p.dimension !== currentDimension() || p.details?.["kind"] === undefined || hasBeds(String(p.details["kind"]))) return false;
      return withoutBeds((p.details["furnishing"] as Record<string, unknown>) ?? {}) !== p.details["furnishing"] || bedsIn(p).length > 0;
    }) ?? null
  );
}

/** Its beds taken out of a building that isn't a home, there, and then out of its plan, so they aren't put back. */
async function bedOut(p: Place): Promise<void> {
  const whole = wholeAt(p);
  if (whole && !(await goToHouse(p, whole.house))) return;
  for (const at of bedsIn(p)) {
    if (isCommandCancelled()) return;
    // (a bed's two halves go together)
    if (knownBlock(at)?.name.endsWith("_bed")) await clearAt(at, p.y + 1);
  }
  if (isCommandCancelled()) return;
  if (bedsIn(p).length > 0) {
    report(`I couldn't take the bed out of "${p.name ?? "my building"}" yet.`);
    return;
  }
  const furnishing = withoutBeds((p.details?.["furnishing"] as Record<string, unknown>) ?? {});
  if (furnishing !== p.details?.["furnishing"]) {
    await addPlace({ ...p, details: { ...p.details, furnishing } });
    protectHouses();
  }
  report(`I took the bed out of "${p.name ?? "my building"}": nobody sleeps there.`);
}

/**
 * A finished house of its own that an explosion broke (a creeper's hole), as
 * the job to mend it from its saved plan; null when there's none, or it's out
 * of sight. What's gone or different any other way, someone changed: that
 * stays (core/changes). Looks once in a while.
 */
function houseToMend(): Job | null {
  // (once a game day, and not right after joining: it's no hurry, and every
  // house's plan is put together to look)
  if (Date.now() < nextLookAt || mendLookedOn === gameDay()) return null;
  mendLookedOn = gameDay();
  for (const p of getPlaces("house")) {
    const site = { x: p.x, y: p.y, z: p.z };
    if (p.dimension !== currentDimension() || notToday.get(atSite(site)) === gameDay()) continue;
    const plans = plansOf(p.details);
    const design = DesignSchema.safeParse(plans.design);
    const whole = wholeAt(p);
    if (!design.success || !whole) continue;
    const { house, order } = whole;
    const gone = toMend(site, house, order, ofBuilding(design.data as unknown as Record<string, unknown>));
    if (!gone) continue;
    // What still stands wasn't broken after all, or is back: changed later, it stays changed
    const still = new Set(gone.map((k) => `${worldOf(site, cellOf(k))}`));
    void forgetBlasted((b) => inHouse(site, house, b) && !still.has(`${new Vec3(b.x, b.y, b.z)}`) && (b.y >= site.y || gone.length === 0));
    if (gone.length === 0) continue;
    if (gone.length > order.length * MOST_GONE) {
      console.log(`Building: ${gone.length} of ${order.length} blocks of "${design.data.name}" are gone; leaving it as it is.`);
      notToday.set(atSite(site), gameDay());
      continue;
    }
    console.log(`Building: ${gone.length} blocks are gone from "${design.data.name}": ${gone.slice(0, 10).map((k) => `${house.cells.get(k)!.block} at ${worldOf(site, cellOf(k))}`).join("; ")}.`);
    return { design: design.data as unknown as Record<string, unknown>, ...(plans.furnishing ? { furnishing: plans.furnishing as Record<string, unknown> } : {}), site, wood: String(p.details?.["wood"] ?? woodOf(design.data)), day: gameDay(), swaps: plans.swaps, skipped: plans.skipped, short: {}, mending: gone.length };
  }
  return null;
}

/** The last of it is back: the house stays the place it was. */
async function mended(j: Job, house: House): Promise<void> {
  await clearScaffolding(j.site, house, () => !isCommandCancelled());
  if (isCommandCancelled()) return;
  const place = getPlaces("house").find((p) => atSite(p) === atSite(j.site));
  const without = j.skipped.length - ((place?.details?.["skipped"] as string[]) ?? []).length;
  if (without > 0) notToday.set(atSite(j.site), gameDay());
  for (const [k, piece] of house.cells) {
    const b = ["chest", "barrel"].includes(kindOf(piece.block)!) ? knownBlock(worldOf(j.site, cellOf(k))) : null;
    if (b) await noteChest(b, "placed");
  }
  await lookIntoChests(j.site, house);
  await updateMemory({ building: undefined });
  protectHouses();
  failedIn.clear();
  startsOf.clear();
  const name = String(j.design["name"]);
  report(without > 0 ? `I mended "${name}" as far as I could; ${without} of its blocks have to wait.` : `"${name}" is whole again: I put back ${j.mending} block${j.mending === 1 ? "" : "s"}.`);
  await note(`Mended my house "${name}" (${j.mending} blocks were gone).`);
}

// --- Light round it ----------------------------------------------------------------------

// With no torches to be had, or no way there, it tries again this much later
const NO_TORCHES_MS = 10 * 60_000;
let noTorchesUntil = 0;

/** Puts torches up all round a house where they're wanted. How many went up. */
async function lightIt(site: Site, whole: House, name: string, wood: string, goOn: () => boolean): Promise<number> {
  if (Date.now() < noTorchesUntil) return 0;
  const dark = darkRound({ ...site, width: whole.width, depth: whole.depth, height: whole.height });
  if (dark.length === 0) return 0;
  if (carried("torch") < dark.length) await bring(new Map([["torch", dark.length]]), wood);
  if (carried("torch") === 0 || !goOn()) {
    if (goOn()) noTorchesUntil = Date.now() + NO_TORCHES_MS;
    return 0;
  }
  if (!(await goToHouse(site, whole))) {
    if (goOn()) noTorchesUntil = Date.now() + NO_TORCHES_MS;
    return 0;
  }
  const placed = await lightRound(dark, goOn);
  console.log(`Building: ${placed} of ${dark.length} torches up round "${name}".`);
  if (placed > 0) chatter(`Put up ${placed} torch${placed === 1 ? "" : "es"} round "${name}", so nothing spawns by it.`, "building");
  else if (goOn()) noTorchesUntil = Date.now() + NO_TORCHES_MS;
  return placed;
}

/** A finished house with somewhere dark by it; null when there's none, or it's out of sight. Looks once in a while. */
function houseToLight(): Place | null {
  if (Date.now() < Math.max(nextLightAt, noTorchesUntil)) return null;
  const dark = getPlaces("house").find((p) => p.dimension === currentDimension() && darkRound({ x: p.x, y: p.y, z: p.z, ...sizeOf(p.details?.["design"]) }).length > 0);
  if (!dark) nextLightAt = Date.now() + LOOK_EVERY_MS;
  return dark ?? null;
}

async function lightHouse(p: Place): Promise<void> {
  const whole = wholeOf(plansOf(p.details));
  if (!whole) return;
  await (await import("../skills/mine")).upFromTheMine();
  if (isCommandCancelled()) return;
  await lightIt({ x: p.x, y: p.y, z: p.z }, whole.house, p.name ?? "my house", String(p.details?.["wood"] ?? "oak"), () => !isCommandCancelled());
  nextLightAt = Math.max(nextLightAt, Date.now() + LOOK_EVERY_MS);
}

// --- Room round it -----------------------------------------------------------------------

// Once it couldn't go on with one, the next try is this much later
const NO_SPACE_MS = 10 * 60_000;
let nextSpaceAt = 0;

/** A finished house that hasn't been given its room yet (once each: what's put there later stays). */
const houseToClear = (): Place | null =>
  // (`leafed`: done since leaves and logs round it go too; houses spaced before that get one more go)
  Date.now() < nextSpaceAt ? null : (getPlaces("house").find((p) => p.dimension === currentDimension() && (p.details?.["spaced"] !== true || p.details?.["leafed"] !== true)) ?? null);

/** A finished house it hasn't tidied up round yet: before its space is cleared, so what's put there later stays. */
const houseToTidy = (): Place | null =>
  Date.now() < nextTidyAt ? null : (getPlaces("house").find((p) => p.dimension === currentDimension() && p.details?.["tidied"] !== true && p.details?.["spaced"] !== true && knownBlock(new Vec3(p.x, p.y, p.z))) ?? null);
let nextTidyAt = 0;

/** What it put down to build a house taken away again, and its scaffolding. */
async function tidyUp(p: Place): Promise<void> {
  const until = Date.now() + SHIFT_MS;
  const goOn = (): boolean => !isCommandCancelled() && Date.now() < until;
  nextTidyAt = Date.now() + NO_SPACE_MS;
  const whole = wholeOf(plansOf(p.details));
  await (await import("../skills/mine")).upFromTheMine();
  if (!whole || !goOn() || !(await goToHouse({ x: p.x, y: p.y, z: p.z }, whole.house))) return;
  const { width, depth, height } = whole.house;
  const box = { x: p.x, y: p.y, z: p.z, width, depth, height };
  await takeLeftOvers(box, goOn);
  // (what's further off is the scaffolding chore's: gone after from here, one
  // house's tidying walked all the land, cut off each night before it was done)
  await tidyScaffolds(goOn, byHouse(box));
  if (!goOn()) {
    nextTidyAt = 0;
    return;
  }
  await updateMemory({ places: getPlaces().map((q) => (q.kind === "house" && q.dimension === p.dimension && atSite(q) === atSite(p) ? { ...q, details: { ...q.details, tidied: true } } : q)) });
}

async function clearRound(p: Place): Promise<void> {
  const whole = wholeOf(plansOf(p.details));
  if (!whole) return void (nextSpaceAt = Infinity);
  const until = Date.now() + SHIFT_MS;
  const goOn = (): boolean => !isCommandCancelled() && Date.now() < until;
  const site = { x: p.x, y: p.y, z: p.z };
  await (await import("../skills/mine")).upFromTheMine();
  if (!goOn()) return;
  const { width, depth, height } = whole.house;
  const did = await makeSpace({ ...site, width, depth, height }, goOn, () => goToHouse(site, whole.house));
  if (isCommandCancelled()) return;
  if (!did) return void (nextSpaceAt = Date.now() + NO_SPACE_MS);
  // (its torches stood on what was dug away)
  nextLightAt = 0;
  // Done, or as far as it can be: the rest doesn't go
  if (did.left > 0 && did.moved > 0) return;
  // (short of the ground there is round here: that may come)
  if (did.left > 0 && did.short) return void (nextSpaceAt = Date.now() + NO_SPACE_MS);
  if (p.details?.["finishPaths"] === true) {
    await (await import("../skills/roads")).pathsToDoors(site, whole.house, goOn);
    if (!goOn()) return;
  }
  // (in its place among the others: the last house is the one it moves into)
  await updateMemory({ places: getPlaces().map((q) => (q.kind === "house" && q.dimension === p.dimension && atSite(q) === atSite(site) ? { ...q, details: { ...q.details, finishPaths: false, spaced: true, leafed: true } } : q)) });
  report(did.left === 0 ? `There are ${SPACE} clear blocks all round "${p.name ?? "my house"}" now.` : `I cleared round "${p.name ?? "my house"}" as far as I could; ${did.left} blocks wouldn't go.`);
}

// --- Bringing its home up to date ---------------------------------------------------------

/** Its home, if it's from before houses were furnished by a plan of their own and it can be reviewed today. */
function houseToRenew(): Place | null {
  const home = myHouse();
  if (!home || home.details?.["furnishing"] !== undefined) return null;
  return home.details?.["renewal"] || getMemory().houseDays?.furnished !== gameDay() ? home : null;
}

/** Check a new layout before scheduling any work on an older home. */
async function planRenewal(home: Place): Promise<void> {
  const there = await goHome();
  if (!there.ok || isCommandCancelled()) return;
  const design = DesignSchema.safeParse(home.details?.["design"]);
  if (!design.success) return;
  const wood = String(home.details?.["wood"] ?? woodOf(design.data));
  const next = renewed(design.data, wood, knownToGame);
  if (!next) return console.log(`Building: no character left in the key of "${design.data.name}" for its fences.`);
  report(`I'm planning new furniture, windows and lights for "${design.data.name}".`);
  await updateMemory({ houseDays: { ...getMemory().houseDays, furnished: gameDay() } });
  for (const simple of [false, true]) {
    const furnishing = outfit(next.design, "first_home", knownToGame, simple);
    const whole = wholeOf({ design: next.design, furnishing });
    if (!whole || whole.problems.length || whole.stuck.length || planProblem(whole.house, "first_home", true)) continue;
    const now = getPlaces("house").find((p) => atSite(p) === atSite(home));
    if (!now || isCommandCancelled() || now.details?.["furnishing"]) return;
    await addPlace({ ...now, details: { ...now.details, wood, renewal: { ...next, furnishing } } });
    return;
  }
  report("I couldn't find room for the furniture and a clear path. I'll leave the house as it is.");
}

/** On with it, by the plan that's kept. */
async function startRenewing(home: Place): Promise<void> {
  if (!job()) {
    const { design, furnishing: plan, was } = home.details!["renewal"] as { design: Record<string, unknown>; furnishing: Record<string, unknown>; was: Record<string, string> };
    const { swaps, skipped } = plansOf(home.details);
    await updateMemory({ building: { design, furnishing: plan, site: { x: home.x, y: home.y, z: home.z }, wood: String(home.details?.["wood"] ?? "oak"), day: gameDay(), swaps, skipped, short: {}, renewing: true, was } });
    const whole = wholeOf(job()!);
    if (whole && whole.problems.length > 0) console.log(`Building: read its new plan as well as it can be: ${whole.problems.join("; ")}.`);
    if (whole && whole.stuck.length > 0) console.log(`Building: nothing to place these against: ${whole.stuck.join("; ")}.`);
    report(`I'm bringing "${String(design["name"])}" up to date: its windows first, then its furniture. What's in it stays.`);
  }
  await shift();
}

const isLight = (block: string): boolean => ["lantern", "torch", "wall_torch"].includes(kindOf(block)!);
/** True when its windows are changed too, not only what's in it. */
const newWindows = (j: Job): boolean => Object.values(j.was ?? {}).some((block) => kindOf(block) === "wall");

/** What may be taken out of it that has no place in its new plan, and still stands. */
function leftOver(j: Job, house: House): Array<[string, string]> {
  // (a window whose fence couldn't be had keeps what's in it)
  const planned = wholeOf({ ...j, skipped: [] })?.house.cells ?? house.cells;
  return Object.entries(j.was ?? {}).filter(([k, block]) => !planned.has(k) && knownBlock(worldOf(j.site, cellOf(k)))?.name === block);
}

/** Furniture with no place in the new plan goes first: it may stand in the way. How much of it is out. */
async function clearOld(j: Job, house: House, goOn: () => boolean): Promise<number> {
  let out = 0;
  for (const [k, block] of leftOver(j, house)) {
    if (isLight(block)) continue;
    if (!goOn()) return out;
    await toLevel(j.site, house, worldOf(j.site, cellOf(k)));
    const gone = await takeOut(j.site, k, block);
    if (wasStopped(gone)) return out;
    if (gone.ok) out++;
    else console.log(`Building: the old ${block} at ${worldOf(j.site, cellOf(k))} isn't out: ${describeFailure(gone)}.`);
  }
  if (out > 0) {
    await pickupNearbyItems(bot, 6);
    console.log(`Building: ${out} old pieces are out of "${String(j.design["name"])}".`);
  }
  return out;
}

/** All of the new is in: the old lights go where there's a new one near, and the house is kept as it is now. */
async function isRenewed(j: Job, house: House): Promise<void> {
  const lights = [...house.cells].filter(([k, piece]) => isLight(piece.block) && isInPlace(j.site, house, k)).map(([k]) => cellOf(k));
  let kept = 0;
  for (const [k, block] of leftOver(j, house)) {
    if (isLight(block) && !litBy(cellOf(k), lights)) kept++;
    else await takeOut(j.site, k, block);
    if (isCommandCancelled()) return;
  }
  if (kept > 0) console.log(`Building: ${kept} of its old lights stay: there's no new one near them.`);
  await clearScaffolding(j.site, house, () => !isCommandCancelled());
  if (isCommandCancelled()) return;
  for (const [k, piece] of house.cells) {
    const b = ["chest", "barrel"].includes(kindOf(piece.block)!) ? knownBlock(worldOf(j.site, cellOf(k))) : null;
    if (b) await noteChest(b, "placed");
  }
  await lookIntoChests(j.site, house);
  const place = getPlaces("house").find((p) => atSite(p) === atSite(j.site));
  const { renewal: _done, ...details } = place?.details ?? {};
  const description = `${String(details["description"] ?? "")} ${String(j.furnishing?.["description"] ?? "")}`.trim();
  if (place) await addPlace({ ...place, details: { ...details, description, design: j.design, furnishing: j.furnishing, wood: j.wood, swaps: j.swaps, skipped: j.skipped } });
  // (its rest starts now: the next house never comes right after this)
  await updateMemory({ building: undefined, houseDays: { ...getMemory().houseDays, done: gameDay() } });
  protectHouses();
  failedIn.clear();
  startsOf.clear();
  const what = newWindows(j) ? "new windows, furniture and lights" : "its furniture is out of the way and where it belongs";
  report(`"${String(j.design["name"])}" is up to date: ${what}. Come and see it!`);
  await note(`Brought my house "${String(j.design["name"])}" up to date: ${what}.`);
}

/** The next thing to do about a house, as a task; null when there's none. */
// A check here that takes this long is logged (the bot froze for seconds between tasks)
const SLOW_CHECK_MS = 200;
const lapTimer = (): ((what: string) => void) => {
  let last = performance.now();
  return (what) => {
    const now = performance.now();
    if (now - last > SLOW_CHECK_MS) console.log(`Houses: looking at ${what} took ${Math.round(now - last)} ms.`);
    last = now;
  };
};

export function buildingTask(goOn: () => boolean): TaskSpec | null {
  if (!basicsFine() || asking) return null;
  const lap = lapTimer();
  // (one it has begun comes before the odd jobs)
  const j = job();
  lap("its job");
  if (j && buildingFirst()) return buildTask(j, goOn);
  if (holesToFill()) return task("filling in a hole", fillHoles, goOn);
  lap("holes");
  // (short, and what spawns by its home comes for it whatever it builds)
  const dark = houseToLight();
  lap("light");
  if (dark) return task(`lighting the ground round ${dark.name ?? "my house"}`, () => lightHouse(dark), goOn);
  if (j && (smelting() || waitingForInspection())) return null;
  if (j) return buildTask(j, goOn);
  if (mineSiteDue()) return task("looking for a place for a house", pickPlace, goOn);
  const newHome = toMoveInto();
  lap("moving in");
  if (newHome) return task(`moving into ${newHome.name ?? "my house"}`, () => moveInto(newHome), goOn);
  const broken = houseToMend();
  lap("mending");
  if (broken)
    return task(`mending ${String(broken.design["name"])}`, async () => {
      if (!job()) {
        await updateMemory({ building: broken });
        report(`Part of "${String(broken.design["name"])}" is gone (${broken.mending} block${broken.mending === 1 ? "" : "s"}): I'm putting it back.`);
      }
      await shift();
    }, goOn);
  const strayBed = houseWithABed();
  if (strayBed) return task(`taking the bed out of ${strayBed.name ?? "my building"}`, () => bedOut(strayBed), goOn);
  const untidy = houseToTidy();
  lap("tidying");
  if (untidy) return task(`tidying up round ${untidy.name ?? "my house"}`, () => tidyUp(untidy), goOn);
  const tight = houseToClear();
  lap("clearing");
  if (tight) return task(`clearing ${SPACE} blocks round ${tight.name ?? "my house"}`, () => clearRound(tight), goOn);
  const old = houseToRenew();
  lap("renewing");
  if (old?.details?.["renewal"]) return task(`renewing ${old.name ?? "my house"}`, () => startRenewing(old), goOn);
  if (old) return task(`planning new furniture for ${old.name ?? "my house"}`, () => planRenewal(old), goOn);
  return planBuilding(goOn);
}

function firstHouseDue(): boolean {
  return mayDesign() && timeToBuild(gameDay(), { asked: getMemory().houseDays?.asked }, 0, firstDay());
}

setFirstHouseStep((goOn) => {
  if (firstHouseBuilt() || !basicsFine() || asking) return null;
  const j = job();
  if (j) return buildingFirst() ? buildTask(j, goOn) : null;
  return planBuilding(goOn);
});

function planBuilding(goOn: () => boolean): TaskSpec | null {
  if (getMemory().houseDesign)
    return task("picking the place for my house", async () => {
      const home = await comeHome();
      if (!home.ok || isCommandCancelled()) return;
      const top = await homeCentre();
      if (top) await goTo(new pf.goals.GoalNear(top.x, top.y, top.z, 2));
      if (!isCommandCancelled()) await begin();
    }, goOn);
  const place = getMemory().housePlace;
  // (only for its first: a later one is built from what its chests hold, so
  // there's nothing to collect for it before it's drawn)
  const first = !firstHouseBuilt();
  if (place && first && !place.gathered) return task("collecting materials for my house", () => collectFor(place), goOn);
  if (place && first && !place.kit) return task("getting wood and leaves for my house", () => kitFor(place), goOn);
  if (place) return (place.designRequested || mayDesign()) && getMemory().houseDays?.designed !== gameDay() ? task("looking at the place for my house", () => askForOne(place), goOn) : null;
  if (first) return firstHouseDue() ? task("looking for a place for a house", pickPlace, goOn) : null;
  // Look for a library site once a game day.
  const atOnce = libraryWanted() && getMemory().houseDays?.asked !== gameDay();
  if ((!atOnce && (!timeToBuild(gameDay(), getMemory().houseDays ?? {}, getPlaces("house").length, firstDay()) || chestsFull() <= CHESTS_FOR_NEXT)) || !mayDesign()) return null;
  return task("looking for a place for a house", pickPlace, goOn);
}

const buildTask = (j: Job, goOn: () => boolean): TaskSpec => task(`${j.mending !== undefined ? "mending " : j.renewing ? "renewing " : ""}${String(j.design["name"])}`, shift, goOn);

function task(what: string, run: () => Promise<void>, goOn: () => boolean): TaskSpec {
  return { name: `${BUILD_PREFIX}${what}`, bucket: Bucket.Self, maxMs: SHIFT_MAX_MS, run, resume: () => (goOn() && basicsFine() ? task(what, run, goOn) : null) };
}

// Its last shift got nothing done (something can't be had yet, or it can't get there)
let stalled = false;
let inShift = false;
let gathering = false; // it gathered for a house, or filled its store, this shift
let hauledFor = -1; // the layer it last filled its store for
let noDepotUntil = 0; // with no store to be had, the next try
// It can't go on before its furnace has done its batch: till then the rest
// of its life goes on
let smeltingUntil = 0;
const smelting = (): boolean => Date.now() < smeltingUntil;
// All it takes is smelted before the first layer, but for this long at most
// (no coal, no furnace: its layers wait for it then)
const SMELT_FIRST_MS = 45 * 60_000;
const SMELT_MS = 10_000; // an item
let saidFurnishing = false;

/**
 * True while a house it has begun comes before the other work of its own.
 * Once a shift gets nothing done, the rest gets a turn in between: a block
 * that can't be had never holds everything else up.
 */
// (its library is never built ahead of its main quest: it takes a side quest's turn, like a chore)
const waitingForInspection = () => job()?.inspection?.day === gameDay();
export const buildingFirst = (): boolean => job() !== null && !waitingForInspection() && job()?.kind !== "library" && !stalled && !smelting();

/**
 * Its furnace is loaded with what the house takes, and it waits for that
 * batch. What's done in its other furnaces (down its mine) is fetched: then
 * it goes on with its next shift. False when there's nothing (more) to smelt.
 */
async function waitForFurnace(): Promise<boolean> {
  // Only what it has to smelt, or is smelting: with no clay found, there are
  // no bricks to wait for (it waited for them shift after shift)
  const { beingMade } = await import("../actions/furnaces");
  const has = (input: string): number => everything().all.get(input) ?? 0;
  const cooking = (): boolean => [...smeltsLeft()].some(([output, count]) => count > 0 && beingMade(output) > 0);
  const n = smeltForHouse(has)?.count ?? 0;
  if (n === 0 && !cooking()) return false;
  const outputs = [...smeltsLeft().keys()];
  const made = (): number => outputs.reduce((sum, output) => sum + has(output), 0);
  const had = made();
  const did = await (await import("../skills/workshop")).tendFurnace();
  // What it took out for the house is progress: the house stays first
  if (made() > had) gathering = true;
  if (isCommandCancelled()) return false;
  // All that's short of something is in its furnaces already, so no more of
  // it goes in: without fetching it from those further off, it would wait
  // for it and never have it
  const { fromFurnaces } = await import("../actions/furnaces");
  let elsewhere = 0; // when that's done
  for (const [output, count] of smeltsLeft()) {
    if (count <= 0 || beingMade(output) < count) continue;
    const got = await fromFurnaces(output, count);
    if (isCommandCancelled()) return false;
    if (got?.ok) {
      console.log(`Building: fetched ${got.value} ${output} from my furnaces.`);
      gathering = true;
      return true;
    }
    if (got && got.reason === "smelting") elsewhere = Math.max(elsewhere, got.until ?? 0);
  }
  console.log(`Building: ${n} or more things to smelt first (${did.ok ? did.value || "nothing done" : describeFailure(did)}); the rest of my life goes on meanwhile.`);
  // (what came out just now may be the last of it)
  const left = smeltForHouse(has)?.count ?? 0;
  if (left === 0 && !cooking()) return false;
  // Till the batch in it is done (how long, if it doesn't know, by what's still to smelt)
  const { ovensLeft, OVEN_VISIT_RANGE } = await import("../actions/furnaces");
  const here = bot.entity.position;
  const ready = ovensLeft()
    .filter((o) => (o.oven === "furnace" || o.oven === "blast_furnace") && o.readyAt > Date.now() && here.distanceTo(new Vec3(o.x, o.y, o.z)) <= OVEN_VISIT_RANGE)
    .map((o) => o.readyAt);
  smeltingUntil = ready.length > 0 || elsewhere > Date.now() ? Math.max(elsewhere, ...ready) : Date.now() + left * SMELT_MS;
  return true;
}

/** True with a house it has begun (or is mending or bringing up to date). */
export const houseBegun = (): boolean => job() !== null && !waitingForInspection();

/**
 * True when a house's next step doesn't wait for a side quest's turn: its
 * place is picked or its drawing is in hand (what comes before the first
 * layer goes on at once: it stood waiting for a turn between each), or its
 * first house is due.
 */
export function houseNeedsNoTurn(): boolean {
  if (job() !== null) return false;
  const m = getMemory();
  // (but its library's: it takes a side quest's turn, behind its main quest)
  const library = (m.housePlace?.kind ?? m.houseDesign?.kind) === "library";
  if ((m.housePlace || m.houseDesign) && !library) return true;
  return mineSiteDue() || (!firstHouseBuilt() && firstHouseDue());
}

/** Finish an existing project, including a reserved plot or design, before picking a mine site. */
function mineSiteDue(): boolean {
  const m = getMemory();
  return !m.housePlace && !m.houseDesign && firstHouseBuilt() && mineEntranceWantedNow() && mayDesign();
}

/**
 * True during a shift on its house, also one cut off that waits to go on
 * (its owner called it): its harvest waits until the layer it's on is done.
 */
export const inAShift = (): boolean => inShift || (job() !== null && pendingTasks().some((t) => t.name.startsWith(BUILD_PREFIX)));

/** A shift, and whether it got anything done (one cut off says nothing about that). */
async function shift(): Promise<void> {
  if (waitingForInspection()) return;
  inShift = true;
  gathering = false;
  try {
    await leaveOutTheLastFew();
    const j = job();
    if (j?.mending !== undefined && !blastedIn(j) && !owedIn(j)) {
      // Nothing of it was broken: someone changed it, and it stays that way
      await updateMemory({ building: undefined });
      protectHouses();
      console.log(`Building: "${String(j.design["name"])}" wasn't broken by an explosion; it stays as it is.`);
      return;
    }
    const did = await buildOn();
    // (waiting for its furnace isn't getting nothing done: it's first again after that)
    if (!isCommandCancelled()) stalled = did === 0 && !gathering && !smelting();
    else if (did > 0) stalled = false;
  } finally {
    inShift = false;
  }
}

// So few pieces left, the same ones shift after shift: left out after this many
const FEW_LEFT = 10;
const FEW_SHIFTS = 4;
let lastLeft = "";
let sameLeft = 0;

/**
 * A new house down to its last few pieces that shift after shift puts none of
 * in (a torch high up a tower: it got up there, couldn't get down, and held
 * the building and everything after it for two hours): it does without them.
 */
async function leaveOutTheLastFew(): Promise<void> {
  const j = job();
  if (!j || stands(j)) return;
  const { house, order } = houseNow(j);
  const left = leftOf(j, house, order);
  if (!left || left.length === 0 || left.length > FEW_LEFT) return void (left && console.log(`Building: ${left.length} pieces left.`));
  const which = `${atSite(j.site)} ${left.join(" ")}`;
  sameLeft = which === lastLeft ? sameLeft + 1 : 0;
  lastLeft = which;
  console.log(`Building: the same ${left.length} pieces left for ${sameLeft} shift${sameLeft === 1 ? "" : "s"}.`);
  if (sameLeft < FEW_SHIFTS || guessedKeepOutIn(j.site, { x: j.site.x + house.width - 1, y: j.site.y + house.height - 1, z: j.site.z + house.depth - 1 })) return;
  console.log(`Building: the last ${left.length} won't go in: leaving out ${left.map((k) => `${house.cells.get(k)!.block} at ${worldOf(j.site, cellOf(k))}`).join("; ")}.`);
  await saveJob({ skipped: [...j.skipped, ...left] });
}

// What people change of it while it's built stays the way they made it: a
// piece they took out or put something else for is left out, and what they
// put there besides is theirs. A little later, when what it did itself, and
// what fell or grew, can be told from it
const TOLD_APART_MS = 1_000;
const BY_HOUSES = 10;
const NOT_PLACED = /^(water|lava|bubble_column|fire|grass_block|dirt|farmland|snow|sand|red_sand|gravel)$|_leaves$/;
on("block:changed", ({ position, from, to, selfCaused }) => {
  if (selfCaused || currentDimension() !== "overworld" || !nearMyHouses(position, BY_HOUSES) || isBlasted(position) || !someoneReaches(position)) return;
  const at = new Vec3(position.x, position.y, position.z);
  setTimeout(() => void theyChanged(at, from, to).catch((error) => console.error("Couldn't note a change:", error)), TOLD_APART_MS);
});

async function theyChanged(at: Vec3, from: string, to: string): Promise<void> {
  const b = bot.entity ? knownBlock(at) : null;
  if (!b || b.name !== to || isOwnScaffold(at) || isBlasted(at)) return;
  const j = job();
  const k = j && !stands(j) ? cellKey({ x: at.x - j.site.x, y: at.y - j.site.y, z: at.z - j.site.z }) : null;
  const house = j && k !== null ? houseNow(j).house : null;
  const piece = k !== null ? house?.cells.get(k) : undefined;
  if (j && house && k !== null && piece) {
    const tookOut = from === piece.block && to !== piece.block;
    const putIn = b.boundingBox === "block" && !NOT_PLACED.test(to) && !isInPlace(j.site, house, k);
    if ((!tookOut && !putIn) || j.skipped.includes(k)) return;
    console.log(`Building: someone changed ${piece.block} at ${at} (it's ${to} now); it stays that way.`);
    await saveJob({ skipped: [...j.skipped, k], changedByOthers: [...(j.changedByOthers ?? []), k] });
    protectHouses();
    if (!putIn) return;
  }
  if (b.boundingBox === "block" && !NOT_PLACED.test(to) && !GROWTH.test(to) && from !== to) await noteTheirs(at);
}

// The slots of its bag a load may take, and the pieces in one
const LOAD_SLOTS = 16;
const LOAD_PIECES = 512;
// Left free for what the crafts are made of
const CRAFT_SLOTS = 4;
// Blocks for scaffolding and filling up the ground
const SCAFFOLD = KEEP.scaffold;
// With fewer slots free after emptying its bag into its store, the rest goes home
const LEAST_SLOTS = 8;
const NO_DEPOT_MS = 30 * 60_000;
// So few spots of its ground that can't be got to don't hold up its first layer
const FEW_SPOTS = 8;
// The most it brings at a time to fill the ground
const MOST_FILL = 256;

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
// This many in a row it can't reach: it goes on from elsewhere
const STUCK_AFTER = 5;
// More than this are never left out at once
const MOST_LEFT_OUT = 24;
let tooMany = 0; // times in a row that was so, furnishing it
const failedIn = new Map<string, number>(); // by cell, for pieces that wouldn't go in
// By cell, how often it set out to put a piece in without finishing: a walk that never gets there is
// cut off before any failure is counted (a tower's last torch kept it at a castle for an hour and a half)
const startsOf = new Map<string, number>();
const PLACE_STARTS = 4;

/**
 * A house whose place turned out to be inside a mountain, with nothing of it
 * put up: its plans are kept (they're paid for), and its place is picked
 * again. True when that's what's next.
 */
async function toAnotherPlace(j: Job): Promise<boolean> {
  if (stands(j) || j.depot || j.stocked) return false;
  const { width, depth } = sizeOf(j.design);
  if (width === 0 || !inAMountain(j.site, width, depth)) return false;
  console.log(`Building: ${atSite(j.site)} is inside a mountain; picking another place for "${String(j.design["name"])}".`);
  await updateMemory({ building: undefined, houseDesign: { decorationMs: j.decorationMs, design: j.design, ...(j.furnishing ? { furnishing: j.furnishing } : {}), wood: j.wood, ...(j.kind ? { kind: j.kind } : {}) } });
  protectCells([], "house");
  report(`The place I picked for "${String(j.design["name"])}" is inside a mountain. I'm picking another one, with the same plan.`);
  return true;
}

// An older job may already have some of its walls. Leave every
// material already in the world alone, including earlier substitutions.
async function priceRemaining(j: Job, house: House, left: string[], decor: Set<string>): Promise<void> {
  const missing = new Set(left);
  const fixed = new Set(Object.values(j.swaps));
  for (const [k, p] of house.cells) if (!missing.has(k)) fixed.add(p.block);
  const cells = new Map(left.map((k) => [k, house.cells.get(k)!]));
  const stock = atHand(new Vec3(j.site.x, j.site.y, j.site.z), true);
  const recipe = recipes(j.wood);
  const extra = fromStock({ ...house, cells }, j.wood, stock, recipe, knownToGame, (j.design as Design).palette ?? undefined, fixed);
  const counts = new Map<string, number>();
  const ordered = [...left].sort((a, b) => Number(decor.has(a)) - Number(decor.has(b)));
  for (const k of ordered) {
    if (cells.get(k)!.part) continue;
    const b = cells.get(k)!.block;
    const block = extra[b] ?? b;
    counts.set(block, (counts.get(block) ?? 0) + 1);
  }
  const { short } = stockFit(counts, recipe, stock);
  let excess = [...short.values()].reduce((a, b) => a + b, 0) - Math.floor(left.length * FROM_OUTSIDE);
  const skipped = [...j.skipped];
  for (const k of ordered.reverse()) {
    if (excess <= 0 || !decor.has(k)) break;
    const b = cells.get(k)!.block;
    const block = extra[b] ?? b;
    const n = short.get(block) ?? 0;
    if (n > 0) {
      skipped.push(k);
      short.set(block, n - 1);
      excess--;
    }
  }
  await saveJob({ priced: true, skipped, swaps: { ...j.swaps, ...extra } });
  protectHouses();
}

// A search can finish with an empty bag. Check the actual plan again,
// since a failed search may also have changed what the house is made of.
async function suppliesReady(j: Job, left: string[]): Promise<boolean> {
  const { house, decor } = houseNow(j);
  const counts = new Map<string, number>();
  let total = 0;
  for (const k of left) {
    const p = house.cells.get(k);
    if (!p || p.part || decor.has(k)) continue;
    counts.set(p.block, (counts.get(p.block) ?? 0) + 1);
    total++;
  }
  const stock = atHand(new Vec3(j.site.x, j.site.y, j.site.z), true);
  const { short } = stockFit(counts, recipes(j.wood), stock);
  const ready = total - [...short.values()].reduce((a, b) => a + b, 0);
  console.log(`Building: supplies cover ${ready} of ${total} required pieces. Still short: ${[...short].map(([b, n]) => n + " " + b).join(", ") || "nothing"}.`);
  if (ready >= total * STOP_COLLECTING.buildingReadyShare) return true;
  // A scarce ingredient must eventually reach the normal layer substitutions.
  const checks = (j.supplyChecks ?? 0) + 1;
  if (checks >= TRIES) return true;
  await saveJob({ supplyChecks: checks });
  return false;
}

async function bringDecor(j: Job, house: House, load: Map<string, number>): Promise<Awaited<ReturnType<typeof bring>>> {
  const left = j.decorationMs ?? STOP_COLLECTING.decorationMs;
  const bill = billFor(load, recipes(j.wood), onSite());
  if (!left || (!bill.raw.size && !bill.smelts.size)) return bring(load, j.wood, "stock");
  return decorationTrip(j, async () => {
    const got = await bring(load, j.wood, "decor");
    if (!isCommandCancelled()) await goToHouse(j.site, house);
    return got;
  });
}

/** Builds on until its time is up, counting blocks placed or moved. */
async function buildOn(): Promise<number> {
  const until = Date.now() + SHIFT_MS;
  const goOn = (): boolean => !isCommandCancelled() && Date.now() < until;
  const j = job();
  if (!j) return 0;
  useDepot(j.depot?.chests ?? []);
  useLandOf(j.site);
  await (await import("../skills/mine")).upFromTheMine();
  if (!goOn()) return 0;
  // What its furnace has done since it left it, and the next batch in
  if (smeltingUntil > 0) {
    await (await import("../skills/workshop")).tendFurnace();
    if (!goOn()) return 0;
    smeltingUntil = 0;
  }

  if (await toAnotherPlace(j)) return 0;
  const ground = await groundReady(j, goOn);
  if (!ground.ready || !goOn()) return ground.moved;
  await freeLeftOut(goOn);

  // Layer by layer: all its blocks are crafted, then all of them placed, and
  // only then comes the next one
  const without = new Set<string>(); // can't be had this shift
  const checkedScaffold = new Set<number>();
  let placed = j.renewing ? await clearOld(j, houseNow(j).house, goOn) : 0;
  let on = -1;
  let inFurnace = false; // something it's short of is being smelted
  let covered = false; // its store, this shift
  building: while (goOn()) {
    const now = job();
    if (!now) return ground.moved + placed;
    const { house, order, layers, walls, decor } = houseNow(now);
    const all = leftOf(now, house, order);
    if (all === null) {
      if (!(await goToHouse(now.site, house))) return ground.moved + placed;
      continue;
    }
    if (now.furnishing && !stands(now) && !now.priced) {
      await priceRemaining(now, house, all, decor);
      continue;
    }
    const at = layerNow(layers, all);
    if (now.mending === undefined && at?.layer !== on && (at?.layer ?? walls) >= walls) {
      // Its walls and its roof stand: light round it first, then what goes in it
      const lit = await lightIt(now.site, house, String(now.design["name"]), now.wood, goOn);
      placed += lit;
      if (!goOn()) break;
      if (lit > 0) continue;
    }
    if (!at) {
      if (now.mending !== undefined || now.furnishing) await finish(now, house);
      else {
        // Finish a shell saved by an older version without another request.
        const design = DesignSchema.parse(now.design);
        await saveJob({ furnishing: outfit(design, now.kind ?? kindOfOld(design.description), knownToGame), priced: false });
        protectHouses();
      }
      return ground.moved + placed;
    }
    if (!stands(now) && !now.stocked && now.furnishing && at.layer < walls) {
      // Once, with both its plans there: what's still to be found for all of it
      gathering = true;
      const wanted = countPieces(all.filter((k) => !decor.has(k)).map((k) => house.cells.get(k)!));
      // (its bag emptied into its chests first, but for what the house takes)
      if (!now.gathered) {
        const { putAwayHaul } = await import("../skills/homeChores");
        await putAwayHaul([...wanted.keys()]);
        if (!goOn()) break;
      }
      wanted.set("torch", (wanted.get("torch") ?? 0) + torchesRound({ ...now.site, width: house.width, depth: house.depth, height: house.height }));
      if (!(await down(now.site, house))) break;
      chatter("First I'm gathering what my house still needs.", "building");
      if (now.gathered || (await gatherAll(wanted, now.wood, goOn, (item, why) => cameShort(item, why, TRIES)))) {
        if (!now.gathered) {
          const current = job();
          if (!current || !goOn() || !(await suppliesReady(current, all))) break;
          await saveJob({ gathered: true });
        }
        // And all of it smelted: then it's built without a break
        const since = job()?.smeltFrom ?? Date.now();
        if (job()?.smeltFrom === undefined) await saveJob({ smeltFrom: since });
        if (Date.now() - since < SMELT_FIRST_MS && (await waitForFurnace())) break;
        if (!goOn()) break;
        await saveJob({ stocked: true });
      }
      if (!goOn() || !(await goToHouse(now.site, house))) break;
      continue;
    }
    if (!stands(now)) {
      // Its store by the house, and in it what the next layers take
      const site = (): Promise<boolean> => goToHouse(now.site, house);
      if (now.depot && !depotStands(now.depot)) {
        console.log("Building: my store by the house is gone.");
        // (what's left of its cover too)
        await takeCoverDown(now.depot, goOn);
        if (!goOn()) break;
        await saveJob({ depot: undefined });
        useDepot([]);
        continue;
      }
      if (!now.depot && Date.now() >= noDepotUntil) {
        if (!(await down(now.site, house))) break;
        await bring(new Map([["chest", 2], ["crafting_table", 1]]), now.wood);
        if (!goOn() || !(await site())) break;
        const depot = carried("chest") >= 2 && carried("crafting_table") >= 1 ? await putUpDepot({ ...now.site, width: house.width, depth: house.depth, height: house.height }) : null;
        if (!goOn()) break;
        if (depot) {
          await saveJob({ depot });
          useDepot(depot.chests);
          chatter("I put up a store by the house: chests and a crafting table.", "building");
        } else noDepotUntil = Date.now() + NO_DEPOT_MS;
        continue;
      }
      if (on < 0 && now.depot && !covered) {
        // Cobblestone round it before anything goes in it, if it has enough on
        // it (else once it's filled), and what's gone of it again
        const depot = now.depot;
        const did = await coverDepot(depot, goOn, (cover) => saveJob({ depot: { ...depot, cover } }));
        covered = !did.short;
        placed += did.put;
        if (!goOn()) break;
        if (did.put > 0) continue;
      }
      const missing = new Set(all.filter((k) => !decor.has(k)));
      const rest = layers
        .slice(at.layer)
        .map((cells) => countPieces(cells.filter((k) => missing.has(k)).map((k) => house.cells.get(k)!)))
        .filter((layer) => layer.size > 0);
      const extra = new Map([[fillKind(), 2 * SCAFFOLD + (covered ? 0 : COVER_BLOCKS)]]);
      if (now.depot && at.layer !== hauledFor && rest[0] && (on < 0 || !inDepot(rest[0], now.wood)) && worthHauling(rest, extra, now.wood)) {
        gathering = true;
        if (!(await down(now.site, house))) break;
        chatter("I'm bringing what the next layers take to my store by the house.", "building");
        const brought = await overGround(() => haul(rest, extra, now.wood, goOn, site));
        if (!goOn()) break;
        hauledFor = at.layer;
        console.log(`Building: supplies on site cover ${brought} of ${rest.length} layers in order.`);
        if (!(await site())) break;
        continue;
      }
    }
    if (on < 0 && now.mending === undefined && !stands(now)) {
      // Light all round it, and its store, before it goes on up
      const lit = await lightIt(now.site, house, String(now.design["name"]), now.wood, goOn);
      placed += lit;
      if (!goOn()) break;
      if (lit > 0) continue;
    }
    if (at.layer !== on) {
      on = at.layer;
      const inside = on >= walls;
      if (inside && now.mending === undefined && !saidFurnishing) {
        saidFurnishing = true;
        report(now.renewing ? `${newWindows(now) ? `The new windows of "${String(now.design["name"])}" are in. Now its furniture.` : `I'm putting the furniture of "${String(now.design["name"])}" where it belongs.`}` : `The walls and the roof of "${String(now.design["name"])}" stand. Now I'm furnishing it.`);
      }
      chatter(`${inside ? `Furnishing, layer ${on - walls + 1} of ${layers.length - walls}: ${at.cells.length} things` : `Layer ${on + 1} of ${walls}: ${at.cells.length} blocks`} to craft and place.`, "building");
    }

    // Crafting
    const pending = at.cells.filter((k) => (failedIn.get(k) ?? 0) < TRIES);
    const next = pending.map((k) => house.cells.get(k)!);
    const slots = Math.max(1, Math.min(LOAD_SLOTS, bot.inventory.emptySlotCount() - CRAFT_SLOTS));
    const loadFor = (optional: boolean) => nextLoad(next.filter((_, i) => decor.has(pending[i]!) === optional), slots, without, stack);
    const essentials = loadFor(false);
    const optional = essentials.size === 0;
    const load = optional ? loadFor(true) : essentials;
    const has = (item: string): number => (item === "bed" ? (itemCarried({ block: "white_bed" }) ? 1 : 0) : carried(item));
    const missing = [...load].filter(([item, n]) => has(item) < (item === "bed" ? 1 : n)).map(([item]) => item);
    if (missing.length > 0) {
      if (!(await down(now.site, house))) break;
      // Room for it
      if (bot.inventory.emptySlotCount() < LOAD_SLOTS) {
        const keep = [...countPieces(next).keys()];
        if (now.depot) await emptyIntoDepot(keep);
        if (!goOn()) break;
        if (!now.depot || bot.inventory.emptySlotCount() < LEAST_SLOTS) {
          const { putAwayHaul } = await import("../skills/homeChores");
          await putAwayHaul(keep);
        }
        if (!goOn()) break;
      }
      const had = new Map(missing.map((item) => [item, has(item)]));
      // (all of it together: what one is made of may be wanted for itself)
      const got = optional
        ? await bringDecor(now, house, load)
        : await bring(load, now.wood, "normal", () => countPieces(all.filter((k) => !decor.has(k)).map((k) => house.cells.get(k)!)));
      if (optional && !isCommandCancelled() && job()) {
        const spent = job()?.decorationMs === 0;
        const missingItems = new Set(missing.filter((item) => !has(item) && (spent || !got.waiting.has(item))));
        const omit = pending.filter((k) => decor.has(k) && [...countPieces([house.cells.get(k)!]).keys()].some((item) => missingItems.has(item)));
        if (omit.length) {
          await saveJob({ skipped: [...job()!.skipped, ...omit] });
          console.log(`Building: left out ${omit.length} decorations without materials.`);
          continue;
        }
      }
      if (!goOn()) break;
      for (const item of got.waiting) without.add(item);
      if (got.waiting.size > 0) inFurnace = true;
      for (const item of missing) {
        if (has(item) >= (item === "bed" ? 1 : load.get(item)!)) continue;
        // Some of it, if not all: it can be had (a big load is often a few short)
        if (has(item) > had.get(item)!) continue;
        without.add(item);
        // (no reason given, and nothing of it on the way: it can't be had. With
        // none counted, the shift for two flowers ran again every few seconds)
        const why = got.short.get(item) ?? (got.waiting.has(item) ? undefined : "none to be had");
        if (!optional && why !== undefined) await cameShort(item, why, got.uncrafted.has(item) ? CRAFT_TRIES : TRIES);
      }
      // Had after all: whatever went wrong before doesn't count any more
      await saveJob({ short: Object.fromEntries(Object.entries(job()?.short ?? {}).filter(([item]) => !missing.includes(item) || without.has(item))) });
      if (!(await goToHouse(now.site, house))) break;
      continue;
    }

    // Placing
    const before = placed;
    let outOfReach = 0; // in a row: it's stuck somewhere
    const unsupported: string[] = []; // nothing to go against
    for (const k of at.cells) {
      if (!goOn() || outOfReach >= STUCK_AFTER) break;
      if (!itemCarried(house.cells.get(k)!) || (failedIn.get(k) ?? 0) >= TRIES) continue;
      // A single climb can use the last block halfway through a layer.
      // Stay up while the work is in reach. At ground level (as in
      // comeDown) or after a failed walk, try the store once this layer.
      if (now.depot && !checkedScaffold.has(on) && (bot.entity.position.y < now.site.y + 3 || outOfReach > 0) &&
          fillCarried() === 0 && bot.inventory.emptySlotCount() > 0) {
        checkedScaffold.add(on);
        const chests = now.depot.chests;
        const stock = depotStock(chests);
        const block = FILL.find((name) => stock.get(name));
        if (block) {
          if (!(await down(now.site, house)) || !goOn()) break building;
          await overGround(() => fromDepot(chests, block, SCAFFOLD));
          if (!goOn() || !(await goToHouse(now.site, house))) break building;
          console.log(`Building: back from the store with ${fillCarried()} blocks to climb with.`);
          continue building;
        }
      }
      const starts = (startsOf.get(k) ?? 0) + 1;
      startsOf.set(k, starts);
      if (starts > PLACE_STARTS) {
        console.log(`Building: ${house.cells.get(k)!.block} at ${worldOf(now.site, cellOf(k))}: ${PLACE_STARTS} goes and never in.`);
        failedIn.set(k, TRIES);
        continue;
      }
      const put = await putIn(now.site, house, k);
      if (put.ok) {
        placed++;
        outOfReach = 0;
        failedIn.delete(k);
        startsOf.delete(k);
      } else if (wasStopped(put)) break;
      // (nothing to go against yet: its turn comes)
      else if (put.reason === "no_support") unsupported.push(k);
      // (kept out on a guess: it waits till that runs out, no try counted)
      else if (put.reason === "forbidden" && forbiddenAt(worldOf(now.site, cellOf(k)))?.source === "server") continue;
      else if (put.reason !== "missing_items") {
        failedIn.set(k, (failedIn.get(k) ?? 0) + 1);
        outOfReach = put.reason === "unreachable" || put.reason === "timeout" ? outOfReach + 1 : 0;
        console.log(`Building: ${house.cells.get(k)!.block} at ${worldOf(now.site, cellOf(k))} isn't in: ${describeFailure(put)}.`);
      }
    }
    // After a run of failed walks, try from the ground next shift.
    if (!goOn() || (placed > before && outOfReach < STUCK_AFTER)) continue;
    // Nothing more to bring and nothing more goes in
    if (!(await down(now.site, house))) break;
    if (inFurnace && (await waitForFurnace())) break;
    // (all that's left of the layer with nothing to go against: with the rest
    // of it in, nothing ever will be; the layer above waited for it and the
    // house stood still for good: it's left out now)
    if (unsupported.length > 0 && unsupported.length === next.length) {
      console.log(`Building: nothing to put ${unsupported.map((k) => `${house.cells.get(k)!.block} at ${worldOf(now.site, cellOf(k))}`).join("; ")} against.`);
      for (const k of unsupported) failedIn.set(k, TRIES);
      await giveUp(now, unsupported);
      // (unless all that held it up was a thing of its own: then it goes in after all)
      if (await freeLeftOut(goOn)) continue;
      // Leaving out the last pieces of a layer opens the next one this shift.
      const skipped = job()?.skipped;
      if (skipped && at.cells.every((k) => skipped.includes(k))) continue;
    } else if (load.size > 0 || next.length === 0) await giveUp(now, at.cells);
    break;
  }
  // (with nothing in, the house goes behind the rest of its work: say why)
  if (placed === 0 && !gathering) console.log(`Building: nothing went in this shift (${isCommandCancelled() ? "cut off" : without.size > 0 ? `short of ${[...without].join(", ")}` : "I couldn't get to it or to what it takes"}; at ${bot.entity.position.floored()}).`);
  // Not left up there for what comes next
  const j2 = job();
  if (j2 && !isCommandCancelled()) await comeDown(j2.site, houseNow(j2).house);
  await afterShift(placed);
  return ground.moved + placed;
}

// Its building blocks to climb and fill with: cobblestone, cobbled deepslate
// (all its deep floors give: asked for cobblestone, it went down for it,
// came up with deepslate and went down again) and dirt alike
const FILL = ["cobblestone", "cobbled_deepslate", "dirt"];
const fillCarried = (): number => FILL.reduce((n, b) => n + carried(b), 0);
/** Prefer stone at home. When that runs short, check both kinds in the mine. */
function fillKind(): string {
  const have = (b: string): number => carried(b) + storedNear(b, HOME_FILL, (c) => !isDeep(c));
  const deep = have("cobbled_deepslate");
  const cobble = have("cobblestone");
  if (Math.max(deep, cobble) >= SCAFFOLD) return deep > cobble ? "cobbled_deepslate" : "cobblestone";
  const stock = atHand(bot.entity.position, true);
  return (stock.get("cobbled_deepslate") ?? 0) > (stock.get("cobblestone") ?? 0) ? "cobbled_deepslate" : "cobblestone";
}
const HOME_FILL = 96;

/**
 * All of its ground first, as its fields are made: cleared from the top,
 * then filled. Only then comes the first layer. Not `ready` when it can't
 * get there or there's more to do; `moved`, how many blocks it moved.
 */
async function groundReady(j: Job, goOn: () => boolean): Promise<{ ready: boolean; moved: number }> {
  const { house, order } = houseNow(j);
  const blocks = fillCarried;
  // (with something to climb with)
  if (blocks() < SCAFFOLD) await bring(new Map([[fillKind(), carried(fillKind()) + SCAFFOLD]]), j.wood);
  let moved = 0;
  // The space round it first, before any of it goes up (3 blocks on every
  // side, as high as the house: its trees felled whole, their leaves, ground
  // too high or too low, its scaffolding); built first, its trees stood
  // right against its walls
  const box = { ...j.site, width: house.width, depth: house.depth, height: house.height };
  if (goOn() && !j.spaceMade) {
    const room = await makeSpace(box, goOn, () => goToHouse(j.site, house));
    if (room && room.left === 0) await saveJob({ spaceMade: true });
    if (!goOn()) return { ready: false, moved };
  }
  // The trees on its plot, whole, first (its site may stand in a forest)
  if (goOn() && (await goToHouse(j.site, house))) await fellTreesOn(box, goOn);
  while (goOn()) {
    if (!(await goToHouse(j.site, house))) {
      if (!isCommandCancelled()) console.log(`Building: I can't get to the site at ${j.site.x}, ${j.site.z}.`);
      return { ready: false, moved };
    }
    const left = groundLeft(j.site, house, stands(j));
    if (!left) {
      console.log(`Building: I can't see all of the site at ${j.site.x}, ${j.site.z}.`);
      return { ready: false, moved };
    }
    const toPlace = leftOf(j, house, order)?.length ?? order.length;
    if (left.empty.length + left.fill.length === 0 || toPlace === 0) break;
    // Enough to fill all of it, as far as its bag takes it
    const short = Math.min(left.fill.length, MOST_FILL) - blocks();
    if (left.empty.length === 0 && short > 0) {
      const had = blocks();
      const kind = fillKind();
      await bring(new Map([[kind, carried(kind) + short]]), j.wood);
      if (!goOn()) return { ready: false, moved };
      if (blocks() <= had && had === 0) {
        console.log(`Building: nothing to fill the ground with (${left.fill.length} blocks to go).`);
        return { ready: false, moved };
      }
      if (!(await goToHouse(j.site, house))) return { ready: false, moved };
    }
    const now = await makeGround(j.site, house, goOn, stands(j));
    moved += now;
    if (now > 0) continue;
    if (!goOn()) return { ready: false, moved };
    console.log(`Building: ${left.empty.length} blocks to clear and ${left.fill.length} to fill on the site that I can't get to.`);
    // (a few spots, or once it's begun: no reason never to build it)
    if (toPlace < order.length || left.empty.length + left.fill.length <= FEW_SPOTS) break;
    return { ready: false, moved };
  }
  if (moved > 0) chatter(`Made the ground ready for my house: ${moved} blocks moved.`, "building");
  return { ready: true, moved };
}

/** Down from the house it's building, if it's on one. */
export async function offTheHouse(): Promise<void> {
  const j = job();
  if (j) await comeDown(j.site, houseNow(j).house);
}

/** Down from its house. Stuck up there, nothing can be had or reached, and none of it is wrong with the house. */
async function down(site: Site, house: House): Promise<boolean> {
  if (await comeDown(site, house)) return true;
  const current = job();
  if (current && !stands(current) && !isCommandCancelled() && await outOfRoofChannel(site, house)) {
    if (!isCommandCancelled() && await comeDown(site, house)) return true;
  }
  if (!isCommandCancelled()) console.log(`Building: I can't get down from ${bot.entity.position.floored()}.`);
  failedIn.clear();
  startsOf.clear();
  return false;
}

// Shut in with no way to even this far off, what fails says nothing about what it was after
const SHUT_IN = 12;
async function shutIn(): Promise<boolean> {
  const me = bot.entity?.position;
  if (!me || !(await pathing.noWayTo(new pf.goals.GoalInvert(new pf.goals.GoalNear(me.x, me.y, me.z, SHUT_IN))))) return false;
  console.log(`Building: I can't walk anywhere from ${me.floored()}, so nothing is changed or left out for it.`);
  return true;
}

// Cut off by its own work while it builds (building/construct)
setUnhem(async () => {
  const j = job();
  if (!j) return false;
  const { house, layers, walls } = houseNow(j);
  const { freed, out } = await unhemmed(j.site, house, new Set(layers.slice(walls).flat()));
  if (out.length > 0) await saveJob({ skipped: [...j.skipped, ...out] });
  return freed;
});

/** Something couldn't be had: after a few times the house is changed to do without it. */
async function cameShort(item: string, why: string, most: number): Promise<void> {
  const j = job();
  if (!j || (await shutIn())) return;
  const times = (j.short[item] ?? 0) + 1;
  console.log(`Building: no ${item.replace(/_/g, " ")} (${why}), ${times} of ${most}.`);
  if (times < most) return saveJob({ short: { ...j.short, [item]: times } });
  const { house, order } = houseNow(j);
  const swaps = { ...j.swaps };
  const { [item]: _done, ...short } = j.short;
  const { layers, walls } = houseNow(j);
  const left = leftOf(j, house, order) ?? [];
  const inside = (layerNow(layers, left)?.layer ?? 0) >= walls;
  if (stands(j) || inside) {
    // Never changed for something else where the building stands: that would
    // change what's in it already. Mending, it waits for another day
    const without = left.filter((k) => countPieces([house.cells.get(k)!]).has(item));
    console.log(`Building: no ${item.replace(/_/g, " ")}; ${without.length} pieces ${j.mending === undefined ? "left out" : "wait for another day"}.`);
    if (j.mending === undefined) report(`I can't get ${item.replace(/_/g, " ")} for my house, so it does without.`);
    return saveJob({ skipped: [...j.skipped, ...without], short });
  }
  // (what else it's made of that isn't short of this too)
  const uses = new Map<string, number>();
  for (const p of house.cells.values()) if (!countPieces([p]).has(item)) uses.set(p.block, (uses.get(p.block) ?? 0) + 1);
  const others = [...uses].sort((a, b) => b[1] - a[1]).map(([block]) => block);
  const land = landBlock(j.site);
  const stock = atHand(new Vec3(j.site.x, j.site.y, j.site.z), true);
  const recipe = recipes(j.wood);
  const pending = left.map(k => house.cells.get(k)!);
  const rest = countPieces(pending.filter(p => !countPieces([p]).has(item)));
  for (const [name, n] of billFor(rest, recipe, stock).uses) stock.set(name, stock.get(name)! - n);
  for (const block of new Set([...house.cells.values()].filter((p) => [...countPieces([p]).keys()].includes(item)).map((p) => p.block))) {
    const matching = others.filter(b => sameMaterial(block, b));
    const similar = insteadOf({ block }, j.wood, matching, land && sameMaterial(block, land) ? land : null, knownToGame);
    // After repeated supply failures a solid wall takes priority over its colour.
    const fallback = insteadOf({ block }, j.wood, others, land === item ? null : land, knownToGame);
    let swap = similar && sameMaterial(block, similar) ? similar : fallback;
    // Two stone finishes can both require the same missing rock.
    const count = pending.filter(p => p.block === block && !p.part).length;
    const choices = new Set([swap, fallback, ...others.map(b => insteadOf({ block }, j.wood, [b], null, knownToGame))]);
    for (const choice of choices) {
      if (!choice || isPrecious(choice) || !knownToGame(choice)) continue;
      const bill = billFor(new Map([[billItem(choice), count]]), recipe, stock);
      if (bill.raw.size) continue;
      for (const [name, n] of bill.uses) stock.set(name, stock.get(name)! - n);
      swap = choice;
      break;
    }
    // The drawing can use this block directly and as a substitute for several others.
    for (const [drawn, current] of Object.entries(j.swaps)) if (current === block) swaps[drawn] = swap ?? "";
    if (j.swaps[block] === undefined) swaps[block] = swap ?? "";
    report(swap ? `I can't get ${block.replace(/_/g, " ")} for my house, so it's ${swap.replace(/_/g, " ")} instead.` : `I can't get ${block.replace(/_/g, " ")} for my house, so it does without.`);
  }
  await saveJob({ swaps, short });
  protectHouses();
}

/** Pieces that won't go in, however often it tried, are left out. */
async function giveUp(j: Job, left: string[]): Promise<void> {
  if (await shutIn()) return;
  // Part of it in a keep-out that was only guessed (a slow server's blocks came
  // back): a shed was left without one side for good over half an hour's guess
  const whole = houseNow(j).house;
  if (guessedKeepOutIn(j.site, { x: j.site.x + whole.width - 1, y: j.site.y + whole.height - 1, z: j.site.z + whole.depth - 1 })) {
    console.log("Building: part of it is in a keep-out I only guessed at; nothing is left out till that's over.");
    return;
  }
  // buildOn already counted each failure. Some pieces never got a turn.
  const out = left.filter((k) => (failedIn.get(k) ?? 0) >= TRIES);
  if (out.length === 0) return;
  // So many at once isn't about them: all of it is tried again
  const { layers, walls, house } = houseNow(j);
  const inside = j.mending === undefined && (j.renewing === true || (layerNow(layers, left)?.layer ?? 0) >= walls);
  // (furniture where it can't get at all doesn't hold up the house for ever)
  if (out.length > MOST_LEFT_OUT && !(inside && ++tooMany >= TRIES)) {
    console.log(`Building: ${out.length} pieces won't go in, too many to leave out; trying them all again.`);
    startsOf.clear();
    return failedIn.clear();
  }
  tooMany = 0;
  console.log(`Building: leaving out ${out.map((k) => `${house.cells.get(k)!.block} at ${worldOf(j.site, cellOf(k))}`).join("; ")}.`);
  for (const k of out) failedIn.delete(k);
  await saveJob({ skipped: [...j.skipped, ...out] });
}

// Its own things a click opens (nothing can go against them)
const OWN_OPENERS = /^(crafting_table|furnace|blast_furnace|smoker|chest|barrel)$/;

/**
 * Pieces left out for want of something to go against, where all that was in
 * the way was a table, furnace or chest of its own under them: that's taken
 * up, and they go in after all. True when any came back.
 */
async function freeLeftOut(goOn: () => boolean): Promise<boolean> {
  const j = job();
  if (!j || j.skipped.length === 0) return false;
  const plan = wholeOf({ ...j, skipped: [] })?.house;
  if (!plan) return false;
  const back: string[] = [];
  for (const k of j.skipped) {
    if (!goOn() || !plan.cells.has(k)) continue;
    const under = worldOf(j.site, cellOf(k)).offset(0, -1, 0);
    const b = knownBlock(under);
    // (not one the house has there itself: a table in its floor's place is in the way of that too)
    const planned = plan.cells.get(`${cellOf(k).x},${cellOf(k).y - 1},${cellOf(k).z}`);
    // (its plot is kept from its walks while it builds: that says nothing here; only what people put there stays)
    if (!b || !OWN_OPENERS.test(b.name) || isTheirs(under) || planned?.block === b.name) continue;
    console.log(`Building: my ${b.name.replace(/_/g, " ")} at ${under} is what kept the ${plan.cells.get(k)!.block} out; taking it up.`);
    if ((await clearAt(under, j.site.y + 1)).ok) back.push(k);
  }
  if (back.length === 0) return false;
  await pickupNearbyItems(bot, 6);
  await saveJob({ skipped: (job()?.skipped ?? []).filter((k) => !back.includes(k)) });
  return true;
}

async function afterShift(placed: number): Promise<void> {
  const j = job();
  if (!j || placed === 0) return;
  const { house, order } = houseNow(j);
  const left = leftOf(j, house, order);
  console.log(`Building: ${placed} pieces in this shift; ${left?.length ?? "?"} of ${order.length} to go.`);
  if (left && !stands(j)) chatter(`My house is ${Math.round((100 * (order.length - left.length)) / order.length)}% built (${left.length} of ${order.length} blocks to go).`, "building");
}

async function inspect(j: Job, house: House): Promise<string | null> {
  // Older jobs can have a ladder entrance. Keep their original floor plan.
  const route = j.design["reviewed"] ? interior(house) : null;
  if (j.design["reviewed"]) {
    const ground = groundLeft(j.site, house);
    if (!ground || ground.fill.some(p => p.y < 0)) return "foundation incomplete";
    const issue = planProblem(house, j.kind ?? "", hasBeds(j.kind), route);
    if (issue) return issue;
  }
  const facing = route && house.cells.get(cellKey(route.door))!.facing!;
  if (route && facing) {
    for (const [k, piece] of house.cells) {
      if (piece.part || !["door", "bed", "furnace", "table", "chest", "barrel"].includes(kindOf(piece.block)!)) continue;
      if (!isInPlace(j.site, house, k)) return "missing or blocked " + piece.block;
    }
    for (const p of [at(route.door, opposite(facing)), at(route.door, facing)]) {
      if (isCommandCancelled() || !await visitFloor(j.site, p)) return "entrance blocked";
    }
  }
  if (!await lookIntoChests(j.site, house)) return "storage out of reach";
  if (route && facing && !await visitFloor(j.site, at(route.door, opposite(facing)))) return "could not walk back out";
  return null;
}

/** The last piece is in: its scaffolding down, and the house kept as a place of its own. */
async function finish(j: Job, house: House): Promise<void> {
  if (j.mending !== undefined) return mended(j, house);
  saidFurnishing = false;
  if (j.renewing) return isRenewed(j, house);
  // Logs drawn stripped that went in from too far off for its axe: now, from close by
  const bare = await stripLeft(j.site, house);
  if (isCommandCancelled()) return;
  if (bare > 0) console.log(`Building: took the bark off ${bare} more log${bare === 1 ? "" : "s"}.`);
  const up = await clearScaffolding(j.site, house, () => !isCommandCancelled());
  if (isCommandCancelled()) return;
  if (up > 0) console.log(`Building: ${up} of my scaffolding blocks are still up; they go when I'm idle.`);
  const rest = groundLeft(j.site, house);
  if (rest && (rest.empty.length > 0 || rest.fill.some(p => p.y < 0))) await makeGround(j.site, house, () => !isCommandCancelled());
  if (isCommandCancelled()) return;
  if (j.depot) {
    const gone = await takeDownDepot(j.depot, () => !isCommandCancelled(), () => goToHouse(j.site, house));
    if (isCommandCancelled()) return;
    if (gone) await saveJob({ depot: undefined });
    else report("I couldn't take away all of my store by the house: there's no room at home for what's in it, or no way to it.");
    useDepot([]);
  }
  const design = j.design as Design;
  for (const [k, piece] of house.cells) {
    if (!["chest", "barrel"].includes(kindOf(piece.block)!)) continue;
    const b = knownBlock(worldOf(j.site, cellOf(k)));
    if (b) await noteChest(b, "placed");
  }
  const issue = await inspect(j, house);
  if (isCommandCancelled() || job()?.design !== j.design) return;
  if (issue) {
    const now = job()!;
    // Retry omitted pieces in empty cells on the next shift. Never undo a
    // player's edit or rebuild a decoration that trapped the builder.
    let skipped = now.skipped;
    if (now.design["reviewed"] && skipped.length) {
      const original = wholeOf({ ...now, skipped: [] });
      skipped = skipped.filter(k => {
        if (!original || original.decor.has(k) || now.changedByOthers?.includes(k)) return true;
        const pos = worldOf(now.site, cellOf(k));
        return isTheirs(pos) || knownBlock(pos)?.name !== "air";
      });
    }
    await saveJob({ skipped, inspection: { day: gameDay(), issue } });
    protectHouses();
    report("Inspection of " + design.name + " failed: " + issue + ". I'll check again tomorrow.");
    return;
  }
  await addPlace({
    kind: "house",
    name: design.name,
    ...j.site,
    details: { finishPaths: true, width: house.width, depth: house.depth, height: house.height, description: design.description, design: j.design, furnishing: j.furnishing, wood: j.wood, swaps: j.swaps, skipped: j.skipped, kind: j.kind ?? kindOfOld(design.description) },
  });
  // (a mine entrance or a library doesn't count as its next building: its wait goes on as it was)
  const entrance = j.kind === "mine_entrance";
  const extra = entrance || j.kind === "library";
  await updateMemory({ building: undefined, houseDays: extra ? getMemory().houseDays : { ...getMemory().houseDays, done: gameDay() } });
  if (entrance) await (await import("./mineEntrance")).startNewMine(j.site, design);
  protectHouses();
  failedIn.clear();
  startsOf.clear();
  report(`My house is finished! "${design.name}", ${house.width} by ${house.depth}, at ${j.site.x}, ${j.site.y}, ${j.site.z}. Come and see it!`);
  await note(`Finished my house, "${design.name}", at ${j.site.x}, ${j.site.y}, ${j.site.z}.`);
}

/** How its house is coming along, in words; null when there's none. */
export function houseProgress(): string | null {
  const j = job();
  if (!j) return asking ? "a house is being designed for me" : null;
  if (j.inspection) return String(j.design["name"]) + " awaits inspection: " + j.inspection.issue;
  const { house, order } = houseNow(j);
  const left = leftOf(j, house, order);
  return `${j.mending !== undefined ? "mending" : j.renewing ? "bringing up to date" : "building"} "${String(j.design["name"])}" (${house.width} by ${house.depth}) at ${j.site.x}, ${j.site.y}, ${j.site.z}${left ? `, ${Math.round((100 * (order.length - left.length)) / order.length)}% done` : ""}`;
}

// Its tables, furnaces and chests never go down on a house's plot
void import("../actions/world").then(({ keepFreeOf }) => keepFreeOf(onAPlot));
