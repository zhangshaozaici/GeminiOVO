/**
 * Self-contained TypeScript helper module for sustain gear acquisition, crafting-table
 * management, and chest-backed raw-material sourcing.
 * Compiled to dist/runner/playbooks/acquire-helpers.js and preloaded on demand only
 * for playbooks that declare `acquire-helpers` (e.g. sustain), keeping produce lean.
 */

const MAX_BLIND_CHEST_PEEKS = 3;
const MAX_CHEST_SEARCH_RADIUS = 20;
const NEGATIVE_CACHE_TTL_MS = 30_000;

interface Pos {
  x: number;
  y: number;
  z: number;
}

interface InventorySlot {
  slot: number;
  windowSlot?: number;
  name: string;
  count: number;
  stackSize?: number;
  maxStackSize?: number;
  durability?: number | null;
  maxDurability?: number | null;
  durabilityUsed?: number;
  damage?: number;
}

interface SnapshotLike {
  pos?: Pos;
  inventory?: Record<string, number>;
  equipment?: Record<string, string | undefined>;
}

interface WindowViewLike {
  inventoryStart?: number;
  isPlayerInventory?: boolean;
  containerSlots?: InventorySlot[];
  playerSlots?: InventorySlot[];
  armorSlots?: InventorySlot[];
}

interface ReceiptLike {
  status?: string;
  reason?: string;
  effects?: string;
  changedSlots?: number[];
  [key: string]: unknown;
}

interface RecipeLike {
  yield?: number;
  requiresTable?: boolean;
  ingredients?: Record<string, number>;
}

interface McLike {
  observe(opts: Record<string, unknown>): Promise<SnapshotLike & WindowViewLike>;
  find(opts: Record<string, unknown>): Promise<Array<{ pos: Pos }> & { recipes?: RecipeLike[] }>;
  move?: (opts: Record<string, unknown>) => Promise<ReceiptLike & { reached?: boolean; pos?: Pos }>;
  window?: (opts: Record<string, unknown>) => Promise<ReceiptLike>;
  use?: (opts: Record<string, unknown>) => Promise<ReceiptLike>;
}

interface CatalogLike {
  pickaxeTier(name: unknown): number;
  armorSlotFor(name: unknown): string | null;
  armorRank(name: unknown): number;
  weaponRank(name: unknown): number;
  maxStackSizeFor(name: unknown): number;
  SAFE_FOODS_RANKED: readonly string[];
}

interface ReceiptProof {
  isUnknown: boolean;
  isNotSent: boolean;
  isPartial: boolean;
}

interface CoreHelpersLike {
  stripNs(name: unknown): string;
  getCatalog(): CatalogLike;
  countItem(snap: SnapshotLike | null | undefined, name: string): number;
  tierToPickaxe(tier: number): string;
  isLogItemName(name: unknown): boolean;
  sweepDrops(opts: Record<string, unknown>): Promise<{ fatal?: string; effects?: string; snap?: SnapshotLike; swept: number }>;
  moveSafeOrThroughDoor?: (target: Pos, opts?: Record<string, unknown>) => Promise<ReceiptLike & { reached?: boolean; pos?: Pos }>;
  dist3(a: Pos, b: Pos): number;
  floorPos(p: Pos | undefined): Pos;
  cellKey(x: number, y: number, z: number): string;
  classifyReceipt(r: unknown): ReceiptProof;
  durabilityLeft(slot: { name?: string; durability?: number | null; maxDurability?: number | null; durabilityUsed?: number; damage?: number }): number;
  playerWindowSlot(slot: InventorySlot, invStart: number): number;
}

interface RememberedContainer {
  items?: InventorySlot[];
  stale?: boolean;
  observedAt?: number;
  updatedAt?: number;
  partnerPos?: Pos | null;
  containerType?: string;
}

interface DiscoveredContainerEntry {
  pos: Pos;
  key: string;
  distance: number;
  block: string;
  partnerPos: Pos | null;
  canonicalKey: string;
  isPrimaryRemembered?: boolean;
  mem?: RememberedContainer | null;
}

interface WithWindowResult {
  ok: boolean;
  fatal?: boolean;
  reason?: string;
  effects?: string;
  snap?: SnapshotLike;
  closeBlocked?: boolean;
  closeUnconfirmed?: boolean;
  closeReason?: string;
  closeEffects?: string;
}

interface ContainerHelpersLike {
  STORAGE_WINDOW_FAMILIES: ReadonlySet<string> | readonly string[];
  discoverStorageContainers(
    mc: McLike,
    opts: { snap: SnapshotLike; radius: number; limit: number; includeNearby: boolean },
  ): Promise<{ entries: DiscoveredContainerEntry[]; rememberedByKey: Map<string, RememberedContainer> }>;
  withContainerWindow(
    pos: Pos,
    opts: Record<string, unknown>,
    fn: (win: WindowViewLike, ctx: { opened: unknown; fenceArgs: Record<string, unknown> }) => Promise<void>,
  ): Promise<WithWindowResult>;
  resolveExactPartnerPos(
    mc: McLike,
    pos: Pos,
    invStart: number,
    block: string,
    partnerPos: Pos | null,
    opened: unknown,
    win: WindowViewLike,
  ): Promise<Pos | null>;
  findWindowDestSlot(
    usedPlayer: Map<number, InventorySlot>,
    start: number,
    end: number,
    cSlot: InventorySlot,
    limit: number,
  ): number;
  extractWindowMovedCount(
    w: ReceiptLike,
    fromSlot: number,
    fromCount: number,
    dstSlot: number,
    opts: Record<string, unknown>,
  ): number;
  applyWindowDeltas(
    usedPlayer: Map<number, InventorySlot>,
    start: number,
    end: number,
    w: ReceiptLike,
  ): boolean;
  windowCapacityFor(
    usedPlayer: Map<number, InventorySlot>,
    start: number,
    end: number,
    cSlot: InventorySlot,
  ): number;
  canonicalChestKey(pos: Pos, partnerPos: Pos | null): string;
}

interface CraftStep {
  item?: string;
  place?: string;
  count?: number;
  useTable?: boolean;
}

interface CraftResult {
  ok: boolean;
  fatal?: boolean;
  reason?: string;
  effects?: string;
  crafted?: number;
  pos?: Pos;
  placed?: boolean;
  snap?: SnapshotLike;
}

interface CraftHelpersLike {
  dependencyRecipes(item: string, bag: Record<string, number>): RecipeLike[];
  makeCraftPlan(
    item: string,
    count: number,
    inventory: Record<string, number> | undefined,
    options?: Record<string, unknown>,
  ): { steps?: CraftStep[]; reason?: string };
  placeStation(item: string, snap: SnapshotLike, opts?: Record<string, unknown>): Promise<CraftResult>;
  runCraftWin(
    activeMc: McLike,
    snap: SnapshotLike,
    item: string,
    count: number,
    useTable: boolean,
    counter: { left: number } | null,
    failFallback: string,
  ): Promise<CraftResult>;
}

interface ExtraPullSpec {
  matches?: (name: string) => boolean;
  rankOf?: (name: string) => number;
  minBestRank?: number;
  count?: number;
}

interface AcquireRequest {
  kind?: string;
  item?: string;
  exact?: boolean;
  slot?: string;
  count?: number;
  minCount?: number;
  minTier?: number;
  minRank?: number;
  match?: (name: string) => boolean;
  rank?: (name: string) => number;
}

interface CraftOpts {
  mc?: McLike;
  snap?: SnapshotLike;
  radius?: number;
  allowPlaceTable?: boolean;
  allowCraftTable?: boolean;
  ctx?: { policy?: { home?: Pos & { dimension?: string } } };
  maxBreak?: number;
  route?: string;
  isIngredientAllowed?: ((ing: string) => boolean) | Set<string> | string[];
  craftBudget?: ((ing: string) => boolean) | Set<string> | string[];
  craftCounter?: { left: number } | null;
  tolerateMissingFloor?: boolean;
  allowDiamondCraft?: boolean;
  allowIronCraft?: boolean;
  allowWoodConversion?: boolean;
  useTable?: boolean;
  ensureTable?: boolean;
  initialRecipe?: RecipeLike | null;
  prepWood?: boolean;
  allowChestSearch?: boolean;
  _fetchingRawMaterials?: boolean;
  maxCrafts?: number;
  minDurability?: number;
  allowDrops?: boolean;
  dropRadius?: number;
  chestSearchRadius?: number;
  maxChestPeeks?: number;
  negativeCacheTtlMs?: number;
  peeksUsed?: { count: number };
  checkedChests?: Map<string, InventorySlot[]> | Set<string>;
  extraPulls?: ExtraPullSpec[];
  allowCraft?: boolean;
  craftFn?: (itemName: string, qty: number) => Promise<CraftResult>;
  placedStations?: Array<{ pos: Pos; item: string }>;
  [key: string]: unknown;
}

interface ChestCandidate {
  pos: Pos;
  key: string;
  isBlindPeek: boolean;
  bestRank: number;
  distance: number;
  block: string;
  partnerPos: Pos | null;
  canonicalKey: string;
  isPrimary: number;
}

interface AcquireResult {
  ok: boolean;
  fatal?: boolean;
  reason?: string;
  effects?: string;
  source?: string | null;
  item?: string | null;
  slot?: number;
  alreadyEquipped?: boolean;
  chestPos?: Pos;
  crafted?: number;
  closeBlocked?: boolean;
  closeUnconfirmed?: boolean;
  snap?: SnapshotLike | null;
}

export function createAcquireHelpers(
  mc: McLike,
  _state: Record<string, unknown>,
  core: CoreHelpersLike,
  container: ContainerHelpersLike | null = null,
  craft: CraftHelpersLike | null = null,
) {
  const {
    stripNs,
    getCatalog,
    countItem,
    tierToPickaxe,
    isLogItemName,
    sweepDrops,
    dist3,
    floorPos,
    cellKey,
    classifyReceipt,
    playerWindowSlot,
  } = core;

  const ensureCraftingTable = async (snapArg?: SnapshotLike, opts: CraftOpts = {}): Promise<CraftResult> => {
    const activeMc = opts.mc ?? mc;
    let snap = snapArg ?? await activeMc.observe({ what: 'state' });
    const searchRadius = opts.radius ?? 20;
    const rawExisting = await activeMc.find({ kind: 'blocks', name: 'crafting_table', radius: searchRadius, limit: 6 });
    const existing = Array.isArray(rawExisting)
      ? [...rawExisting].filter((t) => t?.pos).sort((a, b) => (snap.pos ? dist3(snap.pos, a.pos) - dist3(snap.pos, b.pos) : 0))
      : [];
    for (const cand of existing) {
      if (!snap.pos || dist3(snap.pos, cand.pos) <= 3.8) return { ok: true, pos: cand.pos, snap };
      if (typeof activeMc.move !== 'function') continue;
      let mv = await activeMc.move({ work: { op: 'use', targets: [floorPos(cand.pos)] }, route: 'safe', maxBreak: 0, maxPlace: 0, timeoutMs: 8000 });
      if (classifyReceipt(mv).isUnknown) return { ok: false, fatal: true, reason: 'unconfirmed_effect', effects: 'unknown', snap };
      if (!mv?.reached && mv?.reason === 'no_path' && typeof core.moveSafeOrThroughDoor === 'function') {
        mv = await core.moveSafeOrThroughDoor(cand.pos, { near: cand.pos, range: 3.5, snap });
        if (classifyReceipt(mv).isUnknown) return { ok: false, fatal: true, reason: 'unconfirmed_effect', effects: 'unknown', snap };
      }
      if (mv?.reached) {
        snap = mv.pos ? { ...snap, pos: mv.pos } : await activeMc.observe({ what: 'state' });
        return { ok: true, pos: cand.pos, snap };
      }
    }
    if (opts.allowPlaceTable === false) return { ok: false, reason: 'needs_crafting_table', snap };
    const ingCheck = typeof opts.isIngredientAllowed === 'function' ? opts.isIngredientAllowed : null;
    if (countItem(snap, 'crafting_table') < 1 && opts.allowCraftTable && craft) {
      const plank = Object.keys(snap?.inventory ?? {}).find(
        (p) => p.endsWith('_planks') && countItem(snap, p) >= 4 && (!ingCheck || ingCheck(p))
      );
      if (plank) {
        const cr = await craft.runCraftWin(activeMc, snap, 'crafting_table', 1, false, opts.craftCounter ?? null, 'craft_table_failed');
        if (!cr.ok) return cr;
        snap = cr.snap ?? snap;
      }
    }
    if (countItem(snap, 'crafting_table') < 1) return { ok: false, reason: 'missing_crafting_table', snap };
    if (!craft) return { ok: false, reason: 'craft_helpers_missing', snap };
    const placed = await craft.placeStation('crafting_table', snap, opts);
    if (placed.ok && placed.placed && placed.pos && Array.isArray(opts.placedStations)) {
      opts.placedStations.push({ pos: placed.pos, item: 'crafting_table' });
    }
    return placed;
  };

  const makeIngredientFilter = (
    allowed: ((ing: string) => boolean) | Set<string> | string[] | undefined,
    diamondOk = false,
    woodConv = false,
  ): ((ing: string) => boolean) => {
    if (typeof allowed === 'function') return allowed;
    const set = allowed instanceof Set ? allowed : (Array.isArray(allowed) ? new Set(allowed) : null);
    return (ing: string) => {
      if (ing === 'diamond' && !diamondOk) return false;
      if (!set || set.has(ing)) return true;
      if (!woodConv) return false;
      if (ing === 'stick') return [...set].some((m) => m.endsWith('_planks') || isLogItemName(m));
      if (ing.endsWith('_planks')) {
        const pre = ing.slice(0, -7);
        return set.has(`${pre}_log`) || set.has(`${pre}_stem`) || (pre === 'bamboo' && set.has('bamboo_block'));
      }
      return false;
    };
  };

  const prepareCraftInputs = async (
    itemName: string,
    count = 1,
    opts: CraftOpts = {},
  ): Promise<{
    ok: boolean;
    fatal?: boolean;
    reason?: string;
    effects?: string;
    recipe?: RecipeLike | null;
    snap: SnapshotLike;
    ingAllowed?: (ing: string) => boolean;
    diamondOk?: boolean;
  }> => {
    const activeMc = opts.mc ?? mc;
    let snap = opts.snap ?? await activeMc.observe({ what: 'state' });
    const counter = opts.craftCounter ?? null;
    const diamondOk = opts.allowDiamondCraft === true;
    const baseTarget = stripNs(itemName);
    if (baseTarget.startsWith('diamond_') && !diamondOk) return { ok: false, reason: 'diamond_craft_requires_approval', snap };
    const ingAllowed = makeIngredientFilter(opts.isIngredientAllowed ?? opts.craftBudget, diamondOk, opts.allowWoodConversion === true);
    const useTableFlag = opts.useTable !== false;
    const findRecipe = async (): Promise<RecipeLike | null> =>
      (await Promise.resolve(activeMc.find({ kind: 'recipes', name: itemName, useTable: useTableFlag, limit: 4 })).catch(() => null))?.recipes?.[0] ?? null;

    let recipe = opts.initialRecipe !== undefined ? opts.initialRecipe : await findRecipe();
    if (recipe && Object.hasOwn(recipe.ingredients ?? {}, 'diamond') && !diamondOk) {
      return { ok: false, reason: 'diamond_craft_requires_approval', snap };
    }
    const short = !recipe || Object.entries(recipe.ingredients ?? {}).some(([ing, qty]) => countItem(snap, ing) < qty * count);
    if (short && opts.prepWood && craft) {
      const useStation = useTableFlag && opts.ensureTable !== false;
      const table = useStation && (await activeMc.find({ kind: 'blocks', name: 'crafting_table', radius: opts.radius ?? 20, limit: 1 })).length > 0;
      const placeTable = useStation && opts.allowPlaceTable !== false && (opts.allowCraftTable !== false || countItem(snap, 'crafting_table') > 0);
      const yieldCount = recipe?.yield ?? craft.dependencyRecipes(baseTarget, snap.inventory ?? {})[0]?.yield ?? 1;
      const buildPlan = () => craft.makeCraftPlan(baseTarget, count * yieldCount, snap.inventory, {
        recipe, table, allowTable: useTableFlag, placeTable,
        maxSteps: (counter?.left ?? 16) + (placeTable ? 1 : 0),
        isIngredientAllowed: ingAllowed,
      });
      let plan = buildPlan();
      if (!plan.steps && container && opts.allowChestSearch !== false && !opts._fetchingRawMaterials) {
        const rawMatch = (n: string) =>
          typeof n === 'string' && (isLogItemName(n) || n.endsWith('_planks') || ['stick', 'cobblestone', 'cobbled_deepslate', 'coal', 'charcoal', 'iron_ingot'].includes(n));
        const rawAcq = await acquireItemOrGear(
          activeMc,
          snap,
          { match: rawMatch, count: 8, minCount: 1 },
          { ...opts, allowCraft: false, allowDrops: false, maxChestPeeks: 0, _fetchingRawMaterials: true },
        );
        if (rawAcq.fatal) return { ok: false, fatal: true, reason: rawAcq.reason, effects: rawAcq.effects, snap: rawAcq.snap ?? snap };
        if (rawAcq.ok && rawAcq.snap) {
          snap = rawAcq.snap;
          plan = buildPlan();
        }
      }
      if (!plan.steps) return { ok: false, reason: plan.reason, snap };
      for (const step of plan.steps) {
        if (step.item === baseTarget) break;
        const applied = step.place
          ? await craft.placeStation(step.place, snap, { ...opts, mc: activeMc })
          : await craft.runCraftWin(activeMc, snap, step.item ?? '', step.count ?? 1, Boolean(step.useTable), counter, 'dependency_craft_failed');
        if (!applied.ok) return { ...applied, snap: applied.snap ?? snap };
        if (step.place && applied.placed && applied.pos && Array.isArray(opts.placedStations)) {
          opts.placedStations.push({ pos: applied.pos, item: step.place });
        }
        snap = applied.snap ?? snap;
      }
      recipe = await findRecipe();
    }
    if ((opts.ensureTable ?? opts.useTable) && useTableFlag && (recipe?.requiresTable || !recipe)) {
      const tbl = await ensureCraftingTable(snap, {
        mc: activeMc,
        radius: opts.radius ?? 20,
        allowPlaceTable: opts.allowPlaceTable !== false,
        allowCraftTable: opts.allowCraftTable !== false,
        isIngredientAllowed: ingAllowed,
        craftCounter: counter,
        tolerateMissingFloor: opts.tolerateMissingFloor ?? true,
        placedStations: opts.placedStations,
        ctx: opts.ctx,
        ...(opts.maxBreak !== undefined && { maxBreak: opts.maxBreak }),
        ...(opts.route !== undefined && { route: opts.route }),
      });
      if (tbl.snap) snap = tbl.snap;
      if (tbl.fatal || (!tbl.ok && (!recipe || recipe.requiresTable))) {
        return { ok: false, fatal: tbl.fatal, reason: tbl.reason, effects: tbl.effects, snap };
      }
      if (!recipe && tbl.ok) recipe = await findRecipe();
    }
    return { ok: true, recipe, snap, ingAllowed, diamondOk };
  };

  const craftRecipe = async (itemName: string, count = 1, opts: CraftOpts = {}): Promise<CraftResult> => {
    const activeMc = opts.mc ?? mc;
    let snap = opts.snap ?? await activeMc.observe({ what: 'state' });
    const counter = opts.craftCounter ?? null;
    const budgetEmpty = opts.maxCrafts === 0 ? 'craft_disabled' : 'craft_budget_exhausted';
    if (opts.maxCrafts === 0 || (counter && counter.left <= 0)) return { ok: false, reason: budgetEmpty, snap };
    const prep = await prepareCraftInputs(itemName, count, { ...opts, snap });
    if (!prep.ok) return prep;
    snap = prep.snap;
    const { recipe, ingAllowed, diamondOk } = prep;
    if (!recipe) return { ok: false, reason: 'no_craftable_recipe', snap };
    for (const [ing, qty] of Object.entries(recipe.ingredients ?? {})) {
      if (ing === 'diamond' && !diamondOk) return { ok: false, reason: 'diamond_craft_requires_approval', snap };
      if (ing === 'iron_ingot' && opts.allowIronCraft === false) return { ok: false, reason: 'iron_craft_disabled', snap };
      if (ingAllowed && !ingAllowed(ing)) return { ok: false, reason: `material_outside_budget_${ing}`, snap };
      if (countItem(snap, ing) < qty * count) return { ok: false, reason: `missing_${ing}`, snap };
    }
    if (counter && counter.left <= 0) return { ok: false, reason: budgetEmpty, snap };
    if (!craft) return { ok: false, reason: 'craft_helpers_missing', snap };
    return craft.runCraftWin(activeMc, snap, itemName, count, opts.useTable !== false, counter, 'craft_failed');
  };

  const acquireItemOrGear = async (
    mcArg?: McLike | null,
    snapArg?: SnapshotLike | null,
    req: AcquireRequest = {},
    opts: CraftOpts = {},
  ): Promise<AcquireResult> => {
    const activeMc = mcArg ?? mc;
    const cat = getCatalog();
    if (!activeMc) return { ok: false, reason: 'no_mc', snap: snapArg ?? null };
    let snap = snapArg ?? await activeMc.observe({ what: 'state' });
    const needCount = Math.max(1, req.count ?? 1);
    const minSatisfied = Math.max(1, Math.min(needCount, req.minCount ?? needCount));
    const kind = req.kind ?? (req.item && req.exact !== true && cat.pickaxeTier(req.item) > 0 ? 'tool' : (req.item === 'shield' ? 'shield' : 'item'));
    const diamondAuthorized = opts.allowDiamondCraft === true;
    const allowIronCraft = opts.allowIronCraft !== false;
    const armorPiece: Readonly<Record<string, string>> = { head: 'helmet', torso: 'chestplate', legs: 'leggings', feet: 'boots' };
    const tiers = (arr: Array<[boolean, string]>): string[] => arr.filter(([ok]) => ok).map(([, n]) => n);

    let matches: (n: string) => boolean;
    let rankOf: (n: string) => number;
    let cands: string[] = [];
    if (kind === 'tool') {
      const mt = Math.max(1, req.minTier ?? 0, req.item ? cat.pickaxeTier(req.item) : 0);
      matches = (n) => cat.pickaxeTier(n) >= mt;
      rankOf = (n) => cat.pickaxeTier(n);
      cands = req.item && cat.pickaxeTier(req.item) >= mt
        ? [req.item]
        : tiers([[mt <= 4 && diamondAuthorized, 'diamond_pickaxe'], [mt <= 3 && allowIronCraft, 'iron_pickaxe'], [mt <= 2, 'stone_pickaxe'], [mt <= 1, 'wooden_pickaxe']]);
      if (!cands.length) cands = [tierToPickaxe(mt)];
    } else if (kind === 'armor') {
      const sl = req.slot ?? '', mr = Math.max(1, req.minRank ?? 1), pc = armorPiece[sl];
      matches = (n) => cat.armorSlotFor(n) === sl && cat.armorRank(n) >= mr;
      rankOf = (n) => (cat.armorSlotFor(n) === sl ? cat.armorRank(n) : 0);
      if (pc) cands = tiers([[diamondAuthorized, `diamond_${pc}`], [allowIronCraft, `iron_${pc}`], [true, `leather_${pc}`]]).filter((n) => cat.armorRank(n) >= mr);
    } else if (kind === 'weapon') {
      const mr = Math.max(0.1, req.minRank ?? 0.1);
      matches = (n) => cat.weaponRank(n) >= mr;
      rankOf = (n) => cat.weaponRank(n);
      cands = tiers([[diamondAuthorized, 'diamond_sword'], [allowIronCraft, 'iron_sword'], [true, 'stone_sword'], [true, 'wooden_sword']]).filter((n) => cat.weaponRank(n) >= mr);
    } else if (kind === 'shield') {
      matches = (n) => n === 'shield';
      rankOf = (n) => (n === 'shield' ? 1 : 0);
      cands = ['shield'];
    } else if (kind === 'food') {
      const foods = cat.SAFE_FOODS_RANKED;
      matches = (n) => foods.includes(stripNs(n));
      rankOf = (n) => { const idx = foods.indexOf(stripNs(n)); return idx < 0 ? 0 : foods.length - idx; };
      cands = ['bread'];
    } else {
      matches = typeof req.match === 'function' ? req.match : (n) => n === req.item;
      rankOf = typeof req.rank === 'function' ? req.rank : (n) => (matches(n) ? 1 : 0);
      cands = req.item ? [req.item] : [];
    }

    const resv = opts.minDurability ?? 0, goodWear = (s: InventorySlot) => !resv || core.durabilityLeft(s) >= resv;
    let lg: InventorySlot[] | null = null, la: InventorySlot[] | null = null;
    const refreshGear = async () => {
      const hasG = Object.keys(snap.inventory ?? {}).some((n) => matches(n) && Number.isFinite(core.durabilityLeft({ name: n }))) ||
        Object.values(snap.equipment ?? {}).some((n) => typeof n === 'string' && matches(n) && Number.isFinite(core.durabilityLeft({ name: n })));
      if (!resv || !hasG) return;
      const v = await activeMc.observe({ what: 'window' });
      if (Array.isArray(v?.playerSlots)) { lg = [...v.playerSlots, ...(v.armorSlots ?? [])]; la = v.armorSlots ?? []; }
    };
    const aIdx: Readonly<Record<string, number>> = { head: 5, torso: 6, legs: 7, feet: 8 };
    const wornEq = (n: string, es: string) => {
      if (!lg) return false;
      if (Object.hasOwn(aIdx, es)) { const w = (la ?? []).find((s) => s.slot === aIdx[es] && s.name === n); return Boolean(w && !goodWear(w)); }
      if (es === 'offhand') { const o = lg.find((s) => s.slot === 45 && s.name === n); return Boolean(o && !goodWear(o)); }
      return lg.some((s) => s.slot >= 9 && s.slot <= 44 && s.name === n && !goodWear(s));
    };
    const inspectCarried = (s: SnapshotLike | null | undefined) => {
      const eq = s?.equipment ?? {}, inv = s?.inventory ?? {};
      let bItem: string | null = null, bRank = -1, bSrc: string | null = null, bSlot: number | undefined, tot = 0;
      const eqs = kind === 'armor' ? [req.slot ?? ''] : kind === 'shield' ? ['offhand', 'hand'] : ['hand'];
      for (const es of eqs) {
        const en = eq[es];
        if (!en || !matches(en) || wornEq(en, es)) continue;
        const r = rankOf(en);
        if (r > bRank) { bRank = r; bItem = en; bSrc = 'equipment'; bSlot = undefined; }
      }
      for (const [n, c] of Object.entries(inv)) {
        if (c > 0 && matches(n)) {
          const bm = lg ? lg.filter((sl) => sl.slot >= 9 && sl.slot <= 44 && sl.name === n) : null;
          const sp = bm?.find((sl) => goodWear(sl)) ?? null;
          if (bm && bm.length > 0 && !sp) continue;
          tot += c;
          const r = rankOf(n);
          if (r > bRank) { bRank = r; bItem = n; bSrc = 'inventory'; bSlot = sp?.slot; }
        }
      }
      return { satisfied: minSatisfied === 1 ? bItem !== null : tot >= minSatisfied, item: bItem, source: bSrc, rank: bRank, totalMatching: tot, ...(bSlot !== undefined && { slot: bSlot }) };
    };

    await refreshGear();
    const carried = inspectCarried(snap);
    if (carried.satisfied) {
      return { ok: true, source: carried.source, item: carried.item, slot: carried.slot, alreadyEquipped: carried.source === 'equipment', snap };
    }

    if (opts.allowDrops !== false) {
      const sw = await sweepDrops({
        mc: activeMc,
        snap,
        radius: opts.dropRadius ?? 12,
        limit: 16,
        match: matches,
        rankOf,
        maxMoves: 3,
        maxAttemptsPerDrop: 1,
        checkSatisfied: (s: SnapshotLike) => inspectCarried(s).satisfied,
      });
      if (sw.fatal) return { ok: false, fatal: true, reason: sw.fatal, effects: sw.effects, snap: sw.snap ?? snap };
      snap = sw.snap ?? snap;
      if (sw.swept > 0) await refreshGear();
      const afterDrop = inspectCarried(snap);
      if (afterDrop.satisfied) return { ok: true, source: 'drop', item: afterDrop.item, slot: afterDrop.slot, snap };
    }

    if (container && opts.allowChestSearch !== false && typeof activeMc.use === 'function' && typeof activeMc.window === 'function') {
      const { discoverStorageContainers: dsc, withContainerWindow: wcw, resolveExactPartnerPos: rpp, findWindowDestSlot: fds, extractWindowMovedCount: ewm, applyWindowDeltas: awd, windowCapacityFor: wcf, canonicalChestKey: cck, STORAGE_WINDOW_FAMILIES: sf } = container;
      const cRad = Math.min(MAX_CHEST_SEARCH_RADIUS, Math.max(1, opts.chestSearchRadius ?? 16));
      const maxP = Math.min(MAX_BLIND_CHEST_PEEKS, Math.max(0, opts.maxChestPeeks ?? MAX_BLIND_CHEST_PEEKS));
      const negTtl = typeof opts.negativeCacheTtlMs === 'number' && Number.isFinite(opts.negativeCacheTtlMs) ? Math.max(0, opts.negativeCacheTtlMs) : NEGATIVE_CACHE_TTL_MS;
      const peeks = opts.peeksUsed ?? { count: 0 };
      const chk: Map<string, InventorySlot[]> = opts.checkedChests instanceof Map ? opts.checkedChests
        : (opts.checkedChests instanceof Set ? new Map([...opts.checkedChests].map((k) => [k, []])) : new Map());
      const skipP = new Set<string>(), visC = new Set<string>();
      const freshNeg = (m: RememberedContainer | null | undefined) => {
        if (!m || m.stale) return false;
        const ts = m.observedAt ?? m.updatedAt;
        return typeof ts === 'number' && Number.isFinite(ts) && (Date.now() - ts) <= negTtl;
      };
      const { entries: disc, rememberedByKey: remMap } = await dsc(activeMc, { snap, radius: cRad, limit: 12, includeNearby: peeks.count < maxP });
      const known: ChestCandidate[] = [], kKeys = new Set<string>(), blind: ChestCandidate[] = [];
      const addK = (pos: Pos, key: string, ms: InventorySlot[], distance: number, block: string, partnerPos: Pos | null, canonicalKey: string, isPrimary = 0) => {
        kKeys.add(key);
        known.push({ pos, key, isBlindPeek: false, bestRank: Math.max(...ms.map((it) => rankOf(it.name))), distance, block, partnerPos, canonicalKey, isPrimary });
      };
      for (const e of disc) {
        const sl = chk.has(e.key) ? chk.get(e.key) : (e.mem?.items ?? []);
        const ms = (sl ?? []).filter((it) => it && matches(it.name) && (it.count ?? 1) > 0);
        if (ms.length) addK(e.pos, e.key, ms, e.distance, e.block, e.partnerPos, e.canonicalKey, e.isPrimaryRemembered ? 1 : 0);
        else if (peeks.count < maxP && !chk.has(e.key) && !freshNeg(e.mem)) blind.push({ pos: e.pos, key: e.key, isBlindPeek: true, bestRank: 0, distance: e.distance, block: e.block, partnerPos: e.partnerPos, canonicalKey: e.canonicalKey, isPrimary: 0 });
      }
      for (const [ck, csl] of chk.entries()) {
        if (kKeys.has(ck) || !Array.isArray(csl)) continue;
        const ms = csl.filter((it) => it && matches(it.name) && (it.count ?? 1) > 0);
        if (!ms.length) continue;
        const [cx, cy, cz] = ck.split(',').map(Number), pos = { x: cx, y: cy, z: cz }, m = remMap.get(ck) ?? null, pp = m?.partnerPos ? floorPos(m.partnerPos) : null;
        addK(pos, ck, ms, snap?.pos ? dist3(snap.pos, pos) : 0, m?.containerType ?? 'chest', pp, cck(pos, pp), 1);
      }
      known.sort((a, b) => (b.bestRank - a.bestRank) || (a.distance - b.distance) || (b.isPrimary - a.isPrimary));
      const cands = [...known, ...blind];
      const closeFail = (r: WithWindowResult): AcquireResult => ({ ok: false, fatal: r.closeUnconfirmed === true, closeBlocked: r.closeBlocked, closeUnconfirmed: r.closeUnconfirmed, reason: r.closeReason, effects: r.closeEffects, snap });
      const winApi = activeMc.window;
      for (const cand of cands) {
        if (skipP.has(cand.key) || (cand.canonicalKey && visC.has(cand.canonicalKey))) continue;
        if (cand.isBlindPeek && (peeks.count >= maxP || chk.has(cand.key))) continue;
        let cFatal = false, cUnrec = false, afterM: Map<number, InventorySlot> | null = null, rppPos: Pos | null = null, took = false;
        const wr = await wcw(
          cand.pos,
          { mc: activeMc, snap, maxDist: 3.8, approachRange: 3, route: 'safe', acceptFamilies: sf, onOpened: () => { if (cand.isBlindPeek) peeks.count++; } },
          async (win, { opened, fenceArgs }) => {
            const am = new Map<number, InventorySlot>((win.containerSlots ?? []).filter((s) => s && s.count > 0).map((s) => [s.slot, { ...s }]));
            afterM = am;
            const iS = win.inventoryStart ?? (win.isPlayerInventory ? 9 : 27);
            rppPos = await rpp(activeMc, cand.pos, iS, cand.block, cand.partnerPos, opened, win);
            visC.add(cck(cand.pos, rppPos));
            if (rppPos) skipP.add(cellKey(rppPos.x, rppPos.y, rppPos.z));
            else if (cand.partnerPos) {
              const sk = cellKey(cand.partnerPos.x, cand.partnerPos.y, cand.partnerPos.z);
              for (const o of cands) if (o.key === sk) { o.partnerPos = null; o.canonicalKey = o.key; }
            }
            const uP = new Map<number, InventorySlot>((win.playerSlots ?? []).filter((s) => s && s.slot >= 9 && s.slot <= 44).map((s) => [playerWindowSlot(s, iS), { ...s }]));
            let cPart = false;
            const takeS = async (cs: InventorySlot, qty: number): Promise<number> => {
              const lim = cs.stackSize ?? cs.maxStackSize ?? getCatalog().maxStackSizeFor(cs.name);
              const dst = fds(uP, iS, iS + 36, cs, lim);
              if (dst < 0) return 0;
              const cur = uP.get(dst), qk = qty >= cs.count && wcf(uP, iS, iS + 36, cs) >= cs.count;
              const tk = qk ? cs.count : Math.min(cs.count, qty, (cur?.stackSize ?? cur?.maxStackSize ?? lim) - (cur?.count ?? 0));
              if (tk <= 0) return 0;
              const w = await winApi(qk ? { action: 'quickMove', slot: cs.slot, ...fenceArgs } : { action: 'move', from: cs.slot, to: dst, count: tk, ...fenceArgs });
              const pr = classifyReceipt(w);
              if (pr.isUnknown) { cFatal = true; return -1; }
              if (pr.isNotSent || (w?.status !== 'ok' && w?.status !== 'partial')) return 0;
              const mv = ewm(w, cs.slot, cs.count, dst, { invStart: iS, direction: 'to_player', itemName: cs.name, sourceItem: cs });
              cPart = pr.isPartial || w.status === 'partial';
              if (mv === 0 && w.changedSlots?.length) { cPart = cUnrec = true; return 0; }
              if (mv > 0) {
                took = true;
                if (!awd(uP, iS, iS + 36, w)) {
                  if (qk) {
                    const fr = await activeMc.observe({ what: 'window' });
                    uP.clear();
                    for (const sl of fr?.playerSlots ?? []) if (sl.slot >= 9 && sl.slot <= 44) uP.set(playerWindowSlot(sl, iS), sl);
                  } else uP.set(dst, { ...cs, count: (cur?.count ?? 0) + mv });
                }
                const lf = cs.count - mv;
                if (lf <= 0) am.delete(cs.slot); else am.set(cs.slot, { ...cs, count: lf });
              }
              return mv;
            };
            let need = needCount === 1 ? 1 : Math.max(0, needCount - inspectCarried(snap).totalMatching);
            for (const cs of (win.containerSlots ?? []).filter((s) => s && s.count > 0 && matches(s.name) && goodWear(s)).sort((a, b) => rankOf(b.name) - rankOf(a.name))) {
              if (need <= 0 || cFatal || cPart) break;
              const mv = await takeS(cs, need);
              if (mv < 0) break;
              if (mv > 0) {
                need = Math.max(0, need - mv);
                for (const ex of (Array.isArray(opts.extraPulls) ? opts.extraPulls : [])) {
                  if (ex?.matches?.(cs.name)) { const r = ex.rankOf ? ex.rankOf(cs.name) : 1; if (Number.isFinite(r)) ex.minBestRank = Math.max(ex.minBestRank ?? 0, r); }
                }
              }
            }
            for (const ex of (!cFatal && !cPart && Array.isArray(opts.extraPulls) ? opts.extraPulls : [])) {
              if (cFatal || cPart || typeof ex?.matches !== 'function') continue;
              const em = [...am.values()].filter((s) => s && s.count > 0 && ex.matches!(s.name)).sort((a, b) => (ex.rankOf?.(b.name) ?? 0) - (ex.rankOf?.(a.name) ?? 0));
              if (!em.length) continue;
              const top = em[0], tr = ex.rankOf ? ex.rankOf(top.name) : 1;
              if (typeof ex.minBestRank === 'number' && Number.isFinite(ex.minBestRank) && tr <= ex.minBestRank) continue;
              const mv = await takeS(top, Math.max(1, ex.count ?? 1));
              if (mv < 0) break;
              if (mv > 0 && Number.isFinite(tr)) ex.minBestRank = Math.max(ex.minBestRank ?? 0, tr);
            }
          }
        );
        if (wr.fatal) return { ok: false, fatal: true, reason: wr.reason, effects: wr.effects, snap };
        const markV = (k: string, val: InventorySlot[]) => { chk.set(k, val); if (opts.checkedChests instanceof Set) opts.checkedChests.add(cand.key); };
        if (afterM !== null) {
          const arr = [...(afterM as Map<number, InventorySlot>).values()];
          markV(cand.key, arr);
          if (rppPos !== null) { const rp = rppPos as Pos; chk.set(cellKey(rp.x, rp.y, rp.z), arr); }
        } else if (wr.reason === 'window_mismatch' || wr.reason === 'incompatible_window_type') markV(cand.key, []);
        if ((wr.closeUnconfirmed || wr.closeBlocked) && !wr.ok) return closeFail(wr);
        if (!wr.ok) continue;
        if (cFatal) return { ok: false, fatal: true, reason: 'unconfirmed_effect', effects: 'unknown', snap };
        if (took) { snap = await activeMc.observe({ what: 'state' }); await refreshGear(); }
        else if (wr.snap) snap = wr.snap;
        if (wr.closeUnconfirmed || wr.closeBlocked) return closeFail(wr);
        if (cUnrec) return { ok: false, reason: 'window_move_unreconciled', effects: 'partial', snap };
        const ac = inspectCarried(snap);
        if (ac.satisfied) return { ok: true, source: 'chest', item: ac.item, slot: ac.slot, chestPos: cand.pos, snap };
      }
    }

    let lastCraftReason: string | null = null;
    if (opts.allowCraft === false) lastCraftReason = kind === 'tool' ? 'missing_tool' : 'craft_disabled';
    else if (opts.maxCrafts === 0 || (opts.craftCounter && opts.craftCounter.left <= 0)) {
      lastCraftReason = opts.maxCrafts === 0 ? 'craft_disabled' : 'craft_budget_exhausted';
    } else if (cands.length > 0) {
      const craftFn = typeof opts.craftFn === 'function'
        ? opts.craftFn
        : (itemName: string, qty: number) => craftRecipe(itemName, qty, { ...opts, mc: activeMc, snap, allowDiamondCraft: diamondAuthorized });
      for (const cand of cands) {
        if (cand.startsWith('diamond_') && !diamondAuthorized) {
          lastCraftReason = 'diamond_craft_requires_approval';
          continue;
        }
        const crafted = await craftFn(cand, needCount);
        if (crafted?.snap) snap = crafted.snap;
        if (crafted?.fatal) return { ok: false, fatal: true, reason: crafted.reason, effects: crafted.effects, snap };
        if (crafted?.ok) {
          if (!crafted.snap) snap = await activeMc.observe({ what: 'state' });
          await refreshGear();
          const afterCraft = inspectCarried(snap);
          if (afterCraft.satisfied) {
            return { ok: true, source: 'craft', item: afterCraft.item, slot: afterCraft.slot, crafted: crafted.crafted ?? needCount, snap };
          }
        }
        if (lastCraftReason !== 'diamond_craft_requires_approval') lastCraftReason = crafted?.reason ?? lastCraftReason;
      }
    }
    return { ok: false, reason: lastCraftReason ?? 'acquire_failed', snap };
  };

  return {
    ensureCraftingTable,
    makeIngredientFilter,
    prepareCraftInputs,
    craftRecipe,
    acquireItemOrGear,
  };
}
