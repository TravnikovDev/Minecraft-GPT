import { z } from "zod";
import { BotCommands } from "../commands/types";

// Define command validation schema
export const CommandSchema = z.object({
  id: z.string(),
  command: z.custom<BotCommands>((v) => typeof v === "string" && v.length > 0), // a name from commands/all.ts (checked when it runs)
  priority: z.number().default(5),
  args: z.any().optional(),
  retryCount: z.number().default(3),
});

export const LoreSchema = z.object({
  events: z.array(z.string()),
});

export const InventoryItemSchema = z.object({
  name: z.string(),
  count: z.number().min(0),
});

export const InventorySchema = z.array(InventoryItemSchema);

export const PositionSchema = z.object({
  x: z.number(),
  y: z.number(),
  z: z.number(),
});

export const MineSchema = z.object({
  name: z.string(),
  direction: z.enum(["north", "south", "east", "west"]),
  startsAt: PositionSchema,
  endsAt: PositionSchema,
  depth: z.number().min(0),
});

export const ChestSchema = z.object({
  type: z.enum([
    "Tools",
    "RawResources",
    "RefinedMaterials",
    "Food",
    "Miscellaneous",
  ]),
  location: PositionSchema,
  items: InventorySchema,
});

export const BotProgressSchema = z.object({
  currentLevel: z.number().min(1),
  craftableTier: z.number().min(1),
  unlockedRecipes: z.array(z.string())
});

/** A remembered point of interest (memory schema v2). */
export const PlaceSchema = z.object({
  // (a pier, a house and a storage are for what it will build: their chests and barrels go in `details`)
  // (an enchanting nook: its table, and the bookshelves round it in `details`)
  kind: z.enum(["base", "basement", "crafting_table", "furnace", "mine", "farm", "bridge", "pier", "house", "storage", "enchanting", "square", "pen", "pearl_post"]),
  name: z.string().optional(),
  x: z.number(),
  y: z.number(),
  z: z.number(),
  dimension: z.string(),
  at: z.number(),
  // Kind-specific details (a mine's direction, depth and end)
  details: z.record(z.string(), z.unknown()).optional(),
});

/** An area the bot must not dig or build in. */
export const ForbiddenAreaSchema = z.object({
  x: z.number(),
  y: z.number(),
  z: z.number(),
  radius: z.number(),
  dimension: z.string(),
  reason: z.string(),
  source: z.enum(["owner", "server"]),
  until: z.number().optional(), // forgotten after this (server-detected areas)
});

// Session memory that survives bot restarts
const WorldMemory = z.object({
  // The game day it last slept in a bed (phantoms come after three without)
  restedDay: z.number().optional(),
  // The game day of its last side quest (curriculum: one every few days)
  sideQuestDay: z.number().optional(),
  // The game day its pens last had a turn (curriculum)
  penDay: z.number().optional(),
  lastDeath: z
    .object({
      x: z.number(),
      y: z.number(),
      z: z.number(),
      dimension: z.string(),
      at: z.number(),
      itemCount: z.number(),
      // How often it has died since, going back for it
      tries: z.number().optional(),
      // Under ground, with no way to just walk out
      under: z.boolean().optional(),
      // Died in lava: what it dropped burned
      burned: z.boolean().optional(),
      // How long its spot has been in loaded land (ms): at 5 minutes what it dropped is gone
      ticked: z.number().optional(),
      // What it had on it, bag and worn
      items: z.record(z.string(), z.number()).optional(),
    })
    .optional(),
  ownerPosition: z.object({ x: z.number(), y: z.number(), z: z.number(), at: z.number() }).optional(),
  bed: z.object({ x: z.number(), y: z.number(), z: z.number(), dimension: z.string(), at: z.number() }).optional(),
  // Chests the bot knows: where, and what was inside when it last looked
  // (contents null: known chest, never opened; it never answers "no iron")
  chests: z
    .array(
      z.object({
        x: z.number(),
        y: z.number(),
        z: z.number(),
        dimension: z.string(),
        contents: z.record(z.string(), z.number()).nullable(),
        // How many of its wooden and stone tools are enchanted or named (never thrown away)
        special: z.record(z.string(), z.number()).optional(),
        bestBow: z.number().optional(),
        seenAt: z.number(),
        // A chest it placed itself (its own, for the planner to take from)
        own: z.boolean().optional(),
        // A double chest's other half: one chest, one set of contents
        half: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional(),
        // What it is: chest, trapped_chest or barrel (from its block)
        block: z.string().optional(),
      })
    )
    .optional(),
  conversation: z
    .array(z.object({ role: z.enum(["owner", "bot"]), text: z.string(), at: z.number() }))
    .optional(),
  // The last few deaths, kept for "where did you die?" (recovering items clears lastDeath, not this)
  deaths: z
    .array(z.object({ x: z.number(), y: z.number(), z: z.number(), dimension: z.string(), at: z.number(), items: z.record(z.string(), z.number()).optional() }))
    .optional(),
  // Its own items as they last changed, what it wore, and where it was
  carried: z
    .object({
      items: z.record(z.string(), z.number()),
      worn: z.record(z.string(), z.string()),
      x: z.number(),
      y: z.number(),
      z: z.number(),
      dimension: z.string(),
      at: z.number(),
    })
    .optional(),
  // Milestones (Phase 6): when each was first reached
  milestones: z.record(z.string(), z.number()).optional(),
  // The place it chose for its home before anything else (skills/homeSite), and recent search legs
  homeSite: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional(),
  homeSearch: z.object({
    recent: z.array(z.object({ x: z.number(), z: z.number() })).optional(),
    rejected: z.object({ x: z.number(), z: z.number() }).optional(),
  }).optional(),
  // The bot lives its own life (goes for milestones, sleeps in its shelter) when on
  autonomy: z.object({ on: z.boolean(), since: z.number() }).optional(),
  // Points of interest (schema v2): the base, crafting tables, furnaces, mines, farms
  places: z.array(PlaceSchema).optional(),
  // Areas it must not dig or build in: marked by the owner, or protected by the server
  forbidden: z.array(ForbiddenAreaSchema).optional(),
  // Blocks it put down only to get somewhere (it takes them down again; kept across restarts)
  scaffolds: z.array(z.object({ x: z.number(), y: z.number(), z: z.number(), name: z.string().nullable(), holdsLiquid: z.boolean().optional(), overWater: z.boolean().optional(), blocked: z.boolean().optional() })).optional(),
  // Blocks its tunnels put into water or lava (dug through like stone, never taken down)
  plugs: z.array(z.object({ x: z.number(), y: z.number(), z: z.number() })).optional(),
  // The last night it logged a hit with a mob or arrow nearby
  attackedNight: z.number().optional(),
  // Where it went into the water near its home (a bridge where it swims across often)
  swims: z.array(z.object({ x: z.number(), y: z.number(), z: z.number(), at: z.number() })).optional(),
  // Its bridges (skills/bridge): the game day it last looked where one helps,
  // the one to build next (what it's made of once that's chosen, and the
  // tries that failed), and where it couldn't build one
  bridges: z
    .object({
      ravines: z.array(z.object({
        start: PositionSchema,
        raised: z.boolean().optional(),
        step: z.object({ dx: z.number(), dz: z.number() }),
        side: z.object({ dx: z.number(), dz: z.number() }),
        span: z.number().int().positive(),
      })).optional(),
      looked: z.number().optional(),
      next: z.object({ plan: z.record(z.string(), z.unknown()), look: z.record(z.string(), z.string()).optional(), tries: z.number().optional(), rule: z.number().optional() }).optional(),
      not: z.array(z.object({ x: z.number(), z: z.number() })).optional(),
    })
    .optional(),
  // Trips out for coal (skills/coalTrip): the ring round its home to go round next, and the game day one came back short
  coalOutside: z.object({ ring: z.number(), shortOn: z.number().optional() }).optional(),
  // Ore it has seen showing outside and not taken (skills/oreSpots): a spot, how
  // much of each ore shows there, and the game day it couldn't get at it
  oreSeen: z
    .array(z.object({ x: z.number(), y: z.number(), z: z.number(), ores: z.record(z.string(), z.number()), missed: z.number().optional(), biome: z.string().optional() }))
    .optional(),
  // Geodes it has met by its mine (skills/geode): the middle of each, the floor
  // it's by, the game day it couldn't get in or had to leave it alone,
  // whether it has had what it can get of it, and its way in that stays open
  geodes: z
    .array(
      z.object({
        x: z.number(),
        y: z.number(),
        z: z.number(),
        level: z.number(),
        off: z.number().optional(),
        done: z.boolean().optional(),
        door: z.array(z.object({ x: z.number(), y: z.number(), z: z.number() })).optional(),
      })
    )
    .optional(),
  // Ocean monuments it knows of, seen from above (core/monuments)
  monuments: z.array(z.object({ x1: z.number(), z1: z.number(), x2: z.number(), z2: z.number() })).optional(),
  // Its trips for ore outside (skills/oreTrip): since when it's out on one, how
  // often that was given up, the game day of the last one, the first one for
  // the next, the poor ones in a row, how far round it looks next (ring,
  // stop), and what it had
  oreTrip: z
    .object({
      out: z.number().optional(),
      givenUp: z.number().optional(),
      day: z.number().optional(),
      notBefore: z.number().optional(),
      poor: z.number().optional(),
      ring: z.number().optional(),
      stop: z.number().optional(),
      had: z.record(z.string(), z.number()).optional(),
    })
    .optional(),
  // Its day trips for sand and clay (skills/sandTrip): as its trips for ore,
  // and where it found some (the next trip goes straight there)
  sandTrip: z
    .object({
      out: z.number().optional(),
      givenUp: z.number().optional(),
      day: z.number().optional(),
      notBefore: z.number().optional(),
      poor: z.number().optional(),
      ring: z.number().optional(),
      stop: z.number().optional(),
      had: z.record(z.string(), z.number()).optional(),
      seen: z.array(z.object({ x: z.number(), y: z.number(), z: z.number(), kind: z.string() })).optional(),
    })
    .optional(),
  // Where it last found trees a long way off (skills/forest)
  forest: z.object({ x: z.number(), z: z.number() }).optional(),
  // Phase 7. The diary code writes, one entry per game day (raw lines until
  // the planner summarises the day), and the day summaries that replace them
  diary: z
    .array(
      z.object({
        day: z.number(),
        lines: z.array(z.object({ at: z.number(), time: z.string(), text: z.string(), times: z.number().optional() })),
        gains: z.record(z.string(), z.number()).optional(),
      })
    )
    .optional(),
  // Phase 9: the late game: its portals, the fortress and stronghold it
  // found, and when it first did each big thing
  endgame: z
    .object({
      // The game day it last found no lava it could get to safely (its obsidian waits a few days)
      noLavaDay: z.number().optional(),
      // The way it looked then (LAVA_LOOK): a "none" from an older way says nothing now
      noLavaLook: z.number().optional(),
      overworldPortal: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional(),
      netherPortal: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional(),
      fortress: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional(),
      stronghold: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional(),
      endPortal: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional(),
      netherVisited: z.number().optional(),
      endPortalOpened: z.number().optional(),
      endVisited: z.number().optional(),
      dragonDefeated: z.number().optional(),
      cameHome: z.number().optional(),
      throws: z.array(z.object({ x: z.number(), z: z.number(), dx: z.number(), dz: z.number(), down: z.boolean() })).optional(),
      framesFilled: z.number().optional(),
    })
    .passthrough()
    .optional(),
  // Phase 8: its standing order from the owner (a companion role), if any
  role: z
    .object({
      job: z.enum(["guard", "farmer", "miner", "hauler", "builder"]),
      anchor: z.object({ x: z.number(), y: z.number(), z: z.number(), dimension: z.string() }).nullable(),
      radius: z.number(),
      stance: z.enum(["follow", "stay", "patrol"]),
      target: z.string().nullable(),
      storage: z.object({ x: z.number(), y: z.number(), z: z.number() }).nullable(),
      since: z.number(),
    })
    .optional(),
  // The bot's own day count (the world clock moves with /time set and stands
  // still in the Nether)
  dayCount: z.object({ day: z.number() }).optional(),
  // Its last night hunt (skills/nightHunt): the game day
  nightHunt: z.object({ day: z.number() }).optional(),
  // Worn tools of a kind looked at in its chests (skills/mergeTools): the game day, by name
  toolsChecked: z.record(z.string(), z.number()).optional(),
  // How long each chore has waited for its turn (skills/choreTurns), and the
  // last day a raised one had one
  choreWaits: z
    .record(z.string(), z.object({ day: z.number(), waited: z.number(), left: z.number().optional(), tried: z.number().optional(), failed: z.boolean().optional() }))
    .optional(),
  choreTurn: z.object({ day: z.number() }).optional(),
  // The game day it last looked into every chest of its home (skills/choreTurns)
  chestsChecked: z.number().optional(),
  // Its place to fish from near home (skills/fishing): the water and where it stands; or the game day it found none
  fishing: z.object({ water: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional(), stand: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional(), none: z.number().optional() }).optional(),
  // The house it's building (building/project): as the model drew it, where
  // it goes, the wood it's of, the blocks changed for others ("": left out),
  // the cells given up, and how often each thing couldn't be had
  building: z
    .object({
      design: z.record(z.string(), z.unknown()),
      // The kind of building it is (building/kinds)
      kind: z.string().optional(),
      // A failed inspection yields until the next game day, including across restarts.
      inspection: z.object({ day: z.number(), issue: z.string() }).optional(),
      // Keep other players' changes separate from pieces the builder couldn't place.
      changedByOthers: z.array(z.string()).optional(),
      // The furnishing is kept with the shell before construction.
      furnishing: z.record(z.string(), z.unknown()).optional(),
      site: z.object({ x: z.number(), y: z.number(), z: z.number() }),
      wood: z.string(),
      day: z.number(),
      swaps: z.record(z.string(), z.string()),
      skipped: z.array(z.string()),
      short: z.record(z.string(), z.number()),
      // Completed supply passes that still left a large shortage.
      supplyChecks: z.number().optional(),
      // Initial gathering and furnace work have ended. Layers handle the balance.
      stocked: z.boolean().optional(),
      // Gathered for, and since when it waits for its smelting (kept over a restart)
      gathered: z.boolean().optional(),
      smeltFrom: z.number().optional(),
      // A joint stock check once both plans are in, and time left for optional trips.
      priced: z.boolean().optional(),
      decorationMs: z.number().optional(),
      // Its store by it (building/depot), while it's built
      depot: z
        .object({
          table: z.object({ x: z.number(), y: z.number(), z: z.number() }),
          chests: z.array(z.object({ x: z.number(), y: z.number(), z: z.number() })),
          // The way it opens, and the blocks it put round it
          front: z.object({ x: z.number(), z: z.number() }).optional(),
          cover: z.array(z.object({ x: z.number(), y: z.number(), z: z.number() })).optional(),
        })
        .optional(),
      // A finished house being mended: how many of its blocks were gone
      mending: z.number().optional(),
      // The space round its plot made before the first layer (trees, leaves, ground)
      spaceMade: z.boolean().optional(),
      // One brought up to date, and what may be taken out of it for that
      renewing: z.boolean().optional(),
      was: z.record(z.string(), z.string()).optional(),
    })
    .optional(),
  // A house designed and not begun yet (its place is picked by its home)
  houseDesign: z.object({ decorationMs: z.number().optional(), design: z.record(z.string(), z.unknown()), furnishing: z.record(z.string(), z.unknown()).optional(), wood: z.string(), kind: z.string().optional() }).optional(),
  // The place picked for its next house: its north-west corner, how much room
  // there is, and whether what there is round it has been collected
  // Its roads between its buildings' entrances (skills/roads): each way's
  // centre cells, how wide it is and how far it's paved; ways it found none
  // for, by entrance, and the game day
  roads: z
    .object({
      segments: z.array(z.object({ cells: z.array(z.tuple([z.number(), z.number()])), width: z.number(), done: z.number(), posts: z.number().optional(), redo: z.boolean().optional(), redone: z.boolean().optional(), heights: z.array(z.number()).optional(), look: z.number().optional() })),
      noWay: z.record(z.string(), z.number()).optional(),
      // The game day it found all its entrances joined
      joinedDay: z.number().optional(),
      // Its old paving to take up (a road done again a new way), and where its old lamp posts stand
      takeUp: z.array(z.tuple([z.number(), z.number()])).optional(),
      oldPosts: z.array(z.tuple([z.number(), z.number()])).optional(),
    })
    .optional(),
  // Its next mine's stairs, which way they go (picked with its entrance house's place)
  nextMine: z.object({ direction: z.enum(["north", "south", "east", "west"]) }).optional(),
  housePlace: z.object({ surveyedDay: z.number().optional(), designRequested: z.boolean().optional(), decorationMs: z.number().optional(), site: z.object({ x: z.number(), y: z.number(), z: z.number() }), side: z.number(), height: z.number(), gathered: z.boolean().optional(), kit: z.boolean().optional(), kitTries: z.number().optional(), kind: z.string().optional(), options: z.array(z.string()).optional() }).optional(),
  // Older worlds kept a separate choice of building here.
  houseKind: z.object({ built: z.number(), kind: z.string(), why: z.string().optional() }).optional(),
  houseDays: z.object({ asked: z.number().optional(), designed: z.number().optional(), furnished: z.number().optional(), done: z.number().optional() }).optional(),
  // What explosions broke of its houses and bridges, and the blocks people
  // put by its houses, as "x,y,z" in the overworld (core/changes)
  blasted: z.array(z.string()).optional(),
  theirs: z.array(z.string()).optional(),
  // Holes to fill in (building/holes): each one's cells from its way in, and
  // what each is filled with (null: open anyway, left as it is)
  holes: z
    .array(z.object({ dimension: z.string(), cells: z.array(z.object({ x: z.number(), y: z.number(), z: z.number(), fill: z.string().nullable() })).min(1) }))
    .optional(),
  // Trees it planted near its home that still grow or stand (skills/grove)
  planted: z.array(z.object({ x: z.number(), y: z.number(), z: z.number(), dimension: z.string() })).optional(),
  // Its sugar cane by the water near home (skills/canes): the block each grows from
  canes: z.array(z.object({ x: z.number(), y: z.number(), z: z.number(), dimension: z.string() })).optional(),
  // Furnaces and smokers it loaded and left (actions/furnaces): what's still in each, and when it's done
  ovens: z
    .array(
      z.object({
        x: z.number(),
        y: z.number(),
        z: z.number(),
        dimension: z.string(),
        oven: z.string(),
        input: z.string(),
        count: z.number(),
        readyAt: z.number(),
        tries: z.number(),
      })
    )
    .optional(),
  daySummaries: z.array(z.object({ day: z.number(), text: z.string(), at: z.number().optional() })).optional(),
  // What it has learned, written again by the model once a game week (planner/lessons)
  lessons: z.object({ day: z.number(), items: z.array(z.string()), v: z.number().optional() }).optional(),
  // The day plan the model made (validated), and how far it got
  plan: z
    .object({
      id: z.number().optional(),
      madeAt: z.number(),
      day: z.number(),
      narrative: z.string(),
      steps: z.array(
        z.object({
          goal: z.string(),
          args: z.record(z.string(), z.unknown()),
          why: z.string(),
          status: z.enum(["pending", "running", "done", "failed", "skipped"]),
          reason: z.string().optional(),
        })
      ),
    })
    .optional(),
});

export const MemorySchema = WorldMemory.extend({
  // Keep the site, drawing and any work already done while other buildings get a turn.
  deferredLibrary: WorldMemory.pick({ building: true, housePlace: true, houseDesign: true }).optional(),
}).passthrough(); // fields a newer version adds (a diary) survive an older one

// db.json, schema v2. Unknown fields are kept (passthrough), so an older or
// newer version of the bot never erases what it doesn't know about.
export const DbSchema = z
  .object({
    version: z.number().optional(),
    memory: MemorySchema.optional(),
    lore: LoreSchema.optional(),
    botProgress: BotProgressSchema.optional(),
  })
  .passthrough();
