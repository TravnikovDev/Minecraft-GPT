// Path: src/actions/monumentReflex.ts
// Keeping away from ocean monuments and their guardians (core/monuments):
// - each chunk the server sends is looked at once, for prismarine bricks in
//   water (only monuments have them), and so is every guardian in sight;
// - with one nearer than KEEP_OFF, whatever it's doing waits while it goes
//   further off, through any water (core/water: it's an emergency);
// - in a boat, the boat takes it away (actions/boat).
// For its orders too. Not in its home or its mine.

import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { bot, onConnectionEnd } from "../core/body";
import { columnAt, landLoaded, statesIn, statesOf } from "../core/chunks";
import { KEEP_OFF, mayGo, monuments, noteMonument, outOfAll, setMinding, type Monument } from "../core/monuments";
import { inOwnPassage, setStepRule } from "../core/movements";
import { report } from "../core/narrator";
import { isUpTop } from "../core/overGround";
import { pathing, takeOverBody } from "../core/plugins";
import { asReflex, setReflexActive } from "../core/reflexes";
import { isWater } from "../core/water";
import { inMyHouse } from "../building/myHouse";
import { note } from "../planner/diary";
import { isGuardian } from "./combat";
import { combatHasBody } from "./combatReflex";
import { isCreeperReflexActive } from "./creeperReflex";
import { isDrowningReflexActive } from "./drowningReflex";
import { isFallReflexActive } from "./fallReflex";
import { isLavaReflexActive } from "./lavaReflex";
import { currentDimension } from "./perception";

const CHECK_MS = 500;
// It goes this much further off than it must
const FAR = 6;
// Not out after this long (cornered): it goes on, and tries again this long after
const LEAVE_MS = 90_000;
const AGAIN_MS = 10_000;
// Its way is worked out again this often
const WAY_MS = 5_000;
// Further off than this from all it knows, it needn't look where it stands
const MINDS_WITHIN = 256;
// Chunks looked at each time
const CHUNKS = 48;
// A monument's chunk has far more bricks than this; all of them are under the sea's level
const BRICKS = 12;
const SEA = 63;
// Bricks looked at for water beside them
const LOOKS = 200;

let fresh: string[] = [];
let away: { since: number; wayAt: number } | null = null;
let notBefore = 0;
let looking = false;

/** Out of their reach. */
class OutOf extends pf.goals.Goal {
  constructor(private readonly known: Monument[]) {
    super();
  }
  override heuristic(node: { x: number; z: number }): number {
    return Math.max(0, FAR - outOfAll(this.known, node));
  }
  override isEnd(node: { x: number; z: number }): boolean {
    return outOfAll(this.known, node) >= FAR;
  }
}

/** True for a chunk with a part of a monument: bricks of it, some in water. */
export function isMonumentChunk(cx: number, cz: number, bricks: Set<number> = statesOf(["prismarine_bricks"])): boolean {
  const column = columnAt(cx, cz);
  if (!column) return false;
  const found = statesIn(column, cx, cz, bricks, -Infinity, SEA);
  if (found.length < BRICKS) return false;
  const beside = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, 0, 1], [0, 0, -1]] as const;
  return found.slice(0, LOOKS).some(({ at }) => beside.some(([dx, dy, dz]) => isWater(bot.blockAt(at.offset(dx, dy, dz))?.name)));
}

async function found(m: Monument, by: string): Promise<void> {
  if (!(await noteMonument(m))) return;
  const [x, z] = [Math.round((m.x1 + m.x2) / 2), Math.round((m.z1 + m.z2) / 2)];
  console.log(`Monument: ${by} at ${x}, ${z}, ${Math.round(Math.hypot(x - bot.entity.position.x, z - bot.entity.position.z))} blocks off; keeping ${KEEP_OFF} off it.`);
  report(`There's an ocean monument near ${x}, ${z}. I'm keeping ${KEEP_OFF} blocks away from it.`);
  await note(`Found an ocean monument near ${x}, ${z}: I keep ${KEEP_OFF} blocks off it.`);
}

/** Looks at the chunks that came in, and for guardians. */
async function look(): Promise<void> {
  if (!/overworld$/.test(currentDimension())) return void (fresh = []);
  for (const e of Object.values(bot.entities)) {
    if (!isGuardian(e) || outOfAll(monuments(), e.position) <= 0) continue;
    const [x, z] = [Math.floor(e.position.x), Math.floor(e.position.z)];
    await found({ x1: x, z1: z, x2: x, z2: z }, e.name ?? "a guardian");
  }
  const bricks = statesOf(["prismarine_bricks"]);
  for (const key of fresh.splice(0, CHUNKS)) {
    const [cx, cz] = key.split(",").map(Number) as [number, number];
    if (isMonumentChunk(cx, cz, bricks)) await found({ x1: cx * 16, z1: cz * 16, x2: cx * 16 + 15, z2: cz * 16 + 15 }, "prismarine bricks");
  }
}

/** True while they matter here: out in the open or in the water, away from its home. */
function minds(feet: Vec3): boolean {
  if (bot.isSleeping) return false;
  return !inOwnPassage(feet) && !inMyHouse(feet) && (isWater(bot.blockAt(feet)?.name) || isUpTop(feet));
}

const otherReflex = (): boolean => combatHasBody() || isCreeperReflexActive() || isDrowningReflexActive() || isLavaReflexActive() || isFallReflexActive();

/** Ends it; `mine`: the walk is still its own (another reflex has its own now). */
function end(why: string, mine = true): void {
  if (!away) return;
  away = null;
  if (mine) pathing.setReflexGoal(null);
  setReflexActive("monument", false);
  pathing.resumeAfterReflex();
  console.log(`Monument: ${why}.`);
}

function tick(): void {
  if (!bot.entity || !(bot.health > 0)) {
    setMinding(false);
    setStepRule("monument", null);
    return end("gone");
  }
  if (!looking) {
    looking = true;
    void look()
      .catch((error) => console.error("Looking for monuments failed:", error))
      .finally(() => (looking = false));
  }
  const me = bot.entity.position;
  const known = monuments();
  const off = outOfAll(known, me);
  const on = off <= MINDS_WITHIN && landLoaded(0) && minds(me.offset(0, 0.5, 0).floored());
  setMinding(on);
  setStepRule("monument", on ? (b) => mayGo(known, b.position, bot.entity.position) : null);
  if (away && otherReflex()) return end("something else is more urgent", false);
  if (!on || bot.vehicle) return end("no longer out in the open");
  const now = Date.now();
  if (!away) {
    if (off >= 0 || now < notBefore || otherReflex()) return;
    away = { since: now, wayAt: 0 };
    setReflexActive("monument", true);
    takeOverBody(); // its task waits, and goes on after
    console.log(`Monument: ${Math.round(-off)} blocks too near to one; leaving.`);
  }
  if (off >= FAR) return end("far enough off it");
  if (now - away.since > LEAVE_MS) {
    notBefore = now + AGAIN_MS;
    return end("not away from it yet");
  }
  if (now - away.wayAt >= WAY_MS && (!pathing.hasGoal() || now - away.wayAt >= 4 * WAY_MS || away.wayAt === 0)) {
    away.wayAt = now;
    pathing.setReflexGoal(new OutOf(known));
  }
}

/** Starts it for the current bot instance. */
export function registerMonumentReflex(): void {
  fresh = [];
  away = null;
  notBefore = 0;
  looking = false;
  setMinding(false);
  setStepRule("monument", null);
  setReflexActive("monument", false);
  const mine = bot;
  const came = (corner: Vec3): void => {
    if (corner) fresh.push(`${Math.floor(corner.x) >> 4},${Math.floor(corner.z) >> 4}`);
  };
  mine.on("chunkColumnLoad", came);
  const timer = setInterval(() => asReflex("monument", tick), CHECK_MS);
  onConnectionEnd(mine, () => {
    clearInterval(timer);
    mine.off("chunkColumnLoad", came);
  });
}
