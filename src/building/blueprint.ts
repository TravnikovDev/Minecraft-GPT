// The model picks a few details. The building's job determines the floor plan.
import { z } from "zod";
import type { Design } from "./design";
import type { Kind } from "./kinds";
import { edited } from "./furnish";
import { key, type Piece } from "./pieces";

export const compactKinds = new Set(["farm_building", "smelting_house", "storehouse", "workshop"]);

export const StyleSchema = z.object({
  name: z.string(),
  roof: z.enum(["gable", "barn", "hip", "stepped"]),
  walls: z.enum(["timber", "stone", "pale", "dark"]),
  windows: z.enum(["paired", "tall", "narrow"]),
  trim: z.enum(["beams", "pillars", "sills"]),
  porch: z.boolean(),
});
export type Style = z.infer<typeof StyleSchema>;

export function localShell(kind: Kind, side: number, height: number, wood: string, stock: Map<string, number>, style?: Style): Design {
  const store = kind.id === "storehouse";
  const hot = ["smelting_house", "smithy", "workshop"].includes(kind.id);
  const library = kind.id === "library";
  const barn = kind.id === "farm_building";
  const large = store || library || kind.group === "treasury";
  const width = Math.min(side, large ? 15 : hot ? 13 : 11);
  const depth = Math.min(side, large ? 15 : barn ? 13 : 11);
  const loft = store && height >= 10 && depth >= 11;
  const eaves = loft ? 8 : library ? 7 : 4;
  const roof = style?.roof ?? (barn || store ? "barn" : library ? "stepped" : "gable");
  const top = Math.min(height - 1, eaves + (roof === "stepped" ? 1 : Math.floor((width - 1) / 2)));
  const stone = (stock.get("cobbled_deepslate") ?? 0) > (stock.get("cobblestone") ?? 0) ? "cobbled_deepslate" : "cobblestone";
  const plank = wood + "_planks";
  const pale = ["sandstone", "diorite", "calcite"].find(b => (stock.get(b) ?? 0) >= 64);
  const fill = style?.walls === "dark" && (stock.get("cobbled_deepslate") ?? 0) >= 64 ? "cobbled_deepslate"
    : style?.walls === "stone" ? stone : style?.walls === "pale" && pale ? pale
    : style?.walls === "timber" ? plank : hot ? pale ?? stone : library && pale ? pale : plank;
  const frame = hot && fill !== stone ? stone : wood + "_log";
  const tile = fill === stone ? wood : stone;
  const design: Design = {
    name: style?.name.trim().slice(0, 60) || kind.name, type: kind.name, width, depth, height: top + 1,
    description: "An enclosed " + kind.name + " with a " + roof + " roof" + (loft ? " and an internal staircase." : "."),
    palette: { structure: frame, fill, roof: tile === wood ? plank : stone, accent: "glass_pane" },
    key: [], layers: Array.from({ length: top + 1 }, () => Array(depth).fill(".".repeat(width))),
    rooms: [{ name: kind.name, use: kind.job, floor: 1, where: "ground floor" }],
  };
  const cells = new Map<string, Piece>();
  function put(x: number, y: number, z: number, block: string, details: Partial<Piece> = {}) {
    cells.set(key({ x, y, z }), { block, ...details });
  }
  const mid = Math.floor(width / 2);
  const wide = compactKinds.has(kind.id);
  const front = (x: number) => x === mid || (wide && x === mid - 1);
  for (let x = 1; x < width - 1; x++) for (let z = 1; z < depth - 1; z++) {
    const end = z === 1 || z === depth - 2;
    const sideWall = x === 1 || x === width - 2;
    put(x, 0, z, stone);
    if (!end && !sideWall) {
      if (loft && !(x >= width - 4 && z >= 3 && z <= 6)) put(x, 4, z, plank);
      continue;
    }
    const along = end ? x : z;
    for (let y = 1; y < eaves; y++) {
      if (z === 1 && front(x) && y <= 2) {
        if (y === 1) put(x, y, z, wood + "_door", { facing: "south" });
        continue;
      }
      const post = (z === 1 && Math.abs(x - mid) === 2) || (sideWall && end) || (style?.trim === "pillars" && along % 4 === 1);
      const beam = y === 4 && loft || style?.trim === "beams" && y === eaves - 1;
      const window = library ? y >= 2 && y < eaves - 1 && along % 3 !== 1 :
        (y % 4 === 2 || (style?.windows === "tall" && y % 4 === 3)) &&
        (style?.windows === "paired" ? along % 4 >= 2 : along % 3 === 0);
      put(x, y, z, post || beam ? frame : window ? "glass_pane" : style?.trim === "sills" && y % 4 === 1 ? stone : fill);
    }
  }
  if (loft) {
    design.rooms!.push({ name: "Loft", use: "Dry storage", floor: 5, where: "above the store" });
    for (let x = width - 4; x <= width - 3; x++) for (let step = 1; step <= 4; step++) {
      for (let y = 1; y < step; y++) put(x, y, step + 2, plank);
      put(x, step, step + 2, wood + "_stairs", { facing: "south", half: "bottom" });
    }
  }
  // Fill the gable ends, including the cells directly beneath the cap.
  for (let x = 0; x < width; x++) for (let z = 0; z < depth; z++) {
    const dx = Math.min(x, width - 1 - x);
    const dz = Math.min(z, depth - 1 - z);
    const inset = roof === "hip" || roof === "stepped" ? Math.min(dx, dz) : dx;
    const rise = roof === "barn" && inset > 2 ? 2 + Math.floor((inset - 2) / 2) : inset;
    const y = Math.min(top, eaves + rise);
    if (dx >= 1 && dz >= 1 && (dx === 1 || dz === 1 || (roof === "hip" && dx === dz))) {
      for (let h = eaves; h < y; h++) put(x, h, z, h === eaves ? frame : fill);
    }
    if (y === top || (roof === "barn" && inset >= 2 && inset % 2 === 0)) {
      put(x, y, z, tile + "_slab", { half: "bottom" });
    } else {
      const facing = (roof === "hip" || roof === "stepped") && dz < dx ? (z < depth / 2 ? "south" : "north") : (x < mid ? "east" : "west");
      put(x, y, z, tile + "_stairs", { facing, half: "bottom" });
    }
  }
  for (let x = mid - 2; x <= mid + 2; x++) {
    if (style?.porch !== false) put(x, 3, 0, wood + "_slab", { half: "top" });
    if (front(x)) put(x, 0, 0, stone);
    if (Math.abs(x - mid) === 2) put(x, 2, 0, "wall_torch", { facing: "north" });
  }
  if (hot) {
    const stack = mid + 2;
    for (let y = 1; y <= top; y++) put(stack, y, depth - 2, stone);
  }
  return edited(design, width, cells);
}
