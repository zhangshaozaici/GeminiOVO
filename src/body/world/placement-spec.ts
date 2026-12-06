import { CROP_CATALOG, ContractError, ERROR_CODES as E, TWO_TALL_PLANTS } from '../../contracts/index.js';
import { blockProperties, key, offset } from '../navigation/terrain.js';
import type { BlockDefLike, BlockStateDef, McDataLike, ShapeBox } from '../world-query/types.js';
import type {
  BlockPropertyValue,
  IntVec3,
  PlacementEntryInput,
  PlacementSpec,
  ToolTransformSpec,
  Vec3Like,
} from './types.js';

export interface PlacementTerrainCellLike {
  loaded?: boolean;
  name?: string;
  isAir?: boolean;
  isReplaceable?: boolean;
  isHazard?: boolean;
  isWater?: boolean;
  isFullBlock?: boolean;
  shapes?: readonly ShapeBox[];
  properties?: Readonly<Record<string, unknown>>;
}

export interface PlacementTerrainLike {
  data?: McDataLike;
  at(pos: Vec3Like): PlacementTerrainCellLike;
  describe(block: string): { isFullBlock?: boolean; shapes: readonly ShapeBox[] };
  state?(def: BlockDefLike, id: number): { shapes: readonly ShapeBox[] };
}

const HORIZONTAL_FACINGS = Object.freeze(['north', 'south', 'east', 'west'] as const);
const ALL_FACINGS = Object.freeze(['down', 'up', 'north', 'south', 'east', 'west'] as const);
const AXIS_VALUES = Object.freeze(['x', 'y', 'z'] as const);
const STAIR_SHAPES = Object.freeze(['straight', 'inner_left', 'inner_right', 'outer_left', 'outer_right'] as const);

const DIR_VEC: Readonly<Record<string, Readonly<{ x: number; y: number; z: number }>>> = Object.freeze({
  down: Object.freeze({ x: 0, y: -1, z: 0 }),
  up: Object.freeze({ x: 0, y: 1, z: 0 }),
  north: Object.freeze({ x: 0, y: 0, z: -1 }),
  south: Object.freeze({ x: 0, y: 0, z: 1 }),
  east: Object.freeze({ x: 1, y: 0, z: 0 }),
  west: Object.freeze({ x: -1, y: 0, z: 0 }),
});

const OPPOSITE_DIR: Readonly<Record<string, string>> = Object.freeze({
  down: 'up',
  up: 'down',
  north: 'south',
  south: 'north',
  east: 'west',
  west: 'east',
});

const LEFT_OF: Readonly<Record<string, string>> = Object.freeze({
  north: 'west',
  east: 'north',
  south: 'east',
  west: 'south',
});

const RIGHT_OF: Readonly<Record<string, string>> = Object.freeze({
  north: 'east',
  east: 'south',
  south: 'west',
  west: 'north',
});

// Mineflayer yaw = atan2(-dx, -dz): 0=north, pi=south, -pi/2=east, +pi/2=west.
const YAW_FOR_DIR: Readonly<Record<string, number>> = Object.freeze({
  north: 0,
  south: Math.PI,
  east: -Math.PI / 2,
  west: Math.PI / 2,
});

const UNPLACEABLE_WORLD_ONLY_BLOCKS = new Set([
  'air', 'cave_air', 'void_air', 'water', 'lava', 'piston_head', 'moving_piston',
  'nether_portal', 'end_portal', 'end_gateway', 'bubble_column', 'frosted_ice',
  'fire', 'soul_fire', 'attached_pumpkin_stem', 'attached_melon_stem',
  'tall_seagrass', 'kelp_plant', 'weeping_vines_plant', 'twisting_vines_plant',
  'cave_vines_plant', 'big_dripleaf_stem', 'water_cauldron', 'lava_cauldron',
  'powder_snow_cauldron', 'candle_cake',
]);

const IRREGULAR_CROP_ENTRIES = Object.entries(CROP_CATALOG).filter(
  ([block, spec]) => Boolean(spec.seed) && spec.seed !== block,
);

const IRREGULAR_ITEM_TO_BLOCKS: Readonly<Record<string, string[]>> = Object.freeze({
  redstone: ['redstone_wire'],
  string: ['tripwire'],
  cocoa_beans: ['cocoa'],
  ...Object.fromEntries(IRREGULAR_CROP_ENTRIES.map(([block, spec]) => [spec.seed, [block]])),
  sweet_berries: ['sweet_berry_bush'],
  glow_berries: ['cave_vines'],
  bamboo: ['bamboo_sapling', 'bamboo'],
  powder_snow_bucket: ['powder_snow'],
});

const BLOCK_TO_IRREGULAR_ITEM: Readonly<Record<string, string>> = Object.freeze({
  redstone_wire: 'redstone',
  tripwire: 'string',
  cocoa: 'cocoa_beans',
  ...Object.fromEntries(IRREGULAR_CROP_ENTRIES.map(([block, spec]) => [block, spec.seed])),
  sweet_berry_bush: 'sweet_berries',
  cave_vines: 'glow_berries',
  bamboo_sapling: 'bamboo',
  powder_snow: 'powder_snow_bucket',
});

const CROP_FAMILIES: Readonly<Record<string, Readonly<{ item: string; support: string }>>> = Object.freeze(
  Object.fromEntries(
    Object.entries(CROP_CATALOG)
      .filter(([block, spec]) => block !== 'pitcher_crop' && (spec.support === 'farmland' || spec.support === 'soul_sand'))
      .map(([block, spec]) => [block, Object.freeze({ item: spec.seed, support: spec.support })]),
  ),
);

const SUPPORT_NORMAL_ALIGNED = new Set([
  'shulker_box', 'end_rod', 'lightning_rod', 'amethyst_cluster', 'large_amethyst_bud',
  'medium_amethyst_bud', 'small_amethyst_bud', 'ladder', 'tripwire_hook', 'cocoa',
]);

const LOOK_OPPOSITE_6WAY = new Set([
  'barrel', 'dispenser', 'dropper', 'piston', 'sticky_piston',
  'command_block', 'repeating_command_block', 'chain_command_block',
]);

const LOOK_SAME_6WAY = new Set(['observer']);

const LOOK_OPPOSITE_4WAY = new Set([
  'furnace', 'blast_furnace', 'smoker', 'chest', 'trapped_chest', 'ender_chest',
  'carved_pumpkin', 'jack_o_lantern', 'loom', 'stonecutter', 'beehive', 'bee_nest',
  'chiseled_bookshelf', 'lectern', 'repeater', 'comparator',
]);

const LOOK_SAME_4WAY = new Set([
  'campfire', 'soul_campfire', 'calibrated_sculk_sensor', 'decorated_pot',
  'pink_petals', 'big_dripleaf', 'end_portal_frame',
]);

const ANVIL_90_CW = new Set(['anvil', 'chipped_anvil', 'damaged_anvil']);

const CEILING_PLANTS = new Set([
  'spore_blossom', 'hanging_roots', 'weeping_vines', 'cave_vines',
]);

const FLOOR_ONLY_EXACT = new Set([
  'rail', 'powered_rail', 'detector_rail', 'activator_rail',
  'redstone_wire', 'repeater', 'comparator', 'snow', 'flower_pot', 'cake', 'brewing_stand',
  'bamboo', 'bamboo_sapling', 'sugar_cane', 'cactus', 'chorus_flower', 'nether_sprouts',
  'crimson_fungus', 'warped_fungus', 'crimson_roots', 'warped_roots',
  'seagrass', 'kelp', 'fern', 'grass', 'dead_bush', 'dandelion', 'poppy', 'blue_orchid',
  'allium', 'azure_bluet', 'oxeye_daisy', 'cornflower', 'lily_of_the_valley',
  'wither_rose', 'torchflower', 'pink_petals', 'lily_pad', 'frogspawn',
  'sea_pickle', 'turtle_egg', 'heavy_weighted_pressure_plate', 'light_weighted_pressure_plate',
  'stone_pressure_plate', 'polished_blackstone_pressure_plate', 'azalea', 'flowering_azalea',
  'moss_carpet', 'sweet_berry_bush', 'pitcher_crop',
]);

function badArg(message: string): never {
  throw new ContractError(E.BAD_ARGUMENT, message);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function sameCell(a: Vec3Like | null | undefined, b: Vec3Like | null | undefined): boolean {
  return Boolean(a && b && a.x === b.x && a.y === b.y && a.z === b.z);
}

function assertIntPos(pos: unknown, label = 'pos'): IntVec3 {
  if (!isPlainObject(pos)) badArg(`${label} must be an integer coordinate object.`);
  for (const k of AXIS_VALUES) {
    if (typeof pos[k] !== 'number' || !Number.isSafeInteger(pos[k])) badArg(`${label}.${k} must be a safe integer.`);
  }
  return { x: pos.x as number, y: pos.y as number, z: pos.z as number };
}

function matchesProps(
  expected: Readonly<Record<string, unknown>>,
  actual: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  for (const [k, v] of Object.entries(expected)) {
    if (actual?.[k] !== v) return false;
  }
  return true;
}

function stateIdsMatching(
  terrain: PlacementTerrainLike,
  stateNames: readonly string[],
  expectedProps: Readonly<Record<string, BlockPropertyValue>>,
): number[] {
  const ids: number[] = [];
  const blocksByName = terrain.data?.blocksByName;
  if (!blocksByName) return ids;
  for (const name of stateNames) {
    const def = blocksByName[name];
    if (!def || typeof def.minStateId !== 'number' || typeof def.maxStateId !== 'number') continue;
    for (let id = def.minStateId; id <= def.maxStateId; id++) {
      if (matchesProps(expectedProps, blockProperties(def, id))) ids.push(id);
    }
  }
  return ids;
}

function supportDirection(target: Vec3Like | null | undefined, support: Vec3Like | null | undefined): string | null {
  if (!target || !support) return null;
  const dx = support.x - target.x;
  const dy = support.y - target.y;
  const dz = support.z - target.z;
  if (Math.abs(dx) + Math.abs(dy) + Math.abs(dz) !== 1) return null;
  if (dy === -1) return 'down';
  if (dy === 1) return 'up';
  if (dz === -1) return 'north';
  if (dz === 1) return 'south';
  if (dx === 1) return 'east';
  if (dx === -1) return 'west';
  return null;
}

function makeAllowSupport(
  supportFaces: readonly string[],
  blockedPositions: readonly Vec3Like[] = [],
): (target: Vec3Like, support: Vec3Like) => boolean {
  const allowed = new Set(supportFaces);
  const blocked = new Set(blockedPositions.map((p) => key(p)));
  return (target: Vec3Like, support: Vec3Like) => {
    const dir = supportDirection(target, support);
    if (!dir || !allowed.has(dir)) return false;
    return !blocked.has(key(support));
  };
}

function isSameStair(terrain: PlacementTerrainLike, pos: Vec3Like, facing: string, half: string): boolean {
  const b = terrain.at(pos);
  return Boolean(b.loaded && b.name?.endsWith('_stairs') && b.properties?.facing === facing && b.properties?.half === half);
}

function computeStairShape(terrain: PlacementTerrainLike, anchor: Vec3Like, facing: string, half: string): string {
  const fVec = DIR_VEC[facing];
  const front = terrain.at(offset(anchor, fVec.x, 0, fVec.z));
  if (front.loaded && front.name?.endsWith('_stairs') && front.properties?.half === half) {
    const ff = typeof front.properties?.facing === 'string' ? front.properties.facing : null;
    if (ff && ff !== facing && ff !== OPPOSITE_DIR[facing]) {
      const oppVec = DIR_VEC[OPPOSITE_DIR[ff]];
      if (!isSameStair(terrain, offset(anchor, oppVec.x, 0, oppVec.z), facing, half)) {
        if (ff === LEFT_OF[facing]) return 'outer_left';
        if (ff === RIGHT_OF[facing]) return 'outer_right';
      }
    }
  }
  const back = terrain.at(offset(anchor, -fVec.x, 0, -fVec.z));
  if (back.loaded && back.name?.endsWith('_stairs') && back.properties?.half === half) {
    const bf = typeof back.properties?.facing === 'string' ? back.properties.facing : null;
    if (bf && bf !== facing && bf !== OPPOSITE_DIR[facing]) {
      const sideVec = DIR_VEC[bf];
      if (!isSameStair(terrain, offset(anchor, sideVec.x, 0, sideVec.z), facing, half)) {
        if (bf === LEFT_OF[facing]) return 'inner_left';
        if (bf === RIGHT_OF[facing]) return 'inner_right';
      }
    }
  }
  return 'straight';
}

function canRealizeStairShape(
  terrain: PlacementTerrainLike,
  anchor: Vec3Like,
  facing: string,
  half: string | undefined,
  requestedShape: string,
): boolean {
  const candidateHalves = half ? [half] : ['bottom', 'top'];
  return candidateHalves.some((h) => computeStairShape(terrain, anchor, facing, h) === requestedShape);
}

function shapesForSpec(terrain: PlacementTerrainLike, stateName: string, stateIds: readonly number[]): number[][] {
  const id = stateIds[0];
  const def = terrain.data?.blocksByName?.[stateName];
  if (def && typeof id === 'number' && Number.isInteger(id) && typeof terrain.state === 'function') {
    return terrain.state(def, id).shapes.map((s) => [...s]);
  }
  return terrain.describe(stateName).shapes.map((s) => [...s]);
}

function isUnplaceableBlockName(name: string | null | undefined): boolean {
  return Boolean(!name || UNPLACEABLE_WORLD_ONLY_BLOCKS.has(name) || name.startsWith('potted_') || name.endsWith('_candle_cake'));
}

function deriveWallBlockName(standingName: string | null | undefined): string | null {
  if (!standingName) return null;
  if (standingName.endsWith('torch') && !standingName.endsWith('wall_torch')) {
    return standingName.slice(0, -'torch'.length) + 'wall_torch';
  }
  if (standingName.endsWith('_hanging_sign') && !standingName.endsWith('_wall_hanging_sign')) {
    return standingName.slice(0, -'_hanging_sign'.length) + '_wall_hanging_sign';
  }
  if (standingName.endsWith('_sign') && !standingName.endsWith('_wall_sign')) {
    return standingName.slice(0, -'_sign'.length) + '_wall_sign';
  }
  if (standingName.endsWith('_banner') && !standingName.endsWith('_wall_banner')) {
    return standingName.slice(0, -'_banner'.length) + '_wall_banner';
  }
  if (standingName.endsWith('_head') && !standingName.endsWith('_wall_head')) {
    return standingName.slice(0, -'_head'.length) + '_wall_head';
  }
  if (standingName.endsWith('_skull') && !standingName.endsWith('_wall_skull')) {
    return standingName.slice(0, -'_skull'.length) + '_wall_skull';
  }
  if (standingName.endsWith('_coral_fan') && !standingName.endsWith('_coral_wall_fan')) {
    return standingName.slice(0, -'_coral_fan'.length) + '_coral_wall_fan';
  }
  return null;
}

function deriveStandingNameFromWall(wallName: string | null | undefined): string | null {
  if (!wallName) return null;
  if (wallName.endsWith('wall_torch')) return wallName.slice(0, -'wall_torch'.length) + 'torch';
  if (wallName.endsWith('_wall_hanging_sign')) return wallName.slice(0, -'_wall_hanging_sign'.length) + '_hanging_sign';
  if (wallName.endsWith('_wall_sign')) return wallName.slice(0, -'_wall_sign'.length) + '_sign';
  if (wallName.endsWith('_wall_banner')) return wallName.slice(0, -'_wall_banner'.length) + '_banner';
  if (wallName.endsWith('_wall_head')) return wallName.slice(0, -'_wall_head'.length) + '_head';
  if (wallName.endsWith('_wall_skull')) return wallName.slice(0, -'_wall_skull'.length) + '_skull';
  if (wallName.endsWith('_coral_wall_fan')) return wallName.slice(0, -'_coral_wall_fan'.length) + '_coral_fan';
  return null;
}

function stringProp(props: Readonly<Record<string, BlockPropertyValue>>, keyName: string): string | undefined {
  const val = props[keyName];
  return typeof val === 'string' ? val : undefined;
}

/**
 * Validates `props` against MC 1.20.1 `def.states` (`bool`, `enum`, `int`),
 * returning `{ expectedProps, allowedStateIds }`. Throws `BAD_ARGUMENT` on invalid
 * property keys, out-of-range/wrong-type values, or empty state matches.
 */
export function validatePropsAgainstDefs(
  defs: BlockDefLike | readonly BlockStateDef[] | null | undefined,
  props: Record<string, unknown> = {},
): { expectedProps: Record<string, BlockPropertyValue>; allowedStateIds: number[] } {
  const isBlockDef = Boolean(defs && !Array.isArray(defs) && Array.isArray((defs as BlockDefLike).states));
  const stateDefs: readonly BlockStateDef[] = Array.isArray(defs)
    ? defs
    : ((defs as BlockDefLike | null | undefined)?.states ?? []);
  const blockLabel = !Array.isArray(defs) && (defs as BlockDefLike | null | undefined)?.name
    ? (defs as BlockDefLike).name
    : 'block';
  if (!isPlainObject(props)) badArg(`props for "${blockLabel}" must be a plain object.`);

  const byName = new Map<string, BlockStateDef>(stateDefs.map((s) => [s.name, s]));
  const expectedProps: Record<string, BlockPropertyValue> = {};

  for (const [k, v] of Object.entries(props)) {
    const sDef = byName.get(k);
    if (!sDef) badArg(`Unsupported property "${k}" for block "${blockLabel}".`);
    if (sDef.type === 'bool') {
      if (typeof v !== 'boolean') badArg(`props.${k} must be a boolean.`);
      expectedProps[k] = v;
    } else if (sDef.type === 'int') {
      if (typeof v !== 'number' || !Number.isSafeInteger(v)) badArg(`props.${k} must be an integer.`);
      const allowed = Array.isArray(sDef.values)
        ? sDef.values.includes(String(v))
        : (v >= 0 && v < sDef.num_values);
      if (!allowed) badArg(`props.${k} for "${blockLabel}" value ${v} is out of range.`);
      expectedProps[k] = v;
    } else if (sDef.type === 'enum') {
      if (typeof v !== 'string' || !Array.isArray(sDef.values) || !sDef.values.includes(v)) {
        badArg(`props.${k} must be one of: ${(sDef.values ?? []).join(', ')}.`);
      }
      expectedProps[k] = v;
    } else {
      badArg(`Unsupported state type "${sDef.type}" for "${k}".`);
    }
  }

  let allowedStateIds: number[];
  const blockDef = !Array.isArray(defs) ? (defs as BlockDefLike | null | undefined) : null;
  if (
    isBlockDef &&
    blockDef &&
    typeof blockDef.minStateId === 'number' && Number.isInteger(blockDef.minStateId) &&
    typeof blockDef.maxStateId === 'number' && Number.isInteger(blockDef.maxStateId)
  ) {
    allowedStateIds = [];
    for (let id = blockDef.minStateId; id <= blockDef.maxStateId; id++) {
      if (matchesProps(expectedProps, blockProperties(blockDef, id))) allowedStateIds.push(id);
    }
  } else {
    const total = stateDefs.reduce((acc, s) => acc * (s.num_values ?? 1), 1);
    allowedStateIds = [];
    for (let offsetId = 0; offsetId < total; offsetId++) {
      let rem = offsetId;
      let ok = true;
      for (let idx = stateDefs.length - 1; idx >= 0; idx--) {
        const s = stateDefs[idx];
        const nv = s.num_values ?? 1;
        const valIdx = rem % nv;
        rem = (rem - valIdx) / nv;
        if (Object.hasOwn(expectedProps, s.name)) {
          let decoded: BlockPropertyValue | undefined;
          if (s.type === 'bool') decoded = valIdx === 0;
          else if (s.type === 'int') decoded = s.values ? Number(s.values[valIdx]) : valIdx;
          else {
            const rawVal = s.values?.[valIdx];
            decoded = typeof rawVal === 'string' || typeof rawVal === 'number' || typeof rawVal === 'boolean' ? rawVal : undefined;
          }
          if (decoded !== expectedProps[s.name]) { ok = false; break; }
        }
      }
      if (ok) allowedStateIds.push(offsetId);
    }
  }

  if (allowedStateIds.length === 0) {
    badArg(`No matching block state ids for "${blockLabel}" with requested props.`);
  }
  return { expectedProps, allowedStateIds };
}

/**
 * Resolves an inventory item name into the candidate MC 1.20.1 block state names
 * that right-click placement can legitimately produce.
 */
export function resolveItemToPlacementBlocks(data: McDataLike | null | undefined, itemName: unknown): string[] {
  if (!data?.blocksByName || typeof itemName !== 'string' || !itemName) return [];
  if (Object.hasOwn(IRREGULAR_ITEM_TO_BLOCKS, itemName)) {
    return IRREGULAR_ITEM_TO_BLOCKS[itemName].filter((b) => Boolean(data.blocksByName?.[b]));
  }
  if (!data.blocksByName[itemName] || isUnplaceableBlockName(itemName)) return [];
  const wallName = deriveWallBlockName(itemName);
  if (wallName && data.blocksByName[wallName]) {
    return [itemName, wallName];
  }
  return [itemName];
}

export function isPlaceableBlockItem(data: McDataLike | null | undefined, itemName: unknown): boolean {
  return resolveItemToPlacementBlocks(data, itemName).length > 0;
}

function resolveExpectedItem(terrain: PlacementTerrainLike, blockName: string): string {
  if (Object.hasOwn(BLOCK_TO_IRREGULAR_ITEM, blockName)) return BLOCK_TO_IRREGULAR_ITEM[blockName];
  const standing = deriveStandingNameFromWall(blockName);
  if (standing && terrain.data?.itemsByName?.[standing]) return standing;
  if (terrain.data?.itemsByName?.[blockName]) return blockName;
  return blockName;
}

function isFloorOnlyBlock(blockName: string): boolean {
  return Boolean(
    FLOOR_ONLY_EXACT.has(blockName) ||
    blockName.endsWith('_rail') ||
    blockName.endsWith('_pressure_plate') ||
    blockName.endsWith('_carpet') ||
    blockName.endsWith('_sapling') ||
    blockName.endsWith('_tulip') ||
    blockName.endsWith('_roots') ||
    blockName.endsWith('_fungus'),
  );
}

function compileTorchOrWallVariant(
  terrain: PlacementTerrainLike,
  anchor: IntVec3,
  block: string,
  props: Record<string, unknown>,
  standingName: string,
  wallName: string,
  item: string,
): PlacementSpec {
  const standingDef = terrain.data?.blocksByName?.[standingName];
  const wallDef = terrain.data?.blocksByName?.[wallName];
  const isWallOnlyBlock = block === wallName;

  if (isWallOnlyBlock) {
    const { expectedProps } = validatePropsAgainstDefs(wallDef, props);
    const facing = stringProp(expectedProps, 'facing');
    const supportFaces = facing ? [OPPOSITE_DIR[facing]] : [...HORIZONTAL_FACINGS];
    const allowedStateIds = stateIdsMatching(terrain, [wallName], expectedProps);
    const kind = standingName.endsWith('torch') ? 'torch' : 'wall_block';
    return {
      kind,
      block,
      anchor,
      footprint: [{ pos: anchor, expectedStates: [wallName], expectedProps, allowedStateIds }],
      supportFaces,
      clickHeight: 0.5,
      yawHint: facing ? YAW_FOR_DIR[OPPOSITE_DIR[facing]] : null,
      pitchHint: null,
      isMultiCell: false,
      expectedItem: item,
      isFullBlock: false,
      collisionBoxes: shapesForSpec(terrain, wallName, allowedStateIds),
      allowSupport: makeAllowSupport(supportFaces),
    };
  }

  // Standing block with optional wall variant. If props.facing is given, route to wall variant;
  // otherwise merge allowed keys from standing and wall defs cleanly.
  if (props.facing !== undefined) {
    const { expectedProps } = validatePropsAgainstDefs(wallDef, props);
    const facing = stringProp(expectedProps, 'facing') ?? 'north';
    const supportFaces = [OPPOSITE_DIR[facing]];
    const allowedStateIds = stateIdsMatching(terrain, [wallName], expectedProps);
    return {
      kind: standingName.endsWith('torch') ? 'torch' : 'wall_attachable',
      block,
      anchor,
      footprint: [{ pos: anchor, expectedStates: [wallName], expectedProps, allowedStateIds }],
      supportFaces,
      clickHeight: 0.5,
      yawHint: YAW_FOR_DIR[OPPOSITE_DIR[facing]],
      pitchHint: null,
      isMultiCell: false,
      expectedItem: item,
      isFullBlock: false,
      collisionBoxes: shapesForSpec(terrain, wallName, allowedStateIds),
      allowSupport: makeAllowSupport(supportFaces),
    };
  }

  const { expectedProps } = validatePropsAgainstDefs(standingDef, props);
  const canPlaceOnFloor = standingName.endsWith('torch') || !wallName.endsWith('_wall_hanging_sign') ? true : true;
  const expectedStates = [standingName, wallName];
  const isHangingSign = standingName.endsWith('_hanging_sign');
  const supportFaces = isHangingSign
    ? ['up', ...HORIZONTAL_FACINGS]
    : canPlaceOnFloor
      ? ['down', ...HORIZONTAL_FACINGS]
      : [...HORIZONTAL_FACINGS];
  const allowedStateIds = stateIdsMatching(terrain, expectedStates, expectedProps);
  return {
    kind: standingName.endsWith('torch') ? 'torch' : 'standing_or_wall',
    block,
    anchor,
    footprint: [{ pos: anchor, expectedStates, expectedProps, allowedStateIds }],
    supportFaces,
    clickHeight: 0.5,
    yawHint: null,
    pitchHint: null,
    isMultiCell: false,
    expectedItem: item,
    isFullBlock: false,
    collisionBoxes: shapesForSpec(terrain, standingName, allowedStateIds),
    allowSupport: makeAllowSupport(supportFaces),
  };
}

/**
 * Data-driven placement compiler over MC 1.20.1 `def.states` and block geometry.
 */
export function compilePlacementSpec(
  terrain: PlacementTerrainLike | null | undefined,
  entry: PlacementEntryInput | Record<string, unknown>,
): PlacementSpec {
  if (!terrain?.data?.blocksByName || typeof terrain.describe !== 'function' || typeof terrain.at !== 'function') {
    badArg('A valid TerrainView is required.');
  }
  if (!isPlainObject(entry)) badArg('Placement entry must be a plain object.');
  const rawPos = entry.pos ?? { x: entry.x, y: entry.y, z: entry.z };
  const anchor = assertIntPos(rawPos, 'entry.pos');
  const block = entry.block;
  if (typeof block !== 'string' || !terrain.data.blocksByName[block]) {
    badArg(`Unknown block "${String(block)}".`);
  }
  if (isUnplaceableBlockName(block)) {
    badArg(`Block "${block}" cannot be directly placed.`);
  }
  const props = entry.props === undefined ? {} : entry.props;
  if (!isPlainObject(props)) badArg('entry.props must be a plain object.');

  const def = terrain.data.blocksByName[block];
  if (!def) badArg(`Unknown block "${block}".`);
  const desc = terrain.describe(block);
  const stateNames = new Set((def.states ?? []).map((s) => s.name));
  const facingState = (def.states ?? []).find((s) => s.name === 'facing');

  // 1. Standing <-> Wall pair families (torches, signs, hanging signs, banners, heads/skulls, coral fans)
  const wallPair = deriveWallBlockName(block);
  const standingPair = deriveStandingNameFromWall(block);
  if ((wallPair && terrain.data.blocksByName[wallPair]) || (standingPair && terrain.data.blocksByName[standingPair])) {
    const sName = standingPair ?? block;
    const wName = wallPair ?? block;
    const expectedItem = resolveExpectedItem(terrain, sName);
    return compileTorchOrWallVariant(terrain, anchor, block, props, sName, wName, expectedItem);
  }

  // 2. Crops planted strictly on farmland / soul_sand
  const cropFamily = CROP_FAMILIES[block];
  if (cropFamily) {
    const { expectedProps, allowedStateIds } = validatePropsAgainstDefs(def, props);
    const supportFaces = ['down'];
    return {
      kind: 'crop',
      block,
      anchor,
      footprint: [{ pos: anchor, expectedStates: [block], expectedProps, allowedStateIds }],
      supportFaces,
      clickHeight: 0.5,
      yawHint: null,
      pitchHint: null,
      isMultiCell: false,
      expectedItem: cropFamily.item,
      isFullBlock: false,
      collisionBoxes: [],
      allowSupport: (target, support) =>
        supportDirection(target, support) === 'down' &&
        terrain.at(support).name === cropFamily.support,
    };
  }

  // 3. Slab (*_slab), including in-place double-slab merge over an existing matching half-slab
  if (block.endsWith('_slab')) {
    const { expectedProps, allowedStateIds } = validatePropsAgainstDefs(def, props);
    if (expectedProps.type === 'double') {
      const live = terrain.at(anchor);
      const liveType = live?.loaded && live.name === block ? live.properties?.type : null;
      if (liveType === 'bottom' || liveType === 'top') {
        const supportFaces = [liveType === 'bottom' ? 'up' : 'down'];
        return {
          kind: 'slab',
          block,
          anchor,
          footprint: [{ pos: anchor, expectedStates: [block], expectedProps, allowedStateIds }],
          supportFaces,
          clickHeight: 0.5,
          yawHint: null,
          pitchHint: null,
          isMultiCell: false,
          inPlaceMerge: true,
          existingSlabType: liveType,
          expectedItem: resolveExpectedItem(terrain, block),
          isFullBlock: true,
          collisionBoxes: [[0, 0, 0, 1, 1, 1]],
          allowSupport: (t, s) => sameCell(t, s),
        };
      }
      badArg('Double slab ("type": "double") cannot be placed in a single click; place "bottom" and "top" slabs in two steps.');
    }
    const supportFaces = expectedProps.type === 'bottom'
      ? ['down', ...HORIZONTAL_FACINGS]
      : expectedProps.type === 'top'
        ? ['up', ...HORIZONTAL_FACINGS]
        : [...ALL_FACINGS];
    return {
      kind: 'slab',
      block,
      anchor,
      footprint: [{ pos: anchor, expectedStates: [block], expectedProps, allowedStateIds }],
      supportFaces,
      clickHeight: expectedProps.type === 'top' ? 0.75 : 0.25,
      yawHint: null,
      pitchHint: null,
      isMultiCell: false,
      expectedItem: resolveExpectedItem(terrain, block),
      isFullBlock: false,
      collisionBoxes: shapesForSpec(terrain, block, allowedStateIds),
      allowSupport: makeAllowSupport(supportFaces),
    };
  }

  // 4. Stairs (*_stairs) with realizability check when props.shape specified
  if (block.endsWith('_stairs')) {
    const { expectedProps, allowedStateIds } = validatePropsAgainstDefs(def, props);
    const facing = stringProp(expectedProps, 'facing');
    const half = stringProp(expectedProps, 'half');
    const shape = stringProp(expectedProps, 'shape');
    if (expectedProps.shape !== undefined) {
      if (!shape || !(STAIR_SHAPES as readonly string[]).includes(shape) || !facing) {
        badArg('Stair shape validation requires props.facing.');
      }
      if (!canRealizeStairShape(terrain, anchor, facing, half, shape)) {
        badArg(`Requested stair shape "${shape}" is not physically realizable at (${anchor.x},${anchor.y},${anchor.z}).`);
      }
    }
    const supportFaces = half === 'bottom'
      ? ['down', ...HORIZONTAL_FACINGS]
      : half === 'top'
        ? ['up', ...HORIZONTAL_FACINGS]
        : [...ALL_FACINGS];
    return {
      kind: 'stairs',
      block,
      anchor,
      footprint: [{ pos: anchor, expectedStates: [block], expectedProps, allowedStateIds }],
      supportFaces,
      clickHeight: half === 'top' ? 0.75 : 0.25,
      yawHint: facing ? YAW_FOR_DIR[facing] : null,
      pitchHint: null,
      isMultiCell: false,
      expectedItem: resolveExpectedItem(terrain, block),
      isFullBlock: false,
      collisionBoxes: shapesForSpec(terrain, block, allowedStateIds),
      allowSupport: makeAllowSupport(supportFaces),
    };
  }

  // 5. Glass Pane / Fence / Iron Bars
  if (block.endsWith('_pane') || block.endsWith('_fence') || block === 'iron_bars') {
    const { expectedProps, allowedStateIds } = validatePropsAgainstDefs(def, props);
    const kind = block.endsWith('_pane') ? 'pane' : block.endsWith('_fence') ? 'fence' : 'iron_bars';
    const supportFaces = [...ALL_FACINGS];
    return {
      kind,
      block,
      anchor,
      footprint: [{ pos: anchor, expectedStates: [block], expectedProps, allowedStateIds }],
      supportFaces,
      clickHeight: 0.5,
      yawHint: null,
      pitchHint: null,
      isMultiCell: false,
      expectedItem: resolveExpectedItem(terrain, block),
      isFullBlock: false,
      collisionBoxes: shapesForSpec(terrain, block, allowedStateIds),
      allowSupport: makeAllowSupport(supportFaces),
    };
  }

  // 6. Chest & Trapped Chest (auto-merge unless props.type === 'single' explicitly requested)
  if (block === 'chest' || block === 'trapped_chest') {
    let effectiveProps: Record<string, unknown> = props;
    if (props.type !== 'single' && !props.facing) {
      for (const [dx, dz, axis] of [[1, 0, 'x'], [-1, 0, 'x'], [0, 1, 'z'], [0, -1, 'z']] as const) {
        const nb = terrain.at(offset(anchor, dx, 0, dz));
        const nbFacing = typeof nb?.properties?.facing === 'string' ? nb.properties.facing : null;
        const nbType = nb?.properties?.type;
        if (nb?.loaded && nb.name === block && (!nbType || nbType === 'single') && nbFacing) {
          const perp = axis === 'x'
            ? (nbFacing === 'north' || nbFacing === 'south')
            : (nbFacing === 'east' || nbFacing === 'west');
          if (perp) {
            effectiveProps = { ...props, facing: nbFacing };
            break;
          }
        }
      }
    }
    const { expectedProps, allowedStateIds } = validatePropsAgainstDefs(def, effectiveProps);
    const facing = stringProp(expectedProps, 'facing');
    const supportFaces = [...ALL_FACINGS];
    return {
      kind: 'chest',
      block,
      anchor,
      footprint: [{ pos: anchor, expectedStates: [block], expectedProps, allowedStateIds }],
      supportFaces,
      clickHeight: 0.5,
      yawHint: facing ? YAW_FOR_DIR[OPPOSITE_DIR[facing]] : null,
      pitchHint: null,
      isMultiCell: false,
      ...(expectedProps.type === 'single' && { requireSneakIfAdjacentChest: true }),
      expectedItem: block,
      isFullBlock: false,
      collisionBoxes: shapesForSpec(terrain, block, allowedStateIds),
      allowSupport: makeAllowSupport(supportFaces),
    };
  }

  // 7. Trapdoor (*_trapdoor)
  if (block.endsWith('_trapdoor')) {
    const { expectedProps, allowedStateIds } = validatePropsAgainstDefs(def, props);
    const facing = stringProp(expectedProps, 'facing');
    const half = stringProp(expectedProps, 'half');
    const verticalFaces = half === 'bottom' ? ['down'] : half === 'top' ? ['up'] : ['down', 'up'];
    const sideFaces = facing ? [OPPOSITE_DIR[facing]] : [...HORIZONTAL_FACINGS];
    const supportFaces = [...verticalFaces, ...sideFaces];
    return {
      kind: 'trapdoor',
      block,
      anchor,
      footprint: [{ pos: anchor, expectedStates: [block], expectedProps, allowedStateIds }],
      supportFaces,
      clickHeight: half === 'top' ? 0.75 : 0.25,
      yawHint: facing ? YAW_FOR_DIR[OPPOSITE_DIR[facing]] : null,
      pitchHint: null,
      isMultiCell: false,
      expectedItem: resolveExpectedItem(terrain, block),
      isFullBlock: false,
      collisionBoxes: shapesForSpec(terrain, block, allowedStateIds),
      allowSupport: makeAllowSupport(supportFaces),
    };
  }

  // 8. Two-cell Door (*_door, anchored at lower cell)
  if (block.endsWith('_door')) {
    const { expectedProps } = validatePropsAgainstDefs(def, props);
    if (expectedProps.half !== undefined && expectedProps.half !== 'lower') {
      badArg('Door placement must be anchored at the lower cell (props.half cannot be "upper").');
    }
    const baseProps: Record<string, BlockPropertyValue> = { ...expectedProps };
    delete baseProps.half;
    const baseFacing = stringProp(baseProps, 'facing');
    const lowerProps: Record<string, BlockPropertyValue> = { ...baseProps, half: 'lower' };
    const upperProps: Record<string, BlockPropertyValue> = { ...baseProps, half: 'upper' };
    const upperPos: IntVec3 = offset(anchor, 0, 1, 0);
    const lowerIds = stateIdsMatching(terrain, [block], lowerProps);
    const upperIds = stateIdsMatching(terrain, [block], upperProps);
    const supportFaces = ['down'];
    return {
      kind: 'door',
      block,
      anchor,
      footprint: [
        { pos: anchor, expectedStates: [block], expectedProps: lowerProps, allowedStateIds: lowerIds },
        { pos: upperPos, expectedStates: [block], expectedProps: upperProps, allowedStateIds: upperIds },
      ],
      supportFaces,
      clickHeight: 0.5,
      yawHint: baseFacing ? YAW_FOR_DIR[baseFacing] : null,
      pitchHint: null,
      isMultiCell: true,
      expectedItem: resolveExpectedItem(terrain, block),
      isFullBlock: false,
      collisionBoxes: shapesForSpec(terrain, block, lowerIds),
      allowSupport: makeAllowSupport(supportFaces, [upperPos]),
    };
  }

  // 9. Two-cell Bed (*_bed, anchored at foot cell)
  if (block.endsWith('_bed')) {
    const { expectedProps } = validatePropsAgainstDefs(def, props);
    if (expectedProps.part !== undefined && expectedProps.part !== 'foot') {
      badArg('Bed placement must be anchored at the foot cell (props.part cannot be "head").');
    }
    let facing = stringProp(expectedProps, 'facing');
    if (!facing) {
      facing = HORIZONTAL_FACINGS.find((dirName) => {
        const d = DIR_VEC[dirName];
        const hp = offset(anchor, d.x, 0, d.z);
        const hb = terrain?.at?.(hp);
        return Boolean(hb && hb.loaded && (hb.isAir || hb.isReplaceable) && !hb.isHazard && !hb.isWater);
      }) ?? 'north';
    }
    const dir = DIR_VEC[facing];
    const headPos: IntVec3 = offset(anchor, dir.x, 0, dir.z);
    const footProps: Record<string, BlockPropertyValue> = { ...expectedProps, facing, part: 'foot' };
    const headProps: Record<string, BlockPropertyValue> = { ...expectedProps, facing, part: 'head' };
    const footIds = stateIdsMatching(terrain, [block], footProps);
    const headIds = stateIdsMatching(terrain, [block], headProps);
    const supportFaces = ['down', 'north', 'south', 'east', 'west'].filter((f) => f !== facing);
    return {
      kind: 'bed',
      block,
      anchor,
      footprint: [
        { pos: anchor, expectedStates: [block], expectedProps: footProps, allowedStateIds: footIds },
        { pos: headPos, expectedStates: [block], expectedProps: headProps, allowedStateIds: headIds },
      ],
      supportFaces,
      clickHeight: 0.5,
      yawHint: YAW_FOR_DIR[facing],
      pitchHint: null,
      isMultiCell: true,
      expectedItem: resolveExpectedItem(terrain, block),
      isFullBlock: false,
      collisionBoxes: shapesForSpec(terrain, block, footIds),
      allowSupport: makeAllowSupport(supportFaces, [headPos]),
    };
  }

  // 10. Two-tall Plants (anchored at lower cell)
  if (TWO_TALL_PLANTS.has(block)) {
    const { expectedProps } = validatePropsAgainstDefs(def, props);
    if (expectedProps.half !== undefined && expectedProps.half !== 'lower') {
      badArg(`Two-tall plant "${block}" must be anchored at lower cell.`);
    }
    const baseProps: Record<string, BlockPropertyValue> = { ...expectedProps };
    delete baseProps.half;
    const baseFacing = stringProp(baseProps, 'facing');
    const lowerProps: Record<string, BlockPropertyValue> = { ...baseProps, half: 'lower' };
    const upperProps: Record<string, BlockPropertyValue> = { ...baseProps, half: 'upper' };
    const upperPos: IntVec3 = offset(anchor, 0, 1, 0);
    const lowerIds = stateIdsMatching(terrain, [block], lowerProps);
    const upperIds = stateIdsMatching(terrain, [block], upperProps);
    const supportFaces = ['down'];
    return {
      kind: 'two_tall_plant',
      block,
      anchor,
      footprint: [
        { pos: anchor, expectedStates: [block], expectedProps: lowerProps, allowedStateIds: lowerIds },
        { pos: upperPos, expectedStates: [block], expectedProps: upperProps, allowedStateIds: upperIds },
      ],
      supportFaces,
      clickHeight: 0.5,
      yawHint: baseFacing ? YAW_FOR_DIR[baseFacing] : null,
      pitchHint: null,
      isMultiCell: true,
      expectedItem: resolveExpectedItem(terrain, block),
      isFullBlock: false,
      collisionBoxes: shapesForSpec(terrain, block, lowerIds),
      allowSupport: makeAllowSupport(supportFaces, [upperPos]),
    };
  }

  // 11. All remaining MC 1.20.1 blocks compiled data-driven from def.states
  const { expectedProps, allowedStateIds } = validatePropsAgainstDefs(def, props);
  const facing = stringProp(expectedProps, 'facing');
  const isFullBlock = Boolean(desc.isFullBlock);
  let kind = isFullBlock ? 'full' : 'non_full';
  let supportFaces: string[] = [...ALL_FACINGS];
  let yawHint: number | null = null;
  let pitchHint: number | null = null;
  let allowSupport: ((target: Vec3Like, support: Vec3Like) => boolean) | null = null;

  if (block === 'hopper') {
    kind = 'hopper';
    supportFaces = facing === 'down'
      ? ['down', 'up']
      : facing
        ? [facing]
        : [...ALL_FACINGS];
  } else if (block === 'scaffolding') {
    kind = 'scaffolding';
    supportFaces = ['down', ...HORIZONTAL_FACINGS];
    allowSupport = (target, support) => {
      const d = supportDirection(target, support);
      if (d === 'down') return true;
      if (d && (HORIZONTAL_FACINGS as readonly string[]).includes(d)) return terrain.at(support).name === 'scaffolding';
      return false;
    };
  } else if (block === 'bell') {
    kind = 'bell';
    if (expectedProps.attachment === 'floor') supportFaces = ['down'];
    else if (expectedProps.attachment === 'ceiling') supportFaces = ['up'];
    else if (expectedProps.attachment === 'single_wall' || expectedProps.attachment === 'double_wall') {
      supportFaces = facing ? [OPPOSITE_DIR[facing]] : [...HORIZONTAL_FACINGS];
    } else if (facing) {
      supportFaces = ['down', 'up', OPPOSITE_DIR[facing]];
    }
    yawHint = facing ? YAW_FOR_DIR[facing] : null;
  } else if (stateNames.has('face')) {
    kind = 'attachable';
    if (expectedProps.face === 'floor') supportFaces = ['down'];
    else if (expectedProps.face === 'ceiling') supportFaces = ['up'];
    else if (expectedProps.face === 'wall') {
      supportFaces = facing ? [OPPOSITE_DIR[facing]] : [...HORIZONTAL_FACINGS];
    } else if (facing) {
      supportFaces = ['down', 'up', OPPOSITE_DIR[facing]];
    }
    yawHint = facing ? YAW_FOR_DIR[facing] : null;
  } else if (block === 'lantern' || block === 'soul_lantern') {
    kind = 'lantern';
    supportFaces = expectedProps.hanging === true ? ['up'] : expectedProps.hanging === false ? ['down'] : ['down', 'up'];
  } else if (block === 'pointed_dripstone') {
    kind = 'pointed_dripstone';
    supportFaces = expectedProps.vertical_direction === 'down' ? ['up']
      : expectedProps.vertical_direction === 'up' ? ['down'] : ['up', 'down'];
  } else if (CEILING_PLANTS.has(block)) {
    kind = 'ceiling_plant';
    supportFaces = ['up'];
  } else if (SUPPORT_NORMAL_ALIGNED.has(block) || block.endsWith('_shulker_box')) {
    kind = block.endsWith('shulker_box') ? 'shulker_box' : 'support_aligned';
    const allowedFacings = facingState?.values ? facingState.values.map(String) : ALL_FACINGS;
    supportFaces = facing ? [OPPOSITE_DIR[facing]] : allowedFacings.map((f) => OPPOSITE_DIR[f]);
  } else if (LOOK_OPPOSITE_6WAY.has(block)) {
    kind = block === 'barrel' ? 'barrel' : 'directional_6way';
    yawHint = facing && YAW_FOR_DIR[OPPOSITE_DIR[facing]] !== undefined
      ? YAW_FOR_DIR[OPPOSITE_DIR[facing]] : null;
    pitchHint = facing === 'up' ? -Math.PI / 2
      : facing === 'down' ? Math.PI / 2
      : facing ? 0 : null;
  } else if (LOOK_SAME_6WAY.has(block)) {
    kind = 'directional_6way';
    yawHint = facing && YAW_FOR_DIR[facing] !== undefined
      ? YAW_FOR_DIR[facing] : null;
    pitchHint = facing === 'up' ? Math.PI / 2
      : facing === 'down' ? -Math.PI / 2
      : facing ? 0 : null;
  } else if (LOOK_OPPOSITE_4WAY.has(block) || block.endsWith('_glazed_terracotta')) {
    kind = 'directional_4way';
    if (block === 'repeater' || block === 'comparator') supportFaces = ['down'];
    yawHint = facing ? YAW_FOR_DIR[OPPOSITE_DIR[facing]] : null;
  } else if (LOOK_SAME_4WAY.has(block) || block.endsWith('_fence_gate')) {
    kind = 'directional_4way';
    if (block === 'pink_petals') supportFaces = ['down'];
    yawHint = facing ? YAW_FOR_DIR[facing] : null;
  } else if (ANVIL_90_CW.has(block)) {
    kind = 'anvil';
    yawHint = facing ? YAW_FOR_DIR[LEFT_OF[facing]] : null;
  } else if (stateNames.has('axis')) {
    kind = 'pillar';
    supportFaces = expectedProps.axis === 'x' ? ['west', 'east']
      : expectedProps.axis === 'y' ? ['down', 'up']
      : expectedProps.axis === 'z' ? ['north', 'south']
      : [...ALL_FACINGS];
  } else if (block.endsWith('_sapling') || block === 'mangrove_propagule' || block === 'azalea' || block === 'flowering_azalea') {
    kind = 'crop';
    supportFaces = ['down'];
    const SAPLING_SOIL = new Set(['grass_block', 'dirt', 'coarse_dirt', 'rooted_dirt', 'podzol', 'mycelium', 'moss_block', 'mud', 'muddy_mangrove_roots', 'farmland']);
    if (block === 'mangrove_propagule') SAPLING_SOIL.add('clay');
    allowSupport = (target, support) => {
      const supName = terrain.at(support)?.name;
      return supportDirection(target, support) === 'down' && Boolean(supName && SAPLING_SOIL.has(supName));
    };
  } else if (block === 'crimson_fungus' || block === 'warped_fungus') {
    kind = 'crop';
    supportFaces = ['down'];
    const FUNGUS_SOIL = new Set(['crimson_nylium', 'warped_nylium', 'mycelium', 'soul_soil', 'grass_block', 'dirt', 'coarse_dirt', 'rooted_dirt', 'podzol', 'moss_block', 'mud']);
    allowSupport = (target, support) => {
      const supName = terrain.at(support)?.name;
      return supportDirection(target, support) === 'down' && Boolean(supName && FUNGUS_SOIL.has(supName));
    };
  } else if (isFloorOnlyBlock(block)) {
    kind = 'floor';
    supportFaces = ['down'];
  } else if (facingState) {
    kind = 'directional';
    yawHint = facing && YAW_FOR_DIR[OPPOSITE_DIR[facing]] !== undefined
      ? YAW_FOR_DIR[OPPOSITE_DIR[facing]] : null;
  }

  return {
    kind,
    block,
    anchor,
    footprint: [{ pos: anchor, expectedStates: [block], expectedProps, allowedStateIds }],
    supportFaces,
    clickHeight: 0.5,
    yawHint,
    pitchHint,
    isMultiCell: false,
    expectedItem: resolveExpectedItem(terrain, block),
    isFullBlock,
    collisionBoxes: shapesForSpec(terrain, block, allowedStateIds),
    allowSupport: allowSupport ?? makeAllowSupport(supportFaces),
  };
}

const STRIPPABLE_WOOD_BLOCKS = new Set([
  'oak_log', 'spruce_log', 'birch_log', 'jungle_log',
  'acacia_log', 'dark_oak_log', 'mangrove_log', 'cherry_log',
  'oak_wood', 'spruce_wood', 'birch_wood', 'jungle_wood',
  'acacia_wood', 'dark_oak_wood', 'mangrove_wood', 'cherry_wood',
  'crimson_stem', 'warped_stem',
  'crimson_hyphae', 'warped_hyphae',
  'bamboo_block',
]);

const HOE_TRANSFORM_TARGETS: Readonly<Record<string, { expectedBlock: string; requiresEmptyAbove: boolean }>> = Object.freeze({
  dirt: { expectedBlock: 'farmland', requiresEmptyAbove: true },
  grass_block: { expectedBlock: 'farmland', requiresEmptyAbove: true },
  dirt_path: { expectedBlock: 'farmland', requiresEmptyAbove: true },
  coarse_dirt: { expectedBlock: 'dirt', requiresEmptyAbove: false },
  rooted_dirt: { expectedBlock: 'dirt', requiresEmptyAbove: false },
});

const SHOVEL_PATH_TARGETS = new Set([
  'grass_block', 'dirt', 'coarse_dirt', 'mycelium', 'podzol', 'rooted_dirt',
]);

/**
 * Returns true if the held item name is a vanilla right-click block-transform tool.
 */
export function isTransformToolItem(itemName: unknown): itemName is string {
  return typeof itemName === 'string' && /_(axe|shovel|hoe)$/.test(itemName);
}

/**
 * Resolves the vanilla 1.20.1 in-place block transformation spec for right-clicking
 * `targetBlockName` with `heldName`. When `wantBlock` is provided, returns `null`
 * unless the expected post-transform block matches `wantBlock`.
 */
export function resolveToolTransformSpec(
  heldName: unknown,
  targetBlockName: unknown,
  wantBlock: string | null = null,
): ToolTransformSpec | null {
  if (!isTransformToolItem(heldName) || typeof targetBlockName !== 'string' || !targetBlockName) {
    return null;
  }
  let base: { expectedBlock: string; requiresEmptyAbove: boolean; expectedProps?: Record<string, BlockPropertyValue> } | null = null;
  if (heldName.endsWith('_hoe')) {
    base = HOE_TRANSFORM_TARGETS[targetBlockName] ?? null;
  } else if (heldName.endsWith('_shovel')) {
    if (SHOVEL_PATH_TARGETS.has(targetBlockName)) {
      base = { expectedBlock: 'dirt_path', requiresEmptyAbove: true };
    } else if (targetBlockName === 'campfire' || targetBlockName === 'soul_campfire') {
      base = { expectedBlock: targetBlockName, expectedProps: { lit: false }, requiresEmptyAbove: false };
    }
  } else if (heldName.endsWith('_axe')) {
    if (STRIPPABLE_WOOD_BLOCKS.has(targetBlockName)) {
      base = { expectedBlock: `stripped_${targetBlockName}`, requiresEmptyAbove: false };
    } else if (targetBlockName.includes('copper')) {
      if (targetBlockName.startsWith('waxed_')) {
        base = { expectedBlock: targetBlockName.slice('waxed_'.length), requiresEmptyAbove: false };
      } else if (targetBlockName.startsWith('oxidized_')) {
        base = { expectedBlock: `weathered_${targetBlockName.slice('oxidized_'.length)}`, requiresEmptyAbove: false };
      } else if (targetBlockName.startsWith('weathered_')) {
        base = { expectedBlock: `exposed_${targetBlockName.slice('weathered_'.length)}`, requiresEmptyAbove: false };
      } else if (targetBlockName.startsWith('exposed_')) {
        base = { expectedBlock: targetBlockName.slice('exposed_'.length), requiresEmptyAbove: false };
      }
    }
  }
  if (!base) return null;
  if (wantBlock != null && base.expectedBlock !== wantBlock) return null;
  return {
    tool: heldName,
    targetBlock: targetBlockName,
    expectedBlock: base.expectedBlock,
    requiresEmptyAbove: base.requiresEmptyAbove === true,
    ...(base.expectedProps && { expectedProps: { ...base.expectedProps } }),
  };
}
