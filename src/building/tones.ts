// Path: src/building/tones.ts
// The stock as the eye sees it from afar: every block it can build with has
// a tone, and a building whose frame, walls and roof come from three
// different tones reads as three materials. Stone, cobblestone and andesite
// are three blocks and one grey. Told to the architect with each request,
// from what the bot has; and which of it could pay for a roof. Pure.

export type Tone = "pale" | "grey" | "dark" | "warm" | "brown" | "cool";

// The first that fits: a block's material by its name
const TONES: Array<[RegExp, Tone]> = [
  [/deepslate|blackstone|basalt|obsidian|coal_block|^black_|spruce|dark_oak|mud(?!dy)/, "dark"],
  [/copper|granite|brick|terracotta|red_sand|acacia|mangrove|cherry|crimson|^(red|orange|yellow|pink|magenta)_|nether|honeycomb|pumpkin|hay_block/, "warm"],
  [/prismarine|amethyst|lapis|moss|warped|^(blue|light_blue|cyan|green|lime|purple)_|emerald|diamond|ice/, "cool"],
  [/diorite|calcite|quartz|birch|sandstone|^sand$|snow|bone_block|end_stone|iron_block|^white_|bamboo/, "pale"],
  [/oak|jungle|^brown_|dirt|podzol/, "brown"],
  [/stone|cobble|andesite|tuff|gravel|^(light_)?gray_|clay$/, "grey"],
];

/** The tone of a block or of what it's made from (a log, an ingot); null for what isn't built with. */
export function toneOf(item: string): Tone | null {
  if (!/(_log|_planks|_block|_bricks?|_tiles|stone|cobble|andesite|diorite|granite|tuff|calcite|deepslate|basalt|terracotta|_ingot|^raw_copper|^sand$|red_sand|_wool|quartz|prismarine|mud|moss|snow)/.test(item)) return null;
  if (/_(stairs|slab|wall|fence|door|trapdoor|pickaxe|axe|shovel|sword|hoe)$|iron_ingot|gold_ingot|raw_iron|raw_gold/.test(item)) return null;
  return TONES.find(([name]) => name.test(item))?.[1] ?? null;
}

// How many blocks one of it makes (a log is 4 planks; 9 ingots or raw pieces a block)
const blocksOf = (item: string, n: number): number => (/_log$/.test(item) ? 4 * n : /_ingot$|^raw_/.test(item) ? Math.floor(n / 9) : n);
const said = (item: string, n: number): string =>
  /_log$/.test(item) ? `${blocksOf(item, n)} ${item.replace(/_log$/, "_planks")} (from ${n} logs)` : /_ingot$|^raw_/.test(item) ? `${blocksOf(item, n)} blocks of ${item.replace(/_ingot$|^raw_/, "")} (from ${n}${/copper/.test(item) ? "; it turns green outdoors" : ""})` : `${n} ${item}`;
// Under this many blocks a material is only an accent
const A_MATERIAL = 24;

/** The stock sorted by tone, in words, the most of each first; what there's too little of to build with is left to the accents. */
export function tonesText(stock: Map<string, number>): string {
  const by = new Map<Tone, Array<[string, number]>>();
  for (const [item, n] of stock) {
    const tone = toneOf(item);
    if (!tone || blocksOf(item, n) < A_MATERIAL) continue;
    by.set(tone, [...(by.get(tone) ?? []), [item, n]]);
  }
  if (by.size === 0) return "";
  const lines = [...by].map(([tone, items]) => `- ${tone}: ${items.sort((a, b) => blocksOf(b[0], b[1]) - blocksOf(a[0], a[1])).map(([item, n]) => said(item, n)).join(", ")}`);
  const few = by.size < 3 ? ` The stock has only ${by.size} tone${by.size === 1 ? "" : "s"}: take what's missing from what can be gathered near by, or make the roof the tone the walls use least.` : "";
  return `The stock by tone, as it looks from afar (everything in one line is one tone, whatever the block):\n${lines.join("\n")}\nIts structure, its fill and its roof come from three different lines.${few}`;
}

/** Which materials of the stock could pay for a roof over walls `side` wide (stairs take 6 blocks for 4), in words. */
export function roofsText(stock: Map<string, number>, side: number): string {
  const need = side * side;
  const can: string[] = [];
  const cannot: string[] = [];
  for (const [item, n] of [...stock].sort((a, b) => blocksOf(b[0], b[1]) - blocksOf(a[0], a[1]))) {
    if (!toneOf(item) || /^sand$|red_sand|_wool$|dirt|gravel/.test(item)) continue;
    const stairs = Math.floor((blocksOf(item, n) * 4) / 6);
    const name = item.replace(/_log$/, "").replace(/_ingot$|^raw_/, "");
    if (stairs >= need) can.push(`${name} (${stairs} stairs' worth)`);
    else if (stairs >= 8) cannot.push(`${name} (${stairs})`);
  }
  if (can.length === 0 && cannot.length === 0) return "";
  return `A roof over walls ${side} wide takes about ${need} stairs or slabs. The stock can pay for one of: ${can.join(", ") || "none of its materials alone"}.${cannot.length > 0 ? ` Too little for a whole roof, enough for a rim, a cap or an accent: ${cannot.join(", ")}.` : ""}`;
}
