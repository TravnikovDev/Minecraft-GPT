// Path: src/skills/whereabouts.ts
// Where it is, in words ("where are you?"): in its house, its shelter or a
// field, on a bridge, on which floor of its mine and in which tunnel, near
// one of its places, or how far from home it is and what for. By its
// records, the same ones it goes by itself, never by its height alone.

import type { Vec3 } from "vec3";
import { currentTask } from "../core/arbiter";
import { bot } from "../core/body";
import { inACaveNow } from "../core/overGround";
import { myShelterPlan } from "../actions/building";
import { currentDimension } from "../actions/perception";
import { compass } from "../managers/ownerDialog";
import { getMemory, getPlaces, type Place } from "../managers/persistenceManager";
import { partsOf } from "./bridge";
import type { BridgePlan } from "./crossings";
import { minePlace, whereInMine } from "./mine";

type Pos = { x: number; y: number; z: number };
/** One of its places, as a box on the ground: its name, and how it's put when it's in it. */
type Spot = { name: string; inside: string; x1: number; z1: number; x2: number; z2: number; y: number; high: number };

// Within this of one of its places it's near it; further from home than all of them, it's out
const NEAR = 24;
// Round a field: its fence
const FENCE = 1;
// Off a place's height this much, it isn't in it (a cave under a field)
const FIELD_HIGH = 4;

const DIMENSIONS: Record<string, string> = { the_nether: "in the Nether", the_end: "in the End" };

/** What grows in a field: "my melon field". */
const fieldName = (p: Place): string => `my ${String(p.details?.["seed"] ?? "").replace(/_seeds$/, "").replace(/_/g, " ")} field`.replace("  ", " ");

/** Its houses (the one it's building too) and fields. */
function spots(): Spot[] {
  const here = (p: Place): boolean => p.dimension === currentDimension();
  const size = (p: Place, k: string): number => Number(p.details?.[k] ?? 0);
  const houses = getPlaces("house").filter(here).map((p): Spot => {
    const name = `${p.details?.["home"] === true ? "my house" : "my guest house"}${p.name ? ` "${p.name}"` : ""}`;
    return { name, inside: `in ${name}`, x1: p.x, z1: p.z, x2: p.x + size(p, "width") - 1, z2: p.z + size(p, "depth") - 1, y: p.y, high: size(p, "height") };
  });
  const fields = getPlaces("farm").filter(here).map((p): Spot => {
    const r = Number(p.details?.["reserve"] ?? p.details?.["half"] ?? 4) + FENCE;
    return { name: fieldName(p), inside: `in ${fieldName(p)}`, x1: p.x - r, z1: p.z - r, x2: p.x + r, z2: p.z + r, y: p.y, high: FIELD_HIGH };
  });
  const job = getMemory().building as { site?: Pos; design?: Record<string, unknown>; mending?: number; renewing?: unknown } | undefined;
  const being = job?.site && job.design && !job.mending && !job.renewing ? job : null;
  const building: Spot[] = being
    ? [{ name: "the house I'm building", inside: "at the house I'm building", x1: being.site!.x, z1: being.site!.z, x2: being.site!.x + Number(being.design!["width"] ?? 0) - 1, z2: being.site!.z + Number(being.design!["depth"] ?? 0) - 1, y: being.site!.y, high: Number(being.design!["height"] ?? 0) }]
    : [];
  return [...houses, ...building, ...fields];
}

/** How far `p` is from a spot, along the ground (0: over or in it). Pure. */
const offSpot = (s: Spot, p: Pos): number => Math.hypot(Math.max(s.x1 - p.x, 0, p.x - s.x2), Math.max(s.z1 - p.z, 0, p.z - s.z2));
const inSpot = (s: Spot, p: Pos): boolean => offSpot(s, p) === 0 && p.y >= s.y - 1 && p.y <= s.y + Math.max(s.high, FIELD_HIGH);

/** What it's out for: its task, as it's said. */
function errand(): string | null {
  const name = currentTask()?.name;
  return name ? name.replace(/^(plan|chore|milestone|building): /, "").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase() : null;
}

/** Where `at` is, in words to go after "I'm". */
export function whereabouts(at: Vec3 = bot.entity.position): string {
  const feet = at.offset(0, 0.2, 0).floored();
  const elsewhere = DIMENSIONS[currentDimension().replace(/^minecraft:/, "")];
  if (elsewhere) return elsewhere;
  const all = spots();
  const inside = all.find((s) => inSpot(s, feet));
  if (inside) return inside.inside;
  const shelter = myShelterPlan();
  if (shelter?.plan.room.some((c) => c.x === feet.x && c.y === feet.y && c.z === feet.z)) return "in my shelter";
  const mine = whereInMine(at);
  if (mine) return mine;
  const bridge = getPlaces("bridge").some((p) => {
    const plan = p.details?.["plan"] as BridgePlan | undefined;
    return plan !== undefined && partsOf(plan).some((c) => c.part === "deck" && c.at.x === feet.x && c.at.z === feet.z && Math.abs(feet.y - c.at.y - 1) <= 1);
  });
  if (bridge) return "on my bridge";

  const start = shelter?.room.details?.["start"] as Pos | undefined;
  const door: Spot[] = start ? [{ name: "my shelter", inside: "", x1: start.x, z1: start.z, x2: start.x, z2: start.z, y: start.y, high: 0 }] : [];
  const near = [...all, ...door].map((s) => ({ s, off: offSpot(s, feet) })).sort((a, b) => a.off - b.off)[0];
  const under = minePlace(at)?.where === "under";
  const way = under ? "under ground, off my mine" : inACaveNow() ? "in a cave" : null;
  if (near && near.off <= NEAR) {
    const from = near.off < 2 ? "right by" : `${Math.round(near.off)} blocks from`;
    return way ? `${way}, ${near.off < 1 ? "under" : from} ${near.s.name}` : `outside, ${from} ${near.s.name}`;
  }
  // Further off: as seen from home
  const home = all.find((s) => s.name.startsWith("my house")) ?? door[0];
  if (!home) return way ?? "out exploring";
  const [hx, hz] = [(home.x1 + home.x2) / 2, (home.z1 + home.z2) / 2];
  const doing = errand();
  return `${way ?? "out"}, ${Math.round(Math.hypot(feet.x - hx, feet.z - hz))} blocks ${compass(feet.x - hx, feet.z - hz)} of ${home.name}${doing ? ` (${doing})` : ""}`;
}
