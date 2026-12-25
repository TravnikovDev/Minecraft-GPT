// Path: src/actions/boat.ts
// Boat travel: crossing water by boat instead of swimming (about 7 blocks a
// second against 2, and no drowning).
//
// mineflayer can place a boat and get in, but it cannot row: in Java Edition
// the client moves its own boat and tells the server where it is. So this
// module drives the boat itself, sending a small boat move each tick along a
// route planned over the water surface. The server checks every move, so the
// boat only goes at normal rowing speed and land stops it; when the server
// corrects the boat's position, the driver adopts the corrected one.

import { AsyncLocalStorage } from "node:async_hooks";
import type { Entity } from "prismarine-entity";
import type { Item } from "prismarine-item";
import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { travelBoat } from "../core/commonTools";
import { KEEP } from "../core/limits";
import { bot } from "../core/body";
import { breathe } from "../core/chunks";
import { mayGo, monuments, wayOut, wayRound } from "../core/monuments";
import { isCommandCancelled, trackCleanup } from "../core/commandContext";
import { pathing } from "../core/plugins";
import { dismountVehicle, equipItem, goTo, hitEntity, mountEntity, REACH, useHeldItemToward } from "../core/primitives";
import { expectOk } from "../core/result";
import { isAnyReflexActive, reflexTakeovers, waitForReflexes } from "../core/reflexes";

/** Trips at least this long make the bot get a boat before it sets off. */
export const BOAT_TRIP_BLOCKS = 150;

const TICK_MS = 50;
const SPEED = 0.35; // blocks per tick, about 7 blocks a second (normal rowing)
const PLAN_BUDGET = 30_000; // water cells searched per route plan
const MAX_PLANS = 40; // re-plans per crossing as new chunks load
const STUCK_MS = 4000;
const LOOK_AHEAD = 24; // cells of its route
const AIR = new Set(["air", "cave_air", "void_air"]);

type Cell = { x: number; z: number };
type XZ = { x: number; z: number };
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const distXZ = (a: XZ, b: XZ): number => Math.hypot(a.x - b.x, a.z - b.z);

async function tell(message: string): Promise<void> {
  const { tellOwner } = await import("../managers/ownerDialog");
  tellOwner(message);
}

// --- Boat items --------------------------------------------------------------

/** True when the bot is sitting in a boat. */
export function inBoat(): boolean {
  return /boat|raft/.test(bot.vehicle?.name ?? "");
}

/** A boat to travel with: one in the inventory or the one the bot sits in. */
export function hasBoat(): boolean {
  return inBoat() || boatItem() !== null;
}

/** A boat (or raft) in the inventory, if any. */
export function boatItem(): Item | null {
  return bot.inventory.items().find((i) => travelBoat(i.name)) ?? null;
}

/**
 * Tries its nearby chests before making a boat. A walk for a boat goes
 * through the same guard as a walk for a crafting table.
 */
export async function ensureBoat(chop = true): Promise<boolean> {
  if (boatItem()) return true;
  if (gettingBoat.getStore()) return false;
  return gettingBoat.run(true, () => getBoat(chop));
}

// On its way to what a boat takes (a crafting table, trees). A walk there
// that needed a boat itself got one too, by a walk of its own, and so on
// without end: nothing else got a turn. It goes round the water
const gettingBoat = new AsyncLocalStorage<true>();

/** `chop`: trees cut for one when what it carries makes none. */
async function getBoat(chop: boolean): Promise<boolean> {
  const { keepNear, reachNow } = await import("./goToKnown");
  const { TABLE_RANGE } = await import("./crafting");
  const { takeItems, inventoryFull, storedOwnWhere } = await import("./storage");
  // Look as far as a nearby table, without widening a shorter errand.
  if (!inventoryFull()) {
    await keepNear(Math.min(reachNow(), TABLE_RANGE), () => takeItems([{ name: "boat", count: 1 }], true));
    if (isCommandCancelled()) return false;
    if (boatItem()) {
      console.log("Boat: took one from my chests.");
      return true;
    }
  }
  if (storedOwnWhere(travelBoat) >= KEEP.boats) return false;
  const { craftNow, resolveCraftable } = await import("./craftPlanner");
  const pick = (): string => resolveCraftable("boat", 1) ?? "oak_boat";
  let result = await craftNow(pick(), 1);
  if (result.ok) return true;
  const onlyLogs = result.missing.length === 1 && result.missing[0]!.name === "logs";
  if (!onlyLogs || !chop || isCommandCancelled()) return false;
  const { gatherWood } = await import("./gatherWood");
  await gatherWood(Math.max(3, result.missing[0]!.count), 32);
  if (isCommandCancelled()) return false;
  result = await craftNow(pick(), 1);
  return result.ok && boatItem() !== null;
}

// --- The water surface -------------------------------------------------------

type CellState = "water" | "land" | "low" | "unknown";

/** The boat fits under a low walkway where the rider's head would hit it. */
function cellState(x: number, z: number, y: number): CellState {
  const block = bot.blockAt(new Vec3(x, y, z));
  if (!block) return "unknown";
  if (block.name !== "water") return "land";
  for (const dy of [1, 2]) {
    const above = bot.blockAt(new Vec3(x, y + dy, z));
    if (!above) return "unknown";
    if (!AIR.has(above.name)) return dy === 1 ? "land" : "low";
  }
  return "water";
}

/** Height of the water surface in a column near height `aroundY`, or null. */
function surfaceAt(x: number, z: number, aroundY: number): number | null {
  for (let y = Math.floor(aroundY) + 3; y >= Math.floor(aroundY) - 8; y--) {
    const block = bot.blockAt(new Vec3(x, y, z));
    if (!block) return null;
    if (AIR.has(block.name)) continue;
    return block.name === "water" ? y : null;
  }
  return null;
}

/** True for open water at `x`, `z`, near height `aroundY` (not loaded: not known to be). */
export const isOpenWater = (x: number, z: number, aroundY: number): boolean => surfaceAt(Math.floor(x), Math.floor(z), aroundY) !== null;

/**
 * True when much of the way toward the target (the next ~30 blocks) is water,
 * starting close by, so a boat would be worth it.
 */
export function waterAhead(target: XZ): boolean {
  const pos = bot.entity.position;
  const d = distXZ(pos, target);
  if (d < 16) return false;
  const ux = (target.x - pos.x) / d;
  const uz = (target.z - pos.z) / d;
  let water = 0;
  let samples = 0;
  let firstWaterAt: number | null = null;
  for (let s = 3; s <= Math.min(30, d); s += 3) {
    const level = surfaceAt(Math.floor(pos.x + ux * s), Math.floor(pos.z + uz * s), pos.y);
    samples++;
    if (level !== null) {
      water++;
      firstWaterAt ??= s;
    }
  }
  return samples > 0 && water / samples >= 0.5 && firstWaterAt !== null && firstWaterAt <= 12;
}

// --- Route planning over water -------------------------------------------------

type Route = {
  cells: Cell[]; // from the start cell to the best cell
  best: Cell; // the reachable water cell closest to the target
  exhausted: boolean; // the whole body of water was searched (best is final)
};

/** A small binary heap keyed by f-score. */
class Heap {
  private items: Array<{ f: number; key: string }> = [];
  get size(): number {
    return this.items.length;
  }
  push(item: { f: number; key: string }): void {
    const a = this.items;
    a.push(item);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p]!.f <= a[i]!.f) break;
      [a[p], a[i]] = [a[i]!, a[p]!];
      i = p;
    }
  }
  pop(): { f: number; key: string } | undefined {
    const a = this.items;
    const top = a[0];
    const last = a.pop();
    if (a.length > 0 && last) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && a[l]!.f < a[m]!.f) m = l;
        if (r < a.length && a[r]!.f < a[m]!.f) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i]!, a[m]!];
        i = m;
      }
    }
    return top;
  }
}

/** A boat centred in one block sticks into the eight blocks around it. */
function roomForBoat(x: number, z: number, state: (x: number, z: number) => CellState): boolean {
  if (state(x, z) !== "water") return false;
  for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
    if ((dx || dz) && state(x + dx, z + dz) !== "water") return false;
  }
  return true;
}

/** Other hulls that overlap this boat vertically, including boats with chests. */
function otherBoats(boat: Entity): Entity[] {
  return Object.values(bot.entities).filter((e) => e.id !== boat.id && /boat|raft/.test(e.name ?? "") &&
    e.position.y < boat.position.y + boat.height && boat.position.y < e.position.y + e.height);
}

/**
 * A* over open water cells at height y, toward the target. Cells next to land
 * cost more, so the boat keeps off the shore where it can. Returns the route
 * to the reachable cell closest to the target.
 */
async function planWaterRoute(boat: Entity, target: XZ, y: number, reach = 2, stop?: () => boolean): Promise<Route | null> {
  const connection = bot;
  const start = boat.position.floored();
  const destination = { x: target.x, z: target.z };
  const known = monuments();
  const key = (c: Cell): string => `${c.x},${c.z}`;
  const parse = (k: string): Cell => {
    const [x, z] = k.split(",").map(Number);
    return { x: x!, z: z! };
  };
  const states = new Map<string, CellState>();
  // A moored boat can cover parts of several water cells. Leave the same
  // clearance round them as round a bank, including at the last stop.
  for (const other of otherBoats(boat)) {
    const p = other.position;
    const r = other.width / 2;
    for (let x = Math.floor(p.x - r); x < p.x + r; x++)
      for (let z = Math.floor(p.z - r); z < p.z + r; z++) states.set(key({ x, z }), "land");
  }
  let sawUnknown = false;
  const state = (x: number, z: number): CellState => {
    const k = `${x},${z}`;
    let s = states.get(k);
    if (s === undefined) {
      // (no nearer to an ocean monument than it may be)
      s = known.length > 0 && !mayGo(known, { x, z }, start) ? "land" : cellState(x, z, y);
      states.set(k, s);
      if (s === "unknown") sawUnknown = true;
    }
    return s;
  };
  const room = new Map<string, boolean>();
  const fits = (x: number, z: number): boolean => {
    const k = `${x},${z}`;
    let clear = room.get(k);
    if (clear === undefined) {
      clear = roomForBoat(x, z, state);
      room.set(k, clear);
    }
    return clear;
  };
  const h = (c: Cell): number => distXZ({ x: c.x + 0.5, z: c.z + 0.5 }, destination);

  const startKey = key(start);
  const g = new Map<string, number>([[startKey, 0]]);
  const from = new Map<string, string>();
  const open = new Heap();
  open.push({ f: h(start), key: startKey });
  let bestKey = startKey;
  let bestH = h(start);
  let expanded = 0;
  while (open.size > 0 && expanded < PLAN_BUDGET) {
    // A distant shore can take the entire search budget. Let the server's
    // updates and the bot's reflexes run between batches of water cells.
    if (expanded % 64 === 0) {
      if (expanded) await breathe();
      if (bot !== connection || bot.vehicle !== boat || isCommandCancelled() || stop?.()) return null;
    }
    const { key: k } = open.pop()!;
    const c = parse(k);
    expanded++;
    const hc = h(c);
    if (hc < bestH) {
      bestH = hc;
      bestKey = k;
    }
    if (hc < reach) break;

    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]] as const) {
      const n = { x: c.x + dx, z: c.z + dz };
      if (!fits(n.x, n.z)) continue;
      let cost = dx !== 0 && dz !== 0 ? Math.SQRT2 : 1;
      for (const [sx, sz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        if (!fits(n.x + sx, n.z + sz)) cost += 2; // hugging the shore
      }
      const nk = key(n);
      const ng = g.get(k)! + cost;
      if (ng >= (g.get(nk) ?? Infinity)) continue;
      g.set(nk, ng);
      from.set(nk, k);
      open.push({ f: ng + h(n), key: nk });
    }
  }

  const cells: Cell[] = [];
  for (let k: string | undefined = bestKey; k; k = from.get(k)) cells.unshift(parse(k));
  return { cells, best: parse(bestKey), exhausted: open.size === 0 && !sawUnknown };
}

// --- Placing, boarding, rowing, landing ----------------------------------------

/** Open water close by to launch from, preferring the target's side: a few places, not right beside one another. */
function launchSpots(target: XZ, unsafe: (p: Vec3) => boolean, maxDistance = 24): Vec3[] {
  const pos = bot.entity.position;
  const waterId = bot.registry.blocksByName["water"]?.id;
  if (waterId === undefined) return [];
  const candidates = bot
    .findBlocks({ matching: waterId, maxDistance, count: 200 })
    .filter((p) => roomForBoat(p.x, p.z, (x, z) => cellState(x, z, p.y)));
  // All the nearest water can be in range of the same trident. Sample
  // farther along this shore without sending the walker out to sea.
  const bank = candidates.find(unsafe);
  if (bank) {
    console.log(`Boat: looking for a launch away from a drowned with a trident near ${bank}.`);
    const here = pos.floored();
    for (let dx = -maxDistance; dx <= maxDistance; dx += 2) {
      for (let dz = -maxDistance; dz <= maxDistance; dz += 2) {
        const p = new Vec3(here.x + dx, bank.y, here.z + dz);
        if (p.distanceTo(pos) > maxDistance || unsafe(p)) continue;
        if (roomForBoat(p.x, p.z, (x, z) => cellState(x, z, p.y)) && landNear(p, p.y)) candidates.push(p);
      }
    }
  }
  const score = (p: Vec3): number => p.distanceTo(pos) + 0.5 * distXZ(p, target);
  const spots: Vec3[] = [];
  for (const p of candidates.sort((a, b) => score(a) - score(b))) {
    if (spots.length >= LAUNCH_TRIES) break;
    if (!unsafe(p) && spots.every((q) => q.distanceTo(p) >= 2)) spots.push(p);
  }
  return spots;
}
const LAUNCH_TRIES = 3;

/** Waits for a boat entity to appear near a spot. */
function waitForBoat(near: Vec3, timeoutMs: number): Promise<Entity | null> {
  return new Promise((resolve) => {
    const onSpawn = (entity: Entity): void => {
      if (!/boat|raft/.test(entity.name ?? "")) return;
      if (entity.position.distanceTo(near) > 4) return;
      cleanup();
      resolve(entity);
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve(null);
    }, timeoutMs);
    const cleanup = (): void => {
      clearTimeout(timer);
      bot.off("entitySpawn", onSpawn);
    };
    bot.on("entitySpawn", onSpawn);
  });
}

/** Waits for a mineflayer event, or gives up after a timeout. */
function waitFor(event: "mount" | "dismount", timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (ok: boolean): void => {
      clearTimeout(timer);
      bot.off(event, onEvent);
      resolve(ok);
    };
    const onEvent = (): void => done(true);
    const timer = setTimeout(() => done(false), timeoutMs);
    bot.on(event, onEvent);
  });
}

/** Walks to the water, puts the boat on it and gets in. Returns the boat. */
async function launchBoat(target: XZ): Promise<{ boat: Entity; surfaceY: number } | null> {
  const { throwsTridents } = await import("./combatReflex");
  let spots: Vec3[] = [];
  for (let attempt = 0; attempt < LAUNCH_TRIES; attempt++) {
    await waitForReflexes(isCommandCancelled);
    if (isCommandCancelled() || !bot.entity || bot.vehicle) break;
    const drowned = Object.values(bot.entities).filter(throwsTridents);
    const unsafe = (p: Vec3) => drowned.some(e => e.position.distanceTo(p) < 16);
    if (!spots.length || unsafe(spots[0]!)) spots = launchSpots(target, unsafe);
    const water = spots.shift();
    if (!water) break;
    const before = reflexTakeovers();
    const interrupted = () => isAnyReflexActive() || reflexTakeovers() !== before || unsafe(water);
    const launched = await launchAt(water, interrupted);
    if (launched) return launched;
    if (!boatItem()) break; // it's out there somewhere, or broken
    if (interrupted()) spots = [];
    else if (!spots.length) break;
  }
  return null;
}

/** A bridge built to reach the boat can put a block through the rider's head. */
function approachBoat(at: Vec3, range: number, stopWhen?: () => boolean) {
  const near = new pf.goals.GoalNear(at.x, at.y, at.z, range);
  return pathing.withRules({ scafoldingBlocks: [] }, () => goTo(near, { stopWhen }));
}

async function launchAt(water: Vec3, interrupted: () => boolean): Promise<{ boat: Entity; surfaceY: number } | null> {
  const item = boatItem();
  if (!item) return null;

  if (bot.entity.position.distanceTo(water.offset(0.5, 1, 0.5)) > 3.5) {
    try {
      expectOk(await approachBoat(water.offset(0, 1, 0), 3, interrupted));
    } catch (error) {
      console.log(`Boat: couldn't get to the water at ${water} (${(error as Error).message}).`);
      return null;
    }
  }
  if (isCommandCancelled() || interrupted() || !roomForBoat(water.x, water.z, (x, z) => cellState(x, z, water.y))) return null;

  const inHand = await equipItem(item.name, "hand");
  const ready = () => !isCommandCancelled() && !interrupted() && bot.heldItem?.name === item.name;
  if (!inHand.ok || !ready()) return null;
  const spawned = waitForBoat(water.offset(0.5, 1, 0.5), 3000);
  // The server places the boat where it thinks the bot looks: only once it
  // has been told of the turn (used at once, it may still go by the old
  // look)
  if (!(await useHeldItemToward(water.offset(0.5, 0.9, 0.5), ready)).ok) return null;
  const boat = await spawned;
  if (!boat) {
    console.log(`Boat: placing it on the water at ${water} failed.`);
    return null;
  }

  await sleep(800); // let it settle on the water
  if (!(await board(boat, water.y))) {
    console.log("Boat: couldn't get into the boat.");
    await pickUpBoat(boat);
    return null;
  }
  return { boat, surfaceY: water.y };
}

/** Try from the bank first. Only move closer if the server refuses or the boat drifted away. */
async function board(boat: Entity, surfaceY: number): Promise<boolean> {
  for (let attempt = 0; attempt < 3 && !bot.vehicle && !isCommandCancelled(); attempt++) {
    if (bot.entity.position.distanceTo(boat.position) > (attempt === 0 ? REACH : 2.5)) {
      const walked = await approachBoat(boat.position, 2);
      if (!walked.ok) break;
    }
    const at = boat.position.floored();
    if (isCommandCancelled() || bot.entities[boat.id] !== boat || cellState(at.x, at.z, surfaceY) !== "water") break;
    if ((await mountEntity(boat)).ok) break;
  }
  return bot.vehicle === boat;
}

/** The boat the bot is already sitting in (e.g. the owner put it there). */
function boardedBoat(): { boat: Entity; surfaceY: number } | null {
  const boat = bot.vehicle;
  if (!boat) return null;
  const surfaceY = surfaceAt(Math.floor(boat.position.x), Math.floor(boat.position.z), boat.position.y + 1);
  return surfaceY === null ? null : { boat, surfaceY };
}

/** An empty boat floating nearby (e.g. one the owner left), boarded if found. */
async function boardNearbyBoat(): Promise<{ boat: Entity; surfaceY: number } | null> {
  const boat = bot.nearestEntity(
    (e) => /boat|raft/.test(e.name ?? "") && e.passengers.length === 0 && e.position.distanceTo(bot.entity.position) < 10
  );
  if (!boat) return null;
  const at = boat.position.floored();
  const y = surfaceAt(at.x, at.z, at.y + 1);
  if (y === null || !(await board(boat, y))) return null;
  return boardedBoat();
}

/** A bridge overhead stops the boat but leaves open water below it. */
function landNear(at: Vec3, y: number): boolean {
  const surface = new Vec3(Math.floor(at.x), y, Math.floor(at.z));
  for (let dx = -LANDING; dx <= LANDING; dx++)
    for (let dz = -LANDING; dz <= LANDING; dz++) {
      if (Math.hypot(dx, dz) > LANDING) continue;
      const p = surface.offset(dx, 0, dz);
      if (bot.blockAt(p)?.boundingBox === "block" && mayGo(monuments(), p, at)) return true;
    }
  return false;
}
const LANDING = 5;

type RowResult = "done" | "stuck" | "cancelled" | "lost" | "monument" | "boat";

/** Rows the boat through the route's cells, one small move per tick. */
async function rowAlong(boat: Entity, cells: Cell[], boatY: number, stop?: () => boolean): Promise<RowResult> {
  let pos = boat.position.clone();
  let corrections = 0;
  let corrected: Vec3 | undefined;
  const onServerMove = (packet: { x: number; y: number; z: number }): void => {
    pos = new Vec3(packet.x, packet.y, packet.z); // the server corrected us
    corrections++;
    corrected = pos;
  };
  bot._client.on("vehicle_move", onServerMove);
  let lastProgressAt = Date.now();
  try {
    for (let i = 1; i < cells.length; ) {
      if (isCommandCancelled() || stop?.()) return "cancelled";
      if (!bot.vehicle) return "lost";
      // One it has only just found out about, on its way: another way, at once
      if (!mayGo(monuments(), cells[Math.min(i + LOOK_AHEAD, cells.length - 1)]!, pos)) return "monument";

      // Look ahead only as far as the next bend. Cutting across it can
      // take the rider under the very block the route goes round.
      const near = cells[i]!;
      const prev = cells[i - 1]!;
      let ahead = i;
      while (ahead < i + 2 && ahead + 1 < cells.length) {
        const a = cells[ahead]!;
        const b = cells[ahead + 1]!;
        if (b.x - a.x !== near.x - prev.x || b.z - a.z !== near.z - prev.z) break;
        ahead++;
      }
      const wp = cells[ahead]!;
      const tx = wp.x + 0.5;
      const tz = wp.z + 0.5;
      const dx = tx - pos.x;
      const dz = tz - pos.z;
      const d = Math.hypot(dx, dz);
      if ((ahead > i && Math.hypot(near.x + 0.5 - pos.x, near.z + 0.5 - pos.z) < 1.2) || d < 0.3) {
        // Following a bend can take the boat farther from the landing for a while.
        lastProgressAt = Date.now();
        i++;
        continue;
      }

      const step = Math.min(SPEED, d);
      const nx = pos.x + (dx / d) * step;
      const nz = pos.z + (dz / d) * step;
      // A boat at the far bank may only come into view during the crossing.
      // If the server puts us back beside it, plan again from that position.
      if (pos === corrected && otherBoats(boat).some((other) => {
        const clearance = (boat.width + other.width) / 2;
        return Math.abs(nx - other.position.x) < clearance && Math.abs(nz - other.position.z) < clearance;
      })) {
        boat.position.set(pos.x, pos.y, pos.z);
        bot.entity.position.set(pos.x, pos.y, pos.z);
        return "boat";
      }
      const yaw = (-Math.atan2(dx, dz) * 180) / Math.PI;
      bot._client.write("vehicle_move", { x: nx, y: boatY, z: nz, yaw, pitch: 0 });
      bot._client.write("steer_boat", { leftPaddle: true, rightPaddle: true });
      pos = new Vec3(nx, boatY, nz);
      boat.position.set(nx, boatY, nz);
      bot.entity.position.set(nx, boatY, nz);

      if (Date.now() - lastProgressAt > STUCK_MS) {
        console.log(`Boat: stalled at ${pos}, aiming for ${tx}, ${tz} (step ${i} of ${cells.length - 1}, ${corrections} corrections${corrected ? `, last at ${corrected}` : ""}).`);
        return "stuck";
      }
      await sleep(TICK_MS);
    }
    return "done";
  } finally {
    bot._client.off("vehicle_move", onServerMove);
    bot._client.write("steer_boat", { leftPaddle: false, rightPaddle: false });
  }
}

/** A hull left at the bank can block the first step ashore. */
async function pickUpBoat(boat: Entity, retry = true): Promise<void> {
  // Mineflayer can leave our own rider entry behind after watchRiding
  // confirms the dismount. Any other passenger still rules out a hit.
  const empty = (): boolean => bot.entities[boat.id] === boat && !bot.vehicle && !boat.passengers.some((p) => p.id !== bot.entity.id);
  if (!empty() || boat.name?.includes("chest")) return;
  const connection = bot;
  const before = reflexTakeovers();
  const interrupted = () => isAnyReflexActive() || reflexTakeovers() !== before;
  const { bestMeleeWeapon } = await import("./combat");
  const weapon = bestMeleeWeapon(bot.inventory.items());
  // Repeated weak hits wear off between swings. Give a sword or axe
  // time to charge, including after switching slots.
  const armed = weapon && !isAnyReflexActive() && (await equipItem(weapon.name, "hand")).ok;
  const charge = armed ? (weapon.name.endsWith("_axe") ? 1300 : 700) : 0;
  for (let hit = 0; hit < (armed ? 3 : 12) && empty() && !interrupted(); hit++) {
    if (bot.entity.position.distanceTo(boat.position) > 3) {
      try {
        expectOk(await approachBoat(boat.position, 2));
      } catch {
        break; // drifted out of reach; leave it
      }
    }
    if (charge) await sleep(charge);
    if (!empty() || interrupted() || bot.entity.position.distanceTo(boat.position) > 3) break;
    hitEntity(boat);
    await sleep(350);
  }
  if (bot.entities[boat.id]) {
    // A fight during dismount can leave the rider standing on the hull.
    // Recheck the passengers and charge the weapon afresh once it ends.
    if (retry && interrupted()) {
      const stop = () => bot !== connection || !bot.entity || bot.health <= 0 || isCommandCancelled() || !empty();
      await waitForReflexes(stop);
      if (!stop() && !isAnyReflexActive() && bot.entity.position.distanceTo(boat.position) <= 3) {
        console.log("Boat: taking up the empty boat after a reflex at landing.");
        return pickUpBoat(boat, false);
      }
    }
    if (bot.entities[boat.id]) {
      console.log(`Boat: hull still at ${boat.position}, landing at ${bot.entity.position}, holding ${bot.heldItem?.name ?? "nothing"}.`);
      return;
    }
  }
  // An ordinary pickup can walk off to a chest while the boat floats away.
  const { collectDrops, isDroppedItem, tossing } = await import("./pickup");
  const { currentTask, Bucket } = await import("../core/arbiter");
  const { spareTunnelStone, faceOpenSpace } = await import("./surplus");
  const stop = () => bot !== connection || !bot.entity || bot.health <= 0 || isCommandCancelled() || isAnyReflexActive() || !!bot.vehicle;
  if (stop()) return;
  const looseBoat = (e: Entity) => isDroppedItem(e) && e.position.distanceTo(boat.position) <= 3 &&
    travelBoat(e.getDroppedItem?.()?.name ?? "");
  const drop = Object.values(bot.entities).find(looseBoat);
  if (drop && !boatItem() && bot.inventory.emptySlotCount() === 0 && currentTask()?.bucket === Bucket.Self) {
    const stone = spareTunnelStone(bot.inventory.items());
    if (stone) {
      await faceOpenSpace(drop.position);
      if (stop() || bot.entities[drop.id] !== drop) return;
      const slot = bot.inventory.items().find(i => i.name === stone.name && i.count === stone.count && !i.nbt);
      if (slot && !boatItem() && bot.inventory.emptySlotCount() === 0) await tossing(slot, slot.count, { wholeSlot: true });
    }
  }
  await collectDrops(6, { makeSpace: false, stopWhen: stop, leave: e => !looseBoat(e) });
}

/** Row over a nearby floating drop without getting out or heading through a bank. */
export async function rowToDrop(drop: Entity): Promise<void> {
  const trip = inBoat() && boardedBoat();
  if (!trip || isCommandCancelled() || isAnyReflexActive()) return;
  const { boat, surfaceY } = trip;
  // An item can sink, drift and float back up after the boat first reaches it.
  const until = Date.now() + 6_000;
  const stop = (): boolean => Date.now() >= until || bot.vehicle !== boat || bot.entities[drop.id] !== drop || isAnyReflexActive();
  while (!isCommandCancelled() && !stop()) {
    const distance = distXZ(boat.position, drop.position);
    if (distance > 20) return;
    if (distance > 1) {
      const route = await planWaterRoute(boat, drop.position, surfaceY, 0.75, stop);
      if (!route || stop() || route.cells.length <= 1 || route.cells.length > 24) return;
      if (await rowAlong(boat, route.cells, boat.position.y, stop) !== "done") return;
    }
    await sleep(150);
  }
}

/**
 * Crosses water toward the target by boat: walks to the water, places the
 * boat, rows along the water toward the target (re-planning as new chunks
 * load), lands at the shore closest to the target and takes the boat back.
 * Returns true if it got meaningfully closer to the target.
 */
export async function crossWaterByBoat(target: XZ, atSea?: () => Promise<void>): Promise<boolean> {
  const inBoat = /boat|raft/.test(bot.vehicle?.name ?? "");
  if (bot.vehicle && !inBoat) return false;
  const startDistance = distXZ(bot.entity.position, target);
  const launched = inBoat
    ? boardedBoat()
    : boatItem()
      ? await launchBoat(target)
      : await boardNearbyBoat();
  if (!launched) return false;
  const { boat, surfaceY } = launched;
  const boatY = boat.position.y;
  const from = { x: boat.position.x, z: boat.position.z };
  console.log(`Boat: on the water at ${boat.position.floored()}, heading for ${target.x}, ${target.z}.`);
  void tell("Taking my boat across the water.");

  try {
    for (let plan = 0; plan < MAX_PLANS; plan++) {
      const start = { x: Math.floor(boat.position.x), z: Math.floor(boat.position.z) };
      // Too near to an ocean monument: away from it first; then round it
      const out = wayOut(monuments(), start);
      const toward = out ?? wayRound(monuments(), start, target);
      const route = await planWaterRoute(boat, toward, surfaceY);
      if (!route || route.cells.length <= 1) break; // nowhere closer by water
      if (distXZ(start, boat.position.floored()) > 1) continue;
      const result = await rowAlong(boat, route.cells, boatY);
      if (result === "boat") {
        console.log("Boat: another boat in the way, planning round it.");
        continue;
      }
      if (result === "monument") {
        console.log("Boat: an ocean monument on the way; going another way.");
        continue;
      }
      if (result !== "done") {
        console.log(`Boat: rowing ended (${result}).`);
        break;
      }
      if (toward !== target && distXZ(route.best, start) > 4) continue; // a part of its way round
      if (distXZ(route.best, target) <= 4 || route.exhausted) break;
    }
    // Out on the water with nowhere to land: back to where it set off
    if (!isCommandCancelled() && bot.vehicle === boat && !landNear(boat.position, surfaceY)) {
      // An eye can be thrown here even though the rider can't get out here.
      if (atSea && distXZ(boat.position, target) <= 4 && !isAnyReflexActive()) {
        try {
          await atSea();
        } catch (error) {
          console.log("Boat: couldn't finish at the target, returning to shore.", error);
        }
      }
      console.log("Boat: no land to get out on here; going back to where I set off.");
      for (let plan = 0; plan < MAX_PLANS && bot.vehicle && distXZ(boat.position, from) > 6; plan++) {
        const route = await planWaterRoute(boat, from, surfaceY);
        if (!route || route.cells.length <= 1) break;
        if (distXZ(route.cells[0]!, boat.position.floored()) > 1) continue;
        const result = await rowAlong(boat, route.cells, boatY);
        if (result !== "done" && result !== "boat") break;
      }
    }
  } finally {
    // Getting out and taking the boat back also runs when the trip was
    // cancelled; the next command waits for it
    const landing = (async (): Promise<void> => {
      if (bot.vehicle === boat) {
        void dismountVehicle();
        await waitFor("dismount", 3000);
        await sleep(600); // the server puts the bot on the shore
      }
      await pickUpBoat(boat);
    })();
    trackCleanup(landing);
    await landing;
  }

  const gained = startDistance - distXZ(bot.entity.position, target);
  console.log(`Boat: landed at ${bot.entity.position.floored()}, ${Math.round(gained)} blocks closer.`);
  return gained > 16;
}

/**
 * Rows to a spot by boat (for "take the boat to X Z"). Returns false if there
 * was no boat, no water nearby, or no way closer by water.
 */
export async function goByBoat(target: XZ): Promise<boolean> {
  const inBoat = /boat|raft/.test(bot.vehicle?.name ?? "");
  const boatNearby = bot.nearestEntity(
    (e) => /boat|raft/.test(e.name ?? "") && e.passengers.length === 0 && e.position.distanceTo(bot.entity.position) < 10
  );
  if (!inBoat && !boatNearby && !(await ensureBoat())) return false;
  return crossWaterByBoat(target);
}
