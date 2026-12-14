import { setImmediate as yieldTurn } from 'node:timers/promises';
import type {
  BlockMatch,
  ClusterAsyncOptions,
  ClusterMatch,
  ClusterOptions,
  ClusterPickSampleFn,
  ClusterPickSampleWalkFn,
  HeapMatchEntry,
  QueryTurnLike,
  SectionCoordEntry,
  Vec3Like,
} from './types.js';

const cellKey = (x: number, y: number, z: number): string => `${x},${y},${z}`;
const PACK_BIAS = 65536;
const PACK_STRIDE = 131072;
const PACK_STRIDE_X = PACK_STRIDE * PACK_STRIDE;
const PACK_MAX_OFFSET = 65000;
const NEIGHBOR_DELTAS: readonly number[] = Object.freeze((() => {
  const deltas: number[] = [];
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dz = -1; dz <= 1; dz++) {
        if (dx === 0 && dy === 0 && dz === 0) continue;
        deltas.push(dx * PACK_STRIDE_X + dy * PACK_STRIDE + dz);
      }
    }
  }
  return deltas;
})());

interface ClusterBfsStats {
  sumX: number;
  sumY: number;
  sumZ: number;
  minY: number;
  maxY: number;
  maxDist: number;
  sample: BlockMatch;
}

interface ClusterBfsState<K extends number | string> extends ClusterBfsStats {
  queue: BlockMatch[];
  qKeys: K[];
}

export interface ClusterGroup extends ClusterBfsStats {
  members: BlockMatch[];
}

export interface ClusterEarlyExitTracker {
  lastModCount: number;
  lastReplacements: number;
  lastBestDistSq: number;
  threshold: number;
  scansSinceEval: number;
  evalDeferred: boolean;
  cachedGroups: ClusterGroup[] | null;
}

export function createClusterEarlyExitTracker(): ClusterEarlyExitTracker {
  return {
    lastModCount: -1,
    lastReplacements: 0,
    lastBestDistSq: Infinity,
    threshold: Infinity,
    scansSinceEval: 0,
    evalDeferred: false,
    cachedGroups: null,
  };
}

type ClusterKeyConfig =
  | { packed: true; keyOf: (x: number, y: number, z: number) => number }
  | { packed: false; keyOf: (x: number, y: number, z: number) => string };

type ClusterScanInit =
  | { packed: true; byKey: Map<number, BlockMatch>; keys: number[] }
  | { packed: false; byKey: Map<string, BlockMatch>; keys: string[] };

function canPackClusterMatches(matches: readonly BlockMatch[], ox: number, oy: number, oz: number): boolean {
  for (let i = 0; i < matches.length; i++) {
    const p = matches[i].pos;
    if (
      Math.abs(p.x - ox) > PACK_MAX_OFFSET ||
      Math.abs(p.y - oy) > PACK_MAX_OFFSET ||
      Math.abs(p.z - oz) > PACK_MAX_OFFSET
    ) {
      return false;
    }
  }
  return true;
}

function buildClusterKeyFn(matches: readonly BlockMatch[], origin: Vec3Like | null | undefined): ClusterKeyConfig {
  const ox = Math.floor(origin?.x ?? 0);
  const oy = Math.floor(origin?.y ?? 0);
  const oz = Math.floor(origin?.z ?? 0);
  if (canPackClusterMatches(matches, ox, oy, oz)) {
    return {
      packed: true,
      keyOf: (x: number, y: number, z: number) =>
        ((x - ox + PACK_BIAS) * PACK_STRIDE + (y - oy + PACK_BIAS)) * PACK_STRIDE + (z - oz + PACK_BIAS),
    };
  }
  return { packed: false, keyOf: cellKey };
}

function finalizeClusters(clusters: ClusterMatch[], limit: number, truncated: boolean): ClusterMatch[] {
  clusters.sort(
    (a, b) =>
      a.distance - b.distance ||
      a.samplePos.x - b.samplePos.x ||
      a.samplePos.y - b.samplePos.y ||
      a.samplePos.z - b.samplePos.z ||
      a.block.localeCompare(b.block),
  );
  const out = Number.isFinite(limit) ? clusters.slice(0, limit) : clusters;
  if (truncated) {
    Object.defineProperty(out, 'truncated', { value: true, enumerable: false });
  }
  return out;
}

function buildClusterObject(
  st: ClusterBfsStats,
  count: number,
  chosen: BlockMatch,
  truncated: boolean,
  includeMeta: boolean,
): ClusterMatch {
  const item: ClusterMatch = {
    center: {
      x: Number((st.sumX / count).toFixed(2)),
      y: Number((st.sumY / count).toFixed(2)),
      z: Number((st.sumZ / count).toFixed(2)),
    },
    samplePos: { ...chosen.pos },
    count,
    minY: st.minY,
    maxY: st.maxY,
    distance: chosen.distance,
    block: chosen.block,
    ...(chosen.exposure !== undefined && { exposure: chosen.exposure }),
    ...(chosen.waterAdjacent !== undefined && { waterAdjacent: chosen.waterAdjacent }),
    ...(chosen.waterAbove !== undefined && { waterAbove: chosen.waterAbove }),
    ...(truncated && { truncated: true }),
  };
  if (includeMeta) {
    Object.defineProperty(item, '_maxDist', { value: st.maxDist, enumerable: false });
  }
  return item;
}

function initClusterScan(matches: readonly BlockMatch[], origin: Vec3Like | null | undefined): ClusterScanInit {
  const cfg = buildClusterKeyFn(matches, origin);
  if (cfg.packed) {
    const byKey = new Map<number, BlockMatch>();
    const keys = new Array<number>(matches.length);
    for (let i = 0; i < matches.length; i++) {
      const m = matches[i];
      const k = cfg.keyOf(m.pos.x, m.pos.y, m.pos.z);
      keys[i] = k;
      byKey.set(k, m);
    }
    return { packed: true, byKey, keys };
  }
  const byKey = new Map<string, BlockMatch>();
  const keys = new Array<string>(matches.length);
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const k = cfg.keyOf(m.pos.x, m.pos.y, m.pos.z);
    keys[i] = k;
    byKey.set(k, m);
  }
  return { packed: false, byKey, keys };
}

function updateBfsStats<K extends number | string>(st: ClusterBfsState<K>, cur: BlockMatch): void {
  const { x, y, z } = cur.pos;
  st.sumX += x;
  st.sumY += y;
  st.sumZ += z;
  if (y < st.minY) st.minY = y;
  if (y > st.maxY) st.maxY = y;
  if (cur.distance > st.maxDist) st.maxDist = cur.distance;
  const sp = st.sample.pos;
  if (
    cur.distance < st.sample.distance ||
    (cur.distance === st.sample.distance &&
      (x < sp.x || (x === sp.x && (y < sp.y || (y === sp.y && z < sp.z)))))
  ) {
    st.sample = cur;
  }
}

function stepPackedBfsNode(st: ClusterBfsState<number>, qi: number, byKey: Map<number, BlockMatch>): void {
  const cur = st.queue[qi];
  const ck = st.qKeys[qi];
  updateBfsStats(st, cur);
  for (let d = 0; d < 26; d++) {
    const nk = ck + NEIGHBOR_DELTAS[d];
    const neighbor = byKey.get(nk);
    if (!neighbor || neighbor.block !== cur.block) continue;
    byKey.delete(nk);
    st.queue.push(neighbor);
    st.qKeys.push(nk);
  }
}

function stepStringBfsNode(st: ClusterBfsState<string>, qi: number, byKey: Map<string, BlockMatch>): void {
  const cur = st.queue[qi];
  const { x, y, z } = cur.pos;
  updateBfsStats(st, cur);
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dz = -1; dz <= 1; dz++) {
        if (dx === 0 && dy === 0 && dz === 0) continue;
        const nk = cellKey(x + dx, y + dy, z + dz);
        const neighbor = byKey.get(nk);
        if (!neighbor || neighbor.block !== cur.block) continue;
        byKey.delete(nk);
        st.queue.push(neighbor);
        st.qKeys.push(nk);
      }
    }
  }
}

const NEVER_YIELD = (): boolean => false;

function* walkClusterMatches(
  matches: readonly BlockMatch[],
  origin: Vec3Like | null | undefined,
  limit: number,
  {
    truncated = false,
    includeMeta = false,
    yieldBudgetMs = Infinity,
    shouldYield = null,
    pickExposure = null,
    pickExposureWalk = null,
  }: ClusterOptions = {},
): Generator<void, ClusterMatch[], void> {
  if (!matches.length) return [];
  const scan = initClusterScan(matches, origin);
  const clusters: ClusterMatch[] = [];
  const localTimed = !shouldYield && Number.isFinite(yieldBudgetMs);
  let localSliceStart = localTimed ? performance.now() : 0;
  const checkYield: (() => boolean) | null = shouldYield
    ?? (localTimed ? () => performance.now() - localSliceStart >= yieldBudgetMs : null);
  const maybeResetLocalSlice = (): void => {
    if (localTimed) localSliceStart = performance.now();
  };
  if (checkYield?.()) {
    yield;
    maybeResetLocalSlice();
  }
  let steps = 0;
  let outerSteps = 0;
  if (scan.packed) {
    const { byKey, keys } = scan;
    for (let i = 0; i < matches.length; i++) {
      const sk = keys[i];
      if (!byKey.has(sk)) continue;
      byKey.delete(sk);
      const seed = matches[i];
      const st: ClusterBfsState<number> = {
        queue: [seed],
        qKeys: [sk],
        sumX: 0,
        sumY: 0,
        sumZ: 0,
        minY: Infinity,
        maxY: -Infinity,
        maxDist: 0,
        sample: seed,
      };
      for (let qi = 0; qi < st.queue.length; qi++) {
        stepPackedBfsNode(st, qi, byKey);
        if (checkYield && (++steps & 255) === 0 && checkYield()) {
          yield;
          maybeResetLocalSlice();
        }
      }
      const chosen = pickExposureWalk
        ? yield* pickExposureWalk(st.queue, checkYield ?? NEVER_YIELD)
        : pickExposure
          ? pickExposure(st.queue)
          : st.sample;
      if (localTimed && pickExposureWalk) maybeResetLocalSlice();
      clusters.push(buildClusterObject(st, st.queue.length, chosen, truncated, includeMeta));
      if (checkYield && ((++outerSteps & 31) === 0 || st.queue.length >= 16) && checkYield()) {
        yield;
        maybeResetLocalSlice();
      }
    }
  } else {
    const { byKey, keys } = scan;
    for (let i = 0; i < matches.length; i++) {
      const sk = keys[i];
      if (!byKey.has(sk)) continue;
      byKey.delete(sk);
      const seed = matches[i];
      const st: ClusterBfsState<string> = {
        queue: [seed],
        qKeys: [sk],
        sumX: 0,
        sumY: 0,
        sumZ: 0,
        minY: Infinity,
        maxY: -Infinity,
        maxDist: 0,
        sample: seed,
      };
      for (let qi = 0; qi < st.queue.length; qi++) {
        stepStringBfsNode(st, qi, byKey);
        if (checkYield && (++steps & 255) === 0 && checkYield()) {
          yield;
          maybeResetLocalSlice();
        }
      }
      const chosen = pickExposureWalk
        ? yield* pickExposureWalk(st.queue, checkYield ?? NEVER_YIELD)
        : pickExposure
          ? pickExposure(st.queue)
          : st.sample;
      if (localTimed && pickExposureWalk) maybeResetLocalSlice();
      clusters.push(buildClusterObject(st, st.queue.length, chosen, truncated, includeMeta));
      if (checkYield && ((++outerSteps & 31) === 0 || st.queue.length >= 16) && checkYield()) {
        yield;
        maybeResetLocalSlice();
      }
    }
  }
  if (clusters.length > 64 && checkYield?.()) {
    yield;
    maybeResetLocalSlice();
  }
  return finalizeClusters(clusters, limit, truncated);
}

export function clusterMatches(
  matches: readonly BlockMatch[],
  origin: Vec3Like | null | undefined,
  limit: number,
  opts: ClusterOptions = {},
): ClusterMatch[] {
  const it = walkClusterMatches(matches, origin, limit, opts);
  let res = it.next();
  while (!res.done) {
    res = it.next();
  }
  return res.value;
}

export async function clusterMatchesAsync(
  matches: readonly BlockMatch[],
  origin: Vec3Like | null | undefined,
  limit: number,
  { checkCtx = null, turn = null, yieldBudgetMs = 4, ...opts }: ClusterAsyncOptions = {},
): Promise<ClusterMatch[]> {
  const it = walkClusterMatches(matches, origin, limit, {
    ...opts,
    ...(turn ? { shouldYield: () => turn.shouldYield() } : { yieldBudgetMs }),
  });
  let res = it.next();
  while (!res.done) {
    if (turn) {
      await turn.yieldNow();
    } else {
      await yieldTurn();
      checkCtx?.();
    }
    res = it.next();
  }
  if (!turn) checkCtx?.();
  return res.value;
}

export class BoundedMatchHeap {
  declare limit: number;
  declare items: HeapMatchEntry[];
  declare modCount: number;
  declare replacements: number;
  declare minDistSq: number;
  declare minMutatedDistSq: number;

  constructor(limit: number) {
    this.limit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : Infinity;
    this.items = [];
    this.modCount = 0;
    this.replacements = 0;
    this.minDistSq = Infinity;
    this.minMutatedDistSq = Infinity;
  }

  resetMutationWindow(): void {
    this.minMutatedDistSq = Infinity;
  }

  get size(): number {
    return this.items.length;
  }

  isFull(): boolean {
    return this.items.length >= this.limit;
  }

  worstDistSq(): number {
    return this.items.length ? this.items[0].distSq : Infinity;
  }

  // Max-heap ordered so index 0 is the worst (largest distance, then tie-break) item.
  _worse(a: HeapMatchEntry, b: HeapMatchEntry): boolean {
    if (a.distSq !== b.distSq) return a.distSq > b.distSq;
    if (a.x !== b.x) return a.x > b.x;
    if (a.y !== b.y) return a.y > b.y;
    if (a.z !== b.z) return a.z > b.z;
    return a.block > b.block;
  }

  wouldBeatWorst(distSq: number, x: number, y: number, z: number, block: string): boolean {
    if (!this.isFull()) return true;
    const w = this.items[0];
    if (distSq !== w.distSq) return distSq < w.distSq;
    if (x !== w.x) return x < w.x;
    if (y !== w.y) return y < w.y;
    if (z !== w.z) return z < w.z;
    return block < w.block;
  }

  push(entry: HeapMatchEntry): void {
    if (this.limit === 0) return;
    if (this.items.length < this.limit) {
      this.items.push(entry);
      this._siftUp(this.items.length - 1);
      if (entry.distSq < this.minDistSq) this.minDistSq = entry.distSq;
      if (entry.distSq < this.minMutatedDistSq) this.minMutatedDistSq = entry.distSq;
      this.modCount++;
      return;
    }
    if (this._worse(this.items[0], entry)) {
      this.items[0] = entry;
      this._siftDown(0);
      if (entry.distSq < this.minDistSq) this.minDistSq = entry.distSq;
      if (entry.distSq < this.minMutatedDistSq) this.minMutatedDistSq = entry.distSq;
      this.modCount++;
      this.replacements++;
    }
  }

  _siftUp(idx: number): void {
    const arr = this.items;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (!this._worse(arr[idx], arr[parent])) break;
      const tmp = arr[idx];
      arr[idx] = arr[parent];
      arr[parent] = tmp;
      idx = parent;
    }
  }

  _siftDown(idx: number): void {
    const arr = this.items;
    const len = arr.length;
    for (;;) {
      const left = idx * 2 + 1;
      const right = left + 1;
      let largest = idx;
      if (left < len && this._worse(arr[left], arr[largest])) largest = left;
      if (right < len && this._worse(arr[right], arr[largest])) largest = right;
      if (largest === idx) break;
      const tmp = arr[idx];
      arr[idx] = arr[largest];
      arr[largest] = tmp;
      idx = largest;
    }
  }

  toSortedResults(): BlockMatch[] {
    return this.items
      .slice()
      .sort(
        (a, b) =>
          a.distance - b.distance ||
          a.pos.x - b.pos.x ||
          a.pos.y - b.pos.y ||
          a.pos.z - b.pos.z ||
          a.block.localeCompare(b.block),
      )
      .map(({ block, pos, distance }) => ({ block, pos, distance }));
  }
}

// Conservative upper margin strictly exceeding sqrt(3) (~1.73205) for 26-neighbor
// Euclidean distance delta when a heap replacement evicts a bridge voxel.
const REPLACED_NEIGHBOR_MARGIN = 1.74;

function* walkClusterGroups(
  matches: readonly BlockMatch[],
  origin: Vec3Like | null | undefined,
  shouldYield: (() => boolean) | null,
): Generator<void, ClusterGroup[], void> {
  if (!matches.length) return [];
  const scan = initClusterScan(matches, origin);
  const groups: ClusterGroup[] = [];
  if (shouldYield?.()) yield;
  let steps = 0;
  let outerSteps = 0;
  if (scan.packed) {
    const { byKey, keys } = scan;
    for (let i = 0; i < matches.length; i++) {
      const sk = keys[i];
      if (!byKey.has(sk)) continue;
      byKey.delete(sk);
      const seed = matches[i];
      const st: ClusterBfsState<number> = {
        queue: [seed],
        qKeys: [sk],
        sumX: 0,
        sumY: 0,
        sumZ: 0,
        minY: Infinity,
        maxY: -Infinity,
        maxDist: 0,
        sample: seed,
      };
      for (let qi = 0; qi < st.queue.length; qi++) {
        stepPackedBfsNode(st, qi, byKey);
        if (shouldYield && (++steps & 255) === 0 && shouldYield()) yield;
      }
      groups.push({
        members: st.queue,
        sumX: st.sumX,
        sumY: st.sumY,
        sumZ: st.sumZ,
        minY: st.minY,
        maxY: st.maxY,
        maxDist: st.maxDist,
        sample: st.sample,
      });
      if (shouldYield && ((++outerSteps & 31) === 0 || st.queue.length >= 16) && shouldYield()) yield;
    }
  } else {
    const { byKey, keys } = scan;
    for (let i = 0; i < matches.length; i++) {
      const sk = keys[i];
      if (!byKey.has(sk)) continue;
      byKey.delete(sk);
      const seed = matches[i];
      const st: ClusterBfsState<string> = {
        queue: [seed],
        qKeys: [sk],
        sumX: 0,
        sumY: 0,
        sumZ: 0,
        minY: Infinity,
        maxY: -Infinity,
        maxDist: 0,
        sample: seed,
      };
      for (let qi = 0; qi < st.queue.length; qi++) {
        stepStringBfsNode(st, qi, byKey);
        if (shouldYield && (++steps & 255) === 0 && shouldYield()) yield;
      }
      groups.push({
        members: st.queue,
        sumX: st.sumX,
        sumY: st.sumY,
        sumZ: st.sumZ,
        minY: st.minY,
        maxY: st.maxY,
        maxDist: st.maxDist,
        sample: st.sample,
      });
      if (shouldYield && ((++outerSteps & 31) === 0 || st.queue.length >= 16) && shouldYield()) yield;
    }
  }
  return groups;
}

function computeEarlyExitThreshold(groups: readonly ClusterGroup[], limit: number): number {
  if (groups.length < limit) return Infinity;
  const sorted = groups.slice().sort(
    (a, b) =>
      a.sample.distance - b.sample.distance ||
      a.sample.pos.x - b.sample.pos.x ||
      a.sample.pos.y - b.sample.pos.y ||
      a.sample.pos.z - b.sample.pos.z ||
      a.sample.block.localeCompare(b.sample.block),
  );
  let topMaxDist = 0;
  for (let c = 0; c < limit; c++) {
    if (sorted[c].maxDist > topMaxDist) topMaxDist = sorted[c].maxDist;
  }
  return topMaxDist;
}

function prepareEarlyExitEval(
  heap: BoundedMatchHeap,
  limit: number,
  secCoord: SectionCoordEntry,
  tracker: ClusterEarlyExitTracker,
  remainingSections: number,
): 'exit' | 'continue' | 'eval' {
  if (!Number.isFinite(limit) || heap.size < limit || secCoord.minDistSq <= 4) {
    return 'continue';
  }
  const safeMaxDist = Math.sqrt(secCoord.minDistSq) - 2;
  if (heap.modCount !== tracker.lastModCount) {
    const replaced = heap.replacements !== tracker.lastReplacements;
    const closerImproved = heap.minDistSq < (tracker.lastBestDistSq ?? Infinity);
    const shouldEval =
      tracker.evalDeferred ||
      tracker.lastModCount < 0 ||
      (tracker.scansSinceEval ?? 0) >= 4 ||
      remainingSections <= 4 ||
      replaced ||
      closerImproved ||
      safeMaxDist >= tracker.threshold;
    if (!shouldEval) {
      return 'continue';
    }
    const minMutDist = Math.sqrt(heap.minMutatedDistSq);
    const lowerBound = tracker.lastModCount < 0
      ? Math.sqrt(heap.minDistSq)
      : replaced
        ? Math.min(tracker.threshold, minMutDist - REPLACED_NEIGHBOR_MARGIN)
        : Math.min(tracker.threshold, minMutDist);
    if (safeMaxDist < lowerBound) {
      tracker.evalDeferred = true;
      return 'continue';
    }
    return 'eval';
  }
  return safeMaxDist >= tracker.threshold ? 'exit' : 'continue';
}

function commitEarlyExitGroups(
  heap: BoundedMatchHeap,
  limit: number,
  secCoord: SectionCoordEntry,
  tracker: ClusterEarlyExitTracker,
  groups: ClusterGroup[],
): boolean {
  tracker.threshold = computeEarlyExitThreshold(groups, limit);
  tracker.cachedGroups = groups;
  tracker.lastModCount = heap.modCount;
  tracker.lastReplacements = heap.replacements;
  tracker.lastBestDistSq = heap.minDistSq;
  tracker.scansSinceEval = 0;
  tracker.evalDeferred = false;
  heap.resetMutationWindow();
  return Math.sqrt(secCoord.minDistSq) - 2 >= tracker.threshold;
}

export function shouldEarlyExitClustersSync(
  heap: BoundedMatchHeap,
  origin: Vec3Like | null | undefined,
  limit: number,
  secCoord: SectionCoordEntry,
  tracker: ClusterEarlyExitTracker,
  remainingSections = Infinity,
): boolean {
  const verdict = prepareEarlyExitEval(heap, limit, secCoord, tracker, remainingSections);
  if (verdict !== 'eval') return verdict === 'exit';
  const it = walkClusterGroups(heap.items, origin, null);
  let res = it.next();
  while (!res.done) res = it.next();
  return commitEarlyExitGroups(heap, limit, secCoord, tracker, res.value);
}

export async function shouldEarlyExitClustersAsync(
  heap: BoundedMatchHeap,
  origin: Vec3Like | null | undefined,
  limit: number,
  secCoord: SectionCoordEntry,
  tracker: ClusterEarlyExitTracker,
  remainingSections: number,
  turn: QueryTurnLike,
): Promise<boolean> {
  const verdict = prepareEarlyExitEval(heap, limit, secCoord, tracker, remainingSections);
  if (verdict !== 'eval') return verdict === 'exit';
  let groups: ClusterGroup[];
  if (heap.size < 256) {
    if (turn.shouldYield()) await turn.yieldNow();
    const it = walkClusterGroups(heap.items, origin, null);
    let res = it.next();
    while (!res.done) res = it.next();
    groups = res.value;
  } else {
    const it = walkClusterGroups(heap.items, origin, () => turn.shouldYield());
    let res = it.next();
    while (!res.done) {
      await turn.yieldNow();
      res = it.next();
    }
    groups = res.value;
  }
  return commitEarlyExitGroups(heap, limit, secCoord, tracker, groups);
}

export function hasReusableClusterGroups(
  tracker: ClusterEarlyExitTracker | null | undefined,
  heap: BoundedMatchHeap,
): tracker is ClusterEarlyExitTracker & { cachedGroups: ClusterGroup[] } {
  return Boolean(
    tracker?.cachedGroups &&
    tracker.lastModCount === heap.modCount &&
    tracker.lastReplacements === heap.replacements,
  );
}

export function materializeClusterGroups(
  groups: readonly ClusterGroup[],
  limit: number,
  {
    truncated = false,
    includeMeta = false,
    pickExposure = null,
  }: { truncated?: boolean; includeMeta?: boolean; pickExposure?: ClusterPickSampleFn | null } = {},
): ClusterMatch[] {
  const clusters: ClusterMatch[] = [];
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    const chosen = pickExposure ? pickExposure(g.members) : g.sample;
    clusters.push(buildClusterObject(g, g.members.length, chosen, truncated, includeMeta));
  }
  return finalizeClusters(clusters, limit, truncated);
}

export async function materializeClusterGroupsAsync(
  groups: readonly ClusterGroup[],
  limit: number,
  {
    truncated = false,
    includeMeta = false,
    turn,
    pickExposure = null,
    pickExposureWalk = null,
  }: {
    truncated?: boolean;
    includeMeta?: boolean;
    turn: QueryTurnLike;
    pickExposure?: ClusterPickSampleFn | null;
    pickExposureWalk?: ClusterPickSampleWalkFn | null;
  },
): Promise<ClusterMatch[]> {
  const clusters: ClusterMatch[] = [];
  const checkYield = (): boolean => turn.shouldYield();
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    let chosen: BlockMatch;
    if (pickExposureWalk) {
      const it = pickExposureWalk(g.members, checkYield);
      let r = it.next();
      while (!r.done) {
        await turn.yieldNow();
        r = it.next();
      }
      chosen = r.value;
    } else if (pickExposure) {
      chosen = pickExposure(g.members);
    } else {
      chosen = g.sample;
    }
    clusters.push(buildClusterObject(g, g.members.length, chosen, truncated, includeMeta));
    if (((i & 31) === 0 || g.members.length >= 16) && turn.shouldYield()) {
      await turn.yieldNow();
    }
  }
  if (clusters.length > 64 && turn.shouldYield()) {
    await turn.yieldNow();
  }
  return finalizeClusters(clusters, limit, truncated);
}
