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
import { DiagnosticLedger, classifyDiagnosticRow, readDiagnosticRows, renderDiagnosticRows } from '../runner/index.js';

export function isZeroTruncated(truncated: any): boolean {
  return Boolean(
    truncated &&
      typeof truncated === 'object' &&
      !Array.isArray(truncated) &&
      Object.values(truncated).every((v) => v === 0)
  );
}

export const isEvidenceRecord = (value: any): value is Record<string, any> => value && typeof value === 'object' && !Array.isArray(value);
export function hasExactEvidence(records: any[], evidence: any): boolean {
  if (!isEvidenceRecord(evidence)) return false;
  const fields=Object.entries(evidence);
  return fields.length>0 && records.some(record=>isEvidenceRecord(record) &&
    fields.every(([key,value])=>Object.hasOwn(record,key) && isDeepStrictEqual(record[key],value)));
}

export function projectCompactReceipt(receipt: any, explicitFlag?: boolean, records?: any[] | null) {
  const out={...receipt};
  delete out.compactEligible;
  // Only legacy/injected runners or a pruned event still carry text alone.
  const legacy=records ? null : new DiagnosticLedger(LIMITS.STDERR_MAX_CHARS);
  const diagnostics=[];
  let hasHard=false, allSoft=true, hasDiagnostics=false;
  for (const row of records ?? readDiagnosticRows(receipt)) {
    const classification=classifyDiagnosticRow(row);
    if (classification==='clean') continue;
    hasDiagnostics=true;
    hasHard ||= classification==='hard';
    allSoft &&= classification==='soft';
    if (legacy) legacy.add(row,null,{classification});
    else diagnostics.push(row);
  }
  if (legacy?.omitted) hasHard=true;
  const ret=receipt.returned;
  const returnedEvidence=[ret,ret?.first_blocker,ret?.firstBlocker,ret?.escalation,ret?.escalation?.first_blocker];
  const visible=(legacy?.records() ?? diagnostics).filter(row=>!hasExactEvidence(returnedEvidence,row));
  if (visible.length) out.stderr=renderDiagnosticRows(visible);
  else delete out.stderr;
  const bp=receipt.body_progress;
  if (bp?.first_blocker && (hasExactEvidence(returnedEvidence,bp.first_blocker) || hasExactEvidence(visible,bp.first_blocker))) {
    const {first_blocker,...rest}=bp;
    if (Object.keys(rest).length) out.body_progress=rest;
    else delete out.body_progress;
  }

  // The worker already budgets the return as JSON. Keep its structure, including
  // real worker omissions; a preview could not restore omitted evidence anyway.
  const softOnly=hasDiagnostics && allSoft && !hasHard;
  const partial=receipt.effects===FX.PARTIAL && (softOnly || explicitFlag===true);
  if (receipt.state!==J.OK || receipt.error || receipt.unconfirmed || hasHard ||
      (receipt.truncated && !isZeroTruncated(receipt.truncated)) ||
      (explicitFlag===false && !softOnly) ||
      (receipt.effects!==FX.CONFIRMED && !partial) ||
      (bp && (!partial || bp.unconfirmed?.length || bp.effects===FX.UNKNOWN || bp.first_blocker || bp.confirmedBlocks!==undefined))) {
    return out;
  }
  if (!out.stdout) delete out.stdout;
  if (isZeroTruncated(out.truncated)) delete out.truncated;
  return out;
}

export function compactBoundedArray(list: any, maxItems = 8) {
  if (!Array.isArray(list) || list.length <= maxItems) return list;
  return { count: list.length, sample: list.slice(0, Math.min(4, maxItems)) };
}

export function buildCompactBodyProgress(detail: any, runnerProgress?: any) {
  if (!detail && !runnerProgress) return null;
  if (detail && typeof detail === 'object') {
    const out = { ...detail };
    if (Array.isArray(out.unconfirmed) && out.unconfirmed.length > 8) {
      out.unconfirmed = compactBoundedArray(out.unconfirmed, 8);
    }
    if (Array.isArray(out.remaining) && out.remaining.length > 8) {
      out.remaining = compactBoundedArray(out.remaining, 8);
    }
    if (runnerProgress) {
      if (runnerProgress.confirmed && out.confirmedProgress === undefined && out.confirmed === undefined) {
        out.confirmed = runnerProgress.confirmed;
      }
      if (runnerProgress.remaining !== undefined && out.remaining === undefined) {
        out.remaining = runnerProgress.remaining;
      }
      if (runnerProgress.first_blocker && out.first_blocker === undefined) {
        out.first_blocker = runnerProgress.first_blocker;
      }
      if (runnerProgress.unconfirmed?.length && out.unconfirmed === undefined) {
        out.unconfirmed = runnerProgress.unconfirmed;
      }
    }
    return out;
  }
  if (!runnerProgress) return null;
  if (!runnerProgress.first_blocker && !runnerProgress.unconfirmed?.length && runnerProgress.remaining === undefined) {
    return null;
  }
  return {
    ...(runnerProgress.confirmed && { confirmed: runnerProgress.confirmed }),
    ...(runnerProgress.remaining !== undefined && { remaining: runnerProgress.remaining }),
    ...(runnerProgress.first_blocker && { first_blocker: runnerProgress.first_blocker }),
    ...(runnerProgress.unconfirmed?.length && {
      unconfirmed: runnerProgress.unconfirmed,
      ...(runnerProgress.unconfirmed_count > runnerProgress.unconfirmed.length && {
        unconfirmed_count: runnerProgress.unconfirmed_count,
      }),
    }),
  };
}

export function summarizeProgressMetrics(bodyProgress: any, runnerProgress?: any) {
  const confirmedSrc = bodyProgress?.confirmed ?? bodyProgress?.confirmedProgress ?? runnerProgress?.confirmed ?? null;
  let confirmedUnits = 0;
  if (confirmedSrc && typeof confirmedSrc === 'object') {
    for (const v of Object.values(confirmedSrc)) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) confirmedUnits += v;
    }
  } else if (typeof bodyProgress?.confirmedBlocks === 'number' && Number.isFinite(bodyProgress.confirmedBlocks)) {
    confirmedUnits += bodyProgress.confirmedBlocks;
  }
  const blocker = bodyProgress?.first_blocker ?? runnerProgress?.first_blocker ?? null;
  const firstBlockerCode = blocker?.code ?? blocker?.reason ?? blocker?.status ?? null;
  const unconfirmed = bodyProgress?.unconfirmed ?? runnerProgress?.unconfirmed ?? null;
  const unconfirmedCount = runnerProgress?.unconfirmed_count ??
    (Array.isArray(unconfirmed) ? unconfirmed.length : (unconfirmed && typeof unconfirmed.count === 'number' ? unconfirmed.count : (unconfirmed ? 1 : 0)));
  return { confirmedUnits, firstBlockerCode, unconfirmedCount };
}

export function classifyCapabilityOutcome(result: any) {
  if (!result || typeof result !== 'object') return null;
  const proof=planWriteProof(result);
  const blocked = result.status === 'blocked' || result.reached === false;
  const partial = proof.isPartial || result.partial === true;
  const hasUnconfirmed = Array.isArray(result.unconfirmed)
    ? result.unconfirmed.length > 0
    : Boolean(result.unconfirmed);
  const knownRejected = proof.isRejected || Boolean(!proof.isUnknown && result.confirmed === false &&
    result.effects === FX.CONFIRMED && !hasUnconfirmed);
  const unconfirmed =
    proof.isUnknown ||
    (result.confirmed === false && result.effects == null && !proof.isNotSent && !knownRejected) ||
    hasUnconfirmed;
  if (!blocked && !partial && !unconfirmed && !knownRejected) return null;
  return { blocked, partial, unconfirmed, knownRejected };
}

export const navigationPhases = (timing: any) => timing ? { search_ms: timing.searchMs, exec_ms: timing.execMs } : {};

export function planWriteProof(receipt: any, code?: string | null) {
  const dispatch=receipt?.dispatch ?? (receipt?.status==='unconfirmed' ? 'sent' : undefined);
  return classifyReceipt({ ...receipt,dispatch,...(code==='WRITE_FENCE' && { reason:'write_fence' }) });
}

export function recordPlanWrite(checkpoint: any, receipt: any, bodyCalled: boolean, code?: string | null, mutationRecord?: any) {
  const proof=planWriteProof(receipt,code);
  const mayHaveDispatched=bodyCalled && receipt?.wholeCallNotSent!==true;
  checkpoint.unresolvedDispatch ||= proof.isUnknown || code===E.UNCONFIRMED_EFFECT && bodyCalled;
  checkpoint.dispatched ||= bodyCalled && (proof.isUnknown || mutationRecord?.hasConfirmedMutation()) ||
    mayHaveDispatched && (proof.isPartial || !proof.isNotSent);
  checkpoint.reflexPaused=proof.isReflexPause;
  checkpoint.effects=mergeEffects(checkpoint.effects,receipt?.effects);
  if (!proof.canContinue) return;
  for (const key of ['broken','placed','opened']) {
    const count=receipt?.edits?.[key] ?? receipt?.[key];
    if (count===true || Number.isFinite(count) && count>0) {
      checkpoint.spentEdits[key]+=Number(count);
      // The final action may be notSent after earlier edits in the same call.
      checkpoint.dispatched ||= mayHaveDispatched;
    }
  }
}

export function extractCapSubAction(cap: string, args: any): string | null {
  const a = args && typeof args === 'object' ? args : {};
  switch (cap) {
    case 'mc.use':
      if (a.via === 'entity') return 'entity';
      if (a.via === 'held') return `held:${a.gesture ?? 'tap'}`;
      if (a.via === 'block') {
        if (a.want?.window) return 'block:window';
        if (a.want?.portalFrame || a.want?.ignite) return 'block:ignite';
        if (a.want?.block) return 'block:place';
        return a.posture === 'sneak' ? 'block:sneak' : 'block:use';
      }
      return a.via ? String(a.via) : null;
    case 'mc.window': return a.action ? String(a.action) : null;
    case 'mc.move': {
      const route = a.route === 'safe' || a.route === 'wilderness' ? a.route : 'wilderness';
      const kind = a.entityId != null ? 'entity' : (a.awayFrom ? 'away' : (a.near ? 'near' : 'to'));
      return `${route}:${kind}`;
    }
    case 'mc.observe': return a.what ? String(a.what) : 'state';
    case 'mc.find': return a.kind ? String(a.kind) : null;
    case 'mc.wait': return a.until ? `until:${a.until}` : 'delay';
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

export function normalizeReconnectConfig(reconnect: any) {
  if (!reconnect) return null;
  if (reconnect === true) return { maxAttempts: 3, baseDelayMs: 500, maxDelayMs: 5000 };
  if (typeof reconnect === 'object') {
    const maxAttempts = Number.isSafeInteger(reconnect.maxAttempts) ? Math.max(0, reconnect.maxAttempts) : 3;
    const baseDelayMs = Number.isFinite(reconnect.baseDelayMs) ? Math.max(0, reconnect.baseDelayMs) : 500;
    const maxDelayMs = Number.isFinite(reconnect.maxDelayMs) ? Math.max(baseDelayMs, reconnect.maxDelayMs) : 5000;
    return maxAttempts > 0 ? { maxAttempts, baseDelayMs, maxDelayMs } : null;
  }
  return null;
}

export const capabilities=new Map(SCRIPT_CAPABILITIES.map(c=>[c.id,c]));
export const bad = (message: string): never => { throw new ContractError(E.BAD_ARGUMENT, message); };

export function listPlaybookSummaries() {
  return PLAYBOOK_CATALOG.map((spec: any) => ({
    id: spec.id,
    summary: spec.summary,
  }));
}

export function checkArgs(name: string, args: any) {
  const tool=getMcpTool(name);
  if (!tool) throw new ContractError(E.API_UNKNOWN,'Unknown tool: '+name);
  const schema: any = tool.inputSchema;
  if (!args || typeof args!=='object' || Array.isArray(args)) bad('Expected a tool argument object.');
  if (name==='run_script') {
    const allowed=new Set(Object.keys(schema.properties??{}));
    if (typeof args.request_id!=='string' || args.request_id.length<1) {
      if (!Object.hasOwn(args,'request_id')) bad('Missing argument: request_id');
      bad('Invalid argument: request_id');
    }
    for (const [k,v] of Object.entries(args) as [string, any][]) {
      if (!allowed.has(k)) bad('Invalid argument: '+k);
      if (k==='processed_after' || k==='state_rev') {
        if (!Number.isSafeInteger(v) || v<0) bad('Invalid argument: '+k);
      } else if (k==='full_state') {
        if (typeof v!=='boolean') bad('Invalid argument: '+k);
      } else if (k==='intent') {
        if (typeof v!=='string' || v.length>120) bad('Invalid argument: intent');
      } else if (k==='reason') {
        if (typeof v!=='string' || v.length>160) bad('Invalid argument: reason');
      } else if (k==='queue') {
        if (v!=='resume' && v!=='clear') bad('Invalid argument: queue');
      }
    }
    if (Object.hasOwn(args,'queue')) {
      for (const k of ['code','playbook','params','version','pipeline']) {
        if (Object.hasOwn(args,k)) bad('queue is exclusive with code, playbook and pipeline arguments.');
      }
      return { mode:'queue', action:args.queue, keyParts:['queue',args.queue] };
    }
    return Object.hasOwn(args,'pipeline') ? normalizePipelineInvocation(args) : normalizeRunScriptInvocation(args);
  }
  for (const k of schema.required??[]) if (!Object.hasOwn(args,k)) bad('Missing argument: '+k);
  for (const [k,v] of Object.entries(args) as [string, any][]) {
    const s=Object.hasOwn(schema.properties,k) && schema.properties[k];
    if (!s) bad('Invalid argument: '+k);
    if (typeof s.type==='string') {
      if (s.type==='integer') { if (!Number.isSafeInteger(v)) bad('Invalid argument: '+k); }
      else if (s.type==='object') { if (!v || typeof v!=='object' || Array.isArray(v)) bad('Invalid argument: '+k); }
      else if (s.type==='array') { if (!Array.isArray(v)) bad('Invalid argument: '+k); }
      else if (typeof v!==s.type) bad('Invalid argument: '+k);
    }
    if (s.minimum!==undefined && v<s.minimum) bad('Invalid argument: '+k);
    if (s.maximum!==undefined && v>s.maximum) bad('Invalid argument: '+k);
    if (s.minLength!==undefined && (v==null || v.length<s.minLength)) bad('Invalid argument: '+k);
    if (s.maxLength!==undefined && (v==null || v.length>s.maxLength)) bad('Invalid argument: '+k);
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
