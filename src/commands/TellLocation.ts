import { z } from "zod";
import { getBotPosition } from "../actions/movement";
import { reply } from "../core/narrator";
import { directionFromOwner, ownerDistance } from "../managers/ownerDialog";

export const description = `Says where the bot is now: in its house, its shelter or a field, on which floor and in which tunnel of its
mine, near one of its places, or how far from home and what for, with its coordinates and how far that is from the owner.
Expected usage: "Where are you?", "Which floor are you on?", "How far are you?", "What's your current position?"
Answers immediately, even while the bot is busy.`;

// No parameters needed for this command
export const parameters = z.object({});

export async function execute(): Promise<void> {
  console.log(`Executing TellLocation command`);
  
  const position = getBotPosition();
  const distance = ownerDistance();
  const relation =
    distance === null
      ? " I can't see you from here."
      : distance < 4
        ? " Right next to you."
        : ` That's about ${Math.round(distance)} blocks ${directionFromOwner()} of you.`;
  const at = `${Math.floor(position.x)}, ${Math.floor(position.y)}, ${Math.floor(position.z)}`;
  // Loaded when used: the skills reach back to the registry
  const { whereabouts } = await import("../skills/whereabouts");
  const message = `I'm ${whereabouts()}, at ${at}.${relation}`;
  
  // Log to console
  console.log(message);
  
  // Send to in-game chat if available
  try {
    reply(message);
  } catch (error) {
    console.error("Failed to send position to chat:", error);
  }
}
