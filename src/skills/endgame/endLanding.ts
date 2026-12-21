// Stay on the platform or on a finished row. A return regenerates the platform,
// so the whole shelter and its entrance must be beyond its western edge.
import { Vec3 } from "vec3";
import { bot } from "../../core/body";
import { isCommandCancelled } from "../../core/commandContext";
import { isAnyReflexActive } from "../../core/reflexes";
import { breakBlock, knownBlock, lookAt, placeBlockAt, setControl } from "../../core/primitives";
import { fail, ok, type ActionResult } from "../../core/result";
import { CLIMB } from "../tripGear";
import { count, dimensionNow, endgame, noteEndgame } from "./state";

const name = (p: Vec3) => knownBlock(p)?.name ?? "";
const footing = (p: Vec3) => ["obsidian", "end_stone", ...CLIMB].includes(name(p));
const open = (p: Vec3) => /^(air|cave_air)$/.test(name(p));
const stop = () => isCommandCancelled() || !bot.entity || dimensionNow() !== "the_end" || bot.health <= 10 || isAnyReflexActive();
const wait = () => new Promise<void>((resolve) => setTimeout(resolve, 50));
const sides = [-1, 1];
const square = (c: Vec3, radius: number): Vec3[] => {
  const cells: Vec3[] = [];
  for (let x = -radius; x <= radius; x++) for (let z = -radius; z <= radius; z++) cells.push(c.offset(x, 0, z));
  return cells;
};

async function fill(p: Vec3): Promise<boolean> {
  if (footing(p)) return true;
  const block = ["end_stone", ...CLIMB].find((b) => count(b));
  if (!block || stop() || !open(p)) return false;
  return (await placeBlockAt(block, p)).ok && footing(p);
}

async function clear(p: Vec3): Promise<boolean> {
  if (open(p)) return true;
  if (stop() || name(p) !== "end_stone") return false;
  return (await breakBlock(p)).ok && open(p);
}

const safe = (p: Vec3) => footing(p.offset(0, -1, 0)) && open(p) && open(p.offset(0, 1, 0));
const finished = (p: Vec3) => safe(p) && (p.x >= 98 || sides.every((z) => footing(p.offset(0, -1, z)) && footing(p.offset(0, 0, z))));

// No path search over the void. Stay crouched and aim down at the next centre.
async function step(p: Vec3): Promise<boolean> {
  const goal = p.offset(0.5, 0, 0.5);
  const close = () => bot.entity.position.distanceTo(goal) < 0.24;
  if (stop() || !bot.entity.onGround || !finished(p) || bot.entity.position.distanceTo(goal) > 1.8) return false;
  if (!(await lookAt(goal)).ok || stop()) return false;
  setControl("sneak", true);
  try {
    await wait();
    for (let tick = 0; tick < 34 && !stop() && !close(); tick++) {
      const here = bot.entity.position.floored();
      if (!finished(p) || !safe(here) || here.y !== p.y || !bot.entity.onGround || bot.entity.position.distanceTo(goal) > 1.8) return false;
      setControl("forward", true);
      await wait();
    }
    setControl("forward", false);
    await wait();
    await wait();
    return !stop() && bot.entity.onGround && bot.entity.position.floored().equals(p) && finished(p);
  } finally {
    setControl("forward", false);
    setControl("sneak", false);
  }
}

// Leave an unbroken shell of End stone and a single two-high entrance to the east.
function shell(c: Vec3): boolean {
  return square(c, 2).every((p) => {
    if (name(p.offset(0, -1, 0)) !== "end_stone" || name(p.offset(0, 2, 0)) !== "end_stone") return false;
    const edge = Math.max(Math.abs(p.x - c.x), Math.abs(p.z - c.z)) === 2;
    if (p.x === c.x + 2 && p.z === c.z) return safe(p);
    return !edge || (name(p) === "end_stone" && name(p.offset(0, 1, 0)) === "end_stone");
  });
}

async function shelter(c: Vec3): Promise<ActionResult> {
  for (const p of square(c, 1).sort((a, b) => a.distanceTo(c) - b.distanceTo(c))) {
    if (stop() || !shell(c) || !(await clear(p.offset(0, 1, 0))) || !(await clear(p))) return fail("partial", "I stopped opening the shelter");
  }
  if (stop() || !shell(c) || !square(c, 1).every(safe) || !bot.entity.position.floored().equals(c))
    return fail("partial", "I couldn't confirm the shelter and its exit");
  await noteEndgame({ endShelter: { x: c.x, y: c.y, z: c.z } });
  return ok();
}

export async function prepareLanding(): Promise<ActionResult> {
  if (dimensionNow() !== "the_end" || !endgame().endVisited) return fail("refused", "I'm not in the End");
  for (let i = 0; i < 60 && !stop() && !bot.entity.onGround; i++) await wait();
  if (stop() || !bot.entity.onGround) return fail("interrupted", "waiting for solid ground");
  const here = bot.entity.position.floored();
  const platform = new Vec3(100, here.y, 0);
  const onPad = Math.abs(here.x - 100) <= 2 && Math.abs(here.z) <= 2;
  if (onPad) {
    if (!square(platform, 2).every((p) => name(p.offset(0, -1, 0)) === "obsidian"))
      return fail("not_ready", "I can't confirm the obsidian platform");
    await noteEndgame({ endPlatform: platform, endShelter: undefined });
    for (let i = 0; i < 2 && !stop() && bot.entity.position.floored().z !== 0; i++) {
      const p = bot.entity.position.floored();
      if (!(await step(p.offset(0, 0, -Math.sign(p.z))))) return fail("partial", "I couldn't line up on the platform");
    }
  } else if (endgame().endPlatform?.y !== here.y || here.z !== 0 || here.x < 20 || here.x > 97 || !safe(here)) {
    return fail("not_ready", "I'm off the known crossing");
  }
  // A restart may find a half-dug shelter. Inspect the roof before replacing the curbs.
  for (let x = here.x; x >= 20; x--) {
    const row = new Vec3(x, here.y, 0);
    if (stop()) return fail("interrupted", "stopped on the crossing");
    if (x <= 95 && bot.entity.position.floored().equals(row) && shell(row)) return shelter(row);
    if (x < 98) {
      if (!(await fill(row.offset(0, -1, 0))) || !(await clear(row.offset(0, 1, 0))) || !(await clear(row)))
        return fail("partial", "the next row has no clear path with solid footing");
      for (const side of sides) {
        if (!(await fill(row.offset(0, -1, side))) || !(await fill(row.offset(0, 0, side))))
          return fail("partial", "the edge of the crossing isn't closed yet");
      }
    }
    if (!(await step(row))) return fail("partial", "I couldn't stand on the next finished row");
    if (x <= 95 && shell(row)) return shelter(row);
  }
  return fail("not_found", "no solid roof for a shelter under the island");
}
