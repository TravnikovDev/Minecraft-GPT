// Path: src/skills/woodStock.ts
// The wood it keeps in its chests, all kinds together. With all of it there
// it cuts no more trees for itself; a job short of wood still gets its own.

import { STOP_COLLECTING } from "../core/limits";
import { catalog } from "../core/catalog";
import { loadChests } from "../core/session";
import { ownChest } from "../actions/storage";

/** What its stock is short of: logs, planks, and the logs to cut for both (what's over of its logs makes planks). Pure. */
export function woodShort(logs: number, planks: number): { logs: number; planks: number; cut: number } {
  const short = { logs: Math.max(0, STOP_COLLECTING.logs - logs), planks: Math.max(0, STOP_COLLECTING.planks - planks) };
  return { ...short, cut: Math.max(0, STOP_COLLECTING.logs + Math.ceil(short.planks / 4) - logs) };
}

/** The logs and planks in its own chests, wherever they are. */
export function woodStored(): { logs: number; planks: number } {
  const c = catalog();
  const stored = { logs: 0, planks: 0 };
  for (const chest of loadChests()) {
    if (!ownChest(chest) || chest.dimension !== "overworld") continue;
    for (const [name, n] of Object.entries(chest.contents ?? {})) {
      if (c.isLog(name)) stored.logs += n;
      else if (c.isPlanks(name)) stored.planks += n;
    }
  }
  return stored;
}

/** What its stock is short of now. */
export function woodShortNow(): { logs: number; planks: number; cut: number } {
  const { logs, planks } = woodStored();
  return woodShort(logs, planks);
}

/** True with all its stock in its chests: no more wood to cut. */
export function woodEnough(): boolean {
  const short = woodShortNow();
  return short.logs === 0 && short.planks === 0;
}
