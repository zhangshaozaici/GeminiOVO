import { Vec3 } from 'vec3';
import { BROKEN_REPLACEMENT_BLOCKS, EFFECT_CERTAINTY as FX } from '../../contracts/index.js';
import { ActionTxnManager, type ActionTxnBodyLike, type ActionTxnObserved } from '../action-txn.js';
import { verifyPlacement } from '../placement-verifier.js';
import { miningDurability, miningWear, withMiningAdmission, type PolicyItemLike } from '../policies.js';
import { isEyeSubmerged } from '../world/work-quote.js';
import { parseToolInfo } from '../world-query/tool-snapshot.js';
import { admitDigWithQuote, breakable } from './dig-admission.js';
import {
  NavigationStop,
  asBlock,
  asExecutorErr,
  asRecord,
  blockName,
  doorUseCells,
  isTxnBody,
  stop,
  type ExecutorActionHost,
  type ExecutorBlockLike,
  type ExecutorEdgeLike,
  type ExecutorItemLike,
  type ExecutorTerrainLike,
  type ExecutorVec3,
  type ServerBlockPacketLike,
} from './executor-types.js';
import type { LocoStance } from './locomotion.js';
import { miningEstimate, shoreFoothold, toolAdmits } from './route-policy.js';
import { cell, key, offset } from './terrain.js';
import { WorldGeometry } from './work-geometry.js';

export async function executeOpen(ex: ExecutorActionHost, pos: ExecutorVec3, checkPlan = () => {}): Promise<void> {
  const { host, t, ctx } = ex;
  const b = t.at(pos), feet = ex.pose()!;
  if (!b.isWoodenDoorLike || (b.name?.endsWith('_trapdoor') && cell(feet).x === pos.x &&
    cell(feet).z === pos.z && feet.y >= pos.y && feet.y <= pos.y + 1.05)) stop('changed');
  const parts = doorUseCells(t, pos);
  if (!parts) stop('changed');
  if (b.properties.open) {
    if (parts.every(({ block }) => block.properties.open === true)) return;
    stop('changed');
  }
  const hit = ex.hit('use', pos);
  if (!hit) stop('no_pose');
  await ex.aim(new Vec3(hit.point.x, hit.point.y, hit.point.z));
  if (t.at(pos).stateId !== b.stateId || !ex.hit('use', pos, { witness: hit })) stop('no_pose');
  const expected = new Map<string, (packet: ServerBlockPacketLike) => boolean>(parts.map(({ pos: partPos, block }) => {
    ex.authorize('use', partPos);
    if (t.at(partPos).stateId !== block.stateId) stop('changed');
    return [key(partPos), asBlock(t.describe({ name: block.name, properties: { ...block.properties, open: true } }))];
  }));
  const txnBody: ActionTxnBodyLike | null = !host.body ? null
    : isTxnBody(host.body)
      ? host.body
      : {
          get epoch() { return host.body.epoch ?? ctx.epoch; },
          dimension: () => (typeof host.body.dimension === 'function' ? host.body.dimension() : host.dimension?.() ?? ctx.dimension ?? null),
          on: (event: string, fn: (...args: unknown[]) => void) => host.body.on?.(event, fn),
          off: (event: string, fn: (...args: unknown[]) => void) => host.body.off?.(event, fn),
          observedBlock: (p: ExecutorVec3) => asRecord(host.body.observedBlock?.(p) ?? host.rawBlock?.(p)),
          rawBlock: (p: ExecutorVec3) => host.body.rawBlock?.(p) ?? host.rawBlock?.(p) ?? null,
          blockAt: (p: ExecutorVec3) => host.body.blockAt?.(p) ?? host.bot?.blockAt?.(p) ?? null,
        };
  const txnMgr = host.actionTxn ?? (txnBody ? new ActionTxnManager({ body: txnBody, placementVerifier: host.verifier }) : null);
  let lateActive = false;
  const match = (obs: ActionTxnObserved) => {
    const ok = parts.every(({ pos: partPos }) => {
      const k = key(partPos), checkFn = expected.get(k);
      return obs.changedBlocks.some((cb) => key(cb.pos) === k && checkFn!({
        pos: cb.pos,
        state: cb.afterState,
        rawName: cb.afterState,
        stateId: cb.afterStateId,
        properties: cb.properties,
      }));
    });
    if (ok && lateActive) {
      lateActive = false;
      ex.clearWrite();
      for (const part of parts) host.memory?.resolveDoor(part.pos);
    }
    return ok;
  };
  const txnAbort = new AbortController();
  const forwardAbort = () => txnAbort.abort(ctx.signal?.reason);
  if (ctx.signal) {
    if (ctx.signal.aborted) forwardAbort();
    else ctx.signal.addEventListener('abort', forwardAbort, { once: true });
  }
  let txnDone = false, pump: Promise<void> | null = null;
  const startPump = () => {
    if (!host.sleep || pump || txnDone) return;
    pump = (async () => {
      const end = ex.now() + 1000;
      while (!txnDone && ex.now() < end) {
        try { await ex.sleep(25); }
        catch { txnAbort.abort(); break; }
        await Promise.resolve();
        await Promise.resolve();
      }
      if (!txnDone) txnAbort.abort();
    })();
  };
  const send = async () => {
    ex.markWrite('use', pos, expected);
    for (const part of parts) host.memory?.markDoor(part.pos, part.block.name ?? '');
    try {
      const res = await host.useDoor(pos, hit, ctx);
      if (res !== false) ex.inputsSent++;
      if (res !== false && host.sleep) {
        queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => queueMicrotask(startPump))));
      }
      return res;
    } catch (err: unknown) {
      if (!txnMgr || asExecutorErr(err).details?.dispatch === 'notSent') {
        ex.clearWrite();
        for (const part of parts) host.memory?.resolveDoor(part.pos);
      }
      throw err;
    }
  };
  try {
    const txn = await txnMgr!.run({
      epoch: ctx.epoch,
      dimension: ctx.dimension,
      signal: txnAbort.signal,
      mutationRecord: ctx.mutationRecord, softYieldSignal: ctx.softYieldSignal,
      writeCells: parts.map((p) => p.pos),
      timeoutMs: 1000,
      match,
      guard: () => { ex.guard(); checkPlan(); },
      beforeSend: () => { ex.guard(); checkPlan(); },
    }, send).finally(() => { txnDone = true; });
    if (pump) await pump;
    if (txn.dispatch === 'notSent') {
      ex.clearWrite();
      for (const part of parts) host.memory?.resolveDoor(part.pos);
      stop('changed');
    }
    if (txn.effects === FX.CONFIRMED && txn.goalMet === true) {
      ex.edits.opened++;
      ex.clearWrite();
      for (const part of parts) host.memory?.resolveDoor(part.pos);
      return;
    }
    lateActive = Boolean(txn.fencedCells?.length);
    throw new NavigationStop('unconfirmed_edit'); // Workaround for microsoft/TypeScript#63004 (allowUnreachableCode false positive in finally)
  } finally {
    txnDone = true;
    ctx.signal?.removeEventListener('abort', forwardAbort);
    if (pump) await (pump as Promise<void>).catch(() => {});
  }
}

export async function executeDig(
  ex: ExecutorActionHost,
  pos: ExecutorVec3,
  expected: { name?: string } | undefined,
  checkSupport = () => {},
  plannedTool?: string,
): Promise<void> {
  const { host, t, ctx } = ex;
  const admit = (item: PolicyItemLike | null | undefined) => !item || ((!plannedTool || item.name === plannedTool) &&
    miningDurability(item, item.name ? t.data?.itemsByName?.[item.name] : undefined) > miningWear(item));
  const isCleared = (b: ExecutorBlockLike) => Boolean(b.loaded && !b.fenced && !b.isHazard && !b.isWater && (b.isAir || !b.shapes.length));
  const check = (held = false, allowCleared = false, ownWrite: ExecutorVec3 | null = null) => {
    ex.authorize('dig', pos, { ownWrite }); checkSupport();
    const before = t.at(pos);
    if (before.fenced) stop('write_fence');
    if (!before.loaded) stop('changed');
    if (isCleared(before)) {
      if (allowCleared) return 'already_cleared';
      stop('changed');
    }
    if (!breakable(before) || before.isHazard || before.isWater) stop('changed');
    const submerged = isEyeSubmerged(ex.t, ex.motion.eye());
    const cost: number = withMiningAdmission(admit, () => miningEstimate(host.miningCost, (b: ExecutorBlockLike) => toolAdmits(host, b, { held }), pos, before,
      { grounded: ex.bot.entity.onGround !== false, submerged })) as number;
    if (!Number.isFinite(cost)) {
      if (expected && before.name !== expected.name) {
        const anyCost = miningEstimate(host.miningCost, (b: ExecutorBlockLike) => toolAdmits(host, b, { held: false }), pos, before,
          { grounded: ex.bot.entity.onGround !== false, submerged });
        if (Number.isFinite(anyCost)) stop('changed');
      }
      stop('needs_tool');
    }
    const snap = host.toolSnapshot?.() ?? host.body?.toolSnapshot?.() ?? null;
    const invTools = ex.bot?.inventory?.slots?.filter((i): i is ExecutorItemLike => Boolean(i && admit(i) && (parseToolInfo(i.name) || i.type != null || i.itemId != null))) ?? [];
    const snapTools = snap?.usableTools?.filter((i) => admit(i)) ?? [];
    const hasRealTools = Boolean(snapTools.length || invTools.length);
    const heldSlot = snap?.heldSlot ?? (Number.isInteger(ex.bot?.quickBarSlot) ? 36 + ex.bot.quickBarSlot! : ex.bot?.heldItem?.slot);
    const toolContext = hasRealTools ? {
      items: snapTools.length ? snapTools : invTools,
      held: (snapTools.length ? snapTools : invTools).find((i) => heldSlot != null && i.slot === heldSlot) ?? (admit(ex.bot?.heldItem) ? ex.bot?.heldItem : null),
      effects: ex.bot?.entity?.effects ?? {},
      helmet: ex.bot?.inventory?.slots?.[5] ?? null,
    } : null;
    const useMockedCost = Boolean(host.miningCost || !hasRealTools);
    const quoteTerrain = ownWrite ? t.withoutWriteFences(key(ownWrite)) : t;
    const rawB = host.rawBlock?.(pos);
    const quoted = admitDigWithQuote({
      terrain: quoteTerrain,
      pose: {
        feet: ex.pose()!,
        width: ex.bot.entity.width ?? 0.6,
        height: ex.bot.entity.height ?? 1.8,
        eyeHeight: ex.bot.entity.eyeHeight ?? 1.62,
        onGround: ex.bot.entity.onGround !== false,
        airSupply: ex.motion.airSupply?.(),
        oxygenLevel: ex.oxygenLevel(),
      },
      targetPos: pos,
      rawBlock: rawB ? { ...rawB, harvestTools: rawB.harvestTools ?? undefined } : before,
      toolContext,
      mockedCostMs: useMockedCost ? cost : null,
      worldProfile: host.worldProfile,
      dimension: ctx.dimension ?? host.dimension?.(),
      allowWater: ex.spec.allowWater !== false,
      requireAirPocket: false,
      corridorCells: [cell(ex.pose()!), pos],
      receiptTailMs: 180,
      airSupply: ex.motion.airSupply?.(),
      oxygenLevel: ex.oxygenLevel(),
    });
    if (!quoted.ok) {
      if (quoted.reason === 'no_pose' && !held && !host.cut && host.prepareDig) {
        // Allow prepareDig to move/adjust pose before final hit verification.
      } else if (quoted.reason !== 'no_pose' || held) {
        stop(quoted.reason ?? 'changed');
      }
    }
    return before;
  };
  if (ex.edits.broken >= ex.spec.maxBreak) stop('edit_budget');
  if (check(false, true) === 'already_cleared') return;
  const b = host.rawBlock(pos);
  if (!b) stop('changed');
  const mark = () => {
    const expectedPairs: Array<[string, (p: ServerBlockPacketLike) => boolean]> = [
      [key(pos), (p) => BROKEN_REPLACEMENT_BLOCKS.has(blockName(p)) && (p.stateId == null || p.stateId !== b.stateId)],
    ];
    const coupled = ex.host.coupledDigCells?.(b, pos) ?? ex.host.body.coupledDigCells?.(b, pos) ?? [];
    for (const cp of coupled) {
      const ck = key(cp);
      if (ck !== key(pos)) expectedPairs.push([ck, (p) => BROKEN_REPLACEMENT_BLOCKS.has(blockName(p))]);
    }
    ex.markWrite('dig', pos, expectedPairs);
  };
  try {
    if (host.cut) {
      const wasLocked = Boolean(ex.host.verifier?.isWriteLocked?.(key(pos)));
      await withMiningAdmission(admit, () => host.cut!(b, pos, (p) => {
        const own = !wasLocked && key(p) === key(pos) ? p : null;
        if (key(p) !== key(pos)) ex.authorize('dig', p, { ownWrite: own });
        check(true, false, own); mark(); ex.inputsSent++;
      }, ctx));
    } else {
      await host.prepareDig?.(b); ex.guard();
      const hit = ex.hit('dig', pos);
      if (!hit) stop('no_pose');
      await ex.aim(new Vec3(hit.point.x, hit.point.y, hit.point.z));
      await host.verifier!.verifyDig({
        epoch: ctx.epoch ?? host.body.epoch,
        pos,
        prevStateId: b.stateId,
        signal: ctx.signal,
        mutationRecord: ctx.mutationRecord,
        receiptScope: (p) => ex.receiptScope(p),
        beforeSend: () => {
          check(true, false, pos);
          const live = host.rawBlock(pos);
          if (!live || !ex.hit('dig', pos, { witness: hit })) stop('no_pose');
          return live;
        },
      }, (live) => { mark(); const sent = host.sendDig?.(live, hit); if (sent !== false) ex.markInput(); return sent; });
    }
  } catch (err: unknown) {
    const e = asExecutorErr(err);
    if (e.details?.dispatch === 'notSent' || (e.details?.reason === 'aborted_clean' && e.details?.effects === FX.CONFIRMED)) {
      ex.clearWrite();
      if (e.details?.dispatch === 'notSent' && e.code === 'OUT_OF_REACH') stop('no_pose');
    }
    if (!ex.pendingWrite && e.details?.reason === 'pickaxe_tier') stop('needs_tool');
    throw err;
  }
  ex.clearWrite(); ex.edits.broken++; ex.guard();
}

export async function executePillar(
  ex: ExecutorActionHost,
  pos: ExecutorVec3,
  material: string | undefined,
  recheck: (terrain?: ExecutorTerrainLike, ownWrite?: ExecutorVec3 | null) => void = () => {},
): Promise<void> {
  const { ctx, host } = ex, body = host.body;
  if (!material || body.authoritativeCount(material) < 1) stop('missing_scaffold');
  const cur = ex.t.at(pos);
  if (ex.edits.placed >= ex.spec.maxPlace || !cur.loaded || cur.fenced || !(cur.isAir || cur.isReplaceable) || cur.isWater || cur.isHazard) stop('changed');
  ex.authorize('place', pos, { allowReplaceable: true });
  const packet = {
    pos, block: material, epoch: ctx.epoch,
    pose: { stand: pos, support: offset(pos, 0, -1, 0), face: offset(pos, 0.5, 0.0001, 0.5), jumping: true },
  };
  const revision = ex.corrections, validate = (terrain: ExecutorTerrainLike = ex.t, ownWrite: ExecutorVec3 | null = null) => {
    const at = cell(ex.pose()!);
    if (ex.corrections !== revision) stop('correction');
    if (at.x !== pos.x || at.z !== pos.z) stop('no_pose');
    recheck(terrain, ownWrite);
  };
  validate();
  let release: (() => void) | undefined | null;
  try {
    if (body.preparePlacement) {
      try { release = await body.preparePlacement(packet, ctx); }
      catch (err: unknown) {
        const e = asExecutorErr(err);
        if (e.code !== 'OUT_OF_REACH' || e.details?.dispatch !== 'notSent') throw err;
        const jumped = e.details.jumpDispatched || ex.bot.entity.onGround === false;
        ex.clear();
        if (jumped) { ex.inputsSent++; await ex.settleLanding(); }
        stop('no_pose');
      }
      ex.inputsSent++;
    }
    const prepT = (typeof host.terrainForPrepared === 'function' ? host.terrainForPrepared(packet) : null) ?? ex.t;
    if (body.authoritativeCount(material) < 1) stop('missing_scaffold');
    ex.authorize('place', pos, { terrain: prepT, allowReplaceable: true, ownWrite: pos });
    const liveCur = prepT.at(pos);
    if (!liveCur.loaded || liveCur.isWater || liveCur.isHazard || ex.occupied(pos)) stop('changed');
    let started = 0;
    const receipt = verifyPlacement(body, host.verifier!, packet, ctx, {
      receiptScope: (p: ServerBlockPacketLike) => ex.receiptScope(p),
      authorize: () => {
        ex.authorize('place', pos, { terrain: prepT, allowReplaceable: true, ownWrite: pos });
        validate(prepT, pos); ex.markWrite('place', pos, [[key(pos), asBlock(prepT.describe(material))]]);
        ex.inputsSent++; started = ex.now();
      },
    });
    release?.(); release = null; await receipt;
    ex.clearWrite(); ex.edits.placed++;
    ctx.onPlaceConfirm?.(Math.max(0, ex.now() - started));
    ex.guard();
  } catch (err: unknown) {
    if (asExecutorErr(err).details?.dispatch === 'notSent') ex.clearWrite();
    throw err;
  } finally { release?.(); }
}

export async function executePlaceFoothold(
  ex: ExecutorActionHost,
  edge: ExecutorEdgeLike,
  from: LocoStance,
  checkPlan: () => void,
): Promise<void> {
  const { ctx, host } = ex, { body } = host, { pos, support } = edge.foothold!, material = edge.material!;
  const validate = (t: ExecutorTerrainLike = ex.t, ownWrite: ExecutorVec3 | null = null) => {
    checkPlan();
    if (ex.edits.placed >= ex.spec.maxPlace) stop('edit_budget');
    if (body.authoritativeCount(material) < 1) stop('missing_scaffold');
    ex.authorize('place', pos, { terrain: t, ownWrite, foothold: true });
    const quote = shoreFoothold(t, from, pos, WorldGeometry.pose(ex.bot.entity), {
      airSupply: ex.motion.airSupply(), oxygenLevel: ex.oxygenLevel(),
      receiptMs: host.memory?.placeConfirmTailMs ?? 250,
    });
    if (!quote || key(quote.hit.support) !== key(support) || ex.occupied(edge, from)) stop('no_pose');
    return quote.hit;
  };
  const hit = validate();
  const packet = {
    pos, block: material, epoch: ctx.epoch, dimension: ctx.dimension,
    allowSupport: (_target: ExecutorVec3, p: ExecutorVec3) => key(p) === key(support),
    pose: { stand: from, support, face: hit.point, jumping: false },
  };
  let release: (() => void) | undefined, started = 0;
  try {
    release = await body.preparePlacement!(packet, ctx);
    const t = host.terrainForPrepared?.(packet) ?? ex.t;
    await verifyPlacement(body, host.verifier!, packet, ctx, {
      receiptScope: (p: ServerBlockPacketLike) => ex.receiptScope(p),
      authorize: () => {
        validate(t, pos);
        ex.markWrite('place', pos, [[key(pos), asBlock(t.describe(material))]]);
        ex.inputsSent++; started = ex.now();
      },
    });
    ex.clearWrite(); ex.edits.placed++;
    ctx.onPlaceConfirm?.(Math.max(0, ex.now() - started));
  } catch (err: unknown) {
    if (asExecutorErr(err).details?.dispatch === 'notSent') ex.clearWrite();
    throw err;
  } finally { release?.(); }
}
