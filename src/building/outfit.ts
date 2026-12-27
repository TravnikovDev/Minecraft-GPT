// Reserve the route first. Furniture goes against an inside wall, with
// a clear cell facing it, and never in an entrance or the library aisle.
import { cellOf, readDesign, stairsKeptClear, walkable, type Design, type Furnishing } from "./design";
import { edited, furnish } from "./furnish";
import { interior, reservedForBooks } from "./inspection";
import { hasBeds } from "./kinds";
import { at, DIRS, key, kindOf, opposite, type Dir, type P3, type Piece } from "./pieces";

function equipment(id: string): string[] {
  if (hasBeds(id)) return ["white_bed", "furnace", "furnace"];
  switch (id) {
    case "smelting_house": return ["furnace", "furnace", "blast_furnace", "furnace", "furnace"];
    case "workshop": return ["blast_furnace", "blast_furnace", "blast_furnace", "stonecutter", "loom"];
    case "smithy": return ["blast_furnace", "smithing_table", "grindstone", "anvil"];
    case "farm_building": return ["composter", "composter", "smoker", "hay_block"];
    case "library": return ["lectern"];
    case "storehouse": return ["cartography_table"];
    case "fishing_house": return ["smoker", "barrel"];
    case "potion_house": return ["brewing_stand", "cauldron"];
    case "mine_entrance": return ["furnace"];
    default: return [];
  }
}

export function outfit(design: Design, id: string, known: (block: string) => boolean): Furnishing {
  const { house } = readDesign(design, known);
  const route = interior(house);
  const inside = route?.inside ?? walkable(house).inside;
  const reserved = id === "library" ? reservedForBooks(house) : new Set<string>();
  const keep = stairsKeptClear(house);
  const things = new Map<string, Piece>();
  const options: { p: P3; facing: Dir; front: string }[] = [];
  for (const [k, piece] of house.cells) {
    if (kindOf(piece.block) !== "door" && piece.block !== "ladder") continue;
    for (const d of DIRS) keep.add(key(at(cellOf(k), d)));
  }
  for (const k of inside) {
    const p = cellOf(k);
    if (house.cells.has(k) || house.cells.has(key(at(p, "up"))) || reserved.has(k) || keep.has(k)) continue;
    const floor = house.cells.get(key(at(p, "down")));
    if (!floor || !["pillar", "cube"].includes(kindOf(floor.block)!)) continue;
    for (const facing of DIRS) {
      const front = key(at(p, facing));
      const back = house.cells.get(key(at(p, opposite(facing))));
      if (inside.has(front) && back && ["cube", "pillar", "pane"].includes(kindOf(back.block)!)) options.push({ p, facing, front });
    }
  }
  const entry = route && house.cells.get(key(route.door))?.facing;
  const rear = entry && opposite(entry);
  options.sort((a, b) => a.p.y - b.p.y || Number(b.facing === rear) - Number(a.facing === rear)
    || DIRS.indexOf(a.facing) - DIRS.indexOf(b.facing) || a.p.z - b.p.z || a.p.x - b.p.x);
  function place(block: string, upper = false) {
    if (!known(block)) return;
    for (const { p, facing, front } of options) {
      if ((p.y > 1) !== upper || keep.has(key(p)) || things.has(key(p)) || things.has(front)) continue;
      let direction = facing;
      if (kindOf(block) === "bed") {
        const along = DIRS.find(d => {
          const q = at(p, d);
          return d !== facing && inside.has(key(q)) && !house.cells.has(key(q)) && !things.has(key(q)) &&
            !keep.has(key(q)) && !reserved.has(key(q)) && inside.has(key(at(q, facing)));
        });
        if (!along) continue;
        direction = along;
        const head = at(p, along);
        keep.add(key(head));
        keep.add(key(at(head, facing)));
      }
      things.set(key(p), { block, facing: direction });
      keep.add(front);
      return;
    }
  }
  for (const b of [...equipment(id), "crafting_table", "chest", "chest", "barrel", "chest", "chest"]) place(b);
  if (id === "storehouse") for (let i = 0; i < 2; i++) for (const b of ["chest", "chest", "barrel"]) place(b, true);
  const plan = edited<Furnishing>({
    description: "Workstations and storage along the walls with a clear way in.",
    key: [], layers: design.layers.map(rows => rows.map(() => ".".repeat(house.width))),
  }, house.width, things);
  return furnish(design, plan, known, id === "library", id === "workshop");
}
