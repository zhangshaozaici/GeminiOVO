import type { Vec3Like } from '../../contracts/index.js';
import type {
  AttributePropLike,
  BlockDefLike,
  BlockPropertyValue,
  IntVec3,
  ItemEnchant,
  ItemLike,
  McDataLike,
  QueryCoverage,
  ShapeBox,
} from '../world-query/types.js';

export type {
  AttributePropLike,
  BlockDefLike,
  BlockPropertyValue,
  IntVec3,
  ItemEnchant,
  ItemLike,
  McDataLike,
  QueryCoverage,
  ShapeBox,
  Vec3Like,
};

export interface LookEntityLike {
  position: Vec3Like & { offset?: (dx: number, dy: number, dz: number) => Vec3Like };
  yaw: number;
  pitch: number;
  eyeHeight?: number | null;
}

export interface LookAnglesEntityLike {
  position: Vec3Like;
  eyeHeight?: number | null;
}

export type DeathHint = {
  pos: Vec3Like | null | undefined;
  dimension: string | null | undefined;
  at: number | null;
  source: string | null | undefined;
  hintOnly: true;
};

export interface LoadedChunkWorldLike {
  getColumn?: (cx: number, cz: number) => unknown;
}

export interface LoadedChunkBotLike {
  world?: LoadedChunkWorldLike | null;
}

export interface LoadedChunkRadiusCacheEntry {
  world: unknown;
  bcx: number;
  bcz: number;
  seq: number;
  radius: number | null;
}

export interface LoadedChunkCacheState {
  chunkEventSeq?: number;
  loadedChunkRadiusCache?: LoadedChunkRadiusCacheEntry | null;
}

export interface AirResetStateLike {
  ownOxygenLevel?: number | null;
  airSupply?: number | null;
  suppressForeignBreath?: unknown;
  bot?: { oxygenLevel?: number | null } | null;
}

export interface RecipeIngredientEntry {
  id?: number;
  count?: number;
  metadata?: number | null;
}

export interface RecipeLike {
  inShape?: ReadonlyArray<ReadonlyArray<RecipeIngredientEntry | null | undefined> | null | undefined> | null;
  outShape?: ReadonlyArray<ReadonlyArray<RecipeIngredientEntry | null | undefined> | null | undefined> | null;
  ingredients?: ReadonlyArray<RecipeIngredientEntry | null | undefined> | null;
  delta: ReadonlyArray<RecipeIngredientEntry>;
  result: { id?: number; count: number; metadata?: number | null };
}

export interface RecipeRegistryLike {
  items: Readonly<Record<number | string, { id?: number; name?: string } | undefined>>;
  itemsByName: Readonly<Record<string, { id?: number; name?: string } | undefined>>;
}

export type RecipeItemEntry = {
  name: string;
  count: number;
  metadata?: number;
};

export type RecipeInventoryPlan = {
  cost: RecipeItemEntry[];
  item: { name: string; metadata?: number };
  yield: number;
  count: number;
  returns: RecipeItemEntry[];
};

export interface DispatchContextLike {
  guard: () => void;
  _dispatched?: boolean;
  _onDispatched?: () => void;
  markFirstInput?: () => void;
  mutationRecord?: { markInput?: () => void } | null;
}

export interface AbortOpLike {
  _trackMutationOnly?: boolean;
  _mutated?: boolean;
  _dispatched?: boolean;
}

export type PlacementFootprintCell = {
  pos: IntVec3;
  expectedStates: string[];
  expectedProps: Record<string, BlockPropertyValue>;
  allowedStateIds: number[];
};

export type PlacementSpec = {
  kind: string;
  block: string;
  anchor: IntVec3;
  footprint: PlacementFootprintCell[];
  supportFaces: string[];
  clickHeight: number;
  yawHint: number | null;
  pitchHint: number | null;
  isMultiCell: boolean;
  inPlaceMerge?: boolean;
  existingSlabType?: 'bottom' | 'top';
  requireSneakIfAdjacentChest?: boolean;
  expectedItem: string;
  isFullBlock: boolean;
  collisionBoxes: number[][];
  allowSupport: (target: Vec3Like, support: Vec3Like) => boolean;
};

export type ToolTransformSpec = {
  tool: string;
  targetBlock: string;
  expectedBlock: string;
  requiresEmptyAbove: boolean;
  expectedProps?: Record<string, BlockPropertyValue>;
};

export interface PlacementEntryInput {
  pos?: Partial<Vec3Like>;
  x?: number;
  y?: number;
  z?: number;
  block?: string;
  props?: Record<string, unknown>;
}

export interface HomeHintInput {
  x: number;
  y: number;
  z: number;
  dimension?: string | null;
}

export type JourneyHintsResult = {
  lastDeathHint?: unknown;
  homeHint?: {
    pos: { x: number; y: number; z: number };
    dimension: string;
    source: 'profile';
    hintOnly: true;
  };
};

export type TacticalFrictionEntry = {
  cap: string;
  reason: string;
  posKey: string | null;
  at: number;
};

export type TacticalTargetRecord = {
  block: string;
  pos: Vec3Like;
};

export type TacticalObservedTarget = TacticalTargetRecord & {
  dist: number;
  state: 'visible' | 'exposed' | 'indexed';
};

export type TacticalVisibleCreeper = {
  id: number | null | undefined;
  uuid?: string | null;
  spawnKey?: string | null;
  pos: Vec3Like;
  dist: number;
  fusing: true;
  state: 'visible';
};

export type TacticalVisibleBoss = {
  id: number | null | undefined;
  uuid?: string | null;
  spawnKey?: string | null;
  name: string;
  pos: Vec3Like;
  dist: number;
  state: 'visible';
};

export type TacticalFrame = {
  epoch: number;
  dimension: string;
  rev: number;
  sampledAt: number;
  ultrawarm: boolean;
  hasGoldArmor: boolean;
  shieldBreakThreat: boolean;
  pose: {
    x: number;
    y: number;
    z: number;
    yaw: number;
    pitch: number;
    onGround: boolean;
    inWater: boolean;
    submerged: boolean;
  };
  terrain: {
    mode: 'insufficient_coverage' | 'open' | 'enclosed';
    openNeighbors: number;
    headroom: number;
    loadedRatio: number;
  };
  hazards: {
    nearbyLava: boolean;
    nearbyWater: boolean;
    nearFire: boolean;
    feetHazard: string | null;
    fluidAhead: 'lava' | 'water' | null;
  };
  targets: TacticalObservedTarget[];
  threats: {
    count: number;
    nearestDist: number | null;
    nearestName: string | null;
    underAttack: boolean;
    visibleFusingCreeper: TacticalVisibleCreeper | null;
    visibleBoss: TacticalVisibleBoss | null;
  };
  tools: {
    bestPickaxe: string | null;
    bestTier: number;
    remainingUses: number | null;
    lowDurability: boolean;
  };
  capacity: {
    emptySlots: number;
    totalFreeFor: Record<string, number>;
    full: boolean;
  };
  lastDeathHint?: unknown;
  homeHint?: {
    pos: { x: number; y: number; z: number };
    dimension: string;
    source: 'profile';
    hintOnly: true;
  };
  friction: TacticalFrictionEntry[];
  coverage: {
    loadedChunks: number;
    complete: boolean;
  };
};
