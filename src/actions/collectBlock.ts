import { bot } from "../core/body";
import { catalog } from "../core/catalog";
import pf from "mineflayer-pathfinder";
import { Block } from "prismarine-block";
import { Vec3 } from "vec3";
import * as world from "./world.js";
import { __actionsDelay } from "../utils/utility.js";
import { breakBlockAtResult, replaceBrokenTool } from "./blockBreaking.js";
import { pickupNearbyItems } from "./pickup.js";
import { tellOwner } from "../managers/ownerDialog";
import { pathing, tools } from "../core/plugins";
import { goTo, withinReach } from "../core/primitives";
import { ActionError, expectOk, wasStopped, type ActionResult } from "../core/result";
import { canSee, openFaces, type SightWorld } from "./sight";
import { isCommandCancelled, reportProgress } from "../core/commandContext";
import { forbiddenAt } from "../core/forbidden";
import { sculkListenerNear } from "../core/sculk";
import { diggingWalks, inOwnPassage, inShelterPassage, isNatural, isProtected, liquidBehind, protectedBy, wallsMine } from "../core/movements";
import { recordSighting } from "./perception";
import { tunnelTo } from "./digging";
import { makeRoom } from "./overflow";
import { bagNearlyFull } from "../core/bag";
import { isUpTop } from "../core/overGround";

// Walking prefers to go around (digCost 6); a miner expects to dig
const MINING_DIG_COST = 1;
// How far it notices an open ore, and how many candidates it checks for that
const SIGHT_RANGE = 48;
// Give up after this many failed tries in a row (unreachable, wrong tool...)
const MAX_FAILURES = 5;
const MAX_SIGHT_CHECKS = 200;

/**
 * Which block to go for, like a player: the nearest one it can see (open to
 * air, clear line from its eyes), and only when none is in sight the nearest
 * one overall, which it tunnels to. `blocks` is sorted nearest first.
 */
function chooseTarget(blocks: Block[], blockType: string, seenOnly = false): { block: Block; seen: boolean } | null {
  // @ts-ignore - eyeHeight exists at runtime (mineflayer sets it) but is not in the Entity type
  const eyes = bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0);
  const world = bot.world as unknown as SightWorld;
  // Only blocks with a face open to air can be seen at all: check those first
  // (the nearest 200 stone blocks are all buried, so an exposed cliff a bit
  // farther away was never even looked at)
  const open = blocks.filter((b) => openFaces(world, b).length > 0);
  const seen = open.slice(0, MAX_SIGHT_CHECKS).find((b) => canSee(world, eyes, b, SIGHT_RANGE));
  if (seen) {
    console.log(`Going for the ${seen.name} I can see at ${seen.position}.`);
    return { block: seen, seen: true };
  }
  if (seenOnly) {
    console.log(`No ${blockType} in sight (and not tunnelling for it here).`);
    return null;
  }
  console.log(`No ${blockType} in sight; tunnelling to the nearest one at ${blocks[0].position}.`);
  return { block: blocks[0], seen: false };
}

/** True when it can mine `block` from where it stands: within reach, a face open, its eyes on it. */
export function reachableFromHere(block: Block): boolean {
  if (!withinReach(block.position)) return false;
  // @ts-ignore - eyeHeight exists at runtime (mineflayer sets it) but is not in the Entity type
  const eyes = bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0);
  const w = bot.world as unknown as SightWorld;
  return openFaces(w, block).length > 0 && canSee(w, eyes, block, 6);
}

// How far collecting goes in its mine, from where it started: each block it
// takes is nearest to where it stands then, so without this a big order
// leads it on through the rock, wherever the next block is
export const MINE_LEASH = { reach: 8, down: 4, ms: 2 * 60_000 };
// Under this health it stops collecting (in its mine, and for the owner)
export const COLLECT_HEALTH = 10;

type P = { x: number; y: number; z: number };

/** True for a block near enough to where the collecting in its mine started. Pure. */
export function withinLeash(from: P, p: P): boolean {
  return Math.hypot(p.x - from.x, p.y - from.y, p.z - from.z) <= MINE_LEASH.reach && from.y - p.y <= MINE_LEASH.down;
}

/**
 * True when the ground block at `p` can be taken without making a pit:
 * nothing on it, solid ground under it, and no side left more than a block
 * high. Taking only such blocks, every spot stays a step from the next. Pure.
 */
export function leavesNoPit(p: P, solid: (p: P) => boolean): boolean {
  if (!solid({ ...p, y: p.y - 1 })) return false;
  return [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]].every(([dx, dz]) => !solid({ x: p.x + dx!, y: p.y + 1, z: p.z + dz! }));
}

/** The same, in the world (what it can't see counts as solid). */
export const noPitAt = (p: P): boolean =>
  leavesNoPit(p, (q) => {
    const b = bot.blockAt(new Vec3(q.x, q.y, q.z));
    return b === null || (b.boundingBox === "block" && !b.name.endsWith("_leaves"));
  });

/**
 * `only`: the blocks it may take at all. `byOwner`: an order given in chat, with no limit on how far it goes (it
 * still stops badly hurt). Otherwise, down in its mine, it keeps to MINE_LEASH
 * from where it starts (`from` and `until`: where the whole job did, and
 * when it must be over), takes only ore out of the mine's walls, tunnels
 * only to ore, and doesn't go back once it left to empty its bag.
 */
export async function collectBlock(
  blockType: string,
  num = 1,
  range = 16,
  options: { seenOnly?: boolean; only?: (p: P) => boolean; byOwner?: boolean; from?: P; until?: number } = {}
): Promise<number> {
  if (num < 1) {
    console.log(`Invalid number of blocks to collect: ${num}.`);
    return 0;
  }

  // A block by name, or an item that comes from ores ("diamond", "raw_iron",
  // "coal"): mine every ore that drops it (stone and deepslate variants)
  const c = catalog();
  let blockTypes = c.isBlock(blockType) ? [blockType] : [];
  if (blockTypes.length === 0 && c.isItem(blockType)) blockTypes = c.oresFor(blockType);
  if (c.isBlock(`deepslate_${blockType}`) && blockType.endsWith("_ore")) blockTypes.push(`deepslate_${blockType}`);
  if (blockTypes.length === 0) {
    console.log(`"${blockType}" is not a block or anything ores drop.`);
    return 0;
  }
  // What a player asks for is often the drop, not the block: cobblestone comes
  // from stone, cobbled deepslate from deepslate, dirt from grass too
  const FROM: Record<string, string[]> = { cobblestone: ["stone"], cobbled_deepslate: ["deepslate"], dirt: ["grass_block"] };
  for (const source of FROM[blockType] ?? []) if (c.isBlock(source) && !blockTypes.includes(source)) blockTypes.push(source);

  const from = options.from ?? bot.entity?.position.clone();
  // By where the job started: one that led out into a canyon is still limited
  const inMine = !options.byOwner && bot.entity !== undefined && (await import("../skills/mine")).downInMyMine(new Vec3(from!.x, from!.y, from!.z));
  const until = options.until ?? Date.now() + MINE_LEASH.ms;
  const tooFar = (p: P): boolean => inMine && !withinLeash(from!, p);
  // Only ore comes out of its mine's walls (and out of where its tunnels will go)
  const mineWall = (b: Block): boolean => inMine && !c.isOre(b.name) && isNatural(b.name) && (wallsMine(b.position) || inOwnPassage(b.position));

  let collected = 0;
  let failures = 0;
  // Ores its tunnel couldn't reach (lava, something built in the way)
  const badTargets = new Set<string>();

  while (collected < num) {
    // A stopped command must end here; otherwise every retry fails with
    // "Cancelled" and the loop spins forever (seen in the game after "stop")
    if (isCommandCancelled()) {
      console.log(`Collecting ${blockType} cancelled.`);
      break;
    }
    if ((inMine || options.byOwner) && (bot.health ?? 20) < COLLECT_HEALTH) {
      console.log(`Collecting ${blockType} stopped: I'm hurt (health ${Math.round(bot.health)} of 20).`);
      if (options.byOwner) tellOwner(`I'm badly hurt, so I stopped collecting ${blockType.replace(/_/g, " ")}.`);
      break;
    }
    if (inMine && Date.now() > until) {
      console.log(`Collecting ${blockType} stopped: that's long enough for one go in my mine.`);
      break;
    }
    if (failures >= MAX_FAILURES) {
      console.log(`Giving up on ${blockType} after ${failures} failed tries.`);
      break;
    }
    // Not ones it gave up on, nor ones in an area it must keep out of.
    // Never its shelter's or stairs' walls (protected), but ore in them is
    // fair game: mined, then the spot filled back (owner)
    // Ore in the mine's kept walls and steps is fair game; never in its
    // shelter's (a hole there and the shelter isn't whole: a repair, review)
    // (and never a block with water or lava behind it: that's refused every
    // time, game test: the same coal tried again and again)
    // (and nothing a sculk sensor or shrieker would hear it break)
    let blocks = world.getNearestBlocks(blockTypes, range).filter((b) => !badTargets.has(b.position.toString()) && options.only?.(b.position) !== false && !tooFar(b.position) && !mineWall(b) && !sculkListenerNear(b.position) && !liquidBehind(b.position, (x, y, z) => bot.blockAt(new Vec3(x, y, z))?.name ?? null) && !forbiddenAt(b.position) && (!isProtected(b.position) || (c.isOre(b.name) && protectedBy(b.position) === "mine")));
    for (const b of blocks.slice(0, 8)) recordSighting(b.name, b.position); // hints for later

    if (blocks.length === 0) {
      if (collected === 0) console.log(`No ${blockType} nearby to collect.`);
      else console.log(`No more ${blockType} nearby to collect.`);
      break;
    }

    // seenOnly: blocks it can see from here, never a tunnel to a buried one
    // (up top too, but for an order: a tunnel 11 blocks down beside a house
    // for a bit of gravel leaves a trench by its road)
    // A tunnel rising from the shelter would fill the room with its steps.
    const feet = bot.entity.position.floored();
    const seenOnly = options.seenOnly || (!options.byOwner && bot.game.dimension === "overworld" && inShelterPassage(feet));
    const upTop = !options.byOwner && isUpTop(feet);
    const target = chooseTarget(blocks, blockType, seenOnly || upTop || (inMine && !blocks.some((b) => c.isOre(b.name))));
    if (!target) break;
    const { block, seen } = target;

    try {
      // Equip appropriate tool
      if (bot.game.gameMode !== "creative") {
        await tools.equipForBlock(block);
        const itemId = bot.heldItem ? bot.heldItem.type : null;
        if (!block.canHarvest(itemId)) {
          console.log(`Don't have right tools to harvest ${block.name}.`);
          // The pickaxe broke (or it never had the right one): make one and go on
          if (catalog().toolKindFor(block.name) === "pickaxe" && (await replaceBrokenTool(block))) continue;
          tellOwner(`I need a better pickaxe to mine ${block.name.replace(/_/g, " ")}, and I can't make one from what I have.`);
          break;
        }
      }

      // Buried: tunnel to it like a miner (diagonal tunnel to its level,
      // then straight), instead of letting the path search dig its own way
      if (!seen && !(await tunnelTo(block.position, block.name.replace(/_/g, " ")))) {
        badTargets.add(block.position.toString());
        throw new Error(`couldn't tunnel to the ${block.name} at ${block.position}`);
      }

      // Implement vein mining
      // seenOnly: an ore's vein is fine (it uncovers as it goes), but plain
      // stone would follow into the hillside, carving a hole (architect review)
      const isOre = c.isOre(block.name);
      const veinBlocks = (seenOnly && !isOre ? [block] : findVeinBlocks(block, num, range, 1)).filter((b) => options.only?.(b.position) !== false && !tooFar(b.position) && !mineWall(b));
      let leftToEmptyBag = false;

      for (const veinBlock of veinBlocks) {
        if (collected >= num) break;

        // A diagonal neighbour can still be sealed on all six sides. Check
        // after each dig so ore it just uncovered is still collected.
        if (seenOnly && !inMine && isOre && openFaces(bot.world as unknown as SightWorld, veinBlock).length === 0) continue;

        // Move to the block using pathfinder
        const goal = new pf.goals.GoalGetToBlock(
          veinBlock.position.x,
          veinBlock.position.y,
          veinBlock.position.z
        );
        // Mining digs cheaply, so the path search finds stairs down to an
        // ore instead of timing out (the walking rules forbid shafts). Not
        // for what it can see: it walks there like anyone, no digging its way
        // Already within reach and in plain sight: mined from where it stands
        // (owner; game test: on a paved stair, 2 blocks from a copper ore,
        // the walk to it found no move and it gave up after 5 tries)
        if (!reachableFromHere(veinBlock)) {
          const walked = seenOnly ? await goTo(goal) : await diggingWalks(() => pathing.withRules({ digCost: MINING_DIG_COST }, () => goTo(goal)));
          // One it found no way to isn't gone back to (up top its walks dig
          // nothing, and the same coal in a rock face was walked at again and
          // again, 15 seconds each)
          if (!walked.ok && !wasStopped(walked)) badTargets.add(veinBlock.position.toString());
          expectOk(walked);
        }

        // Break the block and collect drops; only a block really broken counts
        const mined = await mineAndCollect(veinBlock);
        if (!mined.ok) {
          if (wasStopped(mined)) break;
          // A protected area (or one it can't harvest): don't come back to it
          badTargets.add(veinBlock.position.toString());
          throw new ActionError(mined);
        }
        if (mined.value.alreadyGone) continue; // someone else got it
        collected++;
        reportProgress(collected); // cut off now, it collects only what's left
        failures = 0;

        // Nearly full: put things away (in a chest it knows, or one it makes)
        // while there's still room, and go on; stopping only once it's full
        const here = bot.entity?.position.clone();
        const roomy = !bagNearlyFull() || (await makeRoom(`collect more ${blockType.replace(/_/g, " ")}`, blockTypes.flatMap((b) => [b, ...c.dropsOf(b)]), true));
        if (!roomy && bot.inventory.emptySlotCount() === 0) {
          console.log("Inventory is full, cannot collect more items.");
          break;
        }
        if (inMine && here && bot.entity.position.distanceTo(here) > 4) {
          leftToEmptyBag = true;
          break;
        }
      }
      if (leftToEmptyBag) {
        console.log(`Collecting ${blockType} stopped: I left to empty my bag, and I'm not going back for more.`);
        break;
      }
    } catch (err) {
      console.log(`Failed to collect ${blockType}: ${err}.`);
      failures++;
      continue;
    }
  }

  console.log(`Collected ${collected} ${blockType}(s).`);
  return collected; // how many it really got (0: none)
}

/** Mines one block (checked) and picks up what it drops. */
async function mineAndCollect(block: Block): Promise<ActionResult<{ name: string; alreadyGone: boolean }>> {
  // Ore in the floor of a way it walks (a tunnel, its stairs, a cave): the
  // hole is filled back once the ore is out (owner: only paths; holes in
  // side walls and ceilings don't need it)
  const pathHole = catalog().isOre(block.name) && isWalkwayFloor(block.position);
  const broken = await breakBlockAtResult(block.position.x, block.position.y, block.position.z);
  if (broken.ok && !broken.value.alreadyGone) await pickupNearbyItems(bot, 5);
  if (broken.ok && pathHole) await fillBack(block.position);
  return broken;
}

/** True when a block is the floor of a walkway: open, walkable space (two high) right over it. */
function isWalkwayFloor(p: { x: number; y: number; z: number }): boolean {
  const open = (dy: number): boolean => {
    const b = bot.blockAt(new Vec3(p.x, p.y + dy, p.z));
    return b !== null && b.boundingBox === "empty" && b.name !== "water" && b.name !== "lava";
  };
  return open(1) && open(2);
}

// What a mined-out spot in a kept wall or step is filled with
const FILL_BACK = ["cobblestone", "cobbled_deepslate", "stone", "deepslate", "andesite", "diorite", "granite", "tuff", "dirt"];

/** Fills a spot of a kept wall or step that ore was mined out of. */
async function fillBack(p: { x: number; y: number; z: number }): Promise<void> {
  const filler = FILL_BACK.find((n) => bot.inventory.items().some((i) => i.name === n));
  if (!filler) {
    console.log(`Mined ore out of my wall at ${p}; nothing to fill it back with yet.`);
    return;
  }
  const { placeBlockResult } = await import("./blockPlacing");
  const placed = await placeBlockResult(filler, p.x, p.y, p.z);
  console.log(placed.ok ? `Filled the spot at ${p} back with ${filler}.` : `Couldn't fill the spot at ${p} back (${placed.ok ? "" : placed.detail}).`);
}

// Function to find connected blocks (vein mining)
function findVeinBlocks(
  startBlock: Block,
  maxBlocks = 100,
  maxDistance = 16,
  floodRadius = 1
): Block[] {
  const veinBlocks: Block[] = [];
  const visited = new Set<string>();
  const queue: Block[] = [startBlock];

  while (queue.length > 0 && veinBlocks.length < maxBlocks) {
    const block = queue.shift();
    if (!block) continue;
    const key = block.position.toString();

    if (visited.has(key)) continue;
    visited.add(key);

    if (block.name !== startBlock.name) continue;
    if (block.position.distanceTo(startBlock.position) > maxDistance) continue;

    veinBlocks.push(block);

    // Check neighboring blocks within floodRadius
    for (let dx = -floodRadius; dx <= floodRadius; dx++) {
      for (let dy = -floodRadius; dy <= floodRadius; dy++) {
        for (let dz = -floodRadius; dz <= floodRadius; dz++) {
          if (dx === 0 && dy === 0 && dz === 0) continue; // Skip the current block
          const neighborPos = block.position.offset(dx, dy, dz);
          const neighborBlock = bot.blockAt(neighborPos);
          if (neighborBlock && !visited.has(neighborPos.toString())) {
            queue.push(neighborBlock);
          }
        }
      }
    }
  }

  return veinBlocks;
}
