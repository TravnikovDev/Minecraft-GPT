// Path: src/skills/entranceLights.ts
import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { shelterEntrance, shelterPlace } from "../actions/building";
import { stairShed } from "../building/commons";
import { cellOf } from "../building/design";
import { isPiece, type P3 } from "../building/pieces";
import { isCommandCancelled } from "../core/commandContext";
import { forbiddenAt } from "../core/forbidden";
import { inOwnPassage, protectedBy, protectCells } from "../core/movements";
import { goTo, knownBlock } from "../core/primitives";
import { fail, ok, type ActionResult } from "../core/result";
import { getPlaces, updateMemory } from "../managers/persistenceManager";
import { isOwnScaffold } from "../core/scaffold";
import { gameDay } from "../planner/diary";
import { buildCommons } from "./buildCommons";

const woodUsed = () => shelterPlace(false)?.details?.["shedWood"];
const empty = /^(air|cave_air|snow|short_grass|grass)$/;
const clear = (at: P3): boolean => {
  const owner = protectedBy(at);
  return (!owner || owner === "shelter" || owner === "shed") && !inOwnPassage(at) && !forbiddenAt(at);
};

function inspect(wood: string) {
  const top = shelterEntrance();
  if (!top) return null;
  const { house, site } = stairShed(top, wood);
  const cells = [];
  let left = 0;
  for (const [k, piece] of house.cells) {
    const p = cellOf(k);
    const at = new Vec3(site.x + p.x, site.y + p.y, site.z + p.z);
    cells.push(at);
    const b = knownBlock(at);
    if (!b) return null;
    // Keep an earlier pair of stone posts and their torches inside the gable.
    if (Math.abs(at.x - top.x) + Math.abs(at.z - top.z) === 1 &&
        (at.x - top.x) * top.away.x + (at.z - top.z) * top.away.z === 0 &&
        ((p.y <= 3 && b.name === "cobblestone") || (p.y === 4 && b.name === "torch"))) piece.block = b.name;
    if (isPiece(piece, b.name, b.getProperties())) continue;
    if ((!empty.test(b.name) && !isOwnScaffold(at)) || !clear(at)) return null;
    if (p.y === 1) {
      const base = knownBlock(at.offset(0, -1, 0));
      if (base?.boundingBox !== "block" || /_stairs$|_slab$|_fence$|_wall$|chest|farmland/.test(base.name)) return null;
    }
    left++;
  }
  return { site, house, cells, left };
}

export function entranceLightsLeft(): number | null {
  if (!shelterEntrance() || gameDay() < 3) return 0;
  const wood = woodUsed();
  if (typeof wood !== "string") return 1;
  const shed = inspect(wood);
  if (shed) protectCells(shed.cells, "shed");
  return shed?.left ?? null;
}

export async function markEntrance(): Promise<ActionResult<unknown>> {
  const top = shelterEntrance();
  if (!top) return fail("not_found", "no shelter entrance");
  const approach = new Vec3(top.x, top.y, top.z).plus(top.away);
  const there = await goTo(new pf.goals.GoalNear(approach.x, approach.y, approach.z, 1));
  if (!there.ok) return there;
  const { woodKind } = await import("./roads");
  const saved = woodUsed();
  const wood = typeof saved === "string" ? saved : await woodKind();
  const shed = inspect(wood);
  if (!shed) return fail("occupied", "no clear footing for the shed over my stairs");
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (!shed.left) return ok();
  if (!saved) {
    // Preserve the shelter's original date. The square counts days from it.
    const room = shelterPlace(false);
    await updateMemory({ places: getPlaces().map(p => p === room ? { ...p, details: { ...p.details, shedWood: wood } } : p) });
  }
  protectCells(shed.cells, "shed");
  return buildCommons(shed.site, shed.house, wood, approach, clear);
}
