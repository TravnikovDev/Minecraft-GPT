// Path: src/skills/gearUp.ts
// Its tools back after losing them (a death): the best it can make from
// what it owns, in its bag and its chests, never wooden while it owns the
// stone for better. Diamond if it owns the diamonds, iron if it owns the
// iron (raw iron is smelted), stone from the cobblestone in its chests,
// wooden only with nothing else.

import { keepNear } from "../actions/goToKnown";
import { bot } from "../core/body";
import { catalog } from "../core/catalog";

type Tool = "pickaxe" | "sword";

// What each tier of a tool takes of its material
const COST: Record<Tool, { diamond: number; iron: number; stone: number }> = {
  pickaxe: { diamond: 3, iron: 3, stone: 3 },
  sword: { diamond: 2, iron: 2, stone: 1 },
};

export type Owned = { diamond: number; iron: number; stone: number };

/** The best material it can make a tool of from what it owns. Pure. */
export function bestTier(tool: Tool, owned: Owned): "diamond" | "iron" | "stone" | "wooden" {
  const c = COST[tool];
  if (owned.diamond >= c.diamond) return "diamond";
  if (owned.iron >= c.iron) return "iron";
  if (owned.stone >= c.stone) return "stone";
  return "wooden";
}

const has = (tool: Tool): boolean => bot.inventory.items().some((i) => catalog().toolKind(i.name) === tool);

/**
 * A pickaxe and a sword, each the best it can make from what it owns (bag
 * and chests), for the ones it lacks. True when it has both afterwards.
 */
export const gearUp = (): Promise<boolean> => keepNear(GEAR_REACH, makeGear);
// In its bag and its chests near (home, or a floor of its mine): nothing it
// would have to go mining for or fetch from far off
const GEAR_REACH = 32;

async function makeGear(): Promise<boolean> {
  const { makeFromIron, makeDiamondGear } = await import("./milestones");
  const { storedNear, takeItems } = await import("../actions/storage");
  const owned = (names: string[]): number =>
    names.reduce((n, name) => n + bot.inventory.items().filter((i) => i.name === name).reduce((m, i) => m + i.count, 0) + storedNear(name), 0);
  const { acquire } = await import("./acquire");
  const { liveWorld } = await import("./world");
  for (const tool of ["pickaxe", "sword"] as const) {
    if (has(tool)) continue;
    const own: Owned = {
      diamond: owned(["diamond"]),
      iron: owned(["iron_ingot", "raw_iron"]),
      stone: owned(["cobblestone", "cobbled_deepslate", "blackstone"]),
    };
    const tier = bestTier(tool, own);
    const item = `${tier}_${tool}`;
    console.log(`Gear: no ${tool}; making ${item.replace(/_/g, " ")} from what I own.`);
    if (tier === "diamond") {
      const made = await makeDiamondGear(item);
      if (made.ok && has(tool)) continue;
    }
    if (tier === "diamond" || tier === "iron") {
      if (own.iron >= COST[tool].iron) {
        const made = await makeFromIron([[`iron_${tool}`, COST[tool].iron]]);
        if (made.ok && has(tool)) continue;
      }
    }
    // Stone: the cobblestone in its chests taken first (crafting only uses what it carries)
    if (own.stone >= COST[tool].stone) {
      const carried = bot.inventory.items().filter((i) => /^(cobblestone|cobbled_deepslate|blackstone)$/.test(i.name)).reduce((n, i) => n + i.count, 0);
      if (carried < COST[tool].stone) await takeItems([{ name: "cobblestone", count: 8 }], true);
      if ((await acquire(`stone_${tool}`, 1, liveWorld)).ok && has(tool)) continue;
    }
    await acquire(`wooden_${tool}`, 1, liveWorld);
  }
  return has("pickaxe") && has("sword");
}
