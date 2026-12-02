// Path: src/skills/endgame/netherTunnels.ts
// Its tunnels in the Nether, the way good players get about there: walled
// in all round, nothing shoots at it and nothing pushes it off an edge.
// The first goes from its base's door to the fortress it found, straight
// out from the door and then along to it, at its base's height: 2 wide and
// 3 high, its floor, walls and roof made whole where the place is open (a
// closed bridge across a cavern) and lava sealed before anything next to it
// is dug. A torch every TORCH_EVERY columns. How far it has dug is kept, so
// each trip goes on from there; what it passes (fortresses, bastions, the
// biomes) is written down.

import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import { bot } from "../../core/body";
import { findStates, statesOf } from "../../core/chunks";
import { isCommandCancelled } from "../../core/commandContext";
import { report } from "../../core/narrator";
import { goTo, knownBlock } from "../../core/primitives";
import { fail, ok, type ActionResult } from "../../core/result";
import type { Axis, P3 } from "./geometry";
import { BASE_VERSION } from "./portalSite";
import { count, dimensionNow, endgame, noteEndgame } from "./state";

/** One straight stretch: its first column's left cell (at its feet), the way it goes, its side (where the second cell is), how many columns, and how much lower each next column is (0, or 1 for stairs down). */
export type Stretch = { from: P3; dir: P3; side: P3; length: number; down?: number };

// It stops this far short of the fortress (its bricks are in reach from there)
const SHORT_OF = 6;
const TORCH_EVERY = 12;
// It looks round for what's there every this many columns
const LOOK_EVERY = 16;
// With fewer blocks than this it goes home for more
const BLOCKS_LEFT = 24;
// How far out its tunnel looking for a fortress goes
const EXPLORE_LENGTH = 150;
const STRONG = ["cobblestone", "cobbled_deepslate", "blackstone", "polished_blackstone", "basalt"];

const add = (a: P3, b: P3, n = 1): P3 => ({ x: a.x + b.x * n, y: a.y + b.y * n, z: a.z + b.z * n });
const v = (p: P3): Vec3 => new Vec3(p.x, p.y, p.z);

/**
 * The tunnel from its base's door (`inner`/`axis`: its portal) to `target`:
 * out of the door straight on to the target's line, then along to it,
 * stopping SHORT_OF it. Pure.
 */
export function tunnelTo(inner: P3, axis: Axis, target: P3): Stretch[] {
  // Its door: 2 wide in the front wall (netherBase), 4 out from the portal
  const out: P3 = axis === "x" ? { x: 0, y: 0, z: 1 } : { x: 1, y: 0, z: 0 };
  const along: P3 = axis === "x" ? { x: 1, y: 0, z: 0 } : { x: 0, y: 0, z: 1 };
  const door = add(inner, out, 4);
  const first = add(door, out, 1);
  const outFar = axis === "x" ? target.z - first.z : target.x - first.x;
  const sideFar = axis === "x" ? target.x - first.x : target.z - first.z;
  const stretches: Stretch[] = [];
  const dir1 = outFar >= 0 ? out : { x: -out.x, y: 0, z: -out.z };
  const len1 = Math.max(1, Math.abs(outFar));
  stretches.push({ from: first, dir: dir1, side: along, length: len1 });
  const turn = add(first, dir1, len1 - 1);
  const dir2 = sideFar >= 0 ? along : { x: -along.x, y: 0, z: -along.z };
  const len2 = Math.abs(sideFar) - SHORT_OF;
  if (len2 > 0) stretches.push({ from: add(turn, dir2, 2), dir: dir2, side: { x: -dir1.x, y: 0, z: -dir1.z }, length: len2 });
  return stretches;
}

/** Column `k` of the whole tunnel: where it is, which way it goes, its side, and whether it's a stair. */
function columnAt(stretches: Stretch[], k: number): { at: P3; dir: P3; side: P3; stair: boolean } | null {
  for (const s of stretches) {
    if (k < s.length) return { at: { ...add(s.from, s.dir, k), y: s.from.y - (s.down ?? 0) * k }, dir: s.dir, side: s.side, stair: (s.down ?? 0) > 0 };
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
function cellsOf(c: { at: P3; side: P3; dir?: P3; stair?: boolean }): { dig: P3[]; shell: P3[] } {
  const dig: P3[] = [];
  const shell: P3[] = [];
  const high = c.stair ? 3 : 2;
  // A step down over open air: its floor and walls are a block lower than
  // the step behind's and diagonal to them, with nothing to put them
  // against; a block under the step behind's comes first, for each
  if (c.stair && c.dir) for (const w of [-1, 0, 1, 2]) shell.push(add(add(add(c.at, c.dir, -1), c.side, w), { x: 0, y: -1, z: 0 }));
  for (const w of [0, 1]) {
    const cell = add(c.at, c.side, w);
    for (let dy = 0; dy <= high; dy++) dig.push(add(cell, { x: 0, y: dy, z: 0 }));
    shell.push(add(cell, { x: 0, y: -1, z: 0 }), add(cell, { x: 0, y: high + 1, z: 0 }));
  }
  // Its walls, on a block of their own (over open air one needs something under it)
  for (let dy = -1; dy <= high; dy++) shell.push(add(add(c.at, c.side, -1), { x: 0, y: dy, z: 0 }), add(add(c.at, c.side, 2), { x: 0, y: dy, z: 0 }));
  // (from the bottom up: each block on the one under it)
  return { dig, shell: shell.sort((a, b) => a.y - b.y) };
}

/** Which of its tunnels: to the fortress, the sleeve into it, or out looking for one. */
type Which = "fortress" | "sleeve" | "explore";
type Progress = { dug: number; whole?: boolean };
const progressOf = (which: Which): Progress | undefined => {
  const e = endgame();
  return which === "fortress" ? e.netherTunnel : which === "sleeve" ? e.netherSleeve : e.netherExplore;
};
const keep = (which: Which, p: Progress): Promise<void> =>
  noteEndgame(which === "fortress" ? { netherTunnel: p } : which === "sleeve" ? { netherSleeve: { ...endgame().netherSleeve!, ...p } } : { netherExplore: p });
const TITLE: Record<Which, string> = { fortress: "tunnel to the fortress", sleeve: "way into the fortress", explore: "tunnel out looking for a fortress" };

/**
 * Digs on along one of its tunnels till it's done, it comes to a
 * fortress's bricks, `turnBack()` says, or it runs out of blocks or
 * pickaxes. "done", or where the bricks are, else null.
 */
async function digAlong(which: Which, stretches: Stretch[], turnBack: () => string | null, looking: (k: number) => Promise<boolean> = async () => false, opening: P3[] = []): Promise<"done" | P3 | null> {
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
    // What's open behind where it got to first: steps dug over open air
    // without their floor can't be walked down
    const gaps = await fillShells(stretches, Math.max(0, k - FILL_BACK), k);
    if (gaps === null) return null;
    if (gaps > 0) console.log(`Nether tunnel: ${gaps} gaps behind where I got to; going on.`);
    await goTo(new pf.goals.GoalBlock(start.at.x, start.at.y, start.at.z));
  }
  report(k === 0 ? `I'm starting my ${TITLE[which]}.` : `On with my ${TITLE[which]} (${k} of ${length} blocks dug).`);
  for (; k < length; k++) {
    if (isCommandCancelled() || dimensionNow() !== "the_nether") return null;
    if (turnBack()) return null;
    if (blocksLeft() < BLOCKS_LEFT) {
      report(`I'm out of blocks for my ${TITLE[which]}; more next time.`);
      return null;
    }
    const col = columnAt(stretches, k)!;
    const cells = cellsOf(col);
    // (its way out at the end, into the fortress: dug, never walled)
    const dig = [...cells.dig, ...(k === length - 1 ? opening : [])];
    const shell = cells.shell.filter((p) => !isOpening(p));
    // Lava (or water) in or round it sealed first: nothing next to it is dug
    for (const p of [...dig, ...shell]) if (isLiquid(p)) await place(p);
    for (const p of dig) {
      if (isOpenCell(p)) continue;
      // A fortress's bricks: it's there (they're the fortress's, never dug)
      if (/nether_brick/.test(nameAt(p))) {
        await keep(which, { dug: length, whole: false });
        return p;
      }
      let broken = await breakBlockAtResult(p.x, p.y, p.z);
      if (!broken.ok && /lava|water|liquid/.test(broken.detail ?? "")) {
        await sealAround(p);
        broken = await breakBlockAtResult(p.x, p.y, p.z);
      }
      if (!broken.ok && !isOpenCell(p)) {
        console.log(`Nether tunnel: column ${k} left as it is (${broken.detail ?? broken.reason}); it ends here for now.`);
        return null;
      }
    }
    // Its floor, walls and roof made whole where the place is open
    for (const p of shell) if (!solid(p)) await place(p);
    if (k % TORCH_EVERY === 0 && count("torch") > 0) {
      const t = add(col.at, col.side, 1);
      if (isOpenCell(t)) await placeBlockResult("torch", t.x, t.y, t.z);
    }
    // On into it
    await goTo(new pf.goals.GoalBlock(col.at.x, col.at.y, col.at.z));
    await keep(which, { dug: k + 1, whole: false });
    if (k % LOOK_EVERY === 0) {
      await lookRound();
      if (await looking(k)) return null;
    }
  }
  report(`My ${TITLE[which]} is dug.`);
  return (await makeWhole(which, stretches, length)) ? "done" : null;
}

/** Along one of its tunnels once more: any gap in its floor, walls or roof filled. True once there's none left. */
async function makeWhole(which: Which, stretches: Stretch[], length: number): Promise<boolean> {
  const gaps = await fillShells(stretches, 0, length);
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
async function fillShells(stretches: Stretch[], from: number, to: number): Promise<number | null> {
  const { placeBlockResult } = await import("../../actions/blockPlacing");
  let gaps = 0;
  for (let k = from; k < to; k++) {
    if (isCommandCancelled() || dimensionNow() !== "the_nether") return null;
    const col = columnAt(stretches, k)!;
    const open = cellsOf(col).shell.filter((p) => !solid(p));
    if (open.length === 0) continue;
    const stand = columnAt(stretches, Math.max(0, k - 1))!.at;
    await goTo(new pf.goals.GoalBlock(stand.x, stand.y, stand.z));
    for (const p of open) {
      const b = block();
      if (b === null || !(await placeBlockResult(b, p.x, p.y, p.z)).ok) gaps++;
    }
  }
  return gaps;
}

/** Its tunnel to the fortress, then the sleeve into it; true once the way in is open. */
export async function digTunnel(turnBack: () => string | null): Promise<boolean> {
  const e = endgame();
  if (dimensionNow() !== "the_nether" || !e.netherPortal || !e.netherAxis || !e.fortress) return false;
  const stretches = tunnelTo(e.netherPortal, e.netherAxis, e.fortress);
  const toFortress = await digAlong("fortress", stretches, turnBack);
  if (toFortress === null) return false;
  if (toFortress !== "done") {
    report("My tunnel has come to the fortress.");
    await noteEndgame({ netherSleeve: { stretches: [], dug: 0, whole: true, open: true } });
    return true;
  }
  return digSleeve(stretches, turnBack);
}

/**
 * The sleeve into the fortress, from its tunnel's end: on the way the
 * tunnel went, stairs down to the level of the fortress's nearest bricks,
 * then on to them. Worked out once, the first time, and kept.
 */
async function digSleeve(tunnel: Stretch[], turnBack: () => string | null): Promise<boolean> {
  let plan = endgame().netherSleeve;
  if (plan?.open) return true;
  if (!plan) {
    const last = columnAt(tunnel, total(tunnel) - 1)!;
    const { bricksNear } = await import("./netherTrip");
    const bricks = await bricksNear(new Vec3(last.at.x, last.at.y, last.at.z), 3);
    const to = bricks?.[0];
    if (!to) {
      console.log("Nether tunnel: no bricks of the fortress near my tunnel's end; the sleeve waits.");
      return false;
    }
    // Down to where it walks on the fortress (one over its bricks), the way
    // the tunnel goes; where the fortress is nearer than the way down is
    // long, the stairs start further back in the tunnel, so they end by it
    const steps = Math.max(0, last.at.y - (to.y + 1));
    const run = (to.x - last.at.x) * last.dir.x + (to.z - last.at.z) * last.dir.z;
    const back = Math.max(0, steps - Math.max(0, run));
    const stretches: Stretch[] = [];
    if (steps > 0) stretches.push({ from: { ...add(last.at, last.dir, 1 - back), y: last.at.y - 1 }, dir: last.dir, side: last.side, length: steps, down: 1 });
    const flat = Math.max(0, run - (steps - back));
    if (flat > 0 || steps === 0) stretches.push({ from: { ...add(last.at, last.dir, steps - back + 1), y: last.at.y - steps }, dir: last.dir, side: last.side, length: Math.max(1, flat) });
    // Its way out, in its last column's wall on the fortress's side
    const end = columnAt(stretches, total(stretches) - 1)!;
    const toward = (to.x - end.at.x) * end.side.x + (to.z - end.at.z) * end.side.z;
    const wall = add(end.at, end.side, toward > 0 ? 2 : -1);
    const opening = [wall, { ...wall, y: wall.y + 1 }];
    await noteEndgame({ netherSleeve: { stretches, dug: 0, opening } });
    console.log(`Nether tunnel: the way into the fortress: ${steps} steps down${back > 0 ? ` (from ${back} back in the tunnel)` : ""}, then ${flat} on, out by ${wall.x}, ${wall.y}, ${wall.z} to its bricks at ${to}.`);
    plan = endgame().netherSleeve!;
  }
  const into = await digAlong("sleeve", plan.stretches as Stretch[], turnBack, async () => false, (plan.opening ?? []) as P3[]);
  if (into === null) return false;
  await noteEndgame({ netherSleeve: { ...endgame().netherSleeve!, open: true } });
  report("My way into the fortress is open.");
  return true;
}

/**
 * Out from its base looking for a fortress: straight on out of its front
 * door, looking round every LOOK_EVERY blocks; the first one it sees is
 * written down, and the tunnel stops there. True when it found one.
 */
export async function exploreForFortress(turnBack: () => string | null): Promise<boolean> {
  const e = endgame();
  if (dimensionNow() !== "the_nether" || !e.netherPortal || !e.netherAxis) return false;
  if (e.fortress) return true;
  const out: P3 = e.netherAxis === "x" ? { x: 0, y: 0, z: 1 } : { x: 1, y: 0, z: 0 };
  const along: P3 = e.netherAxis === "x" ? { x: 1, y: 0, z: 0 } : { x: 0, y: 0, z: 1 };
  const stretches: Stretch[] = [{ from: add(e.netherPortal, out, 5), dir: out, side: along, length: EXPLORE_LENGTH }];
  const { bricksNear } = await import("./netherTrip");
  const seen = async (): Promise<boolean> => {
    const at = (await bricksNear(bot.entity.position, 4))?.[0];
    if (!at) return false;
    await noteEndgame({ fortress: { x: at.x, y: at.y, z: at.z } });
    report(`Found a Nether fortress at ${at.x}, ${at.y}, ${at.z}!`);
    return true;
  };
  const went = await digAlong("explore", stretches, turnBack, seen);
  if (went !== null && went !== "done") {
    await noteEndgame({ fortress: { x: went.x, y: went.y, z: went.z } });
    report(`Found a Nether fortress at ${went.x}, ${went.y}, ${went.z}!`);
  }
  return Boolean(endgame().fortress);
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
  return !e.netherSleeve?.open;
}

/** A trip of its own to dig on at its tunnel. */
export async function tunnelTrip(): Promise<ActionResult> {
  const { netherTrip } = await import("./netherTrip");
  const went = await netherTrip((turnBack) => digTunnel(turnBack));
  return went.ok ? ok() : went.reason === "partial" ? fail("partial", "my tunnel isn't finished yet") : went;
}
