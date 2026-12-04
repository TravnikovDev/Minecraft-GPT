// Path: src/actions/dropWay.ts
// The way to a drop in a small hole: what's left where ore was, in a tunnel's
// wall or under its floor, or in a hillside outside. The game only hands over
// what's within about a block of it, and no more than half a block under its
// feet, so for a drop lower down it has to get down there itself. Such a hole
// is often 1 high, where it doesn't fit, and what's round it no walk breaks
// (its mine's walls, the ground outside): a walk there searched all of its
// mine, or all the land round it, and found nothing.
//
// The way is worked out here, over the few blocks round the drop: steps of a
// block up or down at most, so it can always walk back the same way. For
// what's worth it, a few blocks of rock next to the drop may be dug out, never
// any with water or lava beside them, and they're filled in again after.

import type { Entity } from "prismarine-entity";
import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { forbiddenAt } from "../core/forbidden";
import { diggingOnly, isNatural, isProtected, noDig, placingOnly, setStepRule, whileGathering } from "../core/movements";
import { breakBlock, goTo } from "../core/primitives";
import { isAnyReflexActive } from "../core/reflexes";
import { fail, ok, type ActionResult } from "../core/result";

type Cell = { x: number; y: number; z: number };
/** "open": it can be in there; "rock": it may dig it out; "solid": it can only stand on it; "no": neither. */
export type Seen = "open" | "rock" | "solid" | "no";
/** One step of the way: the cell it goes to, and what's dug out for it first (from the top). */
export type Step = { at: Cell; dig: Cell[] };

const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
// How far a drop's middle may be to each side of the middle of its cell (the
// game's own reach is 1.425, and it stands up to 0.35 off the middle): likely
// to be handed over, and for certain
const REACH = 1.25;
const SURE_REACH = 1.07;
// And how high over its feet (the game: 2.3), or under them (0.75)
const REACH_UP = 2.2;
const REACH_DOWN = 0.5;
// What's dug for one drop at most, and how close to it
const MOST_DUG = 6;
const DIG_NEAR = 3;
// How far off its way to it a walk may go
const ROOM = 2;
// Digging a block and filling it in again takes about as long as this many steps
const DUG_COST = 4;
// Steps more than the straight line
const DETOUR = 6;

const keyOf = (c: Cell): string => `${c.x},${c.y},${c.z}`;
const up = (c: Cell, by: number): Cell => ({ x: c.x, y: c.y + by, z: c.z });

/** True when a drop at `drop` is handed over for certain to someone standing in `c`. Pure. */
export const handedOver = (c: Cell, drop: Cell, reach = SURE_REACH): boolean =>
  Math.abs(c.x + 0.5 - drop.x) <= reach && Math.abs(c.z + 0.5 - drop.z) <= reach && drop.y >= c.y - REACH_DOWN && drop.y <= c.y + REACH_UP;

/**
 * The way from `from` to where the drop at `drop` is picked up, or null:
 * every step is level, or a block up or down, with room for it both ways.
 * `dig`: how many blocks may be dug out, those close to the drop only. Pure
 * over `lookAt`.
 */
export function wayToDrop(from: Cell, drop: Cell, lookAt: (c: Cell) => Seen, { reach = SURE_REACH, dig = 0 } = {}): Step[] | null {
  const looked = new Map<string, Seen>();
  const look = (c: Cell): Seen => {
    const k = keyOf(c);
    const known = looked.get(k) ?? lookAt(c);
    looked.set(k, known);
    return known;
  };
  const inReach = (c: Cell): boolean => handedOver(c, drop, reach);
  const under = { x: Math.floor(drop.x), y: Math.floor(drop.y) - 1, z: Math.floor(drop.z) };
  const near = (c: Cell): boolean => Math.max(Math.abs(c.x + 0.5 - drop.x), Math.abs(c.y - drop.y), Math.abs(c.z + 0.5 - drop.z)) <= DIG_NEAR;
  const stands = (c: Cell): boolean => {
    const s = look(up(c, -1));
    return s === "rock" || s === "solid";
  };
  const most = Math.ceil(Math.hypot(from.x + 0.5 - drop.x, from.y - drop.y, from.z + 0.5 - drop.z)) + DETOUR;

  type Node = { at: Cell; cost: number; steps: number; dug: Map<string, Cell>; dig: Cell[]; before: Node | null };
  const best = new Map<string, number>([[keyOf(from), 0]]);
  const edge: Node[] = [{ at: from, cost: 0, steps: 0, dug: new Map(), dig: [], before: null }];
  while (edge.length > 0) {
    let k = 0;
    for (let i = 1; i < edge.length; i++) if (edge[i]!.cost < edge[k]!.cost) k = i;
    const node = edge.splice(k, 1)[0]!;
    if (inReach(node.at)) {
      const way: Step[] = [];
      for (let n: Node = node; n.before; n = n.before) way.unshift({ at: n.at, dig: n.dig });
      return way;
    }
    if (node.steps >= most || node.cost > (best.get(keyOf(node.at)) ?? Infinity)) continue;
    for (const [dx, dz] of SIDES) {
      for (const dy of [0, 1, -1]) {
        const at = { x: node.at.x + dx, y: node.at.y + dy, z: node.at.z + dz };
        // Never on what it dug out on the way
        if (node.dug.has(keyOf(up(at, -1))) || !stands(at)) continue;
        // Its body's two cells; a block lower, also the one over them it
        // comes through; a block higher, the one over where it jumps
        const through = [...(dy === -1 ? [up(at, 2)] : []), ...(dy === 1 ? [up(node.at, 2)] : []), up(at, 1), at];
        const toDig: Cell[] = [];
        let free = true;
        for (const c of through) {
          const s = node.dug.has(keyOf(c)) ? "open" : look(c);
          if (s === "open") continue;
          // (with what it lies on gone, it would fall further down)
          if (s !== "rock" || !near(c) || keyOf(c) === keyOf(under)) {
            free = false;
            break;
          }
          toDig.push(c);
        }
        if (!free || node.dug.size + toDig.length > dig) continue;
        // Never what an earlier step stands on
        let floors = false;
        for (let n: Node | null = node; n && !floors; n = n.before) {
          const floor = keyOf(up(n.at, -1));
          floors = toDig.some((c) => keyOf(c) === floor);
        }
        if (floors) continue;
        const cost = node.cost + 1 + toDig.length * DUG_COST;
        if (cost >= (best.get(keyOf(at)) ?? Infinity)) continue;
        best.set(keyOf(at), cost);
        const dug = toDig.length === 0 ? node.dug : new Map([...node.dug, ...toDig.map((c) => [keyOf(c), c] as const)]);
        edge.push({ at, cost, steps: node.steps + 1, dug, dig: toDig, before: node });
      }
    }
  }
  return null;
}

const LIQUID = /^(water|lava|bubble_column)$/;
const FALLING = /^(gravel|sand|red_sand|suspicious_gravel|suspicious_sand|pointed_dripstone)$/;
// These come off when what holds them goes
const HELD = /torch|_sign$|ladder|lantern|painting|_button$|lever|rail/;
// Open, but nothing to walk through; and nothing to stand on
const BAD = /^(fire|soul_fire|cobweb|powder_snow|sweet_berry_bush|magma_block|cactus|campfire|soul_campfire|tripwire)$/;
// What a hole it dug is filled in with: stone, or dirt where it was the ground
const FILL = ["cobblestone", "cobbled_deepslate", "dirt"];
const GROUND_FILL = ["dirt", "cobblestone", "cobbled_deepslate"];
const GROUND = /^(dirt|coarse_dirt|rooted_dirt|grass_block|podzol|mycelium|mud|clay)$/;
const ROUND = [[0, 1, 0], [0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]] as const;

/** What's at `c` now, for wayToDrop. */
function seen(c: Cell): Seen {
  const at = new Vec3(c.x, c.y, c.z);
  const b = bot.blockAt(at);
  if (!b || LIQUID.test(b.name) || BAD.test(b.name) || b.getProperties?.()["waterlogged"] === true) return "no";
  if (b.boundingBox === "empty") return "open";
  if (!isNatural(b.name) || FALLING.test(b.name) || isProtected(at) || noDig(at) || forbiddenAt(at)) return "solid";
  for (const [x, y, z] of ROUND) {
    const n = bot.blockAt(at.offset(x, y, z))?.name;
    if (n === undefined || LIQUID.test(n) || HELD.test(n) || (y === 1 && FALLING.test(n))) return "solid";
  }
  return "rock";
}

/** The cell it's in (standing on a stair or a chest, the one over it), or null when it isn't standing in an open one. */
function standingIn(): Cell | null {
  const c = bot.entity.position.offset(0, 0.5, 0).floored();
  const under = seen(up(c, -1));
  return seen(c) === "open" && seen(up(c, 1)) === "open" && (under === "rock" || under === "solid") ? c : null;
}

/**
 * The way to a drop lying at `drop`; null: none. "unknown": it can't tell
 * (in water, on a ladder), so it's walked to like any other. `sure`: so close
 * that it's handed over for certain; `dig`: may dig for it.
 */
export function wayFromHere(drop: Cell, { sure, dig }: { sure: boolean; dig: boolean }): Step[] | null | "unknown" {
  const here = standingIn();
  if (!here || seen({ x: Math.floor(drop.x), y: Math.floor(drop.y + 0.25), z: Math.floor(drop.z) }) !== "open") return "unknown";
  return wayToDrop(here, drop, seen, { reach: sure ? SURE_REACH : REACH, dig: dig ? MOST_DUG : 0 });
}

/**
 * True when what the block at `ore` drops could be fetched from where it
 * stands, once it's mined: the drop falls to the first ground under it.
 */
export function couldFetchFrom(ore: Cell): boolean {
  const here = standingIn();
  if (!here) return true;
  const look = (c: Cell): Seen => (keyOf(c) === keyOf(ore) ? "open" : seen(c));
  let at: Cell = { x: ore.x, y: ore.y, z: ore.z };
  while (look(up(at, -1)) === "open") {
    at = up(at, -1);
    if (here.y - at.y > DIG_NEAR) return false;
  }
  if (look(up(at, -1)) === "no") return false;
  // Over its head, the block under the drop is broken so that it falls (see
  // collectDrops)
  if (at.y - here.y === 2 || at.y - here.y === 3) return true;
  return wayToDrop(here, { x: at.x + 0.5, y: at.y, z: at.z + 0.5 }, look, { dig: MOST_DUG }) !== null;
}

/**
 * Goes to a drop by `way` and waits for it (`gone`). With anything dug out
 * on the way, it comes back and fills it in. The result is how the walk went,
 * and whether it has the drop.
 */
export async function goByWay(item: Entity, way: Step[], gone: () => Promise<boolean>, stopped: () => boolean): Promise<ActionResult<boolean>> {
  const start = standingIn();
  // Only along the way: it's all been worked out, and dug out. Kept close to
  // it, so that a walk that can't get there says so at once (what a reflex
  // does meanwhile isn't)
  const cells = [...(start ? [start] : []), ...way.map((s) => s.at)];
  const byTheWay = (p: Cell): boolean => cells.some((c) => Math.abs(c.x - p.x) <= ROOM && Math.abs(c.y - p.y) <= ROOM && Math.abs(c.z - p.z) <= ROOM);
  const walk = async (c: Cell): Promise<ActionResult> => {
    setStepRule("drop", (b) => isAnyReflexActive() || byTheWay(b.position));
    try {
      return await placingOnly(() => false, () =>
        diggingOnly(() => false, () => goTo(new pf.goals.GoalBlock(c.x, c.y, c.z), { offLedge: true, climbedDown: true, thoughtLonger: true }))
      );
    } finally {
      setStepRule("drop", null);
    }
  };
  const dug: Array<{ at: Cell; ground: boolean }> = [];
  let result: ActionResult<boolean> = ok(false);
  for (let i = 0; i < way.length && bot.entities[item.id]; i++) {
    const step = way[i]!;
    for (const c of step.dig) {
      if (stopped()) return fail("aborted", "stopped on the way to a drop");
      const ground = GROUND.test(bot.blockAt(new Vec3(c.x, c.y, c.z))?.name ?? "");
      const broken = await breakBlock(c);
      if (!broken.ok) {
        result = broken;
        break;
      }
      dug.push({ at: c, ground });
    }
    if (!result.ok) break;
    // In one go to the next block it has to dig, or to the end
    if (i + 1 < way.length && way[i + 1]!.dig.length === 0) continue;
    const walked = await walk(step.at);
    if (!walked.ok) {
      result = walked;
      break;
    }
  }
  if (result.ok) result = ok(await gone());
  if (dug.length === 0 || !start || stopped()) return result;
  const here = standingIn();
  if ((!here || keyOf(here) !== keyOf(start)) && !(await walk(start)).ok && !stopped()) {
    // Never left down there: the rock right round it may go
    const low = Math.min(start.y, ...way.map((s) => s.at.y));
    await whileGathering(() =>
      diggingOnly(
        (c) => c.y >= low && Math.max(Math.abs(c.x - start.x), Math.abs(c.z - start.z)) <= DIG_NEAR,
        () => goTo(new pf.goals.GoalBlock(start.x, start.y, start.z))
      )
    );
  }
  // Only back where it set out from: filled from anywhere else, what it dug
  // was its way back, and it walled itself in by the ore it went for
  const back = standingIn();
  if (!back || keyOf(back) !== keyOf(start)) {
    console.log(`Drops: not back at ${start.x}, ${start.y}, ${start.z}; what I dug for it stays open, my way back.`);
    return result;
  }
  const { ensureBlock } = await import("./digging");
  for (const { at, ground } of dug.reverse()) {
    if (stopped()) break;
    await ensureBlock(new Vec3(at.x, at.y, at.z), () => false, ground ? GROUND_FILL : FILL);
  }
  return result;
}

/** True when it carries what fills in all that `way` digs out. */
export const canFillIn = (way: Step[]): boolean =>
  bot.inventory.items().filter((i) => FILL.includes(i.name)).reduce((n, i) => n + i.count, 0) >= way.reduce((n, s) => n + s.dig.length, 0);
