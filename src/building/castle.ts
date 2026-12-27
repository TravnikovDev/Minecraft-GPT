import type { Design } from "./design";
import { edited } from "./furnish";
import { key, type Piece } from "./pieces";

// A single stone tower shares a wall with a lower timber hall. The two
// buildings meet at ground level so the treasury needs no outside stairs.
export function towerAndHall(side: number, height: number, wood: string, stone: string, fill: string): Design {
  const cells = new Map<string, Piece>();
  function put(x: number, y: number, z: number, block: string, details: Partial<Piece> = {}) {
    cells.set(key({ x, y, z }), { block, ...details });
  }
  const frame = wood + "_log", plank = wood + "_planks";
  const trim = stone === "cobblestone" ? "stone_bricks" : "deepslate_bricks";
  const right = side - 2, back = side - 2, door = Math.floor((7 + right) / 2);
  const deck = Math.min(14, height - 4);
  const shaft = stone === "cobbled_deepslate" ? "cobblestone" : "andesite";
  for (let x = 7; x <= right; x++) for (let z = 2; z <= back; z++) {
    const end = z === 2 || z === back;
    const beam = x === 7 || x === right || x === door;
    put(x, 0, z, end || x === 7 || x === right ? trim : plank);
    if (!end && x !== 7 && x !== right) continue;
    for (let y = 1; y <= 4; y++) {
      if (x === door && z === 2 && y <= 2) continue;
      const post = end ? beam : (z - 2) % 4 === 0;
      put(x, y, z, post || y === 4 ? frame : y === 2 || y === 3 ? "glass_pane" : fill);
    }
  }
  put(door, 1, 2, wood + "_door", { facing: "south" });
  put(door, 0, 1, trim);
  for (let x = 6; x <= right + 1; x++) {
    const rise = Math.min(x - 6, right + 1 - x);
    for (let z = 1; z <= back + 1; z++) {
      if (z === 2 || z === back) for (let y = 5; y < 5 + rise; y++) put(x, y, z, x === door ? frame : fill);
      put(x, 5 + rise, z, stone + "_stairs", { facing: x <= door ? "east" : "west", half: "bottom" });
    }
  }
  for (const x of [door - 2, door + 2]) {
    for (let y = 0; y <= 3; y++) put(x, y, 1, y === 0 ? trim : frame);
    put(x, 2, 0, "wall_torch", { facing: "north" });
  }
  for (let x = door - 2; x <= door + 2; x++) put(x, 4, 1, plank);

  // Cut the four corners off the shaft. The projecting crown carries
  // alternating merlons and a continuous parapet around the lookout.
  for (let x = 0; x <= 8; x++) for (let z = 4; z <= 12; z++) {
    const dx = Math.abs(x - 4), dz = Math.abs(z - 8);
    const radius = Math.max(dx, dz);
    if (dx + dz > 6) continue;
    if (radius <= 3 && dx + dz <= 5) {
      const wall = radius === 3 || dx + dz === 5;
      for (let y = 0; y < deck; y++) {
        if (x === 7 && z === 8 && (y === 1 || y === 2)) {
          cells.delete(key({ x, y, z }));
          continue;
        }
        if (y === 0 || (y % 4 === 0 && deck - y >= 3)) put(x, y, z, wall ? trim : plank);
        else if (wall) {
          const slit = (dx === 0 || dz === 0) && y % 4 === 2 && x !== 1 && (x !== 7 || y > 8);
          put(x, y, z, slit ? "glass_pane" : dx + dz === 5 ? trim : shaft);
        } else cells.delete(key({ x, y, z }));
      }
    }
    put(x, deck, z, trim);
    if (radius === 4 || dx + dz === 6) {
      put(x, deck + 1, z, stone);
      if ((x + z) % 2 === 0) put(x, deck + 2, z, trim);
    }
  }
  for (const z of [5, 11]) for (const x of [3, 5]) {
    put(x, 2, z === 5 ? 4 : 12, "wall_torch", { facing: z === 5 ? "north" : "south" });
  }
  for (const x of [0, side - 1]) for (const z of [6, 7, 9, 10]) {
    put(x, 0, z, "dirt");
    put(x, 1, z, wood + "_leaves");
  }
  for (let y = 1; y <= deck; y++) put(2, y, 8, "ladder", { facing: "east" });
  for (const z of [4, 12]) put(4, deck + 3, z, "torch");
  return edited<Design>({
    name: "Watchfire Hall", type: "castle", width: side, depth: side, height: deck + 4,
    description: "A stone treasury tower with a projecting lookout above a timber hall.",
    palette: { structure: frame, fill, roof: stone, accent: trim },
    key: [], layers: Array.from({ length: deck + 4 }, () => Array(side).fill(".".repeat(side))),
    rooms: [
      { name: "Hall", use: "Crafting and storage", floor: 1, where: "beside the tower" },
      { name: "Treasury", use: "Valuables", floor: 1, where: "at the foot of the tower" },
    ],
  }, side, cells);
}
