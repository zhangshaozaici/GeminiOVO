import * as itemCatalog from '../../contracts/item-catalog.js';
import * as blockClasses from '../../contracts/block-classes.js';
import { classifyReceipt } from '../../contracts/protocol.js';
import * as boxHelpersMod from './box-helpers.js';
import * as containerHelpersMod from './container-helpers.js';
import * as craftHelpersMod from './craft-helpers.js';

function defineGlobal(name, mod) {
  if (globalThis[name] === undefined) {
    Object.defineProperty(globalThis, name, {
      value: Object.freeze({ ...mod }),
      enumerable: false,
      configurable: false,
      writable: false,
    });
  }
}

defineGlobal('__ITEM_CATALOG', itemCatalog);
defineGlobal('__PROTOCOL', { classifyReceipt });
defineGlobal('__BOX_HELPERS', boxHelpersMod);
defineGlobal('__BLOCK_CLASSES', blockClasses);
const miningHelpersMod = await import('./mining-helpers.js');
defineGlobal('__MINING_HELPERS', miningHelpersMod);
defineGlobal('__CORE_HELPERS', await import('./core-helpers.js'));
defineGlobal('__CONTAINER_HELPERS', containerHelpersMod);
defineGlobal('__CRAFT_HELPERS', craftHelpersMod);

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
  import('./helpers.js'),
  import('./survey.js'),
  import('./gather.js'),
  import('./travel.js'),
  import('./transfer.js'),
  import('./sustain.js'),
  import('./produce.js'),
  import('./place.js'),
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
