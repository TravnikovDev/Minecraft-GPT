// Path: src/planner/failures.ts
// What went wrong today, for the day planner (failure advice): each plan step
// or milestone that failed is kept with its exact reason, where it happened
// and how often, so the model can decide what to do about it (fix the cause,
// another way, later, or not today). A job is known by its goal and what it
// is for, never by its count or its wording ("mineFor:raw_iron",
// "reachMilestone:iron"): 8 instead of 10 is the same job, and a milestone
// failing as code's own fallback is the same job as the plan's step for it.
// A wait (hurt, hungry, night) is written down but is no failure of the job.
// A trip that brought part of what it went for is no failure either: the job
// simply runs again, a few times in a row. And a real failure to get an item
// is also counted under that item ("need:raw_iron"), so mining for iron,
// collecting iron ingots and a craft short of iron add up as one thing.
// A job stopped because its mine isn't fit to work in says nothing about the
// job: it stays and waits a few minutes for the mine, a few times in a row.
// Kept in the process, per game day: a new day or a restart starts clean. A
// leaf module (the curriculum, the plan runner and the planner all use it).

import { bot } from "../core/body";
import { describeFailure, isMineTrouble, type ActionResult } from "../core/result";
import { smeltedFrom } from "../skills/techTree";
import { gameDay, partOfDay } from "./diary";

export type FailureKind = "plan step" | "milestone";
/** `times`: how often it stopped today; `strikes`: how many of those were real failures (not waits). */
export type FailureNote = { key: string; kind: FailureKind; what: string; reason: string; where: string; time: string; at: number; times: number; strikes: number; wait: boolean };

// The same job really failing this often in a day is off the plan until tomorrow
export const MAX_SAME_FAILURES = 3;
// A new plan after a failure: at once the first time, then this much longer
// each time in a row with nothing done in between (a job it can never do
// must not ask the model every minute all day)
const BLOCKED_GAP_STEP_MS = 60_000;
const BLOCKED_GAP_MAX_MS = 15 * 60_000;
// A failure no plan took up within this long is no longer "what just went wrong"
const FRESH_FOR_MS = 5 * 60_000;

// What a job is for (its count and anything else left out)
const IDENTITY_ARGS = ["milestone", "item", "animal", "lookFor"];

let day = -1;
let notes: FailureNote[] = [];
let blockedInRow = 0;
// The failure the next plan is about (taken once by the planner)
let fresh: FailureNote | null = null;
// A job that brought part of what it went for this often in a row, with
// nothing finished in between, has failed after all
export const MAX_PARTIAL_RUNS = 3;
// Partial runs in a row, per job
const partials = new Map<string, number>();
// Real failures today to get an item, whatever the job was called
const needs = new Map<string, { times: number; reason: string }>();
// A job stopped because its mine isn't fit to work in waits this long for
// its next try: the mine is put right meanwhile (on its way through it, by a
// chore, or by the next plan), and every mining job would stop the same way
export const MINE_WAIT_MS = 2 * 60_000;
// Stopped that way more often than this in a row, it has failed after all
export const MAX_MINE_WAITS = 3;
// Stops in a row for its mine, per job, and until when the job waits
const mineWaits = new Map<string, { runs: number; until: number }>();
// A job left its furnaces to it this often in a row, with nothing finished
// in between, has failed after all (64 smooth stone in one furnace takes a few)
export const MAX_FURNACE_WAITS = 20;
// The same for what's in its furnaces, per job
const furnaceWaits = new Map<string, { runs: number; until: number }>();

// A round trip can span dawn. Keep this separate from today's planning strikes.
const obstacles = new Map<string, { cause: string; runs: number; until: number }>();
export const clearObstacles = (): void => obstacles.clear();
export const heldForObstacle = (key: string, now = Date.now()): boolean => (obstacles.get(key)?.until ?? 0) > now;
export const waitingOnObstacle = (now = Date.now()): boolean => [...obstacles.values()].some(o => o.until > now);

/** Count a finished attempt once, whether the plan or the curriculum sent it.
 * A route failure names the destination even after the bot has walked home.
 * Ordinary walking and placement failures must also match where it stopped. */
export function obstacleWait(key: string, result: ActionResult<unknown>, now = Date.now()): string | null {
  if (result.ok || result.advanced || result.reason === "partial" && !result.cause) {
    obstacles.delete(key);
    return null;
  }
  const route = result.reason === "blocked_route";
  if (!route) {
    if (!["unreachable", "out_of_reach", "occupied", "no_support", "forbidden", "reverted"].includes(result.reason)) return null;
    // Never extend a wait on an exposed expedition or an urgent meal.
    if (!result.detail || !bot.entity || !/^(minecraft:)?overworld$/.test(String(bot.game?.dimension))) return null;
    if (/^reachMilestone:(food|stronghold.*|the_end|home_again|open_end_portal)$/.test(key)) return null;
  }
  const cause = route ? result.detail : `${describeFailure(result)} at ${bot.entity.position.floored()}`;
  const last = obstacles.get(key);
  const runs = last?.cause === cause ? last.runs + 1 : 1;
  const minutes = runs < MAX_SAME_FAILURES ? 0 : Math.min(30, 10 * (runs - MAX_SAME_FAILURES + 1));
  obstacles.set(key, { cause, runs, until: minutes ? now + minutes * 60_000 : 0 });
  if (!minutes && !route) return null;
  partials.delete(key);
  const retry = minutes ? `I'll try again in ${minutes} minutes.` : "I'll check the way again.";
  const message = `${cause} (attempt ${runs}). ${retry}`;
  console.log(`Blocked job ${key}: ${message}`);
  return message;
}

/** What an item comes from in the end: an ingot is its raw ore ("iron_ingot" is "raw_iron"). Pure. */
export function needOf(item: string): string {
  let root = item;
  for (let i = 0; i < 4; i++) {
    const from = smeltedFrom(root);
    if (!from || from === "logs") break;
    root = from;
  }
  return root;
}

/** A job's name for counting its failures: the goal and what it's for, without the count. Pure. */
export function failureKey(goal: string, args: Record<string, unknown>): string {
  const id = IDENTITY_ARGS.map((k) => args[k]).filter((v): v is string => typeof v === "string" && v.length > 0);
  return id.length > 0 ? `${goal}:${id.join(",")}` : goal;
}

/**
 * True when a stop was a wait, not a failure of the job: it was hurt or too
 * hungry for it, what it takes is still in its furnaces, or the job was
 * refused because it isn't working time (night after an attack). The same test the curriculum's set-aside uses. Pure.
 */
export function isWait(f: { reason: string; unfit: boolean; workingTime: boolean }): boolean {
  return f.unfit || f.reason === "smelting" || f.reason === "held_back" || f.reason === "after_dark" || (f.reason === "refused" && !f.workingTime);
}

/** The list with one more stop of the job `f.key` (counted, the newest reason kept, newest last). Pure. */
export function withFailure(list: FailureNote[], f: Omit<FailureNote, "times" | "strikes">): FailureNote[] {
  const before = list.find((n) => n.key === f.key);
  return [...list.filter((n) => n !== before), { ...f, times: (before?.times ?? 0) + 1, strikes: (before?.strikes ?? 0) + (f.wait ? 0 : 1) }];
}

/**
 * How long to wait before planning again after the `n`th failure in a row
 * with nothing done in between (n = 0: the first, at once). Pure.
 */
export function blockedGapMs(n: number): number {
  return n <= 0 ? 0 : Math.min(BLOCKED_GAP_STEP_MS * 2 ** (n - 1), BLOCKED_GAP_MAX_MS);
}

/** A failure as one line for the model: what, why, where, when, how often. Pure. */
export function failureLine(f: FailureNote, now = Date.now()): string {
  const ago = Math.max(0, Math.round((now - f.at) / 60_000));
  const often = f.strikes > 1 ? `; failed ${f.strikes} times today` : "";
  const wait = f.wait ? "; a wait, not a failure of the job: it can go again once that's over" : "";
  return `${f.kind} "${f.what}": ${f.reason} (at ${f.where}, in the ${f.time}, ${ago === 0 ? "just now" : `${ago} min ago`}${often}${wait})`;
}

function today(): FailureNote[] {
  const now = gameDay();
  if (now !== day) {
    day = now;
    notes = [];
    blockedInRow = 0;
    fresh = null;
    partials.clear();
    needs.clear();
    mineWaits.clear();
    furnaceWaits.clear();
  }
  return notes;
}

/**
 * Remembers that the job `key` (see failureKey) stopped just now, and why.
 * `wait`: it was a wait (isWait), written down but not counted against the job.
 * `need`: the item it came short of, when it was about getting something: a
 * real failure counts against that item too (needStruckOut).
 */
export function noteFailure(kind: FailureKind, key: string, what: string, reason: string, wait = false, need?: string): FailureNote {
  const p = bot.entity?.position;
  const where = p ? `${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)}` : "unknown";
  const why = reason.trim() || "no reason given";
  notes = withFailure(today(), { key, kind, what, reason: why, where, time: partOfDay(bot.time?.timeOfDay ?? 0), at: Date.now(), wait });
  fresh = notes.at(-1)!;
  if (!wait) {
    partials.delete(key);
    mineWaits.delete(key);
    if (need) {
      const root = needOf(need);
      needs.set(root, { times: (needs.get(root)?.times ?? 0) + 1, reason: why });
    }
  }
  return fresh;
}

/**
 * True when a result that isn't ok is still the job going well: it brought
 * part of what it went for ("partial"), and hasn't ended that way more than
 * MAX_PARTIAL_RUNS times in a row. The job then stays and runs again: no
 * failure, no new plan. Counts the run; the plan runner and the curriculum
 * both ask here, so they can't differ.
 */
export function goesOn(key: string, result: ActionResult<unknown> | null): boolean {
  if (!result || result.ok || result.reason !== "partial") return false;
  today();
  // A long tunnel can take many loads. Only count retries at the same spot.
  if (result.advanced) {
    partials.delete(key);
    return true;
  }
  const runs = (partials.get(key) ?? 0) + 1;
  partials.set(key, runs);
  return runs <= MAX_PARTIAL_RUNS;
}

/** The job `key` finished: its partial runs and its waits are forgotten. */
export function noteDone(key: string): void {
  obstacles.delete(key);
  partials.delete(key);
  mineWaits.delete(key);
  furnaceWaits.delete(key);
}

/**
 * True when a result that isn't ok says nothing against the job: its mine
 * isn't fit to work in yet (isMineTrouble), and the job hasn't stopped that
 * way more than MAX_MINE_WAITS times in a row. The job then stays and waits
 * MINE_WAIT_MS (heldForMine) before it runs again. Counts the stop.
 */
export function waitsForMine(key: string, result: ActionResult<unknown> | null, now = Date.now()): boolean {
  if (!result || result.ok || !isMineTrouble(result)) return false;
  today();
  const runs = (mineWaits.get(key)?.runs ?? 0) + 1;
  mineWaits.set(key, { runs, until: runs <= MAX_MINE_WAITS ? now + MINE_WAIT_MS : 0 });
  return runs <= MAX_MINE_WAITS;
}

/** True while the job `key` waits for its mine: not started again yet (the plan waits behind it). */
export const heldForMine = (key: string, now = Date.now()): boolean => (today(), (mineWaits.get(key)?.until ?? 0) > now);

/**
 * True when what the job `key` takes is in its furnaces ("smelting"), and it
 * hasn't ended that way more than MAX_FURNACE_WAITS times in a row: it stays,
 * and goes on when that's done (heldForFurnace). The rest of its plan and of
 * its life goes on meanwhile. Counts the stop.
 */
export function waitsForFurnace(key: string, result: ActionResult<unknown> | null, now = Date.now()): boolean {
  if (!result || result.ok || result.reason !== "smelting") return false;
  today();
  const runs = (furnaceWaits.get(key)?.runs ?? 0) + 1;
  const goes = runs <= MAX_FURNACE_WAITS;
  furnaceWaits.set(key, { runs, until: goes ? Math.max(now, result.until ?? now + 60_000) : 0 });
  return goes;
}

/** True while the job `key` waits for its furnaces: what comes after it goes first. */
export const heldForFurnace = (key: string, now = Date.now()): boolean => (today(), (furnaceWaits.get(key)?.until ?? 0) > now);

/** How often getting `item` (or what it's smelted from) really failed today, and why the last time. */
export function needFailedToday(item: string): { times: number; reason: string } {
  today();
  return needs.get(needOf(item)) ?? { times: 0, reason: "" };
}

/** The items that are off for today (getting them failed too often, under whatever job). */
export const needsOffToday = (): string[] => (today(), [...needs.entries()].filter(([, n]) => n.times >= MAX_SAME_FAILURES).map(([item]) => item));

/** True when getting `item` has failed too often today, under whatever job, to be planned again. */
export const needStruckOut = (item: string): boolean => needFailedToday(item).times >= MAX_SAME_FAILURES;

/** Today's failures, oldest first. */
export const failuresToday = (): FailureNote[] => [...today()];

/** How often the job `key` really failed today (waits aside), and why the last time. */
export function failedToday(key: string): { times: number; reason: string } {
  const f = today().find((n) => n.key === key);
  return { times: f?.strikes ?? 0, reason: f?.reason ?? "" };
}

/** True when the job `key` has failed too often today to be planned again. */
export const struckOut = (key: string): boolean => failedToday(key).times >= MAX_SAME_FAILURES;

/** The failure the next plan is about, once (null when there's none new, or it's minutes old). */
export function takeFreshFailure(now = Date.now()): FailureNote | null {
  today();
  const f = fresh;
  fresh = null;
  return f && now - f.at <= FRESH_FOR_MS ? f : null;
}

/** Something got done: the next failure is planned for at once again. */
export function noteProgress(): void {
  blockedInRow = 0;
}

/** A plan was asked for because of a failure. */
export function noteBlockedPlan(): void {
  today();
  blockedInRow++;
}

/** The wait before the next plan asked for because of a failure. */
export const nextBlockedGapMs = (): number => blockedGapMs((today(), blockedInRow));

/** Nothing remembered (tests; a reconnect keeps the day's failures). */
export function resetFailures(): void {
  clearObstacles();
  day = -1;
  notes = [];
  blockedInRow = 0;
  fresh = null;
  partials.clear();
  needs.clear();
  mineWaits.clear();
}
