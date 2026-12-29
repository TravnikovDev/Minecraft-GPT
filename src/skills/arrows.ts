// Path: src/skills/arrows.ts
import { keepNear, NEAR_TRIP, reachNow } from "../actions/goToKnown";
import { whilePacking } from "../actions/overflow";
import { inventoryFull, storedInReach, storedNear, storedOwn, takeItems } from "../actions/storage";
import { isCommandCancelled } from "../core/commandContext";
import { daylight } from "../core/daylight";
import { STOP_COLLECTING } from "../core/limits";
import { describeFailure, fail, ok, type ActionResult } from "../core/result";
import { acquire, collecting, type Source } from "./acquire";
import { carried } from "./capabilities";
import { liveWorld } from "./world";

type Mode = "stock" | "home" | "trip" | "hunt" | "dragon";
const PER_CRAFT = 4;
const arrows = (): number => carried("arrow");
const total = (): number => arrows() + storedOwn("arrow");
const stock = liveWorld.sources.filter((s) => s.name === "taking from my chests").map((s) => ({
  ...s, gets: (name: string) => name !== "arrow" && s.gets(name),
}));
// The planner pauses a failed source by name. Daylight opens up feeding
// and hatching even when there were no surplus adults during the night.
const pens = (): Source => ({
  name: daylight() ? "tending chickens for feathers" : "taking surplus chickens",
  gets: (name) => name === "feather",
  run: async (_, count) => (await import("./pens")).takePenFeathers(count),
});

// Take finished arrows even when the planner could craft them from the bag.
async function withdraw(name: string, target: number): Promise<void> {
  while (!isCommandCancelled() && carried(name) < target && storedInReach(name)) {
    const before = carried(name);
    await takeItems([{ name, count: target - before }], true);
    if (carried(name) <= before) break;
  }
}

/** Make every complete recipe available before going out for more ingredients. */
async function makeFromStock(recipes: number): Promise<ActionResult> {
  const world = { ...liveWorld, sources: stock };
  await withdraw("stick", recipes);
  const sticks = await acquire("stick", recipes, world);
  if (isCommandCancelled()) return fail("aborted", "stopped");
  const possible = Math.min(recipes, carried("stick"));
  if (!possible) return sticks;
  // Reserve arrows in storage must stay there. Taking them cannot increase the total.
  const made = await acquire("arrow", arrows() + PER_CRAFT * possible, world);
  return made.ok ? sticks : made;
}

/** One gravel search per attempt. Use a partial haul even if the rest has to wait. */
async function gatherIngredients(want: number): Promise<ActionResult> {
  const world = { ...liveWorld, sources: [...stock, pens()] };
  const feathers = await acquire("feather", want, world);
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (!feathers.ok && (feathers.reason !== "missing_items" || !carried("feather"))) return feathers;
  const gravel = liveWorld.sources.find((s) => s.name === "breaking gravel");
  if (gravel) {
    let searched = false;
    world.sources.push({
      ...gravel,
      gets: (name) => !searched && gravel.gets(name),
      run: (name, amount) => {
        searched = true;
        return gravel.run(name, amount);
      },
    });
  }
  return acquire("flint", Math.min(want, carried("feather")), world);
}

/** Use spare materials for the reserve. Gather only for a shortfall in the working stack. */
async function refill(target: number, mode: Mode): Promise<ActionResult> {
  const before = arrows();
  await withdraw("arrow", target);
  if (isCommandCancelled()) return fail("aborted", "stopped");
  const taken = arrows() - before;
  if (arrows() < target && storedInReach("arrow") >= target - arrows()) {
    return fail(inventoryFull() ? "full" : "unreachable", "couldn't take the arrows in storage");
  }
  const reserve = mode === "home" ? STOP_COLLECTING.nightHunt.arrows - total() : 0;
  const want = Math.ceil(Math.max(target - arrows(), reserve) / PER_CRAFT);
  const available = (name: string) => carried(name) + storedInReach(name);
  const ready = Math.min(want, available("feather"), available("flint"));
  await withdraw("feather", ready);
  await withdraw("flint", Math.min(ready, carried("feather")));
  const craft = async (limit: number): Promise<ActionResult> => {
    const recipes = Math.min(limit, carried("feather"), carried("flint"));
    return recipes > 0 ? makeFromStock(recipes) : ok();
  };
  let result = await craft(ready);
  if (mode !== "home" && mode !== "stock" && result.ok && arrows() < target && !isCommandCancelled() && !inventoryFull()) {
    const short = Math.ceil((target - arrows()) / PER_CRAFT);
    result = await gatherIngredients(short);
    if (result.ok || result.reason === "missing_items") result = await craft(short);
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");
  const made = arrows() - before - taken;
  if (mode === "home" && arrows() > target) {
    await (await import("./tripGear")).putInMine([{ name: "arrow", count: arrows() - target }]);
  }
  console.log(`Arrows (${mode}): took ${taken}, made ${made}, carrying ${arrows()}, own total ${total()}${result.ok ? "" : ", " + describeFailure(result)}.`);
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (arrows() >= target) return ok();
  if (inventoryFull()) return fail("full", "no room for arrow supplies");
  return result.ok ? fail("missing_items", `only ${arrows()} of ${target} arrows`) : result;
}

export async function restockArrows(target: number, mode: Mode): Promise<ActionResult> {
  if (arrows() >= target && (mode !== "home" || total() >= STOP_COLLECTING.nightHunt.arrows)) return ok();
  // After diamond armour incidental flint would otherwise be thrown away.
  const near = Math.min(reachNow(), NEAR_TRIP);
  return whilePacking(/^(arrow|flint|feather|stick|crafting_table)$/, () =>
    collecting.run("flint", async () => {
      const local = await keepNear(near, () => refill(target, mode));
      if (mode !== "dragon" || local.ok || local.reason !== "missing_items" || isCommandCancelled()) return local;

      // A trip down the mine for flint only pays off with feathers already in hand.
      const before = carried("flint");
      const recipes = Math.min(carried("feather"), Math.ceil((target - arrows()) / PER_CRAFT));
      const want = Math.min(recipes, before + storedNear("flint"));
      if (want <= before) return local;
      const fetched = await acquire("flint", want, { ...liveWorld, sources: liveWorld.sources.filter(s => s.last) });
      if (isCommandCancelled()) return fail("aborted", "stopped");
      const home = await (await import("./choreTurns")).comeHome();
      if (!home.ok) return home;
      if (!fetched.ok && carried("flint") <= before) return fetched;
      return keepNear(near, () => refill(target, "stock"));
    }));
}
