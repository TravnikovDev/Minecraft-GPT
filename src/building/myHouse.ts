// Path: src/building/myHouse.ts
// Which house is its main home: the one with the most room inside, once it
// has moved in (building/home). The others are its guest houses.
// Its shelter stays its way down to its mine, with its workshop and its
// stores. From its memory only.

import type { TaskSpec } from "../core/arbiter";
import { hasBeds, kindOfOld } from "./kinds";
import { currentDimension } from "../actions/perception";
import { getPlaces, type Place } from "../managers/persistenceManager";

type Pos = { x: number; y: number; z: number };

/** The house it lives in, in this dimension, or null (it lives in its shelter). */
export function myHouse(): Place | null {
  return getPlaces("house").filter((p) => p.dimension === currentDimension() && p.details?.["home"] === true).at(-1) ?? null;
}

// Only finish() records a house. A reserved plot, a mine entrance or a library doesn't count.
export function firstHouseBuilt(): boolean {
  return getPlaces("house").some(p => {
    if (p.dimension !== "overworld") return false;
    const kind = p.details?.["kind"] ?? kindOfOld(String(p.details?.["description"] ?? ""));
    return p.details?.["home"] === true || hasBeds(String(kind));
  });
}

// The project supplies the same shifts to the main quest and the building routine.
type HouseStep = (goOn: () => boolean) => TaskSpec | null;
let firstStep: HouseStep = () => null;
export const setFirstHouseStep = (step: HouseStep): void => void (firstStep = step);
export const firstHouseStep = (goOn = () => true): TaskSpec | null => firstStep(goOn);

// Set by building/project, which reads its houses' plans
let bedStands: () => boolean = () => false;
export const setBedCheck = (check: () => boolean): void => void (bedStands = check);

/**
 * True while it lives in no house yet and a bed stands in one of its own,
 * built or being built: it's its bed once it has moved in there.
 */
export const bedToMoveTo = (): boolean => myHouse() === null && bedStands();

// Set by building/project too: it knows the one being built as well
let nearThem: (p: Pos, round: number) => boolean = () => false;
export const setNearCheck = (check: (p: Pos, round: number) => boolean): void => void (nearThem = check);

/** True in or by one of its houses (`round`: this near), built or being built. */
export const nearMyHouses = (p: Pos, round: number): boolean => nearThem(p, round);

/** True inside its house, the walls and the roof included. */
export function inMyHouse(p: Pos): boolean {
  const home = myHouse();
  if (!home) return false;
  const size = (k: string): number => Number(home.details?.[k] ?? 0);
  return p.x >= home.x && p.x < home.x + size("width") && p.z >= home.z && p.z < home.z + size("depth") && p.y >= home.y && p.y < home.y + size("height");
}
