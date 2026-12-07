import { Vec3 } from 'vec3';
import { setTimeout as delay } from 'node:timers/promises';
import { BROKEN_REPLACEMENT_BLOCKS, ContractError, EFFECT_CERTAINTY as FX } from '../../contracts/index.js';
import { ActionTxnManager, type ActionTxnBodyLike, type ActionTxnObserved, type MutationRecord } from '../action-txn.js';
import { cell, key, offset } from './terrain.js';
import { admitDigWithQuote, doorCells, EntityIndex, miningEstimate, naturalScaffolds, naturalWaterLanding, NavigationMovements, toolAdmits, breakable, safeClearance, shaftExit, shoreFoothold } from './movements.js';
import { StallDetector, StuckWatchdog, type Bounds6 } from './stuck-watchdog.js';
import { STOP_XZ, STOP_Y, WorldGeometry } from './work-geometry.js';
import { Locomotion, type LocoBotLike, type LocoStance, type LocoTerrainLike, type ParkourMacroLike } from './locomotion.js';
import { followWater as followWaterPath, type FollowWaterOptions } from './water-locomotion.js';
import { isMagmaColumnHazard } from './water-and-boat.js';
import { elevationCorridor, groundCorridor, jumpCorridor } from './corridor.js';
import { stanceCenter } from './stance-graph.js';
import { verifyPlacement, type PlacementVerifier } from '../placement-verifier.js';
import { isEyeSubmerged } from '../world/work-quote.js';
import { miningDurability, miningWear, withMiningAdmission, type PolicyItemLike } from '../policies.js';
import { parseToolInfo } from '../world-query/tool-snapshot.js';
import { scaffoldSupply, checkBridge, bridgeAfterReceipt, edgeBrake, settledBridgeGround, type BridgeMacro } from './bridging.js';
import { collectBridgeClearanceCells } from './edit-macros.js';
import type {
  BlockPolicyLike,
  GeometryHitOpts,
  GeometryMode,
  NavGoalLike,
  RouteSpec,
  TerrainCellDesc,
  TerrainViewLike,
  Vec3Like,
} from './types.js';
import type { ToolItemLike, ToolSnapshotLike } from './route-policy.js';
import type { ParkourControlState } from './parkour.js';

export type ExecutorVec3 = Vec3Like;
export type ExecutorBlockLike = TerrainCellDesc;

export interface ExecutorTerrainLike extends TerrainViewLike {
  cached: () => ExecutorTerrainLike;
  withoutWriteFences: (keys: string | Set<string>) => ExecutorTerrainLike;
  withChanges: (changes: Map<string, TerrainCellDesc>) => ExecutorTerrainLike;
}

export interface ExecutorItemLike {
  name: string;
  slot?: number;
  type?: number;
  itemId?: number;
  count?: number;
  damage?: number;
  durabilityUsed?: number;
  maxDurability?: number;
  nbt?: unknown;
  enchants?: readonly { name?: string; lvl?: number; level?: number }[];
  components?: unknown;
  [key: string]: unknown;
}

export interface ExecutorBotLike extends LocoBotLike {
  quickBarSlot?: number;
  heldItem?: ExecutorItemLike | null;
  vehicle?: unknown;
  inventory: { slots: Array<ExecutorItemLike | null> };
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
  once(event: string, listener: (...args: unknown[]) => void): unknown;
  setControlState: (name: string, active: boolean) => void;
  clearControlStates: () => void;
  lookAt: (point: Vec3, force?: boolean) => Promise<void>;
  _genericPlace?: (support: unknown, normal: Vec3, opts: Record<string, unknown>) => unknown;
}

export interface ExecutorPendingWrite {
  action: string;
  pos: ExecutorVec3;
  epoch?: number;
  dimension?: string;
  submerged?: boolean;
  inWater?: boolean;
  expectedMs?: number;
}

export interface ExecutorEdits {
  broken: number;
  placed: number;
  opened: number;
}

export type ExecutorSpecLike = RouteSpec;

export interface ExecutorContextLike {
  epoch?: number;
  dimension?: string;
  signal?: AbortSignal;
  softYieldSignal?: AbortSignal;
  deadlineMs?: number;
  walkSummary?: unknown;
  mutationRecord?: MutationRecord | null;
  goal?: NavGoalLike & {
    editExcluded?: (pos: ExecutorVec3) => boolean;
    forbidsEdit?: (pos: ExecutorVec3) => boolean;
  };
  wait?: unknown;
  guard: () => void;
  recordPhase?: (name: string, ms: number) => void;
  markFirstInput?: () => void;
  onPlaceConfirm?: (ms: number) => void;
  [key: string]: unknown;
}

export interface ExecutorBodyLike {
  epoch: number;
  dimension?: () => string | null;
  session?: { bot?: { game?: { dimension?: string } }; airSupply?: number | null; shieldRaised?: boolean } | null;
  airSupply?: number | null;
  stopLatch?: { halted?: boolean } | null;
  ownOxygenLevel?: () => number | null | undefined;
  ownAirSupply?: () => number | null | undefined;
  emit?: (event: string, payload: unknown) => void;
  on?(event: string, fn: (...args: unknown[]) => void): unknown;
  off?(event: string, fn: (...args: unknown[]) => void): unknown;
  observedBlock?: (p: ExecutorVec3) => Record<string, unknown> | null;
  rawBlock?: (p: ExecutorVec3) => { position: ExecutorVec3; stateId?: number } | null;
  blockAt?: (p: ExecutorVec3) => unknown;
  toolSnapshot?: () => ToolSnapshotLike | null;
  authoritativeCount: (material: string) => number;
  authoritativeInventorySeq: () => number;
  preparePlacement?: (packet: Record<string, unknown>, ctx: ExecutorContextLike) => Promise<(() => void) | undefined> | (() => void) | undefined;
  placeHit?(
    pos: ExecutorVec3,
    bot: ExecutorBotLike,
    allowSupport: (target: ExecutorVec3, support: ExecutorVec3) => boolean,
    heldOnly: boolean,
    witness?: unknown
  ): { point: ExecutorVec3; support: ExecutorVec3; normal: ExecutorVec3; delta: ExecutorVec3 } | null;
  equip?(item: ExecutorItemLike, ctx: Record<string, unknown>): Promise<unknown>;
  equipItem?: (args: { item: string; destination: string }, ctx: ExecutorContextLike) => unknown;
  coupledDigCells?: (block: unknown, pos: ExecutorVec3) => readonly ExecutorVec3[];
}

export type ExecutorVerifierLike = PlacementVerifier;

export type ExecutorBlockPolicyLike = BlockPolicyLike & {
  checkUse: (q: { worldProfile?: unknown; dimension?: unknown; pos: ExecutorVec3 }) => { allowed: boolean; code?: string; reason?: string };
};

export interface ExecutorHostLike {
  bot: ExecutorBotLike;
  terrain: ExecutorTerrainLike;
  body: ExecutorBodyLike;
  verifier?: ExecutorVerifierLike;
  memory?: {
    markDoor: (pos: ExecutorVec3, name: string) => void;
    resolveDoor: (pos: ExecutorVec3) => void;
    placeConfirmTailMs?: number;
  };
  worldProfile?: string;
  blockPolicy?: ExecutorBlockPolicyLike;
  actionTxn?: ActionTxnManager;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  dimension: () => string;
  aim?: (point: Vec3) => Promise<void>;
  rawBlock: (pos: ExecutorVec3) => { position: ExecutorVec3; stateId?: number; name?: string; diggable?: boolean; hardness?: number | null; harvestTools?: Record<string, boolean> | readonly number[] | null } | null;
  useDoor: (pos: ExecutorVec3, hit: unknown, ctx: ExecutorContextLike) => Promise<unknown> | void;
  miningCost?: ((pos: ExecutorVec3, medium?: Record<string, unknown>) => number) | null;
  toolSnapshot?: () => ToolSnapshotLike | null;
  cut?: (
    b: unknown,
    pos: ExecutorVec3,
    onSend: (p: ExecutorVec3) => void,
    ctx: ExecutorContextLike
  ) => Promise<unknown>;
  prepareDig?: (b: unknown) => Promise<void>;
  sendDig?: (live: unknown, hit: unknown) => unknown;
  terrainForPrepared?: (packet: Record<string, unknown>) => ExecutorTerrainLike | null;
  advanceVoxel?: (edge: ExecutorEdgeLike) => void;
  coupledDigCells?: (block: unknown, pos: ExecutorVec3) => readonly ExecutorVec3[];
}

export interface ServerBlockPacketLike {
  pos?: ExecutorVec3 | null;
  state?: string | null;
  rawName?: string | null;
  stateId?: number | null;
  properties?: Record<string, unknown> | null;
  dimension?: string | null;
  epoch?: number | null;
}

interface SettledEditEntry {
  epoch: number | undefined;
  dimension: string | undefined;
  predicate: (packet: ServerBlockPacketLike) => boolean;
  expiresAt: number;
  stateId?: number;
  settledName?: string;
}

const SETTLED_EDIT_TTL_MS = 1500;
const NEIGHBOR_REACTION_TTL_MS = 800;

export interface ChangeRecord {
  seq: number;
  pos: ExecutorVec3 | null | undefined;
  column: boolean;
  load: boolean;
  stateId: number | undefined;
}

export interface ExecutorCorridorHandle {
  bounds: readonly number[];
  hit: number;
  interrupt?: (reason: string) => void;
  checkEntities?: () => void;
  checkGeometry?: (change?: ChangeRecord) => boolean;
}

export type BridgeMacroLike = BridgeMacro;

export interface ExecutorEdgeLike extends LocoStance {
  from?: LocoStance;
  bridge?: BridgeMacroLike;
  parkour?: ParkourMacroLike;
  foothold?: { pos: ExecutorVec3; support: ExecutorVec3 };
  material?: string;
  waterLanding?: unknown;
  stairJump?: unknown;
  toUse?: readonly ExecutorVec3[];
  toBreak?: readonly ExecutorVec3[];
  toPlace?: readonly ExecutorVec3[];
  expected?: Map<string, { name?: string }>;
  digTools?: Map<string, string>;
  boxes?: readonly (readonly number[])[];
  affectedCells?: readonly ExecutorVec3[];
  outlet?: ExecutorVec3;
}

export interface SnapshotPlanLike {
  seq: number;
  view?: ExecutorTerrainLike;
  path?: readonly ExecutorEdgeLike[];
  kind?: string;
  _pathBoxes?: Bounds6[][];
  _pathCols?: Set<string>[];
  _pathEditCells?: Set<string>[];
  _pathLoaded?: boolean[];
}

function shapesEqual(a: readonly (readonly number[])[], b: readonly (readonly number[])[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const sa = a[i], sb = b[i];
    if (sa === sb) continue;
    if (sa.length !== sb.length) return false;
    for (let j = 0; j < sa.length; j++) if (sa[j] !== sb[j]) return false;
  }
  return true;
}

function blocksNavEquivalent(a: TerrainCellDesc, b: TerrainCellDesc, checkDig = false): boolean {
  if (a === b) return true;
  if (a.stateId != null && b.stateId != null && a.stateId === b.stateId) return true;
  if (
    a.loaded !== b.loaded ||
    a.fenced !== b.fenced ||
    a.isSolidFloor !== b.isSolidFloor ||
    a.isHazard !== b.isHazard ||
    a.isWater !== b.isWater ||
    a.isWaterVolume !== b.isWaterVolume ||
    a.isPointedDripstone !== b.isPointedDripstone ||
    a.isClimbable !== b.isClimbable ||
    a.isIce !== b.isIce ||
    Boolean(a.properties?.open) !== Boolean(b.properties?.open) ||
    !shapesEqual(a.shapes, b.shapes)
  ) {
    return false;
  }
  if (checkDig) {
    if (a.diggable !== b.diggable || a.hardness !== b.hardness) {
      // Allow dirt <-> grass_block (both non-tool soft soil) without aborting planning
      const soilPair = (a.name === 'dirt' && b.name === 'grass_block') || (a.name === 'grass_block' && b.name === 'dirt');
      if (!soilPair) return false;
    }
    const at = a.harvestTools, bt = b.harvestTools;
    if (at !== bt) {
      if (!at || !bt || at.length !== bt.length) return false;
      for (let i = 0; i < at.length; i++) if (at[i] !== bt[i]) return false;
    }
  }
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}
const asRecord = (value: unknown): Record<string, unknown> | null => (isRecord(value) ? value : null);

// The txn kernel may use the live body directly only when it carries a lease epoch and a dimension source.
function isTxnBody(body: ExecutorBodyLike): body is ExecutorBodyLike & ActionTxnBodyLike {
  return body.epoch != null && (typeof body.dimension === 'function' || body.session?.bot?.game?.dimension != null);
}

interface ExecutorErrLike {
  code?: string;
  reason?: string;
  details?: {
    dispatch?: string;
    reason?: string;
    jumpDispatched?: boolean;
  };
}

function asExecutorErr(err: unknown): ExecutorErrLike {
  return err && typeof err === 'object' ? (err as ExecutorErrLike) : {};
}

export class NavigationStop extends Error {
  reason: string;
  constructor(reason: string) { super(reason); this.reason = reason; }
}
const stop: (reason: string) => never = (reason: string) => { throw new NavigationStop(reason); };
const xyz = (p: ExecutorVec3): ExecutorVec3 => ({ x: p.x, y: p.y, z: p.z });
const targetPoint = (p: ExecutorVec3, h = 0) => new Vec3(p.x + 0.5, p.y + h, p.z + 0.5);
const blockName = (p: ServerBlockPacketLike): string => p.rawName ?? p.state ?? '';
const asBlock = (block: ExecutorBlockLike) => (p: ServerBlockPacketLike): boolean =>
  blockName(p) === block.name && (Number.isInteger(p.stateId) && Number.isInteger(block.stateId)
    ? p.stateId === block.stateId : Object.entries(block.properties).every(([k, v]) => p.properties?.[k] === v));

export function doorUseCells(t: TerrainViewLike, pos: ExecutorVec3) {
  const anchor = t.at(pos), parts = doorCells(t, pos).map((partPos: ExecutorVec3) => ({ pos: partPos, block: t.at(partPos) }));
  if (parts.some(({ block }) => !block.loaded || block.name !== anchor.name)) return null;
  if (parts.length === 2) {
    const [a, b] = parts.map(({ block }) => block.properties.half);
    if (!((a === 'lower' && b === 'upper') || (a === 'upper' && b === 'lower'))) return null;
  }
  return parts;
}
function inCorridor({ pos, column }: { pos?: ExecutorVec3 | null; column?: boolean }, [x0, y0, z0, x1, y1, z1]: readonly number[]): boolean {
  if (!pos) return true;
  const { x, y, z } = pos;
  if (column) return Math.floor(x / 16) >= Math.floor(x0 / 16) && Math.floor(x / 16) <= Math.floor(x1 / 16) &&
    Math.floor(z / 16) >= Math.floor(z0 / 16) && Math.floor(z / 16) <= Math.floor(z1 / 16);
  return x >= x0 && x <= x1 && y >= y0 && y <= y1 && z >= z0 && z <= z1;
}

export class Executor {
  host: ExecutorHostLike;
  spec: ExecutorSpecLike;
  ctx: ExecutorContextLike;
  edits: ExecutorEdits;
  bot: ExecutorBotLike;
  t: ExecutorTerrainLike;
  now: () => number;
  watch: StuckWatchdog;
  corrections: number;
  motion: Locomotion;
  tickSeq: number;
  inputsSent: number;
  changeSeq: number;
  changedCells: ChangeRecord[];
  index: EntityIndex;
  controls: Map<string, boolean>;
  pendingWrite: ExecutorPendingWrite | null;
  latchedControls: boolean;
  trackTicks: (() => void) | null = null;
  releaseFrame: (() => void) | null = null;
  onParkourTick: (() => void) | null = null;
  bridgeInDoubt = false;
  bridgeBrake = false;
  bridgeCarry = false;
  expectedWrites: Map<string, (packet: ServerBlockPacketLike) => boolean> | null = null;
  settledEdits: Map<string, SettledEditEntry> = new Map();
  activeCorridor: ExecutorCorridorHandle | null = null;
  lastEntitySample: number | undefined;
  confirmedBridgeCells?: ExecutorVec3[];
  confirmedBase: BridgeMacroLike | null = null;
  _lastTracedPlanSeq: WeakMap<object, number>;

  constructor(host: ExecutorHostLike, spec: ExecutorSpecLike, ctx: ExecutorContextLike, edits: ExecutorEdits) {
    this.host = host;
    this.spec = spec;
    this.ctx = ctx;
    this.edits = edits;
    this.bot = host.bot;
    this.t = host.terrain;
    this.now = host.now ?? (() => performance.now());
    this.watch = new StallDetector({
      now: this.now,
      pendingWrite: () => Boolean(this.pendingWrite),
      onStall: (ms) => ctx.recordPhase?.('stall_with_move_intent_ms', ms),
    });
    this.corrections = 0; this.motion = new Locomotion(this);
    this.tickSeq = 0; this.inputsSent = 0;
    this.changeSeq = 0; this.changedCells = []; this.index = new EntityIndex(); this.controls = new Map();
    this.pendingWrite = null;
    this.latchedControls = Boolean(host.sleep || this.bot.physics);
    this._lastTracedPlanSeq = new WeakMap();
  }
  emitTrace(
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
    this.host?.body?.emit?.('trace', {
      epoch: this.ctx?.epoch ?? this.host?.body?.epoch,
      cat: 'nav',
      event,
      level,
      ok,
      reason,
      detail,
    });
  }
  guard() { if (this.bridgeInDoubt) stop('unconfirmed_edit'); this.ctx.guard(); }
  async sleep(ms: number) {
    await (this.host.sleep ? this.host.sleep(ms, this.ctx.signal) : delay(ms, undefined, { signal: this.ctx.signal }));
    this.guard();
  }
  async tick() {
    if (this.host.sleep) {
      const before = this.tickSeq;
      await this.host.sleep(50, this.ctx.signal);
      // Some deterministic adapters emit physicsTick during sleep; count once.
      if (this.tickSeq === before) this.physicsTick();
      this.guard(); return;
    }
    if (!this.latchedControls) return this.sleep(40); // Legacy discrete control adapters.
    const { bot, ctx: { signal } } = this;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer); bot.off('physicsTick', tick); signal?.removeEventListener('abort', done); resolve();
      };
      const tick = () => { if (!this.trackTicks) this.physicsTick(); done(); };
      const timer = setTimeout(done, Math.min(100, Math.max(1, (this.ctx.deadlineMs ?? Infinity) - this.now())));
      bot.once('physicsTick', tick);
      signal?.addEventListener('abort', done, { once: true });
      if (signal?.aborted) done();
    });
    this.guard();
  }
  physicsTick() {
    this.tickSeq++;
    if (this.onParkourTick) {
      this.onParkourTick();
      return;
    }
    this.releaseFrame?.();
  }
  applyParkourControls(controls: Partial<ParkourControlState>) {
    const keys = ['sprint', 'sneak', 'forward', 'back', 'left', 'right', 'jump'] as const;
    for (const k of keys) this.control(k, controls[k] === true);
  }
  releaseParkourMove() {
    // Sprint alone supplies no acceleration. Leave it latched so we don't
    // send redundant start/stop sprint packets at 20 Hz.
    for (const k of ['forward', 'back', 'left', 'right', 'jump', 'sneak']) this.control(k, false);
    if (this.bot.jumpQueued) this.bot.jumpQueued = false;
  }
  // Real Mineflayer can simulate several catch-up ticks before promise
  // continuations run. Count them all; never repeat a bank/launch input.
  trackParkourTicks() {
    this.trackTicks = () => {
      this.physicsTick();
      // Fence a stop generation even inside a synchronous catch-up batch.
      try { this.guard(); } catch { this.clear(); }
    };
    this.bot.on('physicsTick', this.trackTicks);
    return () => {
      if (this.trackTicks) this.bot.off('physicsTick', this.trackTicks);
      this.trackTicks = null;
    };
  }
  async parkourFrame(controls: Record<string, boolean | undefined>) {
    this.guard();
    const before = this.tickSeq;
    this.releaseFrame = () => {
      this.releaseFrame = null;
      // Sprint alone supplies no acceleration. Leave it latched so we don't
      // send redundant start/stop sprint packets at 20 Hz.
      for (const k of ['forward', 'back', 'left', 'right', 'jump', 'sneak']) this.control(k, false);
      if (this.bot.jumpQueued) this.bot.jumpQueued = false;
    };
    try {
      for (const k of ['sprint', 'sneak', 'forward', 'back', 'left', 'right', 'jump']) this.control(k, controls[k] === true);
      await this.tick();
      return this.tickSeq === before + 1;
    } finally { this.releaseFrame?.(); }
  }
  async settleParkour() {
    // A missed jump can fall from the apex to a three-block-deep safe bottom.
    // No recovery keys here: coast to a fresh stance before choosing a route.
    const start = this.tickSeq, until = this.now() + 1500;
    while (this.tickSeq - start < 26 && this.now() < until) {
      this.guard();
      const e = this.bot.entity;
      const vel = e.velocity ?? { x: 0, y: 0, z: 0 };
      if (this.ctx.signal?.aborted || this.motion.hazard() ||
          (this.stance() && (e.onGround || this.motion.waterCell()) && Math.hypot(vel.x, vel.z) < 0.045)) return;
      const before = this.tickSeq;
      await this.tick();
      if (this.tickSeq === before) return;
    }
  }
  control(name: string, on: boolean) {
    if (this.bridgeBrake && this.pendingWrite && on !== (name === 'sneak')) stop('unconfirmed_edit');
    if ((this.controls.get(name) ?? false) === on && (this.latchedControls || !on)) return;
    this.controls.set(name, on); this.bot.setControlState(name, on);
    if (on) this.markInput();
  }
  markInput() {
    this.inputsSent++;
    this.ctx.markFirstInput?.();
    this.ctx.mutationRecord?.markInput?.();
  }
  canKeepWaterBuoyancy(descend = false): boolean {
    if (
      descend ||
      this.bridgeBrake ||
      this.pendingWrite ||
      this.ctx.signal?.aborted ||
      this.ctx.softYieldSignal?.aborted ||
      this.host.body?.stopLatch?.halted ||
      this.bot.vehicle
    ) {
      return false;
    }
    const p = this.pose();
    if (!p) return false;
    const wc = this.motion.waterCell(p);
    if (!wc || !this.t.at(wc).isWaterVolume) return false;
    const above = this.t.at(offset(wc, 0, 1, 0));
    if (above.isWaterVolume) return false;
    if (isMagmaColumnHazard(this.t, wc)) return false;
    const width = this.bot.entity.width ?? 0.6;
    const height = this.bot.entity.height ?? 1.8;
    return this.t.obstacles(this.t.bodyBoxAt(offset(p, 0, 0.251, 0), width, height)).length === 0;
  }
  clear(opts?: { keepWaterBuoyancy?: boolean; descend?: boolean }) {
    if (this.bridgeBrake) {
      // Do not pulse sneak off at the lip, even during forced-move/abort cleanup.
      for (const k of ['forward', 'back', 'left', 'right', 'sprint', 'jump']) this.bot.setControlState(k, false);
      this.bot.setControlState('sneak', true);
      if (this.bot.jumpQueued) this.bot.jumpQueued = false;
      this.controls.clear();
      this.controls.set('sneak', true);
      this.watch.pause();
      return;
    }
    if (opts?.keepWaterBuoyancy && this.canKeepWaterBuoyancy(Boolean(opts.descend))) {
      for (const k of ['forward', 'back', 'left', 'right', 'sprint', 'sneak']) this.bot.setControlState(k, false);
      this.bot.setControlState('jump', true);
      this.controls.clear();
      this.controls.set('jump', true);
      this.watch.pause();
      return;
    }
    this.bot.clearControlStates();
    if (this.bot.jumpQueued) this.bot.jumpQueued = false;
    this.controls.clear();
    this.watch.pause();
  }
  pose(): ExecutorVec3 | null {
    const p = this.bot?.entity?.position;
    return p ? xyz(p) : null;
  }
  stance(): LocoStance | null { return this.motion.stance(); }
  oxygenLevel(): number | undefined { return this.host.body.ownOxygenLevel?.() ?? this.bot.oxygenLevel; }
  correct() {
    this.corrections++;
    this.clear();
    this.emitTrace('nav.replan_trigger', {
      level: 'warn',
      ok: false,
      reason: 'forced_move_correction',
      detail: { corrections: this.corrections, pos: this.pose() },
    });
  }
  _pruneSettledEdits(now = this.now()): void {
    if (this.settledEdits.size <= 32) return;
    for (const [k, entry] of this.settledEdits) {
      if (now > entry.expiresAt || entry.epoch !== this.ctx.epoch) this.settledEdits.delete(k);
    }
    while (this.settledEdits.size > 64) {
      const oldest = this.settledEdits.keys().next().value;
      if (oldest === undefined) break;
      this.settledEdits.delete(oldest);
    }
  }
  releaseBridgeCarry(): void {
    if (!this.bridgeCarry) return;
    this.bridgeCarry = false;
    this.bridgeBrake = false;
    this.clear();
  }
  _recordSettledEdit(
    k: string,
    predicate: (packet: ServerBlockPacketLike) => boolean,
    {
      ttlMs = SETTLED_EDIT_TTL_MS,
      dimension = this.ctx.dimension,
      stateId,
      settledName,
    }: { ttlMs?: number; dimension?: string; stateId?: number; settledName?: string } = {},
  ): void {
    const now = this.now();
    this._pruneSettledEdits(now);
    this.settledEdits.set(k, {
      epoch: this.ctx.epoch,
      dimension,
      predicate,
      expiresAt: now + ttlMs,
      ...(typeof stateId === 'number' ? { stateId } : {}),
      ...(settledName ? { settledName } : {}),
    });
  }
  _isSettledChange(pos: ExecutorVec3, stateId: number | undefined): boolean {
    if (stateId === undefined || !this.settledEdits.size) return false;
    const entry = this.settledEdits.get(key(cell(pos)));
    if (!entry) return false;
    if (this.now() > entry.expiresAt || entry.epoch !== this.ctx.epoch) {
      this.settledEdits.delete(key(cell(pos)));
      return false;
    }
    return entry.stateId !== undefined && entry.stateId === stateId;
  }
  serverBlock(packet: ServerBlockPacketLike): boolean {
    const k = packet.pos && key(packet.pos);
    const now = this.now();
    // A door stays armed until both halves arrive. Repeat packets for a
    // matching half are still part of that write; rollbacks are changes.
    if (k && this.expectedWrites?.has(k)) {
      const pred = this.expectedWrites.get(k)!;
      if (pred(packet)) {
        const name = blockName(packet);
        this._recordSettledEdit(k, pred, {
          ttlMs: SETTLED_EDIT_TTL_MS,
          dimension: this.pendingWrite?.dimension ?? this.ctx.dimension,
          ...(typeof packet.stateId === 'number' ? { stateId: packet.stateId } : {}),
          ...(name ? { settledName: name } : {}),
        });
        if (this.pendingWrite?.action !== 'use') this.expectedWrites.delete(k);
        return true;
      }
      this.settledEdits.delete(k);
      this.invalidate(packet.pos, false, false, packet.stateId ?? undefined);
      return false;
    }
    if (k && this.settledEdits.size) {
      const settled = this.settledEdits.get(k);
      if (settled) {
        const epochOk = settled.epoch === this.ctx.epoch && (packet.epoch == null || packet.epoch === this.ctx.epoch);
        const dimOk = packet.dimension == null || settled.dimension == null || packet.dimension === settled.dimension;
        const pktName = blockName(packet);
        // Once settled on a concrete post-edit state, only exact duplicates of that state are absorbed.
        // Transitions such as air -> lava/water or rollback to stone never match and immediately invalidate.
        const exactSameState = settled.stateId !== undefined && typeof packet.stateId === 'number'
          ? packet.stateId === settled.stateId
          : settled.settledName !== undefined
            ? pktName === settled.settledName
            : true;
        if (now <= settled.expiresAt && epochOk && dimOk && exactSameState && settled.predicate(packet)) {
          if (settled.stateId === undefined && typeof packet.stateId === 'number') settled.stateId = packet.stateId;
          if (settled.settledName === undefined && pktName) settled.settledName = pktName;
          return true;
        }
        // Any mismatch (rollback, ghost block revert, fluid inrush) or expiry invalidates immediately.
        this.settledEdits.delete(k);
      }
    }
    this.invalidate(packet.pos, false, false, packet.stateId ?? undefined);
    return false;
  }
  invalidate(pos: ExecutorVec3 | null | undefined, column = false, load = false, stateId: number | undefined = undefined) {
    const change: ChangeRecord = { seq: ++this.changeSeq, pos, column, load, stateId };
    // Keep an active hit even if a burst of unrelated packets rolls the
    // planner's bounded change journal over before the next physics tick.
    if (this.activeCorridor && inCorridor(change, this.activeCorridor.bounds)) {
      this.activeCorridor.hit = change.seq;
      if (!change.pos || !this.activeCorridor.checkGeometry?.(change)) {
        this.emitTrace('nav.replan_trigger', {
          level: 'info',
          ok: false,
          reason: 'corridor_changed',
          detail: { seq: change.seq, column: Boolean(column), pos: pos ? xyz(pos) : null },
        });
        this.activeCorridor.interrupt?.('changed');
      }
    }
    this.changedCells.push(change);
    if (this.changedCells.length > 4096) this.changedCells.shift();
  }
  _resolveStateDesc(stateId: number): TerrainCellDesc | null {
    const def = this.t.data?.blocksByStateId?.[stateId];
    if (def && typeof this.t.state === 'function') return this.t.state(def, stateId);
    return this.t.describe({ stateId });
  }
  _revalidateLookahead(path: readonly ExecutorEdgeLike[], fromIndex: number): boolean {
    const endIdx = Math.min(path.length, fromIndex + 4);
    for (let idx = fromIndex; idx < endIdx; idx++) {
      const e = path[idx];
      if (
        e.toBreak?.length || e.toPlace?.length || e.toUse?.length ||
        e.bridge || e.foothold || e.parkour || e.waterLanding ||
        (e.medium ?? 'ground') !== 'ground' ||
        (e.from && (e.from.medium ?? 'ground') !== 'ground')
      ) {
        return false;
      }
      if (!e.from) {
        if (this.t.surfaceAt(e) !== e.y || !groundCorridor(this.t, stanceCenter(e), stanceCenter(e))) return false;
      } else if (e.y === e.from.y) {
        if (!groundCorridor(this.t, stanceCenter(e.from), stanceCenter(e))) return false;
      } else {
        if (!elevationCorridor(this.t, e.from, e, undefined, this.spec.maxDropDown)) return false;
      }
    }
    return true;
  }
  snapshotChanged(plan: SnapshotPlanLike, fromIndex = 0, ignoreCells?: ReadonlySet<string>): boolean {
    const { seq, view, path } = plan;
    if (seq === this.changeSeq) return false;
    if (this.changedCells[0]?.seq > seq + 1) {
      if (path?.length) {
        const stillValid = this._revalidateLookahead(path, fromIndex);
        if (!stillValid && this._lastTracedPlanSeq.get(plan) !== this.changeSeq) {
          this._lastTracedPlanSeq.set(plan, this.changeSeq);
          this.emitTrace('nav.replan_trigger', {
            level: 'info',
            ok: false,
            reason: 'snapshot_changed',
            detail: { seq: this.changeSeq, fromIndex, pathLen: path.length, overflow: true },
          });
        }
        return !stillValid;
      }
      return true;
    }
    if (path?.length) {
      const LOOKAHEAD_EDGES = 4;
      const endIdx = Math.min(path.length, fromIndex + LOOKAHEAD_EDGES);
      let boxes = plan._pathBoxes?.[fromIndex], pathCols = plan._pathCols?.[fromIndex], editCells = plan._pathEditCells?.[fromIndex];
      if (!boxes || !pathCols) {
        boxes = []; pathCols = new Set(); editCells = new Set();
        for (let idx = fromIndex; idx < endIdx; idx++) {
          const e = path[idx];
          const editPts = e.affectedCells ?? [...(e.toBreak ?? []), ...(e.toPlace ?? []), ...(e.toUse ?? [])];
          for (const ep of editPts) editCells.add(key(cell(ep)));
          if (e.bridge?.cells) for (const bp of e.bridge.cells) editCells.add(key(cell(bp)));
          const flatDry = !e.parkour && !e.bridge && !e.foothold && !e.waterLanding && !editPts.length &&
            (e.medium ?? 'ground') === 'ground' && (!e.from || (e.from.medium ?? 'ground') === 'ground');
          if (flatDry) {
            const fx = Math.floor(e.x), fy = Math.floor(e.y), fz = Math.floor(e.z);
            const ffy = e.from ? Math.floor(e.from.y) : fy;
            const hiY = Math.max(fy, ffy) + 1;
            const loY = Math.min(fy, ffy) - 1;
            boxes.push([fx, fy - 1, fz, fx, hiY, fz]);
            pathCols.add(`${Math.floor(fx / 16)},${Math.floor(fz / 16)}`);
            if (e.from) {
              const ffx = Math.floor(e.from.x), ffz = Math.floor(e.from.z);
              boxes.push([ffx, ffy - 1, ffz, ffx, hiY, ffz]);
              pathCols.add(`${Math.floor(ffx / 16)},${Math.floor(ffz / 16)}`);
              if (fx !== ffx && fz !== ffz) {
                boxes.push([fx, loY, ffz, fx, hiY, ffz]);
                boxes.push([ffx, loY, fz, ffx, hiY, fz]);
                pathCols.add(`${Math.floor(fx / 16)},${Math.floor(ffz / 16)}`);
                pathCols.add(`${Math.floor(ffx / 16)},${Math.floor(fz / 16)}`);
              }
            }
            continue;
          }
          const pts: ExecutorVec3[] = [e];
          if (e.from) pts.push(e.from);
          if (e.outlet) pts.push(e.outlet);
          pts.push(...editPts);
          if (e.bridge?.cells) pts.push(...e.bridge.cells);
          if (e.parkour?.bounds) {
            const b = e.parkour.bounds;
            boxes.push([b[0] - 1, b[1] - 1, b[2] - 1, b[3] + 1, b[4] + 1, b[5] + 1]);
            for (let cx = Math.floor(b[0] / 16); cx <= Math.floor(b[3] / 16); cx++)
              for (let cz = Math.floor(b[2] / 16); cz <= Math.floor(b[5] / 16); cz++) pathCols.add(`${cx},${cz}`);
          }
          for (const p of pts) {
            const fx = Math.floor(p.x), fy = Math.floor(p.y), fz = Math.floor(p.z);
            boxes.push([fx - 1, fy - 1, fz - 1, fx + 1, fy + 2, fz + 1]);
            pathCols.add(`${Math.floor(fx / 16)},${Math.floor(fz / 16)}`);
          }
        }
        plan._pathBoxes ??= [];
        plan._pathBoxes[fromIndex] = boxes;
        plan._pathCols ??= [];
        plan._pathCols[fromIndex] = pathCols;
        plan._pathEditCells ??= [];
        plan._pathEditCells[fromIndex] = editCells;
      }
      if (!Array.isArray(plan._pathLoaded)) plan._pathLoaded = [];
      if (plan._pathLoaded[fromIndex] === undefined) {
        plan._pathLoaded[fromIndex] = plan.kind !== 'failure' && path.slice(fromIndex, endIdx).every((e) =>
          Boolean(this.t.at(e).loaded && (!e.from || this.t.at(e.from).loaded)));
      }
      const pathLoaded = plan._pathLoaded[fromIndex];
      const changed = this.changedCells.some((c) => {
        if (c.seq <= seq) return false;
        if (!c.pos) return true;
        if (!c.column && ignoreCells?.size && ignoreCells.has(key(cell(c.pos)))) return false;
        if (c.column && c.load) {
          if (pathLoaded) return false;
          if (view?.hasReadColumn && !view.hasReadColumn(c.pos)) return false;
          if (!pathCols!.has(`${Math.floor(c.pos.x / 16)},${Math.floor(c.pos.z / 16)}`)) return false;
        }
        if (!boxes!.some((b) => inCorridor(c, b))) return false;
        if (!c.column && c.stateId !== undefined) {
          const isEditCell = Boolean(editCells?.size && editCells.has(key(cell(c.pos))));
          if (!isEditCell && this._isSettledChange(c.pos, c.stateId)) return false;
          if (typeof view?.readStateId === 'function') {
            const prevSid = view.readStateId(c.pos);
            if (prevSid == null) {
              if (!isEditCell) {
                const next = this._resolveStateDesc(c.stateId);
                if (next && !next.isHazard && !next.isLava && !next.isWater && !next.isPortal && next.shapes.length === 0) {
                  return false;
                }
              }
              return true;
            }
            if (prevSid === c.stateId) return false;
            const prev = this._resolveStateDesc(prevSid);
            if (prev) {
              if (!isEditCell) {
                const next = this._resolveStateDesc(c.stateId);
                if (next && blocksNavEquivalent(prev, next)) return false;
              }
            }
            return true;
          }
          const prev = view?.at?.(c.pos);
          if (prev) {
            if (prev.stateId === c.stateId) return false;
            if (!isEditCell) {
              const next = this._resolveStateDesc(c.stateId);
              if (next && blocksNavEquivalent(prev, next)) return false;
            }
          }
        }
        return true;
      });
      if (changed && this._lastTracedPlanSeq.get(plan) !== this.changeSeq) {
        this._lastTracedPlanSeq.set(plan, this.changeSeq);
        this.emitTrace('nav.replan_trigger', {
          level: 'info',
          ok: false,
          reason: 'snapshot_changed',
          detail: { seq: this.changeSeq, fromIndex, pathLen: path.length },
        });
      }
      return changed;
    }
    return this.changedCells.some((c) => {
      if (c.seq <= seq) return false;
      if (!c.pos) return true;
      if (!c.column && ignoreCells?.size && ignoreCells.has(key(cell(c.pos)))) return false;
      if (c.column) {
        if (c.load && view?.unloadedColumns) {
          const ck = `${Math.floor(c.pos.x / 16)},${Math.floor(c.pos.z / 16)}`;
          if (!view.unloadedColumns.has(ck)) return false;
        }
        return Boolean(view?.hasReadColumn?.(c.pos));
      }
      if (!view?.hasRead?.(c.pos)) return false;
      if (c.stateId !== undefined) {
        if (typeof view.readStateId === 'function') {
          const prevSid = view.readStateId(c.pos);
          if (prevSid == null) return true;
          if (prevSid === c.stateId) return false;
          const prev = this._resolveStateDesc(prevSid);
          const next = this._resolveStateDesc(c.stateId);
          if (prev && next && blocksNavEquivalent(prev, next, true)) return false;
          return true;
        }
        const prev = view.at(c.pos);
        if (prev?.stateId === c.stateId) return false;
        const next = this._resolveStateDesc(c.stateId);
        if (prev && next && blocksNavEquivalent(prev, next, true)) return false;
      }
      return true;
    });
  }
  corridorChanged(seq: number, bounds: readonly number[] | undefined): boolean {
    if (!bounds) return false;
    if (bounds === this.activeCorridor?.bounds) {
      return this.activeCorridor.hit > seq || this.changedCells.some((c) => c.seq > seq && inCorridor(c, bounds));
    }
    if (seq < this.changeSeq && this.changedCells[0]?.seq > seq + 1) return true;
    return this.changedCells.some((c) => c.seq > seq && inCorridor(c, bounds));
  }
  entityChanged() { this.lastEntitySample = undefined; this.activeCorridor?.checkEntities?.(); }
  entities() {
    const time = Math.floor(this.now() / 50);
    if (this.lastEntitySample !== time) {
      this.lastEntitySample = time;
      this.index.refresh(this.bot.entities, this.bot.entity);
    }
    return this.index;
  }
  hit(mode: GeometryMode, pos: ExecutorVec3, opts?: GeometryHitOpts) {
    return new WorldGeometry(this.t).hit(mode, WorldGeometry.pose(this.bot.entity), pos, opts);
  }
  occupied(p: ExecutorVec3, from: ExecutorVec3 = p) { return this.entities().occupies(p, from); }
  authorize(
    action: string,
    pos: ExecutorVec3,
    { terrain, allowReplaceable = false, ownWrite = null, foothold = false }: {
      terrain?: ExecutorTerrainLike;
      allowReplaceable?: boolean;
      ownWrite?: string | ExecutorVec3 | null;
      foothold?: boolean;
    } = {}
  ) {
    this.guard();
    const k = key(pos), ownKey = ownWrite ? (typeof ownWrite === 'string' ? ownWrite : key(ownWrite)) : null;
    if ((k !== ownKey && this.host.verifier?.isWriteLocked?.(k)) || this.host.verifier?.uncertainCells?.has(k)) stop('write_fence');
    if (this.ctx.goal?.editExcluded?.(pos)) stop('changed');
    if (this.ctx.goal?.forbidsEdit?.(pos)) stop('zone_denied');
    const q = { worldProfile: this.host.worldProfile, dimension: this.ctx.dimension ?? this.host.dimension?.(), pos };
    const policy = this.host.blockPolicy;
    if (!policy) stop('zone_denied');
    if (action === 'use') {
      if (!this.spec.allowOpenDoors) stop('zone_denied');
      const verdict = policy.checkUse(q);
      if (!verdict.allowed) {
        const code = 'code' in verdict && typeof verdict.code === 'string' ? verdict.code : 'POLICY_DENIED';
        throw new ContractError(code, verdict.reason ?? 'Use denied');
      }
      return;
    }
    const view = terrain ?? this.t;
    const cellBlock = view.at(pos);
    if (this.spec.mode === 'safe' && (action === 'dig'
      ? !safeClearance(cellBlock, { bank: Boolean(this.motion.waterCell()) })
      : !foothold)) stop('zone_denied');
    const isTargetEmpty = cellBlock.isAir === true;
    const isTargetReplaceable = Boolean(cellBlock.isReplaceable === true && !cellBlock.isWater && !cellBlock.isHazard && !cellBlock.isLava);
    if (!policy.canEditForNavigation({ ...q, action, isTargetEmpty, isTargetReplaceable, allowReplaceable }).allowed) stop('zone_denied');
  }
  async aim(point: Vec3) {
    const input = this.host.aim ? this.host.aim(point) : this.bot.lookAt(point, true);
    this.markInput(); await input; this.guard();
  }
  async steer(point: Vec3) {
    const p = this.bot.entity.position, yaw = this.bot.entity.yaw;
    const heading = Math.atan2(p.x - point.x, p.z - point.z), delta = typeof yaw === 'number' ? heading - yaw : NaN;
    if (!this.latchedControls || typeof yaw !== 'number' || !Number.isFinite(yaw) ||
        Math.abs(Math.atan2(Math.sin(delta), Math.cos(delta))) > 0.035) await this.aim(point);
  }
  markWrite(
    action: string,
    pos: ExecutorVec3,
    expected: Iterable<[string, (packet: ServerBlockPacketLike) => boolean]>,
    dimension?: string
  ) {
    const resolvedDim = dimension ?? this.ctx.dimension;
    this.pendingWrite = { action, pos: xyz(pos), epoch: this.ctx.epoch, ...(dimension !== undefined && { dimension }) };
    this.expectedWrites = new Map(expected);
    if (action === 'place') {
      const belowPos = offset(cell(pos), 0, -1, 0);
      const below = this.t.at(belowPos);
      if (below.loaded && (below.name === 'grass_block' || below.name === 'mycelium')) {
        const belowKey = key(belowPos);
        if (!this.expectedWrites.has(belowKey)) {
          this._recordSettledEdit(belowKey, (pkt) => blockName(pkt) === 'dirt', {
            ttlMs: NEIGHBOR_REACTION_TTL_MS,
            dimension: resolvedDim,
          });
        }
      }
    }
  }
  clearWrite() { this.pendingWrite = null; this.expectedWrites = null; }
  receiptScope(p: ServerBlockPacketLike) {
    const { dimension } = this.ctx;
    return (p.dimension === undefined || p.dimension === dimension) && this.host.dimension() === dimension;
  }
  async open(pos: ExecutorVec3, checkPlan = () => {}) {
    const { host, t, ctx } = this;
    const b = t.at(pos), feet = this.pose()!;
    if (!b.isWoodenDoorLike || (b.name?.endsWith('_trapdoor') && cell(feet).x === pos.x &&
      cell(feet).z === pos.z && feet.y >= pos.y && feet.y <= pos.y + 1.05)) stop('changed');
    const parts = doorUseCells(t, pos);
    if (!parts) stop('changed');
    if (b.properties.open) {
      if (parts.every(({ block }) => block.properties.open === true)) return;
      stop('changed');
    }
    const hit = this.hit('use', pos);
    if (!hit) stop('no_pose');
    await this.aim(new Vec3(hit.point.x, hit.point.y, hit.point.z));
    if (t.at(pos).stateId !== b.stateId || !this.hit('use', pos, { witness: hit })) stop('no_pose');
    const expected = new Map<string, (packet: ServerBlockPacketLike) => boolean>(parts.map(({ pos: partPos, block }) => {
      this.authorize('use', partPos);
      if (t.at(partPos).stateId !== block.stateId) stop('changed');
      return [key(partPos), asBlock(t.describe({ name: block.name, properties: { ...block.properties, open: true } }))];
    }));
    const txnBody: ActionTxnBodyLike | null = !host.body ? null
      : isTxnBody(host.body)
        ? host.body
        : {
            get epoch() { return host.body.epoch ?? ctx.epoch; },
            dimension: () => (typeof host.body.dimension === 'function' ? host.body.dimension() : host.dimension?.() ?? ctx.dimension ?? null),
            on: (event: string, fn: (...args: unknown[]) => void) => host.body.on?.(event, fn),
            off: (event: string, fn: (...args: unknown[]) => void) => host.body.off?.(event, fn),
            observedBlock: (p: ExecutorVec3) => asRecord(host.body.observedBlock?.(p) ?? host.rawBlock?.(p)),
            rawBlock: (p: ExecutorVec3) => host.body.rawBlock?.(p) ?? host.rawBlock?.(p) ?? null,
            blockAt: (p: ExecutorVec3) => host.body.blockAt?.(p) ?? host.bot?.blockAt?.(p) ?? null,
          };
    const txnMgr = host.actionTxn ?? (txnBody ? new ActionTxnManager({ body: txnBody, placementVerifier: host.verifier }) : null);
    let lateActive = false;
    const match = (obs: ActionTxnObserved) => {
      const ok = parts.every(({ pos: partPos }) => {
        const k = key(partPos), checkFn = expected.get(k);
        return obs.changedBlocks.some((cb) => key(cb.pos) === k && checkFn!({
          pos: cb.pos,
          state: cb.afterState,
          rawName: cb.afterState,
          stateId: cb.afterStateId,
          properties: cb.properties,
        }));
      });
      if (ok && lateActive) {
        lateActive = false;
        this.clearWrite();
        for (const part of parts) host.memory?.resolveDoor(part.pos);
      }
      return ok;
    };
    const txnAbort = new AbortController();
    const forwardAbort = () => txnAbort.abort(ctx.signal?.reason);
    if (ctx.signal) {
      if (ctx.signal.aborted) forwardAbort();
      else ctx.signal.addEventListener('abort', forwardAbort, { once: true });
    }
    let txnDone = false, pump: Promise<void> | null = null;
    const startPump = () => {
      if (!host.sleep || pump || txnDone) return;
      pump = (async () => {
        const end = this.now() + 1000;
        while (!txnDone && this.now() < end) {
          try { await this.sleep(25); }
          catch { txnAbort.abort(); break; }
          await Promise.resolve();
          await Promise.resolve();
        }
        if (!txnDone) txnAbort.abort();
      })();
    };
    const send = async () => {
      this.markWrite('use', pos, expected);
      for (const part of parts) host.memory?.markDoor(part.pos, part.block.name ?? '');
      try {
        const res = await host.useDoor(pos, hit, ctx);
        if (res !== false) this.inputsSent++;
        if (res !== false && host.sleep) {
          queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => queueMicrotask(startPump))));
        }
        return res;
      } catch (err: unknown) {
        if (!txnMgr || asExecutorErr(err).details?.dispatch === 'notSent') {
          this.clearWrite();
          for (const part of parts) host.memory?.resolveDoor(part.pos);
        }
        throw err;
      }
    };
    try {
      const txn = await txnMgr!.run({
        epoch: ctx.epoch,
        dimension: ctx.dimension,
        signal: txnAbort.signal,
        mutationRecord: ctx.mutationRecord, softYieldSignal: ctx.softYieldSignal,
        writeCells: parts.map((p) => p.pos),
        timeoutMs: 1000,
        match,
        guard: () => { this.guard(); checkPlan(); },
        beforeSend: () => { this.guard(); checkPlan(); },
      }, send).finally(() => { txnDone = true; });
      if (pump) await pump;
      if (txn.dispatch === 'notSent') {
        this.clearWrite();
        for (const part of parts) host.memory?.resolveDoor(part.pos);
        stop('changed');
      }
      if (txn.effects === FX.CONFIRMED && txn.goalMet === true) {
        this.edits.opened++;
        this.clearWrite();
        for (const part of parts) host.memory?.resolveDoor(part.pos);
        return;
      }
      lateActive = Boolean(txn.fencedCells?.length);
      stop('unconfirmed_edit');
    } finally {
      txnDone = true;
      ctx.signal?.removeEventListener('abort', forwardAbort);
      if (pump) await (pump as Promise<void>).catch(() => {});
    }
  }
  async dig(pos: ExecutorVec3, expected: { name?: string } | undefined, checkSupport = () => {}, plannedTool?: string) {
    const { host, t, ctx } = this;
    // The driver still owns equipping and dispatch. Scope its shared tool
    // selector to this cut so a fast, nearly broken tool cannot win again.
    const admit = (item: PolicyItemLike | null | undefined) => !item || ((!plannedTool || item.name === plannedTool) &&
      miningDurability(item, item.name ? t.data?.itemsByName?.[item.name] : undefined) > miningWear(item));
    const isCleared = (b: ExecutorBlockLike) => Boolean(b.loaded && !b.fenced && !b.isHazard && !b.isWater && (b.isAir || !b.shapes.length));
    const check = (held = false, allowCleared = false, ownWrite: ExecutorVec3 | null = null) => {
      this.authorize('dig', pos, { ownWrite }); checkSupport();
      const before = t.at(pos);
      if (before.fenced) stop('write_fence');
      if (!before.loaded) stop('changed');
      if (isCleared(before)) {
        if (allowCleared) return 'already_cleared';
        stop('changed');
      }
      if (!breakable(before) || before.isHazard || before.isWater) stop('changed');
      const submerged = isEyeSubmerged(this.t, this.motion.eye());
      const cost: number = withMiningAdmission(admit, () => miningEstimate(host.miningCost, (b: ExecutorBlockLike) => toolAdmits(host, b, { held }), pos, before,
        { grounded: this.bot.entity.onGround !== false, submerged })) as number;
      if (!Number.isFinite(cost)) {
        if (expected && before.name !== expected.name) {
          const anyCost = miningEstimate(host.miningCost, (b: ExecutorBlockLike) => toolAdmits(host, b, { held: false }), pos, before,
            { grounded: this.bot.entity.onGround !== false, submerged });
          if (Number.isFinite(anyCost)) stop('changed');
        }
        stop('needs_tool');
      }
      const snap = host.toolSnapshot?.() ?? host.body?.toolSnapshot?.() ?? null;
      const invTools = this.bot?.inventory?.slots?.filter((i): i is ExecutorItemLike => Boolean(i && admit(i) && (parseToolInfo(i.name) || i.type != null || i.itemId != null))) ?? [];
      const snapTools = snap?.usableTools?.filter((i) => admit(i)) ?? [];
      const hasRealTools = Boolean(snapTools.length || invTools.length);
      const heldSlot = snap?.heldSlot ?? (Number.isInteger(this.bot?.quickBarSlot) ? 36 + this.bot.quickBarSlot! : this.bot?.heldItem?.slot);
      const toolContext = hasRealTools ? {
        items: snapTools.length ? snapTools : invTools,
        held: (snapTools.length ? snapTools : invTools).find((i) => heldSlot != null && i.slot === heldSlot) ?? (admit(this.bot?.heldItem) ? this.bot?.heldItem : null),
        effects: this.bot?.entity?.effects ?? {},
        helmet: this.bot?.inventory?.slots?.[5] ?? null,
      } : null;
      const useMockedCost = Boolean(host.miningCost || !hasRealTools);
      const quoteTerrain = ownWrite ? t.withoutWriteFences(key(ownWrite)) : t;
      const quoted = admitDigWithQuote({
        terrain: quoteTerrain,
        pose: {
          feet: this.pose()!,
          width: this.bot.entity.width ?? 0.6,
          height: this.bot.entity.height ?? 1.8,
          eyeHeight: this.bot.entity.eyeHeight ?? 1.62,
          onGround: this.bot.entity.onGround !== false,
          airSupply: this.motion.airSupply?.(),
          oxygenLevel: this.oxygenLevel(),
        },
        targetPos: pos,
        rawBlock: (() => {
          const rawB = host.rawBlock?.(pos);
          return rawB ? { ...rawB, harvestTools: rawB.harvestTools ?? undefined } : before;
        })(),
        toolContext,
        mockedCostMs: useMockedCost ? cost : null,
        worldProfile: host.worldProfile,
        dimension: ctx.dimension ?? host.dimension?.(),
        allowWater: this.spec.allowWater !== false,
        requireAirPocket: false,
        corridorCells: [cell(this.pose()!), pos],
        receiptTailMs: 180,
        airSupply: this.motion.airSupply?.(),
        oxygenLevel: this.oxygenLevel(),
      });
      if (!quoted.ok) {
        if (quoted.reason === 'no_pose' && !held && !host.cut && host.prepareDig) {
          // Allow prepareDig to move/adjust pose before final hit verification.
        } else if (quoted.reason !== 'no_pose' || held) {
          stop(quoted.reason ?? 'changed');
        }
      }
      return before;
    };
    if (this.edits.broken >= this.spec.maxBreak) stop('edit_budget');
    if (check(false, true) === 'already_cleared') return;
    const b = host.rawBlock(pos);
    if (!b) stop('changed');
    const mark = () => {
      const expectedPairs: Array<[string, (p: ServerBlockPacketLike) => boolean]> = [
        [key(pos), (p) => BROKEN_REPLACEMENT_BLOCKS.has(blockName(p)) && (p.stateId == null || p.stateId !== b.stateId)],
      ];
      const coupled = this.host.coupledDigCells?.(b, pos) ?? this.host.body.coupledDigCells?.(b, pos) ?? [];
      for (const cp of coupled) {
        const ck = key(cp);
        if (ck !== key(pos)) {
          expectedPairs.push([ck, (p) => BROKEN_REPLACEMENT_BLOCKS.has(blockName(p))]);
        }
      }
      this.markWrite('dig', pos, expectedPairs);
    };
    try {
      if (host.cut) {
        const wasLocked = Boolean(this.host.verifier?.isWriteLocked?.(key(pos)));
        await withMiningAdmission(admit, () => host.cut!(b, pos, (p) => {
          const own = !wasLocked && key(p) === key(pos) ? p : null;
          if (key(p) !== key(pos)) this.authorize('dig', p, { ownWrite: own });
          check(true, false, own); mark(); this.inputsSent++;
        }, ctx));
      } else {
        // Simulated bodies use the same evidence and synchronous send boundary.
        await host.prepareDig?.(b); this.guard();
        const hit = this.hit('dig', pos);
        if (!hit) stop('no_pose');
        await this.aim(new Vec3(hit.point.x, hit.point.y, hit.point.z));
        await host.verifier!.verifyDig({
          epoch: ctx.epoch ?? host.body.epoch,
          pos,
          prevStateId: b.stateId,
          signal: ctx.signal,
          mutationRecord: ctx.mutationRecord,
          receiptScope: (p) => this.receiptScope(p),
          beforeSend: () => {
            check(true, false, pos);
            const live = host.rawBlock(pos);
            if (!live || !this.hit('dig', pos, { witness: hit })) stop('no_pose');
            return live;
          },
        }, (live) => { mark(); const sent = host.sendDig?.(live, hit); if (sent !== false) this.markInput(); return sent; });
      }
    } catch (err: unknown) {
      const e = asExecutorErr(err);
      if (e.details?.dispatch === 'notSent') {
        this.clearWrite();
        if (e.code === 'OUT_OF_REACH') stop('no_pose');
      }
      if (!this.pendingWrite && e.details?.reason === 'pickaxe_tier') stop('needs_tool');
      throw err;
    }
    this.clearWrite(); this.edits.broken++; this.guard();
  }
  async pillar(pos: ExecutorVec3, material: string | undefined, recheck: (terrain?: ExecutorTerrainLike, ownWrite?: ExecutorVec3 | null) => void = () => {}) {
    const { ctx, host } = this, body = host.body;
    if (!material || body.authoritativeCount(material) < 1) stop('missing_scaffold');
    const cur = this.t.at(pos);
    if (this.edits.placed >= this.spec.maxPlace || !cur.loaded || cur.fenced || !(cur.isAir || cur.isReplaceable) || cur.isWater || cur.isHazard) stop('changed');
    this.authorize('place', pos, { allowReplaceable: true });
    const packet = {
      pos, block: material, epoch: ctx.epoch,
      pose: { stand: pos, support: offset(pos, 0, -1, 0), face: offset(pos, 0.5, 0.0001, 0.5), jumping: true },
    };
    const revision = this.corrections, validate = (terrain: ExecutorTerrainLike = this.t, ownWrite: ExecutorVec3 | null = null) => {
      const at = cell(this.pose()!);
      if (this.corrections !== revision) stop('correction');
      if (at.x !== pos.x || at.z !== pos.z) stop('no_pose');
      recheck(terrain, ownWrite);
    };
    validate();
    let release: (() => void) | undefined | null;
    try {
      if (body.preparePlacement) {
        try { release = await body.preparePlacement(packet, ctx); }
        catch (err: unknown) {
          const e = asExecutorErr(err);
          if (e.code !== 'OUT_OF_REACH' || e.details?.dispatch !== 'notSent') throw err;
          // The jump ran, but no placement was sent. Replan from a settled pose.
          const jumped = e.details.jumpDispatched || this.bot.entity.onGround === false;
          this.clear();
          if (jumped) { this.inputsSent++; await this.settleParkour(); }
          stop('no_pose');
        }
        this.inputsSent++;
      }
      const prepT = (typeof host.terrainForPrepared === 'function' ? host.terrainForPrepared(packet) : null) ?? this.t;
      const before = body.authoritativeCount(material);
      if (before < 1) stop('missing_scaffold');
      this.authorize('place', pos, { terrain: prepT, allowReplaceable: true, ownWrite: pos });
      const liveCur = prepT.at(pos);
      if (!liveCur.loaded || liveCur.isWater || liveCur.isHazard || this.occupied(pos)) stop('changed');
      let started = 0;
      const receipt = verifyPlacement(body, host.verifier!, packet, ctx, {
        receiptScope: (p: ServerBlockPacketLike) => this.receiptScope(p),
        authorize: () => {
          this.authorize('place', pos, { terrain: prepT, allowReplaceable: true, ownWrite: pos });
          validate(prepT, pos); this.markWrite('place', pos, [[key(pos), asBlock(prepT.describe(material))]]);
          this.inputsSent++; started = this.now();
        },
      });
      release?.(); release = null; await receipt;
      this.clearWrite(); this.edits.placed++;
      ctx.onPlaceConfirm?.(Math.max(0, this.now() - started));
      this.guard();
    } catch (err: unknown) {
      if (asExecutorErr(err).details?.dispatch === 'notSent') this.clearWrite();
      throw err;
    } finally { release?.(); }
  }
  async placeFoothold(edge: ExecutorEdgeLike, from: LocoStance, checkPlan: () => void) {
    const { ctx, host } = this, { body } = host, { pos, support } = edge.foothold!, material = edge.material!;
    const validate = (t: ExecutorTerrainLike = this.t, ownWrite: ExecutorVec3 | null = null) => {
      checkPlan();
      if (this.edits.placed >= this.spec.maxPlace) stop('edit_budget');
      if (body.authoritativeCount(material) < 1) stop('missing_scaffold');
      this.authorize('place', pos, { terrain: t, ownWrite, foothold: true });
      const quote = shoreFoothold(t, from, pos, WorldGeometry.pose(this.bot.entity), {
        airSupply: this.motion.airSupply(), oxygenLevel: this.oxygenLevel(),
        receiptMs: host.memory?.placeConfirmTailMs ?? 250,
      });
      if (!quote || key(quote.hit.support) !== key(support) || this.occupied(edge, from)) stop('no_pose');
      return quote.hit;
    };
    const hit = validate();
    const packet = {
      pos, block: material, epoch: ctx.epoch, dimension: ctx.dimension,
      allowSupport: (_target: ExecutorVec3, p: ExecutorVec3) => key(p) === key(support),
      pose: { stand: from, support, face: hit.point, jumping: false },
    };
    let release: (() => void) | undefined, started = 0;
    try {
      release = await body.preparePlacement!(packet, ctx);
      const t = host.terrainForPrepared?.(packet) ?? this.t;
      await verifyPlacement(body, host.verifier!, packet, ctx, {
        receiptScope: (p: ServerBlockPacketLike) => this.receiptScope(p),
        authorize: () => {
          validate(t, pos);
          this.markWrite('place', pos, [[key(pos), asBlock(t.describe(material))]]);
          this.inputsSent++; started = this.now();
        },
      });
      this.clearWrite(); this.edits.placed++;
      ctx.onPlaceConfirm?.(Math.max(0, this.now() - started));
    } catch (err: unknown) {
      if (asExecutorErr(err).details?.dispatch === 'notSent') this.clearWrite();
      throw err;
    } finally { release?.(); }
  }
  bridgeView(excludedLocks: Set<string> | null = null) {
    const terrain = excludedLocks?.size ? this.t.withoutWriteFences(excludedLocks).cached() : this.t.cached();
    return new NavigationMovements({
      terrain, spec: this.spec, goal: this.ctx.goal,
      lockedCells: this.host.verifier ? { has: (k: string) => Boolean((!excludedLocks?.has(k) && this.host.verifier!.isWriteLocked?.(k)) || this.host.verifier!.uncertainCells?.has(k)) } : undefined,
      entities: new EntityIndex(this.bot.entities, this.bot.entity), worldProfile: this.host.worldProfile,
      dimension: this.ctx.dimension, blockPolicy: this.host.blockPolicy, bridgeSupply: scaffoldSupply(this.host, naturalScaffolds),
    });
  }
  bridgeMotion(nextBack = false) {
    return { nextBack, jumpQueued: this.bot.jumpQueued, mounted: !!this.bot.vehicle };
  }
  async approachSide(m: BridgeMacroLike) {
    const { bot } = this, e = bot.entity, p = this.pose()!, revision = this.corrections;
    await this.aim(new Vec3(p.x - m.dx, p.y + (e.eyeHeight ?? 1.62), p.z - m.dz));
    for (let i = 0; i < 60; i++) {
      this.guard();
      if (this.corrections !== revision) stop('correction');
      const brake = edgeBrake(this.t, m, e, this.bridgeMotion());
      if (!brake.safe) {
        if (!this.t.at(m.cells[0]).isAir) stop('changed');
        stop('no_pose');
      }
      if (brake.ready) return;
      // A backward key can survive multiple synchronous catch-up physics ticks
      // in Mineflayer. Disarm it on the very first frame, not on Promise resume.
      const back = !brake.visible && !brake.coastVisible && edgeBrake(this.t, m, e, this.bridgeMotion(true)).safe;
      const release = () => this.control('back', false);
      if (back) { this.bot.once('physicsTick', release); this.control('back', true); }
      try { await this.tick(); }
      finally { if (back) { this.bot.off('physicsTick', release); release(); } }
    }
    stop('no_pose');
  }
  // Ordinary placement is free to re-equip the first matching item, and to
  // release its own sneak key. A bridge owns both until it leaves the lip.
  // Reuse the driver's dual-eye face check and its single no-look Mineflayer
  // dispatch, binding the *already equipped* hand to this exact witness.
  async prepareHeldBridge(packet: {
    pos: ExecutorVec3;
    allowSupport: (target: ExecutorVec3, support: ExecutorVec3) => boolean;
    pose: { support: ExecutorVec3 };
  }) {
    const { body, rawBlock } = this.host, { bot } = this;
    const observe = (witness?: unknown) => body.placeHit!(packet.pos, bot, packet.allowSupport, true, witness);
    const hit = observe();
    if (!hit) stop('no_pose');
    const vec = (p: ExecutorVec3) => new Vec3(p.x, p.y, p.z);
    await this.aim(vec(hit.point));
    return () => {
      const live = observe(hit), support = live && (rawBlock ? rawBlock(live.support) : body.rawBlock?.(live.support));
      if (!support || key(support.position) !== key(packet.pose.support) ||
          key(offset(support.position, live.normal.x, live.normal.y, live.normal.z)) !== key(packet.pos)) stop('no_pose');
      return () => {
        this.guard();
        const sent = bot._genericPlace!(support, vec(live.normal), { forceLook: 'ignore', swingArm: 'right', delta: vec(live.delta) });
        if (sent !== false) this.markInput();
        return sent;
      };
    };
  }
  async bridgeStep(
    edge: ExecutorEdgeLike,
    from: LocoStance,
    checkPlan: () => void,
    { keepBridgeBrake = false }: { keepBridgeBrake?: boolean } = {},
  ) {
    const { host, ctx, bot } = this, { body } = host, m = edge.bridge!, pos = m.cells[0], cap = m.stage === 'cap';
    const budget = () => this.spec.maxPlace - this.edits.placed;
    const native = typeof body.placeHit === 'function' && typeof bot._genericPlace === 'function';
    const validate = (held = false, reservedCells: readonly ExecutorVec3[] | null = null) => {
      this.guard();
      checkPlan();
      if ((!native && !body.preparePlacement) || !Number.isInteger(body.authoritativeInventorySeq?.())) stop('missing_scaffold');
      if (budget() < m.cells.length) stop('edit_budget');
      const ownSet = reservedCells ? new Set(reservedCells.map(key)) : null;
      const view = this.bridgeView(ownSet), current = checkBridge(view, m, budget());
      if (!current) {
        const denied = view.failureInfo()?.[0];
        if (denied) stop(denied);
        if (m.cells.some((c) => view.lockedCells?.has(key(c)) || (!ownSet?.has(key(c)) && view.terrain.isWriteFenced?.(c)) || view.terrain.at(c).fenced))
          stop('write_fence');
        stop('changed');
      }
      for (const c of m.cells) this.authorize('place', c, { terrain: view.terrain as ExecutorTerrainLike, allowReplaceable: false, ownWrite: ownSet?.has(key(c)) ? c : null });
      if (held && !view.bridgeSupply.some((s: { held?: boolean; material?: string; count: number }) => s.held && s.material === m.material && s.count >= m.cells.length))
        stop('missing_scaffold');
      return current;
    };
    if (cap && (!this.confirmedBase || key(this.confirmedBase.cells[0]) !== key(m.support))) stop('changed');
    const initial = validate(), p = this.pose()!;
    if (key(cell(p)) !== key(from) || bot.entity.onGround !== true) stop('no_pose');
    const alreadyBraked = this.bridgeBrake;
    this.bridgeCarry = false;
    this.bridgeBrake = true; this.clear();
    if (!cap && this.spec.maxBreak > this.edits.broken) {
      const clearCells = collectBridgeClearanceCells(this.t, from, edge);
      const checkStandingSupport = () => {
        checkPlan();
        if (this.t.surfaceAt(from) !== from.y || bot.entity.onGround === false) stop('changed');
      };
      for (const clearPos of clearCells) {
        if (this.edits.broken >= this.spec.maxBreak) break;
        const b = this.t.at(clearPos);
        if (b.loaded && !b.fenced && !b.isAir && !b.isWater && !b.isHazard) {
          await this.dig(clearPos, { name: b.name }, checkStandingSupport);
        }
      }
    }
    // A stationary spawn frame can have zero Y velocity before the first
    // gravity collision. Wait on the old bank, with no horizontal input.
    const v = bot.entity.velocity;
    if (!alreadyBraked && v?.y === 0 && v.x === 0 && v.z === 0 && Math.hypot(p.x - from.x - 0.5, p.z - from.z - 0.5) <= STOP_XZ) {
      await this.tick();
      if (!bot.entity.onGround) await this.tick();
      const stCheck = this.stance();
      if (!stCheck || key(stCheck) !== key(from)) stop('no_pose');
    }
    if (cap ? !settledBridgeGround(this.t, bot.entity, this.bridgeMotion()) :
        !edgeBrake(this.t, m, bot.entity, this.bridgeMotion()).safe) stop('no_pose');
    const held = () => scaffoldSupply(host, naturalScaffolds).some((s: { held?: boolean; material?: string; count: number }) => s.held && s.material === m.material && s.count >= m.cells.length);
    if (!held()) {
      const item = initial.slot != null ? bot.inventory.slots[initial.slot] : null;
      if (item && body.equip && ctx.wait) await body.equip(item, { ...ctx, bot });
      else if (body.equipItem && m.material) await body.equipItem({ item: m.material, destination: 'hand' }, ctx);
      else stop('missing_scaffold');
      this.guard();
    }
    if (!held()) stop('missing_scaffold');
    if (!cap) await this.approachSide(m);
    const allowSupport = (_target: ExecutorVec3, support: ExecutorVec3) => key(support) === key(m.support);
    const liveHit = (): { point: ExecutorVec3 } | null => {
      if (!cap) {
        const brake = edgeBrake(this.t, m, bot.entity, this.bridgeMotion());
        return brake.ready && brake.hit ? brake.hit : null;
      }
      const { position: posNow, velocity: velNow } = bot.entity;
      const vx = velNow?.x ?? 0, vz = velNow?.z ?? 0;
      if (!settledBridgeGround(this.t, bot.entity, this.bridgeMotion()) || Math.abs(posNow.y - from.y) > 0.01 || Math.hypot(vx, vz) > 0.025 ||
          Math.hypot(posNow.x - from.x - 0.5, posNow.z - from.z - 0.5) > STOP_XZ) return null;
      return this.hit('place', pos, { allowSupport });
    };
    const hit = liveHit();
    if (!hit) {
      if (!this.t.at(pos).isAir) stop('changed');
      stop('no_pose');
    }
    const packet = {
      pos, block: m.material, epoch: ctx.epoch, dimension: ctx.dimension, allowSupport,
      pose: { stand: from, support: m.support, face: hit.point, jumping: false },
    };
    const revision = this.corrections;
    let release: (() => void) | undefined, prepareInput: (() => () => unknown) | undefined, started = 0, verifying = false;
    try {
      if (native) prepareInput = await this.prepareHeldBridge(packet);
      else release = await body.preparePlacement!(packet, ctx);
      this.guard();
      verifying = true;
      const r = await verifyPlacement(body, host.verifier!, packet, ctx, {
        receiptScope: (pkt: ServerBlockPacketLike) => this.receiptScope(pkt),
        prepareInput,
        authorize: () => {
          validate(true, m.cells);
          if (revision !== this.corrections || !liveHit() || this.occupied(pos)) stop('no_pose');
          this.markWrite('place', pos, [[key(pos), asBlock(this.t.describe(m.material))]], ctx.dimension);
          this.inputsSent++; this.watch.pause(); started = this.now();
        },
      });
      if (r?.confirmed !== true || r.effects !== 'confirmed') stop('unconfirmed_edit');
      this.clearWrite(); this.edits.placed++;
      (this.confirmedBridgeCells ??= []).push(xyz(pos));
      ctx.onPlaceConfirm?.(Math.max(0, this.now() - started));
    } catch (err: unknown) {
      const e = asExecutorErr(err);
      if (e.details?.dispatch === 'notSent') this.clearWrite();
      else if (verifying && (this.pendingWrite || e.code === 'UNCONFIRMED_EFFECT' || e.reason === 'unconfirmed_edit')) {
        this.pendingWrite ??= { action: 'place', pos: xyz(pos), epoch: ctx.epoch, dimension: ctx.dimension };
        this.bridgeInDoubt = true;
        stop('unconfirmed_edit');
      }
      throw err;
    } finally { try { release?.(); } finally { this.clear(); } }
    this.guard();
    if (revision !== this.corrections || !bridgeAfterReceipt(this.bridgeView(), m, budget())) stop('changed');
    if (m.primitive === 'StairBridge' && !cap) this.confirmedBase = m;
    if (cap) {
      this.confirmedBase = null;
      this.bridgeBrake = false; this.clear(); // Both cells are paid for, and the cap is live.
      try { if (!(await this.travel(edge, from))) stop('changed'); } finally { this.clear(); }
    } else {
      // For a stair base, this is a retraction to the OLD support, not a step
      // onto the new base. Cap clearance is checked again from the settled pose.
      if (!(await this.travel({ ...edge, stopXz: 0.075, motion: 'walk' }, from))) stop('changed');
      this.clear();
      for (let n = 0; n < 4 && Math.hypot(bot.entity.velocity?.x ?? 0, bot.entity.velocity?.z ?? 0) > 0.025; n++) await this.tick();
      const stAfter = this.stance();
      if (!stAfter || key(stAfter) !== key(edge)) stop('changed');
      if (keepBridgeBrake && m.primitive === 'BridgeAcross') {
        this.bridgeCarry = true;
      } else {
        this.bridgeCarry = false;
        this.bridgeBrake = false;
      }
      this.clear();
    }
  }
  async travel(edge: ExecutorEdgeLike, from: LocoStance): Promise<boolean> {
    if (this.pendingWrite) stop('unconfirmed_edit');
    if (edge.waterLanding) {
      const occupied = this.entities();
      const blocked = (a: ExecutorVec3, b: ExecutorVec3) => occupied.occupies(b, a);
      if (!naturalWaterLanding(this.t, from, edge, { waterDrop: this.spec.waterDrop, oxygenLevel: this.oxygenLevel(), blocked })) stop('changed');
    }
    if (this.host.advanceVoxel) {
      if (edge.stairJump && !jumpCorridor(this.t, from, edge)) stop('changed');
      this.guard(); this.host.advanceVoxel(edge); this.markInput();
      const st = this.stance();
      return Boolean(st && key(st) === key(edge));
    }
    return this.motion.travel(edge, from);
  }
  async followWater(
    edges: readonly ExecutorEdgeLike[],
    from: LocoStance,
    opts: FollowWaterOptions = {}
  ): Promise<{ reached?: boolean; reason?: string; index?: number }> {
    return followWaterPath(this, edges, from, { ...opts, onPendingWrite: stop });
  }
  async recover(from: ExecutorVec3, to: ExecutorVec3 | null | undefined): Promise<boolean> {
    if (this.pendingWrite || this.bridgeBrake || typeof this.bot.setControlState !== 'function') return false;
    this.clear();
    const p = this.pose()!, c = cell(p);
    const floor = this.t.surfaceAt(c);
    if (floor === null || Math.abs(floor - p.y) > 0.12 || this.bot.entity.onGround === false) return false;
    // Bias toward the cell centre; only side-step onto a known level support.
    const dx = to ? to.x - from.x : 0, dz = to ? to.z - from.z : 0;
    const side = to && Math.abs(dx) + Math.abs(dz) === 1 ? offset(from, -dz, 0, dx) : null;
    const canSide = side && this.t.surfaceAt(side) === from.y &&
      this.t.canStepBetween(from, side) && !this.occupied(side);
    const dest = canSide ? side : c;
    this.emitTrace('nav.local_repair', {
      level: 'info',
      ok: true,
      reason: 'recover_step',
      detail: { from: from ? xyz(from) : null, to: to ? xyz(to) : null, dest: xyz(dest), sideStep: Boolean(canSide) },
    });
    await this.aim(targetPoint(dest, 1.62));
    const fwd = Math.hypot(dest.x + 0.5 - p.x, dest.z + 0.5 - p.z) > 0.08;
    const jmp = this.t.hasBodyClearance(c, p.y + 1.25);
    this.bot.setControlState('forward', fwd);
    this.bot.setControlState('jump', jmp);
    if (fwd || jmp) this.inputsSent++;
    try { await this.sleep(100); } finally { this.clear(); }
    return true;
  }
  async step(
    edge: ExecutorEdgeLike,
    from: LocoStance,
    material: string | undefined,
    checkPlan = () => {},
    opts: { clearBefore?: boolean; clearAfter?: boolean; keepBridgeBrake?: boolean; keepWaterBuoyancy?: boolean } = {}
  ) {
    if (this.pendingWrite) stop('unconfirmed_edit');
    if (!edge.bridge && (this.bridgeBrake || this.bridgeCarry)) {
      this.bridgeCarry = false;
      this.bridgeBrake = false;
      this.clear();
    }
    const hasEdit = Boolean(edge.bridge || edge.toUse?.length || edge.toBreak?.length || edge.toPlace?.length);
    const isDescend = edge.motion === 'swim_down' || edge.motion === 'dive';
    const keepBuoy = Boolean(opts.keepWaterBuoyancy && !hasEdit && !edge.parkour && !isDescend);
    const clearBefore = opts.clearBefore !== false || hasEdit || Boolean(edge.parkour) || edge.medium !== from.medium;
    const clearAfter = opts.clearAfter !== false || hasEdit || Boolean(edge.parkour);
    if (clearBefore) this.clear(keepBuoy ? { keepWaterBuoyancy: true, descend: false } : undefined);
    this.guard();
    checkPlan();
    if (edge.bridge) return this.bridgeStep(edge, from, checkPlan, { keepBridgeBrake: opts.keepBridgeBrake });
    if (edge.parkour) {
      if (!this.spec.allowParkour || (edge.parkour.kind === 'vault' && !this.spec.allowSprintJump) ||
          this.host.advanceVoxel || !this.bot.physics?.simulatePlayer) stop('changed');
      const reason = await this.motion.crossParkour(edge.parkour);
      if (reason) {
        this.emitTrace('nav.replan_trigger', {
          level: 'info',
          ok: false,
          reason: `parkour_${reason}`,
          detail: { from: from ? xyz(from) : null, edge: xyz(edge) },
        });
        if (reason !== 'interrupted') {
          await this.settleParkour();
        }
        stop(reason);
      }
      return;
    }
    if (this.occupied(edge, from)) {
      for (let i = 0; i < 6 && this.occupied(edge, from); i++) await this.tick();
      if (this.occupied(edge, from)) {
        this.emitTrace('nav.replan_trigger', {
          level: 'info',
          ok: false,
          reason: 'blocked_entity',
          detail: { from: from ? xyz(from) : null, edge: xyz(edge) },
        });
        stop('blocked_entity');
      }
    }
    if (edge.primitive === 'diagonal' &&
        !groundCorridor(this.t, { ...this.pose()!, y: from.y }, stanceCenter(edge))) stop('changed');
    let shaftSafe: ((view?: ExecutorTerrainLike) => boolean) | undefined;
    let settledOverShaft: (() => boolean) | undefined;
    if (edge.motion === 'lower_shaft') {
      const cut = edge.toBreak![0], t = this.t, post = t.withChanges(new Map([[key(cut), t.describe('air')]]));
      const blocked = (a: ExecutorVec3, b: ExecutorVec3) => this.entities().blocksSweep(a, b);
      shaftSafe = (view = post) => Boolean(shaftExit(view, from, blocked, edge.outlet));
      if (!shaftSafe()) stop('changed');
      const aim = stanceCenter(from);
      settledOverShaft = () => {
        const pose = this.pose()!, v = this.bot.entity.velocity;
        return Math.hypot(pose.x - aim.x, pose.z - aim.z) <= 0.15 && Math.hypot(v?.x ?? 0, v?.z ?? 0) <= 0.03;
      };
      if (!settledOverShaft()) {
        if (!(await this.motion.recenter(from))) stop('no_pose');
      }
    }
    const support = () => {
      checkPlan();
      if (shaftSafe && settledOverShaft && (!settledOverShaft() || !shaftSafe())) stop('changed');
      if (from.medium === 'water') {
        if (!this.t.at(from).isWaterVolume || !this.t.hasBodyClearance(from) ||
            (edge.support && !this.t.at(edge.support).isSolidFloor)) stop('changed');
      } else if (this.t.surfaceAt(from) !== from.y || this.bot.entity.onGround === false ||
          (edge.support && !this.t.at(edge.support).isSolidFloor)) stop('changed');
    };
    for (const pos of edge.toUse ?? []) await this.open(pos, checkPlan);
    for (const pos of edge.toBreak ?? []) await this.dig(pos, edge.expected?.get(key(pos)), support, edge.digTools?.get(key(pos)));
    if (edge.foothold) await this.placeFoothold(edge, from, checkPlan);
    else for (const pos of edge.toPlace ?? []) await this.pillar(pos, material, (t = this.t, ownWrite = null) => {
      checkPlan();
      const below = t.at(offset(pos, 0, -1, 0));
      if (!below.loaded || below.fenced || !below.isSolidFloor || below.maxY !== 1 ||
          below.isIce || below.isHazard || below.isWater) stop('changed');
      const atPos = t.at(pos);
      if (!atPos.loaded || atPos.fenced || atPos.isHazard || atPos.isWater || atPos.isPointedDripstone ||
          !(atPos.isAir || atPos.isReplaceable)) stop('changed');
      const above1 = t.at(offset(pos, 0, 1, 0)), above2 = t.at(offset(pos, 0, 2, 0));
      if (!above1.loaded || !above2.loaded || above1.fenced || above2.fenced ||
          above1.isWater || above2.isWater || above1.isHazard || above2.isHazard ||
          above1.isPointedDripstone || above2.isPointedDripstone ||
          t.obstacles(t.bodyBox(pos, pos.y + 1.05)).length) stop('changed');
      this.authorize('place', pos, { terrain: t, allowReplaceable: true, ownWrite });
      if (this.host.body.authoritativeCount(material!) < 1) stop('missing_scaffold');
      if (this.spec.maxPlace - this.edits.placed < 1) stop('edit_budget');
    });
    checkPlan();
    if (shaftSafe && !shaftSafe(this.t)) stop('changed');
    // A dig receipt can legitimately be water or lava. Never walk into it on faith.
    const live = this.t.at(edge);
    if (!live.loaded || live.isHazard || (!this.spec.allowWater && live.isWater) ||
        !this.t.hasBodyClearance(edge) || edge.boxes?.some((box) => this.t.obstacles(box).length)) stop('changed');
    let succeeded = false;
    try {
      const revision = this.corrections;
      if (!(await this.travel(edge, from))) {
        const failReason = revision !== this.corrections ? 'correction' : this.motion.hazard() ? 'hazard_transition' : 'stuck';
        this.emitTrace('nav.replan_trigger', {
          level: 'info',
          ok: false,
          reason: failReason,
          detail: { from: from ? xyz(from) : null, edge: xyz(edge) },
        });
        stop(failReason);
      }
      succeeded = true;
    } finally {
      if (!succeeded || clearAfter) {
        this.clear(keepBuoy && (!succeeded || edge.medium === 'water') ? { keepWaterBuoyancy: true, descend: false } : undefined);
      }
    }
  }
}
