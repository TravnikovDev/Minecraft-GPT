// Path: src/core/plugins.ts
// Adapters for the third-party mineflayer plugins. All plugin calls go through
// here, so a plugin can later be paused, leased to one task at a time (Phase 4)
// or swapped for another library without touching every caller. Each adapter
// tolerates the plugin not being loaded yet (before the first spawn).

import type { Block } from "prismarine-block";
import type { Entity } from "prismarine-entity";
import pf, { type Movements, type goals } from "mineflayer-pathfinder";
import { bot } from "./body";
import { pickForBlock } from "./pickaxes";
import { isAnyReflexActive, reflexTakeovers, waitForReflexes } from "./reflexes";
import { isTakenUrgently } from "./leases";
import { isCommandCancelled } from "./commandContext";
import { on } from "./events";

type Goal = goals.Goal;

// A follow goal (e.g. following the owner) paused by a reflex, resumed after it
let pausedFollow: Goal | null = null;
const MAX_REFLEX_RETRIES = 10;

/** Gets out of a boat or off an animal (walking does nothing while mounted). */
async function leaveVehicle(): Promise<void> {
  if (!bot.vehicle) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, 3000);
    function done(): void {
      clearTimeout(timer);
      bot.off("dismount", done);
      resolve();
    }
    bot.on("dismount", done);
    bot.dismount();
  });
  await new Promise((r) => setTimeout(r, 300)); // the server puts the bot down
}

/** Check a route without setting a walking goal. A timeout leaves it undecided. */
async function routeExists(goal: Goal, ms: number): Promise<boolean | undefined> {
  const rules = bot.pathfinder?.movements;
  if (!rules) return;
  // The plugin types have their own Vec3 and omit the intermediate "partial" status.
  for (const { result } of bot.pathfinder.getPathFromTo(rules, bot.entity.position as never, goal, { timeout: ms, optimizePath: false })) {
    if (result.status === "success") return true;
    if (result.status === "noPath") return false;
    if ((result.status as string) !== "partial" || isCommandCancelled()) return;
    await new Promise((r) => setImmediate(r));
  }
}

/** Walking and path finding (mineflayer-pathfinder). */
export const pathing = {
  /**
   * Walks to a goal; rejects if it's unreachable, interrupted or times out.
   * A survival reflex (creeper, drowning, combat) pauses the walk instead of
   * failing it: this waits for the reflex to finish and walks on.
   */
  async goto(goal: Goal, signal?: AbortSignal, stopWhen?: () => boolean): Promise<void> {
    // Stopped: the command or chore was, or the caller gave up on this walk
    const stopped = (): boolean => isCommandCancelled() || Boolean(signal?.aborted);
    for (let retry = 0; ; retry++) {
      // A stopped command must not walk on after a reflex lets go
      if (stopped()) throw new Error("Cancelled");
      await waitForReflexes(stopped);
      if (stopped()) throw new Error("Cancelled");
      if (!bot.pathfinder) throw new Error("pathfinder is not loaded yet");
      await leaveVehicle();
      // A retreat can make the old goal unsafe before the walk resumes.
      if (stopWhen?.()) throw Object.assign(new Error("Walk stopped before setting the goal"), { name: "PathStopped" });
      const before = reflexTakeovers();
      try {
        return await bot.pathfinder.goto(goal);
      } catch (error) {
        const interrupted = isAnyReflexActive() || reflexTakeovers() !== before;
        if (!interrupted || stopped() || retry >= MAX_REFLEX_RETRIES) throw error;
      }
    }
  },
  /** Sets (or clears with null) the current goal without waiting for it. */
  setGoal(goal: Goal | null, dynamic = false): void {
    pausedFollow = null; // a new goal or a stop replaces anything paused
    bot.pathfinder?.setGoal(goal, dynamic);
  },
  /**
   * A reflex steers (running away from mobs): sets or clears its goal while
   * keeping the paused follow, which resumes when the reflex ends.
   */
  setReflexGoal(goal: Goal | null, dynamic = false): void {
    bot.pathfinder?.setGoal(goal, dynamic);
  },
  /** A reflex takes over movement; following a player resumes afterwards. */
  takeOver(): void {
    const goal = bot.pathfinder?.goal as (Goal & { entity?: { type?: string } }) | null;
    if (!pausedFollow && goal?.constructor.name === "GoalFollow" && goal.entity?.type === "player") {
      pausedFollow = goal;
    }
    bot.pathfinder?.setGoal(null);
  },
  /** Called when a reflex ends: resumes a paused follow once no reflex is left. */
  resumeAfterReflex(): void {
    if (!pausedFollow || isAnyReflexActive()) return;
    bot.pathfinder?.setGoal(pausedFollow, true);
    pausedFollow = null;
  },
  /** Gets out of a boat or off an animal before walking. */
  leaveVehicle,
  /**
   * Stops walking now. (The pathfinder's own stop() only sets a flag that the
   * next setGoal consumes, silently cancelling whatever goal comes next, so
   * it is never called.)
   */
  stop(): void {
    pausedFollow = null;
    bot.pathfinder?.setGoal(null);
  },
  /**
   * Stops walking only if `goal` is still the one being walked: a walk that
   * timed out must not clear a reflex's goal (running from mobs) or a
   * paused follow.
   */
  stopIf(goal: Goal): void {
    if (bot.pathfinder?.goal === goal) bot.pathfinder.setGoal(null);
  },
  /** Forgets a follow paused by a reflex (a new connection; its entity is gone). */
  resetPaused(): void {
    pausedFollow = null;
  },
  isMoving(): boolean {
    return bot.pathfinder?.isMoving() ?? false;
  },
  /** The goal being walked now, if any (a guard checks it still follows the owner). */
  currentGoal(): Goal | null {
    return (bot.pathfinder?.goal as Goal | undefined) ?? null;
  },
  /** True while any goal is set (walking, or following someone). */
  hasGoal(): boolean {
    return Boolean(bot.pathfinder?.goal);
  },
  setMovements(movements: Movements): void {
    bot.pathfinder?.setMovements(movements);
  },
  /** Plans the current route again with the same rules (after the world changed, e.g. a door won't open). */
  replan(): void {
    const rules = bot.pathfinder?.movements;
    if (rules) bot.pathfinder.setMovements(rules);
  },
  /**
   * Runs `fn` with some walking-rule settings changed, then puts them back.
   * The rules object is shared, so this is the only way to change them for
   * one task (e.g. mining digs cheaply; plain walking prefers to go around).
   */
  async withRules<T>(
    patch: Partial<Pick<Movements, "canDig" | "digCost" | "placeCost" | "allowSprinting" | "allow1by1towers" | "scafoldingBlocks" | "maxDropDown" | "blocksCantBreak" | "exclusionAreasBreak" | "exclusionAreasStep">>,
    fn: () => Promise<T>
  ): Promise<T> {
    const rules = bot.pathfinder?.movements as unknown as Record<string, unknown> | undefined;
    if (!rules) return fn();
    const saved: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(patch)) {
      saved[key] = rules[key];
      rules[key] = value;
    }
    try {
      return await fn();
    } finally {
      Object.assign(rules, saved);
    }
  },
  /** True when there's no way from here to `goal` by the rules it walks by now. Not for while it walks; `ms`: looked at this long at most. */
  async noWayTo(goal: Goal, ms = 1_000): Promise<boolean> {
    return (await routeExists(goal, ms)) === false;
  },
  /** True only when a complete route was found within the time allowed. */
  async foundWayTo(goal: Goal, ms = 1_000): Promise<boolean> {
    return (await routeExists(goal, ms)) === true;
  },
  getPathTo(movements: Movements, goal: Goal, timeout?: number) {
    return bot.pathfinder.getPathTo(movements, goal, timeout);
  },
  get thinkTimeout(): number {
    return bot.pathfinder?.thinkTimeout ?? 5000;
  },
  set thinkTimeout(ms: number) {
    if (bot.pathfinder) bot.pathfinder.thinkTimeout = ms;
  },
};

/**
 * Stops everything the body is doing right now: walking, fighting, digging,
 * and any held movement keys (the owner's stop, a cancelled command).
 */
export function haltBody(options: { keepUrgent?: boolean } = {}): void {
  // With keepUrgent, what a reflex holds (running from mobs, swimming up) keeps going
  const movement = !options.keepUrgent || !isTakenUrgently("movement");
  const hands = !options.keepUrgent || !isTakenUrgently("hands");
  try {
    if (movement) {
      pathing.stop();
      bot.pvp?.forceStop();
      bot.clearControlStates();
    }
    if (hands) bot.stopDigging();
  } catch (error) {
    console.error("Error while halting the bot:", error);
  }
}

/**
 * True when nothing is using the hands on its own: not walking (the
 * pathfinder digs and places by itself) and no window open (items can't be
 * swapped in a chest). Polite borrowers (eating, armor) wait for this.
 */
export function bodyAtRest(): boolean {
  return !(bot.pathfinder?.isMoving() ?? false) && !bot.currentWindow;
}

/**
 * A reflex takes over the body: stops the task's walking (a follow resumes
 * afterwards) and any dig in progress; the task waits its turn (core/leases).
 */
export function takeOverBody(): void {
  pathing.takeOver();
  try {
    bot.stopDigging();
    // Hands can't swap items with a window open (a chest, a furnace): close it
    if (bot.currentWindow) bot.closeWindow(bot.currentWindow);
  } catch {
    // not digging, no window
  }
}

/** True with a shield in its other hand. */
export const shieldInHand = (): boolean => bot.inventory?.slots[bot.getEquipmentDestSlot("off-hand")]?.name === "shield";

export function shieldUsesLeft(): number {
  const held = bot.inventory?.slots[bot.getEquipmentDestSlot("off-hand")];
  return held?.name === "shield" ? (held.maxDurability ?? 0) - (held.durabilityUsed ?? 0) : 0;
}

const GUARD_EVERY_MS = 1_000;
let guardedAt = 0;

/** Melee combat (mineflayer-pvp). */
const STUCK_TICKS = -15;

// How near it goes to what it fights. A way there is only worked out again
// once the mob is further than this from where it was, so it can stand up to
// twice as far off and take that for there. What comes at it closes that
// gap; what shoots doesn't, and twice the usual 2 is out of reach (3.5)
const NEAR = 2;
const NEAR_ARCHER = 1.5;

export const fighting = {
  /** `shoots`: it keeps its distance, so it's gone closer to. */
  attack(target: Entity, shoots = false): Promise<void> {
    if (bot.pvp) bot.pvp.followRange = shoots ? NEAR_ARCHER : NEAR;
    // mineflayer-pvp swaps its own walking rules in on every attack (its
    // defaults dig through walls): make it use the bot's current safe ones
    if (bot.pvp && bot.pathfinder?.movements) bot.pvp.movements = bot.pathfinder.movements;
    return Promise.resolve(bot.pvp?.attack(target));
  },
  /** Taking over a hunt clears its walk. PvP ignores a new attack on the same mob. */
  chase(target: Entity, shoots: boolean): void {
    if (bot.pvp?.target !== target) {
      void fighting.attack(target, shoots);
    } else if (!pathing.hasGoal()) {
      // Keep the shield raised and the swing timer running.
      pathing.setReflexGoal(new pf.goals.GoalFollow(target, shoots ? NEAR_ARCHER : NEAR), true);
    }
  },
  /**
   * Stops fighting now. pvp.stop() is never used: it calls the pathfinder's
   * deferred stop (dropping the next goal, e.g. following the owner) and, when
   * nothing was walking, 5 s later clears the goal and every path_stop
   * listener. forceStop() just clears pvp's target and the goal.
   */
  stop({ keepShield = false }: { keepShield?: boolean } = {}): void {
    const fought = (bot.pvp?.target ?? null) !== null;
    bot.pvp?.forceStop();
    // pvp raises the shield after each swing and lowers it before the next:
    // after the last one it stays up, and nothing else can be used meanwhile
    // A creeper taking over mid-fight needs all five ticks of blocking.
    // Releasing here also leaves the server's hand flags stale until it replies.
    if (fought && !keepShield && shieldInHand()) bot.deactivateItem();
  },
  hasShield: (): boolean => shieldInHand(),
  /** The shield down again: raised against a blast, and it didn't come. */
  lower(): void {
    if (shieldInHand()) bot.deactivateItem();
  },
  /** The shield up on the way to a mob that shoots (pvp lowers it for its swings, and raises it after each). */
  guard(): void {
    // (down after a swing of its own: up again at once, or it stayed down
    // for up to a second, when what it hit fires back)
    if (!shieldInHand() || (shieldUp() && Date.now() - guardedAt < GUARD_EVERY_MS)) return;
    // (never while it eats: raised, the shield stops the eating)
    if (mealOn) return;
    guardedAt = Date.now();
    if (!shieldUp()) raiseShield();
  },
  /**
   * Gets pvp's attack timer going again if it's stuck. It counts down to a
   * swing and is set again only after one that worked: one that failed part
   * way (a look cut off) left it below zero, and that mob was never hit
   * again. A swing takes a few ticks, so this far below zero it's stuck.
   */
  unstick(): boolean {
    const pvp = bot.pvp as unknown as { target?: Entity; timeToNextAttack: number } | undefined;
    if (!pvp?.target || pvp.timeToNextAttack >= STUCK_TICKS) return false;
    pvp.timeToNextAttack = 0;
    return true;
  },
  /** The mob pvp is attacking now, if any. */
  target(): Entity | null {
    return (bot.pvp?.target as Entity | undefined) ?? null;
  },
  /** PvP emits attackedTarget without a payload, just after swinging at its current target. */
  onSwing(listener: (target: Entity) => void): () => void {
    const connection = bot;
    const swung = () => {
      const target = connection.pvp?.target as Entity | undefined;
      if (target) listener(target);
    };
    connection.on("attackedTarget" as never, swung as never);
    return () => connection.off("attackedTarget" as never, swung as never);
  },
};

// While it eats (consumeItem in core/primitives): no shield, no swing
let mealOn = false;
/** Says it has started (true) or stopped (false) eating. */
export function setMeal(on: boolean): void {
  mealOn = on;
}
/** Whether food is in its mouth right now (a bite under way, not a wait for its hands between two). */
export const atMeal = (): boolean => mealOn;

// Blocking one on one: within reach of a mob that swings to hit, the shield
// stays up facing it and comes down only for one swing right after the
// mob's own, about a second before its next. pvp alone lowers it for every
// swing of its own and raises it after, and a shield blocks only once it's
// been up a quarter of a second: it was hardly ever up.
const SWINGERS = new Set(["zombie", "husk", "drowned", "zombie_villager", "zombified_piglin", "piglin", "piglin_brute", "wither_skeleton", "spider", "cave_spider", "enderman", "vindicator", "silverfish", "endermite"]);
// Archers shoot in reach too: the shield stays up while one draws its bow
// (its entity data says so), and it swings only while it doesn't
const ARCHERS = new Set(["skeleton", "stray", "pillager"]);
const BLOCK_REACH = 4;
// Its swing goes in this soon after the mob's
const AFTER_ITS_SWING_MS = 500;
// A mob not seen to swing for this long: a hit anyway
const NO_SWING_MS = 2_000;
let itSwungAt = 0;
let iSwungAt = 0;
// When it last raised the shield (for the log: it blocks only 5 ticks after)
let raisedAt = 0;
const raiseShield = (): void => {
  raisedAt = Date.now();
  bot.activateItem(true);
};
// A living entity's hand flags in its entity data (1: using an item, 2: the off hand)
const HAND_FLAGS = 8;
// Raised this lately, the server's word that it's up may not be here yet
const RAISE_PENDING_MS = 300;
/**
 * True while its shield is up, by the server's own word (its entity data),
 * or raised so lately that word hasn't come yet. Never mineflayer's
 * usingHeldItem: any status the server sends about the bot (a blocked hit's
 * among them) clears that, and raising it again restarts the 5 ticks before
 * a shield blocks: re-raised every tick, it never blocked a hit.
 */
export function shieldUp(): boolean {
  if (Date.now() - raisedAt < RAISE_PENDING_MS) return true;
  const flags = Number((bot.entity?.metadata as unknown as unknown[] | undefined)?.[HAND_FLAGS] ?? 0);
  return (flags & 3) === 3;
}
// What hit it last (id, when): with several at it, the shield faces that one
let hitLast: { id: number; at: number } | null = null;
const HIT_LATELY_MS = 1_500;
/** True while a mob uses what it holds (an archer drawing its bow). */
const usingItem = (e: Entity): boolean => (Number((e.metadata as unknown as unknown[] | undefined)?.[HAND_FLAGS] ?? 0) & 1) === 1;
// The mob it blocks now: a new one starts with the shield up, its first
// swing waited for (or NO_SWING_MS), never a swing of its own at once
let blockingOff: number | null = null;
// Whether the archer it blocks was drawing its bow on the last tick
let wasDrawing = false;

/** Answer a melee swing once. Some mobs never send a swing animation. */
export function counterSwingDue(theirs: number, ours: number, now = Date.now()): boolean {
  return now - theirs < AFTER_ITS_SWING_MS || now - Math.max(theirs, ours) > NO_SWING_MS;
}

/** Each tick: the shield up facing the mob in reach, and pvp's swing held till the mob has swung. */
function blockTick(): void {
  const pvp = bot.pvp as unknown as { target?: Entity; timeToNextAttack: number } | undefined;
  const mob = pvp?.target;
  const archer = ARCHERS.has(mob?.name ?? "");
  if (!pvp || !mob || !bot.entity) return;
  // While it eats: no shield raised and no swing, either stops
  // the eating (cornered at 5 hearts, it never ate and was killed)
  if (mealOn) {
    if (pvp.timeToNextAttack <= 1) pvp.timeToNextAttack = 1;
    return;
  }
  if (!(SWINGERS.has(mob.name ?? "") || archer) || !shieldInHand()) return;
  if (mob.position.distanceTo(bot.entity.position) > BLOCK_REACH) return;
  const now = Date.now();
  if (blockingOff !== mob.id) {
    blockingOff = mob.id;
    itSwungAt = 0;
    iSwungAt = now;
    wasDrawing = false;
  }
  // (an archer: right after it loosed an arrow, a second before its next;
  // one not seen to shoot for a while, while it isn't drawing)
  if (archer) {
    const drawing = usingItem(mob);
    if (wasDrawing && !drawing) itSwungAt = now;
    wasDrawing = drawing;
  }
  const open = (!archer || !usingItem(mob)) && counterSwingDue(itSwungAt, iSwungAt, now);
  if (open) return;
  // (pvp swings when its timer goes below zero: it's kept at one till then)
  if (pvp.timeToNextAttack >= 0 && pvp.timeToNextAttack <= 1) pvp.timeToNextAttack = 1;
  if (!shieldUp()) raiseShield();
  // (a shield blocks what's in front of it: toward what hit it last when that
  // was another one in reach, as a group comes at it from the sides too)
  const hitter = hitLast && now - hitLast.at < HIT_LATELY_MS ? bot.entities[hitLast.id] : undefined;
  const face = hitter && SWINGERS.has(hitter.name ?? "") && hitter.position.distanceTo(bot.entity.position) <= BLOCK_REACH ? hitter : mob;
  if (!bot.pathfinder?.isMoving()) void bot.lookAt(face.position.offset(0, (face.height ?? 1.8) * 0.85, 0), true).catch(() => {});
}

/** For the log when it's hit: its shield up or not, and how far off its facing `from` is (degrees, 0 straight ahead). */
export function shieldState(from: Entity | null): string {
  if (!shieldInHand()) return "no shield";
  const flags = Number((bot.entity?.metadata as unknown as unknown[] | undefined)?.[HAND_FLAGS] ?? 0);
  const server = (flags & 1) === 1 ? `the server sees it using its ${(flags & 2) === 2 ? "off" : "main"} hand` : "the server sees no hand in use";
  const up = `${shieldUp() ? "shield up" : "shield down"} (raised ${raisedAt ? `${((Date.now() - raisedAt) / 1000).toFixed(2)} s ago` : "never"}; ${server}; holding ${bot.heldItem?.name ?? "nothing"})`;
  if (!from || !bot.entity) return up;
  const dx = from.position.x - bot.entity.position.x;
  const dz = from.position.z - bot.entity.position.z;
  // (mineflayer's yaw: 0 faces -z, growing toward -x)
  const facing = { x: -Math.sin(bot.entity.yaw), z: -Math.cos(bot.entity.yaw) };
  const len = Math.hypot(dx, dz) || 1;
  const angle = (Math.acos(Math.max(-1, Math.min(1, (facing.x * dx + facing.z * dz) / len))) * 180) / Math.PI;
  return `${up}, ${Math.round(angle)}° off its facing, its swing ${itSwungAt ? `${((Date.now() - itSwungAt) / 1000).toFixed(1)} s ago` : "not seen"}`;
}

/** Starts blocking with the shield in melee fights (see SWINGERS), for this connection. */
export function watchBlocking(): void {
  itSwungAt = 0;
  iSwungAt = 0;
  blockingOff = null;
  // (pvp raises it after each swing of its own too: those count, for the log)
  const activate = bot.activateItem.bind(bot);
  bot.activateItem = ((offHand?: boolean) => {
    if (offHand) raisedAt = Date.now();
    return activate(offHand);
  }) as typeof bot.activateItem;
  bot.on("entitySwingArm", (e: Entity) => {
    if (e.id === (bot.pvp?.target as Entity | undefined)?.id) itSwungAt = Date.now();
  });
  // (mineflayer-pvp's event, not in mineflayer's event types)
  bot.on("attackedTarget" as never, (() => void (iSwungAt = Date.now())) as never);
  bot.on("physicsTick", blockTick);
  hitLast = null;
  unsubscribeHitLast?.();
  unsubscribeHitLast = on("bot:hurtBy", ({ id }) => void (hitLast = { id, at: Date.now() }));
}
let unsubscribeHitLast: (() => void) | null = null;

/** Picking the right tool (mineflayer-tool). */
export const tools = {
  equipForBlock(block: Block): Promise<void> {
    const pick = pickForBlock(bot, block);
    if (pick) return bot.heldItem?.slot === pick.slot ? Promise.resolve() : bot.equip(pick, "hand");
    return bot.tool ? bot.tool.equipForBlock(block) : Promise.resolve();
  },
};
