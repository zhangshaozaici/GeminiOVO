import { isInteractiveBlock } from '../world/driver-helpers.js';
import { computeAirMarginMs, estimateTimeToNearestAirMs, isPoseSubmerged, quoteDig } from '../world/work-quote.js';
import { MiningCache, checkAdjacentDigSafety } from './mining-cache.js';

export { MiningCache, checkAdjacentDigSafety };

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
