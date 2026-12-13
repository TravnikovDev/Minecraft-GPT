// Path: src/skills/endgame/ruins.ts
// Ruined portals in the overworld: obsidian standing in the open, and a chest.
// - It never goes looking for one. Whatever it's out for, the land that comes
//   in is looked at, and a portal in the daylight above the sea is kept in
//   world memory.
// - What gives one away is the netherrack round it (the overworld has none
//   anywhere else), with its obsidian or crying obsidian by it.
// A trip to one it knows is in ./obsidianTrip.

import { Vec3 } from "vec3";
import { bot, onConnectionEnd } from "../../core/body";
import { columnAt, rareNear, statesIn, statesOf } from "../../core/chunks";
import { currentDimension } from "../../actions/perception";
import { openToSky } from "../surfaceOres";
import { notePool, openLavaIn } from "./lavaPools";
import { endgame, noteEndgame } from "./state";

type XZ = { x: number; z: number };
/** A ruined portal it found. `open`: out in the daylight, not buried or under water. `done`: nothing left to get there. */
export type Ruin = { x: number; y: number; z: number; open: boolean; done?: boolean };

/** How far from home it goes for one. */
export const FAR = 1000;
// Only one that stands above the sea is kept and gone to
const ABOVE_SEA = 63;
// Netherrack this near to a portal it knows is that portal's
const ONE_RUIN = 64;
// A portal's obsidian stands this near its netherrack
const ITS_OBSIDIAN = 12;
const DAYLIGHT = 8;
// How often it looks at what came in, and at how many chunks at a time
const LOOK_MS = 2_000;
const CHUNKS = 48;

const away = (a: XZ, b: XZ): number => Math.hypot(a.x - b.x, a.z - b.z);

/** The ruined portals it knows. */
export const ruins = (): Ruin[] => endgame().ruins ?? [];

/** A portal in a set of things to leave out. */
export const ruinKey = (r: XZ): string => `ruin ${r.x},${r.z}`;

/** The one to go to: the nearest that's open, above the sea, not used up, not too far from home, and not in `except`. Pure over `known`. */
export const ruinToGoTo = (from: XZ, home: XZ, except: Set<string> = new Set(), known: Ruin[] = ruins()): Ruin | null =>
  known.filter((r) => r.open && !r.done && r.y >= ABOVE_SEA && away(r, home) <= FAR && !except.has(ruinKey(r))).sort((a, b) => away(a, from) - away(b, from))[0] ?? null;

/** Nothing left to get there: never gone to again. */
export async function usedUp(ruin: Ruin): Promise<void> {
  await noteEndgame({ ruins: ruins().map((r) => (away(r, ruin) < 1 ? { ...r, done: true } : r)) });
}

/** Where a ruined portal shows in a chunk, in the daylight above the sea; null: none there. */
export function portalIn(cx: number, cz: number, netherrack: Set<number> = statesOf(["netherrack"])): Vec3 | null {
  const column = columnAt(cx, cz);
  if (!column) return null;
  const look = (p: { x: number; y: number; z: number }): ReturnType<typeof bot.blockAt> => bot.blockAt(new Vec3(p.x, p.y, p.z));
  const open = statesIn(column, cx, cz, netherrack, ABOVE_SEA).map((f) => f.at).find((c) => openToSky(c, look, DAYLIGHT));
  return open && rareNear(open, ITS_OBSIDIAN, statesOf(["obsidian", "crying_obsidian"])).length > 0 ? open : null;
}

/** Keeps a portal it saw. True when it's one it didn't know, or knew only as buried. */
export async function noteRuin(at: Vec3): Promise<boolean> {
  const known = ruins();
  const same = known.find((r) => away(r, at) <= ONE_RUIN);
  if (same && same.open && same.y >= ABOVE_SEA) return false;
  const now: Ruin = { x: at.x, y: at.y, z: at.z, open: true };
  await noteEndgame({ ruins: same ? known.map((r) => (r === same ? { ...now, ...(r.done ? { done: true } : {}) } : r)) : [...known, now] });
  return !same?.done;
}

/** Looks at the land that comes in, for the current bot instance. */
export function registerRuinWatch(): void {
  const mine = bot;
  // (what was here before it listened, too)
  let fresh = (mine.world?.getColumns?.() ?? []).map((c) => `${c.chunkX},${c.chunkZ}`);
  let looking = false;
  const came = (corner: Vec3): void => {
    if (corner) fresh.push(`${Math.floor(corner.x) >> 4},${Math.floor(corner.z) >> 4}`);
  };
  const look = async (): Promise<void> => {
    if (!/overworld$/.test(currentDimension())) return void (fresh = []);
    const netherrack = statesOf(["netherrack"]);
    for (const key of fresh.splice(0, CHUNKS)) {
      const [cx, cz] = key.split(",").map(Number) as [number, number];
      const at = portalIn(cx, cz, netherrack);
      if (at && (await noteRuin(at))) console.log(`Ruins: a ruined portal in the open at ${at.x}, ${at.y}, ${at.z}; kept for its obsidian.`);
      // (and lava lying out in the open, for obsidian too)
      const lava = openLavaIn(cx, cz);
      if (lava.length > 0 && (await notePool(lava))) console.log(`Lava: a pool in the open at ${lava[0]!.x}, ${lava[0]!.y}, ${lava[0]!.z} (${lava.length} sources here); kept for obsidian.`);
    }
  };
  mine.on("chunkColumnLoad", came);
  const timer = setInterval(() => {
    if (looking || !mine.entity) return;
    looking = true;
    void look()
      .catch((error) => console.error("Looking for ruined portals failed:", error))
      .finally(() => (looking = false));
  }, LOOK_MS);
  onConnectionEnd(mine, () => {
    clearInterval(timer);
    mine.off("chunkColumnLoad", came);
  });
}
