// A lower gate connects to the tunnel through a ladder, so it needs no outside doors.
import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import { bot } from "../../core/body";
import { isProtected } from "../../core/movements";
import { bodyReaches, breakBlock, goTo, knownBlock, placeBlockAt, withinReach } from "../../core/primitives";
import { isAnyReflexActive } from "../../core/reflexes";
import { CLIMB } from "../tripGear";
import { portalFrame } from "./geometry";
import { buildingBlock, landingRoom, strongStone } from "./portalSite";
import { dimensionNow, type Shortcut } from "./state";

const name = (p: Vec3) => knownBlock(p)?.name ?? "";
const air = (p: Vec3) => /^(air|cave_air)$/.test(name(p));
const strong = (p: Vec3) => strongStone(name(p));
const rock = /^(netherrack|nether_quartz_ore|soul_sand|soul_soil)$/;
const faces = [new Vec3(0, -1, 0), new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1), new Vec3(0, 1, 0)];

/** Work from the ladder exit and a second covered spot beside it, never from the cavern. */
export async function encloseLanding(link: Shortcut, turnBack: () => boolean): Promise<boolean> {
  const way = link.way;
  if (!way?.open) return false;
  const { at, shell } = landingRoom(link.far, way.exit);
  const exit = at(0, 1, 0), beside = at(1, 1, 0);
  const shaft = at(0, 2, 0);
  const { frame, inside } = portalFrame(link.far.inner, link.far.axis);
  const intact = () => frame.every(p => name(new Vec3(p.x, p.y, p.z)) === "obsidian") &&
    inside.every(p => name(new Vec3(p.x, p.y, p.z)) === "nether_portal") &&
    [0, 1, 2, 3, 4].every(h => name(shaft.offset(0, h, 0)) === "ladder") &&
    [exit, shaft].every(p => knownBlock(p.offset(0, -1, 0))?.boundingBox === "block") &&
    air(exit) && air(exit.offset(0, 1, 0));
  const stop = () => !bot.entity || dimensionNow() !== "the_nether" || turnBack() || isAnyReflexActive();
  if (stop() || exit.distanceTo(at(0, 0, 0)) !== 1 || !exit.equals(new Vec3(way.exit.x, way.exit.y, way.exit.z)) ||
      !shaft.equals(new Vec3(way.shaft.x, way.shaft.bottom, way.shaft.z)) || !intact()) return false;
  const stand = async (p: Vec3) => {
    if (stop() || !air(p) || !air(p.offset(0, 1, 0)) || knownBlock(p.offset(0, -1, 0))?.boundingBox !== "block") return false;
    if (!bot.entity.position.floored().equals(p))
      await goTo(new pf.goals.GoalBlock(p.x, p.y, p.z), { stopWhen: stop });
    return !stop() && bot.entity.onGround && bot.entity.position.floored().equals(p);
  };
  const clear = async (p: Vec3) => air(p) || (!stop() && !isProtected(p) && CLIMB.includes(name(p)) &&
    (await breakBlock(p)).ok && air(p));
  const put = async (p: Vec3) => {
    if (strong(p)) return true;
    if (stop() || isProtected(p) || bodyReaches(bot.entity.position, [p.offset(0, 1, 0), p])) return false;
    const stone = buildingBlock("");
    const against = faces.find(d => {
      const q = p.plus(d);
      return withinReach(q) && knownBlock(q)?.boundingBox === "block" && !/gravel|sand$/.test(name(q));
    });
    if (!stone || !against) return false;
    if (!air(p)) {
      if (!rock.test(name(p)) || !withinReach(p) || /^(gravel|sand)$/.test(name(p.offset(0, 1, 0)))) return false;
      if (!(await breakBlock(p)).ok || !air(p)) return false;
    }
    if (stop()) return false;
    await placeBlockAt(stone, p, { against, exactly: true });
    return strong(p);
  };

  // Extend the two-block-high exit by one cell before opening its side wall.
  // The end cap stays until the outside walls and roof have been checked.
  const cap = at(2, 1, 0);
  if (!(await stand(exit))) return false;
  const remaining = () => shell.filter(p => !strong(p));
  console.log(`Stronghold portal: ${remaining().length} of ${shell.length} stone blocks left around the gate.`);
  if (!shell.every(strong)) {
    for (const p of [at(1, 1, -1), at(2, 1, -1), at(1, 2, 0), at(1, 2, 1), at(0, 1, 2), at(1, 1, 2), cap, cap.offset(0, 1, 0)]) {
      if (!(await put(p))) return false;
    }
    if (!(await clear(beside.offset(0, 1, 0))) || !(await clear(beside))) return false;
    // The roof grows inwards from the walls. The other stance reaches the far corners.
    for (const p of [exit, beside, exit, beside]) {
      if (!(await stand(p))) return false;
      for (const q of shell) {
        if (stop()) return false;
        if (strong(q)) continue;
        await put(q);
      }
      if (shell.every(strong)) break;
    }
  }
  const gaps = remaining();
  if (gaps.length) {
    console.log(`Stronghold portal: ${gaps.length} gaps, first at ${gaps[0]} (${name(gaps[0]!)}).`);
    return false;
  }
  if (!(await stand(exit)) || !intact()) return false;
  for (const p of [beside, cap]) {
    if (!(await clear(p.offset(0, 1, 0))) || !(await clear(p))) return false;
  }
  const access = [beside, cap, at(3, 1, 0), at(0, -1, 0), at(1, -1, 0)];
  return !stop() && intact() && shell.every(strong) && strong(at(0, 1, 2)) &&
    access.every(p => air(p) && air(p.offset(0, 1, 0)) && strong(p.offset(0, -1, 0)));
}
