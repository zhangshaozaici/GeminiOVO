import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONTRACTS_DIST = resolve(ROOT, 'dist/contracts/index.js');
if (!existsSync(CONTRACTS_DIST)) {
  throw new Error(`Missing build output (${CONTRACTS_DIST}). 请先运行 npm run build`);
}
const {
  API_VERSION,
  PROTOCOL_VERSION,
  LIMITS,
  MCP_TOOLS,
  CAPABILITY_DOMAINS,
  SCRIPT_CAPABILITIES,
  PLAYBOOK_CATALOG,
  ERROR_CODES,
} = await import(pathToFileURL(CONTRACTS_DIST).href);
const DIRECTORY = resolve(ROOT, 'plugin/skills/play-minecraft/references');
const notice = '<!-- AUTO-GENERATED FROM src/contracts/. DO NOT EDIT BY HAND. Run `npm run gen:api`. -->';
const DOMAIN_META = Object.freeze({
  sense: {
    purpose: 'Observe state, blocks, entities, drops, recipes, and chat',
    example: 'mc.observe({ what: "state" })',
  },
  move: {
    purpose: 'Camera aim, keyboard controls, and movement',
    example: 'mc.move({ to: { x: 4, y: 64, z: 2 }, route: "safe" })',
  },
  act: {
    purpose: 'Right-click use, block digging, and melee/ranged attack',
    example: 'mc.use({ via: "held", held: "water_bucket", aim: { pos: { x: 2, y: 64, z: 0 } } })',
  },
  items: {
    purpose: 'Equipment, window slots/crafting, and item drops',
    example: 'mc.window({ action: "craft", item: "oak_planks", count: 2 })',
  },
});
const domains = CAPABILITY_DOMAINS.map((name) => {
  const meta = DOMAIN_META[name];
  if (!meta) throw new Error(`Missing domain metadata in gen-api-docs.mjs for "${name}".`);
  return [name, meta.purpose, meta.example];
});
export const API_DOC_FILES = Object.freeze(['playbooks-index.md', 'api-index.md', ...domains.map(([name]) => name + '.md'), 'api.md']);
export const PLAYBOOKS_GLOBALS_DTS_REL = 'src/runner/playbooks/globals.d.ts';

function slugifyHeading(text) {
  return text
    .replace(/`/g, '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9 _-]/g, '')
    .replace(/\s+/g, '-');
}

function formatMcMethodSignature(cap) {
  const sig = cap.signature.startsWith('mc.') ? cap.signature.slice(3) : cap.signature;
  if (cap.id === 'mc.equip') {
    return sig.replace(
      'destination?: "hand"|"off-hand"|"head"|"torso"|"legs"|"feet"',
      'destination?: "hand"|"off-hand"|"offhand"|"head"|"torso"|"legs"|"feet"'
    );
  }
  if (cap.id === 'mc.window') {
    return sig.replace(
      'recipe?: (string|null)[]',
      'recipe?: (string|null)[]|{ yield: number; cost: Record<string, number> }'
    );
  }
  return sig;
}

export function renderPlaybooksGlobalsDts() {
  const mcMethods = SCRIPT_CAPABILITIES.map((cap) => `    ${formatMcMethodSignature(cap)};`);
  return [
    '// AUTO-GENERATED FROM src/contracts/capabilities.ts. DO NOT EDIT BY HAND. Run `npm run gen:api`.',
    '// Ambient type declarations for the 14 zero-import sandbox playbook & helper JS files.',
    '// Used by tsconfig.playbooks.json (`tsc -p tsconfig.playbooks.json --noEmit`).',
    '// Never imported at runtime; adds 0 bytes to preload budgets.',
    '',
    'declare global {',
    '  interface Pos {',
    '    x: number;',
    '    y: number;',
    '    z: number;',
    '  }',
    '',
    '  interface Point {',
    '    x: number;',
    '    y: number;',
    '    z: number;',
    '  }',
    '',
    '  interface ItemRef {',
    '    epoch: number;',
    '    containerRev: number;',
    '    slot: number;',
    '    itemId: string;',
    '    windowId?: number;',
    '    durability?: number | null;',
    '    enchantSig?: string;',
    '    nbtHash?: string;',
    '  }',
    '',
    '  interface PrepStep {',
    '    op: "equip" | "offhand" | "shield" | "aim";',
    '    item?: string;',
    '    slot?: number;',
    '    itemRef?: ItemRef;',
    '    destination?: "hand" | "off-hand" | "offhand" | "head" | "torso" | "legs" | "feet";',
    '    active?: boolean;',
    '    point?: Point;',
    '    pos?: Pos;',
    '    entityId?: number;',
    '  }',
    '',
    '  interface PlaybookReceiptBase {',
    '    status?: string;',
    '    effects?: string;',
    '    dispatch?: string;',
    '    reason?: string;',
    '    [key: string]: unknown;',
    '  }',
    '',
    '  interface PlaybookInventoryItem {',
    '    name: string;',
    '    count: number;',
    '    slot?: number;',
    '    windowSlot?: number;',
    '    durability?: number | null;',
    '    maxDurability?: number | null;',
    '    enchants?: Record<string, number>;',
    '    itemRef?: ItemRef;',
    '    [key: string]: unknown;',
    '  }',
    '',
    '  interface PlaybookBlockSample {',
    '    pos: Pos;',
    '    state?: string;',
    '    block?: string | null;',
    '    name?: string | null;',
    '    properties?: Record<string, unknown>;',
    '    [key: string]: unknown;',
    '  }',
    '',
    '  interface PlaybookEntitySample {',
    '    id: number;',
    '    name?: string;',
    '    username?: string;',
    '    type?: string;',
    '    category?: string;',
    '    pos?: Point;',
    '    position?: Point;',
    '    distance?: number;',
    '    health?: number;',
    '    item?: string;',
    '    count?: number;',
    '    [key: string]: unknown;',
    '  }',
    '',
    '  interface PlaybookContainerSummary {',
    '    pos: Pos;',
    '    block?: string;',
    '    type?: string;',
    '    title?: string;',
    '    label?: string;',
    '    items?: PlaybookInventoryItem[];',
    '    [key: string]: unknown;',
    '  }',
    '',
    '  interface ObserveResult extends PlaybookReceiptBase {',
    '    epoch?: number;',
    '    dimension?: string;',
    '    ultrawarm?: boolean;',
    '    levelId?: string;',
    '    pos?: Point;',
    '    yaw?: number;',
    '    pitch?: number;',
    '    health?: number;',
    '    food?: number;',
    '    onGround?: boolean;',
    '    oxygen?: number;',
    '    isInWater?: boolean;',
    '    inWater?: boolean;',
    '    breathState?: string;',
    '    activeReflex?: Record<string, unknown> | null;',
    '    isInLava?: boolean;',
    '    env?: { dayPhase?: string; weather?: string; biome?: string; light?: number; [key: string]: unknown };',
    '    time?: { timeOfDay?: number; isDay?: boolean; [key: string]: unknown };',
    '    inventory?: PlaybookInventoryItem[];',
    '    emptySlots?: number;',
    '    equipment?: { hand?: PlaybookInventoryItem | null; offhand?: PlaybookInventoryItem | null; head?: PlaybookInventoryItem | null; torso?: PlaybookInventoryItem | null; legs?: PlaybookInventoryItem | null; feet?: PlaybookInventoryItem | null; [key: string]: unknown };',
    '    potionEffects?: Record<string, unknown>[];',
    '    hotbar?: PlaybookInventoryItem[];',
    '    nearby?: PlaybookEntitySample[];',
    '    loadedChunkRadius?: number;',
    '    activeJob?: Record<string, unknown> | null;',
    '    blocks?: PlaybookBlockSample[];',
    '    min?: Pos;',
    '    max?: Pos;',
    '    size?: Pos;',
    '    palette?: unknown[];',
    '    rle?: unknown[];',
    '    complete?: boolean;',
    '    center?: Pos;',
    '    radius?: number;',
    '    grid?: string[];',
    '    legend?: Record<string, string>;',
    '    id?: number;',
    '    type?: string;',
    '    title?: string;',
    '    windowGeneration?: number;',
    '    isPlayerInventory?: boolean;',
    '    slotCount?: number;',
    '    inventoryStart?: number;',
    '    inventoryStateStale?: boolean;',
    '    properties?: Record<string, unknown>;',
    '    containerSlots?: PlaybookInventoryItem[];',
    '    playerSlots?: PlaybookInventoryItem[];',
    '    craftingSlots?: PlaybookInventoryItem[];',
    '    armorSlots?: PlaybookInventoryItem[];',
    '    cursor?: PlaybookInventoryItem | null;',
    '    containers?: PlaybookContainerSummary[];',
    '  }',
    '',
    '  interface FindMatch {',
    '    id?: number;',
    '    block?: string;',
    '    name?: string;',
    '    username?: string;',
    '    item?: string;',
    '    type?: string;',
    '    category?: string;',
    '    pos?: Pos;',
    '    center?: Pos;',
    '    samplePos?: Pos;',
    '    count?: number;',
    '    minY?: number;',
    '    maxY?: number;',
    '    distance?: number;',
    '    health?: number;',
    '    properties?: Record<string, unknown>;',
    '    [key: string]: unknown;',
    '  }',
    '',
    '  interface RecipeSummary {',
    '    item: string;',
    '    yield: number;',
    '    requiresTable: boolean;',
    '    ingredients: Record<string, number>;',
    '    [key: string]: unknown;',
    '  }',
    '',
    '  type FindResult = FindMatch[] & { recipes?: RecipeSummary[] };',
    '',
    '  interface WaitResult extends PlaybookReceiptBase {',
    '    waitedMs?: number;',
    '    event?: Record<string, unknown> | null;',
    '  }',
    '',
    '  interface LookResult extends PlaybookReceiptBase {',
    '    yaw?: number;',
    '    pitch?: number;',
    '  }',
    '',
    '  interface ControlResult extends PlaybookReceiptBase {',
    '    action?: string;',
    '    active?: boolean;',
    '    dismounted?: boolean;',
    '    woke?: boolean;',
    '  }',
    '',
    '  interface MoveResult extends PlaybookReceiptBase {',
    '    reached?: boolean;',
    '    pos?: Point;',
    '    distance?: number;',
    '    edits?: Record<string, unknown>;',
    '    diagnosis?: Record<string, unknown>;',
    '    frontier?: Record<string, unknown>;',
    '    retryOn?: string;',
    '    selected?: Record<string, unknown>;',
    '    coveredIds?: string[];',
    '  }',
    '',
    '  interface EquipResult extends PlaybookReceiptBase {',
    '    item?: string | null;',
    '    destination?: string;',
    '    equipped?: boolean;',
    '  }',
    '',
    '  interface UseResult extends PlaybookReceiptBase {',
    '    confirmed?: boolean;',
    '    observed?: Record<string, unknown>;',
    '    missingEvidence?: string[];',
    '    fencedCells?: Pos[];',
    '    window?: Record<string, unknown>;',
    '    portal?: Record<string, unknown>;',
    '  }',
    '',
    '  interface DigResult extends PlaybookReceiptBase {',
    '    pos?: Pos;',
    '    block?: string;',
    '    dug?: boolean;',
    '    broken?: boolean | number;',
    '    obtained?: Record<string, number> | number;',
    '  }',
    '',
    '  interface AttackResult extends PlaybookReceiptBase {',
    '    target?: Record<string, unknown> | string;',
    '    hits?: number;',
    '    confirmedHits?: number;',
    '    killed?: boolean;',
    '    killCredit?: boolean;',
    '  }',
    '',
    '  interface DropResult extends PlaybookReceiptBase {',
    '    slot?: number;',
    '    item?: string;',
    '    count?: number;',
    '    entityId?: number;',
    '    entityIds?: number[];',
    '    stepAwayPos?: Point;',
    '    steppedAway?: boolean;',
    '  }',
    '',
    '  interface WindowResult extends PlaybookReceiptBase {',
    '    action?: string;',
    '    changedSlots?: number[];',
    '    cursor?: PlaybookInventoryItem | null;',
    '    closed?: boolean;',
    '    crafted?: number;',
    '    slots?: PlaybookInventoryItem[];',
    '    zones?: Record<string, unknown>;',
    '    accepts?: Record<string, unknown>;',
    '  }',
    '',
    '  interface SayResult extends PlaybookReceiptBase {',
    '    sent?: boolean;',
    '    text?: string;',
    '  }',
    '',
    '  interface PlaybookMcApi {',
    ...mcMethods,
    '  }',
    '',
    '  interface PlaybookTacticalFrame {',
    '    epoch: number;',
    '    dimension: string;',
    '    rev: number;',
    '    [key: string]: unknown;',
    '  }',
    '',
    '  interface PlaybookLibApi {',
    '    readonly VERSION: number;',
    '    readonly overridesApplied: readonly string[];',
    '    readonly helpers: Record<string, (...args: unknown[]) => unknown>;',
    '    tactical(): PlaybookTacticalFrame | null;',
    '    list(): readonly string[];',
    '    meta(id: string): Record<string, unknown> | null;',
    '    run(id: string, params?: Record<string, unknown>, opts?: Record<string, unknown>): Promise<Record<string, unknown>>;',
    '  }',
    '',
    '  interface PlaybookReceiptClassification {',
    '    outcome: "unknown" | "paused_by_reflex" | "rejected" | "partial" | "not_sent" | "confirmed";',
    '    isUnknown: boolean;',
    '    isPartial: boolean;',
    '    isNotSent: boolean;',
    '    isRejected: boolean;',
    '    isReflexPause: boolean;',
    '    canContinue: boolean;',
    '  }',
    '',
    '  interface PlaybookCropCatalogEntry {',
    '    readonly matureAge?: number;',
    '    readonly seed: string;',
    '    readonly drops: readonly string[];',
    '    readonly support: string;',
    '    readonly fruit?: string;',
    '  }',
    '',
    '  interface PlaybookItemCatalog {',
    '    readonly ALL_BED_BLOCKS: readonly string[];',
    '    readonly PICKAXE_TIERS: Readonly<Record<string, number>>;',
    '    readonly TIER_TO_PICKAXE: Readonly<Record<number, string>>;',
    '    readonly BLOCK_REQUIRED_TIER: Readonly<Record<string, number>>;',
    '    readonly ARMOR_SLOT_RANK: Readonly<Record<string, Readonly<Record<string, number>>>>;',
    '    readonly WEAPON_RANK: Readonly<Record<string, number>>;',
    '    readonly DEFAULT_ENCHANT_WEIGHTS: Readonly<Record<string, number>>;',
    '    readonly SAFE_FOODS_RANKED: readonly string[];',
    '    readonly KNOWN_SAFE_FOODS: ReadonlySet<string>;',
    '    readonly MINERAL_CATEGORY_ITEMS: Readonly<Record<string, readonly string[]>>;',
    '    readonly PROTECTED_GEAR_ITEMS: ReadonlySet<string>;',
    '    readonly FUEL_ITEMS_PER_UNIT: Readonly<Record<string, number>>;',
    '    readonly SILK_TOUCH_REQUIRED_BLOCKS: ReadonlySet<string>;',
    '    readonly SILK_TOUCH_PREFERRED_BLOCKS: ReadonlySet<string>;',
    '    readonly FORTUNE_BENEFIT_BLOCKS: ReadonlySet<string>;',
    '    readonly SMELT_COMPATIBILITY?: Readonly<{ ore: readonly string[]; food: readonly string[]; general: readonly string[] }>;',
    '    readonly SMELT_OUTPUT_FOR_INPUT?: Readonly<Record<string, string>>;',
    '    readonly KNOWN_SMELT_OUTPUTS?: ReadonlySet<string>;',
    '    readonly BLOCK_MATCH_GROUPS?: Readonly<Record<string, readonly string[]>>;',
    '    readonly HARVEST_PRODUCT_MAP?: Readonly<Record<string, readonly string[]>>;',
    '    readonly DISPLAY_FAMILY_MAP?: Readonly<Record<string, string>>;',
    '    readonly ITEM_ZH_LABELS?: Readonly<Record<string, string>>;',
    '    pickaxeTier(name: unknown): number;',
    '    requiredPickaxeTier(blockName: unknown): number;',
    "    preferredToolKind(blockName: unknown): 'pickaxe' | 'axe' | 'shovel' | null;",
    "    toolKindTier(name: unknown, kind: 'pickaxe' | 'axe' | 'shovel'): number;",
    "    tierToTool(tier: number, kind?: 'pickaxe' | 'axe' | 'shovel'): string;",
    '    armorSlotFor(name: unknown): "head" | "torso" | "legs" | "feet" | null;',
    '    armorRank(name: unknown): number;',
    '    weaponRank(name: unknown): number;',
    '    isNonStackableItem(name: unknown): boolean;',
    '    maxStackSizeFor(name: unknown): number;',
    '    isSafeFood(name: unknown): boolean;',
    '    isProtectedGearItem(name: unknown): boolean;',
    '    isHighValueDrop(name: unknown): boolean;',
    '    fuelUnitsFor(name: unknown): number;',
    '    isFuelItem(name: unknown): boolean;',
    '    isLogItemName(name: unknown): boolean;',
    '    isWildTreeLogName(name: unknown): boolean;',
    '    prefersSilkTouch(name: unknown): boolean;',
    '    benefitsFromFortune(name: unknown): boolean;',
    '    isOreItemName(name: unknown): boolean;',
    '    smeltCategoryFor?(inputOrOutput: unknown): "ore" | "food" | "general";',
    '    compatibleFurnacesFor?(inputOrOutput: unknown): readonly string[];',
    '    expectedSmeltOutputFor?(inputName: unknown): string | null;',
    '    resolveBlockMatchNames?(name: unknown): string[];',
    '    resolveHarvestProducts?(nameOrList: unknown): string[];',
    '    formatItemZh?(name: unknown): string;',
    '  }',
    '',
    '  interface PlaybookLocaleZh {',
    '    readonly ITEM_ZH_LABELS: Readonly<Record<string, string>>;',
    '    readonly RESOURCE_CATEGORY_LABELS_ZH: Readonly<Record<string, string>>;',
    '    formatItemZh(name: unknown): string;',
    '  }',
    '',
    '  interface PlaybookSurvivalCatalogs {',
    '    readonly BULK_JUNK_ITEMS: ReadonlySet<string>;',
    '    readonly PREFERRED_FUELS: readonly string[];',
    '    readonly CROP_CATALOG: Readonly<Record<string, PlaybookCropCatalogEntry>>;',
    '    readonly SEED_TO_CROP: Readonly<Record<string, string>>;',
    '    readonly LIVING_CROP_MATURE_AGE: Readonly<Record<string, number>>;',
    '    readonly CROP_HARVEST_SOURCES: Readonly<Record<string, string>>;',
    '    readonly CROP_HARVEST_RESULTS: Readonly<Record<string, readonly string[]>>;',
    '  }',
    '',
    '  interface PlaybookBlockClasses {',
    '    readonly TWO_TALL_PLANTS: ReadonlySet<string>;',
    '    readonly REPLACEABLE_BLOCKS: ReadonlySet<string>;',
    '    normalizeBlockName(name: unknown): string;',
    '    isAirBlockName(name: unknown): boolean;',
    '    isWaterBlockName(name: unknown): boolean;',
    '    isLavaBlockName(name: unknown): boolean;',
    '    isFluidBlockName(name: unknown): boolean;',
    '    isFireBlockName(name: unknown): boolean;',
    '    isFallingBlockName(name: unknown): boolean;',
    '    isUnbreakableBlockName(name: unknown): boolean;',
    '    isTwoTallPlantName(name: unknown): boolean;',
    '    isReplaceableBlockName(name: unknown): boolean;',
    '    isWaterloggedState(props: unknown): boolean;',
    '    isWaterBlock(name: unknown, props?: unknown): boolean;',
    '    isBrokenReplacementBlockName(name: unknown): boolean;',
    '  }',
    '',
    '  interface PlaybookProtocol {',
    '    classifyReceipt(receipt: unknown): PlaybookReceiptClassification;',
    '  }',
    '',
    '  interface PlaybookCoreHelpers {',
    '    getCatalog(): PlaybookItemCatalog;',
    '    createCoreHelpers(mc: PlaybookMcApi, state?: Record<string, unknown>): Record<string, any>;',
    '    [key: string]: unknown;',
    '  }',
    '',
    '  interface PlaybookBoxHelpers {',
    '    decodeBox(box: unknown): any;',
    '    dryStances(box: unknown, opts?: Record<string, unknown>): any;',
    '    padColumn(box: unknown, x: number, z: number, opts?: Record<string, unknown>): any;',
    '    probeTerrainWaypoint(mc: PlaybookMcApi, from: Point, to: Point, opts?: Record<string, unknown>): Promise<any>;',
    '  }',
    '',
    '  interface PlaybookMiningHelpers {',
    '    isSafeToBreak(box: unknown, pos: Pos, opts?: Record<string, unknown>): any;',
    '    findReachableAir(box: unknown, start: Pos, opts?: Record<string, unknown>): any;',
    '    findPeelChain(box: unknown, target: Pos, opts?: Record<string, unknown>): any;',
    '    quoteWorkSteps(box: unknown, cells: Pos[], opts?: Record<string, unknown>): any;',
    '    isAquaticTarget(names: string | readonly string[]): boolean;',
    '    exposureTier(entry: Record<string, unknown>): number;',
    '    scoreDryFirst(entry: Record<string, unknown>, opts?: Record<string, unknown>): { tier: number; score: number };',
    '    roamFrontier(opts?: Record<string, unknown>): Promise<Record<string, unknown>>;',
    '    probeTerrainWaypoint?: PlaybookBoxHelpers["probeTerrainWaypoint"];',
    '  }',
    '',
    '  interface PlaybookContainerHelpers {',
    '    readonly STORAGE_WINDOW_FAMILIES: ReadonlySet<string> | readonly string[];',
    '    isStorageContainerBlock(name: unknown): boolean;',
    '    canonicalChestKey(pos: Pos, partnerPos?: Pos | null): string;',
    '    windowMatchesFamilies(win: unknown, families: unknown): boolean;',
    '    createContainerHelpers(mc: PlaybookMcApi, state: Record<string, unknown>, core: Record<string, any>): Record<string, any>;',
    '  }',
    '',
    '  interface PlaybookCraftHelpers {',
    '    dependencyRecipes(item: string, bag: Record<string, number>): Array<{ ingredients: Record<string, number>; requiresTable: boolean; yield: number }>;',
    '    makeCraftPlan(item: string, count: number, inventory: Record<string, number> | undefined, options?: Record<string, unknown>): { steps?: Array<Record<string, any>>; reason?: string };',
    '    createCraftHelpers(mc: PlaybookMcApi, state: Record<string, unknown>, core: Record<string, any>, container?: Record<string, any> | null): Record<string, any>;',
    '  }',
    '',
    '  interface PlaybookAcquireHelpers {',
    '    createAcquireHelpers(mc: PlaybookMcApi, state: Record<string, unknown>, core: Record<string, any>, container?: Record<string, any> | null, craft?: Record<string, any> | null): Record<string, any>;',
    '  }',
    '',
    '  var mc: PlaybookMcApi;',
    '  var lib: PlaybookLibApi;',
    '  var ctx: Record<string, unknown>;',
    '  var params: Record<string, unknown>;',
    '  var __ITEM_CATALOG: PlaybookItemCatalog;',
    '  var __LOCALE_ZH: PlaybookLocaleZh | undefined;',
    '  var __SURVIVAL_CATALOGS: PlaybookSurvivalCatalogs;',
    '  var __CRAFT_CATALOG: { dependencyRecipes(item: string, bag?: Record<string, number>): Array<{ ingredients: Record<string, number>; requiresTable: boolean; yield: number }>; } | undefined;',
    '  var __BLOCK_CLASSES: PlaybookBlockClasses;',
    '  var __PROTOCOL: PlaybookProtocol;',
    '  var __CORE_HELPERS: PlaybookCoreHelpers;',
    '  var __BOX_HELPERS: PlaybookBoxHelpers | undefined;',
    '  var __MINING_HELPERS: PlaybookMiningHelpers | undefined;',
    '  var __CONTAINER_HELPERS: PlaybookContainerHelpers | undefined;',
    '  var __CRAFT_HELPERS: PlaybookCraftHelpers | undefined;',
    '  var __ACQUIRE_HELPERS: PlaybookAcquireHelpers | undefined;',
    '  function __GET_TACTICAL(): PlaybookTacticalFrame | null;',
    '}',
    '',
    'export {};',
    '',
  ].join('\n');
}

function overview(title) {
  const lines = [
    notice,
    '',
    title,
    '',
    `- Protocol version: \`${PROTOCOL_VERSION}\``,
    `- Script API version: \`${API_VERSION}\``,
    `- Limits: max \`${LIMITS.RUN_SCRIPT_MAX_API_CALLS}\` API calls/script, \`${LIMITS.RUN_SCRIPT_WALL_MS / 60_000}\` min wall clock, \`${LIMITS.RUN_SCRIPT_SYNC_WAIT_MS / 1_000}\` s sync return window, \`${LIMITS.SCRIPT_MAX_SAY_CALLS}\` \`mc.say\`/script, \`${LIMITS.PLACEMENT_CONFIRM_TIMEOUT_MS}\` ms server block confirm.`,
    '',
    '## MCP Tools',
    '',
    '| Tool | Read-only | Purpose |',
    '| :--- | :---: | :--- |',
  ];

  for (const tool of MCP_TOOLS) {
    lines.push(`| \`${tool.name}\` | ${tool.readOnly ? 'yes' : 'no'} | ${tool.description} |`);
  }

  return lines;
}

function capabilities(caps) {
  const lines = [];
  lines.push('Read capabilities may run concurrently with `Promise.all(...)`. Write capabilities acquire the single body write slot serially.');
  lines.push('');

  for (const cap of caps) {
    lines.push(`### \`${cap.id}\` (${cap.kind})`);
    lines.push('');
    lines.push('```ts');
    lines.push(cap.signature);
    lines.push('```');
    lines.push('');
    lines.push(cap.summary);
    if (cap.params.length > 0) {
      lines.push('');
      for (const p of cap.params) {
        const req = p.required ? 'required' : `optional, default=${JSON.stringify(p.default)}`;
        lines.push(`- \`${p.name}\` (\`${p.type}\`, ${req}): ${p.description}`);
      }
    }
    lines.push(`- Returns: \`${cap.returns}\``);
    lines.push('');
  }

  return lines;
}

const SHARED_SCHEMA_LINES = Object.freeze({
  receipt: '- **Receipt**: `{ status: "ok"|"blocked"|"partial"|"unconfirmed"|"unknown", effects: "confirmed"|"partial"|"unknown", dispatch?: "notSent"|"sent"|"inDoubt", reason? }`. Classify with `lib.helpers.classifyReceipt(receipt)`: retry safe unsent writes (`dispatch: "notSent"` / `isNotSent`); on `effects: "unknown"` (or `isUnknown`), inspect live world/inventory state before continuing and never auto-replay.',
  coords: '- **Coords**: `Pos` = `{ x, y, z }` (int); `Point` = `{ x, y, z }` (float).',
  itemRef: '- **`ItemRef`**: `{ epoch, containerRev, slot, itemId, windowId?, durability?, enchantSig?, nbtHash? }` (generation-bound exact item handle from `observe`).',
  prepStep: '- **`PrepStep`**: `{ op: "equip"|"offhand"|"shield"|"aim", item?, slot?, itemRef?, destination?, active?, point?, pos?, entityId? }` (single-lease checkpointed prep before `mc.use` / `mc.attack`).',
  snapshot: '- **`Snapshot` (`observe({ what: "state" })`)**: `{ epoch, dimension, ultrawarm, levelId?, pos, yaw, pitch, health, food, onGround, oxygen?, isInWater?, inWater?, breathState?, activeReflex?, isInLava?, env: { dayPhase, weather, biome, light }, time: { timeOfDay, isDay }, inventory, emptySlots, equipment: { hand, offhand, head, torso, legs, feet }, potionEffects, effects, hotbar, nearby: [{ id, name, type, distance, pos, related? }], loadedChunkRadius, activeJob }`.',
  blocksResult: '- **`BlocksResult` (`observe({ what: "blocks", positions, includeProps? })`)**: `{ epoch, dimension, blocks: [{ pos, state: "known"|"unloaded"|"uncertain", block?, properties? }] }` (`1..128` cells <=48m).',
  boxResult: '- **`BoxResult` (`observe({ what: "box", min, max, includeProps? })`)**: `{ min, max, size, palette, rle, complete }` (3D RLE, `1..4096` cells).',
  scanAroundResult: `- **\`ScanAroundResult\` (\`observe({ what: "scan", radius? })\`)**: \`{ center, dimension, yaw, sampledAt, radius, grid: string[], legend }\` (\`radius\` \`${LIMITS.SCAN_AROUND_MIN_RADIUS}..${LIMITS.SCAN_AROUND_MAX_RADIUS}\`; \`@\` self \`.\` level \`^\` up \`,\` down \`v\` drop \`#\` wall \`~\` water \`!\` lava \`x\` buffer \`T\` tree \`?\` unloaded).`,
  windowSnapshot: '- **`WindowSnapshot` (`observe({ what: "window" })`)**: `{ epoch, windowGeneration, isPlayerInventory, id, type, title, slotCount, inventoryStart, inventoryStateStale, properties, containerSlots, playerSlots, craftingSlots, armorSlots, cursor }`. Use a player stack\'s `windowSlot` for window actions; verify transfers with `changedSlots`.',
  containersResult: '- **`ContainersResult` (`observe({ what: "containers", radius?, origin? })`)**: `{ containers: [{ pos, block?, type?, title?, label?, items? }] }`.',
  findResult: '- **`FindResult` (`find({ kind, ... })`)** (`radius` `1..96`, `limit` `1..128`): `blocks` (`name`/`names`, `#ores|#logs|#fluids|#stations|#beds`, `props`, `cluster`, `exposedOnly: true|"open_face"|"open_air"`) -> `[{ block, pos: { x, y, z }, distance }]` (or cluster `{ center, samplePos, count, minY, maxY, distance, block }`); `entities` (`category`, `username`) -> `[{ id, name, username?, type, category?, pos, distance, health? }]`; `drops` -> `[{ id, item, count, pos, distance? }]`; `recipes` -> `{ recipes: [{ item, yield, requiresTable, ingredients }] }`.',
  journeyGoals: '- **Journey goals (`mc.move`)**: `surface`, `level`, and `overland` are mutually exclusive with `to`, `near`, `entityId`, `awayFrom`, and `work`; explicit `maxBreak: 0` / `maxPlace: 0` preserves zero-edit navigation.',
  useAimWant: '- **`mc.use` `aim` / `want`**: `aim` (`pos`, `normal?`, `cursor?`, `fluidSource?`, `point?`, `entityId?`, `localPoint?`); `want` (`block`, `props`, `portalFrame`, `window`, `targetProps`); held eat/bow/shield uses `via: "held", gesture: "hold"|"release"|"cancel"|"fire", holdMs` (`fire` shoots bow/crossbow with ballistic lead).',
});

const DOMAIN_SCHEMA_KEYS = Object.freeze({
  sense: ['snapshot', 'blocksResult', 'boxResult', 'scanAroundResult', 'windowSnapshot', 'containersResult', 'findResult'],
  move: ['coords', 'journeyGoals'],
  act: ['useAimWant', 'itemRef', 'prepStep'],
  items: ['itemRef', 'windowSnapshot'],
});

const DOMAIN_EXAMPLES = Object.freeze({
  sense: [
    '// 1. Search clustered ore veins across loaded chunks',
    'const veins = await mc.find({ kind: "blocks", names: ["#ores"], radius: 48, cluster: true });',
    '// 2. Read a 3D RLE volume (<= 4096 cells)',
    'const box = await mc.observe({ what: "box", min: { x: 0, y: 63, z: 0 }, max: { x: 7, y: 68, z: 7 } });',
    '// 3. Wait for the next drop event and narrate progress (max 5/script, no "/")',
    'await mc.wait({ durationMs: 2000, until: "drop" });',
    'await mc.say({ text: "发现铁矿脉，正在顺着矿道往下挖。" });',
  ],
  move: [
    '// 1. Safe move to a point with zero block edits',
    'await mc.move({ to: { x: 4, y: 64, z: 2 }, route: "safe", maxBreak: 0, maxPlace: 0 });',
    '// 2. Reach dry open-sky surface from underground',
    'await mc.move({ surface: { minY: 60 }, route: "wilderness", maxBreak: 16, maxPlace: 8 });',
    '// 3. Aim at a world point and hold sneak briefly',
    'await mc.look({ to: { x: 4, y: 64, z: 2 }, instant: true });',
    'await mc.control({ action: "sneak", active: true, durationMs: 400 });',
  ],
  act: [
    '// 1. Ignite a Nether portal frame',
    'await mc.use({ via: "block", held: "flint_and_steel", aim: { pos: { x: 0, y: 64, z: 0 }, normal: { x: 0, y: 1, z: 0 } }, want: { portalFrame: [{ x: 0, y: 64, z: 0 }, { x: 1, y: 64, z: 0 }] } });',
    '// 2. Pour water or scoop a fluid source',
    'await mc.use({ via: "held", held: "water_bucket", aim: { pos: { x: 2, y: 64, z: 0 } } });',
    'await mc.use({ via: "held", held: "bucket", aim: { fluidSource: { x: 2, y: 64, z: 0 } } });',
    '// 3. Dig an expected block and attack a hostile mob',
    'await mc.dig({ pos: { x: 3, y: 64, z: 0 }, expectedBlock: "iron_ore", requireDrops: true, collect: true });',
    'await mc.attack({ target: "zombie", mode: "auto", radius: 12, maxHits: 4 });',
  ],
  items: [
    '// 1. Open furnace and move ore into input slot 0',
    'const opened = await mc.use({ via: "block", aim: { pos: { x: 1, y: 64, z: 2 } }, want: { window: true } });',
    'const win = await mc.observe({ what: "window" });',
    'const ore = win.playerSlots.find((slot) => slot.name === "raw_iron");',
    'if (ore && !win.isPlayerInventory && win.id === opened.window?.id) {',
    '  await mc.window({ action: "move", from: ore.windowSlot, to: 0, count: Math.min(8, ore.count), windowId: win.id, generation: win.windowGeneration });',
    '}',
    '// 2. Craft planks, equip a shield, and drop junk safely',
    'await mc.window({ action: "craft", item: "oak_planks", count: 2 });',
    'await mc.equip({ item: "shield", destination: "off-hand" });',
    'await mc.drop({ auto: true, stepAway: true, keepItems: ["torch"] });',
  ],
});

const ERROR_CODE_MEANINGS = Object.freeze({
  NOT_CONNECTED: 'No active game session is connected.',
  EPOCH_STALE: 'Session epoch changed (reconnect, death, or dimension switch); re-observe before acting.',
  VERSION_MISMATCH: 'Server protocol or game version does not match supported Minecraft Java 1.20.1.',
  AUTH_FAILED: 'Profile authentication failed or was rejected by the server.',
  BAD_ARGUMENT: 'Invalid, missing, out-of-range, or unknown parameter supplied.',
  REQUEST_CONFLICT: 'Reused `request_id` with different arguments or incompatible operation.',
  API_UNKNOWN: 'Requested capability or tool ID is not in the contract whitelist.',
  POLICY_DENIED: 'Action blocked by owner, combat, command, or safety policy.',
  CHEAT_DISABLED: 'Cheat or privileged slash command is disabled in survival mode.',
  PROTECTED_REGION: 'Target block or area is protected from edits.',
  OUT_OF_REACH: 'Target block or entity is outside interaction reach.',
  NO_PATH: 'Pathfinding found no valid route within current route and edit budgets.',
  NO_PLACEMENT_POSE: 'No valid standing pose or support face available to place the block.',
  OBJECTIVE_BLOCKED: 'Operation cannot proceed due to missing prerequisites or world obstacles.',
  UNCONFIRMED_EFFECT: 'Write may have been sent without server proof (`effects: "unknown"`); reconcile live state before continuing and never auto-replay.',
  INTERRUPTED: 'Action aborted by owner stop, owner soft-yield, reflex takeover, or disconnect.',
  LIMIT_EXCEEDED: 'Script exceeded API call, chat (`mc.say`), or resource budget limits.',
  TIMEOUT: 'Operation or server confirmation window timed out.',
  BODY_BUSY: 'Another write action currently holds the single physical body write lease.',
  BODY_DIRTY: 'Body has an unresolved write fence or unknown cursor/effect; reconcile before more writes.',
  INTERNAL_ERROR: 'Unexpected internal error in bridge, daemon, runner, or body driver.',
});

function nestedSchemasSection(keys = Object.keys(SHARED_SCHEMA_LINES)) {
  return [
    '## Nested Schemas',
    '',
    ...keys.map((key) => SHARED_SCHEMA_LINES[key]),
  ];
}

function examplesSection(title, codeLines) {
  return [
    title,
    '',
    '```js',
    ...codeLines,
    '```',
  ];
}

function canonicalExamplesSection() {
  return examplesSection('## Canonical JS Examples', [
    '// 1. Ignite a Nether portal frame',
    'await mc.use({ via: "block", held: "flint_and_steel", aim: { pos: { x: 0, y: 64, z: 0 }, normal: { x: 0, y: 1, z: 0 } }, want: { portalFrame: [{ x: 0, y: 64, z: 0 }, { x: 1, y: 64, z: 0 }] } });',
    '// 2. Pour water or scoop a fluid source',
    'await mc.use({ via: "held", held: "water_bucket", aim: { pos: { x: 2, y: 64, z: 0 } } });',
    'await mc.use({ via: "held", held: "bucket", aim: { fluidSource: { x: 2, y: 64, z: 0 } } });',
    '// 3. Open furnace and move ore into input slot 0',
    'const opened = await mc.use({ via: "block", aim: { pos: { x: 1, y: 64, z: 2 } }, want: { window: true } });',
    'const win = await mc.observe({ what: "window" });',
    'const ore = win.playerSlots.find((slot) => slot.name === "raw_iron");',
    'if (ore && !win.isPlayerInventory && win.id === opened.window?.id) {',
    '  await mc.window({ action: "move", from: ore.windowSlot, to: 0, count: Math.min(8, ore.count), windowId: win.id, generation: win.windowGeneration });',
    '}',
    '// 4. Search clustered ore veins across loaded chunks',
    'const veins = await mc.find({ kind: "blocks", names: ["#ores"], radius: 48, cluster: true });',
    '// 5. Read a 3D RLE volume (<= 4096 cells)',
    'const box = await mc.observe({ what: "box", min: { x: 0, y: 63, z: 0 }, max: { x: 7, y: 68, z: 7 } });',
    '// 6. Narrate live progress inside a multi-minute script (max 5/script, no "/")',
    'await mc.say({ text: "发现铁矿脉，正在顺着矿道往下挖。" });',
  ]);
}

function errors(lines) {
  lines.push('## Error Codes', '');
  lines.push('| Code | Meaning |');
  lines.push('| :--- | :--- |');
  for (const code of Object.keys(ERROR_CODES)) {
    const meaning = ERROR_CODE_MEANINGS[code];
    if (!meaning) throw new Error(`Missing error code meaning in gen-api-docs.mjs for "${code}".`);
    lines.push(`| \`${code}\` | ${meaning} |`);
  }
  lines.push('');

  return lines.join('\n');
}

export function renderApiDocs() {
  return errors([
    ...overview('# GeminiOVO Script & MCP API Reference'),
    '',
    '## Whitelisted `mc.*` Script Capabilities',
    '',
    ...capabilities(SCRIPT_CAPABILITIES),
    ...nestedSchemasSection(),
    '',
    ...canonicalExamplesSection(),
    '',
  ]);
}

export function renderApiDocFiles() {
  const files = {}, seen = new Set(), tableRows = [];
  let coreCount = 0;
  for (const [name, purpose, example] of domains) {
    const caps = SCRIPT_CAPABILITIES.filter((c) => c.domain === name);
    for (const { id } of caps) {
      if (seen.has(id)) throw new Error('Duplicate capability: ' + id);
      seen.add(id);
    }
    coreCount += caps.length;
    files[name + '.md'] = [
      notice,
      '',
      '# ' + purpose,
      '',
      '[API index](api-index.md) · [Full reference](api.md) · [Error codes](api.md#error-codes)',
      '',
      ...capabilities(caps),
      ...nestedSchemasSection(DOMAIN_SCHEMA_KEYS[name]),
      '',
      ...examplesSection('## Examples', DOMAIN_EXAMPLES[name]),
      '',
    ].join('\n');
    const capLinks = caps
      .map((c) => `[\`${c.id}\`](${name}.md#${slugifyHeading(`${c.id} (${c.kind})`)})`)
      .join(', ');
    tableRows.push(`| [${purpose}](${name}.md) | ${capLinks} | \`${example}\` |`);
  }
  if (seen.size !== SCRIPT_CAPABILITIES.length || SCRIPT_CAPABILITIES.some((c) => !seen.has(c.id))) {
    throw new Error('API doc domains must cover every SCRIPT_CAPABILITIES entry once.');
  }

  const index = [
    notice,
    '',
    '# Minecraft companion API index',
    '',
    'Short navigation index for custom JS scripts and local playbook overrides. Open a domain doc below for full signatures, parameter defaults, nested types, and examples.',
    '',
    `- **Budgets**: Protocol \`${PROTOCOL_VERSION}\`, Script API \`${API_VERSION}\`; max \`${LIMITS.RUN_SCRIPT_MAX_API_CALLS}\` calls/script, \`${LIMITS.RUN_SCRIPT_WALL_MS / 60_000}\` min wall, \`${LIMITS.RUN_SCRIPT_SYNC_WAIT_MS / 1_000}\` s sync window (\`get_events\` continues), max \`${LIMITS.SCRIPT_MAX_SAY_CALLS}\` \`mc.say\`/script, \`${LIMITS.PLACEMENT_CONFIRM_TIMEOUT_MS}\` ms server block confirm.`,
    '- **Concurrency**: Read primitives may run concurrently (`Promise.all`); write primitives acquire the single body write lease serially.',
    '',
    '## Core Conventions',
    '',
    SHARED_SCHEMA_LINES.coords,
    SHARED_SCHEMA_LINES.receipt,
    '',
    '## Domain References',
    '',
    `| Domain | Capabilities (${coreCount}) | Quick Example |`,
    '| --- | --- | --- |',
    ...tableRows,
    '',
    '## Full Reference & Lookup',
    '',
    `- [Full API reference (${SCRIPT_CAPABILITIES.length})](api.md) — all signatures, parameters, and return types in one file`,
    '- [Nested schemas](api.md#nested-schemas) — `Snapshot`, `BlocksResult`, `BoxResult`, `ScanAroundResult`, `WindowSnapshot`, `ContainersResult`, `FindResult`, `ItemRef`, `PrepStep`, `mc.use` `aim`/`want`',
    '- [Canonical JS examples](api.md#canonical-js-examples) — portal ignition, fluids, furnace window, ore clusters, 3D box, live narration',
    `- [MCP tools (${MCP_TOOLS.length})](api.md#mcp-tools) · [Error codes & meanings (${Object.keys(ERROR_CODES).length})](api.md#error-codes)`,
    '',
  ];
  files['playbooks-index.md'] = renderPlaybooksIndex();
  files['api-index.md'] = index.join('\n');
  files['api.md'] = renderApiDocs();
  return files;
}

function formatPlaybookParams(spec) {
  const entries = Object.entries(spec.paramsSchema);
  if (!entries.length) return '—';
  const tags = entries.map(([name, meta]) => {
    const req = meta.required ? '*' : '';
    const def = meta.default !== undefined ? `=${JSON.stringify(meta.default)}` : '';
    return `\`${name}${req}${def}\``;
  });
  return tags.join(', ');
}

function renderPlaybooksIndex() {
  const rows = PLAYBOOK_CATALOG.map(
    (spec) => `| \`${spec.id}\` | ${formatPlaybookParams(spec)} | ${spec.summary} |`
  );
  const examples = [
    PLAYBOOK_CATALOG.find((p) => p.id === 'gather')?.example,
    PLAYBOOK_CATALOG.find((p) => p.id === 'produce')?.example,
  ].filter(Boolean);

  return [
    notice,
    '',
    '# GeminiOVO Playbooks Index',
    '',
    'Submit `run_script({ playbook, params, request_id })` or one `pipeline: { op: "start", steps }` (`version=1`, `$ref`).',
    '',
    `- \`${LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_WRITE_CALLS}\` writes + \`${LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_READ_CALLS}\` reads / ${LIMITS.RUN_SCRIPT_WALL_MS / 60_000} min, ${LIMITS.RUN_SCRIPT_SYNC_WAIT_MS / 1_000}s first window; then \`get_events\`. Max ${LIMITS.SCRIPT_MAX_SAY_CALLS} chat lines/job; custom JS: ${LIMITS.RUN_SCRIPT_MAX_API_CALLS} calls.`,
    '',
    '## 8 Reusable Playbooks (`*` required)',
    '',
    '| Playbook | Params & Defaults | Purpose |',
    '| --- | --- | --- |',
    ...rows,
    '',
    '> `retreat_home` uses a known home; `surface` needs no point. For drops: travel, `survey(drops)`, then `gather` with `recoverDrops` and exact item names (default count 1, radius 12). Set `inspect: true` for live container contents.',
    '',
    '## Examples',
    '',
    '```json',
    ...examples.map((ex, i) => JSON.stringify({ ...ex, request_id: `pb-${i + 1}` })),
    '```',
    '',
    'Reconcile unknown effects before more writes. Read [api-index.md](api-index.md) only for custom JS or local playbook overrides.',
    '',
  ].join('\n');
}

const isMain = resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url);
if (isMain) {
  const checkOnly = process.argv.includes('--check');
  const expected = renderApiDocFiles();
  if (!checkOnly) mkdirSync(DIRECTORY, { recursive: true });
  for (const name of API_DOC_FILES) {
    const path = resolve(DIRECTORY, name);
    if (checkOnly) {
      let actual;
      try { actual = readFileSync(path, 'utf8').replace(/\r\n/g, '\n'); } catch { /* missing */ }
      if (actual !== expected[name]) {
        console.error('[gen-api-docs] Missing or drifted: ' + name + '; run npm run gen:api.');
        process.exitCode = 1;
      }
    } else writeFileSync(path, expected[name], 'utf8');
  }
  const globalsPath = resolve(ROOT, PLAYBOOKS_GLOBALS_DTS_REL);
  const expectedGlobals = renderPlaybooksGlobalsDts();
  let actualGlobals;
  try { actualGlobals = readFileSync(globalsPath, 'utf8').replace(/\r\n/g, '\n'); } catch { /* missing */ }
  if (checkOnly) {
    if (actualGlobals !== expectedGlobals) {
      console.error('[gen-api-docs] Missing or drifted: ' + PLAYBOOKS_GLOBALS_DTS_REL + '; run npm run gen:api.');
      process.exitCode = 1;
    }
  } else if (actualGlobals !== expectedGlobals) {
    writeFileSync(globalsPath, expectedGlobals, 'utf8');
  }
  if (!process.exitCode) console.log('[gen-api-docs] ' + (checkOnly ? 'Verified' : 'Generated') + ' ' + API_DOC_FILES.length + ' API references + globals.d.ts.');
}
