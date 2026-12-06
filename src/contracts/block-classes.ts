export const AIR_BLOCKS = Object.freeze(new Set(['air', 'cave_air', 'void_air']));

export const WATER_VOLUME_BLOCKS = Object.freeze(new Set([
  'water',
  'flowing_water',
  'bubble_column',
  'kelp',
  'kelp_plant',
  'seagrass',
  'tall_seagrass',
]));

export const LAVA_BLOCKS = Object.freeze(new Set(['lava', 'flowing_lava']));

export const FIRE_BLOCKS = Object.freeze(new Set(['fire', 'soul_fire']));

export const FLUID_VOLUME_BLOCKS = Object.freeze(new Set([
  ...WATER_VOLUME_BLOCKS,
  ...LAVA_BLOCKS,
]));

export const BROKEN_REPLACEMENT_BLOCKS = Object.freeze(new Set([
  ...AIR_BLOCKS,
  'water',
  'flowing_water',
  ...LAVA_BLOCKS,
]));

export const UNBREAKABLE_BLOCKS = Object.freeze(new Set([
  'bedrock',
  'barrier',
  'end_portal_frame',
  'end_portal',
  'nether_portal',
  'command_block',
  'chain_command_block',
  'repeating_command_block',
  'structure_block',
  'jigsaw',
  'reinforced_deepslate',
  'spawner',
]));

export const FALLING_BLOCKS = Object.freeze(new Set([
  'sand',
  'red_sand',
  'gravel',
  'suspicious_sand',
  'suspicious_gravel',
  'anvil',
  'chipped_anvil',
  'damaged_anvil',
  'dragon_egg',
]));

export const TWO_TALL_PLANTS: ReadonlySet<string> = Object.freeze(new Set([
  'sunflower',
  'lilac',
  'rose_bush',
  'peony',
  'tall_grass',
  'large_fern',
  'pitcher_plant',
  'small_dripleaf',
]));

export function normalizeBlockName(name: any) {
  if (typeof name !== 'string' || !name) return '';
  return name.startsWith('minecraft:') ? name.slice(10) : name;
}

export function isAirBlockName(name: any) {
  return AIR_BLOCKS.has(normalizeBlockName(name));
}

export function isWaterBlockName(name: any) {
  return WATER_VOLUME_BLOCKS.has(normalizeBlockName(name));
}

export function isLavaBlockName(name: any) {
  return LAVA_BLOCKS.has(normalizeBlockName(name));
}

export function isFireBlockName(name: any) {
  return FIRE_BLOCKS.has(normalizeBlockName(name));
}

export function isFluidBlockName(name: any) {
  return FLUID_VOLUME_BLOCKS.has(normalizeBlockName(name));
}

export function isBrokenReplacementBlockName(name: any) {
  return BROKEN_REPLACEMENT_BLOCKS.has(normalizeBlockName(name));
}

export function isUnbreakableBlockName(name: any) {
  return UNBREAKABLE_BLOCKS.has(normalizeBlockName(name));
}

export function isFallingBlockName(name: any) {
  const n = normalizeBlockName(name);
  return Boolean(n && (FALLING_BLOCKS.has(n) || n.endsWith('_concrete_powder')));
}

export function isTwoTallPlantName(name: unknown): boolean {
  return TWO_TALL_PLANTS.has(normalizeBlockName(name));
}

export function isWaterloggedState(blockOrProps: any) {
  if (!blockOrProps || typeof blockOrProps !== 'object') return false;
  const props = blockOrProps.properties ?? blockOrProps.getProperties?.() ?? blockOrProps;
  return props?.waterlogged === true || props?.waterlogged === 'true';
}

export function isWaterBlock(block: any) {
  if (!block || typeof block !== 'object') return false;
  return isWaterBlockName(block.name) || isWaterloggedState(block);
}
