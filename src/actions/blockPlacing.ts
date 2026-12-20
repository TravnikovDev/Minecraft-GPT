// Path: src/actions/blockPlacing.ts
// Placing one block: clears the spot, steps out of it, walks within reach and places it.

import { Vec3 } from "vec3";
import pf from "mineflayer-pathfinder";
import { bot } from "../core/body";
import * as gameData from "../utils/minecraftData";
import { bodyReaches, breakBlock, giveCreativeItem, goTo, isReplaceable, knownBlock, placeBlockAt, withinReach } from "../core/primitives";
import { setStepRule } from "../core/movements";
import { isAnyReflexActive } from "../core/reflexes";
import { describeFailure, fail, wasStopped, type ActionResult } from "../core/result";
import { breakBlockAtResult } from "./blockBreaking";

const FACE_BY_NAME: Record<string, Vec3> = {
  top: new Vec3(0, 1, 0),
  bottom: new Vec3(0, -1, 0),
  north: new Vec3(0, 0, -1),
  south: new Vec3(0, 0, 1),
  east: new Vec3(1, 0, 0),
  west: new Vec3(-1, 0, 0),
};
// Things that can go where the bot stands (no need to step back first)
const PLACE_WHILE_STANDING = new Set([
  "torch", "redstone_torch", "redstone", "lever", "button", "rail", "detector_rail",
  "powered_rail", "activator_rail", "tripwire_hook", "tripwire", "water_bucket",
]);

// What the game puts a block straight into (and takes its place)
const GAVE_WAY = /^(air|cave_air|void_air|water|lava|bubble_column|fire|soul_fire|light|structure_void|grass|short_grass|tall_grass|fern|large_fern|dead_bush|bush|short_dry_grass|tall_dry_grass|leaf_litter|vine|glow_lichen|seagrass|tall_seagrass|hanging_roots|crimson_roots|warped_roots|nether_sprouts)$/;
// What someone put or planted there: left as it is, nothing is put in it
const PUT_THERE = /torch|_sign$|lever|_button$|redstone|repeater|comparator|_pressure_plate$|tripwire|_banner$|ladder|_portal$|candle|_head$|_skull$|wheat|carrots|potatoes|beetroots|(pumpkin|melon)_stem$|_sapling$|nether_wart|berry_bush|sugar_cane|cocoa|torchflower|pitcher/;

/**
 * What a full block needs of what's in its way but isn't solid: nothing
 * (the game puts it straight in), `break` it first (a rail, a cobweb, a
 * mushroom...), or `leave` it (a torch, a crop). Pure.
 */
export function inTheWay(b: { name: string; boundingBox: string; getProperties?: () => Record<string, unknown> }): "nothing" | "break" | "leave" {
  if (b.boundingBox !== "empty" || GAVE_WAY.test(b.name)) return "nothing";
  if (PUT_THERE.test(b.name)) return "leave";
  // A thin layer of snow gives way; more doesn't
  if (b.name === "snow" && Number(b.getProperties?.()["layers"] ?? 1) <= 1) return "nothing";
  return "break";
}

/** A full block (stone, dirt...), not a door, a bed or the like. */
const isFullBlock = (name: string): boolean =>
  bot.registry?.blocksByName?.[name]?.boundingBox === "block" && !/_door$|_bed$|_trapdoor$|_fence$|_fence_gate$|_wall$|_stairs$|_slab$/.test(name);

// Moving up to a block it's placing, it stays this near it, or where it is
const CLOSER = 12;

/**
 * Closer to a spot it's placing a block in, which it reaches already: only
 * round there. With no way up to it (water in front of it), the one to its
 * other side may go up through its whole mine and out of it.
 */
export async function moveCloser(at: Vec3): Promise<ActionResult> {
  const me = bot.entity.position.floored();
  const round = (p: { x: number; y: number; z: number }): boolean => [me, at].some((c) => Math.max(Math.abs(c.x - p.x), Math.abs(c.y - p.y), Math.abs(c.z - p.z)) <= CLOSER);
  setStepRule("closer", (b) => isAnyReflexActive() || round(b.position));
  try {
    return await goTo(new pf.goals.GoalNear(at.x, at.y, at.z, 2));
  } finally {
    setStepRule("closer", null);
  }
}

/**
 * Places the exact item `blockType` at x, y, z: breaks what's in the way,
 * steps back if it stands there, walks within reach, and places it against
 * the side named by `placeOn` (or any solid side). Returns whether the block
 * is really there; placeBlockResult says why not.
 */
export async function placeBlock(blockType: string, x: number, y: number, z: number, placeOn: string = "bottom"): Promise<boolean> {
  return (await placeBlockResult(blockType, x, y, z, placeOn)).ok;
}

/** placeBlock, with the reason when it didn't work. */
export async function placeBlockResult(blockType: string, x: number, y: number, z: number, placeOn: string = "bottom"): Promise<ActionResult<{ name: string }>> {
  const targetDest = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z));
  const done = (result: ActionResult<{ name: string }>): ActionResult<{ name: string }> => {
    if (result.ok) console.log(`Placed ${blockType} at ${targetDest}.`);
    else console.log(`Failed to place ${blockType} at ${targetDest}: ${describeFailure(result)}`);
    return result;
  };

  // The exact block to place: "stone" must never pick a stone pickaxe
  if (!bot.inventory.items().some((item) => item.name === blockType) && bot.game.gameMode === "creative") {
    await giveCreativeItem(36, gameData.makeItem(blockType, 1)); // 36 is first hotbar slot
  }
  if (!bot.inventory.items().some((item) => item.name === blockType)) return done(fail("missing_items", `no ${blockType}`));

  const targetBlock = knownBlock(targetDest);
  if (!targetBlock) return done(fail("unknown_block", `${targetDest} isn't loaded`));
  if (placeOn === "post" && !isReplaceable(targetBlock)) return done(fail("occupied", "the top of the post is occupied"));
  if (targetBlock.name === blockType) return done(fail("occupied", `${blockType} is already there`));

  // Something solid in the way: break it first
  if (!isReplaceable(targetBlock)) {
    console.log(`${targetBlock.name} is in the way at ${targetBlock.position}.`);
    const cleared = await breakBlockAtResult(targetDest.x, targetDest.y, targetDest.z);
    if (!cleared.ok) return done(cleared);
  }

  // Standing in the spot: step back (blocks can't go where the bot is). Its
  // body is 0.6 wide and 1.8 tall: only a real overlap counts. Measuring from
  // the block's corner took the next cell for this one, so it walked away up
  // its stairs and sealed its shelter from the outside.
  if (!PLACE_WHILE_STANDING.has(blockType) && bodyOverlaps(targetDest)) {
    const away = await goTo(new pf.goals.GoalInvert(new pf.goals.GoalNear(targetDest.x, targetDest.y, targetDest.z, 2)));
    if (!away.ok && wasStopped(away)) return done(away);
  }

  // Too far: walk within reach
  if (!withinReach(targetDest)) {
    const near = await goTo(new pf.goals.GoalNear(targetDest.x, targetDest.y, targetDest.z, 3));
    if (!near.ok) return done(near);
  }

  // A rail, a cobweb, a mushroom where a full block goes: broken first, with
  // whatever it holds (its drop doesn't matter). Refused placements there
  // would also make the spot look protected
  const there = knownBlock(targetDest);
  if (there && isFullBlock(blockType)) {
    const what = inTheWay(there);
    if (what === "leave") return done(fail("occupied", `${there.name} is there`));
    if (what === "break") {
      const cleared = await breakBlock(targetDest, { allowWithoutHarvest: true });
      if (!cleared.ok) return done(cleared);
    }
  }

  const against = placeOn === "side" ? undefined : FACE_BY_NAME[placeOn];
  const place = async (): Promise<ActionResult<{ name: string }>> => {
    if (placeOn !== "post") return placeBlockAt(blockType, targetDest, { against });
    const post = targetDest.offset(0, -1, 0);
    const support = knownBlock(post)?.name;
    if (!support || !/_(fence|wall)$/.test(support)) return fail("no_support", "the lamp post is missing");
    const put = await placeBlockAt(blockType, targetDest, { against: FACE_BY_NAME["bottom"]!, exactly: true });
    if (put.ok && (put.value.name !== blockType || knownBlock(post)?.name !== support)) return fail("refused", "the light isn't standing on its post");
    return put;
  };
  const first = await place();
  // The spot was in reach but the block it goes against wasn't: closer, once more
  if (!first.ok && first.reason === "out_of_reach") {
    const closer = await moveCloser(targetDest);
    if (closer.ok) return done(await place());
  }
  return done(first);
}

/** True when the bot's body (0.6 x 1.8) overlaps the block cell at `cell` (one copy of the maths: core/primitives bodyReaches). */
export function bodyOverlaps(cell: Vec3, at: Vec3 = bot.entity.position): boolean {
  return bodyReaches(at, [cell]);
}
