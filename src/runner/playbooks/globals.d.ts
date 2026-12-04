// Ambient type declarations for the 14 zero-import sandbox playbook & helper JS files.
// Used by tsconfig.playbooks.json (`tsc -p tsconfig.playbooks.json --noEmit`).
// Never imported at runtime; adds 0 bytes to preload budgets.

declare global {
  interface PlaybookMcApi {
    observe(opts?: Record<string, any>): Promise<any>;
    find(opts: Record<string, any>): Promise<any>;
    wait(opts?: Record<string, any>): Promise<any>;
    look(opts: Record<string, any>): Promise<any>;
    control(opts: Record<string, any>): Promise<any>;
    move(opts: Record<string, any>): Promise<any>;
    equip(opts: Record<string, any>): Promise<any>;
    use(opts: Record<string, any>): Promise<any>;
    dig(opts: Record<string, any>): Promise<any>;
    attack(opts: Record<string, any>): Promise<any>;
    drop(opts: Record<string, any>): Promise<any>;
    window(opts: Record<string, any>): Promise<any>;
    say(opts: Record<string, any>): Promise<any>;
  }

  const mc: PlaybookMcApi;
  const lib: Record<string, any>;
  const ctx: Record<string, any>;
  const params: Record<string, any>;
  const __ITEM_CATALOG: Record<string, any>;
  const __SURVIVAL_CATALOGS: Record<string, any>;
  const __BLOCK_CLASSES: Record<string, any>;
  const __PROTOCOL: Record<string, any>;
  const __CORE_HELPERS: Record<string, any>;
  const __BOX_HELPERS: Record<string, any>;
  const __MINING_HELPERS: Record<string, any>;
  const __CONTAINER_HELPERS: Record<string, any>;
  const __CRAFT_HELPERS: Record<string, any>;
  function __GET_TACTICAL(): { epoch: number; dimension: string; rev: number; [key: string]: any } | null;
}

export {};
