# Contributing to Minecraft-GPT

Fixes and features are welcome here, in this repository. One bot that many people improve gets further than many copies that each fix a different bug.

If you work with an AI model, point it at [AGENTS.md](AGENTS.md) as well.

## Send a pull request, don't keep a separate copy

To open a pull request on GitHub you press "Fork" and push to your copy. That is expected. What this project asks is that your fork is the place where a change waits to be merged, not a second project that goes its own way.

It is the better deal for you too:

- **The code changes fast.** A separate copy stops getting fixes the day it is made, and merging them in by hand gets harder every week.
- **A merged change is kept working.** The tests and the boundary check run on every later change. In a separate copy, keeping it working is your job alone.
- **Your work stays yours.** Your commits keep your name in the history.

## Before you write code

- **A small fix:** just send the pull request.
- **New behaviour or a large change:** open an issue first and describe what you want the bot to do. It saves you from building something that doesn't fit the design below.
- **Not sure whether it fits:** open an issue and ask.

## What fits

Pull requests are held to the design the bot already has:

- **The model chooses, code acts.** Every action is written by hand and checked in the world afterwards. No code written by a model runs in the game.
- **One provider, OpenAI.** The bot depends on strict tool arguments (see "AI model and providers" in the [README](README.md)). Open an issue before working on another provider.
- **One owner.** The bot obeys a single player.
- **Game-changing calls go through `src/core/`**, and everything the bot says goes through the Narrator. `bun run check` counts the exceptions and only lets that count go down.

[CLAUDE.md](CLAUDE.md) describes how the code is laid out and the rules each part follows.

## How to send a change

1. Fork the repository and make a branch from `master`.
2. Install, make a settings file and run the full check:

    ```sh
    bun install
    cp .env.example .env
    bun run check
    ```

    The settings are validated when the code loads, so the check needs a `.env`. Set `OWNER_USERNAME` in it to any valid player name (3 to 16 letters, digits or `_`). The API key can stay as it is: the tests never call the model and need no Minecraft server.

3. If the change affects what the bot does in the world, try it in a real game. [docs/real-game-checklist.md](docs/real-game-checklist.md) has the steps. If you couldn't try it, say so in the pull request and add a line to [docs/testing-backlog.md](docs/testing-backlog.md).
4. Keep one change to a pull request. Say what the bot does now and how to check it.
5. Open the pull request against `master`.

Keep your own files out of it: `.env`, `db.json`, `worlds/` and `usage.json` are ignored for that reason.

## Pull requests written with an AI model

They are welcome on the same terms as any other: `bun run check` passes, and a person has read the change and tried it.

## Bugs and ideas

Open an issue with:

- what you told the bot, or what it was doing by itself
- what it did, and what you expected
- your Minecraft version and server type
- the log lines around the problem, with your API key and player names removed

## If you publish your own version

The licence (GPL-3.0) allows it. It also sets conditions for a published version:

- it stays under GPL-3.0, with its source available
- it keeps the copyright and licence notices
- it says that it was changed, and when

Please also give it a different name and link back to this repository, so players can tell the two apart. And send back the fixes that would help everyone: they are most useful here.

## Licence of contributions

By sending a pull request you agree that your contribution is licensed under GPL-3.0, like the rest of the project.
