// Path: src/core/walkCost.ts
// What a walk costs, to choose between places: a block up or down counts as
// UP_DOWN blocks along the ground. Climbing takes longer, and there's
// further to fall.

type P = { x: number; y: number; z: number };

export const UP_DOWN = 3;

/** What the walk from one place to another costs, in blocks along the ground. Pure. */
export const walkCost = (from: P, to: P): number => Math.hypot(to.x - from.x, to.z - from.z) + UP_DOWN * Math.abs(to.y - from.y);
