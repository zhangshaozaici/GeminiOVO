import { ContractError, ERROR_CODES as E } from '../../contracts/index.js';
import { NavigationStop, doorUseCells, type Executor, type ExecutorEdgeLike } from './executor.js';
import type { BlockPolicyLike } from './types.js';

export function policyRevisionOf(policy: BlockPolicyLike | null | undefined): number {
  const rev = policy?.revision;
  return typeof rev === 'number' && Number.isFinite(rev) ? rev : 0;
}

export function isZoneDeniedError(err: unknown): boolean {
  if (err instanceof NavigationStop && err.reason === 'zone_denied') return true;
  if (err instanceof ContractError && (err.code === E.PROTECTED_REGION || err.code === E.POLICY_DENIED)) {
    return true;
  }
  return false;
}

export function verifyNavEdgeAuthorization(
  ex: Executor,
  edge: ExecutorEdgeLike,
): { ok: true } | { ok: false; reason: 'zone_denied' | 'edit_budget' } {
  const toUse = edge.toUse ?? [];
  const toBreak = edge.toBreak ?? [];
  const toPlace = edge.bridge?.cells ?? (edge.foothold ? [edge.foothold.pos] : (edge.toPlace ?? []));
  if (toBreak.length && ex.edits.broken + toBreak.length > ex.spec.maxBreak) {
    return { ok: false, reason: 'edit_budget' };
  }
  if (toPlace.length && ex.edits.placed + toPlace.length > ex.spec.maxPlace) {
    return { ok: false, reason: 'edit_budget' };
  }
  try {
    for (const pos of toUse) {
      const parts = doorUseCells(ex.t, pos);
      if (parts) {
        for (const part of parts) ex.authorize('use', part.pos);
      } else {
        ex.authorize('use', pos);
      }
    }
    for (const pos of toBreak) {
      ex.authorize('dig', pos);
    }
    for (const pos of toPlace) {
      ex.authorize('place', pos, {
        allowReplaceable: !edge.bridge && !edge.foothold,
        foothold: Boolean(edge.foothold),
      });
    }
  } catch (err: unknown) {
    if (isZoneDeniedError(err)) return { ok: false, reason: 'zone_denied' };
    throw err;
  }
  return { ok: true };
}

export function recheckPlannedPathAuthorization(
  ex: Executor,
  path: readonly ExecutorEdgeLike[],
  fromIndex = 0,
): { ok: true } | { ok: false; reason: 'zone_denied' | 'edit_budget' } {
  for (let i = Math.max(0, fromIndex); i < path.length; i++) {
    const edge = path[i];
    if (!edge.bridge && !edge.foothold && !edge.toUse?.length && !edge.toBreak?.length && !edge.toPlace?.length) {
      continue;
    }
    const verdict = verifyNavEdgeAuthorization(ex, edge);
    if (!verdict.ok) return verdict;
  }
  return { ok: true };
}
