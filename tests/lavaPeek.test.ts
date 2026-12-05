// Peek holes: lava lying open at the bottom of a cave beside its tunnel,
// taken through a block or two of rock opened from the tunnel, never where
// water or lava could come in.
import { expect, test } from "bun:test";
import { Vec3 } from "vec3";
const ROOT = `${import.meta.dir}/..`;
const { peeksInto } = await import(`${ROOT}/src/skills/endgame/lavaWay.ts`);

type Pos = { x: number; y: number; z: number };

/** A tunnel along x at y 0 (z 0), rock, and a cave past a wall at z 1: air down to y -1, lava at y -2. */
function world(extra: (p: Pos) => string | null = () => null) {
  const own = new Set<string>();
  const tunnels: Vec3[] = [];
  for (let x = 0; x <= 6; x++) {
    tunnels.push(new Vec3(x, 0, 0));
    own.add(new Vec3(x, 0, 0).toString());
    own.add(new Vec3(x, 1, 0).toString());
  }
  const nameAt = (p: Pos): string | null => {
    const e = extra(p);
    if (e) return e;
    if (own.has(new Vec3(p.x, p.y, p.z).toString())) return "air";
    if (p.x >= 0 && p.x <= 6 && p.z >= 2 && p.z <= 5) {
      if (p.y === -2) return "lava";
      if (p.y >= -1 && p.y <= 2) return "cave_air";
    }
    return "stone";
  };
  return { nameAt, source: (p: Pos) => nameAt(p) === "lava", own, tunnels, mayDig: (p: Pos) => nameAt(p) === "stone" };
}
const lavaCells = (): Pos[] => Array.from({ length: 7 }, (_, x) => ({ x, y: -2, z: 2 }));

test("lava in the cave beside its tunnel is taken through two blocks of its wall", async () => {
  const peeks = await peeksInto(world(), lavaCells(), 4);
  expect(peeks.length).toBeGreaterThan(0);
  const got = peeks.reduce((n: number, p: { lava: unknown[] }) => n + p.lava.length, 0);
  expect(got).toBeGreaterThanOrEqual(4);
  for (const p of peeks) {
    expect(p.stand.y).toBe(0);
    expect(p.opened.length).toBeLessThanOrEqual(2);
    // only its wall is opened, nothing of the cave's floor or the lava
    for (const c of p.opened) expect(c.z).toBe(1);
    for (const l of p.lava) expect(l.y).toBeLessThan(p.stand.y);
  }
});

test("never a peek that opens next to lava at its height", async () => {
  // Lava up against the wall at y -1 too: what's opened there would let it in
  const wet = world((p) => (p.z === 2 && p.y === -1 ? "lava" : null));
  const peeks = await peeksInto(wet, lavaCells(), 4);
  for (const p of peeks) for (const c of p.opened) expect(c.y).toBeGreaterThan(-1);
  // and none opens a block beside that lava
  for (const p of peeks) for (const c of p.opened) expect(c.z === 1 && c.y === -1).toBe(false);
});
