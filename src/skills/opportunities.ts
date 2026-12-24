// Path: src/skills/opportunities.ts
// Noticing chances, like a player (owner: "during idle he needs to scan the
// surroundings and find something cool, put priorities on his actions"). When
// it isn't busy with something urgent, it looks around for ores it can see
// and can mine with the pickaxe it has, and puts "mine that" on the task list
// with a priority that fits what it is: iron and better go ahead of the next
// milestone (bucket 5, front), coal and copper wait for a quiet moment
// (bucket 6). The arbiter decides when each runs, as for every other task.

import { firstHouseBuilt } from "../building/myHouse";
import { oreCapped } from "./oreCaps";
import type { Block } from "prismarine-block";
import { Vec3 } from "vec3";
import { downInAHole } from "../core/pits";
import { bot } from "../core/body";
import { catalog } from "../core/catalog";
import pf from "mineflayer-pathfinder";
import { Bucket, currentTask, pendingTasks, propose, type TaskSpec } from "../core/arbiter";
import { goTo } from "../core/primitives";
import { areChoresMuted } from "../core/chores";
import { forbiddenAt } from "../core/forbidden";
import { chatter } from "../core/narrator";
import { canSee, openFaces, type SightWorld } from "../actions/sight";
import { tunnelBlocked } from "../actions/digging";
import { mayWanderTo } from "../actions/pickup";
import { collectBlock } from "../actions/collectBlock";
import { isCommandCancelled } from "../core/commandContext";
import { downInMyMine, fitForTheMine } from "./mine";
import { bestTools, enoughPickaxe, toolsDueNow } from "./gearUp";
import { gearIsLeft } from "./tripGear";
import { keepNear } from "../actions/goToKnown";
import { foodPoints, shelter } from "./capabilities";
import { dimensionNow, endgame, shortcutDue } from "./endgame/state";
import { getMemory } from "../managers/persistenceManager";
import { diamondPieceDue } from "./milestones";
import { inOwnPassage, whileGathering } from "../core/movements";
import { daylight } from "../core/daylight";
import { underRoof } from "../actions/placement";
import { skyAbove } from "../actions/hunting";
import { shutUnderground } from "../core/underRock";

const LOOK_RANGE = 12;
const FAILED_FOR_MS = 10 * 60_000;
const TASK_PREFIX = "mining the ";
// Best first (by what it drops): what a player goes for when they spot it
const ORE_RANK = ["diamond", "emerald", "gold", "iron", "redstone", "lapis", "copper", "coal"];
// This good or better cuts ahead of the next milestone; the rest waits for a quiet moment
const GOES_FIRST = ORE_RANK.indexOf("iron");

const failed = new Map<string, number>();
const NEXT_TO = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 1, 0), new Vec3(0, -1, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];
/** Well under its home's ground (in its mine or a cave), not out on a hillside below it. */
const underground = (): boolean => {
  const home = shelter();
  return home !== null && bot.entity.position.y < home.y - 4 && shutUnderground(bot.entity.position);
};
// Failures by area (about 4 blocks): an unreachable vein isn't retried block by block
const keyOf = (b: Block): string => `${Math.floor(b.position.x / 4)},${Math.floor(b.position.y / 4)},${Math.floor(b.position.z / 4)}`;

// It doesn't follow ore down: an ore this far below its feet is left for the
// mine (review: ore chores drew it deep, at night, with nothing to heal with)
const MAX_DROP = 6;

/** Where an ore is, as the "may I go for it now?" rule sees it. */
export type OreSpot = { day: boolean; botUnderRoof: boolean; oreUnderSky: boolean; botY: number; oreY: number };

/**
 * True when it may go for an ore now: never down past MAX_DROP below its
 * feet; at night only under ground (in its mine or a cave it's in), and
 * never for an ore out under the open sky. Pure (review).
 */
export function oreAllowedNow(s: OreSpot): boolean {
  if (s.oreY < s.botY - MAX_DROP) return false;
  if (s.day) return true;
  return s.botUnderRoof && !s.oreUnderSky;
}

/** The live view of `oreAllowedNow` for an ore block. */
function allowedNow(ore: Block): boolean {
  const look = (x: number, y: number, z: number): Block | null => bot.blockAt(new Vec3(x, y, z));
  const feet = bot.entity.position.floored();
  return oreAllowedNow({
    day: daylight(),
    botUnderRoof: underRoof(feet, (p) => bot.blockAt(p)),
    oreUnderSky: skyAbove(ore.position, look, 64),
    botY: feet.y,
    oreY: ore.position.y,
  });
}

/** The ore's kind ("deepslate_iron_ore" -> "iron"), or null for anything that isn't one. */
export function oreKind(name: string): string | null {
  const m = /^(?:deepslate_|nether_)?([a-z]+)_ore$/.exec(name);
  return m && ORE_RANK.includes(m[1]!) ? m[1]! : null;
}

/** Rank of an ore kind: 0 is best. */
export const oreRank = (kind: string): number => ORE_RANK.indexOf(kind);

/** The best pickaxe it carries (null without one). */
function bestPickaxe(): string | null {
  const c = catalog();
  return bot.inventory.items().filter((i) => c.toolKind(i.name) === "pickaxe").sort((a, b) => c.toolTier(b.name) - c.toolTier(a.name))[0]?.name ?? null;
}

/**
 * The best ore it can see from here and mine with what it carries: in plain
 * sight within LOOK_RANGE, not next to lava, not in a keep-out area, not one
 * it failed at lately, and somewhere it may wander to.
 */
export function bestOreInSight(): Block | null {
  const pickaxe = bestPickaxe();
  if (!pickaxe || !bot.entity) return null;
  const ids = Object.values(bot.registry.blocksByName)
    .filter((b) => oreKind(b.name) !== null)
    .map((b) => b.id);
  const eyes = bot.entity.position.offset(0, 1.62, 0);
  const world = bot.world as unknown as SightWorld;
  const now = Date.now();
  const down = underground();
  const candidates = bot
    .findBlocks({ matching: ids, maxDistance: LOOK_RANGE, count: 64 })
    .map((p) => bot.blockAt(p))
    .filter((b): b is Block => b !== null)
    .filter((b) => openFaces(world, b).length > 0 && canSee(world, eyes, b, LOOK_RANGE))
    .filter((b) => catalog().canHarvest(b.name, pickaxe))
    .filter((b) => (failed.get(keyOf(b)) ?? 0) < now && !forbiddenAt(b.position) && tunnelBlocked(b.position) === null && mayWanderTo(b.position))
    .filter((b) => allowedNow(b))
    // Never down in an open hole (a ravine): it would fall in and lose all
    .filter((b) => !downInAHole(b.position, (q) => bot.blockAt(new Vec3(q.x, q.y, q.z))?.boundingBox === "empty"))
    // Plenty of it already (core/limits)
    .filter((b) => !oreCapped(b.name))
    // Down in its mine, only ore its own tunnels opened up (the floor's
    // pass mines those); never a side trip dug to ore seen in a cave (owner:
    // the mine looked worse and worse, odd cuts and pillars everywhere)
    .filter((b) => !down || NEXT_TO.some((d) => inOwnPassage(b.position.plus(d))));
  candidates.sort((a, b) => oreRank(oreKind(a.name)!) - oreRank(oreKind(b.name)!) || a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position));
  return candidates[0] ?? null;
}

/** A task for this kind of ore already running or waiting (coal waiting must not hide iron). */
const alreadyOnIt = (kind: string): boolean => {
  const mine = (name: string): boolean => name.startsWith(TASK_PREFIX) && name.includes(` ${kind} `);
  return (currentTask() ? mine(currentTask()!.name) : false) || pendingTasks().some((t) => mine(t.name));
};

/**
 * Called every few seconds: when nothing urgent is going on (no owner's
 * command, no reflex, no night routine), an ore in sight goes on the task
 * list at the priority it deserves.
 */
export async function considerOpportunities(): Promise<void> {
  if (!bot.entity || areChoresMuted()) return;
  const running = currentTask();
  if (endgame().expedition || (endgame().endVisited && !endgame().cameHome)) return;
  // Its things still lying where it died: back for them before anything of its own
  if (!running || running.bucket > Bucket.Owner) {
    if (await recoveryAgain()) return;
  }
  const e = endgame();
  if (e.lightingTrip || ((e.warpedSearch?.sleeve || e.warpedSearch?.found) && !e.endPortalOpened && !e.endVisited)) return;
  if (running?.name.startsWith("milestone: ") || shortcutDue() || (endgame().scavenging?.trip && endgame().scavenging?.trip !== "unload")) return;
  // The expedition continues between searches and while the first task
  // after a reconnect is still being chosen. Its spare tools are far away.
  if (endgame().stronghold && (await import("./endgame/stronghold")).inStrongholdApproach()) return;
  // What a better tool takes, or the diamonds for its next piece of armour:
  // made at once, before anything but the owner's orders and threats (the
  // walk to the shelter at night too), tools before armour. Not in the
  // middle of a shift on its house: then it's made after it
  if (running && running.bucket < Bucket.Upkeep) return;
  // (nor on a trip of its own, a long way from home)
  // (nor while one is packing: its good armour is on its stands then, and looked like armour it has yet to make)
  const packing = /^my trip /.test(running?.name ?? "");
  const { onALavaTrip } = await import("./endgame/lavaObsidian");
  // (the Nether's too, from the packing on, and anywhere that isn't the overworld)
  const { onANetherTrip } = await import("./endgame/netherTrip");
  const inTheNether = onANetherTrip() || running?.name === NETHER_TEST || dimensionNow() !== "overworld";
  const onATrip = packing || onALavaTrip() || inTheNether || endgame().obsidianTrip?.out !== undefined || getMemory().oreTrip?.out !== undefined || getMemory().sandTrip?.out !== undefined;
  const canLeaveHome = !onATrip && firstHouseBuilt();
  if (!onATrip && !(await import("../building/project")).inAShift()) {
    if (await mergeNow()) return;
    if (await toolsNow()) return;
    if (diamondGearNow()) return;
    if (canLeaveHome && await portalNow()) return;
  }
  // Its first time through its portal, once, when it's free (skills/endgame/netherTest)
  if (canLeaveHome && (!running || running.bucket >= Bucket.Self)) {
    if (await netherTestNow()) return;
    if (await netherBaseNow()) return;
    if (await netherTunnelNow()) return;
  }
  if (!onATrip && (!running || running.bucket >= Bucket.Self) && (await pearlPostNow())) return;
  // In the Nether with nothing to do there (back after a restart): home. Not
  // during a trip there, or it was queued and ran once it was home already
  if (!onANetherTrip() && (!running || running.bucket >= Bucket.Self) && homeFromTheNetherNow()) return;
  if (running && running.bucket < Bucket.Self) return; // upkeep, the night routine: not now
  // Not off after ore hurt or without food, like a mining trip (game test: at
  // 0 food it followed iron and diamonds down to y -44, burned in lava with
  // nothing to heal with, and died with 514 items)
  if (!fitForTheMine(bot.health, foodPoints()).ok) return;
  // Nor from the house it's building, nor from its way to lava
  if (onALavaTrip() || inTheNether || (await import("../building/project")).inAShift()) return;
  const ore = bestOreInSight();
  if (!ore) return;
  const kind = oreKind(ore.name)!;
  if (alreadyOnIt(kind)) return;
  const valuable = oreRank(kind) <= GOES_FIRST;
  // Cuts in at most once every few minutes: on a long walk (to sheep 160
  // blocks off) every iron ore it passed stopped it, three times in a minute
  const first = valuable && Date.now() - lastCutIn >= CUT_IN_GAP_MS;
  if (first) lastCutIn = Date.now();
  console.log(`Opportunity: ${ore.name} in sight at ${ore.position}; ${first ? "now, then back to what I was doing" : valuable ? "next, after what I'm doing" : "when I'm free"}.`);
  propose(oreTask(ore, kind, first, valuable), { front: first });
}

const CUT_IN_GAP_MS = 3 * 60_000;
let lastCutIn = 0;

// After a go at getting its things back that didn't, the next starts this long after
const RECOVERY_AGAIN_MS = 2 * 60_000;
let recoveryProposedAt = 0;

/**
 * Its things from a death still not got back (its last death is kept until
 * it has them, or got there and found them gone): going back for them is
 * queued again, ahead of its own life. True when it queued it.
 */
async function recoveryAgain(): Promise<boolean> {
  const { getLastDeath, worthGoingBack } = await import("../actions/recovery");
  const death = getLastDeath();
  if (!death || !worthGoingBack(death) || Date.now() - recoveryProposedAt < RECOVERY_AGAIN_MS) return false;
  const onIt = (name: string): boolean => /recoverItems/.test(name);
  if ((currentTask() && onIt(currentTask()!.name)) || pendingTasks().some((t) => onIt(t.name))) return false;
  recoveryProposedAt = Date.now();
  console.log("Recovery: my things are still where I died; going back for them.");
  const { queueCommand } = await import("../managers/actionManager");
  const { BotCommands } = await import("../commands/types");
  queueCommand({ id: crypto.randomUUID(), priority: 0, retryCount: 0, command: BotCommands.RecoverItems, args: {} });
  return true;
}

const GEAR_TASK_PREFIX = "making a diamond ";
// After a try that didn't make the piece (no table, no wood), the next waits this long
const GEAR_RETRY_MS = 5 * 60_000;
const MERGE_TOOLS = "putting my worn tools together";
// After one that went wrong, not again for a while
const MERGE_AGAIN_MS = 10 * 60_000;
let mergeTriedAt = 0;

/** Two worn tools of a kind on it: put together at once (a few clicks in its own crafting grid). True when it's on it. */
async function mergeNow(): Promise<boolean> {
  // (the chore that does it with its chests' tools too: never cut off by this)
  const onIt = (name: string): boolean => name === MERGE_TOOLS || name.endsWith(`: ${MERGE_TOOLS}`);
  if ((currentTask() && onIt(currentTask()!.name)) || pendingTasks().some((t) => onIt(t.name))) return true;
  if (Date.now() - mergeTriedAt < MERGE_AGAIN_MS) return false;
  const { wornPairOnMe, mergeWornTools } = await import("./mergeTools");
  if (!wornPairOnMe()) return false;
  propose({
    name: MERGE_TOOLS,
    bucket: Bucket.Upkeep,
    run: async () => {
      mergeTriedAt = Date.now();
      await mergeWornTools();
    },
  });
  return true;
}

let gearTriedAt = 0;

/**
 * The task making a diamond piece: at the upkeep level, so the night's walk
 * to the shelter doesn't cut it off (it may cut in on that walk: it goes
 * home for the diamonds anyway when they're in its chests). Cut off by an
 * order or a fight, it's back afterwards; only a try that didn't make the
 * piece (no table, no wood) waits GEAR_RETRY_MS before the next.
 */
function gearTask(piece: string): TaskSpec {
  const what = piece.replace(/_/g, " ");
  return {
    name: `making a ${what}`,
    bucket: Bucket.Upkeep,
    interrupts: true,
    run: async () => {
      const { makeDiamondGear } = await import("./milestones");
      const made = await makeDiamondGear(piece, false); // (it owns the diamonds: never off mining)
      if (!made.ok && made.reason !== "aborted" && !isCommandCancelled()) {
        gearTriedAt = Date.now();
        console.log(`Diamond gear: no ${what} yet (${made.detail ?? made.reason}).`);
      }
    },
    resume: () => (!gearIsLeft() && diamondPieceDue()?.[0] === piece ? gearTask(piece) : null),
  };
}

const PORTAL_TASK = "finishing my Nether portal";
let portalTriedAt = 0;

/**
 * Its portal's frame begun and not lit (the obsidian is in it, and a try
 * stopped short): it's finished now, ahead of its own work. True when it's on it.
 */
async function portalNow(): Promise<boolean> {
  const onIt = (name: string): boolean => name === PORTAL_TASK;
  if ((currentTask() && onIt(currentTask()!.name)) || pendingTasks().some((t) => onIt(t.name))) return true;
  if (Date.now() - portalTriedAt < GEAR_RETRY_MS || endgame().overworldPortal || dimensionNow() !== "overworld") return false;
  const { shelter } = await import("./capabilities");
  const home = shelter();
  const { frameBegun, buildNetherPortal, buildingPortal } = await import("./endgame/portal");
  if (!home || buildingPortal() || !frameBegun(home)) return false;
  console.log("Portal: its frame stands but isn't lit; finishing it now.");
  propose(
    {
      name: PORTAL_TASK,
      bucket: Bucket.Upkeep,
      interrupts: true,
      run: async () => {
        portalTriedAt = Date.now();
        const built = await buildNetherPortal();
        if (!built.ok && !isCommandCancelled()) console.log(`Portal: not lit yet (${built.detail ?? built.reason}).`);
      },
    },
    { front: true }
  );
  return true;
}

const NETHER_TUNNEL = "digging my tunnel in the Nether";
let tunnelTriedAt = 0;

/** Its base in the Nether finished and its tunnel to the fortress not: a trip of its own to dig on, when it's free. */
async function netherTunnelNow(): Promise<boolean> {
  const onIt = (name: string): boolean => name === NETHER_TUNNEL;
  if ((currentTask() && onIt(currentTask()!.name)) || pendingTasks().some((t) => onIt(t.name))) return true;
  if (Date.now() - tunnelTriedAt < BASE_AGAIN_MS) return false;
  const { tunnelDue, tunnelTrip } = await import("./endgame/netherTunnels");
  // (its gear left at home is what it's out there with: in the Nether already, it goes on)
  if (!tunnelDue() || (gearIsLeft() && dimensionNow() === "overworld") || !fitForTheMine(bot.health, foodPoints()).ok) return false;
  propose(
    {
      name: NETHER_TUNNEL,
      bucket: Bucket.Self,
      run: async () => {
        tunnelTriedAt = Date.now();
        // (a trip that got on with it, out of ladders or blocks, goes again
        // as soon as it's free: the wait is for one that got nowhere)
        const progress = (): string => JSON.stringify([endgame().netherTunnel?.dug, endgame().netherWay?.done, endgame().netherWay?.levels, endgame().netherWay?.open, endgame().netherWay?.hall?.done, endgame().spawnerWay?.done]);
        const before = progress();
        const dug = await tunnelTrip();
        if (progress() !== before) tunnelTriedAt = 0;
        if (!dug.ok && !isCommandCancelled()) console.log(`Nether tunnel: not finished yet (${dug.detail ?? dug.reason}).`);
      },
    },
    { front: true }
  );
  return true;
}

const PEARL_POST = "building my pearl post";
let postTriedAt = 0;
// After a try that didn't finish it, the next one this much later
const POST_AGAIN_MS = 10 * 60_000;

/** Its eyes of ender waiting for pearls and its pearl post not built: built by day, when it's free (skills/pearlHunt). */
async function pearlPostNow(): Promise<boolean> {
  const onIt = (name: string): boolean => name === PEARL_POST;
  if ((currentTask() && onIt(currentTask()!.name)) || pendingTasks().some((t) => onIt(t.name))) return true;
  if (Date.now() - postTriedAt < POST_AGAIN_MS || dimensionNow() !== "overworld") return false;
  const { mobsOut } = await import("../core/daylight");
  const { huntingForPearls, readyToPatrol } = await import("./nightHunt");
  const { postReady } = await import("./pearlHunt");
  if (mobsOut() || !huntingForPearls() || readyToPatrol() || postReady() || !fitForTheMine(bot.health, foodPoints()).ok) return false;
  propose(
    {
      name: PEARL_POST,
      bucket: Bucket.Self,
      run: async () => {
        postTriedAt = Date.now();
        const built = await (await import("./pearlHunt")).buildPost();
        if (!built.ok && !isCommandCancelled()) console.log(`Pearl post: not finished yet (${built.detail ?? built.reason}).`);
      },
    },
    { front: true }
  );
  return true;
}

const FROM_THE_NETHER = "going home from the Nether";

/** In the Nether on its own with nothing to do there: home through its portal, its gear back. True when it's on it. */
function homeFromTheNetherNow(): boolean {
  if (dimensionNow() !== "the_nether") return false;
  const onIt = (name: string): boolean => name === FROM_THE_NETHER;
  if ((currentTask() && onIt(currentTask()!.name)) || pendingTasks().some((t) => onIt(t.name))) return true;
  propose(
    {
      name: FROM_THE_NETHER,
      bucket: Bucket.Self,
      run: async () => {
        const { homeFromTheNether } = await import("./endgame/netherTrip");
        const back = await homeFromTheNether();
        if (isCommandCancelled()) return;
        if (!back.ok) console.log(`Nether: couldn't get home (${back.detail ?? back.reason}).`);
        else if (dimensionNow() === "overworld") await (await import("../planner/diary")).note("I made it back from the Nether.");
      },
    },
    { front: true }
  );
  return true;
}

const NETHER_BASE = "building my base in the Nether";
// Between tries at it
const BASE_AGAIN_MS = 30 * 60_000;
// After a try that was cut off (by the night, say) or left a doorway open: soon
// again, as its base was left open (for a doorway, only so many times in a row)
const BASE_CUT_OFF_MS = 2 * 60_000;
const SOON_FOR_DOORS = 3;
let openAgain = 0;
let baseTriedAt = 0;

/** Its base in the Nether not finished: a trip of its own to build it, when it's free. True when it's on it. */
async function netherBaseNow(): Promise<boolean> {
  const onIt = (name: string): boolean => name === NETHER_BASE;
  if ((currentTask() && onIt(currentTask()!.name)) || pendingTasks().some((t) => onIt(t.name))) return true;
  if (Date.now() - baseTriedAt < BASE_AGAIN_MS) return false;
  const { DOORS_OPEN, netherBaseDue, netherBaseTrip } = await import("./endgame/netherTrip");
  if (!netherBaseDue() || (gearIsLeft() && dimensionNow() === "overworld") || !fitForTheMine(bot.health, foodPoints()).ok) return false;
  propose(
    {
      name: NETHER_BASE,
      bucket: Bucket.Self,
      run: async () => {
        baseTriedAt = Date.now();
        const built = await netherBaseTrip();
        const doorway = !built.ok && built.detail === DOORS_OPEN;
        openAgain = doorway ? openAgain + 1 : 0;
        if (isCommandCancelled() || (doorway && openAgain <= SOON_FOR_DOORS)) baseTriedAt = Date.now() - BASE_AGAIN_MS + BASE_CUT_OFF_MS;
        if (!built.ok && !isCommandCancelled()) console.log(`Nether base: not finished yet (${built.detail ?? built.reason}).`);
      },
    },
    { front: true }
  );
  return true;
}

const NETHER_TEST = "trying my Nether portal";
let testTriedAt = 0;

/** Its portal lit and never gone through: on its own, without its gear (a try that didn't get through: again later). True when it's on it. */
async function netherTestNow(): Promise<boolean> {
  const onIt = (name: string): boolean => name === NETHER_TEST;
  if ((currentTask() && onIt(currentTask()!.name)) || pendingTasks().some((t) => onIt(t.name))) return true;
  const { netherTestDue, netherTestTrip } = await import("./endgame/netherTest");
  if (Date.now() - testTriedAt < BASE_AGAIN_MS || !netherTestDue() || gearIsLeft() || !fitForTheMine(bot.health, foodPoints()).ok) return false;
  const run = async (): Promise<void> => {
    testTriedAt = Date.now();
    await netherTestTrip();
  };
  propose({ name: NETHER_TEST, bucket: Bucket.Self, run }, { front: true });
  return true;
}

const TOOLS_TASK = "making better tools";
// Chests this near are used for spare pickaxes down in its mine
const SPARES_NEAR = 24;

/** The task getting every better tool it can have now; a try that failed waits GEAR_RETRY_MS before the next. */
function toolsTask(): TaskSpec {
  return {
    name: TOOLS_TASK,
    bucket: Bucket.Upkeep,
    interrupts: true,
    run: async () => {
      const made = await bestTools();
      // Down in its mine, spares too while it's at a table, of what it has
      // there: one at a time meant coming back for each
      if (made.ok && !isCommandCancelled() && downInMyMine(bot.entity.position)) await keepNear(SPARES_NEAR, enoughPickaxe);
      if (!made.ok && made.reason !== "aborted" && !isCommandCancelled()) {
        // (its iron is in its furnaces: again as soon as that's done)
        gearTriedAt = made.reason === "smelting" && made.until !== undefined ? made.until - GEAR_RETRY_MS : Date.now();
        console.log(`Tools: not all of the best ones yet (${made.detail ?? made.reason}).`);
      }
    },
    resume: () => toolsTask(), // (with nothing left to make it's done at once)
  };
}

/**
 * With what a better tool takes (bag and chests), it's made now, whatever
 * it's doing (that carries on afterwards). Down in its mine only a pickaxe
 * or what it has the diamonds for is worth it: the rest is made back up at
 * home. True when it's on it.
 */
async function toolsNow(): Promise<boolean> {
  const onIt = (name: string): boolean => name === TOOLS_TASK || name.startsWith(GEAR_TASK_PREFIX);
  if ((currentTask() && onIt(currentTask()!.name)) || pendingTasks().some((t) => onIt(t.name))) return true;
  if (Date.now() - gearTriedAt < GEAR_RETRY_MS) return false;
  // Not on the climb home to bed: with its iron in the furnaces up there, it cut the climb off
  // every two minutes to find the same nothing, and was seven minutes getting up its stairs
  if (currentTask()?.name.startsWith("night:") && downInMyMine(bot.entity.position)) return false;
  const due = await toolsDueNow();
  if (due.length === 0 || (downInMyMine(bot.entity.position) && !due.some((d) => d.tool === "pickaxe" || d.material === "diamond"))) return false;
  console.log(`Tools: I can have better ones (${due.map((d) => `${d.material} ${d.tool}`).join(", ")}); getting them now, then back to what I was doing.`);
  propose(toolsTask(), { front: true });
  return true;
}

/**
 * Owning the diamonds (bag and chests) for its next diamond piece (the
 * pickaxe, the sword, then the armour): making it cuts in ahead of whatever
 * it's doing (that carries on afterwards), at the nearest crafting table, or
 * at home when the diamonds or the wood are in its chests. Never while what it
 * left for a trip is still to come back: that may be the very piece. True
 * when it proposed it.
 */
function diamondGearNow(): boolean {
  if (Date.now() - gearTriedAt < GEAR_RETRY_MS || gearIsLeft()) return false;
  const due = diamondPieceDue();
  if (!due) return false;
  const [piece] = due;
  const what = piece.replace(/_/g, " ");
  const onIt = (name: string): boolean => name.startsWith(GEAR_TASK_PREFIX) || name.endsWith(what) || /diamond (armour|sword|chestplate|pickaxe|tools)$/.test(name);
  if ((currentTask() && onIt(currentTask()!.name)) || pendingTasks().some((t) => onIt(t.name))) return false;
  console.log(`Diamond gear: I have the diamonds for a ${what}; making it now, then back to what I was doing.`);
  propose(gearTask(piece), { front: true });
  return true;
}

/** The task for an ore it saw: walk there, mine it (and its vein), give up on that spot for a while if it can't. */
function oreTask(ore: Block, kind: string, first: boolean, valuable = first): TaskSpec {
  const spec: TaskSpec = {
    name: `${TASK_PREFIX} ${kind} ore I saw`.replace("  ", " "),
    // Iron and better that can't cut in right now waits just after the
    // current task, not with the idle chores (which never run while it has
    // milestones: a diamond it saw would have waited for ever)
    bucket: valuable ? Bucket.Self : Bucket.Idle,
    // Iron and better: worth stopping the milestone for (it carries on afterwards)
    interrupts: first,
    run: async () => {
      // It may have waited till night, or the bot moved on: still all right?
      if (!allowedNow(ore) || !fitForTheMine(bot.health, foodPoints()).ok) return;
      chatter(`There's ${kind} ore over there; mining it.`, "opportunity");
      // Where it saw it: the task may have waited, and the bot moved on
      // Gathering: its walks may cut through its mine's walls to the ore
      // (owner), and the sleeves' floor is mended after
      const got = await whileGathering(async () => {
        const near = await goTo(new pf.goals.GoalNear(ore.position.x, ore.position.y, ore.position.z, 3));
        return near.ok ? await collectBlock(ore.name, 8, LOOK_RANGE + 4, { seenOnly: true }) : 0;
      });
      if (got === 0) failed.set(keyOf(ore), Date.now() + FAILED_FOR_MS);
      if (underground() && !isCommandCancelled()) await (await import("./mine")).mendMineFloors();
      // Its scaffolding from getting there comes down again
      const { takeDownScaffolding } = await import("../actions/scaffolding");
      if (!isCommandCancelled()) await takeDownScaffolding(true);
    },
    // Cut off (by a milestone or an order): again later if the ore is still
    // there and it's still all right; coal and copper are let go (seen again
    // they're proposed again, review)
    resume: () => (valuable && bot.blockAt(ore.position)?.name === ore.name && allowedNow(ore) ? oreTask(ore, kind, false, valuable) : null),
  };
  return spec;
}

/** Forgets ores it failed at (a new connection; tests). */
export function resetOpportunities(): void {
  failed.clear();
}
