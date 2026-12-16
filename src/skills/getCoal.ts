// Path: src/skills/getCoal.ts
// Coal, wherever it's wanted, comes the same way: from outside first
// (skills/coalTrip), then charcoal from logs, and only then its mine. With
// its home in the woods, charcoal comes first and no trip goes out for coal.

import { bot } from "../core/body";
import { catalog } from "../core/catalog";
import { findStates, statesOf } from "../core/chunks";
import { isCommandCancelled } from "../core/commandContext";
import { chatter } from "../core/narrator";
import { describeFailure, fail, ok, type ActionResult } from "../core/result";
import { workingTime } from "../core/daylight";
import { CARRIED_LOGS } from "../actions/storage";
import { shelter } from "./capabilities";
import { coalFromOutside } from "./coalTrip";

// A furnace takes 10 seconds for each: no more than this in one go
const MOST_CHARCOAL = 32;
// Its home is in the woods with this many logs of trees standing within this
// far of it (some 8 trees or more): wood is nearer than any coal outside
const WOODS_LOGS = 48;
const WOODS_ROUND = 64;
// Trees stand on the ground: logs this far under its home are a mineshaft's
const WOODS_UNDER = 12;

/** True with its home in the woods: plenty of trees in the land that's loaded round it. */
export async function inTheWoods(): Promise<boolean> {
  const home = shelter();
  if (!home || !bot.entity) return false;
  const names = Object.keys(bot.registry.blocksByName).filter((n) => catalog().isTreeLog(n));
  const logs = await findStates(home, Math.ceil(WOODS_ROUND / 16), statesOf(names), () => !isCommandCancelled(), home.y - WOODS_UNDER);
  return (logs ?? []).filter((l) => Math.hypot(l.at.x - home.x, l.at.z - home.z) <= WOODS_ROUND).length >= WOODS_LOGS;
}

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
  // In the woods charcoal from the trees round its home, and no trip out:
  // the coal that shows outside can be hundreds of blocks off
  const woods = await inTheWoods();
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (!woods) await coalFromOutside(n, byOwner);
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (short() <= 0) return ok();
  const made = await makeCharcoal(short(), woods);
  if (isCommandCancelled()) return fail("aborted", "stopped");
  // The job can come back when the batch is ready. Mining now would
  // leave the charcoal behind and keep the furnace out of reach.
  if (!made.ok && made.reason === "smelting" && short() > 0) return made;
  if (short() < n) return tripResult([{ item: "coal", asked: n, got: n - short() }]);
  console.log(`Coal: ${woods ? "no charcoal from the woods round my home" : "none outside, and no charcoal"}${made.ok ? "" : ` (${describeFailure(made)})`}; down my mine.`);
  return mineFor("coal", short());
}

/**
 * `n` charcoal from logs, at home: from its chests first (beyond the 20 it
 * keeps carried), else from trees in its working time. At night with no
 * spare logs at hand it fails: under ground the night doesn't matter.
 * `woods`: made instead of a trip out, not after one.
 */
async function makeCharcoal(n: number, woods = false): Promise<ActionResult> {
  // Its furnace and its logs are at home
  const { comeHome } = await import("./choreTurns");
  const home = await comeHome();
  if (!home.ok) return home;
  // Count what the last batch made before fetching wood for another.
  const { fromFurnaces, waitingForOven } = await import("../actions/furnaces");
  const ready = await fromFurnaces("charcoal", n);
  if (ready && !ready.ok) return ready;
  if (isCommandCancelled()) return fail("aborted", "stopped");
  const count = Math.min(n - (ready?.value ?? 0), MOST_CHARCOAL);
  if (count <= 0) return ok();
  const busy = waitingForOven("charcoal");
  if (busy) return busy;
  // A log a smelt per charcoal, and planks from a log fire six
  const want = count + Math.ceil(count / 6);
  const spare = (): number => carriedOf((name) => catalog().isLog(name)) - CARRIED_LOGS;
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
  if (got > 0) chatter(woods ? `Made ${got} charcoal from the logs round my home.` : `Not enough coal outside: made ${got} charcoal from logs.`, "coal");
  // A finished batch can come out as the next one goes in.
  if (!made.ok && made.reason === "smelting") return made;
  return got > 0 ? ok() : made.ok ? fail("missing_items", "no charcoal came out of the furnace") : made;
}
