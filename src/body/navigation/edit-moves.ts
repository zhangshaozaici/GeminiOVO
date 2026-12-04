import { Vec3 } from 'vec3';
import { computeChangesAabb, key, offset } from './terrain.js';
import type { ChangesAabb } from './terrain.js';
import { confirmationTail } from './bridging.js';
import { chooseMiningTool, miningWear, normalizeMiningEffects } from '../policies.js';
import { admitDigExpansion, breakable } from './dig-admission.js';
import { evaluateSafeDownwardDig } from './edit-macros.js';
import { WorldGeometry } from './work-geometry.js';
import {
  MAX_DIG_TIME_MS,
  centeredPose,
  doorCells,
  miningEstimate,
  safeClearance,
  shaftExit,
  spend,
  toolKey,
} from './route-policy.js';

import type { NavigationMovementsHost } from './movements-host.js';

export function* cutEdges(host: NavigationMovementsHost, from: any, blockedCands: any) {
  for (const c of blockedCands) yield host.clearanceEdit(from, c);
}

const miningEnvKeyCache = new WeakMap<object, string>();

interface MiningBudgetTool {
  name?: string;
  type?: string;
  enchants?: Array<{ name?: string; id?: string | number; lvl?: number; level?: number }>;
}

interface MiningToolBudget {
  items: Map<unknown, MiningBudgetTool>;
  effects?: unknown;
}

function getMiningEnvKey(host: NavigationMovementsHost, budget: MiningToolBudget | undefined): string {
  const cached = miningEnvKeyCache.get(host);
  if (cached !== undefined) return cached;
  let envKey = 'm';
  if (budget) {
    const toolSig: string[] = [];
    for (const [k, item] of budget.items) {
      const ench = Array.isArray(item?.enchants) && item.enchants.length
        ? item.enchants.map((e) => `${e.name ?? e.id}:${e.lvl ?? e.level ?? 1}`).join('+')
        : '';
      toolSig.push(`${String(k)}=${item?.name ?? item?.type ?? ''}${ench ? '@' + ench : ''}`);
    }
    const eff = normalizeMiningEffects(budget.effects);
    const haste = eff[3]?.amplifier ?? -1;
    const fatigue = eff[4]?.amplifier ?? -1;
    const conduit = eff[29]?.amplifier ?? -1;
    envKey = `b:${toolSig.join(';')}:e${haste},${fatigue},${conduit}`;
  }
  miningEnvKeyCache.set(host, envKey);
  return envKey;
}

export function digPrice(host: NavigationMovementsHost, t: any, from: any, pos: any, b: any, tools: any, hand: any, medium: Record<string, any> = { grounded: true, submerged: false }): any {
  if (host.hasTool && !host.hasTool(b)) return { reason: 'needs_tool' };
  const budget = host.toolBudget;
  const mediumBits = (medium.grounded !== false ? 1 : 0) | (medium.submerged ? 2 : 0);
  let toolRemainingKey: number | string = '';
  if (budget && tools) {
    if (budget.items.size <= 30) {
      let mask = 0, bit = 1;
      for (const [k, i] of budget.items) {
        if (tools.get(k) > miningWear(i)) mask |= bit;
        bit <<= 1;
      }
      toolRemainingKey = mask;
    } else {
      const parts: string[] = [];
      for (const [k, i] of budget.items) parts.push(`${k}:${tools.get(k) > miningWear(i) ? 1 : 0}`);
      toolRemainingKey = parts.join(',');
    }
  }
  const stateKey = Number.isInteger(b.stateId)
    ? ((b.stateId << 2) | (b.isSoftCover ? 2 : 0) | (b.isFoliageObstacle ? 1 : 0))
    : `${b.name}|${b.isSoftCover ? 1 : 0}|${b.isFoliageObstacle ? 1 : 0}`;
  const envKey = getMiningEnvKey(host, budget);
  const bucketKey = `${envKey}|${hand ?? ''}|${mediumBits}|${toolRemainingKey}`;
  const entry = host.miningCache.getOrCompute(stateKey, bucketKey, () => {
    if (budget) {
      const raw = t.source?.rawBlock ?? t.source?.blockAt;
      const items = [...budget.items.values()], tool = hand?.startsWith('tool:') ? hand.slice(5) : null;
      const held = tool === null ? null : budget.items.get(tool) ?? budget.items.get(Number(tool));
      const harvestTools = !b.isSoftCover && !b.isFoliageObstacle ? t.data.blocksByName[b.name]?.harvestTools : undefined;
      const live = budget.rawBlock?.(pos) ?? raw?.call(t.source, new Vec3(pos.x, pos.y, pos.z), false);
      const block = live?.name === b.name && live?.stateId === b.stateId ? live : (t.data.blocksByName[b.name] ?? b);
      const chosen = chooseMiningTool({
        block,
        items,
        held,
        harvestTools,
        requireHarvestTool: !!harvestTools,
        admitsItem: (i: any) => !i || tools.get(toolKey(i)) > miningWear(i),
        effects: budget.effects,
        ...medium,
      });
      if (!chosen || chosen.reason === 'pickaxe_tier' || !Number.isFinite(chosen.costMs)) {
        return { reason: 'needs_tool' };
      }
      if (chosen.costMs > MAX_DIG_TIME_MS) {
        return { reason: 'too_slow' };
      }
      const item = chosen.item, wear = miningWear(item);
      const nextHand = item ? 'tool:' + toolKey(item) : (chosen.swap ? null : hand);
      return { price: chosen.costMs, item, wear, nextHand };
    }
    const price = miningEstimate(host.miningCost, null, pos, b, medium);
    if (!Number.isFinite(price)) return { reason: 'needs_tool' };
    if (price > MAX_DIG_TIME_MS) return { reason: 'too_slow' };
    if (b.harvestTools?.length && !b.isSoftCover && !b.isFoliageObstacle && !host.hasTool) return { reason: 'needs_tool' };
    return { price, item: null, wear: 0, nextHand: hand };
  });
  if (entry.reason) return entry;
  return {
    price: entry.price,
    tools: entry.item ? spend(tools, toolKey(entry.item), entry.wear) : tools,
    hand: entry.nextHand,
    item: entry.item,
  };
}

function createDynamicOverlay(base: any, next: Map<string, any>) {
  const overlay = Object.create(base);
  const baseHasAtXYZ = typeof base.atXYZ === 'function';
  let trackedSize = next.size;
  let aabb: ChangesAabb | null = computeChangesAabb(next);
  const fastAtXYZ = (x: number, y: number, z: number) => {
    const fx = Math.floor(x), fy = Math.floor(y), fz = Math.floor(z);
    if (next.size !== trackedSize) {
      trackedSize = next.size;
      aabb = computeChangesAabb(next);
    }
    if (!aabb || (fx >= aabb.minX && fx <= aabb.maxX && fy >= aabb.minY && fy <= aabb.maxY && fz >= aabb.minZ && fz <= aabb.maxZ)) {
      const hit = next.get(`${fx},${fy},${fz}`);
      if (hit !== undefined) return hit;
    }
    return baseHasAtXYZ ? base.atXYZ(fx, fy, fz) : base.at({ x: fx, y: fy, z: fz });
  };
  const ownAt = (p: any) => fastAtXYZ(p.x, p.y, p.z);
  overlay.at = ownAt;
  overlay._atPaired = ownAt;
  overlay._atXYZ = fastAtXYZ;
  overlay.atXYZ = function(x: number, y: number, z: number) {
    if (this.at === ownAt) return fastAtXYZ(x, y, z);
    if (this._atPaired === this.at && this._atXYZ) return this._atXYZ(x, y, z);
    return this.at({ x, y, z });
  };
  return overlay;
}

export function clearanceEdit(host: NavigationMovementsHost, from: any, c: any) {
  const t = host.terrainFor(from), { spec } = host, { to, motion, ms, hits } = c;
  const dy = to.y - from.y;
  if (dy < -1) return null;
  const maxBreak = Math.min(3, from.remainingBreak);
  if (!maxBreak && !spec.allowOpenDoors) {
    if (spec.mode === 'wilderness' && from.remainingBreak <= 0) {
      const first = hits.values().next().value;
      if (first) host.denied('edit_budget', first.pos);
    }
    return null;
  }
    const sorted = hits.size > 1
      ? [...hits.values()].sort((a: any, b: any) => b.pos.y - a.pos.y ||
          Number(b.pos.x === from.x && b.pos.z === from.z) - Number(a.pos.x === from.x && a.pos.z === from.z))
      : [...hits.values()];
    const fromBlock = t.at(from);
    const inWater = fromBlock.isWater, inClimb = fromBlock.isClimbable;
    const allowDig = !inClimb && (spec.mode === 'wilderness' || from.remainingBreak > 0);
    const headY = from.y + 1.62, headCell = { x: Math.floor(from.x), y: Math.floor(headY), z: Math.floor(from.z) };
    const waterSurf = t.waterSurface(headCell);
    const headInWater = Boolean(t.at(headCell).isWater && (waterSurf === null || headY < waterSurf));
    const inDeepWater = from.medium === 'water' || t.surfaceAt(from) !== from.y;
    const digMedium = { grounded: !inDeepWater, submerged: headInWater };
    let digPre = 0;
    for (const { pos, b } of sorted) {
      const targetColumn = pos.x === to.x && pos.z === to.z && pos.y >= Math.floor(to.y);
      const launchRoof = motion === 'jump' && pos.x === from.x && pos.z === from.z && pos.y >= Math.floor(from.y) + 2;
      if (b.fenced) { host.denied('write_fence', pos); return null; }
      if (!b.loaded || (!targetColumn && !launchRoof) || (to.support && pos.x === to.support.x && pos.y === to.support.y && pos.z === to.support.z)) return null;
      if (spec.allowOpenDoors && targetColumn && b.isWoodenDoorLike && !b.properties.open && (spec.mode === 'wilderness' || !b.name.endsWith('_trapdoor'))) continue;
      if (!allowDig || !breakable(b) || from.changes?.has(key(pos)) ||
          (spec.mode === 'safe' && !safeClearance(b, { bank: inWater && targetColumn && dy >= 0 }))) {
        if (b.loaded && !breakable(b) && !b.isWoodenDoorLike) host.denied('no_path', pos);
        return null;
      }
      digPre++;
      if (digPre > maxBreak) { host.denied('edit_budget', pos); return null; }
    }
    const next = new Map(), digTools = new Map(), use: any[] = [], dig: any[] = [];
    let cost = 0, tools = from.remainingTools, hand = from.hand;
    const tail = confirmationTail(host.digConfirmTailMs, 180);
    const pose = centeredPose(from);
    const digPose = { ...pose, onGround: !inDeepWater, airSupply: host.airSupply, oxygenLevel: host.oxygenLevel };
    const air = host._airBlock ?? t.describe('air');
    let before = t, geom: any = null, bCurrent: any = null;
    const bAt = () => bCurrent;
    const clearBlock = (q: any) => { const v = before.at(q); return v.loaded && !v.shapes.length; };
    const intFromY = Number.isInteger(from.y);
    const fromColClear = intFromY && t.at({ x: from.x, y: from.y - 1, z: from.z }).maxY <= 1 &&
      clearBlock({ x: from.x, y: from.y, z: from.z }) && clearBlock({ x: from.x, y: from.y + 1, z: from.z });
    const fastDigHit = (pos: any) => {
      if (!fromColClear || !bAt().isFullBlock) return null;
      const adx = Math.abs(pos.x - from.x), adz = Math.abs(pos.z - from.z);
      if (adx === 0 && adz === 0 && pos.y === from.y + 2) return true;
      if (adx + adz === 1) {
        if (pos.y === from.y || pos.y === from.y + 1) return true;
        if (pos.y === from.y + 2 && clearBlock({ x: from.x, y: from.y + 2, z: from.z })) return true;
        if (pos.y === from.y - 1 && clearBlock({ x: pos.x, y: from.y, z: pos.z }) && clearBlock({ x: pos.x, y: from.y + 1, z: pos.z })) return true;
      }
      return null;
    };
    const needBeforeOverlay = () => motion === 'jump' || motion === 'drop' || use.length > 0 || hits.size > 1;
    const corridorCells = [from, to];
    let cumDigMs = 0;
    for (const { pos, b } of sorted) {
      const id = key(pos);
      if (next.has(id)) continue;
      bCurrent = b;
      const targetColumn = pos.x === to.x && pos.z === to.z && pos.y >= Math.floor(to.y);
      if (spec.allowOpenDoors && targetColumn && b.isWoodenDoorLike && !b.properties.open && (spec.mode === 'wilderness' || !b.name.endsWith('_trapdoor'))) {
        const parts = doorCells(t, pos);
        if (use.length >= from.remainingDoors) { host.denied('edit_budget', pos); return null; }
        if (!parts.every((q: any) => host.allowed('use', q) && t.at(q).name === b.name && !t.at(q).isWater)) return null;
        use.push(pos); cost += 150 + tail;
        for (const q of parts) next.set(key(q), t.describe({ name: b.name, properties: { ...t.at(q).properties, open: true } }));
        before = createDynamicOverlay(t, next);
        geom = null;
        continue;
      }
      if (!host.allowed('dig', pos)) return null;
      const quote = host.digPrice(t, from, pos, b, tools, hand, digMedium);
      if (!quote || quote.reason) {
        host.denied(quote?.reason === 'too_slow' ? 'unsafe_edit' : 'needs_tool', pos);
        return null;
      }
      const fastHit = fastDigHit(pos);
      if (!fastHit) geom ??= new WorldGeometry(before);
      const admitted = admitDigExpansion({
        terrain: before,
        pose: digPose,
        targetPos: pos,
        block: b,
        allowWater: spec.allowWater !== false,
        requireAirPocket: false,
        corridorCells,
        approachMs: cumDigMs,
        costMs: quote.price,
        receiptTailMs: tail,
        airSupply: host.airSupply,
        oxygenLevel: host.oxygenLevel,
        fastDigHit: Boolean(fastHit),
        geom,
      });
      if (!admitted.ok) {
        if (admitted.reason === 'no_pose') return null;
        host.denied(admitted.reason, pos);
        return null;
      }
      ({ tools, hand } = quote);
      if (quote.item) digTools.set(id, quote.item.name);
      const stepMs = quote.price + tail;
      cumDigMs += stepMs;
      dig.push(pos);
      cost += stepMs + 100 + 80 + (admitted.waterInrush ? 250 : 0);
      next.set(id, air);
      if (next.size === 1 && needBeforeOverlay()) {
        before = createDynamicOverlay(t, next);
        geom = null;
      }
    }
    let boxes = c.boxes;
    const hasAtXYZ = typeof t.atXYZ === 'function';
    const cleanDig = use.length === 0 && dig.length === hits.size && to.support && !next.has(key(to.support)) &&
      (to.support.y === Math.floor(to.y) || next.has(to.x + ',' + Math.floor(to.y) + ',' + to.z) ||
        !(hasAtXYZ ? t.atXYZ(to.x, Math.floor(to.y), to.z) : t.at({ x: to.x, y: Math.floor(to.y), z: to.z })).isSolidFloor);
    if (!cleanDig) {
      boxes ??= t.transitionBoxes(from, to);
      if (before.surfaceAt(to) !== to.y || boxes.some((box: any) => before.obstacles(box).length)) return null;
    }
    const canFastDry = !inWater && from.medium === 'ground' && cleanDig && intFromY && Number.isInteger(to.y) && !host.entities.entries.size;
    const dryCell = (cx: any, cy: any, cz: any) => {
      if (next.has(cx + ',' + cy + ',' + cz)) return true;
      const b = hasAtXYZ ? t.atXYZ(cx, cy, cz) : t.at({ x: cx, y: cy, z: cz });
      return !b.isWater && !b.isPointedDripstone;
    };
    let stairJump: any = false;
    if (motion === 'jump' && !inWater && from.medium === 'ground') {
      if (canFastDry && fromColClear && (hasAtXYZ ? t.atXYZ(from.x, from.y - 1, from.z) : t.at({ x: from.x, y: from.y - 1, z: from.z })).isSolidFloor &&
          !(hasAtXYZ ? t.atXYZ(from.x, from.y, from.z) : t.at(from)).isSolidFloor &&
          dryCell(from.x, from.y, from.z) && dryCell(from.x, from.y + 1, from.z) && dryCell(from.x, from.y + 2, from.z) &&
          dryCell(to.x, to.y, to.z) && dryCell(to.x, to.y + 1, to.z)) {
        stairJump = { ms: Math.max(450, Math.hypot(to.x - from.x, to.z - from.z) * 1000 / 4.317 + 150), crest: to.y + 0.02, clipped: false };
      } else {
        stairJump = host.jumpWitness(before, from, to);
        if (!stairJump) return null;
      }
    } else if (motion === 'drop') {
      if (canFastDry) {
        if (!dryCell(from.x, from.y, from.z) || !dryCell(from.x, from.y + 1, from.z) ||
            !dryCell(to.x, to.y, to.z) || !dryCell(to.x, from.y, to.z) || !dryCell(to.x, from.y + 1, to.z)) return null;
      } else if (!host.dryDrop(before, from, to)) return null;
    }
    const kind = dig.length ? 'dig' : 'use', primitive = dig.length
      ? (motion === 'jump' ? 'ClearAndAscend' : dy < -0.6 ? 'ClearAndDescend' : 'ClearAndWalk')
      : 'OpenAndWalk';
    return host.edge(from, to, kind, motion, cost + (stairJump?.ms ?? ms), {
      use,
      dig,
      boxes,
      lazyBoxes: !boxes,
      primitive,
      updates: next,
      stairJump,
      tools,
      hand,
      digTools,
      cutWitness: dig.length && !use.length && !inWater && from.medium === 'ground' && to.medium === 'ground' && to.support,
    });
}

export function lowerShaft(host: NavigationMovementsHost, from: any, t: any) {
  const { spec } = host;
  if (spec.mode !== 'wilderness' || spec.maxDropDown < 1 || from.remainingBreak < 1 ||
      from.medium !== 'ground' || !Number.isInteger(from.y)) return null;
  const pos = offset(from, 0, -1, 0), block = t.at(pos);
  if (!block.isSolidFloor || !block.isFullBlock || !breakable(block) || !host.allowed('dig', pos)) return null;
  const safeDown = evaluateSafeDownwardDig(t, from, { maxDropDown: spec.maxDropDown, allowWater: false });
  if (!safeDown.ok) {
    host.denied(safeDown.reason === 'unloaded' ? 'unloaded' : safeDown.reason === 'write_fence' ? 'write_fence' : 'unsafe_edit', pos);
    return null;
  }
  const updates = new Map([[key(pos), host._airBlock]]);
  const post = t.withChanges(updates), outlet = shaftExit(post, from, (a: any, b: any) => host.entities.blocksSweep(a, b));
  if (!outlet) return null;
  const quote = host.digPrice(t, from, pos, block, from.remainingTools, from.hand);
  if (quote.reason) { host.denied(quote.reason === 'needs_tool' ? 'needs_tool' : 'unsafe_edit', pos); return null; }
  const tail = confirmationTail(host.digConfirmTailMs, 180);
  const admitted = admitDigExpansion({
    terrain: t,
    pose: { ...centeredPose(from), onGround: true, airSupply: host.airSupply, oxygenLevel: host.oxygenLevel },
    targetPos: pos,
    block,
    allowWater: false,
    allowSelfDrop: true,
    corridorCells: [from, pos, outlet],
    costMs: quote.price,
    receiptTailMs: tail,
    airSupply: host.airSupply,
    oxygenLevel: host.oxygenLevel,
    fastDigHit: true,
  });
  if (!admitted.ok) { host.denied(admitted.reason, pos); return null; }
  const support = offset(pos, 0, -1, 0);
  return host.edge(from, { ...pos, support, medium: 'ground' }, 'dig', 'lower_shaft', quote.price + tail + 700, {
    primitive: 'LowerShaft',
    dig: [pos],
    outlet,
    updates,
    cutWitness: support,
    tools: quote.tools,
    hand: quote.hand,
    digTools: quote.item ? new Map([[key(pos), quote.item.name]]) : undefined,
  });
}
