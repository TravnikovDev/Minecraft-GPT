// Adjust new drawings once, before saving them. Repairs read the saved cells unchanged.
import { cellOf, charsOf, readDesign, readFurnishing, stairsKeptClear, walkable, type Design, type Furnishing, type House } from "./design";
import { readingRoom } from "./readingRoom";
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
    let symbol = symbols.find((s) => s.block === piece.block && s.facing === facing && s.half === (piece.half ?? null) && s.axis === (piece.axis ?? null))?.symbol;
    if (!symbol) {
      symbol = [..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789=+*%&@?!<>~^"].find((c) => !symbols.some((s) => s.symbol === c));
      if (!symbol) return drawing;
      symbols.push({ symbol, block: piece.block, facing, half: piece.half ?? null, axis: piece.axis ?? null });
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

const neighbours = (p: P3): string[] => DIRS.map((d) => key(at(p, d)));

// Separate rooms at their doors, and floors at changes of level.
function area(start: string, open: Set<string>): Set<string> {
  const room = new Set<string>([start]);
  for (const k of room) for (const n of neighbours(cellOf(k))) if (open.has(n)) room.add(n);
  return room;
}

function arrange(house: House, things: Map<string, Piece>, whole: boolean, reserved?: Set<string>, workshop = false): Changes {
  const changes: Changes = new Map();
  const cells = new Map([...house.cells, ...things]);
  const clear = whole ? new Set<string>() : stairsKeptClear(house);
  if (reserved) for (const k of reserved) clear.add(k);
  const storage = [...things].filter(([k, p]) => {
    if (p.block !== "chest" && p.block !== "barrel") return false;
    const above = cells.get(key(at(cellOf(k), "up")));
    return !above || solid(above);
  });
  for (const [k] of storage) cells.delete(k);
  const { inside } = walkable({ ...house, cells });
  const open = new Set([...inside].filter((k) => {
    const p = cellOf(k);
    return !["door", "ladder", "gate"].includes(kindOf(cells.get(k)?.block ?? "") ?? "") && solid(house.cells.get(key(at(p, "down"))));
  }));
  for (const [k, piece] of storage) if (!open.has(k)) cells.set(k, piece);
  const aisles = new Set<string>();
  for (const [k, piece] of cells) {
    const p = cellOf(k);
    const kind = kindOf(piece.block);
    if (kind === "door" || kind === "ladder" || kind === "gate") for (const n of neighbours(p)) clear.add(n);
    if (["table", "furnace", "bed", "chest", "barrel"].includes(kind!)) {
      const front = piece.facing && key(at(p, piece.facing));
      const free = neighbours(p).filter((n) => open.has(n));
      const access = front && open.has(front) && !things.has(front) ? front :
        free.find((n) => !things.has(n)) ?? free[0];
      if (access) aisles.add(access);
    }
    if (kind === "wall_torch" && kindOf(cells.get(key(at(p, "down")))?.block ?? "") === "fence" && things.has(k)) {
      changes.set(k, { block: "torch" });
    }
  }

  const remaining = new Set(open);
  while (remaining.size) {
    const room = area(remaining.values().next().value!, remaining);
    for (const k of room) remaining.delete(k);
    const units = storage.filter(([k]) => room.has(k));
    const placedHere: string[] = [];
    for (const [k] of units) changes.set(k, null);
    // Keep a pair on the same wall, with barrels at its ends. A placement
    // may use a corner but must leave the rest of the room connected.
    for (const [old, piece] of units.sort((a, b) => b[1].block.localeCompare(a[1].block))) {
      const options: Array<{ k: string; front: string; facing: Dir; score: number }> = [];
      for (const k of room) {
        const p = cellOf(k);
        if (clear.has(k) || aisles.has(k) || cells.has(k) || cells.has(key(at(p, "up")))) continue;
        const adjacent = neighbours(p);
        const beside = adjacent.map((n) => cells.get(n)).filter((s) => s?.block === "barrel" || s?.block === "chest");
        const chests = adjacent.filter((n) => cells.get(n)?.block === "chest");
        if (piece.block === "chest" && (chests.length > 1 || chests.some((n) => neighbours(cellOf(n)).some((t) => cells.get(t)?.block === "chest")))) continue;
        for (const facing of DIRS) {
          const front = key(at(p, facing));
          if (!room.has(front)) continue;
          const back = cells.get(key(at(p, opposite(facing))));
          if (piece.block === "chest") {
            if (chests.some((n) => cells.get(n)!.facing !== facing || n === key(at(p, opposite(facing))))) continue;
          }
          const wall = solid(back) ? 12 : back && glass(back.block) ? 6 : 0;
          const aligned = beside.some((s) => s?.facing === facing);
          const score = wall + (aligned ? 8 : 0) + (k === old ? 5 : 0) + Number(piece.facing === facing);
          options.push({ k, front, facing, score });
        }
      }
      for (const { k, front, facing } of options.sort((a, b) => b.score - a.score)) {
        room.delete(k);
        if (area(front, room).size !== room.size) {
          room.add(k);
          continue;
        }
        const placed = { ...piece, facing };
        aisles.add(front);
        placedHere.push(k);
        cells.set(k, placed);
        changes.set(k, placed);
        break;
      }
    }
    // A cramped room may have no better arrangement with the same capacity.
    if (placedHere.length < units.length) {
      for (const k of placedHere) {
        room.add(k);
        cells.delete(k);
        changes.delete(k);
      }
      for (const [k] of units) room.delete(k);
      for (const [k, piece] of units) {
        const p = cellOf(k);
        const facing = [piece.facing, ...DIRS].find((d) => d && room.has(key(at(p, d))));
        const kept = facing ? { ...piece, facing } : piece;
        cells.set(k, kept);
        changes.set(k, kept);
      }
    }
    // A cabinet can be two high on a barrel. Leave the chest lids free.
    for (const k of placedHere.length === units.length ? placedHere : units.map(([k]) => k)) {
      const piece = cells.get(k)!;
      const p = cellOf(k);
      if (piece.facing && room.has(key(at(p, piece.facing))) && (piece.block !== "chest" || !cells.has(key(at(p, "up"))))) continue;
      for (const [base, b] of cells) {
        if (b.block !== "barrel" || !b.facing || base === k) continue;
        const foot = cellOf(base);
        const top = at(foot, "up");
        if (!room.has(key(at(foot, b.facing))) || clear.has(key(top)) || cells.has(key(top)) || cells.has(key(at(top, "up")))) continue;
        const behind = cells.get(key(at(top, opposite(b.facing))));
        if (behind && glass(behind.block)) continue;
        if (neighbours(top).some((n) => cells.get(n)?.block === "chest")) continue;
        const cabinet = { ...piece, facing: b.facing };
        cells.delete(k);
        changes.set(k, null);
        cells.set(key(top), cabinet);
        changes.set(key(top), cabinet);
        room.add(k);
        break;
      }
    }
    if (workshop) {
      // Fill gaps in the workshop plan only along a wall, keeping access to the whole room.
      let missing = 3 - [...cells.values()].filter(piece => piece.block === "blast_furnace").length;
      for (const k of [...room]) {
        if (missing <= 0) break;
        const p = cellOf(k);
        if (p.y !== 1 || clear.has(k) || aisles.has(k) || cells.has(k) || cells.has(key(at(p, "up")))) continue;
        const facing = DIRS.find(d => solid(house.cells.get(key(at(p, opposite(d))))) && room.has(key(at(p, d))));
        if (!facing) continue;
        const front = key(at(p, facing));
        room.delete(k);
        if (area(front, room).size !== room.size) {
          room.add(k);
          continue;
        }
        const oven = { block: "blast_furnace", facing };
        cells.set(k, oven);
        changes.set(k, oven);
        aisles.add(front);
        missing--;
      }
    }
    lightRoom(room, cells, changes, clear);
  }
  return changes;
}

// Work along the open floor so light in the next room doesn't count through a wall.
function lightRoom(room: Set<string>, cells: Map<string, Piece>, changes: Changes, clear: Set<string>): void {
  const dark = new Set(room);
  const light = (start: string): void => {
    const queue = [start];
    const seen = new Set(queue);
    dark.delete(start);
    for (let step = 0, end = 1, i = 0; step < 6; step++, end = queue.length)
      for (; i < end; i++) for (const n of neighbours(cellOf(queue[i]!))) if (room.has(n) && !seen.has(n)) {
        seen.add(n);
        dark.delete(n);
        queue.push(n);
      }
  };
  for (const k of room) {
    let p = cellOf(k);
    for (let i = 0; i < 4; i++, p = at(p, "up")) {
      const piece = cells.get(key(p));
      if (!piece) continue;
      if (/^(wall_torch|torch|lantern)$/.test(piece.block)) light(k);
      if (solid(piece)) break;
    }
  }
  for (const k of room) {
    if (!dark.has(k)) continue;
    const p = at(cellOf(k), "up");
    if (clear.has(key(p)) || cells.has(key(p)) || cells.has(k)) continue;
    const wall = DIRS.find((d) => solid(cells.get(key(at(p, d)))));
    if (!wall) continue;
    changes.set(key(p), { block: "wall_torch", facing: opposite(wall) });
    light(k);
  }
}

export function furnish(design: Design, plan: Furnishing & { whole?: boolean }, known: (block: string) => boolean, library = false, workshop = false): Furnishing {
  const { house } = readDesign(design, known);
  const { cells } = readFurnishing(plan, house, known, plan.whole);
  const room = library && readingRoom(house);
  if (!room) return edited(plan, house.width, arrange(house, cells, !!plan.whole, undefined, workshop));
  const changes: Changes = new Map();
  const displaced: Piece[] = [];
  for (const p of room.shelves) room.clear.add(key(p));
  for (const [k, piece] of cells) {
    if (room.clear.has(k) || piece.block === "bookshelf" || piece.block === "enchanting_table") {
      if (["chest", "barrel", "lectern", "crafting_table"].includes(piece.block)) displaced.push(piece);
      cells.delete(k);
      changes.set(k, null);
    }
  }
  for (const p of room.shelves) {
    const shelf = { block: "bookshelf" };
    cells.set(key(p), shelf);
    changes.set(key(p), shelf);
  }
  if (displaced.length) {
    const { inside } = walkable(house);
    for (const k of inside) {
      if (!displaced.length) break;
      const p = cellOf(k);
      const above = key(at(p, "up"));
      if (p.y !== 1 || room.clear.has(k) || cells.has(k) || cells.has(above) || house.cells.has(k) || house.cells.has(above)) continue;
      const facing = DIRS.find(d => room.clear.has(key(at(p, d))) && !cells.has(key(at(p, d))));
      if (!facing) continue;
      const piece = { ...displaced.shift()!, facing };
      cells.set(k, piece);
      changes.set(k, piece);
    }
  }
  for (const [k, piece] of arrange(house, cells, !!plan.whole, room.clear)) changes.set(k, piece);
  return edited(plan, house.width, changes);
}
