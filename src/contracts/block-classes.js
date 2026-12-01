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

export function normalizeBlockName(name) {
  if (typeof name !== 'string' || !name) return '';
  return name.startsWith('minecraft:') ? name.slice(10) : name;
}

export function isAirBlockName(name) {
  return AIR_BLOCKS.has(normalizeBlockName(name));
}

export function isWaterBlockName(name) {
  return WATER_VOLUME_BLOCKS.has(normalizeBlockName(name));
}

export function isLavaBlockName(name) {
  return LAVA_BLOCKS.has(normalizeBlockName(name));
}

export function isFireBlockName(name) {
  return FIRE_BLOCKS.has(normalizeBlockName(name));
}

export function isFluidBlockName(name) {
  return FLUID_VOLUME_BLOCKS.has(normalizeBlockName(name));
}

export function isUnbreakableBlockName(name) {
  return UNBREAKABLE_BLOCKS.has(normalizeBlockName(name));
}

export function isFallingBlockName(name) {
  const n = normalizeBlockName(name);
  return Boolean(n && (FALLING_BLOCKS.has(n) || n.endsWith('_concrete_powder')));
}

export function isWaterloggedState(blockOrProps) {
  if (!blockOrProps || typeof blockOrProps !== 'object') return false;
  const props = blockOrProps.properties ?? blockOrProps.getProperties?.() ?? blockOrProps;
  return props?.waterlogged === true || props?.waterlogged === 'true';
}

export function isWaterBlock(block) {
  if (!block || typeof block !== 'object') return false;
  return isWaterBlockName(block.name) || isWaterloggedState(block);
}
