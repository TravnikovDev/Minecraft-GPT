import { z } from "zod";
import { wayDownTo } from "../core/overGround";
import { goToPositionResult, LONG_TRIP_BLOCKS, travelToResult } from "../actions/movement";
import { describeFailure, wasStopped } from "../core/result";
import { bot } from "../core/body";
import { isCommandCancelled } from "../core/commandContext";
import { tellOwner } from "../managers/ownerDialog";

export const description = `When user asks the bot to go to specific coordinates, the bot will navigate to the specified position.
Expected usage: "Go to coordinates x=100, y=64, z=-200" or "Navigate to position 100, 64, -200".`;

// Define parameters for the GoToCoordinates action
export const parameters = z.object({
  x: z.number().int(),
  y: z.number().int(),
  z: z.number().int(),
});

// Implement the GoToCoordinates action
export async function execute(args: any) {
  console.log(`Executing GoToCoordinates with args:`, args);

  // Validate arguments
  const parsed = parameters.safeParse(args);
  if (!parsed.success) {
    console.error(
      `Missing or invalid parameters for GoToCoordinates: x, y, or z are undefined or incorrect.`
    );
    return;
  }

  const { x, y, z } = parsed.data;
  const distance = Math.hypot(bot.entity.position.x - x, bot.entity.position.z - z);
  // In the Nether, never a walk far off its portal (lava everywhere, and an
  // overworld place's numbers taken for the Nether's led it out across it)
  const { dimensionNow, endgame } = await import("../skills/endgame/state");
  const { NETHER_LEASH } = await import("../skills/endgame/netherTrip");
  const portal = endgame().netherPortal;
  if (dimensionNow() === "the_nether" && portal && Math.hypot(portal.x - x, portal.z - z) > NETHER_LEASH) {
    tellOwner(`${x}, ${y}, ${z} is over ${NETHER_LEASH} blocks from my portal here in the Nether; I don't walk that far through it. If you meant a place in the overworld, tell me "go home" first.`);
    return;
  }

  // Short trips: one path search. Long trips: legs with progress updates.
  if (distance <= LONG_TRIP_BLOCKS) {
    const result = await wayDownTo({ x, y, z }, () => goToPositionResult(x, y, z));
    if (!result.ok && !wasStopped(result)) tellOwner(`I couldn't get to ${x}, ${y}, ${z}: ${describeFailure(result)}.`);
    return;
  }

  tellOwner(`Heading to ${x}, ${y}, ${z}, about ${Math.round(distance)} blocks away.`);
  const arrived = await travelToResult(() => ({ x, y, z }), {
    onProgress: (percent) => tellOwner(`On my way: ${percent}% there.`),
  });
  if (isCommandCancelled() || wasStopped(arrived)) return;
  tellOwner(arrived.ok ? `I'm at ${x}, ${y}, ${z}!` : `I got stuck on the way to ${x}, ${y}, ${z}: ${describeFailure(arrived)}.`);
}
