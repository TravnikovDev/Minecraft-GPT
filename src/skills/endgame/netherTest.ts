// Path: src/skills/endgame/netherTest.ts
// Its first time through its portal: once, on its own, with its good gear
// left at home (what's lost in the Nether is gone) and only cheap things
// along, a stone pickaxe and sword and a piece of gold: in, the safe spot
// round its portal there, and straight back; then its gear on again.

import { bot } from "../../core/body";
import { catalog } from "../../core/catalog";
import { isCommandCancelled } from "../../core/commandContext";
import { report } from "../../core/narrator";
import { equipItem, unequipSlot, type EquipSlot } from "../../core/primitives";
import { describeFailure, fail, ok, type ActionResult } from "../../core/result";
import { CLIMB, fromMyChests, keepSome, leaveTheRest, takeGearBack } from "../tripGear";
import { count, dimensionNow, endgame, goToDimension, noteEndgame } from "./state";

// Blocks it takes for its base there (skills/endgame/portalSite)
const BLOCKS = 256;
// Food it takes along
const FOOD = 16;
const ARMOUR: EquipSlot[] = ["head", "torso", "legs", "feet"];
// Piglins leave alone one who wears gold: one piece of it, the first it can have
const GOLD: [string, EquipSlot][] = [["golden_helmet", "head"], ["golden_boots", "feet"]];
// To dig its safe spot there and to hit back with
const TOOLS = ["stone_pickaxe", "stone_sword"];

/** True while its first trip through its portal is still to be made. */
// (a portal known on the far side means it has been through, too)
export const netherTestDue = (): boolean => Boolean(endgame().overworldPortal) && !endgame().netherVisited && !endgame().netherPortal && dimensionNow() === "overworld";

/** Its piece of gold, its stone tools and its base's doors: from its chests, else made. */
async function getCheapKit(): Promise<ActionResult> {
  const { acquire } = await import("../acquire");
  const { liveWorld } = await import("../world");
  const gold = (): boolean => count(...GOLD.map(([piece]) => piece)) > 0;
  for (const [piece] of GOLD) if (!gold()) await fromMyChests(piece, 1);
  for (const [piece] of GOLD) if (!gold() && !isCommandCancelled()) await acquire(piece, 1, liveWorld);
  for (const tool of TOOLS) {
    if (count(tool) === 0) await fromMyChests(tool, 1);
    if (count(tool) === 0 && !isCommandCancelled()) await acquire(tool, 1, liveWorld);
  }
  const { DOORS, packDoors } = await import("./portalSite");
  const doors = await packDoors(DOORS);
  if (isCommandCancelled()) return fail("aborted", "stopped");
  const missing = [...(doors < DOORS ? [`${DOORS - doors} doors`] : []), ...(gold() ? [] : ["a piece of gold armour"]), ...TOOLS.filter((t) => count(t) === 0).map((t) => `a ${t.replace(/_/g, " ")}`)];
  return missing.length === 0 ? ok() : fail("missing_items", `I'm short of ${missing.join(", ")} to take into the Nether`);
}

/** In without its good gear, the safe spot there, and back: until it has been through once. */
export async function netherTestTrip(): Promise<ActionResult> {
  const { asNetherTrip } = await import("./netherTrip");
  return asNetherTrip(visit);
}

async function visit(): Promise<ActionResult> {
  report("I'm trying my Nether portal: in without my good gear, a safe spot round my portal there, and straight back.");
  const { comeHome } = await import("../choreTurns");
  const home = await comeHome();
  if (!home.ok) return home;
  // What it takes: gold and stone tools, flint and steel (to light the way home again), blocks and some food
  const kit = await getCheapKit();
  if (!kit.ok) return kit;
  if (count("flint_and_steel") === 0) await fromMyChests("flint_and_steel", 1);
  if (count(...CLIMB) < BLOCKS) await fromMyChests("cobblestone", BLOCKS - count(...CLIMB));
  if (isCommandCancelled()) return fail("aborted", "stopped");
  for (const slot of ARMOUR) await unequipSlot(slot);
  const [goldPiece, goldSlot] = GOLD.find(([piece]) => count(piece) > 0)!;
  const keep = new Map<string, number>([["flint_and_steel", 1], [goldPiece, 1], ...TOOLS.map((t): [string, number] => [t, 1])]);
  keepSome(keep, CLIMB, BLOCKS);
  for (const i of bot.inventory.items()) if (i.name.endsWith("_door") && i.name !== "iron_door") keep.set(i.name, (keep.get(i.name) ?? 0) + i.count);
  keepSome(keep, [...new Set(bot.inventory.items().map((i) => i.name))].filter((n) => catalog().isFood(n)), FOOD);
  const left = await leaveTheRest(keep);
  if (!left.ok) return left;
  const worn = await equipItem(goldPiece, goldSlot);
  if (!worn.ok) return worn;
  console.log(`Nether test: taking ${bot.inventory.items().map((i) => `${i.count} ${i.name}`).join(", ")}; wearing ${goldPiece}.`);
  const went = await goToDimension("the_nether");
  // (noted here: the watch on portals sees it only while it still stands in one)
  if (went.ok) await noteEndgame({ netherVisited: endgame().netherVisited ?? Date.now() });
  let safe: ActionResult | null = null;
  if (went.ok) safe = await (await import("./portalSite")).secureNetherSide();
  const back = dimensionNow() === "the_nether" ? await goToDimension("overworld") : ok();
  const gear = dimensionNow() === "overworld" ? await takeGearBack() : false;
  const { wearBestArmor } = await import("../../actions/armor");
  if (gear) await wearBestArmor();
  report(
    !went.ok
      ? `My portal didn't take me to the Nether: ${describeFailure(went)}.`
      : back.ok
        ? `I've been to the Nether and back. ${safe?.ok ? "My portal there has a floor and walls round it now." : `The safe spot there isn't finished: ${safe ? describeFailure(safe) : "no time"}.`}${gear ? "" : " My gear is still in my chests."}`
        : `I'm still in the Nether: ${describeFailure(back)}.`
  );
  if (!went.ok) return went;
  return back;
}
