// Path: src/building/architect.ts
// The architect: a stronger model than the one that plans its days, asked
// twice for a building, once for each part: first the building itself, then,
// with that before it, what goes in it and its garden. It's shown the place
// (its biomes above all), what the bot has and what can quickly be had round
// there, and the rest is up to it. The prompts name no style and no
// materials of any one biome: they only say what keeps a house usable, and
// how to draw one that can be built. Each answer is one function call with
// a 3D matrix, and that's what is built. Never inside a task: the bot lives
// on meanwhile.

import OpenAI, { type ClientOptions } from "openai";
import { zodResponsesFunction } from "openai/helpers/zod";
import { z as zod, type z } from "zod";
import { OPENAI_API_KEY } from "../config/env";
import { overBudget, buildingPaced, recordCall } from "../planner/cost";
import { ArchitectSchema, FurnishingSchema, MIN_HEIGHT, MIN_SIDE, type Design, type Furnishing } from "./design";
import type { Supplies } from "./materials";
import { FIRST_HOME, inOne as drawnInOne, RING, type Kind } from "./kinds";
import { conceptFor, conceptText, shuffled, type Draw } from "./concept";
import { roofsText, themeText, tonesText } from "./tones";

const MODEL = "gpt-6.2-sol";
// A big house thought over takes minutes
const TIMEOUT_MS = 10 * 60_000;

/** What the architect is told (all of it seen or remembered by the bot). */
export type Brief = {
  /** The game's version: which biomes, blocks, items and recipes there are. */
  version: string;
  /** The biomes at its place and round it, in words. */
  biomes: string;
  /** The most room there is for it, its garden included. */
  size: { side: number; height: number };
  supplies: Supplies;
  /** Of the stock, what's down in its mine (a long way to carry). */
  farStock: Map<string, number>;
  /** Every full block a house can be built of in this game, in words. */
  blocks: string;
  history: string[];
  /** The villagers' workstations none of its buildings has yet, in words (see stationsText); "" for none. */
  stations?: string;
  /** Houses it has built. */
  before: string[];
  /** The kind of building it is (building/kinds). */
  kind?: Kind;
  /** The kinds the architect chooses between, the bot's own first choice first, each with why it would suit now. */
  options?: Array<{ kind: Kind; why: string }>;
  /** What this building's own shape and colours are drawn by (building/concept): its world and how many it has built. */
  draw?: Draw;
};

const DRAWN = `- Never put a space in a row: '.' is empty, and a space moves all that comes after it.
- The key gives each character one block and, where it needs them, facing, half and axis. The same block facing another way is another character. Use only printable single characters.
- facing: stairs: the way they climb (the high side); on a roof they face UP the slope; as a seat, its back is the high side. door: the way you look walking in from outside. bed: from its foot to its head. chest, furnace, barrel: the way its front faces (into the room). wall_torch, ladder, painting: away from the wall it's on. trapdoor: away from the block it hangs on. fence gate: either way through it.
- half: stairs, slabs and trapdoors: bottom or top of the cell. A trapdoor can also be "open": it stands upright, flat against the block it hangs on (its facing points away from that block). lantern: always top, hanging from the block over it.
- axis of logs and other blocks with a grain: y upright, x west-east, z north-south.
- Sand, gravel and the like fall, so they aren't built with themselves.`;

const MADE = `Everything is made by the game's own recipes, so count what each block takes, all the way down: most stairs take 6 blocks for 4, slabs 3 for 6, walls 6 for 6; polished, cut and brick forms are mostly 4 for 4; 4 of a sand make 1 of its sandstone; a log makes 4 planks, but a bamboo block (9 bamboo) only 2; 6 glass make 16 panes; 9 ingots make a block; a stripped log (stripped_<tree>_log) is its log, 1 for 1 (the bot takes its bark off with its axe). Smelting takes a furnace and coal (a coal does 8): glass, stone, smooth blocks, bricks, ingots.`;

const HOW_DRAWN = `- Decide the size first. layers[y][z][x]: y up from 0 (the floor), z from north (0) to south, x from west (0) to east. Every row has exactly \`width\` characters, every layer exactly \`depth\` rows, and there are exactly \`height\` layers: count them. '.' is air.
- Layer 0 is level with the ground outside (it takes the place of the top of the ground). People walk in layer 1.
${DRAWN}
- A door is drawn only in its lower cell; leave the cell above it '.', and 2 free cells, one above the other, in front of it on both sides. There's a full block under it.
- Its front, with its main door on layer 1, is its south side (the last row): the bot turns the whole building so that side faces what it serves.
- Every block touches another by a face, all the way down to the ground.
- At the end, look at your drawing from all four sides and from above: what runs round the building (its foot, its ledges, its eaves) goes all the way round, with no row missing, unless you mean it to stop.`;

const HOW_PUT_IN = `- A bed is drawn only at its foot; its head is the next cell toward facing, also '.' in the building; leave it '.'.
- A painting is drawn in one cell, in front of a full block of the wall. The game picks its size, up to 4 by 4: leave the wall free round it.
- An armor stand is 2 cells high. The cell over a chest stays free, or it doesn't open. A slab on a fence lies on it as a "bottom" one.
- Everything has something to go on. Chests, barrels, furnaces, beds, armor stands, torches, pots and carpets stand on a full block (pots also on a slab). Paintings, wall torches, ladders and trapdoors are attached to a full block beside them, or to one you put there. Lanterns always hang from a block over them and never stand on anything, inside and out: where there's nothing over, put up something to hang them from, or use torches. Nothing goes on, under or against a chest, barrel, furnace, crafting table, smithing table, cauldron, composter, bed or door. Leaves go on the ground or against any block; only trapdoors go against leaves, and nothing stands on them or hangs from them.
- What you put outside stands on the ground: in layer 1 or higher. Layer 0 is the ground itself, and only a path or a floor is laid in it; a block, a trapdoor or a pot drawn there ends up sunk in a hole. Plants outside go in layer 1, on the ground where the building's layer 0 is '.', or on a block you put there. Flowers and bamboo grow on dirt or grass, bamboo on sand as well. A cactus stands on sand, so only where the ground is sand already, with nothing beside it.`;

const FURNITURE_IDS = "chest, barrel, furnace, smoker, blast_furnace, crafting_table, smithing_table, cartography_table, fletching_table, stonecutter, loom, lectern, anvil, brewing_stand, enchanting_table, bookshelf, hay_block, cauldron, composter, beds (white_bed..., homes only), armor_stand, painting, lantern, torch, wall_torch, carpets, wool, flower_pot and potted_<plant>, any small flower, bamboo, cactus, leaves (<tree>_leaves), dirt, ladder, trapdoors (also open ones)";
const FURNITURE_MADE = "8 planks make a chest; 6 planks and 2 wooden slabs a barrel; 4 planks a crafting table; 8 cobblestone a furnace; 4 planks and 2 iron_ingot a smithing_table; 7 iron_ingot a cauldron; 7 wooden slabs a composter; 5 iron_ingot, a furnace and 3 smooth_stone a blast_furnace; 1 iron_ingot and 3 stone a stonecutter; 2 sticks, 1 stone_slab and 2 planks a grindstone; 2 string and 2 planks a loom; 2 paper and 4 planks a cartography_table; 2 flint and 4 planks a fletching_table; 4 wooden slabs and 1 bookshelf a lectern; 1 blaze_rod and 3 cobblestone a brewing_stand; 3 iron blocks and 4 iron_ingot an anvil; 8 sticks and 1 wool a painting; 6 sticks and 1 smooth_stone_slab an armor_stand; 1 torch and 8 iron nuggets (an ingot is 9) a lantern; 1 coal and 1 stick 4 torches; 3 bricks a pot; 2 wool 3 carpets.";

const PLOT = `ITS PLOT has two parts. Its walls stand inside the inner box the request gives as its own size. The ring of ${RING} cells round that box, on every side, is only for what sticks out and what stands at its foot: eaves, ledges, an awning, steps, a porch's posts, a balcony, a hedge, planters. No room and no wall goes in the ring. The drawing is as big as the whole plot, ring included.`;

const PALETTE = `THREE MATERIALS, ONE JOB EACH. Before you draw, choose and name in \`palette\`:
- its structure: what its posts, beams and frame are made of (a log, or a stone);
- its fill: what its walls are made of between them;
- its roof: what its roof, or the bands round its levels, are made of: never the fill's material, and of another colour than the fill and than the structure (dark over pale, cool over warm, or the other way). It stands out against the land too: where snow or pale sand lies round it, a dark or a coloured roof, never a pale one;
- its floors, the ground's and those between its levels: of another material than its walls, as its roof is. Walls of one material, floors and roof of another: planks or slabs of a wood, or a stone of another tone than the walls' (the structure's or the roof's material, in one of its forms, does well). In layer 0 the cells under its walls are the walls' own footing, of the walls' or the structure's material; only the cells inside them are floor. Looking in from above, one sees at once where a wall ends and the floor begins;
- one accent, used a few times only. Copper and its cut forms turn green in the open air within days: take it only where that green is wanted, and for what it suits (a roof's cap, a chimney's top, a band), never for sills, frames or anything at a window.
The three are three tones one can tell apart from far off: most often a dark one, a pale one and one between them or of a colour. Two forms of one wood or of one stone (a log and its planks, a stone and its bricks or tiles) are one tone, and fill one job only. The grey stones are one tone between them (stone, cobblestone, andesite, tuff, gravel and all their forms): at most one of the three is a grey stone; the others are a wood, a pale block, a dark one or a coloured one.
Take them from what's in stock first, as the place has them. The request sorts the stock by tone, says which of it could pay for a roof, and where it can names which tone does which job this time: keep to that, so this building's colours are its own and not those of the last one; within a tone the block is yours to choose. Where it names none, take the three from three different tones, the strongest for the roof. Count the roof before you choose its material: all of it must come out of the stock (stairs take 6 blocks for 4), or the bot builds it of something else. A metal's blocks take 9 ingots each, about 14 ingots for every stair of a roof: copper roofs only a small building, a dormer or a tower's cap, never a big roof without thousands of ingots. Use each for its job everywhere, and nothing else in bulk.`;

const FLUSH = `NOTHING IS FLUSH:
- The roof is wider than the walls: its lowest row lies 1 cell outside them along the eaves, and it runs 1 cell past the wall at each gable end too, in the ring, and no further. A flat roof is one layer of slabs that does the same.
- Whatever its shape (the request may say which), a sloping roof is of stairs, each row one cell in and one up from the last and running its whole length, the cell past each gable end included; slopes of one pitch that face each other are mirror images; its ridge or its top is one row of slabs or blocks of the roof's material, never two rows high. One layer thick: under it is the room or the loft, not more roof.
- Its rim, at each gable end: the outermost stair of every row, in the roof's material or, where the lists have one, a second, darker or paler one. In the cell under each stair of the rim sits an upside-down stair (half top) of the same material climbing the other way, so the rim is a band two thick whose underside slopes too, not a row of steps. The wall under the gable is closed, 1 cell back from the rim.
- Its posts show: at its corners, and one every third or fourth cell between, from the ground to the roof, in the structure's material; the fill stands between them.
- No stretch of wall longer than 4 cells is bare: a post, a window or a door breaks it.`;

const PARTS = `NEVER ONE BOX. It's put together of two or three parts of different height and width, the way the request says for this one. One part is clearly the tallest, and each has its own roof. Its materials tie them together: the stone of its footing comes back as a band or as the rim of its roofs, and its roofs are all of the one roof material. Its look is its outline against the sky, never its size: a small building with a strong outline beats a big plain one.`;

export const ARCHITECT = `You're a master Minecraft builder. Design one building of the kind you're asked for, for the job it's asked for. A bot crafts its blocks and places them just as you draw them. Nobody corrects your drawing, so take care with it. Someone else furnishes it afterwards: leave its rooms empty, and good to furnish. Answer by calling submitHouse once.

ITS KIND AND SIZE come first: the request says what it is, what it's for, how big and how many floors; where it offers several kinds, you choose one and name it in \`type\`. Build it at that size: a small building stays small, only the biggest kinds use all the room. Make it look like such a building people built there by hand.

${PLOT}

ITS LOOK has two sources, both in the request. Its kind says what shows its job: a shed looks like a shed and a barn like a barn, never a castle or a fort, with battlements and towers only where the kind says so. And this one's own shape is given with it: how its parts are put together, its roof and one feature of its own, drawn for this building alone so that no two of its kind are alike. Build both: what its kind needs, in that shape. The biome gives its materials, colours and details.

BUILT AS PEOPLE BUILT. Take your ideas from the houses people built by hand in times past, out of what they had round them, and make one of your own that belongs to this place:
- A small house of one floor is mostly wood, with some stone; or, where the land gives it, sandstone, terracotta or whatever else the place is made of, instead of the wood.
- A bigger one, with more floors, stands on a strong base that keeps creepers out: its floor and the lowest 2 layers of its walls and corners of blocks as hard as stone (stone, cobblestone and deepslate in any of their forms, bricks, copper blocks), not of wood, sandstone, terracotta, wool or glass; the floor of another of them than the walls. Only those 2 layers: above them its walls, the floors over it, its roof and its details are yours to be creative with, anything from round there that suits the biome and its kind.

ALL BUT A FEW BLOCKS FROM STOCK. The building is made of what the bot has in its chests, and of what that makes (a stone polished, cut or made into bricks, stairs and slabs is still its stock). What it would have to go and gather is for the local touch and the details only: a few blocks, never a material or a part.

${PARTS}

${PALETTE}

${FLUSH}
- A ledge, a band of the roof's or the accent's material, or a little roof runs round it between its levels, 1 cell out.

ITS PLACE gives it its character: let the biome it stands in, and those round it, inspire its shape, its colours and its details. Where biomes meet, mix them however you like. Make it unlike the ones it has built before.

EVERY LEVEL IS DIFFERENT, so that from outside one can tell each from the one below by its shape, not only its colour. Change its outline (set back, or jutting out on upside-down stairs), its main wall material or pattern, the shape and places of its windows, and its details (pillars, buttresses, arches, niches, ledges), and give it something of its own (a balcony, terrace, bay, gallery or turret). Plan each level's outline, height and main feature before you draw it. Never copy one level's walls to the next.

For windows, wooden fences are an easy first choice, as they need no smelting. Near a desert, a beach or another sandy place, glass is welcome and comes first, above the ground floor of a bigger one. A garden is welcome as well: it's part of the size, and where layer 0 is '.' the ground stays. So are leaves, where the lists have them (the bot cuts them with shears, and put there they stay): a bush on a post, green under an eave or on a ledge.

ROOMS. It has the rooms the request lists, each a real room for its use: walls between them, and a doorway 2 high from one to the next. A main room or hall is at least 5 by 5 inside, the others at least 4 by 4; rooms are at least 3 blocks high inside (halls 4). No room or passage only 1 wide. A tower has one room a level, at least 3 by 3 inside. Name each room in \`rooms\`: what it's called, what it's for, its floor and where it is on that floor.

Keep it usable:
- There's a way in, and from there to every room and floor. Doorways and ways through are at least 2 high.
- In the rooms there's space to move and to put furniture, with plenty of plain wall for chests and barrels: the bot stores a lot.
- It keeps mobs out: its rooms have walls, floors and a roof with no gaps, but for doors, windows and the way up. Terraces, courtyards and roofs to stand on can be open.
- Up to another floor, steps 2 wide: plain full blocks beside a wall, each pair one further along and one higher, the last one a level below the floor above. That floor is open 2 wide over the last three, with a free landing at both ends: nothing goes in the way up. From the side (s a step, f the floor above):
  ff...fff
  .....s..
  ....s...
  ...s....
  ..s.....
- In a tower, or a part under 7 wide, a ladder on one wall instead, with the floor above open 1 by 1 over it.

How it's drawn:
${HOW_DRAWN}

You can use, as block ids, the full blocks you're given the names of, and stairs, slabs and walls (*_wall) wherever the game has them in those materials. Of wood and bamboo also fences, fence gates, doors and trapdoors. Glass, glass panes, ladders and leaves (<tree>_leaves) too. Stay within what's in stock, what can be gathered near by, and what those make. ${MADE}`;

export const FURNISHER = `You're a master Minecraft interior designer. A building stands, empty. Furnish it the way the best players do, so it feels lived in and has a character of its own, and make its garden. It's one of the bot's own buildings: the request says which kind and what it's for. The bot crafts everything and puts it in just as you draw it. Nobody corrects your drawing, so take care with it. Answer by calling submitFurnishing once.

You get the building's 3D matrix, its key and its rooms with their uses. Find its doors, windows, steps and ceilings first, floor by floor, then furnish each room for its use. Then draw what you put in on a matrix of exactly the same size, lined up cell for cell with the building's. Only cells that are '.' in the building can be used; what's drawn on one of its blocks is left out. The building itself isn't changed.

What it needs:
- What its kind takes: the request says what goes in it, and that's what shows what it's for (a field shed's hay and composters, a smithy's anvil, a library's bookshelves). A home: a bed, a crafting table and two furnaces, each easy to get to; in the main bedroom a double bed: two beds side by side, the same facing. Any other building has no bed at all.
- Lots of storage, neatly along the walls: the bot keeps everything it gathers. A big building (12 by 12 or more) has at least four double chests and four barrels, a smaller one about half of that. Two chests side by side with the same facing make a double chest; never three in a row.
- The ways stay clear, 2 high: doors and doorways with the 2 cells on both sides of them, the steps with the cells over them and at both their ends (the upper end is on the next floor, where one comes off the last step), and on each floor a way at least 1 wide that joins them all with the bed, the storage and the furnaces. Where there's no room for both, leave the furniture out. Nothing is ever put on the steps, over them or in the opening above them: it's left out. At the end, walk through your drawing from the front door to every room and floor, and move whatever is in the way.
- It's lit well enough that no mobs appear: every room, and any terrace or flat roof of full blocks one can stand on. Roofs of stairs and of lower-half slabs need no light (nothing appears on them): no torches on those.

Which way to go, as you like it:
- Every room has its own use and look (a hall, a kitchen, a workshop, a storeroom, a bedroom, a study...), furnished in groups as players do: a table with its seats, a counter, a bed with a table beside it, a workshop corner. No bare rooms, and no two alike.
- Furniture of simple blocks: tables of a fence with a slab on it, seats of stairs, counters and shelves of upside-down stairs, top slabs or trapdoors, wardrobes and beams of planks or logs, a hearth with the furnaces in it.
- Its materials and colours come from its place: the woods, stones, sands and plants of the biome it stands in and those round it, and what the bot has that suits them. Copper and its cut blocks, terracotta, wool and the like are welcome where they fit.
- Paintings, rugs, potted plants, and outside a garden with plants that grow there, a path and a bench.
- Its foot, in the ${RING} cells round its walls: where the lists have leaves (the bot cuts them with shears, and put there they stay), a hedge 1 high along at least two of its sides, right against the foot of the wall (the cell next to it, no empty cell between), with gaps at its doors, or bushes at its corners and on fence posts.
- Details outside, a few blocks each: shutters (a trapdoor drawn "open" on the wall block each side of a window), window boxes (a block of leaves or dirt in the layer right under a window's sill, with an open trapdoor on each free side), flower beds (a block of dirt standing on the ground in layer 1, never sunk in layer 0, with an open trapdoor in layer 1 on each free side and the flower on top in layer 2: beds come first for its flowers), a lamp post (fences 2 high, a fence arm, a lantern hung from it).
- Its way in: a lantern or a planter on each side of its main door, and a lantern hung under each front corner of its roof or ledge, where there's something to hang it from.
- In a tower: storage round the walls of its lowest room, one job a level above, and the ladder's cells left free.

How it's drawn:
- layers[y][z][x], as the building's: y up from 0, z from north (0) to south, x from west (0) to east. Exactly its number of layers, rows and characters: count them. '.' is where you put nothing.
${DRAWN}
${HOW_PUT_IN}
- It goes in layer by layer, from the bottom up.

You can use, as block ids: ${FURNITURE_IDS}; fences, fence gates and trapdoors; glass and panes; the full blocks you're given the names of, and their stairs, slabs and walls. Stay within what's left in stock, what can be gathered near by, and what those make. ${MADE} ${FURNITURE_MADE}`;

const DETAILS = `ITS DETAILS are what make it: each is a few blocks, and a small building has at least five different ones, most of them on its front.
- Shutters: beside a window, on the outside of the wall block next to it, a trapdoor drawn "open", one on each side of the window.
- A window frame, on a window or two where it suits and never on all of them: one thin piece of the building's own wood under the window (a trapdoor or an upside-down stair) and one over it, no wider than the window. Never of the accent's metal, of stone or of full slabs: those read as lumps on the wall.
- A window box: outside, in the layer right under a window's sill, one block of leaves against the wall (or dirt with a flower on it), with an open trapdoor on each of its free sides.
- A flower bed: a block of dirt standing on the ground, in layer 1 (never in layer 0: that's the ground itself, and it would be sunk in a hole), right against a wall or along the path; an open trapdoor in layer 1 on each of its free sides; the flower on top of it, in layer 2. Two or three in a row make a border. Beds come first for its flowers; a few more may grow in the grass.
- Bushes and a hedge, where the lists have leaves: leaves 1 or 2 high at a corner, a block of leaves on a fence post, a hedge 1 high along a side with gaps at the doors. A hedge stands right against the foot of the wall, in the cell next to it: no empty cell between them.
- A lamp post: fences 2 high, one fence as an arm off the top, a lantern hung from the arm; with no lanterns, a torch on top of the post.
- An awning: slabs or upside-down stairs over the door or a window, on fence posts or off the wall.
- A bench of stairs with a trapdoor at each end; barrels stacked by the door; a path of slabs or another ground block from the door across the ring; a chimney from the hearth to past the roof with a wall block on top.
Trapdoors, fences and gates are of the building's wood: 6 planks make 2 trapdoors, 4 planks and 2 sticks make 3 fences. Count them into the wood.`;

const WOOD_FIRST = `WOOD FIRST. Where the stock has logs, a small building is of wood: its frame of logs, its walls of planks (or a pale block) between them, its trapdoors, fences and door of the same wood. Stone is for its footing, its chimney, a base level and its roof or rim. Never all of stone while there's wood in stock.`;

/** The request for a small building drawn whole in one go: itself, what's in it and what's round it. */
export const HOUSE_IN_ONE = `You're a master Minecraft builder. Design one small building, whole: its walls and roof, everything in it, and what stands round it. A bot crafts its blocks and places them just as you draw them. Nobody corrects your drawing and nobody adds to it, so take care with it. Answer by calling submitHouse once.

ITS KIND AND SIZE come first: the request says what it is, what it's for and how big; where it gives this one a roof or a feature of its own, build those. Where the request offers types, you choose one: the one that fits where the bot is in its journey (what it has built so far, how much it has in stock, what its land gives), and one it hasn't built yet. Name it in \`type\`, and build that type as described, at its own size. It's small and stays small: its look comes from how it's put together, never from its size.

${PLOT}

${PALETTE}

${FLUSH}
- A building of two levels or more has a ledge, a band or a little roof between its levels that stands out 1 cell; or its upper level is smaller than the one below, and the rest of that roof is a terrace with a railing.
- It has one part outside its walls that's used: a porch under its roof, a terrace, a balcony, steps with a landing, or a fenced bed, as its type says.

${WOOD_FIRST}

${DETAILS}

ITS LEVELS. One job a level, each named in \`rooms\`: where it stores and works, where it sleeps. A level is one room, at least 3 by 3 inside and 3 high. The way up takes no floor: a ladder on one wall, with the floor above open 1 by 1 over it; or stairs outside along one side, up to a door on that level. Never a flight of steps inside.

ITS OPENINGS are few, and each one meant: one or two to a side, the same size, set evenly between the posts. Where there's no glass, a window is wooden fences or trapdoors as a lattice; where the lists have glass or sand, glass is welcome. Every opening of a room is filled from its sill to its head, however wide it is: never a railing with air over it. Only a porch, a terrace or a balcony is open.

WHAT'S IN IT, in the same drawing:
- What its kind takes: the request says. A home has a bed, a crafting table and a furnace; any other building has no bed.
- Storage along its walls, on the floor: in a home at least two double chests and two barrels; on a level that's its store, along every wall the door and the way up leave free. Two chests side by side with the same facing make a double chest; never three in a row.
- Light in every room, so no mobs appear: lanterns hung from the ceiling, or wall torches.
- A way 1 wide stays free, 2 high, from the door to the ladder or stairs, the bed, the storage and the furnace.

ITS WAY IN: its door has something over it (an awning of slabs or stairs, or the ledge above), a step before it where its floor is raised, and a lantern or a planter on each side.

AT ITS FOOT, in the ring: where the lists have leaves, a hedge 1 high along at least two of its sides, right against the wall, or bushes at its corners; a lantern hung under each front corner of its roof or ledge.

ALL BUT A FEW BLOCKS FROM STOCK. It's made of what the bot has in its chests, and of what that makes. What it would have to go and gather is for the local touch and the details only: a few blocks. Its place gives it its materials and colours: the wood, the stones and the plants of the biome it stands in. Make it unlike the ones it has built before.

It keeps mobs out: its rooms have walls, floors and a roof with no gaps, but for doors, windows and the way up. Terraces, porches and roofs to stand on can be open.

How it's drawn:
${HOW_DRAWN}
${HOW_PUT_IN}

You can use, as block ids, the full blocks you're given the names of, and stairs, slabs and walls (*_wall) wherever the game has them in those materials. Of wood and bamboo also fences, fence gates, doors and trapdoors. Glass and glass panes too. For what goes in it and round it: ${FURNITURE_IDS}. Stay within what's in stock, what can be gathered near by, and what those make. ${MADE} ${FURNITURE_MADE}`;

const list = (m: Map<string, number>): string => [...m].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).map(([item, n]) => `${n} ${item}`).join(", ") || "nothing";

/** What there is to build with, as both are told. */
function suppliesText(b: Pick<Brief, "supplies" | "farStock">): string[] {
  const far = new Map([...b.farStock].filter(([item, n]) => n > 0 && (b.supplies.stock.get(item) ?? 0) > 0));
  return [
    `The bot has (in all its chests and its bag; what it needs for itself is left out already): ${list(b.supplies.stock)}.`,
    far.size > 0 ? `Of that, this much is deep in the mine, a long way to carry (use what's at home first): ${list(far)}.` : "",
    `It can quickly gather round there, on top of that (about this many at most): ${list(b.supplies.finds)}.`,
    `It can smelt about ${b.supplies.smelts} items in all.`,
  ];
}

const inOne = (parts: string[]): string => parts.filter(Boolean).join("\n\n");

/**
 * What it can't get more of, at the end of both requests, worked out from
 * its stock. Clay: the bot can't swim or dig under water, where most clay is,
 * so bricks come only from the clay it has (a clay ball smelts into a brick).
 */
export function limitsText(stock: Map<string, number>, building = false): string {
  const n = (item: string): number => stock.get(item) ?? 0;
  const bricks = n("brick") + n("clay_ball") + 4 * n("clay");
  const blocks = n("bricks") + Math.floor(bricks / 4);
  const clay = bricks === 0 && n("bricks") === 0
    ? "There are no bricks and no clay: no brick blocks, brick stairs, slabs or walls, flower pots or terracotta made from clay (only terracotta the land round there has)."
    : `Bricks only from the clay it has: ${bricks} bricks in all${n("bricks") > 0 ? ` and ${n("bricks")} brick blocks` : ""}, so at most ${blocks} brick blocks (4 bricks each; stairs, slabs and walls take as many blocks as said above), or ${Math.floor(bricks / 3)} flower pots (3 bricks each), not both. Count what you draw of them against that.`;
  // (what its stock makes is its stock: only what it must go and get counts)
  const share = building
    ? `\n- At least 95% of its blocks are what's in stock (the list above) or made from it: deepslate made into polished deepslate, a log into planks, stone into bricks, stairs and slabs all count as stock. What the bot would have to go and gather (anything it has none of and can't make from what it has) is 5% of its blocks at most: every such block is a trip. Whatever is over that is changed for what's in stock.`
    : `\n- What the bot has none of and can't make from its stock (a flower, a plant, sand, anything from the land) is a few pieces at most, 5% of what you draw: every such piece is a trip. Beyond that, use what's in stock.`;
  const precious = `\n- No blocks of iron, gold, diamond, emerald or netherite anywhere (nor of raw iron or raw gold), however many ingots or gems the lists show: each takes 9, and those are for its tools, its armour and its way forward. Copper blocks are fine.`;
  return `LIMITS (keep to these):\n- Clay: the bot can't swim or dig under water, where most clay is, so it has only what's in stock. ${clay}${share}${precious}`;
}

/** How grown up its houses are by now, with so many built before. Pure. */
const grownTo = (built: number): string =>
  built === 0 ? "It's the bot's first house: a small one." : built === 1 ? "It's the bot's second house: bigger than its first." : "It has built a few by now: this one can use all the room there is.";

/** Where the bot is in its journey, for the choice of a type. Pure. */
const journeyStep = (built: number): string =>
  built === 0
    ? "It's the bot's first building: it has only its dug-out shelter so far."
    : `It has put up ${built} building${built === 1 ? "" : "s"} before this one (named below).`;

/** The one thing it has to keep to: what there is goes by the version. */
const versionText = (version: string): string => `The game is Minecraft: Java Edition ${version}. Only use blocks, items and recipes that version has; its biomes are that version's too.`;

/** The request for the building itself. */
export function briefText(b: Brief): string {
  return inOne([
    versionText(b.version),
    `The place. ${b.biomes}`,
    b.kind ? kindText(b.kind, b.size, journeyStep(b.before.length), b.options, b.draw) : `Room for it, its garden and anything that sticks out included: up to ${b.size.side} by ${b.size.side}, and up to ${b.size.height} layers high (no less than ${MIN_SIDE} by ${MIN_SIDE} and ${MIN_HEIGHT} high). It needn't be square. ${grownTo(b.before.length)}`,
    b.kind && drawnInOne(b.kind) ? `What goes in it: ${b.kind.inside}` : "",
    ...suppliesText(b),
    tonesText(b.supplies.stock),
    roofsText(b.supplies.stock, Math.max(MIN_SIDE, Math.min(b.kind?.side[1] ?? b.size.side, b.size.side - 2 * RING))),
    b.draw ? themeText(b.supplies.stock, Math.max(MIN_SIDE, Math.min(b.kind?.side[1] ?? b.size.side, b.size.side - 2 * RING)), b.biomes, b.draw, drawnInOne(b.kind)) : "",
    `Full blocks that can be built with, where there's what they're made of: ${b.blocks}.`,
    b.kind && drawnInOne(b.kind) ? woolText(b.kind) : "",
    b.kind && drawnInOne(b.kind) ? (b.stations ?? "") : "",
    b.before.length > 0 ? `It has built before: ${b.before.join("; ")}. This one looks like none of them.` : "",
    b.history.length > 0 ? `What the bot has been doing lately:\n${b.history.join("\n")}` : "",
    limitsText(b.supplies.stock, true),
  ]);
}

/** What a kind of building is to be, in words for the architect: its own size inside its plot's ring. Pure. */
// The smallest a type's walls and height can be, read from its words ("6 to 9 by 5 to 7", "2 levels, 8 to 10 high")
const leastWall = (walls: string): number => Math.max(...walls.split(" by ").map((part) => Number(/\d+/.exec(part)?.[0] ?? 0)));
const leastHigh = (levels: string): number => Number(/(\d+)(?: to \d+)? high/.exec(levels)?.[1] ?? 0);

// How many types of small home a request offers: a world's own few, so no two worlds start from the same list
const TYPES_OFFERED = 3;

export function kindText(kind: Kind, size: { side: number; height: number }, step = "", options: Array<{ kind: Kind; why: string }> = [], draw?: Draw): string {
  const range = ([a, b]: [number, number]): string => (a === b ? `${a}` : `${a} to ${b}`);
  // (its walls: what its plot leaves inside the ring)
  const inner = Math.max(MIN_SIDE, size.side - 2 * RING);
  const side: [number, number] = [Math.min(kind.side[0], inner), Math.min(kind.side[1], inner)];
  const high: [number, number] = [Math.min(kind.height[0], size.height), Math.min(kind.height[1], size.height)];
  const allFitting = (kind.types ?? []).filter((t) => leastWall(t.walls) <= inner && leastHigh(t.levels) <= size.height);
  // (its very first home: of the types that suit a first one, where there are two or more)
  const forFirst = allFitting.filter((t) => /first/.test(t.fits));
  const pool = kind.id === FIRST_HOME && forFirst.length > 1 ? forFirst : allFitting;
  const fitting = draw ? shuffled(pool, `${draw.seed}:types:${draw.turn}`).slice(0, TYPES_OFFERED) : pool;
  // What's drawn for this building alone (a kind built for one need keeps its kind's shape)
  const card = (k: Kind, turn = 0): string => (draw && !k.special ? ` ${conceptText(conceptFor(k, inner, { seed: draw.seed, turn: draw.turn + turn }))}` : "");
  if (fitting.length > 1) {
    const types = fitting.map((t) => `- ${t.name} (its walls ${t.walls}; ${t.levels}; fits ${t.fits}): ${t.look}.`).join("\n");
    return `What to build: a ${kind.name}. ${kind.job} ${step} Choose its type from these, and say which in \`type\`:\n${types}\nIts plot, and the most the drawing can be: ${size.side} by ${size.side} and ${size.height} layers high, its walls in the middle and the ring of ${RING} cells round them on every side; it uses what its type needs, not all the room there is. Its rooms: ${kind.rooms.join("; ")}.`;
  }
  // A bigger building: the bot's own first choice and what else would suit, for the architect to choose between
  if (options.length > 1) {
    const one = ({ kind: k, why }: { kind: Kind; why: string }): string => {
      const walls: [number, number] = [Math.min(k.side[0], inner), Math.min(k.side[1], inner)];
      const tall: [number, number] = [Math.min(k.height[0], size.height), Math.min(k.height[1], size.height)];
      return `- ${k.name} (${why}). ${k.job} What shows its job: ${k.look}${card(k, options.findIndex((o) => o.kind === k))} Its walls ${range(walls)} blocks a side, ${range(k.floors)} floor${k.floors[1] > 1 ? "s" : ""}, ${range(tall)} layers high, roof included. Its rooms: ${k.rooms.join("; ")}.`;
    };
    return `What to build: you choose between these kinds, the one that serves the bot best at this step of its journey (what it has built, what it has in stock, what it's doing lately). ${step} Say which in \`type\`, by its name, and build that one at its own size; it needn't be square, and it uses what it needs, not all the room there is.\n${options.map(one).join("\n")}\nIts plot, and the most the drawing can be: ${size.side} by ${size.side} and ${size.height} layers high, its walls in the middle and the ring of ${RING} cells round them on every side.`;
  }
  return `What to build: a ${kind.name}. ${kind.job} What shows its job: ${kind.look}${card(kind)} Its own size (its walls): ${range(side)} blocks a side, ${range(kind.floors)} floor${kind.floors[1] > 1 ? "s" : ""}, ${range(high)} layers high, roof included; it needn't be square, and it uses what it needs, not all the room there is. Its plot, and the most the drawing can be: ${size.side} by ${size.side}, its walls in the middle and the ring of ${RING} cells round them on every side. Its rooms: ${kind.rooms.join("; ")}.`;
}

/** What's said of beds, paintings and carpets, by what a kind is (beds only in homes: a field shed came out with one). */
const woolText = (kind: Kind | undefined): string =>
  kind && kind.group !== "home"
    ? `No bed anywhere: it isn't a home, nobody sleeps in it. Paintings and carpets only as far as the wool in the lists goes, none without any. Wool of any colour does for paintings; carpets are of a colour there is. "wool" in the lists is any colour.`
    : `The bed's wool is seen to apart from these lists: always draw the bed. Paintings and carpets only as far as the wool in the lists goes, none without any. Wool of any colour does for paintings; carpets are of a colour there is. "wool" in the lists is any colour.`;

/** What the one who furnishes it is told; `supplies`: what's left after the building. */
export type FurnishingBrief = Pick<Brief, "version" | "biomes" | "supplies" | "farStock" | "blocks" | "history" | "stations"> & { kind?: Kind };

// The villagers' workstations, what each is for the bot, and the trade it
// gives a villager who takes it (a bell can't be made: it isn't one)
const STATIONS: Array<{ id: string; does: string; trade: string; takes?: (n: (item: string) => number) => boolean }> = [
  { id: "blast_furnace", does: "smelts ore twice as fast", trade: "armorer" },
  { id: "brewing_stand", does: "potions", trade: "cleric", takes: (n) => n("blaze_rod") + n("blaze_powder") > 0 },
  { id: "anvil", does: "mends and joins enchanted gear", trade: "none", takes: (n) => n("iron_ingot") + 9 * n("iron_block") >= 40 },
  { id: "smithing_table", does: "netherite gear, armour trims", trade: "toolsmith" },
  { id: "grindstone", does: "mends plain tools", trade: "weaponsmith" },
  { id: "stonecutter", does: "cuts stone into stairs, slabs and bricks", trade: "mason" },
  { id: "lectern", does: "holds a book", trade: "librarian" },
  { id: "loom", does: "banners", trade: "shepherd" },
  { id: "cartography_table", does: "maps", trade: "cartographer" },
  { id: "fletching_table", does: "", trade: "fletcher" },
  { id: "cauldron", does: "holds water", trade: "leatherworker" },
  { id: "composter", does: "turns seeds into bone meal", trade: "farmer" },
  { id: "smoker", does: "cooks food fast", trade: "butcher" },
  { id: "barrel", does: "storage", trade: "fisherman" },
];

/**
 * The villagers' workstations none of its buildings has yet, that it can
 * make from its stock, as a line for a request ("" with none). Pure.
 */
export function stationsText(have: Set<string>, stock: Map<string, number>): string {
  const n = (item: string): number => stock.get(item) ?? 0;
  const missing = STATIONS.filter((s) => !have.has(s.id) && (s.takes?.(n) ?? true));
  if (missing.length === 0) return "";
  const one = (s: (typeof STATIONS)[number]): string => `${s.id} (${[s.does, s.trade !== "none" ? `a villager's ${s.trade} trade` : ""].filter(Boolean).join("; ")})`;
  return `WORKSTATIONS: its settlement has none yet of these: ${missing.map(one).join(", ")}. Put one or two of them in where they suit this building's use, a different one in each building over time: what the bot works with, and where villagers come to live, each takes a workstation as its trade.`;
}

const LIVED_IN =
  "It's lived in already. Its bed, crafting table, furnace, chests, barrels, table and seats are in its matrix and stay where they are: count them in, keep them easy to get to, and don't draw another bed or crafting table. Furnish the rest of every room round them, with much more storage. Its old lanterns, which stood on the floor, are being taken down: they aren't in its matrix, so light all of it anew, its roof too.";

/** The request for what goes in: the building first, as it was drawn. `livedIn`: it has some furniture, which stays. */
export function furnishingText(b: FurnishingBrief, d: Design, livedIn = false): string {
  const key = d.key.map((k) => `${k.symbol} = ${[k.block, k.facing && `facing ${k.facing}`, k.half, k.axis && `axis ${k.axis}`].filter(Boolean).join(", ")}`);
  return inOne([
    versionText(b.version),
    `The building: "${d.name}", ${d.width} wide, ${d.depth} deep, ${d.height} layers. ${d.description}`,
    b.kind ? `It's a ${b.kind.name}: ${b.kind.job} It looks like this: ${b.kind.look}\nWhat goes in it: ${b.kind.inside}` : "",
    d.rooms && d.rooms.length > 0 ? `Its rooms:\n${d.rooms.map((r) => `- ${r.name} (floor at layer ${r.floor}, ${r.where}): ${r.use}`).join("\n")}` : "",
    livedIn ? LIVED_IN : "",
    `Its key:\n${key.join("\n")}`,
    d.layers.map((rows, y) => `Layer ${y}:\n${rows.join("\n")}`).join("\n\n"),
    `The place. ${b.biomes}`,
    ...suppliesText(b),
    `Full blocks that can be used, where there's what they're made of: ${b.blocks}.`,
    woolText(b.kind),
    b.stations ?? "",
    b.history.length > 0 ? `What the bot has been doing lately (its home can show it):\n${b.history.join("\n")}` : "",
    limitsText(b.supplies.stock),
  ]);
}

// --- Its village's round square ---------------------------------------------------

/** The request for the furnishing of its village's round square. */
export const SQUARE = `You're a master Minecraft builder. The bot's village has a round square, paved already, where its buildings' roads meet: furnish it so it feels like the heart of a village. The bot crafts everything and puts it in just as you draw it. Nobody corrects your drawing, so take care with it. Answer by calling submitSquare once.

THE SQUARE is a disc 9 across: you draw on a 9 by 9 matrix (width 9, depth 9) and only the cells within 4.5 of its middle cell (column 4, row 4) are used; the corners are left empty. Layer 0 is the ground itself, paved already: draw it all '.'. Everything you draw stands on it, in layers 1 to 4 (5 layers in all, 0 to 4).

ITS MIDDLE is a campfire the bot puts there (cell column 4, row 4, layer 1: leave it '.'), and a bell goes in cell column 4, row 2, layer 1: leave that '.' too. The centrepiece is round them: a low ring of stairs or slabs and fences, a stone ring, benches facing the fire, a few lamp posts. It isn't a building, and nothing covers the campfire. Round the middle, make it a place to gather: seats (stairs facing the middle), planters and flower beds, lamp posts (a fence post with a lantern hanging from a block over it, or a torch), a notice board or a market stall, a small well-head that stays dry (no water or lava can be put in), a hedge of leaves. Small things well made are better than many.

ROADS come in from every side: keep the outermost cell on each of the four axes (column 4 at row 0 and row 8, row 4 at column 0 and column 8) free in all layers, and the cells beside it low (nothing over 1 high), so a road meets the square on all four sides.

How it's drawn:
- Layers[y][z][x]: y up from 0, z from north (0) to south, x from west (0) to east. Every row has exactly 9 characters, every layer exactly 9 rows, and there are exactly 5 layers: count them. '.' is air.
${DRAWN}
${HOW_PUT_IN}

You can use, as block ids, the full blocks you're given the names of, and stairs, slabs and walls (*_wall) wherever the game has them in those materials. Of wood and bamboo also fences, fence gates and trapdoors; lanterns, torches, leaves (<tree>_leaves) and any small flower. Stay within what's in stock and what those make. ${MADE}`;

/** The request: the place and what it has to build with (its buildings round it for its look). */
export function squareText(b: FurnishingBrief, buildings: string[]): string {
  return inOne([
    versionText(b.version),
    `The place. ${b.biomes}`,
    buildings.length > 0 ? `The buildings round it, which its roads come from: ${buildings.join("; ")}. The square should belong with them (their materials and colours) without copying any.` : "",
    ...suppliesText(b),
    `Full blocks that can be used, where there's what they're made of: ${b.blocks}.`,
    b.history.length > 0 ? `What the bot has been doing lately:\n${b.history.join("\n")}` : "",
    limitsText(b.supplies.stock),
  ]);
}

/** True when another design may be asked for this month. */
export const mayDesign = (): boolean => !overBudget() && !buildingPaced();

/** Asks once, and takes the answer as it is. Null when there's none. */
async function ask<T extends z.ZodType>(name: string, description: string, parameters: T, instructions: string, input: string, effort: "medium" | "high" = "medium"): Promise<z.infer<T> | null> {
  if (!mayDesign()) {
    console.log("Architect: no money left for designs this month.");
    return null;
  }
  // (the runtime gives up on a request after 5 minutes of its own: a design thought over takes longer, was
  // paid for and thrown away. The client's own limit, TIMEOUT_MS, stands)
  const openai = new OpenAI({ apiKey: OPENAI_API_KEY, fetchOptions: { timeout: false } as ClientOptions["fetchOptions"] });
  const response = await openai.responses.create(
    {
      model: MODEL,
      reasoning: { effort },
      instructions,
      input,
      tools: [zodResponsesFunction({ name, description, parameters })],
      tool_choice: { type: "function", name },
    },
    { timeout: TIMEOUT_MS, maxRetries: 0 }
  );
  recordCall("build", MODEL, response.usage?.input_tokens ?? 0, response.usage?.output_tokens ?? 0);
  const call = response.output.find((o) => o.type === "function_call");
  if (call?.type !== "function_call" || response.status !== "completed") {
    console.log(`Architect: no whole answer to ${name} (${response.status ?? "?"}${response.incomplete_details?.reason ? `, ${response.incomplete_details.reason}` : ""}).`);
    return null;
  }
  return JSON.parse(call.arguments) as z.infer<T>;
}

/**
 * Asks for a building, once, and takes it as it is. Null when there's no
 * answer. A small one (kinds' inOne) is asked for whole: what's in it and round it is
 * in the same drawing. The one request that decides how a building looks: it
 * thinks harder than the rest.
 */
export const askForHouse = (brief: Brief): Promise<Design | null> =>
  drawnInOne(brief.kind)
    ? ask("submitHouse", "The whole building with what's in it and round it: its materials, its size, its key, its 3D matrix and its rooms.", ArchitectSchema, HOUSE_IN_ONE, briefText(brief), "high")
    : ask("submitHouse", "The whole building: its materials, its size, its key, its 3D matrix and its rooms.", ArchitectSchema, ARCHITECT, briefText(brief), "high");

/** The one who chooses what's built next: told the bot's situation and what it could build. */
export const CHOOSER = `You plan what a Minecraft bot builds next in its settlement. It lives on its own in a survival world: it mines, farms, smelts, fights at night and works its way to diamond gear, the Nether and the End. It puts up one building at a time, many game days apart, so each one matters. You're told how things stand with it (what it has built, what it owns, what it has been doing lately, the land round its home) and every kind of building it could put up now.

Choose the one kind that helps it most as things stand: what it lacks, what its stock and its work call for, what its land suits. You're also told where everything it has stands, in the game's coordinates (x grows east, z grows south, in blocks), and near where each kind would go: look at how its settlement is laid out, what stands by what, which side of it is bare and what would crowd what's there, and let that weigh in your choice. Read its situation before the list: a bot whose chests are full needs room to store, one that smelts a lot a place to smelt, one with fields a place by them, one deep in its mine's ore and gear a smithy or a treasury, and so on. Where several would serve it about as well, take the one that makes its settlement more varied: a kind it has none of before a second of one it has. Answer by calling chooseBuilding once, with the kind's id just as it's listed.`;

/** What the chooser is told. */
export type Situation = {
  biomes: string;
  /** Its buildings so far, in order, each as "name (kind): what it is". */
  before: string[];
  /** How full its chests and barrels are together (0..1), its fields, the furnaces it runs. */
  full: number;
  fields: number;
  furnaces: number;
  stock: Map<string, number>;
  history: string[];
  /** Where each of its buildings and other places stands, one a line, with its coordinates and size. */
  layout: string[];
  /** Every kind it could build now, its own first choice first, each with why it would suit and near where it would go. */
  options: Array<{ kind: Kind; why: string; at?: { x: number; z: number } }>;
};

/** The chooser's request, in words. Pure. */
export function situationText(s: Situation): string {
  const range = ([a, b]: [number, number]): string => (a === b ? `${a}` : `${a} to ${b}`);
  const near = { fields: "by its fields", shelter: "by its shelter, where its mine and workshop are", home: "by the house it lives in" };
  return inOne([
    `The land round its home. ${s.biomes}`,
    s.before.length > 0 ? `It has built, in order:\n${s.before.map((b, i) => `${i + 1}. ${b}`).join("\n")}` : "It has built nothing yet.",
    `How things stand: its chests and barrels are ${Math.round(s.full * 100)}% full; it has ${s.fields} field${s.fields === 1 ? "" : "s"}; it runs ${s.furnaces} furnace${s.furnaces === 1 ? "" : "s"}.`,
    `What it owns (in all its chests and its bag): ${list(s.stock)}.`,
    s.history.length > 0 ? `What it has been doing lately:\n${s.history.join("\n")}` : "",
    s.layout.length > 0 ? `Where everything stands (x east, z south, y up, in blocks; a building's place is its north-west corner):\n${s.layout.map((l) => `- ${l}`).join("\n")}` : "",
    `What it could build now:\n${s.options.map(({ kind: k, why, at }) => `- ${k.id}: ${/^[aeiou]/.test(k.name) ? "an" : "a"} ${k.name}. ${k.job} It goes ${near[k.near]}${at ? `, near x ${at.x}, z ${at.z}` : ""}. Walls ${range(k.side)} a side, ${range(k.floors)} floor${k.floors[1] > 1 ? "s" : ""}. In it: ${k.inside} (${why})`).join("\n")}`,
  ]);
}

const ChoiceSchema = zod.object({
  kind: zod.string().describe("The id of the kind you chose, just as it's listed."),
  why: zod.string().describe("One or two sentences: why this one serves the bot best now."),
});

/**
 * Asks which kind of building comes next, once: the kind it named, if it's
 * one of those offered, and why. Null with no answer or another kind.
 */
export async function askWhichKind(s: Situation): Promise<{ kind: Kind; why: string } | null> {
  const answer = await ask("chooseBuilding", "The kind of building the bot puts up next, and why.", ChoiceSchema, CHOOSER, situationText(s));
  const kind = answer && s.options.find((o) => o.kind.id === answer.kind.trim())?.kind;
  return kind ? { kind, why: answer.why } : null;
}

/** Asks for what goes on its village's square, once, and takes it as it is. Null when there's no answer. */
export const askForSquare = (brief: FurnishingBrief, buildings: string[]): Promise<Furnishing | null> =>
  ask("submitSquare", "Everything that stands on the round square: its key and its 3D matrix, 9 by 9 and 5 layers.", FurnishingSchema, SQUARE, squareText(brief, buildings));

/** Asks for what goes in a building, once, and takes it as it is. Null when there's no answer. */
export const askForFurnishing = (brief: FurnishingBrief, design: Design, livedIn = false): Promise<Furnishing | null> =>
  ask("submitFurnishing", "Everything that goes in the building and its garden: its key and its 3D matrix.", FurnishingSchema, FURNISHER, furnishingText(brief, design, livedIn));
