// Finding the stronghold as players do: walk the way an eye flew, throw
// again, and once an eye points back, it's between the last two throws.
import { expect, test } from "bun:test";
const ROOT = `${import.meta.dir}/..`;
const { nextThrowSpot, LEG } = await import(`${ROOT}/src/skills/endgame/stronghold.ts`);

test("after one throw it walks a leg the way the eye flew", () => {
  const spot = nextThrowSpot([{ x: 100, z: 100, dx: 0.6, dz: 0.8, down: false }]);
  expect(Math.round(spot!.x)).toBe(100 + Math.round(0.6 * LEG));
  expect(Math.round(spot!.z)).toBe(100 + Math.round(0.8 * LEG));
});

test("an eye that points back puts it between the last two throws", () => {
  const spot = nextThrowSpot([
    { x: 0, z: 0, dx: 1, dz: 0, down: false },
    { x: 250, z: 0, dx: -1, dz: 0, down: false },
  ]);
  expect(spot).toEqual({ x: 125, z: 0 });
});

test("two throws that cross put it where they cross", () => {
  const spot = nextThrowSpot([
    { x: 0, z: 0, dx: 1, dz: 1, down: false },
    { x: 200, z: 0, dx: -1, dz: 1, down: false },
  ]);
  expect(Math.round(spot!.x)).toBe(100);
  expect(Math.round(spot!.z)).toBe(100);
});

test("with no throws yet it throws where it stands", () => {
  expect(nextThrowSpot([])).toBeNull();
});

const { Vec3 } = await import("vec3");
const { expeditionStage, directRetry } = await import("../src/skills/endgame/expedition");
const { endRecoveryTarget, recoverableEndDrop } = await import("../src/actions/recovery");
const { exitFountain, needsEndDrop } = await import("../src/skills/endgame/dragon");
const { bowArc, cageBars } = await import("../src/skills/endgame/crystals");
const { roomLava } = await import("../src/skills/endgame/portalLava");
const { ENDGAME_MILESTONES } = await import("../src/skills/endgame/milestones");

test("the portal survey follows the stairs in every orientation and ignores adjoining caves", () => {
  const center = new Vec3(4, 20, 4);
  for (const axis of [new Vec3(1, 0, 0), new Vec3(0, 0, 1), new Vec3(-1, 0, 0), new Vec3(0, 0, -1)]) {
    const cells = [
      center.offset(0, -2, 0),
      center.offset(0, -3, 0),
      ...[-4, 4].map((i) => center.plus(axis.scaled(9)).offset(-axis.z * i, -2, axis.x * i)),
    ];
    const map = new Map(cells.map((p) => [p.toString(), "lava"]));
    map.set(center.plus(axis.scaled(10)).toString(), "lava");
    map.set(center.plus(axis.scaled(5)).offset(0, -1, 0).toString(), "stone_brick_stairs");
    const scan = (p: InstanceType<typeof Vec3>) => map.get(p.toString()) ?? "air";
    expect(roomLava(center, scan)?.map(String).sort()).toEqual(cells.map(String).sort());
    expect(roomLava(center, (p) => (p.equals(center) ? undefined : scan(p)))).toBeNull();
    cells.forEach((p) => map.delete(p.toString()));
    expect(roomLava(center, scan)).toEqual([]);
  }
  expect(roomLava(center, () => "air")).toBeNull();
});

test("the expedition resumes across death, another crossing, the credits and the Nether shortcut", () => {
  const visited = { endVisited: 1, expedition: "out" as const };
  const sheltered = { ...visited, endShelter: { x: 80, y: 49, z: 0 } };
  const won = { ...sheltered, dragonDefeated: 2 };
  const stages = ["the_end", "end_shelter", "dragon", "home_again"];
  expect(ENDGAME_MILESTONES.map((m) => m.id).filter((id) => stages.includes(id))).toEqual(stages);
  expect(expeditionStage({}, "overworld")).toBeNull();
  expect(expeditionStage(visited, "the_end")).toBe("end_shelter");
  expect(expeditionStage(sheltered, "the_end")).toBe("dragon");
  expect(expeditionStage(sheltered, "overworld")).toBe("the_end");
  expect(expeditionStage({ ...sheltered, landingPending: true }, "the_end")).toBe("end_shelter");
  for (const dim of ["the_end", "overworld", "the_nether"] as const) expect(expeditionStage(won, dim)).toBe("home_again");
  expect(expeditionStage({ ...won, cameHome: 3 }, "overworld")).toBeNull();
});

test("the dragon leaving sight cannot open an exit or mark the village reached", () => {
  const fountain = (x: number, y: number, z: number) => (y === 63 && z === 0 && x === 0 ? "bedrock" : "air");
  expect(exitFountain((p) => fountain(p.x, p.y, p.z))).toBeNull();
  expect(exitFountain((p) => (p.y === 63 && !p.z && (p.x === 1 || p.x === 2) ? "end_portal" : fountain(p.x, p.y, p.z)))).toEqual(
    new Vec3(2, 63, 0),
  );
  expect(exitFountain(() => "end_portal")).toBeNull();
});

test("an End retry keeps the armour pile through repeated deaths until it expires", () => {
  const d = { position: new Vec3(0, 64, 0), dimension: "minecraft:the_end", at: 1, itemCount: 10 };
  const route = { expedition: "out" as const, endVisited: 1, endShelter: d.position, endSurface: d.position };
  const pile = { ...d, tries: 20, ticked: 290000, items: { diamond_boots: 1 } };
  const empty = { ...d, at: 2, itemCount: 0 };
  expect(directRetry(route, pile)).toBe(true);
  expect(directRetry({ ...route, landingPending: true }, pile)).toBe(true);
  expect(directRetry({ ...route, endSurface: undefined }, pile)).toBe(false);
  const home = { ...route, expedition: undefined, portalDry: true };
  expect(directRetry(home, pile)).toBe(true);
  expect(directRetry({ ...route, expedition: "repack" }, pile)).toBe(true);
  const later = { ...empty, dimension: "overworld", at: 5 };
  const history = [{ ...pile, x: 0, y: 64, z: 0, at: 3 }];
  expect(directRetry(home, later, history)).toBe(true);
  expect(directRetry({ ...home, lastEndEntry: 6 }, later, history)).toBe(false);
  expect(directRetry({ ...home, dragonKitChecked: 4 }, later, history)).toBe(false);
  expect(directRetry({ ...home, dragonDefeated: 4 }, pile, history)).toBe(false);
  expect(directRetry(home, { ...pile, ticked: 300000 }, history)).toBe(false);
  expect(endRecoveryTarget(pile, later, true)).toBe(pile);
  expect(endRecoveryTarget(pile, { ...later, dimension: "the_nether" }, true)).toBe(pile);
  expect(endRecoveryTarget({ ...pile, ticked: 300000 }, later, true)).toBe(later);
  expect(directRetry(route, { ...pile, items: { bow: 1 } })).toBe(false);
  expect(endRecoveryTarget(pile, empty)).toBe(pile);
  expect(endRecoveryTarget({ ...pile, ticked: 300000 }, empty)).toBe(empty);
  expect(endRecoveryTarget(pile, { ...empty, dimension: "the_nether" }).at).toBe(2);
  expect(endRecoveryTarget(pile, { ...pile, at: 3 }).at).toBe(3);
  const carried = { diamond_boots: 1, netherite_sword: 1, arrow: 121 };
  for (const name of ["diamond_hoe", "diamond_boots", "diamond_sword", "arrow", "cobblestone"])
    expect(needsEndDrop(name, carried)).toBe(false);
  for (const name of ["diamond_helmet", "bow", "shield", "diamond_pickaxe"])
    expect(needsEndDrop(name, carried)).toBe(true);
  expect(needsEndDrop("arrow", {})).toBe(true);
  for (const patch of [
    { dimension: "overworld" },
    { burned: true },
    { position: new Vec3(-95, 64, 0) },
    { ticked: 300000 },
    { itemCount: 0 },
    { position: new Vec3(99, -65, 1) },
  ]) {
    expect(recoverableEndDrop({ ...pile, ...patch })).toBe(false);
    expect(directRetry(route, { ...pile, ...patch })).toBe(false);
  }
});

test("the crystal shot passes through the opened wall, above the pillar and below the cage roof", () => {
  const base = new Vec3(40, 79, 0);
  const bars = cageBars(base, new Vec3(-1, 0, 0));
  const target = base.offset(0.5, 2.3, 0.5);
  const arc = bowArc(new Vec3(2.5, 64.52, 0.5), target)!;
  expect(arc.at(-1)!.distanceTo(target)).toBeLessThan(0.01);
  const i = arc.findIndex((p) => p.x >= 38.5);
  const a = arc[i - 1]!,
    b = arc[i]!;
  const y = a.y + ((b.y - a.y) * (38.5 - a.x)) / (b.x - a.x);
  expect(bars.some((p) => p.x === 38 && p.y === Math.floor(y))).toBe(true);
  expect(bowArc(base, base.offset(120, 100, 0))).toBeNull();
});
