import { cell, key, offset } from './terrain.js';
import { stanceKey } from './stance-graph.js';
import { bridgeCandidates, confirmationTail, scaffoldPrep, stairCap } from './bridging.js';
import type { BridgeMacro, BridgeStackOption, ProvedBridgeMacro } from './bridging.js';
import { admitDigExpansion, breakable } from './dig-admission.js';
import { centeredPose, directions, goalWantsHigher, shoreFoothold, stance } from './route-policy.js';
import type { InitializedMoveState, NavEdgeInstance, NavigationMovementsHost } from './movements-host.js';
import type { RouteStateLike, StancePos, Vec3Like } from './types.js';

export function finishMacro(
  from: StancePos,
  sequence: NavEdgeInstance[],
  fields: Partial<NavEdgeInstance>,
): NavEdgeInstance {
  const cost = sequence.reduce((n, e) => n + e.cost, 0), last = sequence[sequence.length - 1];
  const proto = last ? Object.getPrototypeOf(last) : Object.prototype;
  const out: NavEdgeInstance = Object.create(proto);
  Object.assign(out, last, {
    from: stance(from),
    kind: 'place',
    cost,
    sequence,
    toPlace: sequence.flatMap((e) => e.toPlace),
    affectedCells: sequence.flatMap((e) => e.affectedCells),
    ...fields,
  });
  return out;
}

export function bridgeEdge(
  host: NavigationMovementsHost,
  from: InitializedMoveState,
  macro: ProvedBridgeMacro,
): NavEdgeInstance | null {
  let cursor: InitializedMoveState = from;
  const edges: NavEdgeInstance[] = [];
  const firstSlot = macro.slot;
  const block = host.terrain.describe(macro.material);
  const place = (m: BridgeMacro & { material: string }, pos: Vec3Like, to: StancePos, ms: number): boolean => {
    const motion = m.stage === 'cap' ? 'jump' : 'walk';
    const next = host.edge(cursor, to, 'place', motion, ms, {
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
      next.stairJump = host.jumpWitness(host.terrainFor(next), cursor, to);
      if (!next.stairJump) return false;
    }
    next.bridge = m;
    cursor = next;
    edges.push(next);
    return true;
  };
  if (macro.primitive === 'StairBridge') {
    let cap: ProvedBridgeMacro | null = macro;
    if (macro.stage === 'side') {
      if (!place(macro, macro.cells[0], macro.to, macro.cost + 350)) return null;
      const after = host.stackView(cursor);
      after.bridgeSupply = after.bridgeSupply.filter((s) => s.slot === firstSlot);
      cap = stairCap(after, macro, cursor.remainingBlocks);
      if (!cap) return null;
    }
    if (!place(cap, cap.cells[0], cap.to, cap.cost + 450)) return null;
  } else {
    const prep = scaffoldPrep(host.stackView(from).bridgeSupply.find((s) => s.slot === firstSlot));
    const stepMs = macro.cost - prep + 235;
    for (const [i, pos] of macro.cells.entries()) {
      const step = {
        ...macro,
        from: stance(cursor),
        support: offset(pos, -macro.dx, 0, -macro.dz),
        to: { ...offset(pos, 0, 1, 0), medium: 'ground' as const },
        cells: macro.cells.slice(i),
      };
      if (!place(step, pos, step.to, stepMs + (i === 0 ? prep : 0))) return null;
    }
  }
  if (key(cursor) !== key(macro.outlet)) {
    const out = host.stableOutlet(cursor, macro.outlet);
    if (!out || out.occupied) return null;
    edges.push(out);
  }
  return host.finishMacro(from, edges, { bridge: edges[0].bridge, primitive: macro.primitive, outlet: macro.outlet });
}

export function* shoreEdges(host: NavigationMovementsHost, from: InitializedMoveState): Generator<NavEdgeInstance> {
  const t = host.terrainFor(from);
  const natural = (material: string): boolean => host.spec.mode !== 'safe' || !material.endsWith('_planks');
  const genericCount = from.scaffoldRemaining?.get(null) ?? 0;
  const stack: Pick<BridgeStackOption, 'material' | 'slot' | 'held'> | null =
    host.stackView(from).bridgeSupply.find((s) => natural(s.material)) ??
    (host.scaffold && natural(host.scaffold) && genericCount > 0
      ? { material: host.scaffold, slot: null }
      : null);
  if (!stack) return;
  for (const [dx, dz] of directions) {
    const pos = offset(cell(from), dx, 0, dz);
    const quote = shoreFoothold(t, from, pos, centeredPose(from), {
      airSupply: host.airSupply,
      oxygenLevel: host.oxygenLevel,
      receiptMs: confirmationTail(host.placeConfirmTailMs, 250),
      prepMs: scaffoldPrep(stack),
    });
    if (!quote || !host.allowed('place', pos)) continue;
    const placed = t.describe(stack.material);
    if (!placed.isSolidFloor || placed.maxY !== 1) continue;
    const edge = host.edge(from, quote.to, 'place', 'jump', quote.cost, {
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
}

export function* construction(
  host: NavigationMovementsHost,
  from: InitializedMoveState,
  canOutlet: (p: StancePos) => boolean = () => true,
  { bridge = true, pillar = true }: { bridge?: boolean; pillar?: boolean } = {},
): Generator<NavEdgeInstance | null> {
  const view = host.stackView(from);
  if (bridge && host.spec.allowBridge !== false) {
    if (host.confirmedBase && stanceKey(from) === stanceKey(host.confirmedBase.from)) {
      const cap = stairCap(view, host.confirmedBase, from.remainingBlocks);
      if (cap && canOutlet(cap.outlet)) yield host.bridgeEdge(from, cap);
    }
    for (const b of bridgeCandidates(view, from, canOutlet, { cooperative: true })) {
      yield b ? host.bridgeEdge(from, b) : null;
    }
  }
  if (pillar && host.spec.allowPillar !== false) {
    const ascent = host.verticalAscentEdge(from);
    if (ascent) yield ascent;
  }
}

export function verticalAscentEdge(host: NavigationMovementsHost, label: RouteStateLike): NavEdgeInstance | null {
  if (host.spec.mode !== 'wilderness' || host.spec.allowPillar === false) return null;
  const from = host.initial(label);
  if (from.medium !== 'ground' || !Number.isInteger(from.y) || !(from.remainingBlocks >= 1)) return null;
  const t = host.terrainFor(from), p = cell(from);
  const below = t.at({ x: p.x, y: p.y - 1, z: p.z });
  if (!below.loaded || below.fenced || !below.isSolidFloor || below.maxY !== 1 ||
      below.isIce || below.isHazard || below.isWater) return null;
  const cur = t.at(p);
  if (!cur.loaded || cur.fenced || cur.isHazard || cur.isWater || cur.isPointedDripstone ||
      !(cur.isAir || cur.isReplaceable)) return null;
  const top = { x: p.x, y: p.y + 1, z: p.z, medium: 'ground' as const };
  if (host.entities.occupies(p) || host.entities.occupies(top, p)) return null;
  if (!host.allowed('place', p, cur.isAir === true, { allowReplaceable: true, isTargetReplaceable: cur.isReplaceable === true })) return null;
  const wantHigher = goalWantsHigher(host.goal, from, t);
  if (!wantHigher && !directions.some(([dx, dz]) => {
    const nx = p.x + dx, nz = p.z + dz;
    const b1 = t.at({ x: nx, y: p.y + 1, z: nz }), b0 = t.at({ x: nx, y: p.y, z: nz });
    if (!b1.loaded || b1.fenced || b1.shapes.length > 0) return true;
    if (!b0.loaded || b0.fenced || b0.maxY > 1.25) return true;
    const highSurf = t.surfaceAt({ x: nx, y: p.y + 2, z: nz });
    return highSurf !== null && highSurf > p.y + 1.25;
  })) return null;
  const above1 = t.at({ x: p.x, y: p.y + 1, z: p.z });
  if (!above1.loaded) { host.denied('unloaded', { x: p.x, y: p.y + 1, z: p.z }, from); return null; }
  if (above1.fenced) { host.denied('write_fence', { x: p.x, y: p.y + 1, z: p.z }); return null; }
  if (above1.isWater || above1.isHazard || above1.isPointedDripstone) return null;
  const above2 = { x: p.x, y: p.y + 2, z: p.z }, b2 = t.at(above2);
  if (!b2.loaded) { host.denied('unloaded', above2, from); return null; }
  if (b2.fenced) { host.denied('write_fence', above2); return null; }
  const bodyHits = t.obstacles(t.bodyBox(p, p.y + 1.05));
  if (bodyHits.some((h) => h.pos.y !== above2.y)) return null;
  const view = host.stackView(from), candidates = view.bridgeSupply;
  const fallback: BridgeStackOption[] = host.scaffold && from.scaffoldRemaining?.has(null)
    ? [{ material: host.scaffold, slot: null, count: from.scaffoldRemaining.get(null) ?? 0, held: from.hand === 'block:null' }]
    : [];
  const stacks = [...candidates, ...fallback].filter((s) => s.count >= 1);
  if (!stacks.length) {
    const canClimbSomewhere = wantHigher || directions.some(([dx, dz]) => {
      const y = t.surfaceAt({ x: p.x + dx, y: p.y + 1, z: p.z + dz });
      return y !== null && y > p.y + 0.5 && y <= p.y + 2;
    });
    if (canClimbSomewhere) host.denied('missing_scaffold', top);
    return null;
  }
  const stack = stacks.find((s) => s.held) ?? stacks.find((s) => s.slot != null && s.slot >= 36) ?? stacks[0];
  const block = t.describe(stack.material);
  if (!block.isSolidFloor || block.maxY !== 1 || block.isIce || block.isHazard || block.isWater) return null;
  const placeTail = Math.min(400, confirmationTail(host.placeConfirmTailMs, 250));
  const prep = scaffoldPrep(stack);
  const overheadClear = !b2.isWater && !b2.isHazard && !b2.isPointedDripstone && !bodyHits.length;
  if (overheadClear) {
    return host.edge(from, top, 'place', 'settle', 350 + placeTail + prep, {
      place: [p],
      primitive: 'PillarUp',
      material: stack.material,
      updates: new Map([[key(p), block]]),
      stackSlot: stack.slot,
      hand: 'block:' + stack.slot,
    });
  }
  if (from.remainingBreak < 1) { host.denied('edit_budget', above2); return null; }
  if (from.changes?.has(key(above2))) return null;
  if (!breakable(b2)) { host.denied('no_path', above2); return null; }
  if (!host.allowed('dig', above2)) return null;
  const quote = host.digPrice(t, from, above2, b2, from.remainingTools, from.hand);
  if (!quote || quote.reason !== undefined) {
    host.denied(quote?.reason === 'too_slow' ? 'unsafe_edit' : 'needs_tool', above2);
    return null;
  }
  const digTail = confirmationTail(host.digConfirmTailMs, 180);
  const admitted = admitDigExpansion({
    terrain: t,
    pose: { ...centeredPose(from), onGround: true, airSupply: host.airSupply, oxygenLevel: host.oxygenLevel },
    targetPos: above2,
    block: b2,
    allowWater: false,
    requireAirPocket: true,
    corridorCells: [from, top],
    costMs: quote.price,
    receiptTailMs: digTail,
    airSupply: host.airSupply,
    oxygenLevel: host.oxygenLevel,
    fastDigHit: Boolean(b2.isFullBlock && !above1.shapes?.length && !cur.shapes?.length),
  });
  if (!admitted.ok) {
    if (admitted.reason !== 'no_pose') host.denied(admitted.reason, above2);
    return null;
  }
  const air = host._airBlock ?? t.describe('air');
  const digTools = quote.item ? new Map([[key(above2), quote.item.name]]) : undefined;
  return host.edge(from, top, 'place', 'settle', 350 + placeTail + prep + quote.price + digTail + 100, {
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
}
