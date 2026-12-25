// An open walk from the end of the sleeve. Positions are at foot height.
import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import { bot } from "../../core/body";
import { isCommandCancelled } from "../../core/commandContext";
import { setStepRule, setWalkingSurface } from "../../core/movements";
import { pathing } from "../../core/plugins";
import { bodyReaches, breakBlock, goTo, knownBlock, placeBlockAt, withinReach } from "../../core/primitives";
import { isAnyReflexActive } from "../../core/reflexes";
import type { P3 } from "./geometry";
import type { Stretch } from "./netherTunnels";
import { dimensionNow } from "./state";

const v = (p: P3) => new Vec3(p.x, p.y, p.z);
export const DECK_RADIUS = 7;
const OPEN_RIM = 2;
const solid = (p: Vec3) => knownBlock(p)?.boundingBox === "block";
const clear = (p: Vec3) => {
  const b = knownBlock(p);
  return b?.boundingBox === "empty" && !/water|lava|fire|vines/.test(b.name);
};
const footing = (p: Vec3) => {
  const b = knownBlock(p.offset(0, -1, 0));
  return b?.boundingBox === "block" && !/magma|soul_sand|fence|door|wall|slab|stairs/.test(b.name);
};

export const platformStep = (p: Vec3) => footing(p) && clear(p) && clear(p.offset(0, 1, 0));

function landing(bridge: Stretch, radius: number) {
  const across = [0, ...Array.from({ length: radius }, (_, i) => [i + 1, -i - 1]).flat()];
  const roofRadius = radius - OPEN_RIM;
  const dir = v(bridge.dir), side = v(bridge.side);
  const at = (i: number, w: number) => v(bridge.from).plus(dir.scaled(i)).plus(side.scaled(w))
    .offset(0, -Math.min(i, bridge.length - 1) * (bridge.down ?? 0), 0);
  const rows = Array.from({ length: bridge.length + across.length }, (_, i) =>
    (i < bridge.length ? [0, 1] : across).map(w => at(i, w)));
  const center = at(bridge.length + radius, 0);
  const deck = rows.slice(bridge.length).flat();
  const shelter = deck.filter(p => Math.max(Math.abs(p.x - center.x), Math.abs(p.z - center.z)) <= roofRadius);
  const roof = shelter.map(p => p.offset(0, 2, 0)).sort((a, b) => a.distanceTo(center) - b.distanceTo(center));
  return { radius, roofRadius, center, rows, deck, shelter, roof, dir, side };
}
// The old bridge and roof remain the way to the sleeve. On a high
// platform a second low roof at the foot of the steps keeps the sprint short.
export type ForestStairs = Stretch & { short?: boolean; levelSteps?: number };
export function platformPlan(bridge: Stretch, stairs?: ForestStairs, radius = DECK_RADIUS) {
  const top = landing(bridge, radius);
  const descent = stairs && landing(stairs, radius);
  const steps = descent && stairs ? descent.rows.slice(0, stairs.length) : [];
  const bottom = descent && !stairs?.short ? descent : top;
  const levels = bottom === top ? [top] : [top, bottom];
  const levelSteps = stairs?.levelSteps ?? 0;
  const rim = descent ? Array.from({ length: levelSteps }, (_, i) =>
    steps[0]!.map(p => p.minus(descent.dir.scaled(levelSteps - i)).offset(0, 1, 0))) : [];
  const rows = [...top.rows, ...rim, ...steps, ...(bottom === top ? [] : bottom.rows.slice(steps.length))];
  const access = stairs?.short ? [...rim.flat(), ...steps.flat()] : [];
  return { ...bottom, rows, levels, steps, access, bridgeLength: bridge.length, stairDir: descent?.dir };
}
export type Platform = ReturnType<typeof platformPlan>;

// Only extend the Nether walking rule over ground checked on this visit.
// Give the pathfinder the head cells too. It checks both on every step.
let ground = new Set<string>();
export function onForestWalk(p: P3): boolean {
  return ground.has(`${p.x},${p.y},${p.z}`);
}
export function forestWalk(cells: Vec3[] | null): void {
  ground = new Set();
  for (const p of cells ?? []) for (const y of [p.y, p.y + 1, p.y + 2]) ground.add(`${p.x},${y},${p.z}`);
  setWalkingSurface(cells);
  setStepRule("forest", cells ? b => onForestWalk(b.position) : null);
}

// The usual walk watchdog checks once a second. A fireball can
// cross the bridge in that time. Interrupt only this task's goal.
export async function platformWalk(goal: pf.goals.Goal, incoming: () => boolean, stopWhen?: () => boolean, timeoutMs = 10_000) {
  const connection = bot;
  const timer = setInterval(() => {
    if (bot === connection && !isAnyReflexActive() && pathing.currentGoal() === goal && incoming()) pathing.stopIf(goal);
  }, 40);
  try {
    return await goTo(goal, { timeoutMs, stopWhen, offLedge: true, climbedDown: true });
  } finally {
    clearInterval(timer);
  }
}

// Fire beside a step also keeps the pathfinder off it. Work from
// the nearest safe ground and never ask it to stand in the fire.
export async function clearPlatformFires(plan: Platform, stopped: () => boolean): Promise<boolean> {
  const { forgetLavaCells } = await import("./netherTrip");
  const floor = plan.rows.flat();
  const burning = (p: Vec3) => /^(soul_)?fire$/.test(knownBlock(p)?.name ?? "");
  const fires = new Map<string, Vec3>();
  for (const p of floor) {
    for (const q of [p, p.offset(1, 0, 0), p.offset(-1, 0, 0), p.offset(0, 0, 1), p.offset(0, 0, -1)]) {
      for (const y of [-1, 0, 1, 2]) {
        const at = q.offset(0, y, 0);
        if (burning(at)) fires.set(at.toString(), at);
      }
    }
  }
  forgetLavaCells();
  let out = 0;
  const distance = (p: Vec3) => p.distanceTo(bot.entity.position);
  for (const p of [...fires.values()].sort((a, b) => distance(a) - distance(b))) {
    if (stopped()) return false;
    if (!burning(p)) continue;
    if (!withinReach(p, 4)) {
      const usable = floor.filter(platformStep);
      const stands = usable.filter(q => q.offset(0, 1.12, 0).distanceTo(p) <= 4);
      if (!stands.length) return false;
      forestWalk(usable);
      const goal = new pf.goals.GoalCompositeAny(stands.map(q => new pf.goals.GoalBlock(q.x, q.y, q.z)));
      try {
        await platformWalk(goal, stopped);
      } finally {
        forestWalk(null);
      }
    }
    if (stopped()) return false;
    if (!burning(p)) continue;
    if (!withinReach(p) || !(await breakBlock(p, { allowWithoutHarvest: true })).ok || burning(p)) return false;
    forgetLavaCells();
    out++;
  }
  if (out) console.log(`Warped forest: put out ${out} fires on the walk.`);
  return true;
}

export async function buildPlatform(plan: Platform, stone: () => string | null, interrupted: () => boolean): Promise<boolean> {
  const { rows, center, levels, steps } = plan;
  const stopped = () => isCommandCancelled() || dimensionNow() !== "the_nether" || isAnyReflexActive() || interrupted();
  const walk = async (p: Vec3) => {
    const result = await platformWalk(new pf.goals.GoalBlock(p.x, p.y, p.z), interrupted, undefined, 40_000);
    if (!result.ok) console.log(`Warped forest: couldn't walk to ${p} from ${bot.entity.position} (${result.detail}).`);
    return result.ok;
  };
  const put = async (p: Vec3, against?: Vec3) => {
    if (solid(p)) return true;
    const item = stone();
    if (!item || stopped()) return false;
    const placed = await placeBlockAt(item, p, against ? { against, exactly: true } : {});
    if (!solid(p)) console.log(`Warped forest: couldn't place ${item} at ${p} (${placed.ok ? "missing after placement" : placed.detail}).`);
    return solid(p);
  };
  const remove = async (p: Vec3) => {
    if (stopped() || bodyReaches(bot.entity.position, [p])) return false;
    const result = await breakBlock(p, { allowWithoutHarvest: true });
    if (!result.ok) console.log(`Warped forest: couldn't clear ${p} (${result.detail ?? result.reason}).`);
    return result.ok && clear(p);
  };
  const under = new Set(levels.flatMap(level => level.shelter.map(p => p.toString())));
  const floor = rows.flat();
  const start = bot.entity.position.floored();

  const reach = async (p: Vec3) => {
    if ([p, p.offset(0, -1, 0), p.offset(0, 2, 0)].every(q => withinReach(q, 3.8))) return true;
    // A repair can start under the roof, on the far side of the
    // obstruction. Check the walking surface in both directions.
    const usable = floor.filter(platformStep);
    const near = usable.filter(q => q.distanceTo(p) <= 2 && q.y <= p.y + 1);
    if (!near.length) return false;
    forestWalk([start, ...usable]);
    const goal = new pf.goals.GoalCompositeAny(near.map(q => new pf.goals.GoalBlock(q.x, q.y, q.z)));
    const result = await platformWalk(goal, interrupted, undefined, 40_000);
    if (!result.ok) console.log(`Warped forest: couldn't reach the repair at ${p} from ${bot.entity.position} (${result.detail}).`);
    return result.ok;
  };
  try {
    // Each row grows from the middle out so the first wide row has
    // something to place against even over a drop.
    for (const [i, row] of rows.entries()) {
      for (const p of row) {
        if (stopped()) return false;
        const head = p.offset(0, 1, 0), high = p.offset(0, 2, 0);
        const spaces = under.has(p.toString()) ? [head, p] : [head, p, high];
        if (steps.includes(row)) spaces.push(p.offset(0, 3, 0));
        if (!footing(p) || !spaces.every(clear)) {
          if (steps.includes(row) && !footing(p)) {
            // The floor below the new tread is one block farther away
            // than the tread itself. A diagonal stand can miss that face.
            const previous = p.minus(plan.stairDir!).offset(0, 1, 0);
            if (!platformStep(previous)) return false;
            forestWalk([start, ...floor.filter(platformStep)]);
            if (!await walk(previous) || stopped()) return false;
          } else if (!await reach(p)) return false;
          for (const q of spaces) if (!clear(q) && !await remove(q)) return false;
          if (!footing(p)) {
            // A descending tread only touches the previous one on a
            // corner. Hang a support below the last tread first.
            const tread = p.offset(0, -1, 0);
            let against: Vec3 | undefined;
            if (steps.includes(row)) {
              if (/roots|sprouts|fungus/.test(knownBlock(tread)?.name ?? "") && !await remove(tread)) return false;
              const below = tread.offset(0, -1, 0);
              if (!solid(below) || !withinReach(below)) {
                against = plan.stairDir!.scaled(-1);
                if (!await put(tread.plus(against))) return false;
              }
            }
            if (!await put(tread, against) || !footing(p)) return false;
          }
        }
      }
      if (row === steps.at(-1)) console.log(`Warped forest: ${steps.length} steps verified through ${row[0]}.`);
      if (i === plan.bridgeLength - 1) console.log(`Warped forest: open bridge verified, ${i + 1} rows.`);
    }
    forestWalk(floor);
    for (const { roof, center, dir } of levels) {
      if (roof.every(solid)) continue;
      const post = [center, center.offset(0, 1, 0)];
      console.log(`Warped forest: ${2 * plan.radius + 1} by ${2 * plan.radius + 1} floor verified, building the roof over ${center}.`);
      // A temporary support makes the first overhead block possible in
      // open air. Remove it immediately to leave the retreat path clear.
      if (!await walk(center.minus(dir.scaled(2)))) return false;
      if (!solid(roof[0]!)) {
        for (const p of [...post, roof[0]!]) if (!await put(p)) return false;
        for (const p of post.reverse()) if (!await remove(p)) return false;
      }
      for (const p of roof) {
        if (stopped()) return false;
        if (solid(p)) continue;
        if (!withinReach(p, 3) && !await walk(p.offset(0, -2, 0))) return false;
        if (!await put(p)) return false;
      }
    }
    return floor.every(p => platformStep(p) && (under.has(p.toString()) || clear(p.offset(0, 2, 0)))) &&
      levels.every(level => level.roof.every(solid)) && await walk(center);
  } finally {
    forestWalk(null);
  }
}
