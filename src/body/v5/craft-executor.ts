import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../contracts/index.js';
import type { DriverOperationHandle, MineflayerDriverHost } from '../driver-types.js';
import type { WindowClickPin, WindowTransport } from '../inventory/window-transport.js';
import { notSent } from '../placement-verifier.js';
import { sendBlockPlace } from '../protocol/input-763.js';
import { canWriteClientPacket, writeClientPacket } from '../protocol/protocol-adapter.js';
import { key } from '../navigation/terrain.js';
import {
  STORAGE_SLOTS_END,
  STORAGE_SLOTS_START,
  itemVariantKey,
  simulateCraft,
  type SimulateCraftOptions,
} from '../inventory/capacity.js';
import { isHighValueEnchanted } from '../inventory/item-ref.js';
import {
  abortable,
  dispatchInput,
  error,
  inventoryFull,
  recipeInventory,
  samePoint,
  vec,
  wholeNotSent,
} from '../world/driver-helpers.js';
import type { RecipeItemEntry } from '../world/types.js';
import {
  asRecord,
  errorCode,
  errorMessage,
  type BlockLike,
  type ConnectedMineflayerBotLike,
  type MinecraftDataLike,
  type OperationContextLike,
  type SlotItemLike,
  type UnknownRecord,
  type Vec3Like,
  type WindowLike,
} from '../protocol/types.js';

type CraftPinLike = WindowClickPin;

interface CraftRepetitionState {
  before: number;
  generation: number;
  done: PromiseWithResolvers<void>;
  output: boolean;
  resultSent?: boolean;
  pin?: CraftPinLike;
}

interface RecipeDeltaEntry {
  id: number;
  count: number;
}

interface RecipeLike {
  requiresTable?: boolean;
  result: { id?: number; count: number };
  delta: RecipeDeltaEntry[];
  [key: string]: unknown;
}

interface SimulateCraftResult {
  ok: boolean;
  reason?: string;
  missing?: unknown;
}

interface CraftArgs {
  item: string;
  count: number;
  useTable?: boolean;
}

interface CraftContext extends OperationContextLike {
  table?: Vec3Like;
  recipe?: {
    yield?: number;
    cost?: Record<string, number>;
    returns?: RecipeItemEntry[] | null;
    [key: string]: unknown;
  };
  allowEnchantedIngredients?: boolean;
}

interface FindRecipesArgs {
  name?: string;
  limit?: number;
  useTable?: boolean;
}

function waitOp<T>(op: OperationContextLike, value: Promise<T> | T): Promise<Awaited<T>> {
  const fn = op.wait;
  if (typeof fn === 'function') {
    return (fn as (v: Promise<T> | T) => Promise<Awaited<T>>)(value);
  }
  return Promise.resolve(value) as Promise<Awaited<T>>;
}

function asRecipe(value: unknown): RecipeLike | null {
  if (!value || typeof value !== 'object') return null;
  const r = value as Record<string, unknown>;
  const result = asRecord(r.result);
  if (!result || typeof result.count !== 'number' || !Array.isArray(r.delta)) return null;
  return value as RecipeLike;
}

function runSimulateCraft(ledger: unknown, recipeSpec: SimulateCraftOptions, data: MinecraftDataLike | null | undefined): SimulateCraftResult {
  return simulateCraft(ledger, recipeSpec, data ?? null) as SimulateCraftResult;
}

function getSyncWindowFn(bot: ConnectedMineflayerBotLike): ((win: WindowLike) => unknown) | null {
  const fn = bot._syncWindow;
  return typeof fn === 'function' ? (fn as (win: WindowLike) => unknown) : null;
}

export class CraftExecutor {
  readonly driver: MineflayerDriverHost;
  readonly windowTransport: WindowTransport;

  constructor(driver: MineflayerDriverHost, windowTransport: WindowTransport) {
    this.driver = driver;
    this.windowTransport = windowTransport;
  }

  private async withStationInput<T>(
    block: BlockLike,
    op: DriverOperationHandle,
    run: () => Promise<T> | T,
    isAllowed: () => boolean = () => true
  ): Promise<Awaited<T>> {
    const { bot, guard } = op, pos = block.position;
    const preflight = (witness?: UnknownRecord | null) => {
      guard();
      if (!isAllowed()) throw notSent(error(E.POLICY_DENIED, 'Station use denied by policy.', undefined));
      const live = this.driver.rawBlock(pos);
      const hit = live?.name === block.name && live?.stateId === block.stateId ? this.driver.workHit('use', pos, bot, { witness }) : null;
      if (!hit) throw notSent(error(E.OUT_OF_REACH, 'Station is not reachable from the actual stance.', undefined));
      return hit;
    };
    const aim = preflight();
    const aimPoint = aim.point;
    if (aimPoint) await waitOp(op, dispatchInput(op, () => bot.lookAt?.(vec(aimPoint), true)));
    guard();
    preflight(aim);
    // Mineflayer's craft/openFurnace open via activateBlock. Bind that
    // synchronous send to this station, witness and lease for this call only.
    const original = bot.activateBlock;
    const activate = async (requested: BlockLike): Promise<void> => {
      if (key(requested.position) !== key(pos)) throw notSent(error(E.POLICY_DENIED, 'Station changed before opening.', undefined));
      const hit = preflight(aim);
      const hitNormal = hit.normal && typeof hit.normal === 'object' ? (hit.normal as Vec3Like) : undefined;
      const hitDelta = hit.delta && typeof hit.delta === 'object' ? (hit.delta as Vec3Like) : undefined;
      dispatchInput(op, () => sendBlockPlace(bot, { pos, normal: hitNormal, cursor: hitDelta }));
    };
    bot.activateBlock = activate;
    const restore = () => { if (bot.activateBlock === activate) bot.activateBlock = original; };
    let work: Promise<T>;
    try { work = Promise.resolve(run()); }
    catch (err) { restore(); throw err; }
    return waitOp(op, work.finally(restore));
  }

  craft({ item, count, useTable }: CraftArgs, ctx: CraftContext = {}) {
    return this.driver.operation(ctx, async (op: DriverOperationHandle) => {
      const { bot, guard, signal, epoch } = op, s = this.driver.session, ledger = this.driver.ledger;
      const registry = bot.registry;
      const rawItemDef = registry?.itemsByName?.[item];
      const id = typeof rawItemDef?.id === 'number' ? rawItemDef.id : undefined;
      if (id === undefined) throw wholeNotSent(error(E.BAD_ARGUMENT, 'Unknown craft item: ' + item, undefined));
      const policy = this.driver.navigationPort?.blockPolicy ?? this.driver.blockPolicy;
      const profileName = this.driver.navigationPort?.profile ?? this.driver.profile?.name;
      const canUseTable = (pos: Vec3Like | null | undefined): boolean => {
        if (!pos) return false;
        const dim = bot.game?.dimension;
        if (this.driver.isProtectedCell?.(pos, dim)) return false;
        return !policy || policy.checkUse({
          worldProfile: profileName,
          dimension: dim,
          pos,
          bufferRadius: 1,
          actionKind: 'facility',
          blockName: 'crafting_table',
        }).allowed;
      };
      let openedHere: { window: WindowLike; generation: number | null | undefined; pos: Vec3Like } | null = null;
      const isOpenTableAt = (pos: Vec3Like): boolean => {
        const win = bot.currentWindow;
        if (!win || !/crafting/i.test(String(win.type ?? '')) || ledger.current?.window !== win) return false;
        if (openedHere?.window === win && openedHere.generation === ledger.windowGeneration && samePoint(openedHere.pos, pos)) return true;
        const opened = s?.lastOpenedContainer;
        return opened?.block === 'crafting_table' && opened.windowId === win.id && opened.epoch === epoch &&
          opened.dimension === bot.game?.dimension && opened.generation === ledger.windowGeneration && samePoint(opened.pos, pos);
      };
      const tableMatchPos = ctx.table;
      const table: BlockLike | null = useTable
        ? (await this.driver.findBlocksAsync({ block: 'crafting_table', radius: 5, limit: 64 }, op))
            .map((m) => (m.pos && typeof m.pos === 'object' ? this.driver.rawBlock(m.pos as Vec3Like) : null))
            .find((b): b is BlockLike => Boolean(
              b &&
              b.name === 'crafting_table' &&
              (!tableMatchPos || (['x', 'y', 'z'] as const).every(k => b.position[k] === tableMatchPos[k])) &&
              canUseTable(b.position) &&
              (bot.currentWindow ? isOpenTableAt(b.position) : this.driver.workHit('use', b.position, bot))
            )) ?? null
        : null;
      if (useTable && bot.currentWindow && !table) throw notSent(error(E.BODY_BUSY, 'No matching crafting table window.', undefined));
      const unconfirmed = (message: string, dispatch = 'sent') => new ContractError(E.UNCONFIRMED_EFFECT, message, {
        details: { effects: FX.UNKNOWN, dispatch, item },
      });
      let repetition: CraftRepetitionState | null = null;
      const batchState: { pin: CraftPinLike | null } = { pin: null };
      const reuseOpenTable = (activeTable: BlockLike, pin: CraftPinLike, run: () => Promise<void> | undefined) => {
        // Mineflayer calls activateBlock and registers its window-open waiter
        // synchronously. Give just that waiter the pinned window, not a fake open event.
        const { activateBlock } = bot;
        const addListenerFn = typeof bot.addListener === 'function'
          ? (bot.addListener as (this: ConnectedMineflayerBotLike, event: string, listener: (...args: unknown[]) => void) => ConnectedMineflayerBotLike)
          : null;
        const descriptor = Object.getOwnPropertyDescriptor(bot, 'addListener');
        let awaiting = false;
        bot.activateBlock = async (block: BlockLike): Promise<void> => {
          guard();
          if (bot.currentWindow !== pin.window || !samePoint(block.position, activeTable.position)) {
            pin.blocked = true;
            throw notSent(error(E.BODY_BUSY, 'Crafting table window changed before reuse.', undefined));
          }
          awaiting = true;
        };
        bot.addListener = function (this: ConnectedMineflayerBotLike, event: string, listener: (...args: unknown[]) => void) {
          if (!awaiting || event !== 'windowOpen') {
            return addListenerFn ? addListenerFn.call(this, event, listener) : this;
          }
          awaiting = false;
          listener(pin.window);
          return this;
        };
        try { return waitOp(op, run()); }
        finally {
          bot.activateBlock = activateBlock;
          if (descriptor) Object.defineProperty(bot, 'addListener', descriptor);
          else delete bot.addListener;
        }
      };
      const doCraft = async (recipe: RecipeLike, n: number) => {
        const runCraft = async (pin: CraftPinLike, send: () => Promise<unknown>) => {
          batchState.pin = pin;
          if (repetition) {
            const step = repetition;
            step.pin = pin;
            pin.armResult = () => {
              step.before = outputCount();
              step.output = false;
              step.resultSent = true;
              step.done = Promise.withResolvers<void>();
              pin.armResult = undefined;
            };
          }
          try { return await send(); }
          finally {
            const changed = 'Window changed during craft.';
            if (pin.blocked && pin.sent) throw unconfirmed(changed);
            guard();
            if (pin.blocked) throw notSent(error(E.BODY_BUSY, changed, undefined));
          }
        };
        if (!table) {
          if (bot.currentWindow) throw notSent(error(E.BODY_BUSY, 'Container window is open during hand craft.', undefined));
          return this.windowTransport.withPinnedWindowClick(this.windowTransport.inventoryWindow(bot.inventory, op), (pin: CraftPinLike) =>
            runCraft(pin, () => waitOp(op, dispatchInput(op, () => bot.craft?.(recipe, n, null)))));
        }
        const activeTable = table;
        return this.windowTransport.withDynamicWindowClick({ allowedType: /crafting/i }, op, async (pin: CraftPinLike) => {
          const run = () => bot.craft?.(recipe, n, activeTable);
          const allowed = () => canUseTable(activeTable.position);
          await runCraft(pin, () => {
            if (!pin.window) return this.withStationInput(activeTable, op, run, allowed);
            if (!isOpenTableAt(activeTable.position) || this.driver.rawBlock(activeTable.position)?.name !== 'crafting_table')
              throw notSent(error(E.BODY_BUSY, 'Crafting table window is no longer available.', undefined));
            if (!allowed()) throw notSent(error(E.POLICY_DENIED, 'Station use denied by policy.', undefined));
            return reuseOpenTable(activeTable, pin, run);
          });
          if (pin.window && bot.currentWindow === pin.window) openedHere = { window: pin.window, generation: pin.generation, pos: activeTable.position };
        });
      };
      const rawRecipes = bot.recipesFor?.(id, null, 1, table ?? null) ?? [];
      const recipes = rawRecipes.map(asRecipe).filter((r): r is RecipeLike => r !== null);
      const itemNameById = (itemId: number): string => {
        const entry = registry?.items?.[itemId];
        return typeof entry?.name === 'string' ? entry.name : String(itemId);
      };
      const validRecipes = recipes.filter((r) => (!r.requiresTable || Boolean(table)) &&
        (!ctx.recipe || (r.result.count === ctx.recipe.yield &&
          r.delta.filter((d) => d.count < 0).length === Object.keys(ctx.recipe.cost ?? {}).length &&
          r.delta.filter((d) => d.count < 0).every((d) => ctx.recipe?.cost?.[itemNameById(d.id)] === -d.count))) &&
        r.delta.every((d) => d.count >= 0 || this.driver.ledger.count(itemNameById(d.id), 44) >= -d.count * count));
      const recipeMaxReps = (r: RecipeLike) => Math.min(...r.delta.filter((d) => d.count < 0).map((d) =>
        Math.floor(this.driver.ledger.count(itemNameById(d.id), 44) / Math.max(1, -d.count))));
      const recipe = validRecipes.length > 1
        ? [...validRecipes].sort((a, b) => recipeMaxReps(b) - recipeMaxReps(a))[0]
        : validRecipes[0];
      if (!recipe) throw wholeNotSent(error(E.BAD_ARGUMENT, 'No available recipe with materials for ' + count + ' repetitions of ' + item + '.',
        'Check ingredients and, for a 3x3 recipe, enable a crafting table within four blocks.'));
      const syncWinFn = getSyncWindowFn(bot);
      if (ledger.inventoryStateStale && syncWinFn) {
        await this.windowTransport.syncPlayerInventory(op, () => !ledger.inventoryStateStale, 800); guard();
      }
      if (count > 1 && ledger.inventoryStateStale) throw wholeNotSent(error(E.BODY_BUSY, 'Craft inventory is not synchronized.', undefined));
      if (!registry?.items || !registry.itemsByName) {
        throw wholeNotSent(error(E.BAD_ARGUMENT, 'Craft registry is unavailable.', undefined));
      }
      const recipeSpec = recipeInventory(recipe, item, count, { items: registry.items, itemsByName: registry.itemsByName }, ctx.recipe?.returns);
      if (ctx?.allowEnchantedIngredients !== true) {
        const mult = typeof recipeSpec.count === 'number' && Number.isFinite(recipeSpec.count) ? recipeSpec.count : count;
        for (const [ingName, perCraftQty] of Object.entries(recipeSpec.cost ?? {})) {
          const reqQty = Number(perCraftQty) * mult;
          let plainCount = 0;
          let enchantedCount = 0;
          for (let sIdx = STORAGE_SLOTS_START; sIdx <= STORAGE_SLOTS_END; sIdx++) {
            const st = ledger.item?.(sIdx) ?? ledger.slots?.get?.(sIdx);
            if (!st || st.name !== ingName || !((st.count ?? 0) > 0)) continue;
            const stCount = st.count ?? 0;
            if (isHighValueEnchanted(st)) enchantedCount += stCount;
            else plainCount += stCount;
          }
          if (plainCount < reqQty && enchantedCount > 0) {
            throw wholeNotSent(new ContractError(E.BAD_ARGUMENT, `Refusing to consume enchanted ${ingName} during craft.`,
              { details: { reason: 'enchanted_ingredient_protected', item: ingName } }));
          }
        }
      }
      const capacity = runSimulateCraft(ledger, recipeSpec, this.driver.data);
      if (!capacity.ok) {
        if (capacity.reason === 'inventory_full') throw inventoryFull();
        throw wholeNotSent(new ContractError(E.BAD_ARGUMENT, 'Server-backed recipe ingredients are insufficient.',
          { details: { reason: 'missing_item', missing: capacity.missing } }));
      }
      const before = this.driver.authoritativeCount(item), expected = recipe.result.count * count;
      const outputKey = itemVariantKey(recipeSpec.item);
      const isOutput = (stack: SlotItemLike): boolean => {
        if (stack.name !== item) return false;
        const nbtRec = asRecord(stack.nbt);
        const tags = asRecord(nbtRec?.value);
        const dmgRec = asRecord(tags?.Damage);
        // A fresh tool may be sent with an explicit zero Damage tag.
        const pristine = dmgRec?.value === 0 && tags !== null && Object.keys(tags).length === 1;
        return itemVariantKey(pristine ? { ...stack, nbt: null } : stack) === outputKey;
      };
      const outputCount = (): number => {
        let total = 0;
        for (const [slot, stack] of ledger.slots) {
          if (slot <= STORAGE_SLOTS_END && isOutput(stack)) total += stack.count ?? 0;
        }
        return total;
      };

      // In MC 1.20.1, placing a multi-slot recipe's first ingredient leaves slot 0 empty->empty
      // so no set_slot packet arrives and Mineflayer's waitForWindowUpdate stalls 20s unless nudged.
      const cleanups: Array<() => void> = [];
      let confirmedBatches = 0;
      const cursorClean = () => {
        const win = bot.currentWindow;
        return !(bot.inventory?.selectedItem || win?.selectedItem || (win ? ledger.current?.cursor : s?.playerCursor));
      };
      const assertSettled = () => {
        if (ledger.inventoryStateStale || !cursorClean())
          throw unconfirmed('Craft inventory or cursor could not be synchronized.', batchState.pin?.sent ? 'sent' : 'inDoubt');
      };
      const sameCraftWindow = () => {
        const pin = repetition?.pin, generation = ledger.windowGeneration;
        if (!pin || pin.blocked || !repetition) return false;
        if (pin.isPlayer || !pin.window) return !bot.currentWindow && generation === repetition.generation;
        return bot.currentWindow === pin.window && generation === pin.generation ||
          Boolean(pin.clientClosed) && !bot.currentWindow && generation === (pin.generation ?? 0) + 1 && ledger.closed?.window === pin.window;
      };
      const ready = () => Boolean(
        repetition &&
        sameCraftWindow() &&
        cursorClean() &&
        repetition.output &&
        (repetition.resultSent || !repetition.pin?.sent && (repetition.pin?.isPlayer || !repetition.pin?.window))
      );
      const onCraftReceipt = (rawP: unknown) => {
        const p = asRecord(rawP);
        if (!repetition || !p || p.epoch !== epoch || !sameCraftWindow()) return;
        const { pin } = repetition;
        if (!pin) return;
        const playerReceipt = p.windowId === 0 || p.windowId === -2;
        const fromWindow = pin.window && !pin.isPlayer ? p.windowId === pin.windowId || !bot.currentWindow && playerReceipt : playerReceipt;
        if (fromWindow && p.inventory) repetition.output = outputCount() - repetition.before >= recipe.result.count;
        if (ready()) repetition.done.resolve();
      };
      const awaitOutput = async (ms: number): Promise<boolean> => {
        if (ready() || ms <= 0 || !repetition) return ready();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await abortable(Promise.race([repetition.done.promise, new Promise<void>(resolve => { timer = setTimeout(resolve, ms); })]), signal);
        } finally { clearTimeout(timer); }
        guard();
        return ready();
      };
      if (count > 1) {
        this.driver.on('inventoryReceipt', onCraftReceipt);
        cleanups.push(() => this.driver.off('inventoryReceipt', onCraftReceipt));
      }
      const watchWindow = (win: WindowLike | null | undefined) => {
        if (!win) return;
        const winOn = typeof win.on === 'function' ? (win.on as (ev: string, fn: (...args: unknown[]) => void) => void) : null;
        const winOff = typeof win.off === 'function' ? (win.off as (ev: string, fn: (...args: unknown[]) => void) => void) : null;
        if (!winOn || !winOff) return;
        const listenerCountFn = typeof win.listenerCount === 'function' ? (win.listenerCount as (ev: string) => number) : null;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const arm = () => {
          if (timer !== null) clearTimeout(timer);
          const syncFn = getSyncWindowFn(bot);
          if (signal.aborted || !syncFn) return;
          timer = setTimeout(() => {
            if (signal.aborted) return;
            const active = win === bot.inventory || bot.currentWindow === win;
            const waiting = (listenerCountFn ? listenerCountFn.call(win, 'updateSlot:0') : 0) > 0;
            if (active && waiting) Promise.resolve(syncFn.call(bot, win)).catch(() => {});
          }, 350);
        };
        const onNew = (ev: unknown) => { if (ev === 'updateSlot:0') arm(); };
        const onUpdate = (slot: unknown) => { if (slot === 0) { if (timer !== null) clearTimeout(timer); timer = null; } };
        winOn.call(win, 'newListener', onNew);
        winOn.call(win, 'updateSlot', onUpdate);
        if ((listenerCountFn ? listenerCountFn.call(win, 'updateSlot:0') : 0) > 0) arm();
        cleanups.push(() => { if (timer !== null) clearTimeout(timer); winOff.call(win, 'newListener', onNew); winOff.call(win, 'updateSlot', onUpdate); });
      };
      watchWindow(bot.inventory);
      watchWindow(bot.currentWindow);
      const onOpen = (win: unknown) => {
        if (win && typeof win === 'object') watchWindow(win as WindowLike);
      };
      if (typeof bot.on === 'function' && typeof bot.off === 'function') {
        bot.on('windowOpen', onOpen);
        cleanups.push(() => bot.off?.('windowOpen', onOpen));
      }

      const dirtyGrid = () => Boolean(bot.inventory?.selectedItem) ||
        [1, 2, 3, 4].some(i => Boolean(bot.inventory?.slots?.[i]));
      const recoverGrid = async (beforeCraft = false) => {
        if (!getSyncWindowFn(bot) || !dirtyGrid()) return;
        if (canWriteClientPacket(bot)) {
          const close = () => writeClientPacket(bot, 'close_window', { windowId: 0 });
          if (beforeCraft) dispatchInput(op, close); else close();
        }
        await this.windowTransport.syncWindowOnce(bot.inventory, op, this.windowTransport.inventoryWaitMs(op, 700));
      };

      let primaryErr: unknown = null;
      try {
        guard();
        if (!table && getSyncWindowFn(bot)) {
          await recoverGrid(true); guard();
        }
        if (!cursorClean()) throw unconfirmed('Craft cursor is not empty.', 'inDoubt');
        if (count > 1) {
          for (let i = 0; i < count; i++) {
            guard();
            batchState.pin = null;
            if (bot.currentWindow && (!table || !isOpenTableAt(table.position)) ||
                table && (!canUseTable(table.position) || this.driver.rawBlock(table.position)?.name !== 'crafting_table' ||
                  !bot.currentWindow && !this.driver.workHit('use', table.position, bot)) ||
                !runSimulateCraft(ledger, { ...recipeSpec, count: 1 }, this.driver.data).ok) break;
            repetition = { before: outputCount(), generation: ledger.windowGeneration, done: Promise.withResolvers<void>(), output: false };
            await doCraft(recipe, 1); guard();
            await awaitOutput(this.windowTransport.inventoryWaitMs(op, 250));
            if ((!ready() || ledger.inventoryStateStale) && getSyncWindowFn(bot) && sameCraftWindow()) {
              await this.windowTransport.syncWindowOnce(bot.currentWindow ?? bot.inventory, op, this.windowTransport.inventoryWaitMs(op, 700));
              await awaitOutput(this.windowTransport.inventoryWaitMs(op, 80));
            }
            assertSettled();
            if (!ready()) {
              if ((batchState.pin as CraftPinLike | null)?.sent) throw unconfirmed('Craft output was not confirmed by the server.');
              break;
            }
            confirmedBatches++;
            repetition = null;
          }
        } else {
          await doCraft(recipe, count); guard();
          if (getSyncWindowFn(bot) && (!table || ledger.inventoryStateStale || !cursorClean() || this.driver.authoritativeCount(item) - before < expected)) {
            await this.windowTransport.syncPlayerInventory(
              op,
              () => !ledger.inventoryStateStale && cursorClean() && this.driver.authoritativeCount(item) - before >= expected,
              1500,
            );
            guard();
          }
        }
      } catch (err: unknown) {
        primaryErr = err;
        const errRec = asRecord(err);
        const errDetails = asRecord(errRec?.details);
        const mutRecord = asRecord(op.mutationRecord);
        const hasPendingMut = typeof mutRecord?.hasPendingMutation === 'function'
          ? (mutRecord.hasPendingMutation as () => boolean)() === true
          : false;
        const packetSent = Boolean(batchState.pin?.sent === true || repetition?.resultSent === true || hasPendingMut);
        const isReflexPause = errDetails?.reason === 'paused_by_reflex' || errDetails?.dispatch === 'notSent';
        if (errorCode(err) !== E.UNCONFIRMED_EFFECT && (packetSent || (!isReflexPause && ctx.recipe && errDetails?.dispatch === 'sent'))) {
          throw unconfirmed(errorMessage(err), batchState.pin?.sent || repetition?.resultSent ? 'sent' : 'inDoubt');
        }
        throw err;
      } finally {
        for (const off of cleanups) off();
        if (!table && getSyncWindowFn(bot) && !signal.aborted && epoch === this.driver.epoch && dirtyGrid()) {
          try { await recoverGrid(); }
          catch (recErr) { if (!primaryErr) throw recErr; }
        }
      }
      assertSettled();
      const crafted = count > 1 ? confirmedBatches * recipe.result.count : Math.max(0, this.driver.authoritativeCount(item) - before);
      if (count === 1 && batchState.pin?.sent && crafted < expected) throw unconfirmed('Craft output was not confirmed by the server.');
      const partial = crafted < expected;
      return { item, requested: count, crafted, partial, effects: partial ? FX.PARTIAL : FX.CONFIRMED };
    });
  }

  findRecipes({ name, limit = 16, useTable = true }: FindRecipesArgs = {}) {
    const bot = this.driver.session?.bot;
    const registry = bot?.registry;
    if (!bot?.recipesFor || !registry) return [];
    const table: BlockLike | null = useTable
      ? (this.driver.findBlocks({ block: 'crafting_table', radius: 20, limit: 16 })
          .map((m) => (m.pos && typeof m.pos === 'object' ? this.driver.rawBlock(m.pos as Vec3Like) : null))
          .find((b): b is BlockLike => b?.name === 'crafting_table') ?? null)
      : null;
    const summarize = (itemName: string, recipe: RecipeLike) => {
      const ingredients: Record<string, number> = {};
      for (const d of recipe.delta ?? []) {
        if (d.count < 0) {
          const itemRec = registry.items?.[d.id];
          const dep = typeof itemRec?.name === 'string' ? itemRec.name : String(d.id);
          ingredients[dep] = (ingredients[dep] ?? 0) + (-d.count);
        }
      }
      return {
        item: itemName,
        yield: recipe.result?.count ?? 1,
        requiresTable: Boolean(recipe.requiresTable),
        ingredients,
      };
    };
    const results: Array<{ item: string; yield: number; requiresTable: boolean; ingredients: Record<string, number> }> = [];
    const candidates: Array<[string, number | null]> = name
      ? [[name, typeof registry.itemsByName?.[name]?.id === 'number' ? (registry.itemsByName[name].id as number) : null]]
      : Object.entries(registry.itemsByName ?? {}).map(([k, v]) => [k, typeof v?.id === 'number' ? (v.id as number) : null]);
    for (const [itemName, id] of candidates) {
      if (id == null) continue;
      const list = bot.recipesFor(id, null, 1, table) ?? [];
      for (const rawR of list) {
        const r = asRecipe(rawR);
        if (!r) continue;
        if (r.requiresTable && !table) continue;
        results.push(summarize(itemName, r));
        if (results.length >= limit) return results;
      }
    }
    return results;
  }
}
