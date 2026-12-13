// Path: src/skills/heal.ts
// Badly hurt while it builds a house: it stops, goes home and eats until it
// has healed, then builds on. A fall or the next mob would finish it out there.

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

const TOO_HURT = 10; // under this it stops
const HEALED = 16; // and from this it goes on
const FOOD_TO_HEAL = 18; // health comes back from this much food up
const MAX_MS = 4 * 60_000;
const AGAIN_MS = 5 * 60_000; // not healed (no food): not again before this
const IN_SHELTER = 10;

let notBefore = 0;

export const HEALING = "healing";

/** True when it's building, and too hurt to go on. */
export function healingDue(): boolean {
  return bot.health > 0 && bot.health < TOO_HURT && Date.now() >= notBefore && (currentTask()?.name.startsWith(BUILD_PREFIX) ?? false);
}

/** Off the house, home, and eating until it's healed. It cuts in on the building, which goes on after it. */
export function healTask(): TaskSpec {
  return {
    name: HEALING,
    bucket: Bucket.Upkeep,
    urgent: true,
    watchProgress: false,
    run: async () => {
      notBefore = Date.now() + AGAIN_MS;
      report(`I'm hurt (health ${Math.round(bot.health)} of 20): I'm stopping the building and going home to heal.`);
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
