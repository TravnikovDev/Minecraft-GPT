# Mining guide

This is how the bot lays out its mine and the order it digs in. The code is in [src/skills/mine.ts](../src/skills/mine.ts).

## The stairs

- A diagonal staircase runs down from the shelter's back wall, one block forward for each block down. It is 5 blocks high. Near the surface the steps are lower, down to 3 high, so at least two blocks of ground stay over them. The stairs never open to the sky.
- Every step is a closed tube with a floor, two side walls the full 5 high and a roof. Where the stairs cross a cave, the gaps are filled with dirt or cobblestone. A cave under a new step gets its floor before the step is dug. Each new step is closed in before the next.
- The stairs come first on every trip. The bot checks each step's floor, walls and roof, and fills what is open. At home it uses cobblestone from its chests. Down in the mine it uses stone from the walls round it. If the stairs are still open after a second go, it mines nothing below them on that trip.
- From up top, the bot goes in by the shelter, then down its own stairs. It never digs a shaft down from the grass.
- If the way home up its stairs is gone (blown apart, filled in), it puts the stairs back as planned from where it stands. Step by step upward, it clears each step's walking space, fills the floor, walls and roof, then climbs onto it. Only if that fails does it fall back on getting unstuck.
- The stairs go down to just over bedrock. No floor lies below y -54.

## Floors

The first floor is 20 steps down. After it comes a floor every 15 blocks deeper. A mine from before that rule keeps the floors it had, 10 blocks apart.

```
            L                       L: left sleeve,  R: right sleeve
            L                       B: back sleeve,  F: forward sleeve
 B B B B B [x][x][x]                S: the stairs coming in (5 high)
 S S S S S [s][x][x]   ...          s: the stairs' end, in the middle of
           [x][x][x] F F F F F         the room's back side
                R                   [x]: the room, 3 by 3, 3 high, flat
                R
```

- The room is 3 by 3, 3 high, ahead of the stairs' end. The stairs end in the middle of its back side, so its middle stays free for the run from sleeve to sleeve. Gravel or sand that falls into the room is dug out again.
- The left and right sleeves leave from the room's middle line.
- The back sleeve runs along the room's left row, back beside the stairs. The forward sleeve runs along its right row.
- Every sleeve is 50 blocks long and 3 high. They are dug in this order: forward, right, left, back. A sleeve that ends early is followed by the next one.
- A sign on the room's wall gives the floor's name. Floors are numbered by depth, then in the order they were dug: floor 7.1, floor 7.2.
- A crafting table stands in the room's front-left corner, off the way of every sleeve and of the stairs. The bot crafts down there, which saves the walk home. A furnace stands in the back-right corner, to smelt its ore on the floor. Both are put in when it starts work on a floor.
- Every floor from the second down has a chest. From the fourth floor down there are two, as on any floor under y 10. No chest goes anywhere else in the mine.

## What it digs next

One place in the code decides the next job. A floor's four sleeves come first. After them comes a way down: forward, then right, then left, then back. Each way is looked along before it is dug. Water, lava, a cave or another part of its own mine on that line blocks it.

With every way down from a floor blocked, the bot tries the same on the floor above, then the one above that, up to the first. If nothing is left there either, it digs side tunnels off its lowest floor's sleeves, every 3 blocks, 10 long.

A mine with all of that done is dug out. The next mine starts under an entrance house of its own, 20 to 50 blocks from the old mine's mouth. The old mine is kept, with all its floors and chests.

## Pokeholes

Along every sleeve, every 3 blocks, there is a pokehole on both sides. A pokehole is 1 wide, 3 high and 5 long.

Every tunnel is dug from inside itself, sleeve or pokehole. The bot steps back into the last block it dug, then digs the next column from there. No ordinary walk breaks a wall, floor or ceiling block of the mine's tunnels. Gathering ore it sees is the exception: it may dig through the walls to the ore. Afterwards the floor of the sleeves and the room is mended, a block per hole. Pokeholes and roofs are never restored.

## Looking after it

- Damaged rooms and sleeves are mended only under the feet. Pokeholes, walls and ceilings are left alone. The stairs are the exception: their whole tube is kept, roof included.
- Every ore seen is mined at once, as soon as the stretch is secured. That means its floor is mended first and any way out to the sky is blocked.
- Ore its tunnels don't touch is mined too. Right after a column's own ore, the bot takes the rest of the vein from the hole. On later trips it takes what shows in its chests' niches, in the holes that mined ore left and in small air pockets.

## Caves its tunnels meet

- Ore is mined as it is uncovered. After each column of a sleeve or pokehole is dug, every ore block touching it is mined from inside the tunnel, along with the vein behind it. A hole in the floor is filled once its drops are picked up. Ore its pickaxe can't mine is left, and the bot says so. A later trip takes it once the bot has a better pickaxe.
- A pokehole that meets a cave ends at that block. The opening is filled with cobblestone. It counts as a finished pokehole, so the sleeve goes on. The bot writes down how long each pokehole really is. The rest of its plan may be cave air, which never counts as its own. An opening is closed as soon as a block is dug, before the drops are picked up. Nothing else is dug until then. The plug goes at the pokehole's end, or else at its mouth, always from inside its tunnel. The bot never digs through its own plug.
- A sleeve crosses a short gap, under 7 blocks of cave, as a closed tube. It builds the floor, both walls and the roof as it goes. At a big cave the sleeve ends at the cave's edge with its face plugged.
- Before plugging, the bot mines the ore it can see in the cave within reach, standing in its tunnel. It never steps into the cave.
- An opening one could fall through is closed however small the pocket behind it. That covers any opening with 3 blocks or more of air below where the bot would stand.
- Every plug it puts in a cave's opening is remembered. Each trip puts back any that were broken.

## Geodes

A geode its tunnels lay bare is kept in memory. While the bot mines on that floor, it goes into a geode that is closed and dry all round. It takes the amethyst and the calcite. The budding blocks and the shell stay. The way in stays open while the geode is closed, dry and lit. A geode joined to a cave by a narrow neck is closed at the neck first.

## Safety rules that hold in the mine

- The bot never breaks a block with water or lava at its sides or on top. The one exception is the drowning reflex, which may dig up for air.
- With lava ahead, the face is filled. The tunnel ends there. With lava down in a gap, no bridge goes over it. The tunnel ends there too.
- Water in the block a tunnel would dig next is treated the same way: its face is filled and the sleeve is marked blocked. Water only in a wall beside the tunnel is plugged, so the tunnel goes on. Water at the next stair step sends the stairs another way.
- A block with water in it, such as dripstone in a wet cave, counts as water. Broken, it leaves a spring.
- Gravel or sand with water or lava on its pile is never dug out. The pile would come down, with the lake after it.
- Nothing is dug within 16 blocks of a sculk sensor or shrieker. Tunnels end there. Ore that near stays where it is.
- Infested stone is never dug. Tunnels end at it.
- Ore underground comes from the mine only. "Ore in the open" round its home means a face the sky lights, such as a cliff. A dark cave the bot would have to dig down to does not count.
- The way out of the mine is its own stairs. From a floor's tunnels it walks back to that floor's room first, then up the stairs. It never digs a new way up through the rock.
- It goes down only with enough health and food.
- It never digs with its bag nearly full, at 33 of 36 slots. What is over its limits goes into a pokehole it has finished. The rest goes into that floor's chests, the next ones near by, or else up home. With nowhere left to put things, it doesn't mine.
- A mine trip ends for low food, or when no room is left anywhere for what it finds. Dusk doesn't pull it out: down in its mine it is home for the night.
- The mine is closed to the outside. Where a room, a sleeve, a pokehole or the stairs opens into air that reaches the sky, the opening is blocked with cobblestone. This is checked at the start of every trip, then again after every stretch it digs.
- Gravel or sand falling onto its head is dug out at once by the suffocation reflex.
- Walled in, with no way anywhere for 2 minutes from one spot, it may break the cobblestone and dirt it put down beside its own passages for 5 minutes. It never breaks the shell of its shelter or its mine, or anything with water or lava behind it.
