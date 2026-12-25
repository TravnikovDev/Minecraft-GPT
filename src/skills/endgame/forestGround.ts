// The sleeve and its bridge are for travel. A lure starts on the forest floor.
import { Vec3 } from "vec3";
import { breathe } from "../../core/chunks";
import { biomeAt } from "../../core/oreBiomes";
import { knownBlock } from "../../core/primitives";
import { isOwnBlock } from "../../core/scaffold";
import { platformPlan, platformStep, type ForestStairs, type Platform } from "./forestPlatform";
import type { Stretch } from "./netherTunnels";

const directions = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];
const column = (p: Vec3) => p.x + "," + p.z;
export const warped = (p: Vec3) => biomeAt(p)?.replace(/^minecraft:/, "") === "warped_forest";
const soil = /^(warped_nylium|netherrack|soul_soil|blackstone|basalt|gravel)$/;

function natural(p: Vec3) {
  const below = p.offset(0, -1, 0);
  const b = knownBlock(below);
  return !!b && soil.test(b.name) && !isOwnBlock(below, b.name) && warped(p);
}

// Start at every edge, including the corners. Each step must work in
// reverse too. Three clear blocks let the enderman follow the same route.
export async function forestPatrol(plan: Platform, survey = false) {
  const { unsafeNetherStep } = await import("./netherTrip");
  const { center, deck } = plan;
  const built = new Set(plan.rows.flat().map(column));
  const radius = (p: Vec3) => Math.max(Math.abs(p.x - center.x), Math.abs(p.z - center.z));
  const exits = plan.access.length ? plan.steps.at(-1)! : deck.filter(p => radius(p) === plan.radius);
  const queue = exits.filter(p => survey || platformStep(p)).map(p => ({ p, steps: 0 }));
  const seen = new Set<string>();
  const terrain: Vec3[] = [];
  const lookouts: Vec3[][] = Array.from({ length: 8 }, () => []);
  for (let i = 0; i < queue.length; i++) {
    if (i % 64 === 0) await breathe();
    const { p, steps } = queue[i]!;
    if (steps >= 15) continue;
    for (const d of directions) {
      const next = p.plus(d);
      if (built.has(column(next))) continue;
      for (const dy of [0, 1, -1]) {
        const q = next.offset(0, dy, 0);
        const key = q.toString();
        if (seen.has(key)) continue;
        seen.add(key);
        if (!natural(q) || !platformStep(q)) continue;
        const high = knownBlock(q.offset(0, 2, 0));
        if (high?.boundingBox !== "empty" || /fire|lava|vines/.test(high.name) || unsafeNetherStep(q)) continue;
        terrain.push(q);
        queue.push({ p: q, steps: steps + 1 });
        if (steps + 1 >= 5 && radius(q) >= plan.radius + 5 && radius(q) <= plan.radius + 15) {
          const sector = Math.round(Math.atan2(q.z - center.z, q.x - center.x) * 4 / Math.PI);
          lookouts[(sector + 8) % 8]!.push(q);
          if (survey && lookouts.filter(group => group.length).length >= 3) return { terrain, lookouts: lookouts.filter(group => group.length) };
        }
        break;
      }
    }
  }
  return { terrain, lookouts: lookouts.filter(group => group.length) };
}

// Search downhill from the three free edges. Score real footing and
// reachable patrols before committing any stone to the descent.
export async function forestStairs(bridge: Stretch, stopped: () => boolean): Promise<ForestStairs | null> {
  const top = platformPlan(bridge);
  const { center, dir, side, radius } = top;
  const { unsafeNetherStep } = await import("./netherTrip");
  const choices: { stairs: Stretch; score: number }[] = [];
  const replaceable = /^(air|cave_air|netherrack|warped_nylium|warped_wart_block|warped_stem|warped_roots|nether_sprouts|warped_fungus|twisting_vines|twisting_vines_plant|shroomlight|blackstone|basalt|soul_soil|nether_gold_ore|nether_quartz_ore)$/;
  // A ledge beside the approach can be just below the rim. Check
  // both sides of the bridge before looking for a lower shelter.
  const occupied = new Set(top.rows.flat().map(column));
  for (const out of [dir, side, side.scaled(-1), dir.scaled(-1)]) {
    const across = new Vec3(-out.z, 0, out.x);
    for (const w of [0, -2, 2, -4, 4, -6, 6, -7, -5, -3, -1, 1, 3, 5]) {
      // A wider deck can extend past the saved rim. Start the first
      // lower tread beyond that stone without cutting away the lip.
      let edge = center.plus(out.scaled(radius + 1)).plus(across.scaled(w));
      let levelSteps = 0;
      while (levelSteps < 4 && [edge, edge.plus(across)].every(p =>
        !occupied.has(column(p)) && platformStep(p) && /^(cobbled_deepslate|cobblestone|blackstone|basalt|polished_blackstone)$/.test(
          knownBlock(p.offset(0, -1, 0))?.name ?? ""))) {
        levelSteps++;
        edge = edge.plus(out);
      }
      const from = edge.offset(0, -1, 0);
      if ([from, from.plus(across)].some(p => occupied.has(column(p)))) continue;
      await breathe();
      for (let length = 1; length <= 6; length++) {
        if (stopped()) return null;
        const at = from.plus(out.scaled(length - 1)).offset(0, 1 - length, 0);
        if ([at, at.plus(across)].some(p => unsafeNetherStep(p) || [-1, 0, 1, 2, 3].some(y =>
          !replaceable.test(knownBlock(p.offset(0, y, 0))?.name ?? "")))) break;
        const stairs = { from, dir: out, side: across, length, down: 1, short: true, levelSteps };
        const plan = platformPlan(bridge, stairs);
        if ((await forestPatrol(plan, true)).lookouts.length) return stairs;
      }
    }
  }
  for (const out of [dir, side, side.scaled(-1)]) {
    const across = new Vec3(-out.z, 0, out.x);
    for (const w of [0, -2, 2, -4, 4]) {
      const from = center.plus(out.scaled(radius + 1)).plus(across.scaled(w)).offset(0, -1, 0);
      let cost = 0;
      for (let length = 1; length <= 64; length++) {
        if (stopped()) return null;
        if (length % 4 === 1) await breathe();
        const at = from.plus(out.scaled(length - 1)).offset(0, 1 - length, 0);
        const row = [at, at.plus(across)];
        if (row.some(p => unsafeNetherStep(p) || [-1, 0, 1, 2, 3].some(y =>
          !replaceable.test(knownBlock(p.offset(0, y, 0))?.name ?? "")))) break;
        cost += 2 + row.filter(p => knownBlock(p)?.boundingBox === "block").length * 4;
        const middle = at.plus(out.scaled(radius + 1));
        if (!warped(middle) || ![0, 3, -3].some(i => natural(middle.plus(across.scaled(i))))) continue;
        const stairs = { from, dir: out, side: across, length, down: 1 };
        const { deck } = platformPlan(bridge, stairs);
        let ground = 0, dig = 0;
        for (const p of deck) {
          if (natural(p)) ground++;
          for (const h of [0, 1, 2]) if (knownBlock(p.offset(0, h, 0))?.boundingBox === "block") dig++;
        }
        if (ground >= 12) choices.push({ stairs, score: ground - cost - dig * 2 });
      }
    }
  }
  let best: Stretch | null = null, score = -Infinity;
  for (const choice of choices.sort((a, b) => b.score - a.score)) {
    if (choice.score + 60 <= score || stopped()) break;
    await breathe();
    const plan = platformPlan(bridge, choice.stairs);
    if (plan.deck.some(p => unsafeNetherStep(p) || [-1, 0, 1, 2].some(y =>
      !replaceable.test(knownBlock(p.offset(0, y, 0))?.name ?? "")))) continue;
    const patrol = await forestPatrol(plan, true);
    const exits = patrol.lookouts.length;
    if (exits && choice.score + 20 * exits > score) {
      best = choice.stairs;
      score = choice.score + 20 * exits;
    }
  }
  return best;
}
