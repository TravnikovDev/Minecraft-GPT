// Path: src/actions/ownerAttackers.ts
// What has attacked the owner lately. The fight reflex and the guard role
// both defend them from it, whatever the bot is doing and whether the mob is
// neutral or not (a zombified piglin that hits them has started the fight).
// By the game's own word of who hit whom (damage_event's source: for an
// arrow, the one who shot it); without one, the hostile mob right by them.

import type { Entity } from "prismarine-entity";
import { bot } from "../core/body";
import { catalog } from "../core/catalog";
import { OWNER_USERNAME } from "../config/env";
import { isNeutralNow } from "./combat";

// Kept this long after its last hit
const REMEMBER_MS = 20_000;
// With no source given, a mob this close to them is the one
const RIGHT_BY = 4;

const hitOwner = new Map<number, number>();
const watching = new WeakSet<object>();

/** The owner's entity, when the bot can see them. */
export const ownerEntity = (): Entity | null => bot.players[OWNER_USERNAME]?.entity ?? null;

/** Starts noting what hits the owner (once per connection; safe to call often). */
export function watchOwnerAttackers(): void {
  if (watching.has(bot)) return;
  watching.add(bot);
  hitOwner.clear();
  bot.on("entityHurt", (entity: Entity, source?: Entity) => {
    const owner = ownerEntity();
    if (!owner || entity?.id !== owner.id) return;
    const by =
      source && source.type !== "player" && source !== bot.entity
        ? source
        : Object.values(bot.entities)
            .filter((e) => e.type !== "player" && e !== bot.entity && e.name && e.position.distanceTo(owner.position) <= RIGHT_BY && catalog().isHostile(e.name) && !isNeutralNow(e.name, false))
            .sort((a, b) => a.position.distanceTo(owner.position) - b.position.distanceTo(owner.position))[0];
    // (a creeper is the creeper reflex's, never fought in melee)
    if (!by || by.name === "creeper") return;
    const first = (hitOwner.get(by.id) ?? 0) < Date.now();
    hitOwner.set(by.id, Date.now() + REMEMBER_MS);
    if (first) console.log(`Owner attacked by ${by.name} (${by.position.distanceTo(bot.entity.position).toFixed(1)} blocks from me).`);
  });
}

/** True for a mob that hit the owner in the last REMEMBER_MS. */
export function hitTheOwner(e: Entity): boolean {
  return (hitOwner.get(e.id) ?? 0) > Date.now();
}

// What it never takes on for the owner: an iron golem (it only hits someone
// who hurt it or a villager, and kills the bot in two hits), and bosses
const TOO_STRONG = /^(iron_golem|warden|wither|ender_dragon|elder_guardian|ravager)$/;

/** The mobs that hit the owner lately and are still about, within `range` of the bot, nearest first. */
export function ownerAttackers(range: number): Entity[] {
  const now = Date.now();
  const me = bot.entity?.position;
  if (!me) return [];
  const out: Entity[] = [];
  for (const [id, until] of hitOwner) {
    if (until <= now) {
      hitOwner.delete(id);
      continue;
    }
    const e = bot.entities[id];
    if (!e || !e.isValid || e.position.distanceTo(me) > range || TOO_STRONG.test(e.name ?? "")) continue;
    out.push(e);
  }
  return out.sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me));
}
