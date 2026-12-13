// Path: src/skills/penned.ts
// Which columns its animal pens take (skills/pens): hunting and ground work
// keep off them without loading the rest.

import { getPlaces } from "../managers/persistenceManager";

// Inside 7 by 7; the fence on the ring round that
export const PEN_HALF = 3;
export const PEN_RING = PEN_HALF + 1;

/** True for a column of a pen's inside (or with `reach`, its fence too). Pure. */
export const inPen = (pen: { x: number; z: number }, p: { x: number; z: number }, reach = PEN_HALF): boolean =>
  Math.max(Math.abs(Math.floor(p.x) - pen.x), Math.abs(Math.floor(p.z) - pen.z)) <= reach;

/** True for an animal standing in one of its pens: never hunted. */
export const penned = (e: { position: { x: number; z: number } }): boolean =>
  getPlaces("pen").some((pen) => pen.dimension === "overworld" && inPen(pen, e.position));
