// Path: src/core/overGround.ts
// Work up on the ground (its fields, its trees): its walks go over the
// ground and round what's in the way, never through the ground. Otherwise a
// way dug under a fence can be shorter than the way round to its opening.

import { Vec3 } from "vec3";
import { bot } from "./body";
import { diggingOnly } from "./movements";
import { isOwnScaffold } from "./scaffold";

// Broken in passing, as a player would
const SOFT = /^([a-z_]+_leaves|short_grass|grass|tall_grass|fern|large_fern|dead_bush|vine)$/;

/** True for what a walk over the ground may break: leaves and plants, and its own scaffolding. Pure. */
export const mayBreakOverGround = (name: string, ownScaffold: boolean): boolean => ownScaffold || SOFT.test(name);

/** Runs `fn` with its walks digging no ground (walled in, its own way out still opens). What it breaks itself isn't a walk's. */
export const overGround = <T>(fn: () => Promise<T>): Promise<T> =>
  diggingOnly((p) => {
    const at = new Vec3(p.x, p.y, p.z);
    return mayBreakOverGround(bot.blockAt(at)?.name ?? "", isOwnScaffold(at));
  }, fn);
