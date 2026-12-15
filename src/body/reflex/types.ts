// Pure leaf domain types and narrowing helpers for `src/body/reflex/**`.
// Only imports the zero-dependency protocol/types leaf, so it can never participate in an import cycle.
import type { TerrainViewLike as NavTerrainViewLike } from '../navigation/types.js';
import type { EntityLike, MineflayerBotLike, SlotItemLike } from '../protocol/types.js';
import type { EntityEffectsInput, ItemLike, RawEnchantLike } from '../world-query/types.js';

export type UnknownRecord = Record<string, unknown>;

export interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

export interface ScopedCell extends Vec3Like {
  epoch: number | string;
  dimension: string;
}

export function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null;
}

export function isVec3Like(value: unknown): value is Vec3Like {
  if (!isRecord(value)) return false;
  return Number.isFinite(value.x) && Number.isFinite(value.y) && Number.isFinite(value.z);
}

function readFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export interface StopLatchLike {
  halted?: boolean;
}

export interface BlockWriteCheckResult {
  allowed?: boolean;
}

export interface BlockPolicyLike {
  checkWrite?: (req: UnknownRecord) => BlockWriteCheckResult | null | undefined;
  isProtected?: (req: UnknownRecord) => boolean;
}

export interface TerrainBlockLike {
  loaded?: boolean;
  fenced?: boolean;
  name?: string;
  stateId?: number | null;
  diggable?: boolean;
  hardness?: number | null;
  isAir?: boolean;
  isWater?: boolean;
  isWaterVolume?: boolean;
  isLava?: boolean;
  isHazard?: boolean;
  isFullBlock?: boolean;
  isSolidFloor?: boolean;
  isPointedDripstone?: boolean;
  isFalling?: boolean;
  shapes?: ReadonlyArray<ReadonlyArray<number>>;
  properties?: UnknownRecord;
  getProperties?: () => UnknownRecord | undefined;
}

export type TerrainViewLike = NavTerrainViewLike;

export interface EnchantEntryLike {
  name?: string | null;
  id?: string | null;
  lvl?: number | null;
  level?: number | null;
}

export interface EntityAttributeModifierLike {
  operation?: number;
  amount?: number;
}

export interface EntityAttributeLike {
  value?: number;
  modifiers?: readonly EntityAttributeModifierLike[] | null;
}

export type ReflexItemStackLike = SlotItemLike;

export type ReflexEntityLike = EntityLike;

export type ReflexBotLike = MineflayerBotLike;

// Fall-water domain types

export interface FallWaterBlock {
  name?: string;
  shapes?: ReadonlyArray<ReadonlyArray<number>>;
  properties?: UnknownRecord;
  getProperties?: () => UnknownRecord | undefined;
}

export interface FallWaterTiming {
  epoch: number | string;
  dimension?: string;
  sampleAt: number;
  server_tps: number;
  clientTickP95Ms: number;
  ping_ms: number;
  phaseMs: number;
  jitterMs: number;
}

export interface FallWaterBudget {
  fastTick: number;
  install: number;
  processMs: number;
  serverTick: number;
  roundTrip: number;
  swap: number;
}

export interface FallWaterFrame {
  now: number;
  epoch: number | string;
  dimension?: string;
  position?: Vec3Like | null;
  velocity?: Vec3Like | null;
  onGround?: boolean;
  eyeHeight?: number;
  health?: number;
  enabled?: boolean;
  allowed?: boolean;
  owner?: unknown;
  ultrawarm?: boolean | null;
  heldSlot?: number | null;
  bucketSlot?: number | null;
  heldName?: string | null;
  plannedMinY?: number | null;
  timing?: FallWaterTiming | null;
}

export interface FallWaterPrepareRequest {
  slot: number;
  cell?: ScopedCell | null;
}

export interface FallWaterUseRequest {
  kind: 'pour' | 'scoop';
  aim: Vec3Like;
  recheck: (clock?: number | (() => number)) => boolean;
  slot: number;
  cell: ScopedCell;
  support: ScopedCell;
}

export interface FallWaterIo {
  blockAt: (pos: Vec3Like) => FallWaterBlock | null | undefined;
  canWrite?: (pos: Vec3Like, kind: 'pour' | 'scoop') => boolean;
  prepare?: (req: FallWaterPrepareRequest) => string;
  use?: (req: FallWaterUseRequest) => string;
}

export interface FallWaterServerBlockEvent extends Vec3Like {
  epoch: number | string;
  dimension: string;
  name?: string;
  level?: number | string;
}

export interface FallWaterServerSlotEvent {
  epoch: number | string;
  slot: number;
  name?: string;
  count?: number;
}

export interface FallWaterReport {
  action: string;
  armed: boolean;
  pending: boolean;
  survived: boolean | null;
  pourConfirmed: boolean;
  cleanupConfirmed: boolean;
  leftoverCell: ScopedCell | null;
  effects: string;
  reason?: string | null;
}

export interface DimensionTypeInfo {
  ultrawarm: boolean;
  bedWorks: boolean;
  respawnAnchorWorks: boolean;
}

export interface FallWaterLeaseLike {
  signal: AbortSignal;
  guard: () => boolean | void;
  release: (report: FallWaterReport) => void;
  markFirstInput?: () => void;
}

export interface FallWaterPreemptInfo {
  epoch: number;
  fallDistance: number;
  velocityY: number;
  position: Vec3Like;
  controlsHeld: boolean;
  now: number;
}

// Breath-plan domain types

export interface BreathPoseInput {
  entity?: ReflexEntityLike;
  feet?: Vec3Like | null;
  eye?: Vec3Like | null;
  position?: Vec3Like | null;
  x?: number;
  y?: number;
  z?: number;
  eyeHeight?: number;
  width?: number;
  height?: number;
  onGround?: boolean;
  isInLava?: boolean;
  oxygenLevel?: number | null;
  airSupply?: number | null;
  bot?: ReflexBotLike | BreathToolBotLike | { entity?: unknown; inventory?: { slots?: readonly unknown[] } | null; quickBarSlot?: number } | null;
}

export interface NormalizedBreathPose {
  feet: Vec3Like;
  eye: Vec3Like;
  eyeHeight: number;
  width: number;
  height: number;
  onGround: boolean | undefined;
  isInLava: boolean;
  oxygenLevel: number | null;
  airSupply: number | null;
  bot: ReflexBotLike | null;
}

/** Bot-shaped subset `quoteDig` reads for tool and effect lookup (structurally `DigToolContextLike['bot']`). */
export interface BreathToolBotLike {
  inventory?: { slots?: ReadonlyArray<ItemLike | null | undefined> };
  quickBarSlot?: number;
  entity?: { effects?: EntityEffectsInput };
}

/** Structurally identical to `DigToolContextLike` (world/work-quote), restated here from leaf types. */
export interface BreathToolContext {
  usableTools?: ReadonlyArray<ItemLike>;
  heldSlot?: number | null;
  bot?: BreathToolBotLike | null;
  items?: ReadonlyArray<ItemLike | null | undefined>;
  held?: ItemLike | null;
  effects?: EntityEffectsInput | Record<string | number, unknown>;
  helmetEffects?: ReadonlyArray<RawEnchantLike> | null;
  helmet?: ItemLike | null;
  airSupply?: number | null;
  oxygenLevel?: number | null;
}

/** A pose input that carries an `entity` is a live bot (the planner reads bot state from it). */
export function isBotPoseInput(value: BreathPoseInput | null | undefined): value is BreathPoseInput & ReflexBotLike {
  return value != null && isRecord(value.entity);
}

/** Live bots expose `inventory.slots` as an array and `entity.effects` as a record; those are all `quoteDig` reads. */
export function isBreathToolBot(value: ReflexBotLike): value is ReflexBotLike & BreathToolBotLike {
  const slots = value.inventory?.slots;
  const effects = value.entity?.effects;
  return (slots === undefined || Array.isArray(slots)) && (effects == null || isRecord(effects));
}

export interface BreathPlanOptions {
  feet?: Vec3Like | null;
  eye?: Vec3Like | null;
  eyeHeight?: number;
  width?: number;
  height?: number;
  onGround?: boolean;
  oxygenLevel?: number | null;
  airSupply?: number | null;
  bot?: ReflexBotLike | null;
  start?: Vec3Like | null;
  now?: () => number;
  timeBudgetMs?: number;
  maxDistance?: number;
  maxNodes?: number;
  limit?: number;
  safeOnly?: boolean;
  halted?: boolean;
  stopLatch?: StopLatchLike | null;
  allowBreach?: boolean;
  maxBreachDigMs?: number;
  canAuthorizeDigCell?: (pos: Vec3Like) => boolean;
  canAuthorizePlaceCell?: (pos: Vec3Like) => boolean;
  dimension?: string;
  worldProfile?: string;
  blockPolicy?: BlockPolicyLike | null;
  isProtectedCell?: (pos: Vec3Like, dimension?: string) => boolean;
  toolContext?: BreathToolContext | null;
  items?: ReadonlyArray<ItemLike | null | undefined>;
  held?: ItemLike | null;
  effects?: EntityEffectsInput | Record<string | number, unknown>;
  helmetEffects?: ReadonlyArray<RawEnchantLike> | null;
  helmet?: ItemLike | null;
  mcData?: unknown;
  dropNames?: (name: string, item: unknown) => Set<string>;
  [key: string]: unknown;
}
export interface BreathRouteEdge extends Vec3Like {
  motion: string;
}

export interface PostBreakVerification {
  stages: string[];
  targetPos: Vec3Like;
  expectedStates: string[];
  requireBreathableEye: boolean;
  requireOxygenRising: boolean;
}

export interface BreathDigQuoteLike {
  ok?: boolean;
  expectedMs?: number;
  airMarginMs?: number;
  [key: string]: unknown;
}

export interface BreathCandidate {
  category: string;
  kind: string;
  requiresDig: boolean;
  requiresSneak?: boolean;
  requiresDoorPlace?: boolean;
  doorItem?: string;
  supportPos?: Vec3Like;
  treadClear?: boolean;
  groundGroup: number;
  tier: number;
  subRank: number;
  pos: Vec3Like;
  targetPos?: Vec3Like;
  x?: number;
  y?: number;
  z?: number;
  block?: TerrainBlockLike;
  route: BreathRouteEdge[];
  approachMs?: number;
  expectedMs?: number;
  ms: number;
  recoveryMs: number;
  submergedMs: number;
  airMarginMs?: number;
  motion: string;
  quote?: BreathDigQuoteLike;
  postBreakVerification?: PostBreakVerification;
  ascentOnly?: boolean;
}

export interface BreathAscentFallback {
  pos: Vec3Like;
  route: BreathRouteEdge[];
  ms: number;
  motion: string;
  ascentOnly: true;
  requiresDig?: false;
  category?: string;
  kind?: string;
  requiresSneak?: boolean;
  requiresDoorPlace?: boolean;
  doorItem?: string;
  supportPos?: Vec3Like;
  targetPos?: Vec3Like;
  quote?: BreathDigQuoteLike;
  postBreakVerification?: PostBreakVerification;
}

export interface BreathEscapePlan {
  hazard: string;
  reason: string;
  candidates: BreathCandidate[];
  best: BreathCandidate | BreathAscentFallback | null;
  ascentOnly: BreathAscentFallback | null;
  stats?: { expanded: number; timedOut: boolean; elapsedMs: number };
}

// Vital exit & observer domain types

export interface VitalExitPlan {
  pos: Vec3Like;
  route?: ReadonlyArray<BreathRouteEdge>;
  motion?: string;
  ms?: number;
  hazard?: string;
  category?: string;
  kind?: string;
  requiresDig?: boolean;
  requiresSneak?: boolean;
  requiresDoorPlace?: boolean;
  doorItem?: string;
  supportPos?: Vec3Like;
  targetPos?: Vec3Like;
  quote?: BreathDigQuoteLike;
  postBreakVerification?: PostBreakVerification;
  ascentOnly?: boolean;
  exitKey?: string;
  regionKey?: string;
  waterRegionKey?: string;
  stateSig?: string;
}

export interface VitalExitEdits {
  broken: number;
  placed: number;
  opened: number;
}

export interface VitalExitResult {
  reached?: boolean;
  partial: boolean;
  basis: 'observed_pose';
  pos: Vec3Like | null;
  edits: VitalExitEdits;
  reason: string | null;
  exitKey?: string;
  regionKey?: string;
  stateSig?: string;
  effects: string;
  status?: string;
  vitalOutcome?: string;
  ascentProgress?: boolean;
  breathable?: boolean;
  airSupply?: number | null;
  oxygenLevel?: number | null;
  inWater?: boolean;
  dispatch?: string;
  wholeCallNotSent?: boolean;
  timing?: unknown;
}

export interface CombatEntityGeometry {
  distance: number;
  centerDistance: number;
  visible: boolean | null;
  reachDistance: number | null;
}

export interface CombatEntitySnapshot {
  id: number;
  spawnKey: string;
  uuid?: string | null;
  name?: string;
  type?: string;
  pos: Vec3Like;
  width?: number;
  height?: number;
  isValid: boolean;
  aggressive?: boolean;
  fusing: boolean;
  lastDamageAt: number | null;
  isRanged: boolean;
  rangedLos: boolean;
  equipment?: unknown;
  heldItem?: ReflexItemStackLike | null;
  geometry: CombatEntityGeometry;
  hasLineOfSight?: boolean;
  reachDistance?: number;
}

export interface AlternateVitalExit {
  to?: { x?: number; y?: number; z?: number } | null;
  pos?: { x?: number; y?: number; z?: number } | null;
  x?: number;
  y?: number;
  z?: number;
  exitKey?: string | null;
  stateSig?: string | number | null;
  regionKey?: string | null;
  waterRegionKey?: string | null;
}

export interface ForegroundAnchorRecord {
  pos: Vec3Like;
  targetPos: Vec3Like;
  itemNames: Set<string> | null;
  provisional: boolean;
  at: number;
  epoch: number;
  stopGeneration: number;
  [key: string]: unknown;
}

export interface ForegroundAnchorOptions {
  targetPos?: Vec3Like | null;
  itemNames?: Iterable<string> | null;
  provisional?: boolean;
}

export interface ReflexProposalLike {
  id?: string;
  args?: UnknownRecord | null;
  tier?: number;
  epoch?: number | null;
  stopGeneration?: number;
  sampleAt?: number | null;
  safeOnly?: boolean;
  ruleId?: string;
  silent?: boolean;
  urgent?: boolean;
  bypassWorkLeash?: boolean;
  preferCover?: boolean;
  hazard?: string | null;
  critical?: boolean;
  category?: string;
  kind?: string;
  postBreakVerification?: PostBreakVerification;
  targetId?: number | string | null;
  target?: string | null;
  stateSig?: string | null;
  regionKey?: string | null;
  waterRegionKey?: string | null;
  exitKey?: string | null;
  alternateExits?: AlternateVitalExit[] | null;
  item?: string | null;
  slot?: number | null;
  foodLevel?: number | null;
  radius?: number;
  dropPos?: { x?: number; y?: number; z?: number } | null;
  emptySlots?: number | null;
  dropSpawnKey?: string | number | null;
  dropApproach?: unknown;
  dropCapacity?: number | null;
  escalationReason?: string | null;
  reason?: string | null;
  rangedOrigins?: Vec3Like[] | unknown[];
  rangedCapable?: boolean;
  [key: string]: unknown;
}

export interface StampedReflexProposal extends ReflexProposalLike {
  pos?: Vec3Like;
  dimension?: string;
  profile?: string;
  sectionRev?: number;
  localSectionRev?: number;
}

export interface ReflexObservationMap extends Map<number, ReflexProposalLike> {
  threatSample?: UnknownRecord;
  pos?: Vec3Like;
  dimension?: string;
  profile?: string;
  localSectionRev?: number;
  sectionRev?: number;
  idleChoices?: Generator<ReflexProposalLike, void, unknown>;
  foregroundEating?: boolean;
  combatPrepActive?: boolean;
  deferToForegroundEscape?: boolean;
}

export interface ReflexLocomotionLike {
  bot: ReflexBotLike;
  t: TerrainViewLike;
  feet: Vec3Like;
  eye: (p?: Vec3Like) => Vec3Like;
  airSupply: () => number | null;
  oxygenLevel: () => number | null | undefined;
  waterCell: (p?: Vec3Like) => Vec3Like | null;
  stance: () => (Vec3Like & { recenter?: boolean }) | null;
  hazard: (opts?: { checkAir?: boolean; breathPlan?: () => BreathEscapePlan }) => string | null;
  findHazardExit: (hazard: string, excluded?: Set<string>) => { pos: Vec3Like; y: number; motion: string } | null;
}

export interface CombatEntitiesOptions {
  sightFilter?: ((entity: ReflexEntityLike, centerDistance: number) => boolean) | null;
  rawEntities?: ReadonlyArray<ReflexEntityLike> | null;
}

export interface ReflexContextInput {
  epoch?: number;
  stopGeneration?: number;
  reflexExitKey?: string;
  reflexHazard?: string;
  reflexIntent?: StampedReflexProposal | null;
  [key: string]: unknown;
}

export interface StartSmoothGazeOptions {
  targetId?: number | null;
  yaw?: number | null;
  pitch?: number | null;
  stepImmediately?: boolean;
  allowExpressLease?: boolean;
}

export interface ReflexEmitFn {
  (event: string, data: UnknownRecord): void;
}

export interface PlayerDistanceEntry {
  e: ReflexEntityLike;
  d: number;
}

export interface TrackedDropCandidate {
  id: number;
  item: string;
  count: number;
  nbt: unknown;
  distance: number;
  spawnSeq: unknown;
  pos: Vec3Like;
  [key: string]: unknown;
}

export interface CalmMaintenanceProposal {
  id: string;
  args: UnknownRecord;
  extra: ReflexProposalLike;
}

export type AddCandidateFn = (tier: number, id: string, args: UnknownRecord, extra?: ReflexProposalLike) => unknown;
