// Path: src/building/design.ts
// A house as the model draws it: its size, a key (what each character
// stands for) and its layers from the floor up, one character a cell. Read
// into cells here, and checked the way a player would look it over before
// laying the first block: closed, lit, furnished, held up, every room within
// a walk of the door, and built of things that can be had. Pure.

import { z } from "zod";
import { at, DIRS, holds, key, kindOf, NEEDS_FACING, NEEDS_HALF, otherCell, SIDES, waysToPlace, type Dir, type P3, type Piece, type Side, type Way } from "./pieces";

export const MIN_SIDE = 7;
export const MAX_SIDE = 20;
export const MIN_HEIGHT = 5;
export const MAX_HEIGHT = 18;

export const DesignSchema = z.object({
  width: z.number().int().describe(`Blocks from west to east, ${MIN_SIDE} to ${MAX_SIDE}. Decide the size first, from what there is to build with.`),
  depth: z.number().int().describe(`Blocks from north to south, ${MIN_SIDE} to ${MAX_SIDE}.`),
  height: z.number().int().describe(`Layers, floor and roof included, ${MIN_HEIGHT} to ${MAX_HEIGHT}.`),
  name: z.string().describe("A short name for the house."),
  description: z.string().describe("One or two sentences: its style, what it's built of and what's inside."),
  key: z
    .array(
      z.object({
        symbol: z.string().describe("One character (not '.', which is air)."),
        block: z.string().describe("The block id: oak_planks, deepslate_tile_stairs, wall_torch, white_bed..."),
        facing: z.enum(["north", "south", "east", "west"]).nullable().describe("Where it needs one; else null."),
        half: z.enum(["top", "bottom"]).nullable().describe("Stairs, slabs, trapdoors, and lanterns (top: hanging); else null."),
        axis: z.enum(["x", "y", "z"]).nullable().describe("Logs; else null."),
      })
    )
    .describe("What each character stands for. The same block facing two ways is two characters."),
  layers: z.array(z.array(z.string())).describe("The 3D matrix: layers from the bottom (0, the floor) up; in each, `depth` rows from north to south; in each, `width` characters from west to east."),
});
export type Design = z.infer<typeof DesignSchema>;

/** Where everything goes, by "x,y,z" (x east, y up from the floor, z south). */
export type House = { width: number; depth: number; height: number; cells: Map<string, Piece> };

export const cellOf = (k: string): P3 => {
  const [x, y, z] = k.split(",").map(Number) as [number, number, number];
  return { x, y, z };
};

// So many of a kind of mistake are told; the model sees the pattern
const MOST = 8;
const some = (what: string, where: string[]): string[] => (where.length === 0 ? [] : [`${what}: ${where.slice(0, MOST).join("; ")}${where.length > MOST ? `; and ${where.length - MOST} more` : ""}`]);
const spot = (p: P3): string => `layer ${p.y} row ${p.z} column ${p.x}`;

/** Reads a design into cells. `known`: the game has this block. Everything wrong with how it's drawn is in `problems`. */
export function readDesign(d: Design, known: (block: string) => boolean): { house: House; problems: string[] } {
  const problems: string[] = [];
  const house: House = { width: d.width, depth: d.depth, height: d.height, cells: new Map() };
  for (const [what, n, min, max] of [["width", d.width, MIN_SIDE, MAX_SIDE], ["depth", d.depth, MIN_SIDE, MAX_SIDE], ["height", d.height, MIN_HEIGHT, MAX_HEIGHT]] as const)
    if (n < min || n > max) problems.push(`${what} is ${n}; it must be ${min} to ${max}`);

  const pieces = new Map<string, Piece>();
  for (const k of d.key) {
    const kind = known(k.block) ? kindOf(k.block) : null;
    if ([...k.symbol].length !== 1 || k.symbol === "." || k.symbol === " ") problems.push(`"${k.symbol}" in the key must be one character, not '.' or a space`);
    else if (pieces.has(k.symbol)) problems.push(`"${k.symbol}" is in the key twice`);
    else if (k.block === "air") problems.push("air is '.', it doesn't go in the key");
    else if (!kind) problems.push(`${k.block} can't be built with (see the list of what can)`);
    else if (NEEDS_FACING.has(kind) && !k.facing) problems.push(`"${k.symbol}" (${k.block}) needs a facing`);
    else if (NEEDS_HALF.has(kind) && !k.half) problems.push(`"${k.symbol}" (${k.block}) needs a half`);
    else {
      pieces.set(k.symbol, {
        block: k.block,
        ...(k.facing && NEEDS_FACING.has(kind) ? { facing: k.facing } : {}),
        ...(k.half && (NEEDS_HALF.has(kind) || kind === "lantern") ? { half: k.half } : {}),
        ...(kind === "pillar" ? { axis: k.axis ?? "y" } : {}),
      });
    }
  }

  if (d.layers.length !== d.height) problems.push(`there are ${d.layers.length} layers; height says ${d.height}`);
  const sizes: string[] = [];
  const unknown = new Set<string>();
  d.layers.forEach((rows, y) => {
    if (rows.length !== d.depth) sizes.push(`layer ${y} has ${rows.length} rows, not ${d.depth}`);
    rows.forEach((row, z) => {
      const chars = [...row];
      if (chars.length !== d.width) sizes.push(`layer ${y} row ${z} has ${chars.length} characters, not ${d.width}`);
      chars.forEach((c, x) => {
        if (c === "." || c === " ") return;
        const piece = pieces.get(c);
        if (piece) house.cells.set(key({ x, y, z }), piece);
        else unknown.add(c);
      });
    });
  });
  problems.push(...some("Rows or layers of the wrong size", sizes));
  if (unknown.size > 0) problems.push(`Characters not in the key: ${[...unknown].join(" ")}`);

  // A door's top and a bed's head come with the cell that's drawn
  const clash: string[] = [];
  for (const [k, piece] of [...house.cells]) {
    const other = house.cells.get(k) === piece ? otherCell(cellOf(k), piece) : null;
    if (!other) continue;
    const there = house.cells.get(key(other.cell));
    if (there && !there.part && (there.block !== piece.block || kindOf(piece.block) === "bed")) clash.push(`${piece.block} at ${spot(cellOf(k))} also fills ${spot(other.cell)}, where ${there.block} is drawn`);
    // (a door drawn in both its cells is read as one)
    else house.cells.set(key(other.cell), other.piece);
  }
  problems.push(...some("Doors and beds are drawn in ONE cell (a door's lower one, a bed's foot; its head is toward `facing`); their other cell must be '.'", clash));
  return { house, problems };
}

// --- Looking it over ----------------------------------------------------------------

const PASSABLE = new Set(["torch", "wall_torch", "carpet", "door", "gate", "ladder"]);
/** Nothing in the way of walking through this cell. */
const open = (house: House, p: P3): boolean => {
  const piece = house.cells.get(key(p));
  return !piece || PASSABLE.has(kindOf(piece.block)!);
};
/** Something to stand on. */
const floorIn = (house: House, p: P3): boolean => {
  const piece = house.cells.get(key(p));
  return piece !== undefined && ["cube", "pillar", "stairs", "slab"].includes(kindOf(piece.block)!);
};
/** Keeps the weather and mobs out. */
const seals = (piece: Piece | undefined): boolean =>
  piece !== undefined && ["cube", "pillar", "stairs", "slab", "pane", "door", "fence", "wall", "gate", "trapdoor", "bed", "chest", "barrel", "furnace", "table"].includes(kindOf(piece.block)!);

const inBox = (h: House, p: P3, margin = 0): boolean =>
  p.x >= -margin && p.x < h.width + margin && p.z >= -margin && p.z < h.depth + margin && p.y >= 0 && p.y < h.height + margin;

/** The open cells the outside air reaches, and the cell each was reached from. */
function outsideAir(house: House): Map<string, string | null> {
  const start = { x: -1, y: house.height, z: -1 };
  const from = new Map<string, string | null>([[key(start), null]]);
  const queue = [start];
  for (let i = 0; i < queue.length; i++) {
    for (const s of SIDES) {
      const n = at(queue[i]!, s);
      if (!inBox(house, n, 1) || from.has(key(n)) || seals(house.cells.get(key(n)))) continue;
      from.set(key(n), key(queue[i]!));
      queue.push(n);
    }
  }
  return from;
}

/** The cells one can stand in inside, walking in by a door that leads outside; `doors`: the ways in. */
export function walkable(house: House, outside: Map<string, string | null> = outsideAir(house)): { inside: Set<string>; doors: P3[] } {
  const fits = (p: P3): boolean => open(house, p) && open(house, at(p, "up")) && inBox(house, p);
  const ladder = (p: P3): boolean => house.cells.get(key(p))?.block === "ladder";
  const stands = (p: P3): boolean => fits(p) && (ladder(p) || (p.y > 0 && (floorIn(house, at(p, "down")) || ladder(at(p, "down")))));
  const isOut = (p: P3): boolean => !inBox(house, p) || outside.has(key(p));
  const doors = [...house.cells]
    .filter(([k, piece]) => kindOf(piece.block) === "door" && !piece.part && cellOf(k).y === 1)
    .map(([k]) => cellOf(k))
    .filter((p) => DIRS.some((d) => isOut(at(p, d)) && (!inBox(house, at(p, d)) || fits(at(p, d)))));
  const inside = new Set<string>();
  const queue: P3[] = [...doors];
  const seen = new Set(queue.map(key));
  for (let i = 0; i < queue.length; i++) {
    const p = queue[i]!;
    const next: P3[] = DIRS.flatMap((d) => {
      const n = at(p, d);
      // A step up needs room over its head, a step down room over the edge
      const up = open(house, at(at(p, "up"), "up")) ? [at(n, "up")] : [];
      const down = open(house, at(n, "up")) && open(house, n) ? [at(n, "down")] : [];
      return [n, ...up, ...down];
    });
    if (ladder(p)) next.push(at(p, "up"), at(p, "down"));
    for (const n of next) {
      if (seen.has(key(n)) || isOut(n) || !stands(n)) continue;
      seen.add(key(n));
      inside.add(key(n));
      queue.push(n);
    }
  }
  return { inside, doors };
}

const LIGHT: Record<string, number> = { torch: 14, wall_torch: 14, lantern: 15 };

/** The light its torches and lanterns give each open cell. */
export function lightIn(house: House): Map<string, number> {
  const light = new Map<string, number>();
  const queue: Array<{ p: P3; n: number }> = [];
  for (const [k, piece] of house.cells) {
    const n = LIGHT[kindOf(piece.block)!];
    if (n) queue.push({ p: cellOf(k), n });
  }
  queue.sort((a, b) => b.n - a.n);
  for (let i = 0; i < queue.length; i++) {
    const { p, n } = queue[i]!;
    if ((light.get(key(p)) ?? 0) >= n) continue;
    light.set(key(p), n);
    if (n <= 1) continue;
    for (const s of SIDES) {
      const to = at(p, s);
      const piece = house.cells.get(key(to));
      const kind = piece ? kindOf(piece.block) : null;
      if (inBox(house, to) && (!piece || (kind !== "cube" && kind !== "pillar" && kind !== "stairs" && kind !== "slab") || piece.block === "glass")) queue.push({ p: to, n: n - 1 });
    }
  }
  return light;
}

// What a piece needs beside it to stay up
function unsupported(house: House, p: P3, piece: Piece): string | null {
  const kind = kindOf(piece.block)!;
  const full = (side: Side): boolean => {
    const there = house.cells.get(key(at(p, side)));
    const k = there ? kindOf(there.block) : null;
    if (k === "cube" || k === "pillar") return true;
    if (side === "down") return (k === "slab" || k === "stairs") && there!.half === "top";
    return false;
  };
  if (["torch", "carpet", "pot", "door", "bed"].includes(kind) && !piece.part) {
    const below = house.cells.get(key(at(p, "down")));
    if (p.y === 0) return `${piece.block} can't be in the floor layer`;
    if (!full("down") && !(kind === "carpet" || kind === "pot" ? below : kind === "torch" && below && ["fence", "wall"].includes(kindOf(below.block)!))) return `${piece.block} needs a full block under it`;
  }
  if (kind === "wall_torch" || kind === "ladder") {
    const back = { north: "south", south: "north", east: "west", west: "east" }[piece.facing!] as Dir;
    if (!full(back)) return `${piece.block} facing ${piece.facing} needs a full block on its ${back} side`;
  }
  if (kind === "lantern") {
    const there = house.cells.get(key(at(p, piece.half === "top" ? "up" : "down")));
    if (!there || !holds(there.block)) return `lantern needs a block ${piece.half === "top" ? "over" : "under"} it`;
  }
  if (kind === "chest") {
    const over = house.cells.get(key(at(p, "up")));
    if (over && ["cube", "pillar"].includes(kindOf(over.block)!) && over.block !== "glass") return "chest can't open with a full block on it";
  }
  return null;
}

// Laid in this order: what holds the rest up, then what closes it, then what's in it
const PHASE: Partial<Record<string, number>> = { door: 1, gate: 1, ladder: 1, trapdoor: 1, bed: 2, chest: 2, barrel: 2, furnace: 2, table: 2, torch: 2, wall_torch: 2, lantern: 2, pot: 3, carpet: 3 };
export const phaseOf = (piece: Piece): number => PHASE[kindOf(piece.block)!] ?? 0;

/** The way a piece can go in, with these cells filled already (the floor layer stands on the ground), or null. */
export function wayNow(p: P3, piece: Piece, filled: (p: P3) => boolean): Way | null {
  return waysToPlace(piece).find((w) => filled(at(p, w.against))) ?? null;
}

/**
 * The order to build it in: each cell with something to go against by then,
 * from the bottom up, going on to the nearest one. `stuck`: those that never
 * have anything to go against.
 */
export function buildOrder(house: House): { order: string[]; stuck: string[] } {
  const filled = new Set<string>();
  const holding = (p: P3): boolean => p.y < 0 || (filled.has(key(p)) && holds(house.cells.get(key(p))!.block));
  const order: string[] = [];
  let todo = [...house.cells].filter(([, piece]) => !piece.part).map(([k, piece]) => ({ k, p: cellOf(k), piece, phase: phaseOf(piece) }));
  let last: P3 = { x: 0, y: 0, z: 0 };
  while (todo.length > 0) {
    let best: (typeof todo)[number] | null = null;
    let cost = Infinity;
    for (const c of todo) {
      const far = Math.abs(c.p.x - last.x) + Math.abs(c.p.z - last.z);
      const n = c.phase * 100_000 + c.p.y * 1_000 + far;
      if (n < cost && wayNow(c.p, c.piece, holding)) {
        best = c;
        cost = n;
      }
    }
    if (!best) break;
    filled.add(best.k);
    order.push(best.k);
    last = best.p;
    todo = todo.filter((c) => c !== best);
  }
  return { order, stuck: todo.map((c) => c.k) };
}

const WINDOWS = 2;

/**
 * Everything wrong with a house as a place to live in and to build, in words
 * the model can act on. `glass`: there's some to be had; without it, fences
 * in the wall do for windows.
 */
export function lookOver(house: House, glass = true): string[] {
  const problems: string[] = [];
  const cells = [...house.cells].map(([k, piece]) => ({ p: cellOf(k), piece, kind: kindOf(piece.block)! }));
  const count = (...kinds: string[]): number => cells.filter((c) => !c.piece.part && kinds.includes(c.kind)).length;
  for (const [what, n] of [["a crafting table", count("table")], ["a furnace", count("furnace")], ["a bed", count("bed")], ["a chest", count("chest")]] as const) if (n === 0) problems.push(`It has no ${what.slice(2)}: every house needs ${what}.`);
  const windows = cells.filter((c) => c.kind === "pane" || c.piece.block === "glass" || (!glass && c.kind === "fence")).length;
  if (windows < WINDOWS) problems.push(`It has no windows to speak of (${glass ? "glass or glass_pane" : "fences in the walls, as there's no glass"}).`);

  problems.push(...some("Not held up", cells.flatMap(({ p, piece }) => {
    const why = unsupported(house, p, piece);
    return why ? [`${why} (${spot(p)})`] : [];
  })));
  const { stuck } = buildOrder(house);
  problems.push(...some("Floating, or with nothing to be placed against", stuck.map((k) => `${house.cells.get(k)!.block} at ${spot(cellOf(k))}`)));

  const outside = outsideAir(house);
  const { inside, doors } = walkable(house, outside);
  if (doors.length === 0) problems.push("No way in: it needs a door with its lower half in layer 1, in an outer wall, with two open cells (or the edge of the matrix) on its outer side.");
  // Furniture the outside air gets to: the way it comes in
  const furniture = cells.filter((c) => !c.piece.part && ["bed", "chest", "furnace", "table"].includes(c.kind));
  const leak = furniture.map((c) => [...SIDES.map((s) => key(at(c.p, s)))].find((k) => outside.has(k))).find((k) => k !== undefined);
  if (leak !== undefined) {
    const way: string[] = [];
    for (let k: string | null = leak; k !== null && k !== undefined; k = outside.get(k) ?? null) if (inBox(house, cellOf(k))) way.push(spot(cellOf(k)));
    problems.push(`It isn't closed: outside air reaches the furniture. The way it comes in (inside to outside): ${way.slice(0, 14).join(" <- ")}. Close the gap in the walls or the roof (every cell of the roof over the rooms must be filled).`);
  } else if (doors.length > 0) {
    const unreached = furniture.filter((c) => {
      const spots = [c.p, ...(c.kind === "bed" ? [at(c.p, c.piece.facing!)] : [])];
      // (over a corner will do: it's well within reach)
      return !spots.some((s) => [-1, 0, 1].some((dx) => [-1, 0, 1].some((dz) => [0, -1].some((dy) => inside.has(key({ x: s.x + dx, y: s.y + dy, z: s.z + dz }))))));
    });
    problems.push(...some("Can't be walked up to from the door (two open cells high all the way, steps of one block, ladders)", unreached.map((c) => `${c.piece.block} at ${spot(c.p)}`)));
    const light = lightIn(house);
    const dark = [...inside].filter((k) => (light.get(k) ?? 0) < 1);
    problems.push(...some("Dark inside, so mobs would spawn (a torch lights 13 blocks round, not through walls or floors)", dark.map((k) => spot(cellOf(k)))));
    if (inside.size < 9) problems.push(`There's hardly room to move inside: ${inside.size} cells to stand in.`);
  }
  return problems;
}
