// Path: src/core/pickaxes.ts
import type { Bot } from "mineflayer";
import type { Block } from "prismarine-block";
import type { Item } from "prismarine-item";
import { oreProducts } from "./ore";

const PLAIN_ROCK = /^(stone|cobblestone|deepslate|cobbled_deepslate|andesite|diorite|granite|tuff)$/;
const INTACT = /^(ender_chest|ice|packed_ice|blue_ice|(?:[a-z_]+_)?glass(?:_pane)?)$/;

/** Choose the exact pickaxe, even when several are made of the same material. */
export function pickForBlock(bot: Bot, block: Block): Item | null {
  const ore = oreProducts.has(block.name);
  const intact = INTACT.test(block.name);
  if (!ore && !intact && !block.material?.includes("pickaxe")) return null;
  const rock = PLAIN_ROCK.test(block.name);
  const picks = bot.inventory.items().filter(i => i.name.endsWith("_pickaxe") && block.canHarvest(i.type));
  if (picks.length < 2) return picks[0] ?? null;

  const ranked = picks.map(item => {
    const enchants = item.enchants;
    const level = (name: string) => enchants.find(e => e.name === name)?.lvl ?? 0;
    const silk = level("silk_touch");
    const unbreaking = level("unbreaking");
    const mending = level("mending");
    // The drop comes first. A fast Silk Touch pick would leave a single ore block.
    const drop = ore ? (silk ? -1 : level("fortune")) : intact ? silk : rock ? -silk : 0;
    const speed = block.digTime(item.type, false, false, false, enchants);
    const useful = level("efficiency") || unbreaking || mending;
    const ordinaryStone = rock && item.name === "stone_pickaxe";
    return { item, drop, speed, unbreaking, mending, useful, ordinaryStone };
  });
  // Keep using cheap stone for rock when there is no speed or durability enchantment.
  const plain = rock && !ranked.some(p => p.useful && p.drop === 0);
  ranked.sort((a, b) => b.drop - a.drop ||
    (plain ? Number(b.ordinaryStone) - Number(a.ordinaryStone) : 0) ||
    a.speed - b.speed || b.unbreaking - a.unbreaking || b.mending - a.mending ||
    Number(b.item.slot === bot.heldItem?.slot) - Number(a.item.slot === bot.heldItem?.slot) ||
    (b.item.maxDurability - b.item.durabilityUsed) - (a.item.maxDurability - a.item.durabilityUsed));
  return ranked[0]!.item;
}
