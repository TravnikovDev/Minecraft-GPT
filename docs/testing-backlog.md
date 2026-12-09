# Testing backlog

Everything built or fixed that **has not yet been seen working in the real game**, in one list. Work through it in your own world (see the setup in [real-game-checklist.md](real-game-checklist.md)), tick what passes, and move failures into a new run table in the checklist. Newest work first.

How to read a row: **do this** in the game, **expect** this in chat or in the log (`Owner says` / `Bot says` lines and the reason the bot gives).

## More for the model to do: deeper plans, failure advice, a wider goal menu (2026-11-28, not yet run)

Past its first day, living its own life. Watch the log for `Planner:`, `Lessons:` and `LLM plan:` lines.

- [ ] A day plan takes 10 to 20 seconds now (medium reasoning) and costs about $0.001 to $0.003 (`LLM plan: … in, … out, $…`); it still arrives, and the bot carries on meanwhile
- [ ] A plan step fails (send it for iron with its mine walled off, or hunting with no animals near) → at once `Planner: planning the day (blocked)`, the bot stands still for those seconds (no new job started and called off), then a new plan in chat that deals with the failure: another way, something first, or not today
- [ ] The same job failing 3 times in a day, whatever count the model asks for (10 raw iron, then 8), and a milestone failing as the fallback too → the diary says "Left out of my plan: … (it failed 3 times today (…); tomorrow again)"; a short plan is not topped up with it either
- [ ] Hurt or hungry before a mine step, or a job refused at night after an attack → "Couldn't do …" in the diary, no new plan for it, the plan goes on with its next step, and the job is not counted as failed
- [ ] A hunt step with none of that animal known, fishing with no water near, mending the mine while hurt → "Skipped … from my plan: …", no new plan; a fishing step in the dark waits for the day
- [ ] Left running for hours: "how much have you spent?" stays under about a thirtieth of 80% of the cap per day; past it the log says "my plans have used their share of the month's budget so far" once an hour, chat still answers, "make a new plan" still works
- [ ] Reconnect while a plan is being made → "Planner: reconnected while planning; that answer is dropped", and planning works again at once
- [ ] "what's your plan? make a new one" while it is thinking over a failure → it waits for that answer, then plans around your request (no "I couldn't make a plan just now")
- [ ] Stuck on a plan step → the diary line gives the place: "Gave up on …: stuck at X, Y, Z on the way to X, Y, Z: …"
- [ ] Nothing works for a while (every step fails) → new plans come less and less often (1, 2, 4, 8, 15 minutes apart), never more than 20 in an hour; one step done and the next failure is planned for at once again
- [ ] A milestone failing at night (its mine work) → a new plan too, with mine work in it
- [ ] The third dusk with day summaries → `Lessons: looking back at what I've learned.`, the diary "Looked back at what I've learned: N lessons written down", `lessons` in `db.json`; then again every 7 game days; "what have you learned?" in chat answers from them; "how much have you spent?" lists lessons
- [ ] First game run (2026-11-28, 17:09 to 17:29): the lessons call, the dusk plan and an idle plan all worked ($0.0004, $0.0009, $0.0008); "looking after my fields" was planned and done; a step cut off by the night routine went back to pending with no new plan. Found and fixed, to see again: the three below
- [ ] The dusk plan arriving during a plan step (down its mine, mid-trip) → log "Planner: … is finished first; the new plan starts after it", the trip goes on, the diary says "Done from my earlier plan: …", then the new plan's first step; "make a new plan" from you still stops the step at once
- [ ] Its plan finished → `Planner: planning the day (idle)` and it stands still those seconds (no "milestone: …" task started meanwhile); the new plan's first step starts right after
- [ ] The next dusk after this update → lessons written again once (they were general advice): each one names a place, a number or a thing from the diary, or the list is empty; failure lines in the diary now end with "(at X, Y, Z)"
- [ ] A new plan arriving while a step runs, and starting with that same step → the step finishes once ("Done from my earlier plan: …") and the new plan goes straight to its second step
- [ ] A new plan in chat → its line once; the extra note only when it says something the line doesn't; at dusk the old plan isn't told just before the new one replaces it
- [ ] Plans use the new goals when they fit: "looking after my fields" (harvest, sow, bread), "fishing for food" (with a rod or 2 string, by open water), "hunting cow (up to 3)" (leather armour after), "collecting 4 flint" / "collecting 8 raw copper" / "collecting 8 iron ingot" (chests first, then gravel, the mine, the furnace), "mending my mine" (stairs and floors gone over, by night too)
- [ ] Collecting a deep ore (redstone, gold, lapis) or what's smelted from one (gold ingots), or crafting something made of them, before its shield, bucket and iron armour → left out of the plan with those named; copper once it has 32 → left out ("it has its fill")

## Architect review fixes (2026-11-26, not yet run)

- [ ] Pave the stairs, then send it mining: the paving is still there after the trip (stair care no longer digs it out)
- [ ] A trapdoor or lantern of yours on its shelter's stairs: still there after a night and a shelter repair
- [ ] A lighting spot it can't reach (across water): the grade finishes without it, and its day goes on
- [ ] No weapon and a creeper chasing it: it keeps running (no "leaving it be"); a creeper left be that comes round the wall in sight is noticed again
- [ ] At night with no planks or sticks, making torches: it never walks out to chop trees
- [ ] A table or furnace placed in the mine: in a side wall niche, never where a hub's tunnel starts
- [ ] Farm: a fence or lantern of yours on the plot is left; your farmland is never claimed
- [ ] Out of lava and burning with a water bucket: water poured at its feet and scooped back up

## Reflexes and progression from the "Great Test" deaths (2026-11-26, not yet run)

Each death in the game test that led to these is in the commit messages (9fabd7c, 65cbbca, 48b7af1 and after).

- [ ] Out of air in a two-high water pocket under a ceiling → `Drowning reflex: a ceiling over me; swimming to air at ...` and it surfaces to the side
- [ ] Out of air in a tunnel dug into an aquifer (flowing water) → it swims back the way it came; near a shipwreck it never pushes into waterlogged stairs
- [ ] A creeper flickering in and out of sight while it swims → one `Creeper reflex: creeper ...` line, not hundreds; walks home don't fail with "the goal was changed"
- [ ] Drops into a lava pocket under a shaft → `Lava reflex: touching lava ...`, out along the pool to the corridor (never jumping at the 2-high shaft); later walks go round the spot
- [ ] Out of lava, still burning, with water within a few blocks → `Lava reflex: on fire; to the water ...`; with none near it lets go at once
- [ ] Walks past lava diagonally behind the rock in a tunnel corner → no lava reflex at all
- [ ] Dies in lava → "I died in lava; my things burned, so I won't go back for them." (no walk back down)
- [ ] Hurt (under 12 health) or with under 6 food when a mining milestone comes up → "healing before I go down the mine" / "too little food", tried again 2 minutes later
- [ ] Coal found → torches made (16) before going for iron; first iron goes to a shield (off hand), then a bucket filled with water, then iron armour, then the iron sword, axe and shovel

## Phase 9: the Nether and the End (2026-11-26, not yet run; see Log Entry 18)

After diamonds, living its own life, it goes on to the Nether and the End. Best tried one milestone at a time in a creative test world first (give it what the milestone needs).

- [ ] Shield (worn in the off hand), bucket, flint and steel (flint from gravel)
- [ ] Portal: obsidian in sight mined (never off a lava pool's top), or a lava pool's top turned to obsidian with a bucket of water (the water taken back); a frame near home with cobblestone corners; "My Nether portal is lit at ..."
- [ ] Into the Nether with flint and steel, a gold helmet on (it stays on there), blocks; the portal on the Nether side remembered; a portal blasted out is relit on the way home
- [ ] Zombified piglins and piglins left alone unless they attack; endermen never first
- [ ] A fortress found by walking out in legs; by the spawner it waits for blazes (no "I'm stuck" while it waits), backs off and eats when hurt; rods up to what the eyes need
- [ ] Pearls from endermen at night
- [ ] Eyes crafted at home; throws saved (worlds/<id>.json "endgame.throws"); a second throw from the side; "My eye of ender went down: the stronghold is under ..." (check with `/locate structure stronghold`)
- [ ] Digging down, following stone bricks to the portal room; an eye in every empty frame; up onto a frame and into the End
- [ ] The frame filled → "The End portal is open!" and "the End portal" counts as reached; the next milestone is the trip through it, also after a restart or a night at home (it walks back to the portal room first); no trip back to the Nether for a spare eye
- [ ] Before the stronghold: a bow and 32 arrows made at home (string from its chests or from spiders, feathers from chickens, flint from gravel, 8 arrows at a time); a spider it can't get to is passed over; the trip to the End waits for the bow
- [ ] In the End: onto the island, crystals shot if it has a bow, the dragon hit when it perches by the exit portal, never near the edge, away from dragon breath
- [ ] The dragon dead → "I freed the End!", then into the exit portal; the credits don't hang it; "I'm home from the End!"
- [ ] Dying in the Nether → back through its portal for its things; in the End → "my things there are out of reach"
- [ ] `bun run test` never calls the model (no "LLM plan" lines; usage.json unchanged)

## Phase 8: companion roles (2026-11-26, not yet run; see Log Entry 17)

Each role is a standing order ("be my guard", "be my farmer here, put the wheat in the chest next to me", "mine iron for me", "sort my chests", "build a hut here"); "what's your job?" and "you're off duty" are answered in code.

- [ ] Guard: follows you; a zombie or skeleton near you → it fights it, then follows again; never a creeper, an enderman, a zombified piglin, a villager, a wolf or another player
- [ ] Guard at low health → the combat reflex retreats and the guard doesn't walk it back into the mobs
- [ ] "stop" while guarding → it stops; a minute later it goes on; "off duty" → it stops for good
- [ ] Guard "stay here" / "patrol here" → it stays at (or walks round) the spot, back there after a fight
- [ ] Farmer: harvests the ripe crops of the field only (not the village's), replants, puts the crops in the chest you showed, keeps seeds; nothing ripe → no shift; at night it rests
- [ ] Farmer on a keep-out field → "As your farmer: the field is in a keep-out area ..."
- [ ] Miner "mine iron for me" → mining trips, the ore in the chest; "mine bananas" → "I don't know ... as something to mine"
- [ ] Hauler with 3+ chests around → each kind of thing ends in one chest; its own tools and food stay with it; a double chest is sorted once
- [ ] Builder "build a hut here" → materials got (chests, mine, trees), terrain cleared, walls then roof; your chest in the footprint is reported, never broken; "The hut is finished" and it goes off duty
- [ ] New job while one runs ("be my miner" while farming) → the farming shift stops at once
- [ ] Friend: "how was your day?" → an answer from its diary
- [ ] `SERVER_AUTOMATION=forbidden` → "go live your life" and jobs are refused; `SERVER_CHAT_SPACING_MS` slows its chat

## Phase 7: the diary and the day planner (2026-11-26, not yet run; see Log Entry 16)

Past its first day, living its own life ("go live your life"), the bot plans its days with the model: at dusk, when it has nothing left to do, after a death and when you join.

- [ ] Dusk → log "Planner: planning the day (dusk)", then in chat its plan ("… Next: …, then … (0 of N done)"); in the morning it works through it ("plan: …" tasks)
- [ ] "what's your plan?" → the plan in chat at once (answered in code)
- [ ] "skip mining today, get food instead" → "Okay, let me plan my day around that.", the running step stops, a new plan with food first
- [ ] "what did you do today?" → the last lines of today's diary (in code); "what happened yesterday?" → yesterday's summary
- [ ] "how much have you spent?" → "This month (…): $… of $10 in N calls (chat …, day plans …)"; `usage.json` grows
- [ ] A step it can't do any more when it starts → "Skipped … from my plan: …" in the diary; a step that fails → a new plan at once (see the 2026-11-28 section)
- [ ] "stay with me" while a plan step runs → it stops, nothing new starts
- [ ] Network off (or `LLM_MONTHLY_CAP_USD=0`) → no plan; it follows its milestones as before; "what's your plan?" says why
- [ ] Restart while a plan step runs → the step is done again, not skipped
- [ ] Night → plan steps only under ground, after it's home; the rest wait for the morning
- [ ] You online but quiet for 5 minutes, a plan made while you were away → it tells you the plan once
- [ ] Its mine in a keep-out area ("keep out of here" at the mine) → mining steps left out of the plan ("my mine is in a keep-out area")
- [ ] `/time set day` in the evening, or a trip to the Nether → its day count doesn't jump or freeze (worlds/<id>.json "dayCount")
- [ ] 3–5 game days alone → the diary reads well (worlds/<id>.json "diary"), the plans make sense, the cost stays around a cent a day

## Past the first day: mine, iron, and the hang at open steps (2026-11-25 to 26, see Log Entry 15)

**Seen working in the owner's game**
- [x] First day 6 of 6 in a new world, then on into the mine by itself
- [x] Coal, 10 raw iron, smelted at home, an iron pickaxe, iron tools
- [x] Hub mine: forward 50, right blocked, left 50, then "digging the stairs 20 steps deeper", and the next level's forward tunnel
- [x] Water next to a tunnel is plugged and it digs on; scaffolding comes down after a trip; it works on in the mine at night
- [x] Up a tree at spawn → onto the trunk and chops it from the top down
- [x] Shelter checked after a restart and mended (holes over the doorway, the door to the mine)
- [x] After the face fix (`4e219f0`): long walks, hunting 55–80 blocks out and the mine stairs with no "Walk stalled" lines; "server moved me back" stays near 0
- [x] After a death with a shelter and a bed: "Home. Putting things away, cooking and checking my tools." then "Done at home."
- [x] No pickaxe, cobblestone in its chests → takes it from the chest and makes stone tools (no "I don't know how to get cobblestone")

**Not yet seen**
- [ ] Stairs deeper over water or a cave two blocks from anything solid → "Filled the hole … (2 support blocks from … first)" and the stairs go on
- [ ] Start of a mining trip with coal → holes in the stairs' floor or side walls filled, a torch every 6 dark steps (log: "Mine: looked after my stairs: N holes filled, M torches put up.")
- [ ] Stuck on a step in its own stairs → never digs into the stairs' floor or side walls; never wanders off through the caves
- [ ] Out of air in water on a walk → swims up but never forward off a drop; the next walk goes another way
- [ ] Hunting far from home with raw meat → walks home and cooks in the shelter's furnace, with coal or wood from its chests; no new table or furnace out there
- [ ] Owner beside it when it dies → no "Got …, thanks!" for its own things; a real toss still thanked
- [ ] Monsters near its bed all night → "There are monsters nearby, so I can't sleep." once, not every 30 s
- [ ] 200 cobblestone in its chests → the stairs made a block higher and paved with cobblestone stairs
- [ ] Iron armour, 3 diamonds, a diamond pickaxe (Tier 3 milestones)
- [ ] Berry bushes → walks around them at one block, never through
- [ ] The owner's commands by their names after the one command list (`ed9151d`): "set base here" (now `setBase`), "go home and tidy up" (`homeChores`)

## Fixes from the 2026-11-25 hillside game test (not yet re-tested)

The shelter was built into a hill under a tree and its mine came out into a ravine. Re-check in a world with hills and caves:

- [ ] Shelter under a tree → logs and leaves in its walls or roof are broken out and replaced with dirt or stone (log: "Placed dirt at …" where the leaves were)
- [ ] Mine stairs that cross a cave or ravine → every step gets a floor; where nothing is next to it, a support block goes under the previous step first ("Filled the hole … (a support block at … first)"), and the step gets side walls
- [ ] Mine stairs over a cave with no dirt or cobblestone carried → the mine stops there and says it needs dirt or cobblestone; next time it carries on from that step
- [ ] Craft from inside the shelter with the only table 16+ blocks away → it walks there (the long way if needed); never a second table within 50 blocks ("There's a crafting table at … already")
- [ ] Walk out of the shelter → no dirt scaffold left inside the room, stairs or doorways
- [ ] Close the LAN world while it works → no "Task started" lines until it's back

## Phase 6: skills and the first day (2026-11-25, first run 2026-11-25: 5 of 6 milestones, see Log Entry 14)

The bot can now live its own life when the owner lets it: it works through a player's first day (wooden tools, a shelter, stone tools, food, a bed, two chests) and goes into its shelter at night. It's **off until you say so**. Every "make me X" now goes through one planner that gets the materials, a table and the tools first.

Best in a **fresh world**: open it to LAN and start the bot; it greets you and starts its own life after 30 seconds without an order.

**The plan's checks**
- [x] (5 of 6 in the first run; 6 of 6 in the hillside world, Log Entry 15) Fresh world, "go live your life" → within a game day: "Milestone: wooden tools (1 of 6 …)", then a shelter, stone tools, food, a bed, chests, and finally "I've got everything for my first day …"
- [ ] Give it an order halfway ("come here") → it comes; a few seconds after, it goes back to the milestone it was on
- [ ] "stop" while it works on a milestone → it stops, and doesn't start the next one for a minute

**Autonomy and progress**
- [x] Before "go live your life": it stands and waits; no tree cutting near your base (older builds; now it starts on its own after the 30-second greeting)
- [ ] Joining: "I'm here. Anything you need? …30 seconds…", then its first milestone; an order in those 30 seconds runs first; "stay with me" keeps it waiting, also after a restart
- [ ] "what's your progress?" → "First day: N of 6 done (…); still to do: …"
- [ ] "stay with me" / "take a break" → "Okay, I'll wait for your orders."; the current milestone finishes or you say stop, no new one starts
- [x] Restart the bot after "go live your life" → it carries on by itself (the choice is remembered)

**The planner (acquire)**
- [ ] Empty inventory, "make a stone pickaxe" → chops a tree, makes a table, a wooden pickaxe, mines stone, then the stone pickaxe; no back-and-forth loop
- [ ] No trees within reach (a desert or the ocean) → gives up within a minute or two with "couldn't get … logs", not forever
- [x] Its pickaxe breaks while mining → it makes a new one (stone, from its chests' cobblestone; never wood once it has had stone)

**The progression tree**
- [ ] Fresh world, no coal in sight, "make 4 torches" → wood, a table, a wooden pickaxe, cobblestone, a furnace put down, charcoal from logs, then torches
- [ ] With coal ore in view → it mines the coal instead (no furnace)
- [ ] With only a wooden pickaxe, "get me iron" → it makes a stone pickaxe first, mines raw iron, smelts it into ingots
- [ ] "get me a diamond" with nothing → it works up the whole tree (stone pickaxe, iron, furnace, iron pickaxe) or says which step it couldn't do

**The shelter and the night**
- [x] First dusk → "Digging a shelter for the night.": stairs 5 down, a 3x3 room 2 high at the bottom; dug in the open (not inside your house), never into water or lava
- [ ] Cut the dig off ("come here") and let it go back → it finishes the same stairs, no second staircase
- [x] (after fix 821aad5; before it, it sealed itself out and died) Inside at night → the stairs are closed with 3 blocks from inside; no mob gets in
- [x] Morning → it opens the stairs and comes out by itself, and goes on with its milestones
- [ ] Ask it to "come here" at night → it digs out of the shelter (its own blocks) and comes

**Bed and chests**
- [ ] With sheep around: it hunts 3 of one colour (only as many as needed), crafts a bed, puts it in the shelter and sleeps (spawn point set; "where is your bed?" answers)
- [x] No sheep around → "I couldn't get a bed yet: … no sheep around. I'll try again later." and it moves on to the chests
- [x] Chests → two chests in the far corners of the room, not in the walkway
- [ ] (every deposit reported "refused" in the first run; fixed in 525d05a, not re-run) The cheap stuff (dirt, cobblestone…) goes in the chests, tools and food stay with it
- [ ] Your own bed nearby → it never takes yours; its bed goes in the middle of its room

**Found in the first run (fixed, re-check)**
- [ ] Nothing to hunt near the shelter → "No animals around here; I'll look farther …", walks off and hunts there (worked for food: pigs south-east; re-check for sheep)
- [ ] On its own errands it never asks "(yes/no)" in chat; the log says "Deciding on my own …"
- [ ] "come here" while you walk about → it sets off at once (it used to stand 20 s, then "stuck")
- [ ] "gather 20 cobblestone" → it mines stone (it used to say "I couldn't collect any cobblestone")
- [ ] "make an iron pickaxe" with stone tools → "(iron ingot: smelted from raw iron in a furnace; raw iron needs a stone pickaxe) Should I go get them?", then the whole chain
- [ ] A furnace or table put down on grass → on solid ground, never where the bot stands
- [ ] Two worlds: memory of one never shows in the other (worlds/<id>.json); back in the first world it remembers its shelter
- [ ] Gathering wood and digging tunnels: no pause between blocks (log timestamps show under a second)
- [x] A whole night inside → no "I'm stuck" after two minutes; the seal stays closed until morning

## Phase 5: perception, memory and the Narrator (2026-11-25, not yet run)

The bot now remembers places, chests, where it died and where to keep out, across restarts, and answers from memory. Everything it says goes through one Narrator: answers first, task reports never lost, running commentary trimmed. db.json is upgraded on the first start (the old file is kept as `db.json.v1.bak`).

**The plan's checks**
- [ ] Put cobblestone in a chest it opens ("put the cobblestone in the chest"), restart the bot, then ask "do we have cobblestone?" → "… cobblestone in the chest at x, y, z" from memory, without walking there
- [ ] Fight a few mobs (or let it) → chat stays readable: no line repeated, commentary like "Attacking zombie!" doesn't pile up
- [ ] Let it die, then ask "where did you die?" → "I last died at x, y, z (overworld), N min ago."

**Memory**
- [ ] First start after the update → the log says db.json was upgraded and `db.json.v1.bak` exists; its base, mines and chests are still known ("where is the base?", "where are the chests?")
- [ ] Break a crafting table it knows (or a chest), then ask "where are the crafting tables?" → the broken one is gone from the answer
- [ ] Restart, walk it past a remembered chest you broke while it was offline → it forgets it (log: "The chest at … is gone")
- [ ] "where is your bed?", "where is the mine?", "where is the iron?" → answers from memory, or "I don't know …"

**Keep-out areas**
- [ ] Stand by some trees and say "keep out of here", then "gather wood" → it picks other trees; no failure loop
- [ ] "you can work here again" at the same spot → it may use those trees again
- [ ] On a server with a land claim (or spawn protection), ask it to dig inside → after two blocks put back: "… the server put it back (a protected area?)", and it stops trying there for 30 minutes

**The Narrator**
- [ ] Ask "where are you?" while it's busy and chatting → the answer comes first
- [ ] Whisper it a question (`/msg MinecraftGPT where are you`) → the answer is whispered back; ask in public chat → answered in public
- [ ] Log out while it works, log back in → "While you were away:" and up to 5 lines of what happened
- [ ] `stop` in the middle of "come here" → no late "Coming: 60% of the way." after it stopped
- [ ] A long answer from the AI → split over a few lines, nothing cut off

**Status**
- [ ] "status" while it gathers and a creeper is near → "Gather wood (paused: dealing with a creeper); next: …. Health …, food …. Night …. 1 hostile near (creeper 6 blocks). You're N blocks away. I'm at …"

## Phase 4: arbiter and reflexes (2026-11-25, not yet run)

One arbiter now decides what the bot does. Reflexes pause a task instead of fighting it; the owner calling the bot cuts in, and what it was doing carries on afterwards with what's left. The bot eats and puts armor on by itself, between its own actions (the auto-eat and armor plugins are gone).

**The plan's checks**
- [ ] "gather 10 wood", then lead a creeper to it → it deals with the creeper (or runs), then goes back to chopping; in the end it has 10 new logs, not more
- [ ] "gather 10 wood", then `come here` halfway → "Coming!", it comes; then "Back to gather wood." and it gathers only the rest
- [ ] Mid-fight (or while it dodges a creeper) say `stop` → it stops fighting at once and stays quiet for about a minute

**Pausing, not fighting over the body**
- [ ] While it mines, let a zombie attack it → it stops digging, fights, then finishes the same block and carries on (no "failed" in the log)
- [ ] Let it get hungry (food 14 or below) while it mines → it eats between two blocks, never in the middle of one; log "Ate cooked beef (food …)"
- [ ] Hurt it badly while it carries food → it eats straight away even mid-task
- [ ] With only rotten flesh and full-ish food → it doesn't eat it; starving → it does
- [ ] Give it better armor while it works → it puts it on between actions
- [ ] It stands in deep water idle → it treads water; underwater with little air while walking → it swims up, then walks on

**Order and resuming**
- [ ] "craft a chest" then "put the cobblestone in the chest" → the second waits ("Okay, I'll do that after I finish craftItem") and then runs
- [ ] "go to x y z" far away, then "follow me" → it follows; when you say `stop`, it doesn't go back to the old trip
- [ ] "status" while it works and more is waiting → "Doing …, N more queued"
- [ ] It dies while you've queued things → it goes back for its things, makes a starter kit, then comes to you (in that order)

**Getting unstuck**
- [ ] Trap it in a 1-block hole with a task to walk somewhere → after about 45 s it jumps and steps aside; later it plans again; finally "I'm stuck, so I gave up on …"
- [ ] Right after it gave up, ask it to go to the same spot → it says it can't get there at once (it remembers for 10 minutes)
- [ ] Ask it to smelt (a long wait at the furnace) → it does **not** give up as "stuck" while waiting

## Phase 3: verified actions (2026-11-25, not yet run)

Every action now checks the world afterwards and says why it failed: *I can't find a way there*, *it's out of my reach*, *the server didn't let me (a protected area?)*, *it took too long*, *I stopped*, *there's no room*, *I don't have the right tool*.

**The plan's checks**
- [ ] Ask it to break or collect a block it can only reach by crossing lava → "I can't find a way there", not a fake "Collected"
- [ ] On a server with a protected area (spawn protection, a claim plugin), ask it to place a block inside it → "…the server didn't let me (a protected area?)", said once, no retry loop
- [ ] Ask it to craft something at a crafting table, and break the table just as it walks up → it gives up within about 10 s with a reason, and takes the next command

**Walking**
- [ ] "go to x y z" somewhere unreachable (an island, a sealed room) → "I couldn't get to … : I can't find a way there"
- [ ] "go to x y z" far away, then `stop` halfway → it stops at once and says nothing more about the trip
- [ ] "return to base" → "Returning to base!", then "I'm back at the base" only when it arrives
- [ ] "go to the furnace / chest / mine" → "I'm at the …", or "I don't know where the … is"

**Breaking, placing, farming**
- [ ] "collect 10 coal", with its pickaxe nearly broken → when the pickaxe breaks it crafts a new one and goes on; "Collected 10 coal ore", or "Collected 6 of 10 …" if it ran out
- [ ] "place a chest" where there's no room → "I couldn't place the chest: something is in the way" (or "there's nothing to put it against")
- [ ] "place the chest near my bed" → it's placed touching the bed, or a reason
- [ ] "harvest the wheat" on a farm → ripe crops broken, **seeds replanted on top of the farmland** (they used to be "planted" under it)
- [ ] Torches in a tunnel still go on the side walls every 7 blocks (torches have no collision box; the new check had to allow for that)

**Inventory and chests**
- [ ] "give me 20 coal" when it has 12 → "Gave 12 of 20 coal"
- [ ] "discard 64 dirt" when it has 30 → "Discarded 30 dirt"
- [ ] "put the cobblestone in the chest" with the chest full → it says the chest is full and what it still has; nothing lost
- [ ] "take 10 iron from the chest" with its inventory full → "My inventory is full now"
- [ ] "what's in the chest" while the chest is somewhere it can't reach → "I couldn't look in the chest: I can't find a way there"

**Crafting, smelting, cooking**
- [ ] "smelt 8 raw iron" → it fuels and fills the furnace, waits, takes the ingots out, and closes the furnace
- [ ] "cook the food" with a campfire nearby → raw food goes on the campfire and comes off cooked
- [ ] "craft sticks" (and any craft) → "Crafted N …" with the real number

**Beds, riding, weapons**
- [ ] "go to sleep" at night → "Good night!"; by day → it uses the bed (spawn point set) and says what the server said
- [ ] "get in the boat" / "ride the minecart" → it really sits in it, or says it couldn't
- [ ] "equip your best weapon" → the sword is in its hand (and a shield in the off-hand if asked)

**Connection**
- [ ] Close the world (or restart the server) while it's walking, digging or crafting → after it rejoins, tidying up, replanting and making room still work (no flag left stuck)

## "stop" and idle chores (2026-11-25, not yet run)

- [ ] Drop some items near it; while it walks over to pick them up (or replants, or takes down scaffolding) say `stop` → it stops at once and stays put for about a minute; no chore starts again
- [ ] Give it a command while it's tidying up → the chore ends and the command starts straight away
- [ ] While idle with a full inventory near loose items → it does **not** start making a chest on its own (only tasks you give it may)

## Gameplay fixes from 2026-11-25 (not yet re-tested)

- [ ] Fill its inventory while it mines underground → a 2-high niche in the tunnel wall holds the new chest; about 4 cheap stacks go in; it keeps its coal, sticks, logs and the ore it's mining
- [ ] "follow me", then climb a cliff → it walks around; no pillar
- [ ] Let it fight mobs at night until it's hurt → "I'm badly hurt, backing off!", it runs about 16 blocks, then carries on once healed
- [ ] "give me half your coal" → half of what it carries
- [ ] "stop, craft a torch" while it's busy → it stops, then crafts (both parts of one message)
- [ ] Throw it an item, then let it pick up a zombie's drop → thanks only for the thrown item
- [ ] "hunt cow" with only one cow around → "Hunt it anyway?"
- [ ] "come here" twice while it's walking to you → "On my way, N blocks to go!" (the walk doesn't restart)
- [ ] Let it die in a cave, then watch → it walks (or tunnels) down to its things instead of stopping on the surface above
- [ ] "let's get out from here" underground near water → it turns another way instead of digging into the water

## Phase 2: Catalog and identifiers (not yet run)

- [ ] "collect 3 diamonds" → it mines diamond ore (stone or deepslate), no question
- [ ] "gather wood" in a cherry or mangrove forest (or by crimson/warped stems) → those logs, the right planks
- [ ] Give it an iron pickaxe and an iron axe, then "how many axes do you have" → one
- [ ] "craft dimond sword" (typo) → "Did you mean diamond sword?"
- [ ] "go to bed" in a cave with bedrock nearby → a real bed, never bedrock
- [ ] "discard stone" while carrying a stone pickaxe → only stone blocks are dropped

## Phase 1: Session and Body (not yet run)

- [ ] Restart your server while it's gathering → it reconnects, stays idle, nothing fires twice
- [ ] Kill and restart the bot process → it comes back the same
- [ ] Kill the bot (in game), then restart the bot process straight away → after rejoining it still goes back for its items
- [ ] Send coordinates, restart the bot, then `come here` while it can't see you → it heads to those coordinates
- [ ] Ask for something, then "do that again" or "no, the other one" → it understands
- [ ] A zombie attacks it while it walks to you, then `stop`, then `come` → it stops fighting at once, then comes without wandering back to the old task
- [ ] "follow me", let a mob chase it, run off → after the fight it follows again
- [ ] Stand by penned-in creepers, `stop` → it stops dodging and stays quiet for about a minute
- [ ] Lead it through a door it can't open (adventure mode or a protected spot) → "The door … won't open; finding another way", no digging
- [ ] Restart the server while it's fighting or dodging a creeper → it rejoins idle

## Phase 0 and older fixes (not yet run)

- [ ] Turn Wi-Fi off, then `stop`, `come here`, `status` → all three still work
- [ ] "you're stuck, move away" → it walks about 10 blocks away and stays responsive
- [ ] Mobs hit it while it's busy → it fights back (the task pauses), then carries on
- [ ] `stop` during a boat trip → it lands and picks up its boat before the next command
- [ ] Craft at a table it can't reach → it walks the long way to it; it never places a second table within 50 blocks (owner's rule, replaces the old "uses its own table")

## Owner's priorities (2026-11-27)

- [ ] New world in a snowy/icy/desert/ocean biome: "This isn't a good place for my home (...)", it walks on (up to 500 blocks) and builds where the biome is good, with 24 logs and 3 animals near and a dry way down for its mine
- [ ] Day one order: wooden tools, shelter, stone tools, 20 logs, chests (furnace, table), bed; then the mine; the first field after the mine starts; lit home and food stock never hold the mine up
- [ ] Rotten flesh picked up and kept; eaten when there's nothing better
- [ ] At dusk down in the mine it keeps working; with armour, an iron sword and a bow with 16 arrows it works outside at night too
- [ ] A floor with one sleeve done and no iron for a pickaxe and sword: "on down to the next floor"
- [ ] In the woods, after stone tools: "a clearing round my home": every tree within 16 blocks of the shelter's entrance felled (not replanted there)
- [ ] Starving with no food: no more breaking oak leaves for apples (switched off)
- [ ] Trees felled from the top: it gets on top of a straight trunk (pillaring beside it if needed), breaks the log under its feet down to the ground; acacia, 2x2 and 1-2 log trees from the bottom
- [ ] Shelter dug through gravel: what falls into the room or a doorway is dug out (top first, again while more comes down) and the roof hole above patched; gravel already lying in a room counts as "fixing my shelter"
- [ ] Night with no stone tools yet but the stone and wood for them in its bag: the shelter's table goes in its spot, the tools are crafted inside, then the furnishing
- [ ] Giant 2x2 trees (jungle, dark oak, big spruce) and jungle trees over 6 logs are never cut, for wood or for the clearing (the clearing counts as done with only those left); with no other tree near it goes further for wood
- [ ] At night, not well equipped: no idle chores (taking down scaffolding, replanting, tidying); they wait for the morning
- [ ] Bridges: with its house in sight, once a game day, the log says where the next one goes ("Bridge: the next one goes at ..."), within 90 blocks of the house (its shelter without one); no swims are needed; a pond gets none, and a river gets another one only where it's about 50 blocks or more to walk round. As a low-priority job: "Built a bridge near my home (N blocks across)."
- [ ] Every mine floor's room gets a crafting table in its front-left corner and a furnace in its back-right corner ("Put a crafting table and a furnace in the 1st floor's room of my mine"), old floors too; crafting and smelting underground use them
- [ ] Mine stairs dug over a cave: "Cave under the step at …: its floor put in first" before the step is dug; the bot never falls in, even with a mob coming up
- [ ] A mine trip that starts up top ("Down to my mine by its stairs: to step N"): in by the shelter and down its stairs, never a shaft dug down from the grass
- [ ] Its bag full and something it needs in its chests: it makes room (cheap stuff into the chests) and takes it, never off to the trees or the rock instead
- [ ] Stairs blown open or crossing a cave: "Mine: looked after my stairs: N holes filled" fills floor, both walls (5 high) and roof; "step N closed in" after each new step; with stairs still open: "my mine's stairs aren't whole yet", no mining below
- [ ] A spider in its mine or a cave by day is fought ("Combat reflex: fighting spider"); one that bites it in the light is fought back too
- [ ] A field's path: the ring outside its fence dug down to the field's level (banks, tall grass), an opening on the side facing home (no gate: one from before taken out), torches on the corner and middle posts (made from coal it has)
- [ ] With a lot of wood (64 planks' worth beyond its 20 logs, bag and chests): its furnaces burn planks (workshop, cooking, smelting ore), coal kept for torches
- [ ] At night it works on (milestones, trees, chores); a mob hurts it: "Attacked at night (zombie): off to my shelter", the night routine, in its shelter till morning
- [ ] A new field never on the way of its mine's stairs (34 ahead of the shelter's back door, 2 either side); walks never go over its bed
- [ ] With 256 copper (raw, ingots, blocks; chests and bag): copper ore in sight and in its tunnels' walls is left
- [ ] Taking down scaffolding: walks to it never place blocks; a pillar too tall to reach from the ground gets a column of its own beside it, then both come down on the way back (no loop)
- [ ] Coal is needed (a plan's step, the milestone, torches, the shelter's stone, "go on a coal trip"): "Off to look for coal outside", round its home 96 blocks out, "Coal outside: N showing at ..." for each spot it goes to, all of a spot that can be reached is taken, and at least 64 if there's that much; its walks break no ground, dark caves are left alone
- [ ] Too little coal outside: home, and "made N charcoal from logs" (32 at most in one go; logs from its chests first, its 20 kept); no second trip out that game day, and the next one goes round 192 blocks out; with no charcoal either, its mine; at night once attacked, no trip out
- [ ] Charcoal counts towards the 64 coal for the shelter's stone
- [ ] Wood: the chore fills its chests up to 256 logs, then 128 planks (made from what it cut, or from logs its chests have over 256); with both there, plans don't cut wood any more; a job short of wood still gets its own
- [ ] Hurt and backing off: a mob right on it (any kind) is fought ("cornered by cave_spider"); spiders and cave spiders within 4 are fought, not run from
- [ ] No way home up its broken stairs: "putting them back as planned, from step N up", each step cleared and closed in, up to the shelter; pokeholes open to a cave: "my pokeholes open into a cave … plugged" (tips and floors too)
- [ ] A zombie on it while a creeper is 5+ blocks off: the fight goes on (no "stepping aside" every half second); cave openings plugged only standing in its own tunnel beside each ("plugged N of M from inside"), never while hurt or with mobs near
- [ ] Sealing cave openings stocks filler blocks first
- [ ] Ore uncovered by a sleeve or pokehole column is mined at once ("Mine: mined N ore my tunnel uncovered"), the vein behind it too, floor holes filled; diamond/gold with only a stone pickaxe: "needs a better pickaxe … waits"
- [ ] Restocking food (not hungry): "Cooking: left N beef cooking in the furnace; back for it after my next job", it walks off at once; after its next task "checking the furnace I left cooking" takes it out ("took N done items"); hungry, it still waits for the food
- [ ] Its new bed in the evening: it lies down to set the spawn point and gets straight back up while it's working time; any walk while in bed: "In bed with somewhere to go: getting up first"
- [ ] After the clearing cuts trees, with 32+ spare logs (beyond its 20; bag and chests) and its light under 128 torches' worth: "Workshop: left N oak log smelting into charcoal" in its home furnace (planks burnt, never coal), checked after its next task; torches topped up to 64 from coal or charcoal
- [ ] A walk to something by its mine's shallow stairs (ore seen from the stairs, back down to the mine) never digs the ground within 3 blocks of them, from the grass or from below: it goes in through the shelter's back door and down the stairs
- [ ] A new home site: "mine way not clear" where its mine's diagonal down to the 2nd floor has a cave (open cells with ground over them) in or beside it, like water or lava; it walks on to look
- [ ] Stairs running into an open cave: "Cave through the step at …: its floor built first" (with supports, from the step above), then walls and roof; it never steps into the open step first; a support never goes where it stands
- [ ] Stairs turned at a floor toward its furnace or table: the furnace/table it dug out goes back in the room's forward middle, never into the new stairs
- [ ] A floor's room beside a cave: "my 1st floor's room opens into a cave (N openings); plugged …" on the trip's first visit to that floor
- [ ] Stuck where every walk stalls on the spot ("path partial, 0 moves") for 2 minutes: "Walled in at …; breaking through my own cobblestone and dirt, and my mine's walls, to get out", and it gets out
- [ ] A new world's first home: dug into solid ground (3 or fewer blocks to build), and of those spots the one whose mine reaches the most ore; the log says "Shelter site at … going …: K blocks to build, its mine's plan reaches ore worth N (best of B buried spots and ways, M weighed)"; the chat only "Found a good spot for my home."; the choice takes a few seconds at most
- [ ] Gathering wood by a river or lake: it walks to a dry cell beside the trunk and chops from there; a tree with only water round it is left ("has only water beside it; another tree first") unless no other tree is near
- [ ] Looking for a home by the sea: legs that end or run over water are skipped (it walks along the shore or inland), never swimming out; only when every way is water does it go anyway
- [ ] "Go live your life" in the 30 seconds after it joins: "Okay, I'll look after myself! … I'm living my own life." and its next milestone starts at once; the progress list never shows "a clearing round my home" done before it has a home
- [ ] Mine stairs blocked above the 1st floor (water, lava, a drop): "My mine's stairs hit … at step N; I closed that step off and they go on to the right from step N-1", then left if that's blocked too; a mine that ended shallow before this opens again and turns
- [ ] A new field with a river or lake near home: "Farm: a spot by water at …: N of its 80 cells kept moist by it", the field right by the water (its own water hole still goes in once it has a bucket)
- [ ] A bridge is straight from bank to bank (water up to 48 wide), 2 blocks to walk on, a railing on each side, posts with lights at both ends and every 12; made of what it has, what comes from the land round there first (the log says what that is), not all of them alike; walks use it, and what's gone from any of them is put back (one more than half gone is left). Water in its fields doesn't count as a swim
- [ ] Mine trips never walk to a floor its stairs don't reach yet ("that part of my mine isn't dug yet"); no tunnel dug down from the grass to it
- [ ] A craft of planks, sticks or a table that fails by hand: "Failed to craft …" once and no "Step 2: Find and use a crafting table" after it; an item with nothing to make it from and no table recipe says "a crafting table wouldn't help"
- [ ] A task stopped in the middle of crafting or digging: the task that cut in starts within seconds ("Task ended: … (cancelled)" follows); a loop that keeps acting after its stop is named once ("A stopped task keeps acting")
- [ ] A mining trip that gets all it went for with a heavy bag: the step is "Done from my plan" although the bag was put away on the way back, and what it went for is still in the bag
- [ ] A mining trip that gets part of it: "Part done of mining for N …: K of N … so far; on with it", the same step starts again with no "planning the day (blocked)"; a fourth time in a row it is "Couldn't do …" and a new plan is asked for
- [ ] A plan with several mining steps while its mine's stairs have a hole it can't fill (or its chests and bag are full) → the diary says "Couldn't do … yet: my mine isn't ready (…); I'll try again in a few minutes", the step is still the plan's next one and the steps behind it don't start; 2 minutes later the same step runs again; after the mine is put right it goes on with the plan; stopped that way a fourth time in a row the step fails and the next one starts
- [ ] Getting one item failing three times in a day under different steps (mining it, collecting it, a craft short of it): the next plan's steps for it are "Left out of my plan: … (getting … failed 3 times today …)"
- [ ] Dusk a few minutes after a new plan, or after a restart at dusk: "Planner: no new plan this dusk"; no second "planning the day (dusk)" that game day
- [ ] A mine from before floors were recorded, on its first trip: "Mine: the … floor's sleeves written down: …" for each older floor, with the lengths really dug (0 where there's only a cave)
- [ ] A floor's room beside a big cave: closed ("my … floor's room opens into a cave …; plugged N of N from inside") before its furniture and any digging; not closed (mobs, no blocks): it goes up, and no mining
- [ ] More than 64 cave openings found at once: "… can't be right; leaving them all" and one message to the owner, nothing plugged, no blocks fetched
- [ ] Working two or more floors down, its stairs far above stay open: no block in them, whatever it says it's closing ("… is a way through my mine; nothing goes there" if it tries)
- [ ] Stairs through a big cave: the blocks come from its chests or its next sleeve, never "Going for the stone I can see" down there
- [ ] Ore in the mine with more of it further on: nothing taken more than 8 blocks from where it started or 4 under it; with a full bag emptied at a chest, it doesn't go back for the rest
- [ ] Led more than 12 blocks off its mine for a minute on a mining trip: it says so, stops, and walks back to its stairs; a fight or getting its things back doesn't count
- [ ] Started or resumed on a mining job while in a cave off the mine: "Mine: starting N blocks off my mine …; back to its stairs first", it gets back, then works; it never digs its own way up to the top of the stairs
- [ ] Walking home from a valley lower than its home: over the land and in by the front door; it never heads for a floor of its mine or tunnels in from the hillside
- [ ] Out of blocks on the stairs deep down: it goes up its stairs, takes cobblestone (or cobbled deepslate) from several chests at home, and comes back down
- [ ] A rail, cobweb or vine where a cave opening is plugged: broken first, then the block goes in
- [ ] Lost on a mining trip, with an order given while it walks back: after the order it goes on back to its stairs; the plan step it was on counts as failed
- [ ] One repair that can't be done (a mob near): tried once, then not again for 10 minutes
- [ ] A mining job started in a cave's mouth or under an overhang: home by the front door and down the stairs, nothing tunnelled
- [ ] Trapped in a cave (no way to walk out), close to its mine or far off: it digs its way to the closest room or sleeve it dug (the log says which, and how many blocks), closes where it came in if the cave is a big one, then goes up its stairs. Water or lava in the way: on to the next closest, three at most. It never takes another way home unless it has no pickaxe and can't make one
- [ ] Far from its mine, in a cave or tunnel it can walk out of (256 steps at most): out on foot and home by the front door, no tunnel to its mine
- [ ] Its things lying in a valley lower than the mine's top: straight over the land to them, from its bed and from near them; a death down in the mine still goes down its stairs
- [ ] Snow, seagrass, a rail or a cobweb (with no shovel or sword) where a wall or floor is filled: the block goes in
- [ ] Stopped for too few blocks on the stairs: the next trip gets them first (its chests, then outside its front door) and doesn't go down without them
- [ ] "come here" while it walks back to its stairs after getting lost: afterwards it stays where it is
- [ ] In a world from before: once its double chests are in sight, "Where are the chests?" lists each one once; barrels and single chests side by side stay apart
- [ ] A single chest put beside another one of its own: one double chest, with what was in it still known
- [ ] Hundreds of blocks from home with no iron on it and some in its chests: "Going to my chest at … (out of sight from here)", it walks there and takes it; for logs or stone it uses what's near first
- [ ] A chest broken while it was away: it walks there, forgets it and goes on to the next one that has the item
- [ ] From its mine to a chest at home (seen or not): up its stairs and in; from outside to a floor's chest: in by the door and down its stairs; never one long walk across
- [ ] More than 96 blocks over the land: by night too, until a mob attacks it that night; not hurt (under 12) or short of food; a chest it couldn't get to is left alone for 20 minutes and stays known
- [ ] "Take 5 logs from the chest" with the only ones far off: it goes there, whatever the time; hurt or hungry it says which chest has them and why it isn't going
- [ ] It needs sticks, with trees near and sticks in a far chest: it cuts wood. A far chest is used only after the ways near by failed on two tries, never because it's night or it's hurt
- [ ] Going back for its things after a death: gear only from chests within 32 blocks
- [ ] In a world that keeps inventories: after a death, `lastDeath.items` lists nothing it still has
- [ ] "Where's the 4th floor?", "Where's your home?", "Where are your fields?", "Where is the iron?": right, from anywhere, with the dimension when it's another one
- [ ] A death: `lastDeath.items` in the world's file lists exactly what it had on it, armour too; after a restart `carried` still says what it carries
- [ ] The same coordinates used in the Overworld and the Nether (a chest, a furnace): both are kept
- [ ] A sleeve that ends early: the next one is dug, all four, and only then the stairs down (short of iron or coal they come first, but only once a sleeve is dug its whole 50 blocks)
- [ ] Before any stairs down are dug: "Stairs going forward from the 4th floor would lead to a cave; looking another way.", then right, left and back; back goes two flat blocks to the right and then down beside the stairs it came by
- [ ] Stairs that meet water, lava or a drop on the way: the first step down is closed off, floor to roof, and the next way is dug from the same floor
- [ ] All four sleeves and all four ways down done or blocked: "Every way down from the 7th floor is blocked.", then back on the floor above for its unfinished sleeves, then its other ways down; what's under that floor is closed off only once another way looks clear
- [ ] A furnace where the stairs turn: picked up and put in the room's forward middle
- [ ] A water spring it can't get to: tried once, then left until a restart
- [ ] Trapped in a cave with no path to its mine: the digging starts and goes on ("Tunnelling ... toward the ..."), with no "Digging aborted" after the failed walk
- [ ] In a deep cavern with a very high roof it counts as under ground (a death there too)
- [ ] Ore mined out of a small cave beside a sleeve: its drops are picked up without a tunnel of its own, and it goes back along its own passages
- [ ] Short of wood down in its mine: up its stairs first, then real trees above ground; never the wood of a mineshaft. Trapped, it looks for none
- [ ] Up at home and short of planks or logs: made or cut there, no trip down to a chest in its mine (iron, diamonds and other precious things are still fetched from there)
- [ ] After a death it sets off wearing armor from its chests, with two pickaxes, logs, cobblestone and food (as far as its chests near home have them)
- [ ] Cheap things lost deep down, under rock, or where it died in the last 30 minutes: "I'm not going back for my things at ..."; "go get your stuff back" still sends it
- [ ] Dying on the way back to valuable things: it still goes for those, not for the cheap ones it just lost; after 3 deaths on the way it stops and says so
- [ ] Home chores with the chests four fifths full: it looks into each chest, carries what's over its limits (`core/stockLimits.ts`) outside, off to the side of its stairs, throws it away there ("Cleaned out my chests: ...") and comes back in; once a game day. Cobblestone and cobbled deepslate are never thrown away. With its bag nearly full it goes in rounds, putting away what now fits in between; with no room at all the log says so, and it cleans once there is some
- [ ] Part stacks of one thing in several chests end up in one; nothing is missing afterwards
- [ ] Digging in its mine with 33 of its 36 slots in use: it stops ("my bag is nearly full (33 slots); emptying it on the ... floor"), and goes back to the same place afterwards. It never digs with a full bag, and nothing valuable is left lying there
- [ ] On that floor: what's over the limits and the mining clutter go into a sleeve it's done with and stay there; the most valuable things go in the chests first; full chests are cleaned out, then another one goes in if its floor has a place for it
- [ ] Nothing more fits on the floors near by: up home, its chests there cleaned out or another one added, then back down. All of them full: no mining ("my bag and my chests are full"), and it mines again once there's room
- [ ] Every floor from the 2nd on gets a chest in the left wall by the table, and from the 4th on, or under y 10, a second one in the right wall across from it; floors it dug before get theirs on the way down. Both open, and neither is in the stairs' way, whichever way they go on
- [ ] In a straight tunnel it doesn't stand still after each column: drops are picked up as it steps on (no "Picked up" wait between most columns), ore's drops at once, and nothing is left lying at the end of a tunnel. Blocks a protected area puts back still end it ("Tunnel stopped: the ... came back")
- [ ] Down in its mine, short of iron for a tool with enough of it (raw too) in the chests within 60 blocks, it goes there and to a floor's furnace, never home. At the top of its mine's stairs "Couldn't get up out of the ground" never comes
- [ ] Ore it can't get to in a small air pocket is known within a second or two, with no "thinking longer"
- [ ] The limits in `core/limits.ts` count its chests and its bag together (tools apart): saplings 64 of all kinds together (when its chests are cleaned, the kind they have most of goes first), flowers 32 of each kind (they're no odds and ends any more), dirt and smooth basalt 256. Only its shelter's, its house's and its mine's chests are cleaned, never a guest house's
- [ ] Chests on the floors with odds and ends (stair blocks, an odd fence), too much of something or part stacks: cleaned on the way down, and when it empties its bag there. Eggs, bones, wool and other things with no limit stay
- [ ] Full down in its mine while crafting or picking up: never a chest put down anywhere else, and no walk that digs through the floors to put one down
- [ ] A pokehole that comes out in a big cave (even after a single block): closed off with the whole height of it plugged before anything else is dug, also with mobs further off in the cave; if not at its end, then at its mouth ("closing it off at its mouth"). A torch in the opening is taken out first
- [ ] Pokeholes dug before: those open to a big cave (the cave taken for the rest of the pokehole) are closed off when it looks after its floors
- [ ] Wearing better armour than iron: the iron armour job counts as done, makes nothing, and never takes the better piece off
- [ ] Three fields at most: with three, no more are made, and "another field" isn't a chore any more
- [ ] Full bag and every chest near full: it makes another and fills it (a niche down the mine); if it can't, it says so once and waits 5 minutes
- [ ] Chests at home nearly full: "My chests were nearly full, so I added one at ...", over the ones it has, and the second joins the first into a double chest; all of them still open. With no place left it says so, and nothing is put in the way through the room
- [ ] With smooth stone in its chests and weak blocks in the shelter: 8 changed at each home chores, no hole left; with 64 coal and not enough smooth stone, the furnace takes turns between stone and ores
- [ ] At the home furnace with plenty of wood of one kind and a few planks of another: it burns the kind it has logs for, made there, and keeps its 20 logs. Short of wood: its chests at home, then coal; it never goes out or down for fuel wood
- [ ] A chore with work left (another field, the walls, the wider lights, the bridge, trees near home, replanting) after 5 game days: "...: waited 5 days, normal priority now."; it runs once the plan has no steps left, before a new plan. After 10: high, before the plan's next step; never in the middle of one
- [ ] Done (all of it, or 8 wall blocks, 4 torches, a field, a tree): "Done for now: ... It's low priority again." and its wait starts over; done by its home chores or the plan too
- [ ] One chore's turn a game day. One that fails keeps its level, says why, and lets the other raised ones go first
- [ ] A high one short of something (coal for smooth stone, seeds for a field, torches): "I need more first (40 of 64 coal)", it gets it, then does the chore; when it can't: "still missing: ..."
- [ ] Hurt, short of food, with no stone pickaxe, or attacked that night: no chore's turn. An order cuts in, and the chore goes on afterwards; "stay with me" stops it
- [ ] A restart keeps the waits. Far down its mine they still count
- [ ] With 4 or more saplings (its chests counted) and fewer than 48 of its planted trees growing, between its other jobs, every 20 minutes at most: "Planted ... near home", up to 16 in one patch 30 to 80 blocks from its shelter or the house it lives in (30 or more from every house), 5 apart, under open sky, off its fields, each time somewhere else. Nothing goes back to where the trees it cut stood
- [ ] All its chests and barrels together (its shelter, its mine's floors, all its houses) half full, never only those in its shelter: it comes home, says it's having a house designed, and goes on living meanwhile; then it says the building's name, size, number of blocks and layers, and place. A second query then asks for what goes in it ("I know how I'll furnish ..."), while it's begun already. The second one fails: the building goes up, and it's asked for again another day
- [ ] The place: level or nearly, within 56 blocks of home, never on its fields, shelter, mine's way, a bridge, water, trees or anything built. Before its first layer all of it is cleared from the top (grass too), then filled, with more cobblestone brought when it runs out
- [ ] Attacked at night, it mines till morning; in the morning it stops ("the night is over: back to building my house"), comes up and builds on. The mining step stays in the plan, not failed
- [ ] A house it has begun is built layer after layer, shift after shift: no harvest, planting, chores, furnace or chest visits and no ore it sees in between. Short of food, hurt, attacked at night, its things where it died, or an order: that still comes first
- [ ] Short of bread (under 128, its chests counted) with wheat on it or in its chests: after a harvest, and by itself when it's 16 loaves short or more ("baking bread"), it bakes up to 128, fetching the wheat from its chests. It bakes before it clears round its fields. With 192 wheat it harvests no more wheat; with 128 bread as well (113 or more) it stops farming: no harvests, no new fields. What's over isn't thrown away. Only clearing round its fields goes on, every 20 minutes at most. Hungry with nothing to eat in its chests, it bakes what wheat it has, then harvests all the same
- [ ] To a field from any side: round to the opening in its fence, nothing dug under it and no dirt put down. To trees it cuts or replants: leaves and plants broken on the way, never the ground
- [ ] From home or its mine it walks to the site over the ground, by its door, and digs no way there. It never goes under the floor, and places each block from on top or outside
- [ ] The house goes up layer by layer, in shifts, one after another, before the plan's other steps (they get a turn only after a shift that got nothing done): all of a layer's blocks are crafted (polished, bricks, tiles, stairs, slabs; the house's own kind of wood cut), then all placed, then the next layer ("Layer 3 of 15: ..."). A layer waiting for its furnace (more than 16 smelts) holds up the next one. The last layer in: "My house is finished!"
- [ ] Stairs, slabs, doors, beds, chests, furnaces, trapdoors, ladders and torches face as drawn; two chests side by side join; the roof is closed
- [ ] A restart, a death or an order in the middle: it goes on from what stands there. Attacked at night: it waits for the morning
- [ ] Something that can't be had three times: changed for the same shape in cobblestone or wood, or left out, and it says so; the house gets finished
- [ ] Finished: no scaffolding left in, on or round it; it can walk in by the door to the bed, the chests, the furnace and the table; its walks never dig into it; the next house waits (20 game days after the first, 40 after the second...)
- [ ] A block someone put where a piece goes is never broken
- [ ] First the building alone, then ("The walls and the roof of ... stand. Now I'm furnishing it.") what goes in it, layer by layer ("Furnishing, layer 2 of 8: ..."), walking in by its door and up its steps. Furniture it can't get or can't reach is left out; nothing in the building changes for it
- [ ] Windows are wooden fences, never wall blocks or glass. Armor stands stand where they're drawn, flowers grow on the ground or on soil put there, and none of it is put there twice after a restart
- [ ] Its home is its biggest house inside (furniture not counted): it moves into a bigger one once that's finished, or back into an older one that's bigger: "I've moved into ..., with N square metres inside: it's my main home now", and the one it leaves is a guest house. A smaller one it finishes is a guest house. Its spawn point is its bed there. A night outside: into its house, things in its chests there, asleep in its bed, and nothing outside brings it out. A night that begins in its mine or its shelter: asleep in its shelter, and by day back to its own bed
- [ ] Its home from before is brought up to date once: "I'm planning new furniture...", one request, then "I'm bringing ... up to date": the walls in its windows out and fences in, then its furniture layer by layer, then the old lanterns near new lights. Its chests, barrels, furnace, bed and table are never taken out, nor what was changed by hand. A restart in the middle: on with the same plan, no second request
- [ ] It rests and puts things away in its house; its chests there are cleaned once a day, with nothing carried between them and its shelter's. "Where is your home?" is its house
- [ ] Paintings: crafted (8 sticks and 1 wool each), hung on the walls where they're drawn, and none put up twice after a restart. With no wool to be had, the house does without
- [ ] Inside, lanterns hang from the ceiling, none on the floor; a big house has at least four double chests on its first floor, and no bare room
- [ ] A hole in a finished house (a creeper's): between its tasks it says "Part of ... is gone (N blocks)", gets what it takes and puts it back, the ground under the floor too; then "... is whole again". Blocks someone put there since stay, and a house mostly gone is left alone
- [ ] With more stone than wood: a castle of 2 floors and a roof, else a house with rooms and an attic; 15 by 15 by 15 at most; steps of plain blocks on a wall; each level looks different, and so does each building
- [ ] One half built over several nights: it gets down before each trip for materials, and doesn't fall
- [ ] A load of one kind a few blocks short: the next load brings more, and that block is never changed for another
- [ ] A restart between the design and its first block: "picking the place for my house" when it's back, and no second design
- [ ] House designs stop at 15% of the month's cap; plans and chat go on
- [ ] "Building: ground for up to N by N; <biome>, near ..." names the biome it stands in and the ones round it; sand and clay count only within 64 blocks, and looking for them never freezes it
- [ ] A row drawn longer than its width: the ground is levelled for it too
- [ ] Ore in a stair step's floor: the hole is filled before it goes after what dropped. Standing in a hole in a step, it gets up on a block first, and its mining goes on
- [ ] An enderman that's after it (the server says it did the hit, or its data says it's angry) is fought at any health, with any weapon; a calm one near another mob, or a fall, is left alone; one that's out of sight or teleported is waited for 2.5 seconds before it works on. The end of a fight says why ("all clear (the enderman is gone)")
- [ ] At night a hit from a phantom (or a slime, a ghast) sends it home like any other mob's
- [ ] Under 10 health while it builds: "I'm stopping the building and going home to heal", at the hit itself; it eats up to 16 health and builds on
- [ ] Eating ends once the food is gone (6 seconds at most); one that didn't work is tried again after its real inventory has come from the server ("Eating bread: not eaten after 6.0 s (try 1 of 2), ... in hand")
- [ ] No walk up on the ground digs it (home, trees, sheep, milestones, "come"): only leaves, plants and its own scaffolding. In a pit, only blocks within 5 of it. Called to someone shut in under ground, it may dig down to them; collecting blocks digs as before
- [ ] From down in its mine, a trip to somewhere up top goes by the stairs, at any distance; with no way up it doesn't set off. A drop on a ledge up top: no ground broken under it
- [ ] "go sleep": up its mine's stairs, home by the door, and in bed until morning; with monsters near, or woken, it tries again every 10 seconds; a new order ends it at once. The reply to an order says "now" unless it really has to wait
- [ ] The diary says where it spent the night: its house, its shelter, or at work in its shelter or mine
- [ ] Cut off (a ledge with only drops over 4 blocks, a ravine): "Cut off at ...; digging my way to ...", the nearest open ground beyond, and only that walk digs; from there it goes on as ever, with no tunnel towards where it was going
- [ ] The portal is next and there's too little obsidian (its own chests' counts): plans leave the portal out ("it waits for ... obsidian, from my trip"). In the evening "I'm off to bed", asleep till morning, then it packs: iron armour on, diamond armour in its chests, with its diamond pickaxe and sword, 32 cooked meat or bread, a shield, a water bucket, a boat if it has one and 64 blocks ("Trip: packed ...; wearing ...; left ..."). Too little food, or no room for its diamond things: it doesn't go, and takes its gear back
- [ ] On the trip: "Ruins: a ruined portal at ..." for each it sees (buried ones too, never gone to), searched land isn't searched again. At one: the chest, then the obsidian, from ground with no magma and no lava beside it; none whose drop would fall in lava; what's short is made from the lava there. A lit portal is left alone. It digs no ground
- [ ] Enough obsidian, hurt (under 10), attacked at night, or 25 minutes out: home, the loot in its chests, its gear back and its diamond armour on. An order in between: it goes on with the trip after. A restart: it goes on too. Died on it: its things first, then its gear; a trip that brought too little: 3 game days until the next one
- [ ] With 10 obsidian in all, the portal goes up by its home (what its chests have first)
- [ ] In deep water with walls all round (a flooded ravine): "Cut off at ...", "Cut a ledge out of the water at ...", and up and out from there; no walk plans to dig while it swims
- [ ] A cheap drop more than 4 blocks below it stays there (its bridge's dirt in a ravine); valuable ones, and anything on an order or after a death, are still fetched
- [ ] Choosing the spot for its first shelter: no pause in the log over a few seconds, and never dropped by the server meanwhile
- [ ] A new field gets 3 clear, level blocks on every side of its fence ("Space: round the field at ...", "Farm: 3 clear blocks round my farm"): right after it's fenced (5 minutes at most), the rest when it's tended (2 minutes each time). Fields from before stay as they are; a new one keeps that much from the next one's fence
- [ ] The trip's gear only goes in its own chests, and those are written down first (`endgame.obsidianTrip.chests`); each piece stays on the list until it's back, or all of those chests have been opened and don't have it. What it can't get yet is tried again between its own work, after 2 minutes, then 4, 8 and so on up to 30
- [ ] The trip: too few meals, no early night and no trip; one early night a day; given up twice (stuck, too long), it's over; "stay with me" ends it, and the healing too. A portal it couldn't walk to is only left out of that trip
- [ ] Cut off: no more than one look a minute from the same place after a failed try, none in its shelter or mine, and other things go on meanwhile
- [ ] A torch is never put on the block above it (cutting a tree from inside the trunk's place: no "protected area" there any more)
- [ ] Clearing round a field: not while it's harvesting because it's hungry, never from inside the field, never over where its mine's stairs go; twice all its time with nothing moved and it's done
- [ ] A baby zombie (husk, drowned...) is fought like a spider, never run from close by. Caught by any mob while it ran, it fights on for 6 seconds before it may run again
- [ ] A fight's end and each retreat say how it went ("5 swings in 4 s, 1 gone"); "the attack timer was stuck" when mineflayer-pvp had stopped swinging, and it swings again
- [ ] Restarted in a night it was attacked in: it stays in (its shelter, its house or its mine) for the rest of that night
- [ ] A creeper, zombie or drowned down in a ravine or in water (the bot on land, more than 3 blocks above it, or it in the water): it isn't gone after; one right by it is still fought, an archer down there is backed off from. Closing in on a creeper, it stops at an edge (a drop over 2 blocks, water, lava)
- [ ] Home for the night with what its furnace could smelt only in a chest somewhere else (its store by a house it builds): it doesn't go out for it, only its chests within 16 blocks are used until the routine ends
- [ ] By day with nothing to eat: it goes for a single animal up to 64 blocks off. With too little food to heal as well (its hunger under 18) it goes whatever its health, also to look for animals when it knows of none
- [ ] A creeper that starts to hiss: it runs until it's more than 8 blocks from it (round walls, edges, water and lava) and the creeper stops hissing, then fights it again. No blast catches it 4 or 5 blocks off any more. With nowhere to run it faces the creeper and hits it. In the water it swims away from one close by (5 seconds at most), and from any other just goes on its way. Another mob on it while the creeper is out of reach is hit meanwhile
- [ ] Cutting a tree from inside the trunk's place, leaves all round and a log over it: no "Lit the cave", no torch tried on the leaves, no "Keeping out of" there, and it can get down again. A cave with rock over it still gets its torch
- [ ] A phantom swooping at it: it swings as it comes into reach (it's killed after a few swoops); a calm bee is never hit
- [ ] Short of dirt for a field (or its shelter's walls): it takes it only a step deep at a time, so no pit forms, and never from the clear space round its fields and houses
- [ ] Shut in where it stands (a pit, a tree's leaves), a failed way to its house or a chest says "there's no way anywhere from ..." and that place isn't left alone; once out, it goes there again
- [ ] At night with a creeper 13 to 16 blocks off: the creeper reflex stays on or off, never several times a second
- [ ] A field's water is poured from inside the hole in its middle, straight down: still water there at the ground's level, none on the crops. Water on top of the crops by the middle is taken up again with an empty bucket when the field is next tended, then poured right
- [ ] Filling its bucket out in the open: from dry ground beside the water, never a field's water; for a field at most 8 blocks down (never down into a ravine)
- [ ] In the water with a creeper on its way: it swims off once (about 5 seconds), then goes on past it; one within reach is hit, and one that hisses is swum away from. It never goes back and forth
- [ ] No trees within 64 blocks of its home: cutting wood, it says "Trees: some at ..., N blocks off" or goes on round its home ("Trees: none in view; on to ..."), cuts there, and next time goes to where it found them first. With none anywhere it gives up at once instead of wandering about
- [ ] Backing off from a skeleton (or any mob that follows): it keeps running as the mob comes after it, and never stands still within its shooting range. With several mobs it runs from the nearest, changing only for one at least 2 blocks nearer
- [ ] At night, not badly hurt, it only goes after a creeper within 12 blocks; under 10 health it runs from one within 16
- [ ] No tree within the distance asked for (a boat for a long trip: 32 blocks): it goes on without, no wandering about for wood
- [ ] With a house of its own away from its mine: its bag full in the mine, its floors' chests full, it empties it in its shelter (its house only when it can't get in there), and walking back down never ends the trip as "away from my mine"
- [ ] A design with characters that can't be seen in a row: read without them (no gap by the door, nothing placed outside the walls)
- [ ] Back where it died with its bag nearly full: its most valuable things are picked up first, cheap stacks thrown away one by one to make room ("Threw away ... to make room"; never food, gear or its last 32 blocks). What it says counts only what it lost there ("372 of 544 items", "Gone: ..."), not what it took along
- [ ] Some of its valuable things still lying there: the death is kept for those, and it goes back for them (as its rules allow, 3 tries in all)
- [ ] After cutting wood for itself: it waits up to a minute for the last leaves to fall and picks up the saplings within 32 blocks (on an order it picks up what's there, without waiting; none on its first day)
- [ ] "plant the saplings" plants in a good place near its home, from its chests too; "plant them here" round the owner
- [ ] With 64 saplings, all kinds together, on it and in all its chests: it goes after no more of them and doesn't wait for leaves to fall (those it walks over still come along); told to pick up what's lying there, it takes them all the same. Once it has planted some, it collects again
- [ ] What a house takes is all smelted before its first layer ("things to smelt first"): the rest of its life goes on while the furnace works (45 minutes at most), then it builds without a break. A layer short of something smelted: the same, with a whole batch in the furnace, and what's done is taken out first
- [ ] A trip to fill its store by the house only for something the next layer takes, or 64 things or more; none when its chests have nothing for it
- [ ] Torches go up round a house it builds, and its store, before it builds on (those still missing again once its walls and roof stand)
- [ ] Building a house with a lot of seeds in its bag: those over its limits are thrown away by its store, the rest goes in it, and there's room in its bag to craft (no "No room in my inventory to craft")
- [ ] Its home furnace with something left in it and no fuel: that's taken out ("took back ... its fuel didn't do") and the next batch goes in with fuel; one still burning is left to it
- [ ] Something a layer takes is made of what's still in the furnace: it waits for it, it never counts as a try that failed (nothing changed for another block or left out for that)
- [ ] A whole batch in its home furnace, and something else needs one of the same (1 stone, with cobblestone in it): it takes what's done and leaves the rest in
- [ ] While the furnace works for the house the rest of its life goes on; once the batch is done, building comes first again
- [ ] More than 4 of a wooden or stone tool (each kind by itself: stone pickaxes, stone shovels...) in all its chests: once a game day, at home or on its mine's floors, the most worn of those over 4 are thrown away; one that's enchanted or named is never thrown away nor counted. Iron, golden, diamond and netherite tools have no limit
- [ ] What it throws away by its shelter lands off its ways to its houses, its fields and its chests ("Chests: throwing things away at ..." in the log), and it doesn't walk over it: its bag doesn't fill up with the same things right after, and the next cleaning doesn't throw them away again
- [ ] Down in its mine, ore in the small air pockets it left open: only what's within 8 blocks (4 down) of where it's working is mined, never with a climb to another floor; after two walks with no way, the ore round there is left alone
- [ ] Emptying its bag in its mine: what it throws away lands in the finished sleeve it looks along, and the next time its bag is emptied it isn't thrown away again. On a new floor with only the sleeve it works in, it goes up to a floor with another one, throws it away there and comes back to its floor's chests
- [ ] Something it gives you flies towards you, also right after it has walked up to you
- [ ] With only stone pickaxes, next to gold, redstone or diamond ore: it makes no more stone pickaxes for it
- [ ] With under 12 health, it doesn't walk to its shelter for a mining trip it's too hurt for; under 16 health with less than 18 food it eats, heals, and then goes
- [ ] Setting out for its mine with more than 18 slots in use: in its shelter, on the way, it puts away its seeds, its stone tools (with iron ones), odd food and what it mined, takes 16 meals along, and gives its furnace there a batch ("Mine: light for the way down, 30 to 17 slots" in the log)
- [ ] Its bag nearly full in its mine: with room made in a floor's chest (30 slots or fewer in use) it goes on mining; when it does climb home, also from a few blocks off its mine, it goes to its shelter, not to its house further off
- [ ] Its pickaxe worn out in its mine with raw iron, coal and wood on it: it smelts it at the nearest floor with a furnace, makes as many pickaxes as a trip takes, and goes on from there; "Smelting at home: ..." says why when it goes home
- [ ] Resting in its house: it never carries ore or coal over from its shelter for its furnaces, and doesn't go out to throw away a few things while its chests there are nearly empty (cheap tools too many: only from 5 of them, in its shelter too)
- [ ] With 1,000 coal (charcoal and blocks counted, all its chests and its bag) it leaves coal in its mine's walls and on its trips, and no plan mines for it; what's in a tunnel's way is still dug. Under that it takes all of it, like iron
- [ ] A vein its tunnel uncovers is followed for up to 32 blocks (those in reach), and ore in a small air pocket's walls for up to 48
- [ ] Under 8 food points on it, it doesn't go down its mine; it keeps up to a stack of coal on it when it puts things away
- [ ] A sleeve or pokehole that ended at smooth basalt or amethyst ("something built") is gone back to once, before any other digging ("Back on the 3rd floor to finish its forward tunnel"); pokeholes that meet the geode's inside are closed off
- [ ] A geode its tunnels laid bare: closed and dry, it goes in by the shortest straight way on that floor, takes all the amethyst and calcite it can get (no limit; what doesn't fit in its bag on another trip), leaves the budding blocks and the shell, puts torches up till no floor in there is dark, and comes out; its way in stays open ("Geode at ...: got ...; its way in stays open"). Its bag nearly full, it empties it and goes back for the rest. One open to a cave, or with water or lava by it, is left alone
- [ ] A geode it closed off before is opened on its next trip down its mine ("Opening up the geode by my 3rd floor"), and its way in is never plugged again by later trips or after a restart. No mobs appear in there
- [ ] Ore in its tunnels' walls and floor, a block or two lower too: what it drops is picked up within seconds, also out of holes only 1 block high ("Broke ...", a step or two down, then "Filled the hole at ..." where it dug), and it's back on its tunnel's floor after. A hole in the floor is filled only once its drops are picked up
- [ ] A drop in its mine there's no way to: "No way to the ... at ...; leaving it" at once, with no long search. Ore whose drop it couldn't get to is left where it is ("... stays; I couldn't get to what it drops")
- [ ] Ore outside, under an overhang or going down into a hillside: what it drops is fetched the same way, also from a block or two down, and where it dug is filled in again (dirt where it was the ground). Ore whose drop it couldn't get to stays. No long searches ("thinking longer") at a spot
- [ ] With a boat in its bag and wide water on the way, its boat goes on the water at the first or second go ("Boat: on the water at ..."), it gets in, rows, lands and takes its boat with it. With none it makes one ("Water in the way: making a boat")
- [ ] Without a boat it never goes through more than 10 blocks of water in one stretch, and builds no bridge over open water: it walks round, or says there's too much water on the way. Rivers and ponds up to 10 wide it still crosses
- [ ] Out in wide water for an emergency (running from a fight, its boat broken): it swims to the nearest land first ("In the water at ..., too far out: to land at ..."), then goes on with what it did
- [ ] On an ore trip, on the edge of a cave's dark (under an overhang) with no other way on: it walks back out through the dark and goes on, with no "No path" again and again. Anywhere else its trips still keep out of caves
- [ ] An ore or coal trip that gives up on its stops for want of a way ("no way to the next stops") isn't a poor one: no days' rest, the same ring
- [ ] In a pit it dug itself on an ore trip, in under rock too, it digs its way out at once and the trip goes on ("No path" never ends it there)
- [ ] With a shield: right after a fight the first try at eating works (no "not eaten after 6.0 s"); its shield is up on its way to a skeleton, a stray or a pillager
- [ ] A pillager patrol comes by out in the open: nobody in it is attacked first. With one nearer than 20 blocks the bot's task waits, it goes about 30 blocks off ("Patrol: ... going further off") and waits up to 45 s for them to go on, then carries on. Its walks go round them, 20 blocks off
- [ ] Hit by a pillager within 6 blocks, it hits back and doesn't go after it; shot from further off, it goes away instead. The same at night and when it's hurt
- [ ] In its home, in its mine, on an order, guarding, and on its way home for the night, a patrol near by doesn't hold it up; "stop" ends the keeping away
- [ ] With Bad Omen, by day and between jobs: with a bucket and a cow within 64 blocks it milks it and drinks the milk ("my Bad Omen is gone"); with no cow near it makes no trip for one
- [ ] Infested stone and deepslate are never dug: a sleeve or pokehole ends there, and none is gone back to for it
- [ ] In the mine, after each stretch of digging, no freeze of its own ("Frozen for ... at work" under a second)
- [ ] With gear left at home for a trip, no diamond tool or armour is made until that gear is back
- [ ] A geode that gets joined to a cave, or with water or lava running in, is closed off from its tunnels; one it can't light all over (no torches left) is closed off too, and tried again another day
- [ ] It only gets amethyst and calcite on a trip down its mine (at its start, for a geode it hasn't got everything from, and while it mines on a geode's floor): no chore and no trip for them. Neither is ever thrown away: not out of its bag or its chests, and not to make room for something else
- [ ] A geode a cave joins by a narrow neck (16 open blocks at most, within 12 steps of its amethyst, no water or lava this side): it goes in, plugs the neck from inside ("closed off the cave joined to it"), then lights it and takes its blocks as from a closed one. With too few blocks on it to plug with it stays out that day; with a neck block it can't get to it takes nothing and closes its way in again. A wider opening, or water or lava this side of it: left alone as before.
- [ ] In a mine by a deep dark: a tunnel, a pokehole or a room ends 16 blocks short of a sculk sensor or shrieker ("I stopped digging: sculk sensor N blocks off at ..., which would hear me"), stairs that would pass that near are not started ("would lead to sculk that would hear me; looking another way"), and it goes on with a tunnel or a floor away from them. No shriek is heard and no Darkness comes while it mines.
- [ ] The next house may have calcite, smooth basalt and amethyst blocks in it, never more than there are; one that runs out is cobblestone instead
- [ ] On an ore trip it takes all the coal showing on its way, however much it has, the nearest spots first, and passes no ore by on a long way (it looks again every 48 blocks)
- [ ] An ore trip or a coal trip never goes into a dark cave, not even to get to ore up on the other side; carried into one by a fight or a fall, it comes out again first ("Out in a cave at ...: outside again")
- [ ] Ore mined out of a hillside on a trip: it picks up what dropped in the holes it left, and a walk at a spot takes 15 seconds at most
- [ ] With its chores looked at every two minutes, no "Frozen for" lines come from counting torches and trees round its home
- [ ] A zombie under the ground or behind rock, however near, doesn't start a fight; one in a cave isn't gone after from outside; running from a fight doesn't go into a cave. One that can see it or hits it is still fought, in its mine too
- [ ] An ore trip leaves ore more than 30 blocks over its home, and turns back in the middle of a walk too when it's time or it's hurt; badly hurt, it eats before it sets off home. A poor trip is one with under 16 iron and under 32 coal; each more in a row means twice the rest, 12 game days at most (3, 6, 12, 12...)
- [ ] In the morning, with its first day's milestones done, a stone pickaxe and sword or better, 16 meals (on it and in its chests) and 16 health, and under two stacks (128) of iron or of coal (short of any of these, it doesn't go home to pack): it says it's off to find out what ore there is outside. It doesn't cut in on its work for that: it goes between two jobs, after a house it has begun, picking things up, its furnaces, storing, planting and chores that have waited, but before its plan's next step. It packs its 2 best pickaxes, its best sword, 16 meals, its iron armour and a shield if it has them, up to 128 blocks, a boat and a water bucket if it has them; all the rest goes in its chests ("Ore trip: packed ..." in the log)
- [ ] On the trip it takes what's within 64 blocks first, the nearest first, then goes to the spot worth the most for the walk (diamonds, emeralds, gold, iron, then coal). It takes only ore, not copper, coal (from 1,000), lapis or redstone it has enough of, and nothing in caves or next to water or lava; it builds at most 8 blocks up from where it got to a spot and takes that down again, never sets out for ore on a ledge that's cut off from the land round it (a cliff), and leaves a spot after 45 seconds with nothing from it. No "Frozen for ..." line in the log
- [ ] On an ore trip with stone pickaxes it takes coal, iron and lapis, and leaves gold, redstone, emeralds and diamonds, which it keeps in mind and goes back to once it has an iron one; its last pickaxe worn out, it goes home
- [ ] It's home before dark, also from far off; under 12 health, hungry, hit at night or with its bag nearly full, it goes home at once
- [ ] Home again: the ore is in its chests, it has all the gear back that it left, its raw iron is in its furnaces, and then it makes the tools it can
- [ ] Ore it saw and didn't take is kept in its world's memory (`oreSeen`), and the next trip goes there first; what it couldn't reach is left alone for 5 game days
- [ ] Short of iron and back with under 16 of it: the next trip is 3 game days later, one ring further out (96, 192, then 272 blocks)
- [ ] No ore trip with a house begun, on the day of a trip to the ruined portals, or twice in one game day; a death ends it, and its gear at home still comes back; restarted in the middle of one, it goes on or comes home
- [ ] A coal trip still brings 64 or more coal, with its new search; the trip to the ruined portals still packs, comes home and takes its gear back as before
- [ ] Collecting 64 smooth stone near two or three furnaces: the cobblestone is shared between them ("Furnaces: 64 cobblestone in 3 furnaces" in the log), and it goes off to do something else at once (the plan's next step, a chore). When that's done it takes the stone out, shares it out again to make smooth stone, and goes off again; no cobblestone is gathered twice, and nothing is counted as a failure
- [ ] Only something done within 30 seconds (3 raw iron) keeps it standing by its furnaces; an order from its owner waits for them too
- [ ] Restarted with its furnaces loaded: it still knows them, and what's done is taken out; with a full bag it stays in the furnace and is taken out later
- [ ] A furnace of its owner's with something in it is never touched; its own one that's busy with something else keeps that batch
- [ ] Raw meat with two furnaces near: a lot is shared between them and left; hungry, it waits only for the first 8
- [ ] Resting in a house with two furnaces: raw ore, what its house takes and the like are shared evenly between the free ones (64 raw copper: 32 in each); both are tended, and the second one isn't filled with cobblestone just because there's a lot of it
- [ ] As soon as it owns the iron or the diamonds for a better tool (bag and chests), it stops its own work and makes it ("Tools: I can have better ones" in the log), in this order: pickaxe, shovel, axe, sword, hoe; then it goes on. Down in its mine only for a pickaxe or with diamonds; while it's building a house, after the shift
- [ ] Its iron or diamonds lying in several chests, a few in each: making a better tool takes them out of one chest after another. It never goes to its mine or after wood for it; short of something, it goes on with its work and tries again 5 minutes later
- [ ] With new iron, all its tools are iron before it makes a shield, a bucket or armour; with diamonds, all five tools are diamond before any diamond armour
- [ ] A tool that wears out is made again from the best it has; a better one in its chests is taken out instead. Stone only with no iron or diamonds for it
- [ ] Before a trip to its mine from outside: its best tools, and about 750 blocks' worth of iron or better pickaxes (3 new iron ones, or one good diamond one). They stay on it back home
- [ ] A new hoe, and its spare pickaxe after a death: the best it can have, not always stone
- [ ] On its trip to the ruined portals, and away from the overworld, it doesn't stop to make the tools it left at home
- [ ] Getting ready for its mine near its chests: stone pickaxes it put away are taken first, and only what's still short of 3 is made
- [ ] The wait for its next house: 10 game days from its first day for the first one, then 20, 40, 80... from the day the last was finished or brought up to date (chests half full as before)
- [ ] The store by a house it builds gets cobblestone behind it, at both sides and over it (24 blocks, 3 high, its roof a block over the chests), before anything goes in if it carries enough, else once it's filled: its front is open, no door, and the chests and the table open as before. What's gone of it goes up again at the next shift. It stands at least 4 blocks from the house, where there's room for all of it if there's such a place
- [ ] The house finished (or the store's chests gone): its cover is taken away again, only the blocks it put there
- [ ] The owner lies down in bed at night, in sight of the bot: 3 seconds later "You're going to bed, so I am too.", it stops what it's doing (its own work, or an order it can go on with later), goes to its own bed, and the night is skipped. In the morning it goes on with its work
- [ ] The same with the owner far out of sight (nobody else online): it goes by "1/2 players sleeping". Alone in its bed, with the owner up, it doesn't take itself for the owner
- [ ] The owner gets up before the morning: 5 seconds later the bot goes on with its work. With an order that wouldn't be done again (giving things, getting its things back after a death), that's finished first. No bed, or more than 400 blocks from it: it says so, once
- [ ] Attacked at night more than 96 blocks from its house: it still goes home to its house (no "I can't get into my house" for that)
- [ ] "Check the chest near me", "look in this chest", "what's in the chest next to me?": it comes if it's more than 24 blocks off, looks in the chest or barrel the owner looks at, else the one nearest to them (a double chest once), says what's in it (all gear and precious things first) and remembers it. "Check all the chests near me": up to 8 within 10 blocks. A chest of the owner's doesn't become its own. With the owner out of sight when it gets there, it looks in none
- [ ] "I collected your things" (or "stop trying to get your things", "don't go back for your items"): it ends its trip for them, running or waiting, and doesn't go again. "Don't forget your things" isn't taken for that
- [ ] A new ocean monument comes in sight: it says so once, and its walks and its boat go round it, 90 blocks off. Put down nearer than that (or with a guardian in sight), it leaves at once, by boat if it's in one, and then goes on with what it was doing. Guardians are never fought
- [ ] Its boat with no land to get out on ahead: it rows back to where it set off
- [ ] It dies far from its bed: nothing starts till the land round its bed is loaded. It takes a weapon, armour of each kind it had and food from its chests (within 96 blocks) and only then goes; with one of them missing it says which, stays home, and tries again 10 minutes later
- [ ] After a death the new plan is made once it's back: neither the plan nor its chat says it has gear it doesn't carry or wear
- [ ] In a river with banks too steep to climb, more than 10 blocks from the next place to get out: it goes there at once, and then on with what it was doing (no "no way anywhere")
- [ ] The gear left for a trip: it says once what it's looking for, doesn't look for what it has something as good as, and cut off, goes on with the chests it hasn't looked in yet
- [ ] With no animals known near by, it really walks off to look: 3 legs of 25 blocks for food, of 48 for sheep and chickens ("Exploring ... none in 3 legs" comes after the walk, never within the same second)
- [ ] A player stands where a piece of its shelter (the table, a chest, the furnace, or its bed with one on it) has to go back: it goes on with its other milestones and the mine, and puts the piece back once they've moved on
- [ ] Water springs by its mine: one it can see from its tunnels is sealed, standing in them; one behind the rock or in a cave of its own is left alone. It never goes out of its mine for one
- [ ] Going off a pillager patrol, its way goes no nearer to any of them; with no such way, the log says it takes one that keeps 10 blocks off, and only with none of those, any way
- [ ] If it ever stands still in a fight with the mob out of reach, the log has one "Combat reflex: standing at ..." line that says what its walk was doing
- [ ] Fighting a skeleton or another mob that shoots out in the open, it goes right up to it and keeps hitting it, instead of standing 3.5 to 4.5 blocks off
- [ ] A hole filled in round a house or a field: sand in a desert, dirt in a jungle, whatever the ground is right there; no cobblestone that shows
- [ ] It's time for a house: first it says it found a place, then it collects some of what there is round there (the log lists it, "round my house's place there is ..."), off the edges of higher ground with no holes left, and puts it away; only then it has a house designed
- [ ] The house it gets fits its biomes; it's no bigger than 16 by 16 and 18 high, its garden included
- [ ] Before the first layer, the top of the ground where its floor goes is dug up and picked up
- [ ] Something for a house that can't be had is changed for what else the house or its land is made of, not for cobblestone
- [ ] A house is finished: the furnace it put down by it and its scaffolding are taken away ("Tidying up: ..."); a furnace with something in it isn't broken before that's out
- [ ] Bamboo, cactus and the like round its shelter are cleared with the trees, by their lowest block; nothing in fields, gardens and houses, and grown back they never stop its other work
- [ ] A new field is for what grows round there (melons, pumpkins, carrots...) and for wheat only with none of that; the first one is never pumpkins
- [ ] Ore in its chests' niches, behind ore its tunnels mined and in small air pockets is mined on its next look over its mine, whole veins, on every floor ("Mine: mined N ore in the small air pockets and holes beside my tunnels"); copper past its limit stays, and so does what has water or lava beside it; a big cave behind it is closed off, never its own tunnel
- [ ] "Where are you?", "where're you?", "which floor are you on?": in its house, shelter or a field, on a bridge, on which floor of its mine (in its room, or how far down which tunnel or side hole), between which floors on its stairs, how far from what's near, or how far from home and on what job; with its coordinates and how far that is from the player. Answered in code, also while it's busy
- [ ] Every floor of its mine has its sign: one that's missing (its stairs turned and went through that wall) is put up on another wall of the room on its way down its mine, when it has the wood on it
- [ ] Water or lava ahead of a tunnel that it can't plug from where it stands: the tunnel ends there; it never goes off to another floor or out of its mine to get to its far side
- [ ] A raw iron or raw copper block in the way of a tunnel is dug like the ore round it (no "something built")
- [ ] With part of a tunnel shut off (water, its own block), it never leaves its mine to get to the other side: no walk up to another floor and back, no rock dug there. Where its own block holds water or lava back in a sleeve: "no pokeholes at ...", and it goes on with the next ones
- [ ] In a wet dripstone cave: "Tunnel stopped: water in the pointed dripstone ...", and its tunnels stay dry; dry dripstone is dug as ever. Water that has come into a straight tunnel ends it, with no dirt put in its own way
- [ ] Getting wood, it passes by bushes of 1 or 2 logs as long as there are other trees near ("Only bushes left near: cutting those." only after those); a tree with bamboo round one of its sides is cut from another, and logs lying under the leaves it stands on are picked up without "thinking longer"
- [ ] After a long run with many furnaces opened, no "MaxListenersExceededWarning" for craft_progress_bar in the log
- [ ] Up on a branch or its scaffolding, it steps off a log, or a block of its own, before it breaks it when it would fall more than 3 blocks with it, or leaves it ("... stays: I'm standing on it"); trunks are still cut from the top down, standing on them
- [ ] With only cobbled deepslate on it (no dirt or cobblestone), it still builds its way up to high branches and over gaps, and takes that scaffolding down again
- [ ] Getting wood by a hill, it cuts the trees on the level first (a block up or down counts as 3), and goes on to trees further off in view before it climbs ("none near that's worth the walk"), before any bushes; with no others it still cuts those up there
- [ ] A new floor of its mine is 15 blocks under the last one ("Digging my stairs 15 steps deeper"); in a mine from before, the floors it had stay where they are (rooms, signs, chests, stairs), and the stairs go on down from the lowest. Nothing is dug for a floor under y -54
- [ ] With all its iron armour, and before diamonds, it gets a reserve of 128 iron ingots, in its bag and chests together: what its furnaces made first, then raw iron from its chests (a stack at least), and only what's still short from its mine
- [ ] With plenty of iron, gold or diamonds it still mines that ore wherever it comes across it, and never throws any away
- [ ] With all its diamond armour, it mines for a reserve of 64 diamonds, in its bag and chests together: after its house, its plan's steps and what can't wait, before its low-priority jobs. With them there it stops, and with some used it mines for them again
- [ ] Shut in by bamboo on every side, it cuts the stalks in its way and walks on (no "there's no way anywhere from ..."), and digs no ground there; on any other walk up on the ground bamboo stays. In a real pit it still digs its way out
- [ ] In bamboo the server doesn't put it back again and again ("Server teleport") against a stalk it didn't see, and it never stands on one
- [ ] Collecting for a house, what it needs under a few layers of something else (terracotta under sand) is dug down to, however much comes off first: no "only 0 of N found" with plenty of it near
- [ ] Collecting for a house, it takes no ground within 2 blocks of a drop of more than 5 (a ravine, a cliff), and a new house isn't offered blocks found only there
- [ ] Among pointed dripstone the server doesn't put it back again and again ("server moved me back N times")
- [ ] Its scaffolding by a deep drop stays up (it doesn't go there to take it down); pillars on level ground, however tall, still go
- [ ] After a fall that hurts it, the log says "Fell N blocks ... Its steps: ..." with where it stood and went just before
- [ ] Taking ground, it steps off a block with a hollow of more than 3 under it before digging it, or leaves it ("... stays: I'm standing on it, and I'd fall ...")
- [ ] Dirt a house takes (its garden beds) is dug from the land round it, off its edges like the rest ("I don't know how to get dirt" no longer comes up)
- [ ] Take lanterns off a finished house, hang others, put up blocks of your own by it (sandstone too), with it near, far off or not there: it puts nothing back and takes nothing away. The same on its bridges
- [ ] A creeper breaks a finished house or a bridge near it: "An explosion broke up to N blocks of what I built", and only what the explosion broke is put back
- [ ] While it builds a house, take out or change a piece beside it ("someone changed ...; it stays that way"): that piece stays as you made it, and so do blocks put by the house
- [ ] In a new house all the lanterns hang, inside and out
- [ ] With its bag full, it makes room before it goes for raw iron for its reserve; with no room to be had it doesn't go ("there's no room in my bag for my raw iron")
- [ ] At home with its raw iron down its mine, it goes down to one of its chests there for its reserve of ingots (64 at a time) and smelts it at the nearest furnace
- [x] With 64 diamonds, it goes for 10 obsidian: home first, in iron armour with its diamond gear in its chests ("My diamond gear stays in my chests"), then down to its deepest floor; "Lava: my way to it starts at ..."; it digs that way, fills its buckets one hole at a time, closes each, and closes the way off at its tunnel ("Lava: 10 of 10 buckets full; my way to it is closed off")
- [x] Then, with its diamond gear back: a niche by its first floor's tunnel, water in one hole, lava into the other turns to obsidian at once, 10 times ("Obsidian: made 10 of 10; the place I made it in is closed off"), its water back in its bucket
- [ ] Nothing it dug for the lava or the obsidian is left open beside lava or water, and its tunnels look as before

## Nether portal
- [ ] With 10 obsidian and flint and steel in its chests, it builds its portal 10 to 30 blocks from its shelter ("Portal: it goes at ..."): a cobblestone floor of 4 by 5 first, then the frame on cobblestone supports, lit ("My Nether portal is lit at ..."), the supports taken down again; nothing of its fields, houses or paths is touched
- [ ] "go to the Nether": it packs (flint and steel, blocks), walks in and comes out in the Nether; there a floor and walls 3 high round its portal, with a way out ("My portal here has a floor and walls round it now")
- [ ] In the Nether, "go home" or "back to the overworld": back through its portal
- [ ] "follow me", then a step into a portal by the one it follows: "Coming after you through the portal!", and it comes out by them on the other side
- [ ] It never sets out for ruined portals, and it doesn't go into the Nether on its own
- [ ] The fortress milestone: packed at home ("Nether: packed ..."), iron armour and a gold helmet on, its diamond gear in its chests; through its portal, the safe spot there, "Found a Nether fortress at ..." (from its portal when it's in the land the server sends), back through its portal and its gear on again
- [ ] On a Nether walk it keeps off lava (never beside it, never over a lava lake) and within 160 blocks of its portal; hurt with nothing to eat, out of food or after 15 minutes it turns back ("Back from the Nether: ...")
- [ ] Going through a portal doesn't clear its tasks ("Through a portal: now in the ..."), and following someone goes on on the other side
- [ ] Its base round its portal in the Nether, on its first trip there after it's switched on: "Nether: my base round my portal at ... (<biome>)", the room dug out (no block with lava behind it), what's open of its floor, walls and roof built, a netherrack floor changed for stone, a chest, a crafting table and two torches; "... stands" once it's all there, else the rest on its next trip (every 30 minutes at most)
- [ ] Its tunnel to the fortress, once its Nether base is finished: "I'm starting my tunnel to the fortress.", out of its base's door, 2 wide and 3 high, lava sealed first, a closed bridge where it crosses open space, a torch every 12 blocks; out of blocks it goes home ("more next time") and goes on from there on its next trip ("On with my tunnel ... N of M blocks dug")
- [ ] Leaves in a design, with shears or 2 iron ingots at hand: the designers' lists offer leaves of the trees round there; "made shears, for leaves", low leaves of real trees cut and picked up as blocks, hedges and bushes put where drawn and still there days later; no leaves it or anyone put there taken; with neither shears nor iron none offered, and leaves drawn anyway are left out; its shears go back in its chests
- [ ] A small building (walls up to 9 wide) asked for in one request: its plot is its walls and a ring of 2; the answer names a palette; "... came whole; what goes in it is on its own plan"; the building goes up first, then what's in it; its roof or ledges stand out past its walls into the ring, its roof isn't its walls' material, the way up is a ladder or outside stairs, and a hedge and lanterns are in the drawing; no second request is made
- [ ] A stacked house as a kind: a closed base as its store, a room above, 2 or 3 levels on walls 5 to 7 wide
- [ ] A day trip for sand and clay: on a morning with under a stack of sand or of clay balls and no trip for ore due, "I'm off to look for sand and clay for my buildings. Back by the evening."; packed light (shovel, sword, meals, blocks); sand taken only from dry open ground, clay only dry or under one block of water; never over 500 blocks from home; home before dark with "I'm back from my trip with N sand and M clay"; what it brought in its chests and its gear back; its next trip goes straight to where it found some; a trip with nothing means rest days and the next ring out
- [ ] A castle as a tower and a hall: its walls 10 to 12 wide, one tall round tower (corners set in, a band between its storeys, a crown that stands out: a pointed roof or flared battlements) with the treasury at its foot and a ladder up one wall, and a lower hall beside it; never a square keep with a courtyard
- [ ] A bigger building (two requests) comes as two or three parts of different height, each with its own roof; its palette has three tones one can tell apart, the roof's colour unlike both its walls' and its frame's; windows framed a cell forward
- [ ] A stripped log in a design: asked of the stock as its log, put in as the log, then its bark taken off with the axe it carries; with no axe the log stays with its bark and the layer still finishes
- [ ] What goes in a bigger building also has its foot (a hedge with gaps at the doors, where leaves are offered), a lantern or planter each side of its main door, and no torches on roofs of stairs or lower-half slabs
- [ ] Before a building is asked for: "Before I have my house designed I'm cutting wood: 128 logs in my chests first", then leaves cut with shears from the nearest trees ("leaves first: cut N"), then the request; with no iron for shears it goes on without leaves; after 4 shifts of wood-cutting it asks with what it has
- [ ] A small home's type is chosen by the architect (the log's design has a `type`): two new worlds start with different homes; a type too big for the plot isn't offered
- [ ] Shutters, window boxes and flower beds: a trapdoor drawn open goes in and stands upright against its block; trapdoors go on against a block of leaves; a block of dirt with trapdoors round it and a flower on top; none taken out again for standing shut
- [ ] A pitched roof runs a block past each gable end, with an upside-down stair under each stair of the rim and a ridge one row high
- [ ] Scaffolding after wood-cutting: once a tree is down, the pillar it climbed is gone too, also one over 4 blocks high (it goes up a pillar of its own beside it and takes both down), with the block or two it built off its top; nothing left standing or hanging where it cut wood
- [ ] Scaffolding left about the land from before: at medium priority "taking down my scaffolding" goes to the places further from home, up to 10 a turn, nearest first ("N blocks of my scaffolding further off are down, M left"), till none is left
- [ ] A turn of "taking down my scaffolding" goes on past places out of sight of each other: one "Scaffolding at (x, y, z): N of M blocks down" line a place, up to 10, a pillar left standing says why, and a turn cut off is taken up again the same day; the chat names the days since its last turn, not 0
- [ ] In that turn a place 24 to 48 blocks off is walked up to (no "still too far off" within a second), and a tall pillar on uneven ground, its neighbours a block lower or higher than its foot, comes down too
- [ ] Pillars at trees are of dirt: with cobblestone in its bag and too little dirt it takes dirt round the tree first ("too little dirt to pillar up on")
- [ ] A bigger building's request offers three kinds: the log names them ("a place for a farmhouse or a castle or a ..."), and when the architect names another than the bot's first choice: "the architect chose a ..."; that kind is what the building is from then on (its furnishing, its beds)
- [ ] The request sorts the stock by tone and lists the roofs it can pay for; the design's structure, fill and roof are of three tones one can tell apart from afar (never three grey stones)
- [ ] A tunnel or a flight of stairs that comes to gravel or sand under an underground lake stops there ("with water or lava on its pile; not digging it out") and the gravel stays in place
- [ ] A new house is looked for once its wait is over even when it moves back into its bed every morning: "moving into ..." is followed by "looking for a place for a house" before the plan's next long step
- [ ] Building itself up a block works however it stands in its cell (no "didn't go in under me" on open ground): a pillar too tall to reach comes down by one of its own beside it
- [ ] A design that takes the model over 5 minutes still arrives (no "Request timed out" at exactly 300 s): the limit is the 10 minutes set for it
- [ ] Standing on its own barrels or table with a lantern hung beside its head, it takes the lantern down ("shut in ... by my own lantern"), walks on and hangs it again; nothing is left out of the house while it has no way anywhere
- [ ] The walks of a scaffolding clean-up stay up on the land: with a cave under a pillar's spot it never goes down into it
- [ ] A scaffolding clean-up goes once to a place whose blocks are by a drop or over water, then leaves them: the same place is not logged again and again ("0 of N blocks down") in one session
- [ ] A chest or barrel in a corner, with no free cell right beside it, is still opened from a diagonal cell in reach (no "couldn't look into" for it)
- [ ] A walk past the narrow mouth of a ravine goes round it, never jumping across; low gaps and water are still jumped
- [ ] A lava trip in a mine with several ways down goes to its deepest floor of all (not just the newest stairs' last) and finds a way off a tunnel there; from another way down it walks up to where the stairs part and then down
- [ ] Passing a ruined portal that stands in the open above the sea (on any trip) logs "Ruins: a ruined portal in the open at ..."; with its own portal still to build, it then goes there for the obsidian instead of getting lava, and without a known one it never sets out to look for portals
- [ ] In a mine with several ways down: asking about its floors lists all of them; a nearly full bag goes into the chests of whichever floor is near; the chests of floors on earlier stairs are tidied too
- [ ] With its diamond armour done it goes for the portal's lava obsidian next, whatever its diamond and iron reserves stand at; the reserves are filled by a chore turn now and then ("the reserve of 64 diamonds")
- [ ] A lava trip that fills only some buckets from its first way works out another and goes on before it comes home (several "Lava: my way to it starts at" or "peeking" lines in one trip)
- [ ] With its diamond armour put away for a lava trip, the obsidian job goes on after anything that cuts in (never "needs diamond_armor first"), nothing of its own cuts in on the trip, and with no ruined portal known it never sets out for one
- [ ] Taking amethyst in a geode it never falls from stepping up on the crystals (no run of "Fell" lines in there)
- [ ] A bucket poured or filled by looking down lands where it aimed: a new field's water goes into its middle hole, with none over the crops
- [ ] With only one iron pickaxe in its chests, it makes a second one before a lava trip ("Lava: packed ... 1 iron_pickaxe, 1 iron_pickaxe")
- [ ] Down on a geode's floor with amethyst crystals round it, it breaks them as needed and walks out; the visit ends with its way in open or closed off, never "NOT closed off"
- [ ] Dusk coming while it pours obsidian: it finishes pouring, picks up each block, takes its water back and closes the niche ("closed off") before it goes to bed
- [ ] While it builds its portal, nothing of its own restarts that job (no "Portal: its frame stands but isn't lit" while it is at it); a frame left unlit by an order or a fight is still finished
- [ ] After a house is finished, tidying up round it stays by that house and round home, and ends; scaffolding far off comes down in the scaffolding chore's turns
- [ ] A first visit through its portal that is cut off before it gets there (a restart, an order) is made again later; once it has been through, never again
- [ ] A barrel with no free cell beside it (in a corner behind a table) is opened at once from where it is seen in reach: no "Walk stuck" by it
- [ ] On its first visit through a new portal it leaves its good gear at home, takes a stone pickaxe and sword, wears a gold helmet or boots, and piglins leave it alone; the safe spot there gets dug
- [ ] On a trip to the Nether, from the packing until it is home, no tool merging or new tools cut in (no "putting my worn tools together" there)
- [ ] Building its base in the Nether it sets off with 8 doors of the wood it has, puts them in right after the floor, never leaves a doorway open, and only then reinforces and tunnels
- [ ] Bread to bake or a ripe field while it packs for the Nether or for lava does not cancel the trip
- [ ] A trip to finish its base in the Nether that is cut off (by the night, an order) is tried again within minutes once it is free, not half an hour later
- [ ] A door blown out or not set in its Nether base is tried again before it leaves, and with a doorway still open it comes back within minutes (a few times in a row at most)
- [ ] A plan drawn up while its good gear is put away for a trip still offers the fortress (never "waits for iron tools, iron armor, diamond pickaxe..." with those reached)
- [ ] With a planned step waiting (a shield, the fortress), the log, iron and diamond stock chores do not start however long they have waited; they run once no step is left
- [ ] After a trip to the Nether no "going home from the Nether" job runs once it is already home; back in the Nether after a restart with nothing to do, it still goes home
- [ ] From the floor of a tower it walks into its ladder and climbs (the castle's upper chests and barrels are looked into, with no "Walk stuck" at the ladder's foot), and still comes down
- [ ] With its search tunnel dug to its end and no fortress seen, the next trip says it looks out of another door, digs out of the back one (then each end), and walks home along it; a fortress behind its base is tunnelled to from the back door, never through the base
- [ ] A tunnel trip packs 16 iron bars, made from the iron ingots in its chests; where a tunnel is out in the open it gets a window 2 bars high at floor level with a block over it, 20 blocks or more apart, solid where rock or lava is outside
- [ ] Up under an overhang with no walk down (after mining ore it climbed to), its walk home goes out into the open and round: no tunnel dug through the hill behind it
- [ ] Left up on a walkway or a ledge high over water with no walk off it, the log says "Cut off at ..." and it digs or builds its way to the open ground beyond instead of standing there
- [ ] A Nether tunnel gets its torches up on the walls, about every 16 blocks, never on the floor or on a window; with worn pickaxes a trip takes more of them and its tunnel doesn't stop for want of one
- [ ] A snow block in the way of a Nether tunnel is broken without a shovel, and the tunnel goes on
- [ ] A Nether tunnel over rock with lava a few blocks under it gets cobblestone underfoot there and goes on, with no "no way into column"
- [ ] With a mob standing where a Nether tunnel's floor goes, it waits and puts the floor in once the mob has moved, and only closes the end and goes home if it stays about half a minute
- [ ] Where lava flows up to the end of a Nether tunnel from ahead, the bot blocks it off and steps on, with no "no way into column"
- [ ] With search tunnels dug before and no fortress known, the next trip goes back to the end of each and looks round (it reports a fortress within 128 blocks of one); its tunnel to a fortress over 160 blocks from the portal can be walked all the way
- [ ] With its Nether base's chests well stocked with stone, it packs only a stack at home, takes the rest out of those chests on arrival, and leaves none there
- [ ] A Nether tunnel with a soul sand floor is walked and dug on along it, with no "no way into column"
- [ ] Having cut a trunk from an arm off its pillar, it steps back onto the pillar and takes it all down, with no "stays: no way to its foot"
- [ ] A tunnel to a fortress that stops inside a tunnel dug before leaves no wall across it; at a real open end it still closes it off
- [ ] Right after felling a leafy tree from a tall pillar, it breaks its way through the leaves to the pillar and takes it down, digging no ground
- [ ] The way down to a fortress gets a walled and roofed L-shaped hall at the foot of its ladder, built from the ladder; the covered way to the spawner starts at the hall's open end
- [ ] With a few buildings standing, a round square is made in the middle of them (not between its fields), paved, with its campfire; the one from before is given up and its campfire taken up
- [ ] Once the round square is paved, what the architect drew for it (seats, lamp posts, planters) is put in, leaving its middle, the bell's cell and the four road mouths free
- [ ] Roads from every building reach the round square: new roads end at its edge or at another road, and the square is joined to the roads that were there before
- [ ] A blaze trip with no golden apples or carrots packs the dishes it can make and its most saturating food, and fights on it
