import {
  computeChangesAabb,
  distance,
  isHarmlessReplaceablePlant,
  key,
  offset,
  PersistentEditMap,
  withinPickupBox,
} from './terrain.js';
import type { ChangesAabb } from './terrain.js';
import { computeLocalEditSignature, localEditSignature, StanceGraph, stanceCenter, stanceKey } from './stance-graph.js';
import { elevationCorridor, groundCorridor, jumpCorridor } from './corridor.js';
import type { JumpCorridorResult } from './corridor.js';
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
import type { NaturalWaterLandingResult, NavigationToolBudget } from './route-policy.js';
import { dryDrop, groundCandidates, parkourEdges, stableOutlet, terrainEdges } from './ground-moves.js';
import { clearanceEdit, cutEdges, digPrice, lowerShaft } from './edit-moves.js';
import { bridgeEdge, construction, finishMacro, shoreEdges, verticalAscentEdge } from './vertical-moves.js';
import type { BridgeMacro, BridgeStackOption, ProvedBridgeMacro } from './bridging.js';
import type { ParkourMacro } from './parkour.js';
import type {
  AvoidDropLike,
  DenialRecord,
  DigPriceCacheEntry,
  DigPriceResult,
  FootholdWitness,
  GroundCandidate,
  InitializedMoveState,
  NavEdgeInstance,
  NavEdgeOptions,
  NavigationMemoryLike,
  NavigationMovementsHost,
} from './movements-host.js';
import type {
  Aabb6,
  BlockPolicyLike,
  NavGoalLike,
  RouteSpec,
  RouteStateLike,
  StancePos,
  TerrainCellDesc,
  TerrainViewLike,
  TrackedChangesMap,
  Vec3Like,
} from './types.js';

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

const EMPTY_ARR: readonly Vec3Like[] = Object.freeze([]);
const EMPTY_BOXES: readonly Aabb6[] = Object.freeze([]);
const EMPTY_OPTS: NavEdgeOptions = Object.freeze({});

function computeEdgeSignature(
  moves: NavigationMovements,
  t: TerrainViewLike,
  from: Vec3Like,
  to: Vec3Like,
  parkour: ParkourMacro | undefined,
  occupied: boolean,
  dig: readonly Vec3Like[],
  place: readonly Vec3Like[],
): string {
  let fromSig = '';
  if (!parkour) {
    if (moves._sigFrom !== from || moves._sigTerrain !== t) {
      moves._sigFrom = from;
      moves._sigTerrain = t;
      const fx = from.x, fy = from.y, fz = from.z;
      const atXYZ = typeof t.atXYZ === 'function';
      const s0 = (atXYZ ? t.atXYZ!(fx, fy - 1, fz) : t.at({ x: fx, y: fy - 1, z: fz })).stateId ?? '?';
      const s1 = (atXYZ ? t.atXYZ!(fx, fy, fz) : t.at(from)).stateId ?? '?';
      const s2 = (atXYZ ? t.atXYZ!(fx, fy + 1, fz) : t.at({ x: fx, y: fy + 1, z: fz })).stateId ?? '?';
      const s3 = (atXYZ ? t.atXYZ!(fx, fy + 2, fz) : t.at({ x: fx, y: fy + 2, z: fz })).stateId ?? '?';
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
    const t0 = (atXYZ ? t.atXYZ!(tx, ty - 1, tz) : t.at({ x: tx, y: ty - 1, z: tz })).stateId ?? '?';
    const t1 = (atXYZ ? t.atXYZ!(tx, ty, tz) : t.at(to)).stateId ?? '?';
    const t2 = (atXYZ ? t.atXYZ!(tx, ty + 1, tz) : t.at({ x: tx, y: ty + 1, z: tz })).stateId ?? '?';
    const t3 = (atXYZ ? t.atXYZ!(tx, ty + 2, tz) : t.at({ x: tx, y: ty + 2, z: tz })).stateId ?? '?';
    geometry = fromSig + t0 + '/' + t1 + '/' + t2 + '/' + t3;
  }
  return geometry + (occupied ? '#entity' : '') + ((dig.length || place.length) ? '#' + moves.stockRevision : '');
}

export interface NavEdgeSpec {
  moves: NavigationMovements;
  terrain: TerrainViewLike;
  from: InitializedMoveState;
  to: StancePos;
  kind: string;
  motion: string;
  primitive: string;
  cost: number;
  outlet: StancePos | Vec3Like | undefined;
  occupied: boolean;
  parkour: ParkourMacro | undefined;
  stairJump: JumpCorridorResult | false | null | undefined;
  waterLanding: NaturalWaterLandingResult | null | undefined;
  foothold: FootholdWitness | undefined;
  material: string | undefined;
  cutWitness: Vec3Like | boolean | undefined;
  digTools: Map<string, string | undefined> | undefined;
  changes: TrackedChangesMap | null | undefined;
  hand: string | null;
  tools: Map<number | string, number> | null | undefined;
  scaffoldRemaining: Map<number | string | null, number>;
  dig: readonly Vec3Like[];
  place: readonly Vec3Like[];
  use: readonly Vec3Like[];
  expected: Map<string, TerrainCellDesc>;
  affectedCells: readonly Vec3Like[];
  boxesInit: readonly Aabb6[] | null;
  eagerSignature: string | undefined;
}

export function createNavEdge(spec: NavEdgeSpec): NavEdge {
  return new NavEdge(spec);
}

export class NavEdge implements NavEdgeInstance {
  x: number;
  y: number;
  z: number;
  medium: string | undefined;
  support: Vec3Like | undefined;
  ice: boolean | undefined;
  hash: string | number;
  motion: string;
  kind: string;
  primitive: string;
  cost: number;
  outlet: StancePos | Vec3Like | undefined;
  from: StancePos & { medium: string };
  occupied: boolean;
  parkour: ParkourMacro | undefined;
  stairJump: JumpCorridorResult | false | null | undefined;
  waterLanding: NaturalWaterLandingResult | null | undefined;
  foothold: FootholdWitness | undefined;
  material: string | undefined;
  cutWitness: Vec3Like | boolean | undefined;
  digTools: Map<string, string | undefined> | undefined;
  bridge: BridgeMacro | undefined;
  sequence: NavEdgeInstance[] | undefined;
  changes: TrackedChangesMap | null | undefined;
  remainingDoors: number;
  hand: string | null;
  remainingTools: Map<number | string, number> | null | undefined;
  scaffoldRemaining: Map<number | string | null, number>;
  remainingBlocks: number;
  remainingBreak: number;
  toBreak: readonly Vec3Like[];
  toPlace: readonly Vec3Like[];
  toUse: readonly Vec3Like[];
  expected: Map<string, TerrainCellDesc>;
  affectedCells: readonly Vec3Like[];
  completionCondition: string;
  _boxes: readonly Aabb6[] | null;
  _signature: string | undefined;
  _localEditSig: string | undefined;
  _terrain: TerrainViewLike;
  _moves: NavigationMovements;
  _fromRaw: InitializedMoveState;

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

  get boxes(): readonly Aabb6[] | null {
    if (this._boxes === null) {
      this._boxes = this._terrain.transitionBoxes(this._fromRaw, this);
    }
    return this._boxes;
  }

  set boxes(v: readonly Aabb6[] | null) {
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
        this.toPlace,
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

  get requiredSupport(): { medium: string; landing?: Vec3Like } {
    return this.support
      ? { medium: this.from.medium ?? 'ground', landing: this.support }
      : { medium: this.from.medium ?? 'ground' };
  }
}

export interface NavigationMovementsConfig {
  terrain: TerrainViewLike;
  spec: RouteSpec;
  blockPolicy?: BlockPolicyLike | null;
  worldProfile?: string;
  dimension?: string;
  memory?: NavigationMemoryLike | null;
  entities?: EntityIndex;
  scaffold?: string | null;
  scaffoldCount?: number;
  bridgeSupply?: BridgeStackOption[];
  avoidDrops?: readonly (AvoidDropLike | Vec3Like)[];
  placeConfirmTailMs?: number | null;
  digConfirmTailMs?: number | null;
  confirmedBase?: BridgeMacro | null;
  goal?: NavGoalLike | null;
  miningCost?: ((pos: Vec3Like, medium?: Record<string, unknown>) => number) | null;
  hasTool?: ((block: TerrainCellDesc) => boolean) | null;
  toolBudget?: NavigationToolBudget | null;
  oxygenLevel?: number | null;
  airSupply?: number | null;
  helmet?: unknown;
  effects?: Record<number | string, unknown> | null;
  lockedCells?: { has(key: string): boolean } | null;
  startPos?: Vec3Like | null;
  graph?: StanceGraph;
  parkourAvailable?: boolean;
  sprintAvailable?: boolean;
  goalKey?: string;
  stockRevision?: string;
  recentVisits?: ReadonlyMap<string, number> | null;
}

function resolveDropPos(drop: AvoidDropLike | Vec3Like | null | undefined): Vec3Like | null {
  if (!drop || typeof drop !== 'object') return null;
  if ('pos' in drop && drop.pos) return drop.pos;
  if ('position' in drop && drop.position) return drop.position;
  if (typeof drop.x === 'number' && typeof drop.y === 'number' && typeof drop.z === 'number') {
    return { x: drop.x, y: drop.y, z: drop.z };
  }
  return null;
}

export class NavigationMovements implements NavigationMovementsHost {
  terrain: TerrainViewLike;
  spec: RouteSpec;
  blockPolicy: BlockPolicyLike | null | undefined;
  worldProfile: string | undefined;
  dimension: string | undefined;
  memory: NavigationMemoryLike | null | undefined;
  entities: EntityIndex;
  scaffold: string | null | undefined;
  scaffoldCount: number;
  bridgeSupply: BridgeStackOption[];
  avoidDrops: readonly (AvoidDropLike | Vec3Like)[];
  placeConfirmTailMs: number | null | undefined;
  digConfirmTailMs: number | null | undefined;
  confirmedBase: BridgeMacro | null | undefined;
  goal: NavGoalLike | null | undefined;
  miningCost: ((pos: Vec3Like, medium?: Record<string, unknown>) => number) | null | undefined;
  hasTool: ((block: TerrainCellDesc) => boolean) | null | undefined;
  toolBudget: NavigationToolBudget | null | undefined;
  oxygenLevel: number | null | undefined;
  airSupply: number | null | undefined;
  helmet: unknown;
  effects: Record<number | string, unknown> | null | undefined;
  lockedCells: { has(key: string): boolean } | null | undefined;
  startPos: Vec3Like | null | undefined;
  graph: StanceGraph;
  parkourAvailable: boolean;
  sprintAvailable: boolean;
  goalKey: string;
  stockRevision: string;
  denials: Map<string, DenialRecord>;
  overlays: WeakMap<TrackedChangesMap, NavigationMovementsHost>;
  miningCache: MiningCache<DigPriceCacheEntry>;
  _airBlock: TerrainCellDesc | null;
  waterEntryPenalty: number;
  recentVisits: ReadonlyMap<string, number> | null;
  preferOpenSky: boolean;
  _worldTopLimit: number;
  _sigFrom: Vec3Like | undefined;
  _sigTerrain: TerrainViewLike | undefined;
  _fromSig = '';

  // Delegated move generators and edit planners (explicit typed composition, no prototype mixin)
  groundCandidates(from: InitializedMoveState): Generator<GroundCandidate> { return groundCandidates(this, from); }
  dryDrop(t: TerrainViewLike, from: Vec3Like, to: Vec3Like): boolean { return dryDrop(t, from, to); }
  terrainEdges(from: InitializedMoveState, t: TerrainViewLike, water: boolean, blockedOut: GroundCandidate[] | null = null): Generator<NavEdgeInstance | null> {
    return terrainEdges(this, from, t, water, blockedOut);
  }
  parkourEdges(from: InitializedMoveState, t: TerrainViewLike, opts?: { naturalYielded?: number | null }): Generator<NavEdgeInstance | null> {
    return parkourEdges(this, from, t, opts);
  }
  stableOutlet(from: InitializedMoveState, to: StancePos, primitive = 'walk'): NavEdgeInstance | null {
    return stableOutlet(this, from, to, primitive);
  }
  cutEdges(from: InitializedMoveState, blockedCands: readonly GroundCandidate[]): Generator<NavEdgeInstance | null> {
    return cutEdges(this, from, blockedCands);
  }
  digPrice(
    t: TerrainViewLike,
    from: InitializedMoveState,
    pos: Vec3Like,
    b: TerrainCellDesc,
    tools: Map<number | string, number> | null | undefined,
    hand: string | null | undefined,
    medium?: { grounded?: boolean; submerged?: boolean },
  ): DigPriceResult {
    return digPrice(this, t, from, pos, b, tools, hand, medium);
  }
  clearanceEdit(from: InitializedMoveState, c: GroundCandidate): NavEdgeInstance | null { return clearanceEdit(this, from, c); }
  lowerShaft(from: InitializedMoveState, t: TerrainViewLike): NavEdgeInstance | null { return lowerShaft(this, from, t); }
  finishMacro(from: StancePos, sequence: NavEdgeInstance[], fields: Partial<NavEdgeInstance>): NavEdgeInstance {
    return finishMacro(from, sequence, fields);
  }
  bridgeEdge(from: InitializedMoveState, macro: ProvedBridgeMacro): NavEdgeInstance | null { return bridgeEdge(this, from, macro); }
  shoreEdges(from: InitializedMoveState): Generator<NavEdgeInstance> { return shoreEdges(this, from); }
  construction(
    from: InitializedMoveState,
    canOutlet: (p: StancePos) => boolean = () => true,
    opts: { bridge?: boolean; pillar?: boolean } = {},
  ): Generator<NavEdgeInstance | null> {
    return construction(this, from, canOutlet, opts);
  }
  verticalAscentEdge(label: RouteStateLike): NavEdgeInstance | null { return verticalAscentEdge(this, label); }

  constructor({
    terrain, spec, blockPolicy, worldProfile, dimension, memory, entities = new EntityIndex(),
    scaffold, scaffoldCount = Infinity, bridgeSupply = [], avoidDrops = [], placeConfirmTailMs, digConfirmTailMs, confirmedBase, goal, miningCost,
    hasTool, toolBudget, oxygenLevel, airSupply = null, helmet = null, effects = null, lockedCells, startPos, graph = new StanceGraph(terrain),
    parkourAvailable = true, sprintAvailable = false, goalKey = '', stockRevision = '', recentVisits = null,
  }: NavigationMovementsConfig) {
    this.terrain = terrain;
    this.spec = spec;
    this.blockPolicy = blockPolicy;
    this.worldProfile = worldProfile;
    this.dimension = dimension;
    this.memory = memory;
    this.entities = entities;
    this.scaffold = scaffold;
    this.scaffoldCount = scaffoldCount;
    this.bridgeSupply = bridgeSupply;
    this.avoidDrops = avoidDrops;
    this.placeConfirmTailMs = placeConfirmTailMs;
    this.digConfirmTailMs = digConfirmTailMs;
    this.confirmedBase = confirmedBase;
    this.goal = goal;
    this.miningCost = miningCost;
    this.hasTool = hasTool;
    this.toolBudget = toolBudget;
    this.oxygenLevel = oxygenLevel;
    this.airSupply = airSupply;
    this.helmet = helmet;
    this.effects = effects;
    this.lockedCells = lockedCells;
    this.startPos = startPos;
    this.graph = graph;
    this.parkourAvailable = parkourAvailable;
    this.sprintAvailable = sprintAvailable;
    this.goalKey = goalKey;
    this.stockRevision = stockRevision;
    this.recentVisits = recentVisits;
    this.denials = new Map();
    this.overlays = new WeakMap();
    this.miningCache = (memory?.miningCache as MiningCache<DigPriceCacheEntry> | undefined) ?? new MiningCache<DigPriceCacheEntry>();
    this._airBlock = terrain?.describe ? terrain.describe('air') : null;
    const target = goal?.point ?? (goal?.kind !== 'retreat' ? goal?.directTarget?.() : null);
    this.waterEntryPenalty = ((target && terrain.at(target).isWaterVolume) ||
      (goal?.targets?.length && goal.targets.every((p) => terrain.at(p).isWaterVolume))) ? 0 : WATER_ENTRY_PENALTY_MS;
    const game = terrain.source?.game ?? terrain.source?.session?.bot?.game;
    this._worldTopLimit = (game?.minY ?? -64) + (game?.height ?? 384);
    this.preferOpenSky = this._computePreferOpenSky();
  }

  _computePreferOpenSky(): boolean {
    if (this.dimension === 'the_nether' || this.dimension === 'minecraft:the_nether') return false;
    const gKind = this.goal?.kind;
    if (gKind === 'overland' || gKind === 'surface') return true;
    if (!this.startPos || typeof this.terrain.columnTopSolidY !== 'function') return false;
    const startTop = this.terrain.columnTopSolidY(Math.floor(this.startPos.x), Math.floor(this.startPos.z));
    if (!Number.isFinite(startTop) || startTop >= this._worldTopLimit || startTop >= Math.floor(this.startPos.y + 1.62)) {
      return false;
    }
    const target = this.goal?.point ?? (gKind !== 'retreat' ? this.goal?.directTarget?.() : null) ?? this.goal?.targets?.[0] ?? null;
    if (!target) return gKind !== 'level';
    if (gKind === 'level' && target.y < this.startPos.y - 3) return false;
    const targetCell = this.terrain.at(target);
    if (!targetCell.loaded) return target.y >= this.startPos.y - 3;
    const targetTop = this.terrain.columnTopSolidY(Math.floor(target.x), Math.floor(target.z));
    return Number.isFinite(targetTop) && targetTop < this._worldTopLimit && targetTop < Math.floor(target.y + 1.62);
  }

  initial(start: RouteStateLike): InitializedMoveState {
    if (!this.startPos && Number.isFinite(start?.x) && Number.isFinite(start?.y) && Number.isFinite(start?.z)) {
      this.startPos = { x: start.x, y: start.y, z: start.z };
      this.preferOpenSky = this._computePreferOpenSky();
    }
    if (start.scaffoldRemaining) {
      if (start instanceof NavEdge) return start;
      return {
        ...start,
        medium: start.medium ?? 'ground',
        remainingBreak: start.remainingBreak ?? this.spec.maxBreak,
        remainingBlocks: start.remainingBlocks ?? this.spec.maxPlace,
        remainingDoors: start.remainingDoors ?? MAX_DOOR_USES,
        scaffoldRemaining: start.scaffoldRemaining,
        remainingTools: start.remainingTools,
        hand: start.hand ?? null,
        localEditSig: typeof start.localEditSig === 'string' ? start.localEditSig : localEditSignature(start),
      };
    }
    const scaffoldRemaining = new Map<number | string | null, number>(this.bridgeSupply.map((s) => [s.slot, s.count]));
    if (this.scaffold && !scaffoldRemaining.size) scaffoldRemaining.set(null, this.scaffoldCount);
    const remainingTools = this.toolBudget
      ? new Map<number | string, number>([...this.toolBudget.items].map(([slot, i]) => [slot, i.remaining]))
      : null;
    const held = this.bridgeSupply.find((s) => s.held);
    return {
      ...start,
      medium: start.medium ?? 'ground',
      remainingBreak: start.remainingBreak ?? this.spec.maxBreak,
      remainingBlocks: start.remainingBlocks ?? this.spec.maxPlace,
      remainingDoors: start.remainingDoors ?? MAX_DOOR_USES,
      scaffoldRemaining,
      remainingTools,
      localEditSig: typeof start.localEditSig === 'string' ? start.localEditSig : localEditSignature(start),
      hand: held
        ? 'block:' + held.slot
        : (this.toolBudget?.heldSlot != null && this.toolBudget.items.has(this.toolBudget.heldSlot)
          ? 'tool:' + this.toolBudget.heldSlot
          : null),
    };
  }

  stateFor(label: RouteStateLike): NavigationMovementsHost {
    if (!label.changes?.size) return this;
    const changes: TrackedChangesMap = label.changes;
    let view = this.overlays.get(changes);
    if (!view) {
      view = Object.create(this) as NavigationMovementsHost;
      view.denials = new Map(this.denials);
      const base = this.terrain;
      const overlay: TerrainViewLike = Object.create(base);
      const baseHasAtXYZ = typeof base.atXYZ === 'function';
      let trackedSize = changes.size;
      let aabb: ChangesAabb | null = changes._aabb ?? computeChangesAabb(changes);
      const hasGetXYZ = typeof changes.getXYZ === 'function';
      const fastAtXYZ = (x: number, y: number, z: number): TerrainCellDesc => {
        const fx = Math.floor(x), fy = Math.floor(y), fz = Math.floor(z);
        if (changes.size !== trackedSize) {
          trackedSize = changes.size;
          aabb = changes._aabb ?? computeChangesAabb(changes);
        }
        if (!aabb || (fx >= aabb.minX && fx <= aabb.maxX && fy >= aabb.minY && fy <= aabb.maxY && fz >= aabb.minZ && fz <= aabb.maxZ)) {
          const hit = hasGetXYZ ? changes.getXYZ!(fx, fy, fz) : changes.get(`${fx},${fy},${fz}`);
          if (hit !== undefined) return hit;
        }
        return baseHasAtXYZ ? base.atXYZ!(fx, fy, fz) : base.at({ x: fx, y: fy, z: fz });
      };
      const ownAt = (p: Vec3Like): TerrainCellDesc => fastAtXYZ(p.x, p.y, p.z);
      overlay.at = ownAt;
      overlay._atPaired = ownAt;
      overlay._atXYZ = fastAtXYZ;
      overlay.atXYZ = function (x: number, y: number, z: number): TerrainCellDesc {
        if (this.at === ownAt) return fastAtXYZ(x, y, z);
        if (this._atPaired === this.at && this._atXYZ) return this._atXYZ(x, y, z);
        return this.at({ x, y, z });
      };
      view.terrain = overlay;
      if (changes._changedColKeys?.size) {
        view.graph = new StanceGraph(overlay, this.graph, null, changes._changedColKeys);
      } else {
        let changedCols = changes._changedCols;
        if (!changedCols) {
          const built = new Set<string>();
          for (const k of changes.keys()) {
            const first = k.indexOf(','), last = k.lastIndexOf(',');
            built.add(k.slice(0, first) + k.slice(last));
          }
          changedCols = built;
        }
        view.graph = new StanceGraph(overlay, this.graph, changedCols);
      }
      this.overlays.set(changes, view);
    }
    return view;
  }

  terrainFor(label: RouteStateLike): TerrainViewLike { return this.stateFor(label).terrain; }

  stackView(from: InitializedMoveState): NavigationMovementsHost {
    const view: NavigationMovementsHost = Object.create(this.stateFor(from));
    const active: BridgeStackOption[] = this.bridgeSupply.map((s) => ({
      ...s,
      count: from.scaffoldRemaining?.get(s.slot) ?? 0,
      held: from.hand === 'block:' + s.slot,
    })).filter((s) => s.count > 0);
    if (active.length > 1) {
      const cap = Math.min(8, from.remainingBlocks ?? 8, this.spec.maxPlace ?? 8);
      active.sort((a, b) =>
        Number(Boolean(b.held)) - Number(Boolean(a.held)) ||
        Number(b.slot != null && b.slot >= 36) - Number(a.slot != null && a.slot >= 36) ||
        b.count - a.count ||
        (a.slot ?? -1) - (b.slot ?? -1),
      );
      const best: BridgeStackOption[] = [];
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

  forkView(fields: Partial<NavigationMovementsHost> = {}): NavigationMovementsHost {
    const view: NavigationMovementsHost = Object.create(this);
    view.denials = new Map();
    view.overlays = new WeakMap();
    return Object.assign(view, fields);
  }

  canEditFrom(): boolean { return this.spec.maxBreak > 0 || this.spec.maxPlace > 0 || this.spec.allowOpenDoors; }

  brakingSafe(edge: NavEdgeInstance): boolean {
    const { from } = edge, t = this.terrainFor(edge);
    return edge.y === from.y
      ? groundCorridor(t, stanceCenter(from), stanceCenter(edge))
      : elevationCorridor(t, from, edge, undefined, this.spec.maxDropDown);
  }

  landingSafe(edge: NavEdgeInstance): boolean {
    const t = this.terrainFor(edge), at = stanceCenter(edge);
    return t.surfaceAt(edge) === edge.y && groundCorridor(t, at, at) && !this.entities.blocksSweep(at, at);
  }

  pillarOutlet(from: RouteStateLike): (StancePos & { medium: 'ground' }) | null {
    const t = this.terrainFor(from);
    for (const [dx, dz] of directions) {
      for (let dy = 1; dy >= -this.spec.maxDropDown; dy--) {
        const at = offset(from, dx, dy, dz), y = t.surfaceAt(at);
        if (y === null) continue;
        const to = { ...at, y, medium: 'ground' as const }, a = stanceCenter(from), b = stanceCenter(to);
        if (elevationOrLevel(t, from, to, this.spec.maxDropDown) && !this.entities.blocksSweep(a, b)) return to;
      }
    }
    return null;
  }

  denied(reason: string | undefined, pos: Vec3Like, from?: Vec3Like): void {
    if (!reason) return;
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

  failureInfo(): [string, DenialRecord | undefined] | undefined {
    const rank = ['unconfirmed_edit', 'write_fence', 'zone_denied', 'missing_scaffold', 'edit_budget', 'needs_tool', 'unsafe_edit', 'no_path', 'unloaded'];
    const entries = [...this.denials];
    if (!entries.length) return undefined;
    const byPriority = (a: [string, DenialRecord], b: [string, DenialRecord]) =>
      a[1].distance - b[1].distance || rank.indexOf(a[0]) - rank.indexOf(b[0]);
    const specific = entries.filter(([k]) => k !== 'unloaded' && k !== 'no_path').sort(byPriority)[0];
    const unloaded = this.denials.get('unloaded');
    if (unloaded && (!specific || (unloaded.frontier && unloaded.distance < specific[1].distance))) {
      return ['unloaded', unloaded];
    }
    if (specific) return specific;
    const noPath = this.denials.get('no_path');
    return noPath ? ['no_path', noPath] : ['unloaded', unloaded];
  }

  failure(): string { return this.failureInfo()?.[0] ?? 'no_path'; }

  allowed(
    action: string,
    pos: Vec3Like,
    empty = true,
    { allowReplaceable = false, isTargetReplaceable = false }: { allowReplaceable?: boolean; isTargetReplaceable?: boolean } = {},
  ): boolean {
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

  jumpWitness(t: TerrainViewLike, from: Vec3Like, to: Vec3Like): JumpCorridorResult | null {
    return jumpCorridor(t, from, to, { blocked: (a, b) => this.entities.blocksSweep(a, b) });
  }

  edge(
    from: InitializedMoveState,
    to: StancePos,
    kind: string,
    motion: string,
    ms: number,
    opts: NavEdgeOptions = EMPTY_OPTS,
  ): NavEdge | null {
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
      if (this.memory!.has(from, to, eagerSignature, this.goalKey, t)) return null;
    }
    let dropPenalty = 0;
    if (this.avoidDrops?.length) {
      const a = stanceCenter(from), b = stanceCenter(to);
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, z: (a.z + b.z) / 2 };
      for (const drop of this.avoidDrops) {
        const dp = resolveDropPos(drop);
        if (!dp || !Number.isFinite(dp.x) || !Number.isFinite(dp.y) || !Number.isFinite(dp.z)) continue;
        const fromIn = withinPickupBox(a, dp), toIn = withinPickupBox(b, dp), midIn = withinPickupBox(mid, dp);
        if ((!fromIn && (toIn || midIn)) || (fromIn && (toIn || midIn) && distance(b, dp) < distance(a, dp) - 1e-6)) {
          dropPenalty = 6000;
          break;
        }
      }
    }
    let surfacePenalty = 0;
    if (this.preferOpenSky && (to.medium ?? 'ground') === 'ground' && typeof t.columnTopSolidY === 'function') {
      const toTop = t.columnTopSolidY(Math.floor(to.x), Math.floor(to.z));
      const toRoofed = Number.isFinite(toTop) && toTop < this._worldTopLimit && to.y < toTop;
      if (toRoofed) {
        surfacePenalty += 700;
        const fromTop = t.columnTopSolidY(Math.floor(from.x), Math.floor(from.z));
        const fromRoofed = Number.isFinite(fromTop) && fromTop < this._worldTopLimit && from.y < fromTop;
        if (!fromRoofed) surfacePenalty += 600;
      }
    }
    let waterDepthPenalty = 0;
    if (to.medium === 'water' && motion !== 'swim_up') {
      const tx = Math.floor(to.x), ty = Math.floor(to.y), tz = Math.floor(to.z);
      const hasAtXYZ = typeof t.atXYZ === 'function';
      const readBlock = (x: number, y: number, z: number) => (hasAtXYZ ? t.atXYZ!(x, y, z) : t.at({ x, y, z }));
      const aboveTo = readBlock(tx, ty + 1, tz);
      const eyeBreathable = typeof t.breathable === 'function'
        ? t.breathable({ x: tx + 0.5, y: to.y + 1.62, z: tz + 0.5 })
        : !aboveTo.isWaterVolume;
      const submerged = Boolean(aboveTo.isWaterVolume || !eyeBreathable);
      if (motion === 'swim_down') {
        waterDepthPenalty = submerged ? 720 : 480;
      } else if (submerged) {
        let depth = 0;
        for (let dy = 1; dy <= 4; dy++) {
          if (readBlock(tx, ty + dy, tz).isWaterVolume) depth++;
          else break;
        }
        waterDepthPenalty = 420 + depth * 120;
      }
    }
    let recentVisitPenalty = 0;
    if (this.recentVisits?.size) {
      const vk = `${Math.floor(to.x)},${Math.floor(to.y)},${Math.floor(to.z)}`;
      const visits = this.recentVisits.get(vk) ?? 0;
      if (visits > 0) {
        const targetPt = this.goal?.point;
        const atGoal = Boolean(targetPt && distance(to, targetPt) <= 1.5);
        if (!atGoal) recentVisitPenalty = Math.min(4, visits) * 350;
      }
    }
    const cost = Math.max(distance(from, to) / FASTEST_BLOCKS_PER_MS, ms) + (occupied ? 5760 : 0) + dropPenalty + surfacePenalty + waterDepthPenalty + recentVisitPenalty;
    let changes: TrackedChangesMap | null | undefined = from.changes;
    if (updates?.size) {
      changes = PersistentEditMap.extend(changes, updates);
    }
    const expected = dig.length ? new Map(dig.map((p) => [key(p), t.at(p)])) : EMPTY_MAP;
    const scaffoldRemaining = (place.length && stackSlot !== undefined
      ? spend(from.scaffoldRemaining, stackSlot, place.length)
      : from.scaffoldRemaining) ?? from.scaffoldRemaining;
    const affectedCells = dig.length || place.length || use.length ? [...dig, ...place, ...use] : NO_AFFECTED_CELLS;
    const boxesInit = boxes !== undefined ? boxes : (lazyBoxes ? null : EMPTY_BOXES);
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

  *neighbors(label: RouteStateLike): Generator<NavEdgeInstance | null> {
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
    const blockedCands: GroundCandidate[] = [];
    let naturalYielded = 0;
    for (const edge of this.terrainEdges(from, t, water, blockedCands)) {
      if (edge) naturalYielded++;
      yield edge;
    }
    const sources: Array<Generator<NavEdgeInstance | null>> = [];
    if (blockedCands.length) {
      const singleTarget = !this.goal?.targets || this.goal.targets.length <= 1;
      const target = singleTarget ? (this.goal?.point ?? this.goal?.targets?.[0] ?? null) : null;
      const tdx = target ? target.x - fx : 0;
      const tdz = target ? target.z - fz : 0;
      const tDist = target ? Math.hypot(tdx, tdz) : 0;
      // Only in open terrain (6+ natural exits, never an enclosed 3x3 room wall) far from a single target,
      // skip digging strictly backwards away from target.
      const filteredCands = naturalYielded >= 6 && tDist > 8
        ? blockedCands.filter((c) => tdx * (c.to.x - fx) + tdz * (c.to.z - fz) >= -0.5 * tDist)
        : blockedCands;
      if (filteredCands.length) sources.push(this.cutEdges(from, filteredCands));
    }
    if (this.goal?.wantLowerFor?.(from, t)) yield this.lowerShaft(from, t);
    if (from.medium === 'water' && from.remainingBlocks > 0) sources.push(this.shoreEdges(from));
    if (this.spec.mode === 'wilderness' && from.remainingBlocks > 0) {
      const hasConfirmedBase = Boolean(this.confirmedBase && stanceKey(from) === stanceKey(this.confirmedBase.from));
      const target = this.goal?.point ?? this.goal?.targets?.[0] ?? null;
      const nearTarget = target ? Math.hypot(target.x - from.x, target.y - from.y, target.z - from.z) <= 4 : false;
      const gateBridgeDir = Boolean(target && naturalYielded > 1 && !hasConfirmedBase && !nearTarget);
      const hasBridgeGap = this.spec.allowBridge !== false && from.medium === 'ground' &&
        directions.some(([dx, dz]) => {
          if (gateBridgeDir && target && (target.x - from.x) * dx + (target.z - from.z) * dz < 0) return false;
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
