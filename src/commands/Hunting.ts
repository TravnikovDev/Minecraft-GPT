// Path: src/commands/Hunting.ts
// Hunting like a player: look around first, say what's there, hunt the group
// (leaving a breeding pair of each kind), pick up the drops, report the catch
// and ask whether to go on. The planning lives in actions/hunting.ts.

import { z } from "zod";
import { Bucket, currentTask } from "../core/arbiter";
import type { Entity } from "prismarine-entity";
import { bot } from "../core/body";
import { attackEntity } from "../actions/combat";
import { collectDrops } from "../actions/pickup";
import { isCommandCancelled, reportProgress } from "../core/commandContext";
import { fighting } from "../core/plugins";
import { fail, ok, type ActionResult } from "../core/result";
import { carriedDrops, countList, GAME_ANIMALS, HUNT_DROPS, isGame, knownAnimals, lookForAnimals, planHunt, SIGHT_RANGE } from "../actions/hunting";
import { travelToResult } from "../actions/movement";
import { askOwner, tellOwner } from "../managers/ownerDialog";
import { queueCommand } from "../managers/actionManager";
import { BotCommands } from "./types";

export const description = `When user asks the bot to hunt, the bot looks around (what it can see within 60 blocks;
animals it knows are about but can't see, up to 200 blocks, it walks to first), hunts the common game animals there (cows, pigs, sheep, chickens, rabbits), or only the kind the owner names (never babies or
named pets). It picks up the drops, reports what it got and asks whether to keep hunting.
Only for hunting animals; for food in general use gatherFood (farms first).
Pass count only when the owner says a number ("kill 3 sheep"); "hunt", "go hunting", "hunt some pigs" have no count.
Example: "Go hunting", "Hunt for pigs", "Kill 3 sheep", "Kill the chicken" (count 1).`;

export const parameters = z.object({
  maxDistance: z.number().nullable().describe("How far to look for animals (default 60)."),
  walkFar: z.boolean().nullable().describe("Walk to animals out of sight further off (default true; false: only ones close by)."),
  mobType: z
    .string()
    .nullable()
    .describe("Minecraft ID of the animal to hunt, e.g. sheep, cow, pig, chicken. Null for all common game animals."),
  count: z.number().nullable().describe("How many animals, only when the owner says a number; null otherwise."),
  upTo: z.number().nullable().describe("At most this many (for a food stock); null otherwise."),
});

const KILL_TIMEOUT_MS = 30000;

/** Losing sight of an animal can remove it from the client just like a death. */
async function catchOne(target: Entity): Promise<"taken" | "missed" | "failed"> {
  const connection = bot;
  let dead = false;
  const died = (e: Entity): void => {
    if (e === target) dead = true;
  };
  connection.on("entityDead", died);
  try {
    if (!(await attackEntity(target, false))) return "failed";
    // Let the body disappear and the drops land before looking for them.
    const until = Date.now() + KILL_TIMEOUT_MS;
    while (connection.entities[target.id] === target && !isCommandCancelled() && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (connection.entities[target.id] === target) fighting.stop();
    return dead ? "taken" : "missed";
  } finally {
    connection.off("entityDead", died);
  }
}

/** Item counts in the inventory, to report what the hunt brought in. */
function inventoryCounts(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of bot.inventory.items()) counts.set(item.name, (counts.get(item.name) ?? 0) + item.count);
  return counts;
}

/** The nearest animal it may still take (kind not yet at its limit), alive and in range. */
function nextPrey(take: Map<string, number>, taken: Map<string, number>, mobType: string | null, maxDistance: number, explicit: boolean): Entity | null {
  const wantedKinds = new Set([...take.keys()].filter((name) => (taken.get(name) ?? 0) < take.get(name)!));
  if (wantedKinds.size === 0) return null;
  const preyIds = new Set(lookForAnimals(explicit).filter((p) => wantedKinds.has(p.name) && isGame(p, mobType) && p.distance <= maxDistance).map((p) => p.id));
  return bot.nearestEntity((e) => preyIds.has(e.id));
}

export async function execute(args: any): Promise<void> {
  await huntAnimals(args);
}

/** The plan needs to know whether it saw any animals and whether it caught one. */
export async function huntAnimals(args: unknown): Promise<ActionResult> {
  console.log(`Executing Hunting with args:`, args);
  // (callers from before `upTo` leave it out: none)
  const parsed = parameters.safeParse({ upTo: null, ...(args as object) });
  if (!parsed.success) {
    console.error(`Invalid parameters for Hunting.`);
    return fail("error", "invalid hunt parameters");
  }
  const maxDistance = Math.min(parsed.data.maxDistance ?? SIGHT_RANGE, SIGHT_RANGE);
  const mobType = parsed.data.mobType ?? null;
  const count = parsed.data.count ?? null;
  const explicit = currentTask()?.name === BotCommands.Hunting && currentTask()?.bucket === Bucket.Owner;
  const what = mobType ? mobType.replace(/_/g, " ") : "animals"; // owner: never "game"

  // The animals are up on the ground: up there by its mine's stairs first
  const { downInMyMine, upFromTheMine } = await import("../skills/mine");
  await upFromTheMine();
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (downInMyMine(bot.entity.position)) {
    tellOwner("I can't get up out of my mine to hunt.");
    return fail("unreachable", "I couldn't get up out of my mine to hunt");
  }

  // 1. Look around and say what's there. None to take in sight, but the
  // server says some are about (up to 200 blocks): walk there until they are
  let found = lookForAnimals(explicit).filter((p) => p.distance <= maxDistance);
  const upTo = parsed.data.upTo ?? null;
  let plan = planHunt(found, mobType, count, upTo);
  if (plan.total === 0 && parsed.data.walkFar !== false) {
    const inView = new Set(found.map((p) => p.id));
    const far = knownAnimals(undefined, explicit).find((p) => isGame(p, mobType) && !inView.has(p.id));
    if (far) {
      tellOwner(`No ${what} to take in sight; there's ${far.name.replace(/_/g, " ")} about ${Math.round(far.distance)} blocks away, going there.`);
      // Leaving by the front can take a distant animal out of server range.
      // Try one leg back towards it, then require a fresh sighting.
      let last: Entity["position"] | undefined;
      let distance = far.distance;
      const arrived = await travelToResult(() => {
        const e = bot.entities[far.id];
        if (!bot.entity) return null;
        if (e?.name === far.name) {
          last = e.position.clone();
          distance = bot.entity.position.distanceTo(last);
          return last;
        }
        if (e || !last || distance <= SIGHT_RANGE || bot.entity.position.distanceTo(last) <= distance) return null;
        const { x, z } = last;
        last = undefined;
        console.log(`Hunt: lost sight of the ${far.name} while moving away, trying one leg towards its last position.`);
        return { x, y: null, z };
      }, { range: 6 });
      if (isCommandCancelled()) return fail("aborted", "stopped");
      if (!arrived.ok) console.log(`Couldn't get to the ${far.name}: ${arrived.ok ? "" : arrived.detail}.`);
      found = lookForAnimals(explicit).filter((p) => p.distance <= maxDistance);
      plan = planHunt(found, mobType, count, upTo);
    }
  }
  if (plan.seen.size === 0) {
    tellOwner(`I don't see any ${what} around here.`);
    return fail("not_found", `no ${what} to take in sight`);
  }
  tellOwner(`I see ${countList(plan.seen)}. Hunting ${plan.total < [...plan.take.values()].reduce((a, b) => a + b, 0) ? plan.total : countList(plan.take)}.`);
  console.log(`Hunt plan: ${JSON.stringify([...plan.take])}, total ${plan.total}.`);

  // 2. Hunt the group, nearest first, picking up drops after each
  const before = inventoryCounts();
  const dropsBefore = carriedDrops();
  const taken = new Map<string, number>();
  let killed = 0;
  let misses = 0;
  while (killed < plan.total && misses < 3) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    const prey = nextPrey(plan.take, taken, mobType, maxDistance, explicit);
    if (!prey?.name) break; // the rest ran off or out of sight
    console.log(`Hunting ${prey.name} (${killed + 1}/${plan.total}).`);
    const result = await catchOne(prey);
    if (result === "failed") break;
    if (result === "taken") {
      killed++;
      reportProgress(killed); // cut off now, it hunts only what's left
      misses = 0;
      taken.set(prey.name, (taken.get(prey.name) ?? 0) + 1);
      await collectDrops(8); // all of this kill's drops before the next animal
    } else {
      misses++;
    }
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");

  // A drop can land outside the first search or only become reachable
  // after it settles. Make the same visible sweep as between tasks.
  if (killed > 0 && carriedDrops() <= dropsBefore) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    if (isCommandCancelled()) return fail("aborted", "stopped");
    await collectDrops(16, { onlyVisible: true, leave: (e) => !HUNT_DROPS.test(e.getDroppedItem?.()?.name ?? "") });
    if (isCommandCancelled()) return fail("aborted", "stopped");
  }

  // 3. Report the catch, then ask whether to go on if there's more to take
  const after = inventoryCounts();
  const gained = new Map<string, number>();
  // The pickup sweep can also bring back loose blocks. An animal named
  // outside the usual game animals can have drops of its own.
  const usual = !mobType || GAME_ANIMALS.has(mobType);
  for (const [name, n] of after) {
    if (usual && !HUNT_DROPS.test(name)) continue;
    const added = n - (before.get(name) ?? 0);
    if (added > 0) gained.set(name, added);
  }
  const catchReport =
    killed === 0
      ? `I couldn't catch any ${what}.`
      : `Hunted ${countList(taken)}${gained.size > 0 ? `, got ${countList(gained)}` : ""}.`;

  const more = planHunt(lookForAnimals(explicit), mobType, null);
  // Only the owner's own hunt asks to go on; its own errands (food, wool) just report
  const forOwner = currentTask()?.bucket === Bucket.Owner;
  if (more.total > 0 && forOwner) {
    askOwner(`${catchReport} I still see ${countList(more.take)} to hunt. Keep hunting?`, async () => {
      queueCommand({
        id: crypto.randomUUID(),
        command: BotCommands.Hunting,
        priority: 3,
        retryCount: 0,
        args: { maxDistance, mobType, count: null, upTo: null, walkFar: parsed.data.walkFar ?? null },
      });
    });
  } else if (more.total > 0) {
    tellOwner(catchReport);
  } else {
    tellOwner(`${catchReport} That's all the ${what} I can take around here.`);
  }
  // Owner: after hunting, check the leather and make leather armour (here
  // when a table is close; otherwise at home)
  if (gained.has("leather")) {
    const { makeLeatherArmor } = await import("../skills/leatherArmor");
    await makeLeatherArmor(true);
  }
  return killed > 0 ? ok() : fail("out_of_reach", `I saw ${what} but couldn't catch any`);
}
