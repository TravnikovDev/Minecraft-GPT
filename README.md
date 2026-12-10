# Minecraft-GPT

An autonomous AI companion for Minecraft Java Edition. The bot joins your server as a player, plays the game by itself and takes orders from its owner in chat. Left alone, it lives in your world for weeks: it digs a mine, farms, designs and builds its own houses, joins them with roads, and works its way from wooden tools toward the Ender Dragon.

<p align="center">
  <img src="docs/images/castle.webp" alt="A grey stone castle with a tall tower, an arched gate, wooden window bars and a flower bed, standing on a block of grassy ground." width="48%">
  <img src="docs/images/keep.webp" alt="A dark stone keep around a small courtyard, with white-topped battlements and a wheat field beside it." width="48%">
</p>
<p align="center"><em>Two buildings the bot designed and built by itself.</em></p>

Website and docs: [minecraft-gpt.com](https://minecraft-gpt.com) ([docs](https://minecraft-gpt.com/docs/)). What changed in each version: [CHANGELOG.md](CHANGELOG.md).

## What it does

- **Lives its own life.** With no orders, it follows a ladder of milestones: wooden tools, a shelter, a bed, fields, a mine, iron and diamonds, then a Nether portal, a fortress and blaze rods. In between it does chores: it fishes, cooks, plants trees and keeps its chests in order.
- **Builds a settlement.** Its first building goes up after 10 game days, and another every 20: homes, a smithy, a storehouse, a library, a watchtower, a castle for its valuables. A stronger model designs each one for the place and for what is in stock; code works out the materials, builds it layer by layer and furnishes it. Paths join the doors, bridges cross the water where the way round is long, and a square with a campfire sits in the middle.
- **Digs a planned mine.** Stairs down from its shelter, the first floor 20 steps down and one every 15 blocks below it, four 50-block tunnels a floor, with a sign on every floor and chests from the second down. Ore is mined as it is uncovered, and caves, water and lava its tunnels meet are closed off. See [docs/mining.md](docs/mining.md).
- **Listens to one owner.** Only the player in `OWNER_USERNAME` is obeyed. "stop", "come", "follow me", "status", "where are you" and coordinates to walk to are handled in code with no model call, so they work at once.
- **Understands plain chat.** Any other message goes to the model, which picks one of the bot's commands (see the [command reference](https://minecraft-gpt.com/docs/commands/)) and fills in its arguments.
- **Plans its day.** It keeps a diary. The model plans each day from it and writes down its lessons once a game week, inside a monthly spending cap you set.
- **Stays alive.** Reflexes for creepers, drowning, falling gravel and fights; it eats, keeps its best tools and armour on, raises its shield, and goes back for its things after a death. It keeps clear of ocean monuments, pillager patrols and sculk sensors.
- **Keeps you company.** It goes to bed when you do, fights whatever attacks you, and takes a job when you give it one: guard, farmer, miner, hauler or builder.
- **Goes to the Nether.** It makes obsidian from the lava under its mine, builds a portal near home and a base round the far side, tunnels to a fortress and takes blaze rods there. With diamond armour it also sets up an enchanting table with bookshelves and enchants its gear.

<p align="center">
  <img src="docs/images/mine.webp" alt="The ground cut open: a long staircase runs down from the surface past nine floors of tunnels, with torches along the way." width="80%">
</p>
<p align="center"><em>Its mine, cut open: the stairs run down past every floor.</em></p>

## Where it stands

The goal is a companion you play with that can also do everything by itself. The work comes in two stages:

1. **Now: the basics.** The bot learns to play through the whole game on its own. Each stretch of the game it gets through adds things it can do and tries them in a real world. So far it has reached the Nether fortress and its blaze rods. Eyes of ender and the way to the stronghold are newer and less tried, and the End is switched off for now.
2. **Next: a real companion.** With those actions in place, the work turns to playing well alongside you.

Also planned: a one-click app, and several bots working together.

## How it differs

This project was inspired by [mindcraft](https://github.com/mindcraft-bots/mindcraft). The main differences:

- **No AI-written code.** Every action is written by hand and checked in the world afterwards; the model only chooses which action to take.
- **Made for a long life on a small budget.** The model plans the day and code does the work. Past the monthly cap the bot makes no more model calls until the next month.
- **One AI provider:** OpenAI (see [AI model and providers](#ai-model-and-providers)).
- **TypeScript on Bun**, with Zod schemas for everything the model sends back.

## Setup

### What you need

- [Bun](https://bun.sh/) 1.3 or later (Bun loads `.env` automatically; Node.js is not required)
- A Minecraft Java Edition server, version 1.8 to 26.1 (what mineflayer 4.39 supports). The bot is developed and played on 1.20.4; other versions are less tried.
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

    `.env.example` lists the other settings: `LLM_MONTHLY_CAP_USD` (the most the bot may spend on the model in a month), `SERVER_AUTOMATION` (`forbidden` on servers that don't allow bots to act on their own) and `SERVER_CHAT_SPACING_MS`. One more is read when set: `AUTONOMY=off` makes the bot wait for orders by default. All settings are validated at start (`src/config/env.ts`); the bot exits with a clear message when one is missing or wrong.

4. **Start the bot**, with your server running:

    ```sh
    bun run src/index.ts
    ```

    It joins, greets its owner and waits 30 seconds for an order; with none, it starts its own life. Say "stay with me" in chat to turn that off.

### What to expect

On its first day the bot makes tools, digs a shelter and gets a bed. The mine and the fields follow in the next days, and its first building after 10 game days (a game day is 20 minutes). It works on at night until something attacks it, and sleeps at least every second night.

Say "status" at any time to hear what it is doing and which version it runs. It also answers questions about its plan, its diary and what it has spent on the model.

## Development

```sh
bun run tsc     # type check
bun run test    # tests
bun run check   # type check, boundary check and tests
```

The check needs a `.env`; a copy of `.env.example` is enough, as the tests never call the model and need no server.

- [How it's built](https://minecraft-gpt.com/docs/architecture/): the folders, the arbiter, reflexes, primitives and memory.
- [CLAUDE.md](CLAUDE.md): the rules each part of the code follows, in detail.
- [docs/mining.md](docs/mining.md) and [docs/tool-speeds.md](docs/tool-speeds.md): the mine's layout, and how fast each tool works.
- [CHANGELOG.md](CHANGELOG.md): a batch of changes ends in a new version; the middle number goes up with new things the bot does, the last with fixes only.

## AI model and providers

The bot uses OpenAI's `gpt-6-luna` for chat, day plans and its weekly lessons, and `gpt-6.2-sol` to design the buildings it puts up (`src/building/architect.ts`; at most 15% of the monthly cap). Chat goes through the Chat Completions API (`src/managers/aiManager.ts`): every command is sent to the model as a tool, and the model picks one per message. Day plans and the weekly lessons go through the Responses API with reasoning (`src/planner/`).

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
