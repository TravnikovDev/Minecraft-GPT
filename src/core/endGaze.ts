import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

const eyes = (bot: Bot) => bot.entity.position.offset(0, (bot.entity as { eyeHeight?: number }).eyeHeight ?? 1.62, 0);

// Test the direction, not just the block being aimed at. A head on a
// lower terrace can be level with our eyes. Allow for movement between ticks.
function facesEnderman(bot: Bot, direction: Vec3): boolean {
  const from = eyes(bot);
  for (const e of Object.values(bot.entities)) {
    if (e.name !== "enderman" || !e.isValid) continue;
    const head = e.position.offset(0, 2.55, 0).minus(from);
    const along = head.dot(direction);
    if (along <= 0 || along > 65) continue;
    if (head.distanceTo(direction.scaled(along)) < 0.4 + Math.sqrt(0.05 * along)) return true;
  }
  return false;
}

export function unsafeEndAim(bot: Bot, at: Vec3): boolean {
  return facesEnderman(bot, at.minus(eyes(bot)).normalize());
}

// Run after pathfinder steers and before mineflayer sends the look.
// Preserve the yaw so the next step still goes where the walk intended.
export function watchEndGaze(bot: Bot): void {
  bot.on("physicsTick", () => {
    if (!/the_end$/.test(String(bot.game?.dimension)) || !bot.entity || bot.health <= 0) return;
    const { yaw, pitch } = bot.entity;
    const walking = bot.pathfinder.isMoving() && Math.abs(pitch) < 0.01;
    const next = walking ? -Math.PI / 3 : pitch;
    const horizontal = Math.cos(next);
    const direction = new Vec3(-Math.sin(yaw) * horizontal, Math.sin(next), -Math.cos(yaw) * horizontal);
    if (facesEnderman(bot, direction)) {
      void bot.look(yaw, -Math.PI / 2, true);
    } else if (walking) {
      void bot.look(yaw, next, true);
    }
  });
}
