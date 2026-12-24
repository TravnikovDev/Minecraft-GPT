// Path: src/skills/endgame/portal.ts
// The Nether portal (Phase 9): 10 obsidian in a frame, lit with flint and
// steel. Its obsidian comes from lava under its mine (./lavaObsidian), or from
// a ruined portal it has seen (./obsidianTrip). Else it's mined with a
// diamond pickaxe: obsidian it can see (a
// cave where lava met water), or made first from a lava pool, the way a player does it: water poured on the shore beside the
// lava flows over it and turns its surface to obsidian; the water is taken
// back up. (Casting each frame block from lava buckets is left out: done
// wrong it floods the base with lava.)

import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import type { Block } from "prismarine-block";
import { bot } from "../../core/body";
import { rareNear, statesOf } from "../../core/chunks";
import { isCommandCancelled } from "../../core/commandContext";
import { equipItem, goTo, useBlock, useHeldItemToward } from "../../core/primitives";
import { KEEP } from "../../core/limits";
import { isProtected, walkingRules } from "../../core/movements";
import { pathing } from "../../core/plugins";
import { describeFailure, fail, ok, wasStopped, type ActionResult } from "../../core/result";
import { report } from "../../core/narrator";
import { portalFrame, type P3 } from "./geometry";
import { skyAbove } from "../../actions/hunting";
import { OBSIDIAN, portalWaits } from "./obsidianTrip";
import { fromMyChests } from "../tripGear";
import { count, endgame, noteEndgame } from "./state";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const v = (p: P3): Vec3 => new Vec3(p.x, p.y, p.z);
const isAirish = (b: Block | null): boolean => b !== null && (b.boundingBox === "empty" && b.name !== "water" && b.name !== "lava");
const isSolid = (b: Block | null): boolean => b !== null && b.boundingBox === "block";

/** True when its portal in the overworld stands (or is out of view: then trusted). */
export function portalStands(): boolean {
  const p = endgame().overworldPortal;
  if (!p) return false;
  const b = bot.blockAt(v(p));
  return b === null || b.name === "nether_portal";
}

/**
 * Fills its empty bucket from a water source in sight; `openSky`: only one
 * out under the open sky (a river, a pond), never water under ground (game
 * test: the bucket milestone walked to water 8 blocks under its shelter and
 * dug a shaft down to it from the grass by its door). There it stands on
 * dry ground by it, at most `down` blocks below where it is. Never a
 * field's water.
 */
export async function fillWater(openSky = false, down = Infinity): Promise<ActionResult> {
  if (count("water_bucket") > 0) return ok();
  if (count("bucket") === 0) return fail("missing_items", "I have no bucket");
  const id = bot.registry.blocksByName["water"]?.id;
  const spots = id === undefined ? [] : bot.findBlocks({ matching: id, maxDistance: 48, count: openSky ? 1024 : 64 });
  const look = (x: number, y: number, z: number): Block | null => bot.blockAt(new Vec3(x, y, z));
  const lowest = bot.entity.position.y - down;
  const shoreOf = (p: Vec3): Vec3 | undefined =>
    [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => p.offset(dx!, 1, dz!)).find((c) => isSolid(bot.blockAt(c.offset(0, -1, 0))) && isAirish(bot.blockAt(c)) && isAirish(bot.blockAt(c.offset(0, 1, 0))));
  const source = spots
    .filter((p) => !isProtected(p))
    .map((p) => bot.blockAt(p))
    .find((b) => b && Number(b.getProperties()["level"] ?? 0) === 0 && (!openSky || (b.position.y >= lowest && shoreOf(b.position) && skyAbove(b.position, look, 64))));
  if (!source) return fail("not_found", openSky ? "I see no water out in the open to fill my bucket with" : "I see no water to fill my bucket with");
  const shore = openSky ? shoreOf(source.position) : undefined;
  const there = await goTo(shore ? new pf.goals.GoalBlock(shore.x, shore.y, shore.z) : new pf.goals.GoalNear(source.position.x, source.position.y, source.position.z, 2));
  if (!there.ok && (wasStopped(there) || shore)) return there;
  const held = await equipItem("bucket");
  if (!held.ok) return held;
  await useHeldItemToward(source.position.offset(0.5, 0.9, 0.5));
  await sleep(600);
  return count("water_bucket") > 0 ? ok() : fail("refused", "the water didn't go in my bucket");
}

/**
 * Turns the top of a lava pool in sight into obsidian: water poured on a
 * shore block beside a lava source flows over the lava; then the water is
 * taken back. True when obsidian appeared.
 */
export async function obsidianFromLava(): Promise<boolean> {
  const lavaId = bot.registry.blocksByName["lava"]?.id;
  if (lavaId === undefined) return false;
  const sources = bot
    .findBlocks({ matching: lavaId, maxDistance: 48, count: 128 })
    .map((p) => bot.blockAt(p))
    .filter((b): b is Block => b !== null && Number(b.getProperties()["level"] ?? 0) === 0);
  for (const lava of sources) {
    // A shore block level with the lava, open above, to pour on
    for (const d of [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)]) {
      const shore = bot.blockAt(lava.position.plus(d));
      const above = bot.blockAt(lava.position.plus(d).offset(0, 1, 0));
      if (!isSolid(shore) || !isAirish(above)) continue;
      if (!(await fillWater()).ok) return false;
      await goTo(new pf.goals.GoalNear(shore!.position.x, shore!.position.y + 1, shore!.position.z, 3));
      if (!(await equipItem("water_bucket")).ok) return false;
      await useHeldItemToward(shore!.position.offset(0.5, 1, 0.5)); // the top face of the shore
      await sleep(2_500); // the water runs over the lava
      // Take the water back up (it's a source on the shore)
      if ((await equipItem("bucket")).ok) {
        await useHeldItemToward(shore!.position.offset(0.5, 1.4, 0.5));
        await sleep(600);
      }
      if (bot.blockAt(lava.position)?.name === "obsidian") return true;
    }
  }
  return false;
}

/**
 * True for obsidian safe to mine: solid ground under it (obsidian on top of
 * a lava pool drops into the lava when broken, and the bot follows). Pure.
 */
export function safeToMine(below: { name: string; boundingBox: string } | null): boolean {
  return below !== null && below.boundingBox === "block" && below.name !== "magma_block";
}

/** Mines up to `n` obsidian it can see that stands on solid ground. */
async function mineSafeObsidian(n: number): Promise<void> {
  const id = bot.registry.blocksByName["obsidian"]?.id;
  if (id === undefined) return;
  const { breakBlock } = await import("../../core/primitives");
  const { pickupNearbyItems } = await import("../../actions/pickup");
  const spots = bot.findBlocks({ matching: id, maxDistance: 48, count: 64 }).filter((p) => safeToMine(bot.blockAt(p.offset(0, -1, 0))));
  for (const p of spots) {
    if (isCommandCancelled() || count("obsidian") >= OBSIDIAN || n <= 0) break;
    if (!(await goTo(new pf.goals.GoalNear(p.x, p.y, p.z, 3))).ok) continue;
    if ((await breakBlock(p)).ok) n--;
    await pickupNearbyItems(bot, 4);
  }
}

/**
 * Gets 10 obsidian: what its chests have, then from its trip to the ruined
 * portals (./obsidianTrip); with nowhere left to go on one, mined where it
 * sees some, else made from a lava pool first.
 */
async function getObsidian(): Promise<ActionResult> {
  if (count("obsidian") < OBSIDIAN) await fromMyChests("obsidian", OBSIDIAN - count("obsidian"));
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (count("obsidian") >= OBSIDIAN) return ok();
  const waits = portalWaits();
  if (waits) return fail("refused", `my portal waits: ${waits}`);
  const { toolTier, TIER } = await import("../capabilities");
  if (toolTier("pickaxe") < TIER.diamond) return fail("no_tool", "obsidian needs a diamond pickaxe");
  for (let tries = 0; tries < 6 && count("obsidian") < OBSIDIAN; tries++) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    const before = count("obsidian");
    await mineSafeObsidian(OBSIDIAN - before);
    if (count("obsidian") >= OBSIDIAN) break;
    if (!(await obsidianFromLava())) {
      // Lava is common deep down: a mining trip looks for it
      const { mineFor } = await import("../mine");
      await mineFor("cobblestone", 8);
      if (!(await obsidianFromLava()) && count("obsidian") === before) break;
    }
  }
  return count("obsidian") >= OBSIDIAN ? ok() : fail("missing_items", `I have ${count("obsidian")} of 10 obsidian and found no more (no obsidian or lava pool in sight)`);
}

// Its floor (20) and the four supports of its frame
const PORTAL_COBBLESTONE = 24;

/** A frame of its own begun near home (its bottom row of obsidian, on its floor): the place to finish it. */
export function frameBegun(home: P3): { inner: Vec3; axis: "x" | "z" } | null {
  const states = statesOf(["obsidian"]);
  for (const at of rareNear(home, 40, states)) {
    for (const axis of ["x", "z"] as const) {
      const inner = at.offset(0, 1, 0);
      const { frame } = portalFrame(inner, axis);
      const bottom = frame.filter((c) => c.y === inner.y - 1);
      if (bottom.every((c) => bot.blockAt(v(c))?.name === "obsidian") && bot.blockAt(at.offset(0, -1, 0))?.name === "cobblestone") return { inner, axis };
    }
  }
  return null;
}

let atIt = 0;
/** True while it's building its portal: a frame half up then is no job left over. */
export const buildingPortal = (): boolean => atIt > 0;

/** Builds its floor and the frame (cobblestone corners hold it up while it's built), lights it, and takes the supports down. */
export async function buildNetherPortal(): Promise<ActionResult> {
  atIt++;
  try {
    // Pathfinder spends the first available material on steps. Keep the
    // stone for the floor and corners while dirt or deepslate will do.
    const stone = bot.registry.itemsByName["cobblestone"]?.id;
    const scafoldingBlocks = [...walkingRules(bot).scafoldingBlocks]
      .sort((a, b) => Number(a === stone) - Number(b === stone));
    return await pathing.withRules({ scafoldingBlocks }, buildIt);
  } finally {
    atIt--;
  }
}

async function buildIt(): Promise<ActionResult> {
  if (portalStands()) return ok();
  const { shelter } = await import("../capabilities");
  const home = shelter();
  // A frame begun already has its obsidian in it: only what's missing of it is wanted
  const begun = home ? frameBegun(home) : null;
  const waits = begun ? null : portalWaits();
  if (waits) return fail("refused", `my portal waits: ${waits}`);
  const { acquire } = await import("../acquire");
  const { liveWorld } = await import("../world");
  for (const item of ["flint_and_steel", "cobblestone"]) {
    const n = item === "cobblestone" ? PORTAL_COBBLESTONE : 1;
    if (count(item) < n) {
      const got = await acquire(item, n, liveWorld); // the total wanted, not the number missing
      if (!got.ok) return fail(got.reason, `no ${item.replace(/_/g, " ")} for the portal (${describeFailure(got)})`);
    }
  }
  // Leave room for steps even when the floor and corners need all the stone.
  const extra = KEEP.blocksToWalkWith - count("dirt", "cobblestone", "cobbled_deepslate");
  if (extra > 0 && !begun) {
    const taken = await fromMyChests("cobblestone", extra);
    if (taken < extra) await fromMyChests("cobbled_deepslate", extra - taken);
  }
  if (begun) {
    const missing = portalFrame(begun.inner, begun.axis).frame.filter((c) => bot.blockAt(v(c))?.name !== "obsidian").length;
    if (count("obsidian") < missing) await fromMyChests("obsidian", missing - count("obsidian"));
    if (count("obsidian") < missing) return fail("missing_items", `my portal's frame is short of ${missing - count("obsidian")} obsidian`);
  } else {
    const obsidian = await getObsidian();
    if (!obsidian.ok) return obsidian;
  }
  // PORTAL_FROM_HOME off its shelter, on open level ground off all it keeps
  const { findSite, floorOf, protectPortals, supportsOf } = await import("./portalSite");
  if (!home) return fail("not_found", "I have no home to put my portal near");
  // (the land round it is only known from near by)
  const { goToKnown } = await import("../../actions/goToKnown");
  if (bot.entity.position.distanceTo(v(home)) > 24) {
    const back = await goToKnown(v(home), false, true);
    if (wasStopped(back)) return back;
  }
  // A frame it began before is finished where it stands
  const site = begun ?? frameBegun(home) ?? (await findSite(home));
  if (site === undefined) return fail("aborted", "stopped");
  if (!site) return fail("not_found", "I found no open level ground for my portal 10 to 30 blocks from my home");
  const { inner, axis } = site;
  console.log(`Portal: it goes at ${inner} (${axis === "x" ? "west to east" : "north to south"}).`);
  const a = axis === "x" ? new Vec3(1, 0, 0) : new Vec3(0, 0, 1);
  const { frame, inside } = portalFrame(inner, axis);
  const corner = (side: number, top: boolean): Vec3 => (side < 0 ? inner.minus(a) : inner.plus(a.scaled(2))).offset(0, top ? 3 : -1, 0);
  const { placeBlockResult } = await import("../../actions/blockPlacing");
  const { breakBlock } = await import("../../core/primitives");
  const place = async (name: string, p: Vec3): Promise<boolean> => {
    if (bot.blockAt(p)?.name === name) return true;
    await goTo(new pf.goals.GoalNear(p.x, p.y, p.z, 3));
    return (await placeBlockResult(name, p.x, p.y, p.z)).ok;
  };
  // Its floor first: cobblestone, level with the ground
  for (const f of floorOf(inner, axis).map(v)) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    const here = bot.blockAt(f);
    if (here?.name === "cobblestone") continue;
    if (isSolid(here)) {
      await goTo(new pf.goals.GoalNear(f.x, f.y + 1, f.z, 3));
      if (!(await breakBlock(f)).ok) continue; // (what's there does as floor)
    }
    if (!(await place("cobblestone", f))) return fail("refused", `I couldn't lay the floor for my portal at ${f}`);
  }
  // Bottom corners, the bottom row, the sides bottom up, top corners, the top row
  const bottom = frame.filter((c) => c.y === inner.y - 1).map(v);
  const sides = frame.filter((c) => c.y >= inner.y && c.y <= inner.y + 2).map(v).sort((p, q) => p.y - q.y);
  const top = frame.filter((c) => c.y === inner.y + 3).map(v);
  const steps: [string, Vec3][] = [
    ["cobblestone", corner(-1, false)],
    ["cobblestone", corner(1, false)],
    ...bottom.map((p): [string, Vec3] => ["obsidian", p]),
    ...sides.map((p): [string, Vec3] => ["obsidian", p]),
    ["cobblestone", corner(-1, true)],
    ["cobblestone", corner(1, true)],
    ...top.map((p): [string, Vec3] => ["obsidian", p]),
  ];
  for (const [name, p] of steps) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    if (!(await place(name, p))) return fail("refused", `I couldn't place ${name} at ${p} for the portal`);
  }
  // What's inside comes out (its walks put scaffolding there to reach the top)
  for (const c of inside.map(v)) {
    if (isAirish(bot.blockAt(c))) continue;
    await goTo(new pf.goals.GoalNear(c.x, c.y, c.z, 3));
    await breakBlock(c);
  }
  // Light it from inside the frame: flint and steel on the bottom row's top
  if (!inside.every((c) => isAirish(bot.blockAt(v(c))))) return fail("refused", "something is inside the portal frame");
  await goTo(new pf.goals.GoalNear(inner.x, inner.y, inner.z, 3));
  if (!(await equipItem("flint_and_steel")).ok) return fail("missing_items", "no flint and steel");
  const base = bot.blockAt(bottom[0]!);
  if (base) await useBlock(base);
  await sleep(1_000);
  if (bot.blockAt(inner)?.name !== "nether_portal") return fail("refused", "the portal didn't light");
  await noteEndgame({ overworldPortal: { x: inner.x, y: inner.y, z: inner.z }, overworldAxis: axis });
  protectPortals();
  // Its supports aren't needed any more: down they come (the top ones first)
  for (const s of [...supportsOf(inner, axis)].reverse().map(v)) {
    if (bot.blockAt(s)?.name !== "cobblestone") continue;
    await goTo(new pf.goals.GoalNear(s.x, s.y, s.z, 3));
    await breakBlock(s);
  }
  // Work within reach so cleanup doesn't send it through the lit portal.
  const { takeDownScaffolding } = await import("../../actions/scaffolding");
  if (!isCommandCancelled()) await takeDownScaffolding();
  const { pickupNearbyItems } = await import("../../actions/pickup");
  await pickupNearbyItems(bot, 6);
  report(`My Nether portal is lit at ${inner.x}, ${inner.y}, ${inner.z}!`);
  return ok();
}
