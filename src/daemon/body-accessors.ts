import { isValidPoint } from '../contracts/index.js';

/**
 * Narrow, exception-safe readers over a BodyPort instance.
 * Shared across DaemonCore and its composed sub-controllers without creating cross-controller edges.
 */
export function safeBodyPos(body: any): { x: number; y: number; z: number } | null {
  try {
    const p = body?.snapshot?.()?.pos;
    return isValidPoint(p) ? { x: p.x, y: p.y, z: p.z } : null;
  } catch {
    return null;
  }
}

export function safeBodyDimension(body: any): string | null {
  try {
    const d = body?.dimension?.() ?? body?.snapshot?.()?.dimension;
    return typeof d === 'string' && d.trim() ? d.trim() : null;
  } catch {
    return null;
  }
}

export function safeHandItem(body: any): any {
  try {
    return body?.snapshot?.()?.equipment?.hand ?? null;
  } catch {
    return null;
  }
}

export function safeSectionRev(body: any): number {
  try {
    const wq = typeof body?.worldQuery === 'function' ? body.worldQuery() : body?.worldQuery;
    return Number.isFinite(wq?.sectionRev) ? wq.sectionRev : 0;
  } catch {
    return 0;
  }
}
