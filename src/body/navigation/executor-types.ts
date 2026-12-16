import { Vec3 } from 'vec3';
import type { ActionTxnBodyLike, ActionTxnManager, MutationRecord } from '../action-txn.js';
import type { PlacementVerifier } from '../placement-verifier.js';
import type { BridgeMacro } from './bridging.js';
import { elevationCorridor, groundCorridor } from './corridor.js';
import type { LocoBotLike, LocoStance } from './locomotion.js';
import { doorCells, type ToolSnapshotLike } from './route-policy.js';
import { stanceCenter } from './stance-graph.js';
import type { Bounds6 } from './stuck-watchdog.js';
import { cell, key } from './terrain.js';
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

export type { GeometryHitOpts, GeometryMode, TerrainCellDesc, TerrainViewLike };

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
  listenerCount?: (event: string) => number;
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
  getDeadlineMs?: () => number;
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
  session?: {
    bot?: { game?: { dimension?: string } };
    airSupply?: number | null;
    shieldRaised?: boolean;
    navActive?: boolean;
    buoyancyOwnsJump?: boolean;
  } | null;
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
  checkUse: (q: {
    worldProfile?: unknown;
    dimension?: unknown;
    pos: ExecutorVec3;
    actionKind?: 'door' | 'facility' | 'mechanism' | 'container' | 'write' | 'generic';
    blockName?: string | null;
  }) => { allowed: boolean; code?: string; reason?: string };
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

export interface SettledEditEntry {
  epoch: number | undefined;
  dimension: string | undefined;
  predicate: (packet: ServerBlockPacketLike) => boolean;
  expiresAt: number;
  stateId?: number;
  settledName?: string;
}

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

export interface ExecutorErrLike {
  code?: string;
  reason?: string;
  details?: {
    dispatch?: string;
    reason?: string;
    effects?: string;
    jumpDispatched?: boolean;
  };
}

export interface ExecutorActionHost {
  host: ExecutorHostLike;
  spec: ExecutorSpecLike;
  ctx: ExecutorContextLike;
  edits: ExecutorEdits;
  bot: ExecutorBotLike;
  t: ExecutorTerrainLike;
  now: () => number;
  watch: { pause: () => void };
  corrections: number;
  motion: { eye: () => ExecutorVec3; airSupply: () => number | null | undefined };
  inputsSent: number;
  changeSeq: number;
  changedCells: ChangeRecord[];
  pendingWrite: ExecutorPendingWrite | null;
  bridgeInDoubt: boolean;
  bridgeBrake: boolean;
  bridgeCarry: boolean;
  confirmedBridgeCells?: ExecutorVec3[];
  confirmedBase: BridgeMacroLike | null;
  _lastTracedPlanSeq: WeakMap<object, number>;
  guard(): void;
  sleep(ms: number): Promise<void>;
  tick(): Promise<void>;
  settleLanding(): Promise<void>;
  control(name: string, on: boolean): void;
  markInput(): void;
  clear(opts?: { keepWaterBuoyancy?: boolean; descend?: boolean }): void;
  pose(): ExecutorVec3 | null;
  stance(): LocoStance | null;
  oxygenLevel(): number | undefined;
  hit(mode: GeometryMode, pos: ExecutorVec3, opts?: GeometryHitOpts): { point: ExecutorVec3; support: ExecutorVec3; normal: ExecutorVec3; delta: ExecutorVec3 } | null;
  occupied(p: ExecutorVec3, from?: ExecutorVec3): boolean;
  authorize(action: string, pos: ExecutorVec3, opts?: { terrain?: ExecutorTerrainLike; allowReplaceable?: boolean; ownWrite?: string | ExecutorVec3 | null; foothold?: boolean }): void;
  aim(point: Vec3): Promise<void>;
  markWrite(action: string, pos: ExecutorVec3, expected: Iterable<[string, (packet: ServerBlockPacketLike) => boolean]>, dimension?: string): void;
  clearWrite(): void;
  receiptScope(p: ServerBlockPacketLike): boolean;
  dig(pos: ExecutorVec3, expected: { name?: string } | undefined, checkSupport?: () => void, plannedTool?: string): Promise<void>;
  travel(edge: ExecutorEdgeLike, from: LocoStance): Promise<boolean>;
  emitTrace(event: string, opts?: { level?: string; ok?: boolean | null; reason?: string | null; detail?: Record<string, unknown> | null }): void;
  _isSettledChange(pos: ExecutorVec3, stateId: number | undefined): boolean;
  _resolveStateDesc(stateId: number): TerrainCellDesc | null;
}

export class NavigationStop extends Error {
  reason: string;
  constructor(reason: string) { super(reason); this.reason = reason; }
}

export const stop: (reason: string) => never = (reason: string) => { throw new NavigationStop(reason); };
export const xyz = (p: ExecutorVec3): ExecutorVec3 => ({ x: p.x, y: p.y, z: p.z });
export const targetPoint = (p: ExecutorVec3, h = 0) => new Vec3(p.x + 0.5, p.y + h, p.z + 0.5);
export const blockName = (p: ServerBlockPacketLike): string => p.rawName ?? p.state ?? '';
export const asBlock = (block: ExecutorBlockLike) => (p: ServerBlockPacketLike): boolean =>
  blockName(p) === block.name && (Number.isInteger(p.stateId) && Number.isInteger(block.stateId)
    ? p.stateId === block.stateId : Object.entries(block.properties).every(([k, v]) => p.properties?.[k] === v));
export const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null;
export const asExecutorErr = (err: unknown): ExecutorErrLike =>
  err && typeof err === 'object' ? (err as ExecutorErrLike) : {};

// The txn kernel may use the live body directly only when it carries a lease epoch and a dimension source.
export function isTxnBody(body: ExecutorBodyLike): body is ExecutorBodyLike & ActionTxnBodyLike {
  return body.epoch != null && (typeof body.dimension === 'function' || body.session?.bot?.game?.dimension != null);
}

export function doorUseCells(t: TerrainViewLike, pos: ExecutorVec3) {
  const anchor = t.at(pos), parts = doorCells(t, pos).map((partPos: ExecutorVec3) => ({ pos: partPos, block: t.at(partPos) }));
  if (parts.some(({ block }) => !block.loaded || block.name !== anchor.name)) return null;
  if (parts.length === 2) {
    const [a, b] = parts.map(({ block }) => block.properties.half);
    if (!((a === 'lower' && b === 'upper') || (a === 'upper' && b === 'lower'))) return null;
  }
  return parts;
}

export function inCorridor({ pos, column }: { pos?: ExecutorVec3 | null; column?: boolean }, [x0, y0, z0, x1, y1, z1]: readonly number[]): boolean {
  if (!pos) return true;
  const { x, y, z } = pos;
  if (column) return Math.floor(x / 16) >= Math.floor(x0 / 16) && Math.floor(x / 16) <= Math.floor(x1 / 16) &&
    Math.floor(z / 16) >= Math.floor(z0 / 16) && Math.floor(z / 16) <= Math.floor(z1 / 16);
  return x >= x0 && x <= x1 && y >= y0 && y <= y1 && z >= z0 && z <= z1;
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

function revalidateLookahead(ex: ExecutorActionHost, path: readonly ExecutorEdgeLike[], fromIndex: number): boolean {
  const endIdx = Math.min(path.length, fromIndex + 4);
  for (let idx = fromIndex; idx < endIdx; idx++) {
    const e = path[idx];
    if (
      e.toBreak?.length || e.toPlace?.length || e.toUse?.length ||
      e.bridge || e.foothold || e.waterLanding ||
      (e.medium ?? 'ground') !== 'ground' ||
      (e.from && (e.from.medium ?? 'ground') !== 'ground')
    ) {
      return false;
    }
    if (!e.from) {
      if (ex.t.surfaceAt(e) !== e.y || !groundCorridor(ex.t, stanceCenter(e), stanceCenter(e))) return false;
    } else if (e.y === e.from.y) {
      if (!groundCorridor(ex.t, stanceCenter(e.from), stanceCenter(e))) return false;
    } else {
      if (!elevationCorridor(ex.t, e.from, e, undefined, ex.spec.maxDropDown)) return false;
    }
  }
  return true;
}

export function checkSnapshotChanged(
  ex: ExecutorActionHost,
  plan: SnapshotPlanLike,
  fromIndex = 0,
  ignoreCells?: ReadonlySet<string>,
): boolean {
  const { seq, view, path } = plan;
  if (seq === ex.changeSeq) return false;
  if (ex.changedCells[0]?.seq > seq + 1) {
    if (path?.length) {
      const stillValid = revalidateLookahead(ex, path, fromIndex);
      if (!stillValid && ex._lastTracedPlanSeq.get(plan) !== ex.changeSeq) {
        ex._lastTracedPlanSeq.set(plan, ex.changeSeq);
        ex.emitTrace('nav.replan_trigger', {
          level: 'info', ok: false, reason: 'snapshot_changed',
          detail: { seq: ex.changeSeq, fromIndex, pathLen: path.length, overflow: true },
        });
      }
      return !stillValid;
    }
    return true;
  }
  if (path?.length) {
    const endIdx = Math.min(path.length, fromIndex + 4);
    let boxes = plan._pathBoxes?.[fromIndex], pathCols = plan._pathCols?.[fromIndex], editCells = plan._pathEditCells?.[fromIndex];
    if (!boxes || !pathCols) {
      boxes = []; pathCols = new Set(); editCells = new Set();
      for (let idx = fromIndex; idx < endIdx; idx++) {
        const e = path[idx];
        const editPts = e.affectedCells ?? [...(e.toBreak ?? []), ...(e.toPlace ?? []), ...(e.toUse ?? [])];
        for (const ep of editPts) editCells.add(key(cell(ep)));
        if (e.bridge?.cells) for (const bp of e.bridge.cells) editCells.add(key(cell(bp)));
        const flatDry = !e.bridge && !e.foothold && !e.waterLanding && !editPts.length &&
          (e.medium ?? 'ground') === 'ground' && (!e.from || (e.from.medium ?? 'ground') === 'ground');
        if (flatDry) {
          const fx = Math.floor(e.x), fy = Math.floor(e.y), fz = Math.floor(e.z);
          const ffy = e.from ? Math.floor(e.from.y) : fy;
          const hiY = Math.max(fy, ffy) + 1, loY = Math.min(fy, ffy) - 1;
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
        for (const p of pts) {
          const fx = Math.floor(p.x), fy = Math.floor(p.y), fz = Math.floor(p.z);
          boxes.push([fx - 1, fy - 1, fz - 1, fx + 1, fy + 2, fz + 1]);
          pathCols.add(`${Math.floor(fx / 16)},${Math.floor(fz / 16)}`);
        }
      }
      plan._pathBoxes ??= []; plan._pathBoxes[fromIndex] = boxes;
      plan._pathCols ??= []; plan._pathCols[fromIndex] = pathCols;
      plan._pathEditCells ??= []; plan._pathEditCells[fromIndex] = editCells;
    }
    if (!Array.isArray(plan._pathLoaded)) plan._pathLoaded = [];
    if (plan._pathLoaded[fromIndex] === undefined) {
      plan._pathLoaded[fromIndex] = plan.kind !== 'failure' && path.slice(fromIndex, endIdx).every((e) =>
        Boolean(ex.t.at(e).loaded && (!e.from || ex.t.at(e.from).loaded)));
    }
    const pathLoaded = plan._pathLoaded[fromIndex];
    const changed = ex.changedCells.some((c) => {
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
        if (!isEditCell && ex._isSettledChange(c.pos, c.stateId)) return false;
        if (typeof view?.readStateId === 'function') {
          const prevSid = view.readStateId(c.pos);
          if (prevSid == null) {
            if (!isEditCell) {
              const next = ex._resolveStateDesc(c.stateId);
              if (next && !next.isHazard && !next.isLava && !next.isWater && !next.isPortal && next.shapes.length === 0) return false;
            }
            return true;
          }
          if (prevSid === c.stateId) return false;
          const prev = ex._resolveStateDesc(prevSid);
          if (prev && !isEditCell) {
            const next = ex._resolveStateDesc(c.stateId);
            if (next && blocksNavEquivalent(prev, next)) return false;
          }
          return true;
        }
        const prev = view?.at?.(c.pos);
        if (prev) {
          if (prev.stateId === c.stateId) return false;
          if (!isEditCell) {
            const next = ex._resolveStateDesc(c.stateId);
            if (next && blocksNavEquivalent(prev, next)) return false;
          }
        }
      }
      return true;
    });
    if (changed && ex._lastTracedPlanSeq.get(plan) !== ex.changeSeq) {
      ex._lastTracedPlanSeq.set(plan, ex.changeSeq);
      ex.emitTrace('nav.replan_trigger', {
        level: 'info', ok: false, reason: 'snapshot_changed',
        detail: { seq: ex.changeSeq, fromIndex, pathLen: path.length },
      });
    }
    return changed;
  }
  return ex.changedCells.some((c) => {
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
        const prev = ex._resolveStateDesc(prevSid);
        const next = ex._resolveStateDesc(c.stateId);
        if (prev && next && blocksNavEquivalent(prev, next, true)) return false;
        return true;
      }
      const prev = view.at(c.pos);
      if (prev?.stateId === c.stateId) return false;
      const next = ex._resolveStateDesc(c.stateId);
      if (prev && next && blocksNavEquivalent(prev, next, true)) return false;
    }
    return true;
  });
}
