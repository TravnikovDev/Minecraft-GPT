// Path: src/skills/enchanting.ts
// Enchanting, as players do it: a nook near its home, on level open ground
// (NOOK_FROM_HOME off its shelter, off its fields, houses and roads), its
// enchanting table in the middle of a 5 by 5 square with SHELVES (15)
// bookshelves on its edge, a block of air between them and the table, open
// at the middle of one side to walk in. Then its best gear (diamond and
// netherite armour, sword and tools, its bow) enchanted there, one piece a
// time, with the strongest offer once it's at level LEVEL (30, what 15
// shelves offer). The table takes a book (sugar cane and leather), two
// diamonds and four obsidian; each shelf three books and six planks. Kept
// as an `enchanting` place: the table, and how many shelves stand.

import pf from "mineflayer-pathfinder";
import type { Item } from "prismarine-item";
import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { breathe } from "../core/chunks";
import { byACliff } from "../core/cliffs";
import { isCommandCancelled } from "../core/commandContext";
import { enchantAt } from "../core/containers";
import { forbiddenAt } from "../core/forbidden";
import { nearMonument } from "../core/monuments";
import { report } from "../core/narrator";
import { isProtected } from "../core/movements";
import { isUpTop } from "../core/overGround";
import { goTo, knownBlock, unequipSlot } from "../core/primitives";
import { describeFailure, fail, ok, type ActionResult } from "../core/result";
import { nearMyHouses } from "../building/myHouse";
import { addPlace, getPlaces } from "../managers/persistenceManager";
import { shelter } from "./capabilities";

type P3 = { x: number; y: number; z: number };

export const SHELVES = 15;
export const LEVEL = 30;
// How far from its shelter the nook may be
export const NOOK_FROM_HOME = { least: 6, most: 32 };
const OFF_HOUSES = 2;
const OFF_FIELDS = 2;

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
export function nookCells(t: P3): { shelves: P3[]; inside: P3[]; floor: P3[]; door: P3 } {
  const shelves: P3[] = [];
  const inside: P3[] = [];
  const floor: P3[] = [];
  for (let dx = -2; dx <= 2; dx++) {
    for (let dz = -2; dz <= 2; dz++) {
      floor.push({ x: t.x + dx, y: t.y - 1, z: t.z + dz });
      const r = Math.max(Math.abs(dx), Math.abs(dz));
      if (r === 2 && !(dx === 0 && dz === 2)) shelves.push({ x: t.x + dx, y: t.y, z: t.z + dz });
      if (r === 1) inside.push({ x: t.x + dx, y: t.y, z: t.z + dz }, { x: t.x + dx, y: t.y + 1, z: t.z + dz });
    }
  }
  return { shelves, inside, floor, door: { x: t.x, y: t.y, z: t.z + 2 } };
}

const v = (p: P3): Vec3 => new Vec3(p.x, p.y, p.z);
const isOpen = (p: P3): boolean => {
  const b = knownBlock(v(p));
  return b !== null && b.boundingBox === "empty" && !/^(water|lava)$/.test(b.name);
};
const isGround = (p: P3): boolean => {
  const b = knownBlock(v(p));
  return b !== null && b.boundingBox === "block" && !/leaves|_log$|_wood$/.test(b.name);
};
const inField = (p: P3): boolean =>
  getPlaces("farm").some((f) => Math.max(Math.abs(p.x - f.x), Math.abs(p.z - f.z)) <= Number(f.details?.["reserve"] ?? f.details?.["half"] ?? 4) + OFF_FIELDS);
// Its roads' cells, read when it looks for a place (the nook never goes on one)
let roadsSeen = new Set<string>();
const onRoad = (p: P3): boolean => roadsSeen.has(`${p.x},${p.z}`);

/** True where its nook may stand round table cell `t`: all of its floor level ground, open three high over it, nobody's and nothing of its own there. */
function fits(t: P3): boolean {
  const { floor } = nookCells(t);
  for (const f of floor) {
    if (!isGround(f)) return false;
    for (let dy = 1; dy <= 3; dy++) if (!isOpen({ ...f, y: f.y + dy })) return false;
    const p = v(f);
    if (isProtected(p) || isProtected(p.offset(0, 1, 0)) || forbiddenAt(p) !== null || inField(f) || onRoad(f) || nearMyHouses(p, OFF_HOUSES) || nearMonument(p) || !isUpTop(p.offset(0, 1, 0)) || byACliff(f.x, f.z, f.y)) return false;
  }
  return true;
}

/** The ground's top at a column, near `y`; null when there's none in reach. */
function groundAt(x: number, z: number, y: number): number | null {
  for (let at = y + 8; at >= y - 8; at--) if (isGround({ x, y: at, z }) && isOpen({ x, y: at + 1, z })) return at;
  return null;
}

/** The nearest place for its nook round its shelter (its table's cell); null with none, undefined once stopped. */
async function findNookSite(home: P3): Promise<P3 | null | undefined> {
  const { getMemory } = await import("../managers/persistenceManager");
  roadsSeen = new Set((getMemory().roads?.segments ?? []).flatMap((s) => s.cells.map(([x, z]) => `${x},${z}`)));
  for (let r = NOOK_FROM_HOME.least; r <= NOOK_FROM_HOME.most; r++) {
    for (let dx = -r; dx <= r; dx++) {
      for (let dz = -r; dz <= r; dz++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        const x = Math.floor(home.x) + dx;
        const z = Math.floor(home.z) + dz;
        const top = groundAt(x, z, Math.floor(home.y));
        if (top === null) continue;
        const t = { x, y: top + 1, z };
        if (fits(t)) return t;
      }
      await breathe();
      if (isCommandCancelled() || !bot.entity) return undefined;
    }
  }
  return null;
}

/** Its nook, as kept. */
export const myNook = (): { x: number; y: number; z: number; shelves: number } | null => {
  const p = getPlaces("enchanting").find((q) => q.dimension === "overworld");
  return p ? { x: p.x, y: p.y, z: p.z, shelves: Number(p.details?.["shelves"] ?? 0) } : null;
};

/** How many shelves stand round it, from the world where it's loaded, else as kept. */
function shelvesNow(nook: P3 & { shelves: number }): number {
  const known = nookCells(nook).shelves.map((c) => knownBlock(v(c)));
  return known.every((b) => b === null) ? nook.shelves : known.filter((b) => b?.name === "bookshelf").length;
}

async function keepNook(t: P3, shelves: number): Promise<void> {
  await addPlace({ kind: "enchanting", name: "my enchanting nook", x: t.x, y: t.y, z: t.z, details: { shelves } });
}

/** Up to a cell to place something there, from a spot that isn't in its way. */
async function near(p: P3): Promise<void> {
  if (bot.entity.position.distanceTo(v(p)) > 4) await goTo(new pf.goals.GoalNear(p.x, p.y, p.z, 3));
}

/**
 * Its enchanting table up in its nook: the place picked, the table made
 * (a book, two diamonds, four obsidian: the planner gets what's short) and
 * put down. Ok once it stands.
 */
export async function setUpNook(): Promise<ActionResult> {
  const kept = myNook();
  if (kept && knownBlock(v(kept))?.name === "enchanting_table") return ok();
  const home = shelter();
  if (!home) return fail("not_found", "I have no home to put my enchanting table by");
  const { acquire } = await import("./acquire");
  const { liveWorld } = await import("./world");
  if (!bot.inventory.items().some((i) => i.name === "enchanting_table")) {
    const made = await acquire("enchanting_table", 1, liveWorld);
    if (!made.ok) return made;
  }
  const { comeHome } = await import("./choreTurns");
  await comeHome();
  if (isCommandCancelled()) return fail("aborted", "stopped");
  const t = kept ?? (await findNookSite(home));
  if (t === undefined) return fail("aborted", "stopped");
  if (t === null) return fail("not_found", "no level open ground near my home for an enchanting table and its shelves");
  await near(t);
  const { placeBlockResult } = await import("../actions/blockPlacing");
  const put = await placeBlockResult("enchanting_table", t.x, t.y, t.z);
  if (!put.ok) return put;
  await keepNook(t, 0);
  report(`My enchanting table is up at ${t.x}, ${t.y}, ${t.z}; next the bookshelves round it.`);
  return ok();
}

/** How many more shelves its nook takes; null without one. */
export function shelvesLeft(): number | null {
  const nook = myNook();
  return nook ? Math.max(0, SHELVES - shelvesNow(nook)) : null;
}

/** Up to `batch` more bookshelves round its table (made from its books and planks, the planner gets what's short). How many it put up. */
export async function addShelves(batch: number): Promise<ActionResult<{ did: number }>> {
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
  for (const c of nookCells(nook).shelves) {
    if (have() === 0 || did >= want || isCommandCancelled()) break;
    if (knownBlock(v(c))?.name === "bookshelf") continue;
    if (!isOpen(c)) continue; // something else is there: left as it is
    await near(c);
    if ((await placeBlockResult("bookshelf", c.x, c.y, c.z)).ok) did++;
  }
  const now = shelvesNow(nook);
  await keepNook(nook, now);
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
