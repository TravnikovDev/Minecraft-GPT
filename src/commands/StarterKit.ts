// Path: src/commands/StarterKit.ts

import { z } from "zod";
import { bot } from "../core/body";
import { useBlock } from "../core/primitives";
import { describeFailure } from "../core/result";
import { craftNow } from "../actions/craftPlanner";
import { gatherWood } from "../actions/gatherWood";
import { goToPosition } from "../actions/movement";
import { pickupNearbyItems } from "../actions/pickup";
import { foodCount, hasPickaxe, hasWeapon } from "../actions/recovery";
import { execute as hunt } from "./Hunting";
import { isCommandCancelled } from "../core/commandContext";
import { tellOwner } from "../managers/ownerDialog";

export const description = `Gets basic gear when the bot has little or nothing: a wooden sword and pickaxe
(gathering wood itself if needed) and some food (sweet berries or hunting nearby animals). It does this on its own
after respawning empty-handed. Example: "Get some basic gear", "Make yourself some tools", "You need food".`;

export const parameters = z.object({});

const MIN_FOOD = 4;

/** Makes a wooden tool, gathering logs first if that's all that is missing. */
async function makeWoodenTool(item: string): Promise<boolean> {
  let result = await craftNow(item, 1);
  if (result.ok) return true;
  const logs = result.missing.find((m) => m.name === "logs");
  if (logs && result.missing.length === 1) {
    await gatherWood(Math.max(logs.count, 2), 64);
    if (isCommandCancelled()) return false;
    result = await craftNow(item, 1);
  }
  return result.ok;
}

/** Harvests ripe sweet berry bushes nearby (right-click), then picks up the berries. */
export async function pickBerries(): Promise<void> {
  const bushId = bot.registry.blocksByName["sweet_berry_bush"]?.id;
  if (bushId === undefined) return;
  const spots = bot.findBlocks({ matching: bushId, maxDistance: 24, count: 6 });
  for (const spot of spots) {
    if (isCommandCancelled() || foodCount() >= MIN_FOOD) return;
    const bush = bot.blockAt(spot);
    const age = Number(bush?.getProperties()?.["age"] ?? 0);
    if (!bush || age < 2) continue; // not ripe
    if (!(await goToPosition(spot.x, spot.y, spot.z, 2))) continue;
    const picked = await useBlock(bush);
    if (!picked.ok) console.log(`Couldn't pick berries: ${describeFailure(picked)}`);
    await pickupNearbyItems(bot, 4);
  }
}

export async function execute(): Promise<void> {
  const needWeapon = !hasWeapon();
  const needPickaxe = !hasPickaxe();
  const needFood = foodCount() < MIN_FOOD;
  if (!needWeapon && !needPickaxe && !needFood) {
    bot.chat("I already have basic gear.");
    return;
  }

  const todo = [needWeapon && "a sword", needPickaxe && "a pickaxe", needFood && "some food"]
    .filter(Boolean)
    .join(", ");
  tellOwner(`Getting basic gear: ${todo}.`);

  // The best it can make from what it owns (bag and chests): diamond, iron,
  // stone; wooden ones (gathering wood if need be) only with nothing better
  if (needWeapon || needPickaxe) await (await import("../skills/gearUp")).gearUp();
  if (isCommandCancelled()) return;
  if (!hasWeapon()) await makeWoodenTool("wooden_sword");
  if (isCommandCancelled()) return;
  if (!hasPickaxe()) await makeWoodenTool("wooden_pickaxe");
  if (isCommandCancelled()) return;

  if (foodCount() < MIN_FOOD) await pickBerries();
  if (isCommandCancelled()) return;
  if (foodCount() < MIN_FOOD) await hunt({ maxDistance: 48, mobType: null, count: 2, upTo: null, walkFar: null });
  if (isCommandCancelled()) return;

  const parts = [
    hasWeapon() ? "a weapon" : "no weapon",
    hasPickaxe() ? "a pickaxe" : "no pickaxe",
    `${foodCount()} food`,
  ];
  tellOwner(`Basic gear done: ${parts.join(", ")}.`);
}
