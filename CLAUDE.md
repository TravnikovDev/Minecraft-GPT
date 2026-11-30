# minecraft-gpt Development Guidelines

## Project Overview
minecraft-gpt is an AI-powered Minecraft bot built with Mineflayer and OpenAI's GPT APIs. It allows natural language interactions in-game, with the bot autonomously responding to commands and performing complex actions.

## Build Commands
```bash
# Start the bot
bun run src/index.ts
# Type checking
bun run tsc
# Tests (tests/) and the full check: type check + boundary check + tests
bun run test
bun run check
# After removing direct game-changing bot calls outside src/core/, re-freeze the allow-list
bun run scripts/checkBoundaries.ts --update
# Install dependencies
bun install
```

## Environment Setup
The project requires the following environment variables:
- `BOT_USERNAME` - Username for the bot in Minecraft
- `OPENAI_API_KEY` - OpenAI API key for AI communication
- `SERVER_HOST` - Minecraft server hostname/IP
- `SERVER_PORT` - Minecraft server port
- `OWNER_USERNAME` - The only player whose chat the bot obeys (required)
- `AUTH` - `offline` (online-mode=false servers) or `microsoft`

Everything the bot says goes through the Narrator (`src/core/narrator.ts`): `reply()` for answers to the owner (never dropped, back on the channel asked), `report()` for task outcomes, `chatter(text, topic)` for running commentary (the newest per topic wins; dropped when the task ends). Don't add `bot.chat` calls (the boundary check counts them and only lets that go down). Memory is one file per world, `worlds/<world id>.json` next to `db.json` (schema v2; `src/managers/migrate.ts`, `persistenceManager.ts`): the world is known from the login, and nothing is saved before it. Tests use a throwaway file (`tests/setup.ts`). Everything it knows is kept there and used at any distance: how far off a thing is only says what a trip is worth (`worthTrip` in `src/actions/storage.ts`), never whether it's known. Chests are picked from memory and gone to when out of sight (`chooseChest`), forgotten only once seen to be gone, kept once each and by dimension; which is whose half is told from their blocks alone (`noteChest`), never guessed. Every way to something it knows goes through `goToKnown` (`actions/goToKnown.ts`): the route by where it is and where that is (shelter, mine, outside), never by what's loaded; over the land past 96 blocks only with health and food, and by night only until a mob has attacked it, like all its work (`tripWaits`, `workingTime`; an order goes even then); what it couldn't reach is left alone for a while. A source marked `last` (far chests) is used only for what nothing near by gets, or after its ways near by really failed on two tries. `keepNear` limits its chests to those close by (gear for getting its things back). After a death, `worthGoingBack` (`actions/recovery.ts`) says if it goes back by itself: always for valuable things (`core/lootWorth.ts`, until it has died for them `MOST_TRIES` times), for cheap ones only where it's safe; a newer, cheaper death never takes the place of a more valuable one. Once there, what's worth the most comes first (`collectValuables`, `actions/pickup.ts`), with `leastNeeded` (`actions/surplus.ts`) saying what it throws away for it, and the death is kept for valuable things still lying there (`keepForTheRest`; each time is a try). Its own items are in `memory.carried` (`src/core/ownItems.ts`), each mine floor in the mine's `floors`, and `skills/whereThings.ts` tells the planner, the chat and WhereIs where everything is. Whatever it places or builds is saved in the same change (a pier, a house and a storage have their place kinds). How much of the cheap things it keeps is in `core/stockLimits.ts`, the only list of what may be thrown away for being too much (never cobblestone or cobbled deepslate; of wooden and stone tools 4 of each kind, the most worn going first and never an enchanted or named one: `core/commonTools.ts`, a chest's `special`): what it puts away itself stops at the limits, the rest of it goes where it stands (`actions/surplus.ts`, never at home), and `skills/chestCare.ts` cleans its chests, at home and on its mine's floors alike, always from a fresh look, never from memory. More chests at home only go in its shelter's places (`nextChestSpot`). Perception reads are in `src/actions/perception.ts`; keep-out areas in `src/core/forbidden.ts`.

Game-changing calls go through `src/core/`: `core/primitives.ts` (walk, break, place, equip, craft, use, ride...) and `core/containers.ts` (chests, furnaces) check the world afterwards and return an `ActionResult` with a typed reason (`core/result.ts`); use `describeFailure` for chat. Never call `bot.dig`, `bot.placeBlock`, `bot.equip`... from actions or commands (the boundary check only lets that count go down). Untested in-game work is listed in `docs/testing-backlog.md`.

In the mine, what it dug is recorded, never guessed from open space (`floorsDug`, `sleevesKnown`, and each pokehole's real length in `pokesDug`, in `skills/mine.ts`): `ownCells` is what counts as its own when it looks for caves, never what's only planned. A pokehole's cave is closed off (`closePoke`, at its end or else at its mouth) before anything else is dug. It never digs with its bag nearly full (`core/bag.ts`, 33 of 36 slots; every tunnel column, stair step and ore pass checks): `skills/mineBag.ts` empties it into its floors' chests (cleaned out first, then one more put in), else at home; with nowhere left to put things it doesn't mine. Every floor from the 2nd on has a chest (`floorChestSpots`), and from the 4th on, or under y 10, two; down there no chest goes anywhere else. `core/keptOpen.ts` holds the ways through it (stairs, dug rooms and sleeves, over the chests): `placeBlockAt` refuses a full block there unless it stops a liquid or runs in `plannedInMine`. What lies down there is fetched by a way worked out first (`wayToDrop` in `actions/dropWay.ts`), never by a walk that searches its whole mine: steps of one block up or down at most, so it can always walk back the same way (the game gives nothing more than half a block under its feet). For what ore gives and for valuable things it may dig out up to 6 blocks of rock next to the drop, never with water, lava or falling blocks beside them, and fills them in again; with no such way the drop is left at once. Ore whose drop it couldn't get to isn't mined (`couldFetchFrom`), and a hole in its tunnel's floor is filled only once its drops are picked up. Down there `collectBlock` keeps within `MINE_LEASH` of where it starts (pass `byOwner` only for the owner's own order, `from` when several calls are one job), and `managers/lostWatch.ts` ends a trip to the mine that got away from it (given up, like stuck: `isGivenUp` in `core/arbiter.ts`). Whether something is under ground is never told by its height alone: ask `minePlace` (`in` / `under` / `out`, as the mine goes) or `shutUnderground` (`core/underRock.ts`: rock over it and no way to walk out), of the target as well as of the bot. From outside it only goes into its mine by its door; nothing tunnels in. Trapped (`isTrapped`: under ground off its mine, no way to walk out), it digs to the closest room or dug sleeve by its record, at any distance (`backToMyMine`, `areasByDigging`), never another way home. A geode's blocks are natural (but for the budding ones, which no walk or tunnel breaks); a sleeve or pokehole that ended at them, taken for something built, is gone back to once, before anything else (`armToDoAgain`, an arm's `again`). Geodes its tunnels lay bare are kept in `memory.geodes` (`skills/geode.ts`): when it's on that floor anyway, or as a chore, it goes into one that's closed and dry all round for all the amethyst and calcite it can get (`TAKES`: no limit, and never thrown away, not even to make room: `neverThrown` in `core/stockLimits.ts`; `rest` is how many were left on its last visit), by the shortest straight way from its sleeves and pokeholes (`wayInto`). That way stays open (a geode's `door`): its mine's checks leave it alone (`setWaysKept`, `notKept`) as long as it's closed and dry in there, and it's only left open with no dark floor (`darkFloor`, by its torches: the light it knows is out of date), else it's closed off again. One it had closed off before is opened on its next trip down (`openGeodes`). It only takes what opens it to nothing (`safeToTake`); the budding blocks and the shell stay. What it digs next is decided in one place, `nextJob`: a floor's four sleeves (one that ends early is followed by the next), then a way down, forward, right, left or back, each looked along before it's dug (`flightMeets`: water, lava or a cave); with all of that done or blocked, the same on the floor above, down to the first. Every floor keeps its own sleeves (`armsAt`, `floorArms`), `tried` the ways found blocked; `goDown` digs the stairs and closes off a way given up. Walks along its mine and to drops near it dig only what `diggingOnly` (`core/movements.ts`) allows. A walk that fails clears its goal in the pathfinder (`walkTo`), or it would go on digging and cut off every dig after it. No walk up on the ground digs it, whatever it's for (`core/overGround.ts`, by where the bot is: `isUpTop`): they break only leaves, plants and its own scaffolding, and in a hole (`inAHole`) the blocks right round it. Digging work says so (`diggingWalks`), and so does the way to someone shut in under ground (`wayDownTo`). Its work up there (fields, trees, clearing, replanting) also runs in `overGround`; into a field it goes by the opening in its fence (`fieldWalk`). A field made from now on gets the same clear space as a house (`space: "wanted"` then `"made"` in its place; `clearRoundField`), with no steps past it. Looking over a lot of land goes a chunk at a time (`core/chunks.ts`), never with one wide `findBlocks`: it would freeze the bot until the server drops it (and it misses blocks near the edge). For what's rare there (torches, logs), `rareNear` is quick enough in one go. It keeps 128 bread and 192 wheat (`BREAD_ENOUGH`, `WHEAT_ENOUGH`, on it and in all its chests): with the wheat it leaves its wheat standing (`enoughWheat`), with both it stops farming (`farmedEnough`; only clearing round its fields goes on), and what's over isn't thrown away. It bakes from its chests' wheat too (`bakeBread`), always before anything that may empty its bag; hungry with nothing in its chests, or told to, it harvests all the same. Wood is only real trees above ground (`treeCheck`), never looked for from under ground. Change the mine's record with `patchMine` / `patchArm` (on the newest record), never by saving a copy read earlier. A mine that can't be worked in yet is `not_ready`, which never counts against an item; every check that stops mining needs a tested way to clear.

All settings are validated by the Zod schema in `src/config/env.ts`; the bot exits with a clear message when one is missing or invalid. When the owner goes to bed, so does the bot (`src/managers/sleepWithOwner.ts`: seen by their pose, out of sight by the server's "1/2 players sleeping", less itself), ahead of its work; it goes on in the morning or once they're up. The way home never waits (`home` in `tripHeldBack`). Chat goes through `src/managers/chatGateway.ts`: non-owner messages are ignored, and `stop`, `come`, `follow me`, `status`, where it is, coordinates to walk to, and the questions about its diary, plan, job and spending are handled in code without an LLM call (`tryFastPath`). Real-game test steps live in `docs/real-game-checklist.md`.

## Code Style Guidelines
- **Imports**: Group imports by source (internal/external). Use named imports for specific functions.
- **Naming**: camelCase for variables/functions, PascalCase for classes/types/interfaces, UPPER_CASE for constants.
- **Types**: Use TypeScript strictly. Define schemas with Zod. Use enums for constants.
- **Error Handling**: Use try/catch with specific error types. Log errors with console.error().
- **Functions**: Use arrow functions with explicit return types. Organize related functions in feature-specific files.
- **Comments**: Document file purpose, complex operations, and function parameters.
- **Async Code**: Use async/await pattern consistently. Handle promises with proper error catching.
- **Documentation**: Add descriptive comments to explain complex logic and expected behavior.

## Project Structure
- `/src/actions/` - Core bot capabilities (building, digging, crafting, etc.)
  - `building.ts` - Construction-related actions
  - `combat.ts` - Combat and fighting mechanics
  - `crafting.ts` - Item crafting functionality
  - `digging.ts` - Block mining and excavation
  - `ensure*.ts` - Verification and preparation utilities
  - `movement.ts` - Navigation and position control
  - `inventory.ts` - Item management and organization
  - `world.ts` - World interaction and environment sensing
- `/src/commands/` - High-level commands that users can trigger
  - Each file represents a discrete command the bot can execute
  - `all.ts` - The one list of commands (`export * as GoToPlayer from "./GoToPlayer"`); adding a command is adding its line here
  - `registry.ts` - Builds the registry and the model's tools from `all.ts`
  - `types.ts` - Command names (`BotCommands.GoToPlayer` is "goToPlayer"), taken from `all.ts` as types
- `/src/schemas/` - Zod schemas for validation
  - `mainSchemas.ts` - Core data validation schemas
  - `types.ts` - TypeScript type definitions
- `/src/managers/` - System components that coordinate functionality
  - `actionManager.ts` - Executes and coordinates bot actions
  - `aiManager.ts` - Handles communication with OpenAI APIs
  - `chatGateway.ts` - Owner chat in: the phrases answered in code, the rest to the model
  - `persistenceManager.ts` - Manages data persistence with LowDB (one file per world)
  - `stuckWatch.ts` - Notices a task making no progress: nudge, new route, give up
  - `toolManager.ts` - Defines and handles AI tool interactions
- `/src/utils/` - Shared utility functions
  - `minecraftData.ts` - Game data references and access
  - `utility.ts` - General helper functions

## Plugin Integration
The bot leverages several Mineflayer plugins:
- `mineflayer-pathfinder` - Advanced navigation
- `mineflayer-pvp` - Combat capabilities
- `mineflayer-auto-eat` - Automatic food consumption
- `mineflayer-tool` - Tool selection and management
- `mineflayer-armor-manager` - Automatic armor equipment

## Command System
Everything the bot does is a task in one arbiter (`src/core/arbiter.ts`), by priority bucket: 0 survival, 1 threats, 2 owner commands, 3 roles, 4 upkeep, 5 self-directed, 6 idle chores. There is no queue in the database and no polling loop.
1. Owner commands go through `queueCommand` (`src/managers/actionManager.ts`); priority 1 (the owner calling the bot) cuts in, and the task it cut off resumes afterwards with what's left (counted work reports progress with `reportProgress`).
2. Reflexes (creeper, drowning, combat) don't cancel tasks: they take the body's resources urgently (`src/core/leases.ts`), and the task waits at its next action. Upkeep (eating, armor) borrows the hands between actions.
3. Reflex code runs inside `asReflex(name, ...)`; tasks never call `bot.*` directly (`core/primitives.ts` waits its turn for them). An action refused because its task was stopped gives the event loop a turn first (`waitTurn`), so a loop that misses the stop can't freeze the bot; loops over actions still check `isCommandCancelled()`.
4. Idle chores are lowest-priority tasks (`src/core/chores.ts`); a task with no progress is nudged, replanned, then given up (`src/managers/stuckWatch.ts`). One that only waits from now on (asleep in its bed) calls `giveWay`: any new order ends it.
5. Its own life (`src/skills/curriculum.ts`) is on by default: joining, it greets the owner and waits 30 seconds for an order (`greetOwner`), then lives its own life; "stay with me" turns it off (`memory.autonomy`; `AUTONOMY=off` sets the default off, as the tests do). It proposes the next milestone (`src/skills/milestones.ts`) at bucket 5 and the night routine (`nightTask` in `src/skills/curriculum.ts`) at bucket 4.

The day planner (Phase 7) is in `src/planner/`: the diary code writes (`diary.ts`, `diaryHooks.ts`), model spending and the monthly cap (`cost.ts`, `LLM_MONTHLY_CAP_USD`, `usage.json`), the goal vocabulary with its "possible now?" checks (`goals.ts`), the plan schema, validator and store (`plan.ts`), the planning call (`planner.ts`, Responses API with strict tools; never inside a task or reflex) and the step runner in B5 (`runner.ts`). Past Tier 1 the curriculum runs plan steps; with none, the next milestone is the fallback. A step or milestone that fails is kept with its exact reason (`failures.ts`) and asks for a new plan at once (`blocked`), so the model decides what to do about it; its own life waits those seconds (`thinkingItOver`). A job is counted by `failureKey(goal, args)` (no count, the same for a plan step and the fallback milestone); 3 real failures and it's off for the day, in the validator and the top-up; a wait (`isWait`: hurt, hungry, refused at night) is written down but never counted and never replanned for. A trip that brings part of what it went for (reason `partial`, `tripResult` in `skills/mine.ts`) is no failure either: the step or milestone stays and runs again, 3 times in a row at most (`goesOn`). A plan step stopped because its mine isn't ready (`not_ready`) is not used up either: it stays pending and waits 2 minutes for the mine, 3 times in a row at most (`waitsForMine`, `heldForMine`), and the plan waits behind it. A real failure also counts against the item it came short of (`Failed.item`, `needStruckOut`), so one item is off for the day under any goal that gets it (`Goal.gets`). At dusk no new plan is made over tomorrow's plan or one made minutes ago with steps left (`duskAction`). Its own plans are capped at 20 an hour and paced over the month (`planningPaced`: 80% of the cap pro rata by day; chat keeps the rest). Once a game week the model writes its lessons again (`lessons.ts`, `memory.lessons`); every plan and the owner's chat read them. The budget is there to be used: plans think at medium effort and read all 30 day summaries and the last days' diary in full. A new goal is one entry in `GOALS` over a skill that exists (and a field in `StepSchema` if it has a new argument): `feasible` is checked when the plan is made and again at the start, `ready` only at the start where it stands (not ready: skipped, no failure); goals that work in the mine or need daylight are named in `names.ts`.

Companion roles (Phase 8) are in `src/roles/`: the role model in world memory (`role.ts`), the B3 runner that proposes a shift only when there's work, pauses on "stop" and backs off on failures (`runner.ts`), and one file per job (`guard.ts`, `farmer.ts`, `miner.ts`, `hauler.ts`, `builder.ts`). Set by the Role command; `SERVER_AUTOMATION` / `SERVER_CHAT_SPACING_MS` are the server's rules (`src/config/serverProfile.ts`).

The late game (Phase 9) is in `src/skills/endgame/`: milestones after diamonds (`milestones.ts`, tiers 4 and 5, `dimension: "any"`), pure geometry (`geometry.ts`), late-game memory and travel between dimensions (`state.ts`), and one module per stage (`portal.ts`, `nether.ts`, `pearls.ts`, `stronghold.ts`, `dragon.ts`). A milestone's `done` must be something an earlier step can make true (the End portal is done when it's open, `endPortalOpened`; stepping through is the next milestone). A bow and arrows come first in tier 5: string and feathers are sources like any other (`skills/world.ts`; spiders are hunted in `skills/mobHunt.ts`). The portal's obsidian comes from a trip of its own to ruined portals (`obsidianTrip.ts`; `ruins.ts` finds them by their netherrack, only where the game can put one, and keeps what it has searched): an early night, then in the morning it packs light (iron armour, its diamond armour left in its chests) and goes; what it left (`endgame.obsidianTrip.left`) always comes back after. Meanwhile the portal waits (`waits` on a milestone: not picked, no failure). Milestones are gated by dimension (`milestoneHere`); deliberate waits call `holdPosition` (`managers/stuckWatch.ts`). Tests never call the model (`tests/setup.ts` sets the cap to $0).

Tools come first, before armour or anything else its materials could go into, and each is the best it can have: diamond, else iron, else stone (wooden only at the very start). `skills/gearUp.ts` is the one place that decides: `toolsDue` (pickaxe, shovel, axe, sword, hoe, in that order) is made as soon as it owns what one takes (`toolsNow` in `opportunities.ts`; not in the middle of a house shift), at home, and before a trip to its mine, which also takes about 750 blocks' worth of iron or better pickaxes (`toolsForTheMine`). Nothing is held back for other gear, and no tool is saved for special blocks. The speeds are in `docs/tool-speeds.md`: use them when something about tools, mining or gathering is optimised.

Chores rise the longer they wait (`src/skills/choreTurns.ts`; the rules are pure: `afterLook`, `whoseTurn`): each one's wait is counted in game days with work left (`memory.choreWaits`), low, then normal after 5 (between two plans), then high after 10 (before the plan's next step, and it gets what it's short of first); done by any way, all or a useful part of it (`batch`), it's low again. One turn a game day, never cutting in, and only with its basics fine (`mayHaveTurn`). A new chore is one entry in `CHORES`: its `left` must say null, never 0, when it can't see its work from where it is. Saplings go near its home, never where the trees it cut stood: `skills/grove.ts` plants them in a good patch 30 to 80 blocks off, between its other jobs, and keeps what it planted in `memory.planted` (48 at most); `pickUpSaplings` (`actions/forestry.ts`) gets them after it cuts wood.

Houses are in `src/building/`: with its chests half full (`FULL_ENOUGH`: all its chests and barrels together, its houses' too, never only some of them; one try a game day; it waits 10 game days for its first house and twice as many for each one after it, 20, 40, 80..., from when the last was finished or brought up to date: `waitDays`) `project.ts` finds level ground near home (`site.ts`), and asks the architect for it in two requests (`architect.ts`: `gpt-6.2-sol`, medium effort, never inside a task, its own share of the cap, `BUILD_SHARE`), each a key and a 3D matrix: first the building itself, empty (`ARCHITECT`), then, with that building and what's left to make things with before it, what goes in it and its garden (`FURNISHER`, `askToFurnish`: its empty cells only, `readFurnishing`). Each is one query, and the answer is built as it is: nothing in it is checked or sent back. With no second answer the building still goes up, and it's asked for again on another day (`standsEmpty`). What it's to be is all in the prompts (15 by 15 by 15 at most; windows of wooden fences, never walls or glass; a castle of 2 floors and a roof where there's more stone than wood, `castle` in `materials.ts`, else a house with an attic; steps of plain blocks on a wall; each level different; another starting idea each time). Code reads it (`design.ts`, its size as it's drawn) and works out what it takes down to the raw things (`materials.ts`); sand and clay count only within 64 blocks. What a block can be and how it's placed so it faces as drawn is all in `pieces.ts`; a new kind of block is one entry there. The prompt only asks for what can be put in (nothing can go against a chest or a barrel: it opens). Paintings and armor stands are entities, not blocks: `putUp` and `putUpAt` in `core/primitives.ts`. A design is kept in `memory.houseDesign` until its place is picked (it's paid for). The house is kept in `memory.building` and built in shifts that come before the plan's steps, its milestones and everything else of its own (`buildingFirst`: no harvest, planting, chores or ore in between, as its store stands out in the open; after a shift that gets nothing done, in turns with them), in all its working time. Work of its own that a night it was hit in left it with is stopped in the morning for it (`backToMyHouse`), with nothing counted against it, and only what can't wait cuts in (short of food, the restock; hurt, attacked at night, its things after a death). All it takes is smelted before the first layer (`waitForFurnace`: the rest of its life goes on while the furnace works, `smeltingUntil`), its furnace does the house's batches first, and its store is only filled for what the next layer takes or a lot of things (`worthHauling`). Its store has cobblestone behind it, at its sides and over it (`coverCells` in `depot.ts`; its front is open, and its roof is a block over the chests, which don't open with one right on them); what it put there is kept in the depot's `cover` and taken away with it (`construct.ts`), always from what the world shows is missing. All its ground is made ready before the first layer (`groundReady`: cleared from the top, where its blocks go too, then filled). Its walks there go over the ground (`goToHouse`) and dig nothing but its own scaffolding (`walk` in `construct.ts`; never a goal without a height), and it places from its floor's level or higher, never from under it. Both plans together are the house (`wholeOf` in `whole.ts`). Then first the building, layer by layer, and once it stands what goes in it, layer by layer (`buildOrder`, `layerNow`): all of a layer's blocks are crafted (`supply.ts`; in parts only when the bag can't hold them), then placed, and only then comes the next layer; what can't be had three times (none of it: a load a few short doesn't count) is changed or left out (`insteadOf`). Facing depends on where the server thinks it looks: `placeBlockAt` with `look` waits two ticks first. What its furniture takes that can't be had is left out; only the building itself is ever changed for something else. Its home is the house with the most floor inside (`floorSpace`, furniture not counted), never just the newest: it moves into a bigger one, and the others are its guest houses (`toMoveInto` in `building/home.ts`; `myHouse` in `myHouse.ts`, the one place with `home`): its bed there is its spawn point, and it spends its nights and goes to rest there (`goHome`), but from its mine or its shelter it spends the night in its shelter, which stays the way down to its mine, with its workshop and stores (`shelter()` is still that). Its home from before furnishings had a plan of their own is brought up to date once (`building/renew.ts`, `memory.building.renewing`): asked for like any furnishing and kept with the place (`details.renewal`), the walls in its windows become fences, the new things go in, and its old lanterns go where a new light is near. Only a block that's still what the old plan has there is ever taken out (`Piece.was`), never anything else. Furniture with no place in the new plan comes out before the new goes in (`clearOld`), as it may stand in the way; only old lights wait for a new one near. A finished one is a `house` place with its whole plan, kept from its walks (`protectHouses`), and mended from that plan: once a minute, between its tasks, what's gone from it is looked for (`houseToMend`, `goneFrom`) and put back the same way it was built (`memory.building.mending`). Only empty places are filled: nothing standing is broken or changed, what can't be had waits for another day, and one more than half gone is left alone. Try changes to placing on a real server: unit tests can't show which way a block faces.

Furnaces are all in `src/actions/furnaces.ts`, for smelting and cooking alike: a batch is shared between up to 3 near it (`MOST_FURNACES`), in lots of 8 (one coal), then left. It never stands by one, except for what's done within 30 seconds (`WORTH_WAITING_MS`), for the owner's order or a role's work, or hungry (till the first 8 are done). Each one left is kept in `memory.ovens` and never forgotten while it stands; one that's busy with something else, or isn't its own and has something in it, isn't touched. What's still in them comes back as `smelting` (with `until`), never counted as a failure: the plan step, the milestone or the chore waits for it (`waitsForFurnace`, `heldForFurnace`) while the steps after it and the rest of its life go on, and takes it from there (`fromFurnaces`, a source's `underway` in `acquire`, looked at before its `needs`) instead of getting it all again. New code that gets something made in a furnace passes that result on. The workshop tends its furnaces near it (`tendFurnace`); all but the first only do what's wanted.

Ore outside has one search (`searchForOre` in `src/skills/oreSpots.ts`), for the coal trip and for its trips for every ore (`src/skills/oreTrip.ts`): from each stop it looks over all the land in view for ore in daylight; everything within 64 blocks comes first, the nearest of it first, then the spot worth the most for the walk, and on a long way it looks again every 48 blocks (`onTheWay`), so it passes nothing by; only ore is dug, and its walks at a spot build no higher than 8 blocks over where it got to it (`placingOnly` in `core/movements.ts`). A floor beside ore says nothing about a way up to it: `wayTo` looks whether the ground goes on from there for 24 blocks, and ore on a ledge cut off from all of it is left (about half of the iron showing on mountains). How far up ore is counts as distance too, and a spot is left after 45 seconds with nothing from it. Anything it works out over many blocks gives everything else a turn (`breathe`), and is worked out once: while it can't react, mobs go on hitting it. `managers/freezeWatch.ts` logs every time nothing got a turn for 1.5 seconds. What it sees and doesn't take is kept in `memory.oreSeen` and gone to later; what it couldn't get at is left alone for 5 game days. It only knows of ore it has seen itself. Ore trips are for finding out what there is outside, in its first days in a world: one sets out in the morning (slept or not), once a game day at most, with its first day's milestones done once, a stone pickaxe and sword or better and 16 meals (all of it known before it goes home to pack), when it has under two stacks of iron or of coal, never with a house begun or around a trip to the ruined portals. Iron armour and a shield come along if it has them (body and leg armour as good as iron is only ever changed for iron). What its pickaxes can't mine isn't gone back to until they can, and with none left it goes home. A new one doesn't cut in on its own work: it goes between two jobs, after everything but its plan's next step (and its milestones). It's home by the evening (`homeInTime`: the further off, the sooner it turns back; its walks stop for that too, `travelToResult` with a target that's gone), and within 300 blocks of home. Ore more than 30 blocks over its home (`OVER_HOME`) is up on a mountain and is left: `wayTo` only says there's ground round it. How much of each is enough is in `ENOUGH` (iron has no limit, and what `ORE_CAPS` in `oreCaps.ts` says holds everywhere: 1,000 coal, charcoal too, and 32 copper, then they're left where they are). Both kinds of trips run in `outside` (`keepOutside` in `core/overGround.ts`): their walks, home too, keep out of dark caves (`inACave` in `core/underRock.ts`: rock overhead and under 8 of the sky's light; the light of places opened up since isn't sent again, so those are never off limits), but for 32 blocks round its home; in one already, it first gets out by the nearest way. Running from a fight keeps out of them as well. It only fights what it can see, what's right against it, or what in reach just hit it (`canGetAt` in `combatReflex.ts`), never through rock, and from outside it doesn't go after a mob back in a cave (`downOrWet`). A poor trip (under 16 iron and under 32 coal) means 3 days' rest and the next ring out, twice as long for each more in a row, 12 at most (`restDays`). Both kinds of trips pack with `src/skills/tripGear.ts`: the gear left at home is written down in one place (`left` and `chests` in `endgame.obsidianTrip`) and always comes back; no new tools are made while any of it is left or while it's out.

No walk without something real to show for it. On its way down its mine it leaves what's no use there in its shelter (`lightForTheMine`: `noUseDownThere`; 18 slots in use or fewer is light), so its bag isn't nearly full again in minutes; what its floors' chests took is enough with 30 slots or fewer in use, with no climb home for the last few; and the home nearest its mine is its shelter, also from a few blocks off it. Down there it smelts and crafts at the nearest floor with a furnace (`toFloorFurnace`), and makes its spare pickaxes while it's there (`enoughPickaxe`). Its workshop only uses what's in the building it's in (`keepNear`): the shelter's furnace gets its batch on the way down its mine. Its house's chests are cleaned only once they're filling up or hold too many cheap tools.

Coal always comes the same way (`getCoal` in `src/skills/getCoal.ts`; the sources in `world.ts` keep the order): what shows in daylight in the land round its home (`coalTrip.ts`: a wide ring, walked in `overGround`, only coal dug), then charcoal from logs, then its mine. Its chests keep 256 logs and 128 planks (`woodStock.ts`); with both there it cuts no more for itself (`woodEnough`).

Getting an item goes through one planner, `acquire(item, n, liveWorld)` (`src/skills/acquire.ts`, sources in `src/skills/world.ts`); the `ensure*` helpers are thin wrappers over it and must not call each other. What the bot has right now (tool tiers, food, shelter, bed) is computed in `src/skills/capabilities.ts`, never cached. Command modules load `skills/curriculum` and other commands lazily (`await import(...)`): a static import closes a cycle through `commands/registry.ts`.

## OpenAI Integration
The bot communicates with OpenAI through:
- `aiManager.ts` - Handles message processing and API communication
- Function calling with GPT models to execute specific actions
- Tools API for structured action handling
- Tool definitions rely on strict mode (`zodFunction` sets `strict: true`), so tool params must be `.nullable()`, not `.optional()`
- Do not switch to OpenRouter or other non-OpenAI providers: they do not reliably enforce strict tool arguments (see README "AI Model and Providers")

## TypeScript Type Checking

The project uses TypeScript for type safety. Always run type checking before submitting changes:

```bash
npm run tsc
# or
bun run tsc
```

### Common Type Issues and Solutions

1. **Mineflayer Type Extensions**
   - Some Mineflayer properties/methods might not be properly typed in @types
   - For runtime-available properties not in types, use `// @ts-ignore` with comments
   - Example: `// @ts-ignore - vehicle property exists at runtime but is not in type definition`

2. **Command Queue Types**
   - All commands must follow the `CommandType` interface from `schemas/types.ts`
   - Required fields: `id`, `command`, `priority`, and optional `args` and `retryCount`
   - When adding commands to queue, ensure all required fields are provided

3. **Zod Schema Synchronization**
   - Ensure Zod schemas in `schemas/mainSchemas.ts` match TypeScript types in `schemas/types.ts`
   - The `CommandSchema` must include all fields used in the code

4. **Unused Imports and Variables**
   - TypeScript flags unused imports and variables as errors
   - Remove unused code or use `// @ts-ignore` with explanatory comments if needed

### Type Safety Best Practices

- Define explicit return types for all functions: `function example(): ReturnType {}`
- Use type guards for runtime type checking: `if (typeof x === 'string') {}`
- Avoid using `any` - use `unknown` with type assertions instead
- Create interfaces/types for all complex data structures
- Maintain proper type definitions for third-party libraries
- Validate all external data using Zod schemas

### Handling Advanced Type Issues

For challenging type issues, you can create custom type definitions:

```typescript
// Example: Creating a module declaration for a missing plugin type
declare module 'mineflayer-example-plugin' {
  interface Bot {
    examplePlugin: {
      methodName(): void;
    }
  }
}
```

## Development Workflow
1. Create new features in the appropriate module directory
2. Ensure proper TypeScript typing and validation
3. Add new commands to `src/commands/all.ts` (one line)
4. Test functionality in-game with natural language commands
5. Document changes in code comments

## Best Practices
- Use Zod schemas for all data validation
- Keep functions small and focused on a single responsibility
- Leverage TypeScript's type system for safety and documentation
- Handle Minecraft-specific edge cases (disconnects, respawns, etc.)
- Log important events and errors with appropriate detail
- Ensure graceful error handling for all user interactions