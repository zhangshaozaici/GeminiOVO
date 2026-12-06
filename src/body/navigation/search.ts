import { canEnterStanceBucket, pruneStanceBucket } from './stance-graph.js';
import type { BucketStateLike } from './types.js';

export interface HeapEntry<K = unknown> {
  key: K;
  priority?: number;
}

// Values carry stable keys; replacing a value never scans the heap.
export class IndexedMinHeap<T extends { key: unknown } = HeapEntry<unknown>> {
  compare: (a: T, b: T) => number;
  items: T[];
  indices: Map<T['key'], number>;
  constructor(
    compare: (a: T, b: T) => number = (a, b) =>
      ((a as HeapEntry<T['key']>).priority ?? 0) - ((b as HeapEntry<T['key']>).priority ?? 0)
  ) {
    this.compare = compare;
    this.items = [];
    this.indices = new Map();
  }
  get size(): number {
    return this.items.length;
  }
  peek(): T | undefined {
    return this.items[0];
  }
  swap(i: number, j: number): void {
    const a = this.items[i];
    const b = this.items[j];
    this.items[i] = b;
    this.items[j] = a;
    this.indices.set(a.key, j);
    this.indices.set(b.key, i);
  }
  up(i: number): void {
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.compare(this.items[i], this.items[p]) >= 0) break;
      this.swap(i, p);
      i = p;
    }
  }
  down(i: number): void {
    for (;;) {
      const left = i * 2 + 1;
      const right = left + 1;
      if (left >= this.size) return;
      const child = right < this.size && this.compare(this.items[right], this.items[left]) < 0 ? right : left;
      if (this.compare(this.items[i], this.items[child]) <= 0) return;
      this.swap(i, child);
      i = child;
    }
  }
  set(value: T): void {
    const i = this.indices.get(value.key);
    if (i === undefined) {
      this.indices.set(value.key, this.size);
      this.items.push(value);
      this.up(this.size - 1);
    } else {
      const before = this.items[i];
      this.items[i] = value;
      if (this.compare(value, before) < 0) this.up(i);
      else this.down(i);
    }
  }
  pop(): T | undefined {
    if (!this.size) return undefined;
    const first = this.items[0];
    const last = this.items.pop();
    this.indices.delete(first.key);
    if (this.size && last !== undefined) {
      this.items[0] = last;
      this.indices.set(last.key, 0);
      this.down(0);
    }
    return first;
  }
  delete(key: T['key']): void {
    const i = this.indices.get(key);
    if (i === undefined) return;
    this.indices.delete(key);
    const last = this.items.pop();
    if (i === this.items.length || last === undefined) return;
    this.items[i] = last;
    this.indices.set(last.key, i);
    if (i && this.compare(last, this.items[(i - 1) >> 1]) < 0) this.up(i);
    else this.down(i);
  }
}

export interface SearchEdgeLike extends BucketStateLike {
  hash?: string | number;
  cost?: number;
  changes?: { size: number } | null;
  sequence?: readonly SearchEdgeLike[];
}

export interface SearchPathNode<TData extends SearchEdgeLike = SearchEdgeLike> {
  data: TData;
  parent: SearchPathNode<TData> | null;
}

export interface AStarLabel<TData extends SearchEdgeLike = SearchEdgeLike, TKey = string | number> {
  key: TKey;
  data: TData;
  g: number;
  h: number;
  f: number;
  parent: AStarLabel<TData, TKey> | null;
  order: number;
  edits: number;
  guide: number;
  prefixable?: boolean;
  unwritten?: boolean;
}

export interface AStarOptions<TData extends SearchEdgeLike, TKey = string | number> {
  start: TData;
  neighbors: (data: TData) => Iterable<TData | null | undefined>;
  heuristic?: (data: TData) => number;
  key?: (data: TData) => TKey;
  dominates?: (a: TData, b: TData) => boolean;
  maxBucket?: number;
  tieBreak?: (data: TData) => number;
  onEvict?: (key: TKey | number) => void;
}

export type AStarStepResult<TData extends SearchEdgeLike, TKey = string | number> =
  | { status: 'working'; offered: AStarLabel<TData, TKey | number> | undefined }
  | { status: 'exhausted' }
  | { status: 'expanded'; node: AStarLabel<TData, TKey | number> };

export function searchPath<TData extends SearchEdgeLike>(
  node: SearchPathNode<TData> | null | undefined
): TData[] {
  const path: TData[] = [];
  for (let cur = node; cur?.parent; cur = cur.parent) path.push(cur.data);
  return path.reverse().flatMap((edge) => (edge.sequence as readonly TData[] | undefined) ?? [edge]);
}

// next() processes one label or one neighbor. Voxel generators may also yield
// null between geometry checks, so the caller can yield even inside an expansion.
export class AStar<TData extends SearchEdgeLike = SearchEdgeLike, TKey = string | number> {
  neighbors: (data: TData) => Iterable<TData | null | undefined>;
  heuristic: (data: TData) => number;
  key: (data: TData) => TKey;
  dominates?: (a: TData, b: TData) => boolean;
  maxBucket: number;
  tieBreak?: (data: TData) => number;
  onEvict?: (key: TKey | number) => void;
  open: IndexedMinHeap<AStarLabel<TData, TKey | number>>;
  best: Map<TKey | number, AStarLabel<TData, TKey | number>>;
  closed: Map<TKey | number, AStarLabel<TData, TKey | number>>;
  expanded: number;
  reopened: number;
  order: number;
  offered: number;
  admitted: number;
  evicted: number;
  buckets?: Map<TKey, Set<AStarLabel<TData, TKey | number>>>;
  active: AStarLabel<TData, TKey | number> | null;
  edges: Iterator<TData | null | undefined> | null;
  constructor({
    start,
    neighbors,
    heuristic = () => 0,
    key = (data: TData) => data.hash as TKey,
    dominates,
    maxBucket = 4,
    tieBreak,
    onEvict,
  }: AStarOptions<TData, TKey>) {
    this.neighbors = neighbors;
    this.heuristic = heuristic;
    this.key = key;
    this.dominates = dominates;
    this.maxBucket = maxBucket;
    this.tieBreak = tieBreak;
    this.onEvict = onEvict;
    this.open = new IndexedMinHeap<AStarLabel<TData, TKey | number>>(
      (a, b) => a.f - b.f || a.edits - b.edits || a.guide - b.guide || a.h - b.h || a.order - b.order
    );
    this.best = new Map();
    this.closed = new Map();
    this.expanded = 0;
    this.reopened = 0;
    this.order = 0;
    this.offered = 0;
    this.admitted = 0;
    this.evicted = 0;
    this.active = null;
    this.edges = null;
    if (dominates) this.buckets = new Map();
    this.offer(start, 0, null);
  }
  offer(
    data: TData,
    g: number,
    parent: AStarLabel<TData, TKey | number> | null
  ): AStarLabel<TData, TKey | number> | undefined {
    this.offered++;
    const bucketKey = this.key(data);
    const prior = this.best.get(bucketKey);
    const edits = data.changes?.size ?? 0;
    let bucket: Set<AStarLabel<TData, TKey | number>> | undefined;
    if (this.dominates) {
      bucket = this.buckets?.get(bucketKey);
      if (bucket) {
        let dominatesAny = false;
        for (const n of bucket) {
          if (n.g <= g && this.dominates(n.data, data)) return undefined;
          if (g <= n.g && this.dominates(data, n.data)) dominatesAny = true;
        }
        if (!dominatesAny && this.maxBucket > 0 && !canEnterStanceBucket(bucket, data, g, this.dominates, this.maxBucket)) {
          return undefined;
        }
      }
    } else if (prior && g >= prior.g) {
      return undefined;
    }
    const h = this.heuristic(data);
    if (!Number.isFinite(h) || h < 0) throw new RangeError('Expected a finite, nonnegative heuristic');
    const order = ++this.order;
    const key: TKey | number = this.dominates ? order : bucketKey;
    const label: AStarLabel<TData, TKey | number> = {
      key,
      data,
      g,
      h,
      f: g + h,
      parent,
      order,
      edits,
      guide: this.tieBreak?.(data) ?? 0,
    };
    if (this.dominates) {
      if (!bucket) {
        bucket = new Set();
        this.buckets!.set(bucketKey, bucket);
      }
      for (const n of bucket) {
        if (g <= n.g && this.dominates(data, n.data)) {
          bucket.delete(n);
          this.best.delete(n.key);
          this.open.delete(n.key);
          if (this.closed.delete(n.key)) this.reopened++;
          this.evicted++;
          this.onEvict?.(n.key);
        }
      }
      bucket.add(label);
    } else if (this.closed.delete(key)) {
      this.reopened++;
    }
    this.best.set(key, label);
    this.open.set(label);
    this.admitted++;
    if (this.dominates && this.maxBucket > 0 && bucket!.size > this.maxBucket) {
      if (!pruneStanceBucket(this, bucketKey, label, this.maxBucket, this.dominates)) return undefined;
    }
    return label;
  }
  next(): AStarStepResult<TData, TKey> {
    if (this.active && this.edges) {
      const { done, value: edge } = this.edges.next();
      if (done) {
        this.active = null;
      } else {
        let offered: AStarLabel<TData, TKey | number> | undefined;
        if (edge) {
          const cost = edge.cost;
          if (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0) {
            throw new RangeError('Expected a finite, nonnegative edge cost');
          }
          const g = this.active.g + cost;
          if (Number.isFinite(g)) offered = this.offer(edge, g, this.active);
        }
        return { status: 'working', offered };
      }
    }
    const node = this.open.pop();
    if (!node) return { status: 'exhausted' };
    this.active = node;
    this.edges = this.neighbors(node.data)[Symbol.iterator]();
    this.closed.set(node.key, node);
    this.expanded++;
    return { status: 'expanded', node };
  }
}
