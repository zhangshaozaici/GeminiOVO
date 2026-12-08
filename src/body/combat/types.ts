import type { EntityMetadataSchemaLookup } from '../../contracts/index.js';
import type { EntityPolicyTarget } from '../../policy/entity-policy.js';
import type { MineflayerBotLike } from '../protocol/types.js';

export interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

export interface PartialVec3Like {
  x?: number;
  y?: number;
  z?: number;
}

export type AabbBoxTuple = [number, number, number, number, number, number];

export interface EnchantEntryLike {
  name?: string | null;
  id?: string | number | null;
  lvl?: number | null;
  level?: number | null;
}

// Type alias (not interface) so the shape carries an implicit string index signature and
// stays assignable to the `UnknownRecord`-based inventory item inputs.
export type CombatItemLike = {
  name?: string | null;
  count?: number | null;
  slot?: number | null;
  type?: number | string | null;
  itemId?: number | string | null;
  damage?: number | null;
  durability?: number | null;
  durabilityUsed?: number | null;
  remainingDurability?: number | null;
  maxDurability?: number | null;
  armorPoints?: number | null;
  armorToughness?: number | null;
  charged?: boolean | null;
  enchants?: readonly EnchantEntryLike[] | null;
  nbt?: unknown;
};

export type FunctionalCombatItem = CombatItemLike & { name: string };

export type ArmorSlotName = 'head' | 'torso' | 'legs' | 'feet';

export type EquipmentEntryLike = CombatItemLike | string | null | undefined;

export interface EquipmentMapLike {
  head?: EquipmentEntryLike;
  helmet?: EquipmentEntryLike;
  torso?: EquipmentEntryLike;
  chest?: EquipmentEntryLike;
  chestplate?: EquipmentEntryLike;
  legs?: EquipmentEntryLike;
  leggings?: EquipmentEntryLike;
  feet?: EquipmentEntryLike;
  boots?: EquipmentEntryLike;
  hand?: EquipmentEntryLike;
  mainhand?: EquipmentEntryLike;
  offhand?: EquipmentEntryLike;
  'off-hand'?: EquipmentEntryLike;
}

export interface EntityAttributeModifierLike {
  operation?: number;
  amount?: number;
}

export interface EntityAttributeLike {
  value?: number;
  modifiers?: readonly EntityAttributeModifierLike[] | null;
}

export interface EntityGeometryLike {
  visible?: boolean | null;
  distance?: number | null;
  reachDistance?: number | null;
  centerDistance?: number | null;
}

export interface CombatEntityLike extends EntityPolicyTarget {
  spawnKey?: string | null;
  velocity?: Vec3Like | null;
  eyeHeight?: number;
  yaw?: number;
  pitch?: number;
  onGround?: boolean;
  isInWater?: boolean;
  isOnFire?: boolean;
  absorption?: number;
  attributes?: Record<string, unknown> | null;
  effects?: unknown;
  heldItem?: EquipmentEntryLike;
  hand?: EquipmentEntryLike;
  mainhand?: EquipmentEntryLike;
  offhand?: EquipmentEntryLike;
  equipment?: readonly EquipmentEntryLike[] | EquipmentMapLike | Record<string, unknown> | null;
  isRanged?: boolean;
  ranged?: boolean;
  rangedLos?: boolean;
  hasLineOfSight?: boolean;
  lineOfSight?: boolean;
  los?: boolean;
  geometry?: EntityGeometryLike | null;
  distance?: number;
  dist?: number;
  reachDistance?: number;
  stanceReachable?: boolean;
  lastDamageAt?: number;
  nextAttackAt?: number;
  pierceLevel?: number;
  drawing?: boolean;
  chargingCrossbow?: boolean;
  drinking?: boolean;
  diving?: boolean;
  ignited?: boolean;
  is_ignited?: boolean;
  powered?: boolean;
  is_powered?: boolean;
  swell_dir?: number;
  creeperState?: number;
  fusing?: boolean;
  fuseActive?: boolean;
  swelling?: boolean;
  fuseProgress?: number;
  fuse?: number;
  fuseTicks?: number;
  inGround?: boolean;
  shooterId?: number | string | null;
  ownerId?: number | string | null;
  sourceId?: number | string | null;
}

export type EntitiesByNameLike = Record<
  string,
  { type?: string; category?: string; metadataKeys?: readonly string[] } | undefined
>;

export type MetadataLookupLike = EntityMetadataSchemaLookup | EntitiesByNameLike;

export type EntityCollectionLike =
  | readonly (CombatEntityLike | null | undefined)[]
  | ReadonlyMap<unknown, CombatEntityLike | null | undefined>
  | Readonly<Record<string, CombatEntityLike | null | undefined>>
  | null
  | undefined;

export type RecentAttackersLike =
  | ReadonlySet<unknown>
  | ReadonlyMap<unknown, unknown>
  | readonly unknown[]
  | Readonly<Record<string, unknown>>
  | null
  | undefined;

export interface StatusEffectEntry {
  amplifier: number;
  duration: number;
}

export type StatusEffectsMap = Record<string, StatusEffectEntry>;

export interface DamageWindowEventLike {
  at: number;
  amount: number;
  hpLoss?: number;
  absorptionLoss?: number;
  hpAfter?: number;
  sourceId?: number | string | null;
  cause?: string | null;
}

export interface DamageWindowLike {
  windowMs?: number;
  totalLoss?: number;
  hostileLoss?: number;
  lastDamageAt?: number | null;
  lastNonDrowningDamageAt?: number | null;
  lastHostileDamageAt?: number | null;
  events?: readonly DamageWindowEventLike[];
}

export interface HostileProjectileLike {
  id?: number | string | null;
  name: string;
  pos: Vec3Like;
  velocity?: Vec3Like | null;
  speed?: number;
  dist?: number;
  etaMs?: number | null;
  blockable?: boolean;
  piercing?: boolean;
  pierceLevel?: number;
  shooterId?: number | string | null;
}

export interface HazardCloudLike {
  id?: number | string | null;
  name?: string;
  pos: Vec3Like;
  radius?: number;
  inside?: boolean;
}

export interface CombatTerrainCellLike {
  loaded?: boolean;
  fenced?: boolean;
  isHazard?: boolean;
  isWater?: boolean;
  isWaterVolume?: boolean;
  isWaterlogged?: boolean;
  isLava?: boolean;
  isIce?: boolean;
  isSolidFloor?: boolean;
  name?: string;
  shapes?: readonly (readonly number[])[];
}

// Type alias (not interface) so the shape stays assignable to Record<string, unknown> terrain inputs.
export type CombatTerrainLike = {
  clearRay?: (from: Vec3Like, to: Vec3Like) => boolean;
  at?: (pos: Vec3Like) => CombatTerrainCellLike;
  atXYZ?: (x: number, y: number, z: number) => CombatTerrainCellLike;
};

export interface ShieldStateLike {
  equipped?: boolean;
  raised?: boolean;
}

export interface WeaponSampleLike {
  name?: string | null;
  slot?: number | null;
  cooldownMs?: number;
  attackSpeedAttr?: number | null;
}

export interface ThreatScopeLike {
  epoch?: number | null;
  dimension?: string | null;
  localSectionRev?: number | null;
  sectionRev?: number | null;
}

export interface ThreatSampleLike {
  scope?: ThreatScopeLike | null;
  sampleAt?: number | null;
  stopGeneration?: number | null;
  pose?: { feet?: Vec3Like | null } | null;
  pos?: Vec3Like | null;
  hp?: number | null;
  health?: number | null;
  absorption?: number | null;
  food?: number | null;
  armor?: number | null;
  toughness?: number | null;
  equipment?: EquipmentMapLike | Record<string, unknown> | null;
  attributes?: Record<string, unknown> | null;
  shield?: ShieldStateLike | null;
  weapon?: WeaponSampleLike | null;
  damageWindow?: DamageWindowLike | null;
  threats?: readonly CombatEntityLike[] | null;
  recentAttackers?: RecentAttackersLike;
  projectiles?: readonly HostileProjectileLike[] | null;
  clouds?: readonly HazardCloudLike[] | null;
  effects?: unknown;
  localSectionRev?: number | null;
  airSupply?: number | null;
}

export interface HostileDpsProfile {
  rawHit: number;
  rate: number;
  ranged?: boolean;
  ignoresArmor?: boolean;
  bypassDps?: number;
  axeBreaker?: boolean;
  knockback?: number;
  sonicBoom?: boolean;
  sonicHit?: number;
  sonicRate?: number;
}

export interface AttackProfile extends HostileDpsProfile {
  ranged: boolean;
  reach: number;
  closingSpeed: number;
  rangedRange: number;
  unblockable: boolean;
  axeBreaker: boolean;
  knockback: number;
}

export interface CreeperFuseSignal {
  active: boolean;
  ignited: boolean;
  powered: boolean;
  radius: number;
}

export interface CreeperFuseState extends CreeperFuseSignal {
  ticks: number;
  remainingMs: number;
}

export interface CombatContact {
  entity: CombatEntityLike;
  pos: Vec3Like | null;
  dist: number;
  reach: number;
  los: boolean;
  losKnown?: boolean;
  losConfirmed?: boolean;
  threatLos: boolean;
  rangedLos: boolean;
  profile: AttackProfile;
  fuse: CreeperFuseState | null;
  drawing: boolean;
  drinking: boolean;
  diving: boolean;
  tier: number;
  huntOnly: boolean;
}

export interface CreeperFuseContact extends CombatContact {
  pos: Vec3Like;
  fuse: CreeperFuseState;
}

export interface ProjectileImpactSource {
  entity: { id?: number | string | null };
  pos: Vec3Like;
  projectile: HostileProjectileLike;
}

export interface HazardCloudImpactSource {
  entity: { id?: number | string | null };
  pos: Vec3Like;
  cloud: HazardCloudLike;
}

export interface MeleeOrFuseImpactSource extends CombatContact {
  pos: Vec3Like;
}

export type CombatImpact =
  | {
      kind: 'creeper_fuse';
      ms: number;
      damage: number;
      source: CreeperFuseContact;
      blockable: boolean;
    }
  | {
      kind: 'sonic_boom';
      ms: number;
      damage: number;
      source: MeleeOrFuseImpactSource;
      blockable: boolean;
    }
  | {
      kind: 'melee';
      ms: number;
      damage: number;
      source: MeleeOrFuseImpactSource;
      blockable: boolean;
    }
  | {
      kind: 'projectile';
      ms: number;
      damage: number;
      source: ProjectileImpactSource;
      blockable: boolean;
    }
  | {
      kind: 'hazard_cloud';
      ms: number;
      damage: number;
      source: HazardCloudImpactSource;
      blockable: boolean;
    };

export interface ImpactPressure {
  nearby: CombatImpact[];
  burstDamage: number;
  sustainedDamage: number;
  lethalImpact: CombatImpact | null;
  ranged: CombatContact[];
  melee: CombatContact[];
  sourceCount: number;
  outmatched: boolean;
}

export interface UnreachableEntry {
  key: string;
  defenderStanceCell: string | null;
  targetCell: string | null;
  sectionRev: number;
  epoch: number;
  reason: string;
  recordedAt: number;
}

export interface UnreachableQueryOpts {
  target?: CombatEntityLike | string | null;
  targetPos?: Vec3Like | null;
  defenderPos?: Vec3Like | null;
  localSectionRev?: number | null;
  sectionRev?: number | null;
  epoch?: number | null;
  attackReach?: number;
  now?: number;
}

export interface UnreachableRecordOpts extends UnreachableQueryOpts {
  reason?: string | null;
}

export interface UnreachableCacheLike {
  isUnreachable: (opts?: UnreachableQueryOpts) => boolean;
}

export interface SurvivalMargin {
  effectiveHp: number;
  conservativeDpsUpperBound: number;
  survivalTimeMs: number;
  estimatedSurvivalMs: number;
  escapeBudgetMs: number;
  approachOrLosBreakMs: number;
  actionPrepMs: number;
  exposureBudgetMs: number;
  armorFactor: number;
  rangedLosCount: number;
  survivalMarginMs: number;
  criticalLowHp: boolean;
  marginCritical: boolean;
  caveLedgeEscalation: boolean;
  shouldRetreat: boolean;
  reason: string | null;
  armor: number;
  toughness: number;
  hp: number;
  food: number;
  nearbyHostileCount: number;
  primaryUnreachable: boolean;
  primaryCachedUnreachable: boolean;
  unreachableTargetKeys: Set<string>;
  closestThreat: CombatEntityLike | null;
  closestThreatDist: number;
  shieldEquipped: boolean;
  shieldRaised: boolean;
  escapeAvailable: boolean | null;
}

export interface ReflexThreatAssessment extends SurvivalMargin {
  imminentCreeper: boolean;
  targetCachedUnreachable: boolean;
  hasReachableAlternative: boolean;
  suppressCombatDefense: boolean;
}

export interface CombatSnapshot {
  hp: number;
  absorption: number;
  food: number;
  pos: Vec3Like | null;
  velocity: Vec3Like | null;
  weapon: CombatItemLike | WeaponSampleLike | null | undefined;
  hunted: ReadonlySet<number | string> | null | undefined;
  armor: number;
  toughness: number;
  shieldEquipped: boolean;
  shieldRaised: boolean;
  damageWindow: DamageWindowLike;
  rawThreats: EntityCollectionLike;
  now: number;
  recentAttackers: RecentAttackersLike;
  entitiesByName: EntitiesByNameLike | undefined;
  canSee: ((entity: CombatEntityLike, from: Vec3Like | null) => boolean) | null;
  attackReach: number;
  lowHpThreshold: number;
  sectionRev: number;
  epoch: number;
  ts: ThreatSampleLike | null;
  contacts: CombatContact[];
  bodies: CombatEntityLike[];
  projectiles: readonly HostileProjectileLike[];
  clouds: readonly HazardCloudLike[];
  effects: StatusEffectsMap;
  isOnFire?: boolean;
}

export interface FootworkExposure {
  melee: number;
  crowd: number;
  split: number;
  blast: number;
  projectiles: number;
  cover: number;
  ranged: number;
  clearance: number;
  rangedClearance: number;
}

export interface VerifiedStepResult {
  pos: Vec3Like;
  jump?: boolean;
  jumpClear?: boolean;
}

export interface StepEvaluatorInput {
  from: Vec3Like;
  to: Vec3Like;
  terrain: CombatTerrainLike | null | undefined;
  velocity: Vec3Like | null | undefined;
  inside: (pos: Vec3Like) => boolean;
  kind: string;
  maxDropDown: number;
}

export type StepEvaluator = (input: StepEvaluatorInput) => VerifiedStepResult | null;

export interface StepContext {
  from: Vec3Like;
  terrain?: CombatTerrainLike | null;
  velocity?: Vec3Like | null;
  inside?: (pos: Vec3Like) => boolean;
  stepEvaluator?: StepEvaluator;
  sprint?: boolean;
}

export interface FootworkStep extends VerifiedStepResult {
  side: string;
  keys: string[];
  offset?: number;
  yaw: number;
  travelMs: number;
  exposure?: FootworkExposure;
  ledge?: boolean;
}

export interface EvaluatedFootworkStep extends FootworkStep {
  exposure: FootworkExposure;
}

export interface EscapeRoute {
  step: EvaluatedFootworkStep;
  waypoints: Vec3Like[];
  goal: Vec3Like;
  exposure: FootworkExposure;
  length?: number;
  entryCost?: number;
  risk?: number;
}

export interface FootworkPlan {
  step: FootworkStep;
  hold: EvaluatedFootworkStep;
  exit: FootworkStep | null;
  exits: FootworkStep[];
  escapeRoute: EscapeRoute | null;
  supported: boolean;
  cornered: boolean | null;
  verifiedAdvance: FootworkStep | null;
}

export interface MeleeWeaponChoice {
  item: CombatItemLike;
  name: string;
  slot: number | null;
  kind: 'sword' | 'axe' | 'trident' | 'tool';
  isWeapon: boolean;
  score: number;
  swap: boolean;
}

export interface RangedWeaponChoice {
  item: FunctionalCombatItem;
  name: string;
  loaded: boolean;
  isHeld: boolean;
  score: number;
}

export interface CombatBestWeaponRef {
  item: CombatItemLike;
  name: string;
  slot: number | null;
  kind?: 'sword' | 'axe' | 'trident' | 'tool';
  isWeapon?: boolean;
  score?: number;
  swap?: boolean;
}

export interface ArmorUpgradeChoice {
  slot: number | null;
  equipSlot: ArmorSlotName;
  name: string;
  itemName?: string;
  item: CombatItemLike;
  score: number;
  currentScore: number;
  delta: number;
}

export interface CombatKit {
  equipped: boolean;
  hasWeapon: boolean;
  bestWeapon: CombatBestWeaponRef | null;
  hasRangedWeapon: boolean;
  hasAmmo: boolean;
  armorPoints: number;
  toughness: number;
  shieldAvailable: boolean;
  shieldSlot: number | null;
  hasFood: boolean;
  bestFood: CombatItemLike | null;
  hasTotem: boolean;
  totemSlot: number | null;
  totemEquipped: boolean;
  milkSlot: number | null;
  scaffoldBlocks: number;
}

export interface FailedTacticRecord {
  until: number;
  heading: number | null;
  reason: string | null;
  threats: Array<string | null>;
}

export interface TacticExposureRecord {
  route: Vec3Like[] | undefined;
  pos: Vec3Like;
  risk: number;
  hp: number;
  food: number;
  reach: number;
  target: string | null;
  goal: Vec3Like | null | undefined;
  reason: string | null;
  threats: Array<string | null>;
  heading: number | null;
}

export interface FuseTrackerLike {
  observe: (entity: CombatEntityLike, now: number, data?: MetadataLookupLike) => CreeperFuseState | null;
  prune: (now: number) => void;
}

export interface CombatEpisodeStore {
  fuseTracker: FuseTrackerLike;
  shieldWarmUntil: number;
  shieldRaisedAt: number | null;
  tactic: string | null;
  tacticStartedAt: number;
  tacticStartExposure: TacticExposureRecord | null;
  failedTactics: Map<string, FailedTacticRecord>;
  lastDisposition: string | null;
  reset: (now?: number) => void;
}

export type CombatEmergency = CombatImpact & {
  escape: FootworkStep | null;
  canBlock: boolean;
  responseMs: number;
  burstDamage: number;
};

export interface CombatDecision {
  snapshot: CombatSnapshot;
  target: CombatContact | null | undefined;
  kit: CombatKit | null | undefined;
  recover: boolean;
  face: Vec3Like | null | undefined;
  impacts: CombatImpact[];
  pressure: ImpactPressure;
  survivalMargin: SurvivalMargin;
  sawDanger: boolean;
  threats: Array<string | null>;
  tacticDistance: number | undefined;
  recharging: boolean;
  chargingRanged: boolean;
  disposition: string;
  shield: boolean;
  emergency: CombatEmergency | null;
  controlled: boolean;
  action: string;
  deflectTarget?: HostileProjectileLike | null;
  rangedOrigins?: Vec3Like[];
  retreatTo?: Vec3Like | null;
  awayFrom?: Vec3Like | null;
  reason?: string | null;
  step?: FootworkStep;
  hold?: EvaluatedFootworkStep;
  exit?: FootworkStep | null;
  exits?: FootworkStep[];
  escapeRoute?: EscapeRoute | null;
  supported?: boolean;
  cornered?: boolean | null;
  verifiedAdvance?: FootworkStep | null;
  cornerCounter?: boolean;
  defensiveEditAllowed?: boolean;
  sprint?: boolean;
  sprintReset?: boolean;
  jumpCrit?: boolean;
}

export interface ActiveEatState {
  startedAt: number;
  until: number;
  done?: boolean;
  error?: unknown;
  controller?: AbortController;
  work?: Promise<void>;
}

export interface CombatAttemptRecord {
  epoch: number;
  entityId: number | string;
  entityUuid: string | null;
  incarnation: number;
  startedAt: number;
  windowMs: number;
  weaponName: string | null;
  kind: 'melee' | 'ranged';
  shotId: number | null;
  credited: boolean;
  closed?: boolean;
  confirmationSequence?: number;
}

export interface CombatTargetBinding {
  incarnation: number;
  epoch: number;
  entityId: number | string;
  entityUuid: string | null;
  targetState: 'alive' | 'dead' | 'lost';
  killed: boolean;
  killCredit: 'none' | 'self' | 'unknown';
  closed: boolean;
  lastConfirmedHitAt: number | null;
  lastSelfHitSeq: number | null;
  lastThirdPartySeq: number | null;
  thirdPartyFatalClaim: boolean;
  attempts: CombatAttemptRecord[];
  lostReason: string | null;
}

export interface RecordedProjectileShot {
  shotId: number;
  epoch: number;
  shooterEntityId: number | string | null;
  targetId: number | string | null;
  targetUuid: string | null;
  projectileId: number | string | null;
  projectileName: string;
  weaponName: string;
  multishot: boolean;
  firedAt: number;
  windowMs: number;
  credited: boolean;
  matchedDamageCount: number;
}

export interface CombatLedgerLike {
  hydrated?: boolean;
  seq?: number;
  slotRevisions?: ReadonlyMap<number, number>;
  item?: (slot: number) => CombatItemLike | null | undefined;
  count?: (name: string) => number;
  slotRevision?: (slot: number) => number;
  snapshotSlots?: (opts?: { includeCrafting?: boolean; includeArmor?: boolean }) => ReadonlyMap<number, CombatItemLike>;
}

export interface CombatClientLike {
  write?(name: string, payload: Record<string, unknown>): unknown;
  prependListener?(event: string, listener: (packet: unknown) => void): void;
  removeListener?(event: string, listener: (packet: unknown) => void): void;
}

export interface CombatBotView {
  entity?: (CombatEntityLike & { position?: Vec3Like | null }) | null;
  entities?: Record<string, CombatEntityLike | undefined>;
  inventory?: { slots?: readonly (CombatItemLike | null | undefined)[] };
  heldItem?: CombatItemLike | null;
  quickBarSlot?: number | null;
  health?: number;
  food?: number;
  absorption?: number;
  currentWindow?: unknown;
  jumpQueued?: boolean;
  controlState?: { sprint?: boolean; [key: string]: boolean | undefined };
  game?: { dimension?: string | null; gameMode?: string | null };
  setControlState?(control: string, state: boolean): void;
  // Method syntax (bivariant parameters) keeps MineflayerBotLike assignable to this view.
  deactivateItem?(): boolean | void;
  attack?(entity: CombatEntityLike): boolean | void;
  prependListener?(event: string, listener: (payload: unknown) => void): void;
  removeListener?(event: string, listener: (payload: unknown) => void): void;
}

export type CombatBotLike = MineflayerBotLike & CombatBotView;
