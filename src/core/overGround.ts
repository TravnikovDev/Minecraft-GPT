// Path: src/core/overGround.ts
// Up on the ground its walks go over the ground and round what's in the way,
// never through it, whatever they're for. Otherwise a way dug under a fence
// or through a hill is shorter, and leaves holes all over.
// - The rule for every walk goes by where the bot is (ruleFrom): up on the
//   ground it breaks only leaves, plants and its own scaffolding. Down in its
//   mine or shut in a cave the mine's own rules hold. In a hole it can't step
//   out of, the blocks right round it may go. Cut off (only drops too deep
//   and walls too high all round), it digs its way to the nearest open
//   ground beyond, and only that far; then it walks on as ever. Where only
//   bamboo shuts it in, only bamboo goes.
// - Digging work says so (diggingWalks in core/movements).
// - Its work up there runs in overGround: the same, with no way out of a hole.
// - A walk far off, and running from a fight, keeps out of dark caves
//   (keepOutside): a way through one is often shorter, and full of mobs;
//   and out of deep pits open to the sky (core/pits): no way up out of one.

import { Vec3 } from "vec3";
import { bot } from "./body";
import { on } from "./events";
import { diggingOnly, diggingWalks, inMinePassage, inOwnPassage, onlyHeldBy, protectedBy, setGroundRule, setStepRule } from "./movements";
import { wasStopped, type ActionResult } from "./result";
import { isOwnScaffold } from "./scaffold";
import { groundTop, inAPit } from "./pits";
import { cutOff, DARK, inACave, inAHole, pennedIn, placeBeyond, shutUnderground, underRock, type Look } from "./underRock";

// Broken in passing, as a player would (powder snow: it's no ground, and a
// walk never goes into it, so whatever lies in or under it had no way to it)
const SOFT = /^([a-z_]+_leaves|short_grass|grass|tall_grass|fern|large_fern|dead_bush|vine|powder_snow)$/;

/** True for what a walk over the ground may break: leaves, plants and powder snow, and its own scaffolding. Pure. */
export const mayBreakOverGround = (name: string, ownScaffold: boolean): boolean => ownScaffold || SOFT.test(name);

type P = { x: number; y: number; z: number };

// Cut off where it stands (a ledge, a ravine), with no way for a walk: it may
// dig its way to the open ground beyond, this far round there
const OFF_A_LEDGE = 32;
const near = (p: P, from: P, r: number): boolean => Math.max(Math.abs(p.x - from.x), Math.abs(p.y - from.y), Math.abs(p.z - from.z)) <= r;
let ledge: { at: Vec3; bamboo: boolean } | null = null;
// A walk whose digging costs this much plans none
const NO_DIGGING = 100;

// As if there were no bamboo: what shuts it in then isn't bamboo
const noBamboo = (c: Vec3): Look => {
  const b = bot.blockAt(c);
  return b?.name === "bamboo" ? { name: "air", boundingBox: "empty" } : b;
};
const isBamboo = (p: P): boolean => bot.blockAt(new Vec3(p.x, p.y, p.z))?.name === "bamboo";

const soft = (p: P): boolean => {
  if (ledge && near(p, ledge.at, OFF_A_LEDGE) && (!ledge.bamboo || isBamboo(p))) return true;
  const hole = holeItIsIn();
  if (hole && near(p, hole.at, OUT_OF_A_HOLE) && (!hole.bamboo || isBamboo(p))) return true;
  const at = new Vec3(p.x, p.y, p.z);
  const name = bot.blockAt(at)?.name ?? "";
  // Leaves high in a tree, over nothing: broken, they're a drop for whatever
  // stands on or by them (it broke its way down through a jungle's leaves and
  // fell 12 blocks, then 8, and died)
  if (/_leaves$/.test(name) && !groundUnder(at)) return false;
  return mayBreakOverGround(name, isOwnScaffold(at));
};

// Leaves are only broken with solid ground this near under them
const LEAVES_OVER_GROUND = 3;
/** True with solid ground (not more leaves) within LEAVES_OVER_GROUND under `at`. */
function groundUnder(at: Vec3): boolean {
  for (let d = 1; d <= LEAVES_OVER_GROUND; d++) {
    const b = bot.blockAt(at.offset(0, -d, 0));
    if (b && b.boundingBox === "block" && !/_leaves$/.test(b.name)) return true;
  }
  return false;
}

// Where it stands is looked at this often
const CAVE_MS = 500;
let inside: { when: number; cave: boolean; pit: boolean } | null = null;
/** True when it stands back in a cave itself. */
export function inACaveNow(): boolean {
  const p = bot.entity?.position;
  if (!p || typeof bot.blockAt !== "function" || !/overworld$/.test(String(bot.game?.dimension ?? ""))) return false;
  // (on a slab, a stair or a path its feet are inside that block)
  if (!inside || Date.now() - inside.when > CAVE_MS) inside = { when: Date.now(), cave: inACave(p.offset(0, 0.5, 0)), pit: inAPit(p.offset(0, 0.5, 0).floored()) };
  return inside.cave;
}

// Places opened up since their light was sent (ore it mined out of a
// hillside): the server doesn't send it again for each block, so they stay
// as dark as the rock that was there, and its drops in them were never got
const MOST_OPENED = 5_000;
const AIR = /^(cave_|void_)?air$/;
const opened = new Set<string>();
const cellKey = (p: P): string => `${p.x},${p.y},${p.z}`;
on("block:changed", ({ position, from, to }) => {
  if (!AIR.test(to) || AIR.test(from)) return;
  if (opened.size >= MOST_OPENED) opened.clear();
  opened.add(cellKey(position));
});

// A search asks about every place many times over: kept this long
const CAVES_MS = 3_000;
const caves = new Map<string, boolean>();
let cavesFrom = 0;
function caveAt(p: P, light: number | undefined): boolean {
  if (Date.now() - cavesFrom > CAVES_MS) {
    caves.clear();
    cavesFrom = Date.now();
  }
  const k = cellKey(p);
  let cave = caves.get(k);
  // A dark cave, or a deep pit open to the sky (core/pits). Over the top
  // of the land at its column (dark under thick leaves) it's no cave: that's
  // known at once, without looking all the way up to the sky
  if (cave === undefined) {
    const top = groundTop(Math.floor(p.x), Math.floor(p.z));
    const overTheLand = top !== null && Math.floor(p.y) > top;
    // (looking up no further than the top of its column: past it there's nothing)
    const upTo = (c: Vec3): ReturnType<typeof bot.blockAt> => (top !== null && c.y > top ? null : bot.blockAt(c));
    caves.set(k, (cave = light !== undefined && light >= DARK ? inAPit(p) : (!overTheLand && inACave(p, upTo, light)) || inAPit(p)));
  }
  return cave;
}

// On the edge of a cave with no other way on, it may go this far through it
const THROUGH = 24;
// Worked out for where it stands, kept this long
const PENNED_MS = 5_000;

/**
 * Its walks keep out of caves from now on (`on` false: no longer), but for
 * what `but` lets in. In one already (not in what `but` lets in: its shelter
 * is under rock too), it may go any way: that's how it gets out. So it may, for THROUGH blocks round it, where keeping out leaves it
 * nowhere to go: out of a cave's dark it comes to where it's just light
 * enough, under an overhang, and couldn't turn back. (Solid blocks have no
 * light of their own: what walks dig is for the rules above.)
 */
export function keepOutside(name: string, on: boolean, but: (p: P) => boolean = () => false): void {
  const kept = (p: P, light: number | undefined): boolean => caveAt(p, light) && !opened.has(cellKey(p)) && !but(p);
  let pen: { at: string; when: number; shut: boolean } | null = null;
  const penned = (): boolean => {
    const feet = bot.entity?.position.offset(0, 0.5, 0).floored();
    if (!feet || typeof bot.blockAt !== "function") return false;
    const at = cellKey(feet);
    if (!pen || pen.at !== at || Date.now() - pen.when > PENNED_MS) pen = { at, when: Date.now(), shut: pennedIn(feet, (p) => kept(p, bot.blockAt(p)?.skyLight)) };
    return pen.shut;
  };
  const may = (b: { position: P; skyLight?: number; boundingBox?: string }): boolean =>
    b.boundingBox === "block" || !kept(b.position, b.skyLight) || inACaveOfItsOwn() || Boolean(inside?.pit) || (near(b.position, bot.entity.position.floored(), THROUGH) && penned());
  // (in the dark of a cave, never of what `but` lets in: from its shelter,
  // under rock, a way to its mine's entrance went by the caves)
  const inACaveOfItsOwn = (): boolean => inACaveNow() && !but(bot.entity.position.offset(0, 0.5, 0).floored());
  setStepRule(name, on && /overworld$/.test(String(bot.game?.dimension ?? "")) ? may : null);
}

/** Runs `fn` with its walks digging no ground (walled in, its own way out still opens). What it breaks itself isn't a walk's. */
export const overGround = <T>(fn: () => Promise<T>): Promise<T> => diggingOnly(soft, fn);

// How far round it the blocks may go when it's in a hole
const OUT_OF_A_HOLE = 5;
// Where it's in a hole, or null; worked out once for where it stands
let holeNow: { at: string; when: number; hole: { at: Vec3; bamboo: boolean } | null } | null = null;
/**
 * Its feet, in a hole it can't walk out of: an open one, or one that goes in
 * under rock (ore mined out of a hillside from above), where it's shut in
 * and no longer counts as up on the ground. Not in what it built or keeps.
 * `bamboo`: only bamboo shuts it in.
 */
function holeItIsIn(): { at: Vec3; bamboo: boolean } | null {
  const p = bot?.entity?.position;
  if (!p || typeof bot.blockAt !== "function" || !/overworld$/.test(String(bot.game?.dimension ?? ""))) return null;
  const feet = p.offset(0, 0.5, 0).floored();
  const at = cellKey(feet);
  if (!holeNow || holeNow.at !== at || Date.now() - holeNow.when > KEPT_MS) {
    const own = inOwnPassage(feet) || protectedBy(feet) !== null || protectedBy(feet.offset(0, -1, 0)) !== null;
    holeNow = { at, when: Date.now(), hole: own ? null : holeAt(feet) };
  }
  return holeNow.hole;
}
function holeAt(feet: Vec3): { at: Vec3; bamboo: boolean } | null {
  if (underRock(feet, builtOver) && shutUnderground(feet)) return { at: feet, bamboo: false };
  return inAHole(feet) ? { at: feet, bamboo: !inAHole(feet, noBamboo) } : null;
}
// The roofs of what it built aren't rock over it
const builtOver = (c: Vec3): Look => (protectedBy(c) !== null && !/^mine/.test(protectedBy(c) ?? "") ? null : bot.blockAt(c));

// With daylight where it stands it's outside, whatever is over it
const inDaylight = (p: P): boolean => [0, 1].some((dy) => (bot.blockAt(new Vec3(p.x, p.y + dy, p.z))?.skyLight ?? 0) >= DARK);

/**
 * True when it's up on the ground at `p`: not in its mine, not shut in under
 * rock. Under an overhang, up where no walk leads down from (it climbed to
 * ore there), it's still outside: counted as shut in, its walk home dug a
 * way straight through the mountain behind it.
 */
export const isUpTop = (p: P): boolean => !inMinePassage(p) && (!underRock(p, builtOver) || inDaylight(p) || !shutUnderground(p));

/** What walks from `from` may dig, or null for no rule of this kind. */
function ruleFrom(from: Vec3): ((p: P) => boolean) | null {
  if (!isUpTop(from)) return null;
  if (inOwnPassage(from) || !inAHole(from)) return soft;
  const bamboo = !inAHole(from, noBamboo);
  return (p) => soft(p) || (near(p, from, OUT_OF_A_HOLE) && (!bamboo || isBamboo(p)));
}

/**
 * True when its walks are held to the ground here, and there's no walking
 * away from it. Not for walks with a rule of their own (round a house it
 * builds), or that dig nothing at all: it could dig no way off with those.
 */
export function isCutOff(): boolean {
  const feet = bot.entity?.position.offset(0, 0.5, 0).floored();
  // Its shelter and its mine have ways out of their own (a doorway closed
  // with blocks for the night is one, and opening it lets mobs in)
  if (!feet || inOwnPassage(feet) || Date.now() < restUntil && restAt !== null && near(feet, restAt, REST_NEAR)) return false;
  const digs = (bot.pathfinder?.movements?.digCost ?? 1) < NO_DIGGING && onlyHeldBy(soft);
  if (!digs || ledge !== null || typeof bot.blockAt !== "function" || !/overworld$/.test(String(bot.game?.dimension ?? "")) || !isUpTop(feet)) return false;
  const cut = cutOff(feet);
  if (!cut) rest(feet, REST_FREE_MS);
  return cut;
}

// It looks at a lot: not again for a while from about the same place, once it
// wasn't cut off there, or couldn't get away
const REST_NEAR = 4;
const REST_FREE_MS = 15_000;
const REST_STUCK_MS = 60_000;
let restAt: Vec3 | null = null;
let restUntil = 0;
function rest(at: Vec3, ms: number): void {
  restAt = at;
  restUntil = Date.now() + ms;
}

/** It couldn't get away from where it's cut off: not tried again there for a while. */
export const couldNotGetOff = (): void => rest(bot.entity.position.floored(), REST_STUCK_MS);

/** The open ground to get to from where it's cut off (see placeBeyond), or null. */
export const wayOffTo = (): Promise<Vec3 | null> => placeBeyond(bot.entity.position.offset(0, 0.5, 0).floored());

/** Runs `fn`, the walk to there: it may dig its way off. */
export async function offTheLedge<T>(fn: () => Promise<T>): Promise<T> {
  const feet = bot.entity.position.offset(0, 0.5, 0).floored();
  ledge = { at: feet, bamboo: !cutOff(feet, noBamboo) };
  try {
    return await fn();
  } finally {
    ledge = null;
  }
}

// Worked out once for where it stands (a search asks for every block it looks at)
const KEPT_MS = 1_000;
let known: { at: string; when: number; rule: ((p: P) => boolean) | null } | null = null;
setGroundRule(() => {
  const p = bot?.entity?.position;
  if (!p || typeof bot.blockAt !== "function" || !/overworld$/.test(String(bot.game?.dimension ?? ""))) return null;
  // (on a slab, a stair or a path its feet are inside that block)
  const feet = p.offset(0, 0.5, 0).floored();
  const at = `${feet.x},${feet.y},${feet.z}`;
  if (!known || known.at !== at || Date.now() - known.when > KEPT_MS) known = { at, when: Date.now(), rule: ruleFrom(feet) };
  return known.rule;
});

/**
 * The way to `to` (`fn`), as any other walk first. Only when there's none, to
 * a place shut in under ground close by, its walks may dig: an order may call
 * it down there.
 */
export async function wayDownTo(to: P | null | undefined, fn: () => Promise<ActionResult>): Promise<ActionResult> {
  const first = await fn();
  if (first.ok || wasStopped(first) || !to || !bot.entity) return first;
  const at = new Vec3(Math.floor(to.x), Math.floor(to.y), Math.floor(to.z));
  const close = Math.hypot(at.x - bot.entity.position.x, at.z - bot.entity.position.z) <= DIG_DOWN_FROM;
  return close && bot.blockAt(at) && shutUnderground(at) ? diggingWalks(fn) : first;
}
// (the rest of the way there goes over the ground)
const DIG_DOWN_FROM = 32;
