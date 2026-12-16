import {
  ERROR_CODES as E,
  JOB_STATES as J,
  WRITE_CAPABILITY_IDS,
  ContractError,
  normalizeRunScriptInvocation,
} from '../../contracts/index.js';
import type { DaemonExecutionState } from '../daemon-host.js';
import type { MemoryToolContext } from '../memory-tool-handler.js';
import { classifyOwnerOrder } from '../owner-chat.js';
import type { AppendPlanCommand, PlanCommandBase, PlanInvocation, PlanRunner, RevisePlanCommand } from '../plan-runner.js';
import {
  asNumber,
  asRecord,
  asString,
  type ActionReceipt,
  type CommandPolicyLike,
  type DaemonBodyPortLike,
  type DaemonEventRecord,
  type JobRecord,
  type McpCallMeta,
  type OwnerRegistryLike,
  type ProfileMetaLike,
  type UnknownRecord,
} from '../types.js';
import type { SupportServices } from './support-wiring.js';

export interface DaemonCallOptions extends McpCallMeta {
  receiptSource?: string;
  _callMeta?: { countScriptError: boolean };
}

const WRITE_CAP_METHOD_RE = new RegExp(
  `\\bmc\\s*\\.\\s*(?:${WRITE_CAPABILITY_IDS.map((id) => id.slice(3)).join('|')})\\b|\\bmc\\s*\\[|\\bactiveMc\\b`,
);
const NON_WINDOW_WRITE_RE = new RegExp(
  `\\bmc\\s*\\.\\s*(?:${WRITE_CAPABILITY_IDS.filter((id) => id !== 'mc.window').map((id) => id.slice(3)).join('|')})\\b|\\bmc\\s*\\[|\\bactiveMc\\b`,
);
const READONLY_WINDOW_ACTIONS = new Set(['close', 'inspect', 'inspect_slots', 'slot_options']);

function isWriteCapableCode(code: string): boolean {
  if (!WRITE_CAP_METHOD_RE.test(code)) return false;
  if (NON_WINDOW_WRITE_RE.test(code)) return true;
  const winActions = [...code.matchAll(/\bmc\s*\.\s*window\s*\(\s*\{[^}]*?\baction\s*:\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
  const allWinCalls = [...code.matchAll(/\bmc\s*\.\s*window\b/g)];
  if (winActions.length > 0 && winActions.length === allWinCalls.length && winActions.every((a) => READONLY_WINDOW_ACTIONS.has(a))) {
    return false;
  }
  return true;
}

function isWriteCapableStep(step: UnknownRecord): boolean {
  const playbook = asString(step.playbook);
  if (playbook) return playbook !== 'survey';
  const code = asString(step.code);
  if (code !== undefined) return isWriteCapableCode(code);
  return false;
}

function isWriteCapableInvocation(invocation: UnknownRecord, execState: DaemonExecutionState): boolean {
  const mode = asString(invocation.mode);
  if (mode === 'queue') return false;
  if (mode === 'playbook') return asString(invocation.playbook) !== 'survey';
  if (mode === 'pipeline') {
    const cmd = asRecord(invocation.command);
    if (cmd?.op === 'revise' || cmd?.op === 'append') return false;
    if (cmd?.op === 'start' && Array.isArray(cmd.steps)) {
      return cmd.steps.some((s) => isWriteCapableStep(asRecord(s) ?? {}));
    }
    if (cmd?.op === 'resume') {
      const planId = asString(cmd.plan_id);
      const plan = planId ? execState.plans.get(planId) : undefined;
      if (!plan) return false;
      const startIdx = plan.retry ?? plan.next;
      return plan.steps.slice(startIdx).some((s) => isWriteCapableStep(s as UnknownRecord));
    }
    return false;
  }
  return isWriteCapableCode(asString(invocation.code) ?? '');
}

export interface McpToolRouterHost {
  instanceId: string;
  desktopCompact: boolean;
  maxQueueDepth: number;
  syncWaitMs: number;
  asyncLowWaterDelayMs: number;
  reflexAdmissionWaitMs: number;
  execState: DaemonExecutionState;
  services: SupportServices;
  planRunner: PlanRunner;
  getBody: () => DaemonBodyPortLike;
  getOwners: () => OwnerRegistryLike;
  getProfileMeta: (profile: string | null | undefined) => ProfileMetaLike | null;
  getCommandPolicy: () => CommandPolicyLike;
  getEpoch: () => number;
  getState: () => string;
  getController: () => string | null;
  setController: (client: string | null) => void;
  setPendingRequestId: (id: string | null) => void;
  getPendingRequestId: () => string | null;
  getMemoryCtx: () => MemoryToolContext;
  activeWorldKey: () => string;
  ready: () => void;
  status: (
    jobId?: string,
    includeMetrics?: boolean,
    includeCapabilities?: boolean,
    opts?: { desktopCompact?: boolean },
  ) => UnknownRecord;
  connect: (profile: string, opts?: { fromReconnect?: boolean; requestId?: string | null }) => Promise<UnknownRecord> | UnknownRecord;
  disconnect: (opts?: { preserveReconnect?: boolean; requestId?: string | null }) => Promise<UnknownRecord>;
  metricsSnapshot: (opts?: UnknownRecord) => UnknownRecord;
  once: <T>(id: string, signature: string, fn: () => T, onReuse?: () => void) => T;
  hasRequest: (id: string) => boolean;
  isUnresolvedPoolFull?: () => boolean;
  buildRenderRuntime: (
    client: string,
    args: UnknownRecord,
    isCompact: boolean,
    stateAck: unknown,
    onEnvelope: ((env: UnknownRecord) => void) | undefined,
  ) => (opts?: { gap?: boolean; keepalive?: boolean }) => UnknownRecord;
  advanceProcessedAfter: (client: string, seq: number) => void;
  getProcessedAfter: (client: string) => number;
  recordAckedReceipts: (sourceKey: string, delivered: unknown[] | undefined) => void;
  isReceiptAckedForSource: (sourceKey: string, jobId: string, finalEventSeq: number) => boolean;
  recordAckedQueries: (sourceKey: string, seqs: number[] | undefined) => void;
  isQueryAckedForSource: (sourceKey: string, seq: number) => boolean;
  hasRepliedQuery: (seq: number) => boolean;
  rememberRepliedQuery: (seq: number) => void;
  takeChatReceivedAt: (seq: number) => number | undefined;
  advanceLastPlainSayQuerySeq: (seq: number) => void;
  recordSyncReceipt: (sourceKey: string, receipt: ActionReceipt | null | undefined) => void;
  recordDelivery: (receipt: ActionReceipt, opts?: { autoAcked?: boolean; savedChars?: number }) => void;
  assertOwnerHaltAcked: (clientAckSeq?: number) => void;
  executeLocalOwnerHalt: (event: DaemonEventRecord | UnknownRecord | null | undefined, msg?: UnknownRecord) => number;
  syncStopLatch: (method: 'stop' | 'cancelTask' | null, now?: number, meta?: UnknownRecord) => number;
  wakeAdmissionWaiters: () => void;
  waitReflexRecoveryStep: (maxMs: number, signal?: AbortSignal) => Promise<void>;
  hasReflexTransition: () => boolean;
  bodyNeedsAdmissionWait: () => boolean;
  clearWorkAndReturnIntent: (reason: unknown) => void;
  onJobStopped?: (jobId: string) => void;
  handleQueueControl: (action: string, opts: { clientAckSeq?: number; renderRuntime?: () => UnknownRecord }) => UnknownRecord;
  startJob: (invocationOrCode: UnknownRecord | string, opts?: UnknownRecord) => JobRecord;
  enqueueJob: (invocation: UnknownRecord, opts?: UnknownRecord) => JobRecord;
  replaceQueuedJob: (replaceJobId: string, invocation: UnknownRecord, opts?: UnknownRecord) => JobRecord;
  removeQueuedAt: (idx: number, reason?: string) => ActionReceipt | null;
  clearJobQueue: (reason?: string) => number;
  cancelJob: (job: JobRecord, opts?: { preserveOverlay?: boolean; reason?: string }) => Promise<ActionReceipt>;
  scheduleAsyncLowWater: (job: JobRecord, delayMs: number) => void;
}

export async function dispatchRunScriptCall(
  host: McpToolRouterHost,
  client: string,
  name: string,
  args: UnknownRecord,
  parsedInvocation: UnknownRecord | null,
  {
    signal,
    deliveredQuerySeqs,
    receiptSource,
    isCompact,
    _callMeta,
  }: {
    signal?: AbortSignal;
    deliveredQuerySeqs?: number[];
    receiptSource?: string;
    isCompact: boolean;
    _callMeta?: { countScriptError: boolean };
  },
  renderRuntime: (opts?: { gap?: boolean; keepalive?: boolean }) => UnknownRecord,
): Promise<UnknownRecord> {
  const { execState, services, planRunner } = host;
  const processedAfter = asNumber(args.processed_after);
  if (processedAfter !== undefined) host.advanceProcessedAfter(client, processedAfter);
  const receiptKey = receiptSource ?? client;
  host.recordAckedQueries(receiptKey, deliveredQuerySeqs);
  const callStartSeq = services.events.seq;
  const effectiveAckSeq = host.getProcessedAfter(client);
  const pendingOrder = (event: DaemonEventRecord, forAdmission = false): 'stop' | 'directive' | null => {
    if (
      event.type !== 'query' ||
      event.seq <= host.getProcessedAfter(client) ||
      host.hasRepliedQuery(event.seq) ||
      (!forAdmission && host.isQueryAckedForSource(receiptKey, event.seq))
    ) {
      return null;
    }
    const order = asString(event.owner_intent) ?? classifyOwnerOrder(asString(event.text) ?? '');
    return order === 'stop' || (order === 'directive' && event.local_answered !== true) ? order : null;
  };
  const pendingAttentionChat = (event: DaemonEventRecord): 'stop' | 'directive' | 'chat' | 'social' | null => {
    if (
      event.seq <= host.getProcessedAfter(client) ||
      host.hasRepliedQuery(event.seq) ||
      host.isQueryAckedForSource(receiptKey, event.seq)
    ) {
      return null;
    }
    if (event.type === 'query') {
      const order = asString(event.owner_intent) ?? classifyOwnerOrder(asString(event.text) ?? '');
      if (order === 'stop') return 'stop';
      if (event.local_answered === true) return null;
      return order === 'directive' ? 'directive' : 'chat';
    }
    if (event.type === 'chat' && event.attention === true) return 'social';
    return null;
  };
  const listPendingQueries = ({ forAdmission = false } = {}) =>
    services.events.rows.flatMap(({ event }) => {
      const intent = forAdmission ? pendingOrder(event, true) : pendingAttentionChat(event);
      return intent
        ? [
            {
              seq: event.seq,
              name: event.name ?? null,
              text: event.text ?? '',
              at: event.at,
              owner_intent: intent,
              ...(event.type === 'chat' && event.role ? { role: event.role } : {}),
            },
          ]
        : [];
    });
  const hasPendingOrder = () => services.events.rows.some(({ event }) => pendingOrder(event) !== null);
  const hasPendingAttentionChat = (afterSeq = 0) =>
    services.events.rows.some(({ event }) => event.seq > afterSeq && pendingAttentionChat(event) !== null);
  const invocation: UnknownRecord = parsedInvocation ?? (normalizeRunScriptInvocation(args) as UnknownRecord);
  const keyParts = Array.isArray(invocation.keyParts) ? invocation.keyParts : [];
  const reqId = asString(args.request_id) ?? '';
  const queueMode = (asString(args.queue_mode) as 'append' | 'front' | 'replace' | undefined) ?? 'append';
  const replaceJobId = asString(args.replace_job_id);
  const rawSyncWait = asNumber(args.sync_wait_ms);
  const effectiveSyncWaitMs = rawSyncWait !== undefined ? Math.min(rawSyncWait, host.syncWaitMs) : host.syncWaitMs;
  const dedupSig = JSON.stringify([
    name,
    ...keyParts,
    args.intent ?? null,
    args.reason ?? null,
    queueMode === 'append' ? null : queueMode,
    replaceJobId ?? null,
  ]);
  if (invocation.mode === 'queue') {
    return host.once(
      reqId,
      dedupSig,
      () => {
        if (!host.getController()) host.setController(client);
        return host.handleQueueControl(asString(invocation.action) ?? '', { clientAckSeq: effectiveAckSeq, renderRuntime });
      },
      () => services.metrics.recordRecoveryLookup(),
    );
  }
  const pipeline = asRecord(invocation.command);
  if (pipeline?.op === 'revise') {
    return host.once(reqId, dedupSig, () => ({ ...planRunner.revisePlan(pipeline as RevisePlanCommand), ...renderRuntime() }));
  }
  if (pipeline?.op === 'append') {
    return host.once(reqId, dedupSig, () => ({ ...planRunner.appendPlan(pipeline as AppendPlanCommand), ...renderRuntime() }));
  }
  const admissionStarted = performance.now();
  let handoverSince: number | null = null;
  let waitingForBody = false;
  let shouldQueue = false;
  const allowQueueFull = queueMode === 'replace' || replaceJobId !== undefined;
  const assertUnresolvedCapacity = () => {
    if (!host.hasRequest(reqId) && host.isUnresolvedPoolFull?.() && isWriteCapableInvocation(invocation, execState)) {
      throw new ContractError(
        E.UNCONFIRMED_EFFECT,
        'Unresolved write reconciliation pool is at capacity; inspect status() and reconcile before dispatching new writes.',
      );
    }
  };
  if (!host.hasRequest(reqId)) {
    assertUnresolvedCapacity();
    if (pipeline?.op === 'resume' && replaceJobId === undefined) planRunner.resumePlan(pipeline as PlanCommandBase);
    const checkPrePending = ({ allowBusyQueue = false, allowFull = false } = {}) => {
      host.ready();
      host.assertOwnerHaltAcked(effectiveAckSeq);
      if (execState.active) {
        if (!allowBusyQueue) throw new ContractError(E.BODY_BUSY, 'Previous job has not released its Runner and body.');
        if (!allowFull && execState.jobQueue.length >= host.maxQueueDepth) {
          throw new ContractError(E.BODY_BUSY, 'Foreground script queue is full.');
        }
      }
      const pending = listPendingQueries({ forAdmission: true });
      if (!pending.length) return null;
      const stop = pending.find((q) => q.owner_intent === 'stop');
      if (stop) host.executeLocalOwnerHalt(stop);
      execState.handoverSince = null;
      return {
        state: stop ? J.STOPPED : 'deferred',
        reason: stop ? 'owner_stop_pending' : 'owner_query_pending',
        owner_query_pending: stop?.seq ?? pending[0].seq,
        pending_queries: pending,
        ...renderRuntime(),
      };
    };

    const preReply = checkPrePending({ allowBusyQueue: true, allowFull: allowQueueFull });
    if (preReply) return preReply;
    if (replaceJobId !== undefined || execState.active) {
      shouldQueue = true;
    } else {
      const stopGeneration = services.stopLatch.stopGeneration;
      const epoch = host.getEpoch();
      const candidateHandover = services.stopLatch.halted ? null : execState.handoverSince;
      execState.handoverSince = null;
      const deadline = performance.now() + Math.min(host.reflexAdmissionWaitMs, effectiveSyncWaitMs);
      let waited = false;
      while (host.bodyNeedsAdmissionWait()) {
        const remaining = deadline - performance.now();
        if (remaining <= 0) {
          waitingForBody = true;
          break;
        }
        waited = true;
        await host.waitReflexRecoveryStep(remaining, signal);
        if (host.hasRequest(reqId)) break;
        if (signal?.aborted || services.stopLatch.stopGeneration !== stopGeneration || host.getEpoch() !== epoch) {
          throw new ContractError(E.INTERRUPTED, 'Aborted while waiting for the body.');
        }
        const midReply = checkPrePending({ allowBusyQueue: true, allowFull: allowQueueFull });
        if (midReply) return midReply;
        if (execState.active) {
          shouldQueue = true;
          break;
        }
      }
      if (!waited && !waitingForBody && !shouldQueue) handoverSince = candidateHandover;
      if (signal?.aborted && !host.hasRequest(reqId)) {
        throw new ContractError(E.INTERRUPTED, 'Aborted before body admission.');
      }
      assertUnresolvedCapacity();
    }
  }
  const job = host.once(
    reqId,
    dedupSig,
    () => {
      if (!host.getController()) host.setController(client);
      if (replaceJobId !== undefined) {
        return host.replaceQueuedJob(replaceJobId, invocation, {
          client,
          clientAckSeq: effectiveAckSeq,
          intent: asString(args.intent) ?? null,
          reason: asString(args.reason) ?? null,
          requestId: reqId,
          dedupSig,
        });
      }
      if (shouldQueue || execState.active) {
        return host.enqueueJob(invocation, {
          client,
          clientAckSeq: effectiveAckSeq,
          intent: asString(args.intent) ?? null,
          reason: asString(args.reason) ?? null,
          requestId: reqId,
          dedupSig,
          queueMode,
        });
      }
      const clearStalePausedQueue = (queueMode === 'replace' && execState.jobQueue.length > 0) || execState.queuePaused;
      const reclaimablePlanIds =
        clearStalePausedQueue && execState.jobQueue.length > 0
          ? new Set(execState.jobQueue.map((e) => e.job.plan?.id).filter((id): id is string => Boolean(id)))
          : undefined;
      const admission: UnknownRecord = {
        handoverSince,
        clientAckSeq: effectiveAckSeq,
        waitingForBody,
        admissionStarted,
        intent: asString(args.intent) ?? null,
        reason: asString(args.reason) ?? null,
        requestId: reqId,
        dedupSig,
      };
      const prevPendingReqId = host.getPendingRequestId();
      host.setPendingRequestId(reqId);
      try {
        const started = pipeline
          ? planRunner.startPlan(invocation as PlanInvocation, admission, { reclaimablePlanIds })
          : host.startJob(invocation, admission);
        if (clearStalePausedQueue) {
          if (execState.jobQueue.length > 0) {
            const cleared = host.clearJobQueue(queueMode === 'replace' ? 'queue_replaced' : 'superseded_by_new_script');
            if (cleared > 0 && queueMode === 'replace') services.metrics.recordQueueEvent('replace', { depth: 0 });
          } else {
            execState.queuePaused = false;
            execState.queuePauseReason = null;
          }
          services.projectManager?.updateTurnState?.({
            worldKey: host.activeWorldKey(),
            phase: 'acting',
            queueLen: execState.jobQueue.length,
            queuePaused: false,
            activeJobId: started.id,
          });
        }
        return started;
      } finally {
        host.setPendingRequestId(prevPendingReqId);
      }
    },
    () => services.metrics.recordRecoveryLookup(),
  );
  if (job.queued && !job.receipt) {
    const queuePos = execState.jobQueue.findIndex((e) => e.job === job) + 1;
    const pendingQueries = listPendingQueries();
    const blockingOrder =
      pendingQueries.find((q) => q.owner_intent === 'stop') ?? pendingQueries.find((q) => q.owner_intent === 'directive');
    const finalPendingSeq = blockingOrder?.seq;
    return {
      state: J.QUEUED,
      job_id: job.id,
      daemon_instance_id: host.instanceId,
      queue_pos: queuePos,
      queue_len: execState.jobQueue.length,
      queue_paused: execState.queuePaused,
      ...(replaceJobId ? { replaced_job_id: replaceJobId } : {}),
      ...(job.plan ? { plan_id: job.plan.id, plan_rev: job.plan.rev, plan_state: job.plan.state } : {}),
      ...(finalPendingSeq != null ? { owner_query_pending: finalPendingSeq } : {}),
      ...(pendingQueries.length > 0 ? { pending_queries: pendingQueries } : {}),
      ...renderRuntime(),
    };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  let offQuery: (() => boolean) | null | undefined;
  try {
    if (signal?.aborted) throw new ContractError(E.INTERRUPTED, 'Receipt transport closed; recover by request_id.');
    if (effectiveSyncWaitMs > 0 && !job.receipt && !job.reservation && !hasPendingOrder() && !hasPendingAttentionChat(callStartSeq)) {
      const races: Array<Promise<unknown>> = [
        job.done!,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, effectiveSyncWaitMs);
        }),
      ];
      if (signal) {
        races.push(
          new Promise<never>((_, reject) => {
            onAbort = () => reject(new ContractError(E.INTERRUPTED, 'Receipt transport closed; recover by request_id.'));
            signal.addEventListener('abort', onAbort, { once: true });
          }),
        );
      }
      do {
        const queryWake = new Promise<string>((resolve) => {
          offQuery = services.events.onQuery(() => {
            if (hasPendingOrder() || hasPendingAttentionChat(callStartSeq)) resolve('query');
          });
        });
        const winner = await Promise.race([...races, queryWake]);
        offQuery!();
        offQuery = null;
        if (winner !== 'query') break;
      } while (!job.receipt && !hasPendingOrder() && !hasPendingAttentionChat(callStartSeq));
    }
    if (signal?.aborted) throw new ContractError(E.INTERRUPTED, 'Receipt transport closed; recover by request_id.');
    const result: ActionReceipt = job.receipt ?? {
      state: J.RUNNING,
      job_id: job.id,
      ...(job.reservation ? { phase: 'waiting_for_body' } : {}),
      ...(job.plan ? { plan_id: job.plan.id, plan_rev: job.plan.rev, plan_state: job.plan.state } : {}),
    };
    if (!job.receipt) {
      job.synced = false;
      if (!job.queued && !job.plan) host.scheduleAsyncLowWater(job, host.asyncLowWaterDelayMs);
    }
    let outResult: ActionReceipt = result;
    if (result.final_event_seq) {
      outResult = (isCompact ? job.compactReceipt : result) ?? result;
      host.recordDelivery(outResult);
      host.recordSyncReceipt(receiptKey, result);
    }
    const pendingQueries = listPendingQueries();
    const blockingOrder =
      pendingQueries.find((q) => q.owner_intent === 'stop') ?? pendingQueries.find((q) => q.owner_intent === 'directive');
    const finalPendingSeq = blockingOrder?.seq;
    return {
      ...outResult,
      ...(finalPendingSeq !== undefined ? { owner_query_pending: finalPendingSeq } : {}),
      ...(pendingQueries.length > 0 ? { pending_queries: pendingQueries } : {}),
      ...renderRuntime(),
    };
  } catch (err) {
    if (job.erroredCounted) {
      if (_callMeta) _callMeta.countScriptError = false;
    } else if (!job.receipt) {
      job.callErrored = true;
    }
    throw err;
  } finally {
    clearTimeout(timer);
    offQuery?.();
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}
