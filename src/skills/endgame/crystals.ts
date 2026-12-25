import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import type { Entity } from "prismarine-entity";
import { bot } from "../../core/body";
import { breathClearance } from "../../core/dragonBreath";
import { unsafeEndAim } from "../../core/endGaze";
import { isCommandCancelled } from "../../core/commandContext";
import { STOP_COLLECTING } from "../../core/limits";
import { setHurry } from "../../core/movements";
import { isAnyReflexActive } from "../../core/reflexes";
import {
  breakBlock,
  cancelBowDraw,
  equipItem,
  goTo,
  knownBlock,
  lookAt,
  lookToward,
  pillarUp,
  placeBlockAt,
  stopUsingItem,
  useHeldItemToward,
  withinReach,
} from "../../core/primitives";
import { canSeePoint, type SightWorld } from "../../actions/sight";
import { isArmorPiece, wornArmor } from "../../actions/armor";
import { CLIMB } from "../tripGear";
import { safeOnIsland } from "./geometry";
import { count, dimensionNow, endgame, noteEndgame } from "./state";

const at = (p: Vec3) => knownBlock(p)?.name;
const here = () => bot.entity.position;
const stopped = () => isCommandCancelled() || !bot.entity || bot.health <= 10 || dimensionNow() !== "the_end" || isAnyReflexActive();
export const cloud = (p: Vec3) => Object.values(bot.entities).some((e) => e.name === "area_effect_cloud" && Math.abs(e.position.y - p.y) <= 4 && e.position.xzDistanceTo(p) < breathClearance(e));
const axes = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];
const nearBreath = () => cloud(here());

export const armored = () => wornArmor().some(isArmorPiece);
export const liveCrystals = () => Object.values(bot.entities).filter(
  (e) => e.name === "end_crystal" && e.isValid && Math.hypot(e.position.x, e.position.z) < 55,
);

export function surface(x: number, z: number): Vec3 | null {
  for (let y = 85; y >= 48; y--) {
    const p = new Vec3(x, y, z);
    if (at(p) !== "air") continue;
    if (at(p.offset(0, -1, 0)) === "end_stone" && safeOnIsland(p, "end_stone") && at(p.offset(0, 1, 0)) === "air" && !cloud(p))
      return p;
  }
  return null;
}

// Integrate a fully drawn arrow in game ticks, with drag and gravity.
// Choose the low arc and check the whole flight, including the cage opening.
export function bowArc(from: Vec3, to: Vec3): Vec3[] | null {
  const delta = to.minus(from);
  const range = Math.hypot(delta.x, delta.z);
  if (range < 1 || range > 90) return null;
  const path = (angle: number) => {
    let speed = 3 * Math.cos(angle),
      rise = 3 * Math.sin(angle),
      x = 0,
      y = 0;
    const points = [from];
    for (let tick = 0; tick < 90 && x < range; tick++) {
      const t = Math.min(1, (range - x) / speed);
      y += rise * t;
      x += speed * t;
      points.push(from.offset((delta.x * x) / range, y, (delta.z * x) / range));
      rise = rise * 0.99 - 0.05;
      speed *= 0.99;
    }
    return { points, x, y };
  };
  let lo = -Math.PI / 3,
    hi = Math.PI / 3;
  for (let i = 0; i < 16; i++) {
    const angle = (lo + hi) / 2;
    if (path(angle).y < delta.y) lo = angle;
    else hi = angle;
  }
  const flight = path(hi);
  return flight.x >= range - 0.01 && Math.abs(flight.y - delta.y) < 0.1 ? flight.points : null;
}

// Position packets keep arriving during the draw. The last velocity
// packet alone can be much older than the dragon's last turn.
function shot(from: Vec3, point: Vec3, motion?: Vec3): Vec3[] | null {
  let arc = bowArc(from, point);
  if (motion) {
    for (let i = 0; i < 3 && arc; i++) {
      // Two ticks for the final look, then the arrow's flight.
      arc = bowArc(from, point.plus(motion.scaled(arc.length + 1)));
    }
  }
  if (!arc || arc.some((p, i, path) => i > 0 && (!knownBlock(p.floored()) ||
      !canSeePoint(bot.world as unknown as SightWorld, path[i - 1]!, p, 4)))) return null;
  return arc;
}

export async function fireBow(target: Entity, point: Vec3, flying?: () => boolean): Promise<boolean> {
  if (stopped() || !target.isValid || !count("arrow") || !count("bow") || nearBreath()) return false;
  if (!flying && here().distanceTo(point) < 14) return false;
  const from = here().offset(0, 1.52, 0);
  const arc = shot(from, point);
  if (!arc || !(await equipItem("bow")).ok || stopped() || !target.isValid) return false;
  const aimAt = (path: Vec3[]) => here().offset(0, 1.62, 0).plus(path[1]!.minus(path[0]!).scaled(10));
  let aim = aimAt(arc);
  if (unsafeEndAim(bot, aim)) return false;
  const ready = () => !stopped() && !nearBreath() && target.isValid && armored() && bot.heldItem?.name === "bow" &&
    (!flying || (flying() && !liveCrystals().length)) && !unsafeEndAim(bot, aim) &&
    Math.abs(bot.entity.pitch - Math.atan2(aim.y - here().y - 1.62, here().xzDistanceTo(aim))) < 0.04;
  if (!(await useHeldItemToward(aim, ready)).ok) return false;
  const connection = bot;
  let release = false;
  try {
    let sample = target.position.clone();
    for (let tick = 1; tick <= 21; tick++) {
      await bot.waitForTicks(1);
      if (bot !== connection || !ready()) return false;
      if (!flying) continue;
      if (tick === 13) sample = target.position.clone();
      if (tick === 19) {
        const motion = target.position.minus(sample).scaled(1 / 6);
        const path = shot(here().offset(0, 1.52, 0), target.position.offset(0, 2, 0), motion);
        if (!path) return false;
        aim = aimAt(path);
        if (unsafeEndAim(bot, aim) || !(await lookAt(aim)).ok) return false;
      }
    }
    release = true;
  } finally {
    if (bot === connection) {
      if (release) stopUsingItem();
      else cancelBowDraw();
      if (!stopped()) await lookToward(bot.entity.yaw, -Math.PI / 3);
    }
  }
  if (flying) console.log("End dragon: released an arrow.");
  await bot.waitForTicks(flying ? 3 : arc.length + 5);
  return true;
}

export function cageBars(base: Vec3, axis: Vec3): Vec3[] {
  return [0, 1, 2].map((y) => base.plus(axis.scaled(2)).offset(0, y, 0));
}

async function settled(): Promise<boolean> {
  for (let i = 0; i < 24 && !isCommandCancelled(); i++) {
    await bot.waitForTicks(1);
    if (bot.entity?.onGround) return true;
  }
  return false;
}

// Always come back down before shooting. Only remove the column recorded
// under our feet, with a solid landing one block below each dig.
export async function descend(): Promise<boolean> {
  const foot = endgame().endPillar;
  if (!foot) return true;
  for (let i = 0; i < 64 && !isCommandCancelled() && dimensionNow() === "the_end" && bot.health > 0; i++) {
    const p = here().floored();
    if (p.y <= foot.y || p.x !== foot.x || p.z !== foot.z) {
      if (!bot.entity.onGround || !safeOnIsland(p, at(p.offset(0, -1, 0)) ?? null)) return false;
      await noteEndgame({ endPillar: undefined });
      return true;
    }
    const below = p.offset(0, -1, 0);
    const landing = below.offset(0, -1, 0);
    const standing = () => bot.entity?.onGround && here().floored().equals(p) && CLIMB.includes(at(below) ?? "");
    if (!standing()) {
      console.log(`End cage: waiting at ${p} above ${at(below)}, grounded ${bot.entity.onGround}.`);
      return false;
    }
    // The dragon can remove the middle of the column. Replace only the
    // next missing step, attached to the block we still stand on.
    if (landing.y >= foot.y && at(landing) === "air") {
      const stone = CLIMB.find(n => count(n));
      if (!stone) return false;
      const repair = await placeBlockAt(stone, landing, { against: new Vec3(0, 1, 0), exactly: true });
      console.log(`End cage: repair at ${landing} ${repair.ok ? at(landing) : repair.reason}.`);
      if (!repair.ok || isCommandCancelled() || dimensionNow() !== "the_end" || !standing()) return false;
    }
    if (![...CLIMB, "end_stone"].includes(at(landing) ?? "")) {
      console.log(`End cage: no safe landing on ${at(landing)} at ${landing}.`);
      return false;
    }
    const dig = await breakBlock(below);
    if (!dig.ok || !(await settled()) || here().floored().y !== p.y - 1) {
      console.log(`End cage: descent from ${p} stopped at ${here().floored()} (${dig.ok ? "landing" : dig.reason}).`);
      return false;
    }
  }
  return false;
}

async function openCage(crystal: Entity, base: Vec3, axis: Vec3): Promise<boolean> {
  const side = base.plus(axis.scaled(5));
  // A fall can leave part of the last column in place. Both adjacent
  // columns still put the same window within reach.
  const unsafe = () => stopped() || nearBreath() || bot.health < STOP_COLLECTING.dragon.minHealth || !crystal.isValid;
  if (unsafe() || !count("diamond_pickaxe", "iron_pickaxe")) return false;
  let foot: Vec3 | null = null;
  const connection = bot;
  setHurry(connection, "cage", true);
  try {
    for (const n of [0, 1, -1]) {
      if (unsafe()) return false;
      const p = surface(side.x - n * axis.z, side.z + n * axis.x);
      if (!p || p.y > base.y || base.y - p.y > 48 || count(...CLIMB) < base.y - p.y ||
          !Array.from({ length: base.y - p.y }, (_, i) => at(p.offset(0, i + 2, 0))).every(name => name === "air")) continue;
      const walk = await goTo(new pf.goals.GoalBlock(p.x, p.y, p.z), { timeoutMs: 18000, stopWhen: unsafe });
      if (walk.ok && !unsafe() && await settled() && here().floored().equals(p)) {
        foot = p;
        break;
      }
      if (stopped()) return false;
      console.log(`End cage: stopped at ${here().floored()} on the way to ${p} (${walk.ok ? "short" : walk.reason}).`);
    }
  } finally {
    setHurry(connection, "cage", false);
  }
  if (!foot || unsafe()) {
    if (!unsafe()) console.log(`End cage: no clear approach to ${base} from ${side}.`);
    return false;
  }
  console.log(`End cage: climbing from ${foot} to open the bars at ${base}.`);
  await noteEndgame({ endPillar: foot });
  let opened = false;
  try {
    while (here().floored().y < base.y && crystal.isValid && !stopped() && armored() && !nearBreath()) {
      const p = here().floored();
      const stone = CLIMB.find((n) => count(n));
      if (!stone || p.x !== foot.x || p.z !== foot.z || !bot.entity.onGround || at(p.offset(0, 2, 0)) !== "air") break;
      if (!(await pillarUp(stone)).ok || !(await settled()) || here().floored().y !== p.y + 1) break;
    }
    const bars = cageBars(base, axis);
    for (const bar of bars) {
      if (stopped() || !armored() || nearBreath() || !crystal.isValid || !withinReach(bar)) break;
      if (at(bar) === "iron_bars" && !(await breakBlock(bar)).ok) break;
    }
    opened = bars.every((p) => at(p) === "air");
  } finally {
    await descend();
  }
  return opened && !endgame().endPillar;
}

// If a crystal is behind bars, cut a window on the side facing the island
// centre. Shoot through it from the ground well outside the blast radius.
export async function clearCrystals(deadline: number): Promise<void> {
  const targets = liveCrystals();
  console.log(`End crystals: ${targets.length} in sight from ${here().floored()}, health ${bot.health.toFixed(1)}, food ${bot.food}.`);
  const caged = (e: Entity) => axes.some((d) => cageBars(e.position.floored().offset(0, -1, 0), d).some((p) => at(p) === "iron_bars"));
  targets.sort((a, b) => Number(caged(a)) - Number(caged(b)));
  for (const target of targets) {
    if (stopped() || !armored() || nearBreath() || Date.now() >= deadline || endgame().endPillar || !count("arrow") || !count("bow")) return;
    if (!target.isValid) continue;
    const base = target.position.floored().offset(0, -1, 0);
    const inward = [...axes].sort((a, b) => a.dot(base) - b.dot(base))[0]!;
    const cage = caged(target);
    if (cage && cageBars(base, inward).some((p) => at(p) === "iron_bars") && !(await openCage(target, base, inward))) continue;
    for (const range of [0, 38, 46, 32]) {
      if (!target.isValid || stopped() || !armored() || nearBreath() || Date.now() >= deadline || endgame().endPillar) break;
      if (range) {
        const spot = base.plus(inward.scaled(range));
        const p = surface(spot.x, spot.z);
        if (!p || !(await goTo(new pf.goals.GoalBlock(p.x, p.y, p.z), { timeoutMs: 14000, stopWhen: nearBreath })).ok) continue;
      }
      if (await fireBow(target, target.position.offset(0, 1.3, 0)))
        console.log("End crystal", target.id, target.isValid ? "still present" : "no longer visible");
    }
  }
}
