// Path: src/building/pieces.ts
// What a house can be made of, and how each thing goes in its place: which
// block it is clicked on, and which way it must be looking for it to face
// the right way. Pure: nothing here looks at the game.

import { isPrecious } from "./tones";

export type Dir = "north" | "south" | "east" | "west";
export type Axis = "x" | "y" | "z";
export type P3 = { x: number; y: number; z: number };

/**
 * One cell of a house. `half`: stairs, slabs and trapdoors at the top or
 * bottom of the cell; a lantern at the "top" hangs. `part`: the other cell
 * of a door or a bed, which comes with the first one. `was`: what may be
 * taken out for it (a house brought up to date), and nothing else.
 * `ground`: laid in the ground (a garden's soil, a path), which goes for it.
 */
export type Piece = { block: string; facing?: Dir; half?: "top" | "bottom"; axis?: Axis; part?: "upper" | "head"; was?: string; ground?: boolean; open?: boolean };

export type Kind =
  | "cube" | "pillar" | "stairs" | "slab" | "fence" | "gate" | "wall" | "pane" | "door" | "trapdoor" | "ladder"
  | "bed" | "chest" | "barrel" | "furnace" | "table" | "torch" | "wall_torch" | "lantern" | "pot" | "carpet" | "painting" | "stand" | "flower" | "plant" | "leaves";

export const OFFSET: Record<Dir | "up" | "down", P3> = {
  north: { x: 0, y: 0, z: -1 },
  south: { x: 0, y: 0, z: 1 },
  east: { x: 1, y: 0, z: 0 },
  west: { x: -1, y: 0, z: 0 },
  up: { x: 0, y: 1, z: 0 },
  down: { x: 0, y: -1, z: 0 },
};
export type Side = keyof typeof OFFSET;
export const DIRS: Dir[] = ["north", "south", "east", "west"];
export const SIDES: Side[] = ["down", ...DIRS, "up"];
const OPPOSITE: Record<Dir, Dir> = { north: "south", south: "north", east: "west", west: "east" };
export const opposite = (d: Dir): Dir => OPPOSITE[d];
export const at = (p: P3, side: Side): P3 => ({ x: p.x + OFFSET[side].x, y: p.y + OFFSET[side].y, z: p.z + OFFSET[side].z });
export const key = (p: P3): string => `${p.x},${p.y},${p.z}`;

// Full blocks it can make or dig, in any biome (none that falls, or needs
// more than being put down)
const CUBE =
  /^([a-z_]+_planks|bamboo_mosaic|(?!.*glazed)([a-z]+_)*terracotta|(cut_|smooth_|chiseled_)?red_sandstone|mossy_(cobblestone|stone_bricks)|moss_block|mud|packed_mud|mud_bricks|snow_block|copper_block|cut_copper|lapis_block|coal_block|[a-z_]+_stained_glass|cobblestone|cobbled_deepslate|stone|smooth_stone|(chiseled_)?stone_bricks|(polished_)?(andesite|diorite|granite)|tuff|calcite|smooth_basalt|amethyst_block|dirt|polished_deepslate|deepslate_(bricks|tiles)|chiseled_deepslate|bricks|glass|(cut_|smooth_|chiseled_)?sandstone|[a-z_]+_wool|bookshelf)$/;
const WOOD = "(oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|bamboo)";
const KINDS: Array<[RegExp, Kind]> = [
  // (a stripped log goes in as its log, and has its bark taken off with an axe: isStripped)
  [new RegExp(`^((stripped_)?${WOOD}_log|bamboo_block|hay_block|bone_block)$`), "pillar"],
  [/^[a-z_]+_stairs$/, "stairs"],
  [/^[a-z_]+_slab$/, "slab"],
  [new RegExp(`^${WOOD}_fence$`), "fence"],
  [new RegExp(`^${WOOD}_fence_gate$`), "gate"],
  [/^[a-z_]+_wall$/, "wall"],
  [/^([a-z_]+_stained_)?glass_pane$/, "pane"],
  [new RegExp(`^${WOOD}_door$`), "door"],
  [new RegExp(`^${WOOD}_trapdoor$`), "trapdoor"],
  [/^ladder$/, "ladder"],
  [/^[a-z_]+_bed$/, "bed"],
  [/^chest$/, "chest"],
  [/^barrel$/, "barrel"],
  // (a front, faced like a furnace)
  [/^(furnace|smoker|blast_furnace|lectern|loom|stonecutter)$/, "furnace"],
  // (clicked, they open or take something too; no front to face)
  [/^(crafting_table|smithing_table|cauldron|composter|cartography_table|fletching_table|brewing_stand|enchanting_table|anvil|grindstone)$/, "table"],
  [/^torch$/, "torch"],
  [/^wall_torch$/, "wall_torch"],
  [/^lantern$/, "lantern"],
  [/^(flower_pot|potted_[a-z_]+)$/, "pot"],
  [/^[a-z_]+_carpet$/, "carpet"],
  [/^painting$/, "painting"],
  [/^armor_stand$/, "stand"],
  [/^(dandelion|poppy|blue_orchid|allium|azure_bluet|(red|orange|white|pink)_tulip|oxeye_daisy|cornflower|lily_of_the_valley)$/, "flower"],
  // (they grow on by themselves)
  [/^(cactus|bamboo)$/, "plant"],
  // (a hedge, a bush: cut with shears, and put there they stay for good)
  [/^[a-z_]+_leaves$/, "leaves"],
  [CUBE, "cube"],
];

/** What kind of piece a block is, or null when it can't be built with. */
export const kindOf = (block: string): Kind | null => KINDS.find(([re]) => re.test(block))?.[1] ?? null;

const COLOURS = /^(white|light_gray|gray|black|brown|red|orange|yellow|lime|green|cyan|light_blue|blue|purple|magenta|pink)_(?=(terracotta|wool|stained_glass)$)/;

/** The full blocks there are to build with, out of all the game has (`all`), those that come in every colour told once. Pure. */
export function fullBlocks(all: string[]): string[] {
  // (but for those that cost too much to build with: tones' isPrecious)
  const full = all.filter((name) => ["cube", "pillar"].includes(kindOf(name) ?? "") && !isPrecious(name));
  return [...new Set(full.map((name) => name.replace(COLOURS, "<colour>_")))];
}

// Kinds that must say which way they face, or where in the cell they are
export const NEEDS_FACING = new Set<Kind>(["stairs", "gate", "door", "trapdoor", "ladder", "bed", "chest", "barrel", "furnace", "wall_torch", "painting"]);
export const NEEDS_HALF = new Set<Kind>(["stairs", "slab", "trapdoor"]);

/** Put up as an entity: the cell it's in stays air. */
export const isEntityPiece = (block: string): boolean => ["painting", "stand"].includes(kindOf(block)!);

/** True for a stripped log: the game has no recipe for one, an axe used on the log makes it. */
export const isStripped = (block: string): boolean => /^stripped_[a-z_]+_log$/.test(block);

/** The item that goes in as this block ("wall_torch" is a torch, a stripped log its log, a potted flower starts as its pot). */
export function itemOf(block: string): string {
  if (block === "wall_torch") return "torch";
  if (isStripped(block)) return block.slice("stripped_".length);
  if (block.startsWith("potted_")) return "flower_pot";
  return block;
}

/** The flower that goes in the pot ("potted_poppy": poppy), or null. */
export const flowerOf = (block: string): string | null => (block.startsWith("potted_") ? block.slice("potted_".length) : null);

// Clicked with something in hand these open instead: never built against
// Nothing goes against these
// (leaves hold what goes against them: the trapdoors round a window box)
const HOLDS_NOTHING = new Set<Kind>(["torch", "wall_torch", "carpet", "ladder", "lantern", "painting", "stand", "flower", "plant"]);
const OPENS = new Set<Kind>(["gate", "door", "trapdoor", "bed", "chest", "barrel", "furnace", "table", "pot"]);
/** True when another piece can go against this one. */
export const holds = (block: string): boolean => {
  const kind = kindOf(block);
  return kind === null || !(OPENS.has(kind) || HOLDS_NOTHING.has(kind));
};

/** One way to put a piece in: the side of its cell with the block it goes against, where on that block's side it clicks, and which way it looks. */
export type Way = { against: Side; half?: "top" | "bottom"; look?: Dir };

/** The ways a piece can go in, best first. Whether there's something on that side is for the caller to say. */
export function waysToPlace(piece: Piece): Way[] {
  const kind = kindOf(piece.block);
  const f = piece.facing;
  const any = SIDES.map((against) => ({ against }));
  switch (kind) {
    case "pillar":
      return (piece.axis === "x" ? ["east", "west"] : piece.axis === "z" ? ["north", "south"] : ["down", "up"]).map((s) => ({ against: s as Side }));
    case "stairs":
    case "slab": {
      const look = kind === "stairs" ? { look: f! } : {};
      const half = piece.half ?? "bottom";
      return [{ against: half === "top" ? ("up" as const) : ("down" as const), ...look }, ...DIRS.map((against) => ({ against, half, ...look }))];
    }
    case "gate":
      return any.map((w) => ({ ...w, look: f! }));
    case "door":
    case "bed":
      return [{ against: "down", look: f! }];
    // These turn their front to whoever places them
    case "chest":
    case "furnace":
    case "barrel":
      return [{ against: "down", look: opposite(f!) }];
    case "trapdoor": {
      const half = piece.half ?? "bottom";
      return [
        { against: opposite(f!), half },
        { against: half === "top" ? "up" : "down", look: opposite(f!) },
      ];
    }
    case "ladder":
    case "painting":
    case "wall_torch":
      return [{ against: opposite(f!) }];
    case "lantern":
      return [{ against: piece.half === "top" ? "up" : "down" }];
    case "torch":
    case "pot":
    case "carpet":
    case "stand":
    case "flower":
    case "plant":
      return [{ against: "down" }];
    default:
      return any;
  }
}

/**
 * Ways a piece may go in when none of its own ways has anything there and
 * nothing else in its layer can go in first: a log lying along a row with
 * nothing at either end (a roof's ridge) goes in upright on what's under it,
 * and the rest of the row then lies along it. Best first.
 */
export function fallbackWays(piece: Piece): Way[] {
  if (kindOf(piece.block) !== "pillar") return [];
  const own = new Set(waysToPlace(piece).map((w) => w.against));
  return SIDES.filter((s) => !own.has(s)).map((against) => ({ against }));
}

/** The cell a two-cell piece also fills (a door's top, a bed's head), or null. */
export function otherCell(p: P3, piece: Piece): { cell: P3; piece: Piece } | null {
  const kind = kindOf(piece.block);
  if (piece.part) return null;
  if (kind === "door") return { cell: at(p, "up"), piece: { ...piece, part: "upper" } };
  if (kind === "bed") return { cell: at(p, piece.facing!), piece: { ...piece, part: "head" } };
  return null;
}

/** True when the block in the world is this piece, the right way round. A bed of any colour will do. */
export function isPiece(piece: Piece, name: string, props: Record<string, unknown>): boolean {
  const kind = kindOf(piece.block);
  // (grass grows over it)
  if (piece.block === "dirt" && name === "grass_block") return true;
  // (and copper weathers, and bamboo starts as a shoot)
  if (/copper/.test(piece.block) && name.replace(/^(exposed|weathered|oxidized)_/, "").replace(/^copper$/, "copper_block") === piece.block && name !== piece.block) return isPiece(piece, piece.block, props);
  if (piece.block === "bamboo" && name === "bamboo_sapling") return true;
  // (a log still with its bark is in: its bark comes off as well as it can, never a reason to take it out)
  if (isStripped(piece.block) && name === itemOf(piece.block)) return true;
  if (kind === "bed" ? !name.endsWith("_bed") : name !== piece.block) return false;
  if (piece.facing && NEEDS_FACING.has(kind!) && props["facing"] !== piece.facing) return false;
  // (a log is in whichever way it lies: one with nothing at either end goes in another way, fallbackWays)
  if (kind === "slab") return props["type"] === (piece.half ?? "bottom");
  if (kind === "lantern") return String(props["hanging"]) === String(piece.half === "top");
  if (kind === "stairs" || kind === "trapdoor") return props["half"] === (piece.half ?? "bottom");
  return true;
}
