// Path: src/skills/getCoal.ts
// Coal, wherever it's wanted, comes the same way: from outside first
// (skills/coalTrip), then charcoal from logs, and only then its mine.

import { bot } from "../core/body";
import { catalog } from "../core/catalog";
import { isCommandCancelled } from "../core/commandContext";
import { chatter } from "../core/narrator";
import { describeFailure, fail, ok, type ActionResult } from "../core/result";
import { workingTime } from "../core/daylight";
import { CARRIED_LOGS } from "../actions/storage";
import { coalFromOutside } from "./coalTrip";

// A furnace takes 10 seconds for each: no more than this in one go
const MOST_CHARCOAL = 32;

const carriedOf = (test: (name: string) => boolean): number => bot.inventory.items().filter((i) => test(i.name)).reduce((n, i) => n + i.count, 0);
const coalNow = (): number => carriedOf((name) => name === "coal" || name === "charcoal");

/**
 * `n` more coal (charcoal is as good). Part of it is "partial", so the same
 * job goes on with the rest. `byOwner`: an order, so out at any time.
 */
export async function getCoal(n: number, byOwner = false): Promise<ActionResult> {
  const { mineFor, tripResult } = await import("./mine");
  const had = coalNow();
  const short = (): number => had + n - coalNow();
  if (short() <= 0) return ok();
  await coalFromOutside(n, byOwner);
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (short() <= 0) return ok();
  const made = await makeCharcoal(short());
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (short() < n) return tripResult([{ item: "coal", asked: n, got: n - short() }]);
  console.log(`Coal: none outside, and no charcoal${made.ok ? "" : ` (${describeFailure(made)})`}; down my mine.`);
  return mineFor("coal", short());
}

/**
 * `n` charcoal from logs, at home: from its chests first (beyond the 20 it
 * keeps carried), else from trees in its working time. At night with no
 * spare logs at hand it fails: under ground the night doesn't matter.
 */
async function makeCharcoal(n: number): Promise<ActionResult> {
  const isLog = (name: string): boolean => catalog().isLog(name);
  const count = Math.min(n, MOST_CHARCOAL);
  // A log a smelt per charcoal, and planks from a log fire six
  const want = count + Math.ceil(count / 6);
  const spare = (): number => carriedOf(isLog) - CARRIED_LOGS;
  // Its furnace and its logs are at home
  const { comeHome } = await import("./choreTurns");
  const home = await comeHome();
  if (!home.ok) return home;
  const { storedInReach, takeItems } = await import("../actions/storage");
  if (spare() < want && storedInReach("logs") > 0) {
    const { makeRoom } = await import("../actions/overflow");
    await makeRoom("take logs for charcoal", ["logs"]);
    await takeItems([{ name: "logs", count: want - Math.max(0, spare()) }], true);
  }
  const { acquire } = await import("./acquire");
  const { liveWorld } = await import("./world");
  if (spare() < want) {
    if (!workingTime()) return fail("refused", "no spare logs at hand for charcoal, and trees wait for the morning");
    const got = await acquire("logs", CARRIED_LOGS + want, liveWorld);
    if (!got.ok && spare() <= 0) return got;
    const back = await comeHome();
    if (!back.ok) return back;
  }
  const before = carriedOf((name) => name === "charcoal");
  const made = await acquire("charcoal", before + Math.min(count, Math.max(1, spare())), liveWorld);
  const got = carriedOf((name) => name === "charcoal") - before;
  if (got > 0) chatter(`Not enough coal outside: made ${got} charcoal from logs.`, "coal");
  return got > 0 ? ok() : made.ok ? fail("missing_items", "no charcoal came out of the furnace") : made;
}
