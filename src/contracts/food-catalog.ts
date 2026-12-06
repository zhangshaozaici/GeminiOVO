/**
 * Pure ESM MC 1.20.1 (protocol 763) food classification catalogs.
 * Zero external or workspace dependencies; NOT imported by item-catalog.ts.
 */

function freezeSet(values: Iterable<string>): ReadonlySet<string> {
  const readOnly = (): never => {
    throw new TypeError('Food catalog is read-only.');
  };
  return Object.freeze(
    Object.defineProperties(new Set(values), {
      add: { value: readOnly },
      delete: { value: readOnly },
      clear: { value: readOnly },
    }),
  );
}

function stripNamespace(name: unknown): string {
  return typeof name === 'string' ? name.trim().replace(/^minecraft:/, '') : '';
}

export const ALWAYS_EDIBLE_FOODS: ReadonlySet<string> = freezeSet([
  'golden_apple',
  'enchanted_golden_apple',
  'honey_bottle',
]);

export const RISKY_FOODS: ReadonlySet<string> = freezeSet([
  'rotten_flesh',
  'spider_eye',
  'pufferfish',
  'poisonous_potato',
  'chicken',
  'chorus_fruit',
  'suspicious_stew',
]);

export function isAlwaysEdibleFood(name: unknown): boolean {
  const clean = stripNamespace(name);
  return Boolean(clean && ALWAYS_EDIBLE_FOODS.has(clean));
}

export function isRiskyFood(name: unknown): boolean {
  const clean = stripNamespace(name);
  return Boolean(clean && RISKY_FOODS.has(clean));
}
