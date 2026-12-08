import { ContractError, ERROR_CODES as E } from '../../contracts/index.js';
import { extractItemDamage } from '../inventory/player-slots.js';
import { key as cellKey } from '../navigation/terrain.js';
import type { UnknownRecord, Vec3Like } from '../protocol/types.js';
import { asRecord, asString } from '../protocol/types.js';
import { resolveBodyBot, resolveBodyDimension } from './verifier-types.js';
import type {
  ActionTxnBodyLike,
  ActionTxnLedgerLike,
  ActionTxnObserved,
  ActionTxnSpec,
  BlockSnapshotEntry,
  ExpectedBlockSpec,
  SlotDiffEntry,
  TxnBlockPacketLike,
  VitalsSnapshot,
} from './mutation-record.js';

function isIntegerCell(pos: unknown): pos is Vec3Like {
  const rec = asRecord(pos);
  if (!rec) return false;
  return Number.isSafeInteger(rec.x) && Number.isSafeInteger(rec.y) && Number.isSafeInteger(rec.z);
}

export function dedupeCells(cells: unknown): Vec3Like[] {
  if (!Array.isArray(cells) || cells.length === 0) return [];
  const seen = new Map<string, Vec3Like>();
  for (const pos of cells) {
    if (!isIntegerCell(pos)) {
      throw new ContractError(E.BAD_ARGUMENT, 'Transaction cells must have integer x, y, z.');
    }
    const k = cellKey(pos);
    if (!seen.has(k)) seen.set(k, { x: pos.x, y: pos.y, z: pos.z });
  }
  return [...seen.values()];
}

function normalizeExpectedSpec(raw: unknown): ExpectedBlockSpec | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const states = Array.isArray(rec.expectedStates)
    ? (rec.expectedStates as string[])
    : Array.isArray(rec.states)
      ? (rec.states as string[])
      : typeof rec.expectedState === 'string'
        ? [rec.expectedState]
        : typeof rec.state === 'string'
          ? [rec.state]
          : typeof rec.block === 'string'
            ? [rec.block]
            : null;
  const props = asRecord(rec.expectedProps ?? rec.props ?? rec.properties);
  if (!states && !props) return null;
  return { states, props };
}

export function resolveRollbackTargets(spec: ActionTxnSpec, writeCells: Vec3Like[]) {
  const perCell = new Map<string, ExpectedBlockSpec | null>();
  const cells: Vec3Like[] = [];
  if (Array.isArray(spec.targetCells) && spec.targetCells.length > 0) {
    const expectedMap = typeof spec.expectedAfter === 'function' ? null : asRecord(spec.expectedAfter);
    for (const item of spec.targetCells) {
      const itemRec = asRecord(item);
      const pos = itemRec?.pos ?? item;
      if (!isIntegerCell(pos)) {
        throw new ContractError(E.BAD_ARGUMENT, 'Transaction targetCells must have integer x, y, z.');
      }
      const cellObj: Vec3Like = { x: pos.x, y: pos.y, z: pos.z };
      const k = cellKey(cellObj);
      const cellExpected = normalizeExpectedSpec(item) ?? normalizeExpectedSpec(expectedMap?.[k] ?? spec.expectedAfter);
      perCell.set(k, cellExpected);
      cells.push(cellObj);
    }
    return { perCell, cells: dedupeCells(cells) };
  }

  if (spec.expectedAfter && writeCells.length > 0) {
    const shared = typeof spec.expectedAfter === 'function' ? null : normalizeExpectedSpec(spec.expectedAfter);
    const expectedMap = typeof spec.expectedAfter === 'function' ? null : asRecord(spec.expectedAfter);
    for (const pos of writeCells) {
      const k = cellKey(pos);
      const cellExpected = shared ?? normalizeExpectedSpec(expectedMap?.[k]);
      perCell.set(k, cellExpected);
      cells.push(pos);
    }
    return { perCell, cells: dedupeCells(cells) };
  }

  if (
    spec.detectServerRollback !== false &&
    (spec.detectServerRollback === true || (typeof spec.match === 'function' && writeCells.length > 0))
  ) {
    for (const pos of writeCells) {
      perCell.set(cellKey(pos), null);
      cells.push(pos);
    }
  }
  return { perCell, cells: dedupeCells(cells) };
}

export function packetMatchesExpected(
  expectedSpec: ExpectedBlockSpec | null | undefined,
  expectedAfterFn: ((packet: TxnBlockPacketLike, prev: BlockSnapshotEntry | null | undefined) => boolean) | null,
  packet: TxnBlockPacketLike,
  prev: BlockSnapshotEntry | null | undefined,
): boolean {
  if (typeof expectedAfterFn === 'function') {
    return Boolean(expectedAfterFn(packet, prev));
  }
  if (!expectedSpec) return false;
  const afterState = packet.rawName ?? packet.state ?? null;
  if (expectedSpec.states && (afterState === null || !expectedSpec.states.includes(afterState))) return false;
  if (expectedSpec.props) {
    for (const [k, v] of Object.entries(expectedSpec.props)) {
      if (packet.properties?.[k] !== v) return false;
    }
  }
  return true;
}

export function captureBlocks(body: ActionTxnBodyLike, cells: Vec3Like[]): Map<string, BlockSnapshotEntry | null> {
  const map = new Map<string, BlockSnapshotEntry | null>();
  if (!cells.length) return map;
  for (const pos of cells) {
    const k = cellKey(pos);
    const liveRaw = body.observedBlock?.(pos) ?? body.rawBlock?.(pos) ?? body.blockAt?.(pos) ?? null;
    if (liveRaw == null) {
      map.set(k, null);
      continue;
    }
    if (typeof liveRaw === 'string') {
      map.set(k, { pos: { ...pos }, state: liveRaw, stateId: null, properties: {} });
      continue;
    }
    const live = asRecord(liveRaw);
    const getProps = typeof live?.getProperties === 'function' ? (live.getProperties as () => UnknownRecord) : null;
    const rawProps = asRecord(live?.properties) ?? (getProps ? asRecord(getProps.call(live)) : null) ?? {};
    map.set(k, live ? {
      pos: { ...pos },
      state: asString(live.rawName) ?? asString(live.state) ?? asString(live.name) ?? null,
      stateId: typeof live.stateId === 'number' ? live.stateId : null,
      properties: { ...rawProps },
    } : null);
  }
  return map;
}

export function captureVitals(body: ActionTxnBodyLike): VitalsSnapshot | null {
  const bot = resolveBodyBot(body);
  if (!bot) return null;
  return {
    health: typeof bot.health === 'number' ? bot.health : null,
    food: typeof bot.food === 'number' ? bot.food : null,
    saturation: typeof bot.foodSaturation === 'number' ? bot.foodSaturation : null,
  };
}

export function resolveDimension(body: ActionTxnBodyLike): string | null {
  return resolveBodyDimension(body);
}

function normalizeBotSlotItem(item: unknown): UnknownRecord | null {
  const rec = asRecord(item);
  if (!rec) return null;
  if (typeof rec.count === 'number' && rec.count <= 0) return null;
  return {
    state: rec.state ?? (rec.name ? 'known' : 'present_unknown'),
    itemId: rec.itemId ?? rec.type ?? null,
    name: rec.name ?? null,
    count: rec.count ?? 1,
    nbt: rec.nbt ?? null,
    damage: rec.damage ?? extractItemDamage(rec.nbt),
  };
}

function normalizeRawSlots(raw: unknown, { normalizeMineflayer = false } = {}): Map<number, UnknownRecord> {
  const rawRec = asRecord(raw);
  const source = rawRec?.slots ?? raw;
  if (!source) return new Map();
  const map = new Map<number, UnknownRecord>();
  const convert = normalizeMineflayer
    ? normalizeBotSlotItem
    : (v: unknown): UnknownRecord | null => (v != null ? (structuredClone(v) as UnknownRecord) : null);
  if (source instanceof Map) {
    for (const [k, v] of source) {
      const entry = convert(v);
      if (entry != null) map.set(Number(k), entry);
    }
  } else if (Array.isArray(source)) {
    for (let i = 0; i < source.length; i++) {
      const entry = convert(source[i]);
      if (entry != null) map.set(i, entry);
    }
  } else if (typeof source === 'object') {
    for (const [k, v] of Object.entries(source as UnknownRecord)) {
      const entry = convert(v);
      if (entry != null) map.set(Number(k), entry);
    }
  }
  return map;
}

export function hasSlotSnapshotSource(body: ActionTxnBodyLike | null | undefined, ledger: ActionTxnLedgerLike | null | undefined): boolean {
  if (typeof ledger?.snapshotSlots === 'function') return true;
  if (typeof body?.slotSnapshot === 'function') return true;
  if (typeof body?.inventorySnapshot === 'function') return true;
  const botInv = body?.session?.bot?.inventory ?? body?._bot?.inventory ?? body?.bot?.inventory;
  return Boolean(botInv?.slots);
}

export function snapshotSlots(body: ActionTxnBodyLike | null | undefined, ledger: ActionTxnLedgerLike | null | undefined): Map<number, UnknownRecord> {
  if (typeof ledger?.snapshotSlots === 'function') {
    return ledger.snapshotSlots({ includeCrafting: true, includeArmor: true });
  }
  if (typeof body?.slotSnapshot === 'function') {
    return normalizeRawSlots(body.slotSnapshot());
  }
  if (typeof body?.inventorySnapshot === 'function') {
    return normalizeRawSlots(body.inventorySnapshot());
  }
  const botInv = body?.session?.bot?.inventory ?? body?._bot?.inventory ?? body?.bot?.inventory;
  if (botInv?.slots) {
    return normalizeRawSlots(botInv.slots, { normalizeMineflayer: true });
  }
  return new Map();
}

export function cloneSlotDiff(t: SlotDiffEntry): SlotDiffEntry {
  return {
    slot: t.slot,
    before: t.before ? structuredClone(t.before) : null,
    after: t.after ? structuredClone(t.after) : null,
    countDelta: t.countDelta,
    damageDelta: t.damageDelta,
    transformed: t.transformed,
  };
}

export function selectMinimalTokens<T>(candidates: T[], evalSlotsFn: (tokens: T[]) => boolean): { matched: boolean; consumedTokens: T[] } {
  if (evalSlotsFn([])) return { matched: true, consumedTokens: [] };
  if (!candidates.length) return { matched: false, consumedTokens: [] };
  if (!evalSlotsFn(candidates)) return { matched: false, consumedTokens: [] };
  let required = [...candidates];
  for (const tok of candidates) {
    const without = required.filter((c) => c !== tok);
    if (evalSlotsFn(without)) {
      required = without;
    }
  }
  return { matched: true, consumedTokens: required };
}

export function hasRelevantObservedDiff(
  observed: ActionTxnObserved,
  { writeCells, watchSlotSet }: { writeCells: Vec3Like[]; watchSlotSet: Set<number> | null },
): boolean {
  if (
    observed.changedBlocks.length ||
    observed.windowOpened ||
    observed.vitalsDelta ||
    observed.entityDelta ||
    observed.slept
  ) {
    return true;
  }
  if (writeCells.length > 0) {
    return false;
  }
  if (watchSlotSet) {
    return observed.changedSlots.some((s) => s.slot !== null && watchSlotSet.has(s.slot));
  }
  return observed.changedSlots.length > 0;
}
