// Path: src/actions/edges.ts
// Where a fight mustn't take it: down into a ravine or into water after a
// mob, or over an edge on its way to one. In the water it can't step back
// from a creeper, and it may have no way up again.

import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import { bot } from "../core/body";

// A mob this close is fought wherever it stands
const RIGHT_HERE = 3.5;
// Further down than this, it isn't gone after
const MOST_DOWN = 3;
// A step down is at most this deep
const MOST_STEP = 2;

const LIQUID = /^(water|bubble_column|lava)$/;
const isLiquidAt = (p: { x: number; y: number; z: number }): boolean => LIQUID.test(bot.blockAt(new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)))?.name ?? "");

/** True for a mob it doesn't go after: well below it, or in the water while it's on land (one right here is fought all the same). */
export function downOrWet(e: Entity): boolean {
  const me = bot.entity.position;
  if (typeof bot.blockAt !== "function" || e.position.distanceTo(me) <= RIGHT_HERE) return false;
  return me.y - e.position.y > MOST_DOWN || (isLiquidAt(e.position) && !isLiquidAt(me));
}

/** True when its next step towards `to` would take it over an edge, or into water or lava (swimming already, there's none). */
export function edgeToward(to: { x: number; z: number }): boolean {
  const me = bot.entity.position;
  const far = Math.hypot(to.x - me.x, to.z - me.z);
  if (typeof bot.blockAt !== "function" || far < 0.1 || isLiquidAt(me)) return false;
  const y = Math.floor(me.y + 0.1);
  for (const ahead of [0.7, 1.3]) {
    const x = Math.floor(me.x + ((to.x - me.x) / far) * ahead);
    const z = Math.floor(me.z + ((to.z - me.z) / far) * ahead);
    const at = (dy: number) => bot.blockAt(new Vec3(x, y + dy, z));
    // A wall or a step up: it won't get over an edge through that
    if (at(0)?.boundingBox === "block") return false;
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
