import { isValidPoint, toCellKey } from '../../contracts/index.js';
import { raycastFirstHit } from '../../body/index.js';
import { SIGHT_LINES, bareName, separation } from './templates.js';

export const blockPos = (block: any): any => block.samplePos ?? block.pos;

export const rareBlockName = (block: any): string | null => {
  const name = bareName(block.block ?? block.name).replace(/^deepslate_(?=diamond_ore$)/, '');
  return name === 'diamond_ore' || name === 'ancient_debris' ? name : null;
};

export const isFusingCreeper = (entity: any): boolean =>
  bareName(entity.name) === 'creeper' &&
  entity.fusing === true &&
  entity.type !== 'player' &&
  entity.category !== 'player';

export function tacticalSightings(frame: any): Map<string, string> {
  const sightings = new Map<string, string>();
  for (const block of frame?.targets ?? []) {
    if (block.state !== 'visible') continue;
    const name = rareBlockName(block);
    const pos = blockPos(block);
    if (!name || !isValidPoint(pos)) continue;
    // Group nearby ore samples into one vein rather than remarking on each exposed cell.
    const vein = toCellKey({ x: pos.x / 8, y: pos.y / 8, z: pos.z / 8 });
    sightings.set(`${name}:${vein}`, name);
  }
  const fuse = frame?.threats?.visibleFusingCreeper;
  const id = fuse?.spawnKey ?? fuse?.uuid ?? fuse?.id;
  if (id != null && fuse.state === 'visible' && fuse.fusing === true) {
    sightings.set(`creeper:${id}`, 'creeper');
  }
  return sightings;
}

export interface TacticalSightingFact {
  name: string;
  lines: string[];
  silent: unknown;
  significance: number;
  episode: string;
}

export function collectTacticalTransitionSightings(prevFrame: any, nextFrame: any): TacticalSightingFact[] {
  if (!nextFrame) return [];
  const sameScope = prevFrame?.epoch === nextFrame.epoch && prevFrame?.dimension === nextFrame.dimension;
  const previous = tacticalSightings(sameScope ? prevFrame : null);
  const out: TacticalSightingFact[] = [];
  for (const [episode, name] of tacticalSightings(nextFrame)) {
    if (previous.has(episode)) continue;
    out.push({
      name,
      lines: SIGHT_LINES[name],
      silent: nextFrame.silent,
      significance: name === 'creeper' ? 7 : 3,
      episode: `${nextFrame.dimension ?? ''}:${episode}`,
    });
  }
  return out;
}

export function resolveObservationFrame(
  body: any,
  cap: string,
  args: any,
  result: any,
  onBiome?: (biome: unknown, pos: unknown) => void,
): { dimension: unknown; targets: any[]; threats: { visibleFusingCreeper: any } } | null {
  let entities: any[] = [];
  let blocks: any[] = [];
  if ((cap === 'mc.observe' && args.what === 'state') || cap === 'mc.move') {
    const snap = cap === 'mc.move' ? body?.snapshot?.() : result;
    onBiome?.(snap?.env?.biome, snap?.pos);
    entities = snap?.nearby ?? [];
  } else if (cap === 'mc.find' && Array.isArray(result)) {
    if (args.kind === 'entities') entities = result;
    if (args.kind === 'blocks') blocks = result;
  } else if (cap === 'mc.observe' && args.what === 'scan') {
    blocks = [...(result?.hazards?.cells ?? []), ...Object.values(result?.markers ?? {}).flat()];
  }
  const mayBeVisible = (e: any) => e.state == null || e.state === 'visible';
  blocks = blocks.filter((b) => rareBlockName(b) && isValidPoint(blockPos(b)) && mayBeVisible(b)).slice(0, 8);
  entities = entities.filter((e: any) => isFusingCreeper(e) && isValidPoint(e.pos) && mayBeVisible(e)).slice(0, 8);
  if (!entities.length && !blocks.length) return null;

  const { feet, eyeHeight = 1.62 } = body?.workPose?.() ?? {};
  const eye = feet && { x: feet.x, y: feet.y + eyeHeight, z: feet.z };
  const terrain = eye && body.terrain();
  const visibleBlocks = blocks.filter((b) => {
    if (b.state === 'visible') return true;
    const name = bareName(b.block ?? b.name);
    const pos = blockPos(b);
    if (!terrain || separation(eye, pos) > 10) return false;
    const cell = terrain.at(pos);
    const point = { x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 };
    if (cell.name !== name || cell.fenced) return false;
    return cell.shapes?.length
      ? toCellKey(raycastFirstHit(terrain, eye, point, { maxDist: 12 })?.pos) === toCellKey(pos)
      : terrain.clearRay(eye, point);
  });
  const fuse = entities.find(
    (e: any) =>
      e.state === 'visible' ||
      (terrain && separation(eye, e.pos) <= 12 && terrain.clearRay(eye, { ...e.pos, y: e.pos.y + (e.height ?? 1) * 0.6 })),
  );
  const asVisible = (e: any) => ({ ...e, state: 'visible' });
  return {
    dimension: body?.dimension?.(),
    targets: visibleBlocks.map(asVisible),
    threats: { visibleFusingCreeper: fuse && asVisible(fuse) },
  };
}
