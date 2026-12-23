// The raised frame has a pool beneath it and two troughs beside the stairs.
// Replace lava from the dry rim, including flowing cells inside the room.
import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { bot } from "../../core/body";
import { isCommandCancelled } from "../../core/commandContext";
import { diggingOnly, placingOnly, setStepRule } from "../../core/movements";
import { goTo, knownBlock, placeBlockAt, withinReach } from "../../core/primitives";
import { fail, ok, type ActionResult } from "../../core/result";
import { CLIMB } from "../tripGear";
import { STOP_COLLECTING } from "../../core/limits";
import { count, dimensionNow, endgame, noteEndgame } from "./state";

const cardinal = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];
const supports = [...cardinal, new Vec3(0, -1, 0)];

/** Bound the scan by the actual stairs. Never follow a leak into an adjoining cave. */
export function roomLava(c: Vec3, name: (p: Vec3) => string | undefined): Vec3[] | null {
  const front = cardinal.find((d) =>
    [4, 5, 6].some((i) => [-2, -1, 0].some((y) => name(c.plus(d.scaled(i)).offset(0, y, 0)) === "stone_brick_stairs")),
  );
  if (!front) return null;
  const lava: Vec3[] = [];
  for (let depth = -4; depth <= 9; depth++)
    for (let side = -5; side <= 5; side++)
      for (let y = -3; y <= 2; y++) {
        const p = c.plus(front.scaled(depth)).offset(-front.z * side, y, front.x * side);
        const block = name(p);
        if (!block) return null;
        if (block === "lava") lava.push(p);
      }
  return lava;
}

const dry = (p: Vec3) =>
  knownBlock(p.offset(0, -1, 0))?.boundingBox === "block" &&
  [p, p.offset(0, 1, 0)].every((q) => /^(air|cave_air|torch|wall_torch)$/.test(knownBlock(q)?.name ?? ""));

async function fillFromRim(c: Vec3, p: Vec3): Promise<boolean> {
  const choices = supports.filter((d) => {
    const b = knownBlock(p.plus(d));
    return b?.boundingBox === "block" && !b.name.startsWith("end_portal");
  });
  if (!choices.length) return false;
  const stand: Vec3[] = [];
  for (let dx = -3; dx <= 3; dx++)
    for (let dz = -3; dz <= 3; dz++)
      // The walkway is one block lower than the raised edge of the troughs.
      for (const height of [-2, -1]) {
        const q = new Vec3(p.x + dx, c.y + height, p.z + dz);
        if (Math.max(Math.abs(q.x - c.x), Math.abs(q.z - c.z)) <= 2 || !dry(q)) continue;
        if (choices.some((d) => q.offset(0, 1.62, 0).distanceTo(p.plus(d)) < 4.3)) stand.push(q);
      }
  const dist = (q: Vec3) => bot.entity.position.distanceTo(q.offset(0.5, 0, 0.5));
  stand.sort((a, b) => dist(a) - dist(b));
  for (const q of stand.slice(0, 6)) {
    if (isCommandCancelled() || dimensionNow() !== "overworld" || bot.health <= 10) return false;
    if (!bot.entity.position.floored().equals(q) && !(await goTo(new pf.goals.GoalBlock(q.x, q.y, q.z), { timeoutMs: 6000 })).ok)
      continue;
    if (knownBlock(p)?.name !== "lava" || isCommandCancelled() || dimensionNow() !== "overworld") return false;
    const stone = CLIMB.find((n) => count(n));
    if (!stone) return false;
    for (const against of choices) {
      if (!withinReach(p.plus(against)) || isCommandCancelled()) continue;
      await placeBlockAt(stone, p, { against, exactly: true });
      if (knownBlock(p)?.name === stone) return true;
    }
  }
  return false;
}

export async function removeRoomLava(c: Vec3): Promise<ActionResult> {
  const scan = () => roomLava(c, (p) => knownBlock(p)?.name);
  setStepRule("portalRim", ({ position: p }) => Math.abs(p.y - c.y) > 4 || Math.max(Math.abs(p.x - c.x), Math.abs(p.z - c.z)) > 2);
  try {
    return await diggingOnly(
      () => false,
      () =>
        placingOnly(
          () => false,
          async () => {
            for (let i = 0; i <= STOP_COLLECTING.dragon.portalStone && !isCommandCancelled() && dimensionNow() === "overworld"; i++) {
              const cells = scan();
              if (!cells) return fail("not_ready", "I can't confirm the portal room and stairs");
              if (!cells.length) {
                await bot.waitForTicks(32);
                if (isCommandCancelled() || dimensionNow() !== "overworld") break;
                if (scan()?.length !== 0) continue;
                await noteEndgame({ portalDry: true });
                console.log("Portal room: dry on both checks.");
                return ok();
              }
              if (endgame().portalDry !== false) {
                await noteEndgame({ portalDry: false });
                console.log("Portal room: found", cells.length, "lava blocks.");
              }
              if (!count(...CLIMB)) return fail("missing_items", "I need more stone for the portal room");
              cells.sort((a, b) => b.y - a.y || a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position));
              let filled = false;
              for (const p of cells) {
                if (await fillFromRim(c, p)) {
                  filled = true;
                  break;
                }
              }
              if (!filled) return fail("partial", "I couldn't seal the remaining portal room lava from dry ground");
            }
            return fail("interrupted", "the portal room needs another check");
          },
        ),
    );
  } finally {
    setStepRule("portalRim", null);
  }
}
