// How far each floor's sleeves were dug is written down for good, and the
// ways through the mine that nothing is put in come from that record.
import { expect, test } from "bun:test";
import { Vec3 } from "vec3";
import { useFakeBot } from "./fakeBody";

const ROOT = `${import.meta.dir}/..`;
useFakeBot({ entity: { position: new Vec3(0, 64, 0) }, game: { dimension: "overworld" }, blockAt: () => null });
const { isMineTrouble } = await import(`${ROOT}/src/core/result.ts`);
const { ARM_LENGTH, armDugTo, dirAt, endOfTrip, floorChestSpots, floorsAfter, hubStep, inAStepsFloor, keptMineCells, measureFloors, PLUGS_AT_ONCE, sleeveBase, sleevesKnown, stairFloorCells, stepAt, TOO_MANY_OPENINGS } = await import(`${ROOT}/src/skills/mine.ts`);

const START = { x: 0, y: 91, z: 0 };
const arm = (dug: number, blocked = false) => ({ dug, blocked });
const dug = (forward: number, right = 0, left = 0, back = 0) => ({ forward, right, left, back });
// As a turn of the stairs leaves them: every sleeve said to be done
const turned = { forward: arm(ARM_LENGTH, true), right: arm(ARM_LENGTH, true), left: arm(ARM_LENGTH, true), back: arm(ARM_LENGTH, true) };
const record = (over: object = {}) => ({
  start: START, direction: "west", stairs: hubStep(1) + 1, branches: 0, bottom: null, level: 1,
  arms: { forward: arm(15), right: arm(0), left: arm(0), back: arm(0) }, deepest: false,
  turns: [], tried: {}, seals: [], exhausted: false, sidesDone: 0, roomsDone: 1, sideFrom: 0, cavePlugs: [], repairs: [], floorsDug: { "0": dug(50, 20) }, ...over,
});

test("however a stretch ended, the columns it dug are kept, and never fewer than before", () => {
  const a = { dug: 10, blocked: false, pokedTo: 0, pokesLeft: 10 };
  expect(armDugTo(a, 14)).toMatchObject({ dug: 14, blocked: false, pokesLeft: 14 });
  expect(armDugTo(a, 10)).toEqual(a);
  expect(armDugTo({ ...a, dug: 34 }, 14).dug).toBe(34);
});

test("going down a floor writes down the one it leaves; the others stay", () => {
  expect(floorsAfter(record(), 2)).toEqual({ "0": dug(50, 20), "1": dug(15) });
  const deeper = record({ level: 2, arms: { forward: arm(0), right: arm(0), left: arm(0), back: arm(0) }, floorsDug: floorsAfter(record(), 2) });
  expect(sleevesKnown(deeper, 1)).toEqual(dug(15));
  expect(sleevesKnown(deeper, 2)).toEqual(dug(0));
});

test("a turn of the stairs never counts as sleeves dug: the floor keeps what was really dug, the floors under it are forgotten", () => {
  // Turned at the floor it was on
  const here = record({ arms: turned, floorsDug: floorsAfter(record(), 1) });
  expect(sleevesKnown(here, 1)).toEqual(dug(15));
  expect(floorsAfter(here, 2)["1"]).toEqual(dug(15));
  // Turned a floor higher
  expect(floorsAfter(record(), 0)).toEqual({ "0": dug(50, 20) });
});

test("no record: not known, and a floor that isn't loaded isn't guessed either", () => {
  const rec = record({ floorsDug: {} });
  expect(sleevesKnown(rec, 0)).toBeNull();
  expect(measureFloors(rec)).toEqual({ known: {}, unsure: [] });
});

test("kept open: the stairs, the rooms and the sleeves as dug, and over a floor's chest; never a planned sleeve, the doorway or the steps' floor", () => {
  const rec = record();
  const kept = new Set<string>(keptMineCells(rec).map((c: Vec3) => c.toString()));
  const has = (c: Vec3): boolean => kept.has(c.toString());
  for (const i of [1, 10, 25]) for (const dy of [0, 1, 2]) expect(has(stepAt(START, "west", i).offset(0, dy, 0))).toBe(true);
  expect(has(new Vec3(START.x, START.y, START.z))).toBe(false); // the shelter's doorway
  for (const f of stairFloorCells(START, "west", rec.stairs)) expect(kept.has(f)).toBe(false);
  const hub: Vec3 = stepAt(START, "west", hubStep(1));
  const arrive = dirAt("west", hubStep(1));
  const forward: Vec3 = sleeveBase(hub, arrive, "forward");
  expect(has(forward.offset(-15, 0, 0))).toBe(true);
  expect(has(forward.offset(-16, 0, 0))).toBe(false); // not dug yet
  expect(has(sleeveBase(hub, arrive, "right").offset(0, 0, -1))).toBe(false); // planned only
  expect(has(floorChestSpots(hub, arrive)[0].offset(0, 1, 0))).toBe(true);
  expect(has(floorChestSpots(hub, arrive)[0])).toBe(false);
  // Its room isn't dug yet: nothing of it but the stairs
  const before = new Set<string>(keptMineCells(record({ roomsDone: 0 })).map((c: Vec3) => c.toString()));
  expect(before.has(forward.offset(-5, 0, 0).toString())).toBe(false);
});

test("a trip that ends early still counts what it got; nothing got, stopped or done: as it was", () => {
  const notReady = { ok: false, reason: "not_ready", detail: "a room is open" };
  const some = [{ item: "raw_iron", asked: 10, got: 4 }];
  expect(endOfTrip(notReady, some)).toEqual({ ok: false, reason: "partial", cause: "not_ready", detail: "4 of 10 raw iron so far; a room is open" });
  expect(isMineTrouble(endOfTrip(notReady, some))).toBe(true);
  // Short for another reason: that's about the item
  expect(endOfTrip({ ok: false, reason: "no_tool", detail: "its pickaxe wore out" }, some)).toMatchObject({ reason: "partial", item: "raw_iron", cause: "no_tool" });
  expect(endOfTrip(notReady, [{ item: "raw_iron", asked: 10, got: 0 }])).toEqual(notReady);
  expect(endOfTrip(notReady, [{ item: "raw_iron", asked: 10, got: 12 }]).ok).toBe(true);
  // Stopped (lost, or cut off) is never "go again at once"
  const stopped = { ok: false, reason: "aborted", detail: "stopped" };
  expect(endOfTrip(stopped, some)).toEqual(stopped);
});

test("at most 32 openings at once, and over 64 can't be right", () => {
  expect([PLUGS_AT_ONCE, TOO_MANY_OPENINGS]).toEqual([32, 64]);
});

test("standing in a hole in a step's floor is told from standing on its stairs", () => {
  const rec = record();
  const step: Vec3 = stepAt(START, "west", 10);
  expect(inAStepsFloor(rec, step)).toBe(false);
  expect(inAStepsFloor(rec, step.offset(0, 1, 0))).toBe(false);
  expect(inAStepsFloor(rec, step.offset(0, -1, 0))).toBe(true);
  expect(inAStepsFloor(rec, step.offset(0, -2, 0))).toBe(true);
  expect(inAStepsFloor(rec, step.offset(0, -3, 0))).toBe(false);
  expect(inAStepsFloor(rec, step.offset(0, -1, 3))).toBe(false);
});
