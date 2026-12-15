import { Vec3 } from 'vec3';
import { setTimeout as delay } from 'node:timers/promises';
import { ContractError, ERROR_CODES as E } from '../../contracts/index.js';
import { resolveDoubleChestPartnerFromProps } from '../../policy/index.js';
import { groundCorridor, jumpCorridor, sweptBodyClear } from './corridor.js';
import { executeBridgeStep } from './executor-bridge.js';
import { executeDig, executeOpen, executePillar, executePlaceFoothold } from './executor-edits.js';
import {
  NavigationStop,
  blockName,
  checkSnapshotChanged,
  doorUseCells,
  inCorridor,
  stop,
  targetPoint,
  xyz,
  type BridgeMacroLike,
  type ChangeRecord,
  type ExecutorActionHost,
  type ExecutorBlockLike,
  type ExecutorBlockPolicyLike,
  type ExecutorBodyLike,
  type ExecutorBotLike,
  type ExecutorContextLike,
  type ExecutorCorridorHandle,
  type ExecutorEdgeLike,
  type ExecutorEdits,
  type ExecutorHostLike,
  type ExecutorItemLike,
  type ExecutorPendingWrite,
  type ExecutorSpecLike,
  type ExecutorTerrainLike,
  type ExecutorVec3,
  type ExecutorVerifierLike,
  type GeometryHitOpts,
  type GeometryMode,
  type ServerBlockPacketLike,
  type SettledEditEntry,
  type SnapshotPlanLike,
  type TerrainCellDesc,
} from './executor-types.js';
import { Locomotion, type LocoStance } from './locomotion.js';
import { EntityIndex, naturalWaterLanding, safeClearance, shaftExit } from './route-policy.js';
import { stanceCenter } from './stance-graph.js';
import { StallDetector, StuckWatchdog } from './stuck-watchdog.js';
import { cell, key, offset } from './terrain.js';
import { followWater as followWaterPath, isMagmaColumnHazard, type FollowWaterOptions } from './water-locomotion.js';
import { WorldGeometry } from './work-geometry.js';

export { NavigationStop, doorUseCells };
export type {
  BridgeMacroLike,
  ChangeRecord,
  ExecutorBlockLike,
  ExecutorBlockPolicyLike,
  ExecutorBodyLike,
  ExecutorBotLike,
  ExecutorContextLike,
  ExecutorCorridorHandle,
  ExecutorEdgeLike,
  ExecutorEdits,
  ExecutorHostLike,
  ExecutorItemLike,
  ExecutorPendingWrite,
  ExecutorSpecLike,
  ExecutorTerrainLike,
  ExecutorVec3,
  ExecutorVerifierLike,
  ServerBlockPacketLike,
  SnapshotPlanLike,
};

const SETTLED_EDIT_TTL_MS = 1500;
const NEIGHBOR_REACTION_TTL_MS = 800;

export class Executor implements ExecutorActionHost {
  host: ExecutorHostLike;
  spec: ExecutorSpecLike;
  ctx: ExecutorContextLike;
  edits: ExecutorEdits;
  bot: ExecutorBotLike;
  t: ExecutorTerrainLike;
  now: () => number;
  watch: StuckWatchdog;
  corrections: number;
  coalescedForcedMoves: number;
  _lastCorrectionTickSeq: number | null;
  _lastCorrectionPos: ExecutorVec3 | null;
  _lastCorrectionHazard: string | null;
  _lastCorrectionWriteSig: string | null;
  motion: Locomotion;
  tickSeq: number;
  inputsSent: number;
  changeSeq: number;
  changedCells: ChangeRecord[];
  index: EntityIndex;
  controls: Map<string, boolean>;
  pendingWrite: ExecutorPendingWrite | null;
  latchedControls: boolean;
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
    this.corrections = 0; this.coalescedForcedMoves = 0;
    this._lastCorrectionTickSeq = null;
    this._lastCorrectionPos = null;
    this._lastCorrectionHazard = null;
    this._lastCorrectionWriteSig = null;
    this.motion = new Locomotion(this);
    this.tickSeq = 0; this.inputsSent = 0;
    this.changeSeq = 0; this.changedCells = []; this.index = new EntityIndex(); this.controls = new Map();
    this.pendingWrite = null;
    this.latchedControls = Boolean(host.sleep || this.bot.physics);
    this._lastTracedPlanSeq = new WeakMap();
  }

  emitTrace(
    event: string,
    { level = 'info', ok = null, reason = null, detail = null }: {
      level?: string; ok?: boolean | null; reason?: string | null; detail?: Record<string, unknown> | null;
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
      if (this.tickSeq === before) this.physicsTick();
      this.guard(); return;
    }
    if (!this.latchedControls) return this.sleep(40);
    const { bot, ctx: { signal } } = this;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer); bot.off('physicsTick', onTick); signal?.removeEventListener('abort', done); resolve();
      };
      const onTick = () => { this.physicsTick(); done(); };
      const effDeadline = typeof this.ctx.getDeadlineMs === 'function' ? this.ctx.getDeadlineMs() : (this.ctx.deadlineMs ?? Infinity);
      const timer = setTimeout(done, Math.min(100, Math.max(1, effDeadline - this.now())));
      bot.once('physicsTick', onTick);
      signal?.addEventListener('abort', done, { once: true });
      if (signal?.aborted) done();
    });
    this.guard();
  }

  physicsTick() { this.tickSeq++; }

  async settleLanding() {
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

  canKeepWaterBuoyancy(descend = false, allowTimeoutAbort = false): boolean {
    const signalReason = this.ctx.signal?.reason;
    const timeoutOnlyAbort = Boolean(
      allowTimeoutAbort &&
      this.ctx.signal?.aborted &&
      typeof signalReason === 'object' && signalReason !== null &&
      (signalReason as { code?: unknown }).code === E.TIMEOUT,
    );
    if (
      descend || this.bridgeBrake || this.pendingWrite ||
      (this.ctx.signal?.aborted && !timeoutOnlyAbort) || this.ctx.softYieldSignal?.aborted ||
      this.host.body?.stopLatch?.halted || this.bot.vehicle
    ) return false;
    const p = this.pose();
    if (!p) return false;
    const wc = this.motion.waterCell(p);
    if (!wc || !this.t.at(wc).isWaterVolume) return false;
    if (this.t.at(offset(wc, 0, 1, 0)).isWaterVolume) return false;
    if (isMagmaColumnHazard(this.t, wc)) return false;
    const width = this.bot.entity.width ?? 0.6, height = this.bot.entity.height ?? 1.8;
    return this.t.obstacles(this.t.bodyBoxAt(offset(p, 0, 0.251, 0), width, height)).length === 0;
  }

  clear(opts?: { keepWaterBuoyancy?: boolean; descend?: boolean; allowTimeoutAbort?: boolean }) {
    if (this.bridgeBrake) {
      for (const k of ['forward', 'back', 'left', 'right', 'sprint', 'jump']) this.bot.setControlState(k, false);
      this.bot.setControlState('sneak', true);
      if (this.bot.jumpQueued) this.bot.jumpQueued = false;
      this.controls.clear(); this.controls.set('sneak', true);
      this.watch.pause();
      return;
    }
    if (opts?.keepWaterBuoyancy && this.canKeepWaterBuoyancy(Boolean(opts.descend), Boolean(opts.allowTimeoutAbort))) {
      for (const k of ['forward', 'back', 'left', 'right', 'sprint', 'sneak']) this.bot.setControlState(k, false);
      this.bot.setControlState('jump', true);
      this.controls.clear(); this.controls.set('jump', true);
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

  correct(meta?: { posDelta?: number | null; listenerCount?: number | null; tickSeq?: number | null }) {
    const pos = this.pose();
    const tickSeq = typeof meta?.tickSeq === 'number' && Number.isFinite(meta.tickSeq) ? meta.tickSeq : this.tickSeq;
    const hazard = this.motion.hazard() ?? null;
    const writeSig = this.pendingWrite ? `${this.pendingWrite.action}:${key(cell(this.pendingWrite.pos))}` : 'none';
    const prevPos = this._lastCorrectionPos;
    const posDelta = typeof meta?.posDelta === 'number' && Number.isFinite(meta.posDelta)
      ? meta.posDelta
      : (pos && prevPos ? Math.hypot(pos.x - prevPos.x, pos.y - prevPos.y, pos.z - prevPos.z) : null);
    const samePose = (!pos && !prevPos) || (posDelta !== null && posDelta <= 0.05);
    const sameTick = this._lastCorrectionTickSeq !== null && this._lastCorrectionTickSeq === tickSeq;
    if (sameTick && samePose && hazard === this._lastCorrectionHazard && writeSig === this._lastCorrectionWriteSig) {
      this.coalescedForcedMoves++;
      this._lastCorrectionPos = pos;
      return;
    }
    const prevCoalesced = this.coalescedForcedMoves;
    this.coalescedForcedMoves = 0;
    this._lastCorrectionTickSeq = tickSeq;
    this._lastCorrectionPos = pos;
    this._lastCorrectionHazard = hazard;
    this._lastCorrectionWriteSig = writeSig;
    this.corrections++;
    this.clear();
    const listenerCount = typeof meta?.listenerCount === 'number'
      ? meta.listenerCount
      : (typeof this.bot?.listenerCount === 'function' ? this.bot.listenerCount('forcedMove') : null);
    this.emitTrace('nav.replan_trigger', {
      level: 'warn', ok: false, reason: 'forced_move_correction',
      detail: {
        corrections: this.corrections,
        pos,
        tickSeq,
        ...(posDelta !== null ? { posDelta: Number(posDelta.toFixed(4)) } : {}),
        ...(listenerCount !== null ? { listenerCount } : {}),
        ...(prevCoalesced > 0 ? { prevCoalesced } : {}),
      },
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
    { ttlMs = SETTLED_EDIT_TTL_MS, dimension = this.ctx.dimension, stateId, settledName }: {
      ttlMs?: number; dimension?: string; stateId?: number; settledName?: string;
    } = {},
  ): void {
    const now = this.now();
    this._pruneSettledEdits(now);
    this.settledEdits.set(k, {
      epoch: this.ctx.epoch, dimension, predicate, expiresAt: now + ttlMs,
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
    const k = packet.pos && key(packet.pos), now = this.now();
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
        const exactSameState = settled.stateId !== undefined && typeof packet.stateId === 'number'
          ? packet.stateId === settled.stateId
          : settled.settledName !== undefined ? pktName === settled.settledName : true;
        if (now <= settled.expiresAt && epochOk && dimOk && exactSameState && settled.predicate(packet)) {
          if (settled.stateId === undefined && typeof packet.stateId === 'number') settled.stateId = packet.stateId;
          if (settled.settledName === undefined && pktName) settled.settledName = pktName;
          return true;
        }
        this.settledEdits.delete(k);
      }
    }
    this.invalidate(packet.pos, false, false, packet.stateId ?? undefined);
    return false;
  }

  invalidate(pos: ExecutorVec3 | null | undefined, column = false, load = false, stateId: number | undefined = undefined) {
    const change: ChangeRecord = { seq: ++this.changeSeq, pos, column, load, stateId };
    if (this.activeCorridor && inCorridor(change, this.activeCorridor.bounds)) {
      this.activeCorridor.hit = change.seq;
      if (!change.pos || !this.activeCorridor.checkGeometry?.(change)) {
        this.emitTrace('nav.replan_trigger', {
          level: 'info', ok: false, reason: 'corridor_changed',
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

  snapshotChanged(plan: SnapshotPlanLike, fromIndex = 0, ignoreCells?: ReadonlySet<string>): boolean {
    return checkSnapshotChanged(this, plan, fromIndex, ignoreCells);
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
      terrain?: ExecutorTerrainLike; allowReplaceable?: boolean; ownWrite?: string | ExecutorVec3 | null; foothold?: boolean;
    } = {},
  ) {
    this.guard();
    const k = key(pos), ownKey = ownWrite ? (typeof ownWrite === 'string' ? ownWrite : key(ownWrite)) : null;
    if ((k !== ownKey && this.host.verifier?.isWriteLocked?.(k)) || this.host.verifier?.uncertainCells?.has(k)) stop('write_fence');
    if (this.ctx.goal?.editExcluded?.(pos)) stop('changed');
    if (this.ctx.goal?.forbidsEdit?.(pos)) stop('zone_denied');
    const q = { worldProfile: this.host.worldProfile, dimension: this.ctx.dimension ?? this.host.dimension?.(), pos };
    const policy = this.host.blockPolicy;
    if (!policy) stop('zone_denied');
    const view = terrain ?? this.t;
    const cellBlock = view.at(pos);
    if (action === 'use') {
      if (!this.spec.allowOpenDoors) stop('zone_denied');
      const verdict = policy.checkUse({ ...q, actionKind: 'door', blockName: cellBlock?.name ?? null });
      if (!verdict.allowed) {
        const code = 'code' in verdict && typeof verdict.code === 'string' ? verdict.code : 'POLICY_DENIED';
        throw new ContractError(code, verdict.reason ?? 'Use denied');
      }
      return;
    }
    if (this.spec.mode === 'safe' && (action === 'dig'
      ? !safeClearance(cellBlock, { bank: Boolean(this.motion.waterCell()) })
      : !foothold)) stop('zone_denied');
    const isTargetEmpty = cellBlock.isAir === true;
    const isTargetReplaceable = Boolean(cellBlock.isReplaceable === true && !cellBlock.isWater && !cellBlock.isHazard && !cellBlock.isLava);
    const partnerPos = action === 'dig' ? resolveDoubleChestPartnerFromProps(cellBlock.name, cellBlock.properties, pos) : null;
    if (!policy.canEditForNavigation({ ...q, action, partnerPos, isTargetEmpty, isTargetReplaceable, allowReplaceable }).allowed) stop('zone_denied');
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
    dimension?: string,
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

  open(pos: ExecutorVec3, checkPlan = () => {}) { return executeOpen(this, pos, checkPlan); }
  dig(pos: ExecutorVec3, expected: { name?: string } | undefined, checkSupport = () => {}, plannedTool?: string) {
    return executeDig(this, pos, expected, checkSupport, plannedTool);
  }
  pillar(pos: ExecutorVec3, material: string | undefined, recheck?: (terrain?: ExecutorTerrainLike, ownWrite?: ExecutorVec3 | null) => void) {
    return executePillar(this, pos, material, recheck);
  }
  placeFoothold(edge: ExecutorEdgeLike, from: LocoStance, checkPlan: () => void) {
    return executePlaceFoothold(this, edge, from, checkPlan);
  }
  bridgeStep(edge: ExecutorEdgeLike, from: LocoStance, checkPlan: () => void, opts?: { keepBridgeBrake?: boolean }) {
    return executeBridgeStep(this, edge, from, checkPlan, opts);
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
    opts: FollowWaterOptions = {},
  ): Promise<{ reached?: boolean; reason?: string; index?: number }> {
    return followWaterPath(this, edges, from, { ...opts, onPendingWrite: stop });
  }

  async recover(from: ExecutorVec3, to: ExecutorVec3 | null | undefined): Promise<boolean> {
    if (this.pendingWrite || this.bridgeBrake || typeof this.bot.setControlState !== 'function') return false;
    this.clear();
    const p = this.pose();
    if (!p || this.bot.entity.onGround === false) return false;
    const c = cell(p), floor = this.t.surfaceAt(c);
    const settledHere = floor !== null && Math.abs(floor - p.y) <= 0.12;
    let dest: ExecutorVec3 | null = null, isSideStep = false, useSneakSnap = false;
    if (settledHere) {
      const dx = to ? to.x - from.x : 0, dz = to ? to.z - from.z : 0;
      const side = to && Math.abs(dx) + Math.abs(dz) === 1 ? offset(from, -dz, 0, dx) : null;
      const canSide = side && this.t.surfaceAt(side) === from.y && this.t.canStepBetween(from, side) && !this.occupied(side);
      dest = canSide ? side : c;
      isSideStep = Boolean(canSide);
    } else {
      let bestDist = Infinity;
      for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
          for (let dy = -1; dy <= 1; dy++) {
            const cand = { x: c.x + dx, y: c.y + dy, z: c.z + dz };
            const surf = this.t.surfaceAt(cand);
            if (surf === null || surf !== cand.y || Math.abs(cand.y - p.y) > 0.6) continue;
            if (!this.t.hasBodyClearance(cand, cand.y) || this.occupied(cand)) continue;
            const crestY = Math.max(p.y, cand.y);
            if (!sweptBodyClear(this.t, { x: p.x, y: crestY, z: p.z }, { x: cand.x + 0.5, y: crestY, z: cand.z + 0.5 }, { width: 0.5, height: 1.8, pad: 0 })) continue;
            const d = Math.hypot(cand.x + 0.5 - p.x, cand.z + 0.5 - p.z) + Math.abs(cand.y - p.y) * 0.5;
            if (d < bestDist) { bestDist = d; dest = cand; }
          }
        }
      }
      if (!dest) return false;
      useSneakSnap = true;
    }
    this.emitTrace('nav.local_repair', {
      level: 'info', ok: true, reason: useSneakSnap ? 'recover_sneak_snap' : 'recover_step',
      detail: { from: from ? xyz(from) : null, to: to ? xyz(to) : null, dest: xyz(dest), sideStep: isSideStep, sneakSnap: useSneakSnap },
    });
    await this.aim(targetPoint(dest, 1.62));
    const fwd = Math.hypot(dest.x + 0.5 - p.x, dest.z + 0.5 - p.z) > 0.08;
    const jmp = !useSneakSnap && this.t.hasBodyClearance(c, p.y + 1.25);
    if (useSneakSnap) this.bot.setControlState('sneak', true);
    this.bot.setControlState('forward', fwd);
    this.bot.setControlState('jump', jmp);
    if (fwd || jmp) this.inputsSent++;
    try { await this.sleep(useSneakSnap ? 120 : 100); } finally { this.clear(); }
    return true;
  }

  async step(
    edge: ExecutorEdgeLike,
    from: LocoStance,
    material: string | undefined,
    checkPlan = () => {},
    opts: { clearBefore?: boolean; clearAfter?: boolean; keepBridgeBrake?: boolean; keepWaterBuoyancy?: boolean } = {},
  ) {
    if (this.pendingWrite) stop('unconfirmed_edit');
    if (!edge.bridge && (this.bridgeBrake || this.bridgeCarry)) {
      this.bridgeCarry = false; this.bridgeBrake = false; this.clear();
    }
    const hasEdit = Boolean(edge.bridge || edge.toUse?.length || edge.toBreak?.length || edge.toPlace?.length);
    const isDescend = edge.motion === 'swim_down' || edge.motion === 'dive';
    const keepBuoy = Boolean(opts.keepWaterBuoyancy && !hasEdit && !isDescend);
    const clearBefore = opts.clearBefore !== false || hasEdit || edge.medium !== from.medium;
    const clearAfter = opts.clearAfter !== false || hasEdit;
    if (clearBefore) this.clear(keepBuoy ? { keepWaterBuoyancy: true, descend: false } : undefined);
    this.guard();
    checkPlan();
    if (edge.bridge) return this.bridgeStep(edge, from, checkPlan, { keepBridgeBrake: opts.keepBridgeBrake });
    if (this.occupied(edge, from)) {
      for (let i = 0; i < 6 && this.occupied(edge, from); i++) await this.tick();
      if (this.occupied(edge, from)) {
        this.emitTrace('nav.replan_trigger', {
          level: 'info', ok: false, reason: 'blocked_entity',
          detail: { from: from ? xyz(from) : null, edge: xyz(edge) },
        });
        stop('blocked_entity');
      }
    }
    if (edge.primitive === 'diagonal' && !groundCorridor(this.t, { ...this.pose()!, y: from.y }, stanceCenter(edge))) stop('changed');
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
      if (!settledOverShaft() && !(await this.motion.recenter(from))) stop('no_pose');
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
    const live = this.t.at(edge);
    if (!live.loaded || live.isHazard || (!this.spec.allowWater && live.isWater) ||
        !this.t.hasBodyClearance(edge) || edge.boxes?.some((box) => this.t.obstacles(box).length)) stop('changed');
    let succeeded = false;
    try {
      const revision = this.corrections;
      if (!(await this.travel(edge, from))) {
        const failReason = revision !== this.corrections ? 'correction' : this.motion.hazard() ? 'hazard_transition' : 'stuck';
        this.emitTrace('nav.replan_trigger', {
          level: 'info', ok: false, reason: failReason,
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
