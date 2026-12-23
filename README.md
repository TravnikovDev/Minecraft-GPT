# Minecraft-GPT

Minecraft-GPT is an autonomous AI companion for Minecraft Java Edition. The bot joins your server as a player, plays the game by itself and takes orders from its owner in chat. Left alone, it lives in your world for weeks. It digs a mine, grows food, designs its own houses, builds them and joins them with roads. Its way through the game runs from wooden tools toward the Ender Dragon.

<p align="center">
  <img src="docs/images/castle.webp" alt="A grey stone castle with a tall tower, an arched gate, wooden window bars and a flower bed, standing on a block of grassy ground." width="48%">
  <img src="docs/images/keep.webp" alt="A dark stone keep around a small courtyard, with white-topped battlements and a wheat field beside it." width="48%">
</p>
<p align="center">Two buildings the bot designed and built by itself.</p>

The website is [minecraft-gpt.com](https://minecraft-gpt.com), with the [docs](https://minecraft-gpt.com/docs/) there too. [CHANGELOG.md](CHANGELOG.md) lists what changed in each version.

## What it does

### Its own life

With no orders, the bot follows a ladder of milestones. It starts with wooden tools, a shelter and a bed. Fields, a mine, iron and diamonds come next, then a Nether portal, a fortress and blaze rods. Chores fill the time in between: fishing, cooking, planting trees and tidying its chests.

### A settlement

The bot can start its first house after 7 game days. It waits at least 20 game days between regular buildings and starts the next one when storage in its shelter and homes is more than half full. The library waits for the Eyes of Ender milestone and enough paper and leather. Other buildings can go up while it waits. A stronger model designs each building for its site from what the bot has in stock. Code works out the materials, builds the walls layer by layer, then furnishes the rooms. Dirt paths join the doors. Bridges cross water where the walk round is long. A square with a campfire sits in the middle.

### A planned mine

Stairs lead down from its shelter. The first floor is 20 steps down, with another floor every 15 blocks below it. Each floor has four tunnels of 50 blocks, a sign with its number, and chests from the second floor down. The bot mines ore as its tunnels uncover it. It closes off any cave, water or lava a tunnel meets. [docs/mining.md](docs/mining.md) has the full layout.

<p align="center">
  <img src="docs/images/mine.webp" alt="The ground cut open: a long staircase runs down from the surface past nine floors of tunnels, with torches along the way." width="80%">
</p>
<p align="center">Its mine, cut open. The stairs run down past every floor.</p>

### One owner

The bot obeys the player named in `OWNER_USERNAME` and ignores everyone else's chat. A few phrases are answered in code with no model call, so they work at once: "stop", "come", "follow me", "status", "where are you", and coordinates to walk to.

### Plain chat

Any other message goes to the model. The model picks one of the bot's commands and fills in its arguments. The [command reference](https://minecraft-gpt.com/docs/commands/) lists them.

### A plan for each day

The bot keeps a diary. The model reads it to plan each day. Once a game week the model also writes down what the bot has learned. All of it stays inside a monthly spending cap you set.

### Staying alive

Reflexes handle creepers, drowning, falling gravel and fights. The bot eats, wears its best armour and raises its shield in a fight. After a death it goes back for its things. It keeps away from ocean monuments, pillager patrols and sculk sensors.

### Company

The bot goes to bed when you do. It fights whatever attacks you. Give it a job and it works as a guard, farmer, miner, hauler or builder.

### The Nether

The bot makes obsidian from lava under its mine, then builds a portal near home. On the far side it builds a base, tunnels to a fortress and takes blaze rods there. With diamond armour it sets up an enchanting table with bookshelves, where it enchants its gear.

## Where it stands

The goal is a companion you play with that can also do everything by itself. The work has two stages.

The first stage is the basics, where the project is today. The bot learns to play through the whole game on its own. Each stretch of the game it gets through adds things it can do, tried in a real world. So far it has reached the Nether fortress, where it takes blaze rods. Eyes of ender and the way to the stronghold were added later, so they are less tried. It has opened the portal, stocked a recovery room and checked the covered Nether shortcut both ways. It clears the room of lava before crossing. The expedition sets a respawn point, digs an island shelter, targets the crystals and dragon and returns through the fountain and the shortcut. The full fight and return still need a real game check.

Automatic entry is on by default. Set `END_EXPEDITION=prepare` before starting the bot to stop it before the one-way crossing and keep combat paused. While the dragon lives the usual way home is closed and the bot can lose its gear.

The second stage is the companion. With those actions in place, the work turns to playing well alongside you.

A one-click app is planned too. So is having several bots work together.

## How it differs

This project was inspired by [mindcraft](https://github.com/mindcraft-bots/mindcraft). These are the main differences:

- No code written by a model runs in the game. Every action is written by hand, then checked in the world afterwards. The model chooses which action to take.
- A long life on a small budget is the aim. The model plans the day. Code does the work. Past the monthly cap the bot makes no more model calls until the next month.
- OpenAI is the one AI provider (see [AI model and providers](#ai-model-and-providers)).
- The code is TypeScript on Bun, with Zod schemas for everything the model sends back.

## Setup

### What you need

- [Bun](https://bun.sh/) 1.3 or later. Bun loads `.env` by itself, so Node.js is not required.
- A Minecraft Java Edition server, version 1.8 to 26.1 (what mineflayer 4.39 supports). The bot is developed on 1.20.4, so other versions are less tried.
- An OpenAI API key (see [AI model and providers](#ai-model-and-providers)).

### Install

1. Clone the repository:

    ```sh
    git clone https://github.com/TravnikovDev/Minecraft-GPT.git
    cd Minecraft-GPT
    ```

2. Install the dependencies:

    ```sh
    bun install
    ```

3. Make your settings file from the example, then fill it in:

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

    [.env.example](.env.example) lists the other settings. `LLM_MONTHLY_CAP_USD` is the most the bot may spend on the model in a month. `SERVER_AUTOMATION=forbidden` is for servers that don't allow bots to act on their own. `SERVER_CHAT_SPACING_MS` sets the pause between its chat lines. One more setting is read when present: `AUTONOMY=off` makes the bot wait for orders by default. All settings are validated at start in [src/config/env.ts](src/config/env.ts). When a setting is missing, the bot exits with a message that names it. A wrong value gets the same treatment.

4. Start the bot, with your server running:

    ```sh
    bun run src/index.ts
    ```

    It joins, greets its owner and waits 30 seconds for an order. With none, it starts its own life. Say "stay with me" in chat to turn that off.

### What to expect

On its first day the bot makes tools, digs a shelter and gets a bed. The mine and the first field follow in the next days. Its first building comes after 10 game days (a game day is 20 minutes). The bot works on at night until something attacks it. It sleeps at least every second night.

Say "status" at any time to hear what it is doing and which version it runs. It also answers questions about its plan, its diary and what it has spent on the model.

## Development

```sh
bun run tsc     # type check
bun run test    # tests
bun run check   # type check, boundary check, tests
```

The check needs a `.env`. A copy of `.env.example` is enough, since the tests never call the model. They need no server either.

- [How it's built](https://minecraft-gpt.com/docs/architecture/) covers the folders, the arbiter, reflexes, primitives and memory.
- [CLAUDE.md](CLAUDE.md) has the rules each part of the code follows, in detail.
- [docs/mining.md](docs/mining.md) describes the mine's layout.
- [docs/tool-speeds.md](docs/tool-speeds.md) gives how fast each tool works.
- [CHANGELOG.md](CHANGELOG.md) has an entry for each version. The middle number goes up with new things the bot does, the last number with fixes.

## AI model and providers

The bot uses OpenAI's `gpt-6-luna` for chat, day plans and its weekly lessons. `gpt-6.2-sol` designs the buildings it puts up ([src/building/architect.ts](src/building/architect.ts)), within 15% of the monthly cap. Chat goes through the Chat Completions API ([src/managers/aiManager.ts](src/managers/aiManager.ts)): every command is sent to the model as a tool, and the model picks one per message. Day plans go through the Responses API with reasoning ([src/planner/](src/planner/)), as do the weekly lessons.

The bot depends on strict tool arguments. Tool definitions are built with `zodFunction` from `openai/helpers/zod`, which sets `strict: true`, so the model's arguments always match each command's Zod schema.

### OpenRouter

[OpenRouter](https://openrouter.ai) is OpenAI-compatible: the `openai` SDK works by changing `baseURL`, and most models accept the same `tools` format. The bot does not use it, because strict tool arguments are not guaranteed there:

- `strict: true` is enforced only by OpenAI models.
- For Anthropic models, OpenRouter strips `strict` unless a beta header is sent.
- Other providers may treat the schema as a suggestion, returning arguments that don't match it.
- If the selected provider doesn't support tools, the tools are dropped without notice, so the model replies with plain text. Sending `provider: { require_parameters: true }` with the request prevents this.

Routing OpenAI models through OpenRouter would keep strict mode working. That would add a 5.5% credit fee and an extra network hop. It would make no other model usable. This is worth another look if OpenRouter starts enforcing `strict` for all tool-capable providers.

## Contributing

Fixes and new features are welcome here as pull requests. A fork is the way to send one. Please don't keep a separate version of the bot when the change would help everyone: the code changes fast, so a separate copy soon falls behind.

- [CONTRIBUTING.md](CONTRIBUTING.md) says what fits and how to send a change.
- [AGENTS.md](AGENTS.md) says the same to AI models working on this code.

## License

This project is licensed under the GNU General Public License v3.0. The [LICENSE](LICENSE) file has the full text.

## Acknowledgements

- Mineflayer, the Minecraft bot framework.
- OpenAI, for the model API.
- Bun, the JavaScript runtime.

## Contact

For any inquiries, please contact [roman@travnikov.com](mailto:roman@travnikov.com).
