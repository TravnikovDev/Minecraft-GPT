// Path: src/building/land.ts
// The land round a place, whatever biome it's in: what its ground is made of
// (what's filled in there is made of the same), its biomes, and what of it
// a house could be built of. Taking some of its ground leaves no holes:
// only the edges of what's higher go, a layer at a time, well away from
// what it has built or planted.

import { inPen, PEN_RING } from "../skills/penned";
import { getPlaces } from "../managers/persistenceManager";
import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { breathe, findStates, statesOf } from "../core/chunks";
import { isCommandCancelled } from "../core/commandContext";
import { forbiddenAt } from "../core/forbidden";
import { comesDown, GROWS_BACK, GROWTH } from "../core/growth";
import { STOP_COLLECTING } from "../core/limits";
import { isNatural, isProtected, nearOwnPassage, noDig } from "../core/movements";
import { overGround } from "../core/overGround";
import { breakBlock, carried, goTo, knownBlock, withinReach } from "../core/primitives";
import { fallsWith } from "../actions/blockBreaking";
import { wasStopped } from "../core/result";
import { stockLimit } from "../core/stockLimits";
import { storedOwn } from "../actions/storage";
import { pickupNearbyItems } from "../actions/pickup";
import { byACliff } from "../core/cliffs";
import { shelter } from "../skills/capabilities";
import { CLEAR_RADIUS } from "../skills/clearing";
import { myFarms } from "../skills/farm";
import { nearMyHouses } from "./myHouse";
import type { P3 } from "./pieces";

// --- The ground -------------------------------------------------------------------

export type Top = { y: number; name: string };

const LIQUID = /^(water|lava|bubble_column)$/;
const SOIL = /^(grass_block|dirt|podzol|mycelium|coarse_dirt|rooted_dirt|farmland|dirt_path)$/;

/** The top of the ground in a column, looked for from `up` over `y` down to `down` under it; null when it's built on, wet, out of sight or further off. */
export function topAt(x: number, z: number, y: number, up = 24, down = 24): Top | null {
  for (let at = y + up; at >= y - down; at--) {
    const b = knownBlock(new Vec3(x, at, z));
    if (!b || LIQUID.test(b.name)) return null;
    if (/_(leaves|log|wood)$/.test(b.name) || GROWTH.test(b.name) || b.boundingBox !== "block") continue;
    // (solid where it starts: inside a hill, whose ground is higher up)
    return at < y + up && isNatural(b.name) ? { y: at, name: b.name } : null;
  }
  return null;
}

// How far round a place its ground is looked at, up and down too, and how
// many columns tell enough
const ROUND = 8;
const UP_OR_DOWN = 4;
const ENOUGH = 12;

/** What there's most of, the first of them when there's as much of two. */
const mostOf = (seen: Map<string, number>): string | null => [...seen].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

/** What the ground round `p` is mostly made of (all kinds of soil are "dirt"), the nearest of it first; null when none shows. */
export function groundRound(p: P3, top: typeof topAt = topAt): string | null {
  const seen = new Map<string, number>();
  let n = 0;
  for (let r = 1; r <= ROUND && n < ENOUGH; r++)
    for (let dx = -r; dx <= r; dx++)
      for (let dz = -r; dz <= r; dz++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        const t = top(p.x + dx, p.z + dz, p.y, UP_OR_DOWN, UP_OR_DOWN);
        if (!t) continue;
        const name = SOIL.test(t.name) ? "dirt" : t.name;
        seen.set(name, (seen.get(name) ?? 0) + 1);
        n++;
      }
  return mostOf(seen);
}

/** What to fill ground like this with, the best first. Pure. */
export function fillersFor(ground: string | null): string[] {
  if (ground === null || /_ore$|^(snow|snow_block|clay|magma_block|moss_carpet|pointed_dripstone)$/.test(ground)) return ["dirt"];
  if (ground === "stone") return ["stone", "andesite", "cobblestone"];
  if (ground === "deepslate") return ["cobbled_deepslate"];
  if (ground === "sandstone") return ["sandstone", "sand"];
  if (ground === "red_sandstone") return ["red_sandstone", "red_sand"];
  return [ground];
}

/** The blocks that give an item, when they're dug. Pure. */
export function givenBy(item: string): string[] {
  if (item === "dirt") return ["grass_block", "dirt", "podzol", "mycelium"];
  if (item === "cobblestone") return ["stone"];
  return [item];
}

/** What a block gives when it's dug. Pure. */
export const gives = (block: string): string => (/^(grass_block|podzol|mycelium|rooted_dirt)$/.test(block) ? "dirt" : block === "stone" ? "cobblestone" : block);

// --- What it may take ---------------------------------------------------------------

// Off its houses and its fields, with the space round them and the slope past that
const OFF_HOUSES = 10;

/** Its shelter, and the ways into it at both ends. */
function homeSpots(): Array<{ x: number; z: number }> {
  const home = shelter();
  return [home, home?.details?.["start"], home?.details?.["exit"]].filter((s): s is P3 => !!s);
}

/** True where its land stays as it is: by its home, its houses and fields, over its mine, and off limits. */
export function keptLand(p: P3): boolean {
  if (homeSpots().some((h) => Math.hypot(p.x - h.x, p.z - h.z) <= CLEAR_RADIUS)) return true;
  if (myFarms().some((f) => Math.max(Math.abs(p.x - f.x), Math.abs(p.z - f.z)) <= f.reserve + OFF_HOUSES)) return true;
  if (getPlaces("pen").some((pen) => inPen(pen, p, PEN_RING + OFF_HOUSES))) return true;
  return nearMyHouses(p, OFF_HOUSES) || isProtected(p) || nearOwnPassage(p) || noDig(p) || forbiddenAt(new Vec3(p.x, p.y, p.z)) !== null;
}

/** How many more of a block it would collect: up to its own limit, or the one for all the others. */
export function roomFor(item: string): number {
  const most = stockLimit(item) ?? STOP_COLLECTING.blocks;
  return Math.max(0, most - carried(item) - storedOwn(item));
}

// --- Looking round -------------------------------------------------------------------

/** How far round a place it looks. */
export const LAND = 64;
// What a house is hardly built of, or what it has anyway
const PLAIN = /^(dirt|cobblestone|gravel)$|_ore$/;
// It looks this far under the top of the ground too (there's often something
// else under a layer of sand), and takes what's over it first
const UNDER = 3;
// Too little of it to be worth a word
const SOME = 16;

export type Land = { tops: Map<string, Top>; found: Map<string, number> };
const columnKey = (x: number, z: number): string => `${x},${z}`;

/** Looks over the land round a place: the top of each column, and how much of what a house could use is quickly had (no more than it would collect). */
export async function lookRound(centre: P3, goOn: () => boolean = () => !isCommandCancelled()): Promise<Land | null> {
  const tops = new Map<string, Top>();
  const seen = new Map<string, number>();
  const tally = (item: string): void => void seen.set(item, (seen.get(item) ?? 0) + 1);
  for (let x = centre.x - LAND; x <= centre.x + LAND; x++) {
    for (let z = centre.z - LAND; z <= centre.z + LAND; z++) {
      if (Math.hypot(x - centre.x, z - centre.z) > LAND) continue;
      const t = topAt(x, z, centre.y);
      if (!t) continue;
      tops.set(columnKey(x, z), t);
    }
    if (!goOn()) return null;
    await breathe();
  }
  const topOf = (x: number, z: number): Top | undefined => tops.get(columnKey(x, z));
  for (let x = centre.x - LAND; x <= centre.x + LAND; x++) {
    for (let z = centre.z - LAND; z <= centre.z + LAND; z++) {
      const t = topOf(x, z);
      if (!t || keptLand({ x, y: t.y, z })) continue;
      const has: string[] = [];
      for (let d = 0; d <= UNDER; d++) {
        const name = d === 0 ? t.name : (knownBlock(new Vec3(x, t.y - d, z))?.name ?? "");
        if (name && isNatural(name) && !PLAIN.test(gives(name))) has.push(gives(name));
      }
      if (has.length > 0 && !byACliff(x, z, t.y, topOf)) has.forEach(tally);
    }
    if (!goOn()) return null;
    await breathe();
  }
  const growth = await findStates(centre, Math.ceil(LAND / 16), statesOf(Object.keys(bot.registry.blocksByName).filter((n) => GROWS_BACK.test(n))), goOn, centre.y - 24, centre.y + 48);
  if (!growth) return null;
  for (const { at } of growth) if (!keptLand(at)) tally(bot.blockAt(at)?.name ?? "");
  const found = new Map<string, number>();
  for (const [item, n] of seen) {
    const k = Math.min(n, roomFor(item));
    if (item && n >= SOME && k > 0) found.set(item, k);
  }
  return { tops, found };
}

/**
 * The ground within `radius` of a place and nothing else of it: for taking a
 * little right there (`takeGround`'s `land`), with no look over all the land.
 */
export function landNear(centre: P3, radius: number): Land {
  const tops = new Map<string, Top>();
  for (let x = centre.x - radius; x <= centre.x + radius; x++)
    for (let z = centre.z - radius; z <= centre.z + radius; z++) {
      const t = topAt(x, z, centre.y, NEAR_UP_DOWN, NEAR_UP_DOWN);
      if (t) tops.set(columnKey(x, z), t);
    }
  return { tops, found: new Map() };
}
// How far over and under that place its ground is looked for
const NEAR_UP_DOWN = 8;

/** A biome's name at a place, or null when it isn't known there. */
function biomeAt(p: Vec3): string | null {
  // (by its number: the name a block gives its biome can be empty)
  const biomes = bot.registry.biomes as unknown as Record<number, { name?: string } | undefined>;
  try {
    const b = bot.blockAt(p)?.biome;
    return (b && (b.name || biomes[b.id]?.name)) || null;
  } catch {
    return null;
  }
}

// How far off biomes are looked for, how far apart, and within how far they're round it
const FAR = 144;
const APART = 8;
const SIDES = ["east", "south-east", "south", "south-west", "west", "north-west", "north", "north-east"];
const percent = (seen: Map<string, number>): string[] => {
  const all = [...seen.values()].reduce((a, b) => a + b, 0);
  return [...seen].sort((a, b) => b[1] - a[1]).map(([name, n]) => `${name} ${Math.max(1, Math.round((100 * n) / all))}%`);
};

// They're looked at this far over the ground: caves have biomes of their own
const OVER = 48;

/** The biomes at a place and round it: which one it's in, how much there is of each, and on which side. */
export function biomesRound(centre: P3, at: (p: Vec3) => string | null = biomeAt): string {
  const round = new Map<string, number>();
  const sides = SIDES.map(() => new Map<string, number>());
  for (let dx = -FAR; dx <= FAR; dx += APART)
    for (let dz = -FAR; dz <= FAR; dz += APART) {
      const far = Math.hypot(dx, dz);
      if (far > FAR) continue;
      const name = at(new Vec3(centre.x + dx, centre.y + OVER, centre.z + dz));
      if (!name) continue;
      if (far <= LAND) round.set(name, (round.get(name) ?? 0) + 1);
      if (far === 0) continue;
      const side = sides[(Math.round(Math.atan2(dz, dx) / (Math.PI / 4)) + 8) % 8]!;
      side.set(name, (side.get(name) ?? 0) + 1);
    }
  const here = at(new Vec3(centre.x, centre.y + OVER, centre.z)) ?? mostOf(round) ?? "unknown";
  const toEach = SIDES.map((side, i) => [side, percent(sides[i]!).slice(0, 3)] as const).filter(([, names]) => names.length > 0);
  return `It stands in: ${here}. Within ${LAND} blocks: ${percent(round).join(", ") || here}. Further out, to the ${toEach.map(([side, names]) => `${side}: ${names.join(", ")}`).join("; to the ")}.`;
}

// --- Taking some of it -----------------------------------------------------------------

const REACH_FROM = 2;
const PICK_UP_EVERY = 16;
// Places it can't get to before it leaves the rest, and how far round each
const MOST_FAILED = 4;
const ROUND_FAILED = 6;
// Times in a row it dug some of it and none came in, before it stops
const MOST_IDLE = 4;
// A block to take off first counts as this many blocks' walk
const COVER = 3;
const NEXT_TO: Array<[number, number]> = [[1, 0], [-1, 0], [0, 1], [0, -1]];

/**
 * True for the top of a column that can go without leaving a hole: it's on
 * the edge of what's higher, lower ground on two sides or more (what isn't
 * known there is no lower). Pure over `top`.
 */
export function onAnEdge(x: number, z: number, top: (x: number, z: number) => Top | undefined, depth = 0): boolean {
  const here = top(x, z);
  if (!here) return false;
  return NEXT_TO.filter(([dx, dz]) => (top(x + dx, z + dz)?.y ?? Infinity) < here.y - depth).length >= 2;
}

/** Takes ground that gives `item` from round `centre`, as long as it's `short` of it: what's over it first, where that's only a little. */
export async function takeGround(item: string, short: () => number, centre: P3, goOn: () => boolean = () => !isCommandCancelled(), land?: Land | null): Promise<void> {
  const seen = land ?? (await lookRound(centre, goOn));
  if (!seen) return;
  const blocks = givenBy(item);
  const { tops } = seen;
  const topOf = (x: number, z: number): Top | undefined => tops.get(columnKey(x, z));
  // (kept land doesn't change while it's at it: looked at once)
  const columns = [...tops.keys()].map((k) => k.split(",").map(Number) as [number, number]);
  const free = new Map<string, boolean>();
  const mayGo = (x: number, z: number, t: Top): boolean => {
    const k = columnKey(x, z);
    let is = free.get(k);
    if (is === undefined) free.set(k, (is = !keptLand({ x, y: t.y, z })));
    // (how far down it goes beside it changes as it digs)
    return is && !byACliff(x, z, t.y, topOf);
  };
  // How far under the top of a column there's some of it (0: that's it)
  const depth = new Map<string, { y: number; d: number | null }>();
  const under = (x: number, z: number, t: Top): number | null => {
    if (blocks.includes(t.name)) return 0;
    const k = columnKey(x, z);
    let known = depth.get(k);
    if (!known || known.y !== t.y) {
      let d: number | null = null;
      for (let i = 1; i <= UNDER && d === null; i++) if (blocks.includes(knownBlock(new Vec3(x, t.y - i, z))?.name ?? "")) d = i;
      depth.set(k, (known = { y: t.y, d }));
    }
    return known.d;
  };
  const left: Vec3[] = [];
  let dug = 0;
  let before = short(); // when it last picked up
  let ofIt = 0; // blocks of it dug since then
  let idle = 0;
  while (short() > 0 && left.length < MOST_FAILED && goOn()) {
    const me = bot.entity.position;
    let next: Vec3 | null = null;
    let best = Infinity;
    for (const [x, z] of columns) {
      const t = topOf(x, z);
      if (!t) continue;
      const far = Math.hypot(x - me.x, z - me.z) + Math.abs(t.y - me.y);
      if (far >= best) continue;
      const d = under(x, z, t);
      if (d === null || far + COVER * d >= best || left.some((l) => Math.hypot(l.x - x, l.z - z) <= ROUND_FAILED)) continue;
      // Stone lies under most soil. Leave the soil if the stone itself would
      // be below the edge and have to stay there.
      if (!onAnEdge(x, z, topOf, item === "cobblestone" ? d : 0) || !mayGo(x, z, t)) continue;
      best = far + COVER * d;
      next = new Vec3(x, t.y, z);
    }
    await breathe();
    if (!next) break;
    const at = next;
    if (!withinReach(at)) {
      const there = await overGround(() => goTo(new pf.goals.GoalNear(at.x, at.y + 1, at.z, REACH_FROM)));
      if (wasStopped(there)) return;
      if (!there.ok) {
        left.push(at);
        continue;
      }
    }
    // Standing on it with a hollow under it (a cave's roof of sand): off it first
    const fall = await fallsWith(at);
    if (!goOn()) return;
    if (fall > 0) {
      console.log(`Building: the ${topOf(at.x, at.z)?.name ?? "block"} at ${at} stays: I'm standing on it, and I'd fall ${fall} blocks.`);
      left.push(at);
      continue;
    }
    const broken = await breakBlock(at, { allowWithoutHarvest: false });
    if (wasStopped(broken)) return;
    if (broken.ok && blocks.includes(topOf(at.x, at.z)?.name ?? "")) ofIt++;
    if (broken.ok && ++dug % PICK_UP_EVERY === 0) {
      await overGround(() => pickupNearbyItems(bot, 8));
      // Nothing of it comes in (a full bag). What's over it gives none: there
      // can be a lot of that before the first of it
      if (short() < before) idle = 0;
      else if (ofIt > 0 && ++idle >= MOST_IDLE) break;
      before = short();
      ofIt = 0;
    }
    // What's on top there now (the server may have put it back)
    const now = topAt(at.x, at.z, at.y, 4, 8);
    if (!broken.ok || (now && now.y >= at.y)) left.push(at);
    if (now) tops.set(columnKey(at.x, at.z), now);
    else tops.delete(columnKey(at.x, at.z));
  }
  if (dug > 0) await overGround(() => pickupNearbyItems(bot, 12));
}

/** Cuts plants of a kind (bamboo, cactus) round `centre`, as long as it's `short` of them. Their lowest block stays, so they grow again. */
export async function cutGrowth(name: string, short: () => number, centre: P3, goOn: () => boolean = () => !isCommandCancelled()): Promise<void> {
  const found = await findStates(centre, Math.ceil(LAND / 16), statesOf([name]), goOn, centre.y - 24, centre.y + 48);
  const nameAt = (p: Vec3): string => knownBlock(p)?.name ?? "";
  // The second from the bottom of each
  const cuts = (found ?? []).map((f) => f.at).filter((p) => comesDown(nameAt(p), nameAt(p.offset(0, -1, 0))) && !comesDown(nameAt(p.offset(0, -1, 0)), nameAt(p.offset(0, -2, 0))) && !keptLand(p));
  let failed = 0;
  let cut = 0;
  let before = short();
  while (short() > 0 && cuts.length > 0 && failed < MOST_FAILED && goOn()) {
    const me = bot.entity.position;
    let i = 0;
    for (let k = 1; k < cuts.length; k++) if (cuts[k]!.distanceTo(me) < cuts[i]!.distanceTo(me)) i = k;
    const at = cuts.splice(i, 1)[0]!;
    if (!withinReach(at)) {
      const there = await overGround(() => goTo(new pf.goals.GoalNear(at.x, at.y - 1, at.z, REACH_FROM)));
      if (wasStopped(there)) return;
      if (!there.ok) {
        failed++;
        continue;
      }
    }
    if (!(await breakBlock(at, { allowWithoutHarvest: true })).ok) continue;
    failed = 0;
    if (++cut % PICK_UP_EVERY === 0) {
      await overGround(() => pickupNearbyItems(bot, 8));
      if (short() >= before) break;
      before = short();
    }
  }
  if (cut > 0) await overGround(() => pickupNearbyItems(bot, 12));
}
