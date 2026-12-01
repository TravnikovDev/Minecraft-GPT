// Path: src/commands/CheckChestNearMe.ts
// "Check the chest near me": comes to the owner if need be, looks in the
// chest or barrel they look at, else the one nearest to them (or in all of
// them round there), says what's inside and remembers it. Looking in a chest doesn't make it the
// bot's own (noteChest).

import type { Block } from "prismarine-block";
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import { z } from "zod";
import { bot } from "../core/body";
import { isCommandCancelled } from "../core/commandContext";
import { STORAGE_BLOCKS } from "../core/containers";
import { reply } from "../core/narrator";
import { explain } from "../core/result";
import { describeContents, lookInChest, otherHalf } from "../actions/storage";
import { travelTo } from "../actions/movement";
import type { SightWorld } from "../actions/sight";
import { lastKnownOwnerPosition, ownerEntity, ridingWithOwner } from "../managers/ownerDialog";

export const description = `Comes to the owner, looks in the chest (or barrel) the OWNER looks at, else the one nearest to them, says what's inside
and remembers it. Use this, not checkChest, when the chest is by the owner or the owner points at it.
Examples: "Check the chest near me", "Look in this chest", "What's in the chest next to me?", "Check all the chests near me".`;

export const parameters = z.object({
  all: z.boolean().nullable().describe("true for all the chests near the owner ('these chests', 'the chests near me'); false or null for only one."),
});

// Chests this near to the owner are near them
const NEAR = 10;
const MOST = 8;
// Further from the owner than this it comes to them first: it may not see all the chests by them from there
const COME_WITHIN = 24;

/** The chests and barrels by `at`, the nearest first, a double chest once. */
function chestsBy(at: Vec3, most: number): Block[] {
  const ids = [...STORAGE_BLOCKS].map((n) => bot.registry.blocksByName[n]?.id).filter((id): id is number => id !== undefined);
  const found: Block[] = [];
  const halves = new Set<string>();
  for (const p of bot.findBlocks({ point: at, matching: ids, maxDistance: NEAR, count: 64 })) {
    const block = bot.blockAt(p);
    if (!block || halves.has(`${p.x},${p.y},${p.z}`)) continue;
    const half = otherHalf(block);
    if (half) halves.add(`${half.x},${half.y},${half.z}`);
    found.push(block);
    if (found.length >= most) break;
  }
  return found;
}

// How far off they can be from the chest they look at
const LOOKS = 8;
const EYES = 1.62;
const EYES_SNEAKING = 1.27;
const POSE = 6; // where a player's data says how they stand
const SNEAKING = 5;

/** The chest or barrel they look at: the first thing in the way of their look is one. */
function lookedAt(owner: Entity): Block | null {
  const sneaks = (owner.metadata as unknown[] | undefined)?.[POSE] === SNEAKING;
  const yaw = (owner as { headYaw?: number }).headYaw ?? owner.yaw;
  const way = new Vec3(-Math.sin(yaw) * Math.cos(owner.pitch), Math.sin(owner.pitch), -Math.cos(yaw) * Math.cos(owner.pitch));
  const seen = (bot.world as unknown as SightWorld).raycast(owner.position.offset(0, sneaks ? EYES_SNEAKING : EYES, 0), way, LOOKS);
  return seen && STORAGE_BLOCKS.has(seen.name) ? bot.blockAt(seen.position) : null;
}

const ownerAt = (): Vec3 | null => {
  const p = lastKnownOwnerPosition();
  return p && new Vec3(p.x, p.y, p.z);
};

export async function execute(args: unknown): Promise<void> {
  const parsed = parameters.safeParse(args);
  if (!parsed.success) {
    console.error("Invalid parameters for CheckChestNearMe.", parsed.error);
    return;
  }
  if (ridingWithOwner()) return reply("We're in the boat: ask me again once we're out.");
  // Now: they may look elsewhere by the time it's there
  const seenNow = ownerEntity();
  const pointed = !parsed.data.all && seenNow ? (lookedAt(seenNow)?.position ?? null) : null;
  const at = ownerAt();
  if (!at) return reply("I can't see you and don't know where you are. Tell me your coordinates first (press F3), like: come to 100 64 -200");

  if (bot.entity.position.distanceTo(at) > COME_WITHIN) {
    const came = await travelTo(ownerAt, { range: 3 });
    if (isCommandCancelled()) return;
    if (!came) return reply("I couldn't get to you, so I haven't looked in the chest.");
  }
  // Where they were last seen may be a while ago: not the chests there
  const owner = ownerEntity();
  if (!owner) return reply("I'm where I last knew you to be, but I can't see you, so I haven't looked in any chest. Tell me your coordinates, like: come to 100 64 -200");

  const theirs = parsed.data.all ? null : pointed ? bot.blockAt(pointed) : lookedAt(owner);
  const chests = theirs && STORAGE_BLOCKS.has(theirs.name) ? [theirs] : chestsBy(owner.position, parsed.data.all ? MOST : 1);
  if (chests.length === 0) return reply(`I see no chest or barrel within ${NEAR} blocks of you.`);
  for (const chest of chests) {
    const p = chest.position;
    const what = `${chest.name.replace(/_/g, " ")} at ${p.x}, ${p.y}, ${p.z}`;
    try {
      const contents = await lookInChest(chest, true);
      if (isCommandCancelled()) return;
      reply(`The ${what} has ${describeContents(contents, parsed.data.all ? 5 : 10)}. I'll remember it.`);
    } catch (error) {
      if (isCommandCancelled()) return;
      reply(`I couldn't look in the ${what}: ${explain(error)}.`);
    }
  }
}
