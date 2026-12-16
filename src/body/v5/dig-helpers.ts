import { ContractError, ERROR_CODES as E } from '../../contracts/index.js';
import type { DriverOperationHandle, MineflayerDriverHost } from '../driver-types.js';
import { deriveOperationContext } from '../action-txn.js';
import { uncertain } from '../placement-verifier.js';
import { quoteDig, resolveBlockDropNames, type DigBlockPolicyLike, type DigQuoteIntent, type DigToolContextLike, type DiggableBlockLike } from '../world/work-quote.js';
import { Goals, WorldGeometry } from '../navigation/index.js';
import { cell, distance, key, offset } from '../navigation/terrain.js';
import { chooseMiningTool } from '../policies.js';
import { resolveChestPartnerPos } from './use/policy-guard.js';
import { handSlot, readAuthoritativeItems } from '../inventory/player-slots.js';
import { itemVariantKey } from '../inventory/capacity.js';
import {
  DIRT_CLASS_BLOCKS,
  HAZARDOUS_DIG_BLOCKS,
  SAND_CLASS_BLOCKS,
  STONE_CLASS_BLOCKS,
  changedDigTarget,
  error,
  isInteractiveBlock,
  normalize,
  samePoint,
  vec,
  xyz,
} from '../world/driver-helpers.js';
import {
  asFiniteNumber,
  asRecord,
  type BlockLike,
  type ConnectedMineflayerBotLike,
  type MineflayerBotLike,
  type OperationContextLike,
  type SlotItemLike,
  type UnknownRecord,
  type Vec3Like,
} from '../protocol/types.js';
import {
  poseOf,
  type DigBlockLike,
  type DigGeometryLike,
  type DigPlaceHost,
  type DigTerrainView,
  type GeometryMode,
  type MiningChoiceOptions,
  type MiningChoiceResult,
  type TerrainCellDesc,
  type WitnessOutcome,
  type WitnessRecord,
} from './placement-driver.js';

export { handSlot, readAuthoritativeItems, resolveBlockDropNames };

export function missingPick(name: string): ContractError {
  return new ContractError(E.BAD_ARGUMENT, 'A suitable pickaxe is required for ' + name + '.', {
    details: { reason: 'pickaxe_tier' }, hint: 'Craft or equip a pickaxe of the required tier.',
  });
}

export function miningChoice(
  host: DigPlaceHost,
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
  ) && (!requireDrops || host.getDropNames(blockName, item).size > 0);
  const items = host.getItems(connectedBot).filter((i) => !(requireDrops || requireHarvestTool) || eligible(i));
  const held = items.find((i) => i.slot === handSlot(connectedBot) && i.name === connectedBot.heldItem?.name);
  const needsEquipment = (requireDrops || requireHarvestTool) && !requirePick && !eligible(null);
  if (needsEquipment && !items.length) return { reason: 'pickaxe_tier', costMs: Infinity };
  const priced = needsEquipment && block ? {
    name: block.name, hardness: block.hardness,
    digTime: (type: number | null, ...args: unknown[]) => type === null ? Infinity : block.digTime?.(type, ...args),
  } : block;
  const head = host.getItems(connectedBot, 5, 6)[0];
  const eyeH = asFiniteNumber(connectedBot.entity.eyeHeight) ?? 1.62;
  const mediumRec = asRecord(medium);
  return chooseMiningTool({
    block: priced, items, held, requirePick, requireHarvestTool, harvestTools, harvestToolNames,
    grounded: typeof mediumRec?.grounded === 'boolean' ? mediumRec.grounded : connectedBot.entity.onGround !== false,
    submerged: typeof mediumRec?.submerged === 'boolean' ? mediumRec.submerged : host.driver.terrain().at(vec(connectedBot.entity.position).offset(0, eyeH, 0)).isWater,
    effects: connectedBot.entity.effects, helmetEffects: head?.enchants,
    itemsByName: connectedBot.registry?.itemsByName ?? host.driver.data.itemsByName,
  }) as MiningChoiceResult;
}

export async function prepareMining(
  host: DigPlaceHost,
  target: DigBlockLike,
  op: DriverOperationHandle,
  requirePick: boolean,
  requireDrops: boolean,
  requireHarvestTool = false,
  harvestToolNames: Set<string> | null = null,
): Promise<void> {
  const choice = miningChoice(host, target, op, { requirePick, requireDrops, requireHarvestTool, harvestToolNames });
  if (choice.reason === 'pickaxe_tier') throw missingPick(target.name);
  if (typeof choice.timeMs !== 'number' || !Number.isFinite(choice.timeMs)) throw error(E.BAD_ARGUMENT, 'Block cannot be broken.', undefined);
  if (choice.swap) {
    if (choice.item) await host.equipItemForDig(choice.item, op);
    else await host.unequipHandForDig(op);
    op.guard();
  }
  const held = op.bot.heldItem, ledgerHeld = host.driver.ledger.item(handSlot(op.bot));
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

export function workWitness(
  driver: MineflayerDriverHost,
  mode: GeometryMode,
  pos: Vec3Like,
  bot: ConnectedMineflayerBotLike,
  block: BlockLike,
  {
    view = driver.terrain(),
    prior,
    recheck = false,
  }: { view?: DigTerrainView; prior?: WitnessRecord; recheck?: boolean } = {},
): WitnessOutcome {
  if (view.isWriteFenced?.(pos) || view.at(pos).fenced) return { ok: false, reason: 'write_fence', blockerPos: pos };
  const pose = { ...poseOf(bot), feet: xyz(bot.entity.position) };
  const geom = new WorldGeometry(view) as DigGeometryLike;
  const scope: Record<string, unknown> = {
    epoch: driver.epoch, dimension: bot.game?.dimension, sectionRev: driver.worldQuery.localSectionRev(pos, 1),
    stateId: block.stateId, name: block.name, cellKey: key(pos),
  };
  if (!recheck && prior && Object.keys(scope).every(k => scope[k] === prior[k]) &&
      samePoint(prior.pose.feet, pose.feet) && prior.pose.eyeHeight === pose.eyeHeight)
    return { ok: true, witness: prior };
  const hit = recheck && prior
    ? (geom.hit(mode, pose, pos, { witness: prior.hit, normal: prior.hit.normal }) ?? geom.hit(mode, pose, pos))
    : null;
  const reach = hit ? { ok: true, hit } : geom.diagnoseHit(mode, pose, pos);
  if (!reach.ok || !reach.hit) return reach;
  if (recheck && !hit) return { ok: false, reason: 'no_approach_stance', blockerPos: pos };
  return {
    ok: true,
    witness: {
      epoch: driver.epoch,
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

export async function approachBlock(
  driver: MineflayerDriverHost,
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
  } = {},
): Promise<WitnessOutcome> {
  const { bot, guard } = op;
  const view = driver.terrain();
  const accepted = (b: BlockLike | TerrainCellDesc | null): WitnessOutcome => {
    const reason = changedDigTarget(b, accept ? undefined : normalize(name));
    if (reason) return { ok: false, reason };
    const verdict = accept?.(b);
    return verdict === false ? { ok: false, reason: 'target_changed' } : verdict === true || verdict == null ? { ok: true } : verdict;
  };
  const observe = (): WitnessOutcome => {
    const current = driver.rawBlock(pos), state = accepted(current);
    if (!state.ok || !current) return { ...state, blockerPos: pos };
    const witness = workWitness(driver, mode, pos, bot, current, { view });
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
  const hasAquaAffinity = Boolean(driver.session?.bot && readAuthoritativeItems(driver.ledger, driver.session.bot, 5, 6)[0]?.enchants?.some((e) => String(e?.name ?? '').includes('aqua_affinity')));
  const rawGoal = Goals.reachFace([pos], mode, view, {
    accept: (_, b) => accepted(b).ok,
    exclude,
    ...(mode === 'dig' && (op.allowDrowningHazard || hasAquaAffinity) ? { allowSubmergedDig: true } : {}),
  });
  const goal = Goals.withLeash(rawGoal, { pos: xyz(bot.entity.position), radius: 24 });
  const result = await driver.runNavigation(goal, { mode: 'safe', maxBreak: 0, maxPlace: 0, allowOpenDoors: true }, deriveOperationContext(op, {
    timeoutMs: Math.min(op.timeoutMs ?? 8000, 8000),
    ...(op.allowDrowningHazard ? { allowDrowningHazard: true } : {}),
  }));
  guard();
  const live = observe();
  if (live.reason !== 'out_of_reach' || result.reached) return live;
  const diagnosis = asRecord(result.diagnosis);
  const blocker = diagnosis?.blocker as Vec3Like | undefined;
  return { ok: false, reason: 'no_approach_stance', ...(blocker && { blockerPos: blocker }) };
}

export function coupledDigCells(driver: MineflayerDriverHost, block: BlockLike | null | undefined, pos: Vec3Like): Vec3Like[] {
  const desc = driver.terrain().describe?.(block);
  const name = desc?.name ?? block?.name;
  if (!name) return [pos];
  const props = desc?.properties ?? {};
  const def = driver.data.blocksByName?.[name];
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

export function compatibleDigTarget(
  host: DigPlaceHost,
  target: DigBlockLike,
  live: DigBlockLike | null,
  op: DriverOperationHandle,
  { requirePick = false, requireHarvestTool = false, requireDrops = false, harvestToolNames = null }: MiningChoiceOptions = {},
): { ok: boolean; reason?: string; live?: DigBlockLike } {
  const { bot } = op;
  const lName = live ? normalize(live.name) : null;
  const changed = changedDigTarget(live);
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
  const choice = miningChoice(host, live, op, { requirePick, requireDrops, requireHarvestTool, harvestToolNames });
  if (choice.reason === 'pickaxe_tier') return { ok: false, reason: 'needs_tool', live };
  if (typeof choice.timeMs !== 'number' || !Number.isFinite(choice.timeMs)) return { ok: false, reason: 'unbreakable', live };
  return { ok: true, live };
}

export function quoteDigTarget(
  host: DigPlaceHost,
  bot: ConnectedMineflayerBotLike,
  pos: Vec3Like,
  _op: OperationContextLike = {},
  opts: UnknownRecord = {},
): WitnessOutcome {
  const view = (opts.view ?? host.driver.terrain()) as DigTerrainView;
  const raw = (opts.block ?? host.driver.rawBlock(pos)) as DigBlockLike | null;
  const items = host.getItems(bot);
  const held = items.find((i) => i.slot === handSlot(bot) && i.name === bot.heldItem?.name) ?? null;
  const helmetEffects = host.getItems(bot, 5, 6)[0]?.enchants ?? [];
  const blockName = raw?.name ?? view.at(pos)?.name ?? null;
  const botDef = blockName ? bot.registry?.blocksByName?.[blockName] : null;
  const mcDef = blockName ? host.driver.data.blocksByName?.[blockName] : null;
  const blockForQuote: DiggableBlockLike | undefined = raw
    ? (raw.hardness == null
        ? {
            ...raw,
            hardness: asFiniteNumber(botDef?.hardness) ?? asFiniteNumber(mcDef?.hardness) ?? 1.5,
            diggable: raw.diggable ?? Boolean(botDef?.diggable ?? mcDef?.diggable ?? true),
            material: raw.material ?? (typeof botDef?.material === 'string' ? botDef.material : typeof mcDef?.material === 'string' ? mcDef.material : undefined),
            harvestTools: (raw.harvestTools ?? (asRecord(botDef?.harvestTools ?? mcDef?.harvestTools) as Record<string, boolean> | null)) ?? undefined,
            ...(typeof raw.digTime === 'function' ? { digTime: raw.digTime.bind(raw) } : {}),
          }
        : (raw as DiggableBlockLike))
    : undefined;
  const hasHarvestTools = Boolean(botDef?.harvestTools || mcDef?.harvestTools || opts.harvestToolNames);
  const basePose = poseOf(bot);
  const pose = {
    ...basePose,
    ...(bot.entity?.onGround !== undefined && { onGround: bot.entity.onGround }),
    airSupply: host.getAirSupply(bot),
    oxygenLevel: host.getOxygenLevel(),
  };
  const toolContext: DigToolContextLike = {
    items,
    held,
    helmetEffects,
    effects: bot.entity?.effects ?? {},
    airSupply: pose.airSupply,
    oxygenLevel: pose.oxygenLevel,
    block: blockForQuote,
  };
  const dimension = bot.game?.dimension ?? host.driver.session?.dimension ?? 'overworld';
  const partnerPos = resolveChestPartnerPos(host.driver, view, pos, dimension);
  const intent: DigQuoteIntent = {
    mcData: (bot.registry ?? host.driver.data) as DigQuoteIntent['mcData'],
    worldProfile: host.driver.profile.name,
    dimension,
    partnerPos,
    block: blockForQuote,
    dropNames: (n: string, item: unknown) => host.getDropNames(n, item),
    requirePick: Boolean(opts.requirePick),
    requireDrops: Boolean(opts.requireDrops),
    requireHarvestTool: Boolean(opts.requireHarvestTool || (opts.requireDrops && hasHarvestTools)),
    harvestToolNames: (opts.harvestToolNames as ReadonlySet<string> | null | undefined) ?? null,
    emergencyBreath: Boolean(opts.emergencyBreath),
    autoApproach: opts.autoApproach !== false,
    allowFinalDurability: opts.allowFinalDurability !== false,
    reserveFinalWhenSpare: opts.reserveFinalWhenSpare !== false,
    allowSelfDrop: Boolean(opts.allowSelfDrop ?? false),
    allowWater: Boolean(opts.allowWater ?? false),
    nearbyEntities: Object.values(bot.entities ?? {}),
    blockPolicy: (opts.blockPolicy as DigBlockPolicyLike | null | undefined) ?? (host.driver.navigationPort?.blockPolicy as DigBlockPolicyLike | undefined) ?? (host.driver.blockPolicy as DigBlockPolicyLike | undefined) ?? null,
    isProtectedCell:
      (opts.isProtectedCell as DigQuoteIntent['isProtectedCell']) ??
      (typeof host.driver.isProtectedCell === 'function' ? (p, dim) => host.driver.isProtectedCell(p, dim) : undefined),
    verifiedHit: opts.verifiedHit as DigQuoteIntent['verifiedHit'],
  };
  return quoteDig(view, pose, pos, toolContext, intent) as WitnessOutcome;
}
