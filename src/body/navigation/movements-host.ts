import type { MiningCache } from './dig-admission.js';
import type { JumpCorridorResult } from './corridor.js';
import type { StanceGraph } from './stance-graph.js';
import type { BridgeMacro, BridgeStackOption, ProvedBridgeMacro } from './bridging.js';
import type { ParkourMacro } from './parkour.js';
import type { EntityIndex, NaturalWaterLandingResult, NavigationToolBudget, ToolItemLike } from './route-policy.js';
import type {
  Aabb6,
  BlockPolicyLike,
  NavGoalLike,
  NavObstacleHit,
  RouteSpec,
  RouteStateLike,
  StancePos,
  TerrainCellDesc,
  TerrainViewLike,
  TrackedChangesMap,
  Vec3Like,
} from './types.js';

export interface DenialRecord {
  distance: number;
  pos: Vec3Like;
  frontier?: boolean;
  from?: Vec3Like;
}

export interface FootholdWitness {
  pos: Vec3Like;
  support: Vec3Like;
}

export interface GroundCandidate {
  to: StancePos & { ice?: boolean };
  motion: string;
  ms: number;
  boxes?: [Aabb6, Aabb6] | null;
  hits?: Map<string, NavObstacleHit> | null;
  stairJump?: JumpCorridorResult | null;
  waterLanding?: NaturalWaterLandingResult | null;
}

export interface DigPriceSuccess {
  reason?: undefined;
  price: number;
  tools: Map<number | string, number> | null | undefined;
  hand: string | null | undefined;
  item: ToolItemLike | null;
}

export interface DigPriceFailure {
  reason: string;
  price?: undefined;
  tools?: undefined;
  hand?: undefined;
  item?: undefined;
}

export type DigPriceResult = DigPriceSuccess | DigPriceFailure;

export interface DigPriceCacheEntry {
  reason?: string;
  price?: number;
  item?: ToolItemLike | null;
  wear?: number;
  nextHand?: string | null;
}

export interface NavigationMemoryLike {
  miningCache?: MiningCache;
  edges?: Map<string, unknown>;
  has(from: Vec3Like, to: Vec3Like, signature: string, goalKey: string, terrain: TerrainViewLike): boolean;
}

export interface AvoidDropLike {
  pos?: Vec3Like;
  position?: Vec3Like;
  x?: number;
  y?: number;
  z?: number;
}

export interface InitializedMoveState extends RouteStateLike {
  medium?: string;
  remainingBreak: number;
  remainingBlocks: number;
  remainingDoors: number;
  scaffoldRemaining: Map<number | string | null, number>;
  remainingTools: Map<number | string, number> | null | undefined;
  localEditSig: string;
  hand: string | null;
  changes?: TrackedChangesMap | null;
}

export interface NavEdgeOptions {
  dig?: readonly Vec3Like[];
  place?: readonly Vec3Like[];
  use?: readonly Vec3Like[];
  boxes?: readonly Aabb6[] | null;
  lazyBoxes?: boolean;
  primitive?: string;
  outlet?: StancePos | Vec3Like;
  parkour?: ParkourMacro;
  stairJump?: JumpCorridorResult | false | null;
  waterLanding?: NaturalWaterLandingResult | null;
  foothold?: FootholdWitness;
  material?: string;
  updates?: Map<string, TerrainCellDesc>;
  stackSlot?: number | null;
  tools?: Map<number | string, number> | null;
  hand?: string | null;
  digTools?: Map<string, string | undefined>;
  cutWitness?: Vec3Like | boolean | undefined;
}

export interface NavEdgeInstance extends InitializedMoveState {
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
  toBreak: readonly Vec3Like[];
  toPlace: readonly Vec3Like[];
  toUse: readonly Vec3Like[];
  expected: Map<string, TerrainCellDesc>;
  affectedCells: readonly Vec3Like[];
  completionCondition: string;
  boxes: readonly Aabb6[] | null;
  signature: string;
  requiredSupport: { medium: string; landing?: Vec3Like };
}

export interface NavigationMovementsHost {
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
  overlays: WeakMap<Map<string, TerrainCellDesc>, NavigationMovementsHost>;
  miningCache: MiningCache<DigPriceCacheEntry>;
  _airBlock: TerrainCellDesc | null;
  waterEntryPenalty: number;
  recentVisits?: ReadonlyMap<string, number> | null;

  initial(start: RouteStateLike): InitializedMoveState;
  stateFor(label: RouteStateLike): NavigationMovementsHost;
  terrainFor(label: RouteStateLike): TerrainViewLike;
  stackView(from: InitializedMoveState): NavigationMovementsHost;
  forkView(fields?: Partial<NavigationMovementsHost>): NavigationMovementsHost;
  canEditFrom(): boolean;
  denied(reason: string | undefined, pos: Vec3Like, from?: Vec3Like): void;
  allowed(
    action: string,
    pos: Vec3Like,
    empty?: boolean,
    opts?: { allowReplaceable?: boolean; isTargetReplaceable?: boolean },
  ): boolean;
  jumpWitness(t: TerrainViewLike, from: Vec3Like, to: Vec3Like): JumpCorridorResult | null;
  edge(
    from: InitializedMoveState,
    to: StancePos,
    kind: string,
    motion: string,
    ms: number,
    opts?: NavEdgeOptions,
  ): NavEdgeInstance | null;

  groundCandidates(from: InitializedMoveState): Generator<GroundCandidate>;
  dryDrop(t: TerrainViewLike, from: Vec3Like, to: Vec3Like): boolean;
  terrainEdges(
    from: InitializedMoveState,
    t: TerrainViewLike,
    water: boolean,
    blockedOut?: GroundCandidate[] | null,
  ): Generator<NavEdgeInstance | null>;
  parkourEdges(
    from: InitializedMoveState,
    t: TerrainViewLike,
    opts?: { naturalYielded?: number | null },
  ): Generator<NavEdgeInstance | null>;
  stableOutlet(from: InitializedMoveState, to: StancePos, primitive?: string): NavEdgeInstance | null;
  cutEdges(from: InitializedMoveState, blockedCands: readonly GroundCandidate[]): Generator<NavEdgeInstance | null>;
  digPrice(
    t: TerrainViewLike,
    from: InitializedMoveState,
    pos: Vec3Like,
    b: TerrainCellDesc,
    tools: Map<number | string, number> | null | undefined,
    hand: string | null | undefined,
    medium?: { grounded?: boolean; submerged?: boolean },
  ): DigPriceResult;
  clearanceEdit(from: InitializedMoveState, c: GroundCandidate): NavEdgeInstance | null;
  lowerShaft(from: InitializedMoveState, t: TerrainViewLike): NavEdgeInstance | null;
  finishMacro(
    from: StancePos,
    sequence: NavEdgeInstance[],
    fields: Partial<NavEdgeInstance>,
  ): NavEdgeInstance;
  bridgeEdge(from: InitializedMoveState, macro: ProvedBridgeMacro): NavEdgeInstance | null;
  shoreEdges(from: InitializedMoveState): Generator<NavEdgeInstance>;
  construction(
    from: InitializedMoveState,
    canOutlet?: (p: StancePos) => boolean,
    opts?: { bridge?: boolean; pillar?: boolean },
  ): Generator<NavEdgeInstance | null>;
  verticalAscentEdge(label: RouteStateLike): NavEdgeInstance | null;
}
