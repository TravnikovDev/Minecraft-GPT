// Path: src/actions/unstuck.ts
// The first step of getting unstuck (the stuck watcher in
// managers/stuckWatch.ts escalates: nudge, then replan, then give up): a
// small, player-like wiggle. It takes movement urgently for a moment, so the
// task's walking waits while it gets out of a boat, jumps and steps aside
// (only where there's ground to step on).

import { bot } from "../core/body";
import { asReflex, setReflexActive } from "../core/reflexes";
import { dismountVehicle, setControl } from "../core/primitives";
import { takeOverBody } from "../core/plugins";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// A step aside only where it lands: ground this close under it, this far out
// (stepping aside on a stair over open air dropped it into a lava lake)
const DROP_OK = 3;
const STEP_OUT = [1, 2];
type Way = "left" | "right" | "back";

/** True when moving that way (by its own facing) keeps solid ground under it and no lava or fire. */
function safeWay(way: Way): boolean {
  const pos = bot.entity?.position;
  if (!pos) return false;
  const yaw = bot.entity.yaw;
  const [dx, dz] = way === "right" ? [Math.cos(yaw), -Math.sin(yaw)] : way === "left" ? [-Math.cos(yaw), Math.sin(yaw)] : [Math.sin(yaw), Math.cos(yaw)];
  for (const d of STEP_OUT) {
    const at = pos.offset(dx * d, 0, dz * d).floored();
    for (const up of [0, 1]) if (/lava|fire/.test(bot.blockAt(at.offset(0, up, 0))?.name ?? "")) return false;
    let ground = false;
    for (let down = 1; down <= DROP_OK && !ground; down++) {
      const b = bot.blockAt(at.offset(0, -down, 0));
      if (!b) return false; // not loaded: not known to be safe
      if (/lava|fire/.test(b.name)) return false;
      ground = b.boundingBox === "block";
    }
    if (!ground) return false;
  }
  return true;
}

/** Gets out of a boat if in one, jumps, and steps a little to one side and back. */
export async function nudge(): Promise<void> {
  setReflexActive("unstuck", true);
  try {
    await asReflex("unstuck", async () => {
      takeOverBody();
      if (bot.vehicle) await dismountVehicle();
      // In the Nether only a jump: a step aside there took it out of its
      // tunnel's open end beside a lava lake (its walks keep to its own ways)
      const nether = /nether/.test(String((bot.game as { dimension?: string } | undefined)?.dimension ?? ""));
      const sides = nether ? [] : ((Math.random() < 0.5 ? ["left", "right"] : ["right", "left"]) as Way[]).filter(safeWay);
      const side = sides[0];
      const back = !nether && safeWay("back");
      setControl("jump", true);
      if (side) setControl(side, true);
      await sleep(600);
      if (side) setControl(side, false);
      if (back) setControl("back", true);
      await sleep(400);
      if (back) setControl("back", false);
      setControl("jump", false);
      if (!side && !back) console.log("Unstuck: no safe ground beside or behind me; only jumped.");
    });
    console.log("Unstuck: nudged (jumped and stepped aside).");
  } finally {
    setReflexActive("unstuck", false);
  }
}
