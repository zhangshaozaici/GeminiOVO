import {
  isAirBlockName,
  isFluidBlockName,
  isReplaceableBlockName,
  type BlueprintCell,
  type CompiledBlueprint,
} from '../contracts/index.js';
import type { Point3 } from './types.js';

export interface ObservedBlueprintCell {
  state: 'known' | 'unloaded' | 'uncertain' | 'out_of_range';
  block?: string;
  properties?: Record<string, unknown>;
}

export interface BlueprintHardConflict {
  pos: Point3;
  actual: string;
  expected: string;
  protected: boolean;
}

export type BlueprintPhaseName =
  | 'done'
  | 'scaffold_place'
  | 'build'
  | 'scaffold_clear'
  | 'need_approach'
  | 'missing_material';

const PROTECTED_EXACT_BLOCKS = new Set([
  'chest',
  'trapped_chest',
  'barrel',
  'ender_chest',
  'shulker_box',
  'crafting_table',
  'furnace',
  'blast_furnace',
  'smoker',
  'brewing_stand',
  'enchanting_table',
  'anvil',
  'chipped_anvil',
  'damaged_anvil',
  'grindstone',
  'smithing_table',
  'stonecutter',
  'cartography_table',
  'loom',
  'lectern',
  'composter',
  'beehive',
  'bee_nest',
  'spawner',
  'beacon',
]);

function keyOf(p: Point3): string {
  return `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
}

function isProtectedBlueprintBlock(blockName: string | null | undefined): boolean {
  if (!blockName) return false;
  const clean = blockName.replace(/^minecraft:/, '');
  return (
    PROTECTED_EXACT_BLOCKS.has(clean) ||
    clean.endsWith('_shulker_box') ||
    clean.endsWith('_bed')
  );
}

export interface SelectBlueprintPhaseInput {
  spec: CompiledBlueprint;
  activeScaffolds: ReadonlyArray<{ pos: Point3; block: string }>;
  obs: ReadonlyMap<string, ObservedBlueprintCell>;
  unfinished: readonly BlueprintCell[];
  outOfRangeBlocks: number;
  materialsRemaining: Readonly<Record<string, number>>;
  lookupOwned: (item: string) => number;
  allowScaffold: boolean;
  replaceMismatched: boolean;
  hasBody: boolean;
}

export interface SelectBlueprintPhaseResult {
  phase: BlueprintPhaseName;
  foundationGated: boolean;
  hardConflictCount: number;
  hardConflicts: BlueprintHardConflict[];
  candidatePool: BlueprintCell[];
  currentMaxStandY: number;
  reachableBuildY: number;
  minUnfinishedY: number;
}

/**
 * Single source of truth for blueprint phase selection shared by `inspect` and `planNextSlice`.
 * Enforces strict foundation-before-walls gating and protects containers/workstations from replaceMismatched.
 */
export function selectNextBlueprintPhase(input: SelectBlueprintPhaseInput): SelectBlueprintPhaseResult {
  const {
    spec,
    activeScaffolds,
    obs,
    unfinished,
    outOfRangeBlocks,
    materialsRemaining,
    lookupOwned,
    allowScaffold,
    replaceMismatched,
    hasBody,
  } = input;

  const scaffoldKeys = new Set(activeScaffolds.map((s) => keyOf(s.pos)));
  const currentMaxStandY = activeScaffolds.reduce((hi, s) => Math.max(hi, s.pos.y + 1), spec.origin.y + 1);
  const reachableBuildY = Math.max(spec.origin.y + 3, currentMaxStandY + 2);

  const hardConflicts: BlueprintHardConflict[] = [];
  let hardConflictCount = 0;
  const foundationY = spec.origin.y;
  const foundationCells: BlueprintCell[] = [];
  let foundationHardConflicts = 0;

  for (const c of unfinished) {
    const k = keyOf(c.pos);
    const live = obs.get(k);
    const isHard = Boolean(
      live?.state === 'known' &&
      live.block &&
      !scaffoldKeys.has(k) &&
      !isAirBlockName(live.block) &&
      !isReplaceableBlockName(live.block) &&
      !isFluidBlockName(live.block),
    );
    if (isHard && live?.block) {
      hardConflictCount++;
      if (c.pos.y === foundationY) foundationHardConflicts++;
      if (hardConflicts.length < 2) {
        hardConflicts.push({
          pos: { ...c.pos },
          actual: live.block,
          expected: c.block,
          protected: isProtectedBlueprintBlock(live.block),
        });
      }
    }
    if (c.pos.y === foundationY) foundationCells.push(c);
  }

  if (unfinished.length === 0) {
    return {
      phase: activeScaffolds.length > 0 ? 'scaffold_clear' : 'done',
      foundationGated: false,
      hardConflictCount: 0,
      hardConflicts: [],
      candidatePool: [],
      currentMaxStandY,
      reachableBuildY,
      minUnfinishedY: foundationY,
    };
  }

  // Strict dependency gate: whenever foundation has hard conflicts or missing materials,
  // never emit Y > foundationY walls/roof over unfinished foundation cells.
  const foundationNeedsStock = hasBody && foundationCells.some((c) => lookupOwned(c.item) <= 0);
  const foundationGated = foundationCells.length > 0 && (foundationHardConflicts > 0 || foundationNeedsStock);
  const rawPool = foundationGated ? foundationCells : [...unfinished];
  const candidatePool = rawPool.filter((c) => {
    const live = obs.get(keyOf(c.pos));
    if (live?.state === 'known' && live.block && isProtectedBlueprintBlock(live.block)) {
      return false;
    }
    if (!replaceMismatched && live?.state === 'known' && live.block &&
        !isAirBlockName(live.block) && !isReplaceableBlockName(live.block) && !isFluidBlockName(live.block) &&
        !scaffoldKeys.has(keyOf(c.pos))) {
      // Keep non-conflicting cells first; if all remaining foundation cells conflict without replaceMismatched, fall back below.
      return false;
    }
    return true;
  });
  const effectivePool = candidatePool.length > 0
    ? candidatePool
    : rawPool.filter((c) => {
        const live = obs.get(keyOf(c.pos));
        return !(live?.state === 'known' && live.block && isProtectedBlueprintBlock(live.block));
      });

  const minUnfinishedY = effectivePool[0]?.pos.y ?? unfinished[0].pos.y;

  if (outOfRangeBlocks === unfinished.length) {
    return {
      phase: 'need_approach',
      foundationGated,
      hardConflictCount,
      hardConflicts,
      candidatePool: effectivePool,
      currentMaxStandY,
      reachableBuildY,
      minUnfinishedY,
    };
  }

  const allItemsMissing = hasBody && Object.keys(materialsRemaining).length > 0 &&
    Object.keys(materialsRemaining).every((item) => lookupOwned(item) === 0);
  if (allItemsMissing) {
    return {
      phase: 'missing_material',
      foundationGated,
      hardConflictCount,
      hardConflicts,
      candidatePool: effectivePool,
      currentMaxStandY,
      reachableBuildY,
      minUnfinishedY,
    };
  }

  const needsHighReach = !foundationGated && allowScaffold && spec.scaffoldPlan.length > 0 && minUnfinishedY > reachableBuildY;
  return {
    phase: needsHighReach ? 'scaffold_place' : 'build',
    foundationGated,
    hardConflictCount,
    hardConflicts,
    candidatePool: effectivePool,
    currentMaxStandY,
    reachableBuildY,
    minUnfinishedY,
  };
}
