// Path: src/actions/caveLighting.ts
// Lighting a cave as it goes, like a player (owner: going into a cave is
// fine, but light the cavern first, that's the safety measure; it went into
// a dark cave after ore and the owner had to light it for it). Mobs spawn
// only in the dark: underground, in an open cave (not its own narrow tunnels,
// which get a torch every few blocks as they're dug), with no torch near,
// it puts one on a wall beside it, up off the ground, between the task's actions.

import { Vec3 } from "vec3";
import type { Block } from "prismarine-block";
import { bot } from "../core/body";
import { isCommandCancelled } from "../core/commandContext";
import { borrow, type Holder } from "../core/leases";
import { underRock } from "../core/underRock";
import { bodyAtRest } from "../core/plugins";
import { currentDimension } from "./perception";

// No torch within this many blocks: dark here
// (9: light 5 or more where it puts the next one; mobs need light 0)
const TORCH_NEAR = 9;
// Open cells in the 7 x 3 x 7 box round its feet that make it a cave (a
// one-wide tunnel 7 long and 3 high has 21)
const CAVE_OPEN_CELLS = 40;
const holder: Holder = { name: "lighting the way", bucket: 4 };
let busy = false;
// In a place that's closed off all round, it's left as it is
let closedOff = false;

/** True: it's in a place closed off all round, with no more light wanted. */
export function setClosedOff(on: boolean): void {
  closedOff = on;
}

/**
 * True when the space round `feet` is a cave: more than `threshold` open
 * cells in the 7 x 3 x 7 box. Pure over `open`.
 */
export function isCave(feet: { x: number; y: number; z: number }, open: (x: number, y: number, z: number) => boolean, threshold = CAVE_OPEN_CELLS): boolean {
  let n = 0;
  for (let dx = -3; dx <= 3; dx++)
    for (let dy = 0; dy <= 2; dy++)
      for (let dz = -3; dz <= 3; dz++) if (open(feet.x + dx, feet.y + dy, feet.z + dz)) n++;
  return n > threshold;
}

/** Called every few seconds: in a dark cave with a torch to spare, puts one on a wall beside it, up off the ground. */
export async function lightTheWay(): Promise<void> {
  if (busy || closedOff || !bot.entity || !(bot.health > 0) || bot.vehicle || bot.pathfinder?.goal) return;
  if (!bot.inventory.items().some((i) => i.name === "torch")) return;
  // The overworld's caves (the Nether is one big cavern: torches wasted)
  if (currentDimension() !== "overworld") return;
  const feet = bot.entity.position.floored();
  // Not in its own room (lit already, and open enough to look like a cave)
  const { inShelterRoom } = await import("./building");
  if (isCommandCancelled() || inShelterRoom(bot.entity.position)) return;
  // Nor in a house of its own: half built it's dark and open, and its lights
  // are in its design
  const { byMyHouse } = await import("../building/project");
  if (isCommandCancelled() || byMyHouse(feet)) return;
  const blockAt = (p: Vec3): Block | null => bot.blockAt(p);
  // (rock: cutting a tree from inside, with a log over it, is no cave)
  if (!underRock(feet, blockAt)) return;
  const open = (x: number, y: number, z: number): boolean => {
    const b = bot.blockAt(new Vec3(x, y, z));
    return b !== null && (b.name === "air" || b.name === "cave_air");
  };
  if (!isCave(feet, open)) return;
  const ids = ["torch", "wall_torch"].map((n) => bot.registry.blocksByName[n]?.id).filter((id): id is number => id !== undefined);
  if (bot.findBlocks({ matching: ids, maxDistance: TORCH_NEAR, count: 1 }).length > 0) return;
  // On solid ground, in an open cell (it stands in it: a torch goes where the bot is)
  const below = blockAt(feet.offset(0, -1, 0));
  if (!below || below.boundingBox !== "block" || !open(feet.x, feet.y, feet.z)) return;
  // A walk can have an empty path while the pathfinder works out its next step.
  const stop = (): boolean => isCommandCancelled() || closedOff || !!bot.pathfinder?.goal || !bot.entity?.position.floored().equals(feet);
  busy = true;
  try {
    // Between the task's actions, with the body at rest: the pathfinder uses
    // the hands on its own while walking (a pickaxe for a dig, a block for a
    // bridge), and a torch swapped in there breaks the dig or bridges with a
    // torch (review)
    await borrow(holder, ["hands"], async () => {
      // On a wall, up off the ground (never at its feet): here, or a column beside
      const { placeWallTorch } = await import("./digging");
      for (const c of [feet, ...[[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => feet.offset(dx!, 0, dz!))]) {
        if (stop() || !bodyAtRest()) return;
        if (!open(c.x, c.y, c.z)) continue;
        if (await placeWallTorch(c, undefined, "fromHere")) {
          console.log(`Lit the cave at ${feet}.`);
          return;
        }
      }
    }, 5_000, bodyAtRest, stop);
  } finally {
    busy = false;
  }
}
