# Real-game checklist

These are the steps to try the bot in a real Minecraft world. Unit tests can't show which way a block faces, how a walk goes over real land, or what a mob does. Run the parts your change touches. Parts 1 and 2 take about ten minutes.

The [testing backlog](testing-backlog.md) lists what was built so far without being seen working in a game.

## Setup

- [ ] Use Minecraft Java 1.20.4, the version the bot is developed on. mineflayer 4.39 connects to versions 1.8 up to 26.1. Other versions are less tried.
- [ ] Use a world you can lose. The bot digs, builds and cuts trees.
- [ ] Give the bot a way in. A local server with `online-mode=false` works with `AUTH=offline`. So does a single-player world opened to LAN. A server in online mode needs `AUTH=microsoft` and an account for the bot.
- [ ] Fill in `.env` (see `.env.example`): `OPENAI_API_KEY`, `OWNER_USERNAME` (your exact Minecraft name), `SERVER_HOST`, `SERVER_PORT`, `AUTH`. A missing value stops the bot with a message that names it. So does a wrong one.
- [ ] Start the bot with `bun run src/index.ts`. The log prints `Owner: <your name>`, then `Bot spawned and initialized successfully (Minecraft <version>, MinecraftGPT <version>)`.
- [ ] To try single orders, say "stay with me" in chat, or start the bot with `AUTONOMY=off`. Left alone for 30 seconds, it starts its own life.
- [ ] The bot keeps one memory file per world in `worlds/`. To keep a trial apart from your usual bot, start it with `DB_PATH` pointing to a file in another folder. Set `USAGE_PATH` the same way.

## 1. Orders that need no model

These are answered in code, so they work at once, even without internet.

| # | Do this | Expect |
|---|---|---|
| 1 | Another player types "come here" | The bot ignores it; the log says `Ignoring chat from ...` |
| 2 | You type `status` | An instant reply: what it is doing, its health, its food and its version. The log shows no model call |
| 3 | You type `come here` | "Coming!", and it walks to you |
| 4 | You type `follow me`, then walk around | It says it is following, then keeps up, through doors too |
| 5 | You type `stop` | It stands still within about a second. No chore starts again for about a minute |
| 6 | You type `where are you` | The place in words: its shelter, a field, which floor of its mine |
| 7 | Out of its sight, type your coordinates as `X Y Z` | It sets off to them |

## 2. Orders through the model

| # | Do this | Expect |
|---|---|---|
| 1 | "gather 3 wood" | It cuts 3 logs, then reports it |
| 2 | "craft a stone pickaxe" | It makes what is missing (planks, sticks, a table), then the pickaxe |
| 3 | "gather 10 wood", then `stop` after a few seconds | It stops at once, with no late "failed" message |
| 4 | "collect 5 iron" | A question back ("Did you mean ...?"). Answer "iron ore" to see it mine |
| 5 | "craft dimond sword" (a typo) | It asks whether you meant a diamond sword |
| 6 | "give me half your coal" | Half of what it carries, thrown to you |
| 7 | An order that can't be done (craft something impossible) | It says why once, then moves on. The log shows no repeated tries |

## 3. Its own life

Start in a new world, then leave the bot alone. Each job shows in the log as `Task started: ...`, later as `Task ended: ...`.

| # | Watch for | Expect |
|---|---|---|
| 1 | The first minute | It greets you, waits 30 seconds for an order, then starts by itself |
| 2 | The first game day | In order: wooden tools, a shelter dug into the ground, stone tools, chests, a furnace, a crafting table, a bed |
| 3 | The first night | It works on until something attacks it, then goes to its shelter. It sleeps at least every second night |
| 4 | The next days | A mine by stairs down from its shelter, a first field with a fence, coal for torches, then iron |
| 5 | Ask "what's your plan" on any day, then "status" | A plan for the day in its own words, then what it is doing now |
| 6 | Give it an order while it works on its own | It does your order first, then goes back to its work |

## 4. Staying alive

| # | Do this | Expect |
|---|---|---|
| 1 | Lead a creeper to it | It hits, then steps back. With no weapon it runs |
| 2 | Let it fall into deep water | It swims up for air, then gets to land |
| 3 | Let mobs hurt it at night | It fights what it can reach. Badly hurt, it backs off to eat |
| 4 | Let it die away from home | It respawns, then goes back for its things at once |
| 5 | Restart your server while it is online | The log shows `Reconnecting in ...`, then it rejoins by itself |

## 5. Memory

| # | Do this | Expect |
|---|---|---|
| 1 | Stop the bot, then start it again | The log says `Memory: world <id> (remembered, ...)`. It knows its home, its chests and its mine |
| 2 | Ask "where is your iron" | It names the chest or the place, at any distance |
| 3 | Start it in another world | A new memory file for that world. The first file is untouched |

## With a pull request

Say which rows you ran, naming the Minecraft version. Where the bot did something else, say what you saw. For anything you built without trying it, add a line to the [testing backlog](testing-backlog.md).
