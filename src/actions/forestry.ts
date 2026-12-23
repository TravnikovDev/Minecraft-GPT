// Path: src/actions/forestry.ts
// Cutting trees like a player who keeps wood growing: fell the whole trunk (a
// floating top keeps its leaves forever, so no saplings would ever drop), and
// pick up the saplings its leaves drop. They're planted near its home
// (skills/grove), not where the trees stood.
//
// The tree shape logic is pure (works on any blockAt) so it can be tested.

import { Vec3 } from "vec3";
import type { Block } from "prismarine-block";
import type { Entity } from "prismarine-entity";
import { bot } from "../core/body";
import { overGround } from "../core/overGround";
import { breakBlock } from "../core/primitives";
import { protectedBy } from "../core/movements";
import { isCommandCancelled } from "../core/commandContext";
import { holdPosition } from "../managers/stuckWatch";
import { collectDrops, saplingsWanted } from "./pickup";
import { placeBlock } from "./blockPlacing";
import { getMemory } from "../managers/persistenceManager";

type BlockAt = (pos: Vec3) => Block | null;

const MAX_TRUNK = 64; // logs in one tree (a giant jungle tree has many)
const TRUNK_RADIUS = 6; // how far a trunk spreads sideways (acacia, branches)
export const SOIL = new Set(["dirt", "grass_block", "podzol", "coarse_dirt", "rooted_dirt", "mud", "moss_block", "muddy_mangrove_roots"]);

/** A sapling that grows on its own (dark and pale oak only grow from four in a square). Pure. */
export const isPlantable = (name: string): boolean => /^[a-z_]+_sapling$/.test(name) && !/^(dark|pale)_oak_/.test(name);

/**
 * The whole trunk the log belongs to: every log of the same kind connected
 * to it (diagonally too, for acacia and branches), bottom to top.
 */
export function findTrunk(start: Block, blockAt: BlockAt): Block[] {
  const trunk: Block[] = [];
  const seen = new Set<string>();
  const queue: Vec3[] = [start.position];
  while (queue.length > 0 && trunk.length < MAX_TRUNK) {
    const pos = queue.shift()!;
    const k = pos.toString();
    if (seen.has(k)) continue;
    seen.add(k);
    const block = blockAt(pos);
    if (!block || block.name !== start.name) continue;
    if (Math.abs(pos.x - start.position.x) > TRUNK_RADIUS || Math.abs(pos.z - start.position.z) > TRUNK_RADIUS) continue;
    trunk.push(block);
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++) if (dx || dy || dz) queue.push(pos.offset(dx, dy, dz));
  }
  return trunk.sort((a, b) => a.position.y - b.position.y);
}

// Whose kept cells are only ground no walk may dig, with nothing built in them
const KEPT_GROUND = /^(shelter|mine)/;
const builtThere = (p: { x: number; y: number; z: number }): boolean => {
  const by = protectedBy(p);
  return by !== null && !KEPT_GROUND.test(by);
};

/**
 * A real tree has leaves around its top. Logs without any are part of
 * something built (a log cabin, a fence of logs) and are never cut.
 */
export function isNaturalTree(trunk: Block[], blockAt: BlockAt): boolean {
  if (trunk.length === 0) return false;
  // Never one of its own (its houses, its shelter): a house's log pillars,
  // with the leaves of its design round them, were cut down as a jungle tree
  // (the ground kept over its shelter and its mine's stairs is no building:
  // a tree rooted there is a tree, and it shades its own door)
  if (trunk.some((l) => builtThere(l.position))) return false;
  const top = trunk[trunk.length - 1].position;
  for (let dx = -2; dx <= 2; dx++)
    for (let dy = -1; dy <= 2; dy++)
      for (let dz = -2; dz <= 2; dz++) {
        if (blockAt(top.offset(dx, dy, dz))?.name.endsWith("_leaves")) return true;
      }
  return false;
}

/** Sugar cane has no collision box, but removing its bottom block kills the whole plant. */
export const saplingSpace = (block: Block | null): boolean => block?.boundingBox === "empty" && block.name !== "sugar_cane";

/** Plants a sapling: the spot must be free (grass goes) and there must be soil under it. */
export async function plantAt(spot: Vec3, sapling: string): Promise<boolean> {
  const here = bot.blockAt(spot);
  const soil = bot.blockAt(spot.offset(0, -1, 0));
  if (!soil || !SOIL.has(soil.name)) return false;
  if (!here || !saplingSpace(here)) return false;
  if (!/air$/.test(here.name) && !(await breakBlock(spot, { allowWithoutHarvest: true })).ok) return false;
  return placeBlock(sapling, spot.x, spot.y, spot.z, "bottom");
}

/** Saplings it carries, matching kind first (a stump grows back what it was, if it can). */
function saplingsCarried(prefer: string): { name: string; count: number }[] {
  const all = bot.inventory
    .items()
    .filter((i) => i.name.endsWith("_sapling") || i.name === "mangrove_propagule")
    .map((i) => ({ name: i.name, count: i.count }));
  const merged = new Map<string, number>();
  for (const s of all) merged.set(s.name, (merged.get(s.name) ?? 0) + s.count);
  return [...merged.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => (a.name === prefer ? -1 : b.name === prefer ? 1 : b.count - a.count));
}

/**
 * True while it lives on its own and its first day isn't done (shelter,
 * tools, furniture, food, bed): replanting waits until then. Owner: it spent
 * the first day regrowing trees instead of getting ready for the night; it's
 * the lowest of chores.
 */
export function firstDayUnderway(): boolean {
  const memory = getMemory();
  const living = memory.autonomy?.on ?? process.env["AUTONOMY"] === "on";
  return living && !memory.milestones?.["tier1"];
}

/** What was planted, in words ("3 oak saplings and 1 birch sapling"). */
export const describePlanted = (planted: Map<string, number>): string =>
  [...planted].map(([name, n]) => `${n} ${name.replace(/_/g, " ")}${n === 1 ? "" : "s"}`).join(", ");

// --- Saplings from the trees it cut --------------------------------------------------

// Most leaves fall within a minute once the trunk is gone, and what they drop
// lies there for 5 minutes: it's picked up before it leaves
const LEAVES_FALL_MS = 60_000;
const SAPLINGS_WITHIN = 32;

/**
 * Picks up the saplings round the trees it just cut, as many as it has a use
 * for (core/stockLimits). `lastCutAt`: when the last one was; `wait`: until
 * its leaves have fallen too.
 */
export async function pickUpSaplings(lastCutAt: number, wait: boolean): Promise<void> {
  const other = (e: Entity): boolean => !/_sapling$|_propagule$/.test((e as Entity & { getDroppedItem?: () => { name: string } | null }).getDroppedItem?.()?.name ?? "");
  const pickUp = (): Promise<number> => overGround(() => collectDrops(SAPLINGS_WITHIN, { leave: other, makeSpace: false }));
  if (saplingsWanted() === 0) return;
  let got = await pickUp();
  if (wait && saplingsWanted() > 0) {
    while (!isCommandCancelled() && Date.now() - lastCutAt < LEAVES_FALL_MS) {
      holdPosition();
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (!isCommandCancelled()) got += await pickUp();
  }
  if (got > 0) console.log(`Picked up ${got} stack(s) of saplings from the trees I cut.`);
}

// --- Planting on request ------------------------------------------------------------

/** Free soil around a point, two blocks apart so the trees have room. */
function plantingGround(center: Vec3, max: number): Vec3[] {
  const spots: Vec3[] = [];
  for (let r = 1; r <= 5 && spots.length < max; r++)
    for (let dx = -r; dx <= r; dx++)
      for (let dz = -r; dz <= r; dz++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r || spots.length >= max) continue;
        for (let dy = -2; dy <= 2; dy++) {
          const p = center.offset(dx, dy, dz);
          const ok =
            SOIL.has(bot.blockAt(p.offset(0, -1, 0))?.name ?? "") &&
            saplingSpace(bot.blockAt(p)) &&
            bot.blockAt(p.offset(0, 1, 0))?.boundingBox === "empty";
          if (ok && spots.every((s) => Math.max(Math.abs(s.x - p.x), Math.abs(s.z - p.z)) >= 2)) {
            spots.push(p);
            break;
          }
        }
      }
  return spots;
}

/** Plants saplings it carries on free ground around `center`. Returns what it planted, by kind. */
export async function plantSaplings(center: Vec3, kind: string | null, max: number): Promise<Map<string, number>> {
  const planted = new Map<string, number>();
  let count = 0;
  for (const spot of plantingGround(center, max)) {
    const sapling = saplingsCarried(kind ?? "").find((c) => wantedSapling(c.name, kind) && !/^(dark|pale)_oak_/.test(c.name));
    if (!sapling || count >= max) break;
    if (!(await plantAt(spot, sapling.name))) continue;
    count++;
    planted.set(sapling.name, (planted.get(sapling.name) ?? 0) + 1);
  }
  return planted;
}

/** True for a sapling of the kind asked for ("oak" too; null: any). */
export const wantedSapling = (name: string, kind: string | null): boolean => !kind || name === kind || name.startsWith(kind.replace(/_sapling$/, ""));
