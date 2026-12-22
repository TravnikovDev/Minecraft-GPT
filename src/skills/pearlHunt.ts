// Path: src/skills/pearlHunt.ts
// Its ender pearl hunt, apart from its night hunt for other mobs: while its
// eyes of ender wait for pearls, its nights go to it (but for its nights in
// bed). As players do it, from a post of its own: a pillar PILLAR high, an
// 8 by 8 base on top with a low wall round its edge, and a 4 by 4 roof 2
// blocks over the base's middle. An enderman is 2.9 blocks tall: it can't
// get under the roof. It steps to the base's edge, looks an enderman in the
// eyes till it's angry, and goes back under the roof; the enderman comes to
// it (teleporting onto the base) and is hit from under the roof, where it
// can't hit back. Up so high, no tree or hill is in the way of its look, and
// nothing walks up to it but by its ladder. The post is a building of its
// own (a `pearl_post` place), well away from its home, where it's dark.

import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import type { Entity } from "prismarine-entity";
import { bot } from "../core/body";
import { breathe } from "../core/chunks";
import { isCommandCancelled } from "../core/commandContext";
import { forbiddenAt } from "../core/forbidden";
import { forestPatrol } from "./endgame/forestGround";
import { forestWalk, platformWalk, type Platform } from "./endgame/forestPlatform";
import { isProtected, protectCells, setHurry, setStepRule } from "../core/movements";
import { report } from "../core/narrator";
import { atMeal, counterSwingDue, fighting, shieldUp } from "../core/plugins";
import { bodyReaches, goTo, hitEntity, knownBlock, lookAt, pillarUp, placeBlockAt, equipItem, setControl, withinReach } from "../core/primitives";
import { isAnyReflexActive } from "../core/reflexes";
import { forgetScaffold, isOwnScaffold } from "../core/scaffold";
import { fail, ok, type ActionResult } from "../core/result";
import { addPlace, getPlaces, type Place } from "../managers/persistenceManager";
import { topAt } from "../building/land";
import { canSeePoint, type SightWorld } from "../actions/sight";
import { nearMyHouses } from "../building/myHouse";
import { shelter } from "./capabilities";
import { onARoad } from "./roads";

type Cell = { x: number; y: number; z: number };

// The pillar's height over the ground, the base's and the roof's sides. An
// angry enderman near its target lands at random within 4 blocks of it either
// way (a 9 by 9 square round it) and drops to what's under that: a base of 12
// round the roof catches nearly all of them (one of 8 missed half, and they
// stayed down on the ground)
export const PILLAR = 16;
export const BASE = 12;
const ROOF = 4;
// Where it goes: this far from its home (dark ground, away from its houses)
const FROM_HOME = { least: 64, most: 100 };
const SITE_STEP = 4;
const OFF_HOUSES = 24;
// It looks at endermen this far off (they're provoked from up to 64)
const LOOK_FAR = 64;
// It provokes only those this far off or more (they teleport toward it from 16)
const PROVOKE_FROM = 20;
// An enderman's entity data: it screams (it's angry)
const SCREAMING = 17;
// Long enough a look for it to be angry (5 ticks), and how long it waits for one to come
const STARE_MS = 4_000;
// Where an enderman's eyes are, over its feet; it stares at none further than this
const EYES_AT = 2.55;
const STARE_FAR = 48;
// How long it looks out each way from a side
const LOOK_MS = 1_500;
const COME_MS = 25_000;
// It leaves at this health
const LEAVE_HEALTH = 10;
// Its walls round the base
const RAIL = "cobblestone_wall";
const BLOCKS = /^(cobblestone|cobbled_deepslate|stone|deepslate|andesite|diorite|granite|tuff)$/;

const count = (name: string | RegExp): number => bot.inventory.items().filter((i) => (typeof name === "string" ? i.name === name : name.test(i.name))).reduce((n, i) => n + i.count, 0);
const blockName = (): string | null => bot.inventory.items().find((i) => BLOCKS.test(i.name))?.name ?? null;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Its post, once begun. */
export const myPost = (): Place | null => getPlaces("pearl_post").find((p) => p.dimension === "overworld") ?? null;
// Its post as it's built now (one from before is put right: made bigger, its wall taken out)
const POST_VERSION = 3;

/** True once its post stands, as it's built now. */
export const postReady = (): boolean => myPost()?.details?.["built"] === true && myPost()?.details?.["version"] === POST_VERSION;

/**
 * The post's cells from its pillar's column `c` (its ground at c.y): the
 * pillar, the ladder up its side, the base (the ladder's hole left open),
 * the roof's post, the roof, the wall round the base, where it stands under
 * the roof, and the base's edge it looks out from. Pure.
 */
export function postPlan(c: Cell): {
  top: number;
  pillar: Vec3[];
  ladder: Vec3[];
  base: Vec3[];
  hole: Vec3;
  post: Vec3[];
  roof: Vec3[];
  rail: Vec3[];
  stand: Vec3;
  inner: Vec3[];
  edge: Vec3[];
} {
  const top = c.y + PILLAR;
  const pillar = Array.from({ length: PILLAR }, (_, k) => new Vec3(c.x, c.y + 1 + k, c.z));
  // (the ladder on the pillar's east side, under the roof: its hole is in the roof's shelter)
  const hole = new Vec3(c.x + 1, top, c.z);
  const ladder = [...Array.from({ length: PILLAR - 1 }, (_, k) => new Vec3(c.x + 1, c.y + 1 + k, c.z)), hole];
  const base: Vec3[] = [];
  const rail: Vec3[] = [];
  const lo = -(BASE / 2 - 1);
  const hi = BASE / 2;
  for (let dx = lo; dx <= hi; dx++)
    for (let dz = lo; dz <= hi; dz++) {
      const p = new Vec3(c.x + dx, top, c.z + dz);
      if (p.equals(hole)) continue;
      if (dx === 0 && dz === 0) continue; // (the pillar's own top)
      base.push(p);
      if (dx === lo || dx === hi || dz === lo || dz === hi) rail.push(p.offset(0, 1, 0));
    }
  const rlo = -(ROOF / 2 - 1);
  const rhi = ROOF / 2;
  const roof: Vec3[] = [];
  for (let dx = rlo; dx <= rhi; dx++) for (let dz = rlo; dz <= rhi; dz++) roof.push(new Vec3(c.x + dx, top + 3, c.z + dz));
  const post = [new Vec3(c.x + rlo, top + 1, c.z + rlo), new Vec3(c.x + rlo, top + 2, c.z + rlo)];
  // (in the roof's middle, off the ladder's hole)
  const stand = new Vec3(c.x, top + 1, c.z + 1);
  const inner = [new Vec3(c.x, top + 1, c.z), stand, new Vec3(c.x + 1, top + 1, c.z + 1)];
  // (the base's cells just inside its wall)
  const edge: Vec3[] = [];
  for (let dx = lo + 1; dx <= hi - 1; dx++)
    for (let dz = lo + 1; dz <= hi - 1; dz++) if (dx === lo + 1 || dx === hi - 1 || dz === lo + 1 || dz === hi - 1) edge.push(new Vec3(c.x + dx, top + 1, c.z + dz));
  return { top, pillar, ladder, base, hole, post, roof, rail, stand, inner, edge };
}

/** The pathfinder checks each step at both foot and head height. */
function onBase(plan: ReturnType<typeof postPlan>, p: Cell): boolean {
  const y = Math.floor(p.y) - plan.top;
  if (y !== 1 && y !== 2) return false;
  const here = (b: Vec3): boolean => b.x === Math.floor(p.x) && b.z === Math.floor(p.z);
  return (here(plan.pillar[plan.pillar.length - 1]!) || plan.base.some(here)) && !plan.rail.some(here);
}

/**
 * Where its post goes: on open ground FROM_HOME from its home, off its
 * houses, fields and roads, with nothing (a tree) where any of it goes, the
 * column with the most open ground round it, the nearer first between equals.
 * Null with none in sight.
 */
export async function findPostSite(): Promise<Cell | null> {
  const home = shelter();
  if (!home) return null;
  let best: { at: Cell; open: number; d: number } | null = null;
  for (let r = FROM_HOME.least; r <= FROM_HOME.most; r += SITE_STEP) {
    for (let a = 0; a < 360; a += 8) {
      const x = Math.round(home.x + r * Math.cos((a * Math.PI) / 180));
      const z = Math.round(home.z + r * Math.sin((a * Math.PI) / 180));
      const g = topAt(x, z, home.y, 24, 24);
      if (!g) continue;
      const c = { x, y: g.y, z };
      if (!fits(c)) continue;
      let open = 0;
      for (let dx = -16; dx <= 16; dx += 4) for (let dz = -16; dz <= 16; dz += 4) if (topAt(x + dx, z + dz, g.y, 6, 6)) open++;
      if (!best || open > best.open || (open === best.open && r < best.d)) best = { at: c, open, d: r };
    }
    await breathe();
    if (isCommandCancelled()) return null;
  }
  return best?.at ?? null;
}

/** True where its post can go: all its cells free, off what it keeps. */
function fits(c: Cell): boolean {
  const plan = postPlan(c);
  const cells = [...plan.pillar, ...plan.ladder, ...plan.base, ...plan.post, ...plan.roof, ...plan.rail, ...plan.inner];
  if (!cells.every((p) => knownBlock(p)?.boundingBox === "empty" && !/water|lava/.test(knownBlock(p)?.name ?? ""))) return false;
  const g = new Vec3(c.x, c.y, c.z);
  return !isProtected(g) && forbiddenAt(g) === null && !onARoad(g) && !nearMyHouses(g, OFF_HOUSES) && !getPlaces("farm").some((f) => Math.hypot(f.x - c.x, f.z - c.z) < OFF_HOUSES);
}

/** What its post takes: blocks, ladders, walls and torches. */
const NEEDS = { blocks: PILLAR + BASE * BASE + ROOF * ROOF + 4, ladder: PILLAR, torch: 4 };

/**
 * The walls of its own on its base (from before: a wall round its edge) taken
 * out. An enderman is angered only with nothing solid between its eyes and
 * the bot's: looking down from the edge, a wall at the edge was in the way.
 */
async function oldWalls(plan: ReturnType<typeof postPlan>): Promise<void> {
  const { breakBlock } = await import("../core/primitives");
  for (const b of plan.base) {
    const p = b.offset(0, 1, 0);
    if (knownBlock(p)?.name !== RAIL || isCommandCancelled()) continue;
    if (p.distanceTo(bot.entity.position) > 4) await goTo(new pf.goals.GoalNear(p.x, p.y, p.z, 2));
    await breakBlock(p);
  }
}

/** Its post built, by day: its place picked first, then the pillar with its ladder, the base, the roof and the wall. */
export async function buildPost(): Promise<ActionResult> {
  const { acquire } = await import("./acquire");
  const { liveWorld } = await import("./world");
  const { comeHome } = await import("./choreTurns");
  let place = myPost();
  if (!place) {
    const atHome = await comeHome();
    if (!atHome.ok) return atHome;
    const site = await findPostSite();
    if (!site) return fail("not_found", "no open ground for my pearl post in sight of my home");
    await addPlace({ kind: "pearl_post", name: "pearl post", x: site.x, y: site.y, z: site.z, details: { built: false } });
    place = myPost()!;
    report(`My pearl post goes at ${site.x}, ${site.y}, ${site.z}: a pillar ${PILLAR} high with a roofed base on top, for endermen.`);
  }
  const c = { x: place.x, y: place.y, z: place.z };
  const plan = postPlan(c);
  protectCells([...plan.pillar, ...plan.ladder, ...plan.base, ...plan.post, ...plan.roof, ...plan.rail], "pearl_post");
  // What it takes, packed at home: only what's missing of it (a post that
  // stands, its wall to come off, took none: it went mining for 28 cobblestone)
  const home = await comeHome();
  if (!home.ok) return home;
  const short = (cells: Vec3[], name?: string): number => cells.filter((p) => (name ? knownBlock(p)?.name !== name : knownBlock(p)?.boundingBox !== "block")).length;
  const seen = knownBlock(plan.pillar[0]!) !== null;
  const needs = {
    blocks: seen ? short([...plan.pillar, ...plan.base, ...plan.post, ...plan.roof]) : NEEDS.blocks,
    ladder: seen ? short(plan.ladder, "ladder") : NEEDS.ladder,
    torch: seen && plan.edge.some((p) => knownBlock(p)?.name === "torch") ? 0 : NEEDS.torch,
  };
  for (const [item, n] of [["cobblestone", needs.blocks], ["ladder", needs.ladder], ["torch", needs.torch]] as const) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    const have = item === "cobblestone" ? count(BLOCKS) : count(item);
    if (have >= n) continue;
    const got = await acquire(item, n - (item === "cobblestone" ? count(BLOCKS) - count("cobblestone") : 0), liveWorld);
    if (!got.ok && (item === "cobblestone" ? count(BLOCKS) : count(item)) < n) return fail("missing_items", `short of ${item.replace(/_/g, " ")} for my pearl post`);
  }
  // To its foot, by the ladder's side (a post from before is climbed by its ladder)
  const foot = new Vec3(c.x + 1, c.y + 1, c.z);
  const standing = plan.pillar.every((p) => knownBlock(p)?.boundingBox === "block");
  const { travelToResult } = await import("../actions/movement");
  const { overGround } = await import("../core/overGround");
  // (a post that stands is climbed from its ladder's foot: its pillar's own column is solid)
  await overGround(() => travelToResult(() => (standing ? { x: foot.x, y: foot.y, z: foot.z } : { x: c.x, y: c.y + 1, z: c.z }), { range: 3 }));
  if (standing) {
    await goTo(new pf.goals.GoalNear(foot.x, foot.y, foot.z, 1));
    await mendLadder(plan);
  }
  const there = await goTo(standing ? new pf.goals.GoalBlock(plan.stand.x, plan.stand.y, plan.stand.z) : new pf.goals.GoalBlock(c.x, c.y + 1, c.z));
  const at = standing ? plan.stand : new Vec3(c.x, c.y + 1, c.z);
  if (!there.ok && bot.entity.position.floored().distanceTo(at) > 1) return fail(there.reason, `couldn't get to my pearl post (${there.detail ?? there.reason})`);
  // The pillar, a block at a time under itself, with the ladder on its side as it goes
  for (let k = 0; k < PILLAR; k++) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    const cell = plan.pillar[k]!;
    if (knownBlock(cell)?.boundingBox !== "block") {
      const b = blockName();
      if (!b) return fail("missing_items", "out of blocks for my pearl post");
      const up = await pillarUp(b);
      if (!up.ok) return fail(up.reason, `my pearl post's pillar stopped at ${cell.y} (${up.detail ?? up.reason})`);
    }
    const rung = plan.ladder[k]!;
    if (knownBlock(rung)?.name !== "ladder") await placeBlockAt("ladder", rung, { against: new Vec3(-1, 0, 0), exactly: true });
  }
  // A smaller base's wall from before out first (it stands in the way out to the new edge)
  await oldWalls(plan);
  // The base round the pillar's top, the nearest first (each against one in already)
  const atTop = plan.pillar[plan.pillar.length - 1]!;
  const order = [...plan.base].sort((a, b) => a.distanceTo(atTop) - b.distanceTo(atTop));
  for (let pass = 0; pass < 3; pass++) {
    for (const p of order) {
      if (isCommandCancelled()) return fail("aborted", "stopped");
      if (knownBlock(p)?.boundingBox === "block") continue;
      const b = blockName();
      if (!b) return fail("missing_items", "out of blocks for my pearl post");
      if (p.distanceTo(bot.entity.position) > 4) {
        const near = order.find((q) => knownBlock(q)?.boundingBox === "block" && q.distanceTo(p) <= 2);
        if (near) await goTo(new pf.goals.GoalBlock(near.x, near.y + 1, near.z));
      }
      await placeBlockAt(b, p);
    }
  }
  // The ladder's top rung, in its hole
  if (knownBlock(plan.hole)?.name !== "ladder") await placeBlockAt("ladder", plan.hole, { against: new Vec3(-1, 0, 0), exactly: true });
  // The roof: its post at one corner, then the roof from it
  await goTo(new pf.goals.GoalBlock(plan.stand.x, plan.stand.y, plan.stand.z));
  for (const p of [...plan.post, ...plan.roof.sort((a, b) => a.distanceTo(plan.post[1]!) - b.distanceTo(plan.post[1]!))]) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    if (knownBlock(p)?.boundingBox === "block") continue;
    const b = blockName();
    if (!b) return fail("missing_items", "out of blocks for my pearl post");
    await placeBlockAt(b, p);
  }
  // No wall round its edge (it stood between its look and an enderman's eyes)
  // Torches on the base, so nothing spawns on it
  for (const p of [plan.edge[0], plan.edge[Math.floor(plan.edge.length / 4)], plan.edge[Math.floor(plan.edge.length / 2)], plan.edge[Math.floor((3 * plan.edge.length) / 4)]]) {
    if (!p || count("torch") === 0 || knownBlock(p)?.name === "torch") continue;
    await goTo(new pf.goals.GoalNear(p.x, p.y, p.z, 2));
    await placeBlockAt("torch", p, { against: new Vec3(0, -1, 0) });
  }
  const missing = [...plan.pillar, ...plan.base, ...plan.roof].filter((p) => knownBlock(p)?.boundingBox !== "block").length;
  if (missing > 0) return fail("refused", `${missing} blocks of my pearl post didn't go in`);
  await addPlace({ ...place, details: { ...place.details, built: true, top: plan.top, base: BASE, version: POST_VERSION } });
  report(`My pearl post stands at ${c.x}, ${c.z}: up its ladder at night, endermen come to me there.`);
  await downPost(plan);
  return ok();
}

// A blast can take the ground as well as the rungs. Follow the ladder
// down into the crater, leaving the height of the platform unchanged.
const CRATER_DEPTH = 8;
const backing = (rung: Vec3): Vec3 => rung.offset(-1, 0, 0);

function ladderFromGround(plan: ReturnType<typeof postPlan>): Vec3[] | null {
  const rungs = [...plan.ladder];
  for (let d = 0; d <= CRATER_DEPTH; d++) {
    const below = rungs[0]!.offset(0, -1, 0);
    const b = knownBlock(below);
    if (!b || /water|lava/.test(b.name)) return null;
    if (b.boundingBox === "block" && b.name !== "ladder" && !isOwnScaffold(below, b.name)) return rungs;
    rungs.unshift(below);
  }
  return null;
}

/** Pack the missing rungs and the stone they hang on while still near a table. */
async function ladderSupplies(rungs: Vec3[]): Promise<void> {
  const ladders = rungs.filter((r) => knownBlock(r)?.name !== "ladder").length;
  const blocks = rungs.filter((r) => knownBlock(backing(r))?.boundingBox !== "block").length;
  if (count("ladder") >= ladders && count(BLOCKS) >= blocks) return;
  const { acquire } = await import("./acquire");
  const { liveWorld } = await import("./world");
  if (count("ladder") < ladders) await acquire("ladder", ladders, liveWorld);
  const short = blocks - count(BLOCKS);
  if (short > 0 && !isCommandCancelled()) await acquire("cobblestone", count("cobblestone") + short, liveWorld);
}

/** Put back each missing part of the pillar before hanging its rung. */
export async function mendLadder(plan: ReturnType<typeof postPlan>): Promise<boolean> {
  const rungs = ladderFromGround(plan);
  if (!rungs) return false;
  if (rungs.every((r) => knownBlock(r)?.name === "ladder")) return true;
  await ladderSupplies(rungs);
  const { breakBlock } = await import("../core/primitives");
  const bottom = rungs[0]!;
  // Making ladders can lead back to a crafting table far from the post.
  if (bot.entity.position.distanceTo(bottom) > 6) {
    const { travelToResult } = await import("../actions/movement");
    const { overGround } = await import("../core/overGround");
    if (!(await overGround(() => travelToResult(() => bottom, { range: 3 }))).ok) return false;
  }
  for (const rung of rungs) {
    if (isCommandCancelled()) return false;
    if (knownBlock(rung)?.name === "ladder") continue;
    if (count("ladder") === 0) break;
    const support = backing(rung);
    // Leave room above its head for the next rung.
    if (!withinReach(rung) || !withinReach(support) || bodyReaches(bot.entity.position, [rung, support])) {
      if (rung.y - bottom.y <= 3) {
        // The ground beside a crater can be a step higher on any side.
        const sides = [bottom.offset(1, 0, 0), bottom.offset(0, 0, 1), bottom.offset(0, 0, -1)];
        const stands = sides.flatMap((p) => [p, p.offset(0, 1, 0), p.offset(0, -1, 0)])
          .filter((p) => knownBlock(p.offset(0, -1, 0))?.boundingBox === "block" &&
            knownBlock(p)?.boundingBox === "empty" && knownBlock(p.offset(0, 1, 0))?.boundingBox === "empty");
        if (stands.length) await goTo(new pf.goals.GoalCompositeAny(stands.map((p) => new pf.goals.GoalBlock(p.x, p.y, p.z))));
      } else await goTo(new pf.goals.GoalBlock(rung.x, rung.y - 2, rung.z));
    }
    if (isCommandCancelled()) return false;
    if (knownBlock(support)?.boundingBox !== "block") {
      const stone = blockName();
      if (!stone) return false;
      const restored = await placeBlockAt(stone, support);
      if (!restored.ok || knownBlock(support)?.boundingBox !== "block") {
        console.log(`Pearl post: couldn't restore the pillar at ${support} (${restored.ok ? "still missing" : restored.detail ?? restored.reason}).`);
        return false;
      }
    }
    // A block a walk put here now holds up the ladder for good.
    forgetScaffold(support);
    if (isOwnScaffold(rung)) await breakBlock(rung);
    const put = await placeBlockAt("ladder", rung, { against: new Vec3(-1, 0, 0), exactly: true });
    if (!put.ok) {
      console.log(`Pearl post: couldn't put back the rung at ${rung} (${put.detail ?? put.reason}).`);
      break;
    }
  }
  const whole = rungs.every((r) => knownBlock(r)?.name === "ladder");
  if (whole) console.log(`Pearl post: restored my ladder down to ${bottom}.`);
  return whole;
}

/** Step into the opening facing the pillar, then let the ladder take it
 * all the way down. A walk home can step off onto a ledge over a crater. */
async function downPost(plan: ReturnType<typeof postPlan>): Promise<void> {
  const stop = (): boolean => isCommandCancelled() || isAnyReflexActive() || !bot.entity;
  const { hole, top } = plan;
  if (stop() || bot.entity.position.y < top) return;
  // The ladder is on the east face. Approach it straight on.
  const beside = new pf.goals.GoalBlock(hole.x + 1, top + 1, hole.z);
  setStepRule("pearl", (b) => isAnyReflexActive() || onBase(plan, b.position));
  try {
    if (!(await goTo(beside, { offLedge: true })).ok) {
      if (!stop()) console.log("Pearl post: couldn't reach the ladder opening.");
      return;
    }
  } finally {
    setStepRule("pearl", null);
  }
  if (stop()) return;
  const rungs = ladderFromGround(plan);
  if (!rungs || !rungs.every((p) => knownBlock(p)?.name === "ladder")) {
    console.log("Pearl post: couldn't see a whole ladder down to the ground.");
    return;
  }
  const bottom = rungs[0]!;
  // At walking speed it coasts across the opening and stands on the top
  // of the rung. Creep to the lip, then take one short step into the gap.
  const centre = hole.offset(0.6, 2.6, 0.5);
  const above = (): boolean => bot.entity.position.y >= top + 1;
  for (let attempt = 0; attempt < 3 && !stop() && above(); attempt++) {
    if (!(await lookAt(centre)).ok || stop()) return;
    const side = Math.sign(bot.entity.position.x - centre.x);
    const left = (): number => side * (bot.entity.position.x - centre.x);
    setControl("sprint", false);
    setControl("sneak", true);
    setControl("forward", true);
    try {
      const until = Date.now() + 2_000;
      while (!stop() && above() && left() > 0.2 && Date.now() < until) await sleep(20);
      if (stop()) return;
      setControl("sneak", false);
      while (!stop() && above() && left() > 0.1 && Date.now() < until) await sleep(20);
    } finally {
      if (bot.entity && !isAnyReflexActive()) {
        setControl("forward", false);
        setControl("sneak", false);
      }
    }
    await sleep(300);
  }
  const down = (): boolean => bot.entity.onGround && bot.entity.position.floored().equals(bottom);
  const { isShooter, SHOT_FROM } = await import("../actions/combatReflex");
  const until = Date.now() + 12_000;
  // Once it has let go of forward, turning cannot move it off the ladder.
  // Facing the pillar leaves its back exposed all the way down.
  let guarded = false;
  try {
    while (!stop() && !down() && Date.now() < until) {
      if (fighting.hasShield() && knownBlock(bot.entity.position)?.name === "ladder") {
        const eyes = bot.entity.position.offset(0, 1.62, 0);
        const near = bot.nearestEntity((e) => isShooter(e) && e.isValid && e.health !== 0 &&
          canSeePoint(bot.world as unknown as SightWorld, eyes, e.position.offset(0, e.height * 0.85, 0), SHOT_FROM));
        fighting.guard();
        if (near) await lookAt(near.position.offset(0, near.height * 0.85, 0));
        else if (!guarded) await lookAt(eyes.offset(1, 0, 0));
        guarded = true;
      }
      await sleep(100);
    }
  } finally {
    if (guarded && bot.entity && !isAnyReflexActive() && shieldUp()) fighting.lower();
  }
  if (!stop()) console.log(down() ? `Pearl post: down my ladder to ${bottom}.` : `Pearl post: couldn't get down my ladder to ${bottom} from ${bot.entity.position}.`);
}

// --- The hunt --------------------------------------------------------------------

const provoked = new Map<number, number>();

/** Endermen alive and in sight from the post, the nearest first. */
function endermen(): Entity[] {
  const me = bot.entity.position;
  return Object.values(bot.entities)
    .filter((e) => e.name === "enderman" && e.position.distanceTo(me) <= LOOK_FAR && (e.health === undefined || e.health > 0))
    .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me));
}

/** True when nothing solid is between its eyes and an enderman's. */
function seesEyes(e: Entity): boolean {
  const eyes = bot.entity.position.offset(0, 1.62, 0);
  return canSeePoint(bot.world as unknown as SightWorld, eyes, e.position.offset(0, EYES_AT, 0), LOOK_FAR);
}

/** Pearls lying on its base (its outer row too). */
const pearlsLying = (plan: ReturnType<typeof postPlan>): Entity[] =>
  Object.values(bot.entities).filter((e) => e.name === "item" && Math.floor(e.position.y) === plan.top + 1 && plan.base.some((b) => b.x === Math.floor(e.position.x) && b.z === Math.floor(e.position.z)) && (e as Entity & { getDroppedItem?: () => { name: string } | null }).getDroppedItem?.()?.name === "ender_pearl");

/** A new connection can start on the platform, far from the bed. */
export function onPearlPost(): boolean {
  const post = myPost();
  if (!post || !postReady() || !bot.entity || bot.game.dimension !== "overworld") return false;
  const height = Math.floor(bot.entity.position.y) - (post.y + PILLAR);
  if (height !== 1 && height !== 2) return false;
  return onBase(postPlan(post), bot.entity.position);
}

/** The night can end while the bot is offline on the platform. */
export async function leavePearlPost(): Promise<void> {
  const post = myPost();
  if (post && onPearlPost()) await downPost(postPlan(post));
}

async function climbPost(plan: ReturnType<typeof postPlan>, over: () => boolean): Promise<boolean> {
  const seen = ladderFromGround(plan);
  if (seen) await ladderSupplies(seen);
  if (isCommandCancelled()) return false;
  // The post can be almost straight above a tunnel. A short walk on the
  // surface still starts with the whole climb out of the mine.
  const { downInTheMine, upFromTheMine } = await import("./mine");
  if (downInTheMine()) {
    await upFromTheMine();
    if (isCommandCancelled() || over()) return false;
    if (downInTheMine()) {
      console.log("Pearl hunt: not tonight (no way up out of my mine).");
      return false;
    }
  }
  const { travelToResult } = await import("../actions/movement");
  const { overGround } = await import("../core/overGround");
  const trip = await overGround(() => travelToResult(() => seen?.[0] ?? plan.ladder[0]!, { range: 5 }));
  if (isCommandCancelled() || over()) return false;
  if (!trip.ok) {
    console.log(`Pearl hunt: couldn't get to my post (${trip.detail ?? trip.reason}).`);
    return false;
  }
  const foot = ladderFromGround(plan)?.[0];
  if (!foot) {
    console.log("Pearl hunt: no dry ground in sight under my ladder.");
    return false;
  }
  const atFoot = await overGround(() => goTo(new pf.goals.GoalNear(foot.x, foot.y, foot.z, 1)));
  if (!atFoot.ok && bot.entity.position.distanceTo(foot) > 3) {
    console.log(`Pearl hunt: couldn't get to my post (${atFoot.detail ?? atFoot.reason}).`);
    return false;
  }
  // Its ladder whole first (a creeper's blast at the foot takes rungs)
  if (!(await mendLadder(plan))) {
    console.log("Pearl hunt: my post's ladder has rungs missing that I couldn't put back.");
    return false;
  }
  const up = await goTo(new pf.goals.GoalBlock(plan.stand.x, plan.stand.y, plan.stand.z));
  if (!up.ok && bot.entity.position.distanceTo(plan.stand) > 1.5) {
    console.log(`Pearl hunt: couldn't get up my post (${up.detail ?? up.reason}).`);
    return false;
  }
  return true;
}

/**
 * A night at its post: up its ladder, endermen looked at from the base's
 * edge and fought from under its roof, the pearls they drop picked up off
 * the base, till `over` says (the morning) or it's hurt. Down and home after.
 * Returns a diary line even on an empty hunt, and nothing if it never got up.
 */
export async function pearlNight(over: () => boolean): Promise<string | undefined> {
  const place = myPost();
  if (!place || !postReady() || isCommandCancelled()) return;
  const plan = postPlan(place);
  const before = count("ender_pearl");
  if (!onPearlPost() && !(await climbPost(plan, over))) return;
  report("I'm up my pearl post for the night: endermen come to me here.");
  const { bestMeleeWeapon } = await import("../actions/combat");
  const weapon = bestMeleeWeapon(bot.inventory.items());
  // Its walks on the post: on its base only, never over its wall
  setStepRule("pearl", (b) => onBase(plan, b.position));
  // The server announces a death before removing the body. An enderman
  // that disappears from view may simply have teleported away.
  const struck = new Set<Entity>();
  const killed = new Set<Entity>();
  const died = (e: Entity): void => {
    if (struck.has(e)) killed.add(e);
  };
  const inReach = (): Entity | undefined => endermen().find((e) => !killed.has(e) && e.position.distanceTo(bot.entity.position) <= 3.5);
  const strike = async (near: Entity): Promise<void> => {
    if (weapon && bot.heldItem?.name !== weapon.name) await equipItem(weapon.name);
    await lookAt(near.position.offset(0, 2.5, 0));
    struck.add(near);
    hitEntity(near);
    await sleep(650);
  };
  // One it angered is waited for even at dawn: left at once, it came after it
  // down to the pillar's foot, where it could hit back
  let angeredUntil = 0;
  const done = (): boolean => over() && Date.now() >= angeredUntil;
  // The drop all around the post is deliberate. Never seek a way off it
  // when a walk across the platform fails.
  const across = (p: Vec3): Promise<ActionResult> => goTo(new pf.goals.GoalBlock(p.x, p.y, p.z), { offLedge: true });
  const under = (): Promise<ActionResult> => across(plan.stand);
  // The middle of each of its base's sides, just inside the wall, and the ways it looks out from there
  const mid = (cells: Vec3[]): Vec3 => cells.sort((a, b) => a.distanceTo(plan.stand) - b.distanceTo(plan.stand))[0]!;
  const lo = Math.min(...plan.edge.map((e) => e.x));
  const hi = Math.max(...plan.edge.map((e) => e.x));
  const loZ = Math.min(...plan.edge.map((e) => e.z));
  const hiZ = Math.max(...plan.edge.map((e) => e.z));
  const sides: { at: Vec3; looks: [number, number][] }[] = [
    { at: mid(plan.edge.filter((e) => e.x === lo)), looks: [[-1, -1], [-1, 0], [-1, 1]] },
    { at: mid(plan.edge.filter((e) => e.z === loZ)), looks: [[-1, -1], [0, -1], [1, -1]] },
    { at: mid(plan.edge.filter((e) => e.x === hi)), looks: [[1, -1], [1, 0], [1, 1]] },
    { at: mid(plan.edge.filter((e) => e.z === hiZ)), looks: [[-1, 1], [0, 1], [1, 1]] },
  ];
  let nextSide = 0;
  // Waits under its roof for an angry one to come (it lands on the base within seconds), fighting it when it's in reach
  const waitForOne = async (ms: number): Promise<void> => {
    for (const until = Date.now() + ms; Date.now() < until && !done() && !isCommandCancelled() && bot.health > LEAVE_HEALTH; ) {
      const near = inReach();
      if (!near) {
        await sleep(500);
        continue;
      }
      await strike(near);
    }
  };
  const connection = bot;
  connection.on("entityDead", died);
  try {
    while (!done() && !isCommandCancelled() && bot.health > LEAVE_HEALTH) {
      // An angry one close by: fought from under the roof
      const near = inReach();
      if (near) {
        await strike(near);
        continue;
      }
      // Pearls lying on its base, with no enderman by: picked up
      const pearl = pearlsLying(plan)[0];
      if (pearl && !endermen().some((e) => e.position.distanceTo(bot.entity.position) <= 12)) {
        // (from a cell in, when it lies on the base's outer row, where it never steps)
        await goTo(new pf.goals.GoalNear(pearl.position.x, pearl.position.y, pearl.position.z, 1), { offLedge: true });
        await sleep(300);
        await under();
        continue;
      }
      // One further off not looked at lately: from the base's edge nearest it,
      // in the eyes, then back under the roof to wait for it there
      // (only one PROVOKE_FROM off or more: nearer, an angry one tries to walk to it, and
      // there's no way up its pillar; from 16 blocks off it teleports toward it)
      // (and only one it can see, eyes to eyes, within STARE_FAR: one under the trees
      // or at the edge of its range it stared at again and again, and it never turned)
      const far = endermen().find((e) => {
        const d = e.position.distanceTo(bot.entity.position);
        return d >= PROVOKE_FROM && d <= STARE_FAR && Date.now() - (provoked.get(e.id) ?? 0) > COME_MS && seesEyes(e);
      });
      if (far) {
        const edge = [...plan.edge].sort((a, b) => a.distanceTo(far.position) - b.distanceTo(far.position))[0]!;
        await across(edge);
        // In the eyes till it's angry (the game says when it screams), STARE_MS at most
        const isAngry = (): boolean => (bot.entities[far.id] as unknown as { metadata?: unknown[] } | undefined)?.metadata?.[SCREAMING] === true;
        for (const until = Date.now() + STARE_MS; Date.now() < until && !isAngry() && bot.entities[far.id] && !isCommandCancelled(); ) {
          await lookAt(far.position.offset(0, EYES_AT, 0));
          await sleep(100);
        }
        provoked.set(far.id, Date.now());
        const angry = isAngry();
        if (angry) angeredUntil = Date.now() + COME_MS;
        console.log(`Pearl hunt: looked an enderman in the eyes ${Math.round(far.position.distanceTo(bot.entity.position))} blocks off (${angry ? "it's angry" : "not angry yet"}); waiting for it under my roof.`);
        await under();
        await waitForOne(COME_MS);
        continue;
      }
      // None about: round its base's sides, a look out over the land from each
      // (from under its roof it saw nothing past the base)
      const side = sides[nextSide++ % sides.length]!;
      const there = await across(side.at);
      if (!there.ok) {
        await sleep(LOOK_MS);
        continue;
      }
      if (nextSide === 1) console.log(`Pearl post: looking out from the edge at ${bot.entity.position.floored()}.`);
      for (const [dx, dz] of side.looks) {
        if (over() || isCommandCancelled() || endermen().length > 0) break;
        await lookAt(side.at.offset(dx * 24, -6, dz * 24));
        await sleep(LOOK_MS);
      }
    }
  } finally {
    connection.off("entityDead", died);
    setStepRule("pearl", null);
  }
  const got = count("ender_pearl") - before;
  report(`Back from my pearl post: ${got} ender pearl${got === 1 ? "" : "s"} tonight (${killed.size} ${killed.size === 1 ? "enderman" : "endermen"}).`);
  await downPost(plan);
  return `Hunted at my pearl post and picked up ${got} ender pearl${got === 1 ? "" : "s"}.`;
}

/** Look out into the forest, draw one enderman back and fight under the roof. */
export async function huntOnPlatform(
  plan: Platform, turnBack: () => string | null,
  repair: (incoming: () => boolean) => Promise<boolean>, recover: () => Promise<boolean>,
): Promise<boolean> {
  const { watchGhasts } = await import("./endgame/forestDefense");
  const { center, deck, shelter } = plan;
  const { missingPearls } = await import("./endgame/milestones");
  const { isAngry } = await import("../actions/combat");
  const { holdPosition } = await import("../managers/stuckWatch");
  const connection = bot;
  const before = count("ender_pearl");
  const struck = new Set<Entity>();
  const killed = new Set<Entity>();
  const died = (e: Entity) => { if (struck.has(e)) killed.add(e); };
  const inCells = (cells: Vec3[], p: Vec3) => cells.some(q => q.equals(p.floored()));
  const running = () => !isCommandCancelled() && connection === bot && bot.game.dimension === "the_nether" && bot.health > 0;
  const nearby = () => endermen().filter(e => !killed.has(e) && e.isValid);
  const tried = new WeakMap<Entity, number>();
  const stalled = new WeakMap<Entity, number>();
  const direct = (e: Entity) => canSeePoint(bot.world as unknown as SightWorld,
    bot.entity.position.offset(0, 1.62, 0), e.position.offset(0, 1.2, 0), 3.5);
  const inReach = (e: Entity) => e.position.distanceTo(bot.entity.position) <= 3.3 && direct(e);
  // An enderman can stay angry across a gap. If it teleports within
  // reach, turn back immediately and follow it through the retreat.
  const threat = (e: Entity) => {
    if (!isAngry(e)) {
      stalled.delete(e);
      return false;
    }
    const retry = stalled.get(e);
    if (retry !== undefined && !inReach(e) &&
        (Date.now() < retry || Math.abs(e.position.y - center.y) > 3)) return false;
    stalled.delete(e);
    return true;
  };
  const quarry = () => {
    const mobs = nearby();
    return mobs.find(threat) ?? mobs.find(e => !isAngry(e) && Math.abs(e.position.y - center.y) <= 6 &&
      Date.now() >= (tried.get(e) ?? 0) && seesEyes(e));
  };
  const at = async (p: Vec3, stopWhen?: () => boolean) =>
    (await platformWalk(new pf.goals.GoalBlock(p.x, p.y, p.z), () => defense.pending(false), stopWhen)).ok;
  const home = async () => {
    setHurry(connection, "enderman", true);
    try {
      return await at(center) || (running() && !defense.pending(false) && await at(center));
    } finally {
      setHurry(connection, "enderman", false);
    }
  };
  const pearls = (cells: Vec3[]) => Object.values(bot.entities).find(e => e.name === "item" && inCells(cells, e.position) &&
    (e as Entity & { getDroppedItem?: () => { name: string } | null }).getDroppedItem?.()?.name === "ender_pearl");
  // The combat reflex takes over only after a hit. Block the first one
  // here without giving PvP a walking goal beyond the roof.
  let guarding: Entity | null = null;
  let waitingSince = 0;
  let swungAt = 0;
  const swung = (e: Entity) => { if (e === guarding) swungAt = Date.now(); };
  const guard = (e: Entity) => {
    if (!running() || isAnyReflexActive() || !fighting.hasShield() || atMeal()) return;
    if (guarding !== e) {
      guarding = e;
      waitingSince = 0;
      swungAt = 0;
    }
    fighting.guard();
  };
  const release = () => {
    if (guarding && bot === connection && bot.entity && !isAnyReflexActive() && !atMeal()) fighting.lower();
    guarding = null;
  };
  const arm = async () => {
    const sword = bot.inventory.items().find(i => /^(iron|diamond|netherite)_sword$/.test(i.name));
    return sword && (await equipItem(sword.name)).ok;
  };
  const defense = watchGhasts(plan, () => running() && !turnBack(), arm);
  let rounds = 0, looks = 0;
  let checkFloor = true;
  let started = false;
  const retreat = async () => {
    checkFloor = true;
    return recover();
  };
  // On the bridge the combat reflex can finish the fight before the
  // first swing under the roof. Both paths share the same death count.
  const stopWatchingSwings = fighting.onSwing(target => {
    if (target.name === "enderman") struck.add(target);
  });
  connection.on("entityDead", died);
  connection.on("entitySwingArm", swung);
  try {
    hunt: while (running() && missingPearls() && !turnBack()) {
      if (defense.pending(!nearby().some(threat))) {
        release();
        holdPosition();
        if (!await defense.respond(retreat)) return false;
        continue;
      }
      if (checkFloor) {
        // New fire can appear on a row already cleared. Keep watch
        // during repairs and start the check afresh after taking cover.
        const incoming = () => defense.pending(false);
        const ready = await repair(incoming);
        if (incoming()) continue;
        if (!ready) return false;
        if (started) console.log("Warped forest: bridge, floor and roof checked after taking cover. Resuming the hunt.");
        else report("I'm hunting endermen at my open platform in the warped forest.");
        started = true;
        checkFloor = false;
      }
      if (!await arm()) return false;
      const { terrain, lookouts } = await forestPatrol(plan);
      if (!running()) break;
      if (defense.pending(false)) continue;
      if (!lookouts.length) {
        console.log("Warped forest: no reachable ground lookout beyond the rim.");
        return false;
      }
      const cells = [...deck, ...plan.access, ...terrain];
      forestWalk(cells);
      const group = lookouts[rounds % lookouts.length]!;
      const distance = [10, 15, 5][Math.floor(rounds / lookouts.length) % 3]!;
      const error = (p: Vec3) => Math.abs(Math.max(Math.abs(p.x - center.x), Math.abs(p.z - center.z)) - 5 - distance);
      const stop = group.reduce((a, b) => error(a) <= error(b) ? a : b);
      const onGround = () => inCells(terrain, bot.entity.position);
      const spotted = () => defense.pending() || nearby().some(threat) || (onGround() && !!quarry()) || !!pearls(cells) || !!turnBack();
      if (!nearby().some(threat) && !pearls(cells)) {
        const reached = await at(stop, spotted);
        if (!reached && !spotted()) console.log(`Warped forest: couldn't reach lookout ${stop} from ${bot.entity.position}.`);
        for (const end = Date.now() + 2500; running() && Date.now() < end && !spotted(); ) {
          holdPosition();
          await sleep(200);
        }
      }
      if (!running()) break;
      if (defense.pending(false)) continue;
      const lookout = bot.entity.position.floored();
      const target = onGround() ? quarry() : nearby().find(threat);
      if (target && !isAngry(target) && !turnBack()) {
        looks++;
        tried.set(target, Date.now() + COME_MS);
        for (const end = Date.now() + STARE_MS; running() && target.isValid && !isAngry(target) &&
          !isAnyReflexActive() && !defense.pending(false) && Date.now() < end && seesEyes(target); ) {
          await lookAt(target.position.offset(0, EYES_AT, 0));
          await sleep(100);
        }
        console.log(`Warped forest: looked at an enderman from ${bot.entity.position.floored()}, angry ${isAngry(target)}.`);
      }
      if (!running()) break;
      if (defense.pending(false)) continue;
      if (target?.isValid && isAngry(target)) await lookAt(target.position);
      if (!await home()) {
        if (defense.pending(false)) continue;
        return false;
      }
      forestWalk(shelter);
      let lastSeen = Date.now();
      while (running() && missingPearls() && !turnBack()) {
        holdPosition();
        if (isAnyReflexActive()) {
          await sleep(200);
          continue;
        }
        if (defense.pending(false)) continue hunt;
        const angry = nearby().filter(threat);
        const mob = angry.find(inReach) ?? angry[0];
        if (!mob) {
          if (!target || killed.has(target) || !isAngry(target) || Date.now() - lastSeen > 2500) break;
          await sleep(150);
          continue;
        }
        if (!inCells(shelter, bot.entity.position)) {
          forestWalk(cells);
          if (!await home()) {
            if (defense.pending(false)) continue hunt;
            return false;
          }
          forestWalk(shelter);
        }
        if (!inReach(mob)) {
          release();
          if (Date.now() - lastSeen > COME_MS) {
            // All of them shared this wait. Timing out just the nearest
            // lets two distant mobs take turns keeping it under the roof.
            const retry = Date.now() + COME_MS;
            for (const e of angry) stalled.set(e, retry);
            console.log(`Warped forest: enderman at ${mob.position.floored()} stayed out of reach from ${bot.entity.position.floored()}. Resuming the walk after waiting for ${angry.length}.`);
            break;
          }
          await lookAt(mob.position);
          // The center of a seven-wide roof is beyond sword reach.
          // Move up inside the roof, leaving a block of cover ahead.
          const step = (n: number) => Math.max(-2, Math.min(2, n));
          const delta = mob.position.floored().minus(center);
          const stand = center.offset(step(delta.x), 0, step(delta.z));
          if (mob.position.distanceTo(center) <= 9 && !stand.equals(bot.entity.position.floored())) await at(stand);
          await sleep(150);
          continue;
        }
        lastSeen = Date.now();
        if (!await arm()) return false;
        await lookAt(mob.position.offset(0, 1.2, 0));
        if (!running() || !mob.isValid || isAnyReflexActive() || !direct(mob) || !inCells(shelter, bot.entity.position)) continue;
        guard(mob);
        waitingSince ||= Date.now();
        if (atMeal() || (guarding === mob && fighting.hasShield() && !counterSwingDue(swungAt, waitingSince))) {
          await sleep(50);
          continue;
        }
        if (!struck.has(mob)) console.log(`Warped forest: fighting from ${bot.entity.position.floored()}, shield up ${shieldUp()}, saw its swing ${swungAt > 0}.`);
        release();
        struck.add(mob);
        hitEntity(mob);
        await sleep(100);
        if (mob.isValid) guard(mob);
        for (let i = 0; i < 11 && !defense.pending(false); i++) await sleep(50);
      }
      release();
      if (!running() || turnBack()) break;
      forestWalk(cells);
      const drop = pearls(cells);
      if (drop && !nearby().some(threat)) {
        await at(drop.position.floored(), () => nearby().some(threat));
        if (defense.pending(false)) continue;
        await sleep(500);
        if (!running() || !await home()) {
          if (defense.pending(false)) continue;
          return false;
        }
      }
      const surface = inCells(terrain, lookout) ? "forest ground" : "shelter";
      console.log(`Warped forest: round ${++rounds}, ${surface} lookout ${lookout}, ${looks} looks, ${killed.size} deaths, ${count("ender_pearl") - before} pearls, ${missingPearls()} still needed.`);
    }
    return missingPearls() === 0;
  } finally {
    stopWatchingSwings();
    defense.close();
    release();
    forestWalk(null);
    connection.off("entityDead", died);
    connection.off("entitySwingArm", swung);
    if (started && running()) report(`Warped forest hunt: ${looks} looks, ${killed.size} deaths and ${count("ender_pearl") - before} pearls collected.`);
  }
}
