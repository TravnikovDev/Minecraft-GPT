// Path: src/building/library.ts
// It builds the library between the last stronghold haul and the first End crossing.
// The enchanting table and its shelves go inside (skills/enchanting).

import { endgame } from "../skills/endgame/state";
import { bot } from "../core/body";
import { getMemory, getPlaces, updateMemory, type Place } from "../managers/persistenceManager";
import { STOP_COLLECTING } from "../core/limits";

// One book for the table and three for each case and the lectern.
export const LEATHER_FOR_LIBRARY = 1 + (STOP_COLLECTING.libraryShelves + 1) * 3;
export const PAPER_FOR_LIBRARY = LEATHER_FOR_LIBRARY * 3;

/** What it owns, its bag and its chests, of these. */
function owned(name: string): number {
  const carried = bot.inventory?.items().filter((i) => i.name === name).reduce((n, i) => n + i.count, 0) ?? 0;
  return carried + (getMemory().chests ?? []).reduce((n, c) => n + ((c.contents as Record<string, number> | null)?.[name] ?? 0), 0);
}

// And the leather they take, a piece a book (from its pen of cows, or 4
// rabbit hides a piece: `LEATHER_ANIMALS`, skills/pens)
export const LEATHER_ANIMALS = ["cow", "rabbit"];

/** Its leather for the library, what's made of it counted (leather, rabbit hide, books, bookshelves). */
export const leatherForLibrary = (): number => owned("leather") + Math.floor(owned("rabbit_hide") / 4) + owned("book") + 3 * owned("bookshelf");

/** Its paper for the library, what's made of it counted (sugar cane, paper, books, bookshelves). */
export const paperForLibrary = (): number => owned("sugar_cane") + owned("paper") + 3 * owned("book") + 9 * owned("bookshelf");

/** The first completion stays recorded even after eyes are thrown or placed. */
export const eyesReached = (): boolean => getMemory().milestones?.["ender_eyes"] !== undefined;

/** The first haul can fill the whole library. Wait for the last trip before gathering materials. */
export function libraryUnlocked(): boolean {
  const { shortcut, strongholdBase, scavenging } = endgame();
  return eyesReached() && getPlaces("basement").some(p => p.dimension === "overworld" && !p.details?.["incomplete"]) &&
    Boolean(shortcut?.verified && (!shortcut.way || shortcut.enclosed) && strongholdBase?.ready && scavenging?.done);
}

/** Leave obsolete project notes out of planning without rewriting the saved diary. */
export function projectHistory(text: string): string {
  if (libraryUnlocked() || !/\blibrar(?:y|ies)\b/i.test(text)) return text;
  return text.split(/(?<=[.!?]) +|(?<=\n)/).filter((part) => !/\blibrar(?:y|ies)\b/i.test(part)).join(" ").trim();
}

/** The table can be requested by item name as well as by milestone. */
export function prematureTable(args: Record<string, unknown>, forTable = false): boolean {
  if (libraryUnlocked()) return false;
  return args["milestone"] === "enchanting_table" || args["milestone"] === "dragon_enchantments" || args["item"] === "enchanting_table" || args["item"] === "bookshelf" ||
    (args["item"] === "obsidian" && Boolean(getMemory().endgame?.overworldPortal) && forTable);
}

export const libraryDue = (): boolean => libraryUnlocked() && myLibrary() === null && (Boolean(getMemory().endgame?.overworldPortal) || getPlaces("enchanting").some((t) => t.dimension === "overworld"));

/** The sugar cane it still wants for its library's books before it's begun (0 when it has it, or no library is due). */
export const paperLeft = (): number => (libraryDue() ? Math.max(0, PAPER_FOR_LIBRARY - paperForLibrary()) : 0);

/** The leather it still wants for its library's books before it's begun (0 when it has it, or no library is due). */
export const leatherLeft = (): number => (libraryDue() ? Math.max(0, LEATHER_FOR_LIBRARY - leatherForLibrary()) : 0);

/** Its library, once it stands; null before. */
export const myLibrary = (): Place | null => getPlaces("house").find((p) => p.dimension === "overworld" && p.details?.["kind"] === "library") ?? null;

/** True for a spot within its library's plot. */
export function inLibrary(p: { x: number; y: number; z: number }): boolean {
  const lib = myLibrary();
  if (!lib) return false;
  const [w, d, h] = ["width", "depth", "height"].map((k) => Number(lib.details?.[k] ?? 0)) as [number, number, number];
  return p.x >= lib.x && p.x < lib.x + w && p.z >= lib.z && p.z < lib.z + d && p.y >= lib.y - 1 && p.y <= lib.y + h;
}

/** True when its enchanting table stands in its library. */
export const tableInLibrary = (): boolean => getPlaces("enchanting").some((t) => t.dimension === "overworld" && inLibrary(t));

/** True when a library is to be built next: none stands, and its table is due or stands in the open. */
export const libraryWanted = (): boolean => libraryDue() && paperLeft() === 0 && leatherLeft() === 0;

/** Leave the building slot free while the library waits. Never replace another job. */
export async function syncLibrary(): Promise<void> {
  const { building, housePlace, houseDesign, deferredLibrary } = getMemory();
  const active = building ?? houseDesign ?? housePlace;
  if (active?.kind === "library" && !deferredLibrary && !myLibrary() && !libraryUnlocked()) {
    await updateMemory({
      deferredLibrary: { building, housePlace, houseDesign },
      building: undefined, housePlace: undefined, houseDesign: undefined,
    });
  } else if (!active && deferredLibrary && libraryWanted()) {
    await updateMemory({ ...deferredLibrary, deferredLibrary: undefined });
  }
}
