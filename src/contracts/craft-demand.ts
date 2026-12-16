import { dependencyRecipes, type CraftRecipeSpec } from './craft-catalog.js';

export interface CraftMaterialDemand {
  readonly known: boolean;
  readonly item: string;
  readonly requestedCount: number;
  readonly reps: number;
  readonly outputPerCraft: number;
  readonly totalOutput: number;
  readonly requiresTable: boolean;
  readonly ingredients: Record<string, number>;
  readonly recipe: CraftRecipeSpec | null;
}

const EXTRA_DEMAND_RECIPES: Readonly<Record<string, CraftRecipeSpec>> = Object.freeze({
  glass_bottle: { ingredients: { glass: 3 }, requiresTable: true, yield: 3 },
  iron_block: { ingredients: { iron_ingot: 9 }, requiresTable: true, yield: 1 },
  gold_block: { ingredients: { gold_ingot: 9 }, requiresTable: true, yield: 1 },
  copper_block: { ingredients: { copper_ingot: 9 }, requiresTable: true, yield: 1 },
  compass: { ingredients: { iron_ingot: 4, redstone: 1 }, requiresTable: true, yield: 1 },
  clock: { ingredients: { gold_ingot: 4, redstone: 1 }, requiresTable: true, yield: 1 },
  minecart: { ingredients: { iron_ingot: 5 }, requiresTable: true, yield: 1 },
  rail: { ingredients: { iron_ingot: 6, stick: 1 }, requiresTable: true, yield: 16 },
  powered_rail: { ingredients: { gold_ingot: 6, stick: 1, redstone: 1 }, requiresTable: true, yield: 6 },
  hopper: { ingredients: { iron_ingot: 5, chest: 1 }, requiresTable: true, yield: 1 },
  cauldron: { ingredients: { iron_ingot: 7 }, requiresTable: true, yield: 1 },
  anvil: { ingredients: { iron_block: 3, iron_ingot: 4 }, requiresTable: true, yield: 1 },
  piston: { ingredients: { cobblestone: 4, iron_ingot: 1, redstone: 1 }, requiresTable: true, yield: 1 },
  smithing_table: { ingredients: { iron_ingot: 2 }, requiresTable: true, yield: 1 },
  golden_apple: { ingredients: { gold_ingot: 8, apple: 1 }, requiresTable: true, yield: 1 },
  lightning_rod: { ingredients: { copper_ingot: 3 }, requiresTable: true, yield: 1 },
  spyglass: { ingredients: { copper_ingot: 2, amethyst_shard: 1 }, requiresTable: true, yield: 1 },
});

function stripItemPrefix(name: unknown): string {
  return typeof name === 'string' ? name.trim().replace(/^minecraft:/, '') : '';
}

/**
 * Selects the best matching craft recipe given current inventory (minimizing missing ingredients)
 * and computes exact per-ingredient demand using `reps = ceil(need / yield)`.
 */
export function computeCraftMaterialDemand(
  rawItem: string,
  requestedCount = 1,
  bag: Readonly<Record<string, number>> = {},
): CraftMaterialDemand {
  const item = stripItemPrefix(rawItem);
  const count = Math.max(1, Math.floor(Number.isFinite(requestedCount) ? requestedCount : 1));
  const baseRecipes = dependencyRecipes(item, bag);
  const recipes = baseRecipes.length > 0
    ? baseRecipes
    : Object.hasOwn(EXTRA_DEMAND_RECIPES, item)
      ? [EXTRA_DEMAND_RECIPES[item]]
      : [];
  if (recipes.length === 0) {
    return {
      known: false,
      item,
      requestedCount: count,
      reps: 0,
      outputPerCraft: 0,
      totalOutput: 0,
      requiresTable: false,
      ingredients: {},
      recipe: null,
    };
  }
  let best = recipes[0];
  if (recipes.length > 1) {
    let bestMissing = Infinity;
    for (const r of recipes) {
      const reps = Math.ceil(count / Math.max(1, r.yield));
      let missing = 0;
      for (const [ing, units] of Object.entries(r.ingredients)) {
        missing += Math.max(0, units * reps - (bag[ing] ?? 0));
      }
      if (missing < bestMissing) {
        bestMissing = missing;
        best = r;
      }
    }
  }
  const outputPerCraft = Math.max(1, best.yield);
  const reps = Math.ceil(count / outputPerCraft);
  const ingredients: Record<string, number> = {};
  for (const [ing, units] of Object.entries(best.ingredients)) {
    const cleanIng = stripItemPrefix(ing);
    if (cleanIng && units > 0) {
      ingredients[cleanIng] = (ingredients[cleanIng] ?? 0) + units * reps;
    }
  }
  if (item === 'anvil' && (bag.iron_block ?? 0) < (ingredients.iron_block ?? 0)) {
    const missingBlocks = Math.max(0, (ingredients.iron_block ?? 0) - (bag.iron_block ?? 0));
    ingredients.iron_ingot = (ingredients.iron_ingot ?? 0) + missingBlocks * 9;
  }
  return {
    known: true,
    item,
    requestedCount: count,
    reps,
    outputPerCraft,
    totalOutput: outputPerCraft * reps,
    requiresTable: best.requiresTable,
    ingredients,
    recipe: best,
  };
}
