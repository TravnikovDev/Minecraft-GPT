// Path: src/skills/spreadStores.ts
// Its stores spread out from its shelter to its buildings. No more chests go
// in its shelter (placeHomeChest), and it filled up there while the chests
// and barrels in its buildings stood empty: once its shelter's chests are
// nearly full, the bulky things it doesn't work with there every day
// (blocks, logs, odds and ends) go to its buildings' chests, a whole kind at
// a time, to the chests that hold that kind already first, then the nearest.
// What it works with at home stays: tools, armour, weapons, food, fuel,
// torches, ingots, ores and gems.

import { Vec3 } from "vec3";
import { holdingOn } from "../core/arbiter";
import { bot } from "../core/body";
import { catalog } from "../core/catalog";
import { isCommandCancelled } from "../core/commandContext";
import { report } from "../core/narrator";
import { describeFailure, fail, ok, type ActionResult } from "../core/result";
import { forgetChest, loadChests, type KnownChest } from "../core/session";
import { enterShelter, shelterSlots } from "../actions/building";
import { breakBlockAt } from "../actions/blockBreaking";
import { pickupNearbyItems } from "../actions/pickup";
import { homeChests, slotsOf, slotsUsed, stackSize, storeItems, takeItems } from "../actions/storage";
import { buildingChests } from "./chestCare";

// With less than this share of its shelter's slots free it spreads them out, until this share is free
const CROWDED = 1 / 8;
const ROOMY = 1 / 4;
// Slots of its bag left free on a trip
const BAG_SPARE = 4;
// Trips in one turn
const TRIPS = 4;
// Its shelter's chests are taken from this near (it stands in its shelter)
const AT_HAND = 16;

// What it works with at home, besides tools, armour, weapons and food
const STAYS = /^(coal|charcoal|torch|stick|.+_ingot|raw_(iron|gold|copper)|.+_nugget|diamond|emerald|lapis_lazuli|redstone|.*bucket|ender_pearl|blaze_rod|flint_and_steel|shears|bow|crossbow|arrow|shield|fishing_rod|.+_seeds|wheat|bone_meal)$/;

/** True for what stays in its shelter's chests: what it works with at home. */
export function staysAtHome(name: string): boolean {
  const c = catalog();
  return STAYS.test(name) || c.toolKind(name) !== null || c.isArmor(name) || c.isFood(name) || c.isMeleeWeapon(name);
}

/**
 * What to take out of its shelter's chests (`contents`, all of them
 * together) to free `slots`: whole kinds, those that take the most room
 * first, never what `stays`. Pure.
 */
export function toSpread(contents: Map<string, number>, slots: number, stays: (name: string) => boolean, stack: (name: string) => number): Array<{ name: string; count: number }> {
  const kinds = [...contents].filter(([name, n]) => n > 0 && !stays(name)).map(([name, n]) => ({ name, count: n, slots: Math.ceil(n / stack(name)) }));
  kinds.sort((a, b) => b.slots - a.slots || a.name.localeCompare(b.name));
  const out: Array<{ name: string; count: number }> = [];
  let freed = 0;
  for (const k of kinds) {
    if (freed >= slots) break;
    // (no more than fits: the rest of a big kind on the next trip)
    const take = Math.min(k.slots, slots - freed);
    out.push({ name: k.name, count: Math.min(k.count, take * stack(k.name)) });
    freed += take;
  }
  return out;
}

/** Its shelter's chests' slots in all and free, as remembered; null with none, or one never looked into. */
function shelterRoom(): { total: number; free: number; contents: Map<string, number> } | null {
  const chests = homeChests();
  if (chests.length === 0 || chests.some((c) => c.contents === null)) return null;
  const contents = new Map<string, number>();
  for (const c of chests) for (const [name, n] of Object.entries(c.contents!)) contents.set(name, (contents.get(name) ?? 0) + n);
  const total = chests.reduce((n, c) => n + slotsOf(c), 0);
  return { total, free: total - chests.reduce((n, c) => n + slotsUsed(c.contents!), 0), contents };
}

const freeIn = (c: KnownChest): number => (c.contents === null ? slotsOf(c) : slotsOf(c) - slotsUsed(c.contents));

/** Slots its shelter's chests should have free and don't (0 with room enough there, or none in its buildings); null when it can't tell. */
export function storesToSpread(): number | null {
  // (an extra chest there is work too)
  if (extraShelterChests().length > 0 && buildingChests().some((c) => freeIn(c) > 0)) return 9;
  const room = shelterRoom();
  if (!room) return null;
  if (room.free >= room.total * CROWDED) return 0;
  const elsewhere = buildingChests().reduce((n, c) => n + Math.max(0, freeIn(c)), 0);
  if (elsewhere === 0) return 0;
  return Math.min(elsewhere, Math.ceil(room.total * ROOMY - room.free));
}

/** Its buildings' chests with room for `names`: those that hold one of them already first, then the nearest. */
function destinations(names: string[]): Vec3[] {
  const me = bot.entity.position;
  const holds = (c: KnownChest): number => (names.some((n) => (c.contents?.[n] ?? 0) > 0) ? 0 : 1);
  return buildingChests()
    .filter((c) => freeIn(c) > 0)
    .sort((a, b) => holds(a) - holds(b) || me.distanceTo(new Vec3(a.x, a.y, a.z)) - me.distanceTo(new Vec3(b.x, b.y, b.z)))
    .map((c) => new Vec3(c.x, c.y, c.z));
}

const carriedOf = (name: string): number => bot.inventory.items().filter((i) => i.name === name).reduce((n, i) => n + i.count, 0);

/** Takes `count` more of `name` out of its shelter's chests (one chest after another). */
async function takeOut(name: string, count: number): Promise<void> {
  const had = carriedOf(name);
  for (let tries = 0; tries < 6 && carriedOf(name) - had < count && !isCommandCancelled(); tries++) {
    const got = await takeItems([{ name, count: count - (carriedOf(name) - had) }], true, undefined, AT_HAND);
    if (!got || [...got.taken.values()].reduce((a, b) => a + b, 0) === 0) break;
  }
}

const cell = (p: { x: number; y: number; z: number }): string => `${p.x},${p.y},${p.z}`;

/** Chests in its shelter off its own places for them (stacked on its chests, from before it added none). */
export function extraShelterChests(): KnownChest[] {
  const slots = shelterSlots();
  if (!slots) return [];
  const own = new Set(slots.chests.map(cell));
  return homeChests().filter((c) => !own.has(cell(c)) && !(c.half && own.has(cell(c.half))));
}

/**
 * Its shelter's chests off its own places taken out: emptied, a bagful at a
 * time, into the chests in its buildings (those that hold the same things
 * first), then broken and picked up. How many it took out.
 */
export async function takeOutExtraChests(): Promise<number> {
  let out = 0;
  for (const c of extraShelterChests()) {
    if (isCommandCancelled()) break;
    const at = new Vec3(c.x, c.y, c.z);
    for (let trip = 0; trip < 12 && !isCommandCancelled(); trip++) {
      if (!(await enterShelter()).ok) return out;
      const block = bot.blockAt(at);
      if (!block || block.name !== "chest") break;
      // (a bagful taken out goes all the way, as in spreadStores)
      const put = await holdingOn(async () => {
        const got = await takeItems(null, true, block);
        const load = [...(got?.taken ?? [])].map(([name, count]) => ({ name, count })).filter((l) => l.count > 0);
        if (load.length === 0) return undefined;
        return storeItems("items", load, [], destinations(load.map((l) => l.name)));
      });
      if (put === undefined) break;
      if (!put || put.leftOver.size > 0 || put.problem) {
        console.log(`Shelter: no room in my buildings' chests for what's in the chest at ${at}; it stays for now.`);
        return out;
      }
    }
    if (isCommandCancelled() || !(await enterShelter()).ok) break;
    // Only once it's seen to be empty
    const now = loadChests().find((k) => k.x === c.x && k.y === c.y && k.z === c.z);
    if (!now || now.contents === null || Object.values(now.contents).some((n) => n > 0)) continue;
    let broken = true;
    for (const p of [at, ...(c.half ? [new Vec3(c.half.x, c.half.y, c.half.z)] : [])]) {
      if (bot.blockAt(p)?.name === "chest" && !(await breakBlockAt(p.x, p.y, p.z))) broken = false;
    }
    await pickupNearbyItems(bot, 4);
    if (!broken) continue;
    await forgetChest({ x: c.x, y: c.y, z: c.z, dimension: c.dimension });
    out++;
    console.log(`Shelter: took out the chest at ${at} (it stood off my own places for chests).`);
  }
  if (out > 0) report(`Took ${out} extra chest${out === 1 ? "" : "s"} out of my shelter; what was in ${out === 1 ? "it" : "them"} is in my buildings' chests now.`);
  return out;
}

/** A turn of the chore: trips from its shelter to its buildings' chests with its bulky stock. How many things it moved. */
export async function spreadStores(): Promise<ActionResult<{ did: number }>> {
  // Its extra chests there first: they go, and what's in them
  let moved = await takeOutExtraChests();
  const kinds = new Set<string>();
  for (let trip = 0; trip < TRIPS && !isCommandCancelled(); trip++) {
    const want = storesToSpread();
    if (!want) break;
    const home = await enterShelter();
    if (!home.ok) return moved > 0 ? ok({ did: moved }) : fail(home.reason, `I couldn't get into my shelter: ${describeFailure(home)}`);
    const bag = bot.inventory.emptySlotCount() - BAG_SPARE;
    const room = shelterRoom();
    if (bag <= 0 || !room) break;
    const plan = toSpread(room.contents, Math.min(want, bag), staysAtHome, stackSize);
    if (plan.length === 0) break;
    // A bagful once taken out goes all the way (a night that cut in sent it
    // back into its shelter's chests): only survival, threats and the owner
    // cut in on a trip
    const put = await holdingOn(async () => {
      const before = new Map(plan.map((p) => [p.name, carriedOf(p.name)]));
      for (const p of plan) if (!isCommandCancelled()) await takeOut(p.name, p.count);
      const load = plan.map((p) => ({ name: p.name, count: carriedOf(p.name) - before.get(p.name)! })).filter((l) => l.count > 0);
      if (load.length === 0 || isCommandCancelled()) return undefined;
      return storeItems("items", load, [], destinations(load.map((l) => l.name)));
    });
    if (put === undefined) break;
    for (const [name, n] of put?.stored ?? []) {
      moved += n;
      kinds.add(name);
    }
    if (!put || put.leftOver.size > 0 || put.problem) break;
  }
  // (in the log too: work cut short says nothing to the owner)
  if (moved > 0) console.log(`Shelter: moved ${moved} things out to my buildings' chests.`);
  if (moved > 0) report(`Moved ${moved} things (${[...kinds].map((k) => k.replace(/_/g, " ")).join(", ")}) from my shelter to the chests in my buildings.`);
  return moved > 0 ? ok({ did: moved }) : isCommandCancelled() ? fail("aborted", "stopped") : fail("refused", "nothing to move, or no room in my buildings' chests");
}
