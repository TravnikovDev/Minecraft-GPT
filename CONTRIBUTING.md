# Contributing to Minecraft-GPT

Fixes and new features are welcome in this repository. One bot that many people improve gets further than many copies that each fix a different bug.

If you work with an AI model, point it at [AGENTS.md](AGENTS.md) too.

## Send a pull request

To open a pull request on GitHub you press "Fork", then push to your copy. That is expected. This project asks one thing of a fork: use it as the place where your change waits to be merged. Please don't grow it into a second project.

A pull request is the better deal for you too:

- The code changes fast. A separate copy stops getting fixes the day it is made. Merging them in by hand gets harder every week.
- A merged change is kept working. The tests and the boundary check run on every later change. In a separate copy, that work falls to you alone.
- Your work stays yours. Your commits keep your name in the history.

## Before you write code

A small fix needs no discussion: send the pull request.

For new behaviour or a large change, open an issue first and describe what you want the bot to do. An issue saves you from building something that doesn't fit the design below. Unsure whether an idea fits? Open an issue to ask.

## What fits

Pull requests are held to the design the bot already has:

- The model chooses, code acts. Every action is written by hand, then checked in the world afterwards. No code written by a model runs in the game.
- OpenAI is the one provider. The bot depends on strict tool arguments (see "AI model and providers" in the [README](README.md)). Open an issue before working on another provider.
- The bot obeys a single player, its owner.
- Game-changing calls go through [src/core/](src/core/). Everything the bot says goes through the Narrator. `bun run check` counts the exceptions to both rules. That count may only go down.

[CLAUDE.md](CLAUDE.md) describes how the code is laid out and the rules each part follows.

## How to send a change

1. Fork the repository, then make a branch from `master`.
2. Install, make a settings file, then run the full check:

    ```sh
    bun install
    cp .env.example .env
    bun run check
    ```

    The settings are validated when the code loads, so the check needs a `.env`. The example values are enough for it. The tests never call the model, so they need no Minecraft server.

3. If the change affects what the bot does in the world, try it in a real game. [docs/real-game-checklist.md](docs/real-game-checklist.md) has the steps. If you couldn't try it, say so in the pull request and add a line to [docs/testing-backlog.md](docs/testing-backlog.md).
4. Keep one change to a pull request. Say what the bot does now and how to check it.
5. Open the pull request against `master`.

Keep your own files out of the pull request. `.env`, `db.json`, `worlds/` and `usage.json` are ignored by git for that reason.

The maintainer sets the version number in `package.json` and writes the [CHANGELOG.md](CHANGELOG.md) entry when a batch of changes is released. Leave both as they are.

## Pull requests written with an AI model

They are welcome on the same terms as any other. `bun run check` passes. A person has read the change and tried it.

## Bugs and ideas

Open an issue with:

- what you told the bot, or what it was doing by itself
- what it did, and what you expected
- your Minecraft version and the kind of server
- the log lines around the problem, with your API key and any player names removed

## If you publish your own version

The licence (GPL-3.0) allows it. It sets conditions for a published version:

- it stays under GPL-3.0, with its source available
- it keeps the copyright and licence notices
- it says that it was changed, and when

Please give it a different name and link back to this repository, so players can tell the two apart. Fixes that would help everyone are most useful here, so please send them back.

## Licence of contributions

By sending a pull request you agree that your contribution is licensed under GPL-3.0, like the rest of the project.
