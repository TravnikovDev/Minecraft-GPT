// Failure advice and longer memory: what failed today is kept with its exact
// reason and count for the planner, a new plan after a failure comes at once
// and then less and less often while nothing gets done, a job that failed
// three times is off the plan for the day, and the weekly lessons are due
// and tidied as the rules say. No test calls the model (tests/setup.ts).
import { beforeEach, expect, test } from "bun:test";
import { useFakeBot } from "./fakeBody";
const ROOT = `${import.meta.dir}/..`;
useFakeBot({});
const { withFailure, blockedGapMs, failureLine, failureKey, isWait, noteFailure, failedToday, failuresToday, takeFreshFailure, noteBlockedPlan, noteProgress, nextBlockedGapMs, resetFailures, MAX_SAME_FAILURES } = await import(`${ROOT}/src/planner/failures.ts`);
const { planningAllowance, planningSpent, PLAN_SHARE } = await import(`${ROOT}/src/planner/cost.ts`);
const { setMilestoneAside } = await import(`${ROOT}/src/planner/names.ts`);
const { lessonsDue, cleanLessons, MAX_LESSONS, LESSONS_EVERY_DAYS, FIRST_LESSONS_AFTER_DAYS, LessonsSchema } = await import(`${ROOT}/src/planner/lessons.ts`);
const { validateSteps, savePlan, currentPlan, markDoneIfNext } = await import(`${ROOT}/src/planner/plan.ts`);
const { hourlyRoom, PLANS_PER_HOUR, stopsRunningStep, repeatsNarrative } = await import(`${ROOT}/src/planner/planner.ts`);
const { describeGiveUp } = await import(`${ROOT}/src/managers/stuckWatch.ts`);
const { GOALS, goalNamed, worksInTheMine, needsDaylight, deepOreBehind } = await import(`${ROOT}/src/planner/goals.ts`);
const { zodResponsesFunction } = await import("openai/helpers/zod");

beforeEach(() => {
  resetFailures();
  setMilestoneAside(() => false);
});

const failure = (what: string, reason: string, at = 0, wait = false) => ({ key: what, kind: "plan step" as const, what, reason, where: "1, 64, 2", time: "morning", at, wait });

test("the same job failing again is counted, with its newest reason, and moves to the end", () => {
  let list = withFailure([], failure("mining for 10 raw iron", "no path"));
  list = withFailure(list, failure("stocking food", "found no animals"));
  list = withFailure(list, failure("mining for 10 raw iron", "stuck at 3, 40, 9", 5));
  expect(list.map((f: any) => [f.what, f.times, f.reason])).toEqual([
    ["stocking food", 1, "found no animals"],
    ["mining for 10 raw iron", 2, "stuck at 3, 40, 9"],
  ]);
});

test("a job is known by its goal and what it's for, never its count or wording", () => {
  expect(failureKey("mineFor", { item: "raw_iron", count: 10 })).toBe("mineFor:raw_iron");
  expect(failureKey("mineFor", { item: "raw_iron", count: 8 })).toBe("mineFor:raw_iron");
  expect(failureKey("reachMilestone", { milestone: "iron" })).toBe("reachMilestone:iron");
  expect(failureKey("hunt", { animal: "cow", count: 3 })).toBe("hunt:cow");
  expect(failureKey("stockFood", {})).toBe("stockFood");
  expect(failureKey("gatherWood", { count: 16 })).toBe("gatherWood");
});

test("a wait (hurt, hungry, refused at night) is written down but is no strike against the job", () => {
  expect(isWait({ reason: "refused", unfit: false, workingTime: false })).toBe(true); // "the trees wait for the morning"
  expect(isWait({ reason: "refused", unfit: false, workingTime: true })).toBe(false); // the server said no, by day: a real failure
  expect(isWait({ reason: "unreachable", unfit: true, workingTime: true })).toBe(true); // hurt: whatever it says
  expect(isWait({ reason: "unreachable", unfit: false, workingTime: true })).toBe(false);
  for (let i = 0; i < 5; i++) noteFailure("plan step", "mineFor:raw_iron", "mining for 10 raw iron", "I'm hurt (health 6 of 20); healing before I go down the mine", true);
  expect(failedToday("mineFor:raw_iron").times).toBe(0);
  expect(failuresToday()[0].times).toBe(5);
  expect(failureLine(failuresToday()[0])).toContain("a wait, not a failure of the job");
});

test("a failure reads as one line: what, the exact reason, where, when, how often", () => {
  const line = failureLine({ ...failure("mining for 10 raw iron", "I can't find a way there (no path)", 0), times: 2, strikes: 2 }, 3 * 60_000);
  expect(line).toBe('plan step "mining for 10 raw iron": I can\'t find a way there (no path) (at 1, 64, 2, in the morning, 3 min ago; failed 2 times today)');
  expect(failureLine({ ...failure("stocking food", "found no animals", 1000), times: 1, strikes: 1 }, 1000)).toContain("just now)");
});

test("a new plan after a failure: at once, then 1, 2, 4... up to 15 minutes while nothing gets done", () => {
  expect([0, 1, 2, 3, 4, 5, 9].map((n) => blockedGapMs(n) / 60_000)).toEqual([0, 1, 2, 4, 8, 15, 15]);
  expect(nextBlockedGapMs()).toBe(0);
  noteBlockedPlan();
  noteBlockedPlan();
  expect(nextBlockedGapMs()).toBe(2 * 60_000);
  noteProgress(); // something got done: the next failure is thought over at once again
  expect(nextBlockedGapMs()).toBe(0);
});

test("the newest failure is handed to the next plan once; the day's list keeps it", () => {
  noteFailure("milestone", "reachMilestone:iron", "iron", "I can't find a way there (no path)");
  expect(takeFreshFailure()?.what).toBe("iron");
  expect(takeFreshFailure()).toBeNull();
  expect(failuresToday().length).toBe(1);
  expect(failedToday("reachMilestone:iron")).toEqual({ times: 1, reason: "I can't find a way there (no path)" });
  // One no plan took up for minutes is no longer "what just went wrong"
  noteFailure("milestone", "reachMilestone:iron", "iron", "I can't find a way there (no path)");
  expect(takeFreshFailure(Date.now() + 6 * 60_000)).toBeNull();
});

test("a step that failed three times today is left out of a plan, with why", () => {
  const step = { goal: "stockFood", milestone: null, item: null, count: null, lookFor: null, animal: null, why: "hungry" };
  for (let i = 0; i < MAX_SAME_FAILURES - 1; i++) noteFailure("plan step", "stockFood", "stocking food", "found no animals");
  expect(validateSteps([step], undefined, () => []).accepted.map((s: any) => s.goal)).toEqual(["stockFood"]);
  noteFailure("plan step", "stockFood", "stocking food", "found no animals");
  const { accepted, rejected } = validateSteps([step], undefined, () => []);
  expect(accepted).toEqual([]);
  expect(rejected[0].why).toBe("it failed 3 times today (found no animals); tomorrow again");
});

test("another count is the same job: wood that failed three times at 16 logs is off at 8 too", () => {
  const wood = (count: number) => ({ goal: "gatherWood", milestone: null, item: null, count, lookFor: null, animal: null, why: "wood" });
  for (let i = 0; i < MAX_SAME_FAILURES; i++) noteFailure("plan step", failureKey("gatherWood", { count: 16 }), "chopping 16 logs", "found no trees");
  const { accepted, rejected } = validateSteps([wood(8)], undefined, () => []);
  expect(accepted).toEqual([]);
  expect(rejected[0].why).toContain("it failed 3 times today");
});

test("a short plan is never topped up with a milestone that failed three times today or that is set aside", () => {
  const always = () => ({ ok: true as const });
  const open = () => ["coal", "iron", "torches", "bridge"];
  // The milestone failing as code's own fallback counts under the plan step's name
  for (let i = 0; i < MAX_SAME_FAILURES; i++) noteFailure("milestone", failureKey("reachMilestone", { milestone: "coal" }), "coal", "found no coal");
  setMilestoneAside((id: string) => id === "iron");
  const { accepted } = validateSteps([], always, open);
  expect(accepted.map((s: any) => s.args.milestone)).toEqual(["torches", "bridge"]);
});

test("its own planning is paced over the month: its share of the cap, a day's worth at a time", () => {
  const at = (day: number): number => Date.UTC(2026, 10, day, 12); // November: 30 days
  expect(planningAllowance(10, at(1))).toBeCloseTo((10 * PLAN_SHARE) / 30, 6);
  expect(planningAllowance(10, at(15))).toBeCloseTo(10 * PLAN_SHARE * 0.5, 6);
  expect(planningAllowance(10, at(30))).toBeCloseTo(10 * PLAN_SHARE, 6); // never the chat's share
  expect(planningSpent({ month: "2026-11", calls: 3, inputTokens: 0, outputTokens: 0, usd: 1, byPurpose: { plan: 0.4, lessons: 0.1, chat: 0.5 } })).toBeCloseTo(0.5, 6);
});

test("deep ores, and what's smelted from them, are known as deep", () => {
  expect(["raw_gold", "gold_ingot", "redstone", "diamond", "iron_ingot", "raw_copper", "flint"].map(deepOreBehind)).toEqual(["raw_gold", "raw_gold", "redstone", "diamond", null, null, null]);
});

test("its own plans stop at 20 in an hour; older ones no longer count", () => {
  const now = 10 * 60 * 60_000;
  const busy = Array.from({ length: PLANS_PER_HOUR }, (_, i) => now - i * 60_000);
  expect(hourlyRoom(busy, now).room).toBe(false);
  expect(hourlyRoom(busy, now + 41 * 60_000).room).toBe(true); // the oldest went out of the hour
  expect(hourlyRoom([now - 61 * 60_000], now).kept).toEqual([]);
});

test("giving up as stuck says where it stood and where it was going", () => {
  expect(describeGiveUp({ task: "plan: x", at: 0, where: { x: 10.5, y: 64, z: -2.5 }, goal: { x: 40, y: 12, z: 8 } })).toContain("stuck at 10, 64, -3 on the way to 40, 12, 8");
  expect(describeGiveUp({ task: "plan: x", at: 0, where: { x: 1, y: 2, z: 3 }, goal: null })).toContain("stuck at 1, 2, 3, not walking anywhere");
});

test("lessons: first once three days are summarised, then every game week", () => {
  expect(lessonsDue(2, null, FIRST_LESSONS_AFTER_DAYS - 1)).toBe(false);
  expect(lessonsDue(3, null, FIRST_LESSONS_AFTER_DAYS)).toBe(true);
  expect(lessonsDue(9, 3, 30)).toBe(false);
  expect(lessonsDue(3 + LESSONS_EVERY_DAYS, 3, 30)).toBe(true);
  // Written under older instructions: again at the next dusk, not in a week
  expect(lessonsDue(4, 3, 30, false)).toBe(true);
});

test("the note to the owner is said only when it adds something to the plan's own line", () => {
  const narrative = "I found a cave full of coal, so I'll stock up on torches and then go down for iron.";
  expect(repeatsNarrative("I found a cave full of coal!", narrative)).toBe(true);
  expect(repeatsNarrative("Found coal in a cave; torches first, then iron.", narrative)).toBe(true);
  expect(repeatsNarrative("A creeper blew a hole in the north wall of the shelter.", narrative)).toBe(false);
  expect(repeatsNarrative("", narrative)).toBe(true);
});

test("a step that finished under a newer plan isn't run again as that plan's first step", async () => {
  const step = (goal: string, args: Record<string, unknown>) => ({ goal, args, why: "", status: "pending" as const });
  await savePlan({ id: 7, madeAt: 7, day: 3, narrative: "new", steps: [step("restAndRepair", {}), step("gatherWood", { count: 8 })] });
  expect(await markDoneIfNext("gatherWood", { count: 8 })).toBe(false); // not the next step
  expect(await markDoneIfNext("restAndRepair", {})).toBe(true);
  expect(currentPlan()?.steps.map((s: any) => s.status)).toEqual(["done", "pending"]);
  expect(await markDoneIfNext("gatherWood", { count: 16 })).toBe(false); // another count is another step
  expect(await markDoneIfNext("gatherWood", { count: 8 })).toBe(true);
});

test("the diamond gear milestones are mine work: by night too, and never in a keep-out mine", async () => {
  const { worksAtNight } = await import(`${ROOT}/src/skills/curriculum.ts`);
  expect(["diamonds", "diamond_pickaxe", "diamond_sword", "diamond_chestplate", "diamond_armor"].map(worksAtNight)).toEqual([true, true, true, true, true]);
});

test("only the owner's request stops the step that's running; its own plans let it finish", () => {
  expect(["owner asked", "dusk", "owner joined", "idle", "blocked", "death"].map(stopsRunningStep)).toEqual([true, false, false, false, false, false]);
});

test("lessons are tidied: trimmed, no empty or repeated ones, cut to a sentence, at most 12", () => {
  const cleaned = cleanLessons(["  Sheep are east of home.  ", "", "sheep are east of home.", "x".repeat(300), ...Array.from({ length: 20 }, (_, i) => `Lesson ${i}`)]);
  expect(cleaned[0]).toBe("Sheep are east of home.");
  expect(cleaned[1].length).toBe(200);
  expect(cleaned[1].endsWith("...")).toBe(true);
  expect(cleaned.length).toBe(MAX_LESSONS);
  const tool = zodResponsesFunction({ name: "submitLessons", description: "lessons", parameters: LessonsSchema });
  expect(tool.strict).toBe(true);
});

test("the wider goal menu: fields, fishing, hunting, collecting and mending the mine, each a strict goal", () => {
  const names = GOALS.map((g: any) => g.name);
  expect(names).toEqual(expect.arrayContaining(["tendFarm", "goFishing", "hunt", "collect", "mendMine"]));
  expect(new Set(names).size).toBe(names.length);
  // Mine work runs at night and doesn't climb out first
  expect(["mineFor", "mendMine", "collect", "hunt"].map(worksInTheMine)).toEqual([true, true, false, false]);
  // Fishing waits for daylight; a hunt and fishing are checked where it stands when the step starts
  expect(["goFishing", "hunt", "mineFor"].map(needsDaylight)).toEqual([true, false, false]);
  expect(["hunt", "goFishing", "mendMine"].every((n) => typeof goalNamed(n).ready === "function")).toBe(true);
  const always = () => ({ ok: true as const });
  const step = (goal: string, extra: Record<string, unknown> = {}) => ({ goal, milestone: null, item: null, count: null, lookFor: null, animal: null, why: "because", ...extra });
  const { accepted, rejected } = validateSteps(
    [step("hunt", { animal: "cow" }), step("collect", { item: "flint" }), step("hunt", { animal: "dragon" }), step("tendFarm"), step("goFishing"), step("mendMine")],
    always,
    () => []
  );
  expect(accepted.map((s: any) => [s.goal, s.args])).toEqual([
    ["hunt", { animal: "cow", count: 3 }],
    ["collect", { item: "flint", count: 4 }],
    ["tendFarm", {}],
    ["goFishing", {}],
    ["mendMine", {}],
  ]);
  expect(rejected.map((r: any) => r.step)).toEqual(["hunt dragon"]);
  expect(goalNamed("hunt").describe({ animal: "cow", count: 3 })).toBe("hunting cow (up to 3)");
});

test("the same blocked trip waits across attempts, then retries without a planning strike", async () => {
  const F = await import(`${ROOT}/src/planner/failures.ts`);
  const key = failureKey("reachMilestone", { milestone: "blaze_rods" });
  const blocked = { ok: false as const, reason: "blocked_route" as const, detail: "wall by the stairs" };
  const minute = 60_000;
  F.obstacleWait(key, blocked, 0);
  F.obstacleWait(key, blocked, minute);
  expect(F.heldForObstacle(key, minute)).toBe(false);
  F.obstacleWait(key, { ...blocked, reason: "interrupted" }, minute);
  F.obstacleWait(key, blocked, 2 * minute);
  expect(F.heldForObstacle(key, 11 * minute)).toBe(true);
  expect(F.heldForObstacle(key, 12 * minute)).toBe(false);
  expect(F.heldForObstacle("reachMilestone:food", 3 * minute)).toBe(false);
  expect(F.takeFreshFailure()).toBeNull();
  F.obstacleWait(key, blocked, 12 * minute);
  expect(F.heldForObstacle(key, 31 * minute)).toBe(true);
  F.obstacleWait(key, { ...blocked, detail: "another wall" }, 32 * minute);
  expect(F.heldForObstacle(key, 32 * minute)).toBe(false);
  F.obstacleWait(key, blocked, 32 * minute);
  F.obstacleWait(key, { ...blocked, reason: "partial", advanced: true }, 33 * minute);
  F.obstacleWait(key, blocked, 34 * minute);
  F.obstacleWait(key, blocked, 35 * minute);
  expect(F.heldForObstacle(key, 35 * minute)).toBe(false);
});

test("a trip that brought part of what it went for goes on, three times in a row at most, and is no strike", async () => {
  const F = await import(`${ROOT}/src/planner/failures.ts`);
  const part = { ok: false as const, reason: "partial" as const, detail: "2 of 9 raw iron so far", item: "raw_iron" };
  for (let i = 0; i < F.MAX_PARTIAL_RUNS; i++) expect(F.goesOn("mineFor:raw_iron", part)).toBe(true);
  expect(F.goesOn("mineFor:raw_iron", part)).toBe(false); // once more in a row: a failure after all
  expect(failedToday("mineFor:raw_iron").times).toBe(0);
  expect(F.needStruckOut("raw_iron")).toBe(false);
  // Finished in between: counted from the start again
  F.noteDone("mineFor:raw_iron");
  expect(F.goesOn("mineFor:raw_iron", part)).toBe(true);
  // Another job has its own count; anything but "partial" is not progress
  expect(F.goesOn("reachMilestone:iron", part)).toBe(true);
  expect(F.goesOn("mineFor:coal", { ok: false, reason: "missing_items", detail: "" })).toBe(false);
  expect(F.goesOn("mineFor:coal", { ok: true, value: undefined })).toBe(false);
  expect(F.goesOn("mineFor:coal", null)).toBe(false);
});

test("failing to get an item adds up under any goal: iron short as mining, a milestone and collecting ingots is off under all of them", async () => {
  const F = await import(`${ROOT}/src/planner/failures.ts`);
  expect(["iron_ingot", "raw_iron", "charcoal", "torch"].map((i) => F.needOf(i))).toEqual(["raw_iron", "raw_iron", "charcoal", "torch"]);
  noteFailure("plan step", "mineFor:raw_iron", "mining for 4 raw iron", "found none", false, "raw_iron");
  noteFailure("milestone", "reachMilestone:iron_armor", "iron armor", "not enough raw iron", false, "raw_iron");
  // A wait is no strike against the item either
  noteFailure("plan step", "collect:iron_ingot", "collecting 20 iron ingot", "I'm hurt", true, "iron_ingot");
  expect(F.needStruckOut("iron_ingot")).toBe(false);
  noteFailure("plan step", "collect:iron_ingot", "collecting 20 iron ingot", "couldn't get 20 iron ingot", false, "iron_ingot");
  // No job struck out by its own count, the item did
  expect(failedToday("mineFor:raw_iron").times).toBe(1);
  expect(failedToday("collect:iron_ingot").times).toBe(1);
  expect(F.needStruckOut("raw_iron")).toBe(true);
  expect(F.needsOffToday()).toEqual(["raw_iron"]);
  const step = (goal: string, item: string, count: number) => ({ goal, milestone: null, item, count, lookFor: null, animal: null, why: "iron" });
  const { accepted, rejected } = validateSteps([step("mineFor", "raw_iron", 4), step("collect", "iron_ingot", 20)], undefined, () => []);
  expect(accepted).toEqual([]);
  expect(rejected.map((r: any) => r.why)).toEqual([
    "getting raw iron failed 3 times today (couldn't get 20 iron ingot); tomorrow again",
    "getting raw iron failed 3 times today (couldn't get 20 iron ingot); tomorrow again",
  ]);
  // A new day starts clean
  resetFailures();
  expect(F.needStruckOut("raw_iron")).toBe(false);
});

test("a plan step that brought part of it stays to run again: no failure, no new plan; a fourth time in a row it fails", async () => {
  const { z } = await import("zod");
  const F = await import(`${ROOT}/src/planner/failures.ts`);
  const { planStepTask, registerPlanRunner } = await import(`${ROOT}/src/planner/runner.ts`);
  let plansAskedFor = 0;
  registerPlanRunner(() => true, () => void plansAskedFor++);
  let trips = 0;
  // A trip that always comes back with part of what it went for
  GOALS.push({
    name: "testTrip",
    about: "",
    args: z.object({}),
    feasible: () => ({ ok: true }),
    menu: () => "",
    run: async () => {
      trips++;
      return { ok: false, reason: "partial", detail: "2 of 9 raw iron so far", item: "raw_iron" };
    },
    describe: () => "a test trip",
  });
  // Well and fed by day, so a failure is a failure and not a wait
  const registry = require(`${ROOT}/node_modules/prismarine-registry`)("1.20.4");
  const bread = { name: "bread", count: 16, type: registry.itemsByName["bread"].id, stackSize: 64 };
  useFakeBot({ registry, health: 20, food: 20, time: { timeOfDay: 1000, day: 3 }, inventory: { items: () => [bread], slots: [] } });
  try {
    await savePlan({ id: 31, madeAt: 31, day: 3, narrative: "iron", steps: [{ goal: "testTrip", args: {}, why: "iron", status: "pending" }] });
    for (let run = 1; run <= F.MAX_PARTIAL_RUNS; run++) {
      await planStepTask(31, 0).run();
      expect([run, currentPlan().steps[0].status]).toEqual([run, "pending"]);
    }
    expect(trips).toBe(F.MAX_PARTIAL_RUNS);
    expect(plansAskedFor).toBe(0);
    expect(failuresToday()).toEqual([]);
    // Once more with only part of it: now it has failed, and a new plan is asked for
    await planStepTask(31, 0).run();
    expect(currentPlan().steps[0].status).toBe("failed");
    expect(plansAskedFor).toBe(1);
    expect(failedToday("testTrip").times).toBe(1);
    expect(F.needFailedToday("iron_ingot").times).toBe(1); // counted against the iron it was short of
  } finally {
    GOALS.pop();
    registerPlanRunner(() => false, () => {});
    useFakeBot({});
  }
});

test("a job stopped because its mine isn't ready waits for the mine: held a few minutes, a few times in a row, then it has failed", async () => {
  const F = await import(`${ROOT}/src/planner/failures.ts`);
  const notReady = { ok: false as const, reason: "not_ready" as const, detail: "my mine's stairs aren't whole yet" };
  const t0 = 1_000_000;
  expect(F.heldForMine("mineFor:coal", t0)).toBe(false);
  for (let i = 0; i < F.MAX_MINE_WAITS; i++) {
    const at = t0 + i * F.MINE_WAIT_MS;
    expect(F.waitsForMine("mineFor:coal", notReady, at)).toBe(true);
    expect(F.heldForMine("mineFor:coal", at + F.MINE_WAIT_MS - 1)).toBe(true);
    expect(F.heldForMine("mineFor:coal", at + F.MINE_WAIT_MS)).toBe(false);
  }
  // Once more in a row: a failure after all, and nothing holds it
  const late = t0 + F.MAX_MINE_WAITS * F.MINE_WAIT_MS;
  expect(F.waitsForMine("mineFor:coal", notReady, late)).toBe(false);
  expect(F.heldForMine("mineFor:coal", late)).toBe(false);
  // The real failure, or the job done, starts the count again
  noteFailure("plan step", "mineFor:coal", "mining for 32 coal", "my mine isn't ready");
  expect(F.waitsForMine("mineFor:coal", notReady, late)).toBe(true);
  F.noteDone("mineFor:coal");
  expect(F.heldForMine("mineFor:coal", late)).toBe(false);
  // Another job has its own count; a failure whose cause was the mine waits too; any other doesn't
  expect(F.heldForMine("mineFor:raw_iron", t0)).toBe(false);
  expect(F.waitsForMine("mineFor:raw_iron", { ok: false, reason: "missing_items", detail: "", cause: "not_ready" }, t0)).toBe(true);
  expect(F.waitsForMine("mendMine", { ok: false, reason: "missing_items", detail: "" }, t0)).toBe(false);
  expect(F.waitsForMine("mendMine", { ok: true, value: undefined }, t0)).toBe(false);
  expect(F.waitsForMine("mendMine", null, t0)).toBe(false);
  // A new day holds nothing
  resetFailures();
  expect(F.heldForMine("mineFor:raw_iron", t0)).toBe(false);
});

test("a plan step stopped because its mine isn't ready stays pending and is held: the steps behind it are not used up", async () => {
  const { z } = await import("zod");
  const F = await import(`${ROOT}/src/planner/failures.ts`);
  const { nextStep } = await import(`${ROOT}/src/planner/plan.ts`);
  const { planStepTask, registerPlanRunner } = await import(`${ROOT}/src/planner/runner.ts`);
  let plansAskedFor = 0;
  registerPlanRunner(() => true, () => void plansAskedFor++);
  let trips = 0;
  // Mining that can't start: the stairs down aren't whole
  GOALS.push({
    name: "testMining",
    about: "",
    args: z.object({}),
    feasible: () => ({ ok: true }),
    gets: () => "coal",
    menu: () => "",
    run: async () => {
      trips++;
      return { ok: false, reason: "not_ready", detail: "my mine's stairs aren't whole yet (2 open blocks of floor, wall or roof)" };
    },
    describe: () => "test mining",
  });
  const registry = require(`${ROOT}/node_modules/prismarine-registry`)("1.20.4");
  const bread = { name: "bread", count: 16, type: registry.itemsByName["bread"].id, stackSize: 64 };
  useFakeBot({ registry, health: 20, food: 20, time: { timeOfDay: 1000, day: 3 }, inventory: { items: () => [bread], slots: [] } });
  const step = (): any => ({ goal: "testMining", args: {}, why: "coal", status: "pending" });
  try {
    await savePlan({ id: 41, madeAt: 41, day: 3, narrative: "coal", steps: [step(), step(), step()] });
    for (let run = 1; run <= F.MAX_MINE_WAITS; run++) {
      await planStepTask(41, 0).run();
      // Still the plan's next step, waiting; the two behind it untouched
      expect([run, ...currentPlan().steps.map((s: any) => s.status)]).toEqual([run, "pending", "pending", "pending"]);
      expect(nextStep()?.index).toBe(0);
      expect(F.heldForMine("testMining")).toBe(true);
    }
    // Written down for the model as a wait: no strike against the job or against coal
    expect(failuresToday().map((f: any) => [f.key, f.times, f.strikes, f.wait])).toEqual([["testMining", F.MAX_MINE_WAITS, 0, true]]);
    expect(F.needFailedToday("coal").times).toBe(0);
    expect(plansAskedFor).toBe(F.MAX_MINE_WAITS);
    // Stopped once more by its mine: now the step has failed (its mine, so still nothing against coal)
    await planStepTask(41, 0).run();
    expect(currentPlan().steps.map((s: any) => s.status)).toEqual(["failed", "pending", "pending"]);
    expect(trips).toBe(F.MAX_MINE_WAITS + 1);
    expect(failedToday("testMining").times).toBe(1);
    expect(F.needFailedToday("coal").times).toBe(0);
    expect(F.heldForMine("testMining")).toBe(false);
  } finally {
    GOALS.pop();
    registerPlanRunner(() => false, () => {});
    useFakeBot({});
  }
});

test("dusk: a new plan once a day, but none over tomorrow's plan or one made minutes ago with steps left", async () => {
  const { duskAction, DUSK_FRESH_MS } = await import(`${ROOT}/src/planner/planner.ts`);
  const now = 10 * 60 * 60_000;
  const plan = (day: number, ageMs: number, ...status: string[]) => ({ day, madeAt: now - ageMs, steps: status.map((s) => ({ status: s })) });
  const DUSK = 12500;
  const old = 20 * 60_000; // a game day ago
  // Not dusk, or this dusk is dealt with
  expect(duskAction(11999, 5, -1, null, now)).toBe("no");
  expect(duskAction(13800, 5, -1, null, now)).toBe("no");
  expect(duskAction(DUSK, 5, 5, plan(5, old, "done"), now)).toBe("no");
  // The usual dusk: no plan, yesterday's dusk plan (it was for today), or one that ran out
  expect(duskAction(DUSK, 5, 4, null, now)).toBe("plan");
  expect(duskAction(DUSK, 5, 4, plan(5, old, "done", "pending"), now)).toBe("plan");
  expect(duskAction(DUSK, 5, 4, plan(5, 60_000, "done", "failed", "skipped"), now)).toBe("plan");
  // After a restart the mark is gone, but this dusk's plan is there: it is tomorrow's
  expect(duskAction(DUSK, 5, -1, plan(6, 30_000, "pending", "pending"), now)).toBe("skip");
  expect(duskAction(DUSK, 5, -1, plan(6, old, "done"), now)).toBe("skip");
  // A plan made minutes ago with steps still to do isn't cut short by a second one
  expect(duskAction(DUSK, 5, 4, plan(5, 3 * 60_000, "done", "running", "pending"), now)).toBe("skip");
  expect(duskAction(DUSK, 5, 4, plan(5, DUSK_FRESH_MS + 1, "done", "pending"), now)).toBe("plan");
});

test("a skipped dusk is dealt with for the day: it isn't asked about again", async () => {
  const P = await import(`${ROOT}/src/planner/planner.ts`);
  useFakeBot({ time: { timeOfDay: 12500, day: 41 }, entity: null });
  try {
    await savePlan({ id: 77, madeAt: Date.now(), day: 41, narrative: "fresh", steps: [{ goal: "restAndRepair", args: {}, why: "home", status: "pending" }] });
    expect(P.duskNow()).toBe("skip");
    P.skipDusk();
    expect(P.duskNow()).toBe("no");
  } finally {
    useFakeBot({});
  }
});
