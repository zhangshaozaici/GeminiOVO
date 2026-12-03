import { cell, key, offset } from './terrain.js';
import { stanceKey } from './stance-graph.js';
import { bridgeCandidates, confirmationTail, scaffoldPrep, stairCap } from './bridging.js';
import { admitDigExpansion, breakable } from './dig-admission.js';
import { centeredPose, directions, goalWantsHigher, shoreFoothold, stance } from './route-policy.js';

export const verticalMoveMethods = {
  finishMacro(this: any, from: any, sequence: any, fields: any) {
    const cost = sequence.reduce((n: any, e: any) => n + e.cost, 0), last = sequence.at(-1);
    return {
      ...last,
      from: stance(from),
      kind: 'place',
      cost,
      sequence,
      toPlace: sequence.flatMap((e: any) => e.toPlace),
      affectedCells: sequence.flatMap((e: any) => e.affectedCells),
      ...fields,
    };
  },

  bridgeEdge(this: any, from: any, macro: any) {
    let cursor = from;
    const edges: any[] = [], firstSlot = macro.slot, block = this.terrain.describe(macro.material);
    const place = (m: any, pos: any, to: any, ms: any) => {
      const motion = m.stage === 'cap' ? 'jump' : 'walk';
      const next = this.edge(cursor, to, 'place', motion, ms, {
        place: [pos],
        primitive: m.primitive,
        outlet: m.outlet,
        material: m.material,
        updates: new Map([[key(pos), block]]),
        stackSlot: firstSlot,
        hand: 'block:' + firstSlot,
      });
      if (!next) return false;
      if (m.stage === 'cap') {
        next.stairJump = this.jumpWitness(this.terrainFor(next), cursor, to);
        if (!next.stairJump) return false;
      }
      cursor = { ...next, bridge: m };
      edges.push(cursor);
      return true;
    };
    if (macro.primitive === 'StairBridge') {
      let cap = macro;
      if (macro.stage === 'side') {
        if (!place(macro, macro.cells[0], macro.to, macro.cost + 350)) return null;
        const after = this.stackView(cursor);
        after.bridgeSupply = after.bridgeSupply.filter((s: any) => s.slot === firstSlot);
        cap = stairCap(after, macro, cursor.remainingBlocks);
        if (!cap) return null;
      }
      if (!place(cap, cap.cells[0], cap.to, cap.cost + 450)) return null;
    } else {
      const prep = scaffoldPrep(this.stackView(from).bridgeSupply.find((s: any) => s.slot === firstSlot));
      const stepMs = macro.cost - prep + 235;
      for (const [i, pos] of macro.cells.entries()) {
        const step = {
          ...macro,
          from: stance(cursor),
          support: offset(pos, -macro.dx, 0, -macro.dz),
          to: { ...offset(pos, 0, 1, 0), medium: 'ground' },
          cells: macro.cells.slice(i),
        };
        if (!place(step, pos, step.to, stepMs + (i === 0 ? prep : 0))) return null;
      }
    }
    if (key(cursor) !== key(macro.outlet)) {
      const out = this.stableOutlet(cursor, macro.outlet);
      if (!out || out.occupied) return null;
      edges.push(out);
    }
    return this.finishMacro(from, edges, { bridge: edges[0].bridge, primitive: macro.primitive, outlet: macro.outlet });
  },

  *shoreEdges(this: any, from: any) {
    const t = this.terrainFor(from);
    const natural = (material: any) => this.spec.mode !== 'safe' || !material.endsWith('_planks');
    const stack = this.stackView(from).bridgeSupply.find((s: any) => natural(s.material)) ??
      (this.scaffold && natural(this.scaffold) && from.scaffoldRemaining?.get(null) > 0
        ? { material: this.scaffold, slot: null } : null);
    if (!stack) return;
    for (const [dx, dz] of directions) {
      const pos = offset(cell(from), dx, 0, dz);
      const quote = shoreFoothold(t, from, pos, centeredPose(from), {
        airSupply: this.airSupply,
        oxygenLevel: this.oxygenLevel,
        receiptMs: confirmationTail(this.placeConfirmTailMs, 250),
        prepMs: scaffoldPrep(stack),
      });
      if (!quote || !this.allowed('place', pos)) continue;
      const placed = t.describe(stack.material);
      if (!placed.isSolidFloor || placed.maxY !== 1) continue;
      const edge = this.edge(from, quote.to, 'place', 'jump', quote.cost, {
        place: [pos],
        material: stack.material,
        foothold: { pos, support: quote.hit.support },
        outlet: quote.bank,
        primitive: 'ShoreFoothold',
        updates: new Map([[key(pos), placed]]),
        stackSlot: stack.slot,
        hand: 'block:' + stack.slot,
      });
      if (edge) yield edge;
    }
  },

  *construction(this: any, from: any, canOutlet: (p: any) => boolean = () => true, { bridge = true, pillar = true }: Record<string, any> = {}) {
    const view = this.stackView(from);
    if (bridge && this.spec.allowBridge !== false) {
      if (this.confirmedBase && stanceKey(from) === stanceKey(this.confirmedBase.from)) {
        const cap = stairCap(view, this.confirmedBase, from.remainingBlocks);
        if (cap && canOutlet(cap.outlet)) yield this.bridgeEdge(from, cap);
      }
      for (const b of bridgeCandidates(view, from, canOutlet, { cooperative: true })) yield b && this.bridgeEdge(from, b);
    }
    if (pillar && this.spec.allowPillar !== false) {
      const ascent = this.verticalAscentEdge(from);
      if (ascent) yield ascent;
    }
  },

  verticalAscentEdge(this: any, label: any) {
    if (this.spec.mode !== 'wilderness' || this.spec.allowPillar === false) return null;
    const from = this.initial(label);
    if (from.medium !== 'ground' || !Number.isInteger(from.y) || !(from.remainingBlocks >= 1)) return null;
    const t = this.terrainFor(from), p = cell(from);
    const below = t.at({ x: p.x, y: p.y - 1, z: p.z });
    if (!below.loaded || below.fenced || !below.isSolidFloor || below.maxY !== 1 ||
        below.isIce || below.isHazard || below.isWater) return null;
    const cur = t.at(p);
    if (!cur.loaded || cur.fenced || cur.isHazard || cur.isWater || cur.isPointedDripstone ||
        !(cur.isAir || cur.isReplaceable)) return null;
    const top = { x: p.x, y: p.y + 1, z: p.z, medium: 'ground' };
    if (this.entities.occupies(p) || this.entities.occupies(top, p)) return null;
    if (!this.allowed('place', p, cur.isAir === true, { allowReplaceable: true, isTargetReplaceable: cur.isReplaceable === true })) return null;
    const wantHigher = goalWantsHigher(this.goal, from, t);
    if (!wantHigher && !directions.some(([dx, dz]) => {
      const nx = p.x + dx, nz = p.z + dz;
      const b1 = t.at({ x: nx, y: p.y + 1, z: nz }), b0 = t.at({ x: nx, y: p.y, z: nz });
      if (!b1.loaded || b1.fenced || b1.shapes.length > 0) return true;
      if (!b0.loaded || b0.fenced || b0.maxY > 1.25) return true;
      const highSurf = t.surfaceAt({ x: nx, y: p.y + 2, z: nz });
      return highSurf !== null && highSurf > p.y + 1.25;
    })) return null;
    const above1 = t.at({ x: p.x, y: p.y + 1, z: p.z });
    if (!above1.loaded) { this.denied('unloaded', { x: p.x, y: p.y + 1, z: p.z }, from); return null; }
    if (above1.fenced) { this.denied('write_fence', { x: p.x, y: p.y + 1, z: p.z }); return null; }
    if (above1.isWater || above1.isHazard || above1.isPointedDripstone) return null;
    const above2 = { x: p.x, y: p.y + 2, z: p.z }, b2 = t.at(above2);
    if (!b2.loaded) { this.denied('unloaded', above2, from); return null; }
    if (b2.fenced) { this.denied('write_fence', above2); return null; }
    const bodyHits = t.obstacles(t.bodyBox(p, p.y + 1.05));
    if (bodyHits.some((h: any) => h.pos.y !== above2.y)) return null;
    const view = this.stackView(from), candidates = view.bridgeSupply;
    const fallback = this.scaffold && from.scaffoldRemaining?.has(null)
      ? [{ material: this.scaffold, slot: null, count: from.scaffoldRemaining.get(null), held: from.hand === 'block:null' }]
      : [];
    const stacks = [...candidates, ...fallback].filter((s: any) => s.count >= 1);
    if (!stacks.length) {
      const canClimbSomewhere = wantHigher || directions.some(([dx, dz]) => {
        const y = t.surfaceAt({ x: p.x + dx, y: p.y + 1, z: p.z + dz });
        return y !== null && y > p.y + 0.5 && y <= p.y + 2;
      });
      if (canClimbSomewhere) this.denied('missing_scaffold', top);
      return null;
    }
    const stack = stacks.find((s: any) => s.held) ?? stacks.find((s: any) => s.slot >= 36) ?? stacks[0];
    const block = t.describe(stack.material);
    if (!block.isSolidFloor || block.maxY !== 1 || block.isIce || block.isHazard || block.isWater) return null;
    const placeTail = Math.min(400, confirmationTail(this.placeConfirmTailMs, 250));
    const prep = scaffoldPrep(stack);
    const overheadClear = !b2.isWater && !b2.isHazard && !b2.isPointedDripstone && !bodyHits.length;
    if (overheadClear) {
      return this.edge(from, top, 'place', 'settle', 350 + placeTail + prep, {
        place: [p],
        primitive: 'PillarUp',
        material: stack.material,
        updates: new Map([[key(p), block]]),
        stackSlot: stack.slot,
        hand: 'block:' + stack.slot,
      });
    }
    if (from.remainingBreak < 1) { this.denied('edit_budget', above2); return null; }
    if (from.changes?.has(key(above2))) return null;
    if (!breakable(b2)) { this.denied('no_path', above2); return null; }
    if (!this.allowed('dig', above2)) return null;
    const quote = this.digPrice(t, from, above2, b2, from.remainingTools, from.hand);
    if (!quote || quote.reason) {
      this.denied(quote?.reason === 'too_slow' ? 'unsafe_edit' : 'needs_tool', above2);
      return null;
    }
    const digTail = confirmationTail(this.digConfirmTailMs, 180);
    const admitted = admitDigExpansion({
      terrain: t,
      pose: { ...centeredPose(from), onGround: true, airSupply: this.airSupply, oxygenLevel: this.oxygenLevel },
      targetPos: above2,
      block: b2,
      allowWater: false,
      requireAirPocket: true,
      corridorCells: [from, top],
      costMs: quote.price,
      receiptTailMs: digTail,
      airSupply: this.airSupply,
      oxygenLevel: this.oxygenLevel,
      fastDigHit: Boolean(b2.isFullBlock && !above1.shapes?.length && !cur.shapes?.length),
    });
    if (!admitted.ok) {
      if (admitted.reason !== 'no_pose') this.denied(admitted.reason, above2);
      return null;
    }
    const air = this._airBlock ?? t.describe('air');
    const digTools = quote.item ? new Map([[key(above2), quote.item.name]]) : undefined;
    return this.edge(from, top, 'place', 'settle', 350 + placeTail + prep + quote.price + digTail + 100, {
      dig: [above2],
      place: [p],
      primitive: 'DigAndPillar',
      material: stack.material,
      updates: new Map([[key(above2), air], [key(p), block]]),
      stackSlot: stack.slot,
      hand: 'block:' + stack.slot,
      tools: quote.tools,
      digTools,
    });
  },
};
