// Path: src/skills/bridge.ts
// Bridges over the water round its house, one at a time, a low-priority job.
// Once a game day it looks over the land within BRIDGE_RADIUS of its house
// for the next place where one helps (skills/crossings says where: on its
// way out from its house, one each way, running that way) and
// writes it down, so it knows of it wherever it is. One from before that
// rule that isn't on such a way is taken down again (takeDown).
// How: straight from bank to bank at the banks' height, two blocks to walk on
// and a railing on each side, posts with lights at both ends and every
// LIGHT_EVERY blocks. It's made of what it has: what comes from the land
// round there first, then what its other bridges aren't made of. It's built
// block by block, forward from the deck it stands on. All of them are
// remembered: its own digging and walks never break them, and what's gone
// from one is put back.

import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { isUpTop, overGround } from "../core/overGround";
import { bot } from "../core/body";
import { groundTop, inAPit, PIT_DEEP, surfaceTop } from "../core/pits";
import { forgetScaffold, isOwnScaffold, recordScaffold } from "../core/scaffold";
import { inWater as standingInWater } from "../core/water";
import { isAnyReflexActive, reflexTakeovers } from "../core/reflexes";
import { isKeptOpen } from "../core/keptOpen";
import { catalog } from "../core/catalog";
import { breathe, columnAt } from "../core/chunks";
import { isCommandCancelled } from "../core/commandContext";
import { forbiddenAt } from "../core/forbidden";
import { nearMonument } from "../core/monuments";
import { forgetBlasted, isBlasted, isTheirs } from "../core/changes";
import { diggingOnly, isNatural, isProtected, placingOnly, protectCells, protectedBy, setStepRule } from "../core/movements";
import { chatter } from "../core/narrator";
import { breakBlock, goTo, knownBlock, pillarUp, placeBlockAt, setControl, withinReach } from "../core/primitives";
import { fail, ok, wasStopped, type ActionResult } from "../core/result";
import { placeBlockResult } from "../actions/blockPlacing";
import { goToKnown } from "../actions/goToKnown";
import { gives, topAt } from "../building/land";
import { billFor, type RecipeOf } from "../building/materials";
import { myHouse, nearMyHouses } from "../building/myHouse";
import { kindOf } from "../building/pieces";
import { atHand, bring, offered, recipes } from "../building/supply";
import { addPlace, forgetPlaces, getMemory, getPlaces, updateMemory, type Place } from "../managers/persistenceManager";
import { gameDay } from "../planner/diary";
import { shelter } from "./capabilities";
import { banksOf, cellOfBridge, columnsOf, MAX_SPAN, nextCrossing, onTheWayOut, ravineAhead, readLand, waterBetween, type BridgePlan } from "./crossings";
import { dimensionNow } from "./endgame/state";

/** How far round its house its bridges are. */
export const BRIDGE_RADIUS = 90;
// The land is read this much further: the way round a bridge may go there
const MARGIN = 48;
// It often swims where it went into the water this many times, this close together
const SWIMS_WANTED = 2;
const SAME_SWIM = 12;
export const LIGHT_EVERY = 12;
// Swims closer together in time than this are one swim
const SWIM_GAP_MS = 30_000;
const SWIMS_KEPT = 60;
// Off its fields, with their fence (their water is no river), and its houses
const OFF_FIELDS = 2;
const OFF_HOUSES = 3;
// Tries that fail before it leaves a place it hasn't begun to build at
const MOST_TRIES = 3;
// With more than this much of one gone, it's left as it is
const MOST_GONE = 0.5;
const ROOMY = 8; // free slots
// Bridges built by where they lie on its way out from its house (skills/crossings) are marked so
const RULE = 2;

type P3 = { x: number; y: number; z: number };
type P2 = { x: number; z: number };
/** What a bridge is made of: its deck and posts, its railings, its lights. */
export type Look = { deck: string; rail: string; light: string };

const cell = (p: P3): Vec3 => new Vec3(p.x, p.y, p.z);

// --- Its parts -----------------------------------------------------------------

/** Along a bridge, where its lights are: at both ends and every LIGHT_EVERY cells. Pure. */
export function lightRows(span: number): number[] {
  const rows = new Set<number>([0, span - 1]);
  for (let k = LIGHT_EVERY; k < span - 1; k += LIGHT_EVERY) rows.add(k);
  return [...rows].sort((a, b) => a - b);
}

type Part = { at: Vec3; part: "deck" | "post" | "rail" | "light"; row: number };

/** A bridge's cells, in the order they're put in: the deck forward, the rest on the way back. Those from before have no railings. Pure. */
export function partsOf(plan: BridgePlan): Part[] {
  const deck: Part[] = [];
  const rest: Part[] = [];
  const lit = new Set(lightRows(plan.span));
  for (let row = 0; row < plan.span; row++) for (const c of columnsOf(plan)) deck.push({ at: cell(cellOfBridge(plan, row, c)), part: "deck", row });
  for (let row = plan.span - 1; row >= 0; row--) {
    for (const c of plan.rails ? [-1, 2] : []) rest.push({ at: cell(cellOfBridge(plan, row, c, 1)), part: lit.has(row) ? "post" : "rail", row });
    if (lit.has(row)) for (const c of plan.rails ? [-1, 2] : [1]) rest.push({ at: cell(cellOfBridge(plan, row, c, plan.rails ? 2 : 1)), part: "light", row });
  }
  return [...deck, ...rest];
}

/** What's gone of a bridge that stands, where an explosion broke it: whatever else is gone, someone took (core/changes). */
const brokenOf = (plan: BridgePlan): Part[] => missingOf(plan).filter(({ at }) => isBlasted(at));

/** What's not there of a bridge, its lights aside; what's out of sight counts as there. */
const missingOf = (plan: BridgePlan): Part[] =>
  partsOf(plan).filter(({ at, part }) => {
    const b = part === "light" ? null : knownBlock(at);
    return b !== null && b.boundingBox !== "block";
  });

/** True with all of a bridge, or of the place for one, in sight. */
const seen = (plan: BridgePlan): boolean => partsOf(plan).every(({ at }) => knownBlock(at) !== null);

const isOpen = (p: Vec3): boolean => {
  const b = knownBlock(p);
  return b !== null && b.boundingBox === "empty" && !/^(water|lava|bubble_column)$/.test(b.name);
};

// --- What it remembers -------------------------------------------------------------

type Memory = NonNullable<ReturnType<typeof getMemory>["bridges"]>;
const bridges = (): Memory => getMemory().bridges ?? {};
const remember = (patch: Partial<Memory>): Promise<void> => updateMemory({ bridges: { ...bridges(), ...patch } });

const planOf = (p: Place): BridgePlan | null => (p.details?.["plan"] as BridgePlan | undefined) ?? null;
const lookOf = (p: Place): Look | null => (p.details?.["look"] as Look | undefined) ?? null;
const tornOf = (p: Place): number => Number(p.details?.["torn"] ?? 0);
/** True for one built on its way out from its house, or kept as it is: never looked at again. */
const settled = (p: Place): boolean => Number(p.details?.["rule"] ?? 0) >= RULE;
/** Its bridges from before that rule that aren't on a way out from its house: taken down. */
const outdated = (): Place[] => {
  const home = centre();
  return home ? built().filter((p) => !settled(p) && !onTheWayOut(planOf(p)!, home)) : [];
};
const built = (): Place[] => getPlaces("bridge").filter((p) => planOf(p) !== null && p.dimension.endsWith("overworld"));
const nextPlan = (): BridgePlan | null => {
  return (bridges().next?.plan as unknown as BridgePlan | undefined) ?? null;
};

/** Its bridges, the one being built too, are off limits to walks and collecting (like its shelter's walls). */
export function protectBridge(): void {
  const next = nextPlan();
  const plans = [...built().map((p) => planOf(p)!), ...(next && bridges().next?.look ? [next] : [])];
  protectCells(plans.flatMap((plan) => partsOf(plan).map((p) => p.at)), "bridge");
  protectCells((bridges().ravines ?? []).flatMap((p) => deckOf(p)), "ravine");
}

// Expedition crossings have only a deck. Settlement roads and upkeep leave them alone.
const deckOf = (plan: BridgePlan): Vec3[] =>
  Array.from({ length: plan.span }, (_, i) => [0, 1].map((c) => cell(cellOfBridge(plan, i, c)))).flat();
const rock = ["cobblestone", "cobbled_deepslate", "stone", "andesite", "diorite", "granite", "tuff"];
const stock = () => bot.inventory.items().filter((i) => rock.includes(i.name));
const air = (p: Vec3) => /^(air|cave_air)$/.test(knownBlock(p)?.name ?? "");
const clearAbove = (p: Vec3) => [1, 2].every((h) => {
  const b = knownBlock(p.offset(0, h, 0));
  return b?.boundingBox === "empty" && /^(air|cave_air|short_grass|tall_grass|fern)$/.test(b.name);
});

/** Check both lips and the whole deck before leaving the bank. Never mine a landing. */
function fitsRavine(p: BridgePlan, saved: boolean): boolean {
  const kept = (q: Vec3) => forbiddenAt(q) || isKeptOpen(q) || isTheirs(q) || nearMonument(q) ||
    (isProtected(q) && !(saved && protectedBy(q) === "ravine"));
  for (const i of [-1, p.span]) for (const c of [0, 1]) {
    if (p.raised && i === -1) continue;
    const q = cell(cellOfBridge(p, i, c));
    const b = knownBlock(q);
    if (!b || kept(q) || !isNatural(b.name) || b.boundingBox !== "block" ||
      /leaves|magma|powder_snow|dripstone/.test(b.name) || !clearAbove(q)) return false;
  }
  let needed = 0;
  for (const q of deckOf(p)) {
    if (kept(q) || !clearAbove(q)) return false;
    if (air(q)) needed++;
    else if (!saved || !rock.includes(knownBlock(q)?.name ?? "")) return false;
  }
  return needed <= stock().reduce((n, item) => n + item.count, 0);
}

// A spur in the middle of the cut can have a flat top but no way off it.
function continuesInland(bank: Vec3): boolean {
  if (inAPit(bank.offset(0, 1, 0), groundTop, 24)) return false;
  const seen = new Set<string>();
  const open = [bank];
  for (const p of open) {
    if (apart(p, bank) >= 5) return true;
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const x = p.x + dx, z = p.z + dz;
      const key = x + "," + z;
      if (seen.has(key)) continue;
      const y = groundTop(x, z);
      if (y === null || Math.abs(y - p.y) > 1) continue;
      seen.add(key);
      const next = new Vec3(x, y, z);
      if (clearAbove(next)) open.push(next);
    }
  }
  return false;
}

/** On a ledge, a short climb can put the start of a deck level with the far bank. */
async function raisedCrossing(from: Vec3, to: P2, stop: () => boolean): Promise<BridgePlan | null> {
  if (!inAPit(from.offset(0, -4, 0), groundTop, 24) || continuesInland(from.offset(0, -1, 0))) return null;
  const supply = stock().reduce((n, item) => n + item.count, 0);
  let best: BridgePlan | null = null;
  let cost = Infinity;
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
    if ((to.x - from.x) * dx + (to.z - from.z) * dz <= 0) continue;
    await breathe();
    if (stop()) return null;
    let low = Infinity;
    for (let span = 1; span <= MAX_SPAN && span * 2 <= supply; span++) {
      const x = from.x + dx * span, z = from.z + dz * span;
      const y = surfaceTop(x, z);
      if (y === null) break;
      low = Math.min(low, y);
      if (y < from.y || y > from.y + 16 || y - low < PIT_DEEP || span * 2 + y - from.y > supply) continue;
      const far = new Vec3(x, y, z);
      const score = apart(far, to) + span * 2 + y - from.y;
      if (score >= cost || !continuesInland(far)) continue;
      let at = from;
      while (at.y < y && air(at) && !isProtected(at) && !isKeptOpen(at) && !isTheirs(at) && !forbiddenAt(at)) at = at.offset(0, 1, 0);
      if (at.y !== y) continue;
      for (const side of [{ dx: -dz, dz: dx }, { dx: dz, dz: -dx }]) {
        const p = { start: { x: from.x, y, z: from.z }, step: { dx, dz }, side, span, raised: true };
        if (!fitsRavine(p, false)) continue;
        best = p;
        cost = score;
        break;
      }
    }
  }
  return best;
}

async function climbColumn(foot: Vec3, y: number, blocks: typeof stock, stop: () => boolean): Promise<boolean> {
  for (let q = foot; q.y <= y; q = q.offset(0, 1, 0)) {
    if (stop() || !bot.entity.position.floored().equals(q) || !air(q) || !air(q.offset(0, 2, 0))
      || isProtected(q) || isKeptOpen(q) || isTheirs(q) || forbiddenAt(q)) return false;
    const item = blocks()[0];
    if (!item || !(await pillarUp(item.name)).ok) return false;
    recordScaffold(q, item.name);
    for (let i = 0; i < 15 && !stop() && !bot.entity.onGround; i++) await bot.waitForTicks(1);
    if (stop() || !bot.entity.onGround || knownBlock(q)?.name !== item.name) return false;
  }
  return !stop() && bot.entity.position.floored().equals(new Vec3(foot.x, y + 1, foot.z));
}

/** Stand beside a sheer bank and build straight up to a solid landing.
 * Null leaves an ordinary slope to the walk. Never walk off a partial pillar. */
export async function pillarToBank(to: P2): Promise<boolean | null> {
  const connection = bot, takeovers = reflexTakeovers();
  const stop = () => bot !== connection || !bot.entity || bot.health <= 0 || !!bot.vehicle || isCommandCancelled()
    || isAnyReflexActive() || reflexTakeovers() !== takeovers;
  if (stop()) return false;
  const from = bot.entity.position.floored();
  const blocks = () => bot.inventory.items().filter((i) => i.name === "dirt" || rock.includes(i.name));
  const supply = blocks().reduce((n, i) => n + i.count, 0);
  const clear = (q: Vec3) => air(q) && !isProtected(q) && !isKeptOpen(q) && !isTheirs(q) && !forbiddenAt(q);
  const landing = (q: Vec3) => {
    const b = knownBlock(q);
    return b?.boundingBox === "block" && isNatural(b.name) && !/leaves|magma|powder_snow|dripstone/.test(b.name)
      && clearAbove(q) && !nearMonument(q) && !inAPit(q.offset(0, 1, 0)) && continuesInland(q);
  };
  const sites: { foot: Vec3; bank: Vec3; cost: number }[] = [];
  const tops = new Map<string, number | null>();
  const top = (x: number, z: number) => {
    const key = x + "," + z;
    if (!tops.has(key)) tops.set(key, surfaceTop(x, z));
    return tops.get(key)!;
  };
  for (let x = from.x - 12; x <= from.x + 12; x++) {
    await breathe();
    if (stop()) return false;
    for (let z = from.z - 12; z <= from.z + 12; z++) {
      const y = top(x, z);
      if (y === null || Math.abs(y + 1 - from.y) > 8 || knownBlock(new Vec3(x, y, z))?.boundingBox !== "block") continue;
      const foot = new Vec3(x, y + 1, z);
      if (nearMonument(foot)) continue;
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const rim = top(x + dx, z + dz);
        if (rim === null || rim - y < PIT_DEEP || rim - y > Math.min(64, supply)) continue;
        const bank = new Vec3(x + dx, rim, z + dz);
        if (!landing(bank)) continue;
        let up = foot;
        while (up.y <= rim + 2 && clear(up)) up = up.offset(0, 1, 0);
        if (up.y > rim + 2) sites.push({ foot, bank, cost: 2 * from.distanceTo(foot) + rim - y + apart(bank, to) });
      }
    }
  }
  for (const { foot, bank } of sites.sort((a, b) => a.cost - b.cost).slice(0, 3)) {
    if (stop()) return false;
    const stand = async (p: Vec3) => {
      await goTo(new pf.goals.GoalBlock(p.x, p.y, p.z), { stopWhen: stop, timeoutMs: 8_000 });
      for (let i = 0; i < 8 && !stop() && !bot.entity.onGround; i++) await bot.waitForTicks(1);
      return !stop() && bot.entity.onGround && bot.entity.position.floored().equals(p);
    };
    if (!await stand(foot) || !landing(bank)) continue;
    console.log(`Ravine: climbing from ${foot} beside the bank at ${bank}.`);
    if (!await climbColumn(foot, bank.y, blocks, stop)) return false;
    if (!landing(bank) || !await stand(bank.offset(0, 1, 0))) return false;
    console.log(`Ravine: reached the bank at ${bot.entity.position.floored()}.`);
    return true;
  }
  return null;
}

/** Null if the ordinary walk should continue, false if an attempted crossing was interrupted. */
export async function crossRavine(to: P2, leg: number, mode: "build" | "ledge" | "saved" = "build",
  missedBanks?: Set<string>): Promise<boolean | null> {
  const connection = bot;
  const takeovers = reflexTakeovers();
  const stopped = () => bot !== connection || !bot.entity || bot.health <= 0 || !!bot.vehicle || isCommandCancelled();
  const interrupted = () => isAnyReflexActive() || reflexTakeovers() !== takeovers;
  const stop = () => stopped() || interrupted();
  if (stop() || dimensionNow() !== "overworld" || !bot.entity.onGround || standingInWater()) return null;
  const from = bot.entity.position.floored();
  const saved = bridges().ravines ?? [];
  // A second cut at the bottom of the first can have two level lips.
  // The surface walk keeps out of that pit even on the way to a deck.
  const belowRim = (p: BridgePlan) => p.start.y + 1 <= from.y - PIT_DEEP &&
    banksOf(p).some(bank => inAPit({ ...bank, y: bank.y + 1 }, groundTop, 24));
  let plan: BridgePlan | null = null;
  let standingRow = -1;
  for (const p of saved) {
    if (mode === "ledge" && !p.raised) continue;
    const [a, b] = banksOf(p);
    const forward = apart(a, to) > apart(b, to);
    if (p.raised && (!forward || !deckOf(p).some((q) => q.equals(from.offset(0, -1, 0))))) continue;
    const near = forward ? a : b, far = forward ? b : a;
    if (apart(from, near) > leg + 24) continue;
    const oriented = forward ? p : { ...p, start: cellOfBridge(p, p.span - 1, 0), step: { dx: -p.step.dx, dz: -p.step.dz } };
    const row = Math.floor(deckOf(oriented).findIndex((q) => q.equals(from.offset(0, -1, 0))) / 2);
    if (row < 0 && (apart(from, far) < apart(from, near) || apart(far, to) >= apart(from, to) - 2 ||
        apart(from, near) + p.span + apart(far, to) > apart(from, to) + 36)) continue;
    if (belowRim(p) || !fitsRavine(p, true)) continue;
    if (mode === "saved" && deckOf(p).some((q) => air(q))) continue;
    plan = oriented;
    standingRow = row;
    break;
  }
  const existing = !!plan;
  if (!plan && mode === "saved") return null;
  if (!plan) plan = await raisedCrossing(from, to, stop);
  if (!plan && mode === "ledge") return null;
  if (!plan) {
    const cache = new Map<string, number | null>();
    const height = (x: number, z: number) => {
      const key = x + "," + z;
      if (!cache.has(key)) cache.set(key, surfaceTop(x, z));
      return cache.get(key)!;
    };
    plan = await ravineAhead(from, to, leg, height, (p) =>
      !missedBanks?.has(cell(banksOf(p)[0]).toString()) && !belowRim(p) && fitsRavine(p, false), stop);
  }
  if (!plan || stop()) return null;
  const p = plan;
  const at = (row: number, c = 0) => cell(cellOfBridge(p, row, c));
  const stand = async (row: number) => {
    if (stop()) return false;
    const feet = at(row).offset(0, 1, 0);
    if (!bot.entity.position.floored().equals(feet)) {
      const went = await goTo(new pf.goals.GoalBlock(feet.x, feet.y, feet.z), { stopWhen: stop, timeoutMs: row < 0 ? 30_000 : 4_000 });
      if (!went.ok) return false;
    }
    for (let tick = 0; tick < 6 && !stop() && !bot.entity.onGround; tick++) await bot.waitForTicks(1);
    return !stop() && bot.entity.onGround && bot.entity.position.floored().equals(feet);
  };
  console.log(`Ravine: ${existing ? "using" : "planning"} a two-wide bridge from ${at(p.raised ? 0 : -1)} to ${at(p.span)}.`);
  if (p.raised && !existing) {
    if (!await climbColumn(from, p.start.y, stock, stop)) return false;
    const item = stock()[0];
    const against = new Vec3(-p.side.dx, 0, -p.side.dz);
    if (!item || !(await placeBlockAt(item.name, at(0, 1), { against, exactly: true })).ok || stop()) return false;
    for (let q = at(0); isOwnScaffold(q); q = q.offset(0, -1, 0)) forgetScaffold(q);
    standingRow = 0;
  }
  // Do not descend into the cut on the way to the first block.
  setStepRule("ravine", (b) => stop() || b.position.y >= Math.min(from.y - 1, p.start.y) - 2);
  try {
    if (standingRow >= 0 && ![0, 1].every((c) => rock.includes(knownBlock(at(standingRow, c))?.name ?? ""))) standingRow = -1;
    if (!await stand(standingRow)) {
      // An unreachable starting bank leaves the deck untouched. Only try
      // another approach while still on dry ground above the cut.
      if (!missedBanks || existing || p.raised || stopped() || dimensionNow() !== "overworld" ||
          !bot.entity.onGround || standingInWater()) return false;
      const here = bot.entity.position.floored();
      if (inAPit(here) || inAPit(here, groundTop, 24)) return false;
      // A fight cancelled the approach before we could test this bank.
      if (interrupted()) return null;
      missedBanks.add(at(-1).toString());
      console.log(`Ravine: couldn't reach the bank at ${at(-1)}. Looking for another way from ${here}.`);
      return null;
    }
    if (!fitsRavine(p, existing || !!p.raised)) return false;
    if (!existing) {
      await remember({ ravines: [...(bridges().ravines ?? []), p] });
      protectBridge();
    }
    return await placingOnly(() => false, () => diggingOnly(() => false, async () => {
      const against = new Vec3(-p.step.dx, 0, -p.step.dz);
      for (let row = standingRow + 1; row < p.span; row++) {
        if (stop() || !await stand(row - 1)) return false;
        for (const c of [0, 1]) {
          const q = at(row, c);
          if (stop() || !clearAbove(q) || knownBlock(q.plus(against))?.boundingBox !== "block") return false;
          if (air(q)) {
            if (mode === "saved") return false;
            const item = stock()[0];
            if (!item) return false;
            setControl("sneak", true);
            try {
              const put = await placeBlockAt(item.name, q, { against, exactly: true });
              if (!put.ok || stop()) return false;
            } finally {
              if (bot === connection && bot.entity) setControl("sneak", false);
            }
          }
        }
        // Both blocks must still be there after the second placement.
        if (![0, 1].every((c) => rock.includes(knownBlock(at(row, c))?.name ?? ""))) return false;
      }
      if (stop() || !await stand(p.span - 1) || !await stand(p.span)) return false;
      console.log(`Ravine: crossed ${p.span} row${p.span === 1 ? "" : "s"} to ${at(p.span)}.`);
      return true;
    }));
  } finally {
    setStepRule("ravine", null);
  }
}

/** Bridges to build, mend or take down, from its memory: the same wherever it is. */
export const bridgeLeft = (): number => (nextPlan() ? 1 : 0) + built().filter((p) => tornOf(p) > 0).length + outdated().length;

/** True when there's nothing to do: no bridge to build, and its own are whole. */
export const bridgeDone = (): boolean => bridgeLeft() === 0;

/** True when it has a whole bridge (not just nothing to do yet): what "reached" means. */
export const bridgeBuilt = (): boolean => {
  const old = outdated();
  return built().some((p) => tornOf(p) === 0 && !old.some((q) => q.x === p.x && q.y === p.y && q.z === p.z));
};

// --- Where it swims ------------------------------------------------------------------

let wasInWater = false;

/** The middle of its house, or its shelter's entrance while it has none: its bridges are round there. */
function centre(): P3 | null {
  const house = myHouse();
  if (house) return { x: house.x + Math.floor(Number(house.details?.["width"] ?? 0) / 2), y: house.y, z: house.z + Math.floor(Number(house.details?.["depth"] ?? 0) / 2) };
  return (shelter()?.details?.["start"] as P3 | undefined) ?? null;
}

const apart = (a: P2, b: P2): number => Math.hypot(a.x - b.x, a.z - b.z);

/** True in one of its fields, its fence included. */
const inField = (p: P2): boolean =>
  getPlaces("farm").some((f) => Math.max(Math.abs(p.x - f.x), Math.abs(p.z - f.z)) <= Number(f.details?.["reserve"] ?? f.details?.["half"] ?? 4) + OFF_FIELDS);

/** Called every second: notes when it goes into the water round its house, up on the ground. */
export function noteSwim(): void {
  if (!bot.entity) return;
  const inWater = Boolean((bot.entity as unknown as { isInWater?: boolean }).isInWater);
  const entered = inWater && !wasInWater;
  wasInWater = inWater;
  const home = entered && dimensionNow() === "overworld" ? centre() : null;
  if (!home) return;
  const p = bot.entity.position.floored();
  if (apart(p, home) > BRIDGE_RADIUS || inField(p) || !isUpTop(p)) return;
  const swims = getMemory().swims ?? [];
  const last = swims[swims.length - 1];
  if (last && Date.now() - last.at < SWIM_GAP_MS) return;
  console.log(`Bridge: in the water near my home at (${p.x}, ${p.y}, ${p.z}).`);
  updateMemory({ swims: [...swims, { x: p.x, y: p.y, z: p.z, at: Date.now() }].slice(-SWIMS_KEPT) }).catch((error: Error) => console.error(`Saving a swim failed: ${error.message}`));
}

/** Where it has gone into the water often (a field's is no river). */
function oftenSwum(): P2[] {
  const swims = (getMemory().swims ?? []).filter((s) => !inField(s));
  return swims.filter((s) => swims.filter((o) => apart(s, o) <= SAME_SWIM).length >= SWIMS_WANTED);
}

// --- Where the next one goes -----------------------------------------------------------

/** True where a bridge can go: from natural ground to natural ground, with room over it, and off all that's built or kept. */
function mayBuild(plan: BridgePlan): boolean {
  const kept = (p: Vec3): boolean => isProtected(p) || forbiddenAt(p) !== null || inField(p) || nearMyHouses(p, OFF_HOUSES) || nearMonument(p);
  const natural = (p: Vec3): boolean => {
    const b = knownBlock(p);
    return b !== null && b.boundingBox === "block" && isNatural(b.name);
  };
  if ((bridges().not ?? []).some((n) => apart(n, plan.start) <= SAME_SWIM)) return false;
  for (const row of [-1, plan.span])
    for (const c of [0, 1]) {
      const bank = cell(cellOfBridge(plan, row, c));
      const top = natural(bank.offset(0, 1, 0)) ? bank.offset(0, 1, 0) : bank;
      if (kept(top) || !natural(top) || !isOpen(top.offset(0, 1, 0)) || !isOpen(top.offset(0, 2, 0))) return false;
    }
  return partsOf(plan).every(({ at, part }) => {
    if (kept(at)) return false;
    if (part !== "deck") return isOpen(at);
    const water = /^(water|bubble_column|kelp|kelp_plant|seagrass|tall_seagrass)$/.test(knownBlock(at)?.name ?? "");
    return (water || isOpen(at) || natural(at)) && isOpen(at.offset(0, 1, 0)) && isOpen(at.offset(0, 2, 0));
  });
}

/** True when all the land its bridges may be on is loaded. */
function inSight(home: P3): boolean {
  for (let x = home.x - BRIDGE_RADIUS; x <= home.x + BRIDGE_RADIUS + 15; x += 16) for (let z = home.z - BRIDGE_RADIUS; z <= home.z + BRIDGE_RADIUS + 15; z += 16) if (!columnAt(Math.floor(x) >> 4, Math.floor(z) >> 4)) return false;
  return true;
}

/** Finds where the next one helps, and writes it down. */
async function lookForNext(): Promise<void> {
  const home = centre();
  if (!home) return;
  // One planned before its bridges went by its ways out, and not on one: dropped (what's built of it is taken down)
  const planned = bridges().next;
  const old = planned && Number(planned.rule ?? 0) < RULE ? (planned.plan as unknown as BridgePlan) : null;
  if (old && !onTheWayOut(old, home)) {
    if (planned?.look) await keep(old.start, old, planned.look as Look);
    await remember({ next: undefined, looked: undefined });
    protectBridge();
  }
  // Those from before that are on one are kept for good
  for (const p of built()) if (!settled(p) && onTheWayOut(planOf(p)!, home)) await keep(p, planOf(p)!, lookOf(p), tornOf(p), true);
  // (the old ones come down first: a new one keeps its distance from them)
  if (outdated().length > 0 || nextPlan() || bridges().looked === gameDay() || !inSight(home)) return;
  const day = gameDay();
  const goOn = (): boolean => Boolean(bot.entity) && dimensionNow() === "overworld";
  const map = await readLand(home, BRIDGE_RADIUS + MARGIN, goOn, (x, z) => inField({ x, z }));
  if (!map) return;
  // What it goes to from its house, and where it swims
  const door = shelter()?.details?.["start"] as P3 | undefined;
  const places: P2[] = [...getPlaces("farm"), ...getPlaces("house"), ...getPlaces("storage")].filter((p) => p.dimension.endsWith("overworld") && apart(p, home) <= BRIDGE_RADIUS);
  const across = [...places, ...(door ? [door] : [])].map((p) => waterBetween(map, home, p)).filter((p): p is P2 => p !== null);
  // (one bridge each way out: the ways that have theirs)
  const taken = built().map((p) => planOf(p)!.step);
  const plan = await nextCrossing(map, home, BRIDGE_RADIUS, [...across, ...oftenSwum()], mayBuild, goOn, taken);
  if (plan === undefined) return;
  await remember({ looked: day, ...(plan ? { next: { plan: plan as unknown as Record<string, unknown>, rule: RULE } } : {}) });
  if (plan) console.log(`Bridge: the next one goes at (${plan.start.x}, ${plan.start.y}, ${plan.start.z}), ${plan.span} blocks across, ${Math.round(apart(plan.start, home))} from my house.`);
}

/** Notes what's gone from the bridges it can see. */
async function noteTorn(): Promise<void> {
  for (const p of built()) {
    const plan = planOf(p)!;
    const parts = partsOf(plan);
    if (!seen(plan)) continue;
    const broken = brokenOf(plan);
    // What still stands wasn't broken after all, or is back
    await forgetBlasted((b) => parts.some(({ at, part }) => (part !== "light" || broken.length === 0) && at.x === b.x && at.y === b.y && at.z === b.z) && !broken.some(({ at }) => at.x === b.x && at.y === b.y && at.z === b.z));
    const gone = broken.length;
    const torn = gone > parts.length * MOST_GONE ? 0 : gone;
    if (torn === tornOf(p)) continue;
    if (torn > 0) console.log(`Bridge: ${torn} blocks are gone from the one at (${p.x}, ${p.y}, ${p.z}).`);
    await keep(p, plan, lookOf(p), torn, settled(p));
  }
}

const keep = (at: P3, plan: BridgePlan, look: Look | null, torn = 0, settle = false, tries = 0): Promise<void> =>
  addPlace({ kind: "bridge", name: "bridge", x: at.x, y: at.y, z: at.z, details: { plan, ...(look ? { look } : {}), ...(torn > 0 ? { torn } : {}), ...(settle ? { rule: RULE } : {}), ...(tries > 0 ? { downTries: tries } : {}) } });

let looking = false;
/** Called once a minute: looks after its bridges, and for the next one. */
export async function lookAtBridges(): Promise<void> {
  if (looking || !bot.entity || dimensionNow() !== "overworld") return;
  looking = true;
  try {
    await noteTorn();
    await lookForNext();
  } catch (error) {
    console.error(`Looking at my bridges failed: ${(error as Error).message}`);
  } finally {
    looking = false;
  }
}

// --- What it's made of -------------------------------------------------------------------

/** The game's blocks a deck can be of, and the railings. Pure. */
export function choices(all: string[]): { decks: string[]; rails: string[] } {
  const rails = all.filter((n) => ["fence", "wall"].includes(kindOf(n) ?? ""));
  const bases = rails.map((n) => n.replace(/_(fence|wall)$/, ""));
  const decks = bases.flatMap((b) => [b, `${b}s`, `${b}_planks`, `${b}_mosaic`, `cut_${b}`, `polished_${b}`]).filter((n) => all.includes(n) && kindOf(n) === "cube");
  return { decks: [...new Set(decks)], rails };
}

/**
 * What to make a bridge of, out of what there is (`stock`): `needs` is how
 * much of each it takes. What's made of things from round there (`local`)
 * comes first, then what isn't in its other bridges (`used`), then any.
 * Null when there isn't enough of anything. Pure but for `random`.
 */
export function chooseLook(
  options: { decks: string[]; rails: string[] },
  needs: { deck: number; rail: number; light: number },
  stock: Map<string, number>,
  recipeOf: RecipeOf,
  local: Set<string>,
  used: Set<string>,
  random: () => number = Math.random
): Look | null {
  const canHave = (wanted: Array<[string, number]>): boolean => {
    const bill = billFor(new Map(wanted.filter(([, n]) => n > 0)), recipeOf, stock);
    return bill.raw.size === 0 && bill.smelts.size === 0;
  };
  // How much of what it's made of is from round there
  const share = (item: string, n: number): number => {
    const uses = [...billFor(new Map([[item, n]]), recipeOf, stock).uses];
    const all = uses.reduce((sum, [, k]) => sum + k, 0);
    return all === 0 ? 0 : uses.reduce((sum, [from, k]) => sum + (local.has(gives(from)) || local.has(from) ? k : 0), 0) / all;
  };
  const best = (items: string[], n: number, not: string | null): string[] =>
    items
      .filter((item) => canHave([[item, n]]))
      .map((item) => ({ item, score: 4 * share(item, n) + (used.has(item) ? 0 : 1) + (not !== null && item.startsWith(not) ? 0 : 1) + random() / 2 }))
      .sort((a, b) => b.score - a.score)
      .map((o) => o.item);
  for (const deck of best(options.decks, needs.deck, null)) {
    const base = deck.replace(/^(cut|polished)_|_(planks|mosaic)$|s$/g, "");
    for (const rail of best(options.rails, needs.rail, base)) {
      const both: Array<[string, number]> = [[deck, needs.deck], [rail, needs.rail]];
      if (canHave(both)) return { deck, rail, light: canHave([...both, ["lantern", needs.light]]) ? "lantern" : "torch" };
    }
  }
  return null;
}

// How far round a bridge its land is looked at, up to how far over the ground, and how many of a thing count
const ROUND = 32;
const TREES = 8;
const SOME = 8;

/** What shows on the land round a place: what its ground gives, its trees, its bamboo. */
async function landRound(p: P3): Promise<Set<string>> {
  const seen = new Map<string, number>();
  const tally = (name: string): void => void seen.set(name, (seen.get(name) ?? 0) + 1);
  for (let x = p.x - ROUND; x <= p.x + ROUND; x++) {
    for (let z = p.z - ROUND; z <= p.z + ROUND; z++) {
      const top = topAt(x, z, p.y);
      if (!top) continue;
      tally(gives(top.name));
      for (let y = top.y + 1; y <= top.y + TREES; y++) {
        const name = knownBlock(new Vec3(x, y, z))?.name ?? "";
        if (name === "bamboo" || catalog().isTreeLog(name)) tally(name);
      }
    }
    await breathe();
  }
  return new Set([...seen].filter(([, n]) => n >= SOME).map(([name]) => name));
}

/** The wood there's most of: what's made of any wood is made of that. */
const woodOf = (stock: Map<string, number>): string =>
  ([...stock].filter(([name]) => /^[a-z_]+_log$/.test(name)).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "oak_log").replace(/_log$/, "");

const PLAIN: Look = { deck: "cobblestone", rail: "cobblestone_wall", light: "torch" };

async function pickLook(plan: BridgePlan): Promise<Look> {
  const parts = partsOf(plan);
  const count = (...which: Part["part"][]): number => parts.filter((p) => which.includes(p.part)).length;
  const stock = offered(atHand(), (n) => catalog().isLog(n));
  const used = new Set(built().flatMap((p) => Object.values(lookOf(p) ?? {})));
  const names = Object.keys(bot.registry.blocksByName);
  const local = await landRound(plan.start);
  const look = chooseLook(choices(names), { deck: count("deck", "post"), rail: count("rail"), light: count("light") }, stock, recipes(woodOf(stock)), local, used) ?? PLAIN;
  console.log(`Bridge: from round there: ${[...local].join(", ") || "nothing"}; it's made of ${look.deck}, with ${look.rail} and a ${look.light} on each post.`);
  return look;
}

// --- Building and mending ------------------------------------------------------------------

/** Gets what `missing` takes, its lights too (those are no reason to stop). */
async function getMaterials(plan: BridgePlan, missing: Part[], look: Look): Promise<ActionResult> {
  if (bot.inventory.emptySlotCount() < ROOMY) {
    const { putAwayHaul } = await import("./homeChores");
    await putAwayHaul([look.deck, look.rail, look.light]);
  }
  const wanted = new Map<string, number>();
  const want = (item: string): void => void wanted.set(item, (wanted.get(item) ?? 0) + 1);
  for (const { part } of missing) want(part === "rail" ? look.rail : look.deck);
  // (no trip for what its lights are made of)
  const lights = partsOf(plan).filter((p) => p.part === "light" && isOpen(p.at)).length;
  const stock = atHand();
  const bill = billFor(new Map([[look.light, lights]]), recipes(woodOf(stock)), stock);
  if (lights > 0 && bill.raw.size === 0 && bill.smelts.size === 0) wanted.set(look.light, (wanted.get(look.light) ?? 0) + lights);
  const load = await bring(wanted, woodOf(stock));
  if (isCommandCancelled()) return fail("aborted", "stopped");
  const short = [...load.short].filter(([item]) => item !== look.light);
  return short.length > 0 ? fail("missing_items", `short of ${short.map(([item, why]) => `${item.replace(/_/g, " ")} (${why})`).join(", ")} for my bridge`) : ok();
}

/** Puts in what's missing of a bridge, from the bank nearer its house; `mending`: only what an explosion broke. */
async function putIn(plan: BridgePlan, look: Look, mending = false): Promise<ActionResult> {
  const [bank] = banksOf(plan);
  const there = await goToKnown(new Vec3(bank.x, bank.y + 1, bank.z));
  if (!there.ok) return there;
  for (const { at, part, row } of partsOf(plan)) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    if (mending && !isBlasted(at)) continue;
    const now = knownBlock(at);
    if (part === "light" ? !isOpen(at) || /torch|lantern/.test(now?.name ?? "") : now?.boundingBox === "block") continue;
    const item = part === "light" ? look.light : part === "rail" ? look.rail : look.deck;
    if (part === "light" && !bot.inventory.items().some((i) => i.name === item)) continue;
    // It stands on what's built: the row behind for the deck (the bank for
    // the first; it may be a block higher), that very row for the rest
    const stand = cellOfBridge(plan, part === "deck" ? row - 1 : row, 0, 1);
    if (part === "deck" || !withinReach(at)) {
      const stood = await goTo(new pf.goals.GoalNear(stand.x, stand.y, stand.z, 1));
      if (wasStopped(stood)) return stood;
    }
    // A torch of its own standing where a railing or the deck goes (one it
    // put up round a house, or its lights round its home): taken up, as the
    // server never puts a block in a torch's place (it tried twice and gave
    // the bridge up); one someone else put there is theirs
    if (part !== "light" && now?.name === "torch" && !isTheirs(at)) {
      if (!(await breakBlock(at)).ok) continue;
      const { pickupNearbyItems } = await import("../actions/pickup");
      await pickupNearbyItems(bot, 4);
    }
    const placed = await placeBlockResult(item, at.x, at.y, at.z, part === "deck" ? "side" : "bottom");
    if (!placed.ok && wasStopped(placed)) return placed;
    if (!placed.ok && placed.reason !== "occupied" && part !== "light") return fail(placed.reason, placed.detail);
  }
  const left = (mending ? brokenOf(plan) : missingOf(plan)).length;
  return left > 0 ? fail("refused", `${left} blocks of my bridge didn't stay`) : ok();
}

/** Home first: what it takes is there, and what's crafted is crafted there. */
async function gatherFor(plan: BridgePlan, look: Look, parts: Part[]): Promise<ActionResult> {
  const { comeHome } = await import("./choreTurns");
  const home = await comeHome();
  if (!home.ok) return home;
  return getMaterials(plan, parts, look);
}

/** Puts back what an explosion broke of a bridge. */
async function mend(p: Place): Promise<ActionResult> {
  const plan = planOf(p)!;
  // (one from before may be of anything; its stone will do)
  const look = lookOf(p) ?? PLAIN;
  const [bank] = banksOf(plan);
  // (out of sight, what's gone isn't known)
  if (!seen(plan)) {
    const there = await goToKnown(new Vec3(bank.x, bank.y + 1, bank.z));
    if (!there.ok) return there;
  }
  const broken = brokenOf(plan);
  const gone = broken.length;
  if (gone > 0) {
    const got = await gatherFor(plan, look, broken);
    if (!got.ok) return got;
    const done = await overGround(() => putIn(plan, look, true));
    if (!done.ok) return done;
    chatter(`Mended a bridge (${gone} blocks).`, "bridge");
  }
  await keep(p, plan, lookOf(p), 0, settled(p));
  return ok();
}

/**
 * Takes down a bridge from before that isn't on a way out from its house:
 * its lights and railings from the far end back, then its deck, standing on
 * what's left of it. Only blocks that are still what it was made of; one it
 * doesn't know the making of, or can't get down in MOST_TRIES, stays as it is.
 */
async function takeDown(p: Place): Promise<ActionResult> {
  const plan = planOf(p)!;
  const look = lookOf(p);
  if (!look) {
    await keep(p, plan, null, tornOf(p), true);
    return ok();
  }
  const [bank] = banksOf(plan);
  const there = await goToKnown(new Vec3(bank.x, bank.y + 1, bank.z));
  if (!there.ok) return there;
  const own = (part: Part["part"], name: string | undefined): boolean => (part === "light" ? /torch|lantern/.test(name ?? "") : name === (part === "rail" ? look.rail : look.deck));
  const standing = (): Part[] => partsOf(plan).filter(({ at, part }) => own(part, knownBlock(at)?.name));
  const before = standing().length;
  // Row by row from the far end: a row's lights, then its posts and railings,
  // and only then its deck, from the row behind. What it can't take off a row
  // keeps that row's deck under it for the next try (a wall left over the
  // water with its deck gone can't be stood by)
  const rows = Array.from({ length: plan.span }, (_, k) => plan.span - 1 - k);
  const rank = (part: Part["part"]): number => (part === "light" ? 0 : part === "deck" ? 2 : 1);
  const take = async (at: Vec3, part: Part["part"], row: number): Promise<ActionResult> => {
    const stand = cellOfBridge(plan, part === "deck" ? row - 1 : row, 0, 1);
    // (for its deck on that very cell, the row behind: a step nearer and it breaks what it stands on)
    if (part === "deck" || !withinReach(at)) {
      const stood = await goTo(new pf.goals.GoalBlock(stand.x, stand.y, stand.z));
      if (wasStopped(stood)) return stood;
      // (with nothing left to stand on there: from wherever it gets near it)
      if (!withinReach(at)) {
        const near = await goTo(new pf.goals.GoalNear(at.x, at.y, at.z, 2));
        if (wasStopped(near)) return near;
      }
    }
    // (the river is beside every block of it: that's no reason to leave one)
    const broke = await breakBlock(at, { allowWithoutHarvest: true, intoLiquid: true });
    return broke.ok ? ok() : broke;
  };
  const done = await overGround(async (): Promise<ActionResult> => {
    for (const row of rows) {
      for (const { at, part } of partsOf(plan).filter((x) => x.row === row).sort((x, y) => rank(x.part) - rank(y.part))) {
        if (isCommandCancelled()) return fail("aborted", "stopped");
        if (!own(part, knownBlock(at)?.name)) continue;
        // (its deck stays while anything of that row still stands on it)
        if (part === "deck" && partsOf(plan).some((x) => x.row === row && x.part !== "deck" && own(x.part, knownBlock(x.at)?.name))) return ok();
        const broke = await take(at, part, row);
        if (!broke.ok && wasStopped(broke)) return broke;
        if (!broke.ok) console.log(`Bridge: the ${knownBlock(at)?.name ?? "block"} at ${at} of my old one stays for now (${broke.reason}: ${broke.detail ?? ""}).`);
      }
    }
    return ok();
  });
  if (wasStopped(done)) return done;
  const { pickupNearbyItems } = await import("../actions/pickup");
  await overGround(() => pickupNearbyItems(bot, 8));
  const left = standing().length;
  if (left > 0) {
    const tries = Number(p.details?.["downTries"] ?? 0) + 1;
    console.log(`Bridge: try ${tries} took down ${before - left} of ${before} blocks of the old one at (${p.x}, ${p.y}, ${p.z}).`);
    // (left as it is after a few tries: kept for good then)
    await keep(p, plan, look, tornOf(p), tries >= MOST_TRIES, tries);
    return fail("held_back", `${left} blocks of my old bridge are still there`);
  }
  await forgetPlaces((q) => q.kind === "bridge" && q.x === p.x && q.y === p.y && q.z === p.z);
  await remember({ looked: undefined });
  protectBridge();
  chatter(`Took down my bridge at ${p.x}, ${p.z} (${plan.span} blocks across): it wasn't on my way anywhere from home.`, "bridge");
  return ok();
}

/** Builds the bridge that's next. */
async function buildNext(plan: BridgePlan): Promise<ActionResult> {
  const { comeHome } = await import("./choreTurns");
  const home = await comeHome();
  if (!home.ok) return home;
  if (!seen(plan)) return fail("unknown_block", "I can't see the place for my bridge from here");
  let look = bridges().next?.look as Look | undefined;
  if (!look) {
    // Not begun: whatever changed there since it looked
    if (!mayBuild(plan)) {
      console.log(`Bridge: no place for one at (${plan.start.x}, ${plan.start.y}, ${plan.start.z}) any more.`);
      await remember({ next: undefined, looked: undefined });
      return ok();
    }
    look = await pickLook(plan);
  }
  const got = await getMaterials(plan, missingOf(plan), look);
  if (!got.ok) return got;
  await remember({ next: { ...bridges().next, plan: plan as unknown as Record<string, unknown>, look } });
  protectBridge();
  const before = missingOf(plan).length;
  const done = await overGround(() => putIn(plan, look));
  if (wasStopped(done)) return done;
  if (!done.ok) {
    const tries = (bridges().next?.tries ?? 0) + 1;
    const begun = partsOf(plan).some((p) => [look.deck, look.rail].includes(knownBlock(p.at)?.name ?? ""));
    console.log(`Bridge: try ${tries} put in ${before - missingOf(plan).length} of ${before} blocks (${done.detail}).`);
    const giveUp = tries >= MOST_TRIES && !begun;
    await remember(giveUp ? { next: undefined, looked: undefined, not: [...(bridges().not ?? []), { x: plan.start.x, z: plan.start.z }] } : { next: { ...bridges().next!, tries } });
    protectBridge();
    return done;
  }
  await keep(plan.start, plan, look, 0, true);
  await remember({ next: undefined });
  protectBridge();
  chatter(`Built a bridge near my home (${plan.span} blocks across).`, "bridge");
  return ok();
}

/** Takes down one that's on no way of its own, else mends one of its bridges, or else builds the next one. ok with nothing to do. */
export async function buildBridge(): Promise<ActionResult> {
  const old = outdated()[0];
  if (old) return takeDown(old);
  const torn = built().find((p) => tornOf(p) > 0);
  if (torn) return mend(torn);
  const plan = nextPlan();
  return plan ? buildNext(plan) : ok();
}
