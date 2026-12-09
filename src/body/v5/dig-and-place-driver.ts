import type { DriverOperationHandle, MineflayerDriverHost } from '../driver-types.js';
import type { EquipExecutor } from './equip-executor.js';
import type { DriverReflexObserver } from '../reflex/driver-reflex-observer.js';
import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../contracts/index.js';
import { deriveOperationContext } from '../action-txn.js';
import { notSent, type MutationRecordLike } from '../placement-verifier.js';
import { cell, key } from '../navigation/terrain.js';
import { clientChannel } from '../protocol/protocol-adapter.js';
import {
  abortReason,
  changedDigTarget,
  dispatchInput,
  error,
  normalize,
  preserveOrAnnotateAbort,
  vec,
  xyz,
} from '../world/driver-helpers.js';
import {
  asFiniteNumber,
  asRecord,
  errorCode,
  errorMessage,
  type BlockLike,
  type ConnectedMineflayerBotLike,
  type MineflayerBotLike,
  type OperationContextLike,
  type SlotItemLike,
  type UnknownRecord,
  type Vec3Like,
  type WorkHitLike,
} from '../protocol/types.js';
import {
  aimOnWire,
  asDigGeometry,
  placeHit,
  placementInput,
  poseOf,
  prepareJumpPlacement,
  preparePlacement,
  sendLookPacket,
  sendPlacement,
  waitOp,
  type DigBlockLike,
  type DigHitLike,
  type DigPlaceHost,
  type DigTerrainView,
  type DigVerifierLike,
  type GeometryMode,
  type MiningChoiceOptions,
  type MiningChoiceResult,
  type TerrainCellDesc,
  type WitnessOutcome,
  type WitnessRecord,
} from './placement-driver.js';
import {
  approachBlock,
  compatibleDigTarget,
  coupledDigCells,
  handSlot,
  miningChoice,
  missingPick,
  prepareMining,
  quoteDigTarget,
  readAuthoritativeItems,
  resolveBlockDropNames,
  workWitness,
} from './dig-helpers.js';

export type { DigHitLike };

export class DigAndPlaceDriver {
  readonly driver: MineflayerDriverHost;
  readonly equipExecutor?: EquipExecutor;
  readonly reflexObserver?: DriverReflexObserver;
  readonly #host: DigPlaceHost;

  constructor(driver: MineflayerDriverHost, equipExecutor?: EquipExecutor, reflexObserver?: DriverReflexObserver) {
    this.driver = driver;
    this.equipExecutor = equipExecutor;
    this.reflexObserver = reflexObserver;
    this.#host = {
      driver: this.driver,
      getItems: (bot, start, end) => this.getItems(bot, start, end),
      getDropNames: (name, item) => this.getDropNames(name, item),
      equipItemForDig: (item, op) => this.equipItemForDig(item, op),
      unequipHandForDig: (op) => this.unequipHandForDig(op),
      getAirSupply: (bot) => this.getAirSupply(bot),
      getOxygenLevel: () => this.getOxygenLevel(),
    };
  }

  private getItems(bot: ConnectedMineflayerBotLike, start = 9, end = 46): SlotItemLike[] {
    return (typeof this.driver.authoritativeItems === 'function'
      ? this.driver.authoritativeItems(bot, start, end)
      : readAuthoritativeItems(this.driver.ledger, bot, start, end)) as SlotItemLike[];
  }

  private getDropNames(name: string, item: unknown): Set<string> {
    return typeof this.driver.dropNames === 'function'
      ? this.driver.dropNames(name, item)
      : resolveBlockDropNames(this.driver.data?.blockLoot, name, item);
  }

  private equipItemForDig(item: SlotItemLike, op: DriverOperationHandle) {
    return this.equipExecutor ? this.equipExecutor.equip(item, op) : this.driver.equip(item, op);
  }

  private unequipHandForDig(op: DriverOperationHandle) {
    return this.equipExecutor ? this.equipExecutor.unequipHand(op) : this.driver._unequipHand(op);
  }

  private recordAnchor(session: Parameters<DriverReflexObserver['recordForegroundAnchor']>[0], bot: MineflayerBotLike, opts: UnknownRecord) {
    if (this.reflexObserver) this.reflexObserver.recordForegroundAnchor(session, bot, opts);
    else this.driver.recordForegroundAnchor?.(session, bot, opts);
  }

  private getAirSupply(bot: ConnectedMineflayerBotLike): number | null | undefined {
    return this.reflexObserver ? this.reflexObserver.ownAirSupply(bot) : this.driver.ownAirSupply?.(bot);
  }

  private getOxygenLevel(): number | null | undefined {
    return this.reflexObserver ? this.reflexObserver.ownOxygenLevel() : this.driver.ownOxygenLevel?.();
  }

  miningChoice(
    block: DigBlockLike | null | undefined,
    ctx: { bot?: MineflayerBotLike },
    opts: MiningChoiceOptions = {},
  ): MiningChoiceResult {
    return miningChoice(this.#host, block, ctx, opts);
  }

  missingPick(name: string) {
    return missingPick(name);
  }

  workHit(mode: string, pos: Vec3Like, bot: MineflayerBotLike, opts?: UnknownRecord): DigHitLike | null {
    return asDigGeometry(this.driver.geometry()).hit(mode as GeometryMode, poseOf(bot), pos, opts);
  }

  sendLookPacket(yaw: number, pitch: number, op: OperationContextLike): void {
    sendLookPacket(yaw, pitch, op);
  }

  aimOnWire(
    point: Vec3Like,
    op: DriverOperationHandle,
    hints: { yawHint?: number; pitchHint?: number } = {},
  ): Promise<void> {
    return aimOnWire(point, op, hints);
  }

  placeHit(
    pos: Vec3Like,
    bot: MineflayerBotLike | { entity?: { position?: Vec3Like; eyeHeight?: number; width?: number; height?: number; [key: string]: unknown } | null },
    allowSupport?: (target: Vec3Like, support: Vec3Like) => boolean,
    sneaking?: boolean,
    witness?: DigHitLike | null,
    options: UnknownRecord = {},
  ): DigHitLike | null {
    return placeHit(this.driver, pos, bot, allowSupport, sneaking, witness, options);
  }

  prepareJumpPlacement(
    op: DriverOperationHandle,
    hit: DigHitLike | WorkHitLike | null | undefined,
    options: UnknownRecord = {},
  ): Promise<DigHitLike & { hit?: DigHitLike }> {
    return prepareJumpPlacement(this.#host, op, hit, options);
  }

  preparePlacement(packet: UnknownRecord, ctx?: OperationContextLike) {
    return preparePlacement(this.#host, packet, ctx);
  }

  placementInput(packet: UnknownRecord, ctx: OperationContextLike): () => unknown {
    return placementInput(this.driver, packet, ctx);
  }

  sendPlacement(packet: UnknownRecord, ctx: OperationContextLike) {
    return sendPlacement(this.driver, packet, ctx);
  }

  workWitness(
    mode: GeometryMode,
    pos: Vec3Like,
    bot: ConnectedMineflayerBotLike,
    block: BlockLike,
    opts: { view?: DigTerrainView; prior?: WitnessRecord; recheck?: boolean } = {},
  ): WitnessOutcome {
    return workWitness(this.driver, mode, pos, bot, block, opts);
  }

  approachBlock(
    pos: Vec3Like,
    name: string,
    op: DriverOperationHandle,
    opts: {
      mode?: GeometryMode;
      exclude?: Set<string>;
      accept?: ((b: BlockLike | TerrainCellDesc | null) => boolean | WitnessOutcome | null | undefined) | null;
      direct?: boolean;
    } = {},
  ): Promise<WitnessOutcome> {
    return approachBlock(this.driver, pos, name, op, opts);
  }

  async pickup(opts: UnknownRecord = {}, op: OperationContextLike = {}): Promise<UnknownRecord> {
    const pickupFn = this.driver.pickupController?.pickup;
    if (typeof pickupFn !== 'function') {
      throw error(E.BODY_BUSY, 'Pickup controller is unavailable.', undefined);
    }
    return (await pickupFn.call(this.driver.pickupController, opts ?? {}, op ?? {})) as UnknownRecord;
  }

  coupledDigCells(block: BlockLike | null | undefined, pos: Vec3Like): Vec3Like[] {
    return coupledDigCells(this.driver, block, pos);
  }

  async cutBlock(
    target: DigBlockLike,
    pos: Vec3Like,
    opArg: DriverOperationHandle | OperationContextLike,
    authorize: (cellPos: Vec3Like) => void,
    verifier: DigVerifierLike,
    {
      requirePick = false,
      requireHarvestTool = false,
      requireDrops = false,
      harvestToolNames = null,
      expectedBlock,
      witness,
      afterBreak,
    }: {
      requirePick?: boolean;
      requireHarvestTool?: boolean;
      requireDrops?: boolean;
      harvestToolNames?: Set<string> | null;
      expectedBlock?: string | null;
      witness?: WitnessRecord;
      afterBreak?: () => (() => unknown) | undefined;
    } = {},
  ) {
    const op = opArg as DriverOperationHandle;
    const { bot, guard, signal } = op;
    const softYieldSignal = op.softYieldSignal instanceof AbortSignal ? op.softYieldSignal : null;
    const checkTarget = (): DigBlockLike => {
      guard();
      const live = this.driver.rawBlock(pos) as DigBlockLike | null;
      const changed = changedDigTarget(live, expectedBlock);
      if (changed || !live) throw notSent(new ContractError(E.OUT_OF_REACH, 'Dig target changed.', {
        details: { reason: changed ?? 'target_changed', block: live?.name ?? null },
      }));
      if (live.name === target.name && live.stateId === target.stateId) return live;
      const compat = compatibleDigTarget(this.#host, target, live, op, { requirePick, requireHarvestTool, requireDrops, harvestToolNames });
      if (!compat.ok || !compat.live) {
        if (compat.reason === 'needs_tool') throw notSent(missingPick(live.name ?? target.name));
        throw notSent(new ContractError(E.OUT_OF_REACH, 'Dig target changed.', { details: { reason: compat.reason } }));
      }
      return compat.live;
    };
    const initialTarget = checkTarget();
    await prepareMining(this.#host, initialTarget, op, requirePick, requireDrops, requireHarvestTool, harvestToolNames);
    const readyTarget = checkTarget();
    const liveQuote = (block: DigBlockLike, view: DigTerrainView | undefined, verifiedHit: DigHitLike) => quoteDigTarget(this.#host, bot, pos, op, {
      view, block, verifiedHit, requirePick, requireHarvestTool, requireDrops, harvestToolNames, autoApproach: false,
      emergencyBreath: Boolean(op.isReflex && op.reflexHazard === 'drowning'),
    });
    const checkQuote = (quote: WitnessOutcome, block: BlockLike) => {
      if (quote.ok) return;
      if (quote.reason === 'write_fence') throw notSent(new ContractError(E.BODY_BUSY, 'Cell is write-fenced.', { details: { reason: 'write_fence', pos } }));
      if (quote.reason === 'needs_tool') throw notSent(missingPick(block.name));
      if (quote.reason && ['out_of_reach', 'occluded', 'no_approach_stance'].includes(quote.reason))
        throw notSent(new ContractError(E.OUT_OF_REACH, 'Cannot reach target from the actual stance.', {
          details: {
            reason: quote.reason, ...(quote.blockerPos && { blockerPos: quote.blockerPos }), ...(quote.occluderPos && { occluderPos: quote.occluderPos }),
          },
        }));
      throw notSent(new ContractError(E.BODY_BUSY, `Unsafe dig target (${quote.reason ?? 'unknown'}).`, { details: { pos, reason: quote.reason } }));
    };
    const ready = this.workWitness('dig', pos, bot, readyTarget, { prior: witness });
    checkQuote(ready, readyTarget);
    const hit = ready.witness!.hit;
    checkQuote(liveQuote(readyTarget, undefined, hit), readyTarget);
    if (softYieldSignal?.aborted) {
      throw notSent(error(E.INTERRUPTED, 'Dig yielded to owner.', {
        reason: 'yielded_to_owner',
        dispatch: 'notSent',
        wholeCallNotSent: true,
        effects: FX.CONFIRMED,
      }));
    }
    await waitOp(op, dispatchInput(op, () => bot.lookAt?.(vec(hit.point), true))); guard();
    const followup = afterBreak?.();
    const digKey = key(pos);
    let digKeyActive = false;
    let digSent = false;
    const activeSession = this.driver.session;
    const emergencyBreath = Boolean(op.isReflex && op.reflexHazard === 'drowning');
    const hasAquaAffinity = this.getItems(bot, 5, 6)[0]?.enchants?.some((e) => String(e?.name ?? '').includes('aqua_affinity')) ?? false;
    if (!op?.isReflex) this.recordAnchor(this.driver.session, bot, { targetPos: pos, itemNames: this.getDropNames(readyTarget.name, bot.heldItem), provisional: true });
    if (activeSession && !emergencyBreath) activeSession.buoyancyAllowedDuringDig = true;
    try {
      await verifier.verifyDig({
        epoch: this.driver.epoch, pos, prevStateId: readyTarget.stateId, signal,
        mutationRecord: (op.mutationRecord ?? null) as MutationRecordLike | null, beforeSend: () => {
          if (softYieldSignal?.aborted) {
            throw error(E.INTERRUPTED, 'Dig yielded to owner.', {
              reason: 'yielded_to_owner',
              dispatch: 'notSent',
              wholeCallNotSent: true,
              effects: FX.CONFIRMED,
            });
          }
          const live = checkTarget();
          const baseTerrain = this.driver.terrain();
          const view = baseTerrain.withoutWriteFences ? baseTerrain.withoutWriteFences(digKey) : baseTerrain;
          const reach = this.workWitness('dig', pos, bot, live, { view, prior: ready.witness, recheck: true });
          checkQuote(reach, live);
          checkQuote(liveQuote(live, view, reach.witness!.hit), live);
          if (requirePick || requireHarvestTool || requireDrops) {
            const held = this.getItems(bot).find((i) => i.slot === handSlot(bot) && i.name === bot.heldItem?.name);
            const harvestTools = asRecord(bot.registry?.blocksByName?.[live.name]?.harvestTools);
            const matchesToolName = Boolean(harvestToolNames && held?.name && harvestToolNames.has(held.name));
            const heldTypeKey = held?.type != null ? String(held.type) : null;
            const hasTool = Boolean(heldTypeKey && harvestTools?.[heldTypeKey]);
            const harvests = live.canHarvest
              ? Boolean(live.canHarvest(held?.type ?? null)) || hasTool || matchesToolName
              : (!harvestTools && !harvestToolNames) || hasTool || matchesToolName;
            if (!harvests || (requirePick && !held?.name?.endsWith('_pickaxe')) || (requireDrops && !this.getDropNames(live.name, held).size))
              throw missingPick(live.name);
          }
          for (const cellPos of this.coupledDigCells(live, pos)) authorize(cellPos);
          guard();
          return live;
        },
      }, (rawLive: unknown) => {
        const live = rawLive as DigBlockLike;
        const run = dispatchInput(op, () => {
          digSent = true;
          op._mutated = true;
          if (activeSession?.activeDigKeys && !digKeyActive) {
            digKeyActive = true;
            activeSession.activeDigKeys.set(digKey, (activeSession.activeDigKeys.get(digKey) ?? 0) + 1);
          }
          if (!bot.dig) return undefined;
          const mr = op.mutationRecord as MutationRecordLike | null | undefined;
          const onTransition = (next: string) => {
            if (next === 'finished') mr?.markCommitAwaitingAck?.();
            else if (next === 'matched' || next === 'rejected' || next === 'unknown' || next === 'cancelled') {
              mr?.clearCommitAwaitingAck?.();
            }
          };
          return bot.dig763
            ? bot.dig(live, 'ignore', vec(hit.normal), {
                signal,
                ...(softYieldSignal && { softYieldSignal }),
                ...(emergencyBreath ? { emergencyBreath: true } : {}),
                ...(hasAquaAffinity ? { allowSlowDig: true } : {}),
                onTransition,
              })
            : bot.dig(live, 'ignore', vec(hit.normal));
        });
        return bot.dig763 ? (typeof this.driver.track === 'function' ? this.driver.track(run) : run) : waitOp(op, run);
      }, followup);
      if (!signal.aborted && !op?.isReflex) this.recordAnchor(this.driver.session, bot, { targetPos: pos, itemNames: this.getDropNames(readyTarget.name, bot.heldItem) });
    } catch (err: unknown) {
      if (!digSent && !op?.isReflex && activeSession?.foregroundAnchors) {
        activeSession.foregroundAnchors = activeSession.foregroundAnchors.filter((a) => !(a.provisional && key(a.targetPos) === digKey));
      }
      const errRec = asRecord(err);
      const errDetails = asRecord(errRec?.details);
      if (signal.aborted && digSent && errDetails?.dispatch !== 'notSent') {
        const isCleanAbort = errDetails?.effects === FX.CONFIRMED && errDetails?.reason === 'aborted_clean';
        const base = abortReason(signal);
        throw new ContractError(base.code, base.message, {
          hint: base.hint,
          details: {
            ...(errDetails ?? {}),
            ...(base.details && typeof base.details === 'object' ? base.details : {}),
            pos,
            dispatch: 'sent',
            effects: isCleanAbort ? FX.CONFIRMED : FX.UNKNOWN,
            ...(isCleanAbort ? { reason: 'aborted_clean' } : {}),
          },
        });
      }
      throw err;
    } finally {
      if (activeSession) activeSession.buoyancyAllowedDuringDig = false;
      if (digKeyActive && activeSession?.activeDigKeys) {
        const next = (activeSession.activeDigKeys.get(digKey) ?? 0) - 1;
        if (next > 0) activeSession.activeDigKeys.set(digKey, next);
        else activeSession.activeDigKeys.delete(digKey);
      }
      if (signal.aborted && bot.targetDigBlock) bot.stopDigging?.();
    }
  }

  digAt(
    { x, y, z }: Vec3Like,
    ctx: OperationContextLike,
    authorizeCell: (pos: Vec3Like) => void,
    verifier: DigVerifierLike = this.driver.verifier,
  ) {
    return this.driver.operation(ctx, async (op: DriverOperationHandle) => {
      op._trackMutationOnly = true;
      const { bot, guard } = op, pos: Vec3Like = { x, y, z }, target = this.driver.rawBlock(pos) as DigBlockLike | null;
      const softYieldSignal = op.softYieldSignal instanceof AbortSignal ? op.softYieldSignal : null;
      const withPlayerPos = <T extends UnknownRecord>(res: T) => bot.entity?.position ? { ...res, playerPos: xyz(bot.entity.position) } : res;
      const blockBlocked = (
        reason: string,
        blockName: string | null = null,
        { blockerPos, occluderPos }: { blockerPos?: Vec3Like; occluderPos?: Vec3Like } = {},
      ) => withPlayerPos({
        status: reason === 'write_fence' ? 'unconfirmed' : 'blocked', pos, block: blockName, dug: false, broken: false, obtained: 0,
        effects: reason === 'write_fence' ? FX.UNKNOWN : FX.CONFIRMED, dispatch: 'notSent', reason,
        ...(blockerPos && { blockerPos }), ...(occluderPos && { occluderPos }),
      });
      const expectedBlock = ctx.expectedBlock === undefined ? undefined : normalize(ctx.expectedBlock as string | null);
      const changed = changedDigTarget(target, expectedBlock);
      if (changed || !target) return blockBlocked(changed ?? 'target_changed', target?.name ?? null);
      const normName = normalize(target.name);
      if (['water', 'lava'].includes(normName) || !(target.diggable ?? bot.registry?.blocksByName?.[target.name]?.diggable)) {
        return blockBlocked('unbreakable', normName);
      }
      const name = target.name, requirePick = !!ctx.requirePick, requireDrops = !!ctx.requireDrops;
      const isShulkerBox = name === 'shulker_box' || name.endsWith('_shulker_box');
      const collect = Boolean(ctx.collect ?? isShulkerBox), autoApproach = ctx.autoApproach !== false;
      const view = this.driver.terrain(), desc = view.at(pos);
      if (desc.fenced || view.isWriteFenced?.(pos)) {
        return blockBlocked('write_fence', name, { blockerPos: pos });
      }
      if (desc.isHazard || desc.isWater) return blockBlocked('unbreakable', name);
      if (isShulkerBox) {
        for (let dx = -2; dx <= 2; dx++) {
          for (let dy = -2; dy <= 1; dy++) {
            for (let dz = -2; dz <= 2; dz++) {
              if (dx === 0 && dy === 0 && dz === 0) continue;
              const nb = view.at({ x: pos.x + dx, y: pos.y + dy, z: pos.z + dz });
              if (nb?.isLava || nb?.name === 'fire' || nb?.name === 'soul_fire') {
                return blockBlocked('lava_hazard', name, { blockerPos: { x: pos.x + dx, y: pos.y + dy, z: pos.z + dz } });
              }
            }
          }
        }
      }
      if ((requirePick || requireDrops) &&
          this.miningChoice(target, op, { requirePick, requireDrops }).reason === 'pickaxe_tier')
        return blockBlocked('needs_tool', name, { blockerPos: pos });

      const exclude = new Set<string>();
      const ctxDeadline = asFiniteNumber(ctx.deadline) ?? Infinity;
      const deadline = Math.min(ctxDeadline, Date.now() + (ctx.timeoutMs ?? 30000));
      const reflexCtx = op.isReflex ? this.driver.reflexContext('mc.dig', { pos }, op) : undefined;
      const allowDrowningHazard = Boolean(
        op.isReflex && (op.reflexHazard === 'drowning' || ctx.reflexHazard === 'drowning' || reflexCtx?.hazard === 'drowning'),
      );
      for (let attempt = 0; attempt < 2; attempt++) {
        const timeoutMs = deadline - Date.now();
        if (timeoutMs <= 0) throw error(E.TIMEOUT, 'Dig approach deadline expired.', undefined);
        const reach = await this.approachBlock(pos, name, deriveOperationContext(op, {
          timeoutMs,
          ...(allowDrowningHazard && { allowDrowningHazard: true }),
        }), {
          exclude, direct: Boolean(ctx.direct) || !autoApproach,
          accept: (b) => {
            const reason = changedDigTarget(b, expectedBlock);
            return reason ? { ok: false, reason } : b && b.name === target.name && b.stateId === target.stateId
              ? { ok: true } : compatibleDigTarget(this.#host, target, b as DigBlockLike | null, op, { requirePick, requireDrops });
          },
        });
        if (!reach.ok) return blockBlocked(reach.reason ?? 'out_of_reach', this.driver.rawBlock(pos)?.name ?? null, reach);
        const startAir = this.getAirSupply(bot);
        const startOx = this.getOxygenLevel();
        const feet = cell(bot.entity.position), stand = { ...feet, y: this.driver.terrain().surfaceAt?.(feet) ?? feet.y };
        if (softYieldSignal?.aborted) {
          return blockBlocked('yielded_to_owner', name);
        }
        let gained = () => 0;
        let uncollected: unknown[] = [];
        const preBreakDropIds = new Set<number>();
        for (const e of Object.values(bot.entities ?? {})) {
          if (e?.name === 'item' && e.isValid !== false && e.id != null) preBreakDropIds.add(e.id);
        }
        try {
          const canDigFn = typeof ctx.canDig === 'function' ? (ctx.canDig as () => boolean) : null;
          await this.cutBlock(target, pos, op, (p: Vec3Like) => {
            if (canDigFn && !canDigFn()) throw error(E.POLICY_DENIED, 'Dig safety conditions changed.', undefined);
            authorizeCell(p);
          }, verifier, {
            requirePick, requireDrops, expectedBlock, witness: reach.witness, afterBreak: () => {
              const drops = this.getDropNames(name, bot.heldItem), total = () => [...drops].reduce((n, k) => n + this.driver.authoritativeCount(k), 0), before = total();
              gained = () => Math.max(0, total() - before);
              if (!ctx.direct && drops.size) {
                if (softYieldSignal?.aborted) return undefined;
                return collect
                  ? async () => {
                      if (softYieldSignal?.aborted) return;
                      const res = await this.pickup(
                        { origin: xyz(vec(pos).offset(0.5, 0.5, 0.5)), radius: 4.5, items: drops, timeoutMs: 3000, waitForSpawnMs: 500, ignoreDropIds: preBreakDropIds },
                        op,
                      );
                      uncollected = Array.isArray(res?.remaining) ? res.remaining : [];
                    }
                  : () => new Promise<void>(resolve => {
                      const onAbort = () => { clearImmediate(id); resolve(); };
                      const id = setImmediate(() => {
                        op.signal?.removeEventListener?.('abort', onAbort);
                        resolve();
                      });
                      op.signal?.addEventListener?.('abort', onAbort, { once: true });
                    });
              }
              return undefined;
            },
          });
          let postBreakVerification: UnknownRecord | null = null;
          if (ctx?.isReflex && ctx?.reflexHazard === 'drowning') {
            const checkBreathOk = () => {
              const eye = poseOf(bot);
              const eyePt = { x: eye.feet.x, y: eye.feet.y + eye.eyeHeight, z: eye.feet.z };
              const breathable = this.driver.terrain().breathable?.(eyePt);
              const curAir = this.getAirSupply(bot), curOx = this.getOxygenLevel();
              const airRising = (typeof startAir === 'number' && Number.isFinite(startAir) && typeof curAir === 'number' && Number.isFinite(curAir) && curAir > startAir) ||
                (typeof startOx === 'number' && Number.isFinite(startOx) && typeof curOx === 'number' && Number.isFinite(curOx) && curOx > startOx);
              return Boolean(breathable || airRising);
            };
            let breathRecovered = checkBreathOk();
            if (!breathRecovered) {
              const breathBudget = Math.min(450, Math.max(0, deadline - Date.now()));
              if (breathBudget > 0) {
                await this.driver.waitForCondition(op, checkBreathOk, breathBudget, [[bot, 'physicsTick'], [clientChannel(bot), 'entity_metadata']]);
                breathRecovered = checkBreathOk();
              }
            }
            postBreakVerification = {
              stages: ['block_change_confirmed', 'eye_breathable_or_oxygen_rising'],
              blockConfirmed: true,
              breathRecovered,
            };
          }
          return withPlayerPos({
            status: 'ok',
            pos,
            block: name,
            dug: true,
            obtained: gained(),
            broken: true,
            effects: FX.CONFIRMED,
            ...(uncollected.length ? { uncollected } : {}),
            ...(postBreakVerification ? { postBreakVerification } : {}),
          });
        } catch (err: unknown) {
          if (op.signal.aborted) throw preserveOrAnnotateAbort(op.signal, op, err);
          guard();
          const code = errorCode(err);
          const errRec = asRecord(err);
          const details = asRecord(errRec?.details);
          const detailReason = typeof details?.reason === 'string' ? details.reason : undefined;
          const detailBlock = typeof details?.block === 'string' ? details.block : null;
          const detailPos = {
            blockerPos: details?.blockerPos as Vec3Like | undefined,
            occluderPos: details?.occluderPos as Vec3Like | undefined,
          };
          if (code === E.INTERRUPTED && details?.effects === FX.CONFIRMED && details?.rawReason === 'submerged_mid_dig') {
            if (attempt === 0 && !ctx.direct && autoApproach) {
              exclude.add(key(stand));
              continue;
            }
            return withPlayerPos({
              status: 'blocked', pos, block: name, dug: false, broken: false,
              obtained: gained(), effects: FX.CONFIRMED, dispatch: 'sent', reason: 'submerged_mid_dig',
            });
          }
          if (code === E.UNCONFIRMED_EFFECT) {
            if (!op.signal.aborted && typeof verifier.reconcileUncertainDig === 'function') {
              const rec = await verifier.reconcileUncertainDig({
                epoch: this.driver.epoch,
                pos,
                prevStateId: target.stateId,
                signal: op.signal,
              });
              if (op.signal.aborted) throw preserveOrAnnotateAbort(op.signal, op, err);
              guard();
              if (rec.outcome === 'broken') {
                return withPlayerPos({ status: 'ok', pos, block: name, dug: true, obtained: gained(), broken: true, effects: FX.CONFIRMED });
              }
              if (rec.outcome === 'intact') {
                return withPlayerPos({
                  status: 'blocked',
                  pos,
                  block: name,
                  dug: false,
                  broken: false,
                  obtained: gained(),
                  effects: FX.CONFIRMED,
                  dispatch: 'sent',
                  reason: 'dig_confirm_timeout',
                });
              }
            }
            return withPlayerPos({ status: 'unconfirmed', pos, block: name, dug: false, obtained: gained(), broken: false, effects: FX.UNKNOWN, reason: detailReason ?? errorMessage(err) });
          }
          if (code === E.BAD_ARGUMENT && detailReason === 'pickaxe_tier') {
            return blockBlocked('needs_tool', name);
          }
          if (details?.dispatch === 'notSent') {
            if (detailReason && ['air', 'unloaded', 'target_changed'].includes(detailReason)) return blockBlocked(detailReason, detailBlock, detailPos);
            if (code === E.BODY_BUSY && detailReason) return blockBlocked(detailReason, name, detailPos);
            if (code !== E.OUT_OF_REACH) throw err;
            if (attempt || ctx.direct || !autoApproach) return blockBlocked(detailReason ?? 'out_of_reach', name, detailPos);
            exclude.add(key(stand));
            continue;
          }
          throw err;
        }
      }
      return blockBlocked('out_of_reach', name);
    }, 'mc.dig', { x, y, z });
  }
}
