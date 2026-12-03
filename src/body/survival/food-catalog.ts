function frozenSet(foods: any) {
  const readOnly = () => { throw new TypeError('Food catalog is read-only.'); };
  return Object.freeze(Object.defineProperties(new Set(foods), {
    add: { value: readOnly }, delete: { value: readOnly }, clear: { value: readOnly },
  }));
}

export const ALWAYS_EDIBLE_FOODS = frozenSet(['golden_apple', 'enchanted_golden_apple', 'honey_bottle']);
export const RISKY_FOODS = frozenSet([
  'rotten_flesh', 'spider_eye', 'pufferfish', 'poisonous_potato', 'chicken', 'chorus_fruit', 'suspicious_stew',
]);
