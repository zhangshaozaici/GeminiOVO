/**
 * Pure ESM single-source survival catalogs (junk, preferred fuels, crops) for MC 1.20.1.
 * Zero external or workspace dependencies so runner preloads can inline it on demand.
 */

function deepFreezeObj<T>(obj: T): T {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const val of Object.values(obj as Record<string, unknown>)) deepFreezeObj(val);
  }
  return obj;
}

function freezeSet<T = string>(values: Iterable<T>): ReadonlySet<T> {
  const readOnly = () => { throw new TypeError('Catalog set is read-only.'); };
  return Object.freeze(Object.defineProperties(new Set(values), {
    add: { value: readOnly }, delete: { value: readOnly }, clear: { value: readOnly },
  }));
}

export interface CropCatalogEntry {
  readonly matureAge?: number;
  readonly seed: string;
  readonly drops: readonly string[];
  readonly support: string;
  readonly fruit?: string;
}

const w = (s: string): string[] => s.trim().split(/\s+/);
const kv = (s: string): Record<string, string> => Object.fromEntries(w(s).map((p) => p.split(':')));

/**
 * Single-source bulk discardable / low-value terrain junk items shared by capacity & playbooks.
 */
export const BULK_JUNK_ITEMS = freezeSet(w('dirt cobblestone cobbled_deepslate netherrack gravel andesite diorite granite tuff rotten_flesh sand deepslate'));

/**
 * Ranked preferred survival furnace fuels shared by smelting playbooks.
 */
export const PREFERRED_FUELS: readonly string[] = Object.freeze(w('coal charcoal coal_block dried_kelp_block blaze_rod oak_planks spruce_planks birch_planks jungle_planks acacia_planks dark_oak_planks mangrove_planks cherry_planks bamboo_planks stick'));

/**
 * Single-source MC 1.20.1 crop catalog shared by placement-spec and tend/gather playbooks.
 */
export const CROP_CATALOG: Readonly<Record<string, CropCatalogEntry>> = deepFreezeObj({
  wheat: { matureAge: 7, seed: 'wheat_seeds', drops: ['wheat', 'wheat_seeds'], support: 'farmland' },
  carrots: { matureAge: 7, seed: 'carrot', drops: ['carrot'], support: 'farmland' },
  potatoes: { matureAge: 7, seed: 'potato', drops: ['potato', 'poisonous_potato'], support: 'farmland' },
  beetroots: { matureAge: 3, seed: 'beetroot_seeds', drops: ['beetroot', 'beetroot_seeds'], support: 'farmland' },
  nether_wart: { matureAge: 3, seed: 'nether_wart', drops: ['nether_wart'], support: 'soul_sand' },
  sugar_cane: { seed: 'sugar_cane', drops: ['sugar_cane'], support: 'riverbank' },
  pumpkin_stem: { seed: 'pumpkin_seeds', drops: ['pumpkin'], support: 'farmland', fruit: 'pumpkin' },
  melon_stem: { seed: 'melon_seeds', drops: ['melon_slice'], support: 'farmland', fruit: 'melon' },
  torchflower_crop: { matureAge: 1, seed: 'torchflower_seeds', drops: ['torchflower'], support: 'farmland' },
  pitcher_crop: { matureAge: 4, seed: 'pitcher_pod', drops: ['pitcher_plant'], support: 'farmland' },
  cocoa: { matureAge: 2, seed: 'cocoa_beans', drops: ['cocoa_beans'], support: 'jungle_log' },
  sweet_berry_bush: { matureAge: 3, seed: 'sweet_berries', drops: ['sweet_berries'], support: 'dirt' },
});

export const SEED_TO_CROP: Readonly<Record<string, string>> = Object.freeze(
  kv('wheat_seeds:wheat carrot:carrots potato:potatoes beetroot_seeds:beetroots beetroot:beetroots nether_wart:nether_wart pumpkin:pumpkin_stem pumpkin_seeds:pumpkin_stem melon:melon_stem melon_seeds:melon_stem torchflower_seeds:torchflower_crop pitcher_pod:pitcher_crop cocoa_beans:cocoa sweet_berries:sweet_berry_bush')
);

export const LIVING_CROP_MATURE_AGE: Readonly<Record<string, number>> = Object.freeze(
  Object.fromEntries(
    Object.entries(CROP_CATALOG)
      .filter((entry): entry is [string, CropCatalogEntry & { readonly matureAge: number }] => typeof entry[1].matureAge === 'number')
      .map(([block, spec]) => [block, spec.matureAge])
  )
);

export const CROP_HARVEST_SOURCES: Readonly<Record<string, string>> = Object.freeze(
  kv('carrot:carrots potato:potatoes beetroot:beetroots beetroot_seeds:beetroots')
);

export const CROP_HARVEST_RESULTS: Readonly<Record<string, readonly string[]>> = deepFreezeObj({
  carrots: ['carrot'],
  potatoes: ['potato'],
  beetroots: ['beetroot', 'beetroot_seeds'],
});
