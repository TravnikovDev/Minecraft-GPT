// Path: src/core/claims.ts
// What the model writes is said only if it's true of its gear: a part of it
// that says it has (still has, got back, wears...) a tool, a weapon or armour
// it neither carries nor wears is left out.

import { allOf, itemsNow } from "./ownItems";

// Parts of what's said, each true or not on its own
const PARTS = /(?<=[.!?;])\s+|,?\s+(?=(?:but|although|though)\b)/i;
const SAYS_HAS = /\b(?:i(?:'ve| have)|i(?:'ve| have)? (?:still |now |also |finally )*(?:have|got|carry|wear|recovered|kept|brought)|still have|got back|got (?:all )?my|recovered|(?:carrying|wearing|holding)|back (?:with|in) my)\b/i;
// Not about what's on it now
const ELSEWHERE = /\b(?:lost|lose|missing|miss|need|without|no|not|never|want|would|will|going to|make|craft|get|if|once|until|when|after i get|chests?|barrels?|stored|left|put|gave|give|used to|had)\b|n't\b|'ll\b|\?/i;
const GEAR = /\b(?:(netherite|diamond|iron|golden|gold|stone|wooden|chainmail|leather)[ _])?(sword|pickaxe|axe|shovel|hoe|helmet|chestplate|leggings|boots|shield|crossbow|bow|trident|elytra)\b/gi;

/** The gear a part of a text says it has that it doesn't (`has`: the names of all that's on it). Pure. */
export function notOnIt(said: string, has: string[]): string[] {
  const part = said.replace(/’/g, "'");
  if (!SAYS_HAS.test(part) || ELSEWHERE.test(part)) return [];
  return [...part.matchAll(GEAR)]
    .filter(([, made, kind]) => {
      const material = made?.toLowerCase() === "gold" ? "golden" : made?.toLowerCase();
      const what = kind!.toLowerCase();
      return !has.some((name) => (material ? name === `${material}_${what}` : name === what || name.endsWith(`_${what}`)));
    })
    .map(([whole]) => whole!);
}

/** The text without the parts that aren't so. Pure. */
export function onlyTrue(text: string, has: string[]): string {
  const parts = text.split(PARTS);
  const so = parts.filter((part) => notOnIt(part, has).length === 0);
  if (so.length === parts.length) return text.trim();
  const rest = so.join(" ").trim().replace(/^(?:but|although|though)\s+/i, "").replace(/[;,]$/, ".");
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}

/** What's on it: carried, then worn. */
export function onMe(most = 40): string {
  const { items, worn } = itemsNow();
  const carries = Object.entries(items).slice(0, most).map(([name, n]) => `${n} ${name}`);
  return `${carries.join(", ") || "nothing"}; wearing ${Object.values(worn).join(", ") || "nothing"}`;
}

/** What the model wrote, without what isn't so of its gear (empty when that's all of it). */
export function honest(text: string): string {
  const said = onlyTrue(text, Object.keys(allOf(itemsNow())));
  if (said !== text.trim()) console.log(`Left out of what I say (it's not on me): "${text}" -> "${said}"`);
  return said;
}

/** The same for an answer to the owner: with a part left out, what it really has. */
export function honestAnswer(text: string): string {
  const has = Object.keys(allOf(itemsNow()));
  if (text.split(PARTS).every((part) => notOnIt(part, has).length === 0)) return text;
  const gear = has.filter((name) => name.match(GEAR)).map((name) => name.replace(/_/g, " "));
  return `${honest(text)} The gear I have on me: ${gear.join(", ") || "none"}.`.trim();
}
