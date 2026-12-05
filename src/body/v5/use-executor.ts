import { ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../contracts/index.js';
import { handSlot } from '../inventory/player-slots.js';
import { OFFHAND_SLOT } from '../inventory/capacity.js';
import { verifyItemRef } from '../inventory/item-ref.js';
import { error, wholeNotSent } from '../world/driver-helpers.js';
import {
  MAX_HOLD_MS,
  SHIELD_WARMUP_MS,
  authorizeCells,
  authorizeWriteCells,
  blocked,
  emptyObserved,
  isShieldBlocking,
  rawTerrainOf,
  resolveHeldSnapshotItem,
  setSessionShieldState,
} from './use/shared.js';
import { executeHeldUse } from './use/held-use.js';
import { executeBlockUse, executeEntityUse } from './use/block-and-entity-use.js';

export { SHIELD_WARMUP_MS, isShieldBlocking };

/**
 * Executes `mc.use` across held, entity, and block interactions with server confirmation.
 */
export async function executeUse(driver: any, args: Record<string, any> = {}, ctx: Record<string, any> = {}) {
  const via = args.via;
  if (!['held', 'block', 'entity'].includes(via)) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Param "via" must be held, block, or entity.', undefined));
  }
  const hand = args.hand ?? 'main';
  if (!['main', 'off'].includes(hand)) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Param "hand" must be main or off.', undefined));
  }
  const explicitPosture = args.posture != null;
  if (args.posture !== undefined && !['stand', 'sneak'].includes(args.posture)) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Param "posture" must be stand or sneak.', undefined));
  }
  const posture = args.posture ?? 'stand';
  const gesture = args.gesture ?? 'tap';
  if (!['tap', 'hold', 'release', 'cancel', 'fire'].includes(gesture)) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Param "gesture" must be tap, hold, release, cancel, or fire.', undefined));
  }
  const holdMs = args.holdMs ?? 0;
  if (!Number.isSafeInteger(holdMs) || holdMs < 0 || holdMs > MAX_HOLD_MS) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, `Param "holdMs" must be an integer 0..${MAX_HOLD_MS}.`, undefined));
  }
  const timeoutMs = args.timeoutMs ?? 1500;
  const approachTimeoutMs = Math.max(4000, Math.min(15_000, args.timeoutMs ?? 10_000));
  const handWire = hand === 'off' ? 1 : 0;
  const aim = args.aim ?? {};
  const want = args.want ?? {};

  return driver.operation(ctx, async (op: any) => {
    const { bot, epoch } = op;
    const autoApproach = args.autoApproach === true && !op.isReflex;
    const dimension = bot.game?.dimension ?? 'overworld';
    const policy = driver.navigationPort?.blockPolicy ?? driver.blockPolicy;
    const profileName = driver.navigationPort?.profile ?? driver.profile?.name;
    const terrain = rawTerrainOf(driver);
    const useAuthCache = new Set();
    const writeAuthCache = new Set();
    const authUse = (cells: any, opts: Record<string, any> = {}) =>
      authorizeCells(driver, policy, profileName, dimension, cells, { ...opts, skipCache: opts.skipCache === true, cache: useAuthCache });
    const authWrite = (cells: any, opts: Record<string, any> = {}) =>
      authorizeWriteCells(driver, policy, profileName, dimension, terrain, cells, {
        ...opts,
        useCache: useAuthCache,
        writeCache: writeAuthCache,
      });

    if (gesture !== 'release' && gesture !== 'cancel' && bot.currentWindow) {
      return blocked('window_busy');
    }
    if (gesture !== 'release' && gesture !== 'cancel' && driver.ledger?.inventoryStateStale && typeof driver.syncPlayerInventory === 'function') {
      await driver.syncPlayerInventory(op, () => !driver.ledger.inventoryStateStale, 500).catch(() => {});
    }

    let prepMutated = false;
    if (Array.isArray(args.prep) && args.prep.length > 0 && typeof driver.executePrepSteps === 'function') {
      const prepRes = await driver.executePrepSteps(op, args.prep);
      prepMutated = Boolean(prepRes.mutated);
      if (!prepRes.ok) {
        return {
          status: prepRes.status,
          dispatch: prepRes.dispatch,
          effects: prepRes.effects,
          confirmed: false,
          observed: emptyObserved(),
          missingEvidence: [prepRes.reason],
          fencedCells: [],
          reason: prepRes.reason,
          prepFailedStep: prepRes.prepFailedStep,
        };
      }
    }

    const activeSlot = handWire === 1 ? OFFHAND_SLOT : handSlot(bot);
    const ledgerHeld = activeSlot != null ? driver.ledger.item(activeSlot) : null;
    const liveHeld = handWire === 1 ? bot.inventory?.slots?.[OFFHAND_SLOT] : bot.heldItem;
    const heldName = ledgerHeld?.name ?? liveHeld?.name ?? null;
    const heldItemSnapshot = resolveHeldSnapshotItem(heldName, ledgerHeld, liveHeld);
    if (args.itemRef !== undefined) {
      const refCheck = verifyItemRef(args.itemRef, ledgerHeld ?? liveHeld, {
        epoch,
        containerRev: driver.ledger.seq,
        windowId: 0,
        slot: activeSlot,
        registryData: driver.data,
      } as any);
      if (!refCheck.ok) {
        return prepMutated
          ? { status: 'blocked', dispatch: 'sent', effects: FX.PARTIAL, confirmed: false, observed: emptyObserved(), missingEvidence: [refCheck.reason], fencedCells: [], reason: refCheck.reason }
          : blocked(refCheck.reason);
      }
    }
    if (args.held !== undefined && args.held !== heldName) {
      return prepMutated
        ? { status: 'blocked', dispatch: 'sent', effects: FX.PARTIAL, confirmed: false, observed: emptyObserved(), missingEvidence: ['held_item_mismatch'], fencedCells: [], reason: 'held_item_mismatch' }
        : blocked('held_item_mismatch');
    }

    // Release stale raised shield before non-shield actions (edible/bow/bucket/block/entity).
    const keepingShieldHold = via === 'held' && gesture === 'hold' && heldName === 'shield';
    if (
      gesture !== 'release' &&
      gesture !== 'cancel' &&
      !keepingShieldHold &&
      driver.session?.shieldRaised
    ) {
      if (driver._activeHold?.itemName === 'shield') driver._activeHold = null;
      bot.deactivateItem?.();
      setSessionShieldState(driver, false);
    }

    const state = {
      args, via, hand, handWire, explicitPosture, posture, gesture, holdMs,
      timeoutMs, approachTimeoutMs, aim, want,
      autoApproach, dimension, policy, profileName, terrain,
      authUse, authWrite,
      activeSlot, ledgerHeld, liveHeld, heldName, heldItemSnapshot,
    };

    if (via === 'held') return executeHeldUse(driver, op, state);
    if (via === 'entity') return executeEntityUse(driver, op, state);
    return executeBlockUse(driver, op, state);
  }, 'mc.use', args.aim?.pos);
}
