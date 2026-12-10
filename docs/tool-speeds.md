# Tool speeds

These figures show how much faster each material digs, cuts and mines. They are
for Minecraft Java 1.20.4, the version the bot is played on. Use them when
something about tools, mining or gathering is made faster.

## In short

| | Wooden | Stone | Iron | Diamond |
|---|---|---|---|---|
| Speed | 2 | 4 | 6 | 8 |
| Uses (blocks it breaks) | 59 | 131 | 250 | 1561 |
| Plain stone, one block | 1.15 s | 0.60 s | 0.40 s | 0.30 s |
| Plain stone, against wooden | 1x | 1.9x | 2.9x | 3.8x |
| Deepslate, one block | 2.25 s | 1.15 s | 0.75 s | 0.60 s |
| Log (axe), one block | 1.50 s | 0.75 s | 0.50 s | 0.40 s |
| Dirt (shovel), one block | 0.40 s | 0.20 s | 0.15 s | 0.10 s |

- Each step up saves time on almost everything. On plain stone, a stone
  pickaxe takes 48% less time than a wooden one. Iron takes 33% less than
  stone. Diamond takes 25% less than iron, which is half the time of stone.
- Diamond lasts over 6 times as long as iron (1561 blocks against 250), so
  far fewer tools have to be made again on the way.
- The harder the block, the more seconds each step saves. Iron in place of
  stone saves 0.20 s on a block of stone. On deepslate it saves 0.40 s.
- Gold needs an iron pickaxe or better. So do redstone, diamonds and emeralds.
  Obsidian takes diamond or netherite.

## The rule the bot follows

1. Tools are the first use of its materials, before armour or anything else.
2. Each is made of the best material it has: diamond, else iron, else stone.
   Wooden tools are only for the very start.
3. It uses the fastest tool it carries, on any block. None is kept back for
   special blocks.
4. They're made in this order: pickaxe, shovel, axe, sword, hoe. All five take
   11 ingots or 11 diamonds.

The one place that decides what to make is `src/skills/gearUp.ts`.

## How long one block takes

Seconds for one block, with no enchantments, standing on the ground and out
of the water. An x means the block breaks without dropping anything.

### Pickaxe

| Block | By hand | Wooden | Stone | Iron | Diamond | Netherite | Golden |
|---|---|---|---|---|---|---|---|
| Stone, granite, tuff | 7.50 x | 1.15 | 0.60 | 0.40 | 0.30 | 0.25 | 0.20 |
| Cobblestone | 10.00 x | 1.50 | 0.75 | 0.50 | 0.40 | 0.35 | 0.25 |
| Deepslate | 15.00 x | 2.25 | 1.15 | 0.75 | 0.60 | 0.50 | 0.40 |
| Cobbled deepslate | 17.50 x | 2.65 | 1.35 | 0.90 | 0.70 | 0.60 | 0.45 |
| Netherrack | 2.00 x | 0.30 | 0.15 | 0.10 | 0.10 | 0.10 | at once |
| Coal ore | 15.00 x | 2.25 | 1.15 | 0.75 | 0.60 | 0.50 | 0.40 |
| Iron ore | 15.00 x | 7.50 x | 1.15 | 0.75 | 0.60 | 0.50 | 1.25 x |
| Deepslate iron ore | 22.50 x | 11.25 x | 1.70 | 1.15 | 0.85 | 0.75 | 1.90 x |
| Gold ore, diamond ore | 15.00 x | 7.50 x | 3.75 x | 0.75 | 0.60 | 0.50 | 1.25 x |
| Deepslate diamond ore | 22.50 x | 11.25 x | 5.65 x | 1.15 | 0.85 | 0.75 | 1.90 x |
| Obsidian | 250.00 x | 125.00 x | 62.50 x | 41.70 x | 9.40 | 8.35 | 20.85 x |

### Shovel

| Block | By hand | Wooden | Stone | Iron | Diamond | Netherite | Golden |
|---|---|---|---|---|---|---|---|
| Dirt, sand | 0.75 | 0.40 | 0.20 | 0.15 | 0.10 | 0.10 | 0.10 |
| Gravel, grass block, clay | 0.90 | 0.45 | 0.25 | 0.15 | 0.15 | 0.15 | 0.10 |

Every time is rounded up to a whole tick (0.05 s). That's why iron and diamond
shovels are equally fast on gravel, while diamond is faster on dirt and sand.
The diamond one still lasts over 6 times as long.

### Axe

| Block | By hand | Wooden | Stone | Iron | Diamond | Netherite | Golden |
|---|---|---|---|---|---|---|---|
| Logs, planks | 3.00 | 1.50 | 0.75 | 0.50 | 0.40 | 0.35 | 0.25 |
| Chest | 3.75 | 1.90 | 0.95 | 0.65 | 0.50 | 0.45 | 0.35 |

### Hoe

| Block | By hand | Wooden | Stone | Iron | Diamond | Netherite | Golden |
|---|---|---|---|---|---|---|---|
| Leaves | 0.30 | 0.15 | 0.10 | at once | at once | at once | at once |
| Hay bale | 0.75 | 0.40 | 0.20 | 0.15 | 0.10 | 0.10 | 0.10 |

According to a summary of the wiki's page, tilling a block takes no time with
any hoe, at the cost of one use. So a better hoe tills at the same speed. It
lasts longer and breaks leaves faster. (The page's own text on this wasn't
checked.)

Golden tools are the fastest, yet they last only 32 blocks. A golden pickaxe
gets no iron, gold, redstone, diamonds or obsidian.

## Which pickaxe gets what

| To get | At least |
|---|---|
| Stone, coal | wooden |
| Iron, copper, lapis lazuli | stone |
| Gold, redstone, diamonds, emeralds | iron |
| Obsidian | diamond |

## Over many blocks

Breaking 750 blocks, about what the bot takes along pickaxes for on a trip to
its mine (breaking only, with no walking or anything else):

| | Wooden | Stone | Iron | Diamond |
|---|---|---|---|---|
| Plain stone | 14 min 23 s | 7 min 30 s | 5 min | 3 min 45 s |
| Deepslate | 28 min 8 s | 14 min 23 s | 9 min 23 s | 7 min 30 s |
| Pickaxes worn out or used | 13 | 6 | 3 | 1 (half of its uses left) |

What one tool saves over its whole life, against the material below it:

| | Iron, against stone | Diamond, against iron |
|---|---|---|
| Pickaxe, plain stone | 50 s (17 s an ingot) | 156 s (52 s a diamond) |
| Pickaxe, deepslate | 100 s (33 s an ingot) | 234 s (78 s a diamond) |
| Axe, logs | 63 s (21 s an ingot) | 156 s (52 s a diamond) |
| Shovel, dirt | 13 s (13 s an ingot) | 78 s (78 s a diamond) |
| Shovel, gravel | 25 s (25 s an ingot) | none, the same speed |

The time spent making tools again isn't counted, so a longer-lasting tool
saves more than this: one diamond pickaxe does the work of more than 6 iron
ones.

## How fast the bot really is

Measured on plain stone in its tunnels, from one block broken to the next one
above it:

| Pickaxe | The game's time | The bot's time |
|---|---|---|
| Iron | 0.40 s | 0.51 s (134 blocks) |
| Stone | 0.60 s | 0.70 s (299 blocks) |

The pickaxe used wasn't recorded. The times fall into separate groups, with
these two matching the game's times plus 0.1 s. Other times (144 of the 577 measured)
were left out. Diamond wasn't measured. With the same 0.1 s it would be about
0.40 s.

- The bot adds about 0.1 s to every block. After each one it waits for the
  server's answer, because a protected area can put the block back
  (`settleMs()` in `breakBlockNow`, `src/core/primitives.ts`). This wait is
  the same with every tool, so it counts for more with faster ones: about a
  seventh of the time for each block with stone, a quarter with diamond.
- On whole mining trips it took about 1.4 s for each block it broke, of all
  kinds, with both pickaxes. So half of a trip or more goes on other things:
  walking, picking things up, placing torches, checking for caves, getting
  ore and emptying its bag.
- This last figure is an estimate. In a trip mostly through plain stone, iron
  in place of stone saves about 0.2 s of those 1.4 s, some 14% of the trip.
  Diamond in place of stone saves about 0.3 s, some 21%. Deeper down, in
  deepslate, the savings are bigger.

A player who holds the button down waits 0.3 s (6 ticks) between two blocks
that don't break at once. The bot starts each block with a new message to the
server, so it skips that wait. That's why its times are shorter than a
player's.

## Enchantments

Efficiency adds its level squared plus 1 to the tool's speed (I adds 2, III
adds 10, V adds 26). Seconds for one block:

| | None | I | II | III | IV | V |
|---|---|---|---|---|---|---|
| Iron, stone | 0.40 | 0.30 | 0.25 | 0.15 | 0.10 | 0.10 |
| Diamond, stone | 0.30 | 0.25 | 0.20 | 0.15 | 0.10 | 0.10 |
| Iron, deepslate | 0.75 | 0.60 | 0.45 | 0.30 | 0.20 | 0.15 |
| Diamond, deepslate | 0.60 | 0.45 | 0.35 | 0.25 | 0.20 | 0.15 |
| Iron, logs | 0.50 | 0.40 | 0.30 | 0.20 | 0.15 | 0.10 |
| Diamond, logs | 0.40 | 0.30 | 0.25 | 0.20 | 0.15 | 0.10 |

- An iron pickaxe with Efficiency II beats a plain diamond one on stone and
  deepslate, and with Efficiency III it's about twice as fast.
- From Efficiency III on stone, and IV on deepslate, iron and diamond are
  equally fast. Diamond still lasts over 6 times as long.
- Haste makes it 20% faster for each level.
- With its head under water, or off the ground, it's 5 times slower (both: 25
  times). Aqua Affinity takes the water's part away.

## Fighting

The sword is made along with the other tools, so its figures are here too.
Swords of every material hit 1.6 times a second.

| | Wooden | Stone | Iron | Diamond | Netherite |
|---|---|---|---|---|---|
| Sword: damage a hit | 4 | 5 | 6 | 7 | 8 |
| Sword: damage a second | 6.4 | 8 | 9.6 | 11.2 | 12.8 |
| Axe: damage a hit | 7 | 9 | 9 | 9 | 10 |
| Axe: damage a second | 5.6 | 7.2 | 8.1 | 9 | 10 |

An axe hits harder but less often, so a sword of the same material does more
damage over time.

## What could be made faster

About half of the time it digs its tunnels goes on breaking the blocks. Of
the rest, picking up took the most, then the steps forward, then the wait
after each block.

Done:

- Picking up. A fresh drop can't be picked up for half a second, so the bot
  stood waiting after every column. Now it leaves what it is handed on its
  next step anyway. Ore's drops are still waited for. At the end of a tunnel
  it picks up what's left.
- The wait after each block (0.1 s or more, by the ping). It now waits once
  for a whole column of a straight tunnel, then looks at all its blocks, so a
  protected area that puts blocks back is still noticed.
- Iron for its tools comes from the chests near by in its mine, smelted or
  raw, before it climbs home for the ingots there.

Ideas that are not done yet:

1. Efficiency. Even Efficiency III cuts the time on stone by half or more.
   The bot enchants its gear at its table now, taking the strongest offer. It
   doesn't aim for Efficiency yet.
2. Fewer stops to make tools. Each pickaxe that breaks down in the mine can
   mean a walk to a crafting table. Diamond ones break least often.

## Where the figures come from

- The formula. Each tick, a block takes `speed ÷ hardness ÷ 30` damage, or
  `÷ 100` when the tool gets nothing from it. It breaks once the total reaches
  1, so the time is `1 ÷ damage`, rounded up to whole ticks (20 a second). At
  1 damage or more in one tick, it breaks at once.
- Block hardness, uses and which tool gets what. These come from the 1.20.4 game
  data the bot itself uses (`minecraft-data`), worked out in single precision
  like the game does. The speeds come from the wiki.
- The check against the Minecraft Wiki. 56 of 58 times on nine blocks match
  exactly. The other two are one tick apart because of rounding (golden on
  iron ore: 1.30 s there, 1.25 s here; stone on obsidian: 62.55 s there,
  62.50 s here). Some of the wiki's times were read through a summary of the
  page, with its own table unread: deepslate, cobblestone, iron ore,
  deepslate diamond ore, obsidian and logs.
- Fighting. These figures are from the wiki alone. Damage a second is damage
  times hits a second.
- The wiki's pages describe the newest version of the game. Its copper tools
  don't exist in 1.20.4, so they're left out.

Pages: [Breaking](https://minecraft.wiki/w/Breaking),
[Tiers](https://minecraft.wiki/w/Tiers),
[Stone](https://minecraft.wiki/w/Stone),
[Gravel](https://minecraft.wiki/w/Gravel),
[Dirt](https://minecraft.wiki/w/Dirt),
[Sword](https://minecraft.wiki/w/Sword),
[Axe](https://minecraft.wiki/w/Axe),
[Hoe](https://minecraft.wiki/w/Hoe).
