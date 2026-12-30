// Path: src/skills/endgame/milestones.ts
// The late game as milestones (Phase 9), after diamonds: tier 4 is the
// Nether (gear, the portal, a fortress, blaze rods, ender pearls), tier 5
// the End. The curriculum and the day planner pick them like any other milestone; each
// is checked live and gets itself to the right dimension.

import type { Milestone } from "../milestones";
import type { ActionResult } from "../../core/result";
import { bot } from "../../core/body";
import { isCommandCancelled } from "../../core/commandContext";
import { storedNear, takeItems } from "../../actions/storage";
import { enchantedForEnd } from "./dragonPrep";
import { departureEnabled } from "./expedition";
import { eyesNeeded } from "./geometry";
import { poolToGoTo } from "./lavaPools";
import { portalWaits, somewhereToGo } from "./obsidianTrip";
import { rodsForEyes } from "./blazes";
import { KEEP, STOP_COLLECTING } from "../../core/limits";
import { daylight } from "../../core/daylight";
import { chickenPenReady } from "../penned";
import { libraryUnlocked, myLibrary, tableInLibrary } from "../../building/library";
import { getMemory, getPlaces } from "../../managers/persistenceManager";
import { count, dimensionNow, endgame, goToDimension, noLavaLately, type Endgame } from "./state";

/**
 * Eyes of ender it still needs in all: none once the End portal is open (or
 * it's been to the End); once the portal room is found, what the frame
 * still needs; before that, 12 plus spares for throws that
 * break. (A fixed 16 sent it back to the Nether for rods whenever an eye
 * broke.) Pure over its inputs.
 */
export function eyesWanted(e: Pick<Endgame, "endVisited" | "endPortalOpened" | "endPortal" | "framesFilled"> = endgame()): number {
  if (e.endVisited || e.endPortalOpened) return 0;
  return e.endPortal ? eyesNeeded(e.framesFilled ?? 0, 0) : eyesNeeded();
}

/**
 * The End portal is done once it's open: stepping through is the next
 * milestone's work, which waits for this one. Pure over its input.
 */
export const endPortalDone = (e: Pick<Endgame, "endVisited" | "endPortalOpened"> = endgame()): boolean => Boolean(e.endPortalOpened || e.endVisited);

/** True when it owns the 4 obsidian its enchanting table takes (or the table itself). */
const hasObsidianFor = (): boolean => ownedAll("obsidian") >= STOP_COLLECTING.tableObsidian || ownedAll("enchanting_table") > 0;

/** How many of `name` it has, carried and in all its chests (as last seen). */
const ownedAll = (name: string): number =>
  count(name) + (getMemory().chests ?? []).reduce((n, c) => n + ((c.contents as Record<string, number> | null)?.[name] ?? 0), 0);

// Six eyes start the search. A broken eye on the way does not undo
// a bearing, and a downward throw needs no further eyes.
export function canResumeSearch(): boolean {
  const e = endgame();
  if (e.stronghold || e.throws?.some(t => t.down)) return true;
  return !!e.throws?.length && count("ender_eye") > 0;
}

function rodsReady(): boolean {
  const e = endgame();
  if (endPortalDone(e)) return true;
  if (!e.endPortal) return canResumeSearch() || rodsForEyes() >= STOP_COLLECTING.blazeRods;
  // The way home comes first. Filled sockets already count in rodsForEyes.
  return !e.shortcut?.verified || rodsForEyes() * 2 >= eyesNeeded(0, 0);
}

/** Only collect the second load once the portal room has a way home. */
export function forestPearlsNeeded(): number {
  const e = endgame();
  if (!getMemory().milestones?.["blaze_rods"] || endPortalDone(e)) return 0;
  if (e.endPortal ? !e.shortcut?.verified : canResumeSearch()) return 0;
  const target = e.endPortal ? eyesWanted(e) : EYES_TO_LOOK;
  return Math.max(0, target - ownedAll("ender_eye") - ownedAll("ender_pearl"));
}

export const eyesWait = (pearls: number, eyes: number, wanted: number): string | null =>
  pearls + eyes >= wanted ? null : `I have ${pearls + eyes} of the ${wanted} ender pearls my eyes of ender take. I hunt for the rest in a warped forest`;

// It sets out to find the stronghold once it has this many eyes (pearls
// count: it makes them into eyes then), not all it needs: the frame often
// has a few in already, and the walk shows early how far it is. What its
// throws showed is kept, so a search cut short goes on from there
export const EYES_TO_LOOK = 6;

// Arrows for the end crystals on the pillars (they heal the dragon): eight
// of the ten can be shot from the ground, and not every arrow lands
export const ARROWS_WANTED = STOP_COLLECTING.dragon.arrows;

/**
 * A bow and arrows for the dragon's crystals: nothing to make in the End
 * itself, and nothing more to make once the dragon is dead. Pure.
 */
export const archeryDone = (bows: number, arrows: number, dimension: string, dragonDefeated: boolean): boolean =>
  dragonDefeated || dimension === "the_end" || (bows > 0 && arrows >= ARROWS_WANTED);

/** The bow (string from spiders, sticks) and its arrows (flint, sticks, feathers from chickens), made in the overworld. */
export async function makeBowAndArrows(): Promise<ActionResult> {
  const back = await goToDimension("overworld");
  if (!back.ok) return back;
  const { acquire } = await import("../acquire");
  const { liveWorld } = await import("../world");
  if (!owns("bow")) {
    const bow = await acquire("bow", 1, liveWorld);
    if (!bow.ok) return bow;
  }
  return (await import("../arrows")).restockArrows(ARROWS_WANTED, "dragon");
}

/** Blaze rods still wanted, counting powder and eyes already made (a rod is two powder, an eye one powder). Pure over counts. */
export function rodsWanted(eyes: number, powder: number, wanted: number): number {
  return Math.max(0, Math.ceil((wanted - eyes - powder) / 2));
}

// An eye can be a long way down the route, with its next pearl and powder
// still at home. Let the nearest chest supply any part of the same trip.
export async function packEyes(want: number): Promise<void> {
  while (!isCommandCancelled() && bot.inventory.emptySlotCount() > 0) {
    const short = want - count("ender_eye");
    if (short <= 0) return;
    const eyes = Math.min(short, storedNear("ender_eye"));
    const make = Math.min(short - eyes, count("ender_pearl") + storedNear("ender_pearl"));
    const powder = Math.min(Math.max(0, make - count("blaze_powder")), storedNear("blaze_powder"));
    const rods = rodsWanted(0, count("blaze_powder") + powder, make);
    const wanted = [
      { name: "ender_eye", count: eyes },
      { name: "ender_pearl", count: make - count("ender_pearl") },
      { name: "blaze_powder", count: powder },
      { name: "blaze_rod", count: rods - count("blaze_rod") },
    ].filter((item) => item.count > 0);
    if (!wanted.length) return;
    const got = await takeItems(wanted, true, undefined, Infinity);
    if (!got?.taken.size || got.full) return;
  }
}

const acquireOne = async (item: string): Promise<ActionResult> => {
  const { acquire } = await import("../acquire");
  const { liveWorld } = await import("../world");
  return acquire(item, 1, liveWorld);
};

/** Carried anywhere, armour and off-hand included. */
const owns = (name: string): boolean => bot.inventory.slots.some((i) => i?.name === name);

export const ENDGAME_MILESTONES: Milestone[] = [
  {
    id: "chicken_pen",
    title: "a breeding pair of chickens in a pen",
    tier: 4,
    dimension: "overworld",
    requires: ["first_house"],
    // On an existing route help with a shortage at home without interrupting a trip.
    done: () => {
      const e = endgame();
      if (!e.fortress) return chickenPenReady();
      if (!e.netherWay?.open || e.netherDropped || dimensionNow() !== "overworld" || getMemory().milestones?.["blaze_rods"]) return true;
      return chickenPenReady() || rodsReady() || count("arrow") + storedNear("arrow") >= KEEP.trip.minBlazeArrows;
    },
    reached: chickenPenReady,
    waits: () => daylight() ? null : "I lead chickens by daylight",
    achieve: async () => (await import("../pens")).startChickenFlock(),
  },
  // (The shield and the water bucket come right after the iron pickaxe now,
  // in skills/milestones.ts: a player makes them before going deep)
  {
    id: "flint_and_steel",
    title: "flint and steel",
    tier: 4,
    dimension: "any",
    requires: ["iron_tools"],
    // (it waits in its chests till the portal takes it out)
    done: () => owns("flint_and_steel") || storedNear("flint_and_steel") > 0 || Boolean(endgame().overworldPortal),
    achieve: () => acquireOne("flint_and_steel"),
  },
  // The Nether portal near its home (skills/endgame/portalSite), built from
  // the obsidian in its chests; it goes through it only when it's told to
  {
    id: "nether_portal",
    title: "a Nether portal",
    tier: 4,
    dimension: "overworld",
    requires: ["diamond_armor", "diamond_pickaxe", "bucket", "flint_and_steel"],
    done: () => Boolean(endgame().overworldPortal),
    waits: () => portalWaits(),
    achieve: async () => (await import("./portal")).buildNetherPortal(),
  },
  // A Nether fortress, on a trip of its own (./netherTrip): iron armour and a
  // gold helmet, its diamond gear left at home, within NETHER_LEASH of its
  // portal, back when hurt, out of food or after a while
  {
    id: "fortress",
    title: "a Nether fortress",
    tier: 4,
    dimension: "any",
    requires: ["nether_portal", "shield", "chicken_pen"],
    done: () => Boolean(endgame().fortress),
    achieve: async () => (await import("./nether")).findFortress(),
  },
  // Blaze rods from the fortress's spawner, by its way down (./blazes): a
  // trip of its own with its diamond sword and golden food to heal by
  {
    id: "blaze_rods",
    title: "blaze rods",
    tier: 4,
    dimension: "any",
    requires: ["fortress"],
    done: rodsReady,
    // (not its health now: the trip heals at home first, and a plan made
    // while it was hurt left the blazes out for the day)
    waits: () => (!endgame().netherWay?.open ? "my way down to the fortress isn't open yet" : null),
    achieve: async () => (await import("./blazes")).blazeTrip(),
  },
  // Eyes of ender from warped forest pearls and blaze powder.
  {
    id: "ender_eyes",
    title: "eyes of ender",
    tier: 5,
    dimension: "any",
    requires: ["blaze_rods", "diamond_armor"],
    done: () => ownedAll("ender_eye") >= eyesWanted(),
    waits: () => eyesWait(ownedAll("ender_pearl"), ownedAll("ender_eye"), eyesWanted()),
    achieve: async () => {
      const back = await goToDimension("overworld");
      if (!back.ok) return back;
      const want = eyesWanted();
      await packEyes(want);
      return (await import("./pearls")).craftEyes(want);
    },
  },
  // The stronghold: its eyes thrown show the way, and its portal room found
  {
    id: "stronghold",
    title: "the stronghold",
    tier: 5,
    dimension: "any",
    requires: ["blaze_rods", "diamond_armor"],
    done: () => Boolean(endgame().endPortal),
    // (found already: on to its portal room, no eyes needed for that)
    waits: () => (canResumeSearch() ? null : eyesWait(ownedAll("ender_pearl"), ownedAll("ender_eye"), EYES_TO_LOOK)),
    achieve: async () => {
      const back = await goToDimension("overworld");
      if (!back.ok) return back;
      const s = await import("./stronghold");
      // An older journey may already be under the ocean. Finish its
      // passage before using the recorded way back for supplies.
      if (!s.inStrongholdApproach()) {
        const packed = await (await import("./shortcut")).packRoomGate();
        if (!packed.ok) return packed;
      }
      if (!endgame().stronghold) {
        // All its eyes, and its pearls made into more, to throw
        const want = eyesWanted();
        await packEyes(want);
        const more = Math.min(count("ender_pearl"), want - count("ender_eye"));
        if (more > 0) {
          const made = await (await import("./pearls")).craftEyes(count("ender_eye") + more);
          if (!made.ok && count("ender_eye") === 0) return made;
        }
        const located = await s.locateStronghold();
        if (!located.ok) return located;
      }
      return s.findPortalRoom();
    },
  },
  {
    id: "stronghold_shortcut",
    title: "a covered Nether route to the stronghold",
    tier: 5,
    dimension: "overworld",
    requires: ["stronghold", "nether_portal"],
    done: () => {
      const link = endgame().shortcut;
      return Boolean(link?.verified && (!link.way || link.enclosed));
    },
    achieve: async () => (await import("./shortcut")).buildShortcut(),
  },
  {
    id: "open_end_portal",
    title: "removing portal room lava and opening the End portal",
    tier: 5,
    dimension: "any",
    requires: ["stronghold_shortcut", "ender_eyes"],
    done: () => endPortalDone() && Boolean(endgame().portalDry) && !endgame().lightingTrip,
    achieve: async () => (await import("./stronghold")).openPortalAndReturn(),
  },
  {
    id: "dragon_kit",
    title: "gear for the dragon and the crossing in the End",
    tier: 5,
    dimension: "overworld",
    requires: ["open_end_portal", "diamond_armor"],
    done: () => Boolean(endgame().dragonKitChecked),
    achieve: async () => (await import("./dragonPrep")).prepareDragonKit(),
  },
  {
    id: "stronghold_base",
    title: "a recovery room at the stronghold",
    tier: 5,
    dimension: "any",
    requires: ["dragon_kit"],
    waits: () => dimensionNow() !== "overworld" && !endgame().baseTrip ? "I need to start at home" : null,
    done: () => Boolean(endgame().strongholdBase?.ready && !endgame().baseTrip),
    achieve: async () => (await import("./strongholdBase")).establishBase(),
  },
  {
    id: "stronghold_scavenge",
    title: "scavenging the stronghold chests and libraries",
    tier: 5,
    dimension: "any",
    requires: ["shelter", "stronghold_shortcut", "stronghold_base"],
    waits: () => dimensionNow() !== "overworld" && !endgame().scavenging?.trip ? "I need to start at home" : null,
    done: () => Boolean(endgame().scavenging?.done),
    achieve: async () => (await import("./scavenge")).scavengeStronghold(),
  },
  {
    id: "enchanting_table",
    title: "an enchanting table",
    tier: 5,
    requires: ["stronghold_scavenge", "diamond_armor", "nether_portal"],
    done: () => tableInLibrary(),
    // (its library is built first, building/library; its obsidian comes from
    // lava by its mine; once its portal stands, from a ruined portal it knows
    // instead (./obsidianTrip))
    waits: () => {
      if (!libraryUnlocked()) return "the stronghold haul comes first";
      if (!myLibrary()) return "my library for it isn't built yet";
      // (a table set up in the open before only has to be moved)
      if (getPlaces("enchanting").length > 0 || hasObsidianFor()) return null;
      if (somewhereToGo() && endgame().overworldPortal) return "its obsidian comes from the ruined portal I know";
      return !poolToGoTo() && noLavaLately() ? "no lava I can get to safely from my mine for its obsidian" : null;
    },
    achieve: async () => {
      const back = await goToDimension("overworld");
      if (!back.ok) return back;
      return (await import("../enchanting")).setUpNook();
    },
  },
  {
    id: "dragon_enchantments",
    title: "enchanting my armour, bow and sword for the dragon",
    tier: 5,
    requires: ["stronghold_scavenge", "enchanting_table", "dragon_kit"],
    done: () => Boolean(endgame().endVisited) || enchantedForEnd(),
    reached: () => !endgame().endVisited && enchantedForEnd(),
    achieve: async () => (await import("./dragonPrep")).enchantDragonGear(),
  },
  {
    id: "the_end",
    title: "entering the End",
    tier: 5,
    dimension: "any",
    requires: ["open_end_portal", "dragon_kit", "stronghold_base", "stronghold_scavenge", "enchanting_table", "dragon_enchantments"],
    waits: () => {
      if (!departureEnabled()) return "End entry is paused";
      return dimensionNow() !== "overworld" && !endgame().expedition ? "I need to start in the Overworld" : null;
    },
    done: () => Boolean(endgame().endVisited && (dimensionNow() === "the_end" || endgame().dragonDefeated)),
    achieve: async () => (await import("./stronghold")).departForEnd(),
  },
  {
    id: "end_shelter",
    title: "a crossing and shelter on the main End island",
    tier: 5,
    dimension: "any",
    requires: ["the_end"],
    waits: () => dimensionNow() === "the_end" && endgame().endVisited ? null : "I need to land in the End first",
    done: () => Boolean(endgame().endShelter && !endgame().landingPending),
    achieve: async () => (await import("./endLanding")).prepareLanding(),
  },
  {
    id: "dragon",
    title: "defeating the Ender Dragon",
    tier: 5,
    dimension: "any",
    requires: ["end_shelter"],
    waits: () => departureEnabled() && dimensionNow() === "the_end" ? null : "waiting for the expedition",
    done: () => Boolean(endgame().dragonDefeated),
    achieve: async () => (await import("./dragon")).fightDragon(),
  },
  {
    id: "home_again",
    title: "returning to my village from the End",
    tier: 5,
    dimension: "any",
    requires: ["dragon"],
    done: () => Boolean(endgame().cameHome),
    achieve: async () => (await import("./expedition")).finishExpedition(),
  },
];

// Reaching the portal room or digging a new mine branch for enchanting
// experience can take longer than an ordinary milestone.
// Nether trips still have their own turn-around clock inside the task.
export const LONG_TRIPS = new Set(["open_end_portal", "warped_forest", "dragon_kit", "stronghold_base", "stronghold_scavenge", "dragon_enchantments", "the_end", "end_shelter", "dragon", "home_again", "nether", "fortress", "blaze_rods", "stronghold", "stronghold_shortcut"]);
export const LONG_TRIP_MAX_MS = 30 * 60_000;

/** Late-game milestones it may work on at night (in the Nether and the End there's no night; pearls and the bow's string are night hunts). */
export const ENDGAME_NIGHT_OK = ["ender_eyes", "open_end_portal", "warped_forest", "stronghold_scavenge", "stronghold_base", "end_shelter", "stronghold_shortcut", "nether", "fortress", "blaze_rods", "bow_and_arrows", "the_end", "dragon", "home_again"];
