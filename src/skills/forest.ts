// Path: src/skills/forest.ts
// No tree near it: with the trees round its home cut, the next are a long
// way off, further than it sees. First what's in the land in view, then where
// it last found some, then out round its home in a wide ring, looking over
// the land at every stop. Where it finds them is remembered.

import type { Block } from "prismarine-block";
import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { breathe, findStates, statesOf } from "../core/chunks";
import { isCommandCancelled } from "../core/commandContext";
import { workingTime } from "../core/daylight";
import { overGround } from "../core/overGround";
import { wasStopped, type ActionResult } from "../core/result";
import { longTripsWait } from "../actions/goToKnown";
import { travelToResult } from "../actions/movement";
import { getMemory, updateMemory } from "../managers/persistenceManager";
import { shelter } from "./capabilities";
import { stopsRound } from "./oreSpots";
import { dimensionNow } from "./endgame/state";
import { groundAt } from "./explore";

type Spot = { x: number; z: number };

const RING = 96;
// How far it looks (chunks: as far as they're loaded), and from what height up
const SEE_CHUNKS = 10;
const LOWEST = 48;
const SEE_UP = 96;
// The land is weighed up in squares this wide: the logs there for the walk
const AREA = 32;
const AREA_COST = 24;
// Fewer logs than this aren't worth a walk
const WORTH_A_WALK = 15;
// How many of a square's logs are looked at for a tree to cut
const LOOKS = 12;
// Walks that fail
const FAILS = 3;

const areaOf = (p: Spot): string => `${Math.floor(p.x / AREA)},${Math.floor(p.z / AREA)}`;

/** The squares of land with enough logs, the most of them for the walk first. Pure. */
export function areasWorthIt<T extends Spot>(logs: T[], from: Spot): T[][] {
  const areas = new Map<string, T[]>();
  for (const p of logs) areas.set(areaOf(p), [...(areas.get(areaOf(p)) ?? []), p]);
  const worth = (area: T[]): number => area.length / (Math.hypot(area[0]!.x - from.x, area[0]!.z - from.z) + AREA_COST);
  return [...areas.values()].filter((a) => a.length >= WORTH_A_WALK).sort((a, b) => worth(b) - worth(a));
}

/**
 * Looks for trees further off. Each call goes on from the last one: "there"
 * once it stands by some it hasn't been to, "none" with nowhere left to look
 * (or no more walking now), null when it isn't to set off at all (no home
 * yet, hurt, hungry, or attacked that night). `names`: the logs it wants;
 * `mayCut`: a log of a tree it may cut.
 */
export function treeSearch(names: string[], mayCut: (log: Block) => boolean): () => Promise<"there" | "none" | null> {
  const been = new Set<string>();
  let stops: Spot[] | null = null;
  let fails = 0;
  const fit = (): boolean => !isCommandCancelled() && bot.entity !== undefined && workingTime() && !longTripsWait();
  const go = (to: Spot): Promise<ActionResult> => overGround(() => travelToResult(() => ({ x: to.x, y: null, z: to.z }), { range: 8 }));

  const inView = async (): Promise<Vec3 | null> => {
    const me = bot.entity.position.floored();
    const logs = (await findStates(me, SEE_CHUNKS, statesOf(names), fit, LOWEST, me.y + SEE_UP)) ?? [];
    for (const area of areasWorthIt(logs.map((l) => l.at).filter((p) => !been.has(areaOf(p))), me)) {
      for (let i = 0; i < area.length; i += Math.ceil(area.length / LOOKS)) {
        if (!fit()) return null;
        const log = bot.blockAt(area[i]!);
        if (log && mayCut(log)) return area[i]!;
        await breathe();
      }
    }
    return null;
  };

  return async () => {
    const home = shelter();
    if (!home || dimensionNow() !== "overworld" || !fit()) return null;
    const last = getMemory().forest;
    stops ??= [...(last ? [last] : []), ...stopsRound(home, RING, bot.entity.position)];
    while (fit() && fails < FAILS) {
      const tree = await inView();
      if (tree) {
        been.add(areaOf(tree));
        console.log(`Trees: some at ${tree}, ${Math.round(tree.distanceTo(bot.entity.position))} blocks off.`);
        const there = await go(tree);
        if (there.ok) {
          await updateMemory({ forest: { x: tree.x, z: tree.z } });
          return "there";
        }
        if (wasStopped(there)) return "none";
        fails++;
        continue;
      }
      let stop = stops.shift();
      while (stop && groundAt(stop.x, stop.z) === "water") stop = stops.shift();
      if (!stop || !fit()) break;
      console.log(`Trees: none in view; on to ${stop.x}, ${stop.z}.`);
      const walked = await go(stop);
      if (wasStopped(walked)) return "none";
      if (!walked.ok) fails++;
    }
    return "none";
  };
}
