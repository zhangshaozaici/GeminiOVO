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
}

export class TripMemory {
  capacity: number;
  edges: Map<string, RememberedEdge>;
  pendingDoors: Map<string, string>;
  placeConfirmSamples: number[];
  regions: RegionGraph;
  miningCache: MiningCache;
  epoch: number | undefined;
  dimension: string | undefined;
  constructor({ capacity = 256 }: { capacity?: number } = {}) {
    this.capacity = capacity;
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
    terrain: WatchdogTerrainLike | null = null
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
    this.edges.set(k, { from, to, revision, bounds, states });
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
  sample(pos: WatchdogVec3, movingIntent: boolean, waypoint?: WatchdogVec3 | null): boolean {
    if (movingIntent !== true || this.pendingWrite?.()) {
      this.pause();
      return false;
    }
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
    if (before < this.stallThreshold && this.stalls >= this.stallThreshold) this.onStall?.(now - this.stalledSince);
    return this.stalls >= this.stallThreshold;
  }
}

/**
 * Unified fast stall detector (350-500ms trigger window) for ground, water,
 * travel, and recenter movement loops, sharing StuckWatchdog's implementation.
 */
export class StallDetector extends StuckWatchdog {
  constructor(opts: StuckWatchdogOptions = {}) {
    super({ windowMs: 200, stallThreshold: 2, ...opts });
  }
}

/**
 * Macro-level oscillation & stagnation detector across replanning rounds.
 * Detects ping-pong (A->B->A->B), 3-cycles (A->B->C->A->B->C), and stagnant revisits
 * without net heuristic improvement or confirmed world edits.
 */
export class GlobalOscillationWatchdog {
  maxStagnantRounds: number;
  minHImprovement: number;
  windowSize: number;
  bestH = Infinity;
  lastEdits = 0;
  stagnantRounds = 0;
  recentKeys: string[] = [];
  visitCounts: Map<string, number> = new Map();
  constructor({ maxStagnantRounds = 4, minHImprovement = 0.1, windowSize = 12 }: OscillationWatchdogOptions = {}) {
    this.maxStagnantRounds = Math.max(2, maxStagnantRounds);
    this.minHImprovement = minHImprovement;
    this.windowSize = Math.max(6, windowSize);
    this.reset();
  }
  reset() {
    this.bestH = Infinity;
    this.lastEdits = 0;
    this.stagnantRounds = 0;
    this.recentKeys = [];
    this.visitCounts = new Map();
  }
  record(stance: WatchdogStanceLike | null | undefined, h: number, editCount = 0) {
    if (!stance) return { oscillating: false, reason: null as string | null, stagnantRounds: this.stagnantRounds, bestH: this.bestH };
    const k = `${Math.floor(stance.x)},${Math.floor(stance.y)},${Math.floor(stance.z)}:${stance.medium ?? 'ground'}`;
    const improvedH = Number.isFinite(h) && h < this.bestH - this.minHImprovement;
    const edited = editCount > this.lastEdits;
    if (improvedH || edited) {
      if (Number.isFinite(h) && h < this.bestH) this.bestH = h;
      this.lastEdits = Math.max(this.lastEdits, editCount);
      this.stagnantRounds = 0;
    } else {
      this.stagnantRounds++;
    }
    this.recentKeys.push(k);
    if (this.recentKeys.length > this.windowSize) this.recentKeys.shift();
    const visits = (this.visitCounts.get(k) ?? 0) + 1;
    this.visitCounts.set(k, visits);

    const n = this.recentKeys.length;
    const cycle2 =
      n >= 4 &&
      this.recentKeys[n - 1] === this.recentKeys[n - 3] &&
      this.recentKeys[n - 2] === this.recentKeys[n - 4] &&
      this.recentKeys[n - 1] !== this.recentKeys[n - 2];
    const cycle3 =
      n >= 6 &&
      this.recentKeys[n - 1] === this.recentKeys[n - 4] &&
      this.recentKeys[n - 2] === this.recentKeys[n - 5] &&
      this.recentKeys[n - 3] === this.recentKeys[n - 6] &&
      (this.recentKeys[n - 1] !== this.recentKeys[n - 2] || this.recentKeys[n - 2] !== this.recentKeys[n - 3]);

    if ((cycle2 || cycle3) && this.stagnantRounds >= 2) {
      return {
        oscillating: true,
        reason: cycle2 ? 'ping_pong' : 'cycle_3',
        stagnantRounds: this.stagnantRounds,
        bestH: this.bestH,
      };
    }
    if (this.stagnantRounds >= this.maxStagnantRounds && visits >= 3) {
      return {
        oscillating: true,
        reason: 'stagnant_revisit',
        stagnantRounds: this.stagnantRounds,
        bestH: this.bestH,
      };
    }
    return { oscillating: false, reason: null as string | null, stagnantRounds: this.stagnantRounds, bestH: this.bestH };
  }
}
