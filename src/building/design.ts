// Path: src/building/design.ts
// A house as the model draws it: its size, a key (what each character
// stands for) and its layers from the floor up, one character a cell. Read
// into cells here, as it's drawn, and put in the order it's built in: layer
// by layer. Pure.

import { z } from "zod";
import { at, DIRS, fallbackWays, holds, key, kindOf, NEEDS_FACING, NEEDS_HALF, OFFSET, opposite, otherCell, waysToPlace, type Dir, type P3, type Piece, type Way } from "./pieces";

export const MIN_SIDE = 5;
export const MAX_SIDE = 16;
// A floor and a roof
export const MIN_HEIGHT = 5;
export const MAX_HEIGHT = 18;

const KeySchema = z
  .array(
    z.object({
      symbol: z.string().describe("One character (not '.', which is air)."),
      block: z.string().describe("The block id, as the game has it."),
      facing: z.enum(["north", "south", "east", "west"]).nullable().describe("Where it needs one; else null."),
      half: z.enum(["top", "bottom", "open"]).nullable().describe("Stairs, slabs, trapdoors, and lanterns (always top: they hang); else null. \"open\", for a trapdoor only: it stands upright, flat against the block it hangs on (a shutter, the side of a planter)."),
      axis: z.enum(["x", "y", "z"]).nullable().describe("Logs and other blocks with a grain; else null."),
    })
  )
  .describe("What each character stands for. The same block facing two ways is two characters.");

const RoomsSchema = z
  .array(
    z.object({
      name: z.string().describe("What it's called: hall, kitchen, bedroom, storeroom, furnace room..."),
      use: z.string().describe("What it's for, in a few words."),
      floor: z.number().int().describe("The layer people walk in on its floor (1 for the ground floor)."),
      where: z.string().describe("Where it is on that floor, in words (the north-west corner, the whole east side...)."),
    })
  )
  .nullable()
  .describe("Its rooms, each with its own use.");

const PaletteSchema = z
  .object({
    structure: z.string().describe("The block its posts, beams and frame are made of."),
    fill: z.string().describe("The block its walls are made of between them."),
    roof: z.string().describe("The block its roof, or the bands round its levels, are made of: never the fill's, and of another colour than the fill and the structure."),
    accent: z.string().describe("One more block, used a few times only."),
  })
  .describe("Its materials, chosen before it's drawn: one job each.");

const DesignBase = z.object({
  width: z.number().int().describe(`Blocks from west to east, from ${MIN_SIDE} up to the room there is (${MAX_SIDE} at most). Decide the size first.`),
  depth: z.number().int().describe(`Blocks from north to south, from ${MIN_SIDE} up to the room there is.`),
  height: z.number().int().describe(`Layers, floor and roof included, from ${MIN_HEIGHT} up to the room there is (${MAX_HEIGHT} at most).`),
  name: z.string().describe("A short name for the building."),
  description: z.string().describe("One or two sentences: its style, what it's built of and what's inside."),
  key: KeySchema,
  layers: z.array(z.array(z.string())).describe("The 3D matrix: layers from the bottom (0, the floor) up; in each, `depth` rows from north to south; in each, `width` characters from west to east."),
});

/** A design as it's kept (those from before rooms were named have none). */
export const DesignSchema = DesignBase.extend({ reviewed: z.boolean().optional(), rooms: RoomsSchema.optional(), palette: PaletteSchema.optional(), type: z.string().optional() });
/** What the architect answers with: its materials chosen and its rooms named. */
export const ArchitectSchema = DesignBase.extend({
  type: z.string().describe("The type you chose for it, by its name in the request; where the request offers no types, its kind."),
  palette: PaletteSchema,
  rooms: RoomsSchema,
});
export type Design = z.infer<typeof DesignSchema>;

/** What goes in a building once it stands, drawn over its own matrix. */
export const FurnishingSchema = z.object({
  description: z.string().describe("Two or three sentences: each room, what it's for and what's in it, and the garden."),
  key: KeySchema,
  layers: z.array(z.array(z.string())).describe("The 3D matrix of what you put in, exactly the building's size: the same layers, rows and characters. '.' wherever you put nothing."),
});
export type Furnishing = z.infer<typeof FurnishingSchema>;

/**
 * One drawing of a whole building taken apart: the building itself, and what
 * goes in it on a matrix of its own (the kinds put in after it: furniture,
 * lights, pots, carpets, flowers), so it's built like any other, the building
 * first. Null furnishing when nothing of that is drawn. Pure.
 */
export function takenApart(d: Design): { design: Design; furnishing: (Furnishing & { whole: true }) | null } {
  const inIt = new Set(d.key.filter((k) => (PHASE[kindOf(k.block) ?? ""] ?? 0) >= 2).map((k) => k.symbol));
  if (inIt.size === 0) return { design: d, furnishing: null };
  const rows = (keep: (c: string) => boolean): string[][] => d.layers.map((layer) => layer.map((row) => [...row].map((c) => (c === "." || c === " " || keep(c) ? c : ".")).join("")));
  return {
    design: { ...d, key: d.key.filter((k) => !inIt.has(k.symbol)), layers: rows((c) => !inIt.has(c)) },
    // (`whole`: drawn with its building, which then has its seats and tables in it: readFurnishing)
    furnishing: { description: d.description, key: d.key.filter((k) => inIt.has(k.symbol)), layers: rows((c) => inIt.has(c)), whole: true },
  };
}

/** Where everything goes, by "x,y,z" (x east, y up from the floor, z south). */
/** `owed`: cells put in under what nothing held, and what they hold (propUp): what a house that stands still gets. */
export type House = { width: number; depth: number; height: number; cells: Map<string, Piece>; owed?: Set<string> };

export const cellOf = (k: string): P3 => {
  const [x, y, z] = k.split(",").map(Number) as [number, number, number];
  return { x, y, z };
};

// So many of a kind of mistake are told; the model sees the pattern
const MOST = 8;
const some = (what: string, where: string[]): string[] => (where.length === 0 ? [] : [`${what}: ${where.slice(0, MOST).join("; ")}${where.length > MOST ? `; and ${where.length - MOST} more` : ""}`]);
const spot = (p: P3): string => `layer ${p.y} row ${p.z} column ${p.x}`;

/**
 * A row's characters. One that's longer than `width` has slips in it: a space
 * in there shifts all that comes after it, so those go, as many as are over.
 * (In a row of the right length a space is air.) Characters that can't be
 * seen (a zero-width space) are never part of it.
 */
export function charsOf(row: string, width: number): string[] {
  const chars = [...row].filter((c) => !/[\p{Cf}\p{Cc}]/u.test(c));
  for (let i = chars.indexOf(" "); i >= 0 && chars.length > width; i = chars.indexOf(" ")) chars.splice(i, 1);
  return chars;
}

/** Reads a design into cells. `known`: the game has this block. Everything wrong with how it's drawn is in `problems`. */
export function readDesign(d: Design, known: (block: string) => boolean): { house: House; problems: string[] } {
  const problems: string[] = [];
  // (as it's drawn: a row can be longer than it says)
  const rows = d.layers.flat();
  const house: House = {
    width: rows.reduce((n, row) => Math.max(n, charsOf(row, d.width).length), d.width),
    depth: d.layers.reduce((n, layer) => Math.max(n, layer.length), d.depth),
    height: Math.max(d.height, d.layers.length),
    cells: new Map(),
  };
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
        // (a trapdoor drawn open goes in as a lower one, then is opened)
        ...(k.half && (NEEDS_HALF.has(kind) || kind === "lantern") ? { half: k.half === "open" ? ("bottom" as const) : k.half } : {}),
        ...(k.half === "open" && kind === "trapdoor" ? { open: true } : {}),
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
      const chars = charsOf(row, d.width);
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

  // A rung left out between two of a ladder is put in: drawn with a hole at a
  // floor, nothing could climb past it, the bot that builds it neither
  for (const [k, piece] of [...house.cells]) {
    if (piece.block !== "ladder") continue;
    const at = cellOf(k);
    const gap = key({ x: at.x, y: at.y + 1, z: at.z });
    const over = house.cells.get(key({ x: at.x, y: at.y + 2, z: at.z }));
    if (!house.cells.has(gap) && over?.block === "ladder" && over.facing === piece.facing) house.cells.set(gap, { ...piece });
  }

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

const PASSABLE = new Set(["torch", "wall_torch", "carpet", "door", "gate", "ladder", "painting", "flower"]);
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

const inBox = (h: House, p: P3, margin = 0): boolean =>
  p.x >= -margin && p.x < h.width + margin && p.z >= -margin && p.z < h.depth + margin && p.y >= 0 && p.y < h.height + margin;

/**
 * The cells one can stand in inside: walked to from its doors (by its steps
 * and ladders too), with some of the house over them. The way there may go
 * out under the sky (a terrace, the open steps to a castle's roof): an
 * opening in the roof doesn't make the rooms under it outside. `doors`: the
 * ways in.
 */
export function walkable(house: House, entry?: P3, outside?: Set<string>): { inside: Set<string>; doors: P3[] } {
  const fits = (p: P3): boolean => open(house, p) && open(house, at(p, "up")) && inBox(house, p);
  const ladder = (p: P3): boolean => house.cells.get(key(p))?.block === "ladder";
  const stands = (p: P3): boolean => fits(p) && (ladder(p) || (p.y > 0 && (floorIn(house, at(p, "down")) || ladder(at(p, "down")))));
  // The highest thing in each column
  const top = new Map<string, number>();
  for (const k of house.cells.keys()) {
    const c = cellOf(k);
    top.set(`${c.x},${c.z}`, Math.max(c.y, top.get(`${c.x},${c.z}`) ?? 0));
  }
  const covered = (p: P3): boolean => (top.get(`${p.x},${p.z}`) ?? 0) > p.y + 1;
  const doors = [...house.cells].filter(([k, piece]) => kindOf(piece.block) === "door" && !piece.part && cellOf(k).y === 1).map(([k]) => cellOf(k));
  const inside = new Set<string>();
  const queue: P3[] = entry ? [entry] : [...doors];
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
      if (seen.has(key(n)) || outside?.has(key(n)) || !stands(n)) continue;
      if (entry && !covered(n)) continue;
      if (entry && n.y !== p.y && !ladder(p) && !ladder(n)) {
        const lower = p.y < n.y ? p : n;
        const higher = p.y < n.y ? n : p;
        const step = house.cells.get(key(at(higher, "down")));
        if (!step?.facing || step.half !== "bottom" || kindOf(step.block) !== "stairs" ||
            key(at(lower, step.facing)) !== key(at(higher, "down"))) continue;
      }
      seen.add(key(n));
      if (covered(n)) inside.add(key(n));
      queue.push(n);
    }
  }
  return { inside, doors };
}

// In a layer, laid in this order: what holds the rest up, then what closes
// it, then what's in it, its lights last
const PHASE: Partial<Record<string, number>> = { door: 1, gate: 1, trapdoor: 1, bed: 2, chest: 2, barrel: 2, furnace: 2, table: 2, pot: 3, carpet: 3, torch: 3, wall_torch: 3, lantern: 3, stand: 3, flower: 3, plant: 3, painting: 4 };
export const phaseOf = (piece: Piece): number => PHASE[kindOf(piece.block)!] ?? 0;

/** How much floor there is inside, on all its levels, in square metres. Furniture takes nothing from it. Pure. */
export const floorSpace = (house: House): number =>
  walkable({ ...house, cells: new Map([...house.cells].filter(([, piece]) => phaseOf(piece) < 2)) }).inside.size;

/**
 * Reads what goes in a building (`house`). Only its empty cells are used:
 * what's drawn anywhere else is left out, and told in `problems`. `whole`: it
 * was drawn in one with its building, which has no flight of steps inside (a
 * ladder, or stairs outside) but has its seats of stairs and tables of slabs
 * in it: those would be taken for steps, and the bed beside one left out.
 */
export function readFurnishing(f: Furnishing, house: House, known: (block: string) => boolean, whole = false): { cells: Map<string, Piece>; problems: string[] } {
  const { house: drawn, problems } = readDesign({ width: house.width, depth: house.depth, height: house.height, name: "", description: "", key: f.key, layers: f.layers, rooms: null }, known);
  const free = (p: P3): boolean => inBox(house, p) && !house.cells.has(key(p));
  const clear = whole ? new Set<string>() : stairsKeptClear(house);
  const cells = new Map<string, Piece>();
  const taken: string[] = [];
  const onStairs: string[] = [];
  for (const [k, piece] of drawn.cells) {
    if (piece.part) continue;
    const other = otherCell(cellOf(k), piece);
    if (!free(cellOf(k)) || (other && !free(other.cell))) {
      taken.push(`${piece.block} at ${spot(cellOf(k))}`);
      continue;
    }
    // Nothing on the way up and down: the steps, their landings and the room over them
    if (clear.has(k) || (other && clear.has(key(other.cell)))) {
      onStairs.push(`${piece.block} at ${spot(cellOf(k))}`);
      continue;
    }
    cells.set(k, piece);
    if (other) cells.set(key(other.cell), other.piece);
  }
  return { cells, problems: [...problems, ...some("Drawn where the building is", taken), ...some("Drawn on the way up or down", onStairs)] };
}

/**
 * The cells its way up and down a floor takes: where the walk through the
 * building (walkable) steps up or down, at both ends, and the room over each
 * (2 high and the cell over the head when stepping up). Nothing is put there.
 * Pure.
 */
export function stairsKeptClear(house: House): Set<string> {
  const fits = (p: P3): boolean => open(house, p) && open(house, at(p, "up")) && inBox(house, p);
  const stands = (p: P3): boolean => fits(p) && p.y > 0 && floorIn(house, at(p, "down"));
  const doors = [...house.cells].filter(([k, piece]) => kindOf(piece.block) === "door" && !piece.part && cellOf(k).y === 1).map(([k]) => cellOf(k));
  const out = new Set<string>();
  const keep = (p: P3): void => {
    for (let dy = 0; dy <= 2; dy++) if (inBox(house, { ...p, y: p.y + dy })) out.add(key({ ...p, y: p.y + dy }));
  };
  const seen = new Set(doors.map(key));
  const queue: P3[] = [...doors];
  for (let i = 0; i < queue.length; i++) {
    const p = queue[i]!;
    for (const d of DIRS) {
      const n = at(p, d);
      const up = open(house, at(at(p, "up"), "up")) ? at(n, "up") : null;
      const down = open(house, at(n, "up")) && open(house, n) ? at(n, "down") : null;
      for (const [m, step] of [[n, false], [up, true], [down, true]] as const) {
        if (!m || !stands(m)) continue;
        if (step) {
          keep(p);
          keep(m);
        }
        if (seen.has(key(m))) continue;
        seen.add(key(m));
        queue.push(m);
      }
    }
  }
  return out;
}

/** The way a piece can go in, with these cells filled already (the floor layer stands on the ground), or null. */
export function wayNow(p: P3, piece: Piece, filled: (p: P3) => boolean, loose = false): Way | null {
  return (loose ? fallbackWays(piece) : waysToPlace(piece)).find((w) => filled(at(p, w.against))) ?? null;
}

/**
 * Its layers in the order they're built, the lowest first, and each one's
 * cells in theirs: each with something to go against by then, going on to the
 * nearest one. What has nothing to go against yet (a lantern hanging from the
 * next layer) goes in with the layer that holds it. `standing`: what's there
 * already (a building, for what goes in it). Where neither has anything in
 * the floor's layer, the ground is. `stuck`: what never has anything to go
 * against. `loose`: a log with nothing at either end may go in another way.
 */
export function buildOrder(house: House, standing?: House, loose = true): { order: string[]; layers: string[][]; stuck: string[] } {
  type Cell = { k: string; p: P3; piece: Piece };
  const filled = new Set<string>();
  const there = (k: string): Piece | undefined => standing?.cells.get(k) ?? (filled.has(k) ? house.cells.get(k) : undefined);
  const ground = (p: P3): boolean => p.y < 0 || (p.y === 0 && !house.cells.has(key(p)) && !standing?.cells.has(key(p)));
  const holding = (p: P3): boolean => {
    const piece = there(key(p));
    return ground(p) || (piece !== undefined && holds(piece.block));
  };
  const at: Cell[][] = [];
  for (const [k, piece] of house.cells) {
    if (piece.part) continue;
    const c = { k, p: cellOf(k), piece };
    (at[c.p.y] ??= []).push(c);
  }
  const layers: string[][] = [];
  let waiting: Cell[] = [];
  let last: P3 = { x: 0, y: 0, z: 0 };
  for (const cells of Array.from(at, (c) => c ?? [])) {
    const todo = [...waiting, ...cells].sort((a, b) => phaseOf(a.piece) - phaseOf(b.piece));
    const layer: string[] = [];
    for (;;) {
      let best = -1;
      let cost = Infinity;
      for (const [i, c] of todo.entries()) {
        if (best >= 0 && phaseOf(c.piece) > phaseOf(todo[best]!.piece)) break;
        const far = Math.abs(c.p.x - last.x) + Math.abs(c.p.z - last.z);
        if (far < cost && wayNow(c.p, c.piece, holding)) {
          best = i;
          cost = far;
        }
      }
      if (best < 0 && loose) {
        // Nothing can go in its own way: one goes in another way (fallbackWays), what's under it first
        for (const [i, c] of todo.entries()) {
          const way = wayNow(c.p, c.piece, holding, true);
          const rank = way ? SIDES_RANK.indexOf(way.against) * 1000 + Math.abs(c.p.x - last.x) + Math.abs(c.p.z - last.z) : Infinity;
          if (rank < cost) {
            best = i;
            cost = rank;
          }
        }
      }
      if (best < 0) break;
      const [c] = todo.splice(best, 1);
      filled.add(c!.k);
      layer.push(c!.k);
      last = c!.p;
    }
    layers.push(layer);
    waiting = todo;
  }
  return { order: layers.flat(), layers, stuck: waiting.map((c) => c.k) };
}

// Under a block nothing holds, a column of it this long at most
const MOST_PROP = 4;

/**
 * Full blocks of a building that nothing holds, each with a column of the
 * same block under it down to what's there, as players fill in under their
 * stairs: steps drawn a block off the wall touch each other only at an edge,
 * so nothing could go in after the first, and a tower's way up stopped there.
 * Never into a cell something goes in (`used`), nor beside a door, nor more
 * than MOST_PROP long. `owed`: what it puts in, and what can go in now that
 * couldn't; `order`: the building order of the result. Pure.
 */
export function propUp(house: House, used: (k: string) => boolean = () => false): { house: House; owed: Set<string>; order: ReturnType<typeof buildOrder> } {
  const cells = new Map(house.cells);
  let order = buildOrder(house);
  const before = order.stuck;
  const owed = new Set<string>();
  const byADoor = (q: P3): boolean => DIRS.some((d) => kindOf(cells.get(key(at(q, d)))?.block ?? "") === "door");
  for (let round = 0; round < 3; round++) {
    const stuck = order.stuck
      .map(cellOf)
      .filter((p) => kindOf(cells.get(key(p))!.block) === "cube")
      .sort((a, b) => a.y - b.y);
    let added = 0;
    for (const p of stuck) {
      const piece = cells.get(key(p))!;
      const column: P3[] = [];
      let held = false;
      for (let y = p.y - 1; column.length <= MOST_PROP; y--) {
        const q = { x: p.x, y, z: p.z };
        const there = cells.get(key(q));
        if (y < 0 || (y === 0 && !there)) held = true;
        else if (there) held = holds(there.block);
        else if (!used(key(q)) && !byADoor(q)) {
          column.push(q);
          continue;
        }
        break;
      }
      if (!held || column.length === 0 || column.length > MOST_PROP) continue;
      for (const q of column) {
        cells.set(key(q), { ...piece });
        owed.add(key(q));
      }
      added++;
    }
    if (added === 0) break;
    order = buildOrder({ ...house, cells });
  }
  const still = new Set(order.stuck);
  for (const k of before) if (!still.has(k)) owed.add(k);
  return { house: { ...house, cells }, owed, order };
}

// Which side a piece going in another way is best put against: what's under it first
const SIDES_RANK = ["down", "north", "south", "east", "west", "up"];

/** The layer it's on, the lowest one with anything still to place (`left`), and what that is; null when there's none. Pure. */
export function layerNow(layers: string[][], left: string[]): { layer: number; cells: string[] } | null {
  const missing = new Set(left);
  const layer = layers.findIndex((cells) => cells.some((k) => missing.has(k)));
  return layer < 0 ? null : { layer, cells: layers[layer]!.filter((k) => missing.has(k)) };
}

// --- Turning it -------------------------------------------------------------------------

// A quarter turn clockwise, seen from above (north up)
const TURNED: Record<Dir, Dir> = { north: "east", east: "south", south: "west", west: "north" };
const turnDir = (d: Dir, quarters: number): Dir => {
  let out = d;
  for (let i = 0; i < quarters; i++) out = TURNED[out];
  return out;
};
const turnWords = (text: string, quarters: number): string =>
  text.replace(/\b(north|east|south|west)\b/gi, (w) => {
    const t = turnDir(w.toLowerCase() as Dir, quarters);
    return w[0] === w[0]!.toUpperCase() ? t[0]!.toUpperCase() + t.slice(1) : t;
  })
    // (as it's said: north-east, never east-north)
    .replace(/\b(east|west)-(north|south)\b/gi, (_, a: string, b: string) => `${b}-${a}`);

/**
 * A design turned `quarters` quarter turns clockwise (seen from above):
 * its layers, the facing and grain of what's in its key, and the sides
 * its rooms are on. Pure. (x east, z south: a cell (x, z) of a design
 * `depth` deep goes to (depth - 1 - z, x).)
 */
export function turnDesign(d: Design, quarters: number): Design {
  const q = ((quarters % 4) + 4) % 4;
  if (q === 0) return d;
  let out = d;
  for (let i = 0; i < q; i++) {
    const width = out.layers.flat().reduce((n, row) => Math.max(n, charsOf(row, out.width).length), out.width);
    const depth = out.layers.reduce((n, layer) => Math.max(n, layer.length), out.depth);
    const cells = out.layers.map((rows) => {
      const grid = Array.from({ length: depth }, (_, z) => {
        const chars = charsOf(rows[z] ?? "", out.width).map((c) => (c === " " ? "." : c));
        return Array.from({ length: width }, (_, x) => chars[x] ?? ".");
      });
      // New row z' (= old x), its cells x' (= depth - 1 - old z)
      return Array.from({ length: width }, (_, x) => Array.from({ length: depth }, (_, nx) => grid[depth - 1 - nx]![x]!).join(""));
    });
    out = {
      ...out,
      width: depth,
      depth: width,
      layers: cells,
      key: out.key.map((k) => ({
        ...k,
        facing: k.facing ? turnDir(k.facing, 1) : k.facing,
        axis: k.axis === "x" ? "z" : k.axis === "z" ? "x" : k.axis,
      })),
      ...(out.rooms ? { rooms: out.rooms.map((r) => ({ ...r, where: turnWords(r.where, 1) })) } : {}),
    };
  }
  return out;
}

/**
 * The ways out of a building: for each door on its lowest floor with doors
 * whose way straight out (2 high) runs clear to the open, the side it opens
 * to. Pure.
 */
export function waysOut(house: House): Dir[] {
  const doors = [...house.cells].filter(([, piece]) => kindOf(piece.block) === "door" && !piece.part && piece.facing).map(([k, piece]) => ({ at: cellOf(k), out: opposite(piece.facing!) }));
  const lowest = Math.min(...doors.map((d) => d.at.y));
  const clear = (from: P3, d: Dir): boolean => {
    for (let p = at(from, d); inBox(house, p); p = at(p, d)) if (!open(house, p) || !open(house, at(p, "up"))) return false;
    return true;
  };
  return doors.filter((d) => d.at.y === lowest && clear(d.at, d.out)).map((d) => d.out);
}

/**
 * How many quarter turns clockwise put a way out of the building toward
 * (dx, dz), where what it serves lies from its middle (x east, z south):
 * the one that points nearest that way; 0 with no way out, or when what
 * it serves is right there. Pure.
 */
export function turnsToward(house: House, dx: number, dz: number): number {
  const length = Math.hypot(dx, dz);
  const ways = waysOut(house);
  if (ways.length === 0 || length < 1) return 0;
  const facing = (q: number): number => Math.max(...ways.map((w) => {
    const o = OFFSET[turnDir(w, q)];
    return (o.x * dx + o.z * dz) / length;
  }));
  let best = 0;
  for (let q = 1; q < 4; q++) if (facing(q) > facing(best) + 1e-6) best = q;
  return best;
}
