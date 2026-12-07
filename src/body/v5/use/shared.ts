import {
  ContractError,
  ERROR_CODES as E,
  EFFECT_CERTAINTY as FX,
  LIMITS,
  TWO_TALL_PLANTS,
  isAirBlockName,
} from '../../../contracts/index.js';
import { isNonCombatEntity } from '../../../policy/index.js';
import { deriveOperationContext } from '../../action-txn.js';
import { isCreeperFusing } from '../../combat/targeting.js';
import { ProjectileShotTracker, readCrossbowProjectileName } from '../../combat/projectile-763.js';
import { blockProperties, cell, distance, key, offset } from '../../navigation/terrain.js';
import { WorldGeometry, hasExposedSurface } from '../../navigation/work-geometry.js';
import type { TerrainCellDesc, TerrainViewLike as NavTerrainViewLike } from '../../navigation/types.js';
import { occupiedByEntity } from '../../placement-verifier.js';
import { compilePlacementSpec, resolveItemToPlacementBlocks } from '../../world/placement-spec.js';
import { computeLookAngles, sendPositionLookSync } from '../../protocol/input-763.js';
import { canWriteClientPacket, clientChannel } from '../../protocol/protocol-adapter.js';
import {
  asFiniteNumber,
  asRecord,
  errorCode,
  type BlockLike,
  type ConnectedMineflayerBotLike,
  type EntityLike,
  type MineflayerBotLike,
  type MinecraftDataLike,
  type OperationContextLike,
  type SlotItemLike,
  type TerrainCellLike,
  type TerrainViewLike,
  type UnknownRecord,
  type Vec3Like,
  type WindowLike,
  type WorkHitLike,
  type WorkPoseLike,
} from '../../protocol/types.js';

export interface ActionTxnSlotChange {
  slot: number | null;
  before?: SlotItemLike | null;
  after?: SlotItemLike | null;
  countDelta: number;
  damageDelta?: number | null;
  transformed?: boolean;
}

export interface ActionTxnBlockChange {
  pos: Vec3Like;
  beforeState?: string | null;
  afterState?: string | null;
  afterStateId?: number | null;
  properties?: UnknownRecord | null;
}

export interface ActionTxnWindowOpened {
  id?: number | null;
  type?: string | number | null;
  title?: string | null;
  slotCount?: number | null;
  generation?: number | null;
  partnerPos?: Vec3Like | null;
}

export interface ActionTxnVitalsDelta {
  foodBefore?: number | null;
  foodAfter?: number | null;
  healthBefore?: number | null;
  healthAfter?: number | null;
}

export interface ActionTxnObserved {
  changedBlocks: ActionTxnBlockChange[];
  changedSlots: ActionTxnSlotChange[];
  windowOpened: ActionTxnWindowOpened | null;
  windowOpenPending: boolean;
  vitalsDelta: ActionTxnVitalsDelta | null;
  entityDelta: unknown;
  slept?: boolean;
  truncated: boolean;
}

export interface ActionTxnResult {
  status?: string;
  dispatch?: string;
  effects?: string;
  confirmed?: boolean;
  goalMet?: boolean | null;
  rejected?: boolean;
  reason?: string;
  observed?: ActionTxnObserved;
  missingEvidence?: string[];
  fencedCells?: unknown[];
  _settleAbortedClean?: () => void;
}

export interface UseResult {
  status: string;
  dispatch?: string;
  confirmed: boolean;
  effects?: string;
  observed: ActionTxnObserved;
  missingEvidence: string[];
  fencedCells: unknown[];
  reason?: string;
  message?: string;
  [key: string]: unknown;
}

export type UseTerrainCell = TerrainCellDesc;
export type UseTerrainView = NavTerrainViewLike;

export interface UseHit {
  point: Vec3Like;
  normal: Vec3Like;
  delta?: Vec3Like;
  support?: Vec3Like;
  pos?: Vec3Like;
  jumping?: boolean;
  yawHint?: number;
  pitchHint?: number;
  [key: string]: unknown;
}

export interface UseGeometryLike {
  hit(mode: string, pose: { feet: Vec3Like; eye?: Vec3Like; eyeHeight?: number; width?: number; height?: number }, targetPos: Vec3Like, opts?: UnknownRecord): UseHit | null;
  ready(mode: string, pose: { feet: Vec3Like; eye?: Vec3Like; eyeHeight?: number; width?: number; height?: number }, targetPos: Vec3Like, opts?: UnknownRecord): UseHit | null;
  surfaces(mode: string, pos: Vec3Like, opts?: UnknownRecord): Iterable<unknown>;
  entityDistance(pose: WorkPoseLike, entity: EntityLike): { visible: boolean; distance: number };
}

export interface PlacementFootprintEntry {
  pos: Vec3Like;
  expectedStates: string[];
  expectedProps?: UnknownRecord;
  allowedStateIds?: number[] | Set<number>;
  [key: string]: unknown;
}

export interface PlacementSpecLike {
  block: string;
  kind?: string;
  expectedItem?: string;
  footprint: PlacementFootprintEntry[];
  inPlaceMerge?: boolean;
  requireSneakIfAdjacentChest?: boolean;
  clickHeight?: unknown;
  yawHint?: number;
  pitchHint?: number;
  allowSupport: (target: Vec3Like, support: Vec3Like) => boolean;
  [key: string]: unknown;
}

export interface UsePolicyLike {
  checkUse(req: { worldProfile?: string; dimension: string; pos: Vec3Like; bufferRadius: number }): {
    allowed: boolean;
    code?: string;
    reason?: string;
  };
  checkWrite(req: {
    action: string;
    worldProfile?: string;
    dimension: string;
    pos: Vec3Like;
    isTargetEmpty: boolean;
    allowOverwrite: boolean;
  }): {
    allowed: boolean;
    code?: string;
    reason?: string;
  };
}

export interface UseActiveHold {
  epoch?: number;
  hand?: number | string;
  slot?: number | null;
  itemName?: string | null;
  isBow?: boolean;
  quickBarSlot?: number;
  startedAt?: number;
  [key: string]: unknown;
}

export interface AbandonedWindowOpenMeta {
  expiresAt: number;
  epoch: number;
  family?: string | null;
  entityId?: number;
  pos?: Vec3Like;
}

export interface ShieldSessionLike {
  shieldRaised?: boolean;
  shieldRaisedAt?: number | null;
  shieldWarmupMs?: number;
}

export interface UseSessionLike extends ShieldSessionLike {
  slotReceipt?: number;
  expectingWindowOpen?: boolean;
  abandonedWindowOpen?: AbandonedWindowOpenMeta | null;
  closingOrphanWindow?: { id?: number; generation?: number; epoch?: number; expiresAt?: number } | null;
  lastOpenedContainer?: {
    block?: unknown;
    windowId?: unknown;
    epoch?: number;
    dimension?: string | null;
    generation?: number | null;
    pos?: Vec3Like;
    partnerPos?: Vec3Like | null;
    openedAt?: number;
  } | null;
  shotTracker?: unknown;
  combat?: {
    tracker?: { recordShot?: (info: UnknownRecord) => unknown; [key: string]: unknown };
    [key: string]: unknown;
  } | null;
}

export interface UseOpLike extends OperationContextLike {
  bot: ConnectedMineflayerBotLike;
  epoch: number;
  signal: AbortSignal;
  guard: () => void;
  softYieldSignal?: AbortSignal | null;
  mutationRecord?: { markInput?: () => void; [key: string]: unknown };
  _dispatched?: boolean;
  markDispatched?: () => void;
  markFirstInput?: () => void;
}

export interface UseActionTxnRunner {
  run(opts: UnknownRecord, sendFn: () => unknown): Promise<ActionTxnResult>;
}

export interface UseLedgerLike {
  seq?: number;
  inventoryStateStale?: boolean;
  item(slot: number): SlotItemLike | null;
  close?(win: WindowLike): void;
}

export interface PrepStepResult {
  ok: boolean;
  mutated?: boolean;
  status?: string;
  dispatch?: string;
  effects?: string;
  reason?: string;
  prepFailedStep?: unknown;
}

export interface UseDriverLike {
  epoch: number;
  data?: MinecraftDataLike;
  profile?: { name?: string };
  blockPolicy?: UsePolicyLike;
  navigationPort?: { blockPolicy?: UsePolicyLike; profile?: string } | null;
  session?: UseSessionLike | null;
  ledger?: UseLedgerLike;
  verifier?: { maxFencedCells?: number };
  controls?: AbortController;
  _activeHold?: UseActiveHold | null;
  placementSlotReconcileMs?: number;
  actionTxn: UseActionTxnRunner;
  operation<T = unknown>(
    ctx: OperationContextLike | null | undefined,
    fn: (op: UseOpLike) => T,
    cap?: string | null,
    target?: unknown
  ): Promise<Awaited<T>>;
  _rawTerrain?(): UseTerrainView;
  terrain(): UseTerrainView;
  geometry(terrain?: UseTerrainView | null): UseGeometryLike | WorldGeometry | UnknownRecord;
  workPose(): WorkPoseLike;
  workHit?(mode: string, pos: Vec3Like, bot: MineflayerBotLike, opts?: UnknownRecord): WorkHitLike | null;
  placeHit?(
    pos: Vec3Like,
    bot: MineflayerBotLike,
    allowSupport?: (target: Vec3Like, support: Vec3Like) => boolean,
    sneak?: boolean,
    witness?: UseHit | null,
    opts?: UnknownRecord
  ): UseHit | null;
  prepareJumpPlacement?(
    op: OperationContextLike,
    hit: WorkHitLike,
    options?: UnknownRecord
  ): Promise<{ hit?: UseHit; support?: Vec3Like; normal?: Vec3Like; [key: string]: unknown } | UseHit | undefined>;
  aimOnWire(point: Vec3Like, op: OperationContextLike, opts?: UnknownRecord): Promise<unknown>;
  rawBlock?(pos: Vec3Like): BlockLike | null;
  authoritativeCount(name: string, lastSlot?: number): number;
  isProtectedCell?(pos: Vec3Like, dimension: string | null | undefined): boolean;
  itemCooldownRemainingMs?(itemName: string, now?: number): number;
  isUltrawarm?(): boolean | null;
  bedWorks?(): boolean | null;
  respawnAnchorWorks?(): boolean | null;
  runNavigation?(goal: unknown, spec: unknown, op: OperationContextLike): Promise<UnknownRecord>;
  syncPlayerInventory?(op: OperationContextLike, ready?: (() => boolean) | null, timeoutMs?: number): Promise<void>;
  syncWindowOnce?(
    window: WindowLike | null | undefined,
    scope: UnknownRecord,
    timeoutMs?: number
  ): Promise<{ timedOut: boolean; failed?: boolean }>;
  closeWindowSafely?(s: UseSessionLike | null | undefined, bot: MineflayerBotLike, win: WindowLike | null | undefined): boolean;
  closeAbandonedPacketWindow?(s: UseSessionLike | null | undefined, bot: MineflayerBotLike, windowId: number): boolean;
  executePrepSteps?(op: OperationContextLike, steps: unknown[]): Promise<PrepStepResult>;
}

export interface UseAimArgs {
  pos?: Vec3Like;
  point?: Vec3Like;
  normal?: Vec3Like;
  cursor?: Vec3Like;
  localPoint?: Vec3Like | null;
  entityId?: number;
  fluidSource?: Vec3Like;
  [key: string]: unknown;
}

export interface UseWantArgs {
  block?: string;
  props?: UnknownRecord;
  targetProps?: UnknownRecord;
  window?: boolean;
  portalFrame?: Vec3Like[];
  [key: string]: unknown;
}

export interface UseState {
  args: UnknownRecord;
  via: 'held' | 'block' | 'entity';
  hand: 'main' | 'off';
  handWire: 0 | 1;
  explicitPosture: boolean;
  posture: 'stand' | 'sneak';
  gesture: 'tap' | 'hold' | 'release' | 'cancel' | 'fire';
  holdMs: number;
  timeoutMs: number;
  approachTimeoutMs: number;
  aim: UseAimArgs;
  want: UseWantArgs;
  autoApproach: boolean;
  dimension: string;
  policy: UsePolicyLike;
  profileName: string | undefined;
  terrain: UseTerrainView;
  authUse: (cells: Iterable<Vec3Like>, opts?: { bufferRadius?: number; skipCache?: boolean }) => UseResult | null;
  authWrite: (
    cells: Iterable<Vec3Like>,
    opts?: {
      action?: string;
      allowOverwrite?: boolean;
      isEmpty?: ((cell: UseTerrainCell, pos: Vec3Like) => boolean) | null;
    }
  ) => UseResult | null;
  activeSlot: number | null;
  ledgerHeld: SlotItemLike | null;
  liveHeld: SlotItemLike | null | undefined;
  heldName: string | null;
  heldItemSnapshot: SlotItemLike | null;
}

export interface BlockUseSubContext {
  state: UseState;
  targetPos: Vec3Like;
  effectiveWant: UseWantArgs;
  isSameBlockToggle: boolean;
  isTransformToolHeld: boolean;
  isToolTransformWithWantBlock: boolean;
  enableSneak: () => void;
  isSneaking: () => boolean;
}

export const DRINKABLE_CONSUMABLES = new Set(['potion', 'milk_bucket', 'honey_bottle']);
export const MAX_HOLD_MS = 15_000;
export const WORK_REACH = LIMITS.BUILD_SMALL_MAX_REACH;
export const PORTAL_SCAN_LIMIT = 441;
export const SHIELD_WARMUP_MS = 250;

export function deactivateBotItem(bot: MineflayerBotLike | null | undefined): void {
  const fn = bot?.deactivateItem;
  if (typeof fn === 'function') fn.call(bot);
}

export function isToggleableInteractiveBlock(name: string | null | undefined): boolean {
  if (!name) return false;
  return (
    (name.endsWith('_door') && name !== 'iron_door') ||
    (name.endsWith('_trapdoor') && name !== 'iron_trapdoor') ||
    name.endsWith('_fence_gate') ||
    name === 'lever' ||
    name.endsWith('_button') ||
    name === 'repeater' ||
    name === 'comparator' ||
    name === 'daylight_detector'
  );
}

export async function reconcilePlacementSlot(
  driver: UseDriverLike,
  op: UseOpLike,
  txn: ActionTxnResult | null | undefined,
  { activeSlot, heldName }: { activeSlot?: number | null; heldName?: string | null }
): Promise<void> {
  if (!txn || txn.effects !== FX.CONFIRMED || txn.goalMet === false) return;
  if (activeSlot == null || !heldName) return;
  const bot = op?.bot;
  if (bot?.game?.gameMode === 'creative') return;
  const waitMs = Number.isFinite(driver?.placementSlotReconcileMs) ? (driver.placementSlotReconcileMs as number) : 60;
  if (waitMs <= 0) return;
  const alreadyObserved = txn.observed?.changedSlots?.some(
    (s) => s.slot === activeSlot && s.before?.name === heldName && (s.countDelta < 0 || s.after?.name !== heldName)
  );
  if (alreadyObserved) return;
  const beforeItem = driver.ledger?.item?.(activeSlot) ?? null;
  if (!beforeItem || beforeItem.name !== heldName) return;
  const client = clientChannel(bot);
  if (typeof client?.on !== 'function' || typeof client?.off !== 'function') return;
  const startSeq = driver.session?.slotReceipt ?? 0;
  const beforeCount = beforeItem.count ?? 0;
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      client.off?.('set_slot', onPacket);
      client.off?.('window_items', onPacket);
      op.signal?.removeEventListener?.('abort', finish);
      resolve();
    };
    const onPacket = (rawPkt: unknown) => {
      const pkt = asRecord(rawPkt);
      if (pkt?.windowId !== 0 && pkt?.windowId !== -2) return;
      const cur = driver.ledger?.item?.(activeSlot) ?? null;
      if (!cur || cur.name !== heldName || (cur.count ?? 0) < beforeCount || (driver.session?.slotReceipt ?? 0) > startSeq) {
        finish();
      }
    };
    const timer = setTimeout(finish, waitMs);
    client.on?.('set_slot', onPacket);
    client.on?.('window_items', onPacket);
    op.signal?.addEventListener?.('abort', finish, { once: true });
  });
}

export function isShieldBlocking(session: ShieldSessionLike | null | undefined, now = Date.now()): boolean {
  if (!session?.shieldRaised) return false;
  if (!Number.isFinite(session.shieldRaisedAt)) return true;
  const warmupMs = Number.isFinite(session.shieldWarmupMs) ? (session.shieldWarmupMs as number) : SHIELD_WARMUP_MS;
  return now - (session.shieldRaisedAt as number) >= warmupMs;
}

export const INTERACTABLE_OBJECT_NAMES = new Set([
  'boat',
  'chest_boat',
  'minecart',
  'chest_minecart',
  'furnace_minecart',
  'hopper_minecart',
  'tnt_minecart',
  'command_block_minecart',
  'spawner_minecart',
  'item_frame',
  'glow_item_frame',
  'armor_stand',
  'leash_knot',
  'interaction',
]);

export const NON_MOUNT_WINDOW_ENTITIES = new Set([
  'villager',
  'wandering_trader',
  'chest_minecart',
  'hopper_minecart',
]);

export const MOUNTABLE_WINDOW_ENTITIES = new Set([
  'chest_boat',
  'horse',
  'donkey',
  'mule',
  'llama',
  'trader_llama',
  'camel',
]);

export function rawTerrainOf(driver: UseDriverLike): UseTerrainView {
  return (driver._rawTerrain?.() ?? driver.terrain()) as UseTerrainView;
}

export function rawGeometryOf(driver: UseDriverLike): UseGeometryLike {
  return driver.geometry(rawTerrainOf(driver)) as UseGeometryLike;
}

export function emptyObserved(): ActionTxnObserved {
  return {
    changedBlocks: [],
    changedSlots: [],
    windowOpened: null,
    windowOpenPending: false,
    vitalsDelta: null,
    entityDelta: null,
    truncated: false,
  };
}

export function normalizeUseResult(res: UnknownRecord & { status: string; confirmed?: boolean; effects?: string }): UseResult {
  return {
    observed: emptyObserved(),
    missingEvidence: [],
    fencedCells: [],
    ...res,
    confirmed: res.confirmed ?? res.effects === FX.CONFIRMED,
  };
}

export function txnToUseResult(
  txn: ActionTxnResult,
  extra: UnknownRecord = {},
  { allowWindowNotOpened = false }: { allowWindowNotOpened?: boolean } = {}
): UseResult {
  const isBlocked = txn.dispatch === 'notSent' || txn.status === 'blocked';
  if (txn.rejected === true || txn.reason === 'rejected_by_server') {
    return normalizeUseResult({
      ...txn,
      ...extra,
      status: 'blocked',
      dispatch: txn.dispatch ?? 'sent',
      effects: FX.CONFIRMED,
      confirmed: false,
      fencedCells: [],
      reason: 'rejected_by_server',
    });
  }
  if (!isBlocked && txn.observed?.windowOpenPending && !txn.observed?.windowOpened) {
    return normalizeUseResult({
      ...txn,
      ...extra,
      status: 'unconfirmed',
      effects: FX.UNKNOWN,
      confirmed: false,
      reason: 'window_open_pending',
    });
  }
  if (
    !isBlocked &&
    allowWindowNotOpened &&
    !txn.observed?.windowOpenPending &&
    !txn.observed?.windowOpened &&
    !txn.observed?.changedBlocks?.length &&
    !txn.observed?.changedSlots?.length &&
    !txn.observed?.vitalsDelta &&
    !txn.observed?.entityDelta
  ) {
    const unknown = txn.effects === FX.UNKNOWN;
    return normalizeUseResult({
      ...txn,
      ...extra,
      status: unknown ? 'unconfirmed' : 'blocked',
      dispatch: txn.dispatch ?? 'sent',
      effects: unknown ? FX.UNKNOWN : txn.effects,
      confirmed: false,
      ...(unknown ? {} : { fencedCells: [] }),
      reason: 'window_not_opened',
    });
  }
  const confirmed = !isBlocked && txn.effects === FX.CONFIRMED && txn.goalMet !== false;
  return normalizeUseResult({
    ...txn,
    ...extra,
    status: isBlocked ? 'blocked' : confirmed ? 'ok' : 'unconfirmed',
    confirmed,
  });
}

export function blocked(reason: string, extra: UnknownRecord = {}): UseResult {
  return {
    status: 'blocked',
    dispatch: 'notSent',
    confirmed: false,
    effects: FX.CONFIRMED,
    observed: emptyObserved(),
    missingEvidence: [],
    fencedCells: [],
    reason,
    ...extra,
  };
}

export function isInteractableEntity(
  entity: EntityLike | null | undefined,
  _entitiesByName?: Readonly<Record<string, object | undefined>>,
  _heldName?: string | null
): boolean {
  if (!entity || typeof entity !== 'object' || entity.isValid === false) return false;
  if (typeof entity.name === 'string' && INTERACTABLE_OBJECT_NAMES.has(entity.name)) return true;
  if (isNonCombatEntity(entity)) return false;
  return true;
}

export function dedupeCells(cells: Iterable<Vec3Like | null | undefined>): Vec3Like[] {
  const byKey = new Map<string, Vec3Like>();
  for (const p of cells) {
    if (!isFiniteIntPos(p)) continue;
    const k = key(p);
    if (!byKey.has(k)) byKey.set(k, { x: p.x, y: p.y, z: p.z });
  }
  return [...byKey.values()];
}

export const TWO_TALL_PLACEABLES = new Set([
  ...TWO_TALL_PLANTS,
  'armor_stand',
]);

export function yawToHorizontalFacing(yaw: number | null | undefined): 'north' | 'south' | 'east' | 'west' {
  if (typeof yaw !== 'number' || !Number.isFinite(yaw)) return 'north';
  const dx = -Math.sin(yaw);
  const dz = -Math.cos(yaw);
  if (Math.abs(dx) >= Math.abs(dz)) return dx >= 0 ? 'east' : 'west';
  return dz <= 0 ? 'north' : 'south';
}

export function needsFacingCheck(
  data: MinecraftDataLike | null | undefined,
  blockName: string | null | undefined,
  spec: PlacementSpecLike | null = null
): boolean {
  if (spec?.footprint?.some((f) => f.expectedProps && ('facing' in f.expectedProps || 'rotation' in f.expectedProps))) {
    return true;
  }
  const blockDef = blockName ? data?.blocksByName?.[blockName] : undefined;
  const states = blockDef?.states;
  if (Array.isArray(states)) {
    return states.some((s) => {
      const rec = asRecord(s);
      return rec?.name === 'facing' || rec?.name === 'horizontal_facing' || rec?.name === 'rotation';
    });
  }
  return Boolean(
    blockName &&
      /_(bed|door|trapdoor|stairs|chest|furnace|smoker|gate|anvil|banner|skull|head|sign|terracotta|repeater|comparator|observer|piston|dispenser|dropper|hopper|lectern|loom|beehive|bee_nest|stonecutter|grindstone)$/.test(
        blockName
      )
  );
}

export function resolvePlaceableFootprint(
  terrain: UseTerrainView,
  bot: MineflayerBotLike,
  adjPlacePos: Vec3Like,
  heldName: string,
  { yawHint, data = null }: { yawHint?: number; data?: MinecraftDataLike | null } = {}
): { cells: Vec3Like[]; spec: PlacementSpecLike | null; plannedFacing: string | null } {
  const effectiveYaw = Number.isFinite(yawHint) ? (yawHint as number) : (bot.entity?.yaw ?? 0);
  const rawFacing = yawToHorizontalFacing(effectiveYaw);
  const candidates = resolveItemToPlacementBlocks(data, heldName);
  const blockName = candidates[0] ?? heldName;
  try {
    const props = blockName.endsWith('_bed')
      ? { facing: rawFacing }
      : {};
    const spec = compilePlacementSpec(terrain, { pos: adjPlacePos, block: blockName, props }) as PlacementSpecLike;
    const plannedFacing = needsFacingCheck(data, blockName, spec) ? rawFacing : null;
    return { cells: spec.footprint.map((f) => f.pos), spec, plannedFacing };
  } catch {
    const plannedFacing = needsFacingCheck(data, blockName, null) ? rawFacing : null;
    if (TWO_TALL_PLACEABLES.has(blockName)) {
      return { cells: [adjPlacePos, offset(adjPlacePos, 0, 1, 0)], spec: null, plannedFacing };
    }
    return { cells: [adjPlacePos], spec: null, plannedFacing };
  }
}

export function isCellOccupiedByEntity(
  driver: UseDriverLike,
  pos: Vec3Like,
  state: { stateId?: number; name?: string; properties?: UnknownRecord }
): boolean {
  return Boolean(Reflect.apply(occupiedByEntity, undefined, [driver, pos, state]));
}

export function findOccupiedFootprintCell(driver: UseDriverLike, footprint: PlacementFootprintEntry[]): Vec3Like | null {
  for (const fp of footprint) {
    const allowedIds = fp.allowedStateIds;
    const hasIds = Array.isArray(allowedIds) ? allowedIds.length > 0 : allowedIds instanceof Set ? allowedIds.size > 0 : false;
    const states: Array<{ stateId?: number; name?: string; properties?: UnknownRecord }> = hasIds && allowedIds
      ? [...allowedIds].map((stateId) => ({ stateId }))
      : fp.expectedStates.map((name) => ({ name, properties: fp.expectedProps }));
    if (states.some((s) => isCellOccupiedByEntity(driver, fp.pos, s))) return fp.pos;
  }
  return null;
}

export function sameCell(a: Vec3Like | null | undefined, b: Vec3Like | null | undefined): boolean {
  return Boolean(a && b && a.x === b.x && a.y === b.y && a.z === b.z);
}

export function isAirName(name: string | null | undefined): boolean {
  return isAirBlockName(name);
}

export function hasUnbreaking(item: SlotItemLike | null | undefined): boolean {
  if (!item) return false;
  if (Array.isArray(item.enchants)) {
    return item.enchants.some((e) => String(e?.name ?? e?.id ?? '').includes('unbreaking'));
  }
  const nbt = asRecord(item.nbt);
  const nbtValue = asRecord(nbt?.value);
  const enchantments = asRecord(nbtValue?.Enchantments);
  const enchantValue = asRecord(enchantments?.value);
  const list = enchantValue?.value;
  if (Array.isArray(list)) {
    return list.some((entry) => {
      const rec = asRecord(entry);
      const idRec = asRecord(rec?.id);
      return String(idRec?.value ?? rec?.id ?? '').includes('unbreaking');
    });
  }
  return false;
}

export function matchesProps(expected: UnknownRecord | null | undefined, actual: UnknownRecord | null | undefined): boolean {
  if (!expected) return true;
  for (const [k, v] of Object.entries(expected)) {
    if (actual?.[k] !== v) return false;
  }
  return true;
}

export function dispatchSyncOrAsync<T>(op: UseOpLike, fn: () => T): T {
  op.guard();
  const wasDispatched = Boolean(op._dispatched);
  op._dispatched = true;
  op.markDispatched?.();
  const result = fn();
  if (result === false) {
    if (!wasDispatched) op._dispatched = false;
  } else {
    op.markFirstInput?.();
    op.mutationRecord?.markInput?.();
  }
  return result;
}

export function isFiniteIntPos(p: unknown): p is Vec3Like {
  if (!p || typeof p !== 'object') return false;
  const v = p as Record<string, unknown>;
  return Number.isSafeInteger(v.x) && Number.isSafeInteger(v.y) && Number.isSafeInteger(v.z);
}

export function eyePosOf(bot: ConnectedMineflayerBotLike): Vec3Like {
  const p = bot.entity.position;
  const eyeHeight = asFiniteNumber(bot.entity.eyeHeight) ?? 1.62;
  return { x: p.x, y: p.y + eyeHeight, z: p.z };
}

export function isUnitNormal(n: unknown): n is Vec3Like {
  return isFiniteIntPos(n) && Math.abs(n.x) + Math.abs(n.y) + Math.abs(n.z) === 1;
}

export function isPointInVoxel(pt: unknown, voxel: Vec3Like | null | undefined, eps = 1e-3): boolean {
  if (!pt || typeof pt !== 'object' || !voxel) return false;
  const p = pt as Record<string, unknown>;
  return (['x', 'y', 'z'] as const).every((k) => {
    const val = p[k];
    return typeof val === 'number' && Number.isFinite(val) && val >= voxel[k] - eps && val <= voxel[k] + 1 + eps;
  });
}

export function shapeUnionBounds(shapes: number[][] | null | undefined): {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
} {
  if (!Array.isArray(shapes) || shapes.length === 0) {
    return { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 };
  }
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const s of shapes) {
    if (s[0] < minX) minX = s[0];
    if (s[1] < minY) minY = s[1];
    if (s[2] < minZ) minZ = s[2];
    if (s[3] > maxX) maxX = s[3];
    if (s[4] > maxY) maxY = s[4];
    if (s[5] > maxZ) maxZ = s[5];
  }
  return { minX, minY, minZ, maxX, maxY, maxZ };
}

export function resolveBlockHit(
  driver: UseDriverLike,
  bot: MineflayerBotLike,
  targetPos: Vec3Like,
  aim: UseAimArgs = {},
  { sneak = false }: { sneak?: boolean } = {}
): UseHit | null {
  if (aim?.normal !== undefined) {
    if (!isFiniteIntPos(aim.normal) || !isUnitNormal(aim.normal)) return null;
  }
  const pose = bot?.entity?.position
    ? WorldGeometry.pose(bot.entity, { sneak })
    : driver.workPose();
  const hitOpts: UnknownRecord = {
    ...(aim?.normal && { normal: aim.normal }),
    ...(aim?.cursor && { delta: aim.cursor }),
    sneak,
  };
  return rawGeometryOf(driver).hit('use', pose, targetPos, hitOpts);
}

export function detectNetherPortalInterior(terrain: UseTerrainView, start: Vec3Like): Vec3Like[] | null {
  const startBlock = terrain.at(start);
  if (!startBlock.loaded || (!startBlock.isAir && startBlock.name !== 'fire')) return null;

  for (const axes of [
    [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0]],
    [[0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]],
  ]) {
    const queue: Vec3Like[] = [start];
    const visited = new Map<string, Vec3Like>([[key(start), start]]);
    let enclosed = true;
    for (let i = 0; i < queue.length; i++) {
      const cur = queue[i];
      for (const [dx, dy, dz] of axes) {
        const next = offset(cur, dx, dy, dz);
        const nk = key(next);
        if (visited.has(nk)) continue;
        const nb = terrain.at(next);
        if (!nb.loaded) {
          enclosed = false;
          break;
        }
        if (nb.name === 'obsidian') continue;
        if (nb.isAir || nb.name === 'fire' || nb.name === 'nether_portal') {
          visited.set(nk, next);
          if (visited.size > PORTAL_SCAN_LIMIT) {
            enclosed = false;
            break;
          }
          queue.push(next);
          continue;
        }
        enclosed = false;
        break;
      }
      if (!enclosed) break;
    }
    if (enclosed && visited.size >= 6) {
      return [...visited.values()];
    }
  }
  return null;
}

export function authorizeCells(
  driver: UseDriverLike,
  policy: UsePolicyLike,
  profileName: string | undefined,
  dimension: string,
  cells: Iterable<Vec3Like>,
  {
    bufferRadius = 1,
    cache = null,
    skipCache = false,
  }: { bufferRadius?: number; cache?: Set<string> | null; skipCache?: boolean } = {}
): UseResult | null {
  for (const pos of cells) {
    const k = key(pos);
    const cacheKey = `${k}:${bufferRadius}`;
    if (!skipCache && (cache?.has(cacheKey) || (bufferRadius === 0 && cache?.has(`${k}:1`)))) continue;
    if (driver.isProtectedCell?.(pos, dimension)) {
      return blocked('protected_region', { pos });
    }
    const verdict = policy.checkUse({ worldProfile: profileName, dimension, pos, bufferRadius });
    if (!verdict.allowed) {
      return blocked(verdict.code === E.PROTECTED_REGION ? 'protected_region' : 'policy_denied', {
        pos,
        message: verdict.reason,
      });
    }
    cache?.add(cacheKey);
    if (bufferRadius === 1) cache?.add(`${k}:0`);
  }
  return null;
}

export function authorizeWriteCells(
  driver: UseDriverLike,
  policy: UsePolicyLike,
  profileName: string | undefined,
  dimension: string,
  terrain: UseTerrainView,
  cells: Iterable<Vec3Like>,
  {
    action = 'place',
    allowOverwrite = false,
    isEmpty = null,
    useCache = null,
    writeCache = null,
  }: {
    action?: string;
    allowOverwrite?: boolean;
    isEmpty?: ((cell: UseTerrainCell, pos: Vec3Like) => boolean) | null;
    useCache?: Set<string> | null;
    writeCache?: Set<string> | null;
  } = {}
): UseResult | null {
  const useDenied = authorizeCells(driver, policy, profileName, dimension, cells, { bufferRadius: 1, cache: useCache });
  if (useDenied) return useDenied;
  for (const pos of cells) {
    const k = `${action}:${allowOverwrite ? 1 : 0}:${key(pos)}`;
    if (!isEmpty && writeCache?.has(k)) continue;
    const b = terrain.at(pos);
    const isTargetEmpty = isEmpty ? Boolean(isEmpty(b, pos)) : Boolean(b.isReplaceable ?? b.isAir);
    const verdict = policy.checkWrite({
      action,
      worldProfile: profileName,
      dimension,
      pos,
      isTargetEmpty,
      allowOverwrite,
    });
    if (!verdict.allowed) {
      return blocked(verdict.code === E.PROTECTED_REGION ? 'protected_region' : 'policy_denied', {
        pos,
        message: verdict.reason,
      });
    }
    if (!isEmpty) writeCache?.add(k);
  }
  return null;
}

export const CHEST_PARTNER_OFFSETS = Object.freeze({
  north: Object.freeze({ left: [1, 0, 0], right: [-1, 0, 0] }),
  south: Object.freeze({ left: [-1, 0, 0], right: [1, 0, 0] }),
  west: Object.freeze({ left: [0, 0, -1], right: [0, 0, 1] }),
  east: Object.freeze({ left: [0, 0, 1], right: [0, 0, -1] }),
});

interface DoubleChestTopBlock {
  name?: string;
  properties?: unknown;
  getProperties?: () => unknown;
}

export function doubleChestPartnerPos(
  driver: UseDriverLike,
  pos: Vec3Like,
  topBlock: DoubleChestTopBlock | null | undefined
): Vec3Like | null {
  const name = topBlock?.name;
  if (name !== 'chest' && name !== 'trapped_chest') return null;
  const raw = driver.rawBlock?.(pos);
  const rawProps = asRecord(raw?.getProperties?.()) ?? asRecord(raw?.properties);
  let props: UnknownRecord | null =
    asRecord(topBlock?.getProperties?.()) ??
    asRecord(topBlock?.properties) ??
    rawProps ??
    null;
  if (
    (!props?.type || props.type === 'single') &&
    typeof raw?.metadata === 'number' &&
    Number.isInteger(raw.metadata) &&
    !raw.properties &&
    !Number.isInteger(raw.stateId)
  ) {
    const def = asRecord(driver.data?.blocksByName?.[name]);
    const minStateId = def?.minStateId;
    const maxStateId = def?.maxStateId;
    if (typeof minStateId === 'number' && Number.isInteger(minStateId) && typeof maxStateId === 'number') {
      const sid = minStateId + raw.metadata;
      if (sid <= maxStateId) props = blockProperties(def, sid);
    }
  }
  const type = props?.type;
  const facing = props?.facing;
  if ((type !== 'left' && type !== 'right') || typeof facing !== 'string') return null;
  const delta = (CHEST_PARTNER_OFFSETS as Record<string, Record<string, readonly number[]>>)[facing]?.[type];
  return delta ? offset(pos, delta[0], delta[1], delta[2]) : null;
}

export function buildApproachLeash(
  bot: MineflayerBotLike | null | undefined,
  targetPos: Vec3Like | null | undefined
): { pos: Vec3Like; radius: number } | undefined {
  const pos = targetPos ?? bot?.entity?.position;
  if (!pos) return undefined;
  const dist = bot?.entity?.position ? distance(bot.entity.position, pos) : 0;
  return {
    pos: { x: pos.x + 0.5, y: pos.y, z: pos.z + 0.5 },
    radius: Math.max(16, Math.ceil(dist) + 12),
  };
}

export async function tryApproachUse(
  driver: UseDriverLike,
  op: UseOpLike,
  goal: unknown,
  approachTimeoutMs: number,
  { targetPos = null, normal = null }: { targetPos?: Vec3Like | null; normal?: Vec3Like | null } = {}
): Promise<{ reached: boolean; reason?: string }> {
  if (typeof driver.runNavigation !== 'function' || !goal) return { reached: false };
  if (targetPos && !hasExposedSurface(rawTerrainOf(driver), targetPos, { normal, eye: eyePosOf(op.bot) })) {
    return { reached: false, reason: 'out_of_reach' };
  }
  const searchTimeoutMs = Math.min(1500, approachTimeoutMs);
  try {
    const nav = await driver.runNavigation(
      goal,
      { mode: 'safe', maxBreak: 0, maxPlace: 0, searchTimeoutMs },
      deriveOperationContext(op, { timeoutMs: approachTimeoutMs })
    );
    op.guard();
    if (nav?.reached) return { reached: true };
    const rawReason = typeof nav?.reason === 'string' ? nav.reason : undefined;
    const reason = rawReason === 'timeout' ? 'move_timeout' : rawReason;
    return { reached: false, ...(reason ? { reason } : {}) };
  } catch (err: unknown) {
    op.guard();
    const code = errorCode(err);
    if (code === E.NO_PATH) return { reached: false, reason: 'no_path' };
    if (code === E.TIMEOUT) return { reached: false, reason: 'move_timeout' };
    if (code === E.OUT_OF_REACH) return { reached: false, reason: 'out_of_reach' };
    throw err;
  }
}

export function setSessionShieldState(driver: UseDriverLike | null | undefined, raised: boolean, now = Date.now()): void {
  if (!driver?.session) return;
  driver.session.shieldRaised = Boolean(raised);
  driver.session.shieldWarmupMs = SHIELD_WARMUP_MS;
  driver.session.shieldRaisedAt = raised ? now : null;
}

export function checkCreeperFusing(entity: EntityLike, data: MinecraftDataLike | null | undefined): boolean {
  return Boolean(Reflect.apply(isCreeperFusing, undefined, [entity, data ?? null]));
}

export function resolveAimPointFromArgs(
  bot: ConnectedMineflayerBotLike,
  aim: UseAimArgs = {},
  data: MinecraftDataLike | null = null
): Vec3Like | null {
  if (aim.point) return aim.point;
  if (isFiniteIntPos(aim.pos)) return offset(aim.pos, 0.5, 0.5, 0.5);
  if (typeof aim.entityId === 'number' && Number.isSafeInteger(aim.entityId)) {
    const liveTarget = bot?.entities?.[aim.entityId];
    if (liveTarget && liveTarget.isValid !== false && liveTarget.position) {
      if (
        liveTarget.name === 'creeper' &&
        !checkCreeperFusing(liveTarget, data) &&
        distance(bot.entity.position, liveTarget.position) > 6.5
      ) {
        return null;
      }
      const eyeY = asFiniteNumber(liveTarget.eyeHeight) ?? (liveTarget.height ?? 1.8) * 0.85;
      return offset(liveTarget.position, 0, eyeY, 0);
    }
  }
  return null;
}

export function resolveHeldSnapshotItem(
  heldName: string | null | undefined,
  ledgerHeld: SlotItemLike | null | undefined,
  liveHeld: SlotItemLike | null | undefined
): SlotItemLike | null {
  if (!heldName && !ledgerHeld && !liveHeld) return null;
  const resolvedName = heldName ?? ledgerHeld?.name ?? liveHeld?.name;
  const resolvedEnchants = liveHeld?.enchants ?? ledgerHeld?.enchants;
  return {
    ...(liveHeld && typeof liveHeld === 'object' ? liveHeld : null),
    ...(ledgerHeld && typeof ledgerHeld === 'object' ? ledgerHeld : null),
    ...(resolvedName !== undefined ? { name: resolvedName } : {}),
    nbt: ledgerHeld?.nbt ?? liveHeld?.nbt ?? null,
    ...(resolvedEnchants !== undefined ? { enchants: resolvedEnchants } : {}),
  };
}

interface ShotTrackerLike {
  epoch: number;
  shooterEntityId: number | null;
  setEpoch(epoch: number): void;
  recordShot(info: UnknownRecord): { shotId?: unknown; [key: string]: unknown } | null;
}

function asShotTracker(value: unknown): ShotTrackerLike | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (typeof v.setEpoch === 'function' && typeof v.recordShot === 'function') {
    return value as ShotTrackerLike;
  }
  return null;
}

export function recordFiredShot(
  driver: UseDriverLike | null | undefined,
  bot: MineflayerBotLike | null | undefined,
  op: UseOpLike,
  {
    weaponName,
    item,
    targetId = null,
    targetUuid = null,
    multishot = false,
  }: {
    weaponName?: string | null;
    item?: SlotItemLike | null;
    targetId?: number | null;
    targetUuid?: string | null;
    multishot?: boolean;
  } = {}
): { shotId?: unknown; [key: string]: unknown } | null {
  const s = driver?.session;
  if (!s) return null;
  const shooterEntityId = bot?.entity?.id ?? null;
  let tracker = asShotTracker(s.shotTracker);
  if (!tracker) {
    tracker = new ProjectileShotTracker({ epoch: op.epoch, shooterEntityId }) as ShotTrackerLike;
    s.shotTracker = tracker;
  } else if (tracker.epoch !== op.epoch) {
    tracker.setEpoch(op.epoch);
  }
  if (tracker.shooterEntityId == null && shooterEntityId != null) {
    tracker.shooterEntityId = shooterEntityId;
  }
  const projName = weaponName === 'crossbow' ? (readCrossbowProjectileName(item) ?? 'arrow') : 'arrow';
  const shot = tracker.recordShot({
    epoch: op.epoch,
    shooterEntityId,
    targetId,
    targetUuid,
    projectileName: projName,
    weaponName,
    multishot,
  });
  if (s.combat?.tracker && typeof s.combat.tracker.recordShot === 'function') {
    s.combat.tracker.recordShot({
      epoch: op.epoch,
      shooterEntityId,
      targetId,
      targetUuid,
      projectileName: projName,
      weaponName,
      multishot,
    });
  }
  return shot;
}

export async function lookAtSyncOrWire(driver: UseDriverLike, op: UseOpLike, point: Vec3Like): Promise<void> {
  const { bot } = op;
  if (canWriteClientPacket(bot)) {
    const { yaw, pitch } = computeLookAngles(eyePosOf(bot), point);
    sendPositionLookSync(bot, {
      position: bot.entity.position,
      yaw,
      pitch,
      onGround: bot.entity.onGround === true,
    });
    return;
  }
  await driver.aimOnWire(point, op);
}

export async function lookYawPitchSyncOrWire(driver: UseDriverLike, op: UseOpLike, yaw: number, pitch: number): Promise<void> {
  const { bot } = op;
  if (canWriteClientPacket(bot)) {
    sendPositionLookSync(bot, {
      position: bot.entity.position,
      yaw,
      pitch,
      onGround: bot.entity.onGround === true,
    });
    return;
  }
  const eye = eyePosOf(bot);
  const cosP = Math.cos(pitch);
  const targetPt = {
    x: eye.x - Math.sin(yaw) * cosP * 4,
    y: eye.y + Math.sin(pitch) * 4,
    z: eye.z - Math.cos(yaw) * cosP * 4,
  };
  await driver.aimOnWire(targetPt, op, { yawHint: yaw, pitchHint: pitch });
}
