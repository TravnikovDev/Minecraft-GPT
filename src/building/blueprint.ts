// Work buildings use a short style request. The same builder can draw a
// replacement shell if a custom drawing has no safe way through it.
import { z } from "zod";
import { cellOf, type Design } from "./design";
import type { Kind } from "./kinds";
import { towerAndHall } from "./castle";
import { edited } from "./furnish";
import { key, type Dir, type Piece } from "./pieces";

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
  const foundry = kind.id === "smelting_house" || kind.id === "smithy";
  const shop = kind.id === "workshop";
  const library = kind.id === "library";
  const shed = kind.id === "farm_building";
  const home = kind.group === "home";
  const wide = compactKinds.has(kind.id);
  const width = Math.min(side, store ? 16 : library || foundry ? 15 : shop || shed ? 13 : 11);
  const depth = Math.min(side, store || library ? 15 : foundry || shop ? 13 : 11);
  const loft = store && height >= 10 && depth >= 12;
  const silo = loft && width >= 13;
  const left = width >= 11 && !silo ? 2 : 1;
  const right = silo ? width - 5 : width - 1 - left;
  const front = 2, back = depth - 2;
  const mid = Math.ceil((left + right) / 2);
  const entry = (x: number) => x === mid || wide && x === mid - 1;
  const eaves = loft ? 8 : library ? 7 : shed ? 4 : home ? 4 : 5;
  const roof = style?.roof ?? (store || shed ? "barn" : library ? "stepped" : "gable");
  const peak = Math.min(height - 1, foundry ? 9 : shed ? 7 : height, eaves + Math.ceil((right - left) / 2) + 1);
  const dark = (stock.get("cobbled_deepslate") ?? 0) >= 48 ? "cobbled_deepslate" : "cobblestone";
  const masonry = dark === "cobbled_deepslate" ? "deepslate_bricks" : "stone_bricks";
  const second = ["oak", "birch", "spruce", "acacia", "jungle"].find(w => w !== wood &&
    (stock.get(w + "_log") ?? 0) * 4 + (stock.get(w + "_planks") ?? 0) >= 48) ?? wood;
  const light = ["sandstone", "diorite", "calcite"].find(b => (stock.get(b) ?? 0) >= 64) ?? second + "_planks";
  if (kind.id === "castle" && side >= 14 && height >= 12) return towerAndHall(side, height, wood, dark, light);
  const plank = wood + "_planks";
  const frame = wood + "_log";
  const fill = style?.walls === "stone" ? masonry : style?.walls === "dark" ? dark :
    style?.walls === "timber" ? plank : foundry ? masonry : light;
  const tile = foundry || shop ? second : home || store ? wood : dark;
  const edge = tile === dark ? wood : dark;
  const cells = new Map<string, Piece>();
  function put(x: number, y: number, z: number, block: string, details: Partial<Piece> = {}) {
    cells.set(key({ x, y, z }), { block, ...details });
  }
  function slab(x: number, y: number, z: number, material: string, half: "top" | "bottom" = "bottom") {
    put(x, y, z, material + "_slab", { half });
  }
  function stair(x: number, y: number, z: number, material: string, facing: Dir) {
    put(x, y, z, material + "_stairs", { facing, half: "bottom" });
  }

  // The ground floor stays continuous, including the space under the loft.
  for (let x = left; x <= right; x++) for (let z = front; z <= back; z++) {
    const end = z === front || z === back;
    const sideWall = x === left || x === right;
    const border = end || sideWall;
    const lane = entry(x) && z <= back - 1;
    put(x, 0, z, border ? masonry : lane ? (foundry ? "stone_bricks" : second + "_planks") : foundry ? dark : plank);
    if (!border) {
      if (loft && !(x <= left + 2 && z >= 4 && z <= 7)) put(x, 4, z, lane ? plank : second + "_planks");
      continue;
    }
    const i = end ? x - left : z - front;
    const post = end && sideWall || (library ? i % 3 === 0 : !end && i % (style?.trim === "pillars" ? 3 : 4) === 0);
    for (let y = 1; y < eaves; y++) {
      if (z === front && entry(x) && (y <= 2 || loft && (y === 5 || y === 6))) {
        if (y === 1 || y === 5) put(x, y, z, wood + "_door", { facing: "south" });
        continue;
      }
      const beam = y === 4 && loft || y === eaves - 1 && !home && !shed;
      const lightBand = library ? y >= 2 && y <= 5 : y % 4 === 2 || (style?.windows === "tall" && y % 4 === 3);
      const window = lightBand && (library || (style?.windows === "narrow" ? i % 3 === 2 : i % 4 === 1 || i % 4 === 2));
      const base = y === 1 && (store || foundry || style?.trim === "sills");
      put(x, y, z, post ? library ? "polished_diorite" : frame : beam ? style?.trim === "beams" ? frame : plank :
        window ? "glass_pane" : base ? masonry : loft && y < 4 ? light : fill);
    }
  }
  if (loft) for (let x = left + 1; x <= left + 2; x++) for (let step = 1; step <= 4; step++) {
    for (let y = 1; y < step; y++) put(x, y, step + 3, plank);
    stair(x, step, step + 3, wood, "south");
  }

  // Gable ends carry the roof. A contrasting verge follows its actual
  // slope. The library has a clerestory and the forge has a cross ridge.
  for (let x = left - 1; x <= right + 1; x++) for (let z = front - 1; z <= back + 1; z++) {
    const dx = Math.min(x - left + 1, right + 1 - x);
    const dz = Math.min(z - front + 1, back + 1 - z);
    const rim = dx === 0 || dz === 0;
    const inset = Math.min(dx, dz);
    if (library) {
      if (rim) slab(x, eaves, z, dark, "top");
      else if (inset === 1) put(x, eaves, z, plank);
      else if (inset === 2) {
        put(x, eaves, z, masonry);
        put(x, eaves + 1, z, (x + z) % 3 === 0 ? frame : "glass");
        slab(x, eaves + 2, z, dark);
      } else put(x, eaves + 2, z, inset === 3 ? second + "_planks" : "glass");
      continue;
    }
    const cross = foundry ? Math.max(0, Math.min(4, Math.floor((back - front) / 2)) - Math.abs(z - Math.floor((front + back) / 2))) : 0;
    const slope = roof === "hip" || roof === "stepped" ? inset : dx;
    const rise = roof === "barn" ? Math.min(slope, 2) + Math.floor(Math.max(0, slope - 2) / 2) :
      roof === "stepped" ? Math.ceil(slope / 2) : slope;
    const y = Math.min(peak, eaves + Math.max(rise, cross));
    if (roof === "stepped" && inset > 1 && inset % 2 === 1 && y > eaves + 1) put(x, y - 1, z, masonry);
    const gable = dx === 1 || dz === 1;
    if (!rim && (gable || (dx === dz && slope === inset && roof === "hip"))) {
      for (let h = eaves; h < y; h++) {
        const highWindow = gable && h === eaves + 1 && (x === mid || wide && x === mid - 1 || dx === 1 && cross >= 3);
        put(x, h, z, highWindow ? "glass_pane" : h === eaves ? frame : fill);
      }
    }
    const mat = rim || (store && (z === front + 2 || z === back - 2)) ? edge : tile;
    const alongZ = cross > rise || roof === "hip" && dz < dx;
    if (y === peak || roof === "stepped" || roof === "barn" && slope >= 2 && slope % 2 === 0)
      slab(x, y, z, mat);
    else stair(x, y, z, mat, alongZ ? z < depth / 2 ? "south" : "north" : x < mid ? "east" : "west");
  }

  // A projecting porch leaves both sides of the doorway free. The shed
  // has a striped market awning, the store a railed loading balcony.
  const span = wide ? 3 : 2;
  const low = Math.max(left, mid - span), high = Math.min(right, mid + span);
  const canopy = loft ? 4 : 3;
  for (let x = low; x <= high; x++) {
    const pier = x === low || x === high;
    for (const z of [0, 1]) {
      put(x, 0, z, entry(x) ? "stone_bricks" : pier ? masonry : plank);
      if (z === 0 && style?.porch === false && !loft) continue;
      const stripe = shed && x % 2 === 0 ? second : wood;
      if (loft) put(x, canopy, z, plank);
      else slab(x, canopy, z, stripe, z === 0 ? "bottom" : "top");
      if (pier && z === 0) {
        for (let y = 1; y < canopy; y++) put(x, y, z, y === 1 ? masonry : wood + "_fence");
      }
      if (loft && (z === 0 || pier)) put(x, canopy + 1, z, wood + "_fence");
    }
    if ((x === low + 1 || x === high - 1) && !entry(x)) {
      if (!loft) put(x, canopy, 1, plank);
      put(x, canopy - 1, 1, "lantern", { half: "top" });
    }
  }
  // Stone feet, projecting ribs and planted window boxes break up long walls.
  for (const x of [left - 1, right + 1]) for (let z = front; z <= back; z++) {
    if (silo && x > right && z >= back - 4) continue;
    const rib = z === front || z === back || (z - front) % 4 === 0;
    put(x, 0, z, rib ? masonry : "dirt");
    if (rib) {
      put(x, 1, z, dark);
      if (library || foundry || store) for (let y = 2; y < eaves; y++)
        put(x, y, z, y === 4 ? masonry : library ? "polished_diorite" : frame);
    } else if (!foundry || z % 2 === 0) put(x, 1, z, wood + "_leaves");
  }
  for (const x of [left, right]) {
    put(x, 0, 1, masonry);
    put(x, 1, 1, wood + "_leaves");
  }

  if (foundry || home) {
    const chimneys = foundry ? [left, right] : [right];
    for (const x of chimneys) {
      const cap = foundry ? height - (x === left ? 2 : 1) : Math.min(height - 1, peak + 1);
      const z = back - 1;
      for (let y = 1; y <= cap; y++) put(x, y, z, y === cap ? dark + "_wall" : y === cap - 1 || y === 2 ? "stone_bricks" : masonry);
    }
  }
  if (silo) {
    // Octagonal grain bin beside the store. Solid bands separate the
    // narrow wall cavities so the closed bin has no dark standing space.
    for (let x = right + 1; x < width; x++) for (let z = back - 4; z <= back; z++) {
      const edgeX = x === right + 1 || x === width - 1;
      const edgeZ = z === back - 4 || z === back;
      if (edgeX && edgeZ) continue;
      for (let y = 0; y < height - 2; y++) {
        if (!(edgeX || edgeZ) && y % 2 === 1) continue;
        put(x, y, z, y % 4 === 0 ? masonry : edgeX && z === back - 2 ? frame : second + "_planks");
      }
      if (edgeX || edgeZ) slab(x, height - 2, z, dark);
      else {
        put(x, height - 2, z, dark);
        slab(x, height - 1, z, wood);
      }
    }
  }

  // A dormer interrupts each long slope. Give it a lit gable and deep
  // cheeks so the window looks out past the next course of roof stairs.
  if (home && height >= 8 && right - left >= 6) {
    for (const x of [left, right]) {
      const inward = x === left ? 1 : -1;
      const center = x === left ? front + 4 : front + 3;
      for (let i = -1; i <= 1; i++) {
        const z = center + i;
        for (let j = -1; j <= 2; j++) {
          if (j >= 0) {
            put(x + inward * j, 5, z, i ? frame : j === 0 ? "glass" : plank);
            if (!i) put(x + inward * j, 6, z, j === 0 ? "glass" : plank);
          }
          if (i) stair(x + inward * j, 6, z, j < 0 ? dark : wood, i < 0 ? "south" : "north");
          else slab(x + inward * j, 7, z, dark);
        }
      }
      put(x - inward, 5, center, wood + "_leaves");
    }
  }
  if (shed && height >= 10) {
    // The four sails rotate around a timber hub above the striped awning.
    const hub = mid - 1;
    for (let dx = -2; dx <= 2; dx++) for (let z = 1; z <= 4; z++) {
      const x = hub + dx;
      const edge = Math.abs(dx) === 2;
      for (let y = 4; y <= 7; y++) {
        if (edge || z === 1 || z === 4) put(x, y, z, edge ? frame : y === 7 ? plank : light);
      }
      if (edge) stair(x, 8, z, dark, dx < 0 ? "east" : "west");
      else {
        put(x, 8, z, plank);
        if (dx) stair(x, 9, z, dark, dx < 0 ? "east" : "west");
        else slab(x, 9, z, dark, "top");
      }
    }
    put(hub, 6, 0, plank);
    for (const dx of [-1, 1]) put(hub + dx, 6, 0, frame, { axis: "x" });
    for (const dx of [-1, 1]) for (const dy of [-1, 1]) {
      put(hub + dx, 6 + dy, 0, frame, { axis: "z" });
      put(hub + dx * 2, 6 + dy, 0, "white_wool");
      put(hub + dx * 2, 6 + dy * 2, 0, "white_wool");
      put(hub + dx * 3, 6 + dy * 2, 0, "white_wool");
    }
    for (const x of [hub - 2, hub + 2]) {
      for (let z = 2; z <= 3; z++) put(x, 7, z, "glass_pane");
    }
  }
  if (foundry && height >= 10) {
    // The flues widen at the crown. A row of vents straddles the ridge.
    for (const x of [left, right]) {
      const cap = height - (x === left ? 2 : 1);
      for (const dx of [-1, 0, 1]) for (const dz of [-1, 0, 1]) {
        if (!dx && !dz || dx && dz) continue;
        const z = back - 1 + dz;
        for (let y = cap - 4; y < cap; y++) {
          put(x + dx, y, z, y === cap - 2 ? plank : masonry);
        }
        slab(x + dx, cap, z, dark);
      }
    }
    if (height >= 12) for (let z = front + 2; z <= back - 2; z++) {
      for (let x = mid - 1; x <= mid + 1; x++) {
        put(x, 9, z, masonry);
        put(x, 10, z, z % 2 ? dark : "glass");
        slab(x, 11, z, x === mid ? wood : dark, x === mid ? "top" : "bottom");
      }
    }
  }
  if (library && height >= 10) {
    // An open book above the portico, with a raised spine and two leaves.
    for (let x = mid - 3; x <= mid + 3; x++) {
      const i = Math.abs(x - mid);
      for (const z of [0, 1, 2]) {
        put(x, 7, z, masonry);
        if (i) put(x, 8, z, "polished_diorite");
        if (i === 1) slab(x, 9, z, wood);
        if (i === 2) put(x, 9, z, "polished_diorite");
        if (i === 3) stair(x, 9, z, wood, x < mid ? "west" : "east");
        if (!i) put(x, 8, z, frame, { axis: "z" });
      }
    }
    for (const x of [mid - 3, mid + 3]) {
      put(x, 0, 0, masonry);
      for (let y = 1; y < 7; y++) put(x, y, 0, y === 1 || y === 6 ? masonry : "polished_diorite");
    }
    for (const x of [mid - 2, mid + 2]) put(x, 6, 0, "lantern", { half: "top" });
  }
  if (library && height >= 12 && width >= 13) {
    // Turn the central skylight into a shallow glazed vault.
    for (let x = left + 3; x <= right - 3; x++) for (let z = front + 3; z <= back - 3; z++) {
      const end = z === front + 3 || z === back - 3;
      const border = x === left + 3 || x === right - 3;
      if (border || end) put(x, 10, z, border && end ? frame : "glass");
      else cells.delete(key({ x, y: 9, z }));
      if (border) stair(x, 11, z, dark, x < mid ? "east" : "west");
      else put(x, 11, z, end ? plank : "glass");
    }
  }
  if (loft) {
    // Braced gable, pulley beam and a sheltered landing off the loft.
    for (const x of [low, high]) {
      for (let y = 6; y <= 7; y++) put(x, y, 0, frame);
      for (let z = 0; z < front; z++) put(x, 8, z, frame);
    }
    for (let x = low; x <= high; x++) {
      put(x, 8, 0, frame, { axis: "x" });
      slab(x, 9, 0, dark);
    }
    put(mid, 8, 1, frame);
    put(mid, 7, 0, "lantern", { half: "top" });
    for (let i = 0; i < 3; i++) for (const x of [mid - 3 + i, mid + 2 - i]) {
      for (const y of [5 + i, 7 - i]) put(x, y, back, second + "_planks");
    }
  }
  // Flower boxes meet the ground. Keep the threshold clear, including
  // the approach to both leaves of a double door.
  for (const x of [left, right]) {
    if (x < low || x > high) {
      put(x, 1, 1, "dirt");
      put(x, 2, 1, x === left ? "poppy" : "dandelion");
      if (!library) put(x, 1, 0, wood + "_trapdoor", { facing: "north", half: "bottom", open: true });
    }
    for (const z of [front, back]) {
      const edgeX = x === left ? x - 1 : x + 1;
      if (x === right && z === back && silo) continue;
      if (!library && !foundry && !store) put(edgeX, 2, z, "torch");
      if (z === back) {
        put(x, 0, z + 1, masonry);
        put(x, 1, z + 1, masonry);
        put(x, 2, z + 1, wood + "_fence");
        put(x, 3, z + 1, "torch");
      }
    }
  }

  for (let x = left + 1; x < right; x++) {
    if (silo && x === right - 1) continue;
    put(x, 0, back + 1, "dirt");
    if (x === mid && !foundry) put(x, 1, back + 1, "poppy");
    else put(x, 1, back + 1, wood + "_leaves");
    if (foundry && x % 3 === 0) put(x, 2, back + 1, wood + "_leaves");
  }

  const top = Math.max(...[...cells.keys()].map(k => cellOf(k).y));
  return edited<Design>({
    name: style?.name.trim().slice(0, 60) || kind.name, type: kind.name, width, depth, height: top + 1,
    description: kind.name + (loft ? " with a loading balcony and a storage loft" + (silo ? " beside a silo." : ".") :
      library ? " with a glazed roof over the reading aisle." : foundry ? " with twin chimneys and a covered entry." :
      shed ? " with a striped awning" + (height >= 10 ? " under a windmill." : ".") : " with a covered entry and a " + roof + " roof."),
    palette: { structure: frame, fill, roof: tile === dark ? dark : tile + "_planks", accent: edge === dark ? dark : plank },
    key: [], layers: Array.from({ length: top + 1 }, () => Array(depth).fill(".".repeat(width))),
    rooms: [{ name: kind.name, use: kind.job, floor: 1, where: "ground floor" },
      ...(loft ? [{ name: "Loft", use: "Dry storage", floor: 5, where: "above the store" }] : [])],
  }, width, cells);
}
