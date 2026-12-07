import { isValidPoint, toCellKey } from '../../contracts/index.js';
import { raycastFirstHit } from '../../body/index.js';
import {
  asArray,
  asNumber,
  asRecord,
  isRecord,
  type Point3,
  type SnapshotLike,
  type UnknownRecord,
} from '../types.js';
const bareName = (name: unknown): string => (typeof name === 'string' ? name.replace(/^minecraft:/, '') : '');
const separation = (a: Point3, b: Point3): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

export interface TacticalBlockLike {
  block?: unknown;
  name?: unknown;
  samplePos?: unknown;
  pos?: unknown;
  state?: unknown;
  [key: string]: unknown;
}

export interface TacticalEntityLike {
  id?: unknown;
  uuid?: unknown;
  spawnKey?: unknown;
  name?: unknown;
  type?: unknown;
  category?: unknown;
  fusing?: unknown;
  state?: unknown;
  pos?: unknown;
  height?: unknown;
  [key: string]: unknown;
}

export interface TacticalThreatsLike {
  visibleFusingCreeper?: TacticalEntityLike | null;
  visibleBoss?: TacticalEntityLike | null;
}

export interface TacticalNarratorFrame {
  epoch?: unknown;
  dimension?: unknown;
  silent?: unknown;
  targets?: readonly TacticalBlockLike[] | null;
  threats?: TacticalThreatsLike | readonly unknown[] | null;
}

export interface ObservationBodyLike {
  snapshot?: () => SnapshotLike | null | undefined;
  dimension?: () => string | null | undefined;
}

export interface ResolvedObservationFrame {
  dimension: unknown;
  targets: TacticalBlockLike[];
  threats: { visibleFusingCreeper: TacticalEntityLike | undefined; visibleBoss?: TacticalEntityLike | undefined };
}

export const blockPos = (block: TacticalBlockLike): unknown => block.samplePos ?? block.pos;

export const rareBlockName = (block: TacticalBlockLike): string | null => {
  const name = bareName(block.block ?? block.name).replace(/^deepslate_(?=diamond_ore$)/, '');
  return name === 'diamond_ore' || name === 'ancient_debris' ? name : null;
};

const BOSS_NAMES = new Set(['ender_dragon', 'wither', 'warden', 'elder_guardian']);

export const isBossEntity = (entity: TacticalEntityLike): boolean =>
  BOSS_NAMES.has(bareName(entity.name)) && entity.type !== 'player' && entity.category !== 'player';

export const isFusingCreeper = (entity: TacticalEntityLike): boolean =>
  bareName(entity.name) === 'creeper' &&
  entity.fusing === true &&
  entity.type !== 'player' &&
  entity.category !== 'player';

export function tacticalSightings(frame: TacticalNarratorFrame | null | undefined): Map<string, { name: string; pos?: Point3 }> {
  const sightings = new Map<string, { name: string; pos?: Point3 }>();
  for (const block of frame?.targets ?? []) {
    if (block.state !== 'visible') continue;
    const name = rareBlockName(block);
    const pos = blockPos(block);
    if (!name || !isValidPoint(pos)) continue;
    // Group nearby ore samples into one vein rather than remarking on each exposed cell.
    const vein = toCellKey({ x: pos.x / 8, y: pos.y / 8, z: pos.z / 8 });
    sightings.set(`${name}:${vein}`, { name, pos: { x: Math.round(pos.x), y: Math.round(pos.y), z: Math.round(pos.z) } });
  }
  const threatsRec = asRecord(frame?.threats);
  const fuse = asRecord(threatsRec?.visibleFusingCreeper);
  const id = fuse?.spawnKey ?? fuse?.uuid ?? fuse?.id;
  if (id != null && fuse?.state === 'visible' && fuse.fusing === true) {
    const pos = isValidPoint(fuse.pos) ? { x: Math.round(fuse.pos.x), y: Math.round(fuse.pos.y), z: Math.round(fuse.pos.z) } : undefined;
    sightings.set(`creeper:${String(id)}`, { name: 'creeper', ...(pos ? { pos } : {}) });
  }
  const boss = asRecord(threatsRec?.visibleBoss);
  const bossId = boss?.spawnKey ?? boss?.uuid ?? boss?.id;
  const bossName = bareName(boss?.name);
  if (bossId != null && boss?.state === 'visible' && BOSS_NAMES.has(bossName)) {
    const pos = isValidPoint(boss.pos) ? { x: Math.round(boss.pos.x), y: Math.round(boss.pos.y), z: Math.round(boss.pos.z) } : undefined;
    sightings.set(`boss:${bossName}:${String(bossId)}`, { name: bossName, ...(pos ? { pos } : {}) });
  }
  return sightings;
}

export interface TacticalSightingFact {
  name: string;
  pos?: Point3;
  silent: unknown;
  significance: number;
  episode: string;
}

export function collectTacticalTransitionSightings(
  prevFrame: TacticalNarratorFrame | null | undefined,
  nextFrame: TacticalNarratorFrame | null | undefined,
): TacticalSightingFact[] {
  if (!nextFrame) return [];
  const sameScope = prevFrame?.epoch === nextFrame.epoch && prevFrame?.dimension === nextFrame.dimension;
  const previous = tacticalSightings(sameScope ? prevFrame : null);
  const out: TacticalSightingFact[] = [];
  for (const [episode, entry] of tacticalSightings(nextFrame)) {
    if (previous.has(episode)) continue;
    out.push({
      name: entry.name,
      ...(entry.pos ? { pos: entry.pos } : {}),
      silent: nextFrame.silent,
      significance: entry.name === 'creeper' ? 7 : BOSS_NAMES.has(entry.name) ? 6 : 3,
      episode: `${String(nextFrame.dimension ?? '')}:${episode}`,
    });
  }
  return out;
}

export function resolveObservationFrame(
  body: ObservationBodyLike | null | undefined,
  cap: string,
  args: UnknownRecord | null | undefined,
  result: unknown,
  onBiome?: (biome: unknown, pos: unknown) => void,
): ResolvedObservationFrame | null {
  let entities: TacticalEntityLike[] = [];
  let blocks: TacticalBlockLike[] = [];
  const safeArgs = asRecord(args) ?? {};
  if ((cap === 'mc.observe' && safeArgs.what === 'state') || cap === 'mc.move') {
    const snap = asRecord(cap === 'mc.move' ? body?.snapshot?.() : result);
    const env = asRecord(snap?.env);
    onBiome?.(env?.biome, snap?.pos);
    entities = asArray(snap?.nearby).filter(isRecord);
  } else if (cap === 'mc.find' && Array.isArray(result)) {
    if (safeArgs.kind === 'entities') entities = result.filter(isRecord);
    if (safeArgs.kind === 'blocks') blocks = result.filter(isRecord);
  } else if (cap === 'mc.observe' && safeArgs.what === 'scan') {
    const resRec = asRecord(result);
    const hazards = asRecord(resRec?.hazards);
    const markers = asRecord(resRec?.markers);
    const markerValues = markers ? Object.values(markers).flatMap((v) => (Array.isArray(v) ? v : [v])) : [];
    blocks = [...asArray(hazards?.cells), ...markerValues].filter(isRecord);
  }
  const mayBeVisible = (e: TacticalBlockLike | TacticalEntityLike): boolean => e.state == null || e.state === 'visible';
  const rawEntities = entities;
  blocks = blocks.filter((b) => rareBlockName(b) && isValidPoint(blockPos(b)) && mayBeVisible(b)).slice(0, 8);
  entities = rawEntities.filter((e) => isFusingCreeper(e) && isValidPoint(e.pos) && mayBeVisible(e)).slice(0, 8);
  const bossCandidate = rawEntities.find((e) => isBossEntity(e) && isValidPoint(e.pos) && mayBeVisible(e)) ?? null;
  if (!entities.length && !blocks.length && !bossCandidate) return null;

  const bodyRec = asRecord(body);
  const workPoseFn = typeof bodyRec?.workPose === 'function' ? bodyRec.workPose : null;
  const poseRec = asRecord(workPoseFn ? workPoseFn.call(bodyRec) : null);
  const feet = isValidPoint(poseRec?.feet) ? poseRec.feet : null;
  const eyeHeight = asNumber(poseRec?.eyeHeight) ?? 1.62;
  const eye: Point3 | null = feet ? { x: feet.x, y: feet.y + eyeHeight, z: feet.z } : null;
  const terrainFn = typeof bodyRec?.terrain === 'function' ? bodyRec.terrain : null;
  const rawTerrain = eye && terrainFn ? asRecord(terrainFn.call(bodyRec)) : null;
  const terrainAt = rawTerrain && typeof rawTerrain.at === 'function' ? rawTerrain.at : null;
  const terrainClearRay = rawTerrain && typeof rawTerrain.clearRay === 'function' ? rawTerrain.clearRay : null;

  const visibleBlocks = blocks.filter((b) => {
    if (b.state === 'visible') return true;
    const name = bareName(b.block ?? b.name);
    const pos = blockPos(b);
    if (!eye || !rawTerrain || !terrainAt || !isValidPoint(pos) || separation(eye, pos) > 10) {
      return false;
    }
    const cell = asRecord(terrainAt.call(rawTerrain, pos));
    const point: Point3 = { x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 };
    if (!cell || cell.name !== name || cell.fenced) return false;
    const shapes = Array.isArray(cell.shapes) ? cell.shapes : null;
    if (shapes && shapes.length > 0) {
      const hit = asRecord(raycastFirstHit(rawTerrain, eye, point, { maxDist: 12 }));
      return isValidPoint(hit?.pos) && toCellKey(hit.pos) === toCellKey(pos);
    }
    return Boolean(terrainClearRay && terrainClearRay.call(rawTerrain, eye, point));
  });
  const fuse = entities.find((e) => {
    if (e.state === 'visible') return true;
    if (!eye || !rawTerrain || !terrainClearRay || !isValidPoint(e.pos)) return false;
    const height = asNumber(e.height) ?? 1;
    return separation(eye, e.pos) <= 12 && Boolean(terrainClearRay.call(rawTerrain, eye, { ...e.pos, y: e.pos.y + height * 0.6 }));
  });
  const asVisible = <T extends UnknownRecord>(e: T): T & { state: 'visible' } => ({ ...e, state: 'visible' });
  const visibleBoss = bossCandidate && (!eye || !isValidPoint(bossCandidate.pos) || separation(eye, bossCandidate.pos) <= 96)
    ? asVisible(bossCandidate)
    : undefined;
  return {
    dimension: body?.dimension?.(),
    targets: visibleBlocks.map(asVisible),
    threats: {
      visibleFusingCreeper: fuse ? asVisible(fuse) : undefined,
      ...(visibleBoss ? { visibleBoss } : {}),
    },
  };
}
