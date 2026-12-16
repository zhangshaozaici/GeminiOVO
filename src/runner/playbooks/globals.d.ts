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
    find(opts: { kind: "blocks"|"entities"|"drops"|"recipes"; name?: string; names?: string[]; radius?: number; limit?: number; exposedOnly?: boolean|"open_face"|"open_air"; useTable?: boolean; yMin?: number; yMax?: number; origin?: Point; props?: Record<string, string|number|boolean>; cluster?: boolean; category?: "hostile"|"passive"|"player"; username?: string }): Promise<FindResult>;
    wait(opts?: { durationMs?: number; until?: "block"|"inventory"|"window"|"drop" }): Promise<WaitResult>;
    look(opts: { to?: Point; yaw?: number; pitch?: number; entityId?: number; instant?: boolean }): Promise<LookResult>;
    control(opts: { action: "forward"|"back"|"left"|"right"|"jump"|"sneak"|"sprint"|"dismount"|"wake"; active?: boolean; durationMs?: number }): Promise<ControlResult>;
    move(opts: { to?: Point; near?: Pos; entityId?: number; awayFrom?: Point; work?: { op: "dig"|"use"|"place"; targets: Point[]; reach?: number; specs?: ({ block?: string; props?: object }|null)[]; jump?: boolean }; surface?: boolean|{ minY?: number; skyClearance?: number }; level?: { y: number; near?: { x: number; y?: number; z: number }; range?: number }; overland?: { x: number; y?: number; z: number; range?: number }; distance?: number; range?: number; route?: "safe"|"wilderness"; maxBreak?: number; maxPlace?: number; allowParkour?: boolean; allowLongParkour?: boolean; allowBridge?: boolean; allowPillar?: boolean; leash?: { pos: Point; radius: number }; timeoutMs?: number }): Promise<MoveResult>;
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

  interface PlaybookReceiptClassification {
    outcome: "unknown" | "paused_by_reflex" | "rejected" | "partial" | "not_sent" | "confirmed";
    isUnknown: boolean;
    isPartial: boolean;
    isNotSent: boolean;
    isRejected: boolean;
    isReflexPause: boolean;
    canContinue: boolean;
  }

  interface PlaybookCropCatalogEntry {
    readonly matureAge?: number;
    readonly seed: string;
    readonly drops: readonly string[];
    readonly support: string;
    readonly fruit?: string;
  }

  interface PlaybookItemCatalog {
    readonly ALL_BED_BLOCKS: readonly string[];
    readonly PICKAXE_TIERS: Readonly<Record<string, number>>;
    readonly TIER_TO_PICKAXE: Readonly<Record<number, string>>;
    readonly BLOCK_REQUIRED_TIER: Readonly<Record<string, number>>;
    readonly ARMOR_SLOT_RANK: Readonly<Record<string, Readonly<Record<string, number>>>>;
    readonly WEAPON_RANK: Readonly<Record<string, number>>;
    readonly DEFAULT_ENCHANT_WEIGHTS: Readonly<Record<string, number>>;
    readonly SAFE_FOODS_RANKED: readonly string[];
    readonly KNOWN_SAFE_FOODS: ReadonlySet<string>;
    readonly MINERAL_CATEGORY_ITEMS: Readonly<Record<string, readonly string[]>>;
    readonly PROTECTED_GEAR_ITEMS: ReadonlySet<string>;
    readonly FUEL_ITEMS_PER_UNIT: Readonly<Record<string, number>>;
    readonly SILK_TOUCH_REQUIRED_BLOCKS: ReadonlySet<string>;
    readonly SILK_TOUCH_PREFERRED_BLOCKS: ReadonlySet<string>;
    readonly FORTUNE_BENEFIT_BLOCKS: ReadonlySet<string>;
    readonly SMELT_COMPATIBILITY?: Readonly<{ ore: readonly string[]; food: readonly string[]; general: readonly string[] }>;
    readonly SMELT_OUTPUT_FOR_INPUT?: Readonly<Record<string, string>>;
    readonly KNOWN_SMELT_OUTPUTS?: ReadonlySet<string>;
    readonly BLOCK_MATCH_GROUPS?: Readonly<Record<string, readonly string[]>>;
    readonly HARVEST_PRODUCT_MAP?: Readonly<Record<string, readonly string[]>>;
    readonly DISPLAY_FAMILY_MAP?: Readonly<Record<string, string>>;
    readonly ITEM_ZH_LABELS?: Readonly<Record<string, string>>;
    pickaxeTier(name: unknown): number;
    requiredPickaxeTier(blockName: unknown): number;
    preferredToolKind(blockName: unknown): 'pickaxe' | 'axe' | 'shovel' | null;
    toolKindTier(name: unknown, kind: 'pickaxe' | 'axe' | 'shovel'): number;
    tierToTool(tier: number, kind?: 'pickaxe' | 'axe' | 'shovel'): string;
    armorSlotFor(name: unknown): "head" | "torso" | "legs" | "feet" | null;
    armorRank(name: unknown): number;
    weaponRank(name: unknown): number;
    isNonStackableItem(name: unknown): boolean;
    maxStackSizeFor(name: unknown): number;
    isSafeFood(name: unknown): boolean;
    isProtectedGearItem(name: unknown): boolean;
    isHighValueDrop(name: unknown): boolean;
    fuelUnitsFor(name: unknown): number;
    isFuelItem(name: unknown): boolean;
    isLogItemName(name: unknown): boolean;
    isWildTreeLogName(name: unknown): boolean;
    prefersSilkTouch(name: unknown): boolean;
    benefitsFromFortune(name: unknown): boolean;
    isOreItemName(name: unknown): boolean;
    smeltCategoryFor?(inputOrOutput: unknown): "ore" | "food" | "general";
    compatibleFurnacesFor?(inputOrOutput: unknown): readonly string[];
    expectedSmeltOutputFor?(inputName: unknown): string | null;
    resolveBlockMatchNames?(name: unknown): string[];
    resolveHarvestProducts?(nameOrList: unknown): string[];
    formatItemZh?(name: unknown): string;
  }

  interface PlaybookLocaleZh {
    readonly ITEM_ZH_LABELS: Readonly<Record<string, string>>;
    readonly RESOURCE_CATEGORY_LABELS_ZH: Readonly<Record<string, string>>;
    formatItemZh(name: unknown): string;
  }

  interface PlaybookSurvivalCatalogs {
    readonly BULK_JUNK_ITEMS: ReadonlySet<string>;
    readonly PREFERRED_FUELS: readonly string[];
    readonly CROP_CATALOG: Readonly<Record<string, PlaybookCropCatalogEntry>>;
    readonly SEED_TO_CROP: Readonly<Record<string, string>>;
    readonly LIVING_CROP_MATURE_AGE: Readonly<Record<string, number>>;
    readonly CROP_HARVEST_SOURCES: Readonly<Record<string, string>>;
    readonly CROP_HARVEST_RESULTS: Readonly<Record<string, readonly string[]>>;
  }

  interface PlaybookBlockClasses {
    readonly TWO_TALL_PLANTS: ReadonlySet<string>;
    readonly REPLACEABLE_BLOCKS: ReadonlySet<string>;
    normalizeBlockName(name: unknown): string;
    isAirBlockName(name: unknown): boolean;
    isWaterBlockName(name: unknown): boolean;
    isLavaBlockName(name: unknown): boolean;
    isFluidBlockName(name: unknown): boolean;
    isFireBlockName(name: unknown): boolean;
    isFallingBlockName(name: unknown): boolean;
    isUnbreakableBlockName(name: unknown): boolean;
    isTwoTallPlantName(name: unknown): boolean;
    isReplaceableBlockName(name: unknown): boolean;
    isWaterloggedState(props: unknown): boolean;
    isWaterBlock(name: unknown, props?: unknown): boolean;
    isBrokenReplacementBlockName(name: unknown): boolean;
  }

  interface PlaybookProtocol {
    classifyReceipt(receipt: unknown): PlaybookReceiptClassification;
  }

  interface PlaybookCoreHelpers {
    getCatalog(): PlaybookItemCatalog;
    createCoreHelpers(mc: PlaybookMcApi, state?: Record<string, unknown>): Record<string, any>;
    [key: string]: unknown;
  }

  interface PlaybookBoxHelpers {
    decodeBox(box: unknown): any;
    dryStances(box: unknown, opts?: Record<string, unknown>): any;
    padColumn(box: unknown, x: number, z: number, opts?: Record<string, unknown>): any;
    probeTerrainWaypoint(mc: PlaybookMcApi, from: Point, to: Point, opts?: Record<string, unknown>): Promise<any>;
  }

  interface PlaybookMiningHelpers {
    isSafeToBreak(box: unknown, pos: Pos, opts?: Record<string, unknown>): any;
    findReachableAir(box: unknown, start: Pos, opts?: Record<string, unknown>): any;
    findPeelChain(box: unknown, target: Pos, opts?: Record<string, unknown>): any;
    quoteWorkSteps(box: unknown, cells: Pos[], opts?: Record<string, unknown>): any;
    isAquaticTarget(names: string | readonly string[]): boolean;
    exposureTier(entry: Record<string, unknown>): number;
    scoreDryFirst(entry: Record<string, unknown>, opts?: Record<string, unknown>): { tier: number; score: number };
    roamFrontier(opts?: Record<string, unknown>): Promise<Record<string, unknown>>;
    probeTerrainWaypoint?: PlaybookBoxHelpers["probeTerrainWaypoint"];
  }

  interface PlaybookContainerHelpers {
    readonly STORAGE_WINDOW_FAMILIES: ReadonlySet<string> | readonly string[];
    isStorageContainerBlock(name: unknown): boolean;
    canonicalChestKey(pos: Pos, partnerPos?: Pos | null): string;
    windowMatchesFamilies(win: unknown, families: unknown): boolean;
    createContainerHelpers(mc: PlaybookMcApi, state: Record<string, unknown>, core: Record<string, any>): Record<string, any>;
  }

  interface PlaybookCraftHelpers {
    dependencyRecipes(item: string, bag: Record<string, number>): Array<{ ingredients: Record<string, number>; requiresTable: boolean; yield: number }>;
    makeCraftPlan(item: string, count: number, inventory: Record<string, number> | undefined, options?: Record<string, unknown>): { steps?: Array<Record<string, any>>; reason?: string };
    createCraftHelpers(mc: PlaybookMcApi, state: Record<string, unknown>, core: Record<string, any>, container?: Record<string, any> | null): Record<string, any>;
  }

  interface PlaybookAcquireHelpers {
    createAcquireHelpers(mc: PlaybookMcApi, state: Record<string, unknown>, core: Record<string, any>, container?: Record<string, any> | null, craft?: Record<string, any> | null): Record<string, any>;
  }

  var mc: PlaybookMcApi;
  var lib: PlaybookLibApi;
  var ctx: Record<string, unknown>;
  var params: Record<string, unknown>;
  var __ITEM_CATALOG: PlaybookItemCatalog;
  var __LOCALE_ZH: PlaybookLocaleZh | undefined;
  var __SURVIVAL_CATALOGS: PlaybookSurvivalCatalogs;
  var __CRAFT_CATALOG: { dependencyRecipes(item: string, bag?: Record<string, number>): Array<{ ingredients: Record<string, number>; requiresTable: boolean; yield: number }>; } | undefined;
  var __BLOCK_CLASSES: PlaybookBlockClasses;
  var __PROTOCOL: PlaybookProtocol;
  var __CORE_HELPERS: PlaybookCoreHelpers;
  var __BOX_HELPERS: PlaybookBoxHelpers | undefined;
  var __MINING_HELPERS: PlaybookMiningHelpers | undefined;
  var __CONTAINER_HELPERS: PlaybookContainerHelpers | undefined;
  var __CRAFT_HELPERS: PlaybookCraftHelpers | undefined;
  var __ACQUIRE_HELPERS: PlaybookAcquireHelpers | undefined;
  function __GET_TACTICAL(): PlaybookTacticalFrame | null;
}

export {};
