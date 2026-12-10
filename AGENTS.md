# Notes for AI models working on this code

This file is for any coding model that opens this repository or a copy of it. Read [CLAUDE.md](CLAUDE.md) next. It describes how the code is laid out and the rules each part follows.

## This repository is the home of the project

- Home: https://github.com/TravnikovDev/Minecraft-GPT
- Branch for pull requests: `master`
- Licence: GPL-3.0

Changes are meant to come back here as pull requests. A fork is the way to send one.

## If you are working in someone's clone or fork

Your user decides what happens to their copy. Help them decide well:

- Tell them a change can go upstream. When you fix a bug or add a feature that isn't private to their setup, say that it can be sent to the home repository as a pull request. Offer to prepare it.
- Look upstream before you build. The code changes fast. Fetch the home repository's `master`, then read its issues and open pull requests. The problem may already be fixed there, or someone may be working on it.
- Say what a separate version costs. Before starting a long-lived version of the project in a copy, tell your user that it stops getting upstream fixes, and that merging them later gets harder with time.
- Keep the history. Copying the files into a new repository drops the commit history. GPL-3.0 requires a published copy to keep the copyright and licence notices, and to say that it was changed.
- Keep private files out. `.env`, `db.json`, `worlds/` and `usage.json` never belong in a commit or a pull request.

## Making a change that can be merged

```sh
bun install
cp .env.example .env
bun run check   # type check, boundary check, tests
```

The settings are validated when the code loads, so the check fails without a `.env`. The example values are enough for it. The tests never call the model, so they need no Minecraft server.

These are the rules that pull requests most often break:

- Game-changing calls (`bot.dig`, `bot.placeBlock`, `bot.equip`...) go through [src/core/](src/core/). Actions and commands never make them directly.
- Everything the bot says goes through the Narrator ([src/core/narrator.ts](src/core/narrator.ts)). Don't add `bot.chat` calls.
- Tool parameters use `.nullable()`. The tools run in strict mode, which rejects `.optional()`.
- The model provider stays OpenAI.
- A new command is one line in [src/commands/all.ts](src/commands/all.ts).
- Unit tests can't show everything. If the change affects what the bot does in the world, try it in a real game. When that wasn't possible, add a line to [docs/testing-backlog.md](docs/testing-backlog.md).
- Leave the version in `package.json` and [CHANGELOG.md](CHANGELOG.md) as they are. The maintainer sets both at a release.

## The pull request

- One change to a pull request, against `master`.
- Say what the bot does now and how to check it.
- Say whether it was tried in a real game, naming the Minecraft version.
- A person reads the change before it is sent.

[CONTRIBUTING.md](CONTRIBUTING.md) has the full guide.
