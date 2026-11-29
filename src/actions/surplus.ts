// Path: src/actions/surplus.ts
// Throwing away what it carries over its limits (core/stockLimits), where
// it stands, instead of carrying it to a chest.

import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { knownBlock, lookAt } from "../core/primitives";
import { carriedSurplus } from "../core/stockLimits";
import { isCommandCancelled } from "../core/commandContext";
import { discard } from "./inventory";
import { storedOwn, tally, type Wanted } from "./storage";

/** What it carries over its limits now, `keep` (what its job needs) aside. */
export function surplusCarried(keep: string[] = []): Array<{ name: string; count: number }> {
  return [...tally(bot.inventory.items())]
    .filter(([name]) => !keep.includes(name))
    .map(([name, n]) => ({ name, count: carriedSurplus(name, n, storedOwn(name)) }))
    .filter((s) => s.count > 0);
}

const WAYS = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];
const THROW = 5; // how far a thrown item can get

/** Turns to where there's the most open space, so what it throws doesn't land at its feet (and back in its bag). */
async function faceOpenSpace(): Promise<void> {
  const feet = bot.entity.position.floored();
  const openFor = (d: Vec3): number => {
    for (let i = 1; i <= THROW; i++) {
      const at = feet.plus(d.scaled(i));
      if ([at, at.offset(0, 1, 0)].some((p) => knownBlock(p)?.boundingBox !== "empty")) return i - 1;
    }
    return THROW;
  };
  const best = [...WAYS].sort((a, b) => openFor(b) - openFor(a))[0]!;
  await lookAt(bot.entity.position.plus(best.scaled(THROW)).offset(0, 1.6, 0));
}

/** Throws these away, away from itself (or `toward` somewhere it won't come by). What really went. */
export async function throwAway(what: Wanted[], toward?: Vec3): Promise<Array<{ name: string; count: number }>> {
  const carried = (name: string): number => bot.inventory.items().filter((i) => i.name === name).reduce((n, i) => n + i.count, 0);
  if (what.length === 0) return [];
  if (toward) await lookAt(toward);
  else await faceOpenSpace();
  const thrown: Array<{ name: string; count: number }> = [];
  for (const { name, count } of what) {
    if (isCommandCancelled()) break;
    const before = carried(name);
    const n = Math.min(count ?? before, before);
    if (n > 0) await discard(name, n);
    if (carried(name) < before) thrown.push({ name, count: before - carried(name) });
  }
  return thrown;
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
