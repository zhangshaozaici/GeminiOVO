import { EFFECT_CERTAINTY as FX, computeCraftMaterialDemand, isValidPoint } from '../contracts/index.js';
import type { ActionArbiter, BodyLease } from './action-arbiter.js';
import { safeBodyPos } from './body-accessors.js';
import { observeInventorySnapshot } from './inventory-observation.js';
import type { SmeltWatchManager, SmeltWatchRecord } from './smelt-watch.js';
import {
  asNumber,
  asRecord,
  asString,
  isRecord,
  type DaemonBodyPortLike,
  type JobRecord,
  type PlanRecord,
  type Point3,
  type ProfileMetaLike,
  type StopLatchLike,
  type UnknownRecord,
} from './types.js';

const STORAGE_SLOTS_START = 9;
const STORAGE_SLOTS_END = 44;
const DEFAULT_WALK_SPEED_BPS = 4.0;
const DEFAULT_SETTLE_MARGIN_MS = 2_500;
const MAX_KEEP_ITEMS = 64;

const CHEST_PARTNER_OFFSETS: Readonly<Record<string, Readonly<Record<'left' | 'right', readonly [number, number, number]>>>> = Object.freeze({
  north: { left: [1, 0, 0], right: [-1, 0, 0] },
  south: { left: [-1, 0, 0], right: [1, 0, 0] },
  east: { left: [0, 0, 1], right: [0, 0, -1] },
  west: { left: [0, 0, -1], right: [0, 0, 1] },
});

const CONTAINER_BLOCKS = new Set(['chest', 'trapped_chest', 'barrel', 'shulker_box', 'ender_chest']);
const TOOL_SUFFIXES = ['_pickaxe', '_axe', '_shovel', '_sword', '_hoe'];
const ESSENTIAL_GEAR_ITEMS = new Set(['shield', 'bucket', 'water_bucket', 'flint_and_steel', 'shears']);

export interface CleanSwitchCheckOptions {
  body: DaemonBodyPortLike;
  arbiter?: ActionArbiter | null;
  lease?: BodyLease | null;
  plan?: PlanRecord | null;
  job?: JobRecord | null;
  stopLatch?: StopLatchLike | null;
  currentEpoch: number;
  hasPendingOwnerDirective?: boolean;
}

export type CleanSwitchResult =
  | { clean: true }
  | { clean: false; reason: string; detail?: UnknownRecord };

export interface InterleaveTimeEstimate {
  travelToTargetMs: number;
  workMs: number;
  settleMarginMs: number;
  returnTravelMs: number;
  totalEstimatedMs: number;
}

export interface InterleaveCandidateInput {
  id: string;
  mode?: string;
  invocation: UnknownRecord;
  strictOrder?: boolean;
  orderLocked?: boolean;
  refs?: readonly string[];
  after?: readonly string[];
  hasControlFlow?: boolean;
}

export interface UnknownMaterialDemand {
  item: string;
  count: number;
  reason: string;
  stepId?: string;
}

export interface InterleaveScreenContext {
  body: DaemonBodyPortLike;
  currentEpoch: number;
  worldKey: string;
  worldProfile?: string | null;
  dimension: string | null;
  now: number;
  availableWindowMs: number | null;
  returnPos: Point3 | null;
  smeltWatch?: SmeltWatchManager | null;
  reservedItems?: Readonly<Record<string, number>>;
  reservedTools?: readonly string[];
  requiredFreeSlots?: number;
  unknownMaterialDemands?: readonly UnknownMaterialDemand[];
  completedStepIds?: ReadonlySet<string>;
  planStrictOrder?: boolean;
  settledIds?: ReadonlySet<string>;
  settleMarginMs?: number;
  walkSpeedBlocksPerSec?: number;
}

export type InterleaveCandidateVerdict =
  | {
      eligible: true;
      id: string;
      targetPos: Point3;
      estimate: InterleaveTimeEstimate;
      requiredFreeSlots: number;
      reservedItems: Record<string, number>;
      reservedTools: string[];
      dispatchInvocation: UnknownRecord;
    }
  | {
      eligible: false;
      id: string;
      reason: string;
      detail?: UnknownRecord;
    };

export interface MainTaskReservationSummary {
  reservedItems: Record<string, number>;
  reservedTools: string[];
  requiredFreeSlots: number;
  unknownMaterialDemands: UnknownMaterialDemand[];
}

function stripPrefix(name: unknown): string {
  return typeof name === 'string' ? name.trim().replace(/^minecraft:/, '') : '';
}

export function floorPoint3(raw: unknown): Point3 | null {
  if (!isValidPoint(raw)) return null;
  return { x: Math.floor(raw.x), y: Math.floor(raw.y), z: Math.floor(raw.z) };
}

export function samePoint3(a: Point3 | null | undefined, b: Point3 | null | undefined): boolean {
  if (!a || !b) return false;
  return Math.floor(a.x) === Math.floor(b.x) && Math.floor(a.y) === Math.floor(b.y) && Math.floor(a.z) === Math.floor(b.z);
}

function dist3(a: Point3, b: Point3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function isContainerBlockName(name: string): boolean {
  const clean = stripPrefix(name);
  return CONTAINER_BLOCKS.has(clean) || clean.endsWith('_shulker_box');
}

function isToolOrEssentialGear(name: string): boolean {
  const clean = stripPrefix(name);
  if (!clean) return false;
  return ESSENTIAL_GEAR_ITEMS.has(clean) || TOOL_SUFFIXES.some((s) => clean.endsWith(s));
}

export function readInterleaveSlotInfo(body: DaemonBodyPortLike, currentEpoch: number): {
  ok: true;
  freeSlots: number;
  counts: Record<string, number>;
  slotSnapshot: UnknownRecord;
} | { ok: false; reason: string } {
  const obs = observeInventorySnapshot(body, currentEpoch);
  if (!obs.ok) return { ok: false, reason: obs.reason ?? 'inventory_unavailable' };
  if (obs.hasUnknownSlots) return { ok: false, reason: 'inventory_unknown_slot' };
  if (obs.freeSlots === null || !obs.slotSnapshot) return { ok: false, reason: 'unverifiable_free_slots' };
  return { ok: true, freeSlots: obs.freeSlots, counts: obs.knownCounts, slotSnapshot: obs.slotSnapshot };
}

/**
 * Verifies the bot's execution state is completely settled before switching to an
 * interleaved or detour task: no open container window, no cursor item, no unconfirmed
 * write or active write fence, and no halt/stop/directive pending.
 */
export function checkCleanTaskSwitchState(opts: CleanSwitchCheckOptions): CleanSwitchResult {
  const { body, arbiter, lease, plan, job, stopLatch, currentEpoch, hasPendingOwnerDirective } = opts;
  if (stopLatch?.halted) return { clean: false, reason: 'halted' };
  if (hasPendingOwnerDirective) return { clean: false, reason: 'owner_directive_pending' };
  if (job?.stopping || job?.yieldRequested || job?.planCancelled) return { clean: false, reason: 'stopping_or_yielded' };
  if (arbiter?.dirty) return { clean: false, reason: 'body_dirty' };
  if (lease?.write) return { clean: false, reason: 'write_in_flight' };
  if (arbiter?.hasActiveWriteFence?.(lease?.mutationRecord ?? null) || body.hasActiveWriteFence?.() || body.hasPendingMutation?.()) {
    return { clean: false, reason: 'unconfirmed_write_fence' };
  }
  if (plan?.effects === FX.UNKNOWN || job?.stepCheckpoint?.unresolvedDispatch) {
    return { clean: false, reason: 'unconfirmed_write_fence' };
  }

  const win = asRecord(body.inspectWindow?.());
  if (win) {
    if (win.isPlayerInventory === false || (typeof win.id === 'number' && win.id > 0)) {
      return { clean: false, reason: 'open_container_window', detail: { windowId: win.id, type: win.type } };
    }
    if (win.cursor != null) return { clean: false, reason: 'cursor_holding_item', detail: { cursor: win.cursor } };
    if (win.cursorUnknown === true) return { clean: false, reason: 'cursor_unknown' };
    if (win.inventoryStateStale === true) return { clean: false, reason: 'inventory_stale' };
  }

  const slotSnap = asRecord(body.slotSnapshot?.());
  if (!slotSnap) return { clean: false, reason: 'inventory_unavailable' };
  if (slotSnap.stale === true) return { clean: false, reason: 'inventory_stale' };
  if (slotSnap.epoch !== undefined && slotSnap.epoch !== currentEpoch) return { clean: false, reason: 'inventory_epoch_stale' };
  if (slotSnap.windowId != null && slotSnap.windowId !== 0) {
    return { clean: false, reason: 'open_container_window', detail: { windowId: slotSnap.windowId } };
  }
  if (slotSnap.cursor != null) return { clean: false, reason: 'cursor_holding_item', detail: { cursor: slotSnap.cursor } };
  if (slotSnap.cursorUnknown === true) return { clean: false, reason: 'cursor_unknown' };
  if (slotSnap.pendingWrite === true) return { clean: false, reason: 'unconfirmed_write_fence' };

  const snap = asRecord(body.snapshot?.());
  if (snap?.openWindow != null) return { clean: false, reason: 'open_container_window' };
  return { clean: true };
}

/**
 * Resolves a double-chest partner block position from containerMemory or live block props
 * so both halves of a double chest are checked against private-chest and zone policies.
 */
export function resolveContainerPartnerPos(
  body: DaemonBodyPortLike,
  dimension: string,
  pos: Point3,
): Point3 | null {
  const base = floorPoint3(pos);
  if (!base) return null;

  const queryCm = body.queryContainerMemory ?? body.containerMemory?.query ?? body.driver?.containerMemory?.query;
  if (typeof queryCm === 'function') {
    try {
      const entries = queryCm.call(body.containerMemory ?? body.driver?.containerMemory ?? body, { dimension });
      if (Array.isArray(entries)) {
        for (const raw of entries) {
          const rec = asRecord(raw);
          const recPos = floorPoint3(rec?.canonicalPos ?? rec?.pos);
          const recPartner = floorPoint3(rec?.partnerPos);
          if (samePoint3(recPos, base) && recPartner) return recPartner;
          if (samePoint3(recPartner, base) && recPos) return recPos;
        }
      }
    } catch {
      /* ignore optional containerMemory query error and fall back to block observation */
    }
  }

  let cell: { state?: string; block?: string | null; properties?: UnknownRecord } | null = null;
  if (typeof body.observeBlocks === 'function') {
    try {
      cell = body.observeBlocks({ positions: [base], includeProps: true })?.blocks?.[0] ?? null;
    } catch {
      /* out-of-range or unloaded block observation falls back to worldSnapshot */
    }
  }
  if (!cell) {
    try {
      cell = body.worldSnapshot?.()?.readCell(base) ?? null;
    } catch {
      /* ignore snapshot read error when chunk is unloaded */
    }
  }
  const blockName = stripPrefix(cell?.block);
  if (blockName !== 'chest' && blockName !== 'trapped_chest') return null;
  const props = asRecord(cell?.properties);
  const chestType = asString(props?.type);
  const facing = asString(props?.facing);
  if ((chestType === 'left' || chestType === 'right') && facing && CHEST_PARTNER_OFFSETS[facing]) {
    const [dx, dy, dz] = CHEST_PARTNER_OFFSETS[facing][chestType];
    return { x: base.x + dx, y: base.y + dy, z: base.z + dz };
  }
  return null;
}

function extractTransferTargetPositions(params: UnknownRecord): Point3[] | null {
  const positions: Point3[] = [];
  const primary = floorPoint3(params.chestPos ?? params.pos ?? params.chest);
  if (primary) positions.push(primary);
  const cats = asRecord(params.categories);
  if (cats) {
    for (const rawRoute of Object.values(cats)) {
      if (typeof rawRoute === 'string') return null;
      const routeRec = asRecord(rawRoute);
      const routePos = floorPoint3(routeRec?.pos ?? rawRoute);
      if (!routePos) return null;
      if (!positions.some((p) => samePoint3(p, routePos))) positions.push(routePos);
    }
  }
  return positions.length > 0 ? positions : null;
}

function extractTendFootprint(params: UnknownRecord): { anchor: Point3; checkPositions: Point3[]; cellCount: number } | null {
  const area = asRecord(params.area);
  const areaMin = floorPoint3(area?.min);
  const areaMax = floorPoint3(area?.max);
  const origin = floorPoint3(params.origin ?? area?.origin);
  const size = asRecord(params.size ?? area?.size);
  let min: Point3 | null = null;
  let max: Point3 | null = null;
  if (areaMin && areaMax) {
    min = { x: Math.min(areaMin.x, areaMax.x), y: Math.min(areaMin.y, areaMax.y), z: Math.min(areaMin.z, areaMax.z) };
    max = { x: Math.max(areaMin.x, areaMax.x), y: Math.max(areaMin.y, areaMax.y), z: Math.max(areaMin.z, areaMax.z) };
  } else if (origin && size) {
    const sx = Math.floor(asNumber(size.x) ?? 0);
    const sz = Math.floor(asNumber(size.z) ?? 0);
    if (sx > 0 && sz > 0) {
      min = origin;
      max = { x: origin.x + sx - 1, y: origin.y, z: origin.z + sz - 1 };
    }
  }
  if (min && max) {
    const rawCount = (max.x - min.x + 1) * (max.z - min.z + 1) * (max.y - min.y + 1);
    const explicitLimit = asNumber(params.limit) ?? asNumber(params.maxActions) ?? asNumber(params.count);
    const cellCount = explicitLimit !== undefined ? Math.min(rawCount, Math.max(1, Math.ceil(explicitLimit))) : rawCount;
    if (rawCount <= 0 || rawCount > 64 || cellCount > 32) return null;
    const checkPositions: Point3[] = [];
    for (let y = min.y; y <= max.y; y++) {
      for (let x = min.x; x <= max.x; x++) {
        for (let z = min.z; z <= max.z; z++) {
          checkPositions.push({ x, y, z });
        }
      }
    }
    const anchor: Point3 = {
      x: Math.floor((min.x + max.x) / 2),
      y: min.y,
      z: Math.floor((min.z + max.z) / 2),
    };
    return { anchor, checkPositions, cellCount };
  }
  const pos = floorPoint3(params.pos ?? params.origin ?? params.waterCenter ?? asRecord(params.box)?.min);
  const cellCount = asNumber(params.limit) ?? asNumber(params.maxActions) ?? asNumber(params.count) ?? 4;
  if (!pos || cellCount > 32) return null;
  return { anchor: pos, checkPositions: [pos], cellCount };
}

function extractCandidateTargets(invocation: UnknownRecord): {
  kind: 'container' | 'write' | 'read';
  positions: Point3[];
  permissionPositions?: Point3[];
  workingFreeSlots: number;
  explicitWorkMs: number;
} | null {
  const playbook = asString(invocation.playbook);
  const params = asRecord(invocation.params) ?? {};
  if (!playbook) return null;

  if (playbook === 'transfer') {
    const mode = asString(params.mode);
    if (!mode || !['sort', 'stash', 'make_room'].includes(mode)) return null;
    const positions = extractTransferTargetPositions(params);
    if (!positions) return null;
    return {
      kind: 'container',
      positions,
      workingFreeSlots: mode === 'sort' ? 1 : 0,
      explicitWorkMs: (mode === 'sort' ? 4_000 : 3_000) * positions.length,
    };
  }
  if (playbook === 'tend') {
    const fp = extractTendFootprint(params);
    if (!fp) return null;
    return {
      kind: 'write',
      positions: [fp.anchor],
      permissionPositions: fp.checkPositions,
      workingFreeSlots: 1,
      explicitWorkMs: 2_000 + Math.ceil(fp.cellCount) * 500,
    };
  }
  if (playbook === 'gather') {
    const pos = floorPoint3(params.pos ?? params.origin);
    const count = asNumber(params.count) ?? 1;
    if (!pos || count > 16) return null;
    return { kind: 'write', positions: [pos], workingFreeSlots: 1, explicitWorkMs: 2_500 + Math.ceil(count) * 1_200 };
  }
  if (playbook === 'survey') {
    const pos = floorPoint3(params.pos ?? params.center);
    if (!pos) return null;
    return { kind: 'read', positions: [pos], workingFreeSlots: 0, explicitWorkMs: 2_000 };
  }
  return null;
}

/**
 * Estimates travel + work + settle + return time for an interleaved or detour task.
 * Returns null if any coordinate or duration cannot be reliably verified.
 */
export function estimateInterleaveTimeMs({
  botPos,
  positions,
  returnPos,
  workMs,
  settleMarginMs = DEFAULT_SETTLE_MARGIN_MS,
  walkSpeedBlocksPerSec = DEFAULT_WALK_SPEED_BPS,
}: {
  botPos: Point3 | null;
  positions: readonly Point3[];
  returnPos: Point3 | null;
  workMs: number;
  settleMarginMs?: number;
  walkSpeedBlocksPerSec?: number;
}): InterleaveTimeEstimate | null {
  if (!isValidPoint(botPos) || !isValidPoint(returnPos) || positions.length === 0) return null;
  if (!Number.isFinite(workMs) || workMs < 0 || !Number.isFinite(settleMarginMs) || settleMarginMs < 0) return null;
  if (!Number.isFinite(walkSpeedBlocksPerSec) || walkSpeedBlocksPerSec <= 0) return null;

  let travelDist = dist3(botPos, positions[0]);
  for (let i = 1; i < positions.length; i++) travelDist += dist3(positions[i - 1], positions[i]);
  const returnDist = dist3(positions[positions.length - 1], returnPos);
  const travelToTargetMs = Math.ceil((travelDist / walkSpeedBlocksPerSec) * 1000);
  const returnTravelMs = Math.ceil((returnDist / walkSpeedBlocksPerSec) * 1000);
  const totalEstimatedMs = travelToTargetMs + Math.ceil(workMs) + Math.ceil(settleMarginMs) + returnTravelMs;
  return { travelToTargetMs, workMs: Math.ceil(workMs), settleMarginMs: Math.ceil(settleMarginMs), returnTravelMs, totalEstimatedMs };
}

/**
 * Aggregates main-task reserved materials, tools, and free inventory slots from active
 * smelt watches, remaining main-task invocations, profile keepItems, and carried tools.
 */
export function collectMainTaskReservations({
  watches = [],
  mainInvocations = [],
  profileMeta = null,
  inventoryCounts = {},
}: {
  watches?: readonly SmeltWatchRecord[];
  mainInvocations?: readonly UnknownRecord[];
  profileMeta?: ProfileMetaLike | null;
  inventoryCounts?: Readonly<Record<string, number>>;
}): MainTaskReservationSummary {
  const watchReserved: Record<string, number> = Object.create(null);
  const seqReserved: Record<string, number> = Object.create(null);
  const tools = new Set<string>();
  const unknownMaterialDemands: UnknownMaterialDemand[] = [];
  let requiredFreeSlots = 0;

  const reserveWatch = (item: unknown, count: number) => {
    const clean = stripPrefix(item);
    if (!clean || !Number.isFinite(count) || count <= 0) return;
    watchReserved[clean] = Math.max(watchReserved[clean] ?? 0, Math.ceil(count));
  };
  const reserveSeq = (item: unknown, count: number) => {
    const clean = stripPrefix(item);
    if (!clean || !Number.isFinite(count) || count <= 0) return;
    seqReserved[clean] = (seqReserved[clean] ?? 0) + Math.ceil(count);
  };

  for (const w of watches) {
    if (w.remaining > 0) {
      reserveWatch(w.outputItem, w.targetCount);
      if (w.inputItem) reserveWatch(w.inputItem, w.remaining);
      requiredFreeSlots += Math.max(1, Math.ceil(w.remaining / 64));
    }
  }

  const simulatedBag: Record<string, number> = { ...inventoryCounts };
  for (const inv of mainInvocations) {
    const pb = asString(inv.playbook);
    const params = asRecord(inv.params);
    if (!pb || !params) continue;
    if (pb === 'produce') {
      const count = Math.max(1, Math.floor(asNumber(params.count) ?? 1));
      const target = stripPrefix(params.item);
      if (params.method === 'smelt') {
        if (params.input) reserveSeq(params.input, count);
        reserveSeq(params.fuelItem ?? params.fuel ?? 'coal', Math.max(1, Math.ceil(count / 8)));
        if (target) reserveWatch(target, count);
      } else {
        const demand = computeCraftMaterialDemand(target, count, simulatedBag);
        if (demand.known) {
          for (const [ing, qty] of Object.entries(demand.ingredients)) {
            reserveSeq(ing, qty);
            simulatedBag[ing] = Math.max(0, (simulatedBag[ing] ?? 0) - qty);
          }
          if (demand.totalOutput > 0) {
            requiredFreeSlots = Math.max(requiredFreeSlots, Math.min(4, Math.ceil(demand.totalOutput / 64)));
          }
        } else {
          const stepId = asString(inv.stepId);
          unknownMaterialDemands.push({
            item: target || 'unknown_item',
            count,
            reason: 'unknown_craft_recipe',
            ...(stepId ? { stepId } : {}),
          });
        }
        if (target === 'bucket') requiredFreeSlots = Math.max(requiredFreeSlots, 1);
      }
    }
    if (params.fuelItem ?? params.fuel) reserveWatch(params.fuelItem ?? params.fuel, 1);
  }

  const reservedItems: Record<string, number> = Object.create(null);
  for (const key of new Set([...Object.keys(watchReserved), ...Object.keys(seqReserved)])) {
    reservedItems[key] = Math.max(watchReserved[key] ?? 0, seqReserved[key] ?? 0);
  }

  if (Array.isArray(profileMeta?.keepItems)) {
    for (const item of profileMeta.keepItems) {
      const clean = stripPrefix(item);
      if (clean) tools.add(clean);
    }
  }
  for (const [name, count] of Object.entries(inventoryCounts)) {
    if (count > 0 && isToolOrEssentialGear(name)) tools.add(name);
  }
  return { reservedItems, reservedTools: [...tools], requiredFreeSlots, unknownMaterialDemands };
}

function checkTransferMaterialConflict(
  params: UnknownRecord,
  reservedItems: Readonly<Record<string, number>>,
  reservedTools: readonly string[],
  inventoryCounts: Readonly<Record<string, number>>,
): string | null {
  const mode = asString(params.mode);
  if (!mode || !['stash', 'sort', 'give'].includes(mode)) return null;
  const toolSet = new Set(reservedTools);
  const explicitItems: Array<{ item: string; count: number | null }> = [];
  const single = stripPrefix(params.item);
  if (single) explicitItems.push({ item: single, count: asNumber(params.count) ?? null });
  if (Array.isArray(params.items)) {
    for (const entry of params.items) {
      if (typeof entry === 'string') {
        const clean = stripPrefix(entry);
        if (clean) explicitItems.push({ item: clean, count: asNumber(params.count) ?? null });
      } else if (isRecord(entry)) {
        const clean = stripPrefix(entry.item);
        if (clean) explicitItems.push({ item: clean, count: asNumber(entry.count) ?? asNumber(params.count) ?? null });
      }
    }
  }
  for (const { item, count } of explicitItems) {
    if (toolSet.has(item)) return item;
    const minReserve = reservedItems[item] ?? 0;
    if (minReserve > 0) {
      const owned = inventoryCounts[item] ?? 0;
      if (owned - (count ?? owned) < minReserve) return item;
    }
  }
  return null;
}

function buildProtectedDispatchInvocation(
  invocation: UnknownRecord,
  reservedItems: Readonly<Record<string, number>>,
  reservedTools: readonly string[],
): UnknownRecord | null {
  if (invocation.playbook !== 'transfer') return structuredClone(invocation);
  const cloned = structuredClone(invocation);
  const params = asRecord(cloned.params) ?? {};
  const existing = Array.isArray(params.keepItems) ? params.keepItems.filter((x): x is string => typeof x === 'string') : [];
  const merged = new Set<string>(existing.map(stripPrefix).filter(Boolean));
  for (const item of Object.keys(reservedItems)) merged.add(item);
  for (const tool of reservedTools) merged.add(tool);
  if (merged.size > MAX_KEEP_ITEMS) return null;
  params.keepItems = [...merged];
  cloned.params = params;
  return cloned;
}

/**
 * Shared independent-todo eligibility & safety evaluator (used by both #46 smelt-wait
 * interleaving and #48 en-route detours). Rejects whenever any dependency, order-lock,
 * permission, inventory/tool margin, or time estimate cannot be reliably verified.
 */
export function evaluateInterleaveCandidate(
  candidate: InterleaveCandidateInput,
  ctx: InterleaveScreenContext,
): InterleaveCandidateVerdict {
  const reject = (reason: string, detail?: UnknownRecord): InterleaveCandidateVerdict => ({
    eligible: false,
    id: candidate.id,
    reason,
    ...(detail ? { detail } : {}),
  });

  if (ctx.settledIds?.has(candidate.id)) return reject('already_settled');
  if (ctx.planStrictOrder || candidate.strictOrder || candidate.orderLocked) return reject('strict_order');
  if (candidate.mode === 'branch' || candidate.hasControlFlow) return reject('control_flow_dependent');
  if (candidate.mode === 'code' || candidate.invocation.mode === 'code') return reject('unverifiable_code_step');

  for (const dep of candidate.refs ?? []) {
    if (!ctx.completedStepIds?.has(dep)) return reject('unresolved_step_dependency', { dep });
  }
  for (const dep of candidate.after ?? []) {
    if (!ctx.completedStepIds?.has(dep)) return reject('explicit_step_dependency', { dep });
  }

  const slotInfo = readInterleaveSlotInfo(ctx.body, ctx.currentEpoch);
  if (!slotInfo.ok) return reject(slotInfo.reason);

  const inv = candidate.invocation;
  const invParams = asRecord(inv.params) ?? {};
  if (inv.playbook === 'produce' && invParams.method === 'smelt') return reject('smelt_step_not_interleavable');

  const smeltBlock = ctx.smeltWatch?.findBlockingWatchForStep(inv, slotInfo.slotSnapshot, ctx.worldKey);
  if (smeltBlock) {
    return reject('depends_on_smelt_output', {
      item: smeltBlock.item, required: smeltBlock.required, owned: smeltBlock.owned, watch_id: smeltBlock.watch.watchId,
    });
  }

  const targetSpec = extractCandidateTargets(inv);
  if (!targetSpec) return reject('unverifiable_target_pos');
  if (!ctx.dimension) return reject('unverifiable_dimension');

  const policy = ctx.body.blockPolicy;
  if (!policy || (typeof policy.checkContainerAccess !== 'function' && typeof policy.checkUse !== 'function')) {
    return reject('unverifiable_permission');
  }

  const worldProfile = ctx.worldProfile ?? ctx.body.profile ?? 'local';
  const permPositions = targetSpec.permissionPositions ?? targetSpec.positions;
  for (const pos of permPositions) {
    const cell = ctx.body.worldSnapshot?.()?.readCell(pos) ?? null;
    if (targetSpec.kind === 'container' && cell?.state === 'known' && (!cell.block || !isContainerBlockName(cell.block))) {
      return reject('target_not_container', { pos, block: cell.block ?? null });
    }
    const partnerPos = targetSpec.kind === 'container' ? resolveContainerPartnerPos(ctx.body, ctx.dimension, pos) : null;
    const verdict =
      targetSpec.kind === 'container'
        ? (typeof policy.checkContainerAccess === 'function'
            ? policy.checkContainerAccess({ worldProfile, worldKey: ctx.worldKey, dimension: ctx.dimension, pos, partnerPos, blockName: cell?.block ?? 'chest' })
            : policy.checkUse!({ worldProfile, worldKey: ctx.worldKey, dimension: ctx.dimension, pos, partnerPos, bufferRadius: 0, actionKind: 'container', blockName: cell?.block ?? 'chest' }))
        : targetSpec.kind === 'write' && typeof policy.checkWrite === 'function'
          ? policy.checkWrite({ action: 'dig', worldProfile, worldKey: ctx.worldKey, dimension: ctx.dimension, pos, isTargetEmpty: false })
          : policy.checkUse!({ worldProfile, worldKey: ctx.worldKey, dimension: ctx.dimension, pos, bufferRadius: 0, actionKind: 'generic' });

    if (!verdict || !verdict.allowed) {
      return reject(verdict?.reasonCode ?? (verdict?.code === 'PROTECTED_REGION' ? 'protected_region' : 'permission_denied'), {
        pos,
        ...(partnerPos ? { partnerPos } : {}),
        ...(verdict?.code ? { policy_code: verdict.code } : {}),
        ...(verdict?.reason ? { policy_reason: verdict.reason } : {}),
      });
    }
  }

  const reservedItems: Record<string, number> = { ...(ctx.reservedItems ?? {}) };
  const reservedTools: string[] = [...(ctx.reservedTools ?? [])];
  if (inv.playbook === 'transfer' && ctx.unknownMaterialDemands && ctx.unknownMaterialDemands.length > 0) {
    const mode = asString(invParams?.mode) ?? 'stash';
    if (mode !== 'restock') {
      return reject('unknown_main_task_material_demand', {
        mode,
        unknownMaterialDemands: ctx.unknownMaterialDemands.map((d) => ({ ...d })),
      });
    }
  }
  const conflictItem = checkTransferMaterialConflict(invParams, reservedItems, reservedTools, slotInfo.counts);
  if (conflictItem) return reject('conflicts_with_reserved_material', { item: conflictItem });

  const dispatchInvocation = buildProtectedDispatchInvocation(inv, reservedItems, reservedTools);
  if (!dispatchInvocation) {
    return reject('reserved_keep_items_overflow', { maxKeepItems: MAX_KEEP_ITEMS });
  }

  const requiredFreeSlots = Math.max(0, ctx.requiredFreeSlots ?? 0) + targetSpec.workingFreeSlots;
  if (slotInfo.freeSlots < requiredFreeSlots) {
    return reject('insufficient_free_slots', {
      freeSlots: slotInfo.freeSlots,
      requiredFreeSlots,
      mainTaskReservedFreeSlots: Math.max(0, ctx.requiredFreeSlots ?? 0),
      candidateWorkingFreeSlots: targetSpec.workingFreeSlots,
    });
  }

  if (ctx.availableWindowMs === null || !Number.isFinite(ctx.availableWindowMs) || ctx.availableWindowMs <= 0) {
    return reject('unverifiable_wait_window');
  }
  const estimate = estimateInterleaveTimeMs({
    botPos: safeBodyPos(ctx.body),
    positions: targetSpec.positions,
    returnPos: ctx.returnPos,
    workMs: targetSpec.explicitWorkMs,
    settleMarginMs: ctx.settleMarginMs,
    walkSpeedBlocksPerSec: ctx.walkSpeedBlocksPerSec,
  });
  if (!estimate) return reject('unverifiable_time_estimate');
  if (estimate.totalEstimatedMs > ctx.availableWindowMs) {
    return reject('insufficient_time_window', { availableWindowMs: ctx.availableWindowMs, ...estimate });
  }

  return {
    eligible: true,
    id: candidate.id,
    targetPos: targetSpec.positions[0],
    estimate,
    requiredFreeSlots,
    reservedItems,
    reservedTools,
    dispatchInvocation,
  };
}
