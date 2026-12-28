// Path: src/index.ts
// Entry point: loads data, registers the bot's behavior on the Body (the
// connection owner in core/body.ts), connects, and runs the command loop.

import { VERSION } from "./version";
import { attackedTonight, daylight, mobsOut, noteAttacked, recallAttacked } from "./core/daylight";
import { catalog } from "./core/catalog";
import mineflayer from "mineflayer";

// Every log line carries the time, so slow spots in a game test can be measured
for (const level of ["log", "error", "warn"] as const) {
  const original = console[level].bind(console);
  console[level] = (...args: unknown[]): void => {
    const now = new Date();
    original(`${now.toTimeString().slice(0, 8)}.${String(now.getMilliseconds()).padStart(3, "0")}`, ...args);
  };
}
import { clearSolidDoors } from "./core/movements";
import { installPlugins } from "./core/setup";
import { clearScaffolds } from "./core/scaffold";
import { forgetServerGuesses } from "./core/forbidden";
import { registerDoorOpener } from "./actions/doors";
import { autoWearArmor } from "./actions/armor";
import { noteCollected, tidyUpWhileIdle } from "./actions/pickup";
import { cleanUpScaffoldingWhenIdle } from "./actions/scaffolding";
import "./core/narrator"; // the one chat outbox installs itself on every connection
import "./managers/fallWatch"; // its last steps before each fall that hurts it
import "./core/vehicle"; // out of a boat when the server says so
import "./core/shifted"; // bamboo and dripstone where they really stand, on every connection
import "./core/ladders"; // into a ladder from the floor by the middle of its rung
import { bot, connect, everyWhileConnected, listen, onBotCreated, onChatSent, onConnectionEnd, onConnectionReady } from "./core/body";
import { syncRidingPosition, trackOwnerPosition } from "./managers/ownerDialog";
import { saveBed } from "./core/session";
import { on } from "./core/events";
import { removeAllCommands, useWorld, worldIdFrom, getMemory, updateMemory } from "./managers/persistenceManager";
import { existsSync } from "node:fs";
import { queueCommand } from "./managers/actionManager";
import { abortForDisconnect, handleBotRejoin } from "./managers/actionManager";
import { OWNER_USERNAME } from "./config/env";
import { handleChat, isOwner } from "./managers/chatGateway";
import { report } from "./core/narrator";
import { registerCombatReflex, isShooter, SHOT_FROM } from "./actions/combatReflex";
import { resetReflexes } from "./core/reflexes";
import { pathing, shieldState } from "./core/plugins";
import { eatWhenHungry } from "./actions/upkeep";
import { lightTheWay } from "./actions/caveLighting";
import { runWithSignal } from "./core/commandContext";
import { checkPlacesNearby, resetPlaceChecks } from "./actions/placeCheck";
import { resetPerception } from "./actions/perception";
import { registerOwnerUpdates } from "./actions/ownerUpdates";
import { registerCreeperReflex } from "./actions/creeperReflex";
import { registerMonumentReflex } from "./actions/monumentReflex";
import { registerPatrolReflex } from "./actions/patrolReflex";
import { noteWater, resetWater } from "./core/water";
import { registerDrowningReflex } from "./actions/drowningReflex";
import { registerFallReflex } from "./actions/fallReflex";
import { registerLavaReflex } from "./actions/lavaReflex";
import { registerSuffocationReflex } from "./actions/suffocationReflex";
import { checkProgress, resetStuckWatch } from "./managers/stuckWatch";
import { checkLost, resetLostWatch } from "./managers/lostWatch";
import { watchOwnItems } from "./core/ownItems";
import { resetTrips } from "./actions/goToKnown";
import { waitForLand } from "./core/chunks";
import { byMonument, despawnClock, getLastDeath, MOST_TRIES, needsRecoveryAfterRestart, noteWhatItKept, promoteOlder, recordDeath, takeRecoveryPending, worthGoingBack } from "./actions/recovery";
import { BotCommands } from "./commands/types";
import { autonomyEnabled, autonomyOn, considerNextStep, greetOwner, restockAfterRecovery, resetCurriculum } from "./skills/curriculum";
import { watchItsSleep } from "./skills/endgame/obsidianTrip";
import { registerRuinWatch } from "./skills/endgame/ruins";
import { watchOreTrips } from "./skills/oreTrip";
import { watchSandTrips } from "./skills/sandTrip";
import { watchForFreezes } from "./managers/freezeWatch";
import { protectShelter, rememberShelterDoor } from "./actions/building";
import { registerFaceFix } from "./core/faces";
import { registerCreditsSkip } from "./core/primitives";
import { registerDiary } from "./planner/diaryHooks";
import { considerRole, resetRoleRest } from "./roles/runner";
import { considerOpportunities, resetOpportunities } from "./skills/opportunities";
import { considerFood, resetFoodWatch } from "./skills/foodWatch";
import { registerSleepWithOwner, sleepWithOwner } from "./managers/sleepWithOwner";

// A long-running bot must not die on one stray async error (for example a
// timer firing while disconnected); log it and keep going
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled rejection (bot keeps running):", reason);
});
process.on("uncaughtException", (error) => {
  console.error("Uncaught exception (bot keeps running):", error);
});

// Load Database before starting bot
// Memory is per world: it's loaded when the server says which world this is (login)
if (existsSync("db.json")) console.log("Memory: db.json is from before memory was kept per world; it isn't used (worlds/ holds each world's memory).");

// One-off owner commands don't survive a restart: without fresh intent from
// the owner they would resume on their own. Remembered places are kept.
await removeAllCommands();

console.log(`Owner: ${OWNER_USERNAME} (the bot ignores everyone else's chat)`);

let restartRecoveryChecked = false;

/** Loads plugins and per-connection behavior once a connection first spawns. */
// Seconds with no land loaded under it before it rejoins the server
const LANDLESS_S = 10;

onConnectionReady((currentBot) => {
  installPlugins(currentBot); // plugins, safe walking rules, dig/place hooks, eating (core/setup)

  // Its own items, written down in this world's memory as they change
  onConnectionEnd(currentBot, watchOwnItems(currentBot));

  // Armor it carries but doesn't wear (crafted, given, or after a restart) goes on
  everyWhileConnected(currentBot, 10_000, autoWearArmor);

  // While idle, pick up items it can see lying nearby (leftover drops, saplings)
  everyWhileConnected(currentBot, 3_000, tidyUpWhileIdle);

  // Pillars and bridges it built to get somewhere come down again
  everyWhileConnected(currentBot, 5_000, cleanUpScaffoldingWhenIdle);
  // What it dropped at its death ages while that land is loaded: gone after 5 minutes of it
  everyWhileConnected(currentBot, 5_000, despawnClock);

  recallAttacked(getMemory().attackedNight ?? null); // keep the first hit of the night across reconnects
  resetReflexes(); // a new connection starts with no reflex running
  pathing.resetPaused(); // a follow paused on the old connection points at a gone entity
  onConnectionEnd(currentBot, abortForDisconnect); // a running task must not drive the next connection
  registerCombatReflex(); // fights back when mobs attack, pausing the task
  everyWhileConnected(currentBot, 2_000, eatWhenHungry); // eats between the task's actions (actions/upkeep)
  // No land loaded under it: mineflayer runs no physics there (it can't
  // move, walk or fight, and every action waiting for a tick times out).
  // Out of a boat it found itself so, and stood still till a zombie killed
  // it; rejoining has the server send the land round it again
  let landless = 0;
  everyWhileConnected(currentBot, 1_000, () => {
    const me = currentBot.entity?.position;
    if (!me || !(currentBot.health > 0) || currentBot.blockAt(me.floored()) !== null) return void (landless = 0);
    if (++landless < LANDLESS_S) return;
    console.log(`No land loaded under me at ${me.floored()} for ${LANDLESS_S} s (I can't move there): rejoining the server.`);
    landless = 0;
    void import("./core/body").then((m) => m.relogBot("no land loaded under it"));
  });
  // Hurt or starving with food just picked up: eats then, not 2 seconds later
  currentBot.on("health", () => void eatWhenHungry());
  currentBot.on("playerCollect", (collector, collected) => {
    if (collector !== currentBot.entity) return;
    noteCollected(collected);
    void eatWhenHungry();
  });
  // Clearing the timer alone leaves a torch waiting for the hands or a wall reply.
  const lighting = new AbortController();
  onConnectionEnd(currentBot, () => lighting.abort());
  everyWhileConnected(currentBot, 2_500, () => runWithSignal(lighting.signal, lightTheWay));
  resetPlaceChecks(); // check remembered places again as it comes near
  everyWhileConnected(currentBot, 10_000, checkPlacesNearby); // forget tables, chests, beds that are gone
  resetPerception(); // sightings from before may be out of date
  registerOwnerUpdates(); // pickup/armor whispers and weapon-in-hand
  resetWater();
  everyWhileConnected(currentBot, 250, noteWater); // how far it swims (core/water)
  registerPatrolReflex(); // keeps away from pillager patrols
  registerMonumentReflex(); // and from ocean monuments and their guardians
  registerCreeperReflex(); // creepers are handled on reflex, whatever the bot is doing
  registerDrowningReflex(); // and so is running out of air underwater
  registerFallReflex();
  registerLavaReflex(); // and touching lava
  registerSuffocationReflex(); // and gravel or sand fallen into its head
  registerDoorOpener(); // opens doors on the way and closes them behind
  clearSolidDoors(); // doors that wouldn't open last connection may open now
  clearScaffolds(); // scaffolding from before may have been changed since
  void forgetServerGuesses(); // "protected?" guesses from before get a fresh look
  resetStuckWatch(); // stuck counters from an old connection don't apply
  everyWhileConnected(currentBot, 5_000, checkProgress); // nudge, replan, give up (managers/stuckWatch)
  registerSleepWithOwner();
  everyWhileConnected(currentBot, 1_000, sleepWithOwner); // to bed when the owner goes (managers/sleepWithOwner)
  everyWhileConnected(currentBot, 1_000, async () => (await import("./skills/pens")).shutPenGates()); // one left open beside it
  resetLostWatch();
  resetTrips();
  everyWhileConnected(currentBot, 5_000, checkLost); // back to its mine when a mining trip got away from it (managers/lostWatch)
  resetCurriculum(); // milestones set aside on the old connection get another chance
  everyWhileConnected(currentBot, 15_000, considerNextStep); // its own life, when the owner turned it on (skills/curriculum)
  resetRoleRest();
  everyWhileConnected(currentBot, 5_000, considerRole); // its job for the owner, a shift at a time (roles/runner)
  everyWhileConnected(currentBot, 30_000, rememberShelterDoor); // after a restart, the sealed stairs are its door again
  resetOpportunities();
  resetFoodWatch();
  watchForFreezes(); // what stopped everything is said in the log
  watchOreTrips(); // a death ends its trip for ore outside (skills/oreTrip)
  watchSandTrips(); // and its trip for sand and clay (skills/sandTrip)
  watchItsSleep(); // its trips start in the morning, after a night in bed (skills/endgame/obsidianTrip)
  registerRuinWatch(); // ruined portals it passes are kept for their obsidian
  registerDiary(); // the diary code writes for the day planner (Phase 7)
  // The day planner (lazy: it loads the skills): fresh guards per connection,
  // and a new plan after a death or when the plan is blocked
  void import("./planner/planner")
    .then(async ({ planDay, resetPlanner }) => {
      resetPlanner();
      const { resetRunningSteps } = await import("./planner/plan");
      await resetRunningSteps(); // nothing runs after a restart: a "running" step is to do again
      return import("./planner/runner").then(({ registerPlanRunner }) => registerPlanRunner(autonomyOn, (why) => void planDay(why)));
    })
    .catch((error: unknown) => console.error("Couldn't start the day planner:", error));
  registerCreditsSkip(); // after the End's exit portal, home without hanging on the credits
  void import("./skills/endgame/state").then((m) => m.registerPortalWatch()); // where it comes out of a portal
  void import("./skills/endgame/portalSite").then((m) => m.protectPortals()); // its portals, and what's round them
  void import("./skills/square").then((m) => m.protectSquare()); // its village's square
  registerFaceFix(); // never a hair inside a block face (the server put it back 20 times a second)
  protectShelter(); // its shelter's walls are off limits to walks and collecting from the start
  void import("./skills/mine")
    .then(async (m) => {
      await m.protectMine(); // and its mine stairs (lazy: skills load commands)
      await m.writeDownFloors(); // where each floor is, in this world's memory
    })
    .catch((error: unknown) => console.error("Couldn't protect my mine stairs:", error));
  void import("./skills/bridge")
    .then((m) => {
      m.protectBridge(); // and its bridges
      everyWhileConnected(currentBot, 1_000, m.noteSwim); // where it swims near home (a bridge there)
      everyWhileConnected(currentBot, 60_000, () => void m.lookAtBridges()); // what's gone from them, and where the next one helps
    })
    .catch((error: unknown) => console.error("Couldn't set up my bridges:", error));
  void import("./building/project")
    .then((m) => m.protectHouses()) // and its houses, the one it's building too
    .catch((error: unknown) => console.error("Couldn't protect my houses:", error));
  void import("./skills/farm")
    .then((m) => m.protectFields()) // and its fields' ground
      .then(() => import("./skills/pens"))
      .then((m) => m.protectPens()) // and its pens
    .catch((error: unknown) => console.error("Couldn't protect my fields:", error));
  everyWhileConnected(currentBot, 5_000, considerOpportunities); // ores in sight go on the task list at their priority (skills/opportunities)
  everyWhileConnected(currentBot, 5_000, considerFood); // starving: food now; low: a restock by day (skills/foodWatch)

  console.log(`Bot spawned and initialized successfully (Minecraft ${currentBot.version}, MinecraftGPT ${VERSION})`);
  // Hello to the owner; its own life starts after 30 seconds with no order (owner)
  greetOwner();

  // Died shortly before the bot was restarted? Its items may still be there.
  if (!restartRecoveryChecked) {
    restartRecoveryChecked = true;
    if (needsRecoveryAfterRestart()) {
      console.log("Found a recent death from before the restart; recovering items.");
      void startRecovery(currentBot);
    }
  }
});

// First spawn of each connection and every respawn after death
on("bot:spawned", () => {
  handleBotRejoin();
  if (takeRecoveryPending()) {
    void startRecovery(bot);
    // Its bag as it is now it's back, once the server has sent it
    setTimeout(() => void noteWhatItKept(), 1000);
  }
});

// Recent hits, so a death in the log shows what caused it
const recentDamage: string[] = [];
on("bot:damaged", ({ amount, health }) => {
  const nearest = bot.nearestEntity((e) => e.type !== "object" && e !== bot.entity && e.position.distanceTo(bot.entity.position) < 8);
  const near = nearest ? `${nearest.name ?? nearest.username ?? nearest.type} ${nearest.position.distanceTo(bot.entity.position).toFixed(1)}m away` : "nothing near";
  const block = bot.blockAt(bot.entity.position)?.name ?? "?";
  const line = `Took ${amount.toFixed(1)} damage (health ${health.toFixed(1)}) at ${bot.entity.position.floored()} in ${block}, ${near}, falling ${bot.entity.velocity.y.toFixed(2)}; ${shieldState(nearest)}`;
  console.log(line);
  // Note the first hit of the night with a mob or an arrow nearby.
  // (what shoots is counted from further off: its arrow is gone by the time the hit is known)
  const attacker = bot.nearestEntity((e) => {
    if (e === bot.entity) return false;
    const far = e.position.distanceTo(bot.entity.position);
    return (far < 10 && (e.name === "arrow" || catalog().attacksPlayers(e.name ?? ""))) || (far < SHOT_FROM && isShooter(e));
  });
  if (attacker && !daylight() && !attackedTonight()) {
    const night = noteAttacked();
    if (night !== null) void updateMemory({ attackedNight: night });
    console.log(`First hit tonight with ${attacker.name ?? "a mob"} nearby.`);
  }
  recentDamage.push(line);
  if (recentDamage.length > 4) recentDamage.shift();
});

on("bot:died", ({ position }) => {
  console.log(`Bot died${position ? ` at ${position.floored()}` : ""}; it will respawn automatically.`);
  if (recentDamage.length) console.log(`Last hits before death:\n  ${recentDamage.join("\n  ")}`);
  recentDamage.length = 0;
  recordDeath();
});

/** Event handlers for every new Bot instance. */
onBotCreated((currentBot) => {
  // Which world this is: its memory is loaded before the bot spawns (and
  // switched if a respawn lands in a different world, behind a proxy)
  const loadWorld = (packet: { hashedSeed?: unknown }): void => {
    const id = worldIdFrom(packet.hashedSeed);
    if (id) void useWorld(id);
    else console.error("Memory: the server sent no world seed; memory stays as it is.");
  };
  // Ahead of mineflayer's own handlers: everything that runs at login and
  // spawn (the restart recovery check, place checks) must see this world's memory
  currentBot._client.prependListener("login", loadWorld);
  currentBot._client.prependListener("respawn", loadWorld);
  // Chat and whispers go through the gateway: owner only, fast path first
  listen(currentBot, "chat", (username: string, message: string) => handleChat(username, message, "chat"));
  listen(currentBot, "whisper", (username: string, message: string) => handleChat(username, message, "whisper"));
  // "You have no home bed": the bot's bed was broken; forget it
  // Woken from its bed: a chore's turn cut off by the night isn't taken up again (skills/choreTurns)
  listen(currentBot, "wake", () => void import("./skills/choreTurns").then((m) => m.noteWake()));
  listen(currentBot, "message", (msg: { translate?: string }) => {
    if (msg.translate === "block.minecraft.spawn.not_valid") {
      console.log("The server says the bot's bed is gone; forgetting it.");
      void saveBed(null);
    }
  });
  // Keep the owner's position fresh, so "come here" works after a death or
  // restart takes the bot out of sight
  everyWhileConnected(currentBot, 20_000, trackOwnerPosition); // 3 times a minute
  everyWhileConnected(currentBot, 500, syncRidingPosition); // riding: the bot is where its boat is

  // Say hello to the owner when they join; not to everyone already online
  // when the bot itself (re)connects (mineflayer reports them as joining too)
  const joinedAt = Date.now();
  listen(currentBot, "playerJoined", (player: mineflayer.Player) => {
    if (player.username === currentBot.username || Date.now() - joinedAt < 5_000 || !isOwner(player.username)) return;
    // (hello, where it is on its way, then over to them to follow and help:
    // no reports of what it did, they see that for themselves)
    void import("./skills/curriculum").then(({ ownerCameOn }) => ownerCameOn(player.username));
  });
});

/**
 * After a death: go back for the dropped items, get basic gear if still empty
 * handed, then home to its chores when it has a shelter and a bed, otherwise
 * back to the owner if they are online. Runs ahead of anything
 * else in the queue, without asking the owner.
 */
async function startRecovery(currentBot: mineflayer.Bot): Promise<void> {
  // Once the land round where it's back has come in (see waitForLand)
  await waitForLand();
  if (currentBot !== bot || !currentBot.entity) return;
  // Always back for its things, whatever happened: what it carried is
  // hours of work (an earlier death's things it was going back for are let
  // go only when a newer death takes their place)
  // (but never for cheap things where it's dangerous, nor again and again
  // for what it keeps dying for)
  let death = getLastDeath();
  // The join grace period delays autonomy. A saved expedition still owns
  // recovery then, so a home chore cannot take its rescue kit to shore.
  const trip = getMemory().endgame;
  if (death && /the_end$/.test(death.dimension) && trip?.endVisited && (trip["expedition"] || autonomyEnabled())) {
    report("I died in the End. I'll check whether I can go straight back for my gear.");
    return;
  }
  let goes = death !== null && worthGoingBack(death);
  // (the newest death's things not worth it, an earlier death's valuable things still lying there: those)
  if (!goes && promoteOlder()) {
    death = getLastDeath();
    goes = death !== null;
  }
  if (death && !goes) {
    const p = death.position.floored();
    if (death.burned) report(`My things at ${p.x}, ${p.y}, ${p.z} burned in the lava.`);
    else if (/nether/.test(death.dimension) && (death.tries ?? 0) < MOST_TRIES) report(`I died in the Nether at ${p.x}, ${p.y}, ${p.z}: my next trip there picks up my things first.`);
    else report(`I'm not going back for my things at ${p.x}, ${p.y}, ${p.z}: ${byMonument(death) ? "there's an ocean monument there" : `${(death.tries ?? 0) >= MOST_TRIES ? "I keep dying on the way" : "they're cheap, and it's dangerous there"}. Tell me to if you want them`}.`);
  }
  const steps: Array<{ command: BotCommands; args: object }> = goes ? [{ command: BotCommands.RecoverItems, args: {} }] : [];
  // Living its own life, its milestones get the gear back; otherwise a starter kit
  // (not with the night's mobs out: it makes its first tools of wood it has to go out for)
  if (!autonomyOn() && !mobsOut()) steps.push({ command: BotCommands.StarterKit, args: {} });
  const ownerOnline = Object.keys(currentBot.players).some(
    (name) => name.toLowerCase() === OWNER_USERNAME.toLowerCase()
  );
  // A shelter and a bed of its own: home to its chores, like a player, not
  // back to the owner (owner: put goods away, cook, make pickaxes)
  const { hasHome } = await import("./commands/HomeChores");
  const home = await hasHome();
  // Said as it is: it may not have been going back for them, and with no bed
  // of its own it goes to the owner, not home (game test)
  const restock = home && autonomyOn();
  if (home) {
    if (!restock) steps.push({ command: BotCommands.HomeChores, args: {} });
  } else if (ownerOnline) {
    steps.push({ command: BotCommands.GoToPlayer, args: { player_name: OWNER_USERNAME, closeness: 3 } });
  }
  for (const step of steps) {
    queueCommand({ id: crypto.randomUUID(), priority: 0, retryCount: 0, ...step });
  }
  if (restock) restockAfterRecovery();
  console.log(`Recovery queued: ${[...steps.map((s) => s.command), ...(restock ? ["restock"] : [])].join(" -> ")}`);
}

// --- Command loop ----------------------------------------------------------

// Every line the bot says (the Narrator records replies and reports in the conversation)
onChatSent((text, whisperTo) => {
  console.log(`Bot says${whisperTo ? ` (to ${whisperTo})` : ""}: ${text}`);
});

// No command loop: the arbiter (core/arbiter) runs tasks as they're proposed
connect();
