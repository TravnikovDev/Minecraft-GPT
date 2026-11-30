// Path: src/building/myHouse.ts
// Which house is its main home: the one with the most room inside, once it
// has moved in (building/home). The others are its guest houses.
// Its shelter stays its way down to its mine, with its workshop and its
// stores. From its memory only.

import { currentDimension } from "../actions/perception";
import { getPlaces, type Place } from "../managers/persistenceManager";

type Pos = { x: number; y: number; z: number };

/** The house it lives in, in this dimension, or null (it lives in its shelter). */
export function myHouse(): Place | null {
  return getPlaces("house").filter((p) => p.dimension === currentDimension() && p.details?.["home"] === true).at(-1) ?? null;
}

/** True inside its house, the walls and the roof included. */
export function inMyHouse(p: Pos): boolean {
  const home = myHouse();
  if (!home) return false;
  const size = (k: string): number => Number(home.details?.[k] ?? 0);
  return p.x >= home.x && p.x < home.x + size("width") && p.z >= home.z && p.z < home.z + size("depth") && p.y >= home.y && p.y < home.y + size("height");
}
