// Path: src/building/library.ts
// Its enchanting table goes in a library, never out in the open: a building
// of its own (the "library" kind) the architect designs round it, built at
// once when the table is due (its portal stands), or when a table from
// before stands out in the open. The table stands in the
// middle of its floor, with the bookshelves round it (skills/enchanting).

import { endgame } from "../skills/endgame/state";
import { getPlaces, type Place } from "../managers/persistenceManager";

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
export const libraryWanted = (): boolean =>
  myLibrary() === null && (Boolean(endgame().overworldPortal) || getPlaces("enchanting").some((t) => t.dimension === "overworld"));
