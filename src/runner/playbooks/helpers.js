export const HELPER_META = Object.freeze({
  id: 'helpers',
  version: 1,
});

export function getCatalog() {
  return globalThis.__CORE_HELPERS.getCatalog();
}

export function createHelpers(mc, state = {}) {
  const core = globalThis.__CORE_HELPERS.createCoreHelpers(mc, state);
  const container = globalThis.__CONTAINER_HELPERS?.createContainerHelpers(mc, state, core);
  const craft = globalThis.__CRAFT_HELPERS?.createCraftHelpers(mc, state, core, container);
  const acquire = globalThis.__ACQUIRE_HELPERS?.createAcquireHelpers(mc, state, core, container, craft);
  const bh = globalThis.__BOX_HELPERS, mh = globalThis.__MINING_HELPERS;

  const helpersObj = {
    get catalog() { return getCatalog(); },
    getCatalog,
    ...(bh && {
      decodeBox: bh.decodeBox,
      dryStances: bh.dryStances,
      padColumn: bh.padColumn,
    }),
    ...(mh && {
      isSafeToBreak: mh.isSafeToBreak,
      findReachableAir: mh.findReachableAir,
      findPeelChain: mh.findPeelChain,
      quoteWorkSteps: mh.quoteWorkSteps,
    }),
    ...core,
    ...container,
    ...craft,
    ...acquire,
    get SAFE_FOODS() { return core.SAFE_FOODS; },
  };
  return Object.freeze(helpersObj);
}
