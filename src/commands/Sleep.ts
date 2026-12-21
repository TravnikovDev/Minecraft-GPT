// Path: src/commands/Sleep.ts

import { z } from "zod";
import { catalog } from "../core/catalog";
import type { Block } from "prismarine-block";
import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { reportOnce } from "../core/narrator";
import { giveWay } from "../core/arbiter";
import { daylight } from "../core/daylight";
import { lookAt, sleepIn, useBlock, wakeUp, withinReach } from "../core/primitives";
import { rareNear } from "../core/chunks";
import { setSheltered } from "../core/sheltered";
import { holdPosition } from "../managers/stuckWatch";
import { describeFailure, wasStopped } from "../core/result";
import { goToKnown } from "../actions/goToKnown";
import { goToPosition } from "../actions/movement";
import { findNearestBed, placeItemNear } from "../actions/placement";
import { loadBed, saveBed } from "../core/session";
import { isCommandCancelled } from "../core/commandContext";
import { tellOwner } from "../managers/ownerDialog";

export const description = `Goes to bed and sleeps (sleeping skips the night and sets the bot's spawn point).
It stays in bed until morning, or until it's told to do something else.
The bot remembers its own bed and goes back to it; with no bed of its own it uses the nearest one, or places one
from its inventory. Use this for anything about beds and sleeping. Example: "Go to sleep", "Go to your bed",
"Sleep in your bed", "Place your bed and sleep", "Set your spawn point", "This is your bed now".`;

export const parameters = z.object({
  newBed: z
    .boolean()
    .nullable()
    .describe(
      "True when the owner points the bot to a new bed (\"use this bed\", \"this is your bed now\", \"set your bed here\"): the nearest bed becomes its own. Null otherwise."
    ),
});

/** Keeps the game day it slept (curriculum: it sleeps at least every second day, before phantoms come). */
async function noteRested(): Promise<void> {
  const { gameDay } = await import("../planner/diary");
  const { updateMemory } = await import("../managers/persistenceManager");
  await updateMemory({ restedDay: gameDay() });
}

/** Turns mineflayer's sleep errors into something friendly. */
function whyNoSleep(message: string): string {
  if (/night|thunderstorm|day/i.test(message)) return "I can only sleep at night or during a thunderstorm.";
  if (/monster/i.test(message)) return "There are monsters nearby, so I can't sleep.";
  if (/occupied/i.test(message)) return "Someone is already in that bed.";
  if (/far/i.test(message)) return "I couldn't get close enough to the bed.";
  // (mineflayer's words for a click the server didn't answer with sleep)
  if (/not sleeping/i.test(message)) return "The bed didn't let me sleep just now.";
  return `I couldn't sleep: ${message}`;
}

// What the server answers when a bed is used (translation keys), and what the
// bot should tell the owner. "Respawn point set" only comes when the spawn
// point changes; "only at night" comes after the spawn point was set, so it
// also means the bed is the spawn point (maybe already).
const BED_REPLIES: Record<string, (where: string) => string> = {
  "block.minecraft.set_spawn": (w) => `It's daytime, so I can't sleep yet, but my spawn point is now my bed (${w}).`,
  "block.minecraft.bed.no_sleep": (w) => `It's daytime, so I can't sleep yet. My spawn point is my bed (${w}).`,
  "block.minecraft.bed.too_far_away": (w) => `I'm too far from my bed (${w}) to use it.`,
  "block.minecraft.bed.obstructed": (w) => `My bed (${w}) is blocked, so I can't use it.`,
  "block.minecraft.bed.occupied": (w) => `Someone is in my bed (${w}).`,
  "block.minecraft.bed.not_safe": () => "There are monsters nearby, so I can't use the bed.",
};

/**
 * Uses the bed by day (mineflayer's sleep refuses without touching it) and
 * reports what the server said, so the bot never claims a spawn point it
 * didn't get.
 */
export async function useBedByDay(bed: Block, where: string): Promise<{ text: string; spawnSet: boolean }> {
  const replies: string[] = [];
  const onMessage = (msg: { translate?: string }): void => {
    if (msg.translate && msg.translate in BED_REPLIES) replies.push(msg.translate);
  };
  bot.on("message", onMessage);
  try {
    await lookAt(bed.position.offset(0.5, 0.5, 0.5));
    const used = await useBlock(bed);
    if (!used.ok) console.log(`Using the bed failed: ${describeFailure(used)}`);
    await new Promise((r) => setTimeout(r, 1500));
  } finally {
    bot.off("message", onMessage);
  }
  console.log(`Bed replies from the server: ${replies.join(", ") || "none"}`);
  // "Respawn point set" wins over the night notice that comes with it
  const key = replies.includes("block.minecraft.set_spawn") ? "block.minecraft.set_spawn" : replies[0];
  return {
    text: key ? BED_REPLIES[key]!(where) : `I tried my bed (${where}), but the server didn't answer, so my spawn point may not be set.`,
    // The server sets the spawn point before it says "only at night"
    spawnSet: key === "block.minecraft.set_spawn" || key === "block.minecraft.bed.no_sleep",
  };
}

/** Remembers this bed as the bot's own (its spawn point). */
async function rememberBed(bed: Block): Promise<void> {
  const p = bed.position;
  await saveBed({ x: p.x, y: p.y, z: p.z, dimension: bot.game.dimension, at: Date.now() });
}

const isBed = (block: Block | null): block is Block => Boolean(block && catalog().isBed(block.name));

/**
 * The bot's own bed: walks back to it if it's far. Returns the bed, null when
 * it has none, "gone" when the bed is no longer there (forgotten), or
 * "unreachable" when it couldn't get there (it has said so).
 */
async function ownBed(): Promise<Block | null | "gone" | "unreachable"> {
  const saved = loadBed();
  if (!saved || saved.dimension !== bot.game.dimension) return null;
  const here = bot.blockAt(new Vec3(saved.x, saved.y, saved.z));
  if (here && !isBed(here)) {
    await saveBed(null);
    return "gone";
  }
  const at = new Vec3(saved.x, saved.y, saved.z);
  const under = (await import("../skills/mine")).downInMyMine(bot.entity.position);
  if (!here || under || bot.entity.position.distanceTo(at) > 24) {
    tellOwner(`Heading to my bed at ${saved.x}, ${saved.y}, ${saved.z}.`);
    // Up its mine's stairs, over the ground and in by the door
    const { goHome } = await import("../building/home");
    const { inMyHouse } = await import("../building/myHouse");
    const went = inMyHouse(at) ? await goHome() : await goToKnown(at, true);
    if (isCommandCancelled()) return null;
    if (!went.ok && !bot.blockAt(at)) {
      tellOwner(`I can't get to my bed: ${describeFailure(went)}.`);
      return "unreachable";
    }
  }
  const bed = bot.blockAt(at);
  if (isBed(bed)) return bed;
  // (not loaded isn't gone)
  if (!bed) return "unreachable";
  await saveBed(null);
  return "gone";
}

/** Leave as soon as the server confirms sleep, before a solo night can skip. */
export async function restBeforeHunt(): Promise<void> {
  const own = await ownBed();
  if (isCommandCancelled() || daylight()) return;
  const bed = own && typeof own !== "string" ? own : findNearestBed(24);
  if (!bed || (!withinReach(bed.position) && !(await goToPosition(bed.position.x, bed.position.y, bed.position.z, 2)))) {
    console.log("Pearl hunt: couldn't reach a bed for a short rest.");
    return;
  }
  if (isCommandCancelled() || daylight()) return;
  const down = await sleepIn(bed);
  if (!down.ok && !bot.isSleeping) {
    console.log(`Pearl hunt: no rest (${describeFailure(down)}).`);
    return;
  }
  const up = await wakeUp();
  if (!up.ok) {
    console.log(`Pearl hunt: couldn't get up (${describeFailure(up)}).`);
    return;
  }
  await noteRested();
  console.log("Pearl hunt: rested briefly and got up.");
}

/** The order: to bed, and in it until morning. */
export async function execute(args: any = {}): Promise<void> {
  if (bot.isSleeping) bot.chat("I'm already in bed.");
  const bed = bot.isSleeping ? findNearestBed(3) : await goToBed(args);
  if (bed && !isCommandCancelled()) await stayInBed(bed);
}

const TRY_EVERY_MS = 10_000;

/**
 * In bed until morning. Not asleep yet (it's too early, monsters are near)
 * or woken, it tries again every few seconds. Any new order ends it.
 */
async function stayInBed(bed: Block): Promise<void> {
  giveWay();
  await inBedTillMorning(bed);
}

/** For its own early nights: to its bed, and in it until morning. */
export async function sleepTillMorning(): Promise<void> {
  const bed = await goToBed({ newBed: false });
  if (bed && !isCommandCancelled()) await inBedTillMorning(bed);
}

async function inBedTillMorning(bed: Block): Promise<void> {
  const { inMyHouse } = await import("../building/myHouse");
  const { areaOf } = await import("../actions/goToKnown");
  const inside = inMyHouse(bed.position) || (await areaOf(bed.position)) === "shelter";
  if (isCommandCancelled()) return;
  // Shut in: the reflexes leave what's outside alone
  if (inside) setSheltered(true);
  try {
    let tried = Date.now();
    while ((bot.isSleeping || !daylight()) && !isCommandCancelled()) {
      holdPosition();
      if (!bot.isSleeping && Date.now() - tried >= TRY_EVERY_MS) {
        tried = Date.now();
        if (!isBed(bot.blockAt(bed.position))) return;
        const there = withinReach(bed.position) || (await goToPosition(bed.position.x, bed.position.y, bed.position.z, 2));
        if (there && !isCommandCancelled() && (await sleepIn(bed)).ok) {
          console.log("Sleep: in bed.");
          await noteRested();
        }
        tried = Date.now();
      }
      await new Promise((r) => setTimeout(r, 1_000));
    }
  } finally {
    if (inside) setSheltered(false);
  }
}

/** Goes to its bed (or puts one down) and lies down in it; the bed, or null when there's none or it couldn't get there. */
export async function goToBed(args: any = {}): Promise<Block | null> {
  if (bot.isSleeping) return findNearestBed(3);
  const parsed = parameters.safeParse(args);
  const newBed = parsed.success && parsed.data.newBed === true;

  // Its own bed first; the nearest bed only without one (or when told to)
  let bed: Block | null = null;
  if (!newBed) {
    const own = await ownBed();
    if (isCommandCancelled() || own === "unreachable") return null;
    if (own === "gone") tellOwner("My bed is gone, so I'll find another one.");
    else bed = own;
  }
  bed ??= findNearestBed(24);
  if (!bed) {
    const bedItem = bot.inventory.items().find((i) => catalog().isBed(i.name));
    if (!bedItem) {
      bot.chat("I don't have a bed. Say \"make me a bed\" and I'll craft one.");
      return null;
    }
    tellOwner("Putting my bed down.");
    bed = await placeItemNear(bedItem.name);
    if (!bed) {
      bot.chat("I couldn't find a flat, free spot for my bed.");
      return null;
    }
  }
  if (isCommandCancelled()) return null;
  await sleepAt(bed);
  return bed;
}

// How far off another bed may be, when its own is taken
const OTHER_BED = 32;

/** The nearest bed with nobody in it, but `taken` (either half of it), or null. */
function freeBedNear(taken: Block): Block | null {
  const states = new Set<number>();
  for (const b of bot.registry.blocksArray) if (catalog().isBed(b.name)) for (let s = b.minStateId ?? b.defaultState; s <= (b.maxStateId ?? b.defaultState); s++) states.add(s);
  const me = bot.entity.position;
  return (
    rareNear(me, OTHER_BED, states)
      .filter((p) => p.distanceTo(taken.position) > 1.5)
      .map((p) => bot.blockAt(p))
      .filter((b): b is Block => b !== null && b.getProperties()["occupied"] === false)
      .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me))[0] ?? null
  );
}

/** Goes to this bed and sleeps in it (by day: makes it its spawn point), and remembers it as its own. */
export async function sleepAt(bed: Block, otherBed = false): Promise<void> {
  // (its own scaffolding in a doorway on the way: down first, then once more)
  const there = async (): Promise<boolean> => goToPosition(bed.position.x, bed.position.y, bed.position.z, 2);
  const doorways = async (): Promise<boolean> => !isCommandCancelled() && (await (await import("../actions/scaffolding")).clearDoorways(bed.position)) > 0;
  if (!(await there()) && !((await doorways()) && (await there()))) {
    bot.chat(`I can't find a way to the bed at ${bed.position.x}, ${bed.position.y}, ${bed.position.z} without breaking anything.`);
    return;
  }
  if (isCommandCancelled()) return;

  const where = `${bed.position.x}, ${bed.position.y}, ${bed.position.z}`;
  let slept = await sleepIn(bed);
  // Taken (villagers take any bed they find, and a touch doesn't wake one):
  // the nearest free bed instead, once
  if (!slept.ok && /occupied/i.test(slept.detail) && !otherBed) {
    const free = freeBedNear(bed);
    if (free) {
      console.log(`Sleep: my bed at ${bed.position} is taken; sleeping in the free one at ${free.position}.`);
      return sleepAt(free, true);
    }
  }
  if (slept.ok) {
    await noteRested();
    await rememberBed(bed);
    bot.chat("Good night! I'll wake up in the morning.");
  } else {
    if (wasStopped(slept)) return;
    const message = slept.detail;
    // mineflayer refuses daytime sleep without touching the bed, so the spawn
    // point is never set. Using the bed by day still sets it on the server.
    if (/not night/i.test(message)) {
      const result = await useBedByDay(bed, where);
      if (result.spawnSet) await rememberBed(bed);
      bot.chat(result.text);
      return;
    }
    // The night skipped as it lay down again: it's morning, nothing to say
    if (/not sleeping/i.test(message) && daylight()) return console.log("Sleep: it's morning already.");
    // The night routine tries the bed every few seconds: the same "can't
    // sleep" is said once, not every 30 seconds all night
    reportOnce("no sleep", `${whyNoSleep(message)} My bed is at ${where}.`);
  }
}
