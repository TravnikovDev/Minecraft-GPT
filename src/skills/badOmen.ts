// Path: src/skills/badOmen.ts
// Bad Omen: it comes with killing a patrol's captain (which it only ever hits
// back, see actions/combat), and starts a raid on the next village it comes
// to. Milk takes it away: between two jobs it milks a cow close by and drinks
// that. With no cow near it waits for one: away from villages it does no
// harm, so it's worth no search.

import type { Entity } from "prismarine-entity";
import pf from "mineflayer-pathfinder";
import { bot } from "../core/body";
import { Bucket, type TaskSpec } from "../core/arbiter";
import { isCommandCancelled } from "../core/commandContext";
import { report } from "../core/narrator";
import { isUpTop, overGround } from "../core/overGround";
import { carried, consumeItem, equipItem, goTo, lookAt, useEntity } from "../core/primitives";
import { describeFailure } from "../core/result";
import { storedNear } from "../actions/storage";
import { note } from "../planner/diary";

const MILKED = /^(cow|mooshroom)$/;
// Where an animal's data says it's a baby
const BABY = 16;
const COW_RANGE = 64;
const TRIES = 3;
const MILK_MS = 2_000;
// After a try, the next starts this long after
const AGAIN_MS = 5 * 60_000;
let notBefore = 0;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** True while it has Bad Omen. */
export function hasBadOmen(): boolean {
  const id = (bot.registry.effectsByName as Record<string, { id: number } | undefined> | undefined)?.["BadOmen"]?.id;
  return id !== undefined && (bot.entity?.effects as unknown as Record<number, unknown> | undefined)?.[id] !== undefined;
}

/** The nearest grown cow up on the ground close by, or null. */
function nearestCow(): Entity | null {
  const far = (e: Entity): number => e.position.distanceTo(bot.entity.position);
  return (
    Object.values(bot.entities)
      .filter((e) => MILKED.test(e.name ?? "") && (e.metadata as unknown[] | undefined)?.[BABY] !== true && far(e) <= COW_RANGE && isUpTop(e.position.floored()))
      .sort((a, b) => far(a) - far(b))[0] ?? null
  );
}

/** Milks a cow close by. True with the milk in its bag. */
async function milkCow(): Promise<boolean> {
  for (let n = 0; n < TRIES && !isCommandCancelled(); n++) {
    const cow = nearestCow();
    if (!cow) return false;
    const there = await overGround(() => goTo(new pf.goals.GoalFollow(cow, 2)));
    if (!there.ok) {
      console.log(`Bad Omen: no way to the cow at ${cow.position.floored()}: ${describeFailure(there)}.`);
      return false;
    }
    if (!(await equipItem("bucket", "hand")).ok) return false;
    await lookAt(cow.position.offset(0, 1, 0));
    await useEntity(cow);
    for (const until = Date.now() + MILK_MS; carried("milk_bucket") === 0 && Date.now() < until; ) await sleep(100);
    if (carried("milk_bucket") > 0) return true;
  }
  return false;
}

/** The job against Bad Omen, when it has it and milk is to be had; else null. */
export function milkTask(): TaskSpec | null {
  if (Date.now() < notBefore || !bot.entity || !hasBadOmen()) return null;
  // (its buckets wait in its chests: it takes one out for the milk)
  const toMilk = (carried("bucket") > 0 || storedNear("bucket") > 0) && isUpTop(bot.entity.position.offset(0, 0.5, 0).floored()) && nearestCow() !== null;
  if (carried("milk_bucket") === 0 && !toMilk) return null;
  return {
    name: "drinking milk against Bad Omen",
    bucket: Bucket.Self,
    run: async () => {
      if (!hasBadOmen()) return;
      notBefore = Date.now() + AGAIN_MS;
      if (carried("milk_bucket") === 0 && carried("bucket") === 0) {
        // Fetching a bucket underground can put the cow outside tracking range.
        const start = bot.entity.position.floored();
        await (await import("./tripGear")).fromMyChests("bucket", 1);
        if (isCommandCancelled() || !hasBadOmen()) return;
        if (carried("bucket") > 0 && !nearestCow()) {
          await goTo(new pf.goals.GoalNear(start.x, start.y, start.z, 1));
        }
      }
      if (isCommandCancelled() || !hasBadOmen()) return;
      if (carried("milk_bucket") === 0 && (carried("bucket") === 0 || !(await milkCow()))) {
        if (!isCommandCancelled() && hasBadOmen()) await note("I couldn't get milk. I still have Bad Omen.");
        return;
      }
      if (isCommandCancelled() || !hasBadOmen()) return;
      const drunk = await consumeItem("milk_bucket");
      if (!drunk.ok) {
        console.log(`Bad Omen: couldn't drink the milk: ${describeFailure(drunk)}.`);
        if (!isCommandCancelled() && hasBadOmen()) await note("I still have Bad Omen after trying to drink milk.");
        return;
      }
      for (const until = Date.now() + MILK_MS; hasBadOmen() && Date.now() < until; ) await sleep(100);
      if (isCommandCancelled()) return;
      if (hasBadOmen()) return note("I drank milk but still have Bad Omen.");
      await note("I drank milk and cleared Bad Omen.");
      report("I drank some milk: my Bad Omen is gone, so no raid when I come to a village.");
    },
  };
}
