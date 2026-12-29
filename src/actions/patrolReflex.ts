// Path: src/actions/patrolReflex.ts
// Pillager patrols are left alone: they only come for someone who gets close
// to them or hits them first, and killing their captain brings Bad Omen. Out
// in the open it keeps KEEP_OFF blocks off them:
// - its walks don't go any nearer to one it knows of;
// - with one nearer than that, its task waits while it goes further off, and
//   for a while after, until they've gone on. Its way off them goes no nearer
//   to any of them either; with no such way, not where they'd attack; only
//   with none of those, any way.
// It only starts a fight to clear a persistent obstruction. Its ordinary
// avoidance waits in its home and mine, during orders and on the way to bed.

import type { Entity } from "prismarine-entity";
import pf from "mineflayer-pathfinder";
import type { Vec3 } from "vec3";
import { Bucket, currentTask, propose } from "../core/arbiter";
import { isCommandCancelled } from "../core/commandContext";
import { bot, onConnectionEnd } from "../core/body";
import { inOwnPassage, setStepRule } from "../core/movements";
import { chatter } from "../core/narrator";
import { isUpTop, keepOutside } from "../core/overGround";
import { pathing, takeOverBody } from "../core/plugins";
import { areReflexesMuted, asReflex, registerReflexStopper, setReflexActive } from "../core/reflexes";
import { inMyHouse } from "../building/myHouse";
import { fightPatrols, fightingPatrols, isCaptain, isPatrol, isRaidHeavy, villagersNear } from "./combat";
import { combatHasBody } from "./combatReflex";
import { isCreeperReflexActive } from "./creeperReflex";
import { isDrowningReflexActive } from "./drowningReflex";
import { isFallReflexActive } from "./fallReflex";
import { isLavaReflexActive } from "./lavaReflex";

type Pos = { x: number; y: number; z: number };

const CHECK_MS = 500;
// It keeps this far off them, and goes this far when one comes nearer
export const KEEP_OFF = 20;
const WALK_MARGIN = 6;
const FAR = 28;
// They attack whoever comes this near
const ATTACKS = 10;
// How far its way off them keeps off them: the first of these there's a way with
const WAYS_OFF = [KEEP_OFF, ATTACKS, 0];
// Then it waits till they're this far off, this long at most
const GONE = 40;
const WAIT_MS = 45_000;
// Not away from them after this long (cornered): it goes on, and tries again
// this long after
const RUN_MS = 20_000;
const AGAIN_MS = 20_000;
// Its way is worked out again this often while they move
const WAY_MS = 2_000;
// Further off than this they don't matter
const KNOWN = 64;
// Its way home for the night, or to bed as the owner does, never waits
const TO_BED = /^night:|^going to sleep/;

let patrol: Vec3[] = [];
// Where it last saw one, and when: out of view from inside its house, a
// trip packed, set off, met them again and unpacked, every few minutes
let seen: { at: Vec3[]; when: number; dimension: string } = { at: [], when: 0, dimension: "" };
const SEEN_FOR_MS = 10 * 60_000;
// Kept from its way by them this long (stepping off again and again, or a
// trip held back), they're fought after all, as long as it's fit for it
const BLOCKED_MS = 60_000;
const FIGHT_MS = 3 * 60_000;
const FIGHT_FROM_HEALTH = 14;
// Each of them fought this long at most at a time, and none of it below this health
const PER_ONE_MS = 20_000;
const RETREAT_AT = 8;
// No patrol in view this long: whatever kept it from its way is over
const CLEAR_AFTER_MS = 2 * 60_000;
let blockedSince: number | null = null;
let blockedPortal: { at: Pos; dimension: string } | null = null;
const PORTAL_CLEARANCE = KEEP_OFF + 8;
let away: { since: number; wayAt: number; keep: number } | null = null;
let notBefore = 0;

const apart = (a: Pos, b: Pos): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const nearest = (p: Pos): number => patrol.reduce((n, at) => Math.min(n, apart(at, p)), Infinity);

/** Anywhere `far` or more off all of them. */
class AwayFrom extends pf.goals.Goal {
  constructor(private readonly from: Pos[], private readonly far: number) {
    super();
  }
  private off(node: Pos): number {
    return this.from.reduce((n, p) => Math.min(n, apart(p, node)), Infinity);
  }
  override heuristic(node: Pos): number {
    return Math.max(0, this.far - this.off(node));
  }
  override isEnd(node: Pos): boolean {
    return this.off(node) >= this.far;
  }
}

/**
 * True for a place a walk may go to: not within `keep` of any of the patrol
 * (`at`), but for what's no nearer to it than where it stands (`me`: that's
 * how it gets away). Pure.
 */
export const keepsOff = (p: Pos, me: Pos, at: Pos[], keep = KEEP_OFF): boolean => at.every((q) => apart(p, q) >= Math.min(keep, apart(me, q)));

/** Off them, keeping `keep` off them on the way. */
function goOff(keep: number): void {
  if (!away) return;
  away.keep = keep;
  away.wayAt = Date.now();
  pathing.setReflexGoal(new AwayFrom(patrol, FAR + 2));
}

/**
 * No way off them like that: one that goes nearer, if there is one, and then
 * till it's away (changing back and forth, it would walk back and forth).
 */
function noWay(): void {
  if (!away || otherReflex()) return;
  const next = WAYS_OFF[WAYS_OFF.indexOf(away.keep) + 1];
  if (next === undefined) return;
  console.log(`Patrol: no way off them that keeps ${away.keep} blocks off; ${next > 0 ? `one that keeps ${next} off` : "any way"}.`);
  goOff(next);
}

/** True while patrols matter: out in the open, on work of its own. */
function minds(): boolean {
  const task = currentTask();
  if (bot.isSleeping || bot.vehicle || areReflexesMuted() || fightingPatrols()) return false;
  if (task && (task.bucket <= Bucket.Owner || TO_BED.test(task.name) || /guard/.test(task.name))) return false;
  const feet = bot.entity.position.offset(0, 0.5, 0).floored();
  return !inOwnPassage(feet) && !inMyHouse(feet) && isUpTop(feet);
}

const otherReflex = (): boolean => combatHasBody() || isCreeperReflexActive() || isDrowningReflexActive() || isLavaReflexActive() || isFallReflexActive();

/** Ends it; `mine`: the walk is still its own (another reflex has its own now). */
function end(why: string, mine = true): void {
  if (!away) return;
  away = null;
  keepOutside("patrol-away", false);
  if (mine) pathing.setReflexGoal(null);
  setReflexActive("patrol", false);
  pathing.resumeAfterReflex();
  console.log(`Patrol: ${why}; on with what I was doing.`);
}

function tick(): void {
  if (!bot.entity || !(bot.health > 0)) {
    patrol = [];
    // (a death starts it over: the minute they kept it from its way before
    // it died isn't a reason to take them on again, newly risen with nothing)
    blockedSince = null;
    blockedPortal = null;
    setStepRule("patrol", null);
    return end("gone");
  }
  const me = bot.entity.position;
  patrol = Object.values(bot.entities)
    .filter((e: Entity) => isPatrol(e) && apart(e.position, me) <= KNOWN)
    .map((e) => e.position.clone());
  if (patrol.length > 0) seen = { at: patrol, when: Date.now(), dimension: String(bot.game.dimension) };
  if (blockedSince !== null && Date.now() - seen.when > CLEAR_AFTER_MS) {
    blockedSince = null;
    blockedPortal = null;
  }
  if (blockedPortal && blockedPortal.dimension !== String(bot.game.dimension)) blockedPortal = null;
  const portal = blockedPortal?.at;
  if (blockedSince !== null && Date.now() - blockedSince > BLOCKED_MS && !fightingPatrols() &&
      patrol.some(p => inTheWay(p, me, portal)) && fitToFight()) clearTheWay(portal);
  const on = patrol.length > 0 && minds();
  // (a fight may go nearer)
  // (its own walks a few blocks further off than it steps in at: walking
  // along at just that distance, a pillager a step nearer had it back off,
  // then on its way again into the same, over and over)
  setStepRule("patrol", on ? (b) => combatHasBody() || keepsOff(b.position, bot.entity.position, patrol, away?.keep ?? KEEP_OFF + WALK_MARGIN) : null);
  if (away && otherReflex()) return end("something else is more urgent", false);
  if (!on) return end("no patrol to mind");
  const off = nearest(me);
  const now = Date.now();
  if (!away) {
    if (off >= KEEP_OFF || now < notBefore || otherReflex()) return;
    away = { since: now, wayAt: 0, keep: KEEP_OFF };
    blockedSince ??= now;
    setReflexActive("patrol", true);
    takeOverBody(); // its task waits, and goes on after
    keepOutside("patrol-away", true);
    console.log(`Patrol: ${patrol.length} pillager${patrol.length === 1 ? "" : "s"}, the nearest ${off.toFixed(0)} blocks off; going further off.`);
    chatter("There's a pillager patrol; I'm keeping away from it.", "patrol");
  }
  if (off >= GONE) return end("they've gone on");
  if (off < KEEP_OFF && now - away.since > RUN_MS) {
    notBefore = now + AGAIN_MS;
    return end("can't get away from them");
  }
  if (now - away.since > WAIT_MS) return end(`still about, ${off.toFixed(0)} blocks off`);
  if (off >= FAR) {
    if (pathing.hasGoal()) pathing.setReflexGoal(null); // far enough: waits here
  } else if (now - away.wayAt >= WAY_MS) goOff(away.keep);
}

/** Starts it for the current bot instance. */
/** True while it keeps off a pillager patrol: where it was going waits. */
export const keepingOffAPatrol = (): boolean => away !== null;

/** A patrol kept it from where it was going (a trip held back at its portal): that counts toward fighting them. */
export function blockedByPatrol(at: Pos): void {
  blockedSince ??= Date.now();
  blockedPortal = { at, dimension: String(bot.game.dimension) };
}

// A distant pillager can be in sight long after the way is clear.
// Chasing each one in turn can lead straight back into an outpost.
function inTheWay(p: Pos, me: Pos, portal?: Pos): boolean {
  const distance = apart(p, me);
  return distance < KEEP_OFF + WALK_MARGIN ||
    (portal !== undefined && distance <= KNOWN && apart(p, portal) < PORTAL_CLEARANCE);
}

/** True when it's fit to take on a patrol: well, a sword, and not in the middle of something more urgent. */
function fitToFight(): boolean {
  const sword = bot.inventory.items().some((i) => i.name.endsWith("_sword"));
  // (never a raid's: two vindicator blows and a ravager's three killed it)
  const me = bot.entity.position;
  const heavy = Object.values(bot.entities).some((e: Entity) => isRaidHeavy(e) && apart(e.position, me) <= KNOWN);
  // (nor by a village: see villagersNear)
  return bot.health >= FIGHT_FROM_HEALTH && sword && !otherReflex() && !heavy && !villagersNear();
}

/**
 * The patrol has stood in its way over a minute: it's fought like any
 * hostile mob for a while (its captain last), and it walks up to them so
 * the fight starts; they're left alone again once that's over.
 */
function clearTheWay(portal?: Pos): void {
  fightPatrols(FIGHT_MS);
  blockedSince = null;
  blockedPortal = null;
  end("they've kept me from my way over a minute", true);
  console.log(`Patrol: ${patrol.length} of them in my way for over a minute; clearing them out.`);
  chatter("A pillager patrol has blocked my way for over a minute: I'm clearing it out.", "patrol");
  propose({
    name: "clearing a pillager patrol out of my way",
    bucket: Bucket.Threat,
    run: async () => {
      const { goTo } = await import("../core/primitives");
      while (fightingPatrols() && bot.entity && !isCommandCancelled()) {
        const me = bot.entity.position;
        const left = Object.values(bot.entities).filter((e: Entity) => isPatrol(e) && e.isValid !== false && inTheWay(e.position, me, portal));
        if (left.length === 0) break;
        // (its captain last: killing it brings Bad Omen)
        const next = left.sort((a, b) => Number(isCaptain(a)) - Number(isCaptain(b)) || apart(a.position, me) - apart(b.position, me))[0]!;
        // At it itself, like an order to attack: left to the combat reflex,
        // it walked up to them and stood there being shot (they were never
        // one it would go after: a little below it, out of its plain sight)
        const { attackEntity } = await import("./combat");
        const { fighting } = await import("../core/plugins");
        console.log(`Patrol: at the ${isCaptain(next) ? "captain" : next.name} ${apart(next.position, me).toFixed(1)} blocks off (it at ${next.position.floored()}, me at ${me.floored()}).`);
        await attackEntity(next, false);
        const until = Date.now() + PER_ONE_MS;
        const { eatGoldenApple, goldenAppleDue } = await import("./upkeep");
        while (Date.now() < until && fightingPatrols() && bot.entities[next.id] && bot.health > RETREAT_AT && !isCommandCancelled()) {
          if (!bot.entity || !inTheWay(next.position, bot.entity.position, portal)) break;
          // (badly hurt: a golden apple, then on with it)
          if (goldenAppleDue()) {
            fighting.stop();
            await eatGoldenApple();
            await attackEntity(next, false);
          }
          await new Promise((r) => setTimeout(r, 250));
          // Losing sight of a pillager can stop both the attack and its follow goal.
          // Once the reflex has let go, resume the approach without waiting out the fight.
          if (!fighting.target() && !otherReflex()) break;
        }
        fighting.stop();
        if (!bot.entity || bot.health <= RETREAT_AT || !fightingPatrols() || isCommandCancelled()) break;
        // (out of reach for its swings, or gone: a walk toward the next)
        if (bot.entities[next.id] && inTheWay(next.position, bot.entity.position, portal)) await goTo(new pf.goals.GoalFollow(next, 2), { timeoutMs: 8_000 });
      }
      const gone = !Object.values(bot.entities).some((e: Entity) => isPatrol(e) && e.isValid !== false && bot.entity && inTheWay(e.position, bot.entity.position, portal));
      fightPatrols(0);
      console.log(`Patrol: ${gone ? "cleared out of my way" : "done fighting them for now"}.`);
      if (gone) chatter("The pillager patrol is gone from my way.", "patrol");
    },
  });
}

/** True with a pillager patrol in view (within KNOWN). */
export const patrolAbout = (): boolean => patrol.length > 0;

/** True when a pillager patrol it knows of is within `within` of `p`: going there waits. */
export const patrolBy = (p: Pos, within = PORTAL_CLEARANCE): boolean => {
  if (seen.dimension !== String(bot.game.dimension)) return false;
  if (patrol.length) return patrol.some((q) => apart(q, p) < within);
  // A patrol can slip out of view while packing at home. In the Nether
  // an old sighting at the only exit would trap it after the fight.
  return /overworld$/.test(seen.dimension) && Date.now() - seen.when < SEEN_FOR_MS && seen.at.some((q) => apart(q, p) < within);
};

export function registerPatrolReflex(): void {
  patrol = [];
  away = null;
  notBefore = 0;
  blockedSince = null; // (a new body, as after a death, starts the minute over)
  blockedPortal = null;
  setStepRule("patrol", null);
  keepOutside("patrol-away", false);
  setReflexActive("patrol", false);
  const mine = bot;
  // (just after: the pathfinder takes up what it found once it has told of it)
  const heard = (found: { status: string }): void => {
    const run = away;
    if (run && found.status === "noPath" && Date.now() - run.wayAt < WAY_MS) setTimeout(() => asReflex("patrol", () => (away === run ? noWay() : undefined)), 0);
  };
  mine.on("path_update" as never, heard as never);
  const timer = setInterval(() => asReflex("patrol", tick), CHECK_MS);
  onConnectionEnd(mine, () => {
    clearInterval(timer);
    mine.off("path_update" as never, heard as never);
  });
  registerReflexStopper("patrol", () => end("stopped by the owner"));
}
