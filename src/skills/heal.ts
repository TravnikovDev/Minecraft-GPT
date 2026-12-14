// Path: src/skills/heal.ts
// Badly hurt while it works: it stops, goes home and eats until it has healed,
// then goes on. A fall or the next mob would finish it out there.

import { bot } from "../core/body";
import { Bucket, currentTask, type TaskSpec } from "../core/arbiter";
import { isCommandCancelled } from "../core/commandContext";
import { report } from "../core/narrator";
import { setSheltered } from "../core/sheltered";
import { eatToHeal } from "../actions/upkeep";
import { BUILD_PREFIX, offTheHouse } from "../building/project";
import { goHome } from "../building/home";
import { inMyHouse } from "../building/myHouse";
import { holdPosition } from "../managers/stuckWatch";
import { shelter } from "./capabilities";

const TOO_HURT = 10; // under this it stops building
const BADLY_HURT = 8; // and at this or under, any work of its own (4 hearts)
const HEALED = 16; // and from this it goes on
const FOOD_TO_HEAL = 18; // health comes back from this much food up
const MAX_MS = 4 * 60_000;
const AGAIN_MS = 5 * 60_000; // not healed (no food): not again before this
const IN_SHELTER = 10;

let notBefore = 0;

export const HEALING = "healing";

/** True when it's too hurt to go on with what it's doing: building, or at BADLY_HURT anything of its own, with a shelter to heal in. */
export function healingDue(): boolean {
  const task = currentTask();
  if (!(bot.health > 0) || Date.now() < notBefore || !task || task.name === HEALING) return false;
  if (task.name.startsWith(BUILD_PREFIX)) return bot.health < TOO_HURT;
  // (it went on hunting sheep for its bed at night on a heart and a half, and
  // on restocking its food on one till a skeleton finished it)
  const ownWork = task.bucket === Bucket.Self || task.bucket === Bucket.Upkeep;
  return ownWork && bot.health <= BADLY_HURT && shelter() !== null;
}

/** Home (off the house first), and eating until it's healed. It cuts in on the work, which goes on after it. */
export function healTask(): TaskSpec {
  const building = currentTask()?.name.startsWith(BUILD_PREFIX) ?? false;
  return {
    name: HEALING,
    bucket: Bucket.Upkeep,
    urgent: true,
    interrupts: true, // its upkeep jobs too
    watchProgress: false,
    run: async () => {
      notBefore = Date.now() + AGAIN_MS;
      report(`I'm hurt (health ${Math.round(bot.health)} of 20): I'm ${building ? "stopping the building and " : ""}going home to heal.`);
      await offTheHouse();
      if (isCommandCancelled()) return;
      await goHome();
      if (isCommandCancelled()) return;
      const home = shelter();
      const p = bot.entity.position;
      // Shut in: what's outside is left alone
      const inside = inMyHouse(p) || (home !== null && Math.hypot(p.x - home.x, p.y - home.y, p.z - home.z) <= IN_SHELTER);
      if (inside) setSheltered(true);
      try {
        let looked = false;
        for (const until = Date.now() + MAX_MS; bot.health > 0 && bot.health < HEALED && Date.now() < until && !isCommandCancelled(); ) {
          holdPosition();
          if (bot.food < 20 && !(await eatToHeal()) && bot.food < FOOD_TO_HEAL) {
            if (looked) break;
            looked = true;
            await (await import("./milestones")).foodFromChests();
          }
          await new Promise((r) => setTimeout(r, 2_000));
        }
      } finally {
        if (inside) setSheltered(false);
      }
      if (isCommandCancelled()) return;
      if (bot.health >= HEALED) notBefore = 0;
      console.log(`Healing: health ${Math.round(bot.health)} of 20, food ${bot.food} of 20.`);
    },
  };
}
