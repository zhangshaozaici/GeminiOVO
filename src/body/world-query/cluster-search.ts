import { setImmediate as yieldTurn } from 'node:timers/promises';

const cellKey = (x: any, y: any, z: any) => `${x},${y},${z}`;
const PACK_BIAS = 65536;
const PACK_STRIDE = 131072;
const PACK_STRIDE_X = PACK_STRIDE * PACK_STRIDE;
const PACK_MAX_OFFSET = 65000;
const NEIGHBOR_DELTAS = Object.freeze((() => {
  const deltas = [];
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

function canPackClusterMatches(matches: any, ox: any, oy: any, oz: any) {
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

function buildClusterKeyFn(matches: any, origin: any) {
  const ox = Math.floor(origin?.x ?? 0);
  const oy = Math.floor(origin?.y ?? 0);
  const oz = Math.floor(origin?.z ?? 0);
  if (canPackClusterMatches(matches, ox, oy, oz)) {
    return {
      packed: true,
      keyOf: (x: any, y: any, z: any) => ((x - ox + PACK_BIAS) * PACK_STRIDE + (y - oy + PACK_BIAS)) * PACK_STRIDE + (z - oz + PACK_BIAS),
    };
  }
  return { packed: false, keyOf: cellKey };
}

function finalizeClusters(clusters: any, limit: any, truncated: any) {
  clusters.sort(
    (a: any, b: any) =>
      a.distance - b.distance ||
      a.samplePos.x - b.samplePos.x ||
      a.samplePos.y - b.samplePos.y ||
      a.samplePos.z - b.samplePos.z ||
      a.block.localeCompare(b.block)
  );
  const out = Number.isFinite(limit) ? clusters.slice(0, limit) : clusters;
  if (truncated) {
    Object.defineProperty(out, 'truncated', { value: true, enumerable: false });
  }
  return out;
}

function createClusterObject(st: any, truncated: any, includeMeta: any): Record<string, any> {
  const count = st.queue.length;
  const item = {
    center: {
      x: Number((st.sumX / count).toFixed(2)),
      y: Number((st.sumY / count).toFixed(2)),
      z: Number((st.sumZ / count).toFixed(2)),
    },
    samplePos: { ...st.sample.pos },
    count,
    minY: st.minY,
    maxY: st.maxY,
    distance: st.sample.distance,
    block: st.sample.block,
    ...(truncated && { truncated: true }),
  };
  if (includeMeta) {
    Object.defineProperty(item, '_maxDist', { value: st.maxDist, enumerable: false });
  }
  return item;
}

function initClusterScan(matches: any, origin: any) {
  const { packed, keyOf } = buildClusterKeyFn(matches, origin);
  const byKey = new Map();
  const keys = new Array(matches.length);
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const k = keyOf(m.pos.x, m.pos.y, m.pos.z);
    keys[i] = k;
    byKey.set(k, m);
  }
  return { packed, byKey, keys };
}

function stepClusterBfsNode(st: any, qi: any, byKey: any, packed: any) {
  const cur = st.queue[qi];
  const ck = st.qKeys[qi];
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

  if (packed) {
    for (let d = 0; d < 26; d++) {
      const nk = ck + NEIGHBOR_DELTAS[d];
      const neighbor = byKey.get(nk);
      if (!neighbor || neighbor.block !== cur.block) continue;
      byKey.delete(nk);
      st.queue.push(neighbor);
      st.qKeys.push(nk);
    }
  } else {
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
}

function* walkClusterMatches(matches: any, origin: any, limit: any, { truncated = false, includeMeta = false, yieldBudgetMs = Infinity }: Record<string, any> = {}) {
  if (!matches.length) return [];
  const { packed, byKey, keys } = initClusterScan(matches, origin);
  const clusters = [];
  const timed = Number.isFinite(yieldBudgetMs);
  let sliceStart = timed ? performance.now() : 0;
  let steps = 0;
  for (let i = 0; i < matches.length; i++) {
    const sk = keys[i];
    if (!byKey.has(sk)) continue;
    byKey.delete(sk);
    const seed = matches[i];
    const st = { queue: [seed], qKeys: [sk], sumX: 0, sumY: 0, sumZ: 0, minY: Infinity, maxY: -Infinity, maxDist: 0, sample: seed };
    for (let qi = 0; qi < st.queue.length; qi++) {
      stepClusterBfsNode(st, qi, byKey, packed);
      if (timed && (++steps & 511) === 0 && performance.now() - sliceStart >= yieldBudgetMs) {
        yield;
        sliceStart = performance.now();
      }
    }
    clusters.push(createClusterObject(st, truncated, includeMeta));
  }
  return finalizeClusters(clusters, limit, truncated);
}

export function clusterMatches(matches: any, origin: any, limit: any, opts: Record<string, any> = {}) {
  const it = walkClusterMatches(matches, origin, limit, opts);
  let res;
  while (!(res = it.next()).done);
  return res.value;
}

export async function clusterMatchesAsync(matches: any, origin: any, limit: any, { checkCtx = null, yieldBudgetMs = 4, ...opts }: Record<string, any> = {}) {
  const it = walkClusterMatches(matches, origin, limit, { ...opts, yieldBudgetMs });
  let res;
  while (!(res = it.next()).done) {
    await yieldTurn();
    checkCtx?.();
  }
  return res.value;
}

export class BoundedMatchHeap {
  declare limit: number;
  declare items: any[];
  declare modCount: number;
  declare replacements: number;
  declare minDistSq: number;

  constructor(limit: any) {
    this.limit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : Infinity;
    this.items = [];
    this.modCount = 0;
    this.replacements = 0;
    this.minDistSq = Infinity;
  }

  get size() {
    return this.items.length;
  }

  isFull() {
    return this.items.length >= this.limit;
  }

  worstDistSq() {
    return this.items.length ? this.items[0].distSq : Infinity;
  }

  // Max-heap ordered so index 0 is the worst (largest distance, then tie-break) item.
  _worse(a: any, b: any) {
    if (a.distSq !== b.distSq) return a.distSq > b.distSq;
    if (a.x !== b.x) return a.x > b.x;
    if (a.y !== b.y) return a.y > b.y;
    if (a.z !== b.z) return a.z > b.z;
    return a.block > b.block;
  }

  wouldBeatWorst(distSq: any, x: any, y: any, z: any, block: any) {
    if (!this.isFull()) return true;
    const w = this.items[0];
    if (distSq !== w.distSq) return distSq < w.distSq;
    if (x !== w.x) return x < w.x;
    if (y !== w.y) return y < w.y;
    if (z !== w.z) return z < w.z;
    return block < w.block;
  }

  push(entry: any) {
    if (this.limit === 0) return;
    if (this.items.length < this.limit) {
      this.items.push(entry);
      this._siftUp(this.items.length - 1);
      if (entry.distSq < this.minDistSq) this.minDistSq = entry.distSq;
      this.modCount++;
      return;
    }
    if (this._worse(this.items[0], entry)) {
      this.items[0] = entry;
      this._siftDown(0);
      if (entry.distSq < this.minDistSq) this.minDistSq = entry.distSq;
      this.modCount++;
      this.replacements++;
    }
  }

  _siftUp(idx: any) {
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

  _siftDown(idx: any) {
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

  toSortedResults() {
    return this.items
      .slice()
      .sort(
        (a, b) =>
          a.distance - b.distance ||
          a.pos.x - b.pos.x ||
          a.pos.y - b.pos.y ||
          a.pos.z - b.pos.z ||
          a.block.localeCompare(b.block)
      )
      .map(({ block, pos, distance }) => ({ block, pos, distance }));
  }
}
