# Minecraft-GPT

An AI companion for Minecraft Java Edition. The bot joins your server as a player, takes orders from its owner in chat, and left alone lives its own life: it builds a shelter, digs a mine, farms, and works its way from wooden tools to diamonds.

Website and docs: [minecraft-gpt.com](https://minecraft-gpt.com) ([docs](https://minecraft-gpt.com/docs/)).

This project was inspired by [mindcraft](https://github.com/kolbytn/mindcraft). The main differences:

- One AI provider: OpenAI.
- Written in TypeScript on Bun, with Zod schemas for everything the model sends back.
- No AI-written code. Every action is written by hand and checked in the world afterwards; the model only chooses which action to take.
- The author (Roman Travnikov) is not an experienced Minecraft player, so the bot is designed to play like a beginner exploring the world.

## What it does

- **Lives its own life.** With no orders, it follows a ladder of milestones: wooden tools, a shelter, a bed, a farm, a mine, iron, diamonds. At night it goes to its shelter.
- **Listens to one owner.** Only the player in `OWNER_USERNAME` is obeyed. "stop", "come", "follow me" and "status" are handled in code with no model call, so they work at once.
- **Understands plain chat.** Any other message goes to the model, which picks one of the bot's commands (see `src/commands/`) and fills in its arguments.
- **Digs a planned mine.** Stairs down from its shelter, a floor every 10 blocks, four 50-block tunnels a floor, and ore mined as it is uncovered. See [docs/mining.md](docs/mining.md).
- **Stays alive.** Reflexes for creepers, drowning, falling gravel and fights; it eats, wears armor, and goes back for its things after a death.
- **Takes a job.** Guard, farmer, miner, hauler or builder, until told it is off duty.
- **Plans its day.** It keeps a diary, and the model plans each day from it, inside a monthly spending cap you set.

Still in testing: the road through the Nether to the End (`src/skills/endgame/`). Planned: a one-click app, and several bots working together.

## Setup

### What you need

- [Bun](https://bun.sh/) 1.3 or later (Bun loads `.env` automatically; Node.js is not required)
- A Minecraft Java Edition server, version 1.8 to 26.1 (supported by mineflayer 4.39)
- An OpenAI API key (see [AI model and providers](#ai-model-and-providers))

### Install

1. **Clone the repository**:

    ```sh
    git clone https://github.com/TravnikovDev/Minecraft-GPT.git
    cd Minecraft-GPT
    ```

2. **Install dependencies**:

    ```sh
    bun install
    ```

3. **Make your settings file** from the example and fill it in:

    ```sh
    cp .env.example .env
    ```

    ```sh
    OPENAI_API_KEY=your_openai_api_key
    OWNER_USERNAME=YourName            # your Minecraft name: the only player the bot obeys
    BOT_USERNAME=MinecraftGPT
    SERVER_HOST=localhost
    SERVER_PORT=25565
    AUTH=offline                       # or "microsoft" for a real account login
    ```

    `.env.example` lists the other settings: `LLM_MONTHLY_CAP_USD` (the most the bot may spend on the model in a month), `SERVER_AUTOMATION` (`forbidden` on servers that don't allow bots to act on their own) and `SERVER_CHAT_SPACING_MS`. All settings are validated at start (`src/config/env.ts`); the bot exits with a clear message when one is missing or wrong.

4. **Start the bot**, with your server running:

    ```sh
    bun run src/index.ts
    ```

    It joins, greets its owner and waits 30 seconds for an order; with none, it starts its own life. Say "stay with me" in chat to turn that off.

## Development

```sh
bun run tsc     # type check
bun run test    # tests
bun run check   # type check, boundary check and tests
```

`CLAUDE.md` describes how the code is laid out.

## AI model and providers

The bot uses OpenAI's `gpt-6-luna`, and `gpt-6.2-sol` to design and furnish the houses it builds (`src/building/architect.ts`, a request each; at most 15% of the monthly cap). Chat goes through the Chat Completions API (`src/managers/aiManager.ts`): every command is sent to the model as a tool, and the model picks one per message. Day plans and the weekly lessons go through the Responses API with reasoning (`src/planner/`).

The bot depends on **strict tool arguments**. Tool definitions are built with `zodFunction` from `openai/helpers/zod`, which sets `strict: true` so the model's arguments always match each command's Zod schema.

### Why not OpenRouter?

[OpenRouter](https://openrouter.ai) is OpenAI-compatible: the `openai` SDK works by changing `baseURL`, and most models accept the same `tools` format. It is **not used** because strict tool arguments are not guaranteed there:

- `strict: true` is enforced only by OpenAI models.
- For Anthropic models, OpenRouter strips `strict` unless a beta header is sent.
- Other providers may treat the schema as a suggestion and return arguments that don't match it.
- If the selected provider doesn't support tools, the tools are silently dropped and the model replies with plain text. To prevent this, send `provider: { require_parameters: true }` with the request.

Routing OpenAI models through OpenRouter would keep strict mode working. That only adds a 5.5% credit fee and an extra network hop, and doesn't make any other model usable. Revisit this if OpenRouter starts enforcing `strict` for all tool-capable providers.

## Contributing

Fixes and features are welcome here, as pull requests. A fork is the way to send one; please don't keep a separate version of the bot when the change would help everyone. The code changes fast, and a separate copy falls behind quickly.

- [CONTRIBUTING.md](CONTRIBUTING.md): what fits, and how to send a change.
- [AGENTS.md](AGENTS.md): the same for AI models working on this code.

## License

This project is licensed under the GNU General Public License v3.0. See the LICENSE file for details.

## Acknowledgements

- **Mineflayer** for the Minecraft bot framework.
- **OpenAI** for the model API.
- **Bun** for the JavaScript runtime.

## Contact

For any inquiries, please contact [roman@travnikov.com](mailto:roman@travnikov.com).
