// Ambient augmentations for Mineflayer / Prismarine runtime packages used in src/body/.
// Keeps third-party gaps isolated without polluting global types.

declare module 'prismarine-item' {
  const createItem: (version: string) => any;
  export default createItem;
}

declare module 'prismarine-physics' {
  export const Physics: any;
  export const PlayerState: any;
}

declare module 'prismarine-entity' {
  const createEntity: (version: string) => any;
  export default createEntity;
}
