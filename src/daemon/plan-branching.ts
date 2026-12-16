import {
  EFFECT_CERTAINTY as FX,
  ERROR_CODES as E,
  isValidPoint,
  type PlanBranchSpec,
  type PlanCompareOp,
  type PlanCondition,
  type PlanRefValue,
} from '../contracts/index.js';
import { observeInventorySnapshot } from './inventory-observation.js';
import {
  computeTripRemainingNeed,
  evaluateTripLoopGuard,
} from './plan-trip-ledger.js';
import {
  asNumber,
  asRecord,
  asString,
  isRecord,
  type DaemonBodyPortLike,
  type JobRecord,
  type PlanBranchDecision,
  type PlanBranchState,
  type PlanFact,
  type PlanRecord,
  type PlanRemainingNeed,
  type PlanStepRecord,
  type Point3,
  type UnknownRecord,
} from './types.js';

const STORAGE_SLOTS_START = 9;
const STORAGE_SLOTS_END = 44;
const MAX_BLOCK_OBSERVE_DISTANCE = 48;
const MAX_DECISION_HISTORY = 24;
const MAX_TOTAL_BRANCH_TRANSITIONS = 256;

export interface PlanBranchEvalContext {
  body: DaemonBodyPortLike;
  currentEpoch: number;
  chargeRead: () => void;
  observeFact: (expect: UnknownRecord) => PlanFact | null;
}

export type PlanBranchTransition =
  | { kind: 'route'; targetIndex: number; targetId: string; decision: PlanBranchDecision }
  | { kind: 'done'; decision: PlanBranchDecision }
  | {
      kind: 'pause';
      reason: string;
      requiresRevision: boolean;
      decision: PlanBranchDecision;
      remainingNeed: PlanRemainingNeed | null;
    };

interface ConditionEvalResult {
  outcome: 'matched' | 'not_matched' | 'unknown';
  reason: string;
  observed?: UnknownRecord;
  detail?: UnknownRecord;
}

function compareNumeric(actual: number, op: PlanCompareOp, expected: number): boolean {
  switch (op) {
    case '>=': return actual >= expected;
    case '>': return actual > expected;
    case '<=': return actual <= expected;
    case '<': return actual < expected;
    case '==': return actual === expected;
    case '!=': return actual !== expected;
  }
}

function isRefValue(val: unknown): val is PlanRefValue {
  return isRecord(val) && typeof val.$ref === 'string';
}

function resolveRef(
  plan: PlanRecord,
  refVal: PlanRefValue,
  expectedKey: 'anchor' | 'item',
  observeFact: (expect: UnknownRecord) => PlanFact | null,
): { ok: true; value: unknown } | { ok: false; reason: string; detail: UnknownRecord } {
  const match = refVal.$ref.match(/^([a-zA-Z][a-zA-Z0-9_-]{0,31})\.(anchor|item)$/);
  if (!match || match[2] !== expectedKey) {
    return { ok: false, reason: 'stale_reference', detail: { ref: refVal.$ref } };
  }
  const refStepId = match[1];
  const fact = plan.outputs.get(refStepId)?.fact;
  if (!fact || fact.key !== expectedKey) {
    return { ok: false, reason: 'stale_reference', detail: { ref: refVal.$ref } };
  }
  if (!observeFact(fact.expect)) {
    return { ok: false, reason: 'stale_reference', detail: { ref: refVal.$ref } };
  }
  return { ok: true, value: fact.value };
}

function readFreshInventory(
  body: DaemonBodyPortLike,
  currentEpoch: number,
) {
  return observeInventorySnapshot(body, currentEpoch);
}

function readDistanceToPos(body: DaemonBodyPortLike, pos: Point3): number | null {
  try {
    const snap = body.snapshot?.();
    const p = snap?.pos ?? snap?.position;
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) return null;
    return Math.hypot(pos.x - p.x, pos.y - p.y, pos.z - p.z);
  } catch {
    // Snapshot read may fail when body is transitioning; treat distance as unavailable.
    return null;
  }
}

function evaluateCondition(
  plan: PlanRecord,
  cond: PlanCondition,
  ctx: PlanBranchEvalContext,
): ConditionEvalResult {
  const { body, currentEpoch, chargeRead, observeFact } = ctx;

  if (cond.kind === 'free_slots') {
    chargeRead();
    const obs = readFreshInventory(body, currentEpoch);
    if (!obs.ok) {
      return { outcome: 'unknown', reason: obs.reason ?? 'inventory_stale', detail: { kind: cond.kind, inv_epoch: obs.epoch, current_epoch: currentEpoch } };
    }
    if (obs.freeSlots === null) {
      return { outcome: 'unknown', reason: 'inventory_unavailable', detail: { kind: cond.kind } };
    }
    const matched = compareNumeric(obs.freeSlots, cond.op, cond.value);
    return {
      outcome: matched ? 'matched' : 'not_matched',
      reason: matched ? 'condition_matched' : 'condition_not_matched',
      observed: { free_slots: obs.freeSlots },
    };
  }

  if (cond.kind === 'item_count') {
    let itemName: string;
    if (isRefValue(cond.item)) {
      const resolved = resolveRef(plan, cond.item, 'item', observeFact);
      if (!resolved.ok || typeof resolved.value !== 'string') {
        return {
          outcome: 'unknown',
          reason: resolved.ok ? 'stale_reference' : resolved.reason,
          detail: { kind: cond.kind, ...(resolved.ok ? {} : resolved.detail) },
        };
      }
      itemName = resolved.value;
    } else {
      itemName = cond.item;
    }
    chargeRead();
    const obs = readFreshInventory(body, currentEpoch);
    if (!obs.ok) {
      return { outcome: 'unknown', reason: obs.reason ?? 'inventory_stale', detail: { kind: cond.kind, item: itemName, inv_epoch: obs.epoch, current_epoch: currentEpoch } };
    }
    const cmp = obs.compareCount(itemName, cond.op, cond.value);
    if (cmp === 'unknown') {
      return { outcome: 'unknown', reason: obs.hasUnknownSlots ? 'inventory_unknown_slot' : 'inventory_unavailable', detail: { kind: cond.kind, item: itemName } };
    }
    const count = obs.exactCount(itemName) ?? obs.minCount(itemName);
    return {
      outcome: cmp,
      reason: cmp === 'matched' ? 'condition_matched' : 'condition_not_matched',
      observed: { item: itemName, count },
    };
  }

  if (cond.kind === 'confirmed_progress') {
    if (plan.effects === FX.UNKNOWN || plan.tripLedger?.pendingReconcile) {
      return { outcome: 'unknown', reason: 'unconfirmed_write_fence', detail: { kind: cond.kind } };
    }
    let itemName: string | undefined;
    if (cond.item !== undefined) {
      if (isRefValue(cond.item)) {
        const resolved = resolveRef(plan, cond.item, 'item', observeFact);
        if (!resolved.ok || typeof resolved.value !== 'string') {
          return {
            outcome: 'unknown',
            reason: resolved.ok ? 'stale_reference' : resolved.reason,
            detail: { kind: cond.kind, ...(resolved.ok ? {} : resolved.detail) },
          };
        }
        itemName = resolved.value;
      } else {
        itemName = cond.item;
      }
    } else if (plan.objective) {
      itemName = plan.objective.item;
    }

    if (cond.step_id !== undefined) {
      const out = plan.outputs.get(cond.step_id);
      if (!out || out.effects === FX.UNKNOWN) {
        return { outcome: 'unknown', reason: 'missing_confirmed_progress', detail: { kind: cond.kind, step_id: cond.step_id } };
      }
      let progress: number | null = null;
      if (typeof out.confirmed === 'number' && Number.isFinite(out.confirmed)) {
        progress = out.confirmed;
      } else if (isRecord(out.confirmed) && itemName) {
        const itemVal = out.confirmed[itemName];
        if (typeof itemVal === 'number' && Number.isFinite(itemVal)) progress = itemVal;
      }
      if (progress === null) {
        return { outcome: 'unknown', reason: 'missing_confirmed_progress', detail: { kind: cond.kind, step_id: cond.step_id } };
      }
      const matched = compareNumeric(progress, cond.op, cond.value);
      return {
        outcome: matched ? 'matched' : 'not_matched',
        reason: matched ? 'condition_matched' : 'condition_not_matched',
        observed: { step_id: cond.step_id, confirmed: progress },
      };
    }

    if (!itemName) {
      return { outcome: 'unknown', reason: 'missing_confirmed_progress', detail: { kind: cond.kind } };
    }
    if (plan.objective && plan.objective.item === itemName && plan.objective.basis === 'carried') {
      chargeRead();
      const obs = readFreshInventory(body, currentEpoch);
      if (!obs.ok) {
        return { outcome: 'unknown', reason: obs.reason ?? 'inventory_stale', detail: { kind: cond.kind, item: itemName, inv_epoch: obs.epoch, current_epoch: currentEpoch } };
      }
      const cmp = obs.compareCount(itemName, cond.op, cond.value);
      if (cmp === 'unknown') {
        return { outcome: 'unknown', reason: obs.hasUnknownSlots ? 'inventory_unknown_slot' : 'inventory_unavailable', detail: { kind: cond.kind, item: itemName } };
      }
      const carried = obs.exactCount(itemName) ?? obs.minCount(itemName);
      return {
        outcome: cmp,
        reason: cmp === 'matched' ? 'condition_matched' : 'condition_not_matched',
        observed: { item: itemName, confirmed: carried, basis: 'carried' },
      };
    }
    const state = plan.branchState;
    const ledgerProgress =
      plan.tripLedger && plan.tripLedger.item === itemName ? plan.tripLedger.collectedConfirmed : undefined;
    const byItem = state?.confirmedByItem[itemName];
    const progress =
      ledgerProgress !== undefined
        ? ledgerProgress
        : byItem !== undefined
          ? byItem
          : plan.objective?.item === itemName
            ? (state?.confirmedCollected ?? 0)
            : null;
    if (progress === null) {
      return { outcome: 'unknown', reason: 'missing_confirmed_progress', detail: { kind: cond.kind, item: itemName } };
    }
    const matched = compareNumeric(progress, cond.op, cond.value);
    return {
      outcome: matched ? 'matched' : 'not_matched',
      reason: matched ? 'condition_matched' : 'condition_not_matched',
      observed: { item: itemName, confirmed: progress, basis: 'collected' },
    };
  }

  // cond.kind === 'block_state'
  let targetPos: Point3;
  if (isRefValue(cond.pos)) {
    const resolved = resolveRef(plan, cond.pos, 'anchor', observeFact);
    if (!resolved.ok || !isValidPoint(resolved.value)) {
      return {
        outcome: 'unknown',
        reason: resolved.ok ? 'stale_reference' : resolved.reason,
        detail: { kind: cond.kind, ...(resolved.ok ? {} : resolved.detail) },
      };
    }
    targetPos = { x: resolved.value.x, y: resolved.value.y, z: resolved.value.z };
  } else {
    targetPos = cond.pos;
  }

  chargeRead();
  const dist = readDistanceToPos(body, targetPos);
  if (dist !== null && dist > MAX_BLOCK_OBSERVE_DISTANCE) {
    return {
      outcome: 'unknown',
      reason: 'target_not_visible',
      detail: { kind: cond.kind, pos: targetPos, distance: Number(dist.toFixed(1)) },
    };
  }

  let cell: { state?: string; block?: string | null; properties?: UnknownRecord } | null = null;
  if (cond.props && typeof body.observeBlocks === 'function') {
    try {
      cell = body.observeBlocks({ positions: [targetPos], includeProps: true })?.blocks?.[0] ?? null;
    } catch (err: unknown) {
      const code = asString(asRecord(err)?.code);
      if (code === E.BAD_ARGUMENT) {
        return { outcome: 'unknown', reason: 'target_not_visible', detail: { kind: cond.kind, pos: targetPos } };
      }
      throw err;
    }
  } else {
    cell = body.worldSnapshot?.()?.readCell(targetPos) ?? null;
  }

  if (!cell || cell.state === 'unloaded' || cell.block == null) {
    return { outcome: 'unknown', reason: 'block_unloaded', detail: { kind: cond.kind, pos: targetPos } };
  }
  if (cell.state !== 'known') {
    return {
      outcome: 'unknown',
      reason: 'block_uncertain',
      detail: { kind: cond.kind, pos: targetPos, state: cell.state },
    };
  }
  if (cond.props && !isRecord(cell.properties)) {
    return { outcome: 'unknown', reason: 'block_props_unavailable', detail: { kind: cond.kind, pos: targetPos } };
  }

  const blockMatches = cond.block === undefined || cell.block === cond.block;
  const propsMatches =
    !cond.props || Object.entries(cond.props).every(([k, v]) => cell?.properties?.[k] === v);
  const matched = blockMatches && propsMatches;
  return {
    outcome: matched ? 'matched' : 'not_matched',
    reason: matched ? 'condition_matched' : 'condition_not_matched',
    observed: {
      pos: targetPos,
      block: cell.block,
      ...(cond.props ? { properties: cell.properties } : {}),
    },
  };
}

function recordDecision(plan: PlanRecord, decision: PlanBranchDecision): void {
  const state = ensureBranchState(plan);
  if (decision.outcome !== 'jump' || state.lastDecision === null) {
    state.lastDecision = decision;
  }
  state.history.push(decision);
  if (state.history.length > MAX_DECISION_HISTORY) {
    state.history.splice(0, state.history.length - MAX_DECISION_HISTORY);
  }
}

export function hasConditionalPlanConfig(plan: PlanRecord): boolean {
  return Boolean(
    plan.limits ||
      plan.objective ||
      plan.branchState ||
      plan.steps.some((s) => s.mode === 'branch' || s.branch !== undefined || s.next !== undefined),
  );
}

export function ensureBranchState(plan: PlanRecord): PlanBranchState {
  if (!plan.branchState) {
    plan.branchState = {
      transitions: 0,
      loopIterations: 0,
      startedMono: performance.now(),
      lastDecision: null,
      history: [],
      stepCounts: {},
      confirmedCollected: 0,
      confirmedByItem: {},
      pendingBranchStepId: null,
      invalidatedBeforeRev: 0,
    };
  }
  return plan.branchState;
}

export function computeRemainingNeed(
  plan: PlanRecord,
  body: DaemonBodyPortLike,
  currentEpoch: number,
  effectiveEffects?: string,
): PlanRemainingNeed | null {
  return computeTripRemainingNeed(plan, body, currentEpoch, effectiveEffects);
}

export function recordBranchStepOutcome(
  plan: PlanRecord,
  stepId: string,
  confirmed: unknown,
  effects: string | undefined,
): void {
  if (!hasConditionalPlanConfig(plan)) return;
  const state = ensureBranchState(plan);
  state.stepCounts[stepId] = (state.stepCounts[stepId] ?? 0) + 1;
  if (effects === FX.UNKNOWN) return;
  const objItem = plan.objective?.item;
  if (typeof confirmed === 'number' && Number.isFinite(confirmed) && confirmed > 0) {
    if (objItem) {
      state.confirmedCollected += confirmed;
      state.confirmedByItem[objItem] = (state.confirmedByItem[objItem] ?? 0) + confirmed;
    }
    return;
  }
  if (isRecord(confirmed)) {
    for (const [item, val] of Object.entries(confirmed)) {
      const n = asNumber(val);
      if (n !== undefined && n > 0) {
        state.confirmedByItem[item] = (state.confirmedByItem[item] ?? 0) + n;
        if (objItem === item) state.confirmedCollected += n;
      }
    }
  }
}

export function invalidatePlanBranches(plan: PlanRecord): void {
  if (!plan.branchState) return;
  plan.branchState.pendingBranchStepId = null;
  plan.branchState.invalidatedBeforeRev = plan.rev;
}

function resolveTarget(
  plan: PlanRecord,
  step: PlanStepRecord,
  stepIndex: number,
  target: string,
  outcome: PlanBranchDecision['outcome'],
  reason: string,
  ctx: PlanBranchEvalContext,
  observed?: UnknownRecord,
  detail?: UnknownRecord,
): PlanBranchTransition {
  const now = Date.now();
  const state = ensureBranchState(plan);
  const remainingNeed = computeRemainingNeed(plan, ctx.body, ctx.currentEpoch);

  if (target === '$done') {
    const decision: PlanBranchDecision = {
      step_id: step.id,
      outcome,
      next_step: '$done',
      reason,
      ...(observed ? { observed } : {}),
      ...(detail ? { detail } : {}),
      at: now,
    };
    recordDecision(plan, decision);
    return { kind: 'done', decision };
  }

  if (target === '$pause') {
    const decision: PlanBranchDecision = {
      step_id: step.id,
      outcome,
      next_step: '$pause',
      reason: 'branch_pause',
      ...(observed ? { observed } : {}),
      ...(detail ? { detail } : {}),
      at: now,
    };
    recordDecision(plan, decision);
    return { kind: 'pause', reason: 'branch_pause', requiresRevision: false, decision, remainingNeed };
  }

  const targetIndex = plan.steps.findIndex((s) => s.id === target);
  if (targetIndex < 0) {
    const decision: PlanBranchDecision = {
      step_id: step.id,
      outcome: 'unknown',
      next_step: null,
      reason: 'missing_branch_target',
      detail: { target },
      at: now,
    };
    recordDecision(plan, decision);
    return { kind: 'pause', reason: 'missing_branch_target', requiresRevision: true, decision, remainingNeed };
  }

  const guard = evaluateTripLoopGuard(plan, stepIndex, targetIndex, ctx.body, ctx.currentEpoch);
  if (guard.kind === 'done') {
    const decision: PlanBranchDecision = {
      step_id: step.id,
      outcome: 'matched',
      next_step: '$done',
      reason: guard.reason,
      ...(guard.detail ? { detail: guard.detail } : {}),
      at: now,
    };
    recordDecision(plan, decision);
    return { kind: 'done', decision };
  }
  if (guard.kind === 'pause') {
    const decision: PlanBranchDecision = {
      step_id: step.id,
      outcome: 'limit_reached',
      next_step: null,
      reason: guard.reason,
      detail: { target, ...(guard.detail ?? {}) },
      at: now,
    };
    recordDecision(plan, decision);
    return {
      kind: 'pause',
      reason: guard.reason,
      requiresRevision: guard.requiresRevision,
      decision,
      remainingNeed: computeRemainingNeed(plan, ctx.body, ctx.currentEpoch),
    };
  }

  const isLoopEdge = targetIndex <= stepIndex;
  if (isLoopEdge) {
    if (!plan.tripLedger && plan.limits?.max_trips !== undefined && state.loopIterations + 1 >= plan.limits.max_trips) {
      const decision: PlanBranchDecision = {
        step_id: step.id,
        outcome: 'limit_reached',
        next_step: null,
        reason: 'trip_limit_reached',
        detail: { target, trips: state.loopIterations + 1, limit: plan.limits.max_trips },
        at: now,
      };
      recordDecision(plan, decision);
      return { kind: 'pause', reason: 'trip_limit_reached', requiresRevision: false, decision, remainingNeed };
    }
    state.loopIterations++;
  }

  if (state.transitions >= MAX_TOTAL_BRANCH_TRANSITIONS) {
    const decision: PlanBranchDecision = {
      step_id: step.id,
      outcome: 'limit_reached',
      next_step: null,
      reason: 'branch_transition_limit_reached',
      detail: { target, transitions: state.transitions },
      at: now,
    };
    recordDecision(plan, decision);
    return { kind: 'pause', reason: 'branch_transition_limit_reached', requiresRevision: true, decision, remainingNeed };
  }

  state.transitions++;
  const decision: PlanBranchDecision = {
    step_id: step.id,
    outcome,
    next_step: target,
    reason,
    ...(observed ? { observed } : {}),
    ...(detail ? { detail } : {}),
    at: now,
  };
  recordDecision(plan, decision);
  return { kind: 'route', targetIndex, targetId: target, decision };
}

function evaluateBranchSpec(
  plan: PlanRecord,
  step: PlanStepRecord,
  stepIndex: number,
  branch: PlanBranchSpec,
  ctx: PlanBranchEvalContext,
): PlanBranchTransition {
  const now = Date.now();
  const remainingNeed = computeRemainingNeed(plan, ctx.body, ctx.currentEpoch);

  if (branch.when) {
    const evalRes = evaluateCondition(plan, branch.when, ctx);
    if (evalRes.outcome === 'unknown') {
      const decision: PlanBranchDecision = {
        step_id: step.id,
        outcome: 'unknown',
        next_step: null,
        reason: evalRes.reason,
        ...(evalRes.observed ? { observed: evalRes.observed } : {}),
        ...(evalRes.detail ? { detail: evalRes.detail } : {}),
        at: now,
      };
      recordDecision(plan, decision);
      return { kind: 'pause', reason: evalRes.reason, requiresRevision: false, decision, remainingNeed };
    }
    const target = evalRes.outcome === 'matched' ? branch.on_true : branch.on_false;
    if (target === undefined) {
      const decision: PlanBranchDecision = {
        step_id: step.id,
        outcome: evalRes.outcome,
        next_step: null,
        reason: 'missing_branch',
        ...(evalRes.observed ? { observed: evalRes.observed } : {}),
        at: now,
      };
      recordDecision(plan, decision);
      return { kind: 'pause', reason: 'missing_branch', requiresRevision: true, decision, remainingNeed };
    }
    return resolveTarget(plan, step, stepIndex, target, evalRes.outcome, evalRes.reason, ctx, evalRes.observed, evalRes.detail);
  }

  // Ordered cases
  const cases = branch.cases ?? [];
  let lastObserved: UnknownRecord | undefined;
  for (let i = 0; i < cases.length; i++) {
    const entry = cases[i];
    const evalRes = evaluateCondition(plan, entry.when, ctx);
    if (evalRes.outcome === 'unknown') {
      const decision: PlanBranchDecision = {
        step_id: step.id,
        outcome: 'unknown',
        next_step: null,
        reason: evalRes.reason,
        ...(evalRes.observed ? { observed: evalRes.observed } : {}),
        detail: { case_index: i, ...(evalRes.detail ?? {}) },
        at: now,
      };
      recordDecision(plan, decision);
      return { kind: 'pause', reason: evalRes.reason, requiresRevision: false, decision, remainingNeed };
    }
    lastObserved = evalRes.observed;
    if (evalRes.outcome === 'matched') {
      return resolveTarget(
        plan,
        step,
        stepIndex,
        entry.next,
        'matched',
        evalRes.reason,
        ctx,
        evalRes.observed,
        { case_index: i },
      );
    }
  }

  if (branch.otherwise !== undefined) {
    return resolveTarget(plan, step, stepIndex, branch.otherwise, 'not_matched', 'branch_otherwise', ctx, lastObserved);
  }
  const decision: PlanBranchDecision = {
    step_id: step.id,
    outcome: 'not_matched',
    next_step: null,
    reason: 'missing_branch',
    ...(lastObserved ? { observed: lastObserved } : {}),
    at: now,
  };
  recordDecision(plan, decision);
  return { kind: 'pause', reason: 'missing_branch', requiresRevision: true, decision, remainingNeed };
}

export function recordStepCompletedInPass(plan: PlanRecord, stepId: string): void {
  if (!plan.completedInPass) plan.completedInPass = new Set<string>();
  plan.completedInPass.add(stepId);
}

function resetPassStepsFrom(plan: PlanRecord, targetIndex: number): void {
  const start = Math.max(0, targetIndex);
  const st = plan.interleaveState;
  for (let i = start; i < plan.steps.length; i++) {
    const id = plan.steps[i].id;
    plan.completedInPass?.delete(id);
    if (st) {
      delete st.settledSteps[id];
      delete st.partialSteps[id];
      delete st.attemptedWatchByStep[id];
    }
  }
}

export function clearPassStepIds(plan: PlanRecord, stepIds: ReadonlySet<string>): void {
  if (!plan.completedInPass) return;
  for (const id of stepIds) plan.completedInPass.delete(id);
}

export function getSatisfiedStepIds(plan: PlanRecord): Set<string> {
  if (!plan.completedInPass) {
    return new Set(plan.outputs.keys());
  }
  const out = new Set<string>();
  for (const id of plan.completedInPass) {
    if (plan.outputs.has(id)) out.add(id);
  }
  return out;
}

export function checkPlanStepDependencies(
  plan: PlanRecord,
  step: PlanStepRecord,
): { ok: true } | { ok: false; missingAfter: string[]; missingRefs: string[] } {
  const satisfied = getSatisfiedStepIds(plan);
  const missingAfter: string[] = [];
  const missingRefs: string[] = [];
  for (const dep of step.after ?? []) {
    if (!satisfied.has(dep)) missingAfter.push(dep);
  }
  for (const ref of step.refs ?? []) {
    if (!satisfied.has(ref)) missingRefs.push(ref);
  }
  if (missingAfter.length > 0 || missingRefs.length > 0) {
    return { ok: false, missingAfter, missingRefs };
  }
  return { ok: true };
}

/**
 * Conservatively collects forward steps that are guaranteed to belong to the active
 * sequential path from `fromIndex`. Stops immediately upon encountering any undecided
 * branch or jump edge so neither smelt-wait interleaving nor en-route detours can
 * speculatively dispatch steps that belong to an unselected branch.
 */
export function collectSpeculativeForwardSteps(
  plan: PlanRecord,
  fromIndex: number,
): Array<{ index: number; step: PlanStepRecord }> {
  const fromStep = plan.steps[fromIndex];
  if (!fromStep || fromStep.mode === 'branch' || fromStep.branch !== undefined || fromStep.next !== undefined) {
    return [];
  }
  const out: Array<{ index: number; step: PlanStepRecord }> = [];
  for (let k = fromIndex + 1; k < plan.steps.length; k++) {
    const cand = plan.steps[k];
    if (cand.mode === 'branch' || cand.branch !== undefined || cand.next !== undefined) {
      break;
    }
    out.push({ index: k, step: cand });
  }
  return out;
}

export function applyPlanBranchTransition(opts: {
  plan: PlanRecord;
  job: JobRecord;
  step: PlanStepRecord;
  stepIndex: number;
  isPostStep: boolean;
  effects: string;
  hasWriteFence: boolean;
  ctx: PlanBranchEvalContext;
  emitProgress: (stepId: string, decision: PlanBranchDecision) => void;
}): { action: 'continue' | 'break'; effects: string } {
  const { plan, job, step, stepIndex, isPostStep, hasWriteFence, ctx, emitProgress } = opts;
  if (job.stopping || job.yieldRequested || job.planCancelled) {
    return { action: 'break', effects: opts.effects };
  }
  if (hasWriteFence || opts.effects === FX.UNKNOWN) {
    const remainingNeed = computeRemainingNeed(plan, ctx.body, ctx.currentEpoch, FX.UNKNOWN);
    plan.lastRemainingNeed = remainingNeed;
    job.planBlocker = {
      reason: 'unconfirmed_write_fence',
      requires_revision: true,
      ...(remainingNeed ? { completed: remainingNeed.confirmed, trips: remainingNeed.trips, remaining_need: remainingNeed } : {}),
    };
    return { action: 'break', effects: FX.UNKNOWN };
  }
  const transition = resolvePlanTransition(plan, step, stepIndex, ctx);
  if (transition.kind === 'done') {
    plan.next = plan.steps.length;
    emitProgress(step.id, transition.decision);
    return { action: 'break', effects: opts.effects };
  }
  if (transition.kind === 'route') {
    if (transition.targetIndex <= stepIndex) {
      resetPassStepsFrom(plan, transition.targetIndex);
    }
    plan.next = transition.targetIndex;
    emitProgress(step.id, transition.decision);
    return { action: 'continue', effects: opts.effects };
  }
  if (isPostStep) {
    ensureBranchState(plan).pendingBranchStepId = transition.requiresRevision ? null : step.id;
  } else {
    plan.next = stepIndex;
  }
  plan.lastRemainingNeed = transition.remainingNeed;
  job.planBlocker = {
    reason: transition.reason,
    requires_revision: transition.requiresRevision,
    branch_decision: transition.decision,
    ...(transition.remainingNeed
      ? {
          completed: transition.remainingNeed.confirmed,
          trips: transition.remainingNeed.trips,
          remaining_need: transition.remainingNeed,
        }
      : {}),
  };
  return { action: 'break', effects: opts.effects };
}

function resolvePlanTransition(
  plan: PlanRecord,
  step: PlanStepRecord,
  stepIndex: number,
  ctx: PlanBranchEvalContext,
): PlanBranchTransition {
  if (step.branch) {
    return evaluateBranchSpec(plan, step, stepIndex, step.branch, ctx);
  }
  if (step.next !== undefined) {
    return resolveTarget(plan, step, stepIndex, step.next, 'jump', 'explicit_next', ctx);
  }
  const nextIndex = stepIndex + 1;
  if (nextIndex >= plan.steps.length) {
    return {
      kind: 'done',
      decision: { step_id: step.id, outcome: 'jump', next_step: '$done', reason: 'sequential_end', at: Date.now() },
    };
  }
  return {
    kind: 'route',
    targetIndex: nextIndex,
    targetId: plan.steps[nextIndex].id,
    decision: { step_id: step.id, outcome: 'jump', next_step: plan.steps[nextIndex].id, reason: 'sequential_next', at: Date.now() },
  };
}
