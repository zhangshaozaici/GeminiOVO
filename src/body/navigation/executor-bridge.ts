import { Vec3 } from 'vec3';
import { verifyPlacement } from '../placement-verifier.js';
import { bridgeAfterReceipt, checkBridge, edgeBrake, scaffoldSupply, settledBridgeGround } from './bridging.js';
import { collectBridgeClearanceCells } from './edit-macros.js';
import {
  asBlock,
  asExecutorErr,
  stop,
  xyz,
  type BridgeMacroLike,
  type ExecutorActionHost,
  type ExecutorEdgeLike,
  type ExecutorTerrainLike,
  type ExecutorVec3,
  type ServerBlockPacketLike,
} from './executor-types.js';
import type { LocoStance } from './locomotion.js';
import { NavigationMovements } from './movements.js';
import { EntityIndex, naturalScaffolds } from './route-policy.js';
import { cell, key, offset } from './terrain.js';
import { STOP_XZ } from './work-geometry.js';

function bridgeView(ex: ExecutorActionHost, excludedLocks: Set<string> | null = null) {
  const terrain = excludedLocks?.size ? ex.t.withoutWriteFences(excludedLocks).cached() : ex.t.cached();
  return new NavigationMovements({
    terrain, spec: ex.spec, goal: ex.ctx.goal,
    lockedCells: ex.host.verifier
      ? { has: (k: string) => Boolean((!excludedLocks?.has(k) && ex.host.verifier!.isWriteLocked?.(k)) || ex.host.verifier!.uncertainCells?.has(k)) }
      : undefined,
    entities: new EntityIndex(ex.bot.entities, ex.bot.entity), worldProfile: ex.host.worldProfile,
    dimension: ex.ctx.dimension, blockPolicy: ex.host.blockPolicy, bridgeSupply: scaffoldSupply(ex.host, naturalScaffolds),
  });
}

function bridgeMotion(ex: ExecutorActionHost, nextBack = false) {
  return { nextBack, jumpQueued: ex.bot.jumpQueued, mounted: !!ex.bot.vehicle };
}

async function approachSide(ex: ExecutorActionHost, m: BridgeMacroLike): Promise<void> {
  const { bot } = ex, e = bot.entity, p = ex.pose()!, revision = ex.corrections;
  await ex.aim(new Vec3(p.x - m.dx, p.y + (e.eyeHeight ?? 1.62), p.z - m.dz));
  for (let i = 0; i < 60; i++) {
    ex.guard();
    if (ex.corrections !== revision) stop('correction');
    const brake = edgeBrake(ex.t, m, e, bridgeMotion(ex));
    if (!brake.safe) {
      if (!ex.t.at(m.cells[0]).isAir) stop('changed');
      stop('no_pose');
    }
    if (brake.ready) return;
    const back = !brake.visible && !brake.coastVisible && edgeBrake(ex.t, m, e, bridgeMotion(ex, true)).safe;
    const release = () => ex.control('back', false);
    if (back) { ex.bot.once('physicsTick', release); ex.control('back', true); }
    try { await ex.tick(); }
    finally { if (back) { ex.bot.off('physicsTick', release); release(); } }
  }
  stop('no_pose');
}

async function prepareHeldBridge(
  ex: ExecutorActionHost,
  packet: {
    pos: ExecutorVec3;
    allowSupport: (target: ExecutorVec3, support: ExecutorVec3) => boolean;
    pose: { support: ExecutorVec3 };
  },
) {
  const { body, rawBlock } = ex.host, { bot } = ex;
  const observe = (witness?: unknown) => body.placeHit!(packet.pos, bot, packet.allowSupport, true, witness);
  const hit = observe();
  if (!hit) stop('no_pose');
  const vec = (p: ExecutorVec3) => new Vec3(p.x, p.y, p.z);
  await ex.aim(vec(hit.point));
  return () => {
    const live = observe(hit), support = live && (rawBlock ? rawBlock(live.support) : body.rawBlock?.(live.support));
    if (!support || key(support.position) !== key(packet.pose.support) ||
        key(offset(support.position, live.normal.x, live.normal.y, live.normal.z)) !== key(packet.pos)) stop('no_pose');
    return () => {
      ex.guard();
      const sent = bot._genericPlace!(support, vec(live.normal), { forceLook: 'ignore', swingArm: 'right', delta: vec(live.delta) });
      if (sent !== false) ex.markInput();
      return sent;
    };
  };
}

export async function executeBridgeStep(
  ex: ExecutorActionHost,
  edge: ExecutorEdgeLike,
  from: LocoStance,
  checkPlan: () => void,
  { keepBridgeBrake = false }: { keepBridgeBrake?: boolean } = {},
): Promise<void> {
  const { host, ctx, bot } = ex, { body } = host, m = edge.bridge!, pos = m.cells[0], cap = m.stage === 'cap';
  const budget = () => ex.spec.maxPlace - ex.edits.placed;
  const native = typeof body.placeHit === 'function' && typeof bot._genericPlace === 'function';
  const validate = (held = false, reservedCells: readonly ExecutorVec3[] | null = null) => {
    ex.guard();
    checkPlan();
    if ((!native && !body.preparePlacement) || !Number.isInteger(body.authoritativeInventorySeq?.())) stop('missing_scaffold');
    if (budget() < m.cells.length) stop('edit_budget');
    const ownSet = reservedCells ? new Set(reservedCells.map(key)) : null;
    const view = bridgeView(ex, ownSet), current = checkBridge(view, m, budget());
    if (!current) {
      const denied = view.failureInfo()?.[0];
      if (denied) stop(denied);
      if (m.cells.some((c) => view.lockedCells?.has(key(c)) || (!ownSet?.has(key(c)) && view.terrain.isWriteFenced?.(c)) || view.terrain.at(c).fenced))
        stop('write_fence');
      stop('changed');
    }
    for (const c of m.cells) ex.authorize('place', c, { terrain: view.terrain as ExecutorTerrainLike, allowReplaceable: false, ownWrite: ownSet?.has(key(c)) ? c : null });
    if (held && !view.bridgeSupply.some((s: { held?: boolean; material?: string; count: number }) => s.held && s.material === m.material && s.count >= m.cells.length))
      stop('missing_scaffold');
    return current;
  };
  if (cap && (!ex.confirmedBase || key(ex.confirmedBase.cells[0]) !== key(m.support))) stop('changed');
  const initial = validate(), p = ex.pose()!;
  if (key(cell(p)) !== key(from) || bot.entity.onGround !== true) stop('no_pose');
  const alreadyBraked = ex.bridgeBrake;
  ex.bridgeCarry = false;
  ex.bridgeBrake = true; ex.clear();
  if (!cap && ex.spec.maxBreak > ex.edits.broken) {
    const clearCells = collectBridgeClearanceCells(ex.t, from, edge);
    const checkStandingSupport = () => {
      checkPlan();
      if (ex.t.surfaceAt(from) !== from.y || bot.entity.onGround === false) stop('changed');
    };
    for (const clearPos of clearCells) {
      if (ex.edits.broken >= ex.spec.maxBreak) break;
      const b = ex.t.at(clearPos);
      if (b.loaded && !b.fenced && !b.isAir && !b.isWater && !b.isHazard) {
        await ex.dig(clearPos, { name: b.name }, checkStandingSupport);
      }
    }
  }
  const v = bot.entity.velocity;
  if (!alreadyBraked && v?.y === 0 && v.x === 0 && v.z === 0 && Math.hypot(p.x - from.x - 0.5, p.z - from.z - 0.5) <= STOP_XZ) {
    await ex.tick();
    if (!bot.entity.onGround) await ex.tick();
    const stCheck = ex.stance();
    if (!stCheck || key(stCheck) !== key(from)) stop('no_pose');
  }
  if (cap ? !settledBridgeGround(ex.t, bot.entity, bridgeMotion(ex)) :
      !edgeBrake(ex.t, m, bot.entity, bridgeMotion(ex)).safe) stop('no_pose');
  const held = () => scaffoldSupply(host, naturalScaffolds).some((s: { held?: boolean; material?: string; count: number }) => s.held && s.material === m.material && s.count >= m.cells.length);
  if (!held()) {
    const item = initial.slot != null ? bot.inventory.slots[initial.slot] : null;
    if (item && body.equip && ctx.wait) await body.equip(item, { ...ctx, bot });
    else if (body.equipItem && m.material) await body.equipItem({ item: m.material, destination: 'hand' }, ctx);
    else stop('missing_scaffold');
    ex.guard();
  }
  if (!held()) stop('missing_scaffold');
  if (!cap) await approachSide(ex, m);
  const allowSupport = (_target: ExecutorVec3, support: ExecutorVec3) => key(support) === key(m.support);
  const liveHit = (): { point: ExecutorVec3 } | null => {
    if (!cap) {
      const brake = edgeBrake(ex.t, m, bot.entity, bridgeMotion(ex));
      return brake.ready && brake.hit ? brake.hit : null;
    }
    const { position: posNow, velocity: velNow } = bot.entity;
    const vx = velNow?.x ?? 0, vz = velNow?.z ?? 0;
    if (!settledBridgeGround(ex.t, bot.entity, bridgeMotion(ex)) || Math.abs(posNow.y - from.y) > 0.01 || Math.hypot(vx, vz) > 0.025 ||
        Math.hypot(posNow.x - from.x - 0.5, posNow.z - from.z - 0.5) > STOP_XZ) return null;
    return ex.hit('place', pos, { allowSupport });
  };
  const hit = liveHit();
  if (!hit) {
    if (!ex.t.at(pos).isAir) stop('changed');
    stop('no_pose');
  }
  const packet = {
    pos, block: m.material, epoch: ctx.epoch, dimension: ctx.dimension, allowSupport,
    pose: { stand: from, support: m.support, face: hit.point, jumping: false },
  };
  const revision = ex.corrections;
  let release: (() => void) | undefined, prepareInput: (() => () => unknown) | undefined, started = 0, verifying = false;
  try {
    if (native) prepareInput = await prepareHeldBridge(ex, packet);
    else release = await body.preparePlacement!(packet, ctx);
    ex.guard();
    verifying = true;
    const r = await verifyPlacement(body, host.verifier!, packet, ctx, {
      receiptScope: (pkt: ServerBlockPacketLike) => ex.receiptScope(pkt),
      prepareInput,
      authorize: () => {
        validate(true, m.cells);
        if (revision !== ex.corrections || !liveHit() || ex.occupied(pos)) stop('no_pose');
        ex.markWrite('place', pos, [[key(pos), asBlock(ex.t.describe(m.material))]], ctx.dimension);
        ex.inputsSent++; ex.watch.pause(); started = ex.now();
      },
    });
    if (r?.confirmed !== true || r.effects !== 'confirmed') stop('unconfirmed_edit');
    ex.clearWrite(); ex.edits.placed++;
    (ex.confirmedBridgeCells ??= []).push(xyz(pos));
    ctx.onPlaceConfirm?.(Math.max(0, ex.now() - started));
  } catch (err: unknown) {
    const e = asExecutorErr(err);
    if (e.details?.dispatch === 'notSent') ex.clearWrite();
    else if (verifying && (ex.pendingWrite || e.code === 'UNCONFIRMED_EFFECT' || e.reason === 'unconfirmed_edit')) {
      ex.pendingWrite ??= { action: 'place', pos: xyz(pos), epoch: ctx.epoch, dimension: ctx.dimension };
      ex.bridgeInDoubt = true;
      stop('unconfirmed_edit');
    }
    throw err;
  } finally { try { release?.(); } finally { ex.clear(); } }
  ex.guard();
  if (revision !== ex.corrections || !bridgeAfterReceipt(bridgeView(ex), m, budget())) stop('changed');
  if (m.primitive === 'StairBridge' && !cap) ex.confirmedBase = m;
  if (cap) {
    ex.confirmedBase = null;
    ex.bridgeBrake = false; ex.clear();
    try { if (!(await ex.travel(edge, from))) stop('changed'); } finally { ex.clear(); }
  } else {
    if (!(await ex.travel({ ...edge, stopXz: 0.075, motion: 'walk' }, from))) stop('changed');
    ex.clear();
    for (let n = 0; n < 4 && Math.hypot(bot.entity.velocity?.x ?? 0, bot.entity.velocity?.z ?? 0) > 0.025; n++) await ex.tick();
    const stAfter = ex.stance();
    if (!stAfter || key(stAfter) !== key(edge)) stop('changed');
    if (keepBridgeBrake && m.primitive === 'BridgeAcross') {
      ex.bridgeCarry = true;
    } else {
      ex.bridgeCarry = false;
      ex.bridgeBrake = false;
    }
    ex.clear();
  }
}
