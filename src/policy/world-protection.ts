import { ContractError, ERROR_CODES } from '../contracts/index.js';

export type ProtectedUseActionKind =
  | 'door'
  | 'facility'
  | 'mechanism'
  | 'container'
  | 'write'
  | 'self_item'
  | 'generic';

export type PublicFacilityPurpose =
  | 'storage'
  | 'dropoff'
  | 'furnace'
  | 'smelt'
  | 'craft'
  | 'crafting_table'
  | 'brewing'
  | 'anvil'
  | 'enchant'
  | 'station';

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

export interface PublicFacilityRule {
  id: string;
  worldKey: string;
  dimension: string;
  label: string;
  pos: IntPoint3;
  partnerPos?: IntPoint3 | null;
  purpose: PublicFacilityPurpose;
  blockName?: string | null;
  zoneId?: string | null;
  confirmedBy?: string | null;
  confirmedAt?: number;
}

export interface PublicFacilityRuleInput {
  id?: unknown;
  worldKey?: unknown;
  dimension?: unknown;
  label?: unknown;
  pos?: unknown;
  partnerPos?: unknown;
  purpose?: unknown;
  blockName?: unknown;
  zoneId?: unknown;
  confirmedBy?: unknown;
  confirmedAt?: unknown;
}

export interface PrivateChestRule {
  id: string;
  worldKey: string;
  dimension: string;
  label: string;
  pos: IntPoint3;
  partnerPos?: IntPoint3 | null;
  confirmedBy?: string | null;
  confirmedAt?: number;
}

export interface PrivateChestRuleInput {
  id?: unknown;
  worldKey?: unknown;
  dimension?: unknown;
  label?: unknown;
  pos?: unknown;
  partnerPos?: unknown;
  confirmedBy?: unknown;
  confirmedAt?: unknown;
}

const VALID_FACILITY_PURPOSES = Object.freeze(new Set<PublicFacilityPurpose>([
  'storage',
  'dropoff',
  'furnace',
  'smelt',
  'craft',
  'crafting_table',
  'brewing',
  'anvil',
  'enchant',
  'station',
]));

const STORAGE_FACILITY_BLOCKS = Object.freeze(new Set([
  'chest',
  'trapped_chest',
  'barrel',
  'ender_chest',
  'shulker_box',
]));

const FURNACE_FACILITY_BLOCKS = Object.freeze(new Set([
  'furnace',
  'blast_furnace',
  'smoker',
]));

const ANVIL_FACILITY_BLOCKS = Object.freeze(new Set([
  'anvil',
  'chipped_anvil',
  'damaged_anvil',
]));

const STATION_FACILITY_BLOCKS = Object.freeze(new Set([
  'crafting_table',
  'furnace',
  'blast_furnace',
  'smoker',
  'brewing_stand',
  'anvil',
  'chipped_anvil',
  'damaged_anvil',
  'grindstone',
  'smithing_table',
  'stonecutter',
  'loom',
  'cartography_table',
  'enchanting_table',
]));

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

export function sameIntPoint3(a: IntPoint3 | null | undefined, b: IntPoint3 | null | undefined): boolean {
  return Boolean(a && b && a.x === b.x && a.y === b.y && a.z === b.z);
}

function cleanBlockName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().replace(/^minecraft:/, '').toLowerCase();
  return clean || null;
}

export function normalizePublicFacilityPurpose(raw: unknown): PublicFacilityPurpose | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toLowerCase();
  if (clean === 'chest' || clean === 'public_chest' || clean === 'drop_off' || clean === 'supply' || clean === 'restock') {
    return 'storage';
  }
  if (clean === 'smelting' || clean === 'blast_furnace' || clean === 'smoker') {
    return 'furnace';
  }
  if (clean === 'crafting' || clean === 'table') {
    return 'craft';
  }
  if (VALID_FACILITY_PURPOSES.has(clean as PublicFacilityPurpose)) {
    return clean as PublicFacilityPurpose;
  }
  return null;
}

export function normalizePublicFacilityRule(raw: PublicFacilityRuleInput = {}): PublicFacilityRule {
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : '';
  const worldKey = typeof raw.worldKey === 'string' && raw.worldKey.trim() ? raw.worldKey.trim() : '';
  const dimension = typeof raw.dimension === 'string' && raw.dimension.trim() ? raw.dimension.trim() : '';
  const purpose = normalizePublicFacilityPurpose(raw.purpose);
  if (!id || !worldKey || !dimension || !purpose || !isIntPoint3(raw.pos)) {
    throw new ContractError(
      ERROR_CODES.BAD_ARGUMENT,
      'PublicFacilityRule requires id, worldKey, dimension, valid purpose, and integer pos.',
    );
  }
  const pos: IntPoint3 = { x: raw.pos.x, y: raw.pos.y, z: raw.pos.z };
  const partnerPos = isIntPoint3(raw.partnerPos) && !sameIntPoint3(raw.partnerPos, pos)
    ? { x: raw.partnerPos.x, y: raw.partnerPos.y, z: raw.partnerPos.z }
    : null;
  const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : id;
  const blockName = cleanBlockName(raw.blockName);
  const zoneId = typeof raw.zoneId === 'string' && raw.zoneId.trim() ? raw.zoneId.trim() : null;
  const confirmedBy = typeof raw.confirmedBy === 'string' && raw.confirmedBy.trim() ? raw.confirmedBy.trim() : null;
  const confirmedAt = typeof raw.confirmedAt === 'number' && Number.isFinite(raw.confirmedAt) ? raw.confirmedAt : undefined;
  return {
    id,
    worldKey,
    dimension,
    label,
    pos,
    ...(partnerPos ? { partnerPos } : {}),
    purpose,
    ...(blockName ? { blockName } : {}),
    ...(zoneId ? { zoneId } : {}),
    ...(confirmedBy ? { confirmedBy } : {}),
    ...(confirmedAt !== undefined ? { confirmedAt } : {}),
  };
}

export function normalizePrivateChestRule(raw: PrivateChestRuleInput = {}): PrivateChestRule {
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : '';
  const worldKey = typeof raw.worldKey === 'string' && raw.worldKey.trim() ? raw.worldKey.trim() : '';
  const dimension = typeof raw.dimension === 'string' && raw.dimension.trim() ? raw.dimension.trim() : '';
  if (!id || !worldKey || !dimension || !isIntPoint3(raw.pos)) {
    throw new ContractError(
      ERROR_CODES.BAD_ARGUMENT,
      'PrivateChestRule requires id, worldKey, dimension, and integer pos.',
    );
  }
  const pos: IntPoint3 = { x: raw.pos.x, y: raw.pos.y, z: raw.pos.z };
  const partnerPos = isIntPoint3(raw.partnerPos) && !sameIntPoint3(raw.partnerPos, pos)
    ? { x: raw.partnerPos.x, y: raw.partnerPos.y, z: raw.partnerPos.z }
    : null;
  const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : id;
  const confirmedBy = typeof raw.confirmedBy === 'string' && raw.confirmedBy.trim() ? raw.confirmedBy.trim() : null;
  const confirmedAt = typeof raw.confirmedAt === 'number' && Number.isFinite(raw.confirmedAt) ? raw.confirmedAt : undefined;
  return {
    id,
    worldKey,
    dimension,
    label,
    pos,
    ...(partnerPos ? { partnerPos } : {}),
    ...(confirmedBy ? { confirmedBy } : {}),
    ...(confirmedAt !== undefined ? { confirmedAt } : {}),
  };
}

export function ruleMatchesPositions(
  rule: { worldKey: string; dimension: string; pos: IntPoint3; partnerPos?: IntPoint3 | null },
  worldKey: string | null | undefined,
  dimension: unknown,
  pos: IntPoint3,
  partnerPos?: IntPoint3 | null,
): boolean {
  if (!worldKey || rule.worldKey !== worldKey || rule.dimension !== dimension) return false;
  if (sameIntPoint3(rule.pos, pos) || sameIntPoint3(rule.partnerPos, pos)) return true;
  if (partnerPos && (sameIntPoint3(rule.pos, partnerPos) || sameIntPoint3(rule.partnerPos, partnerPos))) return true;
  return false;
}

function purposeGroup(purpose: PublicFacilityPurpose): string {
  if (purpose === 'storage' || purpose === 'dropoff') return 'storage';
  if (purpose === 'furnace' || purpose === 'smelt') return 'furnace';
  if (purpose === 'craft' || purpose === 'crafting_table') return 'craft';
  return purpose;
}

function blockMatchesPurpose(block: string, purpose: PublicFacilityPurpose): boolean {
  if (purpose === 'storage' || purpose === 'dropoff') {
    return STORAGE_FACILITY_BLOCKS.has(block) || block.endsWith('_shulker_box');
  }
  if (purpose === 'furnace' || purpose === 'smelt') return FURNACE_FACILITY_BLOCKS.has(block);
  if (purpose === 'craft' || purpose === 'crafting_table') return block === 'crafting_table';
  if (purpose === 'brewing') return block === 'brewing_stand';
  if (purpose === 'anvil') return ANVIL_FACILITY_BLOCKS.has(block);
  if (purpose === 'enchant') return block === 'enchanting_table';
  if (purpose === 'station') return STATION_FACILITY_BLOCKS.has(block);
  return false;
}

const CHEST_PARTNER_OFFSETS: Readonly<Record<string, Readonly<Record<'left' | 'right', readonly [number, number, number]>>>> = Object.freeze({
  north: { left: [1, 0, 0], right: [-1, 0, 0] },
  south: { left: [-1, 0, 0], right: [1, 0, 0] },
  east: { left: [0, 0, 1], right: [0, 0, -1] },
  west: { left: [0, 0, -1], right: [0, 0, 1] },
});

export function resolveDoubleChestPartnerFromProps(
  blockName: string | null | undefined,
  props: Record<string, unknown> | null | undefined,
  pos: { x: number; y: number; z: number },
): IntPoint3 | null {
  if (blockName !== 'chest' && blockName !== 'trapped_chest') return null;
  if (!props || props.type === 'single') return null;
  const chestType = props.type;
  const facing = props.facing;
  if ((chestType !== 'left' && chestType !== 'right') || typeof facing !== 'string') return null;
  const delta = CHEST_PARTNER_OFFSETS[facing]?.[chestType];
  if (!delta) return null;
  return {
    x: Math.floor(pos.x) + delta[0],
    y: Math.floor(pos.y) + delta[1],
    z: Math.floor(pos.z) + delta[2],
  };
}

export function publicFacilityMatchesUse(
  rule: PublicFacilityRule,
  {
    blockName,
    actionKind,
    purpose,
  }: {
    blockName?: string | null;
    actionKind?: ProtectedUseActionKind;
    purpose?: PublicFacilityPurpose | null;
  } = {},
): boolean {
  if (actionKind === 'write' || actionKind === 'mechanism') return false;
  const cleanBlock = cleanBlockName(blockName);
  const cleanPurpose = purpose ? normalizePublicFacilityPurpose(purpose) : null;
  if (!cleanBlock && !cleanPurpose) return false;
  if (rule.purpose === 'station') {
    if (cleanPurpose && purposeGroup(cleanPurpose) === 'storage') return false;
    if (!cleanBlock) return false;
  } else if (cleanPurpose && purposeGroup(rule.purpose) !== purposeGroup(cleanPurpose)) {
    return false;
  }
  if (cleanBlock) {
    if (classifyProtectedBlockUseKind(cleanBlock) === 'mechanism') return false;
    if (rule.blockName && rule.blockName !== cleanBlock) return false;
    if (!blockMatchesPurpose(cleanBlock, rule.purpose)) return false;
  }
  return true;
}
