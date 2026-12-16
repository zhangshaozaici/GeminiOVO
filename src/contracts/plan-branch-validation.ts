import { LIMITS } from './protocol.js';
import {
  assertEnum,
  assertIntPos,
  assertIntRange,
  assertPlainObject,
  assertPropsMap,
  bad,
  isPlainObject,
  normalizeRegistryName,
  rejectUnknownKeys,
  type Vec3Like,
} from './validators.js';

const PLAN_COMPARE_OPS = Object.freeze(['>=', '>', '<=', '<', '==', '!='] as const);
export type PlanCompareOp = (typeof PLAN_COMPARE_OPS)[number];

export type PlanBranchTerminal = '$done' | '$pause';

const STEP_ID_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/;
const MAX_BRANCH_CASES = 8;
const MAX_LOOP_ITERATIONS = 100;
const MAX_LOOP_TRIPS = 50;
const MIN_LOOP_DURATION_MS = 1000;

export interface PlanRefValue {
  $ref: string;
}

export type PlanCondition =
  | { kind: 'free_slots'; op: PlanCompareOp; value: number }
  | { kind: 'item_count'; item: string | PlanRefValue; op: PlanCompareOp; value: number }
  | { kind: 'confirmed_progress'; item?: string | PlanRefValue; step_id?: string; op: PlanCompareOp; value: number }
  | {
      kind: 'block_state';
      pos: Vec3Like | PlanRefValue;
      block?: string;
      props?: Record<string, string | number | boolean>;
    };

export interface PlanBranchCase {
  when: PlanCondition;
  next: string;
}

export interface PlanBranchSpec {
  when?: PlanCondition;
  on_true?: string;
  on_false?: string;
  cases?: PlanBranchCase[];
  otherwise?: string;
}

export interface PlanLoopLimits {
  max_iterations?: number;
  max_trips?: number;
  max_duration_ms?: number;
}

export interface PlanObjectiveSpec {
  item: string;
  target: number;
  basis: 'collected' | 'carried';
  dropoff_pos?: Vec3Like;
}

export interface PlanControlFlowStep {
  id: string;
  refs?: Iterable<string>;
  after?: ReadonlyArray<string>;
  branch?: PlanBranchSpec;
  next?: string;
}

export interface PlanControlFlowOptions {
  limits?: PlanLoopLimits | null;
  objective?: PlanObjectiveSpec | null;
  validatePrefixEdges?: boolean;
}

function isRefObject(val: unknown): val is PlanRefValue {
  return isPlainObject(val) && Object.hasOwn(val, '$ref');
}

export function normalizePlanTarget(val: unknown, label: string): string {
  if (typeof val !== 'string') bad(`Invalid ${label}: expected step id, "$done", or "$pause".`);
  if (val === '$done' || val === '$pause') return val;
  if (!STEP_ID_RE.test(val)) bad(`Invalid ${label} "${val}".`);
  return val;
}

function normalizePlanCondition(
  raw: unknown,
  canonical: <T>(value: T) => T,
  label = 'branch.when',
): PlanCondition {
  assertPlainObject(raw, label);
  const kind = raw.kind;
  assertEnum(kind, ['free_slots', 'item_count', 'confirmed_progress', 'block_state'] as const, `${label}.kind`);

  if (kind === 'free_slots') {
    rejectUnknownKeys(raw, ['kind', 'op', 'value'], label);
    assertEnum(raw.op, PLAN_COMPARE_OPS, `${label}.op`);
    assertIntRange(raw.value, `${label}.value`, 0, 36);
    return { kind, op: raw.op, value: raw.value };
  }

  if (kind === 'item_count') {
    rejectUnknownKeys(raw, ['kind', 'item', 'op', 'value'], label);
    assertEnum(raw.op, PLAN_COMPARE_OPS, `${label}.op`);
    assertIntRange(raw.value, `${label}.value`, 0, Number.MAX_SAFE_INTEGER);
    const item = isRefObject(raw.item)
      ? canonical(raw.item)
      : normalizeRegistryName(raw.item, `${label}.item`);
    return { kind, item, op: raw.op, value: raw.value };
  }

  if (kind === 'confirmed_progress') {
    rejectUnknownKeys(raw, ['kind', 'item', 'step_id', 'op', 'value'], label);
    assertEnum(raw.op, PLAN_COMPARE_OPS, `${label}.op`);
    assertIntRange(raw.value, `${label}.value`, 0, Number.MAX_SAFE_INTEGER);
    let item: string | PlanRefValue | undefined;
    if (raw.item !== undefined) {
      item = isRefObject(raw.item)
        ? canonical(raw.item)
        : normalizeRegistryName(raw.item, `${label}.item`);
    }
    let step_id: string | undefined;
    if (raw.step_id !== undefined) {
      if (typeof raw.step_id !== 'string' || !STEP_ID_RE.test(raw.step_id)) {
        bad(`Invalid ${label}.step_id.`);
      }
      step_id = raw.step_id;
    }
    return {
      kind,
      ...(item !== undefined ? { item } : {}),
      ...(step_id !== undefined ? { step_id } : {}),
      op: raw.op,
      value: raw.value,
    };
  }

  // kind === 'block_state'
  rejectUnknownKeys(raw, ['kind', 'pos', 'block', 'props'], label);
  const pos = isRefObject(raw.pos) ? canonical(raw.pos) : assertIntPos(raw.pos, `${label}.pos`);
  const block = raw.block !== undefined ? normalizeRegistryName(raw.block, `${label}.block`) : undefined;
  const props = raw.props !== undefined ? assertPropsMap(raw.props, `${label}.props`) : undefined;
  if (block === undefined && props === undefined) {
    bad(`${label} requires at least "block" or "props".`);
  }
  return {
    kind,
    pos,
    ...(block !== undefined ? { block } : {}),
    ...(props !== undefined ? { props } : {}),
  };
}

export function normalizePlanBranch(
  raw: unknown,
  canonical: <T>(value: T) => T,
): PlanBranchSpec {
  assertPlainObject(raw, 'branch');
  const hasWhen = Object.hasOwn(raw, 'when');
  const hasCases = Object.hasOwn(raw, 'cases');
  if (hasWhen === hasCases) {
    bad('branch must specify either "when" or "cases" (not both).');
  }
  if (hasWhen) {
    rejectUnknownKeys(raw, ['when', 'on_true', 'on_false'], 'branch');
    const when = normalizePlanCondition(raw.when, canonical, 'branch.when');
    const on_true = raw.on_true !== undefined ? normalizePlanTarget(raw.on_true, 'branch.on_true') : undefined;
    const on_false = raw.on_false !== undefined ? normalizePlanTarget(raw.on_false, 'branch.on_false') : undefined;
    if (on_true === undefined && on_false === undefined) {
      bad('branch with "when" requires at least "on_true" or "on_false".');
    }
    return {
      when,
      ...(on_true !== undefined ? { on_true } : {}),
      ...(on_false !== undefined ? { on_false } : {}),
    };
  }
  rejectUnknownKeys(raw, ['cases', 'otherwise'], 'branch');
  if (!Array.isArray(raw.cases) || raw.cases.length < 1 || raw.cases.length > MAX_BRANCH_CASES) {
    bad(`branch.cases must contain 1..${MAX_BRANCH_CASES} entries.`);
  }
  const cases: PlanBranchCase[] = raw.cases.map((entry, idx) => {
    const label = `branch.cases[${idx}]`;
    assertPlainObject(entry, label);
    rejectUnknownKeys(entry, ['when', 'next'], label);
    return {
      when: normalizePlanCondition(entry.when, canonical, `${label}.when`),
      next: normalizePlanTarget(entry.next, `${label}.next`),
    };
  });
  const otherwise = raw.otherwise !== undefined ? normalizePlanTarget(raw.otherwise, 'branch.otherwise') : undefined;
  return {
    cases,
    ...(otherwise !== undefined ? { otherwise } : {}),
  };
}

export function normalizePlanLimits(raw: unknown): PlanLoopLimits {
  assertPlainObject(raw, 'limits');
  rejectUnknownKeys(raw, ['max_iterations', 'max_trips', 'max_duration_ms'], 'limits');
  const out: PlanLoopLimits = {};
  if (raw.max_iterations !== undefined) {
    assertIntRange(raw.max_iterations, 'limits.max_iterations', 1, MAX_LOOP_ITERATIONS);
    out.max_iterations = raw.max_iterations;
  }
  if (raw.max_trips !== undefined) {
    assertIntRange(raw.max_trips, 'limits.max_trips', 1, MAX_LOOP_TRIPS);
    out.max_trips = raw.max_trips;
  }
  if (raw.max_duration_ms !== undefined) {
    assertIntRange(raw.max_duration_ms, 'limits.max_duration_ms', MIN_LOOP_DURATION_MS, LIMITS.RUN_SCRIPT_WALL_MS);
    out.max_duration_ms = raw.max_duration_ms;
  }
  if (out.max_iterations === undefined && out.max_trips === undefined && out.max_duration_ms === undefined) {
    bad('limits requires at least one of max_iterations, max_trips, or max_duration_ms.');
  }
  return out;
}

export function normalizePlanObjective(raw: unknown): PlanObjectiveSpec {
  assertPlainObject(raw, 'objective');
  rejectUnknownKeys(raw, ['item', 'target', 'basis', 'dropoff_pos'], 'objective');
  const item = normalizeRegistryName(raw.item, 'objective.item');
  assertIntRange(raw.target, 'objective.target', 1, 100_000);
  const basis = raw.basis === undefined ? 'collected' : raw.basis;
  assertEnum(basis, ['collected', 'carried'] as const, 'objective.basis');
  const dropoff_pos = raw.dropoff_pos !== undefined ? assertIntPos(raw.dropoff_pos, 'objective.dropoff_pos') : undefined;
  return {
    item,
    target: raw.target,
    basis,
    ...(dropoff_pos !== undefined ? { dropoff_pos } : {}),
  };
}

function hasExplicitLoopBound(limits: PlanLoopLimits | null | undefined): boolean {
  return Boolean(
    limits &&
      (limits.max_iterations !== undefined || limits.max_trips !== undefined || limits.max_duration_ms !== undefined),
  );
}

function collectBranchConditions(branch: PlanBranchSpec | undefined): PlanCondition[] {
  if (!branch) return [];
  if (branch.when) return [branch.when];
  return (branch.cases ?? []).map((c) => c.when);
}

function collectBranchTargets(step: PlanControlFlowStep): string[] {
  if (step.branch) {
    const out: string[] = [];
    if (step.branch.on_true !== undefined) out.push(step.branch.on_true);
    if (step.branch.on_false !== undefined) out.push(step.branch.on_false);
    if (step.branch.cases) {
      for (const c of step.branch.cases) out.push(c.next);
    }
    if (step.branch.otherwise !== undefined) out.push(step.branch.otherwise);
    return out;
  }
  if (step.next !== undefined) return [step.next];
  return [];
}

/**
 * Validates branch jump targets, condition step references, and cycle loop-bounds
 * for a full or revised pipeline `[...prefix, ...tail]`.
 */
export function validatePlanControlFlow(
  prefix: ReadonlyArray<PlanControlFlowStep>,
  tail: ReadonlyArray<PlanControlFlowStep>,
  opts: PlanControlFlowOptions = {},
): void {
  const allSteps = [...prefix, ...tail];
  const indexById = new Map<string, number>();
  for (let i = 0; i < allSteps.length; i++) {
    indexById.set(allSteps[i].id, i);
  }
  const startCheckIdx = opts.validatePrefixEdges === false ? prefix.length : 0;

  // 1. Validate jump targets and condition references on every checked step.
  for (let i = startCheckIdx; i < allSteps.length; i++) {
    const step = allSteps[i];
    for (const target of collectBranchTargets(step)) {
      if (target === '$done' || target === '$pause') continue;
      if (!indexById.has(target)) {
        bad(`Step "${step.id}" jumps to unknown target step "${target}".`);
      }
    }
    for (const cond of collectBranchConditions(step.branch)) {
      if (cond.kind === 'confirmed_progress') {
        if (cond.step_id !== undefined && !indexById.has(cond.step_id)) {
          bad(`Step "${step.id}" branch condition references unknown step "${cond.step_id}".`);
        }
        if (cond.step_id === undefined && cond.item === undefined && !opts.objective) {
          bad(`Step "${step.id}" confirmed_progress condition requires "step_id", "item", or pipeline.objective.`);
        }
      }
    }
  }

  // 2. Build directed control-flow edges for checked region and detect cycles.
  const edges = new Map<number, number[]>();
  for (let i = startCheckIdx; i < allSteps.length; i++) {
    const step = allSteps[i];
    const out: number[] = [];
    if (step.branch || step.next !== undefined) {
      for (const target of collectBranchTargets(step)) {
        if (target === '$done' || target === '$pause') continue;
        const idx = indexById.get(target);
        if (idx !== undefined) out.push(idx);
      }
    } else if (i + 1 < allSteps.length) {
      out.push(i + 1);
    }
    edges.set(i, out);
  }

  // 3-color DFS cycle detection (0 = unvisited, 1 = visiting, 2 = done).
  const color = new Map<number, 0 | 1 | 2>();
  let cycleFound = false;
  const dfs = (u: number): void => {
    if (cycleFound) return;
    color.set(u, 1);
    for (const v of edges.get(u) ?? []) {
      if (v < startCheckIdx) {
        // Jumping backward from revised tail into an already-executed prefix step is a backward loop edge.
        cycleFound = true;
        return;
      }
      const c = color.get(v) ?? 0;
      if (c === 1) {
        cycleFound = true;
        return;
      }
      if (c === 0) dfs(v);
    }
    color.set(u, 2);
  };
  for (let i = startCheckIdx; i < allSteps.length; i++) {
    if ((color.get(i) ?? 0) === 0) dfs(i);
  }
  if (cycleFound && !hasExplicitLoopBound(opts.limits)) {
    bad('Pipeline contains a cycle/loop without an explicit loop bound (limits.max_iterations, limits.max_trips, or limits.max_duration_ms).');
  }

  // 3. Reject statically impossible `after` dependencies (where no control-flow path visits dep before step).
  if (opts.validatePrefixEdges !== false && allSteps.length > 0) {
    const canReach = (fromIdx: number, toIdx: number): boolean => {
      if (fromIdx === toIdx) return true;
      const seen = new Set<number>([fromIdx]);
      const queue = [fromIdx];
      while (queue.length > 0) {
        const cur = queue.shift()!;
        for (const nxt of edges.get(cur) ?? []) {
          if (nxt === toIdx) return true;
          if (!seen.has(nxt)) {
            seen.add(nxt);
            queue.push(nxt);
          }
        }
      }
      return false;
    };
    for (let i = startCheckIdx; i < allSteps.length; i++) {
      const step = allSteps[i];
      if (!step.after || step.after.length === 0) continue;
      if (!canReach(0, i)) continue;
      for (const dep of step.after) {
        const depIdx = indexById.get(dep);
        if (depIdx === undefined) continue;
        if (!canReach(0, depIdx) || !canReach(depIdx, i)) {
          bad(`Step "${step.id}" depends on "${dep}", which cannot execute before "${step.id}" on any control-flow path.`);
        }
      }
    }
  }
}
