const set = (list: string): ReadonlySet<string> => Object.freeze(new Set(list.split(' ')));

export const AIR_BLOCKS = set('air cave_air void_air');
export const WATER_VOLUME_BLOCKS = set('water flowing_water bubble_column kelp kelp_plant seagrass tall_seagrass');
export const LAVA_BLOCKS = set('lava flowing_lava');
export const FIRE_BLOCKS = set('fire soul_fire');
export const FLUID_VOLUME_BLOCKS = Object.freeze(new Set([...WATER_VOLUME_BLOCKS, ...LAVA_BLOCKS]));
export const BROKEN_REPLACEMENT_BLOCKS = Object.freeze(new Set([...AIR_BLOCKS, 'water', 'flowing_water', ...LAVA_BLOCKS]));
export const UNBREAKABLE_BLOCKS = set('bedrock barrier end_portal_frame end_portal nether_portal command_block chain_command_block repeating_command_block structure_block jigsaw reinforced_deepslate spawner');
export const FALLING_BLOCKS = set('sand red_sand gravel suspicious_sand suspicious_gravel anvil chipped_anvil damaged_anvil dragon_egg');
export const TWO_TALL_PLANTS: ReadonlySet<string> = set('sunflower lilac rose_bush peony tall_grass large_fern pitcher_plant small_dripleaf');
export const REPLACEABLE_BLOCKS: ReadonlySet<string> = set('grass tall_grass fern large_fern dead_bush snow vine seagrass tall_seagrass glow_lichen hanging_roots crimson_roots warped_roots nether_sprouts dandelion poppy blue_orchid allium azure_bluet red_tulip orange_tulip white_tulip pink_tulip oxeye_daisy cornflower lily_of_the_valley wither_rose torchflower pink_petals sunflower lilac rose_bush peony pitcher_plant brown_mushroom red_mushroom crimson_fungus warped_fungus moss_carpet fire soul_fire');

export function normalizeBlockName(name: unknown): string {
  if (typeof name !== 'string' || !name) return '';
  return name.startsWith('minecraft:') ? name.slice(10) : name;
}

export function isAirBlockName(name: unknown): boolean {
  return AIR_BLOCKS.has(normalizeBlockName(name));
}

export function isWaterBlockName(name: unknown): boolean {
  return WATER_VOLUME_BLOCKS.has(normalizeBlockName(name));
}

export function isLavaBlockName(name: unknown): boolean {
  return LAVA_BLOCKS.has(normalizeBlockName(name));
}

export function isFireBlockName(name: unknown): boolean {
  return FIRE_BLOCKS.has(normalizeBlockName(name));
}

export function isFluidBlockName(name: unknown): boolean {
  return FLUID_VOLUME_BLOCKS.has(normalizeBlockName(name));
}

export function isBrokenReplacementBlockName(name: unknown): boolean {
  return BROKEN_REPLACEMENT_BLOCKS.has(normalizeBlockName(name));
}

export function isUnbreakableBlockName(name: unknown): boolean {
  return UNBREAKABLE_BLOCKS.has(normalizeBlockName(name));
}

export function isFallingBlockName(name: unknown): boolean {
  const n = normalizeBlockName(name);
  return Boolean(n && (FALLING_BLOCKS.has(n) || n.endsWith('_concrete_powder')));
}

export function isTwoTallPlantName(name: unknown): boolean {
  return TWO_TALL_PLANTS.has(normalizeBlockName(name));
}

export function isReplaceableBlockName(name: unknown): boolean {
  return REPLACEABLE_BLOCKS.has(normalizeBlockName(name));
}

interface WaterloggedBlockLike {
  name?: unknown;
  properties?: Record<string, unknown>;
  getProperties?: () => Record<string, unknown> | undefined;
  waterlogged?: unknown;
}

export function isWaterloggedState(blockOrProps: unknown): boolean {
  if (!blockOrProps || typeof blockOrProps !== 'object') return false;
  const candidate = blockOrProps as WaterloggedBlockLike;
  const props = candidate.properties ?? candidate.getProperties?.() ?? (candidate as Record<string, unknown>);
  return props?.waterlogged === true || props?.waterlogged === 'true';
}

export function isWaterBlock(block: unknown): boolean {
  if (!block || typeof block !== 'object') return false;
  return isWaterBlockName((block as WaterloggedBlockLike).name) || isWaterloggedState(block);
}
