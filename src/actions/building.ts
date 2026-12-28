// Only include imports that are actually used in this file
import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { breathe } from "../core/chunks";
import pf from "mineflayer-pathfinder";
import { breakBlockAt, breakBlockAtResult } from "./blockBreaking";
import { placeBlock, placeBlockResult } from "./blockPlacing";
import { pickupNearbyItems } from "./pickup";
import { breakBlock, goTo, knownBlock, REACH, useBlock, withinReach } from "../core/primitives";
import { wasStopped, describeFailure, fail, ok, type ActionResult } from "../core/result";
import { report } from "../core/narrator";
import { isCommandCancelled } from "../core/commandContext";
import { catalog } from "../core/catalog";
import { inOwnPassage, isNatural, isWoodenDoor, protectCells, setNoDig, setOwnPassages } from "../core/movements";
import { underRock } from "../core/underRock";
import { forbiddenAt } from "../core/forbidden";
import { forgetDoor, markDoor } from "../core/scaffold";
import { currentDimension } from "./perception";
import { collectBlock, noPitAt } from "./collectBlock";
import {
  addPlace,
  forgetPlaces,
  getBaseLocation,
  getMemory,
  getPlaces,
  saveChestLocation,
  saveCraftingTableLocation,
  saveFurnaceLocation,
  updateMemory,
} from "../managers/persistenceManager";
import { digDiagonalTunnel, digDoorway, digRoom, hasWaterIn, isPlug, tunnelBlocked, type DirectionType } from "./digging";
import { canSee, type SightWorld } from "./sight";
import { ensurePickaxe } from "./ensureTools";
import { setShelterRoomCheck } from "../core/sheltered";

// Helper function to place dirt if there's a hole
async function fillHole(pos: Vec3) {
  const dirt = bot.inventory.items().find((item) => item.name === "dirt");
  if (!dirt) {
    console.log("No dirt available to fill holes.");
    return;
  }

  const blockBelow = bot.blockAt(pos.offset(0, -1, 0));
  if (blockBelow && blockBelow.name === "air") {
    await placeBlock(
      dirt.name,
      blockBelow.position.x,
      blockBelow.position.y,
      blockBelow.position.z
    );

    console.log(`Filled hole at ${pos.toString()} with dirt.`);
  }
}

export async function clearSite(
  startPosition: Vec3,
  width: number = 6,
  length: number = 6,
  height: number = 4
) {
  // Clear and flatten the area
  for (let x = -Math.floor(width / 2); x <= Math.floor(width / 2); x++) {
    for (let z = -Math.floor(length / 2); z <= Math.floor(length / 2); z++) {
      for (let y = 0; y < height; y++) {
        const currentPos = startPosition.offset(x, y, z);
        const block = bot.blockAt(currentPos);

        if (block && block.name !== "air") {
          // Dig the block if it's not at ground level
          if (currentPos.y > startPosition.y) {
            await breakBlockAt(
              block.position.x,
              block.position.y,
              block.position.z
            );
            console.log(`Cleared block at ${currentPos.toString()}.`);
          }
        } else if (currentPos.y === startPosition.y) {
          // Fill the hole if it's at ground level
          await fillHole(currentPos);
        }
      }
    }
    await pickupNearbyItems(bot);
  }
}

// --- The shelter (the owner's design) ----------------------------------------------
// Stairs down (tunnelDepth levels, 5 high), an entrance doorway with a wooden
// door, a room (3 wide, 3 high, 5 long by default) with its walls, floor and
// ceiling made solid, and an exit doorway on the far side where the mine
// starts (skills/mine). setupTheShelter then puts in three double chests, a
// furnace and a crafting table; the bed goes along the wall by the table.
//
// Room offsets (across, along) from roomStart, facing into the room:
//
//   along 0: [chest] [stand] [chest]      <- entrance doorway behind
//   along 1: [chest] [  .  ] [chest]
//   along 2: [table] [  .  ] [furnace]
//   along 3: [ bed ] [  .  ] [chest]
//   along 4: [ bed ] [  .  ] [chest]
//                    [ exit doorway -> mine ]
//
// The middle column stays clear, from the entrance to the exit. The room's
// first middle cell (roomStart) is where it stands: never furnished, it's also
// what says the shelter still exists. Shut in at night, the door closed, the
// reflexes leave what's outside alone (core/sheltered).

export type RoomSize = { width: number; height: number; length: number };
export const DEFAULT_ROOM: RoomSize = { width: 3, height: 3, length: 5 };
export const DEFAULT_DEPTH = 4;
const STAIRS_HEIGHT = 4; // the diagonal tunnel's height parameter: 5 blocks of headroom
const BASE_NEAR = 64;
const FILLERS = ["cobblestone", "cobbled_deepslate", "dirt", "stone", "deepslate", "andesite", "diorite", "granite", "tuff"];
const DIRECTIONS: DirectionType[] = ["south", "east", "north", "west"]; // south first, as the original
const ALONG: Record<DirectionType, Vec3> = { north: new Vec3(0, 0, -1), south: new Vec3(0, 0, 1), east: new Vec3(1, 0, 0), west: new Vec3(-1, 0, 0) };

type Pos = { x: number; y: number; z: number };
const plain = (p: Vec3): Pos => ({ x: p.x, y: p.y, z: p.z });

/** Every cell of the shelter from `start` going `dir` (pure: tested on its own). */
export function shelterPlan(start: Pos, dir: DirectionType, room: RoomSize = DEFAULT_ROOM, depth = DEFAULT_DEPTH) {
  const along = ALONG[dir];
  const across = new Vec3(Math.abs(along.z), 0, Math.abs(along.x));
  const s = new Vec3(start.x, start.y, start.z);
  const enter = s.plus(along.scaled(depth)).offset(0, -depth, 0); // the last stair
  const entrance = enter.plus(along); // the doorway (the door goes here)
  const roomStart = enter.plus(along.scaled(2));
  const cell = (x: number, z: number): Vec3 => roomStart.plus(across.scaled(x)).plus(along.scaled(z));
  const exit = cell(0, room.length); // the exit doorway: the mine's first step
  const stairs: Vec3[] = [];
  for (let i = 0; i <= depth; i++) for (let h = 0; h <= STAIRS_HEIGHT; h++) stairs.push(s.plus(along.scaled(i)).offset(0, -i + h, 0));
  const roomCells: Vec3[] = [];
  for (let z = 0; z < room.length; z++) for (let y = 0; y < room.height; y++) for (let x = -1; x < room.width - 1; x++) roomCells.push(cell(x, z).offset(0, y, 0));
  const doorways = [entrance, entrance.offset(0, 1, 0), exit, exit.offset(0, 1, 0)];
  return {
    enter,
    entrance,
    roomStart,
    exit,
    stand: roomStart,
    // Three double chests, a furnace and a table where setupTheShelter always put them
    chests: [cell(1, 0), cell(1, 1), cell(-1, 0), cell(-1, 1), cell(1, 3), cell(1, 4)],
    furnace: cell(1, 2),
    table: cell(-1, 2),
    // The bed along the wall: placed from the table's spot (before the table, or moving it)
    bed: cell(-1, 3),
    bedStand: cell(-1, 2),
    // Without a door: two blocks close the entrance doorway instead
    seal: [entrance, entrance.offset(0, 1, 0)],
    cells: [...stairs, ...doorways, ...roomCells],
    // The room itself (where it stands shut in)
    room: roomCells,
    // Around the room: its walls, roof and floor (the doorways left open).
    // These must be solid ground, or it isn't really a shelter (a hillside
    // left its roof open to the sky, fresh-world test). And the stairs down
    // to it: their floor, side walls and roof below the surface (owner: a
    // walk dug through the stairs' walls; they're kept and mended like the room)
    shell: [...new Map([...shellAround(roomCells, doorways, across), ...stairsShell(stairs, [...doorways, ...roomCells], across, s.y)].map((p) => [cellKey(p), p])).values()],
    // The stairs' open cells (kept clear: a block fallen or put in them is dug out)
    stairs,
    // The top of both walls with a door in them, level with the roof: no way
    // in, so not its shell, but its weakest spot once the rest is stone
    overDoors: [entrance, exit].flatMap((door) => [-1, 0, 1].map((x) => door.plus(across.scaled(x)).offset(0, room.height, 0))),
  };
}

const cellKey = (p: Pos): string => `${p.x},${p.y},${p.z}`;
const NEIGHBOURS = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 1, 0), new Vec3(0, -1, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];

/**
 * The ground round the stairs down to the room: the floor under each step,
 * the side walls and the roof over each step, those below the surface
 * (`surfaceY`; above it is the open world). Pure.
 */
export function stairsShell(stairs: Vec3[], others: Vec3[], across: Vec3, surfaceY: number): Vec3[] {
  const open = new Set([...stairs, ...others].map(cellKey));
  const out = new Map<string, Vec3>();
  const add = (p: Vec3): void => {
    if (p.y < surfaceY && !open.has(cellKey(p))) out.set(cellKey(p), p);
  };
  for (const c of stairs) {
    add(c.plus(across));
    add(c.minus(across));
    add(c.offset(0, -1, 0));
    add(c.offset(0, 1, 0));
  }
  return [...out.values()];
}

/** Every cell next to the room that isn't the room or a doorway. */
function shellAround(room: Vec3[], doorways: Vec3[], across?: Vec3): Vec3[] {
  const inside = new Set([...room, ...doorways].map(cellKey));
  const shell = new Map<string, Vec3>();
  // The doorways' floors, tops and sides too (a door stands on its floor; a
  // walk dug round the entrance). Not along the way through: that's the
  // stairs in front and the mine's first step behind, kept open
  if (across) {
    for (const c of doorways) for (const n of [new Vec3(0, -1, 0), new Vec3(0, 1, 0), across, across.scaled(-1)]) {
      const p = c.plus(n);
      if (!inside.has(cellKey(p))) shell.set(cellKey(p), p);
    }
  }
  for (const c of room) for (const n of NEIGHBOURS) {
    const p = c.plus(n);
    if (!inside.has(cellKey(p))) shell.set(cellKey(p), p);
  }
  return [...shell.values()];
}

const FALLING = new Set(["sand", "red_sand", "gravel", "suspicious_sand", "suspicious_gravel"]);
type BlockAt = (p: Vec3) => { name: string; boundingBox: string } | null;

/**
 * True when the shell is solid ground: every wall, roof and floor cell a full
 * block, nothing that falls (sand, gravel) in the roof, no liquid (pure: tested
 * with a made-up world). Unloaded cells count as unknown, so not good.
 */
export function shellIsSolid(shell: Vec3[], roofY: number, blockAt: BlockAt): boolean {
  return shellGaps(shell, roofY, blockAt) === 0;
}

/**
 * A tree's blocks are no wall or roof: leaves rot away once the tree is
 * gone, and logs get chopped (owner: a roof of logs and leaves isn't a
 * shelter). They're broken out and built over with dirt or stone.
 */
export const isTreeBlock = (name: string): boolean => /_leaves$|_log$|_wood$|_stem$|_hyphae$/.test(name);

/** How many shell cells need building (open, a tree's leaves or logs, or sand and gravel in the roof that would fall in). */
export function shellGaps(shell: Vec3[], roofY: number, blockAt: BlockAt): number {
  return shell.filter((p) => {
    const b = blockAt(p);
    if (!b || b.boundingBox !== "block" || isTreeBlock(b.name)) return true;
    return p.y >= roofY && FALLING.has(b.name);
  }).length;
}

/** True with blocks overhead within 12 (a roof: it's inside a house or a cave). */
function underRoof(p: Vec3): boolean {
  for (let dy = 2; dy <= 12; dy++) {
    const b = bot.blockAt(p.offset(0, dy, 0));
    if (b && b.boundingBox === "block") return true;
  }
  return false;
}

/** The first spot and direction where the whole shelter can be dug (natural ground, no water or lava). */
export function chooseSite(around: Vec3, room: RoomSize, depth: number, accept: (exit: Vec3, dir: DirectionType, start: Vec3) => boolean = () => true): { start: Vec3; dir: DirectionType } | null {
  const spots = [around];
  for (const r of [6, 10, 16]) for (const [dx, dz] of [[r, 0], [-r, 0], [0, r], [0, -r], [r, r], [-r, -r], [r, -r], [-r, r]]) spots.push(around.offset(dx!, 0, dz!));
  // Any spot it can dig (no water, lava or buildings) will do: missing walls,
  // roof and floor get built (patchShell). Among them, the one with the least
  // to build, preferring the closest when it's a tie (owner: there won't
  // always be a perfect spot)
  let best: { start: Vec3; dir: DirectionType; gaps: number } | null = null;
  for (const spot of spots) {
    const start = standSpot(spot);
    if (!start) continue;
    for (const dir of DIRECTIONS) {
      const plan = shelterPlan(start, dir, room, depth);
      if (!plan.cells.every((c) => tunnelBlocked(c) === null)) continue;
      if (!accept(plan.exit, dir, start)) continue;
      const gaps = shellGaps(plan.shell, plan.roomStart.y + room.height, (p) => bot.blockAt(p));
      if (!best || gaps < best.gaps) best = { start, dir, gaps };
    }
    if (best?.gaps === 0) break; // can't do better than solid ground all round
  }
  if (best && best.gaps > 0) console.log(`Shelter site at ${best.start} going ${best.dir}: ${best.gaps} blocks of wall, roof or floor to build.`);
  return best ? { start: best.start, dir: best.dir } : null;
}

/** Where a shelter would start at a spot: open ground with solid under it, within 4 up or down, not under a roof. */
function standSpot(spot: Vec3): Vec3 | null {
  for (let dy = 4; dy >= -4; dy--) {
    const p = spot.offset(0, dy, 0);
    const here = bot.blockAt(p);
    const below = bot.blockAt(p.offset(0, -1, 0));
    if (here && below && here.boundingBox === "empty" && below.boundingBox === "block") return underRoof(p) ? null : p;
  }
  return null;
}

// Its first home's spot search: every spot on a grid this fine this far
// round. Buried: at most this many blocks of wall or roof to build
const SITE_REACH = 24;
const SITE_GRID = 2;
export const BURIED_GAPS = 3;

/**
 * Its first home (owner, 2026-11-28: both, "an underground shelter as usual,
 * plus the most ore in its tunnels; there are dozens of possible
 * placements"): every spot on a grid round here and every way its stairs
 * could go. Underground first: only the spots dug into solid ground all
 * round (BURIED_GAPS or fewer blocks to build; with none, the best buried
 * there is); among those, the one whose mine's plan reaches the most ore,
 * and passes the checks (diggable, no water, lava or caves on the way down).
 * With a turn for everything else in between: all of it is a lot of work.
 */
async function chooseFirstHome(around: Vec3, room: RoomSize, depth: number, accept: (exit: Vec3, dir: DirectionType, start: Vec3) => boolean, value: (exit: Vec3, dir: DirectionType) => number): Promise<{ start: Vec3; dir: DirectionType } | null> {
  const candidates: Array<{ start: Vec3; dir: DirectionType; plan: ReturnType<typeof shelterPlan>; gaps: number; worth: number }> = [];
  for (let dx = -SITE_REACH; dx <= SITE_REACH; dx += SITE_GRID) {
    await breathe();
    if (isCommandCancelled()) return null;
    for (let dz = -SITE_REACH; dz <= SITE_REACH; dz += SITE_GRID) {
      const start = standSpot(around.offset(dx, 0, dz));
      if (!start) continue;
      for (const dir of DIRECTIONS) {
        const plan = shelterPlan(start, dir, room, depth);
        candidates.push({ start, dir, plan, gaps: shellGaps(plan.shell, plan.roomStart.y + room.height, (p) => bot.blockAt(p)), worth: 0 });
      }
    }
  }
  if (candidates.length === 0) return null;
  const cut = Math.max(BURIED_GAPS, Math.min(...candidates.map((c) => c.gaps)));
  const buried = candidates.filter((c) => c.gaps <= cut);
  // The ore only for the buried ones (the expensive part)
  for (const c of buried) {
    c.worth = value(c.plan.exit, c.dir);
    await breathe();
    if (isCommandCancelled()) return null;
  }
  for (const c of pickOrder(buried, candidates.filter((c) => c.gaps > cut))) {
    await breathe();
    if (isCommandCancelled()) return null;
    if (!c.plan.cells.every((cell) => tunnelBlocked(cell) === null)) continue;
    if (!accept(c.plan.exit, c.dir, c.start)) continue;
    console.log(`Shelter site at ${c.start} going ${c.dir}: ${c.gaps} blocks to build, its mine's plan reaches ore worth ${c.worth} (best of ${buried.length} buried spots and ways, ${candidates.length} weighed).`);
    return { start: c.start, dir: c.dir };
  }
  return null;
}

/**
 * The order to try sites in: the buried ones by ore (most first, then the
 * least to build), then the rest by the least to build. Pure.
 */
export function pickOrder<T extends { gaps: number; worth: number }>(buried: T[], rest: T[]): T[] {
  return [...[...buried].sort((a, b) => b.worth - a.worth || a.gaps - b.gaps), ...[...rest].sort((a, b) => a.gaps - b.gaps)];
}

/** The latest shelter place in this dimension (finished or not). */
export function shelterPlace(includeUnfinished: boolean) {
  const dim = currentDimension();
  return getPlaces("basement")
    .filter((p) => p.dimension === dim && (includeUnfinished || p.details?.["incomplete"] !== true))
    .at(-1);
}

/** A shelter it started digging and didn't finish (cut off, or the bot restarted). */
function unfinished(): { start: Vec3; dir: DirectionType } | null {
  const room = shelterPlace(true);
  if (room?.details?.["incomplete"] !== true) return null;
  const start = room.details["start"] as Pos | undefined;
  const dir = room.details["direction"] as DirectionType | undefined;
  if (!start || !dir || bot.entity.position.distanceTo(new Vec3(start.x, start.y, start.z)) > BASE_NEAR) return null;
  return { start: new Vec3(start.x, start.y, start.z), dir };
}

/** Counts a failed patch on the unfinished shelter; returns how many so far. */
async function noteFailedPatch(start: Vec3, dir: DirectionType, room: RoomSize, depth: number): Promise<number> {
  const tries = ((shelterPlace(true)?.details?.["patchTries"] as number | undefined) ?? 0) + 1;
  await saveShelter(start, dir, room, depth, true, tries);
  return tries;
}

/** Saves the shelter (its stand cell, with every spot in it); `incomplete` until dug. */
async function saveShelter(start: Vec3, dir: DirectionType, room: RoomSize, depth: number, incomplete: boolean, patchTries = 0): Promise<void> {
  const plan = shelterPlan(start, dir, room, depth);
  const dim = currentDimension();
  await forgetPlaces((p) => p.kind === "basement" && p.dimension === dim && p.details?.["incomplete"] === true);
  await addPlace({
    kind: "basement",
    name: "shelter",
    dimension: dim,
    ...plain(plan.stand),
    details: {
      incomplete,
      patchTries,
      start: plain(start),
      direction: dir,
      room,
      depth,
      door: plain(plan.entrance),
      seal: plan.seal.map(plain),
      exit: plain(plan.exit),
      chests: plan.chests.map(plain),
      furnace: plain(plan.furnace),
      table: plain(plan.table),
      bed: plain(plan.bed),
      bedStand: plain(plan.bedStand),
    },
  });
}

/**
 * Build at a nearby explicit base or in a surveyed home area. A dig that was cut off carries on with the same stairs.
 * @param roomSize The size of the room to build.
 * @param tunnelDepth The depth of the tunnel to dig.
 */
export async function buildShelter(roomSize: RoomSize = DEFAULT_ROOM, tunnelDepth: number = DEFAULT_DEPTH): Promise<ActionResult> {
  if (shelterPlace(false)) {
    const known = shelterPlace(false)!;
    const block = bot.blockAt(new Vec3(known.x, known.y, known.z));
    // Already have one (and it's still there): mend it if it needs it
    if (!block || block.boundingBox !== "block" || roomDirt(block.position)) return shelterIntact() ? ok() : repairShelter();
  }
  console.log(`Building a shelter to survive the night...`);
  if (!(await ensurePickaxe())) return fail("no_tool", "no pickaxe to dig a shelter");

  let site = unfinished();
  const resuming = site !== null;
  let surveyed = false;
  if (!site) {
    const base = getBaseLocation();
    const baseHere = base && bot.entity.position.distanceTo(new Vec3(base.x, base.y, base.z)) <= BASE_NEAR;
    if (baseHere) {
      site = chooseSite(new Vec3(base.x, base.y, base.z).floored(), roomSize, tunnelDepth);
      if (!site) return fail("not_found", "no spot with open sky and plain ground at the base");
    } else {
      surveyed = true;
      const { findHomeArea, goToHomeSite, suitableEntrance } = await import("../skills/homeSite");
      if (!(await goToHomeSite())) {
        if (isCommandCancelled()) return fail("aborted", "stopped");
        if (getMemory().homeSite) await updateMemory({ homeSite: undefined });
        const search = await findHomeArea(() => chooseSite(bot.entity.position.floored(), roomSize, tunnelDepth, suitableEntrance) !== null);
        if (!search.ok) return search;
      }
      const at = getMemory().homeSite;
      if (!at || isCommandCancelled()) return fail("aborted", "stopped");
      const center = new Vec3(at.x, at.y, at.z);
      const { oresAround, oreValue } = await import("../skills/siteOres");
      const ores = await oresAround(center);
      if (!ores || isCommandCancelled()) return fail("aborted", "stopped");
      site = await chooseFirstHome(center, roomSize, tunnelDepth, suitableEntrance, (exit, d) => oreValue(exit, d, ores).worth);
      if (isCommandCancelled()) return fail("aborted", "stopped");
      if (!site) {
        await updateMemory({ homeSite: undefined });
        return fail("not_found", "no safe entrance left here, looking for another home");
      }
      const plan = shelterPlan(site.start, site.dir, roomSize, tunnelDepth);
      const got = oreValue(plan.exit, site.dir, ores);
      console.log(`Shelter site: its mine's tunnels pass ${got.count} ore blocks (of ${ores.length} known round here).`);
    }
  }
  const { start, dir } = site;
  const plan = shelterPlan(start, dir, roomSize, tunnelDepth);
  const walked = await goTo(new pf.goals.GoalBlock(start.x, start.y, start.z));
  if (isCommandCancelled() || wasStopped(walked)) return fail("aborted", "stopped");
  if (!walked.ok || !bot.entity.position.floored().equals(start)) {
    if (surveyed) {
      // A fresh survey from the same spot would pick the same unreachable stairs.
      await updateMemory({ homeSite: undefined, homeSearch: { rejected: { x: start.x, z: start.z } } });
    }
    return walked.ok ? fail("unreachable", "could not reach the shelter entrance") : walked;
  }
  if (!resuming) {
    await saveShelter(start, dir, roomSize, tunnelDepth, true);
    report("Digging a shelter for the night.");
  }

  // Already dug out (a retry after patching failed): straight to patching
  const dugOut = resuming && plan.cells.every((c) => knownBlock(c)?.boundingBox === "empty");
  if (!dugOut) {
    // Dig the diagonal tunnel
    if (!(await digDiagonalTunnel(dir, tunnelDepth, { width: 1, height: STAIRS_HEIGHT }, start, "basementEntrance"))) {
      return fail("refused", "the stairs hit lava, water or something built");
    }
    // Build a doorway at the entrance to basement (end of tunnel)
    await digDoorway(plan.enter, dir);
    // Create the room at the end of the tunnel
    await digRoom(plan.roomStart, roomSize, dir);
    // Make a doorway on another side of the room: the mine starts there
    await digDoorway(plan.exit.minus(ALONG[dir]), dir);
  }
  // Gravel or sand over the room falls in when the ground under it is dug
  // (game test: a row of gravel lay along one wall of the new room)
  await digOutFallenInRoom(plan);
  // Pick up what it dug (the dirt and stone to patch with), then make the
  // shell solid, and only then count the shelter as done; otherwise the next
  // try carries on at the same spot
  await pickupNearbyItems(bot);
  // Short of filler for the gaps: dirt it can see first
  const gaps = plan.shell.filter((p) => knownBlock(p) && (knownBlock(p)!.boundingBox !== "block" || isTreeBlock(knownBlock(p)!.name))).length;
  const filler = bot.inventory.items().filter((i) => PATCH_FILLERS.includes(i.name) || catalog().isPlanks(i.name)).reduce((c, i) => c + i.count, 0);
  if (gaps > filler) await collectBlock("dirt", gaps - filler + 4, 16, { seenOnly: true, only: noPitAt });
  const patched = await patchShell(plan.shell, plan.cells);
  if (!patched.ok) {
    // Twice and still gaps: this site won't do; the next try picks another
    const tries = await noteFailedPatch(start, dir, roomSize, tunnelDepth);
    if (tries >= 2) {
      const dim = currentDimension();
      await forgetPlaces((p) => p.kind === "basement" && p.dimension === dim && p.details?.["incomplete"] === true);
      console.log(`Shelter at ${start} couldn't be closed up after ${tries} tries; I'll pick another spot.`);
    }
    return patched;
  }
  await saveShelter(start, dir, roomSize, tunnelDepth, false);
  protectShelter();
  console.log(`Shelter dug: stairs from ${start} going ${dir}, room from ${plan.roomStart}, exit at ${plan.exit}.`);
  await putInDoor(plan.entrance);
  // And one in the back doorway, to the mine: what comes up the mine stays out
  await putInDoor(plan.exit);
  await pickupNearbyItems(bot);
  return ok();
}

/** Its finished shelter's plan (null without one). */
export function myShelterPlan(): { room: NonNullable<ReturnType<typeof shelterPlace>>; plan: ReturnType<typeof shelterPlan> } | null {
  const room = shelterPlace(false);
  const start = room?.details?.["start"] as Pos | undefined;
  const dir = room?.details?.["direction"] as DirectionType | undefined;
  if (!room || !start || !dir) return null;
  const plan = shelterPlan(start, dir, (room.details?.["room"] as RoomSize | undefined) ?? DEFAULT_ROOM, (room.details?.["depth"] as number | undefined) ?? DEFAULT_DEPTH);
  return { room, plan };
}

/** Its shelter's layout: the top of its stairs (on the surface), the room's cells, the shell around them and the walls' tops over its doors. */
export function shelterLayout(): { start: Pos; room: Vec3[]; shell: Vec3[]; overDoors: Vec3[] } | null {
  const mine = myShelterPlan();
  const start = mine?.room.details?.["start"] as Pos | undefined;
  if (!mine || !start) return null;
  return { start, room: mine.plan.room, shell: mine.plan.shell, overDoors: mine.plan.overDoors };
}

// The inside-the-shelter answer, kept a second (the reflexes ask every 150 ms)
let insideCache: { at: number; key: string; inside: boolean } | null = null;

/**
 * True when `p` (its feet) is in its shelter's room and the shelter is whole
 * (walls, roof, floor, doors): nothing outside can reach it, and it can reach
 * nothing outside. Game test: creepers pressed against the shelter wall took
 * turns holding the bot's body before its night routine had said it was shut in.
 */
export function inShelterRoom(p: Pos): boolean {
  const key = cellKey({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) });
  if (insideCache && insideCache.key === key && Date.now() - insideCache.at < 1_000) return insideCache.inside;
  const mine = myShelterPlan();
  const inside = mine !== null && mine.plan.room.some((c) => cellKey(c) === key) && shelterIntact();
  insideCache = { at: Date.now(), key, inside };
  return inside;
}
// The reflexes count it as shut in only while it stands in the room (review)
setShelterRoomCheck(inShelterRoom);

/** A shell cell that needs building: open, or a tree's leaves or log (one holding up sand or gravel stays). */
function shellHole(p: Vec3): boolean {
  const b = knownBlock(p);
  if (!b) return false; // not loaded: nothing to say
  // Open (air or liquid); a torch or a ladder on the wall isn't a hole
  if (["air", "cave_air", "void_air", "water", "lava"].includes(b.name)) return true;
  if (b.boundingBox !== "block") return false;
  return isTreeBlock(b.name) && !FALLING.has(knownBlock(p.offset(0, 1, 0))?.name ?? "");
}

/**
 * True when its shelter is as the plan says now: walls, roof and floor
 * solid, a wooden door in both doorways (the entrance, and the back one to
 * the mine). What it can't see (not loaded) counts as fine. Owner: after a
 * creeper blows a wall out, or when a new version of the plan adds
 * something (the mine door), it notices and fixes it.
 */
export function shelterIntact(): boolean {
  const mine = myShelterPlan();
  if (!mine) return true;
  const { plan } = mine;
  if (plan.shell.some(shellHole)) return false;
  if (plan.room.some(roomDirt)) return false;
  if (fallenInRoom(plan).length > 0) return false;
  // (the stairs' first cell is the top step, at the surface)
  if (plan.stairs.some((c) => stairBlocked(c, plan.stairs[0]!.y))) return false;
  for (const at of [plan.entrance, plan.exit]) {
    const b = knownBlock(at);
    if (b && !isWoodenDoor(b.name)) return false;
  }
  return true;
}

/**
 * A stairs cell below the surface filled with fallen or natural ground
 * (gravel, dirt, stone). Never anything built (the owner's trapdoor, gate,
 * lantern or chest on the stairs: review), nor the open air over the top
 * steps, nor a keep-out area.
 */
function stairBlocked(p: Vec3, surfaceY: number): boolean {
  if (forbiddenAt(p)) return false;
  const b = knownBlock(p);
  if (b === null) return false;
  // Its own furniture in its stairs, the top step too (owner: the exit is
  // untouchable; a furnace it put on the first step shut it in)
  if (OWN_FURNITURE.test(b.name)) return true;
  if (p.y >= surfaceY) return false;
  return b.boundingBox === "block" && isNatural(b.name) && !isWoodenDoor(b.name);
}

// What it puts down itself when it needs one (a table to craft at, a furnace
// to cook in): taken out of its stairs when one ended up there (a chest
// stays: it may be the owner's, and breaking it spills it)
const OWN_FURNITURE = /^(crafting_table|furnace|smoker|blast_furnace)$/;

/** The room's cells and its doorways (feet and head), where nothing may lie. */
const roomAndDoorways = (plan: ReturnType<typeof shelterPlan>): Vec3[] => [
  ...plan.room,
  ...[plan.entrance, plan.exit].flatMap((d) => [d, d.offset(0, 1, 0)]),
];

/** Gravel or sand lying in its room or doorways (fallen in from above). `at`: the block at a spot. */
export function fallenInRoom(plan: ReturnType<typeof shelterPlan>, at: (p: Vec3) => { name: string } | null = knownBlock): Vec3[] {
  return roomAndDoorways(plan).filter((c) => FALLING.has(at(c)?.name ?? ""));
}

// Dirt steps and their supports can grow grass. Only the recorded fills
// inside the room belong to this repair, never its walls or doorway seals.
function roomDirt(p: Vec3): boolean {
  if (!/^(dirt|coarse_dirt|grass_block)$/.test(knownBlock(p)?.name ?? "") ||
      currentDimension() !== "overworld" || !isPlug(p) || forbiddenAt(p)) return false;
  return NEIGHBOURS.every(d => {
    const b = knownBlock(p.plus(d));
    return b && !/^(water|lava|bubble_column)$/.test(b.name) && !hasWaterIn(b);
  });
}

async function clearRoomDirt(plan: ReturnType<typeof shelterPlan>): Promise<number> {
  let cleared = 0;
  const visible = (p: Vec3) => {
    const block = knownBlock(p);
    return block && canSee(bot.world as unknown as SightWorld, bot.entity.position.offset(0, 1.62, 0), block, REACH);
  };
  const dirt = plan.room.filter(roomDirt).sort((a, b) => b.y - a.y);
  while (dirt.length && !isCommandCancelled()) {
    const i = dirt.findIndex(visible);
    if (i < 0) break;
    const p = dirt.splice(i, 1)[0]!;
    const dug = await breakBlock(p, { stillWanted: () => roomDirt(p) && !!visible(p) });
    if (dug.ok && !dug.value.alreadyGone && /air$/.test(knownBlock(p)?.name ?? "")) cleared++;
  }
  if (cleared) {
    await forgetOpenRoomPlugs(plan);
    console.log(`Shelter: removed ${cleared} dirt blocks left by a tunnel.`);
  }
  return cleared;
}

// Someone may already have cleared the room. A later block there is theirs.
async function forgetOpenRoomPlugs(plan: ReturnType<typeof shelterPlan>): Promise<void> {
  if (currentDimension() !== "overworld") return;
  const plugs = getMemory().plugs;
  if (!plugs?.length) return;
  const open = new Set(plan.room.filter(p => /air$/.test(knownBlock(p)?.name ?? "")).map(cellKey));
  const kept = plugs.filter(p => !open.has(cellKey(p)));
  if (kept.length !== plugs.length) await updateMemory({ plugs: kept });
}

// Rounds of digging out what fell (more can come down from above each time)
const FALLEN_ROUNDS = 8;

/**
 * Digs out the gravel and sand fallen into its room, the top of each column
 * first, again while more comes down; the roof's hole it leaves is patched
 * with the rest of the shell. How many it dug.
 */
async function digOutFallenInRoom(plan: ReturnType<typeof shelterPlan>): Promise<number> {
  let dug = 0;
  for (let round = 0; round < FALLEN_ROUNDS && !isCommandCancelled(); round++) {
    const fallen = fallenInRoom(plan).sort((a, b) => b.y - a.y);
    if (fallen.length === 0) break;
    for (const c of fallen) {
      if (isCommandCancelled()) break;
      if (FALLING.has(knownBlock(c)?.name ?? "") && (await breakBlockAt(c.x, c.y, c.z))) dug++;
    }
    await new Promise<void>((r) => setTimeout(r, 800)); // what's over it lands
  }
  if (dug > 0) {
    console.log(`Shelter: dug ${dug} block${dug === 1 ? "" : "s"} of gravel or sand out of my room.`);
    await pickupNearbyItems(bot);
  }
  return dug;
}

/** Fills the gaps round its room and stairs, getting dirt for it when it's short. */
async function fillShellGaps(plan: ReturnType<typeof shelterPlan>): Promise<ActionResult> {
  const gaps = plan.shell.filter(shellHole).length;
  if (gaps === 0) return ok();
  const filler = bot.inventory.items().filter((i) => PATCH_FILLERS.includes(i.name) || catalog().isPlanks(i.name)).reduce((c, i) => c + i.count, 0);
  if (gaps > filler) await collectBlock("dirt", gaps - filler + 4, 16, { seenOnly: true, only: noPitAt });
  return patchShell(plan.shell, plan.cells);
}

/** Goes home and mends the shelter: fills holes in its walls, roof and floor, and puts in any missing door. */
export async function repairShelter(): Promise<ActionResult> {
  const mine = myShelterPlan();
  if (!mine) return ok();
  const { room, plan } = mine;
  const holes = plan.shell.filter(shellHole).length;
  const doors = [plan.entrance, plan.exit].filter((at) => !isWoodenDoor(knownBlock(at)?.name ?? "")).length;
  const blocked = plan.stairs.filter((c) => stairBlocked(c, plan.stairs[0]!.y));
  const fallen = fallenInRoom(plan).length;
  const dirt = plan.room.filter(roomDirt).length;
  report(`Fixing my shelter: ${[holes ? `${holes} blocks of wall, roof or floor` : "", blocked.length ? `${blocked.length} blocks in my stairs` : "", fallen ? `${fallen} blocks of gravel or sand fallen into my room` : "", dirt ? "dirt from a tunnel in my room" : "", doors ? `${doors} door${doors > 1 ? "s" : ""}` : ""].filter(Boolean).join(" and ")}.`);
  // Blocks in the stairs dug out first, from the top down (the way home);
  // its own furniture there picked up (it's put somewhere else when needed)
  for (const c of [...blocked].sort((a, b) => b.y - a.y)) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    const furniture = OWN_FURNITURE.test(knownBlock(c)?.name ?? "");
    if (furniture) await goTo(new pf.goals.GoalNear(c.x, c.y, c.z, 3));
    await breakBlockAt(c.x, c.y, c.z);
    if (furniture) await pickupNearbyItems(bot, 4);
  }
  let home = await walkHome(room);
  // The aisle itself can be blocked. Open it from whichever door is near.
  if (!home.ok && !wasStopped(home) && dirt && await clearRoomDirt(plan)) home = await walkHome(room);
  // Its stairs' floor blown out (a creeper by the door): there's no way in
  // till the gaps are filled, from up here
  if (!home.ok && !wasStopped(home) && plan.shell.some(shellHole)) {
    console.log(`Shelter: no way in (${describeFailure(home)}); filling the gaps first.`);
    const patched = await fillShellGaps(plan);
    if (!patched.ok) return patched;
    home = await walkHome(room);
  }
  if (!home.ok) return home;
  if (dirt) await clearRoomDirt(plan);
  if (fallen > 0) await digOutFallenInRoom(plan);
  // (digging out what fell can open the roof over it: counted again)
  const patched = await fillShellGaps(plan);
  if (!patched.ok) return patched;
  for (const at of [plan.entrance, plan.exit]) await putInDoor(at);
  protectShelter();
  return shelterIntact() ? ok() : fail("refused", "my shelter still isn't whole");
}

// What it patches walls with: dirt first (stone and wood are for tools)
// What it builds missing walls, roof and floor with: dirt, any stone, then
// wood (owner: any of these does; there won't always be a perfect spot)
const PATCH_FILLERS = ["dirt", "coarse_dirt", "cobblestone", "cobbled_deepslate", "andesite", "diorite", "granite", "tuff", "netherrack"];
const fillerFor = (): string | null =>
  PATCH_FILLERS.find((n) => bot.inventory.items().some((i) => i.name === n)) ??
  bot.inventory.items().find((i) => catalog().isPlanks(i.name))?.name ??
  null;

/**
 * Fills every gap in the shell, from the ones next to something solid
 * outwards (a gap in the roof over open air has nothing to be placed
 * against until its neighbour is filled). Fails, naming the gaps, if it runs
 * out of filler or can't place. `inside` is what must stay open (stairs,
 * doorways, room): a gap with nothing solid next to it (a blown-out floor
 * over a cave) first gets a block beside it, outside the shelter, to be placed against.
 */
async function patchShell(shell: Vec3[], inside: Vec3[] = []): Promise<ActionResult> {
  const kept = new Set(inside.map(cellKey));
  const inShell = new Set(shell.map(cellKey));
  // A tree's leaves and logs count as gaps: each is broken out and built over
  // in one go when its turn comes (placing breaks what's in the way), so
  // running out of filler never leaves more holes than there were. A log
  // with sand or gravel on it stays: breaking it drops that into the room.
  const holdsUpFalling = (p: Vec3): boolean => FALLING.has(knownBlock(p.offset(0, 1, 0))?.name ?? "");
  const solid = (p: Vec3): boolean => {
    const b = knownBlock(p);
    return b?.boundingBox === "block" && (!isTreeBlock(b.name) || holdsUpFalling(p));
  };
  // A hillside's open side goes up from the floor a layer per pass, then the roof closes in
  for (let pass = 0; pass < 12; pass++) {
    const gaps = shell.filter((p) => knownBlock(p) && !solid(p));
    if (gaps.length === 0) return ok();
    // This pass: gaps that have a solid neighbour to place against
    const placeable = gaps.filter((p) => NEIGHBOURS.some((n) => solid(p.plus(n))));
    if (placeable.length === 0) {
      // Open air all round the gap: put a block in the open cell beside it that has something to stand against
      const support = gaps
        .flatMap((g) => NEIGHBOURS.map((n) => g.plus(n)))
        .find((c) => !kept.has(cellKey(c)) && !inShell.has(cellKey(c)) && ["air", "cave_air"].includes(knownBlock(c)?.name ?? "") && NEIGHBOURS.some((n) => solid(c.plus(n))));
      const how = fillerFor();
      if (!support || !how) break;
      const put = await placeBlockResult(how, support.x, support.y, support.z, "side");
      if (!put.ok) {
        console.log(`Couldn't put a block under the shelter wall at ${support}: ${describeFailure(put)}`);
        break;
      }
      continue;
    }
    for (const p of placeable) {
      if (isCommandCancelled()) return fail("aborted", "stopped");
      let filler = fillerFor();
      // Out of dirt and stone: planks from a log it carries
      if (!filler && bot.inventory.items().some((i) => catalog().isLog(i.name))) {
        const log = bot.inventory.items().find((i) => catalog().isLog(i.name))!;
        const planks = catalog().planksFor(log.name);
        if (planks) {
          const { craftNow } = await import("./craftPlanner");
          await craftNow(planks, 4);
        }
        filler = fillerFor();
      }
      if (!filler) return fail("missing_items", `nothing to build my shelter's walls with (${gaps.length} gaps)`);
      const placed = await placeBlockResult(filler, p.x, p.y, p.z, "side");
      if (!placed.ok) console.log(`Couldn't fill the shelter wall at ${p}: ${describeFailure(placed)}`);
    }
  }
  const left = shell.filter((p) => knownBlock(p) && !solid(p));
  if (left.length > 0) return fail("refused", `my shelter's walls still have ${left.length} gaps (first at ${left[0]})`);
  console.log("Shelter walls, roof and floor are solid.");
  return ok();
}

/**
 * The wooden door it can make from the wood it carries: the kind it has
 * enough of (a door takes 6 planks of one wood; a log makes 4). Null when no
 * one kind is enough (a few birch planks and oak logs make no birch door: it
 * went on chopping oak for a birch door, fresh-world test).
 */
function doorForMyWood(): string | null {
  const c = catalog();
  const planks = new Map<string, number>();
  for (const i of bot.inventory.items()) {
    const kind = c.isPlanks(i.name) ? i.name : c.isLog(i.name) ? c.planksFor(i.name) : null;
    if (!kind) continue;
    planks.set(kind, (planks.get(kind) ?? 0) + (c.isPlanks(i.name) ? i.count : i.count * 4));
  }
  return (
    [...planks.entries()]
      .filter(([, n]) => n >= 6)
      .sort((a, b) => b[1] - a[1])
      .map(([kind]) => kind.replace(/_planks$/, "_door"))
      .find((door) => bot.registry.itemsByName[door] !== undefined) ?? null
  );
}

/** Makes a wooden door and puts it in the entrance doorway (no door: the night seal is used instead). */
async function putInDoor(at: Vec3): Promise<void> {
  if (isWoodenDoor(knownBlock(at)?.name ?? "")) return;
  const carriedDoor = bot.inventory.items().find((i) => isWoodenDoor(i.name));
  // Not enough of any one wood: 2 logs of whatever grows nearby first
  if (!carriedDoor && !doorForMyWood()) {
    const { gatherWood } = await import("./gatherWood");
    await gatherWood(2);
  }
  const door = carriedDoor?.name ?? doorForMyWood() ?? "oak_door";
  if (!carriedDoor) {
    const { acquire } = await import("../skills/acquire");
    const { liveWorld } = await import("../skills/world");
    const made = await acquire(door, 1, liveWorld);
    if (!made.ok) {
      console.log(`No door for the shelter (${describeFailure(made)}); I'll close it with blocks at night.`);
      return;
    }
  }
  // Both of the door's cells cleared first: the night seal is two blocks, and
  // with its top block still there the server refused the door again and
  // again ("still air", game test); and something solid under it to stand on
  const top = at.offset(0, 1, 0);
  for (const cell of [top, at]) {
    const b = knownBlock(cell);
    if (b && b.boundingBox === "block" && !isWoodenDoor(b.name)) await breakBlockAt(cell.x, cell.y, cell.z);
  }
  const floor = at.offset(0, -1, 0);
  if (knownBlock(floor) && knownBlock(floor)!.boundingBox !== "block") {
    const filler = fillerFor();
    if (filler) await placeBlockResult(filler, floor.x, floor.y, floor.z);
  }
  // Out of the doorway first: its own body there makes the server refuse the
  // door (game test: refused again and again by the doorway)
  await goTo(new pf.goals.GoalCompositeAll([new pf.goals.GoalNear(at.x, at.y, at.z, 4), new pf.goals.GoalInvert(new pf.goals.GoalNear(at.x, at.y, at.z, 1))]));
  const placed = await placeBlockResult(door, at.x, at.y, at.z);
  console.log(placed.ok ? `Put a door in my shelter at ${at}.` : `Couldn't put the door in (${describeFailure(placed)}); I'll close it with blocks at night.`);
}

const cellsOf = (room: { details?: Record<string, unknown> }, key: string): Pos[] => {
  const v = room.details?.[key];
  return Array.isArray(v) ? (v as Pos[]) : v ? [v as Pos] : [];
};

/** True in or right by its shelter's room. */
export function atHome(): boolean {
  const room = shelterPlace(false);
  return room !== undefined && !!bot.entity && bot.entity.position.distanceTo(new Vec3(room.x, room.y, room.z)) <= 8;
}

/** Where its shelter's stairs start, up on the ground, and the way that leads away from them; null without one. */
export function shelterEntrance(): (Pos & { away: Vec3 }) | null {
  const room = shelterPlace(false);
  const start = room?.details?.["start"] as Pos | undefined;
  const dir = room?.details?.["direction"] as DirectionType | undefined;
  return start && dir ? { ...start, away: ALONG[dir].scaled(-1) } : null;
}

/** The spots in its shelter (null without one). */
export function shelterSlots(): {
  stand: Pos;
  chests: Pos[];
  furnace: Pos | null;
  table: Pos | null;
  bed: Pos | null;
  bedStand: Pos | null;
  exit: Pos | null;
  direction: DirectionType | null;
} | null {
  const room = shelterPlace(false);
  if (!room) return null;
  return {
    stand: { x: room.x, y: room.y, z: room.z },
    chests: cellsOf(room, "chests"),
    furnace: cellsOf(room, "furnace")[0] ?? null,
    table: cellsOf(room, "table")[0] ?? null,
    bed: cellsOf(room, "bed")[0] ?? null,
    bedStand: cellsOf(room, "bedStand")[0] ?? null,
    exit: cellsOf(room, "exit")[0] ?? null,
    direction: (room.details?.["direction"] as DirectionType | undefined) ?? null,
  };
}

/** Walks into its shelter's room, the way a player goes home (by the top of its stairs). */
// Deeper than this under its home, home is only by its mine's stairs
const DEEP_BELOW_HOME = 12;

async function walkHome(room: { x: number; y: number; z: number; details?: Record<string, unknown> }, notByMine = false): Promise<ActionResult> {
  // The way a player goes home: to the top of its stairs first (from far off
  // in legs), then down them and in. One path search straight into the
  // room "took too long to decide" from 15 blocks away (fresh-world test):
  // it weighed digging down through the ground everywhere
  const top = room.details?.["start"] as Pos | undefined;
  // Already under ground near home (the room, or down its mine): straight
  // there, not out to the surface and back in
  // (under rock or in its own passages: a hillside can be lower than its home)
  const here = bot.entity.position;
  const inside = Math.hypot(here.x - room.x, here.z - room.z) <= 32 && here.y < (top?.y ?? Infinity) - 1 && (underRock(here) || inOwnPassage(here));
  // Down in its mine: up its own stairs first (they lead to the back door),
  // not a new way dug up through the rock (game test)
  // (anywhere below its home: its stairs may have turned far off across, game
  // test: 54 blocks out it never tried them and a plain walk found no path;
  // the climb itself checks it's near its stairs)
  if (here.y < room.y - 2 && !notByMine) {
    const { backToMyMine, byMyStairs, climbMineStairs, isTrapped, minePlace } = await import("../skills/mine");
    // Out in the open (a valley lower than its home): over the land, by the door
    const outside = minePlace(here)?.where === "out";
    // Trapped in a cave off its mine: to the closest part of its mine, then
    // up its stairs like any other way home from below; no other way is dug
    // (but with nothing to dig with, the plain way home is all there is)
    if (isTrapped(here) && !(await backToMyMine())) {
      if (isCommandCancelled()) return fail("aborted", "stopped");
      const { TIER, toolTier } = await import("../skills/capabilities");
      if (toolTier("pickaxe") >= TIER.wooden) return fail("unreachable", "I can't dig my way to my mine from here");
      if ((await import("../skills/endgame/stronghold")).inStrongholdApproach(true)) return fail("unreachable", "I need a pick to climb back to shore");
      console.log("On the way to my shelter: no pickaxe to dig to my mine with; the plain way home.");
      return walkHome(room, true);
    }
    const up = !outside && (await climbMineStairs());
    // Deep down by its mine and its stairs out of reach: no new way dug home
    // through the rock (it digs for minutes toward the shelter and can come
    // out anywhere); far from its mine (a cave elsewhere), the plain way home
    const p = bot.entity.position;
    if (!outside && !up && p.y < room.y - DEEP_BELOW_HOME && byMyStairs(p)) return fail("unreachable", "I can't get back onto my mine's stairs from here");
  }
  if (top && !inside) {
    const atTop = (): boolean => bot.entity.position.distanceTo(new Vec3(top.x + 0.5, top.y, top.z + 0.5)) <= 1.5;
    if (bot.entity.position.distanceTo(new Vec3(top.x, top.y, top.z)) > 16) {
      const { travelToResult } = await import("./movement");
      const near = await travelToResult(() => ({ x: top.x, y: top.y, z: top.z }), { range: 2 });
      if (!near.ok) console.log(`On the way to my shelter: ${describeFailure(near)}.`);
    }
    if (!atTop()) {
      const stairs = await goTo(new pf.goals.GoalBlock(top.x, top.y, top.z));
      if (!stairs.ok) console.log(`Couldn't get to the top of my shelter's stairs: ${describeFailure(stairs)}; going straight in.`);
    }
  }
  const reached = await goTo(new pf.goals.GoalBlock(room.x, room.y, room.z));
  if (reached.ok) {
    const home = myShelterPlan();
    if (home) await forgetOpenRoomPlugs(home.plan);
  }
  return reached;
}

/** Walks into its shelter's room by the top of its stairs (no doors shut): the way down to its mine too. `notByMine`: the ordinary way, never first to its mine. */
export async function walkIntoShelter(notByMine = false): Promise<ActionResult> {
  const room = shelterPlace(false);
  if (!room) return fail("not_found", "no shelter");
  return walkHome(room, notByMine);
}

/** Goes into the shelter (to the stand cell) and shuts the door, or closes the doorway with blocks. */
export async function enterShelter(): Promise<ActionResult> {
  const room = shelterPlace(false);
  if (!room) return fail("not_found", "no shelter");
  const walked = await walkHome(room);
  if (!walked.ok) return walked;
  // The mine's doorway: a door there too, when it carries one (a shelter
  // built before it had one; crafting makes doors in threes)
  const exitAt = cellsOf(room, "exit")[0];
  if (exitAt && knownBlock(exitAt)?.boundingBox === "empty" && bot.inventory.items().some((i) => isWoodenDoor(i.name))) {
    await putInDoor(new Vec3(exitAt.x, exitAt.y, exitAt.z));
  }
  // Both doors shut for the night (walking up to one out of reach first)
  for (const at of [exitAt, cellsOf(room, "door")[0]]) {
    const d = at ? knownBlock(at) : null;
    if (!at || !d || !isWoodenDoor(d.name) || d.getProperties()["open"] !== true) continue;
    if (!withinReach(at)) await goTo(new pf.goals.GoalNear(at.x, at.y, at.z, 2));
    const closed = await useBlock(knownBlock(at) ?? d);
    if (!closed.ok) console.log(`Couldn't close my shelter door at ${at.x}, ${at.y}, ${at.z}: ${describeFailure(closed)}`);
  }
  // Back to its spot in the room
  if (bot.entity.position.distanceTo(new Vec3(room.x + 0.5, room.y, room.z + 0.5)) > 1.5) await goTo(new pf.goals.GoalBlock(room.x, room.y, room.z));
  const doorAt = cellsOf(room, "door")[0];
  const door = doorAt ? knownBlock(doorAt) : null;
  if (door && isWoodenDoor(door.name)) return ok();
  for (const p of cellsOf(room, "seal")) {
    const here = knownBlock(p);
    if (!here) continue;
    if (here.boundingBox === "block") {
      markDoor(p, here.name); // already closed: still its door
      continue;
    }
    const filler = FILLERS.find((n) => bot.inventory.items().some((i) => i.name === n));
    if (!filler) return fail("missing_items", "nothing to close the doorway with");
    const placed = await placeBlockResult(filler, p.x, p.y, p.z, "side");
    // Its door: walking out ("come here" at night) may dig through it
    if (placed.ok) markDoor(p, placed.value.name);
  }
  return ok();
}

/** Opens a doorway closed with blocks again (in the morning); a wooden door just opens as it walks. */
export async function leaveShelter(): Promise<ActionResult> {
  const room = shelterPlace(false);
  if (!room) return ok();
  for (const p of cellsOf(room, "seal")) {
    const here = knownBlock(p);
    // Only its own blocks: never the door, never anything else
    if (!here || here.boundingBox !== "block" || !FILLERS.includes(here.name)) continue;
    const broken = await breakBlockAtResult(p.x, p.y, p.z);
    if (!broken.ok) return broken;
    forgetDoor(p);
  }
  return ok();
}

/** Its shelter's shell (walls, roof, floor) protected from walks and collecting; the doorway seal stays breakable. */
export function protectShelter(): void {
  const room = shelterPlace(false);
  const start = room?.details?.["start"] as Pos | undefined;
  const dir = room?.details?.["direction"] as DirectionType | undefined;
  if (!room || !start || !dir) return protectCells([]);
  const plan = shelterPlan(start, dir, (room.details?.["room"] as RoomSize | undefined) ?? DEFAULT_ROOM, (room.details?.["depth"] as number | undefined) ?? DEFAULT_DEPTH);
  const seal = new Set(cellsOf(room, "seal").map(cellKey));
  protectCells([...plan.shell.filter((p) => !seal.has(cellKey(p))), ...overburden(plan.cells, plan.shell, start.y + 3)]);
  setOwnPassages(plan.cells);
  // And the ground beside its tunnel and room, a few blocks either side, up
  // to over the surface: never dug by a walk; the way in is its door (game
  // test: the bucket milestone dug a shaft from the grass by its entrance
  // down to water, and its trips home from the mine came up it after)
  void import("../skills/mine")
    .then(({ mineGroundBand }) => setNoDig(mineGroundBand(plan.cells, start.y + 3), "shelter"))
    .catch((error: unknown) => console.error("Couldn't keep the ground round my shelter:", error));
}

// A retired mine no longer owns the active mine's passage mask. Its steps
// past the back door still need space for the climb out with stored gear.
export function shelterMineOpening(plan: ReturnType<typeof shelterPlan>, steps: Vec3[], band: Vec3[]): Vec3[] {
  if (!steps[0]?.equals(plan.exit)) return [];
  const ground = new Set(band.map(cellKey));
  for (const p of plan.shell) ground.delete(cellKey(p));
  return steps.slice(1).flatMap(p => [p, p.offset(0, 1, 0), p.offset(0, 2, 0)])
    .filter(p => ground.has(cellKey(p)));
}

/**
 * The holes in the ground beside its shelter (the no-dig band, up to the
 * surface it was dug from, `top`): open cells, lowest first, to fill so no
 * way in but its door is left. Water and lava aren't holes. Pure.
 */
export function shelterGroundHoles(band: Pos[], top: number, nameAt: (p: Pos) => string | null): Pos[] {
  return band
    .filter((p) => p.y <= top && /^(air|cave_air)$/.test(nameAt(p) ?? ""))
    .sort((a, b) => a.y - b.y);
}

// Holes filled at a time (a cave beside its room may be big)
const GROUND_MENDS = 48;
// Holes it couldn't get close enough to fill, by game day
const outOfReach = new Map<string, number>();

/** Fills the holes in the ground beside its shelter (a shaft a walk dug). How many it filled. */
export async function mendShelterGround(): Promise<number> {
  const room = shelterPlace(false);
  const start = room?.details?.["start"] as Pos | undefined;
  const dir = room?.details?.["direction"] as DirectionType | undefined;
  if (!room || !start || !dir || !bot.entity) return 0;
  const plan = shelterPlan(start, dir, (room.details?.["room"] as RoomSize | undefined) ?? DEFAULT_ROOM, (room.details?.["depth"] as number | undefined) ?? DEFAULT_DEPTH);
  const { mineGroundBand, formerStairs } = await import("../skills/mine");
  // Never its own passages (its mine's first steps run beside the room)
  const band = mineGroundBand(plan.cells, start.y - 1).filter((p) => !inOwnPassage(p));
  const old = getPlaces("mine").find(m => m.dimension === room.dimension && m.name === "first mine");
  const first = (old?.details?.["floors"] as { room: Pos }[] | undefined)?.[0]?.room;
  const steps = old?.details && first ? formerStairs(old, old.details, new Vec3(first.x, first.y, first.z)) : null;
  const keep = new Set(shelterMineOpening(plan, steps ?? [], band).map(cellKey));
  const holes = shelterGroundHoles(band.filter(p => !keep.has(cellKey(p))), start.y - 1,
    (p) => bot.blockAt(new Vec3(p.x, p.y, p.z))?.name ?? null).slice(0, GROUND_MENDS);
  if (holes.length === 0) return 0;
  const { ensureBlock } = await import("./digging");
  const { gameDay } = await import("../planner/diary");
  const open = new Set(plan.cells.map(cellKey));
  let filled = 0;
  for (const h of holes) {
    if (isCommandCancelled()) break;
    const c = new Vec3(h.x, h.y, h.z);
    if (outOfReach.get(cellKey(c)) === gameDay()) continue;
    if (bot.entity.position.distanceTo(c) > 4 && !(await goTo(new pf.goals.GoalNear(c.x, c.y, c.z, 3))).ok) continue;
    // (a pocket behind its walls: no way to it from the room, every day)
    if (bot.entity.position.distanceTo(c.offset(0.5, 0.5, 0.5)) > REACH) {
      outOfReach.set(cellKey(c), gameDay());
      console.log(`Home: the hole at ${c} beside my shelter is out of my reach; leaving it today.`);
      continue;
    }
    if (await ensureBlock(c, (p) => open.has(cellKey(p)), ["dirt", "cobblestone", "cobbled_deepslate"])) filled++;
  }
  if (filled > 0) console.log(`Home: filled ${filled} hole${filled === 1 ? "" : "s"} in the ground beside my shelter.`);
  return filled;
}

/**
 * The ground over its home: every cell above its stairs, doorways, room and
 * shell up to `top` (a few blocks over the surface), but its own open
 * cells. Walks never dig down into it from the grass (a walk home dug a
 * shaft into the back of the shelter, and a creeper came down it and blew
 * the furniture up, fresh-world test): they come in by the stairs. Pure.
 */
export function overburden(open: Vec3[], shell: Vec3[], top: number): Vec3[] {
  const openSet = new Set(open.map(cellKey));
  const highest = new Map<string, Vec3>();
  for (const c of [...open, ...shell]) {
    const k = `${c.x},${c.z}`;
    if (!highest.has(k) || highest.get(k)!.y < c.y) highest.set(k, c);
  }
  const cells: Vec3[] = [];
  for (const c of highest.values()) {
    for (let y = c.y + 1; y <= top; y++) {
      const cell = new Vec3(c.x, y, c.z);
      if (!openSet.has(cellKey(cell))) cells.push(cell);
    }
  }
  return cells;
}

/** After a restart: blocks closing the doorway are its door again (the walking rules may break them). */
export function rememberShelterDoor(): void {
  protectShelter();
  const room = shelterPlace(false);
  if (!room) return;
  for (const p of cellsOf(room, "seal")) {
    const here = knownBlock(p);
    if (here && here.boundingBox === "block" && FILLERS.includes(here.name)) markDoor(p, here.name);
  }
}


const FACE_NAMES: Array<[Vec3, string]> = [[new Vec3(1, 0, 0), "east"], [new Vec3(-1, 0, 0), "west"], [new Vec3(0, 0, 1), "south"], [new Vec3(0, 0, -1), "north"]];
const faceName = (v: Vec3): string | null => FACE_NAMES.find(([d]) => d.equals(v))?.[1] ?? null;

/**
 * Where it stands to put something in the room's side spot `spot`: the
 * middle of that same row (owner's setupTheShelter). Placed from there, a
 * chest faces the middle, so two chests side by side along a wall face the
 * same way and join into a double chest. Pure.
 */
export function rowStand(spot: Pos, stand: Pos, dir: DirectionType): Vec3 {
  const along = ALONG[dir];
  const d = new Vec3(spot.x - stand.x, spot.y - stand.y, spot.z - stand.z);
  const steps = d.x * along.x + d.z * along.z;
  return new Vec3(stand.x, stand.y, stand.z).plus(along.scaled(steps));
}

/** The way a chest in `spot` faces when placed from its row's middle (toward the bot), e.g. "west". */
export function chestFacing(spot: Pos, stand: Pos, dir: DirectionType): string | null {
  const from = rowStand(spot, stand, dir);
  const v = new Vec3(Math.sign(from.x - spot.x), 0, Math.sign(from.z - spot.z));
  return faceName(v);
}

/** A chest in `spot` facing the way the layout needs (wrong-facing chests never join into double chests). */
export function rightChest(spot: Pos, stand: Pos, dir: DirectionType): boolean {
  const b = knownBlock(spot);
  return b?.name === "chest" && b.getProperties()["facing"] === chestFacing(spot, stand, dir);
}

/**
 * The chest in this spot will do: facing the right way, or facing wrong but
 * with things in it (taking it out would spill them; it stays).
 */
export function chestInPlace(spot: Pos, stand: Pos, dir: DirectionType): boolean {
  if (rightChest(spot, stand, dir)) return true;
  if (knownBlock(spot)?.name !== "chest") return false;
  const known = (getMemory().chests ?? []).find((c) => c.x === spot.x && c.y === spot.y && c.z === spot.z);
  // Never looked into (it placed it) or known empty: safe to turn round
  return !(known?.contents === null || known === undefined || (Array.isArray(known.contents) && known.contents.length === 0));
}

/** Stands in the middle of the spot's row and puts `item` there (it must carry one). */
async function placeFromRow(item: string, spot: Pos, stand: Pos, dir: DirectionType): Promise<ActionResult> {
  if (isCommandCancelled()) return fail("aborted", "stopped");
  const from = rowStand(spot, stand, dir);
  const there = await goTo(new pf.goals.GoalBlock(from.x, from.y, from.z));
  if (!there.ok) return there;
  // On the floor under the spot: it looks across the row, so a chest faces the middle
  const placed = await placeBlockResult(item, spot.x, spot.y, spot.z, "bottom");
  return placed.ok ? ok() : placed;
}

/**
 * Puts a chest it carries in one of its shelter's own spots for them that's
 * free (one gone missing); null when there's none or it can't. Never one
 * more: its shelter filled up with chests stacked on its chests while the
 * chests and barrels in its buildings stood empty (what doesn't fit goes in
 * those, and its stores are spread out to them: skills/spreadStores).
 */
export async function placeHomeChest(): Promise<Pos | null> {
  const slots = shelterSlots();
  if (!slots?.direction) return null;
  const is = (p: Pos, name: string): boolean => knownBlock(p)?.name === name;
  const spot = slots.chests.find((p) => is(p, "air") || is(p, "cave_air"));
  if (!spot) return null;
  return (await placeFromRow("chest", spot, slots.stand, slots.direction)).ok ? spot : null;
}

/** Gets `n` of `item` into the inventory (the planner: wood, a table, crafting). */
async function carry(item: string, n: number): Promise<ActionResult> {
  const have = bot.inventory.items().filter((i) => i.name === item).reduce((c, i) => c + i.count, 0);
  if (have >= n) return ok();
  const { acquire } = await import("../skills/acquire");
  const { liveWorld } = await import("../skills/world");
  return acquire(item, n, liveWorld);
}

/**
 * The shelter's own table in its spot (made from what it carries if it has
 * none), so what it crafts at home it crafts inside. ok when it's there.
 */
export async function placeShelterTable(): Promise<ActionResult> {
  const slots = shelterSlots();
  if (!slots || !slots.direction) return fail("not_found", "no shelter");
  if (!slots.table || knownBlock(slots.table)?.name === "crafting_table") return ok();
  const table = await carry("crafting_table", 1);
  if (!table.ok) return table;
  const placed = await placeFromRow("crafting_table", slots.table, slots.stand, slots.direction);
  if (!placed.ok) return placed;
  await saveCraftingTableLocation(slots.table, currentDimension());
  return ok();
}

/**
 * Furnishes the shelter exactly as the owner's original setupTheShelter did:
 * first everything it needs (6 chests for 3 double chests, a furnace, a
 * crafting table), then, in this order, standing in the middle of each row:
 * row 0 the chests either side, row 1 the chests either side (they join the
 * first two), row 2 the furnace and the crafting table, rows 3 and 4 the last
 * double chest. The shelter always gets its own table, even with another one
 * outside (owner: one outside and one inside is fine). A chest facing the
 * wrong way (from an older layout) is taken out and put back right.
 */
export async function setupTheShelter(): Promise<ActionResult> {
  const slots = shelterSlots();
  if (!slots || !slots.direction) {
    console.error("Basement location is undefined.");
    return fail("not_found", "no shelter to set up");
  }
  const { stand, direction: dir, chests } = slots;
  // The original order: (1,0) (-1,0) | (1,1) (-1,1) | furnace (1,2), table (-1,2) | (1,3) | (1,4)
  const steps: Array<{ item: string; spot: Pos | null | undefined }> = [
    { item: "chest", spot: chests[0] },
    { item: "chest", spot: chests[2] },
    { item: "chest", spot: chests[1] },
    { item: "chest", spot: chests[3] },
    { item: "furnace", spot: slots.furnace },
    { item: "crafting_table", spot: slots.table },
    { item: "chest", spot: chests[4] },
    { item: "chest", spot: chests[5] },
  ];
  const done = (step: { item: string; spot: Pos | null | undefined }): boolean =>
    !step.spot || (step.item === "chest" ? chestInPlace(step.spot, stand, dir) : knownBlock(step.spot)?.name === step.item);

  // The shelter's own table first, in its spot: then everything else is
  // crafted at it, inside (game test, at night: it walked out to its table
  // on the surface and made 6 chests from all 48 of its planks, with none
  // left for the shelter's table, and the night's work stopped there)
  const table = await placeShelterTable();
  if (!table.ok) return table;
  const todo = steps.filter((step) => !done(step));

  // Prepare resources first: each trip to a table is a trip out of the shelter
  for (const item of ["crafting_table", "furnace", "chest"]) {
    const n = todo.filter((t) => t.item === item && knownBlock(t.spot!)?.name !== item).length;
    if (n === 0) continue;
    const got = await carry(item, n);
    if (!got.ok) return got;
  }

  for (const { item, spot } of todo) {
    // A chest the wrong way round: out, and back in facing the middle
    if (item === "chest" && knownBlock(spot!)?.name === "chest") {
      const from = rowStand(spot!, stand, dir);
      const there = await goTo(new pf.goals.GoalBlock(from.x, from.y, from.z));
      if (!there.ok) return there;
      const out = await breakBlockAtResult(spot!.x, spot!.y, spot!.z);
      if (!out.ok) return out;
      await pickupNearbyItems(bot);
    }
    const placed = await placeFromRow(item, spot!, stand, dir);
    if (!placed.ok) return placed;
    if (item === "chest") await saveChestLocation(spot!, currentDimension());
    else if (item === "furnace") await saveFurnaceLocation(spot!, currentDimension());
    else await saveCraftingTableLocation(spot!, currentDimension());
  }
  await goTo(new pf.goals.GoalBlock(stand.x, stand.y, stand.z));
  return ok();
}

export async function buildShack() {}
export async function buildWoodenHouse() {}
export async function buildStoneHouse() {}

// TBD
export async function buildCastle() {}
export async function buildFortress() {}
export async function buildTower() {}
