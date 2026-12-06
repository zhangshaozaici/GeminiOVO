import {
  computeChangesAabb,
  distance,
  extendChangesAabb,
  isHarmlessReplaceablePlant,
  key,
  offset,
  withinPickupBox,
} from './terrain.js';
import type { ChangesAabb } from './terrain.js';
import { computeLocalEditSignature, localEditSignature, StanceGraph, stanceCenter, stanceKey } from './stance-graph.js';
import { elevationCorridor, groundCorridor, jumpCorridor } from './corridor.js';
import { MiningCache, admitDigExpansion, admitDigFast, admitDigWithQuote, breakable, checkAdjacentDigSafety } from './dig-admission.js';
import {
  EMPTY_MAP,
  EDIT_HORIZON,
  EntityIndex,
  FASTEST_BLOCKS_PER_MS,
  MAX_DOOR_USES,
  NO_AFFECTED_CELLS,
  WATER_ENTRY_PENALTY_MS,
  adjacent,
  directions,
  doorCells,
  elevationOrLevel,
  goalWantsHigher,
  miningEstimate,
  naturalScaffolds,
  naturalWaterLanding,
  navigationMiningTools,
  routeSpec,
  safeClearance,
  shaftExit,
  shoreFoothold,
  spend,
  stance,
  startMove,
  toolAdmits,
} from './route-policy.js';
import { dryDrop, groundCandidates, parkourEdges, stableOutlet, terrainEdges } from './ground-moves.js';
import { clearanceEdit, cutEdges, digPrice, lowerShaft } from './edit-moves.js';
import { bridgeEdge, construction, finishMacro, shoreEdges, verticalAscentEdge } from './vertical-moves.js';
import type { NavEdgeOptions, NavigationMovementsHost } from './movements-host.js';

export {
  MiningCache,
  admitDigExpansion,
  admitDigFast,
  admitDigWithQuote,
  breakable,
  checkAdjacentDigSafety,
  adjacent,
  naturalScaffolds,
  EDIT_HORIZON,
  FASTEST_BLOCKS_PER_MS,
  safeClearance,
  routeSpec,
  startMove,
  shoreFoothold,
  naturalWaterLanding,
  EntityIndex,
  doorCells,
  toolAdmits,
  miningEstimate,
  navigationMiningTools,
  shaftExit,
};

const EMPTY_ARR: readonly unknown[] = Object.freeze([]);
const EMPTY_OPTS: Record<string, unknown> = Object.freeze({});

function computeEdgeSignature(
  moves: NavigationMovements,
  t: Record<string, any>,
  from: Record<string, any>,
  to: Record<string, any>,
  parkour: Record<string, any> | undefined,
  occupied: unknown,
  dig: readonly unknown[],
  place: readonly unknown[]
): string {
  let fromSig = '';
  if (!parkour) {
    if (moves._sigFrom !== from || moves._sigTerrain !== t) {
      moves._sigFrom = from;
      moves._sigTerrain = t;
      const fx = from.x, fy = from.y, fz = from.z;
      const atXYZ = typeof t.atXYZ === 'function';
      const s0 = (atXYZ ? t.atXYZ(fx, fy - 1, fz) : t.at({ x: fx, y: fy - 1, z: fz })).stateId ?? '?';
      const s1 = (atXYZ ? t.atXYZ(fx, fy, fz) : t.at(from)).stateId ?? '?';
      const s2 = (atXYZ ? t.atXYZ(fx, fy + 1, fz) : t.at({ x: fx, y: fy + 1, z: fz })).stateId ?? '?';
      const s3 = (atXYZ ? t.atXYZ(fx, fy + 2, fz) : t.at({ x: fx, y: fy + 2, z: fz })).stateId ?? '?';
      moves._fromSig = s0 + '/' + s1 + '/' + s2 + '/' + s3 + '>';
    }
    fromSig = moves._fromSig;
  }
  let geometry: string;
  if (parkour?.signature != null) {
    geometry = parkour.signature;
  } else {
    const tx = to.x, ty = to.y, tz = to.z;
    const atXYZ = typeof t.atXYZ === 'function';
    const t0 = (atXYZ ? t.atXYZ(tx, ty - 1, tz) : t.at({ x: tx, y: ty - 1, z: tz })).stateId ?? '?';
    const t1 = (atXYZ ? t.atXYZ(tx, ty, tz) : t.at(to)).stateId ?? '?';
    const t2 = (atXYZ ? t.atXYZ(tx, ty + 1, tz) : t.at({ x: tx, y: ty + 1, z: tz })).stateId ?? '?';
    const t3 = (atXYZ ? t.atXYZ(tx, ty + 2, tz) : t.at({ x: tx, y: ty + 2, z: tz })).stateId ?? '?';
    geometry = fromSig + t0 + '/' + t1 + '/' + t2 + '/' + t3;
  }
  return geometry + (occupied ? '#entity' : '') + ((dig.length || place.length) ? '#' + moves.stockRevision : '');
}

export interface NavEdgeSpec {
  moves: NavigationMovements;
  terrain: Record<string, any>;
  from: Record<string, any>;
  to: Record<string, any>;
  kind: unknown;
  motion: unknown;
  primitive: unknown;
  cost: number;
  outlet: unknown;
  occupied: unknown;
  parkour: Record<string, unknown> | undefined;
  stairJump: unknown;
  waterLanding: unknown;
  foothold: unknown;
  material: unknown;
  cutWitness: unknown;
  digTools: Map<string, unknown> | undefined;
  changes: Map<string, unknown> | undefined;
  hand: unknown;
  tools: unknown;
  scaffoldRemaining: unknown;
  dig: readonly unknown[];
  place: readonly unknown[];
  use: readonly unknown[];
  expected: unknown;
  affectedCells: unknown;
  boxesInit: unknown;
  eagerSignature: string | undefined;
}

export function createNavEdge(spec: NavEdgeSpec): NavEdge {
  return new NavEdge(spec);
}

export class NavEdge {
  x: number;
  y: number;
  z: number;
  medium: unknown;
  support: unknown;
  ice: unknown;
  hash: string;
  motion: unknown;
  kind: unknown;
  primitive: unknown;
  cost: number;
  outlet: unknown;
  from: Record<string, unknown>;
  occupied: unknown;
  parkour: Record<string, unknown> | undefined;
  stairJump: unknown;
  waterLanding: unknown;
  foothold: unknown;
  material: unknown;
  cutWitness: unknown;
  digTools: unknown;
  bridge: unknown;
  sequence: unknown;
  changes: unknown;
  remainingDoors: number;
  hand: unknown;
  remainingTools: unknown;
  scaffoldRemaining: unknown;
  remainingBlocks: number;
  remainingBreak: number;
  toBreak: readonly unknown[];
  toPlace: readonly unknown[];
  toUse: readonly unknown[];
  expected: unknown;
  affectedCells: unknown;
  completionCondition: unknown;
  _boxes: unknown;
  _signature: string | undefined;
  _localEditSig: string | undefined;
  _terrain: Record<string, any>;
  _moves: NavigationMovements;
  _fromRaw: Record<string, unknown>;

  // Fixed-slot monomorphic property initialization order preserved for V8 hidden-class stability.
  constructor(spec: NavEdgeSpec) {
    const { from, to, dig, place, use, digTools, changes } = spec;
    this.x = to.x;
    this.y = to.y;
    this.z = to.z;
    this.medium = to.medium;
    this.support = to.support;
    this.ice = to.ice;
    this.hash = stanceKey(to);
    this.motion = spec.motion;
    this.kind = spec.kind;
    this.primitive = spec.primitive;
    this.cost = spec.cost;
    this.outlet = spec.outlet;
    this.from = stance(from);
    this.occupied = spec.occupied;
    this.parkour = spec.parkour;
    this.stairJump = spec.stairJump;
    this.waterLanding = spec.waterLanding;
    this.foothold = spec.foothold;
    this.material = spec.material;
    this.cutWitness = spec.cutWitness;
    this.digTools = digTools?.size ? digTools : undefined;
    this.bridge = undefined;
    this.sequence = undefined;
    this.changes = changes;
    this.remainingDoors = from.remainingDoors - use.length;
    this.hand = spec.hand;
    this.remainingTools = spec.tools;
    this.scaffoldRemaining = spec.scaffoldRemaining;
    this.remainingBlocks = from.remainingBlocks - place.length;
    this.remainingBreak = from.remainingBreak - dig.length;
    this.toBreak = dig;
    this.toPlace = place;
    this.toUse = use;
    this.expected = spec.expected;
    this.affectedCells = spec.affectedCells;
    this.completionCondition = to.medium ?? 'ground';
    this._boxes = spec.boxesInit;
    this._signature = spec.eagerSignature;
    this._localEditSig = changes?.size ? undefined : '';
    this._terrain = spec.terrain;
    this._moves = spec.moves;
    this._fromRaw = from;
  }

  get boxes(): unknown {
    if (this._boxes === null) {
      this._boxes = this._terrain.transitionBoxes(this._fromRaw, this);
    }
    return this._boxes;
  }

  set boxes(v: unknown) {
    this._boxes = v;
  }

  get signature(): string {
    if (this._signature === undefined) {
      this._signature = computeEdgeSignature(
        this._moves,
        this._terrain,
        this._fromRaw,
        this,
        this.parkour,
        this.occupied,
        this.toBreak,
        this.toPlace
      );
    }
    return this._signature;
  }

  set signature(v: string) {
    this._signature = v;
  }

  get localEditSig(): string {
    if (this._localEditSig === undefined) {
      this._localEditSig = computeLocalEditSignature(this);
    }
    return this._localEditSig;
  }

  set localEditSig(v: string) {
    this._localEditSig = v;
  }

  get requiredSupport() {
    return this.support
      ? { medium: this.from.medium ?? 'ground', landing: this.support }
      : { medium: this.from.medium ?? 'ground' };
  }
}

export class NavigationMovements implements NavigationMovementsHost {
  terrain: any;
  spec: any;
  blockPolicy: any;
  worldProfile: any;
  dimension: any;
  memory: any;
  entities: any;
  scaffold: any;
  scaffoldCount: any;
  bridgeSupply!: any[];
  avoidDrops!: any[];
  placeConfirmTailMs: any;
  digConfirmTailMs: any;
  confirmedBase: any;
  goal: any;
  miningCost: any;
  hasTool: any;
  toolBudget: any;
  oxygenLevel: any;
  airSupply: any;
  helmet: any;
  effects: any;
  lockedCells: any;
  startPos: any;
  graph: any;
  parkourAvailable!: boolean;
  sprintAvailable!: boolean;
  goalKey!: string;
  stockRevision!: string;
  denials: Map<string, any>;
  overlays: WeakMap<any, any>;
  miningCache: MiningCache;
  _airBlock: any;
  waterEntryPenalty: number;
  _sigFrom: any;
  _sigTerrain: any;
  _fromSig!: string;

  // Delegated move generators and edit planners (explicit typed composition, no prototype mixin)
  groundCandidates(from: any) { return groundCandidates(this, from); }
  dryDrop(t: any, from: any, to: any) { return dryDrop(t, from, to); }
  terrainEdges(from: any, t: any, water: any, blockedOut: any = null) { return terrainEdges(this, from, t, water, blockedOut); }
  parkourEdges(from: any, t: any, opts?: { naturalYielded?: number | null }) { return parkourEdges(this, from, t, opts); }
  stableOutlet(from: any, to: any, primitive = 'walk') { return stableOutlet(this, from, to, primitive); }
  cutEdges(from: any, blockedCands: any) { return cutEdges(this, from, blockedCands); }
  digPrice(t: any, from: any, pos: any, b: any, tools: any, hand: any, medium?: Record<string, any>) { return digPrice(this, t, from, pos, b, tools, hand, medium); }
  clearanceEdit(from: any, c: any) { return clearanceEdit(this, from, c); }
  lowerShaft(from: any, t: any) { return lowerShaft(this, from, t); }
  finishMacro(from: any, sequence: any, fields: any) { return finishMacro(from, sequence, fields); }
  bridgeEdge(from: any, macro: any) { return bridgeEdge(this, from, macro); }
  shoreEdges(from: any) { return shoreEdges(this, from); }
  construction(from: any, canOutlet: (p: any) => boolean = () => true, opts: Record<string, any> = {}) { return construction(this, from, canOutlet, opts); }
  verticalAscentEdge(label: any) { return verticalAscentEdge(this, label); }

  constructor({
    terrain, spec, blockPolicy, worldProfile, dimension, memory, entities = new EntityIndex(),
    scaffold, scaffoldCount = Infinity, bridgeSupply = [], avoidDrops = [], placeConfirmTailMs, digConfirmTailMs, confirmedBase, goal, miningCost,
    hasTool, toolBudget, oxygenLevel, airSupply = null, helmet = null, effects = null, lockedCells, startPos, graph = new StanceGraph(terrain),
    parkourAvailable = true, sprintAvailable = false, goalKey = '', stockRevision = '',
  }: Record<string, any>) {
    Object.assign(this, {
      terrain, spec, blockPolicy, worldProfile, dimension, memory, entities, scaffold, scaffoldCount,
      bridgeSupply, avoidDrops, placeConfirmTailMs, digConfirmTailMs, confirmedBase, goal, miningCost, hasTool, toolBudget, oxygenLevel,
      airSupply, helmet, effects, lockedCells, startPos, graph, parkourAvailable, sprintAvailable, goalKey, stockRevision,
    });
    this.denials = new Map();
    this.overlays = new WeakMap();
    this.miningCache = memory?.miningCache ?? new MiningCache();
    this._airBlock = terrain?.describe ? terrain.describe('air') : null;
    const target = goal?.point ?? (goal?.kind !== 'retreat' ? goal?.directTarget?.() : null);
    this.waterEntryPenalty = (target && terrain.at(target).isWaterVolume ||
      (goal?.targets?.length && goal.targets.every((p: any) => terrain.at(p).isWaterVolume))) ? 0 : WATER_ENTRY_PENALTY_MS;
  }

  initial(start: any) {
    if (!this.startPos && Number.isFinite(start?.x) && Number.isFinite(start?.y) && Number.isFinite(start?.z)) {
      this.startPos = { x: start.x, y: start.y, z: start.z };
    }
    if (start.scaffoldRemaining) {
      if (start instanceof NavEdge) return start;
      return typeof start.localEditSig === 'string' ? start : { ...start, localEditSig: localEditSignature(start) };
    }
    const scaffoldRemaining = new Map(this.bridgeSupply.map((s) => [s.slot, s.count]));
    if (this.scaffold && !scaffoldRemaining.size) scaffoldRemaining.set(null, this.scaffoldCount);
    const remainingTools = this.toolBudget && new Map([...this.toolBudget.items].map(([slot, i]) => [slot, i.remaining]));
    const held = this.bridgeSupply.find((s) => s.held);
    return {
      ...start,
      remainingBreak: start.remainingBreak ?? this.spec.maxBreak,
      remainingBlocks: start.remainingBlocks ?? this.spec.maxPlace,
      remainingDoors: start.remainingDoors ?? MAX_DOOR_USES,
      scaffoldRemaining,
      remainingTools,
      localEditSig: typeof start.localEditSig === 'string' ? start.localEditSig : localEditSignature(start),
      hand: held ? 'block:' + held.slot : this.toolBudget?.items.has(this.toolBudget.heldSlot) ? 'tool:' + this.toolBudget.heldSlot : null,
    };
  }

  stateFor(label: any) {
    if (!label.changes?.size) return this;
    let view = this.overlays.get(label.changes);
    if (!view) {
      view = Object.create(this);
      view.denials = new Map(this.denials);
      const base = this.terrain, changes = label.changes;
      const overlay = Object.create(base);
      const baseHasAtXYZ = typeof base.atXYZ === 'function';
      let trackedSize = changes.size;
      let aabb: ChangesAabb | null = changes._aabb ?? computeChangesAabb(changes);
      const fastAtXYZ = (x: number, y: number, z: number) => {
        const fx = Math.floor(x), fy = Math.floor(y), fz = Math.floor(z);
        if (changes.size !== trackedSize) {
          trackedSize = changes.size;
          aabb = computeChangesAabb(changes);
        }
        if (!aabb || (fx >= aabb.minX && fx <= aabb.maxX && fy >= aabb.minY && fy <= aabb.maxY && fz >= aabb.minZ && fz <= aabb.maxZ)) {
          const hit = changes.get(`${fx},${fy},${fz}`);
          if (hit !== undefined) return hit;
        }
        return baseHasAtXYZ ? base.atXYZ(fx, fy, fz) : base.at({ x: fx, y: fy, z: fz });
      };
      const ownAt = (p: any) => fastAtXYZ(p.x, p.y, p.z);
      overlay.at = ownAt;
      overlay._atPaired = ownAt;
      overlay._atXYZ = fastAtXYZ;
      overlay.atXYZ = function(x: number, y: number, z: number) {
        if (this.at === ownAt) return fastAtXYZ(x, y, z);
        if (this._atPaired === this.at && this._atXYZ) return this._atXYZ(x, y, z);
        return this.at({ x, y, z });
      };
      view.terrain = overlay;
      let changedCols = changes._changedCols;
      if (!changedCols) {
        changedCols = new Set();
        for (const k of changes.keys()) {
          const first = k.indexOf(','), last = k.lastIndexOf(',');
          changedCols.add(k.slice(0, first) + k.slice(last));
        }
      }
      view.graph = new StanceGraph(overlay, this.graph, changedCols);
      this.overlays.set(label.changes, view);
    }
    return view;
  }

  terrainFor(label: any) { return this.stateFor(label).terrain; }

  stackView(from: any) {
    const view = Object.create(this.stateFor(from));
    const active = this.bridgeSupply.map((s) => ({
      ...s,
      count: from.scaffoldRemaining?.get(s.slot) ?? 0,
      held: from.hand === 'block:' + s.slot,
    })).filter((s) => s.count);
    if (active.length > 1) {
      const cap = Math.min(8, from.remainingBlocks ?? 8, this.spec.maxPlace ?? 8);
      active.sort((a, b) => Number(b.held) - Number(a.held) || Number(b.slot >= 36) - Number(a.slot >= 36) || b.count - a.count || a.slot - b.slot);
      const best: any[] = [];
      let maxCount = 0;
      for (const s of active) {
        if (s.count > maxCount && maxCount < cap) {
          best.push(s);
          maxCount = Math.max(maxCount, s.count);
        } else if (s.held && !best.some((x) => x.held && x.count >= Math.min(s.count, cap))) {
          best.push(s);
        }
      }
      view.bridgeSupply = best;
    } else {
      view.bridgeSupply = active;
    }
    return view;
  }

  forkView(fields = {}) {
    const view = Object.create(this);
    view.denials = new Map();
    view.overlays = new WeakMap();
    return Object.assign(view, fields);
  }

  canEditFrom() { return this.spec.maxBreak > 0 || this.spec.maxPlace > 0 || this.spec.allowOpenDoors; }

  brakingSafe(edge: any) {
    const { from } = edge, t = this.terrainFor(edge);
    return edge.y === from.y
      ? groundCorridor(t, stanceCenter(from), stanceCenter(edge))
      : elevationCorridor(t, from, edge, undefined, this.spec.maxDropDown);
  }

  landingSafe(edge: any) {
    const t = this.terrainFor(edge), at = stanceCenter(edge);
    return t.surfaceAt(edge) === edge.y && groundCorridor(t, at, at) && !this.entities.blocksSweep(at, at);
  }

  pillarOutlet(from: any) {
    const t = this.terrainFor(from);
    for (const [dx, dz] of directions) {
      for (let dy = 1; dy >= -this.spec.maxDropDown; dy--) {
        const at = offset(from, dx, dy, dz), y = t.surfaceAt(at);
        if (y === null) continue;
        const to = { ...at, y, medium: 'ground' }, a = stanceCenter(from), b = stanceCenter(to);
        if (elevationOrLevel(t, from, to, this.spec.maxDropDown) && !this.entities.blocksSweep(a, b)) return to;
      }
    }
    return null;
  }

  denied(reason: any, pos: any, from?: any) {
    const d = this.goal?.lowerBound?.(pos) ?? this.goal?.heuristic?.(pos) ?? 0;
    if (reason === 'unloaded') {
      const fromD = from ? (this.goal?.lowerBound?.(from) ?? this.goal?.heuristic?.(from) ?? Infinity) : Infinity;
      const frontier = d < fromD + 0.5;
      if (this.spec.mode === 'safe' && !frontier) return;
      const old = this.denials.get(reason);
      if (!old || (frontier && !old.frontier) || (frontier === old.frontier && d < old.distance)) {
        this.denials.set(reason, { distance: d, pos, frontier, from });
      }
      return;
    }
    const old = this.denials.get(reason);
    if (!old || d < old.distance) this.denials.set(reason, { distance: d, pos });
  }

  failureInfo() {
    const rank = ['unconfirmed_edit', 'write_fence', 'zone_denied', 'missing_scaffold', 'edit_budget', 'needs_tool', 'unsafe_edit', 'no_path', 'unloaded'];
    const entries = [...this.denials];
    if (!entries.length) return undefined;
    const byPriority = (a: any, b: any) => a[1].distance - b[1].distance || rank.indexOf(a[0]) - rank.indexOf(b[0]);
    const specific = entries.filter(([k]) => k !== 'unloaded' && k !== 'no_path').sort(byPriority)[0];
    const unloaded = this.denials.get('unloaded');
    if (unloaded && (!specific || (unloaded.frontier && unloaded.distance < specific[1].distance))) {
      return ['unloaded', unloaded];
    }
    if (specific) return specific;
    const noPath = this.denials.get('no_path');
    return noPath ? ['no_path', noPath] : ['unloaded', unloaded];
  }

  failure() { return this.failureInfo()?.[0] ?? 'no_path'; }

  allowed(action: any, pos: any, empty = true, { allowReplaceable = false, isTargetReplaceable = false }: Record<string, any> = {}) {
    if (this.goal?.editExcluded?.(pos)) return false;
    if (this.lockedCells?.has(key(pos)) || this.terrain?.isWriteFenced?.(pos)) {
      this.denied('write_fence', pos);
      return false;
    }
    const q = { worldProfile: this.worldProfile, dimension: this.dimension, pos };
    if (this.goal?.forbidsEdit?.(pos) || !this.blockPolicy || (action === 'use' ? !this.blockPolicy.checkUse(q).allowed :
      !this.blockPolicy.canEditForNavigation({ ...q, action, isTargetEmpty: empty, isTargetReplaceable, allowReplaceable }).allowed)) {
      this.denied('zone_denied', pos);
      return false;
    }
    return true;
  }

  jumpWitness(t: any, from: any, to: any) {
    return jumpCorridor(t, from, to, { blocked: (a: any, b: any) => this.entities.blocksSweep(a, b) });
  }

  edge(
    from: any, to: any, kind: any, motion: any, ms: any,
    opts: NavEdgeOptions = EMPTY_OPTS
  ) {
    const dig = opts.dig ?? EMPTY_ARR;
    const place = opts.place ?? EMPTY_ARR;
    const use = opts.use ?? EMPTY_ARR;
    const boxes = opts.boxes;
    const lazyBoxes = opts.lazyBoxes ?? false;
    const primitive = opts.primitive ?? motion;
    const outlet = opts.outlet;
    const parkour = opts.parkour;
    const stairJump = opts.stairJump;
    const waterLanding = opts.waterLanding;
    const foothold = opts.foothold;
    const material = opts.material;
    const updates = opts.updates;
    const stackSlot = opts.stackSlot;
    const tools = opts.tools !== undefined ? opts.tools : from.remainingTools;
    const hand = opts.hand !== undefined ? opts.hand : from.hand;
    const digTools = opts.digTools;
    const cutWitness = opts.cutWitness;

    const t = this.terrainFor(from);
    const occupied = parkour ? this.entities.blocksParkour(parkour) : this.entities.occupies(to, from);
    if (occupied && (parkour || waterLanding || dig.length || use.length || place.length)) return null;
    const memoryMayHave = Boolean(!from.changes?.size && this.memory && (this.memory.edges ? this.memory.edges.size > 0 : true));
    let eagerSignature: string | undefined;
    if (memoryMayHave) {
      eagerSignature = computeEdgeSignature(this, t, from, to, parkour, occupied, dig, place);
      if (this.memory.has(from, to, eagerSignature, this.goalKey, t)) return null;
    }
    let dropPenalty = 0;
    if (this.avoidDrops?.length) {
      const a = stanceCenter(from), b = stanceCenter(to);
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, z: (a.z + b.z) / 2 };
      for (const drop of this.avoidDrops) {
        const dp = drop?.pos ?? drop?.position ?? drop;
        if (!dp || !Number.isFinite(dp.x) || !Number.isFinite(dp.y) || !Number.isFinite(dp.z)) continue;
        const fromIn = withinPickupBox(a, dp), toIn = withinPickupBox(b, dp), midIn = withinPickupBox(mid, dp);
        if ((!fromIn && (toIn || midIn)) || (fromIn && (toIn || midIn) && distance(b, dp) < distance(a, dp) - 1e-6)) {
          dropPenalty = 6000;
          break;
        }
      }
    }
    const cost = Math.max(distance(from, to) / FASTEST_BLOCKS_PER_MS, ms) + (occupied ? 5760 : 0) + dropPenalty;
    let changes = from.changes;
    if (updates?.size) {
      changes = new Map(changes) as any;
      let changedCols = from.changes?._changedCols ? new Set(from.changes._changedCols) : null;
      let aabb: ChangesAabb | null = from.changes?._aabb ?? (from.changes?.size ? computeChangesAabb(from.changes) : null);
      if (!changedCols && from.changes?.size) {
        changedCols = new Set();
        for (const k of from.changes.keys()) {
          const first = k.indexOf(','), last = k.lastIndexOf(',');
          changedCols.add(k.slice(0, first) + k.slice(last));
        }
      }
      changedCols ??= new Set();
      for (const [k, b] of updates) {
        changes.set(k, b);
        const first = k.indexOf(','), last = k.lastIndexOf(',');
        changedCols.add(k.slice(0, first) + k.slice(last));
        const kx = Number(k.slice(0, first)), ky = Number(k.slice(first + 1, last)), kz = Number(k.slice(last + 1));
        if (Number.isFinite(kx) && Number.isFinite(ky) && Number.isFinite(kz)) {
          aabb = extendChangesAabb(aabb, kx, ky, kz);
        }
      }
      changes._changedCols = changedCols;
      changes._aabb = aabb;
    }
    const expected = dig.length ? new Map(dig.map((p: any) => [key(p), t.at(p)])) : EMPTY_MAP;
    const scaffoldRemaining = place.length ? spend(from.scaffoldRemaining, stackSlot, place.length) : from.scaffoldRemaining;
    const affectedCells = dig.length || place.length || use.length ? [...dig, ...place, ...use] : NO_AFFECTED_CELLS;
    const boxesInit = boxes !== undefined ? boxes : (lazyBoxes ? null : EMPTY_ARR);
    return createNavEdge({
      moves: this,
      terrain: t,
      from,
      to,
      kind,
      motion,
      primitive,
      cost,
      outlet,
      occupied,
      parkour,
      stairJump,
      waterLanding,
      foothold,
      material,
      cutWitness,
      digTools,
      changes,
      hand,
      tools,
      scaffoldRemaining,
      dig,
      place,
      use,
      expected,
      affectedCells,
      boxesInit,
      eagerSignature,
    });
  }

  *neighbors(label: any) {
    const from = this.initial(label);
    const t = this.terrainFor(from), water = t.at(from).isWaterVolume;
    const fx = Math.floor(from.x), fy = Math.floor(from.y), fz = Math.floor(from.z);
    const parkour = this.parkourAvailable && this.spec.allowParkour && this.spec.allowSprint && from.medium === 'ground' && !water;
    if (!this.canEditFrom()) {
      let naturalYielded = 0;
      for (const edge of this.terrainEdges(from, t, water)) {
        if (edge) { naturalYielded++; yield edge; }
      }
      if (parkour) yield* this.parkourEdges(from, t, { naturalYielded });
      return;
    }
    const blockedCands: any[] = [];
    let naturalYielded = 0;
    for (const edge of this.terrainEdges(from, t, water, blockedCands)) {
      if (edge) naturalYielded++;
      yield edge;
    }
    const sources: any[] = [];
    if (blockedCands.length) sources.push(this.cutEdges(from, blockedCands));
    if (this.goal?.wantLowerFor?.(from, t)) yield this.lowerShaft(from, t);
    if (from.medium === 'water' && from.remainingBlocks > 0) sources.push(this.shoreEdges(from));
    if (this.spec.mode === 'wilderness' && from.remainingBlocks > 0) {
      const hasConfirmedBase = Boolean(this.confirmedBase && stanceKey(from) === stanceKey(this.confirmedBase.from));
      const target = this.goal?.point ?? this.goal?.targets?.[0] ?? null;
      const nearTarget = target ? Math.hypot(target.x - from.x, target.y - from.y, target.z - from.z) <= 4 : false;
      const gateBridgeDir = Boolean(target && naturalYielded > 1 && !hasConfirmedBase && !nearTarget);
      const hasBridgeGap = this.spec.allowBridge !== false && from.medium === 'ground' &&
        directions.some(([dx, dz]) => {
          if (gateBridgeDir && (target.x - from.x) * dx + (target.z - from.z) * dz < 0) return false;
          const below = t.at({ x: fx + dx, y: fy - 1, z: fz + dz }), atSame = t.at({ x: fx + dx, y: fy, z: fz + dz });
          return below.isAir && (atSame.isAir || isHarmlessReplaceablePlant(atSame.name));
        });
      const wantHigher = goalWantsHigher(this.goal, from, t);
      const localDeadEnd = naturalYielded === 0;
      const needBridge = hasConfirmedBase || hasBridgeGap;
      // Only probe verticalAscentEdge when goal wants higher or at a local dead-end.
      const needPillar = this.spec.allowPillar !== false && from.medium === 'ground' && Number.isInteger(from.y) &&
        (wantHigher || localDeadEnd);
      if (needBridge || needPillar) {
        sources.push(this.construction(from, () => true, { bridge: needBridge, pillar: needPillar }));
      }
    }
    if (parkour) sources.push(this.parkourEdges(from, t, { naturalYielded }));
    while (sources.length) {
      for (let i = 0; i < sources.length;) {
        const { done, value } = sources[i].next();
        if (done) sources.splice(i, 1);
        else { yield value; i++; }
      }
    }
  }
}
