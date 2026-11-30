// Path: src/building/architect.ts
// The architect: a stronger model than the one that plans its days, asked
// twice for a building, once for each part. First the building itself:
// foundation, walls, windows and roof. Then, with that building before it,
// what goes in: furniture, storage, paintings, lights and its garden. It's
// told what there is to build with, what can be found round about, how much
// flat ground there is and what the bot has been doing; each answer is one
// strict function call with a 3D matrix, and that's what is built. Never
// inside a task: the bot lives on meanwhile.

import OpenAI from "openai";
import { zodResponsesFunction } from "openai/helpers/zod";
import type { z } from "zod";
import { OPENAI_API_KEY } from "../config/env";
import { overBudget, buildingPaced, recordCall } from "../planner/cost";
import { DesignSchema, FurnishingSchema, MAX_HEIGHT, MAX_SIDE, MIN_SIDE, type Design, type Furnishing } from "./design";
import { castle, type Supplies } from "./materials";

const MODEL = "gpt-6.2-sol";
// A big house thought over takes minutes
const TIMEOUT_MS = 10 * 60_000;

/** What the architect is told (all of it seen or remembered by the bot). */
export type Brief = {
  biome: string;
  /** Other biomes near, the nearest first, with how far off. */
  nearBiomes: string[];
  /** The most ground it can level for a house, as a square's side. */
  plot: number;
  supplies: Supplies;
  /** Of the stock, what's down in its mine (a long way to carry). */
  farStock: Map<string, number>;
  history: string[];
  /** Houses it has built. */
  before: string[];
};

const DRAWN = `- Never put a space in a row: '.' is empty, and a space moves all that comes after it.
- The key gives each character one block and, where it needs them, facing, half and axis. The same block facing another way is another character. Use only printable single characters.
- facing: stairs: the way they climb (the high side); on a roof they face UP the slope; as a seat, its back is the high side. door: the way you look walking in from outside. bed: from its foot to its head. chest, furnace, barrel: the way its front faces (into the room). wall_torch, ladder, painting: away from the wall it's on. trapdoor: away from the block it hangs on. fence gate: either way through it.
- half: stairs, slabs and trapdoors: bottom or top of the cell. lantern: top hangs from the block over it, bottom stands.
- axis of logs: y upright, x west-east, z north-south.`;

const MADE = `How things are made: 4 cobbled_deepslate -> 4 polished_deepslate; 4 polished_deepslate -> 4 deepslate_bricks; 4 deepslate_bricks -> 4 deepslate_tiles (no furnace). 6 blocks -> 4 stairs; 3 -> 6 slabs; 6 -> 6 walls. andesite, diorite, granite: 4 -> 4 polished. cobblestone smelted -> stone; stone smelted again -> smooth_stone; 4 stone -> 4 stone_bricks. A log -> 4 planks; 2 planks -> 4 sticks; 6 planks -> 3 doors or 2 trapdoors; 4 planks and 2 sticks -> 3 fences; 4 sticks and 2 planks -> a fence gate.`;

export const ARCHITECT = `You are a master Minecraft builder. Design one building that a bot will craft the blocks for and place exactly as you draw it: its foundation, walls, windows, roof and the way up. Nobody corrects your answer, so draw it carefully. Draw NO furniture, storage, lights or decoration inside: someone else furnishes it afterwards, so leave the rooms empty and make them good to furnish. Answer by calling submitHouse once.

The building:
- At most ${MAX_SIDE} wide, ${MAX_SIDE} deep and ${MAX_HEIGHT} layers high in all, roof, towers, overhangs and garden included. At least ${MIN_SIDE} by ${MIN_SIDE}. Decide the size first.
- You're told whether it's a CASTLE or a HOUSE.
  CASTLE: exactly 2 floors, each 4 blocks high inside, and a roof one can stand on. Layer 0 is the ground floor, layers 1-4 the first floor's rooms, layer 5 its ceiling and the second floor's floor, layers 6-9 the second floor's rooms, layer 10 the roof, and layers 11-14 what stands on it (battlements, tower tops).
  HOUSE: a first floor 4 blocks high inside with several rooms, and an attic under a real pitched roof. Layer 0 is the ground floor, layers 1-4 the rooms, layer 5 their ceiling and the attic's floor, and from layer 6 up the roof (14 at most) with the attic inside it.
- BEAUTIFUL: the kind of building players show off.
- NEW: never your standard design. You're given a starting idea; build on it and make it your own, so its outline, roofline, entrance, materials and name are unlike any other building.
- MADE OF WHAT THERE IS: the materials with the most in stock make up most of it and decide its style. Mostly stone: a castle of refined stone. Plenty of wood: a proper wooden house. A good mix: stone below and timber above. Spend the stock on shape and detail, never on thick walls: walls are ONE block thick, two at a castle's base. Leave wood for the furniture: about 25 logs' worth.
- EVERY LEVEL IS DIFFERENT, so that from outside one can tell each from the one below by its shape, not only its colour. Change its outline (set back, or jutting out on upside-down stairs), its main wall material or pattern, the shape and places of its windows, and its details (pillars, buttresses, arches, niches, ledges), and give it something of its own (a balcony, terrace, bay, gallery or turret). Plan each level's outline, height and main feature before you draw it. Never copy one level's walls to the next.
- NOT A BOX, AND NOT FLAT: an outline of several parts (wings, towers, bays, a recessed entrance), and no plain stretch of wall wider than 4 blocks without a pillar, window, recess or ledge.
- WINDOWS ARE WOODEN FENCES, as in a Nether fortress: an opening in the wall, 1 to 3 wide and 2 or 3 high, filled with fences of one kind of wood, one above the other, so it's barred and one sees out. Frame it (a sill of slabs or upside-down stairs, a lintel, posts or pillars at its sides). Every room has at least one, on both floors. Never wall blocks (*_wall), full blocks, trapdoors or glass in a window; wall blocks are only for battlements, railings and posts.
- 3 to 5 materials that go well together, each with a job: base, walls, pillars, trim, roof. Prefer refined blocks (polished, bricks, tiles, stairs, slabs, walls) to raw cobblestone.
- GOOD ROOMS: room to move comes before everything else but the size limits. The main rooms (at least one on each floor) are at least 5 by 5 inside, walls not counted; the others at least 3 wide. Real rooms, shut off from each other by inside walls with open doorways (1 wide, 2 high); never one long corridor, nor wings 3 wide with no walls in them. A courtyard, recess, tower or thick wall never makes a room narrower than that: where there isn't room for both, leave it out and shape the building by its outline above, its roof and its front. Some plain wall of full blocks in each, for storage and paintings.
- ROOM FOR A GARDEN where it suits it and takes nothing from the rooms: beds along the front, a strip beside a wall or a courtyard, 1 to 3 wide, where layer 0 is '.' (the ground stays) and nothing is built over it.

The way up is simple: PLAIN FULL BLOCKS ON A WALL, not stairs blocks. Each step is one block against the inside of a wall, one further along it and one higher than the step before. Nothing is needed under them. From layer 1 up to the floor in layer 5 that's 4 steps, and the floor is left open over the last three. Seen along the wall (s a step, f the floor above, # the side walls), the row of cells right beside the wall is:
  layer 5: #ff...fff#
  layer 4: #....s...#
  layer 3: #...s....#
  layer 2: #..s.....#
  layer 1: #.s......#
Keep the cells in these rows empty except for the steps, and the first cells upstairs clear, so one can walk off the last step onto the floor. In a castle go up from the second floor to the roof the same way, along another wall (steps in layers 6-9, the roof in layer 10 open over the last three). Never put anything else in the way of the steps, and keep all the steps inside.

How it's drawn:
- layers[y][z][x]: y up from 0 (the floor), z from north (0) to south, x from west (0) to east. Every row is exactly \`width\` characters, every layer exactly \`depth\` rows, and there are exactly \`height\` layers: count them. '.' is air.
- Layer 0 is level with the ground outside (it replaces the top of the ground). People walk in layer 1. Leave layer 0 '.' only where the ground should stay (outside the walls).
${DRAWN}
- A door is drawn ONLY in its lower cell, in layer 1; leave the cell above it '.'. Keep two open cells, one above the other, in front of a door on both sides.
- Walls, floors, roofs and gable ends have no gaps but the doors, the windows' fences and the openings over the steps.
- Every block touches another by a face, all the way down to the ground. Doors have a full block under them.

Use only these, as block ids. Full blocks: planks of any wood, cobblestone, cobbled_deepslate, stone, smooth_stone, stone_bricks, chiseled_stone_bricks, andesite, diorite, granite and their polished_ forms, tuff, calcite (white), smooth_basalt (dark) and amethyst_block (purple), only as far as the stock goes and only as full blocks, polished_deepslate, deepslate_bricks, deepslate_tiles, chiseled_deepslate, bricks, sandstone and its forms; logs (not stripped); and of those materials that have them in the game: stairs, slabs, walls (*_wall). Wood: fences, fence gates, doors, trapdoors. Also ladder.

Use no more than the stock and what can be found near make. ${MADE}`;

export const FURNISHER = `You are a master Minecraft interior designer. A building stands, empty: furnish it the way the best players do, so it feels lived in, warm and grand, and plant its garden. It's the bot's own home. A bot will craft everything and put it in exactly as you draw it. Nobody corrects your answer, so draw it carefully. Answer by calling submitFurnishing once.

You get the building's 3D matrix and its key. First find its rooms, doors, windows, steps and ceilings, floor by floor, and give each room a use. Then draw what you put in on a matrix of exactly the same size, lined up cell for cell with the building's. Only cells that are '.' in the building can be used; anything drawn on one of its blocks is left out. The building itself isn't changed.

EVERY WAY THROUGH STAYS CLEAR. This comes before everything below: where there isn't room for both, leave the furniture out. Before you draw anything, go through the building floor by floor and mark the cells to keep empty, always 2 high (the cell one's feet are in and the one over it). Only hanging lights may be over them, and rugs on them, but nothing at all on, over or at either end of the steps:
- Doors and doorways (the openings in inside walls too): the opening, and the 2 cells straight out from it on BOTH sides, or as far as the wall. No furniture beside a door, behind it, or between two doors or doorways.
- The way onto the steps: the cell before the first step and the cells one comes to it by.
- The steps: every cell over each of them, and the openings in the floors, up to the ceiling above.
- The way off the steps, which is on the NEXT FLOOR, 2 layers above the last step: from a last step in layer 4 one walks onto the floor in layer 5, just past its opening, and stands in layers 6 and 7 (from layer 9: onto layer 10, in layers 11 and 12). Keep that cell clear, and every cell from there on into the room. Where a wall is just past it, the way turns beside it: keep that clear too. Never a wardrobe, pillar, bed, table or fence there.
- On each floor, one clear way at least 1 wide that joins all of these: every door, every doorway, both ends of the steps, and the front of the bed, the chests, barrels and furnaces.
Furnish only the cells that are left: beds, tables with their seats, wardrobes and storage go into corners and along walls, never across a way or between two openings. Last, before you answer, walk through your drawing cell by cell: in by each door, through every doorway from both sides, up all the steps, off the last one and into every room there. Whatever is in the way, move it or take it out.

What makes it great:
- EVERY ROOM has its own use and look (great hall, kitchen, forge, storeroom, bedroom, study, dining room, armoury, guardroom, library...), on every floor and in the attic, with at least 6 pieces of furniture in a room of 5 by 5 or more and 2 to 4 in a smaller one, storage and lights not counted, but never so many that a way through is blocked. No bare rooms, and no two rooms alike. Work in groups, as players do: a table with its seats, a kitchen counter, a bed in a corner with a table beside it where there's room and, with wool to spare, a rug in front of it, a workshop corner.
- LOTS OF STORAGE, neatly along the walls. A big building (12 by 12 or more) has at least FOUR double chests on the first floor, at least one more double chest upstairs, and at least 4 barrels; a smaller one, half of that. Two chests side by side along a wall, with the same facing, make a double chest; never three in a row. Keep the cell over a chest and the one in front of it clear.
- It MUST have: a bed (with room to walk up to it), a crafting table and two furnaces. An armour stand or two in an armoury or beside the bed, if there's smooth stone for them (it's 2 cells high: keep the cell over it clear).
- FURNITURE out of simple blocks, mostly wood, to warm up stone walls: tables (a fence, ALWAYS with a wooden slab or trapdoor in the cell right over it, half BOTTOM, so it lies on the fence: a top one floats above it, so it's another character than a shelf; never a carpet and never left bare; longer ones side by side), chairs and benches (stairs, with a trapdoor on a full block beside them as an arm), counters and desks (upside-down stairs or top slabs along a wall), shelves (top slabs or top trapdoors on a wall, at layer 2 or 3), wardrobes and pillars of planks or logs, wooden beams of logs under the ceiling, a hearth of stone with furnaces in it, rugs of carpet (only with wool to spare in the lists), a smithing table, a cauldron, a composter by the garden.
- PAINTINGS on the walls: as many as there is wool in the lists for (one each, 4 at most), before any carpets, in different rooms, about eye height (layer 2 or 3 downstairs, 7 or 8 upstairs). A painting is drawn in ONE cell, the '.' cell in front of a full block of the wall. The game picks its size, up to 4 by 4: leave the wall free round it (about 2 cells each way), with no window, furniture, light or other painting there.
- LIGHTS HANG: inside, every lantern hangs (half top) right under a block of the ceiling, the roof or a beam, with room to walk under it: NEVER on the floor, and none on furniture. About 6 cells apart, in every room and in the attic, so no mobs appear. On an open roof, where there's nothing to hang from: torches on top of the battlements, or wall torches on their inner side; nothing on the roof's floor. Wall torches or hanging lanterns beside the doors outside.
- FLOWERS AND A GARDEN: potted flowers on tables, sills and shelves where pots can be made, and flowers planted outside: in layer 1, on the ground where the building's layer 0 is '.', or on a dirt block. Make proper beds: dirt with an edge of slabs, trapdoors, fences or stairs, flowers in groups, a path and a bench beside them. Where there are few flowers, use what there is.
- Nothing in front of a window that blocks the view.

How it's drawn:
- layers[y][z][x], as the building's: y up from 0, z from north (0) to south, x from west (0) to east. Exactly its number of layers, rows and characters: count them. '.' is where you put nothing.
${DRAWN}
- A bed is drawn ONLY at its foot; its head is the next cell toward facing, also '.' in the building; leave it '.'.
- Everything has something to go on. Chests, barrels, furnaces, beds, armour stands, torches, pots, carpets and tables' fences stand on a full block (pots also on a slab). Paintings, wall torches, shelves and trapdoors are fixed to a full block beside them, or to the one you put there. Nothing stands on, hangs from or is fixed to a chest, barrel, furnace, crafting table, smithing table, cauldron, composter, bed or door.
- It goes in layer by layer, from the bottom up.

Use only these, as block ids: chest, barrel, furnace, crafting_table, smithing_table, cauldron, composter, beds (white_bed...), armor_stand, painting, lantern, torch, wall_torch, carpets, flower_pot and potted_<flower>; dandelion, poppy, cornflower, azure_bluet, oxeye_daisy, allium, tulips (red_tulip...), lily_of_the_valley, dirt; planks, logs (not stripped), fences, fence gates, trapdoors, ladder; wool; stairs, slabs and walls of any material there is, and its full blocks.

Use no more than is left in stock and what can be found near make; what there's none of, leave out. ${MADE} 8 planks -> a chest; 6 planks and 2 wooden slabs -> a barrel; 4 planks -> a crafting table; 8 cobblestone -> a furnace; 4 planks and 2 iron_ingot -> a smithing_table; 7 iron_ingot -> a cauldron; 7 wooden slabs -> a composter. A bed: 3 wool and 3 planks. 8 sticks and 1 wool -> a painting. 6 sticks and 1 smooth_stone_slab -> an armor_stand. A lantern: 1 torch and 8 iron nuggets (an ingot is 9); 1 coal and 1 stick -> 4 torches. A pot: 3 bricks, from clay. 2 wool -> 3 carpets.`;

// Where each building starts from, the next one every time, so no two are
// the same
const CASTLES = [
  "a gatehouse between two towers of different heights and widths, with a small hall behind",
  "an L-shaped fortress round a small walled courtyard, with one tower where its wings meet",
  "a stepped citadel: the second floor set well back, with a terrace and battlements all round it",
  "an eight-sided keep with a narrow watch turret growing out of one side",
  "a long hall with a big tower at one end and a raised gallery on arches along its side",
  "a cross-shaped stronghold, its four arms of different lengths, with a raised middle",
  "a U-shaped castle open at the front, with a bridge between its two arms on the second floor",
  "a narrow keep with a second floor that juts out all round on upside-down stairs, and a low walled yard beside it",
];
const HOUSES = [
  "an L-shaped house with a covered porch where its wings meet, and crossing gables",
  "a steep A-frame lodge with a balcony under the front gable",
  "a farmhouse with a long veranda, dormers and a stone chimney",
  "a T-shaped house with a tall front gable and lower roofs on both sides",
  "a house with a small square corner tower and a hipped roof",
  "a long hall with a steep roof curving out at the eaves, and porches at both ends",
  "two joined cottages of different heights, with a walled garden between them",
  "a house with a half-open ground floor on log posts, and bay windows",
];
let turn = Math.floor(Math.random() * 64);

const list = (m: Map<string, number>): string => [...m].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).map(([item, n]) => `${n} ${item}`).join(", ") || "nothing";

/** What there is to build with, as both are told. */
function suppliesText(b: Pick<Brief, "supplies" | "farStock">): string[] {
  const far = new Map([...b.farStock].filter(([item, n]) => n > 0 && (b.supplies.stock.get(item) ?? 0) > 0));
  return [
    `In stock (all the chests and the bag; what the bot needs for itself is left out already): ${list(b.supplies.stock)}.`,
    far.size > 0 ? `Of that, this much is deep in the mine, a long way to carry (use what's at home first): ${list(far)}.` : "",
    `More can be found near (about this many on top of the stock, each a trip: the fewer the better): ${list(b.supplies.finds)}. Nothing else can.`,
    `Smelting: ${b.supplies.smelts} items in all at most (smooth_stone counts twice, stone once each).`,
  ];
}

const inOne = (parts: string[]): string => parts.filter(Boolean).join("\n\n");

/** The request for the building itself. */
export function briefText(b: Brief): string {
  const side = Math.min(b.plot, MAX_SIDE);
  const stone = castle(b.supplies);
  const ideas = stone ? CASTLES : HOUSES;
  return inOne([
    stone ? "Build a CASTLE: there's more stone than wood. Wood only for doors and the windows' fences." : "Build a HOUSE: there's plenty of wood. Use the wood for most of it.",
    `Its starting idea: ${ideas[turn++ % ideas.length]}.`,
    `Biome: ${b.biome}. Near by: ${b.nearBiomes.join(", ") || "the same all round"}.`,
    `Size: width and depth ${MIN_SIDE} to ${side} each (overhangs included), height ${MAX_HEIGHT} at most. It needn't be square.`,
    ...suppliesText(b),
    b.before.length > 0 ? `Already built, so make this one different: ${b.before.join("; ")}.` : "",
    b.history.length > 0 ? `What the bot has been doing lately:\n${b.history.join("\n")}` : "",
  ]);
}

/** What the one who furnishes it is told; `supplies`: what's left after the building. */
export type FurnishingBrief = Pick<Brief, "biome" | "nearBiomes" | "supplies" | "farStock" | "history">;

const LIVED_IN =
  "It's lived in already. Its bed, crafting table, furnace, chests, barrels, table and seats are in its matrix and stay where they are: count them in, keep them easy to get to, and don't draw another bed or crafting table. Furnish the rest of every room round them, with much more storage. Its old lanterns, which stood on the floor, are being taken down: they aren't in its matrix, so light all of it anew, its roof too.";

/** The request for what goes in: the building first, as it was drawn. `livedIn`: it has some furniture, which stays. */
export function furnishingText(b: FurnishingBrief, d: Design, livedIn = false): string {
  const key = d.key.map((k) => `${k.symbol} = ${[k.block, k.facing && `facing ${k.facing}`, k.half, k.axis && `axis ${k.axis}`].filter(Boolean).join(", ")}`);
  return inOne([
    `The building: "${d.name}", ${d.width} wide, ${d.depth} deep, ${d.height} layers. ${d.description}`,
    livedIn ? LIVED_IN : "",
    `Its key:\n${key.join("\n")}`,
    d.layers.map((rows, y) => `Layer ${y}:\n${rows.join("\n")}`).join("\n\n"),
    `Biome: ${b.biome}. Near by: ${b.nearBiomes.join(", ") || "the same all round"}.`,
    ...suppliesText(b),
    `The bed's wool is seen to apart from these lists: always draw the bed. Paintings and carpets only as far as the wool in the lists goes, none without any. Wool of any colour does for paintings; carpets are of a colour there is. "wool" in the lists is any colour.`,
    b.history.length > 0 ? `What the bot has been doing lately (its home can show it):\n${b.history.join("\n")}` : "",
  ]);
}

/** True when another design may be asked for this month. */
export const mayDesign = (): boolean => !overBudget() && !buildingPaced();

/** Asks once, and takes the answer as it is. Null when there's none. */
async function ask<T extends z.ZodType>(name: string, description: string, parameters: T, instructions: string, input: string): Promise<z.infer<T> | null> {
  if (!mayDesign()) {
    console.log("Architect: no money left for designs this month.");
    return null;
  }
  const openai = new OpenAI({ apiKey: OPENAI_API_KEY });
  const response = await openai.responses.create(
    {
      model: MODEL,
      reasoning: { effort: "medium" },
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

/** Asks for a building, once, and takes it as it is. Null when there's no answer. */
export const askForHouse = (brief: Brief): Promise<Design | null> =>
  ask("submitHouse", "The whole building: its size, its key and its 3D matrix.", DesignSchema, ARCHITECT, briefText(brief));

/** Asks for what goes in a building, once, and takes it as it is. Null when there's no answer. */
export const askForFurnishing = (brief: FurnishingBrief, design: Design, livedIn = false): Promise<Furnishing | null> =>
  ask("submitFurnishing", "Everything that goes in the building and its garden: its key and its 3D matrix.", FurnishingSchema, FURNISHER, furnishingText(brief, design, livedIn));
