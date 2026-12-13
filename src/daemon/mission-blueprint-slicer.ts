import { JOB_STATES as J, isValidPoint } from '../contracts/index.js';
import type { BlueprintManager } from './blueprint-manager.js';
import type { MissionBodyInput } from './mission-objective-accounting.js';
import type { MissionSegment } from './mission-receipt-helpers.js';
import { buildPrimaryMissionSegment, escalateMissionResult } from './mission-stall-ledger.js';
import type { MissionState, SegmentResult } from './mission-types.js';
import { asRecord, asString, type DaemonBodyPortLike, type Point3, type SnapshotLike } from './types.js';

export interface BlueprintSlicerDeps {
  getBlueprintManager: () => BlueprintManager | null | undefined;
  getWorldKey: () => string;
  getBody: () => MissionBodyInput;
  maxSegments: number;
}

export async function prepareBlueprintSegment(
  deps: BlueprintSlicerDeps,
  ms: MissionState,
  segment: MissionSegment,
  preSnap: SnapshotLike | null,
): Promise<{ done: true; result: SegmentResult } | { done: false; segment: MissionSegment }> {
  const bpId = segment.playbook === 'place' ? asString(ms.invocation.params?.blueprintId) : undefined;
  if (!bpId) return { done: false, segment };
  const bpManager = deps.getBlueprintManager?.();
  if (!bpManager) {
    return { done: true, result: escalateMissionResult(ms, { reason: 'blueprint_manager_unavailable', state: J.ERROR }) };
  }
  const worldKey = deps.getWorldKey?.() ?? 'local';
  const slicePlan = await bpManager.planNextSlice(worldKey, {
    blueprintId: bpId,
    mode: asString(ms.invocation.params?.mode),
    scaffold: ms.invocation.params?.scaffold !== false,
    scaffoldBlock: asString(ms.invocation.params?.scaffoldBlock),
    maxCells: typeof ms.invocation.params?.maxCells === 'number' ? ms.invocation.params.maxCells : undefined,
    replaceMismatched: ms.invocation.params?.replaceMismatched === true,
    body: (deps.getBody?.() ?? null) as DaemonBodyPortLike | null,
    snapshot: preSnap,
  });
  if (slicePlan.phase === 'done') {
    return {
      done: true,
      result: {
        state: J.OK,
        effects: ms.aggEffects,
        api_calls: ms.aggApiCalls,
        stdout: ms.aggStdout,
        stderr: ms.aggLedger.render(),
        returned: {
          status: 'ok',
          playbook: 'place',
          blueprintId: bpId,
          blueprintPhase: 'done',
          confirmed: slicePlan.doneBlocks,
          blueprintDone: slicePlan.doneBlocks,
          blueprintTotal: slicePlan.totalBlocks,
          blueprintRemaining: 0,
          remaining: 0,
          scaffoldsRemaining: 0,
          effects: ms.aggEffects,
          ...(ms.checkpoint.attempts === 0 ? { reason: 'already_satisfied' } : {}),
        },
        truncated: {},
      },
    };
  }
  if (slicePlan.phase === 'missing_material') {
    return {
      done: true,
      result: {
        state: J.OK,
        effects: ms.aggEffects,
        api_calls: ms.aggApiCalls,
        stdout: ms.aggStdout,
        stderr: ms.aggLedger.render(),
        returned: {
          status: 'escalate',
          playbook: 'place',
          blueprintId: bpId,
          blueprintPhase: 'missing_material',
          reason: 'missing_material',
          confirmed: slicePlan.doneBlocks,
          blueprintDone: slicePlan.doneBlocks,
          blueprintTotal: slicePlan.totalBlocks,
          blueprintRemaining: slicePlan.remainingBlocks,
          remaining: slicePlan.remainingBlocks,
          scaffoldsRemaining: slicePlan.scaffoldsRemaining,
          missingMaterials: slicePlan.missingMaterials,
          effects: ms.aggEffects,
        },
        truncated: {},
      },
    };
  }
  ms.activeBlueprintSlice = slicePlan;
  return { done: false, segment: { ...segment, params: { ...(slicePlan.params ?? {}) } } };
}

export async function finalizeBlueprintSlice(
  deps: BlueprintSlicerDeps,
  ms: MissionState,
  segRes: SegmentResult,
  {
    postSnap,
    segHostVerified,
    haltedOrFence,
  }: { postSnap: SnapshotLike | null; segHostVerified: boolean; haltedOrFence: boolean },
): Promise<{ action: 'continue' } | { action: 'return'; result: SegmentResult } | { action: 'evaluate' }> {
  if (!ms.activeBlueprintSlice) return { action: 'evaluate' };
  const bpManager = deps.getBlueprintManager?.();
  let bpSync: Awaited<ReturnType<BlueprintManager['syncAfterSlice']>> | null = null;
  if (bpManager) {
    const retDynRaw = asRecord(segRes.returned)?.dynamicScaffolds;
    const dynamicScaffolds = Array.isArray(retDynRaw)
      ? retDynRaw.filter((s): s is { pos: Point3; block?: string } =>
          Boolean(s && typeof s === 'object' && isValidPoint((s as { pos?: unknown }).pos)),
        )
      : undefined;
    bpSync = await bpManager.syncAfterSlice(deps.getWorldKey?.() ?? 'local', ms.activeBlueprintSlice, {
      body: (deps.getBody?.() ?? null) as DaemonBodyPortLike | null,
      snapshot: postSnap,
      ...(dynamicScaffolds?.length ? { dynamicScaffolds } : {}),
    });
  }
  if (!bpSync || haltedOrFence) return { action: 'evaluate' };

  const bpSlice = ms.activeBlueprintSlice;
  const retObjPre = asRecord(segRes.returned);
  const retStatus = asString(retObjPre?.status);
  const sliceOk = segRes.state === J.OK && !segRes.error && (retStatus === 'ok' || retStatus === 'checkpoint');
  const totalPending = bpSync.remainingBlocks + bpSync.scaffoldsRemaining;
  const remWrite = ms.checkpoint.budget.writeCalls - ms.checkpoint.budget.usedWriteCalls;
  const hasNextBudget = remWrite >= 12 && ms.checkpoint.attempts < deps.maxSegments;
  const madeSliceProgress =
    bpSlice.phase === 'scaffold_place'
      ? bpSync.scaffoldsRemaining > bpSlice.scaffoldsRemaining
      : bpSlice.phase === 'scaffold_clear'
        ? bpSync.scaffoldsRemaining < bpSlice.scaffoldsRemaining
        : bpSync.doneBlocks > bpSlice.doneBlocks || segHostVerified;
  const enrichedRet: Record<string, unknown> = {
    ...(retObjPre ?? {}),
    playbook: 'place',
    blueprintId: bpSlice.blueprintId,
    blueprintPhase: totalPending === 0 ? 'done' : bpSlice.phase,
    blueprintDone: bpSync.doneBlocks,
    blueprintTotal: bpSync.totalBlocks,
    blueprintRemaining: bpSync.remainingBlocks,
    scaffoldsRemaining: bpSync.scaffoldsRemaining,
    remaining: totalPending,
    ...(Object.keys(bpSync.missingMaterials).length > 0 ? { missingMaterials: bpSync.missingMaterials } : {}),
  };
  if (sliceOk && totalPending > 0 && hasNextBudget && madeSliceProgress) {
    ms.nextSegment = buildPrimaryMissionSegment(ms);
    return { action: 'continue' };
  }
  if (sliceOk && totalPending > 0) {
    return {
      action: 'return',
      result: {
        ...segRes,
        state: J.OK,
        effects: ms.aggEffects,
        api_calls: ms.aggApiCalls,
        returned: {
          ...enrichedRet,
          status: 'checkpoint',
          reason: !madeSliceProgress
            ? 'blueprint_slice_stalled'
            : remWrite < 12 || ms.checkpoint.attempts >= deps.maxSegments
              ? 'budget_slice'
              : (asString(retObjPre?.reason) ?? 'blueprint_slice_incomplete'),
        },
      },
    };
  }
  segRes.returned = enrichedRet;
  return { action: 'evaluate' };
}
