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
    const existing = await activeMc.find({ kind: 'blocks', name: 'crafting_table', radius: opts.radius ?? 4, limit: 1 });
    if (existing.length > 0) return { ok: true, pos: existing[0].pos, snap };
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
    return craft.placeStation('crafting_table', snap, opts);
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
      const table = useStation && (await activeMc.find({ kind: 'blocks', name: 'crafting_table', radius: 4, limit: 1 })).length > 0;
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
        snap = applied.snap ?? snap;
      }
      recipe = await findRecipe();
    }
    if ((opts.ensureTable ?? opts.useTable) && useTableFlag && (recipe?.requiresTable || !recipe)) {
      const tbl = await ensureCraftingTable(snap, {
        mc: activeMc,
        allowPlaceTable: opts.allowPlaceTable !== false,
        allowCraftTable: opts.allowCraftTable !== false,
        isIngredientAllowed: ingAllowed,
        craftCounter: counter,
        tolerateMissingFloor: opts.tolerateMissingFloor ?? true,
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
    let craftCandidates: string[] = [];
    if (kind === 'tool') {
      const minTier = Math.max(1, req.minTier ?? 0, req.item ? cat.pickaxeTier(req.item) : 0);
      matches = (n) => cat.pickaxeTier(n) >= minTier;
      rankOf = (n) => cat.pickaxeTier(n);
      craftCandidates = req.item && cat.pickaxeTier(req.item) >= minTier
        ? [req.item]
        : tiers([[minTier <= 4 && diamondAuthorized, 'diamond_pickaxe'], [minTier <= 3 && allowIronCraft, 'iron_pickaxe'], [minTier <= 2, 'stone_pickaxe'], [minTier <= 1, 'wooden_pickaxe']]);
      if (!craftCandidates.length) craftCandidates = [tierToPickaxe(minTier)];
    } else if (kind === 'armor') {
      const slot = req.slot ?? '';
      const minRank = Math.max(1, req.minRank ?? 1);
      const piece = armorPiece[slot];
      matches = (n) => cat.armorSlotFor(n) === slot && cat.armorRank(n) >= minRank;
      rankOf = (n) => (cat.armorSlotFor(n) === slot ? cat.armorRank(n) : 0);
      if (piece) {
        craftCandidates = tiers([[diamondAuthorized, `diamond_${piece}`], [allowIronCraft, `iron_${piece}`], [true, `leather_${piece}`]])
          .filter((n) => cat.armorRank(n) >= minRank);
      }
    } else if (kind === 'weapon') {
      const minRank = Math.max(0.1, req.minRank ?? 0.1);
      matches = (n) => cat.weaponRank(n) >= minRank;
      rankOf = (n) => cat.weaponRank(n);
      craftCandidates = tiers([[diamondAuthorized, 'diamond_sword'], [allowIronCraft, 'iron_sword'], [true, 'stone_sword'], [true, 'wooden_sword']])
        .filter((n) => cat.weaponRank(n) >= minRank);
    } else if (kind === 'shield') {
      matches = (n) => n === 'shield';
      rankOf = (n) => (n === 'shield' ? 1 : 0);
      craftCandidates = ['shield'];
    } else if (kind === 'food') {
      const foods = cat.SAFE_FOODS_RANKED;
      matches = (n) => foods.includes(stripNs(n));
      rankOf = (n) => {
        const idx = foods.indexOf(stripNs(n));
        return idx < 0 ? 0 : foods.length - idx;
      };
      craftCandidates = ['bread'];
    } else {
      matches = typeof req.match === 'function' ? req.match : (n) => n === req.item;
      rankOf = typeof req.rank === 'function' ? req.rank : (n) => (matches(n) ? 1 : 0);
      craftCandidates = req.item ? [req.item] : [];
    }

    const reserve = opts.minDurability ?? 0;
    const goodWear = (s: InventorySlot) => !reserve || core.durabilityLeft(s) >= reserve;
    let liveGear: InventorySlot[] | null = null;
    let liveArmor: InventorySlot[] | null = null;
    const refreshGear = async () => {
      const carriesGear = Object.keys(snap.inventory ?? {}).some((name) => matches(name) && Number.isFinite(core.durabilityLeft({ name }))) ||
        Object.values(snap.equipment ?? {}).some((name) => typeof name === 'string' && matches(name) && Number.isFinite(core.durabilityLeft({ name })));
      if (!reserve || !carriesGear) return;
      const view = await activeMc.observe({ what: 'window' });
      if (Array.isArray(view?.playerSlots)) {
        liveGear = [...view.playerSlots, ...(view.armorSlots ?? [])];
        liveArmor = view.armorSlots ?? [];
      }
    };
    const armorSlotIdx: Readonly<Record<string, number>> = { head: 5, torso: 6, legs: 7, feet: 8 };
    const isEquippedWorn = (name: string, eqSlot: string) => {
      if (!liveGear) return false;
      if (Object.hasOwn(armorSlotIdx, eqSlot)) {
        const wornSlot = (liveArmor ?? []).find((s) => s.slot === armorSlotIdx[eqSlot] && s.name === name);
        return Boolean(wornSlot && !goodWear(wornSlot));
      }
      if (eqSlot === 'offhand') {
        const off = liveGear.find((s) => s.slot === 45 && s.name === name);
        return Boolean(off && !goodWear(off));
      }
      return liveGear.some((s) => s.slot >= 9 && s.slot <= 44 && s.name === name && !goodWear(s));
    };
    const inspectCarried = (s: SnapshotLike | null | undefined) => {
      const eq = s?.equipment ?? {};
      const inv = s?.inventory ?? {};
      let bestItem: string | null = null;
      let bestRank = -1;
      let bestSource: string | null = null;
      let bestSlot: number | undefined;
      let totalMatching = 0;
      const eqSlots = kind === 'armor' ? [req.slot ?? ''] : kind === 'shield' ? ['offhand', 'hand'] : ['hand'];
      for (const es of eqSlots) {
        const eqName = eq[es];
        if (!eqName || !matches(eqName) || isEquippedWorn(eqName, es)) continue;
        const r = rankOf(eqName);
        if (r > bestRank) {
          bestRank = r;
          bestItem = eqName;
          bestSource = 'equipment';
          bestSlot = undefined;
        }
      }
      for (const [name, c] of Object.entries(inv)) {
        if (c > 0 && matches(name)) {
          const bagMatches = liveGear ? liveGear.filter((sl) => sl.slot >= 9 && sl.slot <= 44 && sl.name === name) : null;
          const spare = bagMatches?.find((sl) => goodWear(sl)) ?? null;
          if (bagMatches && bagMatches.length > 0 && !spare) continue;
          totalMatching += c;
          const r = rankOf(name);
          if (r > bestRank) {
            bestRank = r;
            bestItem = name;
            bestSource = 'inventory';
            bestSlot = spare?.slot;
          }
        }
      }
      return {
        satisfied: minSatisfied === 1 ? bestItem !== null : totalMatching >= minSatisfied,
        item: bestItem,
        source: bestSource,
        rank: bestRank,
        totalMatching,
        ...(bestSlot !== undefined && { slot: bestSlot }),
      };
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
      const {
        discoverStorageContainers,
        withContainerWindow,
        resolveExactPartnerPos,
        findWindowDestSlot,
        extractWindowMovedCount,
        applyWindowDeltas,
        windowCapacityFor,
        canonicalChestKey,
        STORAGE_WINDOW_FAMILIES,
      } = container;
      const chestRadius = Math.min(MAX_CHEST_SEARCH_RADIUS, Math.max(1, opts.chestSearchRadius ?? 16));
      const maxChestPeeks = Math.min(MAX_BLIND_CHEST_PEEKS, Math.max(0, opts.maxChestPeeks ?? MAX_BLIND_CHEST_PEEKS));
      const negativeCacheTtlMs = typeof opts.negativeCacheTtlMs === 'number' && Number.isFinite(opts.negativeCacheTtlMs)
        ? Math.max(0, opts.negativeCacheTtlMs)
        : NEGATIVE_CACHE_TTL_MS;
      const peeksUsed = opts.peeksUsed ?? { count: 0 };
      const checkedChests: Map<string, InventorySlot[]> = opts.checkedChests instanceof Map
        ? opts.checkedChests
        : (opts.checkedChests instanceof Set ? new Map([...opts.checkedChests].map((k) => [k, []])) : new Map());
      const skipPartnerKeys = new Set<string>();
      const visitedCanonicalKeys = new Set<string>();
      const isFreshNeg = (mem: RememberedContainer | null | undefined) => {
        if (!mem || mem.stale) return false;
        const ts = mem.observedAt ?? mem.updatedAt;
        return typeof ts === 'number' && Number.isFinite(ts) && (Date.now() - ts) <= negativeCacheTtlMs;
      };
      const { entries: discovered, rememberedByKey } = await discoverStorageContainers(activeMc, {
        snap, radius: chestRadius, limit: 12, includeNearby: peeksUsed.count < maxChestPeeks,
      });

      const knownWithItem: ChestCandidate[] = [];
      const knownPosKeys = new Set<string>();
      const blindCandidates: ChestCandidate[] = [];
      const addKnown = (
        pos: Pos,
        key: string,
        matched: InventorySlot[],
        distance: number,
        block: string,
        partnerPos: Pos | null,
        canonicalKey: string,
        isPrimary = 0,
      ) => {
        knownPosKeys.add(key);
        knownWithItem.push({
          pos, key, isBlindPeek: false, bestRank: Math.max(...matched.map((it) => rankOf(it.name))),
          distance, block, partnerPos, canonicalKey, isPrimary,
        });
      };
      for (const e of discovered) {
        const slots = checkedChests.has(e.key) ? checkedChests.get(e.key) : (e.mem?.items ?? []);
        const matched = (slots ?? []).filter((it) => it && matches(it.name) && (it.count ?? 1) > 0);
        if (matched.length > 0) addKnown(e.pos, e.key, matched, e.distance, e.block, e.partnerPos, e.canonicalKey, e.isPrimaryRemembered ? 1 : 0);
        else if (peeksUsed.count < maxChestPeeks && !checkedChests.has(e.key) && !isFreshNeg(e.mem)) {
          blindCandidates.push({
            pos: e.pos, key: e.key, isBlindPeek: true, bestRank: 0, distance: e.distance,
            block: e.block, partnerPos: e.partnerPos, canonicalKey: e.canonicalKey, isPrimary: 0,
          });
        }
      }
      for (const [ck, cachedSlots] of checkedChests.entries()) {
        if (knownPosKeys.has(ck) || !Array.isArray(cachedSlots)) continue;
        const matched = cachedSlots.filter((it) => it && matches(it.name) && (it.count ?? 1) > 0);
        if (!matched.length) continue;
        const [cx, cy, cz] = ck.split(',').map(Number);
        const pos = { x: cx, y: cy, z: cz };
        const mem = rememberedByKey.get(ck) ?? null;
        const pp = mem?.partnerPos ? floorPos(mem.partnerPos) : null;
        addKnown(pos, ck, matched, snap?.pos ? dist3(snap.pos, pos) : 0, mem?.containerType ?? 'chest', pp, canonicalChestKey(pos, pp), 1);
      }
      knownWithItem.sort((a, b) => (b.bestRank - a.bestRank) || (a.distance - b.distance) || (b.isPrimary - a.isPrimary));

      const candidateChests = [...knownWithItem, ...blindCandidates];
      const closeFailure = (r: WithWindowResult): AcquireResult => ({
        ok: false, fatal: r.closeUnconfirmed === true, closeBlocked: r.closeBlocked,
        closeUnconfirmed: r.closeUnconfirmed, reason: r.closeReason, effects: r.closeEffects, snap,
      });

      const winApi = activeMc.window;
      for (const cand of candidateChests) {
        if (skipPartnerKeys.has(cand.key) || (cand.canonicalKey && visitedCanonicalKeys.has(cand.canonicalKey))) continue;
        if (cand.isBlindPeek && (peeksUsed.count >= maxChestPeeks || checkedChests.has(cand.key))) continue;
        let chestFatal = false;
        let chestUnreconciled = false;
        let cachedAfter: Map<number, InventorySlot> | null = null;
        let resolvedPartnerPos: Pos | null = null;
        let withdrewAny = false;
        const winRes = await withContainerWindow(
          cand.pos,
          { mc: activeMc, snap, maxDist: 3.8, approachRange: 3, route: 'safe', acceptFamilies: STORAGE_WINDOW_FAMILIES, onOpened: () => { if (cand.isBlindPeek) peeksUsed.count++; } },
          async (win, { opened, fenceArgs }) => {
            const afterMap = new Map<number, InventorySlot>(
              (win.containerSlots ?? []).filter((s) => s && s.count > 0).map((s) => [s.slot, { ...s }])
            );
            cachedAfter = afterMap;
            const invStart = win.inventoryStart ?? (win.isPlayerInventory ? 9 : 27);
            resolvedPartnerPos = await resolveExactPartnerPos(activeMc, cand.pos, invStart, cand.block, cand.partnerPos, opened, win);
            visitedCanonicalKeys.add(canonicalChestKey(cand.pos, resolvedPartnerPos));
            if (resolvedPartnerPos) skipPartnerKeys.add(cellKey(resolvedPartnerPos.x, resolvedPartnerPos.y, resolvedPartnerPos.z));
            else if (cand.partnerPos) {
              const stalePk = cellKey(cand.partnerPos.x, cand.partnerPos.y, cand.partnerPos.z);
              for (const other of candidateChests) {
                if (other.key === stalePk) {
                  other.partnerPos = null;
                  other.canonicalKey = other.key;
                }
              }
            }
            const usedPlayer = new Map<number, InventorySlot>(
              (win.playerSlots ?? []).filter((s) => s && s.slot >= 9 && s.slot <= 44).map((s) => [playerWindowSlot(s, invStart), { ...s }])
            );
            let chestPartial = false;
            const withdrawSlot = async (cSlot: InventorySlot, qty: number): Promise<number> => {
              const limit = cSlot.stackSize ?? cSlot.maxStackSize ?? getCatalog().maxStackSizeFor(cSlot.name);
              const dst = findWindowDestSlot(usedPlayer, invStart, invStart + 36, cSlot, limit);
              if (dst < 0) return 0;
              const cur = usedPlayer.get(dst);
              const quick = qty >= cSlot.count && windowCapacityFor(usedPlayer, invStart, invStart + 36, cSlot) >= cSlot.count;
              const take = quick ? cSlot.count : Math.min(cSlot.count, qty, (cur?.stackSize ?? cur?.maxStackSize ?? limit) - (cur?.count ?? 0));
              if (take <= 0) return 0;
              const w = await winApi(
                quick
                  ? { action: 'quickMove', slot: cSlot.slot, ...fenceArgs }
                  : { action: 'move', from: cSlot.slot, to: dst, count: take, ...fenceArgs }
              );
              const proof = classifyReceipt(w);
              if (proof.isUnknown) { chestFatal = true; return -1; }
              if (proof.isNotSent || (w?.status !== 'ok' && w?.status !== 'partial')) return 0;
              const moved = extractWindowMovedCount(w, cSlot.slot, cSlot.count, dst, { invStart, direction: 'to_player', itemName: cSlot.name, sourceItem: cSlot });
              chestPartial = proof.isPartial || w.status === 'partial';
              if (moved === 0 && w.changedSlots?.length) {
                chestPartial = chestUnreconciled = true;
                return 0;
              }
              if (moved > 0) {
                withdrewAny = true;
                if (!applyWindowDeltas(usedPlayer, invStart, invStart + 36, w)) {
                  if (quick) {
                    const fresh = await activeMc.observe({ what: 'window' });
                    usedPlayer.clear();
                    for (const slot of fresh?.playerSlots ?? []) {
                      if (slot.slot >= 9 && slot.slot <= 44) usedPlayer.set(playerWindowSlot(slot, invStart), slot);
                    }
                  } else {
                    usedPlayer.set(dst, { ...cSlot, count: (cur?.count ?? 0) + moved });
                  }
                }
                const left = cSlot.count - moved;
                if (left <= 0) afterMap.delete(cSlot.slot);
                else afterMap.set(cSlot.slot, { ...cSlot, count: left });
              }
              return moved;
            };
            let stillNeed = needCount === 1 ? 1 : Math.max(0, needCount - inspectCarried(snap).totalMatching);
            for (const cSlot of (win.containerSlots ?? []).filter((s) => s && s.count > 0 && matches(s.name) && goodWear(s)).sort((a, b) => rankOf(b.name) - rankOf(a.name))) {
              if (stillNeed <= 0 || chestFatal || chestPartial) break;
              const moved = await withdrawSlot(cSlot, stillNeed);
              if (moved < 0) break;
              if (moved > 0) {
                stillNeed = Math.max(0, stillNeed - moved);
                for (const ex of (Array.isArray(opts.extraPulls) ? opts.extraPulls : [])) {
                  if (ex?.matches?.(cSlot.name)) {
                    const r = ex.rankOf ? ex.rankOf(cSlot.name) : 1;
                    if (Number.isFinite(r)) ex.minBestRank = Math.max(ex.minBestRank ?? 0, r);
                  }
                }
              }
            }
            for (const ex of (!chestFatal && !chestPartial && Array.isArray(opts.extraPulls) ? opts.extraPulls : [])) {
              if (chestFatal || chestPartial || typeof ex?.matches !== 'function') continue;
              const em = [...afterMap.values()]
                .filter((s) => s && s.count > 0 && ex.matches!(s.name))
                .sort((a, b) => (ex.rankOf?.(b.name) ?? 0) - (ex.rankOf?.(a.name) ?? 0));
              if (!em.length) continue;
              const top = em[0];
              const tr = ex.rankOf ? ex.rankOf(top.name) : 1;
              if (typeof ex.minBestRank === 'number' && Number.isFinite(ex.minBestRank) && tr <= ex.minBestRank) continue;
              const moved = await withdrawSlot(top, Math.max(1, ex.count ?? 1));
              if (moved < 0) break;
              if (moved > 0 && Number.isFinite(tr)) ex.minBestRank = Math.max(ex.minBestRank ?? 0, tr);
            }
          }
        );
        if (winRes.fatal) return { ok: false, fatal: true, reason: winRes.reason, effects: winRes.effects, snap };
        const markVisited = (k: string, val: InventorySlot[]) => {
          checkedChests.set(k, val);
          if (opts.checkedChests instanceof Set) opts.checkedChests.add(cand.key);
        };
        if (cachedAfter !== null) {
          const arr = [...(cachedAfter as Map<number, InventorySlot>).values()];
          markVisited(cand.key, arr);
          if (resolvedPartnerPos !== null) {
            const rp = resolvedPartnerPos as Pos;
            checkedChests.set(cellKey(rp.x, rp.y, rp.z), arr);
          }
        } else if (winRes.reason === 'window_mismatch' || winRes.reason === 'incompatible_window_type') {
          markVisited(cand.key, []);
        }
        if ((winRes.closeUnconfirmed || winRes.closeBlocked) && !winRes.ok) return closeFailure(winRes);
        if (!winRes.ok) continue;
        if (chestFatal) return { ok: false, fatal: true, reason: 'unconfirmed_effect', effects: 'unknown', snap };
        if (withdrewAny) {
          snap = await activeMc.observe({ what: 'state' });
          await refreshGear();
        } else if (winRes.snap) {
          snap = winRes.snap;
        }
        if (winRes.closeUnconfirmed || winRes.closeBlocked) return closeFailure(winRes);
        if (chestUnreconciled) return { ok: false, reason: 'window_move_unreconciled', effects: 'partial', snap };
        const afterChest = inspectCarried(snap);
        if (afterChest.satisfied) {
          return { ok: true, source: 'chest', item: afterChest.item, slot: afterChest.slot, chestPos: cand.pos, snap };
        }
      }
    }

    let lastCraftReason: string | null = null;
    if (opts.allowCraft === false) lastCraftReason = kind === 'tool' ? 'missing_tool' : 'craft_disabled';
    else if (opts.maxCrafts === 0 || (opts.craftCounter && opts.craftCounter.left <= 0)) {
      lastCraftReason = opts.maxCrafts === 0 ? 'craft_disabled' : 'craft_budget_exhausted';
    } else if (craftCandidates.length > 0) {
      const craftFn = typeof opts.craftFn === 'function'
        ? opts.craftFn
        : (itemName: string, qty: number) => craftRecipe(itemName, qty, { ...opts, mc: activeMc, snap, allowDiamondCraft: diamondAuthorized });
      for (const cand of craftCandidates) {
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
