import type { MineflayerDriverHost } from '../driver-types.js';
import type { EquipExecutor } from './equip-executor.js';
import type { DriverReflexObserver } from '../reflex/driver-reflex-observer.js';
import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../contracts/index.js';
import { deriveOperationContext } from '../action-txn.js';
import { notSent, uncertain } from '../placement-verifier.js';
import { quoteDig, resolveBlockDropNames } from '../world/work-quote.js';
import { Goals, WorldGeometry } from '../navigation/index.js';
import { placementCells } from '../navigation/work-geometry.js';
import { cell, distance, key, offset } from '../navigation/terrain.js';
import { chooseMiningTool } from '../policies.js';
import { handSlot, readAuthoritativeItems } from '../inventory/player-slots.js';
import { itemVariantKey } from '../inventory/capacity.js';
import { compilePlacementSpec } from '../world/placement-spec.js';
import {
  DIRT_CLASS_BLOCKS,
  HAZARDOUS_DIG_BLOCKS,
  SAND_CLASS_BLOCKS,
  STONE_CLASS_BLOCKS,
  abortReason,
  changedDigTarget,
  dispatchInput,
  error,
  interrupted,
  isInteractiveBlock,
  lookAngles,
  normalize,
  preserveOrAnnotateAbort,
  samePoint,
  vec,
  wholeNotSent,
  xyz,
} from '../world/driver-helpers.js';

export class DigAndPlaceDriver {
  readonly driver: MineflayerDriverHost;
  readonly equipExecutor?: EquipExecutor;
  readonly reflexObserver?: DriverReflexObserver;

  constructor(driver: MineflayerDriverHost, equipExecutor?: EquipExecutor, reflexObserver?: DriverReflexObserver) {
    this.driver = driver;
    this.equipExecutor = equipExecutor;
    this.reflexObserver = reflexObserver;
  }

  private getItems(bot: any, start = 9, end = 46) {
    return typeof this.driver.authoritativeItems === 'function'
      ? this.driver.authoritativeItems(bot, start, end)
      : readAuthoritativeItems(this.driver.ledger, bot, start, end);
  }

  private getDropNames(name: string, item: unknown): Set<string> {
    return typeof this.driver.dropNames === 'function'
      ? this.driver.dropNames(name, item)
      : resolveBlockDropNames(this.driver.data?.blockLoot, name, item);
  }

  private equipItemForDig(item: any, op: any) {
    return this.equipExecutor ? this.equipExecutor.equip(item, op) : this.driver.equip(item, op);
  }

  private unequipHandForDig(op: any) {
    return this.equipExecutor ? this.equipExecutor.unequipHand(op) : this.driver._unequipHand(op);
  }

  private recordAnchor(session: any, bot: any, opts: Record<string, any>) {
    if (this.reflexObserver) this.reflexObserver.recordForegroundAnchor(session, bot, opts);
    else this.driver.recordForegroundAnchor?.(session, bot, opts);
  }

  private getAirSupply(bot: any) {
    return this.reflexObserver ? this.reflexObserver.ownAirSupply(bot) : this.driver.ownAirSupply?.(bot);
  }

  private getOxygenLevel() {
    return this.reflexObserver ? this.reflexObserver.ownOxygenLevel() : this.driver.ownOxygenLevel?.();
  }

  miningChoice(
    block: any,
    { bot }: Record<string, any>,
    { requirePick = false, requireHarvestTool = false, requireDrops = false, harvestToolNames = null, medium }: Record<string, any> = {},
  ): { reason?: string; item?: any; timeMs?: number; costMs: number; swap?: boolean } {
    const def = bot.registry.blocksByName[block?.name];
    const eligible = (item: any) => (
      !!def?.harvestTools?.[item?.type] ||
      (harvestToolNames && item?.name && harvestToolNames.has(item.name)) ||
      (block?.canHarvest ? Boolean(block.canHarvest(item?.type ?? null)) : !def?.harvestTools && !harvestToolNames)
    ) && (!requireDrops || this.getDropNames(block.name, item).size > 0);
    const items = this.getItems(bot).filter((i: any) => !(requireDrops || requireHarvestTool) || eligible(i));
    const held = items.find((i: any) => i.slot === handSlot(bot) && i.name === bot.heldItem?.name);
    const needsEquipment = (requireDrops || requireHarvestTool) && !requirePick && !eligible(null);
    if (needsEquipment && !items.length) return { reason: 'pickaxe_tier', costMs: Infinity };
    const priced = needsEquipment ? {
      name: block.name, hardness: block.hardness,
      digTime: (type: any, ...args: any[]) => type === null ? Infinity : block.digTime?.(type, ...args),
    } : block;
    const head = this.getItems(bot, 5, 6)[0];
    return chooseMiningTool({
      block: priced, items, held, requirePick, requireHarvestTool, harvestTools: def?.harvestTools, harvestToolNames,
      grounded: medium?.grounded ?? bot.entity.onGround !== false,
      submerged: medium?.submerged ?? this.driver.terrain().at(vec(bot.entity.position).offset(0, bot.entity.eyeHeight ?? 1.62, 0)).isWater,
      effects: bot.entity.effects, helmetEffects: head?.enchants,
      itemsByName: bot.registry?.itemsByName ?? this.driver.data.itemsByName,
    });
  }

  missingPick(name: any) {
    return new ContractError(E.BAD_ARGUMENT, 'A suitable pickaxe is required for ' + name + '.', {
      details: { reason: 'pickaxe_tier' }, hint: 'Craft or equip a pickaxe of the required tier.',
    });
  }

  private async prepareMining(target: any, op: any, requirePick: any, requireDrops: any, requireHarvestTool = false, harvestToolNames: any = null) {
    const choice = this.miningChoice(target, op, { requirePick, requireDrops, requireHarvestTool, harvestToolNames });
    if (choice.reason === 'pickaxe_tier') throw this.missingPick(target.name);
    if (!Number.isFinite(choice.timeMs)) throw error(E.BAD_ARGUMENT, 'Block cannot be broken.', undefined);
    if (choice.swap) {
      if (choice.item) await this.equipItemForDig(choice.item, op);
      else await this.unequipHandForDig(op);
      op.guard();
    }
    const held = op.bot.heldItem, ledgerHeld = this.driver.ledger.item(handSlot(op.bot));
    const matchesChoice = choice.item
      ? (held?.name === choice.item.name && ledgerHeld?.name === held?.name &&
          (!choice.item.nbt || itemVariantKey(ledgerHeld) === itemVariantKey(choice.item)))
      : (!held && !ledgerHeld);
    if (!matchesChoice) {
      const err = uncertain(xyz(target.position), 'Mining tool equip was not confirmed.');
      (err.details as Record<string, any>).reason = requirePick ? 'unconfirmed_pickaxe' : 'unconfirmed_equip';
      throw err;
    }
  }

  workHit(mode: any, pos: any, bot: any, opts?: any) {
    return this.driver.geometry().hit(mode, WorldGeometry.pose(bot.entity), pos, opts);
  }

  sendLookPacket(yaw: any, pitch: any, op: any) {
    const { bot, guard } = op;
    guard();
    if (!bot.entity || typeof bot._client?.write !== 'function') return;
    bot.entity.yaw = yaw; bot.entity.pitch = pitch;
    if (dispatchInput(op, () => bot._client.write('look', {
      yaw: (Math.PI - yaw) * 180 / Math.PI,
      pitch: -pitch * 180 / Math.PI, onGround: !!bot.entity.onGround,
    })) === false)
      throw notSent(error(E.OUT_OF_REACH, 'The server-facing rotation was not dispatched.', undefined));
  }

  async aimOnWire(point: any, op: any, { yawHint, pitchHint }: Record<string, any> = {}) {
    const { bot, wait, guard } = op;
    if (Number.isFinite(yawHint) || Number.isFinite(pitchHint)) {
      if (typeof bot.look !== 'function') throw notSent(error(E.NO_PLACEMENT_POSE, 'This host cannot orient a placement.', undefined));
      const [yaw, pitch] = lookAngles(bot.entity, point);
      await wait(dispatchInput(op, () => bot.look(yawHint ?? yaw, pitchHint ?? pitch, true)));
    } else await wait(dispatchInput(op, () => bot.lookAt(vec(point), true)));
    guard();
    const [yaw, pitch] = lookAngles(bot.entity, point);
    this.sendLookPacket(yawHint ?? yaw, pitchHint ?? pitch, op);
  }

  private placementGeometry(packet: any) {
    const { pos, block } = packet, t = this.driver.terrain();
    const spec = packet.placementSpec ?? packet.spec ?? ((packet.props || !t.describe(block).isFullBlock &&
      block !== 'torch' && block !== 'soul_torch') ? compilePlacementSpec(t, {
        pos, block, props: packet.props ?? packet.footprint?.find((f: any) => key(f.pos) === key(pos))?.expectedProps,
      }) : null);
    const footprint = packet.footprint ?? spec?.footprint;
    const opts = {
      placementSpec: spec, footprint,
      clickHeight: packet.clickHeight, delta: packet.delta,
      yawHint: packet.yawHint ?? packet.pose?.yawHint, pitchHint: packet.pitchHint ?? packet.pose?.pitchHint, nonFull: packet.nonFull,
    };
    const cells = placementCells(pos, opts);
    if (!cells || spec?.block && spec.block !== block || spec?.footprint && (cells.length !== spec.footprint.length ||
       !spec.footprint.every((f: any) => cells.some(p => key(p) === key(f.pos)))))
      throw notSent(error(E.BAD_ARGUMENT, 'Placement footprint does not match the block and anchor.', undefined));
    return { opts, cells, footprint };
  }

  private authorizePlacementCells(cells: any, dimension: any, _opts?: any) {
    const policy = this.driver.navigationPort?.blockPolicy ?? this.driver.blockPolicy, profile = this.driver.navigationPort?.profile ?? this.driver.profile.name;
    const t = this.driver._placementTerrain();
    for (const pos of cells) {
      if (this.driver.isProtectedCell(pos, dimension)) throw notSent(error(E.PROTECTED_REGION, 'Placement footprint intersects a protected region.', undefined));
      const target = t.at(pos);
      const isEmptyOrReplaceable = target.isAir === true || target.isReplaceable === true ||
        Boolean(_opts?.allowWaterReplace && target.isWaterVolume === true);
      const request = { action: 'place', worldProfile: profile, dimension, pos, isTargetEmpty: isEmptyOrReplaceable };
      if (target.loaded && isEmptyOrReplaceable && !target.isHazard) {
        policy.assertWrite(request);
        continue;
      }
      throw notSent(error(E.NO_PLACEMENT_POSE, 'Placement footprint is not empty.', undefined));
    }
    return t;
  }

  placeHit(pos: any, bot: any, allowSupport: any, sneaking: any, witness?: any, options: Record<string, any> = {}) {
    const geometry = options.placementTerrain ? new WorldGeometry(options.placementTerrain) : this.driver.geometry(), pose = WorldGeometry.pose(bot.entity);
    // The input reaches the server before our crouch metadata may come back.
    // Until it does, use a point valid at both observed and crouched eye heights.
    const crouchAccept = sneaking && pose.eyeHeight > 1.27 ? (hit: any) => geometry.hit('place',
      { ...pose, eyeHeight: 1.27, height: 1.5 }, pos, { ...options, allowSupport, witness: hit }) : null;
    const customAccept = options.acceptHit ?? null;
    const acceptHit = (crouchAccept && customAccept)
      ? (hit: any) => Boolean(customAccept(hit) && crouchAccept(hit))
      : (crouchAccept ?? customAccept ?? undefined);
    return geometry.ready('place', pose, pos, { ...options, allowSupport, witness, jump: Boolean(options.allowJump ?? options.jump), sneak: sneaking, acceptHit });
  }

  private aimPlacement(hit: any, op: any) {
    return this.aimOnWire(hit.point, op, hit);
  }

  private placementOrientationMatches(bot: any, hit: any) {
    const { yaw, pitch } = bot.entity, d = yaw - hit.yawHint;
    return (!Number.isFinite(hit.yawHint) || Math.abs(Math.atan2(Math.sin(d), Math.cos(d))) < 0.06) &&
      (!Number.isFinite(hit.pitchHint) || Math.abs(pitch - hit.pitchHint) < 0.06);
  }

  async prepareJumpPlacement(op: any, hit: any, options: Record<string, any> = {}) {
    const {
      pos = null,
      placePos = null,
      targetPos: optTargetPos = null,
      pose = null,
      allowSupport = undefined,
      sneaking = false,
      opts = null,
      hitOpts = null,
      placementTerrain = null,
      dimension = null,
      deferJumpRelease = false,
      timeoutMs = 1100,
    } = options ?? {};
    const { bot, guard, signal } = op;
    guard();
    const resolvedPlacePos = placePos ?? pos ?? hit?.pos ?? optTargetPos ??
      (hit?.support && hit?.normal ? offset(hit.support, hit.normal.x, hit.normal.y, hit.normal.z) : null);
    const mergedHitOpts = {
      ...(opts ?? {}),
      ...(hitOpts ?? {}),
    };
    const rawSupportFn = typeof allowSupport === 'function'
      ? allowSupport
      : (typeof mergedHitOpts.allowSupport === 'function' ? mergedHitOpts.allowSupport : undefined);
    const enforceTargetSupport = Boolean(
      optTargetPos && resolvedPlacePos && !samePoint(optTargetPos, resolvedPlacePos) && !mergedHitOpts.placementSpec?.inPlaceMerge,
    );
    const supportFn = enforceTargetSupport
      ? (target: any, support: any) => samePoint(support, optTargetPos) && (!rawSupportFn || rawSupportFn(target, support))
      : rawSupportFn;
    const startY = pose?.stand?.y ?? bot.entity.position.y;
    const jumpTerrain = placementTerrain ?? this.driver._placementTerrain?.();
    if (jumpTerrain && bot.entity?.position) {
      const underFeet = jumpTerrain.at({
        x: Math.floor(bot.entity.position.x),
        y: Math.floor(bot.entity.position.y - 1e-4),
        z: Math.floor(bot.entity.position.z),
      });
      if (underFeet?.name === 'farmland') {
        throw notSent(error(E.POLICY_DENIED, 'Refusing jump-placement on farmland to avoid trampling crops.', { reason: 'farmland_trample_guard' }));
      }
    }
    const targetDim = dimension ?? bot.game?.dimension;
    // Pre-aim while grounded before triggering jump so airborne ticks only need a fast wire look correction.
    if (hit?.point) {
      await this.aimPlacement(hit, op); guard();
    } else if (resolvedPlacePos) {
      await this.aimPlacement({ point: offset(cell(resolvedPlacePos), 0.5, 0, 0.5) }, op); guard();
    }
    for (const k of ['forward', 'back', 'left', 'right', 'sprint']) bot.setControlState?.(k, false);
    dispatchInput(op, () => bot.setControlState('jump', true));
    let resolvedHit: any = null;
    let sawAirborne = false;
    const airborneFail = () => new ContractError(E.OUT_OF_REACH, 'Placement face could not be matched while airborne.', {
      details: { dispatch: 'notSent', reason: 'out_of_reach', jumpDispatched: true },
    });
    try {
      await new Promise((resolve, reject) => {
        let timer: any, poll: any, settled = false;
        const done = (err: any = null, val: any = null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          clearInterval(poll);
          signal.removeEventListener('abort', onAbort);
          if (typeof bot.off === 'function') bot.off('physicsTick', onTick);
          else bot.removeListener?.('physicsTick', onTick);
          if (err) reject(err);
          else resolve(val);
        };
        const onAbort = () => done(abortReason(signal));
        const checkTick = () => {
          try {
            guard();
            if (targetDim != null && bot.game?.dimension !== targetDim) {
              done(error(E.EPOCH_STALE, 'Dimension changed during jump placement.', undefined));
              return;
            }
            if (bot.entity.position.y <= startY + 0.1) {
              if (sawAirborne && bot.entity.onGround === true && bot.entity.position.y <= startY + 0.05) {
                done(airborneFail());
              }
              return;
            }
            sawAirborne = true;
            const live = resolvedPlacePos
              ? this.placeHit(resolvedPlacePos, bot, supportFn, Boolean(sneaking), undefined, {
                  ...mergedHitOpts,
                  ...(placementTerrain && { placementTerrain }),
                  jump: false,
                  allowJump: false,
                })
              : null;
            if (!live) return;
            const refPt = live.point ?? hit?.point;
            const [calcYaw, calcPitch] = refPt ? lookAngles(bot.entity, refPt) : [bot.entity.yaw, bot.entity.pitch];
            const tyaw = Number.isFinite(live.yawHint) ? live.yawHint : (Number.isFinite(hit?.yawHint) ? hit.yawHint : calcYaw);
            const tpitch = Number.isFinite(live.pitchHint) ? live.pitchHint : (Number.isFinite(hit?.pitchHint) ? hit.pitchHint : calcPitch);
            const dYaw = Math.abs(Math.atan2(Math.sin(tyaw - bot.entity.yaw), Math.cos(tyaw - bot.entity.yaw)));
            const dPitch = Math.abs(tpitch - bot.entity.pitch);
            if (dYaw > 0.05 || dPitch > 0.05) {
              this.sendLookPacket(tyaw, tpitch, op);
            }
            resolvedHit = live;
            done(null, live);
          } catch (err) {
            done(err);
          }
        };
        const onTick = () => checkTick();
        bot.on?.('physicsTick', onTick);
        signal.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => done(airborneFail()), timeoutMs);
        poll = setInterval(checkTick, 15);
        if (signal.aborted) onAbort();
        else checkTick();
      });
    } finally {
      if (!deferJumpRelease || !resolvedHit) {
        bot.setControlState?.('jump', false);
        if (bot.jumpQueued) bot.jumpQueued = false;
      }
    }
    const out = { ...resolvedHit };
    Object.defineProperty(out, 'hit', { value: resolvedHit, enumerable: false, configurable: true });
    return out;
  }

  preparePlacement(packet: any, ctx: any) {
    return this.driver.operation(ctx, async (op: any) => {
      const { bot, guard } = op, { pos, block, pose, allowSupport } = packet;
      op._trackMutationOnly = true;
      const { opts, cells } = this.placementGeometry(packet), dimension = bot.game.dimension;
      const material = opts.placementSpec?.expectedItem ?? block;
      const placementTerrain = this.authorizePlacementCells(cells, dimension, opts);
      const item = this.getItems(bot).find((i: any) => i.name === material);
      if (!item) throw wholeNotSent(error(E.BAD_ARGUMENT, 'No server-backed stack of ' + block + ' to equip.', undefined));
      await this.equipItemForDig(item, op); guard();
      let sneaking = false;
      const release = () => {
        if (this.driver.prepared?.packet === packet) this.driver.prepared = null;
        if (pose.jumping) { bot.setControlState('jump', false); bot.jumpQueued = false; }
        if (sneaking) { bot.setControlState('sneak', false); sneaking = false; }
      };
      const needsSneak = (hit: any) => isInteractiveBlock(this.driver.blockAt(hit.support) ?? '');
      const sneak = () => {
        if (!sneaking) { dispatchInput(op, () => bot.setControlState('sneak', true)); sneaking = true; }
      };
      let prepared = false;
      try {
        if (needsSneak(pose)) sneak();
        const geometry = { ...opts, placementTerrain };
        if (pose.jumping) {
          const initialHit = this.placeHit(pos, bot, allowSupport, sneaking, undefined, { ...geometry, allowJump: true });
          if (initialHit && needsSneak(initialHit) && !sneaking) sneak();
          const prepareJump = typeof this.driver.prepareJumpPlacement === 'function'
            ? this.driver.prepareJumpPlacement.bind(this.driver)
            : this.prepareJumpPlacement.bind(this);
          const { hit } = await prepareJump(op, initialHit, {
            pos, pose, allowSupport, sneaking, opts, placementTerrain, dimension, deferJumpRelease: true,
          });
          guard();
          if (bot.game.dimension === dimension && hit && this.placementOrientationMatches(bot, hit)) {
            this.driver.prepared = { packet, guard, release, hit, sneaking, opts, cells, material, dimension };
            prepared = true;
            return release;
          }
        } else {
          const hit = this.placeHit(pos, bot, allowSupport, sneaking, undefined, geometry);
          if (hit && needsSneak(hit) && !sneaking) {
            sneak();
          }
          const finalHit = hit && needsSneak(hit) ? this.placeHit(pos, bot, allowSupport, sneaking, undefined, geometry) : hit;
          if (finalHit) {
            await this.aimPlacement(finalHit, op); guard();
            if (bot.game.dimension === dimension && this.placeHit(pos, bot, allowSupport, sneaking, finalHit, geometry) &&
                this.placementOrientationMatches(bot, finalHit)) {
              this.driver.prepared = { packet, guard, release, hit: finalHit, sneaking, opts, cells, material, dimension };
              prepared = true;
              return release;
            }
          }
        }
        throw error(E.NO_PLACEMENT_POSE, 'No support face is reachable from the actual eye position.', undefined);
      } finally { if (!prepared) release(); }
    });
  }

  placementInput(packet: any, ctx: any) {
    ctx.guard();
    if (this.driver.prepared?.packet !== packet || packet.epoch !== this.driver.epoch) throw interrupted();
    const { guard, hit, sneaking, opts, cells, material, dimension } = this.driver.prepared, bot = this.driver.bot;
    guard();
    if (bot.game.dimension !== dimension) throw interrupted();
    const placementTerrain = this.authorizePlacementCells(cells, dimension, opts);
    const live = this.placeHit(packet.pos, bot, packet.allowSupport, sneaking, hit, { ...opts, placementTerrain });
    const support = live && this.driver.rawBlock(live.support);
    if (!support || !this.placementOrientationMatches(bot, hit) ||
        bot.heldItem?.name !== material || this.driver.ledger.item(handSlot(bot))?.name !== material)
      throw error(E.NO_PLACEMENT_POSE, 'Placement pose or held stack changed.', undefined);
    guard();
    return () => dispatchInput(ctx, () => {
      const projected = this.driver.session?.projectedPlaces;
      if (projected) for (const p of cells) projected.add(key(p));
      const sent = bot._genericPlace(support, vec(live.normal), { forceLook: 'ignore', swingArm: 'right', delta: vec(live.delta) });
      if (sent === false && projected) for (const p of cells) projected.delete(key(p));
      else if (ctx && typeof ctx === 'object') ctx._mutated = true;
      return sent;
    });
  }

  sendPlacement(packet: any, ctx: any) {
    const prepared = this.driver.prepared;
    if (prepared?.packet !== packet || !prepared.opts?.footprint) return this.placementInput(packet, ctx)();
    // Direct physical callers can opt into the same authoritative fence as
    // skill callers. The adapter's placementInput returns only the send thunk.
    const { footprint } = prepared.opts, { material, dimension } = prepared;
    const send = this.placementInput(packet, ctx);
    return this.driver.verifier.place({
      epoch: packet.epoch, pos: packet.pos, expectedState: packet.block, expectedItem: material,
      before: this.driver.authoritativeCount(material), signal: ctx.signal, footprint, mutationRecord: ctx.mutationRecord,
      receiptScope: (p: any) => this.driver.dimension() === dimension && (p.dimension === undefined || p.dimension === dimension),
      beforeSend: () => { ctx.guard(); this.authorizePlacementCells(prepared.cells, dimension, prepared.opts); },
    }, send);
  }

  workWitness(mode: any, pos: any, bot: any, block: any, { view = this.driver.terrain(), prior, recheck = false }: Record<string, any> = {}) {
    if (view.isWriteFenced(pos) || view.at(pos).fenced) return { ok: false, reason: 'write_fence', blockerPos: pos };
    const pose = { ...WorldGeometry.pose(bot.entity), feet: xyz(bot.entity.position) }, geom = new WorldGeometry(view);
    const scope: Record<string, any> = {
      epoch: this.driver.epoch, dimension: bot.game?.dimension, sectionRev: this.driver.worldQuery.localSectionRev(pos, 1),
      stateId: block.stateId, name: block.name, cellKey: key(pos),
    };
    if (!recheck && prior && Object.keys(scope).every(k => scope[k] === prior[k]) &&
        samePoint(prior.pose.feet, pose.feet) && prior.pose.eyeHeight === pose.eyeHeight)
      return { ok: true, witness: prior };
    // Dispatch accepts the aimed face or any currently visible valid face point on the same block,
    // avoiding false no_approach_stance on sub-pixel movement drift.
    const hit = recheck && (geom.hit(mode, pose, pos, { witness: prior.hit, normal: prior.hit.normal }) ?? geom.hit(mode, pose, pos));
    const reach = hit ? { ok: true, hit } : geom.diagnoseHit(mode, pose, pos);
    if (!reach.ok) return reach;
    if (recheck && !hit) return { ok: false, reason: 'no_approach_stance', blockerPos: pos };
    return { ok: true, witness: { ...scope, pose, hit: reach.hit } };
  }

  async approachBlock(pos: any, name: any, op: any, { mode = 'dig', exclude, accept = null, direct = false }: Record<string, any> = {}) {
    const { bot, guard } = op;
    const view = this.driver.terrain();
    const accepted = (b: any) => {
      const reason = changedDigTarget(b, accept ? undefined : normalize(name));
      if (reason) return { ok: false, reason };
      const verdict = accept?.(b);
      return verdict === false ? { ok: false, reason: 'target_changed' } : verdict === true || verdict == null ? { ok: true } : verdict;
    };
    const observe = () => {
      const current = this.driver.rawBlock(pos), state = accepted(current);
      if (!state.ok) return { ...state, blockerPos: pos };
      const witness = this.workWitness(mode, pos, bot, current, { view });
      const feet = cell(bot.entity.position), y = view.surfaceAt(feet) ?? feet.y;
      return witness.ok && exclude?.has(key({ ...feet, y })) ? { ok: false, reason: 'no_approach_stance' } : witness;
    };
    const initial = observe();
    if (initial.ok || direct || !['out_of_reach', 'occluded', 'no_approach_stance'].includes(initial.reason) ||
        distance(bot.entity.position, offset(pos, 0.5, 0.5, 0.5)) > 8) return initial;
    if (mode !== 'place' && initial.reason === 'occluded' &&
        [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].every(([dx, dy, dz]) => {
          const nb = view.at(offset(pos, dx, dy, dz));
          return nb.loaded && nb.isFullBlock;
        })) return initial;
    const rawGoal = Goals.reachFace([pos], mode, view, { accept: (_: any, b: any) => accepted(b).ok, exclude });
    const goal = Goals.withLeash(rawGoal, { pos: xyz(bot.entity.position), radius: 8 });
    const result = await this.driver.runNavigation(goal, { mode: 'safe', maxBreak: 0, maxPlace: 0, allowOpenDoors: false }, deriveOperationContext(op, {
      timeoutMs: Math.min(op.timeoutMs ?? 5000, 5000),
    }));
    guard();
    const live = observe();
    if (live.reason !== 'out_of_reach' || result.reached) return live;
    return { ok: false, reason: 'no_approach_stance', ...(result.diagnosis?.blocker && { blockerPos: result.diagnosis.blocker }) };
  }

  async pickup(opts: Record<string, any> = {}, op: Record<string, any> = {}) {
    return this.driver.pickupController.pickup(opts ?? {}, op ?? {});
  }

  coupledDigCells(block: any, pos: any) {
    const desc = this.driver.terrain().describe(block);
    const name = desc.name ?? block?.name;
    if (!name) return [pos];
    const props = desc.properties ?? {};
    const def = this.driver.data.blocksByName[name];
    const hasHalf = def?.states?.some((s: any) => s.name === 'half' && s.values?.includes('upper')) || name.endsWith('_door');
    if (hasHalf) {
      const dy = props.half === 'upper' ? -1 : 1;
      return [pos, { x: pos.x, y: pos.y + dy, z: pos.z }];
    }
    const hasPart = def?.states?.some((s: any) => s.name === 'part' && s.values?.includes('head')) || name.endsWith('_bed');
    if (hasPart) {
      const dirs: Record<string, [number, number]> = { north: [0, -1], south: [0, 1], west: [-1, 0], east: [1, 0] };
      const [dx, dz] = dirs[props.facing] ?? [0, -1];
      const sign = props.part === 'head' ? -1 : 1;
      return [pos, { x: pos.x + dx * sign, y: pos.y, z: pos.z + dz * sign }];
    }
    return [pos];
  }

  private compatibleDigTarget(target: any, live: any, op: any, { requirePick = false, requireHarvestTool = false, requireDrops = false, harvestToolNames = null }: Record<string, any> = {}) {
    const { bot } = op;
    const lName = live ? normalize(live.name) : null;
    const changed = (changedDigTarget as any)(live);
    if (changed) return { ok: false, reason: changed };
    if (['water', 'lava'].includes(lName) || HAZARDOUS_DIG_BLOCKS.has(lName)) return { ok: false, reason: 'target_changed' };
    const diggable = Boolean(live.diggable ?? bot.registry.blocksByName[live.name]?.diggable);
    if (!diggable) return { ok: false, reason: 'unbreakable' };
    const tName = normalize(target.name);
    const sameClass = live.name === target.name || lName === tName ||
      (STONE_CLASS_BLOCKS.has(tName) && STONE_CLASS_BLOCKS.has(lName)) ||
      (DIRT_CLASS_BLOCKS.has(tName) && DIRT_CLASS_BLOCKS.has(lName)) ||
      (SAND_CLASS_BLOCKS.has(tName) && SAND_CLASS_BLOCKS.has(lName)) ||
      Boolean(live.material && target.material && live.material === target.material && !isInteractiveBlock(live.name));
    if (!sameClass) return { ok: false, reason: 'target_changed' };
    const choice = this.miningChoice(live, op, { requirePick, requireDrops, requireHarvestTool, harvestToolNames });
    if (choice.reason === 'pickaxe_tier') return { ok: false, reason: 'needs_tool', live };
    if (!Number.isFinite(choice.timeMs)) return { ok: false, reason: 'unbreakable', live };
    return { ok: true, live };
  }

  private quoteDigTarget(bot: any, pos: any, _op: Record<string, any> = {}, opts: Record<string, any> = {}) {
    const view = opts.view ?? this.driver.terrain();
    const raw = opts.block ?? this.driver.rawBlock(pos);
    const items = this.getItems(bot);
    const held = items.find((i: any) => i.slot === handSlot(bot) && i.name === bot.heldItem?.name) ?? null;
    const helmetEffects = this.getItems(bot, 5, 6)[0]?.enchants ?? [];
    const blockName = raw?.name ?? view.at(pos)?.name ?? null;
    const botDef = blockName ? bot.registry?.blocksByName?.[blockName] : null;
    const mcDef = blockName ? this.driver.data.blocksByName?.[blockName] : null;
    const blockForQuote = raw
      ? (raw.hardness == null
          ? {
              ...raw,
              hardness: botDef?.hardness ?? mcDef?.hardness ?? 1.5,
              diggable: raw.diggable ?? botDef?.diggable ?? mcDef?.diggable ?? true,
              material: raw.material ?? botDef?.material ?? mcDef?.material,
              harvestTools: raw.harvestTools ?? botDef?.harvestTools ?? mcDef?.harvestTools,
              ...(typeof raw.digTime === 'function' ? { digTime: raw.digTime.bind(raw) } : {}),
            }
          : raw)
      : undefined;
    const hasHarvestTools = Boolean(botDef?.harvestTools || mcDef?.harvestTools || opts.harvestToolNames);
    const basePose = WorldGeometry.pose(bot.entity);
    const pose = {
      ...basePose,
      ...(bot.entity?.onGround !== undefined && { onGround: bot.entity.onGround }),
      airSupply: this.getAirSupply(bot),
      oxygenLevel: this.getOxygenLevel(),
    };
    const toolContext = {
      items,
      held,
      helmetEffects,
      effects: bot.entity?.effects ?? {},
      airSupply: pose.airSupply,
      oxygenLevel: pose.oxygenLevel,
      block: blockForQuote,
    };
    return quoteDig(view, pose, pos, toolContext as any, {
      mcData: bot.registry ?? this.driver.data,
      worldProfile: this.driver.profile.name,
      dimension: bot.game?.dimension ?? this.driver.session?.dimension ?? 'overworld',
      block: blockForQuote,
      dropNames: (n: any, item: any) => this.getDropNames(n, item),
      requirePick: Boolean(opts.requirePick),
      requireDrops: Boolean(opts.requireDrops),
      requireHarvestTool: Boolean(opts.requireHarvestTool || (opts.requireDrops && hasHarvestTools)),
      harvestToolNames: opts.harvestToolNames ?? null,
      emergencyBreath: Boolean(opts.emergencyBreath),
      autoApproach: opts.autoApproach !== false,
      allowFinalDurability: opts.allowFinalDurability !== false,
      reserveFinalWhenSpare: opts.reserveFinalWhenSpare !== false,
      allowSelfDrop: opts.allowSelfDrop ?? false,
      allowWater: opts.allowWater ?? false,
      nearbyEntities: Object.values(bot.entities ?? {}),
      blockPolicy: opts.blockPolicy ?? null,
      isProtectedCell: opts.isProtectedCell ?? null,
      verifiedHit: opts.verifiedHit,
    });
  }

  async cutBlock(target: any, pos: any, op: any, authorize: any, verifier: any, { requirePick = false, requireHarvestTool = false, requireDrops = false, harvestToolNames = null, expectedBlock, witness, afterBreak }: Record<string, any> = {}) {
    const { bot, guard, signal, wait } = op;
    const checkTarget = () => {
      guard();
      const live = this.driver.rawBlock(pos);
      const changed = changedDigTarget(live, expectedBlock);
      if (changed) throw notSent(new ContractError(E.OUT_OF_REACH, 'Dig target changed.', {
        details: { reason: changed, block: live?.name ?? null },
      }));
      if (live.name === target.name && live.stateId === target.stateId) return live;
      const compat = this.compatibleDigTarget(target, live, op, { requirePick, requireHarvestTool, requireDrops, harvestToolNames });
      if (!compat.ok) {
        if (compat.reason === 'needs_tool') throw notSent(this.missingPick(live?.name ?? target.name));
        throw notSent(new ContractError(E.OUT_OF_REACH, 'Dig target changed.', { details: { reason: compat.reason } }));
      }
      return compat.live;
    };
    const initialTarget = checkTarget();
    await this.prepareMining(initialTarget, op, requirePick, requireDrops, requireHarvestTool, harvestToolNames);
    const readyTarget = checkTarget();
    const liveQuote = (block: any, view: any, verifiedHit: any) => this.quoteDigTarget(bot, pos, op, {
      view, block, verifiedHit, requirePick, requireHarvestTool, requireDrops, harvestToolNames, autoApproach: false,
      emergencyBreath: Boolean(op.isReflex && op.reflexHazard === 'drowning'),
    });
    const checkQuote = (quote: any, block: any) => {
      if (quote.ok) return;
      if (quote.reason === 'write_fence') throw notSent(new ContractError(E.BODY_BUSY, 'Cell is write-fenced.', { details: { reason: 'write_fence', pos } }));
      if (quote.reason === 'needs_tool') throw notSent(this.missingPick(block.name));
      if (['out_of_reach', 'occluded', 'no_approach_stance'].includes(quote.reason))
        throw notSent(new ContractError(E.OUT_OF_REACH, 'Cannot reach target from the actual stance.', {
          details: {
            reason: quote.reason, ...(quote.blockerPos && { blockerPos: quote.blockerPos }), ...(quote.occluderPos && { occluderPos: quote.occluderPos }),
          },
        }));
      throw notSent(new ContractError(E.BODY_BUSY, `Unsafe dig target (${quote.reason}).`, { details: { pos, reason: quote.reason } }));
    };
    const ready = this.workWitness('dig', pos, bot, readyTarget, { prior: witness });
    checkQuote(ready, readyTarget);
    const hit = ready.witness.hit;
    checkQuote(liveQuote(readyTarget, undefined, hit), readyTarget);
    if (op.softYieldSignal?.aborted) {
      throw notSent(error(E.INTERRUPTED, 'Dig yielded to owner.', {
        reason: 'yielded_to_owner',
        dispatch: 'notSent',
        wholeCallNotSent: true,
        effects: FX.CONFIRMED,
      }));
    }
    await wait(dispatchInput(op, () => bot.lookAt(vec(hit.point), true))); guard();
    const followup = afterBreak?.();
    const digKey = key(pos);
    let digKeyActive = false;
    let digSent = false;
    const activeSession = this.driver.session;
    if (!op?.isReflex) this.recordAnchor(this.driver.session, bot, { targetPos: pos, itemNames: this.getDropNames(readyTarget.name, bot.heldItem), provisional: true });
    try {
      await verifier.verifyDig({
        epoch: this.driver.epoch, pos, prevStateId: readyTarget.stateId, signal,
        mutationRecord: op.mutationRecord, beforeSend: () => {
          if (op.softYieldSignal?.aborted) {
            throw error(E.INTERRUPTED, 'Dig yielded to owner.', {
              reason: 'yielded_to_owner',
              dispatch: 'notSent',
              wholeCallNotSent: true,
              effects: FX.CONFIRMED,
            });
          }
          const live = checkTarget();
          const view = this.driver.terrain().withoutWriteFences(digKey);
          const reach = this.workWitness('dig', pos, bot, live, { view, prior: ready.witness, recheck: true });
          checkQuote(reach, live);
          checkQuote(liveQuote(live, view, reach.witness.hit), live);
          if (requirePick || requireHarvestTool || requireDrops) {
            const held = this.getItems(bot).find((i: any) => i.slot === handSlot(bot) && i.name === bot.heldItem?.name);
            const harvestTools = bot.registry.blocksByName[live.name]?.harvestTools;
            const matchesToolName = Boolean(harvestToolNames && held?.name && harvestToolNames.has(held.name));
            const harvests = live.canHarvest
              ? Boolean(live.canHarvest(held?.type ?? null)) || !!harvestTools?.[held?.type] || matchesToolName
              : (!harvestTools && !harvestToolNames) || !!harvestTools?.[held?.type] || matchesToolName;
            if (!harvests || requirePick && !held?.name.endsWith('_pickaxe') || requireDrops && !this.getDropNames(live.name, held).size)
              throw this.missingPick(live.name);
          }
          for (const cellPos of this.coupledDigCells(live, pos)) authorize(cellPos);
          guard();
          return live;
        },
      }, (live: any) => {
        const run = dispatchInput(op, () => {
          digSent = true;
          op._mutated = true;
          if (activeSession?.activeDigKeys && !digKeyActive) {
            digKeyActive = true;
            activeSession.activeDigKeys.set(digKey, (activeSession.activeDigKeys.get(digKey) ?? 0) + 1);
          }
          return bot.dig763
            ? bot.dig(live, 'ignore', vec(hit.normal), { signal, ...(op.softYieldSignal && { softYieldSignal: op.softYieldSignal }) })
            : bot.dig(live, 'ignore', vec(hit.normal));
        });
        return bot.dig763 ? (typeof this.driver.track === 'function' ? this.driver.track(run) : run) : wait(run);
      }, followup);
      if (!signal.aborted && !op?.isReflex) this.recordAnchor(this.driver.session, bot, { targetPos: pos, itemNames: this.getDropNames(readyTarget.name, bot.heldItem) });
    } catch (err: any) {
      if (!digSent && !op?.isReflex && activeSession?.foregroundAnchors) {
        activeSession.foregroundAnchors = activeSession.foregroundAnchors.filter((a: any) => !(a.provisional && key(a.targetPos) === digKey));
      }
      if (signal.aborted && digSent && err?.details?.dispatch !== 'notSent') {
        const isCleanAbort = err?.details?.effects === FX.CONFIRMED && err?.details?.reason === 'aborted_clean';
        const base = abortReason(signal);
        throw new ContractError(base.code, base.message, {
          hint: base.hint,
          details: {
            ...(err?.details && typeof err.details === 'object' ? err.details : {}),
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
      if (digKeyActive && activeSession?.activeDigKeys) {
        const next = (activeSession.activeDigKeys.get(digKey) ?? 0) - 1;
        if (next > 0) activeSession.activeDigKeys.set(digKey, next);
        else activeSession.activeDigKeys.delete(digKey);
      }
      if (signal.aborted && bot.targetDigBlock) bot.stopDigging();
    }
  }

  digAt({ x, y, z }: Record<string, any>, ctx: any, authorizeCell: any, verifier = this.driver.verifier) {
    return this.driver.operation(ctx, async (op: any) => {
      op._trackMutationOnly = true;
      const { bot, guard } = op, pos = { x, y, z }, target = this.driver.rawBlock(pos);
      const withPlayerPos = (res: any) => bot.entity?.position ? { ...res, playerPos: xyz(bot.entity.position) } : res;
      const blockBlocked = (reason: any, blockName: any = null, { blockerPos, occluderPos }: Record<string, any> = {}) => withPlayerPos({
        status: reason === 'write_fence' ? 'unconfirmed' : 'blocked', pos, block: blockName, dug: false, broken: false, obtained: 0,
        effects: reason === 'write_fence' ? FX.UNKNOWN : FX.CONFIRMED, dispatch: 'notSent', reason,
        ...(blockerPos && { blockerPos }), ...(occluderPos && { occluderPos }),
      });
      const expectedBlock = ctx.expectedBlock === undefined ? undefined : normalize(ctx.expectedBlock);
      const changed = changedDigTarget(target, expectedBlock);
      if (changed) return blockBlocked(changed, target?.name ?? null);
      const normName = normalize(target.name);
      if (['water', 'lava'].includes(normName) || !(target.diggable ?? bot.registry.blocksByName[target.name]?.diggable)) {
        return blockBlocked('unbreakable', normName);
      }
      const name = target.name, requirePick = !!ctx.requirePick, requireDrops = !!ctx.requireDrops;
      const isShulkerBox = name === 'shulker_box' || name.endsWith('_shulker_box');
      const collect = ctx.collect ?? isShulkerBox, autoApproach = ctx.autoApproach ?? true;
      const view = this.driver.terrain(), desc = view.at(pos);
      if (desc.fenced || view.isWriteFenced(pos)) {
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

      const exclude = new Set();
      const deadline = Math.min(ctx.deadline ?? Infinity, Date.now() + (ctx.timeoutMs ?? 30000));
      for (let attempt = 0; attempt < 2; attempt++) {
        const timeoutMs = deadline - Date.now();
        if (timeoutMs <= 0) throw error(E.TIMEOUT, 'Dig approach deadline expired.', undefined);
        const reach = await this.approachBlock(pos, name, deriveOperationContext(op, { timeoutMs }), {
          exclude, direct: ctx.direct || !autoApproach,
          accept: (b: any) => {
            const reason = changedDigTarget(b, expectedBlock);
            return reason ? { ok: false, reason } : b.name === target.name && b.stateId === target.stateId
              ? { ok: true } : this.compatibleDigTarget(target, b, op, { requirePick, requireDrops });
          },
        });
        if (!reach.ok) return blockBlocked(reach.reason, this.driver.rawBlock(pos)?.name ?? null, reach);
        const startAir = this.getAirSupply(bot);
        const startOx = this.getOxygenLevel();
        const feet = cell(bot.entity.position), stand = { ...feet, y: this.driver.terrain().surfaceAt(feet) ?? feet.y };
        if (op.softYieldSignal?.aborted) {
          return blockBlocked('yielded_to_owner', name);
        }
        let gained = () => 0;
        let uncollected: any[] = [];
        // Capture pre-break drop entity IDs so pre-existing stuck drops are never misattributed as uncollected
        // or used to zero out waitForSpawnMs for the newly mined block's drop.
        const preBreakDropIds = new Set<number>();
        for (const e of Object.values(bot.entities ?? {}) as any[]) {
          if (e?.name === 'item' && e.isValid !== false && e.id != null) preBreakDropIds.add(e.id);
        }
        try {
          await this.cutBlock(target, pos, op, (p: any) => {
            if (ctx.canDig && !ctx.canDig()) throw error(E.POLICY_DENIED, 'Dig safety conditions changed.', undefined);
            authorizeCell(p);
          }, verifier, {
            requirePick, requireDrops, expectedBlock, witness: reach.witness, afterBreak: () => {
              const drops = this.getDropNames(name, bot.heldItem), total = () => [...drops].reduce((n, k) => n + this.driver.authoritativeCount(k), 0), before = total();
              gained = () => Math.max(0, total() - before);
              if (!ctx.direct && drops.size) {
                if (op.softYieldSignal?.aborted) return undefined;
                return collect
                  ? async () => {
                      if (op.softYieldSignal?.aborted) return;
                      const res = await this.pickup(
                        { origin: xyz(vec(pos).offset(0.5, 0.5, 0.5)), radius: 4.5, items: drops, timeoutMs: 3000, waitForSpawnMs: 500, ignoreDropIds: preBreakDropIds },
                        op,
                      );
                      uncollected = res?.remaining ?? [];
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
          let postBreakVerification = null;
          if (ctx?.isReflex && ctx?.reflexHazard === 'drowning') {
            const checkBreathOk = () => {
              const eye = WorldGeometry.pose(bot.entity);
              const eyePt = { x: eye.feet.x, y: eye.feet.y + eye.eyeHeight, z: eye.feet.z };
              const breathable = this.driver.terrain().breathable(eyePt);
              const curAir = this.getAirSupply(bot), curOx = this.getOxygenLevel();
              const airRising = (Number.isFinite(startAir) && Number.isFinite(curAir) && curAir > startAir) ||
                (Number.isFinite(startOx) && Number.isFinite(curOx) && curOx > startOx);
              return Boolean(breathable || airRising);
            };
            let breathRecovered = checkBreathOk();
            if (!breathRecovered) {
              const breathBudget = Math.min(450, Math.max(0, deadline - Date.now()));
              if (breathBudget > 0) {
                await this.driver.waitForCondition(op, checkBreathOk, breathBudget, [[bot, 'physicsTick'], [bot._client, 'entity_metadata']]);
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
        } catch (err: any) {
          if (op.signal.aborted) throw preserveOrAnnotateAbort(op.signal, op, err);
          guard();
          if (err.code === E.UNCONFIRMED_EFFECT) {
            return withPlayerPos({ status: 'unconfirmed', pos, block: name, dug: false, obtained: gained(), broken: false, effects: FX.UNKNOWN, reason: err.details?.reason ?? err.message });
          }
          if (err.code === E.BAD_ARGUMENT && err.details?.reason === 'pickaxe_tier') {
            return blockBlocked('needs_tool', name);
          }
          if (err.details?.dispatch === 'notSent') {
            const reason = err.details.reason;
            if (['air', 'unloaded', 'target_changed'].includes(reason)) return blockBlocked(reason, err.details.block ?? null, err.details);
            if (err.code === E.BODY_BUSY && reason) return blockBlocked(reason, name, err.details);
            if (err.code !== E.OUT_OF_REACH) throw err;
            if (attempt || ctx.direct || !autoApproach) return blockBlocked(reason ?? 'out_of_reach', name, err.details);
            exclude.add(key(stand));
            continue;
          }
          throw err;
        }
      }
    }, 'mc.dig', { x, y, z });
  }
}

// Thin compatibility shim for standalone unit tests that spread digAndPlaceDriverMethods onto mock hosts.
function compatDigAndPlace(host: MineflayerDriverHost): DigAndPlaceDriver {
  const ctrl = new DigAndPlaceDriver(host);
  const hostMap = host as unknown as Record<string, unknown>;
  const ctrlMap = ctrl as unknown as Record<string, unknown>;
  for (const k of [
    'miningChoice',
    'workWitness',
    'approachBlock',
    'pickup',
    'coupledDigCells',
    'cutBlock',
    'aimOnWire',
    'placeHit',
    'prepareJumpPlacement',
    'sendLookPacket',
  ] as const) {
    const fn = hostMap[k];
    if (typeof fn === 'function' && fn !== (digAndPlaceDriverMethods as Record<string, unknown>)[k]) {
      ctrlMap[k] = fn.bind(host);
    }
  }
  return ctrl;
}

export const digAndPlaceDriverMethods = {
  authoritativeItems(this: MineflayerDriverHost, bot: Parameters<typeof readAuthoritativeItems>[1], start = 9, end = 46) {
    return readAuthoritativeItems(this.ledger, bot, start, end);
  },
  dropNames(this: MineflayerDriverHost, name: string, item: unknown) {
    return resolveBlockDropNames(this.data?.blockLoot, name, item);
  },
  miningChoice(this: MineflayerDriverHost, ...args: Parameters<DigAndPlaceDriver['miningChoice']>) {
    return compatDigAndPlace(this).miningChoice(...args);
  },
  missingPick(this: MineflayerDriverHost, ...args: Parameters<DigAndPlaceDriver['missingPick']>) {
    return compatDigAndPlace(this).missingPick(...args);
  },
  workHit(this: MineflayerDriverHost, ...args: Parameters<DigAndPlaceDriver['workHit']>) {
    return compatDigAndPlace(this).workHit(...args);
  },
  sendLookPacket(this: MineflayerDriverHost, ...args: Parameters<DigAndPlaceDriver['sendLookPacket']>) {
    return compatDigAndPlace(this).sendLookPacket(...args);
  },
  aimOnWire(this: MineflayerDriverHost, ...args: Parameters<DigAndPlaceDriver['aimOnWire']>) {
    return compatDigAndPlace(this).aimOnWire(...args);
  },
  placeHit(this: MineflayerDriverHost, ...args: Parameters<DigAndPlaceDriver['placeHit']>) {
    return compatDigAndPlace(this).placeHit(...args);
  },
  prepareJumpPlacement(this: MineflayerDriverHost, ...args: Parameters<DigAndPlaceDriver['prepareJumpPlacement']>) {
    return compatDigAndPlace(this).prepareJumpPlacement(...args);
  },
  preparePlacement(this: MineflayerDriverHost, ...args: Parameters<DigAndPlaceDriver['preparePlacement']>) {
    return compatDigAndPlace(this).preparePlacement(...args);
  },
  placementInput(this: MineflayerDriverHost, ...args: Parameters<DigAndPlaceDriver['placementInput']>) {
    return compatDigAndPlace(this).placementInput(...args);
  },
  sendPlacement(this: MineflayerDriverHost, ...args: Parameters<DigAndPlaceDriver['sendPlacement']>) {
    return compatDigAndPlace(this).sendPlacement(...args);
  },
  workWitness(this: MineflayerDriverHost, ...args: Parameters<DigAndPlaceDriver['workWitness']>) {
    return compatDigAndPlace(this).workWitness(...args);
  },
  approachBlock(this: MineflayerDriverHost, ...args: Parameters<DigAndPlaceDriver['approachBlock']>) {
    return compatDigAndPlace(this).approachBlock(...args);
  },
  pickup(this: MineflayerDriverHost, ...args: Parameters<DigAndPlaceDriver['pickup']>) {
    return compatDigAndPlace(this).pickup(...args);
  },
  coupledDigCells(this: MineflayerDriverHost, ...args: Parameters<DigAndPlaceDriver['coupledDigCells']>) {
    return compatDigAndPlace(this).coupledDigCells(...args);
  },
  cutBlock(this: MineflayerDriverHost, ...args: Parameters<DigAndPlaceDriver['cutBlock']>) {
    return compatDigAndPlace(this).cutBlock(...args);
  },
  digAt(this: MineflayerDriverHost, ...args: Parameters<DigAndPlaceDriver['digAt']>) {
    return compatDigAndPlace(this).digAt(...args);
  },
};
