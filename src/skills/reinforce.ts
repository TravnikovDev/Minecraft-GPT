// Path: src/skills/reinforce.ts
// A stone shelter, like a player: smooth stone only, made in the background
// with the coal it can spare (skills/workshop), a few blocks each time it
// does its chores at home, and the stone_shelter milestone for the rest. Its
// shelter is dug into the ground, so its walls, roof and floor are whatever
// was there: dirt, grass, sand, gravel, snow, planks it patched with. A
// creeper blows those out (blast resistance under 1; stone is 6). Each weak
// block of the shell is broken and smelted stone put in its place, one at a
// time, by day, never leaving a hole.

import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import { bot } from "../core/body";
import { goTo, knownBlock } from "../core/primitives";
import { fail, ok, describeFailure, type ActionResult } from "../core/result";
import { isCommandCancelled } from "../core/commandContext";
import { chatter, report } from "../core/narrator";
import { shelterLayout } from "../actions/building";

// Stone's blast resistance: anything under it is weak
const STRONG = 6;
// Blocks it changes in one go (a long job is done over a few visits)
const PER_RUN = 48;
// Falling blocks: one over a cell it breaks drops into it
const FALLING = new Set(["sand", "red_sand", "gravel", "suspicious_sand", "suspicious_gravel"]);

type P3 = { x: number; y: number; z: number };
/** A shell cell as the check sees it (null: not loaded). */
export type ShellCell = { name: string; solid: boolean; resistance: number } | null;

/**
 * The shell cells to reinforce: solid blocks weaker than stone. Open cells
 * are the shelter's patching job, not this one. Pure over `look`.
 */
export function weakCells(shell: P3[], look: (p: P3) => ShellCell): P3[] {
  return shell.filter((p) => {
    const c = look(p);
    return c !== null && c.solid && c.resistance < STRONG && c.name !== "bedrock";
  });
}

/** The live view of a shell cell. */
function shellCellAt(p: P3): ShellCell {
  const b = knownBlock(new Vec3(p.x, p.y, p.z));
  if (!b) return null;
  const resistance = Number((bot.registry.blocksByName[b.name] as { resistance?: number } | undefined)?.resistance ?? 0);
  // Its doors and the like aren't part of this: only full blocks
  return { name: b.name, solid: b.boundingBox === "block" && !b.name.endsWith("_door"), resistance };
}

/** All that's made of stone: its shell, and its walls' tops over its doors. */
function toReinforce(): P3[] | null {
  const home = shelterLayout();
  return home && [...home.shell, ...home.overDoors];
}

/**
 * Its shelter's weak cells now. One under sand or gravel isn't one: breaking
 * it drops that into its room, so it stays as it is (its sandstone roof under
 * the desert's sand was counted, and its walls' turn failed every day).
 */
export function shelterWeakCells(): P3[] {
  return weakCells(toReinforce() ?? [], shellCellAt).filter((p) => !FALLING.has(knownBlock(new Vec3(p.x, p.y + 1, p.z))?.name ?? ""));
}

/** True when all of that is loaded (in sight): only then does "nothing weak" mean it. */
export function shelterSeen(): boolean {
  return toReinforce()?.every((p) => shellCellAt(p) !== null) ?? false;
}

const count = (name: string): number => bot.inventory.items().filter((i) => i.name === name).reduce((n, i) => n + i.count, 0);

// What it builds with (owner: smooth stone only, never a mix with stone or cobblestone)
const BUILD_WITH = "smooth_stone";

/**
 * Smooth stone it can use up here: on it, and in its chests worth going to
 * for it. Not what lies down its mine (nothing ordinary is fetched from
 * there): counted as had, none was made and none could be taken, and its
 * walls' turn failed every day.
 */
export async function smoothStoneAtHand(): Promise<number> {
  const { storedInReach } = await import("../actions/storage");
  return count(BUILD_WITH) + storedInReach(BUILD_WITH);
}

/**
 * Smooth stone for `n` cells, carried or from its chests: never smelted on
 * the spot (it stood at the furnace for minutes, and dusk ended it each
 * time); the workshop makes it in the background.
 */
async function getSmoothStone(n: number): Promise<void> {
  if (count(BUILD_WITH) >= n) return;
  const { storedInReach, takeItems } = await import("../actions/storage");
  if (storedInReach(BUILD_WITH) > 0) await takeItems([{ name: BUILD_WITH, count: n - count(BUILD_WITH) }], true);
}

// A cell that couldn't be changed is left this long, so the ones after it get their turn
const LEAVE_MS = 30 * 60_000;
const couldNot = new Map<string, number>();
const cellId = (p: P3): string => `${p.x},${p.y},${p.z}`;

/** The first `n` of these cells that didn't fail lately (`failedAt`: when each did). Pure. */
export function nextCells(cells: P3[], n: number, failedAt: (id: string) => number | undefined, now: number): P3[] {
  return cells.filter((p) => now - (failedAt(cellId(p)) ?? -Infinity) >= LEAVE_MS).slice(0, n);
}

// Blocks it changes at each of its chores at home
const AT_CHORES = 8;

/** A few of its shelter's weak blocks changed, with the smooth stone it has (none: nothing to do yet). */
export async function reinforceALittle(): Promise<void> {
  const { workingTime } = await import("../core/daylight");
  const { storedInReach } = await import("../actions/storage");
  if (!workingTime() || count(BUILD_WITH) + storedInReach(BUILD_WITH) === 0 || shelterWeakCells().length === 0) return;
  const result = await reinforceShelter(true, AT_CHORES);
  if (!result.ok && result.reason !== "not_found") console.log(`Home: reinforcing stopped (${describeFailure(result)}).`);
}

/**
 * Reinforces its shelter: each weak block of its walls, roof, floor and
 * stairs broken and stone put in its place, `most` at a time. Not once a
 * mob has attacked it tonight (`byDay` false: a wall is open for a moment).
 */
export async function reinforceShelter(byDay: boolean, most = PER_RUN): Promise<ActionResult> {
  const cells = shelterWeakCells();
  if (cells.length === 0) return ok();
  if (!byDay) return fail("refused", "the shelter's walls are changed by day");
  const next = nextCells(cells, most, (id) => couldNot.get(id), Date.now());
  if (next.length === 0) return fail("not_found", `${cells.length} weak block${cells.length === 1 ? "" : "s"} of my shelter I couldn't change`);
  await getSmoothStone(next.length);
  // As many cells as it has smooth stone for (a short batch now, more next time)
  const batch = next.slice(0, count(BUILD_WITH));
  if (batch.length === 0) return fail("missing_items", "no smooth stone to reinforce my shelter with");
  report(`Reinforcing my shelter: ${batch.length} weak block${batch.length === 1 ? "" : "s"} of dirt and the like to change for smooth stone.`);
  const { breakBlock } = await import("../core/primitives");
  const { placeBlockResult } = await import("../actions/blockPlacing");
  let done = 0;
  for (const p of batch) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    if (count(BUILD_WITH) === 0) break;
    const at = new Vec3(p.x, p.y, p.z);
    couldNot.set(cellId(p), Date.now()); // until it's done
    // Sand or gravel over it would drop in: left as it is
    const old = knownBlock(at)?.name ?? "";
    if (FALLING.has(knownBlock(at.offset(0, 1, 0))?.name ?? "")) continue;
    if (!(await goTo(new pf.goals.GoalNear(p.x, p.y, p.z, 3))).ok) continue;
    const broken = await breakBlock(at, { allowWithoutHarvest: true });
    if (!broken.ok) continue;
    const placed = await placeBlockResult(BUILD_WITH, p.x, p.y, p.z, "side");
    if (placed.ok) {
      done++;
      couldNot.delete(cellId(p));
      continue;
    }
    console.log(`Reinforcing: couldn't put smooth stone at ${at}: ${describeFailure(placed)}; putting the ${old} back.`);
    // Never a hole: what was there back (it's just been picked up), else any filler it has
    const back = [old, "dirt", "cobblestone", "stone"].find((n) => n && count(n) > 0);
    if (back && (await placeBlockResult(back, p.x, p.y, p.z, "side")).ok) continue;
    console.log(`Reinforcing: the hole at ${at} stays open (nothing to fill it with); the shelter's patching mends it.`);
  }
  // Anything it broke and couldn't fill is the shelter's patching job (night: it mends it)
  const { pickupNearbyItems } = await import("../actions/pickup");
  await pickupNearbyItems(bot, 6);
  if (done > 0) chatter(`Reinforced ${done} block${done === 1 ? "" : "s"} of my shelter with smooth stone.`, "reinforce");
  // Out of smooth stone with weak cells left: done for now (more is made in the background)
  if (count(BUILD_WITH) === 0) return ok();
  const left = shelterWeakCells().length;
  return left === 0 ? ok() : fail("not_found", `${left} weak block${left === 1 ? "" : "s"} of my shelter left to reinforce`);
}
