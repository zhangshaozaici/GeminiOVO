import { isDeepStrictEqual } from 'node:util';
import {
  CONTRACT_PARAM_KEYS,
  EFFECT_CERTAINTY as FX,
  ERROR_CODES as E,
  JOB_STATES as J,
  LIMITS,
  PLAYBOOK_CATALOG,
  SCRIPT_CAPABILITIES,
  ContractError,
  classifyReceipt,
  getMcpTool,
  mergeEffects,
  normalizePipelineInvocation,
  normalizeRunScriptInvocation,
  type TraceLevel,
  type TraceRecordInput,
} from '../contracts/index.js';
import {
  DiagnosticLedger,
  UnconfirmedEvidenceCollector,
  classifyDiagnosticRow,
  hasUnconfirmedEvidence,
  readDiagnosticRows,
  readUnconfirmedCount,
  renderDiagnosticRows,
  type DiagnosticRow,
} from '../runner/index.js';
import {
  asNumber,
  asRecord,
  asString,
  isRecord,
  type ActionReceipt,
  type ReconnectConfig,
  type UnknownRecord,
} from './types.js';

export interface PlanCheckpoint {
  unresolvedDispatch: boolean;
  dispatched: boolean;
  reflexPaused: boolean;
  effects: string;
  spentEdits: Record<string, number>;
}

interface JsonSchemaProp {
  type?: string;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  enum?: readonly unknown[];
}

interface JsonSchemaObject {
  properties?: Record<string, JsonSchemaProp | undefined>;
  required?: readonly string[];
}

function isZeroTruncated(truncated: unknown): boolean {
  return Boolean(
    isRecord(truncated) &&
      Object.values(truncated).every((v) => v === 0)
  );
}

const isEvidenceRecord = (value: unknown): value is UnknownRecord => isRecord(value);
function hasExactEvidence(records: unknown[], evidence: unknown): boolean {
  if (!isEvidenceRecord(evidence)) return false;
  const fields=Object.entries(evidence);
  return fields.length>0 && records.some(record=>isEvidenceRecord(record) &&
    fields.every(([key,value])=>Object.hasOwn(record,key) && isDeepStrictEqual(record[key],value)));
}

// Runner and mission results keep this evidence off the wire. A spread alone drops it.
export function withRunnerEvidence(source: ActionReceipt, receipt: ActionReceipt): ActionReceipt {
  for (const key of ['progress', 'stderrRows', 'compactEligible', 'phases']) {
    if (Object.hasOwn(source, key)) Object.defineProperty(receipt, key, { value: source[key], enumerable: false });
  }
  return receipt;
}

export function projectCompactReceipt(receipt: ActionReceipt, explicitFlag?: boolean, records?: unknown[] | null): ActionReceipt {
  const out: ActionReceipt = { ...receipt };
  delete out.compactEligible;
  delete out.stderrRows;
  delete out.phases;
  delete out.prewarm_outcome;
  // Only legacy/injected runners or a pruned event still carry text alone.
  const legacy=records ? null : new DiagnosticLedger(LIMITS.STDERR_MAX_CHARS);
  const diagnostics: DiagnosticRow[] = [];
  let hasHard=false, allSoft=true, hasDiagnostics=false;
  const inputRows: DiagnosticRow[] = records ? records.filter((r): r is DiagnosticRow => isRecord(r) || typeof r === 'string') : readDiagnosticRows({
    stderrRows: Array.isArray(receipt.stderrRows) ? receipt.stderrRows.filter((r): r is DiagnosticRow => isRecord(r) || typeof r === 'string') : undefined,
    stderr: receipt.stderr,
  });
  for (const row of inputRows) {
    const classification=classifyDiagnosticRow(row);
    if (classification==='clean') continue;
    hasDiagnostics=true;
    hasHard ||= classification==='hard';
    allSoft &&= classification==='soft';
    if (legacy) legacy.add(isRecord(row) ? row : { text: String(row) }, null, { classification });
    else diagnostics.push(row);
  }
  if (legacy?.omitted) hasHard=true;
  const ret = asRecord(receipt.returned);
  const escalation = asRecord(ret?.escalation);
  const returnedEvidence=[ret,ret?.first_blocker,ret?.firstBlocker,escalation,escalation?.first_blocker];
  const visible: DiagnosticRow[] = (legacy?.records() ?? diagnostics).filter(row=>!hasExactEvidence(returnedEvidence,row));
  if (visible.length) out.stderr=renderDiagnosticRows(visible);
  else delete out.stderr;
  const bp = asRecord(receipt.body_progress);
  if (bp?.first_blocker && (hasExactEvidence(returnedEvidence,bp.first_blocker) || hasExactEvidence(visible,bp.first_blocker))) {
    const {first_blocker,...rest}=bp;
    if (Object.keys(rest).length) out.body_progress=rest;
    else delete out.body_progress;
  }

  // The worker already budgets the return as JSON. Keep its structure, including
  // real worker omissions; a preview could not restore omitted evidence anyway.
  const softOnly=hasDiagnostics && allSoft && !hasHard;
  const partial=receipt.effects===FX.PARTIAL && (softOnly || explicitFlag===true);
  const hasBpUnconfirmed = hasUnconfirmedEvidence(bp);
  const hasReceiptUnconfirmed = hasUnconfirmedEvidence(receipt);
  if (receipt.effects !== FX.UNKNOWN && !hasHard && !hasReceiptUnconfirmed) {
    if (!out.stdout) delete out.stdout;
    if (isZeroTruncated(out.truncated)) delete out.truncated;
    if (out.blocker === null) delete out.blocker;
    if (out.body_progress && out.progress) delete out.progress;
  }
  if (receipt.state!==J.OK || receipt.error || hasReceiptUnconfirmed || hasHard ||
      (receipt.truncated && !isZeroTruncated(receipt.truncated)) ||
      (explicitFlag===false && !softOnly) ||
      (receipt.effects!==FX.CONFIRMED && !partial) ||
      (bp && (!partial || hasBpUnconfirmed || bp.effects===FX.UNKNOWN || bp.first_blocker || bp.confirmedBlocks!==undefined))) {
    return out;
  }
  if (!out.stdout) delete out.stdout;
  if (isZeroTruncated(out.truncated)) delete out.truncated;
  if (out.blocker === null) delete out.blocker;
  if (out.body_progress && out.progress) delete out.progress;
  return out;
}

function compactBoundedArray<T>(list: T[], maxItems?: number): T[] | { count: number; sample: T[] };
function compactBoundedArray(list: unknown, maxItems?: number): unknown;
function compactBoundedArray(list: unknown, maxItems = 8): unknown {
  if (!Array.isArray(list) || list.length <= maxItems) return list;
  return { count: list.length, sample: list.slice(0, Math.min(4, maxItems)) };
}

export function buildCompactBodyProgress(detail: unknown, runnerProgress?: unknown): UnknownRecord | null {
  const detailObj = asRecord(detail);
  const runnerObj = asRecord(runnerProgress);
  if (!detailObj && !runnerObj) return null;
  const collector = new UnconfirmedEvidenceCollector();
  if (runnerObj) collector.addFromContainer(runnerObj);
  if (detailObj) collector.addFromContainer(detailObj);
  const hasUnconfirmed = !collector.isEmpty;
  const unconfirmedProjection = hasUnconfirmed ? collector.project() : null;

  if (detailObj) {
    const out: UnknownRecord = { ...detailObj };
    delete out.unconfirmed;
    delete out.unconfirmed_count;
    delete out.unconfirmed_min_count;
    delete out.unconfirmed_count_exact;
    if (unconfirmedProjection) {
      Object.assign(out, unconfirmedProjection);
    }
    if (Array.isArray(out.remaining) && out.remaining.length > 8) {
      out.remaining = compactBoundedArray(out.remaining, 8);
    }
    if (runnerObj) {
      if (runnerObj.confirmed && out.confirmedProgress === undefined && out.confirmed === undefined) {
        out.confirmed = runnerObj.confirmed;
      }
      if (runnerObj.remaining !== undefined && out.remaining === undefined) {
        out.remaining = runnerObj.remaining;
      }
      if (runnerObj.first_blocker && out.first_blocker === undefined) {
        out.first_blocker = runnerObj.first_blocker;
      }
    }
    return out;
  }
  if (!runnerObj) return null;
  if (!runnerObj.first_blocker && !hasUnconfirmed && runnerObj.remaining === undefined) {
    return null;
  }
  return {
    ...(runnerObj.confirmed ? { confirmed: runnerObj.confirmed } : {}),
    ...(runnerObj.remaining !== undefined ? { remaining: runnerObj.remaining } : {}),
    ...(runnerObj.first_blocker ? { first_blocker: runnerObj.first_blocker } : {}),
    ...(unconfirmedProjection ?? {}),
  };
}

export function summarizeProgressMetrics(bodyProgress: unknown, runnerProgress?: unknown): {
  confirmedUnits: number;
  firstBlockerCode: string | null;
  unconfirmedCount: number;
} {
  const bp = asRecord(bodyProgress);
  const rp = asRecord(runnerProgress);
  const confirmedSrc = bp?.confirmed ?? bp?.confirmedProgress ?? rp?.confirmed ?? null;
  let confirmedUnits = 0;
  const confirmedObj = asRecord(confirmedSrc);
  if (confirmedObj) {
    for (const v of Object.values(confirmedObj)) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) confirmedUnits += v;
    }
  } else if (typeof bp?.confirmedBlocks === 'number' && Number.isFinite(bp.confirmedBlocks)) {
    confirmedUnits += bp.confirmedBlocks;
  }
  const blocker = asRecord(bp?.first_blocker ?? rp?.first_blocker);
  const firstBlockerCode = asString(blocker?.code) ?? asString(blocker?.reason) ?? asString(blocker?.status) ?? null;
  const unconfirmedCount = hasUnconfirmedEvidence(bp)
    ? readUnconfirmedCount(bp)
    : readUnconfirmedCount(rp);
  return { confirmedUnits, firstBlockerCode, unconfirmedCount };
}

export function classifyCapabilityOutcome(result: unknown): {
  blocked: boolean;
  partial: boolean;
  unconfirmed: boolean;
  knownRejected: boolean;
} | null {
  const res = asRecord(result);
  if (!res) return null;
  const proof=planWriteProof(res);
  const blocked = res.status === 'blocked' || res.reached === false;
  const partial = proof.isPartial || res.partial === true;
  const hasUnconfirmed = hasUnconfirmedEvidence(res);
  const knownRejected = proof.isRejected || Boolean(!proof.isUnknown && res.confirmed === false &&
    res.effects === FX.CONFIRMED && !hasUnconfirmed);
  const unconfirmed =
    proof.isUnknown ||
    (res.confirmed === false && res.effects == null && !proof.isNotSent && !knownRejected) ||
    hasUnconfirmed;
  if (!blocked && !partial && !unconfirmed && !knownRejected) return null;
  return { blocked, partial, unconfirmed, knownRejected };
}

export const navigationPhases = (timing: unknown): Record<string, unknown> => {
  const t = asRecord(timing);
  return t ? { search_ms: t.searchMs, exec_ms: t.execMs } : {};
};

export function planWriteProof(receipt: unknown, code?: string | null) {
  const r = asRecord(receipt);
  const dispatch = asString(r?.dispatch) ?? (r?.status==='unconfirmed' ? 'sent' : undefined);
  return classifyReceipt({ ...(r ?? {}), dispatch, ...(code==='WRITE_FENCE' ? { reason:'write_fence' } : {}) });
}

export function recordPlanWrite(
  checkpoint: PlanCheckpoint,
  receipt: unknown,
  bodyCalled: boolean,
  code?: string | null,
  mutationRecord?: { hasConfirmedMutation?: () => boolean } | null,
): void {
  const r = asRecord(receipt);
  const proof=planWriteProof(r,code);
  const mayHaveDispatched=bodyCalled && r?.wholeCallNotSent!==true;
  checkpoint.unresolvedDispatch ||= proof.isUnknown || code===E.UNCONFIRMED_EFFECT && bodyCalled;
  checkpoint.dispatched ||= bodyCalled && (proof.isUnknown || Boolean(mutationRecord?.hasConfirmedMutation?.())) ||
    mayHaveDispatched && (proof.isPartial || !proof.isNotSent);
  checkpoint.reflexPaused=proof.isReflexPause;
  checkpoint.effects=mergeEffects(checkpoint.effects, asString(r?.effects));
  if (!proof.canContinue) return;
  const edits = asRecord(r?.edits);
  for (const key of ['broken','placed','opened']) {
    const count = edits?.[key] ?? r?.[key];
    if (count===true || (typeof count === 'number' && Number.isFinite(count) && count>0)) {
      checkpoint.spentEdits[key] = (checkpoint.spentEdits[key] ?? 0) + Number(count);
      // The final action may be notSent after earlier edits in the same call.
      checkpoint.dispatched ||= mayHaveDispatched;
    }
  }
}

export function extractCapSubAction(cap: string, args: unknown): string | null {
  const a = asRecord(args) ?? {};
  const want = asRecord(a.want);
  switch (cap) {
    case 'mc.use':
      if (a.via === 'entity') return 'entity';
      if (a.via === 'held') return `held:${asString(a.gesture) ?? 'tap'}`;
      if (a.via === 'block') {
        if (want?.window) return 'block:window';
        if (want?.portalFrame || want?.ignite) return 'block:ignite';
        if (want?.block) return 'block:place';
        return a.posture === 'sneak' ? 'block:sneak' : 'block:use';
      }
      return a.via ? String(a.via) : null;
    case 'mc.window': return a.action ? String(a.action) : null;
    case 'mc.move': {
      const work = asRecord(a.work);
      if (work && typeof work.op === 'string') return `work:${work.op}`;
      if (a.surface === true || a.swim === true) return 'swim';
      if (a.escape === true || a.awayFrom != null) return 'escape';
      if (a.entityId != null) return 'entity';
      if (a.near != null) return 'near';
      return 'to';
    }
    case 'mc.observe': return a.what ? String(a.what) : 'state';
    case 'mc.find': return a.kind ? String(a.kind) : null;
    case 'mc.wait': return a.until ? `until:${String(a.until)}` : 'delay';
    case 'mc.control': return a.action ? String(a.action) : null;
    case 'mc.look': return a.entityId != null ? 'entity' : (a.to ? 'to' : 'angles');
    case 'mc.drop': return a.toPlayer != null ? 'toPlayer' : (a.auto ? 'auto' : 'manual');
    case 'mc.equip': return a.destination ? String(a.destination) : 'hand';
    case 'mc.dig': {
      if (a.requireDrops && a.collect) return 'require_drops:collect';
      if (a.requireDrops) return 'require_drops';
      if (a.collect) return 'collect';
      return null;
    }
    default: return null;
  }
}

export function normalizeReconnectConfig(reconnect: unknown): ReconnectConfig | null {
  if (!reconnect) return null;
  if (reconnect === true) return { maxAttempts: 3, baseDelayMs: 500, maxDelayMs: 5000 };
  const rec = asRecord(reconnect);
  if (rec) {
    const maxAttempts = typeof rec.maxAttempts === 'number' && Number.isSafeInteger(rec.maxAttempts) ? Math.max(0, rec.maxAttempts) : 3;
    const baseDelayMs = typeof rec.baseDelayMs === 'number' && Number.isFinite(rec.baseDelayMs) ? Math.max(0, rec.baseDelayMs) : 500;
    const maxDelayMs = typeof rec.maxDelayMs === 'number' && Number.isFinite(rec.maxDelayMs) ? Math.max(baseDelayMs, rec.maxDelayMs) : 5000;
    return maxAttempts > 0 ? { maxAttempts, baseDelayMs, maxDelayMs } : null;
  }
  return null;
}

export const capabilities=new Map(SCRIPT_CAPABILITIES.map(c=>[c.id,c]));
export function bad(message: string): never {
  throw new ContractError(E.BAD_ARGUMENT, message);
}

export function listPlaybookSummaries(): Array<{ id: string; summary: string }> {
  return PLAYBOOK_CATALOG.map((spec: { id: string; summary: string }) => ({
    id: spec.id,
    summary: spec.summary,
  }));
}

export function checkArgs(name: string, rawArgs: unknown): UnknownRecord | null {
  const tool=getMcpTool(name);
  if (!tool) throw new ContractError(E.API_UNKNOWN,'Unknown tool: '+name);
  const schema: JsonSchemaObject = tool.inputSchema;
  const args = asRecord(rawArgs);
  if (!args) bad('Expected a tool argument object.');
  if (name==='run_script') {
    const allowed=new Set(Object.keys(schema.properties??{}));
    if (typeof args.request_id!=='string' || args.request_id.length<1) {
      if (!Object.hasOwn(args,'request_id')) bad('Missing argument: request_id');
      bad('Invalid argument: request_id');
    }
    for (const [k,v] of Object.entries(args)) {
      if (!allowed.has(k)) bad('Invalid argument: '+k);
      if (k==='processed_after' || k==='state_rev') {
        if (typeof v !== 'number' || !Number.isSafeInteger(v) || v<0) bad('Invalid argument: '+k);
      } else if (k==='full_state') {
        if (typeof v!=='boolean') bad('Invalid argument: '+k);
      } else if (k==='intent') {
        if (typeof v!=='string' || v.length>120) bad('Invalid argument: intent');
      } else if (k==='reason') {
        if (typeof v!=='string' || v.length>160) bad('Invalid argument: reason');
      } else if (k==='queue') {
        if (v!=='resume' && v!=='clear') bad('Invalid argument: queue');
      } else if (k==='queue_mode') {
        if (v!=='append' && v!=='front' && v!=='replace') bad('Invalid argument: queue_mode');
      } else if (k==='replace_job_id') {
        if (typeof v!=='string' || v.length<1) bad('Invalid argument: replace_job_id');
      } else if (k==='sync_wait_ms') {
        if (typeof v !== 'number' || !Number.isSafeInteger(v) || v<0 || v>LIMITS.RUN_SCRIPT_SYNC_WAIT_MS) {
          bad('Invalid argument: sync_wait_ms');
        }
      }
    }
    if (Object.hasOwn(args,'replace_job_id') && Object.hasOwn(args,'queue_mode')) {
      bad('replace_job_id is exclusive with queue_mode.');
    }
    if (Object.hasOwn(args,'queue')) {
      for (const k of ['code','playbook','params','version','pipeline','queue_mode','replace_job_id','sync_wait_ms']) {
        if (Object.hasOwn(args,k)) bad('queue is exclusive with code, playbook, pipeline and queueing options.');
      }
      return { mode:'queue', action:args.queue, keyParts:['queue',args.queue] };
    }
    if (Object.hasOwn(args,'pipeline')) {
      const parsed = normalizePipelineInvocation(args);
      const op = parsed.command.op;
      if ((op === 'append' || op === 'revise') && (Object.hasOwn(args,'queue_mode') || Object.hasOwn(args,'replace_job_id') || Object.hasOwn(args,'sync_wait_ms'))) {
        bad(`pipeline ${op} is exclusive with queue_mode, replace_job_id and sync_wait_ms.`);
      }
      return parsed;
    }
    return normalizeRunScriptInvocation(args);
  }
  const props = schema.properties ?? {};
  for (const k of schema.required??[]) if (!Object.hasOwn(args,k)) bad('Missing argument: '+k);
  for (const [k,v] of Object.entries(args)) {
    const s = Object.hasOwn(props, k) ? props[k] : undefined;
    if (!s) bad('Invalid argument: '+k);
    if (typeof s.type==='string') {
      if (s.type==='integer') { if (typeof v !== 'number' || !Number.isSafeInteger(v)) bad('Invalid argument: '+k); }
      else if (s.type==='object') { if (!isRecord(v)) bad('Invalid argument: '+k); }
      else if (s.type==='array') { if (!Array.isArray(v)) bad('Invalid argument: '+k); }
      else if (typeof v!==s.type) bad('Invalid argument: '+k);
    }
    if (s.minimum!==undefined && (typeof v !== 'number' || v<s.minimum)) bad('Invalid argument: '+k);
    if (s.maximum!==undefined && (typeof v !== 'number' || v>s.maximum)) bad('Invalid argument: '+k);
    if (s.minLength!==undefined && (typeof v !== 'string' || v.length<s.minLength)) bad('Invalid argument: '+k);
    if (s.maxLength!==undefined && (typeof v !== 'string' || v.length>s.maxLength)) bad('Invalid argument: '+k);
    if (Array.isArray(s.enum) && !s.enum.includes(v)) bad('Invalid argument: '+k);
  }
  if (args.job_id!==undefined && args.plan_id!==undefined) bad('Specify job_id or plan_id, not both.');
  return null;
}

export function buildJobReceiptTrace(
  jobId: string,
  planId: string | null,
  result: Record<string, unknown> | null | undefined,
): TraceRecordInput {
  const state = typeof result?.state === 'string' ? result.state : null;
  const effects = typeof result?.effects === 'string' ? result.effects : null;
  const proof = classifyReceipt(result ?? {});
  const unknown = effects === FX.UNKNOWN || proof.isUnknown;
  const level: TraceLevel = unknown || state === J.ERROR ? 'error' : state === J.STOPPED ? 'warn' : 'info';
  const errObj = result?.error && typeof result.error === 'object' ? (result.error as Record<string, unknown>) : null;
  const retObj = result?.returned && typeof result.returned === 'object' ? (result.returned as Record<string, unknown>) : null;
  const reason =
    (typeof result?.reason === 'string' && result.reason) ||
    (typeof errObj?.code === 'string' && errObj.code) ||
    (typeof retObj?.reason === 'string' && retObj.reason) ||
    null;
  const ms = typeof result?.elapsed_ms === 'number' ? result.elapsed_ms : null;
  return {
    cat: unknown ? 'txn' : 'queue',
    event: 'job_finished',
    level,
    job_id: jobId,
    plan_id: planId,
    ms,
    ok: state === J.OK && !unknown,
    reason,
    urgent: unknown,
    detail: {
      ...(state ? { state } : {}),
      ...(effects ? { effects } : {}),
      ...(typeof result?.api_calls === 'number' ? { api_calls: result.api_calls } : {}),
    },
  };
}

export function buildCompletedJobMetricArgs(opts: {
  jobId: string;
  jobCapCounts: ReadonlyMap<string, number>;
  jobTopIssue: string | null;
  result: ActionReceipt;
  phases: UnknownRecord;
  invocationMode: unknown;
  scriptSourceChars: number;
  synced: boolean | undefined;
  startedAt: number | null | undefined;
  firstInput: boolean;
  countError: boolean;
}): {
  recordJobArgs: {
    jobId: string;
    effects: string | null;
    topCap: string | null;
    issue: string | null;
    prewarmOutcome: unknown;
    phases: { fork_to_ready_ms: unknown; first_rpc_ms: unknown; worker_init_ms: unknown };
    sourceMode: string;
    scriptSourceChars: number;
    stderrGeneratedChars: number;
    returnedCharsSent: number;
    returnedBytesSent: number;
    synced: boolean | undefined;
    elapsedMs: number;
    apiCalls: number;
    truncated: unknown;
    state: unknown;
    hadInput: boolean;
    countError: boolean;
  };
  modeStr: string;
} {
  let topCap: string | null = null;
  let topCapCalls = 0;
  for (const [k, v] of opts.jobCapCounts) {
    if (v > topCapCalls) {
      topCap = k;
      topCapCalls = v;
    }
  }
  const postPlanErrObj = asRecord(opts.result.error);
  const retJson = JSON.stringify(opts.result.returned ?? null);
  const stderrStr = asString(opts.result.stderr) ?? '';
  const modeStr = asString(opts.invocationMode) ?? 'code';
  return {
    modeStr,
    recordJobArgs: {
      jobId: opts.jobId,
      effects: asString(opts.result.effects) ?? null,
      topCap,
      issue: asString(postPlanErrObj?.code) ?? opts.jobTopIssue ?? null,
      prewarmOutcome: opts.phases.prewarm_outcome ?? opts.result.prewarm_outcome,
      phases: {
        fork_to_ready_ms: opts.phases.fork_to_ready_ms,
        first_rpc_ms: opts.phases.first_rpc_ms,
        worker_init_ms: opts.phases.worker_init_ms,
      },
      sourceMode: modeStr,
      scriptSourceChars: opts.scriptSourceChars,
      stderrGeneratedChars: stderrStr.length,
      returnedCharsSent: retJson.length,
      returnedBytesSent: Buffer.byteLength(retJson, 'utf8'),
      synced: opts.synced,
      elapsedMs: asNumber(opts.result.elapsed_ms) ?? Date.now() - (opts.startedAt ?? Date.now()),
      apiCalls: asNumber(opts.result.api_calls) ?? 0,
      truncated: opts.result.truncated,
      state: opts.result.state,
      hadInput: !opts.firstInput,
      countError: opts.countError,
    },
  };
}
