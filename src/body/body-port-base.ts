import { EventEmitter } from 'node:events';
import { BlockWritePolicy, isHostileEntity, isNonCombatEntity, isPlayerEntity } from '../policy/index.js';
import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX, validateCapabilityArgs } from '../contracts/index.js';
import { scanAround } from './scan-around.js';
import { PlacementVerifier } from './placement-verifier.js';
import { Goals, NavigationEngine, TerrainView, WorldGeometry } from './navigation/index.js';
import { cell, distance } from './navigation/terrain.js';
import { UnreachableTargetCache } from './combat/targeting.js';
import { resolveAttackCooldownMs } from './combat/melee.js';
import { buildThreatSample, buildToolSnapshot, isRangedThreatEntity } from './world-query/index.js';
import { AUTONOMY_TIERS } from './autonomy-stack.js';

export const BODY_RELAY_EVENTS = [
  'auth',
  'serverBlock',
  'serverInventory',
  'serverEquipment',
  'inventoryReceipt',
  'chunkUnload',
  'lifecycle',
  'chat',
  'environment',
  'reflex',
  'drop',
  'vital_trapped',
  'readiness',
  'container_observed',
  'trace',
] as const;

export type BodyRelayEventName = (typeof BODY_RELAY_EVENTS)[number];

export interface BodyEventMap {
  auth: [packet: Record<string, unknown> & { epoch: number; state: string }];
  serverBlock: [packet: Record<string, unknown> & { epoch: number }];
  serverInventory: [packet: Record<string, unknown> & { epoch: number; seq?: number }];
  serverEquipment: [packet: Record<string, unknown> & { epoch: number }];
  inventoryReceipt: [packet: Record<string, unknown> & { epoch: number; seq: number; windowId?: number; inventory?: boolean; bulk?: boolean; generation?: number }];
  chunkUnload: [packet: Record<string, unknown> & { epoch: number; chunkX?: number; chunkZ?: number }];
  lifecycle: [packet: Record<string, unknown> & { epoch: number; type: string }];
  chat: [packet: Record<string, unknown> & { epoch: number; name: string; text: string; uuid?: string | null }];
  environment: [packet: Record<string, unknown> & { epoch: number; type: string; text?: string }];
  reflex: [packet: Record<string, unknown> & { epoch: number }];
  drop: [packet: Record<string, unknown> & { epoch: number; type: string }];
  vital_trapped: [packet: Record<string, unknown> & { epoch: number; hazard: string }];
  readiness: [packet: Record<string, unknown> & { epoch: number; state: string; reason?: string }];
  container_observed: [packet: Record<string, unknown> & { epoch: number }];
  trace: [packet: Record<string, unknown> & { epoch?: number }];
  epoch: [epoch: number];
  fallWater: [report: Record<string, unknown>];
  windowProperty: [packet: Record<string, unknown> & { epoch: number; windowId: number; property: number; value: number }];
}

export interface Point3D {
  x: number;
  y: number;
  z: number;
}

export interface FallWaterLeaseRequest {
  epoch?: number;
  stopGeneration?: number;
  targetCells?: Point3D[] | null;
  cells?: Point3D[] | null;
  cell?: Point3D | null;
}

export interface FallWaterLeaseHandle {
  signal: AbortSignal;
  guard: () => void;
  release: (report?: Record<string, unknown> | null) => void;
}

export interface FallWaterLeaseHandler {
  requestPreempt?: (context: Record<string, unknown>) => boolean | unknown;
  tryAcquire: (
    request: FallWaterLeaseRequest & {
      tier: number;
      isBodyAllowed: () => boolean;
      emitReport: (report: Record<string, unknown>) => void;
    },
  ) => FallWaterLeaseHandle | null;
}

export interface FallWaterArbiterPort {
  body: unknown;
  dirty: boolean;
  lease: { signal: AbortSignal; guard: () => void } | null;
  pausedLease: unknown;
  revoking: Promise<unknown> | null;
  canPreempt(tier: number): boolean;
  acquire(jobId: string, epoch: number, tier: number, opts?: { nonPreemptible?: boolean; action?: string | null }): { signal: AbortSignal; guard: () => void };
  release(lease: unknown): void;
  resume(lease: unknown): boolean;
  markDirty?: (reason?: string) => void;
}

export interface FallWaterAuthority {
  arbiter: FallWaterArbiterPort;
  stopLatch: { halted: boolean; stopGeneration: number };
  onPreempt: ((ctx?: Record<string, unknown>) => boolean | void) | null;
  onRelease: ((report?: unknown) => void) | null;
  onDirty: (() => void) | null;
}

export interface BodyPortOptions {
  blockPolicy?: BlockWritePolicy;
  confirmationTimeoutMs?: number;
  digConfirmTimeoutMs?: number;
  navigationMode?: string;
}

export interface BodyCapabilityContext {
  guard: () => void;
  jobId?: string;
  epoch?: number;
  stopGeneration?: number;
  isReflex?: boolean;
  reflexHazard?: string | null;
  targetId?: number | string | null;
  excludedEntityIds?: Set<number>;
  signal?: AbortSignal;
  [key: string]: unknown;
}

const unavailable = (name: string): any => { throw new ContractError(E.NOT_CONNECTED, 'Body port not connected: ' + name); };
export class BodyPort extends EventEmitter {
  declare blockPolicy: BlockWritePolicy;
  declare navigationMode: string | undefined;
  declare autoDefend: boolean;
  declare fallWaterReflex: boolean;
  declare verifier: PlacementVerifier;
  declare unreachableCache: UnreachableTargetCache;
  declare epoch: number;
  declare stopGeneration: number;
  declare stopSampleAt: number | null;
  declare invSeq: number;
  declare driver: any;
  declare profile: string | undefined;
  declare view: TerrainView | undefined;
  declare fallWaterAuthority: FallWaterAuthority | undefined;
  declare fallWaterLeaseHandler: FallWaterLeaseHandler | null | undefined;
  declare autonomyAuthority: { stack: unknown; stopLatch: unknown; arbiter: unknown; isForegroundActive: unknown } | null | undefined;
  declare lastFallWaterReport: Record<string, unknown> | undefined;
  declare navigationMemory: { pendingDoors?: Set<string>; epoch?: number | null; dimension?: string | null } | undefined;
  declare predictions: Map<unknown, unknown> | Set<string> | undefined;
  declare clearRay: ((a: Point3D, b: Point3D) => boolean) | undefined;
  declare blockProperties: ((pos: Point3D) => Record<string, unknown>) | undefined;
  declare _activeHold: { item?: string } | null | undefined;

  constructor({ blockPolicy = new BlockWritePolicy(), confirmationTimeoutMs, digConfirmTimeoutMs, navigationMode }: BodyPortOptions = {}) {
    super();
    this.blockPolicy = blockPolicy;
    this.navigationMode = navigationMode;
    this.autoDefend=true;
    this.fallWaterReflex = false;
    this.verifier = new PlacementVerifier(this, { timeoutMs: confirmationTimeoutMs, digConfirmTimeoutMs });
    this.unreachableCache = new UnreachableTargetCache();
    this.epoch = 0;
    this.stopGeneration = 0;
    this.stopSampleAt = null;
    this.invSeq = 0;
  }
  setEpoch(epoch: number) { this.epoch = epoch; this.unreachableCache?.clear(); this.emit('epoch', epoch); }
  readinessState(): string { return this.driver?.readinessState?.() ?? 'ready/available'; }
  setStopGeneration(gen: number, sampleAt = Date.now()) {
    if (!Number.isSafeInteger(gen) || gen < this.stopGeneration) return;
    this.stopGeneration = gen;
    this.stopSampleAt = sampleAt;
  }
  setAutonomyPolicy({ autoDefend, fallWaterReflex = false }: { autoDefend?: boolean; fallWaterReflex?: boolean } = {}) {
    this.autoDefend = autoDefend !== false;
    this.fallWaterReflex = fallWaterReflex === true;
  }
  // Inverted lease callback hook: Daemon owns arbiter/stopLatch state transitions.
  setFallWaterLeaseHandler(handler: FallWaterLeaseHandler | null) {
    if (handler !== null && typeof handler?.tryAcquire !== 'function') {
      throw new ContractError(E.BAD_ARGUMENT, 'Fall-water lease handler must provide tryAcquire(request).');
    }
    this.fallWaterLeaseHandler = handler;
    if (!handler) {
      this.fallWaterAuthority = undefined;
    }
  }
  // Compatibility wrapper delegating to setFallWaterLeaseHandler until Daemon migrates.
  bindFallWaterArbiter(
    arbiter: FallWaterArbiterPort,
    stopLatch: { halted: boolean; stopGeneration: number },
    {
      onPreempt = null,
      onRelease = null,
      onDirty = null,
    }: {
      onPreempt?: ((ctx?: Record<string, unknown>) => boolean | void) | null;
      onRelease?: ((report?: unknown) => void) | null;
      onDirty?: (() => void) | null;
    } = {},
  ) {
    if (arbiter?.body !== this || typeof stopLatch?.halted !== 'boolean')
      throw new ContractError(E.BAD_ARGUMENT, 'Fall-water requires this body’s arbiter and host stop latch.');
    if (onPreempt !== undefined && onPreempt !== null && typeof onPreempt !== 'function') {
      throw new ContractError(E.BAD_ARGUMENT, 'Fall-water onPreempt must be a function when provided.');
    }
    if (onRelease !== undefined && onRelease !== null && typeof onRelease !== 'function') {
      throw new ContractError(E.BAD_ARGUMENT, 'Fall-water onRelease must be a function when provided.');
    }
    if (onDirty !== undefined && onDirty !== null && typeof onDirty !== 'function') {
      throw new ContractError(E.BAD_ARGUMENT, 'Fall-water onDirty must be a function when provided.');
    }
    const authority: FallWaterAuthority = {
      arbiter,
      stopLatch,
      onPreempt: onPreempt ?? null,
      onRelease: onRelease ?? null,
      onDirty: onDirty ?? null,
    };
    this.fallWaterAuthority = authority;
    this.setFallWaterLeaseHandler({
      requestPreempt: (context) => {
        if (
          this.fallWaterAuthority !== authority ||
          typeof authority.onPreempt !== 'function' ||
          arbiter?.body !== this ||
          stopLatch?.halted ||
          arbiter?.dirty ||
          !arbiter?.lease ||
          !arbiter.canPreempt?.(AUTONOMY_TIERS.VITAL_ESCAPE)
        ) {
          return false;
        }
        const res = authority.onPreempt(context);
        return res === undefined ? true : res;
      },
      tryAcquire: ({ epoch, stopGeneration, tier, isBodyAllowed, emitReport }) => {
        const allowed = () =>
          this.fallWaterAuthority === authority &&
          arbiter.body === this &&
          isBodyAllowed() &&
          !stopLatch.halted &&
          stopLatch.stopGeneration === stopGeneration &&
          !arbiter.dirty;
        if (
          !allowed() ||
          arbiter.lease ||
          arbiter.revoking ||
          (arbiter.pausedLease && !arbiter.canPreempt?.(tier))
        ) {
          return null;
        }
        const lease = arbiter.acquire('fall-water', epoch!, tier, { nonPreemptible: true, action: 'fall-water' });
        let released = false;
        return {
          signal: lease.signal,
          guard: () => {
            lease.guard();
            if (!allowed()) throw new ContractError(E.INTERRUPTED, 'Fall-water authority changed.');
          },
          release: (report) => {
            if (released) return;
            released = true;
            if (report?.effects === FX.UNKNOWN && arbiter.body === this) {
              if (typeof authority.onDirty === 'function') authority.onDirty();
              else if (typeof arbiter.markDirty === 'function') arbiter.markDirty('fall_water_unknown');
              else arbiter.dirty = true;
            }
            arbiter.release(lease);
            if (report) emitReport(report);
            if (typeof authority.onRelease === 'function') {
              authority.onRelease(report);
            } else if (arbiter.pausedLease && !arbiter.lease && !arbiter.revoking) {
              arbiter.resume(arbiter.pausedLease);
            }
          },
        };
      },
    });
  }
  requestFallWaterPreempt(context: Record<string, unknown> = {}) {
    const handler = this.fallWaterLeaseHandler;
    if (!handler || typeof handler.requestPreempt !== 'function' || !this.fallWaterReflex) return false;
    const res = handler.requestPreempt(context);
    return res === undefined ? true : res;
  }
  bindAutonomyStack(stack: unknown, stopLatch: unknown = null, { arbiter = null, isForegroundActive = null }: Record<string, unknown> = {}) {
    this.autonomyAuthority = stack ? { stack, stopLatch, arbiter, isForegroundActive } : null;
    this.driver?.setAutonomyStack?.(stack, stopLatch, { arbiter, isForegroundActive });
  }
  tryAcquireFallWaterLease({ epoch, stopGeneration, targetCells = null, cells = null, cell: targetCell = null }: FallWaterLeaseRequest = {}) {
    const handler = this.fallWaterLeaseHandler;
    if (!handler) return null;
    const explicitCells = targetCells ?? cells ?? (targetCell ? [targetCell] : null);
    const hasUncertainBasin = () => {
      if (!this.verifier.uncertainCells.size) return false;
      if (Array.isArray(explicitCells)) {
        return explicitCells.some(p =>
          this.verifier.uncertainCells.has([Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)].join(','))
        );
      }
      let snapPos: Point3D | null = null;
      try { snapPos = this.snapshot?.()?.pos ?? null; } catch { snapPos = null; }
      if (!snapPos) return true;
      const px = Math.floor(snapPos.x), py = Math.floor(snapPos.y), pz = Math.floor(snapPos.z);
      for (const k of this.verifier.uncertainCells) {
        const [cx, cy, cz] = k.split(',').map(Number);
        if (Math.abs(cx - px) <= 1 && Math.abs(cz - pz) <= 1 && cy <= py + 1) return true;
      }
      return false;
    };
    const isBodyAllowed = () =>
      this.fallWaterLeaseHandler === handler &&
      this.fallWaterReflex &&
      !hasUncertainBasin() &&
      this.epoch === epoch &&
      this.stopGeneration === stopGeneration;
    if (!isBodyAllowed()) return null;
    let emitted = false;
    const emitReport = (report: Record<string, unknown>) => {
      if (emitted) return;
      emitted = true;
      this.lastFallWaterReport = report;
      this.emit('fallWater', report);
    };
    const handle = handler.tryAcquire({
      epoch,
      stopGeneration,
      targetCells,
      cells,
      cell: targetCell,
      tier: AUTONOMY_TIERS.VITAL_ESCAPE,
      isBodyAllowed,
      emitReport,
    });
    if (!handle) return null;
    let released = false;
    return {
      signal: handle.signal,
      guard: () => {
        handle.guard();
        if (!isBodyAllowed()) throw new ContractError(E.INTERRUPTED, 'Fall-water authority changed.');
      },
      release: (report?: Record<string, unknown> | null) => {
        if (released) return;
        released = true;
        handle.release(report);
        if (report && !emitted) emitReport(report);
      },
    };
  }
  hasActiveHazard(_hazard?: string) { return false; }
  resampleReflex(intent?: Record<string, any>, _ctx?: Record<string, unknown>) {
    if (intent?.targetId != null && typeof this.nearbyEntities === 'function') {
      let entities;
      try { entities = this.nearbyEntities(32); } catch { entities = null; }
      if (Array.isArray(entities)) {
        const live = entities.find(e => e?.id === intent.targetId);
        if (!live) return null;
        if (live.pos && intent.args?.awayFrom !== undefined) {
          return {
            ...intent,
            args: {
              ...intent.args,
              awayFrom: { ...live.pos },
            },
          };
        }
      }
    }
    return intent ?? null;
  }
  recordForegroundAnchor(_opts?: unknown) {}
  connect(_profile: string, _epoch: number) { return unavailable('connect'); }
  waitForSpawn(_epoch?: number) { return unavailable('spawn'); }
  disconnect() { return unavailable('disconnect'); }
  stopControls() { return unavailable('stopControls'); } // Return true only after all controls and callbacks are quiescent.
  releaseControlKeys(_opts?: unknown) {}
  telemetry(): Record<string, unknown> | null { return null; }
  tacticalFrame(): Record<string, unknown> | null { return null; }
  snapshot() { return unavailable('snapshot'); }
  dimension(): string { return this.snapshot().dimension; }
  blockAt(_pos: Point3D) { return unavailable('blockAt'); } // null means unloaded, never air.
  terrain() { return this.view ??= new TerrainView(this); }
  workPose() { return WorldGeometry.pose({position:this.snapshot().pos}); }
  observedBlock(_pos: Point3D): Record<string, unknown> | null { return null; }
  navigationHost(_ctx?: unknown) { return unavailable('navigationHost'); }
  navigate(goal: unknown, routeSpec: unknown, ctx: Record<string, any>) {
    return new NavigationEngine({...this.navigationHost(ctx),body:this,terrain:this.terrain(),verifier:this.verifier,memory:ctx.memory,
      worldProfile:this.profile,blockPolicy:this.blockPolicy,dimension:()=>this.dimension()}).run(
        ctx.leash && !(goal as Record<string, unknown>).leash ? Goals.withLeash(goal,ctx.leash) : goal,routeSpec,ctx);
  }
  probeNavigation(_goalSet: unknown, _routeSpec: unknown, _ctx: unknown) { return unavailable('probeNavigation'); }
  isPassable(pos: Point3D) { return this.blockAt(pos) === 'air'; }
  blocksSight(pos: Point3D) { return this.blockAt(pos) !== 'air'; }
  isFullBlock(_name: string) { return unavailable('isFullBlock'); }
  count(block: string, _lastSlot = 45) { return this.snapshot().inventory[block] ?? 0; }
  authoritativeCount(block: string, lastSlot = 45) { return this.count(block, lastSlot); }
  authoritativeInventorySeq() { return this.invSeq; }
  slotSnapshot() { return unavailable('slotSnapshot'); }
  authorize(action: string, pos: Point3D) {
    const state = this.snapshot(), block = this.blockAt(pos);
    if (block === null) throw new ContractError(E.NO_PATH, 'Target chunk is not loaded.');
    this.blockPolicy.assertWrite({ action, pos, worldProfile: this.profile, dimension: state.dimension, isTargetEmpty: block === 'air' });
  }
  findBlocks(_opts: Record<string, unknown>) { return unavailable('findBlocks'); }
  findBlocksAsync(opts: Record<string, unknown>, _ctx?: unknown) { return Promise.resolve(this.findBlocks(opts)); }
  worldSnapshot(scope: Record<string, unknown> = {}) {
    const dim = this.dimension() ?? 'overworld';
    const resolvedScope = { epoch: this.epoch, dimension: dim, ...(scope && typeof scope === 'object' ? scope : {}) };
    const readCell = (pos: Point3D | null | undefined) => {
      if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) {
        return { state: 'unloaded', status: 'unloaded', loaded: false, uncertain: false, block: null, name: null, stateId: null, pos: null };
      }
      const floored = { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) };
      if (this.epoch !== resolvedScope.epoch || this.dimension() !== resolvedScope.dimension) {
        return { state: 'uncertain', status: 'uncertain', loaded: false, uncertain: true, reason: 'scope_stale', block: null, name: null, stateId: null, pos: floored };
      }
      const raw = this.blockAt(floored);
      const block = typeof raw === 'string' ? raw : (raw?.name ?? raw?.rawName ?? raw?.state ?? null);
      if (block === null) {
        return { state: 'unloaded', status: 'unloaded', loaded: false, uncertain: false, block: null, name: null, stateId: null, pos: floored };
      }
      const k = [floored.x, floored.y, floored.z].join(',');
      const doorUncertain = Boolean(
        this.navigationMemory?.pendingDoors?.has(k) &&
        (this.navigationMemory.epoch == null || this.navigationMemory.epoch === resolvedScope.epoch) &&
        (this.navigationMemory.dimension == null || this.navigationMemory.dimension === resolvedScope.dimension)
      );
      if (this.verifier?.uncertainCells?.has(k) || this.predictions?.has(k) || doorUncertain) {
        return { state: 'uncertain', status: 'uncertain', loaded: true, uncertain: true, block, name: block, stateId: null, pos: floored };
      }
      return { state: 'known', status: 'known', loaded: true, uncertain: false, block, name: block, stateId: null, pos: floored };
    };
    return { scope: resolvedScope, readCell, sectionRev: this._worldSectionRev() };
  }
  observeBlocks({ positions, includeProps = false }: { positions: Point3D[]; includeProps?: boolean }, ctx?: { guard?: () => void }) {
    ctx?.guard?.();
    const originCell = cell(this.workPose().feet);
    for (const p of positions) {
      if (distance(originCell, p) > 48) {
        throw new ContractError(E.BAD_ARGUMENT, 'Requested block position is beyond 48-block observation range.', {
          details: { wholeCallNotSent: true, pos: { x: p.x, y: p.y, z: p.z } },
        });
      }
    }
    const snap = this.worldSnapshot();
    const blocks = positions.map((p) => {
      const pos = { x: p.x, y: p.y, z: p.z };
      const r: Record<string, unknown> = snap.readCell(pos);
      if (r?.state === 'known') {
        if (includeProps) {
          const props = (r.properties as Record<string, unknown> | undefined) ?? this.blockProperties?.(pos) ?? {};
          return { pos, state: 'known', block: r.block, properties: props };
        }
        return { pos, state: 'known', block: r.block };
      }
      if (r?.state === 'unloaded') return { pos, state: 'unloaded' };
      return { pos, state: 'uncertain' };
    });
    return { epoch: snap.scope.epoch, dimension: snap.scope.dimension, blocks };
  }
  observeBox({ min, max, includeProps = false }: { min: Point3D; max: Point3D; includeProps?: boolean }, ctx?: { guard?: () => void }) {
    ctx?.guard?.();
    if (!min || !max || !(['x', 'y', 'z'] as const).every(k => Number.isSafeInteger(min[k]) && Number.isSafeInteger(max[k]))) {
      throw new ContractError(E.BAD_ARGUMENT, 'Box "min" and "max" must have integer x, y, z.', {
        details: { wholeCallNotSent: true },
      });
    }
    if (min.x > max.x || min.y > max.y || min.z > max.z) {
      throw new ContractError(E.BAD_ARGUMENT, 'Box "min" must be <= "max" on all axes.', {
        details: { wholeCallNotSent: true },
      });
    }
    const size = { x: max.x - min.x + 1, y: max.y - min.y + 1, z: max.z - min.z + 1 };
    if (size.x * size.y * size.z < 1 || size.x * size.y * size.z > 4096) {
      throw new ContractError(E.BAD_ARGUMENT, 'Box volume must be in 1..4096 cells.', {
        details: { wholeCallNotSent: true },
      });
    }
    const originCell = cell(this.workPose().feet);
    const fx = Math.abs(min.x - originCell.x) >= Math.abs(max.x - originCell.x) ? min.x : max.x;
    const fy = Math.abs(min.y - originCell.y) >= Math.abs(max.y - originCell.y) ? min.y : max.y;
    const fz = Math.abs(min.z - originCell.z) >= Math.abs(max.z - originCell.z) ? min.z : max.z;
    if (Math.hypot(fx - originCell.x, fy - originCell.y, fz - originCell.z) > 48) {
      throw new ContractError(E.BAD_ARGUMENT, 'Requested box extends beyond 48-block observation range.', {
        details: { wholeCallNotSent: true, min: { ...min }, max: { ...max } },
      });
    }
    const snap = this.worldSnapshot();
    const palette: Array<string | { block: string; props: Record<string, unknown> | null }> = [];
    const paletteMap = new Map<string, number>();
    const rle: Array<[number, number]> = [];
    let complete = true;
    const idxOf = (pos: Point3D) => {
      const r: Record<string, any> = snap.readCell(pos);
      if (r?.state !== 'known') {
        complete = false;
        const sentinel = r?.state === 'uncertain' ? 'uncertain' : 'unloaded';
        const k = `\0${sentinel}`;
        let idx = paletteMap.get(k);
        if (idx === undefined) {
          idx = palette.length;
          palette.push(includeProps ? { block: sentinel, props: null } : sentinel);
          paletteMap.set(k, idx);
        }
        return idx;
      }
      if (!includeProps) {
        let idx = paletteMap.get(r.block);
        if (idx === undefined) {
          idx = palette.length;
          palette.push(r.block);
          paletteMap.set(r.block, idx);
        }
        return idx;
      }
      const props = r.properties ?? this.blockProperties?.(pos) ?? {};
      const propKeys = Object.keys(props).sort();
      const k = propKeys.length ? `${r.block}|${propKeys.map(p => `${p}=${props[p]}`).join(',')}` : r.block;
      let idx = paletteMap.get(k);
      if (idx === undefined) {
        idx = palette.length;
        palette.push({ block: r.block, props });
        paletteMap.set(k, idx);
      }
      return idx;
    };
    let lastIdx = -1, runLen = 0;
    for (let y = min.y; y <= max.y; y++) {
      for (let z = min.z; z <= max.z; z++) {
        for (let x = min.x; x <= max.x; x++) {
          const idx = idxOf({ x, y, z });
          if (idx === lastIdx) runLen++;
          else {
            if (runLen > 0) rle.push([lastIdx, runLen]);
            lastIdx = idx;
            runLen = 1;
          }
        }
      }
    }
    if (runLen > 0) rle.push([lastIdx, runLen]);
    return {
      epoch: snap.scope.epoch,
      dimension: snap.scope.dimension,
      min: { x: min.x, y: min.y, z: min.z },
      max: { x: max.x, y: max.y, z: max.z },
      size,
      palette,
      rle,
      complete,
    };
  }
  toolSnapshot(scope: Record<string, unknown> = {}) {
    const snap = this.snapshot();
    const mcData = this.terrain()?.data ?? null;
    const items: Array<{ name: string; count: number; slot: number | null; type: number | null }> = (Object.entries(snap.inventory ?? {}) as [string, number][])
      .filter(([, count]) => count > 0)
      .map(([name, count]) => ({ name, count, slot: null, type: mcData?.itemsByName?.[name]?.id ?? null }));
    if (snap.equipment?.hand) {
      const held = items.find(i => i.name === snap.equipment.hand);
      if (held) held.slot = 36;
      else items.push({ name: snap.equipment.hand, count: 1, slot: 36, type: mcData?.itemsByName?.[snap.equipment.hand]?.id ?? null });
    }
    return buildToolSnapshot({
      scope,
      epoch: snap.epoch ?? this.epoch,
      dimension: snap.dimension ?? 'overworld',
      inventorySeq: this.authoritativeInventorySeq(),
      heldSlot: snap.equipment?.hand ? 36 : null,
      items,
      totals: snap.inventory,
      foodsByName: mcData?.foodsByName ?? {},
      mcData,
      foodLevel: snap.food ?? 20,
      entityEffects: snap.effects ?? [],
    });
  }
  _worldSectionRev(): number {
    const wqProp = (this as unknown as { worldQuery?: unknown }).worldQuery;
    const wq = (typeof wqProp === 'function' ? wqProp.call(this) : wqProp) as { sectionRev?: number } | null | undefined;
    return wq?.sectionRev ?? 0;
  }
  threatSample() {
    const snap = this.snapshot();
    const pose = this.workPose() as unknown as { feet: Point3D; eye: Point3D };
    const entities: Array<Record<string, any>> = this.nearbyEntities?.(24) ?? snap.nearby ?? [];
    const threats = entities.filter((e) => e && e.isValid !== false && !isPlayerEntity(e) && !isNonCombatEntity(e)).map((e) => {
      const dist = distance(e.pos, snap.pos);
      const visible = typeof this.clearRay === 'function'
        ? Boolean(this.clearRay(pose.eye, { x: e.pos.x, y: e.pos.y + 0.9, z: e.pos.z }))
        : true;
      return {
        id: e.id,
        spawnKey: e.uuid ? `${e.id}:${e.uuid}` : `${e.id}:${e.name ?? 'entity'}`,
        uuid: e.uuid ?? null,
        name: e.name,
        type: e.type,
        pos: e.pos,
        geometry: { distance: dist, centerDistance: dist, visible, reachDistance: dist },
        reachDistance: dist,
        hasLineOfSight: visible,
        lastDamageAt: null,
        fusing: Boolean(e.fusing || e.fuseActive || e.swelling || (Number.isFinite(e.fuse) && e.fuse > 0)),
        rangedLos: isRangedThreatEntity(e) && dist <= 24 && visible,
      };
    });
    const shieldRaised = Boolean(
      snap.shieldRaised ??
      snap.shield?.raised ??
      this.driver?.session?.shieldRaised ??
      (this._activeHold?.item === 'shield')
    );
    return buildThreatSample({
      scope: { epoch: snap.epoch ?? this.epoch, dimension: snap.dimension ?? 'overworld', sectionRev: this._worldSectionRev() },
      sampleAt: Date.now(),
      stopGeneration: this.stopGeneration ?? 0,
      pose,
      pos: snap.pos,
      hp: snap.health ?? 20,
      absorption: 0,
      food: snap.food ?? 20,
      equipment: snap.equipment ?? {},
      shield: { equipped: snap.equipment?.offhand === 'shield', raised: shieldRaised },
      weapon: { name: snap.equipment?.hand ?? null, slot: snap.equipment?.hand ? 36 : null, cooldownMs: resolveAttackCooldownMs(snap.equipment?.hand), attackSpeedAttr: null },
      damageWindow: { windowMs: 10_000, totalLoss: 0, lastDamageAt: null, events: [] },
      threats,
      rawEntities: entities,
    });
  }
  findRecipes(_opts: Record<string, unknown>, _ctx?: unknown): Array<Record<string, unknown>> { return []; }
  inspectWindow() { return unavailable('inspectWindow'); }
  wait(_opts: Record<string, unknown>, _ctx: unknown) { return unavailable('wait'); }
  look(_opts: Record<string, unknown>, _ctx: unknown) { return unavailable('look'); }
  control(_opts: Record<string, unknown>, _ctx: unknown) { return unavailable('control'); }
  move(_opts: Record<string, unknown>, _ctx: unknown) { return unavailable('move'); }
  equipItem(_opts: Record<string, unknown>, _ctx: unknown) { return unavailable('equipItem'); }
  use(_opts: Record<string, unknown>, _ctx: unknown) { return unavailable('use'); }
  digAt(_opts: Point3D, _ctx: unknown) { return unavailable('digAt'); }
  attackEntity(_opts: Record<string, unknown>, _ctx: unknown) { return unavailable('attackEntity'); }
  drop(_opts: Record<string, unknown>, _ctx: unknown) { return unavailable('drop'); }
  window(_opts: Record<string, unknown>, _ctx: unknown) { return unavailable('window'); }
  preparePlacement(_packet: Record<string, unknown>, _ctx: unknown) { return unavailable('preparePlacement'); }
  placementInput(_packet: Record<string, unknown>, _ctx: unknown) { return unavailable('placementInput'); }
  sendPlacement(_packet: Record<string, unknown>, _ctx: unknown) { return unavailable('sendPlacement'); }
  nearbyEntities(_radius: number, _origin?: Point3D | null, _username?: string) { return unavailable('nearbyEntities'); }
  knownContainers(_radius?: number, _origin?: Point3D | null): Array<Record<string, unknown>> { return []; }
  bedWorks() {
    try {
      const dim = this.dimension?.();
      if (typeof dim === 'string' && dim.length > 0) {
        return dim === 'overworld' || dim === 'minecraft:overworld';
      }
    } catch {}
    return true;
  }
  express(_kind: string, _opts: Record<string, unknown> = {}) { return false; }
  lookAt(_point: Point3D, _ctx: unknown) { return unavailable('lookAt'); }
  droppedItems(_radius: number, _origin?: Point3D | null) { return unavailable('droppedItems'); }
  chat(_line: string) { return unavailable('chat'); }

  execute(id: string, raw: unknown, ctx: BodyCapabilityContext) {
    // The daemon owns receipts for its leased reflex, including failures that
    // occur before entering the body. Standalone reflex callers use this sink.
    if (!ctx.isReflex || ctx.jobId==='reflex' && ctx.action===id) return this.#execute(id,raw,ctx);
    const selfWithReflex = this as unknown as {
      reflexContext?: (id: string, raw: unknown, ctx: BodyCapabilityContext) => Record<string, unknown> | undefined;
      recordReflexOutcome?: (entry: Record<string, unknown>) => void;
    };
    const meta=selfWithReflex.reflexContext?.(id,raw,ctx);
    const scope={...meta,id,args:raw,epoch:ctx.epoch??this.epoch,
      stopGeneration:ctx.stopGeneration??this.stopGeneration,
      hazard:ctx.reflexHazard??meta?.hazard,targetId:ctx.targetId??meta?.targetId};
    const success=(result: unknown)=>{selfWithReflex.recordReflexOutcome?.({...scope,result});return result;};
    const failure=(error: unknown)=>{
      try {selfWithReflex.recordReflexOutcome?.({...scope,error,threw:true});} finally {throw error;}
    };
    let result: unknown;
    try {result=this.#execute(id,raw,ctx);} catch (error) {return failure(error);}
    return typeof (result as { then?: unknown } | null)?.then==='function'
      ? Promise.resolve(result).then(success,failure)
      : success(result);
  }

  #execute(id: string, raw: unknown, ctx: BodyCapabilityContext) {
    const a: Record<string, any> = validateCapabilityArgs(id, raw);
    ctx.guard();
    const selfDrops = (this as unknown as { excludedDropIds?: Set<number> }).excludedDropIds;
    if (selfDrops && !ctx.excludedEntityIds) ctx = { ...ctx, excludedEntityIds: selfDrops };
    switch (id) {
      case 'mc.observe': {
        if (a.what === 'state') return { ...this.snapshot(), activeJob: ctx.jobId };
        if (a.what === 'blocks') {
          return this.observeBlocks({
            positions: a.positions,
            ...(a.includeProps !== undefined && { includeProps: a.includeProps }),
          }, ctx);
        }
        if (a.what === 'box') {
          return this.observeBox({
            min: a.min,
            max: a.max,
            ...(a.includeProps !== undefined && { includeProps: a.includeProps }),
          }, ctx);
        }
        if (a.what === 'scan') return scanAround(this, { radius: a.radius });
        if (a.what === 'window') return this.inspectWindow();
        if (a.what === 'containers') {
          const res = this.knownContainers(a.radius, a.origin);
          return Array.isArray(res) ? { containers: res } : (res ?? { containers: [] });
        }
        throw new ContractError(E.BAD_ARGUMENT, `Unsupported observe view "${a.what}".`);
      }
      case 'mc.find': {
        if (a.kind === 'blocks') {
          return this.findBlocksAsync({
            ...(a.name !== undefined && { block: a.name, name: a.name }),
            ...(a.names !== undefined && { names: a.names }),
            radius: a.radius,
            limit: a.limit,
            exposedOnly: a.exposedOnly,
            ...(a.yMin !== undefined && { yMin: a.yMin }),
            ...(a.yMax !== undefined && { yMax: a.yMax }),
            ...(a.origin !== undefined && { origin: a.origin }),
            ...(a.props !== undefined && { props: a.props }),
            ...(a.cluster !== undefined && { cluster: a.cluster }),
          }, ctx);
        }
        if (a.kind === 'entities') {
          const origin = a.origin ?? this.workPose().feet;
          const defs = this.terrain()?.data?.entitiesByName;
          const catOf = (e: Record<string, any>) => e.category ?? (isPlayerEntity(e) ? 'player' : isHostileEntity(e, defs) ? 'hostile' : 'passive');
          const entities = (this.nearbyEntities(a.radius, a.origin, a.username) ?? [])
            .filter((e: Record<string, any>) => e && !e.item && e.name !== 'item' && (!a.name || e.name === a.name) && (!a.category || catOf(e) === a.category))
            .filter((e: Record<string, any>) => a.username === undefined || e.username === a.username || e.name === a.username)
            .filter((e: Record<string, any>) => (e.pos ? distance(e.pos, origin) <= a.radius : (e.distance === undefined || e.distance <= a.radius)))
            .map((e: Record<string, any>) => {
              const dist = e.pos ? Number(distance(e.pos, origin).toFixed(2)) : e.distance;
              const category = catOf(e);
              return { ...e, category, ...(dist !== undefined && { distance: dist }) };
            });
          entities.sort((x: Record<string, any>, y: Record<string, any>) => ((x.distance ?? 0) - (y.distance ?? 0)) || ((x.id ?? 0) - (y.id ?? 0)));
          return entities.slice(0, a.limit);
        }
        if (a.kind === 'drops') {
          const origin = a.origin ?? this.workPose().feet;
          const seen = new Set();
          const drops = [];
          for (const d of this.droppedItems(a.radius, a.origin) ?? []) {
            if (!d || (a.name && d.item !== a.name)) continue;
            if (d.id != null) {
              if (seen.has(d.id)) continue;
              seen.add(d.id);
            }
            if (d.pos ? distance(d.pos, origin) > a.radius : (d.distance !== undefined && d.distance > a.radius)) continue;
            const dist = d.pos ? Number(distance(d.pos, origin).toFixed(2)) : d.distance;
            drops.push({ ...d, ...(dist !== undefined && { distance: dist }) });
          }
          drops.sort((x, y) => ((x.distance ?? 0) - (y.distance ?? 0)) || ((x.id ?? 0) - (y.id ?? 0)));
          return drops.slice(0, a.limit);
        }
        if (a.kind === 'recipes') {
          return { recipes: this.findRecipes({ name: a.name, limit: a.limit, useTable: a.useTable }, ctx) };
        }
        throw new ContractError(E.BAD_ARGUMENT, `Unsupported find kind "${a.kind}".`);
      }
      case 'mc.wait': return this.wait(a, ctx);
      case 'mc.look': return this.look(a, ctx);
      case 'mc.control': return this.control(a, ctx);
      case 'mc.move': return this.move(a, ctx);
      case 'mc.equip': return this.equipItem(a, ctx);
      case 'mc.use': {
        if (ctx.isReflex && a.via === 'held' && a.held) {
          const destination = a.hand === 'off' ? 'off-hand' : 'hand';
          return Promise.resolve(this.equipItem({ item: a.held, destination }, ctx)).then(eq => {
            if (!eq?.equipped) return eq;
            return this.use(a, ctx);
          });
        }
        return this.use(a, ctx);
      }
      case 'mc.dig': return this.digAt(a.pos, {
        ...ctx,
        requireDrops: a.requireDrops,
        ...(a.expectedBlock !== undefined && { expectedBlock: a.expectedBlock }),
        ...(a.collect !== undefined && { collect: a.collect }),
        ...(a.autoApproach !== undefined && { autoApproach: a.autoApproach }),
        timeoutMs: a.timeoutMs,
      });
      case 'mc.attack': return this.attackEntity(a, ctx);
      case 'mc.drop': return this.drop(a, ctx);
      case 'mc.window': return this.window(a, ctx);
      default:
        throw new ContractError(E.API_UNKNOWN, `Unknown capability "${id}".`);
    }
  }
}
