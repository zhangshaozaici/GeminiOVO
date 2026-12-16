import { randomBytes } from 'node:crypto';
import {
  AUTONOMY_TIERS,
  CONNECTION_STATES as C,
  ERROR_CODES as E,
  JOB_STATES as J,
  ContractError,
  normalizeError,
} from '../../contracts/index.js';
import { REVOKE_REASONS } from '../action-arbiter.js';
import { prepareGuardedPublicChat } from '../chat/public-chat-egress.js';
import { handleBlueprintCall } from '../blueprint-manager.js';
import { isAttentionEvent, isUrgentWorldMoment } from '../event-log.js';
import { checkProjectWait, handleMemoryCall } from '../memory-tool-handler.js';
import { estimateTokens, estimateTokensFromSizes } from '../metrics-tracker.js';
import { bad, checkArgs, projectCompactReceipt } from '../receipt-projector.js';
import { asNumber, asRecord, asString, emptyOwnersSetupHint, type ActionReceipt, type DaemonEventRecord, type UnknownRecord } from '../types.js';
import { dispatchRunScriptCall, type DaemonCallOptions, type McpToolRouterHost } from './run-script-dispatch.js';

export type { DaemonCallOptions, McpToolRouterHost };

function mintRequestId(): string {
  return 'req_' + randomBytes(4).toString('hex');
}

interface ToolDispatchContext {
  client: string;
  name: string;
  args: UnknownRecord;
  parsedInvocation: UnknownRecord | null;
  isCompact: boolean;
  requestId: string | null;
  opts: DaemonCallOptions;
  renderRuntime: (opts?: { gap?: boolean; keepalive?: boolean }) => UnknownRecord;
}

type ToolHandler = (ctx: ToolDispatchContext) => Promise<unknown> | unknown;

export class McpToolRouter {
  private readonly host: McpToolRouterHost;
  private readonly handlers: Record<string, ToolHandler>;

  constructor(host: McpToolRouterHost) {
    this.host = host;
    this.handlers = {
      status: ({ args, isCompact }) => {
        const planId = asString(args.plan_id);
        const jobId = asString(args.job_id);
        if (planId !== undefined) return this.host.planRunner.planStatus(this.host.planRunner.getPlan(planId));
        if (jobId !== undefined) this.host.services.metrics.recordRecoveryLookup();
        return this.host.status(jobId, args.metrics === true, args.capabilities === true, { desktopCompact: isCompact });
      },
      memory: ({ client, args }) => {
        const action = asString(args.action) ?? '';
        const isReadMemory =
          ['recall', 'world_get', 'project_status', 'knowledge_search'].includes(action) ||
          (action === 'commitments' && (!args.op || args.op === 'list')) ||
          (action === 'protection' && (!args.op || args.op === 'list' || args.op === 'pending'));
        this.assertControllerOrRead(client, isReadMemory);
        return handleMemoryCall(this.host.getMemoryCtx(), args);
      },
      blueprint: ({ client, args }) => {
        const action = asString(args.action) ?? '';
        const isReadBlueprint = ['list', 'inspect', 'materials'].includes(action);
        this.assertControllerOrRead(client, isReadBlueprint);
        return handleBlueprintCall(
          {
            blueprintManager: this.host.services.blueprintManager,
            getBody: () => this.host.getBody(),
            getWorldKey: () => this.host.activeWorldKey(),
          },
          args,
        );
      },
      get_events: ({ client, args, opts, isCompact, renderRuntime }) =>
        this.dispatchGetEvents(
          client,
          args,
          {
            signal: opts.signal,
            delivered: opts.delivered,
            deliveredQuerySeqs: opts.deliveredQuerySeqs,
            receiptSource: opts.receiptSource,
            isCompact,
          },
          renderRuntime,
        ),
      connect: async ({ client, args, requestId }) => {
        this.assertControllerOrRead(client, false);
        const pending = this.host.connect(asString(args.profile) ?? '', { requestId });
        this.host.setController(client);
        try {
          await pending;
          const out = this.host.status();
          const activeProfile = asString(out.profile) ?? asString(args.profile) ?? null;
          const hint = emptyOwnersSetupHint(this.host.getOwners(), this.host.getProfileMeta(activeProfile));
          return hint ? { ...out, setup_hint: hint } : out;
        } catch (err) {
          if (this.host.getController() === client) this.host.setController(null);
          throw err;
        }
      },
      disconnect: ({ client, requestId }) => {
        this.assertControllerOrRead(client, false);
        return this.host.disconnect({ requestId });
      },
      stop: ({ args, requestId }) => this.dispatchStop(args, requestId),
      say: ({ client, args }) => {
        this.assertControllerOrRead(client, false);
        return this.dispatchSay(client, args);
      },
      run_script: ({ client, name, args, parsedInvocation, opts, isCompact, renderRuntime }) => {
        this.assertControllerOrRead(client, false);
        return dispatchRunScriptCall(
          this.host,
          client,
          name,
          args,
          parsedInvocation,
          {
            signal: opts.signal,
            deliveredQuerySeqs: opts.deliveredQuerySeqs,
            receiptSource: opts.receiptSource,
            isCompact,
            _callMeta: opts._callMeta,
          },
          renderRuntime,
        );
      },
    };
  }

  private assertControllerOrRead(client: string, isRead: boolean): void {
    const controller = this.host.getController();
    if (!isRead && controller && controller !== client) {
      throw new ContractError(E.BODY_BUSY, 'Another attached driver holds control.');
    }
  }

  async call(name: unknown, rawArgs: unknown = {}, opts: DaemonCallOptions = {}): Promise<unknown> {
    const toolName = typeof name === 'string' ? name : String(name ?? '');
    const args = asRecord(rawArgs) ?? {};
    const startedAt = Date.now();
    const explicitReqId = typeof args.request_id === 'string' && args.request_id.trim().length > 0 ? args.request_id.trim() : null;
    const requestId =
      explicitReqId ?? (typeof opts?.requestId === 'string' && opts.requestId.trim().length > 0 ? opts.requestId.trim() : mintRequestId());
    const hasPreSerializedReq = typeof opts?.reqBytes === 'number' && Number.isFinite(opts.reqBytes) && opts.reqBytes >= 0;
    let reqChars: number;
    let reqTokens: number;
    if (hasPreSerializedReq) {
      const reqBytes = opts.reqBytes!;
      reqChars = typeof opts.reqChars === 'number' && Number.isFinite(opts.reqChars) && opts.reqChars >= 0 ? opts.reqChars : reqBytes;
      reqTokens = estimateTokensFromSizes(reqChars, reqBytes);
    } else {
      const reqText = JSON.stringify(rawArgs ?? {});
      reqChars = reqText.length;
      reqTokens = estimateTokens(reqText);
    }
    const callMeta = { countScriptError: true };
    let errorCode: string | null = null;
    let reply: unknown;
    try {
      reply = await this.dispatchCall(toolName, rawArgs, { ...opts, requestId, _callMeta: callMeta });
      return reply;
    } catch (err) {
      const normalized = normalizeError(err);
      errorCode = normalized.code;
      reply = { error: normalized };
      throw err;
    } finally {
      const durationMs = Date.now() - startedAt;
      let metricsRecorded = false;
      const recordCallMetrics = (responseChars: number, responseTokens: number) => {
        if (metricsRecorded) return;
        metricsRecorded = true;
        this.host.services.metrics.recordToolCall({
          name: toolName,
          requestChars: reqChars,
          responseChars,
          requestTokens: reqTokens,
          responseTokens,
          durationMs,
          errorCode,
          countScriptError: callMeta.countScriptError,
        });
        this.host.services.metrics.scheduleFlush(() => this.host.metricsSnapshot({ includeDiagnosis: false }));
      };
      if (typeof opts?.registerResponseMetrics === 'function') {
        opts.registerResponseMetrics((resBytes: number, resChars?: number) => {
          const safeBytes = Number.isFinite(resBytes) && resBytes >= 0 ? resBytes : 0;
          const safeChars = typeof resChars === 'number' && Number.isFinite(resChars) && resChars >= 0 ? resChars : safeBytes;
          recordCallMetrics(safeChars, estimateTokensFromSizes(safeChars, safeBytes));
        });
      } else {
        const resText = JSON.stringify(reply ?? {});
        recordCallMetrics(resText.length, estimateTokens(resText));
      }
      const replyObj = asRecord(reply);
      const quietKeepalive = toolName === 'get_events' && !errorCode && Array.isArray(replyObj?.events) && replyObj.events.length === 0;
      if (!quietKeepalive) {
        this.host.services.trace.record({
          cat: 'mcp',
          event: toolName,
          level: errorCode ? 'error' : 'info',
          job_id: typeof replyObj?.job_id === 'string' ? replyObj.job_id : typeof args.job_id === 'string' ? args.job_id : null,
          plan_id: typeof replyObj?.plan_id === 'string' ? replyObj.plan_id : typeof args.plan_id === 'string' ? args.plan_id : null,
          request_id: requestId,
          step_id: typeof replyObj?.current_step === 'string' ? replyObj.current_step : null,
          ms: durationMs,
          ok: !errorCode,
          reason: errorCode,
          detail: {
            ...(typeof args.playbook === 'string' ? { playbook: args.playbook } : {}),
            ...(typeof args.action === 'string' ? { action: args.action } : {}),
            ...(Array.isArray(replyObj?.events) ? { events: replyObj.events.length } : {}),
          },
        });
      }
    }
  }

  async dispatchCall(name: string, rawArgs: unknown = {}, opts: DaemonCallOptions = {}): Promise<unknown> {
    const parsedInvocation = checkArgs(name, rawArgs);
    const args = asRecord(rawArgs) ?? {};
    const client = opts.client ?? 'local';
    const isCompact = Boolean(opts.desktopCompact ?? this.host.desktopCompact);
    const renderRuntime = this.host.buildRenderRuntime(client, args, isCompact, opts.stateAck, opts.onEnvelope);
    const handler = this.handlers[name] ?? this.handlers.run_script;
    return handler({
      client,
      name,
      args,
      parsedInvocation,
      isCompact,
      requestId: opts.requestId ?? null,
      opts,
      renderRuntime,
    });
  }

  private async dispatchGetEvents(
    client: string,
    args: UnknownRecord,
    {
      signal,
      delivered,
      deliveredQuerySeqs,
      receiptSource,
      isCompact,
    }: { signal?: AbortSignal; delivered?: unknown[]; deliveredQuerySeqs?: number[]; receiptSource?: string; isCompact: boolean },
    renderRuntime: (opts?: { gap?: boolean; keepalive?: boolean }) => UnknownRecord,
  ): Promise<UnknownRecord> {
    const { execState, services } = this.host;
    checkProjectWait(this.host.getMemoryCtx());
    const attention = args.wait_mode === 'attention';
    const after = asNumber(args.after) ?? 0;
    this.host.advanceProcessedAfter(client, after);
    const receiptKey = receiptSource ?? client;
    this.host.recordAckedReceipts(receiptKey, delivered);
    this.host.recordAckedQueries(receiptKey, deliveredQuerySeqs);
    const isJobFinishedAcked = (event: DaemonEventRecord) => {
      if (event?.type !== 'job_finished') return false;
      if (event.acked === true) return true;
      if (event.daemon_instance_id !== this.host.instanceId) return false;
      const jobId = asString(event.job_id);
      if (!jobId) return false;
      if (args.ack_job_id === jobId && args.ack_final_seq === event.final_event_seq) return true;
      const finalSeq = asNumber(event.final_event_seq);
      return finalSeq !== undefined && this.host.isReceiptAckedForSource(receiptKey, jobId, finalSeq);
    };
    const wakeFilter = (event: DaemonEventRecord) => {
      if (!event || typeof event !== 'object') return false;
      const now = services.events.clock();
      if (event.type === 'query') {
        return (!attention || isAttentionEvent(event, now)) && !this.host.hasRepliedQuery(event.seq) && !this.host.isQueryAckedForSource(receiptKey, event.seq);
      }
      if (event.type === 'chat' && event.attention === true) {
        return !this.host.hasRepliedQuery(event.seq) && !this.host.isQueryAckedForSource(receiptKey, event.seq);
      }
      if (event.type === 'world_moment') return isAttentionEvent(event, now) && isUrgentWorldMoment(event);
      if (event.type === 'queue_low_water') {
        if (!execState.active || execState.jobQueue.length > 0 || execState.queuePaused) return false;
        const evJobId = asString(event.active_job_id);
        if (evJobId && execState.active.id !== evJobId) return false;
        const evPlanId = asString(event.plan_id);
        if (evPlanId) {
          const activePlan = execState.active.plan;
          const evPlanRev = asNumber(event.plan_rev);
          if (!activePlan || activePlan.id !== evPlanId) return false;
          if (evPlanRev !== undefined && activePlan.rev !== evPlanRev) return false;
          if (activePlan.steps.length - activePlan.next > 1) return false;
        }
        return true;
      }
      if (event.type === 'job_finished') return !isJobFinishedAcked(event) && (!attention || isAttentionEvent(event, now));
      if (attention) return isAttentionEvent(event, now);
      if (event.type === 'death' || event.type === 'respawn' || event.type === 'dimension' || event.type === 'disconnected') return true;
      if (event.type === 'connection' && (event.state === 'offline' || event.state === 'ready')) return true;
      if (
        event.type === 'stop' ||
        event.type === 'owner_halt' ||
        event.type === 'vital_trapped' ||
        event.type === 'decision_needed' ||
        event.type === 'wait_triggered' ||
        event.type === 'smelt_check_due' ||
        event.type === 'queue_paused'
      ) {
        return true;
      }
      if (event.type === 'reflex') {
        const tier = asNumber(event.tier);
        return tier !== undefined && tier <= AUTONOMY_TIERS.COMBAT_DEFENSE;
      }
      return false;
    };
    const includeFilter = attention
      ? (event: DaemonEventRecord) => {
          const now = services.events.clock();
          if (event.type === 'job_finished') return !event.plan_id && !isJobFinishedAcked(event);
          if (event.type === 'world_moment') return isAttentionEvent(event, now);
          return wakeFilter(event);
        }
      : undefined;
    const page = await services.events.waitForEvents({
      after,
      waitS: asNumber(args.wait_s),
      limit: asNumber(args.limit),
      signal,
      attention,
      wakeFilter,
      includeFilter,
    });
    const events = page.events.map((event) => {
      if (event.type !== 'job_finished') return event;
      const { type, seq, event_id, at, daemon_instance_id, job_id, final_event_seq, state, effects } = event;
      const jobIdStr = asString(job_id) ?? '';
      const sameInstance = daemon_instance_id === this.host.instanceId;
      const explicitAck = sameInstance && args.ack_job_id === jobIdStr && args.ack_final_seq === final_event_seq;
      const autoAck = sameInstance && typeof final_event_seq === 'number' && this.host.isReceiptAckedForSource(receiptKey, jobIdStr, final_event_seq);
      if (explicitAck || autoAck) {
        const errObj = asRecord(event.error);
        const compacted: ActionReceipt = {
          type,
          seq,
          event_id,
          at,
          daemon_instance_id,
          job_id: jobIdStr,
          final_event_seq,
          state,
          effects,
          ...(errObj?.code ? { error_code: errObj.code } : {}),
          ...(event.body_progress ? { body_progress: event.body_progress } : {}),
          acked: true,
        };
        const savedChars = Math.max(0, JSON.stringify(event).length - JSON.stringify(compacted).length);
        this.host.recordDelivery(compacted, { autoAcked: !explicitAck && autoAck, savedChars });
        return compacted;
      }
      const compactReceipt = jobIdStr ? execState.jobs.get(jobIdStr)?.compactReceipt : undefined;
      const outEvent: ActionReceipt = isCompact
        ? compactReceipt
          ? { type, seq, event_id, at, ...compactReceipt }
          : projectCompactReceipt(event)
        : event;
      this.host.recordDelivery(outEvent);
      if (sameInstance) this.host.recordSyncReceipt(receiptKey, event);
      return outEvent;
    });
    const hasWakeworthyEvent = events.some((ev) => {
      if (ev.type === 'plan_progress' || ev.type === 'readiness' || ev.type === 'environment' || ev.type === 'notice') return false;
      if (ev.type === 'world_moment') return isUrgentWorldMoment(ev);
      if (ev.type === 'job_finished' && ev.acked === true) return false;
      if (ev.type === 'reflex') {
        const tier = asNumber(ev.tier);
        return tier !== undefined && tier <= AUTONOMY_TIERS.COMBAT_DEFENSE;
      }
      return true;
    });
    const slimKeepalive = Boolean(isCompact && !page.gap && args.full_state !== true && execState.active && !hasWakeworthyEvent);
    return { ...page, events, ...renderRuntime({ gap: page.gap, keepalive: slimKeepalive }) };
  }

  private async dispatchStop(args: UnknownRecord, requestId: string | null = null): Promise<UnknownRecord> {
    const { execState, services, planRunner } = this.host;
    const planId = asString(args.plan_id);
    const jobIdArg = asString(args.job_id);
    const plan = planId !== undefined ? planRunner.getPlan(planId) : null;
    if (plan && execState.active?.plan !== plan) {
      planRunner.cancelPlan(plan);
      return planRunner.planStatus(plan);
    }
    const targeted = jobIdArg !== undefined || plan !== null;
    const job = jobIdArg !== undefined ? (execState.jobs.get(jobIdArg) ?? null) : execState.active;
    if (targeted && !job) bad('Unknown job_id.');
    if (targeted && job && job.queued && !job.receipt) {
      const qIdx = execState.jobQueue.findIndex((e) => e.job === job);
      const receipt = qIdx >= 0 ? this.host.removeQueuedAt(qIdx, 'stopped') : job.receipt;
      return plan ? planRunner.planStatus(plan) : (receipt ?? { state: J.STOPPED });
    }
    if (targeted && job && (!execState.active || execState.active.id !== jobIdArg) && job.receipt) return job.receipt;
    const now = Date.now();
    if (targeted && job) {
      const stopping: UnknownRecord = { state: 'stopping', job_id: job.id, ...(job.plan ? { plan_id: job.plan.id, plan_rev: job.plan.rev } : {}) };
      job.explicitStop = true;
      if (job.plan) {
        planRunner.cancelPlan(job.plan);
        if (job.stopping) return stopping;
      } else {
        this.host.onJobStopped?.(job.id);
      }
      const hasActiveOverlay = Boolean((services.arbiter.lease && services.arbiter.lease !== job.lease) || this.host.hasReflexTransition());
      execState.handoverSince = null;
      this.host.clearWorkAndReturnIntent('stop');
      if (!hasActiveOverlay) this.host.syncStopLatch('cancelTask', now);
      Promise.resolve(this.host.cancelJob(job, { preserveOverlay: true })).catch((err: unknown) => {
        services.trace.record({
          cat: 'queue',
          event: 'cancel_error',
          level: 'warn',
          job_id: job?.id ?? null,
          request_id: job?.requestId ?? requestId ?? null,
          ok: false,
          reason: normalizeError(err).code,
        });
      });
      return stopping;
    }
    const generation = this.host.syncStopLatch('stop', now, { origin: 'tool_stop' });
    services.smeltWatch?.onStop('stop', generation);
    services.projectManager?.clearWait?.(this.host.activeWorldKey());
    services.events.append('stop', { stop_generation: generation }, { attentionOnly: true });
    this.host.clearJobQueue('stopped');
    for (const p of execState.plans.values()) planRunner.cancelPlan(p);
    services.projectManager?.updateTurnState?.({
      worldKey: this.host.activeWorldKey(),
      phase: 'idle',
      trigger: 'stop',
      queueLen: 0,
      queuePaused: false,
      activeJobId: null,
    });
    execState.handoverSince = null;
    this.host.clearWorkAndReturnIntent('stop');
    this.host.wakeAdmissionWaiters();
    if (job?.receipt) {
      if (!execState.active && services.arbiter.lease) {
        await services.arbiter.revoke(services.arbiter.lease, { reason: REVOKE_REASONS.STOPPED });
      }
      return job.receipt;
    }
    if (!job) {
      if (this.host.getState() === C.READY) {
        if (services.arbiter.dirty && !services.arbiter.lease) return { state: J.STOPPED, body_dirty: true };
        if (!services.arbiter.lease && services.arbiter.revoking) await services.arbiter.waitUntilClear();
        if (services.arbiter.dirty && !services.arbiter.lease) return { state: J.STOPPED, body_dirty: true };
        const lease = services.arbiter.lease ?? services.arbiter.acquire('stop', this.host.getEpoch(), AUTONOMY_TIERS.VITAL_ESCAPE, { requestId });
        await services.arbiter.revoke(lease, { reason: REVOKE_REASONS.STOPPED });
      }
      return { state: J.STOPPED };
    }
    Promise.resolve(this.host.cancelJob(job, { reason: REVOKE_REASONS.STOPPED })).catch((err: unknown) => {
      services.trace.record({
        cat: 'queue',
        event: 'cancel_error',
        level: 'warn',
        job_id: job?.id ?? null,
        request_id: job?.requestId ?? requestId ?? null,
        ok: false,
        reason: normalizeError(err).code,
      });
    });
    return { state: 'stopping', job_id: job.id };
  }

  private dispatchSay(client: string, args: UnknownRecord): Promise<{ sent: boolean }> {
    const requestId = asString(args.request_id) ?? '';
    const replyTo = asNumber(args.reply_to);
    const { services } = this.host;
    return this.host.once(requestId, JSON.stringify(['say', args.text, replyTo ?? null]), () => {
      this.host.ready();
      if (!this.host.getController()) this.host.setController(client);
      const policy = this.host.getCommandPolicy();
      const prepared = prepareGuardedPublicChat({
        text: args.text,
        policy,
        sharedMemoryRecall: this.host.getMemoryCtx().sharedMemoryRecall,
        replyTo: replyTo ?? null,
        recordRateLimit: true,
      });
      const safeText = prepared.text!;
      services.ownerChat.recordSpeech({ lane: 'owner' });
      return Promise.resolve(this.host.getBody().chat?.(safeText)).then(() => {
        if (replyTo != null) {
          if (!this.host.hasRepliedQuery(replyTo)) {
            const receivedAt = this.host.takeChatReceivedAt(replyTo);
            if (receivedAt !== undefined) {
              services.metrics.recordCompanionChat({
                kind: 'reply_sent',
                latencyMs: Math.max(0, services.events.clock() - receivedAt),
              });
            }
          }
          this.host.rememberRepliedQuery(replyTo);
          services.ownerChat.triggerMicroExpression('nod');
        } else {
          for (let i = services.events.rows.length - 1; i >= 0; i--) {
            const ev = services.events.rows[i].event;
            if (ev.type === 'query') {
              this.host.advanceLastPlainSayQuerySeq(ev.seq);
              break;
            }
          }
        }
        return { sent: true };
      });
    });
  }
}
