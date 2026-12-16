export type AxisKey = 'x' | 'y' | 'z';

export interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

export interface Vec2XZLike {
  x: number;
  z: number;
}

export type Aabb6 = [number, number, number, number, number, number];
export type ShapeBox = readonly number[];

export type SupportNormalInput =
  | 'down'
  | 'up'
  | 'north'
  | 'south'
  | 'east'
  | 'west'
  | string
  | readonly number[]
  | Vec3Like;

export type BlockPropertiesMap = Record<string, unknown>;

export interface McBlockStateDef {
  name: string;
  type: string;
  num_values: number;
  values?: readonly unknown[];
}

export interface McBlockDef {
  id?: number;
  name: string;
  minStateId?: number;
  maxStateId?: number;
  defaultState?: number;
  diggable?: boolean;
  hardness?: number | null;
  harvestTools?: Record<string, boolean>;
  states?: McBlockStateDef[];
}

export interface McCollisionShapesTable {
  blocks: Record<string, number | number[] | undefined>;
  shapes: Record<string, readonly (readonly number[])[] | undefined>;
}

export interface McDataLike {
  blocksByName: Record<string, McBlockDef | undefined>;
  blocksByStateId: Record<number, McBlockDef | undefined>;
  blockCollisionShapes: McCollisionShapesTable;
  itemsByName?: Record<string, { id?: number; name?: string; maxDurability?: number } | undefined>;
  items?: Record<number, { id?: number; name?: string; maxDurability?: number } | undefined>;
  foodsByName?: Record<string, { id?: number; name?: string; foodPoints?: number; effectiveQuality?: number; saturation?: number } | undefined>;
  entitiesByName?: Record<string, { id?: number; name?: string; type?: string; category?: string } | undefined>;
  attributesByName?: Record<string, string | { resource?: string } | undefined>;
  effectsByName?: Record<string, { id: number; name?: string } | undefined>;
}

export interface TerrainCellDesc {
  readonly loaded: boolean;
  readonly fenced: boolean;
  readonly solid?: boolean;
  readonly name?: string;
  readonly stateId?: number | null;
  readonly properties: Readonly<BlockPropertiesMap>;
  readonly shapes: readonly ShapeBox[];
  readonly minY: number;
  readonly maxY: number;
  readonly isFullBlock: boolean;
  readonly isSolidFloor: boolean;
  readonly isAir: boolean;
  readonly isReplaceable: boolean;
  readonly isWater: boolean;
  readonly isWaterVolume: boolean;
  readonly isWaterlogged: boolean;
  readonly isLava: boolean;
  readonly isHazard: boolean;
  readonly isPortal?: boolean;
  readonly isSculkSensor?: boolean;
  readonly isPointedDripstone: boolean;
  readonly isIce: boolean;
  readonly isFalling: boolean;
  readonly diggable: boolean;
  readonly hardness: number | null;
  readonly harvestTools: readonly number[] | undefined;
  readonly isClimbable: boolean;
  readonly isWoodenDoorLike: boolean;
  readonly isFoliageObstacle: boolean;
  readonly isSoftCover: boolean;
}

export interface RawBlockInput {
  fenced?: boolean;
  name?: string;
  rawName?: string;
  state?: string;
  stateId?: number;
  properties?: BlockPropertiesMap;
  getProperties?: () => BlockPropertiesMap;
  shapes?: readonly ShapeBox[];
  boundingBox?: string;
}

export interface WorldColumnCacheHint {
  cx: number | null;
  cz: number | null;
  col: unknown;
}

export interface WorldLike {
  getLoadedColumn?: (cx: number, cz: number) => unknown;
  getColumn?: (cx: number, cz: number) => unknown;
  async?: { getLoadedColumn?: (cx: number, cz: number) => unknown };
  columns?: Record<string, unknown> | Map<string, unknown>;
}

export interface TerrainSourceLike {
  rawBlock?: (pos: Vec3Like) => RawBlockInput | string | null | undefined;
  blockAt?: (pos: Vec3Like, extraInfos?: boolean) => RawBlockInput | string | null | undefined;
  cells?: Map<string, unknown>;
  world?: WorldLike | null;
  game?: { minY?: number; height?: number; dimension?: string } | null;
  dimension?: () => string | null | undefined;
  worldQuery?: { sectionIndex?: SectionIndexLike | null } | (() => { sectionIndex?: SectionIndexLike | null } | null) | null;
  session?: {
    bot?: {
      cells?: Map<string, unknown>;
      world?: WorldLike | null;
      game?: { minY?: number; height?: number; dimension?: string } | null;
    } | null;
    worldQuery?: { sectionIndex?: SectionIndexLike | null } | null;
  } | null;
  getLoadedColumn?: (cx: number, cz: number) => unknown;
  getColumn?: (cx: number, cz: number) => unknown;
  async?: { getLoadedColumn?: (cx: number, cz: number) => unknown };
  columns?: Record<string, unknown> | Map<string, unknown>;
  isCellUncertain?: CellPredicateFn | null;
  isNavBlocked?: CellPredicateFn | null;
  isWriteFenced?: CellPredicateFn | null;
  hasActiveNavFences?: (() => boolean) | null;
}

export type CellPredicateFn = (cellKey: string, pos?: Vec3Like) => boolean;

export interface SectionIndexLike {
  rev: number;
  clearEpoch: number;
  getColumnRev(cx: number, cz: number): number;
  ensureColumnRev?(cx: number, cz: number): number;
  getSubchunkRev?(cx: number, secY: number, cz: number): number;
  ensureSubchunkRev?(cx: number, secY: number, cz: number): number;
}

export interface FenceOverrides {
  isNavBlockedKey?: CellPredicateFn;
  isWriteFencedKey?: CellPredicateFn;
  hasActiveNavFences?: () => boolean;
}

export interface NavObstacleHit {
  pos: Vec3Like;
  b: TerrainCellDesc;
}

export interface GeometryPose {
  feet: Vec3Like;
  width: number;
  height: number;
  eyeHeight: number;
}

export interface GeometryPoseInput {
  feet?: Vec3Like;
  position?: Vec3Like;
  width?: number;
  height?: number;
  eyeHeight?: number;
  pose?: number | string;
  isInWater?: boolean;
  isSwimming?: boolean;
}

export interface PlacementFootprintEntry {
  pos?: Vec3Like;
  x?: number;
  y?: number;
  z?: number;
  allowedStateIds?: readonly number[] | Set<number>;
}

export interface PlacementSpecLike {
  anchor?: Vec3Like;
  footprint?: readonly (PlacementFootprintEntry | Vec3Like)[];
  isFullBlock?: boolean;
  collisionBoxes?: readonly ShapeBox[];
  inPlaceMerge?: boolean;
  block?: string;
  existingSlabType?: string;
  kind?: string;
  clickHeight?: number | null;
  delta?: Vec3Like | null;
  yawHint?: number | null;
  pitchHint?: number | null;
  allowSupport?: (target: Vec3Like, support: Vec3Like) => boolean;
}

export interface GeometryHit {
  support: Vec3Like;
  point: Vec3Like;
  face: Vec3Like;
  normal: Vec3Like;
  delta: Vec3Like;
  yawHint?: number;
  pitchHint?: number;
  stand?: Vec3Like;
  jumping?: boolean;
}

export interface RaycastHit {
  pos: Vec3Like;
  normal: Vec3Like;
  point: Vec3Like;
  t: number;
  block: TerrainCellDesc;
}

export interface GeometryDiagnosis {
  inReach?: boolean;
  first?: RaycastHit;
}

export type GeometryMode = 'place' | 'dig' | 'use';

export interface GeometryHitOpts {
  placementSpec?: PlacementSpecLike | null;
  anchor?: Vec3Like;
  footprint?: readonly (PlacementFootprintEntry | Vec3Like)[];
  isFullBlock?: boolean;
  nonFull?: boolean | readonly ShapeBox[];
  collisionBoxes?: readonly ShapeBox[];
  allowReplaceable?: boolean;
  normal?: Vec3Like | null;
  kind?: string;
  allowSupport?: (target: Vec3Like, support: Vec3Like) => boolean;
  reach?: number;
  planning?: boolean;
  planningReach?: number;
  clickHeight?: number | null;
  delta?: Vec3Like | null;
  yawHint?: number | null;
  pitchHint?: number | null;
  witness?: { support: Vec3Like; normal: Vec3Like; point: Vec3Like } | null;
  diagnosis?: GeometryDiagnosis;
  block?: string;
  acceptHit?: (hit: GeometryHit) => boolean;
  sneak?: boolean;
  jump?: boolean;
}

export interface TerrainViewLike {
  source?: TerrainSourceLike;
  data?: McDataLike;
  at(pos: Vec3Like, colHint?: WorldColumnCacheHint | null): TerrainCellDesc;
  atXYZ?(x: number, y: number, z: number, colHint?: WorldColumnCacheHint | null): TerrainCellDesc;
  state?(def: McBlockDef, id: number): TerrainCellDesc;
  describe(block: RawBlockInput | string | null | undefined): TerrainCellDesc;
  describeFenced(): TerrainCellDesc;
  isNavBlocked(pos: Vec3Like | null | undefined): boolean;
  isWriteFenced(pos: Vec3Like | null | undefined): boolean;
  fenced(pos: Vec3Like | null | undefined): boolean;
  obstacles(box: ShapeBox): NavObstacleHit[];
  hasObstacleInBounds?(b0: number, b1: number, b2: number, b3: number, b4: number, b5: number): boolean;
  bodyBox(p: Vec3Like, surfaceY?: number): Aabb6;
  bodyBoxAt(p: Vec3Like, width?: number, height?: number, pad?: Partial<Vec3Like>): Aabb6;
  hasBodyClearance(pos: Vec3Like, surfaceY?: number): boolean;
  hasBodyClearanceXYZ?(x: number, y: number, z: number, surfaceY?: number): boolean;
  surfaceAt(pos: Vec3Like): number | null;
  surfaceAtXYZ?(px: number, py: number, pz: number): number | null;
  transitionBoxes(from: Vec3Like, to: Vec3Like): [Aabb6, Aabb6];
  canStepBetween(from: Vec3Like, to: Vec3Like, opts?: { jump?: boolean; maxDropDown?: number }): boolean;
  waterSurface(p: Vec3Like): number | null;
  stillWater(pos: Vec3Like): boolean;
  breathable(p: Vec3Like): boolean;
  clearRay(a: Vec3Like, b: Vec3Like, pad?: Partial<Vec3Like>): boolean;
  cached(): TerrainViewLike;
  withChanges(changes: Map<string, TerrainCellDesc> | null | undefined): TerrainViewLike;
  withFenceOverrides(overrides?: FenceOverrides): TerrainViewLike;
  withoutWriteFences(excludedKeys: string | Set<string> | null | undefined): TerrainViewLike;
  hasCollisionOcclusion(from: Vec3Like, dir: SupportNormalInput): boolean;
  hasRead?(p: Vec3Like): boolean;
  readStateId?(p: Vec3Like): number | null;
  hasReadColumn?(p: Vec2XZLike): boolean;
  columnTopSolidY?(x: number, z: number): number;
  surfaceY?(x: number, z: number): number | null;
  isOpenSky?(pos: Vec3Like): boolean;
  loadedColumns?: Set<string>;
  unloadedColumns?: Set<string>;
  _changedCols?: Set<string>;
  _hasEdits?: boolean;
  _isCachedSnapshot?: boolean;
  _atPaired?: ((pos: Vec3Like, colHint?: WorldColumnCacheHint | null) => TerrainCellDesc) | null;
  _atXYZ?: ((x: number, y: number, z: number, colHint?: WorldColumnCacheHint | null) => TerrainCellDesc) | null;
}

export type StanceMedium = 'ground' | 'water' | 'climb';

export interface StancePos extends Vec3Like {
  medium?: StanceMedium | string;
  support?: Vec3Like;
  ice?: boolean;
}

export interface ChangesAabbLike {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
}

export interface TrackedChangesLike {
  readonly size: number;
  get(key: string): TerrainCellDesc | undefined;
  has(key: string): boolean;
  keys(): IterableIterator<string>;
  [Symbol.iterator](): IterableIterator<[string, TerrainCellDesc]>;
  readonly _changedCols?: ReadonlySet<string>;
  readonly _changedColKeys?: ReadonlySet<number | string>;
  readonly _aabb?: ChangesAabbLike | null;
  getXYZ?(x: number, y: number, z: number): TerrainCellDesc | undefined;
  forEachLocal?(cx: number, cy: number, cz: number, cb: (code: number, dx: number, dy: number, dz: number, block: TerrainCellDesc) => void): void;
}

export type TrackedChangesMap = TrackedChangesLike;

export interface BucketStateLike {
  remainingBreak?: number;
  remainingBlocks?: number;
  remainingDoors?: number;
  scaffoldRemaining?: Map<number | string | null, number> | null;
  remainingTools?: Map<number | string, number> | null;
  localEditSig?: string;
}

export interface RouteStateLike extends StancePos, BucketStateLike {
  changes?: TrackedChangesMap | Map<string, TerrainCellDesc> | null;
  hand?: string | null;
  hash?: string | number;
  cost?: number;
}

export interface StanceLabel<T extends BucketStateLike = RouteStateLike, TKey = string | number> {
  key: TKey;
  g: number;
  order: number;
  data: T;
}

export interface StanceBucketSearchLike<T extends BucketStateLike = RouteStateLike, TKey = string | number> {
  buckets?: Map<TKey, Set<StanceLabel<T, TKey | number>>>;
  best: Map<TKey | number, unknown>;
  open: { delete(key: TKey | number): unknown };
  closed: { delete(key: TKey | number): unknown };
  evicted?: number;
  onEvict?: (key: TKey | number) => void;
}

export interface InventoryItemLike {
  name?: string;
  type?: number;
  count?: number;
  slot?: number;
  durabilityUsed?: number;
  maxDurability?: number;
  nbt?: unknown;
  enchants?: readonly { name?: string; lvl?: number; level?: number }[];
  components?: unknown;
}

export interface NavEdgeLike {
  x: number;
  y: number;
  z: number;
  medium?: StanceMedium | string;
  from?: StancePos | null;
  cost?: number;
  motion?: string;
  primitive?: string;
  bridge?: unknown;
  parkour?: unknown;
  occupied?: boolean;
  ice?: boolean;
  waterLanding?: unknown;
  toBreak?: readonly unknown[];
  toPlace?: readonly unknown[];
  toUse?: readonly unknown[];
  changes?: TrackedChangesMap | Map<string, TerrainCellDesc> | null;
  localEditSig?: string;
  remainingBreak?: number;
  remainingBlocks?: number;
  remainingDoors?: number;
  scaffoldRemaining?: Map<number | string | null, number> | null;
  remainingTools?: Map<number | string, number> | null;
  key?: string;
  step?: unknown;
  goalMatch?: unknown;
  surfaceY?: number;
  support?: Vec3Like;
  fallDist?: number;
  landingWater?: boolean;
  [prop: string]: unknown;
}

export interface RouteSpec {
  readonly mode: 'wilderness' | 'safe';
  readonly maxBreak: number;
  readonly maxPlace: number;
  readonly allowOpenDoors: boolean;
  readonly allowWater: boolean;
  readonly maxDropDown: number;
  readonly waterDrop: number;
  readonly firstSegmentMs: number;
  readonly searchTimeoutMs: number;
  readonly allowSprint: boolean;
  readonly allowSprintJump: boolean;
  readonly allowParkour: boolean;
  readonly allowLongParkour: boolean;
  readonly allowBridge: boolean;
  readonly allowPillar: boolean;
}

export interface RouteSpecInput {
  mode?: string;
  route?: string;
  maxBreak?: number;
  maxPlace?: number;
  allowOpenDoors?: boolean;
  allowWater?: boolean;
  maxDropDown?: number;
  waterDrop?: number;
  firstSegmentMs?: number;
  searchTimeoutMs?: number;
  allowSprint?: boolean;
  allowSprintJump?: boolean;
  allowParkour?: boolean;
  allowLongParkour?: boolean;
  allowBridge?: boolean;
  allowPillar?: boolean;
}

export interface NavGoalAnchorLike {
  minStandY?: number;
  minY?: number;
  y?: number;
  x?: number;
  z?: number;
}

export interface NavGoalLike {
  kind?: string;
  point?: Vec3Like | null;
  target?: Vec3Like | null;
  targets?: readonly Vec3Like[];
  match?(pos: StancePos, terrain: TerrainViewLike): { count: number };
  isEnd?(pos: StancePos, terrain: TerrainViewLike): boolean;
  lowerBound?(pos: Vec3Like): number;
  heuristic?(pos: Vec3Like): number;
  wantHigherFor?(from: StancePos, terrain: TerrainViewLike): boolean;
  wantLowerFor?(from: StancePos, terrain: TerrainViewLike): boolean;
  anchors?(terrain: TerrainViewLike): readonly NavGoalAnchorLike[] | null | undefined;
  directTarget?(): Vec3Like | null;
  directTargets?(): readonly Vec3Like[];
  editExcluded?(pos: Vec3Like): boolean;
  forbidsEdit?(pos: Vec3Like): boolean;
}

export interface BridgeStackOption {
  material: string;
  slot: number | null;
  count: number;
  held?: boolean;
}

export interface BlockPolicyLike {
  readonly revision?: number;
  checkUse(query: {
    worldProfile?: unknown;
    dimension?: unknown;
    pos: Vec3Like;
    actionKind?: 'door' | 'facility' | 'mechanism' | 'container' | 'write' | 'generic';
    blockName?: string | null;
  }): { allowed: boolean; reason?: string };
  canEditForNavigation(query: {
    worldProfile?: unknown;
    dimension?: unknown;
    pos: Vec3Like;
    partnerPos?: Vec3Like | null;
    action: string;
    isTargetEmpty?: boolean;
    isTargetReplaceable?: boolean;
    allowReplaceable?: boolean;
  }): { allowed: boolean; reason?: string };
}

export interface DigQuoteLike {
  ok: boolean;
  reason?: string;
  ms?: number;
  ticks?: number;
  tool?: { slot?: number; name?: string; durabilityUsed?: number; maxDurability?: number } | null;
  toolSlot?: number | null;
  wear?: number;
  requiresTool?: boolean;
  harvestable?: boolean;
  fluidRisk?: boolean;
  fallingRisk?: boolean;
  hazard?: string;
  hit?: GeometryHit | null;
  [prop: string]: unknown;
}

export interface PlaceQuoteLike {
  ok: boolean;
  reason?: string;
  block?: string;
  hit?: GeometryHit | null;
  support?: Vec3Like;
  normal?: Vec3Like;
  [prop: string]: unknown;
}

export interface NavBotEntityLike {
  position: Vec3Like;
  velocity?: Vec3Like;
  yaw?: number;
  pitch?: number;
  onGround?: boolean;
  isInWater?: boolean;
  isInLava?: boolean;
  width?: number;
  height?: number;
  eyeHeight?: number;
  effects?: Record<number | string, { id?: number; amplifier?: number; duration?: number }>;
  attributes?: Record<string, unknown>;
}

export interface NavBotLike {
  entity?: NavBotEntityLike | null;
  game?: { minY?: number; height?: number; gameMode?: string; dimension?: string };
  world?: WorldLike;
  inventory?: { items?: () => InventoryItemLike[]; slots?: Array<InventoryItemLike | null> };
  heldItem?: InventoryItemLike | null;
  registry?: McDataLike;
  blockAt?: (pos: Vec3Like, extraInfos?: boolean) => RawBlockInput | null;
  rawBlock?: (pos: Vec3Like) => RawBlockInput | null;
  [prop: string]: unknown;
}

export interface RoutePolicySpecLike {
  allowDig?: boolean;
  allowPlace?: boolean;
  allowParkour?: boolean;
  allowDoors?: boolean;
  allowWater?: boolean;
  allowSwimming?: boolean;
  allowBridge?: boolean;
  allowPillar?: boolean;
  allowDrop?: boolean;
  allowIce?: boolean;
  allowHazard?: boolean;
  maxBreak?: number;
  maxPlace?: number;
  maxDoors?: number;
  maxDropDown?: number;
  maxFallDamage?: number;
  maxParkourGap?: number;
  scaffolds?: readonly string[];
  protectedCells?: Set<string> | ((pos: Vec3Like) => boolean);
  isProtectedCell?: (pos: Vec3Like) => boolean;
  [prop: string]: unknown;
}
