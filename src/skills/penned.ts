// Path: src/skills/penned.ts
// Which columns its animal pens take (skills/pens): hunting and ground work
// keep off them without loading the rest.

import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { getPlaces, type Place, updateMemory } from "../managers/persistenceManager";

// Inside 7 by 7; the fence on the ring round that
export const PEN_HALF = 3;
export const PEN_RING = PEN_HALF + 1;

/** True for a column of a pen's inside (or with `reach`, its fence too). Pure. */
export const inPen = (pen: { x: number; z: number }, p: { x: number; z: number }, reach = PEN_HALF): boolean =>
  Math.max(Math.abs(Math.floor(p.x) - pen.x), Math.abs(Math.floor(p.z) - pen.z)) <= reach;

/** True for an animal standing in one of its pens: never hunted. */
export const penned = (e: { position: { x: number; z: number } }): boolean =>
  getPlaces("pen").some((pen) => pen.dimension === "overworld" && inPen(pen, e.position));

/** A pair must be together. Two single animals behind separate gates cannot breed. */
function seenPairs(pen: Place): string[] {
  const counts = new Map<string, number>();
  for (const e of Object.values(bot.entities)) {
    if (!e.isValid || !e.name || !inPen(pen, e.position) || Math.abs(e.position.y - pen.y - 1) > 2) continue;
    const baby = bot.registry.entitiesByName[e.name]?.metadataKeys?.indexOf("baby") ?? -1;
    if (baby < 0 || e.metadata?.[baby]) continue;
    counts.set(e.name, (counts.get(e.name) ?? 0) + 1);
  }
  return [...counts].filter(([, n]) => n >= 2).map(([name]) => name).sort();
}

let nextCount = 0;

/** A breeding flock must be in one finished pen. Use the last count only out of sight. */
export function chickenPenReady(): boolean {
  return getPlaces("pen").some((p) => {
    if (p.dimension !== "overworld" || !p.details?.["built"] || !p.details["chickenPairFed"]) return false;
    const at = new Vec3(p.x, p.y, p.z);
    if (bot.game?.dimension === "overworld" && bot.entity?.position.distanceTo(at) <= 48 && bot.blockAt(at)) {
      return seenPairs(p).includes("chicken");
    }
    const pairs = p.details["pairs"];
    return Array.isArray(pairs) && pairs.includes("chicken");
  });
}

/** Remember the pairs at home so leaving entity range doesn't bring wild hunts back. */
export async function rememberPairs(): Promise<void> {
  if (bot.game.dimension !== "overworld" || Date.now() < nextCount) return;
  nextCount = Date.now() + 5_000;
  let changed = false;
  const places = getPlaces().map((p) => {
    if (p.kind !== "pen" || p.dimension !== "overworld" || p.details?.["built"] === false) return p;
    const at = new Vec3(p.x, p.y, p.z);
    if (bot.entity.position.distanceTo(at) > 48 || !bot.blockAt(at)) return p;
    const pairs = seenPairs(p);
    if (JSON.stringify(pairs) === JSON.stringify(p.details?.["pairs"] ?? [])) return p;
    changed = true;
    return { ...p, details: { ...p.details, pairs } };
  });
  if (changed) await updateMemory({ places });
}

export function breedingPairs(): Set<string> {
  const pairs = new Set<string>();
  for (const pen of getPlaces("pen")) {
    if (pen.dimension !== "overworld" || pen.details?.["built"] === false) continue;
    const saved = pen.details?.["pairs"];
    if (Array.isArray(saved)) for (const name of saved) if (typeof name === "string") pairs.add(name);
    if (bot.game?.dimension === "overworld") for (const name of seenPairs(pen)) pairs.add(name);
  }
  return pairs;
}
