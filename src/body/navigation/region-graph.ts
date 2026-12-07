import { key } from './terrain.js';
import type { TerrainViewLike } from './types.js';

export interface RegionPosLike {
  x: number;
  y: number;
  z: number;
  medium?: string;
}

export interface RegionEdgeLike extends RegionPosLike {
  foothold?: unknown;
  toPlace?: readonly unknown[];
  toBreak?: readonly unknown[];
  toUse?: readonly unknown[];
  parkour?: unknown;
}

export interface RegionPortal {
  a: RegionNode;
  b: RegionNode;
  kind: string;
}

export interface RegionNode {
  pos: RegionPosLike;
  nodes: Map<string, RegionNode>;
  exits: Map<string, RegionPortal>;
  parent?: RegionNode;
}

export interface RegionWaypoint {
  from: RegionPosLike;
  to: RegionPosLike;
  kind: string;
}

export interface RegionRouteHint extends RegionWaypoint {
  waypoints: RegionWaypoint[];
  hops: number;
}

const section = (p: { x: number; y?: number; z: number }) =>
  `${Math.floor(p.x / 16)},${Math.floor((p.y ?? 0) / 16)},${Math.floor(p.z / 16)}`;
const vertex = (p: RegionPosLike) => key(p) + ':' + (p.medium ?? 'ground');
function root(node: RegionNode): RegionNode {
  let cur = node;
  while (cur.parent) cur = cur.parent;
  return cur;
}
const portalKind = (from: RegionPosLike, to: RegionEdgeLike) =>
  to.foothold || to.toPlace?.length || to.toBreak?.length
    ? 'engineered'
    : to.parkour
      ? 'gap'
      : from.medium === 'water' && to.medium !== 'water'
        ? 'landing'
        : from.medium !== 'water' && to.medium === 'water'
          ? 'entry'
          : to.toUse?.length || from.medium === 'climb' || to.medium === 'climb'
            ? 'opening'
            : to.y < from.y - 0.6
              ? 'ledge'
              : to.y !== from.y
                ? 'ramp'
                : 'seam';

// Sample existing transition geometry; never scan unloaded columns or create
// a competing collision model. Each column can contribute multiple vertices.
export class RegionGraph {
  sections: Map<string, Map<string, RegionNode>>;
  indexedSurfaceCols: Map<string, RegionPosLike>;
  indexedUndergroundCols: Map<string, RegionPosLike>;
  constructor() {
    this.sections = new Map();
    this.indexedSurfaceCols = new Map();
    this.indexedUndergroundCols = new Map();
  }
  clear() {
    this.sections.clear();
    this.indexedSurfaceCols.clear();
    this.indexedUndergroundCols.clear();
  }
  invalidate(pos: { x: number; y?: number; z: number } | null | undefined) {
    if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.z)) return;
    const fx = Math.floor(pos.x);
    const fz = Math.floor(pos.z);
    const baseCx = Math.floor(fx / 16);
    const baseCz = Math.floor(fz / 16);
    // Portal sweeps can depend on a support or brake cell across the seam.
    if (typeof pos.y === 'number' && Number.isFinite(pos.y)) {
      const fy = Math.floor(pos.y);
      const lx = ((fx % 16) + 16) % 16;
      const lz = ((fz % 16) + 16) % 16;
      const ly = ((fy % 16) + 16) % 16;
      const cxs = lx === 0 ? [baseCx - 1, baseCx] : lx === 15 ? [baseCx, baseCx + 1] : [baseCx];
      const czs = lz === 0 ? [baseCz - 1, baseCz] : lz === 15 ? [baseCz, baseCz + 1] : [baseCz];
      for (const cx of cxs) {
        for (const cz of czs) {
          const ck = `${cx},${cz}`;
          const cached = this.indexedSurfaceCols.get(ck);
          // Deep underground edits do not invalidate open-sky surface columns far above.
          if (cached && fy >= cached.y - 4) this.indexedSurfaceCols.delete(ck);
          if (this.indexedUndergroundCols.size) {
            const prefix = `${ck},`;
            for (const uk of [...this.indexedUndergroundCols.keys()]) {
              if (uk.startsWith(prefix)) this.indexedUndergroundCols.delete(uk);
            }
          }
        }
      }
      const baseSy = Math.floor(fy / 16);
      const sys = ly === 0 ? [baseSy - 1, baseSy] : ly === 15 ? [baseSy, baseSy + 1] : [baseSy];
      for (const cx of cxs) {
        for (const sy of sys) {
          for (const cz of czs) {
            this.sections.delete(`${cx},${sy},${cz}`);
          }
        }
      }
      return;
    }
    for (const dcx of [-1, 0, 1]) {
      for (const dcz of [-1, 0, 1]) {
        const ck = `${baseCx + dcx},${baseCz + dcz}`;
        this.indexedSurfaceCols.delete(ck);
        if (this.indexedUndergroundCols.size) {
          const prefix = `${ck},`;
          for (const uk of [...this.indexedUndergroundCols.keys()]) {
            if (uk.startsWith(prefix)) this.indexedUndergroundCols.delete(uk);
          }
        }
      }
    }
    const colTargets = new Set<string>();
    for (const dx of [-1, 0, 1]) {
      for (const dz of [-1, 0, 1]) {
        colTargets.add(`${Math.floor((fx + dx) / 16)},${Math.floor((fz + dz) / 16)}`);
      }
    }
    for (const sk of [...this.sections.keys()]) {
      const first = sk.indexOf(',');
      const last = sk.lastIndexOf(',');
      if (colTargets.has(`${sk.slice(0, first)},${sk.slice(last + 1)}`)) this.sections.delete(sk);
    }
  }
  node(p: RegionPosLike, create: true): RegionNode;
  node(p: RegionPosLike, create?: false): RegionNode | null;
  node(p: RegionPosLike, create = false): RegionNode | null {
    const tile = section(p);
    const id = vertex(p);
    let nodes = this.sections.get(tile);
    if (!nodes && create) {
      if (this.sections.size >= 256) this.sections.delete(this.sections.keys().next().value!);
      nodes = new Map<string, RegionNode>();
      this.sections.set(tile, nodes);
    }
    if (!nodes) return null;
    let n = nodes.get(id);
    if (!n && create) {
      n = { pos: p, nodes, exits: new Map() };
      nodes.set(id, n);
    }
    return n ?? null;
  }
  /**
   * Opportunistically indexes coarse surface portals across loaded chunk columns
   * along the start->target corridor using TerrainView's cached surface heightmap.
   */
  indexLoadedSurface(
    terrain: TerrainViewLike,
    start: RegionPosLike,
    target: RegionPosLike,
    now: () => number,
    deadline: number,
  ): number {
    if (typeof terrain.columnTopSolidY !== 'function') return 0;
    const atXYZ = typeof terrain.atXYZ === 'function'
      ? (x: number, y: number, z: number) => terrain.atXYZ!(x, y, z)
      : (x: number, y: number, z: number) => terrain.at({ x, y, z });
    const game = terrain.source?.game ?? terrain.source?.session?.bot?.game;
    const minY = game?.minY ?? -64;
    const topLimit = minY + (game?.height ?? 384);
    const drySurfaceAt = (wx: number, wz: number): RegionPosLike | null => {
      const topY = terrain.columnTopSolidY!(wx, wz);
      if (!Number.isFinite(topY) || topY < minY || topY >= topLimit - 2) return null;
      const sup = atXYZ(wx, topY, wz);
      if (!sup.loaded || sup.fenced || !sup.isSolidFloor || sup.isWater || sup.isHazard) return null;
      const sy = topY + sup.maxY;
      const f1 = atXYZ(wx, Math.floor(sy), wz);
      const f2 = atXYZ(wx, Math.floor(sy) + 1, wz);
      if (!f1.loaded || f1.fenced || f1.isWater || f1.isHazard || f1.shapes.length > 0) return null;
      if (!f2.loaded || f2.fenced || f2.isWater || f2.isHazard || f2.shapes.length > 0) return null;
      return { x: wx, y: sy, z: wz, medium: 'ground' };
    };
    const walkableAtY = (wx: number, wy: number, wz: number): RegionPosLike | null => {
      if (wy < minY + 1 || wy >= topLimit - 2) return null;
      const sup = atXYZ(wx, wy - 1, wz);
      if (!sup.loaded || sup.fenced || !sup.isSolidFloor || sup.isWater || sup.isHazard) return null;
      const sy = wy - 1 + sup.maxY;
      const f1 = atXYZ(wx, Math.floor(sy), wz);
      const f2 = atXYZ(wx, Math.floor(sy) + 1, wz);
      if (!f1.loaded || f1.fenced || f1.isWater || f1.isHazard || f1.shapes.length > 0) return null;
      if (!f2.loaded || f2.fenced || f2.isWater || f2.isHazard || f2.shapes.length > 0) return null;
      return { x: wx, y: sy, z: wz, medium: 'ground' };
    };
    const startTop = terrain.columnTopSolidY!(Math.floor(start.x), Math.floor(start.z));
    const targetTop = terrain.columnTopSolidY!(Math.floor(target.x), Math.floor(target.z));
    const undergroundBand = (Number.isFinite(startTop) && startTop > start.y + 4) ||
      (Number.isFinite(targetTop) && targetTop > target.y + 4);
    const bandMidY = Math.round((start.y + target.y) / 2);
    const bandHalf = Math.min(10, Math.max(4, Math.ceil(Math.abs(target.y - start.y) / 2) + 3));
    const bandFloorAt = (wx: number, wz: number): RegionPosLike | null => {
      for (let dy = 0; dy <= bandHalf; dy++) {
        const up = walkableAtY(wx, bandMidY + dy, wz);
        if (up) return up;
        if (dy > 0) {
          const dn = walkableAtY(wx, bandMidY - dy, wz);
          if (dn) return dn;
        }
      }
      return null;
    };
    const cMinX = Math.min(Math.floor(start.x / 16), Math.floor(target.x / 16)) - 1;
    const cMaxX = Math.max(Math.floor(start.x / 16), Math.floor(target.x / 16)) + 1;
    const cMinZ = Math.min(Math.floor(start.z / 16), Math.floor(target.z / 16)) - 1;
    const cMaxZ = Math.max(Math.floor(start.z / 16), Math.floor(target.z / 16)) + 1;
    let indexed = 0;
    let scanned = 0;
    const MAX_CHUNKS = 64;
    const linkIfWalkable = (a: RegionPosLike, b: RegionPosLike) => {
      const dy = b.y - a.y;
      if (dy <= 2 && dy >= -3) this.observe(a, b);
      if (-dy <= 2 && -dy >= -3) this.observe(b, a);
    };
    const midpointsWalkable = (
      a: RegionPosLike,
      b: RegionPosLike,
      sampleFn: (wx: number, wz: number) => RegionPosLike | null,
    ): boolean => {
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const dist = Math.hypot(dx, dz);
      if (dist <= 1.5) return Math.abs(b.y - a.y) <= 3;
      const steps = Math.max(2, Math.min(4, Math.ceil(dist / 2.5)));
      let prevY = a.y;
      for (let i = 1; i < steps; i++) {
        const frac = i / steps;
        const mx = Math.floor(a.x + dx * frac);
        const mz = Math.floor(a.z + dz * frac);
        const mid = sampleFn(mx, mz);
        if (!mid) return false;
        if (Math.abs(mid.y - prevY) > 3) return false;
        prevY = mid.y;
      }
      return Math.abs(b.y - prevY) <= 3;
    };
    const indexSample = (cx: number, cz: number, sampleFn: (wx: number, wz: number) => RegionPosLike | null): RegionPosLike | null => {
      const bx = cx * 16;
      const bz = cz * 16;
      const center = sampleFn(bx + 8, bz + 8);
      if (!center) return null;
      const seams: Array<[number, number, number, number]> = [
        [bx + 8, bz, 0, -1],
        [bx + 8, bz + 15, 0, 1],
        [bx, bz + 8, -1, 0],
        [bx + 15, bz + 8, 1, 0],
      ];
      for (const [sx, sz, dcx, dcz] of seams) {
        const seamPos = sampleFn(sx, sz);
        if (!seamPos) continue;
        if (Math.abs(seamPos.y - center.y) <= 4 && midpointsWalkable(center, seamPos, sampleFn)) {
          this.observe(center, seamPos);
          this.observe(seamPos, center);
        }
        const across = sampleFn(sx + dcx, sz + dcz);
        if (across) linkIfWalkable(seamPos, across);
      }
      return center;
    };
    const bandBucket = Math.floor(bandMidY / 8);
    outerScan: for (let cx = cMinX; cx <= cMaxX && scanned < MAX_CHUNKS; cx++) {
      for (let cz = cMinZ; cz <= cMaxZ && scanned < MAX_CHUNKS; cz++) {
        if (now() >= deadline) break outerScan;
        const ck = `${cx},${cz}`;
        if (!this.indexedSurfaceCols.has(ck)) {
          scanned++;
          const center = indexSample(cx, cz, drySurfaceAt);
          if (center) {
            if (this.indexedSurfaceCols.size >= 256) {
              const oldest = this.indexedSurfaceCols.keys().next().value;
              if (oldest !== undefined) this.indexedSurfaceCols.delete(oldest);
            }
            this.indexedSurfaceCols.set(ck, center);
            indexed++;
          }
        }
        if (undergroundBand && scanned < MAX_CHUNKS && now() < deadline) {
          const uk = `${ck},${bandBucket}`;
          if (!this.indexedUndergroundCols.has(uk)) {
            scanned++;
            const uCenter = indexSample(cx, cz, bandFloorAt);
            if (uCenter) {
              if (this.indexedUndergroundCols.size >= 256) {
                const oldest = this.indexedUndergroundCols.keys().next().value;
                if (oldest !== undefined) this.indexedUndergroundCols.delete(oldest);
              }
              this.indexedUndergroundCols.set(uk, uCenter);
              indexed++;
            }
          }
        }
      }
    }
    for (const anchor of [start, target]) {
      if ((anchor.medium ?? 'ground') !== 'ground') continue;
      const ck = `${Math.floor(anchor.x / 16)},${Math.floor(anchor.z / 16)}`;
      const center = this.indexedSurfaceCols.get(ck);
      if (center && Math.abs(center.y - anchor.y) <= 6 && midpointsWalkable(anchor, center, drySurfaceAt)) {
        this.observe(anchor, center);
        this.observe(center, anchor);
      }
      const uCenter = undergroundBand ? this.indexedUndergroundCols.get(`${ck},${bandBucket}`) : undefined;
      if (uCenter && Math.abs(uCenter.y - anchor.y) <= 6 && midpointsWalkable(anchor, uCenter, bandFloorAt)) {
        this.observe(anchor, uCenter);
        this.observe(uCenter, anchor);
      }
    }
    return indexed;
  }
  observe(from: RegionPosLike, edge: RegionEdgeLike) {
    const to: RegionPosLike = { x: edge.x, y: edge.y, z: edge.z, medium: edge.medium ?? 'ground' };
    const a = this.node(from, true);
    const b = this.node(to, true);
    const kind = portalKind(from, edge);
    const ra = root(a);
    const rb = root(b);
    if (ra === rb) return;
    if (kind === 'seam' && a.nodes === b.nodes && from.medium === to.medium) {
      // Flat same-medium steps in a column patch are reversible.
      const large = ra.exits.size >= rb.exits.size ? ra : rb;
      const small = large === ra ? rb : ra;
      small.parent = large;
      for (const [id, portal] of small.exits) large.exits.set(id, portal);
      small.exits.clear();
    } else {
      ra.exits.set(vertex(from) + '>' + vertex(to), { a, b, kind });
    }
  }
  // A missed or partially rebuilt portal says nothing about reachability.
  routeHint(start: RegionPosLike, target: RegionPosLike, now: () => number, deadline: number): RegionRouteHint | null {
    const a = this.node(start);
    const b = this.node(target);
    if (!a || !b) return null;
    const first = root(a);
    const end = root(b);
    if (first === end) return null;
    interface BfsNode {
      patch: RegionNode;
      exit: RegionPortal | null;
      prev: number;
    }
    const queue: BfsNode[] = [{ patch: first, exit: null, prev: -1 }];
    const seen = new Set<RegionNode>([first]);
    for (let i = 0; i < queue.length; i++) {
      for (const exit of queue[i].patch.exits.values()) {
        if (now() >= deadline) return null;
        if (this.node(exit.a.pos) !== exit.a || this.node(exit.b.pos) !== exit.b) continue;
        const next = root(exit.b);
        if (seen.has(next)) continue;
        const idx = queue.push({ patch: next, exit, prev: i }) - 1;
        if (next === end) {
          const waypoints: RegionWaypoint[] = [];
          for (let cur = idx; cur > 0; cur = queue[cur].prev) {
            const ex = queue[cur].exit!;
            waypoints.push({ from: ex.a.pos, to: ex.b.pos, kind: ex.kind });
          }
          waypoints.reverse();
          const head = waypoints[0];
          return { from: head.from, to: head.to, kind: head.kind, waypoints, hops: waypoints.length };
        }
        seen.add(next);
      }
    }
    return null;
  }
  hint(start: RegionPosLike, target: RegionPosLike, now: () => number, deadline: number): RegionWaypoint | null {
    const route = this.routeHint(start, target, now, deadline);
    return route ? { from: route.from, to: route.to, kind: route.kind } : null;
  }
}
