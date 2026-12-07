import { distance, key } from './terrain.js';
import { RegionGraph } from './region-graph.js';
import { MiningCache } from './mining-cache.js';

const MAX_PENDING_DOORS = 64;
const AXES = ['x', 'y', 'z'] as const;

export type Bounds6 = readonly [number, number, number, number, number, number];

export interface WatchdogVec3 {
  x: number;
  y: number;
  z: number;
}

export interface WatchdogStanceLike extends WatchdogVec3 {
  medium?: string;
  parkour?: { bounds?: Bounds6 } | unknown;
}

function getParkourBounds(parkour: unknown): Bounds6 | undefined {
  if (!parkour || typeof parkour !== 'object' || !('bounds' in parkour)) return undefined;
  const b = (parkour as { bounds?: unknown }).bounds;
  if (!Array.isArray(b) || b.length !== 6) return undefined;
  if (!b.every((v): v is number => typeof v === 'number')) return undefined;
  return [b[0], b[1], b[2], b[3], b[4], b[5]];
}

export interface WatchdogTerrainLike {
  at: (pos: WatchdogVec3) => { stateId?: number | null; name?: string };
}

export interface ServerBlockUpdate {
  epoch?: number;
  pos: WatchdogVec3;
  stateId?: number;
  properties?: Record<string, unknown> | null;
  dimension?: string;
}

export interface StuckWatchdogOptions {
  now?: () => number;
  windowMs?: number;
  stallThreshold?: number;
  epsilon?: number;
  onStall?: (stalledMs: number) => void;
  pendingWrite?: () => boolean;
}

export interface OscillationWatchdogOptions {
  maxStagnantRounds?: number;
  minHImprovement?: number;
  windowSize?: number;
}

const atState = (terrain: WatchdogTerrainLike, pos: WatchdogVec3) => {
  const b = terrain.at(pos);
  return b.stateId ?? b.name;
};

// Provisional legs may not repeat a previously traversed corridor in either
// direction. A new confirmed change in that corridor makes it a new exit.
export class JourneyExits {
  changed: (seq: number, bounds: Bounds6) => boolean;
  edges: Map<string, { seq: number; bounds: Bounds6 }>;
  constructor(changed: (seq: number, bounds: Bounds6) => boolean) {
    this.changed = changed;
    this.edges = new Map();
  }
  id(from: WatchdogStanceLike, to: WatchdogStanceLike, goal: string) {
    return [goal, ...[from, to].map((p) => `${key(p)}:${p.medium ?? 'ground'}`).sort()].join('|');
  }
  remember(from: WatchdogStanceLike, to: WatchdogStanceLike, goal: string, seq: number, bounds: Bounds6) {
    this.edges.set(this.id(from, to, goal), { seq, bounds });
  }
  has(from: WatchdogStanceLike, to: WatchdogStanceLike, goal: string) {
    const last = this.edges.get(this.id(from, to, goal));
    return last !== undefined && !this.changed(last.seq, last.bounds);
  }
  edited(pos: WatchdogVec3) {
    for (const [id, { bounds }] of this.edges) {
      if (AXES.every((axis, i) => pos[axis] >= bounds[i] && pos[axis] <= bounds[i + 3])) this.edges.delete(id);
    }
  }
}

interface RememberedEdge {
  from: WatchdogStanceLike;
  to: WatchdogStanceLike;
  revision: string | number;
  bounds: Bounds6 | undefined;
  states: Map<string, number | string | undefined>;
  reason?: string;
  expiresAt?: number;
}

const DEFAULT_EDGE_TTL_MS = 30_000;
const EDGE_TTL_BY_REASON: Readonly<Record<string, number>> = Object.freeze({
  blocked_entity: 4_000,
  changed: 6_000,
  correction: 6_000,
  no_pose: 6_000,
  recenter_failed: 6_000,
  stuck: 15_000,
});

export class TripMemory {
  capacity: number;
  now: () => number;
  edges: Map<string, RememberedEdge>;
  pendingDoors: Map<string, string>;
  placeConfirmSamples: number[];
  regions: RegionGraph;
  miningCache: MiningCache;
  epoch: number | undefined;
  dimension: string | undefined;
  constructor({ capacity = 256, now = () => Date.now() }: { capacity?: number; now?: () => number } = {}) {
    this.capacity = capacity;
    this.now = now;
    this.edges = new Map();
    this.pendingDoors = new Map();
    this.placeConfirmSamples = [];
    this.regions = new RegionGraph();
    this.miningCache = new MiningCache();
  }
  scope(epoch: number | undefined, dimension: string | undefined) {
    if (epoch !== this.epoch || dimension !== this.dimension) {
      this.edges.clear();
      this.pendingDoors.clear();
      this.placeConfirmSamples.length = 0;
      this.regions.clear();
      this.miningCache.clear();
    }
    this.epoch = epoch;
    this.dimension = dimension;
  }
  invalidateMiningCache() {
    this.miningCache.clear();
  }
  id(from: WatchdogStanceLike, to: WatchdogStanceLike, goalKey = '') {
    return `${goalKey}|${key(from)}:${from.medium ?? 'ground'}>${key(to)}:${to.medium ?? 'ground'}`;
  }
  remember(
    from: WatchdogStanceLike,
    to: WatchdogStanceLike,
    revision: string | number,
    bounds: Bounds6 | undefined = getParkourBounds(to.parkour),
    goalKey = '',
    terrain: WatchdogTerrainLike | null = null,
    reasonOrOpts?: string | { reason?: string; ttlMs?: number }
  ) {
    const k = this.id(from, to, goalKey);
    this.edges.delete(k);
    if (this.edges.size >= this.capacity) this.edges.delete(this.edges.keys().next().value!);
    const states = new Map<string, number | string | undefined>();
    if (bounds && terrain) {
      for (let x = bounds[0]; x <= bounds[3]; x++) {
        for (let y = bounds[1]; y <= bounds[4]; y++) {
          for (let z = bounds[2]; z <= bounds[5]; z++) {
            const p = { x, y, z };
            states.set(key(p), atState(terrain, p));
          }
        }
      }
    }
    const reason = typeof reasonOrOpts === 'string' ? reasonOrOpts : reasonOrOpts?.reason;
    const explicitTtl = typeof reasonOrOpts === 'object' && reasonOrOpts !== null ? reasonOrOpts.ttlMs : undefined;
    const ttlMs = typeof explicitTtl === 'number' && Number.isFinite(explicitTtl)
      ? Math.max(0, explicitTtl)
      : (reason && reason in EDGE_TTL_BY_REASON ? EDGE_TTL_BY_REASON[reason] : DEFAULT_EDGE_TTL_MS);
    const expiresAt = ttlMs > 0 && Number.isFinite(ttlMs) ? this.now() + ttlMs : undefined;
    this.edges.set(k, { from, to, revision, bounds, states, reason, expiresAt });
  }
  has(
    from: WatchdogStanceLike,
    to: WatchdogStanceLike,
    revision: string | number,
    goalKey = '',
    terrain: WatchdogTerrainLike | null = null
  ) {
    if (!this.edges.size) return false;
    const id = this.id(from, to, goalKey);
    const failed = this.edges.get(id);
    if (!failed || failed.revision !== revision) return false;
    if (failed.expiresAt !== undefined && this.now() >= failed.expiresAt) {
      this.edges.delete(id);
      return false;
    }
    if (terrain) {
      for (const [k, state] of failed.states) {
        const [x, y, z] = k.split(',').map(Number);
        if (atState(terrain, { x, y, z }) !== state) return false;
      }
    }
    return true;
  }
  markDoor(pos: WatchdogVec3, name: string) {
    const k = key(pos);
    if (this.pendingDoors.has(k)) this.pendingDoors.delete(k);
    else if (this.pendingDoors.size >= MAX_PENDING_DOORS) {
      const oldest = this.pendingDoors.keys().next().value;
      if (oldest !== undefined) this.pendingDoors.delete(oldest);
    }
    this.pendingDoors.set(k, name);
  }
  resolveDoor(pos: WatchdogVec3) {
    this.pendingDoors.delete(key(pos));
  }
  recordPlaceConfirm(ms: number) {
    this.placeConfirmSamples.push(ms);
    if (this.placeConfirmSamples.length > 32) this.placeConfirmSamples.shift();
  }
  get placeConfirmTailMs(): number | undefined {
    return [...this.placeConfirmSamples].sort((a, b) => a - b)[Math.ceil(0.95 * this.placeConfirmSamples.length) - 1];
  }
  serverBlock({ epoch, pos, stateId, properties, dimension = this.dimension }: ServerBlockUpdate) {
    if (epoch !== this.epoch || dimension !== this.dimension) return;
    if (properties?.open === true) this.resolveDoor(pos);
    this.regions.invalidate(pos);
    for (const [k, { from, to, bounds, states }] of this.edges) {
      if (
        AXES.every(
          (axis, i) =>
            pos[axis] >= (bounds?.[i] ?? Math.min(from[axis], to[axis]) - 1) &&
            pos[axis] <= (bounds?.[i + 3] ?? Math.max(from[axis], to[axis]) + 2)
        ) &&
        (stateId === undefined || states?.get(key(pos)) !== stateId)
      ) {
        this.edges.delete(k);
      }
    }
  }
}

export class StuckWatchdog {
  now: () => number;
  windowMs: number;
  stallThreshold: number;
  epsilon: number;
  onStall?: (stalledMs: number) => void;
  pendingWrite?: () => boolean;
  start: number | null = null;
  stalls = 0;
  pulled = false;
  anchor: WatchdogVec3 = { x: 0, y: 0, z: 0 };
  stalledSince = 0;
  constructor({
    now = () => performance.now(),
    windowMs = 500,
    stallThreshold = 3,
    epsilon = 0.08,
    onStall,
    pendingWrite,
  }: StuckWatchdogOptions = {}) {
    this.now = now;
    this.windowMs = windowMs;
    this.stallThreshold = stallThreshold;
    this.epsilon = epsilon;
    this.onStall = onStall;
    this.pendingWrite = pendingWrite;
    this.pause();
  }
  pause() {
    this.start = null;
    this.stalls = 0;
    this.pulled = false;
  }
  pullback() {
    if (this.start !== null) this.pulled = true;
  }
  sample(
    pos: WatchdogVec3,
    movingIntent: boolean,
    waypoint?: WatchdogVec3 | null,
    opts?: { stallThreshold?: number }
  ): boolean {
    if (movingIntent !== true || this.pendingWrite?.()) {
      this.pause();
      return false;
    }
    const threshold = opts?.stallThreshold ?? this.stallThreshold;
    const now = this.now();
    const remaining = waypoint ? distance(pos, waypoint) : 0;
    if (this.start === null) {
      this.start = now;
      this.anchor = { ...pos };
      return false;
    }
    const windows = Math.floor((now - this.start) / this.windowMs);
    if (!windows) return false;
    // Compare both samples to the current target; switching waypoints isn't
    // displacement. A real ascent/descent toward its level also counts.
    const progress = waypoint
      ? Math.max(distance(this.anchor, waypoint) - remaining, Math.abs(this.anchor.y - waypoint.y) - Math.abs(pos.y - waypoint.y))
      : distance(pos, this.anchor);
    const before = this.stalls;
    this.stalls = this.pulled || progress < this.epsilon ? before + windows : 0;
    if (!before) this.stalledSince = this.start;
    this.start = this.stalls ? this.start + windows * this.windowMs : now;
    this.anchor = { ...pos };
    this.pulled = false;
    if (before < threshold && this.stalls >= threshold) this.onStall?.(now - this.stalledSince);
    return this.stalls >= threshold;
  }
}

/**
 * Unified stall detector (~800ms trigger window) for ground, water,
 * travel, and recenter movement loops, sharing StuckWatchdog's implementation.
 */
export class StallDetector extends StuckWatchdog {
  constructor(opts: StuckWatchdogOptions = {}) {
    super({ windowMs: 400, stallThreshold: 2, ...opts });
  }
}

interface OscillationCellPos {
  x: number;
  y: number;
  z: number;
  medium: string;
}

const nearOscCell = (a: OscillationCellPos, b: OscillationCellPos): boolean =>
  a.medium === b.medium &&
  Math.abs(a.y - b.y) <= 1 &&
  Math.abs(a.x - b.x) <= 1 &&
  Math.abs(a.z - b.z) <= 1;

/**
 * Macro-level oscillation & stagnation detector across replanning rounds.
 * Detects ping-pong (A->B->A->B), 3..8-cell loops, 1-block shifted back-and-forth,
 * and stagnant revisits without net heuristic improvement or confirmed world edits.
 */
export class GlobalOscillationWatchdog {
  maxStagnantRounds: number;
  minHImprovement: number;
  windowSize: number;
  bestH = Infinity;
  lastEdits = 0;
  stagnantRounds = 0;
  recentKeys: string[] = [];
  recentCells: OscillationCellPos[] = [];
  visitCounts: Map<string, number> = new Map();
  constructor({ maxStagnantRounds = 4, minHImprovement = 0.5, windowSize = 24 }: OscillationWatchdogOptions = {}) {
    this.maxStagnantRounds = Math.max(2, maxStagnantRounds);
    this.minHImprovement = minHImprovement;
    this.windowSize = Math.max(16, windowSize);
    this.reset();
  }
  reset() {
    this.bestH = Infinity;
    this.lastEdits = 0;
    this.stagnantRounds = 0;
    this.recentKeys = [];
    this.recentCells = [];
    this.visitCounts = new Map();
  }
  record(stance: WatchdogStanceLike | null | undefined, h: number, editCount = 0) {
    if (!stance) return { oscillating: false, reason: null as string | null, stagnantRounds: this.stagnantRounds, bestH: this.bestH };
    const cx = Math.floor(stance.x);
    const cy = Math.floor(stance.y);
    const cz = Math.floor(stance.z);
    const medium = stance.medium ?? 'ground';
    const k = `${cx},${cy},${cz}:${medium}`;
    const improvedH = Number.isFinite(h) && (this.bestH === Infinity || h < this.bestH - this.minHImprovement);
    const edited = editCount > this.lastEdits;
    if (improvedH || edited) {
      if (Number.isFinite(h) && h < this.bestH) this.bestH = h;
      this.lastEdits = Math.max(this.lastEdits, editCount);
      this.stagnantRounds = 0;
    } else {
      this.stagnantRounds++;
    }
    this.recentKeys.push(k);
    this.recentCells.push({ x: cx, y: cy, z: cz, medium });
    if (this.recentKeys.length > this.windowSize) this.recentKeys.shift();
    if (this.recentCells.length > this.windowSize) this.recentCells.shift();
    const visits = (this.visitCounts.get(k) ?? 0) + 1;
    this.visitCounts.set(k, visits);

    const n = this.recentKeys.length;
    if (this.stagnantRounds >= 2) {
      for (let period = 2; period <= 8; period++) {
        if (n < period * 2) break;
        let exactMatch = true;
        let allSame = true;
        for (let idx = 0; idx < period; idx++) {
          const a = this.recentKeys[n - 1 - idx];
          const b = this.recentKeys[n - 1 - idx - period];
          if (a !== b) {
            exactMatch = false;
            break;
          }
          if (idx > 0 && a !== this.recentKeys[n - 1]) allSame = false;
        }
        if (exactMatch && !allSame) {
          return {
            oscillating: true,
            reason: period === 2 ? 'ping_pong' : `cycle_${period}`,
            stagnantRounds: this.stagnantRounds,
            bestH: this.bestH,
          };
        }
      }
    }

    // Detect 1-block shifted back-and-forth or 2..8-step shifted loops without false-triggering on monotonic travel.
    if (this.stagnantRounds >= 3) {
      for (let period = 2; period <= 8; period++) {
        if (n < period * 2) break;
        let nearMatch = true;
        for (let idx = 0; idx < period; idx++) {
          if (!nearOscCell(this.recentCells[n - 1 - idx], this.recentCells[n - 1 - idx - period])) {
            nearMatch = false;
            break;
          }
        }
        if (!nearMatch) continue;
        const startIdx = n - period * 2;
        let pathLen = 0;
        for (let j = startIdx + 1; j < n; j++) {
          pathLen += distance(this.recentCells[j - 1], this.recentCells[j]);
        }
        const netDisp = distance(this.recentCells[startIdx], this.recentCells[n - 1]);
        if (pathLen >= 2 && netDisp < pathLen * 0.55) {
          return {
            oscillating: true,
            reason: period === 2 ? 'shifted_ping_pong' : `shifted_cycle_${period}`,
            stagnantRounds: this.stagnantRounds,
            bestH: this.bestH,
          };
        }
      }
    }

    if (this.stagnantRounds >= this.maxStagnantRounds && visits >= 3) {
      return {
        oscillating: true,
        reason: 'stagnant_revisit',
        stagnantRounds: this.stagnantRounds,
        bestH: this.bestH,
      };
    }

    const clusterSpan = this.maxStagnantRounds + 2;
    if (this.stagnantRounds >= clusterSpan && n >= clusterSpan) {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (let j = n - clusterSpan; j < n; j++) {
        const c = this.recentCells[j];
        if (c.x < minX) minX = c.x;
        if (c.x > maxX) maxX = c.x;
        if (c.y < minY) minY = c.y;
        if (c.y > maxY) maxY = c.y;
        if (c.z < minZ) minZ = c.z;
        if (c.z > maxZ) maxZ = c.z;
      }
      if (maxX - minX <= 2 && maxZ - minZ <= 2 && maxY - minY <= 1) {
        return {
          oscillating: true,
          reason: 'stagnant_cluster',
          stagnantRounds: this.stagnantRounds,
          bestH: this.bestH,
        };
      }
    }

    return { oscillating: false, reason: null as string | null, stagnantRounds: this.stagnantRounds, bestH: this.bestH };
  }
}
