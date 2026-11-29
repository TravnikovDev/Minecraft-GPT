// Path: src/core/ownItems.ts
// Its own items, kept in this world's memory as they change: what it
// carries, what it wears, and where it was. Known after a restart and after
// a death (the server may have emptied the bag by then).

import type { Bot } from "mineflayer";
import { bot } from "./body";
import { beforeWorldChange, getMemory, updateMemory } from "../managers/persistenceManager";
import type { MemoryType } from "../schemas/types";

export type SavedItems = NonNullable<MemoryType["carried"]>;

// Changes come in bursts (a chest, a craft): written once they settle
const SAVE_AFTER_MS = 2_000;
// Slots of what it wears, and its off hand
const WORN = { head: 5, torso: 6, legs: 7, feet: 8, "off-hand": 45 } as const;

/** What it carries (bag and hotbar) and wears right now. */
export function itemsNow(body: Bot = bot): Pick<SavedItems, "items" | "worn"> {
  const items: Record<string, number> = {};
  for (const i of body.inventory?.items() ?? []) items[i.name] = (items[i.name] ?? 0) + i.count;
  const worn: Record<string, string> = {};
  for (const [where, slot] of Object.entries(WORN)) {
    const item = body.inventory?.slots?.[slot];
    if (item) worn[where] = item.name;
  }
  return { items, worn };
}

/** Everything it has on it, bag and worn, as one list. Pure. */
export function allOf(saved: Pick<SavedItems, "items" | "worn">): Record<string, number> {
  const all = { ...saved.items };
  for (const name of Object.values(saved.worn) as string[]) all[name] = (all[name] ?? 0) + 1;
  return all;
}

/** Its items as last saved in this world. */
export const savedItems = (): SavedItems | null => getMemory().carried ?? null;

/** Writes down its items and where it is. Skipped when nothing changed. */
export async function saveItemsNow(body: Bot = bot): Promise<void> {
  const p = body.entity?.position;
  if (!p || !body.inventory) return;
  const now = itemsNow(body);
  const before = savedItems();
  if (before && JSON.stringify([before.items, before.worn]) === JSON.stringify([now.items, now.worn])) return;
  const dimension = String(body.game?.dimension ?? "overworld").replace(/^minecraft:/, "");
  await updateMemory({ carried: { ...now, x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z), dimension, at: Date.now() } });
}

/**
 * What it had on it when it died: its items now, or (its bag emptied
 * already) as they were last saved.
 */
export function itemsAtDeath(): Record<string, number> {
  const now = allOf(itemsNow());
  if (Object.keys(now).length > 0) return now;
  const saved = savedItems();
  return saved ? allOf(saved) : {};
}

/** It died: what it had is kept with the death, and none of it is on it any more (what it kept is saved when it's back). */
export async function noteItemsDropped(): Promise<void> {
  const saved = savedItems();
  if (saved) await updateMemory({ carried: { ...saved, items: {}, worn: {}, at: Date.now() } });
}

/**
 * Keeps its items written down on this connection. A change waiting to be
 * saved is saved before the connection ends or another world's memory takes
 * over, and only ever in the world it's from. Returns how to stop it.
 */
export function watchOwnItems(current: Bot): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let ended = false;
  const save = (): void => {
    if (!timer) return;
    clearTimeout(timer);
    timer = null;
    // Not a bag a death emptied (that's kept with the death)
    if ((current.health ?? 0) > 0) void saveItemsNow(current);
  };
  const later = (): void => {
    if (timer || ended) return;
    timer = setTimeout(save, SAVE_AFTER_MS);
  };
  (current.inventory as unknown as { on: (e: string, f: () => void) => void }).on("updateSlot", later);
  const stopSwitch = beforeWorldChange(save);
  later();
  return () => {
    save();
    ended = true;
    stopSwitch();
  };
}
