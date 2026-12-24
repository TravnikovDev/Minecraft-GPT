// Path: src/actions/tripInventory.ts
// A carried slot is more expensive than a chest slot. Keep the fullest
// stacks, and never throw away useful spares to enforce a packing choice.
import type { Item } from "prismarine-item";
import { Vec3 } from "vec3";
import { Bucket, currentTask } from "../core/arbiter";
import { bot } from "../core/body";
import { catalog } from "../core/catalog";
import { isCommandCancelled } from "../core/commandContext";
import { bowQuality, isPlain } from "../core/commonTools";
import { depositInto, STORAGE_BLOCKS } from "../core/containers";
import { daylight } from "../core/daylight";
import { KEEP } from "../core/limits";
import { isProtected } from "../core/movements";
import { breakBlock, knownBlock, mergeStacks, turnTo } from "../core/primitives";
import { isAnyReflexActive } from "../core/reflexes";
import { gathering, neverThrown } from "../core/stockLimits";
import { getMemory } from "../managers/persistenceManager";
import { collecting } from "../skills/acquire";
import { wornArmor } from "./armor";

const limits = KEEP.trip;
const afterDiamond = (): boolean => getMemory().milestones?.["diamond_armor"] !== undefined ||
  wornArmor().filter((piece) => /^(diamond|netherite)_/.test(piece)).length === 4;
const wanted = (name: string): boolean => gathering.has(name) || collecting.getStore() === name;
export const trash = (name: string): boolean => limits.afterDiamond.includes(name) && !wanted(name) && afterDiamond();
const wood = (name: string) => catalog().isLog(name) ? "logs" : catalog().isPlanks(name) ? "planks" : name === "stick" ? "sticks" : null;

function onTrip(): boolean {
  const task = currentTask();
  return !!task && (task.name.startsWith("milestone: ") || task.name.startsWith("my trip "));
}

function gatheringNow(): boolean {
  return gathering.size > 0 || !!collecting.getStore() || !!currentTask()?.name.startsWith("my trip for ");
}

/** Don't walk back for the same rubble. A partial stack can still take a drop. */
export function leaveDrop(name: string): boolean {
  const task = currentTask();
  if ((task && task.bucket <= Bucket.Owner) || wanted(name)) return false;
  if (trash(name)) return true;
  const trip = onTrip();
  const gatheringItems = gatheringNow();
  if ((trip || gatheringItems) && limits.leaveAtHome.includes(name)) return true;
  const slots = limits.stoneSlots[name];
  const group = trip && !gatheringItems ? wood(name) : null;
  if (!slots && !group && name !== "bow") return false;
  const stacks = bot.inventory.items().filter((i) => group ? wood(i.name) === group : i.name === name);
  // Walking over rubble can start an extra stack. Leave loose drops alone
  // even while that extra stack still has room.
  if (slots && stacks.length > slots) return true;
  if (name === "bow") return stacks.length >= limits.bows && stacks.some((i) => (i.maxDurability ?? 0) - i.durabilityUsed >= KEEP.patrolSwordUses);
  return stacks.length >= (slots ?? limits.woodSlots) && !stacks.some((i) => i.name === name && i.count < i.stackSize);
}

function discardable(): Item[] {
  const used = new Map<string, number>();
  return bot.inventory.items().sort((a, b) => b.count - a.count).filter((item) => {
    const name = item.name;
    if (wanted(name) || neverThrown(name) || !isPlain(item) || (item.nbt && name !== "stone_sword")) return false;
    if (trash(name)) return true;
    if (!limits.stoneSlots[name]) return false;
    const n = (used.get(name) ?? 0) + 1;
    used.set(name, n);
    return n > limits.stoneSlots[name];
  });
}

const busy = (): boolean => !!bot.currentWindow || isCommandCancelled() || isAnyReflexActive() || !!bot.vehicle;
let retryAt = 0;

// At a dead end the server hands a stack thrown against the wall straight
// back. A head-high opening will do even when the floor rises by a block.
async function faceTunnelOpening(): Promise<boolean> {
  const head = bot.entity.position.floored().offset(0, 1, 0);
  const ways = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];
  const air = (p: Vec3) => /^(air|cave_air)$/.test(knownBlock(p)?.name ?? "");
  const stone = (p: Vec3) => !isProtected(p) && /^(stone|deepslate)$/.test(knownBlock(p)?.name ?? "");
  const routes = ways.map((d) => [head.plus(d), head.plus(d.scaled(2))]);
  // Use an existing opening first. Only excavate plain, dry rock inside
  // the stronghold approach. Leave the floor and the masonry intact.
  let route = routes.find((r) => r.every(air));
  if (!route && bot.entity.onGround && bot.inventory.items().some((i) => i.name.endsWith("_pickaxe"))) {
    route = routes.find((r) => r.every((p) => stone(p) && stone(p.offset(0, 1, 0)) &&
      ways.every((d) => air(p.plus(d)) || stone(p.plus(d)))));
    if (!route) return false;
    for (const p of route) {
      if (busy() || !stone(p) || !(await breakBlock(p)).ok) return false;
    }
    // Give the two drops time to join the stacks about to go out.
    await bot.waitForTicks(12);
  }
  if (!route || busy() || !route.every(air) || !bot.entity.position.floored().offset(0, 1, 0).equals(head)) return false;
  await turnTo(route[1]!.offset(0.5, 0.65, 0.5));
  return true;
}

/** Run inside the current job, before a craft or between tunnel steps. */
export async function trimBag(next?: Vec3, force = false, where: "here" | "home" | "tunnel" = "here"): Promise<void> {
  if (busy() || (currentTask()?.bucket ?? Bucket.Idle) <= Bucket.Owner || (!force && Date.now() < retryAt)) return;
  const extra = discardable();
  if (!extra.length) return;
  retryAt = Date.now() + 10_000;
  if (extra.some((i) => limits.stoneSlots[i.name] && i.count < i.stackSize)) await mergeStacks();
  // The server hands back anything tossed along the working tunnel.
  // Mine unloading uses floor chests and a finished sleeve instead.
  const { miningTrip, downInMyMine } = await import("../skills/mine");
  if (busy() || !bot.entity || miningTrip() || downInMyMine(bot.entity.position)) return;
  // Walking to the bed or chests picks up anything dropped in the room.
  if (where === "home") {
    if (!daylight() || !discardable().length) return;
    const { atTossSpot } = await import("../skills/chestCare");
    await atTossSpot((entrance) => dropExtra(entrance, false));
    return;
  }
  await dropExtra(next, where === "tunnel");
}

async function dropExtra(next: Vec3 | undefined, tunnel: boolean): Promise<void> {
  if (busy()) return;
  const { faceOpenSpace } = await import("./surplus");
  const { tossing } = await import("./pickup");
  if (!tunnel || !(await faceTunnelOpening())) await faceOpenSpace(next);
  const dropped: string[] = [];
  // Every server sync replaces the slot objects. Bound the work even if
  // water pushes a thrown stack straight back.
  const attempts = discardable().length;
  for (let n = 0; n < attempts && !busy(); n++) {
    const item = discardable()[0];
    if (!item) break;
    const result = await tossing(item, item.count, { wholeSlot: true });
    if (!result.ok) {
      console.log(`Bag: couldn't discard ${item.name} (${result.detail ?? result.reason}).`);
      break;
    }
    dropped.push(`${result.value} ${item.name}`);
  }
  if (dropped.length) console.log(`Bag: discarded ${dropped.join(", ")}. ${bot.inventory.emptySlotCount()} free slots.`);
}

function toStore(items: Item[]): Item[] {
  const groups = new Map<string, Item[]>();
  const spare: Item[] = [];
  for (const i of items) {
    if (wanted(i.name)) continue;
    if (limits.leaveAtHome.includes(i.name)) spare.push(i);
    const group = i.name === "bow" ? "bow" : gatheringNow() ? null : wood(i.name);
    if (!group) continue;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(i);
  }
  for (const [group, stacks] of groups) {
    const bow = group === "bow";
    stacks.sort((a, b) => bow ? bowQuality(b) - bowQuality(a) : b.count - a.count);
    spare.push(...stacks.slice(bow ? limits.bows : limits.woodSlots));
  }
  return spare;
}

/** Use only its own storage. Down a long tunnel a spare chest can stay in the wall. */
export async function stashSpares(tunnel: boolean): Promise<void> {
  if (busy() || (bot.entity as { isInWater?: boolean }).isInWater) return;
  const extras = toStore(bot.inventory.items());
  if (!extras.length) return;
  const { ownChestsWith, withChest } = await import("./storage");
  const here = bot.entity.position;
  const spots = ownChestsWith(() => true).map((c) => new Vec3(c.x, c.y, c.z))
    .filter((p) => p.distanceTo(here) <= (tunnel ? 5 : 16)).sort((a, b) => here.distanceTo(a) - here.distanceTo(b));
  const chests = spots.map((p) => bot.blockAt(p)).filter((b) => b && STORAGE_BLOCKS.has(b.name));
  if (tunnel && !chests.length && extras.some((i) => i.name === "bow") &&
      bot.inventory.items().some((i) => catalog().isLog(i.name) && i.count >= limits.spareLogsForChest)) {
    const { fromBag } = await import("../skills/mine");
    if ((await fromBag("chest")).ok && !busy()) chests.push(await (await import("./placement")).placeChestOutOfTheWay());
  }
  for (const chest of chests) {
    if (!chest || busy() || !toStore(bot.inventory.items()).length) break;
    try {
      await withChest(chest, async (open) => {
        for (const item of toStore(open.items?.() ?? bot.inventory.items())) {
          if (isCommandCancelled()) break;
          const moved = await depositInto(open, item, item.count);
          if (moved.ok) console.log(`Bag: stored ${moved.value} ${item.name} at ${chest.position}.`);
        }
      });
    } catch (error) {
      console.log(`Bag: couldn't store my spares (${error}).`);
    }
  }
}
