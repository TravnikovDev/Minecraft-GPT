// Path: src/core/daylight.ts
// The one clock for "is it day?" (review: three different answers, ticks
// 12000, 13000 and mineflayer's isDay, so fishing still thought it was day
// while the curriculum had already sent it home). Two questions, two
// answers:
// - daylight(): time for work out in the open. Day and dawn; from sunset
//   (12000) it's evening and it heads home. The Nether and the End have no
//   night.
// - mobsOut(): hostile mobs spawn in the open (13000 to 23000): the
//   reflexes and the guard watch farther then.

import { bot } from "./body";

const SUNSET = 12_000;
const DAWN = 23_000;
const MOBS_FROM = 13_000;

/** True when `t` (ticks, 0-23999) is working daylight: day or dawn. Pure. */
export const isDaylight = (t: number): boolean => t < SUNSET || t >= DAWN;

/** True when `t` (ticks) is daylight with at least `ticks` of it left before sunset. Pure. */
export const daylightFor = (t: number, ticks: number): boolean => t >= DAWN || t < SUNSET - ticks;

/** True when `t` (ticks) is when hostile mobs are out in the open. Pure. */
export const isMobTime = (t: number): boolean => t >= MOBS_FROM && t < DAWN;

const inOverworld = (): boolean =>
  String((bot.game as { dimension?: string } | undefined)?.dimension ?? "overworld").replace(/^minecraft:/, "") === "overworld";

/** Time for work in the open (true before the server has sent the time, and outside the overworld). */
export function daylight(): boolean {
  const t = bot.time?.timeOfDay;
  return t === undefined || !inOverworld() || isDaylight(t);
}

// The world's day counter stays the same all night. Remember it so the
// first hit is logged only once, even across a reconnect.
let attackedOn: number | null = null;

/** The night of the hit, or null in daylight. */
export function noteAttacked(): number | null {
  if (daylight()) return null;
  attackedOn = bot.time?.day ?? 0;
  return attackedOn;
}

/** The night it was attacked in, as kept in its world's memory (null: none, in another world too). */
export function recallAttacked(night: number | null): void {
  attackedOn = night;
}

/** True once a hit has been recorded this night. */
export function attackedTonight(): boolean {
  return !daylight() && attackedOn === (bot.time?.day ?? 0);
}

/**
 * Working hours: always. What it's doing is never cut off by the night or a
 * hit at night (the reflexes fight off what comes); it sleeps between tasks
 * when its bed is near (skills/curriculum).
 */
export function workingTime(): boolean {
  return true;
}

/** Hostile mobs are out in the open now (always, in the Nether and the End). */
export function mobsOut(): boolean {
  return !inOverworld() || isMobTime(bot.time?.timeOfDay ?? 0);
}
