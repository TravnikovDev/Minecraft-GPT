// Path: src/skills/curriculum.ts
// Living its own life (Phase 6), when the owner turns it on ("go live your
// life"; off by default, so it never starts cutting trees near the owner's
// base on its own):
// - Day 1 curriculum: when nothing more urgent is running or waiting, it goes
//   for the next Tier 1 milestone (bucket 5, "self"). Owner commands cut in;
//   it carries on afterwards. A milestone that fails is set aside for a while.
// - Night (bucket 4, upkeep): at dusk it goes into its shelter (digging one
//   first if it has none), seals the stairs, sleeps if it has a bed, and opens
//   up again in the morning.
// The owner's "stop" pauses all of it (the same quiet minute as the chores).

import { gameDay, note } from "../planner/diary";
import { blazeArrowsDue, huntDue as huntDueNow, huntingForPearls, readyToPatrol } from "./nightHunt";
import { noteMilestone, noteMilestoneFailed, noteMilestonePart } from "../planner/diaryHooks";
import { failureKey, goesOn, heldForFurnace, heldForMine, isWait, noteDone, noteFailure, noteProgress, waitsForFurnace } from "../planner/failures";
import { automationAllowed } from "../config/serverProfile";
import { expeditionStage, departureEnabled, returningForArmor } from "./endgame/expedition";
import { dimensionNow, endgame, forestLocated, shortcutDue } from "./endgame/state";
import { endPortalDone, missingPearls, ENDGAME_NIGHT_OK, NETHER_TRIPS, NETHER_TRIP_MAX_MS } from "./endgame/milestones";
import { isTripTask, obsidianTripTask, portalTripFirst } from "./endgame/obsidianTrip";
import { isOreTrip, newOreTrip, oreTripOn } from "./oreTrip";
import { isSandTrip, newSandTrip, sandTripOn } from "./sandTrip";
import { needsDaylight, PLAN_PREFIX, setMilestoneAside, setStepGate, stepAllowedNow, worksInTheMine } from "../planner/names";
import { bot, isOnline } from "../core/body";
import { setStepRule } from "../core/movements";
import { Bucket, cancelRunning, type TaskSpec, currentTask, dropPending, isGivenUp, onTaskEnd, onTaskStart, pendingTasks, propose } from "../core/arbiter";
import { areChoresMuted } from "../core/chores";
import { isCommandCancelled } from "../core/commandContext";
import { on } from "../core/events";
import { isAnyReflexActive } from "../core/reflexes";
import { chatter, report } from "../core/narrator";
import { setSheltered } from "../core/sheltered";
import { describeFailure, fail } from "../core/result";
import { getMemory, updateMemory } from "../managers/persistenceManager";
import { heldBy, MILESTONES, milestoneHere, needsIronTrip, nextMilestone, noteReached, reachedAt, smeltIronAndMakePickaxe, STARVING_FOOD, stoneToolsFromBag, tier1Reached, type Milestone } from "./milestones";
import { foodPoints, hasBed, shelter, TIER, toolTier } from "./capabilities";
import { Vec3 } from "vec3";
import { fitForTheMine, fromBag } from "./mine";
import { HEALING, healingDue, healTask } from "./heal";
import { keepNear } from "../actions/goToKnown";
import { buildShelter, enterShelter, leaveShelter, shelterIntact } from "../actions/building";
import { clearDemotions } from "./acquire";
import { syncLibrary } from "../building/library";
import { firstHouseBuilt, firstHouseStep } from "../building/myHouse";
import { BUILD_PREFIX, buildingFirst, buildingTask, houseBegun, houseNeedsNoTurn, resetBuilding } from "../building/project";
import { basicsFine, CHORE_PREFIX, choreTurn, lookAtChores, resetChoreLooks } from "./choreTurns";
import { milkTask } from "./badOmen";
import { plantingTask, resetGrove } from "./grove";
import { daylight, daylightFor, workingTime } from "../core/daylight";
import { rememberPairs } from "./penned";
import { loadBed } from "../core/session";

// A milestone that failed waits a little (10 minutes left it idle in a field)
const BLOCKED_FOR_MS = 2 * 60_000;
// The same reason for several milestones in a row (no wood blocks them all) is said once
let lastFailureSaid = { why: "", at: 0 };
const MILESTONE_MAX_MS = 15 * 60_000;
// A Minecraft night (dusk to dawn) is about 9 real minutes; a backstop past it
const NIGHT_MAX_MS = 12 * 60_000;
const MILESTONE_PREFIX = "milestone: ";
const NIGHT_NAME = "night: going to my shelter";
const isOwnLife = (task: { name: string; bucket: number }): boolean =>
  (task.bucket === Bucket.Self && [MILESTONE_PREFIX, PLAN_PREFIX, CHORE_PREFIX, BUILD_PREFIX].some((p) => task.name.startsWith(p))) || task.name === NIGHT_NAME || task.name === HEALING || isTripTask(task.name) || isOreTrip(task.name) || isSandTrip(task.name);
const blockedUntil = new Map<string, number>();
// Failures in a row per milestone: each one sets it aside twice as long, up
// to half an hour (review: one it could never do came back every 2 minutes
// all day, walking out and back each time). Done, it starts over.
const failuresInRow = new Map<string, number>();
const MAX_BLOCKED_MS = 32 * 60_000;

/** How long a milestone is set aside after its `n`th failure in a row (n >= 1). Pure. */
export function setAsideFor(n: number): number {
  return Math.min(BLOCKED_FOR_MS * 2 ** Math.max(0, n - 1), MAX_BLOCKED_MS);
}

// The day the counts are from: a new day, a fresh start for all of them
let failuresDay = -1;

/**
 * Sets a milestone aside after a failure; how long, in ms. Hurt or hungry
 * it's a gate, not a failure: the short wait, the count left alone (review:
 * one fight sent every mining milestone to half an hour). Starving, food is
 * never set aside long.
 */
function setAside(id: string, noWay = false): number {
  const day = bot.time?.day ?? 0;
  if (day !== failuresDay) {
    failuresInRow.clear();
    failuresDay = day;
  }
  const unfit = !fitForTheMine(bot.health ?? 20, foodPoints()).ok;
  // "No way there" is a gate too: short, never doubled (review: walled in,
  // iron was set aside 8 minutes and it stood idle once it was out)
  const n = (failuresInRow.get(id) ?? 0) + (unfit || noWay ? 0 : 1);
  failuresInRow.set(id, n);
  let ms = noWay ? BLOCKED_FOR_MS : setAsideFor(Math.max(1, n));
  if (id === "food" && foodPoints() < STARVING_FOOD) ms = Math.min(ms, 4 * 60_000);
  blockedUntil.set(id, Date.now() + ms);
  return ms;
}

/** Milestones done since they failed start their count over (done some other way too). */
function clearDoneFailures(): void {
  for (const id of [...failuresInRow.keys()]) if (MILESTONES.find((m) => m.id === id)?.done()) failuresInRow.delete(id);
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// Owner: no "go live your life" needed. Joining, it says hello and waits
// this long for an order; then it gets on with its own life (orders always
// come first anyway, and "stay with me" turns its own life off)
export const GREETING_WAIT_MS = 30_000;
let ownLifeFrom = 0;
let greetingTimer: ReturnType<typeof setTimeout> | null = null;

/** True when it lives its own life now: on unless the owner said "stay with me" (or AUTONOMY=off), after the greeting's wait. */
export function autonomyOn(): boolean {
  // A server that forbids bots acting on their own: never (server courtesy)
  if (!automationAllowed()) return false;
  if (Date.now() < ownLifeFrom) return false;
  return getMemory().autonomy?.on ?? process.env["AUTONOMY"] !== "off";
}

// How long after joining with no owner on before it chooses what to do
const SETTLE_MS = 8_000;

/**
 * Joining the world with the owner on: hello, where it is on its way, and it
 * walks over and follows them for 30 seconds, asking if they need it; with no
 * order by then its own life starts. With the owner off, nothing is said and
 * its own life starts at once.
 */
export function greetOwner(): void {
  void (async () => {
    const { isOwner } = await import("../managers/chatGateway");
    const owner = Object.keys(bot.players ?? {}).find(isOwner);
    if (owner) ownerCameOn(owner);
    else {
      // (the land and the animals round it come in over the first seconds:
      // chosen at once, what needs them looked like nothing to do)
      ownLifeFrom = Date.now() + SETTLE_MS;
      if (greetingTimer) clearTimeout(greetingTimer);
      greetingTimer = setTimeout(() => void considerNextStep(), SETTLE_MS + 500);
    }
  })();
}

/** The owner is on (they joined, or it did): the greeting, and its own life waits for it. */
export function ownerCameOn(owner: string): void {
  const own = getMemory().autonomy?.on !== false && process.env["AUTONOMY"] !== "off" && automationAllowed();
  if (own) ownLifeFrom = Date.now() + GREETING_WAIT_MS;
  void import("./greeting").then(({ welcome }) => welcome(owner, GREETING_WAIT_MS));
  if (!own) return;
  if (greetingTimer) clearTimeout(greetingTimer);
  greetingTimer = setTimeout(() => void considerNextStep(), GREETING_WAIT_MS + 500);
}

/** The owner turns it on ("go live your life") or off ("stay with me"). */
export async function setAutonomy(on: boolean): Promise<void> {
  await updateMemory({ autonomy: { on, since: Date.now() } });
  // The owner said so: no more waiting out the 30 seconds after joining
  // (game test: "go live your life" in them got "I'll look after myself ...
  // I'm waiting for your orders", and nothing started till they were over)
  ownLifeFrom = 0;
  if (on) {
    void considerNextStep();
    return;
  }
  // "Stay with me": its own milestones and night routine end now
  dropPending(isOwnLife);
  const running = currentTask();
  if (running && isOwnLife(running)) await cancelRunning("the owner wants me to wait for orders", false);
}

const isBlocked = (id: string): boolean => (blockedUntil.get(id) ?? 0) > Date.now();

export function runningMilestone(id: string): boolean {
  const task = currentTask();
  return task?.bucket === Bucket.Self && MILESTONES.some(m => m.id === id && task.name === MILESTONE_PREFIX + m.title);
}

/** True when a task at `bucket` or more urgent is running or waiting. */
const busyWith = (bucket: number): boolean => {
  const running = currentTask();
  return (running !== null && running.bucket <= bucket) || pendingTasks().some((t) => t.bucket <= bucket);
};
// Its bed this near or nearer, it may sleep between tasks; further off, the
// night is like any other time
const BED_NEAR = 100;

/** True with its bed (or its shelter) within BED_NEAR. */
export function bedNear(): boolean {
  const bed = loadBed() ?? shelter();
  return bed !== null && !!bot.entity && bot.entity.position.distanceTo(new Vec3(bed.x, bed.y, bed.z)) <= BED_NEAR;
}

// A night it's about to go to bed (or on a hunt) for, and hasn't yet: nothing
// it's doing is cut off for it
const isNight = (): boolean => (nightOf !== (bot.time?.day ?? 0) && (restNight() || huntNight())) || false;

// It sleeps at least every this many game days: three without a bed and
// phantoms come for it every dusk (they did, night after night, and each
// hit ended its night's work and its hunt)
const REST_EVERY = 2;
// When a bed works (game ticks of the day)
const BED_FROM = 12_542;
const BED_TO = 23_459;

// Its pearl hunt sets out with at least this much health
const PEARL_HEALTH = 16;

/** A pearl hunt can start on foot even before the post stands. */
async function pearlNightDue(): Promise<boolean> {
  const { postReady } = await import("./pearlHunt");
  return !daylight() && huntingForPearls() && (postReady() || readyToPatrol());
}

// A top-up can wait after the first supply. Hunger still needs attention.
function mainQuest(): Milestone | null {
  if (shortcutDue() && firstHouseBuilt()) return MILESTONES.find((m) => m.id === "stronghold_shortcut") ?? null;
  // Once the rescue chest is spent, the expedition packs its own replacement
  // kit. Replaying the early milestones spends its iron on a second suit.
  const e = endgame();
  if (e.endVisited && !e.dragonDefeated && e.strongholdBase?.ready && e.shortcut?.verified &&
      e.endPortalOpened && departureEnabled() && dimensionNow() === "overworld" && bedNear() &&
      foodPoints() >= STARVING_FOOD && !isBlocked("the_end")) {
    return MILESTONES.find((m) => m.id === "the_end") ?? null;
  }
  const reached = reachedAt();
  return nextMilestone(MILESTONES, (id) => {
    if (isBlocked(id)) return true;
    if (id === "food" && foodPoints() < STARVING_FOOD) return false;
    const m = MILESTONES.find((candidate) => candidate.id === id);
    return Boolean(m?.idle || m?.optional || (m?.supply && reached[id]));
  });
}

/** Decide once the dropped gear is back. A full tidy can wait for a free day. */
export function restockAfterRecovery(): void {
  propose({
    name: "restocking after recovery",
    bucket: Bucket.Upkeep,
    maxMs: MILESTONE_MAX_MS,
    run: async () => {
      if (!autonomyOn() || isCommandCancelled()) return;
      if (!mainQuest() && !(huntingForPearls() && readyToPatrol())) {
        await (await import("../commands/HomeChores")).execute();
        return;
      }
      await (await import("./homeChores")).putAwayHaul();
      if (!isCommandCancelled()) await (await import("./milestones")).foodFromChests();
    },
  });
}

let patrolRetryAt = 0;
function patrolTask(): TaskSpec {
  return {
    name: MILESTONE_PREFIX + "hunting endermen for pearls",
    bucket: Bucket.Self,
    watchProgress: false,
    maxMs: MILESTONE_MAX_MS,
    run: async () => {
      const { huntTonight } = await import("./nightHunt");
      const night = () => !daylight() && stillDark();
      const startedAtNight = night();
      if (startedAtNight && bedNear() && bot.health >= PEARL_HEALTH &&
          gameDay() - (getMemory().restedDay ?? -Infinity) >= REST_EVERY_FOR_PEARLS) {
        await (await import("../commands/Sleep")).restBeforeHunt();
      }
      if (isCommandCancelled() || bot.isSleeping) return;
      await prepareTrip();
      if (isCommandCancelled()) return;
      const summary = await huntTonight("pearls", () => night() !== startedAtNight);
      if (isCommandCancelled()) return;
      if (summary) await note(summary);
      else if (night() === startedAtNight) patrolRetryAt = Date.now() + NIGHT_RETRY_MS;
    },
  };
}

/** True when no one else is on the server. */
const alone = (): boolean => Object.keys(bot.players ?? {}).every((name) => name === bot.username);

// A short rest on the third evening leaves the night for hunting.
const REST_EVERY_FOR_PEARLS = REST_EVERY + 1;
/** Game days it may go between two nights in bed. */
const restEveryDays = (): number => (huntingForPearls() ? REST_EVERY_FOR_PEARLS : REST_EVERY);

/** True when it hasn't slept for `restEvery` game days; alone on the server, every night (its sleep then skips the night). */
const restDue = (): boolean => alone() || gameDay() - (getMemory().restedDay ?? -Infinity) >= restEveryDays();

/** True on a night it goes to bed for: dark enough for a bed, and its rest is due. */
function restNight(): boolean {
  const dimension = String((bot.game as { dimension?: string } | undefined)?.dimension ?? "overworld");
  if (!/overworld/.test(dimension)) return false;
  const t = bot.time?.timeOfDay ?? 0;
  if (t < BED_FROM || t > BED_TO) return false;
  return restDue() && bedNear() && !buildingFirst();
}

/** A pearl patrol can hunt its way home from a distant errand. */
function huntNight(): boolean {
  if (huntingForPearls()) return !daylight() && stillDark() && (readyToPatrol() || (bedNear() && huntDueNow()));
  return !restDue() && bedNear() && huntDueNow();
}

/** Keeps the day it last slept, while it's in bed. */
function noteRest(): void {
  if (bot.isSleeping && getMemory().restedDay !== gameDay()) void updateMemory({ restedDay: gameDay() });
}

/** Announces milestones reached for the first time. */
async function announce(): Promise<void> {
  for (const m of await noteReached()) {
    const done = MILESTONES.filter((x) => x.tier === m.tier && x.done()).length;
    const total = MILESTONES.filter((x) => x.tier === m.tier).length;
    const towards = ["", "for my first day", "for my mine", "for iron and diamonds", "for the Nether", "for the End"][m.tier] ?? "";
    report(`Milestone: ${m.title} (${done} of ${total} ${towards}).`);
    noteMilestone(m.title);
  }
  if (tier1Reached() && !getMemory().milestones?.["tier1"]) {
    await updateMemory({ milestones: { ...(getMemory().milestones ?? {}), tier1: Date.now() } });
    report("I've got everything for my first day: tools, a shelter, food, a bed and my chests!");
  }
}

async function prepareTrip(tunnel = false): Promise<void> {
  const { trimBag, stashSpares } = await import("../actions/tripInventory");
  await trimBag(undefined, true, tunnel ? "tunnel" : nearHome() ? "home" : "here");
  if (!nearHome() || isCommandCancelled()) return;
  await stashSpares(false);
  if (!isCommandCancelled()) await (await import("./tripGear")).packMeals();
}

/** A worn pick needn't send the expedition all the way back to the home mine. */
export async function tunnelPick() {
  if (bot.inventory.emptySlotCount() === 0) {
    const { liveWorld } = await import("./world");
    if (liveWorld.plan("stone_pickaxe", 1).missing.length) return fail("missing_items", "I can't make a pickaxe from what I carry");
    const { spareTunnelStone, throwAway } = await import("../actions/surplus");
    const stone = spareTunnelStone(bot.inventory.items());
    if (stone && !isCommandCancelled()) await throwAway([{ name: stone.name, count: stone.count }]);
  }
  return fromBag("stone_pickaxe");
}

/** The task that goes for a milestone (resumed from where things stand if something cuts in). */
function milestoneTask(m: Milestone): TaskSpec {
  // Keep the building task's name, time limit and resume rules across shifts.
  if (m.id === "first_house") {
    const step = firstHouseStep(autonomyOn);
    if (step) return step;
  }
  const spec: TaskSpec = {
    name: `${MILESTONE_PREFIX}${m.title}`,
    bucket: Bucket.Self,
    maxMs: NETHER_TRIPS.has(m.id) ? NETHER_TRIP_MAX_MS : MILESTONE_MAX_MS,
    run: async () => {
      // Work up top (fields, lighting, the shelter, food) from down in its
      // mine: up its own stairs first (game test: from 50 blocks down, the
      // walk to a new field dug its own tunnel up through the rock)
      const expedition = (m.id === "warped_forest" && dimensionNow() === "the_nether") || ["open_end_portal", "dragon_kit", "stronghold_base", "stronghold_scavenge", "the_end", "end_shelter", "dragon", "home_again"].includes(m.id);
      const resuming = m.id === "stronghold" &&
        (await import("./endgame/stronghold")).inStrongholdApproach();
      if (!expedition && !UNDERGROUND.has(m.id) && !resuming) await (await import("./mine")).upFromTheMine();
      if (m.id === "stronghold") await prepareTrip(resuming);
      else if (m.id === "stronghold_shortcut" && nearHome()) {
        // The previous load can still be in the bag after a restart at home.
        await (await import("./endgame/netherTrip")).storeBuildingLoad();
      }
      else if (m.id === "stronghold_shortcut") await (await import("../actions/tripInventory")).trimBag(undefined, true, "tunnel");
      else if (!expedition) await (await import("../actions/tripInventory")).trimBag(undefined, false, nearHome() ? "home" : "here");
      if (isCommandCancelled()) return;
      const pick = resuming && toolTier("pickaxe") < TIER.stone ? await tunnelPick() : null;
      if (resuming && (!pick || pick.ok)) await (await import("../actions/tripInventory")).stashSpares(true);
      if (isCommandCancelled()) return;
      const achieve = async () => expedition ? (await import("./endgame/netherTrip")).keepingStone(true, () => m.achieve()) : m.achieve();
      let result = pick && !pick.ok ? pick : await achieve();
      // Walking back through earlier drops bypasses the pickup filter.
      if (resuming && !isCommandCancelled() && (await import("./endgame/stronghold")).inStrongholdApproach()) {
        await (await import("../actions/tripInventory")).trimBag(undefined, true, "tunnel");
      }
      await announce();
      // "Done" without being done is a failure too (review: it was proposed
      // again every second)
      // Got what it set out for, and something wore out or got used up on the
      // way (game test: the dig for 3 cobblestone for a new axe wore out one
      // of its two stone pickaxes, and it said "the server didn't let me"):
      // once more, now with what it gathered
      if (result.ok && !m.done() && !isCommandCancelled()) {
        console.log(`Milestone ${m.title}: not done yet after all (something wore out or got used up on the way); once more.`);
        result = await achieve();
      }
      if (result.ok && !m.done() && !isCommandCancelled()) result = fail("missing_items", `${m.title} still isn't done: something I made wore out or got used up on the way`);
      // Counted under the same name as the plan's step for this milestone
      const job = failureKey("reachMilestone", { milestone: m.id });
      if (m.done()) {
        failuresInRow.delete(m.id);
        noteDone(job);
        noteProgress();
      }
      // Part of what it went for (a mining trip that came back with some):
      // no failure, nothing set aside, no new plan. It is proposed again and
      // goes on with the rest, a few times in a row
      if (!isCommandCancelled() && goesOn(job, result)) {
        noteProgress();
        if (!result.ok) {
          if (result.advanced) failuresInRow.delete(m.id);
          noteMilestonePart(m.title, result.detail);
        }
        return;
      }
      // What it takes is in its furnaces: no failure either, it's on again
      // when that's done
      if (!result.ok && !isCommandCancelled() && waitsForFurnace(job, result)) {
        noteProgress();
        blockedUntil.set(m.id, result.until ?? Date.now() + 60_000);
        console.log(`Milestone ${m.title}: waits for my furnaces (${result.detail}); on with the rest meanwhile.`);
        return;
      }
      if (!result.ok && !isCommandCancelled()) {
        const ms = setAside(m.id, result.reason === "unreachable" && /no path/i.test(result.detail ?? ""));
        const why = describeFailure(result);
        noteMilestoneFailed(m.title, why);
        // Past its first day the model thinks a real failure over at once,
        // with the exact reason (failure advice); its own life waits for the
        // answer. A wait (hurt, hungry, refused at night) is only written
        // down: code's own short wait above is the answer to it. Counted
        // against what it came short of too, when the result says
        const wait = isWait({ reason: result.reason, unfit: !fitForTheMine(bot.health ?? 20, foodPoints()).ok, workingTime: workingTime() });
        noteFailure("milestone", job, m.title, why, wait, result.item);
        const { planningOn, planDay } = await import("../planner/planner");
        if (!wait && planningOn(autonomyOn())) void planDay("blocked");
        if (why === lastFailureSaid.why && Date.now() - lastFailureSaid.at < MAX_BLOCKED_MS) {
          console.log(`Couldn't get ${m.title} either: ${why} (again in ${Math.round(ms / 60_000)} min).`);
        } else {
          const minutes = Math.round(ms / 60_000);
          report(`I couldn't get ${m.title} yet: ${why}. I'll try again in ${minutes <= 2 ? "a couple of" : minutes} minutes.`);
          lastFailureSaid = { why, at: Date.now() };
        }
      }
    },
    // After a cut-in: carried on, unless done meanwhile, turned off, or night came
    resume: () => (m.done() || !autonomyOn() || isNight() ? null : milestoneTask(m)),
  };
  return spec;
}

let nightOf = -1; // the day number of the night already handled
let bedTonight = -1; // the night it came back from its mine for bed: it stays in

/** The night routine: shelter, seal, sleep if there's a bed; open up in the morning. */
const NIGHT_TRIES = 4;
const BED_RETRY_MS = 10_000;

// Iron ingots an iron pickaxe takes
const PICKAXE_IRON = 3;
/** Shut in with raw iron, a furnace and fuel: smelts it and makes an iron pickaxe (once it has none). */
async function smeltAtNight(): Promise<void> {
  const carried = (name: string): number => bot.inventory.items().filter((i) => i.name === name).reduce((n, i) => n + i.count, 0);
  const raw = carried("raw_iron");
  // Only with the iron for a pickaxe on it: short of that, making one is a
  // trip down its mine for the rest, all night, and this is its indoor work
  if (raw === 0 || raw + carried("iron_ingot") < PICKAXE_IRON || toolTier("pickaxe") >= TIER.iron) return;
  try {
    const made = await smeltIronAndMakePickaxe();
    if (!made.ok) console.log(`Night: no iron pickaxe yet (${describeFailure(made)}).`);
  } catch (error) {
    console.log(`Night: smelting failed: ${(error as Error).message}`);
  }
}
const NIGHT_RETRY_MS = 60_000;
// A night routine that failed: proposed again from this time (0: no retry due)
let nightRetryAt = 0;
let ladderRetryAt = 0;
let lastNightReport = "";

/** Says a night failure once, not every retry. */
function reportOnce(text: string): void {
  if (text === lastNightReport) return console.log(text);
  lastNightReport = text;
  report(text);
}

/**
 * Shut in for the night with raw meat and the shelter's furnace: cooks it,
 * like a player using the dark hours (owner). Fuel is what it carries (coal,
 * charcoal, planks, logs); without any it just waits.
 */
async function cookAtNight(): Promise<void> {
  const { cookFood, rawFoodInInventory } = await import("../actions/cooking");
  if (rawFoodInInventory().length === 0) return;
  try {
    const cooked = await cookFood(null, 64, true); // (taken out in the morning)
    if (cooked === null) console.log("Night: raw meat to cook, but no furnace or fuel at hand.");
    else if (cooked > 0) chatter(`Cooked ${cooked} food in my furnace for tomorrow.`, "night");
  } catch (error) {
    console.log(`Night: cooking failed: ${(error as Error).message}`);
  }
}

// Shut in for the night, its work there uses only the chests within this of
// it: what's in one elsewhere is no reason to go out again before morning
const ROOM_CHESTS = 16;
const indoors = <T>(work: () => Promise<T>): Promise<T> => keepNear(ROOM_CHESTS, work);

// How far from where it waits in its shelter its bed there may be
const NIGHT_BED_RANGE = 24;

// Still the night, for the night routine itself: isNight is false from the
// moment it starts (the night is marked handled), so going by it the routine
// waited for nothing, and it walked out into the dark seconds after going in
const stillDark = (): boolean => {
  const t = bot.time?.timeOfDay ?? 0;
  return t >= BED_FROM && t <= BED_TO;
};

function nightTask(): TaskSpec {
  return {
    name: NIGHT_NAME,
    bucket: Bucket.Upkeep,
    // Waiting for the morning is standing still on purpose
    watchProgress: false,
    maxMs: NIGHT_MAX_MS,
    // Recheck the quest after an owner order.
    resume: () => (stillDark() && autonomyOn() && !mainQuest() && !(huntingForPearls() && readyToPatrol()) ? nightTask() : null),
    run: async () => {
      // In the Nether (the night came while it was there; the clock there is
      // the overworld's): home through its portal first. A shelter dug there
      // is no home, and the night is no reason to walk about out there
      if ((bot.game as { dimension?: string } | undefined)?.dimension?.includes("nether")) {
        const { homeFromTheNether } = await import("./endgame/netherTrip");
        const back = await homeFromTheNether();
        if (isCommandCancelled()) return;
        if (!back.ok) {
          reportOnce(`I couldn't get home from the Nether for the night: ${describeFailure(back)}.`);
          nightRetryAt = Date.now() + NIGHT_RETRY_MS;
          return;
        }
      }
      // Once every few nights, a hunt round home first (skills/nightHunt)
      const { noHuntBecause, huntTonight, stringHuntTonight } = await import("./nightHunt");
      const restEvery = restEveryDays();
      // (spiders only come out at night: short of string, it goes out for them
      // first on a night after one it slept, then to bed)
      const forString = stringHuntTonight() && gameDay() - (getMemory().restedDay ?? -Infinity) < restEvery;
      // (alone on the server it sleeps every night, so a hunt that's due goes first, the evening before bed: it slept last night, and
      // a hunt that came only on a night with no bed due never came at all, so no skeleton's arrows ever)
      const sleptLately = gameDay() - (getMemory().restedDay ?? -Infinity) < restEvery;
      const toBed = restDue() && !forString && !(alone() && sleptLately);
      // A post only overlooks one patch of land. With fighting gear it can
      // search much further on foot. A reconnect on the platform stays up there.
      const { pearlNight, postReady, onPearlPost } = await import("./pearlHunt");
      let hunt: string | undefined;
      const pearls = huntingForPearls();
      if (pearls && postReady()) {
        if (!sleptLately && bedNear() && !onPearlPost() && bot.health >= PEARL_HEALTH && !daylight()) {
          await (await import("../commands/Sleep")).restBeforeHunt();
          if (isCommandCancelled() || bot.isSleeping || daylight()) return;
        }
        if (bot.health < PEARL_HEALTH) console.log(`Pearl hunt: not tonight (hurt, health ${Math.round(bot.health)}).`);
        else hunt = await pearlNight(() => !stillDark());
      } else {
        const noHunt = toBed ? (alone() ? "to bed: alone on the server, I sleep every night" : "to bed first: no sleep for two days") : noHuntBecause();
        if (noHunt === null) hunt = await huntTonight();
        else console.log(`Night hunt: not tonight (${noHunt}).`);
      }
      if (isCommandCancelled()) return;
      if (pearls && (mainQuest() || readyToPatrol())) {
        if (hunt) await note(hunt);
        return;
      }
      // It can be morning already when it comes home from the hunt.
      const nightAt = (place: "house" | "shelter") =>
        hunt ? `${hunt} Came back to my ${place}.` : `Spent the night in my ${place}.`;
      // Its main home, the house it built (from its mine and its shelter it
      // stays down there: building/home)
      const { goHome, nightInHouse, noteNightBed, stayTheNight } = await import("../building/home");
      const { inMyHouse, myHouse } = await import("../building/myHouse");
      if (await nightInHouse()) {
        const { setHurry: hurry } = await import("../core/movements");
        hurry(bot, "dusk", true);
        try {
          await goHome();
        } finally {
          hurry(bot, "dusk", false);
        }
        if (isCommandCancelled()) return;
        if (inMyHouse(bot.entity.position)) {
          await stayTheNight(() => !stillDark(), await keepOnMe());
          if (!isCommandCancelled()) await note(nightAt("house"));
          return;
        }
      }
      // No home chosen yet: a night dug in where it is, not a shelter for good
      const { digInTillMorning, homeChosen } = await import("./homeSite");
      if (!shelter() && !homeChosen()) return digInTillMorning();
      // No shelter: dig one. A hole or a missing door: mend it as well as it
      // can, then in anyway (a door it can't make in the dark must never
      // leave it outside; the doorway gets blocks then)
      if (!shelter()) {
        const dug = await buildShelter();
        if (!dug.ok) {
          reportOnce(`I couldn't dig a shelter for the night: ${describeFailure(dug)}.`);
          nightRetryAt = Date.now() + NIGHT_RETRY_MS;
          return;
        }
      } else if (!shelterIntact()) {
        const mended = await buildShelter();
        if (!mended.ok) console.log(`Night: couldn't fully mend my shelter (${describeFailure(mended)}); going in anyway.`);
      }
      // Getting in: a few tries (a walk can fail once; giving up left it
      // standing outside all night, fresh-world test)
      // Home at dusk is a hurry: it sprints there (ordinary errands walk)
      const { setHurry } = await import("../core/movements");
      setHurry(bot, "dusk", true);
      let inside;
      try {
        inside = await enterShelter();
        for (let tries = 1; !inside.ok && tries < NIGHT_TRIES && stillDark() && !isCommandCancelled(); tries++) {
          console.log(`Night: couldn't get into my shelter (${describeFailure(inside)}); trying again.`);
          await sleep(3_000);
          inside = await enterShelter();
        }
      } finally {
        setHurry(bot, "dusk", false);
      }
      if (!inside.ok) {
        // Down in its mine with mine work to do: it stays and works the night
        // through (under ground the night doesn't matter), rather than trying
        // to climb out again and again
        // (not out on a hillside below its home: there it tries again)
        if (mineWorkTonight() && bot.entity.position.y < (shelter()?.y ?? 0) - 2 && (await import("./mine")).minePlace(bot.entity.position)?.where !== "out") {
          reportOnce(`I can't get back up to my shelter (${describeFailure(inside)}); working on in my mine tonight.`);
          return;
        }
        reportOnce(`I couldn't get into my shelter: ${describeFailure(inside)}.`);
        // Again in a minute, not only next night (and not every few seconds)
        nightRetryAt = Date.now() + NIGHT_RETRY_MS;
        return;
      }
      let nightPlace: "house" | "shelter" = "shelter";
      // Shut in: the reflexes leave what's outside alone until morning
      setSheltered(true);
      try {
        // The day's haul in its chests (owner: kept at home, not carried
        // about; it died in its mine with 1022 things on it)
        try {
          const { storeItems } = await import("../actions/storage");
          const { toolTier, TIER } = await import("./capabilities");
          const { SEED_NAMES } = await import("./farm");
          const stored = await indoors(() => storeItems("half", [], [...SEED_NAMES, ...(toolTier("pickaxe") < TIER.iron ? ["raw_iron"] : [])]));
          const n = stored ? [...stored.stored.values()].reduce((a, b) => a + b, 0) : 0;
          if (n > 0) console.log(`Night: put ${n} things away in my chests.`);
        } catch (error) {
          console.log(`Night: putting things away failed: ${(error as Error).message}`);
        }
        // Food from its chests first (cooked, or raw to cook now), review
        try {
          await indoors((await import("./milestones")).foodFromChests);
        } catch (error) {
          console.log(`Night: food from my chests failed: ${(error as Error).message}`);
        }
        await indoors(cookAtNight);
        // Leather from the day's hunts: armour for the slots it has nothing in
        // (best effort: the night goes on whatever happens)
        try {
          await indoors((await import("./leatherArmor")).makeLeatherArmor);
        } catch (error) {
          console.log(`Night: leather armour failed: ${(error as Error).message}`);
        }
        // Indoor work: raw iron smelted in the furnace and made into an iron
        // pickaxe (owner: it stood at home all night doing nothing)
        await indoors(smeltAtNight);
        // The workshop: its furnace loaded with the ores in its chests (owner)
        try {
          await indoors((await import("./workshop")).workshop);
        } catch (error) {
          console.log(`Night: workshop failed: ${(error as Error).message}`);
        }
        // Its mine stairs gone over (owner: a way dug out of them to the
        // grass let creepers into the mine): holes in their walls and roof
        // filled, from inside, safe at night
        try {
          await (await import("./mine")).lookAfterStairs();
        } catch (error) {
          console.log(`Night: looking after my mine stairs failed: ${(error as Error).message}`);
        }
        // The room's walls lit (the ground outside waits for the morning)
        try {
          await (await import("./lighting")).lightUpHome(false);
        } catch (error) {
          console.log(`Night: lighting the room failed: ${(error as Error).message}`);
        }
        // Mine work to do: on through the back door, mining all night (the
        // milestone is proposed as soon as this routine ends)
        // (not after it came back from the mine for bed: it stays, review;
        // nor alone on the server with a bed: then it sleeps every night)
        if (mineWorkTonight() && bedTonight !== (bot.time?.day ?? 0) && !(alone() && hasBed())) {
          const next = nextNightMilestone();
          const inside = next && !UNDERGROUND.has(next.id);
          chatter(inside ? `Night: ${next.title}, in my shelter.` : "Night: carrying on in my mine.", "night");
          const work = inside ? "shelter" : "mine";
          await note(hunt ? `${hunt} Worked on in my ${work}.` : `Went home for the night, then worked on in my ${work}.`);
          return;
        }
        // Wait for the morning in bed: at dusk the bed says "not yet", so it
        // tries again every few seconds until it sleeps
        const { goToBed: sleepInBed, sleepAt } = await import("../commands/Sleep");
        const { findNearestBed } = await import("../actions/placement");
        let lastTry = 0;
        let toldNoBed = false;
        let backIn = false;
        while (stillDark() && !isCommandCancelled()) {
          if (hasBed() && !bot.isSleeping && Date.now() - lastTry > BED_RETRY_MS) {
            lastTry = Date.now();
            // (its own bed is in its house: the one down here for tonight,
            // anywhere in its shelter: from the top of its mine stairs the one
            // in its room was more than 10 off, and it lay awake all night)
            let here = myHouse() ? findNearestBed(NIGHT_BED_RANGE) : null;
            // Its night's work (its stairs gone over) left it down its mine:
            // back into its shelter once, then the bed is looked for again
            // (from step 71 it found none and stood awake all night)
            if (myHouse() && !here && !backIn) {
              backIn = true;
              await (await import("./mine")).upFromTheMine();
              if (!isCommandCancelled()) await enterShelter();
              if (isCommandCancelled()) break;
              here = findNearestBed(NIGHT_BED_RANGE);
            }
            if (here) await sleepAt(here);
            else if (!myHouse()) await sleepInBed({ newBed: false });
            else if (!toldNoBed) {
              toldNoBed = true;
              console.log(`Night: no bed within ${NIGHT_BED_RANGE} of me in my shelter; awake tonight.`);
            }
            if (here && bot.isSleeping) nightPlace = noteNightBed();
          }
          await sleep(2_000);
        }
      } finally {
        setSheltered(false);
      }
      if (isCommandCancelled()) return;
      await note(nightAt(nightPlace));
      await leaveShelter();
    },
  };
}

/**
 * Called when a task ends, on spawn and every few seconds: proposes the night
 * routine or the next milestone when it's free to live its own life.
 */
// A part of the choice between tasks that takes this long is logged (the
// bot froze for seconds between tasks: which part)
const SLOW_PART_MS = 300;
const lapTimer = (): ((what: string) => void) => {
  let last = performance.now();
  return (what) => {
    const now = performance.now();
    if (now - last > SLOW_PART_MS) console.log(`Between tasks: ${what} took ${Math.round(now - last)} ms.`);
    last = now;
  };
};

export async function considerNextStep(): Promise<void> {
  // Offline (the world closed): nothing to start until it's back
  if (!bot.entity || !isOnline() || !autonomyOn() || areChoresMuted()) return;
  // A reconnect may leave the bot on the platform or partway home from the room.
  // Neither place is a starting point for an Overworld errand.
  const e = endgame();
  const expedition = e.strongholdBase?.ready ? expeditionStage(e, dimensionNow()) ??
    (e.endPortalOpened && e.shortcut?.verified && departureEnabled() && returningForArmor() ? "the_end" : null) : null;
  const hauling = endgame().scavenging?.trip;
  if (expedition || endgame().lightingTrip || endgame().baseTrip || (hauling && hauling !== "unload")) {
    const id = expedition ?? (endgame().lightingTrip ? "open_end_portal" : hauling ? "stronghold_scavenge" : "stronghold_base");
    if ((id === "the_end" || id === "dragon") && !departureEnabled()) return;
    const stage = MILESTONES.find(m => m.id === id);
    if (!busyWith(Bucket.Self) && stage && !stage.done() && !isBlocked(id)) {
      if (id === "end_shelter" && !endgame().endVisited) {
        const { noteEndgame } = await import("./endgame/state");
        await noteEndgame({endVisited:Date.now()});
      }
      propose(milestoneTask(stage));
    } else if (!busyWith(Bucket.Self)) (await import("../managers/stuckWatch")).holdPosition();
    return;
  }
  const lap = lapTimer();
  await announce();
  lap("announce");
  clearDoneFailures();
  await rememberPairs();
  noteRest();
  if (bot.isSleeping || healIfHurt()) return;
  const day = bot.time?.day ?? 0;
  const retryDue = nightRetryAt > 0 && Date.now() >= nightRetryAt;
  // A blocked milestone may become ready partway through a routine.
  const running = currentTask();
  if (running?.bucket === Bucket.Self && [PLAN_PREFIX, CHORE_PREFIX].some((prefix) => running.name.startsWith(prefix))) {
    const quest = mainQuest();
    // A mine retry still needs the meals this step is bringing back.
    const step = running.name.startsWith(PLAN_PREFIX) ? getMemory().plan?.steps.find(s => s.status === "running") : undefined;
    const gettingMeals = step && (["hunt", "goFishing", "stockFood"].includes(step.goal) ||
      (step.goal === "reachMilestone" && step.args["milestone"] === "food"));
    const needsMeals = gettingMeals && (quest?.id === "iron" || quest?.id === "diamonds") && !fitForTheMine(bot.health ?? 20, foodPoints()).ok;
    // An expired retry timer alone cannot supply the arrows for a blaze trip.
    const needsArrows = quest?.id === "blaze_rods" && failuresInRow.has(quest.id) && blazeArrowsDue();
    if ((quest && quest.id !== "first_house" && !needsMeals && !needsArrows) || (huntingForPearls() && readyToPatrol())) {
      await cancelRunning("the main quest can continue", false);
      return;
    }
  }
  // A lost connection can drop the night task before its end hook runs.
  // On the platform the hunt or the climb down still lies ahead.
  const onPost = !bot.isSleeping && !busyWith(Bucket.Self) && (await import("./pearlHunt")).onPearlPost();
  const resumeHunt = onPost && stillDark() && bot.health >= PEARL_HEALTH && (await pearlNightDue());
  if (onPost && !resumeHunt) {
    if (Date.now() >= ladderRetryAt && isOnline() && !busyWith(Bucket.Self)) {
      const { leavePearlPost } = await import("./pearlHunt");
      if (propose({ name: "down the pearl post ladder", bucket: Bucket.Upkeep, run: leavePearlPost }))
        ladderRetryAt = Date.now() + NIGHT_RETRY_MS;
    }
    return;
  }
  // A retry wait on the link is too short to start a different expedition.
  if (shortcutDue() && firstHouseBuilt()) {
    if (!busyWith(Bucket.Self) && !isBlocked("stronghold_shortcut")) {
      const link = mainQuest();
      if (link) propose(milestoneTask(link));
    }
    return;
  }
  // Its trips: to the ruined portals (with the early night before it), and
  // the one for ore outside it's on, never both. These, and its gear back
  // after them, cut in on its own work (a new one for ore doesn't: below)
  if (!busyWith(Bucket.Upkeep)) {
    const trip = oreTripOn(autonomyOn) ?? sandTripOn(autonomyOn) ?? obsidianTripTask(portalNext(), !busyWith(Bucket.Self), autonomyOn);
    if (trip) {
      propose(trip);
      return;
    }
  }
  if (busyWith(Bucket.Self)) return;
  await syncLibrary();
  if (!isOnline() || busyWith(Bucket.Self)) return;
  // The same order applies at dusk and at dawn. A patrol is work toward
  // the stronghold while there are too few eyes to start the search.
  let main = mainQuest();
  // A search on cooldown leaves a gap for supplies. A trip to a distant
  // chest can take much longer than the wait and undo the approach.
  if (!resumeHunt && (!main || ["diamonds", "diamond_pickaxe", "diamond_tools", "iron_pickaxe", "iron_tools"].includes(main.id)) &&
      getMemory().endgame?.stronghold && foodPoints() >= STARVING_FOOD &&
      (await import("./endgame/stronghold")).inStrongholdApproach()) {
    const search = MILESTONES.find((m) => m.id === "stronghold");
    const { wornArmor } = await import("../actions/armor");
    if (!isOnline() || busyWith(Bucket.Self) || !autonomyOn() || areChoresMuted()) return;
    const armor = wornArmor();
    if (search && !search.done() && !search.waits?.() && armor.length === 4 &&
        armor.every((piece) => piece.startsWith("diamond_")) && toolTier("sword") >= TIER.iron &&
        bot.inventory.slots.some((item) => item?.name === "shield")) {
      if (isBlocked(search.id)) return;
      main = search;
    }
  }
  // A saved sighting commits the pearl hunt, including the work to get
  // there. A failed trip waits for its retry even if it is dark outside.
  const focused = forestLocated() && endgame().endPortal && !endPortalDone();
  if (focused && !resumeHunt && (dimensionNow() === "the_nether" || (firstHouseBuilt() && (!main || main.tier >= 5)))) {
    if (isAnyReflexActive()) return;
    if (missingPearls() || dimensionNow() === "the_nether") {
      if (!isBlocked("warped_forest")) propose(milestoneTask({
        id: "warped_forest", title: "hunting endermen in the warped forest", tier: 5,
        done: () => !missingPearls() && dimensionNow() === "overworld",
        achieve: async () => (await import("./endgame/netherTunnels")).findWarpedForest(),
      }));
    } else {
      const eyes = MILESTONES.find(m => m.id === "ender_eyes")!;
      const stage = eyes.done() ? MILESTONES.find(m => m.id === "open_end_portal")! : eyes;
      if (!isBlocked(stage.id)) propose(milestoneTask(stage));
    }
    return;
  }
  if (main && !resumeHunt) {
    const trip = needsIronTrip(main.id) ? newOreTrip(autonomyOn) : null;
    propose(trip ?? milestoneTask(main));
    return;
  }
  if (!resumeHunt && huntingForPearls() && readyToPatrol()) {
    // A covered search is a way to get pearls, never a prerequisite for
    // opening the End. A sighting still needs a covered way to it.
    const surveyed = () => forestLocated();
    // Allow time to change gear twice and walk the branch in both directions.
    const time = bot.time?.timeOfDay;
    if (time != null && daylightFor(time, 7_000) && endgame().shortcut?.verified && firstHouseBuilt() && !surveyed() && !isBlocked("warped_forest")) {
      if (!isAnyReflexActive()) propose(milestoneTask({
        id: "warped_forest", title: "looking for a warped forest", tier: 5, done: surveyed,
        achieve: async () => (await import("./endgame/netherTunnels")).findWarpedForest(),
      }));
      return;
    }
    // Starting mid-fight can fail the meal before healing and cost a minute of hunting.
    if (!isAnyReflexActive() && Date.now() >= patrolRetryAt) propose(patrolTask());
    return;
  }
  if ((isNight() || retryDue || resumeHunt) && !bot.isSleeping && !busyWith(Bucket.Self)) {
    if (propose(nightTask())) {
      nightOf = day;
      nightRetryAt = 0;
    }
    return;
  }
  // Plan and tend to the settlement only while the main quest has to wait.
  await planAtDusk();
  await lookAtChores();
  if (!isOnline() || busyWith(Bucket.Self)) return;
  const other = nextMilestone(MILESTONES, isBlocked);
  if (other && !other.idle) {
    propose(milestoneTask(other));
    return;
  }
  // Its fighting gear lost (a death) is made again before its house's next
  // shift: without it its nights go on without a shield or its armour
  const lost = !isNight() && buildingFirst() ? gearToRemake() : null;
  if (lost) {
    propose(milestoneTask(lost));
    return;
  }
  // A queued harvest would start before the next check of the main quest.
  const farm = await (await import("./foodWatch")).farmTask();
  if (!isOnline() || !autonomyOn() || areChoresMuted() || busyWith(Bucket.Self)) return;
  if (farm) {
    propose(farm);
    return;
  }
  // Boats taken out of storage over the limit cannot go back in. Finish
  // the interrupted cleanup before packing for a new job.
  if (daylight() && Date.now() >= nextBoatCleanupAt) {
    const { surplusBoatsAtHome, throwSurplusOutside } = await import("./chestCare");
    if (!isOnline() || busyWith(Bucket.Self)) return;
    if (surplusBoatsAtHome(nearHome()).length > 0) {
      nextBoatCleanupAt = Date.now() + STORE_GAP_MS;
      propose({
        name: `${CHORE_PREFIX}taking spare boats outside`,
        bucket: Bucket.Self,
        run: async () => {
          if (daylight()) await throwSurplusOutside(surplusBoatsAtHome(nearHome()));
        },
      });
      return;
    }
  }
  // During a break in the quest, continue the house before other chores.
  if ((buildingFirst() || (houseNeedsNoTurn() && !busyWith(Bucket.Self))) && buildingProposed()) return;
  // Between tasks: what's lying about picked up first (owner: it cut trees,
  // made a field and went home leaving logs, saplings and sticks behind)
  if (Date.now() >= nextPickupAt && (await import("../actions/pickup")).dropsLyingNear(PICKUP_RADIUS) > 0) {
    nextPickupAt = Date.now() + PICKUP_GAP_MS; // a drop it can't reach never holds its day up
    propose(pickupTask());
    return;
  }
  // A furnace it loaded and left is done: emptied now, its task over (owner:
  // "load the furnace, go do another action, and after it is finished check
  // the furnace")
  if ((await import("../actions/furnaces")).ovenToCheck()) {
    propose(ovenTask());
    return;
  }
  // At home between tasks: half of what it gathered in its chests (owner: it
  // came home with logs and more and kept it all on it)
  if (Date.now() >= nextStoreAt && nearHome() && (await import("../actions/storage")).toStoreNow("half", await keepOnMe()) >= STORE_AT_LEAST) {
    nextStoreAt = Date.now() + STORE_GAP_MS;
    propose(storeTask());
    return;
  }
  // Bad Omen, and a cow close by
  const milk = basicsFine() ? milkTask() : null;
  lap("checks up to milk");
  if (milk) {
    propose(milk);
    return;
  }
  if (await pensProposed()) return;
  if (await sideQuestProposed()) return;
  if (other) {
    propose(milestoneTask(other));
    return;
  }
  // Nothing of the main quest to do now: the day plan's next step
  await planStepProposed();
  lap("plan step");
}

// Its animal pens have a turn of their own, this often: animals breed only
// while tended, and as one more chore they'd wait weeks
const PENS_EVERY = 2;
let pensSaidOn = -1;

/** Its pens' turn (skills/pens): building, leading, breeding or culling. True when it took one. */
async function pensProposed(): Promise<boolean> {
  if (gameDay() - (getMemory().penDay ?? -Infinity) < PENS_EVERY || !basicsFine() || !daylight()) return false;
  const pens = await import("./pens");
  if (!pens.pensDue()) {
    if (pensSaidOn !== gameDay()) console.log(`Pens: nothing to do (${pens.pensIdle()}).`);
    pensSaidOn = gameDay();
    return false;
  }
  // (its turn is used when it starts, not when proposed: another task may get in first)
  const run = async (): ReturnType<typeof pens.tendPens> => {
    await updateMemory({ penDay: gameDay() });
    return pens.tendPens();
  };
  propose({ name: "tending my animal pens", bucket: Bucket.Self, maxMs: 15 * 60_000, run });
  return true;
}

/** A side quest: saplings, a chore that waited, a house's work, a trip for sand or ore. True when one was proposed. */
async function sideQuestProposed(): Promise<boolean> {
  // Its animals first: they were asked for, and breed only while tended
  const planting = basicsFine() ? plantingTask(autonomyOn) : null;
  if (planting) {
    propose(planting);
    return true;
  }
  // (a house before the chores: with one nearly always due, no house ever got
  // the turn; after its turn the next is a chore's: buildingProposed)
  if (buildingProposed()) return true;
  if (await choreProposed()) return true;
  if (busyWith(Bucket.Upkeep) || houseBegun() || portalTripFirst(portalNext())) return false;
  const trip = newSandTrip(autonomyOn) ?? newOreTrip(autonomyOn);
  if (!trip) return false;
  propose(trip);
  return true;
}

// Its fighting gear, in the order it's made again once lost
const FIGHTING_GEAR = ["shield", "iron_sword", "iron_armor", "diamond_sword", "diamond_chestplate", "diamond_armor"];

/**
 * The first of its fighting gear it had and has lost; with what it takes lost
 * too (its iron pickaxe, for all of it), that first. Null with none it can make.
 */
function gearToRemake(): Milestone | null {
  const reached = reachedAt();
  const find = (id: string): Milestone | undefined => MILESTONES.find((m) => m.id === id);
  const next = (m: Milestone): Milestone | null => {
    if (!reached[m.id] || isBlocked(m.id) || !milestoneHere(m) || m.waits?.()) return null;
    const lost = (m.requires ?? []).map(find).find((r) => !r?.done());
    if (!lost) return m;
    return next(lost);
  };
  for (const id of FIGHTING_GEAR) {
    const m = find(id);
    const todo = m && !m.done() ? next(m) : null;
    if (todo) return todo;
  }
  return null;
}

/** True when its Nether portal is what comes next. */
function portalNext(): boolean {
  const portal = MILESTONES.find((m) => m.id === "nether_portal");
  if (!portal || portal.done()) return false;
  return (portal.requires ?? []).every((id) => MILESTONES.find((m) => m.id === id)?.done()) && heldBy(portal).length === 0;
}

/** Too hurt to go on with its work: home to heal first. True when it's off to. */
function healIfHurt(): boolean {
  if (!healingDue() || !autonomyOn() || areChoresMuted() || busyWith(Bucket.Role) || pendingTasks().some((t) => t.name === HEALING)) return false;
  propose(healTask());
  return true;
}
// (at the hit that does it: the next one may be a second away)
on("bot:damaged", () => void healIfHurt());

// How far round it looks for drops between tasks, and how often at most
const PICKUP_RADIUS = 16;
const PICKUP_GAP_MS = 30_000;
let nextPickupAt = 0;

/** Picking up the drops lying about, between its tasks (its own life, bucket 5). */
function pickupTask(): TaskSpec {
  return {
    name: "picking up what's lying about",
    bucket: Bucket.Self,
    run: async () => {
      const { collectDrops } = await import("../actions/pickup");
      await collectDrops(PICKUP_RADIUS, { onlyVisible: true });
    },
  };
}

/** Taking the done food out of the furnaces it left cooking (its own life, bucket 5). */
function ovenTask(): TaskSpec {
  return {
    name: "checking the furnace I left cooking",
    bucket: Bucket.Self,
    run: async () => {
      await (await import("../actions/furnaces")).collectFromOvens();
    },
  };
}

// Putting things away when it's at home: at least this many, at most this often
const STORE_AT_LEAST = 8;
const STORE_GAP_MS = 2 * 60_000;
let nextStoreAt = 0;
let nextBoatCleanupAt = 0;

/** In or right by its shelter's room. */
function nearHome(): boolean {
  const home = shelter();
  return home !== null && !!bot.entity && bot.entity.position.distanceTo(new Vec3(home.x, home.y, home.z)) <= 8;
}

/** What stays on it when putting things away: seeds for its fields, raw iron before its iron pickaxe. */
async function keepOnMe(): Promise<string[]> {
  const { SEED_NAMES } = await import("./farm");
  return [...SEED_NAMES, ...(toolTier("pickaxe") < TIER.iron ? ["raw_iron"] : [])];
}

/** Putting half of what it gathered in its chests, at home (its own life, bucket 5). */
function storeTask(): TaskSpec {
  return {
    name: "putting things away at home",
    bucket: Bucket.Self,
    run: async () => {
      const { storeItems } = await import("../actions/storage");
      const stored = await storeItems("half", [], await keepOnMe());
      const n = stored ? [...stored.stored.values()].reduce((a, b) => a + b, 0) : 0;
      if (n > 0) console.log(`Home: put ${n} things away in my chests.`);
    },
  };
}

/** Plan steps that make sense at night: under ground, like its night milestones. */
const nightStep = (goal: string, args: Record<string, unknown>): boolean =>
  worksInTheMine(goal) || (goal === "reachMilestone" && UNDERGROUND.has(String(args["milestone"])));

// A shift on its house after another; once one gets nothing done, in turns
// with the plan's steps
let builtLast = false;

// A house's steps before its first layer: its place, its materials, its drawing
const HOUSE_STEP = /(place for (a|my) house|for my house)$/;

/** Proposes a shift on its house when it's its turn. */
function buildingProposed(): boolean {
  if (busyWith(Bucket.Self)) return true;
  // (a house's own steps before its first layer follow one another; its odd jobs take turns with the rest)
  const next = builtLast && !buildingFirst() && !houseNeedsNoTurn() ? null : buildingTask(autonomyOn);
  const task = next && builtLast && !buildingFirst() && !HOUSE_STEP.test(next.name) ? null : next;
  // (going back to its bed is no work on a house: counted as one, it used up the morning's turn before a long
  // step of its plan, every day it had slept in its shelter, and no new house was ever looked for)
  builtLast = task !== null && !task.name.startsWith(`${BUILD_PREFIX}moving into `);
  if (task) propose(task);
  return task !== null;
}

/** True for a plan step that waits for what's in its furnaces. */
const inFurnaces = (step: { goal: string; args: Record<string, unknown> }): boolean => heldForFurnace(failureKey(step.goal, step.args));

/** Proposes the chore whose turn it is. True when one was (or something else got in first). */
async function choreProposed(): Promise<boolean> {
  if (busyWith(Bucket.Self)) return true;
  // (a side quest's turn: the plan doesn't hold it back)
  const task = choreTurn(true, autonomyOn);
  if (task) propose(task);
  return task !== null;
}

/**
 * The day plan's part in choosing what's next: plans at dusk (once a game
 * day) and when it has no steps left, and proposes the next step. True when
 * it proposed one.
 */
async function planStepProposed(): Promise<boolean> {
  const { planningOn, planDay, thinkingItOver } = await import("../planner/planner");
  if (!planningOn(autonomyOn())) return false;
  // Something just failed, or its plan ran out, and the model is thinking
  // it over (seconds): nothing new of its own until the answer, like a
  // player who stops to think (otherwise the next job, or the fallback
  // milestone, started and the new plan waited behind it)
  if (thinkingItOver()) return true;
  const { nextStep } = await import("../planner/plan");
  const { planStepTask } = await import("../planner/runner");
  // What waits for its furnaces is passed over: the plan goes on with the
  // steps after it, and with none, the rest of its life goes on
  const next = nextStep(undefined, inFurnaces);
  if (!next && nextStep()) return false;
  if (!next) {
    void planDay("idle");
    // The call started just now (planDay sets it before its first wait):
    // the fallback milestone below must not start in this same pass (game
    // test: "milestone: diamonds" started 0.1 s after "planning the day
    // (idle)", and the new plan sat behind it). A guard said no: the fallback
    return thinkingItOver();
  }
  // A step that waits for the morning doesn't hold the night up: the night
  // milestones go on meanwhile (game test: the plan's "resting at home" step
  // waited all night; it said "carrying on in my mine" and only replanted
  // and tidied till dawn)
  if (!stepAllowedNow(next.step)) return false;
  // Nor does a step that waits for its mine to be put right (it stopped
  // there minutes ago): the plan waits behind it, the rest of its life goes on
  if (heldForMine(failureKey(next.step.goal, next.step.args))) return false;
  const task = planStepTask(next.planId, next.index);
  if (!task) return false;
  propose(task);
  return true;
}

/** Dusk: plan tomorrow, once per game day, whatever it's doing. */
async function planAtDusk(): Promise<void> {
  const { planningOn, planDay, duskNow, skipDusk, sharePlanIfQuiet } = await import("../planner/planner");
  if (!planningOn(autonomyOn())) return;
  // Asked for all through dusk until a call really starts (planDay marks the
  // day then): a plan in flight must not cost the day its dusk plan, and the
  // weekly lessons with it
  const dusk = duskNow();
  if (dusk === "plan") {
    void planDay("dusk");
    return; // the plan about to be replaced isn't told first
  }
  // The plan it has is fresh, or tomorrow's already: no second one (the
  // lessons are still looked at)
  if (dusk === "skip") skipDusk();
  sharePlanIfQuiet(); // online but quiet: the plan is told once
}

// At night a plan step runs only under ground, and only once it's home (the
// night routine ran), like its night milestones; resumed steps are checked too
// (a step that needs daylight, fishing, waits for the day whatever else)
setStepGate((step) => (!needsDaylight(step.goal) || daylight()) && (!isNight() || (nightStep(step.goal, step.args) && nightOf === (bot.time?.day ?? 0))));
// A short plan is never topped up with a milestone set aside after a failure
setMilestoneAside((id) => isBlocked(id));

/** Milestones done in the mine or inside the shelter (smelting, the iron pickaxe), where night doesn't matter. */
// Worked on at night: in its mine, or at home (crafting, smelting: the iron
// for a shield or a bucket comes from the mine). Game test: the shield and
// the bucket were missing here, so the night after its iron pickaxe it had
// "no mine work" and stood by a bed it couldn't use (monsters outside) all night
const UNDERGROUND = new Set(["mine", "coal", "torches", "iron", "iron_pickaxe", "iron_sword", "shield", "iron_spares", "bucket", "iron_armor", "iron_tools", "paved_stairs", "diamonds", "diamond_pickaxe", "diamond_spares", "diamond_sword", "diamond_tools", "diamond_chestplate", "diamond_armor", "obsidian", ...ENDGAME_NIGHT_OK]);

/** True when a milestone is worked on at night (under ground or at home). */
export const worksAtNight = (id: string): boolean => UNDERGROUND.has(id) || (INDOORS[id]?.() ?? false);

/** Mine work it could do now (the next milestone is one underground). */
/**
 * The next milestone it can work on at night: the first open one of those
 * (in its mine or at home); daytime work (lighting the ground round its
 * home, food) waits for the morning without holding the night up.
 */
// Work inside its shelter, fine at night too: furnishing it (owner: at night
// it stood in its shelter doing nothing; "I expected mining", and the mine
// waits for the furnished shelter)
// Stone tools too, from what it carries (game test: none yet at dusk, so no
// furnishing either, and it stood in its room all night)
const INDOORS: Record<string, () => boolean> = { chests: () => true, stone_tools: stoneToolsFromBag };

function nextNightMilestone(): Milestone | null {
  return nextMilestone(MILESTONES, isBlocked, (m) => milestoneHere(m) && (UNDERGROUND.has(m.id) || (INDOORS[m.id]?.() ?? false)));
}

function mineWorkTonight(): boolean {
  return nextNightMilestone() !== null;
}

/** The milestones, for "what's your progress?". */
export function progressReport(): string {
  const tier1 = MILESTONES.filter((m) => m.tier === 1);
  const done = tier1.filter((m) => m.done());
  const left = tier1.filter((m) => !m.done());
  const state = autonomyOn() ? "I'm living my own life" : "I'm waiting for your orders (say \"go live your life\" to let me live my own)";
  if (left.length === 0) {
    const tier2 = MILESTONES.filter((m) => m.tier === 2);
    const left2 = tier2.filter((m) => !m.done());
    const mine = left2.length === 0 ? "My mine is done too (coal and iron)" : `Now my mine: still to do ${left2.map((m) => m.title).join(", ")}`;
    return `My first day is done. ${mine}. ${state}.`;
  }
  return `First day: ${done.length} of ${tier1.length} done${done.length ? ` (${done.map((m) => m.title).join(", ")})` : ""}; still to do: ${left.map((m) => m.title).join(", ")}. ${state}.`;
}

/** A new connection: blocked milestones get another chance. */
export function resetCurriculum(): void {
  setStepRule("pearl", null);
  ladderRetryAt = 0;
  patrolRetryAt = 0;
  nextBoatCleanupAt = 0;
  resetChoreLooks();
  resetGrove();
  resetBuilding();
  builtLast = false;
  for (const look of looks) clearTimeout(look);
  looks.clear();
  blockedUntil.clear();
  failuresInRow.clear();
  ownLifeFrom = 0;
  if (greetingTimer) clearTimeout(greetingTimer);
  greetingTimer = null;
}

// A task ending is a good moment to look at what's next. A milestone given up
// as stuck or too long is set aside for a while, like one that failed.
// A milestone that ran its full time while bringing things in (a mining trip
// with ore coming up) isn't a failure: it goes again at once (review: coal
// and iron trips were cut at 15 minutes and set aside like failures)
const itemsAtStart = new Map<string, number>();
const itemsNow = (): number => bot.inventory?.items().reduce((n, i) => n + i.count, 0) ?? 0;
onTaskStart((task) => {
  if (task.name.startsWith(MILESTONE_PREFIX)) itemsAtStart.set(task.name, itemsNow());
});
// Its looks at what's next still to come (a new connection drops them)
const looks = new Set<ReturnType<typeof setTimeout>>();
onTaskEnd((task, outcome) => {
  const why = String(task.signal.reason ?? "");
  // A disconnect drops the task. Choose again after spawn if it's still night.
  if (task.name === NIGHT_NAME && why === "disconnected") nightOf = -1;
  const gained = itemsNow() - (itemsAtStart.get(task.name) ?? itemsNow());
  itemsAtStart.delete(task.name);
  if (outcome === "cancelled" && task.name.startsWith(MILESTONE_PREFIX) && isGivenUp(why)) {
    const m = MILESTONES.find((x) => `${MILESTONE_PREFIX}${x.title}` === task.name);
    if (m && why === "took too long" && UNDERGROUND.has(m.id) && gained > 0) console.log(`${m.title}: the time ran out with ${gained} things brought in; going on.`);
    else if (m) setAside(m.id);
  }
  const look = setTimeout(() => {
    looks.delete(look);
    void considerNextStep();
  }, 1_000);
  looks.add(look);
});

// The owner's own orders get a fresh start: a source that failed during its
// own life (no sheep found) shouldn't block "make me a bed"
onTaskStart((task) => {
  if (task.bucket === Bucket.Owner) clearDemotions();
});
