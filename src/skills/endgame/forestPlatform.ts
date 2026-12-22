// An open walk from the end of the sleeve. Positions are at foot height.
import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import { bot } from "../../core/body";
import { isCommandCancelled } from "../../core/commandContext";
import { setStepRule } from "../../core/movements";
import { pathing } from "../../core/plugins";
import { bodyReaches, breakBlock, goTo, knownBlock, placeBlockAt, withinReach } from "../../core/primitives";
import { isAnyReflexActive } from "../../core/reflexes";
import type { P3 } from "./geometry";
import type { Stretch } from "./netherTunnels";
import { dimensionNow } from "./state";

const v = (p: P3) => new Vec3(p.x, p.y, p.z);
const across = [0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5];
const solid = (p: Vec3) => knownBlock(p)?.boundingBox === "block";
const clear = (p: Vec3) => {
  const b = knownBlock(p);
  return b?.boundingBox === "empty" && !/water|lava|fire|vines/.test(b.name);
};
const footing = (p: Vec3) => {
  const b = knownBlock(p.offset(0, -1, 0));
  return b?.boundingBox === "block" && !/magma|soul_sand|fence|door|wall|slab|stairs/.test(b.name);
};

export function platformPlan(bridge: Stretch) {
  const dir = v(bridge.dir), side = v(bridge.side);
  const at = (i: number, w: number) => v(bridge.from).plus(dir.scaled(i)).plus(side.scaled(w));
  const rows = Array.from({ length: bridge.length + 11 }, (_, i) =>
    (i < bridge.length ? [0, 1] : across).map(w => at(i, w)));
  const center = at(bridge.length + 5, 0);
  const deck = rows.slice(bridge.length).flat();
  const shelter = deck.filter(p => Math.max(Math.abs(p.x - center.x), Math.abs(p.z - center.z)) <= 3);
  const roof = shelter.map(p => p.offset(0, 2, 0)).sort((a, b) => a.distanceTo(center) - b.distanceTo(center));
  return { center, rows, deck, shelter, roof, dir, side };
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
  for (const p of cells ?? []) for (const y of [p.y, p.y + 1]) ground.add(`${p.x},${y},${p.z}`);
  setStepRule("forest", cells ? b => onForestWalk(b.position) : null);
}

// Flat, unobstructed runs out from the rim. The approach bridge always
// gives another direction even when the other three sides drop away.
export function lureWalks(plan: Platform) {
  const { center, dir, side } = plan;
  const paths: Vec3[][] = [];
  for (const vector of [dir, side, side.scaled(-1), dir.scaled(-1)]) {
    const path: Vec3[] = [];
    for (let i = 6; i <= 20; i++) {
      const p = center.plus(vector.scaled(i));
      if (!footing(p) || !clear(p) || !clear(p.offset(0, 1, 0)) || !clear(p.offset(0, 2, 0))) break;
      path.push(p);
    }
    if (path.length >= 5) paths.push(path);
  }
  return paths;
}

// The usual walk watchdog checks once a second. A fireball can
// cross the bridge in that time. Interrupt only this task's goal.
export async function platformWalk(goal: pf.goals.Goal, incoming: () => boolean, stopWhen?: () => boolean) {
  const connection = bot;
  const timer = setInterval(() => {
    if (bot === connection && !isAnyReflexActive() && pathing.currentGoal() === goal && incoming()) pathing.stopIf(goal);
  }, 40);
  try {
    return await goTo(goal, { timeoutMs: 10_000, stopWhen });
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
      const usable = floor.filter(q => footing(q) && clear(q) && clear(q.offset(0, 1, 0)));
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
  const { rows, center, roof, shelter } = plan;
  const stopped = () => isCommandCancelled() || dimensionNow() !== "the_nether" || isAnyReflexActive() || interrupted();
  const walk = async (p: Vec3) => {
    const result = await platformWalk(new pf.goals.GoalBlock(p.x, p.y, p.z), interrupted);
    if (!result.ok) console.log(`Warped forest: couldn't walk to ${p} from ${bot.entity.position} (${result.detail}).`);
    return result.ok;
  };
  const put = async (p: Vec3) => {
    if (solid(p)) return true;
    const item = stone();
    if (!item || stopped()) return false;
    const placed = await placeBlockAt(item, p);
    if (!solid(p)) console.log(`Warped forest: couldn't place ${item} at ${p} (${placed.ok ? "missing after placement" : placed.detail}).`);
    return solid(p);
  };
  const remove = async (p: Vec3) => {
    if (stopped() || bodyReaches(bot.entity.position, [p])) return false;
    const result = await breakBlock(p, { allowWithoutHarvest: true });
    if (!result.ok) console.log(`Warped forest: couldn't clear ${p} (${result.detail ?? result.reason}).`);
    return result.ok && clear(p);
  };
  const under = new Set(shelter.map(p => p.toString()));
  const floor = rows.flat();
  const start = bot.entity.position.floored();
  const post = [center, center.offset(0, 1, 0)];
  const passable = (p: Vec3) => footing(p) && clear(p) && clear(p.offset(0, 1, 0));
  const reach = async (p: Vec3) => {
    if ([p, p.offset(0, -1, 0), p.offset(0, 2, 0)].every(q => withinReach(q, 3.8))) return true;
    // A repair can start under the roof, on the far side of the
    // obstruction. Check the walking surface in both directions.
    const usable = floor.filter(passable);
    const near = usable.filter(q => q.distanceTo(p) <= 2);
    near.sort((a, b) => a.distanceTo(p) - b.distanceTo(p));
    forestWalk([start, ...usable]);
    return !!near.length && walk(near[0]!);
  };
  try {
    // Each row grows from the middle out so the first wide row has
    // something to place against even over a drop.
    for (const [i, row] of rows.entries()) {
      for (const p of row) {
        if (stopped()) return false;
        const head = p.offset(0, 1, 0), high = p.offset(0, 2, 0);
        const spaces = under.has(p.toString()) ? [head, p] : [head, p, high];
        if (!footing(p) || !spaces.every(clear)) {
          if (!await reach(p)) return false;
          for (const q of spaces) if (!clear(q) && !await remove(q)) return false;
          if (!footing(p) && (!await put(p.offset(0, -1, 0)) || !footing(p))) return false;
        }
      }
      if (i === rows.length - 12) console.log(`Warped forest: open bridge verified, ${i + 1} rows.`);
    }
    forestWalk(floor);
    if (!roof.every(solid)) {
      console.log(`Warped forest: 11 by 11 floor verified, building the roof over ${center}.`);
      // A temporary support makes the first overhead block possible in
      // open air. Remove it immediately to leave the retreat path clear.
      if (!await walk(center.minus(plan.dir.scaled(2)))) return false;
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
    return floor.every(p => passable(p) && (under.has(p.toString()) || clear(p.offset(0, 2, 0)))) &&
      roof.every(solid) && await walk(center);
  } finally {
    forestWalk(null);
  }
}
