// Path: src/planner/runner.ts
// Runs the day plan (Phase 7) in bucket B5, one step at a time: each step is
// checked again when it starts (a plan made at dusk can be stale by noon),
// its outcome goes in the diary, and a failure asks for a new plan at once,
// with its exact reason (planner/failures), so the model decides what to do
// about it. Owner commands and reflexes cut in as usual; a step cut off goes on
// later. A step belongs to one plan: once that plan is replaced it is never
// run or marked again. Without a plan step the curriculum's next milestone
// is the fallback.

import { bot } from "../core/body";
import { Bucket, LOST, type TaskSpec } from "../core/arbiter";
import { currentSignal, isCommandCancelled, progressOf } from "../core/commandContext";
import { on } from "../core/events";
import { describeFailure, isMineTrouble, type ActionResult } from "../core/result";
import { storedOwn } from "../actions/storage";
import { carried } from "../skills/capabilities";
import { note } from "./diary";
import { heldForObstacle, obstacleWait, failureKey, goesOn, isWait, noteDone, noteFailure, noteProgress, waitsForFurnace, waitsForMine } from "./failures";
import { goalNamed, policy, worksInTheMine } from "./goals";
import { PLAN_PREFIX, stepAllowedNow } from "./names";
import { currentPlan, currentPlanId, markDoneIfNext, markStep, stepStatusAfter } from "./plan";
import { LONG_TRIPS, LONG_TRIP_MAX_MS } from "../skills/endgame/milestones";

// A give-up by the stuck watcher this recent is this step's
const GIVE_UP_FRESH_MS = 30_000;

/** True when a failed result was a wait (hurt, too hungry, refused outside working time), as things stand now. */
async function waitNotFailure(reason: string): Promise<boolean> {
  const { bot } = await import("../core/body");
  const { foodPoints } = await import("../skills/capabilities");
  const { fitForTheMine } = await import("../skills/mine");
  const { workingTime } = await import("../core/daylight");
  return isWait({ reason, unfit: !fitForTheMine(bot.health ?? 20, foodPoints()).ok, workingTime: workingTime() });
}

/** Why a step cut off as stuck stopped: where it stood and where it was going, when the watcher said. */
async function stuckReason(): Promise<string> {
  const { lastGiveUp, describeGiveUp } = await import("../managers/stuckWatch");
  const g = lastGiveUp();
  return g && Date.now() - g.at < GIVE_UP_FRESH_MS ? describeGiveUp(g) : "stuck";
}

// Long goals (a milestone, a mining trip) get as long as a milestone task
const STEP_MAX_MS = 15 * 60_000;

let registered = false;
let autonomyCheck: () => boolean = () => false;
let planAgain: (why: "blocked" | "death") => void = () => {};

/** The task for step `index` of plan `planId`; null when that plan or step is gone. */
export function planStepTask(planId: number, index: number): TaskSpec | null {
  const plan = currentPlan();
  const step = plan?.steps[index];
  const goal = step ? goalNamed(step.goal) : undefined;
  if (!plan || step?.status !== "pending" || !goal || currentPlanId() !== planId) return null;
  const what = goal.describe(step.args);
  const key = failureKey(step.goal, step.args);
  return {
    name: `${PLAN_PREFIX}${what}`,
    bucket: Bucket.Self,
    maxMs: step.goal === "reachMilestone" && LONG_TRIPS.has(String(step.args["milestone"])) ? LONG_TRIP_MAX_MS : STEP_MAX_MS,
    run: async () => {
      if (currentPlanId() !== planId) return; // replaced while it waited
      if (heldForObstacle(key)) return;
      const allowed = policy(step.goal, step.args);
      const can = allowed.ok ? goal.feasible(step.args) : allowed;
      if (!can.ok) {
        await markStep(planId, index, "skipped", can.why);
        await note(`Skipped ${what} from my plan: ${can.why}.`);
        return;
      }
      await markStep(planId, index, "running");
      let result: ActionResult | null = null;
      let threw = false;
      let stock = "";
      try {
        // Anything but mine work starts out of its mine by its own stairs
        const mineWork = worksInTheMine(step.goal) || (step.goal === "reachMilestone" && (await import("../skills/curriculum")).worksAtNight(String(step.args["milestone"])));
        if (!mineWork) await (await import("../skills/mine")).upFromTheMine();
        // Ready right here (animals known, water in reach, fit for the mine)?
        // If not, skipped with why: no failure, no new plan
        const ready = goal.ready?.(step.args) ?? { ok: true as const };
        if (!ready.ok && !isCommandCancelled()) {
          await markStep(planId, index, "skipped", ready.why);
          await note(`Skipped ${what} from my plan: ${ready.why}.`);
          return;
        }
        // Even craft can finish from stock. Count the mine's substitutes
        // only for mining targets.
        const mining = step.goal === "mineFor";
        const item = mining || step.goal === "collect" || step.goal === "craft" ? String(step.args["item"]) : null;
        const mine = mining ? await import("../skills/mine") : null;
        const names = mine && item === "coal" ? mine.COAL.counts : mine && item === "raw_iron" ? mine.IRON.counts : item ? [item] : [];
        const supplies = () => ({
          bag: names.reduce((n, name) => n + carried(name), 0),
          stored: names.reduce((n, name) => n + storedOwn(name), 0),
        });
        const before = item ? supplies() : null;
        result = await goal.run(step.args);
        if (result.ok && before) {
          const { bag, stored } = supplies();
          if (names.length > 1) stock = ` Counting ${names.map((name) => name.replace(/_/g, " ")).join(" and ")} together.`;
          stock += ` In my bag from ${before.bag} to ${bag}, in my known chests from ${before.stored} to ${stored}.`;
          if (mining && before.bag >= Number(step.args["count"])) stock += " I already carried enough. No mining trip.";
          else if (step.goal === "craft" && before.bag >= Number(step.args["count"])) stock += " I already carried enough.";
          else if (bag > before.bag && bag - before.bag === before.stored - stored)
            stock += " The increase in my bag matches the withdrawal from storage. My total stayed the same.";
        }
      } catch (error) {
        threw = true;
        console.error(`Plan step "${what}" went wrong:`, error);
      }
      const cancelled = isCommandCancelled();
      const signal = currentSignal();
      const reason = String(signal?.reason ?? "");
      const obstacle = !threw && !cancelled && result && obstacleWait(key, result);
      if (obstacle) {
        await markStep(planId, index, "pending");
        await note(`Blocked on ${what}: ${obstacle}`);
        return;
      }
      // Part of what it went for (a mining trip that came back with some):
      // the step stays and runs again for the rest, a few times in a row
      const partial = !threw && !cancelled && goesOn(key, result);
      // Its mine isn't fit to work in (stairs not whole, a room open to a
      // cave): nothing against this step, which stays and waits a few
      // minutes for the mine. Marked failed, every mining step behind it
      // stopped the same way in the same seconds and the day's plan was gone
      const forMine = !threw && !cancelled && waitsForMine(key, result);
      // What it takes is in its furnaces: the step stays, the plan goes on
      // with what comes after it, and it's on again when that's done
      const forFurnace = !threw && !cancelled && waitsForFurnace(key, result);
      let status = stepStatusAfter({ threw, cancelled, reason, ok: result?.ok ?? false, partial: partial || forFurnace, forMine });
      // Night can cut in during the last pickup. Keep the work even when
      // there is no immediate resume and the morning picks the step again.
      let remaining: number | undefined;
      if (cancelled && status === "pending" && step.goal === "gatherWood" && signal) {
        const left = Number(step.args["count"]) - progressOf(signal);
        if (left <= 0) status = "done";
        else remaining = left;
      }
      // The exact reason, for the diary and for the model: the typed reason
      // with its detail, or where it got stuck
      const why = threw ? "something went wrong (an error in my code, see the log)" : cancelled ? (reason === "stuck" ? await stuckReason() : reason) : result && !result.ok ? describeFailure(result) : "";
      // A successful search can end before the first step. Record where
      // the bot saw the animals from while it is still there.
      const lookout = step.goal === "explore" && status === "done" ? bot.entity?.position.floored() : null;
      await markStep(planId, index, status, status === "failed" ? why : undefined, remaining);
      // A new plan came while it worked (its own plans let the running step
      // finish): the work is real, so it goes in the diary and a failure is
      // remembered for the next plan, but nothing is asked of the model now
      const replaced = currentPlanId() !== planId;
      if (partial && result && !result.ok) {
        noteProgress();
        await note(`Part done of ${what}: ${result.detail}; on with it.`);
      }
      if (forFurnace && result && !result.ok) {
        noteProgress();
        console.log(`Plan: ${what} waits for my furnaces (${result.detail}); on with the rest meanwhile.`);
      }
      if (forMine) {
        // Written down for the next plan (a wait, not counted against the
        // job), and the model is asked: it can mend the mine first or work
        // above ground meanwhile
        const waits = noteFailure("plan step", key, what, why, true);
        await note(`Couldn't do ${what} yet: ${why} (at ${waits.where}); I'll try again in a few minutes.`);
        if (!replaced) planAgain("blocked");
      }
      if (status === "done") {
        noteDone(key);
        noteProgress();
        const sighting = lookout ? ` I saw ${step.args["lookFor"] === "sheep" ? "sheep" : "animals"} from ${lookout}.` : "";
        await note(`Done from my ${replaced ? "earlier " : ""}plan: ${what}.${sighting}${stock}`);
        // The newer plan was made while this ran, so it may start with this
        // very step: done already, not run a second time
        if (replaced) await markDoneIfNext(step.goal, step.args);
      }
      if (status === "failed") {
        // A wait (hurt, hungry, refused at night) is no failure of the job:
        // written down for the next plan, the plan goes on with its next
        // step. A real failure is thought over at once (the planner waits
        // longer each time in a row that nothing got done); its own life
        // waits for the answer
        const wait = !threw && !cancelled && result !== null && !result.ok && (await waitNotFailure(result.reason));
        // Counted against the job, and against what it came short of (the
        // result says, else what the goal is there to get)
        // (its mine not being ready, or getting lost off it, says nothing about the item)
        const notTheItem = (result && !result.ok && isMineTrouble(result)) || (cancelled && reason === LOST);
        const need = notTheItem ? undefined : (result && !result.ok ? result.item : undefined) ?? goal.gets?.(step.args);
        const failed = noteFailure("plan step", key, what, why, wait, need);
        // The diary keeps the place too (its weekly lessons are written from
        // the diary: with no place in it there was nothing to learn)
        await note(`${cancelled ? "Gave up on" : "Couldn't do"} ${what}: ${why}${/stuck at /.test(why) ? "" : ` (at ${failed.where})`}.`);
        if (!wait && !replaced) planAgain("blocked");
      }
    },
    // After a cut-in: on with it, if it's still the plan, still wanted and allowed now (night)
    resume: () => (autonomyCheck() && currentPlanId() === planId && stepAllowedNow(step) ? planStepTask(planId, index) : null),
  };
}

// The server has sent its bag this long after it's back
const BAG_MS = 2_000;

/**
 * Wires the runner's triggers once: a death asks for a new plan; `again`
 * makes one (the planner), `autonomy` says whether it lives its own life.
 */
export function registerPlanRunner(autonomy: () => boolean, again: (why: "blocked" | "death") => void): void {
  autonomyCheck = autonomy;
  planAgain = again;
  if (registered) return;
  registered = true;
  // Once it's back, and the server has sent its bag as it is now: before
  // that it still holds what it has just lost
  let died = false;
  on("bot:died", () => void (died = true));
  on("bot:spawned", () => {
    if (!died) return;
    died = false;
    setTimeout(() => {
      if (bot.entity && bot.health > 0 && autonomyCheck()) planAgain("death");
    }, BAG_MS);
  });
}

export { PLAN_PREFIX };
