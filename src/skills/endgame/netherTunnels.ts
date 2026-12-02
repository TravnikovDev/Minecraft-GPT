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

/** One straight stretch: its first column's left cell (at its feet), the way it goes, its side (where the second cell is), and how many columns. */
export type Stretch = { from: P3; dir: P3; side: P3; length: number };

// It stops this far short of the fortress (its bricks are in reach from there)
const SHORT_OF = 6;
const TORCH_EVERY = 12;
// It looks round for what's there every this many columns
const LOOK_EVERY = 16;
// With fewer blocks than this it goes home for more
const BLOCKS_LEFT = 24;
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

/** Column `k` of the whole tunnel: where it is, which way it goes and its side. */
function columnAt(stretches: Stretch[], k: number): { at: P3; dir: P3; side: P3 } | null {
  for (const s of stretches) {
    if (k < s.length) return { at: add(s.from, s.dir, k), dir: s.dir, side: s.side };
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

/** What a column is: the cells dug (2 wide, 3 high), and its floor, walls and roof. */
function cellsOf(c: { at: P3; side: P3 }): { dig: P3[]; shell: P3[] } {
  const dig: P3[] = [];
  const shell: P3[] = [];
  for (const w of [0, 1]) {
    const cell = add(c.at, c.side, w);
    for (let dy = 0; dy <= 2; dy++) dig.push(add(cell, { x: 0, y: dy, z: 0 }));
    shell.push(add(cell, { x: 0, y: -1, z: 0 }), add(cell, { x: 0, y: 3, z: 0 }));
  }
  // Its walls, on a block of their own (over open air one needs something under it)
  for (let dy = -1; dy <= 2; dy++) shell.push(add(add(c.at, c.side, -1), { x: 0, y: dy, z: 0 }), add(add(c.at, c.side, 2), { x: 0, y: dy, z: 0 }));
  // (from the bottom up: each block on the one under it)
  return { dig, shell: shell.sort((a, b) => a.y - b.y) };
}

/**
 * Digs on along its tunnel to the fortress till it's there, `turnBack()`
 * says, or it runs out of blocks or pickaxes. True when it's there.
 */
export async function digTunnel(turnBack: () => string | null): Promise<boolean> {
  const e = endgame();
  if (dimensionNow() !== "the_nether" || !e.netherPortal || !e.netherAxis || !e.fortress) return false;
  const stretches = tunnelTo(e.netherPortal, e.netherAxis, e.fortress);
  const length = total(stretches);
  let k = e.netherTunnel?.dug ?? 0;
  if (k >= length) return e.netherTunnel?.whole ? true : await makeWhole(stretches, length);
  const { placeBlockResult } = await import("../../actions/blockPlacing");
  const { breakBlockAtResult } = await import("../../actions/blockBreaking");
  const { tossStack } = await import("../../core/primitives");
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
  if (k > 0 && start) await goTo(new pf.goals.GoalBlock(start.at.x, start.at.y, start.at.z));
  report(k === 0 ? "I'm starting my tunnel to the fortress." : `On with my tunnel to the fortress (${k} of ${length} blocks dug).`);
  for (; k < length; k++) {
    if (isCommandCancelled() || dimensionNow() !== "the_nether") return false;
    const why = turnBack();
    if (why) return false;
    if (blocksLeft() < BLOCKS_LEFT) {
      report("I'm out of blocks for my tunnel; more next time.");
      return false;
    }
    const col = columnAt(stretches, k)!;
    const { dig, shell } = cellsOf(col);
    // Lava (or water) in or round it sealed first: nothing next to it is dug
    for (const p of [...dig, ...shell]) if (isLiquid(p)) await place(p);
    for (const p of dig) {
      if (isOpenCell(p)) continue;
      if (/nether_brick/.test(nameAt(p))) {
        await noteEndgame({ netherTunnel: { dug: length, whole: false } });
        report("My tunnel has come to the fortress.");
        return true;
      }
      let broken = await breakBlockAtResult(p.x, p.y, p.z);
      if (!broken.ok && /lava|water|liquid/.test(broken.detail ?? "")) {
        await sealAround(p);
        broken = await breakBlockAtResult(p.x, p.y, p.z);
      }
      if (!broken.ok && !isOpenCell(p)) {
        console.log(`Nether tunnel: column ${k} left as it is (${broken.detail ?? broken.reason}); it ends here for now.`);
        return false;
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
    await noteEndgame({ netherTunnel: { dug: k + 1, whole: false } });
    if (k % LOOK_EVERY === 0) await lookRound();
    for (const item of bot.inventory.items().filter((i) => /^(netherrack|soul_sand|soul_soil|gravel)$/.test(i.name))) await tossStack(item, item.count);
  }
  report("My tunnel to the fortress is finished.");
  return makeWhole(stretches, length);
}

/** Along its tunnel once more: any gap in its floor, walls or roof filled. True once there's none left. */
async function makeWhole(stretches: Stretch[], length: number): Promise<boolean> {
  const { placeBlockResult } = await import("../../actions/blockPlacing");
  let gaps = 0;
  for (let k = 0; k < length; k++) {
    if (isCommandCancelled() || dimensionNow() !== "the_nether") return false;
    const col = columnAt(stretches, k)!;
    const open = cellsOf(col).shell.filter((p) => !solid(p));
    if (open.length === 0) continue;
    await goTo(new pf.goals.GoalBlock(col.at.x, col.at.y, col.at.z));
    for (const p of open) {
      const b = block();
      if (b === null || !(await placeBlockResult(b, p.x, p.y, p.z)).ok) gaps++;
    }
  }
  await noteEndgame({ netherTunnel: { dug: length, whole: gaps === 0 } });
  if (gaps > 0) console.log(`Nether tunnel: ${gaps} gaps in its walls left; next time.`);
  return gaps === 0;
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

/** True while its tunnel to the fortress isn't finished (its base is). */
export function tunnelDue(): boolean {
  const e = endgame();
  if (!e.netherPortal || !e.netherAxis || !e.fortress || (e.netherBaseVersion ?? 0) < BASE_VERSION || dimensionNow() !== "overworld") return false;
  return (e.netherTunnel?.dug ?? 0) < total(tunnelTo(e.netherPortal, e.netherAxis, e.fortress)) || !e.netherTunnel?.whole;
}

/** A trip of its own to dig on at its tunnel. */
export async function tunnelTrip(): Promise<ActionResult> {
  const { netherTrip } = await import("./netherTrip");
  const went = await netherTrip((turnBack) => digTunnel(turnBack));
  return went.ok ? ok() : went.reason === "partial" ? fail("partial", "my tunnel isn't finished yet") : went;
}
