import type { FoodDefLike } from '../policies.js';
import type { CombatEvidenceRouter, CombatEvidenceSessionLike, CombatEvidenceTracker } from './evidence.js';
import type { UnreachableTargetCache } from './targeting.js';
import type {
  ActiveEatState,
  CombatAttemptRecord,
  CombatBotLike,
  CombatContact,
  CombatDecision,
  CombatEntityLike,
  CombatEpisodeStore,
  CombatItemLike,
  CombatLedgerLike,
  CombatTerrainLike,
  DamageWindowLike,
  EntitiesByNameLike,
  EquipmentMapLike,
  FootworkStep,
  FunctionalCombatItem,
  RangedWeaponChoice,
  RecentAttackersLike,
  StepEvaluator,
  ThreatSampleLike,
  UnreachableRecordOpts,
  Vec3Like,
} from './types.js';

export type {
  ActiveEatState,
  CombatAttemptRecord,
  CombatBotLike,
  CombatContact,
  CombatDecision,
  CombatEntityLike,
  CombatEpisodeStore,
  CombatEvidenceRouter,
  CombatEvidenceTracker,
  CombatItemLike,
  CombatLedgerLike,
  CombatTerrainLike,
  EntitiesByNameLike,
  EquipmentMapLike,
  FootworkStep,
  FunctionalCombatItem,
  RangedWeaponChoice,
  RecentAttackersLike,
  StepEvaluator,
  ThreatSampleLike,
  UnreachableTargetCache,
  Vec3Like,
};

export interface SelectCombatModeOptions {
  mode?: string;
  target?: CombatEntityLike | null;
  dist?: number;
  hasLos?: boolean;
  hasRangedWeapon?: boolean;
  hasAmmo?: boolean;
  targetUnreachable?: boolean;
}

export interface CombatModeSelection {
  mode: 'melee' | 'ranged' | 'blocked';
  reason: string;
}

export interface FindBestRangedWeaponOptions {
  bot?: CombatBotLike | null;
  ledger?: CombatLedgerLike | null;
  held?: CombatItemLike | null;
}

export interface CombatLeashLike {
  pos?: Vec3Like | null;
  radius?: number;
  dimension?: string | null;
  worldProfile?: string | null;
  profile?: string | null;
  kind?: string | null;
  epoch?: number | null;
  stopGeneration?: number | null;
}

export interface CombatPrepResultLike {
  ok: boolean;
  mutated?: boolean;
  completed?: readonly { op?: string }[];
  status?: string;
  effects?: string;
  dispatch?: string;
  reason?: string;
  prepFailedStep?: unknown;
}

export interface CombatActiveHoldLike {
  epoch?: number;
  hand?: number | string;
  slot?: number | null;
  itemName?: string | null;
  isBow?: boolean;
  quickBarSlot?: number | null;
  release?: () => unknown;
}

export interface CombatEncounterSessionLike extends CombatEvidenceSessionLike {
  attackers?: Map<number, { at: number; entity?: unknown }> | null;
  ownerAttackers?: Map<number, { at: number; ownerId?: number | null; ownerName?: string | null; entity?: unknown }> | null;
  attackSpeedAttr?: number | Record<string, unknown> | null;
  lastSwingAt?: number | null;
  lastEquipAt?: number | null;
  _combatEpisodeStore?: unknown;
  combatPrepActive?: boolean;
  shieldRaised?: boolean;
  shieldRaisedAt?: number | null;
  shieldWarmupMs?: number;
  entitySpawnKeys?: { get: (id: number) => string | undefined } | null;
  absorption?: number;
  damageTracker?: { snapshot: (now: number) => DamageWindowLike } | null;
  lastThreatSample?: ThreatSampleLike | Record<string, unknown> | null;
}

export interface CombatEncounterAutonomyLike {
  combatEpisodeStore?: CombatEpisodeStore;
  unreachableCache?: UnreachableTargetCache;
  combatRecovering?(epoch: number, generation: number): boolean;
  attachCombat?(owner: EncounterFightHandle): (() => void) | void;
  recordCombatRecovery?(recovering: boolean, epoch: number, generation: number): void;
  recordUnreachableTarget?(opts: UnreachableRecordOpts): unknown;
}

export interface CombatEncounterDriverLike {
  session?: CombatEncounterSessionLike | null;
  epoch?: number;
  stopGeneration?: number;
  data?: {
    entitiesByName?: EntitiesByNameLike;
    foodsByName?: Record<string, FoodDefLike | undefined>;
  } | null;
  profile?: {
    name?: string | null;
    defensiveEditAllowance?: number;
  } | null;
  ledger?: CombatLedgerLike | null;
  autonomy?: CombatEncounterAutonomyLike | null;
  combatStepEvaluator?: StepEvaluator;
  _activeHold?: CombatActiveHoldLike | null;
  _hostArbiter?: {
    revoking?: boolean;
    lease?: { signal?: AbortSignal; epoch?: number } | null;
  } | null;
  controls?: { signal?: AbortSignal } | null;
  stopLatch?: { halted?: boolean } | null;
  worldQuery?: {
    localSectionRev?(pos: Vec3Like, radius?: number): number;
    sectionRev?: number;
  } | null;
  on?(event: string, listener: (packet: unknown) => void): unknown;
  off?(event: string, listener: (packet: unknown) => void): unknown;
  activeLeash?(bot: CombatBotLike): CombatLeashLike | null | undefined;
  authoritativeItems?(bot: CombatBotLike): CombatItemLike[];
  recentAttackers?(session: CombatEncounterSessionLike, bot: CombatBotLike, now: number): RecentAttackersLike;
  executePrepSteps?(
    op: CombatEncounterOpLike,
    steps: readonly unknown[],
    opts?: { defaultEntity?: CombatEntityLike | null },
  ): Promise<CombatPrepResultLike>;
  equip(item: CombatItemLike, op: CombatEncounterOpLike): Promise<unknown>;
  _unequipHand?(op: CombatEncounterOpLike): Promise<unknown>;
  terrain?(): CombatTerrainLike | null | undefined;
  geometry(): {
    entityDistance(pose: unknown, entity: CombatEntityLike): { distance: number; visible: boolean };
  };
  workPose(): unknown;
  itemCooldownRemainingMs?(name: string, now: number): number;
  ownAirSupply?(bot: CombatBotLike): number | null | undefined;
  v5Use(args: Record<string, unknown>, op: CombatEncounterOpLike): Promise<unknown>;
  markRelated?(entity: CombatEntityLike): void;
  aimOnWire?(targetPt: Vec3Like, op: CombatEncounterOpLike): Promise<unknown>;
}

export interface CombatMutationRecordLike {
  markInput(): void;
  beginMutation(meta: { kind: string; slot: number | null }): unknown;
  confirmMutation(token: unknown): void;
  rejectMutation(token: unknown, reason: string): void;
}

export interface CombatEncounterOpLike {
  bot: CombatBotLike;
  guard: () => void;
  signal: AbortSignal;
  epoch: number;
  stopGeneration?: number;
  deadline?: number;
  isReflex?: boolean;
  mutationRecord?: CombatMutationRecordLike | null;
  markFirstInput?: () => void;
  _mutated?: boolean;
  _dispatched?: boolean;
  _onDispatched?: () => void;
  [key: string]: unknown;
}

export interface CombatEncounterOptions {
  radius?: number;
  maxHits?: number;
  mode?: string;
  timeoutMs?: number;
  entityId?: number | string | null;
  targetId?: number | string | null;
  reflexTargetId?: number | string | null;
  target?: string | null;
  leash?: CombatLeashLike | null;
  stepEvaluator?: StepEvaluator;
  prep?: readonly unknown[];
  itemRef?: unknown;
  enableCombatEat?: boolean;
  defensiveEditAllowance?: number;
  recentAttackers?: RecentAttackersLike;
  ownerDefense?: boolean;
  bypassWorkLeash?: boolean;
}

export interface CombatEncounterConstructorInput {
  driver?: CombatEncounterDriverLike;
  op?: CombatEncounterOpLike;
  opts?: CombatEncounterOptions;
  clock?: () => number;
  waitTick?: (signal?: AbortSignal) => Promise<unknown>;
}

export type CombatBotWithEntity = CombatBotLike & {
  entity: CombatEntityLike & { position: Vec3Like };
};

export interface EncounterPreviewDecision extends CombatDecision {
  live: CombatEntityLike | null;
  mode: CombatModeSelection | null;
  rangedWeapon: RangedWeaponChoice | null;
  food: FunctionalCombatItem | null;
  terrain: CombatTerrainLike | null | undefined;
  localSectionRev: number;
}

export interface EncounterFightHandle {
  epoch: number;
  generation: number;
  tracker: CombatEvidenceRouter;
  closed: Set<number | string>;
  preview: () => EncounterPreviewDecision | null;
}

export interface RangedDebitPool {
  read: () => number | null;
  count: number | null;
  pending: unknown[];
}

export interface RangedDebitTracker {
  close: () => void;
  dispatch: (weapon: CombatItemLike | null | undefined, loaded: boolean, send: () => unknown) => unknown;
}

export interface ExecuteRangedCycleInput {
  bot: CombatBotWithEntity;
  driver: CombatEncounterDriverLike;
  guard: () => void;
  deadline: number;
  epoch: number;
  live: CombatEntityLike & { id: number | string; position: Vec3Like };
  weaponItem: CombatItemLike | null | undefined;
  tracker: CombatEvidenceTracker;
  tick: () => Promise<void>;
  recordInput: () => void;
  rangedDebits: RangedDebitTracker | null;
  shouldYield: () => boolean;
}

export type RangedCycleResult =
  | { fired: true; attempt: CombatAttemptRecord; flightMs: number }
  | { fired: false; retry?: boolean; blockedReason?: string; canFallbackMelee?: boolean };

export type EncounterActiveEat = ActiveEatState & {
  controller: AbortController;
  work?: Promise<void>;
};

export interface EncounterInventoryView {
  getItems: () => CombatItemLike[];
  currentHeld: () => CombatItemLike | null;
  weaponName: () => string | null;
  slotRev: () => number;
  offhandShield: () => boolean;
  handSlotOf: () => number | null;
}
