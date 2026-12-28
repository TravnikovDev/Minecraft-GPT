// Path: src/core/movements.ts
// The one set of walking rules (pathfinder Movements) used everywhere. Before
// this, several actions created fresh default Movements, which dig through any
// block and never use doors: the bot broke the walls of the owner's house (and
// a dragon egg) to reach a bed instead of using the door.
//
// Rules:
// - While walking, the bot may only dig through natural terrain (dirt, stone,
//   sand, leaves...). Anything built (planks, cobblestone, glass, bricks,
//   doors, beds, chests, decorations) is never broken to get somewhere.
// - No vertical shafts: it never digs the block under its feet to go
//   straight down, or the block over its head to go straight up. Like a
//   player, it digs stairs (one forward, one down or up) instead.
// - Wooden doors count as passable; actions/doors.ts opens them as the bot
//   walks through and closes them behind it. Fence gates use the pathfinder's
//   own gate opening.

import type { Bot } from "mineflayer";
import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { besideADoor, isOwnBlock, isOwnScaffold, strands } from "./scaffold";
import { forbiddenAt } from "./forbidden";
import { isKeptOpen } from "./keptOpen";
import { adrift, isWater, mayCross, MOST_WATER, swimsFreely, swumSoFar, wetIn } from "./water";

// Natural blocks the bot may dig through when its path needs it
const NATURAL = [
  /^(dirt|coarse_dirt|rooted_dirt|grass_block|podzol|mycelium|mud|muddy_mangrove_roots|clay|gravel|sand|red_sand)$/,
  // (a geode: its shell and its amethyst, never the budding blocks its crystals grow on)
  /^(stone|deepslate|andesite|diorite|granite|tuff|calcite|smooth_basalt|amethyst_block|dripstone_block|pointed_dripstone|sandstone|red_sandstone)$/,
  // (its crystals too: taken for something built, they shut it in on a geode's floor)
  /^(amethyst_cluster|(small|medium|large)_amethyst_bud)$/,
  // (never infested stone or deepslate: there's a silverfish in it, so tunnels end there)
  /^(netherrack|soul_sand|soul_soil|basalt|blackstone|end_stone|magma_block)$/,
  /^(snow|snow_block|powder_snow|moss_block|moss_carpet|terracotta|[a-z_]+_terracotta)$/,
  /_ore$/,
  /_leaves$/,
  /^(short_grass|grass|tall_grass|fern|large_fern|dead_bush|vine|glow_lichen|hanging_roots|sweet_berry_bush)$/,
];
export const isNatural = (name: string): boolean => !name.includes("glazed") && NATURAL.some((re) => re.test(name));

// Doors that didn't open when the bot used them (a protected area, adventure
// mode): the path search treats them as walls again until the next connection
// Doors that wouldn't open, and till when they're walls: one that didn't open
// once (a laggy server, someone in its doorway) was a wall for good, and shut
// it inside its own castle
const solidDoors = new Map<string, number>();
const SOLID_DOOR_MS = 60_000;
const doorSolid = (k: string): boolean => {
  const until = solidDoors.get(k);
  if (until === undefined) return false;
  if (until > Date.now()) return true;
  solidDoors.delete(k);
  return false;
};
const posKey = (p: { x: number; y: number; z: number }): string => `${p.x},${p.y},${p.z}`;

/** A door that wouldn't open: route around it (both halves). */
export function markDoorSolid(lower: { x: number; y: number; z: number }): void {
  const until = Date.now() + SOLID_DOOR_MS;
  solidDoors.set(posKey(lower), until);
  solidDoors.set(posKey({ x: lower.x, y: lower.y + 1, z: lower.z }), until);
}

/** Forgets doors that wouldn't open (a new connection). */
export function clearSolidDoors(): void {
  solidDoors.clear();
}

/** Wooden doors (iron doors need redstone, so they stay walls). */
// (and wooden fence gates: its fields' gates open and close the same way, owner's fences)
export const isWoodenDoor = (name: string): boolean => (name.endsWith("_door") && name !== "iron_door") || name.endsWith("_fence_gate");

// Its shelter's walls, roof and floor, and its mine stairs' floors and side
// walls: never dug through by a walk or a collect ("stone in sight" carved
// into them; a walk from the grass above dug a hole to the sky over the
// exit; a walk stuck on a step dug around it and broke the stairs, owner:
// "unacceptable"). Set by actions/building and skills/mine, one set each.
const protectedCells = new Map<string, Set<string>>();

/** The cells no walk or collect may break, for one owner of them ("shelter", "mine"); replaces that owner's previous set. */
export function protectCells(cells: Array<{ x: number; y: number; z: number }>, owner = "shelter"): void {
  protectedCells.set(owner, new Set(cells.map((c) => `${c.x},${c.y},${c.z}`)));
}

/** Which of its places keeps this cell ("shelter", "mine"), or null. */
export function protectedBy(p: { x: number; y: number; z: number }): string | null {
  const key = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  for (const [owner, cells] of protectedCells) if (cells.has(key)) return owner;
  return null;
}

/** True for a protected cell (its shelter's shell, its mine stairs). */
export function isProtected(p: { x: number; y: number; z: number }): boolean {
  const key = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  for (const cells of protectedCells.values()) if (cells.has(key)) return true;
  return false;
}

// Steps a walk got stuck on (jumping at a ledge it never got up, fresh-world
// test: the next walk planned the very same step, again and again). For a
// minute they cost so much that the route goes another way, as a player would.
const avoidedSteps = new Map<string, number>();
const AVOID_STEP_MS = 60_000;
// A cost, not a ban: the pathfinder drops any move over 100, and one stall in
// the 1-wide shelter stairs must not block the only way in (architect review)
const STUCK_STEP_COST = 15;
// What a step right beside lava costs more (a cost, under the pathfinder's 100: never a ban)
const BESIDE_LAVA_COST = 20;
// No block a walk places has more open air than this under it (a ravine)
// How many of its own blocks a walk builds up on, at most (see tooTall)
const TOWER_MOST = 8;
const DROP_UNDER_PLACED = 5;
// Its own shelter's stairs, doorways and room, and its mine stairs: never avoided
const ownPassages = new Map<string, Set<string>>();
const isOwnPassage = (key: string): boolean => {
  for (const cells of ownPassages.values()) if (cells.has(key)) return true;
  return false;
};

/** True for a cell of its own passages (shelter, mine stairs and floors). */
export function inOwnPassage(p: { x: number; y: number; z: number }): boolean {
  return isOwnPassage(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`);
}

/**
 * True for a cell of its own passages (shelter stairs, doorways and room,
 * mine stairs) or right next to one: nothing it places goes there (owner:
 * the shelter's exit is untouchable; a furnace on its first step shut it in,
 * and it dug a new way out into its mine).
 */
export function nearOwnPassage(p: { x: number; y: number; z: number }): boolean {
  const x = Math.floor(p.x);
  const y = Math.floor(p.y);
  const z = Math.floor(p.z);
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) if (isOwnPassage(`${x + dx},${y + dy},${z + dz}`)) return true;
  return false;
}

/**
 * True for a block that walls its mine's tunnels in (a wall, floor or
 * ceiling cell right next to a tunnel cell, not one itself): no walk breaks
 * it, except while it gathers ore it saw (owner: the sleeves are 1 wide and
 * 3 high, the pokeholes 5 long, 1 wide, 3 high, and the walks cut their own
 * shortcuts into the walls and ceilings between them, "a mess"; but "if the
 * bot sees resources he must gather them", and a sleeve floor broken on the
 * way is mended, see skills/mine).
 */
export function wallsMine(p: { x: number; y: number; z: number }): boolean {
  const now = ownPassages.get("mine");
  const past = ownPassages.get("mine past");
  if ((!now || now.size === 0) && (!past || past.size === 0)) return false;
  const has = (k: string): boolean => (now?.has(k) ?? false) || (past?.has(k) ?? false);
  const x = Math.floor(p.x);
  const y = Math.floor(p.y);
  const z = Math.floor(p.z);
  if (has(`${x},${y},${z}`)) return false;
  for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const) {
    if (has(`${x + dx},${y + dy},${z + dz}`)) return true;
  }
  return false;
}

// Gathering ore it saw: its walks may cut through the mine's walls to it
let gathering = 0;

/** Runs `fn` (getting ore it saw in its mine) with the mine's walls open to its walks. */
export async function whileGathering<T>(fn: () => Promise<T>): Promise<T> {
  gathering++;
  try {
    return await fn();
  } finally {
    gathering--;
  }
}

// The only blocks walks may dig now (null: as ever)
let digOnly: ((p: { x: number; y: number; z: number }) => boolean) | null = null;

/** Runs `fn` with its walks digging only what `may` allows (walled in, its own way out still opens). */
export async function diggingOnly<T>(may: (p: { x: number; y: number; z: number }) => boolean, fn: () => Promise<T>): Promise<T> {
  const before = digOnly;
  digOnly = may;
  try {
    return await fn();
  } finally {
    digOnly = before;
  }
}

// The only places walks may put blocks now (null: as ever)
let placeOnly: ((p: { x: number; y: number; z: number }) => boolean) | null = null;

/** Runs `fn` with its walks building only where `may` allows (how high it climbs for something). */
export async function placingOnly<T>(may: (p: { x: number; y: number; z: number }) => boolean, fn: () => Promise<T>): Promise<T> {
  const before = placeOnly;
  placeOnly = may;
  try {
    return await fn();
  } finally {
    placeOnly = before;
  }
}

// Where walks may go now, by who says so (none: as ever)
type StepRule = (block: { position: { x: number; y: number; z: number }; skyLight?: number; boundingBox?: string }) => boolean;
const stepRules = new Map<string, StepRule>();

// Jump and drop checks include the space over a step, sometimes without
// asking about the landing. Only walk on the exact floor checked for a run.
let walkingSurface: Set<string> | null = null;
export function setWalkingSurface(feet: Array<{ x: number; y: number; z: number }> | null): void {
  walkingSurface = feet && new Set(feet.map(posKey));
}

/** Its walks only go where `rule` allows from now on; null: no longer. */
export function setStepRule(name: string, rule: StepRule | null): void {
  if (rule) stepRules.set(name, rule);
  else stepRules.delete(name);
}
/** Whether the current walk's rules allow this cell. */
export function stepAllowed(block: Parameters<StepRule>[0]): boolean {
  for (const rule of stepRules.values()) if (!rule(block)) return false;
  return true;
}
function outOfBounds(block: { position?: { x: number; y: number; z: number }; skyLight?: number }): number {
  if (stepRules.size === 0 || !block.position) return 0;
  return stepAllowed(block as Parameters<StepRule>[0]) ? 0 : 10_000;
}

// No walk steps into a portal unless it's going through on purpose
// (`throughPortals`): standing in one 4 seconds takes it to the other side.
// Picking up a block it dropped by its new portal, it stood in it and was
// taken into the Nether in its diamond gear
let portalsOk = 0;
function intoAPortal(block: { name?: string }): number {
  return portalsOk === 0 && (block.name === "nether_portal" || block.name === "end_portal") ? 10_000 : 0;
}

/** Runs `fn` with its walks allowed into portals (going through one on purpose). */
export async function throughPortals<T>(fn: () => Promise<T>): Promise<T> {
  portalsOk++;
  try {
    return await fn();
  } finally {
    portalsOk--;
  }
}

// Walks of work that is digging its way (collecting blocks, to someone under ground)
let digging = 0;

/** Runs `fn` with its walks digging up on the ground too (see core/overGround). */
export async function diggingWalks<T>(fn: () => Promise<T>): Promise<T> {
  digging++;
  try {
    return await fn();
  } finally {
    digging--;
  }
}

/** True when nothing but `rule` (if anything) says what walks may dig now. */
export const onlyHeldBy = (rule: (p: { x: number; y: number; z: number }) => boolean): boolean => digOnly === null || digOnly === rule;

// Up on the ground: what walks may dig from where it stands (null: anything
// they may elsewhere). Set by core/overGround
let upTop: () => ((p: { x: number; y: number; z: number }) => boolean) | null = () => null;

/** Sets what walks may dig from where the bot is. */
export function setGroundRule(rule: typeof upTop): void {
  upTop = rule;
}

// On a trip in the Nether: what walks may dig (only in its own passages: a
// way of its own dug through the netherrack led it across the open Nether).
// Null: as ever. Set by skills/endgame/netherTrip
let netherDig: ((p: { x: number; y: number; z: number }) => boolean) | null = null;

/** Sets what walks may dig in the Nether on a trip (null: no such rule). */
export function setNetherDig(rule: typeof netherDig): void {
  netherDig = rule;
}

/** True when a walk may dig the block at `p` now: what diggingOnly allows, else by the rule for where it is. */
export function walksMayDig(p: { x: number; y: number; z: number }): boolean {
  if (walledIn()) return true;
  if (digOnly !== null) return digOnly(p);
  if (netherDig !== null) return netherDig(p);
  return digging > 0 || (upTop()?.(p) ?? true);
}

/** The room, doors and steps stay clear even while the shelter needs repairs. */
export const inShelterPassage = (p: { x: number; y: number; z: number }): boolean =>
  ownPassages.get("shelter")?.has(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) ?? false;

/** True for a cell of its mine's own passages. */
export const inMinePassage = (p: { x: number; y: number; z: number }): boolean => {
  const k = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  return (ownPassages.get("mine")?.has(k) ?? false) || (ownPassages.get("mine past")?.has(k) ?? false);
};

/** True in its own passages, or within `r` of one. */
export function byOwnPassage(p: { x: number; y: number; z: number }, r: number): boolean {
  if (inOwnPassage(p)) return true;
  for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) for (let dz = -r; dz <= r; dz++) if (inOwnPassage({ x: p.x + dx, y: p.y + dy, z: p.z + dz })) return true;
  return false;
}

// The ground beside its shallow mine stairs, up to over the surface: no walk
// digs it (owner, 2026-11-28: "the bot again cut an alternative tunnel into
// its mine; to get to the mine it goes to the shelter first, then the mine").
// Only walks: torches, fields and ore it gathers there are not affected.
const noDigCells = new Map<string, Set<string>>();

/** Cells no walk digs through, for one owner ("mine"); replaces that owner's previous set. */
export function setNoDig(cells: Array<{ x: number; y: number; z: number }>, owner = "mine"): void {
  noDigCells.set(owner, new Set(cells.map((c) => `${c.x},${c.y},${c.z}`)));
}

/** True for a cell no walk digs through. */
export function noDig(p: { x: number; y: number; z: number }): boolean {
  const key = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  for (const cells of noDigCells.values()) if (cells.has(key)) return true;
  return false;
}

/** The cells of its own passages (shelter, mine stairs): stalls there are never held against them. */
export function setOwnPassages(cells: Array<{ x: number; y: number; z: number }>, owner = "shelter"): void {
  ownPassages.set(owner, new Set(cells.map((c) => `${c.x},${c.y},${c.z}`)));
}

/** A step (the cell it was trying to move into) to route around for a while. */
export function avoidStep(p: { x: number; y: number; z: number }): void {
  const key = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  if (isOwnPassage(key)) return;
  avoidedSteps.set(key, Date.now() + AVOID_STEP_MS);
}

// A cell where its head would be under water too: a cost, not a ban (a short
// swim stays possible), so a dry way round or a dug way is preferred (game
// test: called to its owner, the shortest way went through a flooded cave
// under a stone ceiling; it ran out of air and lost 6 health)
const SUBMERGED_COST = 6;
const isWet = (b: { name: string; getProperties: () => Record<string, unknown> } | null): boolean =>
  b !== null && (b.name === "water" || b.name === "bubble_column" || b.getProperties()["waterlogged"] === true);

// The sides and top of a block: water or lava there floods in when it's broken
const OPEN_TO = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]] as const;
const LIQUID = /^(water|lava|bubble_column)$/;

/**
 * True when breaking the block at `p` would let water or lava in (some at
 * its sides or on top: owner, never dig a block with water behind it).
 * Pure over `look`.
 */
export function liquidBehind(p: { x: number; y: number; z: number }, look: (x: number, y: number, z: number) => string | null): boolean {
  return OPEN_TO.some(([dx, dy, dz]) => LIQUID.test(look(p.x + dx, p.y + dy, p.z + dz) ?? ""));
}

/** True for a bubble column's state that pulls down (over magma; up over soul sand). */
export const pullsDown = (props: Record<string, unknown>): boolean => props["drag"] === true || props["drag"] === "true";

// Out of the water, a walk never goes under it (owner: again and again it
// walked into water on its way and drowned; a cost of 6 still let a walk
// through a flooded canyon). A ban (the pathfinder drops any move over 100).
// In the water already, the cost stays: it must be able to swim out.
const SUBMERGED_BAN = 10_000;

/** The step cost for cells under water head and feet, for this bot's world: banned unless it's under water itself. */
const submergedStep = (bot: Bot) => (block: { position?: { x: number; y: number; z: number } }): number => {
  const p = block.position;
  if (!p) return 0;
  const at = (y: number) => bot.blockAt(new Vec3(p.x, y, p.z)) as { name: string; getProperties: () => Record<string, unknown> } | null;
  if (!(isWet(at(p.y)) && isWet(at(p.y + 1)))) return 0;
  const me = bot.entity?.position;
  const meWet = me ? isWet(bot.blockAt(me.offset(0, 1.62, 0).floored()) as never) || isWet(bot.blockAt(me.floored()) as never) : false;
  return meWet ? SUBMERGED_COST : SUBMERGED_BAN;
};

// Walled in (game test: a pocket of its mine shut by its own cobblestone
// seals on every side, the way back under water; every walk had "no path"
// for three hours): for a while its walks may break the cobblestone and dirt
// it puts down (plugs, seals, patches), next to its own passages only; never
// its shelter's or mine's shell, never with water or lava behind
const WALL_FILLERS = new Set(["cobblestone", "cobbled_deepslate", "dirt"]);
let walledInUntil = 0;

/** Walled in for `ms` from now (0: no longer). */
export function setWalledIn(ms: number): void {
  walledInUntil = ms > 0 ? Date.now() + ms : 0;
}

/** True while its walks may break through its own fillers to get out. */
export const walledIn = (): boolean => Date.now() < walledInUntil;

function stuckStep(block: { position?: { x: number; y: number; z: number } }): number {
  if (!block.position || avoidedSteps.size === 0) return 0;
  const until = avoidedSteps.get(`${block.position.x},${block.position.y},${block.position.z}`);
  return until !== undefined && until > Date.now() ? STUCK_STEP_COST : 0;
}

// Every walking-rules object built here (anything else digs through walls)
const safeRules = new WeakSet<object>();

/** True when these are walking rules built by safeMovements. */
export const isSafeMovements = (moves: unknown): boolean => typeof moves === "object" && moves !== null && safeRules.has(moves);

// Why it's in a hurry now ("fight", "dusk"): sprinting while any holds
const hurries = new Set<string>();

/** In a hurry (sprinting on its walks) or not, for `reason`; ordinary errands walk. */
export function setHurry(bot: Bot, reason: string, on: boolean): void {
  if (on) hurries.add(reason);
  else hurries.delete(reason);
  const rules = sharedRules.get(bot);
  if (rules) rules.allowSprinting = hurries.size > 0;
}

/** Whether it sprints on its walks now. */
export const inAHurry = (reason?: string): boolean => reason === undefined ? hurries.size > 0 : hurries.has(reason);

// The bot's one shared set of walking rules (per connection: per Bot object)
const sharedRules = new WeakMap<Bot, pf.Movements>();

/**
 * The walking rules everyone uses, built once per connection. Building them
 * walks the whole block registry, so callers must not rebuild them; changing
 * a setting on this object changes it for every walk.
 */
export function walkingRules(bot: Bot): pf.Movements {
  let rules = sharedRules.get(bot);
  if (!rules) {
    hurries.clear(); // a new connection starts unhurried
    rules = safeMovements(bot);
    sharedRules.set(bot, rules);
  }
  return rules;
}

/**
 * Runs a move generator and drops the move it added if that move digs, unless
 * all it digs is the bot's own scaffolding (climbing down its own pillar is
 * how a player gets off one).
 */
function withoutDigging(neighbors: { toBreak: { x: number; y: number; z: number }[] }[], generate: () => void): void {
  const before = neighbors.length;
  generate();
  const added = neighbors[neighbors.length - 1];
  if (neighbors.length > before && added.toBreak.some((p) => !isOwnBlock(p))) neighbors.pop();
}

// What a search knows of the water is kept this long
const WATER_MS = 500;
// What each wet place costs a way on top
const WATER_COST = 1;

/** Builds a fresh copy of the walking rules (only for a one-off variant, e.g. no digging). */
export function safeMovements(bot: Bot): pf.Movements {
  const doorIds = new Set(bot.registry.blocksArray.filter((b) => isWoodenDoor(b.name)).map((b) => b.id));

  // No more than MOST_WATER blocks of water on the way, in one stretch: each
  // move knows how far it has come through it (see core/water)
  type Swimming = { x: number; y: number; z: number; cost: number; toPlace?: unknown[]; swum?: number };
  const isWet = wetIn((x, y, z) => bot.blockAt(new Vec3(x, y, z), false)?.name ?? null);
  // (asked for again and again in a search)
  const known = new Map<string, boolean>();
  const wet = (x: number, y: number, z: number): boolean => {
    const key = `${x},${y},${z}`;
    let is = known.get(key);
    if (is === undefined) known.set(key, (is = isWet(x, y, z)));
    return is;
  };
  const crossable = new Map<string, boolean>();
  // A bridge a block above the surface has air at both the feet and
  // the proposed floor. Check new supports at the water level. Walking
  // on an existing bridge still counts as dry ground.
  const crossing = (m: Swimming) => {
    if (wet(m.x, m.y, m.z)) return m;
    if (!m.toPlace?.length) return null;
    for (let d = 1; d <= DROP_UNDER_PLACED + 1; d++) {
      const b = bot.blockAt(new Vec3(m.x, m.y - d, m.z), false);
      if (!b || b.boundingBox === "block") break;
      if (isWater(b.name)) return { x: m.x, y: m.y - d + 1, z: m.z };
    }
    return null;
  };
  let rule = { when: 0, free: false, swum: 0 };
  const throughLittleWater = (from: Swimming, moves: Swimming[]): Swimming[] => {
    // (worked out again at once when an emergency begins: kept from before
    // it, every way through the water to land was refused, and it stayed in
    // a lake two blocks from the shore with "no path")
    if (Date.now() - rule.when > WATER_MS || (!rule.free && swimsFreely())) {
      rule = { when: Date.now(), free: swimsFreely() || adrift(), swum: swumSoFar() };
      crossable.clear();
      known.clear();
    }
    return moves.filter((m) => {
      const at = crossing(m);
      if (!at) {
        m.swum = 0;
        return true;
      }
      m.swum = (from.swum ?? rule.swum) + Math.max(1, Math.hypot(m.x - from.x, m.z - from.z));
      // Of two ways as long, the one with less water
      m.cost += WATER_COST;
      if (rule.free) return true;
      if (m.swum > MOST_WATER) return false;
      // A first step out of the water may be the only way up from the
      // sea floor. A new span above the surface needs a bank even then.
      if (m.toPlace?.length && (from.swum !== undefined || at.y !== m.y) && !mayCross(at, wet, 1)) return false;
      const key = posKey(at);
      let may = crossable.get(key);
      if (may === undefined) crossable.set(key, (may = mayCross(at, wet)));
      return may;
    });
  };

  // True where a fall from feet level `y` would be further than a walk drops:
  // water under it is no drop, lava is the worst of them
  const deepUnder = (x: number, y: number, z: number, drop: number): boolean => {
    for (let down = 1; down <= drop + 1; down++) {
      const b = bot.blockAt(new Vec3(x, y - down, z), false);
      if (b?.name === "lava") return true;
      if (!b || b.boundingBox === "block" || /^(water|bubble_column)$/.test(b.name)) return false;
    }
    return true;
  };

  // Doors read as open air to the path search; the door opener does the rest
  class SafeMovements extends pf.Movements {
    // No jump over a deep gap: one that falls short ends at the bottom of it
    // (it fell 19 blocks into a ravine's mouth it could have walked round)
    getMoveParkourForward(...args: Parameters<pf.Movements["getMoveParkourForward"]>): void {
      const [node, dir, neighbors] = args;
      const jumps: typeof neighbors = [];
      super.getMoveParkourForward(node, dir, jumps);
      for (const to of jumps) {
        // Jumping across an irrigation hole can turn the landing row back into dirt.
        if (bot.blockAt(new Vec3(to.x, to.y - 1, to.z), false)?.name === "farmland") continue;
        const far = Math.abs(to.x - node.x) + Math.abs(to.z - node.z);
        let deep = false;
        for (let d = 1; d < far && !deep; d++) deep = deepUnder(node.x + dir.x * d, node.y, node.z + dir.z * d, this.maxDropDown);
        if (deep) continue;
        // Pathfinder checks jump exclusions at head height. A stalled
        // landing is remembered at the feet, just like an ordinary step.
        to.cost += stuckStep({ position: to });
        neighbors.push(to);
      }
    }

    // A drop never lands on or in pointed dripstone (the steps it takes are
    // looked at; where a drop lands wasn't, and it fell onto the points)
    getLandingBlock(...args: Parameters<pf.Movements["getLandingBlock"]>): ReturnType<pf.Movements["getLandingBlock"]> {
      // Straight down a ladder: a rung at a time, into the one under it (a
      // ladder isn't ground to land on, see getBlock; a shaft's ladder is
      // longer than any drop)
      const [node, dir] = args as unknown as [Vec3, { x: number; z: number }];
      if (dir.x === 0 && dir.z === 0) {
        const rung = this.getBlock(node as never, 0, -1, 0);
        if (rung.climbable && !rung.liquid) return rung;
      }
      // Sideways onto a ladder that goes down through the floor (a tower's
      // from any of its rooms, a loft's from above): into its cell, and down
      // it a rung at a time from there. With a ladder no ground, that step
      // looked like a drop too deep to take, and it was shut in up there
      if (dir.x !== 0 || dir.z !== 0) {
        const into = this.getBlock(node as never, dir.x, 0, dir.z);
        const under = this.getBlock(node as never, dir.x, -1, dir.z);
        if (under.climbable && !under.liquid && (into.climbable || into.safe) && !into.liquid) return into as unknown as ReturnType<pf.Movements["getLandingBlock"]>;
      }
      const land = super.getLandingBlock(...args);
      const none = null as unknown as ReturnType<pf.Movements["getLandingBlock"]>;
      const at = (land as unknown as { position?: Vec3; liquid?: boolean } | null)?.position;
      if (land && at && onAPoint(land as unknown as { position: Vec3 }) > 0) return none;
      // Into water no further than onto land, digging straight down too (and
      // never into a whirlpool: whirlpool, below)
      const from = args[0] as unknown as { y: number };
      if (land && at && (land as unknown as { liquid?: boolean }).liquid && (from.y - at.y > this.maxDropDown || whirlpool({ position: at }) > 0)) return none;
      return land;
    }

    getBlock(...args: Parameters<pf.Movements["getBlock"]>): ReturnType<pf.Movements["getBlock"]> {
      const block = super.getBlock(...args);
      if (block && doorIds.has(block.type) && !doorSolid(posKey(block.position))) {
        block.safe = true;
        block.physical = false;
        block.replaceable = false;
        // The pathfinder clicks "openable" blocks that have a shape; a door has
        // one open or closed, so it would shut an open door in the bot's face.
        // actions/doors.ts opens and closes doors instead.
        block.openable = false;
      }
      // A ladder is climbed, never stood on: the game's data gives it a full
      // block's box, so a way was planned jumping up onto its lowest rung as
      // onto a floor, and it stood at the foot of a loft's ladder for good
      if (block?.climbable) block.physical = false;
      return block;
    }

    // Its own scaffolding (cobblestone, dirt) may be taken down, though it
    // looks built: nothing else it placed or anyone built is ever broken
    safeToBreak(...args: Parameters<pf.Movements["safeToBreak"]>): boolean {
      const [block] = args;
      // Never in an area it must keep out of, its own scaffolding included
      if (block?.position && forbiddenAt(block.position)) return false;
      // Walled in: its own fillers beside its passages, unless protected
      // (and its own field's fence or gate: game test, shut in its field by a
      // gate that opened onto its shelter's ground, 9 minutes; the fence is
      // put back when the field is tended)
      const ownFence = !!block?.position && walledIn() && /_fence(_gate)?$/.test(block.name) && protectedBy(block.position) === "farm";
      const wallIn = ownFence || (!!block?.position && walledIn() && WALL_FILLERS.has(block.name) && nearOwnPassage(block.position));
      if (wallIn && !ownFence && this.exclusionBreak(block as never) >= 100) return false;
      if (block?.position && (wallIn || isOwnBlock(block.position, block.name))) {
        // Only "built" is waived: next to water or lava, or under sand and
        // gravel, its own scaffolding stays too (same checks as for any block)
        if (!this.canDig) return false;
        const p = block.position;
        // (never one that more of its scaffolding stands on: that would hang in the air)
        if (isOwnScaffold(p, block.name) && strands(p)) return false;
        const near = (dx: number, dy: number, dz: number) =>
          this.getBlock(p as never, dx, dy, dz) as unknown as { liquid?: boolean; canFall?: boolean };
        if (this.dontCreateFlow && [near(0, 1, 0), near(-1, 0, 0), near(1, 0, 0), near(0, 0, -1), near(0, 0, 1)].some((b) => b.liquid)) return false;
        if (this.dontMineUnderFallingBlock && near(0, 1, 0).canFall) return false;
        return true;
      }
      return super.safeToBreak(...args);
    }

    // Swimming, nothing is dug: the pathfinder only starts a dig while it
    // stands on the ground, so it would swim against that block until it
    // gave up (core/primitives cuts a ledge at the water's edge instead)
    getNeighbors(...args: Parameters<pf.Movements["getNeighbors"]>): ReturnType<pf.Movements["getNeighbors"]> {
      const moves = super.getNeighbors(...args);
      if (walkingSurface) {
        const floor = walkingSurface;
        return moves.filter(m => floor.has(posKey(m)) && Math.abs(m.y - args[0].y) <= 1 &&
          !m.parkour && !m.toBreak.length && !m.toPlace.length);
      }
      const at = (dy: number) => this.getBlock(args[0] as never, 0, dy, 0) as unknown as { liquid?: boolean; physical?: boolean };
      const may = at(0).liquid && !at(-1).physical ? moves.filter((m) => m.toBreak.length === 0) : moves;
      return throughLittleWater(args[0] as unknown as Swimming, may as unknown as Swimming[]) as unknown as typeof moves;
    }

    // Never through a doorway at a slant: the frame or the open door's leaf is
    // in the way, and it stood against it until it gave up. Straight in and out
    getMoveDiagonal(...args: Parameters<pf.Movements["getMoveDiagonal"]>): void {
      const [node, dir] = args;
      for (const [x, z] of [[0, 0], [dir.x, dir.z], [dir.x, 0], [0, dir.z]] as const) if (doorIds.has(this.getBlock(node as never, x, 0, z).type)) return;
      super.getMoveDiagonal(...args);
    }

    // Straight down by digging the block underfoot: a 1x1 shaft no player
    // digs. Falling into an existing hole or climbing down a ladder is fine.
    getMoveDown(...args: Parameters<pf.Movements["getMoveDown"]>): void {
      withoutDigging(args[1], () => super.getMoveDown(...args));
    }

    // Straight up by digging the block overhead (pillaring through the
    // ceiling). Climbing a ladder or pillaring in the open is fine.
    getMoveUp(...args: Parameters<pf.Movements["getMoveUp"]>): void {
      withoutDigging(args[1], () => super.getMoveUp(...args));
    }
  }

  const moves = new SafeMovements(bot);
  // In the pathfinder's openable set, a door is walked through at the middle
  // of its floor; otherwise the bot aims at the top of the swung-open door
  // leaf, can never get there and stands in the doorway until "stuck"
  for (const id of doorIds) moves.openable.add(id);
  for (const block of bot.registry.blocksArray) {
    // (bamboo can shut it in on every side: the rule for walks up on the
    // ground, core/overGround, says when it may go, in a hole or cut off)
    if (!isNatural(block.name) && block.name !== "bamboo") moves.blocksCantBreak.add(block.id);
  }
  // Never up on a stalk of bamboo: it's 3 pixels wide, and not in the middle
  const bamboo = bot.registry.blocksByName["bamboo"]?.id;
  if (bamboo !== undefined) moves.fences.add(bamboo);
  // Nor up on an amethyst crystal: most stick out of a wall or hang, a sliver
  // of their block, and a way up two of them dropped it to the geode's floor
  for (const block of bot.registry.blocksArray) if (/amethyst_(bud|cluster)$/.test(block.name)) moves.fences.add(block.id);
  moves.canDig = true; // natural terrain only (see above)
  // Into water no deeper a drop than onto land: a walk dropped 23 blocks
  // into water with a whirlpool under it, and following its owner it
  // dropped 31 blocks at a pool, drifted past it as it fell and hit the ground
  moves.infiniteLiquidDropdownDistance = false;
  // Never through a sweet berry bush (they hurt: 7 health on one walk, then
  // a zombie finished it, fresh-world test); walking right next to one is
  // fine (owner: avoid them, but only by the one block)
  const berries = bot.registry.blocksByName["sweet_berry_bush"]?.id;
  if (berries !== undefined) moves.blocksToAvoid.add(berries);
  // Never into powder snow: it has no shape, so a walk took it for air, but
  // it sinks in there, hardly moves and freezes. Avoided, a walk goes round
  // it or breaks it out of its way, no drop lands in it, and a way over it
  // is bridged
  const powderSnow = bot.registry.blocksByName["powder_snow"]?.id;
  if (powderSnow !== undefined) moves.blocksToAvoid.add(powderSnow);
  // Never over a bed (game test: every walk out of its shelter planned a way
  // over its new bed and along the table, the server put it back 120 times
  // and it stood wedged on the bed for minutes); the room's aisle is the way
  for (const block of bot.registry.blocksArray) if (block.name.endsWith("_bed")) moves.blocksToAvoid.add(block.id);
  // Areas it must keep out of (core/forbidden): never dig there (a hard ban),
  // and building there costs too much to choose (the primitives refuse it anyway)
  // (its fields' ground is kept from collecting and tunnels, not from its own
  // walks: in a crater in its field it could neither dig nor pillar out, and
  // stood there trapped, game test; a step dug in it is mended when tended)
  const keepOut = (block: { position?: { x: number; y: number; z: number } }): number =>
    block.position && (forbiddenAt(block.position) || (isProtected(block.position) && protectedBy(block.position) !== "farm")) ? 10_000 : 0;
  // Its mine's walls, floors and ceilings: never cut by a walk (walled in by
  // its own seals, its cobblestone and dirt there may go: see walledIn)
  // (walled in, its mine's walls open too: in a cave crossing its mine's
  // plan, every block round it walled some tunnel and it had no move at all)
  const mineShell = (block: { position?: { x: number; y: number; z: number }; name?: string }): number =>
    block.position && gathering === 0 && !walledIn() && wallsMine(block.position) ? 10_000 : 0;
  // Never a step onto the point of pointed dripstone: a fall onto one hurts
  // twice over, and a walk out from home dropped onto them again and again
  // (in the step's own cell, a stalagmite, or the one under it)
  const onAPoint = (block: { position?: { x: number; y: number; z: number } }): number => {
    if (!block.position) return 0;
    const { x, y, z } = block.position;
    return [0, -1].some((dy) => bot.blockAt(new Vec3(x, y + dy, z), false)?.name === "pointed_dripstone") ? 10_000 : 0;
  };
  // Never into a bubble column that pulls down (a magma block under its
  // water): held down on the magma, it can't swim up, and it burned to death
  // in its diamond gear at the bottom of one a walk dropped it into
  const whirlpool = (block: { position?: { x: number; y: number; z: number } }): number => {
    if (!block.position) return 0;
    const { x, y, z } = block.position;
    const b = bot.blockAt(new Vec3(x, y, z), false);
    if (b?.name === "bubble_column" && pullsDown(b.getProperties())) return 10_000;
    return (b?.name === "water" || b?.name === "bubble_column") && bot.blockAt(new Vec3(x, y - 1, z), false)?.name === "magma_block" ? 10_000 : 0;
  };
  // A step right beside lava (in any of the 8 cells round it, at its feet
  // or head) costs more: a preference, never a ban, so with no other way it
  // still goes. A walk past a lava stream on a slope touched it, and it
  // burned to death with all it carried
  const besideLava = (block: { position?: { x: number; y: number; z: number } }): number => {
    if (!block.position) return 0;
    const { x, y, z } = block.position;
    for (let dy = 0; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++)
        for (let dz = -1; dz <= 1; dz++) if ((dx !== 0 || dz !== 0) && bot.blockAt(new Vec3(x + dx, y + dy, z + dz), false)?.name === "lava") return BESIDE_LAVA_COST;
    return 0;
  };
  moves.exclusionAreasStep = [stuckStep, submergedStep(bot), outOfBounds, onAPoint, whirlpool, besideLava, intoAPortal] as unknown as typeof moves.exclusionAreasStep;
  // Never a block with water or lava behind it (owner: its own way dug
  // through a flooded dripstone cave let the water in, and it nearly drowned)
  const look = (x: number, y: number, z: number): string | null => bot.blockAt(new Vec3(x, y, z))?.name ?? null;
  // Nor a block with water under it: dug out, it drops in (game test: a walk
  // to copper dug through its tunnel's floor over a flooded pocket, and it
  // fell into a one-block water shaft)
  const waterUnder = (p: { x: number; y: number; z: number }): boolean => LIQUID.test(look(p.x, p.y - 1, p.z) ?? "");
  const floods = (block: { position?: { x: number; y: number; z: number } }): number => (block.position && (liquidBehind(block.position, look) || waterUnder(block.position)) ? 10_000 : 0);
  // The ground beside its mine's stairs: walks come in through the shelter
  // and down the stairs, never a shortcut dug from the grass (walled in, its
  // own fillers there may go)
  const mineGround = (block: { position?: { x: number; y: number; z: number }; name?: string }): number =>
    block.position && noDig(block.position) && !(walledIn() && WALL_FILLERS.has(block.name ?? "")) ? 10_000 : 0;
  const onlyThese = (block: { position?: { x: number; y: number; z: number } }): number => (block.position && !walksMayDig(block.position) ? 10_000 : 0);
  moves.exclusionAreasBreak = [keepOut, floods, mineShell, mineGround, onlyThese] as unknown as typeof moves.exclusionAreasBreak;
  // Never a scaffold block in its own shelter's stairs, doorways or room (a
  // walk out of it put dirt in a furniture spot, fresh-world test)
  const ownSpace = (block: { position?: { x: number; y: number; z: number } }): number =>
    block.position && (isOwnPassage(`${block.position.x},${block.position.y},${block.position.z}`) || isKeptOpen(block.position)) ? 10_000 : 0;
  // Nor right in front of or behind any door: a pillar a walk left on a
  // house's doorstep shut it out of that house, and walks can't take down a
  // pillar with more of it hanging off its side
  const byADoor = (block: { position?: { x: number; y: number; z: number } }): number => (block.position && besideADoor(block.position) ? 10_000 : 0);
  // Nor out over a deep drop (a ravine's edge): a block placed there it
  // stands on at once, and one the server is slow to take leaves it over
  // the drop (it fell 33 blocks so). Water under it is no drop; a pillar
  // up from the ground never is one
  const overADrop = (block: { position?: { x: number; y: number; z: number } }): number => {
    const p = block.position;
    if (!p) return 0;
    for (let d = 1; d <= DROP_UNDER_PLACED; d++) {
      const b = bot.blockAt(new Vec3(p.x, p.y - d, p.z));
      if (!b || b.boundingBox === "block" || /^(water|bubble_column)$/.test(b.name)) return 0;
    }
    return 10_000;
  };
  // No tower of its own blocks taller than TOWER_MOST by a walk: on its way
  // up to ore on a hill it built one 25 high by its shelter and stepped off
  // its top. Climbing on purpose (houses, trees, out of a hole: 1x1 towers
  // allowed then) and walled in, it may go higher
  const tooTall = (block: { position?: { x: number; y: number; z: number } }): number => {
    const p = block.position;
    if (!p || moves.allow1by1towers || walledIn()) return 0;
    let own = 0;
    for (let d = 1; d <= TOWER_MOST + 1; d++) {
      const under = new Vec3(p.x, p.y - d, p.z);
      const b = bot.blockAt(under);
      if (!b || b.boundingBox !== "block" || !isOwnScaffold(under, b.name)) break;
      own++;
    }
    return own > TOWER_MOST ? 10_000 : 0;
  };
  const placeRules = (block: { position?: { x: number; y: number; z: number } }): number =>
    keepOut(block) + ownSpace(block) + byADoor(block) + overADrop(block) + tooTall(block) + (block.position && placeOnly !== null && !walledIn() && !placeOnly(block.position) ? 10_000 : 0);
  moves.exclusionAreasPlace = [placeRules] as typeof moves.exclusionAreasPlace;
  moves.canOpenDoors = true; // fence gates
  // Everything else is mineflayer-pathfinder's own defaults (drops, digging,
  // pillaring, parkour but over deep gaps, sprinting): every tweak of them made the walking
  // worse somewhere (owner: fewer limits, fewer bugs). The exceptions (besides
  // berry bushes above) are both about placing blocks: a block costs 6, not 1, and no 1x1 pillars;
  // otherwise the search weighs building everywhere, runs out of time
  // ("partial" paths) and digs shafts instead of stairs (tests/noShafts)
  moves.placeCost = 6;
  moves.allow1by1towers = false; // same reason: pillars widen the search (but walled in, they're allowed: goThere in core/primitives)
  // It builds its way up with dirt and cobblestone; down in its mine it has
  // cobbled deepslate instead, and with that alone it got up nowhere
  const deepslate = bot.registry.itemsByName["cobbled_deepslate"]?.id;
  if (deepslate !== undefined) moves.scafoldingBlocks.push(deepslate);
  // Walking, not sprinting, on ordinary errands (owner: sprinting burns about
  // a hunger point every 40 blocks; walking burns none, and a sprinted
  // 100-block food trip cost more than a porkchop gives). In a hurry it
  // sprints: fighting, home at dusk (setHurry)
  moves.allowSprinting = hurries.size > 0;
  safeRules.add(moves);
  return moves;
}
