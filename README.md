# Minecraft-GPT

Minecraft-GPT is an autonomous AI companion for Minecraft Java Edition. It joins your server as a player and takes orders from you in chat. Left to itself, it starts with wooden tools, builds a village and works its way through the Nether to the End.

On 24 December 2026, Minecraft-GPT defeated the Ender Dragon autonomously for the first time. It earned the "Free the End" advancement, took the exit portal back to the stronghold and followed its Nether shortcut home to the village.

![The Ender Dragon bursts into purple light above the fountain. The bot stands beside it in diamond armour.](https://minecraft-gpt.com/images/ender-dragon.png)

<p align="center">
  <img src="docs/images/castle.webp" alt="A grey stone castle with a tall tower, an arched gate, wooden window bars and a flower bed, standing on a block of grassy ground." width="48%">
  <img src="docs/images/keep.webp" alt="A dark stone keep around a small courtyard, with white-topped battlements and a wheat field beside it." width="48%">
</p>
<p align="center">Two buildings the bot designed and built by itself.</p>

The [website](https://minecraft-gpt.com) shows the bot's progress in pictures. The [guides](https://minecraft-gpt.com/docs/) explain how it plays. [CHANGELOG.md](CHANGELOG.md) lists what changed in each version.

## What it does

### Its own life

The bot digs a shelter, makes a bed and plants its first fields. Once it has two fields, it can lead animals into pens and breed chickens, sheep, cows, pigs and rabbits. It fishes in ponds and rivers near home and cooks the cod and salmon it catches.

At night it hunts skeletons for arrows and spiders for string. A zombie can drop a carrot for the farm. The bot also makes arrows with feathers from its chickens.

### A settlement

The bot can start its first house after 7 game days. It waits at least 20 game days between regular buildings and starts the next one when storage in its shelter and homes is more than half full.

The bot makes at most one design request for each new plot. For a field shed, smelting house, workshop or storehouse, the model picks the style and the bot draws the rooms. Other buildings can have a custom exterior and room plan. Code places the furniture and lights in every building without another model request. The bot checks the plan and builds layer by layer. Before it calls the building finished, it walks in, opens the storage and walks back out. [How building plans work](docs/building-plans.md) explains the checks and what happens if one fails.

The bot lights the paths between buildings. It builds bridges where the walk around the water would be long. A campfire stands in the village square.

### A planned mine

The first floor of [the mine](https://minecraft-gpt.com/docs/mining/) is 20 steps below the shelter. The bot digs another floor every 15 blocks. Four tunnels run up to 50 blocks each from a central room. Every floor has a crafting table and a furnace, with a chest above each.

The bot seals off caves, water and lava as it digs. When several pickaxes can mine an ore, it chooses the one with the highest Fortune level. Back home it smelts ore in the workshop's blast furnaces. It crafts iron, gold and diamond armour and wears gold in the Nether to keep piglins calm.

<p align="center">
  <img src="docs/images/mine.webp" alt="The ground cut open: a long staircase runs down from the surface past nine floors of tunnels, with torches along the way." width="80%">
</p>
<p align="center">Its mine, cut open. The stairs run down past every floor.</p>

### The Nether

The bot mines obsidian from a ruined portal or makes its own with water and lava. It builds and lights a Nether portal near home, sets up a base on the other side and tunnels to a fortress.

At the fortress it hunts blazes for rods. It blocks fireballs with its shield, shoots distant blazes and draws its sword when they come close.

For ender pearls it hunts Endermen in a warped forest. It looks an Enderman in the eye and runs back under a roof too low for the Enderman to follow. It fights from there and collects the pearls.

### The stronghold and the End portal

The bot combines blaze powder and ender pearls to make Eyes of Ender. With six eyes it can start the search. It follows the eyes to a stronghold, finds the portal room and builds a covered shortcut through the Nether. It tests the route both ways before opening the End portal.

It clears the lava from the portal room and puts an eye in each empty frame. Once the portal opens, it sets up a recovery room nearby with a bed and spare supplies.

### Enchanting gear

The bot brings books home from the stronghold for its village library. Before its first crossing it uses the levels and lapis it already has to enchant its bow, diamond sword and armour, starting with the boots for Feather Falling. It heads for the End even if some pieces stay plain.

### The Ender Dragon

The bot sets its spawn at the stronghold bed and enters the End. It bridges any gap to the island and digs a shelter. It shoots the crystals that heal the dragon. For a crystal inside a cage, it climbs the tower, breaks through the bars and climbs down to take the shot.

It shoots the dragon in flight and attacks its head with a sword when it lands on the fountain. Once the dragon falls, the bot goes through the exit portal, takes the shortcut home and sets its spawn at the village bed again. [Follow the route from the Nether to the End and back](https://minecraft-gpt.com/docs/nether-and-end/).

### One owner

The bot takes orders only from the player named in `OWNER_USERNAME`. It handles "stop", "come", "follow me", "status", "where are you" and coordinates to walk to without calling the model.

### Plain chat

For other requests, the model can answer in words or choose one or more [commands](https://minecraft-gpt.com/docs/commands/). You can ask the bot to craft a chest and put it beside the bed in one message.

### A plan for each day

The model reads the bot's diary to plan each day. Once a game week it writes down what the bot has learned. When there's no plan or the model budget runs out, the bot follows its [milestones](https://minecraft-gpt.com/docs/own-life/) on its own.

### Staying alive

Reflexes handle creepers, drowning, falling gravel and fights. The bot eats, wears armour and raises its shield in a fight. After a death it weighs the danger of going back against what it lost. In the End it can return from the recovery room and put its armour back on as it picks it up.

### Company

The bot goes to bed when you do. It fights whatever attacks you. Give it a job and it works as a guard, farmer, miner, hauler or builder.

## Where it stands

The first victory and return home were in Minecraft Java Edition 1.20.4. Since then, the bot has switched to hunting Endermen only in warped forests and enchanting what it can before the first crossing. The next goal is to repeat the full trip reliably in different worlds with those changes in place.

The next stage is to make the bot a better companion when you play together. The [project roadmap](TODO.md) covers player communication, trips after the dragon, code refactoring and support for newer Minecraft versions. A one-click installer and cooperation between several bots are also planned.

## How it differs

This project was inspired by [mindcraft](https://github.com/mindcraft-bots/mindcraft).

- No code written by a model runs in the game. Every action is written by hand, then checked in the world afterwards. The model chooses which action to take.
- The model plans the day. Code handles movement, building and combat, so a fight can carry on without waiting for a model reply.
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

    See [.env.example](.env.example) for more settings. [src/config/env.ts](src/config/env.ts) checks the required values at startup.

    - `LLM_MONTHLY_CAP_USD` sets the monthly model budget. The bot checks the total before each request and records the cost afterwards, so the last request can take it over budget.
    - `SERVER_AUTOMATION=forbidden` is for servers that don't allow bots to act on their own. `SERVER_CHAT_SPACING_MS` sets the pause between chat lines.
    - `AUTONOMY=off` makes the bot wait for orders. With autonomy on, entering the End is part of normal play. To stop at the portal, set `END_EXPEDITION=prepare` before starting the bot.

4. Start the bot, with your server running:

    ```sh
    bun run src/index.ts
    ```

    By default, if you're online, the bot greets you and waits 30 seconds for an order. If you're offline, it starts work as soon as the world has had a few seconds to load.

### What to expect

The bot makes its first tools, digs a shelter and gets a bed. It can spend several days farming and mining before you see a house. The first house can go up after 7 game days. A full day and night last 20 minutes.

Say "status" to hear what the bot is doing and which version it runs. Say "stay with me" to pause its own work and "go live your life" to resume it. You can also ask about its plan, its diary and what it has spent on the model.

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

The bot uses OpenAI's `gpt-6-luna` for chat, day plans and weekly lessons. [Building designs](src/building/architect.ts) use `gpt-6.2-sol` and have a 15% share of the monthly model budget.

For [chat](src/managers/aiManager.ts), the bot sends your message, recent conversation and relevant game details to the Chat Completions API. The model can reply in plain text or call several tools in order. The [planner](src/planner/) uses the Responses API for daily plans and weekly lessons.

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
