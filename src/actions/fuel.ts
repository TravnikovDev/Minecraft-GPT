// Path: src/actions/fuel.ts
// What its furnaces burn (owner, 2026-11-28: "it's fine to use planks for
// the furnace when there's a lot of wood in the inventory or the chests").
// With plenty of wood, planks go in first and the coal is kept for torches;
// otherwise coal, then charcoal, then planks and logs as before.

import { bot } from "../core/body";
import { catalog } from "../core/catalog";
import { CARRIED_LOGS, storedInReach, tally } from "./storage";

// Planks' worth of spare wood (beyond its 20-log stock) that counts as "a lot"
export const WOOD_PLENTY = 64;
// Items each fuel smelts
export const SMELTS_PER = { coal: 8, charcoal: 8, planks: 1.5, logs: 1.5 } as const;

/** Its wood, in planks: carried planks and logs, and what its chests hold. */
export type WoodCounts = { planks: number; logs: number; storedPlanks: number; storedLogs: number };

/** Planks' worth of wood beyond its carried 20-log stock (a log makes 4 planks). Pure. */
export function spareWood(c: WoodCounts): number {
  return c.planks + 4 * Math.max(0, c.logs - CARRIED_LOGS) + c.storedPlanks + 4 * c.storedLogs;
}

/** True with a lot of spare wood about (bag and chests). Pure. */
export const woodPlenty = (c: WoodCounts): boolean => spareWood(c) >= WOOD_PLENTY;

/** Fuel kinds in the order it burns them. Pure. */
export function fuelOrder(plenty: boolean): Array<keyof typeof SMELTS_PER> {
  return plenty ? ["planks", "coal", "charcoal", "logs"] : ["coal", "charcoal", "planks", "logs"];
}

/** Matches an item to a fuel kind. */
export function isFuelKind(name: string, kind: keyof typeof SMELTS_PER): boolean {
  if (kind === "planks") return catalog().isPlanks(name) && catalog().burns(name);
  if (kind === "logs") return catalog().isLog(name) && catalog().burns(name);
  return name === kind;
}

/**
 * A wooden tool it has a better one of the same kind of (an old axe, a
 * pickaxe...), or null: burned as furnace fuel, one at a time (tools don't
 * stack; each smelts one item). Pure over the catalog.
 */
export function oldWoodenTool(items: Array<{ name: string }>): string | null {
  const c = catalog();
  for (const i of items) {
    const kind = i.name.startsWith("wooden_") ? c.toolKind(i.name) : null;
    if (kind && items.some((o) => c.toolKind(o.name) === kind && c.toolTier(o.name) > c.toolTier(i.name))) return i.name;
  }
  return null;
}

/**
 * The planks to burn, out of what it carries: the kind that covers `want`
 * (or the most of it), counting its planks and the planks its logs of that
 * kind make, and of those the one it has most planks of. Its stock of logs
 * (CARRIED_LOGS) and the logs going in the furnace (`smelting`) aren't
 * touched. `total`: how many there are in all, `make`: how many of them to
 * make. Null when it has none. Pure over the catalog.
 */
export function planksToBurn(
  items: Array<{ name: string; count: number }>,
  want: number,
  smelting: { name: string; count: number } | null = null
): { name: string; total: number; make: number } | null {
  const c = catalog();
  const planks = new Map<string, number>();
  const logs = new Map<string, number>();
  const add = (to: Map<string, number>, kind: string, n: number): void => void to.set(kind, (to.get(kind) ?? 0) + n);
  for (const i of items) {
    if (!c.burns(i.name)) continue;
    const kind = c.isLog(i.name) ? c.planksFor(i.name) : null;
    if (kind) add(logs, kind, i.count);
    else if (c.isPlanks(i.name)) add(planks, i.name, i.count);
  }
  const going = smelting ? c.planksFor(smelting.name) : null;
  if (smelting && going) add(logs, going, -smelting.count);
  const spare = Math.max(0, [...logs.values()].reduce((a, b) => a + b, 0) - CARRIED_LOGS);
  const best = [...new Set([...planks.keys(), ...logs.keys()])]
    .map((name) => {
      const have = planks.get(name) ?? 0;
      const makes = 4 * Math.max(0, Math.min(logs.get(name) ?? 0, spare));
      return { name, have, total: have + makes, make: Math.min(makes, 4 * Math.ceil(Math.max(0, want - have) / 4)) };
    })
    .filter((k) => k.total > 0)
    .sort((a, b) => Math.min(b.total, want) - Math.min(a.total, want) || b.have - a.have)[0];
  return best ? { name: best.name, total: best.total, make: best.make } : null;
}

/** The live counts of its wood. */
export function woodNow(): WoodCounts {
  const items = bot.inventory.items();
  const sum = (test: (n: string) => boolean): number => items.filter((i) => test(i.name)).reduce((n, i) => n + i.count, 0);
  return {
    planks: sum((n) => catalog().isPlanks(n)),
    logs: sum((n) => catalog().isLog(n)),
    storedPlanks: storedInReach("planks"),
    storedLogs: storedInReach("logs"),
  };
}

/**
 * A furnace holds one fuel at a time. Prefer a full batch, using the usual
 * order to break ties. Only burn logs when there is no other fuel.
 */
export function pickFuel(items: number, input: string | null = null, existing?: string, keep: string[] = []): { name: string; amount: number } | null {
  const carried = tally(bot.inventory.items());
  let best: { name: string; amount: number } | null = null;
  let most = 0;
  // Spending one coal or charcoal on one log leaves the fuel stock unchanged.
  const singleLog = items === 1 && input !== null && catalog().makesCharcoal(input);
  for (const kind of fuelOrder(singleLog || woodPlenty(woodNow()))) {
    if (kind === "logs" && best) break;
    for (const [name, count] of carried) {
      if (name === input || keep.includes(name) || (existing && name !== existing) || !isFuelKind(name, kind)) continue;
      const smelts = count * SMELTS_PER[kind];
      if (smelts >= items) return { name, amount: Math.ceil(items / SMELTS_PER[kind]) };
      if (smelts > most) {
        best = { name, amount: count };
        most = smelts;
      }
    }
  }
  return best;
}
