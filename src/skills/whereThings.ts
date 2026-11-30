// Path: src/skills/whereThings.ts
// Where everything it has written down in this world is, in lines for the
// planner, for its chat and for "where is ...?": its home, each floor of its
// mine, its fields and what else it built, portals, and every chest with
// what was in it. From its memory only, at any distance, in every dimension.

import { loadBed, loadChests, type KnownChest } from "../core/session";
import { ago, currentDimension } from "../actions/perception";
import { getMemory, getPlaces, type Place } from "../managers/persistenceManager";
import { ownChest } from "../actions/storage";
import { floorNotes, type FloorNote } from "./mine";

type Pos = { x: number; y: number; z: number };
const at = (p: Pos): string => `${p.x}, ${p.y}, ${p.z}`;
const words = (s: string): string => s.replace(/_/g, " ");
const DIMENSIONS: Record<string, string> = { overworld: "the Overworld", the_nether: "the Nether", the_end: "the End" };
const plain = (d: string): string => d.replace(/^minecraft:/, "");
/** " (in the Nether)", for what isn't in the dimension it's in. */
const elsewhere = (d: string): string => (plain(d) === plain(currentDimension()) ? "" : ` (in ${DIMENSIONS[plain(d)] ?? d})`);

// What it builds besides its home and its mine, and what each is called
const BUILT: Partial<Record<Place["kind"], string>> = { farm: "field", bridge: "bridge", pier: "fishing pier", house: "house", storage: "storage", base: "base" };

/** One floor: "the 4th floor at x, y, z: crafting table at ..., chest at ...". Pure. */
export function floorLine(f: FloorNote): string {
  const has = (["table", "furnace", "chest"] as const).flatMap((k) => (f[k] ? [`${k === "table" ? "crafting table" : k} at ${at(f[k]!)}`] : []));
  return `the ${f.name} of my mine at ${at(f.room)}${f.dimension ? elsewhere(f.dimension) : ""}${has.length > 0 ? `: ${has.join(", ")}` : ""}`;
}

/** One chest, its most things first. `mine`: one of its own, not the owner's (or one it found). Pure. */
export function chestLine(c: KnownChest, most = 10, mine = true): string {
  const items = Object.entries(c.contents ?? {}).sort((a, b) => b[1] - a[1]);
  const what = c.contents === null ? (c.seenAt > 0 ? "not known since it changed" : "never looked in") : items.length === 0 ? `empty (checked ${ago(c.seenAt)})` : `${items.slice(0, most).map(([n, k]) => `${k} ${words(n)}`).join(", ")}${items.length > most ? `, and ${items.length - most} more kinds` : ""} (checked ${ago(c.seenAt)})`;
  const kind = c.half ? "double chest" : c.block ? words(c.block) : "chest";
  return `${mine ? "" : "not mine: "}${kind} at ${at(c)}${elsewhere(c.dimension)}: ${what}`;
}

/** Its home and what it built, its mine's floors, portals: a line each. */
export function placeLines(): string[] {
  const out: string[] = [];
  // Its main home first
  const lives = getPlaces("house").filter((p) => p.details?.["home"] === true).at(-1);
  if (lives) out.push(`my main home, the house "${lives.name ?? "my house"}", at ${at(lives)}${elsewhere(lives.dimension)}`);
  for (const home of getPlaces("basement").filter((p) => p.details?.["incomplete"] !== true)) {
    const door = home.details?.["start"] as Pos | undefined;
    out.push(`${lives ? "my old shelter (the way down to my mine, and my workshop)" : "my shelter"} at ${at(home)}${elsewhere(home.dimension)}${door ? `, its front door's stairs at ${at(door)}` : ""}`);
  }
  const bed = loadBed();
  if (bed) out.push(`my bed at ${at(bed)}${elsewhere(bed.dimension)}`);
  for (const mine of getPlaces("mine")) out.push(`my mine's stairs start at ${at(mine)}${elsewhere(mine.dimension)}`);
  out.push(...floorNotes().map(floorLine));
  for (const p of getPlaces().filter((p) => BUILT[p.kind] && p !== lives)) {
    const crop = p.kind === "farm" && p.details?.["seed"] ? ` (${words(String(p.details["seed"]))})` : "";
    const built = p.kind === "house" && lives ? "guest house" : BUILT[p.kind];
    out.push(`${p.name && p.name !== BUILT[p.kind] ? `${p.name}, a ${built}` : `my ${built}`}${crop} at ${at(p)}${elsewhere(p.dimension)}`);
  }
  const e = getMemory().endgame ?? {};
  const big: Array<[string, Pos | undefined, string]> = [
    ["my Nether portal", e.overworldPortal, "overworld"],
    ["my portal home, in the Nether", e.netherPortal, "the_nether"],
    ["a Nether fortress", e.fortress, "the_nether"],
    ["the stronghold", e.stronghold, "overworld"],
    ["the End portal", e.endPortal, "overworld"],
  ];
  for (const [name, p, d] of big) if (p) out.push(`${name} at ${at({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) })}${name.includes("in the") ? "" : elsewhere(d)}`);
  return out;
}

/** Every chest it knows: its own first, then this dimension's, then the fullest. */
export function chestLines(most = 10): string[] {
  const here = plain(currentDimension());
  const size = (c: KnownChest): number => Object.values(c.contents ?? {}).reduce((a, b) => a + b, 0);
  const first = (c: KnownChest): number => (ownChest(c) ? 2 : 0) + (plain(c.dimension) === here ? 1 : 0);
  return [...loadChests()].sort((a, b) => first(b) - first(a) || size(b) - size(a)).map((c) => chestLine(c, most, ownChest(c)));
}

/**
 * As many of the lines as fit in `room` characters, whole ones only, the
 * first ones first, then how many are left out (they're all still known:
 * asked where something is, it looks through everything). Pure.
 */
export function fitLines(lines: string[], room: number, what: string): string {
  const out: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length + 2 > room) break;
    out.push(line);
    used += line.length + 2;
  }
  const left = lines.length - out.length;
  return [...out, ...(left > 0 ? [`and ${left} more ${what} it knows (look one up with the where-is tool)`] : [])].join("; ") || "none yet";
}

// Room for each in a request, in characters (about 4 to a token)
const PLACES_ROOM = 4000;
const CHESTS_ROOM = 6000;

/** All of it that fits, for the planner (or, with fewer items a chest and half the room, its chat). */
export function whereThings(itemsPerChest = 10, share = 1): string {
  return [
    `Places: ${fitLines(placeLines(), PLACES_ROOM * share, "places")}.`,
    `Chests: ${fitLines(chestLines(itemsPerChest), CHESTS_ROOM * share, "chests")}.`,
  ].join(" ");
}
