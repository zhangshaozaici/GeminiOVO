import {
  CONNECTION_STATES as C,
  EFFECT_CERTAINTY as FX,
  ERROR_CODES as E,
  JOB_STATES as J,
  isValidPoint,
  normalizeError,
  toCellKey,
  toRegionKey,
} from '../contracts/index.js';
import { BodyPort } from '../body/index.js';
import { AUTONOMY_TIERS, FATAL_HAZARDS } from '../body/autonomy-stack.js';
import { REVOKE_REASONS, withMutationEvidence } from './action-arbiter.js';
import { bad, capabilities, classifyCapabilityOutcome, extractCapSubAction, navigationPhases } from './receipt-projector.js';
import type { DaemonHost } from './daemon-host.js';

export const reflexOrchestratorMethods = {
  _autonomyStacks(this: DaemonHost): any[] {
    const seen=new Set<any>();
    for (const candidate of [this.reflex?.stack,this.body?.autonomy,this.body?.driver?.autonomy]) {
      if (candidate && typeof candidate==='object' && !seen.has(candidate)) seen.add(candidate);
    }
    return [...seen];
  },
  _safeBodyPos(this: DaemonHost) {
    try {
      const p=this.body?.snapshot?.()?.pos;
      return isValidPoint(p) ? { x:p.x, y:p.y, z:p.z } : null;
    } catch { return null; }
  },
  _safeBodyDimension(this: DaemonHost) {
    try {
      const d=this.body?.dimension?.() ?? this.body?.snapshot?.()?.dimension;
      return typeof d==='string' && d.trim() ? d.trim() : null;
    } catch { return null; }
  },
  _safeHandItem(this: DaemonHost) {
    try {
      return this.body?.snapshot?.()?.equipment?.hand ?? null;
    } catch { return null; }
  },
  _rememberDiscardedDrops(this: DaemonHost, ids: any, item?: any, count?: any) {
    if (!Array.isArray(ids) || !ids.length) return;
    for (const rawId of ids) {
      if (rawId === undefined || rawId === null) continue;
      this._discardedDropIds.set(rawId, { item: item ?? null, count: count ?? 1, epoch: this.epoch });
      if (this._discardedDropIds.size > 256) {
        this._discardedDropIds.delete(this._discardedDropIds.keys().next().value);
      }
    }
  },
  _safeSectionRev(this: DaemonHost) {
    try {
      const wq=typeof this.body?.worldQuery==='function' ? this.body.worldQuery() : this.body?.worldQuery;
      return Number.isFinite(wq?.sectionRev) ? wq.sectionRev : 0;
    } catch { return 0; }
  },
  _hasCustomHazardProbe(this: DaemonHost) {
    return typeof this.body?.hasActiveHazard==='function' && this.body.hasActiveHazard!==BodyPort.prototype.hasActiveHazard;
  },
  _hasCustomResample(this: DaemonHost) {
    return typeof this.body?.resampleReflex==='function' && this.body.resampleReflex!==BodyPort.prototype.resampleReflex;
  },
  _syncDimension(this: DaemonHost, dimension: any) {
    if (typeof dimension!=='string' || !dimension.trim()) return;
    const dim=dimension.trim();
    for (const stack of this._autonomyStacks()) {
      if (typeof stack.setDimension==='function') stack.setDimension(dim);
      else stack._dimension=dim;
    }
  },
  _clearWorkAndReturnIntent(this: DaemonHost, reason: any, { clearWork = true, notifyCommand = false }: { clearWork?: boolean; notifyCommand?: boolean } = {}) {
    const stacks=this._autonomyStacks();
    const wasInProgress=stacks.some((s: any)=>s._returnIntent?.inProgress===true);
    if (wasInProgress) this.metrics?.recordReturnEvent?.({ event:'cancelled', reason });
    for (const stack of stacks) {
      if (notifyCommand) stack.notifyNewCommand?.();
      stack.clearReturnIntent?.();
      if (clearWork) stack.clearAnchor?.('work');
    }
  },
  _clearAllAnchors(this: DaemonHost) {
    for (const stack of this._autonomyStacks()) {
      stack.clearReturnIntent?.();
      stack.clearAnchor?.('work');
      stack.clearAnchor?.('base');
    }
  },
  _syncProfileAnchorsAndPolicy(this: DaemonHost, profile: any) {
    const meta=this._getProfileMeta(profile);
    const hints=this._profileHints(meta);
    const base=hints.home ?? meta?.baseAnchor ?? meta?.home;
    const dim=this._safeBodyDimension();
    for (const stack of this._autonomyStacks()) {
      if (typeof stack.setWorldProfile==='function') stack.setWorldProfile(profile);
      else stack._worldProfile=profile;
      if (dim) {
        if (typeof stack.setDimension==='function') stack.setDimension(dim);
        else stack._dimension=dim;
      }
      stack.clearReturnIntent?.();
      stack.clearAnchor?.('work');
      if (base) {
        stack.setAnchor?.('base',{
          pos:{ x:base.x, y:base.y, z:base.z },
          radius:base.radius ?? 24,
          dimension:base.dimension ?? 'overworld',
          worldProfile:profile,
          source:meta?.home || meta?.baseAnchor ? 'profile' : 'memory',
        });
      } else {
        stack.clearAnchor?.('base');
      }
    }
    this.body.setAutonomyPolicy?.({
      autoDefend:meta?.autoDefend ?? true,
      ...hints,
      ...(meta?.fallWaterReflex===true && { fallWaterReflex:true }),
      ...(meta?.allowAutoDrop!==undefined && { allowAutoDrop:meta.allowAutoDrop }),
      ...(meta?.keepItems!==undefined && { keepItems:[...meta.keepItems] }),
    });
  },
  _setWorkAnchor(this: DaemonHost, pos: any, { epoch = this.epoch, stopGeneration = this.stopLatch.stopGeneration, dimension = null }: { epoch?: number; stopGeneration?: number; dimension?: string | null } = {}) {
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
  },
  _recordReflexOutcome(this: DaemonHost, entry: any) {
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
  },
  _isHaltedEscapeAllowed(this: DaemonHost, intent: any) {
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
  },
  _parseReflexProposal(this: DaemonHost, payload: any) {
    if (!payload || typeof payload!=='object') return null;
    const unwrapped=payload.proposal && typeof payload.proposal==='object' ? payload.proposal : payload;
    const epoch=payload.epoch ?? unwrapped.epoch;
    const stopGeneration=payload.stopGeneration ?? unwrapped.stopGeneration;
    const sampleAt=payload.sampleAt!==undefined ? payload.sampleAt : unwrapped.sampleAt;
    if (epoch!==this.epoch || this.state!==C.READY || this.arbiter.dirty) return null;
    if (stopGeneration===undefined || stopGeneration===null || stopGeneration!==this.stopLatch.stopGeneration) return null;
    if (sampleAt!==undefined && sampleAt!==null) {
      if (typeof sampleAt!=='number' || !Number.isFinite(sampleAt)) return null;
      if (this.stopLatch.haltedAt !== null && Number.isFinite(this.stopLatch.haltedAt) && sampleAt<this.stopLatch.haltedAt) return null;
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
    const pick=(key: any, fallback: any)=>(src[key]!==undefined ? src[key] : (payload[key]!==undefined ? payload[key] : fallback));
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
    const rangedOrigins=src.rangedOrigins ?? payload.rangedOrigins;
    const preferCoverRaw=pick('preferCover', undefined);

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
      ...(Array.isArray(rangedOrigins) && rangedOrigins.length ? { rangedOrigins } : {}),
      ...(preferCoverRaw!==undefined ? { preferCover:Boolean(preferCoverRaw) } : {}),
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
  },
  _resolveVitalExit(this: DaemonHost, intent: any) {
    if (!intent || intent.tier!==AUTONOMY_TIERS.VITAL_ESCAPE) return intent;
    const stack=this.reflex?.stack;
    if (!stack?.resolveVitalExit) return intent;
    return stack.resolveVitalExit(intent,{
      pos:intent.pos ?? this._safeBodyPos(),
      sectionRev:intent.sectionRev ?? this._safeSectionRev(),
      now:intent.sampleAt ?? Date.now(),
    });
  },
  async _verifyVitalEscape(this: DaemonHost, intent: any, { phase = 'post_handover', allowResample = true }: { phase?: string; allowResample?: boolean } = {}) {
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
  },
  async _resampleThreatResponse(this: DaemonHost, intent: any) {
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
  },
  _enqueueReflex(this: DaemonHost, intent: any, payload: any) {
    const cur=this._queuedReflex;
    if (
      !cur ||
      intent.tier<cur.intent.tier ||
      (intent.tier===cur.intent.tier && (intent.sampleAt ?? 0)>=(cur.intent.sampleAt ?? 0))
    ) {
      this._queuedReflex={ intent,payload };
    }
  },
  _resumePausedLeaseIfIdle(this: DaemonHost) {
    if (
      this.arbiter.pausedLease &&
      !this._reflexTransition &&
      !this._queuedReflex &&
      !this.arbiter.lease &&
      !this.arbiter.revoking
    ) {
      this.arbiter.resume(this.arbiter.pausedLease);
    }
  },
  // Trusted adapter intents contain capability IDs and JSON, never arbitrary callbacks.
  async runReflex(this: DaemonHost, payload: any = {}) {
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
    let lease=this.arbiter.lease;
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
        const currentLease=this.arbiter.lease;
        if (currentLease!==lease || lease.signal.aborted) {
          if (currentLease===null) {
            lease=null;
          } else if (!currentLease.signal.aborted && this.arbiter.canPreempt(intent.tier)) {
            lease=currentLease;
          } else if (currentLease.signal.aborted) {
            this._enqueueReflex(intent,{ ...payload, ...intent });
            return;
          } else {
            return;
          }
        }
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
      lease!=null &&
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
          (this.stopLatch.haltedAt !== null && Number.isFinite(this.stopLatch.haltedAt) && Number.isFinite(intent.sampleAt) && intent.sampleAt<this.stopLatch.haltedAt) ||
          (this.stopLatch.halted && !this._isHaltedEscapeAllowed(intent))) {
        return;
      }
      if (!intent.nonPreemptible && this._queuedReflex && this._queuedReflex.intent.tier<intent.tier) {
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
      const preemptWithHigher=own && !own.nonPreemptible && this._queuedReflex && this._queuedReflex.intent.tier<own.tier
        ? this._queuedReflex
        : null;
      if (!own || preemptWithHigher || (this._queuedReflex && this._queuedReflex.intent.tier>=own.tier)) {
        this._queuedReflex=null;
      }
      if (this._reflexTransition===transition) this._reflexTransition=null;
      if (preemptWithHigher && !this.arbiter.dirty && this.state===C.READY) {
        void this.runReflex(preemptWithHigher.payload).catch((err: any)=>{
          if (preemptWithHigher.payload?.epoch===this.epoch) this.events.append('reflex',{ error:normalizeError(err) });
        });
      } else if (queuedAfter && !this.arbiter.lease && !this.arbiter.dirty && this.state===C.READY) {
        void this.runReflex(queuedAfter.payload).catch((err: any)=>{
          if (queuedAfter.payload?.epoch===this.epoch) this.events.append('reflex',{ error:normalizeError(err) });
        });
      }
      if (!own) {
        this._resumePausedLeaseIfIdle();
      }
      this._wakeAdmissionWaiters();
    }
    own.priority=intent.tier<=AUTONOMY_TIERS.THREAT_RESPONSE ? 'survival'
      : intent.tier<AUTONOMY_TIERS.COGNITIVE_TASK ? 'autonomy' : 'idle';
    const startedAt=Date.now();
    const isReflexEat=intent.tier===AUTONOMY_TIERS.BODY_MAINTENANCE && (
      intent.ruleId==='reflex_eat' ||
      (intent.id==='mc.use' && intent.args?.via==='held' && intent.args?.gesture==='hold' && intent.args?.held!=='shield')
    );
    if (isReflexEat) {
      for (const stack of this._autonomyStacks()) {
        stack.beginActiveEat?.({
          startedAt,
          holdMs:intent.args?.holdMs ?? 2100,
          epoch:intent.epoch,
          stopGeneration:intent.stopGeneration,
        });
      }
    }
    let resolveSettled;
    const settled=new Promise(resolve=>{ resolveSettled=resolve; });
    const entry={ lease:own, settled, silent:intent.silent };
    this._activeReflex=entry;
    const isReturnProposal=intent.id==='mc.move' && (intent.ruleId==='post_threat_return' ||
      (intent.tier===AUTONOMY_TIERS.IDLE_AUTONOMY && Boolean(this.reflex?.stack?._returnIntent?.inProgress)));
    if (isReturnProposal) this.metrics.recordReturnEvent({ event:'triggered' });
    const buildOutcome = ({ res, err, outcome, preempted = false }: { res?: any; err?: any; outcome?: any; preempted?: boolean } = {}) => {
      const now=Date.now();
      const pos=res?.pos ?? intent.pos ?? this._safeBodyPos();
      const sectionRev=res?.sectionRev ?? intent.sectionRev ?? this._safeSectionRev();
      const normErr=err ? normalizeError(err) : null;
      const threw=Boolean(err);
      const status=res?.status ?? (
        threw
          ? (normErr!.code===E.TIMEOUT ? 'timeout' : normErr!.code===E.INTERRUPTED ? 'interrupted' : 'error')
          : (outcome?.blocked ? 'blocked' : outcome?.unconfirmed ? 'unconfirmed' : outcome?.partial ? 'partial' : outcome?.knownRejected ? 'blocked' : 'ok')
      );
      const reason=res?.reason ?? (
        threw
          ? (normErr!.message || normErr!.code || 'error')
          : (outcome?.blocked ? 'blocked' : outcome?.unconfirmed ? 'unconfirmed' : outcome?.knownRejected ? 'rejected' : null)
      );
      const exitKey=intent.exitKey ?? res?.exitKey ?? toCellKey(intent.args?.to ?? intent.args) ?? 'none';
      const regionKey=intent.regionKey ?? intent.waterRegionKey ?? res?.regionKey ?? res?.waterRegionKey ?? (toRegionKey as (posOrDim: any, pos?: any) => string | null)(pos) ?? 'unknown';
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
    if (fatal) {
      const advisories=this._adviseForEvent('vital_emergency',{
        hazard:reflexHazard,
        mob:typeof reflexTarget==='string' ? reflexTarget : null,
      });
      this.events.append('vital_emergency',{
        action:intent.id,
        hazard:reflexHazard,
        ...(advisories ? { advisories } : {}),
      },{ attentionOnly:true });
    }
    let remark=null;
    const hardCapMs=intent.tier===AUTONOMY_TIERS.VITAL_ESCAPE
      ? Math.max(2000,(Number.isFinite(intent.args?.timeoutMs)?intent.args.timeoutMs:4000)+1500)
      : null;
    const hardWatchdog=hardCapMs!=null
      ? setTimeout(()=>{
          if (!own.signal.aborted) {
            this.arbiter.revoke(own,{ reason:REVOKE_REASONS.TIMEOUT }).catch(()=>{});
          }
        },hardCapMs)
      : null;
    try {
      const res=await this.arbiter.execute(own,true,(ctx: any)=>this.body.execute(intent.id,intent.args,{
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
        ...(intent.preferCover===true ? { preferCover:true } : {}),
        recordPhase:this.recordPhase,
      }));
      if (hardWatchdog) clearTimeout(hardWatchdog);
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
      const reflexDurationMs=Date.now()-startedAt;
      const reflexOutcomeCode=outcome?.unconfirmed?'UNCONFIRMED':outcome?.knownRejected?'REJECTED':failedBreach?'NO_ESCAPE':
        noOp?'NO_OP':progress?'PROGRESS':partial?'PARTIAL':outcome?.blocked?'BLOCKED':null;
      this.metrics.recordReflex({
        action:intent.id, tier:intent.tier, silent:intent.silent,
        ok,
        threw:false,
        outcome:reflexOutcomeCode,
        durationMs:reflexDurationMs,
        preempted:wasPreempted,
      });
      this.trace.record({
        cat:'reflex',
        event:intent.id,
        level:outcome?.unconfirmed ? 'error' : !ok ? 'warn' : 'info',
        ms:reflexDurationMs,
        ok,
        reason:reflexOutcomeCode ?? (typeof res?.reason==='string' ? res.reason : null),
        urgent:Boolean(outcome?.unconfirmed),
        detail:{
          tier:intent.tier,
          ...(intent.hazard ? { hazard:intent.hazard } : {}),
          ...(wasPreempted ? { preempted:true } : {}),
        },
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
      if (preemptedSilent || wasPreempted) {
        this.metrics.recordReflex({
          action:intent.id, tier:intent.tier, silent:Boolean(intent.silent), ok:preemptedSilent, threw:false,
          ...(wasPreempted && !preemptedSilent ? { errorCode:normErr.code } : {}),
          outcome:'preempted', durationMs:Date.now()-startedAt,
          preempted:true,
        });
        this.trace.record({
          cat:'reflex', event:intent.id, level:'warn', ms:Date.now()-startedAt,
          ok:preemptedSilent, reason:'preempted', detail:{ tier:intent.tier, preempted:true },
        });
        if (!preemptedSilent) {
          this._recordReflexOutcome(buildOutcome({ err, preempted:true }));
        }
      } else {
        this._recordReflexOutcome(buildOutcome({ err, preempted:false }));
        this.metrics.recordReflex({
          action:intent.id, tier:intent.tier, silent:intent.silent, ok:false, threw:true,
          errorCode:normErr.code, durationMs:Date.now()-startedAt,
          preempted:false,
        });
        this.trace.record({
          cat:'reflex', event:intent.id, level:'error', ms:Date.now()-startedAt,
          ok:false, reason:normErr.code, detail:{ tier:intent.tier, message:normErr.message },
        });
      }
      const revokeOpts=own.revokeReason ? { reason:own.revokeReason } : undefined;
      if(intent.silent)await this.arbiter.revoke(own,revokeOpts).catch(()=>{}); // Quarantine still applies on failed cleanup.
      else {await this.arbiter.revoke(own,revokeOpts);throw err;}
    } finally {
      if (hardWatchdog) clearTimeout(hardWatchdog);
      if (isReflexEat) {
        for (const stack of this._autonomyStacks()) {
          stack.clearActiveEat?.();
        }
      }
      if (reflexCombatTrack && this._combatTrack===reflexCombatTrack) this._combatTrack=null;
      this.arbiter.release(own);
      if (this._activeReflex===entry) this._activeReflex=null;
      resolveSettled!();
      this._wakeAdmissionWaiters();
      const remainingQueued=(!this._reflexTransition && !this.arbiter.lease && !this.arbiter.revoking && !this.arbiter.dirty && this.state===C.READY)
        ? this._queuedReflex
        : null;
      if (remainingQueued) {
        this._queuedReflex=null;
        void this.runReflex(remainingQueued.payload).catch((err: any)=>{
          if (remainingQueued.payload?.epoch===this.epoch) this.events.append('reflex',{ error:normalizeError(err) });
        });
      }
      this._resumePausedLeaseIfIdle();
      if (remark && this.epoch===intent.epoch) this.ownerChat.handlePostCombat(remark);
      if (intent.id==='mc.move' && this.epoch===intent.epoch && this.state===C.READY) {
        try { this.ownerChat.observeCurrentBiome(); } catch {}
      }
    }
  }
};
