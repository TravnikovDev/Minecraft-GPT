// Lay out banks of equipment relative to the entrance. Each bank owns
// a working aisle. A second bank can share that aisle but never fill it.
import { cellOf, readDesign, stairsKeptClear, walkable, type Design, type Furnishing } from "./design";
import { edited } from "./furnish";
import { interior, outsideAt } from "./inspection";
import { hasBeds } from "./kinds";
import { at, DIRS, key, kindOf, opposite, type Dir, type P3, type Piece } from "./pieces";
import { readingRoom } from "./readingRoom";

const right: Record<Dir, Dir> = { north: "east", east: "south", south: "west", west: "north" };
const solid = (p?: Piece) => p && ["pillar", "cube"].includes(kindOf(p.block)!);

export function outfit(design: Design, id: string, known: (block: string) => boolean, simple = false): Furnishing {
  const { house } = readDesign(design, known);
  const route = interior(house);
  const inside = route?.inside ?? walkable(house).inside;
  const entry = route && house.cells.get(key(route.door))?.facing || "south";
  const rear = opposite(entry), side = right[entry], other = opposite(side);
  const keep = stairsKeptClear(house);
  const things = new Map<string, Piece>();
  const books = id === "library" && readingRoom(house);
  if (books) {
    for (const k of books.clear) keep.add(k);
    for (const p of books.shelves) things.set(key(p), { block: "bookshelf" });
  }
  for (const [k, piece] of house.cells) {
    if (kindOf(piece.block) !== "door" && piece.block !== "ladder") continue;
    for (const d of DIRS) keep.add(key(at(cellOf(k), d)));
  }
  // A roof over a balcony does not make it a storage room. Repeat the
  // outside check at each upper floor before choosing furniture sites.
  const outside = new Set(route?.outside);
  const sites = [...inside].map(cellOf);
  const levels = new Set(sites.filter(p => p.y > 1 && solid(house.cells.get(key(at(p, "down"))))).map(p => p.y));
  for (const y of levels) for (const k of outsideAt(house, y)) outside.add(k);
  const floor = sites.filter(p => !outside.has(key(p)) && !house.cells.has(key(p)) &&
    !house.cells.has(key(at(p, "up"))) && solid(house.cells.get(key(at(p, "down")))));
  const bases = new Set(floor.map(key));
  const free = (p: P3) => bases.has(key(p)) && !keep.has(key(p)) && !things.has(key(p));
  const occupied = new Set<string>();
  const open = (p: P3) => inside.has(key(p)) && !things.has(key(p)) && !occupied.has(key(p));
  const wall = (p: P3, face: Dir) => house.cells.get(key(at(p, opposite(face))));
  const options = floor.flatMap(p => DIRS.filter(face => {
    const b = wall(p, face);
    return solid(b) || b && kindOf(b.block) === "pane";
  }).map(face => ({ p, face })));
  const wood = design.key.find(s => s.block.endsWith("_door"))?.block.replace(/_door$/, "") ?? "oak";
  const bench = wood + "_stairs";
  const top = wood + "_slab";
  const store = id === "storehouse";
  const farm = id === "farm_building";
  const forge = id === "smelting_house";

  function set(p: P3, block: string, face: Dir) {
    if (!known(block)) return;
    things.set(key(p), { block, facing: face, ...(block === bench ? { half: "bottom" } : block === top ? { half: "top" } : {}) });
    keep.add(key(at(p, face)));
  }

  // Prefer an unbroken run on the requested wall. Split around windows,
  // landings and doors when a custom room has fewer usable bays.
  function bank(face: Dir, blocks: string[], level = 1, together = false) {
    if (!blocks.every(known)) return;
    const bed = blocks[0] === "white_bed";
    const length = bed ? 2 : blocks.length;
    const choices = options.filter(o => o.p.y === level)
      .sort((a, b) => Number(b.face === face) - Number(a.face === face));
    for (let len = length; len >= (together || bed ? length : 1); len--) for (const o of choices) {
      const run: P3[] = [];
      let p = o.p;
      while (run.length < len && free(p) && open(at(p, o.face)) && wall(p, o.face)) {
        run.push(p);
        p = at(p, right[o.face]);
      }
      if (run.length < len) continue;
      if (bed) {
        set(o.p, "white_bed", right[o.face]);
        keep.add(key(at(o.p, o.face)));
        occupied.add(key(run[1]!));
        keep.add(key(at(run[1]!, o.face)));
        return;
      }
      run.forEach((q, i) => {
        const block = blocks[i]!;
        set(q, block, o.face);
        if (block === bench) things.get(key(q))!.facing = i === 0 ? opposite(right[o.face]) : right[o.face];
      });
      if (len < blocks.length) bank(face, blocks.slice(len), level);
      return;
    }
  }
  if (hasBeds(id)) {
    bank(side, ["white_bed"]);
    bank(other, ["furnace", "furnace", "crafting_table"]);
  } else {
    switch (id) {
      case "smelting_house": bank(rear, ["furnace", "furnace", "blast_furnace", "furnace", "furnace"]); break;
      case "workshop": bank(rear, ["blast_furnace", "blast_furnace", "blast_furnace", "stonecutter", "loom"]); break;
      case "smithy": bank(rear, ["blast_furnace", "smithing_table", "grindstone", "anvil"]); break;
      case "farm_building": bank(rear, ["composter", "composter", "hay_block", "smoker"]); break;
      case "library": bank(rear, ["lectern", "cartography_table"]); break;
      case "storehouse": bank(rear, ["cartography_table", "barrel"]); break;
      case "fishing_house": bank(rear, ["smoker", "barrel"]); break;
      case "potion_house": bank(rear, ["brewing_stand", "cauldron"]); break;
      case "mine_entrance": bank(rear, ["furnace"]); break;
    }
    bank(other, ["crafting_table", "barrel"]);
  }
  bank(hasBeds(id) ? rear : side, ["chest", "chest", "barrel"]);
  if (!simple && !books && !hasBeds(id)) bank(entry, ["chest", "chest"]);
  if (store) {
    for (const y of levels) {
      bank(rear, ["chest", "chest", "barrel", "chest", "chest"], y);
      bank(other, ["hay_block", "barrel", "hay_block"], y);
    }
    bank(side, ["chest", "chest"]);
  }

  // Islands need a full circuit of walking space. Never put one in the
  // direct path through a door or in the future enchanting area.
  function island(face: Dir, blocks: string[], upper = false) {
    if (!route) return;
    const across = (p: P3) => entry === "south" || entry === "north" ? p.x : p.z;
    const distance = (p: P3) => Math.abs(p.x - (house.width - 1) / 2) + Math.abs(p.z - (house.depth - 1) / 2);
    const starts = floor.filter(p => (p.y > 1) === upper && Math.abs(across(p) - across(route.door)) >= 2);
    for (let p of starts.sort((a,b) => distance(a) - distance(b))) {
      const run = [];
      for (const block of blocks) {
        if (!free(p) || !DIRS.every(d => bases.has(key(at(p, d))) && open(at(p, d)))) break;
        run.push({ p, block });
        p = at(p, entry);
      }
      if (run.length !== blocks.length) continue;
      for (const { p, block } of run) {
        set(p, block, face);
        for (const d of DIRS) keep.add(key(at(p, d)));
      }
      return;
    }
  }
  if (!simple) {
    if (forge || id === "workshop") island(side, ["stonecutter", "smithing_table", "barrel"]);
    if (farm) island(other, ["hay_block", "barrel"]);
    if (store) {
      island(side, ["barrel", top, top]);
      island(side, ["hay_block", "hay_block", "barrel"], true);
    }
    if (books || hasBeds(id)) {
      bank(other, [bench, top, bench], 1, true);
      if (books) bank(side, [bench, top, bench], 1, true);
      bank(entry, ["chest", "chest"], 1, true);
    }
    if (!store && !books) for (const y of levels) {
      bank(rear, ["chest", "chest"], y, true);
      bank(side, [bench, top, bench], y, true);
    }
    if (farm) bank(side, ["hay_block", "hay_block"], 1, true);
    if (hasBeds(id) && route) {
      let p = route.door;
      for (let i = 0; i < 4; i++) {
        p = at(p, entry);
        if (!open(p) || !bases.has(key(p))) break;
        if (i > 0 && free(p)) things.set(key(p), { block: "white_carpet" });
      }
    }
    for (const [k, piece] of [...things]) {
      const p = cellOf(k), above = at(p, "up");
      if (keep.has(key(above)) || house.cells.has(key(above)) || things.has(key(above))) continue;
      if (piece.block === "hay_block" || piece.block === "barrel" && store && p.y > 1) things.set(key(above), piece);
    }
  }

  // Spread sconces around each floor, including over worktops but never
  // over chest lids. Glass panes cannot support a wall torch.
  const lamps: P3[] = [];
  for (const p of floor) {
    const q = at(p, "up");
    if (things.get(key(p))?.block === "chest" || things.has(key(q)) || keep.has(key(q))) continue;
    const face = DIRS.find(d => solid(wall(q, d)) && !wall(q, d)!.block.includes("glass"));
    if (!face || lamps.some(l => l.y === q.y && Math.abs(l.x - q.x) + Math.abs(l.z - q.z) < 5)) continue;
    lamps.push(q);
    things.set(key(q), { block: "wall_torch", facing: face });
  }
  return edited<Furnishing>({
    description: "Indoor storage and work areas with lit aisles.",
    key: [], layers: design.layers.map(rows => rows.map(() => ".".repeat(house.width))),
  }, house.width, things);
}
