import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../contracts/index.js';
import { deriveOperationContext } from '../action-txn.js';
import { ANCHOR_KINDS, FATAL_HAZARDS } from '../autonomy-stack.js';
import { shouldKeepShieldOnMove } from '../autonomy/combat-arbitration.js';
import { Goals, JourneyOrchestrator, Locomotion, estimateJourneyTimeoutMs, routeSpec, shouldOrchestrateJourney } from '../navigation/index.js';
import { distance } from '../navigation/terrain.js';
import { safeDroppedItem } from '../inventory/player-slots.js';
import { OFFHAND_SLOT } from '../inventory/capacity.js';
import { abortReason, error, switchedHazard, wholeNotSent, xyz } from '../world/driver-helpers.js';
import type { MineflayerDriverHost } from '../driver-types.js';

export function executeMove(
  driver: MineflayerDriverHost,
  args: Record<string, any> = {},
  ctx: Record<string, any> = {},
) {
  return driver.operation(ctx, async (op: any) => {
    const { bot, guard } = op;
    op._trackMutationOnly = true;
    const started = performance.now(), firstInput = op.markFirstInput;
    let searchMs = 0, firstInputMs: number | null = null;
    op.markFirstInput = () => {
      firstInputMs ??= performance.now() - started;
      firstInput?.();
    };
    op.recordNavigationTiming = (t: any) => { searchMs += t?.searchMs ?? 0; };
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
      ctx,
      hasOffhandShield: driver.ledger.item(OFFHAND_SLOT)?.name === 'shield' || bot.inventory?.slots?.[OFFHAND_SLOT]?.name === 'shield',
      shieldActive: Boolean(s.shieldRaised || driver._activeHold?.itemName === 'shield'),
    });
    if (!keepShieldInCombat && (s.shieldRaised || driver._activeHold?.itemName === 'shield')) {
      driver._releaseActiveHold(s, bot);
    }
    try {
      if (op.isReflex && args.entityId != null && s.excludedDropIds?.has(args.entityId)) {
        return { status: 'blocked', reached: false, pos: startPos, distance: null, edits: { broken: 0, placed: 0 }, effects: FX.CONFIRMED, dispatch: 'notSent', wholeCallNotSent: true, reason: 'excluded_drop', timing: timing() };
      }
      const hazard = op.isReflex && op.reflexHazard;
      const routeMode = hazard ? 'safe' : (args.route ?? 'wilderness');
      const spec = routeMode === 'safe'
        ? {
            mode: 'safe', maxBreak: hazard ? 0 : args.maxBreak ?? 0, maxPlace: hazard ? 0 : args.maxPlace ?? 0,
            ...(hazard && { allowOpenDoors: false }),
            ...(!hazard && args.allowParkour !== undefined && { allowParkour: args.allowParkour }),
            ...(!hazard && args.allowLongParkour !== undefined && { allowLongParkour: args.allowLongParkour }),
          }
        : {
            ...routeSpec('wilderness'),
            ...(args.maxBreak !== undefined && { maxBreak: args.maxBreak }),
            ...(args.maxPlace !== undefined && { maxPlace: args.maxPlace }),
            ...(args.allowParkour !== undefined && { allowParkour: args.allowParkour }),
            ...(args.allowLongParkour !== undefined && { allowLongParkour: args.allowLongParkour }),
            ...(args.allowBridge !== undefined && { allowBridge: args.allowBridge }),
            ...(args.allowPillar !== undefined && { allowPillar: args.allowPillar }),
          };

      let goal: any;
      if (hazard) {
        goal = Goals.escape(hazard);
        const motion = new Locomotion({ t: driver.terrain(), bot, source: driver });
        const sample = !s.ended && s.gate?.done && bot.health > 0 ? driver._sampleReflexMotion(motion) : null;
        if (sample?.hazard === hazard) {
          const intent = driver.reflexContext('mc.move', args, deriveOperationContext(op, { reflexHazard: hazard }));
          if (intent?.exitKey || hazard === 'drowning') {
            const plans = driver.vitalExits(motion, hazard, sample.breath);
            const vitalPlan = intent?.exitKey ? plans.find((x: any) => x.exitKey === intent.exitKey) : (plans.find((x: any) => !x.requiresDig) ?? plans[0]);
            if (!vitalPlan && intent?.exitKey) {
              throw new ContractError(E.NO_PATH, 'The selected vital exit is no longer traversable.', { details: { reason: 'exit_changed', hazard } });
            }
            if (vitalPlan) goal = { ...goal, vitalPlan };
          }
        }
      } else if (args.work) {
        goal = Goals.work(args.work, routeMode);
      } else if (args.surface) {
        goal = Goals.surface(args.surface);
      } else if (args.level) {
        goal = Goals.level(args.level);
      } else if (args.overland) {
        goal = Goals.overland(args.overland);
      } else if (args.to) {
        goal = Goals.within(args.to, args.range ?? 1.5);
      } else if (args.near) {
        goal = Goals.approach(args.near, args.range ?? 3, driver.terrain());
      } else if (args.entityId != null) {
        const eid = args.entityId, entity = bot.entities?.[eid];
        if (!entity || entity.isValid === false || !entity.position) {
          return { status: 'blocked', reached: false, pos: startPos, distance: null, edits: { broken: 0, placed: 0 }, effects: FX.CONFIRMED, dispatch: 'notSent', wholeCallNotSent: true, reason: 'target_missing', timing: timing() };
        }
        if (entity.name === 'item') {
          const initialDrop = safeDroppedItem(bot, entity) ?? s.trackedDrops?.get(eid) ?? null;
          const initName = initialDrop?.name ?? initialDrop?.item ?? null;
          const intent = op.isReflex ? driver.reflexContext('mc.move', args, op) : null;
          const idle = intent?.ruleId === 'idle_pickup';
          const spawnKey = s.entitySpawnKeys.get(eid) ?? s.trackedDrops.get(eid)?.spawnSeq ?? eid;
          if (idle && (spawnKey !== intent.dropSpawnKey || initName !== intent.item)) {
            return {
              status: 'blocked', reached: false, collected: false, pos: startPos, effects: FX.CONFIRMED,
              dispatch: 'notSent', wholeCallNotSent: true, reason: 'target_changed', timing: timing(),
            };
          }
          let otherSelfCollectQty = 0;
          const trackCollect = (pkt: any) => {
            if (pkt?.collectorEntityId === bot.entity?.id && pkt?.collectedEntityId !== eid) {
              otherSelfCollectQty += Math.max(1, pkt.pickupItemCount ?? 1);
            }
          };
          bot._client?.on?.('collect', trackCollect);
          let pickupRes;
          try {
            const dropLeash = args.leash ?? ctx?.leash ?? null;
            pickupRes = await driver.pickupController.pickup({
              entityId: eid, idle,
              timeoutMs: args.timeoutMs ?? 3000,
              routeSpec: {
                ...spec,
                ...(dropLeash ? { leash: dropLeash } : {}),
              },
            }, op);
          } finally {
            bot._client?.off?.('collect', trackCollect);
          }
          const dropDispatch = pickupRes.dispatch;
          const edits = pickupRes.edits ?? { broken: 0, placed: 0 };
          if (pickupRes.effects !== FX.UNKNOWN && pickupRes.obtained > 0 && !pickupRes.collected &&
              otherSelfCollectQty > 0 && pickupRes.obtained <= otherSelfCollectQty) {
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
              ...(initName ? { inventoryDelta: { item: initName, delta: pickupRes.obtained } } : (pickupRes.inventoryDelta ? { inventoryDelta: pickupRes.inventoryDelta } : {})),
            };
          }
          return {
            status: pickupRes.status,
            reached: Boolean(pickupRes.reached || pickupRes.status === 'ok'),
            collected: Boolean(pickupRes.collected),
            ...(pickupRes.collectedByOther ? { collectedByOther: true } : {}),
            ...(pickupRes.obtained > 0 ? { obtained: pickupRes.obtained } : {}),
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
          }, driver.terrain(), { min: 0, max: Math.max(0.5, args.range ?? 1.5), visible: false, combat: Boolean(args.combat) });
        }
      } else if (args.awayFrom) {
        const away = args.awayFrom;
        const preferredId = ctx?.targetId ?? ctx?.reflexIntent?.targetId ?? args.targetId ?? null;
        let target = (preferredId != null && bot.entities?.[preferredId]?.position && bot.entities[preferredId].isValid !== false)
          ? bot.entities[preferredId]
          : null;
        if (!target) {
          let bestDist = 2.5;
          for (const e of Object.values(bot.entities ?? {}) as any[]) {
            if (!e || e === bot.entity || !e.position || e.isValid === false) continue;
            const d = distance(e.position, away);
            if (d <= bestDist) { bestDist = d; target = e; }
          }
        }
        const intent = op.isReflex ? driver.reflexContext('mc.move', args, op) : null;
        const rangedOrigins = op.isReflex ? ctx.rangedOrigins ?? ctx.reflexIntent?.rangedOrigins ?? intent?.rangedOrigins : null;
        const preferCover = op.isReflex && (ctx.preferCover || ctx.reflexIntent?.preferCover || intent?.preferCover || rangedOrigins?.length);
        const radius = args.distance ?? 8;
        const startDistance = distance(bot.entity.position, target?.position ?? away);
        // An exposed bot already outside the minimum still needs cover or progress away.
        const exposedRadius = rangedOrigins?.length && startDistance >= radius ? startDistance + 1 : radius;
        const retreatOpts = preferCover ? { preferCover: true, rangedOrigins, exposedRadius, terrain: driver.terrain() } : {};
        goal = Goals.retreatFrom(() => target && bot.entities?.[target.id] === target && target.isValid !== false ? target.position : away, radius, retreatOpts);
      } else {
        throw wholeNotSent(error(E.BAD_ARGUMENT, 'Move requires one of { to, near, entityId, awayFrom, work, surface, level, overland }.', undefined));
      }

      const bypassWorkLeash = Boolean(ctx?.bypassWorkLeash || ctx?.reflexIntent?.bypassWorkLeash);
      let leash = args.leash ?? ctx?.leash ?? null;
      if (!leash && op.isReflex && (goal.kind === 'retreat' || bypassWorkLeash)) {
        if (bypassWorkLeash) {
          const base = driver.autonomy?.getAnchor?.(ANCHOR_KINDS.BASE);
          if (base && (base.dimension == null || base.dimension === bot.game.dimension) &&
              ((base.worldProfile ?? base.profile) == null || (base.worldProfile ?? base.profile) === driver.profile.name)) {
            leash = base;
          }
        } else {
          leash = driver.activeLeash(bot);
        }
      }
      const buildGoal = (gArgs: Record<string, any>) => {
        if (gArgs.work) return Goals.work(gArgs.work, routeMode);
        if (gArgs.surface) return Goals.surface(gArgs.surface);
        if (gArgs.level) return Goals.level(gArgs.level);
        if (gArgs.overland) return Goals.overland(gArgs.overland);
        if (gArgs.to) return Goals.within(gArgs.to, gArgs.range ?? 1.5);
        if (gArgs.near) return Goals.approach(gArgs.near, gArgs.range ?? 3, driver.terrain());
        return goal;
      };
      const wrapLeash = (g: any) => (leash && !g.leash ? Goals.withLeash(g, leash) : g);
      let r: any;
      if (!hazard && !args.work && !args.entityId && !args.awayFrom && shouldOrchestrateJourney(args, startPos)) {
        const orch = new JourneyOrchestrator({
          getPos: () => (bot.entity?.position ? xyz(bot.entity.position) : null),
          getEpoch: () => driver.epoch,
          getTerrain: () => driver.terrain(),
          runLeg: async (legArgs, legCtx) => {
            const legSpec = { ...spec, maxBreak: Math.min(spec.maxBreak, legArgs.maxBreak ?? spec.maxBreak), maxPlace: Math.min(spec.maxPlace, legArgs.maxPlace ?? spec.maxPlace) };
            const legGoal = wrapLeash(buildGoal(legArgs));
            return driver.runNavigation(legGoal, legSpec, deriveOperationContext(op, { timeoutMs: legCtx.timeoutMs }));
          },
        });
        r = await orch.execute({ ...args, route: routeMode, maxBreak: spec.maxBreak, maxPlace: spec.maxPlace }, { epoch: driver.epoch, signal: op.signal });
      } else {
        const boundedGoal = wrapLeash(goal);
        const destRef = args.to ?? args.near ?? args.level?.near ?? args.overland ?? null;
        const dh = destRef && startPos ? Math.hypot((destRef.x ?? startPos.x) - startPos.x, (destRef.z ?? startPos.z) - startPos.z) : 0;
        const dv = destRef && Number.isFinite(destRef.y) && startPos ? Math.abs(destRef.y - startPos.y) : (args.level && startPos ? Math.abs(args.level.y - startPos.y) : 0);
        const defaultTimeout = hazard ? 4000 : (args.to || args.level || args.surface || args.overland ? estimateJourneyTimeoutMs(dh, dv) : 30000);
        r = await driver.runNavigation(boundedGoal, spec, deriveOperationContext(op, { timeoutMs: args.timeoutMs ?? defaultTimeout }));
      }
      const { mutationRecord } = op;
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
        ...(r.pendingWrite && { pendingWrite: r.pendingWrite }), timing: r.timing ?? timing(),
      };
      op._mutated ||= hadEdits;
      mutationRecord?.recordObservedPose?.(pos);
      mutationRecord?.recordEdits?.(edits);
      try { guard(); }
      catch (err) {
        if (!op.signal.aborted) throw err;
        const abort = abortReason(op.signal);
        throw new ContractError(abort.code, abort.message, {
          hint: abort.hint, details: {
            ...abort.details, ...evidence,
            effects: uncertain ? FX.UNKNOWN : hadEdits && !r.reached ? FX.PARTIAL : FX.CONFIRMED,
          },
        });
      }
      if (hazard) {
        const current = driver.currentHazard();
        if (FATAL_HAZARDS.has(current) && current !== hazard) throw switchedHazard(hazard, current);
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
        ...(r.diagnosis !== undefined && { diagnosis: r.diagnosis }),
        ...(r.frontier !== undefined && { frontier: r.frontier }),
        ...(r.retryOn !== undefined && { retryOn: r.retryOn }),
        ...(args.work && { selected: r.reached ? r.selected : null, coveredIds: r.coveredIds ?? [] }),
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
            stillThreatened = Boolean(
              (ts?.projectiles?.length ?? 0) > 0 ||
              (ts?.threats ?? []).some((th: any) => th.hasLineOfSight || th.fusing || recent?.has?.(th.id)),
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
  }, 'mc.move', args.work?.targets[0] ?? args.to ?? args.near);
}
