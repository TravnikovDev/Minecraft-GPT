import type { Entity } from "prismarine-entity";
import { bot } from "./body";

// A fireball's cloud grows. The cloud under a perched dragon has a
// different radius. Leave room for the player's width and the next step.
export function breathClearance(e: Entity): number {
  const index = bot.registry.entitiesByName["area_effect_cloud"]?.metadataKeys?.indexOf("radius") ?? -1;
  const radius = Number(e.metadata?.[index]);
  return Number.isFinite(radius) && radius > 0 ? radius + 1.25 : 8;
}
