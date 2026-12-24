// Path: src/core/body.ts
// The Body: the one module that owns the live mineflayer connection.
// A new Bot instance is created on every (re)connect; everything tied to one
// connection (plugins, listeners, timers, chat pacing) is set up here and torn
// down with it. Process-lifetime state lives in the Session instead.
//
// This module deliberately imports nothing from the rest of the bot, so any
// module can import `bot` from here without creating import cycles.

import mineflayer, { type Bot } from "mineflayer";
import type { Item } from "prismarine-item";
import { AUTH, BOT_USERNAME, SERVER_HOST, SERVER_PORT } from "../config/env";
import { emit, isSelfCaused } from "./events";

/**
 * The active bot instance, replaced on every reconnect. Modules see the new
 * instance through ES module live bindings, so always read `bot` at call time.
 */
// Listeners one event may have before Node warns
const LISTENERS = 50;
export let bot: Bot = undefined as unknown as Bot;

type BotHook = (bot: Bot) => void;
const createdHooks: BotHook[] = [];
const readyHooks: BotHook[] = [];
const reconnectHooks: Array<() => void> = [];
type ChatSentHook = (text: string, whisperTo: string | null) => void;
const chatSentHooks: ChatSentHook[] = [];

/** Runs for every chat line or whisper the bot sends (e.g. to remember the conversation). */
export function onChatSent(hook: ChatSentHook): void {
  chatSentHooks.push(hook);
}

function notifyChatSent(text: string, whisperTo: string | null): void {
  for (const hook of chatSentHooks) {
    try {
      hook(text, whisperTo);
    } catch (error) {
      console.error("Chat hook failed:", error);
    }
  }
}

/** Runs for every new Bot instance, right after it is created (register events here). */
export function onBotCreated(hook: BotHook): void {
  createdHooks.push(hook);
}

/** Runs once per connection, on its first spawn (load plugins, start reflexes here). */
export function onConnectionReady(hook: BotHook): void {
  readyHooks.push(hook);
}

/** Runs just before a replacement Bot is created after a disconnect. */
export function onBeforeReconnect(hook: () => void): void {
  reconnectHooks.push(hook);
}

// --- Safe listeners and timers ------------------------------------------

/**
 * Adds a listener that can't break the connection: errors (sync or async) are
 * logged instead of thrown, because mineflayer runs listeners inside its packet
 * handling and a throw there can stop packet processing.
 */
/** Anything with on/once: the Bot, bot.inventory, bot._client, Node emitters. */
type Listenable = {
  on: (event: any, listener: any) => unknown;
  once: (event: any, listener: any) => unknown;
};

export function listen(
  target: Listenable,
  event: string,
  handler: (...args: any[]) => unknown,
  once = false
): void {
  const guarded = (...args: unknown[]): void => {
    try {
      const result = handler(...args);
      if (result instanceof Promise) {
        result.catch((error) => console.error(`Listener for "${event}" failed:`, error));
      }
    } catch (error) {
      console.error(`Listener for "${event}" failed:`, error);
    }
  };
  if (once) target.once(event, guarded);
  else target.on(event, guarded);
}

// Cleanup to run when a connection ends: one "end" listener per connection
// instead of one per timer or reflex
const disposers = new WeakMap<Bot, Array<() => void>>();

/** Runs `dispose` once when this connection ends (stop a timer, drop a listener). */
export function onConnectionEnd(currentBot: Bot, dispose: () => void): void {
  let list = disposers.get(currentBot);
  if (!list) {
    const fresh: Array<() => void> = [];
    disposers.set(currentBot, fresh);
    currentBot.once("end", () => {
      for (const fn of fresh.splice(0)) {
        try {
          fn();
        } catch (error) {
          console.error("Connection cleanup failed:", error);
        }
      }
    });
    list = fresh;
  }
  list.push(dispose);
}

/** A repeating timer that stops automatically when this connection ends. */
export function everyWhileConnected(currentBot: Bot, ms: number, fn: () => unknown): void {
  const timer = setInterval(() => {
    try {
      const result = fn();
      if (result instanceof Promise) result.catch((error) => console.error("Timer task failed:", error));
    } catch (error) {
      console.error("Timer task failed:", error);
    }
  }, ms);
  onConnectionEnd(currentBot, () => clearInterval(timer));
}

// --- Chat ---------------------------------------------------------------------

// bot.chat and bot.whisper exist only once mineflayer's plugins load (after
// login). The Narrator (core/narrator.ts) installs itself here: it paces every
// line, so servers never kick the bot for spam.
const loginHooks: BotHook[] = [];

/** Runs for every new connection once it has logged in (chat is usable from then on). */
export function onLogin(hook: BotHook): void {
  loginHooks.push(hook);
}

/** Tells the chat hooks a line went out (the Narrator calls this). */
export function chatSent(text: string, whisperTo: string | null): void {
  notifyChatSent(text, whisperTo);
}

// --- Connection lifecycle -------------------------------------------------

// Reconnect with exponential backoff: 5s, 10s, 20s, 40s, then every 60s
const RECONNECT_BASE_DELAY_MS = 5000;
const RECONNECT_MAX_DELAY_MS = 60000;
let reconnectAttempts = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let stopped = false;
// In the world right now: from spawn until the connection ends
let online = false;

/** True while the bot is in the world (spawned, connection not ended). */
export function isOnline(): boolean {
  return online;
}

const connectionOptions = {
  host: SERVER_HOST,
  port: SERVER_PORT,
  username: BOT_USERNAME,
  auth: AUTH,
};

/** mineflayer refuses server versions it has no data for (e.g. 26.2+ on 4.39). */
function isUnsupportedVersion(error: Error): boolean {
  return /version .* is not supported|unsupported protocol version/i.test(error.message);
}

function createBot(): Bot {
  console.log(`Connecting to ${SERVER_HOST}:${SERVER_PORT} as ${connectionOptions.username}...`);
  const newBot = mineflayer.createBot(connectionOptions);
  // Many of its parts each listen once for a death or a spawned entity
  // (a toss listens a second): over Node's 10 is no leak, only a warning that
  // filled the log
  newBot.setMaxListeners(LISTENERS);

  // bot.chat/whisper exist only once mineflayer's plugins load (after login)
  newBot.once("login", () => {
    for (const hook of loginHooks) {
      try {
        hook(newBot);
      } catch (error) {
        console.error("Login hook failed:", error);
      }
    }
  });

  listen(newBot, "spawn", () => {
    online = true;
    reconnectAttempts = 0;
    for (const hook of readyHooks) hook(newBot);
  }, true);

  listen(newBot, "kicked", (reason) => console.error(`Bot was kicked: ${JSON.stringify(reason)}`));

  // Without an 'error' listener, connection errors would crash the process
  listen(newBot, "error", (error: Error) => {
    if (isUnsupportedVersion(error)) {
      console.error(
        `\nThis server's Minecraft version is not supported: ${error.message}\n` +
          `mineflayer 4.39 supports Minecraft up to 26.1. Open a world on 26.1 or older.\n`
      );
      stopped = true;
      process.exit(1);
    }
    console.error(`Bot error: ${error.message}`);
  });

  listen(newBot, "end", (reason) => {
    online = false;
    console.log(`Bot disconnected: ${reason}`);
    scheduleReconnect();
  });

  forwardEvents(newBot);
  for (const hook of createdHooks) hook(newBot);
  return newBot;
}

/** Turns this connection's raw mineflayer events into typed bus events. */
function forwardEvents(currentBot: Bot): void {
  // Unknown until the server's first health update: on login it reports the
  // health the bot had when it left, which is not damage taken now
  let lastHealth: number | null = null;
  // mineflayer's "spawn" also comes through a portal (the server sends the
  // world anew): that's no new connection and no death, and its tasks go on
  let spawned = false;
  let died = false;
  listen(currentBot, "spawn", () => {
    lastHealth = currentBot.health ?? null;
    const throughAPortal = spawned && !died;
    spawned = true;
    died = false;
    if (throughAPortal) {
      console.log(`Through a portal: now in the ${String(currentBot.game?.dimension ?? "?").replace(/^minecraft:/, "").replace(/_/g, " ")}.`);
      return;
    }
    emit("bot:spawned", { position: currentBot.entity?.position.clone() ?? null });
  });
  // A new world sent (a portal, or back from a death): mineflayer keeps
  // every player and mob of the old one in bot.entities, where they were
  // there. A player left behind stood "in the way" of its walls in the
  // Nether. They're dropped; the server sends what's near it now.
  const forgetTheOldWorld = (): void => {
    const own = currentBot.entity;
    for (const id of Object.keys(currentBot.entities)) if (currentBot.entities[id as unknown as number] !== own) delete currentBot.entities[id as unknown as number];
  };
  currentBot._client.on("respawn", forgetTheOldWorld);
  listen(currentBot, "death", () => {
    died = true;
    emit("bot:died", { position: currentBot.entity?.position.clone() ?? null });
  });
  listen(currentBot, "health", () => {
    const health = currentBot.health;
    if (lastHealth !== null && health < lastHealth) emit("bot:damaged", { amount: lastHealth - health, health });
    lastHealth = health;
  });
  listen(currentBot, "entityHurt", (entity: { id: number } | undefined, source: { id: number } | undefined) => {
    if (entity && source && entity.id === currentBot.entity?.id && source.id !== entity.id) emit("bot:hurtBy", { id: source.id });
  });
  listen(currentBot, "blockUpdate", (oldBlock: { name: string } | null, newBlock: { name: string; position: any } | null) => {
    if (!newBlock || oldBlock?.name === newBlock.name) return;
    emit("block:changed", {
      position: newBlock.position,
      from: oldBlock?.name ?? "unknown",
      to: newBlock.name,
      selfCaused: isSelfCaused(newBlock.position),
    });
  });
  // An item a player throws (Q, or dragging it out of the inventory) appears
  // at their hands; a mob's drop or a broken block's drop doesn't. That's how
  // a gift is told apart from the bot's own pickups.
  const thrownBy = new WeakMap<object, { player: object; username: string; at: number }>();
  // Death drops also start near the hands. Item spawns and the player's
  // death can arrive in either order, well before the bot picks anything up.
  const deaths = new WeakMap<object, number>();
  listen(currentBot, "entityDead", (player: { type: string }) => {
    if (player.type === "player") deaths.set(player, Date.now());
  });
  // Its own death drops start at its own hands too: with the owner beside it
  // at its door they were taken for gifts ("Got 2 stick, thanks!")
  let diedAt = 0;
  listen(currentBot, "death", () => {
    diedAt = Date.now();
  });
  listen(currentBot, "entitySpawn", (entity: { name?: string; position: { x: number; y: number; z: number } }) => {
    if (entity.name !== "item" || Date.now() - diedAt < 5_000) return;
    const own = currentBot.entity?.position.offset(0, 1.32, 0);
    for (const player of Object.values(currentBot.players)) {
      const p = player.entity;
      if (!p || p === currentBot.entity) continue;
      const hands = p.position.offset(0, 1.32, 0); // eye height minus 0.3: where thrown items start
      const d = hands.distanceTo(entity.position as typeof hands);
      if (d <= 1 && !(own && own.distanceTo(entity.position as typeof own) <= d)) {
        thrownBy.set(entity, { player: p, username: player.username, at: Date.now() });
        break;
      }
    }
  });
  listen(currentBot, "playerCollect", (collector: unknown, collected: { getDroppedItem?: () => Item | null }) => {
    if (collector !== currentBot.entity) return;
    const item = collected.getDroppedItem?.();
    if (!item) return;
    const source = thrownBy.get(collected);
    const died = source && deaths.get(source.player);
    const from = source && (died === undefined || Math.abs(died - source.at) > 1_000) ? source.username : null;
    emit("item:collected", { name: item.name, count: item.count, from });
  });
}

/** Schedules creation of a new bot instance after a backoff delay. */
function scheduleReconnect(): void {
  if (reconnectTimer || stopped) return; // A reconnect is already pending

  const delay = Math.min(RECONNECT_BASE_DELAY_MS * 2 ** reconnectAttempts, RECONNECT_MAX_DELAY_MS);
  reconnectAttempts++;
  console.log(`Reconnecting in ${delay / 1000}s (attempt ${reconnectAttempts})...`);

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    for (const hook of reconnectHooks) hook();
    bot = createBot();
  }, delay);
}

/** Creates the first connection. Call once, after registering hooks. */
export function connect(): void {
  bot = createBot();
}

/**
 * Disconnects and reconnects the bot with a fresh connection.
 * Resolves true once the new instance has spawned, false on timeout.
 */
export async function relogBot(reason: string, timeoutMs = 60000): Promise<boolean> {
  const oldBot = bot;
  oldBot.quit(reason); // Triggers 'end', which schedules the reconnect

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (bot !== oldBot && bot.entity) return true;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}
