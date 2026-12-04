import { cell, key, offset } from './terrain.js';
import { stanceCenter } from './stance-graph.js';
import { groundCorridor, sweptBodyClear } from './corridor.js';
import { parkourCandidates } from './parkour.js';
import {
  SAFE_WATER_DEPTH,
  diagonals,
  directions,
  elevationOrLevel,
  groundMotion,
  groundTime,
  naturalWaterLanding,
} from './route-policy.js';

import type { NavigationMovementsHost } from './movements-host.js';

export function* groundCandidates(host: NavigationMovementsHost, from: any) {
  const { terrain: t, spec, graph } = host.stateFor(from);
    const water = t.at(from).isWaterVolume;
    const fromIce = t.at({ x: from.x, y: Math.floor(from.y - 0.01), z: from.z }).isIce;
    const intFromY = Number.isInteger(from.y);
    const fastCardinalHits = (to: any, dy: any) => {
      if (!intFromY || !Number.isInteger(to.y) || dy < -1 || dy > 1) return null;
      const fx = from.x, fy = from.y, fz = from.z, tx = to.x, ty = to.y, tz = to.z;
      const belowF = t.at({ x: fx, y: fy - 1, z: fz }), belowT = t.at({ x: tx, y: ty - 1, z: tz });
      if (!belowF.loaded || belowF.fenced || belowF.isHazard || belowF.maxY > 1 ||
          !belowT.loaded || belowT.fenced || belowT.isHazard || belowT.maxY > 1) return null;
      const hits = new Map();
      const visit = (cx: any, cy: any, cz: any) => {
        const b = t.at({ x: cx, y: cy, z: cz });
        if (!b.loaded || b.fenced || b.isHazard || b.isWoodenDoorLike || (b.shapes.length && !b.isFullBlock)) return false;
        if (b.isFullBlock) hits.set(cx + ',' + cy + ',' + cz, { pos: { x: cx, y: cy, z: cz }, b });
        return true;
      };
      for (let y = fy; y <= (dy > 0 ? fy + 2 : fy + 1); y++) if (!visit(fx, y, fz)) return null;
      for (let y = ty; y <= (dy < 0 ? ty + 2 : ty + 1); y++) if (!visit(tx, y, tz)) return null;
      return hits;
    };
    for (const [dx, dz] of directions) {
      const base = cell(offset(from, dx, 0, dz));
      const lowest = from.y - Math.max(spec.maxDropDown, spec.allowWater ? spec.waterDrop : 0);
      const fyFloor = Math.floor(from.y), minEditFloorY = fyFloor - 2;
      let blockedBelow = false;
      for (let ly = Math.floor(from.y + 1.25), endY = Math.floor(lowest - 1); ly >= endY; ly--) {
        if (blockedBelow && ly < minEditFloorY) break;
        const { pos: p, block: b, ground: to } = graph.layer(base.x, ly, base.z);
        if (ly <= fyFloor && b.loaded && !b.isWaterVolume && b.isFullBlock && b.maxY >= 1) blockedBelow = true;
        if (!b.loaded) { if (p.y === base.y) host.denied('unloaded', p, from); yield null; continue; }
        if (b.fenced) { if (p.y === base.y) host.denied('write_fence', p); yield null; continue; }
        if (spec.allowWater && b.isWaterVolume) {
          const stepUpWater = p.y === Math.floor(from.y) + 1 && (water || t.at(offset(p, 0, -1, 0)).isSolidFloor);
          if ((p.y <= from.y || stepUpWater) && p.y >= lowest &&
              (p.y === base.y || stepUpWater || water || !t.at(offset(p, 0, 1, 0)).isWaterVolume)) {
            const deep = from.y - p.y > SAFE_WATER_DEPTH && !water;
            const landing = deep ? naturalWaterLanding(t, from, p, {
              waterDrop: spec.waterDrop,
              oxygenLevel: host.oxygenLevel,
              blocked: (a: any, b2: any) => host.entities.occupies(b2, a),
            }) : null;
            if (deep ? landing : Math.abs(from.y - p.y) <= 1.25 && t.transitionBoxes(from, p).every((box: any) => !t.obstacles(box).length)) {
              const motion = stepUpWater ? 'swim_up' : deep ? 'dive' : p.y < from.y - 0.6 ? 'swim_down' : 'swim_horiz';
              yield {
                to: { ...p, medium: 'water' },
                motion,
                ms: 340 + Math.abs(from.y - p.y) * 80 + (water ? 0 : host.waterEntryPenalty),
                waterLanding: landing,
              };
            }
          }
        }
        if (!to || to.y - from.y > 1.25 || from.y - to.y > spec.maxDropDown || t.at(to).isWater) { yield null; continue; }
        const dy = to.y - from.y, motion = groundMotion(dy);
        if ((motion === 'jump' || motion === 'drop') && b.name === 'farmland') {
          yield null; continue;
        }
        if (dy < -1 && !water && ((Number.isInteger(to.y) && (t.at(to).isFullBlock || t.at({ x: to.x, y: to.y + 1, z: to.z }).isFullBlock)) ||
            !t.hasBodyClearance(to))) { yield null; continue; }
        let hits = fastCardinalHits(to, dy), boxes = null;
        if (!hits) {
          boxes = t.transitionBoxes(from, to); hits = new Map();
          for (const box of boxes) for (const h of t.obstacles(box)) hits.set(key(h.pos), h);
          for (let y = Math.floor(to.y); y < to.y + 1.8; y++) {
            const pos = { x: to.x, y, z: to.z }, v = t.at(pos);
            if (v.shapes.length && !v.isFullBlock && v.name?.endsWith('_door') && !v.properties.open) hits.set(key(pos), { pos, b: v });
          }
          if (hits.size) {
            let hasUnloaded = false, hasFenced = false, hasLoadedWall = false;
            for (const h of hits.values()) {
              if (!h.b.loaded) hasUnloaded = true;
              else if (h.b.fenced) hasFenced = true;
              else hasLoadedWall = true;
            }
            if (hasFenced) host.denied('write_fence', to);
            else if (hasUnloaded && !hasLoadedWall) host.denied('unloaded', to, from);
            else if (hasLoadedWall && spec.mode === 'safe') host.denied('no_path', to);
          }
        } else if (hits.size && spec.mode === 'safe') {
          host.denied('no_path', to);
        }
        if (motion === 'drop' && !water && !hits.size && !host.dryDrop(t, from, to)) { yield null; continue; }
        let witness;
        if (motion === 'jump' && !water && from.medium === 'ground' && !hits.size) {
          witness = host.jumpWitness(t, from, to);
          if (!witness) { yield null; continue; }
        }
        const ice = to.ice || fromIce;
        const cruise = host.sprintAvailable && from.medium === 'ground' && !water && !hits.size;
        if (!hits.size && !boxes) boxes = t.transitionBoxes(from, to);
        yield { to: { ...to, ice }, motion, ms: witness?.ms ?? groundTime(from, to, motion, ice, cruise), boxes, hits, stairJump: witness };
      }
    }
}

export function dryDrop(t: any, from: any, to: any) {
  const a = stanceCenter(from), b = stanceCenter(to), top = { ...b, y: a.y };
  return sweptBodyClear(t, a, top, { dry: true, pad: 0 }) && sweptBodyClear(t, top, b, { dry: true, pad: 0 });
}

export function* terrainEdges(host: NavigationMovementsHost, from: any, t: any, water: any, blockedOut: any = null) {
  const allowEdit = host.canEditFrom();
  const fyFloor = Math.floor(from.y);
  const openCols = new Set();
  for (const c of host.groundCandidates(from)) {
    if (!c) yield null;
    else if (c.hits?.size) {
      if (allowEdit && c.to.y - from.y >= -1) {
        if (blockedOut) blockedOut.push(c);
        else yield host.clearanceEdit(from, c);
      } else {
        if (!allowEdit && [...c.hits.values()].every((h: any) => h.b.loaded && !h.b.fenced)) host.denied('no_path', c.to);
        yield null;
      }
    } else {
      if (c.to.medium === 'ground' && Math.floor(c.to.y) === fyFloor) openCols.add(c.to.x + ',' + c.to.z);
      yield host.edge(from, c.to, c.motion, c.motion, c.ms, { boxes: c.boxes, stairJump: c.stairJump, waterLanding: c.waterLanding });
    }
  }
  if (blockedOut && openCols.size) {
    const wantHigher = host.goal?.wantHigherFor ? host.goal.wantHigherFor(from, t) :
      (host.goal?.point ? host.goal.point.y > from.y + 0.5 : false);
    const goalY = host.goal?.point?.y ?? host.goal?.targets?.[0]?.y;
    const wantLower = host.goal?.wantLowerFor?.(from, t) || (Number.isFinite(goalY) && goalY < from.y - 0.5);
    for (let idx = blockedOut.length - 1; idx >= 0; idx--) {
      const c = blockedOut[idx], col = c.to.x + ',' + c.to.z;
      if (openCols.has(col) && ((c.to.y > from.y + 0.6 && !wantHigher) || (c.to.y < from.y - 0.6 && !wantLower))) {
        blockedOut.splice(idx, 1);
      }
    }
  }
  for (const [dx, dz] of diagonals) {
    const to = { ...offset(from, dx, 0, dz), medium: 'ground' };
    const clear = !water && t.surfaceAt(to) === to.y && t.surfaceAt(offset(from, dx, 0, 0)) === from.y &&
      t.surfaceAt(offset(from, 0, 0, dz)) === from.y && groundCorridor(t, stanceCenter(from), stanceCenter(to));
    if (clear) yield host.edge(from, to, 'walk', 'walk', groundTime(from, to, 'walk', false, host.sprintAvailable), { primitive: 'diagonal' });
    else yield null;
    if (water || from.medium !== 'ground') continue;
    const high = offset(to, 0, 1, 0), y = t.surfaceAt(high);
    if (y === null || y - from.y <= 0.6 || y - from.y > 1.25) continue;
    const elevated = { ...high, y };
    if (t.at({ x: elevated.x, y: Math.floor(elevated.y - 1e-6), z: elevated.z }).name === 'farmland') continue;
    const witness = host.jumpWitness(t, from, elevated);
    yield witness && host.edge(from, elevated, 'jump', 'jump', witness.ms, { stairJump: witness });
  }
  for (const dy of [-1, 1]) {
    const to = offset(cell(from), 0, dy, 0), b = t.at(to);
    if (!b.loaded || !t.hasBodyClearance(to, to.y)) continue;
    const motion = water && host.spec.allowWater && b.isWaterVolume ? (dy > 0 ? 'swim_up' : 'swim_down') :
      t.at(from).isClimbable && (b.isClimbable || (dy < 0 && t.surfaceAt(to) === to.y)) ? 'climb' : null;
    if (motion) yield host.edge(from, { ...to, medium: motion === 'climb' ? 'climb' : 'water' }, motion, motion, 340);
  }
}

export function* parkourEdges(host: NavigationMovementsHost, from: any, t: any) {
  const fy = Math.floor(from.y), checkLow = from.y - fy <= 0.5;
  if (t.at({ x: from.x, y: fy + 2, z: from.z }).shapes.length > 0 || t.at({ x: from.x, y: fy + 3, z: from.z }).shapes.length > 0) {
    let hasRunway = false;
    for (const [dx, dz] of directions) {
      if (t.at({ x: from.x + dx, y: fy + 1, z: from.z + dz }).isFullBlock) continue;
      if (checkLow && t.at({ x: from.x + dx, y: fy, z: from.z + dz }).isFullBlock) continue;
      const y = t.surfaceAt({ x: from.x + dx, y: from.y, z: from.z + dz });
      if (y !== null && Math.abs(y - from.y) <= 0.25) { hasRunway = true; break; }
    }
    if (!hasRunway) {
      for (const [dx, dz] of diagonals) {
        if (t.at({ x: from.x + dx, y: fy + 1, z: from.z + dz }).isFullBlock) continue;
        if (checkLow && t.at({ x: from.x + dx, y: fy, z: from.z + dz }).isFullBlock) continue;
        const y = t.surfaceAt({ x: from.x + dx, y: from.y, z: from.z + dz });
        if (y !== null && Math.abs(y - from.y) <= 0.25) { hasRunway = true; break; }
      }
    }
    if (!hasRunway) return;
  }
  for (const macro of parkourCandidates(t, from, host.spec, host.goal)) {
    yield macro && host.edge(from, { ...macro.landing, medium: 'ground' }, 'parkour', 'parkour', macro.cost, { parkour: macro });
  }
}

export function stableOutlet(host: NavigationMovementsHost, from: any, to: any, primitive = 'walk') {
  if (key(from) === key(to)) return null;
  const t = host.terrainFor(from), motion = groundMotion(to.y - from.y);
  const stairJump: any = motion === 'jump' && host.jumpWitness(t, from, to);
  if (motion === 'jump' && !stairJump || !elevationOrLevel(t, from, to, host.spec.maxDropDown)) return null;
  return host.edge(from, to, motion, motion, stairJump?.ms ?? groundTime(from, to, motion, false), { primitive, stairJump });
}
