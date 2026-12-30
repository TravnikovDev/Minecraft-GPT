// Path: src/planner/planner.ts
// The day planner (Phase 7): the model as the bot's decision maker at a slow
// cadence. Code builds the context (persona, owner, state, the diary, its
// memory, the feasible-goal menu); the model answers with one strict
// function call (the Responses API with reasoning: Chat Completions refuses
// tools with reasoning for gpt-6-luna); code validates the plan and keeps it
// in world memory, where the curriculum runs it one step at a time in B5.
// Never inside a task, a reflex or a loop: a few calls per game day, guarded.
// It thinks properly about each plan (medium reasoning) and reads all it
// remembers: every day summary it keeps, the last days' diary in full, its
// own lessons (planner/lessons) and what failed today (planner/failures).
// A failure asks for a new plan at once, with the exact reason, so the model
// decides what to do about it; its own life waits the few seconds that takes.

import OpenAI from "openai";
import { zodResponsesFunction } from "openai/helpers/zod";
import { bot, isOnline } from "../core/body";
import { catalog } from "../core/catalog";
import { honest, onMe } from "../core/claims";
import { getLastDeath } from "../actions/recovery";
import { mobCanReachMe } from "../actions/airReach";
import { report } from "../core/narrator";
import { env, OPENAI_API_KEY, OWNER_USERNAME } from "../config/env";
import { recentConversation } from "../core/session";
import { libraryUnlocked, projectHistory } from "../building/library";
import { MILESTONES, tier1Reached } from "../skills/milestones";
import { foodPoints, hasBed, shelter, toolTier } from "../skills/capabilities";
import { overBudget, planningPaced, recordCall } from "./cost";
import { gameDay, note, partOfDay, rawDays, renderDay, summaries, summarise } from "./diary";
import { failureLine, failuresToday, MAX_SAME_FAILURES, needsOffToday, nextBlockedGapMs, noteBlockedPlan, takeFreshFailure, type FailureNote } from "./failures";
import { lessonsText, writeLessonsIfDue } from "./lessons";
import { goalMenu, goalNamed } from "./goals";
import { currentPlan, DayPlanSchema, describePlan, MAX_STEPS, MIN_STEPS, savePlan, validateSteps, type DayPlan, type StoredPlan } from "./plan";
import { PLAN_PREFIX } from "./names";
import { currentRole, describeRole } from "../roles/role";
import { cancelRunning, currentTask, dropPending } from "../core/arbiter";

const PLAN_MODEL = "gpt-6-luna";
// A plan thought over properly answers in 10 to 20 s; a stalled connection
// must not hold anything up (the SDK's default is 10 minutes with retries)
const CALL_TIMEOUT_MS = 45_000;
const openai = new OpenAI({ apiKey: OPENAI_API_KEY });

export type Trigger = "dusk" | "idle" | "blocked" | "death" | "owner joined" | "owner asked";

// Guards: one call at a time, never closer than this, and per trigger
const MIN_GAP_MS = 60_000;
const TRIGGER_GAP_MS: Record<Trigger, number> = {
  dusk: 0, // once per game day (checked by day)
  idle: 3 * 60_000,
  // At once after a failure, then longer each time in a row with nothing
  // done in between (planner/failures: 1, 2, 4... up to 15 minutes)
  blocked: 0,
  death: 60_000,
  "owner joined": 5 * 60_000,
  "owner asked": 0,
};
// The backstop under all of them: its own plans in any one hour (the owner's
// asking is never counted out). A normal hour makes a handful; a day when
// everything fails must not spend the month's money
export const PLANS_PER_HOUR = 20;
let recentPlans: number[] = [];

/** The plan times still inside the last hour, and whether one more fits. Pure. */
export function hourlyRoom(times: number[], now: number, max = PLANS_PER_HOUR): { kept: number[]; room: boolean } {
  const kept = times.filter((t) => now - t < 60 * 60_000);
  return { kept, room: kept.length < max };
}

// After a failed call (network, the API), wait before trying again
const RETRY_AFTER_FAILURE_MS = 10 * 60_000;

let inFlight = false;
// What the call in flight is for (null: none)
let planningFor: Trigger | null = null;
let lastCallAt = 0;
let lastFailureAt = 0;
const lastByTrigger = new Map<Trigger, number>();
let plannedForDusk = -1;

/** The planner's standing instructions (exported for the live check of the plan format). */
export const SYSTEM = `You are MinecraftGPT, a Minecraft bot living its own life in a survival world. You talk like a friendly, enthusiastic 12-year-old who loves Minecraft.
You are planning your next in-game day. Your code does every action itself (walking, mining, crafting, fighting, eating, sleeping); you only choose WHAT to do, as goals from the menu.

Rules:
- Answer by calling submitDayPlan once.
- ${MIN_STEPS} to ${MAX_STEPS} steps, in order, each a goal from the menu that is possible now. Use the goal's own fields; set every other field to null.
- Item ids are exact Minecraft ids (raw_iron, iron_pickaxe, torch).
- Think like a player: survive first (food, tools, a safe home), then progress, and fix what went wrong.
- Your main way forward: iron, diamonds, diamond armour, then obsidian and your Nether portal, then a Nether fortress and blaze rods. After seven game days your first house is part of this quest. Finish it before going to the Nether. You can keep working on diamonds while you wait for a building shift. Keep side quests behind the next available milestone.
- Use your lessons and your memory of earlier days: don't repeat what they say doesn't work, and go where they say things are.
- Current milestone checks take precedence over old diary entries in your plan, summary and messages. An earlier partial attempt does not mean work is still running.
- An explore step marked done means you saw the animals you sought. Keep that sighting separate from earlier misses. Prefer using what you found over scouting again, and only count drops you actually collected.
- A collect, craft or mineFor step can finish entirely from your bag or chests. Coal includes charcoal and raw iron targets count ingots. A completed coal target alone is no evidence of a trip. Check the bag and chest counts in the diary. Only describe crafting, shearing, hunting or mining when you have evidence of that action. If storage supplied the item, say you took it from storage. Avoid fetching the same supplies again after tidying unless you have a use for them.
- When something just failed, decide what to do about it like a player would: fix the cause first (a tool, food, torches, a trip home, mending your mine), get the same thing another way, leave it for later in the day after other steps, or drop it for today. Put the same step in again only if an earlier step of this plan changes what made it fail.
- A step that failed ${MAX_SAME_FAILURES} times today is off until tomorrow: don't plan it. The same goes for an item you failed to get ${MAX_SAME_FAILURES} times: not under another goal either (mining it, collecting it, or what it is smelted into).
- A mining trip that brought part of what it went for goes again by itself for the rest: that is no failure, and needs no new step.
- At night you work on as by day until a mob attacks you; from then until morning only work under ground runs (mineFor, mendMine, the mine's milestones) and the other steps wait. Fishing always waits for daylight.
- A failure marked as a wait (you were hurt or hungry, or it was refused at night) is no failure of the job: plan food or rest first if that's the cause, and the job again after.
- daySummary: the whole of today so far in 2-4 sentences, for your long-term memory.
- ownerMessage: only if the owner is online and you have real news for them that your narrative doesn't already say (something found, lost, finished, or a danger); else null. Never the plan again, never a question: living your own life you decide for yourself, the owner won't answer.
- A step marked "running" in your last plan is being done right now and is finished before your new plan starts: leave it out unless you want more of the same after it.
- In narrative, ownerMessage and daySummary, say you have, still have, wear or got back an item only if "On you now" lists it.
- narrative: one or two sentences in character, shown to the owner.`;

/** What it lost when it died and hasn't got back. */
function lostLine(): string {
  const death = getLastDeath();
  if (!death?.items || Object.keys(death.items).length === 0) return "";
  const p = death.position.floored();
  return `Lost when you died, and not got back: ${Object.entries(death.items).map(([name, n]) => `${n} ${name}`).join(", ")} (at ${p.x}, ${p.y}, ${p.z}).`;
}

/** What its own chests hold (as last seen), the most first. */
async function chestsLine(): Promise<string> {
  const { loadChests } = await import("../core/session");
  const { ownChest } = await import("../actions/storage");
  const counts = new Map<string, number>();
  // (each chest once: a double one is one; the owner's aren't its own)
  for (const c of loadChests().filter(ownChest)) for (const [n, k] of Object.entries(c.contents ?? {})) counts.set(n, (counts.get(n) ?? 0) + k);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([n, c]) => `${c} ${n}`).join(", ") || "nothing known";
}

/**
 * The planning request: everything it knows that bears on the day (about
 * 4-10k tokens): its state, what just failed and what failed today, its
 * lessons, every day summary it keeps, the last days' diary in full, the
 * last plan with how each step went, and the goal menu.
 */
export async function planningContext(trigger: Trigger, ownerRequest: string | null, failure: FailureNote | null = null): Promise<string> {
  const p = bot.entity.position;
  const ownerOnline = Object.keys(bot.players ?? {}).some((n) => n.toLowerCase() === OWNER_USERNAME.toLowerCase());
  const lastOwner = [...recentConversation()].reverse().find((t) => t.role === "owner");
  const tiers = (["pickaxe", "axe", "sword"] as const).map((k) => `${k} ${["none", "wood", "gold", "stone", "iron", "diamond"][toolTier(k) + 1] ?? "?"}`).join(", ");
  const done = MILESTONES.filter((m) => m.done()).map((m) => m.id);
  // A milestone waiting for supplies can be unfinished with no step open today.
  const left = MILESTONES.map((m) => m.id).filter((id) => !done.includes(id) && (!["enchanting_table", "dragon_enchantments"].includes(id) || libraryUnlocked()));
  const day = gameDay();
  const todayEntry = rawDays().find((d) => d.day === day);
  // The days it still has line by line go in full (a summary alone lost the
  // reasons things failed); every older day it remembers as its summary
  const earlierRaw = rawDays()
    .filter((d) => d.day !== day && d.lines.length > 0)
    .map((d) => `Day ${d.day} in full:\n${renderDay(d)}`);
  const memory = summaries().filter((s) => s.day !== day).map((s) => `Day ${s.day}: ${s.text}`);
  const todaySummary = summaries().find((s) => s.day === day);
  const learned = projectHistory(lessonsText());
  const failed = failuresToday();
  const plan = currentPlan();
  const lastPlan = plan
    ? plan.steps.map((s) => `${s.goal} ${JSON.stringify(s.args)}: ${s.status}${s.reason ? ` (${s.reason})` : ""}`).join("\n")
    : "none";
  // Only mobs that can get at it through open air count as near (owner,
  // 2026-11-28; game test: "3 hostile mobs near", all behind the stone of
  // its mine, and the model planned "resting at home" first from the 4th
  // floor). The ones behind rock are told as what they are
  const hostiles = Object.values(bot.entities ?? {}).filter((e) => e.name && catalog().isHostile(e.name) && e.position.distanceTo(p) < 24);
  const hostile = hostiles.filter((e) => mobCanReachMe(e)).length;
  const walledOff = hostiles.length - hostile;
  const timeOfDay = bot.time?.timeOfDay ?? 0;
  return [
    `Why you're planning now: ${trigger}${trigger === "blocked" ? " (something just failed: decide what to do about it)" : ""}.`,
    failure ? `What just went wrong: ${projectHistory(failureLine(failure))}.` : "",
    failed.length > (failure ? 1 : 0) ? `Everything that failed today:\n${failed.map((f) => `- ${projectHistory(failureLine(f))}`).join("\n")}` : "",
    needsOffToday().length > 0 ? `Off until tomorrow, under any goal: getting ${needsOffToday().map((n) => n.replace(/_/g, " ")).join(", ")}.` : "",
    ownerRequest ? `The owner asks: "${ownerRequest}". Plan around it.` : "",
    `Owner (${OWNER_USERNAME}): ${ownerOnline ? "online" : "offline"}${lastOwner ? `; last said: "${lastOwner.text}"` : ""}.`,
    `State: day ${day}, the ${partOfDay(timeOfDay)} (${timeOfDay} ticks); at ${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)} in the ${(bot.game as { dimension?: string }).dimension ?? "overworld"}; health ${Math.round(bot.health ?? 0)}/20, food ${bot.food ?? 0}/20, food carried ${foodPoints()} points; ${hostile} hostile mobs near that can get at you${walledOff > 0 ? ` (${walledOff} more behind rock or walls, which can't: no reason to change your plan)` : ""}.`,
    `Tools: ${tiers}. Home: ${shelter() ? "a shelter" : "no shelter"}${hasBed() ? " with a bed" : ""}.`,
    `Your job for the owner: ${describeRole(currentRole())} (it runs on its own, ahead of your plan: plan around it).`,
    `On you now: ${onMe()}.`,
    lostLine(),
    `In its chests: ${await chestsLine()}.`,
    `Where everything you know of is, at any distance (what was in a chest when you last looked). ${(await import("../skills/whereThings")).whereThings()}`,
    `Milestones done: ${done.join(", ") || "none"}.`,
    `Milestones still to do: ${left.join(", ") || "none"}. Only the ones open in the goal menu can be planned now.`,
    libraryUnlocked() ? (done.includes("the_end") ? "" : "Finish the village library and its enchanting table. Before entering the End, enchant what you can with current levels and stored lapis. No extra trips for experience or lapis.") : "Wait for the stronghold haul to come home before planning enchanting or supplies for it. Once the Nether portal stands, leave the obsidian trip until then.",
    `Your last plan and how it went:\n${projectHistory(lastPlan)}`,
    learned ? `What you've learned (your own lessons):\n${learned}` : "",
    memory.length ? `Your memory (earlier days):\n${memory.join("\n")}` : "",
    earlierRaw.length ? earlierRaw.join("\n\n") : "",
    todaySummary ? `Your summary of today so far (write it again with what's new): ${todaySummary.text}` : "",
    `Today's diary in full:\n${todayEntry ? renderDay(todayEntry) || "nothing yet" : "nothing yet"}`,
    // A return visit can finish clearing lava after the first portal announcement.
    // In that case the last diary line about the room can still be a partial attempt.
    done.includes("open_end_portal")
      ? "The End portal is open and its room passed both lava checks. Cleanup is complete." +
        (env.END_EXPEDITION === "prepare" && !done.includes("the_end") ? " End entry and dragon combat are paused." : "")
      : "",
    `Goal menu (what's possible now):\n${goalMenu()}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

const planTool = zodResponsesFunction({
  name: "submitDayPlan",
  description: "Your plan for the next in-game day.",
  parameters: DayPlanSchema,
});

/** Asks the model for a day plan. Null when it couldn't (no money left, the API, a bad answer). */
async function askModel(context: string): Promise<DayPlan | null> {
  const response = await openai.responses.create({
    model: PLAN_MODEL,
    reasoning: { effort: "medium" },
    instructions: SYSTEM,
    input: context,
    tools: [planTool],
    tool_choice: { type: "function", name: "submitDayPlan" },
  }, { timeout: CALL_TIMEOUT_MS, maxRetries: 0 });
  recordCall("plan", PLAN_MODEL, response.usage?.input_tokens ?? 0, response.usage?.output_tokens ?? 0);
  const call = response.output.find((o) => o.type === "function_call");
  if (!call || call.type !== "function_call") {
    console.log("Planner: the model answered without a plan.");
    return null;
  }
  const parsed = DayPlanSchema.safeParse(JSON.parse(call.arguments));
  if (!parsed.success) {
    console.log(`Planner: the plan didn't match the schema: ${parsed.error.message}`);
    return null;
  }
  return parsed.data;
}

/** True when it plans at all: living its own life, past its first day, money left. */
export function planningOn(autonomy: boolean): boolean {
  return autonomy && isOnline() && tier1Reached() && !overBudget();
}

/**
 * Whether a new plan stops the old plan's step that's running: only when the
 * owner asked for the plan ("skip mining today" means now). Its own plans
 * (dusk, the owner joining) let the step finish first (game test: the dusk
 * plan called it home from 51 steps down its mine, in the middle of a trip
 * for 24 raw iron). Pure.
 */
export const stopsRunningStep = (trigger: Trigger): boolean => trigger === "owner asked";

// A note with this share of its words already in the narrative says nothing new
const REPEAT_SHARE = 0.6;

/**
 * True when the note to the owner only says the narrative again: most of its
 * words (four letters and up) are in the narrative already. Pure.
 */
export function repeatsNarrative(message: string, narrative: string): boolean {
  const words = (text: string): string[] => text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4);
  const said = new Set(words(narrative));
  const mine = words(message);
  if (mine.length === 0) return true; // nothing in it at all
  return mine.filter((w) => said.has(w)).length / mine.length >= REPEAT_SHARE;
}

// A new connection starts a new generation: a call still in flight from the
// old one is let finish, but its answer is dropped (it must not save a plan
// or cancel a task in the new session, or end the new session's hold)
let generation = 0;
// The call in flight, so the owner's request can wait for it instead of being dropped
let callInFlight: Promise<boolean> | null = null;
let lastPacedLogAt = 0;

/**
 * Makes a day plan for this reason, unless a guard says not now. Runs in the
 * background: the bot carries on with upkeep and its fallback meanwhile.
 * True when a new plan was saved.
 */
export async function planDay(trigger: Trigger, ownerRequest: string | null = null): Promise<boolean> {
  const mine = generation;
  if (inFlight) {
    // The owner's request is never dropped for a call in flight (they're
    // frequent now): it waits for that answer, then plans around the request
    if (trigger !== "owner asked" || !callInFlight) return false;
    await callInFlight.catch(() => false);
    if (inFlight) return false;
  }
  // Mineflayer keeps the old entity after the connection ends.
  if (mine !== generation || !isOnline() || !bot.entity) return false;
  const now = Date.now();
  if (overBudget()) {
    console.log("Planner: this month's budget is spent; following my milestones.");
    return false;
  }
  if (trigger !== "owner asked") {
    if (now - lastCallAt < MIN_GAP_MS || now - lastFailureAt < RETRY_AFTER_FAILURE_MS) return false;
    // After a failure, and with its plan run out: longer each time in a row
    // that nothing got done (a day when nothing works must not ask all day)
    const gap = trigger === "blocked" ? nextBlockedGapMs() : trigger === "idle" ? Math.max(TRIGGER_GAP_MS.idle, nextBlockedGapMs()) : TRIGGER_GAP_MS[trigger];
    if (now - (lastByTrigger.get(trigger) ?? 0) < gap) return false;
    // Its share of the month's money so far is spent: its milestones till
    // tomorrow (the owner's asking and the owner's chat go on)
    if (planningPaced(now)) {
      if (now - lastPacedLogAt > 60 * 60_000) console.log("Planner: my plans have used their share of the month's budget so far; following my milestones till tomorrow.");
      lastPacedLogAt = now;
      return false;
    }
    const hour = hourlyRoom(recentPlans, now);
    recentPlans = hour.kept;
    if (!hour.room) {
      console.log(`Planner: ${PLANS_PER_HOUR} plans in the last hour; following my milestones for a while.`);
      return false;
    }
  }
  recentPlans.push(now);
  inFlight = true;
  planningFor = trigger;
  lastCallAt = now;
  lastByTrigger.set(trigger, now);
  if (trigger === "blocked") noteBlockedPlan();
  // Dusk is planned once a call really starts (asked for all through dusk until then)
  if (trigger === "dusk") markDuskPlanned();
  callInFlight = makePlan(trigger, ownerRequest, mine).finally(() => {
    if (mine !== generation) return; // a new connection began meanwhile: its state isn't this call's
    inFlight = false;
    planningFor = null;
    callInFlight = null;
  });
  return callInFlight;
}

/** The call itself and what follows from its answer (planDay's guards passed). */
async function makePlan(trigger: Trigger, ownerRequest: string | null, mine: number): Promise<boolean> {
  const stale = (): boolean => mine !== generation || !isOnline() || !bot.entity;
  try {
    // Once a game week, at dusk: what it has learned, written again first
    // (the plan made right after reads the new list)
    if (trigger === "dusk") await writeLessonsIfDue();
    if (stale()) return false;
    const taskAtStart = currentTask()?.startedAt;
    const context = await planningContext(trigger, ownerRequest, takeFreshFailure());
    if (stale()) return false;
    console.log(`Planner: planning the day (${trigger}).`);
    const plan = await askModel(context);
    if (stale()) {
      console.log("Planner: disconnected while planning; that answer is dropped.");
      return false;
    }
    if (!plan) {
      lastFailureAt = Date.now();
      return false;
    }
    const today = gameDay();
    await summarise(today, projectHistory(plan.daySummary));
    if (stale()) return false;
    const { accepted, rejected } = validateSteps(plan.steps);
    for (const r of rejected) {
      await note(`Left out of my plan: ${r.step} (${r.why}).`);
      if (stale()) return false;
    }
    // Nothing it can do in it: a failed plan (back off), not an empty one to announce
    if (accepted.length === 0) {
      lastFailureAt = Date.now();
      console.log("Planner: no step of the plan is possible now; following my milestones.");
      return false;
    }
    const before = currentPlan();
    const id = Date.now();
    // Planned at dusk or at night: it's tomorrow's plan
    const forDay = trigger === "dusk" || (bot.time?.timeOfDay ?? 0) >= 12000 ? today + 1 : today;
    // The introduction can promise a rejected step or contradict a hunt that began while planning.
    const runningNow = currentTask();
    const changedTask = runningNow !== null && runningNow.startedAt !== taskAtStart;
    const stepsOnly = rejected.length > 0 || changedTask;
    const stored: StoredPlan = { id, madeAt: id, day: forDay, narrative: stepsOnly ? "" : honest(projectHistory(plan.narrative)), steps: accepted };
    await savePlan(stored);
    if (stale()) return false;
    // The old plan's steps still waiting are dropped. The one running stops
    // only for the owner's request; for its own plans it finishes first and
    // the new plan starts after it (the step knows its plan is gone: it
    // writes nothing in the new one, and isn't resumed if something cuts in)
    dropPending((t) => t.name.startsWith(PLAN_PREFIX));
    const running = currentTask();
    if (running?.name.startsWith(PLAN_PREFIX)) {
      if (stopsRunningStep(trigger)) await cancelRunning("a new plan", false);
      else console.log(`Planner: ${running.name.slice(PLAN_PREFIX.length)} is finished first; the new plan starts after it.`);
    }
    if (stale()) return false;
    await note(`Planned: ${accepted.map((s) => goalNamed(s.goal)?.describe(s.args) ?? s.goal).join(", ")}.`);
    if (stale()) return false;
    // Said only when it changed (an idle re-plan of the same steps stays quiet)
    const sig = (p: StoredPlan | null): string => JSON.stringify(p?.steps.filter((x) => x.status === "pending").map((x) => [x.goal, x.args]) ?? []);
    if (trigger === "owner asked" || sig(before) !== sig(stored)) {
      report(describePlan(stored));
      if (ownerOnline()) sharedPlanId = id; // the owner heard it
    }
    // Its extra note is said only when it adds something: the model tends to
    // write the plan's own line again in other words
    const message = honest(projectHistory(plan.ownerMessage ?? ""));
    if (!stepsOnly && message && !repeatsNarrative(message, plan.narrative)) report(message);
    return true;
  } catch (error) {
    if (!stale()) lastFailureAt = Date.now();
    console.error("Planner: the planning call failed; following my milestones for now:", error);
    return false;
  }
}

/**
 * True while it thinks over a failure, or what to do now its plan has run
 * out (the call is in flight, seconds): its own life starts nothing new till
 * the answer, like a player who stops to think, rather than walking off to
 * the next job. Game test, 2026-11-28: with its plan done, the fallback
 * milestone (diamonds) started in the 10 seconds the model took, and the new
 * plan then waited behind it for the rest of the day.
 */
export const thinkingItOver = (): boolean => inFlight && (planningFor === "blocked" || planningFor === "idle");

// The plan the owner has heard about (told when they're online)
let sharedPlanId: number | null = null;
// Quiet this long while online: the bot tells its plan once
const QUIET_BEFORE_SHARING_MS = 5 * 60_000;

const ownerOnline = (): boolean => Object.keys(bot.players ?? {}).some((n) => n.toLowerCase() === OWNER_USERNAME.toLowerCase());

/**
 * The owner online but quiet, and a plan they haven't heard (made while
 * they were away): tells it once ("Today I want to mine iron..."), with
 * what's left of it. True when it said it.
 */
export function sharePlanIfQuiet(now = Date.now()): boolean {
  const plan = currentPlan();
  // A long trip can span dusk and leave yesterday's steps pending.
  if (!plan || plan.day < gameDay() || !ownerOnline() || overBudget()) return false;
  const id = plan.id ?? plan.madeAt;
  if (id === sharedPlanId || !plan.steps.some((s) => s.status === "pending")) return false;
  const lastOwner = [...recentConversation()].reverse().find((t) => t.role === "owner");
  if (lastOwner && now - lastOwner.at < QUIET_BEFORE_SHARING_MS) return false;
  sharedPlanId = id;
  // Work outside the plan can finish a milestone before the owner joins.
  for (const step of plan.steps) {
    if (step.status !== "pending" || step.goal !== "reachMilestone") continue;
    if (MILESTONES.find((m) => m.id === step.args["milestone"])?.done()) return false;
  }
  report(describePlan(plan));
  return true;
}

// A plan this young that still has steps to do is not replaced at dusk
export const DUSK_FRESH_MS = 5 * 60_000;

/**
 * What dusk asks for: "plan" tomorrow's plan, "skip" it, or "no" (not dusk,
 * or this dusk is dealt with: `plannedFor` is the day of the last one).
 * Skipped when the plan it has is already tomorrow's (made this dusk before
 * a restart, or by another trigger this evening), or was made minutes ago
 * and still has steps to do: a second plan would say the same and cut it
 * short. The plan is in world memory, so this holds over a restart. Pure.
 */
export function duskAction(
  timeOfDay: number,
  today: number,
  plannedFor: number,
  plan: { day: number; madeAt: number; steps: { status: string }[] } | null,
  now: number
): "plan" | "skip" | "no" {
  if (timeOfDay < 12000 || timeOfDay >= 13800 || plannedFor === today) return "no";
  if (!plan) return "plan";
  if (plan.day > today) return "skip";
  const stepsLeft = plan.steps.some((s) => s.status === "pending" || s.status === "running");
  return stepsLeft && now - plan.madeAt < DUSK_FRESH_MS ? "skip" : "plan";
}

/** Dusk as things stand: plan tomorrow, skip it, or nothing to do (planning never waits for sleep). */
export function duskNow(): "plan" | "skip" | "no" {
  return duskAction(bot.time?.timeOfDay ?? 0, gameDay(), plannedForDusk, currentPlan(), Date.now());
}

/** Marks today's dusk as planned (once a call really started, whether or not it works: once a day). */
function markDuskPlanned(): void {
  plannedForDusk = gameDay();
}

/**
 * This dusk needs no new plan (duskAction "skip"): it is dealt with, and what
 * else belongs to dusk still happens: once a game week its lessons are
 * written again (marked first, so a call that fails isn't asked for again
 * every moment of the dusk).
 */
export function skipDusk(): void {
  markDuskPlanned();
  console.log("Planner: no new plan this dusk; the one I have is fresh or already tomorrow's.");
  void writeLessonsIfDue();
}

/** A new connection: guards start fresh (the plan itself is in world memory). */
export function resetPlanner(): void {
  generation++; // a call still in flight belongs to the old connection: its answer is dropped
  inFlight = false;
  planningFor = null;
  callInFlight = null;
  lastFailureAt = 0;
  lastByTrigger.clear();
}
