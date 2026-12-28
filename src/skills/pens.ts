// Path: src/skills/pens.ts
// Its animal pens: one kind of animal each, fenced, with one gate. Chickens
// first, then sheep, cows, pigs and rabbits, by which live near its home.
// - Its walks never go into a pen or through its gate (a step rule), and
//   nothing is put down by it: a walk that can't take a gate jumped, built a
//   block beside it or dug under, and animals climb out on such a block.
// - It goes through the gate by a move of its own: stands in front, opens it,
//   walks straight through and closes it behind.
// - It leads two animals home by holding their food, a few steps ahead along
//   ground they can walk (skills/herdWays); feeds all its adults, in pairs, so they breed; and takes only
//   the adults over PEN_ADULTS, for their meat, feathers and leather.

import pf from "mineflayer-pathfinder";
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import { storedInReach } from "../actions/storage";
import { bot } from "../core/body";
import { holdingOn } from "../core/arbiter";
import { isCommandCancelled } from "../core/commandContext";
import { diggingOnly, isProtected, protectCells, setStepRule } from "../core/movements";
import { report } from "../core/narrator";
import { daylight } from "../core/daylight";
import { isAnyReflexActive } from "../core/reflexes";
import { KEEP } from "../core/limits";
import { overGround } from "../core/overGround";
import { fighting, pathing } from "../core/plugins";
import { equipItem, goTo, hitEntity, knownBlock, lookAt, setControl, useBlock, useEntity, useHeldItemToward } from "../core/primitives";
import { describeFailure, fail, ok, wasStopped, type ActionResult } from "../core/result";
import { inWater } from "../core/water";
import { addPlace, getPlaces, type Place } from "../managers/persistenceManager";
import { LEATHER_ANIMALS, libraryDue } from "../building/library";
import { holdPosition } from "../managers/stuckWatch";
import { gameDay, note } from "../planner/diary";
import { shelter } from "./capabilities";
import { breakGrass, levelPlot, makeFarm, myFarms, penSpot } from "./farm";
import { cellOn, herdWays, joinUp, onWay } from "./herdWays";
import { tripArrowsDue } from "./nightHunt";
import { chickenPenReady, inPen, penned, PEN_HALF as HALF, PEN_RING as RING } from "./penned";

/** The animals it keeps, in the order it gets them, and what each is led and fed with. */
export const PEN_ANIMALS = [
  { animal: "chicken", food: ["wheat_seeds", "melon_seeds", "pumpkin_seeds", "beetroot_seeds"] },
  { animal: "sheep", food: ["wheat"] },
  { animal: "cow", food: ["wheat"] },
  { animal: "pig", food: ["carrot", "potato", "beetroot"] },
  { animal: "rabbit", food: ["carrot"] },
] as const;
type Kept = (typeof PEN_ANIMALS)[number];
const chickenKind = PEN_ANIMALS.find(k => k.animal === "chicken")!;

// Adults it keeps in a pen; over that, the extras are taken
const PEN_ADULTS = KEEP.penAdults;
// Pens only once it has two fields; animals this near home are led there
const FARMS_FIRST = 2;
const WILD_ROUND = 128;
// Animal entity data: a baby
const BABY = 16;
const CUSTOM_NAME = 2;
// An animal led that gets no further along its way for this long is left
const LAG_MS = 60_000;
// How long the way home with them may take
const LEAD_MS = 6 * 60_000;
// Blocks it puts down, at most, so an animal can walk to the pen
const MOST_STEPS = 4;
// How far round the gate its ground for walking is mapped, how far ahead of
// them the bot goes, and how far off they stop seeing its food
const LEAD_RANGE = 110;
const AHEAD = 5;
// Steps left at which one is at the gate: with the food in front of it, it
// comes no nearer by itself
const AT_GATE = 4;
const SEES = 9;
// A second one is led along only this near the first
const TOGETHER = 8;
// Walks back to them that fail in a row before the lure is given up
const MOST_LOST = 4;
// Its food taken out of a chest at once
const FOOD_TAKEN = 16;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const count = (name: string): number => bot.inventory.items().filter((i) => i.name === name).reduce((n, i) => n + i.count, 0);

export const myPens = (): Place[] => getPlaces("pen").filter((p) => p.dimension === "overworld");
const kindOfPen = (p: Place): Kept | null => PEN_ANIMALS.find((a) => a.animal === p.details?.["animal"]) ?? null;
/** True once its fence and gate are all up. */
const built = (p: Place): boolean => p.details?.["built"] !== false;

/** The sides a gate may go on, the one facing home first. Pure. */
function sidesToward(pen: { x: number; z: number }, home: { x: number; z: number }): Vec3[] {
  const ax = home.x - pen.x;
  const az = home.z - pen.z;
  const across = Math.abs(ax) >= Math.abs(az) ? [new Vec3(Math.sign(ax) || 1, 0, 0), new Vec3(0, 0, Math.sign(az) || 1)] : [new Vec3(0, 0, Math.sign(az) || 1), new Vec3(Math.sign(ax) || 1, 0, 0)];
  return [...across, ...across.map((v) => v.scaled(-1))];
}

/** The gate, on its chosen side (else the one facing home), with the cells in front of it and behind. Pure. */
export function gateOf(pen: { x: number; y: number; z: number; details?: Record<string, unknown> }, home: { x: number; z: number }): { gate: Vec3; out: Vec3; in: Vec3 } {
  const side = pen.details?.["side"] as [number, number] | undefined;
  const way = side ? new Vec3(side[0], 0, side[1]) : sidesToward(pen, home)[0]!;
  const gate = new Vec3(pen.x, pen.y + 1, pen.z).plus(way.scaled(RING));
  return { gate, out: gate.plus(way), in: gate.minus(way) };
}

/** The ring's cells, the gate's among them, one over the ground. */
function ringCells(pen: { x: number; y: number; z: number }): Vec3[] {
  const out: Vec3[] = [];
  for (let dx = -RING; dx <= RING; dx++) for (let dz = -RING; dz <= RING; dz++) if (Math.max(Math.abs(dx), Math.abs(dz)) === RING) out.push(new Vec3(pen.x + dx, pen.y + 1, pen.z + dz));
  return out;
}

/** Its pens kept: no walk into one or through its gate, and no fence broken. */
export function protectPens(): void {
  // (one still being built is walked into: its ground is levelled from inside)
  const pens = myPens().filter(built);
  protectCells(pens.flatMap((p) => ringCells(p).flatMap((c) => [c, c.offset(0, -1, 0)])), "pen");
  // From inside one (left there by a crossing cut short) the way out is open,
  // or it would be shut in for good
  const within = (p: Place, at: { x: number; y: number; z: number }): boolean => inPen(p, at, RING) && Math.abs(at.y - (p.y + 1)) <= 2;
  // Walk rules survive portal crossings. A pen only blocks its own dimension.
  setStepRule("pens", pens.length === 0 ? null : (b) =>
    bot.game.dimension !== "overworld" || !pens.some((p) => within(p, b.position) && !within(p, bot.entity.position)));
}

const adult = (e: Entity): boolean => (e.metadata as unknown[] | undefined)?.[BABY] !== true;
const animals = (animal: string): Entity[] => Object.values(bot.entities).filter((e) => e.isValid && e.name === animal);
/** Wild adults near home, not in a pen. */
const wild = (animal: string): Entity[] => {
  const home = shelter();
  return home ? animals(animal).filter((e) => adult(e) && !penned(e) && Math.hypot(e.position.x - home.x, e.position.z - home.z) <= WILD_ROUND) : [];
};
const inside = (pen: Place, animal: string): Entity[] =>
  animals(animal).filter((e) => inPen(pen, e.position) && Math.abs(e.position.y - pen.y - 1) <= 2);

/** The label is for stocking an empty pen. A mixed pen can have several herds. */
function herds(pen: Place) {
  return PEN_ANIMALS.map((kept) => ({ kept, here: inside(pen, kept.animal) })).filter(({ here }) => here.length);
}
const loaded = (pen: Place): boolean => knownBlock(new Vec3(pen.x, pen.y, pen.z)) !== null;
const foodFor = (k: Kept): string | null => k.food.find((f) => count(f) > 0) ?? null;
const foodCount = (k: Kept): number => k.food.reduce((n, f) => n + count(f), 0);
const canFeed = (k: Kept, n: number): boolean => {
  let have = foodCount(k);
  for (const f of k.food) {
    if (have >= n) break;
    have += storedInReach(f);
  }
  return have >= n;
};

// A pig sharing the fence must not use the chickens' feeding turn.
const fedKey = (k: Kept) => k.animal === "chicken" ? "chickensFed" : "fed";
const feedDue = (pen: Place, k: Kept) => pen.details?.[fedKey(k)] !== gameDay() &&
  (k.animal !== "chicken" || pen.details?.["chickensTried"] !== gameDay());
const looseEggs = (pen: Place) => inside(pen, "item").filter(e => e.getDroppedItem()?.name === "egg");
const haveEggs = (pen: Place) => count("egg") > 0 || looseEggs(pen).length > 0 || storedInReach("egg") > 0;
const eggsDue = (pen: Place) => pen.details?.["eggsDay"] !== gameDay() && haveEggs(pen);

/** What its pens need now: the next one, more animals for one, feeding or culling; null with nothing. */
function penWork(extraEggVisit: boolean): { what: "build" | "shut" | "lure" | "breed" | "cull"; kept: Kept; pen: Place | null } | null {
  if (!shelter() || myFarms().length < FARMS_FIRST) return null;
  // A full stack gets a visit even when another herd used the ordinary turn.
  if (extraEggVisit) {
    for (const pen of myPens()) {
      if (!built(pen) || !loaded(pen) || pen.details?.["eggsDay"] === gameDay()) continue;
      if (kindOfPen(pen) !== chickenKind && !inside(pen, "chicken").length) continue;
      const loose = looseEggs(pen).reduce((n, e) => n + (e.getDroppedItem()?.count ?? 0), 0);
      if (count("egg") + loose + storedInReach("egg") >= KEEP.penEggs) return { what: "breed", kept: chickenKind, pen };
    }
    return null;
  }
  // One it began is finished first, where it began it
  const begun = myPens().find((p) => !built(p));
  if (begun && kindOfPen(begun)) return { what: "build", kept: kindOfPen(begun)!, pen: begun };
  // A gate standing open first: they walk out of it
  const home = shelter()!;
  const open = myPens().filter(built).find((p) => knownBlock(gateOf(p, home).gate)?.getProperties()["open"] === true);
  if (open && kindOfPen(open)) return { what: "shut", kept: kindOfPen(open)!, pen: open };
  type Herd = { kept: Kept; pen: Place };
  let atTarget: Herd | undefined;
  let hungry: Herd | undefined;
  let needsPair: Herd | undefined;
  let chickenPair: Herd | undefined;
  let eggs: Herd | undefined;
  const present = new Set<string>();
  for (const pen of myPens().filter(built)) {
    if (!loaded(pen)) continue;
    const stock = herds(pen);
    const intended = kindOfPen(pen);
    if (!stock.length && intended && wild(intended.animal).length && canFeed(intended, 1)) needsPair ??= { kept: intended, pen };
    for (const { kept, here } of stock) {
      present.add(kept.animal);
      const grown = here.filter(adult);
      if (grown.length > PEN_ADULTS && grown.some((e) => !e.metadata?.[CUSTOM_NAME])) return { what: "cull", kept, pen };
      if (kept.animal === "chicken" && eggsDue(pen)) eggs ??= { kept, pen };
      if (grown.length < 2) {
        if (here.length === 1 && wild(kept.animal).length && canFeed(kept, 1)) needsPair ??= { kept, pen };
        continue;
      }
      if (!feedDue(pen, kept) || !canFeed(kept, 2)) continue;
      if (kept.animal === "chicken") chickenPair ??= { kept, pen };
      if (grown.length < PEN_ADULTS) hungry ??= { kept, pen };
      else if (grown.length === PEN_ADULTS && (kept.animal === "chicken" || here.length === grown.length) &&
        (!atTarget || Number(pen.details?.[fedKey(kept)] ?? -1) < Number(atTarget.pen.details?.[fedKey(atTarget.kept)] ?? -1))) atTarget = { kept, pen };
    }
  }
  // A lone hen with an egg can be listed before a pair in a mixed pen.
  const chickens = chickenPair ?? eggs;
  if (chickens && tripArrowsDue()) return { what: "breed", ...chickens };
  if (hungry) return { what: "breed", ...hungry };
  if (needsPair) return { what: "lure", ...needsPair };
  // (with its library due and no pen of an animal that gives leather, one of
  // those first: its books take a piece each)
  const leatherPen = myPens().some((p) => LEATHER_ANIMALS.includes(String(p.details?.["animal"])));
  const order = libraryDue() && !leatherPen ? [...PEN_ANIMALS].sort((a, b) => Number(LEATHER_ANIMALS.includes(b.animal)) - Number(LEATHER_ANIMALS.includes(a.animal))) : [...PEN_ANIMALS];
  const next = order.find((k) => !present.has(k.animal) && !myPens().some((p) => p.details?.["animal"] === k.animal) && wild(k.animal).length >= 2);
  if (next) return { what: "build", kept: next, pen: null };
  atTarget ??= chickens;
  return atTarget ? { what: "breed", ...atTarget } : null;
}

export const pensDue = (extraEggVisit = false): boolean => penWork(extraEggVisit) !== null;

/** Start a flock without waiting for the ordinary turn shared by all livestock. */
export async function startChickenFlock(): Promise<ActionResult> {
  if (chickenPenReady()) return ok();
  if (!daylight()) return fail("after_dark", "I lead chickens by daylight");
  const home = shelter();
  if (!home) return fail("not_found", "no home for a chicken pen");
  const back = await (await import("./choreTurns")).comeHome();
  if (!back.ok) return back;
  if (isCommandCancelled()) return fail("aborted", "stopped");
  const progress = (detail: string): ActionResult => ({ ...fail("partial", detail), advanced: true });
  const fields = myFarms().length;
  if (fields < FARMS_FIRST) {
    const made = await makeFarm();
    return made.ok && myFarms().length > fields ? progress("another field ready for my pens") : made;
  }
  gateHeld = false;
  return holdingOn(async (): Promise<ActionResult> => {
    const pens = myPens();
    const grown = (pen: Place) => inside(pen, "chicken").filter(adult).length;
    const pair = pens.find(p => built(p) && grown(p) >= 2);
    const pen = pair ?? pens.find(p => kindOfPen(p) === chickenKind) ?? pens.find(p => built(p) && grown(p) > 0);
    if (!pen || !built(pen)) {
      const made = await buildPen(chickenKind, pen ?? null);
      return made.ok ? progress("chicken pen built, ready to lead chickens") : made;
    }
    if (isOpen(gateOf(pen, home).gate)) {
      const shut = await shutGate(pen);
      if (!shut.ok) return shut;
    }
    if (chickenPenReady()) return ok();
    if (!canFeed(chickenKind, 2)) await breakGrass(2);
    if (isCommandCancelled()) return fail("aborted", "stopped");
    if (grown(pen) >= 2) {
      if (!feedDue(pen, chickenKind)) return fail("not_ready", "the chickens need another feeding day");
      return breed(pen, chickenKind);
    }
    if (!wild("chicken").length) {
      if (eggsDue(pen)) {
        const hatched = await breed(pen, chickenKind, true);
        if (hatched.ok) return progress("threw eggs inside the chicken pen");
        if (wasStopped(hatched)) return hatched;
      }
      if (inside(pen, "chicken").length >= 2) return fail("not_ready", "waiting for the chicks to grow");
      if (!(await holdFood(chickenKind, 1))) return fail("missing_items", "no seeds to lead chickens");
      const { exploreFor } = await import("./explore");
      await exploreFor("chickens to lead home", () => wild("chicken").length > 0 || !daylight(), 2);
    }
    if (isCommandCancelled()) return fail("aborted", "stopped");
    if (!daylight()) return fail("after_dark", "I lead chickens by daylight");
    const before = grown(pen);
    const led = await lure(pen, chickenKind);
    if (!led.ok) return led;
    return grown(pen) > before ? progress("more chickens in the pen") : fail("not_ready", "no new chicken followed me in");
  });
}

/** Why there's nothing to do with pens, for the log. */
export const pensIdle = (): string =>
  `${myFarms().length} fields, ${myPens().length} pens; wild adults near home: ${PEN_ANIMALS.map((k) => `${wild(k.animal).length} of ${animals(k.animal).length} ${k.animal}`).join(", ")}`;

/** One go at its pens. */
export async function tendPens(extraEggVisit = false): Promise<void> {
  protectPens();
  for (const pen of myPens().filter(built).filter(loaded)) {
    const stock = herds(pen);
    if (!stock.length) console.log(`Pens: ${pen.name} is empty.`);
    for (const { kept, here } of stock) {
      console.log(`Pens: in the ${pen.name}: ${here.filter(adult).length} grown, ${here.filter((e) => !adult(e)).length} young ${kept.animal} (${here.map((e) => e.position.floored()).join(" ")}).`);
    }
  }
  const work = penWork(extraEggVisit);
  if (!work) return;
  // (held to the end: ore seen on the way cut in, and the animals were left)
  gateHeld = false;
  const got = await holdingOn(async () =>
    work.what === "shut"
      ? await shutGate(work.pen!)
      : work.what === "build"
      ? await buildPen(work.kept, work.pen)
      : work.what === "lure"
        ? await lure(work.pen!, work.kept)
        : work.what === "breed"
          ? await breed(work.pen!, work.kept, extraEggVisit)
          : await cull(work.pen!, work.kept));
  if (wasStopped(got) || isCommandCancelled()) return;
  if (got.ok) await note("Done: tending my animal pens.");
  else {
    console.log(`Pens: ${work.what} for the ${work.kept.animal}s didn't come off (${describeFailure(got)}).`);
    await note(`Couldn't finish tending the ${work.kept.animal} pen: ${describeFailure(got)}.`);
  }
}

/** Walks outside its pens: over the ground, digging and putting nothing. */
const walk = (goal: pf.goals.Goal): Promise<ActionResult> =>
  overGround(() => diggingOnly(() => false, () => pathing.withRules({ allow1by1towers: false, scafoldingBlocks: [] as number[], allowSprinting: false }, () => goTo(goal))));

/** Straight to the middle of a cell by its own legs (inside a pen, or through its gate). */
async function stepTo(cell: Vec3, byDrop = false): Promise<boolean> {
  const to = cell.offset(0.5, 0, 0.5);
  const off = (): number => Math.hypot(bot.entity.position.x - to.x, bot.entity.position.z - to.z);
  pathing.stop();
  await lookAt(to.offset(0, 1.62, 0));
  const above = (): boolean => bot.entity.position.y > cell.y + 0.6;
  const down = above() && bot.entity.onGround && !inWater();
  const creep = down || (byDrop && bot.entity.onGround && Math.abs(bot.entity.position.y - cell.y) < 0.5 && !inWater());
  if (creep) setControl("sneak", true);
  setControl("forward", true);
  try {
    const until = Date.now() + 4_000;
    while (Date.now() < until && (off() > 0.2 || above()) && !isCommandCancelled()) {
      if (down) {
        // Creep to the lip, then let go of forward as soon as the drop
        // begins. Walking all the way down carries it past a narrow step.
        if (off() <= 0.35 || !bot.entity.onGround) setControl("sneak", false);
        if (!bot.entity.onGround) {
          setControl("forward", false);
          while (!bot.entity.onGround && !inWater() && Date.now() < until && !isCommandCancelled()) await sleep(20);
          break;
        }
      }
      // (up a block)
      setControl("jump", cell.y > bot.entity.position.y + 0.5);
      await sleep(down ? 20 : 50);
      // Momentum from the last step can carry it past a turn on level ground.
      if (off() > (down ? 0.35 : 0.2)) await lookAt(to.offset(0, 1.62, 0));
    }
  } finally {
    setControl("forward", false);
    setControl("jump", false);
    if (creep) setControl("sneak", false);
  }
  return off() <= 0.6 && (!down || Math.abs(bot.entity.position.y - cell.y) <= 0.6);
}

const isOpen = (at: Vec3): boolean => knownBlock(at)?.getProperties()["open"] === true;

async function setGate(at: Vec3, open: boolean): Promise<boolean> {
  for (let tries = 0; tries < 3 && isOpen(at) !== open; tries++) {
    const block = knownBlock(at);
    if (!block) return false;
    await useBlock(block);
    await sleep(300);
  }
  return isOpen(at) === open;
}

// While a gate is held open on purpose (animals coming through it)
let gateHeld = false;

/**
 * Called every second: a pen gate standing open beside it is shut. A walk
 * opens a fence gate on its way and leaves it so, and the animals walk out.
 */
export async function shutPenGates(): Promise<void> {
  const home = shelter();
  if (gateHeld || !bot.entity || !home) return;
  for (const pen of myPens().filter(built)) {
    const g = gateOf(pen, home);
    const block = knownBlock(g.gate);
    if (!block || block.getProperties()["open"] !== true) continue;
    const off = bot.entity.position.distanceTo(g.gate.offset(0.5, 0, 0.5));
    // (not while it's still in the gateway)
    if (off > 1.3 && off <= 4) await useBlock(block);
  }
}

/** Over to a pen's gate, and it's shut. */
async function shutGate(pen: Place): Promise<ActionResult> {
  const home = shelter();
  if (!home) return fail("not_found", "no home");
  const g = gateOf(pen, home);
  const there = await walk(new pf.goals.GoalNear(g.out.x, g.out.y, g.out.z, 2));
  if (!there.ok) return there;
  return (await setGate(g.gate, false)) ? ok() : fail("refused", "the pen's gate didn't shut");
}

/** Through a pen's gate, in or out, closing it behind (`open`: left open, for what follows). */
async function crossGate(pen: Place, way: "in" | "out", open = false): Promise<ActionResult> {
  const home = shelter();
  if (!home) return fail("not_found", "no home");
  const g = gateOf(pen, home);
  const [from, to] = way === "in" ? [g.out, g.in] : [g.in, g.out];
  // From outside, the step rule keeps even the way to the inner doorstep shut.
  if (way === "out" && !inPen(pen, bot.entity.position, RING)) return isOpen(g.gate) ? shutGate(pen) : ok();
  if (way === "in") {
    const there = await walk(new pf.goals.GoalBlock(from.x, from.y, from.z));
    if (!there.ok) return there;
  } else if (!(await walk(new pf.goals.GoalBlock(from.x, from.y, from.z))).ok && !(await stepTo(from))) {
    // (round the animals in its way by a walk; straight on only if that fails)
    return fail("unreachable", "I couldn't get to the gate from inside the pen");
  }
  if (!(await setGate(g.gate, true))) return fail("refused", "the pen's gate didn't open");
  let through = (await stepTo(g.gate)) && (await stepTo(to));
  // (an animal standing in the gateway: a walk finds its way out round it)
  if (!through && way === "out") through = (await walk(new pf.goals.GoalBlock(to.x, to.y, to.z))).ok;
  if (!(open && through) && !(await setGate(g.gate, false))) console.log(`Pens: couldn't close the gate at ${g.gate}.`);
  return through ? ok() : fail("unreachable", "I couldn't get through the pen's gate");
}

/** The wood it has most of, on it and in its chests, in planks (a log is 4): what its fence is made of. */
async function mostWood(): Promise<string> {
  const { storedOwn } = await import("../actions/storage");
  const has = (name: string): number => count(name) + storedOwn(name);
  const woods = ["oak", "spruce", "birch", "jungle", "acacia", "dark_oak", "mangrove", "cherry"];
  return woods.map((w) => ({ w, n: has(`${w}_planks`) + 4 * has(`${w}_log`) })).sort((a, b) => b.n - a.n)[0]!.w;
}

/** Level ground, a fence round it with a gate toward home, torches on its corners. */
async function buildPen(kept: Kept, begun: Place | null): Promise<ActionResult> {
  const home = shelter();
  if (!home) return fail("not_found", "no home");
  let middle: { x: number; y: number; z: number } | null = begun;
  if (!middle) {
    const { byMyHouse } = await import("../building/project");
    middle = await penSpot(home, HALF, (p) => myPens().some((pen) => inPen(pen, p, 2 * RING + 1)) || byMyHouse(new Vec3(p.x, p.y, p.z), RING + 1));
  }
  if (!middle) return fail("not_found", `no level ground for a ${kept.animal} pen near home`);
  let side = begun?.details?.["side"] as [number, number] | undefined;
  const record = (done: boolean): Promise<void> => addPlace({ kind: "pen", name: `${kept.animal} pen`, x: middle!.x, y: middle!.y, z: middle!.z, details: { animal: kept.animal, built: done, ...(side ? { side } : {}) } });
  await record(false);
  const { acquire } = await import("./acquire");
  const { liveWorld } = await import("./world");
  const planks = await mostWood();
  const fences = ringCells(middle).length - 1;
  for (const [item, n] of [[`${planks}_fence`, fences], [`${planks}_fence_gate`, 1], ["torch", 4]] as const) {
    if (count(item) >= n) continue;
    const made = await acquire(item, n, liveWorld);
    if (!made.ok) return made;
  }
  report(`I'm building a pen for ${kept.animal}s by my fields, at ${middle.x}, ${middle.z}.`);
  await levelPlot(new Vec3(middle.x, middle.y, middle.z), HALF);
  if (isCommandCancelled()) return fail("aborted", "stopped");
  // The gate on a side with ground to stand on in front of it (on a slope, the
  // one facing home hung over a drop)
  const level = (at: Vec3): boolean => knownBlock(at.offset(0, -1, 0))?.boundingBox === "block" && knownBlock(at)?.boundingBox !== "block" && knownBlock(at.offset(0, 1, 0))?.boundingBox !== "block";
  const way = sidesToward(middle, home).find((v) => level(gateOf({ ...middle!, details: { side: [v.x, v.z] } }, home).out));
  if (!way) return fail("not_found", "no side of the pen has ground in front to put its gate on");
  side = [way.x, way.z];
  await record(false);
  const g = gateOf({ ...middle, details: { side } }, home);
  const { placeBlockResult } = await import("../actions/blockPlacing");
  // (a post already where the gate now goes comes out first)
  if (/_fence$/.test(knownBlock(g.gate)?.name ?? "")) {
    const { breakBlockAtResult } = await import("../actions/blockBreaking");
    const out = await breakBlockAtResult(g.gate.x, g.gate.y, g.gate.z);
    if (!out.ok) return out;
  }
  // (a post something is in the way of is left, and tried once more after the rest)
  let blocked: ActionResult | null = null;
  for (let pass = 0; pass < 2; pass++) {
    blocked = null;
    for (const cell of ringCells(middle)) {
      if (isCommandCancelled()) return fail("aborted", "stopped");
      if (cell.equals(g.gate) || /_fence$/.test(knownBlock(cell)?.name ?? "")) continue;
      // From outside it, or from inside where that side has no ground (the
      // gate's cell stays open till the end, so it never fences itself in)
      const away = cell.minus(new Vec3(middle.x, cell.y, middle.z));
      const outward = new Vec3(Math.sign(away.x), 0, Math.sign(away.z));
      const outside = cell.plus(outward);
      const stand = level(outside) ? outside : cell.minus(outward);
      await walk(new pf.goals.GoalNear(stand.x, stand.y, stand.z, 1));
      const put = await placeBlockResult(`${planks}_fence`, cell.x, cell.y, cell.z);
      if (!put.ok) blocked = put;
    }
    if (!blocked) break;
  }
  if (blocked && !blocked.ok) return blocked;
  // (torches before the gate: it goes in and out by the gap for the far ones)
  for (const [dx, dz] of [[-RING, -RING], [-RING, RING], [RING, -RING], [RING, RING]] as const) {
    if (count("torch") === 0) break;
    await placeBlockResult("torch", middle.x + dx, middle.y + 2, middle.z + dz, "post");
  }
  // The gate from in front of it, so it opens along the way through
  const front = await walk(new pf.goals.GoalBlock(g.out.x, g.out.y, g.out.z));
  if (!front.ok) return front;
  await lookAt(g.in.offset(0.5, 1, 0.5));
  if (!/_fence_gate$/.test(knownBlock(g.gate)?.name ?? "")) {
    const put = await placeBlockResult(`${planks}_fence_gate`, g.gate.x, g.gate.y, g.gate.z);
    if (!put.ok) return put;
  }
  await record(true);
  protectPens();
  report(`My ${kept.animal} pen stands. Next I'll bring two ${kept.animal}s to it.`);
  return ok();
}

/** Its food for them, out of its chests if it has none on it, and into its hand. */
async function holdFood(kept: Kept, n: number): Promise<string | null> {
  if (foodCount(kept) < n) {
    const { takeItems } = await import("../actions/storage");
    for (const name of kept.food) {
      while (foodCount(kept) < n && !isCommandCancelled() && storedInReach(name) > 0) {
        const before = count(name);
        await takeItems([{ name, count: FOOD_TAKEN }], true);
        if (count(name) <= before) break;
      }
    }
  }
  return equipFood(kept);
}

/** Inside the pen only what's in the bag. A trip to a chest can build a step over the fence. */
async function equipFood(kept: Kept): Promise<string | null> {
  const food = foodFor(kept);
  return food && (await equipItem(food, "hand")).ok ? food : null;
}

/** Its food away, so they don't follow it out. */
async function putFoodAway(): Promise<void> {
  const tool = bot.inventory.items().find((i) => /_(sword|pickaxe|axe|shovel)$/.test(i.name));
  if (tool) await equipItem(tool.name, "hand");
}

/** Puts down the blocks an animal needs to walk over (skills/herdWays). */
async function laySteps(cells: Vec3[]): Promise<boolean> {
  const item = ["dirt", "cobblestone"].find((n) => count(n) >= cells.length) ?? "cobblestone";
  if (count(item) < cells.length) {
    const { acquire } = await import("./acquire");
    const { liveWorld } = await import("./world");
    if (!(await acquire(item, cells.length, liveWorld)).ok) return false;
  }
  const { placeBlockResult } = await import("../actions/blockPlacing");
  for (const cell of cells) {
    if (isCommandCancelled()) return false;
    await walk(new pf.goals.GoalNear(cell.x, cell.y, cell.z, 3));
    const put = await placeBlockResult(item, cell.x, cell.y, cell.z);
    if (!put.ok) return false;
    console.log(`Pens: put ${item} at ${cell} so they can walk to the pen.`);
  }
  return true;
}

/**
 * Two wild ones led home by their food and into the pen, along ground they can
 * walk (skills/herdWays): the bot goes a few steps ahead of the hindmost.
 */
async function lure(pen: Place, kept: Kept): Promise<ActionResult> {
  const home = shelter();
  if (!home) return fail("not_found", "no home");
  if (!(await holdFood(kept, 1))) return fail("missing_items", `no food to lead ${kept.animal}s with`);
  const g = gateOf(pen, home);
  const near = wild(kept.animal);
  if (near.length === 0) return fail("not_found", `no ${kept.animal}s near home`);
  const want = Math.max(1, 2 - inside(pen, kept.animal).filter(adult).length);
  const blocked = new Set<string>();
  // Animals are picked by distance from home, but the map starts at the
  // gate. Cover even those on the far side of the house from the pen.
  const routes = () => {
    const spots = near.map((e) => e.position.floored());
    const range = Math.max(LEAD_RANGE, ...spots.map((p) => Math.max(Math.abs(p.x - g.out.x), Math.abs(p.z - g.out.z))));
    return herdWays(g.out, range, spots, blocked);
  };
  let ways = await routes();
  // Too few can walk here: a step or two put down for the nearest that can't
  for (const e of near.filter((a) => !onWay(ways, a.position)).sort((a, b) => a.position.distanceTo(g.out) - b.position.distanceTo(g.out))) {
    if (near.filter((a) => onWay(ways, a.position)).length >= want || isCommandCancelled()) break;
    const put = await joinUp(ways, e.position, MOST_STEPS, isProtected);
    if (put && (await laySteps(put))) ways = await routes();
  }
  const picks = near
    .filter((e) => onWay(ways, e.position))
    .sort((a, b) => onWay(ways, a.position)!.left - onWay(ways, b.position)!.left)
    .slice(0, want);
  console.log(`Pens: ${near.length} ${kept.animal}(s) near home, ${near.filter((e) => onWay(ways, e.position)).length} with a way to walk to the pen: ${near.map((e) => `${e.position.floored()} ${onWay(ways, e.position)?.left ?? "no way"}`).join(", ")}.`);
  if (picks.length === 0) return fail("not_found", `no ${kept.animal} can walk from where it is to the pen`);
  const following = new Set<Entity>();
  const followers = (): Entity[] => [...following].filter((e) => e.isValid);
  // To them first (one already with it trails along)
  for (const e of picks) {
    if (isCommandCancelled()) break;
    // (one at a time unless they're side by side: a far one sees no food)
    if (following.size > 0 && ![...following].some((f) => f.position.distanceTo(e.position) <= TOGETHER)) continue;
    await holdFood(kept, 1);
    const to = await walk(new pf.goals.GoalNear(e.position.x, e.position.y, e.position.z, 3));
    if (to.ok || e.position.distanceTo(bot.entity.position) <= 6) following.add(e);
    else console.log(`Pens: couldn't get to the ${kept.animal} at ${e.position.floored()} (${describeFailure(to)}).`);
  }
  if (following.size === 0) return fail("unreachable", `I couldn't get to any ${kept.animal}`);
  report(`Leading ${following.size} ${kept.animal}${following.size === 1 ? "" : "s"} to the pen.`);
  // Steps left and since when it got no further, for each
  const gain = new Map<Entity, { left: number; at: number }>();
  const until = Date.now() + LEAD_MS;
  let told = 0;
  let lost = 0; // walks back to them that failed, in a row
  while (followers().length > 0 && Date.now() < until && !isCommandCancelled()) {
    holdPosition(5_000);
    // (whatever else took its hand, they follow only the food)
    if (!kept.food.some((f) => f === bot.heldItem?.name)) await holdFood(kept, 1);
    let rear: Entity | null = null;
    let most = -1;
    for (const e of followers()) {
      const cell = onWay(ways, e.position);
      const left = cell?.left ?? Number.MAX_SAFE_INTEGER;
      const was = gain.get(e);
      if (!was || (cell && left < was.left)) gain.set(e, { left, at: Date.now() });
      else if (left > AT_GATE && Date.now() - was.at > LAG_MS) {
        console.log(`Pens: a ${kept.animal} at ${e.position.floored()} got no further; leaving it.`);
        following.delete(e);
        continue;
      }
      if (cell && left > most) [rear, most] = [e, left];
    }
    if (Date.now() - told >= 10_000) {
      told = Date.now();
      console.log(`Pens: leading from ${bot.entity.position.floored()}: ${followers().map((f) => `${kept.animal} at ${f.position.floored()}, ${onWay(ways, f.position)?.left ?? "off the way"} left`).join("; ")}; holding ${bot.heldItem?.name ?? "nothing"}.`);
    }
    if (rear && most <= AT_GATE) break;
    // Cell by cell along the way the animals walk (the pathfinder took other
    // ways, or wedged), far enough ahead of the hindmost that it has to walk
    // (within 2.5 blocks of the food it counts as there) and near enough to
    // see the food (within 10)
    const lagger = rear ?? followers()[0];
    if (!lagger) break;
    const off = lagger.position.distanceTo(bot.entity.position);
    // (a step straight on only from its very cell: from the one beside, the
    // next could be across a gap, and it walked off an edge, 18 blocks down)
    const here = cellOn(ways, bot.entity.position);
    if (off > SEES || !here) {
      const back = onWay(ways, bot.entity.position);
      const to = off > SEES || !back ? lagger.position : back.at;
      const went = await walk(new pf.goals.GoalNear(to.x, to.y, to.z, off > SEES || !back ? 2 : 0));
      if (went.ok) lost = 0;
      else if (!wasStopped(went) && ++lost >= MOST_LOST) return fail("unreachable", `I couldn't get back to the ${kept.animal}s (${describeFailure(went)})`);
      await sleep(1_000);
    } else if (off < AHEAD && here.next !== null) {
      const { at: next, edge } = ways.get(here.next)!;
      // (a step its legs alone didn't make: the pathfinder's way to that cell)
      if (!(await stepTo(next, edge)) && !isCommandCancelled()) {
        console.log(`Pens: couldn't step from ${bot.entity.position} to ${next}; walking there.`);
        const went = await walk(new pf.goals.GoalNear(next.x, next.y, next.z, 0));
        if (!went.ok && !wasStopped(went)) {
          // A boat or another obstacle may have come into view on the
          // way. Leave this step out for the rest of this trip.
          blocked.add(here.next);
          ways = await routes();
        }
      }
    } else await sleep(250);
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (followers().length === 0) return fail("unreachable", `the ${kept.animal}s didn't come along`);
  if (followers().every((e) => (onWay(ways, e.position)?.left ?? 99) > 6)) return fail("timeout", `it took too long to bring the ${kept.animal}s home`);
  // In, the gate left open behind it for them
  gateHeld = true;
  const entered = await crossGate(pen, "in", true);
  if (!entered.ok) return entered;
  await equipFood(kept);
  // On across toward the far side as they come: near enough to the gate for
  // the food to be seen, far enough that they have to walk in
  const way = g.in.minus(g.gate);
  const cells = Array.from({ length: 2 * HALF + 1 }, (_, i) => g.in.plus(way.scaled(i)));
  for (const wait = Date.now() + 45_000; Date.now() < wait && followers().some((e) => !inPen(pen, e.position)) && !isCommandCancelled(); ) {
    holdPosition(5_000);
    if (!kept.food.some((f) => f === bot.heldItem?.name) && !(await equipFood(kept))) break;
    const late = followers().find((e) => !inPen(pen, e.position))!;
    if (Date.now() - told >= 8_000) {
      told = Date.now();
      console.log(`Pens: waiting in the pen at ${bot.entity.position.floored()} for the ${kept.animal} at ${late.position.floored()}; gate ${isOpen(g.gate) ? "open" : "shut"}, holding ${bot.heldItem?.name ?? "nothing"}.`);
    }
    const spot = [...cells].reverse().find((c) => late.position.distanceTo(c) <= SEES - 1) ?? cells[0]!;
    if (Math.hypot(spot.x + 0.5 - bot.entity.position.x, spot.z + 0.5 - bot.entity.position.z) > 0.6) await stepTo(spot);
    await sleep(500);
  }
  await sleep(1_500);
  await putFoodAway();
  gateHeld = false;
  const left = await crossGate(pen, "out");
  const got = inside(pen, kept.animal).filter(adult).length;
  report(got > 0 ? `${got} ${kept.animal}${got === 1 ? " is" : "s are"} in the pen.` : `The ${kept.animal}s didn't follow me in this time.`);
  return left.ok && got > 0 ? ok() : left.ok ? fail("missing_items", `no ${kept.animal}s followed into the pen`) : left;
}

// Aim at a clear patch well inside the fence. Check again after turning,
// since a chicken following the seeds can walk into the throw.
async function hatchEggs(pen: Place): Promise<number> {
  const home = shelter();
  if (!home) return 0;
  const gate = gateOf(pen, home).gate;
  const safe = () => !isCommandCancelled() && !isAnyReflexActive() && bot.entity.onGround &&
    inPen(pen, bot.entity.position) && Math.abs(bot.entity.position.y - pen.y - 1) < 0.2 &&
    knownBlock(gate)?.getProperties()["open"] === false;
  for (const drop of looseEggs(pen)) {
    if (!safe() || count("egg") >= KEEP.penEggs) break;
    if (drop.isValid && inPen(pen, drop.position)) await stepTo(drop.position.floored());
  }
  if (!count("egg") || !safe()) return 0;
  const middle = new Vec3(pen.x, pen.y + 1, pen.z);
  await stepTo(middle);
  const targets: Vec3[] = [];
  for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) targets.push(middle.offset(x + 0.5, 0, z + 0.5));
  const clearGround = (p: Vec3) =>
    knownBlock(p.offset(0, -1, 0))?.boundingBox === "block" &&
    knownBlock(p)?.name === "air" && knownBlock(p.offset(0, 1, 0))?.name === "air";
  const clear = (p: Vec3) => p.distanceTo(bot.entity.position) <= 1.6 && clearGround(p) &&
    !Object.values(bot.entities).some(e => {
      if (e === bot.entity || !e.isValid || e.name === "item" || Math.abs(e.position.y - p.y) >= 2) return false;
      const from = bot.entity.position;
      const dx = p.x - from.x, dz = p.z - from.z;
      const x = e.position.x - from.x, z = e.position.z - from.z;
      const t = Math.max(0, Math.min(1, (x * dx + z * dz) / (dx * dx + dz * dz || 1)));
      return Math.hypot(x - t * dx, z - t * dz) < e.width / 2 + 0.4;
    });
  // A chick at its feet can block every throw from the middle.
  const steps = [middle.offset(-1, 0, 0), middle.offset(1, 0, 0)].filter(clearGround);
  let thrown = 0;
  while (thrown < KEEP.penEggs && count("egg") && safe()) {
    if (bot.heldItem?.name !== "egg" && !(await equipItem("egg", "hand")).ok) break;
    const aim = targets.find(clear);
    if (!aim) {
      const next = steps.shift();
      if (!next || !(await stepTo(next))) break;
      continue;
    }
    const before = count("egg");
    const used = await useHeldItemToward(aim, () => safe() && bot.heldItem?.name === "egg" && clear(aim));
    if (!used.ok) break;
    await sleep(400);
    if (count("egg") !== before - 1) break;
    thrown++;
  }
  if (thrown) console.log(`Pens: threw ${thrown} eggs inside the fence.`);
  return thrown;
}

/** Feed every adult pair, including parents whose earlier chicks are still growing. */
async function breed(pen: Place, kept: Kept, extraEggVisit = false): Promise<ActionResult> {
  const chicken = kept.animal === "chicken";
  const feeding = !extraEggVisit && feedDue(pen, kept);
  const retry = chicken && pen.details?.["chickenRetry"] === gameDay();
  const previous = retry ? pen.details?.["fedBirds"] : [];
  const served = new Set<string>(Array.isArray(previous) ? previous : []);
  const eligible = () => inside(pen, kept.animal).filter(e => adult(e) && (!e.uuid || !served.has(e.uuid)));
  // More birds can come into view on the way from storage.
  const wanted = feeding ? Math.max(chicken ? PEN_ADULTS : 0, eligible().length) : 0;
  const eggs = chicken && eggsDue(pen);
  if (eggs) {
    const { takeItems } = await import("../actions/storage");
    // Each withdrawal visits one chest. The nearest may hold only a few.
    while (count("egg") < KEEP.penEggs && !isCommandCancelled() && storedInReach("egg")) {
      const before = count("egg");
      await takeItems([{ name: "egg", count: KEEP.penEggs - before }], true);
      if (count("egg") <= before) break;
    }
  }
  if (wanted) await holdFood(kept, wanted);
  if ((!feeding || foodCount(kept) < 2) && !eggs) return fail("missing_items", `no pair of ${kept.animal}s ready to feed`);
  // Keep the flock away from the open gate.
  if (chicken) await putFoodAway();
  if (isCommandCancelled()) return fail("aborted", "stopped");
  const entered = await crossGate(pen, "in");
  if (!entered.ok) return entered;
  const adults = eligible().length;
  const available = feeding ? Math.min(adults, foodCount(kept)) : 0;
  const toFeed = available - (available % 2);
  const fed = new Set<Entity>();
  for (let pass = 0; pass < (chicken ? 2 : 1) && fed.size < toFeed; pass++) {
    for (const e of eligible()) {
      if (fed.size >= toFeed || isCommandCancelled()) break;
      if (fed.has(e)) continue;
      const food = await equipFood(kept);
      if (!food) break;
      if (e.position.distanceTo(bot.entity.position) > 2.5) await stepTo(e.position.floored());
      const before = count(food);
      if (e.isValid && inPen(pen, e.position) && !isCommandCancelled() &&
          bot.heldItem?.name === food && e.position.distanceTo(bot.entity.position) <= 3.5 && (await useEntity(e)).ok) {
        await sleep(500);
        if (count(food) === before - 1) fed.add(e);
      }
    }
  }
  await putFoodAway();
  const thrown = eggs ? await hatchEggs(pen) : 0;
  if (eggs) await putFoodAway();
  const remaining = eligible().filter(e => !fed.has(e)).length;
  if (chicken) {
    const young = inside(pen, kept.animal).filter(e => !adult(e)).length;
    console.log(`Pens: ${adults} adult chickens to check inside, ${fed.size} fed, ${remaining} still unfed, ${young} young in the pen.`);
  }
  const left = await crossGate(pen, "out");
  const latest = myPens().find(p => p.x === pen.x && p.y === pen.y && p.z === pen.z);
  if (latest && (fed.size >= 2 || thrown || (chicken && feeding))) {
    const details = { ...latest.details };
    if (chicken && feeding) {
      const home = shelter();
      if (fed.size >= 2 && left.ok && home && knownBlock(gateOf(pen, home).gate)?.getProperties()["open"] === false) {
        details["chickenPairFed"] = true;
      }
      // Allow one more visit for missed pairs without feeding the same
      // birds twice after their breeding cooldown expires.
      if (remaining >= 2 && !retry) {
        details["chickenRetry"] = gameDay();
        details["fedBirds"] = [...fed].flatMap(e => e.uuid ? [e.uuid] : []);
      } else {
        delete details["chickenRetry"];
        delete details["fedBirds"];
        if (remaining < 2) details["chickensFed"] = gameDay();
        else details["chickensTried"] = gameDay();
      }
    } else if (fed.size >= 2) details[fedKey(kept)] = gameDay();
    if (thrown) details["eggsDay"] = gameDay();
    await addPlace({ kind: "pen", name: pen.name, x: pen.x, y: pen.y, z: pen.z, details });
  }
  if (fed.size >= 2) report(`Fed ${fed.size} ${kept.animal}s.`);
  if (left.ok && fed.size < 2 && !thrown) return fail("refused", eggs ? "no eggs thrown or pair fed" : `fewer than two ${kept.animal}s took food`);
  return left;
}

/** Look in every loaded pen, including mixed herds. Count only feathers picked up. */
export async function takePenFeathers(amount: number): Promise<ActionResult> {
  if (!shelter()) return fail("missing_items", "no home pens");
  const before = count("feather");
  const chicken = chickenKind;
  protectPens();
  for (const pen of myPens().filter(built).filter(loaded)) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    const left = before + amount - count("feather");
    if (left <= 0) break;
    const grown = inside(pen, chicken.animal).filter(adult);
    gateHeld = false;
    if (grown.length > PEN_ADULTS && grown.some((e) => !e.metadata?.[CUSTOM_NAME])) {
      const got = await holdingOn(() => cull(pen, chicken, left));
      if (!got.ok) return got;
    }
    // The planner can ask for feathers before the next ordinary pen turn.
    // Young birds never count as a supply of feathers.
    if (grown.length && daylight() && tripArrowsDue() && !isCommandCancelled() &&
        ((grown.length >= 2 && feedDue(pen, chicken) && canFeed(chicken, 2)) || eggsDue(pen))) {
      const tended = await holdingOn(() => breed(pen, chicken));
      if (wasStopped(tended) || isCommandCancelled()) return fail("aborted", "stopped");
    }
  }
  return count("feather") > before ? ok() : fail("missing_items", "no feathers from surplus chickens");
}

/** The adults over PEN_ADULTS taken, and what they drop picked up. */
async function cull(pen: Place, kept: Kept, limit = Infinity): Promise<ActionResult> {
  // A sword sweep can kill the young and the adults it meant to keep.
  const tool = bot.inventory.items().find((i) => /_axe$/.test(i.name)) ?? bot.inventory.items().find((i) => !i.name.endsWith("_sword"));
  if (!tool || !(await equipItem(tool.name, "hand")).ok) return fail("missing_items", "no safe tool to take the surplus");
  const entered = await crossGate(pen, "in");
  if (!entered.ok) return entered;
  let taken = 0;
  const grown = () => inside(pen, kept.animal).filter(adult);
  const adults = grown();
  for (const e of adults.filter((e) => !e.metadata?.[CUSTOM_NAME]).slice(0, Math.min(limit, Math.max(0, adults.length - PEN_ADULTS)))) {
    for (const until = Date.now() + 10_000; e.isValid && Date.now() < until && !isCommandCancelled(); ) {
      if (e.position.distanceTo(bot.entity.position) > 2.5) await stepTo(e.position.floored());
      await lookAt(e.position.offset(0, 0.5, 0));
      if (isCommandCancelled() || bot.heldItem?.name !== tool.name || !inPen(pen, e.position) || grown().length <= PEN_ADULTS) break;
      hitEntity(e);
      await sleep(650);
    }
    if (!e.isValid) taken++;
  }
  fighting.stop();
  await sleep(500);
  for (const drop of Object.values(bot.entities).filter((d) => d.name === "item" && inPen(pen, d.position))) if (!isCommandCancelled()) await stepTo(drop.position.floored());
  const left = await crossGate(pen, "out");
  if (taken > 0) report(`Took ${taken} ${kept.animal}${taken === 1 ? "" : "s"} over the ${PEN_ADULTS} I keep.`);
  return left;
}

