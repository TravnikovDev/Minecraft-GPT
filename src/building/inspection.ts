import { cellOf, walkable, type House } from "./design";
import { at, DIRS, key, kindOf, opposite, type P3, type Piece } from "./pieces";
import { readingRoom } from "./readingRoom";

const feature = (p?: Piece) => p && kindOf(p.block);
const furnishing = new Set(["table", "furnace", "chest", "barrel", "bed"]);
const solid = new Set(["cube", "pillar", "pane", "stairs", "slab", "wall", "fence", "door", "gate"]);

// Flood from all four plot edges with doors shut. A roof alone doesn't
// turn an open loading bay into an indoor workplace.
export function interior(house: House) {
  const outside = new Set<string>();
  const queue: P3[] = [];
  const get = (p: P3) => house.cells.get(key(p));
  function visit(p: P3) {
    if (p.x < 0 || p.z < 0 || p.x >= house.width || p.z >= house.depth || outside.has(key(p))) return;
    if (solid.has(feature(get(p)) ?? "") || solid.has(feature(get(at(p, "up"))) ?? "")) return;
    outside.add(key(p));
    queue.push(p);
  }
  for (let x = 0; x < house.width; x++) for (const z of [0, house.depth - 1]) visit({ x, y: 1, z });
  for (let z = 0; z < house.depth; z++) for (const x of [0, house.width - 1]) visit({ x, y: 1, z });
  for (const p of queue) for (const d of DIRS) visit(at(p, d));
  for (const [k, piece] of house.cells) {
    if (feature(piece) !== "door" || piece.part || !piece.facing) continue;
    const door = cellOf(k);
    if (door.y !== 1) continue;
    const front = at(door, opposite(piece.facing));
    const back = at(door, piece.facing);
    if (!outside.has(key(front)) || outside.has(key(back))) continue;
    const { inside } = walkable(house, door, outside);
    if (inside.has(key(back))) return { door, outside, inside };
  }
  return null;
}

// A conservative estimate for indoor floors. Spread block light through
// free cells and glass, losing one level per block, never through walls.
function litFloor(house: House, inside: Set<string>): boolean {
  const lit = new Map<string, number>();
  const queue: P3[] = [];
  for (const [k, piece] of house.cells) {
    if (!["torch", "wall_torch", "lantern"].includes(piece.block)) continue;
    lit.set(k, piece.block === "lantern" ? 15 : 14);
    queue.push(cellOf(k));
  }
  for (const p of queue) {
    const level = lit.get(key(p))! - 1;
    if (!level) continue;
    for (const d of [...DIRS, "up", "down"] as const) {
      const n = at(p, d);
      if (n.x < 0 || n.x >= house.width || n.y < 1 || n.y >= house.height || n.z < 0 || n.z >= house.depth) continue;
      const k = key(n);
      const b = house.cells.get(k);
      if ((lit.get(k) ?? 0) >= level || (b && !/glass|_door$|_carpet$|ladder/.test(b.block))) continue;
      lit.set(k, level);
      queue.push(n);
    }
  }
  return [...inside].every(k => house.cells.has(k) || lit.has(k));
}

export function planProblem(house: House, id: string, home: boolean, route = interior(house)): string | null {
  if (!route) return "no ground entrance into an enclosed room";
  const get = (p: P3) => house.cells.get(key(p));
  if (!litFloor(house, route.inside)) return "unlit indoor floor";
  const has = (name: string) => [...house.cells.values()].some(p => p.block === name);
  if (!has("crafting_table") || !has("chest") && !has("barrel")) return "missing table or storage";
  if (home && ![...house.cells.values()].some(p => feature(p) === "bed")) return "missing bed";
  if (id === "library" && !has("bookshelf")) return "no reading aisle";
  if (id === "storehouse" && ![...house.cells].some(([k, p]) => cellOf(k).y > 3 && p.block === "chest")) return "empty loft";
  if (id === "smelting_house" && [...house.cells.values()].filter(p => p.block === "furnace").length < 4) return "missing furnace row";
  if (id === "workshop" && !has("blast_furnace")) return "missing blast furnace";
  if (id === "farm_building" && !(has("composter") && has("smoker"))) return "missing farm equipment";
  for (const [k, piece] of house.cells) {
    if (piece.part || !furnishing.has(feature(piece) ?? "")) continue;
    const p = cellOf(k);
    if (route.outside.has(k)) return piece.block + " outside";
    if (piece.block === "chest" && get(at(p, "up"))) return "blocked chest lid";
    const sides = piece.facing && feature(piece) !== "bed" ? [piece.facing] : DIRS;
    const accessible = sides.some(d => {
      const q = at(p, d);
      return route.inside.has(key(q)) || (p.y > 1 && route.inside.has(key(at(q, "down"))));
    });
    if (!accessible) return "no indoor approach to " + piece.block + " at " + k;
  }
  return null;
}

export const reservedForBooks = (house: House) => {
  const room = readingRoom(house);
  if (!room) return new Set<string>();
  return new Set([...room.clear, ...room.shelves.map(key)]);
};
