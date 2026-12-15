import { floorPoint3 } from './interleave-eligibility.js';
import {
  asNumber,
  asRecord,
  asString,
  type DaemonBodyPortLike,
  type JobQueueEntry,
  type PlanRecord,
  type Point3,
  type UnknownRecord,
} from './types.js';

export const DEFAULT_HARVEST_WORK_MS = 4_000;
const OPPORTUNITY_SCAN_RADIUS = 16;
const OPPORTUNITY_CLUSTER_RADIUS = 4;

interface CropSpec {
  block: string;
  matureAge: number;
  labelZh: string;
  promptZh: string;
}

const HARVESTABLE_CROPS: readonly CropSpec[] = Object.freeze([
  { block: 'wheat', matureAge: 7, labelZh: '麦子', promptZh: '路过一片成熟麦田，要顺便收一下吗？' },
  { block: 'carrots', matureAge: 7, labelZh: '胡萝卜', promptZh: '路过一片成熟胡萝卜地，要顺便收一下吗？' },
  { block: 'potatoes', matureAge: 7, labelZh: '土豆', promptZh: '路过一片成熟土豆地，要顺便收一下吗？' },
  { block: 'beetroots', matureAge: 3, labelZh: '甜菜', promptZh: '路过一片成熟甜菜地，要顺便收一下吗？' },
]);

const CROP_BY_BLOCK = new Map<string, CropSpec>(HARVESTABLE_CROPS.map((c) => [c.block, c]));
const HARVESTABLE_NAMES = HARVESTABLE_CROPS.map((c) => c.block);

export interface DetectedCropOpportunity {
  opportunityKey: string;
  crop: string;
  labelZh: string;
  promptZh: string;
  dimension: string;
  area: { min: Point3; max: Point3 };
  cropPositions: Point3[];
  centerPos: Point3;
  matureCount: number;
  estimatedWorkMs: number;
  invocation: UnknownRecord;
}

export interface EnrouteOpportunityPayload {
  journeyId: string;
  opportunityKey: string;
  crop: string;
  dimension: string;
  area: { min: Point3; max: Point3 };
  cropPositions: Point3[];
  targetPos: Point3;
  destinationPos: Point3;
  estimatedWorkMs: number;
  stopGeneration: number;
  invocation: UnknownRecord;
}

function stripNs(name: unknown): string {
  return typeof name === 'string' ? name.trim().replace(/^minecraft:/, '') : '';
}

export function dist3(a: Point3, b: Point3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function areaCenter(area: { min: Point3; max: Point3 }): Point3 {
  return {
    x: Math.floor((area.min.x + area.max.x) / 2),
    y: area.min.y,
    z: Math.floor((area.min.z + area.max.z) / 2),
  };
}

function boxesOverlapOrNear(a: { min: Point3; max: Point3 }, b: { min: Point3; max: Point3 }, margin = 4): boolean {
  return (
    a.min.x - margin <= b.max.x &&
    a.max.x + margin >= b.min.x &&
    a.min.y - margin <= b.max.y &&
    a.max.y + margin >= b.min.y &&
    a.min.z - margin <= b.max.z &&
    a.max.z + margin >= b.min.z
  );
}

function readLiveCells(
  body: DaemonBodyPortLike,
  positions: Point3[],
): Array<{ state?: string; block?: string | null; properties?: UnknownRecord } | null> {
  if (positions.length === 0) return [];
  if (typeof body.observeBlocks === 'function') {
    try {
      const obs = body.observeBlocks({ positions, includeProps: true });
      if (Array.isArray(obs?.blocks) && obs.blocks.length === positions.length) {
        return obs.blocks;
      }
    } catch {
      /* fall back to worldSnapshot when observeBlocks throws */
    }
  }
  const world = body.worldSnapshot?.();
  return positions.map((p) => world?.readCell(p) ?? null);
}

function extractAuthorizedTendArea(inv: UnknownRecord | null | undefined): { crop: string; area: { min: Point3; max: Point3 } } | null {
  if (!inv || inv.mode !== 'playbook' || inv.playbook !== 'tend') return null;
  const params = asRecord(inv.params) ?? {};
  const action = asString(params.action ?? params.mode) ?? 'harvest';
  if (action !== 'harvest' && action !== 'maintain') return null;
  const crop = stripNs(params.crop ?? params.target) || 'wheat';
  const areaRec = asRecord(params.area);
  const aMin = floorPoint3(areaRec?.min);
  const aMax = floorPoint3(areaRec?.max);
  if (aMin && aMax) {
    return {
      crop,
      area: {
        min: { x: Math.min(aMin.x, aMax.x), y: Math.min(aMin.y, aMax.y), z: Math.min(aMin.z, aMax.z) },
        max: { x: Math.max(aMin.x, aMax.x), y: Math.max(aMin.y, aMax.y), z: Math.max(aMin.z, aMax.z) },
      },
    };
  }
  const origin = floorPoint3(params.origin ?? areaRec?.origin);
  const size = asRecord(params.size ?? areaRec?.size);
  if (origin && size) {
    const sx = Math.max(1, Math.floor(asNumber(size.x) ?? 1));
    const sz = Math.max(1, Math.floor(asNumber(size.z) ?? 1));
    return {
      crop,
      area: {
        min: origin,
        max: { x: origin.x + sx - 1, y: origin.y, z: origin.z + sz - 1 },
      },
    };
  }
  const single = floorPoint3(params.pos ?? params.origin ?? params.waterCenter);
  return single ? { crop, area: { min: single, max: single } } : null;
}

export function isOpportunityCoveredByAuthorizedTodos(
  opportunity: DetectedCropOpportunity,
  opts: { plan?: PlanRecord | null; travelIndex?: number; jobQueue?: readonly JobQueueEntry[] },
): boolean {
  if (opts.plan) {
    const settled = opts.plan.interleaveState?.settledSteps ?? {};
    const startIdx = typeof opts.travelIndex === 'number' ? opts.travelIndex + 1 : 0;
    for (let i = startIdx; i < opts.plan.steps.length; i++) {
      const s = opts.plan.steps[i];
      if (settled[s.id] || s.mode !== 'playbook') continue;
      const auth = extractAuthorizedTendArea({ mode: 'playbook', playbook: s.playbook, params: s.params ?? {} });
      if (auth && auth.crop === opportunity.crop && boxesOverlapOrNear(auth.area, opportunity.area, 4)) {
        return true;
      }
    }
  }
  if (opts.jobQueue) {
    for (const entry of opts.jobQueue) {
      if (entry.job.plan) continue;
      const auth = extractAuthorizedTendArea(entry.invocation);
      if (auth && auth.crop === opportunity.crop && boxesOverlapOrNear(auth.area, opportunity.area, 4)) {
        return true;
      }
    }
  }
  return false;
}

export function scanMatureCropOpportunity(
  body: DaemonBodyPortLike,
  botPos: Point3,
  dimension: string,
  radius = OPPORTUNITY_SCAN_RADIUS,
): DetectedCropOpportunity | null {
  const rawPositions: Array<{ crop: string; pos: Point3 }> = [];
  if (typeof body.findBlocks === 'function') {
    try {
      const found = body.findBlocks({ origin: botPos, names: HARVESTABLE_NAMES, radius, limit: 32 });
      if (Array.isArray(found)) {
        for (const item of found) {
          const rec = asRecord(item);
          const pos = floorPoint3(rec?.pos);
          const block = stripNs(rec?.block ?? rec?.name);
          if (pos && CROP_BY_BLOCK.has(block)) rawPositions.push({ crop: block, pos });
        }
      }
    } catch {
      /* ignore unavailable findBlocks on minimal fake body */
    }
  } else {
    const world = body.worldSnapshot?.();
    if (world) {
      const bx = Math.floor(botPos.x), by = Math.floor(botPos.y), bz = Math.floor(botPos.z);
      const r = Math.min(radius, 12);
      for (let dx = -r; dx <= r && rawPositions.length < 32; dx++) {
        for (let dz = -r; dz <= r && rawPositions.length < 32; dz++) {
          for (let dy = -2; dy <= 2 && rawPositions.length < 32; dy++) {
            const pos = { x: bx + dx, y: by + dy, z: bz + dz };
            const cell = world.readCell(pos);
            if (cell?.state !== 'known') continue;
            const block = stripNs(cell.block);
            if (CROP_BY_BLOCK.has(block)) rawPositions.push({ crop: block, pos });
          }
        }
      }
    }
  }
  if (rawPositions.length === 0) return null;

  const liveCells = readLiveCells(body, rawPositions.map((r) => r.pos));
  const matureByCrop = new Map<string, Point3[]>();
  const seenCell = new Set<string>();
  for (let i = 0; i < rawPositions.length; i++) {
    const cell = liveCells[i];
    if (cell?.state !== 'known') continue;
    const block = stripNs(cell.block);
    const spec = CROP_BY_BLOCK.get(block);
    if (!spec) continue;
    const age = Number(asRecord(cell.properties)?.age);
    if (!Number.isFinite(age) || age < spec.matureAge) continue;
    const pos = rawPositions[i].pos;
    const k = `${pos.x},${pos.y},${pos.z}`;
    if (seenCell.has(k)) continue;
    seenCell.add(k);
    let list = matureByCrop.get(block);
    if (!list) {
      list = [];
      matureByCrop.set(block, list);
    }
    list.push(pos);
  }
  if (matureByCrop.size === 0) return null;

  let bestCluster: { crop: string; cells: Point3[]; center: Point3; dist: number } | null = null;
  for (const [crop, points] of matureByCrop.entries()) {
    const visited = new Set<number>();
    for (let i = 0; i < points.length; i++) {
      if (visited.has(i)) continue;
      const cluster: Point3[] = [];
      const queue = [i];
      visited.add(i);
      while (queue.length > 0) {
        const curIdx = queue.shift()!;
        const p = points[curIdx];
        cluster.push(p);
        for (let j = 0; j < points.length; j++) {
          if (visited.has(j)) continue;
          const q = points[j];
          if (
            Math.abs(p.x - q.x) <= OPPORTUNITY_CLUSTER_RADIUS &&
            Math.abs(p.y - q.y) <= 2 &&
            Math.abs(p.z - q.z) <= OPPORTUNITY_CLUSTER_RADIUS
          ) {
            visited.add(j);
            queue.push(j);
          }
        }
      }
      let minX = Infinity, minY = Infinity, minZ = Infinity;
      let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      for (const p of cluster) {
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.z < minZ) minZ = p.z;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
        if (p.z > maxZ) maxZ = p.z;
      }
      const center = { x: Math.floor((minX + maxX) / 2), y: minY, z: Math.floor((minZ + maxZ) / 2) };
      const d = dist3(botPos, center);
      if (
        !bestCluster ||
        d < bestCluster.dist - 0.5 ||
        (Math.abs(d - bestCluster.dist) <= 0.5 && cluster.length > bestCluster.cells.length)
      ) {
        bestCluster = { crop, cells: cluster, center, dist: d };
      }
    }
  }
  if (!bestCluster) return null;

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const p of bestCluster.cells) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.z < minZ) minZ = p.z;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
    if (p.z > maxZ) maxZ = p.z;
  }
  const belowSample = readLiveCells(body, [{ x: minX, y: minY - 1, z: minZ }])[0];
  const useSoilLayer = belowSample?.state === 'known' && stripNs(belowSample.block) === 'farmland';
  const area = {
    min: { x: minX, y: useSoilLayer ? minY - 1 : minY, z: minZ },
    max: { x: maxX, y: useSoilLayer ? maxY - 1 : maxY, z: maxZ },
  };
  const spec = CROP_BY_BLOCK.get(bestCluster.crop)!;
  const centerPos = areaCenter(area);
  const dim = stripNs(dimension) || 'overworld';
  const opportunityKey = `${dim}:${bestCluster.crop}:${area.min.x},${area.min.y},${area.min.z}`;
  const estimatedWorkMs = Math.min(10_000, Math.max(DEFAULT_HARVEST_WORK_MS, bestCluster.cells.length * 700 + 1_500));
  const invocation: UnknownRecord = {
    mode: 'playbook',
    playbook: 'tend',
    params: { action: 'harvest', crop: bestCluster.crop, area, replant: true },
  };

  return {
    opportunityKey,
    crop: bestCluster.crop,
    labelZh: spec.labelZh,
    promptZh: spec.promptZh,
    dimension: dim,
    area,
    cropPositions: bestCluster.cells,
    centerPos,
    matureCount: bestCluster.cells.length,
    estimatedWorkMs,
    invocation,
  };
}

export function checkPolicyForCropPositions(
  body: DaemonBodyPortLike,
  opts: { worldProfile?: string | null; worldKey: string; dimension: string; positions: Point3[]; replant?: boolean },
): { allowed: true } | { allowed: false; reason: string; detail?: UnknownRecord } {
  const policy = body.blockPolicy;
  if (!policy || typeof policy.checkWrite !== 'function') {
    return { allowed: false, reason: 'unverifiable_permission' };
  }
  const worldProfile = opts.worldProfile ?? body.profile ?? 'local';
  for (const pos of opts.positions) {
    const digV = policy.checkWrite({
      action: 'dig', worldProfile, worldKey: opts.worldKey, dimension: opts.dimension, pos, isTargetEmpty: false,
    });
    if (!digV.allowed) {
      return {
        allowed: false,
        reason: digV.reasonCode ?? (digV.code === 'PROTECTED_REGION' ? 'protected_region' : 'permission_denied'),
        detail: { pos, action: 'dig', ...(digV.code ? { policy_code: digV.code } : {}) },
      };
    }
    if (opts.replant !== false) {
      const placeV = policy.checkWrite({
        action: 'place', worldProfile, worldKey: opts.worldKey, dimension: opts.dimension, pos, isTargetEmpty: true,
      });
      if (!placeV.allowed) {
        return {
          allowed: false,
          reason: placeV.reasonCode ?? (placeV.code === 'PROTECTED_REGION' ? 'protected_region' : 'permission_denied'),
          detail: { pos, action: 'place', ...(placeV.code ? { policy_code: placeV.code } : {}) },
        };
      }
    }
  }
  return { allowed: true };
}

export function parseOpportunityPayload(raw: unknown): EnrouteOpportunityPayload | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const journeyId = asString(rec.journeyId);
  const opportunityKey = asString(rec.opportunityKey);
  const crop = asString(rec.crop);
  const dimension = asString(rec.dimension) ?? 'overworld';
  const areaRec = asRecord(rec.area);
  const min = floorPoint3(areaRec?.min);
  const max = floorPoint3(areaRec?.max);
  const targetPos = floorPoint3(rec.targetPos);
  const destinationPos = floorPoint3(rec.destinationPos);
  const invocation = asRecord(rec.invocation);
  if (!journeyId || !opportunityKey || !crop || !min || !max || !targetPos || !destinationPos || !invocation) {
    return null;
  }
  const cropPositions: Point3[] = Array.isArray(rec.cropPositions)
    ? rec.cropPositions.map((p) => floorPoint3(p)).filter((p): p is Point3 => p !== null)
    : [{ x: targetPos.x, y: targetPos.y + 1, z: targetPos.z }];
  return {
    journeyId,
    opportunityKey,
    crop,
    dimension,
    area: { min, max },
    cropPositions,
    targetPos,
    destinationPos,
    estimatedWorkMs: asNumber(rec.estimatedWorkMs) ?? DEFAULT_HARVEST_WORK_MS,
    stopGeneration: asNumber(rec.stopGeneration) ?? 0,
    invocation,
  };
}
