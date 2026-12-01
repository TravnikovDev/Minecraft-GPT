// Path: src/core/growth.ts
// The bigger plants that grow in one biome or another, besides its trees.
// They stand in the way of a walk and of a building, and mobs hide among
// them: cleared round its home like the trees, and off the ground it builds
// on. (Pumpkins and melons are food: they're harvested.)

/** Stands up from the ground and fills its place. */
export const GROWTH = /^(bamboo|bamboo_sapling|cactus|sugar_cane|(brown|red)_mushroom_block|mushroom_stem|(flowering_)?azalea|(big|small)_dripleaf|big_dripleaf_stem|sweet_berry_bush|pitcher_plant)$/;

/** Hangs down or climbs: only what's low is in the way. */
export const VINES = /^(vine|weeping_vines(_plant)?|twisting_vines(_plant)?|cave_vines(_plant)?)$/;

// What comes down with the block under it
const STALK = /^(bamboo|cactus|sugar_cane|big_dripleaf_stem)$/;

/** True for a block that falls by itself once the one under it (`under`) goes. Pure. */
export const comesDown = (name: string, under: string): boolean => STALK.test(name) && (under === name || (name === "bamboo" && under === "bamboo_sapling"));

/** What's left of it to take after its lowest block is left to grow again: only these do. */
export const GROWS_BACK = /^(bamboo|cactus|sugar_cane)$/;
