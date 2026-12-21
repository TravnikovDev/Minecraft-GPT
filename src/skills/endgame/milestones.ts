// Path: src/skills/endgame/milestones.ts
// The late game as milestones (Phase 9), after diamonds: tier 4 is the
// Nether (gear, the portal, a fortress, blaze rods, ender pearls), tier 5
// the End (a bow and arrows, eyes of ender, the stronghold, the End portal,
// the dragon). The
// curriculum and the day planner pick them like any other milestone; each
// is checked live and gets itself to the right dimension.

import type { Milestone } from "../milestones";
import { fail, ok, type ActionResult } from "../../core/result";
import { bot } from "../../core/body";
import { isCommandCancelled } from "../../core/commandContext";
import { storedNear, takeItems } from "../../actions/storage";
import { eyesNeeded } from "./geometry";
import { poolToGoTo } from "./lavaPools";
import { portalWaits, somewhereToGo } from "./obsidianTrip";
import { rodsForEyes } from "./blazes";
import { STOP_COLLECTING } from "../../core/limits";
import { eyesReached, myLibrary, tableInLibrary } from "../../building/library";
import { getMemory, getPlaces } from "../../managers/persistenceManager";
import { count, /* dimensionNow, */ endgame, goToDimension, noLavaLately, type Endgame } from "./state";

/**
 * Eyes of ender it still needs in all: none once the End portal is open (or
 * it's been to the End); once the portal room is found, what the frame
 * still needs plus one spare; before that, 12 plus spares for throws that
 * break. (A fixed 16 sent it back to the Nether for rods whenever an eye
 * broke.) Pure over its inputs.
 */
export function eyesWanted(e: Pick<Endgame, "endVisited" | "endPortalOpened" | "endPortal" | "framesFilled"> = endgame()): number {
  if (e.endVisited || e.endPortalOpened) return 0;
  return e.endPortal ? eyesNeeded(e.framesFilled ?? 0, 1) : eyesNeeded();
}

/**
 * The End portal is done once it's open: stepping through is the next
 * milestone's work, which waits for this one. Pure over its input.
 */
export const endPortalDone = (e: Pick<Endgame, "endVisited" | "endPortalOpened"> = endgame()): boolean => Boolean(e.endPortalOpened || e.endVisited);

/** True when it owns the 4 obsidian its enchanting table takes (or the table itself). */
const hasObsidianFor = (): boolean => ownedAll("obsidian") >= 4 || ownedAll("enchanting_table") > 0;

/** How many of `name` it has, carried and in all its chests (as last seen). */
const ownedAll = (name: string): number =>
  count(name) + (getMemory().chests ?? []).reduce((n, c) => n + ((c.contents as Record<string, number> | null)?.[name] ?? 0), 0);

/**
 * Why the eyes of ender wait, or null: a pearl for each eye it still needs
 * (its patrols get them, skills/nightHunt). Pure over its inputs.
 */
export const eyesWait = (pearls: number, eyes: number, wanted: number): string | null =>
  pearls + eyes >= wanted ? null : `I have ${pearls + eyes} of the ${wanted} ender pearls my eyes of ender take; I hunt endermen day and night for the rest`;

// It sets out to find the stronghold once it has this many eyes (pearls
// count: it makes them into eyes then), not all it needs: the frame often
// has a few in already, and the walk shows early how far it is. What its
// throws showed is kept, so a search cut short goes on from there
export const EYES_TO_LOOK = 6;

// Arrows for the end crystals on the pillars (they heal the dragon): eight
// of the ten can be shot from the ground, and not every arrow lands
export const ARROWS_WANTED = 32;
// Made a couple of crafts at a time (4 arrows a craft), so flint or feathers
// found so far become arrows and a try cut short keeps what it made
const ARROWS_A_BATCH = 8;

/**
 * A bow and arrows for the dragon's crystals: nothing to make in the End
 * itself, and nothing more to make once the dragon is dead. Pure.
 */
export const archeryDone = (bows: number, arrows: number, dimension: string, dragonDefeated: boolean): boolean =>
  dragonDefeated || dimension === "the_end" || (bows > 0 && arrows >= ARROWS_WANTED);

/** The next arrow count to make up to. Pure. */
export const nextArrowBatch = (have: number): number => Math.min(ARROWS_WANTED, have + ARROWS_A_BATCH);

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
  for (let have = count("arrow"); have < ARROWS_WANTED; have = count("arrow")) {
    const made = await acquire("arrow", nextArrowBatch(have), liveWorld);
    if (!made.ok) return made;
    if (count("arrow") <= have) return fail("missing_items", `only ${have} of ${ARROWS_WANTED} arrows`);
  }
  return ok();
}

/** Blaze rods still wanted, counting powder and eyes already made (a rod is two powder, an eye one powder). Pure over counts. */
export function rodsWanted(eyes: number, powder: number, wanted: number): number {
  return Math.max(0, Math.ceil((wanted - eyes - powder) / 2));
}

// An eye can be a long way down the route, with its next pearl and powder
// still at home. Let the nearest chest supply any part of the same trip.
async function packEyes(want: number): Promise<void> {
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
    requires: ["nether_portal", "shield"],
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
    done: () => rodsForEyes() >= STOP_COLLECTING.blazeRods,
    // (not its health now: the trip heals at home first, and a plan made
    // while it was hurt left the blazes out for the day)
    waits: () => (!endgame().netherWay?.open ? "my way down to the fortress isn't open yet" : null),
    achieve: async () => (await import("./blazes")).blazeTrip(),
  },
  // Its enchanting table, in a nook near home (skills/enchanting): its
  // bookshelves and the enchanting itself are chores; it never holds up
  // what comes after it
  {
    id: "enchanting_table",
    title: "an enchanting table",
    tier: 4,
    dimension: "any",
    // (after its portal: it built the table out of 4 of the portal's 10
    // obsidian and was back to gathering them)
    requires: ["diamond_armor", "nether_portal"],
    optional: true,
    done: () => tableInLibrary(),
    // (its library is built first, building/library; its obsidian comes from
    // lava by its mine; once its portal stands, from a ruined portal it knows
    // instead (./obsidianTrip))
    waits: () => {
      if (!eyesReached()) return "the eyes of ender milestone comes first";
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
  // Eyes of ender from the pearls its patrols bring (skills/nightHunt:
  // endermen day and night while it's short) and its blaze rods' powder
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
    waits: () => (endgame().stronghold ? null : eyesWait(ownedAll("ender_pearl"), ownedAll("ender_eye"), EYES_TO_LOOK)),
    achieve: async () => {
      const back = await goToDimension("overworld");
      if (!back.ok) return back;
      const s = await import("./stronghold");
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
    done: () => Boolean(endgame().shortcut?.verified),
    achieve: async () => (await import("./shortcut")).buildShortcut(),
  },
  // Further progression stays off until the route has been reviewed.
  // {
  //   id: "nether",
  //   title: "a trip to the Nether",
  //   tier: 4,
  //   dimension: "any",
  //   // Blazes and piglins hit hard: the diamond sword and chestplate first
  //   requires: ["nether_portal", "shield", "diamond_sword", "diamond_chestplate"],
  //   done: () => Boolean(endgame().netherVisited),
  //   achieve: () => goToDimension("the_nether"),
  // },
  // {
  //   id: "ender_pearls",
  //   title: "ender pearls",
  //   tier: 4,
  //   dimension: "any",
  //   requires: ["nether"],
  //   done: () => count("ender_pearl") + count("ender_eye") >= eyesWanted(),
  //   achieve: async () => (await import("./pearls")).getEnderPearls(eyesWanted()),
  // },
  // {
  //   // First of the End's work: made at home, before the long walk to the stronghold
  //   id: "bow_and_arrows",
  //   title: "a bow and arrows",
  //   tier: 5,
  //   dimension: "any",
  //   done: () => archeryDone(owns("bow") ? 1 : 0, count("arrow"), dimensionNow(), Boolean(endgame().dragonDefeated)),
  //   achieve: makeBowAndArrows,
  // },
  // {
  //   id: "end_portal",
  //   title: "the End portal",
  //   tier: 5,
  //   dimension: "any",
  //   requires: ["stronghold"],
  //   done: () => endPortalDone(),
  //   achieve: async () => {
  //     const s = await import("./stronghold");
  //     if (!s.endPortalOpen()) return s.lightEndPortal();
  //     await s.noteEndPortalOpen(); // open already when it got here
  //     return ok();
  //   },
  // },
  // {
  //   id: "the_end",
  //   title: "a trip to the End",
  //   tier: 5,
  //   dimension: "any",
  //   // The dragon and the endermen: full diamond armour first, and the bow for the crystals
  //   requires: ["end_portal", "diamond_armor", "bow_and_arrows"],
  //   done: () => Boolean(endgame().endVisited),
  //   achieve: async () => (await import("./stronghold")).enterEnd(),
  // },
  // {
  //   id: "dragon",
  //   title: "the dragon",
  //   tier: 5,
  //   dimension: "any",
  //   requires: ["the_end"],
  //   done: () => Boolean(endgame().dragonDefeated),
  //   achieve: async () => {
  //     if (dimensionNow() !== "the_end") {
  //       // Back through the stronghold (it died in the End, or went home)
  //       const went = await (await import("./stronghold")).enterEnd();
  //       if (!went.ok) return went;
  //     }
  //     return (await import("./dragon")).fightDragon();
  //   },
  // },
  // {
  //   id: "home_again",
  //   title: "home from the End",
  //   tier: 5,
  //   dimension: "any",
  //   requires: ["dragon"],
  //   // Out through the exit portal (the credits are skipped), home again
  //   done: () => Boolean(endgame().cameHome) || (Boolean(endgame().dragonDefeated) && dimensionNow() !== "the_end"),
  //   achieve: async () => (await import("./dragon")).leaveEnd(),
  // },
];

/** Late-game milestones it may work on at night (in the Nether and the End there's no night; pearls and the bow's string are night hunts). */
// Trips into the Nether: their own clock turns them back (15 minutes there,
// netherTrip.ts), so the task they run in has room for that and the way
export const NETHER_TRIPS = new Set(["nether", "fortress", "blaze_rods", "stronghold_shortcut"]);
export const NETHER_TRIP_MAX_MS = 30 * 60_000;

export const ENDGAME_NIGHT_OK = ["stronghold_shortcut", "nether", "fortress", "blaze_rods", "ender_pearls", "bow_and_arrows", "the_end", "dragon", "home_again"];
