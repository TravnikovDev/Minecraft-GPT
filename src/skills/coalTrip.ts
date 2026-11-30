// Path: src/skills/coalTrip.ts
// Coal from outside: hillsides, cliffs and ravines show a lot of it, and it
// only has to be walked to. Out round its home in a wide ring, looking over
// all the land in view at every stop; the best spot there is comes first, and
// all of a spot that can be got at is taken. Only coal is dug: its walks go
// over the ground (core/overGround), and dark caves are left alone.

import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import { bot } from "../core/body";
import { bagNearlyFull } from "../core/bag";
import { catalog } from "../core/catalog";
import { isCommandCancelled } from "../core/commandContext";
import { workingTime } from "../core/daylight";
import { forbiddenAt } from "../core/forbidden";
import { isProtected, liquidBehind } from "../core/movements";
import { chatter } from "../core/narrator";
import { overGround } from "../core/overGround";
import { goTo } from "../core/primitives";
import { wasStopped } from "../core/result";
import { longTripsWait } from "../actions/goToKnown";
import { travelToResult } from "../actions/movement";
import { getMemory, updateMemory } from "../managers/persistenceManager";
import { gameDay } from "../planner/diary";
import { shelter, TIER, toolTier } from "./capabilities";
import { dimensionNow } from "./endgame/state";
import { groundAt } from "./explore";
import { openToSky } from "./surfaceOres";

type P3 = { x: number; y: number; z: number };

// A trip brings at least this much when there's that much to be had
const LEAST_COAL = 64;
// The ring it walks round its home, and the one further out for when there's
// nothing left to find from the first
const RING = 96;
const RINGS = 2;
const STOPS = 8;
// How far it looks from a stop (chunks: as far as they're loaded), and from what height up
const SEE_CHUNKS = 6;
const LOWEST = 48;
const SEE_UP = 64;
// Daylight on it: out in the open, not back in a cave
const OUTSIDE_LIGHT = 8;
// Coal this near to more of it is one spot
const ONE_SPOT = 8;
// Fewer blocks than this showing aren't worth a walk, unless they're this near
const WORTH_A_WALK = 3;
const BESIDE = 32;
// Every spot costs some time, however near it is
const SPOT_COST = 24;
// Walks that fail: at one spot, and between the stops
const SPOT_FAILS = 3;
const STOP_FAILS = 3;
const MAX_MS = 8 * 60_000;
// Under this health it stops
const ENOUGH_HEALTH = 10;

const key = (p: P3): string => `${p.x},${p.y},${p.z}`;
const flat = (a: P3, b: P3): number => Math.hypot(a.x - b.x, a.z - b.z);
const carriedCoal = (): number => bot.inventory.items().filter((i) => i.name === "coal").reduce((n, i) => n + i.count, 0);
const isCoalOre = (name: string | undefined): boolean => name !== undefined && catalog().oresFor("coal").includes(name);

/** Coal that's close together, as spots. Pure. */
export function coalSpots<T extends P3>(coal: T[]): T[][] {
  const left = [...coal];
  const spots: T[][] = [];
  while (left.length > 0) {
    const spot = [left.pop()!];
    for (let i = 0; i < spot.length; i++) {
      for (let j = left.length - 1; j >= 0; j--) {
        const [a, b] = [spot[i]!, left[j]!];
        if (Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.z - b.z)) <= ONE_SPOT) spot.push(...left.splice(j, 1));
      }
    }
    spots.push(spot);
  }
  return spots;
}

/** The spot with the most coal showing for the walk to it, or null. Pure. */
export function bestSpot<T extends P3>(spots: T[][], from: P3): T[] | null {
  const near = (spot: T[]): number => Math.min(...spot.map((p) => flat(p, from)));
  const worth = (spot: T[]): number => spot.length / (near(spot) + SPOT_COST);
  return spots.filter((s) => s.length >= WORTH_A_WALK || near(s) <= BESIDE).sort((a, b) => worth(b) - worth(a))[0] ?? null;
}

/** Where it stops on its way round, from the one nearest to it on. Pure. */
export function stopsRound(home: P3, radius: number, from: P3): Array<{ x: number; z: number }> {
  const stops = Array.from({ length: STOPS }, (_, i) => {
    const angle = (i / STOPS) * 2 * Math.PI;
    return { x: Math.round(home.x + radius * Math.cos(angle)), z: Math.round(home.z + radius * Math.sin(angle)) };
  });
  const away = stops.map((s) => Math.hypot(s.x - from.x, s.z - from.z));
  const first = away.indexOf(Math.min(...away));
  return [...stops.slice(first), ...stops.slice(0, first)];
}

/**
 * All the coal showing in daylight in the land round it, but what's in
 * `left`. Read a chunk at a time, letting everything else go on in between:
 * it's a lot of blocks for one go.
 */
async function coalInView(left: Set<string>): Promise<Vec3[]> {
  const states = new Set<number>();
  for (const name of catalog().oresFor("coal")) {
    const block = bot.registry.blocksByName[name];
    for (let s = block?.minStateId ?? 0; block && s <= (block.maxStateId ?? -1); s++) states.add(s);
  }
  const world = bot.world as unknown as { getColumn: (x: number, z: number) => { getBlockStateId: (p: P3) => number } | null | undefined };
  const me = bot.entity.position.floored();
  const found: Vec3[] = [];
  for (let cx = (me.x >> 4) - SEE_CHUNKS; cx <= (me.x >> 4) + SEE_CHUNKS; cx++) {
    for (let cz = (me.z >> 4) - SEE_CHUNKS; cz <= (me.z >> 4) + SEE_CHUNKS; cz++) {
      if (isCommandCancelled() || !bot.entity) return [];
      const column = world.getColumn(cx, cz);
      if (!column) continue;
      for (let y = LOWEST; y <= me.y + SEE_UP; y++) {
        for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) if (states.has(column.getBlockStateId({ x, y, z }))) found.push(new Vec3(cx * 16 + x, y, cz * 16 + z));
      }
      await new Promise<void>((go) => setImmediate(go));
    }
  }
  const look = (p: P3): ReturnType<typeof bot.blockAt> => bot.blockAt(new Vec3(p.x, p.y, p.z));
  return found.filter((p) => !left.has(key(p)) && mayTake(p) && openToSky(p, look, OUTSIDE_LIGHT));
}

/** Coal it may dig: not in anything it keeps, or must keep out of, and with no water or lava behind it. */
const mayTake = (p: Vec3): boolean => isCoalOre(bot.blockAt(p)?.name) && !isProtected(p) && !forbiddenAt(p) && !liquidBehind(p, (x, y, z) => bot.blockAt(new Vec3(x, y, z))?.name ?? null);

/**
 * Takes what it can get at of a spot: what it can reach from where it stands,
 * then on to the next of it, and the coal behind what it took. All of it ends
 * up in `left`: gone, or not to be had.
 */
async function takeSpot(spot: Vec3[], left: Set<string>, goOn: () => boolean): Promise<void> {
  const { reachableFromHere } = await import("../actions/collectBlock");
  const { breakBlockAtResult } = await import("../actions/blockBreaking");
  const { pickupNearbyItems } = await import("../actions/pickup");
  const todo = new Map(spot.map((p) => [key(p), p]));
  const drop = (p: Vec3): void => {
    left.add(key(p));
    todo.delete(key(p));
  };
  const nearest = (): Vec3[] => [...todo.values()].sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position));
  // Not the block it stands on
  const under = (p: Vec3): boolean => p.y < Math.floor(bot.entity.position.y) && flat(p.offset(0.5, 0, 0.5), bot.entity.position) < 0.8;
  const [first] = nearest();
  if (first && first.distanceTo(bot.entity.position) > BESIDE) {
    const there = await travelToResult(() => first, { range: 4 });
    // (no way there: none of it is to be had)
    if (!there.ok && first.distanceTo(bot.entity.position) > BESIDE) return;
  }
  for (let fails = 0; goOn() && fails < SPOT_FAILS; ) {
    for (const p of todo.values()) if (!mayTake(p)) drop(p);
    const [next] = nearest();
    if (!next) break;
    const here = (): Vec3 | undefined => nearest().find((p) => {
      const block = bot.blockAt(p);
      return block !== null && mayTake(p) && !under(p) && reachableFromHere(block);
    });
    if (!here()) {
      const there = await goTo(new pf.goals.GoalNear(next.x, next.y, next.z, 2));
      if (wasStopped(there)) return;
      if (!here()) {
        drop(next);
        fails++;
        continue;
      }
    }
    for (let p = here(); p && goOn(); p = here()) {
      const broken = await breakBlockAtResult(p.x, p.y, p.z);
      drop(p);
      if (!broken.ok) {
        if (wasStopped(broken)) return;
        continue;
      }
      fails = 0;
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
        const beside = p.offset(dx, dy, dz);
        if (!left.has(key(beside)) && isCoalOre(bot.blockAt(beside)?.name)) todo.set(key(beside), beside);
      }
    }
    await pickupNearbyItems(bot, 6);
  }
  for (const k of todo.keys()) left.add(k);
}

/**
 * Whether a trip out for coal makes sense now: in the overworld, in its
 * working time, fit for a long trip, and not on the day one came back short.
 * `byOwner`: an order goes at any time.
 */
export function mayGoOutForCoal(byOwner = false): boolean {
  if (!bot.entity || !shelter() || dimensionNow() !== "overworld" || toolTier("pickaxe") < TIER.wooden) return false;
  return byOwner || (workingTime() && !longTripsWait() && getMemory().coalOutside?.shortOn !== gameDay());
}

/**
 * Out for coal: `asked` or more of it, from what shows in the land round its
 * home. How much it brought. A trip that ends short is the last one that day,
 * and the next goes round further out.
 */
export async function coalFromOutside(asked: number, byOwner = false): Promise<number> {
  if (asked <= 0 || !mayGoOutForCoal(byOwner)) return 0;
  const { downInMyMine, isTrapped, upFromTheMine } = await import("./mine");
  await upFromTheMine();
  if (isCommandCancelled() || downInMyMine(bot.entity.position) || isTrapped(bot.entity.position)) return 0;
  if (bagNearlyFull()) {
    const { makeRoom } = await import("../actions/overflow");
    await makeRoom("go out for coal", ["coal"], true);
  }
  if (isCommandCancelled()) return 0;
  const home = shelter()!;
  const ring = getMemory().coalOutside?.ring ?? 0;
  const had = carriedCoal();
  const got = (): number => carriedCoal() - had;
  const target = Math.max(asked, LEAST_COAL);
  const until = Date.now() + MAX_MS;
  const fit = (): boolean => !isCommandCancelled() && bot.entity !== undefined && (bot.health ?? 0) >= ENOUGH_HEALTH && (byOwner || workingTime()) && bot.inventory.emptySlotCount() > 0;
  const goOn = (): boolean => fit() && Date.now() < until;
  const left = new Set<string>();
  const stops = stopsRound(home, RING * (ring + 1), bot.entity.position);
  let spots = 0;
  chatter("Off to look for coal outside.", "coal");
  await overGround(async () => {
    for (let fails = 0; goOn() && got() < target; ) {
      const spot = bestSpot(coalSpots(await coalInView(left)), bot.entity.position);
      if (spot) {
        spots++;
        const before = got();
        console.log(`Coal outside: ${spot.length} showing at ${spot[0]}, ${Math.round(flat(spot[0]!, bot.entity.position))} blocks off.`);
        await takeSpot(spot, left, goOn);
        console.log(`Coal outside: ${got() - before} coal from there.`);
        // (one that gave nothing isn't come back to)
        for (const p of spot) left.add(key(p));
        continue;
      }
      let stop = stops.shift();
      while (stop && groundAt(stop.x, stop.z) === "water") stop = stops.shift();
      if (!stop) break;
      const to = stop;
      const walked = await travelToResult(() => ({ x: to.x, y: null, z: to.z }), { range: 8 });
      if (wasStopped(walked)) break;
      if (!walked.ok && ++fails >= STOP_FAILS) break;
    }
    const { takeDownScaffolding } = await import("../actions/scaffolding");
    if (!isCommandCancelled()) await takeDownScaffolding(true);
  });
  console.log(`Coal outside: ${got()} coal from ${spots} spots (${asked} asked for, ring ${ring + 1}).`);
  // Cut short (stopped, hurt, night, a full bag) says nothing about the coal out there
  if (got() >= asked) await updateMemory({ coalOutside: { ring } });
  else if (fit()) await updateMemory({ coalOutside: { ring: (ring + 1) % RINGS, shortOn: gameDay() } });
  if (got() > 0) chatter(`Got ${got()} coal from outside.`, "coal");
  return got();
}
