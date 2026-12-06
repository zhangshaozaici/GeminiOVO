// AUTO-GENERATED FROM src/contracts/capabilities.ts. DO NOT EDIT BY HAND. Run `npm run gen:api`.
// Ambient type declarations for the 14 zero-import sandbox playbook & helper JS files.
// Used by tsconfig.playbooks.json (`tsc -p tsconfig.playbooks.json --noEmit`).
// Never imported at runtime; adds 0 bytes to preload budgets.

declare global {
  interface Pos {
    x: number;
    y: number;
    z: number;
  }

  interface Point {
    x: number;
    y: number;
    z: number;
  }

  interface ItemRef {
    epoch: number;
    containerRev: number;
    slot: number;
    itemId: string;
    windowId?: number;
    durability?: number | null;
    enchantSig?: string;
    nbtHash?: string;
  }

  interface PrepStep {
    op: "equip" | "offhand" | "shield" | "aim";
    item?: string;
    slot?: number;
    itemRef?: ItemRef;
    destination?: "hand" | "off-hand" | "offhand" | "head" | "torso" | "legs" | "feet";
    active?: boolean;
    point?: Point;
    pos?: Pos;
    entityId?: number;
  }

  interface PlaybookReceiptBase {
    status?: string;
    effects?: string;
    dispatch?: string;
    reason?: string;
    [key: string]: unknown;
  }

  interface PlaybookInventoryItem {
    name: string;
    count: number;
    slot?: number;
    windowSlot?: number;
    durability?: number | null;
    maxDurability?: number | null;
    enchants?: Record<string, number>;
    itemRef?: ItemRef;
    [key: string]: unknown;
  }

  interface PlaybookBlockSample {
    pos: Pos;
    state?: string;
    block?: string | null;
    name?: string | null;
    properties?: Record<string, unknown>;
    [key: string]: unknown;
  }

  interface PlaybookEntitySample {
    id: number;
    name?: string;
    username?: string;
    type?: string;
    category?: string;
    pos?: Point;
    position?: Point;
    distance?: number;
    health?: number;
    item?: string;
    count?: number;
    [key: string]: unknown;
  }

  interface PlaybookContainerSummary {
    pos: Pos;
    block?: string;
    type?: string;
    title?: string;
    label?: string;
    items?: PlaybookInventoryItem[];
    [key: string]: unknown;
  }

  interface ObserveResult extends PlaybookReceiptBase {
    epoch?: number;
    dimension?: string;
    ultrawarm?: boolean;
    levelId?: string;
    pos?: Point;
    yaw?: number;
    pitch?: number;
    health?: number;
    food?: number;
    onGround?: boolean;
    oxygen?: number;
    isInWater?: boolean;
    inWater?: boolean;
    breathState?: string;
    activeReflex?: Record<string, unknown> | null;
    isInLava?: boolean;
    env?: { dayPhase?: string; weather?: string; biome?: string; light?: number; [key: string]: unknown };
    time?: { timeOfDay?: number; isDay?: boolean; [key: string]: unknown };
    inventory?: PlaybookInventoryItem[];
    emptySlots?: number;
    equipment?: { hand?: PlaybookInventoryItem | null; offhand?: PlaybookInventoryItem | null; head?: PlaybookInventoryItem | null; torso?: PlaybookInventoryItem | null; legs?: PlaybookInventoryItem | null; feet?: PlaybookInventoryItem | null; [key: string]: unknown };
    potionEffects?: Record<string, unknown>[];
    hotbar?: PlaybookInventoryItem[];
    nearby?: PlaybookEntitySample[];
    loadedChunkRadius?: number;
    activeJob?: Record<string, unknown> | null;
    blocks?: PlaybookBlockSample[];
    min?: Pos;
    max?: Pos;
    size?: Pos;
    palette?: unknown[];
    rle?: unknown[];
    complete?: boolean;
    center?: Pos;
    radius?: number;
    grid?: string[];
    legend?: Record<string, string>;
    id?: number;
    type?: string;
    title?: string;
    windowGeneration?: number;
    isPlayerInventory?: boolean;
    slotCount?: number;
    inventoryStart?: number;
    inventoryStateStale?: boolean;
    properties?: Record<string, unknown>;
    containerSlots?: PlaybookInventoryItem[];
    playerSlots?: PlaybookInventoryItem[];
    craftingSlots?: PlaybookInventoryItem[];
    armorSlots?: PlaybookInventoryItem[];
    cursor?: PlaybookInventoryItem | null;
    containers?: PlaybookContainerSummary[];
  }

  interface FindMatch {
    id?: number;
    block?: string;
    name?: string;
    username?: string;
    item?: string;
    type?: string;
    category?: string;
    pos?: Pos;
    center?: Pos;
    samplePos?: Pos;
    count?: number;
    minY?: number;
    maxY?: number;
    distance?: number;
    health?: number;
    properties?: Record<string, unknown>;
    [key: string]: unknown;
  }

  interface RecipeSummary {
    item: string;
    yield: number;
    requiresTable: boolean;
    ingredients: Record<string, number>;
    [key: string]: unknown;
  }

  type FindResult = FindMatch[] & { recipes?: RecipeSummary[] };

  interface WaitResult extends PlaybookReceiptBase {
    waitedMs?: number;
    event?: Record<string, unknown> | null;
  }

  interface LookResult extends PlaybookReceiptBase {
    yaw?: number;
    pitch?: number;
  }

  interface ControlResult extends PlaybookReceiptBase {
    action?: string;
    active?: boolean;
    dismounted?: boolean;
    woke?: boolean;
  }

  interface MoveResult extends PlaybookReceiptBase {
    reached?: boolean;
    pos?: Point;
    distance?: number;
    edits?: Record<string, unknown>;
    diagnosis?: Record<string, unknown>;
    frontier?: Record<string, unknown>;
    retryOn?: string;
    selected?: Record<string, unknown>;
    coveredIds?: string[];
  }

  interface EquipResult extends PlaybookReceiptBase {
    item?: string | null;
    destination?: string;
    equipped?: boolean;
  }

  interface UseResult extends PlaybookReceiptBase {
    confirmed?: boolean;
    observed?: Record<string, unknown>;
    missingEvidence?: string[];
    fencedCells?: Pos[];
    window?: Record<string, unknown>;
    portal?: Record<string, unknown>;
  }

  interface DigResult extends PlaybookReceiptBase {
    pos?: Pos;
    block?: string;
    dug?: boolean;
    broken?: boolean | number;
    obtained?: Record<string, number> | number;
  }

  interface AttackResult extends PlaybookReceiptBase {
    target?: Record<string, unknown> | string;
    hits?: number;
    confirmedHits?: number;
    killed?: boolean;
    killCredit?: boolean;
  }

  interface DropResult extends PlaybookReceiptBase {
    slot?: number;
    item?: string;
    count?: number;
    entityId?: number;
    entityIds?: number[];
    stepAwayPos?: Point;
    steppedAway?: boolean;
  }

  interface WindowResult extends PlaybookReceiptBase {
    action?: string;
    changedSlots?: number[];
    cursor?: PlaybookInventoryItem | null;
    closed?: boolean;
    crafted?: number;
    slots?: PlaybookInventoryItem[];
    zones?: Record<string, unknown>;
    accepts?: Record<string, unknown>;
  }

  interface SayResult extends PlaybookReceiptBase {
    sent?: boolean;
    text?: string;
  }

  interface PlaybookMcApi {
    observe(opts?: { what?: "state"|"blocks"|"scan"|"window"|"box"|"containers"; positions?: Pos[]; radius?: number; origin?: Point; min?: Pos; max?: Pos; includeProps?: boolean }): Promise<ObserveResult>;
    find(opts: { kind: "blocks"|"entities"|"drops"|"recipes"; name?: string; names?: string[]; radius?: number; limit?: number; exposedOnly?: boolean|"open_face"; useTable?: boolean; yMin?: number; yMax?: number; origin?: Point; props?: Record<string, string|number|boolean>; cluster?: boolean; category?: "hostile"|"passive"|"player"; username?: string }): Promise<FindResult>;
    wait(opts?: { durationMs?: number; until?: "block"|"inventory"|"window"|"drop" }): Promise<WaitResult>;
    look(opts: { to?: Point; yaw?: number; pitch?: number; entityId?: number; instant?: boolean }): Promise<LookResult>;
    control(opts: { action: "forward"|"back"|"left"|"right"|"jump"|"sneak"|"sprint"|"dismount"|"wake"; active?: boolean; durationMs?: number }): Promise<ControlResult>;
    move(opts: { to?: Point; near?: Pos; entityId?: number; awayFrom?: Point; work?: { op: "dig"|"use"|"place"; targets: Point[]; reach?: number }; surface?: boolean|{ minY?: number; skyClearance?: number }; level?: { y: number; near?: { x: number; y?: number; z: number }; range?: number }; overland?: { x: number; y?: number; z: number; range?: number }; distance?: number; range?: number; route?: "safe"|"wilderness"; maxBreak?: number; maxPlace?: number; allowParkour?: boolean; allowLongParkour?: boolean; allowBridge?: boolean; allowPillar?: boolean; leash?: { pos: Point; radius: number }; timeoutMs?: number }): Promise<MoveResult>;
    equip(opts: { item?: string; slot?: number; itemRef?: ItemRef; destination?: "hand"|"off-hand"|"offhand"|"head"|"torso"|"legs"|"feet" }): Promise<EquipResult>;
    use(opts: { via: "held"|"block"|"entity"; hand?: "main"|"off"; held?: string; itemRef?: ItemRef; prep?: PrepStep[]; posture?: "stand"|"sneak"; gesture?: "tap"|"hold"|"release"|"cancel"|"fire"; holdMs?: number; aim?: object; want?: object; autoApproach?: boolean; timeoutMs?: number }): Promise<UseResult>;
    dig(opts: { pos: Pos; expectedBlock?: string; requireDrops?: boolean; collect?: boolean; autoApproach?: boolean; timeoutMs?: number }): Promise<DigResult>;
    attack(opts?: { entityId?: number; target?: string; radius?: number; maxHits?: number; timeoutMs?: number; mode?: "melee"|"ranged"|"auto"; itemRef?: ItemRef; prep?: PrepStep[] }): Promise<AttackResult>;
    drop(opts: { slot?: number; item?: string; count?: number; toPlayer?: string; toEntityId?: number; auto?: boolean; stepAway?: boolean; allowKeepItem?: boolean; keepItems?: string[]; avoidHeading?: { x: number; z: number } }): Promise<DropResult>;
    window(opts: { action: "click"|"quickMove"|"move"|"craft"|"close"|"inspect_slots"|"slot_options"|"place_recipe"; slot?: number; from?: number; to?: number; count?: number; button?: "left"|"right"; item?: string; itemRef?: ItemRef; useTable?: boolean; recipe?: (string|null)[]|{ yield: number; cost: Record<string, number> }; windowId?: number; generation?: number }): Promise<WindowResult>;
    say(opts: { text: string }): Promise<SayResult>;
  }

  interface PlaybookTacticalFrame {
    epoch: number;
    dimension: string;
    rev: number;
    [key: string]: unknown;
  }

  interface PlaybookLibApi {
    readonly VERSION: number;
    readonly overridesApplied: readonly string[];
    readonly helpers: Record<string, (...args: unknown[]) => unknown>;
    tactical(): PlaybookTacticalFrame | null;
    list(): readonly string[];
    meta(id: string): Record<string, unknown> | null;
    run(id: string, params?: Record<string, unknown>, opts?: Record<string, unknown>): Promise<Record<string, unknown>>;
  }

  var mc: PlaybookMcApi;
  var lib: PlaybookLibApi;
  var ctx: Record<string, unknown>;
  var params: Record<string, unknown>;
  var __ITEM_CATALOG: Record<string, any>;
  var __SURVIVAL_CATALOGS: Record<string, any>;
  var __BLOCK_CLASSES: Record<string, any>;
  var __PROTOCOL: Record<string, any>;
  var __CORE_HELPERS: Record<string, any>;
  var __BOX_HELPERS: Record<string, any>;
  var __MINING_HELPERS: Record<string, any>;
  var __CONTAINER_HELPERS: Record<string, any>;
  var __CRAFT_HELPERS: Record<string, any>;
  function __GET_TACTICAL(): PlaybookTacticalFrame | null;
}

export {};
