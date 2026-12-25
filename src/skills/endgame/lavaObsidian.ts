// Path: src/skills/endgame/lavaObsidian.ts
// Obsidian (the 10-obsidian milestone), made of lava from under its mine:
// - A way to the lava is worked out first (./lavaWay). With one, it goes light:
//   its iron armour and pickaxes and the empty buckets; its diamond gear and
//   everything else stays in its chests (skills/tripGear), as what falls in
//   lava is gone.
// - It digs that way, looking at what's round every block as it is now
//   before it breaks it, and fills its buckets through one hole at a time,
//   closed again before the next. The way is closed off at its tunnel.
// - With no such way (most lava by its mine lies open, at the bottom of the
//   caves its tunnels were closed off from), it peeks: from its tunnel it
//   opens a block or two of rock to lava lower than its feet, takes it
//   through them with its bucket and closes them again (./lavaWay peeksInto).
// - Home again, and its gear back, it turns the lava to obsidian one bucket
//   at a time, in a niche of its own off one of its tunnels.
// - Lava it knows of out in the open (./lavaPools) comes first: nothing is
//   dug, and it fills its buckets from the rim.
// Cut off by anything, the next go on it starts from what it has by then:
// nothing it leaves open can be walked or fallen into.

import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import { holdingOn } from "../../core/arbiter";
import { bot } from "../../core/body";
import { findStates, landLoaded, statesOf } from "../../core/chunks";
import { isCommandCancelled } from "../../core/commandContext";
import { forbiddenAt } from "../../core/forbidden";
import { catalog } from "../../core/catalog";
import { STOP_COLLECTING } from "../../core/limits";
import { diggingOnly, isNatural, protectedBy, setStepRule } from "../../core/movements";
import { chatter, report } from "../../core/narrator";
import { breakBlock, equipItem, goTo, useHeldItemToward } from "../../core/primitives";
import { describeFailure, fail, ok, wasStopped, type ActionResult } from "../../core/result";
import { wornArmor } from "../../actions/armor";
import { breakBlockAtResult } from "../../actions/blockBreaking";
import { setClosedOff } from "../../actions/caveLighting";
import { ensureBlock, placeWallTorch } from "../../actions/digging";
import { pickupNearbyItems } from "../../actions/pickup";
import { storedInReach, storedNear, storeItems } from "../../actions/storage";
import { goToKnown } from "../../actions/goToKnown";
import { daylight } from "../../core/daylight";
import { holdPosition } from "../../managers/stuckWatch";
import { note } from "../../planner/diary";
import { acquire } from "../acquire";
import { TIER, toolTier } from "../capabilities";
import { backTo, floorHolding, floorName, goToRoom, mineFloors, mineRecord, onErrand, ownCells, patchMine, sealTunnelCaves, tripToFloor, tunnelCells, type MineFloor } from "../mine";
import { boatAlong, CLIMB, doorAlong, fromMyChests, gearIsLeft, IRON, keepSome, leaveTheRest, MEALS, myChestsHere, takeGearBack, wearIron } from "../tripGear";
import { liveWorld } from "../world";
import { aimAt, inReach, looksAt, nicheCells, nicheFor, peekSafe, peeksInto, wayToLava, type Blocks, type Hole, type LavaWay, type Niche, type Peek } from "./lavaWay";
import { clearOfLava, forgetPool, poolToGoTo, sourceState, standByLava, type Pool } from "./lavaPools";
import { count, endgame, LAVA_LOOK, noteEndgame } from "./state";

type Pos = { x: number; y: number; z: number };

const MEALS_ALONG = 8;
const TORCHES = 12;
const FILLERS = ["cobblestone", "cobbled_deepslate"];
const BLOCKS = 48; // to close it all off with
const LOOK_CHUNKS = 6;
// As high as lava is looked for: its tunnels are no higher
const HIGHEST = 60;
const EYES = 1.62;
const REACH = 4.4;
const SEES = 4.8; // a bucket reaches 5 blocks
const TORCH_EVERY = 6;
const MISSES = 3;
const CLOSE_TRIES = 3;
const FALLS = /(^|_)(sand|gravel)$/;
const WALK_MS = 15_000;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const vec = (p: Pos): Vec3 => new Vec3(p.x, p.y, p.z);
const nameAt = (p: Pos): string | null => bot.blockAt(vec(p))?.name ?? null;
const isOpen = (p: Pos): boolean => /^(cave_|void_)?air$|^(water|lava)$/.test(nameAt(p) ?? "");
const source = (p: Pos): boolean => {
  const b = bot.blockAt(vec(p));
  return b?.name === "lava" && Number(b.getProperties()["level"] ?? 0) === 0;
};
/** What it has of an item: carried, and in its own chests. */
const have = (name: string): number => count(name) + storedNear(name);
const available = (name: string): number => count(name) + storedInReach(name);

/** Its mine and what's round it, as it is now. */
function blocksNow(): Blocks | null {
  const rec = mineRecord();
  if (!rec || !landLoaded(0)) return null;
  // (never a block with water in it: broken, it leaves a spring)
  const mayDig = (p: Pos): boolean => {
    const b = bot.blockAt(vec(p));
    const name = b?.name ?? "";
    return isNatural(name) && !FALLS.test(name) && !/dripstone|infested/.test(name) && b?.boundingBox === "block" && b.getProperties()["waterlogged"] !== true && protectedBy(vec(p)) === null && !forbiddenAt(vec(p));
  };
  return { nameAt, source, own: ownCells(rec), tunnels: tunnelCells(rec), mayDig };
}

// --- The lava -------------------------------------------------------------------------

/**
 * How it goes for `wanted` buckets of lava, from what's round it (its
 * deepest floor): a way under rock to it, else peeks from its tunnels into
 * the caves by them; null: neither.
 */
async function findLava(wanted: number): Promise<{ way: LavaWay } | { peeks: Peek[] } | null> {
  const b = blocksNow();
  if (!b) return null;
  const [state] = [...statesOf(["lava"])]; // (the first one is a source)
  const found = await findStates(bot.entity.position, LOOK_CHUNKS, new Set([state!]), () => !isCommandCancelled(), -Infinity, HIGHEST);
  if (!found || isCommandCancelled()) return null;
  const sources = found.map((f) => f.at);
  const way = await wayToLava(b, sources, wanted);
  if (way) return { way };
  if (isCommandCancelled()) return null;
  const peeks = await peeksInto(b, sources, wanted);
  console.log(`Lava: ${sources.length} sources round me, no way under rock to them; ${peeks.length} peek holes from my tunnels, ${peeks.reduce((n, p) => n + p.lava.length, 0)} buckets.`);
  return peeks.length > 0 ? { peeks } : null;
}

// It looks for lava from this many places at most, this far apart
const LOOKS = 4;
const LOOK_APART = 48;

/** The floors it looks for lava from: the deepest first, each far enough from the others to have other land in view. */
function lookFrom(floors: MineFloor[]): MineFloor[] {
  const out: MineFloor[] = [];
  for (const f of floors) if (out.length < LOOKS && out.every((o) => o.hub.distanceTo(f.hub) > LOOK_APART)) out.push(f);
  return out;
}

/** Buckets, iron armour and tools, meals, blocks and torches on it, and all the rest in its chests. */
async function pack(buckets: number): Promise<ActionResult> {
  const { comeHome } = await import("../choreTurns");
  const back = await comeHome();
  if (!back.ok) return back;
  await storeItems("unload", [], [], myChestsHere());
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (count("bucket") < buckets) await fromMyChests("bucket", buckets - count("bucket"));
  if (count("bucket") < buckets) {
    const made = await acquire("bucket", buckets, liveWorld);
    if (!made.ok) return fail(made.reason, `no ${buckets} buckets for the lava (${describeFailure(made)})`);
  }
  for (const [piece] of IRON) if (count(piece) === 0 && !wornArmor().includes(piece)) await fromMyChests(piece, 1);
  const meals = (): number => count(...MEALS);
  for (const name of MEALS) if (meals() < MEALS_ALONG && !isCommandCancelled()) await fromMyChests(name, MEALS_ALONG - meals());
  const picks = STOP_COLLECTING.lavaPicks;
  // Closing a niche can leave it just two blocks short. Either kind of
  // stone at home saves a walk to a chest deep in the mine.
  if (count(...CLIMB) < BLOCKS) await (await import("./netherTrip")).packStone(BLOCKS);
  for (const [name, n] of [["cobblestone", BLOCKS - count(...CLIMB)], ["torch", TORCHES - count("torch")], ["iron_sword", 1 - count("iron_sword")], ["iron_pickaxe", picks - count("iron_pickaxe")]] as const) {
    if (n > 0 && !isCommandCancelled()) await fromMyChests(name, n);
  }
  // Leave enough iron for the water bucket if all the empties will hold lava.
  const water = available("water_bucket") > 0 || available("bucket") > buckets ? 0 : 1;
  const spare = Math.max(0, Math.floor(available("iron_ingot") / 3) - water);
  const iron = endgame().overworldPortal ? Math.min(picks, count("iron_pickaxe") + spare) : picks;
  if (count("iron_pickaxe") < iron && !isCommandCancelled()) {
    const made = await acquire("iron_pickaxe", iron, liveWorld);
    if (!made.ok && !wasStopped(made)) console.log(`Lava: only ${count("iron_pickaxe")} iron pickaxe(s) along (${describeFailure(made)}).`);
  }
  if (iron < picks && !isCommandCancelled()) {
    const made = await acquire("stone_pickaxe", picks - count("iron_pickaxe"), liveWorld);
    if (!made.ok) return made;
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (count(...FILLERS) < BLOCKS / 2) return fail("missing_items", "I have too few blocks to close off my way to the lava");
  // Nothing of diamond: what falls in lava is gone
  const c = catalog();
  const best = (kind: string, n: number): string[] =>
    bot.inventory.items().filter((i) => c.toolKind(i.name) === kind && c.toolTier(i.name) < TIER.diamond).sort((p, q) => c.toolTier(q.name) - c.toolTier(p.name)).slice(0, n).map((i) => i.name);
  const keep = new Map<string, number>([["bucket", buckets], ["shield", 1], ["torch", TORCHES]]);
  for (const tool of [...best("pickaxe", picks), ...best("sword", 1)]) keep.set(tool, (keep.get(tool) ?? 0) + 1);
  // A boat and a door for the way (the pool may lie over water), as on its other trips
  const boat = await boatAlong();
  const door = await doorAlong();
  if (boat) keep.set(boat, 1);
  if (door) keep.set(door, 1);
  if (best("pickaxe", 1).length === 0) return fail("no_tool", "I have no pickaxe but my diamond one, and that stays at home");
  keepSome(keep, MEALS, MEALS_ALONG);
  keepSome(keep, CLIMB, BLOCKS);
  const worn = await wearIron(IRON.map(([piece]) => piece).filter((piece) => count(piece) > 0 || wornArmor().includes(piece)));
  if (!worn.ok) return worn;
  const put = await leaveTheRest(keep);
  if (!put.ok) return put;
  const precious = bot.inventory.items().find((i) => /^(diamond|netherite)/.test(i.name));
  if (precious) return fail("full", `there's no room in my chests for my ${precious.name.replace(/_/g, " ")}`);
  console.log(`Lava: packed ${bot.inventory.items().map((i) => `${i.count} ${i.name}`).join(", ")}; wearing ${wornArmor().join(", ") || "no armour"}.`);
  return ok();
}

/** Its walks only through these cells while `fn` runs, digging nothing. */
async function within<T>(cells: Vec3[], fn: () => Promise<T>): Promise<T> {
  const mine = new Set(cells.map(String));
  setStepRule("lava", (b) => mine.has(vec(b.position).toString()));
  try {
    return await diggingOnly(() => false, fn);
  } finally {
    setStepRule("lava", null);
  }
}
const step = (feet: Vec3): Promise<ActionResult> => goTo(new pf.goals.GoalBlock(feet.x, feet.y, feet.z), { timeoutMs: WALK_MS });

const AROUND = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const;

/**
 * Digs these cells, each only with rock all round it as it is now, but for
 * `open` (what it digs, and the tunnel it's from): never water or lava,
 * except where `over` says there's lava under it.
 */
async function dig(cells: Vec3[], open: Set<string>, over: Vec3 | null = null): Promise<ActionResult> {
  for (const cell of cells) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    if (/^(cave_)?air$/.test(nameAt(cell) ?? "")) continue;
    const closed = AROUND.every(([x, y, z]) => {
      const p = cell.offset(x, y, z);
      const name = nameAt(p);
      if (name === null) return false;
      if (over?.equals(p)) return name === "lava";
      return open.has(p.toString()) ? !/^(water|lava)$/.test(name) : !isOpen(p) && !FALLS.test(name);
    });
    if (!closed) return fail("refused", `what's round ${cell} has changed`);
    const broken = await breakBlockAtResult(cell.x, cell.y, cell.z);
    if (!broken.ok) return broken;
  }
  return ok();
}

/** Closes these cells off, the ones furthest in first. True when they all are. */
async function close(cells: Vec3[], keepClear: Set<string>): Promise<boolean> {
  for (let go = 0; go < CLOSE_TRIES && !isCommandCancelled(); go++) {
    for (const c of cells) if (isOpen(c)) await ensureBlock(c, (p) => keepClear.has(p.toString()), FILLERS);
    if (cells.every((c) => !isOpen(c))) return true;
    await sleep(500);
  }
  return cells.every((c) => !isOpen(c));
}

// Its way is kept (with the holes not used yet), so a trip that was cut off
// goes on with it
const savedWay = (w: LavaWay) => ({
  from: plain(w.from),
  columns: w.columns.map((c) => ({ ...plain(c.feet), high: c.cells.length })),
  holes: w.holes.map((h) => ({ stand: plain(h.stand), window: plain(h.window), sources: h.sources })),
});
const plain = ({ x, y, z }: Pos): Pos => ({ x, y, z });
function wayBefore(): LavaWay | null {
  const w = endgame().lavaWay;
  if (!w || w.holes.length === 0 || w.columns.length === 0) return null;
  const columns = w.columns.map((c) => ({ feet: vec(c), cells: Array.from({ length: c.high }, (_, i) => vec(c).offset(0, c.high - 1 - i, 0)) }));
  const holes = w.holes.map((h) => ({ stand: vec(h.stand), window: vec(h.window), floor: vec(h.window).offset(0, -1, 0), lava: vec(h.window).offset(0, -2, 0), sources: h.sources }));
  return { from: vec(w.from), columns, holes, sources: holes.reduce((n, h) => n + h.sources, 0) };
}

/** Down its way, digging what isn't dug yet, and its buckets filled; then back out, and it's closed off. */
async function fetchLava(way: LavaWay, wanted: number): Promise<ActionResult> {
  const there = await backTo(way.from);
  if (!there.ok) return there;
  const cells = [...way.columns.flatMap((c) => c.cells), way.from, way.from.offset(0, 1, 0), way.from.offset(0, 2, 0)];
  const open = new Set(cells.map(String));
  let went: ActionResult = ok();
  await within(cells, async () => {
    for (const [i, c] of way.columns.entries()) {
      went = await dig(c.cells, open);
      if (went.ok) went = await step(c.feet);
      if (!went.ok) return;
      if (i % TORCH_EVERY === TORCH_EVERY - 1) await placeWallTorch(c.feet);
    }
    for (const hole of way.holes) {
      if (count("lava_bucket") >= wanted || count("bucket") === 0 || isCommandCancelled()) break;
      went = await step(hole.stand);
      if (went.ok) went = await fillAt(hole, open, wanted);
      if (!went.ok) return;
      // (it has had what there was here)
      const left = wayBefore();
      if (left) await noteEndgame({ lavaWay: savedWay({ ...left, holes: left.holes.filter((h) => !h.window.equals(hole.window)) }) });
    }
  });
  if (isCommandCancelled()) return fail("aborted", "stopped");
  // Out, whatever came of it, and closed off
  const out = await within(cells, () => step(way.from));
  if (wasStopped(out)) return out;
  if (!out.ok && !(await backTo(way.from)).ok) return isCommandCancelled() ? fail("aborted", "stopped") : out;
  const mouth = [...way.columns[0]!.cells].reverse();
  const shut = await close(mouth, new Set([way.from, way.from.offset(0, 1, 0)].map(String)));
  if (isCommandCancelled()) return fail("aborted", "stopped");
  await patchMine((now) => ({ cavePlugs: [...now.cavePlugs.filter((p) => !mouth.some((q) => q.equals(vec(p)))), ...mouth.filter((c) => !isOpen(c)).map(plain)] }));
  if (!shut) await sealTunnelCaves((c) => c.distanceTo(way.from) <= 3);
  if (isCommandCancelled()) return fail("aborted", "stopped");
  console.log(`Lava: ${count("lava_bucket")} of ${wanted} buckets full; my way to it is ${mouth.every((c) => !isOpen(c)) ? "closed off" : "NOT closed off"}.`);
  return went;
}

/** Opens one hole, fills what it can there, and closes it again. Nothing can walk or fall in: its opening is one block high. */
async function fillAt(hole: Hole, open: Set<string>, wanted: number): Promise<ActionResult> {
  // (the rock over the opening is what keeps it out: it stays)
  if (isOpen(hole.window.offset(0, 1, 0)) || !source(hole.lava)) return ok();
  const its = new Set([...open, hole.window.toString(), hole.floor.toString()]);
  let opened = await dig([hole.window], its);
  if (opened.ok) opened = await dig([hole.floor], its, hole.lava);
  for (let missed = 0; opened.ok && missed < MISSES && count("lava_bucket") < wanted && !isCommandCancelled(); ) {
    holdPosition();
    const eyes = bot.entity.position.offset(0, EYES, 0);
    const aim = aimAt(eyes, inReach(hole).filter(source), 0.8, REACH, (to) => looksAt(eyes, to, SEES, nameAt, source), (hit) => source(hit.cell));
    if (!aim || !(await equipItem("bucket", "hand")).ok) break;
    const had = count("lava_bucket");
    await useHeldItemToward(aim);
    for (let i = 0; i < 15 && count("lava_bucket") === had; i++) await sleep(100);
    if (count("lava_bucket") === had) missed++;
    await sleep(300); // (what it took is gone from its world too by then)
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (!(await close([hole.floor, hole.window], open)) && !isCommandCancelled()) console.log(`Lava: couldn't close the hole at ${hole.floor} (nothing can get in there).`);
  return isCommandCancelled() ? fail("aborted", "stopped") : opened.ok || opened.reason === "refused" ? ok() : opened;
}

/** Fills its buckets through peek holes from its tunnels, one at a time, each closed again before the next. */
async function fetchThroughPeeks(peeks: Peek[], wanted: number): Promise<ActionResult> {
  let went: ActionResult = ok();
  for (const peek of peeks) {
    if (count("lava_bucket") >= wanted || count("bucket") === 0 || isCommandCancelled()) break;
    console.log(`Lava: peeking from ${peek.stand} through ${peek.opened.join(" ") || "nothing"} at ${peek.lava.length} sources.`);
    const there = await backTo(peek.stand);
    if (!there.ok) {
      if (wasStopped(there)) return there;
      went = there;
      continue;
    }
    went = await peekAt(peek, wanted);
    if (wasStopped(went)) return went;
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");
  console.log(`Lava: ${count("lava_bucket")} of ${wanted} buckets full, through peek holes.`);
  return count("lava_bucket") > 0 ? ok() : went;
}

/** Opens one peek hole, fills what it can through it, and closes it again, whatever came of it. */
async function peekAt(peek: Peek, wanted: number): Promise<ActionResult> {
  const its = new Set([peek.stand, peek.stand.offset(0, 1, 0)].map(String));
  const stood = await within([peek.stand], () => step(peek.stand));
  if (!stood.ok) return stood;
  let opened: ActionResult = ok();
  try {
    for (const c of peek.opened) {
      // (what's round it as it is now: water or lava may have come since)
      const b = blocksNow();
      if (!b || !peekSafe(b, peek.opened.filter((o) => !isOpen(o)), peek.stand)) {
        opened = fail("refused", `what's round ${c} has changed`);
        break;
      }
      if (isOpen(c)) continue;
      const broken = await breakBlockAtResult(c.x, c.y, c.z);
      if (!broken.ok) {
        opened = broken;
        break;
      }
    }
    for (let missed = 0; opened.ok && missed < MISSES && count("lava_bucket") < wanted && count("bucket") > 0 && !isCommandCancelled(); ) {
      holdPosition();
      const eyes = bot.entity.position.offset(0, EYES, 0);
      const aim = aimAt(eyes, peek.lava.filter(source), 0.8, REACH, (to) => looksAt(eyes, to, SEES, nameAt, source), (hit) => source(hit.cell));
      if (!aim || !(await equipItem("bucket", "hand")).ok) break;
      const had = count("lava_bucket");
      await useHeldItemToward(aim);
      for (let i = 0; i < 15 && count("lava_bucket") === had; i++) await sleep(100);
      if (count("lava_bucket") === had) missed++;
      await sleep(300);
    }
  } finally {
    const shut = await close([...peek.opened].reverse(), its);
    if (!shut && !isCommandCancelled()) {
      console.log(`Lava: couldn't close my peek hole at ${peek.opened.join(" ")}; closing off what's open there.`);
      await sealTunnelCaves((c) => c.distanceTo(peek.stand) <= 4);
    }
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");
  return opened.ok || opened.reason === "refused" ? ok() : opened;
}

// Ways to lava it takes on one trip, at most
const MOST_WAYS = 6;

/** One way to lava (the one it had, or the next it finds), taken till it has `goal` buckets or that way gives no more. Null: it found none. */
async function oneWay(goal: number, looks: MineFloor[]): Promise<ActionResult | null> {
  let way = wayBefore();
  if (!way) {
    chatter("I'm working out a safe way to the lava by my mine.", "trip");
    const need = goal - count("lava_bucket");
    let found = await findLava(need);
    for (const f of looks) {
      if (found || isCommandCancelled()) break;
      if ((await goToRoom(f.level, undefined, f.path)).ok) found = await findLava(need);
    }
    if (isCommandCancelled()) return fail("aborted", "stopped");
    if (!found) return null;
    if ("peeks" in found) {
      const { peeks } = found;
      return onErrand(() => fetchThroughPeeks(peeks, goal));
    }
    way = found.way;
    await noteEndgame({ lavaWay: savedWay(way) });
  }
  const now = mineRecord();
  const floor = now ? floorHolding(now, way.from) : null;
  if (!floor) {
    await noteEndgame({ lavaWay: undefined });
    return fail("not_found", "the tunnel my way to the lava starts in isn't there any more");
  }
  const there = await goToRoom(floor.level, undefined, floor.path);
  if (!there.ok) return there;
  console.log(`Lava: my way to it starts at ${way.from} on ${floorName(floor.level, floor.path)}: ${way.columns.length} columns, ${way.holes.length} holes, ${way.sources} buckets.`);
  const its = way;
  return onErrand(() => fetchLava(its, goal));
}

/** Fills its buckets from a pool out in the open, standing back from it. */
async function fillFromPool(pool: Pool, goal: number): Promise<ActionResult> {
  const travel = await goToKnown(vec(pool), false);
  if (!travel.ok) return travel;
  const state = sourceState();
  const tried = new Set<string>();
  // (no step of its walks here goes by lava, and nothing is dug)
  setStepRule("pool", (b) => clearOfLava(nameAt, vec(b.position)));
  try {
    await diggingOnly(() => false, async () => {
      while (count("lava_bucket") < goal && !isCommandCancelled()) {
        holdPosition();
        const found = state === undefined ? null : await findStates(vec(pool), 2, new Set([state]), () => !isCommandCancelled(), pool.y - 4, pool.y + 4);
        const next = found?.map((f) => f.at).filter((p) => !tried.has(String(p))).sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position))[0];
        if (!next) return;
        tried.add(String(next));
        const spot = standByLava(nameAt, next);
        if (!spot || !(await step(spot.feet)).ok || !(await equipItem("bucket", "hand")).ok) continue;
        // (looked at again from where it really stands)
        const eyes = bot.entity.position.offset(0, EYES, 0);
        const aim = aimAt(eyes, [next], 0.8, REACH, (to) => looksAt(eyes, to, SEES, nameAt, source), (hit) => hit.cell.equals(next));
        if (!aim) continue;
        const had = count("lava_bucket");
        await useHeldItemToward(aim);
        for (let i = 0; i < 15 && count("lava_bucket") === had; i++) await sleep(100);
        await sleep(300);
      }
    });
  } finally {
    setStepRule("pool", null);
  }
  return isCommandCancelled() ? fail("aborted", "stopped") : ok();
}

/** The buckets of lava it's short of, from the pool it knows: packed as for its mine, there and home again. */
async function fromPool(pool: Pool, wanted: number): Promise<ActionResult> {
  if (!daylight()) return fail("after_dark", "I'll get lava from the pool I know in the morning");
  const need = wanted - have("lava_bucket");
  const packed = await pack(need);
  if (!packed.ok) {
    if (!wasStopped(packed)) await takeGearBack();
    return packed;
  }
  report(`I'm off to get ${need} buckets of lava from a pool out in the open at ${pool.x}, ${pool.y}, ${pool.z}, for obsidian. My diamond gear stays in my chests.`);
  await note(`Went for ${need} buckets of lava at the open pool, for obsidian.`);
  const had = count("lava_bucket");
  const went = await fillFromPool(pool, had + need);
  if (isCommandCancelled()) return fail("aborted", "stopped");
  // Nothing got from it (empty, or no way there): not gone to again till it's seen anew
  if (count("lava_bucket") === had) await forgetPool(pool);
  const { comeHome } = await import("../choreTurns");
  const back = await comeHome();
  if (!back.ok) return back;
  return have("lava_bucket") > 0 ? ok() : went.ok ? fail("missing_items", "I got no lava from that pool") : went;
}

/**
 * `wanted` buckets of lava in all on it or in its chests: packed at home
 * first (what falls in lava is gone), then down to the deepest floor of its
 * mine, where its way to the lava is worked out off any of its tunnels (with
 * none from there, from its other floors, the deeper first), or to the one it
 * had from before; and dug.
 */
async function getLava(wanted: number): Promise<ActionResult> {
  const need = wanted - have("lava_bucket");
  const rec = mineRecord();
  if (!rec) return fail("not_found", "no mine yet");
  const packed = await pack(need);
  if (!packed.ok) {
    if (!wasStopped(packed)) await takeGearBack();
    return packed;
  }
  report(`I'm off to get ${need} buckets of lava from under my mine, for obsidian. My diamond gear stays in my chests.`);
  await note(`Went for ${need} buckets of lava, for obsidian.`);
  setClosedOff(true);
  let went: ActionResult;
  try {
    const looks = lookFrom(mineFloors(rec));
    const kept = wayBefore();
    const first = (kept && floorHolding(rec, kept.from)) || looks[0];
    if (!first) return fail("not_found", "no floor of my mine yet");
    went = await tripToFloor(first.level, async () => {
      // One way rarely holds all it wants (a hole gives a bucket or so): on to
      // further lava while it's down there with its buckets
      const goal = count("lava_bucket") + need;
      let last: ActionResult = ok();
      for (let ways = 0; ways < MOST_WAYS && count("lava_bucket") < goal && !isCommandCancelled(); ways++) {
        const had = count("lava_bucket");
        const one = await oneWay(goal, looks);
        // (none further: what it has will do)
        if (!one) break;
        last = one;
        if (!one.ok || count("lava_bucket") === had) break;
      }
      if (count("lava_bucket") > 0 || !last.ok) return last;
      const { gameDay } = await import("../../planner/diary");
      await noteEndgame({ noLavaDay: gameDay(), noLavaLook: LAVA_LOOK });
      return fail("not_found", "there's no lava I can get to safely from my mine");
    }, first.path);
  } finally {
    setClosedOff(false);
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");
  // Something there has changed: another way the next time
  if (!went.ok && went.reason === "refused") await noteEndgame({ lavaWay: undefined });
  const { comeHome } = await import("../choreTurns");
  const back = await comeHome();
  if (!back.ok) return back;
  return have("lava_bucket") > 0 ? ok() : went.ok ? fail("missing_items", "I got no lava") : went;
}

// --- The obsidian ---------------------------------------------------------------------

/** Turns its lava to obsidian, `wanted` of them. */
async function castIt(wanted: number): Promise<ActionResult> {
  if (gearIsLeft() && !(await takeGearBack())) return isCommandCancelled() ? fail("aborted", "stopped") : fail("no_tool", "my diamond pickaxe isn't back out of my chests yet");
  // A later portal may need obsidian after the original pick has worn out.
  // Only fetch its replacement once the lava trip is over.
  if (toolTier("pickaxe") < TIER.diamond) {
    await fromMyChests("diamond_pickaxe", 1);
    if (isCommandCancelled()) return fail("aborted", "stopped");
    if (toolTier("pickaxe") < TIER.diamond) {
      const { makeDiamondGear } = await import("../milestones");
      const made = await makeDiamondGear("diamond_pickaxe");
      if (!made.ok) return made;
    }
    if (isCommandCancelled()) return fail("aborted", "stopped");
    if (toolTier("pickaxe") < TIER.diamond) return fail("no_tool", "obsidian needs a diamond pickaxe");
  }
  // Room in its bag first: a bucket of lava takes a slot of its own, and
  // the obsidian and the water want theirs
  await storeItems("unload", [], [], myChestsHere());
  if (count(...FILLERS) < CLIMB_OUT) await fromMyChests("cobblestone", CLIMB_OUT);
  const room = bot.inventory.emptySlotCount() - SPARE_SLOTS;
  const lava = Math.min(wanted, count("lava_bucket") + Math.max(0, room));
  if (count("lava_bucket") < lava) await fromMyChests("lava_bucket", lava - count("lava_bucket"));
  if (count("water_bucket") === 0) await fromMyChests("water_bucket", 1);
  if (count("water_bucket") === 0) {
    if (count("bucket") === 0) await fromMyChests("bucket", 1);
    // (all its buckets may be full of lava: one more for the water)
    if (count("bucket") === 0) {
      const made = await acquire("bucket", 1, liveWorld);
      if (!made.ok) return fail(made.reason, `no bucket for the water (${describeFailure(made)})`);
    }
    const filled = await getWater();
    if (!filled.ok) return filled;
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");
  if (count("lava_bucket") === 0) return fail("missing_items", "my buckets of lava aren't in my chests any more");
  const rec = mineRecord();
  const b = blocksNow();
  const niche = b && rec ? nicheFor(b, vec(rec.start)) : null;
  const floor = niche && rec ? floorHolding(rec, niche.from) : null;
  if (!niche || !floor) return fail("not_found", "there's no place in the rock by my tunnels to make obsidian in");
  console.log(`Obsidian: made in the rock at ${niche.stand}, off my tunnel at ${niche.from} on ${floorName(floor.level, floor.path)}.`);
  setClosedOff(true);
  try {
    // (a minute or two: cut off in the middle of it, its water stayed in the
    // niche and the obsidian it had just broken was lost)
    return await tripToFloor(floor.level, () => onErrand(() => holdingOn(() => pourAll(niche, wanted))), floor.path);
  } finally {
    setClosedOff(false);
  }
}
const CLIMB_OUT = 16;
const SPARE_SLOTS = 2; // for the obsidian and the water
const WATER_CHUNKS = 8; // how far it looks for open water when there's none in view

/** A bucket of water from out in the open: in view, else the nearest still water under the sky in the land round it. */
async function getWater(): Promise<ActionResult> {
  const { fillWater } = await import("./portal");
  const first = await fillWater(true);
  if (first.ok || first.reason !== "not_found" || isCommandCancelled()) return first;
  const still = bot.registry.blocksByName["water"]?.minStateId;
  if (still === undefined || !bot.entity) return first;
  const here = bot.entity.position;
  const found = await findStates(here, WATER_CHUNKS, new Set([still]), () => !isCommandCancelled(), here.y - 16, here.y + 32);
  if (!found) return fail("aborted", "stopped");
  const { skyAbove } = await import("../../actions/hunting");
  const look = (x: number, y: number, z: number) => bot.blockAt(new Vec3(x, y, z));
  const open = found.map((f) => f.at).filter((p) => nameAt(p.offset(0, 1, 0)) === "air" && skyAbove(p, look, 64) && protectedBy(p) === null);
  open.sort((a, b) => a.distanceTo(here) - b.distanceTo(here));
  for (const water of open.slice(0, 3)) {
    console.log(`Water: none in view; going to the water at ${water}.`);
    const near = await goTo(new pf.goals.GoalNear(water.x, water.y + 1, water.z, 6));
    if (wasStopped(near)) return near;
    const filled = await fillWater(true);
    if (filled.ok || filled.reason !== "not_found") return filled;
  }
  return first;
}

async function pourAll(niche: Niche, wanted: number): Promise<ActionResult> {
  const there = await backTo(niche.from);
  if (!there.ok) return there;
  const its = nicheCells(niche);
  const cells = [...its, niche.from, niche.from.offset(0, 1, 0)];
  const had = count("obsidian");
  const stand = [niche.stand.offset(0, 1, 0), niche.stand];
  let result: ActionResult = ok();
  await within([...stand, niche.from, niche.from.offset(0, 1, 0)], async () => {
    const open = new Set(cells.map(String));
    result = await dig(stand, open);
    if (result.ok) result = await step(niche.stand);
    if (result.ok) result = await dig(its.slice(stand.length), open);
    if (result.ok) result = await pour("water_bucket", niche.water, () => isWaterSource(niche.water));
    while (result.ok && count("obsidian") - had < wanted && count("lava_bucket") > 0 && !isCommandCancelled()) {
      holdPosition();
      // Only ever beside its water: that's what turns it to obsidian at once
      if (!isWaterSource(niche.water)) result = fail("refused", "the water by my lava is gone");
      else result = await pour("lava_bucket", niche.lava, () => nameAt(niche.lava) === "obsidian");
      if (result.ok) result = await mineIt(niche.lava);
    }
    if (isCommandCancelled()) return;
    // Its water back in a bucket (not with lava left there)
    if (nameAt(niche.lava) !== "lava" && count("bucket") > 0 && isWaterSource(niche.water) && (await equipItem("bucket", "hand")).ok) {
      const eyes = bot.entity.position.offset(0, EYES, 0);
      const aim = aimAt(eyes, [niche.water], 0.8, REACH, (to) => looksAt(eyes, to, SEES, nameAt, isWaterSource), (hit) => hit.cell.equals(niche.water));
      if (aim) await useHeldItemToward(aim);
      await sleep(600);
    }
  });
  if (isCommandCancelled()) return fail("aborted", "stopped");
  const out = await backTo(niche.from);
  if (!out.ok) return out;
  const shut = await close([...stand].reverse(), new Set([niche.from, niche.from.offset(0, 1, 0)].map(String)));
  if (isCommandCancelled()) return fail("aborted", "stopped");
  await patchMine((now) => ({ cavePlugs: [...now.cavePlugs, ...stand.filter((c) => !isOpen(c) && !now.cavePlugs.some((p) => c.equals(vec(p)))).map(plain)] }));
  console.log(`Obsidian: made ${count("obsidian") - had} of ${wanted}; the place I made it in is ${shut ? "closed off" : "NOT closed off"}.`);
  return result;
}

const isWaterSource = (p: Pos): boolean => {
  const b = bot.blockAt(vec(p));
  return b?.name === "water" && Number(b.getProperties()["level"] ?? 0) === 0;
};

/** Pours a bucket into a hole in front of it, on its floor. Ok once `done`. */
async function pour(bucket: string, hole: Vec3, done: () => boolean): Promise<ActionResult> {
  const floor = hole.offset(0, -1, 0);
  for (let go = 0; go < MISSES && !done(); go++) {
    if (isCommandCancelled()) return fail("aborted", "stopped");
    const held = await equipItem(bucket, "hand");
    if (!held.ok) return held;
    const eyes = bot.entity.position.offset(0, EYES, 0);
    // (a full bucket goes on through water, to what's solid)
    const aim = aimAt(eyes, [floor], 1, SEES, (to) => looksAt(eyes, to, SEES, nameAt), (hit) => hit.cell.equals(floor) && hit.before.equals(hole));
    if (!aim) return fail("out_of_reach", `I can't see the floor of the hole at ${hole}`);
    const had = count(bucket);
    await useHeldItemToward(aim);
    for (let i = 0; i < 20 && !done(); i++) await sleep(100);
    // (poured, but not what it should be: nothing more goes in)
    if (!done() && count(bucket) < had) return fail("refused", `my ${bucket.replace("_", " of ").replace("bucket of lava", "lava")} didn't do what it should (there's ${nameAt(hole) ?? "nothing"} there)`);
  }
  return done() ? ok() : fail("refused", `my ${bucket.replace("_", " ")} didn't empty`);
}

/** Mines the obsidian in the hole, and picks it up: the water in there brings it up to it. */
async function mineIt(at: Vec3): Promise<ActionResult> {
  const had = count("obsidian");
  // (its water is right beside it: that's how it was made)
  const broken = await breakBlock(at, { intoLiquid: true });
  if (!broken.ok) return broken;
  for (let i = 0; i < 30 && count("obsidian") === had && !isCommandCancelled(); i++) await sleep(100);
  if (count("obsidian") === had && !isCommandCancelled()) await pickupNearbyItems(bot, 4);
  return count("obsidian") > had || isCommandCancelled() ? ok() : fail("missing_items", "I couldn't pick up the obsidian I made");
}

/** After the first portal, each pour frees a bucket for the next trip. */
export async function obsidianInBatches(n: number): Promise<ActionResult> {
  const item = "obsidian";
  if (count(item) < n) await fromMyChests(item, n - count(item));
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

let atIt = 0;
/** True while it's after lava or turning it to obsidian: nothing of its own cuts in on that (cut off, it starts over from home). */
export const onALavaTrip = (): boolean => atIt > 0;

/** Makes `wanted` more obsidian, from lava it gets first. What it made so far is kept: "partial" with some still to go. */
export async function makeObsidian(wanted: number): Promise<ActionResult> {
  atIt++;
  try {
    return await makeIt(wanted);
  } finally {
    atIt--;
  }
}

async function makeIt(wanted: number): Promise<ActionResult> {
  const had = have("obsidian");
  if (have("lava_bucket") < wanted) {
    const pool = poolToGoTo();
    const got = pool ? await fromPool(pool, wanted) : await getLava(wanted);
    if (!got.ok && (wasStopped(got) || have("lava_bucket") === 0)) return got;
  }
  if (isCommandCancelled()) return fail("aborted", "stopped");
  const made = await castIt(Math.min(wanted, have("lava_bucket")));
  if (isCommandCancelled()) return fail("aborted", "stopped");
  const n = have("obsidian") - had;
  if (n >= wanted) return ok();
  return n > 0 ? fail("partial", `${n} of ${wanted} obsidian so far${made.ok ? "" : ` (${describeFailure(made)})`}`, "obsidian") : made.ok ? fail("missing_items", "I made no obsidian") : made;
}
