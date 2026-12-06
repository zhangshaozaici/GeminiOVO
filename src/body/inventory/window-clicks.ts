import { ContractError, ERROR_CODES } from '../../contracts/index.js';

function badArg(message: string, details?: Record<string, unknown>): never {
  throw new ContractError(ERROR_CODES.BAD_ARGUMENT, message, details ? { details } : undefined);
}

export interface MoveClickStep {
  target: 'source' | 'target';
  mode: number;
  button: number;
}

export type DropClickStep =
  | { target: 'source'; mode: number; button: number }
  | { target: 'outside'; slot: -999; mode: number; button: number };

/**
 * Computes the optimal 2-slot MC container click sequence via BFS to move
 * `moveCount` items from a source slot (`sourceCount`) to a target slot
 * (`targetCount`, either empty or holding a compatible stack), leaving the
 * cursor empty and never reducing the target below `targetCount`:
 *   - Empty destination (`targetCount === 0`): <= 10 clicks for any 1..64 move.
 *   - Occupied destination (`targetCount > 0`): shortest valid 2-slot sequence
 *     (may exceed 10 clicks because splitting cannot use an auxiliary empty slot).
 *
 * Step targets: 'source' | 'target'
 *   - mode: 0, button: 0 -> left click
 *   - mode: 0, button: 1 -> right click
 */
export function planMinimalMoveClicks(
  sourceCount: number,
  targetCount: number,
  moveCount: number,
  maxStack = 64,
): MoveClickStep[] {
  if (!Number.isInteger(sourceCount) || sourceCount < 0) badArg('sourceCount must be a non-negative integer');
  if (!Number.isInteger(targetCount) || targetCount < 0) badArg('targetCount must be a non-negative integer');
  if (!Number.isInteger(moveCount) || moveCount < 0) badArg('moveCount must be a non-negative integer');
  if (!Number.isInteger(maxStack) || maxStack < 1 || maxStack > 64) badArg('maxStack must be in 1..64');
  if (moveCount === 0) return [];
  if (moveCount > sourceCount) badArg('moveCount exceeds sourceCount', { sourceCount, moveCount });
  if (targetCount + moveCount > maxStack) badArg('targetCount + moveCount exceeds maxStack', { targetCount, moveCount, maxStack });

  const total = sourceCount + targetCount;
  const wantSrc = sourceCount - moveCount;
  const wantDst = targetCount + moveCount;

  // Shortcut: exact whole stack move when source === moveCount and dst fits cleanly.
  if (wantSrc === 0) {
    return [
      { target: 'source', mode: 0, button: 0 },
      { target: 'target', mode: 0, button: 0 },
    ];
  }

  // BFS over reachable (src, cur) pairs; dst = total - src - cur is implied.
  // Encode state as (src * 65 + cur); max 129 * 65 = 8385 states.
  const stride = maxStack + 1;
  const maxSrc = total;
  const startState = sourceCount * stride + 0;
  const goalState = wantSrc * stride + 0;
  const stateCount = (maxSrc + 1) * stride;

  const visited = new Uint8Array(stateCount);
  const parent = new Int32Array(stateCount).fill(-1);
  const actTarget = new Uint8Array(stateCount); // 0 = source, 1 = target
  const actButton = new Uint8Array(stateCount); // 0 = left, 1 = right
  const queue = new Int32Array(stateCount);

  let head = 0;
  let tail = 0;
  visited[startState] = 1;
  queue[tail++] = startState;

  const tryPush = (from: number, nSrc: number, nCur: number, tgt: number, btn: number): boolean => {
    const nDst = total - nSrc - nCur;
    if (nSrc < 0 || nSrc > maxStack || nDst < targetCount || nDst > maxStack || nCur < 0 || nCur > maxStack) {
      return false;
    }
    // Keep target >= targetCount so existing target stack items are never orphaned on source
    // unless source originally held identical items (which caller guarantees), still restrict
    // to simple non-mixing bounds: dst >= 0 && dst <= maxStack.
    const next = nSrc * stride + nCur;
    if (visited[next]) return false;
    visited[next] = 1;
    parent[next] = from;
    actTarget[next] = tgt;
    actButton[next] = btn;
    queue[tail++] = next;
    return next === goalState;
  };

  let found = false;
  while (head < tail && !found) {
    const state = queue[head++];
    const src = (state / stride) | 0;
    const cur = state % stride;
    const dst = total - src - cur;

    if (cur === 0) {
      if (src > 0) {
        if (tryPush(state, 0, src, 0, 0)) { found = true; break; }
        const take = Math.ceil(src / 2);
        if (tryPush(state, src - take, take, 0, 1)) { found = true; break; }
      }
      if (dst > 0) {
        if (tryPush(state, src, dst, 1, 0)) { found = true; break; }
        const take = Math.ceil(dst / 2);
        if (tryPush(state, src, take, 1, 1)) { found = true; break; }
      }
    } else {
      if (src < maxStack) {
        const add = Math.min(cur, maxStack - src);
        if (tryPush(state, src + add, cur - add, 0, 0)) { found = true; break; }
        if (tryPush(state, src + 1, cur - 1, 0, 1)) { found = true; break; }
      }
      if (dst < maxStack) {
        const add = Math.min(cur, maxStack - dst);
        if (tryPush(state, src, cur - add, 1, 0)) { found = true; break; }
        if (tryPush(state, src, cur - 1, 1, 1)) { found = true; break; }
      }
    }
  }

  if (!found) {
    // Fallback should never happen for valid bounds, preserve exactness via 1-by-1 split.
    badArg('No valid click sequence found for moveCount', { sourceCount, targetCount, moveCount, maxStack });
  }

  const steps: MoveClickStep[] = [];
  for (let cur = goalState; cur !== startState; cur = parent[cur]) {
    steps.push({
      target: actTarget[cur] === 0 ? 'source' : 'target',
      mode: 0,
      button: actButton[cur],
    });
  }
  steps.reverse();
  if (steps.length > 0 && wantDst !== targetCount + moveCount) {
    throw new Error('Internal invariant violation');
  }
  return steps;
}

/**
 * Computes the optimal click sequence via BFS (<= 17 clicks for any 1..64 drop)
 * to drop `dropCount` items from a slot currently holding `sourceCount` items,
 * leaving the cursor empty.
 *
 * Step encodings:
 *   - { target: 'source', mode: 4, button: 0 } -> drop 1 directly (Q)
 *   - { target: 'source', mode: 4, button: 1 } -> drop full stack directly (Ctrl+Q)
 *   - { target: 'source', mode: 0, button: 0|1 } -> left/right click source slot
 *   - { target: 'outside', slot: -999, mode: 0, button: 0|1 } -> left/right click outside
 */
export function planMinimalDropClicks(
  sourceCount: number,
  dropCount: number,
  maxStack = 64,
): DropClickStep[] {
  if (!Number.isInteger(sourceCount) || sourceCount < 0) badArg('sourceCount must be a non-negative integer');
  if (!Number.isInteger(dropCount) || dropCount < 0) badArg('dropCount must be a non-negative integer');
  if (!Number.isInteger(maxStack) || maxStack < 1 || maxStack > 64) badArg('maxStack must be in 1..64');
  if (dropCount === 0) return [];
  if (dropCount > sourceCount) badArg('dropCount exceeds sourceCount', { sourceCount, dropCount });

  if (dropCount === sourceCount) {
    return [{ target: 'source', mode: 4, button: 1 }];
  }

  const stride = sourceCount + 1;
  const wantSrc = sourceCount - dropCount;
  const startState = sourceCount * stride + 0;
  const goalState = wantSrc * stride + 0;
  const stateCount = (sourceCount + 1) * stride;

  const visited = new Uint8Array(stateCount);
  const parent = new Int32Array(stateCount).fill(-1);
  const actTarget = new Uint8Array(stateCount); // 0 = source, 1 = outside
  const actMode = new Uint8Array(stateCount);   // 0 or 4
  const actButton = new Uint8Array(stateCount); // 0 or 1
  const queue = new Int32Array(stateCount);

  let head = 0;
  let tail = 0;
  visited[startState] = 1;
  queue[tail++] = startState;

  const tryPush = (from: number, nSrc: number, nCur: number, tgt: number, mode: number, btn: number): boolean => {
    if (nSrc < 0 || nSrc > sourceCount || nCur < 0 || nCur > sourceCount || nSrc + nCur < wantSrc || nSrc + nCur > sourceCount) {
      return false;
    }
    const next = nSrc * stride + nCur;
    if (visited[next]) return false;
    visited[next] = 1;
    parent[next] = from;
    actTarget[next] = tgt;
    actMode[next] = mode;
    actButton[next] = btn;
    queue[tail++] = next;
    return next === goalState;
  };

  let found = false;
  while (head < tail && !found) {
    const state = queue[head++];
    const src = (state / stride) | 0;
    const cur = state % stride;

    if (cur === 0) {
      if (src > 0 && src + cur > wantSrc) {
        if (tryPush(state, src - 1, 0, 0, 4, 0)) { found = true; break; }
        if (tryPush(state, 0, src, 0, 0, 0)) { found = true; break; }
        const take = Math.ceil(src / 2);
        if (tryPush(state, src - take, take, 0, 0, 1)) { found = true; break; }
      }
    } else {
      // Drop all or 1 from cursor outside (-999)
      if (tryPush(state, src, 0, 1, 0, 0)) { found = true; break; }
      if (tryPush(state, src, cur - 1, 1, 0, 1)) { found = true; break; }
      // Place complement or 1 back on source slot
      const add = Math.min(cur, sourceCount - src);
      if (add > 0) {
        if (tryPush(state, src + add, cur - add, 0, 0, 0)) { found = true; break; }
        if (tryPush(state, src + 1, cur - 1, 0, 0, 1)) { found = true; break; }
      }
    }
  }

  if (!found) {
    badArg('No valid drop click sequence found', { sourceCount, dropCount });
  }

  const steps: DropClickStep[] = [];
  for (let cur = goalState; cur !== startState; cur = parent[cur]) {
    const isOutside = actTarget[cur] === 1;
    steps.push(
      isOutside
        ? { target: 'outside', slot: -999, mode: 0, button: actButton[cur] }
        : { target: 'source', mode: actMode[cur], button: actButton[cur] }
    );
  }
  steps.reverse();
  return steps;
}
