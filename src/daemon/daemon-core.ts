import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  API_VERSION,
  PROTOCOL_VERSION,
  LIMITS,
  CONNECTION_STATES as C,
  JOB_STATES as J,
  PLAN_STATES as P,
  EFFECT_CERTAINTY as FX,
  ERROR_CODES as E,
  ContractError,
  normalizeError,
  PLAYBOOK_CATALOG,
  SCRIPT_CAPABILITIES,
  isValidPoint,
  normalizeRunScriptInvocation,
  normalizePipelineInvocation,
  DEFAULT_DEFENSIVE_EDIT_ALLOWANCE,
} from '../contracts/index.js';
import { CommandPolicy, OwnerRegistry } from '../policy/index.js';
import { BodyPort, MineflayerAdapter, ReflexScheduler } from '../body/index.js';
import { AUTONOMY_TIERS, StopLatch } from '../body/autonomy-stack.js';
import { ScriptRunner } from '../runner/index.js';
import { ActionArbiter, REVOKE_REASONS } from './action-arbiter.js';
import { EventLog, isAttentionEvent } from './event-log.js';
import { FlightRecorder } from './flight-recorder.js';
import { MetricsTracker, estimateTokens } from './metrics-tracker.js';
import { MissionSupervisor } from './mission-supervisor.js';
import { MemoryStore } from './memory-store.js';
import { KnowledgeAdvisor } from './knowledge-advisor.js';
import { ProjectManager } from './project-manager.js';
import {
  OwnerChatController,
  classifyOwnerOrder,
  DEFAULT_OWNER_ACK_COOLDOWN_MS,
} from './owner-chat.js';
import { RuntimeStateTracker } from './runtime-state-tracker.js';
import {
  bad,
  capabilities,
  checkArgs,
  listPlaybookSummaries,
  normalizeReconnectConfig,
  projectCompactReceipt,
} from './receipt-projector.js';
import { memoryToolHandlerMethods } from './memory-tool-handler.js';
import { reflexOrchestratorMethods } from './reflex-orchestrator.js';
import { planRunnerMethods } from './plan-runner.js';
import { jobQueueManagerMethods } from './job-queue-manager.js';
import type { DaemonHost } from './daemon-host.js';

const MAX_COMPLETED_JOBS = 200;
const MAX_REQUESTS = 500;
const MAX_DELIVERED_JOBS = 500;
const MAX_REPLIED_QUERY_SEQS = 512;
const MAX_INBOUND_CHAT_CHARS = 256;
const REFLEX_FAST_SETTLE_MS = 250;
const BODY_RESERVATION_MS = 30_000;
const PERMANENT_DISCONNECT_RE = /auth|ban|banned|duplicate|already logged|version|mismatch|whitelist|kick/i;

function sanitizeInboundChatText(raw: unknown): string {
  return String(raw ?? '').replace(/[\x00-\x1f\x7f]/g, '').slice(0, MAX_INBOUND_CHAT_CHARS);
}

export interface DaemonCoreOptions {
  body?: any;
  runner?: any;
  commandPolicy?: any;
  owners?: any;
  profiles?: Iterable<string> | Map<string, any>;
  profileMeta?: any;
  resolveProfileServices?: ((profile: string) => any) | null;
  reconnect?: any;
  syncWaitMs?: number;
  reflexAdmissionWaitMs?: number;
  bodyReservationMs?: number;
  eventLog?: EventLog;
  cleanupMs?: number;
  metricsPath?: string | null;
  metrics?: MetricsTracker;
  tracePath?: string | null;
  trace?: FlightRecorder;
  desktopCompact?: boolean;
  ownerAck?: boolean;
  ownerAckCooldownMs?: number;
  ambientChat?: boolean;
  ambientCooldownMs?: number;
  ownerAwayThresholdMs?: number;
  playbookOverrideDir?: string;
  overrideDir?: string;
  memoryDir?: string | null;
  memoryStore?: MemoryStore | null;
}

type MemoryToolHandlerMethods = typeof memoryToolHandlerMethods;
type ReflexOrchestratorMethods = typeof reflexOrchestratorMethods;
type PlanRunnerMethods = typeof planRunnerMethods;
type JobQueueManagerMethods = typeof jobQueueManagerMethods;

export interface DaemonCore
  extends MemoryToolHandlerMethods,
    ReflexOrchestratorMethods,
    PlanRunnerMethods,
    JobQueueManagerMethods {}

export class DaemonCore implements DaemonHost {
  body: any;
  runner: any;
  commandPolicy: any;
  owners: any;
  profiles!: Set<string>;
  profileMeta: any;
  resolveProfileServices!: ((profile: string) => any) | null;
  events!: EventLog;
  desktopCompact: boolean;
  playbookOverrideDir: string | undefined;
  ownerAck: boolean;
  ownerAckCooldownMs: number;
  reflexAdmissionWaitMs: number;
  bodyReservationMs: number;
  _lastIssueReason: string | null;
  _lastIssueAt: number;
  _discardedDropIds: Map<any, any>;
  _combatTrack: { lastHand: any; swaps: number } | null;
  _repliedQuerySeqs: Set<number>;
  jobQueue: any[];
  queuePaused: boolean;
  queuePauseReason: string | null;
  maxQueueDepth: number;
  _drainingQueue: boolean;
  reconnectConfig: { maxAttempts: number; baseDelayMs: number; maxDelayMs: number } | null;
  syncWaitMs: number;
  metrics: MetricsTracker;
  trace: FlightRecorder;
  recordPhase: (phase: string, ms: unknown) => void;
  recordBodyState: (state: string) => void;
  handoverSince: number | null;
  arbiter: ActionArbiter;
  stopLatch: StopLatch;
  reflex: ReflexScheduler;
  ownerChat: OwnerChatController;
  memoryStore: MemoryStore;
  knowledgeAdvisor: KnowledgeAdvisor;
  projectManager: ProjectManager;
  missionSupervisor: MissionSupervisor;
  instanceId: string;
  epoch: number;
  state: string;
  deliveredJobs: Set<string>;
  issuedSyncReceipts: Map<string, Map<string, { instanceId: string; finalEventSeq: number }>>;
  jobs: Map<string, any>;
  requests: Map<string, { signature: string; value: any; job?: any }>;
  trackers: Map<string, RuntimeStateTracker>;
  controller: string | null;
  plans: Map<string, any>;
  processedAfter: Map<string, number>;
  _phaseWaiters: Set<() => void>;
  _admissionWaiters: Set<() => void>;
  _cleanupChain: Promise<void>;
  _reconnectTimer: ReturnType<typeof setTimeout> | null;
  _reconnectAttempts: number;
  _closed: boolean;
  _boundBody: any;
  _activeReflex: { lease: any; settled: Promise<any>; silent: boolean } | null;
  _queuedReflex: { intent: any; payload: any } | null;
  _reflexTransition: { tier: number; source: string } | null;
  _bodyReadiness: string | null;
  _bodyReadinessReason: string | null;
  active?: any;
  profile?: string | null;
  connecting?: Promise<any> | null;
  disconnecting?: Promise<any> | null;
  onDrop: (pkt?: Record<string, any>) => void;
  onContainerObserved: (pkt?: Record<string, any>) => void;
  onEquipmentChange: () => void;
  onServerInventory: (pkt?: Record<string, any>) => void;
  onChat: (msg: Record<string, any>) => void;
  onVitalTrapped: (evt?: Record<string, any>) => void;
  onReadiness: (e?: Record<string, any>) => void;
  onLifecycle: (e?: Record<string, any>) => void;
  onNoise: (evt?: Record<string, any>) => void;
  onFallWater: (report?: Record<string, any>) => void;
  onBodyTrace: (ev?: Record<string, any>) => void;
  onReflex: (intents: any) => Promise<void>;

  constructor({ body=new MineflayerAdapter(),runner=new ScriptRunner(), commandPolicy=new CommandPolicy(),
    owners=new OwnerRegistry(),profiles=['local'],profileMeta=null,resolveProfileServices=null,reconnect=false,
    syncWaitMs=LIMITS.RUN_SCRIPT_SYNC_WAIT_MS,reflexAdmissionWaitMs=REFLEX_FAST_SETTLE_MS,bodyReservationMs=BODY_RESERVATION_MS,
    eventLog=new EventLog(),cleanupMs, metricsPath=null, metrics, tracePath=null, trace,
    desktopCompact=false, ownerAck=true, ownerAckCooldownMs=DEFAULT_OWNER_ACK_COOLDOWN_MS,
    ambientChat=true, ambientCooldownMs, ownerAwayThresholdMs,
    playbookOverrideDir, overrideDir,
    memoryDir=process.env.GEMINI_OVO_MEMORY_DIR ?? null, memoryStore=null }: DaemonCoreOptions = {}) {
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
    this.jobQueue=[];
    this.queuePaused=false;
    this.queuePauseReason=null;
    this.maxQueueDepth=LIMITS.RUN_SCRIPT_MAX_QUEUE_DEPTH;
    this._drainingQueue=false;
    this.reconnectConfig=normalizeReconnectConfig(reconnect);
    this.syncWaitMs=Math.min(syncWaitMs,LIMITS.RUN_SCRIPT_SYNC_WAIT_MS);
    this.metrics=metrics ?? new MetricsTracker({ metricsPath });
    this.trace=trace ?? new FlightRecorder({ tracePath, getEpoch:()=>this.epoch });
    const recordOverrideLoaded = (details: Array<{ name: string; path: string; sha256: string }>) => {
      if (!Array.isArray(details) || details.length === 0) return;
      this.trace.record({
        cat: 'queue',
        event: 'playbook_override_loaded',
        level: 'warn',
        ok: true,
        detail: {
          count: details.length,
          overrides: details.map((d) => ({ name: d.name, sha256: d.sha256 })),
        },
      });
    };
    if (this.runner && typeof this.runner === 'object' && 'onOverrideLoaded' in this.runner) {
      const prevOnOverride = typeof this.runner.onOverrideLoaded === 'function' ? this.runner.onOverrideLoaded : null;
      this.runner.onOverrideLoaded = (details: Array<{ name: string; path: string; sha256: string }>) => {
        recordOverrideLoaded(details);
        prevOnOverride?.(details);
      };
    }
    this.recordPhase=(phase,ms)=>this.metrics.recordPhaseTiming(phase,ms);
    this.recordBodyState=state=>this.metrics.recordBodyState(state);
    this.handoverSince=null;
    this.arbiter=new ActionArbiter(body,{
      cleanupMs,
      onAvailable:()=>this._wakeAdmissionWaiters(),
      onTrace:(ev)=>this.trace.record(ev),
    });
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
    this.knowledgeAdvisor=new KnowledgeAdvisor();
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
      onOverrideLoaded: recordOverrideLoaded,
    });
    this.instanceId=randomUUID(); this.epoch=0; this.state=C.OFFLINE;
    this.deliveredJobs=new Set(); this.issuedSyncReceipts=new Map(); this.jobs=new Map(); this.requests=new Map(); this.trackers=new Map(); this.controller=null;
    this.plans=new Map();
    this.processedAfter=new Map();
    this._phaseWaiters=new Set(); this._admissionWaiters=new Set(); this._cleanupChain=Promise.resolve(); this._reconnectTimer=null; this._reconnectAttempts=0; this._closed=false; this._boundBody=null;
    this._activeReflex=null; this._queuedReflex=null; this._reflexTransition=null;
    this._bodyReadiness=null; this._bodyReadinessReason=null;
    this.onDrop=(pkt: Record<string, any> = {})=>{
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
    this.onContainerObserved=(pkt: Record<string, any> = {})=>{
      this._handleContainerObserved?.(pkt);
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
    this.onServerInventory=(pkt?: Record<string, any>)=>{
      this.onEquipmentChange();
      if (pkt?.epoch===this.epoch && this.state===C.READY) {
        this.ownerChat.handleInventory();
        this._checkProjectWait();
      }
    };
    this.onChat=(msg: Record<string, any>)=>{
      if ((this.state!==C.READY && this.state!==C.SPAWNING) || this.disconnecting || this._closed || msg.epoch!==this.epoch) return;
      const role=typeof this.owners.getRole==='function'
        ? this.owners.getRole(msg)
        : (this.owners.isOwner(msg) ? 'owner' : 'stranger');
      const text=sanitizeInboundChatText(msg.text);
      const safeMsg=text===msg.text ? msg : { ...msg, text };
      if (role!=='owner') {
        const social=this.state===C.READY
          ? this.ownerChat.handleSocialChat(safeMsg,{ role,memoryStore:this.memoryStore,worldKey:this._activeWorldKey() })
          : null;
        this.trace.record({
          cat:'chat', event:'inbound', ok:true,
          detail:{ role, speaker:msg.name, decision:social?.decision ?? null },
        });
        this.events.append('chat',{
          name:msg.name,
          text,
          role,
          untrusted:true,
          ...(msg.whisper && { channel:'whisper' }),
          ...(social?.decision && { social_decision:social.decision }),
          ...(social?.commitmentRequest && { commitment_request:social.commitmentRequest }),
        },{ noise:true,foldKey:JSON.stringify(['chat',msg.name,text]) });
        this._checkProjectWait({ name:msg.name,text });
        return;
      }
      const order=classifyOwnerOrder(text);
      this.trace.record({
        cat:'chat', event:order ? `owner_${order}` : 'owner_chat',
        level:order==='stop' ? 'warn' : 'info',
        ok:true,
        detail:{ speaker:msg.name, len:text.length },
      });
      if (order==='stop') {
        const event=this.events.append('query',{ name:msg.name,text,untrusted:true,local_acked:false,owner_intent:order });
        this._executeLocalOwnerHalt(event,safeMsg);
        return;
      }
      if (!order) this.metrics.recordCompanionChat({ kind:'non_directive',duringJob:Boolean(this.active && !this.active.stopping && !this.active.yieldRequested) });
      this.ownerChat.handleOwnerOffer(safeMsg);
      const prep: any=this.ownerChat.prepareOwnerQuery(safeMsg,{ epoch:msg.epoch, isSpawning:this.state===C.SPAWNING, order });
      const localAnswered=Boolean(prep.local_acked && (prep.answered ?? prep.local_answered ?? (prep.kind==='tier1')));
      const event=this.events.append('query',{
        name:msg.name,
        text,
        untrusted:true,
        ...(order && { owner_intent:order }),
        local_acked:Boolean(prep.local_acked),
        local_answered:localAnswered,
        ...(prep.tier1Answered && { local_answer_pending:true }),
        ...(prep.local_ack_text ? { local_ack_text:prep.local_ack_text } : {}),
      });
      this.ownerChat.afterQueryAppended(event,safeMsg,prep);
      if (!order) this._checkProjectWait({ name:msg.name,text });
      if (order==='directive') {
        this._wakeAdmissionWaiters();
        if (this.jobQueue.length>0 && !this.queuePaused) {
          this._pauseQueue('owner_query_yield',{ querySeq:event?.seq ?? null });
        }
        if (this.active) this._requestOwnerSoftYield(this.active,event,safeMsg);
      }
    };
    this.onVitalTrapped=(evt: Record<string, any> = {})=>{
      if (evt.epoch!==this.epoch || this.state!==C.READY || this.disconnecting || this._closed) return;
      this.events.append('vital_trapped',{
        hazard:evt.hazard ?? 'drowning',
        ...(evt.oxygen!=null && { oxygen:evt.oxygen }),
        ...(isValidPoint(evt.pos) && { pos:{ x:evt.pos.x, y:evt.pos.y, z:evt.pos.z } }),
      },{ noise:false });
    };
    this.onReadiness=(e: Record<string, any> = {})=>{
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
    this.onLifecycle=(e: Record<string, any> = {})=>{
      const { epoch,type }=e;
      if (epoch!==this.epoch || this.state===C.OFFLINE || this.disconnecting) return;
      if (type==='readiness') { this.onReadiness(e); return; }
      if (['end','error','kicked'].includes(type)) {
        this.trace.record({
          cat:'conn', event:type, level:type==='error' ? 'error' : 'warn', ok:false,
          reason:typeof e.reason==='string' ? e.reason : type, urgent:true,
        });
        if (this._canTransientReconnect(type,e)) { this._scheduleTransientReconnect(); return; }
        this.disconnect().catch(()=>{}); return;
      }
      if (['death','respawn','dimension'].includes(type)) {
        // #112: Capture death cause & coordinates BEFORE bumpEpoch clears _combatTrack and session state.
        const deathCause=type==='death'
          ? (e.deathCause ?? e.cause ?? (this.reflex as any)?.active?.hazard ?? (this.reflex as any)?.active?.ruleId ?? this._lastIssueReason ?? null)
          : null;
        const deathPos=type==='death' ? (e.deathPos ?? e.lastDeathHint?.pos ?? this._safeBodyPos() ?? null) : null;
        const deathDimension=type==='death' ? (e.deathDimension ?? e.lastDeathHint?.dimension ?? this._safeBodyDimension() ?? null) : null;
        this.trace.record({
          cat:'conn', event:type, level:type==='death' ? 'error' : 'info',
          ok:type!=='death', urgent:type==='death',
          detail:(e.dimension || deathCause || deathPos) ? {
            ...(e.dimension ? { dimension:e.dimension } : {}),
            ...(deathCause ? { deathCause } : {}),
            ...(deathPos ? { deathPos } : {}),
            ...(deathDimension ? { deathDimension } : {}),
          } : null,
        });
        this.stopLatch.onLifecycle(type);
        this._clearJobQueue(type);
        this._clearWorkAndReturnIntent(type);
        // #113: Mark active pipeline cancelled on death/dimension so it transitions to CANCELLED and releases cleanly.
        if ((type==='death' || type==='dimension') && this.active?.plan) {
          this.active.planCancelled=true;
        }
        this.projectManager?.updateTurnState?.({
          worldKey:this._activeWorldKey(),
          phase:type==='death' ? 'needs_decision' : 'idle',
          trigger:type,
          queueLen:0,
          queuePaused:false,
          activeJobId:null,
        });
        this.bumpEpoch(type); this.setPhase(C.SPAWNING);
        if (type==='dimension' && e.dimension) this._syncDimension(e.dimension);
        const enrichedEvent=type==='death'
          ? { ...e, ...(deathCause && { deathCause }), ...(deathPos && { deathPos }), ...(deathDimension && { deathDimension }) }
          : e;
        const deathAdvisories=type==='death' ? this._adviseForEvent('death',{ result:enrichedEvent }) : undefined;
        this.events.append(type,{
          connectionEpoch:this.epoch,
          ...(e.dimension?{ dimension:e.dimension }:{}),
          ...(deathCause?{ deathCause }:{}),
          ...(deathPos?{ deathPos }:{}),
          ...(deathDimension?{ deathDimension }:{}),
          ...(deathAdvisories?{ advisories:deathAdvisories }:{}),
        },{ noise:false });
        const next=this.epoch;
        const activeJob=this.active;
        const lease=this.arbiter.lease;
        const paused=this.arbiter.pausedLease;
        if (lease && !lease.signal.aborted) lease.controller.abort();
        if (paused && paused!==lease && !paused.signal.aborted) paused.controller.abort();
        const cleanup=this._cleanupChain.catch(()=>{}).then(async ()=>{
          await Promise.all([
            activeJob && !activeJob.receipt && Promise.resolve(this.cancel(activeJob,{ reason:REVOKE_REASONS.STALE })).catch(()=>{}),
            lease && this.arbiter.revoke(lease,{ reason:REVOKE_REASONS.STALE }),
            paused && paused!==lease && this.arbiter.revoke(paused,{ reason:REVOKE_REASONS.STALE }),
          ]);
        });
        this._cleanupChain=cleanup.catch(()=>{});
        if (type==='death') { cleanup.catch(()=>{}); return; }
        Promise.all([cleanup,Promise.resolve().then(()=>this.body.waitForSpawn(next))]).then(()=>{
          if (this.epoch!==next || this.state!==C.SPAWNING) return;
          if (this.arbiter.dirty) return this.disconnect();
          this.setPhase(C.READY);
          if (type==='dimension') {
            const snap=(()=>{ try { return this.body.snapshot?.(); } catch { return null; } })();
            const tac=this._tacticalFrame();
            const dimAdvisories=this._adviseForEvent('dimension',{ snapshot:snap, tactical:tac });
            if (dimAdvisories?.length) {
              this.projectManager?.emitDecisionNeeded?.({
                worldKey:this._activeWorldKey(),
                trigger:'dimension',
                advisories:dimAdvisories,
                hasPendingOwnerDirective:this._hasPendingOwnerDirective(),
                queueLen:this.jobQueue.length,
                queuePaused:this.queuePaused,
                forceEdge:true,
              });
            }
          }
        }).catch(()=>{ if (this.epoch===next) this.disconnect().catch(()=>{}); });
      }
    };
    this.onNoise=(evt: Record<string, any> = {})=>{
      const { epoch,type,text }=evt;
      if (epoch===this.epoch && this.state===C.READY) {
        this.events.append(type,{ text },{ noise:true,foldKey:type });
        this.ownerChat.handleEnvironment(evt);
        this._checkProjectWait();
      }
    };
    this.onFallWater=(report: Record<string, any> = {})=>{
      const isUnknown = report?.effects === FX.UNKNOWN;
      const isFailed = report?.ok === false || report?.status === 'failed' || report?.status === 'blocked';
      if (!isUnknown && !isFailed) return;
      this.trace.record({
        cat:'reflex',
        event:'fallWater',
        level:isUnknown ? 'error' : 'warn',
        ok:false,
        reason:typeof report?.reason==='string' ? report.reason : (isUnknown ? 'unknown_effects' : 'fall_water_failed'),
        urgent:isUnknown,
        detail:report,
      });
    };
    this.onBodyTrace=(ev: Record<string, any> = {})=>{
      if (!ev || typeof ev.event!=='string') return;
      this.trace.record({
        cat:ev.cat ?? 'reflex',
        event:ev.event,
        level:ev.level ?? 'info',
        epoch:typeof ev.epoch==='number' ? ev.epoch : undefined,
        job_id:ev.job_id ?? null,
        plan_id:ev.plan_id ?? null,
        request_id:ev.request_id ?? null,
        step_id:ev.step_id ?? null,
        ms:typeof ev.ms==='number' ? ev.ms : null,
        ok:typeof ev.ok==='boolean' ? ev.ok : null,
        reason:typeof ev.reason==='string' ? ev.reason : null,
        urgent:ev.urgent === true,
        detail:ev.detail ?? null,
      });
    };
    this.onReflex=(intents: any)=>this.runReflex(intents).catch((err: any)=>{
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

  _bindBodyAutonomy(body: any = this.body) {
    body?.bindAutonomyStack?.(this.reflex.stack, this.stopLatch, {
      arbiter: this.arbiter,
      isForegroundActive: () => this._isForegroundReserved(),
    });
  }

  _cancelPendingOwnerAcks(opts: Record<string, any> = {}) {
    this.ownerChat?.cancelPendingAcks?.(opts);
  }

  _rememberRepliedQuery(seq: number) {
    if (!Number.isSafeInteger(seq) || seq < 1) return;
    this._repliedQuerySeqs.delete(seq);
    this._repliedQuerySeqs.add(seq);
    while (this._repliedQuerySeqs.size > MAX_REPLIED_QUERY_SEQS) {
      this._repliedQuerySeqs.delete(this._repliedQuerySeqs.values().next().value!);
    }
  }

  _resumeAutonomy() {
    this.stopLatch.resumeAutonomy?.();
    this.body?.resumeAutonomy?.();
    this.body?.driver?.stopLatch?.resumeAutonomy?.();
  }

  _syncStopLatch(method: string | null, now = Date.now(), meta?: any) {
    const gen = method ? (this.stopLatch as any)[method](now, meta) : this.stopLatch.stopGeneration;
    this.body?.setStopGeneration?.(gen, now);
    return gen;
  }

  _wakeAdmissionWaiters() {
    for (const wake of [...this._admissionWaiters]) wake();
  }

  _executeLocalOwnerHalt(event: any, msg: Record<string, any> = {}) {
    const now = Date.now();
    const querySeq = event?.seq ?? null;
    const gen = this._syncStopLatch('stop', now, { origin: 'owner_chat', querySeq });
    this._clearJobQueue('owner_halt');
    for (const plan of this.plans.values()) this._cancelPlan(plan);
    this.projectManager?.updateTurnState?.({
      worldKey: this._activeWorldKey(),
      phase: 'idle',
      trigger: 'owner_halt',
      queueLen: 0,
      queuePaused: false,
      activeJobId: null,
    });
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
    this._boundBody.off?.('container_observed',this.onContainerObserved);
    this._boundBody.off?.('serverInventory',this.onServerInventory);
    this._boundBody.off?.('serverEquipment',this.onEquipmentChange);
    this._boundBody.off?.('fallWater',this.onFallWater);
    this._boundBody.off?.('trace',this.onBodyTrace);
    this._boundBody=null;
  }
  _bindBody(body: any) {
    if (!body || this._boundBody===body) return;
    this._unbindBody();
    this._boundBody=body;
    this.body=body;
    this.arbiter.body=body;
    this.body?.bindFallWaterArbiter?.(this.arbiter,this.stopLatch,{
      onPreempt:(ctx: Record<string, any> = {})=>{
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
      onRelease:()=>{
        this._resumePausedLeaseIfIdle();
      },
      onDirty:()=>{
        this.arbiter.markDirty('fall_water_unknown');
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
    body.on?.('container_observed',this.onContainerObserved);
    body.on?.('serverInventory',this.onServerInventory);
    body.on?.('serverEquipment',this.onEquipmentChange);
    body.on?.('fallWater',this.onFallWater);
    body.on?.('trace',this.onBodyTrace);
  }
  _applyProfileServices(profile: string) {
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
  _waitForSpawnLifecycle(): Promise<void> {
    if (this.state===C.READY || this.state===C.OFFLINE || this.disconnecting) return Promise.resolve();
    return new Promise<void>(resolve=>{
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
  _canTransientReconnect(type: string, event: any) {
    if (!this.reconnectConfig || this._closed || this.connecting || !this.profile) return false;
    if (type==='kicked') return false;
    const reasonText=event?.reason instanceof Error ? event.reason.message : String(event?.reason ?? '');
    if (reasonText && PERMANENT_DISCONNECT_RE.test(reasonText)) return false;
    return this._reconnectAttempts<this.reconnectConfig.maxAttempts;
  }
  _scheduleTransientReconnect() {
    const attempt=++this._reconnectAttempts;
    const profile=this.profile;
    const delayMs=Math.min(this.reconnectConfig!.maxDelayMs,this.reconnectConfig!.baseDelayMs*(2**(attempt-1)));
    this.disconnect({ preserveReconnect:true }).then(()=>{
      if (this._closed || this.disconnecting || this.state!==C.OFFLINE || this.connecting) return;
      this._clearReconnectTimer();
      this._reconnectTimer=setTimeout(()=>{
        this._reconnectTimer=null;
        if (this._closed || this.disconnecting || this.state!==C.OFFLINE || this.connecting) return;
        this.connect(profile!,{ fromReconnect:true }).catch(()=>{
          if (!this._closed && !this.disconnecting && this.state===C.OFFLINE && this._reconnectAttempts<this.reconnectConfig!.maxAttempts) {
            this._scheduleTransientReconnect();
          } else if (!this.disconnecting && this.state===C.OFFLINE) {
            this.controller=null;
          }
        });
      },delayMs);
      this._reconnectTimer.unref?.();
    }).catch(()=>{});
  }
  _getProfileMeta(profile: string | null | undefined) {
    if (!this.profileMeta) return null;
    if (this.profileMeta instanceof Map) return this.profileMeta.get(profile) ?? null;
    if (typeof this.profileMeta==='object') {
      if (Object.hasOwn(this.profileMeta,profile!) && this.profileMeta[profile!] && typeof this.profileMeta[profile!]==='object') {
        return this.profileMeta[profile!];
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
  _profileHints(meta: any = this._getProfileMeta(this.profile)) {
    const dim=this._safeBodyDimension();
    const memHome=!meta?.home && this.profile
      ? this.memoryStore?.getHome(this._activeWorldKey(this.profile),{ dimension:dim })
      : null;
    const resolvedHome=meta?.home
      ? { dimension:'overworld', ...meta.home }
      : (memHome ? { x:memHome.x, y:memHome.y, z:memHome.z, dimension:memHome.dimension ?? 'overworld' } : null);
    return { home:resolvedHome,
      ...(!resolvedHome && meta?.baseAnchor && { baseAnchor:{ dimension:'overworld',...meta.baseAnchor } }),
      defensiveEditAllowance:meta?.defensiveEditAllowance ?? DEFAULT_DEFENSIVE_EDIT_ALLOWANCE };
  }
  setPhase(state: string) {
    this.state=state;
    if (state===C.READY) {
      const liveReadiness=this.body?.readinessState?.();
      this._bodyReadiness=(liveReadiness==='ready/recovering' || liveReadiness==='recovering')
        ? 'ready/recovering'
        : 'ready/available';
    } else {
      this._bodyReadiness=null;
    }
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
  _adviseForEvent(eventType: string, extra: Record<string, any> = {}) {
    if (!this.knowledgeAdvisor || !eventType) return undefined;
    try {
      const profile = this.profile ?? 'local';
      const snapshot = extra.snapshot !== undefined
        ? extra.snapshot
        : (this.state === C.READY ? (() => { try { return this.body.snapshot?.(); } catch { return null; } })() : null);
      const tactical = extra.tactical !== undefined ? extra.tactical : this._tacticalFrame();
      const characterMemory = this.memoryStore?.getCharacterSync?.(profile) ?? null;
      return this.knowledgeAdvisor.advise({
        ...extra,
        eventType,
        snapshot,
        tactical,
        characterMemory,
        epoch: this.epoch,
        onHit: (ids, meta) => {
          for (const id of ids) {
            this.memoryStore?.recordHabitHit?.(profile, id, meta);
          }
        },
      });
    } catch {
      return undefined;
    }
  }
  bumpEpoch(lifecycleEvent?: string) {
    this.ownerChat?.resetForEpoch?.();
    this.knowledgeAdvisor?.reset?.();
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
  metricsSnapshot(opts: Record<string, any> = {}) {
    const snap = this.metrics.snapshot({
      bodyTelemetry:this.body.telemetry?.() ?? null,
      eventStats:this.events.stats(),
      connectionState:this.state,
      connectionEpoch:this.epoch,
      ...opts,
    });
    if (opts?.includeTraces !== false) {
      snap.recent_traces = this.trace.recent(20);
    }
    return snap;
  }
  _turnSummary() {
    return this.projectManager.getTurnState({
      worldKey:this._activeWorldKey(),
      queueLen:this.jobQueue.length,
      queuePaused:this.queuePaused,
      activeJobId:this.active?.id ?? null,
    });
  }
  status(jobId?: string, includeMetrics = false, includeCapabilities = false, { desktopCompact = this.desktopCompact }: { desktopCompact?: boolean } = {}) {
    if (jobId!==undefined) {
      const job=this.jobs.get(jobId); if (!job) bad('Unknown job_id.');
      if (job.queued && !job.receipt) {
        const pos=this.jobQueue.findIndex(e=>e.job===job)+1;
        return {
          job_id:job.id, state:J.QUEUED, queue_pos:pos, queue_len:this.jobQueue.length, queue_paused:this.queuePaused,
          ...(job.plan && { plan_id:job.plan.id, plan_rev:job.plan.rev, plan_state:job.plan.state }),
          ...(job.inputSummary ? { input:job.inputSummary } : {}),
        };
      }
      if (!job.receipt) return { job_id:job.id,state:job.stopping?'stopping':J.RUNNING,
        ...(job.reservation && { phase:'waiting_for_body' }),...(job.inputSummary ? { input:job.inputSummary } : {}) };
      return desktopCompact ? job.compactReceipt : job.receipt;
    }
    const lastDeathHint=this.state!==C.OFFLINE ? this._compactRuntimeSnapshot()?.lastDeathHint : null;
    const out: Record<string, any>={ daemon_instance_id:this.instanceId,protocol_version:PROTOCOL_VERSION,api_version:API_VERSION,
      state:this.state,connectionEpoch:this.epoch,profile:this.profile ?? null,...this._profileHints(),
      ...(lastDeathHint && { lastDeathHint }),
      ...(includeCapabilities===true && { capabilities:[...capabilities.keys()], playbooks:listPlaybookSummaries() }),
      cheat_shortcuts:this.commandPolicy.cheatShortcuts,active_job:this.active?.id??null,
      queue_len:this.jobQueue.length,queue_paused:this.queuePaused,turn:this._turnSummary(),
      active_action:this.arbiter.lease?.action??null,body_dirty:this.arbiter.dirty,controller:this.controller };
    if (includeMetrics===true) out.metrics=this.metricsSnapshot();
    return out;
  }
  connect(profile: string, { fromReconnect = false }: { fromReconnect?: boolean } = {}) {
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
        let cancelWait: (() => void) | undefined;
        const superseded=new Promise<void>(resolve=>{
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
          this.trace.record({ cat:'conn', event:'connect', ok:true, detail:{ profile, fromReconnect } });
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
      const norm=normalizeError(err);
      this.trace.record({ cat:'conn', event:'connect', level:'error', ok:false, reason:norm.code, detail:{ profile, message:norm.message }, urgent:true });
      if (!this.disconnecting && this.state!==C.OFFLINE) {
        this.setPhase(C.OFFLINE); await Promise.resolve().then(()=>this.body.disconnect()).catch(()=>{});
      }
      throw err;
    }).finally(()=>{ this.connecting=null; });
    return this.connecting;
  }
  disconnect({ preserveReconnect = false }: { preserveReconnect?: boolean } = {}) {
    if (!preserveReconnect) { this._clearReconnectTimer(); this._reconnectAttempts=0; }
    this._cancelPendingOwnerAcks({ clearAll:true });
    if (this.disconnecting) return this.disconnecting;
    if (this.state===C.OFFLINE && !this.active && !this.arbiter.lease && !this.arbiter.pausedLease) {
      this._wakePhaseWaiters();
      this.arbiter.dirty=false;
      if (!preserveReconnect) this.controller=null;
      return Promise.resolve(this.status());
    }
    const login=this.connecting;
    this._clearJobQueue('disconnected');
    this._clearWorkAndReturnIntent('disconnect');
    this._clearAllAnchors();
    this.bumpEpoch(); this.setPhase(C.OFFLINE);
    this.trace.record({ cat:'conn', event:'disconnect', ok:true, detail:{ preserveReconnect }, urgent:true });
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
  detach(client: string) { this.trackers.delete(client); this.issuedSyncReceipts.delete(client); this.processedAfter.delete(client); if (this.controller===client) this.controller=null; }
  advanceProcessedAfter(client: string, seq: number) {
    if (seq<=this.events.seq && seq>(this.processedAfter.get(client)??0)) this.processedAfter.set(client,seq);
  }
  runtime(client: string, opts: boolean | Record<string, any> = false, snapshot?: any): string {
    const optObj: Record<string, any>=typeof opts==='boolean'?{forceFull:opts}:(opts ?? {});
    const compact=Boolean(optObj.desktopCompact ?? optObj.compact ?? this.desktopCompact);
    const autoAnchor=Boolean(optObj.desktopCompact ?? optObj.autoAnchor ?? this.desktopCompact);
    if (!this.trackers.has(client)) this.trackers.set(client,new RuntimeStateTracker({ compact,autoAnchor }));
    const online=this.state===C.READY;
    const s: any=online ? snapshot ?? this.body.snapshot() : {};
    const round=(value: number, places: number)=>Number(value.toFixed(places));
    const tracker=this.trackers.get(client)!;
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
      turn:online ? this._turnSummary() : null,
    },{ epoch:this.epoch,offline:!online,stale:!online || !!s.stale || s.epoch!==this.epoch,
      ...optObj,compact,autoAnchor });
    if (tracker.lastRenderStats) this.metrics.recordRuntimeRender(tracker.lastRenderStats);
    return rendered;
  }
  recordStdioMetrics(stdio: any) {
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
  once(id: string, signature: string, fn: () => any, onReuse?: () => void) {
    const previous=this.requests.get(id);
    if (previous) {
      if (previous.signature!==signature) throw new ContractError(E.REQUEST_CONFLICT,'request_id previously used with different arguments.');
      onReuse?.();
      return previous.value;
    }
    const value=fn();
    const entry: { signature: string; value: any; job?: any }={ signature,value };
    this.requests.set(id,entry);
    if (this.requests.size>MAX_REQUESTS) {
      for (const [key,req] of this.requests) {
        if (this.requests.size<=MAX_REQUESTS) break;
        if (req.value===this.active || (this.active && req.job===this.active) || req.value?.queued || req.job?.queued) continue;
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
  _finalizeCombatTrack(track: any, resOrErr: any = null, { checkHand = true }: { checkHand?: boolean } = {}) {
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
    const src: any=resOrErr instanceof Error ? (resOrErr as any).details : resOrErr;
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

  async call(name: string, args: Record<string, any> = {}, opts: Record<string, any> = {}): Promise<any> {
    const startedAt=Date.now(), reqText=JSON.stringify(args??{});
    const callMeta={ countScriptError:true };
    let errorCode: string | null = null, reply: any;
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
      const durationMs=Date.now()-startedAt;
      this.metrics.recordToolCall({
        name,
        requestChars:reqText.length,
        responseChars:resText.length,
        requestTokens:estimateTokens(reqText),
        responseTokens:estimateTokens(resText),
        durationMs,
        errorCode,
        countScriptError:callMeta.countScriptError,
      });
      const quietKeepalive=name==='get_events' && !errorCode && Array.isArray(reply?.events) && reply.events.length===0;
      if (!quietKeepalive) {
        this.trace.record({
          cat:'mcp',
          event:name,
          level:errorCode ? 'error' : 'info',
          job_id:typeof reply?.job_id==='string' ? reply.job_id : (typeof args?.job_id==='string' ? args.job_id : null),
          plan_id:typeof reply?.plan_id==='string' ? reply.plan_id : (typeof args?.plan_id==='string' ? args.plan_id : null),
          request_id:typeof args?.request_id==='string' ? args.request_id : null,
          step_id:typeof reply?.current_step==='string' ? reply.current_step : null,
          ms:durationMs,
          ok:!errorCode,
          reason:errorCode,
          detail:{
            ...(typeof args?.playbook==='string' ? { playbook:args.playbook } : {}),
            ...(typeof args?.action==='string' ? { action:args.action } : {}),
            ...(Array.isArray(reply?.events) ? { events:reply.events.length } : {}),
          },
        });
      }
      this.metrics.scheduleFlush(()=>this.metricsSnapshot({ includeDiagnosis:false }));
    }
  }
  recordSyncReceipt(client: string, receipt: any) {
    if (!client || !receipt?.final_event_seq || !receipt?.job_id) return;
    let map=this.issuedSyncReceipts.get(client);
    if (!map) { map=new Map(); this.issuedSyncReceipts.set(client,map); }
    map.set(receipt.job_id,{ instanceId:receipt.daemon_instance_id??this.instanceId, finalEventSeq:receipt.final_event_seq });
    if (map.size>64) map.delete(map.keys().next().value!);
  }
  recordDelivery(receipt: any, { autoAcked = false, savedChars = 0 }: { autoAcked?: boolean; savedChars?: number } = {}) {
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
      this.deliveredJobs.delete(this.deliveredJobs.values().next().value!);
    }
  }
  _bodyNeedsAdmissionWait({ yieldCombat = false }: { yieldCombat?: boolean } = {}): boolean {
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

  _yieldReflexForJob(lease: any) {
    const priorReflex=this._activeReflex;
    const transition={ tier:AUTONOMY_TIERS.COGNITIVE_TASK,source:'run_script' };
    this._reflexTransition=transition;
    void (async()=>{
      try {
        await this.arbiter.revoke(lease,{ reason:REVOKE_REASONS.PREEMPTED });
        if (priorReflex?.lease===lease) await priorReflex!.settled;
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

  async _waitReflexRecoveryStep(maxMs: number, signal?: AbortSignal): Promise<void> {
    if (maxMs<=0 || signal?.aborted) return;
    let timer: ReturnType<typeof setTimeout> | undefined, wake: (() => void) | undefined;
    try {
      await new Promise<void>(resolve=>{
        wake=resolve;
        this._admissionWaiters.add(wake);
        signal?.addEventListener('abort',wake,{ once:true });
        timer=setTimeout(wake,maxMs);
      });
    } finally {
      clearTimeout(timer);
      if (wake) {
        this._admissionWaiters.delete(wake);
        signal?.removeEventListener('abort',wake);
      }
    }
  }
  async _dispatchCall(name: string, args: Record<string, any> = {}, { client = 'local', signal, delivered, deliveredQuerySeqs, desktopCompact, stateAck, onEnvelope, _callMeta }: Record<string, any> = {}): Promise<any> {
    const parsedInvocation=checkArgs(name,args);
    const isCompact=Boolean(desktopCompact ?? this.desktopCompact);
    const renderRuntime=({ gap = false, keepalive = false }: { gap?: boolean; keepalive?: boolean } = {})=>{
      const hasExplicitRev=Object.hasOwn(args,'state_rev');
      const forceFull=args.full_state===true;
      let baseRev: number | undefined;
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
      const snapshot: any=this.state===C.READY ? this.body.snapshot() : {};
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
      const isJobFinishedAcked=(event: any)=>{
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
      const wakeFilter=(event: any)=>{
        if (!event || typeof event!=='object') return false;
        if (event.type==='query') return (!attention || isAttentionEvent(event)) &&
          !this._repliedQuerySeqs.has(event.seq) && !deliveredQuerySet?.has(event.seq);
        if (event.type==='job_finished') return !isJobFinishedAcked(event) && (!attention || isAttentionEvent(event));
        if (attention) return isAttentionEvent(event);
        if (event.type==='death' || event.type==='respawn' || event.type==='dimension' || event.type==='disconnected') return true;
        if (event.type==='connection' && (event.state==='offline' || event.state==='ready')) return true;
        if (event.type==='stop' || event.type==='owner_halt' || event.type==='vital_trapped' ||
            event.type==='decision_needed' || event.type==='wait_triggered' || event.type==='queue_paused') return true;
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
      if (targeted && job.queued && !job.receipt) {
        const qIdx=this.jobQueue.findIndex(e=>e.job===job);
        const receipt=qIdx>=0 ? this._removeQueuedAt(qIdx,'stopped') : job.receipt;
        return plan ? this._planStatus(plan) : receipt;
      }
      if (targeted && (!this.active || this.active.id!==args.job_id) && job.receipt) {
        return job.receipt;
      }
      const now=Date.now();
      if (targeted) {
        const stopping={ state:'stopping',job_id:job.id,...(job.plan && { plan_id:job.plan.id,plan_rev:job.plan.rev }) };
        job.explicitStop=true;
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
        Promise.resolve(this.cancel(job,{ preserveOverlay:true })).catch((err: unknown)=>{
          this.trace.record({ cat:'queue', event:'cancel_error', level:'warn', job_id:job?.id ?? null, ok:false, reason:normalizeError(err).code });
        });
        return stopping;
      }
      this._cancelPendingOwnerAcks({ clearAll:true });
      const generation=this._syncStopLatch('stop',now,{ origin:'tool_stop' });
      this.events.append('stop',{ stop_generation:generation },{ attentionOnly:true });
      this._clearJobQueue('stopped');
      for (const plan of this.plans.values()) this._cancelPlan(plan);
      this.projectManager?.updateTurnState?.({
        worldKey:this._activeWorldKey(),
        phase:'idle',
        trigger:'stop',
        queueLen:0,
        queuePaused:false,
        activeJobId:null,
      });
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
      Promise.resolve(this.cancel(job,{ reason:REVOKE_REASONS.STOPPED })).catch((err: unknown)=>{
        this.trace.record({ cat:'queue', event:'cancel_error', level:'warn', job_id:job?.id ?? null, ok:false, reason:normalizeError(err).code });
      });
      return { state:'stopping',job_id:job.id };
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
    const pendingOrder=(event: any,forAdmission=false)=>{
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
    const invocation: any=parsedInvocation ?? normalizeRunScriptInvocation(args);
    const dedupSig=JSON.stringify([name,...invocation.keyParts,args.intent ?? null,args.reason ?? null]);
    if (invocation.mode==='queue') {
      return this.once(args.request_id,dedupSig,()=>{
        this.controller??=client;
        return this._handleQueueControl(invocation.action,{ clientAckSeq:effectiveAckSeq, renderRuntime });
      },()=>this.metrics.recordRecoveryLookup());
    }
    const pipeline=invocation.command;
    if (pipeline?.op==='revise') return this.once(args.request_id,dedupSig,()=>this._revisePlan(pipeline));
    if (pipeline?.op==='append') return this.once(args.request_id,dedupSig,()=>this._appendPlan(pipeline));
    const admissionStarted=performance.now();
    let handoverSince: number | null = null, waitingForBody = false, shouldQueue = false;
    if (!this.requests.has(args.request_id)) {
      if (pipeline?.op==='resume') this._resumePlan(pipeline);
      const checkPrePending=({ allowBusyQueue=false }={})=>{
        this.ready();
        this._assertOwnerHaltAcked(effectiveAckSeq);
        if (this.active) {
          if (!allowBusyQueue) throw new ContractError(E.BODY_BUSY,'Previous job has not released its Runner and body.');
          if (this.jobQueue.length>=this.maxQueueDepth) {
            throw new ContractError(E.BODY_BUSY,'Foreground script queue is full.');
          }
        }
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

      const preReply=checkPrePending({ allowBusyQueue:true });
      if (preReply) return preReply;
      if (this.active) {
        shouldQueue=true;
      } else {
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
          const midReply=checkPrePending({ allowBusyQueue:true });
          if (midReply) return midReply;
          if (this.active) {
            shouldQueue=true;
            break;
          }
        }
        if (!waited && !waitingForBody && !shouldQueue) handoverSince=candidateHandover;
        if (signal?.aborted && !this.requests.has(args.request_id))
          throw new ContractError(E.INTERRUPTED,'Aborted before body admission.');
      }
    }
    const job=this.once(args.request_id,dedupSig,()=>{
      this.controller??=client;
      if (shouldQueue || this.active) {
        return this._enqueueJob(invocation,{ client,clientAckSeq:effectiveAckSeq,intent:args.intent,reason:args.reason,requestId:args.request_id });
      }
      const admission={ handoverSince,clientAckSeq:effectiveAckSeq,waitingForBody,admissionStarted,
        intent:args.intent,reason:args.reason,requestId:args.request_id };
      return pipeline ? this._startPlan(invocation,admission) : this.startJob(invocation,admission);
    },()=>this.metrics.recordRecoveryLookup());
    if (job.queued && !job.receipt) {
      const queuePos=this.jobQueue.findIndex(e=>e.job===job)+1;
      const pendingQueries=listPendingQueries();
      const finalPendingSeq=pendingQueries[0]?.seq;
      return {
        state:J.QUEUED,
        job_id:job.id,
        daemon_instance_id:this.instanceId,
        queue_pos:queuePos,
        queue_len:this.jobQueue.length,
        queue_paused:this.queuePaused,
        ...(job.plan && { plan_id:job.plan.id, plan_rev:job.plan.rev, plan_state:job.plan.state }),
        ...(finalPendingSeq!=null && { owner_query_pending:finalPendingSeq, pending_queries:pendingQueries }),
        ...renderRuntime(),
      };
    }
    let timer: ReturnType<typeof setTimeout> | undefined, onAbort: (() => void) | undefined, offQuery: (() => boolean) | null | undefined;
    try {
      if (signal?.aborted) throw new ContractError(E.INTERRUPTED,'Receipt transport closed; recover by request_id.');
      if (!job.receipt && !job.reservation && !hasPendingOrder()) {
        const races: Promise<any>[]=[
          job.done,
          new Promise<void>(resolve=>{ timer=setTimeout(resolve,this.syncWaitMs); }),
        ];
        if (signal) {
          races.push(new Promise((_,reject)=>{
            onAbort=()=>reject(new ContractError(E.INTERRUPTED,'Receipt transport closed; recover by request_id.'));
            signal.addEventListener('abort',onAbort,{ once:true });
          }));
        }
        do {
          const queryWake=new Promise<string>(resolve=>{
            offQuery=this.events.onQuery(()=>{ if (hasPendingOrder()) resolve('query'); });
          });
          const winner=await Promise.race([...races,queryWake]);
          offQuery!(); offQuery=null;
          // Eviction or a concurrent acknowledgment can make a query wake stale.
          if (winner!=='query') break;
        } while (!job.receipt && !hasPendingOrder());
      }
      if (signal?.aborted) throw new ContractError(E.INTERRUPTED,'Receipt transport closed; recover by request_id.');
      const result: any=job.receipt??{ state:J.RUNNING,job_id:job.id,
        ...(job.reservation && { phase:'waiting_for_body' }),
        ...(job.plan && { plan_id:job.plan.id,plan_rev:job.plan.rev,plan_state:job.plan.state }) };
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
    await this.trace.close();
    this._unbindBody();
  }
}

Object.assign(
  DaemonCore.prototype,
  memoryToolHandlerMethods,
  reflexOrchestratorMethods,
  planRunnerMethods,
  jobQueueManagerMethods,
);
