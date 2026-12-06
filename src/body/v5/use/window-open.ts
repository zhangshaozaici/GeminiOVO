import { EFFECT_CERTAINTY as FX } from '../../../contracts/index.js';
import type { ConnectedMineflayerBotLike, UnknownRecord, Vec3Like } from '../../protocol/types.js';
import {
  blocked,
  normalizeUseResult,
  txnToUseResult,
  type AbandonedWindowOpenMeta,
  type ActionTxnWindowOpened,
  type UseDriverLike,
  type UseOpLike,
  type UseResult,
} from './shared.js';

export function blockWindowFamily(name: string | null | undefined): string | null {
  if (!name) return null;
  if (name === 'chest' || name === 'trapped_chest' || name === 'ender_chest' || name === 'barrel') {
    return 'chest_9x';
  }
  if (name === 'shulker_box' || name.endsWith('_shulker_box')) return 'shulker_box';
  if (name === 'dispenser' || name === 'dropper') return 'generic_3x3';
  if (name === 'anvil' || name === 'chipped_anvil' || name === 'damaged_anvil') return 'anvil';
  if (name === 'crafting_table') return 'crafting';
  if (name === 'enchanting_table') return 'enchantment';
  if (name === 'cartography_table') return 'cartography';
  if (name === 'smithing_table') return 'smithing';
  return name;
}

export function entityWindowFamily(name: string | null | undefined): string | null {
  if (!name) return null;
  if (name === 'villager' || name === 'wandering_trader') return 'villager';
  if (name === 'chest_boat' || name === 'chest_minecart') return 'chest_9x';
  if (name === 'hopper_minecart') return 'hopper';
  if (
    name === 'horse' ||
    name === 'donkey' ||
    name === 'mule' ||
    name === 'llama' ||
    name === 'trader_llama' ||
    name === 'camel'
  ) {
    return 'horse';
  }
  return name;
}

export function closeAmbiguousWindow(
  driver: UseDriverLike,
  bot: ConnectedMineflayerBotLike,
  windowOpened: ActionTxnWindowOpened | null | undefined
): void {
  const targetWin =
    bot?.currentWindow && (!windowOpened || bot.currentWindow.id === windowOpened.id)
      ? bot.currentWindow
      : null;
  const closed = targetWin ? driver.closeWindowSafely?.(driver.session, bot, targetWin) : false;
  if (!closed) {
    if (windowOpened?.id != null) {
      driver.closeAbandonedPacketWindow?.(driver.session, bot, windowOpened.id);
    }
    if (targetWin && bot.currentWindow === targetWin) {
      bot.currentWindow = null;
      driver.ledger?.close?.(targetWin);
    }
  }
}

export async function prepareWindowOpenSafety(
  driver: UseDriverLike,
  op: UseOpLike,
  {
    targetFamily,
    isSameTarget,
    timeoutMs,
  }: {
    targetFamily: string | null;
    isSameTarget: (prior: AbandonedWindowOpenMeta) => boolean;
    timeoutMs: number;
  }
): Promise<{ ambiguousSameFamily: boolean; blockedResult: UseResult | null }> {
  const s = driver.session;
  const { bot, epoch } = op;
  if (!s) return { ambiguousSameFamily: false, blockedResult: null };

  const prior = s.abandonedWindowOpen;
  if (!prior || prior.epoch !== epoch || Date.now() > prior.expiresAt) {
    if (prior && (prior.epoch !== epoch || Date.now() > prior.expiresAt)) {
      s.abandonedWindowOpen = null;
    }
    return { ambiguousSameFamily: false, blockedResult: null };
  }

  if (isSameTarget(prior)) {
    s.abandonedWindowOpen = null;
    s.closingOrphanWindow = null;
    return { ambiguousSameFamily: false, blockedResult: null };
  }

  if (prior.family != null && prior.family !== targetFamily) {
    return { ambiguousSameFamily: false, blockedResult: null };
  }

  // Different target of the same family while an earlier open is unresolved:
  // flush TCP order via _syncWindow before setting expectingWindowOpen = true.
  const syncBudget = Math.min(250, Math.max(0, timeoutMs));
  if (typeof bot?._syncWindow === 'function' && bot.inventory && syncBudget > 0 && driver.syncWindowOnce) {
    const syncRes = await driver.syncWindowOnce(bot.inventory, op, syncBudget);
    if (bot.currentWindow) {
      return { ambiguousSameFamily: false, blockedResult: blocked('window_busy') };
    }
    if (!syncRes?.timedOut && !syncRes?.failed && !s.closingOrphanWindow) {
      s.abandonedWindowOpen = null;
      return { ambiguousSameFamily: false, blockedResult: null };
    }
  }

  return { ambiguousSameFamily: true, blockedResult: null };
}

export function windowMatchesBlock(blockName: string | null | undefined, rawWindowType: unknown): boolean {
  if (rawWindowType == null) return true;
  const winType = String(rawWindowType).replace(/^minecraft:/, '');
  if (!winType) return true;
  if (!blockName) return false;
  const family = blockWindowFamily(blockName);
  if (family === 'chest_9x') {
    return winType.startsWith('generic_9x') || winType === 'chest' || winType === 'container' || winType === blockName;
  }
  if (family === 'shulker_box') {
    return winType === 'shulker_box' || winType.startsWith('generic_9x');
  }
  if (family === 'generic_3x3') {
    return winType === 'generic_3x3' || winType === blockName;
  }
  if (family === 'anvil') return winType === 'anvil';
  return winType === family || winType === blockName;
}

export function inspectChestWindowCapacity(
  bot: ConnectedMineflayerBotLike | null | undefined,
  winOpened: ActionTxnWindowOpened | null | undefined
): { isDouble: boolean; explicitlySingle: boolean } {
  if (!winOpened) return { isDouble: false, explicitlySingle: false };
  const winType = typeof winOpened.type === 'string' ? winOpened.type.replace(/^minecraft:/, '') : null;
  const liveWin =
    bot?.currentWindow && (winOpened.id == null || bot.currentWindow.id === winOpened.id)
      ? bot.currentWindow
      : null;
  const invStart = liveWin?.inventoryStart;
  const slotCount = winOpened.slotCount;
  const explicitlySingle =
    winType === 'generic_9x3' ||
    (typeof invStart === 'number' && Number.isInteger(invStart) && invStart < 54) ||
    (typeof slotCount === 'number' && Number.isInteger(slotCount) && slotCount < 90);
  const isDouble =
    winType === 'generic_9x6' ||
    (typeof invStart === 'number' && Number.isInteger(invStart) && invStart >= 54) ||
    (typeof slotCount === 'number' && Number.isInteger(slotCount) && slotCount >= 90);
  return { isDouble, explicitlySingle };
}

export interface RunWindowOpenTxnOptions {
  isWindowOpen: boolean;
  targetFamily: string | null;
  isSameTarget: (prior: AbandonedWindowOpenMeta) => boolean;
  abandonedMeta: UnknownRecord;
  matchesExpectedWindow?: ((winOpened: ActionTxnWindowOpened) => boolean) | null;
  timeoutMs: number;
  txnOpts: UnknownRecord;
  sendFn: () => unknown;
  partnerPos?: Vec3Like | null;
  resolvePartnerPos?: ((winOpened: ActionTxnWindowOpened) => Vec3Like | null) | null;
  onConfirmedWindowOpen?: ((winOpened: ActionTxnWindowOpened, partnerPos: Vec3Like | null) => void) | null;
}

export async function runWindowOpenTxn(
  driver: UseDriverLike,
  op: UseOpLike,
  {
    isWindowOpen,
    targetFamily,
    isSameTarget,
    abandonedMeta,
    matchesExpectedWindow = null,
    timeoutMs,
    txnOpts,
    sendFn,
    partnerPos = null,
    resolvePartnerPos = null,
    onConfirmedWindowOpen = null,
  }: RunWindowOpenTxnOptions
): Promise<UseResult> {
  const { bot, epoch } = op;
  let ambiguousSameFamily = false;
  if (isWindowOpen) {
    const safety = await prepareWindowOpenSafety(driver, op, {
      targetFamily,
      isSameTarget,
      timeoutMs,
    });
    if (safety.blockedResult) return safety.blockedResult;
    ambiguousSameFamily = safety.ambiguousSameFamily;
    if (driver.session) driver.session.expectingWindowOpen = true;
  }
  let txn;
  try {
    txn = await driver.actionTxn.run(
      { ...txnOpts, mutationRecord: op.mutationRecord, softYieldSignal: txnOpts?.softYieldSignal ?? op.softYieldSignal ?? null },
      sendFn
    );
  } finally {
    if (isWindowOpen && driver.session) driver.session.expectingWindowOpen = false;
  }
  const winOpened = txn.observed?.windowOpened ?? null;
  if (
    isWindowOpen &&
    ambiguousSameFamily &&
    winOpened &&
    (!matchesExpectedWindow || matchesExpectedWindow(winOpened))
  ) {
    closeAmbiguousWindow(driver, bot, winOpened);
    if (driver.session) driver.session.abandonedWindowOpen = null;
    return normalizeUseResult({
      ...txn,
      window: null,
      status: 'unconfirmed',
      effects: FX.UNKNOWN,
      confirmed: false,
      reason: 'ambiguous_window_open',
    });
  }
  const effectivePartnerPos = winOpened
    ? (typeof resolvePartnerPos === 'function' ? resolvePartnerPos(winOpened) : partnerPos)
    : null;
  const windowResult = winOpened
    ? { ...winOpened, ...(effectivePartnerPos ? { partnerPos: { ...effectivePartnerPos } } : {}) }
    : null;
  const res = txnToUseResult(
    txn,
    { window: windowResult },
    { allowWindowNotOpened: isWindowOpen }
  );
  if (isWindowOpen && winOpened && res.effects === FX.CONFIRMED && driver.session) {
    onConfirmedWindowOpen?.(winOpened, effectivePartnerPos);
  }
  if (isWindowOpen && res.reason === 'window_not_opened' && driver.session) {
    driver.session.abandonedWindowOpen = {
      epoch,
      family: targetFamily,
      ...abandonedMeta,
      expiresAt: Date.now() + 2500,
    };
  }
  return res;
}
