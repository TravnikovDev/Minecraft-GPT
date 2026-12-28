// Path: src/skills/endgame/portalSite.ts
// Where its Nether portal goes, and the safe spot round its other side.
// In the overworld: PORTAL_FROM_HOME blocks from its shelter (near enough
// for quick trips, far enough that what comes through doesn't land at its
// door), on level open ground off its fields, houses, cliffs and everything
// it keeps, with a cobblestone floor of 4 by 5 under it. In the Nether: a
// small base round its portal (netherBase): a room dug into the rock where
// there's rock, a platform built out where it's open, walls, a roof against
// fireballs and a door, of strong blocks only (never netherrack: fire burns
// on it for good), with a chest, a crafting table and light.

import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import { bot } from "../../core/body";
import { breathe } from "../../core/chunks";
import { byACliff } from "../../core/cliffs";
import { catalog } from "../../core/catalog";
import { isCommandCancelled } from "../../core/commandContext";
import { forbiddenAt } from "../../core/forbidden";
import { nearMonument } from "../../core/monuments";
import { isProtected, protectCells, setWalkingSurface } from "../../core/movements";
import { isUpTop } from "../../core/overGround";
import { pathing } from "../../core/plugins";
import { breakBlock, goTo, knownBlock, placeBlockAt, withinReach } from "../../core/primitives";
import { ActionError, fail, ok, type ActionResult } from "../../core/result";
import { isOwnScaffold } from "../../core/scaffold";
import { nearMyHouses } from "../../building/myHouse";
import { getPlaces } from "../../managers/persistenceManager";
import { onARoad } from "../roads";
import { portalFrame, type Axis, type P3 } from "./geometry";
import { count, dimensionNow, endgame, noteEndgame, type Gate } from "./state";

/** How far from its shelter its portal stands. */
export const PORTAL_FROM_HOME = { least: 10, most: 30 };
const OFF_HOUSES = 3;
const OFF_FIELDS = 2;
// Blocks it builds with in the Nether: strong ones only, the biome's own first
const STRONG = ["cobblestone", "cobbled_deepslate", "blackstone", "polished_blackstone", "basalt", "polished_basalt"];
export const strongStone = (name: string): boolean => name === "obsidian" || STRONG.includes(name);
const BIOME_FIRST: Record<string, string[]> = { basalt_deltas: ["blackstone", "polished_blackstone", "basalt", "polished_basalt"] };

const cell = (inner: P3, axis: Axis, i: number, j: number, dy: number): P3 =>
  axis === "x" ? { x: inner.x + i, y: inner.y + dy, z: inner.z + j } : { x: inner.x + j, y: inner.y + dy, z: inner.z + i };
const v = (p: P3): Vec3 => new Vec3(p.x, p.y, p.z);

/** The floor under a portal (`inner`: its lower-left inside cell): 4 along it, 5 across, under its bottom row. Pure. */
export function floorOf(inner: P3, axis: Axis): P3[] {
  const out: P3[] = [];
  for (let i = -1; i <= 2; i++) for (let j = -2; j <= 2; j++) out.push(cell(inner, axis, i, j, -2));
  return out;
}

/** What must be open over its floor: the frame, its supports, inside it and the cells in front and behind. Pure. */
export function roomOver(inner: P3, axis: Axis): P3[] {
  const out: P3[] = [];
  for (let i = -1; i <= 2; i++) for (let j = -2; j <= 2; j++) for (let dy = -1; dy <= 3; dy++) out.push(cell(inner, axis, i, j, dy));
  return out;
}

/** The four cobblestone supports that hold its frame up while it's built. Pure. */
export function supportsOf(inner: P3, axis: Axis): P3[] {
  return [cell(inner, axis, -1, 0, -1), cell(inner, axis, 2, 0, -1), cell(inner, axis, -1, 0, 3), cell(inner, axis, 2, 0, 3)];
}

/**
 * Its base round a portal in the Nether (`inner`: the portal's lower-left
 * inside cell): a room 8 along the portal and 7 across, 4 high, the portal
 * in its middle; its floor, walls and roof (the shell) round it, and a door
 * 2 wide and 2 high in the wall in front; a chest, a crafting table and two
 * torches in its corners. Pure.
 */
export function netherBase(inner: P3, axis: Axis): { room: P3[]; floor: P3[]; shell: P3[]; chests: P3[][]; table: P3; torches: P3[]; doors: { at: P3; out: P3 }[] } {
  const { frame, inside } = portalFrame(inner, axis);
  const portal = new Set([...frame, ...inside].map((c) => `${c.x},${c.y},${c.z}`));
  const notPortal = (c: P3): boolean => !portal.has(`${c.x},${c.y},${c.z}`);
  const room: P3[] = [];
  const floor: P3[] = [];
  const shell: P3[] = [];
  for (let i = -4; i <= 5; i++)
    for (let j = -4; j <= 4; j++) {
      const wall = i === -4 || i === 5 || j === -4 || j === 4;
      floor.push(cell(inner, axis, i, j, -1));
      shell.push(cell(inner, axis, i, j, 4));
      for (let dy = 0; dy <= 3; dy++) {
        if (!wall) room.push(cell(inner, axis, i, j, dy));
        else if (!(dy <= 1 && doorAt(i, j))) shell.push(cell(inner, axis, i, j, dy));
      }
    }
  // Its four ways out, a double door in the middle of each wall
  const outOf = (i: number, j: number): P3 => {
    const d = cell({ x: 0, y: 0, z: 0 }, axis, i === -4 ? -1 : i === 5 ? 1 : 0, j === -4 ? -1 : j === 4 ? 1 : 0, 0);
    return d;
  };
  const doors: { at: P3; out: P3 }[] = DOOR_CELLS.map(([i, j]) => ({ at: cell(inner, axis, i, j, 0), out: outOf(i, j) }));
  return {
    room: room.filter(notPortal),
    floor: floor.filter(notPortal),
    shell,
    // Double chests only, in its corners along its back and front walls,
    // never in front of a door: the first, then one more each time they're
    // half full
    chests: [[-3, -3], [2, -3], [2, 3], [-3, 3]].map(([i, j]) => [cell(inner, axis, i!, j!, 0), cell(inner, axis, i! + 1, j!, 0)]),
    table: cell(inner, axis, 4, -3, 0),
    torches: [cell(inner, axis, -3, 3, 0), cell(inner, axis, 4, 3, 0)],
    doors,
  };
}

// Its doors' cells (2 wide, in the middle of each wall), as (along the portal, across it)
const DOOR_CELLS: [number, number][] = [[0, 4], [1, 4], [0, -4], [1, -4], [-4, 0], [-4, 1], [5, 0], [5, 1]];
const doorAt = (i: number, j: number): boolean => DOOR_CELLS.some(([a, b]) => a === i && b === j);

/** The doors its base takes. */
export const DOORS = DOOR_CELLS.length;
const isDoorItem = (name: string): boolean => name.endsWith("_door") && name !== "iron_door";
const doorsHeld = (): number => bot.inventory.items().filter((i) => isDoorItem(i.name)).reduce((n, i) => n + i.count, 0);

/**
 * Wooden doors on it for its base, `wanted` of them: the ones in its chests,
 * the rest made of the wood it has most of (asked for oak ones with only
 * spruce about, it made none and went in without a door). How many it has.
 */
export async function packDoors(wanted: number): Promise<number> {
  const { storedNear } = await import("../../actions/storage");
  const { fromMyChests } = await import("../tripGear");
  const names = Object.keys(bot.registry.itemsByName);
  for (const door of names.filter(isDoorItem)) if (doorsHeld() < wanted && storedNear(door) > 0) await fromMyChests(door, wanted - doorsHeld());
  if (doorsHeld() >= wanted || isCommandCancelled()) return doorsHeld();
  const c = catalog();
  const planks = new Map<string, number>();
  for (const name of names) {
    const kind = c.isPlanks(name) ? name : c.isLog(name) ? c.planksFor(name) : null;
    const n = kind ? count(name) + storedNear(name) : 0;
    if (kind && n > 0) planks.set(kind, (planks.get(kind) ?? 0) + (c.isPlanks(name) ? n : n * 4));
  }
  const door = [...planks].sort((a, b) => b[1] - a[1]).map(([kind]) => kind.replace(/_planks$/, "_door")).find((d) => bot.registry.itemsByName[d] !== undefined) ?? "oak_door";
  const { acquire } = await import("../acquire");
  const { liveWorld } = await import("../world");
  await acquire(door, count(door) + wanted - doorsHeld(), liveWorld);
  return doorsHeld();
}

/** True when every door of its base round its portal there stands. */
export function doorsStand(): boolean {
  const e = endgame();
  if (!e.netherPortal || !e.netherAxis) return false;
  return netherBase(e.netherPortal, e.netherAxis).doors.every((d) => /_door$/.test(knownBlock(v(d.at))?.name ?? ""));
}

const isOpen = (p: P3): boolean => {
  const b = knownBlock(v(p));
  return b !== null && b.boundingBox === "empty" && !/^(water|lava)$/.test(b.name);
};
const isGround = (p: P3): boolean => {
  const b = knownBlock(v(p));
  return b !== null && b.boundingBox === "block" && !/leaves|_log$|_wood$/.test(b.name);
};
const inField = (p: P3): boolean =>
  getPlaces("farm").some((f) => Math.max(Math.abs(p.x - f.x), Math.abs(p.z - f.z)) <= Number(f.details?.["reserve"] ?? f.details?.["half"] ?? 4) + OFF_FIELDS);

/** True where its portal may stand, with its floor at the ground's level (or a block over it). */
function fits(inner: Vec3, axis: Axis): boolean {
  const floor = floorOf(inner, axis);
  // Level: each floor cell is ground, or open with ground right under it
  if (!floor.every((f) => isGround(f) || (isOpen(f) && isGround({ ...f, y: f.y - 1 })))) return false;
  if (!roomOver(inner, axis).every(isOpen)) return false;
  return floor.every((f) => {
    const p = v(f);
    return !isProtected(p) && forbiddenAt(p) === null && !inField(f) && !onARoad(f) && !nearMyHouses(p, OFF_HOUSES) && !nearMonument(p) && isUpTop(p.offset(0, 1, 0)) && !byACliff(f.x, f.z, f.y);
  });
}

/** The ground's top at a column, near `y`; null when there's none in reach. */
function groundAt(x: number, z: number, y: number): number | null {
  for (let at = y + 12; at >= y - 12; at--) if (isGround({ x, y: at, z }) && isOpen({ x, y: at + 1, z })) return at;
  return null;
}

/** The nearest place for its portal round `home` (its shelter), PORTAL_FROM_HOME off; null when there's none, undefined once stopped. */
export async function findSite(home: P3): Promise<{ inner: Vec3; axis: Axis } | null | undefined> {
  for (let r = PORTAL_FROM_HOME.least; r <= PORTAL_FROM_HOME.most; r++) {
    for (let dx = -r; dx <= r; dx++) {
      for (let dz = -r; dz <= r; dz++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        const x = Math.floor(home.x) + dx;
        const z = Math.floor(home.z) + dz;
        const top = groundAt(x, z, Math.floor(home.y));
        if (top === null) continue;
        const inner = new Vec3(x, top + 2, z);
        for (const axis of ["x", "z"] as Axis[]) if (fits(inner, axis)) return { inner, axis };
      }
      await breathe();
      if (isCommandCancelled() || !bot.entity) return undefined;
    }
  }
  return null;
}

/** The portal it stands in or by, from the blocks round `near`: its lower-left inside cell and axis. */
export function portalAt(near: P3, range = 3): { inner: Vec3; axis: Axis } | null {
  const cells: Vec3[] = [];
  const c = v(near).floored();
  for (let dx = -range; dx <= range; dx++)
    for (let dy = -range; dy <= range; dy++)
      for (let dz = -range; dz <= range; dz++) if (knownBlock(c.offset(dx, dy, dz))?.name === "nether_portal") cells.push(c.offset(dx, dy, dz));
  if (cells.length === 0) return null;
  const axis: Axis = new Set(cells.map((p) => p.x)).size > 1 ? "x" : "z";
  const inner = new Vec3(Math.min(...cells.map((p) => p.x)), Math.min(...cells.map((p) => p.y)), Math.min(...cells.map((p) => p.z)));
  return { inner, axis };
}

/** Stone around the lower gate. The existing ladder passes through the roof.
 * The extra bay along the frame leaves space for a table and furnace. */
export function landingRoom(gate: Gate, exit: P3) {
  const { inner, axis } = gate;
  const across = axis === "x" ? "z" : "x";
  const sign = exit[across] - inner[across];
  const at = (i: number, j: number, h: number) => v(cell(inner, axis, i, j * sign, h));
  const shell: Vec3[] = [];
  for (let i = -2; i <= 4; i++) for (let j = -2; j <= 2; j++) {
    const end = i === -2 || i === 4;
    const side = Math.abs(j) === 2;
    if (end && side) continue;
    if (i === 0 && j === 2) {
      for (let h = 0; h <= 4; h++) shell.push(at(0, 3, h));
      continue;
    }
    // Leave the only return step on its original footing.
    if (i !== 0 || j !== 1) shell.push(at(i, j, -1));
    shell.push(at(i, j, 4));
    if (end || side) for (let h = 0; h < 4; h++) shell.push(at(i, j, h));
  }
  return { at, shell: shell.sort((a, b) => a.y - b.y) };
}

/** Its portals' blocks, and what's round them, are off limits to its walks and digging. */
export function protectPortals(): void {
  const e = endgame();
  const cells: P3[] = [];
  if (e.overworldPortal && e.overworldAxis) {
    const { frame, inside } = portalFrame(e.overworldPortal, e.overworldAxis);
    cells.push(...frame, ...inside, ...floorOf(e.overworldPortal, e.overworldAxis));
  }
  if (e.netherPortal && e.netherAxis) {
    const { frame, inside } = portalFrame(e.netherPortal, e.netherAxis);
    const base = netherBase(e.netherPortal, e.netherAxis);
    cells.push(...frame, ...inside, ...base.floor, ...base.shell);
  }
  if (e.shortcut?.lit) for (const gate of e.shortcut.verified ? [e.shortcut.room, e.shortcut.far] : [e.shortcut.room]) {
    const { frame, inside } = portalFrame(gate.inner, gate.axis);
    cells.push(...frame, ...inside);
  }
  if (e.shortcut?.enclosed && e.shortcut.way) cells.push(...landingRoom(e.shortcut.far, e.shortcut.way.exit).shell);
  if (cells.length > 0) protectCells(cells, "portal");
}

/** The strong block it has most of, the biome's own first; null with none. */
export function buildingBlock(biome: string): string | null {
  const order = [...(BIOME_FIRST[biome] ?? []), ...STRONG];
  return order.find((name) => count(name) > 0) ?? null;
}

// What it leaves where it stands in its room: its portal's corners, and what an iron pickaxe can't dig
const UNDUG = /^(obsidian|crying_obsidian|ancient_debris|bedrock|respawn_anchor|chest|crafting_table|.*_door)$/;
const solidAt = (p: P3): boolean => knownBlock(v(p))?.boundingBox === "block";
// What its base isn't left of: it burns, blows out or gives way
const WEAK = /^(netherrack|magma_block|soul_sand|soul_soil|gravel|nether_wart_block|warped_wart_block|crimson_nylium|warped_nylium|nether_gold_ore|nether_quartz_ore|glowstone|shroomlight)$/;
/** What its base's shell has to be, to be finished: the version that's built now. */
export const BASE_VERSION = 4;
// How many times it goes over what's left (a platform out over a drop grows a block a time)
const PASSES = 4;

const isChestAt = (p: P3): boolean => knownBlock(v(p))?.name === "chest";
// A double chest holds this many stacks
const DOUBLE_SLOTS = 54;
// How many times a pair of chests is placed again to make it one
const JOIN_TRIES = 3;

/** How full the double chests that stand are, from what it saw in them (0 to 1); null when it hasn't looked in one yet. */
async function howFull(pairs: P3[][]): Promise<number | null> {
  const { loadChests } = await import("../../core/session");
  const known = loadChests().filter((c) => /nether/.test(c.dimension));
  let used = 0;
  for (const pair of pairs) {
    const seen = known.find((c) => pair.some((p) => p.x === c.x && p.y === c.y && p.z === c.z));
    if (!seen || seen.contents === null) return null;
    used += Object.values(seen.contents).reduce((n, k) => n + Math.ceil(k / 64), 0);
  }
  return pairs.length === 0 ? 0 : used / (pairs.length * DOUBLE_SLOTS);
}

/**
 * Its chests in its base: double chests only. A half one is made whole; with
 * none standing the first goes in, and another once those are half full.
 */
async function doubleChests(pairs: P3[][], gone: () => boolean, place: (p: P3) => Promise<boolean>): Promise<void> {
  for (const pair of pairs) {
    if (gone()) return;
    // (the half it has, made whole)
    if (pair.some(isChestAt) && !pair.every(isChestAt)) for (const c of pair) if (!isChestAt(c) && count("chest") > 0) await place(c);
  }
  const standing = pairs.filter((pair) => pair.every(isChestAt));
  const next = pairs.find((pair) => !pair.some(isChestAt));
  if (!next || count("chest") < 2) return;
  if (standing.length > 0) {
    let full = await howFull(standing);
    if (full === null) {
      const { lookInChest } = await import("../../actions/storage");
      for (const pair of standing) {
        const block = bot.blockAt(v(pair[0]!));
        if (!block || gone()) return;
        try {
          await lookInChest(block);
        } catch (error) {
          // An optional capacity check can wait until both halves are accessible.
          if (error instanceof ActionError && error.result.reason === "unreachable") return;
          throw error;
        }
      }
      full = await howFull(standing);
    }
    if (full === null || full < 0.5) return;
    console.log(`Nether: my chests here are ${Math.round(full * 100)}% full; another double chest.`);
  }
  for (const c of next) if (!gone()) await place(c);
}

// A builder left in a corner can have a wall on both sides of the only
// diagonal back into the room. Open one column, step inside and reseal it.
async function leaveWallCorner(base: ReturnType<typeof netherBase>, biome: string): Promise<ActionResult> {
  const feet = bot.entity.position.floored();
  const floor = base.floor[0]!.y + 1;
  const corners = base.room.filter(p => p.y === floor && Math.abs(p.x - feet.x) === 1 && Math.abs(p.z - feet.z) === 1);
  const wall = (p: Vec3) => base.shell.some(c => p.equals(v(c)) && c.y < floor + 4);
  if (!wall(feet) || corners.length !== 1) return ok();
  const inside = v(corners[0]!);
  const sides = [new Vec3(feet.x, feet.y, inside.z), new Vec3(inside.x, feet.y, feet.z)];
  if (!sides.every(wall)) return ok();
  const clear = (p: Vec3) => /^(air|cave_air|torch|wall_torch)$/.test(knownBlock(p)?.name ?? "");
  // A workbench or chest may occupy the inside corner.
  const landing = solidAt(inside) ? inside.offset(0, 1, 0) : inside;
  const support = knownBlock(landing.offset(0, -1, 0));
  if (!support || support.boundingBox !== "block" || support.name === "magma_block" ||
      !clear(landing) || !clear(landing.offset(0, 1, 0)) || Math.abs(landing.y - feet.y) > 1) {
    return fail("unreachable", "no safe landing inside the portal base");
  }
  for (const side of sides) {
    if (!solidAt(side.offset(0, -1, 0))) continue;
    const opening = [side, side.offset(0, 1, 0)];
    if (landing.y > side.y) opening.push(side.offset(0, 2, 0));
    const cuts = opening.filter(p => !clear(p));
    if (cuts.some(p => !wall(p) || !STRONG.includes(knownBlock(p)?.name ?? "")) || count(...STRONG) < opening.length) continue;
    setWalkingSurface([side, landing]);
    for (const p of cuts.reverse()) {
      if (isCommandCancelled() || dimensionNow() !== "the_nether") return fail("aborted", "stopped");
      const cut = await breakBlock(p);
      if (!cut.ok) return cut;
    }
    for (const p of [side, landing]) {
      const walk = await goTo(new pf.goals.GoalBlock(p.x, p.y, p.z), { offLedge: true, climbedDown: true, timeoutMs: 6000 });
      if (!walk.ok) return walk;
    }
    if (!bot.entity.position.floored().equals(landing)) return fail("unreachable", "still in the portal wall");
    for (const p of opening) {
      const stone = buildingBlock(biome);
      if (!stone || isCommandCancelled() || dimensionNow() !== "the_nether") break;
      await placeBlockAt(stone, p);
    }
    // The regular shell pass finishes any gaps that were out of reach.
    return ok();
  }
  return fail("unreachable", "no safe step out of the portal wall");
}

/**
 * Its base round its portal in the Nether, once it's there (netherBase):
 * what's open of its floor built first, nearest its portal first (out over a
 * drop it grows from what stands), and right then its doors, each doorway dug
 * only as its door goes in (an open one let a ghast fire inside); then its
 * walls and roof, the room dug out (never a block with lava behind it; lava
 * in it covered first), then the weak floor
 * (netherrack burns for good) changed for strong blocks, and its chest,
 * crafting table and light put in. Ok once it all stands; what's missing is
 * done on its next visit.
 */
export async function secureNetherSide(): Promise<ActionResult> {
  if (dimensionNow() !== "the_nether" || !bot.entity) return fail("refused", "I'm not in the Nether");
  const found = portalAt(bot.entity.position) ?? (endgame().netherPortal ? portalAt(endgame().netherPortal!) : null);
  if (!found) return fail("not_found", "I can't see my portal from here");
  const { inner, axis } = found;
  const at = { x: inner.x, y: inner.y, z: inner.z };
  const home = endgame().netherPortal;
  if (home && endgame().shortcut && inner.distanceTo(v(home)) > 3) return fail("refused", "this isn't my home portal");
  if (!endgame().netherAxis || endgame().netherPortal?.x !== at.x || endgame().netherPortal?.y !== at.y || endgame().netherPortal?.z !== at.z) await noteEndgame({ netherPortal: at, netherAxis: axis });
  // (by its number: the name a block gives its biome can be empty)
  const here = (bot.blockAt(bot.entity.position.floored()) as unknown as { biome?: { id?: number; name?: string } } | null)?.biome;
  const biomes = bot.registry.biomes as unknown as Record<number, { name?: string } | undefined>;
  const biome = String(here?.name || (here?.id !== undefined ? biomes[here.id]?.name : "") || "").replace(/^minecraft:/, "");
  const base = netherBase(inner, axis);
  // (its chest, table and torches stand in the room: they're never dug out)
  const furniture = new Set([base.table, ...base.torches].map((c) => `${c.x},${c.y},${c.z}`));
  // (its doorways aren't dug with it: each only as its door goes in)
  const toDig = base.room.filter((c) => !furniture.has(`${c.x},${c.y},${c.z}`));
  console.log(`Nether: my base round my portal at ${inner} (${biome || "biome unknown"}).`);
  const { placeBlockResult } = await import("../../actions/blockPlacing");
  const { breakBlockAtResult } = await import("../../actions/blockBreaking");
  const gone = (): boolean => isCommandCancelled() || dimensionNow() !== "the_nether";
  const near = (p: P3): number => Math.hypot(p.x - inner.x, p.y - inner.y, p.z - inner.z);
  const place = async (p: P3, block?: string): Promise<boolean> => {
    const with_ = block ?? buildingBlock(biome);
    if (!with_ || gone()) return false;
    // A goal within three blocks of the roof cannot be reached from the
    // floor. Walk under it instead, keeping the walls free for placement.
    if (p.y >= inner.y + 2 && !withinReach(p, 3.5)) {
      const walk = await goTo(new pf.goals.GoalNear(p.x, inner.y, p.z, 2));
      if (gone() || (!walk.ok && !withinReach(p))) return false;
    }
    return (await placeBlockResult(with_, p.x, p.y, p.z)).ok;
  };
  // Its walks keep out of its portal while it builds round it (a step into
  // it took it home in the middle of the work)
  const { setStepRule } = await import("../../core/movements");
  setStepRule("portal", (b) => knownBlock(v(b.position))?.name !== "nether_portal");
  const dug = async (p: P3): Promise<void> => {
    const b = knownBlock(v(p));
    if (b && !isOpen(p) && !UNDUG.test(b.name)) await breakBlockAtResult(p.x, p.y, p.z);
  };
  // Its doors, a wooden double door in each way out. With none to put in, the
  // way out isn't opened at all; one that won't stay is closed up again
  const putInDoors = async (): Promise<void> => {
    for (const d of base.doors) {
      if (gone()) return;
      if (/_door$/.test(knownBlock(v(d.at))?.name ?? "")) continue;
      const door = bot.inventory.items().find((i) => isDoorItem(i.name));
      if (!door) return;
      // (the block it stands on first: changed once it's in, it would take the door along)
      const under = { ...d.at, y: d.at.y - 1 };
      if (WEAK.test(knownBlock(v(under))?.name ?? "") && buildingBlock(biome) !== null) await dug(under);
      if (!solidAt(under) && !(await place(under))) continue;
      const cells = [d.at, { ...d.at, y: d.at.y + 1 }];
      const inside = v(d.at).minus(v(d.out));
      for (const c of [inside, inside.offset(0, 1, 0)]) await dug(c);
      await goTo(new pf.goals.GoalNear(inside.x, inside.y, inside.z, 1));
      for (const c of cells) await dug(c);
      const free = cells.every((c) => knownBlock(v(c))?.boundingBox === "empty");
      if (free) await placeBlockAt(door.name, v(d.at), { against: new Vec3(0, -1, 0), look: v(d.out) });
      if (!/_door$/.test(knownBlock(v(d.at))?.name ?? "") && !gone()) for (const c of cells) if (isOpen(c)) await place(c);
    }
  };
  try {
  const inside = await leaveWallCorner(base, biome);
  if (!inside.ok) return inside;
  // Restrict pathfinder landings, including jumps and temporary towers.
  // The floor expands under the room as the first pass fills gaps.
  if (base.floor.some(p => p.x === Math.floor(bot.entity.position.x) && p.z === Math.floor(bot.entity.position.z))) {
    setWalkingSurface(base.room);
  }
  // The floor first, as the doors stand on it; then the doors, before all else
  for (let pass = 0; pass < PASSES && !gone(); pass++) {
    let done = 0;
    for (const p of [...base.floor].sort((a, b) => near(a) - near(b))) {
      if (gone()) break;
      if (!solidAt(p) && (await place(p))) done++;
    }
    if (done === 0) break;
  }
  await putInDoors();
  for (let pass = 0; pass < PASSES && !gone(); pass++) {
    let done = 0;
    // What's open of its floor and shell (lava and fire too: a block goes over them)
    for (const p of [...base.floor, ...base.shell].sort((a, b) => near(a) - near(b))) {
      if (gone()) break;
      if (!solidAt(p) && (await place(p))) done++;
    }
    // The room dug out
    for (const p of toDig.sort((a, b) => b.y - a.y || near(a) - near(b))) {
      if (gone()) break;
      const b = knownBlock(v(p));
      if (!b || isOpen(p) || UNDUG.test(b.name)) continue;
      if (/^(lava|fire|soul_fire)$/.test(b.name) && !(await place(p))) continue;
      if ((await breakBlockAtResult(p.x, p.y, p.z)).ok) done++;
    }
    if (done === 0) break;
  }
  // (any that couldn't go in before the rest stood)
  await putInDoors();
  // Its floor, walls and roof all of strong blocks: what's of the place
  // (netherrack burns for good and a fireball blows it out; soul sand and
  // gravel give way) is changed for them, the floor first. A block with lava
  // behind it isn't taken out (breaking refuses it): it stays as it is
  for (const p of [...base.floor.sort((a, b) => near(a) - near(b)), ...base.shell.sort((a, b) => a.y - b.y || near(a) - near(b))]) {
    if (gone()) break;
    const b = knownBlock(v(p));
    if (!b || !WEAK.test(b.name)) continue;
    // (never from under a door: it would come off with it)
    if (/_door$/.test(knownBlock(v({ ...p, y: p.y + 1 }))?.name ?? "")) continue;
    if (buildingBlock(biome) === null) {
      console.log("Nether: out of strong blocks for my base; the rest next time.");
      break;
    }
    // (not from on top of it: off it first, or it stays)
    const { fallsWith } = await import("../../actions/blockBreaking");
    if ((await fallsWith(v(p))) > 0) continue;
    const broken = await breakBlockAtResult(p.x, p.y, p.z);
    if (broken.ok) await place(p);
  }
  // A chest, a crafting table and light
  // A chest faces the way it's looked at from: both halves looked at from
  // the room, toward their wall, so they face the same way and are one
  const lookFor = (c: P3): Vec3 => {
    const off = axis === "x" ? c.z - inner.z : c.x - inner.x;
    return axis === "x" ? new Vec3(0, 0, Math.sign(off)) : new Vec3(Math.sign(off), 0, 0);
  };
  // (a chest faces back at the one who placed it)
  const facingFor = (c: P3): string => {
    const l = lookFor(c);
    return l.z < 0 ? "south" : l.z > 0 ? "north" : l.x < 0 ? "east" : "west";
  };
  const placeChest = async (c: P3): Promise<boolean> => {
    const look = lookFor(c);
    const stand = v(c).minus(look);
    await goTo(new pf.goals.GoalNear(stand.x, stand.y, stand.z, 1));
    return (await placeBlockAt("chest", v(c), { against: new Vec3(0, -1, 0), look })).ok;
  };
  // A chest of a pair facing another way doesn't join it: out, and in again the right way
  const { pickupNearbyItems } = await import("../../actions/pickup");
  for (const pair of base.chests) {
    if (gone()) break;
    for (const c of pair) {
      const b = knownBlock(v(c));
      if (b?.name !== "chest" || b.getProperties()["facing"] === facingFor(c)) continue;
      console.log(`Nether: the chest at ${v(c)} faces ${String(b.getProperties()["facing"])}, not ${facingFor(c)}: placing it again.`);
      if ((await breakBlockAtResult(c.x, c.y, c.z)).ok) {
        await pickupNearbyItems(bot, 4);
        await placeChest(c);
      }
    }
  }
  await doubleChests(base.chests, gone, placeChest);
  // Two chests side by side are only one when the game makes them one: if
  // they're still two, both out and in again, a few times at most
  const kind = (c: P3): string => String(knownBlock(v(c))?.getProperties()["type"] ?? "");
  for (const pair of base.chests) {
    for (let go = 0; go < JOIN_TRIES && !gone() && pair.every(isChestAt) && pair.some((c) => kind(c) === "single"); go++) {
      console.log(`Nether: the chests at ${v(pair[0]!)} aren't one double chest; placing them again.`);
      for (const c of pair) await breakBlockAtResult(c.x, c.y, c.z);
      await pickupNearbyItems(bot, 4);
      for (const c of pair) await placeChest(c);
    }
    if (pair.every(isChestAt) && pair.every((c) => kind(c) !== "single")) continue;
    if (pair.every(isChestAt)) console.log(`Nether: the chests at ${v(pair[0]!)} are still two after ${JOIN_TRIES} tries.`);
  }
  // (once more before it leaves: a fireball may have taken one out meanwhile)
  await putInDoors();
  if (knownBlock(v(base.table))?.name !== "crafting_table" && count("crafting_table") > 0) await place(base.table, "crafting_table");
  for (const t of base.torches) if (!gone() && !/torch/.test(knownBlock(v(t))?.name ?? "") && count("torch") > 0) await place(t, "torch");
  // Reaching the roof can put steps back in the cleared room. Take them
  // down from the top without building more or walking through the portal.
  await pathing.withRules({ canDig: false, scafoldingBlocks: [] }, async () => {
    for (const p of toDig.sort((a, b) => b.y - a.y)) {
      if (gone()) break;
      if (solidAt(p) && isOwnScaffold(p)) await dug(p);
    }
  });
  } finally {
    setWalkingSurface(null);
    setStepRule("portal", null);
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (dimensionNow() !== "the_nether") return fail("interrupted", "I left the Nether in the middle of it");
  protectPortals();
  const missing = [...base.floor, ...base.shell].filter((p) => !solidAt(p) || WEAK.test(knownBlock(v(p))?.name ?? "")).length + base.doors.filter((d) => !/_door$/.test(knownBlock(v(d.at))?.name ?? "")).length + toDig.filter((p) => !isOpen(p) && !UNDUG.test(knownBlock(v(p))?.name ?? "")).length;
  if (missing > 0) return fail("missing_items", `${missing} blocks of my base round my portal aren't done yet`);
  await noteEndgame({ netherBase: true, netherBaseVersion: BASE_VERSION });
  console.log(`Nether: my base round my portal at ${inner} stands.`);
  return ok();
}
