import { edit, eligibleContinuousDry } from './corridor.js';
import { stanceBucket, stanceCenter } from './stance-graph.js';
import {
  computeAirMarginMs,
  estimateTimeToNearestAirMs,
  isPoseSubmerged,
  type AirEscapeViewLike,
  type SubmergedViewLike,
} from '../world/work-quote.js';
import type { NavEdgeLike, StancePos } from './types.js';

export const SEGMENT_EDGES = 32;
export const SEGMENT_CUTS = 6;

export type PrefixStanceLike = StancePos;

export interface PrefixEdgeLike extends StancePos {
  from?: StancePos | null;
  cost?: number;
  motion?: string;
  primitive?: string;
  parkour?: unknown;
  bridge?: unknown;
  foothold?: unknown;
  occupied?: boolean;
  ice?: boolean;
  toBreak?: readonly unknown[];
  toPlace?: readonly unknown[];
  toUse?: readonly unknown[];
  cutWitness?: unknown;
}

const asNavEdge = (e: PrefixEdgeLike): NavEdgeLike => ({ ...e });

export interface PrefixSpecLike {
  maxDropDown: number;
}

export interface PrefixWitness {
  kind: string;
  to?: { x: number; y: number; z: number; medium?: string };
  airMarginMs?: number;
  portal?: string;
  coeff?: number;
  complete?: boolean;
  [key: string]: unknown;
}

export interface PrefixMovesLike {
  terrain?: (SubmergedViewLike & AirEscapeViewLike) | null;
  airSupply?: number | null;
  oxygenLevel?: number | null;
  brakingSafe?(edge: PrefixEdgeLike): boolean;
  landingSafe?(edge: PrefixEdgeLike): boolean;
}

export interface PrefixNodeLike {
  g?: number;
  prefixable?: boolean;
  parent?: PrefixNodeLike | null;
}

export interface PrefixPlanLike {
  path?: readonly PrefixEdgeLike[];
  progressWitness?: PrefixWitness | null;
  safePlacePrefix?: boolean;
  goalKey?: unknown;
}

export interface PrefixSegmentResult<TEdge extends PrefixEdgeLike = PrefixEdgeLike> {
  path: TEdge[];
  safePrefix: boolean;
  safePlacePrefix?: true;
  witness: PrefixWitness;
}

export function isPillarEdge(e: { primitive?: string } | null | undefined): boolean {
  return e?.primitive === 'PillarUp' || e?.primitive === 'DigAndPillar';
}

export function classifyPrefixEdge(p: PrefixEdgeLike, spec: PrefixSpecLike) {
  const dy = p.y - (p.from?.y ?? p.y);
  const natural = p.medium === 'water'
    ? /^(swim_|dive)/.test(p.motion ?? '')
    : p.medium === 'climb'
      ? p.motion === 'climb'
      : Boolean(p.parkour || (dy >= -spec.maxDropDown && dy <= 1.25));
  const dry = !edit(asNavEdge(p)) && !p.bridge && !p.foothold && !p.occupied && !p.ice && natural;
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

export function waterPrefixMargin(
  moves: PrefixMovesLike | null | undefined,
  path: readonly PrefixEdgeLike[] | null | undefined,
  node: PrefixNodeLike | null | undefined
): number | null {
  if (!path?.some((e) => e.medium === 'water')) return null;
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
    const tailSubmerged = tail ? isPoseSubmerged(t, { feet: stanceCenter(tail), eyeHeight: 1.62 }) : false;
    if (!submergedMs && !tailSubmerged) return Infinity;
    const timeToNearestAirMs = tailSubmerged && tail
      ? estimateTimeToNearestAirMs(t, stanceCenter(tail), { eyeHeight: 1.62 })
      : 0;
    return computeAirMarginMs({ airSupply, oxygenLevel, approachMs: submergedMs, expectedMs: 0, receiptTailMs: 0, timeToNearestAirMs });
  }
  return computeAirMarginMs({ airSupply, oxygenLevel, approachMs: node?.g ?? 0, expectedMs: 0, receiptTailMs: 0, timeToNearestAirMs: 0 });
}

export function isAllowedPrefixEditWitness(plan: PrefixPlanLike | null | undefined): boolean {
  const kind = plan?.progressWitness?.kind;
  if (kind === 'witnessed_cut') return true;
  if (plan?.safePlacePrefix === true && (kind === 'witnessed_place' || kind === 'witnessed_cut_place')) return true;
  return false;
}

export function canAdvancePrefix(
  plan: PrefixPlanLike | null | undefined,
  triedExit: (from: PrefixStanceLike | null | undefined, to: PrefixStanceLike, goalKey?: unknown) => boolean,
  edgeHasEdit: (e: PrefixEdgeLike) => boolean
): boolean {
  const tail = plan?.path?.at(-1);
  const witness = plan?.progressWitness;
  return Boolean(
    tail &&
    witness &&
    !plan?.path?.some((e) => triedExit(e.from, e, plan.goalKey)) &&
    (!plan?.path?.some(edgeHasEdit) || isAllowedPrefixEditWitness(plan)) &&
    (!witness.to || !triedExit(tail, witness.to, plan?.goalKey))
  );
}

export interface EvaluatePrefixOptions<
  TEdge extends PrefixEdgeLike = PrefixEdgeLike,
  TNode extends PrefixNodeLike = PrefixNodeLike
> {
  anchored: PrefixStanceLike;
  spec: PrefixSpecLike;
  moves: PrefixMovesLike;
  h: (edge: TEdge) => number;
  startH: number;
  next?: TEdge | null;
  allowSafePlace?: boolean;
  allowClosedCut?: boolean;
  battle?: boolean;
  triedExit?: (from: PrefixStanceLike | null | undefined, to: PrefixStanceLike) => boolean;
  searchPath: (node: TNode) => TEdge[];
}

export function evaluatePrefixSegment<
  TEdge extends PrefixEdgeLike = PrefixEdgeLike,
  TNode extends PrefixNodeLike = PrefixNodeLike
>(
  node: TNode | null | undefined,
  witness: PrefixWitness,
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
  }: EvaluatePrefixOptions<TEdge, TNode>
): PrefixSegmentResult<TEdge> | null {
  if (battle || !node?.prefixable || !node.parent) return null;
  const route = searchPath(node);
  const path: TEdge[] = [];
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
    eligibleContinuousDry(asNavEdge(path.at(-1)!), spec.maxDropDown) &&
    moves.brakingSafe &&
    !moves.brakingSafe(path.at(-1)!)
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
  const to = onward ? { x: onward.x, y: onward.y, z: onward.z, medium: onward.medium } : undefined;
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
      if (onward.bridge || onward.foothold || (edit(asNavEdge(onward)) && !onward.cutWitness && onward.primitive !== 'DigAndPillar')) {
        return null;
      }
      if (!tailProgressed && h(onward) >= startH) return null;
    } else if (!allowClosedCut || !tailProgressed) {
      return null;
    }
    if (tail.medium !== 'ground' || (moves.landingSafe && !moves.landingSafe(tail))) return null;
    witness = { kind: 'witnessed_cut', ...(to && { to }) };
  } else {
    if (witness.kind !== 'portal' && !tailProgressed) return null;
    if (to) witness = { ...witness, to };
  }

  const air = waterPrefixMargin(moves, path, node);
  if (air !== null && air <= 0) return null;
  const finalWitness: PrefixWitness = air !== null
    ? (!hasCuts && !hasPlace
        ? { ...witness, kind: 'water_oxygen', airMarginMs: air }
        : { ...witness, airMarginMs: air })
    : witness;
  return {
    path,
    safePrefix: !hasPlace && !hasCuts && path.every((e) => eligibleContinuousDry(asNavEdge(e), spec.maxDropDown)),
    ...(safePlacePrefix && { safePlacePrefix: true as const }),
    witness: finalWitness,
  };
}

export interface FrontierNode {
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

function insertSortedBounded<T extends FrontierNode>(
  items: T[],
  keys: Set<unknown>,
  allKeys: Set<unknown>,
  node: T,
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

function pruneBucket<T extends FrontierNode>(
  items: T[],
  keys: Set<unknown>,
  allKeys: Set<unknown>,
  isValid: (n: T) => boolean
) {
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

function mergeSortedBuckets<T extends FrontierNode>(a: T[], b: T[]): T[] {
  if (!a.length) return b.slice();
  if (!b.length) return a.slice();
  const out = new Array<T>(a.length + b.length);
  let i = 0, j = 0, k = 0;
  while (i < a.length && j < b.length) {
    out[k++] = compareFrontierNodes(a[i], b[j]) <= 0 ? a[i++] : b[j++];
  }
  while (i < a.length) out[k++] = a[i++];
  while (j < b.length) out[k++] = b[j++];
  return out;
}

export class BoundedFrontierTracker<T extends FrontierNode = FrontierNode> {
  capacity: number;
  dryItems: T[];
  dryKeys: Set<unknown>;
  editItems: T[];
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

  get items(): T[] {
    return mergeSortedBuckets(this.dryItems, this.editItems);
  }

  offer(node: T) {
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

  candidates(isValid: (n: T) => boolean, activeNode: T | null = null, { dryOnly = false } = {}): T[] {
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
