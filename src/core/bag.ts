// Path: src/core/bag.ts
// How full its bag is. Working on with a full one leaves what it finds lying
// there, so it's emptied while there's still room for a few more things.

import { bot } from "./body";
import { KEEP } from "./limits";

const SLOTS = 36;

/** How many of its bag's slots are in use. */
export const slotsInUse = (): number => SLOTS - bot.inventory.emptySlotCount();

/** True when it's time to empty its bag. */
export const bagNearlyFull = (): boolean => slotsInUse() >= KEEP.fullBag;
