import { Vec3 } from 'vec3';
import { key, offset } from './terrain.js';
import { confirmationTail } from './bridging.js';
import { chooseMiningTool, miningWear } from '../policies.js';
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

export const editMoveMethods = {
  *cutEdges(this: any, from: any, blockedCands: any) {
    for (const c of blockedCands) yield this.clearanceEdit(from, c);
  },

  digPrice(this: any, t: any, from: any, pos: any, b: any, tools: any, hand: any, medium: Record<string, any> = { grounded: true, submerged: false }): any {
    if (this.hasTool && !this.hasTool(b)) return { reason: 'needs_tool' };
    const budget = this.toolBudget;
    const mediumKey = `${medium.grounded !== false ? 1 : 0}${medium.submerged ? 1 : 0}`;
    const toolRemainingKey = budget && tools ? [...budget.items].map(([k, i]) => `${k}:${tools.get(k) > miningWear(i) ? 1 : 0}`).join(',') : '';
    const stateKey = `${b.stateId ?? b.name}|${b.isSoftCover ? 1 : 0}|${b.isFoliageObstacle ? 1 : 0}`;
    const bucketKey = `${hand ?? ''}|${mediumKey}|${toolRemainingKey}`;
    const entry = this.miningCache.getOrCompute(stateKey, bucketKey, () => {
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
      const price = miningEstimate(this.miningCost, null, pos, b, medium);
      if (!Number.isFinite(price)) return { reason: 'needs_tool' };
      if (price > MAX_DIG_TIME_MS) return { reason: 'too_slow' };
      if (b.harvestTools?.length && !b.isSoftCover && !b.isFoliageObstacle && !this.hasTool) return { reason: 'needs_tool' };
      return { price, item: null, wear: 0, nextHand: hand };
    });
    if (entry.reason) return entry;
    return {
      price: entry.price,
      tools: entry.item ? spend(tools, toolKey(entry.item), entry.wear) : tools,
      hand: entry.nextHand,
      item: entry.item,
    };
  },

  clearanceEdit(this: any, from: any, c: any) {
    const t = this.terrainFor(from), { spec } = this, { to, motion, ms, hits } = c;
    const dy = to.y - from.y;
    if (dy < -1) return null;
    const maxBreak = Math.min(3, from.remainingBreak);
    if (!maxBreak && !spec.allowOpenDoors) {
      if (spec.mode === 'wilderness' && from.remainingBreak <= 0) {
        const first = hits.values().next().value;
        if (first) this.denied('edit_budget', first.pos);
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
      if (b.fenced) { this.denied('write_fence', pos); return null; }
      if (!b.loaded || (!targetColumn && !launchRoof) || (to.support && pos.x === to.support.x && pos.y === to.support.y && pos.z === to.support.z)) return null;
      if (spec.allowOpenDoors && targetColumn && b.isWoodenDoorLike && !b.properties.open && (spec.mode === 'wilderness' || !b.name.endsWith('_trapdoor'))) continue;
      if (!allowDig || !breakable(b) || from.changes?.has(key(pos)) ||
          (spec.mode === 'safe' && !safeClearance(b, { bank: inWater && targetColumn && dy >= 0 }))) {
        if (b.loaded && !breakable(b) && !b.isWoodenDoorLike) this.denied('no_path', pos);
        return null;
      }
      digPre++;
      if (digPre > maxBreak) { this.denied('edit_budget', pos); return null; }
    }
    const next = new Map(), digTools = new Map(), use: any[] = [], dig: any[] = [];
    let cost = 0, tools = from.remainingTools, hand = from.hand;
    const tail = confirmationTail(this.digConfirmTailMs, 180);
    const pose = centeredPose(from);
    const digPose = { ...pose, onGround: !inDeepWater, airSupply: this.airSupply, oxygenLevel: this.oxygenLevel };
    const air = this._airBlock ?? t.describe('air');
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
        if (use.length >= from.remainingDoors) { this.denied('edit_budget', pos); return null; }
        if (!parts.every((q: any) => this.allowed('use', q) && t.at(q).name === b.name && !t.at(q).isWater)) return null;
        use.push(pos); cost += 150 + tail;
        for (const q of parts) next.set(key(q), t.describe({ name: b.name, properties: { ...t.at(q).properties, open: true } }));
        before = Object.create(t);
        before.at = (p: any) => next.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) ?? t.at(p);
        geom = null;
        continue;
      }
      if (!this.allowed('dig', pos)) return null;
      const quote = this.digPrice(t, from, pos, b, tools, hand, digMedium);
      if (!quote || quote.reason) {
        this.denied(quote?.reason === 'too_slow' ? 'unsafe_edit' : 'needs_tool', pos);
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
        airSupply: this.airSupply,
        oxygenLevel: this.oxygenLevel,
        fastDigHit: Boolean(fastHit),
        geom,
      });
      if (!admitted.ok) {
        if (admitted.reason === 'no_pose') return null;
        this.denied(admitted.reason, pos);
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
        before = Object.create(t);
        before.at = (p: any) => next.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) ?? t.at(p);
        geom = null;
      }
    }
    let boxes = c.boxes;
    const cleanDig = use.length === 0 && dig.length === hits.size && to.support && !next.has(key(to.support)) &&
      (to.support.y === Math.floor(to.y) || next.has(to.x + ',' + Math.floor(to.y) + ',' + to.z) || !t.at({ x: to.x, y: Math.floor(to.y), z: to.z }).isSolidFloor);
    if (!cleanDig) {
      boxes ??= t.transitionBoxes(from, to);
      if (before.surfaceAt(to) !== to.y || boxes.some((box: any) => before.obstacles(box).length)) return null;
    }
    const canFastDry = !inWater && from.medium === 'ground' && cleanDig && intFromY && Number.isInteger(to.y) && !this.entities.entries.size;
    const dryCell = (cx: any, cy: any, cz: any) => {
      if (next.has(cx + ',' + cy + ',' + cz)) return true;
      const b = t.at({ x: cx, y: cy, z: cz });
      return !b.isWater && !b.isPointedDripstone;
    };
    let stairJump: any = false;
    if (motion === 'jump' && !inWater && from.medium === 'ground') {
      if (canFastDry && fromColClear && t.at({ x: from.x, y: from.y - 1, z: from.z }).isSolidFloor && !t.at(from).isSolidFloor &&
          dryCell(from.x, from.y, from.z) && dryCell(from.x, from.y + 1, from.z) && dryCell(from.x, from.y + 2, from.z) &&
          dryCell(to.x, to.y, to.z) && dryCell(to.x, to.y + 1, to.z)) {
        stairJump = { ms: Math.max(450, Math.hypot(to.x - from.x, to.z - from.z) * 1000 / 4.317 + 150), crest: to.y + 0.02, clipped: false };
      } else {
        stairJump = this.jumpWitness(before, from, to);
        if (!stairJump) return null;
      }
    } else if (motion === 'drop') {
      if (canFastDry) {
        if (!dryCell(from.x, from.y, from.z) || !dryCell(from.x, from.y + 1, from.z) ||
            !dryCell(to.x, to.y, to.z) || !dryCell(to.x, from.y, to.z) || !dryCell(to.x, from.y + 1, to.z)) return null;
      } else if (!this.dryDrop(before, from, to)) return null;
    }
    boxes ??= t.transitionBoxes(from, to);
    const kind = dig.length ? 'dig' : 'use', primitive = dig.length
      ? (motion === 'jump' ? 'ClearAndAscend' : dy < -0.6 ? 'ClearAndDescend' : 'ClearAndWalk')
      : 'OpenAndWalk';
    return this.edge(from, to, kind, motion, cost + (stairJump?.ms ?? ms), {
      use,
      dig,
      boxes,
      primitive,
      updates: next,
      stairJump,
      tools,
      hand,
      digTools,
      cutWitness: dig.length && !use.length && !inWater && from.medium === 'ground' && to.medium === 'ground' && to.support,
    });
  },

  lowerShaft(this: any, from: any, t: any) {
    const { spec } = this;
    if (spec.mode !== 'wilderness' || spec.maxDropDown < 1 || from.remainingBreak < 1 ||
        from.medium !== 'ground' || !Number.isInteger(from.y)) return null;
    const pos = offset(from, 0, -1, 0), block = t.at(pos);
    if (!block.isSolidFloor || !block.isFullBlock || !breakable(block) || !this.allowed('dig', pos)) return null;
    const safeDown = evaluateSafeDownwardDig(t, from, { maxDropDown: spec.maxDropDown, allowWater: false });
    if (!safeDown.ok) {
      this.denied(safeDown.reason === 'unloaded' ? 'unloaded' : safeDown.reason === 'write_fence' ? 'write_fence' : 'unsafe_edit', pos);
      return null;
    }
    const updates = new Map([[key(pos), this._airBlock]]);
    const post = t.withChanges(updates), outlet = shaftExit(post, from, (a: any, b: any) => this.entities.blocksSweep(a, b));
    if (!outlet) return null;
    const quote = this.digPrice(t, from, pos, block, from.remainingTools, from.hand);
    if (quote.reason) { this.denied(quote.reason === 'needs_tool' ? 'needs_tool' : 'unsafe_edit', pos); return null; }
    const tail = confirmationTail(this.digConfirmTailMs, 180);
    const admitted = admitDigExpansion({
      terrain: t,
      pose: { ...centeredPose(from), onGround: true, airSupply: this.airSupply, oxygenLevel: this.oxygenLevel },
      targetPos: pos,
      block,
      allowWater: false,
      allowSelfDrop: true,
      corridorCells: [from, pos, outlet],
      costMs: quote.price,
      receiptTailMs: tail,
      airSupply: this.airSupply,
      oxygenLevel: this.oxygenLevel,
      fastDigHit: true,
    });
    if (!admitted.ok) { this.denied(admitted.reason, pos); return null; }
    const support = offset(pos, 0, -1, 0);
    return this.edge(from, { ...pos, support, medium: 'ground' }, 'dig', 'lower_shaft', quote.price + tail + 700, {
      primitive: 'LowerShaft',
      dig: [pos],
      outlet,
      updates,
      cutWitness: support,
      tools: quote.tools,
      hand: quote.hand,
      digTools: quote.item ? new Map([[key(pos), quote.item.name]]) : undefined,
    });
  },
};
