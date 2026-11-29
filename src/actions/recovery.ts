// Path: src/actions/recovery.ts
// Recovery after death: remembers where the bot died (items stay on the ground
// for 5 minutes), and helpers for getting back on its feet afterwards.

import { currentWorldId } from "../managers/persistenceManager";
import { Vec3 } from "vec3";
import { catalog } from "../core/catalog";
import { bot } from "../core/body";
import { fixDeathItems, loadDeath, saveDeath, logDeath } from "../core/session";
import { allOf, itemsAtDeath, itemsNow, noteItemsDropped } from "../core/ownItems";
import { shutUnderground } from "../core/underRock";

/** Dropped items despawn 5 minutes after death. */
export const ITEM_DESPAWN_MS = 5 * 60 * 1000;
/** Rough walking speed for long trips including pathing detours (blocks/s). */
const TRAVEL_SPEED = 3.5;

export interface DeathRecord {
  position: Vec3;
  dimension: string;
  at: number;
  itemCount: number;
  /** What it had on it, bag and worn; undefined: not known. */
  items?: Record<string, number>;
  /** Under ground with no way to just walk out; undefined: not known (a death from before this was kept). */
  under?: boolean;
}

let lastDeath: DeathRecord | null = null;
let loadedFromSession = false;
// The world the death above is from: each world has its own memory, and a
// reconnect to another world (a new one) never sends it after the old one's things
let deathWorld: string | null = null;

/** Forgets the death held in memory here when it's from another world than the one it's in. */
function sameWorld(): void {
  const w = currentWorldId();
  if (w === deathWorld) return;
  deathWorld = w;
  lastDeath = null;
  loadedFromSession = false;
  recoveryPending = false;
}
let recoveryPending = false;

/** Called on the 'death' event: remember where and when. */
export function recordDeath(): void {
  const pos = bot.entity?.position;
  if (!pos) return;
  sameWorld();
  const items = itemsAtDeath();
  lastDeath = {
    position: pos.clone(),
    dimension: String(bot.game?.dimension ?? "overworld"),
    at: Date.now(),
    itemCount: Object.values(items).reduce((n, k) => n + k, 0),
    items,
    under: shutUnderground(pos),
  };
  recoveryPending = true;
  loadedFromSession = true;
  void saveDeath({ x: pos.x, y: pos.y, z: pos.z, dimension: lastDeath.dimension, at: lastDeath.at, itemCount: lastDeath.itemCount, items, under: lastDeath.under });
  void logDeath({ x: pos.x, y: pos.y, z: pos.z, dimension: lastDeath.dimension, at: lastDeath.at, items });
  void noteItemsDropped();
  console.log(`Recorded death at ${pos.floored()} with ${lastDeath.itemCount} items.`);
}

/**
 * Just back from a death: what's still on it (the world keeps inventories)
 * wasn't dropped. Returns how many things it did drop.
 */
export async function noteWhatItKept(): Promise<number> {
  const death = lastDeath;
  if (!death?.items) return death?.itemCount ?? 0;
  const kept = allOf(itemsNow());
  if (Object.keys(kept).length === 0) return death.itemCount;
  const items = Object.fromEntries(Object.entries(death.items).map(([name, n]) => [name, n - (kept[name] ?? 0)] as const).filter(([, n]) => n > 0));
  death.items = items;
  death.itemCount = Object.values(items).reduce((n, k) => n + k, 0);
  const saved = loadDeath();
  if (saved?.at === death.at) await saveDeath({ ...saved, items, itemCount: death.itemCount });
  await fixDeathItems(death.at, items);
  return death.itemCount;
}

/** The last death, including one saved before the bot restarted. */
export function getLastDeath(): DeathRecord | null {
  sameWorld();
  if (!lastDeath && !loadedFromSession) {
    loadedFromSession = true;
    const saved = loadDeath();
    if (saved) {
      lastDeath = {
        position: new Vec3(saved.x, saved.y, saved.z),
        dimension: saved.dimension,
        at: saved.at,
        itemCount: saved.itemCount,
        items: saved.items,
        under: saved.under,
      };
    }
  }
  return lastDeath;
}

export function clearLastDeath(): void {
  lastDeath = null;
  loadedFromSession = true;
  void saveDeath(null);
}

/**
 * At startup: if the bot died shortly before it was restarted and its items
 * may still be on the ground, recovery should still happen.
 */
export function needsRecoveryAfterRestart(): boolean {
  const death = getLastDeath();
  return death !== null && Date.now() - death.at < ITEM_DESPAWN_MS;
}

/** True once after a death, so the respawn handler starts recovery exactly once. */
export function takeRecoveryPending(): boolean {
  const pending = recoveryPending;
  recoveryPending = false;
  return pending;
}

/** Can the bot still reach its items before they despawn? */
export function canReachBeforeDespawn(death: DeathRecord): boolean {
  if (!bot.entity) return false;
  const left = ITEM_DESPAWN_MS - (Date.now() - death.at);
  const distance = bot.entity.position.distanceTo(death.position);
  return left > 0 && distance / TRAVEL_SPEED < left / 1000;
}

/** True if the bot carries a sword or axe. */
export function hasWeapon(): boolean {
  return bot.inventory.items().some((i) => catalog().isMeleeWeapon(i.name));
}

/** True if the bot carries a pickaxe. */
export function hasPickaxe(): boolean {
  return bot.inventory.items().some((i) => catalog().toolKind(i.name) === "pickaxe");
}

/** Total count of edible items carried. */
export function foodCount(): number {
  const foods = bot.registry.foodsByName ?? {};
  return bot.inventory
    .items()
    .filter((i) => foods[i.name])
    .reduce((n, i) => n + i.count, 0);
}
