// Path: src/skills/enchanting.ts
// Enchanting, as players do it: in its library (building/library), the
// enchanting table in the middle of a 5 by 5 square of the floor with SHELVES
// (15) bookshelves on its edge, a block of air between them and the table,
// open at the middle of one side to walk in (a shelf with no room there goes
// a block up, which counts as well). Then its best gear (diamond and
// netherite armour, sword and tools, its bow) enchanted there, one piece a
// time, with the strongest offer once it's at level LEVEL (30, what 15
// shelves offer). The table takes a book (sugar cane and leather), two
// diamonds and four obsidian; each shelf three books and six planks. Kept
// as an `enchanting` place: the table, and how many shelves stand.

import pf from "mineflayer-pathfinder";
import type { Item } from "prismarine-item";
import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { isCommandCancelled } from "../core/commandContext";
import { enchantAt } from "../core/containers";
import { report } from "../core/narrator";
import { goTo, knownBlock, unequipSlot } from "../core/primitives";
import { describeFailure, fail, ok, type ActionResult } from "../core/result";
import { addPlace, forgetPlaces, getPlaces, type Place } from "../managers/persistenceManager";
import { inLibrary, libraryUnlocked, myLibrary } from "../building/library";

type P3 = { x: number; y: number; z: number };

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

const WAYS_IN: ReadonlyArray<readonly [number, number]> = [[0, 2], [0, -2], [2, 0], [-2, 0]];

/**
 * Where its table goes in its library: the middle of the floor with the most
 * room for shelves round it, and the side of them to leave open (the one with
 * room to walk up to it). Null with no such room.
 */
function spotInLibrary(lib: Place): { t: P3; way: readonly [number, number] } | null {
  const [w, d, h] = ["width", "depth", "height"].map((k) => Number(lib.details?.[k] ?? 0)) as [number, number, number];
  const solid = (p: P3): boolean => knownBlock(v(p))?.boundingBox === "block";
  const free = (p: P3): boolean => isOpen(p) || knownBlock(v(p))?.name === "enchanting_table";
  let best: { t: P3; way: readonly [number, number]; score: number } | null = null;
  for (let y = lib.y; y <= lib.y + h - 2; y++) {
    for (let x = lib.x + 2; x < lib.x + w - 2; x++) {
      for (let z = lib.z + 2; z < lib.z + d - 2; z++) {
        const t = { x, y, z };
        const cells = nookCells(t);
        if (!cells.floor.every(solid) || !free(t) || !cells.inside.every(free)) continue;
        // (under its roof, not on it)
        let roofed = false;
        for (let up = 2; up <= h && !roofed; up++) roofed = solid({ x, y: y + up, z });
        if (!roofed) continue;
        const way = WAYS_IN.find(([dx, dz]) => isOpen({ x: x + dx, y, z: z + dz }) && isOpen({ x: x + (dx * 3) / 2, y, z: z + (dz * 3) / 2 })) ?? WAYS_IN[0]!;
        const room = shelfSpots(t, way).filter(takesShelf).length;
        // (most of them on the floor)
        const score = nookCells(t, way).shelves.filter(takesShelf).length * 100 - Math.abs(x - (lib.x + w / 2)) - Math.abs(z - (lib.z + d / 2)) - (y - lib.y);
        if (room >= SHELVES && (!best || score > best.score)) best = { t, way, score };
      }
    }
  }
  return best && { t: best.t, way: best.way };
}

/** Its nook, as kept: its table in its library (one out in the open from before isn't it). */
export const myNook = (): { x: number; y: number; z: number; shelves: number; way: readonly [number, number] } | null => {
  const p = getPlaces("enchanting").find((q) => q.dimension === "overworld" && inLibrary(q));
  return p ? { x: p.x, y: p.y, z: p.z, shelves: Number(p.details?.["shelves"] ?? 0), way: (p.details?.["way"] as [number, number] | undefined) ?? [0, 2] } : null;
};

/** How many shelves stand round it, from the world where it's loaded, else as kept. */
function shelvesNow(nook: P3 & { shelves: number; way: readonly [number, number] }): number {
  const known = shelfSpots(nook, nook.way).map((c) => knownBlock(v(c)));
  return known.every((b) => b === null) ? nook.shelves : Math.min(SHELVES, known.filter((b) => b?.name === "bookshelf").length);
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
  await keepNook(spot.t, 0, spot.way);
  report(`My enchanting table is up in my library; next the bookshelves round it.`);
  return ok();
}

/** True with a table out in the open and a library standing to move it into. */
const toMove = (): boolean => myLibrary() !== null && myNook() === null && getPlaces("enchanting").some((q) => q.dimension === "overworld");

/** How many more shelves its nook takes (all of them with its table still to move in); null without one. */
export function shelvesLeft(): number | null {
  if (!libraryUnlocked()) return null;
  if (toMove()) return SHELVES;
  const nook = myNook();
  return nook ? Math.max(0, SHELVES - shelvesNow(nook)) : null;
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
  const want = Math.min(batch, SHELVES - shelvesNow(nook));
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
  for (const c of shelfSpots(nook, nook.way)) {
    if (have() === 0 || did >= want || shelvesNow(nook) >= SHELVES || isCommandCancelled()) break;
    if (knownBlock(v(c))?.name === "bookshelf") continue;
    if (!isOpen(c)) continue; // something else is there: left as it is
    await near(c);
    if ((await placeBlockResult("bookshelf", c.x, c.y, c.z)).ok) did++;
  }
  const now = shelvesNow(nook);
  await keepNook(nook, now, nook.way);
  if (did > 0) report(now >= SHELVES ? "All 15 bookshelves stand round my enchanting table: I can enchant at level 30." : `${now} of ${SHELVES} bookshelves round my enchanting table.`);
  return ok({ did });
}

/** True for a piece that has an enchantment on it already. */
const enchanted = (i: Item): boolean => ((i as unknown as { enchants?: unknown[] }).enchants?.length ?? 0) > 0;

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

/** Its gear enchanted at its table while it has the levels for the strongest offer. */
export async function enchantGear(): Promise<ActionResult<{ did: number }>> {
  const nook = myNook();
  if (!nook || shelvesNow(nook) < SHELVES) return fail("not_ready", "my enchanting table doesn't have its 15 bookshelves yet");
  if ((bot.experience?.level ?? 0) < LEVEL) return fail("refused", `I'm at level ${bot.experience?.level ?? 0}; the best enchantments take ${LEVEL}`);
  const lapis = (): number => bot.inventory.items().filter((i) => i.name === "lapis_lazuli").reduce((n, i) => n + i.count, 0);
  if (lapis() < 3) {
    const { fromMyChests } = await import("./tripGear");
    await fromMyChests("lapis_lazuli", 32);
    if (lapis() < 3) return fail("missing_items", "no lapis lazuli", "lapis_lazuli");
  }
  const { comeHome } = await import("./choreTurns");
  await comeHome();
  await near(nook);
  const table = knownBlock(v(nook));
  if (table?.name !== "enchanting_table") return fail("not_found", "my enchanting table isn't there");
  let did = 0;
  for (const piece of toEnchant()) {
    if ((bot.experience?.level ?? 0) < LEVEL || isCommandCancelled()) break;
    // Worn armour comes off first (it goes on again by itself)
    const slot = Object.entries(ARMOUR_SLOT).find(([k]) => piece.name.endsWith(`_${k}`))?.[1];
    if (slot && piece.slot >= 5 && piece.slot <= 8) await unequipSlot(slot);
    const item = bot.inventory.items().find((i) => i.name === piece.name && !enchanted(i));
    if (!item) continue;
    const done = await enchantAt(table, item, LEVEL);
    if (!done.ok) {
      console.log(`Enchanting: my ${piece.name.replace(/_/g, " ")} wasn't enchanted (${describeFailure(done)}).`);
      break;
    }
    did++;
    report(`Enchanted my ${piece.name.replace(/_/g, " ")} at level ${done.value.level}.`);
  }
  return did > 0 ? ok({ did }) : fail("refused", "nothing got enchanted");
}
