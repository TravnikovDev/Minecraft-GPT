// The same shield and bow between fireballs on the way to the spawner and beside it.
import type { Entity } from "prismarine-entity";
import type { Vec3 } from "vec3";
import { bot } from "../core/body";
import { fighting } from "../core/plugins";
import { equipItem, lookAt, stopUsingItem, useHeldItemToward } from "../core/primitives";
import { canSeePoint, type SightWorld } from "./sight";

// Save enough health to survive the fire after reaching cover.
export const BACK_TO_HEAL = 12;

// Sword reach during a fight at the spawner
// (feet to feet: they hover a few blocks up, and the server takes a hit from
// up to 6 blocks off; at 3.4 they stayed just out of it and it only burned)
export const REACH = 5.8;
// Out of its sword's reach, blazes this near (and in sight) are shot
export const SHOOT_RANGE = 16;
// A bow drawn this long shoots at full power
const DRAW_MS = 1_100;

// A fight at the mouth of the tunnel would stop the walk back to the corner.
let lure: { body: Entity; until: number } | null = null;
export const luringBlazes = (): boolean => !!lure && lure.body === bot.entity && Date.now() < lure.until;

export async function withBlazeLure(ms: number, walk: () => Promise<void>): Promise<void> {
  const trip = { body: bot.entity, until: Date.now() + ms };
  lure = trip;
  try {
    await walk();
  } finally {
    if (lure === trip) lure = null;
  }
}

/** The blazes within `range` (in sight, past its sword's reach), nearest first. */
export function blazesWithin(range: number, requireSight = false): Entity[] {
  const me = bot.entity.position;
  const eyes = me.offset(0, 1.62, 0);
  return Object.values(bot.entities)
    .filter((e) => e.name === "blaze" && e.isValid && e.position.distanceTo(me) <= range && ((!requireSight && e.position.distanceTo(me) <= REACH) || canSeePoint(bot.world as unknown as SightWorld, eyes, e.position.offset(0, 0.9, 0), range + 1)))
    .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me));
}
/** The blaze nearest it within `range` (in sight, past its sword's reach). */
export const blazeWithin = (range: number): Entity | null => blazesWithin(range)[0] ?? null;

// A blaze about to fire glows: the first bit of its flags (entity data 16)
const FLAGS = 16;
const charging = (e: Entity): boolean => (Number((e.metadata as unknown as unknown[])[FLAGS] ?? 0) & 1) === 1;
/** A blaze in sight about to fire at it, if any. */
export const chargingBlaze = (): Entity | null => blazesWithin(SHOOT_RANGE).find(charging) ?? null;

/**
 * Its shield up, turned toward the blaze about to fire (else the nearest
 * one): a shield only stops what comes at its front, and a blocked fireball
 * doesn't set it alight.
 */
export function guardFrom(): void {
  const toward = chargingBlaze() ?? blazeWithin(SHOOT_RANGE);
  if (toward) void lookAt(toward.position.offset(0, (toward.height ?? 1.8) / 2, 0)).catch(() => {});
  fighting.guard();
}

/** One full-power arrow at a blaze, aimed over it for the drop (a full-power arrow falls about d²/360 blocks over d). */
export async function shoot(blaze: Entity, ready: () => boolean = () => true): Promise<void> {
  const aim = (): Vec3 => {
    const d = blaze.position.distanceTo(bot.entity.position);
    return blaze.position.offset(0, 0.9 + (d * d) / 360, 0);
  };
  if (bot.heldItem?.name !== "bow" && !(await equipItem("bow", "hand")).ok) return;
  if (!ready()) return;
  stopUsingItem(); // (the shield down: the bow is drawn instead)
  if (!(await useHeldItemToward(aim(), ready)).ok) return;
  // A blaze charging while it draws (a draw takes over a second, time enough
  // to charge and fire): the bow let go at once and the shield up toward it
  // (drawing, it took every fireball with its shield down)
  const until = Date.now() + DRAW_MS;
  while (Date.now() < until) {
    if (!ready()) return;
    if (chargingBlaze()) {
      stopUsingItem();
      guardFrom();
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (!ready()) return;
  // It has moved: aimed again just before it lets go
  if (blaze.isValid) await lookAt(aim()).catch(() => {});
  if (ready()) stopUsingItem();
}
