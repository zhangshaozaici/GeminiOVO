/**
 * Domain subpath barrel for MC 1.20.1 survival catalogs, block/item/food/entity metadata,
 * smelting tables, survival rules, seed knowledge, and Chinese locale labels.
 */
export * from './item-catalog.js';
export * from './item-catalog-extra.js';
export * from './smelt-catalog.js';
export * from './craft-catalog.js';
export * from './craft-demand.js';
export * from './survival-catalogs.js';
import * as craftCatalog from './craft-catalog.js';

// Register host-side craft catalog global for direct JS playbook helper imports outside ShadowRealm.
if (typeof globalThis !== 'undefined' && !Object.hasOwn(globalThis, '__CRAFT_CATALOG')) {
  Object.defineProperty(globalThis, '__CRAFT_CATALOG', {
    value: Object.freeze({ ...craftCatalog }),
    enumerable: false,
    configurable: false,
    writable: false,
  });
}
export * from './item-nlp.js';
export * from './survival-rules.js';
export * from './block-classes.js';
export * from './entity-metadata-1201.js';
export * from './food-catalog.js';
export * from './mission-defaults.js';
export * from './locale/zh-CN.js';
