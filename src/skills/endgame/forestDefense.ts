// The roof keeps endermen out but a ghast can fire under it from the side.
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import { canSeePoint, type SightWorld } from "../../actions/sight";
import { bot } from "../../core/body";
import { atMeal, fighting } from "../../core/plugins";
import { equipItem, hitEntity, lookAt, stopUsingItem, useHeldItem } from "../../core/primitives";
import { isAnyReflexActive } from "../../core/reflexes";
import type { Platform } from "./forestPlatform";
import { count } from "./state";

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const eyes = () => bot.entity.position.offset(0, 1.62, 0);
const middle = (e: Entity) => e.position.offset(0, e.height / 2, 0);
const visible = (p: Vec3) => canSeePoint(bot.world as unknown as SightWorld, eyes(), p, 64);

// Spawn velocity can be zero. Use the direction between consecutive
// position reports once the projectile starts moving.
function incoming(ball: Entity, direction: Vec3): boolean {
  const toUs = bot.entity.position.offset(0, 1, 0).minus(middle(ball));
  if (toUs.norm() > 20 || !visible(middle(ball))) return false;
  if (!direction.norm()) return toUs.norm() < 5;
  const axis = direction.unit();
  const along = axis.dot(toUs);
  return along > 0 && toUs.minus(axis.scaled(along)).norm() <= 3;
}

// Check the rising part of the shot too. A straight sight line can
// pass under the low roof while an arrow would hit it.
function aim(ghast: Entity): Vec3 | null {
  const from = eyes();
  const target = middle(ghast);
  const distance = target.distanceTo(from);
  if (!ghast.isValid || distance > 64 || !visible(target)) return null;
  const drop = distance ** 2 / 360;
  const delta = target.minus(from);
  let previous = from;
  for (let i = 1; i <= 8; i++) {
    const t = i / 8;
    const p = from.plus(delta.scaled(t)).offset(0, drop * t * (1 - t), 0);
    if (!canSeePoint(bot.world as unknown as SightWorld, previous, p, 16)) return null;
    previous = p;
  }
  return target.offset(0, drop, 0);
}

export function watchGhasts(plan: Platform, running: () => boolean, arm: () => Promise<boolean | undefined>) {
  const connection = bot;
  const floor = plan.rows.flat();
  let blast = false;
  let warned = false;
  let nextShot = 0;
  const tracks = new Map<Entity, { last: Vec3; direction: Vec3; time: number }>();
  const track = (e: Entity) => {
    if (e.name !== "fireball") return;
    const old = tracks.get(e);
    if (old?.last.equals(e.position)) return;
    const time = Date.now();
    const ticks = old ? Math.max(1, (time - old.time) / 50) : 1;
    const direction = old ? e.position.minus(old.last).scaled(1 / ticks) : e.velocity.clone();
    tracks.set(e, { last: e.position.clone(), direction, time });
  };
  const gone = (e: Entity) => { tracks.delete(e); };
  const exploded = (packet: unknown) => {
    const p = packet as { x: number; y: number; z: number };
    const at = new Vec3(p.x, p.y, p.z);
    if (floor.some(q => q.distanceTo(at) < 4) || bot.entity.position.distanceTo(at) < 6) {
      blast = true;
      console.log(`Warped forest: blast by the platform at ${at.floored()}.`);
    }
  };
  Object.values(connection.entities).forEach(track);
  connection.on("entitySpawn", track);
  connection.on("entityMoved", track);
  connection.on("entityGone", gone);
  connection._client.on("explosion", exploded);
  const close = () => {
    connection.off("entitySpawn", track);
    connection.off("entityMoved", track);
    connection.off("entityGone", gone);
    connection._client.off("explosion", exploded);
  };

  const free = () => running() && !isAnyReflexActive() && !atMeal();
  const fireball = () => {
    let nearest: Entity | undefined;
    for (const [ball, path] of tracks) {
      if (ball.isValid && incoming(ball, path.direction) &&
        (!nearest || ball.position.distanceTo(eyes()) < nearest.position.distanceTo(eyes()))) nearest = ball;
    }
    return nearest;
  };
  const ghast = () => Object.values(bot.entities)
    .filter(e => e.name === "ghast" && e.isValid && visible(middle(e)))
    .sort((a, b) => a.position.distanceTo(eyes()) - b.position.distanceTo(eyes()))[0];
  const pending = (canShoot = true) => {
    if (!free()) return false;
    if (blast || fireball()) warned = true;
    if (!warned && canShoot && Date.now() >= nextShot) {
      const target = ghast();
      if (target && aim(target)) warned = true;
    }
    return warned;
  };

  async function deflect(ball: Entity) {
    if (!await arm() || !free()) return false;
    console.log(`Warped forest: tracking incoming fireball ${ball.id} from ${middle(ball).floored()}.`);
    fighting.lower();
    const until = Date.now() + 1800;
    let swung = false;
    while (free() && Date.now() < until && fireball() === ball) {
      // The server sends a deflected fireball along the player's gaze.
      // Turn early so the look has reached the server before the swing.
      await lookAt(middle(ball));
      await sleep(50);
      if (!free() || !ball.isValid || !bot.heldItem?.name.endsWith("_sword")) break;
      const path = tracks.get(ball);
      if (!path) break;
      if (!incoming(ball, path.direction)) {
        if (swung && path.direction.dot(middle(ball).minus(eyes())) > 0)
          console.log("Warped forest: fireball moving away after the swing.");
        break;
      }
      // Position reports can skip ticks. Estimate its position between
      // them, without changing the entity that mineflayer tracks.
      const ticks = Math.min(10, (Date.now() - path.time) / 50);
      const predicted = middle(ball).plus(path.direction.scaled(ticks));
      if (predicted.distanceTo(eyes()) <= 3.4 && visible(predicted)) {
        hitEntity(ball);
        if (!swung) console.log("Warped forest: swung at an incoming fireball.");
        swung = true;
      }
    }
    return true;
  }

  async function shoot(target: Entity) {
    if (!count("arrow") || !count("bow") || !aim(target)) return false;
    fighting.lower();
    if (!(await equipItem("bow")).ok || !free() || fireball()) return false;
    await lookAt(middle(target));
    if (!free() || fireball() || bot.heldItem?.name !== "bow") return false;
    const before = count("arrow");
    useHeldItem();
    try {
      for (const end = Date.now() + 1100; Date.now() < end; ) {
        if (!free() || blast || fireball() || !target.isValid || bot.heldItem?.name !== "bow") return false;
        await sleep(40);
      }
      const point = aim(target);
      if (!point || !free() || fireball()) return false;
      await lookAt(point);
      await sleep(60);
      if (!free() || blast || fireball() || !target.isValid || !aim(target) || bot.heldItem?.name !== "bow") return false;
      stopUsingItem();
      await sleep(100);
      const fired = count("arrow") < before;
      console.log(`Warped forest: bow at ghast ${target.id}, arrow used ${fired}.`);
      return fired;
    } finally {
      // Switch away to cancel a draw when a fireball is coming.
      if (free()) await arm();
    }
  }

  async function respond(recover: () => Promise<boolean>) {
    warned = false;
    const until = Date.now() + 9000;
    let shots = 0;
    let retreat = blast;
    while (free() && Date.now() < until) {
      const ball = fireball();
      if (ball) {
        if (!await deflect(ball)) break;
        continue;
      }
      if (blast || shots >= 3) break;
      const target = ghast();
      if (!target) break;
      if (!await shoot(target)) {
        if (fireball()) continue;
        retreat = true;
        break;
      }
      shots++;
      // Allow the last arrow to arrive before spending another.
      for (const end = Date.now() + 900; free() && Date.now() < end && !blast && !fireball() && target.isValid; )
        await sleep(50);
    }
    if (!running()) return false;
    retreat ||= blast || !!ghast() || !!fireball();
    if (!retreat) return true;
    blast = false;
    const ok = await recover();
    nextShot = Date.now() + 5000;
    return ok;
  }
  return { pending, respond, close };
}
