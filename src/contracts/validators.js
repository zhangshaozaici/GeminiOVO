import { ContractError, ERROR_CODES } from './errors.js';

export const MAX_WORLD_COORD = 30_000_000;

export function bad(message) {
  throw new ContractError(ERROR_CODES.BAD_ARGUMENT, message);
}

export function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

export function assertPlainObject(val, name) {
  if (!isPlainObject(val)) bad(`Param "${name}" must be a plain object.`);
}

export function assertBoolean(val, name) {
  if (typeof val !== 'boolean') bad(`Param "${name}" must be a boolean.`);
}

export function assertFiniteNumber(val, name) {
  if (typeof val !== 'number' || !Number.isFinite(val)) bad(`Param "${name}" must be a finite number.`);
}

export function assertSafeInt(val, name) {
  if (typeof val !== 'number' || !Number.isSafeInteger(val)) bad(`Param "${name}" must be an integer.`);
}

export function assertIntRange(val, name, min, max) {
  assertSafeInt(val, name);
  if (val < min || val > max) bad(`Param "${name}" must be an integer in [${min}, ${max}].`);
}

export function assertNumberRange(val, name, min, max) {
  assertFiniteNumber(val, name);
  if (val < min || val > max) bad(`Param "${name}" must be a finite number in [${min}, ${max}].`);
}

export function normalizeRegistryName(val, name) {
  if (typeof val !== 'string') bad(`Param "${name}" must be a registry name string.`);
  const trimmed = val.trim().replace(/^minecraft:/, '');
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(trimmed) || Object.hasOwn(Object.prototype, trimmed)) {
    bad(`Invalid registry name "${val}" for "${name}".`);
  }
  return trimmed;
}

export function assertUsername(val, name = 'username') {
  if (typeof val !== 'string' || val.length < 1 || val.length > 64) {
    bad(`Param "${name}" must be a string of 1..64 characters.`);
  }
  return val;
}

export function normalizeBlockPattern(val, name) {
  if (typeof val !== 'string') bad(`Param "${name}" must be a registry name or #tag string.`);
  const trimmed = val.trim();
  if (trimmed.startsWith('#')) {
    if (!/^#[a-z][a-z0-9_]{0,31}$/.test(trimmed)) bad(`Invalid block tag "${val}" for "${name}".`);
    return trimmed;
  }
  return normalizeRegistryName(trimmed, name);
}

export function assertPropsMap(val, name) {
  assertPlainObject(val, name);
  const entries = Object.entries(val);
  if (entries.length === 0 || entries.length > 16) bad(`Param "${name}" must have 1..16 property filters.`);
  const out = {};
  for (const [k, v] of entries) {
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(k) || Object.hasOwn(Object.prototype, k)) {
      bad(`Invalid property key "${k}" in "${name}".`);
    }
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
      bad(`Property filter "${name}.${k}" must be string, number, or boolean.`);
    }
    if (typeof v === 'number' && !Number.isFinite(v)) bad(`Property filter "${name}.${k}" must be finite.`);
    out[k] = v;
  }
  return out;
}

export function assertIntPos(p, name) {
  assertPlainObject(p, name);
  for (const k of ['x', 'y', 'z']) assertIntRange(p[k], `${name}.${k}`, -MAX_WORLD_COORD, MAX_WORLD_COORD);
  for (const k of Object.keys(p)) if (!['x', 'y', 'z'].includes(k)) bad(`Unexpected field "${k}" on ${name}.`);
  return { x: p.x, y: p.y, z: p.z };
}

export function assertPoint(p, name) {
  assertPlainObject(p, name);
  for (const k of ['x', 'y', 'z']) assertNumberRange(p[k], `${name}.${k}`, -MAX_WORLD_COORD, MAX_WORLD_COORD);
  for (const k of Object.keys(p)) if (!['x', 'y', 'z'].includes(k)) bad(`Unexpected field "${k}" on ${name}.`);
  return { x: p.x, y: p.y, z: p.z };
}

export function assertEnum(val, values, name) {
  if (!values.includes(val)) bad(`Param "${name}" must be one of: ${values.join(', ')}.`);
}

export function rejectUnknownKeys(obj, allowed, label = 'opts') {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) bad(`Unexpected parameter "${k}" in ${label}.`);
  }
}
