// Path: src/skills/entranceLights.ts
import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { shelterEntrance } from "../actions/building";
import { isCommandCancelled } from "../core/commandContext";
import { forbiddenAt } from "../core/forbidden";
import { inOwnPassage, protectedBy } from "../core/movements";
import { goTo, knownBlock, placeBlockAt } from "../core/primitives";
import { fail, ok, type ActionResult } from "../core/result";
import { gameDay } from "../planner/diary";
import { acquire } from "./acquire";
import { liveWorld } from "./world";

const POST = ["cobblestone", "cobblestone", "cobblestone", "torch"] as const;
type Piece = { at: Vec3; item: typeof POST[number] };

// Both posts stand beside the top step. Keep the full stair column open.
// Only add missing pieces. A tree, wall or other obstruction stays put.
function missing(): Piece[] | null {
  const top = shelterEntrance();
  if (!top || gameDay() < 3) return [];
  const needed: Piece[] = [];
  for (const side of [-1, 1]) {
    const foot = new Vec3(top.x + side * top.away.z, top.y, top.z + side * top.away.x);
    const ground = knownBlock(foot.offset(0, -1, 0));
    if (!ground) return null;
    if (ground.boundingBox !== "block" || /_stairs$|_slab$|_fence$|_wall$|chest|farmland/.test(ground.name)) continue;
    const post: Piece[] = [];
    for (const [i, item] of POST.entries()) {
      const at = foot.offset(0, i, 0);
      const block = knownBlock(at);
      if (!block) return null;
      if (block.name === item) continue;
      const owner = protectedBy(at);
      if (!/^(air|cave_air|snow|short_grass|grass)$/.test(block.name) || (owner && owner !== "shelter") || inOwnPassage(at) || forbiddenAt(at)) {
        post.length = 0;
        break;
      }
      post.push({ at, item });
    }
    needed.push(...post);
  }
  return needed;
}

export const entranceLightsLeft = (): number | null => missing()?.length ?? null;

export async function markEntrance(): Promise<ActionResult<unknown>> {
  const top = shelterEntrance();
  if (!top) return fail("not_found", "no shelter entrance");
  const approach = new Vec3(top.x, top.y, top.z).plus(top.away);
  const walk = () => goTo(new pf.goals.GoalNear(approach.x, approach.y, approach.z, 1));
  const there = await walk();
  if (!there.ok) return there;
  const pieces = missing();
  if (!pieces) return fail("unknown_block", "the top step is out of sight");
  if (!pieces.length) return ok();
  for (const item of new Set(pieces.map(p => p.item))) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    const got = await acquire(item, pieces.filter(p => p.item === item).length, liveWorld);
    if (!got.ok) return got;
  }
  const back = await walk();
  if (!back.ok) return back;
  let did = 0;
  for (const { at, item } of pieces) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    if (!missing()?.some(p => p.at.equals(at) && p.item === item)) continue;
    const placed = await placeBlockAt(item, at, { against: new Vec3(0, -1, 0), exactly: true });
    if (!placed.ok) return placed;
    if (knownBlock(at)?.name !== item) return fail("not_found", "missing entrance light or post");
    did++;
  }
  return ok({ did });
}
