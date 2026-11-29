// Path: src/building/renew.ts
// A house from before its windows were fences and its lights hung, brought up
// to date: which of its blocks are changed or taken down. Everything else in
// it stays, what can hold things above all. Pure.

import { cellOf, readDesign, type Design, type House } from "./design";
import { at, key, kindOf, type P3, type Side } from "./pieces";

const ACROSS: Array<[Side, Side]> = [["east", "west"], ["north", "south"]];

/**
 * The wall blocks that fill a window: shut in over and under (the whole
 * height of them) and on two sides across from each other. Not those of
 * battlements, railings and posts.
 */
export function wallWindows(house: House): string[] {
  const kind = (p: P3): string | null => kindOf(house.cells.get(key(p))?.block ?? "");
  const solid = (p: P3): boolean => ["cube", "pillar", "stairs", "slab"].includes(kind(p) ?? "");
  const wall = (p: P3): boolean => kind(p) === "wall";
  const past = (p: P3, side: Side): P3 => {
    let q = p;
    while (wall(q)) q = at(q, side);
    return q;
  };
  return [...house.cells.keys()].filter((k) => {
    const p = cellOf(k);
    if (!wall(p) || !solid(past(p, "up")) || !solid(past(p, "down"))) return false;
    return ACROSS.some((sides) => sides.every((side) => solid(at(p, side)) || wall(at(p, side))));
  });
}

const SYMBOLS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789=+*%&@?!<>~^";

/**
 * The design with fences of `wood` in its windows and none of its standing
 * lanterns; `was`: what each of those cells has in it, the only blocks that
 * may be taken out. Null when there's no character left for the fence.
 */
export function renewed(design: Design, wood: string, known: (block: string) => boolean): { design: Design; was: Record<string, string> } | null {
  const symbol = [...SYMBOLS].find((c) => !design.key.some((k) => k.symbol === c));
  if (!symbol) return null;
  const { house } = readDesign(design, known);
  const windows = new Set(wallWindows(house));
  const was: Record<string, string> = {};
  const layers = design.layers.map((rows, y) =>
    rows.map((row, z) =>
      [...row]
        .map((c, x) => {
          const k = key({ x, y, z });
          const piece = house.cells.get(k);
          const light = piece?.block === "lantern" && piece.half !== "top";
          if (!piece || !(windows.has(k) || light)) return c;
          was[k] = piece.block;
          return light ? "." : symbol;
        })
        .join("")
    )
  );
  return { design: { ...design, key: [...design.key, { symbol, block: `${wood}_fence`, facing: null, half: null, axis: null }], layers }, was };
}

// An old light goes once a new one is this near (its light reaches there)
const NEAR = 7;
const NEAR_UP = 4;

/** True when one of `lights` is near enough to `p` to take its place. */
export const litBy = (p: P3, lights: P3[]): boolean => lights.some((l) => Math.abs(l.y - p.y) <= NEAR_UP && Math.hypot(l.x - p.x, l.z - p.z) <= NEAR);
