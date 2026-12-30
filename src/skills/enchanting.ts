// Path: src/skills/enchanting.ts
// Enchanting, as players do it: in its library (building/library), the
// enchanting table sits between two rows of shelves with an aisle on
// either side of the table. Then its best gear (diamond and
// netherite armour, sword and tools, its bow) enchanted there, one piece a
// time. The ordinary chore waits for level 30. The dragon trip uses
// whatever levels it has. The table takes a book (sugar cane and leather), two
// diamonds and four obsidian; each shelf three books and six planks. Kept
// as an `enchanting` place: the table, and how many shelves stand.

import pf from "mineflayer-pathfinder";
import type { Item } from "prismarine-item";
import { Vec3 } from "vec3";
import { bot, isOnline } from "../core/body";
import { isCommandCancelled } from "../core/commandContext";
import { enchantAt } from "../core/containers";
import { STOP_COLLECTING } from "../core/limits";
import { report } from "../core/narrator";
import { goTo, knownBlock, mergeStacks, unequipSlot } from "../core/primitives";
import { describeFailure, fail, ok, type ActionResult } from "../core/result";
import { addPlace, forgetPlaces, getMemory, getPlaces, type Place } from "../managers/persistenceManager";
import { inLibrary, libraryUnlocked, myLibrary } from "../building/library";
import { DesignSchema, readDesign } from "../building/design";
import { readingRoom, shelfRows } from "../building/readingRoom";
import { knownToGame } from "../building/whole";
import { type P3 } from "../building/pieces";

export const SHELVES = 15;
export const LEVEL = 30;

/** Its gear worth enchanting, in the order it's done: what saves its life first. */
export const ENCHANT_ORDER = [
  /^(diamond|netherite)_sword$/,
  /^(diamond|netherite)_chestplate$/,
  /^(diamond|netherite)_leggings$/,
  /^(diamond|netherite)_helmet$/,
  /^(diamond|netherite)_boots$/,
  /^bow$/,
  /^(diamond|netherite)_pickaxe$/,
  /^(diamond|netherite)_axe$/,
  /^(diamond|netherite)_shovel$/,
];

/**
 * A nook round its table's cell `t`: the shelves on the 5 by 5 square's
 * edge at the table's level, but its way in (the middle of the +z side);
 * the cells between that must stay open (and the ones over them); its floor
 * under all of it. Pure.
 */
export function nookCells(t: P3, way: readonly [number, number] = [0, 2]): { shelves: P3[]; inside: P3[]; floor: P3[]; door: P3 } {
  const shelves: P3[] = [];
  const inside: P3[] = [];
  const floor: P3[] = [];
  for (let dx = -2; dx <= 2; dx++) {
    for (let dz = -2; dz <= 2; dz++) {
      floor.push({ x: t.x + dx, y: t.y - 1, z: t.z + dz });
      const r = Math.max(Math.abs(dx), Math.abs(dz));
      if (r === 2 && !(dx === way[0] && dz === way[1])) shelves.push({ x: t.x + dx, y: t.y, z: t.z + dz });
      if (r === 1) inside.push({ x: t.x + dx, y: t.y, z: t.z + dz }, { x: t.x + dx, y: t.y + 1, z: t.z + dz });
    }
  }
  return { shelves, inside, floor, door: { x: t.x + way[0], y: t.y, z: t.z + way[1] } };
}

const v = (p: P3): Vec3 => new Vec3(p.x, p.y, p.z);
const isOpen = (p: P3): boolean => {
  const b = knownBlock(v(p));
  return b !== null && b.boundingBox === "empty" && !/^(water|lava)$/.test(b.name);
};

/** Every place a shelf counts from: on the square's edge at the table's level, then a block up. */
const shelfSpots = (t: P3, way: readonly [number, number]): P3[] => {
  const { shelves } = nookCells(t, way);
  return [...shelves, ...shelves.map((c) => ({ ...c, y: c.y + 1 }))];
};
const takesShelf = (c: P3): boolean => isOpen(c) || knownBlock(v(c))?.name === "bookshelf";

/** Use the same door and centre as the builder. Check the floor again in the world. */
function spotInLibrary(lib: Place): { t: P3; way: readonly [number, number] } | null {
  const design = DesignSchema.safeParse(lib.details?.["design"]);
  if (!design.success) return null;
  const { house } = readDesign(design.data, knownToGame);
  const room = readingRoom(house);
  if (!room) return null;
  const { way } = room;
  const t = { x: lib.x + room.t.x, y: lib.y + room.t.y, z: lib.z + room.t.z };
  const cells = nookCells(t, way);
  if (!cells.floor.every(p => knownBlock(v(p))?.boundingBox === "block") ||
    !isOpen(t) || !cells.inside.every(isOpen) || !isOpen(cells.door) ||
    !shelfRows(t, way).every(takesShelf)) return null;
  return { t, way };
}

/** Its nook, as kept: its table in its library (one out in the open from before isn't it). */
export const myNook = (): { x: number; y: number; z: number; shelves: number; way: readonly [number, number] } | null => {
  const p = getPlaces("enchanting").find((q) => q.dimension === "overworld" && inLibrary(q));
  return p ? { x: p.x, y: p.y, z: p.z, shelves: Number(p.details?.["shelves"] ?? 0), way: (p.details?.["way"] as [number, number] | undefined) ?? [0, 2] } : null;
};

/** How many shelves stand round it, from the world where it's loaded, else as kept. */
export function shelvesNow(nook: P3 & { shelves: number; way: readonly [number, number] }): number {
  const known = shelfSpots(nook, nook.way).map((c) => knownBlock(v(c)));
  return known.some(b => !b) ? nook.shelves : known.filter(b => b?.name === "bookshelf").length;
}

async function keepNook(t: P3, shelves: number, way: readonly [number, number]): Promise<void> {
  await addPlace({ kind: "enchanting", name: "my enchanting nook", x: t.x, y: t.y, z: t.z, details: { shelves, way: [way[0], way[1]] } });
  // (the record of one out in the open goes once this one is kept)
  await forgetPlaces((q) => q.kind === "enchanting" && q.dimension === "overworld" && !inLibrary(q));
}

/** A table it set up out in the open before: taken up, to go in its library. */
async function takeUpLooseTable(): Promise<ActionResult> {
  for (const p of getPlaces("enchanting").filter((q) => q.dimension === "overworld" && !inLibrary(q))) {
    const at = v(p);
    if (knownBlock(at) === null) await goTo(new pf.goals.GoalNear(at.x, at.y, at.z, 3));
    if (knownBlock(at)?.name === "enchanting_table") {
      const { breakBlockAtResult } = await import("../actions/blockBreaking");
      const taken = await breakBlockAtResult(at.x, at.y, at.z);
      if (!taken.ok) return taken;
      const { pickupNearbyItems } = await import("../actions/pickup");
      await pickupNearbyItems(bot, 6);
    }
  }
  return ok();
}

/** Up to a cell to place something there, from a spot that isn't in its way. */
async function near(p: P3): Promise<void> {
  if (bot.entity.position.distanceTo(v(p)) > 4) await goTo(new pf.goals.GoalNear(p.x, p.y, p.z, 3));
}

/**
 * Its enchanting table up in its library: one from the open taken up, else
 * made (a book, two diamonds, four obsidian: the planner gets what's short),
 * and put down in the middle of the floor. Ok once it stands there.
 */
export async function setUpNook(): Promise<ActionResult> {
  const kept = myNook();
  if (kept && knownBlock(v(kept))?.name === "enchanting_table") return ok();
  if (!libraryUnlocked()) return fail("not_ready", "the stronghold haul comes first");
  const lib = myLibrary();
  if (!lib) return fail("not_ready", "my library for it isn't built yet");
  const moved = await takeUpLooseTable();
  if (!moved.ok) return moved;
  if (!bot.inventory.items().some((i) => i.name === "enchanting_table")) {
    const { acquire } = await import("./acquire");
    const { liveWorld } = await import("./world");
    const { storedInReach } = await import("../actions/storage");
    if (!storedInReach("enchanting_table")) {
      const { obsidianInBatches } = await import("./endgame/lavaObsidian");
      const got = await obsidianInBatches(STOP_COLLECTING.tableObsidian);
      if (!got.ok) return got;
    }
    const made = await acquire("enchanting_table", 1, liveWorld);
    if (!made.ok) return made;
  }
  // (near enough to see its floor)
  await goTo(new pf.goals.GoalNear(lib.x, lib.y, lib.z, 8));
  if (isCommandCancelled()) return fail("aborted", "stopped");
  const spot = spotInLibrary(lib);
  if (!spot) return fail("not_found", "there's no clear floor in my library for the enchanting table and its shelves");
  await goTo(new pf.goals.GoalNear(spot.t.x, spot.t.y, spot.t.z, 2));
  const { placeBlockResult } = await import("../actions/blockPlacing");
  const put = await placeBlockResult("enchanting_table", spot.t.x, spot.t.y, spot.t.z);
  if (!put.ok) return put;
  const shelves = shelvesNow({ ...spot.t, way: spot.way, shelves: 0 });
  await keepNook(spot.t, shelves, spot.way);
  report(`My enchanting table is up in my library with ${shelves} bookshelves.`);
  return ok();
}

/** True with a table out in the open and a library standing to move it into. */
const toMove = (): boolean => myLibrary() !== null && myNook() === null && getPlaces("enchanting").some((q) => q.dimension === "overworld");

/** How many more shelves its nook takes (all of them with its table still to move in); null without one. */
export function shelvesLeft(): number | null {
  if (!libraryUnlocked()) return null;
  const work = getMemory().building;
  if (work?.renewing && inLibrary(work.site)) return null;
  if (toMove()) return SHELVES;
  const nook = myNook();
  if (!nook) return null;
  const rows = shelfRows(nook, nook.way);
  const total = shelvesNow(nook);
  // Keep working older arrangements intact. A new row gets its last cap even at full power.
  if (total >= SHELVES && total > rows.filter(c => knownBlock(v(c))?.name === "bookshelf").length) return 0;
  return Math.max(0, rows.length - total);
}

/** Up to `batch` more bookshelves round its table (made from its books and planks, the planner gets what's short). How many it put up. */
export async function addShelves(batch: number): Promise<ActionResult<{ did: number }>> {
  if (!libraryUnlocked()) return fail("not_ready", "the stronghold haul comes first");
  if (toMove()) {
    const moved = await setUpNook();
    if (!moved.ok) return moved;
  }
  const nook = myNook();
  if (!nook) return fail("not_found", "I have no enchanting table yet");
  const want = Math.min(batch, shelvesLeft() ?? 0);
  if (want <= 0) return ok({ did: 0 });
  const have = (): number => bot.inventory.items().filter((i) => i.name === "bookshelf").reduce((n, i) => n + i.count, 0);
  if (have() < want) {
    const { acquire } = await import("./acquire");
    const { liveWorld } = await import("./world");
    const made = await acquire("bookshelf", want, liveWorld);
    if (!made.ok && have() === 0) return made;
  }
  const { comeHome } = await import("./choreTurns");
  await comeHome();
  await near(nook);
  const { placeBlockResult } = await import("../actions/blockPlacing");
  let did = 0;
  for (const c of shelfRows(nook, nook.way)) {
    if (have() === 0 || did >= want || isCommandCancelled()) break;
    if (knownBlock(v(c))?.name === "bookshelf") continue;
    if (!isOpen(c)) continue; // something else is there: left as it is
    await near(c);
    if ((await placeBlockResult("bookshelf", c.x, c.y, c.z)).ok) did++;
  }
  const now = shelvesNow(nook);
  await keepNook(nook, now, nook.way);
  if (did > 0) report(now >= SHELVES ? "My shelves give me level 30 enchantments." : `${now} of ${SHELVES} bookshelves round my enchanting table.`);
  return ok({ did });
}

/** True for a piece that has an enchantment on it already. */
export const enchanted = (i: Item): boolean => (i.enchants?.length ?? 0) > 0;

/** Its gear still to enchant, carried or worn, in ENCHANT_ORDER. */
export function toEnchant(): Item[] {
  const all = bot.inventory.slots.filter((i): i is Item => i !== null && i !== undefined);
  const out: Item[] = [];
  for (const kind of ENCHANT_ORDER) {
    const piece = all.find((i) => kind.test(i.name) && !enchanted(i));
    if (piece) out.push(piece);
  }
  return out;
}

/** What's left to enchant now: none till its nook is whole and it's at level LEVEL. */
export function enchantingLeft(): number {
  const nook = myNook();
  if (!nook || nook.shelves < SHELVES || (bot.experience?.level ?? 0) < LEVEL) return 0;
  return toEnchant().length;
}

const ARMOUR_SLOT: Record<string, "head" | "torso" | "legs" | "feet"> = { helmet: "head", chestplate: "torso", leggings: "legs", boots: "feet" };

const dragonPreference = (name: string): string =>
  name === "bow" ? "power" : name.endsWith("_sword") ? "sharpness" : name.endsWith("_boots") ? "feather_falling" : "protection";

/** The ordinary chore waits for the best offers. The dragon trip spends only what is available. */
export async function enchantGear(dragonGear?: () => Item[]): Promise<ActionResult<{ did: number }>> {
  const connection = bot;
  const minLapis = dragonGear ? 1 : 3;
  const select = dragonGear ?? toEnchant;
  const least = dragonGear ? 1 : LEVEL;
  const nook = myNook();
  if (!nook || (!dragonGear && shelvesNow(nook) < SHELVES)) return fail("not_ready", "my enchanting table isn't ready");
  if ((bot.experience?.level ?? 0) < least) return dragonGear ? ok({ did: 0 }) : fail("refused", `the best enchantments take level ${LEVEL}`);
  const lapis = (): number => bot.inventory.items().filter((i) => i.name === "lapis_lazuli").reduce((n, i) => n + i.count, 0);
  const wanted = 3 * select().length;
  if (!wanted) return ok({ did: 0 });
  if (lapis() < wanted) {
    const { fromMyChests } = await import("./tripGear");
    await fromMyChests("lapis_lazuli", wanted - lapis());
    if (isCommandCancelled()) return fail("aborted", "stopped getting lapis");
    if (lapis() < minLapis) return dragonGear ? ok({ did: 0 }) : fail("missing_items", "not enough lapis lazuli", "lapis_lazuli");
  }
  const { comeHome } = await import("./choreTurns");
  const back = await comeHome();
  if (!back.ok) return back;
  await near(nook);
  const table = knownBlock(v(nook));
  if (table?.name !== "enchanting_table") return fail("not_found", "my enchanting table isn't there");
  let did = 0;
  for (const piece of select()) {
    if (connection !== bot || !isOnline() || isCommandCancelled()) return fail("aborted", "stopped enchanting");
    if ((bot.experience?.level ?? 0) < least || lapis() < minLapis) break;
    if (!bot.inventory.items().some(i => i.name === "lapis_lazuli" && i.count >= 3)) await mergeStacks();
    const slot = Object.entries(ARMOUR_SLOT).find(([k]) => piece.name.endsWith(`_${k}`))?.[1];
    const worn = slot && piece.slot >= 5 && piece.slot <= 8;
    const { holdAutoArmor, wearBestArmor } = await import("../actions/armor");
    let done;
    try {
      if (worn) {
        holdAutoArmor(5000);
        const off = await unequipSlot(slot);
        if (!off.ok) return off;
      }
      // Opening the table can move items. Match the durability of the chosen copy.
      const item = bot.inventory.items().find((i) => i.name === piece.name && i.durabilityUsed === piece.durabilityUsed && !enchanted(i));
      if (!item) return fail("missing_items", `I lost track of my ${piece.name}`);
      done = await enchantAt(table, item, least, dragonGear ? dragonPreference(item.name) : undefined);
    } finally {
      if (worn) {
        holdAutoArmor(0);
        if (connection === bot && isOnline()) await wearBestArmor();
      }
    }
    if (!done.ok) {
      console.log(`Enchanting: my ${piece.name.replace(/_/g, " ")} wasn't enchanted (${describeFailure(done)}).`);
      return done;
    }
    if (!done.value) {
      if (dragonGear) continue;
      return fail("refused", `the table has no level ${LEVEL} offer for my ${piece.name}`);
    }
    did++;
    report(`Enchanted my ${piece.name.replace(/_/g, " ")} at level ${done.value.level}.`);
  }
  return dragonGear || did > 0 ? ok({ did }) : fail("refused", "nothing got enchanted");
}
