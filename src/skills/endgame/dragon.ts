// Fight from the main island. Only the fountain opening proves victory,
// including after a disconnect during the death animation.
import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import type { Entity } from "prismarine-entity";
import { bot } from "../../core/body";
import { inWater } from "../../core/water";
import { breathClearance } from "../../core/dragonBreath";
import { unsafeEndAim } from "../../core/endGaze";
import { isCommandCancelled } from "../../core/commandContext";
import { isAnyReflexActive } from "../../core/reflexes";
import { STOP_COLLECTING } from "../../core/limits";
import { diggingOnly, placingOnly, setHurry, setStepRule, throughPortals } from "../../core/movements";
import { equipItem, goTo, hitEntityId, knownBlock, lookAt, setControl } from "../../core/primitives";
import { fail, ok, type ActionResult } from "../../core/result";
import { report } from "../../core/narrator";
import { wearBestArmor } from "../../actions/armor";
import { clearLastDeath, getLastDeath, recoverableEndDrop as recoverable } from "../../actions/recovery";
import { allOf, itemsNow } from "../../core/ownItems";
import { departureEnabled } from "./expedition";
import { armored, cloud, clearCrystals, descend, fireBow, liveCrystals, surface } from "./crystals";
import { inRecoveryRange, onIsland, type P3 } from "./geometry";
import { count, dimensionNow, endgame, noteEndgame, waitForDimension } from "./state";

const here = () => bot.entity.position;
const stopped = () => isCommandCancelled() || !bot.entity || bot.health <= 0 || dimensionNow() !== "the_end";
const breath = () => bot.nearestEntity((e) => e.name === "area_effect_cloud" && Math.abs(e.position.y - here().y) <= 4 && e.position.xzDistanceTo(here()) < breathClearance(e));
const dragon = () => bot.nearestEntity((e) => e.name === "ender_dragon");
const FIGHT_MS = 14 * 60_000;

export function exitFountain(name: (p: Vec3) => string | undefined): Vec3 | null {
  for (let y = 50; y <= 85; y++) {
    if (name(new Vec3(0, y, 0)) !== "bedrock") continue;
    for (const [x, z] of [
      [2, 0],
      [-2, 0],
      [0, 2],
      [0, -2],
    ] as const) {
      const p = new Vec3(x, y, z);
      if (name(p) === "end_portal" && name(p.offset(-x / 2, 0, -z / 2)) === "end_portal") return p;
    }
  }
  return null;
}

const exit = () => exitFountain((p) => knownBlock(p)?.name);

// A safe destination can be on the other side of a cloud. Keep the walk
// outside it, but allow a retreat to start inside a newly formed cloud.
function clearStep(step: P3, from: Vec3, clouds: Entity[]): boolean {
  return clouds.every(e => {
    const p = e.position;
    const radius = breathClearance(e) + 0.5;
    return Math.abs(step.y - p.y) > 4 ||
      (step.x + 0.5 - p.x) ** 2 + (step.z + 0.5 - p.z) ** 2 >= radius ** 2 ||
      from.xzDistanceTo(p) < radius && Math.abs(from.y - p.y) <= 4;
  });
}

function recoveryGround(p: P3): boolean {
  if (onIsland(p)) return true;
  if (!inRecoveryRange(p)) return false;
  // The pathfinder also checks the space over a step.
  for (let i = 0; i <= 3; i++) {
    const name = knownBlock(new Vec3(p.x, p.y - i, p.z))?.name;
    if (name !== "air") return name === "end_stone";
  }
  return false;
}

async function islandWalks(fn: () => Promise<ActionResult>): Promise<ActionResult> {
  let clouds: Entity[] = [];
  let refresh = 0;
  setStepRule("island", ({ position }) => {
    if (!recoveryGround(position)) return false;
    // The pathfinder checks many steps per tick.
    const now = Date.now();
    if (now >= refresh) {
      clouds = Object.values(bot.entities).filter(e => e.name === "area_effect_cloud");
      refresh = now + 100;
    }
    return clearStep(position, here(), clouds);
  });
  try {
    return await diggingOnly(
      () => false,
      () => placingOnly(() => false, fn),
    );
  } finally {
    setStepRule("island", null);
  }
}

// Collect these first, while the bag still has room.
export function needsEndDrop(name: string, carried: Record<string, number>): boolean {
  if (name === "arrow") return (carried["arrow"] ?? 0) < STOP_COLLECTING.dragon.arrows;
  if (name === "bow" || name === "shield" || name === "water_bucket") return !carried[name];
  if (name === "bread" || name === "golden_carrot") return !carried["bread"] && !carried["golden_carrot"];
  const piece = /^(diamond|netherite)_(helmet|chestplate|leggings|boots|sword|pickaxe)$/.exec(name);
  return !!piece && !carried["diamond_" + piece[2]] && !carried["netherite_" + piece[2]];
}

function dropPriority(name: string, carried: Record<string, number>): number {
  if (needsEndDrop(name, carried)) return 2;
  return /^(shield|bow|water_bucket|arrow)$|_(helmet|chestplate|leggings|boots|sword|pickaxe|axe|shovel|hoe)$/.test(name) ? 1 : 0;
}

// Bars and other loose items can rest on the cage or the spike. A walk
// from ground level can't reach them. Reconsider them if they fall.
function abovePillar(p: Vec3): boolean {
  if (p.y <= here().y + 4) return false;
  for (let dy = 1; dy <= 6; dy++) {
    const below = bot.blockAt(p.offset(0, -dy, 0))?.name;
    if (below === "end_stone") return false;
    if (below === "obsidian" || below === "iron_bars" || below === "bedrock") return true;
  }
  return false;
}

// The server sends distant piles only as we approach. A later death on
// the supply run can also leave us without the original coordinates.
async function sweepArena(retryAt: Map<number, number>, before = allOf(itemsNow()), interrupt = () => false): Promise<void> {
  const { pickupCandidates } = await import("../../actions/pickup");
  const danger = () => stopped() || bot.health < 10 || !!breath() || isAnyReflexActive() || interrupt();
  if (danger()) return;
  const until = Date.now() + 45000;
  while (!danger() && Date.now() < until) {
    const carried = allOf(itemsNow());
    const next = pickupCandidates()
      .filter((e) => (retryAt.get(e.id) ?? 0) <= Date.now() && recoveryGround(e.position.floored()) &&
        !abovePillar(e.position.floored()) && !cloud(e.position))
      .sort((a, b) =>
        dropPriority(b.getDroppedItem()!.name, carried) - dropPriority(a.getDroppedItem()!.name, carried) ||
        a.position.distanceTo(here()) - b.position.distanceTo(here())
      )[0];
    if (!next) break;
    const p = next.position.floored();
    const name = next.getDroppedItem()!.name;
    const avoid = () => danger() || cloud(p);
    let last = here().clone();
    let moved = Date.now();
    await goTo(new pf.goals.GoalBlock(p.x, p.y, p.z), {
      timeoutMs: Math.max(1, Math.min(until - Date.now(), 4000 + 400 * here().distanceTo(p))),
      thoughtLonger: true,
      stopWhen: () => {
        if (avoid() || !next.isValid || !next.position.floored().equals(p)) return true;
        if (here().distanceTo(last) >= 1) {
          last = here().clone();
          moved = Date.now();
        }
        return Date.now() - moved > 2000 || Date.now() >= until;
      },
    });
    if (stopped()) return;
    if (avoid()) break;
    // A walk can pick up several stacks. Let the server update the bag
    // and free armour slots before selecting another stack.
    await bot.waitForTicks(5);
    if (danger()) break;
    await wearBestArmor();
    if (!danger() && next.isValid && next.position.floored().equals(p)) {
      retryAt.set(next.id, Date.now() + 30000);
      console.log(`End recovery: still see ${name} at ${p}, trying other drops first.`);
    }
  }
  if (stopped()) return;
  const now = allOf(itemsNow());
  const n = Object.entries(now).reduce((sum, [name, count]) => sum + Math.max(0, count - (before[name] ?? 0)), 0);
  if (n) {
    console.log("End recovery gains:", Object.entries(now).filter(([name, count]) => count > (before[name] ?? 0))
      .map(([name, count]) => `${count - (before[name] ?? 0)} ${name}`).join(", "));
    report("Recovered " + n + " items in the End.");
  }
}

async function recoverOnIsland(retryAt: Map<number, number>): Promise<ActionResult> {
  if (stopped() || !endgame().endShelter || endgame().landingPending) return fail("not_ready", "I need to reach the island first");
  const death = getLastDeath();
  const before = allOf(itemsNow());
  const site = death && /the_end$/.test(death.dimension) ? death : null;
  let visited = false;
  if (recoverable(site) && !breath() && !cloud(site.position) && !abovePillar(site.position.floored())) {
    const p = site.position.floored();
    const reached = await goTo(new pf.goals.GoalNear(p.x, p.y, p.z, 4), {
      timeoutMs: 35000, stopWhen: () => !!breath() || cloud(p),
    });
    if (stopped()) return fail("interrupted", "stopped recovering End gear");
    visited = reached.ok && here().distanceTo(p) <= 8;
    if (visited) await bot.waitForTicks(10);
  }
  if (!stopped() && !breath()) await wearBestArmor();
  if (!stopped()) await sweepArena(retryAt, before);
  if (stopped()) return fail("interrupted", "stopped recovering End gear");
  if (site && getLastDeath()?.at === site.at && !breath() &&
      (!recoverable(site) || (armored() && (visited || here().distanceTo(site.position) <= 12)))) clearLastDeath();
  return ok();
}

export async function recoverEndDrops(): Promise<ActionResult> {
  return islandWalks(() => recoverOnIsland(new Map()));
}

async function dodge(): Promise<void> {
  const cloud = breath();
  if (!cloud) return;
  const spots: Vec3[] = [];
  for (let i = 0; i < 12; i++) {
    const angle = (i * Math.PI) / 6;
    const p = surface(Math.round(here().x + 10 * Math.cos(angle)), Math.round(here().z + 10 * Math.sin(angle)));
    if (p) spots.push(p);
  }
  const distance = (p: Vec3) => p.distanceTo(cloud.position);
  for (const p of spots.sort((a, b) => distance(b) - distance(a)).slice(0, 3)) {
    if (stopped() || !breath()) return;
    if ((await goTo(new pf.goals.GoalBlock(p.x, p.y, p.z), { timeoutMs: 3500 })).ok) break;
  }
  if (!stopped()) await bot.waitForTicks(3);
}

function dragonField(d: Entity, field: string) {
  const key = bot.registry.entitiesByName["ender_dragon"]?.metadataKeys?.indexOf(field) ?? -1;
  return key < 0 ? undefined : d.metadata?.[key];
}

// Java sends the phase separately from position. Landing and taking
// off can put the wings in reach before the head is safe to approach.
const phase = (d: Entity) => Number(dragonField(d, "phase") ?? 0);
const perched = (d: Entity) => [5, 6, 7].includes(phase(d));
const dying = (d: Entity) => phase(d) === 9 || Number(dragonField(d, "health")) === 0;
const headOf = (d: Entity) => d.position.offset(Math.sin(d.yaw) * 6.5, 1, Math.cos(d.yaw) * 6.5);
const launched = () => !bot.entity.onGround && Math.abs(bot.entity.velocity.y) > 0.5;
const healing = () => bot.health < STOP_COLLECTING.dragon.minHealth && bot.food >= STOP_COLLECTING.dragon.minFood;
const retreat = (d: Entity) => d.position.distanceTo(here()) < 13 &&
  (!perched(d) || healing() || d.position.xzDistanceTo(here()) < 4);

class BesideHead extends pf.goals.GoalNearXZ {
  constructor(private head: Vec3, private body: Vec3) {
    super(head.x, head.z, 4);
  }

  override isEnd(p: P3): boolean {
    const feet = new Vec3(p.x + 0.5, p.y, p.z + 0.5);
    return feet.xzDistanceTo(this.body) >= 4.5 && feet.offset(0, 1.62, 0).distanceTo(this.head) < 4.9;
  }
}

async function battle(retryAt: Map<number, number>): Promise<ActionResult> {
  let nextSweep = 0;
  const { eatWhenHungry, eatGoldenApple, eatToHeal } = await import("../../actions/upkeep");
  const { holdPosition } = await import("../../managers/stuckWatch");
  const until = Date.now() + FIGHT_MS;
  let nextVolley = 0;
  let weaponReadyAt = 0;
  let checkedCentre = false;
  let lastDragon = "";
  const unsafe = () => {
    const d = dragon();
    return stopped() || launched() || !!breath() || !!d && retreat(d);
  };
  while (!stopped() && Date.now() < until) {
    holdPosition(5000);
    if (exit()) {
      await noteEndgame({ dragonDefeated: Date.now(), expedition: "return" });
      report("The End fountain is open. The dragon is dead!");
      return ok();
    }
    if (isAnyReflexActive() || (!bot.entity.onGround && !inWater())) {
      await bot.waitForTicks(3);
      continue;
    }
    if (breath()) {
      await dodge();
      continue;
    }
    const boss = dragon();
    if (boss) {
      const status = `phase ${phase(boss)}, health ${dragonField(boss, "health") ?? "unknown"}`;
      if (status !== lastDragon) console.log(`End dragon: ${status} at ${boss.position.floored()}.`);
      lastDragon = status;
      if (dying(boss)) {
        await bot.waitForTicks(3);
        continue;
      }
      if (retreat(boss)) {
        const p = boss.position.clone();
        const connection = bot;
        setHurry(connection, "dragon", true);
        try {
          await goTo(new pf.goals.GoalInvert(new pf.goals.GoalNearXZ(p.x, p.z, 16)), {
            timeoutMs: 3200, stopWhen: () => stopped() || launched() || !!breath() || !boss.isValid || !retreat(boss),
          });
        } finally {
          setHurry(connection, "dragon", false);
        }
        if (!stopped()) await bot.waitForTicks(2);
        continue;
      }
    }
    if (bot.health < 10 && count("golden_apple")) await eatGoldenApple();
    // A cage climb or a launch during takeoff can cost most of our health.
    // Below the regeneration threshold, waiting alone cannot heal us.
    const kit = STOP_COLLECTING.dragon;
    if (bot.health < kit.minHealth && bot.food < kit.minFood) await eatToHeal();
    else if ((bot.food < 18 || bot.health < 16) && (bot.health < 14 || !boss || !perched(boss))) await eatWhenHungry();
    if (unsafe() || isAnyReflexActive()) continue;
    if (healing() && (bot.health < 14 || (boss && perched(boss)) || liveCrystals().length)) {
      await bot.waitForTicks(4);
      continue;
    }
    const radius = Math.hypot(here().x, here().z);
    if (radius <= 9) checkedCentre = true;
    // After seeing the spikes from the centre, resume an interrupted cage
    // approach from here. Loose drops can otherwise pull us back under the dragon.
    const readyForCrystals = () => checkedCentre && Date.now() >= nextVolley && bot.health >= 16 &&
      armored() && count("arrow") > 0 && count("bow") > 0 && liveCrystals().length > 0;
    if (readyForCrystals()) {
      await clearCrystals(Math.min(until, Date.now() + 150000));
      if (!(await descend())) return fail("partial", "I need to descend my cage column");
      nextVolley = Date.now() + 15000;
      continue;
    }
    const opening = () => {
      const d = dragon();
      return checkedCentre && !!d && (perched(d) || phase(d) === 3) && armored() && !liveCrystals().length;
    };
    if (Date.now() >= nextSweep && !opening()) {
      await sweepArena(retryAt, allOf(itemsNow()), () => {
        const d = dragon();
        return unsafe() || opening() || readyForCrystals() || (!!d && d.position.distanceTo(here()) < 14);
      });
      nextSweep = Date.now() + 5000;
      continue;
    }
    // Once all spikes have been checked from the centre, a retreat
    // leaves us close enough to shoot or go straight to the head.
    if (radius > 9 && (!checkedCentre || (radius > 22 && !liveCrystals().length))) {
      const lowPass = boss?.isValid && !perched(boss) && Math.hypot(boss.position.x, boss.position.z) < 12 &&
        Math.abs(boss.position.y - here().y) < 12;
      if (lowPass || healing()) {
        await bot.waitForTicks(5);
        continue;
      }
      const nearby = () => Object.values(bot.entities).filter(e => e.name === "area_effect_cloud" &&
        Math.abs(e.position.y - here().y) <= 4 && Math.hypot(e.position.x, e.position.z) < 18);
      const clouds = nearby();
      if (clouds.length) {
        // Aim for a clear part of the ring, or wait out the breath.
        const spots: Vec3[] = [];
        for (let i = 0; i < 16; i++) {
          const a = i * Math.PI / 8;
          const p = surface(Math.floor(8 * Math.cos(a)), Math.floor(8 * Math.sin(a)));
          if (p && clouds.every(e => e.position.xzDistanceTo(p.offset(0.5, 0, 0.5)) >= breathClearance(e) + 1)) spots.push(p);
        }
        const spot = spots.sort((a, b) => a.distanceTo(here()) - b.distanceTo(here()))[0];
        if (spot) await goTo(new pf.goals.GoalBlock(spot.x, spot.y, spot.z), {
          timeoutMs: 12000, stopWhen: () => unsafe() || cloud(spot),
        });
        if (!stopped()) await bot.waitForTicks(4);
        continue;
      }
      const middle = await goTo(new pf.goals.GoalNearXZ(0, 0, 8), { timeoutMs: 45000, stopWhen: () => unsafe() || nearby().length > 0 });
      if (middle.ok) nextSweep = 0;
      if (!middle.ok && !unsafe() && bot.entity.onGround && !nearby().length && !isAnyReflexActive()) return fail("unreachable", "I couldn't reach the central fountain");
      continue;
    }
    if (!armored()) {
      if (recoverable(getLastDeath())) return fail("partial", "I still need to recover my armour");
      return fail("missing_items", "I have no armour left for the fight");
    }
    if (liveCrystals().length) {
      if (!count("arrow") || !count("bow")) return fail("partial", "I need to look for my bow and arrows again");
      await bot.waitForTicks(5);
      continue;
    }
    const d = dragon();
    if (d && perched(d) && !dying(d)) {
      const canStrike = () => d.isValid && !dying(d) && perched(d) && !unsafe() && !healing() &&
        !isAnyReflexActive() && armored() && !liveCrystals().length;
      // Changing weapons resets attack strength. Charge the first hit
      // while running to the head and keep the same blade for later hits.
      const sword = ["netherite_sword", "diamond_sword", "iron_sword", "diamond_axe", "iron_axe"].find((n) => count(n));
      const cooldown = sword === "iron_axe" ? 1150 : sword === "diamond_axe" ? 1000 : 650;
      if (sword && bot.heldItem?.name !== sword) {
        if (!(await equipItem(sword)).ok || !canStrike()) {
          if (!stopped()) await bot.waitForTicks(2);
          continue;
        }
        weaponReadyAt = Date.now() + cooldown;
      }
      // The head leads the body along the dragon's facing direction when perched.
      const head = headOf(d);
      const range = here().offset(0, 1.62, 0).distanceTo(head);
      if (range < 5 && Date.now() >= weaponReadyAt) {
        if (sword && !unsafeEndAim(bot, head) && (await lookAt(head)).ok && bot.heldItem?.name === sword &&
            canStrike() && here().offset(0, 1.62, 0).distanceTo(headOf(d)) < 5 && !unsafeEndAim(bot, headOf(d))) {
          hitEntityId(d.id + 1);
          console.log("End dragon: swung at the head.");
          weaponReadyAt = Date.now() + cooldown;
        }
      } else if (range >= 5 && Math.hypot(head.x, head.z) < 10 && Math.abs(head.y - here().y) < 7) {
        setHurry(bot, "dragon", true);
        setStepRule("dragonBody", ({ position: p }) => Math.hypot(p.x + 0.5 - d.position.x, p.z + 0.5 - d.position.z) >= 4);
        try {
          // A run around the body can take most of a perch. Let the head
          // or phase change end it. A short walk timeout would check an
          // open step for an obstruction and take out a pickaxe mid-run.
          await goTo(new BesideHead(head, d.position.clone()), {
            timeoutMs: 8000, stopWhen: () => !canStrike() || headOf(d).distanceTo(head) > 1.5 ||
              here().offset(0, 1.62, 0).distanceTo(headOf(d)) < 4.9,
          });
        } finally {
          setStepRule("dragonBody", null);
          setHurry(bot, "dragon", false);
        }
      }
    } else if (d && !dying(d) && d.position.distanceTo(here()) < 55) {
      await fireBow(d, d.position.offset(0, 2, 0), () => !perched(d) && !dying(d) && !unsafe());
    }
    if (!stopped()) await bot.waitForTicks(d && perched(d) ? 1 : 3);
  }
  return fail("partial", "the exit is still closed, I'll continue the fight");
}

export async function fightDragon(): Promise<ActionResult> {
  if (endgame().dragonDefeated) return ok();
  if (!departureEnabled() || stopped()) return fail("refused", "the End expedition isn't active");
  if (endgame().landingPending || !endgame().endShelter) return fail("not_ready", "I need a crossing and shelter first");
  if (!(await descend())) return fail("partial", "I need to get off my cage column");
  const climb = await (await import("./endLanding")).reachSurface();
  if (!climb.ok) return climb;
  return islandWalks(async () => {
    const retryAt = new Map<number, number>();
    // With the kit already on, let battle interrupt loose-item walks for
    // a low dragon instead of walking under its wings after a reconnect.
    if (!armored() || recoverable(getLastDeath())) {
      const drops = await recoverOnIsland(retryAt);
      if (!drops.ok) return drops;
    }
    return battle(retryAt);
  });
}

// Orbs arrive in waves and drift toward players. Stand on solid ground
// beside the fountain even if the nearest orb is over the portal.
async function collectDragonXp(portal: Vec3): Promise<void> {
  const { holdPosition } = await import("../../managers/stuckWatch");
  const start = bot.experience.points;
  const until = Date.now() + 45000;
  const unsafe = () => stopped() || bot.health < 10 || !!breath() || isAnyReflexActive();
  const skipped = new Set<number>();
  const outside = (p: P3) => Math.hypot(p.x, p.z) >= 4;
  let quiet = Date.now();
  let points = start;
  setStepRule("fountain", ({ position }) => outside(position));
  try {
    while (!unsafe() && Date.now() < until) {
      holdPosition(5000);
      if (points !== bot.experience.points) {
        points = bot.experience.points;
        quiet = Date.now();
      }
      const orb = Object.values(bot.entities)
        .filter(e => e.isValid && e.name === "experience_orb" && !skipped.has(e.id) &&
          Math.hypot(e.position.x, e.position.z) < 24 && e.position.y >= portal.y - 2)
        .sort((a, b) => a.position.distanceTo(here()) - b.position.distanceTo(here()))[0];
      if (!orb) {
        if (Date.now() - quiet > 2500) break;
        await bot.waitForTicks(4);
        continue;
      }
      quiet = Date.now();
      const p = orb.position.floored();
      if (orb.position.distanceTo(here()) > 2) {
        await goTo(new pf.goals.GoalNearXZ(p.x, p.z, outside(p) ? 2 : 4), {
          timeoutMs: Math.max(1, Math.min(4500, until - Date.now())),
          stopWhen: () => unsafe() || !orb.isValid || orb.position.distanceTo(here()) < 2,
        });
      }
      // The server collects one orb at a time. Give a moving pile time
      // to reach us, then try another pile if no XP arrives.
      const arrived = Date.now();
      while (!unsafe() && orb.isValid && Date.now() < until &&
          Date.now() - arrived < 2200 && points === bot.experience.points) {
        await bot.waitForTicks(4);
      }
      if (orb.isValid && points === bot.experience.points && orb.position.floored().equals(p)) skipped.add(orb.id);
    }
  } finally {
    setStepRule("fountain", null);
    console.log(`End fountain: XP ${start} to ${bot.experience.points}, level ${bot.experience.level}.`);
  }
}

export async function leaveEnd(): Promise<ActionResult> {
  if (stopped() || !endgame().dragonDefeated) return fail("not_ready", "no confirmed exit from the End");
  if (Math.hypot(here().x, here().z) > 10) {
    const middle = await islandWalks(() => goTo(new pf.goals.GoalNearXZ(0, 0, 6)));
    if (!middle.ok || stopped()) return fail("partial", "I can't reach the fountain");
  }
  const portal = exit();
  if (!portal) return fail("not_found", "the exit portal is not open");
  await islandWalks(async () => {
    await collectDragonXp(portal);
    return ok();
  });
  if (stopped() || !exit()) return fail("interrupted", "stopped at the fountain");
  const step = await throughPortals(() =>
    goTo(new pf.goals.GoalBlock(portal.x, portal.y, portal.z), { timeoutMs: 12000, stopWhen: () => dimensionNow() !== "the_end" }),
  );
  if (!stopped() && here().distanceTo(portal) < 4 && (await lookAt(portal.offset(0.5, 0, 0.5))).ok && !stopped()) {
    setControl("forward", true);
    try {
      for (let i = 0; i < 18 && !stopped(); i++) await new Promise((r) => setTimeout(r, 50));
    } finally {
      setControl("forward", false);
    }
  }
  if (!step.ok && dimensionNow() === "the_end" && here().distanceTo(portal) > 4) return step;
  if (!(await waitForDimension("overworld", 30000))) return fail("partial", "waiting to leave the End");
  return ok();
}
