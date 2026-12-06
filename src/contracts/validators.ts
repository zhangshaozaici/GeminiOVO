import { ContractError, ERROR_CODES } from './errors.js';

export const MAX_WORLD_COORD = 30_000_000;

export interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

export interface ItemRef {
  epoch: number;
  containerRev: number;
  slot: number;
  itemId: string;
  windowId?: number;
  durability?: number | null;
  enchantSig?: string;
  nbtHash?: string;
}

export interface PrepStep {
  op: 'equip' | 'offhand' | 'shield' | 'aim';
  item?: string;
  slot?: number;
  itemRef?: ItemRef;
  destination?: 'hand' | 'off-hand' | 'head' | 'torso' | 'legs' | 'feet';
  active?: boolean;
  point?: Vec3Like;
  pos?: Vec3Like;
  entityId?: number;
}

export function bad(message: string): never {
  throw new ContractError(ERROR_CODES.BAD_ARGUMENT, message);
}

export function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

export function assertPlainObject(val: unknown, name: string): asserts val is Record<string, unknown> {
  if (!isPlainObject(val)) bad(`Param "${name}" must be a plain object.`);
}

export function assertBoolean(val: unknown, name: string): asserts val is boolean {
  if (typeof val !== 'boolean') bad(`Param "${name}" must be a boolean.`);
}

export function assertFiniteNumber(val: unknown, name: string): asserts val is number {
  if (typeof val !== 'number' || !Number.isFinite(val)) bad(`Param "${name}" must be a finite number.`);
}

export function assertSafeInt(val: unknown, name: string): asserts val is number {
  if (typeof val !== 'number' || !Number.isSafeInteger(val)) bad(`Param "${name}" must be an integer.`);
}

export function assertIntRange(val: unknown, name: string, min: number, max: number): asserts val is number {
  assertSafeInt(val, name);
  if (val < min || val > max) bad(`Param "${name}" must be an integer in [${min}, ${max}].`);
}

export function assertNumberRange(val: unknown, name: string, min: number, max: number): asserts val is number {
  assertFiniteNumber(val, name);
  if (val < min || val > max) bad(`Param "${name}" must be a finite number in [${min}, ${max}].`);
}

export function normalizeRegistryName(val: unknown, name: string): string {
  if (typeof val !== 'string') bad(`Param "${name}" must be a registry name string.`);
  const trimmed = val.trim().replace(/^minecraft:/, '');
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(trimmed) || Object.hasOwn(Object.prototype, trimmed)) {
    bad(`Invalid registry name "${val}" for "${name}".`);
  }
  return trimmed;
}

export function assertUsername(val: unknown, name = 'username'): string {
  if (typeof val !== 'string' || val.length < 1 || val.length > 64) {
    bad(`Param "${name}" must be a string of 1..64 characters.`);
  }
  return val;
}

export function normalizeBlockPattern(val: unknown, name: string): string {
  if (typeof val !== 'string') bad(`Param "${name}" must be a registry name or #tag string.`);
  const trimmed = val.trim();
  if (trimmed.startsWith('#')) {
    if (!/^#[a-z][a-z0-9_]{0,31}$/.test(trimmed)) bad(`Invalid block tag "${val}" for "${name}".`);
    return trimmed;
  }
  return normalizeRegistryName(trimmed, name);
}

export function assertPropsMap(val: unknown, name: string): Record<string, string | number | boolean> {
  assertPlainObject(val, name);
  const entries = Object.entries(val);
  if (entries.length === 0 || entries.length > 16) bad(`Param "${name}" must have 1..16 property filters.`);
  const out: Record<string, string | number | boolean> = {};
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

export function assertIntPos(p: unknown, name: string): Vec3Like {
  assertPlainObject(p, name);
  const x = p.x, y = p.y, z = p.z;
  assertIntRange(x, `${name}.x`, -MAX_WORLD_COORD, MAX_WORLD_COORD);
  assertIntRange(y, `${name}.y`, -MAX_WORLD_COORD, MAX_WORLD_COORD);
  assertIntRange(z, `${name}.z`, -MAX_WORLD_COORD, MAX_WORLD_COORD);
  for (const k of Object.keys(p)) if (!['x', 'y', 'z'].includes(k)) bad(`Unexpected field "${k}" on ${name}.`);
  return { x, y, z };
}

export function assertPoint(p: unknown, name: string): Vec3Like {
  assertPlainObject(p, name);
  const x = p.x, y = p.y, z = p.z;
  assertNumberRange(x, `${name}.x`, -MAX_WORLD_COORD, MAX_WORLD_COORD);
  assertNumberRange(y, `${name}.y`, -MAX_WORLD_COORD, MAX_WORLD_COORD);
  assertNumberRange(z, `${name}.z`, -MAX_WORLD_COORD, MAX_WORLD_COORD);
  for (const k of Object.keys(p)) if (!['x', 'y', 'z'].includes(k)) bad(`Unexpected field "${k}" on ${name}.`);
  return { x, y, z };
}

export function assertEnum<T>(val: unknown, values: readonly T[], name: string): asserts val is T {
  if (!values.includes(val as T)) bad(`Param "${name}" must be one of: ${values.join(', ')}.`);
}

export function rejectUnknownKeys(obj: Record<string, unknown>, allowed: readonly string[], label = 'opts'): void {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) bad(`Unexpected parameter "${k}" in ${label}.`);
  }
}

export function assertItemRef(val: unknown, name = 'itemRef'): ItemRef {
  assertPlainObject(val, name);
  rejectUnknownKeys(val, ['epoch', 'containerRev', 'windowId', 'slot', 'itemId', 'durability', 'enchantSig', 'nbtHash'], name);
  assertIntRange(val.epoch, `${name}.epoch`, 0, 2147483647);
  assertIntRange(val.containerRev, `${name}.containerRev`, 0, 2147483647);
  assertIntRange(val.slot, `${name}.slot`, 0, 90);
  const itemId = normalizeRegistryName(val.itemId, `${name}.itemId`);
  const out: ItemRef = {
    epoch: val.epoch,
    containerRev: val.containerRev,
    slot: val.slot,
    itemId,
  };
  if (val.windowId !== undefined) {
    assertIntRange(val.windowId, `${name}.windowId`, 0, 2147483647);
    out.windowId = val.windowId;
  }
  if (val.durability !== undefined && val.durability !== null) {
    assertIntRange(val.durability, `${name}.durability`, 0, 100000);
    out.durability = val.durability;
  } else if (val.durability === null) {
    out.durability = null;
  }
  if (val.enchantSig !== undefined) {
    if (typeof val.enchantSig !== 'string' || val.enchantSig.length > 256) {
      bad(`Param "${name}.enchantSig" must be a string (<=256 chars).`);
    }
    out.enchantSig = val.enchantSig;
  }
  if (val.nbtHash !== undefined) {
    if (typeof val.nbtHash !== 'string' || val.nbtHash.length > 64) {
      bad(`Param "${name}.nbtHash" must be a string (<=64 chars).`);
    }
    out.nbtHash = val.nbtHash;
  }
  return out;
}

export function assertPrepSteps(val: unknown, name = 'prep'): PrepStep[] {
  const list = Array.isArray(val) ? val : [val];
  if (list.length < 1 || list.length > 4) {
    bad(`Param "${name}" must contain 1..4 checkpointed prep steps.`);
  }
  return list.map((raw, idx) => {
    const label = `${name}[${idx}]`;
    assertPlainObject(raw, label);
    rejectUnknownKeys(raw, ['op', 'item', 'slot', 'itemRef', 'destination', 'active', 'point', 'pos', 'entityId'], label);
    assertEnum(raw.op, ['equip', 'offhand', 'shield', 'aim'] as const, `${label}.op`);
    const step: PrepStep = { op: raw.op };
    if (raw.op === 'equip' || raw.op === 'offhand') {
      if (raw.item === undefined && raw.slot === undefined && raw.itemRef === undefined) {
        bad(`Step "${label}" requires item, slot, or itemRef.`);
      }
      if (raw.item !== undefined) step.item = normalizeRegistryName(raw.item, `${label}.item`);
      if (raw.slot !== undefined) {
        assertIntRange(raw.slot, `${label}.slot`, 0, 45);
        step.slot = raw.slot;
      }
      if (raw.itemRef !== undefined) step.itemRef = assertItemRef(raw.itemRef, `${label}.itemRef`);
      if (raw.destination !== undefined) {
        const dest = raw.destination === 'offhand' ? 'off-hand' : raw.destination;
        assertEnum(dest, ['hand', 'off-hand', 'head', 'torso', 'legs', 'feet'] as const, `${label}.destination`);
        step.destination = dest;
      } else if (raw.op === 'offhand') {
        step.destination = 'off-hand';
      }
    } else if (raw.op === 'shield') {
      const active = raw.active === undefined ? true : raw.active;
      assertBoolean(active, `${label}.active`);
      step.active = active;
    } else if (raw.op === 'aim') {
      if (raw.point !== undefined) step.point = assertPoint(raw.point, `${label}.point`);
      if (raw.pos !== undefined) step.pos = assertIntPos(raw.pos, `${label}.pos`);
      if (raw.entityId !== undefined) {
        assertIntRange(raw.entityId, `${label}.entityId`, 1, 2147483647);
        step.entityId = raw.entityId;
      }
      if (step.point === undefined && step.pos === undefined && step.entityId === undefined) {
        bad(`Step "${label}" requires point, pos, or entityId.`);
      }
    }
    return step;
  });
}
