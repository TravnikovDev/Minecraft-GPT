# Notes for AI models working on this code

This file is for any coding model that works on this repository: the maintainer's own agent, or one working in a clone or a fork. Codex, Cursor and similar tools read it first.

## Read these first

1. `AGENTS.local.md`, if it exists in your checkout. It is not in git. It holds the maintainer's private working rules and the setup of this machine, and it comes before everything below.
2. [CLAUDE.md](CLAUDE.md), in full, before you change how the bot behaves. Despite its name it is the design reference for every agent, not only Claude. Each rule there names the file and the function that carries it out. Treat those rules as binding.
3. [README.md](README.md) for what the bot does, then [CHANGELOG.md](CHANGELOG.md) for where it stands.

## The project in short

Minecraft-GPT is an autonomous AI companion for Minecraft Java Edition, built on mineflayer. The work has two stages. Today the bot learns to play through the whole game by itself, which builds up the actions it can do. After that the work turns to playing well alongside its owner.

The design in one paragraph: the model chooses, code acts. Every action is written by hand and checked in the world afterwards. The model plans the day from the bot's diary, answers chat by picking a command, and designs buildings. It is never in a real-time loop. Everything the bot does is a task in one arbiter with priority buckets (`src/core/arbiter.ts`). Game-changing calls go through `src/core/`. Getting any item goes through one planner (`acquire` in `src/skills/acquire.ts`). Memory is one JSON file per world in `worlds/`.

- Runtime: Bun 1.3 or later, TypeScript, Zod.
- Game: Minecraft Java 1.20.4. The bot is developed on that version. mineflayer 4.39 connects to 1.8 up to 26.1, with the others less tried.
- Model provider: OpenAI only. The tools run in strict mode (see "AI model and providers" in the README).

## Commands

```sh
bun install
cp .env.example .env    # the example values are enough for the check
bun run check           # type check, boundary check, tests
bun run src/index.ts    # start the bot (needs a real key and a server)
```

The settings are validated when the code loads, so even the check fails without a `.env`. The tests never call the model and need no Minecraft server.

`scripts/checkBoundaries.ts` counts direct game-changing calls outside `src/core/` (`bot.dig`, `bot.placeBlock`, `bot.chat`...). That count may only go down. After removing some, freeze the new count with `bun run scripts/checkBoundaries.ts --update`.

## How work is done here

- Find the cause first. Read the bot's log around the problem, then follow the real code path, including any mineflayer plugin that writes the same state (the pathfinder's movements, the held item). A guess from geometry is not a cause.
- Change the code, then keep [CLAUDE.md](CLAUDE.md) in step. A change of behaviour gets its sentence there, naming the function, in the same commit or the one right after. CLAUDE.md is written in plain words about what the bot does.
- Tests are kept for what is critical: losing saved memory, spending money, the bot dying, the bot freezing. Don't add a test with every fix, and don't grow the suite. Run `bun run check` once before a push.
- Unit tests can't show which way a block faces or how a walk goes over real land. Say "fixed in code, not yet seen in the game" until a real game has run through it. Something that goes wrong only after the bot has run a while can be state the process builds up: watch past the point where it failed before calling it fixed.
- For anything built and not yet seen in a game, add a line at the end of [docs/testing-backlog.md](docs/testing-backlog.md), under "New entries". [docs/real-game-checklist.md](docs/real-game-checklist.md) has the steps for trying the bot in a game.
- A batch of changes ends in a new version, set by the maintainer: `version` in `package.json`, an entry in [CHANGELOG.md](CHANGELOG.md), a git tag `vX.Y.Z`. The middle number goes up for new things the bot does, the last number for fixes.
- New features are side quests unless the maintainer says they are part of the main line. Nothing new may cut in on a task the bot is running.
- A wish written into a prompt is a preference ("first", "mostly"), not a hard rule ("never", "always"), unless those words were used.

## Rules that changes most often break

- Game-changing calls (`bot.dig`, `bot.placeBlock`, `bot.equip`...) go through [src/core/](src/core/). Actions and commands never make them directly.
- Everything the bot says goes through the Narrator ([src/core/narrator.ts](src/core/narrator.ts)). Don't add `bot.chat` calls.
- Every number for what the bot keeps or stops collecting lives in `src/core/limits.ts`. Never put one anywhere else.
- Tool parameters use `.nullable()`. The tools run in strict mode, which rejects `.optional()`.
- A new command is one line in [src/commands/all.ts](src/commands/all.ts). Command modules load `skills/curriculum` and other commands with `await import(...)`, since a static import closes a cycle through the registry.
- Never subclass `Set` or `Map`. Bun spreads a real Set by its own cells once the code is hot, skipping an overridden iterator.
- Looking over a lot of land goes a chunk at a time (`src/core/chunks.ts`). One wide `findBlocks` freezes the bot.
- Change the mine's record with `patchMine` or `patchArm` on the newest record, never by saving a copy read earlier.
- The model provider stays OpenAI.

## Commits and pushes

This repository is public, and everything committed is published under the maintainer's name.

- A commit message says what the code does now, in a line or a short list. For example: "Plans let the running step finish; a finished plan waits for the next one". Leave out who asked, when it was seen, what it cost.
- A code comment gives the reason as a property of the game or the design, such as "mobs behind rock can't reach it, so they don't count".
- Never commit personal details: names of players, dates of game sessions, spending, lines copied from the bot's log, local paths, email addresses.
- Stage files by path, one at a time. Never `git add -A`, `git add .` or `git commit -a`: other work may be going on in the same folder.
- Never commit `.env`, `db.json`, `worlds/`, `usage.json`, `capture/`, `reports/` or `private/`.
- The default branch is `master`.
- Docs are written in plain sentences: no bold labels, no em dashes, ordinary words.

## If you are working in someone's clone or fork

Your user decides what happens to their copy. Help them decide well:

- When you fix a bug or add a feature that isn't private to their setup, say that it can go to the home repository, https://github.com/TravnikovDev/Minecraft-GPT, as a pull request. Offer to prepare it.
- Fetch the home repository's `master` before you build. Read its issues and open pull requests: the problem may already be fixed there.
- Before starting a long-lived version of the project in a copy, tell your user that it stops getting upstream fixes. Merging them later gets harder with time.
- Copying the files into a new repository drops the history. GPL-3.0 requires a published copy to keep the copyright and licence notices, and to say that it was changed.

A pull request has one change, against `master`. It says what the bot does now, how to check it, and whether it was tried in a real game on which Minecraft version. A person reads it before it is sent. [CONTRIBUTING.md](CONTRIBUTING.md) has the full guide.
