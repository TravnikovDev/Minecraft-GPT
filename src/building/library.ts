// Path: src/building/library.ts
// Its enchanting table goes in a library, never out in the open: a building
// of its own (the "library" kind) the architect designs round it, built at
// once when the table is due (its portal stands), or when a table from
// before stands out in the open. The table stands in the
// middle of its floor, with the bookshelves round it (skills/enchanting).

import { bot } from "../core/body";
import { endgame } from "../skills/endgame/state";
import { getMemory, getPlaces, type Place } from "../managers/persistenceManager";

// The paper its library's books take before it's begun: a book for its
// enchanting table and three for each of its 15 bookshelves, three paper a
// book (sugar cane, a chore of its own: `paperLeft`)
export const PAPER_FOR_LIBRARY = (1 + 15 * 3) * 3;

/** What it owns, its bag and its chests, of these. */
function owned(name: string): number {
  const carried = bot.inventory?.items().filter((i) => i.name === name).reduce((n, i) => n + i.count, 0) ?? 0;
  return carried + (getMemory().chests ?? []).reduce((n, c) => n + ((c.contents as Record<string, number> | null)?.[name] ?? 0), 0);
}

// And the leather they take, a piece a book (from its pen of cows, or 4
// rabbit hides a piece: `LEATHER_ANIMALS`, skills/pens)
export const LEATHER_FOR_LIBRARY = 1 + 15 * 3;
export const LEATHER_ANIMALS = ["cow", "rabbit"];

/** Its leather for the library, what's made of it counted (leather, rabbit hide, books, bookshelves). */
export const leatherForLibrary = (): number => owned("leather") + Math.floor(owned("rabbit_hide") / 4) + owned("book") + 3 * owned("bookshelf");

/** Its paper for the library, what's made of it counted (sugar cane, paper, books, bookshelves). */
export const paperForLibrary = (): number => owned("sugar_cane") + owned("paper") + 3 * owned("book") + 9 * owned("bookshelf");

/** True once its library is due: its portal stands (or a table from before stands in the open), and none stands yet. */
export const libraryDue = (): boolean => myLibrary() === null && (Boolean(endgame().overworldPortal) || getPlaces("enchanting").some((t) => t.dimension === "overworld"));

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
