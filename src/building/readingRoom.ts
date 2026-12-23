// Aisles run in from the door, even when the drawing has been rotated.
import { walkable, type House } from "./design";
import { at, DIRS, key, kindOf, OFFSET, type P3 } from "./pieces";

type Way = readonly [number, number];

function offset(t: P3, way: Way, side: number, depth: number): P3 {
  const [x, z] = way;
  return { x: t.x + (side * z - depth * x) / 2, y: t.y, z: t.z - (side * x + depth * z) / 2 };
}

const twoHigh = (feet: P3[]): P3[] => [...feet, ...feet.map(p => at(p, "up"))];

export function shelfRows(t: P3, way: Way): P3[] {
  return twoHigh([-2, 2].flatMap(side => [-2, -1, 0, 1].map(depth => offset(t, way, side, depth))));
}

export function readingRoom(house: House) {
  const { inside, doors } = walkable(house);
  const available = (p: P3) => inside.has(key(p)) && !house.cells.has(key(p)) && !house.cells.has(key(at(p, "up"))) &&
    ["cube", "pillar"].includes(kindOf(house.cells.get(key(at(p, "down")))?.block ?? "") ?? "");
  // Leave a passage across both ends and the back wall for the writing desk.
  for (let depth = 6; depth >= 4; depth--) for (const door of doors) for (const dir of DIRS) {
    const way: Way = [-2 * OFFSET[dir].x, -2 * OFFSET[dir].z];
    const t = offset(door, way, 0, depth);
    const floor: P3[] = [];
    for (let d = 1; d <= depth + 2; d++) {
      const width = d === 1 || d < depth - 3 ? 1 : 2;
      for (let side = -width; side <= width; side++) floor.push(offset(door, way, side, d));
    }
    if (!floor.every(available)) continue;
    const shelves = shelfRows(t, way);
    const cases = [-3, -2, 2, 3].map(side => offset(door, way, side, 1));
    if (depth >= 5 && cases.every(available)) shelves.push(...twoHigh(cases));
    // Keep a passage on the outside of each row where the hall is wide enough.
    for (const side of [-3, 3]) {
      const aisle = [-3, -2, -1, 0, 1, 2].map(d => offset(t, way, side, d));
      if (aisle.every(available)) floor.push(...aisle);
    }
    return { t, way, shelves, clear: new Set(twoHigh(floor).map(key)) };
  }
  return null;
}
