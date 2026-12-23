# Changelog

Each version of the bot: what it does that it didn't before, and what was fixed. The version is in `package.json`. The bot shows it in its log when it joins, then again at the end of its `status` reply. Each version has a git tag (`v0.1.0`).

The middle number goes up with new things the bot does. The last number goes up with fixes.

## 0.4.0

Smarter tool selection and automated blast furnace smelting.

- For ore, the bot chooses the highest Fortune level among the pickaxes that can harvest the block. If none has Fortune, it prefers a pickaxe without Silk Touch. For glass, ice and ender chests it prefers Silk Touch. When the drops are the same, it compares digging speed including Efficiency, then Unbreaking and Mending.
- The bot collects intact ore blocks and smelts them in mine rooms and at home. It fits up to three blast furnaces in the workshop and tries them first for ore and raw metals. Ordinary furnaces take the overflow and still make stone, glass and charcoal.
- The bot counts smooth stone already cooking before starting another batch. When its bag fills up, it leaves the extra output in the furnace.
- Libraries have two-block-high bookshelves and clear aisles. The bot gathers six stacks of ordinary books and keeps the enchanted books it finds.
- After digging more than ten separate rooms on the bottom floor, the bot gives a new mine priority.

## 0.3.0

- The bot enchants. It sets up an enchanting table in a nook near home with 15 bookshelves round it. The books come from sugar cane and leather. Its best gear is enchanted there at level 30.
- Eyes of ender lead it to the stronghold. It hunts endermen at night for their pearls (piglin trading is gone), makes the eyes at home, then finds the stronghold as players do: it throws an eye, walks on, throws again. It breaks the silverfish spawner there.
- Obsidian comes right after the diamond armour, with the portal next. The bot looks for lava from every floor of its mine. Where lava lies open in a cave, it takes it through small peek holes. A ruined portal it has seen above the sea is used when it knows one. The iron and diamond reserves are chores on the side now.
- In the Nether, the base's doors go in first. Its tunnels have torches on the walls, iron-bar windows where they run in the open, and a floor of their own over lava. A walled hall stands at the foot of the ladder to the fortress. With no fortress by a tunnel's end, it tunnels out of another door. Nothing of its own cuts in on a Nether trip. A blaze trip heals by its best other food when no golden food can be had.
- The first building is a small home right by its shelter, of a type the architect chooses. Small buildings come whole in one request. Bigger ones come in two or three parts of different height, in three tones. Buildings can have hedges cut with shears, flower beds and shutters. Each is turned so a door opens toward what it serves. The space round it is cleared before it goes up. A castle is a tower and a hall.
- The village has a square: round, in the middle of its buildings, with a campfire and, later, its bell. The architect furnishes it. Every road leads to it.
- Roads are dirt paths with wooden lamp posts. They are graded with the land: level across, a block up or down at most from one cell to the next, the ground cut or filled.
- A mine with every way down blocked is followed by a new one, under an entrance house of its own. All of its mine counts as one for its floors, chests, repairs and the way out. New stairs never run into its other ways. A floor's room is kept clear of fallen gravel.
- It makes day trips for sand and clay for its buildings, home by the evening.
- It sleeps at least every second game day. Alone on the server, it sleeps every night. With its bed taken, it sleeps in the nearest free one.
- No more chests go in its shelter. Its bulky stock goes to the chests in its buildings, which are tidied every day. Things it throws away go where it doesn't walk.
- Fields are sown in rows of two crops. A field is levelled before its water goes in. Water spilt over one is taken up again.
- Scaffolding comes down where it was used. What is left about the land is cleared as a chore. Nothing it builds or cuts is left hanging in the air.
- Joining, it says hello, tells its owner where it is on its way, then comes over.
- It keeps away from more dangers: powder snow, pointed dripstone, bubble columns that pull down, steps beside lava and jumps over deep gaps. Nothing is dug within 16 blocks of a sculk sensor or a shrieker. It never fights iron golems. It fights no patrol by a village. A raid's mobs are kept off.
- Fixes: after a death it goes for its things at once, backing off from a group of mobs. A geode joined to a cave by a narrow neck is closed there, then mined. With its home in the woods, coal comes from charcoal. Ladders are climbed from their lowest rung. A ladder going down through a floor can be stepped onto. It rejoins the server when no land has loaded under it for 10 seconds.

## 0.2.0

- Blaze rods work from start to end. A covered way runs from the foot of its shaft to the blaze spawner, walled and roofed along the fortress floor. Lava beside it is filled in. The bot waits for blazes a few steps back in that way, round its last turn, out of sight of the spawner. They come in to it one at a time for its sword, dropping their rods at its feet. When none has been seen for a while, it fetches the rods lying out by the spawner. It carries a spare shield, eats one golden apple at a time and lets its bow go when a blaze charges. Withered or out of shields, it goes home. "Go for blaze rods" is an order.
- The Nether is walked only through its own ways: its tunnels, walkway, ladder shaft and covered way. It goes up its ladder by itself, as it comes down. Its things lost there are picked up on the next trip, unless they burned.
- Its shield is up in melee. Against archers it is up between their shots. After a death the shield goes back in its off hand. Badly hurt, it eats a golden apple in the middle of a fight.
- Pillager patrols are still left alone, walked round with a margin. One that blocks its way for over a minute is fought, its captain last. A trip held back by a patrol at its portal waits, without counting as a failure.
- New chores: fishing from open water near home, a kitchen (raw food cooked, beetroot soup, bread), and a weekly look into every chest at home. Every chest of a house is opened once it's built.
- Each kind of building says what it looks like and what goes in it, with ranges for its size, floors and height. There are new kinds: smithy, fishing house, potion house, library. Beds go only in homes. A building stands on a stone base of 2 layers. Fields have an opening in front and at the back.
- Roads keep off the edge of a drop. One that runs beside a drop is done again a new way, its old paving taken up.
- Fixes: logs of its own houses are never taken for a tree. Up on the ground it never tunnels to a buried block. Reflexes no longer hand the body back and forth by a creeper. Houses are looked at for mending once a game day. A missing part only a recipe gives (a bowl) is made first.

## 0.1.1

- Ore trips go where ore lies open. Mountains come first: they are worth more for coal, iron, copper and emeralds. Badlands are for gold. Open land is for ore on cliffs and slopes. Trips never go into forests, jungles or swamps, nor along a way mostly through them. Ore remembered from before is gone back to only once it's seen again.
- Ore has no height limit. Ore trips go for ore at any height. They still build no more than 8 blocks up to it.
- No walks go through the dark. Every walk that sets out up on the ground keeps out of unlit caves. Three cases are allowed: its own passages, a target in there itself, or a start in the dark.

## 0.1.0

The first version with a number. What the bot does at this point, in short:

- It lives on its own or helps its owner. It has a day planner over its diary, milestones from wooden tools to blaze rods, and chores that rise the longer they wait. It takes companion roles: guard, farmer, miner, hauler, builder. It defends its owner from anything that attacks them.
- Its mine is a tree. Every way down it dug stays its mine for good, with its floors, sleeves and chests. Floors are numbered by depth in the order they were dug (Floor 7.1, 7.2...). Each floor's sign says so. Stairs are closed off only against danger.
- Its buildings make a settlement. One goes up every 20 game days after the first, each of a kind with a job: homes, a smelting house, a workshop, a farm building, a storehouse, a watchtower, a castle as its treasury. The architect is told the kind, its rooms and their uses, and to make stairs 2 wide. At least 90% of a building comes from stock. Furniture never goes on its stairs. Blocks of a colour are dyed from their plain kind.
- Roads join its buildings' doors, its shelter, its fields, its bridges and its portal. They are paved from stock, with lamp posts.
- Its valuables go into its castle's chests. Its good armour goes onto the armor stands in its houses.
- Ore trips only go where ore lies open (mountains, badlands, open land), never into forests, jungles or swamps.
- In the Nether it has a base round its portal, a tunnel to a fortress with a way down by ladder. It takes blaze rods by a lit spawner with a sword, shooting with a bow from further off.
- It doesn't walk off tree tops, into pits or open ravines, or through dark caves on its trips. It keeps 90 blocks off ocean monuments and 20 off pillager patrols.
