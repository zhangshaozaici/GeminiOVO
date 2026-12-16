import { ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../contracts/index.js';
import { handSlot } from '../inventory/player-slots.js';
import { OFFHAND_SLOT } from '../inventory/capacity.js';
import { verifyItemRef } from '../inventory/item-ref.js';
import { error, wholeNotSent } from '../world/driver-helpers.js';
import { asRecord, type OperationContextLike, type UnknownRecord } from '../protocol/types.js';
import {
  MAX_HOLD_MS,
  authorizeCells,
  authorizeWriteCells,
  blocked,
  deactivateBotItem,
  emptyObserved,
  rawTerrainOf,
  resolveHeldSnapshotItem,
  setSessionShieldState,
  type UseAimArgs,
  type UseDriverLike,
  type UseOpLike,
  type UsePolicyLike,
  type UseResult,
  type UseState,
  type UseWantArgs,
} from './use/shared.js';
import { executeHeldUse } from './use/held-use.js';
import { executeBlockUse, executeEntityUse } from './use/block-and-entity-use.js';

/**
 * Executes `mc.use` across held, entity, and block interactions with server confirmation.
 */
export async function executeUse(
  driver: UseDriverLike,
  args: UnknownRecord = {},
  ctx: OperationContextLike = {}
): Promise<UseResult> {
  const via = args.via;
  if (via !== 'held' && via !== 'block' && via !== 'entity') {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Param "via" must be held, block, or entity.', undefined));
  }
  const hand = args.hand ?? 'main';
  if (hand !== 'main' && hand !== 'off') {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Param "hand" must be main or off.', undefined));
  }
  const explicitPosture = args.posture != null;
  if (args.posture !== undefined && args.posture !== 'stand' && args.posture !== 'sneak') {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Param "posture" must be stand or sneak.', undefined));
  }
  const posture: 'stand' | 'sneak' = args.posture === 'sneak' ? 'sneak' : 'stand';
  const gesture = args.gesture ?? 'tap';
  if (gesture !== 'tap' && gesture !== 'hold' && gesture !== 'release' && gesture !== 'cancel' && gesture !== 'fire') {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Param "gesture" must be tap, hold, release, cancel, or fire.', undefined));
  }
  const holdMs = args.holdMs ?? 0;
  if (typeof holdMs !== 'number' || !Number.isSafeInteger(holdMs) || holdMs < 0 || holdMs > MAX_HOLD_MS) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, `Param "holdMs" must be an integer 0..${MAX_HOLD_MS}.`, undefined));
  }
  const rawTimeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined;
  const timeoutMs = rawTimeoutMs ?? 1500;
  const approachTimeoutMs = Math.max(4000, Math.min(15_000, rawTimeoutMs ?? 10_000));
  const handWire: 0 | 1 = hand === 'off' ? 1 : 0;
  const aim = (asRecord(args.aim) ?? {}) as UseAimArgs;
  const want = (asRecord(args.want) ?? {}) as UseWantArgs;

  return driver.operation(ctx, async (op: UseOpLike) => {
    const { bot, epoch } = op;
    const autoApproach = args.autoApproach === true && !op.isReflex;
    const dimension = bot.game?.dimension ?? 'overworld';
    const policy = (driver.navigationPort?.blockPolicy ?? driver.blockPolicy) as UsePolicyLike;
    const profileName = driver.navigationPort?.profile ?? driver.profile?.name;
    const terrain = rawTerrainOf(driver);
    const useAuthCache = new Set<string>();
    const writeAuthCache = new Set<string>();
    const isSneakSuppressingBlock = (): boolean => {
      if (posture !== 'sneak') return false;
      const mainSlot = handSlot(bot);
      const mainName = (mainSlot != null ? driver.ledger?.item(mainSlot)?.name : null) ?? bot.heldItem?.name ?? null;
      const offName = driver.ledger?.item(OFFHAND_SLOT)?.name ?? bot.inventory?.slots?.[OFFHAND_SLOT]?.name ?? null;
      return Boolean(mainName || offName);
    };
    const authUse: UseState['authUse'] = (cells, opts = {}) =>
      authorizeCells(driver, policy, profileName, dimension, cells, {
        ...opts,
        terrain,
        posture,
        sneakSuppressesBlock: isSneakSuppressingBlock(),
        skipCache: opts.skipCache === true,
        cache: useAuthCache,
      });
    const authWrite: UseState['authWrite'] = (cells, opts = {}) =>
      authorizeWriteCells(driver, policy, profileName, dimension, terrain, cells, {
        ...opts,
        skipCache: opts.skipCache === true,
        useCache: useAuthCache,
        writeCache: writeAuthCache,
      });

    if (gesture !== 'release' && gesture !== 'cancel' && bot.currentWindow) {
      return blocked('window_busy');
    }
    if (gesture !== 'release' && gesture !== 'cancel' && driver.ledger?.inventoryStateStale && typeof driver.syncPlayerInventory === 'function') {
      await driver.syncPlayerInventory(op, () => !driver.ledger?.inventoryStateStale, 500).catch(() => {});
    }

    let prepMutated = false;
    if (Array.isArray(args.prep) && args.prep.length > 0 && typeof driver.executePrepSteps === 'function') {
      const prepRes = await driver.executePrepSteps(op, args.prep);
      prepMutated = Boolean(prepRes.mutated);
      if (!prepRes.ok) {
        return {
          status: prepRes.status ?? 'blocked',
          dispatch: prepRes.dispatch,
          effects: prepRes.effects,
          confirmed: false,
          observed: emptyObserved(),
          missingEvidence: prepRes.reason ? [prepRes.reason] : [],
          fencedCells: [],
          reason: prepRes.reason,
          prepFailedStep: prepRes.prepFailedStep,
        };
      }
    }

    const readHeldState = () => {
      const slot = handWire === 1 ? OFFHAND_SLOT : handSlot(bot);
      const ledgerItem = slot != null ? driver.ledger?.item(slot) ?? null : null;
      const liveItem = handWire === 1 ? bot.inventory?.slots?.[OFFHAND_SLOT] : bot.heldItem;
      const name = ledgerItem?.name ?? liveItem?.name ?? null;
      const snap = resolveHeldSnapshotItem(name, ledgerItem, liveItem);
      return { activeSlot: slot, ledgerHeld: ledgerItem, liveHeld: liveItem, heldName: name, heldItemSnapshot: snap };
    };
    let { activeSlot, ledgerHeld, liveHeld, heldName, heldItemSnapshot } = readHeldState();
    if (
      typeof args.held === 'string' &&
      args.held.length > 0 &&
      args.held !== heldName &&
      gesture !== 'release' &&
      gesture !== 'cancel'
    ) {
      const desiredHeld = args.held;
      if ((liveHeld?.name === desiredHeld || ledgerHeld?.name === desiredHeld) && typeof driver.syncPlayerInventory === 'function') {
        await driver
          .syncPlayerInventory(
            op,
            () => {
              const cur = readHeldState();
              return cur.heldName === desiredHeld;
            },
            60,
          )
          .catch(() => {});
        ({ activeSlot, ledgerHeld, liveHeld, heldName, heldItemSnapshot } = readHeldState());
      }
      if (heldName !== desiredHeld) {
        let foundHotbarSlot: number | null = null;
        let hasDesiredInInv = false;
        for (let s = 36; s <= 44; s++) {
          const item = driver.ledger?.item(s) ?? bot.inventory?.slots?.[s];
          if (item?.name === desiredHeld) {
            foundHotbarSlot = s;
            hasDesiredInInv = true;
            break;
          }
        }
        if (!hasDesiredInInv) {
          for (let s = 9; s <= 35; s++) {
            const item = driver.ledger?.item(s) ?? bot.inventory?.slots?.[s];
            if (item?.name === desiredHeld) {
              hasDesiredInInv = true;
              break;
            }
          }
        }
        if (!hasDesiredInInv && handWire === 1) {
          const off = driver.ledger?.item(OFFHAND_SLOT) ?? bot.inventory?.slots?.[OFFHAND_SLOT];
          if (off?.name === desiredHeld) hasDesiredInInv = true;
        }
        if (!hasDesiredInInv && typeof driver.authoritativeCount === 'function' && driver.authoritativeCount(desiredHeld) > 0) {
          hasDesiredInInv = true;
        }
        if (hasDesiredInInv) {
          if (typeof driver.executePrepSteps === 'function') {
            const autoEq = await driver.executePrepSteps(op, [{ op: handWire === 1 ? 'offhand' : 'equip', item: desiredHeld }]);
            if (autoEq.mutated) prepMutated = true;
            ({ activeSlot, ledgerHeld, liveHeld, heldName, heldItemSnapshot } = readHeldState());
          } else if (handWire === 0 && foundHotbarSlot != null && typeof bot.setQuickBarSlot === 'function') {
            bot.setQuickBarSlot(foundHotbarSlot - 36);
            prepMutated = true;
            ({ activeSlot, ledgerHeld, liveHeld, heldName, heldItemSnapshot } = readHeldState());
          }
        }
      }
    }
    if (args.itemRef !== undefined) {
      const refCheck = verifyItemRef(args.itemRef, ledgerHeld ?? liveHeld, {
        epoch,
        containerRev: driver.ledger?.seq,
        windowId: 0,
        slot: activeSlot ?? undefined,
        registryData: driver.data ?? null,
      });
      if (!refCheck.ok) {
        const reason = refCheck.reason ?? 'item_ref_mismatch';
        return prepMutated
          ? { status: 'blocked', dispatch: 'sent', effects: FX.PARTIAL, confirmed: false, observed: emptyObserved(), missingEvidence: [reason], fencedCells: [], reason }
          : blocked(reason);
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
      deactivateBotItem(bot);
      setSessionShieldState(driver, false);
    }

    const state: UseState = {
      args, via, hand, handWire, explicitPosture, posture, gesture, holdMs,
      timeoutMs, approachTimeoutMs, aim, want,
      autoApproach, dimension, policy, profileName, terrain,
      authUse, authWrite,
      activeSlot, ledgerHeld, liveHeld, heldName, heldItemSnapshot,
    };

    if (via === 'held') return executeHeldUse(driver, op, state);
    if (via === 'entity') return executeEntityUse(driver, op, state);
    return executeBlockUse(driver, op, state);
  }, 'mc.use', aim.pos);
}
