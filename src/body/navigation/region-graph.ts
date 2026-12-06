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
  constructor() {
    this.sections = new Map();
    this.indexedSurfaceCols = new Map();
  }
  clear() {
    this.sections.clear();
    this.indexedSurfaceCols.clear();
  }
  invalidate(pos: { x: number; y?: number; z: number } | null | undefined) {
    if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.z)) return;
    const baseCx = Math.floor(pos.x / 16);
    const baseCz = Math.floor(pos.z / 16);
    for (const dcx of [-1, 0, 1]) {
      for (const dcz of [-1, 0, 1]) {
        this.indexedSurfaceCols.delete(`${baseCx + dcx},${baseCz + dcz}`);
      }
    }
    // Portal sweeps can depend on a support or brake cell across the seam.
    if (typeof pos.y === 'number' && Number.isFinite(pos.y)) {
      for (const dx of [-1, 0, 1]) {
        for (const dy of [-1, 0, 1]) {
          for (const dz of [-1, 0, 1]) {
            this.sections.delete(section({ x: pos.x + dx, y: pos.y + dy, z: pos.z + dz }));
          }
        }
      }
      return;
    }
    const colTargets = new Set<string>();
    for (const dx of [-1, 0, 1]) {
      for (const dz of [-1, 0, 1]) {
        colTargets.add(`${Math.floor((pos.x + dx) / 16)},${Math.floor((pos.z + dz) / 16)}`);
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
    for (let cx = cMinX; cx <= cMaxX && scanned < MAX_CHUNKS; cx++) {
      for (let cz = cMinZ; cz <= cMaxZ && scanned < MAX_CHUNKS; cz++) {
        if (now() >= deadline) return indexed;
        const ck = `${cx},${cz}`;
        if (this.indexedSurfaceCols.has(ck)) continue;
        scanned++;
        const bx = cx * 16;
        const bz = cz * 16;
        const center = drySurfaceAt(bx + 8, bz + 8);
        if (!center) continue;
        const seams: Array<[number, number, number, number]> = [
          [bx + 8, bz, 0, -1],
          [bx + 8, bz + 15, 0, 1],
          [bx, bz + 8, -1, 0],
          [bx + 15, bz + 8, 1, 0],
        ];
        for (const [sx, sz, dcx, dcz] of seams) {
          const seamPos = drySurfaceAt(sx, sz);
          if (!seamPos) continue;
          if (Math.abs(seamPos.y - center.y) <= 4) {
            this.observe(center, seamPos);
            this.observe(seamPos, center);
          }
          const nx = sx + dcx;
          const nz = sz + dcz;
          const across = drySurfaceAt(nx, nz);
          if (across) linkIfWalkable(seamPos, across);
        }
        if (this.indexedSurfaceCols.size >= 256) {
          const oldest = this.indexedSurfaceCols.keys().next().value;
          if (oldest !== undefined) this.indexedSurfaceCols.delete(oldest);
        }
        this.indexedSurfaceCols.set(ck, center);
        indexed++;
      }
    }
    for (const anchor of [start, target]) {
      if ((anchor.medium ?? 'ground') !== 'ground') continue;
      const ck = `${Math.floor(anchor.x / 16)},${Math.floor(anchor.z / 16)}`;
      const center = this.indexedSurfaceCols.get(ck);
      if (center && Math.abs(center.y - anchor.y) <= 6) {
        this.observe(anchor, center);
        this.observe(center, anchor);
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
