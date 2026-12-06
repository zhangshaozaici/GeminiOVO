import { EFFECT_CERTAINTY as FX, isWaterloggedState, normalizeBlockName } from '../../contracts/index.js';
import { cell, distance, offset } from './terrain.js';

export interface WaterVec3Like {
  x: number;
  y: number;
  z: number;
}

export interface WaterBlockLike {
  name?: string;
  loaded?: boolean;
  fenced?: boolean;
  isWaterVolume?: boolean;
  isLava?: boolean;
  shapes?: readonly unknown[];
  properties?: Record<string, unknown> | null;
}

export interface WaterTerrainLike {
  at?: (pos: WaterVec3Like) => WaterBlockLike | null | undefined;
}

export interface WaterEntityLike {
  id?: number;
  name?: string;
  type?: string;
  pos?: WaterVec3Like | null;
}

export interface BoatCrossingMcLike {
  observe: (args: { what: string }) => Promise<{
    pos: WaterVec3Like;
    inventory?: Record<string, number>;
    inVehicle?: boolean;
    vehicle?: unknown;
  }>;
  find: (args: { kind: string; radius: number; limit: number }) => Promise<WaterEntityLike[] | null | undefined>;
  equip: (args: { item: string; destination: string }) => Promise<{
    status?: string;
    equipped?: boolean;
    effects?: string;
    dispatch?: string;
    reason?: string;
  } | null | undefined>;
  use: (args: Record<string, unknown>) => Promise<{
    status?: string;
    effects?: string;
    dispatch?: string;
    reason?: string;
  } | null | undefined>;
  look: (args: { yaw: number; pitch: number; instant: boolean }) => Promise<unknown>;
  control: (args: { action: string; active: boolean; durationMs: number }) => Promise<unknown>;
  attack: (args: { entityId: number | undefined; maxHits: number; radius: number; mode: string }) => Promise<{
    effects?: string;
  } | null | undefined>;
  wait: (args: { durationMs: number; until: string }) => Promise<unknown>;
}

export interface BoatCrossingOptions {
  to?: WaterVec3Like | null;
  launchPos?: WaterVec3Like | null;
  range?: number;
  recoverBoat?: boolean;
  maxRowSteps?: number;
  stepMs?: number;
}

export interface StagedSwimOptions {
  breathInterval?: number;
  airSupply?: number;
  surfaceY?: number | null;
}

export interface BreathStopInfo {
  pos: WaterVec3Like;
  source: string;
  requiresSneak: boolean;
  distance: number;
}

export interface SwimStageInfo {
  phase: string;
  to: WaterVec3Like;
  sprint: boolean;
  sneak: boolean;
  breathSource: string | null;
}

export interface PlanBoatCrossingOptions {
  inventory?: Record<string, number>;
  nearbyEntities?: readonly WaterEntityLike[];
}

export const BOAT_ITEM_NAMES = Object.freeze([
  'oak_boat',
  'spruce_boat',
  'birch_boat',
  'jungle_boat',
  'acacia_boat',
  'dark_oak_boat',
  'mangrove_boat',
  'cherry_boat',
  'bamboo_raft',
  'oak_chest_boat',
  'spruce_chest_boat',
  'birch_chest_boat',
  'jungle_chest_boat',
  'acacia_chest_boat',
  'dark_oak_chest_boat',
  'mangrove_chest_boat',
  'cherry_chest_boat',
  'bamboo_chest_raft',
]);

const BOAT_ITEM_SET = new Set<string>(BOAT_ITEM_NAMES);

export function isBoatItem(name: unknown): boolean {
  if (typeof name !== 'string') return false;
  const bare = name.replace(/^minecraft:/, '');
  return BOAT_ITEM_SET.has(bare) || /_(chest_)?(boat|raft)$/.test(bare);
}

export function isBoatEntity(entity: unknown): entity is WaterEntityLike {
  if (!entity || typeof entity !== 'object') return false;
  const ent = entity as WaterEntityLike;
  const name = String(ent.name ?? ent.type ?? '').replace(/^minecraft:/, '').toLowerCase();
  return name === 'boat' || name === 'chest_boat' || name.endsWith('_boat') || name.endsWith('_raft');
}

export function findInventoryBoat(inventory: Record<string, number | undefined> = {}): string | null {
  if (!inventory || typeof inventory !== 'object') return null;
  for (const name of BOAT_ITEM_NAMES) {
    if ((inventory[name] ?? 0) > 0) return name;
  }
  for (const [name, count] of Object.entries(inventory)) {
    if (typeof count === 'number' && count > 0 && isBoatItem(name)) return name;
  }
  return null;
}

export function countInventoryBoats(inventory: Record<string, number | undefined> = {}): number {
  let total = 0;
  for (const [name, count] of Object.entries(inventory ?? {})) {
    if (typeof count === 'number' && Number.isFinite(count) && count > 0 && isBoatItem(name)) total += count;
  }
  return total;
}

/**
 * Recognizes vanilla MC 1.20.1 Java underwater breathable pocket blocks:
 * bubble columns (soul_sand upward or magma_block downward) and non-waterlogged doors/signs/sugar_cane.
 */
export function classifyUnderwaterBreathBlock(block: WaterBlockLike | null | undefined) {
  if (!block || block.loaded === false || block.fenced) return null;
  const name = normalizeBlockName(block.name);
  if (!name) return null;
  if (name === 'bubble_column') {
    const drag = block.properties?.drag === true || block.properties?.drag === 'true';
    return { kind: 'bubble_column', dragDown: drag, requiresSneak: drag };
  }
  if (isWaterloggedState(block)) return null;
  if (name.endsWith('_door') || name === 'iron_door') {
    return { kind: 'underwater_door', dragDown: false, requiresSneak: false };
  }
  if (name === 'sugar_cane') {
    return { kind: 'underwater_pocket', dragDown: false, requiresSneak: false };
  }
  return null;
}

export function isUnderwaterAirPocketBlock(block: WaterBlockLike | null | undefined): boolean {
  return classifyUnderwaterBreathBlock(block) !== null;
}

/**
 * Checks whether standing/hovering at `pos` touches a magma_block (requiring sneak to prevent burn damage).
 */
export function isMagmaColumnHazard(terrain: WaterTerrainLike | null | undefined, pos: WaterVec3Like | null | undefined): boolean {
  if (!terrain || !pos) return false;
  const p = cell(pos);
  const at = terrain.at?.(p);
  const below = terrain.at?.(offset(p, 0, -1, 0));
  const below2 = terrain.at?.(offset(p, 0, -2, 0));
  if (at?.name === 'magma_block' || below?.name === 'magma_block') return true;
  if (at?.name === 'bubble_column' && (at.properties?.drag === true || at.properties?.drag === 'true' || below?.name === 'magma_block' || below2?.name === 'magma_block')) {
    return true;
  }
  return false;
}

function findNearbyBreathStop(terrain: WaterTerrainLike, centerPos: WaterVec3Like, radius = 6): BreathStopInfo | null {
  const origin = cell(centerPos);
  let best: BreathStopInfo | null = null;
  let bestDist = Infinity;
  for (let dx = -radius; dx <= radius; dx++) {
    for (let dz = -radius; dz <= radius; dz++) {
      for (let dy = -2; dy <= 6; dy++) {
        const p = offset(origin, dx, dy, dz);
        const b = terrain.at?.(p);
        if (!b || !b.loaded || b.fenced) continue;
        const pocket = classifyUnderwaterBreathBlock(b);
        if (pocket) {
          const d = distance(origin, p);
          const magma = pocket.requiresSneak || isMagmaColumnHazard(terrain, p);
          if (d < bestDist) {
            bestDist = d;
            best = { pos: p, source: pocket.kind, requiresSneak: magma, distance: d };
          }
          continue;
        }
        if (b.isWaterVolume) {
          const above = terrain.at?.(offset(p, 0, 1, 0));
          if (above?.loaded && !above.fenced && !above.isWaterVolume && !above.isLava && !above.shapes?.length) {
            const d = distance(origin, p) + 0.5;
            if (d < bestDist) {
              bestDist = d;
              best = { pos: p, source: 'surface_breath', requiresSneak: false, distance: d };
            }
          }
        }
      }
    }
  }
  return best;
}

/**
 * Plans a staged long-distance swim / underwater journey:
 * surface sprint -> intermediate breath stops (doors / bubble columns / surface) -> magma sneak -> final dive.
 */
export function planUnderwaterStagedRoute(
  terrain: WaterTerrainLike | null | undefined,
  start: WaterVec3Like | null | undefined,
  goal: WaterVec3Like | null | undefined,
  {
    breathInterval = 14,
    airSupply = 300,
    surfaceY = null,
  }: StagedSwimOptions = {}
) {
  if (!start || !goal) {
    return { ok: false, mode: 'swim', reason: 'bad_target', stages: [] as SwimStageInfo[], breathStops: [] as BreathStopInfo[], requiresSneak: false, totalDistance: 0 };
  }
  const horiz = Math.hypot(goal.x - start.x, goal.z - start.z);
  const totalDistance = distance(start, goal);
  const safeInterval = Math.max(6, Math.min(20, Math.round(breathInterval * Math.max(0.4, Math.min(1, airSupply / 300)))));
  const stages: SwimStageInfo[] = [];
  const breathStops: BreathStopInfo[] = [];
  let requiresSneak = isMagmaColumnHazard(terrain, start) || isMagmaColumnHazard(terrain, goal);

  // Detect water surface elevation if terrain available
  let waterTopY = surfaceY;
  if (waterTopY == null && terrain?.at) {
    const sc = cell(start);
    for (let dy = 0; dy <= 16; dy++) {
      const b = terrain.at(offset(sc, 0, dy, 0));
      if (!b?.loaded) break;
      if (!b.isWaterVolume) {
        if (dy > 0) waterTopY = sc.y + dy - 1;
        break;
      }
    }
  }

  const startCell = cell(start);
  const goalCell = cell(goal);
  const goalSubmerged = Boolean(terrain?.at?.(offset(goalCell, 0, 1, 0))?.isWaterVolume);
  const startSubmerged = Boolean(terrain?.at?.(offset(startCell, 0, 1, 0))?.isWaterVolume);

  // Stage 1: Ascend to surface for fast sprint swimming when crossing > 10 blocks horizontally
  if (horiz > 10 && startSubmerged && waterTopY != null && waterTopY > startCell.y) {
    stages.push({
      phase: 'ascend_to_surface',
      to: { x: startCell.x, y: waterTopY, z: startCell.z },
      sprint: false,
      sneak: isMagmaColumnHazard(terrain, startCell),
      breathSource: 'surface_breath',
    });
  }

  // Stage 2: Intermediate waypoints & breath stops across the horizontal span
  const segments = Math.max(1, Math.ceil(horiz / safeInterval));
  const cruiseY = waterTopY != null && horiz > 10 ? waterTopY : Math.round((start.y + goal.y) / 2);
  for (let i = 1; i <= segments; i++) {
    const t = i / segments;
    const wx = Math.round(start.x + (goal.x - start.x) * t);
    const wz = Math.round(start.z + (goal.z - start.z) * t);
    const wy = i === segments ? goalCell.y : cruiseY;
    const wp = { x: wx, y: wy, z: wz };
    const magmaHere = isMagmaColumnHazard(terrain, wp);
    if (magmaHere) requiresSneak = true;

    if (i < segments) {
      const stop = terrain?.at ? findNearbyBreathStop(terrain, wp, 5) : null;
      if (stop) {
        if (stop.requiresSneak) requiresSneak = true;
        breathStops.push(stop);
        stages.push({
          phase: 'breath_stop',
          to: stop.pos,
          sprint: !stop.requiresSneak && stop.source === 'surface_breath',
          sneak: stop.requiresSneak,
          breathSource: stop.source,
        });
      } else {
        stages.push({
          phase: waterTopY != null ? 'surface_swim_sprint' : 'underwater_leg',
          to: wp,
          sprint: waterTopY != null && !magmaHere,
          sneak: magmaHere,
          breathSource: waterTopY != null ? 'surface_breath' : null,
        });
      }
    } else if (goalSubmerged && waterTopY != null && waterTopY > goalCell.y) {
      stages.push({
        phase: 'surface_swim_sprint',
        to: { x: goalCell.x, y: waterTopY, z: goalCell.z },
        sprint: !magmaHere,
        sneak: false,
        breathSource: 'surface_breath',
      });
      stages.push({
        phase: 'dive',
        to: goalCell,
        sprint: false,
        sneak: isMagmaColumnHazard(terrain, goalCell),
        breathSource: null,
      });
    } else {
      stages.push({
        phase: waterTopY != null ? 'surface_swim_sprint' : 'underwater_leg',
        to: goalCell,
        sprint: waterTopY != null && !magmaHere,
        sneak: magmaHere,
        breathSource: null,
      });
    }
  }

  return {
    ok: true,
    mode: 'swim',
    stages,
    breathStops,
    requiresSneak,
    totalDistance,
  };
}

/**
 * Evaluates whether a boat crossing is viable and locates launch/landing water cells.
 */
export function planBoatCrossing(
  terrain: WaterTerrainLike | null | undefined,
  start: WaterVec3Like | null | undefined,
  goal: WaterVec3Like | null | undefined,
  { inventory = {}, nearbyEntities = [] }: PlanBoatCrossingOptions = {}
) {
  if (!start || !goal) {
    return { recommended: false, reason: 'bad_target', hasBoatItem: false, boatItem: null as string | null, nearbyBoat: null as WaterEntityLike | null, waterSpan: 0 };
  }
  const boatItem = findInventoryBoat(inventory);
  const nearbyBoat = (Array.isArray(nearbyEntities) ? nearbyEntities : [])
    .filter((e): e is WaterEntityLike & { pos: WaterVec3Like } => isBoatEntity(e) && Boolean(e.pos))
    .sort((a, b) => distance(start, a.pos) - distance(start, b.pos))[0] ?? null;

  const horiz = Math.hypot(goal.x - start.x, goal.z - start.z);
  const samples = Math.max(2, Math.min(64, Math.ceil(horiz)));
  let waterCells = 0;
  let bubbleCells = 0;
  let firstWater: WaterVec3Like | null = null;
  let lastWater: WaterVec3Like | null = null;

  for (let i = 0; i <= samples; i++) {
    const t = i / samples;
    const samplePos = {
      x: Math.floor(start.x + (goal.x - start.x) * t),
      y: Math.floor(start.y),
      z: Math.floor(start.z + (goal.z - start.z) * t),
    };
    const b = terrain?.at?.(samplePos);
    const below = terrain?.at?.(offset(samplePos, 0, -1, 0));
    if (b?.name === 'bubble_column' || below?.name === 'bubble_column') {
      bubbleCells++;
    }
    const isWater = Boolean(b?.isWaterVolume || below?.isWaterVolume);
    if (isWater) {
      waterCells++;
      const wPos = b?.isWaterVolume ? samplePos : offset(samplePos, 0, -1, 0);
      if (!firstWater) firstWater = wPos;
      lastWater = wPos;
    }
  }

  const waterSpan = waterCells;
  const hasBoat = Boolean(boatItem || nearbyBoat);
  const recommended = hasBoat && waterSpan >= 4 && bubbleCells === 0;
  return {
    recommended,
    reason: !hasBoat ? 'missing_boat' : (bubbleCells > 0 ? 'bubble_column_hazard' : (waterSpan < 4 ? 'insufficient_water' : 'boat_viable')),
    hasBoatItem: Boolean(boatItem),
    boatItem,
    nearbyBoat,
    waterSpan,
    bubbleCells,
    launchPos: firstWater,
    landPos: lastWater ?? cell(goal),
  };
}

/**
 * Closed-loop boat crossing controller built purely over the 13 `mc.*` capabilities.
 * Verifies every critical transition (boat placement entity spawn, vehicle boarding,
 * rowing progress, shore dismount, and boat item recovery inventory gain).
 */
export async function executeBoatCrossing(
  mc: BoatCrossingMcLike,
  {
    to,
    launchPos = null,
    range = 3,
    recoverBoat = true,
    maxRowSteps = 40,
    stepMs = 450,
  }: BoatCrossingOptions = {}
) {
  if (!to || !Number.isFinite(to.x) || !Number.isFinite(to.z)) {
    return { status: 'blocked', dispatch: 'notSent', effects: FX.CONFIRMED, reason: 'bad_target', boatRecovered: false };
  }
  let snap = await mc.observe({ what: 'state' });
  let boatEntity: WaterEntityLike | null = null;
  let placedBoat = false;
  let mutated = false;
  const boatsBefore = countInventoryBoats(snap.inventory);

  // 1. Check for nearby existing boat entity first
  const nearby = (await mc.find({ kind: 'entities', radius: 10, limit: 16 })) ?? [];
  boatEntity = nearby.find((e) => isBoatEntity(e)) ?? null;

  // 2. Otherwise place boat from inventory on water surface and verify entity spawn
  if (!boatEntity) {
    const boatItem = findInventoryBoat(snap.inventory);
    if (!boatItem) {
      return { status: 'blocked', dispatch: 'notSent', effects: FX.CONFIRMED, reason: 'missing_boat', boatRecovered: false };
    }
    const eq = await mc.equip({ item: boatItem, destination: 'hand' });
    if (eq?.effects === FX.UNKNOWN) {
      return { status: 'unconfirmed', dispatch: 'sent', effects: FX.UNKNOWN, reason: eq.reason ?? 'equip_unconfirmed', boatRecovered: false };
    }
    if (eq?.status !== 'ok' || eq?.equipped === false) {
      return { status: 'blocked', dispatch: eq?.dispatch ?? 'notSent', effects: FX.CONFIRMED, reason: eq?.reason ?? 'equip_boat_failed', boatRecovered: false };
    }
    mutated = true;
    const placeCell = launchPos ?? {
      x: Math.floor(snap.pos.x + Math.sign(to.x - snap.pos.x)),
      y: Math.floor(snap.pos.y) - 1,
      z: Math.floor(snap.pos.z + Math.sign(to.z - snap.pos.z)),
    };
    const placed = await mc.use({
      via: 'block',
      held: boatItem,
      aim: { pos: placeCell, normal: { x: 0, y: 1, z: 0 } },
    });
    if (placed?.effects === FX.UNKNOWN) {
      return { status: 'unconfirmed', dispatch: 'sent', effects: FX.UNKNOWN, reason: placed.reason ?? 'boat_place_unconfirmed', boatRecovered: false };
    }
    if (placed?.status !== 'ok' && placed?.status !== 'partial') {
      return { status: 'blocked', dispatch: placed?.dispatch ?? 'sent', effects: FX.PARTIAL, reason: placed?.reason ?? 'boat_place_failed', boatRecovered: false };
    }
    placedBoat = true;
    const afterPlaceEntities = (await mc.find({ kind: 'entities', radius: 8, limit: 16 })) ?? [];
    boatEntity = afterPlaceEntities.find((e) => isBoatEntity(e)) ?? null;
    if (!boatEntity) {
      return { status: 'unconfirmed', dispatch: 'sent', effects: FX.UNKNOWN, reason: 'boat_entity_not_confirmed', boatRecovered: false };
    }
  }

  // 3. Board boat and verify vehicle state
  const boardRes = await mc.use({ via: 'entity', aim: { entityId: boatEntity.id } });
  mutated = true;
  if (boardRes?.effects === FX.UNKNOWN) {
    return { status: 'unconfirmed', dispatch: 'sent', effects: FX.UNKNOWN, reason: 'boat_board_unconfirmed', boatRecovered: false };
  }
  snap = await mc.observe({ what: 'state' });
  if (!snap.inVehicle && !snap.vehicle) {
    return { status: 'blocked', dispatch: 'sent', effects: FX.PARTIAL, reason: 'boat_board_not_confirmed', boatRecovered: false };
  }

  // 4. Row toward target shore
  let reached = false;
  let stagnantSteps = 0;
  let prevDist = Math.hypot(to.x - snap.pos.x, to.z - snap.pos.z);
  for (let step = 0; step < maxRowSteps; step++) {
    if (prevDist <= range) { reached = true; break; }
    const dx = to.x - snap.pos.x;
    const dz = to.z - snap.pos.z;
    const yaw = Math.atan2(-dx, -dz);
    await mc.look({ yaw, pitch: 0, instant: true });
    await mc.control({ action: 'forward', active: true, durationMs: stepMs });
    snap = await mc.observe({ what: 'state' });
    if (!snap.inVehicle && !snap.vehicle) break;
    const curDist = Math.hypot(to.x - snap.pos.x, to.z - snap.pos.z);
    if (curDist <= range) { reached = true; break; }
    if (prevDist - curDist < 0.15) {
      if (++stagnantSteps >= 4) break;
    } else {
      stagnantSteps = 0;
    }
    prevDist = curDist;
  }

  // 5. Dismount on shore and verify dismount
  if (snap.inVehicle || snap.vehicle) {
    await mc.control({ action: 'dismount', active: true, durationMs: 100 });
    snap = await mc.observe({ what: 'state' });
  }
  if (snap.inVehicle || snap.vehicle) {
    return { status: 'unconfirmed', dispatch: 'sent', effects: FX.UNKNOWN, reason: 'boat_dismount_unconfirmed', reached, boatRecovered: false, pos: snap.pos };
  }

  // 6. Recover boat and confirm inventory gain
  let boatRecovered = false;
  if (recoverBoat && boatEntity) {
    const beforeRecover = countInventoryBoats(snap.inventory);
    const atk = await mc.attack({ entityId: boatEntity.id, maxHits: 3, radius: 6, mode: 'melee' });
    if (atk?.effects !== FX.UNKNOWN) {
      await mc.wait({ durationMs: 400, until: 'inventory' }).catch(() => {});
      snap = await mc.observe({ what: 'state' });
      const afterRecover = countInventoryBoats(snap.inventory);
      boatRecovered = afterRecover > beforeRecover || (placedBoat && afterRecover >= boatsBefore);
    }
  }

  return {
    status: reached ? 'ok' : 'partial',
    reached,
    pos: snap.pos,
    distance: Math.hypot(to.x - snap.pos.x, to.z - snap.pos.z),
    boatRecovered,
    effects: reached ? FX.CONFIRMED : (mutated ? FX.PARTIAL : FX.CONFIRMED),
    ...(!reached && { reason: 'boat_crossing_incomplete' }),
  };
}
