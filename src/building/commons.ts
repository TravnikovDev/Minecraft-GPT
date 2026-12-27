// Path: src/building/commons.ts
import type { House } from "./design";
import { key, type Dir, type P3, type Piece } from "./pieces";

export const MARKET_SIDE = 11;
export const MARKET_BELL = { x: 8, y: 2, z: 3 };

function drawing(width: number, depth: number, height: number) {
  const cells = new Map<string, Piece>();
  const house: House = { width, depth, height, cells };
  const put = (x: number, y: number, z: number, block: string, facing?: Dir) => {
    cells.set(key({ x, y, z }), { block, ...(facing && { facing }) });
  };
  return { house, put };
}

// A stone border, a diamond around the hearth and four paths into the court.
export function paving(x: number, z: number): string {
  const a = Math.abs(x - 5), b = Math.abs(z - 5);
  return (Math.max(a, b) === 5 && Math.min(a, b) >= 2) || a + b <= 3 && Math.max(a, b) <= 2
    ? "cobblestone" : "dirt_path";
}

// Leave three clear lanes into each side. The campfire goes in with the paving.
// The bell is added later on the middle block of the east counter.
export function market(wood: string, grain: boolean): House {
  const { house, put } = drawing(MARKET_SIDE, MARKET_SIDE, 6);
  for (let x = 4; x <= 6; x++) for (let z = 4; z <= 6; z++) {
    if (x !== 5 || z !== 5) put(x, 1, z, "cobblestone_slab");
  }
  for (const x of [2, 8]) {
    const outer = x === 2 ? 0 : 10;
    // Open-backed stalls with a work surface and a shaded counter.
    for (const dx of [-1, 1]) {
      for (const z of [1, 3]) {
        if (z === 3 && x === 8) put(x + dx, 1, z, "smooth_stone");
        else put(x + dx, 1, z, z === 3 && grain ? "hay_block" : wood + "_log");
        for (const y of [2, 3]) put(x + dx, y, z, wood + "_fence");
      }
    }
    put(x, 1, 1, x === 2 ? "composter" : "crafting_table");
    put(x, 1, 3, wood + "_planks");
    for (const dx of [-1, 1, 0, -2, 2]) {
      const trim = dx % 2 === 0 ? "cobblestone" : wood;
      put(x + dx, 4, 1, trim + "_stairs", "south");
      put(x + dx, 4, 3, trim + "_stairs", "north");
      put(x + dx, 4, 2, wood + "_planks");
      put(x + dx, 5, 2, trim + "_slab");
    }
    house.cells.set(key({ x, y: 3, z: 3 }), { block: "lantern", half: "top" });
    // Pairs of seats at right angles face the fire across an open apron.
    for (const i of [0, 1]) {
      put(x + (x === 2 ? i : -i), 1, 9, wood + "_stairs", "south");
      put(outer === 0 ? 1 : 9, 1, 7 + i, wood + "_stairs", outer === 0 ? "west" : "east");
    }
    put(outer, 1, 10, "cobblestone");
    for (const y of [2, 3]) put(outer, y, 10, wood + "_fence");
    put(outer, 4, 10, "lantern");
  }
  return house;
}

// Local depth runs down the stairs. Keep all five blocks above each tread
// free, including the tall first opening under the leading edge of the ridge.
export function stairShed(top: P3 & { away: P3 }, wood: string) {
  const { x: ax, z: az } = top.away;
  const site = { x: top.x - Math.max(-ax, 5 * ax) - 2 * Math.abs(az), y: top.y - 1,
    z: top.z - Math.max(-az, 5 * az) - 2 * Math.abs(ax) };
  const { house, put } = drawing(ax ? 7 : 5, ax ? 5 : 7, 7);
  const set = (side: number, y: number, d: number, name: string, facing?: Dir) =>
    put(top.x - site.x - ax * d + az * side, y + 1, top.z - site.z - az * d - ax * side, name, facing);
  for (const side of [-1, 1]) {
    const inward = az ? (az * side > 0 ? "west" : "east") : (ax * side > 0 ? "south" : "north");
    for (let d = 0; d <= 5; d++) {
      const end = d === 0 || d === 5;
      set(side, 0, d, "cobblestone");
      set(side, 1, d, end ? wood + "_log" : wood + "_planks");
      set(side, 2, d, end ? wood + "_log" : wood + "_fence");
      set(side, 3, d, wood + "_planks");
      set(side * 2, 3, d, "cobblestone_stairs", inward);
      set(side, 4, d, "cobblestone_stairs", inward);
    }
    set(side, 3, -1, wood + "_planks");
    set(side, 4, -1, "cobblestone_stairs", inward);
    set(side * 2, 3, -1, "cobblestone_stairs", inward);
    set(side * 2, 0, 0, "cobblestone");
    set(side * 2, 1, 0, "torch");
  }
  for (let y = 0; y <= 3; y++) set(0, y, 5, y ? wood + "_planks" : "cobblestone");
  for (let d = 1; d <= 5; d++) set(0, 4, d, wood + "_planks");
  for (let d = 1; d <= 5; d++) set(0, 5, d, wood + "_slab");
  set(0, 5, 0, wood + "_slab");
  set(0, 3, -1, wood + "_planks");
  set(0, 4, -1, wood + "_log");
  set(0, 5, -1, wood + "_slab");
  return { site, house };
}
