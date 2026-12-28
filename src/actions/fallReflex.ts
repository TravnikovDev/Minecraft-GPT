// Path: src/actions/fallReflex.ts
import { Vec3 } from "vec3";
import { bot, listen, onConnectionEnd } from "../core/body";
import { mayUse } from "../core/leases";
import { fighting, pathing, takeOverBody } from "../core/plugins";
import { cancelBowDraw, equipItem, faceNow, stopUsingItem, useHeldItem, useHeldItemToward } from "../core/primitives";
import { asReflex, setReflexActive } from "../core/reflexes";

const REACH = 4.5;
const MIN_DROP = 5;
const air = (name: string | undefined) => name === "air" || name === "cave_air" || name === "void_air";

// Once the keys are up, project the next few ticks with the same gravity
// and air drag as prismarine-physics. Visit every crossed layer, even when
// falling several blocks per tick. Unknown ground is never a target.
export function landingCell(position: Vec3, velocity: Vec3, cell: (p: Vec3) => "air" | "floor" | "other"): Vec3 | null {
  let { x, y, z } = position;
  let { x: vx, y: vy, z: vz } = velocity;
  for (let tick = 0; tick < 12 && vy < 0; tick++) {
    x += vx;
    z += vz;
    for (let h = Math.floor(y); h >= Math.floor(y + vy); h--) {
      const p = new Vec3(Math.floor(x), h, Math.floor(z));
      const kind = cell(p);
      if (kind === "air") continue;
      const above = p.offset(0, 1, 0);
      return kind === "floor" && above.y <= y && cell(above) === "air" ? above : null;
    }
    y += vy;
    vy = (vy - 0.08) * Math.fround(0.98);
    vx *= 0.91;
    vz *= 0.91;
  }
  return null;
}

function ground(p: Vec3): "air" | "floor" | "other" {
  const block = bot.blockAt(p, false);
  if (!block) return "other";
  if (air(block.name)) return "air";
  if (/magma|campfire|cactus|powder_snow|slime_block|_leaves|_ice/.test(block.name)) return "other";
  return block.shapes.some(([x, y, z, a, b, c]) => x === 0 && y === 0 && z === 0 && a === 1 && b === 1 && c === 1) ? "floor" : "other";
}

// Check the actual look after all other turn handlers have run.
function aimedAt(p: Vec3): boolean {
  const { position, pitch, yaw } = bot.entity;
  const eyes = position.offset(0, (bot.entity as { eyeHeight?: number }).eyeHeight ?? 1.62, 0);
  const horizontal = Math.cos(pitch);
  const ray = new Vec3(-Math.sin(yaw) * horizontal, Math.sin(pitch), -Math.cos(yaw) * horizontal);
  const hit = bot.world.raycast(eyes, ray, REACH);
  return !!hit && hit.face === 1 && hit.intersect.offset(0, 0.001, 0).floored().equals(p) && eyes.distanceTo(hit.intersect) <= REACH;
}

let active = false;
export const isFallReflexActive = (): boolean => active;

export function registerFallReflex(): void {
  const connection = bot;
  active = false;
  let startY: number | null = null;
  let aim: Vec3 | null = null;
  let poured: Vec3 | null = null;
  let settled = 0;
  let collecting = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;

  function finish(): void {
    startY = aim = poured = null;
    settled = 0;
    collecting = false;
    clearTimeout(timeout);
    if (!active || connection !== bot) return;
    active = false;
    setReflexActive("fall", false);
    pathing.resumeAfterReflex();
  }

  function canCollect(p: Vec3): boolean {
    if (connection !== bot || poured !== p || bot.health <= 0 || !bot.entity?.onGround ||
        !bot.entity.position.floored().equals(p) || bot.heldItem?.name !== "bucket") return false;
    const source = bot.blockAt(p);
    return source?.name === "water" && Number(source.getProperties()["level"]) === 0 && ground(p.offset(0, -1, 0)) === "floor";
  }

  function tick(): void {
    aim = null;
    const e = bot.entity;
    if (connection !== bot || !e || bot.health <= 0 || bot.vehicle || bot.game.gameMode !== "survival" ||
        !/^(minecraft:)?(overworld|the_end)$/.test(String(bot.game.dimension))) return finish();
    if (active && (pathing.hasGoal() || fighting.target())) {
      pathing.takeOver();
      fighting.stop();
    }
    if (poured) {
      if (collecting) return;
      if (!e.onGround) { settled = 0; return; }
      // Wait for both the source and the empty bucket from the server.
      if (++settled > 10) return finish();
      const p = poured;
      if (settled < 2 || !canCollect(p)) return;
      collecting = true;
      void useHeldItemToward(p.offset(0.5, 0.3, 0.5), () => canCollect(p) && aimedAt(p))
        .catch(error => console.error("Fall: collecting water failed", error))
        .finally(() => { if (poured === p) finish(); });
      return;
    }
    const state = e as { isInWater?: boolean; isInLava?: boolean; elytraFlying?: boolean };
    if (e.onGround || state.isInWater || state.isInLava || state.elytraFlying || e.velocity.y >= -0.1) return finish();
    startY ??= e.position.y;
    if (e.velocity.y > -0.45 || startY - e.position.y < 1) return;
    if (!active && !bot.inventory.items().some(i => i.name === "water_bucket")) return;
    const p = landingCell(e.position, e.velocity, ground);
    // The first sample comes just after the feet leave the ground.
    if (!p || startY - p.y < MIN_DROP - 0.25) return;
    if (!active) {
      setReflexActive("fall", true);
      active = true;
      timeout = setTimeout(finish, 2200);
      if (!mayUse("hands") || !mayUse("movement")) return finish();
      takeOverBody();
      fighting.stop();
      cancelBowDraw();
      stopUsingItem();
      void equipItem("water_bucket").catch(error => console.error("Fall: bucket equip failed", error));
      console.log("Fall: getting the water bucket ready.");
    }
    aim = p;
    faceNow(p.offset(0.5, 0, 0.5));
  }

  // physicsTick precedes the position packet. Mineflayer emits move just
  // after sending it. A two-tick wait here can outlast the entire throw.
  function pour(): void {
    const p = aim;
    aim = null;
    if (!p || !active || connection !== bot || bot.health <= 0 || bot.entity.onGround ||
        bot.heldItem?.name !== "water_bucket" || ground(p) !== "air" || !aimedAt(p)) return;
    poured = p;
    useHeldItem();
    console.log(`Fall: tried water at ${p}.`);
  }

  listen(connection, "physicsTick", () => asReflex("fall", tick));
  listen(connection, "move", () => asReflex("fall", pour));
  for (const event of ["death", "respawn", "forcedMove"]) listen(connection, event, finish);
  onConnectionEnd(connection, finish);
}
