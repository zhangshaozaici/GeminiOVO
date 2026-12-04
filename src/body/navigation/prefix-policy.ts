import { edit, eligibleContinuousDry } from './corridor.js';
import { stanceBucket, stanceCenter } from './stance-graph.js';
import { computeAirMarginMs, estimateTimeToNearestAirMs, isPoseSubmerged } from '../world/work-quote.js';

export const SEGMENT_EDGES = 32;
export const SEGMENT_CUTS = 6;

export function isPillarEdge(e: any): boolean {
  return e?.primitive === 'PillarUp' || e?.primitive === 'DigAndPillar';
}

export function classifyPrefixEdge(p: any, spec: any) {
  const dy = p.y - (p.from?.y ?? p.y);
  const natural = p.medium === 'water'
    ? /^(swim_|dive)/.test(p.motion)
    : p.medium === 'climb'
      ? p.motion === 'climb'
      : Boolean(p.parkour || (dy >= -spec.maxDropDown && dy <= 1.25));
  const dry = !edit(p) && !p.bridge && !p.foothold && !p.occupied && !p.ice && natural;
  const safePlace = Boolean(
    (p.bridge || p.primitive === 'PillarUp') &&
    !p.occupied && !p.ice &&
    (p.toPlace?.length ?? 0) > 0 &&
    (p.toBreak?.length ?? 0) === 0
  );
  const controlledCutPlace = Boolean(
    p.primitive === 'DigAndPillar' &&
    !p.occupied && !p.ice &&
    (p.toPlace?.length ?? 0) > 0 &&
    (p.toBreak?.length ?? 0) > 0
  );
  const cutOk = Boolean(p.cutWitness && !p.occupied && !p.ice);
  return {
    dry,
    safePlace,
    controlledCutPlace,
    prefixable: Boolean(dry || cutOk || safePlace || controlledCutPlace),
  };
}

export function waterPrefixMargin(moves: any, path: any, node: any): number | null {
  if (!path?.some((e: any) => e.medium === 'water')) return null;
  const t = moves?.terrain;
  const airSupply = moves?.airSupply ?? null;
  const oxygenLevel = moves?.oxygenLevel ?? null;
  let submergedMs = 0;
  if (t && typeof t.at === 'function' && typeof t.waterSurface === 'function') {
    for (const e of path) {
      if (e.medium === 'water' && isPoseSubmerged(t, { feet: stanceCenter(e), eyeHeight: 1.62 })) {
        submergedMs += (e.cost ?? 340);
      }
    }
    const tail = path.at(-1);
    const tailSubmerged = isPoseSubmerged(t, { feet: stanceCenter(tail), eyeHeight: 1.62 });
    if (!submergedMs && !tailSubmerged) return Infinity;
    const timeToNearestAirMs = tailSubmerged
      ? estimateTimeToNearestAirMs(t, stanceCenter(tail), { eyeHeight: 1.62 })
      : 0;
    return computeAirMarginMs({ airSupply, oxygenLevel, approachMs: submergedMs, expectedMs: 0, receiptTailMs: 0, timeToNearestAirMs });
  }
  return computeAirMarginMs({ airSupply, oxygenLevel, approachMs: node?.g ?? 0, expectedMs: 0, receiptTailMs: 0, timeToNearestAirMs: 0 });
}

export function isAllowedPrefixEditWitness(plan: any): boolean {
  const kind = plan?.progressWitness?.kind;
  if (kind === 'witnessed_cut') return true;
  if (plan?.safePlacePrefix === true && (kind === 'witnessed_place' || kind === 'witnessed_cut_place')) return true;
  return false;
}

export function canAdvancePrefix(plan: any, triedExit: (from: any, to: any, goalKey?: any) => boolean, edgeHasEdit: (e: any) => boolean): boolean {
  const tail = plan?.path?.at(-1);
  const witness = plan?.progressWitness;
  return Boolean(
    tail &&
    witness &&
    !plan.path.some((e: any) => triedExit(e.from, e, plan.goalKey)) &&
    (!plan.path.some(edgeHasEdit) || isAllowedPrefixEditWitness(plan)) &&
    (!witness.to || !triedExit(tail, witness.to, plan.goalKey))
  );
}

export function evaluatePrefixSegment(
  node: any,
  witness: any,
  {
    anchored,
    spec,
    moves,
    h,
    startH,
    next = null,
    allowSafePlace = false,
    allowClosedCut = false,
    battle = false,
    triedExit = () => false,
    searchPath,
  }: Record<string, any>
) {
  if (battle || !node?.prefixable || !node.parent) return null;
  const route = searchPath(node);
  const path: any[] = [];
  const visited = new Set([stanceBucket(anchored)]);
  let cuts = 0;
  for (const e of route) {
    const n = e.toBreak?.length ?? 0;
    if (path.length >= SEGMENT_EDGES || cuts + n > SEGMENT_CUTS) break;
    const id = stanceBucket(e);
    if (visited.has(id) || triedExit(e.from, e)) return null;
    visited.add(id);
    path.push(e);
    cuts += n;
  }
  while (
    path.length &&
    eligibleContinuousDry(path.at(-1), spec.maxDropDown) &&
    moves.brakingSafe &&
    !moves.brakingSafe(path.at(-1))
  ) {
    path.pop();
  }
  const tail = path.at(-1);
  if (!tail) return null;
  const onward = route[path.length] ?? next;
  if (
    onward &&
    (triedExit(onward.from, onward) ||
      path.some((e) => stanceBucket(e) === stanceBucket(onward)) ||
      stanceBucket(onward) === stanceBucket(anchored))
  ) {
    return null;
  }
  const to = onward && { x: onward.x, y: onward.y, z: onward.z, medium: onward.medium };
  const hasCuts = path.some((e) => e.cutWitness || (e.toBreak?.length ?? 0) > 0);
  const hasPlace = path.some((e) => (e.toPlace?.length ?? 0) > 0);
  const tailProgressed = startH <= 0.1 || h(tail) < startH - 0.1;
  let safePlacePrefix = false;

  if (hasCuts && hasPlace) {
    // Allow controlled DigAndPillar or safe cut+place prefixes when explicitly allowed and making net progress.
    const allControlled = path.every(
      (e) =>
        (!e.toBreak?.length && !e.toPlace?.length) ||
        e.primitive === 'DigAndPillar' ||
        e.primitive === 'PillarUp' ||
        e.bridge ||
        Boolean(e.cutWitness)
    );
    if (!allowSafePlace || !allControlled || !tailProgressed) return null;
    if (tail.medium !== 'ground' || (moves.landingSafe && !moves.landingSafe(tail))) return null;
    safePlacePrefix = true;
    witness = { kind: 'witnessed_cut_place', ...(to && { to }) };
  } else if (hasPlace) {
    if (!allowSafePlace) return null;
    if (!tailProgressed) return null;
    if (tail.medium !== 'ground' || (moves.landingSafe && !moves.landingSafe(tail))) return null;
    safePlacePrefix = true;
    witness = { kind: 'witnessed_place', ...(to && { to }) };
  } else if (hasCuts) {
    // Allow closed-node bestSoFarCut (onward === null) when net progress is proven on safe ground.
    if (onward) {
      if (onward.bridge || onward.foothold || (edit(onward) && !onward.cutWitness && onward.primitive !== 'DigAndPillar')) {
        return null;
      }
      if (!tailProgressed && h(onward) >= startH) return null;
    } else if (!allowClosedCut || !tailProgressed) {
      return null;
    }
    if (tail.medium !== 'ground' || (moves.landingSafe && !moves.landingSafe(tail))) return null;
    witness = { kind: 'witnessed_cut', ...(to && { to }) };
  } else if (to) {
    witness = { ...witness, to };
  }

  const air = waterPrefixMargin(moves, path, node);
  if (air !== null && air <= 0) return null;
  const finalWitness = air !== null
    ? (!hasCuts && !hasPlace
        ? { ...witness, kind: 'water_oxygen', airMarginMs: air }
        : { ...witness, airMarginMs: air })
    : witness;
  return {
    path,
    safePrefix: !hasPlace && !hasCuts && path.every((e) => eligibleContinuousDry(e, spec.maxDropDown)),
    ...(safePlacePrefix && { safePlacePrefix: true }),
    witness: finalWitness,
  };
}

interface FrontierNode {
  key: unknown;
  h: number;
  g: number;
  order: number;
  prefixable?: boolean;
  unwritten?: boolean;
  parent?: FrontierNode | null;
}

/**
 * Incremental bounded Top-K frontier tracker eliminating per-slice full-heap scans.
 * Maintains separate bounded sorted arrays for dry vs edit prefixable nodes in O(K) per insert.
 */
const compareFrontierNodes = (a: FrontierNode, b: FrontierNode) => a.h - b.h || a.g - b.g || a.order - b.order;
const isDryFrontierNode = (node: FrontierNode | null) => Boolean(node?.parent?.unwritten ?? node?.unwritten);

function insertSortedBounded(
  items: FrontierNode[],
  keys: Set<unknown>,
  allKeys: Set<unknown>,
  node: FrontierNode,
  capacity: number
) {
  const n = items.length;
  if (n >= capacity) {
    const worst = items[n - 1];
    if (node.h > worst.h || (node.h === worst.h && node.g >= worst.g)) {
      return;
    }
  }
  let idx = n;
  while (idx > 0) {
    const prev = items[idx - 1];
    if (node.h < prev.h || (node.h === prev.h && (node.g < prev.g || (node.g === prev.g && node.order < prev.order)))) {
      idx--;
    } else {
      break;
    }
  }
  items.splice(idx, 0, node);
  keys.add(node.key);
  allKeys.add(node.key);
  if (items.length > capacity) {
    const dropped = items.pop()!;
    keys.delete(dropped.key);
    allKeys.delete(dropped.key);
  }
}

function pruneBucket(items: FrontierNode[], keys: Set<unknown>, allKeys: Set<unknown>, isValid: (n: FrontierNode) => boolean) {
  for (let i = 0; i < items.length;) {
    const node = items[i];
    if (!isValid(node)) {
      keys.delete(node.key);
      allKeys.delete(node.key);
      items.splice(i, 1);
    } else {
      i++;
    }
  }
}

function mergeSortedBuckets(a: FrontierNode[], b: FrontierNode[]) {
  if (!a.length) return b.slice();
  if (!b.length) return a.slice();
  const out = new Array<FrontierNode>(a.length + b.length);
  let i = 0, j = 0, k = 0;
  while (i < a.length && j < b.length) {
    out[k++] = compareFrontierNodes(a[i], b[j]) <= 0 ? a[i++] : b[j++];
  }
  while (i < a.length) out[k++] = a[i++];
  while (j < b.length) out[k++] = b[j++];
  return out;
}

export class BoundedFrontierTracker {
  capacity: number;
  dryItems: FrontierNode[];
  dryKeys: Set<unknown>;
  editItems: FrontierNode[];
  editKeys: Set<unknown>;
  keys: Set<unknown>;

  constructor(capacity = 16) {
    this.capacity = Math.max(4, capacity);
    this.dryItems = [];
    this.dryKeys = new Set();
    this.editItems = [];
    this.editKeys = new Set();
    this.keys = new Set();
  }

  get items(): FrontierNode[] {
    return mergeSortedBuckets(this.dryItems, this.editItems);
  }

  offer(node: FrontierNode) {
    if (!node || !node.prefixable || !node.parent) return;
    if (this.keys.has(node.key)) this.remove(node.key);
    if (isDryFrontierNode(node)) {
      insertSortedBounded(this.dryItems, this.dryKeys, this.keys, node, this.capacity);
    } else {
      insertSortedBounded(this.editItems, this.editKeys, this.keys, node, this.capacity);
    }
  }

  remove(key: unknown) {
    if (!this.keys.has(key)) return;
    this.keys.delete(key);
    if (this.dryKeys.delete(key)) {
      const idx = this.dryItems.findIndex((n) => n.key === key);
      if (idx >= 0) this.dryItems.splice(idx, 1);
    } else if (this.editKeys.delete(key)) {
      const idx = this.editItems.findIndex((n) => n.key === key);
      if (idx >= 0) this.editItems.splice(idx, 1);
    }
  }

  candidates(isValid: (n: FrontierNode) => boolean, activeNode: FrontierNode | null = null, { dryOnly = false } = {}): FrontierNode[] {
    pruneBucket(this.dryItems, this.dryKeys, this.keys, isValid);
    if (!dryOnly) pruneBucket(this.editItems, this.editKeys, this.keys, isValid);
    const out = dryOnly ? this.dryItems.slice() : mergeSortedBuckets(this.dryItems, this.editItems);
    if (
      activeNode &&
      isValid(activeNode) &&
      !this.keys.has(activeNode.key) &&
      (!dryOnly || isDryFrontierNode(activeNode))
    ) {
      out.push(activeNode);
      out.sort(compareFrontierNodes);
    }
    return out;
  }
}
