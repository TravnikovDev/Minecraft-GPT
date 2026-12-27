// Adjust new drawings once, before saving them. Repairs read the saved cells unchanged.
import { cellOf, charsOf, readDesign, walkable, type Design, type Furnishing } from "./design";
import { at, DIRS, key, kindOf, opposite, type Dir, type P3, type Piece } from "./pieces";

type Drawing = Pick<Furnishing, "key" | "layers">;
type Changes = Map<string, Piece | null>;

// Use the same row widths and symbols as readDesign, including short rows.
export function edited<T extends Drawing>(drawing: T, width: number, changes: Changes): T {
  if (!changes.size) return drawing;
  const symbols = [...drawing.key];
  const layers = drawing.layers.map((rows) => rows.map((row) => charsOf(row, width)));
  for (const [k, piece] of changes) {
    const { x, y, z } = cellOf(k);
    const rows = layers[y] ??= [];
    const row = rows[z] ??= [];
    while (row.length <= x) row.push(".");
    if (!piece) {
      row[x] = ".";
      continue;
    }
    const facing = piece.facing ?? null;
    let symbol = symbols.find((s) => s.block === piece.block && s.facing === facing && s.half === (piece.open ? "open" : piece.half ?? null) && s.axis === (piece.axis ?? null))?.symbol;
    if (!symbol) {
      symbol = [..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789=+*%&@?!<>~^"].find((c) => !symbols.some((s) => s.symbol === c));
      if (!symbol) return drawing;
      symbols.push({ symbol, block: piece.block, facing, half: piece.open ? "open" : piece.half ?? null, axis: piece.axis ?? null });
    }
    row[x] = symbol;
  }
  return { ...drawing, key: symbols, layers: Array.from(layers, (rows) => Array.from(rows ?? [], (row) => row?.join("") ?? "")) };
}

const glass = (block: string): boolean => /glass(_pane)?$/.test(block);
const solid = (piece?: Piece): boolean => !!piece && !glass(piece.block) && ["cube", "pillar"].includes(kindOf(piece.block)!);

export function postLights(design: Design, known: (block: string) => boolean): Design {
  const { house } = readDesign(design, known);
  const changes: Changes = new Map();
  for (const [k, piece] of house.cells) {
    if (piece.block === "wall_torch" && house.cells.get(key(at(cellOf(k), "down")))?.block.endsWith("_fence")) {
      changes.set(k, { block: "torch" });
    }
  }
  return edited(design, house.width, changes);
}

// Extend an eye-level window up or sideways into plain wall fill.
// Keep the sill, lintel, posts and roof. Only the wall fill can change.
export function homeWindows(design: Design, known: (block: string) => boolean): Design {
  const fill = design.palette?.fill;
  if (!fill || fill === design.palette?.roof || fill === design.palette?.structure || kindOf(fill) !== "cube" || glass(fill)) return design;
  const { house } = readDesign(design, known);
  const { inside } = walkable(house);
  const get = (p: P3): Piece | undefined => house.cells.get(key(p));
  const changes: Changes = new Map();
  for (const k of inside) {
    const feet = cellOf(k);
    for (const dir of DIRS) {
      const eye = at(at(feet, "up"), dir);
      const high = at(eye, "up");
      const low = at(eye, "down");
      const window = get(eye);
      if (!window || !(glass(window.block) || kindOf(window.block) === "fence")) continue;
      if (!solid(get(low)) || get(at(eye, dir)) || inside.has(key(at(low, dir)))) continue;
      const across: Dir[] = dir === "east" || dir === "west" ? ["north", "south"] : ["east", "west"];
      for (const to of [high, ...across.map((d) => at(eye, d))]) {
        if (get(to)?.block !== fill || get(at(to, dir)) || get(at(to, opposite(dir)))) continue;
        if (!solid(get(at(to, "up"))) || (to !== high && !solid(get(at(to, "down"))))) continue;
        if (!across.every((d) => {
          const side = at(to, d);
          return key(side) === key(eye) || (solid(get(side)) && !changes.has(key(side)));
        })) continue;
        changes.set(key(to), window);
        break;
      }
    }
  }
  return edited(design, design.width, changes);
}
