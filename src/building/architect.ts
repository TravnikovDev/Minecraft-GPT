// Path: src/building/architect.ts
// The architect: a stronger model than the one that plans its days, asked
// once for a whole building. It's told what there is to build with, what can
// be found round about, how much flat ground there is and what the bot has
// been doing; it answers with the size and the 3D matrix, through one strict
// function call, and that's what is built. Never inside a task: the bot lives
// on meanwhile.

import OpenAI from "openai";
import { zodResponsesFunction } from "openai/helpers/zod";
import { OPENAI_API_KEY } from "../config/env";
import { overBudget, buildingPaced, recordCall } from "../planner/cost";
import { DesignSchema, MAX_HEIGHT, MAX_SIDE, MIN_SIDE, type Design } from "./design";
import { canGlaze, castle, type Supplies } from "./materials";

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

export const ARCHITECT = `You are a master Minecraft builder. Design one building that a bot will craft the blocks for and place exactly as you draw it. Nobody corrects your answer, so draw it carefully. Answer by calling submitHouse once.

The building:
- At most ${MAX_SIDE} wide, ${MAX_SIDE} deep and ${MAX_HEIGHT} layers high in all, roof, towers and overhangs included. At least ${MIN_SIDE} by ${MIN_SIDE}. Decide the size first.
- You're told whether it's a CASTLE or a HOUSE.
  CASTLE: exactly 2 floors, each 4 blocks high inside, and a roof one can stand on. Layer 0 is the ground floor, layers 1-4 the first floor's rooms, layer 5 its ceiling and the second floor's floor, layers 6-9 the second floor's rooms, layer 10 the roof, and layers 11-14 what stands on it (battlements, tower tops).
  HOUSE: a first floor 4 blocks high inside with several rooms, and an attic under a real pitched roof. Layer 0 is the ground floor, layers 1-4 the rooms, layer 5 their ceiling and the attic's floor, and from layer 6 up the roof (14 at most) with the attic inside it.
- BEAUTIFUL: the kind of building players show off.
- NEW: never your standard design. You're given a starting idea; build on it and make it your own, so its outline, roofline, entrance, materials and name are unlike any other building.
- MADE OF WHAT THERE IS: the materials with the most in stock make up most of it and decide its style. Mostly stone: a castle of refined stone. Plenty of wood: a proper wooden house. A good mix: stone below and timber above. Spend the stock on shape and detail, never on thick walls: walls are ONE block thick, two at a castle's base.
- EVERY LEVEL IS DIFFERENT, so that from outside one can tell each from the one below by its shape, not only its colour. Change its outline (set back, or jutting out on upside-down stairs), its main wall material or pattern, the shape and places of its openings, and its details (pillars, buttresses, arches, niches, ledges), and give it something of its own (a balcony, terrace, bay, gallery or turret). Plan each level's outline, height and main feature before you draw it. Never copy one level's walls to the next.
- NOT A BOX, AND NOT FLAT: an outline of several parts (wings, towers, bays, a recessed entrance), and no plain stretch of wall wider than 4 blocks without a pillar, opening, recess or ledge.
- 3 to 5 materials that go well together, each with a job: base, walls, pillars, trim, roof. Prefer refined blocks (polished, bricks, tiles, stairs, slabs, walls) to raw cobblestone.
- LOTS OF STORAGE: it's a grand building, and everything its owner has is to fit in it. A big one (12 by 12 or more) has at least FOUR double chests on the first floor, in a storeroom or along the walls, at least one more double chest upstairs or in the attic, and at least 4 barrels; a smaller one, half of that. Two chests side by side along a wall, with the same facing, make a double chest; never three in a row. Nothing over a chest, and a clear cell in front of it. Every chest, barrel, furnace and crafting table stands on the floor or another full block; nothing stands on one, hangs from one or is fixed to one.
- RICHLY FURNISHED, every room down to the small details; no room, wall or corner is left bare, upstairs neither. Each room has its own use (a hall, kitchen, forge, storeroom, bedroom, study, dining room, guardroom...) and the furniture for it: at least 5 pieces in each, chests and lights not counted. The building MUST have a bed (its head cell free), a crafting table and at least two furnaces. Make tables (a fence with a slab, trapdoor or carpet on it), seats (stairs against or round a table), benches, shelves and worktops (slabs at the top of their cell, or trapdoors on the wall), counters (slabs or stairs upside down), rugs (carpets), flowers in pots where there are any. Furniture stands along the walls or in the middle of a big room, with a clear way past it.
- PAINTINGS on the walls: as many as there is wool for after the bed (one each, 4 at most), in different rooms, about eye height (layer 2 or 3 downstairs, 7 or 8 upstairs). A painting is drawn in ONE cell, the air cell in front of a full block of the wall. The game picks its size, up to 4 by 4: leave 3 cells of plain full-block wall free on each side of it, with no opening, furniture, light or other painting in front of them.
- LIGHTS HANG: inside, every lantern hangs (half top) right under a block of the ceiling or roof, with the cells under it free to walk through: NEVER on the floor, and none on furniture. About 6 cells apart, in every room and in the attic, so no mobs appear. Out on an open roof, where there's nothing to hang from: torches on top of the battlements or walls, or wall torches on their inner side; nothing on the roof's floor.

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
- The key gives each character one block and, where it needs them, facing, half and axis. The same block facing another way is another character. Use only printable single characters.
- facing: stairs: the way they climb (the high side); on a roof they face UP the slope. door: the way you look walking in from outside. bed: from its foot to its head. chest, furnace, barrel: the way its front faces (into the room). wall_torch, ladder, painting: away from the wall it's on. trapdoor: away from the block it hangs on. fence gate: either way through it.
- half: stairs, slabs and trapdoors: bottom or top of the cell. lantern: top hangs from the block over it (always, inside), bottom stands.
- axis of logs: y upright, x west-east, z north-south.
- A door is drawn ONLY in its lower cell, in layer 1, and a bed ONLY at its foot; leave their other cell (above the door; the bed's head, one step toward facing) '.'. Keep two open cells, one above the other, in front of a door on both sides.
- Walls, floors, roofs and gable ends have no gaps but the door and the openings over the steps.
- Every block touches another by a face, all the way down to the ground. Torches, pots and carpets stand on something; wall torches and paintings have a full block behind them; doors and beds have a full block under them. No full block over a chest.

Use only these, as block ids. Full blocks: planks of any wood, cobblestone, cobbled_deepslate, stone, smooth_stone, stone_bricks, chiseled_stone_bricks, andesite, diorite, granite and their polished_ forms, tuff, polished_deepslate, deepslate_bricks, deepslate_tiles, chiseled_deepslate, bricks, glass, sandstone and its forms, wool; logs (not stripped); and of those materials that have them in the game: stairs, slabs, walls (*_wall). Wood: fences, fence gates, doors, trapdoors. Also glass_pane, ladder, beds, chest, barrel, furnace, crafting_table, torch, wall_torch, lantern, painting, flower_pot and potted_<flower>, carpets.

Use no more than the stock and what can be found near make. How things are made: 4 cobbled_deepslate -> 4 polished_deepslate; 4 polished_deepslate -> 4 deepslate_bricks; 4 deepslate_bricks -> 4 deepslate_tiles (no furnace). 6 blocks -> 4 stairs; 3 -> 6 slabs; 6 -> 6 walls. andesite, diorite, granite: 4 -> 4 polished. cobblestone smelted -> stone; stone smelted again -> smooth_stone; 4 stone -> 4 stone_bricks. sand smelted -> glass; 6 glass -> 16 panes. A log -> 4 planks; 6 planks -> 3 doors or 2 trapdoors; 4 planks and 2 sticks -> 3 fences; 8 planks -> a chest; 6 planks and 2 wooden slabs -> a barrel. A bed: 3 wool and 3 planks. A lantern: 1 torch and 8 iron nuggets (an ingot is 9). A pot: 3 bricks, from clay. 2 wool -> 3 carpets. 8 sticks and 1 wool -> a painting (2 planks -> 4 sticks).`;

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

/** The request itself. */
export function briefText(b: Brief): string {
  const far = new Map([...b.farStock].filter(([item, n]) => n > 0 && (b.supplies.stock.get(item) ?? 0) > 0));
  const side = Math.min(b.plot, MAX_SIDE);
  const stone = castle(b.supplies);
  const ideas = stone ? CASTLES : HOUSES;
  return [
    stone ? "Build a CASTLE: there's more stone than wood. Wood only for doors, fences and furniture." : "Build a HOUSE: there's plenty of wood. Use the wood for most of it.",
    `Its starting idea: ${ideas[turn++ % ideas.length]}.`,
    `Biome: ${b.biome}. Near by: ${b.nearBiomes.join(", ") || "the same all round"}.`,
    `Size: width and depth ${MIN_SIDE} to ${side} each (overhangs included), height ${MAX_HEIGHT} at most. It needn't be square.`,
    `In stock (all the chests and the bag; what the bot needs for itself is left out already): ${list(b.supplies.stock)}.`,
    far.size > 0 ? `Of that, this much is deep in the mine, a long way to carry (use what's at home first): ${list(far)}.` : "",
    `More can be found near (about this many on top of the stock, each a trip: the fewer the better): ${list(b.supplies.finds)}. Nothing else can.`,
    canGlaze(b.supplies) ? "" : "There's no glass, nor sand for it: NO glass or glass_pane anywhere. Its openings are narrow: fences or wall blocks (*_wall) set into the walls.",
    `Smelting: ${b.supplies.smelts} items in all at most (smooth_stone counts twice, glass and stone once each).`,
    `Wool of any colour does for the bed and the paintings; "wool" in the lists is any colour.`,
    b.before.length > 0 ? `Already built, so make this one different: ${b.before.join("; ")}.` : "",
    b.history.length > 0 ? `What the bot has been doing lately:\n${b.history.join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

const tool = zodResponsesFunction({ name: "submitHouse", description: "The whole building: its size, its key and its 3D matrix.", parameters: DesignSchema });

/** True when another design may be asked for this month. */
export const mayDesign = (): boolean => !overBudget() && !buildingPaced();

/** Asks for a building, once, and takes it as it is. Null when there's no answer. */
export async function askForHouse(brief: Brief): Promise<Design | null> {
  if (!mayDesign()) {
    console.log("Architect: no money left for designs this month.");
    return null;
  }
  const openai = new OpenAI({ apiKey: OPENAI_API_KEY });
  const response = await openai.responses.create(
    {
      model: MODEL,
      reasoning: { effort: "medium" },
      instructions: ARCHITECT,
      input: briefText(brief),
      tools: [tool],
      tool_choice: { type: "function", name: "submitHouse" },
    },
    { timeout: TIMEOUT_MS, maxRetries: 0 }
  );
  recordCall("build", MODEL, response.usage?.input_tokens ?? 0, response.usage?.output_tokens ?? 0);
  const call = response.output.find((o) => o.type === "function_call");
  if (call?.type !== "function_call" || response.status !== "completed") {
    console.log(`Architect: no whole building in its answer (${response.status ?? "?"}${response.incomplete_details?.reason ? `, ${response.incomplete_details.reason}` : ""}).`);
    return null;
  }
  return JSON.parse(call.arguments) as Design;
}
