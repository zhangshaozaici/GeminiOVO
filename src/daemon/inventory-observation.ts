import type { PlanCompareOp } from '../contracts/index.js';
import { asNumber, asRecord, isRecord, type DaemonBodyPortLike, type UnknownRecord } from './types.js';

const STORAGE_SLOTS_START = 9;
const STORAGE_SLOTS_END = 44;

export interface InventoryObservation {
  ok: boolean;
  reason: string | null;
  epoch: number | null;
  stale: boolean;
  cursorUnknown: boolean;
  pendingWrite: boolean;
  hasUnknownSlots: boolean;
  unknownSlotCount: number;
  freeSlots: number | null;
  knownCounts: Record<string, number>;
  slotSnapshot: UnknownRecord | null;
  exactCount: (item: string) => number | null;
  minCount: (item: string) => number;
  compareCount: (item: string, op: PlanCompareOp, value: number) => 'matched' | 'not_matched' | 'unknown';
}

function stripPrefix(name: unknown): string {
  return typeof name === 'string' ? name.trim().replace(/^minecraft:/, '') : '';
}

function compareExact(actual: number, op: PlanCompareOp, expected: number): boolean {
  if (op === '>=') return actual >= expected;
  if (op === '>') return actual > expected;
  if (op === '<=') return actual <= expected;
  if (op === '<') return actual < expected;
  if (op === '==') return actual === expected;
  return actual !== expected;
}

/**
 * Single authoritative inventory observation parser shared by `plan-branching`,
 * `plan-trip-ledger`, `interleave-eligibility`, and `smelt-watch`.
 * Preserves connection epoch, staleness, pending-write/cursor flags, unknown-slot
 * bounds, and free-slot accounting without treating unknown slots as zero.
 */
export function observeFromSlotSnapshot(
  rawSnapshot: unknown,
  currentEpoch?: number,
  authoritativeLookup?: ((item: string) => number | null | undefined) | null,
): InventoryObservation {
  const raw = asRecord(rawSnapshot);
  const emptyCounts: Record<string, number> = Object.create(null);
  const makeUnavailable = (reason: string, extra?: Partial<InventoryObservation>): InventoryObservation => ({
    ok: false,
    reason,
    epoch: asNumber(raw?.epoch) ?? null,
    stale: raw?.stale === true || !raw,
    cursorUnknown: raw?.cursorUnknown === true,
    pendingWrite: raw?.pendingWrite === true,
    hasUnknownSlots: false,
    unknownSlotCount: 0,
    freeSlots: null,
    knownCounts: emptyCounts,
    slotSnapshot: raw,
    exactCount: () => null,
    minCount: () => 0,
    compareCount: () => 'unknown',
    ...extra,
  });

  if (!raw) return makeUnavailable('inventory_unavailable');
  const snapEpoch = asNumber(raw.epoch) ?? null;
  if (raw.stale === true) return makeUnavailable('inventory_stale', { stale: true });
  if (currentEpoch !== undefined && snapEpoch !== null && snapEpoch !== currentEpoch) {
    return makeUnavailable('inventory_epoch_stale', { stale: true });
  }
  const cursorUnknown = raw.cursorUnknown === true;
  const pendingWrite = raw.pendingWrite === true;

  const knownCounts: Record<string, number> = Object.create(null);
  let unknownSlotCount = 0;
  let freeSlots: number | null = null;
  let hasSlotArray = false;

  if (Array.isArray(raw.slots)) {
    hasSlotArray = true;
    for (const slot of raw.slots) {
      if (!isRecord(slot)) continue;
      if (slot.state === 'present_unknown') {
        unknownSlotCount++;
        continue;
      }
      const name = stripPrefix(slot.name);
      const count = asNumber(slot.count);
      if (name && count !== undefined && count > 0) {
        knownCounts[name] = (knownCounts[name] ?? 0) + Math.floor(count);
      }
    }
    if (raw.slots.length > STORAGE_SLOTS_END) {
      let empty = 0;
      for (let idx = STORAGE_SLOTS_START; idx <= STORAGE_SLOTS_END; idx++) {
        if (!raw.slots[idx]) empty++;
      }
      freeSlots = empty;
    }
  }
  if (typeof raw.emptySlots === 'number' && Number.isSafeInteger(raw.emptySlots) && raw.emptySlots >= 0 && raw.emptySlots <= 36) {
    freeSlots = raw.emptySlots;
  }

  const hasUnknownSlots = unknownSlotCount > 0;
  const minCount = (rawItem: string): number => {
    const clean = stripPrefix(rawItem);
    if (!clean) return 0;
    if (hasSlotArray) return knownCounts[clean] ?? 0;
    if (typeof authoritativeLookup === 'function') {
      const c = authoritativeLookup(clean);
      if (typeof c === 'number' && Number.isFinite(c) && c >= 0) return Math.floor(c);
    }
    return 0;
  };

  const exactCount = (rawItem: string): number | null => {
    const clean = stripPrefix(rawItem);
    if (!clean || hasUnknownSlots || cursorUnknown || pendingWrite) return null;
    if (typeof authoritativeLookup === 'function') {
      const c = authoritativeLookup(clean);
      if (typeof c === 'number' && Number.isFinite(c) && c >= 0) return Math.floor(c);
    }
    if (hasSlotArray) return knownCounts[clean] ?? 0;
    return null;
  };

  const compareCount = (rawItem: string, op: PlanCompareOp, value: number): 'matched' | 'not_matched' | 'unknown' => {
    const exact = exactCount(rawItem);
    if (exact !== null) {
      return compareExact(exact, op, value) ? 'matched' : 'not_matched';
    }
    if (cursorUnknown || pendingWrite) return 'unknown';
    if (hasUnknownSlots) {
      const lower = minCount(rawItem);
      if (op === '>=' && lower >= value) return 'matched';
      if (op === '>' && lower > value) return 'matched';
      if (op === '<=' && lower > value) return 'not_matched';
      if (op === '<' && lower >= value) return 'not_matched';
      if (op === '==' && lower > value) return 'not_matched';
      if (op === '!=' && lower > value) return 'matched';
    }
    return 'unknown';
  };

  return {
    ok: !cursorUnknown && !pendingWrite,
    reason: cursorUnknown ? 'inventory_cursor_unknown' : pendingWrite ? 'inventory_pending_write' : null,
    epoch: snapEpoch,
    stale: false,
    cursorUnknown,
    pendingWrite,
    hasUnknownSlots,
    unknownSlotCount,
    freeSlots,
    knownCounts,
    slotSnapshot: raw,
    exactCount,
    minCount,
    compareCount,
  };
}

export function observeInventorySnapshot(
  body: DaemonBodyPortLike | null | undefined,
  currentEpoch?: number,
): InventoryObservation {
  const raw = body?.slotSnapshot?.();
  const lookup = typeof body?.authoritativeCount === 'function'
    ? (item: string) => body.authoritativeCount!(item)
    : null;
  return observeFromSlotSnapshot(raw, currentEpoch, lookup);
}
