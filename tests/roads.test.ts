// Roads on wavy land: graded like real roads (skills/roadGrade). Paved at the
// height of the ground under each of its cells, a road's lanes stood at
// different heights side by side and ran into steps a few blocks high.
import { expect, test } from "bun:test";
const ROOT = `${import.meta.dir}/..`;
const { planRoad, gradeAlong, roadLanes, MAX_CUT, MAX_FILL } = await import(`${ROOT}/src/skills/roadGrade.ts`);

type XZ = { x: number; z: number };

/** Wavy land: hills of a few blocks, a terrace 4 high and one 3 high across the way, and a house in the middle. */
const wavy = (x: number, z: number): number => {
  let y = 64 + Math.round(3 * Math.sin(x / 6) + 2 * Math.cos(z / 5) + 1.5 * Math.sin((x + z) / 4));
  if (x >= 30) y += 4; // a terrace 4 blocks high
  if (z >= 20) y -= 3; // and a drop 3 blocks down
  return y;
};
const house = (x: number, z: number): boolean => x >= 14 && x <= 20 && z >= 6 && z <= 14;
const land = { top: (x: number, z: number) => (x < -10 || z < -10 || x > 60 || z > 50 ? null : wavy(x, z)), cost: (x: number, z: number) => (house(x, z) ? Infinity : 1) };

/** What the road built over the land looks like: the height of every cell it covers (two heights for one cell is an error). */
function built(cells: XZ[], heights: number[], width: number): Map<string, number> {
  const surface = new Map<string, number>();
  cells.forEach((_, i) => {
    for (const l of roadLanes(cells, i, width)) {
      const k = `${l.x},${l.z}`;
      if (surface.has(k) && surface.get(k) !== heights[i]) throw new Error(`cell ${k} at two heights: ${surface.get(k)} and ${heights[i]}`);
      surface.set(k, heights[i]!);
    }
  });
  return surface;
}

/** The checks every road must pass: steps of a block at most along it, level across it; a planned one (`bounded`) also within the earth it may move and off the house. */
function checkRoad(cells: XZ[], heights: number[], width: number, bounded = true): void {
  for (let i = 1; i < cells.length; i++) {
    expect(Math.abs(cells[i]!.x - cells[i - 1]!.x) + Math.abs(cells[i]!.z - cells[i - 1]!.z)).toBe(1);
    expect(Math.abs(heights[i]! - heights[i - 1]!)).toBeLessThanOrEqual(1);
  }
  const surface = built(cells, heights, width);
  for (const [k, h] of surface) {
    const [x, z] = k.split(",").map(Number) as [number, number];
    if (bounded) {
      expect(house(x, z)).toBe(false);
      expect(h - wavy(x, z)).toBeLessThanOrEqual(MAX_FILL);
      expect(wavy(x, z) - h).toBeLessThanOrEqual(MAX_CUT);
    }
  }
  // Walking along it: every lane cell next to one along the way is at most a block off
  for (const [k, h] of surface) {
    const [x, z] = k.split(",").map(Number) as [number, number];
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const n = surface.get(`${x + dx},${z + dz}`);
      if (n !== undefined) expect(Math.abs(n - h)).toBeLessThanOrEqual(1);
    }
  }
}

test("a main road over wavy land with a 4-block terrace and a 3-block drop is graded", async () => {
  const end = { x: 45, z: 35 };
  const road = await planRoad(land, { x: 0, z: 0 }, (p: XZ) => p.x === end.x && p.z === end.z, end, 3);
  expect(road).not.toBeNull();
  checkRoad(road!.cells, road!.heights, 3);
  // It gets there at the land's height (where a road or a door meets it)
  expect(Math.abs(road!.heights.at(-1)! - wavy(end.x, end.z))).toBeLessThanOrEqual(1);
  expect(road!.heights[0]).toBe(wavy(0, 0));
});

test("a side road 2 wide over the same land", async () => {
  const end = { x: 50, z: 5 };
  const road = await planRoad(land, { x: 2, z: 40 }, (p: XZ) => p.x === end.x && p.z === end.z, end, 2);
  expect(road).not.toBeNull();
  checkRoad(road!.cells, road!.heights, 2);
});

test("a cliff too high to grade in the way: the road goes round or there is none, never over it", async () => {
  const cliff = { top: (x: number, z: number) => (x < -5 || x > 40 || z < -20 || z > 20 ? null : x >= 20 && z < 15 ? 80 : 64), cost: () => 1 };
  const road = await planRoad(cliff, { x: 0, z: 0 }, (p: XZ) => p.x === 30 && p.z === 0, { x: 30, z: 0 }, 3);
  // The 16-block cliff has open land round it at z >= 15: the way goes round there... and still can't
  // climb 16 blocks in grade within the map, so there is none, rather than a road up the cliff
  if (road) {
    for (let i = 1; i < road.cells.length; i++) expect(Math.abs(road.heights[i]! - road.heights[i - 1]!)).toBeLessThanOrEqual(1);
    for (const [i, c] of road.cells.entries()) expect(Math.abs(road.heights[i]! - cliff.top(c.x, c.z)!)).toBeLessThanOrEqual(MAX_CUT);
  }
});

test("a way already laid over wavy land gets heights a block apart at most, level across", () => {
  // A straight old road right across the terrace and the hills
  const cells: XZ[] = [];
  for (let x = 0; x <= 50; x++) cells.push({ x, z: 25 });
  const heights = gradeAlong(cells, 3, wavy);
  checkRoad(cells, heights, 3, false);
  // Never far off its land
  for (const [i, c] of cells.entries()) expect(Math.abs(heights[i]! - wavy(c.x, c.z))).toBeLessThanOrEqual(4);
});

test("an old way with a turn gets the turn level", () => {
  const cells: XZ[] = [];
  for (let x = 0; x <= 20; x++) cells.push({ x, z: 0 });
  for (let z = 1; z <= 20; z++) cells.push({ x: 20, z });
  const heights = gradeAlong(cells, 3, (x, z) => 64 + Math.round(4 * Math.sin((x + z) / 3)));
  checkRoad(cells, heights, 3, false);
});

// A plot is the walls and a ring of 2 round them: the cell two out from a door
// is always inside it, and no house had a road (every world's houses had none)
test("a door out of a house gets a road end outside its plot, never inside it", async () => {
  const { doorEntrances, widthsFor } = await import(`${ROOT}/src/skills/roads.ts`);
  // An 11 x 11 plot, its walls rows 2 to 8; a door on its south wall facing north (in)
  const south = doorEntrances({ width: 11, depth: 11 }, [{ x: 5, y: 1, z: 8, facing: "north" }], 2);
  expect(south).toEqual([{ x: 5, z: 12 }]);
  // The same on its west wall facing east
  expect(doorEntrances({ width: 11, depth: 11 }, [{ x: 2, y: 1, z: 5, facing: "east" }], 2)).toEqual([{ x: -2, z: 5 }]);
  // A door between its rooms has none; nor one up above when there's one on the ground
  expect(doorEntrances({ width: 11, depth: 11 }, [{ x: 5, y: 1, z: 5, facing: "north" }], 2)).toEqual([]);
  const two = doorEntrances({ width: 11, depth: 11 }, [{ x: 5, y: 1, z: 8, facing: "north" }, { x: 2, y: 5, z: 5, facing: "east" }], 2);
  expect(two).toEqual([{ x: 5, z: 12 }]);
  // The entrance level is the lowest of its doors, however high its floor stands
  expect(doorEntrances({ width: 11, depth: 11 }, [{ x: 5, y: 6, z: 8, facing: "north" }], 2)).toEqual([{ x: 5, z: 12 }]);
  // A road is tried at its width, then narrower down to one cell
  expect(widthsFor(3)).toEqual([3, 2, 1]);
  expect(widthsFor(2)).toEqual([2, 1]);
});
