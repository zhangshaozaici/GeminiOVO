import { setTimeout as delay } from 'node:timers/promises';
import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../contracts/index.js';
import { assertLegalCombatTarget } from '../../policy/entity-policy.js';
import { deriveOperationContext } from '../action-txn.js';
import { ANCHOR_KINDS, isWithinLeash } from '../autonomy-stack.js';
import { OFFHAND_SLOT, itemVariantKey } from '../inventory/capacity.js';
import { equipmentSlots, handSlot } from '../inventory/player-slots.js';
import { chooseFood, type FoodDefLike } from '../policies.js';
import { ALWAYS_EDIBLE_FOODS } from '../survival/food-catalog.js';
import { distance } from '../navigation/terrain.js';
import {
  cancelHeldUse,
  computeLookAngles,
  sendPositionLookSync,
  sendUseItem,
} from '../protocol/input-763.js';
import { canWriteClientPacket } from '../protocol/protocol-adapter.js';
import { computeAttributeValue, error, interrupted, vec, wholeNotSent } from '../world/driver-helpers.js';
import { notSent } from '../placement-verifier.js';
import {
  canReplaceOffhandWithShield, COMBAT_EAT_MS, decideCombat, evaluateCombatEatPreemption,
  isEscapeDisposition, planRecoveryWalk, RECOVERED_HP, SHIELD_WARMUP_MS,
} from './defense-planner.js';
import { bindEpisodeCache, buildFullCombatKit, createCombatEpisodeStore, observeEpisodeShield, unreachableForEpisode } from './defense-adapter.js';
import { verifiedStep } from './footwork.js';
import { combatEpisodeEvidence, type CombatEvidenceRouter, type CombatEvidenceSessionLike, type CombatEvidenceTracker } from './evidence.js';
import {
  AttackRechargeTracker,
  checkMeleeSweep,
  chooseMeleeWeapon,
} from './melee.js';
import {
  ARROW_ITEM_NAMES,
  BOW_FULL_SPEED,
  CROSSBOW_FIREWORK_SPEED,
  CROSSBOW_SPEED,
  bowSpeedForChargeMs,
  collectOtherPlayers,
  crossbowLoadTimeMs,
  getItemEnchantLevel,
  hasAvailableAmmo,
  hasMultishotEnchant,
  isCrossbowLoaded,
  readCrossbowProjectileName,
  solveBallisticAim,
} from './projectile-763.js';
import {
  buildCombatSnapshot, COMBAT_TICK_MS, eligibleCombatTarget,
  eye, isCreeperFusing, isRangedThreatEntity, isRecentAttacker, sampleHostileProjectiles,
  type UnreachableTargetCache,
} from './targeting.js';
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

const RANGED_WEAPONS = new Set(['bow', 'crossbow']);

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
}

export interface CombatEncounterConstructorInput {
  driver?: CombatEncounterDriverLike;
  op?: CombatEncounterOpLike;
  opts?: CombatEncounterOptions;
  clock?: () => number;
  waitTick?: (signal?: AbortSignal) => Promise<unknown>;
}

interface EncounterPreviewDecision extends CombatDecision {
  live: CombatEntityLike | null;
  mode: CombatModeSelection | null;
  rangedWeapon: RangedWeaponChoice | null;
  food: FunctionalCombatItem | null;
  terrain: CombatTerrainLike | null | undefined;
  localSectionRev: number;
}

interface EncounterFightHandle {
  epoch: number;
  generation: number;
  tracker: CombatEvidenceRouter;
  closed: Set<number | string>;
  preview: () => EncounterPreviewDecision | null;
}

interface RangedDebitPool {
  read: () => number | null;
  count: number | null;
  pending: unknown[];
}

interface RangedDebitTracker {
  close: () => void;
  dispatch: (weapon: CombatItemLike | null | undefined, loaded: boolean, send: () => unknown) => unknown;
}

interface ExecuteRangedCycleInput {
  bot: CombatBotLike & { entity: CombatEntityLike & { position: Vec3Like } };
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

type RangedCycleResult =
  | { fired: true; attempt: CombatAttemptRecord; flightMs: number }
  | { fired: false; retry?: boolean; blockedReason?: string; canFallbackMelee?: boolean };

function isCombatEpisodeStore(value: unknown): value is CombatEpisodeStore {
  return value !== null && typeof value === 'object' && 'fuseTracker' in value && 'failedTactics' in value;
}

function readErrorDetails(err: unknown): Record<string, unknown> | null {
  if (err === null || typeof err !== 'object' || !('details' in err)) return null;
  const d = (err as { details?: unknown }).details;
  return d !== null && typeof d === 'object' ? (d as Record<string, unknown>) : null;
}

/**
 * Selects active combat mode (`melee` vs `ranged`) for `mode: 'melee' | 'ranged' | 'auto'`.
 */
export function selectCombatMode({
  mode = 'melee',
  target = null,
  dist = Infinity,
  hasLos = true,
  hasRangedWeapon = false,
  hasAmmo = false,
  targetUnreachable = false,
}: SelectCombatModeOptions = {}): CombatModeSelection {
  if (mode === 'melee') return { mode: 'melee', reason: 'explicit_melee' };
  if (mode === 'ranged') {
    if (!hasRangedWeapon) return { mode: 'blocked', reason: 'missing_ranged_weapon' };
    if (!hasAmmo) return { mode: 'blocked', reason: 'missing_ammo' };
    return { mode: 'ranged', reason: 'explicit_ranged' };
  }
  // auto mode: never use ranged arrows against arrow-immune endermen
  if (target?.name === 'enderman') return { mode: 'melee', reason: 'arrow_immune_target' };
  if (hasRangedWeapon && hasAmmo && target?.name === 'witch' && dist > 3) return { mode: 'ranged', reason: 'witch_standoff' };
  if (hasRangedWeapon && hasAmmo && hasLos) {
    if (
      targetUnreachable ||
      dist > 4.5 ||
      (target?.name === 'creeper' && dist > 3.2) ||
      (isRangedThreatEntity(target) && dist > 4.0)
    ) {
      return { mode: 'ranged', reason: 'auto_ranged' };
    }
  }
  return { mode: 'melee', reason: 'auto_melee' };
}

export function findBestRangedWeapon(
  items: readonly (CombatItemLike | null | undefined)[] = [],
  { bot = null, ledger = null, held = null }: FindBestRangedWeaponOptions = {},
): RangedWeaponChoice | null {
  const candidates: RangedWeaponChoice[] = [];
  for (const item of items ?? []) {
    if (!item || typeof item.name !== 'string') continue;
    const clean = item.name.replace(/^minecraft:/, '').toLowerCase();
    if (!RANGED_WEAPONS.has(clean)) continue;
    if ((item.count ?? 1) <= 0) continue;
    const loaded = clean === 'crossbow' && isCrossbowLoaded(item);
    const ammoOk = loaded || hasAvailableAmmo(bot, ledger, { weaponName: clean, item });
    if (!ammoOk) continue;
    const isHeld = Boolean(held && (item === held || (item.slot != null && held.slot === item.slot)));
    let enchBonus = 0;
    if (Array.isArray(item.enchants)) {
      for (const e of item.enchants) {
        const ename = String(e?.name ?? e?.id ?? '').replace(/^minecraft:/, '');
        const lvl = Math.max(1, Number(e?.lvl ?? e?.level ?? 1) || 1);
        if (ename === 'power') enchBonus += lvl * 6;
        else if (ename === 'quick_charge') enchBonus += lvl * 5;
        else if (ename === 'multishot') enchBonus += 12;
        else if (ename === 'piercing') enchBonus += lvl * 3.5;
        else if (ename === 'flame') enchBonus += 5;
        else if (ename === 'infinity') enchBonus += 4;
        else if (ename === 'punch') enchBonus += lvl * 2;
        else enchBonus += 1.5;
      }
    }
    const score =
      (loaded ? 100 : 0) +
      (clean === 'bow' ? 20 : 15) +
      (isHeld ? 5 : 0) +
      enchBonus;
    candidates.push({ item: { ...item, name: item.name }, name: clean, loaded, isHeld, score });
  }
  candidates.sort((a, b) => b.score - a.score || (a.item.slot ?? 99) - (b.item.slot ?? 99));
  return candidates[0] ?? null;
}

const samePoint = (a: Vec3Like | null | undefined, b: Vec3Like | null | undefined): boolean =>
  Boolean(a && b && Math.hypot(a.x - b.x, a.z - b.z) <= 0.18);

function chooseFocus(candidates: readonly CombatContact[], previous: number | string | null | undefined): CombatContact | null {
  const score = (c: CombatContact) => c.reach + (c.los ? 0 : 4) - (c.diving ? 2 : 0) -
    (c.fuse?.active && c.dist < c.fuse.radius ? 5 : 0) - (c.entity.id === previous ? 1.25 : 0);
  return candidates.reduce<CombatContact | null>((best, c) => !best || score(c) < score(best) ? c : best, null);
}

// Observe debit receipts through the flight window; don't stop moving to wait for inventory.
function trackRangedDebits(driver: CombatEncounterDriverLike, { mutationRecord, bot, epoch }: CombatEncounterOpLike): RangedDebitTracker | null {
  if (!mutationRecord) return null;
  const ledger = driver.ledger;
  if (!ledger) return null;
  const dimension = bot.game?.dimension;
  const pools = new Map<number | string | null, RangedDebitPool>();
  const looseAmmo = () => [...ARROW_ITEM_NAMES, 'firework_rocket'].reduce((n, name) => n + (ledger.count?.(name) ?? 0), 0);
  const settle = (rawPacket: unknown) => {
    if (rawPacket === null || typeof rawPacket !== 'object') return;
    const packet = rawPacket as { epoch?: unknown; dimension?: unknown };
    if (packet.epoch !== epoch || packet.dimension !== dimension) return;
    for (const [key, pool] of pools) {
      const count = pool.read();
      if (count == null) continue;
      const prevCount = pool.count ?? count;
      for (let debit = prevCount - count; debit > 0 && pool.pending.length; debit--) {
        mutationRecord.confirmMutation(pool.pending.shift());
      }
      pool.count = count;
      if (!pool.pending.length) pools.delete(key);
    }
  };
  driver.on?.('serverInventory', settle);
  return {
    close: () => driver.off?.('serverInventory', settle),
    dispatch(weapon, loaded, send) {
      if (!loaded && (bot.game?.gameMode === 'creative' ||
        (weapon?.name === 'bow' && getItemEnchantLevel(weapon, 'infinity') > 0 &&
          !(ledger.count?.('spectral_arrow') ?? 0) && !(ledger.count?.('tipped_arrow') ?? 0)))) return send();

      const slot = handSlot(bot);
      const key: number | string | null = loaded ? slot : 'loose';
      const read = loaded ? () => {
        const item = slot != null ? ledger.item?.(slot) : null;
        return item?.name === 'crossbow' ? Number(isCrossbowLoaded(item)) : null;
      } : looseAmmo;
      const pool = pools.get(key) ?? { read, count: read(), pending: [] };
      const token = mutationRecord.beginMutation({ kind: 'ranged_ammo', slot });
      pool.pending.push(token);
      pools.set(key, pool);
      const reject = (reason: string) => {
        const index = pool.pending.indexOf(token);
        if (index < 0) return;
        pool.pending.splice(index, 1);
        mutationRecord.rejectMutation(token, reason);
        if (!pool.pending.length) pools.delete(key);
      };
      try {
        const sent = send();
        if (sent === false) reject('send_declined');
        return sent;
      } catch (err: unknown) {
        const details = readErrorDetails(err);
        if (details?.dispatch === 'notSent') {
          reject(typeof details.reason === 'string' ? details.reason : 'not_sent');
        }
        throw err;
      }
    },
  };
}

export class CombatEncounter {
  driver: CombatEncounterDriverLike;
  op: CombatEncounterOpLike;
  opts: CombatEncounterOptions;
  clock: () => number;
  waitTick: (signal?: AbortSignal) => Promise<unknown>;

  constructor({
    driver,
    op,
    opts = {},
    clock,
    waitTick = (signal?: AbortSignal) => delay(COMBAT_TICK_MS, undefined, { signal }),
  }: CombatEncounterConstructorInput = {}) {
    if (!driver || !op) throw error(E.BAD_ARGUMENT, 'CombatEncounter requires { driver, op }.', undefined);
    this.driver = driver;
    this.op = op;
    this.opts = opts;
    const wall = Date.now(), start = performance.now();
    this.clock = clock ?? (() => wall + performance.now() - start);
    this.waitTick = waitTick;
  }

  async run() {
    const { driver, op, opts } = this;
    const { bot, guard, signal, epoch } = op;
    const session = driver?.session;
    if (!session || !bot?.entity?.position) throw wholeNotSent(error(E.NOT_CONNECTED, 'Bot session is unavailable for combat.', undefined));
    const botWithEntity = bot as CombatBotLike & { entity: CombatEntityLike & { position: Vec3Like } };
    if (session.combat) throw wholeNotSent(error(E.BODY_BUSY, 'Combat already owns this body.', undefined));
    const generation = op.stopGeneration ?? driver.stopGeneration ?? 0;
    const seedId = opts.entityId ?? opts.targetId ?? (op.isReflex ? opts.reflexTargetId : null) ?? null;
    const area = Boolean(op.isReflex || (seedId == null && !opts.target));
    const explicit = seedId != null ? (bot.entities?.[seedId] ?? null) : null;
    const explicitDist = explicit?.position ? distance(explicit.position, botWithEntity.entity.position) : 0;
    const radius = op.isReflex
      ? Math.max(12, opts.radius ?? 12, Math.ceil(explicitDist + 4))
      : (opts.radius ?? 12);
    const maxHits = opts.maxHits ?? 4;
    const requestedMode = opts.mode ?? 'melee';
    const deadline = Math.min(op.deadline ?? Infinity, this.clock() + (opts.timeoutMs ?? 15_000));
    const defs = driver.data?.entitiesByName;
    if (opts.target === 'player') throw wholeNotSent(error(E.POLICY_DENIED, 'Players are never valid combat targets.', undefined));
    if (explicit) {
      try { assertLegalCombatTarget(explicit, { mode: requestedMode }); }
      catch (err) { throw wholeNotSent(err); }
    }

    const leash = opts.leash ?? (op.isReflex ? driver.activeLeash?.(bot) : null) ?? null;
    const inside = (p: Vec3Like): boolean => !leash || (
      (leash.dimension == null || leash.dimension === bot.game?.dimension) &&
      ((leash.worldProfile ?? leash.profile) == null || (leash.worldProfile ?? leash.profile) === driver.profile?.name) &&
      (leash.kind === ANCHOR_KINDS.BASE ||
        ((leash.epoch == null || leash.epoch === driver.epoch) && (leash.stopGeneration == null || leash.stopGeneration === driver.stopGeneration))) &&
      isWithinLeash(p, { pos: leash.pos, radius: leash.radius }));
    const checkGuard = () => {
      guard();
      if (generation !== driver.stopGeneration) throw interrupted();
      if (this.clock() >= deadline) throw error(E.TIMEOUT, 'Combat timeout reached.', undefined);
    };
    const tick = async () => { await this.waitTick(signal); checkGuard(); };
    checkGuard();

    const getItems = (): CombatItemLike[] => driver.authoritativeItems?.(bot) ?? [];
    const currentHeld = (): CombatItemLike | null =>
      getItems().find((i) => i.slot === handSlot(bot) && i.name === bot.heldItem?.name) ?? bot.heldItem ?? null;
    const weaponName = (): string | null => {
      const slot = handSlot(bot);
      return (slot != null ? driver.ledger?.item?.(slot)?.name : null) ?? bot.heldItem?.name ?? null;
    };
    const slotRev = (): number => {
      const slot = handSlot(bot);
      return slot != null ? (driver.ledger?.slotRevision?.(slot) ?? 0) : 0;
    };
    const offhandShield = (): boolean =>
      (driver.ledger?.item?.(OFFHAND_SLOT)?.name ?? bot.inventory?.slots?.[OFFHAND_SLOT]?.name) === 'shield';
    const speedAttr = (): number | null => (typeof session.attackSpeedAttr === 'number' ? session.attackSpeedAttr : null) ?? computeAttributeValue(
      botWithEntity.entity.attributes?.['minecraft:generic.attack_speed'] ?? botWithEntity.entity.attributes?.['generic.attack_speed']);
    const recharge = new AttackRechargeTracker({ clock: this.clock, lastSwingAt: session.lastSwingAt, lastEquipAt: session.lastEquipAt });
    const observeWeapon = () => recharge.observeHeld({ slot: handSlot(bot), slotRev: slotRev(), weaponName: weaponName(), now: this.clock() });
    observeWeapon();

    const existingStore = isCombatEpisodeStore(session._combatEpisodeStore) ? session._combatEpisodeStore : null;
    const episodeStore: CombatEpisodeStore = existingStore ?? driver.autonomy?.combatEpisodeStore ?? createCombatEpisodeStore();
    session._combatEpisodeStore = episodeStore;
    const unreachableCache = driver.autonomy?.unreachableCache ?? unreachableForEpisode(episodeStore);
    if (unreachableCache) bindEpisodeCache(episodeStore, unreachableCache);
    const tracker = combatEpisodeEvidence(episodeStore, { driver, session, bot, epoch, generation, clock: this.clock });
    const leaseAttempts: CombatAttemptRecord[] = [];
    const stepEvaluator = opts.stepEvaluator ?? driver.combatStepEvaluator;
    let initial: CombatEntityLike | null = null;
    let focusId: number | string | null = seedId;
    let pinned: CombatEntityLike | null = area ? null : explicit;
    let modeUsed = requestedMode;
    let swings = 0, shotsFired = 0, weaponSwapCount = 0, dispatched = false, handChanged = false;
    const cacheState: { current: { interval: number; decision: EncounterPreviewDecision } | null } = { current: null };
    let committed: FootworkStep | null = null;
    let postStrike: { id: number | string; from: Vec3Like; exit: Vec3Like; since: number } | null = null;
    let escapingSince: number | null = null;
    let escapingOrigin: Vec3Like | null = null;
    let eating: (ActiveEatState & { controller: AbortController; work?: Promise<void> }) | null = null;
    let jumping = false;
    let recovering = Boolean(driver.autonomy?.combatRecovering?.(epoch, generation));
    let awaiting: { tracker: CombatEvidenceTracker; attempt: CombatAttemptRecord; until: number } | null = null;
    let meleeFallback: CombatEntityLike | null = null;
    const interceptState: { current: { live: CombatEntityLike; pos: Vec3Like; expires: number } | null } = { current: null };
    let retreatStall: { pos: Vec3Like; since: number } | null = null;
    let footworkRetreatBlocked = false;
    let withdrew = false;
    let activeKeys: string[] = [];
    const previousHand = currentHeld();
    const recordInput = () => {
      if (!dispatched) op.markFirstInput?.();
      op.mutationRecord?.markInput();
      dispatched = true;
      op._mutated = true;
    };

    const swapMeta = () => ({ weaponSwapped: weaponSwapCount > 0, combatWeaponSwaps: weaponSwapCount });
    const result = (reason?: string, status?: string) => {
      const { confirmedHits, killed, killCredit } = tracker.summary(initial?.id, leaseAttempts);
      const sent = swings + shotsFired;
      const effects = confirmedHits === sent || (killed && sent <= 1) ? FX.CONFIRMED
        : confirmedHits || killed ? FX.PARTIAL : FX.UNKNOWN;
      return {
        target: opts.target && !area ? opts.target : initial?.name ?? explicit?.name ?? null,
        status: status ?? (effects === FX.UNKNOWN ? 'unconfirmed' : 'ok'),
        hits: swings, shotsFired, confirmedHits, killed, killCredit, modeUsed, ...swapMeta(),
        effects, dispatch: dispatched || sent || weaponSwapCount ? 'sent' : 'notSent',
        ...((reason || effects === FX.UNKNOWN) && { reason: reason ?? 'unconfirmed_hit' }),
      };
    };

    if (!op.isReflex && (!inside(botWithEntity.entity.position) || (explicit?.position && !inside(explicit.position)))) {
      return result('leash_exceeded', 'blocked');
    }

    const collectRecentAttackers = (now: number): Set<unknown> => {
      const merged = new Set<unknown>();
      const addFrom = (src: RecentAttackersLike) => {
        if (!src) return;
        if (src instanceof Set) { for (const k of src) merged.add(k); }
        else if (src instanceof Map) { for (const k of src.keys()) merged.add(k); }
        else if (Array.isArray(src)) { for (const k of src) merged.add(k); }
        else if (typeof src === 'object') { for (const k of Object.keys(src)) merged.add(k); }
      };
      addFrom(driver.recentAttackers?.(session, bot, now));
      addFrom(opts.recentAttackers);
      if (session.attackers instanceof Map) {
        for (const [id, hit] of session.attackers) {
          if (now - hit.at <= 6000) merged.add(id);
        }
      }
      return merged;
    };

    const valid = (live: CombatEntityLike | null | undefined): live is CombatEntityLike & { position: Vec3Like } =>
      Boolean(live && live.isValid !== false && live.position &&
        (live.id == null || !fight.closed.has(live.id)) &&
        (!pinned || pinned === live) && distance(live.position, botWithEntity.entity.position) <= radius);
    const canHunt = (live: CombatEntityLike) => eligibleCombatTarget(live, { explicit: !area, defense: area, entitiesByName: defs,
      recentAttackers: collectRecentAttackers(this.clock()) });
    const clearShield = () => {
      if (!session.shieldRaised && driver._activeHold?.itemName !== 'shield') return;
      if (driver._activeHold?.itemName === 'shield') driver._activeHold = null;
      bot.deactivateItem?.();
      session.shieldRaised = false;
      session.shieldRaisedAt = null;
      observeEpisodeShield(episodeStore, false, this.clock());
    };
    const setKeys = (keys: string[]) => {
      // Drop back before lateral release; add lateral before back. A diagonal is never a straight-back input.
      if (activeKeys.includes('back') && activeKeys.some(k => (k === 'left' || k === 'right') && !keys.includes(k))) {
        bot.setControlState?.('back', false);
        activeKeys = activeKeys.filter(k => k !== 'back');
      }
      for (const k of [...activeKeys].reverse()) if (!keys.includes(k)) bot.setControlState?.(k, false);
      for (const k of keys) if (!activeKeys.includes(k)) bot.setControlState?.(k, true);
      activeKeys = keys;
    };
    const aimStep = (step: FootworkStep | null | undefined, face: Vec3Like | null | undefined, force: boolean, shieldGuard = false) => {
      const pos = botWithEntity.entity.position;
      if (!step && !(shieldGuard && face)) return;
      const desiredYaw = step ? step.yaw : Math.atan2(pos.x - face!.x, pos.z - face!.z);
      const pitch = face ? computeLookAngles(eye(pos, botWithEntity.entity.eyeHeight), face).pitch : (botWithEntity.entity.pitch ?? 0);
      const yawDiff = Math.atan2(Math.sin(desiredYaw - (botWithEntity.entity.yaw ?? 0)), Math.cos(desiredYaw - (botWithEntity.entity.yaw ?? 0)));
      if (force || Math.abs(yawDiff) > 0.025 || Math.abs(pitch - (botWithEntity.entity.pitch ?? 0)) > 0.035) {
        if (canWriteClientPacket(bot)) {
          sendPositionLookSync(bot, { position: pos, yaw: desiredYaw, pitch });
        } else {
          botWithEntity.entity.yaw = desiredYaw;
          botWithEntity.entity.pitch = pitch;
        }
      }
    };
    const move = ({
      step,
      shield,
      face,
      sprint,
      snapshot,
    }: {
      step?: FootworkStep | null;
      shield?: boolean;
      face?: Vec3Like | null;
      sprint?: boolean;
      snapshot: { now: number };
    }) => {
      checkGuard();
      if (!shield) clearShield();
      aimStep(step, face, Boolean(shield && !session.shieldRaised), Boolean(shield));
      const keys = step?.keys ?? [];
      setKeys(keys.length ? [...keys, ...(step?.jump ? ['jump'] : []), ...(sprint ? ['sprint'] : [])] : []);
      committed = keys.length && step ? step : null;
      if (shield && !session.shieldRaised && sendUseItem(bot, { hand: 1 }) !== false) {
        session.shieldRaised = true;
        session.shieldRaisedAt = snapshot.now;
        session.shieldWarmupMs = SHIELD_WARMUP_MS;
        observeEpisodeShield(episodeStore, true, snapshot.now, snapshot.now);
        recordInput();
      }
      if (keys.length) recordInput();
    };
    const equip = async (item: CombatItemLike | null | undefined, countSwap = true): Promise<boolean> => {
      if (!item || (item.slot === handSlot(bot) && item.name === weaponName())) return false;
      setKeys([]);
      clearShield();
      await driver.equip(item, deriveOperationContext(op, { guard: checkGuard }));
      if (countSwap) weaponSwapCount++;
      handChanged = true;
      recordInput();
      const now = this.clock();
      session.lastEquipAt = now;
      recharge.recordEquip({ slot: handSlot(bot), slotRev: slotRev(), weaponName: item.name, itemKey: itemVariantKey(item), now });
      checkGuard();
      return true;
    };

    const fight: EncounterFightHandle = { epoch, generation, tracker, closed: new Set(), preview: () => {
      if (signal.aborted || driver.epoch !== epoch || driver.stopGeneration !== generation) return null;
      const now = this.clock();
      const interval = Math.floor(now / COMBAT_TICK_MS);
      if (cacheState.current?.interval === interval) return cacheState.current.decision;
      observeWeapon();
      const pos = botWithEntity.entity.position;
      const terrain = driver.terrain?.();
      const geometry = driver.geometry();
      const pose = driver.workPose();
      const items = getItems();
      const readSlot = (slot: number) => driver.ledger?.item?.(slot) ?? bot.inventory?.slots?.[slot] ?? null;
      const equipment: EquipmentMapLike = {
        head: readSlot(equipmentSlots.head),
        torso: readSlot(equipmentSlots.torso),
        legs: readSlot(equipmentSlots.legs),
        feet: readSlot(equipmentSlots.feet),
        'off-hand': readSlot(equipmentSlots['off-hand']),
        hand: currentHeld(),
      };
      const shieldCooldownMs = driver.itemCooldownRemainingMs?.('shield', now) ?? 0;
      const kit = buildFullCombatKit({ items, equipment, shieldEquipped: offhandShield(), shieldRaised: Boolean(session.shieldRaised),
        shieldCooldownMs, foodsByName: driver.data?.foodsByName });
      const recent = collectRecentAttackers(now);
      const localSectionRev = driver.worldQuery?.localSectionRev?.(pos, 1) ?? driver.worldQuery?.sectionRev ?? 0;
      const raw: CombatEntityLike[] = Object.values(bot.entities ?? {})
        .filter((e) => Boolean(e) && !tracker.isClosed(e));
      const threats: CombatEntityLike[] = [];
      const hunted = new Set<number | string>();
      for (const live of raw) {
        if (live === botWithEntity.entity || (live.id != null && fight.closed.has(live.id)) || !live.position ||
            distance(live.position, pos) > Math.max(radius, 18)) continue;
        if (!eligibleCombatTarget(live, { defense: true, entitiesByName: defs, recentAttackers: recent })) {
          if (area || !valid(live) || (seedId != null && live.id !== seedId) || (opts.target && live.name !== opts.target) ||
              !canHunt(live)) continue;
          if (live.id != null) hunted.add(live.id);
        }
        const g = geometry.entityDistance(pose, live);
        threats.push({ ...live, spawnKey: (typeof live.id === 'number' ? session.entitySpawnKeys?.get(live.id) : null) ?? live.spawnKey,
          geometry: { ...g, reachDistance: g.distance }, hasLineOfSight: g.visible });
      }
      const projectileSampleOpts: { maxDist: number } = Object.assign({ maxDist: 24 }, { botEntityId: botWithEntity.entity.id });
      const snapshot = buildCombatSnapshot({
        threats, hunted, pos, now, epoch, localSectionRev, entitiesByName: defs, recentAttackers: recent, velocity: botWithEntity.entity.velocity,
        fuseTracker: episodeStore.fuseTracker, liveEntities: raw, selfId: botWithEntity.entity.id, terrain,
        hp: bot.health, absorption: botWithEntity.entity.absorption ?? bot.absorption ?? session.absorption,
        food: bot.food, armor: kit.armorPoints, toughness: kit.toughness,
        shield: { equipped: offhandShield(), raised: Boolean(session.shieldRaised) },
        effects: botWithEntity.entity.effects,
        isOnFire: Boolean(botWithEntity.entity.isOnFire),
        projectiles: sampleHostileProjectiles(raw, pos, projectileSampleOpts),
        damageWindow: session.damageTracker?.snapshot(now) ?? (session.lastThreatSample as ThreatSampleLike | null | undefined)?.damageWindow,
      });
      const rangedWeapon = findBestRangedWeapon(items, { bot, ledger: driver.ledger, held: currentHeld() });
      const unreachable = (c: CombatContact) => Boolean(unreachableCache?.isUnreachable({
        target: c.entity, defenderPos: pos, localSectionRev, epoch, now,
      }));
      const candidates = snapshot.contacts.filter((c) => {
        const live = c.entity.id != null ? bot.entities?.[c.entity.id] : undefined;
        if (!valid(live)) return false;
        const recentThreat = isRecentAttacker(c.entity, recent, now);
        const allowOutsideLeash = Boolean(op.isReflex && (recentThreat || c.fuse?.active));
        if (!allowOutsideLeash && (!inside(pos) || !inside(live.position))) return false;
        if (!area && !((seedId == null || seedId === live.id) && (!opts.target || opts.target === live.name))) return false;
        if (!area) return true;
        if (recentThreat && c.los && c.reach <= snapshot.attackReach + 1.5) return true;
        return !unreachable(c) || (requestedMode !== 'melee' && Boolean(rangedWeapon) && c.los);
      });
      const target = area ? chooseFocus(candidates, focusId) : candidates[0] ?? null;
      const live = target?.entity.id != null ? (bot.entities?.[target.entity.id] ?? null) : null;
      const mode = target ? selectCombatMode({
        mode: meleeFallback === live ? 'melee' : requestedMode, target: target.entity,
        dist: target.reach, hasLos: target.los, targetUnreachable: unreachable(target),
        hasRangedWeapon: kit.hasRangedWeapon, hasAmmo: Boolean(rangedWeapon),
      }) : null;
      const namedItems = items.filter((i): i is FunctionalCombatItem => typeof i?.name === 'string');
      const hpNow = bot.health ?? 20;
      const foodNow = bot.food ?? 20;
      const alwaysEdiblePool = hpNow <= 10 && !botWithEntity.entity.absorption
        ? namedItems.filter((i) => ALWAYS_EDIBLE_FOODS.has(i.name))
        : [];
      const regularPool = namedItems.filter((i) => !ALWAYS_EDIBLE_FOODS.has(i.name) || (hpNow <= 8 && !botWithEntity.entity.absorption));
      const food = opts.enableCombatEat !== false && !bot.currentWindow ? (
        (foodNow >= 20 && alwaysEdiblePool.length
          ? chooseFood(alwaysEdiblePool, driver.data?.foodsByName, { preferHealing: true })
          : null) ??
        chooseFood(regularPool, driver.data?.foodsByName, { preferHealing: hpNow <= 10 })
      ) : null;
      const inWater = Boolean(botWithEntity.entity.isInWater || terrain?.at?.(pos)?.isWater);
      const shieldWarmMs = observeEpisodeShield(episodeStore, Boolean(session.shieldRaised), now,
        session.shieldRaisedAt ?? episodeStore.shieldRaisedAt);
      const decision = decideCombat({
        snapshot, target, kit, terrain, stepEvaluator, inside, velocity: botWithEntity.entity.velocity, yaw: botWithEntity.entity.yaw ?? 0,
        episodeStore, unreachableCache, focusLocked: !area,
        defensiveEditAllowance: opts.defensiveEditAllowance ?? driver.profile?.defensiveEditAllowance ?? 0,
        cooldownMs: recharge.remainingMs(weaponName(), speedAttr(), now), committed, recovering,
        postStrike: Boolean(postStrike && !fight.closed.has(postStrike.id) &&
          Math.hypot(pos.x - postStrike.from.x, pos.z - postStrike.from.z) < 0.8 && !samePoint(pos, postStrike.exit)),
        ranged: mode?.mode === 'ranged', chargingRanged: typeof driver._activeHold?.itemName === 'string' && RANGED_WEAPONS.has(driver._activeHold.itemName),
        canEat: Boolean(food && (foodNow < 20 || ALWAYS_EDIBLE_FOODS.has(food.name))),
        inWater, airSupply: driver.ownAirSupply?.(bot) ?? (session.lastThreatSample as ThreatSampleLike | null | undefined)?.airSupply,
        onGround: botWithEntity.entity.onGround === true,
        shieldAvailable: offhandShield() && kit.shieldAvailable, shieldWarmMs,
        hasCombatLease: true,
        retreatBlocked: footworkRetreatBlocked,
      });
      const previewDecision: EncounterPreviewDecision = Object.assign(decision, {
        live: decision.target?.entity.id != null ? (bot.entities?.[decision.target.entity.id] ?? null) : null,
        mode,
        rangedWeapon,
        food,
        terrain,
        localSectionRev,
      });
      cacheState.current = { interval, decision: previewDecision };
      return previewDecision;
    } };

    // Lock Tier 30 combat sovereignty BEFORE any async prep steps to seal the ~32ms startup window.
    session.combat = fight;
    const detach = driver.autonomy?.attachCombat?.(fight);
    let rangedDebits: RangedDebitTracker | null = null;
    try {
      // Single-lease checkpointed prep & exact itemRef weapon verification before attacking.
      const prepSteps: unknown[] = [];
      if (Array.isArray(opts.prep) && opts.prep.length > 0) prepSteps.push(...opts.prep);
      if (opts.itemRef !== undefined) prepSteps.push({ op: 'equip', itemRef: opts.itemRef, destination: 'hand' });
      if (prepSteps.length > 0 && typeof driver.executePrepSteps === 'function') {
        session.combatPrepActive = true;
        let prepRes: CombatPrepResultLike;
        try {
          prepRes = await driver.executePrepSteps(op, prepSteps, { defaultEntity: explicit });
        } finally {
          session.combatPrepActive = false;
        }
        if (prepRes.mutated) {
          dispatched = true;
          if (prepRes.completed?.some((c) => c.op === 'equip' || c.op === 'offhand')) {
            weaponSwapCount++;
            handChanged = true;
            observeWeapon();
          }
        }
        if (!prepRes.ok) {
          return {
            target: opts.target && !area ? opts.target : explicit?.name ?? null,
            status: prepRes.status,
            hits: 0,
            shotsFired: 0,
            confirmedHits: 0,
            killed: false,
            killCredit: false,
            modeUsed,
            ...swapMeta(),
            effects: prepRes.effects,
            dispatch: prepRes.dispatch,
            reason: prepRes.reason,
            prepFailedStep: prepRes.prepFailedStep,
          };
        }
      }

      // Auto-equip offhand shield at encounter start via executePrepSteps (preserving totems and crossbow rockets).
      const hasExplicitOffhandPrep = prepSteps.some(
        (step) => step !== null && typeof step === 'object' && 'op' in step && (step as { op?: unknown }).op === 'offhand',
      );
      if (!hasExplicitOffhandPrep && typeof driver.executePrepSteps === 'function' && !bot.currentWindow && !offhandShield()) {
        const offhandItem = driver.ledger?.item?.(OFFHAND_SLOT) ?? bot.inventory?.slots?.[OFFHAND_SLOT] ?? null;
        const bagItems = getItems();
        const hasCrossbow = bagItems.some((i) => i?.name === 'crossbow' && (i.count ?? 1) > 0);
        const hasUsableShield = bagItems.some(
          (i) => i?.name === 'shield' && (i.count ?? 1) > 0 &&
            (i.remainingDurability == null || i.remainingDurability > 0) &&
            (i.durability == null || i.durability > 0),
        );
        if (hasUsableShield && canReplaceOffhandWithShield(offhandItem, hasCrossbow)) {
          session.combatPrepActive = true;
          try {
            const shieldPrepRes = await driver.executePrepSteps(op, [{ op: 'offhand', item: 'shield' }], { defaultEntity: explicit });
            if (shieldPrepRes?.mutated) dispatched = true;
            if (shieldPrepRes?.effects === FX.UNKNOWN) {
              throw new ContractError(E.UNCONFIRMED_EFFECT, 'Offhand shield equip left unconfirmed inventory state.', {
                details: { dispatch: 'inDoubt', effects: FX.UNKNOWN },
              });
            }
          } catch (err) {
            checkGuard();
            const code = (err as { code?: string } | null)?.code;
            if (code === E.BODY_DIRTY || code === E.UNCONFIRMED_EFFECT || code === E.INTERRUPTED || code === E.EPOCH_STALE) {
              throw err;
            }
          } finally {
            session.combatPrepActive = false;
          }
          checkGuard();
        }
      }

      rangedDebits = requestedMode === 'melee' ? null : trackRangedDebits(driver, op);
      while (true) {
        checkGuard();
        const d = fight.preview();
        if (!d) throw interrupted();
        const { live, mode, snapshot } = d;
        const escaping = isEscapeDisposition(d.disposition);
        if (!initial) {
          if (!live && !d.sawDanger) return result('no_target');
          if (live) {
            initial = live;
            if (!area) pinned = live;
          }
        }
        if (mode?.mode === 'blocked' && !escaping) return result(mode.reason, 'blocked');
        if (escaping && !d.cornerCounter && snapshot.pos) {
          if (escapingSince == null || !escapingOrigin || Math.hypot(snapshot.pos.x - escapingOrigin.x, snapshot.pos.z - escapingOrigin.z) >= 1.5) {
            escapingSince = snapshot.now;
            escapingOrigin = { ...snapshot.pos };
          }
          if (d.cornered === true) {
            footworkRetreatBlocked = true;
          } else if (!retreatStall || !samePoint(retreatStall.pos, snapshot.pos)) {
            retreatStall = { pos: { ...snapshot.pos }, since: snapshot.now };
            footworkRetreatBlocked = false;
          } else if (snapshot.now - retreatStall.since >= 450 && d.pressure.melee.length > 0) {
            footworkRetreatBlocked = true;
          }
          if (snapshot.now - escapingSince >= 4500 && !awaiting) {
            return result(withdrew && !d.sawDanger ? 'contact_broken' : 'escape_stalled', withdrew && !d.sawDanger ? 'ok' : 'blocked');
          }
        } else if (!escaping) {
          escapingSince = null;
          escapingOrigin = null;
          retreatStall = null;
          footworkRetreatBlocked = false;
        }
        if (escaping && !d.cornerCounter && (!d.kit?.equipped || d.reason === 'undergeared' || (d.recover && !d.food) ||
            (!recovering && !d.recover && (d.reason === 'crossfire_or_swarm' || d.survivalMargin.shouldRetreat)))) withdrew = true;
        recovering = d.recover;
        driver.autonomy?.recordCombatRecovery?.(recovering, epoch, generation);
        if (postStrike && (fight.closed.has(postStrike.id) || snapshot.now - postStrike.since >= 600 ||
            samePoint(botWithEntity.entity.position, postStrike.exit) ||
            (snapshot.pos && Math.hypot(snapshot.pos.x - postStrike.from.x, snapshot.pos.z - postStrike.from.z) >= 0.8))) postStrike = null;
        const attempted = awaiting ? awaiting.tracker.summary() : null;
        const limit = swings + shotsFired >= maxHits;
        if (awaiting && (attempted?.killed || awaiting.attempt.credited || this.clock() >= awaiting.until)) {
          awaiting = null;
        }
        if (!d.sawDanger && withdrew && !awaiting && (!recovering || !d.food)) return result('contact_broken');
        if (!live && !awaiting && !escaping && !(recovering && d.food && !area)) break;
        if (limit && !awaiting && !postStrike && !recovering && !escaping) break;

        if (eating) {
          const walk = planRecoveryWalk(d, d.terrain);
          const veto = evaluateCombatEatPreemption({ activeEat: eating, snapshot, impacts: d.impacts,
            terrain: d.terrain, now: snapshot.now, step: walk });
          if (eating.done || veto.preempt) {
            if (!eating.done) eating.controller.abort();
            await eating.work;
            if (eating.error && !eating.controller.signal.aborted) throw eating.error;
            eating = null;
          } else {
            move({ ...d, step: walk ?? d.hold, sprint: false, shield: false });
            await tick();
            continue;
          }
        }
        if (d.action === 'eat' && d.food) {
          if (!await equip(d.food, false)) {
            move({ ...d, sprint: false, shield: false });
            const controller = new AbortController();
            const eatHoldMs = Math.max(2100, COMBAT_EAT_MS + COMBAT_TICK_MS);
            const meal: ActiveEatState & { controller: AbortController; work?: Promise<void> } = {
              startedAt: snapshot.now,
              until: snapshot.now + eatHoldMs,
              controller,
            };
            eating = meal;
            meal.work = driver.v5Use({ via: 'held', gesture: 'hold', held: d.food.name, holdMs: eatHoldMs }, deriveOperationContext(op, {
              signal: AbortSignal.any([signal, controller.signal]), guard: checkGuard,
            })).then(() => undefined, (err: unknown) => { meal.error = err; }).finally(() => { meal.done = true; });
            recordInput();
          }
          await tick();
          continue;
        }

        if (!live || limit || d.action === 'step' || d.action === 'hold') {
          const chasing = Boolean(!limit && live && d.target && d.disposition === 'fight' && !d.shield && !postStrike && !d.target.fuse?.active &&
            !d.impacts.some((i) => i.kind !== 'melee') &&
            (!d.target.los || d.target.reach > snapshot.attackReach));
          if (chasing && live && d.target && snapshot.pos) {
            const stallLimitMs = live.name === 'phantom' ? 2500 : Math.max(550, 2 * (d.step?.travelMs || 400));
            const currentIntercept = interceptState.current;
            if (!currentIntercept || currentIntercept.live !== live || !samePoint(currentIntercept.pos, snapshot.pos)) {
              interceptState.current = { live, pos: { ...snapshot.pos }, expires: snapshot.now + stallLimitMs };
            } else if (snapshot.now >= currentIntercept.expires) {
              driver.autonomy?.recordUnreachableTarget?.({
                target: d.target.entity, defenderPos: snapshot.pos, localSectionRev: d.localSectionRev,
                reason: 'no_safe_intercept', epoch, now: snapshot.now,
              });
              if (!area) return result('out_of_reach', 'blocked');
              focusId = null;
              interceptState.current = null;
            }
          } else if (d.reason !== 'tactic_stalled') {
            interceptState.current = null;
          }
          if (limit && !postStrike && !recovering && !escaping) {
            if (d.shield) move({ ...d, step: d.hold });
            else setKeys([]);
          } else {
            move(d);
          }
          await tick();
          continue;
        }
        if (live.id == null || !live.position) {
          await tick();
          continue;
        }
        const liveTarget = live as CombatEntityLike & { id: number | string; position: Vec3Like };
        focusId = liveTarget.id;
        interceptState.current = null;
        const evidence = tracker.forTarget(liveTarget);
        if (d.action === 'ranged' && d.rangedWeapon) {
          if (awaiting && awaiting.tracker === evidence) {
            move(d);
            await tick();
            continue;
          }
          modeUsed = 'ranged';
          setKeys([]);
          clearShield();
          if (!d.rangedWeapon.isHeld && !bot.currentWindow) await equip(d.rangedWeapon.item);
          const shot = await this._executeRangedCycle({
            bot: botWithEntity, driver, guard: checkGuard, deadline, epoch, live: liveTarget,
            weaponItem: currentHeld() ?? d.rangedWeapon.item, tracker: evidence,
            tick, recordInput, rangedDebits, shouldYield: () => {
              const fresh = fight.preview();
              return !fresh || fresh.live !== liveTarget || fresh.disposition !== 'fight' || fresh.shield || fresh.impacts.some((i) =>
                i.kind === 'creeper_fuse' || (i.kind === 'projectile' && i.ms <= SHIELD_WARMUP_MS));
            },
          });
          if (shot.fired) {
            shotsFired++;
            leaseAttempts.push(shot.attempt);
            awaiting = { tracker: evidence, attempt: shot.attempt, until: this.clock() + shot.flightMs + 2 * COMBAT_TICK_MS };
          } else if (requestedMode === 'auto' && shot.canFallbackMelee && (d.target?.reach ?? Infinity) <= 10) {
            meleeFallback = liveTarget;
          } else if (!shot.retry) {
            return result(shot.blockedReason, 'blocked');
          }
          await tick();
          continue;
        }

        modeUsed = 'melee';
        const sweep = () => checkMeleeSweep({ attackerPos: botWithEntity.entity.position, targetPos: liveTarget.position, target: liveTarget,
          entities: bot.entities, attacker: botWithEntity.entity, attackerId: botWithEntity.entity.id });
        const choice = !bot.currentWindow ? chooseMeleeWeapon(getItems(), { avoidSweep: !sweep().safe, held: currentHeld(), targetName: liveTarget.name }) : null;
        if (choice?.swap && await equip(choice.item)) {
          await tick();
          continue;
        }
        if (weaponName()?.endsWith('_sword') && !sweep().safe) {
          throw notSent(error(E.OUT_OF_REACH, 'Nearby player makes melee sweep unsafe.', undefined));
        }
        if (d.jumpCrit && !jumping) {
          setKeys(['jump']);
          jumping = true;
          await tick();
          continue;
        }
        if (jumping && (botWithEntity.entity.velocity?.y ?? 0) >= 0 && !botWithEntity.entity.onGround) {
          setKeys([]);
          await tick();
          continue;
        }
        const wasSprinting = activeKeys.includes('sprint') || Boolean(bot.controlState?.sprint);
        setKeys([]);
        if (wasSprinting) {
          bot.setControlState?.('sprint', false);
          if (d.sprintReset) {
            await tick();
            if (fight.preview()?.action !== 'strike') continue;
          }
        }
        await this._lookAtEntity(liveTarget, deriveOperationContext(op, { guard: checkGuard }));
        checkGuard();
        const current = driver.geometry().entityDistance(driver.workPose(), liveTarget);
        if (bot.entities?.[liveTarget.id] !== liveTarget || !valid(liveTarget) || !current.visible || current.distance > snapshot.attackReach ||
            isCreeperFusing(liveTarget, driver.data)) {
          await tick();
          continue;
        }
        if (weaponName()?.endsWith('_sword') && !sweep().safe) throw notSent(error(E.OUT_OF_REACH, 'Nearby player makes melee sweep unsafe.', undefined));
        const latest = fight.preview();
        if (latest?.action !== 'strike' || latest.live !== liveTarget) {
          cacheState.current = null;
          await tick();
          continue;
        }
        if (!latest.cornerCounter && (!inside(botWithEntity.entity.position) || !inside(liveTarget.position))) {
          cacheState.current = null;
          await tick();
          continue;
        }
        const stepContext = { from: botWithEntity.entity.position, terrain: d.terrain, inside: latest.cornerCounter ? undefined : inside,
          stepEvaluator, velocity: botWithEntity.entity.velocity };
        const exit = latest.exit ? verifiedStep(stepContext, latest.exit.pos, latest.exit.side) : null;
        if (liveTarget.name === 'creeper' && !exit) {
          await tick();
          continue;
        }
        const sprintReset = Boolean(latest.sprintReset && !jumping && (latest.cornerCounter ||
          (latest.verifiedAdvance && verifiedStep(stepContext, latest.verifiedAdvance.pos, 'advance'))));
        jumping = false;
        clearShield();
        if (sprintReset) bot.setControlState?.('sprint', true);
        const attempt = evidence.recordAttempt({ epoch, entityId: liveTarget.id, entityUuid: liveTarget.uuid ?? null, entity: liveTarget, weaponName: weaponName() });
        let sent: boolean | void;
        try {
          op._dispatched = true;
          op._onDispatched?.();
          sent = bot.attack?.(liveTarget);
        } catch (err: unknown) {
          if (readErrorDetails(err)?.dispatch === 'notSent') evidence.discardAttempt(attempt);
          throw err;
        } finally {
          if (sprintReset) bot.setControlState?.('sprint', false);
        }
        if (sent === false) {
          evidence.discardAttempt(attempt);
          return result('send_declined', 'blocked');
        }
        swings++;
        leaseAttempts.push(attempt);
        recordInput();
        session.lastSwingAt = recharge.recordSwing(this.clock());
        driver.markRelated?.(liveTarget);
        awaiting = { tracker: evidence, attempt, until: this.clock() + 5 * COMBAT_TICK_MS };
        if ((liveTarget.name === 'creeper' || latest.pressure.melee.length >= 2) && !evidence.summary().killed && latest.exit && snapshot.pos) {
          postStrike = { id: liveTarget.id, from: { ...snapshot.pos }, exit: latest.exit.pos, since: snapshot.now };
          committed = latest.exit;
        }
        await tick();
      }
      return result();
    } catch (err: unknown) {
      const errObj = err !== null && typeof err === 'object'
        ? (err as { code?: string; message?: string; details?: Record<string, unknown> })
        : null;
      const reasonName = signal.reason !== null && typeof signal.reason === 'object' && 'name' in signal.reason
        ? (signal.reason as { name?: unknown }).name
        : null;
      const timedOut = epoch === driver.epoch && (errObj?.code === E.TIMEOUT || reasonName === 'TimeoutError');
      if (timedOut || errObj?.code === E.OUT_OF_REACH || errObj?.code === E.UNCONFIRMED_EFFECT) {
        return result(errObj?.message, errObj?.code === E.UNCONFIRMED_EFFECT ? 'unconfirmed' : 'blocked');
      }
      if (errObj) {
        errObj.details = { ...(errObj.details ?? {}), ...swapMeta() };
      }
      throw err;
    } finally {
      session.combatPrepActive = false;
      rangedDebits?.close();
      setKeys([]);
      if (jumping && bot.jumpQueued) bot.jumpQueued = false;
      if (eating) {
        eating.controller.abort();
        await eating.work;
      }
      if (driver.epoch === epoch && driver.session === session) {
        if ((bot.health ?? 20) >= RECOVERED_HP || !cacheState.current?.decision?.sawDanger) {
          driver.autonomy?.recordCombatRecovery?.(false, epoch, generation);
        }
        if (!(op.isReflex && generation === driver.stopGeneration && !driver.stopLatch?.halted &&
            offhandShield() && cacheState.current?.decision.shield && cacheState.current.decision.sawDanger)) clearShield();
      }
      detach?.();
      if (session.combat === fight) session.combat = null;
      if (!op.isReflex && handChanged) await this._restoreHand(previousHand, session, generation, getItems, currentHeld);
    }
  }

  async _restoreHand(
    previous: CombatItemLike | null,
    session: CombatEncounterSessionLike,
    generation: number,
    getItems: () => CombatItemLike[],
    currentHeld: () => CombatItemLike | null,
  ): Promise<void> {
    const { driver, op } = this;
    const { bot, signal, epoch } = op;
    const guard = () => {
      const arbiter = driver._hostArbiter;
      if (signal.aborted || driver.controls?.signal?.aborted || epoch !== driver.epoch || generation !== driver.stopGeneration ||
          driver.stopLatch?.halted || bot.currentWindow || driver.session !== session || session.ended ||
          arbiter?.revoking || arbiter?.lease?.signal?.aborted || (arbiter?.lease && arbiter.lease.epoch !== epoch)) throw interrupted();
    };
    try {
      guard();
      const restore = deriveOperationContext(op, { guard });
      const current = currentHeld();
      if (!previous) {
        if (current) await driver._unequipHand?.(restore);
        return;
      }
      const items = getItems();
      const match = (i: CombatItemLike) => itemVariantKey(i) === itemVariantKey(previous);
      const item = items.find((i) => i.slot === previous.slot && match(i)) ?? items.find(match) ?? items.find((i) => i.name === previous.name);
      if (item && (!current || item.slot !== current.slot || itemVariantKey(item) !== itemVariantKey(current))) {
        await driver.equip(item, restore);
      }
    } catch {
      // An interrupted lease owns no late inventory writes.
    }
  }

  async _lookAtEntity(entity: CombatEntityLike | null | undefined, op: CombatEncounterOpLike = this.op): Promise<void> {
    const { bot } = op;
    if (!entity?.position || !bot?.entity?.position) return;
    const targetPt = vec(entity.position).offset(0, (entity.height ?? 1.8) * 0.65, 0);
    if (typeof this.driver.aimOnWire === 'function') {
      await this.driver.aimOnWire(targetPt, op);
      return;
    }
    const eyeY = bot.entity.position.y + (bot.entity.eyeHeight ?? 1.62);
    const dx = targetPt.x - bot.entity.position.x;
    const dy = targetPt.y - eyeY;
    const dz = targetPt.z - bot.entity.position.z;
    const yaw = Math.atan2(-dx, -dz);
    const pitch = Math.atan2(dy, Math.hypot(dx, dz));
    if (canWriteClientPacket(bot)) {
      sendPositionLookSync(bot, { position: bot.entity.position, yaw, pitch, onGround: bot.entity.onGround === true });
    }
  }

  async _executeRangedCycle({
    bot,
    driver,
    guard,
    deadline,
    epoch,
    live,
    weaponItem,
    tracker,
    tick,
    recordInput,
    rangedDebits,
    shouldYield,
  }: ExecuteRangedCycleInput): Promise<RangedCycleResult> {
    const cleanWeapon = weaponItem?.name?.replace(/^minecraft:/, '').toLowerCase() ?? 'bow';
    const isBow = cleanWeapon === 'bow';
    const loadedCrossbow = cleanWeapon === 'crossbow' && isCrossbowLoaded(weaponItem);
    const multishot = hasMultishotEnchant(weaponItem);
    const terrain = driver.terrain?.();
    const rawEyeHeight = bot.entity.eyeHeight;
    const eyeHeight = typeof rawEyeHeight === 'number' && Number.isFinite(rawEyeHeight) ? rawEyeHeight : 1.62;
    const eyePos = { x: bot.entity.position.x, y: bot.entity.position.y + eyeHeight, z: bot.entity.position.z };
    const players = collectOtherPlayers(bot.entities, bot.entity, { includeFriendly: true, target: live });
    const projName = loadedCrossbow ? (readCrossbowProjectileName(weaponItem) ?? 'arrow') : 'arrow';
    const speed = isBow ? BOW_FULL_SPEED : (projName === 'firework_rocket' ? CROSSBOW_FIREWORK_SPEED : CROSSBOW_SPEED);
    const gravity = projName === 'firework_rocket' ? 0 : 0.05;

    const sol = solveBallisticAim({
      eyePos,
      targetPos: live.position,
      targetVelocity: live.velocity ?? null,
      targetWidth: live.width ?? 0.6,
      targetHeight: live.height ?? 1.8,
      targetOnGround: live.onGround !== false,
      weaponName: cleanWeapon,
      speed,
      gravity,
      terrain,
      players,
      multishot,
    });
    if (sol.blockedByPlayer) {
      throw notSent(error(E.POLICY_DENIED, 'Player in bow line of fire.', undefined));
    }
    if (sol.obstructed) {
      return { fired: false, blockedReason: 'line_of_fire_blocked', canFallbackMelee: true };
    }

    if (canWriteClientPacket(bot)) {
      sendPositionLookSync(bot, { position: bot.entity.position, yaw: sol.yaw, pitch: sol.pitch, onGround: bot.entity.onGround === true });
    }
    guard();
    const dispatchAmmo = (loaded: boolean, send: () => unknown) => rangedDebits ? rangedDebits.dispatch(weaponItem, loaded, send) : send();

    if (loadedCrossbow) {
      const curLive = bot.entities?.[live.id];
      if (curLive !== live || curLive.isValid === false || shouldYield()) {
        return { fired: false, retry: true };
      }
      const att = tracker.recordAttempt({
        epoch,
        entityId: live.id,
        entityUuid: live.uuid ?? null,
        entity: live,
        weaponName: cleanWeapon,
        kind: 'ranged',
        projectileName: projName,
      });
      const sent = dispatchAmmo(true, () => sendUseItem(bot, { hand: 0, instant: true }));
      if (sent === false) {
        tracker.discardAttempt(att);
        return { fired: false, blockedReason: 'send_declined', canFallbackMelee: false };
      }
      recordInput();
      return { fired: true, attempt: att, flightMs: (sol.flightTicks ?? 4) * COMBAT_TICK_MS };
    }

    const holdMs = isBow ? Math.min(1000, Math.max(200, deadline - this.clock() - 100)) : crossbowLoadTimeMs(weaponItem);
    const sentStart = sendUseItem(bot, { hand: 0, instant: false });
    if (sentStart === false) {
      return { fired: false, blockedReason: 'send_declined', canFallbackMelee: false };
    }
    const startAt = this.clock(), release = () => bot.deactivateItem?.();
    const releaseAmmo = () => {
      const sent = dispatchAmmo(false, release);
      if (sent !== false) recordInput();
      return sent;
    };
    const holdState: CombatActiveHoldLike = {
      epoch,
      hand: 0,
      slot: handSlot(bot),
      itemName: cleanWeapon,
      isBow,
      quickBarSlot: bot.quickBarSlot,
      // Completing a crossbow charge can spend a round even when the shot is cancelled.
      ...(!isBow && { release: () => this.clock() - startAt >= holdMs ? releaseAmmo() : release() }),
    };
    driver._activeHold = holdState;
    recordInput();

    try {
      const targetDeadline = Math.min(deadline - 50, startAt + holdMs);
      while (this.clock() < targetDeadline) {
        guard();
        const curLive = bot.entities?.[live.id];
        if (curLive !== live || curLive.isValid === false || !curLive.position || shouldYield()) return { fired: false, retry: true };
        const curEye = { x: bot.entity.position.x, y: bot.entity.position.y + eyeHeight, z: bot.entity.position.z };
        const stepSol = solveBallisticAim({
          eyePos: curEye,
          targetPos: curLive.position,
          targetVelocity: curLive.velocity ?? null,
          targetWidth: curLive.width ?? 0.6,
          targetHeight: curLive.height ?? 1.8,
          targetOnGround: curLive.onGround !== false,
          weaponName: cleanWeapon,
          speed: isBow ? bowSpeedForChargeMs(Math.max(200, this.clock() - startAt)) : speed,
          gravity,
          terrain,
          players: collectOtherPlayers(bot.entities, bot.entity, { includeFriendly: true, target: live }),
          multishot,
        });
        if (stepSol.blockedByPlayer) throw error(E.POLICY_DENIED, 'Player in bow line of fire.', undefined);
        if (canWriteClientPacket(bot)) {
          sendPositionLookSync(bot, { position: bot.entity.position, yaw: stepSol.yaw, pitch: stepSol.pitch, onGround: bot.entity.onGround === true });
        }
        await tick();
      }
      guard();
      const finalTarget = bot.entities?.[live.id];
      if (finalTarget !== live || finalTarget.isValid === false || !finalTarget.position || shouldYield()) return { fired: false, retry: true };
      if (!isBow && this.clock() - startAt < holdMs) {
        return { fired: false, blockedReason: 'timeout', canFallbackMelee: true };
      }
      const actualSpeed = isBow ? bowSpeedForChargeMs(Math.max(200, this.clock() - startAt)) : speed;
      const finalEye = { x: bot.entity.position.x, y: bot.entity.position.y + eyeHeight, z: bot.entity.position.z };
      const finalSol = solveBallisticAim({
        eyePos: finalEye,
        targetPos: finalTarget.position,
        targetVelocity: finalTarget.velocity ?? null,
        targetWidth: finalTarget.width ?? 0.6,
        targetHeight: finalTarget.height ?? 1.8,
        targetOnGround: finalTarget.onGround !== false,
        weaponName: cleanWeapon,
        speed: actualSpeed,
        gravity,
        terrain,
        players: collectOtherPlayers(bot.entities, bot.entity, { includeFriendly: true, target: live }),
        multishot,
      });
      if (finalSol.blockedByPlayer) throw error(E.POLICY_DENIED, 'Player in bow line of fire.', undefined);
      if (finalSol.obstructed) return { fired: false, blockedReason: 'line_of_fire_blocked', canFallbackMelee: true };
      if (canWriteClientPacket(bot)) {
        sendPositionLookSync(bot, { position: bot.entity.position, yaw: finalSol.yaw, pitch: finalSol.pitch, onGround: bot.entity.onGround === true });
      }
      const att = tracker.recordAttempt({
        epoch,
        entityId: live.id,
        entityUuid: finalTarget.uuid ?? null,
        entity: finalTarget,
        weaponName: cleanWeapon,
        kind: 'ranged',
        projectileName: projName,
      });
      driver._activeHold = null;
      if (releaseAmmo() === false) {
        if (isBow) cancelHeldUse(bot, { isBow: true, hand: 0, currentQuickBarSlot: holdState.quickBarSlot });
        tracker.discardAttempt(att);
        return { fired: false, blockedReason: 'send_declined' };
      }
      if (!isBow) {
        const sentFire = sendUseItem(bot, { hand: 0, instant: true });
        if (sentFire === false) {
          tracker.discardAttempt(att);
          return { fired: false, blockedReason: 'send_declined' };
        }
        recordInput();
      }
      return { fired: true, attempt: att, flightMs: (finalSol.flightTicks ?? 4) * COMBAT_TICK_MS };
    } finally {
      if (driver._activeHold === holdState) {
        driver._activeHold = null;
        if (isBow) cancelHeldUse(bot, { isBow: true, hand: 0, currentQuickBarSlot: holdState.quickBarSlot });
        else holdState.release?.();
      }
    }
  }
}

export function runCombatEncounter(
  driver: CombatEncounterDriverLike,
  op: CombatEncounterOpLike,
  opts: CombatEncounterOptions = {},
) {
  return new CombatEncounter({ driver, op, opts }).run();
}
