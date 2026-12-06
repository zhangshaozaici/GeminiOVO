export * from './protocol.js';
export * from './errors.js';
export * from './tools.js';
export * from './capabilities.js';
export * from './playbooks.js';
export * from './secret-store.js';
export * from './item-catalog.js';
export * from './item-catalog-extra.js';
export * from './survival-catalogs.js';
export * from './item-nlp.js';
export * from './log-hygiene.js';
export * from './seed-knowledge.js';
export * from './survival-rules.js';
export * from './block-classes.js';
export * from './entity-metadata-1201.js';
export * from './food-catalog.js';
export * from './mission-defaults.js';

import type { Vec3Like, ItemRef, PrepStep } from './validators.js';
export type { Vec3Like, ItemRef, PrepStep };

/**
 * Checks whether an arbitrary point-like value has finite numeric x, y, z fields.
 */
export function isValidPoint(pos: unknown): pos is Vec3Like & Record<string, unknown> {
  if (!pos || typeof pos !== 'object') return false;
  const p = pos as Record<string, unknown>;
  return Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z);
}

/**
 * Formats an integer-floored voxel cell key `x,y,z`, or `null` for invalid points.
 */
export function toCellKey(pos: unknown): string | null {
  if (!isValidPoint(pos)) return null;
  return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

/**
 * Formats a 4x4x4 region key (`dimension|rx,ry,rz` when dimension is present, else `rx,ry,rz`).
 * Accepts either `(dimension, pos)` or 1-arg `(pos)`; returns `null` for invalid points.
 */
export function toRegionKey(dimension: unknown, pos?: unknown): string | null {
  const hasDim = pos !== undefined || typeof dimension !== 'object' || dimension === null;
  const point = hasDim ? pos : dimension;
  if (!isValidPoint(point)) return null;
  const coords = `${Math.floor(point.x / 4)},${Math.floor(point.y / 4)},${Math.floor(point.z / 4)}`;
  if (!hasDim) return coords;
  const dim = typeof dimension === 'string' ? dimension.trim() : '';
  return dim ? `${dim}|${coords}` : coords;
}
