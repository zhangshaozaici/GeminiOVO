import { ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../contracts/index.js';
import type { DriverOperationHandle, MineflayerDriverHost } from '../driver-types.js';
import type { WindowTransport } from '../inventory/window-transport.js';
import { notSent } from '../placement-verifier.js';
import { equipmentSlots, handSlot } from '../inventory/player-slots.js';
import { verifyItemRef } from '../inventory/item-ref.js';
import { itemVariantKey } from '../inventory/capacity.js';
import {
  dispatchInput,
  error,
  lookAngles,
  vec,
} from '../world/driver-helpers.js';
import {
  asRecord,
  type ConnectedMineflayerBotLike,
  type EntityLike,
  type OperationContextLike,
  type SlotItemLike,
  type UnknownRecord,
  type Vec3Like,
} from '../protocol/types.js';
import { canWriteClientPacket, writeClientPacket } from '../protocol/protocol-adapter.js';

interface EquipPinLike {
  blocked?: boolean;
  sent?: boolean;
}

interface EquipMutationRecordLike {
  beginMutation?(meta?: UnknownRecord): unknown;
  rejectMutation?(handle: unknown, reason?: string): void;
  confirmMutation?(handle: unknown): void;
}

interface EquipItemRefLike {
  slot?: number;
  itemId?: string;
  [key: string]: unknown;
}

interface EquipRequestArgs {
  item?: string;
  slot?: number;
  destination?: string;
  itemRef?: EquipItemRefLike | UnknownRecord;
}

interface PrepStepLike {
  op?: string;
  item?: string;
  slot?: number;
  itemRef?: EquipItemRefLike | UnknownRecord;
  destination?: string;
  active?: boolean;
  point?: Vec3Like;
  pos?: Vec3Like;
  entityId?: number;
  [key: string]: unknown;
}

function waitOp<T>(op: OperationContextLike, value: Promise<T> | T): Promise<Awaited<T>> {
  const fn = op.wait;
  if (typeof fn === 'function') {
    return (fn as (v: Promise<T> | T) => Promise<Awaited<T>>)(value);
  }
  return Promise.resolve(value) as Promise<Awaited<T>>;
}

function asMutationRecord(value: unknown): EquipMutationRecordLike | null {
  return value && typeof value === 'object' ? (value as EquipMutationRecordLike) : null;
}

function hasSyncWindow(bot: ConnectedMineflayerBotLike): boolean {
  return typeof bot._syncWindow === 'function';
}

function invokeActivateItem(bot: ConnectedMineflayerBotLike, offhand: boolean): unknown {
  const fn = bot.activateItem;
  return typeof fn === 'function' ? fn.call(bot, offhand) : undefined;
}

function invokeDeactivateItem(bot: ConnectedMineflayerBotLike): void {
  const fn = bot.deactivateItem;
  if (typeof fn === 'function') fn.call(bot);
}

export class EquipExecutor {
  readonly driver: MineflayerDriverHost;
  readonly windowTransport: WindowTransport;

  constructor(driver: MineflayerDriverHost, windowTransport: WindowTransport) {
    this.driver = driver;
    this.windowTransport = windowTransport;
  }

  private async atomicHandSwap(
    bot: ConnectedMineflayerBotLike,
    source: number,
    op: DriverOperationHandle,
    onAccepted?: () => void
  ): Promise<unknown> {
    const hb = typeof bot.quickBarSlot === 'number' && Number.isInteger(bot.quickBarSlot) && bot.quickBarSlot >= 0 && bot.quickBarSlot <= 8
      ? bot.quickBarSlot
      : 0;
    const sent = dispatchInput<unknown>(op, () => bot.clickWindow?.(source, hb, 2));
    if (sent !== false) onAccepted?.();
    op._mutated = true;
    await waitOp(op, sent);
    if (bot.quickBarSlot !== hb) {
      if (typeof bot.setQuickBarSlot === 'function') await waitOp(op, dispatchInput(op, () => bot.setQuickBarSlot?.(hb)));
      else if (canWriteClientPacket(bot)) {
        const w = dispatchInput<unknown>(op, () => writeClientPacket(bot, 'held_item_slot', { slotId: hb }));
        if (w !== false) bot.quickBarSlot = hb;
      }
    }
    return sent;
  }

  async unequipHand(op: DriverOperationHandle): Promise<boolean> {
    const { bot, guard } = op;
    const prevHandSlot = handSlot(bot);
    const isSlotEmpty = (slot: number) => this.driver.ledger.item(slot) == null && bot.inventory?.slots?.[slot] == null;
    const emptyHotbarSlot = (prevHandSlot != null && prevHandSlot >= 36 && prevHandSlot <= 44 && isSlotEmpty(prevHandSlot)
      ? prevHandSlot : null) ?? Array.from({ length: 9 }, (_, i) => 36 + i).find(isSlotEmpty) ?? null;
    if (emptyHotbarSlot != null) {
      const targetQuickBar = emptyHotbarSlot - 36;
      if (handSlot(bot) !== emptyHotbarSlot || bot.quickBarSlot !== targetQuickBar) {
        if (typeof bot.setQuickBarSlot === 'function') {
          await waitOp(op, dispatchInput(op, () => bot.setQuickBarSlot?.(targetQuickBar)));
          op._mutated = true;
        } else if (canWriteClientPacket(bot)) {
          const sent = dispatchInput<unknown>(op, () => writeClientPacket(bot, 'held_item_slot', { slotId: targetQuickBar }));
          if (sent !== false) {
            op._mutated = true;
            bot.quickBarSlot = targetQuickBar;
            bot.heldItem = bot.inventory?.slots?.[emptyHotbarSlot] ?? null;
          }
        }
      }
      return true;
    }
    if (typeof bot.unequip === 'function' && !bot.currentWindow) {
      await this.windowTransport.withPinnedWindowClick(this.windowTransport.inventoryWindow(bot.inventory, op), async (pin: EquipPinLike) => {
        try {
          await waitOp(op, dispatchInput(op, () => bot.unequip?.('hand')));
          op._mutated = true;
        } catch (err) {
          guard();
          if (pin.blocked) throw notSent(error(E.BODY_BUSY, 'Inventory window changed before unequip click.', undefined));
          throw err;
        }
        guard();
        if (pin.blocked) throw notSent(error(E.BODY_BUSY, 'Inventory window changed before unequip click.', undefined));
      });
      if (hasSyncWindow(bot)) {
        await this.windowTransport.syncPlayerInventory(op, () => !this.driver.ledger.item(handSlot(bot)) && !bot.heldItem, 400);
      }
      return true;
    }
    return false;
  }

  async equip(item: SlotItemLike, op: DriverOperationHandle): Promise<void> {
    const { bot, guard } = op;
    guard();
    const targetVariant = itemVariantKey(item);
    const heldLedger = this.driver.ledger.item(handSlot(bot));
    if (bot.heldItem?.slot === item.slot && itemVariantKey(bot.heldItem) === targetVariant &&
        heldLedger && itemVariantKey(heldLedger) === targetVariant) {
      this.driver._ensureQuickBarSynced(this.driver.session, bot, op);
      return;
    }
    const itemSlot = item.slot ?? -1;
    const moved = itemSlot < 36 || itemSlot > 44;
    let targetItem = item;
    if (moved && this.driver.ledger.inventoryStateStale && hasSyncWindow(bot)) {
      await this.windowTransport.syncPlayerInventory(op, null, 400);
      targetItem = this.driver.authoritativeItems(bot).find((i) => i.slot === item.slot && itemVariantKey(i) === targetVariant) ??
        this.driver.authoritativeItems(bot).find((i) => itemVariantKey(i) === targetVariant) ??
        this.driver.authoritativeItems(bot).find((i) => i.name === item.name) ?? item;
    }
    const targetSlot = targetItem.slot ?? -1;
    const curHand = handSlot(bot);
    const needsClickMove = !(curHand != null && curHand >= 36 && curHand <= 44 && targetSlot >= 36 && targetSlot <= 44);
    const at = this.driver.session?.slotReceipt ?? 0;
    const mutationRecord = asMutationRecord(op.mutationRecord);
    const verified = () => {
      const cur = this.driver.ledger.item(handSlot(bot));
      return Boolean(cur && itemVariantKey(cur) === itemVariantKey(targetItem) &&
        (!bot.heldItem || itemVariantKey(bot.heldItem) === itemVariantKey(targetItem)));
    };
    let mutation: unknown;
    if (needsClickMove) {
      if (bot.currentWindow) {
        throw notSent(error(E.BODY_BUSY, 'Cannot equip from non-hotbar slot while another window is open.', undefined));
      }
      await this.windowTransport.withPinnedWindowClick(this.windowTransport.inventoryWindow(bot.inventory, op), async (pin: EquipPinLike) => {
        const sent = () => {
          if (!pin.blocked || pin.sent) mutation = mutationRecord?.beginMutation?.({ kind: 'equip', slot: targetItem.slot });
        };
        try {
          if (targetSlot >= 9 && targetSlot <= 35 && typeof bot.clickWindow === 'function') {
            await this.atomicHandSwap(bot, targetSlot, op, sent);
          } else {
            const dispatch = dispatchInput<unknown>(op, () => bot.equip?.(targetItem, 'hand'));
            if (dispatch !== false) sent();
            await waitOp(op, dispatch);
          }
          op._mutated = true;
        } catch (err) {
          if (mutation && pin.blocked && !pin.sent) mutationRecord?.rejectMutation?.(mutation, 'window_stale');
          else if (mutation && (this.driver.session?.slotReceipt ?? 0) > at && verified()) mutationRecord?.confirmMutation?.(mutation);
          guard();
          if (pin.blocked) throw notSent(error(E.BODY_BUSY, 'Inventory window changed before equip click.', undefined));
          throw err;
        }
        guard();
        if (pin.blocked) throw notSent(error(E.BODY_BUSY, 'Inventory window changed before equip click.', undefined));
      });
    } else {
      const prevHb = bot.quickBarSlot;
      await waitOp(op, dispatchInput(op, () => bot.equip?.(targetItem, 'hand')));
      if (bot.quickBarSlot !== prevHb) {
        if (this.driver.session) this.driver.session.quickBarSynced = true;
      } else {
        this.driver._ensureQuickBarSynced(this.driver.session, bot, op);
      }
      op._mutated = true;
      guard();
    }
    // Moving a stack via clicks can be predicted with no changed-slot reply.
    // Reconcile its new slot before taking any debit baseline.
    if (moved && hasSyncWindow(bot)) await this.windowTransport.syncPlayerInventory(op, verified, 400);
    if (mutation && (this.driver.session?.slotReceipt ?? 0) > at && verified()) mutationRecord?.confirmMutation?.(mutation);
  }

  private async equipWithinOp(
    op: DriverOperationHandle,
    { item, slot, destination, itemRef }: EquipRequestArgs
  ): Promise<{
    status: string;
    item: string | null;
    destination: string;
    equipped: boolean;
    effects: string;
    dispatch?: string;
    reason?: string;
  }> {
    const { bot, guard, signal } = op;
    const ledger = this.driver.ledger;
    const normDest = destination === 'offhand' ? 'off-hand' : destination === 'chest' ? 'torso' : destination;
    if (ledger.inventoryStateStale && hasSyncWindow(bot)) {
      await this.windowTransport.syncPlayerInventory({ bot, guard, signal }, null, 400);
    }
    let resolvedSlot = slot;
    let resolvedItem = item;
    const refRec = asRecord(itemRef);
    if (refRec) {
      const refSlot = typeof refRec.slot === 'number' ? refRec.slot : undefined;
      const refItemId = typeof refRec.itemId === 'string' ? refRec.itemId : undefined;
      resolvedSlot = resolvedSlot ?? refSlot;
      resolvedItem = resolvedItem ?? refItemId;
      const liveForRef = refSlot != null ? (ledger.item(refSlot) ?? bot.inventory?.slots?.[refSlot] ?? null) : null;
      const refCheck = verifyItemRef(refRec, liveForRef, {
        epoch: this.driver.epoch,
        containerRev: ledger.seq,
        windowId: 0,
        slot: resolvedSlot,
        registryData: this.driver.data,
      });
      if (!refCheck.ok) {
        return { status: 'blocked', item: resolvedItem ?? null, destination: normDest ?? 'hand', equipped: false, effects: FX.CONFIRMED, dispatch: 'notSent', reason: refCheck.reason };
      }
    }
    const slotItem = resolvedSlot != null ? (ledger.item(resolvedSlot) ?? bot.inventory?.slots?.[resolvedSlot] ?? null) : null;
    if (resolvedSlot != null && !slotItem) {
      const fallbackDest = normDest ?? 'hand';
      return { status: 'blocked', item: resolvedItem ?? null, destination: fallbackDest, equipped: false, effects: FX.CONFIRMED, dispatch: 'notSent', reason: 'missing_item' };
    }
    if (resolvedSlot != null && resolvedItem != null && slotItem?.name !== resolvedItem) {
      const fallbackDest = normDest ?? 'hand';
      return { status: 'blocked', item: resolvedItem, destination: fallbackDest, equipped: false, effects: FX.CONFIRMED, dispatch: 'notSent', reason: 'missing_item' };
    }
    const requestedVariant = slotItem ? itemVariantKey(slotItem) : null;
    const targetName = resolvedItem ?? slotItem?.name ?? '';
    const inferDest = (name: string): string => {
      if (/_helmet$/.test(name)) return 'head';
      if (/_chestplate$/.test(name)) return 'torso';
      if (/_leggings$/.test(name)) return 'legs';
      if (/_boots$/.test(name)) return 'feet';
      if (name === 'shield') return 'off-hand';
      return 'hand';
    };
    const dest = normDest ?? inferDest(targetName);
    const target = (): number => dest === 'hand' ? (handSlot(bot) ?? 36) : (equipmentSlots as Record<string, number>)[dest];
    if (dest === 'head' || dest === 'torso' || dest === 'legs' || dest === 'feet') {
      const curWorn = ledger.item(target()) ?? bot.inventory?.slots?.[target()];
      const curEnch = Array.isArray(curWorn?.enchants) ? curWorn.enchants : [];
      if (curEnch.some((e) => String(e?.name ?? e?.id ?? '').replace(/^minecraft:/, '') === 'binding_curse')) {
        return { status: 'blocked', item: targetName, destination: dest, equipped: false, effects: FX.CONFIRMED, dispatch: 'notSent', reason: 'binding_curse_equipped' };
      }
    }
    const generation = ledger.windowGeneration, startSeq = target() >= 5 && target() <= 8 ? ledger.armorSeq : ledger.seq;
    const ok = { status: 'ok', item: targetName, destination: dest, equipped: true, effects: FX.CONFIRMED };
    if (resolvedSlot == null && ledger.item(target())?.name === targetName) {
      if (dest === 'hand') this.driver._ensureQuickBarSynced(this.driver.session, bot, op);
      return ok;
    }
    if (resolvedSlot != null && target() === resolvedSlot && ledger.item(resolvedSlot) && itemVariantKey(ledger.item(resolvedSlot)) === requestedVariant) {
      if (dest === 'hand') this.driver._ensureQuickBarSynced(this.driver.session, bot, op);
      return ok;
    }

    let found: SlotItemLike | null = null;
    if (resolvedSlot != null) {
      const authSlot = ledger.item(resolvedSlot), botSlot = bot.inventory?.slots?.[resolvedSlot];
      found = (authSlot && botSlot && itemVariantKey(authSlot) === itemVariantKey(botSlot)) ? botSlot : (botSlot ?? authSlot ?? null);
    } else {
      const invSlots = bot.inventory?.slots ?? [];
      const candidates = invSlots.slice(5, 46).filter((i): i is SlotItemLike => Boolean(i && i.name === targetName && i.slot !== target()));
      const auth = candidates.filter((i) => typeof i.slot === 'number' && ledger.item(i.slot)?.name === targetName);
      const pool = auth.length ? auth : candidates;
      const isHotbar = (i: SlotItemLike) => typeof i.slot === 'number' && i.slot >= 36 && i.slot <= 44;
      found = (dest === 'hand' ? pool.find(isHotbar) : null) ?? pool[0] ?? null;
    }
    const source = found?.slot ?? resolvedSlot;
    const before = source != null ? ledger.item(source) : null;
    const needsMove = Boolean(found && !(dest === 'hand' && source != null && source >= 36 && source <= 44));
    if (needsMove && found) {
      if (bot.currentWindow) {
        return { status: 'blocked', item: targetName, destination: dest, equipped: false, effects: FX.CONFIRMED, dispatch: 'notSent', reason: 'window_busy' };
      }
      const blockedRes = await this.windowTransport.withPinnedWindowClick(this.windowTransport.inventoryWindow(bot.inventory, op), async (pin: EquipPinLike) => {
        try {
          if (dest === 'hand' && source != null && source >= 9 && source <= 35 && typeof bot.clickWindow === 'function') {
            await this.atomicHandSwap(bot, source, op);
          } else {
            await waitOp(op, dispatchInput(op, () => bot.equip?.(found, dest)));
          }
          op._mutated = true;
        } catch (err) {
          guard();
          if (pin.blocked) return { status: 'blocked', item: targetName, destination: dest, equipped: false, effects: FX.CONFIRMED, dispatch: 'notSent', reason: 'window_busy' };
          throw err;
        }
        guard();
        if (pin.blocked) return { status: 'blocked', item: targetName, destination: dest, equipped: false, effects: FX.CONFIRMED, dispatch: 'notSent', reason: 'window_busy' };
        return null;
      });
      if (blockedRes) return blockedRes;
    } else if (found) {
      const prevHb = bot.quickBarSlot;
      await waitOp(op, dispatchInput(op, () => bot.equip?.(found, dest)));
      if (dest === 'hand') {
        if (bot.quickBarSlot !== prevHb) {
          if (this.driver.session) this.driver.session.quickBarSynced = true;
        } else {
          this.driver._ensureQuickBarSynced(this.driver.session, bot, op);
        }
      }
      op._mutated = true;
      guard();
    } else if (bot.inventory?.slots?.[target()]?.name !== targetName && !ledger.count(targetName) &&
        ![...ledger.armorSlots.values()].some(i => i.name === targetName)) {
      return { status: 'blocked', item: targetName, destination: dest, equipped: false, effects: FX.CONFIRMED, dispatch: 'notSent', reason: 'missing_item' };
    }

    const verified = () => {
      const dst = target(), equipped = ledger.item(dst);
      if (ledger.windowGeneration !== generation || equipped?.name !== targetName) return false;
      if (requestedVariant && itemVariantKey(equipped) !== requestedVariant) return false;
      if (!found || (dest === 'hand' && dst === source)) return true;
      const after = source != null ? ledger.item(source) : null;
      const equippedSeq = typeof equipped.seq === 'number' ? equipped.seq : 0;
      const beforeCount = before?.count ?? 0;
      const afterCount = after?.count ?? 0;
      return before?.name === targetName && equippedSeq > startSeq &&
        (!after || after.name !== targetName || afterCount < beforeCount || itemVariantKey(after) !== itemVariantKey(before));
    };
    if (!verified() && hasSyncWindow(bot) && ledger.windowGeneration === generation) {
      await this.windowTransport.syncPlayerInventory({ bot, guard, signal }, () => ledger.windowGeneration !== generation || verified(), 400);
    }
    return verified() ? ok : { status: 'unknown', item: targetName, destination: dest, equipped: false, effects: FX.UNKNOWN, reason: 'unconfirmed_equip' };
  }

  equipItem({ item, slot, destination, itemRef }: EquipRequestArgs, ctx?: OperationContextLike) {
    return this.driver.operation(ctx, async (op: DriverOperationHandle) => {
      op._trackMutationOnly = true;
      return this.equipWithinOp(op, { item, slot, destination, itemRef });
    });
  }

  async executePrepSteps(
    op: DriverOperationHandle,
    prep: unknown,
    { defaultEntity = null }: { defaultEntity?: EntityLike | null } = {}
  ) {
    if (!Array.isArray(prep) || !prep.length) return { ok: true, mutated: false, completed: [] };
    const { bot, guard } = op;
    const session = this.driver.session;
    let mutated = false;
    const completed: UnknownRecord[] = [];
    for (let idx = 0; idx < prep.length; idx++) {
      guard();
      const step = (asRecord(prep[idx]) ?? {}) as PrepStepLike;
      if (step.op === 'equip' || step.op === 'offhand') {
        const dest = step.op === 'offhand' ? 'off-hand' : (step.destination ?? 'hand');
        const eq = await this.equipWithinOp(op, { item: step.item, slot: step.slot, itemRef: step.itemRef, destination: dest });
        if (eq.dispatch !== 'notSent' && eq.status !== 'blocked') mutated = true;
        if (eq.status !== 'ok' || eq.equipped !== true) {
          return {
            ok: false,
            status: eq.status === 'unknown' ? 'unconfirmed' : 'blocked',
            reason: eq.reason ?? 'prep_equip_failed',
            prepFailedStep: idx,
            effects: eq.effects === FX.UNKNOWN ? FX.UNKNOWN : (mutated ? FX.PARTIAL : FX.CONFIRMED),
            dispatch: mutated || eq.dispatch === 'sent' ? 'sent' : 'notSent',
            completed,
          };
        }
        completed.push({ op: step.op, destination: dest, item: eq.item });
        continue;
      }
      if (step.op === 'shield') {
        const wantActive = step.active !== false;
        if (wantActive) {
          const offName = this.driver.ledger.item(equipmentSlots['off-hand'])?.name ?? bot.inventory?.slots?.[equipmentSlots['off-hand']]?.name ?? null;
          const handName = this.driver.ledger.item(handSlot(bot))?.name ?? bot.heldItem?.name ?? null;
          const offhand = offName === 'shield';
          if (!offhand && handName !== 'shield') {
            return {
              ok: false, status: 'blocked', reason: 'missing_shield', prepFailedStep: idx,
              effects: mutated ? FX.PARTIAL : FX.CONFIRMED, dispatch: mutated ? 'sent' : 'notSent', completed,
            };
          }
          const ok = await dispatchInput(op, () => invokeActivateItem(bot, offhand));
          if (ok === false) {
            return {
              ok: false, status: 'blocked', reason: 'prep_shield_failed', prepFailedStep: idx,
              effects: mutated ? FX.PARTIAL : FX.CONFIRMED, dispatch: mutated ? 'sent' : 'notSent', completed,
            };
          }
          if (session) { session.shieldRaised = true; session.shieldRaisedAt = Date.now(); }
          mutated = true; op._mutated = true;
          completed.push({ op: 'shield', active: true, offhand });
        } else {
          invokeDeactivateItem(bot);
          if (session) { session.shieldRaised = false; session.shieldRaisedAt = null; }
          completed.push({ op: 'shield', active: false });
        }
        continue;
      }
      if (step.op === 'aim') {
        let pt: Vec3Like | null = null;
        if (step.point) pt = vec(step.point);
        else if (step.pos) pt = vec({ x: step.pos.x + 0.5, y: step.pos.y + 0.5, z: step.pos.z + 0.5 });
        else if (step.entityId != null) {
          const ent = bot.entities?.[step.entityId];
          if (ent?.position) pt = vec(ent.position).offset(0, (ent.height ?? 1.6) * 0.65, 0);
        } else if (defaultEntity?.position) {
          pt = vec(defaultEntity.position).offset(0, (defaultEntity.height ?? 1.6) * 0.65, 0);
        }
        if (!pt) {
          return {
            ok: false, status: 'blocked', reason: 'prep_aim_target_missing', prepFailedStep: idx,
            effects: mutated ? FX.PARTIAL : FX.CONFIRMED, dispatch: mutated ? 'sent' : 'notSent', completed,
          };
        }
        const [yaw, pitch] = lookAngles(bot.entity, pt);
        await waitOp(op, dispatchInput(op, () => bot.look?.(yaw, pitch, true)));
        const yawDiff = Math.abs(Math.atan2(Math.sin(yaw - (bot.entity.yaw ?? yaw)), Math.cos(yaw - (bot.entity.yaw ?? yaw))));
        const pitchDiff = Math.abs(pitch - (bot.entity.pitch ?? pitch));
        if (yawDiff > 0.25 || pitchDiff > 0.25) {
          return {
            ok: false, status: 'blocked', reason: 'prep_aim_unconfirmed', prepFailedStep: idx,
            effects: mutated ? FX.PARTIAL : FX.CONFIRMED, dispatch: 'sent', completed,
          };
        }
        mutated = true; op._mutated = true;
        completed.push({ op: 'aim', yaw, pitch });
      }
    }
    return { ok: true, mutated, completed };
  }
}
