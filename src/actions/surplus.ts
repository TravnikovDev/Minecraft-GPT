// Path: src/actions/surplus.ts
// Throwing away what it carries over its limits (core/stockLimits), where
// it stands, instead of carrying it to a chest.

import type { Item } from "prismarine-item";
import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { catalog } from "../core/catalog";
import { isCommonTool, plainOnes, specialTools, travelBoat } from "../core/commonTools";
import { lootWorth } from "../core/lootWorth";
import { knownBlock, turnTo } from "../core/primitives";
import { KEEP } from "../core/limits";
import { carriedSurplus, gathering, isStone, limitKey, neverThrown } from "../core/stockLimits";
import { describeFailure } from "../core/result";
import { isCommandCancelled } from "../core/commandContext";
import { discard } from "./inventory";
import { tossing } from "./pickup";
import { isKept, itemValue, storedLike, storedOwnWhere, storedPlain, tally, type Wanted } from "./storage";

/** What it carries over its limits now, `keep` (what its job needs) aside. */
export function surplusCarried(also: string[] = []): Array<{ name: string; count: number }> {
  const keep = [...also, ...gathering];
  const special = specialTools(bot.inventory.items());
  // What it keeps of what shares a limit (saplings of all kinds) counts for the rest of them
  const kept = new Map<string, number>();
  const out: Array<{ name: string; count: number }> = [];
  const all = [...tally(bot.inventory.items())];
  let boatsToKeep: number | undefined;
  for (const [name, n] of [...all.filter(([k]) => keep.includes(k)), ...all.filter(([k]) => !keep.includes(k))]) {
    const key = limitKey(name);
    const before = kept.get(key) ?? 0;
    const has = n - (special[name] ?? 0);
    // Keep a single working boat even while old surplus waits in storage.
    if (travelBoat(name)) {
      boatsToKeep ??= Math.max(KEEP.carried.boats, KEEP.boats - storedOwnWhere(travelBoat));
      const saved = keep.includes(name) ? has : Math.min(has, boatsToKeep);
      boatsToKeep = Math.max(0, boatsToKeep - saved);
      if (has > saved) out.push({ name, count: has - saved });
      continue;
    }
    const count = keep.includes(name) ? 0 : carriedSurplus(name, has, (key === name ? storedPlain(name) : storedLike(name)) + before);
    kept.set(key, before + has - count);
    if (count > 0) out.push({ name, count });
  }
  return out;
}

const WAYS = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];
const THROW = 5; // how far a thrown item can get

/**
 * Turns to where there's the most open space, so what it throws doesn't land
 * at its feet (and back in its bag); of those, the way that leads off `from`
 * (where it goes next).
 */
export async function faceOpenSpace(from?: Vec3): Promise<void> {
  const feet = bot.entity.position.floored();
  const openFor = (d: Vec3): number => {
    for (let i = 1; i <= THROW; i++) {
      const at = feet.plus(d.scaled(i));
      if ([at, at.offset(0, 1, 0)].some((p) => knownBlock(p)?.boundingBox !== "empty")) return i - 1;
    }
    return THROW;
  };
  const leadsOff = (d: Vec3): number => (from ? feet.minus(from).dot(d) : 0);
  const best = [...WAYS].sort((a, b) => openFor(b) - openFor(a) || leadsOff(b) - leadsOff(a))[0]!;
  await turnTo(bot.entity.position.plus(best.scaled(THROW)).offset(0, 1.6, 0));
}

/** Throws these away, away from itself (`toward` somewhere it won't come by, or off `from`, where it goes next). What really went. */
export async function throwAway(what: Wanted[], { toward, from }: { toward?: Vec3 | undefined; from?: Vec3 } = {}): Promise<Array<{ name: string; count: number }>> {
  const carried = (name: string): number => bot.inventory.items().filter((i) => i.name === name).reduce((n, i) => n + i.count, 0);
  if (what.length === 0) return [];
  if (toward) await turnTo(toward);
  else await faceOpenSpace(from);
  const thrown: Array<{ name: string; count: number }> = [];
  for (const { name, count } of what) {
    if (isCommandCancelled()) break;
    const before = carried(name);
    const n = Math.min(count ?? before, before);
    // Of its cheap tools the most worn go, and never one that's enchanted or named
    if (isCommonTool(name) || travelBoat(name)) {
      for (let i = 0; i < n; i++) {
        const tool = plainOnes(bot.inventory.items(), name)[0];
        if (!tool) break;
        const tossed = await tossing(tool, tool.count);
        if (!tossed.ok) {
          console.log(`Couldn't throw away ${name}: ${describeFailure(tossed)}`);
          break;
        }
      }
    } else if (n > 0) await discard(name, n);
    const went = Math.min(n, before - carried(name));
    if (went > 0) thrown.push({ name, count: went });
  }
  return thrown;
}

// Snowballs to a snow block (its own grid makes them, no table)
const BALLS_A_BLOCK = 4;

/**
 * Packs the snowballs it carries into snow blocks, as many as its limit for
 * them still takes: a sixteenth of the room in its bag and its chests (a
 * shovel through snow gives a stack of 16 in no time). A craft needs a slot
 * for what it makes: with none free, its smallest lot of snowballs goes
 * first. How many blocks it made.
 */
export async function packSnow(): Promise<number> {
  const stacks = (name: string): Item[] => bot.inventory.items().filter((i) => i.name === name);
  const carried = (name: string): number => stacks(name).reduce((n, i) => n + i.count, 0);
  const room = (KEEP.others["snow_block"] ?? 0) - carried("snow_block") - storedPlain("snow_block");
  const blocks = Math.min(Math.floor(carried("snowball") / BALLS_A_BLOCK), room);
  if (blocks <= 0 || isCommandCancelled()) return 0;
  const most = bot.registry.itemsByName["snow_block"]?.stackSize ?? 64;
  if (bot.inventory.emptySlotCount() === 0 && !stacks("snow_block").some((i) => i.count < most)) {
    const least = stacks("snowball").sort((a, b) => a.count - b.count)[0]!;
    await throwAway([{ name: "snowball", count: least.count }]);
    if (bot.inventory.emptySlotCount() === 0) return 0;
  }
  const before = carried("snow_block");
  const { craftNow } = await import("./craftPlanner");
  await craftNow("snow_block", Math.min(blocks, Math.floor(carried("snowball") / BALLS_A_BLOCK)));
  const made = carried("snow_block") - before;
  if (made > 0) console.log(`Snow: packed ${made * BALLS_A_BLOCK} snowballs into ${made} snow block${made === 1 ? "" : "s"}.`);
  return made;
}

// Blocks to get about with: some always stay
const TO_WALK_WITH = /^(cobblestone|cobbled_deepslate|dirt)$/;

/** Only ordinary excavated stone may give up a slot for lighting. Keep
 * enough blocks for crossing gaps even when the next drop is coal. */
export function spareTunnelStone(items: ReadonlyArray<Pick<Item, "name" | "count" | "nbt">>) {
  const blocks = items.filter((i) => TO_WALK_WITH.test(i.name)).reduce((n, i) => n + i.count, 0);
  return items.filter(({ name, count }) =>
    (isStone(name) || name in KEEP.rock) && !neverThrown(name) && !gathering.has(name) &&
    !items.some((i) => i.name === name && i.nbt) &&
    (!TO_WALK_WITH.test(name) || blocks - count >= KEEP.blocksToWalkWith)
  ).sort((a, b) => a.count - b.count || Number(TO_WALK_WITH.test(a.name)) - Number(TO_WALK_WITH.test(b.name)))[0];
}

/**
 * The stack it can best do without, or null: never anything worth going back
 * for, food, gear (but a tool it has a better one of), its last blocks, or
 * what's never thrown away.
 * The cheapest kind first, the smallest stack of it. Pure over the catalog.
 */
export function leastNeeded<T extends { name: string; count: number }>(items: T[]): T | null {
  const c = catalog();
  const blocks = items.filter((i) => TO_WALK_WITH.test(i.name)).reduce((n, i) => n + i.count, 0);
  const outdone = (i: T): boolean => {
    const kind = c.toolKind(i.name);
    return kind !== null && items.some((o) => c.toolKind(o.name) === kind && c.toolTier(o.name) > c.toolTier(i.name));
  };
  const spare = (i: T): boolean =>
    !neverThrown(i.name) && lootWorth({ [i.name]: 1 }) === 0 && itemValue(i.name) < 3 && (!isKept(i.name) || outdone(i)) && !(TO_WALK_WITH.test(i.name) && blocks - i.count < KEEP.blocksToWalkWith);
  return items.filter(spare).sort((a, b) => itemValue(a.name) - itemValue(b.name) || a.count - b.count)[0] ?? null;
}

/** Throws away the stack it can best do without, away from `from` (what it's about to pick up). True when it went. */
export async function throwLeastNeeded(from: Vec3): Promise<boolean> {
  const stack = leastNeeded<Item>(bot.inventory.items());
  if (!stack) return false;
  const me = bot.entity.position;
  const far = Math.hypot(me.x - from.x, me.z - from.z);
  if (far < 0.5) await faceOpenSpace();
  else await turnTo(me.offset(((me.x - from.x) / far) * THROW, 1.6, ((me.z - from.z) / far) * THROW));
  const thrown = await tossing(stack, stack.count);
  if (thrown.ok) console.log(`Threw away ${stack.count} ${stack.name.replace(/_/g, " ")} to make room.`);
  return thrown.ok;
}

// How near a house it throws nothing away (its ring and the space cleared round it)
const BY_A_HOUSE = 6;

/**
 * Throws away what it carries over its limits, here. Not at home or by
 * one of its houses: there it would pick it all up again (its chests' cleaning takes it outside). How
 * many went.
 */
export async function throwSurplus(keep: string[] = []): Promise<number> {
  const { atHome } = await import("./building");
  if (atHome()) return 0;
  // Nor on or round one of its houses, the one it builds too: it walks all
  // over there and picked what it threw up again, stack after stack
  const { byMyHouse } = await import("../building/project");
  if (bot.entity && byMyHouse(bot.entity.position.floored(), BY_A_HOUSE)) return 0;
  const thrown = await throwAway(surplusCarried(keep));
  if (thrown.length > 0) console.log(`Over my limits: threw away ${thrown.map((s) => `${s.count} ${s.name.replace(/_/g, " ")}`).join(", ")}.`);
  return thrown.reduce((n, s) => n + s.count, 0);
}
