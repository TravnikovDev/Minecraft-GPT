// Path: src/actions/recovery.ts
// Recovery after death: remembers where the bot died (items stay on the ground
// for 5 minutes), and helpers for getting back on its feet afterwards.

import { mobsOut } from "../core/daylight";
import { currentWorldId, getMemory } from "../managers/persistenceManager";
import { Vec3 } from "vec3";
import { catalog } from "../core/catalog";
import { bot } from "../core/body";
import { lootWorth, VALUABLE } from "../core/lootWorth";
import { nearMonument } from "../core/monuments";
import { shelter } from "../skills/capabilities";
import { fixDeathItems, loadDeath, loadDeaths, saveDeath, logDeath } from "../core/session";
import { allOf, itemsAtDeath, itemsNow, noteItemsDropped } from "../core/ownItems";
import { shutUnderground, underRock } from "../core/underRock";
import { isArmorPiece } from "./armor";
import { inRecoveryRange } from "../skills/endgame/geometry";

/** Dropped items despawn after 5 minutes in loaded land (the clock stops where no one is near). */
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
  /** How often it has died since, going back for them. */
  tries?: number;
  /** Under ground with no way to just walk out; undefined: not known (a death from before this was kept). */
  under?: boolean;
  /** Died in lava: what it dropped burned at once, there's nothing to go back for. */
  burned?: boolean;
  /** How long its spot has been in loaded land while it was here (ms): at 5 minutes, what it dropped is gone. */
  ticked?: number;
}

let lastDeath: DeathRecord | null = null;
// The newest death (the one above can be an earlier one that dropped more)
let newest: DeathRecord | null = null;
let loadedFromSession = false;
// An earlier death with valuable things still lying there (it died again before it got them): gone back for once the newest is seen to
let older: DeathRecord | null = null;
// The world the death above is from: each world has its own memory, and a
// reconnect to another world (a new one) never sends it after the old one's things
let deathWorld: string | null = null;

/** Forgets the death held in memory here when it's from another world than the one it's in. */
function sameWorld(): void {
  const w = currentWorldId();
  if (w === deathWorld) return;
  deathWorld = w;
  lastDeath = null;
  newest = null;
  older = null;
  loadedFromSession = false;
  recoveryPending = false;
}
let recoveryPending = false;

/** True when the bot is in lava (feet or head). */
function inLava(): boolean {
  const pos = bot.entity?.position;
  if (!pos) return false;
  if ((bot.entity as { isInLava?: boolean }).isInLava) return true;
  return [0, 1].some((up) => bot.blockAt(pos.offset(0, up, 0))?.name === "lava");
}

/** Called on the 'death' event: remember where and when. */
export function recordDeath(): void {
  const pos = bot.entity?.position;
  if (!pos) return;
  sameWorld();
  const had = itemsAtDeath();
  // In lava what it drops burns: nothing of it is left to get
  const burned = inLava();
  const items = burned ? {} : had;
  newest = {
    position: pos.clone(),
    dimension: String(bot.game?.dimension ?? "overworld"),
    at: Date.now(),
    itemCount: Object.values(items).reduce((n, k) => n + k, 0),
    items,
    under: shutUnderground(pos),
    ...(burned ? { burned: true } : {}),
  };
  // Dead again by where it just died, going back: a try, for that death and
  // this one, so it stops after MOST_TRIES (with a witch camped there it
  // died five times in four minutes, unarmed)
  const before = getLastDeath();
  if (before && before.dimension === newest.dimension && newest.at - before.at < ITEM_DESPAWN_MS && before.position.distanceTo(newest.position) <= SAME_FIGHT) {
    newest.tries = (before.tries ?? 0) + 1;
    before.tries = newest.tries;
    if (older && older.position.distanceTo(newest.position) <= SAME_FIGHT) older.tries = newest.tries;
  }
  // Usually the newest death's things: an earlier death's, worth more, kept it
  // walking back there while the newest lay by the cliff it had just fallen
  // from (and what's left of the earlier one may be gone, or picked up)
  // (what earlier ones dropped, if it's worth going back for and still lies
  // there, isn't forgotten for the newest: of two, the one worth more. Its
  // second death in a row on the way back kept the first one's scraps and
  // forgot the diamond gear)
  const still = [lastDeath, older].filter((d): d is DeathRecord => d !== null && !d.burned && d.dimension === newest!.dimension && !stale(d) && (d.tries ?? 0) < MOST_TRIES && lootWorth(d.items) >= VALUABLE);
  older = still.sort((a, b) => lootWorth(b.items) - lootWorth(a.items))[0] ?? null;
  // Dying empty-handed on the crossing leaves the original pile and its
  // loaded time unchanged. The diary still records the new death.
  const trip = getMemory().endgame;
  lastDeath = endRecoveryTarget(before, newest, !!trip?.endVisited && !trip.dragonDefeated);
  if (lastDeath === before) older = null;
  recoveryPending = true;
  loadedFromSession = true;
  void saveDeath(savedOf(lastDeath));
  void logDeath({ x: pos.x, y: pos.y, z: pos.z, dimension: newest.dimension, at: newest.at, items: had });
  void noteItemsDropped();
  console.log(`Recorded death at ${pos.floored()} with ${newest.itemCount} items${burned ? " (in lava: everything I had burned)" : ""}.`);
}

const savedOf = (d: DeathRecord): NonNullable<ReturnType<typeof loadDeath>> => ({
  x: d.position.x, y: d.position.y, z: d.position.z, dimension: d.dimension, at: d.at, itemCount: d.itemCount,
  ...(d.items ? { items: d.items } : {}), ...(d.under !== undefined ? { under: d.under } : {}), ...(d.tries ? { tries: d.tries } : {}), ...(d.burned ? { burned: true } : {}),
  // (always kept, 0 too: a death saved without it is one from before the clock)
  ticked: d.ticked ?? 0,
});

/** True once what a death dropped has lain 5 minutes in loaded land: it has vanished. Pure. */
export const despawned = (d: Pick<DeathRecord, "ticked">): boolean => (d.ticked ?? 0) >= ITEM_DESPAWN_MS;

export function recoverableEndDrop(d: DeathRecord | null): d is DeathRecord {
  return !!d && d.dimension.replace(/^minecraft:/, "") === "the_end" && !d.burned && !despawned(d) &&
    d.itemCount > 0 && inRecoveryRange(d.position.floored());
}

export function droppedEndArmor(d: DeathRecord | null): boolean {
  return recoverableEndDrop(d) && Object.entries(d.items ?? {}).some(([name, n]) => n > 0 && isArmorPiece(name));
}

export function endRecoveryTarget(before: DeathRecord | null, latest: DeathRecord, fighting = false): DeathRecord {
  if (!before || !droppedEndArmor(before)) return latest;
  // A death on the way back cannot move the pile or restart its clock.
  if (latest.dimension.replace(/^minecraft:/, "") !== "the_end") return fighting ? before : latest;
  return droppedEndArmor(latest) ? latest : before;
}

/** True while what a death dropped is ageing: its spot is in loaded land of the dimension it's in. */
export function aging(d: DeathRecord): boolean {
  if (!bot.entity || String(bot.game?.dimension ?? "overworld") !== d.dimension) return false;
  return Boolean((bot.world as unknown as { getColumnAt?: (p: Vec3) => unknown }).getColumnAt?.(d.position));
}

// How often the clock of the spot is looked at, and saved
const TICK_MS = 5_000;
const SAVE_EVERY = 6;
let ticks = 0;

/**
 * The despawn clock of what it dropped: it runs while the spot's chunk is
 * loaded round it (items only age in loaded land; the spot near its home
 * was loaded all along, and it went back for its things for half an hour
 * after they had vanished). At 5 minutes the death is forgotten, and a
 * trip back for it is stopped. Called every few seconds.
 */
export async function despawnClock(): Promise<void> {
  const d = getLastDeath();
  if (!d || d.burned || !aging(d)) return;
  d.ticked = (d.ticked ?? 0) + TICK_MS;
  if (!despawned(d)) {
    if (++ticks % SAVE_EVERY === 0) await saveDeath(savedOf(d));
    return;
  }
  console.log(`Recovery: what I dropped at ${d.position.floored()} has lain 5 minutes where the land is loaded; it has vanished, so I've given up on it.`);
  clearLastDeath();
  const { currentTask, cancelRunning } = await import("../core/arbiter");
  if (currentTask()?.name === "recoverItems") await cancelRunning("what I dropped has vanished");
}

// Died this often going back for the same things: no more by itself (an order still goes)
export const MOST_TRIES = 3;
// A death this near the one before, within its items' five minutes: the same fight
const SAME_FIGHT = 48;

// This far under its home is deep; another death this near and this lately says it's no safe place
const DEEP = 16;
const DEATH_NEAR = 48;
const DEATH_LATELY_MS = 30 * 60_000;

/** True when its things are too near to an ocean monument: never gone back for. */
export const byMonument = (death: DeathRecord): boolean => /overworld$/.test(death.dimension) && nearMonument(death.position);

/**
 * Whether it goes back for a death's things by itself: always for valuable
 * ones (until it has died for them too often), for cheap ones only where and
 * when it's safe: by day, up in the open, and not where it died shortly before.
 */
export function worthGoingBack(death: DeathRecord): boolean {
  if (despawned(death) || (death.tries ?? 0) >= MOST_TRIES || byMonument(death) || death.burned) return false;
  // In the Nether it never just walks back: that way skips its packing for
  // there (gold, golden apples); its next trip there picks up what lies by
  // where it works (skills/endgame/blazes)
  if (/nether/.test(death.dimension)) return false;
  if (lootWorth(death.items) >= VALUABLE) return true;
  // Cheap things wait for the day: out among the night's mobs with what its
  // chests gave it, it died again for a stone pickaxe (they lie there till
  // the land round them has been loaded a while)
  if (mobsOut()) return false;
  const p = death.position;
  const home = shelter();
  if (death.under || underRock(p) || (home !== null && p.y < home.y - DEEP)) return false;
  return !loadDeaths().some((d) => d.at !== death.at && Math.abs(death.at - d.at) < DEATH_LATELY_MS && d.dimension === death.dimension && Math.hypot(d.x - p.x, d.y - p.y, d.z - p.z) <= DEATH_NEAR);
}

/**
 * Just back from a death: what's still on it (the world keeps inventories)
 * wasn't dropped. Returns how many things it did drop.
 */
export async function noteWhatItKept(): Promise<number> {
  const death = newest ?? lastDeath;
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
        tries: saved.tries,
        items: saved.items,
        under: saved.under,
        ...(saved.burned ? { burned: true } : {}),
        // (one saved before the clock was kept: the time since, as the land
        // round it was loaded nearly all the while it was here)
        ticked: saved.ticked ?? Date.now() - saved.at,
      };
    }
  }
  return lastDeath;
}

export function clearLastDeath(): void {
  lastDeath = null;
  loadedFromSession = true;
  void saveDeath(null);
  // The newest is seen to: the earlier death's valuable things next, if they still lie there
  promoteOlder();
}

/**
 * The earlier death's valuable things become the ones it goes back for, when
 * they still lie there (the newest one's are cheap, or got back). True when it did.
 */
export function promoteOlder(): boolean {
  const next = older;
  older = null;
  if (!next || stale(next) || !worthGoingBack(next)) return false;
  lastDeath = { ...next, ticked: Math.max(next.ticked ?? 0, Date.now() - next.at) };
  loadedFromSession = true;
  void saveDeath(savedOf(lastDeath));
  console.log(`Recovery: what I dropped at ${next.position.floored()} earlier is still there; going back for that.`);
  return true;
}

/** True when what a death dropped has surely vanished (5 minutes since, by the clock on the wall). */
const stale = (d: DeathRecord): boolean => despawned(d) || Date.now() - d.at >= ITEM_DESPAWN_MS;

/**
 * It was there, but some of what's worth going back for is still lying
 * there: that's what the death is kept for now. Each time counts as a try,
 * so it doesn't go back for ever for what it can't get at. True when it goes
 * back for it by itself.
 */
export function keepForTheRest(death: DeathRecord, items: Record<string, number>): boolean {
  lastDeath = { ...death, items, itemCount: Object.values(items).reduce((n, k) => n + k, 0), tries: (death.tries ?? 0) + 1 };
  void saveDeath(savedOf(lastDeath));
  return worthGoingBack(lastDeath);
}

/** How many of each of a death's things it got back: what it has more of than before, up to what it lost. Pure. */
export function gotBack(lost: Record<string, number>, before: Record<string, number>, now: Record<string, number>): Record<string, number> {
  const back = Object.entries(lost).map(([name, n]) => [name, Math.min(n, Math.max(0, (now[name] ?? 0) - (before[name] ?? 0)))] as const);
  return Object.fromEntries(back.filter(([, n]) => n > 0));
}

/**
 * At startup: if the bot died shortly before it was restarted and its items
 * may still be on the ground, recovery should still happen.
 */
export function needsRecoveryAfterRestart(): boolean {
  const death = getLastDeath();
  return death !== null && !despawned(death) && Date.now() - death.at < ITEM_DESPAWN_MS;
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
