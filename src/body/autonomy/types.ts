/**
 * Pure leaf domain types for the autonomy stack, stop latch, anchor leash,
 * backoff ledger, and arbitration policies. Zero module imports to guarantee
 * zero cycles in the dependency graph.
 */

export interface Point3D {
  x: number;
  y: number;
  z: number;
}

export interface Point3DLike {
  x?: number;
  y?: number;
  z?: number;
}

export type AnchorKind = 'work' | 'base';

export type ReadinessState = 'available' | 'recovering';

export type HaltOrigin = 'none' | 'tool_stop' | 'owner_chat';

export interface ActiveReflexLeaseLike {
  epoch?: unknown;
  signal?: { aborted?: boolean } | null;
  jobId?: string;
  tier?: number;
  action?: string | null;
  hazard?: string | null;
  target?: unknown;
}

export interface ActiveReflexSnapshot {
  tier: number | undefined;
  action: string | null | undefined;
  hazard: unknown;
  target: unknown;
}

export interface StopLatchOptions {
  clock?: () => number;
  halted?: boolean;
  autonomyMode?: string | null;
  haltOrigin?: string;
  haltQuerySeq?: number | null;
}

export interface StopLatchStopOptions {
  origin?: string;
  querySeq?: number | null;
}

export interface StopLatchSnapshot {
  autonomyMode: string;
  haltOrigin: string;
  haltQuerySeq: number | null;
  lastStopAt: number;
  stopGeneration: number;
  halted: boolean;
  haltedAt: number | null;
  cognitiveAllowed: boolean;
}

export interface StopLatchHostLike {
  readonly stopGeneration: number;
  readonly halted: boolean;
  readonly _lifecycleSeq?: number;
  readonly _commandSeq?: number;
}

export interface AnchorEntry {
  worldProfile: string | null;
  profile?: string | null;
  dimension: string | null;
  epoch: number | null | undefined;
  stopGeneration: number;
  pos: Point3D;
  radius: number;
  source: string;
  [key: string]: unknown;
}

export interface AnchorInput {
  pos?: Point3DLike | null;
  x?: number;
  y?: number;
  z?: number;
  radius?: number | null;
  worldProfile?: string | null;
  profile?: string | null;
  dimension?: string | null;
  epoch?: number | null;
  stopGeneration?: number;
  source?: string;
}

export interface AnchorMeta {
  lifecycleSeq: number;
  commandSeq: number;
}

export interface LeashEntry extends AnchorEntry {
  kind: AnchorKind;
}

export interface LeashLike {
  kind?: string | null;
  pos?: Point3DLike | null;
  radius?: number;
}

export interface LeashScope {
  profile?: string | null;
  dimension?: string | null;
  epoch?: number | null;
  stopGeneration?: number | null;
}

export interface ClearWorkStateOptions {
  clearAnchor?: boolean;
  clearBlocked?: boolean;
}

export interface ReturnIntent {
  anchorKind: AnchorKind;
  anchorPos: Point3D;
  radius: number;
  epoch: number | null | undefined;
  stopGeneration: number | undefined;
  profile: string | null;
  dimension: string | null;
  lifecycleSeq: number;
  commandSeq: number;
  armedAt: number | undefined;
  threatClearedAt: number | null;
  inProgress: boolean;
  [key: string]: unknown;
}

export interface BlockedReturn {
  anchorKind: AnchorKind | string | null;
  cellKey: string | null;
  sectionRev: number;
  epoch: number | null | undefined;
  until: number;
}

export interface ArmReturnIntentOptions {
  now?: number;
  epoch?: number | null;
  stopGeneration?: number;
  profile?: string | null;
  dimension?: string | null;
}

export interface DamageEventLike {
  at: number;
  amount: number;
  cause?: string | null;
}

export interface DamageWindowLike {
  lastDamageAt?: number | null;
  lastNonDrowningDamageAt?: number | null;
  lastHostileDamageAt?: number | null;
  totalLoss?: number;
  hostileLoss?: number;
  events?: readonly DamageEventLike[];
  entries?: readonly DamageEventLike[];
}

export interface VitalObsLike {
  hazard?: string | null;
  critical?: boolean;
  oxygen?: number | null;
  airSupply?: number | null;
  alternateExits?: AlternateExitLike[] | null;
}

export interface AlternateExitLike {
  to?: Point3DLike | null;
  pos?: Point3DLike | null;
  x?: number;
  y?: number;
  z?: number;
  exitKey?: string | null;
  regionKey?: string | null;
  waterRegionKey?: string | null;
  stateSig?: string | number | null;
}

export interface ThreatEntityLike {
  id?: number | string | null;
  name?: string;
  pos?: Point3D | null;
  position?: Point3D | null;
  hasLineOfSight?: boolean;
  los?: boolean;
  geometry?: { visible?: boolean | null } | null;
}

export interface ThreatSampleScopeLike {
  epoch?: number | null;
  profile?: string | null;
  dimension?: string | null;
  localSectionRev?: number | null;
  sectionRev?: number | null;
}

export interface CombatContextLike {
  kit?: CombatKitLike | null;
  items?: unknown[];
  terrain?: unknown;
  [key: string]: unknown;
}

export interface ThreatSampleLike {
  pos?: Point3D | null;
  hp?: number;
  health?: number;
  food?: number;
  armor?: number;
  toughness?: number;
  sampleAt?: number;
  threats?: ThreatEntityLike[];
  damageWindow?: DamageWindowLike | null;
  scope?: ThreatSampleScopeLike | null;
  weapon?: { name?: string | null } | null;
  equipment?: Record<string, unknown> | null;
  shield?: { equipped?: boolean; raised?: boolean } | null;
  combatContext?: CombatContextLike | null;
  [key: string]: unknown;
}

export interface CombatKitLike {
  scaffoldBlocks?: number;
  hasWeapon?: boolean;
  equipped?: boolean;
  armorPoints?: number;
  toughness?: number;
  [key: string]: unknown;
}

export interface CandidateArgsLike {
  to?: Point3DLike | null;
  pos?: Point3DLike | null;
  awayFrom?: Point3DLike | null;
  from?: Point3DLike | null;
  distance?: number;
  range?: number;
  route?: string;
  maxBreak?: number;
  maxPlace?: number;
  timeoutMs?: number;
  entityId?: number | string | null;
  targetId?: number | string | null;
  target?: string | null;
  targetPos?: Point3DLike | null;
  dropPos?: Point3DLike | null;
  held?: string | null;
  hand?: string | null;
  item?: string | null;
  holdMs?: number;
  mode?: string;
  reason?: string;
  rangedOrigins?: unknown[];
  allowParkour?: boolean;
  allowLongParkour?: boolean;
  via?: string;
  gesture?: string;
  [key: string]: unknown;
}

export interface AutonomyCandidate {
  kind?: string;
  ruleId?: string;
  tier?: number;
  id?: string;
  action?: string | null;
  args?: CandidateArgsLike | null;
  hazard?: string | null;
  safeOnly?: boolean;
  allowEdit?: boolean;
  nonPreemptible?: boolean;
  urgent?: boolean;
  lifeSaving?: boolean;
  threatLevel?: string;
  silent?: boolean;
  critical?: boolean;
  reason?: string | null;
  escalationReason?: string | null;
  targetId?: number | string | null;
  target?: string | null;
  targetPos?: Point3DLike | null;
  dropPos?: Point3DLike | null;
  emptySlots?: number | null;
  dropSpawnKey?: string | number | null;
  dropApproach?: unknown;
  dropCapacity?: number | null;
  item?: string | null;
  slot?: number | null;
  foodLevel?: number | null;
  pos?: Point3DLike | null;
  localSectionRev?: number | null;
  sectionRev?: number | null;
  epoch?: number | null;
  stopGeneration?: number;
  sampleAt?: number | null;
  regionKey?: string | null;
  waterRegionKey?: string | null;
  exitKey?: string | null;
  stateSig?: string | null;
  alternateExits?: AlternateExitLike[] | null;
  rangedOrigins?: unknown[];
  rangedCapable?: boolean;
  bypassWorkLeash?: boolean;
  leashMargin?: number;
  projectedPathRadius?: number;
  radius?: number;
  anchorKind?: AnchorKind;
  anchorPos?: Point3D;
  leashRadius?: number;
  threatAssessment?: unknown;
  [key: string]: unknown;
}

export interface AutonomyRejected {
  ruleId?: string;
  tier?: number;
  reason: string;
  targetId?: number | string | null;
  anchorKind?: string;
  hazard?: string | null;
  regionKey?: string;
  exitKey?: string;
  stateSig?: string;
}

export interface PostThreatReturnProposal {
  kind: 'autonomy_proposal';
  ruleId: 'post_threat_return';
  tier: number;
  id: 'mc.move';
  action: 'mc.move';
  args: {
    to: Point3D;
    range: number;
    route: 'safe';
    maxBreak: 0;
    maxPlace: 0;
    timeoutMs: 6000;
  };
  safeOnly: true;
  allowEdit: false;
  anchorKind: AnchorKind;
  anchorPos: Point3D;
  leashRadius: number;
  epoch: number | null | undefined;
  stopGeneration: number;
  sampleAt: number | null;
  [key: string]: unknown;
}

export interface AutonomyObservationBase {
  pos?: Point3DLike | null;
  hp?: number;
  health?: number;
  food?: number;
  oxygen?: number | null;
  airSupply?: number | null;
  armor?: number;
  toughness?: number;
  dead?: boolean;
  inThreat?: boolean;
  vital?: VitalObsLike | null;
  threats?: ThreatEntityLike[];
  damageWindow?: DamageWindowLike | null;
  threatSample?: ThreatSampleLike | null;
  combatContext?: CombatContextLike | null;
  combatEscalation?: boolean;
  combatPrepActive?: boolean;
  weapon?: { name?: string | null } | null;
  equipment?: Record<string, unknown> | null;
  shield?: { equipped?: boolean; raised?: boolean } | null;
  hasRangedWeapon?: boolean;
  hasAmmo?: boolean;
  underGeared?: boolean;
  emptySlots?: number | null;
  sampleAt?: number;
  now?: number;
  epoch?: number | null;
  stopGeneration?: number;
  profile?: string | null;
  worldProfile?: string | null;
  dimension?: string | null;
  localSectionRev?: number | null;
  sectionRev?: number | null;
  terrainRev?: number | null;
  waterFlowSig?: string | number | null;
  flowSig?: string | number | null;
  waterFlowRev?: string | number | null;
  regionKey?: string | null;
  waterRegionKey?: string | null;
  exitKey?: string | null;
  stateSig?: string | number | null;
  alternateExits?: AlternateExitLike[] | null;
  activeSlotTier?: number | null;
  currentOwnerTier?: number | null;
  foregroundActive?: boolean;
  foregroundEating?: boolean;
  deferToForegroundEscape?: boolean;
  newCommand?: boolean;
  explicitTaskResume?: boolean;
  _allowExistingInProgress?: boolean;
  stableWindowMs?: number;
  returnRange?: number;
  forceReturn?: boolean;
  threatClearedAt?: number;
  lastThreatAt?: number;
  hasThreatHistory?: boolean;
  returnBlocked?: boolean;
  returnRouteSafe?: boolean;
  safeRouteAvailable?: boolean;
  routeSafe?: boolean;
  leashMargin?: number;
  projectedPathRadius?: number;
  retreatPathExceedsLeash?: boolean;
  approachBlocked?: boolean;
  primaryUnreachable?: boolean;
  unreachableTargetKeys?: readonly string[] | ReadonlySet<string> | null;
  unreachableTarget?: Record<string, unknown> | null;
  unreachableCache?: UnreachableTargetCacheLike | null;
  approachResult?: {
    reached?: boolean;
    target?: unknown;
    targetPos?: Point3DLike | null;
    reason?: string;
  } | null;
  idleChoices?: Iterable<AutonomyCandidate>;
}

export interface AutonomyObservation extends AutonomyObservationBase {
  [key: string]: unknown;
}

export type AutonomyObservationInput =
  | AutonomyObservation
  | (ReadonlyMap<number, unknown> & AutonomyObservationBase);

export interface UnreachableTargetCacheLike {
  record(entry?: object): unknown;
  isUnreachable(opts?: object): boolean;
  clear(): void;
}

export interface AnchorLeashHost {
  readonly epoch: number | null;
  readonly worldProfile: string | null;
  readonly dimension: string | null;
  readonly stopLatch: StopLatchHostLike;
  readonly readinessState: string;
  syncExternalSignals(obs: AutonomyObservationInput | null | undefined): void;
}

export interface BackoffLedgerHost {
  readonly epoch: number | null;
  readonly stopLatch: StopLatchHostLike;
}

export interface VitalExitBackoffEntry {
  hazard: string | null;
  regionKey: string;
  exitKey: string;
  stateSig: string;
  epoch: number | null;
  stopGeneration: number;
  failures: number;
  lastFailedAt: number;
  until: number;
  reason: string;
  threw: boolean;
}

export interface BreathRefugeEntry {
  epoch: number | null;
  regionKey: string;
  until: number;
}

export interface LastVitalProposal {
  hazard: string | null;
  regionKey: string;
  exitKey: string;
  stateSig: string;
  epoch: number | null;
  stopGeneration: number;
}

export interface DropBackoffEntry {
  dropId: number | string;
  dropSpawnKey: string | number | null;
  dropApproach: unknown;
  dropCapacity: number | null;
  dimension: string | null;
  dropPos: Point3D | null;
  emptySlots: number | null;
  epoch: number | null;
  stopGeneration: number;
  blockedAt: number;
  until: number;
  reason: string;
}

export interface MaintenanceBackoffEntry {
  ruleId: string;
  epoch: number | null;
  stopGeneration: number;
  item: string | null;
  slot: number | null;
  foodLevel: number | null;
  failures: number;
  lastFailedAt: number;
  until: number;
  reason: string;
  threw: boolean;
}

export interface RetreatBlockEntry {
  epoch: number | null;
  sectionRev: number;
  cellKey: string | null;
  pos?: Point3D | null;
  safeBlocked: boolean;
  wildernessBlocked: boolean;
  blockedAt: number;
  until: number;
}

export interface VitalExitBackoffQuery {
  hazard?: string | null;
  regionKey?: string | null;
  exitKey?: string | null;
  stateSig?: string | null;
  epoch?: number | null;
  now?: number;
}

export interface ResolveVitalExitOptions {
  obs?: AutonomyObservationInput | null;
  pos?: Point3DLike | null;
  sectionRev?: number | null;
  epoch?: number | null;
  now?: number;
}

export interface ResolveVitalExitResult {
  accepted: boolean;
  intent: AutonomyCandidate | null;
  rejectedInfo?: {
    hazard: string | null;
    regionKey: string;
    exitKey: string;
    stateSig: string;
  };
}

export interface DropBackoffOptions {
  dropId?: number | string | null;
  dropPos?: Point3DLike | null;
  emptySlots?: number | null;
  dropSpawnKey?: string | number | null;
  dropApproach?: unknown;
  dropCapacity?: number | null;
  dimension?: string | null;
  epoch?: number | null;
  stopGeneration?: number;
  now?: number;
  reason?: string | null;
}

export interface MaintenanceBackoffQuery {
  ruleId?: string | null;
  item?: string | null;
  slot?: number | null;
  foodLevel?: number | null;
  epoch?: number | null;
  now?: number;
}

export interface RetreatOutcomeOptions {
  route?: string;
  reached?: boolean;
  pos?: Point3DLike | null;
  localSectionRev?: number | null;
  sectionRev?: number | null;
  epoch?: number | null;
  now?: number;
}

export interface SectionRevInput {
  localSectionRev?: number | null;
  sectionRev?: number | null;
}

export interface ActiveEatWindow {
  startedAt: number;
  until: number;
  epoch: number | null;
  stopGeneration: number;
}

export interface RecoveryAnchor {
  kind: string;
  pos: Point3D;
  radius: number;
  epoch: number | null;
}

export interface CombatRecoveryState {
  epoch: number | null;
  generation: number;
}

export interface KnockbackWaitHint {
  knockbackWaitMs: number;
  at: number;
  epoch: number | null;
}

export interface AutonomyRuleInput {
  id?: string;
  tier?: number;
  evaluate?: (obs: AutonomyObservationInput) => unknown;
}

export interface AutonomyRuleEntry {
  id: string;
  tier: number;
  evaluate: (obs: AutonomyObservationInput) => unknown;
  seq: number;
}

export interface CombatOwnerLike {
  epoch?: number | null;
  generation?: number;
  preview(): unknown;
}

export interface ReadinessAnchorInput {
  kind?: string;
  pos?: Point3DLike | null;
  x?: number;
  y?: number;
  z?: number;
  radius?: number;
}

export interface SetReadinessOptions {
  reason?: string | null;
  anchor?: ReadinessAnchorInput | null;
  at?: number;
}

export interface SetEpochOptions {
  now?: number;
  respawnPos?: Point3DLike | null;
  pos?: Point3DLike | null;
  radius?: number;
}

export interface BeginActiveEatOptions {
  startedAt?: number;
  holdMs?: number;
  epoch?: number | null;
  stopGeneration?: number;
}

export interface ReflexOutcomeResultLike {
  status?: string | null;
  reason?: string | null;
  hazard?: string | null;
  reached?: boolean;
  escaped?: boolean;
  collected?: boolean;
  targetId?: number | string | null;
  dropPos?: Point3DLike | null;
  emptySlots?: number | null;
  vitalOutcome?: string | null;
  breathable?: boolean;
  switchedHazard?: boolean;
  postBreakVerification?: { breathRecovered?: boolean } | null;
  [key: string]: unknown;
}

export interface ReflexOutcomeInput {
  action?: string | null;
  id?: string | null;
  tier?: number | null;
  status?: string | null;
  reason?: string | null;
  hazard?: string | null;
  exitKey?: string | null;
  regionKey?: string | null;
  waterRegionKey?: string | null;
  stateSig?: string | null;
  threw?: boolean;
  error?: { message?: string } | Error | null;
  err?: { message?: string } | Error | null;
  now?: number;
  at?: number;
  epoch?: number | null;
  stopGeneration?: number;
  args?: CandidateArgsLike | null;
  result?: ReflexOutcomeResultLike | null;
  pos?: Point3DLike | null;
  localSectionRev?: number | null;
  sectionRev?: number | null;
  ruleId?: string | null;
  targetId?: number | string | null;
  dropPos?: Point3DLike | null;
  emptySlots?: number | null;
  item?: string | null;
  slot?: number | null;
  foodLevel?: number | null;
  dropSpawnKey?: string | number | null;
  dropApproach?: unknown;
  dropCapacity?: number | null;
  dimension?: string | null;
  preempted?: boolean;
  hitsDealt?: number;
  shotsFired?: number;
  knockbackWaitMs?: number | null;
}

export interface AutonomyEvaluateOptions {
  obs?: AutonomyObservationInput;
  sampleAt?: number;
  epoch?: number | null;
  stopGeneration?: number | null;
  activeSlotTier?: number | null;
  currentOwnerTier?: number | null;
  activeSlotNonPreemptible?: boolean;
  foregroundActive?: boolean;
}

export interface AutonomyProposal extends AutonomyCandidate {
  kind: 'autonomy_proposal';
  ruleId: string;
  tier: number;
  action: string | null;
  args: CandidateArgsLike | null;
  hazard: string | null;
  safeOnly: boolean;
  nonPreemptible: boolean;
  sampleAt: number | null;
  epoch: number | null;
  stopGeneration: number;
}

export type AutonomyEvaluateResult =
  | {
      accepted: true;
      proposal: AutonomyProposal;
      preempts: boolean;
      preemptedTier: number | null;
      epoch: number | null;
      stopGeneration: number;
      rejected: AutonomyRejected[];
    }
  | {
      accepted: false;
      proposal: null;
      candidate?: AutonomyCandidate;
      preempts?: false;
      reason: string;
      rejected?: AutonomyRejected[];
    };
