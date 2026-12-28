import { bot } from "../core/body";
import { breathe } from "../core/chunks";
import { currentDimension } from "./perception";
import { breakBlockAt, breakBlockAtResult } from "./blockBreaking";
import { moveCloser, placeBlock, placeBlockResult } from "./blockPlacing";
import { pickupInTunnel, pickupNearbyItems, tunnelCoal } from "./pickup";
import { getMemory, saveMineLocation, updateMemory } from "../managers/persistenceManager";
import { Vec3 } from "vec3";
import { chatter } from "../core/narrator";
import { getItemCount } from "./inventory";
import pf from "mineflayer-pathfinder";
import { diggingOnly, inOwnPassage, inShelterPassage, isNatural, isProtected, isWoodenDoor, placingOnly, protectedBy } from "../core/movements";
import { underRock } from "../core/underRock";
import { isOwnBlock } from "../core/scaffold";
import { catalog } from "../core/catalog";
import { isCommandCancelled } from "../core/commandContext";
import { cameBack, carried, goTo, placeBlockAt, withinReach, type Broken } from "../core/primitives";
import { pathing } from "../core/plugins";
import { sculkListenerNear } from "../core/sculk";
import { describeFailure, expectOk, type ActionResult } from "../core/result";

export type DirectionType = "north" | "south" | "west" | "east";

const OFFSETS: Record<DirectionType, { x: number; z: number }> = {
  east: { x: 1, z: 0 },
  west: { x: -1, z: 0 },
  south: { x: 0, z: 1 },
  north: { x: 0, z: -1 },
};
const SIDES = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 1, 0), new Vec3(0, -1, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];

/** The direction (north/south/east/west) that heads most toward dx, dz. */
export function directionToward(dx: number, dz: number): DirectionType {
  if (Math.abs(dx) >= Math.abs(dz)) return dx >= 0 ? "east" : "west";
  return dz >= 0 ? "south" : "north";
}

/**
 * True for the walking space of a diagonal staircase through `start` (each
 * step `height` + 1 blocks tall, `width` wide), at any step along its line: a
 * mine dug one step at a time keeps its next steps clear too.
 */
export function inStaircase(p: Vec3, start: Vec3, direction: DirectionType, width: number, height: number, down = true): boolean {
  const o = OFFSETS[direction];
  const along = (p.x - start.x) * o.x + (p.z - start.z) * o.z;
  const lateral = o.x !== 0 ? p.z - start.z : p.x - start.x;
  if (lateral < 0 || lateral >= width) return false;
  const base = start.y + (down ? -along : along);
  return p.y >= base && p.y <= base + height;
}

/** Why the last tunnel stopped: something it must not dig, a drop it couldn't floor, nothing to build the floor with, or no tool that digs it. */
// "blocked": water, lava or something built (a real blocker); "dig_failed"
// and "unloaded": a dig that may work next time (review: one failed dig must
// never end a way down for good)
// "full": its bag is (see ColumnHooks)
export type TunnelStop = "blocked" | "drop" | "no_filler" | "no_tool" | "dig_failed" | "unloaded" | "cave" | "full";

/**
 * Checks a straight tunnel runs at each column (the mine's caves rules):
 * `before` the column is dug, `after` it is; "stop" ends the tunnel there
 * (`tunnelStopReason()` says "cave", `tunnelColumns()` how far it got), and
 * "full" before a column there's no room in its bag for.
 */
export type ColumnHooks = {
  before?: (column: Vec3, i: number) => Promise<"go" | "stop" | "full">;
  after?: (column: Vec3, i: number) => Promise<"go" | "stop">;
  /** Cells the tunnel never digs (a stair's floor over it): passed under, or the tunnel ends where one is in its walking space. */
  keep?: (p: Vec3) => boolean;
};
let columnsDug = 0;

/** How many columns the last straight tunnel dug. */
export function tunnelColumns(): number {
  return columnsDug;
}

/**
 * Digs one block of a tunnel; false (stop the tunnel) when it has no tool
 * that can: it went on trying block after block, many a second, once its
 * pickaxe wore out deep in its mine (fresh-world test). `broken`: it's
 * added there, for one look at all of them together if any came back.
 */
async function digTunnelBlock(p: Vec3, broken?: Broken[], stand?: Vec3): Promise<boolean> {
  // A tunnel can pass through a torch or a floor's wall sign without breaking it.
  const was = bot.blockAt(p);
  if (/(torch|_wall_sign)$/.test(was?.name ?? "")) return true;
  const options = { checkLater: broken !== undefined };
  let dug = await breakBlockAtResult(p.x, p.y, p.z, options);
  // Something else cut in (a reflex, the end of a walk): nothing is in the
  // way, so it digs on once that's over
  for (let n = 0; n < INTERRUPTED_TRIES && !dug.ok && dug.reason === "interrupted" && !isCommandCancelled(); n++) {
    await sleep(INTERRUPTED_WAIT_MS);
    dug = await breakBlockAtResult(p.x, p.y, p.z, options);
  }
  // A fight can move it away mid-dig. Return through the open tunnel once
  // before counting a short pokehole as finished.
  if (!dug.ok && dug.reason === "out_of_reach" && stand && !isCommandCancelled()) {
    const back = await diggingOnly(() => false, () => placingOnly(() => false,
      () => goTo(new pf.goals.GoalBlock(stand.x, stand.y, stand.z))));
    if (back.ok && withinReach(p) && !isCommandCancelled()) {
      if (await intoWater(p) || stopTunnelAt(p)) return false;
      if (bot.blockAt(p)?.stateId === was?.stateId) dug = await breakBlockAtResult(p.x, p.y, p.z, options);
    }
  }
  if (dug.ok) {
    if (broken && was && !dug.value.alreadyGone) broken.push({ at: p, name: was.name, stateId: was.stateId });
    return true;
  }
  // Ore its pickaxes can't mine (redstone with stone ones) in a straight
  // tunnel: a pickaxe it has makes no difference, so the tunnel ends there, as at water, and the ore
  // waits for a better one (taken for a worn-out pickaxe, the same tunnel was
  // gone back to and stopped at it again and again)
  const pickaxe = bot.inventory.items().some((i) => i.name.endsWith("_pickaxe"));
  if (stand && dug.reason === "no_tool" && pickaxe && /_ore$/.test(was?.name ?? "")) {
    lastStop = "blocked";
    console.log(`Tunnel stopped: ${was!.name} at ${p} that my pickaxes can't mine; this tunnel ends here.`);
    return false;
  }
  // No tool: the planner makes one; anything else it couldn't dig (out of
  // reach, refused, a keep-out area) is a blocker, never counted as dug
  lastStop = dug.reason === "no_tool" ? "no_tool" : dug.reason === "aborted" ? null : "dig_failed";
  console.log(`Tunnel stopped: ${describeFailure(dug)}.`);
  return false;
}
let lastStop: TunnelStop | null = null;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const INTERRUPTED_TRIES = 5;
const INTERRUPTED_WAIT_MS = 300;

/** Why the last digDiagonalTunnel / digDiagonalTunnelUp returned false (null when it didn't). */
export function tunnelStopReason(): TunnelStop | null {
  return lastStop;
}

// Dirt first. Save planks for tools.
export const FLOOR_FILLERS = ["dirt", "coarse_dirt", "cobblestone", "cobbled_deepslate", "netherrack"];

/**
 * The floor under a tunnel step made solid; false (stop digging) when it
 * can't be and there's a drop under it: stairs never go on into a cave or a
 * ravine with nothing to stand on. Over a cave the step also gets its side
 * walls (a tunnel, not an open bridge mobs walk up).
 */
/** Lava down a gap under `floor` (before solid ground, within 6). */
function lavaBelow(floor: Vec3): boolean {
  for (let d = 1; d <= 6; d++) {
    const b = bot.blockAt(floor.offset(0, -d, 0));
    if (b?.name === "lava") return true;
    if (!b || b.boundingBox === "block") return false; // solid ground first
  }
  return false;
}

// Steps whose floor went in before they were dug (a cave under them): their
// side walls go in too once they're dug (floorUnder)
const flooredFirst = new Set<string>();

/**
 * The floor under a step put in before the step is dug, when there's a cave
 * under it: against the underside of the step's bottom block, still
 * standing. "lava" when there's lava down there (no step over it).
 */
async function floorFirst(step: Vec3, keepClear: (p: Vec3) => boolean): Promise<"filled" | "lava" | "none"> {
  const floor = step.offset(0, -1, 0);
  if (keepClear(floor) || shelterSpace(floor) || !isHoleBlock(bot.blockAt(floor))) return "none";
  if (lavaBelow(floor)) return "lava";
  // The step itself already open (the stairs run into a cave): its floor
  // built from the step above, with supports, before it ever steps in (game
  // test: every cell of the step was cave air, it stepped in, fell into the
  // cave, and the stairs were given up; owner: "it's fine to build stairs,
  // paths, walls")
  if (bot.blockAt(step)?.boundingBox !== "block") {
    if (!(await ensureBlock(floor, keepClear))) return "none";
    console.log(`Cave through the step at ${step}: its floor built first.`);
    flooredFirst.add(step.toString());
    return "filled";
  }
  const filler = FLOOR_FILLERS.find((n) => getItemCount(n) > 0);
  if (!filler) return "none";
  const placed = await placeBlockResult(filler, floor.x, floor.y, floor.z, "top");
  if (!placed.ok) return "none";
  console.log(`Cave under the step at ${step}: its floor put in first.`);
  flooredFirst.add(step.toString());
  return "filled";
}

async function floorUnder(step: Vec3, keepClear: (p: Vec3) => boolean, direction: DirectionType): Promise<boolean> {
  const floor = step.offset(0, -1, 0);
  const filledFirst = flooredFirst.delete(step.toString());
  const wasHole = filledFirst || isHoleBlock(bot.blockAt(floor));
  // Lava down in the gap: no bridge over it, the tunnel ends here (owner)
  const lavaDown = (): boolean => lavaBelow(floor);
  if (wasHole && lavaDown()) {
    lastStop = "blocked";
    console.log(`Tunnel stopped: lava under the gap at ${floor}; no bridge over it.`);
    return false;
  }
  if (await ensureBlock(floor, keepClear)) {
    if (wasHole && bot.blockAt(floor.offset(0, -1, 0))?.boundingBox === "empty") await wallIn(step, keepClear, direction);
    return true;
  }
  const below = bot.blockAt(floor.offset(0, -1, 0));
  if (below && below.boundingBox !== "empty") return true; // a one-block dip: still walkable
  lastStop = FLOOR_FILLERS.some((n) => getItemCount(n) > 0) ? "drop" : "no_filler";
  console.log(`Tunnel stopped: no floor at ${floor}, and a drop under it${lastStop === "no_filler" ? " (nothing to build it with)" : ""}.`);
  return false;
}

/** The side walls of a step (feet and head height) where they're open: a cave on either side. */
async function wallIn(step: Vec3, keepClear: (p: Vec3) => boolean, direction: DirectionType): Promise<void> {
  for (const side of WALLS[direction]) {
    for (const h of [0, 1]) {
      const wall = step.offset(0, h, 0).plus(SIDE_DIRS[side]!);
      if (!keepClear(wall) && isHoleBlock(bot.blockAt(wall))) await ensureBlock(wall, keepClear);
    }
  }
}

/** True for a block with water in it (dripstone in wet caves): that runs out into what's dug beside it, and broken it leaves a spring. */
export const hasWaterIn = (b: { getProperties?: () => Record<string, unknown> } | null | undefined): boolean => b?.getProperties?.()["waterlogged"] === true;

/**
 * Why a tunnel must stop before digging here, or null when it's fine: lava
 * or water in or next to the block (it would flood the tunnel; digging in
 * water is slow and the bot can drown), a sculk sensor or shrieker within
 * SCULK_KEEP_OFF, or a block someone built (an underground base, a
 * mineshaft's planks) that is never broken.
 */
export function tunnelBlocked(pos: Vec3): string | null {
  const block = bot.blockAt(pos);
  if (!block) return `unloaded ground at ${pos}`;
  if (block.name === "lava" || block.name === "water") return `${block.name} at ${pos}`;
  if (hasWaterIn(block)) return `water in the ${block.name.replace(/_/g, " ")} at ${pos}`;
  for (const side of SIDES) {
    const next = bot.blockAt(pos.plus(side));
    if (next?.name === "lava" || next?.name === "water") return `${next.name} next to ${pos}`;
    if (hasWaterIn(next)) return `water in the ${next!.name.replace(/_/g, " ")} next to ${pos}`;
    // A wall sign faces away from the block that holds it up.
    if (side.y === 0 && next?.name.endsWith("_wall_sign") && next.getProperties()["facing"] === directionToward(side.x, side.z)) {
      return `a wall sign attached to the block at ${pos}`;
    }
  }
  // (a sensor hears digging 8 blocks off, and sets off a shrieker by it)
  const hears = sculkListenerNear(pos);
  if (hears) return `${(bot.blockAt(hears)?.name ?? "sculk sensor").replace(/_/g, " ")} ${Math.round(hears.distanceTo(pos))} blocks off at ${hears}, which would hear me`;
  const open = block.boundingBox === "empty";
  // Its shelter's walls and roof, its fields, its mine's stairs: never dug
  // through by a tunnel (game test: tunnelling to dirt from inside, it broke
  // its shelter's roof). Ore in its mine's walls is still mined.
  const keptBy = open ? null : protectedBy(pos);
  if (keptBy && !(keptBy === "mine" && catalog().isOre(block.name))) return `my ${keptBy}'s ${keptBy === "farm" ? "ground" : "wall"} at ${pos}`;
  // Something built stops a tunnel, unless the bot put it there itself (its
  // scaffolding stopped its own iron tunnel, fresh-world test)
  // (big veins of iron and copper have blocks of it in them)
  if (!open && !isNatural(block.name) && !/^raw_(iron|copper)_block$/.test(block.name) && !isOwnBlock(pos, block.name) && !isPlug(pos)) return `${block.name.replace(/_/g, " ")} at ${pos}, something built`;
  return null;
}

/**
 * Water or lava in or next to the block a tunnel is about to dig: a player
 * plugs it with a block first (its main tunnel ended at a pool of water and
 * every iron trip stopped there, fresh-world test). Fills each liquid cell
 * (dirt first; cobblestone placed in the tunnel's own way is marked as its
 * own so the tunnel digs it). A few passes: flowing water refills. False
 * with nothing to plug it with or a cell it can't fill.
 */
// Blocks its tunnels put into water or lava: its own, dug through like stone
// (remembered per world, so a restart still knows them)
const plugKey = (p: { x: number; y: number; z: number }): string => `${p.x},${p.y},${p.z}`;
/** True where one of its tunnels put a block into water or lava, or into a hole. */
export const isPlug = (p: { x: number; y: number; z: number }): boolean => (getMemory().plugs ?? []).some((q) => plugKey(q) === plugKey(p));
async function rememberPlug(p: Vec3): Promise<void> {
  if (isPlug(p)) return;
  await updateMemory({ plugs: [...(getMemory().plugs ?? []), { x: p.x, y: p.y, z: p.z }] });
}

// (its walks dig nothing meanwhile: no way round through the rock to the far side of the water)
// (`own`: its own tunnel as far as it's dug. Water that's come in there isn't
// plugged there, or it would shut itself off: the tunnel ends)
const plugLiquids = (pos: Vec3, own: (p: Vec3) => boolean = () => false): Promise<boolean> => diggingOnly(() => false, () => plugLiquidsNow(pos, own));

async function plugLiquidsNow(pos: Vec3, own: (p: Vec3) => boolean): Promise<boolean> {
  const liquid = (p: Vec3): boolean => ["water", "lava"].includes(bot.blockAt(p)?.name ?? "");
  for (let pass = 0; pass < 3; pass++) {
    const cells = [pos, ...SIDES.map((s) => pos.plus(s))].filter(liquid);
    if (cells.length === 0) return true;
    if (cells.some(own)) return false;
    const kind = bot.blockAt(cells[0]!)?.name ?? "water";
    for (const c of cells) {
      const filler = ["dirt", "coarse_dirt", "cobblestone", "cobbled_deepslate", "netherrack"].find((n) => getItemCount(n) > 0);
      if (!filler) return false;
      let placed = await placeBlockResult(filler, c.x, c.y, c.z, "side");
      // Out of reach: closer, and again (game test: the last of four water
      // cells was out of reach, the tunnel gave up there, and that water
      // flooded the bottom of its stairs, where it later drowned twice)
      if (!placed.ok && placed.reason === "out_of_reach" && (await moveCloser(c)).ok) {
        placed = await placeBlockResult(filler, c.x, c.y, c.z, "side");
      }
      if (!placed.ok) return false;
      // Remembered as its own plug: the tunnel digs through it (cobblestone
      // otherwise counts as "something built" and stops it)
      await rememberPlug(c);
    }
    console.log(`Plugged ${cells.length} block(s) of ${kind} next to my tunnel at ${pos}.`);
  }
  return ![pos, ...SIDES.map((s) => pos.plus(s))].some(liquid);
}

/**
 * True (the tunnel ends here) when the block it would dig next is water or
 * lava, or a plug it put into water there: a pool or a lake ahead, not a
 * drip in a wall. Its face is filled first. Owner: tunnels never go into
 * water (game test: a sleeve plugged its way 4 blocks into an underground
 * lake, the owner opened the end plug and the lake flooded the sleeve).
 * Water beside the block only (in a wall) is still plugged and dug past.
 */
// Blocks that fall when what's under them goes, and how far up a pile of them is looked along
const FALLS = /^(gravel|sand|red_sand|suspicious_sand|suspicious_gravel|[a-z_]+_concrete_powder)$/;
const PILE_LOOK = 24;
const BESIDE = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];
const WET = /^(water|lava|bubble_column)$/;

/** True for a falling block whose pile, the falling blocks right over it, has water or lava on top of it or beside it. */
export function underWetPile(pos: Vec3, look: (p: Vec3) => string | null = (p) => bot.blockAt(p)?.name ?? null): boolean {
  if (!FALLS.test(look(pos) ?? "")) return false;
  for (let up = 1; up <= PILE_LOOK; up++) {
    const at = pos.offset(0, up, 0);
    const name = look(at) ?? "";
    if (WET.test(name)) return true;
    if (!FALLS.test(name)) return false;
    if (BESIDE.some((d) => WET.test(look(at.plus(d)) ?? ""))) return true;
  }
  return false;
}

async function intoWater(pos: Vec3): Promise<boolean> {
  const name = bot.blockAt(pos)?.name ?? "";
  const liquid = name === "water" || name === "lava";
  // Gravel or sand with water or lava on its pile (the bed of an underground
  // lake): dug out, the pile comes down block after block and the lake after
  // it. It stays where it is, and the tunnel ends there
  if (!liquid && underWetPile(pos)) {
    lastStop = "blocked";
    console.log(`Tunnel stopped: ${name} at ${pos} with water or lava on its pile; not digging it out.`);
    chatter(`I stopped digging: the ${name} at ${pos} holds up water.`, "tunnel");
    return true;
  }
  // (a plug spot dug out since is just air, and a plug with no water or lava
  // against it any more, or one that filled a cave's opening, isn't water)
  const liquidNext = (): boolean => SIDES.some((d) => /^(water|lava)$/.test(bot.blockAt(pos.plus(d))?.name ?? ""));
  if (!liquid && !(isPlug(pos) && bot.blockAt(pos)?.boundingBox === "block" && liquidNext())) return false;
  if (liquid) await plugLiquids(pos);
  lastStop = "blocked";
  const what = liquid ? name : "water";
  console.log(`Tunnel stopped: ${what} ahead at ${pos}; not digging into it.`);
  chatter(`I stopped digging: ${what} ahead at ${pos}.`, "tunnel");
  return true;
}

/** Checks one block before a tunnel digs it; logs and tells the owner when it must stop. */
function stopTunnelAt(pos: Vec3): boolean {
  if (isCommandCancelled()) return true;
  const why = tunnelBlocked(pos);
  if (!why) return false;
  lastStop = why.startsWith("unloaded") ? "unloaded" : "blocked";
  console.log(`Tunnel stopped: ${why}.`);
  bot.chat(`I stopped digging: ${why}.`);
  return true;
}

// --- Torches ----------------------------------------------------------------

/**
 * A torch every this many blocks along a tunnel. Mobs spawn only at block
 * light 0; a torch gives 14, one less a block. Hung 2 up on the wall, every
 * 14 keeps every floor cell at light 5 or more: a margin, about half the
 * torches of every 7.
 */
export const TORCH_EVERY = 14;
const NO_TORCH_NOTICE_MS = 10 * 60_000;
let stepsSinceTorch = 0;
let lastNoTorchNotice = 0;

const SIDE_DIRS: Record<string, Vec3> = {
  north: new Vec3(0, 0, -1),
  south: new Vec3(0, 0, 1),
  east: new Vec3(1, 0, 0),
  west: new Vec3(-1, 0, 0),
};
// Cave lighting runs between digs. A torch on the rock ahead falls off
// as soon as the next column is cleared.
let tunnelSpace: ((p: Vec3) => boolean) | null = null;

// The walls beside a tunnel (never the block ahead, which the next step digs away)
const WALLS: Record<DirectionType, string[]> = {
  east: ["north", "south"],
  west: ["south", "north"],
  north: ["east", "west"],
  south: ["west", "east"],
};

/** Starts torch spacing afresh (a new tunnel route begins at the bot). */
export function resetTorchSpacing(): void {
  stepsSinceTorch = 0;
}

/**
 * A torch to place: one it carries, or crafted from the coal or charcoal and
 * sticks it carries (sticks from its planks or logs). It never goes off to
 * gather for this: coal turns up while mining anyway.
 */
/** Torches in hand, crafting a few from coal and sticks first if it has none; else why not. */
export async function torchReady(): Promise<true | string> {
  if (getItemCount("torch") > 0) return true;
  if (!getItemCount("coal")) return "I have no torches and no coal to make them";
  const { inventoryFull } = await import("./storage");
  if (inventoryFull()) {
    // Crafting needs a free slot: put the cheap stuff away first (or make a chest)
    const { makeRoom } = await import("./overflow");
    if (!(await makeRoom("make torches"))) return "My inventory is full, so I can't make torches";
  }
  const { craftRecipe } = await import("./crafting");
  if (getItemCount("stick") === 0) {
    if (getItemCount("planks") < 2) {
      const log = bot.inventory.items().find((i) => catalog().isLog(i.name));
      const planks = log ? catalog().planksFor(log.name) : null;
      if (planks) await craftRecipe(planks, 4);
    }
    if (getItemCount("planks") >= 2) await craftRecipe("stick", 4);
  }
  const sticks = getItemCount("stick");
  if (sticks === 0) return "I have coal but no sticks, planks or logs for torches";
  // The coal group includes charcoal, but each recipe uses just one kind of fuel.
  let left = Math.min(sticks, 4);
  for (const fuel of ["coal", "charcoal"]) {
    if (!left || isCommandCancelled()) break;
    const runs = Math.min(left, carried(fuel));
    if (!runs) continue;
    const made = await craftRecipe("torch", runs * 4, r => r.delta.some(d => d.count < 0 && bot.registry.items[d.id]?.name === fuel));
    if (!made) break;
    left -= runs;
  }
  if (getItemCount("torch")) console.log(`Crafted ${getItemCount("torch")} torches for the tunnel.`);
  return getItemCount("torch") > 0 ? true : "I couldn't craft torches";
}

// Where a torch goes, in cells over where one stands: the 3rd block over the
// ground first, higher up in tall stairs; never on the ground or at head
// height, where it's in the way and walked into
export const TORCH_HEIGHTS = [2, 3, 4];

/** Where one stands in the open column at `spot`: down to the cell over solid ground (at most 4). */
function standOf(spot: Vec3): Vec3 {
  let s = spot;
  for (let k = 0; k < 4; k++) {
    const below = bot.blockAt(s.offset(0, -1, 0));
    if (!below || below.boundingBox === "block") break;
    s = s.offset(0, -1, 0);
  }
  return s;
}

/**
 * Puts a torch on a wall of the open column at `spot`, at a TORCH_HEIGHTS
 * cell over where one stands there, on one of `sides`. True when one went up.
 */
export async function placeWallTorch(spot: Vec3, sides: string[] = Object.keys(SIDE_DIRS), mode: "walk" | "fromHere" = "walk"): Promise<boolean> {
  const stand = standOf(spot);
  // A tunnel only 2 high (a way dug to an ore) has no 3rd block: head height
  // there, on the wall (better than leaving it dark), never the ground
  const roof = bot.blockAt(stand.offset(0, TORCH_HEIGHTS[0]!, 0));
  const heights = roof && roof.boundingBox === "block" ? [1] : TORCH_HEIGHTS;
  for (const h of heights) {
    const cell = stand.offset(0, h, 0);
    const here = bot.blockAt(cell);
    if (!here || here.boundingBox === "block") break; // the roof: no higher
    if (here.name !== "air" && here.name !== "cave_air") continue;
    for (const side of sides) {
      if (isCommandCancelled()) return false;
      const support = cell.plus(SIDE_DIRS[side]!);
      if (tunnelSpace?.(support)) continue;
      const wall = bot.blockAt(support);
      if (wall?.boundingBox !== "block" || wall.name.endsWith("_leaves")) continue;
      // A background check must never set a goal to get closer to a wall.
      if (mode === "fromHere" && bot.pathfinder?.goal) return false;
      const placed = mode === "fromHere"
        ? (await placeBlockAt("torch", cell, { against: SIDE_DIRS[side], exactly: true })).ok
        : await placeBlock("torch", cell.x, cell.y, cell.z, side);
      if (isCommandCancelled()) return false;
      if (placed) {
        console.log(`Placed a torch at ${cell} on the ${side} wall.`);
        return true;
      }
    }
  }
  return false;
}

/** Puts a torch on a wall beside `spot` (air inside the tunnel), up at TORCH_HEIGHTS. */
async function placeTunnelTorch(spot: Vec3, direction: DirectionType): Promise<boolean> {
  return placeWallTorch(spot, WALLS[direction]);
}

/**
 * A torch on a wall beside `spot` (an open cell of a tunnel or stairs going
 * `direction`), crafting torches first if it must. Says why not otherwise.
 */
export async function lightSpot(spot: Vec3, direction: DirectionType): Promise<true | string> {
  const ready = await torchReady();
  if (ready !== true) return ready;
  return (await placeTunnelTorch(spot, direction)) ? true : `no wall to put a torch on at ${spot}`;
}

/**
 * Called once per tunnel step: every `every` steps, lights the tunnel with a
 * torch (crafting some first if needed). Without torches or coal it says so
 * now and then, and keeps digging.
 */
async function torchStep(spot: Vec3, direction: DirectionType, every = TORCH_EVERY): Promise<void> {
  stepsSinceTorch++;
  if (stepsSinceTorch < every) return;
  const ready = await torchReady();
  if (ready !== true) {
    stepsSinceTorch = 0; // try again a torch-spacing further on, not every step
    if (Date.now() - lastNoTorchNotice > NO_TORCH_NOTICE_MS) {
      lastNoTorchNotice = Date.now();
      bot.chat(`${ready}, so this tunnel stays dark for now.`);
    }
    return;
  }
  if (await placeTunnelTorch(spot, direction)) stepsSinceTorch = 0;
}


/**
 * Digs a diagonal tunnel in the specified direction.
 * @param direction The direction to dig the tunnel in.
 * @param depth The depth of the tunnel.
 * @param tunnelSize The size of the tunnel.
 * @param torchInterval The interval at which to place torches.
 * @returns A promise that resolves to a boolean indicating whether the tunnel was successfully dug.
 */
export async function digDiagonalTunnel(
  direction: DirectionType = "south",
  depth: number = 10,
  tunnelSize: { width: number; height: number } = { width: 1, height: 4 },
  startPosition?: Vec3,
  tunnelName: string = `Tunnel-${direction}-${depth}`,
  torchInterval: number = TORCH_EVERY,
  options: { save?: boolean } = {}
): Promise<boolean> {
  // A shelter's stairs and the mine's single steps aren't mines of their own
  const remember = tunnelName !== "basementEntrance" && options.save !== false;
  lastStop = null;
  if (!startPosition) startPosition = bot.entity.position.clone();

  const offsetX = direction === "east" ? 1 : direction === "west" ? -1 : 0;
  const offsetZ = direction === "south" ? 1 : direction === "north" ? -1 : 0;
  const start = startPosition;
  const keepClear = (p: Vec3): boolean => inStaircase(p, start, direction, tunnelSize.width, tunnelSize.height);

  for (let w = 0; w < tunnelSize.width; w++) {
    const wOffsetX = direction === "north" || direction === "south" ? w : 0;
    const wOffsetZ = direction === "east" || direction === "west" ? w : 0;

    for (let i = 0; i <= depth; i++) {
      const basePosition = startPosition.offset(
        wOffsetX + i * offsetX,
        -i,
        wOffsetZ + i * offsetZ
      );

      for (let h = tunnelSize.height; h >= 0; h--) {
        const digPosition = basePosition.offset(0, h, 0);
        // Its own door in the way (the mine starts in the shelter's back
        // doorway): a passage, walked through, never dug out
        if (isWoodenDoor(bot.blockAt(digPosition)?.name ?? "")) continue;
        // Its shelter's walls, roof and floor: never dug (the mine's first
        // stair, in the back doorway, dug the block over the door)
        if (isProtected(digPosition)) continue;
        if (await intoWater(digPosition)) return false;
        await plugLiquids(digPosition);
        if (stopTunnelAt(digPosition)) return false;
        // A cave under the step: its floor first, while the block over it
        // still stands, so the step never opens onto the drop (game test:
        // the stairs opened into a cavern, a zombie came up, the fight
        // followed it and the bot fell in before the floor was put back)
        if (h === 0 && (await floorFirst(basePosition, keepClear)) === "lava") {
          lastStop = "blocked";
          console.log(`Tunnel stopped: lava under the cave at ${basePosition.offset(0, -1, 0)}; no step over it.`);
          return false;
        }
        if (!(await digTunnelBlock(digPosition))) return false;
        // Straight on to the next block: each dig already waits for the server

        // After digging the floor block, ensure there is a foundation
        // (bridged over a cave; the tunnel stops at a drop it can't floor)
        if (h === 0 && !(await floorUnder(basePosition, keepClear, direction))) return false;
      }

      // The next step can put the bottom block out of reach. A walk won't
      // dig through gravel with more gravel above it, even to pick up drops.
      const clear = await clearFallen([basePosition], tunnelSize.height + 1, isProtected, async (c) => {
        if (await intoWater(c) || stopTunnelAt(c)) return false;
        return digTunnelBlock(c);
      });
      if (!clear) {
        if (!isCommandCancelled() && lastStop === null) lastStop = "dig_failed";
        return false;
      }
      await pickupNearbyItems(bot);

      if (w === tunnelSize.width - 1) await torchStep(basePosition.offset(0, 2, 0), direction, torchInterval);
    }
  }

  // Commentary (the shelter announces itself)
  if (remember) chatter(`I've dug ${tunnelName.replace(/-/g, " ")}.`, "digging");

  if (remember)
    saveMineLocation({
      dimension: currentDimension(),
      name: tunnelName,
      direction,
      startsAt: startPosition,
      endsAt: startPosition.offset(depth * offsetX, -depth, depth * offsetZ),
      depth,
    });

  /* const cobblestoneCount = bot.inventory
    .items()
    .filter((item) => item.name === "cobblestone")
    .reduce((acc, item) => acc + item.count, 0);
  const stairsNeeded = Math.floor(depth * tunnelSize.width);
  const cobblestonesNeeded = Math.ceil(stairsNeeded / 0.66);

  if (cobblestoneCount >= cobblestonesNeeded) {
    await craftRecipe("cobblestone_stairs", stairsNeeded);
    bot.chat(`Crafted ${stairsNeeded} cobblestone stairs.`);
  } else {
    bot.chat(
      `Not enough cobblestone! I have ${cobblestoneCount} and I need ${cobblestonesNeeded} blocks.`
    );
  }

  for (let i = 1; i <= depth; i++) {
    for (let w = 0; w < tunnelSize.width; w++) {
      const wOffsetX = direction === "north" || direction === "south" ? w : 0;
      const wOffsetZ = direction === "east" || direction === "west" ? w : 0;

      const stairPosition = startPosition.offset(
        wOffsetX + i * offsetX,
        -i,
        wOffsetZ + i * offsetZ
      );
      const stairs = bot.inventory
        .items()
        .find((item) => item.name === "cobblestone_stairs");
      if (stairs) {
        await placeBlock(
          "cobblestone_stairs",
          stairPosition.x,
          stairPosition.y,
          stairPosition.z,
          "bottom"
        );
        bot.chat(`Placed cobblestone stair at ${stairPosition.toString()}`);
      }
    }
  } */

  return true;
}

/**
 * Builds a doorway at the specified position.
 * @param position The position to build the doorway at.
 * @param direction The direction the doorway should face.
 */
export async function digDoorway(position: Vec3, direction: string) {
  const offsetX = direction === "east" ? 1 : direction === "west" ? -1 : 0;
  const offsetZ = direction === "south" ? 1 : direction === "north" ? -1 : 0;

  // Clear the doorway space (2 blocks high)
  for (let y = 0; y < 2; y++) {
    const doorwayBlock = position.offset(offsetX, y, offsetZ);
    await breakBlockAt(doorwayBlock.x, doorwayBlock.y, doorwayBlock.z);

    // Ensure foundation under the floor blocks (never a support block in the doorway itself)
    const doorway = (p: Vec3): boolean => p.x === doorwayBlock.x && p.z === doorwayBlock.z && p.y >= position.y && p.y <= position.y + 1;
    if (y === 0) {
      await ensureBlock(doorwayBlock.offset(0, -1, 0), doorway);
    } else if (y === 1) {
      // Ensure ceiling block
      await ensureBlock(doorwayBlock.offset(0, 1, 0), doorway);
    }
  }

  // !important: Bot can't go thought doors yet
  // Place the door
  // await ensureDoor(); // Ensure the bot has a door
  // await placeBlock("wooden_door", position.x, position.y, position.z);
}

/**
 * Digs a straight tunnel in the specified direction.
 * @param direction The direction to dig the tunnel in.
 * @param length The length of the tunnel.
 * @param startPosition The starting position of the tunnel.
 */
// Blocks that fall: what drops into a column from above after it's dug
const FALLING = /^(gravel|sand|red_sand|suspicious_gravel|suspicious_sand)$/;

// Looks (every FALL_LOOK_MS) with nothing falling before a column has settled
const FALL_LOOK_MS = 350;
const QUIET_LOOKS = 3;
const MOST_LOOKS = 40;
// How far up over a column what could fall into it is looked for
const LOOK_OVER = 12;

/**
 * A just-dug column's cells cleared of gravel and sand that fell in, top
 * down, until no more falls: what's in the air is no block yet, so a moment
 * with nothing in the column doesn't mean it's over. Nothing to wait for
 * under a solid roof.
 */
export async function clearFallen(
  cols: Vec3[],
  height: number,
  keep: (p: Vec3) => boolean = () => false,
  dig: (p: Vec3) => Promise<boolean> = digTunnelBlock
): Promise<boolean> {
  const falls = (c: Vec3): boolean => !keep(c) && FALLING.test(bot.blockAt(c)?.name ?? "");
  const inAir = (c: Vec3): boolean =>
    Object.values(bot.entities ?? {}).some((e) => e.name === "falling_block" && Math.floor(e.position.x) === c.x && Math.floor(e.position.z) === c.z && e.position.y >= c.y - 1 && e.position.y <= c.y + height + LOOK_OVER);
  // In the column, or the first block over it (with nothing under it)
  const loose = (c: Vec3): boolean => {
    for (let y = 0; y < height + LOOK_OVER; y++) {
      const at = c.offset(0, y, 0);
      if (falls(at)) return true;
      if (y >= height && bot.blockAt(at)?.boundingBox !== "empty") return false;
    }
    return false;
  };
  if (!cols.some((c) => loose(c) || inAir(c))) return true;
  let quiet = 0;
  for (let look = 0; look < MOST_LOOKS && quiet < QUIET_LOOKS && !isCommandCancelled(); look++) {
    await sleep(FALL_LOOK_MS);
    quiet = cols.some(inAir) ? 0 : quiet + 1;
    for (let y = height - 1; y >= 0; y--) {
      for (const col of cols) {
        const c = col.offset(0, y, 0);
        if (!falls(c)) continue;
        quiet = 0;
        if (!(await dig(c))) return false;
      }
    }
  }
  return quiet >= QUIET_LOOKS;
}

export async function digStraightTunnel(
  direction: "north" | "south" | "east" | "west",
  length: number,
  startPosition: Vec3,
  width = 3,
  height = 2,
  hooks: ColumnHooks = {}
): Promise<boolean> {
  const previous = tunnelSpace;
  let whole: boolean;
  try {
    whole = await digColumns(direction, length, startPosition, width, height, hooks);
  } finally {
    tunnelSpace = previous;
  }
  // Wherever it ended, what its last columns dropped
  if (columnsDug > 0 && !isCommandCancelled()) await pickupInTunnel();
  return whole;
}

async function digColumns(direction: "north" | "south" | "east" | "west", length: number, startPosition: Vec3, width: number, height: number, hooks: ColumnHooks): Promise<boolean> {
  columnsDug = 0;
  const offsetX = direction === "east" ? 1 : direction === "west" ? -1 : 0;
  const offsetZ = direction === "south" ? 1 : direction === "north" ? -1 : 0;
  // Sideways is across the tunnel: along Z for an east/west tunnel, along X for north/south
  const side = new Vec3(Math.abs(offsetZ), 0, Math.abs(offsetX));
  const half = Math.floor(width / 2);
  const acrossTunnel = (p: Vec3) => Array.from({ length: width }, (_, k) => p.offset(side.x * (k - half), 0, side.z * (k - half)));
  lastStop = null;
  // The tunnel's own space: support blocks never go there
  const keepClear = (p: Vec3): boolean => {
    const along = (p.x - startPosition.x) * offsetX + (p.z - startPosition.z) * offsetZ;
    const across = (p.x - startPosition.x) * side.x + (p.z - startPosition.z) * side.z;
    return along >= 1 && along <= length && across >= -half && across <= width - 1 - half && p.y >= startPosition.y && p.y <= startPosition.y + height - 1;
  };
  tunnelSpace = keepClear;

  for (let i = 1; i <= length; i++) {
    const position = startPosition.offset(offsetX * i, 0, offsetZ * i);
    // From inside its own tunnel, like a miner: into the last block it dug
    // (the start for the first), then the next column from there. Owner:
    // pokeholes became chaos; a walk to "anywhere within 2" of the next block
    // dug its own way to a spot in the wall or the ceiling between them.
    // Digging costs so much on this walk that the open tunnel always wins.
    const stand = startPosition.offset(offsetX * (i - 1), 0, offsetZ * (i - 1));
    if (!bot.entity.position.floored().equals(stand)) {
      const walk = (): Promise<ActionResult> => pathing.withRules({ digCost: 100 }, () => goTo(new pf.goals.GoalBlock(stand.x, stand.y, stand.z)));
      // Gravel fallen into it is cleared first: a walk never digs a block
      // with more of it on top
      const cleared = () => clearFallen(acrossTunnel(stand), height, hooks.keep);
      const fallenIn = Array.from({ length: height }, (_, y) => stand.offset(0, y, 0)).some((c) => FALLING.test(bot.blockAt(c)?.name ?? ""));
      if (fallenIn) await cleared();
      let there = await walk();
      if (!there.ok && !isCommandCancelled() && i > 1) {
        await cleared();
        there = await walk();
      }
      // Never on from further back: what it can't walk into it hasn't dug
      if (!there.ok && i > 1) {
        if (!isCommandCancelled()) {
          lastStop = "dig_failed";
          columnsDug = i - 2;
          console.log(`Tunnel stopped: can't walk into what I dug at ${stand} (${describeFailure(there)}).`);
        }
        return false;
      }
    }
    const first = (await hooks.before?.(position, i)) ?? "go";
    if (first !== "go") {
      lastStop = first === "full" ? "full" : "cave";
      return false;
    }
    // Dig out a tunnel `height` high (2: a walkway; 3: a pokehole), `width`
    // wide. Whether the server put any of it back is looked at once for it all
    const broken: Broken[] = [];
    for (let y = 0; y < height; y++) {
      for (let x = -half; x <= width - 1 - half; x++) {
        const blockPos = position.offset(side.x * x, y, side.z * x);
        if (hooks.keep?.(blockPos)) {
          if (y >= 2) continue; // over its head: passed under
          lastStop = "blocked";
          return false;
        }
        if (await intoWater(blockPos)) return false;
        await plugLiquids(blockPos, (p) => inOwnPassage(p) || (keepClear(p) && (p.x - startPosition.x) * offsetX + (p.z - startPosition.z) * offsetZ < i));
        if (stopTunnelAt(blockPos)) return false;
        if (!(await digTunnelBlock(blockPos, broken, stand))) return false;

        // Ensure foundation under the floor blocks (bridged over a cave; a
        // drop it can't floor stops the tunnel, never counted as dug)
        if (y === 0 && !(await floorUnder(blockPos, keepClear, direction))) return false;
      }
    }
    let back = await cameBack(broken);
    // One block of a column the server kept (the one between its foot and its
    // top, again and again: a pokehole with a bar across its mouth): dug once
    // more before the tunnel ends there
    if (back && !isCommandCancelled()) {
      const again: Broken[] = [];
      if (await digTunnelBlock(back.at, again, stand)) back = await cameBack(again);
    }
    if (back) {
      lastStop = "dig_failed";
      console.log(`Tunnel stopped: the ${back.name} at ${back.at} came back.`);
      return false;
    }
    // Gravel or sand that fell in from above, dug out until no more falls:
    // left in, the next walk into this column found no way and thought for
    // the full 15-20 s each time ("path partial, 0 moves")
    await clearFallen(acrossTunnel(position), height, hooks.keep);
    columnsDug = i;
    // What it opened first (a cave ahead or beside it), then the drops: they
    // may lie out in that cave, and it would go out after them
    // (what it's handed on its next step anyway isn't waited for)
    const then = await hooks.after?.(position, i);
    await pickupInTunnel({ next: i < length && then !== "stop" ? position : null });
    // On the outer column's wall, at the top of the 2-high tunnel
    const outer = width - 1 - half;
    await torchStep(position.offset(side.x * outer, 1, side.z * outer), direction);
    if (then === "stop") {
      lastStop = "cave";
      return false;
    }
  }
  return true;
}

/**
 * Digs a room at the specified position.
 * Ensures that all surrounding walls, floor, and ceiling are solid by placing a foundation block if necessary.
 * @param roomStart The starting position of the room.
 * @param roomSize The size of the room.
 */
export async function digRoom(
  roomStart: Vec3,
  roomSize: { width: number; height: number; length: number },
  direction: DirectionType = "south"
) {
  // Along the room and across it (south: along +z, across +x, as it always was)
  const along = OFFSETS[direction];
  const across = new Vec3(Math.abs(along.z), 0, Math.abs(along.x));
  const at = (x: number, y: number, z: number): Vec3 =>
    roomStart.offset(across.x * x + along.x * z, y, across.z * x + along.z * z);
  // The room and its two doorways (the middle column, at each end): walls,
  // floor and roof get built, never a support block in there
  const inRoom = (p: Vec3): boolean => {
    const d = p.minus(roomStart);
    const x = d.x * across.x + d.z * across.z;
    const z = d.x * along.x + d.z * along.z;
    if (d.y < 0 || d.y >= roomSize.height) return false;
    if (x === 0 && d.y <= 1 && (z === -1 || z === roomSize.length)) return true;
    return x >= -1 && x <= roomSize.width - 2 && z >= 0 && z < roomSize.length;
  };
  const ensure = (p: Vec3): Promise<boolean> => (inRoom(p) ? Promise.resolve(true) : ensureBlock(p, inRoom));
  for (let z = 0; z < roomSize.length; z++) {
    for (let y = 0; y < roomSize.height; y++) {
      for (let x = -1; x < roomSize.width - 1; x++) {
        const roomBlock = at(x, y, z);
        await breakBlockAt(roomBlock.x, roomBlock.y, roomBlock.z);

        // Ensure the floor foundation
        if (y === 0) {
          await ensure(roomBlock.offset(0, -1, 0));
        }

        // Ensure walls
        if (x === -1) {
          await ensure(at(x - 1, y, z));
        } else if (x === roomSize.width - 2) {
          await ensure(at(x + 1, y, z));
        }

        // Ensure sides walls. Currently he blocks doorways
        /* if (z === 0) {
          await ensure(roomBlock.offset(0, 0, -1));
        } else */
        if (z === roomSize.length - 1) {
          await ensure(at(x, y, z + 1));
        }

        // Ensure ceiling block
        if (y === roomSize.height - 1) {
          await ensure(roomBlock.offset(0, 1, 0));
        }
      }
    }
  }
}

/** Leaves rot away and sand falls: never a floor, wall or roof to rely on. */
const isWeak = (name: string): boolean => name.endsWith("_leaves");
// Sealing a way in from outside: stone first (owner: blocked with cobblestone)
export const STONE_FILLERS = ["cobblestone", "cobbled_deepslate", "stone", "andesite", "diorite", "granite", "tuff", "dirt", "coarse_dirt"];

export const isHoleBlock = (b: { name: string; boundingBox: string } | null): boolean =>
  b !== null && (b.boundingBox === "empty" || b.name === "water" || b.name === "lava" || isWeak(b.name));
const isSolidBlock = (b: { name: string; boundingBox: string } | null): boolean =>
  b !== null && b.boundingBox === "block" && !isWeak(b.name);

/**
 * The cell to put a support block in when `position` has nothing solid next
 * to it (stairs going down over a cave or ravine): a neighbour of it that is
 * open, isn't walking space (`keepClear`), and has something solid to place
 * against. Like a player bridging: one block out from the last solid one,
 * then the floor against it. Pure, tested with a made-up world.
 */
export function supportFor(position: Vec3, blockAt: (p: Vec3) => { name: string; boundingBox: string } | null, keepClear: (p: Vec3) => boolean = () => false): Vec3 | null {
  const chain = supportChain(position, blockAt, keepClear, 1);
  return chain && chain.length === 1 ? chain[0]! : null;
}

/**
 * The support blocks a hole needs before it can be filled, in the order to
 * place them: none when something solid is next to it already; otherwise the
 * shortest run (up to `maxBlocks`) of open cells from one beside something
 * solid to one beside the hole, never through `keepClear` cells. Its stairs
 * stopped over water two blocks from the nearest stone ("nothing to put it
 * against"), and the mine ended there. Null when there is none. Pure.
 */
export function supportChain(position: Vec3, blockAt: (p: Vec3) => { name: string; boundingBox: string } | null, keepClear: (p: Vec3) => boolean = () => false, maxBlocks = 3): Vec3[] | null {
  const solidNext = (c: Vec3): boolean => SIDES.some((s) => isSolidBlock(blockAt(c.plus(s))));
  if (solidNext(position)) return [];
  const key = (c: Vec3): string => `${c.x},${c.y},${c.z}`;
  // Breadth first out from the hole: the first open cell beside something solid ends it
  let frontier: Vec3[][] = [[position]];
  const seen = new Set([key(position)]);
  for (let depth = 0; depth < maxBlocks; depth++) {
    const next: Vec3[][] = [];
    for (const path of frontier) {
      for (const s of SIDES) {
        const n = path[path.length - 1]!.plus(s);
        if (seen.has(key(n))) continue;
        seen.add(key(n));
        if (keepClear(n) || !isHoleBlock(blockAt(n))) continue;
        const longer = [...path, n];
        // Placed from the solid end back toward the hole
        if (solidNext(n)) return longer.slice(1).reverse();
        next.push(longer);
      }
    }
    frontier = next;
  }
  return null;
}

// A new tunnel's floor or its supports can cross a room that must stay open.
const shelterSpace = (p: Vec3) => inShelterPassage(p) && currentDimension() === "overworld";

/**
 * Makes the block at `position` solid: a hole (air, water, lava) or leaves
 * (they rot away) get dirt or stone. With nothing solid next to it to place
 * against (a cave under the stairs), a support block goes in first, never in
 * `keepClear` cells (the tunnel or room it is digging). True when the block
 * is solid afterwards.
 * @param position The block that must be solid (a floor, wall or roof cell).
 * @param keepClear Cells that must stay open (walking space): no support there.
 */
export async function ensureBlock(
  position: Vec3,
  keepClear: (p: Vec3) => boolean = () => false,
  fillers: string[] = FLOOR_FILLERS,
  mode: "walk" | "fromHere" = "walk"
): Promise<boolean> {
  const here = bot.blockAt(position);
  if (!here) return false;
  if (!isHoleBlock(here)) return true;
  if (shelterSpace(position)) return false;
  const filler = (): string | null => fillers.find((name) => getItemCount(name) > 0) ?? null;
  if (!filler()) {
    console.log(`I have nothing to fill the hole at ${position} with; leaving it.`);
    return false;
  }
  if (isWeak(here.name)) {
    if (mode === "fromHere") return false;
    const cleared = await breakBlockAtResult(position.x, position.y, position.z);
    if (!cleared.ok) return false;
  }
  // Never a support where it stands (game test: "I'm standing there", and the stairs stopped)
  const feet = bot.entity.position.floored();
  const clear = (p: Vec3): boolean => keepClear(p) || shelterSpace(p) || (p.x === feet.x && p.z === feet.z && (p.y === feet.y || p.y === feet.y + 1));
  const supports = supportChain(position, (p) => bot.blockAt(p), clear) ?? [];
  // Walking closer to a support can take it back down the steps it is filling.
  const put = (name: string, at: Vec3) => mode === "fromHere" ? placeBlockAt(name, at) : placeBlockResult(name, at.x, at.y, at.z, "side");
  for (const support of supports) {
    if (!filler()) return false;
    const propped = await put(filler()!, support);
    if (!propped.ok) {
      console.log(`Couldn't put a support block at ${support} for the hole at ${position}.`);
      return false;
    }
    await rememberPlug(support);
  }
  const support = supports.length > 0 ? supports[0] : null;
  const name = filler();
  if (!name) return false;
  const placed = await put(name, position);
  if (!placed.ok) {
    console.log(`The hole at ${position} stays open: ${describeFailure(placed)}.`);
    return false;
  }
  // Its own block: a later tunnel digs through it ("something built" otherwise)
  await rememberPlug(position);
  console.log(`Filled the hole at ${position} with ${name}${support ? ` (${supports.length} support block${supports.length > 1 ? "s" : ""} from ${support} first)` : ""}.`);
  return true;
}

/**
 * The reverse of digDiagonalTunnel: digs a diagonal tunnel going up, one
 * block forward and one block up per step, the floor of each step kept solid.
 * @param direction The direction to dig the tunnel in.
 * @param rise How many blocks to go up.
 * @param tunnelSize Width, and how many blocks above the floor to clear.
 * @param startPosition Where the tunnel starts (the bot's feet by default).
 * @returns Whether the whole tunnel was dug (false when stopped or blocked).
 */
export async function digDiagonalTunnelUp(
  direction: DirectionType = "south",
  rise: number = 10,
  tunnelSize: { width: number; height: number } = { width: 1, height: 3 },
  startPosition?: Vec3,
  firstStep = 0
): Promise<boolean> {
  if (!startPosition) startPosition = bot.entity.position.floored();
  lastStop = null;
  const { x: offsetX, z: offsetZ } = OFFSETS[direction];

  for (let w = 0; w < tunnelSize.width; w++) {
    const wOffsetX = direction === "north" || direction === "south" ? w : 0;
    const wOffsetZ = direction === "east" || direction === "west" ? w : 0;

    for (let i = firstStep; i <= rise; i++) {
      const basePosition = startPosition.offset(wOffsetX + i * offsetX, i, wOffsetZ + i * offsetZ);

      for (let h = tunnelSize.height; h >= 0; h--) {
        const digPosition = basePosition.offset(0, h, 0);
        if (await intoWater(digPosition)) return false;
        await plugLiquids(digPosition);
        if (stopTunnelAt(digPosition)) return false;
        if (!(await digTunnelBlock(digPosition))) return false;

        // The block under each step is the stair itself: keep it solid
        if (h === 0 && !(await floorUnder(basePosition, (p) => inStaircase(p, startPosition!, direction, tunnelSize.width, tunnelSize.height, false), direction))) return false;
      }

      await pickupNearbyItems(bot);
      if (w === tunnelSize.width - 1) await torchStep(basePosition.offset(0, 2, 0), direction);
    }
  }
  return true;
}

/** Walks to a spot inside a tunnel it just dug (the path is clear, nothing to dig). */
async function walkTo(pos: Vec3): Promise<void> {
  expectOk(await goTo(new pf.goals.GoalBlock(pos.x, pos.y, pos.z)));
}

/**
 * How many columns tunnelTo digs from `from` to `to` (a staircase for the
 * height, then along the level): what's closest for it, not in a straight
 * line. Pure.
 */
export function tunnelLength(from: { x: number; y: number; z: number }, to: { x: number; y: number; z: number }): number {
  const rise = Math.abs(to.y - from.y);
  const steps = rise >= 2 ? rise : 0;
  const { x, z } = OFFSETS[directionToward(to.x - from.x, to.z - from.z)];
  return steps + Math.abs(to.x - from.x - x * steps) + Math.abs(to.z - from.z - z * steps);
}

/** A dry way round a pool, preferably back on the same line. Look
 * behind too, since the water can wrap around the face of the tunnel. */
export async function dryBypass(from: Vec3, dir: DirectionType, left: number, stop: () => boolean, target?: Vec3, lower?: number): Promise<Vec3[] | null> {
  const { x, z } = OFFSETS[dir];
  const forward = new Vec3(x, 0, z);
  const side = new Vec3(z, 0, x);
  // At equal distance prefer a straight side passage to a zigzag along the water.
  const back = forward.scaled(-1), other = side.scaled(-1);
  const right = [side, forward, other, back];
  const leftward = [other, forward, side, back];
  const queue = [{ at: from, along: 0, across: 0, parent: -1 }];
  const seen = new Set(["0,0"]);
  // A pool can extend past the search window. A parallel passage can
  // still shorten the two legs, even when the original line stays wet.
  const remaining = (p: Vec3) => target ? Math.abs(target.x - p.x) + Math.abs(target.z - p.z) : 0;
  let best = 0;
  for (let i = 0; i < queue.length; i++) {
    if (i % 16 === 0) await breathe();
    if (stop()) return null;
    const node = queue[i]!;
    if (node.along > 0 && node.across === 0 && (node.along === left || dryColumn(node.at.plus(forward)))) {
      best = i;
      break;
    }
    if (node.across !== 0 && remaining(node.at) < remaining(queue[best]!.at)) best = i;
    for (const step of node.across < 0 ? leftward : right) {
      const along = node.along + step.dot(forward), across = node.across + step.dot(side);
      if (along < -32 || along > Math.min(32, left) || Math.abs(across) > 32) continue;
      const key = `${along},${across}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const at = node.at.plus(step);
      if (target && remaining(at) === 0) continue;
      if (dryColumn(at)) queue.push({ at, along, across, parent: i });
    }
  }
  const pathTo = (index: number) => {
    const path: Vec3[] = [];
    for (let j = index; j > 0; j = queue[j]!.parent) path.push(queue[j]!.at);
    return path.reverse();
  };
  if (best) return pathTo(best);
  // A flooded cave can span the whole level. While still far from the
  // stronghold, try the next landing from the nearest safe turn.
  if (!target || lower === undefined || lower >= from.y || remaining(from) <= 48) return null;
  const depth = from.y - lower;
  for (let i = 0; i < queue.length; i++) {
    if (i % 8 === 0) await breathe();
    if (stop()) return null;
    const start = queue[i]!.at;
    for (const d of [forward, side, other]) {
      const end = start.plus(d.scaled(depth)).offset(0, -depth, 0);
      if (remaining(end) >= remaining(from) || !dryColumn(end.plus(d))) continue;
      const ramp = Array.from({ length: depth }, (_, k) => start.plus(d.scaled(k + 1)).offset(0, -k - 1, 0));
      if (![start, ...ramp].every(dryStairStep)) continue;
      const path = pathTo(i);
      // The first steps must not cut the floor out of the way back.
      if (ramp.slice(0, 4).some((p) => {
        const above = new Vec3(p.x, from.y, p.z);
        return bot.blockAt(above)?.boundingBox !== "block" || path.some((q) => q.equals(above));
      })) continue;
      return path.concat(ramp);
    }
  }
  return null;
}

// A solid ceiling can be the last support for gravel under a kelp bed.
// Include the roof before removing either of the two blocks below it.
export function wetStrongholdColumn(p: Vec3): boolean {
  const look = (at: Vec3): string | null => {
    const b = bot.blockAt(at);
    if (!b) return null;
    return hasWaterIn(b) || /^(kelp|kelp_plant|seagrass|tall_seagrass)$/.test(b.name) ? "water" : b.name;
  };
  for (let h = 0; h <= 2; h++) {
    const at = p.offset(0, h, 0);
    if (WET.test(look(at) ?? "") || underWetPile(at, look)) return true;
    // A breach in an old passage can leave water beside open air with
    // no face to place a plug against. Take the same dry detour as for
    // water ahead, keeping ordinary solid walls available for plugging.
    if (h < 2 && (isPlug(at) || bot.blockAt(at)?.boundingBox === "empty") &&
        SIDES.some((d) => WET.test(look(at.plus(d)) ?? ""))) return true;
  }
  return false;
}

function dryColumn(p: Vec3): boolean {
  const floor = bot.blockAt(p.offset(0, -1, 0));
  if (floor?.boundingBox !== "block" || /magma|powder_snow|dripstone/.test(floor.name)) return false;
  if (wetStrongholdColumn(p)) return false;
  for (const q of [p, p.offset(0, 1, 0)]) {
    if (isPlug(q) || tunnelBlocked(q)) return false;
    if (SIDES.some((d) => !bot.blockAt(q.plus(d)))) return false;
  }
  return true;
}

function dryStairStep(p: Vec3): boolean {
  if (!dryColumn(p) || wetStrongholdColumn(p.offset(0, 2, 0))) return false;
  for (const h of [2, 3]) {
    const q = p.offset(0, h, 0);
    if (isPlug(q) || tunnelBlocked(q) || SIDES.some((d) => !bot.blockAt(q.plus(d)))) return false;
  }
  return true;
}

/** A full bag can leave the tunnel dark even after digging through coal.
 * Make room at the drop, so walking there can't fill it with rock first. */
async function strongholdTorches(back: Vec3, stop: () => boolean): Promise<boolean> {
  if (getItemCount("torch") || stop()) return !stop();
  const start = bot.entity.position.floored();
  const fuel = () => getItemCount("coal");
  const drop = fuel() ? undefined : tunnelCoal(start, back, TORCH_EVERY * 2);
  if (!fuel() && !drop) return true;
  const sticks = getItemCount("stick");
  const planks = getItemCount("planks");
  if (!sticks && planks < 2 && !bot.inventory.items().some((i) => catalog().isLog(i.name))) return true;
  const { spareTunnelStone, throwAway } = await import("./surplus");
  if (stop()) return false;
  const room = async (slots: number): Promise<boolean> => {
    for (let i = 0; i < slots && bot.inventory.emptySlotCount() < slots; i++) {
      if (stop()) return false;
      const stone = spareTunnelStone(bot.inventory.items());
      if (!stone) return false;
      const away = bot.entity.position.minus(back);
      const gone = await throwAway([{ name: stone.name, count: stone.count }], { from: away });
      if (!gone.length) return false;
    }
    return !stop() && bot.inventory.emptySlotCount() >= slots;
  };
  const walk = (p: Vec3) => diggingOnly(() => false, () => placingOnly(() => false,
    () => goTo(new pf.goals.GoalBlock(p.x, p.y, p.z), { timeoutMs: 12_000 })));
  if (drop) {
    const at = drop.position.floored();
    if (!start.equals(at)) {
      console.log(`Stronghold: going back for coal in the tunnel at ${at}.`);
      await walk(at);
    }
    if (stop()) return false;
    // Loose rock can take the first slot on the same tick as the toss.
    for (let attempt = 0; attempt < 2 && !stop() && !fuel() &&
      bot.entity.position.floored().equals(at) && bot.entities[drop.id] === drop; attempt++) {
      await room(1);
      for (let i = 0; i < 10 && !stop() && !fuel() && bot.entities[drop.id] === drop; i++) await sleep(80);
      if (bot.inventory.emptySlotCount() > 0) break;
    }
  }
  // The coal, any intermediate ingredients and the finished torches
  // each need a slot. Craft before walking over more loose stone.
  if (!stop() && fuel() && await room(1 + Number(!sticks) + Number(!sticks && planks < 2))) {
    await torchReady();
  }
  if (stop()) return false;
  if (!bot.entity.position.floored().equals(start)) {
    const backAtStart = await walk(start);
    if (!backAtStart.ok || stop() || !bot.entity.position.floored().equals(start)) return false;
  }
  return true;
}

/** A straight dig stops at water. Only a stronghold trip looks for a
 * detour, and it checks the whole route before opening a side wall. */
async function strongholdLeg(start: Vec3, target: Vec3, levels: readonly number[]): Promise<boolean> {
  const connection = bot;
  const stop = () => isCommandCancelled() || bot !== connection || !bot.entity || bot.health <= 0;
  let here = start;
  let dugCoal = false;
  while (!stop()) {
    const dx = target.x - here.x, dz = target.z - here.z;
    if (Math.abs(dx) + Math.abs(dz) <= 1) return true;
    const dir = dx ? directionToward(dx, 0) : directionToward(0, dz);
    const length = dx && dz ? Math.abs(dx) : Math.abs(dx || dz) - 1;
    const { x, z } = OFFSETS[dir];
    const back = new Vec3(-x, 0, -z);
    let wetAt = 0;
    const done = await digStraightTunnel(dir, length, here, 1, 2, {
      before: async (p, i) => {
        if (stop()) return "stop";
        if ((dugCoal || (i - 1) % TORCH_EVERY === 0) && !await strongholdTorches(back, stop)) return "stop";
        dugCoal = [p, p.offset(0, 1, 0)].some((q) => bot.blockAt(q)?.name.endsWith("coal_ore"));
        if (!wetStrongholdColumn(p)) return "go";
        wetAt = i;
        return "stop";
      },
    });
    if (done) {
      if (stop()) return false;
      here = here.offset(x * length, 0, z * length);
      await walkTo(here);
      continue;
    }
    if (!wetAt || stop()) return false;
    const dug = wetAt - 1;
    here = here.offset(x * dug, 0, z * dug);
    const path = await dryBypass(here, dir, length - dug, stop, target, levels.find((y) => y < here.y));
    if (!path || stop()) {
      if (!stop()) console.log(`Stronghold: no dry way around the water beyond ${here}.`);
      return false;
    }
    const end = path[path.length - 1]!;
    console.log(`Stronghold: going around water from ${here} to ${end} in ${path.length} steps.`);
    // Keep the ordinary digging and lighting checks on each straight stretch.
    for (let i = 0; i < path.length;) {
      if (stop()) return false;
      const step = path[i]!.minus(here);
      let next = i + 1;
      while (next < path.length && path[next]!.minus(path[next - 1]!).equals(step)) next++;
      const heading = directionToward(step.x, step.z);
      if (step.y < 0) {
        await diggingOnly(() => false, () => walkTo(here));
        if (stop() || !bot.entity.position.floored().equals(here)) return false;
        if (!dryStairStep(here) || !path.slice(i, next).every(dryStairStep)) return false;
        if (!await digDiagonalTunnel(heading, next - i, { width: 1, height: 3 }, here, "a stair under the water", TORCH_EVERY, { save: false })) return false;
      } else if (!await digStraightTunnel(heading, next - i, here, 1, 2, {
        before: async (p) => !stop() && dryColumn(p) ? "go" : "stop",
      })) return false;
      here = path[next - 1]!;
      i = next;
    }
    if (stop()) return false;
    await diggingOnly(() => false, () => walkTo(end));
    console.log(`Stronghold: continuing the tunnel from ${end}.`);
  }
  return false;
}

/** After a trip into a side passage, the rock over a fresh staircase may
 * be holding back the sea. Look for a walk back to the level already dug. */
export async function openPassageToLevel(from: Vec3, target: Vec3, stop: () => boolean, climbing = false): Promise<Vec3[]> {
  const open = (p: Vec3) => /^(air|cave_air|torch|wall_torch)$/.test(bot.blockAt(p)?.name ?? "");
  const queue = [{ at: from, parent: -1 }];
  const seen = new Set([from.toString()]);
  const low = Math.min(from.y, target.y);
  const high = Math.max(from.y, target.y) + 4;
  let best = 0;
  for (let i = 0; i < queue.length && i < 1024; i++) {
    if (i % 32 === 0) await breathe();
    if (stop()) return [];
    const { at } = queue[i]!;
    if ((at.y === target.y || (climbing && at.y <= target.y)) && at.distanceTo(target) < queue[best]!.at.distanceTo(target)) best = i;
    for (const step of BESIDE) {
      for (const dy of [0, -1, 1]) {
        const p = at.plus(step).offset(0, dy, 0);
        if (p.y < low || p.y > high || seen.has(p.toString())) continue;
        if (!open(p) || !open(p.offset(0, 1, 0))) continue;
        const floor = bot.blockAt(p.offset(0, -1, 0));
        if (floor?.boundingBox !== "block" || /magma|powder_snow|dripstone|campfire|cactus|portal/.test(floor.name)) continue;
        // A one block step needs headroom above its lower end in both directions.
        if (dy && !open((dy > 0 ? at : p).offset(0, 2, 0))) continue;
        if (sculkListenerNear(p)) continue;
        seen.add(p.toString());
        queue.push({ at: p, parent: i });
      }
    }
  }
  const path: Vec3[] = [];
  for (let i = best; i > 0; i = queue[i]!.parent) path.push(queue[i]!.at);
  return path.reverse();
}

// At the lip of a ravine the direct stairs can run straight into open air.
// Prefer a solid start so the first few steps yield blocks for later gaps.
function supportedDescent(start: Vec3, toward: DirectionType, depth: number): DirectionType {
  const steps = Math.min(depth, 6);
  const run = (dir: DirectionType): number => {
    const { x, z } = OFFSETS[dir];
    for (let i = 1; i <= steps; i++) {
      const step = start.offset(i * x, -i, i * z);
      if (!isSolidBlock(bot.blockAt(step.offset(0, -1, 0)))) return i - 1;
      for (let h = 0; h <= 3; h++) {
        const p = step.offset(0, h, 0);
        if (isProtected(p) || tunnelBlocked(p)) return i - 1;
      }
    }
    return steps;
  };
  let best = toward;
  let longest = run(toward);
  for (const dir of Object.keys(OFFSETS) as DirectionType[]) {
    if (longest === steps) break;
    if (dir === toward) continue;
    const n = run(dir);
    if (n > longest) {
      best = dir;
      longest = n;
    }
  }
  return best;
}

/**
 * Tunnels to a buried block the way a miner does: a diagonal tunnel down
 * (digDiagonalTunnel) or up (digDiagonalTunnelUp) to its level, then
 * straight tunnels (digStraightTunnel) along that level until next to it.
 * @returns Whether it got next to the target.
 */
export async function tunnelTo(target: Vec3, label: string, options: { aroundWater?: boolean; levels?: readonly number[]; preferSolidSteps?: boolean } = {}): Promise<boolean> {
  resetTorchSpacing();
  let start = bot.entity.position.floored();
  if (options.aroundWater && start.y !== target.y && underRock(start)) {
    const connection = bot;
    const stop = () => isCommandCancelled() || bot !== connection || !bot.entity || bot.health <= 0;
    const path = await openPassageToLevel(start, target, stop);
    if (stop()) return false;
    if (path.length) {
      const end = path[path.length - 1]!;
      console.log(`Stronghold: following the open passage from ${start} to ${end} in ${path.length} steps.`);
      const reached = await diggingOnly(() => false, () => placingOnly(() => false, async () => {
        for (let i = 0; i < path.length; i += 10) {
          if (stop()) return false;
          const p = path[Math.min(i + 9, path.length - 1)]!;
          const walk = await goTo(new pf.goals.GoalBlock(p.x, p.y, p.z));
          if (!walk.ok || stop() || !bot.entity.position.floored().equals(p)) return false;
        }
        return true;
      }));
      if (!reached || stop()) return false;
      start = end;
    }
  }
  // A broken step can cut off the old passage. Continue across at this
  // depth instead of digging up through the seabed.
  if (options.aroundWater && start.y < target.y) target = new Vec3(target.x, start.y, target.z);
  const dy = target.y - start.y;
  let here = start.clone();

  if (Math.abs(dy) >= 2) {
    const toward = directionToward(target.x - start.x, target.z - start.z);
    const direction = options.preferSolidSteps && dy < 0 ? supportedDescent(start, toward, -dy) : toward;
    const { x, z } = OFFSETS[direction];
    const steps = Math.abs(dy);
    console.log(`Tunnelling ${dy < 0 ? "down" : "up"} ${steps} blocks toward the ${label} (${direction}).`);
    const ok =
      dy < 0
        ? await digDiagonalTunnel(direction, steps, { width: 1, height: 3 }, start, `a tunnel down to the ${label}`)
        : await digDiagonalTunnelUp(direction, steps, { width: 1, height: 3 }, start);
    if (!ok) return false;
    here = start.offset(x * steps, dy, z * steps);
    await walkTo(here);
  }

  // Along the target's level: first east/west, then north/south, ending next to it
  if (options.aroundWater) return strongholdLeg(here, target, options.levels ?? []);
  const dx = target.x - here.x;
  const dz = target.z - here.z;
  const xLength = Math.abs(dz) > 0 ? Math.abs(dx) : Math.max(0, Math.abs(dx) - 1);
  const leg = (dir: DirectionType, length: number) => digStraightTunnel(dir, length, here, 1);
  if (xLength > 0) {
    if (!(await leg(dx > 0 ? "east" : "west", xLength))) return false;
    here = here.offset(Math.sign(dx) * xLength, 0, 0);
    await walkTo(here);
  }
  const zLength = Math.max(0, Math.abs(dz) - 1);
  if (zLength > 0) {
    if (!(await leg(dz > 0 ? "south" : "north", zLength))) return false;
    here = here.offset(0, 0, Math.sign(dz) * zLength);
    await walkTo(here);
  }
  return true;
}

/** True when nothing but open air (or plants) is above this spot: the sky. */
export function seesSky(pos: Vec3): boolean {
  const top = (bot.game as { minY?: number; height?: number }).minY ?? -64;
  const ceiling = top + ((bot.game as { height?: number }).height ?? 384);
  for (let y = pos.y + 2; y < ceiling; y++) {
    const block = bot.blockAt(new Vec3(pos.x, y, pos.z));
    if (!block) return true; // above the loaded world
    if (block.boundingBox !== "empty" && !block.name.endsWith("_leaves")) return false; // leaves: under a tree, outside
  }
  return true;
}

/**
 * Out on the surface: open sky above, and ground at its feet level ahead it
 * can walk onto (not still at the bottom of the tunnel's own opening).
 */
export function isOutside(feet: Vec3, direction: DirectionType): boolean {
  if (!seesSky(feet)) return false;
  const { x, z } = OFFSETS[direction];
  const empty = (dy: number): boolean => bot.blockAt(feet.offset(x, dy, z))?.boundingBox === "empty";
  return empty(0) || (empty(1) && empty(2)); // flat ground ahead, or one step up onto it
}

/**
 * Digs out to the surface with the reverse diagonal tunnel
 * (digDiagonalTunnelUp), one step at a time, until it can walk out under the
 * open sky. Starts the way the bot faces; if lava or something built is in
 * the way, tries the other directions.
 */
export async function digOutToSurface(maxRise = 120): Promise<boolean> {
  resetTorchSpacing();
  const yaw = bot.entity.yaw;
  // mineflayer yaw: 0 faces north (-z), PI/2 faces west (-x)
  const facing = directionToward(-Math.sin(yaw), -Math.cos(yaw));
  const order: DirectionType[] = [facing, ...(["north", "east", "south", "west"] as DirectionType[]).filter((d) => d !== facing)];

  let risen = 0;
  for (const direction of order) {
    const { x, z } = OFFSETS[direction];
    let first = true; // the first step also clears headroom over where it stands
    while (risen < maxRise) {
      if (isCommandCancelled()) return false;
      const here = bot.entity.position.floored();
      if (isOutside(here, direction)) {
        console.log(`Out on the surface at ${here}.`);
        return true;
      }
      if (!(await digDiagonalTunnelUp(direction, 1, { width: 1, height: 3 }, here, first ? 0 : 1))) break; // blocked: next direction
      first = false;
      await walkTo(here.offset(x, 1, z));
      risen++;
    }
    if (risen >= maxRise) break;
  }
  return seesSky(bot.entity.position.floored());
}
