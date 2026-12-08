import { isValidPoint, toCellKey } from '../../contracts/index.js';
import {
  asRecord,
  type Point3,
} from '../types.js';
const bareName = (name: unknown): string => (typeof name === 'string' ? name.replace(/^minecraft:/, '') : '');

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

const blockPos = (block: TacticalBlockLike): unknown => block.samplePos ?? block.pos;

const rareBlockName = (block: TacticalBlockLike): string | null => {
  const name = bareName(block.block ?? block.name).replace(/^deepslate_(?=diamond_ore$)/, '');
  return name === 'diamond_ore' || name === 'ancient_debris' ? name : null;
};

const BOSS_NAMES = new Set(['ender_dragon', 'wither', 'warden', 'elder_guardian']);

function tacticalSightings(frame: TacticalNarratorFrame | null | undefined): Map<string, { name: string; pos?: Point3 }> {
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
