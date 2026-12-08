import { isDeepStrictEqual } from 'node:util';
import { BROKEN_REPLACEMENT_BLOCKS, ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../contracts/index.js';
import { blockProperties, entityBox, intersects } from '../navigation/terrain.js';
import { getLoadedColumn, readSectionStateId } from '../world-query/section-index.js';
import { sectionCoord } from '../world-query/sphere-aabb.js';
import type { UnknownRecord, Vec3Like } from '../protocol/types.js';
import { asRecord, asString } from '../protocol/types.js';

export interface SlotEntrySnapshotLike {
  state?: string;
  name?: string | null;
  itemId?: number | null;
  count?: number;
  damage?: number | null;
  nbt?: unknown;
  [key: string]: unknown;
}

export interface InvTokenEntry {
  slot: number | null;
  before: SlotEntrySnapshotLike | null;
  after: SlotEntrySnapshotLike | null;
  countDelta: number;
  damageDelta: number | null;
  transformed: boolean;
  epoch?: number;
  dimension?: string | null;
  source?: string | null;
  invSeq?: number;
  packetSeq?: number;
  hasPacketSeq?: boolean;
  synthetic?: boolean;
  item?: string;
  _tokenId: number;
  used: boolean;
  [key: string]: unknown;
}

export interface BlockPacketLike {
  pos?: Vec3Like;
  epoch?: number;
  dimension?: string | null;
  state?: string | null;
  rawName?: string | null;
  stateId?: number | null;
  properties?: UnknownRecord | null;
  seq?: number;
  [key: string]: unknown;
}

export interface FootprintCellInput {
  pos: Vec3Like;
  expectedStates: string[];
  expectedProps?: UnknownRecord;
  allowedStateIds?: number[] | Set<number> | null;
}

export interface FootprintCellSpec {
  pos: Vec3Like;
  expectedStates: string[];
  expectedProps: UnknownRecord;
  allowedStateIds?: Set<number> | null;
}

export interface MutationHandleLike {
  status?: string;
  reason?: string;
  [key: string]: unknown;
}

export interface MutationRecordLike {
  beginMutation(meta?: UnknownRecord): MutationHandleLike;
  confirmMutation(handle: MutationHandleLike): void;
  rejectMutation(handle: MutationHandleLike, reason?: string): void;
  markInput?(): void;
  hasCommitAwaitingAck?(): boolean;
  markCommitAwaitingAck?(): void;
  clearCommitAwaitingAck?(): void;
}

export interface LateMatchResult {
  matched?: boolean;
  consumedTokens?: InvTokenEntry[];
}

export interface ExternalInvCaptureHandle {
  startTokenSeq: number;
  writeSeq: number;
  onTokens?: ((ev: UnknownRecord, eventKind: string | null) => void) | null;
  ended: boolean;
  end(): void;
}

export interface PlacementResult {
  pos: Vec3Like;
  block: string;
  confirmed: boolean;
  alreadySatisfied?: boolean;
  effects: string;
}

export interface GeometryUncertainEntry {
  key: string;
  pos: Vec3Like;
  epoch: number;
  dimension: string | null;
  entryRef: WriteFenceEntry | null;
  active: boolean;
  at: number | null;
  ttlMs: number;
  matcher: ((packet: BlockPacketLike) => boolean) | null;
}

export interface WriteFenceEntry {
  external?: boolean;
  epoch: number;
  pos: Vec3Like;
  key: string;
  keys: string[];
  sent: boolean;
  uncertain?: boolean;
  uncertainAt?: number | null;
  uncertainTtlMs?: number;
  writeSeq: number;
  startTokenSeq?: number;
  revokedReason?: string;
  mutation?: MutationHandleLike;
  mutationRecord?: MutationRecordLike | null;
  receiptScope?: ((packet: BlockPacketLike) => boolean) | null;
  revoke?: (() => void) | null;
  // External write fields
  onLateBlock?: ((packet: BlockPacketLike, getCandidateTokens: () => InvTokenEntry[]) => boolean | LateMatchResult) | null;
  onLateInventory?: ((ev: UnknownRecord, getCandidateTokens: () => InvTokenEntry[]) => boolean | LateMatchResult) | null;
  onLateRollback?: ((packet: BlockPacketLike) => boolean) | null;
  getSlotSnapshot?: (() => Map<number, UnknownRecord>) | null;
  confirmedGeoKeys?: Set<string>;
  rolledBackGeoKeys?: Set<string>;
  // Dig fields
  prevStateId?: number | null;
  changed?: PromiseWithResolvers<void> | null;
  receipt?: BlockPacketLike | null;
  intactConfirmed?: boolean;
  // Place fields
  expectedItem?: string;
  before?: number;
  startSeq?: number;
  footprint?: Map<string, FootprintCellSpec>;
  matched?: Set<string>;
  finish?: ((error?: unknown) => void) | null;
}

export interface PlacementVerifierBodyLike {
  epoch: number;
  dimension?(): string | null | undefined;
  observedBlock?(pos: Vec3Like): UnknownRecord | null;
  blockAt?(pos: Vec3Like): unknown;
  authoritativeCount(item: string): number;
  authoritativeInventorySeq(): number;
  nearbyEntities?(radius: number): Array<{
    name?: string;
    type?: string;
    isValid?: boolean;
    item?: unknown;
    width?: number;
    height?: number;
    pos?: Vec3Like;
  }>;
  terrain?(): {
    describe(block: unknown): { shapes: readonly (readonly number[])[] };
    data?: { entitiesByName?: Record<string, { type?: string; width?: number | null; height?: number | null } | undefined> };
  };
  authorize?(action: string, pos: Vec3Like): void;
  placementInput?(packet: UnknownRecord, ctx: unknown): unknown;
  sendPlacement?(packet: UnknownRecord, ctx: unknown): unknown;
  on?(ev: string, fn: (...args: unknown[]) => void): unknown;
  off?(ev: string, fn: (...args: unknown[]) => void): unknown;
  emit?(ev: string, ...args: unknown[]): unknown;
}

export interface PlacementVerifierOptions {
  timeoutMs?: number;
  digConfirmTimeoutMs?: number;
  maxFencedCells?: number;
  uncertainTtlMs?: number | null;
  clock?: () => number;
}

export interface ReserveExternalWriteOptions {
  epoch: number;
  pos?: Vec3Like;
  keys: string[];
  onLateBlock?: WriteFenceEntry['onLateBlock'];
  onLateInventory?: WriteFenceEntry['onLateInventory'];
  onLateRollback?: WriteFenceEntry['onLateRollback'];
  uncertainTtlMs?: number;
  getSlotSnapshot?: (() => Map<number, UnknownRecord>) | null;
  startTokenSeq?: number;
  mutationRecord?: MutationRecordLike | null;
}

export interface VerifyDigOptions {
  epoch: number;
  pos: Vec3Like;
  prevStateId?: number | null;
  signal?: AbortSignal | null;
  beforeSend?: () => unknown;
  receiptScope?: ((packet: BlockPacketLike) => boolean) | null;
  mutationRecord?: MutationRecordLike | null;
}

export interface VerifyPlaceOptions {
  epoch: number;
  pos: Vec3Like;
  expectedState: string;
  expectedStates?: string[];
  expectedProps?: UnknownRecord;
  expectedItem?: string;
  before?: number;
  startSeq?: number;
  signal?: AbortSignal | null;
  softYieldSignal?: AbortSignal | null;
  beforeSend?: () => unknown;
  observedExisting?: BlockPacketLike | BlockPacketLike[] | null;
  receiptScope?: ((packet: BlockPacketLike) => boolean) | null;
  footprint?: FootprintCellInput[];
  mutationRecord?: MutationRecordLike | null;
}

export interface VerifyPlacementPacket {
  pos: Vec3Like;
  block?: string;
  epoch?: number;
  [key: string]: unknown;
}

export interface VerifyPlacementContext {
  guard: () => void;
  signal?: AbortSignal | null;
  softYieldSignal?: AbortSignal | null;
  mutationRecord?: MutationRecordLike | null;
  [key: string]: unknown;
}

export interface VerifyPlacementOptions {
  authorize?: (pos?: Vec3Like) => void;
  expectedStates?: string[];
  expectedProps?: UnknownRecord;
  receiptScope?: ((packet: BlockPacketLike) => boolean) | null;
  prepareInput?: () => unknown;
  footprint?: FootprintCellInput[];
}

export interface BodyBotLike {
  world?: unknown;
  game?: { dimension?: string | null; minY?: number; height?: number };
  registry?: { blocksByStateId?: Record<number, { name?: string; states?: unknown[] }> };
  health?: number;
  food?: number;
  foodSaturation?: number;
  on?: (ev: string, fn: (...args: unknown[]) => void) => unknown;
  off?: (ev: string, fn: (...args: unknown[]) => void) => unknown;
}

export interface SlotDiffLike {
  slot: number;
  before: SlotEntrySnapshotLike | null;
  after: SlotEntrySnapshotLike | null;
  countDelta: number;
  damageDelta: number | null;
  transformed: boolean;
}

export interface LiveBlockCell {
  loaded: boolean;
  stateId: number | null;
  name: string | null;
  properties: UnknownRecord;
}

export const itemIdentity = (entry: SlotEntrySnapshotLike | null | undefined): string | null =>
  entry ? (entry.name ?? `unknown#${entry.itemId ?? 'unknown'}`) : null;

const sameItemIdentity = (a: SlotEntrySnapshotLike | null | undefined, b: SlotEntrySnapshotLike | null | undefined): boolean =>
  Boolean(a && b) && itemIdentity(a) === itemIdentity(b);

export const sameEntryIgnoringSeq = (a: SlotEntrySnapshotLike | null | undefined, b: SlotEntrySnapshotLike | null | undefined): boolean => {
  if (!a || !b) return a === b;
  return (
    (a.state ?? 'known') === (b.state ?? 'known') &&
    (a.name ?? null) === (b.name ?? null) &&
    (a.itemId ?? null) === (b.itemId ?? null) &&
    a.count === b.count &&
    (a.damage ?? null) === (b.damage ?? null) &&
    isDeepStrictEqual(a.nbt ?? null, b.nbt ?? null)
  );
};

export const isPureLossDiff = (d: SlotDiffLike | null | undefined): d is SlotDiffLike & { before: SlotEntrySnapshotLike } =>
  Boolean(d?.before) &&
  Number.isInteger(d?.countDelta) &&
  (d?.countDelta ?? 0) < 0 &&
  (d?.after === null || (!d?.transformed && sameItemIdentity(d?.before, d?.after)));

export const isPureGainDiff = (d: SlotDiffLike | null | undefined): d is SlotDiffLike & { after: SlotEntrySnapshotLike } =>
  Boolean(d?.after) &&
  Number.isInteger(d?.countDelta) &&
  (d?.countDelta ?? 0) > 0 &&
  (d?.before === null || (!d?.transformed && sameItemIdentity(d?.before, d?.after)));

export function uncertain(pos: { x: number; y: number; z: number } | string | null, reason: string) {
  return new ContractError(E.UNCONFIRMED_EFFECT, reason, {
    details: { pos, effects: FX.UNKNOWN, dispatch: 'inDoubt' },
    hint: 'Inspect the server state and inventory before retrying.',
  });
}

export const cellKey = ({ x, y, z }: Vec3Like) => [x, y, z].join(',');

export const toCellKey = (cellOrKey: string | Vec3Like): string => {
  if (typeof cellOrKey === 'string') return cellOrKey;
  if (cellOrKey && Number.isFinite(cellOrKey.x) && Number.isFinite(cellOrKey.y) && Number.isFinite(cellOrKey.z)) {
    return cellKey({ x: Math.floor(cellOrKey.x), y: Math.floor(cellOrKey.y), z: Math.floor(cellOrKey.z) });
  }
  throw new ContractError(E.BAD_ARGUMENT, 'Cell key or { x, y, z } position is required.');
};

export const parseCellKey = (k: string) => {
  const first = k.indexOf(',');
  const last = k.lastIndexOf(',');
  if (first <= 0 || last <= first) return null;
  const x = Number(k.slice(0, first));
  const y = Number(k.slice(first + 1, last));
  const z = Number(k.slice(last + 1));
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return { x, y, z, cx: Math.floor(x / 16), cz: Math.floor(z / 16) };
};

export const brokenStates = BROKEN_REPLACEMENT_BLOCKS;

export const brokenBy = (packet: BlockPacketLike | null | undefined, prevStateId: number | null | undefined): boolean =>
  !!packet && typeof packet.state === 'string' && brokenStates.has(packet.state) &&
  (prevStateId == null || packet.stateId !== prevStateId);

export const matchesState = (packet: BlockPacketLike, cell: FootprintCellSpec | undefined): boolean =>
  Boolean(
    cell &&
    typeof packet.state === 'string' &&
    cell.expectedStates.includes(packet.state) &&
    (!cell.allowedStateIds || (typeof packet.stateId === 'number' && cell.allowedStateIds.has(packet.stateId))) &&
    Object.entries(cell.expectedProps).every(([k, v]) => packet.properties?.[k] === v),
  );

export const inScope = (entry: WriteFenceEntry, packet: BlockPacketLike): boolean =>
  packet.epoch === entry.epoch && (!entry.receiptScope || entry.receiptScope(packet));

export function placementCells(
  pos: Vec3Like,
  expectedStates: string[],
  expectedProps: UnknownRecord,
  footprint: FootprintCellInput[] | undefined,
): Map<string, FootprintCellSpec> {
  if (footprint === undefined) {
    return new Map([[cellKey(pos), { pos: { ...pos }, expectedStates: [...expectedStates], expectedProps: { ...expectedProps } }]]);
  }
  const invalid = () => new ContractError(E.BAD_ARGUMENT, 'A placement footprint must specify each distinct cell, including the anchor.');
  if (!Array.isArray(footprint) || !footprint.length) throw invalid();
  const cells = new Map<string, FootprintCellSpec>();
  for (const spec of footprint) {
    if (!spec) throw invalid();
    const { pos: cellPos, expectedStates: states, expectedProps: props = {}, allowedStateIds } = spec;
    if (!cellPos || !Number.isSafeInteger(cellPos.x) || !Number.isSafeInteger(cellPos.y) || !Number.isSafeInteger(cellPos.z) ||
        !Array.isArray(states) || !states.length || states.some(s => typeof s !== 'string') ||
        (allowedStateIds != null && !Array.isArray(allowedStateIds) && !(allowedStateIds instanceof Set))) {
      throw invalid();
    }
    const key = cellKey(cellPos);
    if (cells.has(key)) throw invalid();
    cells.set(key, {
      pos: { ...cellPos },
      expectedStates: [...states],
      expectedProps: { ...props },
      allowedStateIds: allowedStateIds == null ? null : new Set(allowedStateIds),
    });
  }
  if (!cells.has(cellKey(pos))) throw invalid();
  return cells;
}

export function resolveBodyBot(body: unknown): BodyBotLike | null {
  const b = body as { session?: { bot?: BodyBotLike }; driver?: { session?: { bot?: BodyBotLike } }; _bot?: BodyBotLike; bot?: BodyBotLike } | null | undefined;
  return b?.session?.bot ?? b?.driver?.session?.bot ?? b?._bot ?? b?.bot ?? null;
}

export function resolveBodyDimension(body: unknown): string | null {
  const b = body as { dimension?: () => string | null | undefined } | null | undefined;
  if (typeof b?.dimension === 'function') {
    try {
      const d = b.dimension();
      if (d !== undefined) return d ?? null;
    } catch { /* fall back to session bot dimension when unconnected */ }
  }
  return resolveBodyBot(body)?.game?.dimension ?? null;
}

export function notSent<T>(err: T): T {
  if (err && typeof err === 'object') {
    const target = err as { details?: unknown };
    const prev = target.details && typeof target.details === 'object' ? (target.details as Record<string, unknown>) : {};
    target.details = { ...prev, dispatch: 'notSent' };
  }
  return err;
}

export function guardBeforeWrite(body: PlacementVerifierBodyLike, epoch: number, signal: AbortSignal | null | undefined) {
  if (body.epoch !== epoch) throw new ContractError(E.EPOCH_STALE, 'Write lease epoch changed before dispatch.');
  if (signal?.aborted) throw new ContractError(E.INTERRUPTED, 'Write lease revoked before dispatch.');
}

const living = new Set(['player', 'mob', 'animal', 'hostile', 'passive', 'water_creature', 'living', 'ambient']);
export function occupiedByEntity(
  body: Pick<PlacementVerifierBodyLike, 'nearbyEntities' | 'terrain'>,
  pos: Vec3Like,
  block: unknown
): boolean {
  const entities = body.nearbyEntities?.(24);
  if (!entities?.length) return false;
  const terrain = body.terrain?.();
  if (!terrain) return false;
  const shapes = terrain.describe(block).shapes;
  if (!shapes.length) return false;
  const coords = [pos.x, pos.y, pos.z];
  const boxes = shapes.map((s) => s.map((n, i) => n + coords[i % 3]));
  return entities.some((e) => {
    const eName = asString(e.name) ?? '';
    const def = terrain.data?.entitiesByName?.[eName];
    const eType = asString(e.type) ?? def?.type ?? '';
    if (e.isValid === false || e.item || !(living.has(eType) || /(?:^|_)(?:boat|minecart)$/.test(eName))) return false;
    const width = typeof e.width === 'number' ? e.width : (typeof def?.width === 'number' ? def.width : undefined);
    const height = typeof e.height === 'number' ? e.height : (typeof def?.height === 'number' ? def.height : undefined);
    if (!e.pos) return false;
    const box = entityBox(e.pos, width, height);
    return boxes.some((s) => intersects(s, box));
  });
}

export function readLiveBlockCell(
  body: PlacementVerifierBodyLike,
  pos: Vec3Like | null | undefined,
): LiveBlockCell | null {
  if (!pos) return null;
  const bot = resolveBodyBot(body);
  const world = bot?.world ?? null;
  if (world) {
    const col = getLoadedColumn(world, sectionCoord(pos.x), sectionCoord(pos.z));
    if (!col) return null;
    const minY = col.minY ?? bot?.game?.minY ?? -64;
    const height = col.worldHeight ?? bot?.game?.height ?? 384;
    if (pos.y < minY || pos.y >= minY + height) return null;
    const sec = col.sections?.[sectionCoord(pos.y) - Math.floor(minY / 16)];
    const stateId: number = sec
      ? (readSectionStateId(sec, pos.x & 15, pos.y & 15, pos.z & 15) ??
        col.getBlockStateId?.({ x: pos.x & 15, y: pos.y, z: pos.z & 15 }) ?? 0)
      : 0;
    const def = bot?.registry?.blocksByStateId?.[stateId] ?? null;
    const properties = def?.states ? (blockProperties(def, stateId) as UnknownRecord) : {};
    return { loaded: true, stateId, name: def?.name ?? null, properties };
  }
  if (typeof body?.observedBlock === 'function') {
    const obs = body.observedBlock(pos);
    if (obs) {
      return {
        loaded: true,
        stateId: typeof obs.stateId === 'number' ? obs.stateId : null,
        name: asString(obs.state) ?? asString(obs.name) ?? null,
        properties: asRecord(obs.properties) ?? {},
      };
    }
  }
  if (typeof body?.blockAt === 'function') {
    try {
      const b = body.blockAt(pos);
      if (b == null) return null;
      if (typeof b === 'string') return { loaded: true, stateId: null, name: b, properties: {} };
      const rec = asRecord(b);
      if (!rec) return null;
      const getProps = typeof rec.getProperties === 'function' ? (rec.getProperties as () => UnknownRecord) : null;
      return {
        loaded: true,
        stateId: typeof rec.stateId === 'number' ? rec.stateId : null,
        name: asString(rec.name) ?? asString(rec.state) ?? null,
        properties: asRecord(rec.properties) ?? (getProps ? asRecord(getProps.call(rec)) : null) ?? {},
      };
    } catch {
      return null;
    }
  }
  return null;
}

export class UncertainCellSet extends Set<string> {
  #pruneFn: () => unknown;
  constructor(pruneFn: () => unknown) {
    super();
    this.#pruneFn = pruneFn;
  }
  get size() {
    if (super.size === 0) return 0;
    this.#pruneFn();
    return super.size;
  }
  has(key: string) {
    if (super.size === 0) return false;
    if (!super.has(key)) return false;
    this.#pruneFn();
    return super.has(key);
  }
  values() {
    if (super.size > 0) this.#pruneFn();
    return super.values();
  }
  keys() {
    if (super.size > 0) this.#pruneFn();
    return super.keys();
  }
  entries() {
    if (super.size > 0) this.#pruneFn();
    return super.entries();
  }
  [Symbol.iterator]() {
    if (super.size > 0) this.#pruneFn();
    return super.values();
  }
  forEach(cb: (value: string, value2: string, set: Set<string>) => void, thisArg?: unknown) {
    if (super.size > 0) this.#pruneFn();
    return super.forEach(cb, thisArg);
  }
}
