import { randomUUID } from 'node:crypto';
import { EFFECT_CERTAINTY as FX, JOB_STATES as J, classifyReceipt } from '../contracts/index.js';
import type { ActionArbiter, BodyLease } from './action-arbiter.js';
import { prepareGuardedPublicChat, type PublicChatGuardPort } from './chat/public-chat-egress.js';
import { safeBodyDimension, safeBodyPos } from './body-accessors.js';
import {
  checkEnrouteUrgencyOrHazard,
  DEFAULT_ENGAGE_RADIUS,
  evaluateEnrouteDetourCandidate,
  verifyLiveDetourTarget,
  type EnrouteDetourVerdict,
  type EnrouteJourneyRecord,
  type EnrouteJourneyTracker,
} from './enroute-detour.js';
import {
  checkPolicyForCropPositions,
  DEFAULT_HARVEST_WORK_MS,
  dist3,
  isOpportunityCoveredByAuthorizedTodos,
  parseOpportunityPayload,
  scanMatureCropOpportunity,
  type DetectedCropOpportunity,
  type EnrouteOpportunityPayload,
} from './enroute-opportunity-scan.js';
import type { EventLog } from './event-log.js';
import { collectMainTaskReservations, readInterleaveSlotInfo } from './interleave-eligibility.js';
import type { OwnerProposalManager, OwnerProposalRecord } from './owner-proposals.js';
import type { SmeltWatchManager } from './smelt-watch.js';
import {
  asRecord,
  asString,
  type ActionReceipt,
  type CommandPolicyLike,
  type DaemonBodyPortLike,
  type JobQueueEntry,
  type JobRecord,
  type OwnerRegistryLike,
  type PlanRecord,
  type PlanStepCheckpoint,
  type PlanStepRecord,
  type Point3,
  type ProfileMetaLike,
  type RunnerJobHandle,
  type StopLatchLike,
  type UnknownRecord,
} from './types.js';
import { resolveWorldIdentity, type KnownWorldSignature } from './world-identity.js';

export type { DetectedCropOpportunity, EnrouteOpportunityPayload };

const SAME_PATCH_DEDUP_DIST = 8;

export interface ArmedEnrouteDetour {
  id: string;
  stepId: string;
  proposalId: string;
  journeyId: string;
  opportunityKey: string;
  ownerKey: string;
  ownerName: string | null;
  worldKey: string;
  dimension: string;
  epoch: number;
  stopGeneration: number;
  subject: string;
  crop: string;
  area: { min: Point3; max: Point3 };
  targetPos: Point3;
  invocation: UnknownRecord;
  armedAt: number;
}

export interface SessionTodoRecord {
  id: string;
  opportunity_key: string;
  proposal_id: string;
  journey_id: string;
  owner_key: string;
  owner: string | null;
  world_key: string;
  dimension: string;
  epoch: number;
  stop_generation: number;
  subject: string;
  crop: string;
  target_pos: Point3;
  area: { min: Point3; max: Point3 };
  invocation: UnknownRecord;
  reason: string;
  session_only: true;
  created_at: number;
}

export interface EnrouteProposalHost {
  getBody: () => DaemonBodyPortLike;
  getOwners: () => OwnerRegistryLike | null | undefined;
  getCommandPolicy?: () => CommandPolicyLike | null | undefined;
  getProfile: () => string | null | undefined;
  getProfileMeta: (profile: string | null | undefined) => ProfileMetaLike | null | undefined;
  getEpoch: () => number;
  arbiter: ActionArbiter;
  events: EventLog;
  ownerProposals: OwnerProposalManager;
  enrouteDetour: EnrouteJourneyTracker;
  stopLatch?: StopLatchLike | null;
  smeltWatch?: SmeltWatchManager | null;
  getSharedMemoryRecall?: () => PublicChatGuardPort | null | undefined;
  sharedMemoryStore?: { listKnownWorldsSync?: () => ReadonlyArray<KnownWorldSignature> } | null;
  hasPendingOwnerDirective?: () => boolean;
  isReflexTransition?: () => boolean;
  activeWorldKey: () => string;
  clock?: () => number;
}

export interface ArmedPlanDetourPrep {
  candidateIndex: number;
  candidateStep: PlanStepRecord;
  candidateInvocation: UnknownRecord;
  checkpoint: PlanStepCheckpoint;
  startedAt: number;
  verdict: Extract<EnrouteDetourVerdict, { eligible: true }>;
}

/**
 * Coordinates Ticket #49: ask-while-walking en-route opportunity proposals,
 * timely approval re-verification + bounded detour arming, and late-approval
 * online-session-only todos (never backtracking, never persisted across restart).
 */
export class EnrouteProposalController {
  private readonly host: EnrouteProposalHost;
  private readonly askedPatchesByJourney = new Map<string, Array<{ dimension: string; crop: string; center: Point3 }>>();
  private readonly armedByJourney = new Map<string, ArmedEnrouteDetour>();
  private readonly sessionTodos = new Map<string, SessionTodoRecord>();
  private readonly sessionTodoByProposalId = new Map<string, string>();
  private lastActiveOwner: { ownerKey: string; ownerName: string | null; epoch: number } | null = null;

  constructor(host: EnrouteProposalHost) {
    this.host = host;
  }

  private now(): number {
    return typeof this.host.clock === 'function'
      ? this.host.clock()
      : typeof this.host.events.clock === 'function'
        ? this.host.events.clock()
        : Date.now();
  }

  private resolveWorldScopeNow(): { worldKey: string; verified: boolean; reason: string } {
    const profile = this.host.getProfile()?.trim() || 'local';
    const meta = this.host.getProfileMeta(profile);
    const body = this.host.getBody();
    const liveIdentity = body?.getWorldIdentity?.() ?? null;
    const worldSeedHex = liveIdentity?.hashedSeed ?? body?.getWorldFingerprint?.() ?? null;
    const id = resolveWorldIdentity({
      profile,
      host: meta?.host ?? '127.0.0.1',
      port: meta?.port ?? 'auto-lan',
      explicitWorldKey: meta?.worldKey ?? null,
      worldSeedHex,
      lanMotd: liveIdentity?.lanMotd ?? null,
      spawnPos: liveIdentity?.spawnPos ?? null,
      levelId: liveIdentity?.levelId ?? null,
      ambiguous: liveIdentity?.ambiguous === true,
      knownWorlds: this.host.sharedMemoryStore?.listKnownWorldsSync?.() ?? [],
    });
    const verified = id.confidence === 'explicit' || id.confidence === 'verified';
    const worldKey = id.confidence === 'explicit'
      ? id.legacyWorldKey
      : id.confidence === 'verified' && id.scopeKey
        ? id.scopeKey
        : id.legacyWorldKey;
    return { worldKey, verified, reason: id.reason ?? id.confidence };
  }

  private trySendConciseChat(text: string, silent = false): boolean {
    if (silent) return false;
    const body = this.host.getBody();
    if (typeof body?.chat !== 'function') return false;
    try {
      const prepared = prepareGuardedPublicChat({
        text,
        policy: this.host.getCommandPolicy?.(),
        sharedMemoryRecall: this.host.getSharedMemoryRecall?.(),
        silent,
        recordRateLimit: true,
      });
      if (!prepared.allowed || !prepared.text) return false;
      body.chat(prepared.text);
      return true;
    } catch {
      /* chat errors or policy blocks never interrupt ongoing travel */
      return false;
    }
  }

  private sendConciseChat(text: string): void {
    this.trySendConciseChat(text, false);
  }

  noteOwnerActivity(ownerKey: string, ownerName: string | null): void {
    if (!ownerKey) return;
    this.lastActiveOwner = { ownerKey, ownerName, epoch: this.host.getEpoch() };
  }

  private resolveCanonicalOwnerKey(owners: OwnerRegistryLike, actor: { name?: string | null; uuid?: string | null }): string | null {
    if (typeof owners.resolveOwnerIdentity === 'function') {
      const res = owners.resolveOwnerIdentity(actor);
      return res.status === 'resolved' && res.owner?.ownerKey ? res.owner.ownerKey : null;
    }
    if (typeof owners.resolveOwnerKey === 'function') return owners.resolveOwnerKey(actor);
    if (owners.isOwner?.(actor) && actor.name) return `name:${actor.name.trim().toLowerCase()}`;
    return null;
  }

  private resolveAddresseeOwner(): { ownerKey: string; ownerName: string | null } | null {
    const owners = this.host.getOwners();
    if (!owners) return null;
    const bound = typeof owners.listOwners === 'function' ? owners.listOwners() : [];
    if (bound.length === 0) return null;

    if (bound.length === 1) {
      const sole = asRecord(bound[0]);
      const name = asString(sole?.name) ?? null;
      const uuid = asString(sole?.uuid) ?? null;
      const ownerKey = this.resolveCanonicalOwnerKey(owners, { name, uuid });
      return ownerKey ? { ownerKey, ownerName: name } : null;
    }

    const currentEpoch = this.host.getEpoch();
    if (this.lastActiveOwner && this.lastActiveOwner.epoch === currentEpoch) {
      const stillBound = bound.some((raw) => {
        const rec = asRecord(raw);
        const key = this.resolveCanonicalOwnerKey(owners, { name: asString(rec?.name) ?? null, uuid: asString(rec?.uuid) ?? null });
        return key === this.lastActiveOwner!.ownerKey;
      });
      if (stillBound) return { ownerKey: this.lastActiveOwner.ownerKey, ownerName: this.lastActiveOwner.ownerName };
    }

    const body = this.host.getBody();
    const nearby = [
      ...(typeof body.nearbyEntities === 'function' ? body.nearbyEntities(32) : []),
      ...(Array.isArray(body.snapshot?.()?.nearbyEntities) ? body.snapshot!()!.nearbyEntities! : []),
    ];
    const seenNearby = new Map<string, string | null>();
    for (const ent of nearby) {
      if (!ent) continue;
      const name = asString(ent.name) ?? null;
      const uuid = asString(asRecord(ent)?.uuid) ?? null;
      const key = this.resolveCanonicalOwnerKey(owners, { name, uuid });
      if (key) seenNearby.set(key, name);
    }
    if (seenNearby.size === 1) {
      const [ownerKey, ownerName] = [...seenNearby.entries()][0];
      return { ownerKey, ownerName };
    }
    return null;
  }

  private isOpportunityAlreadyAsked(journeyId: string, opportunity: DetectedCropOpportunity): boolean {
    if (this.host.enrouteDetour.hasAskedOpportunity(journeyId, opportunity.opportunityKey)) return true;
    const patches = this.askedPatchesByJourney.get(journeyId);
    if (!patches) return false;
    return patches.some(
      (p) =>
        p.dimension === opportunity.dimension &&
        p.crop === opportunity.crop &&
        dist3(p.center, opportunity.centerPos) <= SAME_PATCH_DEDUP_DIST,
    );
  }

  observeAndMaybePropose(opts: {
    journey: EnrouteJourneyRecord;
    plan?: PlanRecord | null;
    travelIndex?: number;
    travelInvocation?: UnknownRecord | null;
    job?: JobRecord | null;
    silent?: boolean;
    jobQueue?: readonly JobQueueEntry[];
  }): OwnerProposalRecord<EnrouteOpportunityPayload> | null {
    const { journey } = opts;
    const stepSilent =
      opts.travelIndex !== undefined && opts.plan?.steps[opts.travelIndex]?.silent === true;
    const invSilent = asRecord(opts.travelInvocation?.params)?.silent === true;
    const isSilent = Boolean(opts.silent || opts.plan?.silent || opts.job?.stepSilent || stepSilent || invSilent);
    if (isSilent) return null;
    const tracker = this.host.enrouteDetour;
    if (journey.completed || !tracker.canTakeAnotherDetour(journey)) return null;
    if (this.armedByJourney.has(journey.journeyId)) return null;

    const body = this.host.getBody();
    const urgency = checkEnrouteUrgencyOrHazard({
      journey,
      body,
      arbiter: this.host.arbiter,
      stopLatch: this.host.stopLatch,
      hasPendingOwnerDirective: this.host.hasPendingOwnerDirective?.() ?? false,
      isReflexTransition: this.host.isReflexTransition?.() ?? false,
    });
    if (!urgency.ok) return null;

    const scope = this.resolveWorldScopeNow();
    if (!scope.verified || !scope.worldKey) return null;
    const owner = this.resolveAddresseeOwner();
    if (!owner) return null;
    // Never let an opportunistic en-route suggestion silently supersede an active pending owner proposal.
    if (this.host.ownerProposals.getPending(owner.ownerKey)) return null;
    const botPos = safeBodyPos(body);
    if (!botPos) return null;

    const dimension = safeBodyDimension(body) ?? journey.dimension;
    const opportunity = scanMatureCropOpportunity(body, botPos, dimension);
    if (!opportunity) return null;
    if (this.isOpportunityAlreadyAsked(journey.journeyId, opportunity)) return null;
    if (isOpportunityCoveredByAuthorizedTodos(opportunity, opts)) return null;

    const timing = tracker.classifyOpportunityTiming(journey, botPos, opportunity.centerPos, opportunity.estimatedWorkMs);
    if (timing !== 'in_window' && timing !== 'ahead') return null;

    const profile = this.host.getProfile();
    const policyCheck = checkPolicyForCropPositions(body, {
      worldProfile: profile, worldKey: scope.worldKey, dimension: opportunity.dimension, positions: opportunity.cropPositions, replant: true,
    });
    if (!policyCheck.allowed) return null;

    const sent = this.trySendConciseChat(opportunity.promptZh, isSilent);
    if (!sent) return null;

    tracker.markOpportunityAsked(journey.journeyId, opportunity.opportunityKey);
    let askedList = this.askedPatchesByJourney.get(journey.journeyId);
    if (!askedList) {
      askedList = [];
      this.askedPatchesByJourney.set(journey.journeyId, askedList);
    }
    askedList.push({ dimension: opportunity.dimension, crop: opportunity.crop, center: opportunity.centerPos });

    const now = this.now();
    const payload: EnrouteOpportunityPayload = {
      journeyId: journey.journeyId,
      opportunityKey: opportunity.opportunityKey,
      crop: opportunity.crop,
      dimension: opportunity.dimension,
      area: opportunity.area,
      cropPositions: opportunity.cropPositions,
      targetPos: opportunity.centerPos,
      destinationPos: { ...journey.destinationPos },
      estimatedWorkMs: opportunity.estimatedWorkMs,
      stopGeneration: this.host.stopLatch?.stopGeneration ?? journey.stopGeneration,
      invocation: opportunity.invocation,
    };

    const { proposal, superseded } = this.host.ownerProposals.propose<EnrouteOpportunityPayload>({
      ownerKey: owner.ownerKey,
      ownerName: owner.ownerName,
      worldKey: scope.worldKey,
      worldVerified: true,
      dimension: opportunity.dimension,
      epoch: this.host.getEpoch(),
      kind: 'enroute_opportunity',
      subject: `顺路收${opportunity.labelZh}`,
      summary: opportunity.promptZh,
      payload,
      now,
    });

    this.host.events.append('proposal_created', {
      proposal_id: proposal.id,
      kind: proposal.kind,
      subject: proposal.subject,
      recap: opportunity.promptZh,
      world_key: scope.worldKey,
      dimension: opportunity.dimension,
      owner: owner.ownerName,
      ...(superseded ? { superseded_proposal_id: superseded.id } : {}),
    });
    this.host.events.append('enroute_opportunity_proposed', {
      proposal_id: proposal.id,
      journey_id: journey.journeyId,
      opportunity_key: opportunity.opportunityKey,
      crop: opportunity.crop,
      mature_count: opportunity.matureCount,
      timing,
      owner: owner.ownerName,
      prompt: opportunity.promptZh,
      ...(superseded ? { superseded_proposal_id: superseded.id } : {}),
    });
    return proposal;
  }

  private recordSessionTodo(
    proposal: OwnerProposalRecord,
    payload: EnrouteOpportunityPayload,
    ownerName: string | null,
    reason: string,
  ): { todo: SessionTodoRecord; duplicate: boolean } {
    const existingByKey = this.sessionTodos.get(payload.opportunityKey);
    if (existingByKey) return { todo: existingByKey, duplicate: true };
    const existingByProp = this.sessionTodoByProposalId.get(proposal.id);
    if (existingByProp && this.sessionTodos.has(existingByProp)) {
      return { todo: this.sessionTodos.get(existingByProp)!, duplicate: true };
    }
    const now = this.now();
    const todo: SessionTodoRecord = {
      id: `stodo_${randomUUID().slice(0, 10)}`,
      opportunity_key: payload.opportunityKey,
      proposal_id: proposal.id,
      journey_id: payload.journeyId,
      owner_key: proposal.ownerKey,
      owner: ownerName ?? proposal.ownerName,
      world_key: proposal.worldKey,
      dimension: payload.dimension,
      epoch: this.host.getEpoch(),
      stop_generation: this.host.stopLatch?.stopGeneration ?? payload.stopGeneration,
      subject: proposal.subject,
      crop: payload.crop,
      target_pos: { ...payload.targetPos },
      area: { min: { ...payload.area.min }, max: { ...payload.area.max } },
      invocation: structuredClone(payload.invocation),
      reason,
      session_only: true,
      created_at: now,
    };
    this.sessionTodos.set(payload.opportunityKey, todo);
    this.sessionTodoByProposalId.set(proposal.id, payload.opportunityKey);
    this.host.events.append('enroute_session_todo_created', {
      todo_id: todo.id,
      proposal_id: todo.proposal_id,
      journey_id: todo.journey_id,
      opportunity_key: todo.opportunity_key,
      subject: todo.subject,
      crop: todo.crop,
      target_pos: todo.target_pos,
      reason: todo.reason,
      session_only: true,
      epoch: todo.epoch,
      owner: todo.owner,
    });
    return { todo, duplicate: false };
  }

  handleConfirmedProposal(
    proposal: OwnerProposalRecord,
    ownerName: string | null,
  ): { action: 'armed' | 'session_todo' | 'denied' | 'skipped'; reason: string; todo?: SessionTodoRecord } {
    const payload = parseOpportunityPayload(proposal.payload);
    if (!payload) return { action: 'skipped', reason: 'invalid_payload' };

    const currentEpoch = this.host.getEpoch();
    const stopGen = this.host.stopLatch?.stopGeneration ?? 0;
    if (this.host.stopLatch?.halted || stopGen !== payload.stopGeneration) {
      this.host.events.append('enroute_opportunity_denied', {
        proposal_id: proposal.id, journey_id: payload.journeyId, opportunity_key: payload.opportunityKey, reason: 'stopped', owner: ownerName,
      });
      return { action: 'denied', reason: 'stopped' };
    }
    if (proposal.epoch !== currentEpoch) {
      this.host.events.append('enroute_opportunity_denied', {
        proposal_id: proposal.id, journey_id: payload.journeyId, opportunity_key: payload.opportunityKey, reason: 'session_expired', owner: ownerName,
      });
      return { action: 'denied', reason: 'session_expired' };
    }

    const body = this.host.getBody();
    const profile = this.host.getProfile();
    const policyCheck = checkPolicyForCropPositions(body, {
      worldProfile: profile, worldKey: proposal.worldKey, dimension: payload.dimension, positions: payload.cropPositions, replant: true,
    });
    if (!policyCheck.allowed) {
      this.host.events.append('enroute_opportunity_denied', {
        proposal_id: proposal.id, journey_id: payload.journeyId, opportunity_key: payload.opportunityKey,
        reason: policyCheck.reason, ...(policyCheck.detail ? { detail: policyCheck.detail } : {}), owner: ownerName,
      });
      return { action: 'denied', reason: policyCheck.reason };
    }

    const tracker = this.host.enrouteDetour;
    const journey = tracker.getJourney(payload.journeyId);
    const botPos = safeBodyPos(body);
    let timing: 'in_window' | 'ahead' | 'missed_backtrack' | 'too_far' | 'journey_completed';
    if (!journey || journey.completed || journey.epoch !== currentEpoch || journey.stopGeneration !== stopGen) {
      timing = 'journey_completed';
    } else if (!botPos) {
      timing = 'too_far';
    } else {
      timing = tracker.classifyOpportunityTiming(journey, botPos, payload.targetPos, payload.estimatedWorkMs);
    }

    if (timing === 'in_window' || timing === 'ahead') {
      const activeJourney = journey!;
      const liveCheck = verifyLiveDetourTarget(payload.invocation, {
        body, worldProfile: profile, worldKey: proposal.worldKey, dimension: payload.dimension,
      });
      if (!liveCheck.ok) {
        const isPolicyDeny = liveCheck.reason === 'protected_region' || liveCheck.reason === 'permission_denied';
        this.host.events.append(isPolicyDeny ? 'enroute_opportunity_denied' : 'enroute_opportunity_skipped', {
          proposal_id: proposal.id, journey_id: payload.journeyId, opportunity_key: payload.opportunityKey,
          reason: liveCheck.reason, ...(liveCheck.detail ? { detail: liveCheck.detail } : {}), owner: ownerName,
        });
        return { action: isPolicyDeny ? 'denied' : 'skipped', reason: liveCheck.reason };
      }

      const urgency = checkEnrouteUrgencyOrHazard({
        journey: activeJourney, body, arbiter: this.host.arbiter, stopLatch: this.host.stopLatch,
        hasPendingOwnerDirective: false, isReflexTransition: this.host.isReflexTransition?.() ?? false,
      });
      if (!urgency.ok) {
        this.host.events.append('enroute_opportunity_skipped', {
          proposal_id: proposal.id, journey_id: payload.journeyId, opportunity_key: payload.opportunityKey, reason: urgency.reason, owner: ownerName,
        });
        return { action: 'skipped', reason: urgency.reason };
      }

      if (!tracker.canTakeAnotherDetour(activeJourney)) {
        const { todo } = this.recordSessionTodo(proposal, payload, ownerName, 'detour_quota_exhausted');
        return { action: 'session_todo', reason: 'detour_quota_exhausted', todo };
      }

      const armed: ArmedEnrouteDetour = {
        id: `arm_${randomUUID().slice(0, 10)}`,
        stepId: `enroute_${proposal.id}`,
        proposalId: proposal.id,
        journeyId: activeJourney.journeyId,
        opportunityKey: payload.opportunityKey,
        ownerKey: proposal.ownerKey,
        ownerName: ownerName ?? proposal.ownerName,
        worldKey: proposal.worldKey,
        dimension: payload.dimension,
        epoch: currentEpoch,
        stopGeneration: stopGen,
        subject: proposal.subject,
        crop: payload.crop,
        area: payload.area,
        targetPos: { ...payload.targetPos },
        invocation: structuredClone(payload.invocation),
        armedAt: this.now(),
      };
      this.armedByJourney.set(activeJourney.journeyId, armed);
      this.host.events.append('enroute_opportunity_approved', {
        proposal_id: proposal.id,
        journey_id: activeJourney.journeyId,
        opportunity_key: payload.opportunityKey,
        timing,
        target_pos: armed.targetPos,
        remaining_budget_ms: tracker.getRemainingDetourBudgetMs(activeJourney),
        mode: 'detour_armed',
        owner: ownerName,
      });
      return { action: 'armed', reason: timing };
    }

    const { todo } = this.recordSessionTodo(proposal, payload, ownerName, timing);
    return { action: 'session_todo', reason: timing, todo };
  }

  private demoteArmedToSessionTodo(armed: ArmedEnrouteDetour, reason: string): SessionTodoRecord {
    this.armedByJourney.delete(armed.journeyId);
    const fakeProposal: OwnerProposalRecord = {
      id: armed.proposalId, kind: 'enroute_opportunity', subject: armed.subject, ownerKey: armed.ownerKey,
      ownerName: armed.ownerName, worldKey: armed.worldKey, dimension: armed.dimension, epoch: armed.epoch,
      summary: armed.subject, payload: {}, status: 'confirmed', createdAt: armed.armedAt, resolvedAt: armed.armedAt,
    };
    const payload: EnrouteOpportunityPayload = {
      journeyId: armed.journeyId, opportunityKey: armed.opportunityKey, crop: armed.crop, dimension: armed.dimension,
      area: armed.area, cropPositions: [{ x: armed.targetPos.x, y: armed.targetPos.y + 1, z: armed.targetPos.z }],
      targetPos: armed.targetPos, destinationPos: armed.targetPos, estimatedWorkMs: DEFAULT_HARVEST_WORK_MS,
      stopGeneration: armed.stopGeneration, invocation: armed.invocation,
    };
    return this.recordSessionTodo(fakeProposal, payload, armed.ownerName, reason).todo;
  }

  evaluateArmedDetour(opts: {
    journey: EnrouteJourneyRecord;
    travelInvocation: UnknownRecord;
    plan?: PlanRecord | null;
    job?: JobRecord | null;
    lease?: BodyLease | null;
  }): { status: 'eligible'; armed: ArmedEnrouteDetour; verdict: Extract<EnrouteDetourVerdict, { eligible: true }> } | { status: 'wait' | 'none' } {
    const armed = this.armedByJourney.get(opts.journey.journeyId);
    if (!armed) return { status: 'none' };

    const currentEpoch = this.host.getEpoch();
    const stopGen = this.host.stopLatch?.stopGeneration ?? 0;
    if (this.host.stopLatch?.halted || armed.epoch !== currentEpoch || armed.stopGeneration !== stopGen) {
      this.armedByJourney.delete(opts.journey.journeyId);
      return { status: 'none' };
    }

    const body = this.host.getBody();
    const profile = this.host.getProfile();
    const profileMeta = profile ? (this.host.getProfileMeta(profile) ?? null) : null;
    const slotInfo = readInterleaveSlotInfo(body, currentEpoch);
    const reservations = collectMainTaskReservations({
      mainInvocations: [opts.travelInvocation],
      profileMeta,
      inventoryCounts: slotInfo.ok ? slotInfo.counts : {},
    });

    const verdict = evaluateEnrouteDetourCandidate(
      { id: armed.stepId, mode: 'playbook', invocation: armed.invocation, strictOrder: false },
      {
        journey: opts.journey,
        tracker: this.host.enrouteDetour,
        body,
        arbiter: this.host.arbiter,
        lease: opts.lease ?? null,
        plan: opts.plan ?? null,
        job: opts.job ?? null,
        stopLatch: this.host.stopLatch,
        hasPendingOwnerDirective: this.host.hasPendingOwnerDirective?.() ?? false,
        isReflexTransition: this.host.isReflexTransition?.() ?? false,
        currentEpoch,
        worldKey: armed.worldKey,
        worldProfile: profile,
        dimension: safeBodyDimension(body) ?? armed.dimension,
        now: this.now(),
        smeltWatch: this.host.smeltWatch,
        reservedItems: reservations.reservedItems,
        reservedTools: reservations.reservedTools,
        requiredFreeSlots: reservations.requiredFreeSlots,
        engageRadius: DEFAULT_ENGAGE_RADIUS,
      },
    );

    if (verdict.eligible) return { status: 'eligible', armed, verdict };
    if (verdict.reason === 'not_yet_near_target') return { status: 'wait' };
    if (
      verdict.reason === 'already_passed_backtrack' ||
      verdict.reason === 'insufficient_time_window' ||
      verdict.reason === 'detour_quota_exhausted' ||
      verdict.reason === 'detour_budget_exhausted'
    ) {
      this.demoteArmedToSessionTodo(armed, verdict.reason);
      return { status: 'none' };
    }
    if (verdict.reason === 'protected_region' || verdict.reason === 'permission_denied') {
      this.armedByJourney.delete(opts.journey.journeyId);
      this.host.events.append('enroute_opportunity_denied', {
        proposal_id: armed.proposalId, journey_id: armed.journeyId, opportunity_key: armed.opportunityKey,
        reason: verdict.reason, ...(verdict.detail ? { detail: verdict.detail } : {}), owner: armed.ownerName,
      });
      return { status: 'none' };
    }
    if (
      verdict.reason === 'crop_not_mature' ||
      verdict.reason === 'target_state_changed' ||
      verdict.reason === 'target_unobserved'
    ) {
      this.armedByJourney.delete(opts.journey.journeyId);
      this.host.events.append('enroute_opportunity_skipped', {
        proposal_id: armed.proposalId, journey_id: armed.journeyId, opportunity_key: armed.opportunityKey,
        reason: verdict.reason, ...(verdict.detail ? { detail: verdict.detail } : {}), owner: armed.ownerName,
      });
      return { status: 'none' };
    }
    return { status: 'none' };
  }

  tryPreparePlanArmedDetour(opts: {
    journey: EnrouteJourneyRecord;
    plan: PlanRecord;
    job: JobRecord;
    travelIndex: number;
    travelStepId: string;
    travelInvocation: UnknownRecord;
    lease: BodyLease;
  }): ArmedPlanDetourPrep | null {
    const evalRes = this.evaluateArmedDetour({
      journey: opts.journey, travelInvocation: opts.travelInvocation, plan: opts.plan, job: opts.job, lease: opts.lease,
    });
    if (evalRes.status !== 'eligible') return null;

    const { armed, verdict } = evalRes;
    this.armedByJourney.delete(opts.journey.journeyId);
    const startedAt = this.now();
    this.host.enrouteDetour.markDetourStarted(opts.journey.journeyId, {
      candidateId: armed.stepId, source: 'plan_step', startedAt,
      targetPos: verdict.targetPos, rejoinPos: verdict.rejoinPos, estimatedExtraMs: verdict.extraTimeMs,
    });

    const checkpoint: PlanStepCheckpoint = {
      spentEdits: { broken: 0, placed: 0, opened: 0 }, dispatched: false, unresolvedDispatch: false, reflexPaused: false,
    };
    const syntheticStep: PlanStepRecord = {
      id: armed.stepId, mode: 'playbook', playbook: 'tend', params: asRecord(verdict.dispatchInvocation.params) ?? {}, refs: [], checkpoint,
    };
    opts.plan.activeIndex = opts.travelIndex;
    opts.plan.current = armed.stepId;
    opts.job.stepCheckpoint = checkpoint;

    this.host.events.append('enroute_detour_started', {
      journey_id: opts.journey.journeyId, plan_id: opts.plan.id, plan_rev: opts.plan.rev, job_id: opts.job.id,
      step_id: armed.stepId, travel_step_id: opts.travelStepId, proposal_id: armed.proposalId,
      original_destination: opts.journey.destinationPos, target_pos: verdict.targetPos, rejoin_pos: verdict.rejoinPos,
      estimated_extra_ms: verdict.extraTimeMs, remaining_budget_ms: verdict.remainingBudgetMs,
    });

    return {
      candidateIndex: opts.travelIndex, candidateStep: syntheticStep, candidateInvocation: verdict.dispatchInvocation,
      checkpoint, startedAt, verdict,
    };
  }

  tryConsumeArmedDetour(opts: {
    journey: EnrouteJourneyRecord;
    travelInvocation: UnknownRecord;
    lease?: BodyLease | null;
  }): { armed: ArmedEnrouteDetour; verdict: Extract<EnrouteDetourVerdict, { eligible: true }> } | null {
    const evalRes = this.evaluateArmedDetour({
      journey: opts.journey, travelInvocation: opts.travelInvocation, lease: opts.lease ?? null,
    });
    if (evalRes.status !== 'eligible') return null;
    this.armedByJourney.delete(opts.journey.journeyId);
    return { armed: evalRes.armed, verdict: evalRes.verdict };
  }

  async runConsumedQueueArmedDetour(opts: {
    journey: EnrouteJourneyRecord;
    armed: ArmedEnrouteDetour;
    verdict: Extract<EnrouteDetourVerdict, { eligible: true }>;
    travelJobId: string;
    startDetour: (invocation: UnknownRecord) => RunnerJobHandle;
    setCurrentInner: (handle: RunnerJobHandle | null) => void;
    isStopped: () => boolean;
    isYielded: () => boolean;
  }): Promise<{ unknown: boolean; stopResult: ActionReceipt | null }> {
    const { journey, armed, verdict, travelJobId, startDetour, setCurrentInner, isStopped, isYielded } = opts;
    const tracker = this.host.enrouteDetour;
    const startedAt = this.now();
    tracker.markDetourStarted(journey.journeyId, {
      candidateId: armed.stepId, source: 'queued_job', startedAt,
      targetPos: verdict.targetPos, rejoinPos: verdict.rejoinPos, estimatedExtraMs: verdict.extraTimeMs,
    });
    this.host.events.append('enroute_detour_started', {
      journey_id: journey.journeyId, job_id: armed.stepId, travel_job_id: travelJobId, proposal_id: armed.proposalId,
      original_destination: journey.destinationPos, target_pos: verdict.targetPos, rejoin_pos: verdict.rejoinPos,
      estimated_extra_ms: verdict.extraTimeMs, remaining_budget_ms: verdict.remainingBudgetMs,
    });
    let detourRes: ActionReceipt;
    try {
      const inner = startDetour(verdict.dispatchInvocation);
      setCurrentInner(inner);
      detourRes = await inner.done;
    } finally {
      setCurrentInner(null);
    }
    const finishedAt = this.now();
    const consumedMs = Math.max(0, finishedAt - startedAt);
    const detourUnknown = Boolean(
      detourRes.effects === FX.UNKNOWN ||
        classifyReceipt(detourRes).isUnknown ||
        this.host.arbiter.dirty ||
        this.host.getBody().hasActiveWriteFence?.(),
    );
    const detourRet = asRecord(detourRes.returned);
    const detourOk =
      !detourUnknown && !isStopped() && !this.host.stopLatch?.halted && detourRes.state === J.OK && detourRet?.status === 'ok';
    const updated = tracker.recordDetourResult(journey.journeyId, {
      consumedMs, tookDetour: true, candidateId: armed.stepId, outcome: detourOk ? 'completed' : 'aborted',
      reason: detourOk ? 'completed' : (asString(detourRet?.reason) ?? asString(detourRes.reason) ?? 'aborted'), now: finishedAt,
    });
    this.host.events.append(detourOk ? 'enroute_detour_completed' : 'enroute_detour_aborted', {
      journey_id: journey.journeyId, job_id: armed.stepId, travel_job_id: travelJobId, proposal_id: armed.proposalId,
      consumed_ms: consumedMs,
      ...(detourOk ? {} : { safe_settled: !detourUnknown, reason: asString(detourRet?.reason) ?? asString(detourRes.reason) ?? 'aborted' }),
      original_destination: updated?.destinationPos ?? null,
    });
    if (detourUnknown) return { unknown: true, stopResult: { ...detourRes, effects: FX.UNKNOWN } };
    if (isStopped() || isYielded() || this.host.stopLatch?.halted) {
      return { unknown: false, stopResult: { state: J.STOPPED, effects: FX.CONFIRMED, reason: isYielded() ? 'owner_query_yield' : 'stopped' } };
    }
    return { unknown: false, stopResult: null };
  }

  onTravelLegBoundary(opts: {
    journey: EnrouteJourneyRecord;
    travelInvocation: UnknownRecord;
    plan?: PlanRecord | null;
    travelIndex?: number;
    job?: JobRecord | null;
    jobQueue?: readonly JobQueueEntry[];
    lease?: BodyLease | null;
  }): 'continue' | 'yield_for_detour' {
    const armedRes = this.evaluateArmedDetour({
      journey: opts.journey, travelInvocation: opts.travelInvocation, plan: opts.plan ?? null, job: opts.job ?? null, lease: opts.lease ?? null,
    });
    if (armedRes.status === 'eligible') return 'yield_for_detour';
    if (armedRes.status === 'none') {
      this.observeAndMaybePropose({
        journey: opts.journey,
        plan: opts.plan ?? null,
        travelIndex: opts.travelIndex,
        travelInvocation: opts.travelInvocation,
        job: opts.job ?? null,
        jobQueue: opts.jobQueue,
      });
    }
    return 'continue';
  }

  listSessionTodos(): SessionTodoRecord[] {
    const epoch = this.host.getEpoch();
    const out: SessionTodoRecord[] = [];
    for (const todo of this.sessionTodos.values()) {
      if (todo.epoch === epoch) out.push(structuredClone(todo));
    }
    return out;
  }

  onStop(reason = 'stopped', _stopGeneration?: number): void {
    const now = this.now();
    this.armedByJourney.clear();
    this.host.ownerProposals.cancelPendingByKind('enroute_opportunity', reason, now);
    this.host.ownerProposals.cancelPendingByKind('detour', reason, now);
  }

  onPlanCancelled(planId: string, reason = 'plan_cancelled'): void {
    const now = this.now();
    const cancelledJourneys = new Set<string>();
    for (const [journeyId, armed] of this.armedByJourney.entries()) {
      const j = this.host.enrouteDetour.getJourney(journeyId);
      if (!j || j.planId === planId || j.completed) {
        this.armedByJourney.delete(journeyId);
        cancelledJourneys.add(journeyId);
        this.askedPatchesByJourney.delete(journeyId);
      } else if (armed.journeyId === journeyId && j.planId === planId) {
        this.armedByJourney.delete(journeyId);
        cancelledJourneys.add(journeyId);
      }
    }
    for (const p of this.host.ownerProposals.listPending()) {
      if (p.kind !== 'enroute_opportunity' && p.kind !== 'detour') continue;
      const pJrn = asString(asRecord(p.payload)?.journeyId);
      const j = pJrn ? this.host.enrouteDetour.getJourney(pJrn) : null;
      if ((pJrn && cancelledJourneys.has(pJrn)) || j?.planId === planId) {
        this.host.ownerProposals.cancelPending(p.ownerKey, reason, now);
      }
    }
  }

  onJobCancelled(jobId: string, reason = 'stopped'): void {
    const now = this.now();
    const cancelledJourneys = new Set<string>();
    for (const journeyId of [...this.armedByJourney.keys()]) {
      const j = this.host.enrouteDetour.getJourney(journeyId);
      if (j?.travelJobId === jobId) {
        this.armedByJourney.delete(journeyId);
        cancelledJourneys.add(journeyId);
        this.askedPatchesByJourney.delete(journeyId);
      }
    }
    for (const p of this.host.ownerProposals.listPending()) {
      if (p.kind !== 'enroute_opportunity' && p.kind !== 'detour') continue;
      const pJrn = asString(asRecord(p.payload)?.journeyId);
      const j = pJrn ? this.host.enrouteDetour.getJourney(pJrn) : null;
      if ((pJrn && cancelledJourneys.has(pJrn)) || j?.travelJobId === jobId) {
        this.host.ownerProposals.cancelPending(p.ownerKey, reason, now);
      }
    }
  }

  onDisconnect(_nextEpoch: number): void {
    this.armedByJourney.clear();
    this.sessionTodos.clear();
    this.sessionTodoByProposalId.clear();
    this.askedPatchesByJourney.clear();
    this.lastActiveOwner = null;
  }
}
