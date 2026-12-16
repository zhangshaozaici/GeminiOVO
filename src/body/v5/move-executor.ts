import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../contracts/index.js';
import { deriveOperationContext } from '../action-txn.js';
import { ANCHOR_KINDS, FATAL_HAZARDS } from '../autonomy-stack.js';
import { shouldKeepShieldOnMove } from '../autonomy/combat-arbitration.js';
import { Goals, JourneyOrchestrator, Locomotion, estimateJourneyTimeoutMs, routeSpec, shouldOrchestrateJourney } from '../navigation/index.js';
import type { GoalEntityOrPos, GoalLeash, GoalSet, GoalVec3, JourneyGoalSpec, NavGoal, RetreatFromOptions } from '../navigation/goals.js';
import type { JourneyContextLike, JourneyLegContext, JourneyMoveArgs } from '../navigation/journey-orchestrator.js';
import type { ShieldOnMoveInput } from '../autonomy/combat-arbitration.js';
import type { VitalExitPlan } from '../reflex/types.js';
import { distance } from '../navigation/terrain.js';
import { safeDroppedItem } from '../inventory/player-slots.js';
import { OFFHAND_SLOT } from '../inventory/capacity.js';
import { abortReason, error, switchedHazard, wholeNotSent, xyz } from '../world/driver-helpers.js';
import type { DriverOperationHandle, MineflayerDriverHost } from '../driver-types.js';
import {
  asArray,
  asFiniteNumber,
  asForegroundRetreatKind,
  asRecord,
  asString,
  type EntityLike,
  type ForegroundRetreatKind,
  type OperationContextLike,
  type UnknownRecord,
  type Vec3Like,
} from '../protocol/types.js';
import { offClientPacket, onClientPacket } from '../protocol/protocol-adapter.js';

interface MoveMutationRecordLike {
  hasConfirmedMutation?(): boolean;
  hasPendingMutation?(): boolean;
  recordObservedPose?(pos: Vec3Like): void;
  recordEdits?(edits: UnknownRecord): void;
}

interface PickupResultLike {
  status: string;
  reached?: boolean;
  collected?: boolean;
  collectedByOther?: boolean;
  obtained?: number;
  pos?: Vec3Like;
  edits?: { broken?: number; placed?: number; opened?: number; [key: string]: unknown };
  effects?: string;
  dispatch?: string;
  reason?: string;
  inventoryDelta?: unknown;
  [key: string]: unknown;
}

interface NavResultLike {
  reached?: boolean;
  pos?: Vec3Like;
  edits?: { broken?: number; placed?: number; opened?: number; [key: string]: unknown };
  pendingWrite?: unknown;
  effects?: string;
  dispatched?: boolean;
  inputsSent?: number;
  reason?: string;
  timing?: UnknownRecord;
  vitalOutcome?: unknown;
  ascentProgress?: unknown;
  diagnosis?: unknown;
  frontier?: unknown;
  retryOn?: unknown;
  selected?: unknown;
  coveredIds?: unknown[];
  distance?: number | null;
  [key: string]: unknown;
}

function asMutationRecord(value: unknown): MoveMutationRecordLike | null {
  return value && typeof value === 'object' ? (value as MoveMutationRecordLike) : null;
}

type MoveGoal = (NavGoal | GoalSet) & { vitalPlan?: unknown };
type WorkGoalArgs = Parameters<typeof Goals.work>[0];

function goalLeash(goal: MoveGoal): unknown {
  return 'leash' in goal ? goal.leash : undefined;
}

function shieldCtxOf(ctx: OperationContextLike): ShieldOnMoveInput['ctx'] {
  const intent = asRecord(ctx.reflexIntent);
  return {
    rangedOrigins: Array.isArray(ctx.rangedOrigins) ? ctx.rangedOrigins : null,
    preferCover: ctx.preferCover,
    reflexIntent: intent
      ? {
          rangedOrigins: Array.isArray(intent.rangedOrigins) ? intent.rangedOrigins : null,
          ruleId: typeof intent.ruleId === 'string' ? intent.ruleId : null,
        }
      : null,
  };
}

export function executeMove(
  driver: MineflayerDriverHost,
  args: UnknownRecord = {},
  ctx: OperationContextLike = {},
) {
  if (typeof ctx.epoch === 'number' && typeof driver.epoch === 'number' && ctx.epoch !== driver.epoch) {
    return Promise.reject(new ContractError(E.EPOCH_STALE, 'Stale epoch before move dispatch.', {
      details: { dispatch: 'notSent', wholeCallNotSent: true, effects: FX.CONFIRMED },
    }));
  }
  const workRec = asRecord(args.work);
  const workTargets = asArray(workRec?.targets);
  const opTarget = workTargets?.[0] ?? args.to ?? args.near;
  const isReflexMove = Boolean(ctx?.isReflex || ctx?.jobId === 'reflex');
  const explicitRetreat: ForegroundRetreatKind | null = isReflexMove
    ? null
    : (args.awayFrom != null
        ? 'escape'
        : (args.surface != null && args.surface !== false
            ? 'surface'
            : asForegroundRetreatKind(ctx?.foregroundRetreat)));
  const opCtx = explicitRetreat && ctx?.foregroundRetreat !== explicitRetreat
    ? { ...ctx, foregroundRetreat: explicitRetreat }
    : ctx;

  return driver.operation(opCtx, async (op: DriverOperationHandle) => {
    const { bot, guard } = op;
    op._trackMutationOnly = true;
    const started = performance.now();
    const firstInput = typeof op.markFirstInput === 'function' ? (op.markFirstInput as () => void) : undefined;
    let searchMs = 0, firstInputMs: number | null = null;
    op.markFirstInput = () => {
      firstInputMs ??= performance.now() - started;
      firstInput?.();
    };
    op.recordNavigationTiming = (t: unknown) => {
      const rec = asRecord(t);
      const ms = asFiniteNumber(rec?.searchMs);
      searchMs += ms ?? 0;
    };
    const timing = () => {
      const totalMs = performance.now() - started;
      return { searchMs, execMs: Math.max(0, totalMs - searchMs), totalMs, firstInputMs };
    };
    const s = driver.session;
    if (!s) throw error(E.NOT_CONNECTED, 'No connected bot.');
    const startPos = xyz(bot.entity.position);
    const keepShieldInCombat = shouldKeepShieldOnMove({
      inCombat: Boolean(s.combat),
      isReflex: Boolean(op.isReflex),
      args,
      ctx: shieldCtxOf(ctx),
      hasOffhandShield: driver.ledger.item(OFFHAND_SLOT)?.name === 'shield' || bot.inventory?.slots?.[OFFHAND_SLOT]?.name === 'shield',
      shieldActive: Boolean(s.shieldRaised || driver._activeHold?.itemName === 'shield'),
    });
    if (!keepShieldInCombat && (s.shieldRaised || driver._activeHold?.itemName === 'shield')) {
      driver._releaseActiveHold(s, bot);
    }
    try {
      const argEntityId = typeof args.entityId === 'number' ? args.entityId : null;
      if (op.isReflex && argEntityId != null && s.excludedDropIds?.has(argEntityId)) {
        return { status: 'blocked', reached: false, pos: startPos, distance: null, edits: { broken: 0, placed: 0 }, effects: FX.CONFIRMED, dispatch: 'notSent', wholeCallNotSent: true, reason: 'excluded_drop', timing: timing() };
      }
      const hazard = op.isReflex && typeof op.reflexHazard === 'string' ? op.reflexHazard : null;
      const routeMode = hazard ? 'safe' : (asString(args.route) ?? 'wilderness');
      const argMaxBreak = asFiniteNumber(args.maxBreak);
      const argMaxPlace = asFiniteNumber(args.maxPlace);
      const specBase = routeMode === 'safe'
        ? {
            mode: 'safe', maxBreak: hazard ? 0 : (argMaxBreak ?? 0), maxPlace: hazard ? 0 : (argMaxPlace ?? 0),
            ...(hazard && { allowOpenDoors: false }),
            ...(!hazard && args.allowParkour !== undefined && { allowParkour: args.allowParkour }),
            ...(!hazard && args.allowLongParkour !== undefined && { allowLongParkour: args.allowLongParkour }),
          }
        : {
            ...routeSpec('wilderness'),
            ...(argMaxBreak !== null && { maxBreak: argMaxBreak }),
            ...(argMaxPlace !== null && { maxPlace: argMaxPlace }),
            ...(args.allowParkour !== undefined && { allowParkour: args.allowParkour }),
            ...(args.allowLongParkour !== undefined && { allowLongParkour: args.allowLongParkour }),
            ...(args.allowBridge !== undefined && { allowBridge: args.allowBridge }),
            ...(args.allowPillar !== undefined && { allowPillar: args.allowPillar }),
          };
      const spec = specBase as UnknownRecord & { maxBreak: number; maxPlace: number };

      let goal: MoveGoal;
      if (hazard) {
        goal = Goals.escape(hazard);
        const motion = new Locomotion({ t: driver.terrain(), bot, source: driver });
        const sample = !s.ended && s.gate?.done && bot.health > 0 ? driver._sampleReflexMotion(motion) : null;
        if (sample?.hazard === hazard) {
          const intent = driver.reflexContext('mc.move', args, deriveOperationContext(op, { reflexHazard: hazard }));
          if (intent?.exitKey || hazard === 'drowning') {
            const rawPlans = driver.vitalExits(motion, hazard, sample.breath);
            const plans: readonly VitalExitPlan[] = Array.isArray(rawPlans) ? rawPlans : [];
            const vitalPlan = (intent?.exitKey ? plans.find((x) => x.exitKey === intent.exitKey) : null)
              ?? plans.find((x) => !x.requiresDig)
              ?? plans[0];
            if (!vitalPlan) {
              throw new ContractError(E.NO_PATH, 'The selected vital exit is no longer traversable.', { details: { reason: 'exit_changed', hazard } });
            }
            goal = { ...goal, vitalPlan };
          }
        }
      } else if (args.work) {
        goal = Goals.work(args.work as WorkGoalArgs, routeMode);
      } else if (args.surface) {
        const dim = driver.dimension?.() ?? bot.game?.dimension;
        if (dim === 'the_nether' || dim === 'minecraft:the_nether') {
          return { status: 'blocked', reached: false, pos: startPos, distance: null, edits: { broken: 0, placed: 0, opened: 0 }, effects: FX.CONFIRMED, dispatch: 'notSent', wholeCallNotSent: true, reason: 'surface_unsupported_in_nether', timing: timing() };
        }
        goal = Goals.surface(args.surface as JourneyGoalSpec | boolean);
      } else if (args.level) {
        goal = Goals.level(args.level as JourneyGoalSpec);
      } else if (args.overland) {
        goal = Goals.overland(args.overland as JourneyGoalSpec);
      } else if (args.to) {
        goal = Goals.within(args.to as GoalVec3, asFiniteNumber(args.range) ?? 1.5);
      } else if (args.near) {
        goal = Goals.approach(args.near as GoalVec3, asFiniteNumber(args.range) ?? 3, driver.terrain());
      } else if (argEntityId != null) {
        const eid = argEntityId, entity = bot.entities?.[eid];
        if (!entity || entity.isValid === false || !entity.position) {
          return { status: 'blocked', reached: false, pos: startPos, distance: null, edits: { broken: 0, placed: 0 }, effects: FX.CONFIRMED, dispatch: 'notSent', wholeCallNotSent: true, reason: 'target_missing', timing: timing() };
        }
        if (entity.name === 'item') {
          const initialDrop = asRecord(safeDroppedItem(bot, entity) ?? s.trackedDrops?.get(eid) ?? null);
          const initName = asString(initialDrop?.name) ?? asString(initialDrop?.item) ?? null;
          const intent = op.isReflex ? driver.reflexContext('mc.move', args, op) : null;
          const idle = intent?.ruleId === 'idle_pickup';
          const spawnKey = s.entitySpawnKeys.get(eid) ?? s.trackedDrops.get(eid)?.spawnSeq ?? eid;
          if (idle && (spawnKey !== intent?.dropSpawnKey || initName !== intent?.item)) {
            return {
              status: 'blocked', reached: false, collected: false, pos: startPos, effects: FX.CONFIRMED,
              dispatch: 'notSent', wholeCallNotSent: true, reason: 'target_changed', timing: timing(),
            };
          }
          let otherSelfCollectQty = 0;
          const trackCollect = (rawPkt: unknown) => {
            const pkt = asRecord(rawPkt);
            if (pkt?.collectorEntityId === bot.entity?.id && pkt?.collectedEntityId !== eid) {
              otherSelfCollectQty += Math.max(1, asFiniteNumber(pkt.pickupItemCount) ?? 1);
            }
          };
          onClientPacket(bot, 'collect', trackCollect);
          let pickupRes: PickupResultLike;
          try {
            const dropLeash = args.leash ?? ctx?.leash ?? null;
            const pickupFn = driver.pickupController?.pickup;
            if (typeof pickupFn !== 'function') {
              throw error(E.BODY_BUSY, 'Pickup controller is unavailable.', undefined);
            }
            pickupRes = (await pickupFn.call(driver.pickupController, {
              entityId: eid, idle,
              timeoutMs: asFiniteNumber(args.timeoutMs) ?? 3000,
              routeSpec: {
                ...spec,
                ...(dropLeash ? { leash: dropLeash } : {}),
              },
            }, op)) as PickupResultLike;
          } finally {
            offClientPacket(bot, 'collect', trackCollect);
          }
          const dropDispatch = pickupRes.dispatch;
          const edits = pickupRes.edits ?? { broken: 0, placed: 0 };
          const obtained = pickupRes.obtained ?? 0;
          if (pickupRes.effects !== FX.UNKNOWN && obtained > 0 && !pickupRes.collected &&
              otherSelfCollectQty > 0 && obtained <= otherSelfCollectQty) {
            return {
              status: 'blocked',
              reached: false,
              collected: false,
              pos: pickupRes.pos ?? xyz(bot.entity.position),
              distance: null,
              edits,
              timing: timing(),
              effects: pickupRes.effects,
              dispatch: dropDispatch,
              ...(dropDispatch === 'notSent' && { wholeCallNotSent: true }),
              reason: 'drop_vanished',
              ...(initName ? { inventoryDelta: { item: initName, delta: obtained } } : (pickupRes.inventoryDelta ? { inventoryDelta: pickupRes.inventoryDelta } : {})),
            };
          }
          return {
            status: pickupRes.status,
            reached: Boolean(pickupRes.reached || pickupRes.status === 'ok'),
            collected: Boolean(pickupRes.collected),
            ...(pickupRes.collectedByOther ? { collectedByOther: true } : {}),
            ...(obtained > 0 ? { obtained } : {}),
            pos: pickupRes.pos ?? xyz(bot.entity.position),
            distance: pickupRes.status === 'ok' ? 0 : null,
            edits,
            timing: timing(),
            effects: pickupRes.effects ?? FX.CONFIRMED,
            dispatch: dropDispatch,
            ...(dropDispatch === 'notSent' && pickupRes.status === 'blocked' && { wholeCallNotSent: true }),
            ...(pickupRes.reason ? { reason: pickupRes.reason } : {}),
            ...(pickupRes.inventoryDelta ? { inventoryDelta: pickupRes.inventoryDelta } : {}),
          };
        } else {
          goal = Goals.entityBand(() => {
            const live = bot.entities?.[eid];
            return live && live.isValid !== false ? live : null;
          }, driver.terrain(), { min: 0, max: Math.max(0.5, asFiniteNumber(args.range) ?? 1.5), visible: false, combat: Boolean(args.combat) });
        }
      } else if (args.awayFrom) {
        const away = args.awayFrom as Vec3Like;
        const ctxReflexIntent = asRecord(ctx?.reflexIntent);
        const preferredIdRaw = ctx?.targetId ?? ctxReflexIntent?.targetId ?? args.targetId ?? null;
        const preferredId = typeof preferredIdRaw === 'number' || typeof preferredIdRaw === 'string' ? preferredIdRaw : null;
        let target: EntityLike | null = (preferredId != null && bot.entities?.[preferredId]?.position && bot.entities[preferredId].isValid !== false)
          ? bot.entities[preferredId]
          : null;
        if (!target) {
          let bestDist = 2.5;
          for (const e of Object.values(bot.entities ?? {})) {
            if (!e || e === bot.entity || !e.position || e.isValid === false) continue;
            const d = distance(e.position, away);
            if (d <= bestDist) { bestDist = d; target = e; }
          }
        }
        const intent = op.isReflex ? driver.reflexContext('mc.move', args, op) : null;
        const rawRangedOrigins = op.isReflex ? (ctx.rangedOrigins ?? ctxReflexIntent?.rangedOrigins ?? intent?.rangedOrigins) : null;
        const rangedOrigins = asArray(rawRangedOrigins);
        const preferCover = Boolean(op.isReflex && (ctx.preferCover || ctxReflexIntent?.preferCover || intent?.preferCover || rangedOrigins?.length));
        const radius = asFiniteNumber(args.distance) ?? 8;
        const startDistance = distance(bot.entity.position, target?.position ?? away);
        // An exposed bot already outside the minimum still needs cover or progress away.
        const exposedRadius = rangedOrigins?.length && startDistance >= radius ? startDistance + 1 : radius;
        const retreatOpts: RetreatFromOptions = preferCover
          ? { preferCover: true, rangedOrigins: (rangedOrigins ?? undefined) as readonly GoalEntityOrPos[] | undefined, exposedRadius, terrain: driver.terrain() }
          : {};
        goal = Goals.retreatFrom(() => target && bot.entities?.[target.id] === target && target.isValid !== false ? target.position : away, radius, retreatOpts);
      } else {
        throw wholeNotSent(error(E.BAD_ARGUMENT, 'Move requires one of { to, near, entityId, awayFrom, work, surface, level, overland }.', undefined));
      }

      const ctxReflexIntent = asRecord(ctx?.reflexIntent);
      const bypassWorkLeash = Boolean(ctx?.bypassWorkLeash || ctxReflexIntent?.bypassWorkLeash);
      let leash = (args.leash ?? ctx?.leash ?? null) as GoalLeash | null;
      if (!leash && op.isReflex && (goal.kind === 'retreat' || bypassWorkLeash)) {
        if (bypassWorkLeash) {
          const base = asRecord(driver.autonomy?.getAnchor?.(ANCHOR_KINDS.BASE));
          if (base && (base.dimension == null || base.dimension === bot.game.dimension) &&
              ((base.worldProfile ?? base.profile) == null || (base.worldProfile ?? base.profile) === driver.profile.name)) {
            leash = base as GoalLeash;
          }
        } else {
          leash = driver.activeLeash(bot) as GoalLeash | null;
        }
      }
      const buildGoal = (gArgs: JourneyMoveArgs): MoveGoal => {
        if (gArgs.work) return Goals.work(gArgs.work as WorkGoalArgs, routeMode);
        if (gArgs.surface) return Goals.surface(gArgs.surface);
        if (gArgs.level) return Goals.level(gArgs.level);
        if (gArgs.overland) return Goals.overland(gArgs.overland);
        if (gArgs.to) return Goals.within(gArgs.to, asFiniteNumber(gArgs.range) ?? 1.5);
        if (gArgs.near) return Goals.approach(gArgs.near as GoalVec3, asFiniteNumber(gArgs.range) ?? 3, driver.terrain());
        return goal;
      };
      const ctxGetReflexPausedMs = typeof ctx.getReflexPausedMs === 'function'
        ? (ctx.getReflexPausedMs as () => number)
        : undefined;
      const ctxIsReflexPaused = typeof ctx.isReflexPaused === 'function'
        ? (ctx.isReflexPaused as () => boolean)
        : undefined;
      const getReflexPausedMs = () => {
        if (ctxGetReflexPausedMs) return ctxGetReflexPausedMs();
        const raw = asFiniteNumber(ctx.reflexPausedMs);
        return raw ?? 0;
      };
      const wrapLeash = (g: MoveGoal): MoveGoal => (leash && !goalLeash(g) ? Goals.withLeash(g, leash) : g);
      let r: NavResultLike;
      try {
        const hasLegBoundary = typeof ctx.onLegBoundary === 'function';
        if (!hazard && !args.work && !args.entityId && !args.awayFrom && shouldOrchestrateJourney(args, startPos, { hasLegBoundary })) {
          const orch = new JourneyOrchestrator({
            getPos: () => (bot.entity?.position ? xyz(bot.entity.position) : null),
            getEpoch: () => driver.epoch,
            getTerrain: () => driver.terrain(),
            getPausedMs: getReflexPausedMs,
            runLeg: async (legArgs: JourneyMoveArgs, legCtx: JourneyLegContext) => {
              const legMaxBreak = asFiniteNumber(legArgs.maxBreak);
              const legMaxPlace = asFiniteNumber(legArgs.maxPlace);
              const legSpec = { ...spec, maxBreak: Math.min(spec.maxBreak, legMaxBreak ?? spec.maxBreak), maxPlace: Math.min(spec.maxPlace, legMaxPlace ?? spec.maxPlace) };
              const legGoal = wrapLeash(buildGoal(legArgs));
              return driver.runNavigation(legGoal, legSpec, deriveOperationContext(op, {
                timeoutMs: legCtx.timeoutMs,
                getReflexPausedMs,
                ...(legCtx.recentVisits ? { recentVisits: legCtx.recentVisits } : {}),
                ...(ctxIsReflexPaused ? { isReflexPaused: ctxIsReflexPaused } : {}),
              }));
            },
          });
          const onLegBoundary = typeof ctx.onLegBoundary === 'function'
            ? (ctx.onLegBoundary as JourneyContextLike['onLegBoundary'])
            : undefined;
          r = (await orch.execute({ ...args, route: routeMode, maxBreak: spec.maxBreak, maxPlace: spec.maxPlace }, {
            epoch: op.epoch, signal: op.signal,
            softYieldSignal: op.softYieldSignal instanceof AbortSignal ? op.softYieldSignal : undefined,
            ...(onLegBoundary ? { onLegBoundary } : {}),
          })) as NavResultLike;
        } else {
          const boundedGoal = wrapLeash(goal);
          const levelRec = asRecord(args.level);
          const destRef = asRecord(args.to ?? args.near ?? levelRec?.near ?? args.overland ?? null);
          const destX = asFiniteNumber(destRef?.x) ?? startPos.x;
          const destZ = asFiniteNumber(destRef?.z) ?? startPos.z;
          // An estimated ascent sets the time budget, never a required relay altitude.
          const destY = asFiniteNumber(args.surface && 'guideY' in goal ? goal.guideY?.(startPos, driver.terrain?.()) : destRef?.y);
          const levelY = asFiniteNumber(levelRec?.y);
          const dh = destRef && startPos ? Math.hypot(destX - startPos.x, destZ - startPos.z) : 0;
          const dv = destY !== null && startPos ? Math.abs(destY - startPos.y) : (levelY !== null && startPos ? Math.abs(levelY - startPos.y) : 0);
          const defaultTimeout = hazard ? 4000 : (args.to || args.level || args.surface || args.overland ? estimateJourneyTimeoutMs(dh, dv) : 30000);
          r = (await driver.runNavigation(boundedGoal, spec, deriveOperationContext(op, {
            timeoutMs: asFiniteNumber(args.timeoutMs) ?? defaultTimeout,
            getReflexPausedMs,
            ...(ctxIsReflexPaused ? { isReflexPaused: ctxIsReflexPaused } : {}),
          }))) as NavResultLike;
        }
      } catch (navErr) {
        if (!op.signal.aborted) throw navErr;
        const abort = abortReason(op.signal);
        const abortDetails = asRecord(abort.details);
        if (abortDetails?.reason !== 'paused_by_reflex') throw navErr;
        const mutRec = asMutationRecord(op.mutationRecord);
        const curPos = bot.entity?.position ? xyz(bot.entity.position) : startPos;
        const navErrDetails = asRecord(asRecord(navErr)?.details);
        const hadEdits = Boolean(mutRec?.hasConfirmedMutation?.());
        const uncertain = Boolean(mutRec?.hasPendingMutation?.() || navErrDetails?.effects === FX.UNKNOWN);
        mutRec?.recordObservedPose?.(curPos);
        throw new ContractError(abort.code, abort.message, {
          hint: abort.hint,
          details: {
            ...abortDetails,
            status: uncertain ? 'unconfirmed' : hadEdits ? 'partial' : 'blocked',
            reached: false,
            reason: 'paused_by_reflex',
            pos: curPos,
            edits: { broken: 0, placed: 0 },
            dispatch: hadEdits || uncertain ? 'sent' : 'notSent',
            effects: uncertain ? FX.UNKNOWN : hadEdits ? FX.PARTIAL : FX.CONFIRMED,
            hasPendingMutation: uncertain,
            timing: timing(),
          },
        });
      }
      const mutationRecord = asMutationRecord(op.mutationRecord);
      const pos = r.pos ?? xyz(bot.entity.position), edits = r.edits ?? { broken: 0, placed: 0 };
      const hadEdits = Boolean(edits.broken || edits.placed || edits.opened || mutationRecord?.hasConfirmedMutation?.());
      const uncertain = Boolean(r.pendingWrite || r.effects === FX.UNKNOWN || mutationRecord?.hasPendingMutation?.());
      const hadMotion = distance(startPos, pos) >= 0.05;
      const dispatched = Boolean(hadEdits || uncertain || op._dispatched || r.dispatched || (r.inputsSent ?? 0) > 0 || hadMotion);
      const dispatch = dispatched ? 'sent' : 'notSent';
      const effects = uncertain ? FX.UNKNOWN : !hadEdits && (!hadMotion || r.reason === 'interrupted') ? FX.CONFIRMED
        : r.effects ?? (hadEdits && !r.reached ? FX.PARTIAL : FX.CONFIRMED);
      const evidence = {
        pos, edits, dispatch, effects,
        ...(r.pendingWrite ? { pendingWrite: r.pendingWrite } : {}), timing: r.timing ?? timing(),
      };
      op._mutated = Boolean(op._mutated) || hadEdits;
      mutationRecord?.recordObservedPose?.(pos);
      mutationRecord?.recordEdits?.(edits);
      try { guard(); }
      catch (err) {
        if (!op.signal.aborted) throw err;
        const abort = abortReason(op.signal);
        const abortDetails = asRecord(abort.details) ?? {};
        const isReflexPause = abortDetails.reason === 'paused_by_reflex';
        const pauseDispatch = isReflexPause && !hadEdits && !uncertain ? 'notSent' : evidence.dispatch;
        throw new ContractError(abort.code, abort.message, {
          hint: abort.hint, details: {
            ...abortDetails,
            ...evidence,
            status: uncertain ? 'unconfirmed' : hadEdits && !r.reached ? 'partial' : 'blocked',
            reached: Boolean(r.reached),
            dispatch: pauseDispatch,
            hasPendingMutation: uncertain,
            effects: uncertain ? FX.UNKNOWN : hadEdits && !r.reached ? FX.PARTIAL : FX.CONFIRMED,
          },
        });
      }
      if (hazard) {
        const current = driver.currentHazard();
        if (current && FATAL_HAZARDS.has(current) && current !== hazard) throw switchedHazard(hazard, current);
        if (r.vitalOutcome === 'no_op' || r.ascentProgress) return { ...r, timing: evidence.timing };
        const motion = new Locomotion({ t: driver.terrain(), bot, source: driver });
        if (current || (hazard === 'drowning' && !motion.t.breathable(motion.eye()))) {
          throw new ContractError(E.NO_PATH, 'Vital escape has not reached safety.', { details: { reason: 'no_escape', hazard } });
        }
        if (!r.reached && r.reason === 'hazard_changed') return {
          ...r, timing: evidence.timing, status: 'blocked', partial: false, effects: FX.CONFIRMED,
          dispatch: 'notSent', wholeCallNotSent: true, vitalOutcome: 'no_op',
        };
      }
      const meta = {
        ...(r.vitalOutcome !== undefined && { vitalOutcome: r.vitalOutcome }),
        ...(r.exitKey !== undefined && { exitKey: r.exitKey }),
        ...(r.diagnosis !== undefined && { diagnosis: r.diagnosis }),
        ...(r.frontier !== undefined && { frontier: r.frontier }),
        ...(r.retryOn !== undefined && { retryOn: r.retryOn }),
        ...(args.work ? { selected: r.reached ? r.selected : null, coveredIds: r.coveredIds ?? [] } : {}),
      };
      if (!r.reached || uncertain) {
        return {
          status: uncertain ? 'unconfirmed' : hadEdits ? 'partial' : 'blocked',
          reached: false,
          ...evidence,
          distance: r.distance ?? null,
          ...(dispatch === 'notSent' && { wholeCallNotSent: true }),
          reason: r.reason ?? (uncertain ? 'unconfirmed_edit' : 'no_path'),
          ...meta,
        };
      }
      return {
        status: 'ok',
        reached: true,
        ...evidence,
        distance: r.distance ?? 0,
        ...meta,
      };
    } finally {
      if (
        keepShieldInCombat &&
        op.isReflex &&
        !s.combat &&
        driver.session === s &&
        driver.epoch === op.epoch &&
        !s.ended &&
        (s.shieldRaised || driver._activeHold?.itemName === 'shield')
      ) {
        let stillThreatened = false;
        try {
          if (bot.entity?.position) {
            const now = Date.now();
            const recent = driver.recentAttackers?.(s, bot, now);
            const ts = driver.computeThreatSample?.(s, bot, now, { radius: 24, checkSight: true });
            const projectiles = asArray(ts?.projectiles) ?? [];
            const threats = asArray<UnknownRecord>(ts?.threats) ?? [];
            stillThreatened = Boolean(
              projectiles.length > 0 ||
              threats.some((th) => Boolean(th.hasLineOfSight || th.fusing || (typeof th.id === 'number' && recent?.has?.(th.id)))),
            );
          }
        } catch {
          stillThreatened = false;
        }
        if (!stillThreatened) {
          driver._releaseActiveHold(s, bot);
        }
      }
    }
  }, 'mc.move', opTarget);
}
