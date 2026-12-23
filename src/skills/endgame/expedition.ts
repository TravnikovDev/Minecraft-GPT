import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { despawned, MOST_TRIES, type DeathRecord } from "../../actions/recovery";
import { bot } from "../../core/body";
import { env } from "../../config/env";
import { isCommandCancelled } from "../../core/commandContext";
import { goTo, knownBlock, wakeUp } from "../../core/primitives";
import { fail, ok, type ActionResult } from "../../core/result";
import { loadBed } from "../../core/session";
import { report } from "../../core/narrator";
import { dimensionNow, endgame, noteEndgame, type Endgame, type Dimension } from "./state";

export const departureEnabled = () => env.END_EXPEDITION === "on";

// Resume from the actual dimension. A past visit is not proof of still being
// on the island after a death. A trip through the credits can reconnect at the bed.
export function expeditionStage(e: Endgame, dim: Dimension) {
  if (e.cameHome) return null;
  if (e.dragonDefeated) return "home_again";
  if (dim === "the_end") return e.endShelter && !e.landingPending ? "dragon" : "end_shelter";
  if (e.expedition) return "the_end";
  return null;
}

export async function finishExpedition(): Promise<ActionResult> {
  if (!endgame().dragonDefeated) return fail("not_ready", "the dragon is still alive");
  if (dimensionNow() === "the_end") {
    const exit = await (await import("./dragon")).leaveEnd();
    if (!exit.ok) return exit;
  }
  if (isCommandCancelled()) return fail("aborted", "stopped on the way back");
  const { nearBase, takeReturnHelmet } = await import("./strongholdBase");
  if (nearBase() && !(await takeReturnHelmet())) return fail("missing_items", "I need gold for the return tunnel");
  if (nearBase() || dimensionNow() === "the_nether") {
    const back = await (await import("./shortcut")).homeByShortcut();
    if (!back.ok) return back;
  }
  const bed = loadBed();
  if (dimensionNow() !== "overworld" || !bed || bed.dimension.replace(/^minecraft:/, "") !== "overworld" || isCommandCancelled())
    return fail("not_ready", "I need my village bed");
  const p = new Vec3(bed.x, bed.y, bed.z);
  const gate = endgame().overworldPortal;
  if (bot.entity.position.distanceTo(p) > 96 && (!gate || bot.entity.position.distanceTo(new Vec3(gate.x, gate.y, gate.z)) > 16))
    return fail("unreachable", "I haven't reached my village yet");
  const home = await (await import("../choreTurns")).comeHome();
  if (!home.ok) return home;
  const walk = await goTo(new pf.goals.GoalNear(p.x, p.y, p.z, 2));
  const block = knownBlock(p);
  if (
    !walk.ok ||
    !block?.name.endsWith("_bed") ||
    dimensionNow() !== "overworld" ||
    bot.entity.position.distanceTo(p) > 4 ||
    isCommandCancelled()
  )
    return fail("not_ready", "I couldn't reach the village bed");
  const reply = await (await import("../../commands/Sleep")).useBedByDay(block, p.toString());
  const slept = bot.isSleeping;
  if (slept) await wakeUp();
  if ((!reply.spawnSet && !slept) || isCommandCancelled() || dimensionNow() !== "overworld" || bot.isSleeping)
    return fail("partial", "I couldn't confirm my village spawn");
  await noteEndgame({ cameHome: Date.now(), expedition: undefined });
  report("I'm back in the village and my spawn is set at home.");
  return ok();
}

export function recoverable(d: DeathRecord | null): d is DeathRecord {
  return (
    !!d &&
    d.dimension.replace(/^minecraft:/, "") === "the_end" &&
    !d.burned &&
    !despawned(d) &&
    d.itemCount > 0 &&
    (d.tries ?? 0) < MOST_TRIES &&
    d.position.y > 0 &&
    Math.hypot(d.position.x, d.position.z) <= 104
  );
}
