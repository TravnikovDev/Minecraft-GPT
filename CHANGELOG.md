# Changelog

Each version of the bot: what it does that it didn't before, and what was fixed. The version is in `package.json`, shown in the bot's log when it joins and at the end of its `status` reply, and tagged in git (`v0.1.0`).

Numbers: the middle one goes up with new things the bot does, the last one with fixes only.

## 0.1.1

- **Ore trips go where ore lies open:** mountains first (worth more for coal, iron, copper and emeralds), badlands for gold, open land for ore on cliffs and slopes. Never into forests, jungles or swamps, nor along a way mostly through them; ore remembered from before is gone back to only once it's seen again.
- **No height limit on ore:** ore trips go for ore at any height; they still build no more than 8 blocks up to it.
- **No walks through the dark:** every walk that sets out up on the ground keeps out of unlit caves, but for its own passages, a target in there itself, or when it's in the dark already.

## 0.1.0

The first version with a number. What the bot does at this point, in short:

- **Lives on its own or helps its owner:** a day planner over its diary, milestones from wooden tools to blaze rods, chores that rise the longer they wait, and companion roles (guard, farmer, miner, hauler, builder). It defends its owner from anything that attacks them.
- **Its mine is a tree:** every way down it dug, with its floors, sleeves and chests, stays its mine for good. Floors are numbered by depth in the order they were dug (Floor 7.1, 7.2...), and each floor's sign says so. Stairs are closed off only against danger.
- **Its buildings make a settlement:** one every 20 game days after the first, each of a kind with a job (homes, a smelting house, a workshop, a farm building, a storehouse, a watchtower, a castle as its treasury). The architect is told the kind, its rooms and their uses, stairs 2 wide, and that at least 90% of it comes from stock. Furniture never goes on its stairs. Blocks of a colour are dyed from their plain kind.
- **Roads** join its buildings' doors, its shelter, its fields, its bridges and its portal, paved from stock with lamp posts.
- **Its valuables** go into its castle's chests; its good armour onto the armor stands in its houses.
- **Ore trips** only go where ore lies open (mountains, badlands, open land), never into forests, jungles or swamps.
- **The Nether:** a base round its portal, a tunnel to a fortress with a way down by ladder, and blaze rods taken by a lit spawner with a sword and a bow.
- **Safety:** it doesn't walk off tree tops, into pits or open ravines, or through dark caves on its trips, and it keeps 90 blocks off ocean monuments and 20 off pillager patrols.
