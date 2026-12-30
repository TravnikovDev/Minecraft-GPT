// Bring the stronghold's chest loot and library books home by the checked route.
import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import type { Block } from "prismarine-block";
import { bot } from "../../core/body";
import { bagNearlyFull, slotsInUse } from "../../core/bag";
import { breathe, columnAt, statesIn, statesOf, waitForLand } from "../../core/chunks";
import { isCommandCancelled } from "../../core/commandContext";
import { closeStorage, openStorage, withdrawFrom } from "../../core/containers";
import { forbiddenAt } from "../../core/forbidden";
import { KEEP, STOP_COLLECTING } from "../../core/limits";
import { diggingOnly, isProtected, placingOnly, walkingRules } from "../../core/movements";
import { report } from "../../core/narrator";
import { pathing } from "../../core/plugins";
import { breakBlock, goTo, knownBlock, REACH, withinReach } from "../../core/primitives";
import { fail, ok, type ActionResult } from "../../core/result";
import { isChestAt, loadChests } from "../../core/session";
import { wearBestArmor, wornArmor } from "../../actions/armor";
import { whilePacking } from "../../actions/overflow";
import { canSee, type SightWorld } from "../../actions/sight";
import { spareGear, storedOwn, tally } from "../../actions/storage";
import { at as adjacent, DIRS } from "../../building/pieces";
import { MEALS, packMeals, putInMine } from "../tripGear";
import { need } from "./dragonPrep";
import type { P3 } from "./geometry";
import { homeByShortcut, toStrongholdByTunnel } from "./shortcut";
import { count, dimensionNow, endgame, noteEndgame, type Endgame } from "./state";

type Survey = NonNullable<Endgame["scavenging"]>;
const v = (p: P3) => new Vec3(p.x, p.y, p.z);
const kit = STOP_COLLECTING.dragon;
const needBooks = () => storedOwn("book") + count("book") < STOP_COLLECTING.strongholdBooks;
const PASSAGE_WALK_MS = 90_000;
const masonry = ["stone_bricks", "cracked_stone_bricks", "mossy_stone_bricks"];
// A cave can cut the floor out from under an entire row. Look through all
// four tiers, including gaps left by earlier pickups, for the aisle level.
function aisleY(at: Vec3): number | undefined {
  for (let depth = 1; depth <= 4; depth++) {
    const block = knownBlock(at.offset(0, -depth, 0));
    if (!block) return;
    if (block.name !== "bookshelf" && block.boundingBox === "block") return at.y - depth + 1;
  }
}
const save = (patch: Partial<Survey>) => noteEndgame({ scavenging: { checked: [], ...endgame().scavenging, ...patch } });
const here = () => bot.entity.position;
const stopped = () => !bot.entity || isCommandCancelled() || dimensionNow() !== "overworld";
const gate = () => v(endgame().shortcut!.room.inner);
const nearRoom = () => here().distanceTo(gate()) < 200;
// A rung drops as an item when the shelf or brick behind it is removed.
function holdsLadder(p: P3): boolean {
  return DIRS.some(side => {
    const b = knownBlock(adjacent(p, side));
    return b?.name === "ladder" && b.getProperties()["facing"] === side;
  });
}

const clearOfBase = (p: Vec3) => {
  const base = endgame().strongholdBase!;
  return p.distanceTo(v(base.door)) > 5 && p.distanceTo(gate()) > 3 && !isProtected(p) && !forbiddenAt(p);
};

// Require the whole survey area at the gate. An unloaded wing is not an empty one.
async function survey(goOn: () => boolean): Promise<Vec3[] | null> {
  if (!(await waitForLand(7, () => !goOn()))) return null;
  const center = gate();
  const states = statesOf(["chest", "bookshelf", ...masonry]);
  const stone = statesOf(masonry);
  const bricks = new Map<string, number>();
  const targets: Vec3[] = [];
  const checked = new Set(endgame().scavenging?.checked);
  const key = (x: number, y: number, z: number) => [x >> 2, y >> 2, z >> 2].join(",");
  for (let i = -7; i <= 7; i++) for (let j = -7; j <= 7; j++) {
    await breathe();
    if (!goOn()) return null;
    const cx = (center.x >> 4) + i, cz = (center.z >> 4) + j;
    const chunk = columnAt(cx, cz);
    if (!chunk) return null;
    for (const { at, state } of statesIn(chunk, cx, cz, states, center.y - 64, center.y + 64)) {
      if (stone.has(state)) {
        const cell = key(at.x, at.y, at.z);
        bricks.set(cell, (bricks.get(cell) ?? 0) + 1);
      } else targets.push(at);
    }
  }
  // A library may open into a cave. Look for the brick floor, walls or ceiling
  // around the shelves, even after most of that row has already been taken.
  function nearBricks(p: Vec3): boolean {
    for (let x = -8; x <= 8; x += 4) for (let z = -8; z <= 8; z += 4) for (let y = -8; y <= 8; y += 4)
      if ((bricks.get(key(p.x + x, p.y + y, p.z + z)) ?? 0) >= 4) return true;
    return false;
  }
  const shelves = targets.filter(p => knownBlock(p)?.name === "bookshelf" && nearBricks(p));
  const gather = needBooks();
  const loot = targets.filter(p => {
    if (!clearOfBase(p) || !nearBricks(p)) return false;
    const b = knownBlock(p);
    if (b?.name === "bookshelf") return gather && !holdsLadder(p) && aisleY(p) !== undefined;
    if (b?.name !== "chest" || checked.has(p.toString()) || b.getProperties()["type"] !== "single") return false;
    if ((b.entity as { CustomName?: unknown } | undefined)?.CustomName) return false;
    if (loadChests().some(c => c.own && isChestAt(c, { x: p.x, y: p.y, z: p.z, dimension: "overworld" }))) return false;
    const floor = knownBlock(p.offset(0, -1, 0))?.name ?? "";
    return masonry.includes(floor) || ["bookshelf", "oak_planks", "stone_brick_slab", "smooth_stone_slab", "stone_slab"].includes(floor) ||
      (endgame().scavenging?.chests ?? []).includes(p.toString()) || shelves.some(s => s.distanceTo(p) <= 3);
  });
  // A chest can stay in the air after the shelf below it has gone.
  const chests = loot.filter(p => knownBlock(p)?.name === "chest").map(p => p.toString());
  if (chests.length) await save({ chests });
  return loot;
}

// Walk to a visible face, including from the upper gallery. A nearby spot on
// the other side of a wall or directly over the shelf won't do.
class ReachLoot extends pf.goals.GoalNear {
  constructor(readonly at: Vec3) { super(at.x, at.y, at.z, REACH + 2); }
  override isEnd(node: pf.Move): boolean {
    // The general walk check also tests a block above the feet for slabs.
    if (node.constructor === Vec3 && !here().floored().equals(node)) return false;
    if (!super.isEnd(node) || (node.x === this.x && node.y === this.y + 1 && node.z === this.z)) return false;
    return inSight(new Vec3(node.x + .5, node.y + 1.62, node.z + .5), this.at);
  }
}

function inSight(eye: Vec3, at: Vec3): boolean {
  const delta = at.offset(.5, .5, .5).minus(eye);
  if (delta.norm() > REACH) return false;
  const world = bot.world as unknown as SightWorld;
  if (world.raycast(eye, delta.normalize(), REACH)?.position.equals(at)) return true;
  // From the narrow gallery the shelf above can hide the centre but leave the front open.
  const block = knownBlock(at);
  return block?.name === "bookshelf" && canSee(world, eye, block, REACH);
}

async function emptyChest(chest: Block, goOn: () => boolean): Promise<boolean> {
  const opened = await openStorage(chest);
  if (!opened.ok) return false;
  const window = opened.value;
  try {
    // Keep the exact stack, including the enchantments of each separate book.
    for (const item of window.containerItems()) {
      if (!goOn() || (window.items?.().length ?? bot.inventory.items().length) >= KEEP.fullBag) return false;
      if (!(await withdrawFrom(window, item, item.count)).ok) return false;
    }
    if (window.containerItems().length) return false;
  } finally {
    await closeStorage(window);
  }
  await save({ checked: [...endgame().scavenging!.checked, chest.position.toString()] });
  return true;
}

const books = () => count("book") + 3 * count("bookshelf");

// The pathfinder measures from the feet to the solid block under the landing.
// Allow two blocks down from a shelf to the aisle for pickups and the way out.
const downToAisle = <T>(walk: () => Promise<T>) => pathing.withRules({ maxDropDown: 3 }, walk);

// Books slide under the next shelf, where there is only one block of headroom.
// Reach from the aisle first. If that misses, try another side or step on the drop.
class BesideBooks extends pf.goals.GoalNear {
  constructor(p: Vec3, readonly tried: Set<string>) { super(p.x, p.y, p.z, 1); }
  override isEnd(node: pf.Move): boolean {
    if (node.constructor === Vec3 && !here().floored().equals(node)) return false;
    return node.y === this.y && super.isEnd(node) && !this.tried.has(`${node.x},${node.z}`);
  }
}

async function collectBooks(at: Vec3, goOn: () => boolean, expected?: number): Promise<boolean> {
  const floor = aisleY(at);
  if (floor === undefined) return false;
  // Old drops below the floor mustn't draw the walk away from a fresh one.
  const bookDrop = () => Object.values(bot.entities).filter(e => e.name === "item" && e.position.y >= floor &&
    e.position.distanceTo(at) < 9 && ["book", "bookshelf"].includes(e.getDroppedItem?.()?.name ?? ""))
    .sort((a, b) => a.position.distanceTo(at) - b.position.distanceTo(at))[0];
  const collected = () => expected === undefined ? !bookDrop() : books() >= expected;
  const tried = new Set<string>();
  let retargets = 0;
  for (let i = 0; i < 3 && !collected() && goOn(); i++) {
    const drop = bookDrop();
    if (!drop) { await bot.waitForTicks(5); continue; }
    // A high shelf can drop books through several cleared rows. Aiming at
    // their first position can send the walk up through the wall beside them.
    for (let wait = 0; wait < 5 && goOn() && !collected() && bot.entities[drop.id]; wait++) {
      if (knownBlock(drop.position.floored().offset(0, -1, 0))?.boundingBox !== "empty") break;
      await bot.waitForTicks(4);
    }
    if (!goOn() || collected()) break;
    if (!bot.entities[drop.id] || drop.position.y < floor) continue;
    const p = drop.position.floored();
    // Books can slide through the gap left by a bottom shelf. If the aisle
    // didn't reach them, take the visible shelf above to make room to step in.
    const head = at.offset(0, 1, 0);
    if (i > 0 && p.y === at.y && p.distanceTo(at) <= 1 && here().floored().y === at.y &&
        knownBlock(at)?.boundingBox === "empty" && knownBlock(at.offset(0, -1, 0))?.boundingBox === "block" &&
        knownBlock(head)?.name === "bookshelf" && !holdsLadder(head) && clearOfBase(head) && inSight(here().offset(0, 1.62, 0), head)) {
      const opened = await breakBlock(head);
      if (opened.ok && !opened.value.alreadyGone) {
        if (expected !== undefined) expected += 3;
        await bot.waitForTicks(8);
        if (goOn() && !collected()) {
          await downToAisle(() => goTo(new pf.goals.GoalBlock(at.x, at.y, at.z), {
            timeoutMs: PASSAGE_WALK_MS, offLedge: true, stopWhen: () => !goOn() || collected(),
          }));
          await bot.waitForTicks(4);
        }
        tried.clear();
        continue;
      }
    }
    const stand = knownBlock(p)?.boundingBox === "empty" && knownBlock(p.offset(0, 1, 0))?.boundingBox === "empty" &&
      knownBlock(p.offset(0, -1, 0))?.boundingBox === "block";
    const goal = i === 1 && stand ? new pf.goals.GoalBlock(p.x, p.y, p.z) : new BesideBooks(p, tried);
    // A drop a few blocks away can be a whole gallery walk on another floor.
    const moved = () => !drop.position.floored().equals(p);
    await downToAisle(() => goTo(goal, { timeoutMs: PASSAGE_WALK_MS, offLedge: true, stopWhen: () => !goOn() || collected() || !bot.entities[drop.id] || moved() }));
    await bot.waitForTicks(4);
    if (!goOn()) break;
    if (moved() && retargets < 2) {
      retargets++;
      tried.clear();
      i--; // A moving target hasn't used up a pickup attempt.
      continue;
    }
    const feet = here().floored();
    if (feet.y === p.y && feet.distanceTo(p) <= 1) tried.add(`${feet.x},${feet.z}`);
  }
  return collected();
}

async function takeShelf(at: Vec3, goOn: () => boolean): Promise<boolean> {
  if (holdsLadder(at)) return false;
  const before = books();
  if (!(await breakBlock(at)).ok || knownBlock(at)?.name === "bookshelf") return false;
  await bot.waitForTicks(8);
  return collectBooks(at, goOn, before + 3);
}

// Let the pathfinder open a passage past a closed iron door or clear a web.
// Keep the portal ring, recovery room, gallery floors and ladders intact.
async function inPassages<T>(work: () => Promise<T>): Promise<T> {
  const ring = v(endgame().endPortal!);
  const away = (p: P3) => Math.abs(p.y - ring.y) > 4 || Math.max(Math.abs(p.x - ring.x), Math.abs(p.z - ring.z)) > 2;
  const allowed = [...masonry, "cobweb"];
  const rules = walkingRules(bot);
  const blocksCantBreak = new Set(rules.blocksCantBreak);
  for (const name of allowed) {
    const id = bot.registry.blocksByName[name]?.id;
    if (id !== undefined) blocksCantBreak.delete(id);
  }
  const mayDig = (p: P3) => {
    const block = knownBlock(v(p));
    return !!block && allowed.includes(block.name) && !block.skyLight && away(p) && clearOfBase(v(p)) && !holdsLadder(p);
  };
  const exclusionAreasStep: typeof rules.exclusionAreasStep = [...rules.exclusionAreasStep];
  exclusionAreasStep.push(b => b.name === "end_portal" || (b.position && !away(b.position)) ? 10000 : 0);
  return pathing.withRules({ blocksCantBreak, exclusionAreasStep, maxDropDown: 2, allow1by1towers: false },
    () => diggingOnly(mayDig, () => placingOnly(() => false, work)));
}

async function search(): Promise<boolean> {
  const until = Date.now() + 12 * 60_000;
  const goOn = () => !stopped() && nearRoom() && Date.now() < until && !bagNearlyFull() &&
    bot.health >= kit.minHealth && (bot.food >= kit.minFood || count(...MEALS) > 0) && bot.inventory.slots[45]?.name === "shield";
  const targets = await survey(goOn);
  if (!targets) return false;
  const loose = endgame().scavenging?.loose;
  if (loose) {
    const at = v(loose);
    // Try an interrupted pickup once. The books may have fallen or despawned.
    if (needBooks() && aisleY(at) !== undefined) {
      await goTo(new pf.goals.GoalNear(at.x, at.y, at.z, 5), { timeoutMs: PASSAGE_WALK_MS, offLedge: true, stopWhen: () => !goOn() });
      if (goOn() && here().distanceTo(at) <= 7) await collectBooks(at, goOn);
    }
    if (!goOn()) return false;
    await save({ loose: undefined });
  }
  const chests = new Set(targets.filter(p => knownBlock(p)?.name === "chest"));
  console.log(`Stronghold: ${chests.size} chests to check, ${targets.length - chests.size} shelves to gather.`);
  // A failed approach must leave time for the other rooms. Try the remaining
  // shelves again after opening the rows in front of them.
  let pending = targets;
  while (pending.length && goOn()) {
    const retry: Vec3[] = [];
    let progress = false;
    while (pending.length && goOn()) {
      if (!needBooks()) {
        pending = pending.filter(p => chests.has(p));
        if (!pending.length) break;
      }
      // Start a row at the floor so drops above it fall into the aisle.
      const distance = (p: Vec3) => here().distanceTo(p) + (p.y - here().y) * .45 - (chests.has(p) ? 12 : 0);
      let next = 0;
      for (let i = 1; i < pending.length; i++) if (distance(pending[i]!) < distance(pending[next]!)) next = i;
      const at = pending.splice(next, 1)[0]!;
      // A pickup may already have cleared the shelf above the last gap.
      if (knownBlock(at)?.name === "air") continue;
      const canReach = () => withinReach(at) && !here().floored().equals(at.offset(0, 1, 0)) && inSight(here().offset(0, 1.62, 0), at);
      if (!canReach()) await goTo(new ReachLoot(at), { timeoutMs: PASSAGE_WALK_MS, offLedge: true, stopWhen: () => !goOn() });
      if (!goOn()) return false;
      const block = knownBlock(at);
      if (!block || !clearOfBase(at) || !canReach()) {
        retry.push(at);
        continue;
      }
      if (block.name === "chest" && chests.has(at)) {
        if (await emptyChest(block, goOn)) progress = true;
        else retry.push(at);
      } else if (block.name === "bookshelf") {
        if (await takeShelf(at, goOn)) progress = true;
        else if (knownBlock(at)?.name === "bookshelf") retry.push(at);
        else if (!goOn()) {
          await save({ loose: { x: at.x, y: at.y, z: at.z } });
          return false;
        } else {
          console.log(`Stronghold: missed books at ${at}, trying the next shelf.`);
        }
      }
    }
    pending = needBooks() ? retry : retry.filter(p => chests.has(p));
    if (!progress && pending.length) return false;
  }
  return goOn() && !pending.length;
}

async function pack(): Promise<ActionResult> {
  const { comeHome } = await import("../choreTurns");
  const home = await comeHome();
  if (!home.ok) return home;
  await (await import("./netherTrip")).storeBuildingLoad();
  await wearBestArmor();
  const atHome = new Set(["ender_eye", "ender_pearl", "book", "bookshelf", "enchanted_book", "paper", "bow", "arrow",
    "chest", "crafting_table", "egg", "gold_nugget", ...KEEP.trip.leaveAtHome]);
  const items = bot.inventory.items();
  // Tool upkeep replaces a missing hoe as soon as the trip ends.
  const leave = spareGear(items.filter(i => i.name.endsWith("_hoe")));
  for (const name of tally(items).keys()) {
    if (atHome.has(name) || /_(bed|seeds)$/.test(name)) leave.push({ name, count: null });
  }
  if (leave.length) await putInMine(leave);
  // The search turns back before the last few slots are filled.
  const roomForLoot = () => KEEP.fullBag - slotsInUse() >= KEEP.trip.strongholdLootSlots;
  if (!roomForLoot()) await (await import("../homeChores")).putAwayHaul();
  if (count("ender_eye", "ender_pearl")) return fail("full", "I need to leave the eyes and pearls at home");
  await (await import("../nightHunt")).packShields("stronghold");
  await packMeals();
  for (const name of ["golden_helmet", "flint_and_steel", "diamond_pickaxe", "diamond_sword"]) {
    const got = await need(name);
    if (!got.ok) return got;
  }
  if (!bot.inventory.items().some(i => i.name.endsWith("_axe"))) {
    const axe = await need("iron_axe");
    if (!axe.ok) return axe;
  }
  const back = await comeHome();
  if (!back.ok) return back;
  if (count(...MEALS) < kit.travelMeals) return fail("not_ready", "I need food for the stronghold");
  if (!roomForLoot()) return fail("full", "I need space for stronghold loot");
  if (stopped() || bot.health < kit.minHealth || wornArmor().length < 4 || bot.inventory.slots[45]?.name !== "shield")
    return fail("not_ready", "I need to heal and equip my armour and shield first");
  return ok();
}

async function unload(): Promise<ActionResult> {
  const { comeHome } = await import("../choreTurns");
  const home = await comeHome();
  if (!home.ok) return home;
  const { packed, cleared } = endgame().scavenging!;
  const cargo = () => [...tally(bot.inventory.items())].map(([name, n]) => ({ name, count: n - (packed?.[name] ?? 0) })).filter(i => i.count > 0);
  const load = cargo();
  if (load.length) await putInMine(load.map(i => ({ ...i })));
  if (!stopped() && cargo().length) {
    await (await import("../chestCare")).careForChests(true);
    if (!stopped()) await putInMine(cargo());
  }
  if (stopped() || cargo().length) return fail("full", "I still have stronghold loot to put away");
  await save({ trip: undefined, packed: undefined, done: !!cleared });
  if (load.length) {
    const haul = load.filter(i => ["book", "bookshelf", "enchanted_book"].includes(i.name));
    const detail = haul.map(i => i.count + " " + i.name.replaceAll("_", " ")).join(", ");
    report(detail ? `Home from the stronghold with ${detail}.` : "I put the stronghold loot away at home.");
  }
  if (cleared) return ok();
  const partial = fail("partial", "the stronghold still needs another search");
  return load.length ? { ...partial, advanced: true } : partial;
}

export async function scavengeStronghold(): Promise<ActionResult> {
  const { shortcut, strongholdBase, endPortal, scavenging, baseTrip } = endgame();
  if (!shortcut?.verified || (shortcut.way && !shortcut.enclosed) || !strongholdBase?.ready || !endPortal || baseTrip)
    return fail("not_ready", "I need a secure route and stronghold base first");
  if (scavenging?.done) return ok();
  if (dimensionNow() === "the_end") return fail("refused", "the stronghold is in the Overworld");
  if (!scavenging?.trip) {
    if (stopped() || nearRoom()) return fail("not_ready", "I need to pack at home first");
    const ready = await whilePacking(/^(diamond_.*|.*_axe|golden_helmet|shield|flint_and_steel|bread)$/, pack);
    if (!ready.ok) return ready;
    await save({ trip: "out", packed: Object.fromEntries(tally(bot.inventory.items())), cleared: false });
    const there = await toStrongholdByTunnel();
    if (!there.ok) return there;
  }
  if (isCommandCancelled() || !bot.entity) return fail("interrupted", "my stronghold run was interrupted");
  // When rejoining in the Nether, retrace the checked route first. A restart
  // in a distant library must walk back to the room gate before crossing.
  if (dimensionNow() === "overworld" && nearRoom()) {
    const back = await inPassages(async () => {
      let cleared = endgame().scavenging?.cleared;
      if (endgame().scavenging?.trip === "out") {
        await wearBestArmor();
        cleared = await search();
        if (stopped()) return fail("interrupted", "I stopped searching the stronghold");
        await save({ trip: "return", cleared });
      }
      const p = gate();
      if (here().distanceTo(p) > 4) {
        const walk = await downToAisle(() => goTo(new pf.goals.GoalNear(p.x, p.y, p.z, 3), { timeoutMs: PASSAGE_WALK_MS, offLedge: true }));
        if (!walk.ok) return walk;
      }
      if (cleared) await save({ cleared: (await survey(() => !stopped()))?.length === 0 });
      return ok();
    });
    if (!back.ok) return back;
  }
  if (dimensionNow() === "the_nether" || nearRoom()) {
    const home = await homeByShortcut();
    if (!home.ok) return home;
  }
  if (stopped()) return fail("interrupted", "I stopped on the way home");
  await save({ trip: "unload" });
  return unload();
}
