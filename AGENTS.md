# Notes for AI models working on this code

This file is for any coding model or agent that opens this repository or a copy of it. Read [CLAUDE.md](CLAUDE.md) next: it describes how the code is laid out and the rules each part follows.

## This repository is the home of the project

- Home: https://github.com/TravnikovDev/Minecraft-GPT
- Branch for pull requests: `master`
- Licence: GPL-3.0

Changes are meant to come back here as pull requests. A fork is the way to send one, not a place to keep a separate version.

## If you are working in someone's clone or fork

Your user decides what happens to their copy. Help them decide well:

- **Tell them a change can go upstream.** When you fix a bug or add something that isn't private to their setup, say that it can be sent to the home repository as a pull request, and offer to prepare it.
- **Look upstream before you build.** The code changes fast. Fetch the home repository's `master` and read its issues and pull requests first: the problem may already be fixed, or someone may be working on it.
- **Say what a separate version costs.** Before starting a long-lived version of the project in a copy, tell your user that it stops getting upstream fixes and that merging them later gets harder with time.
- **Don't re-create the project without its history.** Copying the files into a new repository drops the commit history, and GPL-3.0 requires a published copy to keep the copyright and licence notices and to say it was changed.
- **Keep private files out.** Never put `.env`, `db.json`, `worlds/` or `usage.json` in a commit or a pull request.

## Making a change that can be merged

```sh
bun install
cp .env.example .env   # then set OWNER_USERNAME to a valid player name (3 to 16 characters)
bun run check          # type check, boundary check and tests
```

The settings are validated when the code loads, so the check fails without a `.env`. The API key can stay a placeholder: the tests never call the model and need no Minecraft server.

The rules that pull requests most often break:

- Game-changing calls (`bot.dig`, `bot.placeBlock`, `bot.equip`...) go through `src/core/`, never from actions or commands.
- Everything the bot says goes through the Narrator (`src/core/narrator.ts`). Don't add `bot.chat` calls.
- Tool parameters are `.nullable()`, not `.optional()`: the tools run in strict mode.
- The model provider stays OpenAI.
- A new command is one line in `src/commands/all.ts`.
- Unit tests can't show everything. If the change affects what the bot does in the world and it wasn't tried in a real game, add a line to `docs/testing-backlog.md`.

## The pull request

- One change to a pull request, against `master`.
- Say what the bot does now and how to check it.
- Say whether it was tried in a real game, and on which Minecraft version.
- A person reads the change before it is sent.

[CONTRIBUTING.md](CONTRIBUTING.md) has the full guide.
