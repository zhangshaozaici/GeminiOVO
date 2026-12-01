import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { API_VERSION, PROTOCOL_VERSION, LIMITS, CONNECTION_STATES as C, JOB_STATES as J, PLAN_STATES as P,
  EFFECT_CERTAINTY as FX, ERROR_CODES as E, ContractError, normalizeError, mergeEffects, classifyReceipt, PLAYBOOK_CATALOG,
  SCRIPT_CAPABILITIES, getMcpTool, normalizeRunScriptInvocation, isValidPoint, toCellKey, toRegionKey,
  checkPipelineTail, mapPipelineRefs, normalizePipelineExpect, normalizePipelineInvocation, DEFAULT_DEFENSIVE_EDIT_ALLOWANCE,
  searchSurvivalKnowledge } from '../contracts/index.js';
import { CommandPolicy, OwnerRegistry } from '../policy/index.js';
import { BodyPort, MineflayerAdapter, ReflexScheduler } from '../body/index.js';
import { AUTONOMY_TIERS, FATAL_HAZARDS, StopLatch } from '../body/autonomy-stack.js';
import { ScriptRunner, DiagnosticLedger, classifyDiagnosticRow, readDiagnosticRows, renderDiagnosticRows } from '../runner/index.js';
import { ActionArbiter, REVOKE_REASONS, withMutationEvidence } from './action-arbiter.js';
import { EventLog, isAttentionEvent } from './event-log.js';
import { MetricsTracker, estimateTokens } from './metrics-tracker.js';
import { MissionSupervisor, buildStallFingerprint } from './mission-supervisor.js';
import { MemoryStore, resolveWorldKey } from './memory-store.js';
import { ProjectManager } from './project-manager.js';
import {
  OwnerChatController,
  classifyOwnerOrder,
  DEFAULT_OWNER_ACK_COOLDOWN_MS,
} from './owner-chat.js';
import { RuntimeStateTracker } from './runtime-state-tracker.js';

const MAX_COMPLETED_JOBS = 200;
const MAX_REQUESTS = 500;
const MAX_DELIVERED_JOBS = 500;
const MAX_REPLIED_QUERY_SEQS = 512;
const REFLEX_FAST_SETTLE_MS = 250;
const BODY_RESERVATION_MS = 30_000;
const PERMANENT_DISCONNECT_RE = /auth|ban|banned|duplicate|already logged|version|mismatch|whitelist|kick/i;

function isZeroTruncated(truncated) {
  return Boolean(
    truncated &&
      typeof truncated === 'object' &&
      !Array.isArray(truncated) &&
      Object.values(truncated).every((v) => v === 0)
  );
}

const isEvidenceRecord=value=>value && typeof value==='object' && !Array.isArray(value);
function hasExactEvidence(records, evidence) {
  if (!isEvidenceRecord(evidence)) return false;
  const fields=Object.entries(evidence);
  return fields.length>0 && records.some(record=>isEvidenceRecord(record) &&
    fields.every(([key,value])=>Object.hasOwn(record,key) && isDeepStrictEqual(record[key],value)));
}

function projectCompactReceipt(receipt, explicitFlag, records) {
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

function compactBoundedArray(list, maxItems = 8) {
  if (!Array.isArray(list) || list.length <= maxItems) return list;
  return { count: list.length, sample: list.slice(0, Math.min(4, maxItems)) };
}

function buildCompactBodyProgress(detail, runnerProgress) {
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

function summarizeProgressMetrics(bodyProgress, runnerProgress) {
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

function classifyCapabilityOutcome(result) {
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

const navigationPhases=timing=>timing ? { search_ms:timing.searchMs,exec_ms:timing.execMs } : {};

function planWriteProof(receipt, code) {
  const dispatch=receipt?.dispatch ?? (receipt?.status==='unconfirmed' ? 'sent' : undefined);
  return classifyReceipt({ ...receipt,dispatch,...(code==='WRITE_FENCE' && { reason:'write_fence' }) });
}

function recordPlanWrite(checkpoint, receipt, bodyCalled, code, mutationRecord) {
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

function extractCapSubAction(cap, args) {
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

function normalizeReconnectConfig(reconnect) {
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

const capabilities=new Map(SCRIPT_CAPABILITIES.map(c=>[c.id,c]));
const bad=message=>{ throw new ContractError(E.BAD_ARGUMENT,message); };

function listPlaybookSummaries() {
  return PLAYBOOK_CATALOG.map((spec) => ({
    id: spec.id,
    summary: spec.summary,
  }));
}

function checkArgs(name,args) {
  const tool=getMcpTool(name);
  if (!tool) throw new ContractError(E.API_UNKNOWN,'Unknown tool: '+name);
  const schema=tool.inputSchema;
  if (!args || typeof args!=='object' || Array.isArray(args)) bad('Expected a tool argument object.');
  if (name==='run_script') {
    const allowed=new Set(Object.keys(schema.properties??{}));
    if (typeof args.request_id!=='string' || args.request_id.length<1) {
      if (!Object.hasOwn(args,'request_id')) bad('Missing argument: request_id');
      bad('Invalid argument: request_id');
    }
    for (const [k,v] of Object.entries(args)) {
      if (!allowed.has(k)) bad('Invalid argument: '+k);
      if (k==='processed_after' || k==='state_rev') {
        if (!Number.isSafeInteger(v) || v<0) bad('Invalid argument: '+k);
      } else if (k==='full_state') {
        if (typeof v!=='boolean') bad('Invalid argument: '+k);
      }
    }
    return Object.hasOwn(args,'pipeline') ? normalizePipelineInvocation(args) : normalizeRunScriptInvocation(args);
  }
  for (const k of schema.required??[]) if (!Object.hasOwn(args,k)) bad('Missing argument: '+k);
  for (const [k,v] of Object.entries(args)) {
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
export class DaemonCore {
  constructor({ body=new MineflayerAdapter(),runner=new ScriptRunner(), commandPolicy=new CommandPolicy(),
    owners=new OwnerRegistry(),profiles=['local'],profileMeta=null,resolveProfileServices=null,reconnect=false,
    syncWaitMs=LIMITS.RUN_SCRIPT_SYNC_WAIT_MS,reflexAdmissionWaitMs=REFLEX_FAST_SETTLE_MS,bodyReservationMs=BODY_RESERVATION_MS,
    eventLog=new EventLog(),cleanupMs, metricsPath=null, metrics,
    desktopCompact=false, ownerAck=true, ownerAckCooldownMs=DEFAULT_OWNER_ACK_COOLDOWN_MS,
    ambientChat=true, ambientCooldownMs, ownerAwayThresholdMs,
    playbookOverrideDir, overrideDir,
    memoryDir=process.env.GEMINI_OVO_MEMORY_DIR ?? null, memoryStore=null }={}) {
    const profileSet=profiles instanceof Map ? new Set(profiles.keys()) : new Set(profiles);
    const resolvedMeta=profileMeta ?? (profiles instanceof Map ? profiles : null);
    Object.assign(this,{ body,runner,commandPolicy,owners,profiles:profileSet,profileMeta:resolvedMeta,resolveProfileServices,events:eventLog });
    this.desktopCompact=Boolean(desktopCompact);
    this.playbookOverrideDir=playbookOverrideDir ?? overrideDir ?? process.env.GEMINI_OVO_PLAYBOOK_OVERRIDE_DIR ?? undefined;
    this.ownerAck=ownerAck!==false;
    this.ownerAckCooldownMs=Number.isFinite(ownerAckCooldownMs) && ownerAckCooldownMs>=0 ? ownerAckCooldownMs : DEFAULT_OWNER_ACK_COOLDOWN_MS;
    this.reflexAdmissionWaitMs=Number.isFinite(reflexAdmissionWaitMs) && reflexAdmissionWaitMs>=0
      ? Math.min(reflexAdmissionWaitMs,REFLEX_FAST_SETTLE_MS) : REFLEX_FAST_SETTLE_MS;
    this.bodyReservationMs=Number.isFinite(bodyReservationMs) && bodyReservationMs>=0 ? bodyReservationMs : BODY_RESERVATION_MS;
    this._lastIssueReason=null;
    this._lastIssueAt=0;
    this._discardedDropIds=new Map();
    this._combatTrack=null;
    this._repliedQuerySeqs=new Set();
    this.reconnectConfig=normalizeReconnectConfig(reconnect);
    this.syncWaitMs=Math.min(syncWaitMs,LIMITS.RUN_SCRIPT_SYNC_WAIT_MS);
    this.metrics=metrics ?? new MetricsTracker({ metricsPath });
    this.recordPhase=(phase,ms)=>this.metrics.recordPhaseTiming(phase,ms);
    this.recordBodyState=state=>this.metrics.recordBodyState(state);
    this.handoverSince=null;
    this.arbiter=new ActionArbiter(body,{ cleanupMs,onAvailable:()=>this._wakeAdmissionWaiters() });
    this.stopLatch=new StopLatch();
    this.reflex=new ReflexScheduler(0,{ stopLatch:this.stopLatch });
    const stack=this.reflex.stack, isDropBackedOff=stack.isDropBackedOff.bind(stack);
    stack.isDropBackedOff=scope=>{
      const suppressed=isDropBackedOff(scope);
      if (suppressed) this.metrics.recordBackoffSuppression({ reason:'idle_pickup_backoff' });
      return suppressed;
    };
    this.ownerChat=new OwnerChatController({
      getBody:()=>this.body,
      getCommandPolicy:()=>this.commandPolicy,
      getEvents:()=>this.events,
      getStopLatch:()=>this.stopLatch,
      getArbiter:()=>this.arbiter,
      getActiveJob:()=>this.active,
      getActiveMissionProgress:()=>this.missionSupervisor?.getActiveMissionProgress?.() ?? null,
      getProfileMeta:()=>this.profile ? this._getProfileMeta(this.profile) : null,
      getState:()=>this.state,
      getEpoch:()=>this.epoch,
      isClosed:()=>this._closed,
      isDisconnecting:()=>Boolean(this.disconnecting),
      isReflexTransition:()=>Boolean(this._reflexTransition),
      getLastIssue:()=>this._lastIssueReason ? { reason:this._lastIssueReason, at:this._lastIssueAt } : null,
      getBaseAnchor:()=>this.reflex?.getAnchor?.('base') ?? (this.profile ? this._getProfileMeta(this.profile)?.baseAnchor ?? null : null),
      getMetrics:()=>this.metrics,
      getMemoryStore:()=>this.memoryStore,
      getWorldKey:()=>this._activeWorldKey(),
      ownerAck:this.ownerAck,
      ownerAckCooldownMs:this.ownerAckCooldownMs,
      ambientChat,
      ...(ambientCooldownMs!==undefined ? { ambientCooldownMs } : {}),
      ...(ownerAwayThresholdMs!==undefined ? { ownerAwayThresholdMs } : {}),
    });
    this.memoryStore=memoryStore ?? new MemoryStore({ dir:memoryDir });
    this.projectManager=new ProjectManager({
      memoryStore:this.memoryStore,
      events:this.events,
      getStopLatch:()=>this.stopLatch,
      getWorldKey:()=>this._activeWorldKey(),
    });
    this.missionSupervisor=new MissionSupervisor({
      getRunner:()=>this.runner,
      getBody:()=>this.body,
      getMemoryStore:()=>this.memoryStore,
      getWorldKey:()=>this._activeWorldKey(),
      getPolicy:()=>{
        const meta=this.profile ? this._getProfileMeta(this.profile) : null;
        const dim=this._safeBodyDimension();
        return {
          allowAutoDrop:meta?.allowAutoDrop!==undefined ? meta.allowAutoDrop : true,
          keepItems:Array.isArray(meta?.keepItems) ? [...meta.keepItems] : [],
          cheatShortcuts:Boolean(this.commandPolicy?.cheatShortcuts),
          allowDiamondCraft:meta?.allowDiamondCraft===true,
          allowDimensionTravel:meta?.allowDimensionTravel===true,
          ...this._profileHints(),
          ...(this.profile && { worldProfile:this.profile }),
          ...(dim && { dimension:dim }),
        };
      },
      getOverrideDir:()=>this.playbookOverrideDir,
    });
    this.instanceId=randomUUID(); this.epoch=0; this.state=C.OFFLINE;
    this.deliveredJobs=new Set(); this.issuedSyncReceipts=new Map(); this.jobs=new Map(); this.requests=new Map(); this.trackers=new Map(); this.controller=null;
    this.plans=new Map();
    this.processedAfter=new Map();
    this._phaseWaiters=new Set(); this._admissionWaiters=new Set(); this._reconnectTimer=null; this._reconnectAttempts=0; this._closed=false; this._boundBody=null;
    this._activeReflex=null; this._queuedReflex=null; this._reflexTransition=null;
    this._bodyReadiness=null; this._bodyReadinessReason=null;
    this.onDrop=(pkt={})=>{
      if (pkt.epoch!==undefined && pkt.epoch!==this.epoch) return;
      const discarded=this._discardedDropIds.has(pkt.entityId) || pkt.recollected===true;
      if (pkt.epoch===this.epoch && this.state===C.READY) this.ownerChat.handleDrop(pkt,{ discarded });
      if (pkt.type==='collect' && pkt.self!==false) {
        const count=Number.isFinite(pkt.count) && pkt.count>0 ? pkt.count : 1;
        this.metrics.recordLootCollection({ dropCollected:count, dropEvents:1 });
        if (discarded) {
          if (pkt.entityId!=null) this._discardedDropIds.delete(pkt.entityId);
          this.metrics.recordRecollectedJunk({ count, events:1 });
        }
      }
    };
    this.onEquipmentChange=()=>{
      const track=this._combatTrack;
      if (!track) return;
      const curHand=this._safeHandItem();
      if (curHand!==track.lastHand) {
        track.lastHand=curHand;
        track.swaps+=1;
      }
    };
    this.onServerInventory=pkt=>{
      this.onEquipmentChange();
      if (pkt?.epoch===this.epoch && this.state===C.READY) {
        this.ownerChat.handleInventory();
        this._checkProjectWait();
      }
    };
    this.onChat=msg=>{
      if ((this.state!==C.READY && this.state!==C.SPAWNING) || this.disconnecting || this._closed || msg.epoch!==this.epoch) return;
      const role=typeof this.owners.getRole==='function'
        ? this.owners.getRole(msg)
        : (this.owners.isOwner(msg) ? 'owner' : 'stranger');
      const text=String(msg.text ?? '');
      if (role!=='owner') {
        const social=this.state===C.READY
          ? this.ownerChat.handleSocialChat(msg,{ role,memoryStore:this.memoryStore,worldKey:this._activeWorldKey() })
          : null;
        this.events.append('chat',{
          name:msg.name,
          text,
          role,
          ...(msg.whisper && { channel:'whisper' }),
          ...(social?.decision && { social_decision:social.decision }),
        },{ noise:true,foldKey:JSON.stringify(['chat',msg.name,msg.text]) });
        this._checkProjectWait({ name:msg.name,text });
        return;
      }
      const order=classifyOwnerOrder(text);
      if (order==='stop') {
        const event=this.events.append('query',{ name:msg.name,text,local_acked:false,owner_intent:order });
        this._executeLocalOwnerHalt(event,msg);
        return;
      }
      if (!order) this.metrics.recordCompanionChat({ kind:'non_directive',duringJob:Boolean(this.active && !this.active.stopping && !this.active.yieldRequested) });
      this.ownerChat.handleOwnerOffer(msg);
      const prep=this.ownerChat.prepareOwnerQuery(msg,{ epoch:msg.epoch, isSpawning:this.state===C.SPAWNING, order });
      const localAnswered=Boolean(prep.local_acked && (prep.answered ?? prep.local_answered ?? (prep.kind==='tier1')));
      const event=this.events.append('query',{
        name:msg.name,
        text,
        ...(order && { owner_intent:order }),
        local_acked:Boolean(prep.local_acked),
        local_answered:localAnswered,
        ...(prep.tier1Answered && { local_answer_pending:true }),
        ...(prep.local_ack_text ? { local_ack_text:prep.local_ack_text } : {}),
      });
      this.ownerChat.afterQueryAppended(event,msg,prep);
      if (!order) this._checkProjectWait({ name:msg.name,text });
      if (order==='directive') {
        this._wakeAdmissionWaiters();
        if (this.active) this._requestOwnerSoftYield(this.active,event,msg);
      }
    };
    this.onVitalTrapped=(evt={})=>{
      if (evt.epoch!==this.epoch || this.state!==C.READY || this.disconnecting || this._closed) return;
      this.events.append('vital_trapped',{
        hazard:evt.hazard ?? 'drowning',
        ...(evt.oxygen!=null && { oxygen:evt.oxygen }),
        ...(isValidPoint(evt.pos) && { pos:{ x:evt.pos.x, y:evt.pos.y, z:evt.pos.z } }),
      },{ noise:false });
    };
    this.onReadiness=(e={})=>{
      const { epoch }=e;
      if (epoch!==undefined && epoch!==this.epoch) return;
      if (this.state!==C.READY || this.disconnecting || this._closed) return;
      const raw=String(e.state ?? e.readiness ?? '').trim();
      if (!raw) return;
      const next=raw==='ready/recovering' || raw==='recovering'
        ? 'ready/recovering'
        : (raw==='ready/available' || raw==='available' ? 'ready/available' : null);
      if (!next) return;
      const reason=typeof e.reason==='string' && e.reason.trim() ? e.reason.trim() : null;
      const changed=this._bodyReadiness!==next || this._bodyReadinessReason!==reason;
      this._bodyReadiness=next;
      this._bodyReadinessReason=reason;
      if (changed) {
        this.events.append('readiness',{
          state:next,
          connectionEpoch:this.epoch,
          ...(reason ? { reason } : {}),
        },{ noise:true, foldKey:JSON.stringify(['readiness',next,reason]) });
      }
      if (next==='ready/available') this._wakeAdmissionWaiters();
    };
    this.onLifecycle=(e={})=>{
      const { epoch,type }=e;
      if (epoch!==this.epoch || this.state===C.OFFLINE || this.disconnecting) return;
      if (type==='readiness') { this.onReadiness(e); return; }
      if (['end','error','kicked'].includes(type)) {
        if (this._canTransientReconnect(type,e)) { this._scheduleTransientReconnect(); return; }
        this.disconnect().catch(()=>{}); return;
      }
      if (['death','respawn','dimension'].includes(type)) {
        this.stopLatch.onLifecycle(type);
        this._clearWorkAndReturnIntent(type);
        this.bumpEpoch(type); this.setPhase(C.SPAWNING);
        if (type==='dimension' && e.dimension) this._syncDimension(e.dimension);
        this.events.append(type,{ connectionEpoch:this.epoch,...(e.dimension?{ dimension:e.dimension }:{}) },{ noise:false });
        const next=this.epoch;
        const lease=this.arbiter.lease;
        const paused=this.arbiter.pausedLease;
        const cleanup=Promise.all([
          this.active && this.cancel(this.active,{ reason:REVOKE_REASONS.STALE }),
          lease && this.arbiter.revoke(lease,{ reason:REVOKE_REASONS.STALE }),
          paused && paused!==lease && this.arbiter.revoke(paused,{ reason:REVOKE_REASONS.STALE }),
        ]);
        if (type==='death') { cleanup.catch(()=>{}); return; }
        Promise.all([cleanup,Promise.resolve().then(()=>this.body.waitForSpawn(next))]).then(()=>{
          if (this.epoch!==next || this.state!==C.SPAWNING) return;
          if (this.arbiter.dirty) return this.disconnect();
          this.setPhase(C.READY);
        }).catch(()=>{ if (this.epoch===next) this.disconnect().catch(()=>{}); });
      }
    };
    this.onNoise=(evt={})=>{
      const { epoch,type,text }=evt;
      if (epoch===this.epoch && this.state===C.READY) {
        this.events.append(type,{ text },{ noise:true,foldKey:type });
        this.ownerChat.handleEnvironment(evt);
        this._checkProjectWait();
      }
    };
    this.onReflex=intents=>this.runReflex(intents).catch(err=>{
      if (intents?.epoch===this.epoch) {
        const parsed=this._parseReflexProposal(intents);
        const target=parsed?.target ?? parsed?.args?.target ?? parsed?.targetId;
        this.events.append('reflex',{
          ...(parsed?.id && { action:parsed.id }),
          ...(parsed?.tier!=null && { tier:parsed.tier }),
          ...(parsed?.hazard && { hazard:parsed.hazard }),
          ...(target!=null && { target }),
          outcome:'error',
          error:normalizeError(err),
        });
      }
    });
    this._bindBody(body);
  }
  _isForegroundReserved() {
    return Boolean(
      this.active ||
      (this.arbiter.lease && this.arbiter.lease.tier <= AUTONOMY_TIERS.COGNITIVE_TASK) ||
      (this.arbiter.pausedLease && this.arbiter.pausedLease.tier <= AUTONOMY_TIERS.COGNITIVE_TASK) ||
      this._reflexTransition?.source === 'run_script'
    );
  }

  _bindBodyAutonomy(body = this.body) {
    body?.bindAutonomyStack?.(this.reflex.stack, this.stopLatch, {
      arbiter: this.arbiter,
      isForegroundActive: () => this._isForegroundReserved(),
    });
  }

  _cancelPendingOwnerAcks(opts = {}) {
    this.ownerChat?.cancelPendingAcks?.(opts);
  }

  _rememberRepliedQuery(seq) {
    if (!Number.isSafeInteger(seq) || seq < 1) return;
    this._repliedQuerySeqs.delete(seq);
    this._repliedQuerySeqs.add(seq);
    while (this._repliedQuerySeqs.size > MAX_REPLIED_QUERY_SEQS) {
      this._repliedQuerySeqs.delete(this._repliedQuerySeqs.values().next().value);
    }
  }

  _resumeAutonomy() {
    this.stopLatch.resumeAutonomy?.();
    this.body?.resumeAutonomy?.();
    this.body?.driver?.stopLatch?.resumeAutonomy?.();
  }

  _syncStopLatch(method, now = Date.now(), meta) {
    const gen = method ? this.stopLatch[method](now, meta) : this.stopLatch.stopGeneration;
    this.body?.setStopGeneration?.(gen, now);
    return gen;
  }

  _wakeAdmissionWaiters() {
    for (const wake of [...this._admissionWaiters]) wake();
  }

  _executeLocalOwnerHalt(event, msg = {}) {
    const now = Date.now();
    const querySeq = event?.seq ?? null;
    const gen = this._syncStopLatch('stop', now, { origin: 'owner_chat', querySeq });
    for (const plan of this.plans.values()) this._cancelPlan(plan);
    this.handoverSince = null;
    this.recordBodyState('stopped');
    this._clearWorkAndReturnIntent('owner_halt');
    this._cancelPendingOwnerAcks({ clearAll: true });
    this._wakeAdmissionWaiters();

    const activeLease = this.arbiter.lease;
    const pausedLease = this.arbiter.pausedLease;
    if (this.active) {
      this.cancel(this.active,{ reason:REVOKE_REASONS.STOPPED }).catch(() => {});
    }
    if (activeLease && activeLease !== this.active?.lease) {
      this.arbiter.revoke(activeLease,{ reason:REVOKE_REASONS.STOPPED }).catch(() => {});
    }
    if (pausedLease && pausedLease !== activeLease && pausedLease !== this.active?.lease) {
      this.arbiter.revoke(pausedLease,{ reason:REVOKE_REASONS.STOPPED }).catch(() => {});
    }
    if (!this.active && !activeLease && !pausedLease && this.state === C.READY && !this.arbiter.dirty) {
      Promise.resolve().then(() => this.body?.stopControls?.()).catch(() => {});
    }

    this.events.append('owner_halt', {
      ...(querySeq != null ? { query_seq: querySeq } : {}),
      name: msg?.name ?? event?.name ?? null,
      text: event?.text ?? String(msg?.text ?? ''),
      stop_generation: gen,
    }, { noise: false });
    return gen;
  }

  _unbindBody() {
    if (!this._boundBody) return;
    this._boundBody.off('chat',this.onChat);
    this._boundBody.off('lifecycle',this.onLifecycle);
    this._boundBody.off?.('readiness',this.onReadiness);
    this._boundBody.off('environment',this.onNoise);
    this._boundBody.off('reflex',this.onReflex);
    this._boundBody.off?.('vital_trapped',this.onVitalTrapped);
    this._boundBody.off?.('drop',this.onDrop);
    this._boundBody.off?.('serverInventory',this.onServerInventory);
    this._boundBody.off?.('serverEquipment',this.onEquipmentChange);
    this._boundBody=null;
  }
  _bindBody(body) {
    if (!body || this._boundBody===body) return;
    this._unbindBody();
    this._boundBody=body;
    this.body=body;
    this.arbiter.body=body;
    this.body?.bindFallWaterArbiter?.(this.arbiter,this.stopLatch,{
      onPreempt:(ctx={})=>{
        if (ctx.epoch!==undefined && ctx.epoch!==this.epoch) return false;
        const lease=this.arbiter.lease;
        if (!lease || lease.nonPreemptible || lease.signal.aborted) return false;
        if (!this.arbiter.canPreempt(AUTONOMY_TIERS.VITAL_ESCAPE)) return false;
        if (this.active && this.active.lease===lease) {
          this.cancel(this.active,{ reason:REVOKE_REASONS.PREEMPTED }).catch(()=>{});
        } else {
          this.arbiter.revoke(lease,{ reason:REVOKE_REASONS.PREEMPTED }).catch(()=>{});
        }
        return true;
      },
    });
    this._bindBodyAutonomy(this.body);
    body.on('chat',this.onChat);
    body.on('lifecycle',this.onLifecycle);
    body.on?.('readiness',this.onReadiness);
    body.on('environment',this.onNoise);
    body.on('reflex',this.onReflex);
    body.on?.('vital_trapped',this.onVitalTrapped);
    body.on?.('drop',this.onDrop);
    body.on?.('serverInventory',this.onServerInventory);
    body.on?.('serverEquipment',this.onEquipmentChange);
  }
  _applyProfileServices(profile) {
    if (!this.resolveProfileServices) return;
    const services=this.resolveProfileServices(profile);
    if (!services || typeof services!=='object') return;
    if (services.owners) this.owners=services.owners;
    if (services.commandPolicy) this.commandPolicy=services.commandPolicy;
    if (services.body) {
      this._bindBody(services.body);
    } else {
      if (services.blockPolicy && this.body) this.body.blockPolicy=services.blockPolicy;
      if (services.createDriver && this.body) this.body.createDriver=services.createDriver;
    }
  }
  _wakePhaseWaiters() {
    for (const wake of [...this._phaseWaiters]) wake();
    this._wakeAdmissionWaiters();
  }
  _waitForSpawnLifecycle() {
    if (this.state===C.READY || this.state===C.OFFLINE || this.disconnecting) return Promise.resolve();
    return new Promise(resolve=>{
      const check=()=>{
        if (this.state===C.READY || this.state===C.OFFLINE || this.disconnecting) {
          this._phaseWaiters.delete(check);
          resolve();
        }
      };
      this._phaseWaiters.add(check);
    });
  }
  _clearReconnectTimer() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer=null;
    }
  }
  _canTransientReconnect(type,event) {
    if (!this.reconnectConfig || this._closed || this.connecting || !this.profile) return false;
    if (type==='kicked') return false;
    const reasonText=event?.reason instanceof Error ? event.reason.message : String(event?.reason ?? '');
    if (reasonText && PERMANENT_DISCONNECT_RE.test(reasonText)) return false;
    return this._reconnectAttempts<this.reconnectConfig.maxAttempts;
  }
  _scheduleTransientReconnect() {
    const attempt=++this._reconnectAttempts;
    const profile=this.profile;
    const delayMs=Math.min(this.reconnectConfig.maxDelayMs,this.reconnectConfig.baseDelayMs*(2**(attempt-1)));
    this.disconnect({ preserveReconnect:true }).then(()=>{
      if (this._closed || this.disconnecting || this.state!==C.OFFLINE || this.connecting) return;
      this._clearReconnectTimer();
      this._reconnectTimer=setTimeout(()=>{
        this._reconnectTimer=null;
        if (this._closed || this.disconnecting || this.state!==C.OFFLINE || this.connecting) return;
        this.connect(profile,{ fromReconnect:true }).catch(()=>{
          if (!this._closed && !this.disconnecting && this.state===C.OFFLINE && this._reconnectAttempts<this.reconnectConfig.maxAttempts) {
            this._scheduleTransientReconnect();
          } else if (!this.disconnecting && this.state===C.OFFLINE) {
            this.controller=null;
          }
        });
      },delayMs);
      this._reconnectTimer.unref?.();
    }).catch(()=>{});
  }
  _getProfileMeta(profile) {
    if (!this.profileMeta) return null;
    if (this.profileMeta instanceof Map) return this.profileMeta.get(profile) ?? null;
    if (typeof this.profileMeta==='object') {
      if (Object.hasOwn(this.profileMeta,profile) && this.profileMeta[profile] && typeof this.profileMeta[profile]==='object') {
        return this.profileMeta[profile];
      }
      if (('autoDefend' in this.profileMeta || 'name' in this.profileMeta ||
          'baseAnchor' in this.profileMeta || 'home' in this.profileMeta || 'defensiveEditAllowance' in this.profileMeta ||
          'allowAutoDrop' in this.profileMeta || 'keepItems' in this.profileMeta) &&
          (!this.profileMeta.name || this.profileMeta.name===profile)) {
        return this.profileMeta;
      }
    }
    return null;
  }
  _activeWorldKey(profile=this.profile, explicit=null) {
    if (typeof explicit==='string' && explicit.trim()) return explicit.trim();
    const prof=typeof profile==='string' && profile.trim() ? profile.trim() : 'local';
    const meta=this._getProfileMeta(prof);
    return resolveWorldKey({
      profile:prof,
      host:meta?.host ?? '127.0.0.1',
      port:meta?.port ?? 'auto-lan',
      worldKey:meta?.worldKey ?? null,
    });
  }
  _syncLiveContainersToMemory(worldKey=this._activeWorldKey()) {
    const cm=this.body?.containerMemory ?? this.body?.driver?.containerMemory;
    if (!cm || typeof cm.query!=='function') return;
    try {
      const records=cm.query({ radius:1e6, includeStale:true });
      for (const rec of Array.isArray(records) ? records : []) {
        const synced=this.memoryStore.syncContainerSnapshot({
          worldKey,
          dimension:rec.dimension ?? this._safeBodyDimension() ?? 'overworld',
          pos:rec.canonicalPos,
          partnerPos:rec.partnerPos ?? null,
          title:rec.title ?? null,
          containerType:rec.containerType ?? null,
          slots:rec.slots ?? [],
          updatedAt:rec.updatedAt,
          stale:Boolean(rec.stale),
        });
        if (synced && !synced.stale) {
          this.ownerChat.verifyCommitmentsFromContainerSnapshot({ containerKey:synced.key,items:synced.items });
        }
      }
    } catch {}
  }
  _hasPendingOwnerDirective() {
    return this.events.rows.some(({ event })=>{
      if (event.type!=='query' || this._repliedQuerySeqs.has(event.seq)) return false;
      const order=event.owner_intent ?? classifyOwnerOrder(event.text);
      return order==='stop' || (order==='directive' && event.local_answered!==true);
    });
  }
  _checkProjectWait(chatEvent=null) {
    if (this._closed || this.disconnecting) return null;
    let snapshot=null;
    if (this.state===C.READY) {
      try { snapshot=this.body.snapshot?.() ?? null; } catch {}
    }
    return this.projectManager.evaluateWait({
      worldKey:this._activeWorldKey(),
      snapshot,
      chatEvent,
      hasPendingOwnerDirective:this._hasPendingOwnerDirective(),
    });
  }
  async _handleMemoryCall(args={}) {
    const profile=typeof args.profile==='string' && args.profile.trim()
      ? args.profile.trim()
      : (this.profile ?? 'local');
    const worldKey=this._activeWorldKey(profile, args.world_key ?? null);
    const { action }=args;
    if (action==='knowledge_search') {
      return searchSurvivalKnowledge({
        query:args.query ?? '',
        category:args.category ?? null,
        tags:args.tags ?? null,
        limit:args.limit ?? 5,
      });
    }
    await this.memoryStore.load({ worldKey, profile });
    const liveDim=this._safeBodyDimension();
    if (action==='world_get') {
      if (this.state===C.READY) this._syncLiveContainersToMemory(worldKey);
      return this.memoryStore.worldGet({ worldKey, dimension:args.dimension ?? liveDim });
    }
    if (action==='recall') {
      if (this.state===C.READY) this._syncLiveContainersToMemory(worldKey);
      return this.memoryStore.recall({
        worldKey,
        profile,
        scope:args.scope ?? 'all',
        query:args.query ?? '',
        kind:args.kind ?? null,
        dimension:args.dimension ?? null,
        limit:args.limit ?? 20,
      });
    }
    if (action==='remember') {
      return this.memoryStore.remember({
        worldKey,
        profile,
        scope:args.scope ?? 'character',
        id:args.id ?? args.key ?? null,
        kind:args.kind ?? 'note',
        text:args.text,
        tags:args.tags ?? [],
        dimension:args.dimension ?? liveDim,
        pos:args.pos ?? null,
        meta:args.meta ?? null,
      });
    }
    if (action==='forget') {
      return this.memoryStore.forget({
        worldKey,
        profile,
        id:args.id ?? args.key,
        scope:args.scope ?? 'all',
      });
    }
    if (action==='mark_landmark') {
      const res=this.memoryStore.markLandmark({
        worldKey,
        id:args.id ?? args.key,
        label:args.label,
        kind:args.kind ?? 'landmark',
        pos:args.pos,
        dimension:args.dimension ?? liveDim ?? 'overworld',
        meta:args.meta ?? null,
      });
      if (this.profile && (args.kind==='home' || args.id==='home' || args.key==='home')) {
        this._syncProfileAnchorsAndPolicy(this.profile);
      }
      return res;
    }
    if (action==='project_set') {
      return this.projectManager.setProject({
        worldKey,
        intent:args.intent ?? '',
        reason:args.reason ?? '',
        milestones:args.milestones,
        clear:args.clear===true,
      });
    }
    if (action==='project_status') {
      const snapshot=this.state===C.READY ? (()=>{ try { return this.body.snapshot?.(); } catch { return null; } })() : null;
      return this.projectManager.getStatus({ worldKey, snapshot });
    }
    if (action==='set_wait') {
      const snapshot=this.state===C.READY ? (()=>{ try { return this.body.snapshot?.(); } catch { return null; } })() : null;
      const updated=this.projectManager.setWait({
        worldKey,
        wait:args.wait ?? null,
        clear:args.clear===true,
        snapshot,
      });
      this._checkProjectWait();
      return updated;
    }
    if (action==='commitments') {
      const op=args.op ?? 'list';
      if (op==='list') {
        return { worldKey, commitments:this.memoryStore.listCommitments(worldKey,{ player:args.player ?? null }) };
      }
      if (op==='add') {
        return this.memoryStore.addCommitment(worldKey,{
          id:args.id ?? null,
          player:args.player,
          role:args.role ?? 'owner',
          kind:args.kind ?? 'deliver',
          item:args.item ?? null,
          count:args.count ?? 1,
          note:args.text ?? args.reason ?? '',
          targetPos:args.pos ?? null,
        });
      }
      if (op==='fulfill') {
        return this.memoryStore.fulfillCommitment(worldKey,args.id,args.evidence);
      }
      if (op==='cancel') {
        return this.memoryStore.cancelCommitment(worldKey,args.id,args.reason ?? 'cancelled');
      }
      bad('Unknown commitments op.');
    }
    bad('Unknown memory action.');
  }
  _profileHints(meta=this._getProfileMeta(this.profile)) {
    const dim=this._safeBodyDimension();
    const memHome=!meta?.home && this.profile
      ? this.memoryStore?.getHome(this._activeWorldKey(this.profile),{ dimension:dim })
      : null;
    const resolvedHome=meta?.home ? { ...meta.home } : (memHome ? { x:memHome.x, y:memHome.y, z:memHome.z, ...(memHome.dimension && { dimension:memHome.dimension }) } : null);
    return { home:resolvedHome,
      ...(!resolvedHome && meta?.baseAnchor && { baseAnchor:{ dimension:'overworld',...meta.baseAnchor } }),
      defensiveEditAllowance:meta?.defensiveEditAllowance ?? DEFAULT_DEFENSIVE_EDIT_ALLOWANCE };
  }
  _autonomyStacks() {
    const seen=new Set();
    for (const candidate of [this.reflex?.stack,this.body?.autonomy,this.body?.driver?.autonomy]) {
      if (candidate && typeof candidate==='object' && !seen.has(candidate)) seen.add(candidate);
    }
    return [...seen];
  }
  _safeBodyPos() {
    try {
      const p=this.body?.snapshot?.()?.pos;
      return isValidPoint(p) ? { x:p.x, y:p.y, z:p.z } : null;
    } catch { return null; }
  }
  _safeBodyDimension() {
    try {
      const d=this.body?.dimension?.() ?? this.body?.snapshot?.()?.dimension;
      return typeof d==='string' && d.trim() ? d.trim() : null;
    } catch { return null; }
  }
  _safeHandItem() {
    try {
      return this.body?.snapshot?.()?.equipment?.hand ?? null;
    } catch { return null; }
  }
  _rememberDiscardedDrops(ids, item, count) {
    if (!Array.isArray(ids) || !ids.length) return;
    for (const rawId of ids) {
      if (rawId === undefined || rawId === null) continue;
      this._discardedDropIds.set(rawId, { item: item ?? null, count: count ?? 1, epoch: this.epoch });
      if (this._discardedDropIds.size > 256) {
        this._discardedDropIds.delete(this._discardedDropIds.keys().next().value);
      }
    }
  }
  _safeSectionRev() {
    try {
      const wq=typeof this.body?.worldQuery==='function' ? this.body.worldQuery() : this.body?.worldQuery;
      return Number.isFinite(wq?.sectionRev) ? wq.sectionRev : 0;
    } catch { return 0; }
  }
  _hasCustomHazardProbe() {
    return typeof this.body?.hasActiveHazard==='function' && this.body.hasActiveHazard!==BodyPort.prototype.hasActiveHazard;
  }
  _hasCustomResample() {
    return typeof this.body?.resampleReflex==='function' && this.body.resampleReflex!==BodyPort.prototype.resampleReflex;
  }
  _syncDimension(dimension) {
    if (typeof dimension!=='string' || !dimension.trim()) return;
    const dim=dimension.trim();
    for (const stack of this._autonomyStacks()) stack._dimension=dim;
  }
  _clearWorkAndReturnIntent(reason,{ clearWork=true, notifyCommand=false }={}) {
    const stacks=this._autonomyStacks();
    const wasInProgress=stacks.some(s=>s._returnIntent?.inProgress===true);
    if (wasInProgress) this.metrics?.recordReturnEvent?.({ event:'cancelled', reason });
    for (const stack of stacks) {
      if (notifyCommand) stack.notifyNewCommand?.();
      stack.clearReturnIntent?.();
      if (clearWork) stack.clearAnchor?.('work');
    }
  }
  _clearAllAnchors() {
    for (const stack of this._autonomyStacks()) {
      stack.clearReturnIntent?.();
      stack.clearAnchor?.('work');
      stack.clearAnchor?.('base');
    }
  }
  _syncProfileAnchorsAndPolicy(profile) {
    const meta=this._getProfileMeta(profile);
    const base=meta?.baseAnchor ?? meta?.home;
    const dim=this._safeBodyDimension();
    for (const stack of this._autonomyStacks()) {
      stack._worldProfile=profile;
      if (dim) stack._dimension=dim;
      stack.clearReturnIntent?.();
      stack.clearAnchor?.('work');
      if (base) {
        stack.setAnchor?.('base',{
          pos:{ x:base.x, y:base.y, z:base.z },
          radius:base.radius ?? 24,
          dimension:base.dimension ?? 'overworld',
          worldProfile:profile,
          source:'profile',
        });
      } else {
        stack.clearAnchor?.('base');
      }
    }
    this.body.setAutonomyPolicy?.({
      autoDefend:meta?.autoDefend ?? true,
      ...this._profileHints(meta),
      ...(meta?.fallWaterReflex===true && { fallWaterReflex:true }),
      ...(meta?.allowAutoDrop!==undefined && { allowAutoDrop:meta.allowAutoDrop }),
      ...(meta?.keepItems!==undefined && { keepItems:[...meta.keepItems] }),
    });
  }
  _setWorkAnchor(pos,{ epoch=this.epoch, stopGeneration=this.stopLatch.stopGeneration, dimension=null }={}) {
    if (!isValidPoint(pos)) return;
    const dim=dimension ?? this._safeBodyDimension();
    const entry={
      pos:{ x:pos.x, y:pos.y, z:pos.z },
      ...(dim && { dimension:dim }),
      ...(this.profile && { worldProfile:this.profile }),
      epoch,
      stopGeneration,
      source:'work',
    };
    for (const stack of this._autonomyStacks()) {
      stack.setAnchor?.('work',entry);
    }
  }
  _recordReflexOutcome(entry) {
    const stack=this.reflex.stack;
    // The live adapter can supply receipt-local context, but writes to the same
    // bound stack. Never report to both sinks, especially for preemption.
    const bound=this.body?.driver?.autonomy===stack || this.body?.autonomy===stack;
    let report;
    try {
      report=bound && this.body.recordReflexOutcome
        ? this.body.recordReflexOutcome(entry)
        : this.reflex.recordReflexOutcome(entry);
    } catch { return null; }
    if (report?.recorded && !entry.preempted) this.metrics.recordReflexOutcome(report);
    return report;
  }
  _isHaltedEscapeAllowed(intent) {
    if (intent.tier!==AUTONOMY_TIERS.VITAL_ESCAPE) return false;
    if (!FATAL_HAZARDS.has(intent.hazard)) return false;
    if (intent.hazardConfirmed===false || intent.hazardActive===false) return false;
    if (typeof this.body?.hasActiveHazard==='function' && !this.body.hasActiveHazard(intent.hazard)) return false;
    if (intent.safeOnlyRaw===false) return false;
    if (intent.isTyped && intent.safeOnlyRaw!==true) return false;
    if (intent.args?.allowDig || intent.args?.allowPlace || intent.args?.allowEdit ||
        intent.args?.breakBlocks || intent.args?.placeBlocks) return false;
    const maxBreak=intent.args?.maxBreak ?? 0;
    const maxPlace=intent.args?.maxPlace ?? 0;
    if (maxBreak>0 || maxPlace>0) return false;
    if (intent.id==='mc.move') return intent.args?.route==='safe';
    return false;
  }
  _parseReflexProposal(payload) {
    if (!payload || typeof payload!=='object') return null;
    const unwrapped=payload.proposal && typeof payload.proposal==='object' ? payload.proposal : payload;
    const epoch=payload.epoch ?? unwrapped.epoch;
    const stopGeneration=payload.stopGeneration ?? unwrapped.stopGeneration;
    const sampleAt=payload.sampleAt!==undefined ? payload.sampleAt : unwrapped.sampleAt;
    if (epoch!==this.epoch || this.state!==C.READY || this.arbiter.dirty) return null;
    if (stopGeneration===undefined || stopGeneration===null || stopGeneration!==this.stopLatch.stopGeneration) return null;
    if (sampleAt!==undefined && sampleAt!==null) {
      if (typeof sampleAt!=='number' || !Number.isFinite(sampleAt)) return null;
      if (Number.isFinite(this.stopLatch.haltedAt) && sampleAt<this.stopLatch.haltedAt) return null;
    }

    const isTyped=payload.kind==='autonomy_proposal' || unwrapped.kind==='autonomy_proposal' ||
      unwrapped.tier!==undefined || unwrapped.id!==undefined || unwrapped.action!==undefined;
    if (isTyped && this.stopLatch.halted && Number.isFinite(this.stopLatch.haltedAt) && (sampleAt===undefined || sampleAt===null)) {
      return null;
    }
    const src=isTyped ? unwrapped : (payload.survival ?? (this.stopLatch.halted ? null : payload.idle));
    if (!src || typeof src!=='object') return null;

    const id=src.id ?? src.action;
    const tier=isTyped ? src.tier : (src.tier ?? (payload.survival ? AUTONOMY_TIERS.VITAL_ESCAPE : AUTONOMY_TIERS.IDLE_AUTONOMY));
    const args=src.args ?? {};
    const pick=(key, fallback)=>(src[key]!==undefined ? src[key] : (payload[key]!==undefined ? payload[key] : fallback));
    const hazard=src.hazard ?? payload.hazard ?? null;
    const safeOnlyRaw=pick('safeOnly', undefined);
    const nonPreemptible=Boolean(src.nonPreemptible ?? payload.nonPreemptible);
    const targetId=src.targetId ?? payload.targetId ?? null;
    const hazardConfirmed=src.hazardConfirmed ?? payload.hazardConfirmed;
    const hazardActive=src.hazardActive ?? payload.hazardActive;
    const urgentRaw=pick('urgent', undefined);
    const alternateExits=src.alternateExits ?? payload.alternateExits;
    const silentRaw=pick('silent', undefined);
    const bypassWorkLeashRaw=pick('bypassWorkLeash', undefined);
    const urgentRetreatRaw=pick('urgentRetreat', undefined);

    if (typeof id!=='string' || typeof tier!=='number' || !Number.isFinite(tier)) return null;
    if (!args || typeof args!=='object' || Array.isArray(args)) return null;
    if (capabilities.get(id)?.kind!=='write') return null;

    const intent={ epoch,stopGeneration,sampleAt:sampleAt ?? null,id,args,tier,hazard,safeOnlyRaw,nonPreemptible,isTyped,
      ...(src.critical===true && { critical:true }),
      silent:id==='mc.look' && tier===AUTONOMY_TIERS.IDLE_AUTONOMY && silentRaw===true,
      quiet:silentRaw===true,
      ...(typeof urgentRaw==='boolean' ? { urgent:urgentRaw } : {}),
      ...(bypassWorkLeashRaw!==undefined ? { bypassWorkLeash:Boolean(bypassWorkLeashRaw) } : {}),
      ...(urgentRetreatRaw!==undefined ? { urgentRetreat:Boolean(urgentRetreatRaw) } : {}),
      ...(hazardConfirmed!==undefined ? { hazardConfirmed } : {}),
      ...(hazardActive!==undefined ? { hazardActive } : {}),
      ...(Number.isSafeInteger(targetId) ? { targetId } : {}),
      ...(typeof unwrapped.target==='string' && { target:unwrapped.target }),
      ...((unwrapped.ruleId ?? payload.ruleId) ? { ruleId:unwrapped.ruleId ?? payload.ruleId } : {}),
      ...((unwrapped.regionKey ?? payload.regionKey) ? { regionKey:unwrapped.regionKey ?? payload.regionKey } : {}),
      ...((unwrapped.waterRegionKey ?? payload.waterRegionKey) ? { waterRegionKey:unwrapped.waterRegionKey ?? payload.waterRegionKey } : {}),
      ...((unwrapped.exitKey ?? payload.exitKey) ? { exitKey:unwrapped.exitKey ?? payload.exitKey } : {}),
      ...((unwrapped.stateSig ?? payload.stateSig) ? { stateSig:unwrapped.stateSig ?? payload.stateSig } : {}),
      ...((unwrapped.sectionRev ?? payload.sectionRev)!==undefined ? { sectionRev:unwrapped.sectionRev ?? payload.sectionRev } : {}),
      ...(Array.isArray(alternateExits) ? { alternateExits } : {}),
      ...(isValidPoint(unwrapped.pos ?? payload.pos) ? { pos:{ ...(unwrapped.pos ?? payload.pos) } } : {}) };
    if (this.stopLatch.halted && !this._isHaltedEscapeAllowed(intent)) return null;
    return intent;
  }
  _resolveVitalExit(intent) {
    if (!intent || intent.tier!==AUTONOMY_TIERS.VITAL_ESCAPE) return intent;
    const stack=this.reflex?.stack;
    if (!stack?.resolveVitalExit) return intent;
    return stack.resolveVitalExit(intent,{
      pos:intent.pos ?? this._safeBodyPos(),
      sectionRev:intent.sectionRev ?? this._safeSectionRev(),
      now:intent.sampleAt ?? Date.now(),
    });
  }
  async _verifyVitalEscape(intent,{ phase='post_handover', allowResample=true }={}) {
    if (!intent || intent.tier!==AUTONOMY_TIERS.VITAL_ESCAPE) return intent;
    let current=intent;
    if (allowResample && this._hasCustomResample()) {
      const fresh=await this.body.resampleReflex(current,{
        epoch:this.epoch,
        stopGeneration:this.stopLatch.stopGeneration,
        phase,
      });
      if (!fresh) return null;
      if (typeof fresh==='object') {
        const parsed=this._parseReflexProposal({
          ...fresh,
          epoch:fresh.epoch ?? this.epoch,
          stopGeneration:fresh.stopGeneration ?? current.stopGeneration,
        });
        if (!parsed) return null;
        current=parsed;
      }
    }
    if (current.tier===AUTONOMY_TIERS.VITAL_ESCAPE && (this.stopLatch.halted || this._hasCustomHazardProbe())) {
      if (typeof this.body?.hasActiveHazard==='function' && !this.body.hasActiveHazard(current.hazard)) {
        return null;
      }
    }
    return current;
  }
  async _resampleThreatResponse(intent) {
    if (typeof this.body?.resampleReflex==='function') {
      const fresh=await this.body.resampleReflex(intent,{
        epoch:this.epoch,
        stopGeneration:this.stopLatch.stopGeneration,
      });
      if (!fresh) return null;
      if (typeof fresh==='object') {
        return this._parseReflexProposal({
          ...fresh,
          epoch:fresh.epoch ?? this.epoch,
          stopGeneration:fresh.stopGeneration ?? intent.stopGeneration,
        });
      }
    }
    if (intent.targetId!=null && typeof this.body?.nearbyEntities==='function') {
      const entities=this.body.nearbyEntities(32);
      if (Array.isArray(entities)) {
        const liveTarget=entities.find(e=>e?.id===intent.targetId);
        if (!liveTarget) return null;
        if (liveTarget.pos) return { ...intent, args:{ ...intent.args, awayFrom:{ ...liveTarget.pos } } };
      }
    }
    return intent;
  }
  _enqueueReflex(intent,payload) {
    const cur=this._queuedReflex;
    if (
      !cur ||
      intent.tier<cur.intent.tier ||
      (intent.tier===cur.intent.tier && (intent.sampleAt ?? 0)>=(cur.intent.sampleAt ?? 0))
    ) {
      this._queuedReflex={ intent,payload };
    }
  }
  // Trusted adapter intents contain capability IDs and JSON, never arbitrary callbacks.
  async runReflex(payload={}) {
    let intent=this._parseReflexProposal(payload);
    if (!intent) return;
    if(intent.silent && (this.active || this._reflexTransition || this.arbiter.lease || this.arbiter.revoking))return;
    if (intent.tier>=AUTONOMY_TIERS.IDLE_AUTONOMY && (this._isForegroundReserved() || this._reflexTransition || this.arbiter.revoking)) {
      return;
    }
    if (intent.tier===AUTONOMY_TIERS.BODY_MAINTENANCE && intent.urgent!==true && this._isForegroundReserved()) {
      return;
    }
    const activeTransition=this._reflexTransition;
    if (activeTransition) {
      if (
        activeTransition.source==='run_script' &&
        intent.tier===AUTONOMY_TIERS.BODY_MAINTENANCE &&
        intent.urgent===false
      ) {
        return;
      }
      if (intent.tier<=activeTransition.tier) {
        this._enqueueReflex(intent,payload);
      }
      return;
    }
    const lease=this.arbiter.lease;
    const pausedFg=this.arbiter.pausedLease;
    if (lease) {
      if (lease.signal.aborted) return;
      const preemptsSilentIdle = !intent.silent && intent.tier === AUTONOMY_TIERS.IDLE_AUTONOMY &&
        this._activeReflex?.lease === lease && this._activeReflex.silent === true;
      if (!this.arbiter.canPreempt(intent.tier) && !preemptsSilentIdle) return;
      if (
        lease.tier===AUTONOMY_TIERS.COGNITIVE_TASK &&
        intent.tier===AUTONOMY_TIERS.BODY_MAINTENANCE &&
        intent.urgent===false
      ) {
        return;
      }
      if (intent.tier===AUTONOMY_TIERS.VITAL_ESCAPE) {
        intent=await this._verifyVitalEscape(intent,{ phase:'pre_revoke', allowResample:true });
        if (!intent) return;
        const nowTransition=this._reflexTransition;
        if (nowTransition) {
          if (intent.tier<=nowTransition.tier) this._enqueueReflex(intent,{ ...payload, ...intent });
          return;
        }
        if (this.arbiter.lease!==lease || lease.signal.aborted) return;
        const resolved=this._resolveVitalExit(intent);
        if (!resolved) {
          this.metrics.recordBackoffSuppression({ reason:'vital_exit_backoff' });
          return;
        }
        intent=resolved;
      }
    } else if (pausedFg) {
      if (pausedFg.signal.aborted || !this.arbiter.canPreempt(intent.tier)) return;
      if (intent.tier===AUTONOMY_TIERS.BODY_MAINTENANCE && intent.urgent===false) return;
    }
    const initialTier=intent.tier;
    const hadWait=Boolean(lease || this.arbiter.revoking);
    const isPauseCandidate=
      Boolean(lease) &&
      lease.tier===AUTONOMY_TIERS.COGNITIVE_TASK &&
      this.active?.lease===lease &&
      intent.tier>AUTONOMY_TIERS.VITAL_ESCAPE &&
      intent.tier<AUTONOMY_TIERS.COGNITIVE_TASK;
    const transition={ tier:intent.tier,source:'reflex' };
    this._reflexTransition=transition;
    this.handoverSince=null;
    let own;
    try {
      if (lease) {
        const priorReflex=this._activeReflex;
        if (isPauseCandidate) {
          await this.arbiter.suspend(lease,{ reason:REVOKE_REASONS.PREEMPTED });
        } else {
          const cancelsPaused=this.active && this.active.lease===this.arbiter.pausedLease && intent.tier<=AUTONOMY_TIERS.VITAL_ESCAPE;
          if (this.active && (this.active.lease===lease || cancelsPaused)) {
            await this.cancel(this.active,{ reason:REVOKE_REASONS.PREEMPTED });
          } else {
            await this.arbiter.revoke(lease,{ reason:REVOKE_REASONS.PREEMPTED });
          }
          if (priorReflex && priorReflex.lease===lease) await priorReflex.settled;
          await this.arbiter.waitUntilClear();
        }
      } else if (this.arbiter.revoking) {
        await this.arbiter.waitUntilClear();
      }
      const consumeQueuedHigherOrFresher=()=>{
        const queued=this._queuedReflex;
        if (!queued) return false;
        this._queuedReflex=null;
        const freshQueued=this._parseReflexProposal(queued.payload);
        if (!freshQueued) return false;
        if (
          !intent ||
          freshQueued.tier<intent.tier ||
          (freshQueued.tier===intent.tier && (freshQueued.sampleAt ?? 0)>=(intent.sampleAt ?? 0))
        ) {
          intent=freshQueued;
          transition.tier=intent.tier;
          return true;
        }
        return false;
      };
      let consumedFromQueue=consumeQueuedHigherOrFresher();
      if (lease && intent?.tier===AUTONOMY_TIERS.THREAT_RESPONSE) {
        intent=await this._resampleThreatResponse(intent);
        for (let hop=0; hop<4 && consumeQueuedHigherOrFresher(); hop++) {
          consumedFromQueue=true;
          if (intent?.tier===AUTONOMY_TIERS.THREAT_RESPONSE) {
            intent=await this._resampleThreatResponse(intent);
          }
        }
        if (this._queuedReflex && this._queuedReflex.intent.tier!==AUTONOMY_TIERS.THREAT_RESPONSE) {
          if (consumeQueuedHigherOrFresher()) consumedFromQueue=true;
        }
      }
      if (intent?.tier===AUTONOMY_TIERS.VITAL_ESCAPE && hadWait) {
        const allowPostResample=initialTier===AUTONOMY_TIERS.VITAL_ESCAPE || !consumedFromQueue || this._hasCustomHazardProbe();
        intent=await this._verifyVitalEscape(intent,{ phase:'post_handover', allowResample:allowPostResample });
      }
      if (intent?.tier===AUTONOMY_TIERS.VITAL_ESCAPE) {
        const resolved=this._resolveVitalExit(intent);
        if (!resolved) {
          this.metrics.recordBackoffSuppression({ reason:'vital_exit_backoff' });
          return;
        }
        intent=resolved;
      }
      if (intent && intent.tier<=AUTONOMY_TIERS.VITAL_ESCAPE && this.active && this.arbiter.pausedLease===this.active.lease) {
        await this.cancel(this.active,{ reason:REVOKE_REASONS.PREEMPTED });
      }
      if (!intent ||
          intent.epoch!==this.epoch ||
          intent.stopGeneration!==this.stopLatch.stopGeneration ||
          this.state!==C.READY ||
          this.arbiter.dirty ||
          this.arbiter.lease ||
          this.arbiter.revoking ||
          (Number.isFinite(this.stopLatch.haltedAt) && Number.isFinite(intent.sampleAt) && intent.sampleAt<this.stopLatch.haltedAt) ||
          (this.stopLatch.halted && !this._isHaltedEscapeAllowed(intent))) {
        return;
      }
      own=this.arbiter.acquire('reflex',intent.epoch,intent.tier,{
        nonPreemptible:intent.nonPreemptible,
        action:intent.id,
      });
      own.hazard=intent.hazard;
      own.target=intent.target ?? intent.args.target ?? intent.targetId ?? null;
      this.handoverSince=null; // Not an uninterrupted wait for the driver.
    } finally {
      const queuedAfter=!own ? this._queuedReflex : null;
      if (!own || (this._queuedReflex && this._queuedReflex.intent.tier>=own.tier)) {
        this._queuedReflex=null;
      }
      if (this._reflexTransition===transition) this._reflexTransition=null;
      if (queuedAfter && !this.arbiter.lease && !this.arbiter.dirty && this.state===C.READY) {
        void this.runReflex(queuedAfter.payload).catch(err=>{
          if (queuedAfter.payload?.epoch===this.epoch) this.events.append('reflex',{ error:normalizeError(err) });
        });
      } else if (!own && this.arbiter.pausedLease && !this.arbiter.lease && !this.arbiter.revoking) {
        this.arbiter.resume(this.arbiter.pausedLease);
      }
      this._wakeAdmissionWaiters();
    }
    own.priority=intent.tier<=AUTONOMY_TIERS.THREAT_RESPONSE ? 'survival'
      : intent.tier<AUTONOMY_TIERS.COGNITIVE_TASK ? 'autonomy' : 'idle';
    const startedAt=Date.now();
    let resolveSettled;
    const settled=new Promise(resolve=>{ resolveSettled=resolve; });
    const entry={ lease:own, settled, silent:intent.silent };
    this._activeReflex=entry;
    const isReturnProposal=intent.id==='mc.move' && (intent.ruleId==='post_threat_return' ||
      (intent.tier===AUTONOMY_TIERS.IDLE_AUTONOMY && Boolean(this.reflex?.stack?._returnIntent?.inProgress)));
    if (isReturnProposal) this.metrics.recordReturnEvent({ event:'triggered' });
    const buildOutcome=({ res, err, outcome, preempted=false }={})=>{
      const now=Date.now();
      const pos=res?.pos ?? intent.pos ?? this._safeBodyPos();
      const sectionRev=res?.sectionRev ?? intent.sectionRev ?? this._safeSectionRev();
      const normErr=err ? normalizeError(err) : null;
      const threw=Boolean(err);
      const status=res?.status ?? (
        threw
          ? (normErr.code===E.TIMEOUT ? 'timeout' : normErr.code===E.INTERRUPTED ? 'interrupted' : 'error')
          : (outcome?.blocked ? 'blocked' : outcome?.unconfirmed ? 'unconfirmed' : outcome?.partial ? 'partial' : outcome?.knownRejected ? 'blocked' : 'ok')
      );
      const reason=res?.reason ?? (
        threw
          ? (normErr.message || normErr.code || 'error')
          : (outcome?.blocked ? 'blocked' : outcome?.unconfirmed ? 'unconfirmed' : outcome?.knownRejected ? 'rejected' : null)
      );
      const exitKey=intent.exitKey ?? res?.exitKey ?? toCellKey(intent.args?.to ?? intent.args) ?? 'none';
      const regionKey=intent.regionKey ?? intent.waterRegionKey ?? res?.regionKey ?? res?.waterRegionKey ?? toRegionKey(pos) ?? 'unknown';
      const stateSig=intent.stateSig ?? res?.stateSig ?? `rev:${sectionRev}`;
      return {
        action:intent.id,
        id:intent.id,
        tier:intent.tier,
        status,
        reason,
        hazard:intent.hazard ?? res?.hazard ?? null,
        exitKey,
        regionKey,
        stateSig,
        threw,
        ...(preempted && { preempted:true }),
        now,
        at:now,
        epoch:intent.epoch,
        stopGeneration:intent.stopGeneration,
        args:intent.args,
        ...(intent.targetId!=null && { targetId:intent.targetId }),
        ...(intent.ruleId!=null && { ruleId:intent.ruleId }),
        ...(pos && { pos }),
        sectionRev,
        ...(res!==undefined && { result:res }),
        ...(normErr && { error:normErr }),
      };
    };
    const reflexHazard=intent.hazard ?? null;
    const reflexTarget=intent.target ?? intent.args?.target ?? (intent.targetId!=null ? intent.targetId : null);
    const reflexCombatTrack=intent.id==='mc.attack' ? { lastHand:this._safeHandItem(), swaps:0 } : null;
    if (reflexCombatTrack) this._combatTrack=reflexCombatTrack;
    const fatal=intent.tier===AUTONOMY_TIERS.VITAL_ESCAPE && (intent.critical || FATAL_HAZARDS.has(reflexHazard));
    if (fatal) this.events.append('vital_emergency',{ action:intent.id,hazard:reflexHazard },{ attentionOnly:true });
    let remark=null;
    try {
      const res=await this.arbiter.execute(own,true,ctx=>this.body.execute(intent.id,intent.args,{
        ...ctx,
        ...this._profileHints(),
        stopGeneration:intent.stopGeneration,
        isReflex:true,
        ...(intent.hazard ? { reflexHazard:intent.hazard } : {}),
        ...(intent.exitKey ? { reflexExitKey:intent.exitKey } : {}),
        ...(intent.targetId!=null && { targetId:intent.targetId }),
        ...(intent.bypassWorkLeash===true ? { bypassWorkLeash:true } : {}),
        ...(intent.urgentRetreat===true ? { urgentRetreat:true } : {}),
        ...(Array.isArray(intent.rangedOrigins) && intent.rangedOrigins.length ? { rangedOrigins:intent.rangedOrigins } : {}),
        recordPhase:this.recordPhase,
      }));
      this._finalizeCombatTrack(reflexCombatTrack,res);
      for (const [phase,ms] of Object.entries(navigationPhases(res?.timing))) this.recordPhase(phase,ms);
      if (intent.id==='mc.move') this.metrics.recordNavigationDiagnostics({ reason:res?.reason,diagnosis:res?.diagnosis });
      const outcome=classifyCapabilityOutcome(res);
      const progress=res?.vitalOutcome==='progress' || res?.status==='progress' || res?.ascentProgress===true;
      const noOp=res?.vitalOutcome==='no_op';
      const partial=Boolean(outcome?.partial && res?.status!=='blocked');
      const failedBreach=res?.postBreakVerification?.breathRecovered===false;
      const ok=!failedBreach && !outcome?.unconfirmed && !outcome?.knownRejected &&
        (noOp || progress || partial || !outcome?.blocked);
      const wasPreempted=!ok && own.revokeReason===REVOKE_REASONS.PREEMPTED;
      this._recordReflexOutcome(buildOutcome({ res, outcome, preempted:wasPreempted }));
      this.metrics.recordReflex({
        action:intent.id, tier:intent.tier, silent:intent.silent,
        ok,
        threw:false,
        outcome:outcome?.unconfirmed?'UNCONFIRMED':outcome?.knownRejected?'REJECTED':failedBreach?'NO_ESCAPE':
          noOp?'NO_OP':progress?'PROGRESS':partial?'PARTIAL':outcome?.blocked?'BLOCKED':null,
        durationMs:Date.now()-startedAt,
        preempted:wasPreempted,
      });
      if(!intent.silent) {
        const finalHazard=res?.hazard ?? reflexHazard;
        const finalTarget=typeof res?.target==='string' ? res.target : reflexTarget;
        const outcomeLabel=outcome?.unconfirmed ? 'unconfirmed' : failedBreach ? 'blocked'
          : noOp ? 'no_op' : progress ? 'progress' : outcome?.blocked && !partial ? 'blocked'
          : outcome?.partial ? 'partial'
          : (typeof res?.status==='string' ? res.status : outcome?.knownRejected ? 'blocked' : 'ok');
        this.events.append('reflex',{
          action:intent.id,
          tier:intent.tier,
          ...(finalHazard ? { hazard:finalHazard } : {}),
          ...(finalTarget!=null ? { target:finalTarget } : {}),
          outcome:outcomeLabel,
        });
        if (ok && res?.effects===FX.CONFIRMED && !intent.quiet) {
          if (intent.id==='mc.attack' && res.killed===true)
            remark={ target:finalTarget,killed:true,killCredit:res.killCredit,episode:intent.targetId ?? startedAt };
          else if (fatal && (res.vitalOutcome==='escaped' || res.postBreakVerification?.breathRecovered===true))
            remark={ target:finalHazard,escaped:true,episode:startedAt };
        }
      }
    } catch (err) {
      this._finalizeCombatTrack(reflexCombatTrack,err);
      const normErr=normalizeError(err);
      const wasPreempted=own.revokeReason===REVOKE_REASONS.PREEMPTED;
      const preemptedSilent=Boolean(intent.silent && (own.signal.aborted || this.arbiter.lease!==own));
      if (preemptedSilent) {
        this.metrics.recordReflex({
          action:intent.id, tier:intent.tier, silent:true, ok:true, threw:false,
          outcome:'preempted', durationMs:Date.now()-startedAt,
        });
      } else {
        this._recordReflexOutcome(buildOutcome({ err, preempted:wasPreempted }));
        this.metrics.recordReflex({
          action:intent.id, tier:intent.tier, silent:intent.silent, ok:false, threw:true,
          errorCode:normErr.code, durationMs:Date.now()-startedAt,
          preempted:wasPreempted,
        });
      }
      const revokeOpts=own.revokeReason ? { reason:own.revokeReason } : undefined;
      if(intent.silent)await this.arbiter.revoke(own,revokeOpts).catch(()=>{}); // Quarantine still applies on failed cleanup.
      else {await this.arbiter.revoke(own,revokeOpts);throw err;}
    } finally {
      if (reflexCombatTrack && this._combatTrack===reflexCombatTrack) this._combatTrack=null;
      this.arbiter.release(own);
      if (this._activeReflex===entry) this._activeReflex=null;
      resolveSettled();
      this._wakeAdmissionWaiters();
      if (
        this.arbiter.pausedLease &&
        !this._reflexTransition &&
        !this._queuedReflex &&
        !this.arbiter.lease &&
        !this.arbiter.revoking &&
        !this.arbiter.dirty
      ) {
        this.arbiter.resume(this.arbiter.pausedLease);
      }
      if (remark && this.epoch===intent.epoch) this.ownerChat.handlePostCombat(remark);
      if (intent.id==='mc.move' && this.epoch===intent.epoch && this.state===C.READY) {
        try { this.ownerChat.observeCurrentBiome(); } catch {}
      }
    }
  }
  setPhase(state) {
    this.state=state;
    this._bodyReadiness=state===C.READY ? 'ready/available' : null;
    this._bodyReadinessReason=null;
    this.events.append('connection',{ state,connectionEpoch:this.epoch });
    if (state===C.READY) {
      this._reconnectAttempts=0;
      const dim=this._safeBodyDimension();
      if (dim) this._syncDimension(dim);
      this.recordBodyState(this.stopLatch.halted?'stopped':'no_intent');
      this.ownerChat?.flushDeferredSpawnAcks?.();
      try { this.ownerChat.handleInventory(); this.ownerChat.observeCurrentBiome(); } catch {} // Optional facts never delay spawn.
    }
    if (state===C.READY || state===C.OFFLINE) this._wakePhaseWaiters();
  }
  readinessState() {
    if (this.state!==C.READY) return this.state;
    return this._bodyReadiness==='ready/recovering' ? 'ready/recovering' : 'ready/available';
  }
  bumpEpoch(lifecycleEvent) {
    this.ownerChat?.resetForEpoch?.();
    this._discardedDropIds?.clear();
    this._combatTrack=null;
    this._bodyReadiness=null;
    this._bodyReadinessReason=null;
    this.handoverSince=null;
    this.body.setEpoch(++this.epoch);
    if (lifecycleEvent!==undefined) this.reflex.setEpoch(this.epoch,lifecycleEvent);
    else { this.reflex.epoch=this.epoch; this.reflex.stack?.setEpoch(this.epoch); }
    for (const stack of this._autonomyStacks()) {
      if (stack!==this.reflex?.stack) stack.setEpoch?.(this.epoch,lifecycleEvent);
    }
    this._syncStopLatch(null,this.stopLatch.haltedAt ?? Date.now());
    this._wakePhaseWaiters();
  }
  ready() {
    if (this.state!==C.READY || this.disconnecting) throw new ContractError(E.NOT_CONNECTED,'Connect a configured profile and wait for spawn.');
    if (this.arbiter.dirty) throw new ContractError(E.BODY_DIRTY,'Body quarantined until a fresh login.');
  }
  metricsSnapshot(opts = {}) {
    return this.metrics.snapshot({
      bodyTelemetry:this.body.telemetry?.() ?? null,
      eventStats:this.events.stats(),
      connectionState:this.state,
      connectionEpoch:this.epoch,
      ...opts,
    });
  }
  status(jobId, includeMetrics=false, includeCapabilities=false, { desktopCompact=this.desktopCompact }={}) {
    if (jobId!==undefined) {
      const job=this.jobs.get(jobId); if (!job) bad('Unknown job_id.');
      if (!job.receipt) return { job_id:job.id,state:job.stopping?'stopping':J.RUNNING,
        ...(job.reservation && { phase:'waiting_for_body' }),...(job.inputSummary ? { input:job.inputSummary } : {}) };
      return desktopCompact ? job.compactReceipt : job.receipt;
    }
    const lastDeathHint=this.state!==C.OFFLINE ? this._compactRuntimeSnapshot()?.lastDeathHint : null;
    const out={ daemon_instance_id:this.instanceId,protocol_version:PROTOCOL_VERSION,api_version:API_VERSION,
      state:this.state,connectionEpoch:this.epoch,profile:this.profile ?? null,...this._profileHints(),
      ...(lastDeathHint && { lastDeathHint }),
      ...(includeCapabilities===true && { capabilities:[...capabilities.keys()], playbooks:listPlaybookSummaries() }),
      cheat_shortcuts:this.commandPolicy.cheatShortcuts,active_job:this.active?.id??null,
      active_action:this.arbiter.lease?.action??null,body_dirty:this.arbiter.dirty,controller:this.controller };
    if (includeMetrics===true) out.metrics=this.metricsSnapshot();
    return out;
  }
  connect(profile,{ fromReconnect=false }={}) {
    if (!this.profiles.has(profile)) bad('Use a preconfigured local profile name.');
    if (this.disconnecting || (this.state!==C.OFFLINE && this.profile!==profile))
      throw new ContractError(E.BODY_BUSY,'Disconnect before changing profiles.');
    if (this.connecting) return this.connecting;
    if (this.state===C.SPAWNING) throw new ContractError(E.BODY_BUSY,'The current body is respawning.');
    if (this.state===C.READY) return this.status();
    if (!fromReconnect) { this._clearReconnectTimer(); this._reconnectAttempts=0; }
    this._applyProfileServices(profile);
    this.profile=profile; this.bumpEpoch(); const epoch=this.epoch;
    const current=()=>{ if (epoch!==this.epoch || this.disconnecting) throw new ContractError(E.EPOCH_STALE,'Login superseded.'); };
    this.setPhase(C.CONNECTING);
    this.connecting=Promise.resolve().then(async()=>{
      current();
      const memoryLoad=this.memoryStore.load({ worldKey:this._activeWorldKey(profile), profile }).catch(()=>{});
      await this.body.connect(profile,epoch);
      if (this.disconnecting || this.state===C.OFFLINE) throw new ContractError(E.EPOCH_STALE,'Login superseded.');
      this._bindBodyAutonomy(this.body);
      this._syncStopLatch(null);
      const homeBefore=JSON.stringify(this._profileHints(this._getProfileMeta(profile)).home);
      this._syncProfileAnchorsAndPolicy(profile);
      if (epoch===this.epoch) {
        this.setPhase(C.SPAWNING);
        const spawnWait=Promise.resolve().then(()=>this.body.waitForSpawn(epoch));
        let cancelWait;
        const superseded=new Promise(resolve=>{
          if (this.epoch!==epoch || this.disconnecting || this.state!==C.SPAWNING) return resolve();
          const check=()=>{
            if (this.epoch!==epoch || this.disconnecting || this.state!==C.SPAWNING) {
              this._phaseWaiters.delete(check); resolve();
            }
          };
          cancelWait=()=>{ this._phaseWaiters.delete(check); resolve(); };
          this._phaseWaiters.add(check);
        });
        try { await Promise.race([spawnWait,superseded]); }
        catch (err) {
          if (this.disconnecting || this.state!==C.SPAWNING || this.epoch===epoch) throw err;
        } finally {
          cancelWait?.();
          spawnWait.catch(()=>{});
        }
      }
      if (epoch===this.epoch && !this.disconnecting && this.state===C.SPAWNING) {
        await memoryLoad;
        if (epoch===this.epoch && !this.disconnecting && this.state===C.SPAWNING) {
          if (JSON.stringify(this._profileHints(this._getProfileMeta(profile)).home)!==homeBefore) {
            this._syncProfileAnchorsAndPolicy(profile);
          }
          if (this.arbiter.dirty) {
            await this.disconnect();
            throw new ContractError(E.BODY_DIRTY,'Body quarantined; disconnect and establish a fresh connection.');
          }
          this.setPhase(C.READY);
          return this.status();
        }
      }
      await this._waitForSpawnLifecycle();
      await memoryLoad;
      if (this.state!==C.READY || this.disconnecting) {
        throw new ContractError(E.NOT_CONNECTED,'Connection closed before spawn completed.');
      }
      if (JSON.stringify(this._profileHints(this._getProfileMeta(profile)).home)!==homeBefore) {
        this._syncProfileAnchorsAndPolicy(profile);
      }
      return this.status();
    }).catch(async err=>{
      if (!this.disconnecting && this.state!==C.OFFLINE) {
        this.setPhase(C.OFFLINE); await Promise.resolve().then(()=>this.body.disconnect()).catch(()=>{});
      }
      throw err;
    }).finally(()=>{ this.connecting=null; });
    return this.connecting;
  }
  disconnect({ preserveReconnect=false }={}) {
    if (!preserveReconnect) { this._clearReconnectTimer(); this._reconnectAttempts=0; }
    this._cancelPendingOwnerAcks({ clearAll:true });
    if (this.disconnecting) return this.disconnecting;
    if (this.state===C.OFFLINE && !this.active && !this.arbiter.lease) {
      this._wakePhaseWaiters();
      if (!preserveReconnect) this.controller=null;
      return Promise.resolve(this.status());
    }
    const login=this.connecting;
    this._clearWorkAndReturnIntent('disconnect');
    this._clearAllAnchors();
    this.bumpEpoch(); this.setPhase(C.OFFLINE);
    const cleanup=this.active
      ? Promise.all([this.cancel(this.active,{ reason:REVOKE_REASONS.STOPPED }),this.arbiter.waitUntilClear()])
      : Promise.all([
          this.arbiter.lease && this.arbiter.revoke(this.arbiter.lease,{ reason:REVOKE_REASONS.STOPPED }),
          this.arbiter.pausedLease && this.arbiter.revoke(this.arbiter.pausedLease,{ reason:REVOKE_REASONS.STOPPED }),
        ]);
    this.disconnecting=Promise.resolve().then(async()=>{
      await cleanup.catch(()=>{});
      await this.body.disconnect();
      await login?.catch(()=>{});
      this.arbiter.dirty=false;
      if (!preserveReconnect) this.controller=null;
      return this.status();
    }).finally(()=>{ this.disconnecting=null; });
    return this.disconnecting;
  }
  detach(client) { this.trackers.delete(client); this.issuedSyncReceipts.delete(client); this.processedAfter.delete(client); if (this.controller===client) this.controller=null; }
  advanceProcessedAfter(client,seq) {
    if (seq<=this.events.seq && seq>(this.processedAfter.get(client)??0)) this.processedAfter.set(client,seq);
  }
  runtime(client,opts=false,snapshot) {
    const optObj=typeof opts==='boolean'?{forceFull:opts}:(opts ?? {});
    const compact=Boolean(optObj.desktopCompact ?? optObj.compact ?? this.desktopCompact);
    const autoAnchor=Boolean(optObj.desktopCompact ?? optObj.autoAnchor ?? this.desktopCompact);
    if (!this.trackers.has(client)) this.trackers.set(client,new RuntimeStateTracker({ compact,autoAnchor }));
    const online=this.state===C.READY;
    const s=online ? snapshot ?? this.body.snapshot() : {};
    const round=(value,places)=>Number(value.toFixed(places));
    const tracker=this.trackers.get(client);
    const rendered=tracker.render({
      position:online ? { dimension:s.dimension,pos:{ x:round(s.pos.x,2),y:round(s.pos.y,2),z:round(s.pos.z,2) },
        yaw:round(s.yaw,1),pitch:round(s.pitch,1) } : null,
      vitals:online ? { health:s.health,food:s.food } : null,
      equipment:online && s.equipment ? s.equipment : null,
      inventory:s.inventory,effects:s.effects,
      env:online && s.env && (s.env.dayPhase!=null || s.env.weather!=null)
        ? [s.env.dayPhase ?? null,s.env.weather ?? null]
        : null,
      nearby:s.nearby,
      active_job:this.active?.id??null,
    },{ epoch:this.epoch,offline:!online,stale:!online || !!s.stale || s.epoch!==this.epoch,
      ...optObj,compact,autoAnchor });
    if (tracker.lastRenderStats) this.metrics.recordRuntimeRender(tracker.lastRenderStats);
    return rendered;
  }
  recordStdioMetrics(stdio) {
    if (!stdio || typeof stdio!=='object') return;
    this.metrics.recordStdioEmit(stdio);
    let shouldFlush=false;
    if (stdio.receipt_outcomes) {
      this.metrics.recordReceiptTotals(stdio.receipt_source,stdio.receipt_outcomes);
      shouldFlush=true;
    }
    if (stdio.bridge_timing) {
      this.metrics.recordBridgeTiming(stdio.bridge_timing);
      shouldFlush=true;
    }
    if (shouldFlush) this.metrics.scheduleFlush(()=>this.metricsSnapshot({ includeDiagnosis:false }));
  }
  once(id,signature,fn,onReuse) {
    const previous=this.requests.get(id);
    if (previous) {
      if (previous.signature!==signature) throw new ContractError(E.REQUEST_CONFLICT,'request_id previously used with different arguments.');
      onReuse?.();
      return previous.value;
    }
    const value=fn();
    const entry={ signature,value };
    this.requests.set(id,entry);
    if (this.requests.size>MAX_REQUESTS) {
      for (const [key,req] of this.requests) {
        if (this.requests.size<=MAX_REQUESTS) break;
        if (req.value===this.active || (this.active && req.job===this.active)) continue;
        this.requests.delete(key);
      }
    }
    if (value && typeof value.then==='function') {
      Promise.resolve(value).then(
        res=>{ if (res && typeof res==='object' && 'id' in res) entry.job=res; },
        ()=>{ if (this.requests.get(id)===entry) this.requests.delete(id); },
      );
    }
    return value;
  }
  _pruneJobs() {
    let excess=0;
    for (const job of this.jobs.values()) {
      if (job!==this.active && job.receipt) excess++;
    }
    excess-=MAX_COMPLETED_JOBS;
    if (excess<=0) return;
    for (const [id,job] of this.jobs) {
      if (excess<=0) break;
      if (job!==this.active && job.receipt) {
        this.jobs.delete(id);
        excess--;
      }
    }
  }
  _finalizeCombatTrack(track, resOrErr = null, { checkHand = true } = {}) {
    if (!track) return;
    if (checkHand) {
      const finalHand=this._safeHandItem();
      if (finalHand!==track.lastHand) {
        track.lastHand=finalHand;
        track.swaps+=1;
      }
    }
    if (this._combatTrack===track) this._combatTrack=null;
    if (resOrErr===undefined) return;
    const src=resOrErr instanceof Error ? resOrErr.details : resOrErr;
    const explicitSwaps=Number.isFinite(src?.combatWeaponSwaps) ? src.combatWeaponSwaps
      : (src?.swappedForCombat || src?.weaponSwapped ? 1 : 0);
    const totalSwaps=Math.max(track.swaps,explicitSwaps);
    if (totalSwaps>0) this.metrics.recordCombatWeaponSwap({ count:totalSwaps });
  }
  _assertOwnerHaltAcked(clientAckSeq=0) {
    if (this.stopLatch.halted && this.stopLatch.haltOrigin==='owner_chat' && this.stopLatch.haltQuerySeq!=null) {
      const haltSeq=this.stopLatch.haltQuerySeq;
      const acked=clientAckSeq>=haltSeq || this._repliedQuerySeqs.has(haltSeq);
      if (!acked) {
        throw new ContractError(E.INTERRUPTED,'Owner halt in chat must be acknowledged before starting a new script.',{
          details:{ reason:'owner_halt_unacknowledged', halt_query_seq:haltSeq },
        });
      }
    }
  }
  _compactRuntimeSnapshot() {
    try {
      const s=this.body?.snapshot?.();
      if (!s || typeof s!=='object') return null;
      return {
        ...this._profileHints(),
        ...(s.lastDeathHint && { lastDeathHint:structuredClone(s.lastDeathHint) }),
        dimension:s.dimension ?? null,
        health:s.health ?? null,
        food:s.food ?? null,
        emptySlots:s.emptySlots ?? null,
        pos:isValidPoint(s.pos) ? { x:s.pos.x, y:s.pos.y, z:s.pos.z } : null,
      };
    } catch {
      return null;
    }
  }

  _tacticalFrame() {
    try { return this.body?.tacticalFrame?.() ?? null; }
    catch { return null; }
  }

  _getPlan(id) {
    const plan=this.plans.get(id);
    if (!plan) bad('Unknown plan_id.');
    return plan;
  }

  _planStatus(plan) {
    const { budget }=plan;
    return structuredClone({
      plan_id:plan.id, plan_rev:plan.rev, job_id:plan.jobId, state:plan.state, effects:plan.effects,
      current_step:plan.current,
      confirmed_outputs:Object.fromEntries([...plan.outputs].map(([id,{ fact,...output }])=>
        [id,{ ...output,...(fact && { [fact.key]:fact.value }) }])),
       remaining_tail:plan.steps.slice(plan.next).map(({ refs, mode, checkpoint, ...step })=>step), blocker:plan.blocker,
      remaining_budget:{
        wall_ms:Math.max(0,Math.floor(plan.deadlineMono-performance.now())),
        writes:budget.writeCalls-budget.usedWriteCalls, reads:budget.readCalls-budget.usedReadCalls,
      },
    });
  }

  _planForCommand({ plan_id, expected_rev }) {
    const plan=this._getPlan(plan_id);
    if (plan.rev!==expected_rev)
      throw new ContractError(E.REQUEST_CONFLICT,'Pipeline revision changed.',{ details:{ plan_rev:plan.rev } });
    if (plan.state===P.COMPLETED || plan.state===P.CANCELLED || this.active?.plan===plan && this.active.stopping)
      bad('Pipeline is closed.');
    return plan;
  }

  _revisePlan(command) {
    const plan=this._planForCommand(command);
    const prefix=plan.steps.slice(0,plan.next);
    checkPipelineTail(prefix,command.tail);
    if (plan.blocker?.requires_revision && !command.tail.length) bad('Provide a recovery step or cancel the pipeline.');
    plan.steps=[...prefix,...command.tail];
    plan.rev++;
    plan.retry=null;
    return { plan_id:plan.id,plan_rev:plan.rev,job_id:plan.jobId,state:plan.state };
  }

  _resumePlan(command) {
    const plan=this._planForCommand(command);
    if (plan.state!==P.NEEDS_ATTENTION && plan.state!==P.OWNER_HOLD) bad('Pipeline is not paused.');
    if (plan.epoch!==this.epoch || plan.dimension!==this._safeBodyDimension())
      throw new ContractError(E.EPOCH_STALE,'Pipeline belongs to a previous connection epoch or dimension.');
    if (plan.blocker?.requires_revision && plan.blocker.plan_rev===plan.rev)
      bad('Revise the tail with a recovery step before resuming.');
    this._planTime(plan);
    return plan;
  }

  _startPlan(invocation,admission) {
    if (invocation.command.op==='resume')
      return this.startJob(invocation,{ ...admission, plan:this._resumePlan(invocation.command) });
    let retired;
    if (this.plans.size>=LIMITS.SCRIPT_PIPELINE_MAX_PLANS) {
      retired=[...this.plans.values()].find(p=>p.state===P.COMPLETED || p.state===P.CANCELLED);
      if (!retired) throw new ContractError(E.LIMIT_EXCEEDED,'Too many retained pipelines; cancel a paused plan first.');
    }
    const wallMs=LIMITS.RUN_SCRIPT_WALL_MS, { steps,silent }=invocation.command;
    const plan={
      id:randomUUID(),rev:1,state:P.READY,effects:FX.CONFIRMED,epoch:this.epoch,dimension:this._safeBodyDimension(),steps,silent,
      next:0,retry:null,current:null,blocker:null,outputs:new Map(),
      deadlineMono:performance.now()+wallMs,
      budget:{ wallMs,writeCalls:LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_WRITE_CALLS,readCalls:LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_READ_CALLS,
        usedWriteCalls:0,usedReadCalls:0 },
    };
    const job=this.startJob(invocation,{ ...admission,plan });
    if (retired) this.plans.delete(retired.id);
    this.plans.set(plan.id,plan);
    return job;
  }

  _planTime(plan) {
    const left=plan.deadlineMono-performance.now();
    if (left<=0) throw new ContractError(E.TIMEOUT,'Pipeline wall-clock budget exhausted.',{ details:{ wholeCallNotSent:true } });
    return left;
  }

  _chargePlan(plan,kind) {
    this._planTime(plan);
    const budget=plan.budget;
    const [used,limit]=kind==='write' ? ['usedWriteCalls','writeCalls'] : ['usedReadCalls','readCalls'];
    if (budget[used]>=budget[limit])
      throw new ContractError(E.LIMIT_EXCEEDED,`Pipeline ${kind} budget exhausted.`,{ details:{ wholeCallNotSent:true } });
    budget[used]++;
  }

  _observePlanFact(plan,expect) {
    this._chargePlan(plan,'read');
    if (expect.item) {
      const inv=this.body.slotSnapshot();
      return inv.epoch===this.epoch && !inv.stale && this.body.authoritativeCount(expect.item)>=expect.min
        ? { key:'item', value:expect.item, expect } : null;
    }
    const { pos, block, props }=expect;
    const world=props ? null : this.body.worldSnapshot();
    let cell=props ? this.body.observeBlocks({ positions:[pos], includeProps:true }).blocks[0] : world.readCell(pos);
    if (cell?.state!=='known') return null;
    if (block===undefined) {
      // A site anchor can be one cell above its ground witness.
      const fillable=name=>/^(air|cave_air|void_air|water|flowing_water)$/.test(name);
      let ground=pos;
      if (fillable(cell.block)) {
        ground={ ...pos,y:pos.y-1 };
        this._chargePlan(plan,'read');
        cell=world.readCell(ground);
      }
      return cell?.state==='known' && !fillable(cell.block)
        ? { key:'anchor',value:pos,expect:{ block:cell.block,pos:ground } } : null;
    }
    return cell.block===block && (!props || Object.entries(props).every(([k,v])=>cell.properties?.[k]===v))
      ? { key:'anchor',value:pos,expect } : null;
  }

  _observePlaybookAnchor(plan,playbook,ret) {
    if (playbook==='survey' && ret?.kind==='site' && isValidPoint(ret.site?.anchor)) {
      return this._observePlanFact(plan,{ pos:ret.site.anchor });
    }
    if ((playbook==='survey' || (playbook==='place' && ret?.mode==='fluid')) && isValidPoint(ret?.waterPos)) {
      return this._observePlanFact(plan,normalizePipelineExpect({ block:'water',pos:ret.waterPos,props:{ level:0 } }));
    }
    if (playbook==='survey' && ret?.kind==='blocks') {
      const top=ret.candidates?.[0], pos=top?.pos ?? top?.samplePos, block=top?.block ?? top?.name;
      if (isValidPoint(pos) && block) return this._observePlanFact(plan,normalizePipelineExpect({ block,pos }));
    }
    return null;
  }

  _resolvePlanStep(plan,step) {
    const resolve=(id,key)=>{
      const fact=plan.outputs.get(id)?.fact;
      if (fact?.key!==key || !this._observePlanFact(plan,fact.expect))
        throw new ContractError(E.BAD_ARGUMENT,`Pipeline reference "${id}.${key}" is missing or no longer valid.`,
          { details:{ reason:'stale_reference',wholeCallNotSent:true } });
      return fact.value;
    };
    const expect=step.expect && normalizePipelineExpect(mapPipelineRefs(step.expect,resolve));
    if (step.mode==='playbook') {
      return { ...normalizeRunScriptInvocation({ playbook:step.playbook,version:step.version,params:mapPipelineRefs(step.params,resolve) }), expect };
    }
    const inputs=mapPipelineRefs(step.inputs,resolve);
    // The AST-gated body receives only lexical JSON data. No reference is executable or shared.
    const binding=Object.keys(inputs).length ? `const planInputs = Object.freeze(JSON.parse(${JSON.stringify(JSON.stringify(inputs))}));\n` : '';
    return { mode:'code', code:binding+step.code, expect };
  }

  async _runPlan(job,dispatch,getTactical,checkScope) {
    const { plan,lease }=job;
    const { budget }=plan;
    const callsBefore=budget.usedReadCalls+budget.usedWriteCalls;
    let effects=FX.CONFIRMED, result={ state:J.OK, effects }, advancing=false;
    const checkAdmission=()=>{ checkScope(); this._planTime(plan); job.checkPlanFacts?.(); };
    while (!job.stopping && !job.yieldRequested && (plan.retry!==null || plan.next<plan.steps.length)) {
      while (lease.pausePromise && !job.stopping && !job.yieldRequested) await lease.pausePromise;
      if (job.stopping || job.yieldRequested) break;
      const index=plan.retry ?? plan.next, step=plan.steps[index];
      plan.current=step.id;
      let invocation, verified=false, launched=false, fact=null, reason;
      let runnableSince=advancing ? performance.now() : null;
      const checkpoint=step.checkpoint ??= { spentEdits:{ broken:0,placed:0,opened:0 },
        dispatched:false,unresolvedDispatch:false,reflexPaused:false };
      job.stepCheckpoint=checkpoint;
      job.checkPlanFacts=null;
      result={ state:J.OK,effects:FX.CONFIRMED };
      try {
        const handoff=advancing && this.runner.waitForHandoff?.();
        if (handoff) await handoff;
        if (lease.pausePromise && !job.stopping && !job.yieldRequested) {
          await this.arbiter.waitForResume(lease);
          runnableSince=runnableSince===null ? null : performance.now();
        }
        if (job.stopping || job.yieldRequested) break;
        checkAdmission();
        invocation=this._resolvePlanStep(plan,step);
        let validatedPauses=lease.pauses;
        if (step.refs.length) job.checkPlanFacts=()=>{
          if (lease.pausePromise || validatedPauses===lease.pauses) return;
          this._resolvePlanStep(plan,step);
          validatedPauses=lease.pauses;
        };
        job.stepPlaybook=invocation.playbook;
        job.stepSilent=plan.silent || step.silent || invocation.params?.silent===true;
        plan.retry=null;
        plan.next=Math.max(plan.next,index+1);
        launched=true;
        job.stepHandle=invocation.mode==='playbook'
          ? this.missionSupervisor.start(invocation,{ dispatch,checkAdmission,plan,objectiveState:checkpoint,
              waitForResume:()=>lease.pausePromise,getTactical,
              onRunnerPhases:phases=>this.metrics.recordRunnerPhases(phases),
              onVerified:()=>{ verified=true; } })
          : this.runner.start(invocation.code,dispatch,{
              includePlaybooks:/\blib\b/.test(step.code), overrideDir:this.playbookOverrideDir,
              getTactical,
              wallMs:this._planTime(plan), maxWriteCalls:budget.writeCalls-budget.usedWriteCalls,
              maxReadCalls:budget.readCalls-budget.usedReadCalls,
            });
        // Measure runnable-to-launch, including the bounded worker handoff but not reflex wait.
        if (runnableSince!==null) this.recordPhase('local_step_handoff_ms',performance.now()-runnableSince);
        this.ownerChat.handleMilestone({ playbook:invocation.playbook, episode:`${plan.id}:${step.id}`, phase:'committed', silent:job.stepSilent });
        result=await job.stepHandle.done;
        if (invocation.mode==='code') this.metrics.recordRunnerPhases(result.phases);
        if (!job.stopping && !job.yieldRequested) {
          if (lease.pausePromise) await this.arbiter.waitForResume(lease);
          checkScope(); this._planTime(plan);
        }
        const ret=result.returned;
        const escalated=ret?.status==='escalate' || ret?.escalation!=null || result.escalation!=null;
        const inline=invocation.mode==='code';
        const pausedInline=inline && checkpoint.reflexPaused && !job.yieldRequested;
        const clean=!job.stopping && !checkpoint.unresolvedDispatch && !classifyReceipt(result).isUnknown &&
          !result.unconfirmed && !escalated && !result.error &&
          (pausedInline || result.state===J.OK || job.yieldRequested && inline && Boolean(invocation.expect) && result.state===J.STOPPED);
        if (clean) {
          const eligible=inline || verified;
          if (eligible && invocation.expect) fact=this._observePlanFact(plan,invocation.expect);
          verified=eligible && (!invocation.expect || fact!==null);
          if (verified && invocation.mode==='playbook' && !invocation.expect) fact=this._observePlaybookAnchor(plan,invocation.playbook,ret);
        } else verified=false;
        if (!verified) reason=ret?.escalation?.reason ?? ret?.reason ?? result.error?.details?.reason ?? result.error?.code ??
          (pausedInline ? 'paused_by_reflex' : 'objective_unverified');
      } catch (err) {
        result={ state:J.ERROR, effects:result.effects, error:normalizeError(err) };
        verified=false;
        reason=err?.details?.reason ?? result.error.code;
      } finally {
        job.stepHandle=null;
        if (launched) this.metrics.recordForegroundStep(invocation.mode,!verified);
      }
      checkpoint.unresolvedDispatch ||= classifyReceipt(result).isUnknown;
      effects=mergeEffects(effects,result.effects,checkpoint.effects,checkpoint.unresolvedDispatch ? FX.UNKNOWN : FX.CONFIRMED);
      if (verified) {
        if (invocation?.mode==='playbook') {
          const fp=buildStallFingerprint({ playbook:invocation.playbook, params:invocation.params });
          this.memoryStore.clearStall({ worldKey:this._activeWorldKey(), targetKey:fp.targetKey });
        }
        const confirmed=invocation.mode==='playbook'
          ? result.returned?.confirmedByItem ?? result.returned?.confirmed ?? result.progress?.confirmed
          : result.progress?.confirmed;
        plan.outputs.set(step.id,{ effects:result.effects, ...(confirmed!==undefined && { confirmed }), fact });
        this.events.append('plan_progress',{ plan_id:plan.id,plan_rev:plan.rev,job_id:job.id,step_id:step.id },
          { noise:true,foldKey:`plan:${plan.id}` });
        this.ownerChat.handleMilestone({ playbook:invocation.playbook, episode:`${plan.id}:${step.id}`, phase:'verified', silent:job.stepSilent,fact });
        if (!job.yieldRequested) { advancing=true; continue; }
      }
      let stall=result.returned?.stall ?? null;
      if (!verified && !job.stopping && !job.yieldRequested && !stall && invocation?.mode==='playbook') {
        const snap=this.state===C.READY ? (()=>{ try { return this.body.snapshot?.(); } catch { return null; } })() : null;
        const fp=buildStallFingerprint({
          playbook:invocation.playbook,
          params:invocation.params,
          snapshot:snap,
          worldRev:this._safeSectionRev(),
        });
        const rec=this.memoryStore.recordStall({
          worldKey:this._activeWorldKey(),
          ...fp,
          reason:reason ?? 'blocked',
          threshold:3,
        });
        if (rec.stalled) {
          stall={
            fingerprint:rec.fingerprint,
            targetKey:rec.targetKey,
            count:rec.count,
            underlyingReason:reason ?? 'blocked',
            deferred:true,
            deferredUntil:rec.deferredUntil,
          };
          reason='stall_deferred';
        }
      }
      const heldObjective=job.yieldRequested && invocation?.mode==='playbook' && checkpoint.inventoryBaseline!=null;
      const requiresRevision=!verified && (checkpoint.dispatched && !heldObjective || checkpoint.unresolvedDispatch ||
        effects===FX.UNKNOWN || reason==='stale_reference' || reason==='stall_deferred');
      if (launched && !verified && !requiresRevision) plan.retry=index;
      job.planBlocker={ reason, requires_revision:requiresRevision, ...(stall ? { stall } : {}) };
      break;
    }
    return {
      ...result, effects, elapsed_ms:Date.now()-job.startedAt, api_calls:budget.usedReadCalls+budget.usedWriteCalls-callsBefore,
      state:job.yieldRequested || job.stopping ? J.STOPPED : result.state,
    };
  }

  _publishPlan(plan) {
    const type={ [P.COMPLETED]:'plan_finished', [P.NEEDS_ATTENTION]:'needs_attention',
      [P.OWNER_HOLD]:'owner_hold', [P.CANCELLED]:'plan_cancelled' }[plan.state];
    this.events.append(type,{
      plan_id:plan.id,plan_rev:plan.rev,job_id:plan.jobId,state:plan.state,
      effects:plan.effects,blocker:plan.blocker,
      ...(plan.finalSeq && { final_event_seq:plan.finalSeq }),
    });
  }

  _cancelPlan(plan) {
    if (plan.state===P.COMPLETED || plan.state===P.CANCELLED) return;
    plan.steps=plan.steps.slice(0,plan.next);
    plan.retry=null;
    if (this.active?.plan===plan) {
      this.active.planCancelled=true;
    } else {
      plan.state=P.CANCELLED;
      plan.blocker=null;
      this._publishPlan(plan);
    }
  }

  startJob(invocationOrCode,{ handoverSince=null, clientAckSeq=0, plan=null,
    waitingForBody=false, admissionStarted=performance.now() }={}) {
    this.ready();
    this._assertOwnerHaltAcked(clientAckSeq);
    if (this.active) throw new ContractError(E.BODY_BUSY,'Previous job has not released its Runner and body.');
    const invocation=typeof invocationOrCode==='string'
      ? { mode:'code', code:invocationOrCode, keyParts:['code',invocationOrCode] }
      : invocationOrCode;
    const isPlaybook=invocation?.mode==='playbook';
    const inputSummary=plan ? { mode:'pipeline',plan_id:plan.id,plan_rev:plan.rev } : isPlaybook
      ? {
          mode:'playbook',
          playbook:invocation.playbook,
          ...(invocation.params && Object.keys(invocation.params).length ? { params:JSON.parse(JSON.stringify(invocation.params)) } : {}),
          ...(invocation.version!==undefined ? { version:invocation.version } : {}),
        }
      : { mode:'code', code_chars:String(invocation?.code ?? '').length };
    const scriptSourceChars=plan ? JSON.stringify(invocation.command).length : isPlaybook
      ? JSON.stringify({
          playbook:invocation.playbook,
          ...(invocation.params && Object.keys(invocation.params).length ? { params:invocation.params } : {}),
          ...(invocation.version!==undefined ? { version:invocation.version } : {}),
        }).length
      : String(invocation?.code ?? '').length;
    const pendingHandover=handoverSince ?? (
      this.handoverSince!==null && !this.stopLatch.halted && !this._reflexTransition &&
      !this.arbiter.lease && !this.arbiter.revoking && !this.arbiter.dirty
        ? this.handoverSince
        : null
    );
    this.handoverSince=null;
    const id=randomUUID();
    const job={ id,stopping:false,receipt:null,synced:true,startedAt:Date.now(),inputSummary,plan,
      ...(plan && { planRev:plan.rev,stepSilent:plan.silent }) };
    const launch=()=>{
      const lease=this.arbiter.acquire(id,this.epoch,AUTONOMY_TIERS.COGNITIVE_TASK);
      delete job.reservation;
      const admissionElapsed=performance.now()-admissionStarted;
      const done=this._runJob(job,invocation,lease,scriptSourceChars,pendingHandover);
      this.recordPhase('admission_wait_ms',admissionElapsed);
      return done;
    };
    if (waitingForBody) {
      job.reservation={ epoch:this.epoch, stopGeneration:this.stopLatch.stopGeneration, controller:new AbortController(),
        deadline:Math.min(performance.now()+this.bodyReservationMs,plan?.deadlineMono ?? Infinity) };
      job.done=Promise.resolve().then(()=>this._runReservedJob(job,launch,invocation.mode,scriptSourceChars,admissionStarted));
    } else {
      job.done=launch();
    }
    if (plan) {
      plan.state=P.RUNNING; plan.jobId=id; plan.finalSeq=null; plan.blocker=null;
    }
    this.jobs.set(id,job); this.active=job;
    if (waitingForBody) this._wakeAdmissionWaiters();
    return job;
  }

  async _runReservedJob(job,launch,sourceMode,scriptSourceChars,admissionStarted) {
    const { epoch,stopGeneration,controller,deadline }=job.reservation;
    try {
      for (;;) {
        if (controller.signal.aborted) throw controller.signal.reason;
        if (this.epoch!==epoch) throw new ContractError(E.EPOCH_STALE,'Connection changed before body grant.');
        if (this.stopLatch.stopGeneration!==stopGeneration) throw new ContractError(E.INTERRUPTED,'Foreground work has been halted.');
        this.ready();
        const remaining=deadline-performance.now();
        if (remaining<=0) throw new ContractError(E.TIMEOUT,'Body reservation expired.');
        if (!this._bodyNeedsAdmissionWait({ yieldCombat:true })) return launch();
        await this._waitReflexRecoveryStep(remaining,controller.signal);
      }
    } catch (err) {
      delete job.reservation;
      const yielded=job.yieldRequested && !job.stopping;
      const stopped=yielded || job.stopping || [E.INTERRUPTED,E.EPOCH_STALE,E.NOT_CONNECTED].includes(err.code);
      const result={ state:stopped ? J.STOPPED : J.ERROR,effects:FX.CONFIRMED,dispatch:'notSent',
        elapsed_ms:Date.now()-job.startedAt,api_calls:0,
        ...(yielded ? { reason:'owner_query_yield' } : { error:normalizeError(err) }) };
      const { plan }=job;
      if (plan) {
        plan.state=job.planCancelled ? P.CANCELLED : yielded ? P.OWNER_HOLD : P.NEEDS_ATTENTION;
        plan.blocker=job.planCancelled ? null : { step_id:plan.current,plan_rev:plan.rev,
          ...(yielded && { query_seq:job.yieldQuerySeq }),
          reason:result.reason ?? result.error.code,requires_revision:false };
      }
      this.recordPhase('admission_wait_ms',performance.now()-admissionStarted);
      this.metrics.recordJob({ jobId:job.id,effects:result.effects,state:result.state,sourceMode,scriptSourceChars,
        synced:job.synced,elapsedMs:result.elapsed_ms,apiCalls:0,hadInput:false,issue:result.error?.code,
        countError:result.state===J.ERROR && !job.callErrored });
      return this._publishJobReceipt(job,result);
    }
  }

  _publishJobReceipt(job,result,compactEligible,diagnosticRows) {
    const { id,plan }=job;
    const receipt={ ...result,daemon_instance_id:this.instanceId,job_id:id,
      ...(plan && { plan_id:plan.id,plan_rev:job.planRev,plan_state:plan.state,blocker:plan.blocker }) };
    const event=this.events.append('job_finished',receipt);
    job.receipt={ ...receipt,final_event_seq:event.seq };
    job.compactReceipt=projectCompactReceipt(job.receipt,compactEligible,diagnosticRows);
    if (plan) {
      plan.finalSeq=event.seq;
      this._publishPlan(plan);
    }
    delete job.handle; delete job.lease;
    if (this.active===job) this.active=null;
    if (!this._closed && !this.disconnecting) {
      if (this.state===C.READY) this._syncLiveContainersToMemory();
      const snapshot=this.state===C.READY ? (()=>{ try { return this.body.snapshot?.(); } catch { return null; } })() : null;
      const stall=result?.returned?.stall ?? plan?.blocker?.stall ?? null;
      this.projectManager.onJobCompleted({
        worldKey:this._activeWorldKey(),
        job,
        result,
        plan,
        snapshot,
        hasPendingOwnerDirective:this._hasPendingOwnerDirective(),
        stall,
      });
    }
    this._pruneJobs();
    this.metrics.scheduleFlush(()=>this.metricsSnapshot({ includeDiagnosis:false }));
    return job.receipt;
  }

  _runJob(job,invocation,lease,scriptSourceChars,pendingHandover) {
    const { id,plan }=job;
    const isPlaybook=invocation.mode==='playbook';
    job.lease=lease;
    const acquiredAt=performance.now();
    let firstRpc=true, firstInput=true;
    const markFirstInput=()=>{
      if (!firstInput) return;
      firstInput=false;
      this.recordPhase('lease_to_first_input_ms',performance.now()-acquiredAt);
    };
    this.recordBodyState('planning');
    if (this._bodyReadiness==='ready/recovering') {
      this._bodyReadiness='ready/available';
      this._bodyReadinessReason=null;
      this.events.append('readiness',{
        state:'ready/available',
        connectionEpoch:this.epoch,
      },{ noise:true, foldKey:JSON.stringify(['readiness','ready/available',null]) });
    }
    this._resumeAutonomy();
    this.stopLatch.allowCognitiveTask();
    this._cancelPendingOwnerAcks({ clearAll:true });
    this._clearWorkAndReturnIntent('new_command',{ clearWork:true, notifyCommand:true });
    const profileMeta=this.profile ? this._getProfileMeta(this.profile) : null;
    const profileHints=this._profileHints(profileMeta);
    const allowAutoDrop=profileMeta?.allowAutoDrop!==undefined ? profileMeta.allowAutoDrop : true;
    const keepItems=Array.isArray(profileMeta?.keepItems) ? [...profileMeta.keepItems] : [];
    const stopGeneration=this.stopLatch.stopGeneration;
    const checkScope=()=>{
      lease.guard();
      this.ready();
      if (plan?.dimension!=null && plan.dimension!==this._safeBodyDimension())
        throw new ContractError(E.EPOCH_STALE,'Pipeline dimension changed.');
      if (stopGeneration!==this.stopLatch.stopGeneration || !this.stopLatch.cognitiveAllowed)
        throw new ContractError(E.INTERRUPTED,'Foreground work has been halted.');
    };
    let tactical;
    const getTactical=initial=>initial || tactical===undefined ? (tactical=this._tacticalFrame()) : tactical;
    const jobCapCounts=new Map();
    let jobTopIssue=null;
    let jobSayCalls=0, objectiveVerified=false;
    const dispatchCapability=(cap,args,op={})=>{
      const { signal,captureReceipt }=op;
      if (firstRpc) {
        firstRpc=false;
        this.recordPhase('lease_to_first_rpc_ms',performance.now()-acquiredAt);
      }
      const spec=capabilities.get(cap);
      if (!spec) throw new ContractError(E.API_UNKNOWN,'Unknown capability.');
      if (plan) {
        if (job.stepCheckpoint.unresolvedDispatch)
          throw new ContractError(E.UNCONFIRMED_EFFECT,'Pipeline fenced after an unconfirmed write.',{ details:{ wholeCallNotSent:true } });
        if (job.yieldRequested)
          throw new ContractError(E.INTERRUPTED,'Pipeline yielded to owner query.',{ details:{ dispatch:'notSent',wholeCallNotSent:true,reason:'yielded_to_owner',effects:FX.CONFIRMED } });
        if (!job.stepPlaybook) this._chargePlan(plan,spec.kind);
      }
      if (cap==='mc.say') {
        lease.guard();
        if (signal?.aborted) throw new ContractError(E.INTERRUPTED,'Script aborted.');
        this.ready();
        const rawText=typeof args?.text==='string' ? args.text : '';
        if (job.yieldRequested || lease.softYieldSignal?.aborted) {
          return { status:'blocked',sent:false,dispatch:'notSent',text:rawText,effects:FX.CONFIRMED,reason:'yielded_to_owner' };
        }
        jobCapCounts.set(cap,(jobCapCounts.get(cap)??0)+1);
        const capStartMono=performance.now();
        const recordSay=(errorCode,reason)=>this.metrics.recordCapability({
          id:cap, sub:null, kind:'read', durationMs:Math.max(0,performance.now()-capStartMono),
          startedAt:capStartMono, endedAt:performance.now(),
          errorCode, outcome:reason ? { blocked:true } : null,
          effects:FX.CONFIRMED, reason, jobId:id,
        });
        if ((isPlaybook || plan) && !(this.ownerChat.canSpeak?.({ lane:'playbook',
          silent:Boolean(job.stepSilent || invocation.params?.silent) }) ?? this.ownerChat.canNarrate())) {
          const reason=job.stepSilent || invocation.params?.silent ? 'silent' : 'companion_pacing';
          recordSay(null,reason);
          return { status:'blocked',sent:false,text:rawText,effects:FX.CONFIRMED,reason };
        }
        if (jobSayCalls>=LIMITS.SCRIPT_MAX_SAY_CALLS) {
          recordSay(null,'say_limit');
          return { status:'blocked',sent:false,text:rawText,effects:FX.CONFIRMED,reason:'say_limit' };
        }
        let safeText;
        try {
          safeText=this.commandPolicy.validatePlainChat(args?.text);
        } catch (err) {
          const norm=normalizeError(err);
          const sayReason=norm.code===E.LIMIT_EXCEEDED ? 'rate_limited'
            : norm.code===E.POLICY_DENIED ? 'policy_denied'
            : norm.code===E.BAD_ARGUMENT ? 'bad_argument' : null;
          if (!sayReason) { recordSay(norm.code,null); throw err; }
          recordSay(null,sayReason);
          return { status:'blocked',sent:false,text:rawText,effects:FX.CONFIRMED,reason:sayReason };
        }
        jobSayCalls++;
        this._cancelPendingOwnerAcks({ clearAll:true });
        this.ownerChat.recordSpeech({ lane:'playbook' });
        return (async()=>{
          let sayErr=null;
          try {
            await Promise.resolve(this.body.chat(safeText));
            this.metrics?.recordCompanionChat?.({ kind:'playbook_narration' });
            return { status:'ok',sent:true,text:safeText,effects:FX.CONFIRMED };
          } catch (err) {
            sayErr=normalizeError(err).code;
            throw err;
          } finally {
            recordSay(sayErr,null);
          }
        })();
      }
      jobCapCounts.set(cap,(jobCapCounts.get(cap)??0)+1);
      let capStart=Date.now(), capStartMono=performance.now(), capEndMono=capStartMono;
      let capErr=null, capOutcome=null;
      let capDispatch=null, capEffects=null, capReason=null, capMissing=null;
      let capFenced=false, capCursorUnknown=false, capGoalMet=null, capConfirmed=null, capDiagnosis=null;
      let capTiming=null;
      const onRunnerAbort=()=>{ this.arbiter.revoke(lease,{ preserveOverlay:Boolean(job.preserveOverlay), reason:job.revokeReason ?? (this.epoch!==lease.epoch ? REVOKE_REASONS.STALE : REVOKE_REASONS.STOPPED) }).catch(()=>{}); };
      if (signal) {
        if (signal.aborted) onRunnerAbort();
        else signal.addEventListener('abort',onRunnerAbort,{ once:true });
      }
      return (async()=>{
        let combatTrack=null,bodyCalled=false;
        try {
          const res=await this.arbiter.execute(lease,spec.kind==='write',async ctx=>{
            if (plan) {
              checkScope();
              job.checkPlanFacts?.();
              if (spec.kind==='write' && job.stepCheckpoint.unresolvedDispatch)
                throw new ContractError(E.UNCONFIRMED_EFFECT,'Pipeline fenced after an unconfirmed write.',{ details:{ wholeCallNotSent:true } });
            }
            capStart=Date.now();
            capStartMono=performance.now();
            if (spec.kind==='write') lease.action=cap;
            if (cap==='mc.attack') {
              combatTrack={ lastHand:this._safeHandItem(), swaps:0 };
              this._combatTrack=combatTrack;
            }
            const execCtx={
              ...ctx,
              ...profileHints,
              stopGeneration,
              softYieldSignal:ctx.softYieldSignal ?? lease.softYieldSignal ?? null,
              markFirstInput,
              allowAutoDrop,
              keepItems,
              ...(this.profile && { worldProfile:this.profile }),
              ...(signal && {signal:AbortSignal.any([ctx.signal,signal])}),
            };
            try {
              const observeReceipt=captureReceipt?.(cap,args);
              bodyCalled=true;
              let receipt=await this.body.execute(cap,args,{...execCtx,recordPhase:this.recordPhase});
              if (spec.kind==='write') receipt=withMutationEvidence(receipt,ctx);
              if (cap==='mc.observe' && args.what==='state') receipt={ ...receipt,...profileHints };
              // Fence before a paused lease wakes any other queued write admissions.
              if (plan && spec.kind==='write') job.stepCheckpoint.unresolvedDispatch ||= planWriteProof(receipt).isUnknown;
              observeReceipt?.(receipt);
              return receipt;
            } catch (err) {
              if (plan && spec.kind==='write' && bodyCalled) {
                const checkpoint=job.stepCheckpoint;
                const proof=planWriteProof(withMutationEvidence(err?.details,ctx),err?.code);
                checkpoint.unresolvedDispatch ||= proof.isUnknown || err?.code===E.UNCONFIRMED_EFFECT;
                checkpoint.dispatched ||= !proof.isNotSent;
              }
              throw err;
            } finally {
              capEndMono=performance.now();
              if (spec.kind==='write') lease.action=null;
              this._finalizeCombatTrack(combatTrack,undefined);
            }
          },op);
          if (capEndMono<capStartMono) capEndMono=performance.now();
          if (cap==='mc.dig' && res && typeof res==='object') {
            const obtained=Number.isFinite(res.obtained) && res.obtained>0 ? res.obtained : 0;
            const uncollected=Array.isArray(res.uncollected)
              ? res.uncollected.length
              : (Number.isFinite(res.uncollected) && res.uncollected>0 ? res.uncollected : 0);
            if (obtained>0 || uncollected>0) {
              this.metrics.recordLootCollection({ digObtained:obtained, digUncollected:uncollected });
            }
          } else if (cap==='mc.drop' && res && typeof res==='object' && (res.status==='ok' || res.status==='partial')) {
            const droppedCount=Number.isFinite(res.count) && res.count>0 ? res.count : 0;
            if (droppedCount>0) this.metrics.recordDiscard({ count:droppedCount, stacks:1 });
            const droppedIds=Array.isArray(res.entityIds) ? res.entityIds : (res.entityId!=null ? [res.entityId] : []);
            this._rememberDiscardedDrops(droppedIds,res.item,droppedCount || 1);
          } else if (cap==='mc.attack' && combatTrack) {
            this._finalizeCombatTrack(combatTrack,res,{ checkHand:false });
          }
          capOutcome=classifyCapabilityOutcome(res);
          if (plan && spec.kind==='write') {
            recordPlanWrite(job.stepCheckpoint,res,bodyCalled,null,op.mutationRecord);
          }
          if (res && typeof res==='object') {
            capDispatch=res.dispatch ?? null;
            capEffects=res.effects ?? null;
            capReason=typeof res.reason==='string' ? res.reason : null;
            capMissing=Array.isArray(res.missingEvidence) ? res.missingEvidence : null;
            capFenced=res.fenced===true || Boolean(res.fencedCells?.length);
            capCursorUnknown=res.cursorUnknown===true;
            capGoalMet=typeof res.goalMet==='boolean' ? res.goalMet : null;
            capConfirmed=res.confirmed ?? null;
            capDiagnosis=res.diagnosis ?? null;
            capTiming=res.timing ?? null;
          }
          if (capOutcome?.blocked || capOutcome?.unconfirmed || capOutcome?.knownRejected) {
            this._lastIssueReason=capReason ?? (capOutcome.unconfirmed ? 'unconfirmed' : capOutcome.knownRejected ? 'rejected' : 'blocked');
            this._lastIssueAt=Date.now();
          } else if (spec.kind==='write' && res?.effects===FX.CONFIRMED && !capOutcome) {
            this._lastIssueReason=null;
          }
          if (this.epoch===lease.epoch && !lease.signal.aborted) {
            if (cap==='mc.attack' && res?.killed===true && res.status==='ok' && res.effects===FX.CONFIRMED && !capOutcome) {
              this.ownerChat.handlePostCombat({ target:res.target,killed:true,killCredit:res.killCredit,
                episode:args.targetId ?? `${id}:${jobCapCounts.get(cap)}` });
            }
          }
          if (spec.kind==='write' && res && typeof res==='object' &&
              this.epoch===lease.epoch && !this.stopLatch.halted && !lease.signal.aborted &&
              !capOutcome?.unconfirmed && res.status!=='blocked' && res.status!=='unconfirmed' &&
              res.confirmed!==false && res.reached!==false) {
            const hasConfirmedWork=res.effects===FX.CONFIRMED || (res.confirmed ?? 0)>0 || (res.confirmedBlocks ?? 0)>0 ||
              (res.placed ?? 0)>0 || (res.broken ?? 0)>0 || (res.obtained ?? 0)>0 || res.reached===true;
            if (hasConfirmedWork) {
              const candidatePos=res.workAnchor?.pos ?? res.workAnchor ?? this._safeBodyPos() ?? res.anchorPos ?? res.pos;
              if (isValidPoint(candidatePos)) {
                this._setWorkAnchor(candidatePos,{ epoch:lease.epoch, stopGeneration:this.stopLatch.stopGeneration });
              }
            }
          }
          return res;
        } catch (err) {
          capEndMono=Math.max(capEndMono,performance.now());
          this._finalizeCombatTrack(combatTrack,err,{ checkHand:false });
          capErr=normalizeError(err).code;
          capDispatch=err?.details?.dispatch ?? null;
          capEffects=err?.details?.effects ?? null;
          capReason=typeof err?.details?.reason==='string' ? err.details.reason :
            (cap==='mc.move' && capErr===E.TIMEOUT ? 'move_timeout' : null);
          capFenced=err?.details?.fenced===true || Boolean(err?.details?.fencedCells?.length);
          capCursorUnknown=err?.details?.cursorUnknown===true;
          capConfirmed=err?.details?.confirmed ?? null;
          capDiagnosis=err?.details?.diagnosis ?? null;
          capTiming=err?.details?.timing ?? null;
          if (plan && spec.kind==='write') {
            recordPlanWrite(job.stepCheckpoint,err?.details,bodyCalled,capErr,op.mutationRecord);
          }
          this._lastIssueReason=capReason ?? capErr;
          this._lastIssueAt=Date.now();
          throw err;
        } finally {
          signal?.removeEventListener('abort',onRunnerAbort);
          if (!jobTopIssue) {
            jobTopIssue=capErr ?? capReason ?? (capOutcome?.unconfirmed ? 'unconfirmed' : capOutcome?.knownRejected ? 'rejected' : capOutcome?.blocked ? 'blocked' : null);
          }
          const capDurationMs=Math.max(0,capEndMono-capStartMono);
          this.metrics.recordCapability({
            id:cap, sub:extractCapSubAction(cap,args), kind:spec.kind,
            durationMs:capDurationMs, startedAt:capStartMono, endedAt:capEndMono,
            errorCode:capErr, outcome:capOutcome,
            phases:navigationPhases(capTiming),
            confirmMs:(cap==='mc.use' || cap==='mc.dig') && !capErr && capReason!=='paused_by_reflex' ? capDurationMs : null,
            dispatch:capDispatch, effects:capEffects, reason:capReason, missingEvidence:capMissing,
            fenced:capFenced, cursorUnknown:capCursorUnknown, goalMet:capGoalMet,
            confirmed:capConfirmed, diagnosis:capDiagnosis, jobId:id,
            foregroundMode:bodyCalled && spec.kind==='write' ? (isPlaybook || job.stepPlaybook ? 'playbook' : 'code') : null,
          });
        }
      })();
    };
    const dispatch=async (cap,args,ctx)=>{
      getTactical();
      try { return await dispatchCapability(cap,args,ctx); }
      finally {
        if (this.epoch===lease.epoch && !lease.signal.aborted) {
          const prevTactical=tactical, nextTactical=this._tacticalFrame();
          tactical=nextTactical;
          if (nextTactical && (prevTactical?.rev!==nextTactical.rev || prevTactical?.epoch!==nextTactical.epoch ||
              prevTactical?.dimension!==nextTactical.dimension)) {
            try { this.ownerChat?.handleTacticalTransition?.(prevTactical,nextTactical); }
            catch (err) { console.warn('Owner chat tactical transition failed:',err); }
          }
        }
      }
    };
    const runtimeSnapshot=!isPlaybook && !plan ? this._compactRuntimeSnapshot() : null;
    try {
      job.handle=plan
        ? {
            done:Promise.resolve().then(()=>this._runPlan(job,dispatch,getTactical,checkScope)),
            stop:()=>job.stepHandle?.stop(),
          }
        : isPlaybook
        ? this.missionSupervisor.start(invocation,{
            dispatch,getTactical,checkAdmission:checkScope,
            waitForResume:()=>lease.pausePromise,
            onRunnerPhases:phases=>this.metrics.recordRunnerPhases(phases),
            onVerified:()=>{ objectiveVerified=true; },
          })
        : this.runner.start(invocation.code,dispatch,{
            getTactical,
            includePlaybooks:/\blib\b/.test(invocation.code),
            ...(this.playbookOverrideDir!==undefined ? { overrideDir:this.playbookOverrideDir } : {}),
            ...(runtimeSnapshot ? { runtimeCtx:{ snapshot:runtimeSnapshot } } : {}),
          });
    } catch(err) { this.arbiter.release(lease); throw err; }
    if (pendingHandover!==null) this.recordPhase('handover_gap_ms',acquiredAt-pendingHandover);
    return job.handle.done.catch(err=>({
      state:J.ERROR,
      error:normalizeError(err),
      effects:FX.UNKNOWN,
      ...(err?.phases ? { phases:err.phases } : {}),
      ...(err?.prewarm_outcome ? { prewarm_outcome:err.prewarm_outcome } : {}),
    })).then(async result=>{
      const compactEligible=result?.compactEligible, diagnosticRows=result?.stderrRows;
      const phases=result.phases??{};
      if (!plan && !isPlaybook) this.metrics.recordRunnerPhases(phases);
      let yielded=Boolean(job.yieldRequested && !job.stopping);
      let needRevoke=(result.state!==J.OK && !yielded) || job.stopping || Boolean(lease.write);
      if (!needRevoke && this.arbiter.lease===lease) {
        try {
          let rel=this.body.releaseControlKeys?.();
          if (rel && typeof rel.then==='function') rel=await rel;
          if (rel===false) needRevoke=true;
        } catch {
          needRevoke=true;
        }
      }
      if (needRevoke) {
        const revokeReason=job.stopping ? (job.revokeReason ?? REVOKE_REASONS.STOPPED) : (yielded ? REVOKE_REASONS.STOPPED : (this.epoch!==lease.epoch ? REVOKE_REASONS.STALE : REVOKE_REASONS.PHYSICAL_FAILURE));
        try { await this.arbiter.revoke(lease,{ preserveOverlay:Boolean(job.preserveOverlay), reason:revokeReason }); }
        catch(err) { result={ ...result,state:J.ERROR,error:normalizeError(err),effects:FX.UNKNOWN }; }
      } else {
        this.arbiter.release(lease);
      }
      yielded ||= Boolean(plan && job.yieldRequested && !job.stopping);
      if ((job.stopping || yielded) && !this.arbiter.dirty)
        result={ ...result,state:J.STOPPED,...(yielded && { reason:'owner_query_yield' }) };
      if (lease.mutationRecord && (lease.mutationRecord.hasPendingMutation() || this.arbiter.hasActiveWriteFence(lease.mutationRecord)))
        result={ ...result,effects:FX.UNKNOWN };
      const detail=lease.lastWriteError?.details;
      const isCleanYieldDetail=Boolean(yielded && detail?.reason==='yielded_to_owner' && detail?.dispatch==='notSent');
      const detailMatters=Boolean(detail && !isCleanYieldDetail && (job.stopping || detail.effects===FX.UNKNOWN));
      const runnerProgress=result?.progress ?? null;
      const includeProgress=Boolean(detailMatters ||
        result.state!==J.OK || result.effects!==FX.CONFIRMED || job.stopping || yielded);
      const bodyProgress=includeProgress ? buildCompactBodyProgress(
        detailMatters ? detail : null,
        runnerProgress
      ) : null;
      if (detailMatters)
        result={ ...result,effects:this.arbiter.dirty ? FX.UNKNOWN : mergeEffects(result.effects,detail.effects),...(bodyProgress && { body_progress:bodyProgress }) };
      else if (bodyProgress)
        result={ ...result,body_progress:bodyProgress };
      if (bodyProgress || runnerProgress) {
        this.metrics.recordProgressReport(summarizeProgressMetrics(bodyProgress,runnerProgress));
      }
      this.active=null;
      if (yielded && !job.stepSilent && invocation.params?.silent!==true && !this.stopLatch.halted && this.state===C.READY &&
          !this.active && !this.arbiter.lease && !this.arbiter.revoking && !this.arbiter.dirty) {
        this.ownerChat?.triggerMicroExpression?.('turn',{ ownerName:job.yieldOwnerName ?? null });
      }
      const markHandover=()=>{
        if (result.state!==J.OK || job.stopping || this.epoch!==lease.epoch || this.state!==C.READY ||
            this.stopLatch.halted || this.active || this._reflexTransition ||
            this.arbiter.lease || this.arbiter.revoking || this.arbiter.dirty) return;
        this.handoverSince=performance.now();
        this.recordBodyState('handover');
      };
      // Receipt timing stays unchanged if a concurrent revoke is still releasing controls.
      if (lease.cleanup && this.arbiter.lease===lease) lease.cleanup.then(markHandover,()=>{});
      else markHandover();
      if (plan) {
        plan.effects=mergeEffects(plan.effects,result.effects);
        plan.state=job.planCancelled ? P.CANCELLED : result.effects===FX.UNKNOWN ? P.NEEDS_ATTENTION :
          yielded ? P.OWNER_HOLD : job.planBlocker || result.state!==J.OK ? P.NEEDS_ATTENTION : P.COMPLETED;
        plan.blocker=plan.state===P.OWNER_HOLD || plan.state===P.NEEDS_ATTENTION ? {
          step_id:plan.current,
          plan_rev:plan.rev,
          ...(yielded && { query_seq:job.yieldQuerySeq }),
          reason:result.effects===FX.UNKNOWN ? 'unknown_effects' :
            yielded ? 'owner_query_yield' : job.planBlocker?.reason ?? result.error?.code ?? job.revokeReason ?? 'pipeline_interrupted',
          requires_revision:result.effects===FX.UNKNOWN || job.planBlocker?.requires_revision===true,
        } : null;
        if (plan.state===P.NEEDS_ATTENTION && result.state===J.OK) result={ ...result,state:J.ERROR,
          error:normalizeError(new ContractError(E.UNCONFIRMED_EFFECT,'Pipeline did not verify the current objective.',{ details:plan.blocker })) };
      } else if (objectiveVerified && result.state===J.OK && result.effects!==FX.UNKNOWN) {
        this.ownerChat.handleMilestone({ playbook:invocation.playbook, episode:id, phase:'verified', silent:invocation.params?.silent===true });
      }
      const countError=result.state===J.ERROR && !job.callErrored;
      if (countError) job.erroredCounted=true;
      let topCap=null, topCapCalls=0;
      for (const [k,v] of jobCapCounts) { if (v>topCapCalls) { topCap=k; topCapCalls=v; } }
      const retJson=JSON.stringify(result.returned??null);
      this.metrics.recordJob({
        jobId:id, effects:result.effects ?? null, topCap, issue:result.error?.code ?? jobTopIssue ?? null,
        prewarmOutcome:phases.prewarm_outcome ?? result.prewarm_outcome,
        phases:{fork_to_ready_ms:phases.fork_to_ready_ms,first_rpc_ms:phases.first_rpc_ms},
        sourceMode:invocation.mode, scriptSourceChars,
        stderrGeneratedChars:(result.stderr??'').length,
        returnedCharsSent:retJson.length, returnedBytesSent:Buffer.byteLength(retJson,'utf8'),
        synced:job.synced, elapsedMs:result.elapsed_ms ?? (Date.now()-job.startedAt),
        apiCalls:result.api_calls ?? 0, truncated:result.truncated, state:result.state,
        hadInput:!firstInput,
        countError,
      });
      if (isPlaybook) {
        this.metrics.recordMission({
          escalated:result.returned?.status==='escalate',
          segments:Number.isFinite(result.returned?.attempts) ? result.returned.attempts : 1,
          completed:result.state===J.OK && result.returned?.status!=='escalate',
        });
      }
      if (!plan) this.metrics.recordForegroundStep(invocation.mode,result.state!==J.OK || isPlaybook && !objectiveVerified);
      for (const ms of phases.action_gaps_ms??[]) this.recordPhase('action_gap_ms',ms);
      return this._publishJobReceipt(job,result,compactEligible,diagnosticRows);
    });
  }
  cancel(job,{ preserveOverlay=false, reason=REVOKE_REASONS.STOPPED }={}) {
    if (!job.stopping && !job.receipt) {
      job.stopping=true;
      job.preserveOverlay=Boolean(preserveOverlay);
      job.revokeReason=reason;
      // Revoke synchronously, then kill the worker without awaiting a hung physical callback.
      if (job.reservation) {
        const code=reason===REVOKE_REASONS.STALE ? E.EPOCH_STALE : E.INTERRUPTED;
        job.reservation.controller.abort(new ContractError(code,'Body reservation canceled before dispatch.'));
        if (!preserveOverlay && this.arbiter.lease) this.arbiter.revoke(this.arbiter.lease,{ reason }).catch(()=>{});
      } else {
        this.arbiter.revoke(job.lease,{ preserveOverlay:job.preserveOverlay, reason }).catch(()=>{});
        job.handle.stop();
      }
    } else if (!preserveOverlay && this.arbiter.lease && this.arbiter.lease!==job.lease) {
      this.arbiter.revoke(this.arbiter.lease,{ reason }).catch(()=>{});
    }
    return job.done;
  }
  _requestOwnerSoftYield(job,event,msg={}) {
    if (!job || job.stopping || job.receipt || job.yieldRequested) return;
    job.yieldRequested=true;
    job.yieldQuerySeq=event?.seq ?? null;
    job.yieldOwnerName=msg?.name ?? null;
    if (job.reservation) {
      job.reservation.controller.abort(new ContractError(E.INTERRUPTED,'Body reservation yielded to owner order.'));
      return;
    }
    // Soft-yield NEVER engages persistent StopLatch.
    this.arbiter.requestSoftYield(job.lease,{ reason:'owner_query_yield', querySeq:job.yieldQuerySeq });
    const handle=job.plan ? job.stepHandle : job.handle;
    if (typeof handle?.softYield==='function') {
      handle.softYield({ reason:'owner_query_yield', querySeq:job.yieldQuerySeq });
      return;
    }
    const pendingWrite=job.lease?.write;
    if (!pendingWrite) {
      handle?.stop?.();
      return;
    }
    const stopAfterWrite=()=>{
      if (!job.receipt && !job.stopping) {
        handle?.stop?.();
      }
    };
    pendingWrite.then(stopAfterWrite,stopAfterWrite);
  }
  async call(name,args={}, opts={}) {
    const startedAt=Date.now(), reqText=JSON.stringify(args??{});
    const callMeta={ countScriptError:true };
    let errorCode=null, reply;
    try {
      reply=await this._dispatchCall(name,args,{ ...opts, _callMeta:callMeta });
      return reply;
    } catch (err) {
      const normalized=normalizeError(err);
      errorCode=normalized.code;
      reply={ error:normalized };
      throw err;
    } finally {
      const resText=JSON.stringify(reply??{});
      this.metrics.recordToolCall({
        name,
        requestChars:reqText.length,
        responseChars:resText.length,
        requestTokens:estimateTokens(reqText),
        responseTokens:estimateTokens(resText),
        durationMs:Date.now()-startedAt,
        errorCode,
        countScriptError:callMeta.countScriptError,
      });
      this.metrics.scheduleFlush(()=>this.metricsSnapshot({ includeDiagnosis:false }));
    }
  }
  recordSyncReceipt(client, receipt) {
    if (!client || !receipt?.final_event_seq || !receipt?.job_id) return;
    let map=this.issuedSyncReceipts.get(client);
    if (!map) { map=new Map(); this.issuedSyncReceipts.set(client,map); }
    map.set(receipt.job_id,{ instanceId:receipt.daemon_instance_id??this.instanceId, finalEventSeq:receipt.final_event_seq });
    if (map.size>64) map.delete(map.keys().next().value);
  }
  recordDelivery(receipt, { autoAcked=false, savedChars=0 }={}) {
    if (!this.deliveredJobs.has(receipt.job_id) && !autoAcked && !receipt.acked) {
      const stderrText=receipt.stderr ?? '';
      this.metrics.recordStderrEmitted(stderrText.length,Buffer.byteLength(stderrText,'utf8'));
      const retText=receipt.returned !== undefined ? JSON.stringify(receipt.returned) : '';
      if (retText.length > 0) {
        this.metrics.recordReturnedEmitted(retText.length,Buffer.byteLength(retText,'utf8'));
      }
    }
    this.metrics.recordJobFinishedDelivery({
      chars:JSON.stringify(receipt).length,
      duplicate:this.deliveredJobs.has(receipt.job_id),
      autoAcked,
      savedChars,
    });
    this.deliveredJobs.add(receipt.job_id);
    while (this.deliveredJobs.size>MAX_DELIVERED_JOBS) {
      this.deliveredJobs.delete(this.deliveredJobs.values().next().value);
    }
  }
  _bodyNeedsAdmissionWait({ yieldCombat=false }={}) {
    const lease=this.arbiter.lease ?? this.arbiter.pausedLease;
    if (lease?.tier===AUTONOMY_TIERS.COGNITIVE_TASK && lease.jobId!=='reflex' && lease.priority!=='idle') {
      throw new ContractError(E.BODY_BUSY,'Another job owns the body.');
    }
    if (this._reflexTransition || this.arbiter.revoking) return true;
    if (!lease) return Boolean(this._activeReflex);
    const canYield=(this.arbiter.canPreempt(AUTONOMY_TIERS.COGNITIVE_TASK) || lease.priority==='idle' ||
      (yieldCombat && lease.tier===AUTONOMY_TIERS.COMBAT_DEFENSE && this._activeReflex?.lease===lease));
    if (lease===this.arbiter.lease && canYield && !lease.nonPreemptible && !lease.signal.aborted &&
      !lease.mutationRecord?.hasPendingMutation() && !this.arbiter.hasActiveWriteFence(lease.mutationRecord)) {
      this._yieldReflexForJob(lease);
    }
    return true;
  }

  _yieldReflexForJob(lease) {
    const priorReflex=this._activeReflex;
    const transition={ tier:AUTONOMY_TIERS.COGNITIVE_TASK,source:'run_script' };
    this._reflexTransition=transition;
    void (async()=>{
      try {
        await this.arbiter.revoke(lease,{ reason:REVOKE_REASONS.PREEMPTED });
        if (priorReflex?.lease===lease) await priorReflex.settled;
        const queued=this._queuedReflex;
        this._queuedReflex=null;
        const intent=queued && this._parseReflexProposal(queued.payload);
        if (intent && !(intent.tier===AUTONOMY_TIERS.BODY_MAINTENANCE && intent.urgent===false)) {
          this._reflexTransition=null;
          this.onReflex(queued.payload);
        }
      } catch {
        // The arbiter quarantines failed cleanup; admission checks report BODY_DIRTY.
      } finally {
        if (this._reflexTransition===transition) this._reflexTransition=null;
        this._wakeAdmissionWaiters();
      }
    })();
  }

  async _waitReflexRecoveryStep(maxMs, signal) {
    if (maxMs<=0 || signal?.aborted) return;
    let timer, wake;
    try {
      await new Promise(resolve=>{
        wake=resolve;
        this._admissionWaiters.add(wake);
        signal?.addEventListener('abort',wake,{ once:true });
        timer=setTimeout(wake,maxMs);
      });
    } finally {
      clearTimeout(timer);
      this._admissionWaiters.delete(wake);
      signal?.removeEventListener('abort',wake);
    }
  }
  async _dispatchCall(name,args={}, { client='local',signal,delivered,deliveredQuerySeqs,desktopCompact,stateAck,onEnvelope,_callMeta }={}) {
    const parsedInvocation=checkArgs(name,args);
    const isCompact=Boolean(desktopCompact ?? this.desktopCompact);
    const renderRuntime=({ gap=false, keepalive=false }={})=>{
      const hasExplicitRev=Object.hasOwn(args,'state_rev');
      const forceFull=args.full_state===true;
      let baseRev;
      let isAutoBase=false;
      if (!forceFull) {
        if (hasExplicitRev) {
          baseRev=args.state_rev;
        } else if (isCompact && stateAck && typeof stateAck==='object' && stateAck.epoch===this.epoch) {
          baseRev=Number.isSafeInteger(stateAck.rev)
            ? stateAck.rev
            : Number.isSafeInteger(stateAck.anchor_rev)
              ? stateAck.anchor_rev
              : undefined;
          isAutoBase=baseRev!==undefined;
        }
      }
      const snapshot=this.state===C.READY ? this.body.snapshot() : {};
      const rendered=this.runtime(client,{
        compact:isCompact,
        autoAnchor:isCompact,
        forceFull,
        gap,
        baseRev,
        explicitBaseRev:hasExplicitRev,
        isAutoBase,
        keepalive,
      },snapshot);
      if (isCompact && typeof onEnvelope==='function') {
        const meta=this.trackers.get(client)?.lastRenderMeta;
        if (meta) {
          onEnvelope({
            epoch:meta.epoch,
            rev:meta.rev,
            base_rev:meta.baseRev,
            anchor_rev:meta.anchorRev,
            is_delta:meta.isDelta,
            ...(meta.isDelta ? { full_runtime_state:meta.fullText } : {}),
          });
        }
      }
      const { baseAnchor }=this._profileHints(), { lastDeathHint }=snapshot;
      return { runtime_state:rendered,...(baseAnchor && { baseAnchor }),...(lastDeathHint && { lastDeathHint }) };
    };
    if (name==='status') {
      if (args.plan_id!==undefined) return this._planStatus(this._getPlan(args.plan_id));
      if (args.job_id!==undefined) this.metrics.recordRecoveryLookup();
      return this.status(args.job_id, args.metrics === true, args.capabilities === true, { desktopCompact: isCompact });
    }
    if (name==='memory') {
      const isReadMemory=['recall','world_get','project_status','knowledge_search'].includes(args.action) ||
        (args.action==='commitments' && (!args.op || args.op==='list'));
      if (!isReadMemory && this.controller && this.controller!==client) {
        throw new ContractError(E.BODY_BUSY,'Another attached driver holds control.');
      }
      return this._handleMemoryCall(args);
    }
    if (name==='get_events') {
      this._checkProjectWait();
      const attention=args.wait_mode==='attention';
      this.advanceProcessedAfter(client,args.after);
      const issuedForClient=this.issuedSyncReceipts.get(client);
      const deliveredList=Array.isArray(delivered)?delivered:null;
      const deliveredQuerySet=Array.isArray(deliveredQuerySeqs) && deliveredQuerySeqs.length ? new Set(deliveredQuerySeqs) : null;
      const isJobFinishedAcked=(event)=>{
        if (event?.type!=='job_finished') return false;
        if (event.acked===true) return true;
        if (event.daemon_instance_id!==this.instanceId) return false;
        if (args.ack_job_id===event.job_id && args.ack_final_seq===event.final_event_seq) return true;
        const issued=issuedForClient?.get(event.job_id);
        return Boolean(
          issued?.instanceId===this.instanceId &&
          issued?.finalEventSeq===event.final_event_seq &&
          deliveredList?.some(d=>d && d.daemon_instance_id===this.instanceId && d.job_id===event.job_id && d.final_event_seq===event.final_event_seq)
        );
      };
      const wakeFilter=(event)=>{
        if (!event || typeof event!=='object') return false;
        if (event.type==='query') return (!attention || isAttentionEvent(event)) &&
          !this._repliedQuerySeqs.has(event.seq) && !deliveredQuerySet?.has(event.seq);
        if (event.type==='job_finished') return !isJobFinishedAcked(event) && (!attention || isAttentionEvent(event));
        if (attention) return isAttentionEvent(event);
        if (event.type==='death' || event.type==='respawn' || event.type==='dimension' || event.type==='disconnected') return true;
        if (event.type==='connection' && (event.state==='offline' || event.state==='ready')) return true;
        if (event.type==='stop' || event.type==='owner_halt' || event.type==='vital_trapped' ||
            event.type==='decision_needed' || event.type==='wait_triggered') return true;
        if (event.type==='reflex') return event.tier<=AUTONOMY_TIERS.COMBAT_DEFENSE;
        return false;
      };
      const page=await this.events.waitForEvents({ after:args.after,waitS:args.wait_s,limit:args.limit,signal,attention,wakeFilter });
      const events=page.events.map(event=>{
        if (event.type!=='job_finished') return event;
        const {type,seq,event_id,at,daemon_instance_id,job_id,final_event_seq,state,effects}=event;
        const sameInstance=daemon_instance_id===this.instanceId;
        const explicitAck=sameInstance && args.ack_job_id===job_id && args.ack_final_seq===final_event_seq;
        const issued=issuedForClient?.get(job_id);
        const autoAck=sameInstance && issued?.instanceId===this.instanceId && issued?.finalEventSeq===final_event_seq &&
          !!deliveredList?.some(d=>d && d.daemon_instance_id===this.instanceId && d.job_id===job_id && d.final_event_seq===final_event_seq);
        if (explicitAck || autoAck) {
          const compacted={
            type,seq,event_id,at,daemon_instance_id,job_id,final_event_seq,state,effects,
            ...(event.error?.code ? { error_code:event.error.code } : {}),
            ...(event.body_progress ? { body_progress:event.body_progress } : {}),
            acked:true,
          };
          const savedChars=Math.max(0,JSON.stringify(event).length-JSON.stringify(compacted).length);
          this.recordDelivery(compacted,{ autoAcked:!explicitAck && autoAck, savedChars });
          return compacted;
        }
        const compactReceipt=this.jobs.get(job_id)?.compactReceipt;
        const outEvent=isCompact
          ? (compactReceipt ? { type,seq,event_id,at,...compactReceipt } : projectCompactReceipt(event))
          : event;
        this.recordDelivery(outEvent);
        if (sameInstance) this.recordSyncReceipt(client,event);
        return outEvent;
      });
      const slimKeepalive=Boolean(isCompact && !page.gap && args.full_state!==true && this.active && events.length===0);
      return { ...page,events,...renderRuntime({ gap:page.gap, keepalive:slimKeepalive }) };
    }
    if (this.controller && this.controller!==client && name!=='stop')
      throw new ContractError(E.BODY_BUSY,'Another attached driver holds control.');
    if (name==='connect') {
      const pending=this.connect(args.profile); this.controller=client;
      try { await pending; return this.status(); }
      catch(err) { if (this.controller===client) this.controller=null; throw err; }
    }
    if (name==='disconnect') return this.disconnect();
    if (name==='stop') {
      const plan=args.plan_id!==undefined ? this._getPlan(args.plan_id) : null;
      if (plan && this.active?.plan!==plan) {
        this._cancelPlan(plan);
        return this._planStatus(plan);
      }
      const targeted=args.job_id!==undefined || plan!==null;
      const job=args.job_id!==undefined ? this.jobs.get(args.job_id) : this.active;
      if (targeted && !job) bad('Unknown job_id.');
      if (targeted && (!this.active || this.active.id!==args.job_id) && job.receipt) {
        return job.receipt;
      }
      const now=Date.now();
      if (targeted) {
        const stopping={ state:'stopping',job_id:job.id,...(job.plan && { plan_id:job.plan.id,plan_rev:job.plan.rev }) };
        if (job.plan) {
          this._cancelPlan(job.plan);
          if (job.stopping) return stopping;
        }
        const hasActiveOverlay=Boolean(
          (this.arbiter.lease && this.arbiter.lease!==job.lease) ||
          this._reflexTransition
        );
        this.handoverSince=null;
        this._clearWorkAndReturnIntent('stop');
        if (!hasActiveOverlay) {
          this._syncStopLatch('cancelTask',now);
        }
        this.cancel(job,{ preserveOverlay:true });
        return stopping;
      }
      this._cancelPendingOwnerAcks({ clearAll:true });
      const generation=this._syncStopLatch('stop',now,{ origin:'tool_stop' });
      this.events.append('stop',{ stop_generation:generation },{ attentionOnly:true });
      for (const plan of this.plans.values()) this._cancelPlan(plan);
      this.handoverSince=null;
      this.recordBodyState('stopped');
      this._clearWorkAndReturnIntent('stop');
      this._wakeAdmissionWaiters();
      if (job?.receipt) {
        if (!this.active && this.arbiter.lease) await this.arbiter.revoke(this.arbiter.lease,{ reason:REVOKE_REASONS.STOPPED });
        return job.receipt;
      }
      if (!job) {
        if (this.state===C.READY) {
          if (this.arbiter.dirty && !this.arbiter.lease) {
            return { state:J.STOPPED,body_dirty:true };
          }
          if (!this.arbiter.lease && this.arbiter.revoking) await this.arbiter.waitUntilClear();
          if (this.arbiter.dirty && !this.arbiter.lease) {
            return { state:J.STOPPED,body_dirty:true };
          }
          const lease=this.arbiter.lease??this.arbiter.acquire('stop',this.epoch,AUTONOMY_TIERS.VITAL_ESCAPE);
          await this.arbiter.revoke(lease,{ reason:REVOKE_REASONS.STOPPED });
        }
        return { state:J.STOPPED };
      }
      this.cancel(job,{ reason:REVOKE_REASONS.STOPPED }); return { state:'stopping',job_id:job.id };
    }
    if (name==='say') return this.once(args.request_id,JSON.stringify([name,args.text,args.reply_to ?? null]),()=>{
      this.ready(); this.controller??=client;
      const safeText=this.commandPolicy.validatePlainChat(args.text);
      if (args.reply_to!=null) this._cancelPendingOwnerAcks({ replyTo:args.reply_to });
      this.ownerChat.recordSpeech({ lane: 'owner' });
      return Promise.resolve(this.body.chat(safeText)).then(()=>{
        if (args.reply_to!=null) this._rememberRepliedQuery(args.reply_to);
        return { sent:true };
      });
    });
    this.advanceProcessedAfter(client,args.processed_after);
    // Delivery proof from this attachment cannot cover a future arrival.
    const deliveredQueries=deliveredQuerySeqs && new Set([...deliveredQuerySeqs].filter(seq=>seq<=this.events.seq));
    const effectiveAckSeq=this.processedAfter.get(client)??0;
    const pendingOrder=(event,forAdmission=false)=>{
      if (event.type!=='query' || event.seq<=(this.processedAfter.get(client)??0) || this._repliedQuerySeqs.has(event.seq) ||
          (!forAdmission && deliveredQueries?.has(event.seq))) return null;
      const order=event.owner_intent ?? classifyOwnerOrder(event.text);
      return order==='stop' || (order==='directive' && event.local_answered!==true) ? order : null;
    };
    const listPendingQueries=({ forAdmission=false }={})=>this.events.rows.flatMap(({event})=>{
      const order=pendingOrder(event,forAdmission);
      return order ? [{
        seq:event.seq,name:event.name ?? null,text:event.text ?? '',at:event.at,
        local_acked:Boolean(event.local_acked),owner_intent:order,
        ...(event.local_ack_text ? { local_ack_text:event.local_ack_text } : {}),
      }] : [];
    });
    const hasPendingOrder=()=>this.events.rows.some(({event})=>pendingOrder(event));
    const invocation=parsedInvocation ?? normalizeRunScriptInvocation(args);
    const dedupSig=JSON.stringify([name,...invocation.keyParts]);
    const pipeline=invocation.command;
    if (pipeline?.op==='revise') return this.once(args.request_id,dedupSig,()=>this._revisePlan(pipeline));
    const admissionStarted=performance.now();
    let handoverSince=null, waitingForBody=false;
    if (!this.requests.has(args.request_id)) {
      if (pipeline?.op==='resume') this._resumePlan(pipeline);
      const checkPrePending=()=>{
        this.ready();
        this._assertOwnerHaltAcked(effectiveAckSeq);
        if (this.active) throw new ContractError(E.BODY_BUSY,'Previous job has not released its Runner and body.');
        const pending=listPendingQueries({ forAdmission:true });
        if (!pending.length) return null;
        const stop=pending.find(q=>q.owner_intent==='stop');
        if (stop) this._executeLocalOwnerHalt(stop);
        this.handoverSince=null;
        return {
          state:stop ? J.STOPPED : 'deferred',
          reason:stop ? 'owner_stop_pending' : 'owner_query_pending',
          owner_query_pending:stop?.seq ?? pending[0].seq,
          pending_queries:pending,
          ...renderRuntime(),
        };
      };

      const preReply=checkPrePending();
      if (preReply) return preReply;
      const stopGeneration=this.stopLatch.stopGeneration, epoch=this.epoch;
      const candidateHandover=this.stopLatch.halted ? null : this.handoverSince;
      this.handoverSince=null;
      const deadline=performance.now()+this.reflexAdmissionWaitMs;
      let waited=false;
      while (this._bodyNeedsAdmissionWait()) {
        const remaining=deadline-performance.now();
        if (remaining<=0) { waitingForBody=true; break; }
        waited=true;
        await this._waitReflexRecoveryStep(remaining,signal);
        if (this.requests.has(args.request_id)) break;
        if (signal?.aborted || this.stopLatch.stopGeneration!==stopGeneration || this.epoch!==epoch) {
          throw new ContractError(E.INTERRUPTED,'Aborted while waiting for the body.');
        }
        const midReply=checkPrePending();
        if (midReply) return midReply;
      }
      if (!waited && !waitingForBody) handoverSince=candidateHandover;
      if (signal?.aborted && !this.requests.has(args.request_id))
        throw new ContractError(E.INTERRUPTED,'Aborted before body admission.');
    }
    const job=this.once(args.request_id,dedupSig,()=>{
      this.controller??=client;
      const admission={ handoverSince,clientAckSeq:effectiveAckSeq,waitingForBody,admissionStarted };
      return pipeline ? this._startPlan(invocation,admission) : this.startJob(invocation,admission);
    },()=>this.metrics.recordRecoveryLookup());
    let timer, onAbort, offQuery;
    try {
      if (signal?.aborted) throw new ContractError(E.INTERRUPTED,'Receipt transport closed; recover by request_id.');
      if (!job.receipt && !job.reservation && !hasPendingOrder()) {
        const races=[
          job.done,
          new Promise(resolve=>{ timer=setTimeout(resolve,this.syncWaitMs); }),
        ];
        if (signal) {
          races.push(new Promise((_,reject)=>{
            onAbort=()=>reject(new ContractError(E.INTERRUPTED,'Receipt transport closed; recover by request_id.'));
            signal.addEventListener('abort',onAbort,{ once:true });
          }));
        }
        do {
          const queryWake=new Promise(resolve=>{
            offQuery=this.events.onQuery(()=>{ if (hasPendingOrder()) resolve('query'); });
          });
          const winner=await Promise.race([...races,queryWake]);
          offQuery(); offQuery=null;
          // Eviction or a concurrent acknowledgment can make a query wake stale.
          if (winner!=='query') break;
        } while (!job.receipt && !hasPendingOrder());
      }
      if (signal?.aborted) throw new ContractError(E.INTERRUPTED,'Receipt transport closed; recover by request_id.');
      const result=job.receipt??{ state:J.RUNNING,job_id:job.id,
        ...(job.reservation && { phase:'waiting_for_body' }),
        ...(job.plan && { plan_id:job.plan.id,plan_rev:job.planRev,plan_state:P.RUNNING }) };
      if (!job.receipt) job.synced=false;
      let outResult=result;
      if (result.final_event_seq) {
        outResult=isCompact ? job.compactReceipt : result;
        this.recordDelivery(outResult);
        this.recordSyncReceipt(client,result);
      }
      const pendingQueries=listPendingQueries();
      const finalPendingSeq=pendingQueries[0]?.seq;
      return {
        ...outResult,
        ...(finalPendingSeq!==undefined && { owner_query_pending:finalPendingSeq, pending_queries:pendingQueries }),
        ...renderRuntime(),
      };
    } catch (err) {
      if (job.erroredCounted) {
        if (_callMeta) _callMeta.countScriptError=false;
      } else if (!job.receipt) {
        job.callErrored=true;
      }
      throw err;
    } finally {
      clearTimeout(timer);
      offQuery?.();
      if (onAbort) signal?.removeEventListener('abort',onAbort);
    }
  }
  async close() {
    this._closed=true;
    this._cancelPendingOwnerAcks({ clearAll:true });
    this._clearReconnectTimer();
    this.events.close();
    await this.disconnect();
    this._wakePhaseWaiters();
    await this.runner?.close?.();
    await this.memoryStore?.flush?.();
    await this.metrics.flushNow(()=>this.metricsSnapshot({ includeDiagnosis:false }));
    this._unbindBody();
  }
}
