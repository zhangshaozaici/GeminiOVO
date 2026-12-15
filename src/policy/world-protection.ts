import { ContractError, ERROR_CODES } from '../contracts/index.js';

export type ProtectedUseActionKind =
  | 'door'
  | 'facility'
  | 'mechanism'
  | 'container'
  | 'write'
  | 'generic';

export interface IntPoint3 {
  x: number;
  y: number;
  z: number;
}

export interface WorldProtectionZone {
  id: string;
  worldKey: string;
  dimension: string;
  label: string;
  min: IntPoint3;
  max: IntPoint3;
  center?: IntPoint3 | null;
  confirmedBy?: string | null;
  confirmedAt?: number;
}

export interface WorldProtectionZoneInput {
  id?: unknown;
  worldKey?: unknown;
  dimension?: unknown;
  label?: unknown;
  min?: unknown;
  max?: unknown;
  center?: unknown;
  confirmedBy?: unknown;
  confirmedAt?: unknown;
}

const MECHANISM_BLOCKS = Object.freeze(new Set([
  'lever',
  'repeater',
  'comparator',
  'daylight_detector',
  'note_block',
  'jukebox',
  'bell',
  'lectern',
  'respawn_anchor',
  'tnt',
  'flower_pot',
  'decorated_pot',
  'chiseled_bookshelf',
  'dragon_egg',
  'cake',
  'campfire',
  'soul_campfire',
  'composter',
  'cauldron',
  'water_cauldron',
  'lava_cauldron',
  'powder_snow_cauldron',
  'candle',
  'candle_cake',
]));

const CONTAINER_BLOCKS = Object.freeze(new Set([
  'chest',
  'trapped_chest',
  'barrel',
  'ender_chest',
  'shulker_box',
  'hopper',
  'dropper',
  'dispenser',
  'furnace',
  'blast_furnace',
  'smoker',
  'brewing_stand',
  'crafting_table',
  'enchanting_table',
  'anvil',
  'chipped_anvil',
  'damaged_anvil',
  'grindstone',
  'smithing_table',
  'stonecutter',
  'loom',
  'cartography_table',
  'beacon',
]));

function isIntPoint3(pos: unknown): pos is IntPoint3 {
  if (!pos || typeof pos !== 'object') return false;
  const p = pos as Record<string, unknown>;
  return Number.isSafeInteger(p.x) && Number.isSafeInteger(p.y) && Number.isSafeInteger(p.z);
}

export function normalizeWorldProtectionZone(raw: WorldProtectionZoneInput = {}): WorldProtectionZone {
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : '';
  const worldKey = typeof raw.worldKey === 'string' && raw.worldKey.trim() ? raw.worldKey.trim() : '';
  const dimension = typeof raw.dimension === 'string' && raw.dimension.trim() ? raw.dimension.trim() : '';
  if (!id || !worldKey || !dimension || !isIntPoint3(raw.min) || !isIntPoint3(raw.max)) {
    throw new ContractError(
      ERROR_CODES.BAD_ARGUMENT,
      'WorldProtectionZone requires id, worldKey, dimension, and integer min/max.',
    );
  }
  const min = {
    x: Math.min(raw.min.x, raw.max.x),
    y: Math.min(raw.min.y, raw.max.y),
    z: Math.min(raw.min.z, raw.max.z),
  };
  const max = {
    x: Math.max(raw.min.x, raw.max.x),
    y: Math.max(raw.min.y, raw.max.y),
    z: Math.max(raw.min.z, raw.max.z),
  };
  const center = isIntPoint3(raw.center) ? { x: raw.center.x, y: raw.center.y, z: raw.center.z } : null;
  const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : id;
  const confirmedBy = typeof raw.confirmedBy === 'string' && raw.confirmedBy.trim() ? raw.confirmedBy.trim() : null;
  const confirmedAt = typeof raw.confirmedAt === 'number' && Number.isFinite(raw.confirmedAt) ? raw.confirmedAt : undefined;
  return {
    id,
    worldKey,
    dimension,
    label,
    min,
    max,
    ...(center ? { center } : {}),
    ...(confirmedBy ? { confirmedBy } : {}),
    ...(confirmedAt !== undefined ? { confirmedAt } : {}),
  };
}

export function worldZoneContains(
  zone: WorldProtectionZone,
  worldKey: string | null | undefined,
  dimension: unknown,
  pos: IntPoint3,
): boolean {
  if (!worldKey || zone.worldKey !== worldKey || zone.dimension !== dimension) return false;
  return (
    pos.x >= zone.min.x && pos.x <= zone.max.x &&
    pos.y >= zone.min.y && pos.y <= zone.max.y &&
    pos.z >= zone.min.z && pos.z <= zone.max.z
  );
}

export function isWoodenPassageBlock(blockName: unknown): boolean {
  if (typeof blockName !== 'string' || !blockName) return false;
  const clean = blockName.replace(/^minecraft:/, '');
  if (clean === 'iron_door' || clean === 'iron_trapdoor') return false;
  return clean.endsWith('_door') || clean.endsWith('_trapdoor') || clean.endsWith('_fence_gate');
}

export function classifyProtectedBlockUseKind(
  blockName: unknown,
  { isWriteIntent = false, isWindowOpen = false }: { isWriteIntent?: boolean; isWindowOpen?: boolean } = {},
): ProtectedUseActionKind {
  if (isWriteIntent) return 'write';
  const clean = typeof blockName === 'string' ? blockName.replace(/^minecraft:/, '') : '';
  if (!clean) return isWindowOpen ? 'container' : 'generic';
  if (isWoodenPassageBlock(clean)) return 'door';
  if (
    MECHANISM_BLOCKS.has(clean) ||
    clean.endsWith('_button') ||
    clean.endsWith('_candle') ||
    clean.endsWith('_candle_cake') ||
    clean.startsWith('potted_')
  ) {
    return 'mechanism';
  }
  if (isWindowOpen || CONTAINER_BLOCKS.has(clean) || clean.endsWith('_shulker_box')) {
    return 'container';
  }
  return 'generic';
}
