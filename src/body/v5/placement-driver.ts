import { ContractError, ERROR_CODES as E } from '../../contracts/index.js';
import type { DriverOperationHandle, MineflayerDriverHost } from '../driver-types.js';
import {
  notSent,
  type FootprintCellInput,
  type MutationRecordLike,
  type PlacementVerifier,
} from '../placement-verifier.js';
import { WorldGeometry, placementCells } from '../navigation/work-geometry.js';
import { cell, key, offset } from '../navigation/terrain.js';
import type {
  GeometryHit,
  GeometryHitOpts,
  GeometryMode,
  GeometryPose,
  GeometryPoseInput,
  TerrainCellDesc,
  TerrainViewLike as NavTerrainViewLike,
} from '../navigation/types.js';
import type { DispatchContextLike } from '../world/types.js';
import { handSlot } from '../inventory/player-slots.js';
import { compilePlacementSpec } from '../world/placement-spec.js';
import { canWriteClientPacket, writeClientPacket } from '../protocol/protocol-adapter.js';
import {
  abortReason,
  dispatchInput,
  error,
  interrupted,
  isInteractiveBlock,
  lookAngles,
  samePoint,
  vec,
  wholeNotSent,
} from '../world/driver-helpers.js';
import {
  asFiniteNumber,
  asRecord,
  type BlockLike,
  type ConnectedMineflayerBotLike,
  type EntityLike,
  type MineflayerBotLike,
  type OperationContextLike,
  type SlotItemLike,
  type UnknownRecord,
  type Vec3Like,
  type WorkHitLike,
} from '../protocol/types.js';

export type { GeometryMode, TerrainCellDesc };
export type DigTerrainView = NavTerrainViewLike;

export interface DigHitLike extends WorkHitLike {
  point: Vec3Like;
  normal: Vec3Like;
  face: Vec3Like;
  delta: Vec3Like;
  support: Vec3Like;
  jumping?: boolean;
  yawHint?: number;
  pitchHint?: number;
}

type GeometryPoseWithFeet = GeometryPoseInput & { feet: Vec3Like };

export interface DigGeometryLike {
  hit(mode: GeometryMode, pose: GeometryPoseInput | null | undefined, pos: Vec3Like, opts?: GeometryHitOpts): DigHitLike | null;
  ready(mode: GeometryMode, pose: GeometryPoseWithFeet, pos: Vec3Like, opts?: GeometryHitOpts): DigHitLike | null;
  diagnoseHit(mode: GeometryMode, pose: GeometryPoseWithFeet, pos: Vec3Like): { ok: boolean; hit?: DigHitLike; reason?: string; blockerPos?: Vec3Like; occluderPos?: Vec3Like };
}

export interface DigBlockLike extends BlockLike {
  canHarvest?(toolType: number | null): boolean;
  digTime?(toolType: number | null, ...args: unknown[]): number;
}

interface PlacementSpecLike {
  block?: string;
  expectedItem?: string;
  inPlaceMerge?: boolean;
  footprint?: Array<{ pos: Vec3Like; expectedProps?: UnknownRecord; [key: string]: unknown }>;
  [key: string]: unknown;
}

interface PreparedPlacementState {
  packet: UnknownRecord;
  guard: () => void;
  release: () => void;
  hit: DigHitLike;
  sneaking: boolean;
  opts: UnknownRecord & { footprint?: unknown; placementSpec?: PlacementSpecLike | null };
  cells: Vec3Like[];
  material: string;
  dimension: string;
}

export interface WitnessRecord {
  epoch: number;
  dimension?: string;
  sectionRev: unknown;
  stateId?: number;
  name: string;
  cellKey: string;
  pose: { feet: Vec3Like; eyeHeight?: number; [key: string]: unknown };
  hit: DigHitLike;
  [key: string]: unknown;
}

export interface WitnessOutcome {
  ok: boolean;
  witness?: WitnessRecord;
  reason?: string;
  blockerPos?: Vec3Like;
  occluderPos?: Vec3Like;
  [key: string]: unknown;
}

export interface MiningChoiceOptions {
  requirePick?: boolean;
  requireHarvestTool?: boolean;
  requireDrops?: boolean;
  harvestToolNames?: Set<string> | null;
  medium?: unknown;
}

export interface MiningChoiceResult {
  reason?: string;
  item?: SlotItemLike | null;
  timeMs?: number;
  costMs: number;
  swap?: boolean;
}

export type DigVerifierLike = Pick<PlacementVerifier, 'verifyDig'> & {
  reconcileUncertainDig?: PlacementVerifier['reconcileUncertainDig'];
};

export interface DigPlaceHost {
  readonly driver: MineflayerDriverHost;
  getItems(bot: ConnectedMineflayerBotLike, start?: number, end?: number): SlotItemLike[];
  getDropNames(name: string, item: unknown): Set<string>;
  equipItemForDig(item: SlotItemLike, op: DriverOperationHandle): Promise<unknown>;
  unequipHandForDig(op: DriverOperationHandle): Promise<unknown>;
  getAirSupply(bot: ConnectedMineflayerBotLike): number | null | undefined;
  getOxygenLevel(): number | null | undefined;
}

export function waitOp<T>(op: OperationContextLike, value: Promise<T> | T): Promise<Awaited<T>> {
  const fn = op.wait;
  if (typeof fn === 'function') {
    return (fn as (v: Promise<T> | T) => Promise<Awaited<T>>)(value);
  }
  return Promise.resolve(value) as Promise<Awaited<T>>;
}

export function asDigGeometry(raw: object): DigGeometryLike {
  return raw as DigGeometryLike;
}

export function poseOf(
  bot: MineflayerBotLike | { entity?: { position?: Vec3Like; eyeHeight?: number; width?: number; height?: number; [key: string]: unknown } | null },
): GeometryPose {
  const entity = bot.entity;
  if (!entity || !entity.position) throw new TypeError('Bot entity position is required for work geometry.');
  return WorldGeometry.pose(entity as EntityLike & { position: Vec3Like });
}

function dispatchCtx(op: OperationContextLike): DispatchContextLike {
  if (typeof op.guard !== 'function') throw new TypeError('Operation context requires guard().');
  return op as OperationContextLike & DispatchContextLike;
}

function asStringSet(value: unknown): { add(v: string): unknown; delete(v: string): unknown } | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (typeof v.add === 'function' && typeof v.delete === 'function') {
    return value as { add(v: string): unknown; delete(v: string): unknown };
  }
  return null;
}

export function sendLookPacket(yaw: number, pitch: number, op: OperationContextLike): void {
  const bot = op.bot;
  op.guard?.();
  if (!bot?.entity || !canWriteClientPacket(bot)) return;
  bot.entity.yaw = yaw; bot.entity.pitch = pitch;
  if (dispatchInput<unknown>(dispatchCtx(op), () => writeClientPacket(bot, 'look', {
    yaw: (Math.PI - yaw) * 180 / Math.PI,
    pitch: -pitch * 180 / Math.PI, onGround: !!bot.entity?.onGround,
  })) === false)
    throw notSent(error(E.OUT_OF_REACH, 'The server-facing rotation was not dispatched.', undefined));
}

export async function aimOnWire(
  point: Vec3Like,
  op: DriverOperationHandle,
  { yawHint, pitchHint }: { yawHint?: number; pitchHint?: number } = {},
): Promise<void> {
  const { bot, guard } = op;
  if (Number.isFinite(yawHint) || Number.isFinite(pitchHint)) {
    if (typeof bot.look !== 'function') throw notSent(error(E.NO_PLACEMENT_POSE, 'This host cannot orient a placement.', undefined));
    const [yaw, pitch] = lookAngles(bot.entity, point);
    await waitOp(op, dispatchInput(op, () => bot.look?.(yawHint ?? yaw, pitchHint ?? pitch, true)));
  } else await waitOp(op, dispatchInput(op, () => bot.lookAt?.(vec(point), true)));
  guard();
  const [yaw, pitch] = lookAngles(bot.entity, point);
  sendLookPacket(yawHint ?? yaw, pitchHint ?? pitch, op);
}

function placementGeometry(driver: MineflayerDriverHost, packet: UnknownRecord) {
  const pos = packet.pos as Vec3Like;
  const block = String(packet.block ?? '');
  const t = driver.terrain();
  const packetFootprint = Array.isArray(packet.footprint)
    ? (packet.footprint as Array<{ pos: Vec3Like; expectedProps?: UnknownRecord }>)
    : undefined;
  const described = t.describe?.(block);
  const spec = (packet.placementSpec ?? packet.spec ?? ((packet.props || (described && !described.isFullBlock) &&
    block !== 'torch' && block !== 'soul_torch') ? compilePlacementSpec(t, {
      pos, block, props: packet.props ?? packetFootprint?.find((f) => key(f.pos) === key(pos))?.expectedProps,
    }) : null)) as PlacementSpecLike | null;
  const footprint = packetFootprint ?? spec?.footprint;
  const poseRec = asRecord(packet.pose);
  const opts: UnknownRecord & { placementSpec: PlacementSpecLike | null; footprint: PlacementSpecLike['footprint'] } = {
    placementSpec: spec, footprint,
    clickHeight: packet.clickHeight, delta: packet.delta,
    yawHint: packet.yawHint ?? poseRec?.yawHint, pitchHint: packet.pitchHint ?? poseRec?.pitchHint, nonFull: packet.nonFull,
  };
  const cells = placementCells(pos, opts) as Vec3Like[] | null;
  if (!cells || (spec?.block && spec.block !== block) || (spec?.footprint && (cells.length !== spec.footprint.length ||
     !spec.footprint.every((f) => cells.some(p => key(p) === key(f.pos))))))
    throw notSent(error(E.BAD_ARGUMENT, 'Placement footprint does not match the block and anchor.', undefined));
  return { opts, cells, footprint };
}

function authorizePlacementCells(driver: MineflayerDriverHost, cells: Vec3Like[], dimension: string, _opts?: UnknownRecord): DigTerrainView {
  const policy = driver.navigationPort?.blockPolicy ?? driver.blockPolicy;
  const profile = driver.navigationPort?.profile ?? driver.profile.name;
  const t = driver._placementTerrain();
  for (const pos of cells) {
    if (driver.isProtectedCell(pos, dimension)) throw notSent(error(E.PROTECTED_REGION, 'Placement footprint intersects a protected region.', undefined));
    const target = t.at(pos);
    const isEmptyOrReplaceable = target.isAir === true || target.isReplaceable === true ||
      Boolean(_opts?.allowWaterReplace && target.isWaterVolume === true);
    const request = { action: 'place', worldProfile: profile, dimension, pos, isTargetEmpty: isEmptyOrReplaceable };
    if (target.loaded && isEmptyOrReplaceable && !target.isHazard) {
      const verdict = policy.checkWrite(request);
      if (!verdict.allowed) {
        throw notSent(error(verdict.code ?? E.POLICY_DENIED, verdict.reason ?? 'Placement denied by block write policy.', undefined));
      }
      continue;
    }
    throw notSent(error(E.NO_PLACEMENT_POSE, 'Placement footprint is not empty.', undefined));
  }
  return t;
}

export function placeHit(
  driver: MineflayerDriverHost,
  pos: Vec3Like,
  bot: MineflayerBotLike | { entity?: { position?: Vec3Like; eyeHeight?: number; width?: number; height?: number; [key: string]: unknown } | null },
  allowSupport?: (target: Vec3Like, support: Vec3Like) => boolean,
  sneaking?: boolean,
  witness?: DigHitLike | null,
  options: UnknownRecord = {},
): DigHitLike | null {
  const geometry: DigGeometryLike = options.placementTerrain
    ? (new WorldGeometry(options.placementTerrain as NavTerrainViewLike) as DigGeometryLike)
    : asDigGeometry(driver.geometry());
  const pose = poseOf(bot);
  const crouchAccept = sneaking && pose.eyeHeight > 1.27
    ? (hit: GeometryHit) => Boolean(geometry.hit('place', { ...pose, eyeHeight: 1.27, height: 1.5 }, pos, { ...options, allowSupport, witness: hit }))
    : null;
  const customAccept = typeof options.acceptHit === 'function' ? (options.acceptHit as (hit: GeometryHit) => boolean) : null;
  const acceptHit = (crouchAccept && customAccept)
    ? (hit: GeometryHit) => Boolean(customAccept(hit) && crouchAccept(hit))
    : (crouchAccept ?? customAccept ?? undefined);
  return geometry.ready('place', pose, pos, {
    ...options,
    allowSupport,
    witness,
    jump: Boolean(options.allowJump ?? options.jump),
    sneak: sneaking,
    acceptHit,
  });
}

function placementOrientationMatches(bot: ConnectedMineflayerBotLike, hit: { yawHint?: number; pitchHint?: number }): boolean {
  const yaw = bot.entity.yaw ?? 0;
  const pitch = bot.entity.pitch ?? 0;
  const yawHint = hit.yawHint;
  const pitchHint = hit.pitchHint;
  const d = yaw - (yawHint ?? yaw);
  return (typeof yawHint !== 'number' || !Number.isFinite(yawHint) || Math.abs(Math.atan2(Math.sin(d), Math.cos(d))) < 0.06) &&
    (typeof pitchHint !== 'number' || !Number.isFinite(pitchHint) || Math.abs(pitch - pitchHint) < 0.06);
}

export async function prepareJumpPlacement(
  host: DigPlaceHost,
  op: DriverOperationHandle,
  hit: DigHitLike | WorkHitLike | null | undefined,
  options: UnknownRecord = {},
): Promise<DigHitLike & { hit?: DigHitLike }> {
  const pos = (options?.pos ?? null) as Vec3Like | null;
  const placePos = (options?.placePos ?? null) as Vec3Like | null;
  const optTargetPos = (options?.targetPos ?? null) as Vec3Like | null;
  const pose = asRecord(options?.pose);
  const allowSupport = options?.allowSupport;
  const sneaking = Boolean(options?.sneaking);
  const opts = asRecord(options?.opts);
  const hitOpts = asRecord(options?.hitOpts);
  const placementTerrain = (options?.placementTerrain ?? null) as DigTerrainView | null;
  const dimension = typeof options?.dimension === 'string' ? options.dimension : null;
  const deferJumpRelease = Boolean(options?.deferJumpRelease);
  const timeoutMs = asFiniteNumber(options?.timeoutMs) ?? 1100;

  const { bot, guard, signal } = op;
  guard();
  const hitSupport = hit && 'support' in hit ? (hit.support as Vec3Like | undefined) : undefined;
  const hitNormal = hit && 'normal' in hit ? (hit.normal as Vec3Like | undefined) : undefined;
  const resolvedPlacePos = placePos ?? pos ?? hit?.pos ?? optTargetPos ??
    (hitSupport && hitNormal ? offset(hitSupport, hitNormal.x, hitNormal.y, hitNormal.z) : null);
  const mergedHitOpts: UnknownRecord = { ...(opts ?? {}), ...(hitOpts ?? {}) };
  const rawSupportFn = typeof allowSupport === 'function'
    ? (allowSupport as (target: Vec3Like, support: Vec3Like) => boolean)
    : (typeof mergedHitOpts.allowSupport === 'function' ? (mergedHitOpts.allowSupport as (target: Vec3Like, support: Vec3Like) => boolean) : undefined);
  const mergedSpec = asRecord(mergedHitOpts.placementSpec);
  const enforceTargetSupport = Boolean(
    optTargetPos && resolvedPlacePos && !samePoint(optTargetPos, resolvedPlacePos) && !mergedSpec?.inPlaceMerge,
  );
  const supportFn = enforceTargetSupport && optTargetPos
    ? (target: Vec3Like, support: Vec3Like) => samePoint(support, optTargetPos) && (!rawSupportFn || rawSupportFn(target, support))
    : rawSupportFn;
  const poseStand = asRecord(pose?.stand);
  const startY = asFiniteNumber(poseStand?.y) ?? bot.entity.position.y;
  const jumpTerrain = placementTerrain ?? (host.driver._placementTerrain ? host.driver._placementTerrain() : null);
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
  const hitYawHint = asFiniteNumber(hit?.yawHint) ?? undefined;
  const hitPitchHint = asFiniteNumber(hit?.pitchHint) ?? undefined;
  if (hit?.point) {
    await aimOnWire(hit.point, op, { yawHint: hitYawHint, pitchHint: hitPitchHint }); guard();
  } else if (resolvedPlacePos) {
    await aimOnWire(offset(cell(resolvedPlacePos), 0.5, 0, 0.5), op); guard();
  }
  for (const k of ['forward', 'back', 'left', 'right', 'sprint']) bot.setControlState?.(k, false);
  dispatchInput(op, () => bot.setControlState?.('jump', true));
  let resolvedHit: DigHitLike | null = null;
  let sawAirborne = false;
  const airborneFail = () => new ContractError(E.OUT_OF_REACH, 'Placement face could not be matched while airborne.', {
    details: { dispatch: 'notSent', reason: 'out_of_reach', jumpDispatched: true },
  });
  try {
    await new Promise<DigHitLike | null>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let pollTimer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      const done = (err: unknown = null, val: DigHitLike | null = null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(pollTimer);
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
            ? placeHit(host.driver, resolvedPlacePos, bot, supportFn, Boolean(sneaking), undefined, {
                ...mergedHitOpts,
                ...(placementTerrain && { placementTerrain }),
                jump: false,
                allowJump: false,
              })
            : null;
          if (!live) return;
          const refPt = live.point ?? hit?.point;
          const curYaw = bot.entity.yaw ?? 0;
          const curPitch = bot.entity.pitch ?? 0;
          const [calcYaw, calcPitch] = refPt ? lookAngles(bot.entity, refPt) : [curYaw, curPitch];
          const tyaw = typeof live.yawHint === 'number' && Number.isFinite(live.yawHint)
            ? live.yawHint
            : (hitYawHint !== undefined ? hitYawHint : calcYaw);
          const tpitch = typeof live.pitchHint === 'number' && Number.isFinite(live.pitchHint)
            ? live.pitchHint
            : (hitPitchHint !== undefined ? hitPitchHint : calcPitch);
          const dYaw = Math.abs(Math.atan2(Math.sin(tyaw - curYaw), Math.cos(tyaw - curYaw)));
          const dPitch = Math.abs(tpitch - curPitch);
          if (dYaw > 0.05 || dPitch > 0.05) {
            sendLookPacket(tyaw, tpitch, op);
          }
          resolvedHit = live;
          done(null, live);
        } catch (err) {
          done(err);
        }
      };
      const schedulePoll = () => {
        if (settled) return;
        pollTimer = setTimeout(() => {
          pollTimer = undefined;
          if (settled) return;
          checkTick();
          schedulePoll();
        }, 15);
      };
      const onTick = () => checkTick();
      bot.on?.('physicsTick', onTick);
      signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => done(airborneFail()), timeoutMs);
      if (signal.aborted) {
        onAbort();
      } else {
        checkTick();
        schedulePoll();
      }
    });
  } finally {
    if (!deferJumpRelease || !resolvedHit) {
      bot.setControlState?.('jump', false);
      if (bot.jumpQueued) bot.jumpQueued = false;
    }
  }
  const finalHit = resolvedHit!;
  const out: DigHitLike & { hit?: DigHitLike } = { ...finalHit };
  Object.defineProperty(out, 'hit', { value: finalHit, enumerable: false, configurable: true });
  return out;
}

export function preparePlacement(host: DigPlaceHost, packet: UnknownRecord, ctx?: OperationContextLike) {
  return host.driver.operation(ctx, async (op: DriverOperationHandle) => {
    const { bot, guard } = op;
    const pos = packet.pos as Vec3Like;
    const block = String(packet.block ?? '');
    const pose = (asRecord(packet.pose) ?? {}) as { jumping?: boolean; support?: Vec3Like; [key: string]: unknown };
    const allowSupport = typeof packet.allowSupport === 'function'
      ? (packet.allowSupport as (target: Vec3Like, support: Vec3Like) => boolean)
      : undefined;
    op._trackMutationOnly = true;
    const { opts, cells } = placementGeometry(host.driver, packet);
    const dimension = bot.game.dimension ?? 'overworld';
    const material = opts.placementSpec?.expectedItem ?? block;
    const placementTerrain = authorizePlacementCells(host.driver, cells, dimension, opts);
    const item = host.getItems(bot).find((i) => i.name === material);
    if (!item) throw wholeNotSent(error(E.BAD_ARGUMENT, 'No server-backed stack of ' + block + ' to equip.', undefined));
    await host.equipItemForDig(item, op); guard();
    let sneaking = false;
    const release = () => {
      if (host.driver.prepared?.packet === packet) host.driver.prepared = null;
      if (pose.jumping) { bot.setControlState?.('jump', false); bot.jumpQueued = false; }
      if (sneaking) { bot.setControlState?.('sneak', false); sneaking = false; }
    };
    const needsSneak = (hit: { support?: Vec3Like } | null | undefined) =>
      Boolean(hit?.support && isInteractiveBlock(host.driver.blockAt(hit.support) ?? ''));
    const sneak = () => {
      if (!sneaking) { dispatchInput(op, () => bot.setControlState?.('sneak', true)); sneaking = true; }
    };
    let prepared = false;
    try {
      if (needsSneak(pose)) sneak();
      const geometry = { ...opts, placementTerrain };
      if (pose.jumping) {
        const initialHit = placeHit(host.driver, pos, bot, allowSupport, sneaking, undefined, { ...geometry, allowJump: true });
        if (initialHit && needsSneak(initialHit) && !sneaking) sneak();
        const jumpRes = typeof host.driver.prepareJumpPlacement === 'function' && initialHit
          ? await host.driver.prepareJumpPlacement(op, initialHit, {
              pos, pose, allowSupport, sneaking, opts, placementTerrain, dimension, deferJumpRelease: true,
            })
          : await prepareJumpPlacement(host, op, initialHit, {
              pos, pose, allowSupport, sneaking, opts, placementTerrain, dimension, deferJumpRelease: true,
            });
        const hit = (jumpRes?.hit ?? jumpRes) as DigHitLike | undefined;
        guard();
        if (bot.game.dimension === dimension && hit && placementOrientationMatches(bot, hit)) {
          const nextPrepared: PreparedPlacementState = { packet, guard, release, hit, sneaking, opts, cells, material, dimension };
          host.driver.prepared = nextPrepared;
          prepared = true;
          return release;
        }
      } else {
        const hit = placeHit(host.driver, pos, bot, allowSupport, sneaking, undefined, geometry);
        if (hit && needsSneak(hit) && !sneaking) {
          sneak();
        }
        const finalHit = hit && needsSneak(hit) ? placeHit(host.driver, pos, bot, allowSupport, sneaking, undefined, geometry) : hit;
        if (finalHit) {
          await aimOnWire(finalHit.point, op, finalHit); guard();
          if (bot.game.dimension === dimension && placeHit(host.driver, pos, bot, allowSupport, sneaking, finalHit, geometry) &&
              placementOrientationMatches(bot, finalHit)) {
            const nextPrepared: PreparedPlacementState = { packet, guard, release, hit: finalHit, sneaking, opts, cells, material, dimension };
            host.driver.prepared = nextPrepared;
            prepared = true;
            return release;
          }
        }
      }
      throw error(E.NO_PLACEMENT_POSE, 'No support face is reachable from the actual eye position.', undefined);
    } finally { if (!prepared) release(); }
  });
}

export function placementInput(driver: MineflayerDriverHost, packet: UnknownRecord, ctx: OperationContextLike): () => unknown {
  ctx.guard?.();
  const prep = driver.prepared as PreparedPlacementState | null;
  if (!prep || prep.packet !== packet || packet.epoch !== driver.epoch) throw interrupted();
  const { guard, hit, sneaking, opts, cells, material, dimension } = prep;
  const bot = driver.bot;
  guard();
  if (bot.game.dimension !== dimension) throw interrupted();
  const placementTerrain = authorizePlacementCells(driver, cells, dimension, opts);
  const allowSupport = typeof packet.allowSupport === 'function'
    ? (packet.allowSupport as (target: Vec3Like, support: Vec3Like) => boolean)
    : undefined;
  const live = placeHit(driver, packet.pos as Vec3Like, bot, allowSupport, sneaking, hit, { ...opts, placementTerrain });
  const support = live?.support ? driver.rawBlock(live.support) : null;
  if (!live || !support || !placementOrientationMatches(bot, hit) ||
      bot.heldItem?.name !== material || driver.ledger.item(handSlot(bot))?.name !== material)
    throw error(E.NO_PLACEMENT_POSE, 'Placement pose or held stack changed.', undefined);
  guard();
  return () => dispatchInput(dispatchCtx(ctx), () => {
    const projected = asStringSet(driver.session?.projectedPlaces);
    if (projected) for (const p of cells) projected.add(key(p));
    const sent: unknown = bot._genericPlace?.(support, vec(live.normal), { forceLook: 'ignore', swingArm: 'right', delta: vec(live.delta) });
    if (sent === false && projected) for (const p of cells) projected.delete(key(p));
    else if (ctx && typeof ctx === 'object') ctx._mutated = true;
    return sent;
  });
}

export function sendPlacement(driver: MineflayerDriverHost, packet: UnknownRecord, ctx: OperationContextLike) {
  const prepared = driver.prepared as PreparedPlacementState | null;
  if (!prepared || prepared.packet !== packet || !prepared.opts?.footprint) return placementInput(driver, packet, ctx)();
  const { footprint } = prepared.opts;
  const { material, dimension } = prepared;
  const send = placementInput(driver, packet, ctx);
  return driver.verifier.place({
    epoch: packet.epoch as number,
    pos: packet.pos as Vec3Like,
    expectedState: String(packet.block ?? ''),
    expectedItem: material,
    before: driver.authoritativeCount(material),
    signal: ctx.signal,
    footprint: footprint as FootprintCellInput[],
    mutationRecord: (ctx.mutationRecord ?? null) as MutationRecordLike | null,
    receiptScope: (p: UnknownRecord) => driver.dimension() === dimension && (p.dimension === undefined || p.dimension === dimension),
    beforeSend: () => { ctx.guard?.(); authorizePlacementCells(driver, prepared.cells, dimension, prepared.opts); },
  }, send);
}
