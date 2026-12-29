// Path: src/core/limits.ts
// How much it keeps and collects, in two tables: the one place these numbers
// and names are set. How they're used: core/stockLimits (what's too much),
// actions/surplus and skills/chestCare (throwing it away), skills/oreCaps
// and each job that collects something.

/** What it keeps, and what it throws away. */
export const KEEP = {
  // The most it has of each, its chests and its bag together: what's over
  // that is thrown away. What isn't named here has `otherStacks`.
  /** Stones it digs through: with its bag full, what's over goes at once. */
  stones: { andesite: 256, diorite: 256, granite: 256, tuff: 256, gravel: 64 } as Record<string, number>,
  // (snow: its snowballs are packed 4 to a block before they're put away,
  // actions/surplus packSnow; what's left loose is under a block's worth)
  // (40 stacks: a big building takes that much, more fills chest after chest; a stack or two stays on it to build with)
  rock: { cobblestone: 2560, cobbled_deepslate: 2560 } as Record<string, number>,
  /** Blocks to climb with while building. */
  scaffold: 64,
  /** Horizontal distance from home for automatic scaffold cleanup. */
  scaffoldRadius: 150,
  others: { wheat_seeds: 128, dirt: 512, smooth_basalt: 256, snow_block: 64, snowball: 16 } as Record<string, number>,
  /** Adults to keep in each animal pen. */
  penAdults: 8,
  penEggs: 16,
  /** Travel boats and rafts across the bag and all its chests. */
  boats: 4,
  /** Saplings, all kinds together. */
  saplings: 64,
  /** Flowers, of each kind. */
  flowers: {
    each: 32,
    small: ["dandelion", "poppy", "blue_orchid", "allium", "azure_bluet", "red_tulip", "orange_tulip", "white_tulip", "pink_tulip", "oxeye_daisy", "cornflower", "lily_of_the_valley"],
    tall: ["sunflower", "lilac", "rose_bush", "peony"],
  },
  /** Wooden and stone tools, of each kind (never an enchanted or named one): in its chests, and on it besides. */
  tools: { chests: 4, bag: 1, pickaxesInBag: 3 },

  /** What it carries of these, of one kind each (the kind it has most of; bread first): the rest waits in its chests. */
  carried: { food: 32, fuel: 32, arrows: 64, doors: 1, boats: 1 },
  /** Gear that waits in its chests till a job takes it out (never thrown away either). */
  storedGear: ["bucket", "water_bucket", "flint_and_steel", "crossbow", "shears"],

  /** Food, of each kind, in its chests (and its meals on it besides): 2 stacks raw, 1 cooked. */
  food: {
    beef: 128, porkchop: 128, chicken: 128, mutton: 128, rabbit: 128, cod: 128, salmon: 128, rotten_flesh: 128,
    potato: 128, carrot: 128, beetroot: 128, apple: 128, melon_slice: 128, sweet_berries: 128, glow_berries: 128,
    cooked_beef: 64, cooked_porkchop: 64, cooked_chicken: 64, cooked_mutton: 64, cooked_rabbit: 64, cooked_cod: 64, cooked_salmon: 64,
    baked_potato: 64, golden_carrot: 64,
  } as Record<string, number>,

  /** Of anything else that stacks: this many stacks in its chests, and one on it besides. */
  otherStacks: 6,
  /** ...but for these, kept however much there is: what it builds with, burns and saves to eat, and what's worth having (ores too). */
  noLimit: [
    "netherrack", "blackstone", "basalt",
    "coal", "coal_block", "charcoal", "bread", "wheat",
    "iron_ingot", "iron_nugget", "iron_block", "raw_iron", "raw_iron_block",
    "gold_ingot", "gold_nugget", "gold_block", "raw_gold", "raw_gold_block",
    "diamond", "diamond_block", "emerald", "emerald_block", "lapis_lazuli", "lapis_block", "redstone", "redstone_block",
    "quartz", "amethyst_shard", "obsidian", "ancient_debris", "netherite_scrap", "netherite_ingot",
    "blaze_rod", "blaze_powder", "ender_eye", "golden_apple", "enchanted_golden_apple", "experience_bottle",
  ] as readonly string[],

  /** Keep eggs for the pen, the library haul, geode blocks, lava for obsidian and rare drops even when the bag fills. */
  never: ["egg", "book", "bookshelf", "enchanted_book", "amethyst_block", "calcite", "lava_bucket", "ender_pearl", "gunpowder"],
  /** No use at all: thrown away to make room. */
  junk: ["poisonous_potato", "dead_bush", "spider_eye"],
  /** Of no use to its houses either: thrown away with its bag full. */
  noUse: ["dripstone_block", "pointed_dripstone"],

  // Only cleared out of its chests
  /** This many fences of a kind or fewer are odd ones left over from a job. */
  oddFences: 3,
  /** Of dirt and the stones, this many or fewer past whole stacks go too, to free a slot. */
  leftover: 8,
  /** Chests this full are cleaned out... */
  chestsFull: 0.8,
  /** ...and those with this many tools too many, for the tools. */
  toolsWorthAWalk: 5,

  /** Its bag is emptied with this many of its 36 slots in use. */
  fullBag: 33,
  /** Cobblestone, cobbled deepslate and dirt it keeps to get about with, all together, when it makes room for something better. */
  blocksToWalkWith: 32,
  /** Slots in the bag, independent of how much fits in storage. */
  trip: {
    stoneSlots: { cobblestone: 2, cobbled_deepslate: 2, diorite: 1, granite: 1 } as Record<string, number>,
    buildingStoneSlots: 20,
    tunnelWallShare: 0.5,
    tunnelDigSlots: 9,
    strongholdLootSlots: 8,
    tunnelOreSlots: 3,
    tunnelNuggets: 64,
    tunnelQuartz: 16,
    forestPlatformStone: 384,
    forestDescentStone: 512,
    forestDoor: 1,
    tunnelSigns: 2,
    tunnelPanes: 16,
    netherStone: 128,
    minBlazeArrows: 16,
    blazeShieldUses: 100,
    shieldUsesForReturn: 40,
    woodSlots: 1,
    bows: 1,
    bowUses: 24,
    goldenFood: 4,
    shields: 2,
    recoveryShields: 1,
    afterDiamond: ["rotten_flesh", "raw_copper", "flint", "grass_block", "stone_sword"] as readonly string[],
    leaveAtHome: ["bone", "string", "egg"] as readonly string[],
    spareLogsForChest: 4,
  },
} as const;

/** How much is enough: with this much, it collects no more of it for itself. */
export const STOP_COLLECTING = {
  strongholdBooks: 6 * 64,
  libraryShelves: 24,
  /** Start another mine once more than this many distinct rooms reach the bottom. */
  mineBottomRooms: 10,
  /** Share of required pieces to supply before laying the first layer. */
  buildingReadyShare: 0.9,
  /** Time for extra trips for the decorations of one building, across all shifts. */
  decorationMs: 5 * 60_000,
  /** By ore: what it has of it, raw, smelted (charcoal is coal too) and as blocks (9 each). */
  ores: { copper: 256, coal: 1_000 } as Record<string, number>,
  /** Ore on its trips outside only (iron has no limit). */
  oreTrips: { lapis: 64, redstone: 64 } as Record<string, number>,
  /** Its day trips for sand and clay (skills/sandTrip) go on till it has this much, on it and in its chests: a stack of sand (red sand counts, and the glass made of it) and of clay balls (a clay block is 4; the bricks and pots made of them count). */
  groundTrips: { sand: 64, clay_ball: 64 } as Record<string, number>,
  /**
   * Its reserves, on it and in its chests: it goes mining for them up to
   * this. Never a limit: what it comes across it always takes (iron, gold
   * and diamond ore have none, so they're not in `ores`).
   */
  reserves: { iron_ingot: 128, diamond: 64 },
  /** Obsidian it makes from lava (skills/endgame/lavaObsidian), on it and in its chests. */
  obsidian: 10,
  tableObsidian: 4,
  /** Picks for the way to lava while the diamond gear stays home. */
  lavaPicks: 2,
  // Four frame corners and spare stone to mend the landings.
  shortcutStone: 12,
  /** Supplies for the stronghold link and the first crossing in the End. */
  dragon: {
    redstoneForXp: 32,
    // Five blocks for each of at most 78 rows, with a stack to spare.
    arrows: 64, blocks: 512, portalStone: 64, travelHelmets: 2, travelMeals: 4, spareBread: 8, spareBlocks: 32,
    armourUses: 100, swordUses: 200, pickUses: 256, shieldUses: 100, bowUses: 64,
    torches: 16, minHealth: 18, minFood: 18,
  },
  /** Arrows in the bag and storage together, made from stock at home. Night hunts cover only a shortfall in KEEP.carried.arrows and string for a rod or bow. */
  nightHunt: { arrows: 256, string: 3 },
  /** Blaze rods from the fortress's spawner (skills/endgame/blazes), on it and in its chests: 6 for 12 eyes of ender, 1 for a brewing stand, 1 spare. */
  blazeRods: 8,
  /** In its chests, all kinds of wood together. */
  logs: 256,
  planks: 128,
  /** On it and in its chests. */
  bread: 128,
  wheat: 192,
  /** Melons of its fields. */
  melon_slice: 128,
  /** Fish, raw and cooked, all kinds together, on it and in its chests (skills/fishing). */
  fish: 32,
  /** Beetroot soup (one a slot), on it and in its chests (skills/kitchen). */
  beetroot_soup: 8,
  /** Any other block it collects to build with, that has no limit of its own (it never has to have that many): as many as it keeps (KEEP.otherStacks). */
  blocks: 384,
  /** All kinds together, on it and in its chests. */
  saplings: 64,
} as const;
