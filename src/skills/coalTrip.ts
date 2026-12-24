// Path: src/skills/coalTrip.ts
// Coal from outside, when it's short of it: out round its home in a wide
// ring, to the coal that shows (skills/oreSpots).

import { bot } from "../core/body";
import { bagNearlyFull } from "../core/bag";
import { isCommandCancelled } from "../core/commandContext";
import { workingTime } from "../core/daylight";
import { chatter } from "../core/narrator";
import { overGround } from "../core/overGround";
import { longTripsWait } from "../actions/goToKnown";
import { getMemory, updateMemory } from "../managers/persistenceManager";
import { gameDay } from "../planner/diary";
import { hasBadOmen } from "./badOmen";
import { shelter, TIER, toolTier } from "./capabilities";
import { dimensionNow } from "./endgame/state";
import { flat, outside, searchForOre, stopsRound } from "./oreSpots";

// A trip brings at least this much when there's that much to be had
const LEAST_COAL = 128;
// The ring it walks round its home, and the one further out for when there's
// nothing left to find from the first; coal it remembers is gone to this far
// past the one it's on
const RING = 96;
const RINGS = 2;
const PAST_RING = 96;
const MAX_MS = 8 * 60_000;
// How high it climbs for it
const CLIMB = 8;
// Under this health it stops
const ENOUGH_HEALTH = 10;

const carriedCoal = (): number => bot.inventory.items().filter((i) => i.name === "coal").reduce((n, i) => n + i.count, 0);

/**
 * Whether a trip out for coal makes sense now: in the overworld, in its
 * working time, fit for a long trip, and not on the day one came back short.
 * `byOwner`: an order goes at any time.
 */
export function mayGoOutForCoal(byOwner = false): boolean {
  if (!bot.entity || !shelter() || dimensionNow() !== "overworld" || toolTier("pickaxe") < TIER.wooden) return false;
  return byOwner || (!hasBadOmen() && workingTime() && !longTripsWait() && getMemory().coalOutside?.shortOn !== gameDay());
}

/**
 * Out for coal: `asked` or more of it, from what shows in the land round its
 * home. How much it brought. A trip that ends short is the last one that day,
 * and the next goes round further out.
 */
export async function coalFromOutside(asked: number, byOwner = false): Promise<number> {
  if (asked <= 0 || !mayGoOutForCoal(byOwner)) return 0;
  const { downInMyMine, isTrapped, upFromTheMine } = await import("./mine");
  await upFromTheMine();
  if (isCommandCancelled() || downInMyMine(bot.entity.position) || isTrapped(bot.entity.position)) return 0;
  if (bagNearlyFull()) {
    const { makeRoom } = await import("../actions/overflow");
    await makeRoom("go out for coal", ["coal"], true);
  }
  if (isCommandCancelled()) return 0;
  const home = shelter()!;
  const ring = getMemory().coalOutside?.ring ?? 0;
  const had = carriedCoal();
  const got = (): number => carriedCoal() - had;
  const target = Math.max(asked, LEAST_COAL);
  const until = Date.now() + MAX_MS;
  const fit = (): boolean => !isCommandCancelled() && bot.entity !== undefined && (bot.health ?? 0) >= ENOUGH_HEALTH && (byOwner || workingTime()) && bot.inventory.emptySlotCount() > 0;
  const goOn = (): boolean => fit() && (byOwner || !hasBadOmen()) && Date.now() < until;
  const stops = stopsRound(home, RING * (ring + 1), bot.entity.position);
  let noWay = false;
  chatter("Off to look for coal outside.", "coal");
  const spots = await overGround(() => outside(() =>
    searchForOre({
      name: "Coal outside",
      worth: (kind) => (kind === "coal" ? 1 : 0),
      goOn,
      enough: () => got() >= target,
      nextStop: () => stops[0] ?? null,
      stopDone: () => void stops.shift(),
      noWay: () => {
        noWay = true;
      },
      mayGo: (p) => flat(p, home) <= RING * (ring + 1) + PAST_RING,
      climb: CLIMB,
    })
  ));
  console.log(`Coal outside: ${got()} coal from ${spots} spots (${asked} asked for, ring ${ring + 1}).`);
  // Cut short (stopped, hurt, night, a full bag, no way to its stops) says nothing about the coal out there
  if (got() >= asked) await updateMemory({ coalOutside: { ring } });
  else if (fit() && !noWay) await updateMemory({ coalOutside: { ring: (ring + 1) % RINGS, shortOn: gameDay() } });
  if (got() > 0) chatter(`Got ${got()} coal from outside.`, "coal");
  return got();
}
