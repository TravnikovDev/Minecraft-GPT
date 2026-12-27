// One design request per plot. Common work buildings need only a style.
// Other buildings keep the architect's free-form geometry.
import { compactKinds, localShell, StyleSchema } from "./blueprint";
import OpenAI, { type ClientOptions } from "openai";
import { zodResponsesFunction } from "openai/helpers/zod";
import type { z } from "zod";
import { OPENAI_API_KEY } from "../config/env";
import { overBudget, buildingPaced, recordCall } from "../planner/cost";
import { ArchitectSchema, FurnishingSchema, MIN_HEIGHT, MIN_SIDE, type Design, type Furnishing } from "./design";
import type { Supplies } from "./materials";
import { FIRST_HOME, smallBuilding, RING, type Kind } from "./kinds";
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
  /** Houses it has built. */
  before: string[];
  /** The kind of building it is (building/kinds). */
  kind?: Kind;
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

export const ARCHITECT = `You're a master Minecraft builder. Design one building of the kind you're asked for, for the job it's asked for. A bot crafts its blocks and places them just as you draw them. Nobody corrects your drawing, so take care with it. Code furnishes it afterwards: leave its rooms empty, and good to furnish. Answer by calling submitHouse once.

ITS KIND AND SIZE come first: the request says what it is, what it's for, how big and how many floors. Build it at that size: a small building stays small, only the biggest kinds use all the room. Make it look like such a building people built there by hand.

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
- Connect levels with real bottom stairs facing uphill, two abreast, with clear landings. Leave three blocks of headroom over every step.
How it's drawn:
${HOW_DRAWN}

You can use, as block ids, the full blocks you're given the names of, and stairs, slabs and walls (*_wall) wherever the game has them in those materials. Of wood and bamboo also fences, fence gates, doors and trapdoors. Glass, glass panes, lanterns, ladders and leaves (<tree>_leaves) too. Stay within what's in stock, what can be gathered near by, and what those make. ${MADE}`;

const DETAILS = `ITS DETAILS are what make it: each is a few blocks, and a small building has at least five different ones, most of them on its front.
- Shutters: beside a window, on the outside of the wall block next to it, a trapdoor drawn "open", one on each side of the window.
- A window frame, on a window or two where it suits and never on all of them: one thin piece of the building's own wood under the window (a trapdoor or an upside-down stair) and one over it, no wider than the window. Never of the accent's metal, of stone or of full slabs: those read as lumps on the wall.
- A window box: outside, in the layer right under a window's sill, one block of leaves against the wall (or dirt with a flower on it), with an open trapdoor on each of its free sides.
- A flower bed: a block of dirt standing on the ground, in layer 1 (never in layer 0: that's the ground itself, and it would be sunk in a hole), right against a wall or along the path; an open trapdoor in layer 1 on each of its free sides; the flower on top of it, in layer 2. Two or three in a row make a border. Beds come first for its flowers; a few more may grow in the grass.
- Bushes and a hedge, where the lists have leaves: leaves 1 or 2 high at a corner, a block of leaves on a fence post, a hedge 1 high along a side with gaps at the doors. A hedge stands right against the foot of the wall, in the cell next to it: no empty cell between them.
- A lamp post: fences 2 high, one fence as an arm off the top, a lantern hung from the arm; with no lanterns, a torch on top of the post.
- An awning: slabs or upside-down stairs over the door or a window, on fence posts or off the wall.
- A path of slabs or another ground block from the door across the ring; a chimney from the hearth to past the roof with a wall block on top.
Trapdoors, fences and gates are of the building's wood: 6 planks make 2 trapdoors, 4 planks and 2 sticks make 3 fences. Count them into the wood.`;

const WOOD_FIRST = `WOOD FIRST. Where the stock has logs, a small building is of wood: its frame of logs, its walls of planks (or a pale block) between them, its trapdoors, fences and door of the same wood. Stone is for its footing, its chimney, a base level and its roof or rim. Never all of stone while there's wood in stock.`;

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
 * What it can't get more of, for the drawing, worked out from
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
    b.kind ? kindText(b.kind, b.size, journeyStep(b.before.length), b.draw) : `Room for it, its garden and anything that sticks out included: up to ${b.size.side} by ${b.size.side}, and up to ${b.size.height} layers high (no less than ${MIN_SIDE} by ${MIN_SIDE} and ${MIN_HEIGHT} high). It needn't be square. ${grownTo(b.before.length)}`,
    ...suppliesText(b),
    tonesText(b.supplies.stock),
    roofsText(b.supplies.stock, Math.max(MIN_SIDE, Math.min(b.kind?.side[1] ?? b.size.side, b.size.side - 2 * RING))),
    b.draw ? themeText(b.supplies.stock, Math.max(MIN_SIDE, Math.min(b.kind?.side[1] ?? b.size.side, b.size.side - 2 * RING)), b.biomes, b.draw, smallBuilding(b.kind)) : "",
    `Full blocks that can be built with, where there's what they're made of: ${b.blocks}.`,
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

export function kindText(kind: Kind, size: { side: number; height: number }, step = "", draw?: Draw): string {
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
  const card = (k: Kind): string => (draw && !k.special ? ` ${conceptText(conceptFor(k, inner, draw))}` : "");
  if (fitting.length > 1) {
    const types = fitting.map((t) => `- ${t.name} (its walls ${t.walls}; ${t.levels}; fits ${t.fits}): ${t.look}.`).join("\n");
    return `What to build: a ${kind.name}. ${kind.job} ${step} Choose its type from these, and say which in \`type\`:\n${types}\nIts plot, and the most the drawing can be: ${size.side} by ${size.side} and ${size.height} layers high, its walls in the middle and the ring of ${RING} cells round them on every side; it uses what its type needs, not all the room there is. Its rooms: ${kind.rooms.join("; ")}.`;
  }
  return `What to build: a ${kind.name}. ${kind.job} What shows its job: ${kind.look}${card(kind)} Its own size (its walls): ${range(side)} blocks a side, ${range(kind.floors)} floor${kind.floors[1] > 1 ? "s" : ""}, ${range(high)} layers high, roof included; it needn't be square, and it uses what it needs, not all the room there is. Its plot, and the most the drawing can be: ${size.side} by ${size.side}, its walls in the middle and the ring of ${RING} cells round them on every side. Its rooms: ${kind.rooms.join("; ")}.`;
}

export type SiteBrief = Pick<Brief, "version" | "biomes" | "supplies" | "farStock" | "blocks" | "history"> & { kind?: Kind };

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
export function squareText(b: SiteBrief, buildings: string[]): string {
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
  return parameters.parse(JSON.parse(call.arguments)) as z.infer<T>;
}

export async function askForHouse(brief: Brief, wood: string): Promise<Design | null> {
  const { kind, size, supplies } = brief;
  if (kind && compactKinds.has(kind.id)) {
    const style = await ask("chooseStyle", "A name and architectural details for a working building.", StyleSchema,
      "Choose a short name and a coherent style suited to the biome. The builder plans the rooms, stairs and furniture. Give no block coordinates.",
      [kind.name, kind.job, brief.biomes, "Local timber: " + wood, tonesText(supplies.stock), ...brief.before.slice(-3)].join("\n"));
    return style && localShell(kind, size.side, size.height, wood, supplies.stock, style);
  }
  const rules = "Design the exterior and empty rooms only. Make the silhouette recognizable from a distance. Give the back a feature too. Enclose the entire ground floor. Put a door at layer 1 with clear space on both sides. Leave the aisles, shelves, indoor lights and all furniture to code.";
  return ask("submitHouse", "The building with its empty rooms.",
    ArchitectSchema, [ARCHITECT, DETAILS, smallBuilding(kind) ? WOOD_FIRST : "", rules].join("\n"), briefText(brief), "high");
}

/** Asks for what goes on its village's square, once, and takes it as it is. Null when there's no answer. */
export const askForSquare = (brief: SiteBrief, buildings: string[]): Promise<Furnishing | null> =>
  ask("submitSquare", "Everything that stands on the round square: its key and its 3D matrix, 9 by 9 and 5 layers.", FurnishingSchema, SQUARE, squareText(brief, buildings));
