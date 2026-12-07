import type { DriverOperationHandle, MineflayerDriverHost } from '../driver-types.js';
import type { EquipExecutor } from './equip-executor.js';
import type { DriverReflexObserver } from '../reflex/driver-reflex-observer.js';
import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../contracts/index.js';
import { deriveOperationContext } from '../action-txn.js';
import {
  notSent,
  uncertain,
  type FootprintCellInput,
  type MutationRecordLike,
  type PlacementVerifier,
  type VerifyDigOptions,
} from '../placement-verifier.js';
import { quoteDig, resolveBlockDropNames } from '../world/work-quote.js';
import { Goals, WorldGeometry } from '../navigation/index.js';
import { placementCells } from '../navigation/work-geometry.js';
import { cell, distance, key, offset } from '../navigation/terrain.js';
import { chooseMiningTool } from '../policies.js';
import type { GoalVec3 } from '../navigation/goals.js';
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
import { handSlot, readAuthoritativeItems } from '../inventory/player-slots.js';
import { itemVariantKey } from '../inventory/capacity.js';
import { compilePlacementSpec } from '../world/placement-spec.js';
import { canWriteClientPacket, clientChannel, writeClientPacket } from '../protocol/protocol-adapter.js';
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
import {
  asFiniteNumber,
  asRecord,
  errorCode,
  errorMessage,
  type BlockLike,
  type ConnectedMineflayerBotLike,
  type EntityLike,
  type MineflayerBotLike,
  type OperationContextLike,
  type SlotItemLike,
  type TerrainCellLike,
  type TerrainViewLike,
  type UnknownRecord,
  type Vec3Like,
  type WorkHitLike,
} from '../protocol/types.js';

type DigTerrainCell = TerrainCellDesc;
type DigTerrainView = NavTerrainViewLike;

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

interface DigGeometryLike {
  hit(mode: GeometryMode, pose: GeometryPoseInput | null | undefined, pos: Vec3Like, opts?: GeometryHitOpts): DigHitLike | null;
  ready(mode: GeometryMode, pose: GeometryPoseWithFeet, pos: Vec3Like, opts?: GeometryHitOpts): DigHitLike | null;
  diagnoseHit(mode: GeometryMode, pose: GeometryPoseWithFeet, pos: Vec3Like): { ok: boolean; hit?: DigHitLike; reason?: string; blockerPos?: Vec3Like; occluderPos?: Vec3Like };
}

interface DigBlockLike extends BlockLike {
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

interface WitnessRecord {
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

interface WitnessOutcome {
  ok: boolean;
  witness?: WitnessRecord;
  reason?: string;
  blockerPos?: Vec3Like;
  occluderPos?: Vec3Like;
  [key: string]: unknown;
}

interface MiningChoiceOptions {
  requirePick?: boolean;
  requireHarvestTool?: boolean;
  requireDrops?: boolean;
  harvestToolNames?: Set<string> | null;
  medium?: unknown;
}

interface MiningChoiceResult {
  reason?: string;
  item?: SlotItemLike | null;
  timeMs?: number;
  costMs: number;
  swap?: boolean;
}

type DigVerifierLike = Pick<PlacementVerifier, 'verifyDig'>;

function waitOp<T>(op: OperationContextLike, value: Promise<T> | T): Promise<Awaited<T>> {
  const fn = op.wait;
  if (typeof fn === 'function') {
    return (fn as (v: Promise<T> | T) => Promise<Awaited<T>>)(value);
  }
  return Promise.resolve(value) as Promise<Awaited<T>>;
}

function asDigGeometry(raw: object): DigGeometryLike {
  return raw as DigGeometryLike;
}

function poseOf(bot: MineflayerBotLike | { entity?: { position?: Vec3Like; eyeHeight?: number; width?: number; height?: number; [key: string]: unknown } | null }): GeometryPose {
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

function checkChangedDigTarget(live: BlockLike | TerrainCellDesc | null | undefined, expectedBlock?: string | null): string | null {
  return (Reflect.apply(changedDigTarget, undefined, [live, expectedBlock]) as string | null) ?? null;
}

export class DigAndPlaceDriver {
  readonly driver: MineflayerDriverHost;
  readonly equipExecutor?: EquipExecutor;
  readonly reflexObserver?: DriverReflexObserver;

  constructor(driver: MineflayerDriverHost, equipExecutor?: EquipExecutor, reflexObserver?: DriverReflexObserver) {
    this.driver = driver;
    this.equipExecutor = equipExecutor;
    this.reflexObserver = reflexObserver;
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
    { bot }: { bot?: MineflayerBotLike },
    { requirePick = false, requireHarvestTool = false, requireDrops = false, harvestToolNames = null, medium }: MiningChoiceOptions = {},
  ): MiningChoiceResult {
    if (!bot?.entity) return { reason: 'not_connected', costMs: Infinity };
    const connectedBot = bot as ConnectedMineflayerBotLike;
    const blockName = block?.name ?? '';
    const def = connectedBot.registry?.blocksByName?.[blockName];
    const harvestTools = asRecord(def?.harvestTools) as Record<string, boolean> | null;
    const eligible = (item: SlotItemLike | null) => (
      (item?.type != null && Boolean(harvestTools?.[String(item.type)])) ||
      Boolean(harvestToolNames && item?.name && harvestToolNames.has(item.name)) ||
      (block?.canHarvest ? Boolean(block.canHarvest(item?.type ?? null)) : !harvestTools && !harvestToolNames)
    ) && (!requireDrops || this.getDropNames(blockName, item).size > 0);
    const items = this.getItems(connectedBot).filter((i) => !(requireDrops || requireHarvestTool) || eligible(i));
    const held = items.find((i) => i.slot === handSlot(connectedBot) && i.name === connectedBot.heldItem?.name);
    const needsEquipment = (requireDrops || requireHarvestTool) && !requirePick && !eligible(null);
    if (needsEquipment && !items.length) return { reason: 'pickaxe_tier', costMs: Infinity };
    const priced = needsEquipment && block ? {
      name: block.name, hardness: block.hardness,
      digTime: (type: number | null, ...args: unknown[]) => type === null ? Infinity : block.digTime?.(type, ...args),
    } : block;
    const head = this.getItems(connectedBot, 5, 6)[0];
    const eyeH = asFiniteNumber(connectedBot.entity.eyeHeight) ?? 1.62;
    const mediumRec = asRecord(medium);
    return chooseMiningTool({
      block: priced, items, held, requirePick, requireHarvestTool, harvestTools, harvestToolNames,
      grounded: typeof mediumRec?.grounded === 'boolean' ? mediumRec.grounded : connectedBot.entity.onGround !== false,
      submerged: typeof mediumRec?.submerged === 'boolean' ? mediumRec.submerged : this.driver.terrain().at(vec(connectedBot.entity.position).offset(0, eyeH, 0)).isWater,
      effects: connectedBot.entity.effects, helmetEffects: head?.enchants,
      itemsByName: connectedBot.registry?.itemsByName ?? this.driver.data.itemsByName,
    }) as MiningChoiceResult;
  }

  missingPick(name: string) {
    return new ContractError(E.BAD_ARGUMENT, 'A suitable pickaxe is required for ' + name + '.', {
      details: { reason: 'pickaxe_tier' }, hint: 'Craft or equip a pickaxe of the required tier.',
    });
  }

  private async prepareMining(
    target: DigBlockLike,
    op: DriverOperationHandle,
    requirePick: boolean,
    requireDrops: boolean,
    requireHarvestTool = false,
    harvestToolNames: Set<string> | null = null
  ) {
    const choice = this.miningChoice(target, op, { requirePick, requireDrops, requireHarvestTool, harvestToolNames });
    if (choice.reason === 'pickaxe_tier') throw this.missingPick(target.name);
    if (typeof choice.timeMs !== 'number' || !Number.isFinite(choice.timeMs)) throw error(E.BAD_ARGUMENT, 'Block cannot be broken.', undefined);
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
      (err.details as UnknownRecord).reason = requirePick ? 'unconfirmed_pickaxe' : 'unconfirmed_equip';
      throw err;
    }
  }

  workHit(mode: string, pos: Vec3Like, bot: MineflayerBotLike, opts?: UnknownRecord): DigHitLike | null {
    return asDigGeometry(this.driver.geometry()).hit(mode as GeometryMode, poseOf(bot), pos, opts);
  }

  sendLookPacket(yaw: number, pitch: number, op: OperationContextLike): void {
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

  async aimOnWire(
    point: Vec3Like,
    op: DriverOperationHandle,
    { yawHint, pitchHint }: { yawHint?: number; pitchHint?: number } = {}
  ): Promise<void> {
    const { bot, guard } = op;
    if (Number.isFinite(yawHint) || Number.isFinite(pitchHint)) {
      if (typeof bot.look !== 'function') throw notSent(error(E.NO_PLACEMENT_POSE, 'This host cannot orient a placement.', undefined));
      const [yaw, pitch] = lookAngles(bot.entity, point);
      await waitOp(op, dispatchInput(op, () => bot.look?.(yawHint ?? yaw, pitchHint ?? pitch, true)));
    } else await waitOp(op, dispatchInput(op, () => bot.lookAt?.(vec(point), true)));
    guard();
    const [yaw, pitch] = lookAngles(bot.entity, point);
    this.sendLookPacket(yawHint ?? yaw, pitchHint ?? pitch, op);
  }

  private placementGeometry(packet: UnknownRecord) {
    const pos = packet.pos as Vec3Like;
    const block = String(packet.block ?? '');
    const t = this.driver.terrain();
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

  private authorizePlacementCells(cells: Vec3Like[], dimension: string, _opts?: UnknownRecord): DigTerrainView {
    const policy = this.driver.navigationPort?.blockPolicy ?? this.driver.blockPolicy;
    const profile = this.driver.navigationPort?.profile ?? this.driver.profile.name;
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

  placeHit(
    pos: Vec3Like,
    bot: MineflayerBotLike | { entity?: { position?: Vec3Like; eyeHeight?: number; width?: number; height?: number; [key: string]: unknown } | null },
    allowSupport?: (target: Vec3Like, support: Vec3Like) => boolean,
    sneaking?: boolean,
    witness?: DigHitLike | null,
    options: UnknownRecord = {}
  ): DigHitLike | null {
    const geometry: DigGeometryLike = options.placementTerrain
      ? (new WorldGeometry(options.placementTerrain as NavTerrainViewLike) as DigGeometryLike)
      : asDigGeometry(this.driver.geometry());
    const pose = poseOf(bot);
    // The input reaches the server before our crouch metadata may come back.
    // Until it does, use a point valid at both observed and crouched eye heights.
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

  private aimPlacement(hit: { point: Vec3Like; yawHint?: number; pitchHint?: number }, op: DriverOperationHandle) {
    return this.aimOnWire(hit.point, op, hit);
  }

  private placementOrientationMatches(bot: ConnectedMineflayerBotLike, hit: { yawHint?: number; pitchHint?: number }): boolean {
    const yaw = bot.entity.yaw ?? 0;
    const pitch = bot.entity.pitch ?? 0;
    const yawHint = hit.yawHint;
    const pitchHint = hit.pitchHint;
    const d = yaw - (yawHint ?? yaw);
    return (typeof yawHint !== 'number' || !Number.isFinite(yawHint) || Math.abs(Math.atan2(Math.sin(d), Math.cos(d))) < 0.06) &&
      (typeof pitchHint !== 'number' || !Number.isFinite(pitchHint) || Math.abs(pitch - pitchHint) < 0.06);
  }

  async prepareJumpPlacement(
    op: DriverOperationHandle,
    hit: DigHitLike | WorkHitLike | null | undefined,
    options: UnknownRecord = {}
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
    const mergedHitOpts: UnknownRecord = {
      ...(opts ?? {}),
      ...(hitOpts ?? {}),
    };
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
    const jumpTerrain = placementTerrain ?? (this.driver._placementTerrain ? this.driver._placementTerrain() : null);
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
    const hitYawHint = asFiniteNumber(hit?.yawHint) ?? undefined;
    const hitPitchHint = asFiniteNumber(hit?.pitchHint) ?? undefined;
    if (hit?.point) {
      await this.aimPlacement({ point: hit.point, yawHint: hitYawHint, pitchHint: hitPitchHint }, op); guard();
    } else if (resolvedPlacePos) {
      await this.aimPlacement({ point: offset(cell(resolvedPlacePos), 0.5, 0, 0.5) }, op); guard();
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
        let poll: ReturnType<typeof setInterval> | undefined;
        let settled = false;
        const done = (err: unknown = null, val: DigHitLike | null = null) => {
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
    const finalHit = resolvedHit!;
    const out: DigHitLike & { hit?: DigHitLike } = { ...finalHit };
    Object.defineProperty(out, 'hit', { value: finalHit, enumerable: false, configurable: true });
    return out;
  }

  preparePlacement(packet: UnknownRecord, ctx?: OperationContextLike) {
    return this.driver.operation(ctx, async (op: DriverOperationHandle) => {
      const { bot, guard } = op;
      const pos = packet.pos as Vec3Like;
      const block = String(packet.block ?? '');
      const pose = (asRecord(packet.pose) ?? {}) as { jumping?: boolean; support?: Vec3Like; [key: string]: unknown };
      const allowSupport = typeof packet.allowSupport === 'function'
        ? (packet.allowSupport as (target: Vec3Like, support: Vec3Like) => boolean)
        : undefined;
      op._trackMutationOnly = true;
      const { opts, cells } = this.placementGeometry(packet);
      const dimension = bot.game.dimension ?? 'overworld';
      const material = opts.placementSpec?.expectedItem ?? block;
      const placementTerrain = this.authorizePlacementCells(cells, dimension, opts);
      const item = this.getItems(bot).find((i) => i.name === material);
      if (!item) throw wholeNotSent(error(E.BAD_ARGUMENT, 'No server-backed stack of ' + block + ' to equip.', undefined));
      await this.equipItemForDig(item, op); guard();
      let sneaking = false;
      const release = () => {
        if (this.driver.prepared?.packet === packet) this.driver.prepared = null;
        if (pose.jumping) { bot.setControlState?.('jump', false); bot.jumpQueued = false; }
        if (sneaking) { bot.setControlState?.('sneak', false); sneaking = false; }
      };
      const needsSneak = (hit: { support?: Vec3Like } | null | undefined) =>
        Boolean(hit?.support && isInteractiveBlock(this.driver.blockAt(hit.support) ?? ''));
      const sneak = () => {
        if (!sneaking) { dispatchInput(op, () => bot.setControlState?.('sneak', true)); sneaking = true; }
      };
      let prepared = false;
      try {
        if (needsSneak(pose)) sneak();
        const geometry = { ...opts, placementTerrain };
        if (pose.jumping) {
          const initialHit = this.placeHit(pos, bot, allowSupport, sneaking, undefined, { ...geometry, allowJump: true });
          if (initialHit && needsSneak(initialHit) && !sneaking) sneak();
          const jumpRes = typeof this.driver.prepareJumpPlacement === 'function' && initialHit
            ? await this.driver.prepareJumpPlacement(op, initialHit, {
                pos, pose, allowSupport, sneaking, opts, placementTerrain, dimension, deferJumpRelease: true,
              })
            : await this.prepareJumpPlacement(op, initialHit, {
                pos, pose, allowSupport, sneaking, opts, placementTerrain, dimension, deferJumpRelease: true,
              });
          const hit = (jumpRes?.hit ?? jumpRes) as DigHitLike | undefined;
          guard();
          if (bot.game.dimension === dimension && hit && this.placementOrientationMatches(bot, hit)) {
            const nextPrepared: PreparedPlacementState = { packet, guard, release, hit, sneaking, opts, cells, material, dimension };
            this.driver.prepared = nextPrepared;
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
              const nextPrepared: PreparedPlacementState = { packet, guard, release, hit: finalHit, sneaking, opts, cells, material, dimension };
              this.driver.prepared = nextPrepared;
              prepared = true;
              return release;
            }
          }
        }
        throw error(E.NO_PLACEMENT_POSE, 'No support face is reachable from the actual eye position.', undefined);
      } finally { if (!prepared) release(); }
    });
  }

  placementInput(packet: UnknownRecord, ctx: OperationContextLike): () => unknown {
    ctx.guard?.();
    const prep = this.driver.prepared as PreparedPlacementState | null;
    if (!prep || prep.packet !== packet || packet.epoch !== this.driver.epoch) throw interrupted();
    const { guard, hit, sneaking, opts, cells, material, dimension } = prep;
    const bot = this.driver.bot;
    guard();
    if (bot.game.dimension !== dimension) throw interrupted();
    const placementTerrain = this.authorizePlacementCells(cells, dimension, opts);
    const allowSupport = typeof packet.allowSupport === 'function'
      ? (packet.allowSupport as (target: Vec3Like, support: Vec3Like) => boolean)
      : undefined;
    const live = this.placeHit(packet.pos as Vec3Like, bot, allowSupport, sneaking, hit, { ...opts, placementTerrain });
    const support = live?.support ? this.driver.rawBlock(live.support) : null;
    if (!live || !support || !this.placementOrientationMatches(bot, hit) ||
        bot.heldItem?.name !== material || this.driver.ledger.item(handSlot(bot))?.name !== material)
      throw error(E.NO_PLACEMENT_POSE, 'Placement pose or held stack changed.', undefined);
    guard();
    return () => dispatchInput(dispatchCtx(ctx), () => {
      const projected = asStringSet(this.driver.session?.projectedPlaces);
      if (projected) for (const p of cells) projected.add(key(p));
      const sent: unknown = bot._genericPlace?.(support, vec(live.normal), { forceLook: 'ignore', swingArm: 'right', delta: vec(live.delta) });
      if (sent === false && projected) for (const p of cells) projected.delete(key(p));
      else if (ctx && typeof ctx === 'object') ctx._mutated = true;
      return sent;
    });
  }

  sendPlacement(packet: UnknownRecord, ctx: OperationContextLike) {
    const prepared = this.driver.prepared as PreparedPlacementState | null;
    if (!prepared || prepared.packet !== packet || !prepared.opts?.footprint) return this.placementInput(packet, ctx)();
    // Direct physical callers can opt into the same authoritative fence as
    // skill callers. The adapter's placementInput returns only the send thunk.
    const { footprint } = prepared.opts;
    const { material, dimension } = prepared;
    const send = this.placementInput(packet, ctx);
    return this.driver.verifier.place({
      epoch: packet.epoch as number,
      pos: packet.pos as Vec3Like,
      expectedState: String(packet.block ?? ''),
      expectedItem: material,
      before: this.driver.authoritativeCount(material),
      signal: ctx.signal,
      footprint: footprint as FootprintCellInput[],
      mutationRecord: (ctx.mutationRecord ?? null) as MutationRecordLike | null,
      receiptScope: (p: UnknownRecord) => this.driver.dimension() === dimension && (p.dimension === undefined || p.dimension === dimension),
      beforeSend: () => { ctx.guard?.(); this.authorizePlacementCells(prepared.cells, dimension, prepared.opts); },
    }, send);
  }

  workWitness(
    mode: GeometryMode,
    pos: Vec3Like,
    bot: ConnectedMineflayerBotLike,
    block: BlockLike,
    {
      view = this.driver.terrain(),
      prior,
      recheck = false,
    }: { view?: DigTerrainView; prior?: WitnessRecord; recheck?: boolean } = {}
  ): WitnessOutcome {
    if (view.isWriteFenced?.(pos) || view.at(pos).fenced) return { ok: false, reason: 'write_fence', blockerPos: pos };
    const pose = { ...poseOf(bot), feet: xyz(bot.entity.position) };
    const geom = new WorldGeometry(view) as DigGeometryLike;
    const scope: Record<string, unknown> = {
      epoch: this.driver.epoch, dimension: bot.game?.dimension, sectionRev: this.driver.worldQuery.localSectionRev(pos, 1),
      stateId: block.stateId, name: block.name, cellKey: key(pos),
    };
    if (!recheck && prior && Object.keys(scope).every(k => scope[k] === prior[k]) &&
        samePoint(prior.pose.feet, pose.feet) && prior.pose.eyeHeight === pose.eyeHeight)
      return { ok: true, witness: prior };
    // Dispatch accepts the aimed face or any currently visible valid face point on the same block,
    // avoiding false no_approach_stance on sub-pixel movement drift.
    const hit = recheck && prior
      ? (geom.hit(mode, pose, pos, { witness: prior.hit, normal: prior.hit.normal }) ?? geom.hit(mode, pose, pos))
      : null;
    const reach = hit ? { ok: true, hit } : geom.diagnoseHit(mode, pose, pos);
    if (!reach.ok || !reach.hit) return reach;
    if (recheck && !hit) return { ok: false, reason: 'no_approach_stance', blockerPos: pos };
    return {
      ok: true,
      witness: {
        epoch: this.driver.epoch,
        dimension: bot.game?.dimension,
        sectionRev: scope.sectionRev,
        stateId: block.stateId,
        name: block.name,
        cellKey: key(pos),
        pose,
        hit: reach.hit,
      },
    };
  }

  async approachBlock(
    pos: Vec3Like,
    name: string,
    op: DriverOperationHandle,
    {
      mode = 'dig',
      exclude,
      accept = null,
      direct = false,
    }: {
      mode?: GeometryMode;
      exclude?: Set<string>;
      accept?: ((b: BlockLike | TerrainCellDesc | null) => boolean | WitnessOutcome | null | undefined) | null;
      direct?: boolean;
    } = {}
  ): Promise<WitnessOutcome> {
    const { bot, guard } = op;
    const view = this.driver.terrain();
    const accepted = (b: BlockLike | TerrainCellDesc | null): WitnessOutcome => {
      const reason = checkChangedDigTarget(b, accept ? undefined : normalize(name));
      if (reason) return { ok: false, reason };
      const verdict = accept?.(b);
      return verdict === false ? { ok: false, reason: 'target_changed' } : verdict === true || verdict == null ? { ok: true } : verdict;
    };
    const observe = (): WitnessOutcome => {
      const current = this.driver.rawBlock(pos), state = accepted(current);
      if (!state.ok || !current) return { ...state, blockerPos: pos };
      const witness = this.workWitness(mode, pos, bot, current, { view });
      const feet = cell(bot.entity.position), y = view.surfaceAt?.(feet) ?? feet.y;
      return witness.ok && exclude?.has(key({ ...feet, y })) ? { ok: false, reason: 'no_approach_stance' } : witness;
    };
    const initial = observe();
    if (initial.ok || direct || !initial.reason || !['out_of_reach', 'occluded', 'no_approach_stance'].includes(initial.reason) ||
        distance(bot.entity.position, offset(pos, 0.5, 0.5, 0.5)) > 24) return initial;
    if (mode !== 'place' && initial.reason === 'occluded' &&
        [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].every(([dx, dy, dz]) => {
          const nb = view.at(offset(pos, dx, dy, dz));
          return nb.loaded && nb.isFullBlock;
        })) return initial;
    const rawGoal = Goals.reachFace([pos], mode, view, { accept: (_: GoalVec3, b: TerrainCellDesc) => accepted(b).ok, exclude });
    const goal = Goals.withLeash(rawGoal, { pos: xyz(bot.entity.position), radius: 24 });
    const result = await this.driver.runNavigation(goal, { mode: 'safe', maxBreak: 0, maxPlace: 0, allowOpenDoors: true }, deriveOperationContext(op, {
      timeoutMs: Math.min(op.timeoutMs ?? 8000, 8000),
    }));
    guard();
    const live = observe();
    if (live.reason !== 'out_of_reach' || result.reached) return live;
    const diagnosis = asRecord(result.diagnosis);
    const blocker = diagnosis?.blocker as Vec3Like | undefined;
    return { ok: false, reason: 'no_approach_stance', ...(blocker && { blockerPos: blocker }) };
  }

  async pickup(opts: UnknownRecord = {}, op: OperationContextLike = {}): Promise<UnknownRecord> {
    const pickupFn = this.driver.pickupController?.pickup;
    if (typeof pickupFn !== 'function') {
      throw error(E.BODY_BUSY, 'Pickup controller is unavailable.', undefined);
    }
    return (await pickupFn.call(this.driver.pickupController, opts ?? {}, op ?? {})) as UnknownRecord;
  }

  coupledDigCells(block: BlockLike | null | undefined, pos: Vec3Like): Vec3Like[] {
    const desc = this.driver.terrain().describe?.(block);
    const name = desc?.name ?? block?.name;
    if (!name) return [pos];
    const props = desc?.properties ?? {};
    const def = this.driver.data.blocksByName?.[name];
    const states = Array.isArray(def?.states) ? def.states : [];
    const hasHalf = states.some((s) => {
      const rec = asRecord(s);
      return rec?.name === 'half' && Array.isArray(rec.values) && rec.values.includes('upper');
    }) || name.endsWith('_door');
    if (hasHalf) {
      const dy = props.half === 'upper' ? -1 : 1;
      return [pos, { x: pos.x, y: pos.y + dy, z: pos.z }];
    }
    const hasPart = states.some((s) => {
      const rec = asRecord(s);
      return rec?.name === 'part' && Array.isArray(rec.values) && rec.values.includes('head');
    }) || name.endsWith('_bed');
    if (hasPart) {
      const dirs: Record<string, [number, number]> = { north: [0, -1], south: [0, 1], west: [-1, 0], east: [1, 0] };
      const facing = typeof props.facing === 'string' ? props.facing : '';
      const [dx, dz] = dirs[facing] ?? [0, -1];
      const sign = props.part === 'head' ? -1 : 1;
      return [pos, { x: pos.x + dx * sign, y: pos.y, z: pos.z + dz * sign }];
    }
    return [pos];
  }

  private compatibleDigTarget(
    target: DigBlockLike,
    live: DigBlockLike | null,
    op: DriverOperationHandle,
    { requirePick = false, requireHarvestTool = false, requireDrops = false, harvestToolNames = null }: MiningChoiceOptions = {}
  ): { ok: boolean; reason?: string; live?: DigBlockLike } {
    const { bot } = op;
    const lName = live ? normalize(live.name) : null;
    const changed = checkChangedDigTarget(live);
    if (changed || !live || !lName) return { ok: false, reason: changed ?? 'target_changed' };
    if (['water', 'lava'].includes(lName) || HAZARDOUS_DIG_BLOCKS.has(lName)) return { ok: false, reason: 'target_changed' };
    const diggable = Boolean(live.diggable ?? bot.registry?.blocksByName?.[live.name]?.diggable);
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
    if (typeof choice.timeMs !== 'number' || !Number.isFinite(choice.timeMs)) return { ok: false, reason: 'unbreakable', live };
    return { ok: true, live };
  }

  private quoteDigTarget(
    bot: ConnectedMineflayerBotLike,
    pos: Vec3Like,
    _op: OperationContextLike = {},
    opts: UnknownRecord = {}
  ) {
    const view = (opts.view ?? this.driver.terrain()) as DigTerrainView;
    const raw = (opts.block ?? this.driver.rawBlock(pos)) as DigBlockLike | null;
    const items = this.getItems(bot);
    const held = items.find((i) => i.slot === handSlot(bot) && i.name === bot.heldItem?.name) ?? null;
    const helmetEffects = this.getItems(bot, 5, 6)[0]?.enchants ?? [];
    const blockName = raw?.name ?? view.at(pos)?.name ?? null;
    const botDef = blockName ? bot.registry?.blocksByName?.[blockName] : null;
    const mcDef = blockName ? this.driver.data.blocksByName?.[blockName] : null;
    const blockForQuote = raw
      ? (raw.hardness == null
          ? {
              ...raw,
              hardness: asFiniteNumber(botDef?.hardness) ?? asFiniteNumber(mcDef?.hardness) ?? 1.5,
              diggable: raw.diggable ?? Boolean(botDef?.diggable ?? mcDef?.diggable ?? true),
              material: raw.material ?? (typeof botDef?.material === 'string' ? botDef.material : typeof mcDef?.material === 'string' ? mcDef.material : undefined),
              harvestTools: raw.harvestTools ?? (asRecord(botDef?.harvestTools ?? mcDef?.harvestTools) as Record<string, boolean> | null),
              ...(typeof raw.digTime === 'function' ? { digTime: raw.digTime.bind(raw) } : {}),
            }
          : raw)
      : undefined;
    const hasHarvestTools = Boolean(botDef?.harvestTools || mcDef?.harvestTools || opts.harvestToolNames);
    const basePose = poseOf(bot);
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
    return Reflect.apply(quoteDig, undefined, [view, pose, pos, toolContext, {
      mcData: bot.registry ?? this.driver.data,
      worldProfile: this.driver.profile.name,
      dimension: bot.game?.dimension ?? this.driver.session?.dimension ?? 'overworld',
      block: blockForQuote,
      dropNames: (n: string, item: unknown) => this.getDropNames(n, item),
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
    }]) as WitnessOutcome;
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
    } = {}
  ) {
    const op = opArg as DriverOperationHandle;
    const { bot, guard, signal } = op;
    const softYieldSignal = op.softYieldSignal instanceof AbortSignal ? op.softYieldSignal : null;
    const checkTarget = (): DigBlockLike => {
      guard();
      const live = this.driver.rawBlock(pos) as DigBlockLike | null;
      const changed = checkChangedDigTarget(live, expectedBlock);
      if (changed || !live) throw notSent(new ContractError(E.OUT_OF_REACH, 'Dig target changed.', {
        details: { reason: changed ?? 'target_changed', block: live?.name ?? null },
      }));
      if (live.name === target.name && live.stateId === target.stateId) return live;
      const compat = this.compatibleDigTarget(target, live, op, { requirePick, requireHarvestTool, requireDrops, harvestToolNames });
      if (!compat.ok || !compat.live) {
        if (compat.reason === 'needs_tool') throw notSent(this.missingPick(live.name ?? target.name));
        throw notSent(new ContractError(E.OUT_OF_REACH, 'Dig target changed.', { details: { reason: compat.reason } }));
      }
      return compat.live;
    };
    const initialTarget = checkTarget();
    await this.prepareMining(initialTarget, op, requirePick, requireDrops, requireHarvestTool, harvestToolNames);
    const readyTarget = checkTarget();
    const liveQuote = (block: DigBlockLike, view: DigTerrainView | undefined, verifiedHit: DigHitLike) => this.quoteDigTarget(bot, pos, op, {
      view, block, verifiedHit, requirePick, requireHarvestTool, requireDrops, harvestToolNames, autoApproach: false,
      emergencyBreath: Boolean(op.isReflex && op.reflexHazard === 'drowning'),
    });
    const checkQuote = (quote: WitnessOutcome, block: BlockLike) => {
      if (quote.ok) return;
      if (quote.reason === 'write_fence') throw notSent(new ContractError(E.BODY_BUSY, 'Cell is write-fenced.', { details: { reason: 'write_fence', pos } }));
      if (quote.reason === 'needs_tool') throw notSent(this.missingPick(block.name));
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
    if (!op?.isReflex) this.recordAnchor(this.driver.session, bot, { targetPos: pos, itemNames: this.getDropNames(readyTarget.name, bot.heldItem), provisional: true });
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
              throw this.missingPick(live.name);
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
          return bot.dig763
            ? Reflect.apply(bot.dig, bot, [live, 'ignore', vec(hit.normal), { signal, ...(softYieldSignal && { softYieldSignal }) }])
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
    verifier: DigVerifierLike = this.driver.verifier
  ) {
    return this.driver.operation(ctx, async (op: DriverOperationHandle) => {
      op._trackMutationOnly = true;
      const { bot, guard } = op, pos: Vec3Like = { x, y, z }, target = this.driver.rawBlock(pos) as DigBlockLike | null;
      const softYieldSignal = op.softYieldSignal instanceof AbortSignal ? op.softYieldSignal : null;
      const withPlayerPos = <T extends UnknownRecord>(res: T) => bot.entity?.position ? { ...res, playerPos: xyz(bot.entity.position) } : res;
      const blockBlocked = (
        reason: string,
        blockName: string | null = null,
        { blockerPos, occluderPos }: { blockerPos?: Vec3Like; occluderPos?: Vec3Like } = {}
      ) => withPlayerPos({
        status: reason === 'write_fence' ? 'unconfirmed' : 'blocked', pos, block: blockName, dug: false, broken: false, obtained: 0,
        effects: reason === 'write_fence' ? FX.UNKNOWN : FX.CONFIRMED, dispatch: 'notSent', reason,
        ...(blockerPos && { blockerPos }), ...(occluderPos && { occluderPos }),
      });
      const expectedBlock = ctx.expectedBlock === undefined ? undefined : normalize(ctx.expectedBlock as string | null);
      const changed = checkChangedDigTarget(target, expectedBlock);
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
      for (let attempt = 0; attempt < 2; attempt++) {
        const timeoutMs = deadline - Date.now();
        if (timeoutMs <= 0) throw error(E.TIMEOUT, 'Dig approach deadline expired.', undefined);
        const reach = await this.approachBlock(pos, name, deriveOperationContext(op, { timeoutMs }), {
          exclude, direct: Boolean(ctx.direct) || !autoApproach,
          accept: (b) => {
            const reason = checkChangedDigTarget(b, expectedBlock);
            return reason ? { ok: false, reason } : b && b.name === target.name && b.stateId === target.stateId
              ? { ok: true } : this.compatibleDigTarget(target, b as DigBlockLike | null, op, { requirePick, requireDrops });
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
        // Capture pre-break drop entity IDs so pre-existing stuck drops are never misattributed as uncollected
        // or used to zero out waitForSpawnMs for the newly mined block's drop.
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
          if (code === E.UNCONFIRMED_EFFECT) {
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

// Thin compatibility shim for standalone unit tests that spread digAndPlaceDriverMethods onto mock hosts.
function compatDigAndPlace(host: MineflayerDriverHost): DigAndPlaceDriver {
  const ctrl = new DigAndPlaceDriver(host);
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
    const fn = Reflect.get(host, k);
    const defaultFn = Reflect.get(digAndPlaceDriverMethods, k);
    if (typeof fn === 'function' && fn !== defaultFn) {
      Reflect.set(ctrl, k, fn.bind(host));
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
