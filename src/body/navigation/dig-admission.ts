import { isInteractiveBlock } from '../world/driver-helpers.js';
import { computeAirMarginMs, estimateTimeToNearestAirMs, isPoseSubmerged, quoteDig } from '../world/work-quote.js';
import { MiningCache, checkAdjacentDigSafety } from './mining-cache.js';
import { WorldGeometry } from './work-geometry.js';
import { cell, key } from './terrain.js';
import { isFallingBlockName, isFireBlockName, isLavaBlockName, isWaterBlockName, isWaterloggedState } from '../../contracts/index.js';

export { MiningCache, checkAdjacentDigSafety };

const SIX_NEIGHBORS = Object.freeze([
  [0, 1, 0],
  [0, -1, 0],
  [1, 0, 0],
  [-1, 0, 0],
  [0, 0, 1],
  [0, 0, -1],
]);
const HORIZ_FOUR = Object.freeze([
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
]);

const UNBREAKABLE_OR_UTILITY_NAMES = new Set([
  'bedrock', 'barrier', 'command_block', 'chain_command_block', 'repeating_command_block',
  'structure_block', 'jigsaw', 'light', 'spawner', 'trial_spawner', 'budding_amethyst',
  'obsidian', 'crying_obsidian', 'reinforced_deepslate', 'ancient_debris', 'respawn_anchor',
  'dragon_egg', 'turtle_egg', 'sniffer_egg', 'bee_nest', 'beehive', 'farmland',
  'wheat', 'carrots', 'potatoes', 'beetroots', 'nether_wart', 'sugar_cane', 'cocoa', 'pumpkin_stem', 'melon_stem',
  'attached_pumpkin_stem', 'attached_melon_stem', 'torchflower_crop', 'pitcher_crop',
  'nether_portal', 'end_portal', 'end_portal_frame', 'end_gateway',
  'piston', 'sticky_piston', 'piston_head', 'moving_piston', 'observer',
  'tnt', 'conduit', 'end_rod', 'sculk_shrieker', 'sculk_catalyst', 'sculk_sensor', 'calibrated_sculk_sensor',
  'anvil', 'chipped_anvil', 'damaged_anvil',
]);
const UNBREAKABLE_OR_UTILITY_PATTERN = /^(infested_.*|.*_(bed|door|trapdoor|rail|piston|command_block|portal|portal_frame|shulker_box|anvil|planks|fence|fence_gate|bricks|glass|wool|carpet))$/;

export const breakable = (b: any) => {
  if (!b || !b.loaded || b.fenced || b.isAir || b.isHazard || b.isWater || b.isLava ||
      b.isIce || b.isPointedDripstone || b.isClimbable) return false;
  if (b.isSoftCover || b.isFoliageObstacle) return true;
  if (!b.diggable || typeof b.hardness !== 'number' || b.hardness < 0 || b.hardness > 10) return false;
  if (isInteractiveBlock(b.name) || UNBREAKABLE_OR_UTILITY_NAMES.has(b.name) ||
      UNBREAKABLE_OR_UTILITY_PATTERN.test(b.name)) return false;
  return true;
};

export const QUOTE_DIG_REASON_MAP: Record<string, string> = Object.freeze({
  policy_denied: 'zone_denied',
  protected_region: 'zone_denied',
  fenced: 'write_fence',
  write_fence: 'write_fence',
  unloaded: 'unloaded',
  unknown_support: 'unloaded',
  unknown_overhead: 'unloaded',
  needs_tool: 'needs_tool',
  needs_silk_touch: 'needs_tool',
  protected_special_block: 'unsafe_edit',
  infested_block_hazard: 'unsafe_edit',
  piglin_guarded_gold_block: 'unsafe_edit',
  piglin_guarded_gold: 'unsafe_edit',
  unbreakable: 'no_path',
  too_slow: 'unsafe_edit',
  air: 'changed',
  lava_hazard: 'unsafe_edit',
  falling_hazard: 'unsafe_edit',
  water_hazard: 'unsafe_edit',
  water_inrush: 'unsafe_edit',
  drop_hazard: 'unsafe_edit',
  insufficient_air: 'unsafe_edit',
  out_of_reach: 'no_pose',
  occluded: 'no_pose',
});

/**
 * Shared dig admission backed by Stream W's `quoteDig`, aligning planner
 * and executor checks for hazards, underwater breath margin, and reach.
 */
export function admitDigWithQuote({
  terrain,
  pose,
  targetPos,
  rawBlock = null,
  toolContext = null,
  mockedCostMs = null,
  worldProfile = 'local',
  dimension = 'overworld',
  allowWater = true,
  requireAirPocket = false,
  corridorCells = [],
  approachMs = 0,
  receiptTailMs = 180,
  airSupply = null,
  oxygenLevel = null,
}: Record<string, any> = {}) {
  const b = terrain.at(targetPos);
  if (!b.loaded) return { ok: false, reason: 'unloaded' };
  if (b.fenced || terrain.isWriteFenced?.(targetPos)) return { ok: false, reason: 'write_fence' };
  if (!breakable(b) || b.isHazard || b.isWater) return { ok: false, reason: 'unsafe_edit' };
  const intent = {
    mcData: terrain?.data,
    worldProfile,
    dimension,
    allowWater: allowWater !== false,
    requireAirPocket: Boolean(requireAirPocket),
    corridorCells,
    approachMs,
    receiptTailMs,
    airSupply,
    oxygenLevel,
    autoApproach: false,
    diagnose: false,
    ...(mockedCostMs != null && {
      block: {
        name: rawBlock?.name ?? b.name,
        hardness: rawBlock?.hardness ?? b.hardness ?? 1,
        diggable: true,
        harvestTools: !b.isSoftCover && !b.isFoliageObstacle ? (rawBlock?.harvestTools ?? b.harvestTools) : undefined,
        canHarvest: () => true,
        digTime: () => mockedCostMs,
      },
    }),
  };
  if (
    !isPoseSubmerged(terrain, pose) &&
    !terrain.at(pose.feet).isWater &&
    terrain.at({ x: targetPos.x, y: targetPos.y + 1, z: targetPos.z }).isWater
  ) {
    return { ok: false, reason: 'unsafe_edit' };
  }
  const q = quoteDig(terrain, pose, targetPos, toolContext, intent);
  if (!q.ok) {
    return { ok: false, reason: QUOTE_DIG_REASON_MAP[q.reason] ?? 'unsafe_edit', quote: q };
  }
  const airTracked = Number.isFinite(
    airSupply ?? pose?.airSupply ?? toolContext?.airSupply ?? oxygenLevel ?? pose?.oxygenLevel ?? toolContext?.oxygenLevel
  );
  if (isPoseSubmerged(terrain, q.stance ?? pose) && airTracked && q.airMarginMs <= 0) {
    return { ok: false, reason: 'unsafe_edit', quote: q };
  }
  if (q.needsSettle && Math.abs((q.stance?.y ?? pose.feet.y) - pose.feet.y) > 0.05 && isPoseSubmerged(terrain, pose)) {
    const timeToNearestAirMs = estimateTimeToNearestAirMs(terrain, pose.feet, { eyeHeight: pose.eyeHeight ?? 1.62 });
    const expectedMs =
      mockedCostMs != null
        ? mockedCostMs
        : q.stance?.grounded && pose.onGround === false
          ? q.expectedMs * 5
          : q.expectedMs;
    const floatMargin = computeAirMarginMs({
      airSupply: airSupply ?? pose.airSupply ?? toolContext?.airSupply ?? null,
      oxygenLevel: oxygenLevel ?? pose.oxygenLevel ?? toolContext?.oxygenLevel ?? null,
      approachMs,
      expectedMs,
      receiptTailMs,
      timeToNearestAirMs,
    });
    if (Number.isFinite(floatMargin) && floatMargin <= 0) {
      return { ok: false, reason: 'unsafe_edit', quote: q };
    }
  }
  return { ok: true, quote: q };
}

/**
 * Fast O(1) A* expansion pre-filter: checks 5-neighbor fluid/lava/falling-block safety
 * before ever invoking full 36-ray `quoteDig`.
 */
export function admitDigFast(terrain: any, pose: any, targetPos: any, { allowWater = false, allowFalling = false }: Record<string, any> = {}) {
  const fast = checkAdjacentDigSafety(terrain, targetPos, { allowWater, allowFalling });
  if (!fast.ok) {
    return { ok: false, reason: QUOTE_DIG_REASON_MAP[fast.reason as string] ?? 'unsafe_edit' };
  }
  return { ok: true };
}

/**
 * Single-source A* dig expansion admission that explicitly preserves all 6 safety
 * invariants of `quoteDig` while bypassing redundant 36-ray scans and tool re-selection:
 *   1. 6-neighbor lava (including dy = -1) & grounded self-support check
 *   2. Overhead pointed_dripstone check
 *   3. Overhead dy = +1 write-fence & unloaded check
 *   4. Dry-stance overhead water block & DigAndPillar `requireAirPocket: true` water/falling check
 *   5. Submerged airMarginMs / floatMargin breath reserve check
 *   6. Fast reach hit check with single-target `geom.hit('dig', pose, targetPos)` fallback
 */
export function admitDigExpansion({
  terrain,
  pose,
  targetPos,
  block = null,
  allowWater = true,
  requireAirPocket = false,
  corridorCells = [],
  approachMs = 0,
  costMs = 0,
  receiptTailMs = 180,
  airSupply = null,
  oxygenLevel = null,
  fastDigHit = null,
  geom = null,
  allowSelfDrop = false,
}: Record<string, any> = {}) {
  if (!terrain || !pose?.feet || !targetPos) return { ok: false, reason: 'unloaded' };
  const tx = Math.floor(targetPos.x);
  const ty = Math.floor(targetPos.y);
  const tz = Math.floor(targetPos.z);
  const b = block ?? terrain.at({ x: tx, y: ty, z: tz });
  if (!b?.loaded) return { ok: false, reason: 'unloaded' };
  if (b.fenced || terrain.isWriteFenced?.({ x: tx, y: ty, z: tz })) return { ok: false, reason: 'write_fence' };
  if (!breakable(b) || b.isHazard || b.isWater || b.isLava || b.isAir) {
    return { ok: false, reason: 'unsafe_edit' };
  }

  const feet = pose.feet;
  const width = pose.width ?? 0.6;
  const half = width / 2;
  const bodyMinX = Math.floor(feet.x - half + 1e-4);
  const bodyMaxX = Math.floor(feet.x + half - 1e-4);
  const bodyMinZ = Math.floor(feet.z - half + 1e-4);
  const bodyMaxZ = Math.floor(feet.z + half - 1e-4);
  const bodyOverlapsCol = (cx: number, cz: number) => cx >= bodyMinX && cx <= bodyMaxX && cz >= bodyMinZ && cz <= bodyMaxZ;

  const submerged = isPoseSubmerged(terrain, pose);
  const footInWater = Boolean(terrain.at(feet)?.isWater);
  const grounded = pose.onGround !== undefined
    ? Boolean(pose.onGround)
    : (() => {
        const sy = terrain.surfaceAt?.(feet);
        return sy !== null && sy !== undefined && Math.abs(feet.y - sy) <= 0.1;
      })();

  // Invariant 1a: grounded stance support check
  if (grounded) {
    const supportY = Math.floor(feet.y - 0.01);
    let anyLoaded = false;
    let anyUnloaded = false;
    for (let cx = bodyMinX; cx <= bodyMaxX; cx++) {
      for (let cz = bodyMinZ; cz <= bodyMaxZ; cz++) {
        const sb = terrain.at({ x: cx, y: supportY, z: cz });
        if (!sb?.loaded) anyUnloaded = true;
        else if (sb.isSolidFloor) anyLoaded = true;
      }
    }
    if (anyUnloaded && !anyLoaded) return { ok: false, reason: 'unloaded' };
  }

  // Invariant 1b: breaking block directly beneath stance
  if (bodyOverlapsCol(tx, tz) && ty === Math.floor(feet.y - 0.01)) {
    let landed = false;
    for (let dy = -1; dy >= -4; dy--) {
      const below = terrain.at({ x: tx, y: ty + dy, z: tz });
      if (!below?.loaded) return { ok: false, reason: 'unloaded' };
      if (below.isLava || below.isHazard || isLavaBlockName(below.name)) return { ok: false, reason: 'unsafe_edit' };
      if (below.isSolidFloor || below.isWater) {
        landed = true;
        break;
      }
    }
    if (!landed && !allowSelfDrop) return { ok: false, reason: 'unsafe_edit' };
  }

  let corridorSet: Set<string> | null = null;
  const getCorridor = () => {
    if (!corridorSet) {
      corridorSet = new Set();
      for (const p of corridorCells) {
        if (p && Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z)) {
          corridorSet.add(key(cell(p)));
        }
      }
    }
    return corridorSet;
  };

  let waterInrushSide = false;

  // Invariants 1c, 2, 3, 4: 6-neighbor check (including dy = -1)
  for (let i = 0; i < SIX_NEIGHBORS.length; i++) {
    const [dx, dy, dz] = SIX_NEIGHBORS[i];
    const nPos = { x: tx + dx, y: ty + dy, z: tz + dz };
    const n = terrain.at(nPos);
    if (!n?.loaded) {
      if (dy === 1) return { ok: false, reason: 'unloaded' };
      continue;
    }
    const name = n.name;
    // Invariant 1c: 6-neighbor lava/fire (includes dy = -1)
    if (n.isLava || isLavaBlockName(name) || isFireBlockName(name)) {
      return { ok: false, reason: 'unsafe_edit' };
    }
    if (dy === 1) {
      // Invariant 3: overhead write fence
      if (n.fenced || terrain.isWriteFenced?.(nPos)) {
        return { ok: false, reason: 'write_fence' };
      }
      // Invariant 2: overhead pointed_dripstone
      if (n.isPointedDripstone) {
        return { ok: false, reason: 'unsafe_edit' };
      }
      // Invariant 4a: dry stance overhead water & requireAirPocket overhead water
      if (n.isWater || isWaterBlockName(name) || isWaterloggedState(n)) {
        if (requireAirPocket || (!submerged && !footInWater)) {
          return { ok: false, reason: 'unsafe_edit' };
        }
        if (allowWater === false) return { ok: false, reason: 'unsafe_edit' };
      }
      // Falling gravel/sand overhead: check lava above falling column; block only if hits bot, corridor, or requireAirPocket
      if (n.isFalling || isFallingBlockName(name)) {
        for (let ay = ty + 2; ay <= ty + 6; ay++) {
          const ab = terrain.at({ x: tx, y: ay, z: tz });
          if (!ab?.loaded) break;
          if (ab.isLava || isLavaBlockName(ab.name)) return { ok: false, reason: 'unsafe_edit' };
          if (!ab.isFalling && !isFallingBlockName(ab.name)) break;
        }
        if (!isFallingBlockName(b.name)) {
          const hitsBot = bodyOverlapsCol(tx, tz) && feet.y <= ty + 1 + 1e-4;
          const cor = getCorridor();
          let hitsCorridor = cor.has(`${tx},${ty},${tz}`);
          if (!hitsCorridor) {
            for (let fy = ty - 1; fy >= ty - 4; fy--) {
              const fb = terrain.at({ x: tx, y: fy, z: tz });
              if (!fb?.loaded || fb.isSolidFloor || fb.shapes?.length) break;
              if (cor.has(`${tx},${fy},${tz}`)) {
                hitsCorridor = true;
                break;
              }
            }
          }
          if (hitsBot || hitsCorridor || requireAirPocket) {
            return { ok: false, reason: 'unsafe_edit' };
          }
        }
      }
    } else if (dy === 0 && (n.isWater || isWaterBlockName(name) || isWaterloggedState(n))) {
      waterInrushSide = true;
      // Invariant 4b: requireAirPocket (DigAndPillar) rejects side water inrush
      if (requireAirPocket && (!n.isWaterVolume || Number(n.properties?.level ?? 0) < 7)) {
        return { ok: false, reason: 'unsafe_edit' };
      }
      if (allowWater === false && !submerged && !footInWater) {
        const under = terrain.at({ x: tx, y: ty - 1, z: tz });
        const spreads = under?.loaded && (under.isSolidFloor || under.shapes?.length > 0);
        const cor = getCorridor();
        const entersBot = (bodyOverlapsCol(tx, tz) && Math.abs(feet.y - ty) <= 1.5) ||
          (spreads && Math.abs(feet.y - ty) <= 1.5 && HORIZ_FOUR.some(([hx, hz]) => bodyOverlapsCol(tx + hx, tz + hz)));
        const entersCorridor = cor.has(`${tx},${ty},${tz}`) ||
          (spreads && HORIZ_FOUR.some(([hx, hz]) => cor.has(`${tx + hx},${ty},${tz + hz}`)));
        if (entersBot || entersCorridor) return { ok: false, reason: 'unsafe_edit' };
      }
    }
  }

  // Invariant 5: submerged breath margin & floatMargin
  const resolvedAirSupply = airSupply ?? pose.airSupply ?? null;
  const resolvedOxygen = oxygenLevel ?? pose.oxygenLevel ?? null;
  const airTracked = Number.isFinite(resolvedAirSupply ?? resolvedOxygen);
  if (submerged && airTracked) {
    const timeToNearestAirMs = estimateTimeToNearestAirMs(terrain, feet, { eyeHeight: pose.eyeHeight ?? 1.62 });
    const expectedMs = !grounded ? costMs * 5 : costMs;
    const airMarginMs = computeAirMarginMs({
      airSupply: resolvedAirSupply,
      oxygenLevel: resolvedOxygen,
      approachMs,
      expectedMs,
      receiptTailMs,
      timeToNearestAirMs,
    });
    if (Number.isFinite(airMarginMs) && airMarginMs <= 0) {
      return { ok: false, reason: 'unsafe_edit' };
    }
  }

  // Invariant 6: fast reach hit, falling back only on miss to single-target geom.hit('dig')
  const fastHit = typeof fastDigHit === 'function' ? fastDigHit(targetPos) : fastDigHit;
  if (!fastHit) {
    const eyeY = feet.y + (pose.eyeHeight ?? 1.62);
    const dx = tx + 0.5 - feet.x;
    const dy = ty + 0.5 - eyeY;
    const dz = tz + 0.5 - feet.z;
    if (dx * dx + dy * dy + dz * dz > 5.5 * 5.5) {
      return { ok: false, reason: 'no_pose' };
    }
    const g = geom ?? new WorldGeometry(terrain);
    if (!g.hit('dig', pose, { x: tx, y: ty, z: tz })) {
      return { ok: false, reason: 'no_pose' };
    }
  }

  return { ok: true, waterInrush: waterInrushSide };
}
