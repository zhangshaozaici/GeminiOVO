import minecraftData from 'minecraft-data';
import { TARGET_MC_VERSION, isWaterloggedState, preferredToolKind, requiredPickaxeTier } from '../../contracts/index.js';
import { checkPiglinSensitivity } from '../../policy/index.js';
import { chooseMiningTool, miningWear, normalizeMiningEffects } from '../policies.js';
import type { MiningEffectLike } from '../policies.js';
import { extractItemEnchants, parseToolInfo } from '../world-query/tool-snapshot.js';
import { cell, distance, key, offset } from '../navigation/terrain.js';
import { WorldGeometry } from '../navigation/work-geometry.js';
import type { GeometryHit, TerrainViewLike } from '../navigation/types.js';
import type {
  BlockDefLike,
  EntityEffectsInput,
  HarvestToolsSpec,
  IntVec3,
  ItemEnchant,
  ItemLike,
  McDataLike,
  RawEnchantLike,
  ShapeBox,
  Vec3Like,
} from '../world-query/types.js';

const DEFAULT_MC_DATA: McDataLike = minecraftData(TARGET_MC_VERSION) as McDataLike;
export const TICKS_PER_SECOND = 20;
export const MS_PER_TICK = 1000 / TICKS_PER_SECOND;
const FATIGUE_MULTIPLIERS = Object.freeze([1.0, 0.3, 0.09, 0.0027, 0.00081]);
const CARDINALS: ReadonlyArray<readonly [number, number, number]> = Object.freeze([
  [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
]);
const HORIZONTAL_DIRS: ReadonlyArray<readonly [number, number]> = Object.freeze([
  [1, 0], [-1, 0], [0, 1], [0, -1],
]);

export interface DiggableBlockLike {
  name?: string;
  isAir?: boolean;
  isWater?: boolean;
  isLava?: boolean;
  diggable?: boolean;
  hardness?: number | null;
  material?: string;
  harvestTools?: HarvestToolsSpec;
  canHarvest?: (toolTypeId: number | null) => boolean;
  digTime?: (
    toolTypeId: number | null,
    creative: boolean,
    inWater: boolean,
    notOnGround: boolean,
    enchants: ReadonlyArray<RawEnchantLike>,
    effects: Record<string | number, MiningEffectLike | undefined>,
  ) => number | undefined;
}

export interface ComputeDigTimeOptions {
  block?: DiggableBlockLike | null;
  item?: ItemLike | null;
  tool?: ItemLike | null;
  submerged?: boolean;
  grounded?: boolean;
  effects?: EntityEffectsInput | Record<string | number, unknown>;
  helmetEffects?: ReadonlyArray<RawEnchantLike> | null;
  helmet?: ItemLike | null;
  creative?: boolean;
  mcData?: McDataLike | null;
}

export interface RemainingAirOptions {
  airSupply?: number | null;
  oxygenLevel?: number | null;
}

export interface AirMarginOptions extends RemainingAirOptions {
  remainingAirMs?: number | null;
  approachMs?: number;
  expectedMs?: number;
  receiptTailMs?: number;
  timeToNearestAirMs?: number;
}

export interface SubmergedViewLike {
  at(pos: Vec3Like): { loaded?: boolean; isWater?: boolean; name?: string };
  waterSurface?(pos: Vec3Like): number | null | undefined;
}

export interface AirEscapeViewLike extends SubmergedViewLike {
  at(pos: Vec3Like): {
    loaded?: boolean;
    fenced?: boolean;
    isWater?: boolean;
    isWaterVolume?: boolean;
    isAir?: boolean;
    isLava?: boolean;
    isHazard?: boolean;
    name?: string;
  };
  breathable?(pos: Vec3Like): boolean;
  surfaceAt?(pos: Vec3Like): number | null | undefined;
  transitionBoxes?(a: Vec3Like, b: Vec3Like): ReadonlyArray<ShapeBox>;
  obstacles?(box: ShapeBox): ReadonlyArray<unknown>;
}

export interface PoseInputLike {
  feet?: Vec3Like | null;
  position?: Vec3Like | null;
  width?: number;
  height?: number;
  eyeHeight?: number;
  onGround?: boolean;
  airSupply?: number | null;
  oxygenLevel?: number | null;
}

interface NormalizedPose {
  feet: Vec3Like;
  width: number;
  height: number;
  eyeHeight: number;
  onGround?: boolean;
  airSupply?: number | null;
  oxygenLevel?: number | null;
}

export type DigStancePose = {
  x: number;
  y: number;
  z: number;
  feet: Vec3Like;
  width?: number;
  height?: number;
  eyeHeight?: number;
  grounded: boolean;
  submerged: boolean;
};

export interface DigToolContextLike {
  usableTools?: ReadonlyArray<ItemLike>;
  heldSlot?: number | null;
  held?: ItemLike | null;
  items?: ReadonlyArray<ItemLike | null | undefined>;
  effects?: EntityEffectsInput | Record<string | number, unknown>;
  helmetEffects?: ReadonlyArray<RawEnchantLike> | null;
  helmet?: ItemLike | null;
  block?: DiggableBlockLike | null;
  airSupply?: number | null;
  oxygenLevel?: number | null;
  bot?: {
    inventory?: { slots?: ReadonlyArray<ItemLike | null | undefined> };
    quickBarSlot?: number;
    entity?: { effects?: EntityEffectsInput };
  } | null;
}

export interface DigBlockPolicyLike {
  checkWrite?: (args: {
    action: string;
    worldProfile: string;
    dimension: string;
    pos: IntVec3;
    isTargetEmpty: boolean;
  }) => { allowed?: boolean; reason?: string } | null | undefined;
}

export interface DigQuoteIntent {
  mcData?: McDataLike | null;
  dimension?: string;
  worldProfile?: string;
  isProtectedCell?: (pos: IntVec3, dimension: string) => boolean;
  blockPolicy?: DigBlockPolicyLike | null;
  block?: DiggableBlockLike | null;
  allowDangerousBlock?: boolean;
  nearbyEntities?: ReadonlyArray<unknown>;
  ignorePiglinGuard?: boolean;
  requireDrops?: boolean;
  dropNames?: (blockName: string, item: unknown) => ReadonlySet<string> | null | undefined;
  requirePick?: boolean;
  requireHarvestTool?: boolean;
  harvestToolNames?: ReadonlySet<string> | null;
  allowFinalDurability?: boolean;
  reserveFinalWhenSpare?: boolean;
  receiptTailMs?: number;
  airSupply?: number | null;
  oxygenLevel?: number | null;
  timeToNearestAirMs?: number;
  emergencyBreath?: boolean;
  verifiedHit?: GeometryHit | null;
  diagnose?: boolean;
  autoApproach?: boolean;
  approachMs?: number;
  escapeCorridor?: ReadonlyArray<Vec3Like | null | undefined>;
  corridorCells?: ReadonlyArray<Vec3Like | null | undefined>;
  allowSelfDrop?: boolean;
  requireAirPocket?: boolean;
  allowFalling?: boolean;
  allowWater?: boolean;
  allowSlowDig?: boolean;
}

export type DigQuoteResult = {
  ok: boolean;
  reason?: string;
  face?: Vec3Like;
  aim?: Vec3Like;
  delta?: Vec3Like;
  support?: Vec3Like;
  stance?: DigStancePose;
  tool?: ItemLike | null;
  swap?: boolean;
  digTimeMs?: number;
  expectedMs: number;
  approachMs?: number;
  airMarginMs?: number;
  needsSettle?: boolean;
  hazards: string[];
  occluderPos?: Vec3Like;
  blockerPos?: Vec3Like;
};

type MiningEffectsMap = Record<string | number, MiningEffectLike | undefined>;

function getEnchantLevel(enchants: ReadonlyArray<RawEnchantLike | null | undefined>, name: string): number {
  let maxLvl = 0;
  for (const e of enchants) {
    if (!e) continue;
    const raw = String(e.name ?? '').replace(/^minecraft:/, '');
    if (raw === name || raw.includes(name)) {
      const lvl = Number(e.lvl ?? 1);
      if (lvl > maxLvl) maxLvl = lvl;
    }
  }
  return maxLvl;
}

function getEffectLevel(effectsById: MiningEffectsMap | null | undefined, effectId: number): number {
  const info = effectsById?.[effectId];
  return info ? (info.amplifier ?? 0) + 1 : 0;
}

function resolveToolTypeId(tool: ItemLike | null | undefined, mcData: McDataLike | null | undefined): number | null {
  if (!tool) return null;
  if (typeof tool.itemId === 'number') return tool.itemId;
  if (typeof tool.type === 'number') return tool.type;
  if (tool.name && mcData?.itemsByName?.[tool.name]?.id != null) {
    return mcData.itemsByName[tool.name]!.id ?? null;
  }
  return null;
}

function canToolHarvest(block: DiggableBlockLike | null | undefined, def: BlockDefLike | null | undefined, tid: number | null): boolean {
  if (typeof block?.canHarvest === 'function') return Boolean(block.canHarvest(tid));
  const harvestTools = block?.harvestTools ?? def?.harvestTools;
  if (!harvestTools) return true;
  if (tid == null) return false;
  if (Array.isArray(harvestTools)) return harvestTools.includes(tid);
  if (harvestTools instanceof Set) return harvestTools.has(tid);
  return Boolean((harvestTools as Readonly<Record<string | number, boolean | undefined>>)[tid]);
}

/**
 * Computes exact MC 1.20.1 block dig time in ms, honoring tool efficiency,
 * Haste/Conduit Power, Mining Fatigue, Aqua Affinity, submerged (5x), and ungrounded (5x).
 */
export function computeDigTimeMs({
  block,
  item = null,
  tool = item,
  submerged = false,
  grounded = true,
  effects = {},
  helmetEffects = [],
  helmet = null,
  creative = false,
  mcData = DEFAULT_MC_DATA,
}: ComputeDigTimeOptions = {}): number {
  const data = mcData ?? DEFAULT_MC_DATA;
  const def = block?.name ? data?.blocksByName?.[block.name] : null;
  if (!block || block.isAir || block.isWater || block.isLava) return Infinity;
  const diggable = block.diggable ?? def?.diggable;
  const hardness = block.hardness ?? def?.hardness;
  if (!diggable || hardness == null || hardness < 0) return Infinity;
  if (creative) return 0;

  const combinedEnchants: RawEnchantLike[] = [
    ...(Array.isArray(tool?.enchants) ? tool.enchants.filter((e): e is RawEnchantLike => Boolean(e)) : extractItemEnchants(tool)),
    ...(Array.isArray(helmetEffects) ? helmetEffects : []),
    ...extractItemEnchants(helmet),
  ];
  const normEffects: MiningEffectsMap = normalizeMiningEffects(effects);
  const tid = resolveToolTypeId(tool, data);

  if (typeof block.digTime === 'function') {
    const ms = block.digTime(
      tid,
      false,
      Boolean(submerged),
      !grounded,
      combinedEnchants,
      normEffects,
    );
    if (ms !== undefined) return ms;
  }

  const material = block.material ?? def?.material;
  const matMultipliers = material ? data?.materials?.[material] : null;
  const matSpeed = tid != null && matMultipliers ? matMultipliers[tid] : undefined;
  let speed = matSpeed != null ? matSpeed : 1;

  const efficiencyLvl = getEnchantLevel(combinedEnchants, 'efficiency');
  if (efficiencyLvl > 0 && speed > 1.0) {
    speed += efficiencyLvl * efficiencyLvl + 1;
  }

  const hasteId = data?.effectsByName?.Haste?.id ?? 3;
  const conduitId = data?.effectsByName?.ConduitPower?.id ?? 29;
  const fatigueId = data?.effectsByName?.MiningFatigue?.id ?? 4;
  const hasteLvl = Math.max(getEffectLevel(normEffects, hasteId), getEffectLevel(normEffects, conduitId));
  if (hasteLvl > 0) speed *= 1 + 0.2 * hasteLvl;

  const fatigueLvl = getEffectLevel(normEffects, fatigueId);
  if (fatigueLvl > 0) {
    speed *= FATIGUE_MULTIPLIERS[Math.min(4, fatigueLvl)];
  }

  const aquaLvl = getEnchantLevel(combinedEnchants, 'aqua_affinity');
  if (submerged && aquaLvl === 0) speed /= 5.0;
  if (!grounded) speed /= 5.0;

  if (hardness === 0) return 0;
  const harvestDivisor = canToolHarvest(block, def, tid) ? 30.0 : 100.0;
  const delta = speed / hardness / harvestDivisor;
  if (delta <= 0) return Infinity;
  if (delta >= 1.0) return 0;
  return Math.ceil(1.0 / delta) * 50;
}

/**
 * Resolves remaining underwater air budget in ms from raw inbound `air_supply` ticks
 * (falling back to `oxygenLevel * 15` ticks; 20 ticks = 1000ms).
 */
export function resolveRemainingAirMs({ airSupply = null, oxygenLevel = null }: RemainingAirOptions = {}): number {
  const ticks = typeof airSupply === 'number' && Number.isFinite(airSupply)
    ? Math.max(0, airSupply)
    : (typeof oxygenLevel === 'number' && Number.isFinite(oxygenLevel) ? Math.max(0, oxygenLevel) * 15 : Infinity);
  return Number.isFinite(ticks) ? ticks * MS_PER_TICK : Infinity;
}

/**
 * Computes underwater breath margin:
 * `remainingAirMs - approachMs - expectedMs - receiptTailMs - timeToNearestAirMs`.
 */
export function computeAirMarginMs({
  airSupply = null,
  oxygenLevel = null,
  remainingAirMs = null,
  approachMs = 0,
  expectedMs = 0,
  receiptTailMs = 180,
  timeToNearestAirMs = 0,
}: AirMarginOptions = {}): number {
  const airMs = typeof remainingAirMs === 'number' && Number.isFinite(remainingAirMs)
    ? Math.max(0, remainingAirMs)
    : resolveRemainingAirMs({ airSupply, oxygenLevel });
  if (!Number.isFinite(airMs)) return Infinity;
  return airMs - Math.max(0, approachMs) - Math.max(0, expectedMs) - Math.max(0, receiptTailMs) - Math.max(0, timeToNearestAirMs);
}

export function isEyeSubmerged(view: SubmergedViewLike, eye: Vec3Like): boolean {
  const block = view.at(eye);
  if (!block.loaded || !block.isWater) return false;
  if (block.name === 'bubble_column') return false;
  const surface = view.waterSurface?.(eye);
  return surface == null || eye.y < surface;
}

export function isPoseSubmerged(view: SubmergedViewLike | null | undefined, pose: PoseInputLike | null | undefined): boolean {
  const feet = pose?.feet ?? pose?.position;
  return Boolean(view && feet && isEyeSubmerged(view, offset(feet, 0, pose?.eyeHeight ?? 1.62, 0)));
}

/**
 * Estimates swim/climb time (ms) from `startFeet` to the nearest breathable air voxel.
 */
export function estimateTimeToNearestAirMs(
  view: AirEscapeViewLike | null | undefined,
  startFeet: Vec3Like | null | undefined,
  { eyeHeight = 1.62, maxNodes = 192, maxDist = 12 }: { eyeHeight?: number; maxNodes?: number; maxDist?: number } = {},
): number {
  if (!view || !startFeet) return Infinity;
  if (view.breathable?.(offset(startFeet, 0, eyeHeight, 0))) return 0;
  const start = cell(startFeet);
  const queue: Array<{ pos: IntVec3; ms: number }> = [{ pos: start, ms: 0 }];
  const best = new Map<string, number>([[key(start), 0]]);
  let qi = 0;
  const clear = (a: Vec3Like, b: Vec3Like): boolean =>
    !view.transitionBoxes || view.transitionBoxes(a, b).every((box) => !(view.obstacles?.(box).length));

  while (qi < queue.length && qi < maxNodes) {
    const cur = queue[qi++];
    if (cur.ms > (best.get(key(cur.pos)) ?? Infinity)) continue;
    if (view.breathable?.({ x: cur.pos.x + 0.5, y: cur.pos.y + eyeHeight, z: cur.pos.z + 0.5 })) {
      return cur.ms;
    }
    for (const [dx, dz] of HORIZONTAL_DIRS) {
      for (const dy of [0, 1, -1]) {
        const col = offset(cur.pos, dx, dy, dz);
        const sy = view.surfaceAt?.(col);
        if (sy !== null && sy !== undefined && Math.abs(sy - cur.pos.y) <= 1.25 && !view.at(col).isWater) {
          const dry = { ...col, y: sy };
          if (view.breathable?.({ x: dry.x + 0.5, y: dry.y + eyeHeight, z: dry.z + 0.5 }) && clear(cur.pos, dry)) {
            return cur.ms + 550;
          }
        }
      }
    }
    for (const [dx, dy, dz] of [[0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0]] as const) {
      const next = offset(cur.pos, dx, dy, dz);
      if (distance(start, next) > maxDist) continue;
      const b = view.at(next);
      if (!b.loaded || b.fenced || b.isLava || b.isHazard) continue;
      if (!b.isWaterVolume && !b.isAir) continue;
      if (!clear(cur.pos, next)) continue;
      const stepMs = dy > 0 ? 300 : dy < 0 ? 560 : 450;
      const nextMs = cur.ms + stepMs;
      const nk = key(next);
      if ((best.get(nk) ?? Infinity) <= nextMs) continue;
      best.set(nk, nextMs);
      queue.push({ pos: next, ms: nextMs });
    }
  }
  return Infinity;
}

function normalizePose(pose: PoseInputLike | null | undefined): NormalizedPose | null {
  const feet = pose?.feet ?? pose?.position;
  if (!feet || !Number.isFinite(feet.x) || !Number.isFinite(feet.y) || !Number.isFinite(feet.z)) return null;
  return {
    feet: { x: feet.x, y: feet.y, z: feet.z },
    width: pose?.width ?? 0.6,
    height: pose?.height ?? 1.8,
    eyeHeight: pose?.eyeHeight ?? 1.62,
    onGround: pose?.onGround,
    airSupply: pose?.airSupply,
    oxygenLevel: pose?.oxygenLevel,
  };
}

interface NormalizedToolContext {
  items: ItemLike[];
  held: ItemLike | null;
  effects: MiningEffectsMap;
  helmetEffects: Array<RawEnchantLike | ItemEnchant>;
  helmet: ItemLike | null;
  block: DiggableBlockLike | null;
}

function normalizeToolContext(toolContext: DigToolContextLike | null | undefined): NormalizedToolContext {
  if (!toolContext) {
    return { items: [], held: null, effects: {}, helmetEffects: [], helmet: null, block: null };
  }
  const effects: MiningEffectsMap = normalizeMiningEffects(toolContext.effects);
  let helmetEffects: Array<RawEnchantLike | ItemEnchant> = Array.isArray(toolContext.helmetEffects)
    ? [...toolContext.helmetEffects]
    : [];
  if (toolContext.helmet) {
    helmetEffects = helmetEffects.concat(extractItemEnchants(toolContext.helmet));
  }

  // ToolSnapshot format
  if (Array.isArray(toolContext.usableTools)) {
    const items = toolContext.usableTools.map((i) => ({ ...i }));
    const held = toolContext.heldSlot != null ? (items.find((i) => i.slot === toolContext.heldSlot) ?? null) : null;
    return { items, held, effects, helmetEffects, helmet: toolContext.helmet ?? null, block: toolContext.block ?? null };
  }

  // Raw items / bot format
  const rawItems: ReadonlyArray<ItemLike | null | undefined> = Array.isArray(toolContext.items)
    ? toolContext.items
    : (Array.isArray(toolContext.bot?.inventory?.slots) ? toolContext.bot.inventory.slots.filter(Boolean) : []);
  const items = rawItems.filter(
    (i): i is ItemLike => Boolean(i && i.name && (parseToolInfo(i.name) || i.type != null || i.itemId != null)),
  );
  if (!helmetEffects.length && toolContext.bot?.inventory?.slots?.[5]) {
    helmetEffects = extractItemEnchants(toolContext.bot.inventory.slots[5]);
  }
  const heldSlot = toolContext.heldSlot ?? (Number.isInteger(toolContext.bot?.quickBarSlot) ? 36 + toolContext.bot!.quickBarSlot! : null);
  const held = toolContext.held ?? (heldSlot != null ? (items.find((i) => i.slot === heldSlot) ?? null) : null);
  const resolvedEffects: MiningEffectsMap = Object.keys(effects).length
    ? effects
    : normalizeMiningEffects(toolContext.bot?.entity?.effects);
  return {
    items,
    held,
    effects: resolvedEffects,
    helmetEffects,
    helmet: toolContext.helmet ?? toolContext.bot?.inventory?.slots?.[5] ?? null,
    block: toolContext.block ?? null,
  };
}

function isGroundedAt(view: TerrainViewLike, pose: NormalizedPose): boolean {
  if (pose.onGround !== undefined) return Boolean(pose.onGround);
  const sy = view.surfaceAt?.(pose.feet);
  return sy !== null && sy !== undefined && Math.abs(pose.feet.y - sy) <= 0.1;
}

function analyzeDigHazards(
  view: TerrainViewLike,
  stancePose: DigStancePose,
  targetPos: IntVec3,
  submerged: boolean,
  intent: DigQuoteIntent,
): { ok: true; hazards: string[] } | { ok: false; reason: string; hazards: string[] } {
  const hazards: string[] = [];
  const width = stancePose.width ?? 0.6;
  const half = width / 2;
  const bodyMinX = Math.floor(stancePose.feet.x - half + 1e-4);
  const bodyMaxX = Math.floor(stancePose.feet.x + half - 1e-4);
  const bodyMinZ = Math.floor(stancePose.feet.z - half + 1e-4);
  const bodyMaxZ = Math.floor(stancePose.feet.z + half - 1e-4);
  const bodyOverlapsCol = (cx: number, cz: number): boolean =>
    cx >= bodyMinX && cx <= bodyMaxX && cz >= bodyMinZ && cz <= bodyMaxZ;

  const corridor = new Set<string>();
  for (const p of intent.escapeCorridor ?? intent.corridorCells ?? []) {
    if (p && Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z)) {
      corridor.add(key(cell(p)));
    }
  }

  // 1. Check stance's own support when grounded
  if (stancePose.grounded) {
    const supportY = Math.floor(stancePose.feet.y - 0.01);
    let anyLoadedSupport = false;
    let anyUnloadedSupport = false;
    for (let cx = bodyMinX; cx <= bodyMaxX; cx++) {
      for (let cz = bodyMinZ; cz <= bodyMaxZ; cz++) {
        const sb = view.at({ x: cx, y: supportY, z: cz });
        if (!sb.loaded) anyUnloadedSupport = true;
        else if (sb.isSolidFloor) anyLoadedSupport = true;
      }
    }
    if (anyUnloadedSupport && !anyLoadedSupport) {
      hazards.push('unknown_support');
      return { ok: false, reason: 'unknown_support', hazards };
    }
  }

  // 2. Breaking the block directly supporting the bot's stance
  if (bodyOverlapsCol(targetPos.x, targetPos.z) && targetPos.y === Math.floor(stancePose.feet.y - 0.01)) {
    let landed = false;
    for (let dy = -1; dy >= -4; dy--) {
      const below = view.at({ x: targetPos.x, y: targetPos.y + dy, z: targetPos.z });
      if (!below.loaded) {
        hazards.push('unknown_support');
        return { ok: false, reason: 'unknown_support', hazards };
      }
      if (below.isLava || below.isHazard) {
        hazards.push('lava');
        return { ok: false, reason: 'lava_hazard', hazards };
      }
      if (below.isSolidFloor || below.isWater) {
        landed = true;
        break;
      }
    }
    if (!landed && intent.allowSelfDrop === false) {
      hazards.push('drop_hazard');
      return { ok: false, reason: 'drop_hazard', hazards };
    }
  }

  // 3. Check 6 cardinal neighbors for lava, unknown overhead, falling sand/gravel, and geometric water flow
  for (const [dx, dy, dz] of CARDINALS) {
    const nPos = { x: targetPos.x + dx, y: targetPos.y + dy, z: targetPos.z + dz };
    const n = view.at(nPos);
    if (n.isLava) {
      hazards.push('lava');
      return { ok: false, reason: 'lava_hazard', hazards };
    }
    if (dy === 1) {
      if (!n.loaded) {
        hazards.push('unknown_support');
        return { ok: false, reason: 'unknown_support', hazards };
      }
      if (n.fenced || view.isWriteFenced?.(nPos)) {
        hazards.push('write_fence');
        return { ok: false, reason: 'write_fence', hazards };
      }
      if (n.isPointedDripstone) {
        hazards.push('pointed_dripstone');
        return { ok: false, reason: 'falling_hazard', hazards };
      }
      if (n.isFalling) {
        for (let ay = targetPos.y + 2; ay <= targetPos.y + 6; ay++) {
          const ab = view.at({ x: targetPos.x, y: ay, z: targetPos.z });
          if (!ab.loaded) break;
          if (ab.isLava) {
            hazards.push('lava');
            return { ok: false, reason: 'lava_hazard', hazards };
          }
          if (!ab.isFalling) break;
        }
        const hitsBot = bodyOverlapsCol(targetPos.x, targetPos.z) && stancePose.feet.y <= targetPos.y + 1 + 1e-4;
        let hitsCorridor = corridor.has(key(targetPos));
        if (!hitsCorridor) {
          for (let fy = targetPos.y - 1; fy >= targetPos.y - 4; fy--) {
            const fb = view.at({ x: targetPos.x, y: fy, z: targetPos.z });
            if (!fb.loaded || fb.isSolidFloor || fb.shapes?.length) break;
            if (corridor.has(key({ x: targetPos.x, y: fy, z: targetPos.z }))) {
              hitsCorridor = true;
              break;
            }
          }
        }
        if (hitsBot || hitsCorridor || intent.requireAirPocket || (intent.allowFalling === false && !view.at(targetPos).isFalling)) {
          hazards.push('falling_column');
          return { ok: false, reason: 'falling_hazard', hazards };
        }
        hazards.push('falling_adjacent');
      }
      if (n.isWater || isWaterloggedState(n)) {
        if (intent.requireAirPocket) {
          hazards.push('water_above');
          return { ok: false, reason: 'water_inrush', hazards };
        }
        const under = view.at({ x: targetPos.x, y: targetPos.y - 1, z: targetPos.z });
        const spreadsAtTargetY = under.loaded && (under.isSolidFloor || under.shapes?.length > 0);
        const entersBot = !submerged && !view.at(stancePose.feet).isWater && (
          (bodyOverlapsCol(targetPos.x, targetPos.z) && stancePose.feet.y <= targetPos.y + 1) ||
          (spreadsAtTargetY && Math.abs(stancePose.feet.y - targetPos.y) <= 1.5 &&
            HORIZONTAL_DIRS.some(([hx, hz]) => bodyOverlapsCol(targetPos.x + hx, targetPos.z + hz)))
        );
        const entersCorridor = corridor.has(key(targetPos)) ||
          (spreadsAtTargetY && HORIZONTAL_DIRS.some(([hx, hz]) => corridor.has(key({ x: targetPos.x + hx, y: targetPos.y, z: targetPos.z + hz }))));
        if (intent.allowWater === false && (entersBot || entersCorridor)) {
          hazards.push('water_inrush');
          return { ok: false, reason: 'water_hazard', hazards };
        }
        hazards.push('water_adjacent');
      }
    } else if (dy === 0 && (n.isWater || isWaterloggedState(n))) {
      if (intent.requireAirPocket && (!n.isWaterVolume || Number(n.properties?.level ?? 0) < 7)) {
        hazards.push('water_side');
        return { ok: false, reason: 'water_inrush', hazards };
      }
      if (intent.allowWater === false && !submerged && !view.at(stancePose.feet).isWater) {
        const under = view.at({ x: targetPos.x, y: targetPos.y - 1, z: targetPos.z });
        const spreads = under.loaded && (under.isSolidFloor || under.shapes?.length > 0);
        const entersBot = (bodyOverlapsCol(targetPos.x, targetPos.z) && Math.abs(stancePose.feet.y - targetPos.y) <= 1.5) ||
          (spreads && Math.abs(stancePose.feet.y - targetPos.y) <= 1.5 &&
            HORIZONTAL_DIRS.some(([hx, hz]) => bodyOverlapsCol(targetPos.x + hx, targetPos.z + hz)));
        const entersCorridor = corridor.has(key(targetPos)) ||
          (spreads && HORIZONTAL_DIRS.some(([hx, hz]) => corridor.has(key({ x: targetPos.x + hx, y: targetPos.y, z: targetPos.z + hz }))));
        if (entersBot || entersCorridor) {
          hazards.push('water_side');
          return { ok: false, reason: 'water_hazard', hazards };
        }
      }
      hazards.push('water_adjacent');
    }
  }

  return { ok: true, hazards };
}

interface SeabedCandidate {
  pose: NormalizedPose;
  hit: GeometryHit;
  approachMs: number;
  needsSettle: boolean;
}

function findSeabedCandidates(
  view: TerrainViewLike,
  geom: WorldGeometry,
  currentPose: NormalizedPose,
  targetPos: IntVec3,
  autoApproach: boolean,
): SeabedCandidate[] {
  const candidates: SeabedCandidate[] = [];
  const fx = Math.floor(currentPose.feet.x);
  const fz = Math.floor(currentPose.feet.z);
  const startY = Math.floor(currentPose.feet.y);

  // 1. Directly below current X,Z (pure sink settle)
  for (let y = startY; y >= startY - 6; y--) {
    const cur = view.at({ x: fx, y, z: fz });
    if (!cur.loaded || cur.fenced || cur.isLava || cur.isHazard) break;
    const bedY = view.surfaceAt?.({ x: fx, y, z: fz });
    if (bedY !== null && bedY !== undefined && bedY <= currentPose.feet.y + 0.1) {
      const feet = { x: currentPose.feet.x, y: bedY, z: currentPose.feet.z };
      const p: NormalizedPose = { ...currentPose, feet, onGround: true };
      const hit = geom.hit('dig', p, targetPos);
      if (hit) {
        candidates.push({
          pose: p,
          hit,
          approachMs: Math.max(200, Math.ceil((currentPose.feet.y - bedY) * 450)),
          needsSettle: Math.abs(currentPose.feet.y - bedY) > 0.05 || currentPose.onGround === false,
        });
      }
      break;
    }
    if (!cur.isWaterVolume && !cur.isAir && cur.shapes?.length) break;
  }

  // 2. Nearby seabed stances within reach of target when autoApproach is enabled
  if (autoApproach) {
    const nearby: Array<SeabedCandidate & { dist: number }> = [];
    for (let dx = -3; dx <= 3; dx++) {
      for (let dz = -3; dz <= 3; dz++) {
        if (dx === 0 && dz === 0) continue;
        const cx = targetPos.x + dx;
        const cz = targetPos.z + dz;
        for (let y = targetPos.y + 1; y >= targetPos.y - 4; y--) {
          const bedY = view.surfaceAt?.({ x: cx, y, z: cz });
          if (bedY === null || bedY === undefined) continue;
          const feet = { x: cx + 0.5, y: bedY, z: cz + 0.5 };
          const dist = distance(currentPose.feet, feet);
          if (dist > 4.5) continue;
          const p: NormalizedPose = { ...currentPose, feet, onGround: true };
          const hit = geom.hit('dig', p, targetPos);
          if (hit) {
            nearby.push({
              pose: p,
              hit,
              approachMs: Math.max(250, Math.ceil(dist * 450)),
              needsSettle: true,
              dist,
            });
            break;
          }
        }
      }
    }
    nearby.sort((a, b) => a.dist - b.dist);
    candidates.push(...nearby.slice(0, 4));
  }

  return candidates;
}

/**
 * Single shared dig-admission truth: evaluates reach, aim/face, grounded-vs-floating
 * underwater mining time, raw air_supply breath margin, seabed preference,
 * geometric sand/gravel/water hazards, and tool durability policy.
 */
export function quoteDig(
  view: TerrainViewLike | null | undefined,
  pose: PoseInputLike | null | undefined,
  target: Vec3Like | null | undefined,
  toolContext: DigToolContextLike | null = null,
  intent: DigQuoteIntent = {},
): DigQuoteResult {
  const mcData: McDataLike = (intent.mcData ?? (view?.data as McDataLike | undefined) ?? DEFAULT_MC_DATA);
  const normalizedPose = normalizePose(pose);
  if (!view || !normalizedPose || !target) {
    return { ok: false, reason: 'bad_argument', expectedMs: Infinity, hazards: [] };
  }

  const targetPos = cell(target);
  const dimension = intent.dimension ?? 'overworld';
  const worldProfile = intent.worldProfile ?? 'local';

  // Policy & protection hard rejection
  if (intent.isProtectedCell?.(targetPos, dimension)) {
    return { ok: false, reason: 'policy_denied', expectedMs: Infinity, hazards: ['protected_region'] };
  }
  if (intent.blockPolicy && typeof intent.blockPolicy.checkWrite === 'function') {
    const verdict = intent.blockPolicy.checkWrite({
      action: 'dig',
      worldProfile,
      dimension,
      pos: targetPos,
      isTargetEmpty: false,
    });
    if (!verdict?.allowed) {
      return { ok: false, reason: 'policy_denied', expectedMs: Infinity, hazards: [verdict?.reason ?? 'policy_denied'] };
    }
  }

  if (view.isWriteFenced?.(targetPos)) {
    return { ok: false, reason: 'write_fence', expectedMs: Infinity, hazards: ['write_fence'] };
  }
  const blockDesc = view.at(targetPos);
  if (blockDesc.fenced) {
    return { ok: false, reason: 'write_fence', expectedMs: Infinity, hazards: ['write_fence'] };
  }
  if (!blockDesc.loaded) {
    return { ok: false, reason: 'unloaded', expectedMs: Infinity, hazards: ['unloaded'] };
  }
  if (blockDesc.isAir) {
    return { ok: false, reason: 'air', expectedMs: Infinity, hazards: [] };
  }

  const blockName = blockDesc.name ?? '';
  const def = blockName ? mcData.blocksByName?.[blockName] : undefined;
  const rawBlock = intent.block ?? toolContext?.block ?? null;
  const hardness = rawBlock?.hardness ?? blockDesc.hardness ?? def?.hardness;
  const diggable = rawBlock?.diggable ?? blockDesc.diggable ?? def?.diggable;
  if (blockDesc.isWater || blockDesc.isLava || blockDesc.isHazard || !diggable || hardness == null || hardness < 0) {
    return { ok: false, reason: 'unbreakable', expectedMs: Infinity, hazards: [] };
  }
  if (intent.allowDangerousBlock !== true) {
    if (blockName === 'spawner' || blockName === 'trial_spawner' || blockName === 'budding_amethyst') {
      return { ok: false, reason: 'protected_special_block', expectedMs: Infinity, hazards: [blockName] };
    }
    if (blockName.startsWith('infested_')) {
      return { ok: false, reason: 'infested_block_hazard', expectedMs: Infinity, hazards: ['infested_block'] };
    }
  }
  if (Array.isArray(intent.nearbyEntities) && intent.ignorePiglinGuard !== true) {
    const piglinVerdict = checkPiglinSensitivity({
      action: 'dig',
      blockName,
      dimension,
      pos: targetPos,
      nearbyEntities: intent.nearbyEntities,
    });
    if (!piglinVerdict.allowed) {
      return { ok: false, reason: piglinVerdict.reason ?? 'piglin_guarded_gold', expectedMs: Infinity, hazards: ['piglin_guarded_gold'] };
    }
  }

  const toolCtx = normalizeToolContext(toolContext);
  const dropFilter = intent.requireDrops && typeof intent.dropNames === 'function'
    ? (item: unknown) => (intent.dropNames!(blockName, item)?.size ?? 0) > 0
    : () => true;

  const priceBlock: DiggableBlockLike = rawBlock && typeof rawBlock.digTime === 'function'
    ? rawBlock
    : {
        name: blockName,
        hardness,
        material: def?.material,
        harvestTools: def?.harvestTools,
        diggable: true,
        digTime: (tid, _creative, inWater, notOnGround, enchants, effects) => computeDigTimeMs({
          block: rawBlock ?? {
            name: blockName,
            isAir: blockDesc.isAir,
            isWater: blockDesc.isWater,
            isLava: blockDesc.isLava,
            material: def?.material,
            harvestTools: def?.harvestTools,
            hardness,
            diggable: true,
          },
          tool: tid != null ? { itemId: tid, enchants } : null,
          submerged: inWater,
          grounded: !notOnGround,
          effects,
          mcData,
        }),
      };

  const evalStance = (
    candPose: NormalizedPose,
    hit: GeometryHit | null | undefined,
    approachMs: number,
    needsSettle: boolean,
  ): DigQuoteResult => {
    const grounded = isGroundedAt(view, candPose);
    const submerged = isPoseSubmerged(view, candPose);
    const stanceWithFlags: DigStancePose = {
      ...candPose.feet,
      feet: candPose.feet,
      width: candPose.width,
      height: candPose.height,
      eyeHeight: candPose.eyeHeight,
      grounded,
      submerged,
    };

    const hazardCheck = analyzeDigHazards(view, stanceWithFlags, targetPos, submerged, intent);
    if (!hazardCheck.ok) {
      return {
        ok: false,
        reason: hazardCheck.reason,
        face: hit?.normal,
        aim: hit?.point,
        stance: stanceWithFlags,
        expectedMs: Infinity,
        needsSettle,
        hazards: hazardCheck.hazards,
      };
    }

    const choice = chooseMiningTool({
      block: priceBlock,
      items: toolCtx.items,
      held: toolCtx.held,
      requirePick: Boolean(intent.requirePick),
      requireHarvestTool: Boolean(intent.requireHarvestTool),
      harvestTools: def?.harvestTools,
      harvestToolNames: intent.harvestToolNames ?? null,
      submerged,
      grounded,
      effects: toolCtx.effects,
      helmetEffects: toolCtx.helmetEffects,
      admitsItem: (i: unknown) => dropFilter(i),
      allowFinalDurability: intent.allowFinalDurability !== false,
      reserveFinalWhenSpare: intent.reserveFinalWhenSpare !== false,
      itemsByName: mcData.itemsByName,
    });

    if (!choice || choice.reason === 'pickaxe_tier' || choice.reason === 'needs_silk_touch' || !Number.isFinite(choice.timeMs)) {
      return {
        ok: false,
        reason: choice?.reason === 'needs_silk_touch' ? 'needs_silk_touch' : choice?.reason === 'pickaxe_tier' ? 'needs_tool' : 'unbreakable',
        face: hit?.normal,
        aim: hit?.point,
        stance: stanceWithFlags,
        tool: null,
        expectedMs: Infinity,
        needsSettle,
        hazards: hazardCheck.hazards,
      };
    }

    if (!intent.emergencyBreath && !intent.allowSlowDig && Number.isFinite(choice.timeMs) && choice.timeMs >= 6000 && hardness < 10) {
      const reqTier = requiredPickaxeTier(priceBlock.name);
      const prefKind = preferredToolKind(priceBlock.name);
      const toolName = (choice.item as ItemLike | null | undefined)?.name ?? '';
      const hasMatchingTool = Boolean(toolName && prefKind && toolName.endsWith(`_${prefKind}`));
      const underwaterSlow = submerged && getEnchantLevel(toolCtx.helmetEffects ?? null, 'aqua_affinity') <= 0;
      if (!hasMatchingTool || !grounded || underwaterSlow) {
        return {
          ok: false,
          reason: !hasMatchingTool
            ? (intent.requirePick || intent.requireHarvestTool || reqTier > 0 ? 'needs_tool' : 'slow_dig_blocked')
            : (!grounded ? 'airborne_slow_dig' : 'underwater_slow_dig'),
          face: hit?.normal,
          aim: hit?.point,
          stance: stanceWithFlags,
          tool: (choice.item as ItemLike | null | undefined) ?? null,
          swap: Boolean(choice.swap),
          digTimeMs: choice.timeMs,
          expectedMs: choice.costMs,
          approachMs,
          needsSettle,
          hazards: hazardCheck.hazards,
        };
      }
    }

    const expectedMs = choice.costMs;
    const receiptTailMs = intent.receiptTailMs ?? 180;
    const airSupply = intent.airSupply ?? toolContext?.airSupply ?? pose?.airSupply ?? null;
    const oxygenLevel = intent.oxygenLevel ?? toolContext?.oxygenLevel ?? pose?.oxygenLevel ?? null;
    const timeToNearestAirMs = !submerged
      ? 0
      : typeof intent.timeToNearestAirMs === 'number' && Number.isFinite(intent.timeToNearestAirMs)
        ? intent.timeToNearestAirMs
        : (intent.emergencyBreath ? 0 : estimateTimeToNearestAirMs(view, candPose.feet, { eyeHeight: candPose.eyeHeight }));

    const airMarginMs = submerged
      ? computeAirMarginMs({
          airSupply,
          oxygenLevel,
          approachMs,
          expectedMs,
          receiptTailMs,
          timeToNearestAirMs,
        })
      : Infinity;

    if (submerged && !intent.emergencyBreath && Number.isFinite(airMarginMs) && airMarginMs <= 0) {
      return {
        ok: false,
        reason: 'insufficient_air',
        face: hit?.normal,
        aim: hit?.point,
        stance: stanceWithFlags,
        tool: (choice.item as ItemLike | null | undefined) ?? null,
        swap: Boolean(choice.swap),
        digTimeMs: choice.timeMs,
        expectedMs,
        approachMs,
        airMarginMs,
        needsSettle,
        hazards: hazardCheck.hazards,
      };
    }

    return {
      ok: true,
      face: hit?.normal,
      aim: hit?.point,
      delta: hit?.delta,
      support: hit?.support,
      stance: stanceWithFlags,
      tool: (choice.item as ItemLike | null | undefined) ?? null,
      swap: Boolean(choice.swap),
      digTimeMs: choice.timeMs,
      expectedMs,
      approachMs,
      airMarginMs,
      needsSettle,
      hazards: hazardCheck.hazards,
    };
  };

  const geom = new WorldGeometry(view);
  const currentGrounded = isGroundedAt(view, normalizedPose);
  const currentSubmerged = isPoseSubmerged(view, normalizedPose);
  const reach: { hit?: GeometryHit | null; reason?: string; occluderPos?: Vec3Like } = intent.verifiedHit
    ? { hit: intent.verifiedHit }
    : intent.diagnose !== false
      ? geom.diagnoseHit('dig', normalizedPose, targetPos)
      : { hit: geom.hit('dig', normalizedPose, targetPos) };
  const currentHit = reach.hit ?? null;
  const reachFailure = {
    reason: reach.reason ?? 'out_of_reach',
    ...(reach.occluderPos && { occluderPos: reach.occluderPos, blockerPos: reach.occluderPos }),
  };

  // When not in emergency breath mode and currently floating underwater, prefer a grounded seabed stance.
  if (!intent.verifiedHit && !intent.emergencyBreath && currentSubmerged && !currentGrounded) {
    const seabedCands = findSeabedCandidates(view, geom, normalizedPose, targetPos, intent.autoApproach !== false);
    let bestSeabed: DigQuoteResult | null = null;
    let firstFailure: DigQuoteResult | null = null;
    for (const cand of seabedCands) {
      const q = evalStance(cand.pose, cand.hit, cand.approachMs, cand.needsSettle);
      if (q.ok) {
        if (!bestSeabed || ((q.approachMs ?? 0) + q.expectedMs) < ((bestSeabed.approachMs ?? 0) + bestSeabed.expectedMs)) {
          bestSeabed = q;
        }
      } else if (!firstFailure) {
        firstFailure = q;
      }
    }
    if (bestSeabed) return bestSeabed;

    // Fallback to floating underwater dig if reachable and airMarginMs > 0
    if (currentHit) {
      const floatQuote = evalStance(normalizedPose, currentHit, intent.approachMs ?? 0, false);
      if (floatQuote.ok || !firstFailure) return floatQuote;
      return firstFailure;
    }
    return firstFailure ?? {
      ok: false,
      ...reachFailure,
      expectedMs: Infinity,
      stance: { ...normalizedPose.feet, feet: normalizedPose.feet, grounded: false, submerged: true },
      needsSettle: false,
      hazards: [],
    };
  }

  if (!currentHit) {
    return {
      ok: false,
      ...reachFailure,
      expectedMs: Infinity,
      stance: { ...normalizedPose.feet, feet: normalizedPose.feet, grounded: currentGrounded, submerged: currentSubmerged },
      needsSettle: false,
      hazards: [],
    };
  }

  return evalStance(normalizedPose, currentHit, intent.approachMs ?? 0, false);
}

export function resolveBlockDropNames(
  blockLoot: Record<string, { drops?: Array<{ noSilkTouch?: boolean; silkTouch?: boolean; item: string }> }> | null | undefined,
  name: string,
  item: unknown,
): Set<string> {
  const silk = (item as { enchants?: Array<{ name?: string }> } | null | undefined)?.enchants?.some((e) => e.name === 'silk_touch');
  return new Set<string>(
    (blockLoot?.[name]?.drops ?? [])
      .filter((d) => !(silk ? d.noSilkTouch : d.silkTouch))
      .map((d) => d.item),
  );
}

