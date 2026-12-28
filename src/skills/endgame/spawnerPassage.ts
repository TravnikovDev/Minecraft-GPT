// The same outline for building, checking old walls and walking in a fight.
import type { P3 } from "./geometry";

type Section = { room: P3[]; cover: P3[] };
const key = (p: P3) => `${p.x},${p.y},${p.z}`;
const column = (p: P3) => `${p.x},${p.z}`;
const shift = (p: P3, x: number, z: number): P3 => ({ x: p.x + x, y: p.y, z: p.z + z });
const sides = (p: P3) => [shift(p, 1, 0), shift(p, -1, 0), shift(p, 0, 1), shift(p, 0, -1)];

// Keep the low refuge behind the turn. Widen the final straight run and
// carry both lanes round the turn where they meet the older passage.
export const APPROACH = 8;

export function spawnerPassage(path: P3[], spawner: P3, stairs: P3[], nook?: P3) {
  const post = path.at(-1);
  if (!post) return { steps: [], mouth: [] };
  const dx = spawner.x - post.x, dz = spawner.z - post.z;
  const fx = Math.abs(dx) >= Math.abs(dz) ? Math.sign(dx) || 1 : 0;
  const fz = fx ? 0 : Math.sign(dz);
  const sx = fx ? 0 : Math.sign(dx) || 1;
  const sz = fx ? Math.sign(dz) || 1 : 0;
  const second = (p: P3) => shift(p, sx, sz);
  const back = (p: P3) => shift(p, -fx, -fz);
  const mouth = [post, second(post)].map(p => shift(p, fx, fz));
  const steps = path.map((): Section => ({ room: [], cover: [] }));
  const columns = new Map(path.map((p, k) => [column(p), { p, k, height: 2 }]));
  const widen = (p: P3, k: number) => {
    const existing = columns.get(column(p));
    if (existing) existing.height = 3;
    else columns.set(column(p), { p, k, height: 3 });
  };
  let first = path.length - 1;
  while (first > 0 && path.length - first < APPROACH && column(path[first - 1]!) === column(back(path[first]!))) first--;
  for (let k = first; k < path.length; k++) {
    widen(path[k]!, k);
    widen(second(path[k]!), k);
  }
  const turn = path[first]!, incoming = path[first - 1];
  if (incoming && column(incoming) !== column(back(turn)) && incoming.y === turn.y) {
    widen(incoming, first - 1);
    widen(back(incoming), first - 1);
    widen(back(turn), first);
    if (column(incoming) !== column(second(turn))) widen(back(second(turn)), first);
  }
  if (nook) {
    const k = path.findIndex(p => p.y === nook.y && Math.abs(p.x - nook.x) + Math.abs(p.z - nook.z) === 1);
    if (k >= 0) columns.set(column(nook), { p: nook, k, height: 2 });
  }
  const open = new Set<string>();
  const stair = new Map(stairs.map(p => [column(p), p]));
  // The landing shares just the walking space of the stairs, including
  // the extra headroom for stepping back up onto the railing.
  for (const [i, p] of stairs.entries()) {
    const rise = [stairs[i - 1], stairs[i + 1], path[0]].some(q => q && q.y === p.y + 1 && Math.abs(p.x - q.x) + Math.abs(p.z - q.z) === 1);
    for (let y = p.y; y < p.y + 2 + Number(rise); y++) open.add(key({ ...p, y }));
  }
  for (const { p, k, height } of columns.values()) {
    const next = sides(p).map(q => columns.get(column(q))?.p ?? stair.get(column(q)));
    const rise = next.some(q => q && q.y === p.y + 1);
    const top = p.y + height + Number(rise);
    for (let y = p.y; y < top; y++) {
      steps[k]!.room.push({ ...p, y });
      open.add(key({ ...p, y }));
    }
    // Footings support a new wall over air. Its top supports the roof.
    const cover = steps[k]!.cover;
    cover.push({ ...p, y: p.y - 1 });
    for (const side of sides(p)) {
      if (mouth.some(m => column(m) === column(side))) continue;
      if (columns.has(column(side)) || stair.has(column(side))) continue;
      for (let y = p.y - 1; y <= top; y++) cover.push({ ...side, y });
    }
    cover.push({ ...p, y: top });
  }
  // Close the vertical faces between unequal roofs, too. The floor of
  // the higher step already closes the bottom of a one-block rise.
  for (const step of steps) {
    for (const p of step.room) for (const q of sides(p)) {
      if ((columns.has(column(q)) || stair.has(column(q))) && !open.has(key(q))) step.cover.push(q);
    }
    step.cover = [...new Map(step.cover.filter(p => !open.has(key(p))).map(p => [key(p), p])).values()];
  }
  return { steps, mouth };
}

// A low roof keeps a blaze in reach. Check the brick platform and its
// railing on all sides except where the covered stairs enter it.
export function enclosedPlatform(spawner: P3, post: P3, block: (at: P3) => string | undefined): boolean {
  const dx = post.x - spawner.x, dz = post.z - spawner.z;
  if (Math.max(Math.abs(dx), Math.abs(dz)) !== 3 || Math.abs(post.y - spawner.y) > 1) return false;
  const { mouth } = spawnerPassage([post], spawner, []);
  const wall = /^(nether_bricks|nether_brick_fence|netherrack|blackstone|basalt|nether_quartz_ore|cobblestone|cobbled_deepslate)$/;
  const barrier = (p: P3) => wall.test(block(p) ?? "") && wall.test(block({ ...p, y: p.y + 1 }) ?? "");
  for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) {
    const p = shift(spawner, x, z);
    if (block({ ...p, y: p.y - 1 }) !== "nether_bricks") return false;
    const roof = block({ ...p, y: p.y + 3 });
    if (!roof || !wall.test(roof) || roof.endsWith("_fence")) return false;
    for (const q of sides(p)) {
      const a = q.x - spawner.x, b = q.z - spawner.z;
      if (Math.max(Math.abs(a), Math.abs(b)) < 3) continue;
      if (mouth.some(m => column(m) === column(p))) continue;
      if (!barrier(p) && !barrier(q)) return false;
    }
  }
  return true;
}
