// Path: src/managers/freezeWatch.ts
// Notices when everything in here stood still (work that gave nothing else a
// turn): mobs go on hitting meanwhile, and after long enough the server drops
// the connection. It says how long it was, how much of that this process was
// really working (next to none: the computer was too busy with something
// else to give it a turn) and what was being done, so what did it can be found.

import { currentTask } from "../core/arbiter";
import { bot, onConnectionEnd } from "../core/body";

const EVERY_MS = 250;
const FROZEN_MS = 1_500;

/** Watches for it while connected. */
export function watchForFreezes(): void {
  let last = performance.now();
  let worked = process.cpuUsage();
  const timer = setInterval(() => {
    const now = performance.now();
    const stood = now - last - EVERY_MS;
    last = now;
    const spent = process.cpuUsage(worked);
    worked = process.cpuUsage();
    if (stood < FROZEN_MS) return;
    const used = process.memoryUsage();
    console.log(
      `Frozen for ${(stood / 1_000).toFixed(1)} s, ${((spent.user + spent.system) / 1e6).toFixed(1)} s of it at work: nothing got a turn (task ${currentTask()?.name ?? "none"}; at ${bot.entity?.position.floored() ?? "nowhere"}; ` +
        `walking ${bot.pathfinder?.isMoving?.() ?? "?"}, goal ${(bot.pathfinder as { goal?: object | null } | undefined)?.goal?.constructor.name ?? "none"}; ${Math.round(used.heapUsed / 1e6)} MB in use).`
    );
  }, EVERY_MS);
  onConnectionEnd(bot, () => clearInterval(timer));
}
