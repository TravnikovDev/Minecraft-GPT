// Path: src/skills/endgame/state.ts
// The late game's memory (Phase 9) and the dimension helpers every stage
// uses: where its portals are on each side, the fortress and stronghold it
// found, when it first did each big thing, and going between dimensions
// through the portals it knows.

import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import { bot } from "../../core/body";
import { KEEP } from "../../core/limits";
import { goTo } from "../../core/primitives";
import { fail, ok, type ActionResult, type Failed } from "../../core/result";
import { getMemory, updateMemory } from "../../managers/persistenceManager";
import type { Stretch } from "./netherTunnels";
import type { Axis, P3 } from "./geometry";

export type Dimension = "overworld" | "the_nether" | "the_end";
export type Gate = { inner: P3; axis: Axis };
export type Shortcut = {
  room: Gate;
  lit?: boolean;
  tunnel: Stretch[];
  far: Gate;
  /** Only plan a new frame after looking for the portal the game put there. */
  surveyed?: boolean;
  way?: Endgame["netherWay"];
  dug: number;
  whole?: boolean;
  verified?: boolean;
  enclosed?: boolean;
};
export type Endgame = {
  shortcut?: Shortcut;
  portalDry?: boolean;
  expedition?: "out" | "return" | "repack";
  endPillar?: P3;
  endSurface?: P3;
  endStairPending?: boolean;
  dragonKitChecked?: number;
  dragonEnchantingDone?: number;
  /** Length of the routes already searched for gold without finding enough. */
  goldTunnelLength?: number;
  strongholdBase?: { door: P3; inward: P3; passage?: number; ready?: boolean; reserveStocked?: boolean };
  baseTrip?: boolean;
  lightingTrip?: "out" | "return";
  /** Only emptied chests are checked off. Rescan the shelves after every load. */
  scavenging?: {
    trip?: "out" | "return" | "unload";
    checked: string[];
    chests?: string[];
    loose?: P3;
    packed?: Record<string, number>;
    cleared?: boolean;
    done?: boolean;
  };
  landingPending?: boolean;
  endPlatform?: P3;
  endShelter?: P3;
  /** The game day it last found no lava it could get to safely from its mine. */
  noLavaDay?: number;
  /** How it looked then (LAVA_LOOK). */
  noLavaLook?: number;
  /** Its portals: the lower-left cell inside each, and which way each faces. */
  overworldPortal?: P3;
  overworldAxis?: "x" | "z";
  netherPortal?: P3;
  netherAxis?: "x" | "z";
  /** The safe spot round its portal in the Nether stood (before its base). */
  netherSafe?: boolean;
  /** Its base round its portal in the Nether is finished (skills/endgame/portalSite), and as which version of it. */
  netherBase?: boolean;
  netherBaseVersion?: number;
  /** Its tunnel from its base to the fortress (skills/endgame/netherTunnels): how many columns are dug. */
  netherTunnel?: { dug: number; whole?: boolean };
  /** Its sleeve from that tunnel's end into the fortress (worked out once), and its tunnel out looking for a fortress. */
  netherSleeve?: { stretches: unknown[]; dug: number; whole?: boolean; open?: boolean; opening?: P3[] };
  /** The blaze spawner of the fortress its way down leads to (skills/endgame/blazes). */
  blazeSpawner?: P3;
  /** Torches put on and round it: no swarm comes from it. */
  blazeSpawnerLit?: boolean;
  /** Last inspection from the post. Check again in the world before stepping inside. */
  enclosedBlazeRoom?: boolean;
  /** Its spot by the spawner, walled in but for the side facing it (skills/endgame/blazes). */
  blazePost?: P3;
  /** Its covered way from the foot of its shaft to the blaze spawner (skills/endgame/netherTunnels): the steps, how many are walled in, whole once all are. */
  spawnerWay?: { path: P3[]; done: number; whole?: boolean; wide?: boolean };
  /** Its waiting nook off its covered way, a bend out of sight of the spawner's room (skills/endgame/netherTunnels `buildNook`). */
  spawnerNook?: P3;
  /** Where it died in the Nether: its next trip there picks its things up there first, then goes home to heal. */
  netherDropped?: P3 & { retry?: boolean };
  /** A walkway and ladder to a lower bridge, or stairs to a higher one. On stairs the shaft is just the landing, with no ladder. */
  netherWay?: { start: P3; path: P3[]; shaft: { x: number; z: number; top: number; bottom: number }; exit: P3; done: number; levels: number; stairs?: boolean; buried?: boolean; open?: boolean; wide?: boolean; signed?: boolean; hall?: { room: P3[]; mouth: P3; done?: boolean } };
  /** One covered branch per base door. Finished branches remain walkable. */
  warpedSearch?: {
    door: number; dug: number; whole?: boolean; finished: number[]; found?: P3; stalls?: number;
    reach?: number; checkedTo?: number; revisit?: number[];
    farm?: { tunnel: Stretch[]; entrance: number; bridge?: Stretch; radius?: number; stairs?: import("./forestPlatform").ForestStairs; ready?: boolean };
    sleeve?: { target: P3; tunnel: import("./netherTunnels").Stretch[] };
  };
  netherExplore?: { dug: number; whole?: boolean; door?: number; far?: boolean; reach?: number };
  /** What its tunnels passed: the Nether's biomes, and a bastion. */
  netherBiomes?: string[];
  bastion?: P3;
  fortress?: P3;
  stronghold?: P3;
  /** Where it landed after an eye went down over open water. */
  strongholdShore?: P3;
  endPortal?: P3;
  netherVisited?: number;
  /** When the End portal was seen open (it stays open). */
  endPortalOpened?: number;
  endVisited?: number;
  lastEndEntry?: number;
  dragonDefeated?: number;
  cameHome?: number;
  /** Eyes thrown so far: where from and which way each flew (kept between tries). */
  throws?: { x: number; z: number; dx: number; dz: number; down: boolean }[];
  /** Lava it has seen lying open to the sky (skills/endgame/lavaPools). */
  pools?: { x: number; y: number; z: number; sources: number }[];
  /** Ruined portals it has seen (skills/endgame/ruins). */
  ruins?: { x: number; y: number; z: number; open: boolean; done?: boolean }[];
  /**
   * Its trip to them (skills/endgame/obsidianTrip): since when it's out on
   * one, how often that was given up, what of its gear it left for it and in
   * which chests, the first game day for the next one, and the day it last
   * went to bed early for it. `left` and `chests` are those of its ore
   * trips too (skills/tripGear).
   */
  /**
   * The armour it put on the armor stands in its houses (skills/armorStands),
   * by where each stand is: only that is ever taken off them again.
   */
  stands?: { x: number; y: number; z: number; pieces: string[] }[];
  obsidianTrip?: { out?: number; givenUp?: number; left?: Record<string, number>; chests?: { x: number; y: number; z: number }[]; looked?: string[]; notBefore?: number; bedOn?: number };
  /**
   * Its way to lava under its mine (skills/endgame/lavaWay), kept so a trip
   * cut off goes on with it: the tunnel's cell it starts from, its columns
   * (feet and how high each is dug), and the holes it hasn't used yet.
   */
  lavaWay?: {
    from: { x: number; y: number; z: number };
    columns: { x: number; y: number; z: number; high: number }[];
    holes: { stand: { x: number; y: number; z: number }; window: { x: number; y: number; z: number }; sources: number }[];
  };
  /** End portal frame blocks that already have an eye. */
  framesFilled?: number;
};

/** What it knows about the late game so far. */
export function endgame(): Endgame {
  return (getMemory().endgame as Endgame | undefined) ?? {};
}

/** An older finished post can be inspected from cover before committing to a fight. */
export function canVisitWithSword(): boolean {
  const e = endgame();
  return !!(e.blazeSpawner && e.blazeSpawnerLit && e.spawnerWay?.whole && e.spawnerNook && e.enclosedBlazeRoom !== false);
}

export function forestLocated(): boolean {
  const f = endgame().warpedSearch;
  return Boolean(f?.sleeve || f?.found);
}

/** Once the room is found, all supply runs belong to the link until it works both ways. */
export function shortcutDue(): boolean {
  const e = endgame();
  return Boolean(e.endPortal && e.overworldPortal && e.netherPortal && e.netherAxis && !e.shortcut?.verified && dimensionNow() === "overworld");
}

/** Remembers more about the late game (merged). */
export async function noteEndgame(patch: Partial<Endgame>): Promise<void> {
  await updateMemory({ endgame: { ...endgame(), ...patch } });
}

/** The dimension it's in ("minecraft:the_nether" and "the_nether" alike). */
// How lava for obsidian is looked for now (./lavaObsidian): also through a
// peek hole from its tunnels into the caves beside them. A search before
// that found less, and its "none" says nothing now.
export const LAVA_LOOK = 3;
// Game days it waits after a search found no lava it could get to
const NO_LAVA_WAIT_DAYS = 5;

/** True for a few game days after a search found no lava it could get to (endgame.noLavaDay). */
export function noLavaLately(): boolean {
  const e = endgame();
  return e.noLavaDay !== undefined && e.noLavaLook === LAVA_LOOK && (getMemory().dayCount?.day ?? 0) - e.noLavaDay < NO_LAVA_WAIT_DAYS;
}

export function dimensionNow(): Dimension {
  const d = String((bot.game as { dimension?: string }).dimension ?? "overworld").replace(/^minecraft:/, "");
  return d === "the_nether" || d === "the_end" ? d : "overworld";
}

/** How many of these items it carries. */
export const count = (...names: string[]): number => bot.inventory.items().filter((i) => names.includes(i.name)).reduce((n, i) => n + i.count, 0);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Waits until it's in `dim` (a portal takes a few seconds), up to `ms`. */
export async function waitForDimension(dim: Dimension, ms = 20_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (dimensionNow() === dim && bot.entity) {
      // And the land round it there: just through, none of it is in yet, and
      // it took its base by its portal for not there and turned back at once
      const { waitForLand } = await import("../../core/chunks");
      await waitForLand();
      return true;
    }
    await sleep(500);
  }
  return dimensionNow() === dim;
}

/** True when it stands in a Nether portal block now. */
const inPortal = (): boolean => bot.blockAt(bot.entity.position.floored())?.name === "nether_portal";

/**
 * Relights a portal whose inside cell is `cell` when it's gone out (a ghast's
 * fireball puts one out): flint and steel on the obsidian under it.
 */
async function relight(cell: P3): Promise<void> {
  const here = bot.blockAt(new Vec3(cell.x, cell.y, cell.z));
  const under = bot.blockAt(new Vec3(cell.x, cell.y - 1, cell.z));
  if (!here || here.name === "nether_portal" || under?.name !== "obsidian" || count("flint_and_steel") === 0) return;
  const { equipItem, useBlock } = await import("../../core/primitives");
  await goTo(new pf.goals.GoalNear(cell.x, cell.y, cell.z, 2));
  if ((await equipItem("flint_and_steel")).ok) await useBlock(under);
  await sleep(800);
  console.log(`Relit the portal at ${cell.x}, ${cell.y}, ${cell.z}: ${bot.blockAt(new Vec3(cell.x, cell.y, cell.z))?.name}.`);
}

// When a pillager patrol last kept it from its portal
let heldBackAt = 0;
const HELD_BACK_MS = 10 * 60_000;

/** True for a while after a pillager patrol kept it from its portal: a trip doesn't pack and set off again into them. */
export const portalHeldBack = (): boolean => Date.now() - heldBackAt < HELD_BACK_MS;

/** Walks into the portal whose inside cell is `cell` and waits to come out in `to`. */
export async function throughPortal(cell: P3, to: Dimension): Promise<ActionResult> {
  // Standing in a portal already (just came through it): it won't take it
  // back until it has stepped out once
  if (inPortal()) {
    await goTo(new pf.goals.GoalInvert(new pf.goals.GoalNear(cell.x, cell.y, cell.z, 2)));
    await sleep(1_000);
  }
  // (a pillager patrol by it: it keeps off them, and goes later; walking on
  // to it, each time it was let go it came back within reach of them)
  const { blockedByPatrol, keepingOffAPatrol, patrolAbout, patrolBy } = await import("../../actions/patrolReflex");
  const patrol = (): Failed => {
    if (dimensionNow() === "overworld") heldBackAt = Date.now();
    blockedByPatrol(cell);
    return fail("held_back", `a pillager patrol is by my portal at ${cell.x}, ${cell.y}, ${cell.z}`);
  };
  if (patrolBy(cell)) return patrol();
  // Up its mine's stairs first, from down there: no walk finds its way from
  // its bottom floors to its portal through the rock
  const room = endgame().shortcut?.room.inner;
  const atStronghold = room && room.x === cell.x && room.y === cell.y && room.z === cell.z;
  if (!atStronghold && dimensionNow() === "overworld") await (await import("../mine")).upFromTheMine();
  await relight(cell);
  const { throughPortals } = await import("../../core/movements");
  const walked = await throughPortals(() => goTo(new pf.goals.GoalBlock(cell.x, cell.y, cell.z)));
  if (!walked.ok && bot.entity.position.distanceTo(new Vec3(cell.x, cell.y, cell.z)) > 1.5) return keepingOffAPatrol() || patrolAbout() ? patrol() : walked;
  // Standing in the portal: it takes about 4 seconds to go through
  if (await waitForDimension(to)) return ok();
  return keepingOffAPatrol() ? patrol() : fail("refused", `the portal at ${cell.x}, ${cell.y}, ${cell.z} didn't take me`);
}

/**
 * What it takes into the Nether: flint and steel (to relight the way home),
 * a gold helmet when it has the gold (piglins leave a player in gold alone),
 * blocks to bridge and wall off with. Best effort: it says what's missing.
 */
async function packNetherKit(blocksAtBase: number): Promise<void> {
  const { acquire } = await import("../acquire");
  const { liveWorld } = await import("../world");
  const missing: string[] = [];
  if (count("flint_and_steel") === 0 && !(await acquire("flint_and_steel", 1, liveWorld)).ok) missing.push("flint and steel");
  const goldOn = bot.inventory.slots.some((i) => i?.name.startsWith("golden_"));
  if (!goldOn && count("golden_helmet") === 0 && count("gold_ingot") >= 5) await acquire("golden_helmet", 1, liveWorld);
  if (count("golden_helmet") === 0 && !goldOn) missing.push("a gold helmet");
  if (count("cobblestone", "cobbled_deepslate", "dirt") + blocksAtBase < KEEP.blocksToWalkWith) await acquire("cobblestone", KEEP.blocksToWalkWith, liveWorld);
  if (missing.length > 0) console.log(`Nether: going without ${missing.join(" or ")}.`);
}

/**
 * Gets it to the Nether or the overworld through the portals it knows
 * (the End is only reached through the stronghold: see stronghold.ts).
 */
export async function goToDimension(dim: "overworld" | "the_nether", blocksAtBase = 0): Promise<ActionResult> {
  const now = dimensionNow();
  if (now === dim) return ok();
  const e = endgame();
  if (now === "the_end") return fail("refused", "I can only leave the End through its exit portal once the dragon is dead");
  const portal = dim === "the_nether" ? e.overworldPortal : e.netherPortal;
  if (!portal) return fail("not_found", dim === "the_nether" ? "I have no Nether portal yet" : "I don't know where my portal home is");
  // (a pillager patrol by its portal: later, and nothing packed for it now)
  const { patrolBy } = await import("../../actions/patrolReflex");
  if (patrolBy(portal)) return fail("held_back", `a pillager patrol is by my portal at ${portal.x}, ${portal.y}, ${portal.z}`);
  if (dim === "the_nether") await packNetherKit(blocksAtBase);
  const went = await throughPortal(portal, dim);
  if (went.ok && dim === "the_nether") {
    const { wearBestArmor } = await import("../../actions/armor");
    await wearBestArmor(); // the gold helmet goes on in the Nether
  }
  return went;
}

/**
 * Remembers where it comes out of a portal, however it went through (on
 * purpose, or by stumbling in): the Nether side is the way home.
 */
export function registerPortalWatch(): void {
  bot.on("respawn", () => {
    setTimeout(() => {
      if (!bot.entity || !inPortal()) return; // a death's respawn, not a portal
      const p = bot.entity.position.floored();
      const spot = { x: p.x, y: p.y, z: p.z };
      const dim = dimensionNow();
      const e = endgame();
      // The other end of the stronghold tunnel is a separate portal.
      if (dim === "the_nether" && (!e.netherPortal || !e.netherVisited)) void noteEndgame({ netherPortal: e.netherPortal ?? spot, netherVisited: e.netherVisited ?? Date.now() });
      else if (dim === "overworld" && !e.overworldPortal) void noteEndgame({ overworldPortal: spot });
    }, 1_500);
  });
}
