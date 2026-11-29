// Path: src/building/architect.ts
// The architect: a stronger model than the one that plans its days, asked
// once for a whole house. It's told what there is to build with, what can be
// made or found round about, how much flat ground there is and what the bot
// has been doing; it answers with the size and the 3D matrix, through one
// strict function call. Code reads the house over (building/design) and what
// it takes (building/materials), and what's wrong goes back to it to put
// right, a few times at most. Never inside a task: the bot lives on meanwhile.

import OpenAI from "openai";
import { zodResponsesFunction } from "openai/helpers/zod";
import { OPENAI_API_KEY } from "../config/env";
import { overBudget, buildingPaced, recordCall } from "../planner/cost";
import { buildOrder, DesignSchema, lookOver, MAX_HEIGHT, MIN_HEIGHT, MIN_SIDE, readDesign, type Design, type House } from "./design";
import { billFor, canGlaze, cantHave, countPieces, shortBy, type Bill, type RecipeOf, type Supplies } from "./materials";

const MODEL = "gpt-6.1-terra";
// A big house thought over takes minutes
const TIMEOUT_MS = 10 * 60_000;
const ROUNDS = 5;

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

export type Plan = { design: Design; house: House; order: string[]; bill: Bill };

export const ARCHITECT = `You are a master Minecraft builder designing a survival house that a bot will build block by block, exactly as you draw it. Answer by calling submitHouse once.

Make a BEAUTIFUL house, the kind players show off, not a box of whatever is lying around:
- First decide the size from the materials: a cottage when they are few, a manor or a small castle when there are thousands of blocks.
- Pick 3 to 5 materials that look good together and give each a job: a darker base, a main wall, log or contrasting corner pillars and beams, a trim, a roof. Prefer the refined forms of what there is plenty of (polished, bricks, tiles, stairs, slabs, walls) to raw cobblestone; use rough blocks as an accent or a base.
- Give it depth: a shape that isn't a plain box (a wing, a porch, a tower, a recessed entrance), pillars standing out of the walls, window frames, sills or shutters, and a roof that overhangs the walls by one block. The overhang counts in width and depth, so keep the walls in from the edge.
- A real roof: gables, hips, or battlements and a tower on a castle. Stairs face UP the slope: stairs climbing toward the north have facing north. Close the gable ends. A ridge of slabs or full blocks.
- Furnish it like a home in the biome it stands in, with rooms that make sense: bed, crafting table, furnaces, chests and barrels for storage, light, and what fits of carpets, tables (a fence with a slab or carpet on top), seats (stairs), flowers in pots. Two chests side by side along a wall with the same facing make a double chest.

How it's drawn:
- layers[y][z][x]: y up from 0 (the floor), z from north (0) to south, x from west (0) to east. Every row is exactly \`width\` characters, every layer exactly \`depth\` rows, and there are exactly \`height\` layers. '.' is air.
- Layer 0 is the floor, level with the ground outside (it replaces the top of the ground). People walk in layer 1. Leave layer 0 '.' only where the ground should stay (under an overhang, beside a porch).
- The key gives each character one block and, where it needs them, facing, half and axis. The same block facing another way is another character. Use only printable single characters.
- facing: stairs: the way they climb (the high side). door: the way you look walking in from outside. bed: from its foot to its head. chest, furnace, barrel: the way its front faces (into the room). wall_torch, ladder: away from the wall it's on. trapdoor: away from the block it hangs on. fence gate: either way through it.
- half: stairs, slabs and trapdoors: bottom or top of the cell. lantern: top hangs from the block over it, bottom stands.
- axis of logs: y upright, x west-east, z north-south.
- A door is drawn ONLY in its lower cell and a bed ONLY at its foot; leave their other cell (above the door; the bed's head, one step toward facing) '.'.

What must be right (it is checked, and sent back to you if not):
- A door in layer 1 that leads outside, with two open cells in front of it on both sides. The whole inside closed off from the outside: walls, roof and gable ends with no gaps (diagonal gaps are fine; stairs, slabs, panes, fences, walls and doors count as closed).
- At least a crafting table, a furnace, a bed, a chest, and some windows. Each can be walked up to from the door: ways one wide and two high, with steps of one block. More floors need stairs (with headroom: an open cell over every step two above) or a ladder through a hole.
- Every place one can stand inside is lit by torches, wall torches or lanterns (not daylight): each lights about 13 blocks round it, losing one per block and stopped by full blocks, stairs and slabs.
- Everything is held up: each block touches another one by a face, all the way down to the floor layer. Torches, pots and carpets stand on something; wall torches and ladders have a full block behind them; doors and beds have a full block under them. No full block over a chest.
- It can be made of what there is: see the supplies.

What can be built with, as block ids: full blocks: planks of any wood, cobblestone, cobbled_deepslate, stone, smooth_stone, stone_bricks, chiseled_stone_bricks, andesite, diorite, granite and their polished_ forms, tuff, polished_deepslate, deepslate_bricks, deepslate_tiles, chiseled_deepslate, bricks, glass, sandstone and its forms, wool; logs (not stripped); and of those materials that have them in the game: stairs, slabs, walls (*_wall). Wood: fences, fence gates, doors, trapdoors. Also glass_pane, ladder, beds, chest, barrel, furnace, crafting_table, torch, wall_torch, lantern, flower_pot and potted_<flower>, carpets.

How they're made: 4 cobbled_deepslate -> 4 polished_deepslate; 4 polished_deepslate -> 4 deepslate_bricks; 4 deepslate_bricks -> 4 deepslate_tiles (no furnace). 6 blocks -> 4 stairs; 3 -> 6 slabs; 6 -> 6 walls. andesite, diorite, granite: 4 -> 4 polished. cobblestone smelted -> stone; stone smelted again -> smooth_stone; 4 stone -> 4 stone_bricks. sand smelted -> glass; 6 glass -> 16 panes. A log -> 4 planks; 6 planks -> 3 doors or 2 trapdoors; 4 planks and 2 sticks -> 3 fences. A bed: 3 wool and 3 planks. A lantern: 1 torch and 8 iron nuggets (an ingot is 9). A pot: 3 bricks, from clay. 2 wool -> 3 carpets.`;

const list = (m: Map<string, number>): string => [...m].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).map(([item, n]) => `${n} ${item}`).join(", ") || "nothing";

// Asked once a house can be built: the first one that can is often a plain one
const SECOND_LOOK = `It can be built. Before it is, look at it again the way a proud player would, and make it clearly more beautiful. Walk up to it: is it more than a box with a roof (a wing, tower, bay, balcony or porch that belongs to it)? Do the walls have depth (pillars and beams standing out, framed windows with sills and shutters, a base course, changes of material between floors)? Is the roof worth looking at (layered overhangs, dormers, a chimney, trim along its edges, battlements on a castle)? Walk through it: are there real rooms, each with a use and furnished for it (a bedroom, a kitchen, a storeroom, a hall with a table and seats), more than one floor if it's tall, light in every corner, details on the walls? There's plenty to build with: use it where it shows. Then submit the whole improved house. All the rules still hold.`;

/** The request itself. */
export function briefText(b: Brief): string {
  const far = new Map([...b.farStock].filter(([item, n]) => n > 0 && (b.supplies.stock.get(item) ?? 0) > 0));
  return [
    `Biome: ${b.biome}. Near by: ${b.nearBiomes.join(", ") || "the same all round"}.`,
    `Size: width and depth ${MIN_SIDE} to ${b.plot} each (the ground there is; overhangs included), height ${MIN_HEIGHT} to ${MAX_HEIGHT}. It needn't be square.`,
    `In stock (all the chests and the bag; what the bot needs for itself is left out already): ${list(b.supplies.stock)}.`,
    far.size > 0 ? `Of that, this much is deep in the mine, a long way to carry (use what's at home first): ${list(far)}.` : "",
    `More can be found near (about this many on top of the stock, each a trip: the fewer the better): ${list(b.supplies.finds)}. Nothing else can.`,
    canGlaze(b.supplies) ? "" : "There's no glass, nor sand for it: no glass or glass_pane anywhere. Its windows are fences standing in the walls.",
    `Smelting: ${b.supplies.smelts} items in all at most (smooth_stone counts twice, glass and stone once each).`,
    `Wool of any colour does for the bed; "wool" in the lists is any colour.`,
    b.before.length > 0 ? `Already built, so make this one different: ${b.before.join("; ")}.` : "This is the bot's first house: its home until now is a small room dug into the ground.",
    b.history.length > 0 ? `What the bot has been doing lately:\n${b.history.join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

// This few raw things short, a house is still built: what can't be had in
// the end is changed or left out then
const NEARLY = 16;

/**
 * Reads a design and checks all of it: the plan to build, or what's wrong
 * with it; `nearly`, the plan when all that's wrong is a few things short.
 */
export function checkDesign(design: Design, brief: Pick<Brief, "plot" | "supplies">, known: (block: string) => boolean, recipeOf: RecipeOf): { plan: Plan | null; nearly?: Plan; problems: string[] } {
  const { house, problems } = readDesign(design, known);
  if (Math.max(design.width, design.depth) > brief.plot) problems.push(`it's ${design.width} by ${design.depth}; there's ground for ${brief.plot} by ${brief.plot} at most`);
  // Drawn wrong, anything else it's told would only confuse
  if (problems.length > 0) return { plan: null, problems };
  const bill = billFor(countPieces(house.cells.values()), recipeOf, brief.supplies.stock);
  const wrong = lookOver(house, canGlaze(brief.supplies));
  const short = cantHave(bill, brief.supplies);
  problems.push(...wrong, ...short);
  if (wrong.length > 0) return { plan: null, problems };
  const plan = { design, house, order: buildOrder(house).order, bill };
  if (short.length === 0) return { plan, problems };
  // (too much to smelt is never only a few things short)
  const few = shortBy(bill, brief.supplies) <= NEARLY && [...bill.smelts.values()].reduce((a, b) => a + b, 0) <= brief.supplies.smelts;
  return { plan: null, problems, ...(few ? { nearly: plan } : {}) };
}

const tool = zodResponsesFunction({ name: "submitHouse", description: "The whole house: its size, its key and its 3D matrix.", parameters: DesignSchema });

/** True when another design may be asked for this month. */
export const mayDesign = (): boolean => !overBudget() && !buildingPaced();

/**
 * Asks for a house, and has what's wrong with it put right. Null when there's
 * none that can be built, or nearly (what was wrong with the last one is
 * logged).
 * `seen` is told each answer and what was found wrong with it.
 */
export async function askForHouse(brief: Brief, known: (block: string) => boolean, recipeOf: RecipeOf, seen: (design: Design, problems: string[]) => void = () => {}): Promise<Plan | null> {
  const openai = new OpenAI({ apiKey: OPENAI_API_KEY });
  let input: OpenAI.Responses.ResponseInput = [{ role: "user", content: briefText(brief) }];
  let previous: string | undefined;
  let first: Plan | null = null; // one that can be built, before the second look
  let close: Plan | null = null; // the last one only a few things short
  for (let round = 1; round <= ROUNDS; round++) {
    if (!mayDesign()) {
      console.log("Architect: no money left for designs this month.");
      return first ?? close;
    }
    const response = await openai.responses.create(
      {
        model: MODEL,
        reasoning: { effort: "medium" },
        instructions: ARCHITECT,
        input,
        tools: [tool],
        tool_choice: { type: "function", name: "submitHouse" },
        ...(previous ? { previous_response_id: previous } : {}),
      },
      { timeout: TIMEOUT_MS, maxRetries: 0 }
    );
    recordCall("build", MODEL, response.usage?.input_tokens ?? 0, response.usage?.output_tokens ?? 0);
    const call = response.output.find((o) => o.type === "function_call");
    if (!call || call.type !== "function_call") {
      console.log(`Architect: it answered without a house (${response.status ?? "?"}).`);
      return first ?? close;
    }
    const parsed = DesignSchema.safeParse(JSON.parse(call.arguments));
    if (!parsed.success) {
      console.log(`Architect: the house didn't match the schema: ${parsed.error.message}`);
      return first ?? close;
    }
    const { plan, nearly, problems } = checkDesign(parsed.data, brief, known, recipeOf);
    close = nearly ?? close;
    seen(parsed.data, problems);
    if (plan && (first || round === ROUNDS)) return plan;
    previous = response.id;
    if (plan) {
      first = plan;
      input = [{ type: "function_call_output", call_id: call.call_id, output: SECOND_LOOK }];
      continue;
    }
    console.log(`Architect: round ${round}, "${parsed.data.name}" (${parsed.data.width} by ${parsed.data.depth}, ${parsed.data.height} high) has ${problems.length} thing(s) to put right:\n- ${problems.join("\n- ")}`);
    input = [{ type: "function_call_output", call_id: call.call_id, output: `It can't be built yet. Put these right and submit the whole house again (keep what's good about it):\n- ${problems.join("\n- ")}` }];
  }
  return first ?? close;
}
