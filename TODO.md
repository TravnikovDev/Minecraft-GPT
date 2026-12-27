# Minecraft-GPT roadmap

The main expedition ends when the bot returns to its village after defeating the Ender Dragon. The next goal is to make it a better companion while it keeps a life of its own.

Use this list for planned work. Once a feature is built, move any outstanding in-game checks to the [testing backlog](docs/testing-backlog.md).

## Playing together

The bot already takes orders in chat. It can follow, guard, fetch items and report its status. Start by making longer jobs easier to follow and change.

- [ ] Give a short answer to “Why did you stop?” using the last failed action, what the bot tried and what it will do next.
- [ ] Let the player change part of an order in a follow-up message. If the destination changes halfway through a delivery, keep the load and take it to the new place.
- [ ] Report what actually arrived after a delivery. If supplies ran short, say how much is missing and where the bot looked.
- [ ] Let the player pause a shared job and resume it after a fight or a reconnect. Check the world first so the bot skips work already done.

## After the dragon

Start these as optional trips after [the return home](src/skills/endgame/milestones.ts). Save the route and the last completed step so an interrupted trip can continue without repeating the dragon fight.

### Netherite armour

- [ ] Search bastions for a Netherite upgrade smithing template. Bring it home and make enough copies for the full set while keeping a spare.
- [ ] Mine ancient debris and retreat when lava breaks through. Smelt the debris into scrap and combine it with gold to make four Netherite ingots.
- [ ] Upgrade the four pieces of diamond armour at a smithing table. Verify the enchantments on each piece and equip the finished set.

### Elytra and flight

- [ ] Find an End gateway, reach the outer islands and mark a route back that works on foot.
- [ ] Search End cities for a ship. Remember which cities had no ship, recover the Elytra from the item frame and bring them home before attempting a flight.
- [ ] Make firework rockets and practise takeoff and landing near home. Check durability and supplies before leaving, then switch back to the chestplate after landing.

## Codebase refactoring

- [ ] Separate mine layout calculations from digging and recovery in [mine.ts](src/skills/mine.ts). Check that an existing mine resumes at the same tunnel and branch.
- [ ] Split route selection, tunnel construction and repairs in [netherTunnels.ts](src/skills/endgame/netherTunnels.ts). Keep saved routes usable in both directions.
- [ ] Share the checks for supplies, interrupted trips and returning home across expeditions. Keep each trip's equipment and hazards in its own module.

## Minecraft Java compatibility

- [ ] Update Mineflayer and the required plugins for the newest Minecraft Java Edition versions they support together. Check the local patches against each dependency update.
- [ ] Isolate differences in item data, recipes, containers and block placement. Keep 1.20.4 as the baseline for comparisons.
- [ ] Record results by version for joining, chat, crafting, movement, building, combat and portal travel. List connection support and verified gameplay separately in the [README](README.md#what-you-need).

## Other planned work

- [ ] Provide a one-click installer that checks the runtime and walks the player through the first connection.
- [ ] Let several bots divide a job and share progress without collecting the same supplies twice.
