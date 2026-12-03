// Path: src/core/oreBiomes.ts
// Where ore trips go: only where ore lies open. Stone mountains first
// (stony and jagged peaks, windswept hills: bare stone, coal and iron high
// up, emeralds only there), badlands for their extra gold, and open land
// where ore shows on cliffs and slopes (plains, meadows, savannas, deserts,
// shores). Never forests, jungles or swamps: trees and plants cover the
// ground, nothing shows, and their tree tops are a fall. A biome not known
// (the land isn't loaded) doesn't stop anything. Pure but for biomeAt.

import { Vec3 } from "vec3";
import { bot } from "./body";

/** Mountains: the most ore open to the sky, and the only emeralds. */
const MOUNTAINS = /^(stony_peaks|jagged_peaks|frozen_peaks|snowy_slopes|windswept_hills|windswept_gravelly_hills|windswept_forest|windswept_savanna)$/;
/** Badlands: extra gold up top. */
const BADLANDS = /^(badlands|eroded_badlands|wooded_badlands)$/;
/** Open land: what shows on its cliffs and slopes. */
const OPEN = /^(plains|sunflower_plains|snowy_plains|ice_spikes|meadow|savanna|savanna_plateau|desert|beach|snowy_beach|stony_shore|river|frozen_river)$/;

/** True for a biome an ore trip may go to (see the file's header). Pure. */
export const oreBiome = (biome: string | null): boolean => biome === null || MOUNTAINS.test(biome) || BADLANDS.test(biome) || OPEN.test(biome);

/** How much more a spot's ore is worth for where it is: mountains for coal, iron and emeralds, badlands for gold. Pure. */
export function biomeBonus(biome: string | null, kinds: string[]): number {
  if (biome && MOUNTAINS.test(biome) && kinds.some((k) => /^(coal|iron|emerald|copper)$/.test(k))) return 1.5;
  if (biome && BADLANDS.test(biome) && kinds.includes("gold")) return 1.5;
  return 1;
}

/** True up on a mountain (its ore may be higher than its home's ground). Pure. */
export const mountainBiome = (biome: string | null): boolean => biome !== null && MOUNTAINS.test(biome);

/** A biome's name at a place, or null where it isn't known. */
export function biomeAt(p: { x: number; y: number; z: number }): string | null {
  const biomes = bot.registry.biomes as unknown as Record<number, { name?: string } | undefined>;
  try {
    const b = bot.blockAt(new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)))?.biome;
    return (b && (b.name || biomes[b.id]?.name)) || null;
  } catch {
    return null;
  }
}

// The way there is looked at this often
const ALONG = 16;

/**
 * True when the straight way from `from` to `to` runs mostly through biomes
 * ore trips keep out of (forests, jungles, swamps), by the land that's known
 * on it. `at`: the biome at a place. Pure but for `at`.
 */
export function wayThroughWoods(from: { x: number; y: number; z: number }, to: { x: number; y: number; z: number }, at: (p: { x: number; y: number; z: number }) => string | null = biomeAt): boolean {
  const d = Math.hypot(to.x - from.x, to.z - from.z);
  const n = Math.max(1, Math.floor(d / ALONG));
  let known = 0;
  let woods = 0;
  for (let i = 1; i <= n; i++) {
    const f = i / n;
    const b = at({ x: from.x + (to.x - from.x) * f, y: from.y + (to.y - from.y) * f, z: from.z + (to.z - from.z) * f });
    if (b === null) continue;
    known++;
    if (!oreBiome(b)) woods++;
  }
  return known > 0 && woods * 2 > known;
}
