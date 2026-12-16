// Path: src/skills/kitchen.ts
// Its kitchen, a chore at home: what it has to eat made the best it can be.
// Raw meat, fish and potatoes from its chests near home are cooked in its
// furnaces (loaded and left, like all its smelting), beetroot is made into
// soup (6 and a bowl each, up to STOP_COLLECTING.beetroot_soup), and bread is
// baked from its wheat (up to STOP_COLLECTING.bread). Eaten raw, a beetroot
// gives 1 food; in a soup, 6 give 6 and fill it up much longer.

import { bot } from "../core/body";
import { bagNearlyFull } from "../core/bag";
import { isCommandCancelled } from "../core/commandContext";
import { KEEP, STOP_COLLECTING } from "../core/limits";
import { report } from "../core/narrator";
import { fail, ok, type ActionResult } from "../core/result";
import { RAW_FOODS } from "../actions/furnaces";
import { storedNear } from "../actions/storage";
import { breadToBake } from "./farm";

// Raw food taken out of its chests for one go, at most
const RAW_A_GO = 64;
const BEETROOT_A_SOUP = 6;

const carried = (name: string): number => bot.inventory.items().filter((i) => i.name === name).reduce((n, i) => n + i.count, 0);
const owned = (name: string): number => carried(name) + storedNear(name);

/** Raw food it has (on it and in its chests near home) to cook, by name: no more than it keeps cooked. */
function rawToCook(): Map<string, number> {
  const out = new Map<string, number>();
  for (const [name, cooked] of Object.entries(RAW_FOODS)) {
    const n = Math.min(owned(name), Math.max(0, (KEEP.food[cooked] ?? Infinity) - owned(cooked)));
    if (n > 0) out.set(name, n);
  }
  return out;
}

/** How many beetroot soups it would make now. */
const soupsToMake = (): number => Math.max(0, Math.min(Math.floor(owned("beetroot") / BEETROOT_A_SOUP), STOP_COLLECTING.beetroot_soup - owned("beetroot_soup")));

/** What there is to do in its kitchen: raw food to cook, soups and loaves to make. */
export function kitchenLeft(): number {
  if (!bot.entity) return 0;
  const raw = [...rawToCook().values()].reduce((n, k) => n + k, 0);
  return Math.min(raw, RAW_A_GO) + soupsToMake() + breadToBake();
}

/**
 * Its kitchen's work, at home: its raw food out of its chests and into its
 * furnaces (left to cook), its beetroot into soup, its wheat into bread. Ok
 * with how much it did.
 */
export async function cookAtHome(): Promise<ActionResult<{ did: number }>> {
  const { chooseChest, homeChests, storeItems, takeItems, worthTrip } = await import("../actions/storage");
  let did = 0;
  // Raw food: what it carries, and from its chests near home
  const wanted = [...rawToCook()].map(([name, n]) => ({ name, count: Math.min(n, RAW_A_GO) })).filter((w) => carried(w.name) < w.count);
  // A chest can fill the last slot with raw food, leaving none for the
  // next ingredient or the result of a craft. Put the haul away first.
  if (bagNearlyFull() || bot.inventory.emptySlotCount() <= wanted.length) {
    await storeItems("unload", [], [...Object.keys(RAW_FOODS), "wheat", "beetroot", "bowl", "bread"]);
    if (isCommandCancelled()) return fail("aborted", "stopped");
  }
  const spare = breadToBake() > 0 || soupsToMake() > 0 ? 1 : 0;
  // A single furnace can only take one kind. Prefer the shelter chest that
  // can fill it best, even if another chest has a little food closer by.
  const chests = homeChests();
  const requests = wanted.map(({ name, count }) => {
    const need = count - carried(name);
    const here = Math.max(0, ...chests.map((c) => c.contents?.[name] ?? 0));
    return { name, count: need, here: Math.min(need, here) };
  });
  requests.sort((a, b) => b.here - a.here || b.count - a.count);
  const batch = requests.slice(0, Math.max(0, bot.inventory.emptySlotCount() - spare));
  const first = batch[0];
  if (first) {
    const from = first.here > 0
      ? await chooseChest((items, away, c) => chests.includes(c) && away <= worthTrip(first.name) && (items[first.name] ?? 0) >= first.here, true)
      : null;
    if (isCommandCancelled()) return fail("aborted", "stopped");
    await takeItems(batch, true, from ?? undefined);
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");
  const { cookFood, rawFoodInInventory } = await import("../actions/cooking");
  const raw = rawFoodInInventory().reduce((n, name) => n + carried(name), 0);
  if (raw > 0) {
    const cooked = await cookFood(null, RAW_A_GO, true);
    if (cooked !== null) did += Math.max(cooked, raw - rawFoodInInventory().reduce((n, name) => n + carried(name), 0));
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");
  // Beetroot soup
  const soups = soupsToMake();
  if (soups > 0) {
    const { acquire } = await import("./acquire");
    const { liveWorld } = await import("./world");
    const had = carried("beetroot_soup");
    await acquire("beetroot_soup", had + soups, liveWorld);
    const made = Math.max(0, carried("beetroot_soup") - had);
    if (made > 0) report(`Made ${made} beetroot soup${made === 1 ? "" : "s"} from my beetroot.`);
    did += made;
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");
  // Bread
  const { bakeBread } = await import("./farm");
  did += await bakeBread();
  return did > 0 ? ok({ did }) : fail("missing_items", "nothing to cook, or no furnace, fuel or bowls for it");
}
