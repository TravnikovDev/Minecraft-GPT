// The lost check: how long a mining trip has been too far from the mine.
import { expect, test } from "bun:test";
import { useFakeBot } from "./fakeBody";

const ROOT = `${import.meta.dir}/..`;
useFakeBot({});
const { lostTimer, LOST_BLOCKS, LOST_MS } = await import(`${ROOT}/src/managers/lostWatch.ts`);
const FAR = LOST_BLOCKS + 1;

test("too far off its mine for a minute: lost; coming back near starts it again", () => {
  const t = lostTimer();
  let told: number | null = null;
  for (let at = 0; at <= 120_000 && told === null; at += 5_000) if (t.check(FAR, false, at)) told = at;
  expect(told).toBe(LOST_MS);
  const back = lostTimer();
  for (let at = 0; at <= 300_000; at += 5_000) expect(back.check(at % 50_000 === 0 ? LOST_BLOCKS : FAR, false, at)).toBe(false);
});

test("time a reflex has it doesn't count", () => {
  const t = lostTimer();
  for (let at = 0; at <= 300_000; at += 5_000) expect(t.check(FAR, true, at)).toBe(false);
  // Then its own time does, from there
  let told: number | null = null;
  for (let at = 305_000; at <= 500_000 && told === null; at += 5_000) if (t.check(FAR, false, at)) told = at;
  expect(told).toBe(300_000 + LOST_MS);
});
