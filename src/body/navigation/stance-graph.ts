import { cell, colKey2D, key } from './terrain.js';
import type {
  BucketStateLike,
  RouteStateLike,
  StanceBucketSearchLike,
  StanceLabel,
  StancePos,
  TerrainCellDesc,
  TerrainViewLike,
  Vec3Like,
} from './types.js';

export type { RouteStateLike, StanceBucketSearchLike, StanceLabel, StancePos } from './types.js';

const STANCE_XZ_OFFSET = 524288; // 2^19 -> covers x, z in [-524288, 524287]
const STANCE_XZ_SPAN = 1048576;  // 2^20
const STANCE_Y_OFFSET = 512;     // covers y in [-512, 1535]
const STANCE_Y_SPAN = 2048;      // 2^11; 20 + 20 + 11 + 2 = 53 bits <= Number.MAX_SAFE_INTEGER

export function stanceKey(p: StancePos): number | string {
  const med = p.medium ?? 'ground';
  const medCode = med === 'ground' ? 0 : med === 'water' ? 1 : med === 'climb' ? 2 : -1;
  if (medCode >= 0 && Number.isInteger(p.x) && Number.isInteger(p.y) && Number.isInteger(p.z)) {
    const ux = p.x + STANCE_XZ_OFFSET;
    const uz = p.z + STANCE_XZ_OFFSET;
    const uy = p.y + STANCE_Y_OFFSET;
    if (ux >= 0 && ux < STANCE_XZ_SPAN && uz >= 0 && uz < STANCE_XZ_SPAN && uy >= 0 && uy < STANCE_Y_SPAN) {
      return ((uy * 4 + medCode) * STANCE_XZ_SPAN + ux) * STANCE_XZ_SPAN + uz;
    }
  }
  return key(p) + '|' + med;
}
export const stanceCenter = (p: Vec3Like): Vec3Like => ({ x: p.x + 0.5, y: p.y, z: p.z + 0.5 });
export const stanceBucket = (p: StancePos): number | string => stanceKey(p);

const localTag = (b: TerrainCellDesc | string | null | undefined): string | number =>
  b == null ? 'U' : typeof b === 'string' ? b : (b.stateId ?? b.name ?? '?');

export function computeLocalEditSignature(p: RouteStateLike | null | undefined): string {
  const changes = p?.changes;
  if (!changes?.size || !Number.isFinite(p?.x) || !Number.isFinite(p?.y) || !Number.isFinite(p?.z)) return '';
  const cx = Math.floor(p!.x), cy = Math.floor(p!.y), cz = Math.floor(p!.z);
  if ('forEachLocal' in changes && typeof changes.forEachLocal === 'function') {
    let single: [number, string] | null = null;
    let hits: [number, string][] | null = null;
    changes.forEachLocal(cx, cy, cz, (code, dx, dy, dz, b) => {
      const token = `${dx},${dy},${dz}:${localTag(b)};`;
      if (single === null) { single = [code, token]; return; }
      if (!hits) hits = [single];
      hits.push([code, token]);
    });
    if (!hits) return single ? (single as [number, string])[1] : '';
    const list: [number, string][] = hits;
    list.sort((a, b) => a[0] - b[0]);
    let sig = '';
    for (let i = 0; i < list.length; i++) sig += list[i][1];
    return sig;
  }
  if (changes.size <= 12) {
    let single: [number, string] | null = null, hits: [number, string][] | null = null;
    for (const [k, b] of changes) {
      const first = k.indexOf(','), last = k.lastIndexOf(',');
      const dx = Number(k.slice(0, first)) - cx;
      if (dx < -1 || dx > 1) continue;
      const dy = Number(k.slice(first + 1, last)) - cy;
      if (dy < -1 || dy > 2) continue;
      const dz = Number(k.slice(last + 1)) - cz;
      if (dz < -1 || dz > 1) continue;
      const code = ((dx + 1) * 4 + (dy + 1)) * 3 + (dz + 1);
      const token = `${dx},${dy},${dz}:${localTag(b)};`;
      if (single === null) { single = [code, token]; continue; }
      if (!hits) hits = [single];
      hits.push([code, token]);
    }
    if (!hits) return single ? single[1] : '';
    hits.sort((a, b) => a[0] - b[0]);
    let sig = '';
    for (let i = 0; i < hits.length; i++) sig += hits[i][1];
    return sig;
  }
  let sig = '';
  for (let dx = -1; dx <= 1; dx++) {
    const x = cx + dx;
    for (let dy = -1; dy <= 2; dy++) {
      const y = cy + dy, prefix = `${x},${y},`;
      for (let dz = -1; dz <= 1; dz++) {
        const b = changes.get(prefix + (cz + dz));
        if (b !== undefined) sig += `${dx},${dy},${dz}:${localTag(b)};`;
      }
    }
  }
  return sig;
}

export function localEditSignature(p: RouteStateLike | null | undefined): string {
  if (typeof p?.localEditSig === 'string') return p.localEditSig;
  return computeLocalEditSignature(p);
}

function noLess<K>(a: Map<K, number> | null | undefined, b: Map<K, number> | null | undefined): boolean {
  if (a === b || !b?.size) return true;
  if (!a?.size) {
    for (const n of b.values()) if (n > 0) return false;
    return true;
  }
  for (const [id, n] of b) {
    if ((a.get(id) ?? 0) < n) return false;
  }
  return true;
}

function toolsDominate(
  aTools: Map<number | string, number> | null | undefined,
  bTools: Map<number | string, number> | null | undefined,
  maxBreakNeeded = 2,
): boolean {
  if (aTools === bTools || !bTools?.size) return true;
  const threshold = Math.max(2, maxBreakNeeded) + 1;
  for (const [id, bRem] of bTools) {
    if (bRem <= 0) continue;
    const aRem = aTools?.get(id) ?? 0;
    if (aRem > threshold && bRem > threshold) continue;
    if (aRem < bRem) return false;
  }
  return true;
}

export function routeDominates(a: RouteStateLike, b: RouteStateLike): boolean {
  if ((a.remainingBreak ?? 0) < (b.remainingBreak ?? 0) ||
      (a.remainingBlocks ?? 0) < (b.remainingBlocks ?? 0) ||
      (a.remainingDoors ?? 0) < (b.remainingDoors ?? 0)) return false;
  const aNoChanges = !a.changes?.size, bNoChanges = !b.changes?.size;
  if (aNoChanges && bNoChanges &&
      a.scaffoldRemaining === b.scaffoldRemaining &&
      a.remainingTools === b.remainingTools &&
      (a.localEditSig ?? '') === '' && (b.localEditSig ?? '') === '') {
    return true;
  }
  return noLess(a.scaffoldRemaining, b.scaffoldRemaining) &&
    toolsDominate(a.remainingTools, b.remainingTools, Math.max(a.remainingBreak ?? 0, b.remainingBreak ?? 0, 2)) &&
    localEditSignature(a) === localEditSignature(b);
}

const mapSum = (m: Map<string | number | null, number> | null | undefined): number => {
  if (!m?.size) return 0;
  let total = 0;
  for (const n of m.values()) total += n;
  return total;
};

export function budgetRank(p: BucketStateLike): number {
  return (p.remainingBreak ?? 0) + (p.remainingBlocks ?? 0) + (p.remainingDoors ?? 0) * 0.25;
}

function selectStanceBucketKeepers<T extends BucketStateLike, TKey = string | number>(
  bucket: Set<StanceLabel<T, TKey>>,
  dominates: (a: T, b: T) => boolean,
): { bestG: StanceLabel<T, TKey> | null; bestBudget: StanceLabel<T, TKey> | null; bestScore: number; bestSub: number } {
  let bestG: StanceLabel<T, TKey> | null = null;
  for (const label of bucket) {
    if (!bestG || label.g < bestG.g - 1e-9 ||
        (Math.abs(label.g - bestG.g) <= 1e-9 && (budgetRank(label.data) > budgetRank(bestG.data) ||
          (budgetRank(label.data) === budgetRank(bestG.data) && label.order < bestG.order)))) {
      bestG = label;
    }
  }
  let bestBudget: StanceLabel<T, TKey> | null = null, bestScore = -Infinity, bestSub = -Infinity;
  for (const label of bucket) {
    if (label === bestG) continue;
    if (bestG && bestG.g <= label.g && dominates(bestG.data, label.data)) continue;
    const score = budgetRank(label.data);
    const sub = mapSum(label.data.scaffoldRemaining) + mapSum(label.data.remainingTools);
    if (!bestBudget || score > bestScore || (score === bestScore && (sub > bestSub ||
        (sub === bestSub && (label.g < bestBudget.g - 1e-9 ||
          (Math.abs(label.g - bestBudget.g) <= 1e-9 && label.order < bestBudget.order)))))) {
      bestBudget = label;
      bestScore = score;
      bestSub = sub;
    }
  }
  return { bestG, bestBudget, bestScore, bestSub };
}

function defaultDominates<T extends BucketStateLike>(a: T, b: T): boolean {
  if ('x' in a && 'x' in b) {
    return routeDominates(a as T & RouteStateLike, b as T & RouteStateLike);
  }
  return (a.remainingBreak ?? 0) >= (b.remainingBreak ?? 0) &&
    (a.remainingBlocks ?? 0) >= (b.remainingBlocks ?? 0) &&
    (a.remainingDoors ?? 0) >= (b.remainingDoors ?? 0);
}

export function canEnterStanceBucket<T extends BucketStateLike, TKey = string | number>(
  bucket: Set<StanceLabel<T, TKey>> | null | undefined,
  data: T,
  g: number,
  dominates?: (a: T, b: T) => boolean,
  maxLabels = 4,
): boolean {
  if (!bucket || maxLabels <= 0 || bucket.size < maxLabels) return true;
  const dom = dominates ?? defaultDominates;
  const { bestG, bestBudget, bestScore, bestSub } = selectStanceBucketKeepers(bucket, dom);
  if (!bestG) return true;
  const incomingRank = budgetRank(data);
  if (g < bestG.g - 1e-9 || (Math.abs(g - bestG.g) <= 1e-9 && incomingRank > budgetRank(bestG.data))) return true;
  if (bestG.g <= g && dom(bestG.data, data)) return false;
  if (maxLabels === 1) return false;
  if (!bestBudget) return true;
  if (incomingRank > bestScore) return true;
  if (incomingRank === bestScore) {
    const incomingSub = mapSum(data.scaffoldRemaining) + mapSum(data.remainingTools);
    if (incomingSub > bestSub || (incomingSub === bestSub && g < bestBudget.g - 1e-9)) return true;
  }
  if (maxLabels <= 2) return false;
  const keep = new Set<StanceLabel<T, TKey>>();
  keep.add(bestG);
  if (bestBudget && keep.size < maxLabels) keep.add(bestBudget);
  const extraSlots = maxLabels - keep.size;
  if (extraSlots <= 0) return false;
  const rest = [...bucket].filter((l) => !keep.has(l)).sort((a, b) => a.g - b.g || budgetRank(b.data) - budgetRank(a.data) || a.order - b.order);
  if (rest.length < extraSlots) return true;
  const cutoff = rest[extraSlots - 1];
  return g < cutoff.g - 1e-9 || (Math.abs(g - cutoff.g) <= 1e-9 && incomingRank > budgetRank(cutoff.data));
}

// Keep at most maxLabels nondominated labels per stance bucket:
// 1. Cheapest arrival (minimum g),
// 2. Budget-preserving arrival with highest remaining edit reserve, and
// 3. Remaining slots filled by lowest g (tie-broken by budgetRank and order).
export function pruneStanceBucket<T extends BucketStateLike, TKey = string | number>(
  search: StanceBucketSearchLike<T, TKey>,
  bucketKey: TKey,
  offered: StanceLabel<T, TKey | number> | null = null,
  maxLabels = 4,
  dominates?: (a: T, b: T) => boolean,
): boolean {
  const bucket = search.buckets?.get(bucketKey);
  if (!bucket || bucket.size <= maxLabels) return true;
  const dom = dominates ?? defaultDominates;
  const { bestG, bestBudget } = selectStanceBucketKeepers(bucket, dom);
  const keep = new Set<StanceLabel<T, TKey | number>>();
  if (bestG) keep.add(bestG);
  if (bestBudget && keep.size < maxLabels) keep.add(bestBudget);
  if (keep.size < maxLabels) {
    const rest = [...bucket].filter((l) => !keep.has(l)).sort((a, b) => a.g - b.g || budgetRank(b.data) - budgetRank(a.data) || a.order - b.order);
    for (const label of rest) {
      if (keep.size >= maxLabels) break;
      keep.add(label);
    }
  }
  for (const label of [...bucket]) {
    if (keep.has(label)) continue;
    bucket.delete(label);
    search.best.delete(label.key);
    search.open.delete(label.key);
    search.closed.delete(label.key);
    if (typeof search.evicted === 'number' && Number.isInteger(search.evicted)) search.evicted++;
    search.onEvict?.(label.key);
  }
  return !offered || bucket.has(offered);
}

export interface StanceLayerEntry {
  pos: Vec3Like;
  block: TerrainCellDesc;
  ground: (StancePos & { medium: 'ground'; support: Vec3Like; ice: boolean }) | null;
}

// This graph owns only a trip's column samples. Edges are generated for the
// particular movement mode and direction; stepping off a ledge is not symmetric.
export class StanceGraph {
  terrain: TerrainViewLike;
  parent: StanceGraph | null;
  changedCols: ReadonlySet<string> | null;
  _changedColKeys: ReadonlySet<number | string> | null;
  columns: Map<number | string, Map<number, StanceLayerEntry>>;

  constructor(
    terrain: TerrainViewLike,
    parent: StanceGraph | null = null,
    changedCols: ReadonlySet<string> | null = null,
    changedColKeys: ReadonlySet<number | string> | null = null,
  ) {
    this.terrain = terrain;
    this.parent = parent;
    this.changedCols = changedCols;
    if (changedColKeys?.size) {
      this._changedColKeys = changedColKeys;
    } else if (changedCols?.size) {
      const keys = new Set<number | string>();
      for (const k of changedCols) {
        const comma = k.indexOf(',');
        if (comma > 0) {
          const cx = Number(k.slice(0, comma));
          const cz = Number(k.slice(comma + 1));
          keys.add(Number.isFinite(cx) && Number.isFinite(cz) ? colKey2D(cx, cz) : k);
        } else {
          keys.add(k);
        }
      }
      this._changedColKeys = keys;
    } else {
      this._changedColKeys = null;
    }
    this.columns = new Map();
  }

  layer(x: number, y: number, z: number): StanceLayerEntry {
    const id = colKey2D(x, z);
    if (this.parent && !this._changedColKeys?.has(id)) return this.parent.layer(x, y, z);
    let column = this.columns.get(id);
    if (!column) { column = new Map(); this.columns.set(id, column); }
    let entry = column.get(y);
    if (entry === undefined) {
      const pos = { x, y, z };
      const block = typeof this.terrain.atXYZ === 'function' ? this.terrain.atXYZ(x, y, z) : this.terrain.at(pos);
      const ground = block.isSolidFloor
        ? {
            x,
            y: y + block.maxY,
            z,
            medium: 'ground' as const,
            support: pos,
            ice: block.isIce,
          }
        : null;
      entry = { pos, block, ground };
      column.set(y, entry);
    }
    return entry;
  }

  *layers(x: number, z: number, low: number, high: number): Generator<StanceLayerEntry> {
    for (let y = Math.floor(high); y >= Math.floor(low); y--) yield this.layer(x, y, z);
  }

  column(x: number, z: number, low: number, high: number): StancePos[] {
    const t = this.terrain;
    const result: StancePos[] = [];
    for (const { pos, block, ground } of this.layers(x, z, low - 1, high)) {
      if (ground && ground.y >= low && ground.y <= high && !t.at(ground).isWater &&
          t.hasBodyClearance(ground)) result.push(ground);
      if (pos.y >= low && block.isWaterVolume && t.hasBodyClearance(pos))
        result.push({ ...pos, medium: 'water' });
      if (pos.y >= low && block.isClimbable && t.hasBodyClearance(pos) && t.surfaceAt(pos) !== pos.y)
        result.push({ ...pos, medium: 'climb' });
    }
    return result;
  }

  identify<T extends Vec3Like>(p: T): T & { medium: 'ground' | 'water' | 'climb' } {
    const b = this.terrain.at(p);
    const medium = b.isWaterVolume ? 'water' : b.isClimbable && this.terrain.surfaceAt(p) !== p.y ? 'climb' : 'ground';
    return { ...p, medium };
  }

  invalidate(pos: Vec3Like): void {
    const c = cell(pos);
    this.columns.delete(colKey2D(c.x, c.z));
  }
}
