// Path: src/skills/canes.ts
// Its sugar cane, for the paper of its library's books: planted by the water
// near its home from the canes it has, and cut over their lowest block as
// they grow, which stays and grows again. With none growing wild near its
// home it couldn't get any; a few planted grow into all it needs. What it
// planted is kept in `memory.canes`.

import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import { bot } from "../core/body";
import { rareNear, statesOf } from "../core/chunks";
import { isCommandCancelled } from "../core/commandContext";
import { forbiddenAt } from "../core/forbidden";
import { isProtected } from "../core/movements";
import { overGround } from "../core/overGround";
import { breakBlock, goTo, knownBlock, placeBlockAt } from "../core/primitives";
import { fail, ok, type ActionResult } from "../core/result";
import { getMemory, getPlaces, updateMemory } from "../managers/persistenceManager";
import { nearMyHouses } from "../building/myHouse";
import { shelter } from "./capabilities";
import { onARoad } from "./roads";

type Cell = { x: number; y: number; z: number };

// What sugar cane is planted on, and how far from its home it plants
const CANE_GROUND = new Set(["grass_block", "dirt", "coarse_dirt", "podzol", "rooted_dirt", "mud", "moss_block", "sand", "red_sand"]);
const CANE_RANGE = 48;
// The most it keeps planted (a field of canes: 3 a cut every few game days)
const MOST_CANES = 32;
// Its fields' ring, its houses and its roads are kept free of them
const OFF_FIELDS = 2;
const OFF_HOUSES = 3;

const AROUND = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];
const key = (p: Cell): string => `${p.x},${p.y},${p.z}`;

/** Its canes: the block each grows from (the lowest cane). */
export const myCanes = (): Cell[] => (getMemory().canes ?? []).map((c) => ({ x: c.x, y: c.y, z: c.z }));

/** Canes it carries. */
const carried = (): number => bot.inventory.items().filter((i) => i.name === "sugar_cane").reduce((n, i) => n + i.count, 0);

const inAField = (p: Cell): boolean =>
  getPlaces("farm").some((f) => Math.max(Math.abs(p.x - f.x), Math.abs(p.z - f.z)) <= Number(f.details?.["reserve"] ?? f.details?.["half"] ?? 4) + OFF_FIELDS);

/**
 * Where a cane can go, round `home`: an open cell on ground it grows on with
 * water right beside that ground (still or not), off its fields, houses and
 * roads, its nearest first. Pure over the world it has loaded.
 */
export function caneSpots(home: Cell, taken: Set<string>): Vec3[] {
  const water = rareNear(home, CANE_RANGE, statesOf(["water"]));
  const out = new Map<string, Vec3>();
  for (const w of water) {
    // (water at the ground's level: a river's or a pond's surface)
    if (knownBlock(w.offset(0, 1, 0))?.boundingBox !== "empty") continue;
    for (const d of AROUND) {
      const ground = w.plus(d);
      const at = ground.offset(0, 1, 0);
      const k = key(at);
      if (out.has(k) || taken.has(k)) continue;
      if (!CANE_GROUND.has(knownBlock(ground)?.name ?? "")) continue;
      const here = knownBlock(at);
      if (!here || !/^(air|cave_air|short_grass|grass|fern)$/.test(here.name)) continue;
      if (isProtected(at) || forbiddenAt(at) !== null || inAField(at) || onARoad(at) || nearMyHouses(at, OFF_HOUSES)) continue;
      out.set(k, at);
    }
  }
  const from = new Vec3(home.x, home.y, home.z);
  return [...out.values()].sort((a, b) => a.distanceTo(from) - b.distanceTo(from));
}

/** Its canes that have grown a block or more over the one they grow from. */
export function grownCanes(): Vec3[] {
  return myCanes()
    .map((c) => new Vec3(c.x, c.y + 1, c.z))
    .filter((p) => knownBlock(p)?.name === "sugar_cane");
}

/** How many more canes it would plant now (of those it has, up to MOST_CANES). */
export const canesToPlant = (): number => Math.max(0, Math.min(MOST_CANES - myCanes().length, carried()));

/**
 * One turn at its canes: the grown ones cut over their lowest block (it
 * stands by each; what falls is picked up), then what it carries planted
 * by the water, the nearest spots first. Ok with how many it cut.
 */
export async function tendCanes(): Promise<ActionResult<{ did: number }>> {
  const home = shelter();
  if (!home) return fail("not_found", "no home yet");
  const { pickupNearbyItems } = await import("../actions/pickup");
  let cut = 0;
  // Its canes that are gone (someone took them, or the water went) forgotten
  const standing = myCanes().filter((c) => {
    const b = knownBlock(new Vec3(c.x, c.y, c.z));
    return b === null || b.name === "sugar_cane";
  });
  if (standing.length !== myCanes().length) await updateMemory({ canes: standing.map((c) => ({ ...c, dimension: "overworld" })) });
  for (const top of grownCanes()) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    const walked = await overGround(() => goTo(new pf.goals.GoalNear(top.x, top.y, top.z, 2)));
    if (!walked.ok && top.distanceTo(bot.entity.position) > 4) continue;
    // (from the top down: each block it breaks brings what's over it down with it)
    if ((await breakBlock(top)).ok) cut++;
    await pickupNearbyItems(bot, 4);
  }
  // Its canes it carries, and those in its chests near home, planted (never
  // from its mine's chests: it went down and dug its way to a floor's chest for a few)
  const { storedInReach, takeItems } = await import("../actions/storage");
  const want = Math.max(0, MOST_CANES - myCanes().length);
  if (want > 0 && carried() < want && storedInReach("sugar_cane") > 0) await takeItems([{ name: "sugar_cane", count: want - carried() }], true);
  let planted = 0;
  const taken = new Set(myCanes().map(key));
  for (const spot of canesToPlant() > 0 ? caneSpots(home, taken) : []) {
    if (canesToPlant() === 0 || isCommandCancelled()) break;
    const walked = await overGround(() => goTo(new pf.goals.GoalNear(spot.x, spot.y, spot.z, 2)));
    if (!walked.ok && spot.distanceTo(bot.entity.position) > 4) continue;
    const put = await placeBlockAt("sugar_cane", spot, { against: new Vec3(0, -1, 0) });
    if (!put.ok || knownBlock(spot)?.name !== "sugar_cane") continue;
    planted++;
    await updateMemory({ canes: [...(getMemory().canes ?? []), { x: spot.x, y: spot.y, z: spot.z, dimension: "overworld" }] });
  }
  if (cut + planted > 0) console.log(`Canes: cut ${cut}, planted ${planted}; ${myCanes().length} growing by the water near home.`);
  if (cut === 0 && planted === 0) return fail("not_found", myCanes().length > 0 ? "none of my canes have grown yet" : "I have no sugar cane to plant, or no place by the water near home for it");
  return ok({ did: cut + planted });
}
