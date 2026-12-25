// A small recovery room behind a dry wall, off the path between the portals.
import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import { bot } from "../../core/body";
import { breathe } from "../../core/chunks";
import { isCommandCancelled } from "../../core/commandContext";
import { closeStorage, depositInto, openStorage, withdrawFrom } from "../../core/containers";
import { forbiddenAt } from "../../core/forbidden";
import { KEEP, STOP_COLLECTING } from "../../core/limits";
import { diggingOnly, isProtected, placingOnly } from "../../core/movements";
import { breakBlock, goTo, knownBlock, placeBlockAt, useBlock, wakeUp } from "../../core/primitives";
import { fail, ok, type ActionResult } from "../../core/result";
import { wearBestArmor } from "../../actions/armor";
import { setClosedOff } from "../../actions/caveLighting";
import { whilePacking } from "../../actions/overflow";
import { CLIMB, packMeals, putInMine } from "../tripGear";
import { crossingStone, need } from "./dragonPrep";
import { homeByShortcut, toStrongholdByTunnel } from "./shortcut";
import { count, dimensionNow, endgame, noteEndgame, type Endgame } from "./state";
import type { P3 } from "./geometry";

type Site = NonNullable<Endgame["strongholdBase"]>;
const kit = STOP_COLLECTING.dragon;
const v = ({ x, y, z }: P3) => new Vec3(x, y, z);
const name = (p: Vec3) => knownBlock(p)?.name ?? "";
const air = (p: Vec3) => /^(air|cave_air)$/.test(name(p));
const rock = (p: Vec3) => /^(stone|deepslate|andesite|granite|diorite|tuff|(?:mossy_|cracked_)?stone_bricks)$/.test(name(p));
// Ore and stone used to patch a wall can stay in the shell. Never mine them for a room.
const solidWall = (p: Vec3) => rock(p) || /^(cobblestone|cobbled_deepslate|(?:deepslate_)?(?:coal|iron|copper|gold|redstone|lapis|diamond|emerald)_ore)$/.test(name(p));
const stopped = () => !bot.entity || isCommandCancelled() || dimensionNow() !== "overworld" || bot.health < kit.minHealth;
const at = (s: Site, depth: number, side = 0, up = 0) =>
  v(s.door).offset(depth * s.inward.x - side * s.inward.z, up, depth * s.inward.z + side * s.inward.x);
const approach = (s: Site) => at(s, -1 - (s.passage ?? 0));
const walk = (p: Vec3) => goTo(new pf.goals.GoalBlock(p.x, p.y, p.z), { offLedge: true, timeoutMs: 8000 });
const bedName = () => bot.inventory.items().find((i) => i.name.endsWith("_bed"))?.name;

// A two-high passage with a full block of rock between the room and any cave or liquid.
function sound(s: Site, fresh: boolean): boolean {
  for (let d = -(s.passage ?? 0); d <= 4; d++) {
    // One block across through the door, then three across up to the back wall.
    const halfWidth = d <= 0 ? 0 : 1;
    for (let side = -halfWidth - 1; side <= halfWidth + 1; side++) {
      for (let y = -1; y <= 2; y++) {
        // Check every exposed face. A diagonal corner touches no part of the opening.
        const faces = Number(d === 4) + Number(Math.abs(side) > halfWidth) + Number(y < 0 || y > 1);
        if (faces > 1) continue;
        const p = at(s, d, side, y);
        if (faces === 0) {
          if (isProtected(p) || forbiddenAt(p) || (fresh && !rock(p))) return false;
        } else if (!solidWall(p)) {
          // A raised ceiling over the pillow is safe only if the recess is sealed.
          if (fresh || d !== 3 || side !== -1 || y !== 2 || !air(p) ||
            ![p.offset(0, 1, 0), p.offset(1, 0, 0), p.offset(-1, 0, 0),
              p.offset(0, 0, 1), p.offset(0, 0, -1)].every(rock)) return false;
        }
      }
    }
  }
  return true;
}

async function findRoom(c: Vec3): Promise<Site | null> {
  const choices: Site[] = [];
  for (const [dx, dz] of [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ] as const) {
    for (let r = 4; r <= 10; r++) {
      await breathe();
      if (stopped()) return null;
      for (let i = -8; i <= 8; i++)
        for (let y = -3; y <= 1; y++) {
          const wall = c.offset(r * dx - i * dz, y, r * dz + i * dx);
          const inward = new Vec3(dx, 0, dz);
          const stand = wall.minus(inward);
          if (!air(stand) || !air(stand.offset(0, 1, 0)) || !solidWall(stand.offset(0, -1, 0)) || !rock(wall)) continue;
          // A narrow stretch of wall can lead into enough rock for the whole room.
          for (let passage = 0; passage <= 3; passage++) {
            const s = { door: wall.plus(inward.scaled(passage)), inward, passage };
            // The frame check after using the bed looks sixteen blocks around the aisle.
            if (at(s, 2).distanceTo(c) > 13) break;
            if (!sound(s, true)) continue;
            choices.push(s);
            break;
          }
        }
    }
  }
  const distance = (s: Site) => bot.entity.position.distanceTo(approach(s)) + (s.passage ?? 0);
  choices.sort((a, b) => distance(a) - distance(b));
  const tried = new Set<string>();
  for (const s of choices) {
    if (stopped() || tried.size >= 6) break;
    const stand = approach(s);
    if (tried.has(stand.toString())) continue;
    tried.add(stand.toString());
    if ((await walk(stand)).ok && sound(s, true)) {
      console.log(`Recovery room: reached ${stand}, ${s.passage} blocks to clear before the door at ${s.door}.`);
      return s;
    }
  }
  console.log(`Recovery room: ${choices.length} sealed sites, tried ${tried.size} approaches from the portal room.`);
  return null;
}

const reserve = { bread: kit.spareBread, iron_sword: 1, iron_pickaxe: 1, shield: 1 };
const chestStock: [string[], number][] = [
  [CLIMB, kit.spareBlocks],
  ...Object.entries(reserve).map(([item, n]): [string[], number] => [[item], n]),
];

async function supplies(s: Site, departure = false): Promise<boolean> {
  const chest = knownBlock(at(s, 3, 1));
  if (stopped() || chest?.name !== "chest") return false;
  const result = await openStorage(chest);
  if (!result.ok) return false;
  const window = result.value;
  try {
    const stockList: typeof chestStock = departure ? [...chestStock, [["golden_helmet"], 1]] : chestStock;
    for (const [items, n] of stockList) {
      const stored = () =>
        window
          .containerItems()
          .filter((i) => items.includes(i.name))
          .reduce((a, i) => a + i.count, 0);
      for (const stack of window.items?.() ?? []) {
        if (stored() >= n || stopped()) break;
        if (items.includes(stack.name) && !(await depositInto(window, stack, Math.min(stack.count, n - stored()))).ok) return false;
      }
      if (stored() < n) return false;
    }
    return !stopped();
  } finally {
    await closeStorage(window);
  }
}

function intact(s: Site): boolean {
  return (
    sound(s, false) &&
    name(at(s, 0)).endsWith("_door") &&
    name(at(s, 2, -1)).endsWith("_bed") &&
    name(at(s, 2, -1)) === name(at(s, 3, -1)) &&
    knownBlock(at(s, 2, -1))?.getProperties()["part"] === "foot" &&
    knownBlock(at(s, 3, -1))?.getProperties()["part"] === "head" &&
    name(at(s, 3, 1)) === "chest" &&
    name(at(s, 2, 1)) === "crafting_table" &&
    name(at(s, 1, 1)) === "torch" &&
    [1, 2, 3].every((d) => air(at(s, d)) && air(at(s, d, 0, 1)))
  );
}

async function buildRoom(): Promise<ActionResult> {
  const c = v(endgame().endPortal!);
  const { secureFrame } = await import("./stronghold");
  const clear = await secureFrame();
  if (!clear.ok) return clear;
  const s = endgame().strongholdBase ?? (await findRoom(c));
  if (stopped()) return fail("interrupted", "stopped checking the recovery room");
  if (!s || !sound(s, false)) return fail("no_support", "I need a dry wall beside the portal room");
  await noteEndgame({ strongholdBase: s });
  // The room has its own light. A wall torch at head height can block the door.
  setClosedOff(true);
  try {
    return await finishRoom(s);
  } finally {
    setClosedOff(false);
  }
}

async function finishRoom(s: Site): Promise<ActionResult> {
  const door = at(s, 0);
  if (!name(door).endsWith("_door")) {
    for (let d = -(s.passage ?? 0); d <= 3; d++) {
      if (stopped() || !(await walk(at(s, d - 1))).ok) return fail("unreachable", "I couldn't reach the next row of the room");
      for (const side of d > 0 ? [0, -1, 1] : [0])
        for (const y of [1, 0]) {
          const p = at(s, d, side, y);
          if (air(p) || (side && !y && /^(chest|crafting_table|torch|.*_bed)$/.test(name(p)))) continue;
          const temporaryLight = y === 1 && name(p) === "wall_torch";
          if (stopped() || (!rock(p) && !temporaryLight) || isProtected(p) || !(await breakBlock(p)).ok || !air(p))
            return fail("partial", "the recovery room is still being dug");
        }
    }
  }
  if (stopped() || !(await walk(at(s, 1))).ok) return fail("unreachable", "I couldn't get inside the room");
  const down = new Vec3(0, -1, 0);
  for (const [p, item] of [
    [at(s, 3, 1), "chest"],
    [at(s, 2, 1), "crafting_table"],
    [at(s, 2, -1), bedName()],
    [at(s, 1, 1), "torch"],
    [door, "oak_door"],
  ] as const) {
    if (stopped()) return fail("aborted", "stopped furnishing the recovery room");
    if (!air(p)) continue;
    if (!item || !(await placeBlockAt(item, p, { against: down, exactly: true, look: v(s.inward) })).ok)
      return fail("partial", "the recovery room still needs its furnishings");
  }
  if (!intact(s) || !(await walk(at(s, 2))).ok || !(await supplies(s)))
    return fail("partial", "I couldn't confirm the bed, clear exit and recovery chest");
  if (!(await walk(at(s, -1))).ok) return fail("unreachable", "I couldn't leave the recovery room");
  const block = knownBlock(door);
  if (block?.getProperties()["open"]) {
    await useBlock(block);
    await bot.waitForTicks(5);
  }
  if (stopped() || !intact(s) || knownBlock(door)?.getProperties()["open"] !== false) return fail("partial", "the door isn't secure");
  await noteEndgame({ strongholdBase: { ...s, ready: true, reserveStocked: true } });
  return ok();
}

export function nearBase(): boolean {
  const c = endgame().endPortal;
  return !!c && dimensionNow() === "overworld" && !!bot.entity && bot.entity.position.distanceTo(v(c)) < 40;
}

async function packBase(): Promise<ActionResult> {
  const home = await (await import("../choreTurns")).comeHome();
  if (!home.ok) return home;
  await (await import("./netherTrip")).storeBuildingLoad();
  // Full seed stacks can leave room for only part of the stone at home,
  // sending the bot down the mine for the rest.
  const atHome = new Set(["ender_eye", "ender_pearl", "bow", "arrow", ...KEEP.trip.leaveAtHome]);
  for (const { name } of bot.inventory.items()) if (name.endsWith("_seeds")) atHome.add(name);
  const leave = [...atHome].filter((n) => count(n)).map((name) => ({ name, count: null }));
  if (leave.length) await putInMine(leave);
  if (isCommandCancelled()) return fail("aborted", "stopped packing");
  if (count("ender_eye", "ender_pearl")) return fail("full", "I need safe storage for my eyes and pearls at home");
  const load = kit.spareBlocks + KEEP.trip.netherStone;
  const stone = await crossingStone(load);
  if (!stone.ok) return stone;
  await wearBestArmor();
  await packMeals();
  const bed = await (await import("../milestones")).bedInHand();
  if (!bed.ok) return bed;
  for (const [item, n] of Object.entries({
    ...reserve,
    chest: 1,
    crafting_table: 1,
    oak_door: 1,
    torch: kit.torches,
    bread: KEEP.carried.food + kit.spareBread + kit.travelMeals,
    diamond_pickaxe: 1,
    diamond_sword: 1,
    golden_helmet: 1,
    flint_and_steel: 1,
  })) {
    const got = await need(item, n);
    if (!got.ok) return got;
  }
  if (count(...CLIMB) < load) return fail("missing_items", "I need stone for the route and the recovery chest");
  if (
    !bedName() ||
    !count("diamond_pickaxe") ||
    !count("diamond_sword") ||
    bot.inventory.slots[45]?.name !== "shield" ||
    !count("shield") ||
    stopped()
  )
    return fail("missing_items", "I need my bed and both shields for the supply run");
  return (await import("../choreTurns")).comeHome();
}

/** Keep the home spawn until the actual departure. Even a partial build comes back by the ladder. */
export async function establishBase(): Promise<ActionResult> {
  if (!endgame().shortcut?.verified || !endgame().endPortal) return fail("not_ready", "no checked stronghold route");
  if (dimensionNow() === "the_nether") {
    if (!endgame().baseTrip) return fail("not_ready", "the base trip starts at home");
    const home = await homeByShortcut();
    if (!home.ok) return home;
    await noteEndgame({ baseTrip: false });
    return endgame().strongholdBase?.ready ? ok() : fail("partial", "home again after the interrupted trip");
  }
  if (dimensionNow() !== "overworld") return fail("refused", "the recovery room belongs in the Overworld");
  if (!nearBase()) {
    if (endgame().baseTrip) await noteEndgame({ baseTrip: false });
    if (endgame().strongholdBase?.ready) return ok();
    const packed = await whilePacking(
      /^(.*_bed|chest|oak_door|crafting_table|torch|shield|iron_.*|bread|cobblestone|cobbled_deepslate|golden_helmet|flint_and_steel)$/,
      packBase,
    );
    if (!packed.ok) return packed;
    await noteEndgame({ baseTrip: true });
    const trip = await toStrongholdByTunnel();
    if (!trip.ok) {
      if (dimensionNow() === "overworld" && !nearBase()) await noteEndgame({ baseTrip: false });
      return trip;
    }
  }
  await wearBestArmor();
  const result = endgame().strongholdBase?.ready
    ? ok()
    : await diggingOnly(
        () => false,
        () => placingOnly(() => false, buildRoom),
      );
  if (isCommandCancelled() || !nearBase()) return fail("interrupted", "my base trip was interrupted");
  const home = await homeByShortcut();
  if (!home.ok) return home;
  await noteEndgame({ baseTrip: false });
  return result;
}

/** A remote respawn point must never replace the coordinates of the home bed. */
export async function setDepartureSpawn(rescue = false): Promise<ActionResult> {
  const s = endgame().strongholdBase;
  if (!s?.ready || !nearBase() || !intact(s) || stopped()) return fail("not_ready", "the stronghold base isn't secure");
  if (!(await walk(at(s, 2))).ok) return fail("missing_items", "I couldn't reach the recovery chest");
  if (!rescue) {
    const stocked = await supplies(s, true);
    if (s.reserveStocked !== stocked) await noteEndgame({ strongholdBase: { ...s, reserveStocked: stocked } });
    if (!stocked) return fail("missing_items", "I need my recovery supplies");
  }
  const bed = knownBlock(at(s, 2, -1));
  if (!bed?.name.endsWith("_bed") || stopped()) return fail("refused", "no safe Overworld bed");
  const { useBedByDay } = await import("../../commands/Sleep");
  const reply = await useBedByDay(bed, bed.position.toString());
  const slept = bot.isSleeping;
  if (slept) await wakeUp();
  return (reply.spawnSet || slept) && !stopped() && !bot.isSleeping ? ok() : fail("refused", "the server didn't confirm my spawn");
}

// Leave gold behind even on a rescue. With no drops left, the tunnel still
// leads to the village where the expedition can be equipped again.
export async function takeReturnHelmet(): Promise<boolean> {
  if (count("golden_helmet") || bot.inventory.slots[5]?.name === "golden_helmet") return true;
  return takeReserve([[["golden_helmet"], 1]]);
}

async function takeReserve(list: typeof chestStock): Promise<boolean> {
  const s = endgame().strongholdBase;
  if (!s?.ready || !nearBase() || stopped() || !(await walk(at(s, 2))).ok) return false;
  const chest = knownBlock(at(s, 3, 1));
  if (chest?.name !== "chest") return false;
  const opened = await openStorage(chest);
  if (!opened.ok) return false;
  const window = opened.value;
  try {
    for (const [names, n] of list) {
      const short = () =>
        n -
        (window.items?.() ?? []).filter((item) => names.includes(item.name)).reduce((sum, item) => sum + item.count, 0) -
        Number(names.includes("shield") && bot.inventory.slots[45]?.name === "shield");
      for (const item of window.containerItems()) {
        if (short() <= 0) break;
        if (stopped()) return false;
        if (names.includes(item.name) && !(await withdrawFrom(window, item, Math.min(short(), item.count))).ok) return false;
      }
      if (short() > 0) return false;
    }
    return true;
  } finally {
    await closeStorage(window);
  }
}

export async function takeRescueKit(): Promise<boolean> {
  if (rescueReady()) return true;
  // Even an interrupted withdrawal can leave the chest short.
  const s = endgame().strongholdBase;
  if (s?.reserveStocked) await noteEndgame({ strongholdBase: { ...s, reserveStocked: false } });
  if (!(await takeReserve(chestStock))) return false;
  await wearBestArmor();
  return rescueReady();
}

export function rescueReady(): boolean {
  return (
    count("iron_pickaxe") > 0 &&
    count("iron_sword") > 0 &&
    count(...CLIMB) >= kit.spareBlocks &&
    count("bread") > 0 &&
    bot.inventory.slots[45]?.name === "shield"
  );
}

export async function packReserve(): Promise<ActionResult> {
  // Mining iron for a second set can put the packed crossing stone back in storage.
  const s = endgame().strongholdBase;
  for (const [item, n] of Object.entries({
    ...(s?.ready && s.reserveStocked ? {} : reserve),
    golden_helmet: kit.travelHelmets,
    bread: KEEP.carried.food + kit.travelMeals + kit.spareBread,
  })) {
    const got = await need(item, n);
    if (!got.ok) return got;
  }
  return ok();
}
