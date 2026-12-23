// Silk Touch keeps the ore block. Both stone variants give one item in a furnace.
// These are alternative inputs, separate from the material the planner goes mining for.
const overworld = {
  diamond: "diamond", emerald: "emerald", gold: "gold_ingot", iron: "iron_ingot",
  copper: "copper_ingot", redstone: "redstone", lapis: "lapis_lazuli", coal: "coal",
};

export const oreProducts = new Map<string, string>();
for (const [ore, product] of Object.entries(overworld)) {
  oreProducts.set(ore + "_ore", product);
  oreProducts.set("deepslate_" + ore + "_ore", product);
}
oreProducts.set("nether_gold_ore", "gold_ingot");
oreProducts.set("nether_quartz_ore", "quartz");

/** The ore batches a blast furnace accepts. */
export function isBlastInput(input: string): boolean {
  return oreProducts.has(input) || input === "raw_iron" || input === "raw_gold" || input === "raw_copper" || input === "ancient_debris";
}
