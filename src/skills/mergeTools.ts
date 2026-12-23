// Path: src/skills/mergeTools.ts
// Two worn tools of the same kind made into one in its inventory's crafting
// grid (bows from skeletons, its old pickaxes, armour): the game keeps what's
// left of both and adds 5%. Only plain ones (an enchantment or a name would
// be lost), and only where nothing is wasted: what's left of both fits in one
// new tool. Those it carries are put together between its jobs; those in its
// chests near home by a chore that takes them out, puts them together and
// puts them back.

import { Vec3 } from "vec3";
import type { Item } from "prismarine-item";
import { bot } from "../core/body";
import { isCommandCancelled } from "../core/commandContext";
import { isPlain } from "../core/commonTools";
import { combineTools } from "../core/primitives";
import { fail, ok, type ActionResult } from "../core/result";
import { loadChests } from "../core/session";
import { gameDay } from "../planner/diary";
import { getMemory, updateMemory } from "../managers/persistenceManager";
import { shelter } from "./capabilities";

/** What wears out and can be mended this way: tools, weapons, bows and armour. */
export const MENDABLE = /_(pickaxe|axe|shovel|hoe|sword|helmet|chestplate|leggings|boots)$|^(bow|crossbow|shears|fishing_rod|flint_and_steel|shield|carrot_on_a_stick|trident|elytra)$/;
// Its chests near home: this far from its shelter, and not down its mine
const HOME_CHESTS = 96;
const DEEP = 10;
// A kind looked at in its chests is looked at again after this many game days
const LOOK_AGAIN_DAYS = 5;
// At most this many put together at a go
const MOST = 8;

type Worn = { name: string; maxDurability: number; durabilityUsed: number };
const left = (t: Worn): number => t.maxDurability - t.durabilityUsed;

/**
 * Two of a kind to put together: the two most worn of a kind whose uses
 * left fit in one new tool (nothing wasted); null with none. Pure.
 */
export function pairToMerge<T extends Worn>(tools: T[]): [T, T] | null {
  const byName = new Map<string, T[]>();
  for (const t of tools) {
    if (!MENDABLE.test(t.name) || !(t.maxDurability > 0) || !(t.durabilityUsed > 0)) continue;
    byName.set(t.name, [...(byName.get(t.name) ?? []), t]);
  }
  for (const list of byName.values()) {
    if (list.length < 2) continue;
    const [a, b] = [...list].sort((x, y) => left(x) - left(y));
    if (left(a!) + left(b!) <= a!.maxDurability) return [a!, b!];
  }
  return null;
}

/** Its worn tools it may put together: plain ones (no enchantment, no name). */
const mendable = (): Array<Item & Worn> =>
  bot.inventory.items().filter((i) => MENDABLE.test(i.name) && isPlain(i) && (i.maxDurability ?? 0) > 0 && (i.durabilityUsed ?? 0) > 0) as Array<Item & Worn>;

/** True when it carries two of a kind to put together. */
export const wornPairOnMe = (): boolean => pairToMerge(mendable()) !== null;

/** Puts together what it carries, pair by pair; how many it mended. */
export async function mergeWornTools(): Promise<number> {
  let done = 0;
  for (let n = 0; n < MOST && !isCommandCancelled(); n++) {
    const pair = pairToMerge(mendable());
    if (!pair) break;
    const made = await combineTools(pair[0], pair[1]);
    if (!made.ok) {
      console.log(`Tools: couldn't put my two ${pair[0].name.replace(/_/g, " ")} together (${made.detail ?? made.reason}).`);
      break;
    }
    done++;
    console.log(`Tools: put two worn ${pair[0].name.replace(/_/g, " ")} together (${made.value} uses left now).`);
  }
  return done;
}

/** Its chests near home (not down its mine), from its shelter. */
function homeChests(): Array<{ x: number; y: number; z: number; contents?: Record<string, number> | null }> {
  const home = shelter();
  if (!home) return [];
  const at = new Vec3(home.x, home.y, home.z);
  return loadChests().filter((c) => at.distanceTo(new Vec3(c.x, c.y, c.z)) <= HOME_CHESTS && c.y >= home.y - DEEP && (!c.dimension || /overworld/.test(c.dimension)));
}

/** Kinds it has two or more of in its chests near home, not looked at lately. */
export function kindsToLookAt(): string[] {
  const looked = getMemory().toolsChecked ?? {};
  const today = gameDay();
  const counts = new Map<string, number>();
  for (const c of homeChests()) for (const [name, n] of Object.entries(c.contents ?? {})) if (MENDABLE.test(name)) counts.set(name, (counts.get(name) ?? 0) + n);
  return [...counts].filter(([name, n]) => n >= 2 && today - (looked[name] ?? -Infinity) >= LOOK_AGAIN_DAYS).map(([name]) => name);
}

// A plain tool can be replaced by a mended one. A named or enchanted tool
// must stay with its own tags even if another of its kind turns up.
const toolKey = (i: Item): string => isPlain(i) ? i.name : `${i.name}:${JSON.stringify(i.nbt)}`;

/** Keep as many working tools as before, choosing the least worn plain ones first. */
export function toolsToReturn(before: Item[], after: Item[], kinds: string[]): Item[] {
  const keep = new Map<string, number>();
  for (const tool of before) {
    if (!kinds.includes(tool.name)) continue;
    const key = toolKey(tool);
    keep.set(key, (keep.get(key) ?? 0) + 1);
  }
  const tools = after.filter((i) => kinds.includes(i.name));
  tools.sort((a, b) => (a.durabilityUsed ?? 0) - (b.durabilityUsed ?? 0));
  return tools.filter((tool) => {
    const key = toolKey(tool);
    const left = keep.get(key) ?? 0;
    if (!left) return true;
    keep.set(key, left - 1);
    return false;
  });
}

/**
 * The chore: the kinds it has two or more of in its chests near home taken
 * out, put together where that wastes nothing, and put back.
 */
export async function mergeToolsInChests(): Promise<ActionResult> {
  const kinds = kindsToLookAt();
  if (kinds.length === 0) return ok();
  const { comeHome } = await import("./choreTurns");
  const home = await comeHome();
  if (!home.ok) return home;
  const { takeItems, storeItems, storeDeposits } = await import("../actions/storage");
  const { myChestsHere } = await import("./tripGear");
  // Tools do not stack. Leave room for a pair before opening their chest.
  if (bot.inventory.emptySlotCount() < 2) await storeItems("room", [], kinds, myChestsHere());
  const before = bot.inventory.items();
  const checked: string[] = [];
  const broughtOut: string[] = [];
  const deep = loadChests().filter((c) => !homeChests().some((h) => h.x === c.x && h.y === c.y && h.z === c.z)).map((c) => new Vec3(c.x, c.y, c.z));
  for (const name of kinds) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    if (bot.inventory.emptySlotCount() < 2) break;
    const got = await takeItems([{ name, count: 64 }], true, undefined, HOME_CHESTS, false, deep);
    if (got?.taken.get(name)) {
      broughtOut.push(name);
      if (!got.problem && !got.failed && !got.full) checked.push(name);
    }
    if (got?.full) break;
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (!broughtOut.length) return bot.inventory.emptySlotCount() < 2 ? fail("full", "no room for a pair of tools") : fail("missing_items", "couldn't take out my worn tools");
  const mended = await mergeWornTools();
  const spare = toolsToReturn(before, bot.inventory.items(), broughtOut);
  if (spare.length) {
    const put = await storeDeposits(spare.map((stack) => ({ stack, count: 1 })), myChestsHere());
    if (isCommandCancelled()) return fail("aborted", "stopped");
    if (!put || put.problem || [...put.stored.values()].reduce((a, b) => a + b, 0) !== spare.length) {
      return fail("full", put?.problem ?? "couldn't put all my tools back");
    }
  }
  if (mended > 0) console.log(`Tools: put ${mended} pairs of worn tools from my chests together.`);
  // Looked at only once they're back in its chests (cut off before, it starts over)
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (!checked.length) return fail("full", "couldn't take out all the tools of one kind");
  const today = gameDay();
  await updateMemory({ toolsChecked: { ...(getMemory().toolsChecked ?? {}), ...Object.fromEntries(checked.map((k) => [k, today])) } });
  return ok();
}
