import * as itemCatalog from '../../contracts/item-catalog.js';
import * as itemCatalogExtra from '../../contracts/item-catalog-extra.js';
import * as smeltCatalog from '../../contracts/smelt-catalog.js';
import * as craftCatalog from '../../contracts/craft-catalog.js';
import * as localeZh from '../../contracts/locale/zh-CN.js';
import * as survivalCatalogs from '../../contracts/survival-catalogs.js';
import * as blockClasses from '../../contracts/block-classes.js';
import { classifyReceipt } from '../../contracts/protocol.js';
import * as acquireHelpersMod from './acquire-helpers.js';
// @ts-expect-error zero-import sandbox playbook JS module
import * as boxHelpersMod from './box-helpers.js';
// @ts-expect-error zero-import sandbox playbook JS module
import * as containerHelpersMod from './container-helpers.js';
// @ts-expect-error zero-import sandbox playbook JS module
import * as craftHelpersMod from './craft-helpers.js';

function defineGlobal(name: string, mod: Record<string, unknown>): void {
  const g = globalThis as Record<string, unknown>;
  if (g[name] === undefined) {
    Object.defineProperty(globalThis, name, {
      value: Object.freeze({ ...mod }),
      enumerable: false,
      configurable: false,
      writable: false,
    });
  }
}

defineGlobal('__LOCALE_ZH', localeZh);
defineGlobal('__ITEM_CATALOG', {
  ...itemCatalog,
  ...itemCatalogExtra,
  ...smeltCatalog,
  ITEM_ZH_LABELS: localeZh.ITEM_ZH_LABELS,
  formatItemZh: localeZh.formatItemZh,
});
defineGlobal('__SURVIVAL_CATALOGS', survivalCatalogs);
defineGlobal('__CRAFT_CATALOG', craftCatalog);
defineGlobal('__PROTOCOL', { classifyReceipt });
defineGlobal('__BOX_HELPERS', boxHelpersMod);
defineGlobal('__BLOCK_CLASSES', blockClasses);
// @ts-expect-error zero-import sandbox playbook JS module
const miningHelpersMod = await import('./mining-helpers.js');
defineGlobal('__MINING_HELPERS', miningHelpersMod);
// @ts-expect-error zero-import sandbox playbook JS module
defineGlobal('__CORE_HELPERS', await import('./core-helpers.js'));
defineGlobal('__CONTAINER_HELPERS', containerHelpersMod);
defineGlobal('__CRAFT_HELPERS', craftHelpersMod);
defineGlobal('__ACQUIRE_HELPERS', acquireHelpersMod);

const [
  helpersMod,
  survey,
  gather,
  travel,
  transfer,
  sustain,
  produce,
  place,
  tend,
] = await Promise.all([
  // @ts-expect-error zero-import sandbox playbook JS module
  import('./helpers.js'),
  // @ts-expect-error zero-import sandbox playbook JS module
  import('./survey.js'),
  // @ts-expect-error zero-import sandbox playbook JS module
  import('./gather.js'),
  // @ts-expect-error zero-import sandbox playbook JS module
  import('./travel.js'),
  // @ts-expect-error zero-import sandbox playbook JS module
  import('./transfer.js'),
  // @ts-expect-error zero-import sandbox playbook JS module
  import('./sustain.js'),
  // @ts-expect-error zero-import sandbox playbook JS module
  import('./produce.js'),
  // @ts-expect-error zero-import sandbox playbook JS module
  import('./place.js'),
  // @ts-expect-error zero-import sandbox playbook JS module
  import('./tend.js'),
]);

export const BUILTIN_PLAYBOOK_IDS = Object.freeze([
  'survey',
  'gather',
  'travel',
  'transfer',
  'sustain',
  'produce',
  'place',
  'tend',
]);

export const PLAYBOOK_MODULES = Object.freeze({
  survey,
  gather,
  travel,
  transfer,
  sustain,
  produce,
  place,
  tend,
});

export const {
  HELPER_META,
  createHelpers,
  getCatalog,
} = helpersMod;

export const { decodeBox } = boxHelpersMod;
export const {
  findPeelChain,
  findReachableAir,
  isSafeToBreak,
} = miningHelpersMod;
