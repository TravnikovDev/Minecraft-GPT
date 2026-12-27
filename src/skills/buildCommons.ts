// Path: src/skills/buildCommons.ts
import pf from "mineflayer-pathfinder";
import { cellOf, type House } from "../building/design";
import { countPieces } from "../building/materials";
import { holds, waysToPlace, fallbackWays, OFFSET, type P3 } from "../building/pieces";
import { isCommandCancelled } from "../core/commandContext";
import { goTo, knownBlock } from "../core/primitives";
import { isOwnScaffold } from "../core/scaffold";
import { fail, ok, type Failed, type ActionResult } from "../core/result";

// A hanging light needs the roof first. Eaves extend sideways from a beam.
// Revisit unsupported pieces as the frame goes up, even within the same layer.
export async function buildCommons(site: P3, plan: House, wood: string, approach: P3, safe: (p: P3) => boolean): Promise<ActionResult<{ did: number; left: number }>> {
  const { isInPlace, putIn, worldOf, clearScaffolding } = await import("../building/construct");
  const { bring } = await import("../building/supply");
  const walk = () => goTo(new pf.goals.GoalNear(approach.x, approach.y, approach.z, 2));
  const there = await walk();
  if (!there.ok) return there;
  const remaining = () => [...plan.cells.keys()].filter(k => !isInPlace(site, plan, k));
  const missing = remaining().sort((a, b) => cellOf(a).y - cellOf(b).y);
  if (!missing.length) return ok({ did: 0, left: 0 });
  const load = await bring(countPieces(missing.map(k => plan.cells.get(k)!)), wood, "square");
  if (load.smelting) return load.smelting;
  if (isCommandCancelled()) return fail("aborted", "stopped");
  const back = await walk();
  if (!back.ok) return back;
  const pending = new Set(missing);
  let did = 0;
  let last: Failed | undefined;
  while (pending.size) {
    const before = pending.size;
    for (const k of pending) {
      if (isCommandCancelled()) return fail("aborted", "stopped");
      if (isInPlace(site, plan, k)) {
        pending.delete(k);
        continue;
      }
      const piece = plan.cells.get(k)!;
      const target = worldOf(site, cellOf(k));
      const supported = [...waysToPlace(piece), ...fallbackWays(piece)].some(({ against }) => {
        const { x, y, z } = OFFSET[against];
        const b = knownBlock(target.offset(x, y, z));
        return b && b.boundingBox !== "empty" && holds(b.name);
      });
      if (!supported) continue;
      if (!safe(target) || (!/^(air|cave_air|snow|short_grass|grass)$/.test(knownBlock(target)?.name ?? "") && !isOwnScaffold(target))) return fail("occupied", "the site is no longer clear");
      const put = await putIn(site, plan, k);
      pending.delete(k);
      if (isInPlace(site, plan, k)) did++;
      else if (!put.ok) last = put;
    }
    if (before === pending.size) break;
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");
  await clearScaffolding(site, plan, () => !isCommandCancelled());
  const left = remaining().length;
  if (left && !did) return last ?? fail("no_support", `${left} pieces still need support`);
  return ok({ did, left });
}
