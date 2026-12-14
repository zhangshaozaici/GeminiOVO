import type { EntityMetadataLike, EntityMetadataRecord, Vec3Like } from '../../contracts/index.js';

export type { EntityMetadataLike, Vec3Like };

export type IntVec3 = {
  x: number;
  y: number;
  z: number;
};

export type AABB6 = readonly [number, number, number, number, number, number];
export type ShapeBox = readonly number[];

export type SectionCoordEntry = {
  sx: number;
  sy: number;
  sz: number;
  minDistSq: number;
};

export type EnumerateSectionsOptions = {
  minY?: number;
  maxY?: number;
  centerOffset?: number;
};

export type BlockPropertyValue = string | number | boolean;
export type BlockProperties = Record<string, BlockPropertyValue>;

export interface BlockStateDef {
  name: string;
  type: string;
  num_values: number;
  values?: readonly unknown[];
}

export type HarvestToolsSpec =
  | Readonly<Record<string | number, boolean | undefined>>
  | readonly number[]
  | ReadonlySet<number>;

export interface BlockDefLike {
  id?: number;
  name: string;
  boundingBox?: string;
  transparent?: boolean;
  minStateId?: number;
  maxStateId?: number;
  defaultState?: number;
  states?: readonly BlockStateDef[];
  diggable?: boolean;
  hardness?: number | null;
  material?: string;
  harvestTools?: HarvestToolsSpec;
}

export interface ItemDefLike {
  id?: number;
  name?: string;
  maxDurability?: number;
}

export interface FoodDefLike {
  name?: string;
  foodPoints?: number;
}

export interface EffectDefLike {
  id?: number;
  name?: string;
}

export interface CollisionShapesLike {
  blocks?: Readonly<Record<string, number | readonly number[] | undefined>>;
  shapes?: Readonly<Record<string | number, readonly ShapeBox[] | undefined>>;
}

export interface McDataLike {
  blocksByStateId?: Readonly<Record<number, BlockDefLike | undefined>>;
  blocksByName?: Readonly<Record<string, BlockDefLike | undefined>>;
  items?: Readonly<Record<number, ItemDefLike | undefined>>;
  itemsByName?: Readonly<Record<string, ItemDefLike | undefined>>;
  foodsByName?: Readonly<Record<string, FoodDefLike | undefined>>;
  effects?: Readonly<Record<number, EffectDefLike | undefined>>;
  effectsByName?: Readonly<Record<string, EffectDefLike | undefined>>;
  blockCollisionShapes?: CollisionShapesLike | null;
  materials?: Readonly<Record<string, Readonly<Record<number | string, number | undefined>> | undefined>>;
}

export type RegistryTables = {
  maxStateId: number;
  stateIdToBlockId: Int32Array;
  opaqueByStateId: Uint8Array;
  occludesFaceByStateId: Uint8Array;
  solidFaceMaskByStateId: Uint8Array;
  voxelFlagsByStateId: Uint8Array;
  collisionShapes: CollisionShapesLike | null;
  blockIdToName: Array<string | undefined>;
  blocksByStateId: Readonly<Record<number, BlockDefLike | undefined>>;
  blocksByName: Readonly<Record<string, BlockDefLike | undefined>>;
  airBlockId: number;
  getProps: (stateId: number) => Readonly<BlockProperties>;
};

export interface BitArrayLike {
  get(index: number): number;
}

export interface SectionDataLike {
  value?: number;
  palette?: readonly number[];
  data?: BitArrayLike;
  get?: (index: number) => number;
}

export interface ChunkSectionLike {
  solidBlockCount?: number;
  palette?: readonly number[];
  data?: SectionDataLike;
  get?: (pos: Vec3Like) => number;
}

export interface ChunkColumnLike {
  minY?: number;
  worldHeight?: number;
  sections?: ReadonlyArray<ChunkSectionLike | null | undefined>;
  getBlockStateId: (pos: Vec3Like) => number;
}

export type ColumnLookupHint = {
  cx: number | null;
  cz: number | null;
  col: unknown;
};

export type WorldColumnMapLike =
  | ReadonlyMap<string, unknown>
  | Readonly<Record<string, unknown>>;

export interface WorldLike {
  getLoadedColumn?: (cx: number, cz: number) => unknown;
  getColumn?: (cx: number, cz: number) => unknown;
  getColumns?: () => Iterable<unknown>;
  columns?: WorldColumnMapLike;
  async?: {
    getLoadedColumn?: (cx: number, cz: number) => unknown;
    columns?: WorldColumnMapLike;
  } | null;
}

export interface BlockLike {
  name?: string;
  rawName?: string;
  state?: string;
  type?: number;
  stateId?: number | null;
  boundingBox?: string;
  transparent?: boolean;
  position?: Vec3Like;
  shapes?: ReadonlyArray<ShapeBox>;
  properties?: Readonly<Record<string, unknown>>;
  getProperties?: () => Readonly<Record<string, unknown>>;
}

export type MockCellValue = string | BlockLike | null | undefined;

export interface BotGameLike {
  minY?: number;
  height?: number;
  dimension?: string | null;
}

export interface BotEntityLike {
  id?: number;
  position?: Vec3Like | null;
  yaw?: number;
  pitch?: number;
  eyeHeight?: number;
  width?: number;
  height?: number;
  onGround?: boolean;
  isInWater?: boolean;
  effects?: EntityEffectsInput;
}

export interface BotLike {
  world?: WorldLike | null;
  registry?: McDataLike | null;
  game?: BotGameLike | null;
  entity?: BotEntityLike | null;
  blockAt?: (pos: Vec3Like, extraInfos?: boolean) => BlockLike | null | undefined;
  cells?: Map<string, MockCellValue>;
}

export interface SectionIndexEntry {
  kind: 'single' | 'indexed';
  stateId?: number;
  blockId?: number;
  byBlockId?: Map<number, Uint16Array | number[]>;
  stateIds?: Uint16Array | Int32Array;
  posInBucket?: Int16Array | null;
  sectionRef?: ChunkSectionLike;
  tables?: RegistryTables;
  colKey?: string;
}

export type DirtyRingEntry = {
  rev: number;
  idx: number;
};

export type DirtyRing = {
  baseRev: number;
  entries: DirtyRingEntry[];
};

export type DirtyRangeResult =
  | { ok: false }
  | { ok: true; entries: DirtyRingEntry[] };

export interface SectionIndexOptions {
  maxSections?: number;
  maxColRevs?: number;
  maxSubchunkRevs?: number;
}

export interface SectionBatchRecord {
  lx?: number;
  ly?: number;
  lz?: number;
  x?: number;
  y?: number;
  z?: number;
  stateId: number;
}

export type BlockExposure = 'open_air' | 'open_water' | 'buried';
export type ExposedOnlyMode = boolean | 'open_face' | 'open_air';

export type BlockExposureDetail = {
  exposure: BlockExposure;
  waterAdjacent: boolean;
  waterAbove: boolean;
};

export type BlockMatch = {
  block: string;
  pos: IntVec3;
  distance: number;
  exposure?: BlockExposure;
  waterAdjacent?: boolean;
  waterAbove?: boolean;
};

export type HeapMatchEntry = {
  block: string;
  pos: IntVec3;
  distSq: number;
  distance: number;
  x: number;
  y: number;
  z: number;
};

export type ClusterMatch = {
  center: { x: number; y: number; z: number };
  samplePos: IntVec3;
  count: number;
  minY: number;
  maxY: number;
  distance: number;
  block: string;
  truncated?: boolean;
  exposure?: BlockExposure;
  waterAdjacent?: boolean;
  waterAbove?: boolean;
  _maxDist?: number;
};

export type ClusterPickSampleFn = (members: readonly BlockMatch[]) => BlockMatch;

export type ClusterPickSampleWalkFn = (
  members: readonly BlockMatch[],
  shouldYield: () => boolean,
) => Generator<void, BlockMatch, void>;

export type QueryTurnStats = {
  maxSyncSliceMs: number;
  yieldCount: number;
  computeMs: number;
  waitMs: number;
};

export interface QueryTurnLike {
  readonly yieldBudgetMs: number;
  shouldYield(): boolean;
  yieldNow(): Promise<void>;
  maybeYield(force?: boolean): Promise<boolean>;
}

export type ClusterOptions = {
  truncated?: boolean;
  includeMeta?: boolean;
  yieldBudgetMs?: number;
  shouldYield?: (() => boolean) | null;
  pickExposure?: ClusterPickSampleFn | null;
  pickExposureWalk?: ClusterPickSampleWalkFn | null;
};

export type ClusterAsyncOptions = ClusterOptions & {
  checkCtx?: (() => void) | null;
  turn?: QueryTurnLike | null;
};

export type QueryCoverage = {
  sectionsTotal: number;
  sectionsLoaded: number;
  sectionsUnloaded: number;
  uncertainSkipped: number;
  ratio: number;
  maxSyncSliceMs?: number;
  yieldCount?: number;
  computeMs?: number;
  waitMs?: number;
};

export type ScanStats = {
  sectionsLoaded: number;
  sectionsUnloaded: number;
  uncertainSkipped: number;
  maxSyncSliceMs?: number;
  yieldCount?: number;
  computeMs?: number;
  waitMs?: number;
};

export type UncertainCellFn = (key: string, pos: IntVec3) => boolean;
export type ExposedHookFn = (pos: IntVec3, exposedOnly: ExposedOnlyMode) => boolean;
export type ExposedCheckFn = (bx: number, by: number, bz: number) => boolean;
export type MatchingStateIdsFn = (def: BlockDefLike, props: Readonly<Record<string, unknown>>) => number[] | null;

export interface OperationContextLike {
  signal?: AbortSignal | null;
  guard?: () => void;
}

export interface WorldQueryOptions {
  bot?: BotLike | null;
  getBot?: (() => BotLike | null | undefined) | null;
  mcData?: McDataLike | null;
  rawBlock?: ((pos: IntVec3) => BlockLike | null | undefined) | null;
  isExposed?: ExposedHookFn | null;
  isCellUncertain?: UncertainCellFn | null;
  getEpoch?: () => number;
  getDimension?: () => string;
  maxCachedSections?: number;
}

export interface FindBlocksOptions {
  name?: string;
  block?: string;
  names?: Iterable<string>;
  blocks?: Iterable<string>;
  types?: Iterable<string>;
  origin?: Vec3Like | null;
  radius?: number;
  limit?: number | null;
  exposedOnly?: ExposedOnlyMode;
  cluster?: boolean;
  props?: Readonly<Record<string, unknown>> | null;
  yMin?: number;
  yMax?: number;
  yieldBudgetMs?: number;
  yieldSections?: number;
}

export interface ObserveBlocksOptions {
  positions?: ReadonlyArray<Partial<Vec3Like> | null | undefined>;
  maxDistance?: number;
  includeProps?: boolean;
  origin?: Vec3Like | null;
}

export interface ObserveBoxOptions {
  min?: Partial<Vec3Like> | null;
  max?: Partial<Vec3Like> | null;
  maxDistance?: number;
  includeProps?: boolean;
  origin?: Vec3Like | null;
}

export interface SnapshotScopeInput {
  epoch?: number;
  dimension?: string;
  [key: string]: unknown;
}

export type SnapshotCell = {
  state: 'known' | 'unloaded' | 'uncertain';
  status: 'known' | 'unloaded' | 'uncertain';
  loaded: boolean;
  uncertain: boolean;
  reason?: string;
  block: string | null;
  name: string | null;
  rawName?: string;
  stateId: number | null;
  type?: number | null;
  pos: IntVec3 | null;
};

export type WorldQuerySnapshot = {
  scope: { epoch: number; dimension: string; [key: string]: unknown };
  readCell: (pos: Vec3Like | null | undefined) => SnapshotCell;
  sectionRev: number;
};

export type DirectObservedBlock =
  | { pos: IntVec3; state: 'known'; block: string; properties?: Readonly<Record<string, unknown>> }
  | { pos: IntVec3; state: 'unloaded' | 'uncertain' };

export type ObserveBlocksResult = {
  epoch: number;
  dimension: string;
  blocks: DirectObservedBlock[];
};

export type BoxPaletteEntry = string | { block: string; props: Readonly<Record<string, unknown>> | null };

export type ObserveBoxResult = {
  epoch: number;
  dimension: string;
  min: IntVec3;
  max: IntVec3;
  size: IntVec3;
  palette: BoxPaletteEntry[];
  rle: Array<[number, number]>;
  complete: boolean;
};

export type ToolInfo = {
  type: string;
  tier: string | null;
};

export type ItemEnchant = {
  name: string;
  lvl: number;
};

export interface RawEnchantLike {
  name?: unknown;
  lvl?: unknown;
  level?: unknown;
  id?: string | number | { value?: unknown } | null;
}

export interface ItemNbtLike {
  value?: {
    Damage?: { value?: unknown };
    Enchantments?: { value?: { value?: unknown } };
    ench?: { value?: { value?: unknown } };
  };
}

export interface ItemLike {
  name?: string | null;
  count?: number;
  slot?: number | null;
  type?: number | string | null;
  itemId?: number | null;
  durabilityUsed?: number | null;
  damage?: number | null;
  maxDurability?: number | null;
  enchants?: ReadonlyArray<RawEnchantLike | null | undefined> | null;
  nbt?: ItemNbtLike | unknown;
}

export interface StatusEffectLike {
  id?: number;
  name?: string | null;
  amplifier?: number;
  duration?: number;
}

export type EntityEffectsInput =
  | ReadonlyArray<StatusEffectLike | null | undefined>
  | ReadonlyArray<unknown>
  | ReadonlyMap<unknown, StatusEffectLike | null | undefined>
  | Readonly<Record<string | number, StatusEffectLike | null | undefined>>
  | Readonly<Record<string | number, unknown>>
  | null
  | undefined;

export interface AttributeModifierLike {
  operation?: number;
  amount?: number;
}

export type AttributePropLike =
  | number
  | {
      value?: number;
      modifiers?: ReadonlyArray<AttributeModifierLike | null | undefined> | null;
    }
  | null
  | undefined;

export type EntityAttributesLike = Readonly<Record<string, AttributePropLike | unknown>> | null | undefined;
export type EquipmentSlotValue = string | { name?: string | null } | null | undefined;
export type EquipmentMapLike = Readonly<Record<string, EquipmentSlotValue | unknown>> | null | undefined;

export interface ThreatEntityLike {
  name?: string;
  username?: string;
  kind?: string;
  isSelf?: boolean;
  hostile?: boolean;
  aggressive?: boolean;
  metadata?: EntityMetadataRecord | null;
  id?: number | null;
  uuid?: string | null;
  spawnKey?: string | null;
  type?: string | null;
  isValid?: boolean;
  inGround?: boolean;
  onGround?: boolean;
  isRanged?: boolean;
  ranged?: boolean;
  position?: Vec3Like | null;
  pos?: Vec3Like | null;
  velocity?: Vec3Like | null;
  height?: number | null;
  shooterId?: number | null;
  ownerId?: number | null;
  sourceId?: number | null;
  heldItem?: EquipmentSlotValue;
  hand?: EquipmentSlotValue;
  mainhand?: EquipmentSlotValue;
  offhand?: EquipmentSlotValue;
  equipment?:
    | ReadonlyArray<EquipmentSlotValue>
    | (Readonly<Record<string | number, EquipmentSlotValue>> & {
        hand?: EquipmentSlotValue;
        mainhand?: EquipmentSlotValue;
        offhand?: EquipmentSlotValue;
      })
    | null;
  [key: string]: unknown;
}

export type EntitiesCollectionLike =
  | ReadonlyArray<ThreatEntityLike | null | undefined>
  | ReadonlyMap<unknown, ThreatEntityLike | null | undefined>
  | Readonly<Record<string | number, ThreatEntityLike | null | undefined>>
  | null
  | undefined;

/** Minimal entity view read by projectile / hazard-cloud sampling (accepts string ids). */
export interface SampledEntitySource extends EntityMetadataLike {
  id?: number | string | null;
  isValid?: boolean;
  inGround?: boolean;
  onGround?: boolean;
  position?: Vec3Like | null;
  pos?: Vec3Like | null;
  velocity?: Vec3Like | null;
  shooterId?: number | string | null;
  ownerId?: number | string | null;
  sourceId?: number | string | null;
}

export type SampledEntitiesInput =
  | ReadonlyArray<SampledEntitySource | null | undefined>
  | ReadonlyMap<unknown, SampledEntitySource | null | undefined>
  | Readonly<Record<string | number, SampledEntitySource | null | undefined>>
  | null
  | undefined;

/** Fields read when classifying an entity's held items as ranged. */
export interface EntityHeldItemSource {
  name?: unknown;
  kind?: unknown;
  isRanged?: unknown;
  ranged?: unknown;
  heldItem?: unknown;
  hand?: unknown;
  mainhand?: unknown;
  offhand?: unknown;
  equipment?: unknown;
}

/** Fields read when computing used durability. */
export interface ItemDamageSource {
  durabilityUsed?: number | null;
  damage?: number | null;
  nbt?: unknown;
}

export type HostileProjectileSample = {
  id: number | string | null;
  name: string;
  pos: { x: number; y: number; z: number };
  velocity: { x: number; y: number; z: number } | null;
  speed: number;
  dist: number;
  etaMs: number | null;
  blockable: boolean;
  piercing?: true;
  pierceLevel?: number;
  shooterId: number | string | null;
};

export type HazardCloudSample = {
  id: number | string | null;
  name: 'area_effect_cloud';
  pos: { x: number; y: number; z: number };
  radius: number;
  inside: boolean;
};

export type DamageEvent = {
  at: number;
  amount: number;
  hpLoss: number;
  absorptionLoss: number;
  hpAfter: number;
  sourceId?: number | null;
  cause?: string | null;
};

export type DamageWindowSnapshot = {
  windowMs: number;
  totalLoss: number;
  hostileLoss?: number;
  lastDamageAt: number | null;
  lastNonDrowningDamageAt?: number | null;
  lastHostileDamageAt?: number | null;
  events: DamageEvent[];
};

export type UsableToolEntry = {
  slot: number | null;
  type: string;
  name: string;
  itemId: number | string | null;
  tier: string | null;
  damage: number;
  maxDurability?: number;
  enchants: ItemEnchant[];
};

export type FoodSnapshotEntry = {
  slot: number | null;
  name: string;
  count: number;
  foodPoints: number;
  safe: boolean;
};

export type ToolSnapshotEffect = {
  id: number | undefined;
  name?: string;
  amplifier: number;
  duration: number;
};

export type ToolSnapshot = {
  scope: { epoch: number | null; dimension: string | null; [key: string]: unknown };
  inventorySeq: number;
  heldSlot: number | null;
  usableTools: UsableToolEntry[];
  materials: Record<string, number>;
  food: {
    level: number;
    saturation: number | null;
    items: FoodSnapshotEntry[];
    totalCount: number;
    safeCount: number;
    bestSafe: string | null;
  };
  effects: ToolSnapshotEffect[];
  helmetEffects?: ItemEnchant[];
};

export interface BuildToolSnapshotOptions {
  scope?: Readonly<Record<string, unknown>> | null;
  epoch?: number | null;
  dimension?: string | null;
  inventorySeq?: number;
  heldSlot?: number | null;
  items?: ReadonlyArray<ItemLike | null | undefined>;
  totals?: Readonly<Record<string, unknown>> | null;
  foodsByName?: Readonly<Record<string, FoodDefLike | undefined>> | null;
  mcData?: McDataLike | null;
  foodLevel?: number;
  foodSaturation?: number | null;
  entityEffects?: EntityEffectsInput;
  helmetEffects?: ReadonlyArray<RawEnchantLike | null | undefined> | null;
}

export interface ThreatShieldInput {
  equipped?: boolean;
  raised?: boolean;
}

export interface ThreatWeaponInput {
  name?: string | null;
  slot?: number | null;
  cooldownMs?: number;
  attackSpeedAttr?: number | null;
}

export interface BuildThreatSampleOptions {
  scope?: Readonly<Record<string, unknown>> | null;
  sampleAt?: number;
  stopGeneration?: number;
  pose?: { feet?: Vec3Like | null; eye?: Vec3Like | null; width?: number; height?: number; eyeHeight?: number } | null;
  pos?: Vec3Like | null;
  hp?: number;
  absorption?: number;
  food?: number;
  equipment?: EquipmentMapLike;
  attributes?: EntityAttributesLike;
  shield?: ThreatShieldInput | null;
  weapon?: ThreatWeaponInput | null;
  damageWindow?: DamageWindowSnapshot;
  threats?: ReadonlyArray<ThreatEntityLike>;
  projectiles?: ReadonlyArray<HostileProjectileSample> | null;
  clouds?: ReadonlyArray<HazardCloudSample> | null;
  rawEntities?: EntitiesCollectionLike;
  botEntityId?: number | null;
  effects?: EntityEffectsInput;
}

export type ThreatSample = {
  scope: Record<string, unknown>;
  sampleAt: number;
  stopGeneration: number;
  pose: { feet?: Vec3Like | null; eye?: Vec3Like | null; width?: number; height?: number; eyeHeight?: number } | null;
  pos: Vec3Like | null;
  hp: number;
  health: number;
  absorption: number;
  food: number;
  armor: number;
  toughness: number;
  shield: { equipped: boolean; raised: boolean };
  weapon: { name: string | null; slot: number | null; cooldownMs: number; attackSpeedAttr: number | null };
  damageWindow: DamageWindowSnapshot;
  threats: ThreatEntityLike[];
  projectiles: HostileProjectileSample[];
  clouds: HazardCloudSample[];
  effects: Record<string, { amplifier: number; duration: number }>;
};
