// Path: src/skills/world.ts
// The live game behind acquire (skills/acquire.ts): what it carries, the craft
// planner, crafting, and the sources of raw materials (trees, stone, sheep,
// coal). Kept apart so the planner itself can be tested with a fake world.

import { breedingPairs } from "./penned";
import { coalFromOutside, mayGoOutForCoal } from "./coalTrip";
import { Vec3 } from "vec3";
import { bot } from "../core/body";
import { catalog } from "../core/catalog";
import { fail, ok, type ActionResult } from "../core/result";
import { craftNow, planCraft } from "../actions/craftPlanner";
import { gatherWood } from "../actions/gatherWood";
import type { AcquireWorld, Source } from "./acquire";
import { carried, hasTableAccess, shelter, TIER, toolTier } from "./capabilities";
import { longTripsWait, NEAR_TRIP } from "../actions/goToKnown";
import { inventoryFull, storedInReach, storedNear } from "../actions/storage";
import { pickaxeFor, smeltedFrom, STANDS_IN_FOR } from "./techTree";
import { mobsOut, workingTime } from "../core/daylight";
import { ovensFor } from "../actions/furnaces";
import { isFuelKind } from "../actions/fuel";
import { isBlastInput } from "../core/ore";

import { dimensionNow, noLavaLately } from "./endgame/state";

// A lava trip that found no lava it could get to safely: none again for a game day
const NO_LAVA_WAIT_MS = 20 * 60_000;
let noLavaUntil = 0;

/** True when every recipe for the item needs a crafting table (3x3). */
function needsTable(item: string): boolean {
  const id = bot.registry.itemsByName[item]?.id;
  if (id === undefined) return false;
  const recipes = bot.recipesAll(id, null, true) as { requiresTable?: boolean }[];
  return recipes.length > 0 && recipes.every((r) => r.requiresTable);
}

/** True at night, when spiders are out (the hours a bed works). */
const spidersOut = (): boolean => {
  const t = bot.time?.timeOfDay ?? 0;
  return t >= 12_542 && t <= 23_459;
};
const got = (before: number, after: number, what: string): ActionResult => (after > before ? ok() : fail("missing_items", `found no ${what}`));

/** As `got`, but with none gained the real failure comes through (its mine not ready, say), not "found none". */
const gotOr = (result: ActionResult, before: number, after: number, what: string): ActionResult => (after > before || result.ok ? got(before, after, what) : result);

/** The pickaxe an ore takes, when it has none that good. */
const pickaxeNeeded = (m: string): { item: string; count: number }[] => {
  const pickaxe = pickaxeFor(m, catalog());
  return pickaxe && toolTier("pickaxe") < catalog().toolTier(pickaxe) ? [{ item: pickaxe, count: 1 }] : [];
};

/** In sight, or down its mine with a stone pickaxe (skills/mine mineFor). */
const mineOre = async (m: string, count: number, stopWhen?: () => boolean): Promise<ActionResult> => {
  const before = carried(m);
  const { mineFor } = await import("./mine");
  return gotOr(await mineFor(m, count, stopWhen), before, carried(m), m.replace(/_/g, " "));
};

// Logs at hand that are enough to make charcoal on a night with no trips to the trees
const LOGS_FOR_CHARCOAL = 16;

/** Where raw materials come from, in the order they're tried. */
export const SOURCES: Source[] = [
  {
    // What its own chests hold (ones it placed, or in its shelter; never the
    // owner's) comes first, like a player: it lost its
    // pickaxes and wanted cobblestone for new ones, with a pile of it at
    // home, and "didn't know how to get cobblestone"
    name: "taking from my chests",
    // (near enough to be worth the trip for it; further off: the last source)
    gets: (m) => storedInReach(m) > 0,
    run: async (m, count) => {
      const before = carried(m);
      const { takeItems } = await import("../actions/storage");
      const { makeRoom } = await import("../actions/overflow");
      // A full bag makes room first (cheap stuff into the chests, clutter
      // out), never off to the trees instead (game test: 19 of its 20 logs,
      // its bag full, "no room" at the chest twice, and it went out to cut
      // a tree with its chests full of logs)
      const room = () => makeRoom(`take ${m.replace(/_/g, " ")} from my chests`, [m]);
      if (!(await room())) return fail("full", `no room to take ${m}`);
      const took = await takeItems([{ name: m, count }], true);
      if (took?.full && (await room())) await takeItems([{ name: m, count: count - (carried(m) - before) }], true);
      if (took?.full && carried(m) <= before && inventoryFull()) return fail("full", `no room to take ${m}`);
      return got(before, carried(m), `${m.replace(/_/g, " ")} in my chests`);
    },
  },
  {
    name: "chopping trees",
    collects: true,
    // (bamboo blocks are made of bamboo: no tree gives them)
    gets: (m) => m === "logs" || (catalog().isLog(m) && !/bamboo/.test(m)),
    run: async (_m, count) => {
      // Trees are out in the open: not after sunset (night work, a torch or
      // a shield made at home, mustn't walk it out to a forest: review)
      if (!workingTime()) {
        return fail("refused", "it's night; the trees wait for the morning");
      }
      // Nor at night with nothing to fight with (back from a death): out
      // among the mobs for its first wood it died again, respawn after respawn
      if (mobsOut() && toolTier("sword") < TIER.wooden && toolTier("axe") < TIER.wooden) {
        return fail("held_back", "it's night and I have nothing to fight with; the trees wait for the morning");
      }
      const before = carried("logs");
      await gatherWood(Math.max(count, 2), 64);
      return got(before, carried("logs"), "trees");
    },
  },
  {
    name: "mining stone",
    collects: true,
    gets: (m) => m === "cobblestone",
    // A pickaxe first (any: wood mines stone)
    needs: () => (toolTier("pickaxe") >= TIER.wooden ? [] : [{ item: "wooden_pickaxe", count: 1 }]),
    run: async (_m, count) => {
      const before = carried("cobblestone");
      // The owner's rules (skills/mine mineFor): in sight, the first mine
      // stairs, or the mine; never a hole wherever it stands
      const { mineFor } = await import("./mine");
      return gotOr(await mineFor("cobblestone", count), before, carried("cobblestone"), "stone");
    },
  },
  {
    // Flint drops from gravel now and then (a player digs gravel until it does)
    name: "breaking gravel",
    collects: true,
    gets: (m) => m === "flint",
    run: async (_m, count) => {
      const before = carried("flint");
      const { collectBlock, MINE_LEASH } = await import("../actions/collectBlock");
      // About one in ten gravel gives flint; a few rounds of digging, all one
      // job (down in its mine: from one spot, within one limit)
      const job = { from: bot.entity.position.clone(), until: Date.now() + MINE_LEASH.ms };
      for (let round = 0; round < 4 && carried("flint") < before + count; round++) {
        if ((await collectBlock("gravel", 8, 32, job)) === 0) break;
      }
      return got(before, carried("flint"), "flint in the gravel");
    },
  },
  {
    name: "hunting sheep",
    collects: true,
    gets: (m) => /_wool$/.test(m),
    needs: () => (toolTier("sword") >= TIER.wooden ? [] : [{ item: "wooden_sword", count: 1 }]),
    run: async (_m, count) => {
      if (breedingPairs().has("sheep")) return fail("missing_items", "waiting for surplus sheep from the pen");
      const allWool = (): number => bot.inventory.items().filter((i) => /_wool$/.test(i.name)).reduce((n, i) => n + i.count, 0);
      const before = allWool();
      // None near the shelter any more: look farther first
      const { exploreFor, inSight } = await import("./explore");
      await exploreFor("sheep", () => inSight((n) => n === "sheep"));
      // An explicit count: a general hunt leaves two of each kind to breed
      // Loaded when used: the command modules reach back to the registry, which reaches here
      const { execute: hunt } = await import("../commands/Hunting");
      await hunt({ maxDistance: 60, mobType: "sheep", count: Math.max(1, count), upTo: null, walkFar: null });
      // Any colour counts (the bed takes whichever it has 3 of); wool it already had doesn't
      return allWool() > before ? ok() : fail("missing_items", "found no sheep");
    },
  },
  {
    // Feathers for arrows: a chicken drops up to two
    name: "hunting chickens",
    collects: true,
    gets: (m) => m === "feather",
    needs: () => (toolTier("sword") >= TIER.wooden ? [] : [{ item: "wooden_sword", count: 1 }]),
    run: async (_m, count) => {
      if (breedingPairs().has("chicken")) return fail("missing_items", "waiting for surplus chickens from the pen");
      const before = carried("feather");
      const { exploreFor, inSight } = await import("./explore");
      await exploreFor("chickens", () => inSight((n) => n === "chicken"));
      // Loaded when used: the command modules reach back to the registry, which reaches here
      const { execute: hunt } = await import("../commands/Hunting");
      await hunt({ maxDistance: 60, mobType: "chicken", count: Math.max(1, count), upTo: null, walkFar: null });
      return got(before, carried("feather"), "chickens");
    },
  },
  {
    // Leather for books (its enchanting table and bookshelves): a cow drops
    // up to two; a breeding pair is left of each herd
    name: "hunting cows",
    collects: true,
    gets: (m) => m === "leather",
    needs: () => (toolTier("sword") >= TIER.wooden ? [] : [{ item: "wooden_sword", count: 1 }]),
    run: async (_m, count) => {
      if (breedingPairs().has("cow")) return fail("missing_items", "waiting for surplus cows from the pen");
      const before = carried("leather");
      const { exploreFor, inSight } = await import("./explore");
      await exploreFor("cows", () => inSight((n) => n === "cow" || n === "mooshroom"));
      // Loaded when used: the command modules reach back to the registry, which reaches here
      const { execute: hunt } = await import("../commands/Hunting");
      await hunt({ maxDistance: 60, mobType: "cow", count: Math.max(1, count), upTo: null, walkFar: null });
      return got(before, carried("leather"), "cows");
    },
  },
  {
    // Sugar cane for paper (books): it grows by the water. Cut over its
    // lowest block, which stays and grows again
    name: "cutting sugar cane",
    collects: true,
    gets: (m) => m === "sugar_cane",
    run: async (_m, count) => {
      const before = carried("sugar_cane");
      const { collectBlock } = await import("../actions/collectBlock");
      const name = (x: number, y: number, z: number): string => bot.blockAt(new Vec3(x, y, z))?.name ?? "";
      const overItsRoot = (p: { x: number; y: number; z: number }): boolean => name(p.x, p.y - 1, p.z) === "sugar_cane" && name(p.x, p.y - 2, p.z) !== "sugar_cane";
      // (each cut brings the stalk over it down too: about two a cut)
      await collectBlock("sugar_cane", Math.max(1, Math.ceil(count / 2)), 64, { only: overItsRoot });
      return got(before, carried("sugar_cane"), "sugar cane to cut");
    },
  },
  {
    // Obsidian (its enchanting table): lava from under its deepest floor,
    // cast in a niche off its tunnels, as for its portal (endgame/lavaObsidian)
    name: "making obsidian",
    // (nor for a few game days after a search found none, whatever asks for it)
    gets: (m) => m === "obsidian" && Date.now() >= noLavaUntil && !noLavaLately(),
    // (no needs: the trip packs its own gear, its diamond pickaxe left at
    // home and taken back out for the obsidian; fetched first, it was put
    // back again at once)
    run: async (_m, count) => {
      const made = await (await import("./endgame/lavaObsidian")).makeObsidian(count);
      // No lava it can get to safely: not another trip for it for a game day
      if (!made.ok && made.reason === "not_found") noLavaUntil = Date.now() + NO_LAVA_WAIT_MS;
      return made;
    },
  },
  {
    // String for a bow or a fishing rod: spiders drop it. They stay about by
    // day (neutral then) and come out at night; a stone sword at least
    name: "hunting spiders",
    collects: true,
    // (only at night: by day there are hardly any about, and it walked out
    // searching for them for most of every day; its night hunt goes for them
    // while it's short of string, skills/nightHunt)
    gets: (m) => m === "string" && spidersOut(),
    needs: () => (toolTier("sword") >= TIER.stone ? [] : [{ item: "stone_sword", count: 1 }]),
    run: async (_m, count) => {
      const before = carried("string");
      const { huntMobsFor } = await import("./mobHunt");
      // (looked at again as it goes: the time it read on waking can be the
      // night's still, and it searched the land for them all morning)
      await huntMobsFor("spider", "string", before + count, undefined, spidersOut);
      return got(before, carried("string"), "spiders");
    },
  },
  {
    // Coal shows on hillsides and cliffs: walked to first (skills/getCoal has
    // the same order: outside, charcoal, its mine)
    name: "coal from outside",
    collects: true,
    gets: (m) => m === "coal" && mayGoOutForCoal(),
    run: async (_m, count) => ((await coalFromOutside(count)) > 0 ? ok() : fail("not_found", "found no coal outside")),
  },
  {
    // Any ore, with the pickaxe the game requires for it (iron: stone, diamond: iron)
    name: "mining ores",
    collects: true,
    // (coal: only after charcoal, below; with no home yet, what's in sight)
    gets: (m) => {
      // Only Nether gold ore drops nuggets. Elsewhere let acquire split ingots.
      if (m === "gold_nugget" && dimensionNow() !== "the_nether") return false;
      return m !== "cobblestone" && (m !== "coal" || shelter() === null) && catalog().oresFor(m).length > 0;
    },
    needs: pickaxeNeeded,
    run: mineOre,
  },
  {
    // A furnace: ingots, glass, stone; and charcoal from logs when there's no
    // coal outside (with logs at hand, or trees to go to)
    name: "smelting",
    gets: (m) => smeltedFrom(m) !== null || (STANDS_IN_FOR["charcoal"] === m && (workingTime() || carried("logs") + storedInReach("logs") >= LOGS_FOR_CHARCOAL)),
    underway: async (m, count) => {
      const batch = await (await import("../actions/furnaces")).fromFurnaces(smeltedFrom(m) ? m : "charcoal", count);
      if (batch || m !== "iron_ingot") return batch;
      // A spare shield needs iron even when the first shield is still in hand.
      const short = count - carried("raw_iron") - storedInReach("raw_iron");
      if (short <= 0) return null;
      return (await import("./milestones")).ironFromNuggets(short);
    },
    needs: (m, count) => {
      const out = smeltedFrom(m) ? m : "charcoal";
      const input = smeltedFrom(out)!;
      const needs = furnaceNear(input) ? [] : [{ item: "furnace", count: 1 }];
      // Fuel when it has none: a log makes planks for 6 smelts; logs burn 1.5 each
      if (input === "logs" && count === 1) return [...needs, { item: "logs", count: hasFuelPlank() ? 1 : 2 }];
      const fuelLogs = hasFuel(input) ? 0 : input === "logs" ? Math.ceil(count / 6) : Math.ceil(count / 1.5);
      if (input === "logs") return [...needs, { item: "logs", count: count + fuelLogs }];
      return [...needs, { item: input, count }, ...(fuelLogs ? [{ item: "logs", count: fuelLogs }] : [])];
    },
    run: async (m, count) => {
      const out = smeltedFrom(m) ? m : "charcoal";
      let input = smeltedFrom(out)!;
      const before = carried(out);
      if (input === "logs") {
        // The log type it has most of; a log of it made into planks for fuel
        // (only logs that burn into charcoal: never bamboo blocks or the Nether's stems)
        const logs = bot.inventory.items().filter((i) => catalog().makesCharcoal(i.name)).sort((a, b) => b.count - a.count);
        if (!logs[0]) return fail("missing_items", "no logs to make charcoal");
        input = logs[0].name;
        if (count === 1 && !hasFuelPlank()) {
          // Keep the input even when the two logs are different kinds.
          const spare = logs[1] ?? (logs[0].count > 1 ? logs[0] : null);
          const planks = spare && catalog().planksFor(spare.name);
          if (!planks) return fail("missing_items", "no spare log for furnace fuel");
          await craftNow(planks, 4);
          if (!hasFuelPlank()) return fail("missing_items", "no plank for furnace fuel");
        } else {
          const planks = catalog().planksFor(input);
          const short = count - fuelSmelts(input);
          if (planks && short > 0) await craftNow(planks, 4 * Math.ceil(short / 6));
        }
      }
      const { smelt } = await import("../actions/cooking");
      const made = await smelt(input, count);
      if (!made.ok) return made;
      return got(before, carried(out), out.replace(/_/g, " "));
    },
  },
  {
    // Neither outside nor charcoal: down its mine for it
    name: "mining coal",
    collects: true,
    gets: (m) => m === "coal",
    needs: pickaxeNeeded,
    run: mineOre,
  },
  {
    // Its chests further off than that: still written down, so once nothing
    // nearer gets it, it goes for it there, however far (skills/acquire `last`)
    name: "fetching from my far chests",
    last: true,
    gets: (m) => storedNear(m) > 0,
    run: async (m, count) => {
      const before = carried(m);
      const { takeItems } = await import("../actions/storage");
      await takeItems([{ name: m, count }], true, undefined, Infinity);
      return got(before, carried(m), `${m.replace(/_/g, " ")} in my chests`);
    },
  },
];

/** A suitable furnace carried or nearby. */
function furnaceNear(input: string): boolean {
  // (the furnaces smelting uses, by the same rule: one on another floor of
  // its mine isn't near, or it went on without one and smelted nothing)
  return carried("furnace") > 0 || (isBlastInput(input) && carried("blast_furnace") > 0) || ovensFor(input).length > 0;
}

const hasFuelPlank = (): boolean => bot.inventory.items().some(i => isFuelKind(i.name, "planks"));

/** How many smelts the fuel it carries (other than `input`) is good for. */
function fuelSmelts(input: string): number {
  return bot.inventory.items().reduce((n, i) => {
    if (i.name === input) return n;
    if (/^(coal|charcoal)$/.test(i.name)) return n + 8 * i.count;
    if (catalog().isPlanks(i.name)) return n + 1.5 * i.count;
    return n;
  }, 0);
}

/** Fuel it carries other than `input` itself: coal, charcoal, planks, or a different log. */
function hasFuel(input: string): boolean {
  return bot.inventory.items().some((i) => i.name !== input && (/^(coal|charcoal)$/.test(i.name) || ((catalog().isPlanks(i.name) || (input !== "logs" && catalog().isLog(i.name))) && catalog().burns(i.name))));
}

/** acquire() in the live game. */
export const liveWorld: AcquireWorld = {
  // Charcoal counts as coal (torches, campfires, fuel take either)
  have: (item) => carried(item) + Object.entries(STANDS_IN_FOR).reduce((n, [alt, main]) => (main === item ? n + carried(alt) : n), 0),
  plan: (item, count) => {
    // `count` more than it carries (the plan counts what's carried as made)
    const plan = planCraft(item, carried(item) + count);
    return { missing: plan.missing, needsTable: plan.steps.some((s) => needsTable(s.name)) };
  },
  craft: async (item, count) => (await craftNow(item, count)).ok,
  inventoryFull,
  // (one further off than a near trip is none while long trips have to wait)
  tableAccess: () => hasTableAccess(longTripsWait() ? NEAR_TRIP : undefined),
  sources: SOURCES,
};
