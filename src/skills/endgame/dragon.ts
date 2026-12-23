// Fight from the main island. Only the fountain opening proves victory,
// including after a disconnect during the death animation.
import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import { bot } from "../../core/body";
import { isCommandCancelled } from "../../core/commandContext";
import { STOP_COLLECTING } from "../../core/limits";
import { diggingOnly, placingOnly, setStepRule, throughPortals } from "../../core/movements";
import { equipItem, goTo, hitEntityId, knownBlock, lookAt, setControl } from "../../core/primitives";
import { fail, ok, type ActionResult } from "../../core/result";
import { report } from "../../core/narrator";
import { wearBestArmor } from "../../actions/armor";
import { clearLastDeath, getLastDeath, gotBack } from "../../actions/recovery";
import { allOf, itemsNow } from "../../core/ownItems";
import { departureEnabled, recoverable } from "./expedition";
import { clearCrystals, descend, fireBow, surface } from "./crystals";
import { count, dimensionNow, endgame, noteEndgame, waitForDimension } from "./state";

const here = () => bot.entity.position;
const stopped = () => isCommandCancelled() || !bot.entity || bot.health <= 0 || dimensionNow() !== "the_end";
const breath = () => bot.nearestEntity((e) => e.name === "area_effect_cloud" && e.position.distanceTo(here()) < 8);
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

async function islandWalks(fn: () => Promise<ActionResult>): Promise<ActionResult> {
  setStepRule("island", ({ position: p }) => {
    const r = Math.hypot(p.x, p.z);
    return p.y > 0 && (r <= 60 || (p.x <= 102 && p.x >= 0 && Math.abs(p.z) <= 3));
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

// Every extra trip through the pile exposes the bot to the dragon.
export function needsEndDrop(name: string, carried: Record<string, number>): boolean {
  if (name === "arrow") return (carried["arrow"] ?? 0) < STOP_COLLECTING.dragon.arrows;
  if (name === "bow" || name === "shield" || name === "water_bucket") return !carried[name];
  if (name === "bread" || name === "golden_carrot") return !carried["bread"] && !carried["golden_carrot"];
  const piece = /^(diamond|netherite)_(helmet|chestplate|leggings|boots|sword|pickaxe)$/.exec(name);
  return !!piece && !carried["diamond_" + piece[2]] && !carried["netherite_" + piece[2]];
}

export async function recoverEndDrops(): Promise<ActionResult> {
  const death = getLastDeath();
  if (!death || !/the_end$/.test(death.dimension)) return ok();
  if (stopped() || !endgame().endShelter || endgame().landingPending) return fail("not_ready", "I need to reach the island first");
  if (!recoverable(death)) {
    clearLastDeath();
    report("I can't safely recover those End drops.");
    return ok();
  }
  const before = allOf(itemsNow());
  if (death.items && !Object.keys(death.items).some((name) => needsEndDrop(name, before))) {
    await wearBestArmor();
    if (stopped() || getLastDeath()?.at !== death.at) return fail("interrupted", "stopped recovering End gear");
    clearLastDeath();
    report("I don't need the remaining drops for the fight.");
    return ok();
  }
  const { collectValuables, valuablesLeft } = await import("../../actions/pickup");
  const p = death.position.floored();
  const wanted = (name: string) => (!death.items || name in death.items) && needsEndDrop(name, allOf(itemsNow()));
  const reached = await goTo(new pf.goals.GoalNear(p.x, p.y, p.z, 4), { timeoutMs: 35000, stopWhen: () => !!breath() });
  if (stopped() || breath() || !reached.ok || here().distanceTo(p) > 8)
    return fail("partial", "I couldn't reach the dropped gear safely");
  await bot.waitForTicks(10);
  await collectValuables(p, 12, wanted);
  if (stopped() || getLastDeath()?.at !== death.at) return fail("interrupted", "stopped recovering End gear");
  await wearBestArmor();
  if (stopped() || getLastDeath()?.at !== death.at) return fail("interrupted", "stopped recovering End gear");
  const recovered = gotBack(death.items ?? {}, before, allOf(itemsNow()));
  const n = Object.values(recovered).reduce((sum, k) => sum + k, 0);
  if (n) report("Recovered " + n + " items in the End.");
  if (Object.keys(valuablesLeft(p, 12, wanted)).length) return fail("partial", "some End drops are still on the ground");
  if (!n) report("I reached the drop site but found no more of my gear there.");
  clearLastDeath();
  return ok();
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

async function battle(): Promise<ActionResult> {
  const { eatWhenHungry, eatGoldenApple } = await import("../../actions/upkeep");
  const { holdPosition } = await import("../../managers/stuckWatch");
  const until = Date.now() + FIGHT_MS;
  let nextVolley = 0;
  let lastHit = 0;
  let lastApproach = 0;
  while (!stopped() && Date.now() < until) {
    holdPosition(5000);
    if (exit()) {
      await noteEndgame({ dragonDefeated: Date.now(), expedition: "return" });
      report("The End fountain is open. The dragon is dead!");
      return ok();
    }
    if (breath()) {
      await dodge();
      continue;
    }
    if (bot.health < 10 && count("golden_apple")) await eatGoldenApple();
    if (bot.food < 18 || bot.health < 16) await eatWhenHungry();
    if (stopped()) break;
    if (bot.health < 10 && bot.food >= 18) {
      await bot.waitForTicks(10);
      continue;
    }
    if (Math.hypot(here().x, here().z) > 9 && Date.now() - lastApproach > 5000) {
      lastApproach = Date.now();
      const middle = await goTo(new pf.goals.GoalNearXZ(0, 0, 6), { timeoutMs: 45000, stopWhen: () => !!breath() });
      if (!middle.ok && !breath()) return fail("unreachable", "I couldn't reach the central fountain");
      continue;
    }
    if (
      Date.now() >= nextVolley &&
      count("arrow") &&
      count("bow") &&
      bot.health >= 16 &&
      bot.nearestEntity((e) => e.name === "end_crystal")
    ) {
      await clearCrystals(Math.min(until, Date.now() + 150000));
      if (!(await descend())) return fail("partial", "I need to descend my cage column");
      nextVolley = Date.now() + 15000;
      continue;
    }
    const d = dragon();
    if (d && d.position.distanceTo(here()) < 12) {
      // The head leads the body along the dragon's facing direction when perched.
      const head = d.position.offset(Math.sin(d.yaw) * 6.5, 1, Math.cos(d.yaw) * 6.5);
      const range = here().offset(0, 1.62, 0).distanceTo(head);
      if (range < 5 && Date.now() - lastHit > 650) {
        const sword = ["netherite_sword", "diamond_sword", "iron_sword", "diamond_axe", "iron_axe"].find((n) => count(n));
        if (sword && (await equipItem(sword)).ok && (await lookAt(head)).ok && d.isValid && !stopped() && !breath()) {
          hitEntityId(d.id + 1);
          lastHit = Date.now();
        }
      } else if (range >= 5 && Math.hypot(head.x, head.z) < 10 && Math.abs(head.y - here().y) < 7) {
        await goTo(new pf.goals.GoalNearXZ(Math.round(head.x), Math.round(head.z), 2), {
          timeoutMs: 1600,
          stopWhen: () => !!breath(),
        });
      }
    } else if (d && d.position.distanceTo(here()) < 60 && !bot.nearestEntity((e) => e.name === "end_crystal")) {
      const lead = Math.min(16, d.position.distanceTo(here()) / 3);
      await fireBow(d, d.position.plus(d.velocity.scaled(lead)).offset(0, 2, 0));
    }
    if (!stopped()) await bot.waitForTicks(3);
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
    const drops = await recoverEndDrops();
    if (!drops.ok) return drops;
    return battle();
  });
}

export async function leaveEnd(): Promise<ActionResult> {
  if (stopped() || !endgame().dragonDefeated) return fail("not_ready", "no confirmed exit from the End");
  if (Math.hypot(here().x, here().z) > 10) {
    const middle = await goTo(new pf.goals.GoalNearXZ(0, 0, 6));
    if (!middle.ok || stopped()) return fail("partial", "I can't reach the fountain");
  }
  const portal = exit();
  if (!portal) return fail("not_found", "the exit portal is not open");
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
