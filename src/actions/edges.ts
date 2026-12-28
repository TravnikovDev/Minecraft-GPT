// Path: src/actions/edges.ts
// Where a fight mustn't take it: down into a ravine or into water after a
// mob, or over an edge on its way to one. In the water it can't step back
// from a creeper, and it may have no way up again.

import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { inACave } from "../core/underRock";

// A mob this close is fought wherever it stands
const RIGHT_HERE = 3.5;
// Further down than this, it isn't gone after
const MOST_DOWN = 3;
// "Right here" is only this far under its feet at most
const LEVEL_BELOW = 1.5;
// A step down is at most this deep
const MOST_STEP = 2;

const LIQUID = /^(water|bubble_column|lava)$/;
const isLiquidAt = (p: { x: number; y: number; z: number }): boolean => LIQUID.test(bot.blockAt(new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)))?.name ?? "");

// An archer outside a covered passage can shoot into it. Treat it like
// one across a ravine so a hit makes the bot back off instead of charge.
let netherChase: ((p: Vec3) => boolean) | null = null;
let cover: ((from: Vec3) => Vec3 | null) | null = null;
export function setNetherChase(rule: typeof netherChase, retreat: typeof cover = null): void {
  netherChase = rule;
  cover = retreat;
}

export const netherCover = (from: Vec3): Vec3 | null => cover?.(from) ?? null;

/** True for a mob it doesn't go after: well below it, in the water while it's on land, or back in a cave while it's outside (one right here is fought all the same). */
export function downOrWet(e: Entity): boolean {
  const me = bot.entity.position;
  // (right here and about its level only: a skeleton at the bottom of a hole
  // 4 under it was "right here", it went for it, fell in and was shot dead)
  if (typeof bot.blockAt !== "function" || (e.position.distanceTo(me) <= RIGHT_HERE && me.y - e.position.y <= LEVEL_BELOW)) return false;
  if (netherChase && !netherChase(e.position.floored())) return true;
  return me.y - e.position.y > MOST_DOWN || (isLiquidAt(e.position) && !isLiquidAt(me)) || (inACave(e.position) && !inACave(me));
}

// How far ahead the ground is looked at: for a step; for a sprint, as far as
// it gets before it looks again; for a sprinting jump, its whole length (it
// can't stop in the air: running from a creeper along a cliff it jumped,
// with ground under its next step only, and fell 27 blocks)
const STEP_AHEAD = [0.7, 1.3];
const SPRINT_AHEAD = [0.7, 1.3, 2, 2.7];
const JUMP_AHEAD = [0.7, 1.3, 2, 2.7, 3.4, 4.1, 4.8];

/** True when its next step towards `to` (or its way `aheads` blocks on) would take it over an edge, or into water or lava (swimming already, there's none). */
export function edgeToward(to: { x: number; z: number }, aheads: number[] = STEP_AHEAD): boolean {
  const me = bot.entity.position;
  const far = Math.hypot(to.x - me.x, to.z - me.z);
  if (typeof bot.blockAt !== "function" || far < 0.1 || isLiquidAt(me)) return false;
  let y = Math.floor(me.y + 0.1);
  for (const ahead of aheads) {
    const x = Math.floor(me.x + ((to.x - me.x) / far) * ahead);
    const z = Math.floor(me.z + ((to.z - me.z) / far) * ahead);
    const at = (dy: number) => bot.blockAt(new Vec3(x, y + dy, z));
    if (at(0)?.boundingBox === "block") {
      // A wall: it won't get over an edge through that
      if (at(1)?.boundingBox === "block") return false;
      // A step up: it goes on from on top of it (sprinting up a step at a
      // cliff's edge, it ran on over the far side and fell 10 blocks)
      y++;
      continue;
    }
    let ground = false;
    for (let down = 0; down <= MOST_STEP + 1 && !ground; down++) {
      const b = at(-down);
      if (!b || LIQUID.test(b.name)) return true;
      ground = b.boundingBox === "block";
    }
    if (!ground) return true;
  }
  return false;
}

// The ways it looks at when it runs from something, from straight away to
// sideways (in degrees)
const WAYS_OUT = [0, 30, -30, 60, -60, 90, -90];

/** True while it's swimming. */
export const isSwimming = (): boolean => typeof bot.blockAt === "function" && isLiquidAt(bot.entity.position);

/**
 * The way to run from `from`: as straight away from it as it can go with no
 * wall, edge or liquid as far as it sprints before it looks again, whether
 * there's a step up to jump onto, and whether there's ground for the whole
 * of a sprinting jump (`jumpOk`). Null when there's no such way: cornered.
 */
export function wayAwayFrom(from: { x: number; z: number }): { x: number; z: number; stepUp: boolean; jumpOk: boolean } | null {
  const me = bot.entity.position;
  const straight = Math.atan2(me.z - from.z, me.x - from.x);
  for (const turn of WAYS_OUT) {
    const angle = straight + (turn * Math.PI) / 180;
    const to = { x: me.x + Math.cos(angle) * 3, z: me.z + Math.sin(angle) * 3 };
    if (typeof bot.blockAt !== "function") return { ...to, stepUp: false, jumpOk: true };
    const y = Math.floor(me.y + 0.1);
    const solid = (dy: number): boolean => bot.blockAt(new Vec3(Math.floor(me.x + Math.cos(angle)), y + dy, Math.floor(me.z + Math.sin(angle))))?.boundingBox === "block";
    const step = solid(0);
    if (solid(1) || (step && solid(2)) || edgeToward(to, SPRINT_AHEAD)) continue;
    return { ...to, stepUp: step, jumpOk: !edgeToward(to, JUMP_AHEAD) };
  }
  return null;
}

// The pathfinder can steer around a mob. Its next step and the direction
// of a hit from that mob need not be on the same line.
export function combatFooting(mob: Vec3): "hold" | "forward" | "back" | "left" | "right" | null {
  const { position: me, velocity, yaw } = bot.entity;
  const dx = mob.x - me.x, dz = mob.z - me.z;
  const length = Math.hypot(dx, dz);
  const forward = Number(bot.getControlState("forward")) - Number(bot.getControlState("back"));
  const right = Number(bot.getControlState("right")) - Number(bot.getControlState("left"));
  const step = me.offset(right * Math.cos(yaw) - forward * Math.sin(yaw), 0, -forward * Math.cos(yaw) - right * Math.sin(yaw));
  const aheads = bot.getControlState("jump") ? JUMP_AHEAD : SPRINT_AHEAD;
  const behind = length > 0.1 && me.distanceTo(mob) <= 5 && edgeToward(me.offset(-dx, 0, -dz), [0.4, 0.9, 1.4, 1.9]);
  const ahead = edgeToward(mob, aheads) || edgeToward(step, aheads) || edgeToward(me.plus(velocity), STEP_AHEAD);
  if (!behind && !ahead) return null;
  if (length < 0.1) return "hold";

  // Facing the mob, take a short step away from the lip. Require level
  // ground all the way, including room to stop, without jumping or digging.
  const level = (x: number, z: number): boolean => {
    for (const d of [0.35, 0.75, 1.15, 1.55]) {
      const p = me.offset(x * d / length, 0.05, z * d / length).floored();
      const floor = bot.blockAt(p.offset(0, -1, 0));
      if (floor?.boundingBox !== "block" || /magma|campfire|cactus|powder_snow/.test(floor.name)) return false;
      for (const dy of [0, 1]) {
        const b = bot.blockAt(p.offset(0, dy, 0));
        if (b?.boundingBox !== "empty" || LIQUID.test(b.name) || /fire|berry_bush/.test(b.name)) return false;
      }
    }
    return true;
  };
  if (behind && !ahead && length > 1.5 && level(dx, dz)) return "forward";
  if (!behind && edgeToward(mob, STEP_AHEAD) && level(-dx, -dz)) return "back";
  if (behind || !edgeToward(mob, aheads)) {
    if (level(-dz, dx)) return "right";
    if (level(dz, -dx)) return "left";
  }
  return "hold";
}
