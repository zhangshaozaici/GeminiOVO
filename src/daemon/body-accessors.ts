import { isValidPoint } from '../contracts/index.js';
import type { DaemonBodyPortLike, ItemStackLike, Point3 } from './types.js';

/**
 * Narrow, exception-safe readers over a BodyPort instance.
 * Shared across DaemonCore and its composed sub-controllers without creating cross-controller edges.
 */
export function safeBodyPos(body: DaemonBodyPortLike | null | undefined): Point3 | null {
  try {
    const p = body?.snapshot?.()?.pos;
    return isValidPoint(p) ? { x: p.x, y: p.y, z: p.z } : null;
  } catch {
    return null;
  }
}

export function safeBodyDimension(body: DaemonBodyPortLike | null | undefined): string | null {
  try {
    const d = body?.dimension?.() ?? body?.snapshot?.()?.dimension;
    return typeof d === 'string' && d.trim() ? d.trim() : null;
  } catch {
    return null;
  }
}

export function safeHandItem(body: DaemonBodyPortLike | null | undefined): ItemStackLike | null {
  try {
    return body?.snapshot?.()?.equipment?.hand ?? null;
  } catch {
    return null;
  }
}

export function safeSectionRev(body: DaemonBodyPortLike | null | undefined): number {
  try {
    const wq = typeof body?.worldQuery === 'function' ? body.worldQuery() : body?.worldQuery;
    const rev = wq?.sectionRev;
    return typeof rev === 'number' && Number.isFinite(rev) ? rev : 0;
  } catch {
    return 0;
  }
}
