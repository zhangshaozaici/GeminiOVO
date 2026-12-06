import { key } from './terrain.js';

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
  constructor() {
    this.sections = new Map();
  }
  clear() {
    this.sections.clear();
  }
  invalidate(pos: { x: number; y?: number; z: number } | null | undefined) {
    if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.z)) return;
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
      if (this.sections.size >= 128) this.sections.delete(this.sections.keys().next().value!);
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
