// Path: src/commands/RecoverItems.ts

import { autoWearArmor, wornArmor } from "../actions/armor";
import { keepNear, NEAR_TRIP } from "../actions/goToKnown";
import { currentSignal } from "../core/commandContext";
import { waitForLand } from "../core/chunks";
import { lootWorth } from "../core/lootWorth";
import { allOf, itemsNow } from "../core/ownItems";
import { z } from "zod";
import { Vec3 } from "vec3";
import { FLOOR_FILLERS, tunnelTo } from "../actions/digging";
import { bot } from "../core/body";
import { goToPosition, LONG_TRIP_BLOCKS, travelTo } from "../actions/movement";
import { collectValuables, pickupNearbyItems, valuablesLeft } from "../actions/pickup";
import { aging, byMonument, clearLastDeath, getLastDeath, gotBack, keepForTheRest, type DeathRecord } from "../actions/recovery";
import { isCommandCancelled } from "../core/commandContext";
import { tellOwner } from "../managers/ownerDialog";

export const description = `Goes back to where the bot last died and picks up its dropped items (they disappear
5 minutes after death). The bot also does this on its own after respawning.
Example: "Go get your stuff back", "Recover your items", "Get your things from where you died".`;

export const parameters = z.object({});

/** A cell as the under-water check sees it (null: not loaded). */
export type WetCell = { water: boolean; solid: boolean } | null;

/**
 * True when the spot is under water with no air close over it: its feet
 * and head cells are water, and up the column there's water then something
 * solid (a ceiling) before any air. Pure over `look`.
 */
export function drownedUnderCeiling(look: (dy: number) => WetCell): boolean {
  if (!look(0)?.water || !look(1)?.water) return false;
  for (let dy = 2; dy <= 12; dy++) {
    const c = look(dy);
    if (!c) return false;
    if (c.solid) return true;
    if (!c.water) return false; // air above: it can come up for breath
  }
  return true;
}

// Within this of where it died: it got there
const THERE = 6;

/** A pickaxe to dig with: a stone one if it can, a wooden one from its planks otherwise. */
async function pickaxeToDig(): Promise<void> {
  const { toolTier } = await import("../skills/capabilities");
  if (toolTier("pickaxe") >= 0) return;
  const { acquire } = await import("../skills/acquire");
  const { liveWorld } = await import("../skills/world");
  const made = (await acquire("stone_pickaxe", 1, liveWorld)).ok || (await acquire("wooden_pickaxe", 1, liveWorld)).ok;
  console.log(made ? "Recovery: made a pickaxe to dig down to my things." : "Recovery: no pickaxe to dig with.");
}

const total = (items: Record<string, number>): number => Object.values(items).reduce((n, k) => n + k, 0);
const listed = (items: Record<string, number>): string => Object.entries(items).map(([name, n]) => `${n} ${name.replace(/_/g, " ")}`).join(", ");
/** What it lost there (all of it, when that isn't known). */
const lostIn = (death: DeathRecord) => (name: string): boolean => !death.items || name in death.items;
// How far from where it died its things can lie
const SCATTERED = 12;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function execute(): Promise<void> {
  const death = getLastDeath();
  if (!death) {
    bot.chat("I don't have anything to recover.");
    return;
  }
  const p = death.position;
  const where = `${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)}`;
  if (/the_end$/.test(death.dimension)) {
    const { dimensionNow } = await import("../skills/endgame/state");
    if (dimensionNow() === "the_end") {
      const result = await (await import("../skills/endgame/dragon")).recoverEndDrops();
      if (!result.ok) tellOwner(result.detail ?? "I couldn't reach the drops.");
    } else tellOwner("I'll check the End drops on my next expedition.");
    return;
  }
  if (death.burned) {
    tellOwner(`I died in lava at ${where}: everything I had there burned, so there's nothing to go back for.`);
    clearLastDeath();
    return;
  }
  if (byMonument(death)) {
    tellOwner(`My things are at ${where}, by an ocean monument: I don't go near its guardians.`);
    return;
  }
  // The land round it first: just back from a death far off, none of it is
  // loaded, and it would find no way to its chests and set off with nothing
  const signal = currentSignal();
  if (!(await waitForLand(undefined, () => signal?.aborted === true))) {
    if (isCommandCancelled()) return;
    console.log("Recovery: the land round me isn't all loaded yet.");
  }
  // What gear it can get on the way out, the way through a portal included
  await gearForTheWayBack(death);
  if (isCommandCancelled()) return;
  // Died in another dimension (Phase 9): the Nether is back through its
  // portal. End drops use the expedition route above.
  const { dimensionNow } = await import("../skills/endgame/state");
  const diedIn = death.dimension.replace(/^minecraft:/, "");
  if (diedIn !== dimensionNow()) {
    if (diedIn === "the_nether") {
      // Never a walk back without its packing for there (gold, golden
      // apples): its next trip there picks up what lies where it works
      tellOwner(`I died in the Nether at ${where}; my next trip there picks up what I left, then I heal at home before trying again.`);
      await (await import("../skills/endgame/state")).noteEndgame({ netherDropped: { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) } });
      clearLastDeath();
      return;
    }
  }
  // Always back for them, whatever the time, the water or the distance:
  // what it carried is hours of work (items on the ground only age while
  // their chunk is loaded, so far off they wait for it)
  const distance = Math.round(bot.entity.position.distanceTo(p));
  tellOwner(`I died at ${where}. Going back for my things (${distance} blocks).`);
  // What it took along isn't what it gets back
  const before = allOf(itemsNow());
  for (let attempt = 1; attempt <= RECOVERY_TRIES; attempt++) {
    if (isCommandCancelled()) return;
    if (await goBackOnce(death)) break;
    if (attempt < RECOVERY_TRIES) tellOwner(`Couldn't get to my things at ${where} yet; trying again (${attempt + 1} of ${RECOVERY_TRIES}).`);
  }
  if (isCommandCancelled()) return;
  await finishRecovery(death, where, before);
}

/**
 * Its gear for the way back, as far as there's time for it: what its chests
 * near by hold always (a sword, a pickaxe, armour, food), and what it makes
 * from what it owns only while its things aren't ageing (far off, in land
 * that isn't loaded). It always goes after that, with whatever it has: what
 * it dropped is gone 5 minutes after, and waiting for full gear lost it all.
 */
async function gearForTheWayBack(death: DeathRecord): Promise<void> {
  // The armour on its stands at home first: it went back without it, by
  // night, and died twice more on the way
  const { betterOnStands, takeFromStands } = await import("../skills/armorStands");
  const better = betterOnStands();
  if (better.length > 0 && (await takeFromStands(better)).length > 0) await autoWearArmor();
  if (isCommandCancelled()) return;
  await armFromChests();
  if (isCommandCancelled()) return;
  if (aging(death)) {
    console.log("Recovery: my things are ageing where they lie; going with what I have.");
    return;
  }
  // Still no pickaxe or sword: the best it can make from what it owns
  // (diamond, iron, stone), never a wooden one while it owns better
  await (await import("../skills/gearUp")).gearUp();
  if (isCommandCancelled()) return;
  await makeArmor(death);
  if (isCommandCancelled()) return;
  await spareKit();
}

const PIECES = ["helmet", "chestplate", "leggings", "boots"];
/** The kinds of armour among these. */
const kindsIn = (names: string[]): string[] => PIECES.filter((kind) => names.some((name) => name.endsWith(`_${kind}`)));

/** The armour it had and lacks now, made of what's in its chests. */
async function makeArmor(death: DeathRecord): Promise<void> {
  await autoWearArmor();
  const { acquire } = await import("../skills/acquire");
  const { liveWorld, SOURCES } = await import("../skills/world");
  const fromChests = { ...liveWorld, sources: SOURCES.filter((s) => s.name === "taking from my chests") };
  for (const kind of kindsIn(Object.keys(death.items ?? {}))) {
    if (kindsIn(wornArmor()).includes(kind) || isCommandCancelled()) continue;
    await keepNear(GEAR_WITHIN, () => acquire(`iron_${kind}`, 1, fromChests));
  }
  await autoWearArmor();
}
// Its chests this near are gone to for its gear: those at its home
const GEAR_WITHIN = NEAR_TRIP;

// Best first: what it takes from its chests for the trip back, one of each kind
const KIT: string[][] = [
  ["netherite_sword", "diamond_sword", "iron_sword", "stone_sword"],
  ["netherite_pickaxe", "diamond_pickaxe", "iron_pickaxe", "stone_pickaxe"],
  ["shield"],
  // Its armor was in the pile too
  ...["helmet", "chestplate", "leggings", "boots"].map((piece) => ["netherite", "diamond", "iron", "chainmail", "golden", "leather"].map((of) => `${of}_${piece}`)),
];
// With these it can make a pickaxe wherever its last one wears out
const SPARE_PICKAXES = 2;
const SPARE_LOGS = 4;
const SPARE_STONE = 12;

/** A spare pickaxe, wood and stone for another, from its chests near and its bag alone: nothing is gone out for. */
async function spareKit(): Promise<void> {
  const { takeItems } = await import("../actions/storage");
  const { carried } = await import("../skills/capabilities");
  const { catalog } = await import("../core/catalog");
  const pickaxes = (): number => bot.inventory.items().filter((i) => catalog().toolKind(i.name) === "pickaxe").length;
  await keepNear(32, async () => {
    const wood = async (): Promise<void> => {
      const logs = SPARE_LOGS - carried("logs");
      if (logs > 0) await takeItems([{ name: "logs", count: logs }], true);
    };
    const stone = SPARE_STONE - carried("cobblestone");
    if (stone > 0) await takeItems([{ name: "cobblestone", count: stone }], true);
    await wood();
    if (pickaxes() < SPARE_PICKAXES) {
      await (await import("../skills/gearUp")).sparePickaxes(SPARE_PICKAXES);
      await wood(); // what that used
    }
  });
  await autoWearArmor();
  console.log(`Recovery: ${pickaxes()} pickaxes, ${carried("logs")} logs and ${carried("cobblestone")} cobblestone for the trip back.`);
}
const KIT_FOOD = ["cooked_beef", "cooked_porkchop", "cooked_mutton", "cooked_chicken", "bread", "baked_potato", "cooked_cod", "cooked_salmon"];

/** A sword, a pickaxe, a shield, some food and blocks to build with from its chests near, for what it lacks. */
async function armFromChests(): Promise<void> {
  const { nearbyStores, storedNear, takeItems } = await import("../actions/storage");
  const carries = (name: string): boolean => bot.inventory.items().some((i) => i.name === name);
  const worn = new Set(Object.values(itemsNow().worn));
  const wears = (name: string): boolean => worn.has(name);
  const wanted: Array<{ name: string; count: number }> = [];
  for (const kind of KIT) {
    if (kind.some((name) => carries(name) || wears(name))) continue;
    const stored = kind.find((n) => storedNear(n, GEAR_WITHIN) > 0);
    if (stored) wanted.push({ name: stored, count: 1 });
  }
  if (!KIT_FOOD.some(carries)) {
    const food = KIT_FOOD.find((n) => storedNear(n, GEAR_WITHIN) > 0);
    if (food) wanted.push({ name: food, count: 16 });
  }
  const took: string[] = [];
  for (const one of wanted) {
    if (isCommandCancelled()) return;
    const got = await keepNear(GEAR_WITHIN, () => takeItems([one], true));
    took.push(...(got?.taken.keys() ?? []));
  }
  // Stone down the mine can be close in a straight line, but takeItems
  // skips that trip. Prefer a single nearby stack for the stairs.
  const { KEEP } = await import("../core/limits");
  const stores = nearbyStores();
  const stacks = FLOOR_FILLERS.map((name) => ({
    name,
    size: Math.max(0, ...stores.map((c) => c.contents?.[name] ?? 0)),
  })).sort((a, b) => b.size - a.size);
  for (const { name, size } of stacks) {
    const blocks = bot.inventory.items().filter((i) => FLOOR_FILLERS.includes(i.name)).reduce((n, i) => n + i.count, 0);
    if (!size || blocks >= KEEP.blocksToWalkWith || isCommandCancelled()) break;
    const one = { name, count: KEEP.blocksToWalkWith - blocks };
    wanted.push(one);
    const got = await keepNear(GEAR_WITHIN, () => takeItems([one], true));
    took.push(...(got?.taken.keys() ?? []));
    if (got?.full) break;
  }
  if (!wanted.length) return;
  console.log(`Recovery: ${took.length > 0 ? `took ${took.map((name) => name.replace(/_/g, " ")).join(", ")}` : "got nothing"} from my chests for the trip back (of ${wanted.map((w) => w.name.replace(/_/g, " ")).join(", ")}).`);
}

// Goes back this many times before it says it couldn't get there
const RECOVERY_TRIES = 4;

/** One go at getting to where it died and picking up what's there. True when it got there. */
async function goBackOnce(death: DeathRecord): Promise<boolean> {
  const { position: p, under } = death;
  // Died down below its home: in by its shelter and down its own mine's
  // stairs to the floor nearest that depth first (fast, and safe), then
  // across from there, never a way dug down from the surface
  const { downIntoTheMine } = await import("../skills/mine");
  await downIntoTheMine(p, under);
  if (isCommandCancelled()) return false;
  const distance = Math.round(bot.entity.position.distanceTo(new Vec3(p.x, p.y, p.z)));

  const arrived =
    distance > LONG_TRIP_BLOCKS
      ? await travelTo(() => ({ x: p.x, y: p.y, z: p.z }), {
          range: 2,
          onProgress: (percent) => tellOwner(`Going back for my things: ${percent}%.`),
        })
      : await goToPosition(p.x, p.y, p.z, 2);
  if (isCommandCancelled()) return false;

  // The long trip stops above the spot (it measures across, not down): died
  // in a cave below, so walk down to it, or tunnel down like a miner
  let reached = arrived;
  const below = new Vec3(p.x, p.y, p.z).floored();
  if (Math.abs(bot.entity.position.y - p.y) > 3) {
    // (a walk straight to it was tried already, unless the long trip went:
    // the same walk again only lost a minute while its things aged)
    if (distance > LONG_TRIP_BLOCKS) reached = await goToPosition(p.x, p.y, p.z, 2);
    if (!reached && !isCommandCancelled()) {
      tellOwner(`I died down in a cave ${Math.round(bot.entity.position.y - p.y)} blocks below; digging down to my things.`);
      // A pickaxe first: its own is in the pile (game test: the tunnel
      // stopped at the first stone, "nothing I carry harvests stone")
      await pickaxeToDig();
      reached = await tunnelTo(below, "place where I died", { preferSolidSteps: true });
    }
    if (isCommandCancelled()) return false;
  }

  // What's worth the most first, with room made for it: the rest would fill its bag
  const spot = new Vec3(p.x, p.y, p.z);
  // Seeing the pile through the ground doesn't mean there's a walk to
  // each item. Retry the approach before spending time on pickup.
  if (!reached && bot.entity.position.distanceTo(spot) > SCATTERED) return false;
  await collectValuables(spot, SCATTERED, lostIn(death));
  // A few passes: items scatter and some land a few blocks away
  for (let pass = 0; pass < 3; pass++) {
    if (isCommandCancelled()) return false;
    await pickupNearbyItems(bot, SCATTERED);
    if (isCommandCancelled()) return false;
    await sleep(800);
  }
  await collectValuables(spot, SCATTERED, lostIn(death));
  return bot.entity.position.distanceTo(new Vec3(p.x, p.y, p.z)) <= THERE;
}

/** What it says (and whether it keeps the death) once it's done trying. */
async function finishRecovery(death: DeathRecord, where: string, before: Record<string, number>): Promise<void> {
  const p = death.position;
  const now = allOf(itemsNow());
  const back = death.items ? gotBack(death.items, before, now) : null;
  const gained = back ? total(back) : total(now) - total(before);
  // Only there counts (game test: 79 blocks above its things it picked up 3
  // stray items, said "got my things back" and never went for them)
  const there = bot.entity.position.distanceTo(new Vec3(p.x, p.y, p.z)) <= THERE;
  if (!there && !isCommandCancelled()) {
    // Kept: asked again ("go get your stuff back"), it goes back for them
    tellOwner(`I couldn't get to my things at ${where}${gained > 0 ? ` (picked up ${gained} on the way)` : ""}; they're still there, and I'll go for them when I can.`);
    return;
  }
  // Some of what matters is still lying there: it's kept for that
  const left = there ? valuablesLeft(new Vec3(p.x, p.y, p.z), SCATTERED, lostIn(death)) : {};
  if (Object.keys(left).length > 0) {
    const again = keepForTheRest(death, left);
    tellOwner(`Got ${gained} of my things back, but I couldn't pick up ${listed(left)} at ${where}${again ? "; I'll go back for that" : ""}.`);
    return;
  }
  clearLastDeath();
  const gone = back ? Object.fromEntries(Object.entries(death.items!).map(([name, n]) => [name, n - (back[name] ?? 0)] as const).filter(([name, n]) => n > 0 && lootWorth({ [name]: 1 }) > 0)) : {};
  if (gained > 0) {
    const of = death.items ? ` of ${total(death.items)}` : "";
    tellOwner(`Got my things back (${gained}${of} items).${Object.keys(gone).length > 0 ? ` Gone: ${listed(gone)}.` : ""}`);
  } else if (there) {
    tellOwner("I couldn't find my things here; they may have burned or despawned.");
  } else {
    tellOwner("I couldn't get back to where I died.");
  }
}
