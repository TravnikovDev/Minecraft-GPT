// Path: src/actions/surplus.ts
// Throwing away what it carries over its limits (core/stockLimits), where
// it stands, instead of carrying it to a chest.

import type { Item } from "prismarine-item";
import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { catalog } from "../core/catalog";
import { isCommonTool, plainOnes, specialTools } from "../core/commonTools";
import { lootWorth } from "../core/lootWorth";
import { knownBlock, tossStack, turnTo } from "../core/primitives";
import { KEEP } from "../core/limits";
import { carriedSurplus, limitKey, neverThrown } from "../core/stockLimits";
import { describeFailure } from "../core/result";
import { isCommandCancelled } from "../core/commandContext";
import { discard } from "./inventory";
import { tossing } from "./pickup";
import { isKept, itemValue, storedLike, storedPlain, tally, type Wanted } from "./storage";

/** What it carries over its limits now, `keep` (what its job needs) aside. */
export function surplusCarried(keep: string[] = []): Array<{ name: string; count: number }> {
  const special = specialTools(bot.inventory.items());
  // What it keeps of what shares a limit (saplings of all kinds) counts for the rest of them
  const kept = new Map<string, number>();
  const out: Array<{ name: string; count: number }> = [];
  const all = [...tally(bot.inventory.items())];
  for (const [name, n] of [...all.filter(([k]) => keep.includes(k)), ...all.filter(([k]) => !keep.includes(k))]) {
    const key = limitKey(name);
    const before = kept.get(key) ?? 0;
    const has = n - (special[name] ?? 0);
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
async function faceOpenSpace(from?: Vec3): Promise<void> {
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
    if (isCommonTool(name)) {
      for (let i = 0; i < n; i++) {
        const tool = plainOnes(bot.inventory.items(), name)[0];
        if (!tool) break;
        const tossed = await tossing(() => tossStack(tool, tool.count));
        if (!tossed.ok) {
          console.log(`Couldn't throw away ${name}: ${describeFailure(tossed)}`);
          break;
        }
      }
    } else if (n > 0) await discard(name, n);
    if (carried(name) < before) thrown.push({ name, count: before - carried(name) });
  }
  return thrown;
}

// Blocks to get about with: some always stay
const TO_WALK_WITH = /^(cobblestone|cobbled_deepslate|dirt)$/;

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
  const thrown = await tossing(() => tossStack(stack, stack.count));
  if (thrown.ok) console.log(`Threw away ${stack.count} ${stack.name.replace(/_/g, " ")} to make room.`);
  return thrown.ok;
}

/**
 * Throws away what it carries over its limits, here. Not at home: there it
 * would pick it all up again (its chests' cleaning takes it outside). How
 * many went.
 */
export async function throwSurplus(keep: string[] = []): Promise<number> {
  const { atHome } = await import("./building");
  if (atHome()) return 0;
  const thrown = await throwAway(surplusCarried(keep));
  if (thrown.length > 0) console.log(`Over my limits: threw away ${thrown.map((s) => `${s.count} ${s.name.replace(/_/g, " ")}`).join(", ")}.`);
  return thrown.reduce((n, s) => n + s.count, 0);
}
