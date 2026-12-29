// Path: src/managers/sleepWithOwner.ts
// The night is only skipped with everyone in bed: when the owner goes to
// bed, the bot goes too, ahead of what it's doing, and goes on with that in
// the morning, or once they get up again.
// - In sight, it sees them lie in bed.
// - Out of sight, it goes by what the server tells everyone there each time
//   someone lies down or gets up ("1/2 players sleeping"). That doesn't say
//   who: it counts only with nobody else online.

import { Vec3 } from "vec3";
import { bot, onConnectionEnd } from "../core/body";
import { Bucket, cancelRunning, currentTask, pendingTasks, propose, type TaskSpec } from "../core/arbiter";
import { catalog } from "../core/catalog";
import { daylight } from "../core/daylight";
import { reportOnce } from "../core/narrator";
import { loadBed } from "../core/session";
import { findNearestBed } from "../actions/placement";
import { currentDimension } from "../actions/perception";
import { goesOnLater } from "./actionManager";
import { isOwner } from "./chatGateway";
import { ownerEntity } from "./ownerDialog";

const NAME = "going to sleep, as you are";
// They really go to sleep, they don't just try the bed
const IN_BED_MS = 3_000;
// Up for this long, they're up (not just turning over)
const UP_MS = 5_000;
// It couldn't get to bed: the next try
const AGAIN_MS = 60_000;
const MAX_MS = 30 * 60_000;
// Further from its bed than this, it wouldn't get there in time (the owner
// going to bed is no night of its own: how near it keeps those to home
// doesn't count here)
const TOO_FAR = 400;
const SLEEPING = 2; // the pose
const EVENING = 12_000;

/** How many of `said` (the sleepers the server counted) are others than the bot. Pure. */
export const othersAsleep = (said: number, botAsleep: boolean): number => Math.max(0, said - (botAsleep ? 1 : 0));

// How many the server last said are asleep, the bot too when it is
let said = 0;
let inBedSince: number | null = null;
let lastInBed = 0;
let nextAt = 0;
let cancelling = false;

/** True when the owner lies in bed, false when not, null when it can't tell. */
function ownerInBed(): boolean | null {
  const owner = ownerEntity();
  if (owner) {
    const pose = bot.registry.entitiesByName["player"]?.metadataKeys?.indexOf("pose") ?? -1;
    return pose >= 0 && (owner.metadata as unknown[])[pose] === SLEEPING;
  }
  const others = Object.keys(bot.players).filter((name) => name !== bot.username);
  if (!others.some(isOwner)) return false;
  return others.length === 1 ? othersAsleep(said, bot.isSleeping) > 0 : null;
}

const hasBed = (): boolean => loadBed() !== null || findNearestBed(24) !== null || bot.inventory.items().some((i) => catalog().isBed(i.name));

function sleepTask(): TaskSpec {
  // An order that wouldn't be done again later (giving things, getting its
  // things back after a death) is finished first
  const now = currentTask();
  return {
    name: NAME,
    bucket: Bucket.Owner,
    interrupts: now === null || now.bucket !== Bucket.Owner || goesOnLater(now.name),
    maxMs: MAX_MS,
    run: async () => {
      // (it may have waited)
      if (!ownerInBed() || bot.isSleeping) return;
      reportOnce("to bed with you", "You're going to bed, so I am too.");
      const { sleepTillMorning } = await import("../commands/Sleep");
      await sleepTillMorning();
    },
  };
}

/** Called every second: to bed once the owner is, and up again when they get up before the morning. */
export async function sleepWithOwner(): Promise<void> {
  if (!bot.entity || !(bot.health > 0)) return;
  if ((bot.time?.timeOfDay ?? 0) < EVENING) said = 0; // the night is over, whatever was said in it
  const now = Date.now();
  const inBed = ownerInBed();
  const onIt = currentTask()?.name === NAME;
  if (inBed) {
    lastInBed = now;
    inBedSince ??= now;
    if (now - inBedSince < IN_BED_MS || now < nextAt || onIt || bot.isSleeping) return;
    if (currentDimension() !== "overworld" || pendingTasks().some((t) => t.name === NAME)) return;
    const { buildingFirst, inAShift } = await import("../building/project");
    if (buildingFirst() || inAShift()) return;
    nextAt = now + AGAIN_MS;
    if (!hasBed()) return void reportOnce("sleep with you", "You're in bed, but I have no bed, so the night won't be skipped.");
    const bed = loadBed();
    const far = bed && bed.dimension === bot.game.dimension ? Math.round(bot.entity.position.distanceTo(new Vec3(bed.x, bed.y, bed.z))) : 0;
    if (far > TOO_FAR) return void reportOnce("sleep with you", `You're in bed, but I'm ${far} blocks from mine: too far to get there tonight.`);
    propose(sleepTask(), { front: true });
    return;
  }
  if (inBed === null) return;
  inBedSince = null;
  // Up again, with the night still on: on with what it was doing
  if (onIt && !daylight() && !cancelling && now - lastInBed > UP_MS) {
    cancelling = true;
    nextAt = 0;
    try {
      await cancelRunning("the owner got up", false);
    } finally {
      cancelling = false;
    }
  }
}

/** Listens to what the server says about who's asleep, on this connection. */
export function registerSleepWithOwner(): void {
  said = 0;
  inBedSince = null;
  lastInBed = nextAt = 0;
  const current = bot;
  const heard = (msg: { translate?: string; with?: unknown[] }): void => {
    if (msg.translate === "sleep.players_sleeping") said = Number(String(msg.with?.[0] ?? 0)) || 0;
    // (as many as it takes are asleep: them and the bot)
    else if (msg.translate === "sleep.skipping_night") said = 2;
  };
  current.on("actionBar", heard as never);
  onConnectionEnd(current, () => current.off("actionBar", heard as never));
}
