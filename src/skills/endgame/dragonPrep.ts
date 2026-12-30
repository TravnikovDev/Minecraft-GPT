import type { Item } from "prismarine-item";
import { bot } from "../../core/body";
import { KEEP, STOP_COLLECTING } from "../../core/limits";
import { isCommandCancelled } from "../../core/commandContext";
import { equipItem, type EquipSlot } from "../../core/primitives";
import { fail, ok, type ActionResult } from "../../core/result";
import { whilePacking } from "../../actions/overflow";
import { keepNear, NEAR_TRIP } from "../../actions/goToKnown";
import { storedInReach, storedNear } from "../../actions/storage";
import { wearBestArmor } from "../../actions/armor";
import { foodPoints } from "../capabilities";
import { CLIMB, fromMyChests, packMeals, putInMine } from "../tripGear";
import { addShelves, enchanted, enchantGear, LEVEL, myNook, shelvesNow, SHELVES } from "../enchanting";
import { count, dimensionNow, endgame, noteEndgame } from "./state";
import { fillWater } from "./portal";

const kit = STOP_COLLECTING.dragon;
const armour = ["helmet", "chestplate", "leggings", "boots"] as const;
const slots: EquipSlot[] = ["head", "torso", "legs", "feet"];
const tools = { diamond_sword: kit.swordUses, diamond_pickaxe: kit.pickUses, bow: kit.bowUses };
const protectedKit =
  /^(diamond_.*|netherite_.*|shield|bow|arrow|water_bucket|bucket|cobblestone|cobbled_deepslate|bread|wheat|cooked_.*|baked_potato|golden_.*|ender_eye|flint_and_steel|torch|.*_bed|chest|crafting_table|iron_pickaxe|iron_sword)$/;
const uses = (item: Item | null | undefined): number => (item?.maxDurability ?? 0) - (item?.durabilityUsed ?? 0);
const usable = (name: string, minimum: number): boolean => bot.inventory.items().some((i) => i.name === name && uses(i) >= minimum);
function worn(i: number): boolean {
  const item = bot.inventory.slots[5 + i];
  return ["diamond", "netherite"].some((t) => item?.name === t + "_" + armour[i]) && uses(item) >= kit.armourUses;
}
const shield = (): boolean => bot.inventory.slots[45]?.name === "shield" && uses(bot.inventory.slots[45]) >= kit.shieldUses;

// A spare with too few uses left cannot stand in for the weapon going to the End.
function weapon(name: "bow" | "diamond_sword"): Item | undefined {
  return bot.inventory.items().filter(i => i.name === name && uses(i) >= tools[name])
    .sort((a, b) => Number(enchanted(b)) - Number(enchanted(a)) || uses(b) - uses(a))[0];
}

function fightingGear(): Item[] {
  const wornPieces = armour.map((_, i) => worn(i) ? bot.inventory.slots[5 + i] : null);
  return [weapon("bow"), weapon("diamond_sword"), ...wornPieces].filter((i): i is Item => !!i);
}

export function enchantedForEnd(): boolean {
  const gear = fightingGear();
  return gear.length === armour.length + 2 && gear.every(enchanted);
}

/** The first kit check precedes the stronghold haul. Only the final departure needs the library. */
export async function enchantDragonGear(): Promise<ActionResult> {
  if (endgame().endVisited) return ok();
  const { libraryUnlocked } = await import("../../building/library");
  if (!libraryUnlocked() || dimensionNow() !== "overworld")
    return fail("not_ready", "I need the enchanting table in my village library");
  const { comeHome } = await import("../choreTurns");
  const back = await comeHome();
  if (!back.ok) return back;
  const nook = myNook();
  if (!nook) return fail("not_ready", "I need my library table");
  if (shelvesNow(nook) < SHELVES) {
    const added = await addShelves(SHELVES);
    if (!added.ok) return added;
  }
  await wearBestArmor();
  for (const [i, piece] of armour.entries()) {
    if (worn(i)) continue;
    const got = await fresh("diamond_" + piece, kit.armourUses, slots[i]!);
    if (!got.ok) return got;
  }
  for (const name of ["bow", "diamond_sword"] as const) {
    if (weapon(name)) continue;
    const got = await fresh(name, tools[name], "hand");
    if (!got.ok) return got;
  }
  const missing = () => fightingGear().filter(i => !enchanted(i));
  if (enchantedForEnd()) return ok();
  const { acquire } = await import("../acquire");
  const { liveWorld } = await import("../world");
  const ready = () => (bot.experience?.level ?? 0) >= LEVEL;
  if (!ready()) {
    // Other ores give experience too, and unloading dust does not cost levels.
    const before = bot.experience?.points ?? 0;
    const target = count("redstone") + kit.redstoneForXp;
    const mined = await acquire("redstone", target, {
      ...liveWorld, sources: liveWorld.sources.filter(s => s.name === "mining ores"), stopWhen: ready,
    });
    if (isCommandCancelled()) return fail("aborted", "stopped mining");
    if (!ready()) {
      if (!mined.ok && (bot.experience?.points ?? 0) <= before) return mined;
      return fail("partial", `level ${bot.experience?.level ?? 0} of ${LEVEL} for my next enchantment`);
    }
    console.log(`Enchanting: level ${bot.experience.level} with ${count("redstone")} of ${target} redstone, going back to the library.`);
    const home = await comeHome();
    if (!home.ok) return home;
  }
  if (enchantedForEnd()) return ok();
  const lapis = await acquire("lapis_lazuli", 3 * missing().length, liveWorld);
  if (!lapis.ok && count("lapis_lazuli") < 3) return lapis;
  if (isCommandCancelled()) return fail("aborted", "stopped preparing enchantments");
  const result = await enchantGear(missing);
  if (!result.ok) return result;
  return enchantedForEnd() ? ok() : fail("partial", "I still have gear to enchant for the dragon");
}

/** The equipment check at the frame must not rely on an earlier inventory. */
export function dragonKitReady(): boolean {
  return (
    armour.every((_, i) => worn(i)) &&
    shield() &&
    Object.entries(tools).every(([name, n]) => usable(name, n)) &&
    count("water_bucket") > 0 &&
    count("arrow") >= kit.arrows &&
    count(...CLIMB) >= kit.blocks &&
    count("bread") >= KEEP.carried.food &&
    count("golden_apple", "golden_carrot") >= KEEP.trip.goldenFood &&
    count("torch") >= kit.torches
  );
}

export async function need(name: string, n = 1): Promise<ActionResult> {
  if (isCommandCancelled() || dimensionNow() !== "overworld") return fail("aborted", "stopped packing");
  if (count(name) < n) await fromMyChests(name, n - count(name));
  if (count(name) >= n) return ok();
  const { acquire } = await import("../acquire");
  const { liveWorld } = await import("../world");
  if (name === "bread") {
    const grain = 3 * (n - count("bread"));
    const available = () => count("wheat") + 9 * count("hay_block");
    if (available() + storedInReach("wheat") + 9 * storedInReach("hay_block") < grain) {
      const home = await (await import("../choreTurns")).comeHome();
      if (!home.ok) return home;
      const { harvestTripWheat } = await import("../farm");
      await harvestTripWheat(grain - 9 * count("hay_block"));
      if (isCommandCancelled()) return fail("aborted", "stopped packing");
    }
    // A distant handful cannot finish the batch. Wheat and hay also
    // craft into each other, so neither recipe can supply missing grain.
    if (available() + storedNear("wheat") + 9 * storedNear("hay_block") < grain) {
      const loaves = Math.floor(count("wheat") / 3);
      if (loaves) {
        const baked = await acquire("bread", count("bread") + loaves, liveWorld);
        if (!baked.ok) return baked;
      }
      return fail("missing_items", "I need more wheat to ripen for the expedition bread", "wheat");
    }
  }
  return acquire(name, n, liveWorld);
}

async function fresh(name: string, minimum: number, slot: EquipSlot): Promise<ActionResult> {
  if (!usable(name, minimum)) {
    await fromMyChests(name, 1);
    if (!usable(name, minimum)) {
      const { acquire } = await import("../acquire");
      const { liveWorld } = await import("../world");
      const got = await acquire(name, count(name) + 1, liveWorld);
      if (!got.ok) return got;
    }
  }
  if (!usable(name, minimum)) return fail("missing_items", "I need a less worn " + name);
  return equipItem(name, slot, true);
}

// Both kinds of stone count for the crossing, including what the deep floors yield.
// A chest on the way to the stronghold is too far away for a load of stone.
export async function crossingStone(wanted: number): Promise<ActionResult> {
  const { packCrossingStone } = await import("./netherTrip");
  await packCrossingStone(wanted);
  if (isCommandCancelled()) return fail("aborted", "stopped packing");
  if (count(...CLIMB) >= wanted) return ok();
  return mineCrossingStone(wanted);
}

export async function mineCrossingStone(wanted: number): Promise<ActionResult> {
  const { acquire } = await import("../acquire");
  const { liveWorld } = await import("../world");
  const { branchMine } = await import("../mine");
  return keepNear(NEAR_TRIP, () => acquire("crossing_stone", wanted, {
    ...liveWorld,
    have: () => count(...CLIMB),
    sources: [{
      name: "mining stone for the crossing",
      gets: (name) => name === "crossing_stone",
      run: () => branchMine([{ item: "cobblestone", enough: wanted, counts: CLIMB }]),
    }],
  }));
}

// Only the Nether gate needs special gear on a return along the finished route.
// Leave mining loads and spare equipment in storage to make room for drops.
export async function prepareEndRecovery(): Promise<ActionResult> {
  const { comeHome } = await import("../choreTurns");
  const home = await comeHome();
  if (!home.ok) return home;
  return whilePacking(protectedKit, async () => {
    await wearBestArmor();
    const keep = new Map<string, number>();
    const keepOneKind = (names: string[], amount: number = KEEP.tools.bag) => {
      const name = names.find((n) => count(n));
      if (name) keep.set(name, amount);
    };
    for (const tool of ["sword", "pickaxe"]) keepOneKind(["netherite", "diamond", "iron", "stone"].map((t) => t + "_" + tool));
    for (const name of ["golden_helmet", "water_bucket", "flint_and_steel"]) keepOneKind([name]);
    if (!bot.inventory.slots[45]) keepOneKind(["shield"]);
    keepOneKind(CLIMB, kit.spareBlocks);
    const { pickFood } = await import("../../actions/upkeep");
    const food = pickFood(bot.inventory.items(), bot.registry.foodsByName ?? {}, false, false);
    if (food) keep.set(food, kit.spareBread);
    const extra = [...new Set(bot.inventory.items().map((i) => i.name))]
      .map((name) => ({ name, count: count(name) - (keep.get(name) ?? 0) })).filter((w) => w.count > 0);
    if (extra.length) await putInMine(extra);
    if (isCommandCancelled()) return fail("aborted", "stopped before the recovery trip");
    if (!foodPoints()) await fromMyChests("bread", kit.spareBread);
    if (bot.inventory.slots[5]?.name !== "golden_helmet") return need("golden_helmet");
    return ok();
  });
}

// One carrot takes eight nuggets. One apple takes eight whole ingots.
async function foodGold(fruit: string, amount: number, search: boolean): Promise<ActionResult | null> {
  const apples = fruit === "apple";
  const nuggets = amount * 8 * (apples ? 9 : 1);
  const fetch = async (name: string, target: number) => {
    if (count(name) < target) await fromMyChests(name, target - count(name));
  };
  if (!apples) await fetch("gold_nugget", nuggets);
  const ingots = () => Math.ceil(Math.max(0, nuggets - (apples ? 0 : count("gold_nugget"))) / 9);
  await fetch("gold_ingot", ingots());
  if (count("gold_ingot") >= ingots()) return null;
  const { fromFurnaces } = await import("../../actions/furnaces");
  const batch = await fromFurnaces("gold_ingot", ingots() - count("gold_ingot"));
  if (batch && !batch.ok) return batch;
  if (count("gold_ingot") >= ingots()) return null;
  const { acquire } = await import("../acquire");
  const { liveWorld } = await import("../world");
  const missing = () => ingots() - count("gold_ingot");
  await fetch("gold_block", Math.ceil(missing() / 9));
  if (count("gold_block")) {
    const split = await acquire("gold_ingot", count("gold_ingot") + Math.min(missing(), 9 * count("gold_block")), { ...liveWorld, sources: [] });
    if (!split.ok) return split;
  }
  if (apples && missing() > 0) {
    // A partial stack can pay for part of the batch before smelting starts.
    await fetch("gold_nugget", missing() * 9);
    const make = Math.min(missing(), Math.floor(count("gold_nugget") / 9));
    if (make) {
      const made = await acquire("gold_ingot", count("gold_ingot") + make, {
        ...liveWorld, sources: liveWorld.sources.filter(s => s.name === "taking from my chests"),
      });
      if (!made.ok) return made;
    }
  }
  if (isCommandCancelled()) return fail("aborted", "stopped packing");
  const raw = count("raw_gold") + storedInReach("raw_gold");
  const short = nuggets - count("gold_nugget") - 9 * (count("gold_ingot") + raw);
  if (!search || short <= 0) return null;
  return (await import("./netherTunnels")).goldFromTunnels(short);
}

async function packGoldenFood(search = true): Promise<ActionResult> {
  const missing = () => KEEP.trip.goldenFood - count("golden_carrot", "golden_apple");
  for (const food of ["golden_carrot", "golden_apple"]) {
    if (missing() <= 0) return ok();
    await fromMyChests(food, missing());
  }
  // Carrots cost nuggets, apples cost ingots. Fetch the fruit before mining for gold.
  for (const fruit of ["carrot", "apple"]) {
    if (missing() <= 0) return ok();
    if (count(fruit) < missing()) await fromMyChests(fruit, missing() - count(fruit));
    if (isCommandCancelled()) return fail("aborted", "stopped packing");
    const amount = Math.min(missing(), count(fruit));
    if (!amount) continue;
    const trip = await foodGold(fruit, amount, search);
    // The trip leaves fruit and metal at home. Count both again after the return.
    if (trip) return trip.ok ? packGoldenFood(false) : trip;
    const food = `golden_${fruit}`;
    const made = await need(food, count(food) + amount);
    if (!made.ok) return made;
  }
  return missing() <= 0 ? ok() : fail("missing_items", `I need ${missing()} more carrots or apples for the dragon trip`);
}

export async function prepareDragonKit(withReserve = false): Promise<ActionResult> {
  const { makeBowAndArrows, eyesWanted } = await import("./milestones");
  if (dimensionNow() !== "overworld" || !endgame().shortcut?.verified) return fail("not_ready", "I need my checked route to the stronghold");
  const { comeHome } = await import("../choreTurns");
  const home = await comeHome();
  if (!home.ok) return home;
  const result = await whilePacking(protectedKit, async () => {
    const extra = [...new Set(bot.inventory.items().map((i) => i.name))].filter((n) => !protectedKit.test(n) && !/_axe$|_shovel$/.test(n));
    if (extra.length) await putInMine(extra.map((name) => ({ name, count: null })));
    // Packing can take several trips before the expedition bread is ready.
    if (!foodPoints()) await (await import("../milestones")).foodFromChests();
    if (isCommandCancelled()) return fail("aborted", "stopped packing");
    if (!foodPoints()) await packMeals();
    if (!foodPoints()) {
      const bread = await need("bread", KEEP.carried.food + kit.travelMeals);
      if (!bread.ok) return bread;
    }
    // Get gold before filling the bag with crossing stone. Mining can take several trips.
    const gold = await packGoldenFood();
    if (!gold.ok) return gold;
    // The mine puts spare gear away and wears out tools. Pack and check them afterwards.
    const amount = kit.blocks + (withReserve ? kit.spareBlocks : 0);
    if (count(...CLIMB) < amount) {
      // A shortage of feathers can last several days. Avoid hauling stone on each retry.
      if (count("arrow") < kit.arrows) {
        await fromMyChests("arrow", kit.arrows - count("arrow"));
        if (isCommandCancelled()) return fail("aborted", "stopped packing");
        const arrows = await (await import("../arrows")).restockArrows(kit.arrows, "dragon");
        if (!arrows.ok) return arrows;
        const back = await comeHome();
        if (!back.ok) return back;
      }
      const blocks = await crossingStone(amount);
      if (!blocks.ok) return blocks;
      const up = await comeHome();
      if (!up.ok) return up;
    }
    await wearBestArmor();
    for (const [i, piece] of armour.entries()) {
      if (worn(i)) continue;
      const got = await fresh("diamond_" + piece, kit.armourUses, slots[i]!);
      if (!got.ok) return got;
    }
    if (!shield()) {
      const got = await fresh("shield", kit.shieldUses, "off-hand");
      if (!got.ok) return got;
    }
    for (const [name, minimum] of Object.entries(tools)) {
      const got = await fresh(name, minimum, "hand");
      if (!got.ok) return got;
    }
    for (const [name, amount] of [
      ["flint_and_steel", 1],
      ["golden_helmet", 1],
      ["torch", kit.torches],
      ["ender_eye", eyesWanted()],
    ] as const) {
      const got = await need(name, amount);
      if (!got.ok) return got;
    }
    if (!count("water_bucket")) await fromMyChests("water_bucket", 1);
    if (!count("water_bucket")) {
      const bucket = await need("bucket");
      if (!bucket.ok) return bucket;
      const water = await fillWater(true, 4);
      if (!water.ok) return water;
    }
    if (count("arrow") < kit.arrows) await fromMyChests("arrow", kit.arrows - count("arrow"));
    const bow = await makeBowAndArrows();
    if (!bow.ok) return bow;
    await packMeals();
    const bread = await need("bread", KEEP.carried.food + kit.travelMeals);
    if (!bread.ok) return bread;
    if (withReserve) {
      const reserve = await (await import("./strongholdBase")).packReserve();
      if (!reserve.ok) return reserve;
    }
    const back = await comeHome();
    if (!back.ok) return back;
    if (!dragonKitReady() || !count("golden_helmet") || !count("flint_and_steel") || count("ender_eye") < eyesWanted())
      return fail("missing_items", "my End kit is incomplete");
    if (isCommandCancelled() || dimensionNow() !== "overworld") return fail("aborted", "stopped packing");
    await noteEndgame({ dragonKitChecked: Date.now() });
    return ok();
  });
  // The next chore trims the bag to everyday limits, even during a furnace wait.
  if (!result.ok && !isCommandCancelled() && bot.entity && dimensionNow() === "overworld") {
    const { atHome } = await import("../../actions/building");
    const { inMyHouse } = await import("../../building/myHouse");
    if (atHome() || inMyHouse(bot.entity.position)) await (await import("./netherTrip")).storeBuildingLoad();
  }
  return result;
}
