# Real-game checklist

Steps to try the bot in a real Minecraft world. Unit tests can't show everything: which way a block faces, how a walk goes over real land, what a mob does. Run the parts your change touches; parts 1 and 2 take about ten minutes.

What was built and not yet seen working in a game is listed in the [testing backlog](testing-backlog.md).

## Setup

- [ ] **Version.** Use Minecraft Java **1.20.4**, the version the bot is developed and played on. mineflayer 4.39 connects to 1.8 up to 26.1; other versions are less tried.
- [ ] **A world you can lose.** The bot digs, builds and cuts trees. Don't try a change in a world you care about.
- [ ] **How the bot joins.** A local server with `online-mode=false`, or a single-player world opened to LAN, with `AUTH=offline`. A server in online mode needs `AUTH=microsoft` and an account for the bot.
- [ ] **`.env` is filled in** (see `.env.example`): `OPENAI_API_KEY`, `OWNER_USERNAME` (your exact Minecraft name), `SERVER_HOST`, `SERVER_PORT`, `AUTH`. A missing or wrong value stops the bot with a message that names it.
- [ ] **Start the bot:** `bun run src/index.ts`. The log prints `Owner: <your name>` and `Bot spawned and initialized successfully (Minecraft <version>, MinecraftGPT <version>)`.
- [ ] **Orders only?** Left alone for 30 seconds the bot starts its own life. To try single orders, say "stay with me" in chat, or start it with `AUTONOMY=off`.
- [ ] **Separate memory.** The bot keeps one memory file per world in `worlds/`. To keep a trial apart from your usual bot, start it with `DB_PATH` and `USAGE_PATH` set to files in another folder.

## 1. Orders that need no model

These are answered in code, so they work at once and without internet.

| # | Do this | Expect |
|---|---|---|
| 1 | Another player types "come here" | The bot ignores it; the log says `Ignoring chat from ...` |
| 2 | You type `status` | An instant reply: what it is doing, its health and food, its version. No model call in the log |
| 3 | You type `come here` | "Coming!", and it walks to you |
| 4 | You type `follow me`, then walk around | It says it is following and keeps up, through doors too |
| 5 | You type `stop` | It stands still within about a second, and no chore starts again for about a minute |
| 6 | You type `where are you` | The place in words (its shelter, a field, which floor of its mine), not only coordinates |
| 7 | Out of its sight, type your coordinates as `X Y Z` | It sets off to them |

## 2. Orders through the model

| # | Do this | Expect |
|---|---|---|
| 1 | "gather 3 wood" | It cuts 3 logs and reports it |
| 2 | "craft a stone pickaxe" | It makes what is missing (planks, sticks, a table) and then the pickaxe |
| 3 | "gather 10 wood", then `stop` after a few seconds | It stops at once, with no late "failed" message |
| 4 | "collect 5 iron" | A question back ("Did you mean ...?"); answer "iron ore" and it mines |
| 5 | "craft dimond sword" (a typo) | It asks whether you meant a diamond sword |
| 6 | "give me half your coal" | Half of what it carries, thrown to you |
| 7 | An order that can't be done (craft something impossible) | It says why, once, and moves on. No repeated tries in the log |

## 3. Its own life

Start in a new world and leave it alone. Each job shows in the log as `Task started: ...` and `Task ended: ...`.

| # | Watch for | Expect |
|---|---|---|
| 1 | The first minute | It greets you, waits 30 seconds for an order, then starts by itself |
| 2 | The first game day | In order: wooden tools, a shelter dug into the ground, stone tools, chests with a furnace and a table, a bed |
| 3 | The first night | It works on until something attacks it, then goes to its shelter. It sleeps at least every second night |
| 4 | The next days | A mine by stairs down from its shelter, a first field with a fence, coal and torches, then iron |
| 5 | Ask "what's your plan" and "status" on any day | A plan for the day in its own words, and what it is doing now |
| 6 | Give it an order while it works on its own | It does your order first and goes back to its work afterwards |

## 4. Staying alive

| # | Do this | Expect |
|---|---|---|
| 1 | Lead a creeper to it | It hits and steps back, or runs when it has no weapon |
| 2 | Let it fall into deep water | It swims up for air and gets to land |
| 3 | Let mobs hurt it at night | It fights what it can reach, backs off when badly hurt and eats |
| 4 | Let it die away from home | It respawns and goes back for its things at once |
| 5 | Restart your server while it is online | The log shows `Reconnecting in ...` and it rejoins by itself |

## 5. Memory

| # | Do this | Expect |
|---|---|---|
| 1 | Stop the bot and start it again | The log says `Memory: world <id> (remembered, ...)`; it knows its home, its chests and its mine |
| 2 | Ask "where is your iron" | It names the chest or the place, at any distance |
| 3 | Start it in another world | A new memory file for that world; the first one is untouched |

## With a pull request

Say which rows you ran, on which Minecraft version, and what you saw where it differed. For anything you built and could not try, add a line to the [testing backlog](testing-backlog.md).
