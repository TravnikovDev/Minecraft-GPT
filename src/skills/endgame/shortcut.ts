// The stronghold and home each have a portal at either end of one covered tunnel.
import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import { bot } from "../../core/body";
import { breathe } from "../../core/chunks";
import { isCommandCancelled } from "../../core/commandContext";
import { KEEP, STOP_COLLECTING } from "../../core/limits";
import { isProtected } from "../../core/movements";
import { equipItem, goTo, knownBlock, useBlock } from "../../core/primitives";
import { fail, ok, type ActionResult } from "../../core/result";
import { report } from "../../core/narrator";
import { withGoldHelmet } from "../../actions/armor";
import { portalFrame, type P3 } from "./geometry";
import { landingRoom, portalAt, protectPortals, supportsOf } from "./portalSite";
import { connectShortcut, digShortcut, shortcutLoad, shortcutPlan, walkShortcut } from "./netherTunnels";
import { asNetherTrip, keepSafeInTheNether, netherTrip, packStone } from "./netherTrip";
import { count, dimensionNow, endgame, noteEndgame, throughPortal, type Gate } from "./state";
import { CLIMB, fromMyChests, packMeals } from "../tripGear";

const v = (p: P3): Vec3 => new Vec3(p.x, p.y, p.z);
const air = (p: P3): boolean => /^(air|cave_air)$/.test(knownBlock(v(p))?.name ?? "");
const rock = (p: P3): boolean => /^(stone|deepslate|andesite|granite|diorite|tuff)$/.test(knownBlock(v(p))?.name ?? "");
const solid = (p: P3): boolean => knownBlock(v(p))?.boundingBox === "block";
// A full landing on either side keeps the return trip clear of the frame.
function landings(g: Gate): Vec3[] {
  const lane = g.axis === "x" ? new Vec3(0, 0, 1) : new Vec3(1, 0, 0);
  return portalFrame(g.inner, g.axis).inside.flatMap((p) => [v(p).plus(lane), v(p).minus(lane)]).flatMap((p) =>
    p.y === g.inner.y ? [p.offset(0, -1, 0), p] : [p]);
}

function footing(g: Gate): Vec3[] {
  const bottom = [...portalFrame(g.inner, g.axis).frame, ...supportsOf(g.inner, g.axis), ...landings(g)];
  return bottom.filter((p) => p.y === g.inner.y - 1).map((p) => v(p).offset(0, -1, 0));
}

const atGate = (g: Gate): boolean => {
  const seen = portalAt(bot.entity.position);
  return seen?.axis === g.axis && seen.inner.equals(v(g.inner));
};

async function supplies(item: string, n: number): Promise<ActionResult> {
  if (item === "cobblestone") {
    // The landing and frame corners can use either stone from the lava trip.
    if (count(...CLIMB) < n) await packStone(n);
    if (isCommandCancelled()) return fail("aborted", "stopped");
    n -= count("cobbled_deepslate");
  }
  if (count(item) >= n) return ok();
  await fromMyChests(item, n - count(item));
  if (count(item) >= n) return ok();
  const { acquire } = await import("../acquire");
  const { liveWorld } = await import("../world");
  if (item !== "obsidian") return acquire(item, n, liveWorld);
  // Each pour returns its bucket. A second portal can come long after
  // the mine's iron floors are spent. Keep a bucket for the water.
  const { storedInReach } = await import("../../actions/storage");
  const available = (name: string) => count(name) + storedInReach(name);
  while (count(item) < n) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    const water = available("water_bucket") ? 0 : 1;
    const buckets = available("bucket") + Math.floor(available("iron_ingot") / 3);
    const batch = Math.max(1, available("lava_bucket") + buckets - water);
    const target = Math.min(n, count(item) + batch);
    const got = await acquire(item, target, liveWorld);
    if (!got.ok) return got;
    if (count(item) < target) return fail("partial", "I need the rest of my obsidian from storage");
  }
  return ok();
}

// The arrival has a floor on both sides. Only natural rock may come out,
// leaving the stronghold, the frame over lava and other builds intact.
async function chooseGate(center: P3): Promise<Gate | null> {
  const here = bot.entity.position.floored();
  // The last stair can be three blocks above the floor beside the ring.
  const levels = new Set([here.y, here.y - 1, here.y + 1, here.y - 2, here.y + 2, center.y - 2]);
  let sites = 0;
  for (let radius = 1; radius <= 14; radius++) {
    await breathe();
    if (isCommandCancelled()) return null;
    for (let dx = -radius; dx <= radius; dx++) for (let dz = -radius; dz <= radius; dz++) {
      if (Math.max(Math.abs(dx), Math.abs(dz)) !== radius) continue;
      for (const y of levels) for (const axis of ["x", "z"] as const) {
        const inner = new Vec3(here.x + dx, y + 1, here.z + dz);
        if (inner.distanceTo(v(center)) > 18 || inner.distanceTo(v(center)) < 6) continue;
        const lane = axis === "x" ? new Vec3(0, 0, 1) : new Vec3(1, 0, 0);
        const stand = inner.offset(0, -1, 0);
        const front = [stand.plus(lane), stand.minus(lane)].find((p) => air(p) && air(p.offset(0, 1, 0)) && solid(p.offset(0, -1, 0)));
        if (!front) continue;
        const { frame, inside } = portalFrame(inner, axis);
        const space = [...frame, ...inside, ...supportsOf(inner, axis), ...landings({ inner, axis })];
        if (!space.every((p) => !isProtected(p) && (air(p) || rock(p)))) continue;
        // Use the stronghold's brick floor. Patch small holes before standing
        // a frame over them. Keep the entire footprint clear of the lava pool.
        const floor = footing({ inner, axis });
        const brick = (p: Vec3) => /^(cracked_|mossy_)?stone_bricks$/.test(knownBlock(p)?.name ?? "");
        if (!floor.some(brick) || floor.some((p) => Math.max(Math.abs(p.x - center.x), Math.abs(p.z - center.z)) <= 3 ||
            isProtected(p) || !(brick(p) || rock(p) || air(p) || knownBlock(p)?.name === "cobblestone"))) continue;
        if (floor.filter(air).length > 2 || floor.some((p) => air(p) && !floor.some((q) => solid(q) && q.distanceTo(p) === 1))) continue;
        if (isCommandCancelled() || dimensionNow() !== "overworld") return null;
        sites++;
        if (!(await goTo(new pf.goals.GoalBlock(front.x, front.y, front.z))).ok) continue;
        console.log(`Stronghold gate: reached landing at ${front} from ${here}, frame at ${inner} along ${axis}.`);
        return { inner: { x: inner.x, y: inner.y, z: inner.z }, axis };
      }
    }
  }
  console.log(`Stronghold gate: reached none of ${sites} safe sites from ${here} at levels ${[...levels].join(", ")}.`);
  return null;
}

async function lightGate(g: Gate, stop: () => boolean): Promise<ActionResult> {
  const { frame, inside } = portalFrame(g.inner, g.axis);
  const lit = (): boolean => inside.every((p) => knownBlock(v(p))?.name === "nether_portal");
  if (lit()) return ok();
  const { placeBlockResult } = await import("../../actions/blockPlacing");
  const { breakBlockAtResult } = await import("../../actions/blockBreaking");
  for (const floor of footing(g)) {
    if (stop()) return fail("aborted", "stopped");
    if (solid(floor)) continue;
    if (!air(floor)) return fail("occupied", "the landing isn't dry");
    const put = await placeBlockResult(count("cobblestone") ? "cobblestone" : "cobbled_deepslate", floor.x, floor.y, floor.z);
    if (!put.ok) return put;
    if (!solid(floor)) return fail("reverted", "the landing didn't stay in place");
  }
  const corners = supportsOf(g.inner, g.axis);
  const steps = [...frame, ...corners].sort((a, b) => a.y - b.y || Number(corners.includes(b)) - Number(corners.includes(a)));
  const clear = [...inside, ...landings(g)];
  for (const p of [...clear, ...steps]) {
    if (stop()) return fail("aborted", "stopped building the shortcut portal");
    const name = knownBlock(v(p))?.name;
    if (frame.includes(p) && name === "obsidian") continue;
    if (corners.includes(p) && solid(p)) continue;
    if (!air(p)) {
      if (!(dimensionNow() === "overworld" && rock(p)) && !/^(wall_)?torch$/.test(name ?? "")) return fail("occupied", "the portal site is blocked");
      const cleared = await breakBlockAtResult(p.x, p.y, p.z);
      if (!cleared.ok) return cleared;
    }
    if (clear.includes(p)) continue;
    const stone = count("cobblestone") ? "cobblestone" : "cobbled_deepslate";
    const item = corners.includes(p) ? stone : "obsidian";
    const put = await placeBlockResult(item, p.x, p.y, p.z);
    if (!put.ok) return put;
    if (knownBlock(v(p))?.name !== item) return fail("reverted", "the shortcut frame didn't stay in place");
  }
  if (stop() || !inside.every(air)) return fail("not_ready", "the frame isn't clear");
  // Light it from beside the frame. Standing inside it starts the crossing.
  const feet = landings(g).filter((p) => p.y === g.inner.y - 1).sort((a, b) =>
    a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position));
  for (const p of feet) {
    if (stop()) return fail("aborted", "stopped");
    if (solid(p.offset(0, -1, 0)) && (await goTo(new pf.goals.GoalBlock(p.x, p.y, p.z))).ok) break;
  }
  if (!feet.some((p) => p.equals(bot.entity.position.floored())) || stop()) return fail("unreachable", "I couldn't reach the frame to light it");
  const base = knownBlock(v(g.inner).offset(0, -1, 0));
  if (!base || !(await equipItem("flint_and_steel")).ok) return fail("missing_items", "I can't light the frame");
  await useBlock(base);
  await bot.waitForTicks(20);
  return lit() ? ok() : fail("refused", "the shortcut portal didn't light");
}

async function homeForSupplies(): Promise<ActionResult> {
  const { inStrongholdApproach, backToShore } = await import("./stronghold");
  if (inStrongholdApproach(true) && !(await backToShore()))
    return fail("unreachable", "I couldn't get back along the stronghold passage");
  if (isCommandCancelled()) return fail("aborted", "stopped");
  return (await import("../choreTurns")).comeHome();
}

// Pack before following the first eye. A retry in the field already has
// the frame and can replenish ordinary stone on the descent.
export async function packRoomGate(placed = 0): Promise<ActionResult> {
  const ready = count("obsidian") + placed >= STOP_COLLECTING.obsidian && count("flint_and_steel") > 0 &&
    (!endgame().endPortal || endgame().shortcut || count(...CLIMB) >= STOP_COLLECTING.shortcutStone);
  if (!ready) {
    console.log(`Stronghold portal: resupplying with ${count("obsidian")} obsidian, ${count("flint_and_steel")} flint and steel on hand.`);
    const home = await homeForSupplies();
    if (!home.ok) return home;
    await packMeals();
    const { packShields } = await import("../nightHunt");
    await packShields("Stronghold");
    for (const [item, n] of [["obsidian", STOP_COLLECTING.obsidian - placed], ["flint_and_steel", 1], ["cobblestone", STOP_COLLECTING.shortcutStone]] as const) {
      if (isCommandCancelled()) return fail("aborted", "stopped");
      const got = await supplies(item, n);
      if (!got.ok) return got;
    }
    // The lava trip puts spare gear away. Check again before the long walk.
    await packShields("Stronghold");
    if (!["shield", "totem_of_undying"].includes(bot.inventory.slots[45]?.name ?? ""))
      return fail("missing_items", "I need protection for the walk to the stronghold");
    await packMeals();
    if (count("bread") < KEEP.carried.food) {
      const food = await supplies("bread", KEEP.carried.food);
      if (!food.ok) return food;
    }
    if (count("obsidian") + placed < STOP_COLLECTING.obsidian || !count("flint_and_steel"))
      return fail("missing_items", "I need my portal materials before leaving home");
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");
  return ok();
}

async function buildRoomGate(): Promise<ActionResult> {
  const { endPortal, netherPortal, netherAxis } = endgame();
  if (!endPortal || !netherPortal || !netherAxis) return fail("not_ready", "I need both the portal room and my Nether base");
  let link = endgame().shortcut;
  const nearRoom = bot.entity.position.distanceTo(v(endPortal)) < 32;
  const placed = link && nearRoom ? portalFrame(link.room.inner, link.room.axis).frame.filter((p) => knownBlock(v(p))?.name === "obsidian").length : 0;
  const packed = await packRoomGate(placed);
  if (!packed.ok) return packed;
  const there = await (await import("./stronghold")).toPortalRoom();
  if (!there.ok) return there;
  if (link) {
    const { x, y, z } = link.room.inner;
    const near = await goTo(new pf.goals.GoalNear(x, y, z, 3));
    if (!near.ok) return near;
  } else {
    const room = await chooseGate(endPortal);
    if (!room) return fail("not_found", "no safe spot beside the stronghold portal room");
    const plan = shortcutPlan(netherPortal, netherAxis, room.inner);
    if (!plan) return fail("refused", "the two Nether portals would be too close");
    link = { room, ...plan, dug: 0 };
    await noteEndgame({ shortcut: link });
  }
  const made = await lightGate(link.room, () => isCommandCancelled() || dimensionNow() !== "overworld");
  if (!made.ok) return made;
  await noteEndgame({ shortcut: { ...link, lit: true } });
  protectPortals();
  return fail("partial", "the stronghold side is lit, next comes the tunnel from home");
}

async function cross(from: Gate, to: Gate, dim: "overworld" | "the_nether"): Promise<ActionResult> {
  const went = await throughPortal(from.inner, dim);
  if (!went.ok) return went;
  if (!atGate(to)) return fail("refused", "the portal led somewhere else");
  return ok();
}

async function checkLink(stop: () => boolean): Promise<boolean> {
  if (!(await walkShortcut(true)) || stop()) return false;
  if (!(await connectShortcut(stop)) || stop()) return false;
  const link = endgame().shortcut!;
  if (link.way && !link.enclosed) {
    report("I'm enclosing the stronghold gate at the foot of my ladder.");
    if (!(await (await import("./portalLanding")).encloseLanding(link, stop))) return false;
  }
  const lit = link.way ? ok() : await lightGate(link.far, stop);
  if (!lit.ok) {
    console.log(`Stronghold tunnel: ${lit.detail}`);
    return false;
  }
  if (stop()) return false;
  const over = await cross(link.far, link.room, "overworld");
  if (!over.ok || isCommandCancelled()) return false;
  keepSafeInTheNether(false);
  try {
    const room = endgame().endPortal!;
    const there = await goTo(new pf.goals.GoalNear(room.x, room.y, room.z, 5));
    const reached = there.ok && knownBlock(v(room).offset(2, 0, 0))?.name === "end_portal_frame";
    if (isCommandCancelled() || !(await cross(link.room, link.far, "the_nether")).ok) return false;
    return reached;
  } finally {
    keepSafeInTheNether(dimensionNow() === "the_nether");
  }
}

/** First the portal at the stronghold. Only enter it after the matching frame and covered route stand. */
export async function buildShortcut(): Promise<ActionResult> {
  const link = endgame().shortcut;
  if (dimensionNow() !== "overworld") return fail("not_ready", "I need to start at home");
  if (!link?.lit) return buildRoomGate();
  const portalBlocks = link.whole && link.surveyed && !link.way ? STOP_COLLECTING.obsidian : 0;
  const roomBlocks = link.way?.open && !link.enclosed ? landingRoom(link.far, link.way.exit).shell.length : 0;
  const home = await homeForSupplies();
  if (!home.ok) return home;
  if (portalBlocks) {
    const got = await supplies("obsidian", portalBlocks);
    if (!got.ok) return got;
  }
  const load = link.whole ? {} : shortcutLoad(link.tunnel, link.dug);
  const trip = await netherTrip(async (turnBack) => {
    if (!link.whole) {
      await digShortcut(turnBack);
      return false;
    }
    const works = await checkLink(() => isCommandCancelled() || dimensionNow() !== "the_nether" || Boolean(turnBack()));
    if (isCommandCancelled() || dimensionNow() !== "the_nether") return false;
    return (await walkShortcut(false)) && works;
  }, { ...load, shortcut: true, portalBlocks, roomBlocks, building: !!roomBlocks || !link.whole || (!portalBlocks && !link.way?.open) });
  if (!trip.ok) {
    const now = endgame().shortcut;
    if (trip.reason === "partial" && now && ((!link.surveyed && now.surveyed) ||
        (now.way?.levels ?? 0) > (link.way?.levels ?? 0) || (now.way?.done ?? 0) > (link.way?.done ?? 0) || (!link.way?.open && now.way?.open))) {
      return { ...trip, advanced: true, detail: now.way ? `the portal ladder has ${now.way.levels} levels` : "the portal site is checked" };
    }
    if (trip.reason === "partial" && !link.whole && now && (now.dug > link.dug || now.whole)) {
      const progress = now.whole ? "the tunnel is sealed" : `the tunnel now reaches column ${now.dug}`;
      return { ...trip, advanced: true, detail: `${progress}, ${trip.detail}` };
    }
    return trip;
  }
  if (!link.whole || dimensionNow() !== "overworld") return fail("partial", "the return trip is still unchecked");
  const checked = endgame().shortcut!;
  await noteEndgame({ shortcut: { ...checked, verified: true, enclosed: Boolean(checked.way) } });
  protectPortals();
  report("My tunnel from home to the stronghold works both ways.");
  return ok();
}

/** For later trips to the End. Never cross the open Nether to get there. */
export async function toStrongholdByTunnel(): Promise<ActionResult> {
  const { shortcut, overworldPortal, netherPortal, netherAxis } = endgame();
  if (!shortcut?.verified || !overworldPortal || !netherPortal || !netherAxis) return fail("not_ready", "the stronghold shortcut hasn't been checked");
  return asNetherTrip(async () => {
    const went = await withGoldHelmet(() => throughPortal(overworldPortal, "the_nether"));
    if (!went.ok) return went;
    keepSafeInTheNether(true);
    try {
      if (!atGate({ inner: netherPortal, axis: netherAxis }) || !(await walkShortcut(true))) return fail("unreachable", "I couldn't follow my stronghold tunnel");
      if (shortcut.way && !(await connectShortcut(isCommandCancelled))) return fail("unreachable", "I couldn't get down the portal ladder");
      return await cross(shortcut.far, shortcut.room, "overworld");
    } finally {
      keepSafeInTheNether(false);
    }
  });
}

// The spare helmet can be lost on the return trip. Resume the old shore
// route even when a previous walk ended beyond the recovery room.
export async function homeFromExpedition(): Promise<ActionResult> {
  if (dimensionNow() === "the_nether") return homeByShortcut();
  if (dimensionNow() !== "overworld" || isCommandCancelled()) return fail("aborted", "stopped on the way home");
  const { nearBase, takeReturnHelmet } = await import("./strongholdBase");
  if (nearBase()) {
    const gold = await takeReturnHelmet();
    if (isCommandCancelled() || bot.health <= 0) return fail("aborted", "stopped at the recovery chest");
    if (gold) return homeByShortcut();
    report("No spare gold helmet. I'll take the old passage back to shore.");
  }
  return homeForSupplies();
}

/** Supply runs leave by the room gate and retrace the ladder and covered tunnel. */
export async function homeByShortcut(): Promise<ActionResult> {
  const { shortcut, overworldPortal, netherPortal } = endgame();
  if (!shortcut?.verified || !overworldPortal || !netherPortal) return fail("not_ready", "no checked shortcut");
  return asNetherTrip(async () => {
    if (dimensionNow() === "overworld") {
      if (!atGate(shortcut.room) && bot.entity.position.distanceTo(v(shortcut.room.inner)) > 40)
        return fail("unreachable", "I'm away from the stronghold gate");
      const went = await withGoldHelmet(() => cross(shortcut.room, shortcut.far, "the_nether"));
      if (!went.ok) return went;
    }
    if (dimensionNow() !== "the_nether") return fail("refused", "outside the shortcut");
    keepSafeInTheNether(true);
    try {
      if (!(await walkShortcut(false)) || isCommandCancelled()) return fail("unreachable", "I couldn't follow the tunnel home");
      const home = await throughPortal(netherPortal, "overworld");
      if (!home.ok) return home;
      if (bot.entity.position.distanceTo(v(overworldPortal)) > 12) return fail("unreachable", "the gate didn't lead home");
    } finally {
      keepSafeInTheNether(false);
    }
    await (await import("../../actions/armor")).wearBestArmor();
    return ok();
  });
}
