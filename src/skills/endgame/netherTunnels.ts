// Path: src/skills/endgame/netherTunnels.ts
// Its tunnels in the Nether, the way good players get about there: walled
// in all round, nothing shoots at it and nothing pushes it off an edge.
// The first goes from its base's door to the fortress it found, straight
// out from the door and then along to it, at its base's height: 2 wide and
// 3 high, its floor, walls and roof made whole where the place is open (a
// closed bridge across a cavern) and lava sealed before anything next to it
// is dug. A torch on a wall every TORCH_EVERY columns, to see by: no spacing
// worth walking keeps the Nether's mobs from spawning (zombified piglins do
// in anything up to light 11, others in any light). How far it has dug is kept, so
// each trip goes on from there; what it passes (fortresses, bastions, the
// biomes) is written down.

import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import { bot } from "../../core/body";
import { bagNearlyFull } from "../../core/bag";
import { KEEP } from "../../core/limits";
import { forestPatrol, forestStairs } from "./forestGround";
import { buildPlatform, clearPlatformFires, DECK_RADIUS, forestWalk, platformPlan, platformStep, platformWalk, type Platform } from "./forestPlatform";
import { biomeAt } from "../../core/oreBiomes";
import { breathe, findStates, statesOf, waitForLand } from "../../core/chunks";
import { currentSignal, isCommandCancelled } from "../../core/commandContext";
import { isAnyReflexActive } from "../../core/reflexes";
import { setHurry, setStepRule } from "../../core/movements";
import { pathing } from "../../core/plugins";
import { chatter, report } from "../../core/narrator";
import { bodyReaches, breakBlock, goTo, knownBlock, lookAt, pillarUp, placeBlockAt, setControl, withinReach } from "../../core/primitives";
import { describeFailure, fail, ok, type ActionResult, type Failed } from "../../core/result";
import type { Axis, P3 } from "./geometry";
import { BASE_VERSION, portalAt } from "./portalSite";
import { count, dimensionNow, endgame, noteEndgame, type Gate, type Shortcut } from "./state";
import { APPROACH, spawnerPassage } from "./spawnerPassage";
import { signWood } from "../tripGear";

/** One straight stretch: its first column's left cell (at its feet), the way it goes, its side (where the second cell is), how many columns, and how much lower each next column is (0, or 1 for stairs down). */
export type Stretch = { from: P3; dir: P3; side: P3; length: number; down?: number; chamber?: boolean; platform?: boolean };

// It stops this far short of the fortress (its bricks are in reach from there)
const SHORT_OF = 6;
const TORCH_EVERY = 16;
// It looks round for what's there every this many columns
const LOOK_EVERY = 16;
// With fewer blocks than this it goes home for more
const BLOCKS_LEFT = 24;
// How far out its tunnels looking for a fortress go, one out of each door in
// turn; with none seen from all four, each goes on this much further, round
// after round (a fortress can lie further off than one round sees), up to
// MOST_REACH
const EXPLORE_LENGTH = 150;
const MOST_REACH = 3000;
// Its base's doors it looks out of
const DOORS_OUT = 4;

type Explore = NonNullable<ReturnType<typeof endgame>["netherExplore"]>;
/** How far out this round's tunnels go. */
const reachOf = (l: Explore): number => l.reach ?? EXPLORE_LENGTH;
/** How far the tunnel out of door `d` is dug: the doors before this round's are at its reach, the ones after at the last round's. Pure. */
function doorDug(l: Explore, d: number): number {
  const door = l.door ?? 0;
  return d < door ? reachOf(l) : d === door ? l.dug : reachOf(l) - EXPLORE_LENGTH;
}
// How far round it looks for a fortress's bricks from them, in chunks (the
// land the server sends)
const LOOK_FAR = 8;
const STRONG = ["cobblestone", "cobbled_deepslate", "blackstone", "polished_blackstone", "basalt"];
// Where a tunnel is out in the open, its walls have windows as a fortress's
// do: these, one over another, at the foot of the wall with a block over them,
// in the first column that takes one WINDOW_APART or more from the last
export const WINDOW = "iron_bars";
// With no bars, a fence: the fortress's own nether brick one (it doesn't
// burn), else a wooden one; nothing gets through either, and it sees out
export const FENCE_WINDOW = "nether_brick_fence";
/** True for a block that's one of its windows. */
export const isWindow = (name: string | null | undefined): boolean => name === WINDOW || /_fence$/.test(name ?? "");
const WINDOW_APART = 20;
const WINDOW_LEVELS = [0, 1];

const add = (a: P3, b: P3, n = 1): P3 => ({ x: a.x + b.x * n, y: a.y + b.y * n, z: a.z + b.z * n });
const v = (p: P3): Vec3 => new Vec3(p.x, p.y, p.z);

/** One way out of its base: the first column beyond that door (its left cell), the way out, and where its second cell is. */
type Way = { from: P3; out: P3; side: P3 };

const back = (d: P3): P3 => ({ x: 0 - d.x, y: 0, z: 0 - d.z });

/** The four ways out of its base round its portal (netherBase's doors): the front, the back, then its two ends. Pure. */
export function waysOut(inner: P3, axis: Axis): [Way, Way, Way, Way] {
  const along: P3 = axis === "x" ? { x: 1, y: 0, z: 0 } : { x: 0, y: 0, z: 1 };
  const across: P3 = axis === "x" ? { x: 0, y: 0, z: 1 } : { x: 1, y: 0, z: 0 };
  return [
    { from: add(inner, across, 5), out: across, side: along },
    { from: add(inner, across, -5), out: back(across), side: along },
    { from: add(inner, along, 6), out: along, side: across },
    { from: add(inner, along, -5), out: back(along), side: across },
  ];
}

/**
 * The tunnel from its base (`inner`/`axis`: its portal) to `target`: out of
 * the door on the target's side straight on to the target's line, then
 * along to it, stopping SHORT_OF it. Never back through the base. Pure.
 */
export function tunnelTo(inner: P3, axis: Axis, target: P3, shortOf = SHORT_OF, preferred?: P3): Stretch[] {
  const ways = waysOut(inner, axis);
  const [front, rear, end, otherEnd] = ways;
  const far = (w: Way): number => (target.x - w.from.x) * w.out.x + (target.z - w.from.z) * w.out.z;
  // Front or back where it lies beyond that wall, else out of the end nearer it
  const shared = preferred && ways.find((w) => far(w) >= 6 && w.out.x === preferred.x && w.out.z === preferred.z);
  const way = shared ?? (far(front) >= 0 ? front : far(rear) >= 0 ? rear : far(end) >= far(otherEnd) ? end : otherEnd);
  const sideFar = (target.x - way.from.x) * way.side.x + (target.z - way.from.z) * way.side.z;
  // (2 at least: the turn is 2 wide, and shorter it ran into the base's wall)
  const len1 = Math.max(2, far(way));
  const stretches: Stretch[] = [{ from: way.from, dir: way.out, side: way.side, length: len1 }];
  const turn = add(way.from, way.out, len1 - 1);
  const dir2 = sideFar >= 0 ? way.side : back(way.side);
  const len2 = Math.abs(sideFar) - shortOf;
  // (the turn is 2 wide: on the second cell's side it goes on from past that)
  if (len2 > 0) stretches.push({ from: add(turn, dir2, sideFar >= 0 ? 2 : 1), dir: dir2, side: back(way.out), length: len2 });
  return stretches;
}

/** Its tunnel looking for a fortress out of one of its doors (waysOut). */
function lookingFrom(inner: P3, axis: Axis, door: number, length: number): Stretch {
  const way = waysOut(inner, axis)[door]!;
  return { from: way.from, dir: way.out, side: way.side, length };
}

/** True once it has looked out of every door of its base as far as it goes. */
export function lookedEveryWay(): boolean {
  const looked = endgame().netherExplore;
  return Boolean(looked?.far && looked.whole && looked.dug >= reachOf(looked) && reachOf(looked) >= MOST_REACH && (looked.door ?? 0) >= 3);
}

/** Search tunnels are straight. Each door adds one stretch per round. */
export function fortressSearchLoad() {
  const { netherPortal, netherAxis, netherBaseVersion, netherExplore } = endgame();
  if (!netherPortal || !netherAxis || (netherBaseVersion ?? 0) < BASE_VERSION) return {};
  // A finished branch starts a fresh stretch. A dug but unsealed one
  // still needs a repair pass before the search changes doors.
  const left = netherExplore ? Math.max(0, reachOf(netherExplore) - netherExplore.dug) : EXPLORE_LENGTH;
  const columns = !left && netherExplore?.whole ? EXPLORE_LENGTH : left;
  const { from, side } = lookingFrom(netherPortal, netherAxis, netherExplore?.door ?? 0, columns);
  const { dig, shell } = cellsOf({ at: from, side });
  return { building: true, search: true, digCells: columns * dig.length, tunnelBlocks: columns * shell.length };
}

/** Column `k` of the whole tunnel: where it is, which way it goes, its side, and whether it's a stair. */
function columnAt(stretches: Stretch[], k: number): { at: P3; dir: P3; side: P3; stair: boolean; chamber?: boolean; platform?: boolean; first?: boolean; last?: boolean } | null {
  for (const s of stretches) {
    if (k < s.length) return { at: { ...add(s.from, s.dir, k), y: s.from.y - (s.down ?? 0) * k }, dir: s.dir, side: s.side, stair: (s.down ?? 0) > 0, chamber: s.chamber, platform: s.platform, first: k === 0, last: k === s.length - 1 };
    k -= s.length;
  }
  return null;
}

const total = (stretches: Stretch[]): number => stretches.reduce((n, s) => n + s.length, 0);
const nameAt = (p: P3): string => knownBlock(v(p))?.name ?? "";
const solid = (p: P3): boolean => knownBlock(v(p))?.boundingBox === "block";
const isLiquid = (p: P3): boolean => /^(lava|water)$/.test(nameAt(p));
const isOpenCell = (p: P3): boolean => knownBlock(v(p))?.boundingBox === "empty" && !isLiquid(p) && !/fire/.test(nameAt(p));
const block = (): string | null => STRONG.find((n) => count(n) > 0) ?? null;
const blocksLeft = (): number => STRONG.reduce((n, b) => n + count(b), 0);

// Going on with a tunnel, the columns this far back are made whole first
const FILL_BACK = 12;

/** What a column is: the cells dug (2 wide, 3 high; a stair 4, to step down into the next), and its floor, walls and roof. */
function cellsOf(c: { at: P3; side: P3; dir?: P3; stair?: boolean; chamber?: boolean; platform?: boolean; first?: boolean; last?: boolean }): { dig: P3[]; shell: P3[] } {
  const dig: P3[] = [];
  const shell: P3[] = [];
  const high = c.platform ? 2 : c.chamber ? 4 : c.stair ? 3 : 2;
  const widths = c.chamber ? [-1, 0, 1, 2] : [0, 1];
  // A step down over open air: its floor and walls are a block lower than
  // the step behind's and diagonal to them, with nothing to put them
  // against; a block under the step behind's comes first, for each
  if (c.stair && c.dir) for (const w of [-1, 0, 1, 2]) shell.push(add(add(add(c.at, c.dir, -1), c.side, w), { x: 0, y: -1, z: 0 }));
  for (const w of widths) {
    const cell = add(c.at, c.side, w);
    for (let dy = 0; dy <= high; dy++) dig.push(add(cell, { x: 0, y: dy, z: 0 }));
    shell.push(add(cell, { x: 0, y: -1, z: 0 }), add(cell, { x: 0, y: high + 1, z: 0 }));
  }
  // Its walls, on a block of their own (over open air one needs something under it)
  for (let dy = -1; dy <= high; dy++) {
    for (const w of c.chamber ? [-2, 3] : [-1, 2]) shell.push(add(add(c.at, c.side, w), { x: 0, y: dy, z: 0 }));
    if (c.chamber && c.first && c.dir) for (const w of widths) {
      if (dy > 2 || w < 0 || w > 1) shell.push(add(add(add(c.at, c.side, w), c.dir, -1), { x: 0, y: dy, z: 0 }));
    }
    if (c.chamber && c.last && c.dir) for (const w of widths) shell.push(add(add(add(c.at, c.side, w), c.dir), { x: 0, y: dy, z: 0 }));
  }
  // (from the bottom up: each block on the one under it)
  // The outside roof strips need the middle two for support.
  if (c.platform || c.chamber) {
    const middle = [up(c.at, high + 1), up(add(c.at, c.side), high + 1)];
    const inner = (p: P3) => Number(middle.some(q => keyOf(q) === keyOf(p)));
    shell.sort((a, b) => inner(b) - inner(a));
  }
  // Over open air the higher roof touches none of the walls. Extend
  // the entrance wall up one block before placing the first strip.
  if (c.chamber && c.first && c.dir) shell.unshift(up(add(c.at, c.dir, -1), high + 1));
  return { dig, shell: shell.sort((a, b) => a.y - b.y) };
}

/**
 * The wall cells of column `k` that take a window: out in the open there, with
 * open air beyond the wall at its upper half (never lava beyond it), and no
 * window within WINDOW_APART either way. Never on stairs, nor by a stretch's
 * ends, where the next stretch digs through these walls. Pure over `looks`.
 */
export function windowCells(
  stretches: Stretch[],
  k: number,
  looks: { open: (p: P3) => boolean; liquid: (p: P3) => boolean; window: (p: P3) => boolean } = { open: isOpenCell, liquid: isLiquid, window: (p) => isWindow(nameAt(p)) }
): P3[] {
  let i = k;
  const s = stretches.find((st) => i < st.length || ((i -= st.length), false));
  if (!s || s.chamber || (s.down ?? 0) > 0 || i < 2 || i > s.length - 3) return [];
  // (a column's two walls: the cell each is in, and the one beyond it)
  const walls = (at: P3, side: P3) => ([[-1, -2], [2, 3]] as const).map(([wall, beyond]) => WINDOW_LEVELS.map((dy) => ({ in: { ...add(at, side, wall), y: at.y + dy }, past: { ...add(at, side, beyond), y: at.y + dy } })));
  for (let j = Math.max(0, k - WINDOW_APART + 1); j < k + WINDOW_APART; j++) {
    const c = j === k ? null : columnAt(stretches, j);
    if (c && walls(c.at, c.side).some((levels) => levels.some((l) => looks.window(l.in)))) return [];
  }
  return walls(add(s.from, s.dir, i), s.side)
    .filter((levels) => levels.every((l) => looks.open(l.in) && !looks.liquid(l.past)) && looks.open(levels[levels.length - 1]!.past))
    .flatMap((levels) => levels.map((l) => l.in));
}

// The shell goes up a row at a time across both walls. Reserve a whole
// window on one side before either bottom cell can spend the last pair.
function windowPanes(windows: P3[], cells: P3[]): Map<string, string> {
  const panes = new Map<string, string>();
  if (!windows.length) return panes;
  const priority = (name: string) => name === WINDOW ? 0 : name === FENCE_WINDOW ? 1 : 2;
  const stock = bot.inventory.items().filter(i => isWindow(i.name))
    .sort((a, b) => priority(a.name) - priority(b.name))
    .flatMap(i => Array<string>(Math.min(i.count, windows.length)).fill(i.name));
  const open = new Set(cells.map(keyOf));
  for (let i = 0; i < windows.length && stock.length >= WINDOW_LEVELS.length; i += WINDOW_LEVELS.length) {
    const side = windows.slice(i, i + WINDOW_LEVELS.length);
    if (side.every(p => open.has(keyOf(p)))) {
      for (const p of side) panes.set(keyOf(p), stock.shift()!);
    }
  }
  return panes;
}

/** Fills the shell from the bottom up. Returns the number of gaps left. */
async function wallUp(stretches: Stretch[], k: number, cells: P3[]): Promise<number> {
  const { placeBlockResult } = await import("../../actions/blockPlacing");
  const floor = columnAt(stretches, k)!.at.y - 1;
  const panes = windowPanes(windowCells(stretches, k), cells);
  let gaps = 0;
  for (const p of cells) {
    // (one that's there by now is no gap)
    if (solid(p)) continue;
    const pane = panes.get(keyOf(p));
    if (pane) {
      if ((await placeBlockResult(pane, p.x, p.y, p.z)).ok || isWindow(nameAt(p))) continue;
      // A solid bottom needs a solid top too.
      panes.delete(keyOf(up(p)));
    }
    // Keep strong blocks for footing over lava and for plugs.
    const b = p.y > floor && !isLiquid(p) && count("netherrack") > 0 ? "netherrack" : block();
    if ((b === null || !(await placeBlockResult(b, p.x, p.y, p.z)).ok) && !solid(p)) gaps++;
  }
  return gaps;
}

/** Work from the previous step. Never open the floor under the bot or walk
 * for a better angle while the floor is open. Lava crossings still need stone. */
async function replaceSoulSand(feet: P3): Promise<void> {
  const floor = up(feet, -1);
  if (nameAt(floor) !== "soul_sand" || !withinReach(floor) || bodyReaches(bot.entity.position, [feet, floor])) return;
  const { forgetLavaCells, wantsOwnFloor } = await import("./netherTrip");
  const rock = !wantsOwnFloor(feet) && count("netherrack") > 0;
  const stone = block();
  if ((!rock && !stone) || isCommandCancelled() || dimensionNow() !== "the_nether") return;
  if (!(await breakBlock(floor)).ok) return;
  if (rock && !isLiquid(floor)) await placeBlockAt("netherrack", floor);
  if (!solid(floor) && stone) await placeBlockAt(stone, floor);
  forgetLavaCells();
  console.log(`Nether tunnel: soul sand at ${v(floor)} is now ${nameAt(floor)}.`);
}

/** Which of its tunnels: to the fortress, the sleeve into it, or out looking for one. */
type Which = "forest" | "shortcut" | "fortress" | "sleeve" | "explore";
type Progress = { dug: number; whole?: boolean };
const progressOf = (which: Which): Progress | undefined => {
  const e = endgame();
  if (which === "forest") return e.warpedSearch;
  if (which === "shortcut") return e.shortcut;
  return which === "fortress" ? e.netherTunnel : which === "sleeve" ? e.netherSleeve : e.netherExplore;
};
const keep = (which: Which, p: Progress): Promise<void> =>
  which === "forest" ? noteEndgame({ warpedSearch: { ...endgame().warpedSearch!, ...p } }) :
  which === "shortcut" ? noteEndgame({ shortcut: { ...endgame().shortcut!, ...p } }) :
  noteEndgame(which === "fortress" ? { netherTunnel: p } : which === "sleeve" ? { netherSleeve: { ...endgame().netherSleeve!, ...p } } : { netherExplore: { ...endgame().netherExplore, ...p } });
const TITLE: Record<Which, string> = { forest: "tunnel looking for a warped forest", shortcut: "tunnel to the stronghold", fortress: "tunnel to the fortress", sleeve: "way into the fortress", explore: "tunnel out looking for a fortress" };

/** A floor under falling lava spreads it sideways into the tunnel. Extend the
 * roof first and hang the plugs from it, working from the dry side. */
async function stopTunnelFlow(col: { at: P3; side: P3; dir: P3 }): Promise<boolean> {
  const lanes = [col.at, add(col.at, col.side)];
  const ahead = lanes.map((p) => add(p, col.dir));
  const plug = async (p: P3): Promise<boolean> => {
    if (solid(p)) return true;
    const b = block();
    if (!b || isCommandCancelled() || dimensionNow() !== "the_nether") return false;
    // Never take a step closer for a better placing angle here.
    return (await placeBlockAt(b, v(p))).ok && solid(p);
  };
  const wet = (p: P3) => [3, 2, 1, 0].some((h) => isLiquid(up(p, h)));
  const span = [...lanes, ...ahead];
  if (!span.some(wet)) return true;
  const falling = ahead.some((p) => isLiquid(up(p, 3)));
  for (const p of span) if (!(await plug(up(p, 3)))) return false;
  // The next column stays plugged while this one is opened. A fall can
  // spread to the other lane as soon as it hits a block.
  for (const row of [ahead, lanes]) {
    for (const h of [2, 1, 0]) {
      for (const p of row) {
        const q = up(p, h);
        if ((isLiquid(q) || (falling && row === ahead)) && !(await plug(q))) return false;
      }
    }
  }
  return !span.some(wet);
}

/**
 * Digs on along one of its tunnels till it's done, it comes to a
 * fortress's bricks, `turnBack()` says, or it runs out of blocks or
 * pickaxes. "done", or where the bricks are, else null.
 */
async function digAlong(which: Which, stretches: Stretch[], turnBack: () => string | null, looking: (k: number) => Promise<boolean> = async () => false, opening: P3[] = []): Promise<"done" | P3 | null> {
  if (which === "explore" || which === "fortress" || which === "shortcut") {
    const title = which === "explore" ? "Fortress search" : which === "fortress" ? "Nether fortress" : "Stronghold";
    if (stretches[0] && !turnBack()) await labelEntrance(stretches[0], title);
  }
  const guarded = which === "shortcut" || which === "forest";
  const isOpening = (p: P3): boolean => opening.some((o) => o.x === p.x && o.y === p.y && o.z === p.z);
  const length = total(stretches);
  let k = progressOf(which)?.dug ?? 0;
  if (k >= length) return progressOf(which)?.whole ? "done" : (await makeWhole(which, stretches, length)) ? "done" : null;
  const { placeBlockResult } = await import("../../actions/blockPlacing");
  const { breakBlockAtResult } = await import("../../actions/blockBreaking");
  const place = async (p: P3): Promise<boolean> => {
    const b = block();
    return b !== null && (await placeBlockResult(b, p.x, p.y, p.z)).ok;
  };
  const sealAround = async (p: P3): Promise<void> => {
    for (const d of [{ x: 1, y: 0, z: 0 }, { x: -1, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }, { x: 0, y: -1, z: 0 }, { x: 0, y: 0, z: 1 }, { x: 0, y: 0, z: -1 }]) {
      const q = add(p, d);
      if (isLiquid(q)) await place(q);
    }
  };
  // To where it got to, through what it has dug
  const start = columnAt(stretches, Math.max(0, k - 1));
  if (k > 0 && start) {
    // (the land round it loaded first: just in the Nether, or after a
    // restart, every gap looked like none and it began in the wrong place)
    await waitForLand(undefined, isCommandCancelled);
    // What's open behind where it got to first: steps dug over open air
    // without their floor can't be walked down
    // (from the first column with a gap it can see, however far back: started
    // in the middle of a stretch with no floor, it stood at its end for good)
    const from = Math.max(0, k - FILL_BACK);
    let repair = Math.min(from, firstGap(stretches, k));
    const saved = k;
    if (guarded) {
      if (repair < from && (await fillShells(stretches, repair, from)) !== 0) return null;
      repair = from;
      // A flood can reach back into columns already walked. Load the end
      // from dry ground and resume one column short of the first flow.
      if (from > 0 && !(await alongTunnel(stretches, from - 1, true))) return null;
      for (let i = from; i <= k; i++) {
        if (!cellsOf(columnAt(stretches, i)!).dig.some(isLiquid)) continue;
        k = Math.max(0, i - 1);
        console.log(`Nether tunnel: liquid in column ${i}, sealing from column ${k}.`);
        break;
      }
    }
    const gaps = await fillShells(stretches, repair, k);
    if (gaps === null) return null;
    if (gaps > 0) console.log(`Nether tunnel: ${gaps} gaps behind where I got to; going on.`);
    if (!(await alongTunnel(stretches, Math.max(0, k - 1), guarded))) return null;
    if (k < saved) await keep(which, { dug: k, whole: false });
  }
  report(k === 0 ? `I'm starting my ${TITLE[which]}.` : `On with my ${TITLE[which]} (${k} of ${length} blocks dug).`);
  let torchDue = false;
  let retriedSeal = -1;
  const resumedAt = k;
  for (; k < length; k++) {
    if (isCommandCancelled() || dimensionNow() !== "the_nether") return null;
    const reason = turnBack();
    if (reason || blocksLeft() < BLOCKS_LEFT) {
      if (which === "forest" && k > resumedAt && (await import("./netherTrip")).routineReturn(reason)) {
        await closeBranch(stretches, k - 1);
      }
      if (!reason) report(`I'm out of blocks for my ${TITLE[which]}; more next time.`);
      return null;
    }
    const col = columnAt(stretches, k)!;
    const cells = cellsOf(col);
    // (its way out at the end, into the fortress: dug, never walled)
    const dig = [...cells.dig, ...(k === length - 1 ? opening : [])];
    const shell = (guarded ? shellOf(stretches, col) : cells.shell).filter((p) => !isOpening(p));
    if (guarded && !col.chamber && !col.last && !(await stopTunnelFlow(col))) {
      report(`I couldn't seal the flow at column ${k} of my ${TITLE[which]}. I'm turning back.`);
      return null;
    }
    // Lava (or water) in or round it sealed first: nothing next to it is dug
    for (const p of [...dig, ...shell]) if (isLiquid(p)) await place(p);
    for (const p of dig) {
      if (isOpenCell(p)) continue;
      // A fortress's bricks: it's there (they're the fortress's, never dug)
      if (guarded && /nether_brick|obsidian|ancient_debris|chest|barrel|ladder|_door|portal/.test(nameAt(p))) {
        console.log(`Nether tunnel: leaving ${nameAt(p)} in column ${k} intact.`);
        return null;
      }
      if (/nether_brick/.test(nameAt(p))) {
        await keep(which, { dug: length, whole: false });
        return p;
      }
      // (snow gives nothing without a shovel and is no loss: broken as it is,
      // or one snow block shut the tunnel for good)
      const how = /^snow/.test(nameAt(p)) ? { allowWithoutHarvest: true } : {};
      let broken = await breakBlockAtResult(p.x, p.y, p.z, how);
      if (!broken.ok && /lava|water|liquid/.test(broken.detail ?? "")) {
        await sealAround(p);
        broken = await breakBlockAtResult(p.x, p.y, p.z, how);
      }
      if (!broken.ok && !isOpenCell(p)) {
        console.log(`Nether tunnel: column ${k} left as it is (${broken.detail ?? broken.reason}); it ends here for now.`);
        return null;
      }
    }
    // Its floor, walls and roof made whole where the place is open
    await wallUp(stretches, k, shell.filter((p) => !solid(p)));
    // Lava that has flowed up to what it dug, from ahead too: shut off before
    // it walks in (its walks keep off lava beside them, and found no way)
    for (const p of dig) await sealAround(p);
    // ... and all that its walks count as beside its feet (above and below
    // the cells round them too: fire burning a step ahead, which its walks
    // count as lava, left no way into the column it had dug, and the tunnel
    // ended there)
    const digKeys = new Set(dig.map((p) => `${p.x},${p.y},${p.z}`));
    for (const w of [0, 1]) {
      const feet = add(col.at, col.side, w);
      for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]] as const)
        for (const dy of [-1, 0, 1]) {
          const q = { x: feet.x + dx, y: feet.y + dy, z: feet.z + dz };
          if (digKeys.has(`${q.x},${q.y},${q.z}`)) continue;
          if (isLiquid(q)) await place(q);
          // (fire on the netherrack counts as lava to its walks: put out)
          else if (/^(soul_)?fire$/.test(nameAt(q))) await breakBlockAtResult(q.x, q.y, q.z, { allowWithoutHarvest: true });
        }
    }
    // Lava a few blocks under: its walks only cross there on a floor of its
    // own strong blocks, so the rock it stands on there is changed for one
    // (left as it was, there was no way into the column it had just dug)
    const { forgetLavaCells, wantsOwnFloor } = await import("./netherTrip");
    for (const w of [0, 1]) {
      const feet = add(col.at, col.side, w);
      const under = { ...feet, y: feet.y - 1 };
      if (nameAt(under) === "soul_sand") {
        await replaceSoulSand(feet);
        continue;
      }
      if (!wantsOwnFloor(feet) || block() === null || !(await breakBlockAtResult(under.x, under.y, under.z)).ok) continue;
      await sealAround(under);
      await place(under);
      forgetLavaCells();
    }
    // Never on past a column with no floor: it can't stand there, and the
    // tunnel counted as dug further than it could be walked
    // (a mob standing where it goes, a hoglin on the ground below, moves on:
    // waited for a while before the trip is given up)
    const holes = (): P3[] => shell.filter((p) => p.y < col.at.y && !solid(p));
    for (let t = 0; t < WAIT_FOR_THEM && holes().length > 0 && !isCommandCancelled() && !turnBack(); t++) {
      const { holdPosition } = await import("../../managers/stuckWatch");
      holdPosition(WAIT_MS * 2);
      await pause(WAIT_MS);
      await wallUp(stretches, k, holes());
    }
    const noFloor = holes();
    if (noFloor.length > 0) {
      console.log(`Nether tunnel: column ${k}'s floor couldn't be put in (${noFloor.length} block${noFloor.length === 1 ? "" : "s"}); it ends here for now.`);
      // (never across a tunnel it already has: that only shut its own way)
      if (!dugBefore(col.at) && !sharedPassages.get(stretches)?.has(keyOf(col.at))) await closeFront(dig, sharedPassages.get(stretches));
      return null;
    }
    if (guarded && dig.some((p) => isLiquid(p) || isLiquid(add(p, col.dir)))) {
      report(`Liquid is still getting into my ${TITLE[which]} at column ${k}. I'm turning back.`);
      return null;
    }
    // Lava can reach a cleared lane while the walls go up. Sealing it
    // leaves a plug in the walk itself. Run the guarded dig once more
    // from the dry side, keeping the plugs in the next column intact.
    if (guarded && dig.some(solid)) {
      if (retriedSeal === k || shell.some(p => !solid(p))) {
        console.log(`Nether tunnel: leaving the seal in column ${k} in place.`);
        return null;
      }
      console.log(`Nether tunnel: reopening column ${k} after sealing the flow.`);
      retriedSeal = k;
      k--;
      continue;
    }
    // (a column with windows takes none: the next one then)
    torchDue ||= k % TORCH_EVERY === 0;
    const inFarm = which === "forest" && k >= (forest()?.farm?.entrance ?? Infinity);
    if (!inFarm && !col.chamber && torchDue && count("torch") > 0 && (await hangTorch(col))) torchDue = false;
    // On into it (never counted as dug till it stands in it: with that
    // walk failing, its record ran on past where it could go)
    // (what it knew of lava there is out of date now it's sealed)
    forgetLavaCells();
    const exposed = !col.stair && [0, 1].some(w => !solid(up(add(add(col.at, col.side, w), col.dir), -1)));
    const into = await walkColumn(col.at, exposed);
    if (!into.ok) {
      const me = bot.entity.position;
      console.log(`Nether tunnel: no way into column ${k} at ${col.at.x}, ${col.at.y}, ${col.at.z} (${describeFailure(into)}), from ${me.x.toFixed(2)}, ${me.y.toFixed(3)}, ${me.z.toFixed(2)}, ${bot.entity.onGround ? "on the ground" : "in the air"}; it ends here for now.`);
      // (never across a tunnel it already has: that only shut its own way)
      if (!dugBefore(col.at) && !sharedPassages.get(stretches)?.has(keyOf(col.at))) await closeFront(dig, sharedPassages.get(stretches));
      return null;
    }
    await keep(which, { dug: k + 1, whole: false });
    if (!exposed && !inFarm && !col.chamber && !col.platform && !col.stair && count("netherrack")) {
      if (!await takeTunnelOre(col, KEEP.trip.tunnelNuggets, turnBack)) return null;
    }
    if (which === "forest") {
      const stop = await looking(k);
      if ((stop || col.last) && !col.platform && !endgame().warpedSearch?.found) await closeBranch(stretches, k);
      if (stop) return null;
    } else if (which !== "shortcut" && k % LOOK_EVERY === 0) {
      await lookRound();
      if (await looking(k)) return null;
    }
  }
  report(`My ${TITLE[which]} is dug.`);
  return (await makeWhole(which, stretches, length)) ? "done" : null;
}

/** A torch up on one of column `c`'s walls, never on the ground, nor on a window. True once one hangs. */
async function hangTorch(c: { at: P3; side: P3 }): Promise<boolean> {
  const { placeWallTorch, TORCH_HEIGHTS } = await import("../../actions/digging");
  const toward = (d: P3): string => (d.x > 0 ? "east" : d.x < 0 ? "west" : d.z > 0 ? "south" : "north");
  for (const [cell, out] of [[c.at, back(c.side)], [add(c.at, c.side, 1), c.side]] as const) {
    if (isWindow(nameAt({ ...add(cell, out), y: cell.y + TORCH_HEIGHTS[0]! }))) continue;
    if (await placeWallTorch(v(cell), [toward(out)])) return true;
  }
  return false;
}

/** True for a column of a tunnel it dug before, looking for a fortress: its way to one may run along it. */
function dugBefore(at: P3): boolean {
  const e = endgame();
  const looked = e.netherExplore;
  if (!looked || !e.netherPortal || !e.netherAxis) return false;
  for (let door = 0; door < DOORS_OUT; door++) {
    const dug = doorDug(looked, door);
    if (dug <= 0) continue;
    const s = lookingFrom(e.netherPortal, e.netherAxis, door, dug);
    const i = (at.x - s.from.x) * s.dir.x + (at.z - s.from.z) * s.dir.z;
    if (i >= 0 && i < dug && add(s.from, s.dir, i).x === at.x && add(s.from, s.dir, i).z === at.z && at.y === s.from.y) return true;
  }
  return false;
}

/** Cap the next column, leaving the last step clear for the trip home.
 * In open air extend the floor by one block to support the first row. */
async function closeBranch(stretches: Stretch[], k: number, shared = sharedPassages.get(stretches)): Promise<void> {
  if (isCommandCancelled() || dimensionNow() !== "the_nether" || isAnyReflexActive()) return;
  const col = columnAt(stretches, k)!;
  const front = cellsOf(col).dig.map(p => add(p, col.dir));
  const feet = front.find(p => p.y === col.at.y && !shared?.has(keyOf(p)) && !solid(p));
  if (feet) {
    const support = up(feet, -1);
    const stone = block();
    if (stone && !solid(support) && !shared?.has(keyOf(support)) && solid(add(support, back(col.dir)))) {
      await placeBlockAt(stone, support, { against: v(back(col.dir)), exactly: true });
    }
  }
  await closeFront(front, shared);
}

const plugSupport = (at: Vec3) => [new Vec3(0, -1, 0), new Vec3(0, 1, 0), new Vec3(1, 0, 0),
  new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)]
  .find(d => solid(at.plus(d)) && withinReach(at.plus(d)));

/**
 * A column it stopped at closed off where it's open: left open over a lava
 * lake, a nudge and its way home took it out of there and into the fire.
 */
async function closeFront(dig: P3[], shared?: Set<string>): Promise<void> {
  const front = dig.filter(p => !shared?.has(keyOf(p)));
  if (!front.length) return;
  // A blast can knock the bot beyond reach of the floor. Build from any
  // reachable face, including the roof, without walking towards the gap.
  const gaps = () => front.filter(p => !solid(p));
  let open = gaps();
  while (open.length) {
    for (const p of open) {
      if (isCommandCancelled() || dimensionNow() !== "the_nether" || isAnyReflexActive()) return;
      const b = block();
      if (!b) break;
      const at = v(p);
      const against = plugSupport(at);
      if (!against) continue;
      if (/^(soul_)?fire$/.test(nameAt(p))) await breakBlock(at, { allowWithoutHarvest: true });
      if (isOpenCell(p) || isLiquid(p)) await placeBlockAt(b, at, { against, exactly: true });
    }
    // Each new block can support one that had no neighbour in reach.
    const left = gaps();
    if (left.length >= open.length) {
      console.log(`Nether tunnel: end still open at ${left.map(keyOf).join(" / ")}.`);
      return;
    }
    open = left;
  }
  console.log(`Nether tunnel: verified the end at ${v(front[0]!)} (${front.length} solid blocks).`);
}

const sharedPassages = new WeakMap<Stretch[], Set<string>>();
const walkways = new WeakMap<Stretch[], Set<string>>();

/**
 * Every cell some column of these stretches digs. A wall of one column can be
 * another's way (at the turn, the first leg's last walls are the second leg's
 * first cells): that is never a gap to fill, or it shuts the tunnel.
 */
function waysOf(stretches: Stretch[]): Set<string> {
  let ways = walkways.get(stretches);
  if (!ways) {
    ways = new Set();
    for (let c = 0; c < total(stretches); c++) for (const p of cellsOf(columnAt(stretches, c)!).dig) ways.add(keyOf(p));
    walkways.set(stretches, ways);
  }
  return ways;
}

/** The floor, walls and roof of column `k` that are its own, never a cell another column digs. */
function shellOf(stretches: Stretch[], col: { at: P3; side: P3; dir?: P3; stair?: boolean; chamber?: boolean; platform?: boolean; first?: boolean; last?: boolean }): P3[] {
  const ways = waysOf(stretches);
  const shared = sharedPassages.get(stretches);
  return cellsOf(col).shell.filter((p) => !ways.has(keyOf(p)) && !shared?.has(keyOf(p)));
}

// Along its tunnel in legs this long: what lies further off is not loaded, and a walk that far finds no way
const LEG = 30;

type TunnelColumn = NonNullable<ReturnType<typeof columnAt>>;

// A single block off the walking lane. Leave the floor, torches and the
// last layer of rock between the tunnel and a cave or lava intact.
function tunnelOre(col: TunnelColumn, goal: number) {
  const spots: { ore: P3; stand: P3; face: P3; name: string }[] = [];
  for (const w of [0, 1]) {
    const stand = add(col.at, col.side, w);
    for (let y = 0; y <= 3; y++) {
      const face = up(stand, Math.min(y, 2));
      const ore = y === 3 ? up(face) : add(face, col.side, w ? 1 : -1);
      const name = nameAt(ore);
      if (name === "nether_gold_ore" && count("gold_nugget") < goal ||
          name === "nether_quartz_ore" && count("quartz") < KEEP.trip.tunnelQuartz)
        spots.push({ ore, stand, face, name });
    }
  }
  return spots;
}

async function takeTunnelOre(col: TunnelColumn, goal: number, turnBack: () => string | null): Promise<boolean> {
  for (const { ore, stand, face, name } of tunnelOre(col, goal)) {
    const gold = name === "nether_gold_ore";
    if (gold ? count("gold_nugget") >= goal : count("quartz") >= KEEP.trip.tunnelQuartz) continue;
    const patch = count("netherrack") ? "netherrack" : blocksLeft() > BLOCKS_LEFT ? block() : null;
    if (!patch || isCommandCancelled() || turnBack() || isAnyReflexActive()) break;
    const safe = () => {
      if (dimensionNow() !== "the_nether" || isCommandCancelled() || isAnyReflexActive() || bagNearlyFull()) return false;
      if (nameAt(ore) !== name || !/^(air|cave_air)$/.test(nameAt(face)) || !solid(up(stand, -1)) ||
          !isOpenCell(stand) || !isOpenCell(up(stand)) || nameAt(up(ore)) === "gravel") return false;
      // Gold armour does not keep piglins calm when they see gold being mined.
      if (gold && Object.values(bot.entities).some(e => (e.name === "piglin" || e.name === "piglin_brute") &&
          e.position.distanceTo(bot.entity.position) <= 20)) return false;
      return [up(ore), up(ore, -1), ...[col.side, col.dir].flatMap(d => [add(ore, d), add(ore, d, -1)])]
        .every(p => keyOf(p) === keyOf(face) || solid(p));
    };
    if (!safe() || !(await walkColumn(stand)).ok || turnBack()) continue;
    const dug = await breakBlock(v(ore), { stillWanted: () => safe() && bot.entity.position.floored().equals(v(stand)) });
    if (!dug.ok || dug.value.alreadyGone) continue;
    // Give the drop time to reach the player before replacing the wall.
    await new Promise(resolve => setTimeout(resolve, 650));
    if (isCommandCancelled() || dimensionNow() !== "the_nether") return false;
    await placeBlockAt(patch, v(ore));
    if (!solid(ore)) return false;
  }
  return true;
}

function goldRoutes(): Stretch[][] {
  const { netherPortal: base, netherAxis: axis, netherExplore, warpedSearch, fortress, netherTunnel, shortcut } = endgame();
  if (!base || !axis) return [];
  const routes: Stretch[][] = [];
  if (shortcut?.whole) routes.push(shortcut.tunnel);
  if (fortress && netherTunnel?.whole) routes.push(tunnelTo(base, axis, fortress));
  for (let d = 0; d < DOORS_OUT; d++) {
    const dug = Math.max(netherExplore ? doorDug(netherExplore, d) : 0, warpedSearch?.finished[d] ?? 0);
    if (dug > 0) routes.push([lookingFrom(base, axis, d, dug)]);
  }
  return routes;
}

// Only inspect a short stretch of loaded tunnel at a time. Return by the
// same bends before trying another door, even with only part of the load.
async function searchTunnelGold(routes: Stretch[][], goal: number, turnBack: () => string | null): Promise<boolean> {
  const stop = () => isCommandCancelled() || dimensionNow() !== "the_nether" || !!turnBack() || isAnyReflexActive();
  const seen = new Set<string>();
  let complete = true;
  for (const route of routes) {
    if (stop() || count("gold_nugget") >= goal) return false;
    if (!await alongTunnel(route, 0, true)) { complete = false; continue; }
    for (let k = 0; k < total(route) - 1; k++) {
      if (stop() || count("gold_nugget") >= goal) { complete = false; break; }
      const col = columnAt(route, k)!;
      if (col.chamber || col.platform || col.stair || seen.has(keyOf(col.at))) continue;
      if (k % LOOK_EVERY && !tunnelOre(col, goal).length) continue;
      if (!await alongTunnel(route, k, true)) { complete = false; break; }
      seen.add(keyOf(col.at));
      if (stop() || !await takeTunnelOre(col, goal, turnBack)) { complete = false; break; }
      // A piglin, a missing tool or unsafe rock can leave visible gold for a later trip.
      if (tunnelOre(col, goal).some(p => p.name === "nether_gold_ore")) complete = false;
    }
    if (isCommandCancelled() || dimensionNow() !== "the_nether" || isAnyReflexActive()) return false;
    if (!await alongTunnel(route, 0, true)) return false;
  }
  return complete;
}

let nextGoldTrip = 0;

/** Search the covered routes once, then let the mine supply any remaining gold. */
export async function goldFromTunnels(short: number): Promise<ActionResult | null> {
  const routes = goldRoutes();
  const length = routes.reduce((n, route) => n + total(route), 0);
  if (!length || endgame().goldTunnelLength === length || Date.now() < nextGoldTrip) return null;
  const { netherTrip } = await import("./netherTrip");
  const { acquire } = await import("../acquire");
  const { liveWorld } = await import("../world");
  // A failed departure or a forced return must not start another trip immediately.
  nextGoldTrip = Date.now() + 60 * 60_000;
  report(`I'll check my Nether tunnels for ${short} gold nuggets for the dragon trip.`);
  return netherTrip(async turnBack => {
    const before = count("gold_nugget");
    const goal = before + short;
    let searched = false;
    let complete = false;
    // Only new drops count. Splitting an ingot would spend the gold we already have.
    const result = await acquire("gold_nugget", goal, {
      ...liveWorld,
      plan: (name, count) => ({ missing: [{ name, count }], needsTable: false }),
      sources: [{
        name: "mining gold in covered Nether tunnels",
        gets: name => name === "gold_nugget" && !searched,
        run: async () => {
          searched = true;
          complete = await searchTunnelGold(routes, goal, turnBack);
          return count("gold_nugget") > before ? ok() : fail("not_found", "no accessible gold in my tunnels");
        },
      }],
    });
    console.log(`Nether tunnels: brought in ${count("gold_nugget") - before} of ${short} gold nuggets.`);
    if (isCommandCancelled() || turnBack() || isAnyReflexActive()) return false;
    if (complete && !result.ok) await noteEndgame({ goldTunnelLength: length });
    return true;
  }, { ore: true, tunnelBlocks: 0 });
}

// The last stride can land in the requested column as the pathfinder
// reports no path. Check the exact cell before abandoning the whole trip.
async function walkColumn(p: P3, exposed = false): Promise<ActionResult> {
  const arrived = () => !isCommandCancelled() && !isAnyReflexActive() && dimensionNow() === "the_nether" &&
    bot.health > 0 && bot.entity?.onGround && bot.entity.position.floored().equals(v(p)) &&
    solid(up(p, -1)) && isOpenCell(p) && isOpenCell(up(p));
  if (arrived()) return ok();
  const goal = new pf.goals.GoalBlock(p.x, p.y, p.z);
  const result = exposed ? await sneakToFront(goal) : await goTo(goal);
  if (exposed && result.ok && !arrived()) return fail("unreachable", "no safe footing at the end of the tunnel");
  if (!result.ok && result.reason === "unreachable" && arrived()) {
    console.log(`Nether tunnel: already standing in ${v(p)} after the route failed. Continuing.`);
    return ok();
  }
  return result;
}

// A blast can knock it into the other lane while the pathfinder keeps
// pressing forward. Apply sneak after the walker updates its keys each tick.
async function sneakToFront(goal: pf.goals.GoalBlock): Promise<ActionResult> {
  const body = bot;
  const signal = currentSignal();
  const before = body.getControlState("sneak");
  let held = false;
  const guard = () => {
    if (bot !== body || !body.entity || body.health <= 0 || signal?.aborted || isAnyReflexActive() ||
        pathing.currentGoal() !== goal || dimensionNow() !== "the_nether") return;
    const pos = body.entity.position;
    if (pos.y !== goal.y || Math.hypot(pos.x - goal.x - 0.5, pos.z - goal.z - 0.5) > 3) return;
    setControl("sprint", false);
    setControl("jump", false);
    setControl("sneak", true);
    if (!held) console.log(`Nether tunnel: sneaking to the open edge at ${v(goal)}.`);
    held = true;
  };
  body.on("physicsTick", guard);
  try {
    return await goTo(goal);
  } finally {
    body.removeListener("physicsTick", guard);
    if (held && bot === body && !isAnyReflexActive() && !pathing.hasGoal()) setControl("sneak", before);
  }
}

/**
 * Walks along its tunnel to column `to`, a leg at a time from the column
 * nearest it. A block in a cell dug columns were dug through (walled in by a
 * gap fill, or by someone) is broken again from the column before it. True
 * once it's there.
 */
async function alongTunnel(stretches: Stretch[], to: number, walkOnly = false): Promise<boolean> {
  const { breakBlockAtResult } = await import("../../actions/blockBreaking");
  const me = bot.entity.position;
  let at = 0;
  for (let c = 0, best = Infinity; c < total(stretches); c++) {
    const p = columnAt(stretches, c)!.at;
    const d = Math.abs(p.x - me.x) + Math.abs(p.y - me.y) + Math.abs(p.z - me.z);
    if (d < best) [best, at] = [d, c];
  }
  const goal = columnAt(stretches, to)!.at;
  // Reach each bend before asking for the next straight walk. The shortcut
  // has two lanes, while the farm door still needs its exact approach.
  const shortcut = stretches.some(s => s.chamber);
  if (walkOnly && at > to && (shortcut || stretches.some(s => s.platform))) {
    while (at > to && !isCommandCancelled()) {
      let next = Math.max(to, at - LEG);
      for (let k = at - 1; k > next; k--) {
        if (columnAt(stretches, k)!.last) { next = k; break; }
      }
      const col = columnAt(stretches, next)!;
      const step = await walkColumn(col.at);
      if (!step.ok) {
        console.log(`${shortcut ? "Stronghold tunnel" : "Warped forest"}: walking back to ${v(col.at)} from ${bot.entity?.position} failed (${describeFailure(step)}).`);
        if (!shortcut || isCommandCancelled() || dimensionNow() !== "the_nether" ||
            (step.reason !== "unreachable" && step.reason !== "timeout")) return false;
        const other = add(col.at, col.side);
        const retry = await walkColumn(other);
        if (!retry.ok) {
          console.log(`Stronghold tunnel: second lane to ${v(other)} failed (${describeFailure(retry)}).`);
          return false;
        }
      }
      at = next;
    }
    return at === to;
  }
  while (at > to + LEG && !isCommandCancelled()) {
    at -= LEG;
    const leg = columnAt(stretches, at)!.at;
    if (!(await walkColumn(leg)).ok) return false;
  }
  if (at >= to) return (await walkColumn(goal)).ok;
  let opened = 0;
  while (at < to && !isCommandCancelled()) {
    let next = Math.min(to, at + LEG);
    if (walkOnly) {
      for (let c = at + 1; c < next; c++) if (columnAt(stretches, c)!.last) { next = c; break; }
    }
    for (let c = at + 1; !walkOnly && c <= next; c++) {
      const blocked = cellsOf(columnAt(stretches, c)!).dig.filter((p) => solid(p));
      if (blocked.length === 0) continue;
      const before = columnAt(stretches, c - 1)!.at;
      if (!(await walkColumn(before)).ok) return false;
      for (const p of blocked) if ((await breakBlockAtResult(p.x, p.y, p.z)).ok) opened++;
    }
    const col = columnAt(stretches, next)!;
    const step = await walkColumn(col.at);
    if (!step.ok) {
      console.log(`Nether tunnel: from ${bot.entity.position} to column ${next} at ${v(col.at)} failed (${describeFailure(step)}).`);
      if (!walkOnly || isCommandCancelled() || !(await walkColumn(add(col.at, col.side))).ok) return false;
    }
    at = next;
  }
  if (opened > 0) console.log(`Nether tunnel: opened ${opened} blocks that stood in the way of columns it had dug.`);
  return at >= to;
}

/** The first of its columns before `k` with a gap in its floor, walls or roof that it can see; `k` with none. */
function firstGap(stretches: Stretch[], k: number): number {
  for (let c = 0; c < k; c++) {
    const col = columnAt(stretches, c);
    if (col && shellOf(stretches, col).some((p) => knownBlock(v(p)) !== null && !solid(p))) return c;
  }
  return k;
}

/** Along one of its tunnels once more: any gap in its floor, walls or roof filled. True once there's none left. */
async function makeWhole(which: Which, stretches: Stretch[], length: number): Promise<boolean> {
  // A finished search branch is already walkable. Inspect it on the way
  // home, while the far end is loaded, to get back before nightfall.
  const gaps = await fillShells(stretches, 0, length, which === "forest");
  if (gaps === null) return false;
  await keep(which, { dug: length, whole: gaps === 0 });
  if (gaps > 0) console.log(`Nether tunnel: ${gaps} gaps in its walls left; next time.`);
  return gaps === 0;
}

/**
 * The open floor, walls and roof of columns `from` to `to` - 1 filled, each
 * from the column before it (a step over open air has nothing to stand on
 * till it's done). How many it couldn't fill; null when stopped.
 */
async function fillShells(stretches: Stretch[], from: number, to: number, returning = false): Promise<number | null> {
  let gaps = 0;
  for (let i = 0; i < to - from; i++) {
    const k = returning ? to - 1 - i : from + i;
    if (isCommandCancelled() || dimensionNow() !== "the_nether") return null;
    const col = columnAt(stretches, k)!;
    const open = shellOf(stretches, col).filter((p) => !solid(p));
    const lanes = [col.at, add(col.at, col.side)];
    if (!open.length && !lanes.some(p => nameAt(up(p, -1)) === "soul_sand")) continue;
    if (k < 3) console.log(`Nether tunnel: column ${k} has open cells: ${open.map((p) => `${p.x},${p.y},${p.z} ${nameAt(p) || "?"}`).join("; ")}.`);
    const approach = returning ? Math.min(to - 1, k + 1) : Math.max(0, k - 1);
    const stand = columnAt(stretches, approach)!.at;
    // (with no way to the column before it, nothing further on is reached either)
    if (!(await alongTunnel(stretches, approach, sharedPassages.has(stretches)))) {
      const me = bot.entity.position;
      console.log(`Nether tunnel: no way to column ${approach} at ${stand.x}, ${stand.y}, ${stand.z} to fill its gaps, from ${me.x.toFixed(1)}, ${me.y.toFixed(1)}, ${me.z.toFixed(1)}.`);
      return null;
    }
    // (looked at again once it's there: from afar what it couldn't see
    // counted as open, and its own walls there as gaps it never filled)
    for (const feet of lanes) {
      if (nameAt(up(feet, -1)) !== "soul_sand") continue;
      await replaceSoulSand(feet);
      if (!solid(up(feet, -1))) return null;
    }
    gaps += await wallUp(stretches, k, shellOf(stretches, col).filter((p) => !solid(p)));
  }
  return gaps;
}

/** Its tunnel to the fortress, then the sleeve into it; true once the way in is open. */
export async function digTunnel(turnBack: () => string | null): Promise<boolean> {
  const e = endgame();
  if (dimensionNow() !== "the_nether" || !e.netherPortal || !e.netherAxis || !e.fortress) return false;
  const stretches = tunnelTo(e.netherPortal, e.netherAxis, e.fortress);
  const toFortress = await digAlong("fortress", stretches, turnBack);
  if (toFortress === null) {
    // The base chests can be outside the loaded chunks at the work face.
    const { routineReturn } = await import("./netherTrip");
    if (!isCommandCancelled() && dimensionNow() === "the_nether" && (endgame().netherTunnel?.dug ?? 0) > 0 &&
        bot.entity.position.distanceTo(v(e.netherPortal)) > 8 && routineReturn(turnBack())) {
      await alongTunnel(stretches, 0, true);
    }
    return false;
  }
  if (toFortress !== "done") {
    report("My tunnel has come to the fortress.");
    await noteEndgame({ netherSleeve: { stretches: [], dug: 0, whole: true, open: true } });
    return true;
  }
  const reached = await wayDown(stretches, turnBack);
  if (endgame().netherWay?.stairs && !isCommandCancelled() && dimensionNow() === "the_nether") {
    const { routineReturn } = await import("./netherTrip");
    if (routineReturn(turnBack())) await alongTunnel(stretches, 0, true);
  }
  return reached;
}

// Past a tunnel's end as it's dug, these columns count as its own too (it steps into each one it digs)
const DIG_AHEAD = 3;

/**
 * Every cell it has dug or built to walk in, in the Nether: its tunnels (to
 * the fortress, the sleeve into it, the one out looking for one) as far as
 * each is dug, its walkway, its shaft and the way out at its foot. Its walks
 * there keep to them (netherTrip's keepSafeInTheNether). Pure but for its memory.
 */
export function netherPassageCells(includeShortcut = true, ahead = includeShortcut ? DIG_AHEAD : 0, includeForest = true): P3[] {
  const e = endgame();
  if (!e.netherPortal || !e.netherAxis) return [];
  const cells: P3[] = [];
  const along = (stretches: Stretch[], dug: number): void => {
    for (let k = 0; k < Math.min(dug + ahead, total(stretches)); k++) {
      const c = columnAt(stretches, k);
      if (!c) break;
      cells.push(...cellsOf(c).dig);
    }
  };
  if (includeShortcut && e.shortcut?.lit) along(e.shortcut.tunnel, e.shortcut.dug);
  if (includeShortcut && e.shortcut?.way) cells.push(e.shortcut.far.inner, up(e.shortcut.far.inner));
  if (e.fortress && (e.netherTunnel?.dug ?? 0) > 0) along(tunnelTo(e.netherPortal, e.netherAxis, e.fortress), e.netherTunnel!.dug);
  if (e.netherSleeve && e.netherSleeve.dug > 0) along(e.netherSleeve.stretches as Stretch[], e.netherSleeve.dug);
  // (every door's tunnel as far as it's dug; the one it digs now a little
  // further, where it goes next)
  const looked = e.netherExplore;
  for (let door = 0; looked && door < DOORS_OUT; door++) {
    const dug = doorDug(looked, door);
    if (dug > 0 || door === (looked.door ?? 0)) along([lookingFrom(e.netherPortal, e.netherAxis, door, door === (looked.door ?? 0) ? reachOf(looked) : dug)], dug);
  }
  const forest = includeForest && e.warpedSearch;
  if (forest) {
    for (const [door, dug] of forest.finished.entries()) {
      if (dug > 0) along([lookingFrom(e.netherPortal, e.netherAxis, door, dug)], dug);
    }
    if (forest.door < DOORS_OUT) {
      const length = forest.found ? forest.dug : forest.reach ?? FOREST_LENGTH;
      const farm = forest.farm;
      if (farm?.bridge && (ahead || farm.ready)) {
        for (const p of platformPlan(farm.bridge, farm.stairs, savedRadius(farm)).rows.flat()) cells.push(p, up(p), up(p, 2));
      }
      along(forest.farm?.tunnel ?? forest.sleeve?.tunnel ?? [lookingFrom(e.netherPortal, e.netherAxis, forest.door, length)], forest.dug);
    }
  }
  cells.push(...spawnerWayCells());
  for (const way of [e.netherWay, includeShortcut && e.shortcut?.way]) {
    if (!way) continue;
    if (way.stairs) {
      cells.push(...wayRoom([way.start, ...way.path.slice(0, way.done + (ahead ? 1 : 0))]));
      if (way.open || (ahead && way.done === way.path.length)) cells.push(way.exit, up(way.exit));
      continue;
    }
    for (const p of way.path as P3[]) cells.push(p, up(p), up(p, 2));
    for (let y = way.shaft.bottom; y <= way.shaft.top + 2; y++) cells.push({ x: way.shaft.x, y, z: way.shaft.z });
    const exit = way.exit as P3;
    cells.push(exit, up(exit));
  }
  return cells;
}

// --- Its covered way to the blaze spawner ---------------------------------------
// From the foot of its shaft to the blaze spawner along the fortress's own
// floor, walled on both sides and roofed (only where there's air: the
// bridge's floor and railings stay), so wither skeletons and blazes can't
// get at it on the way; worked out once and kept (endgame.spawnerWay).

// The way ends this near the spawner (by its spot there)
const WAY_TO_SPAWNER = 3;
// It's looked for no further than this round the spawner
const WAY_ROUND = 48;
const WAY_NODES = 60_000;
// A torch every this many steps along it
const WAY_TORCH_EVERY = 6;
const keyOf = (p: P3): string => `${p.x},${p.y},${p.z}`;
const FORTRESS_FLOOR = /nether_brick|spawner/;
// The rock it digs out of its way along the fortress's floor, and what each block costs there
const ON_THE_FLOOR = /^(netherrack|soul_sand|soul_soil|basalt|smooth_basalt|blackstone|nether_quartz_ore|nether_gold_ore|glowstone)$/;
const DUG_COST = 3;

/**
 * The way on the fortress's floor from `from` to within WAY_TO_SPAWNER of
 * `to`: each step on its bricks, with room to stand, a block up or down at
 * most; null with none. Pure over `w`.
 */
export function planSpawnerWay(from: P3, to: P3, w: Looks & { liquid?: (p: P3) => boolean } = { name: nameAt, open: isOpenCell, solid }, avoid: P3[] = []): P3[] | null {
  const liquid = w.liquid ?? ((p: P3): boolean => /^(lava|water)$/.test(w.name(p)));
  // Rock lying on the fortress's floor (a fortress under the rock has its
  // bridge filled with it here and there) is dug out of the way: never gravel
  // (it falls), never one with lava or water beside it, never its bricks
  const dig = (p: P3): boolean => ON_THE_FLOOR.test(w.name(p)) && ![p, up(p), ...AROUND.map((d) => add(p, d))].some(liquid);
  const room = (p: P3): number => (w.open(p) ? 0 : dig(p) ? 1 : Infinity);
  // (the cells of its hall at the foot of its shaft are never part of it)
  const standCost = (p: P3): number => (FORTRESS_FLOOR.test(w.name(up(p, -1))) && !avoid.some((a) => sameXZ(a, p)) ? room(p) + room(up(p)) : Infinity);
  const prev = new Map<string, string | null>([[keyOf(from), null]]);
  const best = new Map<string, number>([[keyOf(from), 0]]);
  // (cheapest first: a step through open air costs 1, each block dug DUG_COST more)
  const buckets: P3[][] = [[from]];
  let goal: P3 | null = null;
  // (a fortress spreads over a hundred blocks and more: the search box reaches back to where it starts)
  const round = Math.max(WAY_ROUND, Math.abs(from.x - to.x) + Math.abs(from.z - to.z) + 16);
  for (let c = 0; c < buckets.length && !goal && prev.size < WAY_NODES; c++) {
    for (const p of buckets[c] ?? []) {
      if ((best.get(keyOf(p)) ?? Infinity) < c) continue;
      if (Math.abs(p.x - to.x) + Math.abs(p.z - to.z) <= WAY_TO_SPAWNER && Math.abs(p.y - to.y) <= 2) {
        goal = p;
        break;
      }
      for (const d of AROUND) {
        for (const dy of [0, 1, -1]) {
          const n = { x: p.x + d.x, y: p.y + dy, z: p.z + d.z };
          if (Math.abs(n.x - to.x) > round || Math.abs(n.z - to.z) > round) continue;
          let cost = standCost(n);
          // (a step up needs room over where it stands, a step down over where it goes)
          if (dy === 1) cost += room(up(p, 2));
          if (dy === -1) cost += room(up(n, 2));
          if (cost === Infinity) continue;
          const total = c + 1 + cost * DUG_COST;
          if ((best.get(keyOf(n)) ?? Infinity) <= total) break;
          best.set(keyOf(n), total);
          prev.set(keyOf(n), keyOf(p));
          (buckets[total] ??= []).push(n);
          break;
        }
      }
    }
  }
  if (!goal) return null;
  const path: P3[] = [];
  for (let k: string | null = keyOf(goal); k; k = prev.get(k) ?? null) {
    const [x, y, z] = k.split(",").map(Number) as [number, number, number];
    path.unshift({ x, y, z });
  }
  return path;
}

/**
 * What closes in step `k` of the way: both sides, as high as it walks
 * (a block higher where the way steps up), and a roof over it. Never a cell
 * of the way itself. Pure.
 */
export function coverOf(path: P3[], k: number): P3[] {
  const p = path[k]!;
  const column = new Map<string, number[]>();
  for (const q of path) column.set(`${q.x},${q.z}`, [...(column.get(`${q.x},${q.z}`) ?? []), q.y]);
  const higher = [path[k - 1], path[k + 1]].some((q) => q !== undefined && q.y > p.y);
  const top = p.y + 2 + (higher ? 1 : 0);
  const out: P3[] = [];
  for (const d of AROUND) {
    const side = { x: p.x + d.x, z: p.z + d.z };
    // (the way goes on there: no wall across it)
    if ((column.get(`${side.x},${side.z}`) ?? []).some((y) => Math.abs(y - p.y) <= 1)) continue;
    // A footing under it first (over the bridge's edge there's only air to
    // put it against), then the wall up to the roof's height, so the roof has
    // something beside it
    out.push({ ...side, y: p.y - 1 });
    for (let y = p.y; y <= top; y++) out.push({ ...side, y });
  }
  out.push({ x: p.x, y: top, z: p.z });
  return out;
}

/**
 * Where it walks in its covered way: each step and the cell over it, and
 * one more where the next or last step is higher (room to step up). Pure.
 */
export function wayRoom(path: P3[]): P3[] {
  return path.flatMap((p, k) => {
    const higher = [path[k - 1], path[k + 1]].some((q) => q !== undefined && q.y > p.y);
    return [p, { ...p, y: p.y + 1 }, ...(higher ? [{ ...p, y: p.y + 2 }] : [])];
  });
}

const OWN = /^(cobblestone|cobbled_deepslate)$/;

/**
 * Its own blocks taken out of where it walks in its covered way, within 4
 * of where it stands (its spot's walls once went across it there). How
 * many it took out.
 */
export async function clearWayBack(): Promise<number> {
  const path = (endgame().spawnerWay?.path ?? []) as P3[];
  if (path.length === 0) return 0;
  const { breakBlockAtResult } = await import("../../actions/blockBreaking");
  let taken = 0;
  for (const c of wayRoom(path).filter((c) => v(c).distanceTo(bot.entity.position) <= 4)) {
    if (OWN.test(nameAt(c)) && (await breakBlockAtResult(c.x, c.y, c.z)).ok) taken++;
  }
  return taken;
}

function passage(path: P3[], spawner: P3) {
  const { netherWay, spawnerNook } = endgame();
  return spawnerPassage(path, spawner, netherWay?.stairs ? netherWay.path : [], spawnerNook);
}

/** True right by the foot of its shaft, as high as it takes to get onto its ladder. Pure. */
export const nearFoot = (c: P3, foot: P3): boolean => Math.abs(c.x - foot.x) <= 1 && Math.abs(c.z - foot.z) <= 1 && c.y >= foot.y - 1 && c.y <= foot.y + 3;

/**
 * About how many blocks what's left of its covered way takes (every cell of
 * its steps still to do, solid or not: an upper bound), or `unknown` before
 * the way is planned. 0 once it's whole.
 */
export function spawnerWayLeft(unknown: number): number {
  const way = endgame().spawnerWay;
  if (way?.whole && way.wide) return 0;
  if (!way) return unknown;
  const spawner = endgame().blazeSpawner;
  if (!spawner) return unknown;
  const { steps } = passage(way.path, spawner);
  // An older route needs the landing and the last bend rebuilt.
  const pending = steps.filter((_, k) => k >= way.done || (!way.wide && (k < 2 || k >= steps.length - APPROACH - 2)));
  const n = pending.reduce((sum, step) => sum + step.cover.length, 0);
  return Math.min(n, unknown);
}

/** The cells of its covered way: where it walks in it. */
export function spawnerWayCells(): P3[] {
  const { spawnerWay: way, blazeSpawner, spawnerNook: nook } = endgame();
  if (way?.wide && way.whole && blazeSpawner) return passage(way.path, blazeSpawner).steps.flatMap(s => s.room);
  return [...wayRoom(way?.path ?? []), ...(nook ? [nook, up(nook)] : [])];
}

/** The nook is this many steps back from the end of its way (past the steps up into the room). */
const NOOK_BACK = 5;

/**
 * Its covered way bent into an L where it waits: one cell off a straight,
 * level stretch a few steps back from the end, walled on its far side and
 * roofed by the way's own roof, so from the spawner's room only the way
 * itself shows and blazes that come in after it reach it one at a time, round
 * the corner. Made from the way's own side wall (its far side put up first, then
 * the wall taken out), kept in endgame.spawnerNook. Null where no stretch
 * of the way allows it (then it waits in the way itself).
 */
export async function buildNook(): Promise<P3 | null> {
  const path = (endgame().spawnerWay?.path ?? []) as P3[];
  const kept = endgame().spawnerNook as P3 | undefined;
  if (kept) return kept;
  if (path.length < NOOK_BACK + 4) return null;
  const end = path.length - 1;
  const { breakBlockAtResult } = await import("../../actions/blockBreaking");
  const { placeBlockResult } = await import("../../actions/blockPlacing");
  const onPath = new Set(spawnerWayCells().map(q => `${q.x},${q.z}`));
  for (let j = end - NOOK_BACK; j >= Math.max(1, end - NOOK_BACK - 8); j--) {
    const p = path[j]!;
    const a = path[j - 1]!;
    const c = path[j + 1]!;
    const along = a.x === p.x && c.x === p.x ? { x: 0, z: 1 } : a.z === p.z && c.z === p.z ? { x: 1, z: 0 } : null;
    if (!along || a.y !== p.y || c.y !== p.y) continue;
    for (const d of [{ x: -along.z, z: along.x }, { x: along.z, z: -along.x }]) {
      const n = { x: p.x + d.x, y: p.y, z: p.z + d.z };
      const outer = { x: n.x + d.x, y: p.y, z: n.z + d.z };
      if (onPath.has(`${n.x},${n.z}`) || onPath.has(`${outer.x},${outer.z}`)) continue;
      // Shut in along the way by the way's own walls, with a floor under it
      const walled = [-1, 1].every((s) => [0, 1].every((h) => solid({ x: n.x + along.x * s, y: p.y + h, z: n.z + along.z * s })));
      if (!walled || !solid(up(n, -1))) continue;
      if ([-1, 0, 1, 2].some((h) => isLiquid(up(outer, h)) || isLiquid(up(n, h)))) continue;
      if (!(await goTo(new pf.goals.GoalBlock(p.x, p.y, p.z))).ok) continue;
      const b = block();
      if (!b) return null;
      // The far side first (against the wall that's still there), then the wall out
      for (const h of [-1, 0, 1, 2]) {
        const c2 = up(outer, h);
        if (knownBlock(v(c2))?.boundingBox === "empty" && !isLiquid(c2)) await placeBlockResult(b, c2.x, c2.y, c2.z, "side");
      }
      if (![0, 1].every((h) => solid(up(outer, h))) || !solid(up(n, 2))) continue;
      for (const h of [0, 1]) if (OWN.test(nameAt(up(n, h)))) await breakBlockAtResult(n.x, n.y + h, n.z);
      if (![0, 1].every((h) => isOpenCell(up(n, h)))) continue;
      await noteEndgame({ spawnerNook: n });
      console.log(`Covered way: a nook for waiting, round a bend at (${n.x}, ${n.y}, ${n.z}).`);
      return n;
    }
  }
  return null;
}

/** Fire in the cells right round `at` and round where it stands put out (a punch); how many. */
async function putOutFires(at: P3): Promise<number> {
  const { breakBlockAtResult } = await import("../../actions/blockBreaking");
  const me = bot.entity.position.floored();
  let out = 0;
  for (const c of [at, { x: me.x, y: me.y, z: me.z }]) {
    for (let dx = -2; dx <= 2; dx++) for (let dy = -1; dy <= 3; dy++) for (let dz = -2; dz <= 2; dz++) {
      const p = { x: c.x + dx, y: c.y + dy, z: c.z + dz };
      if (!/^(fire|soul_fire)$/.test(nameAt(p)) || v(p).distanceTo(bot.entity.position) > 5) continue;
      if ((await breakBlockAtResult(p.x, p.y, p.z)).ok) out++;
    }
  }
  return out;
}

/**
 * Its covered way to the blaze spawner (see above) built on, from the foot
 * of its shaft, till it's whole, `turnBack()` says or it's out of blocks.
 * True once it's whole.
 */
export async function coverWayToSpawner(spawner: P3, turnBack: () => string | null): Promise<boolean | Failed> {
  let way = endgame().spawnerWay;
  const plan = endgame().netherWay;
  if (!plan) return false;
  const { exit, hall, shaft } = plan;
  if (!way) {
    const path = planSpawnerWay(hall && hall.room.length > 0 ? (hall.mouth as P3) : exit, spawner, undefined, (hall?.room ?? []) as P3[]);
    if (!path) {
      report("I found no way along the fortress's floor to the blaze spawner to wall in.");
      return fail("blocked_route", `no covered route to the Nether spawner at ${v(spawner)}`);
    }
    way = { path, done: 0, wide: true };
    await noteEndgame({ spawnerWay: way });
    report(`I'm walling in my way to the blaze spawner first: ${path.length} steps along the fortress.`);
  }
  const path = way.path as P3[];
  const { placeBlockResult } = await import("../../actions/blockPlacing");
  const { forgetLavaCells, forgetPassages } = await import("./netherTrip");
  const { breakBlockAtResult } = await import("../../actions/blockBreaking");
  const { steps, mouth } = passage(path, spawner);
  // Only a ladder needs room to mount it. The stair opening is already
  // part of the outline, including the jump back up from the landing.
  const ladder = (c: P3): boolean => !plan.stairs && (
    nearFoot(c, exit) || (Math.abs(c.x - shaft.x) <= 1 && Math.abs(c.z - shaft.z) <= 1 && c.y >= shaft.bottom - 1)
    || (hall?.room ?? []).some(r => sameXZ(r, c) && c.y >= r.y - 1 && c.y <= r.y + 2));
  const stop = () => isCommandCancelled() || dimensionNow() !== "the_nether" || !!turnBack();
  const wasWhole = way.whole && way.wide;
  const built = way.done;
  for (let k = 0; k < path.length; k++) {
    if (isCommandCancelled() || dimensionNow() !== "the_nether") return false;
    const why = turnBack();
    if (why) {
      report(`My covered way to the blaze spawner isn't finished (${k} of ${path.length} steps): ${why}.`);
      return false;
    }
    const p = path[k]!;
    const section = steps[k]!;
    const cover = section.cover.filter(c => !ladder(c));
    const room = [...section.room];
    if (k === path.length - 1) {
      for (const f of mouth) {
        const base = /nether_brick/.test(nameAt(f)) ? up(f) : f;
        room.push(base, up(base), up(base, 2));
      }
    }
    // Recheck finished work, including paths saved before the wider stairs.
    // Travel only over checked steps, in short legs as chunks come into view.
    const ready = () => cover.every(solid) && room.every(isOpenCell);
    const at = path[k - 1] ?? p;
    if (k < built && ready() && v(at).distanceTo(bot.entity.position) < LEG) continue;
    if (k > way.done) {
      way = { path, done: k, wide: true };
      await noteEndgame({ spawnerWay: way });
      forgetPassages();
    }
    const walk = () => goTo(new pf.goals.GoalBlock(at.x, at.y, at.z), { stopWhen: stop });
    let there = await walk();
    if (stop()) return false;
    // (again after a moment, up to twice: a fireball bursting on it leaves fire, and its walks keep off fire as they do off lava;
    // the fire is put out and what its walks remember of it forgotten)
    for (let again = 0; again < 2 && !there.ok && v(at).distanceTo(bot.entity.position) > 2 && !isCommandCancelled(); again++) {
      const out = await putOutFires(at);
      if (out > 0) console.log(`Covered way: put out ${out} fires round step ${k - 1}.`);
      forgetLavaCells();
      await pause(2_000);
      if (stop()) return false;
      there = await walk();
      if (stop()) return false;
    }
    if (!there.ok && v(at).distanceTo(bot.entity.position) > 2) {
      report(`I couldn't get along my way to the blaze spawner (step ${k} of ${path.length}).`);
      console.log(`Covered way: to step ${k - 1} at (${at.x}, ${at.y}, ${at.z}) from ${bot.entity.position.floored()}: ${describeFailure(there)}.`);
      const me = bot.entity.position.floored();
      const seen = new Set<string>();
      for (const c of [me, at]) for (let dx = -2; dx <= 2; dx++) for (let dy = -1; dy <= 3; dy++) for (let dz = -2; dz <= 2; dz++) {
        const n = nameAt({ x: c.x + dx, y: c.y + dy, z: c.z + dz });
        if (/fire|lava|magma|torch/.test(n)) seen.add(`${n}@${c.x + dx},${c.y + dy},${c.z + dz}`);
      }
      console.log(`Covered way: round it: ${[...seen].slice(0, 12).join(" ") || "no fire, lava or torch"}; on ${nameAt(up(me, -1))}, the step on ${nameAt(up(at, -1))}.`);
      return there.reason === "unreachable" ? fail("blocked_route", `Nether spawner walk, step ${k} at ${v(at)}: ${there.detail}`) : false;
    }
    if (stop()) return false;
    if (k < built && ready()) continue;
    if (way.whole || k < way.done) {
      way = { path, done: k, wide: true };
      await noteEndgame({ spawnerWay: way });
      forgetPassages();
    }
    const blocked = (c: P3, why: string): false | Failed => {
      const name = nameAt(c);
      const detail = `Nether spawner passage, step ${k + 1}, ${why} at ${v(c)} (${name || "unloaded"})`;
      console.log(detail);
      report(`I couldn't finish step ${k + 1} of my covered way to the blaze spawner. I'll come back to it.`);
      return !name || why === "out of stone" || stop() ? false : fail("blocked_route", detail);
    };
    // Enclose the larger space before removing the old side and ceiling.
    // Retry unsupported cells after their neighbours have gone in.
    for (let pass = 0; pass < 2; pass++) {
      for (const c of cover) {
        if (solid(c)) continue;
        if (stop()) return false;
        const b = block();
        if (!b) return blocked(c, "out of stone");
        // The placement routine breaks small mushrooms before laying stone.
        if (!/^(air|cave_air|void_air|lava|water|fire|soul_fire|torch|wall_torch|red_mushroom|brown_mushroom)$/.test(nameAt(c))) return blocked(c, "cannot seal");
        await placeBlockResult(b, c.x, c.y, c.z, "side");
      }
      if (cover.every(solid)) break;
    }
    const gap = cover.find(c => !solid(c));
    if (gap) return blocked(gap, "gap");
    // A lower scaffold can still support another block across the stairs.
    for (const c of room.sort((a, b) => b.y - a.y)) {
      if (isOpenCell(c)) continue;
      if (stop()) return false;
      const name = nameAt(c);
      if (!(ON_THE_FLOOR.test(name) || STRONG.includes(name) || /^(fire|soul_fire)$/.test(name))
          || [c, up(c), up(c, -1), ...AROUND.map(d => add(c, d))].some(isLiquid)) return blocked(c, "unsafe to clear");
      if (withinReach(v(c))) await breakBlockAtResult(c.x, c.y, c.z);
      if (!isOpenCell(c)) return blocked(c, "blocked passage");
    }
    if (stop() || !ready()) return false;
    // (a torch two steps behind: it stands on the one behind)
    const back = path[k - 2];
    if (back && k % WAY_TORCH_EVERY === 0 && count("torch") > 0 && /air$/.test(nameAt(back)) && FORTRESS_FLOOR.test(nameAt(up(back, -1)))) await placeBlockResult("torch", back.x, back.y, back.z, "bottom");
    forgetLavaCells();
    way = { path, done: k + 1, wide: true };
    await noteEndgame({ spawnerWay: way });
  }
  if (stop() || !path.length) return false;
  await noteEndgame({ spawnerWay: { path, done: path.length, whole: true, wide: true }, blazePost: path.at(-1) });
  forgetPassages();
  if (!wasWhole) report("My way to the blaze spawner is sealed, with two lanes and three blocks of headroom at the end.");
  return true;
}

/** The four ways along the ground. */
const AROUND: P3[] = [{ x: 1, y: 0, z: 0 }, { x: -1, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }, { x: 0, y: 0, z: -1 }];
const up = (p: P3, n = 1): P3 => ({ ...p, y: p.y + n });
const sameXZ = (a: P3, b: Pick<P3, "x" | "z">): boolean => a.x === b.x && a.z === b.z;
// Its way down looks this far round its tunnel's end for the fortress's bridge
const DECK_ROUND = 24;
const DECK_DOWN = 30;
const FACE: Record<string, string> = { "1,0": "east", "-1,0": "west", "0,1": "south", "0,-1": "north" };

type WayPlan = NonNullable<ReturnType<typeof endgame>["netherWay"]>;
/** How it sees the blocks (the world it has loaded; a copy of one in a replay). */
export type Looks = { name: (p: P3) => string; open: (p: P3) => boolean; solid: (p: P3) => boolean };

/**
 * Its way down to the fortress, worked out once from what's there: from
 * the last bit of its tunnel with a floor, a walkway straight on at the
 * same height (one turn at most) to beside a spot over the fortress's
 * bridge, then a shaft down to that bridge, walled all round, with a
 * ladder all the way: its way in and out. Only blocks are put in (none of
 * it is dug but its own scaffolding in the walkway's way), and the bridge
 * is right under the shaft: nothing to fall into. Null with no bridge in
 * reach.
 */
export function planWayDown(tunnel: Stretch[], w: Looks = { name: nameAt, open: isOpenCell, solid }): WayPlan | null {
  const isBrick = (p: P3): boolean => w.name(p) === "nether_bricks";
  let from: { at: P3; dir: P3 } | null = null;
  for (let k = total(tunnel) - 1; k >= 0 && !from; k--) {
    const c = columnAt(tunnel, k)!;
    if (w.solid(up(c.at, -1))) from = { at: c.at, dir: c.dir };
  }
  if (!from) return null;
  const S = from.at;
  // A spot in the middle of the bridge's deck (bricks under it and on 3 sides of it, not its 1-wide railing; open over it up to the walkway's roof), the nearest first
  const deck = (p: P3): boolean => isBrick(up(p, -1)) && AROUND.filter((d) => isBrick(up(add(p, d), -1))).length >= 3;
  const clearOver = (p: P3): boolean => {
    for (let y = p.y; y <= S.y + 2; y++) if (!w.open({ ...p, y })) return false;
    return true;
  };
  const spots: P3[] = [];
  for (let dx = -DECK_ROUND; dx <= DECK_ROUND; dx++)
    for (let dz = -DECK_ROUND; dz <= DECK_ROUND; dz++)
      for (let y = S.y - 2; y >= S.y - DECK_DOWN; y--) {
        const p = { x: S.x + dx, y, z: S.z + dz };
        if (!w.open(p)) continue;
        if (!deck(p)) continue;
        spots.push(p);
        break;
      }
  spots.sort((a, b) => Math.hypot(a.x - S.x, a.z - S.z) - Math.hypot(b.x - S.x, b.z - S.z));
  for (const T of spots) {
    const along = (T.x - S.x) * from.dir.x + (T.z - S.z) * from.dir.z;
    if (along < 1) continue;
    const perp0: P3 = { x: -from.dir.z, y: 0, z: from.dir.x };
    const sideFar = (T.x - S.x) * perp0.x + (T.z - S.z) * perp0.z;
    const perp = sideFar >= 0 ? perp0 : { x: -perp0.x, y: 0, z: -perp0.z };
    const lateral = Math.abs(sideFar);
    const path: P3[] = [];
    if (lateral === 0) for (let k = 1; k < along; k++) path.push(add(S, from.dir, k));
    else {
      for (let k = 1; k <= along; k++) path.push(add(S, from.dir, k));
      for (let j = 1; j < lateral; j++) path.push(add(add(S, from.dir, along), perp, j));
    }
    const shaft = { x: T.x, z: T.z };
    if (!clearOver(T)) continue;
    // The fortress's own bricks are never dug for it
    if (path.some((p) => isBrick(p) || isBrick(up(p)) || /lava|water/.test(w.name(p)))) continue;
    // Its way out onto the bridge at the bottom
    const last = path[path.length - 1] ?? S;
    const exit = AROUND.map((d) => add(T, d)).find((e) => !sameXZ(e, last) && w.open(e) && w.open(up(e)) && isBrick(up(e, -1)));
    if (!exit) continue;
    return { path, shaft: { ...shaft, top: S.y, bottom: T.y }, exit, start: S, done: 0, levels: 0 };
  }
  return null;
}

// Of a fortress under the rock, this many of its roof's bricks over the shaft may go
const ROOF_BRICKS = 2;

/**
 * Its way down to a fortress buried in the rock (no bridge out in the open,
 * as in a soul sand valley): from the last bit of its tunnel with a floor, a
 * walkway as for a bridge to over a floor cell inside one of the fortress's
 * corridors, then a shaft dug straight down through the rock to it, with a
 * ladder all the way. Nothing of the shaft is dug next to lava or water, and
 * of the fortress only its roof right over the shaft (ROOF_BRICKS). Its way
 * out is the corridor beside the shaft's foot. Null with none in reach. Pure
 * over `w`.
 */
export function planBuriedWay(tunnel: Stretch[], w: Looks & { liquid: (p: P3) => boolean } = { name: nameAt, open: isOpenCell, solid, liquid: isLiquid }): WayPlan | null {
  const isBrick = (p: P3): boolean => /^nether_brick/.test(w.name(p));
  let from: { at: P3; dir: P3 } | null = null;
  for (let k = total(tunnel) - 1; k >= 0 && !from; k--) {
    const c = columnAt(tunnel, k)!;
    if (w.solid(up(c.at, -1))) from = { at: c.at, dir: c.dir };
  }
  if (!from) return null;
  const S = from.at;
  const wet = (p: P3): boolean => w.liquid(p) || [...AROUND, { x: 0, y: -1, z: 0 }, { x: 0, y: 1, z: 0 }].some((d) => w.liquid({ x: p.x + d.x, y: p.y + d.y, z: p.z + d.z }));
  // The column over a corridor's floor cell can be dug down to it: no liquid
  // in it or beside it, and of the fortress only its roof (bricks right over
  // the corridor's air)
  const diggable = (T: P3): boolean => {
    let y = T.y;
    while (y <= S.y + 2 && w.open({ ...T, y })) y++;
    let roof = 0;
    for (; y <= S.y + 2 && isBrick({ ...T, y }); y++) if (++roof > ROOF_BRICKS || wet({ ...T, y })) return false;
    for (; y <= S.y + 2; y++) if (isBrick({ ...T, y }) || wet({ ...T, y })) return false;
    return true;
  };
  const spots: P3[] = [];
  for (let dx = -DECK_ROUND; dx <= DECK_ROUND; dx++)
    for (let dz = -DECK_ROUND; dz <= DECK_ROUND; dz++)
      for (let y = S.y - 2; y >= S.y - DECK_DOWN; y--) {
        const p = { x: S.x + dx, y, z: S.z + dz };
        // A floor cell of its bridge or corridors: bricks under it, room to
        // stand, and rock over its air (out in the open is planWayDown's)
        if (!w.open(p) || !w.open(up(p)) || !isBrick(up(p, -1))) continue;
        let top = up(p, 2);
        while (w.open(top) && top.y < S.y) top = up(top);
        if (top.y >= S.y) continue;
        spots.push(p);
        break;
      }
  spots.sort((a, b) => Math.hypot(a.x - S.x, a.z - S.z) - Math.hypot(b.x - S.x, b.z - S.z));
  // (never down through its tunnel itself: its columns and their second lane)
  const inTunnel = new Set<string>();
  for (let k = 0; k < total(tunnel); k++) {
    const c = columnAt(tunnel, k)!;
    for (const p of [c.at, add(c.at, c.side, 1)]) inTunnel.add(`${p.x},${p.z}`);
  }
  for (const T of spots) {
    if (inTunnel.has(`${T.x},${T.z}`)) continue;
    const along = (T.x - S.x) * from.dir.x + (T.z - S.z) * from.dir.z;
    const perp0: P3 = { x: -from.dir.z, y: 0, z: from.dir.x };
    const sideFar = (T.x - S.x) * perp0.x + (T.z - S.z) * perp0.z;
    const perp = sideFar >= 0 ? perp0 : { x: -perp0.x, y: 0, z: -perp0.z };
    const lateral = Math.abs(sideFar);
    // (a fortress under the rock may lie right beside its tunnel's end: straight off to its side then)
    if (along < 0 || (along === 0 && lateral < 2)) continue;
    const path: P3[] = [];
    if (lateral === 0) for (let k = 1; k < along; k++) path.push(add(S, from.dir, k));
    else {
      for (let k = 1; k <= along; k++) path.push(add(S, from.dir, k));
      for (let j = 1; j < lateral; j++) path.push(add(add(S, from.dir, along), perp, j));
    }
    if (!diggable(T)) continue;
    if (path.some((p) => isBrick(p) || isBrick(up(p)) || wet(p) || wet(up(p)))) continue;
    const last = path[path.length - 1] ?? S;
    const exit = AROUND.map((d) => add(T, d)).find((e) => !sameXZ(e, last) && w.open(e) && w.open(up(e)) && isBrick(up(e, -1)));
    if (!exit) continue;
    return { path, shaft: { x: T.x, z: T.z, top: S.y, bottom: T.y }, exit, start: S, done: 0, levels: 0, buried: true };
  }
  return null;
}

/**
 * The hall at the foot of its shaft, so nothing there can shoot it as it
 * steps off its ladder: from the ladder's cell the way out (`exit`) and, round
 * a corner, one more cell, both 2 high, walled and roofed, with the way on at
 * the far end (`mouth`) on the line of the second leg. An L: what flies in
 * along the bridge is stopped by a wall, and a step back to the ladder is out
 * of the line of anything that comes in at the mouth. `cells` are the blocks
 * to put in, the footings first, the walls, then the roof. Null with no room
 * for it. Pure over `w`.
 */
export function planHall(foot: P3, exit: P3, w: Looks = { name: nameAt, open: isOpenCell, solid }): { room: P3[]; mouth: P3; cells: P3[] } | null {
  const a = { x: exit.x - foot.x, y: 0, z: exit.z - foot.z };
  const stand = (c: P3): boolean => w.open(c) && w.open(up(c)) && w.solid(up(c, -1));
  for (const b of [{ x: -a.z, y: 0, z: a.x }, { x: a.z, y: 0, z: -a.x }]) {
    const e2 = add(exit, b);
    const mouth = add(e2, b);
    if (!stand(e2) || !stand(mouth)) continue;
    // Its walls: beyond the way out, beside it, beside the second cell (the side toward the shaft is the shaft's own wall)
    const walls = [add(exit, a), add(exit, b, -1), add(e2, a), add(e2, a, -1)];
    const cells: P3[] = [];
    for (const n of walls) cells.push(up(n, -1));
    for (const n of walls) cells.push(n, up(n));
    for (const n of [exit, e2, ...walls]) cells.push(up(n, 2));
    return { room: [exit, e2], mouth, cells };
  }
  return null;
}

// Someone standing where a block goes is waited for this many times, this long each
const WAIT_FOR_THEM = 15;
const WAIT_MS = 2_000;

/**
 * Puts a block in each of these that isn't solid (liquid too), in order;
 * how many it couldn't. Someone standing in the way is waited for, and
 * where they stay, the spot goes in `later` (when given) instead of
 * counting: a person there is no gap anything falls through.
 */
async function fill(cells: P3[], later?: P3[]): Promise<number> {
  const { placeBlockResult } = await import("../../actions/blockPlacing");
  let gaps = 0;
  for (const p of cells) {
    if (solid(p)) continue;
    // A torch (or the like) where a block goes comes out first: a block can't go in with it
    if (!/^(|air|cave_air|void_air)$/.test(nameAt(p)) && !isLiquid(p)) await (await import("../../actions/blockBreaking")).breakBlockAtResult(p.x, p.y, p.z);
    let placed = false;
    let inTheWay = false;
    for (let wait = 0; wait <= WAIT_FOR_THEM && !placed && !isCommandCancelled(); wait++) {
      const b = block();
      if (b === null) break;
      const put = await placeBlockResult(b, p.x, p.y, p.z);
      placed = put.ok;
      // (a living thing: a block like a torch is no one to wait for)
      inTheWay = !put.ok && put.reason === "occupied" && /is standing at/.test(put.detail ?? "");
      if (put.ok || !inTheWay) break;
      if (wait === 0) chatter("You're standing where my wall goes; I'll wait till you step out of the way.", "wayDown");
      // (waiting on purpose: not stuck)
      (await import("../../managers/stuckWatch")).holdPosition(WAIT_MS * 2);
      await pause(WAIT_MS);
    }
    if (placed) continue;
    if (inTheWay && later) later.push(p);
    else gaps++;
  }
  return gaps;
}

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// It holds on again this far over where it slides to: a ladder lets it down
// up to 0.15 a tick, and below its last ladder it would fall
const HOLD_OVER = 0.4;

/** On its ladder in its shaft, down to `y` (letting go, then holding on again). */
async function slideTo(y: number): Promise<boolean> {
  setControl("sneak", false);
  const until = Date.now() + 8_000 + Math.max(0, bot.entity.position.y - y) * 500;
  while (Date.now() < until && bot.entity.position.y > y + HOLD_OVER) await pause(20);
  setControl("sneak", true);
  await pause(250);
  return Math.abs(bot.entity.position.y - y) < 0.7;
}

/** Up its ladder and out onto its walkway at `top`, toward `to` (when it stops in its shaft: it never just lets go there). */
async function outOfShaft(top: number, to: P3): Promise<void> {
  setControl("sneak", false);
  setControl("jump", true);
  const until = Date.now() + 10_000 + Math.max(0, top - bot.entity.position.y) * 500;
  while (Date.now() < until && bot.entity.position.y < top - 0.05) await pause(25);
  await lookAt({ x: to.x + 0.5, y: bot.entity.position.y + 1.6, z: to.z + 0.5 });
  setControl("forward", true);
  await pause(800);
  setControl("forward", false);
  setControl("jump", false);
}

/** From where it stands, into its shaft's top (onto the ladder), holding on. */
async function intoShaft(q: P3): Promise<boolean> {
  await lookAt({ x: q.x + 0.5, y: bot.entity.position.y + 1.6, z: q.z + 0.5 });
  setControl("sneak", false);
  setControl("forward", true);
  const until = Date.now() + 3_000;
  while (Date.now() < until && !(Math.floor(bot.entity.position.x) === q.x && Math.floor(bot.entity.position.z) === q.z && Math.abs(bot.entity.position.x - q.x - 0.5) < 0.3 && Math.abs(bot.entity.position.z - q.z - 0.5) < 0.3)) await pause(25);
  setControl("forward", false);
  setControl("sneak", true);
  await pause(300);
  return Math.floor(bot.entity.position.x) === q.x && Math.floor(bot.entity.position.z) === q.z;
}

/** Down its way to the fortress's bridge (its walkway, then its ladder): true once it's out on the bridge. */
export async function downToTheFortress(): Promise<boolean> {
  const plan = endgame().netherWay;
  if (!plan?.open) return false;
  const exit = plan.exit as P3;
  const there = (): boolean => bot.entity.position.distanceTo(v(exit).offset(0.5, 0, 0.5)) < 3;
  if (there()) return true;
  const entrance = entranceOf(plan);
  // Along its tunnel from its portal first, a leg at a time: the walkway is hundreds of blocks off, and one walk that far finds no way
  const e = endgame();
  if (e.netherPortal && e.netherAxis && e.fortress && bot.entity.position.distanceTo(v(entrance)) > LEG) {
    await waitForLand(undefined, isCommandCancelled);
    const tunnel = tunnelTo(e.netherPortal, e.netherAxis, e.fortress);
    if (!(await alongTunnel(tunnel, total(tunnel) - 1))) {
      console.log("Nether way: no way along my tunnel to my way down.");
      return false;
    }
  }
  if (plan.stairs) return (await goTo(new pf.goals.GoalBlock(exit.x, exit.y, exit.z))).ok;
  return descendWay(plan);
}

function entranceOf(plan: WayPlan): P3 {
  return plan.path[plan.path.length - 1] ?? plan.start;
}

async function descendWay(plan: WayPlan): Promise<boolean> {
  const entrance = entranceOf(plan);
  const exit = plan.exit;
  if (!(await goTo(new pf.goals.GoalBlock(entrance.x, entrance.y, entrance.z))).ok || isCommandCancelled()) return false;
  try {
    if (!(await intoShaft({ x: plan.shaft.x, y: plan.shaft.top, z: plan.shaft.z }))) return false;
    if (!(await slideTo(plan.shaft.bottom))) return false;
  } finally {
    setControl("sneak", false);
    setControl("forward", false);
  }
  await goTo(new pf.goals.GoalBlock(exit.x, exit.y, exit.z));
  return bot.entity.position.distanceTo(v(exit).offset(0.5, 0, 0.5)) < 1.5;
}

/** Only the intermediate legs. The caller walks the last stretch to the post, the drops or the exit. */
export async function alongCoveredWay(path: P3[]): Promise<void> {
  if (!path.length) return;
  const from = nearestStep(path, bot.entity.position);
  for (let k = from + LEG; k < path.length - 1 && !isCommandCancelled(); k += LEG) {
    const p = path[k]!;
    const went = await goTo(new pf.goals.GoalBlock(p.x, p.y, p.z));
    if (!went.ok && new Vec3(p.x + 0.5, p.y, p.z + 0.5).distanceTo(bot.entity.position) > 2) {
      console.log(`Blazes: along my covered way to step ${k} at (${p.x}, ${p.y}, ${p.z}) from ${bot.entity.position.floored()}: ${describeFailure(went)}.`);
      break;
    }
  }
}

export function nearestStep(path: P3[], at: Vec3): number {
  let nearest = -1;
  let best = Infinity;
  path.forEach((p, k) => {
    const d = new Vec3(p.x + 0.5, p.y, p.z + 0.5).distanceTo(at);
    if (d < best) {
      nearest = k;
      best = d;
    }
  });
  return nearest;
}

// How far from the way out at its shaft's foot it counts as down by the fortress
const BY_THE_FOOT = 40;

/**
 * Up from the fortress's bridge (its covered way, then its ladder) onto its
 * walkway: the way down, the other way round. A walk can't plan up its
 * ladder from the way out beside it (with its own block over the way out,
 * it waited at the foot with no key down), so it steps onto the ladder and
 * climbs it itself. True once up there, or when it wasn't down there.
 */
export async function upFromTheFortress(): Promise<boolean> {
  const plan = endgame().netherWay;
  if (!plan?.open) return true;
  const exit = plan.exit as P3;
  const { shaft } = plan;
  const me = (): Vec3 => bot.entity.position;
  // (down there: by the way out, or anywhere along its covered way to the blaze spawner)
  const way = endgame().spawnerWay;
  const built = way ? way.path.slice(0, way.done) : [];
  const along = built.some((p) => me().distanceTo(v(p)) <= 4);
  if (me().y > shaft.bottom + 3 || (me().distanceTo(v(exit)) > BY_THE_FOOT && !along)) return true;
  await clearWayBack();
  if (along) {
    await alongCoveredWay(built.reverse());
    if (isCommandCancelled() || dimensionNow() !== "the_nether") return false;
    if (plan.stairs && me().distanceTo(v(exit)) > 2) {
      const reached = await goTo(new pf.goals.GoalBlock(exit.x, exit.y, exit.z));
      if (!reached.ok && me().distanceTo(v(exit)) > 2) return false;
    }
  }
  if (plan.stairs) return (await goTo(new pf.goals.GoalBlock(plan.start.x, plan.start.y, plan.start.z))).ok;
  return climbWay(plan);
}

/** The portal can be outside loaded land even after leaving the fortress stairs. */
export async function backAlongFortressTunnel(): Promise<void> {
  const e = endgame();
  if (!e.netherTunnel?.whole || !e.netherPortal || !e.netherAxis || !e.fortress) return;
  if (bot.entity.position.distanceTo(v(e.netherPortal)) <= LEG) return;
  await alongTunnel(tunnelTo(e.netherPortal, e.netherAxis, e.fortress), 0, true);
}

async function climbWay(plan: WayPlan): Promise<boolean> {
  const { exit, shaft } = plan;
  const me = (): Vec3 => bot.entity.position;
  if (me().distanceTo(v(exit).offset(0.5, 0, 0.5)) > 1.5) await goTo(new pf.goals.GoalBlock(exit.x, exit.y, exit.z));
  if (isCommandCancelled() || me().distanceTo(v(exit).offset(0.5, 0, 0.5)) > 2) return false;
  const entrance = entranceOf(plan);
  try {
    if (!(await intoShaft({ x: shaft.x, y: shaft.bottom, z: shaft.z }))) return false;
    await outOfShaft(shaft.top, entrance);
  } finally {
    setControl("sneak", false);
    setControl("forward", false);
    setControl("jump", false);
  }
  const up = me().y >= shaft.top - 0.5;
  console.log(up ? "Nether way: up my ladder." : `Nether way: couldn't get up my ladder (at ${me().floored()}).`);
  return up;
}

/** Search from both lanes, one level or rising step at a time. A bridge
 * can have a solid railing one block above its deck. Walk over it and
 * step down onto the deck, leaving enough room to jump back out. */
async function planStairs(tunnel: Stretch[], floors: P3[]): Promise<WayPlan | null> {
  const { at, side } = columnAt(tunnel, total(tunnel) - 1)!;
  const tunnelCells = waysOf(tunnel);
  const dry = (p: P3): boolean => isOpenCell(p) && isOpenCell(up(p)) && nameAt(up(p, -1)) === "nether_bricks";
  const exits = new Set<string>();
  let top = at.y;
  for (const [i, p] of floors.entries()) {
    if (i % 64 === 0) await breathe();
    if (isCommandCancelled() || dimensionNow() !== "the_nether") return null;
    if (p.y < at.y || !dry(p) || !AROUND.some(d => dry(add(p, d)))) continue;
    exits.add(keyOf(p));
    top = Math.max(top, p.y + 1);
  }
  if (!exits.size) return null;

  const { unsafeNetherStep } = await import("./netherTrip");
  const queue: P3[][] = [[at], [add(at, side)]];
  const seen = new Set(queue.map(path => keyOf(path[0]!)));
  const checked = new Map<string, boolean>();
  const clear = (p: P3): boolean => {
    const key = keyOf(p);
    if (!checked.has(key)) checked.set(key, safeStairCell(p));
    return checked.get(key)!;
  };
  for (let i = 0; i < queue.length && i < WAY_NODES; i++) {
    if (i % 48 === 0) await breathe();
    if (isCommandCancelled() || dimensionNow() !== "the_nether") return null;
    const route = queue[i]!;
    const last = route[route.length - 1]!;
    if (route.length > DECK_ROUND * 2) continue;
    for (const d of AROUND) {
      const beside = add(last, d);
      // No hairpin that would cut through an earlier step's walls.
      if (route.some(q => q !== last && Math.abs(q.x - beside.x) + Math.abs(q.z - beside.z) <= 1)) continue;
      for (const dy of [1, 0, -1]) {
        const p = up(beside, dy);
        const key = keyOf(p);
        if (p.y > top || seen.has(key) || Math.abs(p.x - at.x) > DECK_ROUND || Math.abs(p.z - at.z) > DECK_ROUND) continue;
        if (dy > 0 && (route.length === 1 || !clear(up(last, 2)))) continue;
        const landing = exits.has(key) && route.length > 1;
        if (dy < 0 && !(landing && isOpenCell(up(p, 2)))) continue;
        if (tunnelCells.has(key) || tunnelCells.has(keyOf(up(p, -1))) || !clear(p) || !clear(up(p))) continue;
        const floor = nameAt(up(p, -1));
        if (/magma_block|soul_sand|fence/.test(floor) || unsafeNetherStep(p) || unsafeNetherStep(up(p))) continue;
        // Once both neighbours are known, check the walls and roof of the
        // step between them. Never seal either lane of the original tunnel.
        const next = [...route, p];
        if (route.length > 1 && coverOf(next, route.length - 1).some(c => isLiquid(c) || tunnelCells.has(keyOf(c)))) continue;
        if (landing) {
          const path = route.slice(1);
          const covered = new Set(path.flatMap((_, k) => coverOf(next, k + 1)).map(keyOf));
          if (AROUND.some(dir => {
            const q = add(p, dir);
            return !path.some(step => sameXZ(step, q)) && !covered.has(keyOf(q)) && dry(q);
          })) {
            const shaft = { x: last.x, z: last.z, top: last.y, bottom: last.y };
            return { start: route[0]!, path, exit: p, shaft, stairs: true, done: 0, levels: 0 };
          }
        }
        if (dy < 0) continue;
        seen.add(key);
        queue.push(next);
      }
    }
  }
  console.log(`Fortress stairs: checked ${seen.size} steps from ${v(at)} for ${exits.size} landings, up to height ${queue.reduce((y, path) => Math.max(y, path[path.length - 1]!.y), at.y)}.`);
  return null;
}

function safeStairCell(p: P3): boolean {
  const name = nameAt(p);
  return !!name && !/nether_brick|obsidian|ancient_debris|bedrock|chest|barrel|ladder|_door|portal|spawner|fire/.test(name)
    && ![p, up(p), up(p, -1), ...AROUND.map(d => add(p, d))].some(isLiquid);
}

async function buildStairs(plan: WayPlan, turnBack: () => string | null): Promise<boolean> {
  const { breakBlockAtResult } = await import("../../actions/blockBreaking");
  const { forgetLavaCells, forgetPassages } = await import("./netherTrip");
  const route = [plan.start, ...plan.path, plan.exit];
  const stop = () => isCommandCancelled() || dimensionNow() !== "the_nether" || !!turnBack();
  const walk = async (p: P3) => {
    const went = await goTo(new pf.goals.GoalBlock(p.x, p.y, p.z));
    if (!went.ok) console.log(`Fortress stairs: walk to ${v(p)} failed (${describeFailure(went)}). Floor ${nameAt(up(p, -1))}, feet ${nameAt(p)}, head ${nameAt(up(p))}.`);
    return went.ok;
  };
  forgetPassages();
  const blocked = (p: P3): false => (console.log(`Fortress stairs: stopped before ${v(p)} from ${bot.entity.position}.`), false);
  for (let k = plan.done + 1; k < route.length - 1; k++) {
    const p = route[k]!, prev = route[k - 1]!, next = route[k + 1]!;
    if (stop() || blocksLeft() < BLOCKS_LEFT || !(await walk(prev))) return blocked(p);
    const walls = coverOf(route, k);
    if (walls.some(isLiquid) || !safeStairCell(p)) return blocked(p);
    for (const c of [p, up(p), ...(next.y > p.y ? [up(p, 2)] : [])]) {
      if (stop() || !safeStairCell(c)) return blocked(c);
      if (!isOpenCell(c) && !(await breakBlockAtResult(c.x, c.y, c.z)).ok && !isOpenCell(c)) return blocked(c);
    }
    // Over air a rising step needs support beside the previous floor.
    const floor = up(p, -1);
    const support = p.y > prev.y && !solid(floor) ? [up(floor, -1)] : [];
    if (stop() || [...support, floor, ...walls].some(isLiquid) || await fill([...support, floor, ...walls]) > 0) return blocked(p);
    forgetLavaCells();
    if (stop() || !solid(floor) || !(await walk(p))) return blocked(p);
    await noteEndgame({ netherWay: { ...plan, done: k } });
    forgetPassages();
  }
  if (plan.shaft.top > plan.exit.y && !isOpenCell(up(plan.exit, 2))) return blocked(plan.exit);
  if (stop() || nameAt(up(plan.exit, -1)) !== "nether_bricks" || !isOpenCell(plan.exit) || !isOpenCell(up(plan.exit)) || !(await walk(plan.exit))) return blocked(plan.exit);
  await noteEndgame({ netherWay: { ...plan, done: plan.path.length, open: true } });
  forgetPassages();
  report("My covered stairs to the fortress are open.");
  return true;
}

/**
 * Builds on at its way down to the fortress (see planWayDown) till it's
 * open, `turnBack()` says or it's out of blocks or ladders. True once open.
 */
async function wayDown(tunnel: Stretch[], turnBack: () => string | null): Promise<boolean> {
  let plan = endgame().netherWay;
  if (plan?.open) return finishWay(tunnel, turnBack);
  const last = total(tunnel) - 1;
  const end = columnAt(tunnel, last)!.at;
  if (!plan || plan.stairs) {
    // A finished tunnel can extend beyond the chunks loaded at the portal.
    // Survey from the end, including on a later trip with no digging left.
    if (bot.entity.position.distanceTo(v(end)) > LEG && !(await alongTunnel(tunnel, last))) return false;
    if (isCommandCancelled() || dimensionNow() !== "the_nether" || turnBack()) return false;
  }
  if (!plan) {
    let made = planWayDown(tunnel) ?? planBuriedWay(tunnel);
    if (!made) {
      const bricks = await findStates(end, 2, statesOf(["nether_bricks"]), () => !isCommandCancelled() && dimensionNow() === "the_nether", end.y - DECK_DOWN - 1, end.y + DECK_DOWN);
      if (!bricks) return false;
      const floors = new Set<number>();
      const spots: P3[] = [];
      for (const { at } of bricks) {
        if (Math.abs(at.x - end.x) > DECK_ROUND || Math.abs(at.z - end.z) > DECK_ROUND) continue;
        if (isOpenCell(up(at)) && isOpenCell(up(at, 2))) {
          floors.add(at.y + 1);
          spots.push(up(at));
        }
      }
      console.log(`Nether tunnel: at ${v(end)}, standing heights over fortress bricks: ${[...floors].sort((a, b) => a - b).join(", ") || "none"}.`);
      made = await planStairs(tunnel, spots);
      if (!made) return (console.log("Nether tunnel: no safe way to the fortress from my tunnel's end."), false);
    }
    await noteEndgame({ netherWay: made });
    if (made.stairs) console.log(`Fortress stairs: ${made.path.length} steps from ${v(made.start)} to ${v(made.exit)}.`);
    else console.log(`Nether tunnel: my way down: from ${made.start.x}, ${made.start.y}, ${made.start.z}, ${made.path.length} blocks of walkway, then a shaft at ${made.shaft.x}, ${made.shaft.z} down ${made.shaft.top - made.shaft.bottom} to the bridge, out by ${made.exit.x}, ${made.exit.y}, ${made.exit.z}.`);
    plan = endgame().netherWay!;
  }
  if (plan.stairs) {
    report(`I'm building covered stairs to the fortress (${plan.done} of ${plan.path.length} steps).`);
    if (!(await buildStairs(plan, turnBack))) return false;
    return finishWay(tunnel, turnBack);
  }
  const keepWay = (p: Partial<WayPlan>): Promise<void> => noteEndgame({ netherWay: { ...endgame().netherWay!, ...p } });
  report(plan.done === 0 && plan.levels === 0 ? "I'm building my way down to the fortress." : "On with my way down to the fortress.");
  if (!(await buildWay(plan, keepWay, turnBack))) return false;
  report("My way down to the fortress is open.");
  return finishWay(tunnel, turnBack);
}

/** The same covered walkway and enclosed ladder serve both destinations. */
async function buildWay(plan: WayPlan, keepWay: (patch: Partial<WayPlan>) => Promise<void>, turnBack: () => string | null, gate?: Gate): Promise<boolean> {
  const { breakBlockAtResult } = await import("../../actions/blockBreaking");
  const { placeBlockResult } = await import("../../actions/blockPlacing");
  const S = plan.start as P3;
  const path = plan.path as P3[];
  const W = plan.shaft.top;
  const Q = (y: number): P3 => ({ x: plan.shaft.x, y, z: plan.shaft.z });
  const entrance = path[path.length - 1] ?? S;
  const exit = plan.exit as P3;
  const inWay = (p: P3): boolean => sameXZ(p, S) || path.some((c) => sameXZ(c, p)) || sameXZ(p, Q(0));
  const stop = (): boolean => isCommandCancelled() || dimensionNow() !== "the_nether" || turnBack() !== null;
  // The walkway, a block at a time from the one before it (what someone stood in, at the end)
  const later: P3[] = [];
  for (let i = plan.done; i < path.length; i++) {
    if (stop()) return false;
    if (blocksLeft() < BLOCKS_LEFT) return (report("I'm out of blocks for my way down; more next time."), false);
    const c = path[i]!;
    const stand = i === 0 ? S : path[i - 1]!;
    await goTo(new pf.goals.GoalBlock(stand.x, stand.y, stand.z));
    // Its own scaffolding (or rock) where it walks goes; the fortress's bricks never
    for (const p of [c, up(c)]) {
      if (isOpenCell(p)) continue;
      const broken = await breakBlockAtResult(p.x, p.y, p.z);
      if (!broken.ok && !isOpenCell(p)) return (console.log(`Nether way: ${p.x}, ${p.y}, ${p.z} left as it is (${broken.detail ?? broken.reason}).`), false);
    }
    // Floor, the floor under its walls (over open air a wall needs something by it), walls, roof
    const walls = AROUND.map((d) => add(c, d)).filter((n) => !inWay(n));
    const gaps = await fill([up(c, -1), ...walls.map((n) => up(n, -1)), ...walls, ...walls.map((n) => up(n)), up(c, 2)], later);
    if (gaps > 0) return (console.log(`Nether way: ${gaps} blocks of my walkway at ${c.x}, ${c.y}, ${c.z} wouldn't go in.`), false);
    await goTo(new pf.goals.GoalBlock(c.x, c.y, c.z));
    await keepWay({ done: i + 1 });
  }
  if (later.length > 0) {
    const left = await fill(later);
    if (left > 0) console.log(`Nether way: ${left} blocks of my walkway left out where someone stood; going on.`);
  }
  // The shaft: its top three levels walled with their ladders from the
  // walkway (stepping onto a ladder it slides a little before it holds on),
  // then down a level at a time from inside it
  const into = { x: entrance.x - plan.shaft.x, y: 0, z: entrance.z - plan.shaft.z };
  const farD: P3 = { x: -into.x, y: 0, z: -into.z };
  const sideA: P3 = { x: into.z, y: 0, z: into.x };
  const sideB: P3 = { x: -into.z, y: 0, z: -into.x };
  const bottom = plan.shaft.bottom;
  const atExit = (n: P3, y: number): boolean => (y === bottom || y === bottom + 1) && sameXZ(n, exit);
  // Each level's walls, the ones beside what's there first (at the top, the far corners before the far wall)
  const wallsAt = (y: number): P3[] => {
    const q = Q(y);
    const cells = y === W ? [add(q, sideA), add(q, sideB), add(add(q, sideA), farD), add(add(q, sideB), farD), add(q, farD)] : y === W + 1 ? [add(q, sideA), add(q, sideB), add(q, farD)] : [add(q, sideA), add(q, sideB), add(q, farD), add(q, into)];
    return cells.filter((n) => !atExit(n, y));
  };
  // Its ladders on the far wall (on a side one where the far one is the way out)
  const ladderOn = sameXZ(add(Q(0), farD), exit) ? sideA : farD;
  const ladderAt = async (y: number): Promise<boolean> => {
    if (nameAt(Q(y)) === "ladder") return true;
    if (count("ladder") === 0) return false;
    return (await placeBlockResult("ladder", plan.shaft.x, y, plan.shaft.z, FACE[`${ladderOn.x},${ladderOn.z}`])).ok;
  };
  // To a fortress under the rock its shaft is dug, a level at a time from
  // over it: never a block with lava or water in it, beside it or under it
  const digShaft = async (y: number): Promise<boolean> => {
    const q = Q(y);
    if (!plan.buried || isOpenCell(q) || nameAt(q) === "ladder") return true;
    if ([q, up(q, -1), ...AROUND.map((d) => add(q, d))].some(isLiquid)) return (console.log(`Nether way: lava or water by my shaft at ${q.x}, ${q.y}, ${q.z}; it stops there.`), false);
    const broken = await breakBlockAtResult(q.x, q.y, q.z);
    return broken.ok || isOpenCell(q);
  };
  const TOP_LEVELS = Math.min(3, W - bottom + 1);
  if (!(await goTo(new pf.goals.GoalBlock(entrance.x, entrance.y, entrance.z))).ok) return false;
  if (stop()) return false;
  for (const y of [W + 1, W]) if (!(await digShaft(y))) return (console.log("Nether way: the top of my shaft couldn't be dug."), false);
  if ((await fill([...wallsAt(W), ...wallsAt(W + 1), up(Q(W), 2)])) > 0) return (console.log("Nether way: the top of my shaft wouldn't go in."), false);
  for (let y = W; y > W - TOP_LEVELS; y--) {
    if (!(await digShaft(y))) return (console.log(`Nether way: level ${y} of my shaft couldn't be dug.`), false);
    if ((await fill(wallsAt(y))) > 0 || !(await ladderAt(y))) return (console.log(`Nether way: level ${y} of my shaft wouldn't go in.`), false);
  }
  await keepWay({ levels: Math.max(plan.levels, TOP_LEVELS) });
  let inShaft = false;
  try {
    if (!(await intoShaft(Q(W)))) return (console.log("Nether way: couldn't get onto my ladder."), false);
    inShaft = true;
    for (let level = Math.min(W - TOP_LEVELS, W - plan.levels); level >= bottom; level--) {
      if (stop()) return false;
      if (blocksLeft() < BLOCKS_LEFT || count("ladder") === 0) return (report("I'm out of blocks or ladders for my way down; more next time."), false);
      // From the level over it, on its ladder
      if (!(await slideTo(level + 1))) return (console.log(`Nether way: couldn't get down to ${level + 1} on my ladder.`), false);
      if (!(await digShaft(level))) return (console.log(`Nether way: level ${level} of my shaft couldn't be dug.`), false);
      if ((await fill(wallsAt(level))) > 0 || !(await ladderAt(level))) return (console.log(`Nether way: level ${level} of my shaft wouldn't go in.`), false);
      await keepWay({ levels: W - level + 1 });
    }
    // Down onto the bridge (it's right under it)
    if (!(await slideTo(bottom))) return (console.log("Nether way: couldn't get down onto the bridge."), false);
    if (gate) {
      // Enclose the one step from the foot to the portal without touching the frame.
      const side = gate.axis === "x" ? { x: 1, y: 0, z: 0 } : { x: 0, y: 0, z: 1 };
      const sides = [add(exit, side), add(exit, side, -1)];
      if (stop() || !solid(up(exit, -1)) || !isOpenCell(exit) || !isOpenCell(up(exit)) ||
          await fill([...sides, ...sides.map((p) => up(p)), up(exit, 2)])) return false;
    }
    inShaft = false;
  } finally {
    if (inShaft) await outOfShaft(W, entrance);
    setControl("sneak", false);
    setControl("forward", false);
    setControl("jump", false);
  }
  // Out onto the bridge
  if (!(await goTo(new pf.goals.GoalBlock(exit.x, exit.y, exit.z))).ok) return false;
  await keepWay({ open: true });
  return true;
}

/**
 * The hall at the foot of its shaft (`planHall`), built from its ladder: down
 * it to the bottom, the hall worked out from what's there and put in a block
 * at a time without leaving the ladder, then up again. True once it's whole
 * (or there's no room for one: that's written down too).
 */
async function buildHall(tunnel: Stretch[], turnBack: () => string | null): Promise<boolean> {
  const plan = endgame().netherWay!;
  const keepWay = (p: Partial<WayPlan>): Promise<void> => noteEndgame({ netherWay: { ...endgame().netherWay!, ...p } });
  const stop = (): boolean => isCommandCancelled() || dimensionNow() !== "the_nether" || turnBack() !== null;
  const entrance = entranceOf(plan);
  const { shaft } = plan;
  const exit = plan.exit as P3;
  if (stop()) return false;
  if (blocksLeft() < BLOCKS_LEFT) return (report("I'm out of blocks for the hall at the foot of my ladder; more next time."), false);
  // Down to the bottom of its ladder (it may be there already: just built)
  if (bot.entity.position.y > shaft.bottom + 3) {
    if (!(await alongTunnel(tunnel, total(tunnel) - 1))) return (console.log("Nether way: no way along my tunnel to my ladder for its hall."), false);
    await goTo(new pf.goals.GoalBlock(entrance.x, entrance.y, entrance.z));
    if (stop()) return false;
    if (!(await intoShaft({ x: shaft.x, y: shaft.top, z: shaft.z }))) return (console.log("Nether way: couldn't get onto my ladder for its hall."), false);
    if (!(await slideTo(shaft.bottom))) {
      await outOfShaft(shaft.top, entrance);
      return (console.log("Nether way: couldn't get down my ladder for its hall."), false);
    }
  } else if (!(await intoShaft({ x: shaft.x, y: shaft.bottom, z: shaft.z }))) {
    await goTo(new pf.goals.GoalBlock(exit.x, exit.y, exit.z));
    if (!(await intoShaft({ x: shaft.x, y: shaft.bottom, z: shaft.z }))) return (console.log("Nether way: couldn't get onto my ladder for its hall."), false);
  }
  let whole = false;
  try {
    let hall = endgame().netherWay!.hall;
    if (!hall) {
      const made = planHall({ x: shaft.x, y: shaft.bottom, z: shaft.z }, exit);
      if (!made) {
        console.log("Nether way: no room for a hall at the foot of my ladder; it stays as it is.");
        await keepWay({ hall: { room: [], mouth: exit, done: true } });
        return true;
      }
      hall = { room: made.room, mouth: made.mouth };
      await keepWay({ hall });
      console.log(`Nether way: a hall at the foot of my ladder: ${made.room.map((c) => `${c.x}, ${c.y}, ${c.z}`).join(" and ")}, its way on at ${made.mouth.x}, ${made.mouth.y}, ${made.mouth.z}.`);
    }
    const made = planHall({ x: shaft.x, y: shaft.bottom, z: shaft.z }, exit);
    const cells = made?.cells ?? [];
    const left = await fill(cells);
    if (left > 0) console.log(`Nether way: ${left} blocks of the hall at the foot of my ladder wouldn't go in.`);
    else {
      whole = true;
      await keepWay({ hall: { ...endgame().netherWay!.hall!, done: true } });
      report("My way off the ladder at the fortress is walled and roofed: an L, so nothing shoots straight in.");
    }
  } finally {
    // (up again: it never just lets go there)
    await outOfShaft(shaft.top, entrance);
    setControl("sneak", false);
    setControl("forward", false);
    setControl("jump", false);
  }
  return whole;
}

/**
 * Its way down made like its tunnel where it goes on from it: as wide (a
 * second lane beside the walkway's straight part, its outer wall built
 * before the wall between them comes out, so it's never open to the drop),
 * and a "Fortress" sign where it starts. True once both are done.
 */
async function finishWay(tunnel: Stretch[], turnBack: () => string | null): Promise<boolean> {
  const plan = endgame().netherWay!;
  if (plan.signed && (plan.stairs || (plan.wide && plan.hall?.done))) return true;
  const keepWay = (p: Partial<WayPlan>): Promise<void> => noteEndgame({ netherWay: { ...endgame().netherWay!, ...p } });
  const stop = (): boolean => isCommandCancelled() || dimensionNow() !== "the_nether" || turnBack() !== null;
  const S = plan.start as P3;
  const path = plan.path as P3[];
  const last = columnAt(tunnel, total(tunnel) - 1)!;
  const side = last.side;
  // The walkway's straight part: in line with where it starts
  const straight = path.filter((c) => (c.x - S.x) * side.x + (c.z - S.z) * side.z === 0);
  const lanes = straight.map((c) => add(c, side));
  const walkable = [S, add(S, side), ...path, ...lanes];
  const onWay = (p: P3): boolean => walkable.some((w) => sameXZ(w, p));
  // The hall at the shaft's foot first: no way down without a safe way off the ladder
  if (!plan.stairs && !plan.hall?.done && !(await buildHall(tunnel, turnBack))) return false;
  if (!plan.stairs && !plan.wide) {
    const { breakBlockAtResult } = await import("../../actions/blockBreaking");
    for (let i = 0; i < straight.length; i++) {
      if (stop()) return false;
      if (blocksLeft() < BLOCKS_LEFT) return (report("I'm out of blocks to widen my way down; more next time."), false);
      const c = straight[i]!;
      const lane = lanes[i]!;
      await goTo(new pf.goals.GoalBlock(c.x, c.y, c.z));
      const walls = AROUND.map((d) => add(lane, d)).filter((n) => !onWay(n));
      if ((await fill([...walls.map((n) => up(n, -1)), ...walls, ...walls.map((n) => up(n)), up(lane, -1), up(lane, 2)])) > 0) return (console.log(`Nether way: the second lane by ${c.x}, ${c.y}, ${c.z} wouldn't go in.`), false);
      // Only its own blocks come out, never the fortress's
      for (const p of [lane, up(lane)]) {
        if (isOpenCell(p) || /nether_brick/.test(nameAt(p))) continue;
        const broken = await breakBlockAtResult(p.x, p.y, p.z);
        if (!broken.ok && !isOpenCell(p)) return (console.log(`Nether way: ${p.x}, ${p.y}, ${p.z} left as it is (${broken.detail ?? broken.reason}).`), false);
      }
    }
    await keepWay({ wide: true });
    console.log(`Nether way: my walkway is as wide as my tunnel now (${straight.length} blocks).`);
  }
  if (!endgame().netherWay!.signed) {
    if (stop()) return false;
    // On the tunnel's outer wall where the walkway starts, facing in, at eye height
    const at = up(add(plan.stairs ? last.at : S, side), 1);
    const sign = bot.inventory.items().find((i) => i.name.endsWith("_sign"))?.name;
    if (!sign) return (console.log("Nether way: no sign on me for it; next time."), false);
    // (along its tunnel to where the walkway starts: from its base that's too far for one walk)
    if (!(await alongTunnel(tunnel, total(tunnel) - 1))) return (console.log("Nether way: no way along my tunnel to where its sign goes."), false);
    await goTo(new pf.goals.GoalBlock(S.x, S.y, S.z));
    const { placeBlockResult } = await import("../../actions/blockPlacing");
    const { writeSign } = await import("../../core/primitives");
    if (!/_sign$/.test(nameAt(at))) {
      const put = await placeBlockResult(sign, at.x, at.y, at.z, FACE[`${side.x},${side.z}`]);
      if (!put.ok) return (console.log(`Nether way: the sign wouldn't go up at ${at.x}, ${at.y}, ${at.z}.`), false);
    }
    const wrote = await writeSign(at, "Fortress");
    if (!wrote.ok) return (console.log("Nether way: couldn't write on its sign."), false);
    await keepWay({ signed: true });
    report("My way to the fortress has its sign.");
  }
  return true;
}

/**
 * Out from its base looking for a fortress: straight on out of its front
 * door, looking round every LOOK_EVERY blocks; the first one it sees is
 * written down, and the tunnel stops there. With none seen by its end, the
 * next time out of another door: the back, then each end. True when it
 * found one.
 */
export async function exploreForFortress(turnBack: () => string | null): Promise<boolean> {
  const e = endgame();
  if (dimensionNow() !== "the_nether" || !e.netherPortal || !e.netherAxis) return false;
  if (e.fortress) return true;
  const { bricksNear } = await import("./netherTrip");
  const seen = async (): Promise<boolean> => {
    const at = (await bricksNear(bot.entity.position, LOOK_FAR))?.[0];
    if (!at) return false;
    await noteEndgame({ fortress: { x: at.x, y: at.y, z: at.z } });
    report(`Found a Nether fortress at ${at.x}, ${at.y}, ${at.z}!`);
    return true;
  };
  if (!e.netherExplore) await noteEndgame({ netherExplore: { dug: 0, far: true } });
  // Tunnels it dug looking only a little way round went by a fortress: back to
  // the end of each once, looking as far as it can see
  const old = endgame().netherExplore!;
  if (!old.far) {
    for (let d = 0; d <= (old.door ?? 0); d++) {
      const dug = doorDug(old, d);
      if (dug < LOOK_EVERY) continue;
      if (isCommandCancelled() || turnBack()) return false;
      const s = lookingFrom(e.netherPortal, e.netherAxis, d, dug);
      const end = add(s.from, s.dir, dug - 1);
      report("I'm going back along a tunnel I dug, to look further round from its end.");
      const there = await goTo(new pf.goals.GoalBlock(end.x, end.y, end.z));
      if (isCommandCancelled()) return false;
      if (!there.ok) console.log(`Nether tunnel: couldn't get back to the end of one to look round (${describeFailure(there)}).`);
      else if (await seen()) return true;
    }
    await noteEndgame({ netherExplore: { ...endgame().netherExplore!, far: true } });
  }
  const last = endgame().netherExplore!;
  let door = last.door ?? 0;
  let reach = reachOf(last);
  if (last.whole && last.dug >= reach) {
    if (door < DOORS_OUT - 1) {
      door++;
      report("No fortress that way; I'll look out of another door.");
    } else {
      // All four as far as this round goes: each on further, from the first
      door = 0;
      reach += EXPLORE_LENGTH;
      report(`No fortress out of any door as far as ${reach - EXPLORE_LENGTH} blocks; my tunnels go on to ${reach}.`);
    }
    await noteEndgame({ netherExplore: { ...last, door, reach, whole: false, dug: Math.max(0, reach - EXPLORE_LENGTH) } });
  }
  const stretches: Stretch[] = [lookingFrom(e.netherPortal, e.netherAxis, door, reach)];
  const went = await digAlong("explore", stretches, turnBack, seen);
  if (went !== null && went !== "done") {
    await noteEndgame({ fortress: { x: went.x, y: went.y, z: went.z } });
    report(`Found a Nether fortress at ${went.x}, ${went.y}, ${went.z}!`);
  }
  return Boolean(endgame().fortress);
}

// Start along the longest existing passage. Only count a shared column
// after walking through it, and never put a wall across a junction.
export const FOREST_LENGTH = 200;

// The first tunnel column is one block outside the double doors. Put
// the sign one block inside, against the stone above them. A shared
// doorway can carry two different labels. Never edit an existing sign.
async function labelEntrance(branch: Stretch, purpose: string): Promise<void> {
  const e = endgame();
  if (!e.netherPortal || !e.netherAxis || dimensionNow() !== "the_nether" || isCommandCancelled()) return;
  const way = waysOut(e.netherPortal, e.netherAxis).find(w => keyOf(w.from) === keyOf(branch.from));
  if (!way || v(e.netherPortal).distanceTo(bot.entity.position) > 8) return;
  const { from, out, side } = way;
  const direction = out.x > 0 ? "East" : out.x < 0 ? "West" : out.z > 0 ? "South" : "North";
  const spots = [0, 1].map(i => v(up(add(add(from, out, -2), side, i), 2)));
  const read = (p: Vec3): string => {
    const b = knownBlock(p);
    return b?.name.endsWith("_wall_sign") ? b.getSignText()[0].trim() : "";
  };
  if (spots.some(p => read(p).includes(purpose))) return;
  const at = spots.find(p => knownBlock(p)?.name === "air" && knownBlock(p.plus(v(out)))?.boundingBox === "block");
  const sign = bot.inventory.items().find(i => i.name.endsWith("_sign") && !i.name.endsWith("_hanging_sign"));
  if (!at || !sign) return;
  const stand = at.minus(v(out)).offset(0, -2, 0);
  setStepRule("tunnelSign", b => knownBlock(b.position)?.name !== "nether_portal");
  try {
    if (!(await goTo(new pf.goals.GoalBlock(stand.x, stand.y, stand.z), { timeoutMs: 6_000 })).ok) return;
    if (isCommandCancelled() || dimensionNow() !== "the_nether" || knownBlock(at)?.name !== "air") return;
    const put = await placeBlockAt(sign.name, at, { against: v(out), exactly: true });
    if (!put.ok || !put.value.name.endsWith("_wall_sign")) {
      console.log(`Nether signs: couldn't label the ${direction} tunnel (${put.ok ? put.value.name : describeFailure(put)}).`);
      return;
    }
    const { writeSign } = await import("../../core/primitives");
    const text = `${direction} tunnel\n${purpose}`;
    const wrote = await writeSign(at, text);
    for (let i = 0; wrote.ok && i < 10 && read(at) !== text && !isCommandCancelled(); i++) await pause(100);
    console.log(`Nether signs: ${read(at) === text ? "confirmed" : "unconfirmed"} at ${at}, ${text.replaceAll("\n", " / ")}.`);
  } finally {
    setStepRule("tunnelSign", null);
  }
}

function commonLength(branch: Stretch, shared: Set<string>): number {
  for (let i = 0; i < branch.length; i++) {
    const at = add(branch.from, branch.dir, i);
    if (![at, add(at, branch.side)].every(p => shared.has(keyOf(p)))) return i;
  }
  return branch.length;
}

type Forest = NonNullable<ReturnType<typeof endgame>["warpedSearch"]>;
const SURVEY_EVERY = 10;
const EXTEND_BY = 100;
const forest = () => endgame().warpedSearch!;
const saveForest = (patch: Partial<Forest>) => noteEndgame({ warpedSearch: { ...forest(), ...patch } });
const warped = (p: P3) => biomeAt(p)?.replace(/^minecraft:/, "") === "warped_forest";

export function forestRemaining(): number {
  const f = endgame().warpedSearch;
  if (f?.farm) return Math.max(0, total(f.farm.tunnel) - f.dug);
  return f ? Math.max(0, (f.sleeve ? total(f.sleeve.tunnel) : f.reach ?? FOREST_LENGTH) - f.dug) : FOREST_LENGTH;
}

// Java sends the biome in four-block cells. Check the nearest point of
// each cell at walking height, all the way out to the loaded chunk edge.
async function nearbyForest(at: P3): Promise<P3 | null> {
  let nearest: P3 | null = null, best = Infinity;
  const clamp = (n: number, low: number) => Math.max(low, Math.min(n, low + 3));
  const chunks = bot.world.getColumns();
  for (const { chunkX, chunkZ } of chunks) {
    await breathe();
    if (isCommandCancelled() || dimensionNow() !== "the_nether") return null;
    for (let i = 0; i < 16; i += 4) for (let j = 0; j < 16; j += 4) {
      const x = clamp(at.x, chunkX * 16 + i), z = clamp(at.z, chunkZ * 16 + j);
      const distance = (x - at.x) ** 2 + (z - at.z) ** 2;
      if (distance < best && warped({ x, y: at.y, z })) {
        nearest = { x, y: at.y, z };
        best = distance;
      }
    }
  }
  console.log(`Warped forest: scanned ${chunks.length} loaded chunks at ${v(at)}, ${nearest ? "nearest " + v(nearest) : "none in sight"}.`);
  return nearest;
}

// Follow the existing trunk to the target's line, then turn through
// its side wall. Both lanes at the elbow stay open on the return.
function forestSleeve(branch: Stretch, target: P3): Stretch[] | null {
  const offset = (d: P3) => (target.x - branch.from.x) * d.x + (target.z - branch.from.z) * d.z;
  const length = offset(branch.dir) + 1;
  if (length < 2) return null;
  const trunk = { ...branch, length };
  const across = offset(branch.side);
  if (across === 0 || across === 1) return [trunk];
  const dir = across > 0 ? branch.side : back(branch.side);
  const corner = add(branch.from, branch.dir, length - 1);
  return [trunk, { from: add(corner, dir, across > 0 ? 2 : 1), dir, side: back(branch.dir),
    length: across > 0 ? across - 1 : -across }];
}

async function reachedForest(col: { at: P3; side: P3 }): Promise<boolean> {
  const found = [col.at, add(col.at, col.side)].find(p => bot.entity.position.distanceTo(v(p)) < 2 && warped(p));
  if (!found) return false;
  const e = endgame();
  await noteEndgame({
    warpedSearch: { ...forest(), found },
    netherBiomes: [...new Set([...(e.netherBiomes ?? []), "warped_forest"])],
  });
  report(`Reached a warped forest in my tunnel at ${found.x}, ${found.y}, ${found.z}.`);
  return true;
}

// Older searches looked only inside the tunnel. Revisit the old tips
// and ten-block marks once, including worlds that ran out of doors.
async function startSurvey(order: number[]): Promise<void> {
  const old = endgame().warpedSearch;
  if (old?.reach) return;
  const finished = old ? [...old.finished] : Array<number>(DOORS_OUT).fill(-1);
  if (old && old.door < DOORS_OUT) finished[old.door] = old.dug;
  const revisit = finished.flatMap((n, door) => n > 0 ? [door] : []);
  const door = revisit.shift() ?? order.find(d => finished[d]! < FOREST_LENGTH) ?? order[0]!;
  await noteEndgame({ warpedSearch: { door, finished, dug: Math.max(0, finished[door]!), reach: FOREST_LENGTH, revisit } });
}

async function searchBranch(turnBack: () => string | null, returnVia: (way: Stretch[]) => void): Promise<boolean> {
  const { netherPortal, netherAxis } = endgame();
  if (!netherPortal || !netherAxis || dimensionNow() !== "the_nether" || blocksLeft() < BLOCKS_LEFT) return false;
  if (endgame().warpedSearch?.found) return true;
  const shared = new Set(netherPassageCells(true, 0, false).map(keyOf));
  const branches = waysOut(netherPortal, netherAxis).map((_, door) => {
    const branch = lookingFrom(netherPortal, netherAxis, door, endgame().warpedSearch?.reach ?? FOREST_LENGTH);
    return { door, branch, common: commonLength(branch, shared) };
  }).sort((a, b) => b.common - a.common);
  const order = branches.map(b => b.door);
  await startSurvey(order);
  const { door, dug: start, reach = FOREST_LENGTH } = forest();
  const route = branches.find(b => b.door === door)!;
  const { branch, common } = route;
  const trunk = [branch];
  sharedPassages.set(trunk, shared);
  for (const b of [route, ...branches.filter(b => b !== route && forest().finished[b.door]! > 0)]) {
    if (isCommandCancelled() || turnBack()) return false;
    const sharedRoute = endgame().shortcut?.tunnel[0];
    const link = sharedRoute && keyOf(sharedRoute.from) === keyOf(b.branch.from) ? "\nStronghold" : "";
    await labelEntrance(b.branch, `Warped forest\nSurvey ${reach} m${link}`);
  }
  if (!(await waitForLand(undefined, isCommandCancelled))) return false;

  const scan = async (k: number): Promise<boolean> => {
    const col = columnAt(trunk, k)!;
    if (await reachedForest(col)) return true;
    const target = await nearbyForest(col.at);
    if (isCommandCancelled() || dimensionNow() !== "the_nether") return true;
    if (!target) return false;
    // A forest behind the base is reached through the door on its side.
    for (const b of [route, ...branches.filter(b => b !== route)]) {
      const tunnel = forestSleeve(b.branch, target);
      if (!tunnel) continue;
      const finished = [...forest().finished];
      finished[door] = Math.max(finished[door]!, forest().dug);
      const dug = Math.min(tunnel[0]!.length, Math.max(finished[b.door]!, b.common));
      await saveForest({ door: b.door, finished, sleeve: { tunnel, target }, dug, whole: false, stalls: 0 });
      console.log(`Warped forest: saw ${v(target)} from ${v(col.at)}, building a covered sleeve through door ${b.door}.`);
      return true;
    }
    return false;
  };

  const follow = async (): Promise<boolean> => {
    const { sleeve, dug } = forest();
    if (!sleeve || blocksLeft() < BLOCKS_LEFT || turnBack() || isCommandCancelled() || dimensionNow() !== "the_nether") return false;
    if (forest().door !== door && !(await alongTunnel(trunk, 0, true))) return false;
    const tunnel = sleeve.tunnel;
    returnVia(tunnel);
    sharedPassages.set(tunnel, new Set(netherPassageCells(true, 0).map(keyOf)));
    if (dug >= total(tunnel)) {
      if (!(await alongTunnel(tunnel, dug - 1, true))) return false;
      if (await reachedForest(columnAt(tunnel, dug - 1)!)) return true;
    }
    await digAlong("forest", tunnel, turnBack, k => reachedForest(columnAt(tunnel, k)!));
    return !!forest().found;
  };
  if (forest().sleeve) return follow();
  returnVia(trunk);
  console.log(`Warped forest: from ${v(branch.from)} toward ${v(branch.dir)}, ${start}/${reach} built, ${common} shared.`);
  // The portal can already be in a forest. Before the first survey
  // mark, use a shared pair of columns with room for a side entrance.
  if (!start) {
    for (let n = 2; n <= Math.min(common, SURVEY_EVERY); n++) {
      const near = columnAt(trunk, n - 1)!;
      if (![near.at, add(near.at, near.side)].some(warped)) continue;
      if (turnBack() || isCommandCancelled()) return false;
      if (!await farmFrom(trunk, n)) continue;
      if (!await alongTunnel(trunk, n - 1, true) || turnBack()) return false;
      await keep("forest", { dug: n });
      if (await reachedForest(near)) return true;
    }
  }
  // On the first visit to an old tunnel, check its tip before walking
  // the intermediate marks. On later trips check where digging resumes.
  if (start > 0) {
    if (!(await alongTunnel(trunk, start - 1, true)) || turnBack()) return false;
    if (!(await waitForLand(undefined, isCommandCancelled))) return false;
    if (await scan(start - 1)) return !!forest().found || follow();
  }
  const built = Math.max(start, common);
  for (let checked = forest().checkedTo ?? 0; checked < built;) {
    const to = Math.min(built, (Math.floor(checked / SURVEY_EVERY) + 1) * SURVEY_EVERY);
    if (isCommandCancelled() || turnBack() || !(await alongTunnel(trunk, to - 1, true))) return false;
    if (to > forest().dug) await keep("forest", { dug: to });
    if (to !== start && await scan(to - 1)) return !!forest().found || follow();
    await saveForest({ checkedTo: to });
    checked = to;
  }
  const seen = async (k: number): Promise<boolean> => {
    if ((k + 1) % SURVEY_EVERY && k + 1 !== reach) return reachedForest(columnAt(trunk, k)!);
    if (await scan(k)) return true;
    await saveForest({ checkedTo: k + 1 });
    return false;
  };
  const done = await digAlong("forest", trunk, turnBack, seen);
  if (isCommandCancelled() || dimensionNow() !== "the_nether") return false;
  if (forest().found) return true;
  if (forest().sleeve) return follow();
  const now = forest();
  if (done !== "done") {
    const reason = turnBack();
    if (now.dug > built && now.checkedTo !== now.dug && (await import("./netherTrip")).routineReturn(reason)
        && await scan(now.dug - 1)) return !!forest().found || follow();
    if (reason || blocksLeft() < BLOCKS_LEFT) return false;
    const stalls = now.dug > start ? 0 : (now.stalls ?? 0) + 1;
    if (stalls < 2) { await saveForest({ stalls }); return false; }
  }

  const finished = [...now.finished];
  finished[door] = now.dug;
  const revisit = [...(now.revisit ?? [])];
  const limit = finished.every(n => n >= reach) ? reach + EXTEND_BY : reach;
  // Rotate past stalled doors, keeping their actual length for another try.
  const after = order.indexOf(door) + 1;
  const choices = done === "done" ? order : [...order.slice(after), ...order.slice(0, after)];
  const oldDoor = revisit.shift();
  const next = oldDoor ?? choices.find(d => finished[d]! < limit)!;
  const dug = Math.max(0, finished[next]!);
  console.log(`Warped forest: door ${door} ended at ${now.dug} columns, next door ${next} from ${dug} to ${limit}.`);
  await noteEndgame({ warpedSearch: { door: next, dug, finished, reach: limit, revisit, checkedTo: oldDoor == null ? dug : 0 } });
  return false;
}

type Farm = NonNullable<Forest["farm"]>;
// A return can start on the old stairs. Keep their geometry until the
// bot reaches the bridge and can survey the new rim from above.
const savedRadius = (farm: Farm) => farm.radius ?? 5;

// The old enclosed platform is useful as the last covered part of the
// approach. Open a side or the far end, leaving its entrance door in place.
async function farmFrom(way: Stretch[], dug: number, old?: Farm): Promise<Farm | null> {
  const tip = columnAt(way, dug - 1);
  if (!tip) return null;
  const trunk: Stretch[] = [];
  let left = dug;
  for (const s of way) {
    if (left <= 0) break;
    trunk.push({ ...s, length: Math.min(s.length, left) });
    left -= s.length;
  }
  const choices: (Farm & { bridge: Stretch })[] = [];
  const last = trunk[trunk.length - 1]!;
  if (old && last.platform && last.length >= 2) {
    const approach = { tunnel: trunk, entrance: old.entrance };
    choices.push({ ...approach, bridge: { from: add(tip.at, tip.dir), dir: tip.dir, side: tip.side, length: 20 } });
    for (const i of new Set([0, Math.floor((last.length - 2) / 2), last.length - 2])) {
      const row = add(last.from, last.dir, i);
      for (const w of [-2, 3]) choices.push({ ...approach, bridge: {
        from: add(row, last.side, w), dir: w < 0 ? back(last.side) : last.side, side: last.dir, length: 20,
      } });
    }
  } else {
    for (const option of [
      { from: add(tip.at, tip.dir), dir: tip.dir, side: tip.side },
      { from: add(tip.at, tip.side, -1), dir: back(tip.side), side: back(tip.dir) },
      { from: add(tip.at, tip.side, 2), dir: tip.side, side: back(tip.dir) },
    ]) {
      const porch = { ...option, length: 3 };
      choices.push({ tunnel: [...trunk, porch], entrance: dug,
        bridge: { ...option, from: add(option.from, option.dir, porch.length), length: 20 } });
    }
  }
  const built = new Set(netherPassageCells(true, 0).map(keyOf));
  let best = -Infinity, farm: Farm | null = null;
  for (const length of [20, 16, 24]) {
    if (farm) break;
    for (const choice of choices) {
      choice.bridge.length = length;
      await breathe();
      if (isCommandCancelled()) return null;
      const { rows, deck, center, dir, side, radius } = platformPlan(choice.bridge);
      if (!last.platform && [0, 1, 2].some(i =>
        cellsOf(columnAt(choice.tunnel, dug + i)!).dig.some(p => built.has(keyOf(p)) || isLiquid(p) || !nameAt(p)))) continue;
      // Prefer an open view of warped forest beyond the rim over a landing
      // buried in rock. Reject lava and crossings of existing passages.
      const floor = rows.flat();
      if (floor.some(p => built.has(keyOf(p)) || [-1, 0, 1, 2, 3].some(h => {
        const name = nameAt(up(p, h));
        return !name || /^(water|lava|magma_block|fire|soul_fire|gravel|bedrock|nether_portal|chest|soul_sand)$/.test(name);
      }))) continue;
      const inBiome = deck.filter(warped).length;
      if (!inBiome) continue;
      let view = 0;
      for (const d of [dir, side, side.scaled(-1), dir.scaled(-1)]) {
        for (const w of [-4, 0, 4]) for (let i = radius + 1; i <= radius + 15; i++) {
          const p = center.offset(d.x * i + d.z * w, 1, d.z * i - d.x * w);
          if (!isOpenCell(p)) break;
          view += warped(p) ? 2 : 1;
        }
      }
      if (!view) continue;
      const score = view * 2 + inBiome + floor.filter(p => isOpenCell(up(p))).length;
      if (score > best) { best = score; farm = { ...choice, radius }; }
    }
  }
  return farm;
}

// When the door goes in a side wall, the old straight end is still
// open behind it. A ghast can shoot straight into the retreat there.
async function coverForestBend({ tunnel, entrance }: Farm, turnBack: () => string | null): Promise<boolean> {
  if (entrance < 1) return true;
  const tip = columnAt(tunnel, entrance - 1)!;
  const gate = columnAt(tunnel, entrance)!;
  if (!tip.last || (tip.dir.x === gate.dir.x && tip.dir.z === gate.dir.z)) return true;
  const cover = Math.max(0, entrance - 2);
  if (!await alongTunnel(tunnel, cover, true) || turnBack() || isCommandCancelled()) return false;
  const front = cellsOf(tip).dig.map(p => add(p, tip.dir));
  if (front.every(solid)) return true;
  const shared = new Set(netherPassageCells(true, 0).map(keyOf));
  const closed = () => front.every(p => shared.has(keyOf(p)) || solid(p));
  if (closed()) return true;
  await closeBranch(tunnel, entrance - 1, shared);
  return closed();
}

async function shelterAt(farm: NonNullable<Forest["farm"]>, turnBack: () => string | null): Promise<boolean> {
  const { tunnel, entrance } = farm;
  const gate = columnAt(tunnel, entrance)!;
  const { placeBlockResult } = await import("../../actions/blockPlacing");
  const build = async (p: P3) => {
    if (solid(p)) return true;
    const b = block();
    if (!b || turnBack() || isCommandCancelled() || dimensionNow() !== "the_nether") return false;
    if (nameAt(p) === "wall_torch" && !(await breakBlock(p)).ok) return false;
    await placeBlockResult(b, p.x, p.y, p.z);
    return solid(p);
  };
  for (let k = entrance + 2; k >= entrance; k--) {
    const col = columnAt(tunnel, k)!;
    for (const p of [col.at, add(col.at, col.side)]) if (!await build(up(p, 2))) return false;
  }
  const other = add(gate.at, gate.side);
  if (!await build(other) || !await build(up(other))) return false;
  const door = () => [gate.at, up(gate.at)].every(p => /_door$/.test(nameAt(p)));
  if (!door()) {
    if (!await alongTunnel(tunnel, entrance - 1, true) || isCommandCancelled() || turnBack()) return false;
    const item = bot.inventory.items().find(i => i.name.endsWith("_door") && i.name !== "iron_door");
    if (item) await placeBlockAt(item.name, v(gate.at), { against: new Vec3(0, -1, 0), look: v(gate.dir) });
  }
  return door();
}

// A reconnect, a blast or a return for supplies can start out among
// the trees. Recheck the ground before releasing the forest walking rule.
async function backToDeck(plan: Platform, interrupted: () => boolean): Promise<boolean> {
  const here = bot.entity.position.floored();
  if (plan.rows.flat().some(p => p.equals(here))) return true;
  if (here.distanceTo(plan.center) > 34) return false;
  const { terrain } = await forestPatrol(plan);
  if (interrupted() || !terrain.some(p => p.distanceTo(here) <= 2)) return false;
  forestWalk([...plan.deck.filter(platformStep), ...plan.access.filter(platformStep), ...terrain]);
  try {
    const { x, y, z } = plan.center;
    return (await platformWalk(new pf.goals.GoalBlock(x, y, z), interrupted, undefined, 18_000)).ok;
  } finally {
    forestWalk(null);
  }
}

// A pickup can leave it directly under a finished row. Open just the
// stone over its head and use the last jump to put that floor back.
async function climbToPlatform(tunnel: Stretch[], dug: number): Promise<boolean> {
  const here = bot.entity.position.floored();
  const farm = forest().farm;
  if (farm?.bridge && await backToDeck(platformPlan(farm.bridge, farm.stairs, savedRadius(farm)), isCommandCancelled)) return true;
  if (isCommandCancelled() || !here.equals(bot.entity.position.floored())) return false;
  const deck = tunnel[tunnel.length - 1]!;
  const height = deck.from.y - here.y;
  if (height < 0) return true;
  if (height > 8 || blocksLeft() < height) return false;
  const over = here.offset(0, height, 0);
  const bridge = forest().farm?.bridge;
  const floor = bridge ? platformPlan(bridge).rows.flat() : [];
  const built = floor.some(p => p.equals(over)) || Array.from({length: deck.length}, (_, i) => total(tunnel) - deck.length + i)
    .some(k => k < dug && cellsOf(columnAt(tunnel, k)!).dig.some(p => v(p).equals(over)));
  // Knockback can leave it one block beside the bridge. Build straight
  // up there only with a clear landing one level step away. A reconnect
  // on top of the pillar still needs that step.
  const landing = !built && bridge && !over.equals(v(bridge.from).minus(v(bridge.dir)))
    ? floor.find(p => p.distanceTo(over) === 1 && platformStep(p))
    : undefined;
  if (!height && !landing) return true;
  if ((!built && !landing) || !solid(up(here, -1))) return false;
  if (landing) {
    for (let y = 0; y <= height + 1; y++) if (!isOpenCell(up(here, y))) return false;
    console.log(`Warped forest: climbing from ${here} beside the walk to ${landing}.`);
  }
  for (let h = 0; h < height; h++) {
    if (isCommandCancelled() || isAnyReflexActive() || dimensionNow() !== "the_nether") return false;
    const feet = here.offset(0, h, 0);
    const head = feet.offset(0, 2, 0);
    if (!bot.entity.position.floored().equals(feet)) return false;
    if (built && solid(head) && head.y === over.y - 1 && STRONG.includes(nameAt(head))) {
      if (!(await breakBlock(head)).ok) return false;
    }
    const stone = block();
    if (!stone || !isOpenCell(head)) return false;
    const step = await pillarUp(stone);
    if (!step.ok) {
      console.log(`Warped forest: couldn't climb at ${feet} (${describeFailure(step)}).`);
      return false;
    }
    for (let i = 0; i < 20 && !bot.entity.onGround && !isCommandCancelled(); i++) await pause(50);
    if (!solid(feet)) return false;
  }
  if (!bot.entity.position.floored().equals(over) || isCommandCancelled() || isAnyReflexActive()) return false;
  if (landing) {
    if (!platformStep(over) || !platformStep(landing)) return false;
    forestWalk([over, landing]);
    try {
      const goal = new pf.goals.GoalBlock(landing.x, landing.y, landing.z);
      if (!(await goTo(goal, { timeoutMs: 4000 })).ok || !bot.entity.position.floored().equals(landing)) return false;
    } finally {
      forestWalk(null);
    }
  }
  console.log(`Warped forest: climbed back onto the platform at ${bot.entity.position}.`);
  return true;
}

async function forestPlatform(turnBack: () => string | null, returnVia: (way: Stretch[]) => void): Promise<boolean> {
  const { netherPortal, netherAxis } = endgame();
  if (!netherPortal || !netherAxis || !forest().found || isCommandCancelled()) return false;
  const { sleeve, door, dug } = forest();
  let farm = forest().farm;
  if (!farm?.bridge) {
    const approach = farm?.tunnel ?? sleeve?.tunnel ?? [lookingFrom(netherPortal, netherAxis, door, dug)];
    returnVia(approach);
    if (!await alongTunnel(approach, dug - 1, true) || turnBack()) return false;
    const chosen = await farmFrom(approach, dug, farm);
    if (!chosen?.bridge) {
      console.log("Warped forest: no clear way to an open platform from the sleeve.");
      return false;
    }
    farm = chosen;
    await saveForest({ farm, whole: false });
    report("I'm building an open bridge and an enderman shelter in the warped forest.");
    console.log(`Warped forest: bridge starts at ${v(chosen.bridge.from)}, shelter center ${platformPlan(chosen.bridge).center}.`);
  }
  const { tunnel, entrance } = farm;
  let bridge = farm.bridge;
  if (!bridge) return false;
  returnVia(tunnel);
  const end = total(tunnel);
  if (dug < end) {
    sharedPassages.set(tunnel, new Set(netherPassageCells(true, 0).map(keyOf)));
    await digAlong("forest", tunnel, turnBack, async k => k === end - 1);
    if (forest().dug < end) return false;
  }
  if (isCommandCancelled() || turnBack()) return false;
  if (savedRadius(farm) !== DECK_RADIUS) {
    const old = platformPlan(bridge, farm.stairs, savedRadius(farm));
    const here = bot.entity.position.floored();
    if (here.y < old.levels[0]!.center.y && here.distanceTo(old.center) <= 34) return false;
    // Move the last rows of a level bridge into the deck so the old
    // center and all its roof blocks stay in place.
    const length = bridge.length + savedRadius(farm) - DECK_RADIUS;
    if (!bridge.down && length > 0) bridge = { ...bridge, length };
    const expanded = platformPlan(bridge);
    if (expanded.deck.some(p => [-1, 0, 1, 2, 3].some(h => {
      const name = nameAt(up(p, h));
      return !name || /^(water|lava|magma_block|gravel|bedrock|nether_portal|chest|soul_sand)$/.test(name);
    }))) return false;
    farm = { ...farm, bridge, radius: DECK_RADIUS, stairs: undefined, ready: false };
    await saveForest({ farm });
  }
  let plan = platformPlan(bridge, farm.stairs);
  const inside = v(bridge.from).minus(v(bridge.dir));
  const here = bot.entity.position.floored();
  const outside = plan.rows.flat().some(p => p.equals(here));
  if (!outside) {
    if (!await coverForestBend(farm, turnBack)) return false;
    if (!await alongTunnel(tunnel, entrance + 2, true)) return false;
    if (!farm.ready && !tunnel.some(s => s.platform) && !await shelterAt(farm, turnBack)) return false;
    if (!(await goTo(new pf.goals.GoalBlock(inside.x, inside.y, inside.z))).ok) return false;
  }
  // Keep the bridge open on every subsequent visit. Never repair the
  // former chamber wall across its mouth.
  const stone = () => block() ?? (count("netherrack") ? "netherrack" : null);
  const connection = bot;
  const stopped = () => bot !== connection || isCommandCancelled() || dimensionNow() !== "the_nether" || bot.health <= 0 || !!turnBack();
  if (!farm.stairs && !(await forestPatrol(plan, true)).lookouts.length) {
    const stairs = await forestStairs(bridge, stopped);
    if (stopped()) return false;
    if (!stairs) {
      console.log("Warped forest: no safe descent to a walkable patch of forest.");
      return false;
    }
    plan = platformPlan(bridge, stairs);
    farm = { ...farm, stairs, ready: false };
    await saveForest({ farm });
    console.log(`Warped forest: connecting the platform to the forest with ${stairs.length} ${stairs.length === 1 ? "step" : "steps"} from ${v(stairs.from)}, shelter at ${plan.center}.`);
  }
  const repair = async (incoming: () => boolean) => {
    const interrupted = () => stopped() || incoming();
    const ready = await clearPlatformFires(plan, interrupted) && !interrupted() &&
      await buildPlatform(plan, stone, interrupted);
    if (!interrupted() && ready !== !!forest().farm?.ready)
      await saveForest({ farm: { ...farm, ready } });
    return ready;
  };
  const { huntOnPlatform } = await import("../pearlHunt");
  const recover = async () => {
    if (stopped()) return false;
    forestWalk(null);
    const { forgetLavaCells } = await import("./netherTrip");
    const { holdPosition } = await import("../../managers/stuckWatch");
    const mouth = new pf.goals.GoalBlock(inside.x, inside.y, inside.z);
    console.log("Warped forest: taking cover in the sleeve.");
    setHurry(connection, "ghast", true);
    try {
      await putOutFires(bot.entity.position.floored());
      forgetLavaCells();
      if (stopped()) return false;
      await backToDeck(plan, stopped);
      if (stopped()) return false;
      if (!(await goTo(mouth, { timeoutMs: 12_000 + (farm.stairs?.length ?? 0) * 800 })).ok) {
        // A fire or a missing floor block can cut off the bridge.
        if (stopped() || !await repair(() => false) || stopped() || !(await goTo(mouth, { timeoutMs: 12_000 + (farm.stairs?.length ?? 0) * 800 })).ok) return false;
      }
      if (stopped() || !await alongTunnel(tunnel, Math.max(0, entrance - 2), true)) return false;
    } finally {
      setHurry(connection, "ghast", false);
    }
    holdPosition(20_000);
    const since = Date.now();
    while (!stopped() && Date.now() - since < 20_000) {
      if (Date.now() - since >= 6000 && bot.health >= 16 && !isAnyReflexActive()) break;
      await pause(200);
    }
    return !stopped() && await alongTunnel(tunnel, entrance + 2, true) && !stopped() && (await goTo(mouth)).ok;
  };
  while (!await huntOnPlatform(plan, turnBack, repair, recover)) {
    if (stopped() || bot.entity.position.y >= plan.center.y ||
        plan.rows.flat().some(p => p.equals(bot.entity.position.floored())) || !await climbToPlatform(tunnel, dug)) return false;
  }
  return true;
}

/** An interrupted return can leave it partway along the same passage. */
export function onForestRoute(): boolean {
  const f = endgame().warpedSearch;
  if (!f?.farm || !f.found || dimensionNow() !== "the_nether") return false;
  const here = bot.entity.position.floored();
  if (f.farm.bridge) {
    const plan = platformPlan(f.farm.bridge, f.farm.stairs, savedRadius(f.farm));
    if (here.distanceTo(plan.center) <= 34 || plan.rows.some(row => row.some(p => here.distanceTo(p) <= 3))) return true;
  }
  if (here.distanceTo(v(f.found)) < 48) return true;
  for (let i = 0; i < f.dug; i++) {
    const col = columnAt(f.farm.tunnel, i);
    if (col && (here.equals(v(col.at)) || here.equals(v(add(col.at, col.side))))) return true;
  }
  return false;
}

export async function findWarpedForest(): Promise<ActionResult> {
  const { netherTrip, homeFromTheNether, keepSafeInTheNether, FOREST_SHIFT } = await import("./netherTrip");
  const { forestPearlsNeeded } = await import("./milestones");
  const before = endgame().warpedSearch;
  if (dimensionNow() === "the_nether" && !onForestRoute()) {
    const back = await homeFromTheNether();
    return back.ok ? fail("partial", "home to repack after an interrupted trip") : back;
  }
  if (dimensionNow() === "the_nether" && before?.farm) {
    keepSafeInTheNether(true);
    try {
      if (!await waitForLand(undefined, isCommandCancelled) || !await climbToPlatform(before.farm.tunnel, before.dug))
        return fail("unreachable", "I can't climb back onto the spawning floor safely");
    } finally {
      keepSafeInTheNether(false);
    }
  }
  const short = forestPearlsNeeded();
  const trip = await netherTrip(async turnBack => {
    let way: Stretch[] = [];
    const returnVia = (tunnel: Stretch[]) => { way = tunnel; };
    if (forest()?.farm) returnVia(forest().farm!.tunnel);
    const there = forest()?.found || await searchBranch(turnBack, returnVia);
    const done = !!there && (!forestPearlsNeeded() || await forestPlatform(turnBack, returnVia));
    if (!done && turnBack() === FOREST_SHIFT) return false;
    if (!done && !turnBack()) console.log(`Warped forest: stopped at ${bot.entity.position}, ${forest()?.dug} columns built, ${blocksLeft()} stone.`);
    const farm = forest()?.farm;
    const bridge = farm?.bridge;
    if (bridge && !isCommandCancelled() && dimensionNow() === "the_nether" &&
      await backToDeck(platformPlan(bridge, farm.stairs, savedRadius(farm)), isCommandCancelled)) {
      const inside = v(bridge.from).minus(v(bridge.dir));
      if (!(await goTo(new pf.goals.GoalBlock(inside.x, inside.y, inside.z), { timeoutMs: 60_000 })).ok) return false;
    }
    if (way.length && !isCommandCancelled() && dimensionNow() === "the_nether" &&
        bot.entity.position.distanceTo(v(way[0]!.from)) > 4 && !(await alongTunnel(way, 0, true))) return false;
    return done;
  }, { building: true, forest: true });
  const now = endgame().warpedSearch;
  if (!trip.ok && trip.reason === "partial" && now && (short > forestPearlsNeeded() || now.dug > (before?.dug ?? 0) || before?.door !== now.door || (!before?.sleeve && now.sleeve) || (!before?.farm?.bridge && now.farm?.bridge))) {
    return { ...trip, advanced: true, detail: `warped forest, ${forestPearlsNeeded()} pearls left, ${now.dug} blocks along the current branch` };
  }
  return trip;
}

/** What's round it, written down: bastions (their gilded blackstone) and the biomes it passes. */
async function lookRound(): Promise<void> {
  const here = bot.entity.position;
  const biomes = bot.registry.biomes as unknown as Record<number, { name?: string } | undefined>;
  const b = (bot.blockAt(here.floored()) as unknown as { biome?: { id?: number; name?: string } } | null)?.biome;
  const biome = String(b?.name || (b?.id !== undefined ? biomes[b.id]?.name : "") || "").replace(/^minecraft:/, "");
  const e = endgame();
  if (biome && !(e.netherBiomes ?? []).includes(biome)) {
    await noteEndgame({ netherBiomes: [...(e.netherBiomes ?? []), biome] });
    console.log(`Nether tunnel: ${biome.replace(/_/g, " ")} here.`);
  }
  if (!e.bastion) {
    const found = await findStates(here, 4, statesOf(["gilded_blackstone"]), () => !isCommandCancelled() && Boolean(bot.entity), 0, 128);
    const at = found?.[0]?.at;
    if (at) {
      await noteEndgame({ bastion: { x: at.x, y: at.y, z: at.z } });
      report(`There's a bastion at ${at.x}, ${at.y}, ${at.z}.`);
    }
  }
}

/** True while its way to the fortress and into it isn't open (its base is finished). */
export function tunnelDue(): boolean {
  const e = endgame();
  if (!e.netherPortal || !e.netherAxis || !e.fortress || (e.netherBaseVersion ?? 0) < BASE_VERSION || dimensionNow() !== "overworld") return false;
  const way = e.netherWay;
  // (its sign alone is no trip: only with one to put up, or the wood for it; the hall at its ladder's foot always is)
  return !(way ? way.open && (way.stairs || (way.wide && way.hall?.done)) && (way.signed || signWood() === null) : e.netherSleeve?.open);
}

/** A trip of its own to dig on at its tunnel. */
export async function tunnelTrip(): Promise<ActionResult> {
  const { netherTrip } = await import("./netherTrip");
  const e = endgame();
  if (!e.netherPortal || !e.netherAxis || !e.fortress) return fail("not_found", "I don't know the way to the fortress yet");
  const length = total(tunnelTo(e.netherPortal, e.netherAxis, e.fortress));
  const way = e.netherWay;
  const left = Math.max(0, length - (e.netherTunnel?.dug ?? 0));
  // A finished tunnel can still need a whole flight of stairs beyond it.
  const approach = !way ? DECK_ROUND * 2 : way.stairs ? way.path.length - way.done : 0;
  const digCells = (left + approach) * 6;
  let stairBlocks: number | undefined;
  if (way?.stairs) {
    const route = [way.start, ...way.path, way.exit];
    // The shell, a floor and a support under each remaining step.
    stairBlocks = way.path.slice(way.done).reduce((n, _, i) => n + coverOf(route, way.done + i + 1).length + 2, 0);
  }
  const went = await netherTrip(digTunnel, { building: true, digCells, tunnelBlocks: stairBlocks });
  return went.ok ? ok() : went.reason === "partial" ? fail("partial", "my tunnel isn't finished yet") : went;
}

/** The last five columns give the second portal room for its frame and a landing on either side. */
export function shortcutPlan(home: P3, axis: Axis, room: P3): { tunnel: Stretch[]; far: { inner: P3; axis: Axis } } | null {
  const target = { x: Math.floor(room.x / 8), y: home.y, z: Math.floor(room.z / 8) };
  if (Math.max(Math.abs(target.x - home.x), Math.abs(target.z - home.z)) <= 20) return null;
  // Keep the existing exit when the fortress passage heads toward the room.
  const e = endgame();
  const first = e.fortress && e.netherTunnel?.dug ? tunnelTo(home, axis, e.fortress)[0] : undefined;
  const tunnel = tunnelTo(home, axis, target, 0, first?.dir);
  const last = tunnel[tunnel.length - 1]!;
  // Keep the room clear of the bend even when the second leg is short.
  last.length = Math.max(3, last.length - 2);
  const from = add(last.from, last.dir, last.length);
  tunnel.push({ ...last, from, length: 5, chamber: true });
  const middle = add(from, last.dir, 2);
  const lower = last.side.x < 0 || last.side.z < 0 ? add(middle, last.side) : middle;
  return { tunnel, far: { inner: up(lower), axis: last.side.x ? "x" : "z" } };
}

/** The portal chamber is wider and taller than the rest of the shortcut. */
export function shortcutLoad(tunnel: Stretch[], dug: number): { digCells: number; tunnelBlocks?: number } {
  const length = total(tunnel);
  let digCells = 0;
  let tunnelBlocks = 0;
  for (let k = dug; k < length; k++) {
    const { dig, shell } = cellsOf(columnAt(tunnel, k)!);
    digCells += dig.length;
    tunnelBlocks += shell.length;
  }
  // Once dug, the remaining work can be repairs anywhere along the route.
  return dug < length ? { digCells, tunnelBlocks } : { digCells };
}

/** A trip starts again at the last column it walked into. */
export async function digShortcut(turnBack: () => string | null): Promise<boolean> {
  const link = endgame().shortcut;
  if (!link) return false;
  // Check the same supply minimum before walking the length of the tunnel.
  if (link.dug < total(link.tunnel) && blocksLeft() < BLOCKS_LEFT) {
    report("I need more blocks before I can extend the tunnel to the stronghold.");
    return false;
  }
  // A new wall at an intersection must leave the old route open.
  sharedPassages.set(link.tunnel, new Set(netherPassageCells(false).map(keyOf)));
  return (await digAlong("shortcut", link.tunnel, turnBack)) === "done";
}

/** Once the frame stands, a walk must never dig through it. */
export async function walkShortcut(out: boolean): Promise<boolean> {
  const link = endgame().shortcut;
  if (!link || (out && !link.whole) || !link.dug || dimensionNow() !== "the_nether") return false;
  if (!out && !(await upFromShortcut())) return false;
  return alongTunnel(link.tunnel, out ? total(link.tunnel) - 5 : 0, true);
}

/** A straight spur off either lane, with the ladder one step from the portal landing. */
function portalDescent(link: Shortcut, gate: Gate): WayPlan | null {
  const candidates: WayPlan[] = [];
  const floor = (p: P3): boolean => solid(up(p, -1)) && !/magma|_fence$/.test(nameAt(up(p, -1)));
  const dry = (p: P3): boolean => !!nameAt(p) && !isLiquid(p) && !/portal|obsidian|bedrock|chest|ladder|fire/.test(nameAt(p));
  const tunnel = new Set<string>();
  const starts: { start: P3; dir: P3 }[] = [];
  for (let k = 0; k < link.dug; k++) {
    const c = columnAt(link.tunnel, k)!;
    for (const p of cellsOf(c).dig) tunnel.add(keyOf(p));
    if (c.chamber || c.stair) continue;
    starts.push({ start: c.at, dir: back(c.side) }, { start: add(c.at, c.side), dir: c.side });
  }
  for (const face of AROUND.filter((d) => d[gate.axis] === 0)) {
    const exit = add(gate.inner, face);
    const foot = add(exit, face);
    if (!floor(foot) || !floor(exit) || ![exit, up(exit), foot, up(foot)].every(isOpenCell)) continue;
    for (const { start, dir } of starts) {
      const distance = (foot.x - start.x) * dir.x + (foot.z - start.z) * dir.z;
      if (distance < 2 || distance > DECK_ROUND || start.y < foot.y + 3 || !sameXZ(add(start, dir, distance), foot)) continue;
      const path = Array.from({ length: distance - 1 }, (_, i) => add(start, dir, i + 1));
      if (path.some((p) => ![p, up(p), up(p, -1), up(p, 2), ...AROUND.flatMap((d) => [add(p, d), up(add(p, d))])].every(dry) || tunnel.has(keyOf(p)))) continue;
      const top = add(start, dir, distance);
      const shaft = { x: foot.x, z: foot.z, top: top.y, bottom: foot.y };
      let clear = true;
      for (let y = foot.y; y <= top.y + 2 && clear; y++) {
        const q = { ...foot, y };
        if (![q, ...AROUND.map((d) => add(q, d))].every((p) => dry(p) && !tunnel.has(keyOf(p)))) clear = false;
      }
      if (clear) candidates.push({ start, path, shaft, exit, done: 0, levels: 0, buried: true });
    }
  }
  return candidates.sort((a, b) => a.path.length - b.path.length)[0] ?? null;
}

/** Check the full height of the loaded destination before spending obsidian.
 * A lower gate in range can take the return crossing even with a new gate above it. */
export async function connectShortcut(stop: () => boolean): Promise<boolean> {
  const link = endgame().shortcut!;
  if (link.way?.open) return descendWay(link.way);
  if (!link.way) {
    const { waitForLand } = await import("../../core/chunks");
    if (!(await waitForLand(2, stop))) return false;
    const room = link.room.inner;
    const target = new Vec3(Math.floor(room.x / 8), room.y, Math.floor(room.z / 8));
    const found = await findStates(target, 1, statesOf(["nether_portal"]), () => !stop());
    if (!found || stop()) return false;
    const closest = found.filter(({ at }) => Math.max(Math.abs(at.x - target.x), Math.abs(at.z - target.z)) <= 16)
      .sort((a, b) => a.at.distanceTo(target) - b.at.distanceTo(target))[0];
    if (!closest) {
      if (!link.surveyed) await noteEndgame({ shortcut: { ...link, surveyed: true } });
      return link.surveyed === true;
    }
    const gate = portalAt(closest.at);
    if (!gate) return false;
    if (gate.inner.equals(v(link.far.inner)) && gate.axis === link.far.axis) return true;
    const way = portalDescent(link, gate);
    if (!way) {
      console.log(`Stronghold tunnel: no dry way down to the existing portal at ${gate.inner}.`);
      return false;
    }
    await noteEndgame({ shortcut: { ...link, far: gate, surveyed: true, way } });
    console.log(`Stronghold tunnel: existing portal at ${gate.inner}, shaft at ${way.shaft.x}, ${way.shaft.z} from ${way.shaft.top} to ${way.shaft.bottom}.`);
  }
  const current = endgame().shortcut!;
  const way = current.way!;
  if (stop() || count("ladder") < way.shaft.top - way.shaft.bottom + 1 - way.levels) return false;
  const keep = (patch: Partial<WayPlan>): Promise<void> => {
    const latest = endgame().shortcut!;
    return noteEndgame({ shortcut: { ...latest, way: { ...latest.way!, ...patch } } });
  };
  report("I'm building a covered ladder down to the stronghold portal.");
  return buildWay(way, keep, () => stop() ? "stopped" : null, current.far);
}

/** Also used after a reconnect, when there may be no trip left to retrace. */
export async function upFromShortcut(): Promise<boolean> {
  const plan = endgame().shortcut?.way;
  if (!plan || dimensionNow() !== "the_nether") return true;
  const { shaft } = plan;
  const p = bot.entity.position;
  if (p.y >= shaft.top - 0.5 || Math.hypot(p.x - shaft.x, p.z - shaft.z) > 5) return true;
  if (sameXZ(p.floored(), shaft)) {
    await outOfShaft(shaft.top, entranceOf(plan));
    return bot.entity.position.y >= shaft.top - 0.5;
  }
  return climbWay(plan);
}
