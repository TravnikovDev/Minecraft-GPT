// Path: src/managers/fallWatch.ts
// Writes down its last steps whenever a fall hurts it: where it was, what it
// stood on and which way it was going, tick by tick, up to where it left the
// ground. Without them nothing tells a slip from a step planned too far.

import { bot, onBotCreated } from "../core/body";
import { on } from "../core/events";

type Step = { at: number; x: number; y: number; z: number; support: string | null; keys: string; yaw: number; goal: string };

const KEPT = 120; // ticks (6 seconds: a fall of 40 blocks takes 2)
const HURTS = 3; // blocks
const SHOWN = 16; // ticks up to where it left the ground, and a few after
const AFTER = 4;
const KEYS = ["forward", "back", "left", "right", "jump", "sneak", "sprint"] as const;
let steps: Step[] = [];

onBotCreated((b) => {
  steps = [];
  b.on("physicsTick", () => {
    const p = b.entity?.position;
    if (!p) return;
    steps.push({
      at: Date.now(),
      x: p.x,
      y: p.y,
      z: p.z,
      support: b.entity.onGround
        ? b.blockAt(p.offset(0, -0.1, 0), false)?.name ?? "?"
        : b.blockAt(p, false)?.name === "ladder" ? "ladder" : null,
      keys: KEYS.filter((k) => b.getControlState(k)).join("+") || "none",
      yaw: Math.round((b.entity.yaw * 180) / Math.PI),
      goal: b.pathfinder?.goal?.constructor.name ?? "none",
    });
    if (steps.length > KEPT) steps.shift();
  });
});

on("bot:damaged", () => {
  const now = bot.entity?.position;
  if (!now || steps.length === 0) return;
  // A hit on the ladder isn't a fall from the platform. Keep those steps
  // in case the hit knocks it off and it takes damage when it lands.
  let i = steps.length - 1;
  while (i >= 0) {
    const step = steps[i]!;
    if (step.support === "ladder" || (step.support && step.y - now.y > HURTS)) break;
    i--;
  }
  if (i < 0 || steps[i]!.y - now.y <= HURTS) return;
  const left = steps[i]!;
  const show = steps
    .slice(Math.max(0, i - SHOWN), i + AFTER + 1)
    .map((s) => `${s.x.toFixed(2)},${s.y.toFixed(2)},${s.z.toFixed(2)} ${s.support ? `on ${s.support}` : "in the air"} ${s.keys} ${s.yaw}`);
  console.log(`Fell ${(left.y - now.y).toFixed(1)} blocks, ${((Date.now() - left.at) / 1000).toFixed(1)} s ago (goal ${left.goal}). Its steps: ${show.join(" | ")}`);
  steps = [];
});
