// Path: src/skills/pearlHunt.ts
// Draw endermen from warped forest ground to the covered platform.

import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import type { Entity } from "prismarine-entity";
import { bot } from "../core/body";
import { isCommandCancelled } from "../core/commandContext";
import { KEEP } from "../core/limits";
import { forestPatrol, warped } from "./endgame/forestGround";
import { forestWalk, platformWalk, type Platform } from "./endgame/forestPlatform";
import { setHurry } from "../core/movements";
import { report } from "../core/narrator";
import { atMeal, counterSwingDue, fighting, shieldUp, shieldUsesLeft } from "../core/plugins";
import { hitEntity, lookAt, equipItem } from "../core/primitives";
import { isAnyReflexActive } from "../core/reflexes";
import { canSeePoint, type SightWorld } from "../actions/sight";

const LOOK_FAR = 64;
const STARE_MS = 4_000;
// Where an enderman's eyes are, over its feet
const EYES_AT = 2.55;
// Give a provoked enderman time to follow.
const COME_MS = 25_000;
const count = (name: string): number => bot.inventory.items().filter(i => i.name === name).reduce((n, i) => n + i.count, 0);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function endermen(): Entity[] {
  const me = bot.entity.position;
  return Object.values(bot.entities)
    .filter((e) => e.name === "enderman" && e.position.distanceTo(me) <= LOOK_FAR && (e.health === undefined || e.health > 0))
    .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me));
}

/** True when nothing solid is between its eyes and an enderman's. */
function seesEyes(e: Entity): boolean {
  const eyes = bot.entity.position.offset(0, 1.62, 0);
  return canSeePoint(bot.world as unknown as SightWorld, eyes, e.position.offset(0, EYES_AT, 0), LOOK_FAR);
}

/** Look out into the forest, draw one enderman back and fight under the roof. */
export async function huntOnPlatform(
  plan: Platform, turnBack: () => string | null,
  repair: (incoming: () => boolean) => Promise<boolean>, recover: () => Promise<boolean>,
): Promise<boolean> {
  if (bot.game.dimension !== "the_nether") return false;
  const { watchGhasts } = await import("./endgame/forestDefense");
  const { center, deck, shelter } = plan;
  const { forestPearlsNeeded } = await import("./endgame/milestones");
  const { isAngry } = await import("../actions/combat");
  const { holdPosition } = await import("../managers/stuckWatch");
  const connection = bot;
  const before = count("ender_pearl");
  const struck = new Set<Entity>();
  const killed = new Set<Entity>();
  const died = (e: Entity) => { if (struck.has(e)) killed.add(e); };
  const inCells = (cells: Vec3[], p: Vec3) => cells.some(q => q.equals(p.floored()));
  const running = () => !isCommandCancelled() && connection === bot && bot.game.dimension === "the_nether" && bot.health > 0;
  const nearby = () => endermen().filter(e => !killed.has(e) && e.isValid);
  const tried = new WeakMap<Entity, number>();
  const stalled = new WeakMap<Entity, number>();
  let blocked = new Map<Entity, Vec3>();
  const intercepted = new Set<Entity>();
  const direct = (e: Entity, range = 3.5) => canSeePoint(bot.world as unknown as SightWorld,
    bot.entity.position.offset(0, 1.62, 0), e.position.offset(0, 1.2, 0), range);
  const inReach = (e: Entity) => e.position.distanceTo(bot.entity.position) <= 3.3 && direct(e);
  // A shield takes five ticks to block. Waiting for sword reach gives
  // an enderman that teleports back from below the deck the first hit.
  const closing = (e: Entity) => isAngry(e) && e.position.distanceTo(bot.entity.position) <= 6 && direct(e, 6.5);
  const exposed = () => running() && !inCells(shelter, bot.entity.position) && nearby().some(closing);
  const threat = (e: Entity) => {
    if (!isAngry(e)) {
      stalled.delete(e);
      return false;
    }
    const retry = stalled.get(e);
    if (retry !== undefined && !inReach(e) && (inCells(shelter, bot.entity.position) || !closing(e)) &&
        (Date.now() < retry || Math.abs(e.position.y - center.y) > 3)) return false;
    stalled.delete(e);
    return true;
  };
  const quarry = () => {
    const mobs = nearby();
    return mobs.find(threat) ?? mobs.find(e => !isAngry(e) && warped(e.position.floored()) && Math.abs(e.position.y - center.y) <= 6 &&
      Date.now() >= (tried.get(e) ?? 0) && seesEyes(e));
  };
  const pearls = (cells: Vec3[]) => Object.values(bot.entities).find(e => e.name === "item" && inCells(cells, e.position) &&
    (e as Entity & { getDroppedItem?: () => { name: string } | null }).getDroppedItem?.()?.name === "ender_pearl");
  // The combat reflex takes over only after a hit. Block the first one
  // here without giving PvP a walking goal beyond the roof.
  let guarding: Entity | null = null;
  let waitingSince = 0;
  let swungAt = 0;
  const swung = (e: Entity) => { if (e === guarding) swungAt = Date.now(); };
  const guard = (e: Entity) => {
    if (!running() || isAnyReflexActive() || !fighting.hasShield() || atMeal()) return;
    if (guarding !== e) {
      guarding = e;
      waitingSince = 0;
      swungAt = 0;
    }
    fighting.guard();
  };
  const release = () => {
    if (guarding && bot === connection && bot.entity && !isAnyReflexActive() && !atMeal()) fighting.lower();
    guarding = null;
    swungAt = 0;
  };
  const arm = async () => {
    const sword = bot.inventory.items().find(i => /^(iron|diamond|netherite)_sword$/.test(i.name));
    return sword && (await equipItem(sword.name)).ok;
  };
  const defense = watchGhasts(plan, () => running() && !turnBack(), arm);
  const at = async (p: Vec3, stopWhen?: () => boolean, urgent = exposed) =>
    (await platformWalk(new pf.goals.GoalBlock(p.x, p.y, p.z),
      () => defense.pending(false) || (!!stopWhen && urgent()), stopWhen)).ok;
  const home = async () => {
    setHurry(connection, "enderman", true);
    try {
      // A long return can draw several attacks before the steps.
      // After three stops, require progress toward cover for each
      // further stop so a pursuer cannot pin the bot outside.
      let resumeAt = 0;
      let guardWithin = Infinity;
      const middle = center.offset(0.5, 0, 0.5);
      const distance = () => bot.entity.position.distanceTo(middle);
      const intercept = () => Date.now() >= resumeAt && running() && distance() <= guardWithin &&
        fighting.hasShield() && !atMeal() && exposed();
      for (let stops = 0; running(); stops++) {
        if (!intercept() && await at(center, intercept, intercept)) return true;
        if (!running() || defense.pending(false)) return false;
        if (distance() > guardWithin) break;
        const mob = nearby().find(closing);
        if (!mob || inCells(shelter, bot.entity.position)) break;
        if (stops >= 2) guardWithin = distance() - 3;
        intercepted.add(mob);
        stalled.delete(mob);
        try {
          const start = Date.now();
          let lastClose = start;
          while (running() && mob.isValid && !killed.has(mob) && !isAnyReflexActive() &&
            !atMeal() && fighting.hasShield() && !defense.pending(false) && !counterSwingDue(swungAt, start)) {
            // A step can hide the same attacker for a few ticks.
            if (closing(mob)) lastClose = Date.now();
            else if (Date.now() - lastClose > 300 || nearby().some(closing)) break;
            guard(mob);
            await lookAt(mob.position.offset(0, 1.2, 0));
            if (swungAt) break;
            await sleep(50);
          }
          if (guarding === mob && running()) console.log(`Warped forest: guarded on the way back at ${bot.entity.position.floored()}, shield up ${shieldUp()}, saw its swing ${swungAt > 0}, stop ${stops + 1}, ${Date.now() - start} ms.`);
          // Leave five ticks for the shield to start blocking again
          // before a quick second swing.
          resumeAt = Date.now() + (swungAt ? 300 : 400);
        } finally {
          release();
        }
      }
      return running() && !defense.pending(false) && await at(center);
    } finally {
      setHurry(connection, "enderman", false);
    }
  };
  let rounds = 0, looks = 0;
  const emptyLookouts = new Set<string>();
  let checkFloor = true;
  let started = false;
  const retreat = async () => {
    checkFloor = true;
    return recover();
  };
  // On the bridge the combat reflex can finish the fight before the
  // first swing under the roof. Both paths share the same death count.
  const stopWatchingSwings = fighting.onSwing(target => {
    if (target.name === "enderman") struck.add(target);
  });
  connection.on("entityDead", died);
  connection.on("entitySwingArm", swung);
  try {
    hunt: while (running() && forestPearlsNeeded() && !turnBack()) {
      if (defense.pending(!nearby().some(threat))) {
        release();
        holdPosition();
        if (!await defense.respond(retreat)) return false;
        continue;
      }
      if (checkFloor) {
        // New fire can appear on a row already cleared. Keep watch
        // during repairs and start the check afresh after taking cover.
        const incoming = () => defense.pending(false);
        const ready = await repair(incoming);
        if (incoming()) continue;
        if (!ready) return false;
        if (started) console.log("Warped forest: bridge, floor and roof checked after taking cover. Resuming the hunt.");
        else report("I'm hunting endermen at my open platform in the warped forest.");
        started = true;
        checkFloor = false;
      }
      if (!await arm()) return false;
      // A shield can break on the first block and leave the next
      // swing unopposed. Swap under cover before drawing a pursuer.
      if (running() && inCells(shelter, bot.entity.position) && fighting.hasShield() &&
          shieldUsesLeft() <= KEEP.trip.shieldUsesForReturn && count("shield") &&
          !bot.currentWindow && !atMeal() && !isAnyReflexActive() && !nearby().some(threat)) {
        const left = shieldUsesLeft();
        const swap = await equipItem("shield", "off-hand", true);
        if (!running()) break;
        if (swap.ok && shieldUsesLeft() > left)
          console.log(`Warped forest: changed shields under cover from ${left} to ${shieldUsesLeft()} uses left.`);
      }
      const { terrain, lookouts } = await forestPatrol(plan);
      if (!running()) break;
      if (defense.pending(false)) continue;
      if (!lookouts.length) {
        console.log("Warped forest: no reachable ground lookout beyond the rim.");
        return false;
      }
      const cells = [...deck, ...plan.access, ...terrain];
      intercepted.clear();
      forestWalk(cells);
      const group = lookouts[rounds % lookouts.length]!;
      const distance = [10, 15, 5][Math.floor(rounds / lookouts.length) % 3]!;
      const error = (p: Vec3) => Math.abs(Math.max(Math.abs(p.x - center.x), Math.abs(p.z - center.z)) - plan.radius - distance);
      // A jump passes through the same cell as a standing player. Clearing
      // a walking goal releases the controls but leaves the jump in motion.
      const onGround = () => bot.entity.onGround && inCells(terrain, bot.entity.position) && warped(bot.entity.position.floored());
      const steady = () => onGround() && Math.hypot(bot.entity.velocity.x, bot.entity.velocity.z) < 0.02;
      const spotted = (walking = false) => defense.pending() || nearby().some(threat) ||
        ((walking ? onGround() : steady()) && !!quarry()) || !!pearls(cells) || !!turnBack();
      if (!nearby().some(threat) && !pearls(cells)) {
        // A single walkable sector can have many views at the same
        // distance. Try the other views before repeating an empty one.
        const fresh = group.filter(p => !emptyLookouts.has(p.toString()));
        if (!fresh.length) for (const p of group) emptyLookouts.delete(p.toString());
        const stop = (fresh.length ? fresh : group).reduce((a, b) => error(a) <= error(b) ? a : b);
        const reached = await at(stop, () => spotted(true));
        if (!reached && !spotted(true)) console.log(`Warped forest: couldn't reach lookout ${stop} from ${bot.entity.position}.`);
        for (const end = Date.now() + 2500; running() && Date.now() < end && !spotted(); ) {
          holdPosition();
          await sleep(50);
        }
        if (running() && !spotted()) emptyLookouts.add(stop.toString());
      }
      if (!running()) break;
      if (defense.pending(false)) continue;
      const lookout = bot.entity.position.floored();
      const target = steady() ? quarry() : nearby().find(threat);
      if (target && !isAngry(target) && !turnBack()) {
        const start = Date.now();
        let looked = false;
        for (const end = start + STARE_MS; running() && target.isValid && !isAngry(target) &&
          onGround() && warped(target.position.floored()) && !isAnyReflexActive() && !defense.pending(false) && !exposed() && Date.now() < end && seesEyes(target); ) {
          if (!(await lookAt(target.position.offset(0, EYES_AT, 0))).ok) break;
          looked = true;
          await sleep(100);
        }
        if (looked) {
          looks++;
          tried.set(target, start + COME_MS);
          console.log(`Warped forest: looked at an enderman from ${lookout}, angry ${isAngry(target)}, ${Date.now() - start} ms.`);
        }
      }
      if (!running()) break;
      if (defense.pending(false)) continue;
      if (target?.isValid && isAngry(target) && !exposed()) await lookAt(target.position);
      if (!await home()) {
        if (defense.pending(false)) continue;
        return false;
      }
      const previous = blocked;
      blocked = new Map<Entity, Vec3>();
      forestWalk(shelter);
      let lastSeen = Date.now();
      while (running() && forestPearlsNeeded() && !turnBack()) {
        holdPosition();
        if (isAnyReflexActive()) {
          await sleep(200);
          continue;
        }
        if (defense.pending(false)) continue hunt;
        const angry = nearby().filter(threat);
        const mob = angry.find(inReach) ?? angry[0];
        if (!mob) {
          if (!target || killed.has(target) || !isAngry(target) || Date.now() - lastSeen > 2500) break;
          await sleep(150);
          continue;
        }
        if (!inCells(shelter, bot.entity.position)) {
          forestWalk(cells);
          if (!await home()) {
            if (defense.pending(false)) continue hunt;
            return false;
          }
          forestWalk(shelter);
        }
        if (!inReach(mob)) {
          release();
          if (Date.now() - lastSeen > COME_MS) {
            // A stationary attacker below the steps can cut off every
            // patrol without ever following the bot up to the roof.
            for (const e of angry) {
              if (!intercepted.has(e) || center.y - e.position.y <= 3) continue;
              const last = previous.get(e);
              if (last && last.distanceTo(e.position) < 0.5 && !pearls(cells)) {
                console.log("Warped forest: the same enderman below the steps blocked two patrols. Going home.");
                return false;
              }
              blocked.set(e, e.position.clone());
            }
            // All of them shared this wait. Timing out just the nearest
            // lets two distant mobs take turns keeping it under the roof.
            const retry = Date.now() + COME_MS;
            for (const e of angry) stalled.set(e, retry);
            console.log(`Warped forest: enderman at ${mob.position.floored()} stayed out of reach from ${bot.entity.position.floored()}. Resuming the walk after waiting for ${angry.length}.`);
            break;
          }
          await lookAt(mob.position);
          // Move up inside the roof, leaving a block of cover ahead.
          const reach = plan.roofRadius - 1;
          const step = (n: number) => Math.max(-reach, Math.min(reach, n));
          const delta = mob.position.floored().minus(center);
          const stand = center.offset(step(delta.x), 0, step(delta.z));
          if (mob.position.distanceTo(center) <= plan.radius + 4 && !stand.equals(bot.entity.position.floored())) await at(stand);
          await sleep(150);
          continue;
        }
        lastSeen = Date.now();
        previous.clear();
        if (!await arm()) return false;
        await lookAt(mob.position.offset(0, 1.2, 0));
        if (!running() || !mob.isValid || isAnyReflexActive() || !direct(mob) || !inCells(shelter, bot.entity.position)) continue;
        guard(mob);
        waitingSince ||= Date.now();
        if (atMeal() || (guarding === mob && fighting.hasShield() && !counterSwingDue(swungAt, waitingSince))) {
          await sleep(50);
          continue;
        }
        if (!struck.has(mob)) console.log(`Warped forest: fighting from ${bot.entity.position.floored()}, shield up ${shieldUp()}, saw its swing ${swungAt > 0}.`);
        release();
        struck.add(mob);
        hitEntity(mob);
        await sleep(100);
        if (mob.isValid) guard(mob);
        for (let i = 0; i < 11 && !defense.pending(false); i++) await sleep(50);
      }
      release();
      if (!running() || turnBack()) break;
      forestWalk(cells);
      const drop = pearls(cells);
      if (drop && !nearby().some(threat)) {
        await at(drop.position.floored(), () => nearby().some(threat));
        if (defense.pending(false)) continue;
        for (let i = 0; i < 10 && running() && !defense.pending(false) && !exposed(); i++) await sleep(50);
        if (!running() || !await home()) {
          if (defense.pending(false)) continue;
          return false;
        }
      }
      const surface = inCells(terrain, lookout) ? "forest ground" : "shelter";
      console.log(`Warped forest: round ${++rounds}, ${surface} lookout ${lookout}, ${looks} looks, ${killed.size} deaths, ${count("ender_pearl") - before} pearls, ${forestPearlsNeeded()} still needed.`);
    }
    return forestPearlsNeeded() === 0;
  } finally {
    stopWatchingSwings();
    defense.close();
    release();
    forestWalk(null);
    connection.off("entityDead", died);
    connection.off("entitySwingArm", swung);
    if (started && running()) report(`Warped forest hunt: ${looks} looks, ${killed.size} deaths and ${count("ender_pearl") - before} pearls collected.`);
  }
}
