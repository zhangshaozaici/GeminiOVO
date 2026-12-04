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

  interface PlaybookLibApi {
    readonly VERSION: number;
    readonly overridesApplied: readonly string[];
    readonly helpers: Record<string, any>;
    tactical(): { epoch: number; dimension: string; rev: number; [key: string]: any } | null;
    list(): readonly string[];
    meta(id: string): Record<string, any> | null;
    run(id: string, params?: Record<string, any>, opts?: Record<string, any>): Promise<any>;
  }

  var mc: PlaybookMcApi;
  var lib: PlaybookLibApi;
  var ctx: Record<string, any>;
  var params: Record<string, any>;
  var __ITEM_CATALOG: Record<string, any>;
  var __SURVIVAL_CATALOGS: Record<string, any>;
  var __BLOCK_CLASSES: Record<string, any>;
  var __PROTOCOL: Record<string, any>;
  var __CORE_HELPERS: Record<string, any>;
  var __BOX_HELPERS: Record<string, any>;
  var __MINING_HELPERS: Record<string, any>;
  var __CONTAINER_HELPERS: Record<string, any>;
  var __CRAFT_HELPERS: Record<string, any>;
  function __GET_TACTICAL(): { epoch: number; dimension: string; rev: number; [key: string]: any } | null;
}

export {};
