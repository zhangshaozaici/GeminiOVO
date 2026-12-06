import { isDeepStrictEqual } from 'node:util';
import { BROKEN_REPLACEMENT_BLOCKS, ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX, LIMITS } from '../contracts/index.js';
import { diffSlotSnapshots } from './inventory/player-slots.js';
import { blockProperties, entityBox, intersects } from './navigation/terrain.js';
import { getLoadedColumn, readSectionStateId } from './world-query/section-index.js';
import { sectionCoord } from './world-query/sphere-aabb.js';
import type { UnknownRecord, Vec3Like } from './protocol/types.js';
import { asRecord, asString, errorMessage } from './protocol/types.js';
import { offClientPacket, onClientPacket } from './protocol/protocol-adapter.js';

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

export interface UncertainPlacementRecord {
  epoch: number;
  pos: Vec3Like;
  expectedStates: string[];
  expectedProps: UnknownRecord;
  footprint: Vec3Like[];
  reason: string;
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
  maxUncertainPlacements?: number;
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

const itemIdentity = (entry: SlotEntrySnapshotLike | null | undefined): string | null =>
  entry ? (entry.name ?? `unknown#${entry.itemId ?? 'unknown'}`) : null;

const sameItemIdentity = (a: SlotEntrySnapshotLike | null | undefined, b: SlotEntrySnapshotLike | null | undefined): boolean =>
  Boolean(a && b) && itemIdentity(a) === itemIdentity(b);

const sameEntryIgnoringSeq = (a: SlotEntrySnapshotLike | null | undefined, b: SlotEntrySnapshotLike | null | undefined): boolean => {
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

interface SlotDiffLike {
  slot: number;
  before: SlotEntrySnapshotLike | null;
  after: SlotEntrySnapshotLike | null;
  countDelta: number;
  damageDelta: number | null;
  transformed: boolean;
}

const isPureLossDiff = (d: SlotDiffLike | null | undefined): d is SlotDiffLike & { before: SlotEntrySnapshotLike } =>
  Boolean(d?.before) &&
  Number.isInteger(d?.countDelta) &&
  (d?.countDelta ?? 0) < 0 &&
  (d?.after === null || (!d?.transformed && sameItemIdentity(d?.before, d?.after)));

const isPureGainDiff = (d: SlotDiffLike | null | undefined): d is SlotDiffLike & { after: SlotEntrySnapshotLike } =>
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

const cellKey = ({ x, y, z }: Vec3Like) => [x, y, z].join(',');
const toCellKey = (cellOrKey: string | Vec3Like): string => {
  if (typeof cellOrKey === 'string') return cellOrKey;
  if (cellOrKey && Number.isFinite(cellOrKey.x) && Number.isFinite(cellOrKey.y) && Number.isFinite(cellOrKey.z)) {
    return cellKey({ x: Math.floor(cellOrKey.x), y: Math.floor(cellOrKey.y), z: Math.floor(cellOrKey.z) });
  }
  throw new ContractError(E.BAD_ARGUMENT, 'Cell key or { x, y, z } position is required.');
};
const parseCellKey = (k: string) => {
  const first = k.indexOf(',');
  const last = k.lastIndexOf(',');
  if (first <= 0 || last <= first) return null;
  const x = Number(k.slice(0, first));
  const y = Number(k.slice(first + 1, last));
  const z = Number(k.slice(last + 1));
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return { x, y, z, cx: Math.floor(x / 16), cz: Math.floor(z / 16) };
};
const brokenStates = BROKEN_REPLACEMENT_BLOCKS;
const brokenBy = (packet: BlockPacketLike | null | undefined, prevStateId: number | null | undefined): boolean =>
  !!packet && typeof packet.state === 'string' && brokenStates.has(packet.state) &&
  (prevStateId == null || packet.stateId !== prevStateId);
const matchesState = (packet: BlockPacketLike, cell: FootprintCellSpec | undefined): boolean =>
  Boolean(
    cell &&
    typeof packet.state === 'string' &&
    cell.expectedStates.includes(packet.state) &&
    (!cell.allowedStateIds || (typeof packet.stateId === 'number' && cell.allowedStateIds.has(packet.stateId))) &&
    Object.entries(cell.expectedProps).every(([k, v]) => packet.properties?.[k] === v),
  );
const inScope = (entry: WriteFenceEntry, packet: BlockPacketLike): boolean =>
  packet.epoch === entry.epoch && (!entry.receiptScope || entry.receiptScope(packet));

function placementCells(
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

function guardBeforeWrite(body: PlacementVerifierBodyLike, epoch: number, signal: AbortSignal | null | undefined) {
  if (body.epoch !== epoch) throw new ContractError(E.EPOCH_STALE, 'Write lease epoch changed before dispatch.');
  if (signal?.aborted) throw new ContractError(E.INTERRUPTED, 'Write lease revoked before dispatch.');
}

const living = new Set(['player', 'mob', 'animal', 'hostile', 'passive', 'water_creature', 'living', 'ambient']);
export function occupiedByEntity(body: PlacementVerifierBodyLike, pos: Vec3Like, block: unknown): boolean {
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

// Both ordinary placement and traversal scaffolding enter the same dispatch
// boundary. The witness must be built synchronously before the write window.
export function verifyPlacement(
  body: PlacementVerifierBodyLike,
  verifier: PlacementVerifier,
  packet: VerifyPlacementPacket,
  ctx: VerifyPlacementContext,
  { authorize, expectedStates, expectedProps, receiptScope, prepareInput, footprint }: VerifyPlacementOptions = {},
): Promise<PlacementResult> {
  const { pos } = packet;
  const block = packet.block ?? '';
  const epoch = packet.epoch ?? body.epoch;
  return verifier.place({
    epoch,
    pos,
    expectedState: block,
    expectedStates,
    expectedProps,
    receiptScope,
    footprint,
    before: body.authoritativeCount(block),
    startSeq: body.authoritativeInventorySeq(),
    signal: ctx.signal,
    mutationRecord: ctx.mutationRecord,
    softYieldSignal: ctx.softYieldSignal,
    beforeSend: () => {
      const occupy = (target: Vec3Like, states: unknown[]) => {
        if (states.some((s) => occupiedByEntity(body, target, s))) {
          throw notSent(new ContractError(E.BODY_BUSY, 'An entity occupies the placement cell.', {
            details: { pos: target, reason: 'occupied_by_entity' },
          }));
        }
      };
      ctx.guard();
      if (footprint) {
        for (const spec of footprint) {
          if (body.authorize) body.authorize('place', spec.pos);
          else if (!authorize) throw new ContractError(E.POLICY_DENIED, 'Placement footprint has no block policy.');
          authorize?.(spec.pos);
          const states = spec.allowedStateIds
            ? [...spec.allowedStateIds].map(stateId => ({ stateId }))
            : spec.expectedStates.map((name) => ({ name, properties: spec.expectedProps }));
          occupy(spec.pos, states);
        }
      } else {
        authorize?.();
        occupy(pos, [block]);
      }
      return prepareInput ? prepareInput() : body.placementInput?.(packet, ctx);
    },
  }, (send) => (typeof send === 'function' ? (send as () => unknown)() : body.sendPlacement?.(packet, ctx)));
}

class UncertainCellSet extends Set<string> {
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

// The adapter emits serverBlock only from inbound authoritative packets, never cache updates.
export class PlacementVerifier {
  // Reservations own the cell through dispatch and confirmation. A failed
  // dispatched write keeps its evidence here, independent of diagnostic eviction.
  #writes = new Map<string, WriteFenceEntry>();
  #heldEntries = new Set<WriteFenceEntry>();
  #geometryUncertain = new Map<string, GeometryUncertainEntry>();
  #placements = new Set<WriteFenceEntry>();
  #debits = new Map<string, number>(); // Scalar baseline tracker used only when !this.#slotSnapshotProvider.
  #externalInvWrites = new Set<WriteFenceEntry>();
  #activeExternalCaptures = new Set<ExternalInvCaptureHandle>();
  #externalInvBaseline: Map<number, UnknownRecord> | null = null;
  #unclaimedInvTokens: InvTokenEntry[] = [];
  #externalTokenSeq = 0;
  #writeSeq = 0;
  #slotSnapshotProvider: (() => Map<number, UnknownRecord>) | null = null;
  #lastExternalSnapshotFn: (() => Map<number, UnknownRecord>) | null = null;
  #externalInvListening = false;
  #blockListening = false;
  #botLifecycleCleanup: (() => void) | null = null;
  #botLifecycleTarget: BodyBotLike | null = null;
  #lastDimension: string | null = null;
  #externalCleanupSeq = 0;
  #pruning = false;
  #reconciling = false;
  #pruneTimer: ReturnType<typeof setInterval> | null = null;
  #pruneTimerIntervalMs = 0;
  #clock: () => number;
  #onEpoch: (epoch: unknown) => void;
  #onDimension: (nextDim: unknown) => void;
  #onDeath: () => void;
  #onLifecycle: (ev: unknown) => void;
  #onChunkUnload: (ev: unknown) => void;
  declare body: PlacementVerifierBodyLike;
  declare timeoutMs: number;
  declare digConfirmTimeoutMs: number;
  declare maxUncertainPlacements: number;
  declare maxFencedCells: number;
  declare uncertainTtlMs: number;
  declare uncertainCells: UncertainCellSet;
  declare uncertainDigs: Set<string>;
  declare uncertainPlacements: Map<string, UncertainPlacementRecord>;
  declare epoch: number;

  constructor(
    body: PlacementVerifierBodyLike,
    {
      timeoutMs = LIMITS.PLACEMENT_CONFIRM_TIMEOUT_MS,
      digConfirmTimeoutMs = 1500,
      maxUncertainPlacements = 64,
      maxFencedCells = 128,
      uncertainTtlMs = 600,
      clock = () => Date.now(),
    }: PlacementVerifierOptions = {},
  ) {
    this.body = body;
    this.timeoutMs = Math.min(timeoutMs, LIMITS.PLACEMENT_CONFIRM_TIMEOUT_MS);
    this.digConfirmTimeoutMs = Math.min(digConfirmTimeoutMs, LIMITS.PLACEMENT_CONFIRM_TIMEOUT_MS);
    this.maxUncertainPlacements = maxUncertainPlacements;
    this.maxFencedCells = maxFencedCells;
    this.uncertainTtlMs = uncertainTtlMs == null ? Infinity : uncertainTtlMs;
    this.#clock = typeof clock === 'function' ? clock : () => Date.now();
    this.uncertainCells = new UncertainCellSet(() => this.pruneExpired());
    this.uncertainDigs = new Set();
    this.uncertainPlacements = new Map();
    this.epoch = body.epoch;
    this.#lastDimension = this.#safeBodyDimension();
    this.#onEpoch = (epoch: unknown) => {
      if (this.epoch === epoch) return;
      if (typeof epoch === 'number') this.epoch = epoch;
      this.#lastDimension = this.#safeBodyDimension() ?? this.#lastDimension;
      this.cleanup('epoch_changed');
    };
    this.#onDimension = (nextDim: unknown) => {
      if (nextDim !== undefined && nextDim === this.#lastDimension) return;
      this.#lastDimension = asString(nextDim) ?? this.#safeBodyDimension();
      this.cleanup('dimension_changed');
    };
    this.#onDeath = () => this.cleanup('death');
    this.#onLifecycle = (ev: unknown) => {
      if (!ev || typeof ev !== 'object') return;
      const evt = ev as Record<string, unknown>;
      if (evt.type === 'dimension' || evt.type === 'respawn') {
        if (evt.dimension !== undefined) this.#lastDimension = asString(evt.dimension);
        this.cleanup(String(evt.type));
      } else if (evt.type === 'death' || evt.type === 'end' || evt.type === 'kicked') {
        this.cleanup(String(evt.type));
      }
    };
    this.#onChunkUnload = (ev: unknown) => {
      const chunkEv = ev as { chunkX?: unknown; chunkZ?: unknown } | null | undefined;
      if (typeof chunkEv?.chunkX === 'number' && Number.isInteger(chunkEv.chunkX) &&
          typeof chunkEv?.chunkZ === 'number' && Number.isInteger(chunkEv.chunkZ)) {
        this.clearChunk(chunkEv.chunkX, chunkEv.chunkZ);
      }
    };
    body.on?.('epoch', this.#onEpoch);
    body.on?.('dimension', this.#onDimension);
    body.on?.('death', this.#onDeath);
    body.on?.('lifecycle', this.#onLifecycle);
    body.on?.('chunkUnload', this.#onChunkUnload);
  }

  dispose() {
    this.cleanup('disposed');
    this.body?.off?.('epoch', this.#onEpoch);
    this.body?.off?.('dimension', this.#onDimension);
    this.body?.off?.('death', this.#onDeath);
    this.body?.off?.('lifecycle', this.#onLifecycle);
    this.body?.off?.('chunkUnload', this.#onChunkUnload);
  }

  #resolveBot() {
    return resolveBodyBot(this.body);
  }

  #safeBodyDimension(): string | null {
    if (typeof this.body?.dimension !== 'function') return null;
    try {
      return this.body.dimension() ?? null;
    } catch {
      return null;
    }
  }

  #emitTrace(
    event: string,
    {
      level = 'info',
      ok = null,
      reason = null,
      detail = null,
    }: {
      level?: string;
      ok?: boolean | null;
      reason?: string | null;
      detail?: Record<string, unknown> | null;
    } = {},
  ) {
    this.body?.emit?.('trace', {
      epoch: this.body?.epoch,
      cat: 'fence',
      event,
      level,
      ok,
      reason,
      detail,
    });
  }

  /**
   * Registers a live inventory slot-snapshot callback so placements and
   * ActionTxn writes reconcile against the same #unclaimedInvTokens ledger.
   */
  setSlotSnapshotProvider(fn: (() => Map<number, UnknownRecord>) | null | undefined) {
    this.#slotSnapshotProvider = typeof fn === 'function' ? fn : null;
  }

  #readLiveBlockCell(pos: Vec3Like | null | undefined): { loaded: boolean; stateId: number | null; name: string | null; properties: UnknownRecord } | null {
    if (!pos) return null;
    const bot = this.#resolveBot();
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
    if (typeof this.body?.observedBlock === 'function') {
      const obs = this.body.observedBlock(pos);
      if (obs) {
        return {
          loaded: true,
          stateId: typeof obs.stateId === 'number' ? obs.stateId : null,
          name: asString(obs.state) ?? asString(obs.name) ?? null,
          properties: asRecord(obs.properties) ?? {},
        };
      }
    }
    if (typeof this.body?.blockAt === 'function') {
      try {
        const b = this.body.blockAt(pos);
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

  #ensureBlockListener() {
    if (!this.#blockListening && (this.#writes.size > 0 || this.#geometryUncertain.size > 0)) {
      this.#blockListening = true;
      this.body.on?.('serverBlock', this.#observeBlock);
    }
    this.#ensureBotLifecycleListeners();
  }

  #syncBlockListener() {
    if (this.#blockListening && this.#writes.size === 0 && this.#geometryUncertain.size === 0) {
      this.#blockListening = false;
      this.body.off?.('serverBlock', this.#observeBlock);
    }
    this.#maybeDetachBotLifecycleListeners();
  }

  #ensureBotLifecycleListeners() {
    const bot = this.#resolveBot();
    if (!bot || (this.#writes.size === 0 && this.#geometryUncertain.size === 0)) return;
    if (this.#botLifecycleTarget === bot && this.#botLifecycleCleanup) return;
    this.#detachBotLifecycleListeners();
    const onColUnload = (rawCorner: unknown) => {
      const corner = asRecord(rawCorner);
      if (corner && typeof corner.x === 'number' && Number.isFinite(corner.x) &&
          typeof corner.z === 'number' && Number.isFinite(corner.z)) {
        this.clearChunk(Math.floor(corner.x / 16), Math.floor(corner.z / 16));
      }
    };
    const onUnloadChunk = (rawP: unknown) => {
      const p = asRecord(rawP);
      if (p && typeof p.chunkX === 'number' && Number.isInteger(p.chunkX) &&
          typeof p.chunkZ === 'number' && Number.isInteger(p.chunkZ)) {
        this.clearChunk(p.chunkX, p.chunkZ);
      }
    };
    const onDeath = () => this.cleanup('death');
    const onRespawn = () => this.cleanup('respawn');
    bot.on?.('chunkColumnUnload', onColUnload);
    bot.on?.('death', onDeath);
    bot.on?.('respawn', onRespawn);
    onClientPacket(bot, 'unload_chunk', onUnloadChunk);
    this.#botLifecycleTarget = bot;
    this.#botLifecycleCleanup = () => {
      bot.off?.('chunkColumnUnload', onColUnload);
      bot.off?.('death', onDeath);
      bot.off?.('respawn', onRespawn);
      offClientPacket(bot, 'unload_chunk', onUnloadChunk);
    };
  }

  #detachBotLifecycleListeners() {
    this.#botLifecycleCleanup?.();
    this.#botLifecycleCleanup = null;
    this.#botLifecycleTarget = null;
  }

  #maybeDetachBotLifecycleListeners() {
    if (this.#writes.size === 0 && this.#geometryUncertain.size === 0) {
      this.#detachBotLifecycleListeners();
    }
  }

  #stopPruneTimer() {
    if (this.#pruneTimer !== null) {
      clearInterval(this.#pruneTimer);
      this.#pruneTimer = null;
      this.#pruneTimerIntervalMs = 0;
    }
  }

  #syncPruneTimer() {
    if (this.#heldEntries.size === 0) {
      this.#stopPruneTimer();
      return;
    }
    let minTtl = Infinity;
    for (const entry of this.#heldEntries) {
      const ttl = entry.uncertainTtlMs ?? this.uncertainTtlMs;
      if (Number.isFinite(ttl) && ttl >= 0 && ttl < minTtl) minTtl = ttl;
    }
    if (!Number.isFinite(minTtl)) {
      this.#stopPruneTimer();
      return;
    }
    const desiredMs = Math.max(10, Math.min(1000, Math.floor(minTtl / 2) || 10));
    if (this.#pruneTimer !== null && this.#pruneTimerIntervalMs <= desiredMs) return;
    this.#stopPruneTimer();
    this.#pruneTimerIntervalMs = desiredMs;
    this.#pruneTimer = setInterval(() => {
      this.pruneExpired();
      if (this.#heldEntries.size === 0) this.#stopPruneTimer();
    }, desiredMs);
    this.#pruneTimer.unref?.();
  }

  #setGeometryEntry(
    k: string,
    {
      pos = null,
      epoch = this.body.epoch,
      dimension = undefined,
      entryRef = null,
      active = false,
      at = null,
      ttlMs = this.uncertainTtlMs,
      matcher = null,
    }: {
      pos?: Vec3Like | null;
      epoch?: number;
      dimension?: string | null;
      entryRef?: WriteFenceEntry | null;
      active?: boolean;
      at?: number | null;
      ttlMs?: number | null;
      matcher?: ((packet: BlockPacketLike) => boolean) | null;
    } = {},
  ) {
    const resolvedPos = pos ?? parseCellKey(k) ?? { x: 0, y: 0, z: 0 };
    const resolvedDim = dimension !== undefined ? dimension : this.#safeBodyDimension();
    this.#geometryUncertain.set(k, {
      key: k,
      pos: { x: resolvedPos.x, y: resolvedPos.y, z: resolvedPos.z },
      epoch,
      dimension: resolvedDim,
      entryRef,
      active: Boolean(active),
      at: active ? null : (at ?? this.#clock()),
      ttlMs: ttlMs == null ? Infinity : ttlMs,
      matcher: typeof matcher === 'function' ? matcher : null,
    });
    this.#ensureBlockListener();
  }

  /**
   * Dynamically expires and reconciles held uncertain fences whose TTL has elapsed
   * without touching actively in-flight write reservations.
   */
  pruneExpired(now = this.#clock()) {
    if (this.#pruning) return 0;
    if (this.#heldEntries.size === 0 && this.#geometryUncertain.size === 0) return 0;
    this.#pruning = true;
    let released = 0;
    try {
      for (const entry of [...this.#heldEntries]) {
        if (!entry.uncertain || this.#writes.get(entry.key) !== entry) {
          this.#heldEntries.delete(entry);
          continue;
        }
        const ttl = entry.uncertainTtlMs ?? this.uncertainTtlMs;
        if (!Number.isFinite(ttl) || ttl < 0) continue;
        if (typeof entry.uncertainAt !== 'number' || !Number.isFinite(entry.uncertainAt) || now - entry.uncertainAt < ttl) {
          continue;
        }
        // Perform lazy live-chunk re-check before releasing expired fence.
        if (entry.external) {
          const live = this.#readLiveBlockCell(entry.pos);
          const hasLiveWorld = Boolean(this.#resolveBot()?.world);
          const hadConflict = Boolean((entry.rolledBackGeoKeys?.size ?? 0) > 0);
          let rollbackThrew = false;
          let settledMutation = false;
          if (live?.loaded && typeof entry.onLateRollback === 'function') {
            try {
              if (
                entry.onLateRollback({
                  epoch: entry.epoch,
                  pos: entry.pos,
                  state: live.name,
                  stateId: live.stateId,
                }) === true &&
                entry.mutation
              ) {
                entry.mutationRecord?.rejectMutation(entry.mutation, 'ttl_reconciled_rollback');
                settledMutation = true;
              }
            } catch {
              rollbackThrew = true;
              /* keep mutation unsettled if rollback predicate throws */
            }
          }
          if (
            !settledMutation &&
            !rollbackThrew &&
            entry.mutation?.status === 'pending' &&
            live?.loaded &&
            typeof entry.onLateBlock === 'function'
          ) {
            try {
              const res = entry.onLateBlock(
                {
                  epoch: entry.epoch,
                  pos: entry.pos,
                  state: live.name,
                  rawName: live.name,
                  stateId: live.stateId,
                  properties: live.properties ?? {},
                },
                () => this.peekExternalInvTokens({ sinceTokenId: entry.startTokenSeq ?? 0 }),
              );
              if (res === true || (typeof res === 'object' && res?.matched === true)) {
                if (res !== true && res.consumedTokens) this.claimExternalInvTokens(res.consumedTokens);
                entry.mutationRecord?.confirmMutation(entry.mutation);
                settledMutation = true;
              }
            } catch { /* ignore late block matcher errors during TTL reconciliation */ }
          }
          if (
            !settledMutation &&
            !rollbackThrew &&
            !hadConflict &&
            entry.mutation?.status === 'pending' &&
            (!hasLiveWorld || live?.loaded)
          ) {
            entry.mutationRecord?.rejectMutation(entry.mutation, 'ttl_expired');
          }
        } else if (!entry.footprint) {
          const live = this.#readLiveBlockCell(entry.pos);
          if (
            live?.loaded &&
            live.name != null &&
            brokenStates.has(live.name) &&
            (entry.prevStateId == null || live.stateId !== entry.prevStateId)
          ) {
            if (entry.mutation) entry.mutationRecord?.confirmMutation(entry.mutation);
          } else if (live?.loaded && entry.prevStateId != null && live.stateId === entry.prevStateId) {
            if (entry.mutation) entry.mutationRecord?.rejectMutation(entry.mutation, 'ttl_reconciled_unchanged');
          }
        } else {
          let allMatched = entry.footprint.size > 0;
          for (const spec of entry.footprint.values()) {
            if (Object.keys(spec.expectedProps ?? {}).length > 0) {
              allMatched = false;
              break;
            }
            const cellLive = this.#readLiveBlockCell(spec.pos);
            if (
              !cellLive?.loaded ||
              cellLive.name == null ||
              !spec.expectedStates.includes(cellLive.name) ||
              (spec.allowedStateIds && (cellLive.stateId == null || !spec.allowedStateIds.has(cellLive.stateId)))
            ) {
              allMatched = false;
              break;
            }
          }
          if (allMatched && entry.mutation) {
            entry.mutationRecord?.confirmMutation(entry.mutation);
          }
        }
        this.#emitTrace('fence.expire', {
          level: 'warn',
          ok: false,
          reason: 'ttl_expired',
          detail: {
            key: entry.key,
            keys: entry.keys?.length ?? 1,
            kind: entry.external ? 'external' : entry.footprint ? 'place' : 'dig',
            ageMs: typeof entry.uncertainAt === 'number' && Number.isFinite(entry.uncertainAt) ? Math.max(0, now - entry.uncertainAt) : null,
          },
        });
        this.#release(entry, 'ttl_expired');
        released++;
      }
      const curDim = this.#safeBodyDimension();
      for (const [k, geo] of [...this.#geometryUncertain]) {
        if (geo.epoch !== this.body.epoch || (geo.dimension != null && curDim != null && geo.dimension !== curDim)) {
          this.#geometryUncertain.delete(k);
          continue;
        }
        if (geo.active && geo.entryRef && this.#writes.get(k) === geo.entryRef && !geo.entryRef.uncertain) {
          continue;
        }
        const ttl = geo.ttlMs ?? this.uncertainTtlMs;
        if (!Number.isFinite(ttl) || ttl < 0) continue;
        if (typeof geo.at === 'number' && Number.isFinite(geo.at) && now - geo.at >= ttl) {
          this.#geometryUncertain.delete(k);
        }
      }
    } finally {
      this.#pruning = false;
      this.#syncBlockListener();
      this.#syncPruneTimer();
    }
    return released;
  }

  clearChunk(chunkX: number, chunkZ: number) {
    if (!Number.isInteger(chunkX) || !Number.isInteger(chunkZ)) return 0;
    let cleared = 0;
    const matchedEntries = new Set<WriteFenceEntry>();
    for (const [k, entry] of this.#writes) {
      const parsed = parseCellKey(k);
      if (parsed && parsed.cx === chunkX && parsed.cz === chunkZ) {
        matchedEntries.add(entry);
      }
    }
    for (const entry of matchedEntries) {
      entry.revokedReason = 'chunk_unloaded';
      this.#release(entry);
      entry.revoke?.();
      cleared++;
    }
    for (const k of [...this.#geometryUncertain.keys()]) {
      const parsed = parseCellKey(k);
      if (parsed && parsed.cx === chunkX && parsed.cz === chunkZ) {
        this.#geometryUncertain.delete(k);
        cleared++;
      }
    }
    this.#syncBlockListener();
    return cleared;
  }

  cleanup(reason = 'cleanup') {
    for (const entry of new Set(this.#writes.values())) {
      entry.revokedReason = reason;
      this.#release(entry);
      entry.revoke?.();
    }
    for (const entry of [...this.#externalInvWrites]) {
      entry.revokedReason = reason;
      this.#release(entry);
    }
    this.#heldEntries.clear();
    this.#stopPruneTimer();
    this.#geometryUncertain.clear();
    this.#externalCleanupSeq++;
    this.#activeExternalCaptures.clear();
    this.#externalInvListening = false;
    this.#externalInvBaseline = null;
    this.#unclaimedInvTokens = [];
    this.#lastExternalSnapshotFn = null;
    this.#placements.clear();
    this.#debits.clear();
    this.#blockListening = false;
    this.#detachBotLifecycleListeners();
    this.body.off?.('serverBlock', this.#observeBlock);
    this.body.off?.('serverInventory', this.#observeInventory);
    this.body.off?.('inventoryReceipt', this.#onInventoryReceipt);
    this.body.off?.('serverInventory', this.#onServerInventory);
    this.body.off?.('serverEquipment', this.#onServerEquipment);
    this.uncertainCells.clear();
    this.uncertainDigs.clear();
    this.uncertainPlacements.clear();
  }

  /**
   * Attempts fast live-chunk reconciliation for a held uncertain fence BEFORE TTL expiry
   * so coalesced chunk/block updates clear stale fences without causing write_fence lockouts.
   */
  #tryLiveReconcileEntry(entry: WriteFenceEntry | null | undefined): boolean {
    if (this.#pruning || this.#reconciling) return false;
    if (!entry || !entry.uncertain || this.#writes.get(entry.key) !== entry || entry.epoch !== this.body.epoch) {
      return false;
    }
    this.#reconciling = true;
    try {
      if (entry.external) {
        const live = this.#readLiveBlockCell(entry.pos);
        if (live?.loaded && typeof entry.onLateBlock === 'function') {
          try {
            const res = entry.onLateBlock(
              {
                epoch: entry.epoch,
                pos: entry.pos,
                state: live.name,
                rawName: live.name,
                stateId: live.stateId,
                properties: live.properties ?? {},
                liveProbe: true,
              },
              () => this.peekExternalInvTokens({ sinceTokenId: entry.startTokenSeq ?? 0 }),
            );
            if (this.#consumeMatchedResult(res, entry)) return true;
          } catch { /* keep fence held if matcher throws */ }
        }
        return false;
      }
      if (!entry.footprint) {
        const live = this.#readLiveBlockCell(entry.pos);
        if (
          live?.loaded &&
          live.name != null &&
          brokenStates.has(live.name) &&
          (entry.prevStateId == null || live.stateId !== entry.prevStateId)
        ) {
          if (entry.mutation) entry.mutationRecord?.confirmMutation(entry.mutation);
          this.#release(entry, 'live_reconciled');
          return true;
        }
        return false;
      }
      if (entry.footprint.size === 0) return false;
      for (const spec of entry.footprint.values()) {
        const cellLive = this.#readLiveBlockCell(spec.pos);
        if (
          !cellLive?.loaded ||
          cellLive.name == null ||
          !spec.expectedStates.includes(cellLive.name) ||
          (spec.allowedStateIds && (cellLive.stateId == null || !spec.allowedStateIds.has(cellLive.stateId))) ||
          !Object.entries(spec.expectedProps ?? {}).every(([pk, pv]) => cellLive.properties?.[pk] === pv)
        ) {
          return false;
        }
      }
      return this.#completePlacement(entry, true);
    } finally {
      this.#reconciling = false;
    }
  }

  /**
   * Navigation passability uncertainty ONLY: cleared immediately on matching
   * block_change/multi_block_change even if write lock remains held during pickup.
   */
  isGeometryUncertain(cellOrKey: string | Vec3Like) {
    this.pruneExpired();
    const k = toCellKey(cellOrKey);
    const held = this.#writes.get(k);
    if (held?.uncertain) this.#tryLiveReconcileEntry(held);
    const geo = this.#geometryUncertain.get(k);
    if (!geo) return false;
    const curDim = this.#safeBodyDimension();
    if (geo.epoch !== this.body.epoch || (geo.dimension != null && curDim != null && geo.dimension !== curDim)) {
      this.#geometryUncertain.delete(k);
      this.#syncBlockListener();
      return false;
    }
    if (!geo.active && geo.matcher && !this.#pruning && !this.#reconciling) {
      this.#reconciling = true;
      let live: { loaded: boolean; stateId: number | null; name: string | null; properties: UnknownRecord } | null = null;
      try {
        live = this.#readLiveBlockCell(geo.pos);
      } finally {
        this.#reconciling = false;
      }
      if (
        live?.loaded &&
        geo.matcher({
          epoch: geo.epoch,
          dimension: geo.dimension,
          pos: geo.pos,
          state: live.name,
          rawName: live.name,
          stateId: live.stateId,
          properties: live.properties,
        })
      ) {
        this.#geometryUncertain.delete(k);
        this.#syncBlockListener();
        return false;
      }
    }
    return true;
  }

  /**
   * Exclusive write reservation & rollback tracking fence.
   */
  isWriteLocked(cellOrKey: string | Vec3Like) {
    this.pruneExpired();
    const k = toCellKey(cellOrKey);
    const held = this.#writes.get(k);
    if (held?.uncertain) this.#tryLiveReconcileEntry(held);
    return this.#writes.has(k) || this.uncertainCells.has(k);
  }

  hasActiveWriteFence(mutationRecord?: unknown) {
    this.pruneExpired();
    for (const entry of [...this.#writes.values()]) {
      if (entry.mutation && entry.mutationRecord === mutationRecord) {
        if (entry.uncertain && this.#tryLiveReconcileEntry(entry)) continue;
        if (this.#writes.has(entry.key)) return true;
      }
    }
    return false;
  }

  activeFencedCount() {
    this.pruneExpired();
    return this.#writes.size;
  }

  hasActiveGeometryFences(): boolean {
    return this.#geometryUncertain.size > 0;
  }

  hasActiveNavFences(): boolean {
    return this.#geometryUncertain.size > 0 || this.uncertainCells.size > 0;
  }

  /**
   * Backwards-compatible passability query.
   */
  isUncertain(cellOrKey: string | Vec3Like) {
    return this.isGeometryUncertain(cellOrKey);
  }

  /**
   * Immediately clears geometry uncertainty for `cellOrKey` upon confirmed block packet.
   */
  confirmGeometryCell(cellOrKey: string | Vec3Like, packet: BlockPacketLike | null = null) {
    const k = toCellKey(cellOrKey);
    if (packet) {
      if (packet.epoch != null && packet.epoch !== this.body.epoch) return false;
      const curDim = this.#safeBodyDimension();
      if (packet.dimension != null && curDim != null && packet.dimension !== curDim) return false;
    }
    const existed = this.#geometryUncertain.delete(k);
    this.#syncBlockListener();
    return existed;
  }

  /**
   * Marks a cell as geometry-uncertain (bounded by TTL unless tied to an active write).
   */
  markGeometryUncertain(
    cellOrKey: string | Vec3Like,
    opts: {
      pos?: Vec3Like | null;
      epoch?: number;
      dimension?: string | null;
      entryRef?: WriteFenceEntry | null;
      active?: boolean;
      at?: number | null;
      ttlMs?: number | null;
      matcher?: ((packet: BlockPacketLike) => boolean) | null;
    } = {},
  ) {
    const k = toCellKey(cellOrKey);
    const pos = typeof cellOrKey === 'object' ? cellOrKey : parseCellKey(k);
    this.#setGeometryEntry(k, { ...opts, pos: opts.pos ?? pos });
    return k;
  }

  #ensureExternalInvListeners() {
    if (this.#externalInvListening) return;
    this.#externalInvListening = true;
    this.body.on?.('serverInventory', this.#onServerInventory);
    this.body.on?.('inventoryReceipt', this.#onInventoryReceipt);
    this.body.on?.('serverEquipment', this.#onServerEquipment);
  }

  #hasActiveInventoryConsumers() {
    return (
      this.#activeExternalCaptures.size > 0 ||
      this.#externalInvWrites.size > 0 ||
      (this.#slotSnapshotProvider != null && this.#placements.size > 0)
    );
  }

  #maybeDetachExternalInvListeners() {
    if (this.#hasActiveInventoryConsumers()) return;
    if (this.#externalInvListening) {
      this.#externalInvListening = false;
      this.body.off?.('serverInventory', this.#onServerInventory);
      this.body.off?.('inventoryReceipt', this.#onInventoryReceipt);
      this.body.off?.('serverEquipment', this.#onServerEquipment);
    }
    if (this.#placements.size === 0) {
      this.#externalInvBaseline = null;
      this.#unclaimedInvTokens = [];
      this.#lastExternalSnapshotFn = null;
    }
  }

  beginExternalInventoryCapture(
    epoch: number,
    getSlotSnapshot: (() => Map<number, UnknownRecord>) | null | undefined,
    {
      writeSeq = null,
      onTokens = null,
    }: {
      writeSeq?: number | null;
      onTokens?: ((ev: UnknownRecord, eventKind: string | null) => void) | null;
    } = {},
  ): ExternalInvCaptureHandle {
    if (epoch !== this.body.epoch) {
      return { startTokenSeq: this.#externalTokenSeq, writeSeq: writeSeq ?? this.#writeSeq, ended: true, end() {} };
    }
    if (typeof getSlotSnapshot === 'function') {
      this.#lastExternalSnapshotFn = getSlotSnapshot;
    }
    this.#ensureExternalInvListeners();
    if (typeof getSlotSnapshot === 'function') {
      this.#collectExternalInvTokens(getSlotSnapshot);
    }
    const startTokenSeq = this.#externalTokenSeq;
    const assignedSeq = typeof writeSeq === 'number' && Number.isSafeInteger(writeSeq) ? writeSeq : ++this.#writeSeq;
    const cleanupSeq = this.#externalCleanupSeq;
    const capture: ExternalInvCaptureHandle = {
      startTokenSeq,
      writeSeq: assignedSeq,
      onTokens: typeof onTokens === 'function' ? onTokens : null,
      ended: false,
      end: () => {
        if (capture.ended) return;
        capture.ended = true;
        if (cleanupSeq !== this.#externalCleanupSeq) return;
        this.#activeExternalCaptures.delete(capture);
        this.#maybeDetachExternalInvListeners();
      },
    };
    this.#activeExternalCaptures.add(capture);
    return capture;
  }

  syncExternalInvTokens(epoch: number, getSlotSnapshot: (() => Map<number, UnknownRecord>) | null | undefined) {
    if (epoch !== this.body.epoch || typeof getSlotSnapshot !== 'function') return;
    this.#lastExternalSnapshotFn = getSlotSnapshot;
    this.#collectExternalInvTokens(getSlotSnapshot);
  }

  peekExternalInvTokens({ sinceTokenId = 0 }: { sinceTokenId?: number } = {}): InvTokenEntry[] {
    const byBucket = new Map<string, InvTokenEntry>();
    for (const tok of this.#unclaimedInvTokens) {
      if (tok.used || tok._tokenId <= sinceTokenId) continue;
      const dir = tok.countDelta < 0 ? 'loss' : tok.countDelta > 0 ? 'gain' : 'other';
      const bucketKey = `${tok.slot}:${dir}`;
      if (!byBucket.has(bucketKey)) {
        byBucket.set(bucketKey, tok);
      }
    }
    return [...byBucket.values()];
  }

  claimExternalInvTokens(tokens: InvTokenEntry[] | null | undefined) {
    if (!Array.isArray(tokens) || !tokens.length) return;
    const consumedIds = new Set<number>();
    for (const tok of tokens) {
      if (tok && typeof tok === 'object') {
        tok.used = true;
        if (tok._tokenId != null) consumedIds.add(tok._tokenId);
      }
    }
    this.#unclaimedInvTokens = this.#unclaimedInvTokens.filter(
      (t) => !t.used && !consumedIds.has(t._tokenId),
    );
  }

  unclaimExternalInvTokens(tokens: InvTokenEntry[] | null | undefined) {
    if (!Array.isArray(tokens) || !tokens.length) return;
    const existingIds = new Set(this.#unclaimedInvTokens.map((t) => t._tokenId));
    for (const tok of tokens) {
      if (tok && typeof tok === 'object') {
        tok.used = false;
        if (!existingIds.has(tok._tokenId)) {
          this.#unclaimedInvTokens.push(tok);
          existingIds.add(tok._tokenId);
        }
      }
    }
    this.#unclaimedInvTokens.sort((a, b) => a._tokenId - b._tokenId);
    const maxTokens = Math.max(64, this.maxFencedCells);
    if (this.#unclaimedInvTokens.length > maxTokens) {
      this.#unclaimedInvTokens = this.#unclaimedInvTokens.filter((t) => !t.used).slice(-maxTokens);
    }
  }

  reconcileExternalInventory(ev: UnknownRecord | null | undefined, getSlotSnapshot: (() => Map<number, UnknownRecord>) | null = null) {
    this.#reconcileAllInventory(ev, getSlotSnapshot, null);
  }

  #resolveSnapshotFn(getSlotSnapshot: (() => Map<number, UnknownRecord>) | null = null) {
    if (typeof getSlotSnapshot === 'function') return getSlotSnapshot;
    const snapshotEntry = [...this.#externalInvWrites].find(
      (entry) =>
        entry.uncertain &&
        this.#writes.get(entry.key) === entry &&
        entry.epoch === this.body.epoch &&
        typeof entry.getSlotSnapshot === 'function',
    );
    return snapshotEntry?.getSlotSnapshot ?? this.#slotSnapshotProvider ?? this.#lastExternalSnapshotFn;
  }

  #reconcileAllInventory(
    ev: UnknownRecord | null | undefined,
    getSlotSnapshot: (() => Map<number, UnknownRecord>) | null = null,
    eventKind: string | null = null,
  ) {
    if (ev?.epoch != null && ev.epoch !== this.body.epoch) return;
    const curDim = this.#safeBodyDimension();
    if (ev?.dimension != null && curDim != null && ev.dimension !== curDim) return;
    if (
      eventKind === 'serverInventory' &&
      ev?.seq !== undefined &&
      typeof this.body.authoritativeInventorySeq === 'function' &&
      ev.seq !== this.body.authoritativeInventorySeq()
    ) {
      return;
    }
    const snapshotFn = this.#resolveSnapshotFn(getSlotSnapshot);
    if (typeof snapshotFn === 'function') {
      this.#lastExternalSnapshotFn = snapshotFn;
      this.#collectExternalInvTokens(snapshotFn, ev, eventKind);
    }

    type InvConsumer =
      | { writeSeq: number; kind: 'capture'; target: ExternalInvCaptureHandle }
      | { writeSeq: number; kind: 'external'; target: WriteFenceEntry }
      | { writeSeq: number; kind: 'placement'; target: WriteFenceEntry };

    const consumers: InvConsumer[] = [];
    for (const cap of this.#activeExternalCaptures) {
      if (!cap.ended && typeof cap.onTokens === 'function') {
        consumers.push({ writeSeq: cap.writeSeq, kind: 'capture', target: cap });
      }
    }
    for (const entry of this.#externalInvWrites) {
      if (
        entry.uncertain &&
        this.#writes.get(entry.key) === entry &&
        entry.epoch === this.body.epoch &&
        typeof entry.onLateInventory === 'function'
      ) {
        consumers.push({ writeSeq: entry.writeSeq, kind: 'external', target: entry });
      }
    }
    for (const entry of this.#placements) {
      if (entry.sent && entry.epoch === this.body.epoch) {
        consumers.push({ writeSeq: entry.writeSeq, kind: 'placement', target: entry });
      }
    }
    consumers.sort((a, b) => a.writeSeq - b.writeSeq);

    for (const consumer of consumers) {
      if (consumer.kind === 'capture') {
        if (!consumer.target.ended && consumer.target.onTokens) {
          try { consumer.target.onTokens(ev ?? {}, eventKind); } catch { /* keep active capture resilient */ }
        }
      } else if (consumer.kind === 'external') {
        const target = consumer.target;
        if (this.#writes.get(target.key) !== target || target.epoch !== this.body.epoch) continue;
        if (ev?.epoch != null && ev.epoch !== target.epoch) continue;
        if (!target.onLateInventory) continue;
        try {
          const res = target.onLateInventory(ev ?? {}, () =>
            this.peekExternalInvTokens({ sinceTokenId: target.startTokenSeq ?? 0 }),
          );
          this.#consumeMatchedResult(res, target);
        } catch { /* keep fence held if matcher fails */ }
      } else {
        if (this.#writes.get(consumer.target.key) === consumer.target) {
          this.#completePlacement(consumer.target);
        }
      }
    }
  }

  /**
   * Reserves non-overlapping write cells on the shared write fence for ActionTxn
   * so external use/portal/fluid writes and block placements never collide.
   */
  reserveExternalWrite({
    epoch,
    pos,
    keys,
    onLateBlock = null,
    onLateInventory = null,
    onLateRollback = null,
    uncertainTtlMs = undefined,
    getSlotSnapshot = null,
    startTokenSeq = 0,
    mutationRecord,
  }: ReserveExternalWriteOptions): WriteFenceEntry {
    if (this.body.epoch !== epoch) {
      throw notSent(new ContractError(E.EPOCH_STALE, 'Write lease epoch changed before dispatch.'));
    }
    if (!Array.isArray(keys) || keys.length === 0) {
      throw notSent(new ContractError(E.BAD_ARGUMENT, 'External write fence reservation requires at least one cell key.'));
    }
    const anchor = pos ?? { x: 0, y: 0, z: 0 };
    const handle: WriteFenceEntry = {
      external: true,
      epoch,
      pos: { ...anchor },
      key: keys[0],
      keys: [...keys],
      sent: true,
      uncertain: false,
      uncertainAt: null,
      ...(uncertainTtlMs != null && { uncertainTtlMs }),
      writeSeq: ++this.#writeSeq,
      onLateBlock,
      onLateInventory,
      onLateRollback,
      getSlotSnapshot,
      startTokenSeq,
      mutationRecord,
      confirmedGeoKeys: new Set(),
      rolledBackGeoKeys: new Set(),
    };
    this.#reserve(handle);
    return handle;
  }

  beginExternalGeometry(handle: WriteFenceEntry | null | undefined) {
    if (!handle || !handle.external || this.#writes.get(handle.key) !== handle || handle.epoch !== this.body.epoch) {
      return false;
    }
    for (const k of handle.keys) {
      if (!handle.confirmedGeoKeys?.has(k)) {
        this.#setGeometryEntry(k, { entryRef: handle, active: true, epoch: handle.epoch });
      }
    }
    return true;
  }

  holdExternalWrite(handle: WriteFenceEntry | null | undefined) {
    if (!handle || !handle.external || this.#writes.get(handle.key) !== handle || handle.epoch !== this.body.epoch) {
      return false;
    }
    handle.uncertain = true;
    handle.uncertainAt = this.#clock();
    this.#heldEntries.add(handle);
    this.#syncPruneTimer();
    const ttl = handle.uncertainTtlMs ?? this.uncertainTtlMs;
    for (const key of handle.keys) {
      this.uncertainCells.add(key);
      if (handle.rolledBackGeoKeys?.has(key) || !handle.confirmedGeoKeys?.has(key)) {
        this.#setGeometryEntry(key, {
          entryRef: handle,
          active: false,
          at: handle.uncertainAt,
          ttlMs: ttl,
          epoch: handle.epoch,
        });
      }
    }
    if (typeof handle.onLateInventory === 'function' && !this.#externalInvWrites.has(handle)) {
      this.#externalInvWrites.add(handle);
      this.#ensureExternalInvListeners();
      if (typeof handle.getSlotSnapshot === 'function') {
        this.#lastExternalSnapshotFn = handle.getSlotSnapshot;
        if (this.#externalInvBaseline === null) {
          this.#externalInvBaseline = handle.getSlotSnapshot();
        }
      }
    }
    this.#emitTrace('fence.hold', {
      level: 'warn',
      ok: false,
      reason: 'external_unconfirmed',
      detail: { key: handle.key, keys: handle.keys?.length ?? 1, kind: 'external' },
    });
    return true;
  }

  releaseExternalWrite(handle: WriteFenceEntry | null | undefined) {
    if (!handle || !handle.external) return;
    this.#release(handle, 'released');
  }

  #reserve(entry: WriteFenceEntry) {
    this.pruneExpired();
    const { body } = this;
    const busy = (message: string) => notSent(new ContractError(E.BODY_BUSY, message, {
      details: { pos: entry.pos, reason: 'write_fence' },
    }));
    for (const key of entry.keys) {
      const existing = this.#writes.get(key);
      if (existing?.uncertain) this.#tryLiveReconcileEntry(existing);
      if (this.uncertainCells.has(key)) {
        const err = uncertain(entry.footprint?.get(key)?.pos ?? entry.pos, 'Unreconciled write in this footprint.');
        const details = asRecord(err.details);
        if (details) details.reason = 'write_fence';
        throw notSent(err);
      }
      if (this.#writes.has(key)) throw busy('Another write owns a cell in this footprint.');
    }
    if (this.#writes.size + entry.keys.length > this.maxFencedCells) throw busy('Write fence is full.');
    for (const key of entry.keys) this.#writes.set(key, entry);
    this.#ensureBlockListener();
    if (entry.footprint) {
      entry.writeSeq ||= ++this.#writeSeq;
      if (this.#slotSnapshotProvider) {
        this.#ensureExternalInvListeners();
        if (entry.before !== undefined) {
          this.#collectExternalInvTokens(this.#slotSnapshotProvider);
        }
      } else {
        if (!this.#placements.size) body.on?.('serverInventory', this.#observeInventory);
        if (entry.before !== undefined && entry.expectedItem != null && !this.#debits.has(entry.expectedItem)) {
          this.#debits.set(entry.expectedItem, entry.before);
        }
      }
      entry.startTokenSeq ??= this.#externalTokenSeq;
      this.#placements.add(entry);
    }
  }

  #release(entry: WriteFenceEntry, releaseReason?: string) {
    this.#heldEntries.delete(entry);
    if (this.#heldEntries.size === 0) this.#stopPruneTimer();
    if (entry.external) {
      entry.onLateBlock = null;
      entry.onLateInventory = null;
      entry.onLateRollback = null;
      entry.getSlotSnapshot = null;
    }
    if (this.#externalInvWrites.delete(entry)) {
      this.#maybeDetachExternalInvListeners();
    }
    if (this.#writes.get(entry.key) !== entry) return;
    const wasUncertain = Boolean(entry.uncertain);
    for (const key of entry.keys) {
      this.#writes.delete(key);
      if (entry.uncertain) this.uncertainCells.delete(key);
      const geo = this.#geometryUncertain.get(key);
      if (geo && geo.entryRef === entry) {
        this.#geometryUncertain.delete(key);
      }
    }
    this.#syncBlockListener();
    if (wasUncertain && releaseReason !== 'ttl_expired') {
      const reason = entry.revokedReason ?? releaseReason ?? 'reconciled';
      this.#emitTrace('fence.release', {
        level: entry.revokedReason ? 'warn' : 'info',
        ok: !entry.revokedReason,
        reason,
        detail: {
          key: entry.key,
          keys: entry.keys?.length ?? 1,
          kind: entry.external ? 'external' : entry.footprint ? 'place' : 'dig',
        },
      });
    }
    if (entry.external) return;
    if (entry.footprint) {
      this.#placements.delete(entry);
      this.uncertainPlacements.delete(entry.key);
      if (entry.expectedItem != null && ![...this.#placements].some(p => p.expectedItem === entry.expectedItem && p.before !== undefined)) {
        this.#debits.delete(entry.expectedItem);
      }
      if (!this.#placements.size) this.body.off?.('serverInventory', this.#observeInventory);
      this.#maybeDetachExternalInvListeners();
    } else {
      this.uncertainDigs.delete(entry.key);
    }
  }

  #hold(entry: WriteFenceEntry, error: unknown) {
    if (this.#writes.get(entry.key) !== entry) return;
    const errRec = asRecord(error);
    const errCodeStr = asString(errRec?.code);
    const errMsgStr = asString(errRec?.message);
    entry.uncertain = true;
    entry.uncertainAt = this.#clock();
    this.#heldEntries.add(entry);
    this.#syncPruneTimer();
    this.#emitTrace('fence.hold', {
      level: 'warn',
      ok: false,
      reason: errCodeStr ?? 'unconfirmed',
      detail: {
        key: entry.key,
        keys: entry.keys?.length ?? 1,
        kind: entry.footprint ? 'place' : 'dig',
        message: errMsgStr ? errMsgStr.slice(0, 120) : null,
      },
    });
    entry.revoke = null;
    for (const key of entry.keys) this.uncertainCells.add(key);
    const ttl = entry.uncertainTtlMs ?? this.uncertainTtlMs;
    if (!entry.footprint) {
      entry.changed = null;
      entry.receipt = null;
      this.uncertainDigs.add(entry.key);
      for (const k of entry.keys) {
        this.#setGeometryEntry(k, { entryRef: entry, active: false, at: entry.uncertainAt, ttlMs: ttl, epoch: entry.epoch });
      }
    } else {
      entry.finish = null;
      for (const k of entry.keys) {
        if (!entry.matched?.has(k)) {
          this.#setGeometryEntry(k, {
            pos: entry.footprint.get(k)?.pos ?? entry.pos,
            entryRef: entry,
            active: false,
            at: entry.uncertainAt,
            ttlMs: ttl,
            epoch: entry.epoch,
          });
        }
      }
      if (!(this.maxUncertainPlacements > 0)) return;
      if (this.uncertainPlacements.size >= this.maxUncertainPlacements) {
        const oldest = this.uncertainPlacements.keys().next().value;
        if (oldest !== undefined) this.uncertainPlacements.delete(oldest);
      }
      const anchorCell = entry.footprint.get(entry.key);
      if (anchorCell) {
        const { pos, expectedStates, expectedProps } = anchorCell;
        this.uncertainPlacements.set(entry.key, {
          epoch: entry.epoch,
          pos,
          expectedStates,
          expectedProps,
          footprint: [...entry.footprint.values()].map(c => c.pos),
          reason: errMsgStr ?? errorMessage(error),
        });
      }
    }
  }

  #tokenMatchesPlacement(entry: WriteFenceEntry, tok: InvTokenEntry): boolean {
    if (!tok || tok.used) return false;
    if (tok._tokenId <= (entry.startTokenSeq ?? 0)) return false;
    if (tok.countDelta !== -1) return false;
    if (tok.transformed && tok.after !== null) return false;
    if (itemIdentity(tok.before) !== entry.expectedItem) return false;
    if (!inScope(entry, tok)) return false;
    const effectiveSeq = tok.source === 'inventoryReceipt' && tok.invSeq !== undefined
      ? tok.invSeq
      : tok.packetSeq;
    if (effectiveSeq !== undefined && entry.startSeq !== undefined && effectiveSeq <= entry.startSeq) return false;
    if (entry.receiptScope && !Number.isSafeInteger(effectiveSeq)) return false;
    if (tok.synthetic && tok.before?.count !== entry.before) {
      const coalescedPostSeq =
        effectiveSeq !== undefined &&
        entry.startSeq !== undefined &&
        effectiveSeq > entry.startSeq &&
        typeof tok.before?.count === 'number' &&
        typeof entry.before === 'number';
      if (!coalescedPostSeq) return false;
    }
    return true;
  }

  #completePlacement(entry: WriteFenceEntry, observedFootprint = false): boolean {
    if (entry.epoch !== this.body.epoch || (!observedFootprint && (entry.matched?.size ?? 0) !== (entry.footprint?.size ?? 0))) {
      return false;
    }
    if (entry.before !== undefined) {
      const proof = this.#unclaimedInvTokens.find((tok) => this.#tokenMatchesPlacement(entry, tok));
      if (!proof) return false;
      this.claimExternalInvTokens([proof]); // Claim exclusively from the shared pool so no other write can double-count it.
    }
    if (entry.mutation) entry.mutationRecord?.confirmMutation(entry.mutation);
    if (entry.uncertain) this.#release(entry, 'late_confirmed'); // Never revise the original rejected result.
    else entry.finish?.();
    return true;
  }

  #collectExternalInvTokens(
    snapshotFn: () => Map<number, UnknownRecord>,
    ev: UnknownRecord | null | undefined = null,
    eventKind: string | null = null,
  ) {
    const current = snapshotFn();
    if (this.#externalInvBaseline === null) {
      this.#externalInvBaseline = current;
      return;
    }
    const stepDiffs = diffSlotSnapshots(this.#externalInvBaseline, current) as SlotDiffLike[];
    this.#externalInvBaseline = current;
    if (stepDiffs.length === 0) return;

    const epoch = typeof ev?.epoch === 'number' ? ev.epoch : this.body.epoch;
    const dimensionField = ev?.dimension !== undefined ? { dimension: asString(ev.dimension) } : {};
    const hasPacketSeq = typeof ev?.seq === 'number' && Number.isSafeInteger(ev.seq);
    const packetSeq = hasPacketSeq ? (ev?.seq as number) : undefined;
    const invSeq = typeof this.body.authoritativeInventorySeq === 'function'
      ? this.body.authoritativeInventorySeq()
      : packetSeq;

    for (const d of stepDiffs) {
      if (isPureLossDiff(d)) {
        const steps = Math.abs(d.countDelta);
        const startCount = d.before.count ?? 0;
        for (let i = 0; i < steps; i++) {
          const isLastEmpty = d.after === null && i === steps - 1;
          const beforeCount = startCount - i;
          const afterCount = beforeCount - 1;
          this.#unclaimedInvTokens.push({
            ...d,
            before: { ...structuredClone(d.before), count: beforeCount },
            after: isLastEmpty ? null : { ...structuredClone(d.after ?? d.before), count: afterCount },
            countDelta: -1,
            transformed: isLastEmpty,
            epoch,
            ...dimensionField,
            source: eventKind,
            invSeq,
            packetSeq,
            hasPacketSeq,
            _tokenId: ++this.#externalTokenSeq,
            used: false,
          });
        }
        continue;
      }

      if (isPureGainDiff(d)) {
        // Keep prior -1 debit tokens intact so simultaneous item pickups never erase placement evidence.
        this.#unclaimedInvTokens.push({
          ...d,
          before: d.before ? structuredClone(d.before) : null,
          after: structuredClone(d.after),
          countDelta: d.countDelta,
          transformed: d.before === null,
          epoch,
          ...dimensionField,
          source: eventKind,
          invSeq,
          packetSeq,
          hasPacketSeq,
          _tokenId: ++this.#externalTokenSeq,
          used: false,
        });
        continue;
      }

      let cancelledInverse = false;
      for (let i = this.#unclaimedInvTokens.length - 1; i >= 0; i--) {
        const tok = this.#unclaimedInvTokens[i];
        if (tok.used || tok.slot !== d.slot) continue;
        if (sameEntryIgnoringSeq(tok.after, d.before) && sameEntryIgnoringSeq(tok.before, d.after)) {
          this.#unclaimedInvTokens.splice(i, 1);
          cancelledInverse = true;
          break;
        }
      }
      if (cancelledInverse) continue;

      this.#unclaimedInvTokens.push({
        ...d,
        epoch,
        ...dimensionField,
        source: eventKind,
        invSeq,
        packetSeq,
        hasPacketSeq,
        _tokenId: ++this.#externalTokenSeq,
        used: false,
      });
    }
    const maxTokens = Math.max(64, this.maxFencedCells);
    if (this.#unclaimedInvTokens.length > maxTokens) {
      this.#unclaimedInvTokens = this.#unclaimedInvTokens.filter((t) => !t.used).slice(-maxTokens);
    }
  }

  #consumeMatchedResult(res: boolean | LateMatchResult | null | undefined, entry: WriteFenceEntry): boolean {
    if (res !== true && (typeof res !== 'object' || res?.matched !== true)) return false;
    if (res !== true && res.consumedTokens) this.claimExternalInvTokens(res.consumedTokens);
    if (entry.mutation) entry.mutationRecord?.confirmMutation(entry.mutation);
    this.#release(entry, 'late_confirmed');
    return true;
  }

  #observeBlock = (rawPacket: unknown) => {
    const packet = asRecord(rawPacket) as BlockPacketLike | null;
    if (!packet?.pos || packet.epoch !== this.body.epoch) return;
    const key = cellKey(packet.pos);
    const entry = this.#writes.get(key);
    if (!entry) {
      const geo = this.#geometryUncertain.get(key);
      if (
        geo &&
        geo.epoch === this.body.epoch &&
        (geo.dimension == null || packet.dimension == null || packet.dimension === geo.dimension) &&
        (!geo.matcher || geo.matcher(packet))
      ) {
        this.#geometryUncertain.delete(key);
        this.#syncBlockListener();
      }
      return;
    }
    if (!entry.sent || !inScope(entry, packet)) return;
    if (entry.external) {
      if (entry.uncertain && typeof entry.onLateRollback === 'function') {
        try {
          if (entry.onLateRollback(packet) === true) {
            if (entry.mutation) entry.mutationRecord?.rejectMutation(entry.mutation, 'rejected_by_server');
            this.#release(entry, 'rejected_by_server');
            return;
          }
        } catch { /* ignore rollback matcher errors */ }
      }
      if (entry.uncertain && typeof entry.onLateBlock === 'function') {
        try {
          const res = entry.onLateBlock(packet, () =>
            this.peekExternalInvTokens({ sinceTokenId: entry.startTokenSeq ?? 0 }),
          );
          this.#consumeMatchedResult(res, entry);
        } catch { /* keep fence held if matcher fails */ }
      }
      return;
    }
    if (!entry.footprint) {
      if (entry.uncertain) {
        if (brokenBy(packet, entry.prevStateId)) {
          if (entry.mutation) entry.mutationRecord?.confirmMutation(entry.mutation);
          this.#release(entry, 'late_confirmed');
        }
      } else {
        entry.receipt = packet;
        entry.changed?.resolve();
        if (brokenBy(packet, entry.prevStateId)) {
          this.#geometryUncertain.delete(key);
          this.#syncBlockListener();
        } else {
          this.#setGeometryEntry(key, {
            pos: entry.pos,
            entryRef: entry,
            active: true,
            epoch: entry.epoch,
          });
        }
      }
      return;
    }
    if (matchesState(packet, entry.footprint.get(key))) {
      entry.matched?.add(key);
      this.#geometryUncertain.delete(key);
      this.#syncBlockListener();
      this.#completePlacement(entry);
    } else {
      entry.matched?.delete(key); // A rollback invalidates the earlier witness for this cell.
      this.#setGeometryEntry(key, {
        pos: entry.footprint.get(key)?.pos ?? entry.pos,
        entryRef: entry,
        active: !entry.uncertain,
        at: entry.uncertainAt ?? this.#clock(),
        ttlMs: entry.uncertainTtlMs ?? this.uncertainTtlMs,
        epoch: entry.epoch,
      });
      if (!entry.uncertain) entry.finish?.(uncertain(packet.pos, 'Server did not confirm the expected block.'));
    }
  };

  // Fallback ONLY when !this.#slotSnapshotProvider (bare mock unit tests without slot snapshots).
  #observeInventory = (rawPacket: unknown) => {
    const packet = asRecord(rawPacket) as BlockPacketLike | null;
    const { body } = this;
    if (!packet || packet.epoch !== body.epoch || this.#slotSnapshotProvider) return;
    const eligible = new Map<string, WriteFenceEntry[]>();
    for (const entry of this.#placements) {
      if (!entry.sent || entry.before === undefined || entry.expectedItem == null || !inScope(entry, packet) ||
          (packet.seq !== undefined && ((entry.startSeq !== undefined && packet.seq <= entry.startSeq) || packet.seq !== body.authoritativeInventorySeq()))) {
        continue;
      }
      // Certify the ledger version at receipt, not at the later block packet.
      if (entry.receiptScope && !Number.isSafeInteger(packet.seq)) continue;
      const group = eligible.get(entry.expectedItem);
      if (group) group.push(entry);
      else eligible.set(entry.expectedItem, [entry]);
    }
    if (eligible.size === 0) return;

    for (const [item, group] of eligible) {
      const before = this.#debits.get(item);
      const count = body.authoritativeCount(item);
      this.#debits.set(item, count);
      if (before !== undefined && count < before) {
        const packetSeq = typeof packet.seq === 'number' && Number.isSafeInteger(packet.seq) ? packet.seq : undefined;
        const steps = before - count;
        for (let i = 0; i < steps; i++) {
          const beforeCount = before - i;
          const afterCount = beforeCount - 1;
          this.#unclaimedInvTokens.push({
            slot: null,
            item,
            before: { name: item, count: beforeCount },
            after: afterCount > 0 ? { name: item, count: afterCount } : null,
            countDelta: -1,
            damageDelta: null,
            transformed: afterCount === 0,
            epoch: packet.epoch,
            ...(packet.dimension !== undefined ? { dimension: packet.dimension } : {}),
            source: 'serverInventory',
            invSeq: packetSeq,
            packetSeq,
            hasPacketSeq: packetSeq !== undefined,
            synthetic: true,
            _tokenId: ++this.#externalTokenSeq,
            used: false,
          });
        }
      }
      group.sort((a, b) => a.writeSeq - b.writeSeq);
      for (const entry of group) this.#completePlacement(entry);
    }
  };

  #onServerInventory = (ev: unknown) => {
    this.#reconcileAllInventory(asRecord(ev), null, 'serverInventory');
  };

  #onInventoryReceipt = (ev: unknown) => {
    this.#reconcileAllInventory(asRecord(ev), null, 'inventoryReceipt');
  };

  #onServerEquipment = (ev: unknown) => {
    this.#reconcileAllInventory(asRecord(ev), null, 'serverEquipment');
  };

  async verifyDig(
    { epoch, pos, prevStateId, signal, beforeSend, receiptScope, mutationRecord }: VerifyDigOptions,
    send: (input: unknown) => unknown,
    afterBreak?: () => unknown,
  ) {
    const body = this.body;
    const key = cellKey(pos);
    try { guardBeforeWrite(body, epoch, signal); } catch (err) { throw notSent(err); }
    const dimension = body.dimension?.();
    const stillScoped = () => dimension == null || body.dimension?.() === dimension;
    const scope = (packet: BlockPacketLike) =>
      stillScoped() && (dimension == null || packet.dimension == null || packet.dimension === dimension) &&
      (!receiptScope || receiptScope(packet));
    const EXPIRED_SENTINEL = Symbol('dig_expired');
    const changed = Promise.withResolvers<void>();
    const expired = Promise.withResolvers<symbol>();
    const onExpired = () => expired.resolve(EXPIRED_SENTINEL);
    const entry: WriteFenceEntry = {
      epoch,
      pos,
      key,
      keys: [key],
      prevStateId,
      changed,
      receiptScope: scope,
      revoke: onExpired,
      sent: false,
      receipt: null,
      mutationRecord,
      writeSeq: ++this.#writeSeq,
    };
    const checkLease = () => {
      if (entry.revokedReason || body.epoch !== epoch || !stillScoped() || (signal?.aborted && !entry.receipt)) {
        throw uncertain(pos, entry.revokedReason ? `Dig lease revoked (${entry.revokedReason}).` : 'Dig lease expired.');
      }
    };
    this.#reserve(entry);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let broken = false;
    const checkBreak = () => {
      checkLease();
      if (!entry.receipt) throw uncertain(pos, 'Dig confirmation timed out.');
      if (!brokenBy(entry.receipt, prevStateId)) {
        throw uncertain(pos, 'Server did not confirm the block was broken.');
      }
    };
    signal?.addEventListener('abort', onExpired, { once: true });
    try {
      let input: unknown;
      try {
        input = beforeSend?.();
        guardBeforeWrite(body, epoch, signal);
        if (!stillScoped()) throw new ContractError(E.EPOCH_STALE, 'Dig world changed before dispatch.');
      } catch (err) { throw notSent(err); }
      try {
        entry.sent = true;
        this.#setGeometryEntry(key, { pos, entryRef: entry, active: true, epoch, dimension });
        entry.mutation = mutationRecord?.beginMutation({ kind: 'block', cellKey: key });
        const sendPromise = Promise.resolve(send(input));
        sendPromise.catch(() => {});
        const raceResult = await Promise.race([sendPromise, expired.promise]);
        if (raceResult === false) {
          throw notSent(new ContractError(E.INTERRUPTED, 'Dig input was declined.'));
        }
        if (raceResult === EXPIRED_SENTINEL && signal?.aborted) {
          let abortGraceTimer: ReturnType<typeof setTimeout> | undefined;
          try {
            const settled = await Promise.race([
              sendPromise,
              new Promise<symbol>((resolve) => {
                abortGraceTimer = setTimeout(() => resolve(EXPIRED_SENTINEL), 20);
              }),
            ]);
            if (settled === false) {
              throw notSent(new ContractError(E.INTERRUPTED, 'Dig input was declined.'));
            }
          } finally {
            clearTimeout(abortGraceTimer);
          }
        }
      } catch (err: unknown) {
        const errRec = asRecord(err);
        const errDetails = asRecord(errRec?.details);
        const cleanPreCommit = Boolean(
          errDetails?.dispatch === 'notSent' ||
          (errDetails?.effects === FX.CONFIRMED &&
            (errDetails?.reason === 'aborted_clean' || errDetails?.rejected === true)),
        );
        if (cleanPreCommit && (!entry.receipt || !brokenBy(entry.receipt, prevStateId))) {
          if (entry.mutation) mutationRecord?.rejectMutation(entry.mutation, asString(errDetails?.reason) ?? 'not_sent');
          entry.sent = false;
          this.#geometryUncertain.delete(key);
          this.#syncBlockListener();
          throw err;
        }
        if (!entry.receipt || !brokenBy(entry.receipt, prevStateId)) {
          throw uncertain(pos, asString(errRec?.message) || 'Dig interrupted.');
        }
      }
      checkLease();
      // Slow mining is not packet latency: the receipt deadline starts after the swing.
      if (!entry.receipt) {
        await Promise.race([
          changed.promise,
          expired.promise,
          new Promise<void>(resolve => { timer = setTimeout(resolve, this.digConfirmTimeoutMs); }),
        ]);
      }
      checkBreak();
      broken = true;
      // Keep observing this cell through pickup; a rollback before returning wins.
      if (afterBreak) {
        try { await Promise.race([afterBreak(), expired.promise]); }
        finally { broken = false; checkBreak(); broken = true; }
      }
    } catch (err: unknown) {
      const errRec = asRecord(err);
      if (entry.sent && !broken && errRec?.code === E.UNCONFIRMED_EFFECT && epoch === body.epoch && !entry.revokedReason && stillScoped()) {
        this.#hold(entry, err);
      }
      throw err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onExpired);
      if (broken && entry.mutation) mutationRecord?.confirmMutation(entry.mutation);
      if (!entry.uncertain) this.#release(entry);
    }
  }

  place(
    {
      epoch,
      pos,
      expectedState,
      expectedStates = [expectedState],
      expectedProps = {},
      expectedItem = expectedState,
      before,
      startSeq = this.body.authoritativeInventorySeq(),
      signal,
      softYieldSignal,
      beforeSend,
      observedExisting,
      receiptScope,
      footprint,
      mutationRecord,
    }: VerifyPlaceOptions,
    send: (input: unknown) => unknown,
  ): Promise<PlacementResult> {
    const body = this.body;
    const key = cellKey(pos);
    const entry: WriteFenceEntry = {
      epoch,
      pos,
      key,
      keys: [],
      expectedItem,
      before,
      startSeq,
      receiptScope,
      matched: new Set(),
      sent: false,
      mutationRecord,
      writeSeq: 0,
    };
    try {
      guardBeforeWrite(body, epoch, signal);
      entry.footprint = placementCells(pos, expectedStates, expectedProps, footprint);
      entry.keys = [...entry.footprint.keys()];
      this.pruneExpired();
      // This opt-in accepts current inbound observations, not blockAt results.
      // Reconcile the entire prior fence before treating existing blocks as usable.
      if (observedExisting) {
        const list = Array.isArray(observedExisting) ? observedExisting : [observedExisting];
        const observations = new Map<string, BlockPacketLike>(
          list.filter((p): p is BlockPacketLike & { pos: Vec3Like } => Boolean(p?.pos) && inScope(entry, p))
            .map(p => [cellKey(p.pos), p]),
        );
        const fits = (write: WriteFenceEntry, k: string): boolean => {
          const packet = observations.get(k);
          return Boolean(packet && inScope(write, packet) && matchesState(packet, write.footprint?.get(k)));
        };
        if (entry.keys.every((k) => fits(entry, k))) {
          for (const pending of new Set(entry.keys.map((k) => this.#writes.get(k)))) {
            if (!pending?.uncertain || !pending.footprint || !pending.keys.every((k) => fits(pending, k))) continue;
            this.#completePlacement(pending, true);
          }
          if (entry.keys.every((k) => !this.#writes.has(k) && !this.uncertainCells.has(k))) {
            return Promise.resolve({ pos, block: expectedState, confirmed: false, alreadySatisfied: true, effects: FX.CONFIRMED });
          }
        }
      }
      // The legacy single-cell observer may omit an inventory baseline; an
      // explicit footprint must always witness one material debit.
      if (footprint !== undefined || receiptScope) {
        const count = body.authoritativeCount(expectedItem);
        entry.before = before ?? count;
        if (typeof expectedItem !== 'string' || !Number.isSafeInteger(entry.before) || entry.before < 1 || entry.before !== count) {
          throw new ContractError(E.BAD_ARGUMENT, 'No authoritative placement material baseline.');
        }
      }
      this.#reserve(entry);
    } catch (err) {
      return Promise.reject(notSent(err));
    }
    return new Promise<PlacementResult>((resolve, reject) => {
      let settled = false;
      const finish = entry.finish = (error?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', expired);
        if (error && entry.sent && epoch === body.epoch && !entry.revokedReason) this.#hold(entry, error);
        else this.#release(entry);
        if (error) reject(error);
        else resolve({ pos, block: expectedState, confirmed: true, effects: FX.CONFIRMED });
      };
      const expired = entry.revoke = () => {
        if (entry.sent) {
          finish(uncertain(pos, entry.revokedReason ? `Placement revoked (${entry.revokedReason}).` : 'Connection changed or placement interrupted.'));
        } else {
          finish(notSent(new ContractError(body.epoch !== epoch ? E.EPOCH_STALE : E.INTERRUPTED, 'Placement revoked before dispatch.')));
        }
      };
      const timer = setTimeout(() => finish(uncertain(pos, 'Server confirmation timed out.')), this.timeoutMs);
      signal?.addEventListener('abort', expired, { once: true });
      let input: unknown;
      try {
        input = beforeSend?.();
        guardBeforeWrite(body, epoch, signal);
        if (softYieldSignal?.aborted) {
          const raw = softYieldSignal.reason;
          if (raw instanceof ContractError) throw raw;
          const rawRec = asRecord(raw);
          const reasonStr = typeof raw === 'string'
            ? raw
            : (asString(rawRec?.reason) ?? 'yielded_to_owner');
          const msg = typeof raw === 'string'
            ? raw
            : (asString(rawRec?.message) ?? 'Placement yielded to owner before dispatch.');
          throw new ContractError(E.INTERRUPTED, msg, {
            details: {
              ...(rawRec && !(raw instanceof Error) ? rawRec : {}),
              reason: reasonStr,
              dispatch: 'notSent',
              wholeCallNotSent: true,
              effects: FX.CONFIRMED,
            },
          });
        }
        if (this.#slotSnapshotProvider && entry.before !== undefined) {
          this.#collectExternalInvTokens(this.#slotSnapshotProvider);
          entry.startTokenSeq = this.#externalTokenSeq;
        }
      } catch (err) { finish(notSent(err)); return; }
      if (settled) return;
      const failSend = (err: unknown) => {
        if (settled) return;
        const errRec = asRecord(err);
        const errDetails = asRecord(errRec?.details);
        if (errDetails?.dispatch === 'notSent') {
          if (entry.mutation) mutationRecord?.rejectMutation(entry.mutation, asString(errDetails.reason) ?? 'not_sent');
          entry.sent = false;
          finish(err);
        } else {
          finish(uncertain(pos, asString(errRec?.message) || 'Placement interrupted.'));
        }
      };
      try {
        entry.sent = true;
        for (const k of entry.keys) {
          this.#setGeometryEntry(k, {
            pos: entry.footprint?.get(k)?.pos ?? pos,
            entryRef: entry,
            active: true,
            epoch,
          });
        }
        entry.mutation = mutationRecord?.beginMutation({ kind: 'block', cellKey: key });
        Promise.resolve(send(input)).then(sent => {
          if (sent === false) failSend(notSent(new ContractError(E.INTERRUPTED, 'Placement input was declined.')));
        }, failSend);
      } catch (err) { failSend(err); }
    });
  }
}
