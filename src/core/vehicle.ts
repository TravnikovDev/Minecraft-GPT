// Path: src/core/vehicle.ts
// Getting out of a boat (or off anything it rides), as the server tells it.
// When it gets out, the server sends the boat's riders without it; mineflayer
// only looks at a list it's in, and its other way (the boat gone) listens for
// an event the connection never sends. So it stayed "in the boat" for good:
// doors weren't opened any more (core/doors skips them while it rides) and its
// walks from the water went wrong. Here it's out when it isn't among them.

import type { Bot } from "mineflayer";
import { onLogin } from "./body";

/** True when a set of riders says `bot` got out of what it rides: the same vehicle, without it. Pure. */
export const gotOut = (ridesId: number | undefined, me: number | undefined, vehicleId: number, riders: number[]): boolean =>
  ridesId !== undefined && me !== undefined && vehicleId === ridesId && !riders.includes(me);

/** Keeps `bot.vehicle` right: out when it's no longer among the riders, or what it rode is gone. */
export function watchRiding(bot: Bot): void {
  // The server moves the chicken. Mineflayer links the zombie to it but
  // leaves the rider at its old coordinates, out of reach of a sword.
  const jockeys = new Map<number, number>();
  const moveRider = (id: number): void => {
    const riderId = jockeys.get(id);
    if (riderId === undefined) return;
    const mount = bot.entities[id];
    const rider = bot.entities[riderId];
    if (!mount || !rider || rider.vehicle !== mount) {
      jockeys.delete(id);
      return;
    }
    const { x, y, z } = mount.position;
    rider.position.set(x, y + mount.height / 2, z);
  };
  bot.on("entityMoved", (entity) => {
    if (jockeys.size) moveRider(entity.id);
  });
  const out = (): void => {
    const vehicle = bot.vehicle;
    if (!vehicle) return;
    (bot as unknown as { vehicle: unknown }).vehicle = null;
    bot.emit("dismount", vehicle);
  };
  bot._client.on("set_passengers", ({ entityId, passengers }: { entityId: number; passengers: number[] }) => {
    if (gotOut(bot.vehicle?.id, bot.entity?.id, entityId, passengers ?? [])) out();
    jockeys.delete(entityId);
    if (bot.entities[entityId]?.name !== "chicken") return;
    const rider = passengers?.find((id) => bot.entities[id]?.name === "zombie");
    if (rider !== undefined) {
      jockeys.set(entityId, rider);
      moveRider(entityId);
    }
  });
  bot.on("entityGone", (entity) => {
    jockeys.delete(entity.id);
    if (entity.vehicle && jockeys.get(entity.vehicle.id) === entity.id) jockeys.delete(entity.vehicle.id);
    if (bot.vehicle && entity.id === bot.vehicle.id) out();
  });
}

onLogin(watchRiding);
