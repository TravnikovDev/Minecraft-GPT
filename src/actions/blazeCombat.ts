// The same shield and bow between fireballs on the way to the spawner and beside it.
import type { Entity } from "prismarine-entity";
import type { Vec3 } from "vec3";
import { bot } from "../core/body";
import { fighting } from "../core/plugins";
import { cancelBowDraw, equipItem, lookAt, stopUsingItem, useHeldItemToward } from "../core/primitives";
import { canSeePoint, type SightWorld } from "./sight";

// Save enough health to survive the fire after reaching cover.
export const BACK_TO_HEAL = 12;

// Save the draw for a target outside sword reach.
export const BLAZE_CLOSE = 3;
export const SHOOT_RANGE = 16;
export const hasBlazeBow = (): boolean => {
  const items = bot.inventory.items();
  return items.some(i => i.name === "bow") && items.some(i => i.name === "arrow");
};

// A fight at the mouth of the tunnel would stop the walk back to the corner.
let lure: { body: Entity; until: number; melee: boolean } | null = null;
export const luringBlazes = (contact: boolean): boolean => !!lure && (!contact || lure.melee) && lure.body === bot.entity && Date.now() < lure.until;

export async function withBlazeLure(ms: number, walk: () => Promise<void>, melee = false): Promise<void> {
  const trip = { body: bot.entity, until: Date.now() + ms, melee };
  lure = trip;
  try {
    await walk();
  } finally {
    if (lure === trip) lure = null;
  }
}

// A nearby blaze can be on the other side of the bend.
export function visibleBlaze(e: Entity, range = SHOOT_RANGE): boolean {
  if (e.name !== "blaze" || !e.isValid || e.position.distanceTo(bot.entity.position) > range) return false;
  return canSeePoint(bot.world as unknown as SightWorld, bot.entity.position.offset(0, 1.62, 0), e.position.offset(0, 0.9, 0), range + 1);
}

export function blazesWithin(range: number): Entity[] {
  const me = bot.entity.position;
  return Object.values(bot.entities)
    .filter(e => visibleBlaze(e, range))
    .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me));
}
export const blazeWithin = (range: number): Entity | null => blazesWithin(range)[0] ?? null;

// A blaze about to fire glows: the first bit of its flags (entity data 16)
const FLAGS = 16;
const charging = (e: Entity): boolean => (Number((e.metadata as unknown as unknown[])[FLAGS] ?? 0) & 1) === 1;
/** A blaze in sight about to fire at it, if any. */
export const chargingBlaze = (): Entity | null => Object.values(bot.entities).find(e => e.name === "blaze" && charging(e) && visibleBlaze(e)) ?? null;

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

// Another fight can take over the hands while a draw is waiting for a tick.
let drawing: symbol | null = null;

export function cancelBlazeDraw(): void {
  if (!drawing) return;
  drawing = null;
  cancelBowDraw();
}

/** Aim again just before release. A slot change saves the arrow when the target ducks behind cover. */
export async function shoot(blaze: Entity, ready: () => boolean): Promise<boolean> {
  const connection = bot;
  const clear = () => bot === connection && !!bot.entity && bot.health > 0 && ready() && visibleBlaze(blaze) &&
    blaze.position.distanceTo(bot.entity.position) > BLAZE_CLOSE && !chargingBlaze();
  const aim = (): Vec3 => {
    const d = blaze.position.distanceTo(bot.entity.position);
    return blaze.position.offset(0, 0.9 + (d * d) / 360, 0);
  };
  if (!clear() || !hasBlazeBow() || !(await equipItem("bow")).ok) return false;
  const canDraw = () => clear() && bot.heldItem?.name === "bow";
  if (!canDraw()) return false;
  stopUsingItem();
  if (!(await useHeldItemToward(aim(), canDraw)).ok) return false;
  const draw = Symbol();
  drawing = draw;
  let release = false;
  try {
    for (let tick = 1; tick <= 21; tick++) {
      await connection.waitForTicks(1);
      if (drawing !== draw || !canDraw()) return false;
      // Leave two ticks for the final turn to reach the server.
      if (tick === 19 && !(await lookAt(aim())).ok) return false;
    }
    release = true;
  } finally {
    if (drawing === draw) {
      drawing = null;
      if (bot === connection) {
        if (release) stopUsingItem();
        else cancelBowDraw();
      }
    }
  }
  console.log(`Blazes: released an arrow from ${blaze.position.distanceTo(bot.entity.position).toFixed(1)} blocks.`);
  return true;
}
