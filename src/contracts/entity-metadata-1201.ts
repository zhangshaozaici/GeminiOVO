/**
 * Pure ESM MC 1.20.1 (protocol 763) entity metadata index table and typed readers.
 * Verified against minecraft-data('1.20.1'). Zero external or workspace dependencies;
 * NOT imported by item-catalog.ts so runner preload budgets remain untouched.
 */

function freezeSet(values: Iterable<string>): ReadonlySet<string> {
  const readOnly = (): never => {
    throw new TypeError('Entity metadata catalog set is read-only.');
  };
  return Object.freeze(
    Object.defineProperties(new Set(values), {
      add: { value: readOnly },
      delete: { value: readOnly },
      clear: { value: readOnly },
    }),
  );
}

function cleanEntityName(entity: EntityMetadataLike | null | undefined): string {
  const raw = entity?.name ?? entity?.kind;
  return typeof raw === 'string' ? raw.trim().replace(/^minecraft:/, '') : '';
}

export type EntityMetadataRecord = readonly unknown[] | Readonly<Record<number, unknown>>;

export interface EntityMetadataLike {
  name?: unknown;
  kind?: unknown;
  isBaby?: unknown;
  tamed?: unknown;
  saddled?: unknown;
  owner?: unknown;
  ownerUUID?: unknown;
  ownerUuid?: unknown;
  customName?: unknown;
  health?: unknown;
  pierceLevel?: unknown;
  radius?: unknown;
  villagerData?: unknown;
  ghastCharging?: unknown;
  metadata?: EntityMetadataRecord | null;
}

export type EntityMetadataSchemaLookup =
  | readonly string[]
  | Readonly<{ entitiesByName?: Readonly<Record<string, { metadataKeys?: readonly string[] } | undefined>> }>
  | Readonly<Record<string, { metadataKeys?: readonly string[] } | undefined>>
  | null
  | undefined;

export const ENTITY_METADATA_1201 = Object.freeze({
  entity: Object.freeze({
    shared_flags: 0,
    air_supply: 1,
    custom_name: 2,
    custom_name_visible: 3,
    silent: 4,
    no_gravity: 5,
    pose: 6,
    ticks_frozen: 7,
  }),
  living: Object.freeze({
    living_entity_flags: 8,
    health: 9,
    effect_color: 10,
    effect_ambience: 11,
    arrow_count: 12,
    stinger_count: 13,
    sleeping_pos: 14,
  }),
  mob: Object.freeze({
    mob_flags: 15,
  }),
  player: Object.freeze({
    player_absorption: 15,
    score: 16,
    player_mode_customisation: 17,
    player_main_hand: 18,
    shoulder_left: 19,
    shoulder_right: 20,
  }),
  item: Object.freeze({
    item: 8,
  }),
  area_effect_cloud: Object.freeze({
    radius: 8,
    color: 9,
    waiting: 10,
    particle: 11,
  }),
  arrow: Object.freeze({
    flags: 8,
    pierce_level: 9,
    effect_color: 10,
  }),
  spectral_arrow: Object.freeze({
    flags: 8,
    pierce_level: 9,
  }),
  ageable: Object.freeze({
    baby: 16,
  }),
  piglin: Object.freeze({
    immune_to_zombification: 16,
    baby: 17,
    is_charging_crossbow: 18,
    is_dancing: 19,
  }),
  pig: Object.freeze({
    baby: 16,
    saddle: 17,
    boost_time: 18,
  }),
  strider: Object.freeze({
    baby: 16,
    boost_time: 17,
    suffocating: 18,
    saddle: 19,
  }),
  wolf: Object.freeze({
    baby: 16,
    flags: 17,
    owneruuid: 18,
    interested: 19,
    collar_color: 20,
    remaining_anger_time: 21,
  }),
  cat: Object.freeze({
    baby: 16,
    flags: 17,
    owneruuid: 18,
    variant: 19,
    is_lying: 20,
    relax_state_one: 21,
    collar_color: 22,
  }),
  parrot: Object.freeze({
    baby: 16,
    flags: 17,
    owneruuid: 18,
    variant: 19,
  }),
  horse: Object.freeze({
    baby: 16,
    flags: 17,
    type_variant: 18,
  }),
  donkey: Object.freeze({
    baby: 16,
    flags: 17,
    chest: 18,
  }),
  mule: Object.freeze({
    baby: 16,
    flags: 17,
    chest: 18,
  }),
  llama: Object.freeze({
    baby: 16,
    flags: 17,
    chest: 18,
    strength: 19,
    swag: 20,
    variant: 21,
  }),
  trader_llama: Object.freeze({
    baby: 16,
    flags: 17,
    chest: 18,
    strength: 19,
    swag: 20,
    variant: 21,
  }),
  camel: Object.freeze({
    baby: 16,
    flags: 17,
    dash: 18,
    last_pose_change_tick: 19,
  }),
  skeleton_horse: Object.freeze({
    baby: 16,
    flags: 17,
  }),
  zombie_horse: Object.freeze({
    baby: 16,
    flags: 17,
  }),
  bee: Object.freeze({
    baby: 16,
    flags: 17,
    remaining_anger_time: 18,
  }),
  ghast: Object.freeze({
    is_charging: 16,
  }),
  villager: Object.freeze({
    baby: 16,
    unhappy_counter: 17,
    villager_data: 18,
  }),
  creeper: Object.freeze({
    swell_dir: 16,
    is_powered: 17,
    is_ignited: 18,
  }),
  enderman: Object.freeze({
    carry_state: 16,
    creepy: 17,
    stared_at: 18,
  }),
  pillager: Object.freeze({
    is_celebrating: 16,
    is_charging_crossbow: 17,
  }),
  witch: Object.freeze({
    is_celebrating: 16,
    using_item: 17,
  }),
  slime: Object.freeze({
    size: 16,
  }),
  magma_cube: Object.freeze({
    size: 16,
  }),
  fox: Object.freeze({
    baby: 16,
    type: 17,
    flags: 18,
    trusted_0: 19,
    trusted_1: 20,
  }),
});

export const ENTITY_META_FLAGS_1201 = Object.freeze({
  LIVING_USING_ITEM: 0x01,
  MOB_AGGRESSIVE: 0x04,
  TAMEABLE_TAMED: 0x04,
  MOUNT_TAMED: 0x02,
  MOUNT_SADDLED: 0x04,
});

/**
 * All 37 MC 1.20.1 ageable/zombie mobs whose `baby` metadata flag lives at index 16.
 * (`piglin` is the lone exception: its `baby` flag lives at index 17 after `immune_to_zombification`.)
 */
export const AGEABLE_BABY_META_16_MOBS: ReadonlySet<string> = freezeSet([
  'axolotl', 'bee', 'camel', 'cat', 'chicken', 'cow', 'donkey', 'drowned', 'fox', 'frog',
  'goat', 'hoglin', 'horse', 'husk', 'llama', 'mooshroom', 'mule', 'ocelot', 'panda', 'parrot',
  'pig', 'polar_bear', 'rabbit', 'sheep', 'skeleton_horse', 'sniffer', 'strider', 'trader_llama',
  'turtle', 'villager', 'wandering_trader', 'wolf', 'zoglin', 'zombie', 'zombie_horse',
  'zombie_villager', 'zombified_piglin',
]);

export const TAMEABLE_COMPANION_MOBS: ReadonlySet<string> = freezeSet([
  'wolf',
  'cat',
  'parrot',
]);

export const TAMEABLE_MOUNT_MOBS: ReadonlySet<string> = freezeSet([
  'horse',
  'donkey',
  'mule',
  'llama',
  'trader_llama',
  'camel',
]);

export const TAMEABLE_ENTITY_NAMES: ReadonlySet<string> = freezeSet([
  ...TAMEABLE_COMPANION_MOBS,
  ...TAMEABLE_MOUNT_MOBS,
  'fox',
  'allay',
]);

/**
 * Safely reads raw entity metadata at a protocol 763 (MC 1.20.1) index.
 */
export function readEntityMetadata1201(entity: EntityMetadataLike | null | undefined, index: number): unknown {
  if (!entity || typeof entity !== 'object' || !Number.isInteger(index) || index < 0) return undefined;
  const meta = entity.metadata;
  if (!meta || typeof meta !== 'object') return undefined;
  return (meta as Record<number, unknown>)[index];
}

/**
 * Reads an entity metadata field by minecraft-data `metadataKeys` name when `data` is supplied,
 * falling back to the verified MC 1.20.1 `fallbackIndex`.
 */
export function readEntityMetadataByKey(
  entity: EntityMetadataLike | null | undefined,
  keyName: string,
  fallbackIndex: number,
  data?: EntityMetadataSchemaLookup,
): unknown {
  if (!entity || typeof entity !== 'object') return undefined;
  let keys: readonly string[] | undefined;
  if (Array.isArray(data)) {
    keys = data;
  } else if (data && typeof data === 'object') {
    const name = cleanEntityName(entity);
    const rawEntitiesByName = 'entitiesByName' in data ? data.entitiesByName : undefined;
    const lookup: Readonly<Record<string, { metadataKeys?: readonly string[] } | undefined>> =
      rawEntitiesByName && typeof rawEntitiesByName === 'object'
        ? (rawEntitiesByName as Readonly<Record<string, { metadataKeys?: readonly string[] } | undefined>>)
        : (data as Readonly<Record<string, { metadataKeys?: readonly string[] } | undefined>>);
    keys = name && Object.hasOwn(lookup, name) ? lookup[name]?.metadataKeys : undefined;
  }
  const namedIndex = keys ? keys.indexOf(keyName) : -1;
  return readEntityMetadata1201(entity, namedIndex < 0 ? fallbackIndex : namedIndex);
}

export function isEntityBaby(entity: EntityMetadataLike | null | undefined): boolean {
  if (!entity || typeof entity !== 'object') return false;
  if (entity.isBaby === true) return true;
  const name = cleanEntityName(entity);
  if (name === 'piglin') {
    return readEntityMetadata1201(entity, ENTITY_METADATA_1201.piglin.baby) === true;
  }
  if (AGEABLE_BABY_META_16_MOBS.has(name)) {
    return readEntityMetadata1201(entity, ENTITY_METADATA_1201.ageable.baby) === true;
  }
  return false;
}

/**
 * Returns `true`/`false` when saddle state is known from entity fields or MC 1.20.1 metadata,
 * or `null` when metadata is absent.
 */
export function getEntitySaddleState(entity: EntityMetadataLike | null | undefined): boolean | null {
  if (!entity || typeof entity !== 'object') return null;
  if (typeof entity.saddled === 'boolean') return entity.saddled;
  const name = cleanEntityName(entity);
  if (name === 'pig') {
    const raw = readEntityMetadata1201(entity, ENTITY_METADATA_1201.pig.saddle);
    if (raw === undefined || raw === null) return null;
    return raw === true || raw === 1;
  }
  if (name === 'strider') {
    const raw = readEntityMetadata1201(entity, ENTITY_METADATA_1201.strider.saddle);
    if (raw === undefined || raw === null) return null;
    return raw === true || raw === 1;
  }
  if (TAMEABLE_MOUNT_MOBS.has(name)) {
    const flags = readEntityMetadata1201(entity, ENTITY_METADATA_1201.horse.flags);
    if (typeof flags !== 'number') return null;
    return (flags & ENTITY_META_FLAGS_1201.MOUNT_SADDLED) !== 0;
  }
  return null;
}

export function isEntitySaddled(entity: EntityMetadataLike | null | undefined): boolean {
  return getEntitySaddleState(entity) === true;
}

export function getEntityOwnerUuid(entity: EntityMetadataLike | null | undefined): string | null {
  if (!entity || typeof entity !== 'object') return null;
  const direct = entity.ownerUUID ?? entity.ownerUuid ?? entity.owner;
  if (typeof direct === 'string' && direct.length > 0) return direct;
  const name = cleanEntityName(entity);
  if (!TAMEABLE_COMPANION_MOBS.has(name) && !TAMEABLE_MOUNT_MOBS.has(name)) return null;
  const raw = readEntityMetadata1201(entity, ENTITY_METADATA_1201.wolf.owneruuid);
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

export function isEntityTamed(entity: EntityMetadataLike | null | undefined): boolean {
  if (!entity || typeof entity !== 'object') return false;
  if (entity.tamed === true || entity.owner != null || entity.ownerUUID != null || entity.ownerUuid != null) {
    return true;
  }
  const name = cleanEntityName(entity);
  if (!TAMEABLE_ENTITY_NAMES.has(name)) return false;
  if (TAMEABLE_COMPANION_MOBS.has(name)) {
    const flags = readEntityMetadata1201(entity, ENTITY_METADATA_1201.wolf.flags);
    if (typeof flags === 'number' && (flags & ENTITY_META_FLAGS_1201.TAMEABLE_TAMED) !== 0) return true;
    return getEntityOwnerUuid(entity) !== null;
  }
  if (TAMEABLE_MOUNT_MOBS.has(name)) {
    const flags = readEntityMetadata1201(entity, ENTITY_METADATA_1201.horse.flags);
    if (typeof flags === 'number' && (flags & ENTITY_META_FLAGS_1201.MOUNT_TAMED) !== 0) return true;
    return getEntityOwnerUuid(entity) !== null;
  }
  return false;
}

export function hasEntityCustomName(entity: EntityMetadataLike | null | undefined): boolean {
  if (!entity || typeof entity !== 'object') return false;
  if (typeof entity.customName === 'string' && entity.customName.trim().length > 0) return true;
  const meta2 = readEntityMetadata1201(entity, ENTITY_METADATA_1201.entity.custom_name);
  if (typeof meta2 === 'string' && meta2.trim().length > 0) return true;
  if (meta2 && typeof meta2 === 'object') {
    const rec = meta2 as Record<string, unknown>;
    if (rec.text || rec.translate || rec.value) return true;
  }
  return false;
}

export function getEntityHealth(entity: EntityMetadataLike | null | undefined): number | null {
  if (!entity || typeof entity !== 'object') return null;
  if (typeof entity.health === 'number' && Number.isFinite(entity.health)) return entity.health;
  const metaHp = readEntityMetadata1201(entity, ENTITY_METADATA_1201.living.health);
  return typeof metaHp === 'number' && Number.isFinite(metaHp) ? metaHp : null;
}

export function getEntityMobFlags(
  entity: EntityMetadataLike | null | undefined,
  data?: EntityMetadataSchemaLookup,
): number {
  const raw = data !== undefined
    ? readEntityMetadataByKey(entity, 'mob_flags', ENTITY_METADATA_1201.mob.mob_flags, data)
    : readEntityMetadata1201(entity, ENTITY_METADATA_1201.mob.mob_flags);
  return typeof raw === 'number' ? raw : 0;
}

export function isEntityMobAggressiveFlag(
  entity: EntityMetadataLike | null | undefined,
  data?: EntityMetadataSchemaLookup,
): boolean {
  return (getEntityMobFlags(entity, data) & ENTITY_META_FLAGS_1201.MOB_AGGRESSIVE) !== 0;
}

export function isGhastCharging(
  entity: EntityMetadataLike | null | undefined,
  data?: EntityMetadataSchemaLookup,
): boolean {
  if (!entity || typeof entity !== 'object') return false;
  if (entity.ghastCharging === true) return true;
  if (cleanEntityName(entity) !== 'ghast') return false;
  if (data !== undefined) {
    return readEntityMetadataByKey(entity, 'is_charging', ENTITY_METADATA_1201.ghast.is_charging, data) === true;
  }
  return readEntityMetadata1201(entity, ENTITY_METADATA_1201.ghast.is_charging) === true;
}

export function getWolfAngerTime(entity: EntityMetadataLike | null | undefined): number {
  if (!entity || typeof entity !== 'object' || cleanEntityName(entity) !== 'wolf') return 0;
  const raw = Number(readEntityMetadata1201(entity, ENTITY_METADATA_1201.wolf.remaining_anger_time) ?? 0);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

export function getBeeAngerTime(entity: EntityMetadataLike | null | undefined): number {
  if (!entity || typeof entity !== 'object' || cleanEntityName(entity) !== 'bee') return 0;
  const raw = Number(readEntityMetadata1201(entity, ENTITY_METADATA_1201.bee.remaining_anger_time) ?? 0);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

export function getArrowPierceLevel(entity: EntityMetadataLike | null | undefined): number {
  if (!entity || typeof entity !== 'object') return 0;
  const name = cleanEntityName(entity);
  if (name !== 'arrow' && name !== 'spectral_arrow') return 0;
  const raw = Number(entity.pierceLevel ?? readEntityMetadata1201(entity, ENTITY_METADATA_1201.arrow.pierce_level) ?? 0);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

export function getVillagerData(entity: EntityMetadataLike | null | undefined): Record<string, unknown> | null {
  if (!entity || typeof entity !== 'object' || cleanEntityName(entity) !== 'villager') return null;
  const raw = entity.villagerData ?? readEntityMetadata1201(entity, ENTITY_METADATA_1201.villager.villager_data);
  return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
}

export function getAreaEffectCloudRadius(entity: EntityMetadataLike | null | undefined, fallback = 3.0): number {
  if (!entity || typeof entity !== 'object') return fallback;
  if (typeof entity.radius === 'number' && Number.isFinite(entity.radius)) return entity.radius;
  const raw = readEntityMetadata1201(entity, ENTITY_METADATA_1201.area_effect_cloud.radius);
  return typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0.5, raw) : fallback;
}
