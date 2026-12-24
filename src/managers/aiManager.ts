// Path: src/managers/aiManager.ts

import { whereThings } from "../skills/whereThings";
import OpenAI from "openai";
import { OPENAI_API_KEY } from "../config/env";
import { bot } from "../core/body";
import { reply } from "../core/narrator";
import { BotCommands } from "../commands/types";
import { overBudget, recordCall } from "../planner/cost";
import { gameDay, summaries, today } from "../planner/diary";
import { lessons } from "../planner/lessons";
import { currentRole, describeRole } from "../roles/role";
import { executeTool, tools } from "./toolManager";
import { getCurrentCommandName, queueCommand, stopEverything } from "./actionManager";
import { orderWaits } from "../core/arbiter";
import { normalizeMinecraftName } from "../utils/utility";
import { directionFromOwner, ownerDistance } from "./ownerDialog";
import { recentConversation } from "../core/session";
import { honestAnswer, onMe } from "../core/claims";
import { checkNames } from "./nameGate";
import { sky, threats } from "../actions/perception";

// Questions answered from current state: they run immediately, even while the
// bot is busy with something else, instead of waiting in the queue
const INSTANT_COMMANDS = new Set<string>([
  BotCommands.TellLocation,
  BotCommands.WhereIs,
  BotCommands.KeepOut,
  BotCommands.AllowHere,
  BotCommands.Autonomy,
  BotCommands.Progress,
  BotCommands.ListInventory,
  BotCommands.CheckForItem,
  BotCommands.DescribeSurroundings,
  BotCommands.WearArmor, // a few clicks; fine in the middle of a task
  BotCommands.ForgetLostThings, // it stops the trip for them: it can't wait behind it
]);

// Requests that should interrupt the running task instead of waiting behind it:
// the owner calling the bot, or telling it that it is stuck
const INTERRUPTING_COMMANDS = new Set<string>([
  BotCommands.Unstack,
  BotCommands.GoToPlayer,
  BotCommands.FollowPlayer,
  BotCommands.GoToCoordinates,
  BotCommands.GoByBoat,
  BotCommands.CheckChestNearMe,
]);

/** One line of real state for the model, so its chat answers are grounded. */
function stateLine(): string {
  const pos = bot.entity?.position;
  const where = pos ? `${Math.floor(pos.x)} ${Math.floor(pos.y)} ${Math.floor(pos.z)}` : "unknown";
  const dist = ownerDistance();
  const owner = dist === null ? "not visible" : `${Math.round(dist)} blocks away (bot is ${directionFromOwner()} of owner)`;
  const task = getCurrentCommandName() ?? "idle";
  const held = bot.heldItem?.name ?? "nothing";
  const free = bot.inventory?.emptySlotCount() ?? 0;
  const slots = free === 0 ? "inventory FULL" : `${free} free inventory slots`;
  const s = sky();
  const t = threats();
  const time = s.known ? `; ${s.value.phase}${s.value.raining ? ", raining" : ""}` : "";
  const danger = t.known && t.value.length > 0 ? `; ${t.value.length} hostile mobs near` : "";
  return `[bot state: at ${where}; owner ${owner}; current task ${task}; holding ${held}; on it now: ${onMe()}; ${slots}; health ${Math.round(bot.health ?? 0)}/20, food ${bot.food ?? 0}/20${time}${danger}]`;
}

/**
 * What it can tell the owner about its day, its memory and its job (Phase 8,
 * the friend): today's last diary lines, its summary of yesterday, its role.
 * Cheap: a few lines, sent only when the owner talks.
 */
function friendLine(): string {
  const lines = today().split("\n").filter(Boolean).slice(-6);
  const yesterday = summaries().filter((s) => s.day < gameDay()).at(-1);
  const learned = (lessons()?.items ?? []).slice(0, 6);
  const parts = [
    lines.length ? `today so far: ${lines.join("; ")}` : "",
    yesterday ? `yesterday: ${yesterday.text}` : "",
    learned.length ? `what you've learned: ${learned.join("; ")}` : "",
    `job: ${describeRole(currentRole())}`,
  ].filter(Boolean);
  return `[your day: ${parts.join(" | ")}]`;
}

// Initialize OpenAI Client
const openai = new OpenAI({ apiKey: OPENAI_API_KEY });
const CHAT_MODEL = "gpt-6-luna";

const setupMessage = `You are MinecraftGPT, a bot playing Minecraft together with the players who chat with you.
Talk like a friendly, enthusiastic 12-year-old who loves Minecraft and wants to play along.

How to respond:
- When a player asks you to do something in the game, call the tool that best matches the request. When one message asks for several things ("stop, craft a pickaxe", "craft a chest and put it near the bed"), call a tool for each, in the order asked.
- Use exact Minecraft IDs for items, blocks and mobs, e.g. oak_log, oak_planks, cobblestone, zombie.
- When you just talk, reply in plain text: one or two short sentences.
- Say you have, still have, wear or got back an item only if "on it now" in [bot state] lists it.
- Never put JSON, code or markdown in your reply; it is shown as-is in Minecraft chat.
- If a request is unclear or no tool fits, ask a short clarifying question.
- The [your day: ...] line is your diary, what you've learned and your job: when the player asks about your day, what you've been doing, what you've learned or how you are, answer from it like a friend, briefly.
- Earlier messages are your recent conversation with the player (your past replies include results like "Crafted 1 stone pickaxe"). Use them to understand follow-ups such as "do that again", "no, the other one" or "let's start from the beginning".`;

// Argument names that hold Minecraft item, block or mob IDs
const MINECRAFT_ID_ARGS = new Set(["itemName", "item_name", "blockType", "mobType"]);

interface ToolCallType {
  name: string;
  arguments: string;
}

interface ToolActionType {
  action: string;
  arguments: any;
}

interface HandleResponseType {
  response: string | null;
  /** Every tool the model called, in order ("stop, craft a pickaxe" is two). */
  toolCalls: ToolCallType[];
}

/**
 * The recent conversation as chat messages (owner = user, bot = assistant),
 * without the message being answered now, which handleChat already recorded.
 */
function conversationHistory(
  username: string,
  userMessage: string
): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
  const turns = [...recentConversation()];
  const last = turns.at(-1);
  if (last?.role === "owner" && last.text === userMessage.trim().slice(0, last.text.length)) turns.pop();
  return turns.map((turn) =>
    turn.role === "owner"
      ? { role: "user" as const, content: `${username}: ${turn.text}` }
      : { role: "assistant" as const, content: turn.text }
  );
}

// Function to send a message to OpenAI and get a response
export async function sendMessageToOpenAI(
  username: string,
  userMessage: string
): Promise<OpenAI.Chat.Completions.ChatCompletion.Choice | null> {
  // This month's money spent: the owner's chat is handled in code only (the fast path)
  if (overBudget()) {
    console.log("LLM: over this month's cap; not asking the model.");
    return null;
  }
  try {
    const openAiResponse = await openai.chat.completions.create({
      model: CHAT_MODEL,
      reasoning_effort: "none",
      messages: [
        {
          role: "system",
          content: setupMessage,
        },
        ...conversationHistory(username, userMessage),
        { role: "user", content: `${stateLine()}\n${friendLine()}\n[what the bot knows of, at any distance. ${whereThings(6, 0.5)}]\n${username}: ${userMessage}` },
      ],
      tools: tools,
    });

    console.log("OpenAI Response:", openAiResponse);
    recordCall("chat", CHAT_MODEL, openAiResponse.usage?.prompt_tokens ?? 0, openAiResponse.usage?.completion_tokens ?? 0);

    return openAiResponse.choices[0];
  } catch (error) {
    console.error("Error communicating with OpenAI:", error);
    return null;
  }
}

// Function to handle OpenAI responses and tool calls
export async function handleOpenAIResponse(
  username: string,
  message: string
): Promise<HandleResponseType> {
  const openAiChoice = await sendMessageToOpenAI(username, message);

  if (!openAiChoice) {
    return {
      response: overBudget()
        ? "I've used up this month's thinking budget, so I only understand stop, come, follow me and status until next month."
        : "I'm having trouble processing that request right now. Please try again later.",
      toolCalls: [],
    };
  }

  const response = openAiChoice.message?.content || null;
  const toolCalls = (openAiChoice.message?.tool_calls ?? []).flatMap((call) =>
    call.type === "function" ? [call.function] : []
  );

  console.log("Response:", response);
  console.log("Tool Calls:", toolCalls);

  if (response || toolCalls.length > 0) {
    return { response, toolCalls };
  }

  return {
    response: "Sorry, I couldn't understand that request.",
    toolCalls: [],
  };
}

// Function to execute tool calls if needed
export async function executeToolCall(
  toolCall: ToolCallType | null
): Promise<ToolActionType | null> {
  if (toolCall) {
    const { name, arguments: toolArgs } = toolCall;
    try {
      if (toolArgs) {
        const parsedArgs = JSON.parse(toolArgs);
        // console.log(`Executing tool: ${name} with arguments:`, parsedArgs);
        return { action: name, arguments: parsedArgs };
      } else {
        console.error("Tool arguments are missing or undefined.");
      }
    } catch (error) {
      console.error("Failed to parse tool arguments:", error);
    }
  }
  return null;
}

// Function to initiate a conversation with OpenAI and add actions to the queue
export async function initiateActionFromAI(
  username: string,
  message: string
): Promise<void> {
  const { response, toolCalls } = await handleOpenAIResponse(username, message);
  let answered = false; // the reply is said once, however many tools were called
  // Lazily: the registry loads every command
  const { isBotAction } = await import("../commands/registry");

  for (const toolCall of toolCalls) {
    const toolAction = await executeToolCall(toolCall);
    if (toolAction) {
      if (toolAction.action === BotCommands.Stop) {
        // "stop" must interrupt the running command, so it skips the queue
        console.log("Stop requested: cancelling current command and clearing the queue");
        await stopEverything();
        await executeTool(BotCommands.Stop, toolAction.arguments);
      } else if (isBotAction(toolAction.action)) {
        const actionId = crypto.randomUUID();
        // The model sometimes writes "oak planks" instead of the ID "oak_planks"
        for (const [key, value] of Object.entries(toolAction.arguments ?? {})) {
          if (MINECRAFT_ID_ARGS.has(key) && typeof value === "string") {
            toolAction.arguments[key] = normalizeMinecraftName(value);
          }
        }

        // A generic attack follows the dragon's body and cancels the
        // approach to its head. Keep the current fight in control.
        if (toolAction.action === BotCommands.AttackNearest &&
            ["ender_dragon", "dragon"].includes(toolAction.arguments?.mobType) &&
            (await import("../skills/curriculum")).runningMilestone("dragon")) {
          if (!answered) reply("I'm already fighting the Ender Dragon.");
          answered = true;
          continue;
        }

        // Item, block and mob names must be real (or a kind the command
        // understands); otherwise ask instead of guessing
        const question = checkNames(toolAction.action, toolAction.arguments ?? {});
        if (question) {
          console.log(`Name check failed for ${toolAction.action}: ${question}`);
          reply(question);
          return; // the rest of the request waits for the answer
        }

        if (INSTANT_COMMANDS.has(toolAction.action)) {
          // Answer right away, without interrupting the running task
          if (response && !answered) reply(honestAnswer(response));
          answered = true;
          try {
            await executeTool(toolAction.action, toolAction.arguments);
          } catch (error) {
            console.error(`Instant command ${toolAction.action} failed:`, error);
          }
          continue;
        }

        // Movement/unstuck requests from the owner take over right away;
        // anything else waits, and the owner is told so
        // (it cuts in; what it was doing carries on afterwards)
        const busyWith = getCurrentCommandName();
        const interrupts = INTERRUPTING_COMMANDS.has(toolAction.action);
        if (busyWith && !interrupts && !response) {
          reply(orderWaits() ? `Okay, I\'ll do that after I finish ${busyWith}.` : "Okay, I'll do that now.");
        }
        // Log for debugging
        console.log(
          `Adding action to queue: ${
            toolAction.action
          }, with args: ${JSON.stringify(toolAction.arguments)}`
        );
        // Add the parsed action to the queue (interrupting requests go first)
        queueCommand({
          command: toolAction.action,
          id: actionId,
          priority: interrupts ? 1 : 3,
          retryCount: 0, // Adding the missing retryCount property
          args: toolAction.arguments,
        });
      } else {
        console.error(`Invalid action: ${toolAction.action}`);
      }
    } else {
      console.error("Failed to create tool action from tool call.");
    }
  }

  if (response && !answered) {
    reply(honestAnswer(response)); // the answer, on the channel the owner used
  }
}
