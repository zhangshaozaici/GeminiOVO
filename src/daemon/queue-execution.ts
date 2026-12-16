import {
  CONNECTION_STATES as C,
  EFFECT_CERTAINTY as FX,
  ERROR_CODES as E,
  JOB_STATES as J,
  LIMITS,
  PLAN_STATES as P,
  ContractError,
  classifyReceipt,
  isValidPoint,
  mergeEffects,
  normalizeError,
} from '../contracts/index.js';
import type { WindowTransferEvidence } from '../body/index.js';
import { hasUnconfirmedEvidence } from '../runner/index.js';
import { REVOKE_REASONS, explicitPlaybookRetreatKind, withMutationEvidence, type BodyLease, type BodyWriteContext } from './action-arbiter.js';
import { safeBodyDimension, safeBodyPos, safeHandItem } from './body-accessors.js';
import { prepareGuardedPublicChat } from './chat/public-chat-egress.js';
import type { DaemonExecutionState } from './daemon-host.js';
import type { DispatchOpContext, JobQueueManagerHost } from './queue-events.js';
import {
  buildCompactBodyProgress,
  buildCompletedJobMetricArgs,
  capabilities,
  classifyCapabilityOutcome,
  extractCapSubAction,
  navigationPhases,
  planWriteProof,
  recordPlanWrite,
  summarizeProgressMetrics,
  type PlanCheckpoint,
} from './receipt-projector.js';
import { assertAndReserveWriteDispatch, recordCapabilityUnknownWrite } from './write-dispatch-guard.js';
import {
  asNumber,
  asRecord,
  asString,
  type ActionReceipt,
  type CombatTrack,
  type JobRecord,
  type TacticalFrameLike,
  type UnknownRecord,
} from './types.js';

export type PublishReceiptFn = (
  job: JobRecord,
  result: ActionReceipt,
  compactEligible?: boolean,
  diagnosticRows?: unknown[] | null,
) => ActionReceipt;

export async function runReservedJobExecution(
  host: JobQueueManagerHost,
  job: JobRecord,
  launch: () => Promise<ActionReceipt>,
  sourceMode: string,
  scriptSourceChars: number,
  admissionStarted: number,
  publishReceipt: PublishReceiptFn,
): Promise<ActionReceipt> {
  const { epoch, stopGeneration, controller, deadline } = job.reservation!;
  try {
    for (;;) {
      if (controller.signal.aborted) throw controller.signal.reason;
      if (host.getEpoch() !== epoch) throw new ContractError(E.EPOCH_STALE, 'Connection changed before body grant.');
      if (host.stopLatch.stopGeneration !== stopGeneration) {
        throw new ContractError(E.INTERRUPTED, 'Foreground work has been halted.');
      }
      host.ready();
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new ContractError(E.TIMEOUT, 'Body reservation expired.');
      if (!host.bodyNeedsAdmissionWait()) return launch();
      await host.waitReflexRecoveryStep(remaining, controller.signal);
    }
  } catch (err: unknown) {
    delete job.reservation;
    const errCode = asString(asRecord(err)?.code);
    const yielded = Boolean(job.yieldRequested && !job.stopping);
    const stopped =
      yielded ||
      Boolean(job.stopping) ||
      Boolean(errCode && ([E.INTERRUPTED, E.EPOCH_STALE, E.NOT_CONNECTED] as string[]).includes(errCode));
    const normErr = yielded ? null : normalizeError(err);
    const result: ActionReceipt = {
      state: stopped ? J.STOPPED : J.ERROR,
      effects: FX.CONFIRMED,
      dispatch: 'notSent',
      elapsed_ms: Date.now() - (job.startedAt ?? Date.now()),
      api_calls: 0,
      ...(yielded ? { reason: 'owner_query_yield' } : { error: normErr }),
    };
    const { plan } = job;
    if (plan) {
      plan.state = job.planCancelled ? P.CANCELLED : yielded ? P.OWNER_HOLD : P.NEEDS_ATTENTION;
      plan.pausedAt = job.planCancelled ? null : Date.now();
      plan.blocker = job.planCancelled
        ? null
        : {
            step_id: plan.current,
            plan_rev: plan.rev,
            ...(yielded ? { query_seq: job.yieldQuerySeq } : {}),
            reason: asString(result.reason) ?? normErr?.code,
            requires_revision: false,
          };
    }
    host.recordPhase('admission_wait_ms', performance.now() - admissionStarted);
    host.metrics.recordJob({
      jobId: job.id,
      effects: result.effects,
      state: result.state,
      sourceMode,
      scriptSourceChars,
      synced: job.synced,
      elapsedMs: result.elapsed_ms,
      apiCalls: 0,
      hadInput: false,
      issue: normErr?.code,
      countError: result.state === J.ERROR && !job.callErrored,
    });
    return publishReceipt(job, result);
  }
}

export function runJobExecution(
  exec: DaemonExecutionState,
  host: JobQueueManagerHost,
  job: JobRecord,
  invocation: UnknownRecord,
  lease: BodyLease,
  scriptSourceChars: number,
  pendingHandover: number | null,
  publishReceipt: PublishReceiptFn,
): Promise<ActionReceipt> {
  const { id, plan } = job;
  const isPlaybook = invocation.mode === 'playbook';
  const invParams = asRecord(invocation.params);
  job.lease = lease;
  const acquiredAt = performance.now();
  let firstRpc = true;
  let firstInput = true;
  const markFirstInput = () => {
    if (!firstInput) return;
    firstInput = false;
    host.recordPhase('lease_to_first_input_ms', performance.now() - acquiredAt);
  };
  if (exec.bodyReadiness === 'ready/recovering') {
    exec.bodyReadiness = 'ready/available';
    exec.bodyReadinessReason = null;
    host.events.append(
      'readiness',
      { state: 'ready/available', connectionEpoch: host.getEpoch() },
      { noise: true, foldKey: JSON.stringify(['readiness', 'ready/available', null]) },
    );
  }
  host.resumeAutonomy();
  host.stopLatch.allowCognitiveTask?.();
  host.clearWorkAndReturnIntent('new_command', { clearWork: true, notifyCommand: true });
  const profile = host.getProfile();
  const profileMeta = profile ? host.getProfileMeta(profile) : null;
  const profileHints = host.profileHints(profileMeta);
  const allowAutoDrop = profileMeta?.allowAutoDrop !== undefined ? profileMeta.allowAutoDrop : true;
  const keepItems = Array.isArray(profileMeta?.keepItems) ? [...profileMeta.keepItems] : [];
  const stopGeneration = host.stopLatch.stopGeneration;
  lease.stopGeneration = stopGeneration;
  const checkScope = () => {
    lease.guard();
    host.ready();
    if (plan?.dimension != null && plan.dimension !== safeBodyDimension(host.getBody())) {
      throw new ContractError(E.EPOCH_STALE, 'Pipeline dimension changed.');
    }
    if (stopGeneration !== host.stopLatch.stopGeneration || !host.stopLatch.cognitiveAllowed) {
      throw new ContractError(E.INTERRUPTED, 'Foreground work has been halted.');
    }
  };
  let tactical: TacticalFrameLike | null | undefined;
  const getTactical = (initial?: boolean) => (initial || tactical === undefined ? (tactical = host.tacticalFrame()) : tactical);
  const jobCapCounts = new Map<string, number>();
  let jobTopIssue: string | null = null;
  let jobSayCalls = 0;
  let objectiveVerified = false;

  const dispatchCapability = (
    cap: string,
    args: UnknownRecord = {},
    op: DispatchOpContext = {},
  ): ActionReceipt | Promise<ActionReceipt> => {
    const { signal, captureReceipt } = op;
    if (firstRpc) {
      firstRpc = false;
      host.recordPhase('lease_to_first_rpc_ms', performance.now() - acquiredAt);
    }
    const spec = capabilities.get(cap);
    if (!spec) throw new ContractError(E.API_UNKNOWN, 'Unknown capability.');
    if (plan) {
      if (job.stepCheckpoint?.unresolvedDispatch) {
        throw new ContractError(E.UNCONFIRMED_EFFECT, 'Pipeline fenced after an unconfirmed write.', {
          details: { wholeCallNotSent: true },
        });
      }
      if (job.yieldRequested) {
        throw new ContractError(E.INTERRUPTED, 'Pipeline yielded to owner query.', {
          details: { dispatch: 'notSent', wholeCallNotSent: true, reason: 'yielded_to_owner', effects: FX.CONFIRMED },
        });
      }
      if (!job.stepPlaybook) host.chargePlan(plan, spec.kind);
    }
    if (cap === 'mc.say') {
      lease.guard();
      if (signal?.aborted) throw new ContractError(E.INTERRUPTED, 'Script aborted.');
      host.ready();
      const rawText = typeof args?.text === 'string' ? args.text : '';
      if (job.yieldRequested || lease.softYieldSignal?.aborted) {
        return { status: 'blocked', sent: false, dispatch: 'notSent', text: rawText, effects: FX.CONFIRMED, reason: 'yielded_to_owner' };
      }
      jobCapCounts.set(cap, (jobCapCounts.get(cap) ?? 0) + 1);
      const capStartMono = performance.now();
      const recordSay = (errorCode: string | null, reason: string | null) =>
        host.metrics.recordCapability({
          id: cap,
          sub: null,
          kind: 'read',
          durationMs: Math.max(0, performance.now() - capStartMono),
          startedAt: capStartMono,
          endedAt: performance.now(),
          errorCode,
          outcome: reason ? { blocked: true } : null,
          effects: FX.CONFIRMED,
          reason,
          jobId: id,
        });
      if (
        (isPlaybook || plan) &&
        !host.ownerChat.canSpeak({ lane: 'ambient', silent: Boolean(job.stepSilent || invParams?.silent) })
      ) {
        const reason = job.stepSilent || invParams?.silent ? 'silent' : 'companion_pacing';
        recordSay(null, reason);
        return { status: 'blocked', sent: false, text: rawText, effects: FX.CONFIRMED, reason };
      }
      if (jobSayCalls >= LIMITS.SCRIPT_MAX_SAY_CALLS) {
        recordSay(null, 'say_limit');
        return { status: 'blocked', sent: false, text: rawText, effects: FX.CONFIRMED, reason: 'say_limit' };
      }
      let safeText: string;
      try {
        const prepared = prepareGuardedPublicChat({
          text: args?.text,
          policy: host.getCommandPolicy(),
          sharedMemoryRecall: host.sharedMemoryRecall,
          silent: Boolean(job.stepSilent || invParams?.silent),
          recordRateLimit: true,
        });
        if (!prepared.allowed || !prepared.text) {
          recordSay(null, prepared.reason ?? 'silent');
          return { status: 'blocked', sent: false, text: rawText, effects: FX.CONFIRMED, reason: prepared.reason ?? 'silent' };
        }
        safeText = prepared.text;
      } catch (err) {
        const norm = normalizeError(err);
        const sayReason =
          norm.code === E.LIMIT_EXCEEDED
            ? 'rate_limited'
            : norm.code === E.POLICY_DENIED
              ? 'policy_denied'
              : norm.code === E.BAD_ARGUMENT
                ? 'bad_argument'
                : null;
        if (!sayReason) {
          recordSay(norm.code, null);
          throw err;
        }
        recordSay(null, sayReason);
        return { status: 'blocked', sent: false, text: rawText, effects: FX.CONFIRMED, reason: sayReason };
      }
      jobSayCalls++;
      host.ownerChat.recordSpeech({ lane: 'script' });
      return (async () => {
        let sayErr: string | null = null;
        try {
          await Promise.resolve(host.getBody().chat?.(safeText));
          host.metrics?.recordCompanionChat?.({ kind: 'playbook_narration' });
          return { status: 'ok', sent: true, text: safeText, effects: FX.CONFIRMED };
        } catch (err) {
          sayErr = normalizeError(err).code;
          throw err;
        } finally {
          recordSay(sayErr, null);
        }
      })();
    }
    jobCapCounts.set(cap, (jobCapCounts.get(cap) ?? 0) + 1);
    let capStartMono = performance.now();
    let capEndMono = capStartMono;
    let capErr: string | null = null;
    let capOutcome: ReturnType<typeof classifyCapabilityOutcome> = null;
    let capDispatch: string | null = null;
    let capEffects: string | null = null;
    let capReason: string | null = null;
    let capMissing: unknown[] | null = null;
    let capFenced = false;
    let capCursorUnknown = false;
    let capGoalMet: boolean | null = null;
    let capConfirmed: unknown = null;
    let capDiagnosis: unknown = null;
    let capTiming: unknown = null;
    const onRunnerAbort = () => {
      const preserveOverlay = Boolean(
        job.preserveOverlay ||
          (!job.stopping && host.arbiter.pausedLease === lease && host.arbiter.lease && host.arbiter.lease !== lease),
      );
      host.arbiter
        .revoke(lease, {
          preserveOverlay,
          reason: job.revokeReason ?? (host.getEpoch() !== lease.epoch ? REVOKE_REASONS.STALE : REVOKE_REASONS.STOPPED),
        })
        .catch(() => {});
    };
    if (signal) {
      if (signal.aborted) onRunnerAbort();
      else signal.addEventListener('abort', onRunnerAbort, { once: true });
    }
    return (async () => {
      let combatTrack: CombatTrack | null = null;
      let bodyCalled = false;
      try {
        const rawRes = await host.arbiter.execute(
          lease,
          spec.kind === 'write',
          async (ctx: BodyWriteContext) => {
            if (plan) {
              checkScope();
              job.checkPlanFacts?.();
            }
            const body = host.getBody();
            const writeGuard = assertAndReserveWriteDispatch({ cap, args, job, plan, host, body });
            capStartMono = performance.now();
            if (writeGuard.isMutatingWrite) lease.action = cap;
            if (cap === 'mc.attack') {
              combatTrack = { lastHand: safeHandItem(body), swaps: 0 };
              exec.combatTrack = combatTrack;
            }
            const curProfile = host.getProfile();
            const execCtx: UnknownRecord = {
              ...ctx,
              ...profileHints,
              ...(writeGuard.opId ? {
                onWindowTransfer: (transfer: WindowTransferEvidence) => { writeGuard.transfer = transfer; },
              } : {}),
              stopGeneration,
              softYieldSignal: ctx.softYieldSignal ?? lease.softYieldSignal ?? null,
              markFirstInput,
              allowAutoDrop,
              keepItems,
              ...(cap === 'mc.move' && typeof lease.onLegBoundary === 'function' ? { onLegBoundary: lease.onLegBoundary } : {}),
              ...(lease.foregroundRetreat ? { foregroundRetreat: lease.foregroundRetreat } : {}),
              ...(curProfile ? { worldProfile: curProfile } : {}),
              ...(signal ? { signal: AbortSignal.any([ctx.signal, signal]) } : {}),
            };
            try {
              const observeReceipt = captureReceipt?.(cap, args);
              bodyCalled = true;
              let receipt: ActionReceipt = await body.execute!(cap, args, { ...execCtx, recordPhase: host.recordPhase });
              if (spec.kind === 'write') receipt = withMutationEvidence(receipt, ctx) as ActionReceipt;
              if (cap === 'mc.observe' && args.what === 'state') receipt = { ...receipt, ...profileHints };
              if (plan && writeGuard.isMutatingWrite && job.stepCheckpoint) {
                job.stepCheckpoint.unresolvedDispatch ||= planWriteProof(receipt, undefined).isUnknown;
              }
              recordCapabilityUnknownWrite({
                guard: writeGuard, cap, args, job, plan, host, body, receiptOrErrDetails: receipt, bodyCalled,
              });
              observeReceipt?.(receipt);
              return receipt;
            } catch (err: unknown) {
              const errRec = asRecord(err);
              const errCode = asString(errRec?.code);
              const evidencedDetails = withMutationEvidence(errRec?.details, ctx);
              if (plan && writeGuard.isMutatingWrite && bodyCalled && job.stepCheckpoint) {
                const checkpoint = job.stepCheckpoint;
                const proof = planWriteProof(evidencedDetails, errCode);
                checkpoint.unresolvedDispatch ||= proof.isUnknown || errCode === E.UNCONFIRMED_EFFECT;
                checkpoint.dispatched ||= !proof.isNotSent;
              }
              recordCapabilityUnknownWrite({
                guard: writeGuard, cap, args, job, plan, host, body, receiptOrErrDetails: evidencedDetails, errCode, bodyCalled,
              });
              throw err;
            } finally {
              if (writeGuard.reservedSlot) host.unresolvedWrites?.releaseWriteReservation();
              capEndMono = performance.now();
              if (writeGuard.isMutatingWrite) lease.action = null;
              host.finalizeCombatTrack(combatTrack, undefined);
            }
          },
          op,
        );
        const res = asRecord(rawRes) ?? {};
        if (capEndMono < capStartMono) capEndMono = performance.now();
        if (cap === 'mc.dig' && rawRes && typeof rawRes === 'object') {
          const obtained = typeof res.obtained === 'number' && Number.isFinite(res.obtained) && res.obtained > 0 ? res.obtained : 0;
          const uncollected = Array.isArray(res.uncollected)
            ? res.uncollected.length
            : typeof res.uncollected === 'number' && Number.isFinite(res.uncollected) && res.uncollected > 0
              ? res.uncollected
              : 0;
          if (obtained > 0 || uncollected > 0) {
            host.metrics.recordLootCollection({ digObtained: obtained, digUncollected: uncollected });
          }
        } else if (cap === 'mc.drop' && (res.status === 'ok' || res.status === 'partial')) {
          const droppedCount = typeof res.count === 'number' && Number.isFinite(res.count) && res.count > 0 ? res.count : 0;
          if (droppedCount > 0) host.metrics.recordDiscard({ count: droppedCount, stacks: 1 });
          const droppedIds = Array.isArray(res.entityIds) ? res.entityIds : res.entityId != null ? [res.entityId] : [];
          host.rememberDiscardedDrops(droppedIds, res.item, droppedCount || 1);
          if (res.status === 'ok' && res.effects === FX.CONFIRMED && typeof args?.toPlayer === 'string' && args.toPlayer.trim()) {
            host.ownerChat?.verifyCommitmentsFromDropReceipt?.({
              toPlayer: args.toPlayer,
              item: res.item,
              count: droppedCount,
              status: res.status,
              effects: res.effects,
            });
          }
        } else if (cap === 'mc.window' && res.status === 'ok' && res.effects === FX.CONFIRMED) {
          if ((res.containerKey || res.containerPos) && (res.deltaByItem || res.containerDelta)) {
            host.ownerChat?.verifyCommitmentsFromContainerReceipt?.({
              containerKey: res.containerKey,
              pos: res.containerPos,
              dimension: res.dimension ?? safeBodyDimension(host.getBody()) ?? 'overworld',
              deltaByItem: res.deltaByItem ?? res.containerDelta,
              confirmedWrite: true,
            });
          }
        } else if (cap === 'mc.attack' && combatTrack) {
          host.finalizeCombatTrack(combatTrack, res, { checkHand: false });
        }
        capOutcome = classifyCapabilityOutcome(res);
        if (plan && spec.kind === 'write' && job.stepCheckpoint) {
          recordPlanWrite(job.stepCheckpoint as PlanCheckpoint, res, bodyCalled, null, op.mutationRecord);
        }
        if (rawRes && typeof rawRes === 'object') {
          capDispatch = asString(res.dispatch) ?? null;
          capEffects = asString(res.effects) ?? null;
          capReason = typeof res.reason === 'string' ? res.reason : null;
          capMissing = Array.isArray(res.missingEvidence) ? res.missingEvidence : null;
          capFenced = res.fenced === true || (Array.isArray(res.fencedCells) && res.fencedCells.length > 0);
          capCursorUnknown = res.cursorUnknown === true;
          capGoalMet = typeof res.goalMet === 'boolean' ? res.goalMet : null;
          capConfirmed = res.confirmed ?? null;
          capDiagnosis = res.diagnosis ?? null;
          capTiming = res.timing ?? null;
        }
        if (capOutcome?.blocked || capOutcome?.unconfirmed || capOutcome?.knownRejected) {
          exec.lastIssueReason =
            capReason ?? (capOutcome.unconfirmed ? 'unconfirmed' : capOutcome.knownRejected ? 'rejected' : 'blocked');
          exec.lastIssueAt = Date.now();
        } else if (spec.kind === 'write' && res?.effects === FX.CONFIRMED && !capOutcome) {
          exec.lastIssueReason = null;
        }
        if (host.getEpoch() === lease.epoch && !lease.signal.aborted) {
          if (cap === 'mc.attack' && res?.killed === true && res.status === 'ok' && res.effects === FX.CONFIRMED && !capOutcome) {
            host.ownerChat.handlePostCombat({
              target: res.target,
              killed: true,
              killCredit: res.killCredit,
              episode: args.targetId ?? `${id}:${jobCapCounts.get(cap)}`,
            });
          }
        }
        if (
          spec.kind === 'write' &&
          rawRes &&
          typeof rawRes === 'object' &&
          host.getEpoch() === lease.epoch &&
          !host.stopLatch.halted &&
          !lease.signal.aborted &&
          !capOutcome?.unconfirmed &&
          res.status !== 'blocked' &&
          res.status !== 'unconfirmed' &&
          res.confirmed !== false &&
          res.reached !== false
        ) {
          const hasConfirmedWork =
            res.effects === FX.CONFIRMED ||
            (asNumber(res.confirmed) ?? 0) > 0 ||
            (asNumber(res.confirmedBlocks) ?? 0) > 0 ||
            (asNumber(res.placed) ?? 0) > 0 ||
            (asNumber(res.broken) ?? 0) > 0 ||
            (asNumber(res.obtained) ?? 0) > 0 ||
            res.reached === true;
          if (hasConfirmedWork) {
            const workAnchorObj = asRecord(res.workAnchor);
            const candidatePos = workAnchorObj?.pos ?? res.workAnchor ?? safeBodyPos(host.getBody()) ?? res.anchorPos ?? res.pos;
            if (isValidPoint(candidatePos)) {
              host.setWorkAnchor(candidatePos, { epoch: lease.epoch, stopGeneration: host.stopLatch.stopGeneration });
            }
          }
        }
        return rawRes;
      } catch (err: unknown) {
        capEndMono = Math.max(capEndMono, performance.now());
        host.finalizeCombatTrack(combatTrack, err, { checkHand: false });
        capErr = normalizeError(err).code;
        const errDetails = asRecord(asRecord(err)?.details);
        capDispatch = asString(errDetails?.dispatch) ?? null;
        capEffects = asString(errDetails?.effects) ?? null;
        capReason =
          typeof errDetails?.reason === 'string'
            ? errDetails.reason
            : cap === 'mc.move' && capErr === E.TIMEOUT
              ? 'move_timeout'
              : null;
        capFenced = errDetails?.fenced === true || (Array.isArray(errDetails?.fencedCells) && errDetails.fencedCells.length > 0);
        capCursorUnknown = errDetails?.cursorUnknown === true;
        capConfirmed = errDetails?.confirmed ?? null;
        capDiagnosis = errDetails?.diagnosis ?? null;
        capTiming = errDetails?.timing ?? null;
        if (plan && spec.kind === 'write' && job.stepCheckpoint) {
          recordPlanWrite(job.stepCheckpoint as PlanCheckpoint, errDetails, bodyCalled, capErr, op.mutationRecord);
        }
        exec.lastIssueReason = capReason ?? capErr;
        exec.lastIssueAt = Date.now();
        throw err;
      } finally {
        signal?.removeEventListener('abort', onRunnerAbort);
        if (!jobTopIssue) {
          jobTopIssue =
            capErr ??
            capReason ??
            (capOutcome?.unconfirmed ? 'unconfirmed' : capOutcome?.knownRejected ? 'rejected' : capOutcome?.blocked ? 'blocked' : null);
        }
        const capDurationMs = Math.max(0, capEndMono - capStartMono);
        const capSub = extractCapSubAction(cap, args);
        const timingRec = asRecord(capTiming);
        const diagRec = asRecord(capDiagnosis);
        const navExpanded = typeof timingRec?.expanded === 'number' ? timingRec.expanded : (typeof diagRec?.expanded === 'number' ? diagRec.expanded : null);
        const navCpuMs = typeof timingRec?.searchMs === 'number' ? timingRec.searchMs : null;
        const navWaitMs = typeof timingRec?.execMs === 'number' ? timingRec.execMs : null;
        const navSubCause = asString(diagRec?.subCause) ?? asString(timingRec?.subCause) ?? null;
        const navGoalHash = cap === 'mc.move'
          ? (asString(diagRec?.goalHash) ?? `${capSub ?? 'to'}:${JSON.stringify(args.to ?? args.near ?? args.entityId ?? args.awayFrom ?? asRecord(args.work)?.targets ?? null).slice(0, 64)}`)
          : null;
        host.metrics.recordCapability({
          id: cap,
          sub: capSub,
          kind: spec.kind,
          durationMs: capDurationMs,
          startedAt: capStartMono,
          endedAt: capEndMono,
          errorCode: capErr,
          outcome: capOutcome,
          phases: navigationPhases(capTiming),
          confirmMs: (cap === 'mc.use' || cap === 'mc.dig') && !capErr && capReason !== 'paused_by_reflex' ? capDurationMs : null,
          dispatch: capDispatch,
          effects: capEffects,
          reason: capReason,
          missingEvidence: capMissing,
          fenced: capFenced,
          cursorUnknown: capCursorUnknown,
          goalMet: capGoalMet,
          confirmed: capConfirmed,
          diagnosis: capDiagnosis,
          jobId: id,
          planId: plan?.id ?? null,
          goalHash: navGoalHash,
          expanded: navExpanded,
          cpuMs: navCpuMs,
          waitMs: navWaitMs,
          subCause: navSubCause,
          foregroundMode: bodyCalled && spec.kind === 'write' ? (isPlaybook || job.stepPlaybook ? 'playbook' : 'code') : null,
        });
        const capUnknown = capEffects === FX.UNKNOWN || Boolean(capOutcome?.unconfirmed);
        const capOk = !capErr && !capUnknown && !capOutcome?.blocked && !capOutcome?.knownRejected;
        host.trace.record({
          cat: capFenced || capUnknown ? 'txn' : cap === 'mc.move' ? 'nav' : 'rpc',
          event: cap,
          level: capErr || capUnknown || capFenced ? 'error' : !capOk ? 'warn' : 'info',
          job_id: id,
          plan_id: plan?.id ?? null,
          request_id: job.requestId ?? null,
          step_id: plan?.current ?? null,
          ms: capDurationMs,
          ok: capOk,
          reason: capFenced ? 'write_fence' : (capReason ?? capErr),
          urgent: capFenced || capUnknown,
          detail: {
            ...(capSub ? { sub: capSub } : {}),
            ...(capEffects ? { effects: capEffects } : {}),
            ...(capDispatch ? { dispatch: capDispatch } : {}),
            ...(capFenced ? { fenced: true } : {}),
            ...(navGoalHash ? { goalHash: navGoalHash } : {}),
            ...(navExpanded != null ? { expanded: navExpanded } : {}),
            ...(navCpuMs != null ? { cpuMs: navCpuMs } : {}),
            ...(navWaitMs != null ? { waitMs: navWaitMs } : {}),
            ...(navSubCause ? { subCause: navSubCause } : {}),
            ...(capDiagnosis ? { diagnosis: capDiagnosis } : {}),
          },
        });
      }
    })();
  };

  const dispatch = async (cap: string, args: UnknownRecord, ctx?: DispatchOpContext): Promise<ActionReceipt> => {
    getTactical();
    try {
      return await dispatchCapability(cap, args, ctx);
    } finally {
      if (host.getEpoch() === lease.epoch && !lease.signal.aborted) {
        const prevTactical = tactical;
        const nextTactical = host.tacticalFrame();
        tactical = nextTactical;
        if (
          nextTactical &&
          (prevTactical?.rev !== nextTactical.rev ||
            prevTactical?.epoch !== nextTactical.epoch ||
            prevTactical?.dimension !== nextTactical.dimension)
        ) {
          try {
            host.ownerChat?.handleTacticalTransition?.(prevTactical, nextTactical);
          } catch (err) {
            console.warn('Owner chat tactical transition failed:', err);
          }
        }
      }
    }
  };

  const runtimeSnapshot = !isPlaybook && !plan ? host.compactRuntimeSnapshot() : null;
  const overrideDir = host.getPlaybookOverrideDir();
  const clearLeaseRetreat = () => { lease.foregroundRetreat = null; lease.foregroundRetreatDimension = null; };
  const jobRetreat = !plan && isPlaybook ? explicitPlaybookRetreatKind(invocation) : null;
  if (jobRetreat) { lease.foregroundRetreat = jobRetreat; lease.foregroundRetreatDimension = safeBodyDimension(host.getBody()); }
  try {
    const codeStr = asString(invocation.code) ?? '';
    job.handle = plan
      ? {
          done: Promise.resolve().then(() => host.runPlan(job, dispatch, getTactical, checkScope)),
          stop: () => job.stepHandle?.stop?.(),
        }
      : isPlaybook
        ? host.missionSupervisor.start(invocation, {
            dispatch,
            getTactical,
            checkAdmission: checkScope,
            waitForResume: () => lease.pausePromise,
            onRunnerPhases: (phases: UnknownRecord) => host.metrics.recordRunnerPhases(phases),
            onVerified: () => {
              objectiveVerified = true;
            },
          })
        : host.getRunner().start!(codeStr, dispatch, {
            getTactical,
            includePlaybooks: /\blib\b/.test(codeStr),
            ...(overrideDir !== undefined ? { overrideDir } : {}),
            ...(runtimeSnapshot ? { runtimeCtx: { snapshot: runtimeSnapshot } } : {}),
          });
  } catch (err: unknown) {
    clearLeaseRetreat();
    host.arbiter.release(lease);
    throw err;
  }
  if (pendingHandover !== null) host.recordPhase('handover_gap_ms', acquiredAt - pendingHandover);
  return job.handle.done
    .catch((err: unknown): ActionReceipt => {
      const errRec = asRecord(err);
      return {
        state: J.ERROR,
        error: normalizeError(err),
        effects: FX.UNKNOWN,
        ...(errRec?.phases ? { phases: errRec.phases } : {}),
        ...(errRec?.prewarm_outcome ? { prewarm_outcome: errRec.prewarm_outcome } : {}),
      };
    })
    .then(async (initialResult: ActionReceipt): Promise<ActionReceipt> => {
      clearLeaseRetreat();
      let result: ActionReceipt = initialResult;
      const compactEligible = typeof result?.compactEligible === 'boolean' ? result.compactEligible : undefined;
      const diagnosticRows = Array.isArray(result?.stderrRows) ? result.stderrRows : null;
      const runnerProgress = initialResult.progress ?? null;
      const phases = asRecord(result.phases) ?? {};
      if (!plan && !isPlaybook) host.metrics.recordRunnerPhases(phases);
      let yielded = Boolean(job.yieldRequested && !job.stopping);
      const resultErrObj = asRecord(result.error);
      const resultRetObj = asRecord(result.returned);
      const isCleanObjectiveBlocked = Boolean(
        result.state === J.ERROR &&
          result.effects !== FX.UNKNOWN &&
          !lease.write &&
          !job.stopping &&
          !yielded &&
          (resultErrObj?.code === E.OBJECTIVE_BLOCKED || resultRetObj?.status === 'escalate'),
      );
      let needRevoke = (result.state !== J.OK && !yielded && !isCleanObjectiveBlocked) || Boolean(job.stopping) || Boolean(lease.write);
      if (!needRevoke && host.arbiter.lease === lease) {
        try {
          let rel: unknown = host.getBody().releaseControlKeys?.();
          if (rel && typeof (rel as PromiseLike<unknown>).then === 'function') rel = await (rel as PromiseLike<unknown>);
          if (rel === false) needRevoke = true;
        } catch {
          needRevoke = true;
        }
      }
      if (needRevoke) {
        const resultErrCode = asString(resultErrObj?.code);
        const isNonPhysicalError = Boolean(
          result.effects !== FX.UNKNOWN &&
            !host.arbiter.dirty &&
            (resultErrCode === E.BAD_ARGUMENT ||
              resultErrCode === E.OBJECTIVE_BLOCKED ||
              resultErrCode === E.LIMIT_EXCEEDED ||
              resultErrCode === E.POLICY_DENIED ||
              resultErrCode === E.PROTECTED_REGION ||
              resultErrCode === E.CHEAT_DISABLED ||
              resultErrCode === E.API_UNKNOWN ||
              resultErrCode === E.INTERRUPTED ||
              resultErrCode === E.OUT_OF_REACH ||
              resultErrCode === E.NO_PATH ||
              resultErrCode === E.NO_PLACEMENT_POSE ||
              resultRetObj?.status === 'escalate'),
        );
        const revokeReason = job.stopping
          ? (job.revokeReason ?? REVOKE_REASONS.STOPPED)
          : yielded
            ? REVOKE_REASONS.STOPPED
            : host.getEpoch() !== lease.epoch || resultErrCode === E.EPOCH_STALE
              ? REVOKE_REASONS.STALE
              : resultErrCode === E.TIMEOUT
                ? REVOKE_REASONS.TIMEOUT
                : result.state === J.STOPPED || isNonPhysicalError
                  ? REVOKE_REASONS.STOPPED
                  : REVOKE_REASONS.PHYSICAL_FAILURE;
        const preserveOverlay = Boolean(
          job.preserveOverlay ||
            (!job.stopping && host.arbiter.pausedLease === lease && host.arbiter.lease && host.arbiter.lease !== lease),
        );
        try {
          await host.arbiter.revoke(lease, { preserveOverlay, reason: revokeReason });
        } catch (err) {
          result = { ...result, state: J.ERROR, error: normalizeError(err), effects: FX.UNKNOWN };
        }
      } else {
        host.arbiter.release(lease);
      }
      yielded ||= Boolean(plan && job.yieldRequested && !job.stopping);
      if ((job.stopping || yielded) && !host.arbiter.dirty) {
        result = { ...result, state: J.STOPPED, ...(yielded ? { reason: 'owner_query_yield' } : {}) };
      }
      if (
        lease.mutationRecord &&
        (lease.mutationRecord.hasPendingMutation() || host.arbiter.hasActiveWriteFence(lease.mutationRecord))
      ) {
        result = { ...result, effects: FX.UNKNOWN };
      }
      const detail = asRecord(asRecord(lease.lastWriteError)?.details);
      const isCleanYieldDetail = Boolean(yielded && detail?.reason === 'yielded_to_owner' && detail?.dispatch === 'notSent');
      const detailUnknown = Boolean(
        detail && (detail.effects === FX.UNKNOWN || classifyReceipt(detail).isUnknown || hasUnconfirmedEvidence(detail)),
      );
      const detailMatters = Boolean(detail && !isCleanYieldDetail && (job.stopping || detailUnknown));
      const runnerHasUnconfirmed = hasUnconfirmedEvidence(runnerProgress);
      const includeProgress = Boolean(
        detailMatters || result.state !== J.OK || result.effects !== FX.CONFIRMED || job.stopping || yielded || runnerHasUnconfirmed,
      );
      const bodyProgress = includeProgress ? buildCompactBodyProgress(detailMatters ? detail : null, runnerProgress) : null;
      const bodyHasUnconfirmed = hasUnconfirmedEvidence(bodyProgress);
      if (detailMatters) {
        result = {
          ...result,
          effects:
            host.arbiter.dirty || detailUnknown || bodyHasUnconfirmed
              ? FX.UNKNOWN
              : mergeEffects(asString(result.effects), asString(detail?.effects)),
          ...(bodyProgress ? { body_progress: bodyProgress } : {}),
        };
      } else if (bodyProgress) {
        result = {
          ...result,
          ...(bodyHasUnconfirmed ? { effects: FX.UNKNOWN } : {}),
          body_progress: bodyProgress,
        };
      }
      if (bodyProgress || runnerProgress) {
        host.metrics.recordProgressReport(summarizeProgressMetrics(bodyProgress, runnerProgress));
      }
      exec.active = null;
      if (
        yielded &&
        !job.stepSilent &&
        invParams?.silent !== true &&
        !host.stopLatch.halted &&
        host.getState() === C.READY &&
        !exec.active &&
        !host.arbiter.lease &&
        !host.arbiter.revoking &&
        !host.arbiter.dirty
      ) {
        host.ownerChat?.triggerMicroExpression?.('turn', { ownerName: job.yieldOwnerName ?? null });
      }
      const markHandover = () => {
        if (
          (result.state !== J.OK && !isCleanObjectiveBlocked) ||
          job.stopping ||
          host.getEpoch() !== lease.epoch ||
          host.getState() !== C.READY ||
          host.stopLatch.halted ||
          exec.active ||
          host.isReflexTransition() ||
          host.arbiter.lease ||
          host.arbiter.revoking ||
          host.arbiter.dirty
        ) {
          return;
        }
        exec.handoverSince = performance.now();
      };
      if (lease.cleanup && host.arbiter.lease === lease) lease.cleanup.then(markHandover, () => {});
      else markHandover();
      const finalErrObj = asRecord(result.error);
      const finalRetObj = asRecord(result.returned);
      if (plan) {
        plan.effects = mergeEffects(plan.effects, asString(result.effects));
        plan.state = job.planCancelled
          ? P.CANCELLED
          : result.effects === FX.UNKNOWN
            ? P.NEEDS_ATTENTION
            : yielded
              ? P.OWNER_HOLD
              : job.planBlocker || result.state !== J.OK
                ? P.NEEDS_ATTENTION
                : P.COMPLETED;
        plan.pausedAt = plan.state === P.OWNER_HOLD || plan.state === P.NEEDS_ATTENTION ? Date.now() : null;
        plan.blocker =
          plan.state === P.OWNER_HOLD || plan.state === P.NEEDS_ATTENTION
            ? {
                step_id: plan.current,
                plan_rev: plan.rev,
                ...(yielded ? { query_seq: job.yieldQuerySeq } : {}),
                reason:
                  result.effects === FX.UNKNOWN
                    ? 'unknown_effects'
                    : yielded
                      ? 'owner_query_yield'
                      : job.planBlocker?.reason ?? asString(finalErrObj?.code) ?? job.revokeReason ?? 'pipeline_interrupted',
                ...(job.planBlocker?.stall ? { stall: job.planBlocker.stall } : {}),
                ...(job.planBlocker?.detail !== undefined ? { detail: job.planBlocker.detail } : {}),
                ...(job.planBlocker?.branch_decision ? { branch_decision: job.planBlocker.branch_decision } : {}),
                ...(job.planBlocker?.remaining_need ? { remaining_need: job.planBlocker.remaining_need } : {}),
                ...(job.planBlocker?.completed !== undefined ? { completed: job.planBlocker.completed } : {}),
                ...(job.planBlocker?.trips !== undefined ? { trips: job.planBlocker.trips } : {}),
                requires_revision: result.effects === FX.UNKNOWN || job.planBlocker?.requires_revision === true,
              }
            : null;
        if (plan.state === P.NEEDS_ATTENTION && result.state === J.OK) {
          const isUnknownPlanBlocker = result.effects === FX.UNKNOWN || plan.blocker?.reason === 'unknown_effects';
          const blockerCode = isUnknownPlanBlocker ? E.UNCONFIRMED_EFFECT : E.OBJECTIVE_BLOCKED;
          result = {
            ...result,
            state: J.ERROR,
            error: normalizeError(
              new ContractError(
                blockerCode,
                isUnknownPlanBlocker
                  ? 'Pipeline did not verify the current objective.'
                  : `Pipeline objective blocked: ${plan.blocker?.reason ?? 'objective_unverified'}.`,
                { details: plan.blocker },
              ),
            ),
          };
        }
      }
      const isCleanDeclarativeEscalation = Boolean(isCleanObjectiveBlocked && finalRetObj?.status === 'escalate');
      const countError = result.state === J.ERROR && !job.callErrored && !isCleanDeclarativeEscalation;
      if (countError) job.erroredCounted = true;
      const { modeStr, recordJobArgs } = buildCompletedJobMetricArgs({
        jobId: id, jobCapCounts, jobTopIssue, result, phases, invocationMode: invocation.mode,
        scriptSourceChars, synced: job.synced, startedAt: job.startedAt, firstInput, countError,
      });
      host.metrics.recordJob(recordJobArgs);
      if (isPlaybook) {
        const attempts = asNumber(finalRetObj?.attempts);
        host.metrics.recordMission({
          escalated: finalRetObj?.status === 'escalate',
          segments: attempts !== undefined ? attempts : 1,
          completed: result.state === J.OK && finalRetObj?.status !== 'escalate',
        });
      }
      if (!plan) {
        host.metrics.recordForegroundStep(modeStr, result.state !== J.OK || (isPlaybook && !objectiveVerified));
      }
      const actionGaps = Array.isArray(phases.action_gaps_ms) ? phases.action_gaps_ms : [];
      for (const ms of actionGaps) host.recordPhase('action_gap_ms', ms);
      return publishReceipt(job, result, compactEligible, diagnosticRows);
    });
}
