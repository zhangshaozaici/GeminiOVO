import { ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../contracts/index.js';
import type { MineflayerDriverHost } from '../driver-types.js';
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

export class EquipExecutor {
  readonly driver: MineflayerDriverHost;
  readonly windowTransport: WindowTransport;

  constructor(driver: MineflayerDriverHost, windowTransport: WindowTransport) {
    this.driver = driver;
    this.windowTransport = windowTransport;
  }

  private async atomicHandSwap(bot: any, source: any, op: any, onAccepted?: any) {
    const hb = Number.isInteger(bot.quickBarSlot) && bot.quickBarSlot >= 0 && bot.quickBarSlot <= 8 ? bot.quickBarSlot : 0;
    const sent = dispatchInput(op, () => bot.clickWindow(source, hb, 2));
    if (sent !== false) onAccepted?.();
    op._mutated = true;
    await op.wait(sent);
    if (bot.quickBarSlot !== hb) {
      if (typeof bot.setQuickBarSlot === 'function') await op.wait(dispatchInput(op, () => bot.setQuickBarSlot(hb)));
      else if (typeof bot._client?.write === 'function') {
        const w = dispatchInput(op, () => bot._client.write('held_item_slot', { slotId: hb }));
        if (w !== false) bot.quickBarSlot = hb;
      }
    }
    return sent;
  }

  async unequipHand(op: any) {
    const { bot, guard, wait } = op;
    const prevHandSlot = handSlot(bot);
    const isSlotEmpty = (slot: any) => this.driver.ledger.item(slot) == null && bot.inventory?.slots?.[slot] == null;
    const emptyHotbarSlot = (prevHandSlot != null && prevHandSlot >= 36 && prevHandSlot <= 44 && isSlotEmpty(prevHandSlot)
      ? prevHandSlot : null) ?? Array.from({ length: 9 }, (_, i) => 36 + i).find(isSlotEmpty) ?? null;
    if (emptyHotbarSlot != null) {
      const targetQuickBar = emptyHotbarSlot - 36;
      if (handSlot(bot) !== emptyHotbarSlot || bot.quickBarSlot !== targetQuickBar) {
        if (typeof bot.setQuickBarSlot === 'function') {
          await wait(dispatchInput(op, () => bot.setQuickBarSlot(targetQuickBar)));
          op._mutated = true;
        } else if (typeof bot._client?.write === 'function') {
          const sent = dispatchInput(op, () => bot._client.write('held_item_slot', { slotId: targetQuickBar }));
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
      await this.windowTransport.withPinnedWindowClick(this.windowTransport.inventoryWindow(bot.inventory, op), async (pin: any) => {
        try {
          await wait(dispatchInput(op, () => bot.unequip('hand')));
          op._mutated = true;
        } catch (err) {
          guard();
          if (pin.blocked) throw notSent(error(E.BODY_BUSY, 'Inventory window changed before unequip click.', undefined));
          throw err;
        }
        guard();
        if (pin.blocked) throw notSent(error(E.BODY_BUSY, 'Inventory window changed before unequip click.', undefined));
      });
      if (bot._syncWindow) {
        await this.windowTransport.syncPlayerInventory(op, () => !this.driver.ledger.item(handSlot(bot)) && !bot.heldItem, 400);
      }
      return true;
    }
    return false;
  }

  async equip(item: any, op: any) {
    const { bot, guard, wait } = op;
    guard();
    const targetVariant = itemVariantKey(item);
    const heldLedger = this.driver.ledger.item(handSlot(bot));
    if (bot.heldItem?.slot === item.slot && itemVariantKey(bot.heldItem) === targetVariant &&
        heldLedger && itemVariantKey(heldLedger) === targetVariant) {
      this.driver._ensureQuickBarSynced(this.driver.session, bot, op);
      return;
    }
    const moved = item.slot < 36 || item.slot > 44;
    let targetItem = item;
    if (moved && this.driver.ledger.inventoryStateStale && bot._syncWindow) {
      await this.windowTransport.syncPlayerInventory(op, null, 400);
      targetItem = this.driver.authoritativeItems(bot).find((i: any) => i.slot === item.slot && itemVariantKey(i) === targetVariant) ??
        this.driver.authoritativeItems(bot).find((i: any) => itemVariantKey(i) === targetVariant) ??
        this.driver.authoritativeItems(bot).find((i: any) => i.name === item.name) ?? item;
    }
    const curHand = handSlot(bot);
    const needsClickMove = !(curHand >= 36 && curHand <= 44 && targetItem.slot >= 36 && targetItem.slot <= 44);
    const at = this.driver.session?.slotReceipt ?? 0, { mutationRecord } = op;
    const verified = () => {
      const cur = this.driver.ledger.item(handSlot(bot));
      return Boolean(cur && itemVariantKey(cur) === itemVariantKey(targetItem) &&
        (!bot.heldItem || itemVariantKey(bot.heldItem) === itemVariantKey(targetItem)));
    };
    let mutation: any;
    if (needsClickMove) {
      if (bot.currentWindow) {
        throw notSent(error(E.BODY_BUSY, 'Cannot equip from non-hotbar slot while another window is open.', undefined));
      }
      await this.windowTransport.withPinnedWindowClick(this.windowTransport.inventoryWindow(bot.inventory, op), async (pin: any) => {
        const sent = () => {
          if (!pin.blocked || pin.sent) mutation = mutationRecord?.beginMutation?.({ kind: 'equip', slot: targetItem.slot });
        };
        try {
          if (targetItem.slot >= 9 && targetItem.slot <= 35 && typeof bot.clickWindow === 'function') {
            await this.atomicHandSwap(bot, targetItem.slot, op, sent);
          } else {
            const dispatch = dispatchInput(op, () => bot.equip(targetItem, 'hand'));
            if (dispatch !== false) sent();
            await wait(dispatch);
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
      await wait(dispatchInput(op, () => bot.equip(targetItem, 'hand')));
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
    if (moved && bot._syncWindow) await this.windowTransport.syncPlayerInventory(op, verified, 400);
    if (mutation && (this.driver.session?.slotReceipt ?? 0) > at && verified()) mutationRecord?.confirmMutation?.(mutation);
  }

  private async equipWithinOp(op: any, { item, slot, destination, itemRef }: Record<string, any>) {
    const { bot, guard, signal, wait } = op;
    const ledger = this.driver.ledger;
    const normDest = destination === 'offhand' ? 'off-hand' : destination === 'chest' ? 'torso' : destination;
    if (ledger.inventoryStateStale && bot._syncWindow) {
      await this.windowTransport.syncPlayerInventory({ bot, guard, signal }, null, 400);
    }
    let resolvedSlot = slot;
    let resolvedItem = item;
    if (itemRef) {
      resolvedSlot = resolvedSlot ?? itemRef.slot;
      resolvedItem = resolvedItem ?? itemRef.itemId;
      const liveForRef = ledger.item(itemRef.slot) ?? bot.inventory?.slots?.[itemRef.slot] ?? null;
      const refCheck = verifyItemRef(itemRef, liveForRef, {
        epoch: this.driver.epoch,
        containerRev: ledger.seq,
        windowId: 0,
        slot: resolvedSlot,
        registryData: this.driver.data,
      } as any);
      if (!refCheck.ok) {
        return { status: 'blocked', item: resolvedItem ?? null, destination: normDest ?? 'hand', equipped: false, effects: FX.CONFIRMED, dispatch: 'notSent', reason: refCheck.reason };
      }
    }
    const slotItem = resolvedSlot != null ? (ledger.item(resolvedSlot) ?? bot.inventory?.slots?.[resolvedSlot] ?? null) : null;
    if (resolvedSlot != null && !slotItem) {
      const fallbackDest = normDest ?? 'hand';
      return { status: 'blocked', item: resolvedItem ?? null, destination: fallbackDest, equipped: false, effects: FX.CONFIRMED, dispatch: 'notSent', reason: 'missing_item' };
    }
    if (resolvedSlot != null && resolvedItem != null && slotItem.name !== resolvedItem) {
      const fallbackDest = normDest ?? 'hand';
      return { status: 'blocked', item: resolvedItem, destination: fallbackDest, equipped: false, effects: FX.CONFIRMED, dispatch: 'notSent', reason: 'missing_item' };
    }
    const requestedVariant = slotItem ? itemVariantKey(slotItem) : null;
    const targetName = resolvedItem ?? slotItem.name;
    const inferDest = (name: any) => {
      if (/_helmet$/.test(name)) return 'head';
      if (/_chestplate$/.test(name)) return 'torso';
      if (/_leggings$/.test(name)) return 'legs';
      if (/_boots$/.test(name)) return 'feet';
      if (name === 'shield') return 'off-hand';
      return 'hand';
    };
    const dest = normDest ?? inferDest(targetName);
    const target = () => dest === 'hand' ? handSlot(bot) : (equipmentSlots as Record<string, number>)[dest];
    if (dest === 'head' || dest === 'torso' || dest === 'legs' || dest === 'feet') {
      const curWorn = ledger.item(target()) ?? bot.inventory?.slots?.[target()];
      const curEnch = Array.isArray(curWorn?.enchants) ? curWorn.enchants : [];
      if (curEnch.some((e: any) => String(e?.name ?? e?.id ?? '').replace(/^minecraft:/, '') === 'binding_curse')) {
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

    let found = null;
    if (resolvedSlot != null) {
      const authSlot = ledger.item(resolvedSlot), botSlot = bot.inventory?.slots?.[resolvedSlot];
      found = (authSlot && botSlot && itemVariantKey(authSlot) === itemVariantKey(botSlot)) ? botSlot : (botSlot ?? authSlot);
    } else {
      const candidates = bot.inventory.slots.slice(5, 46).filter((i: any) => i?.name === targetName && i.slot !== target());
      const auth = candidates.filter((i: any) => ledger.item(i.slot)?.name === targetName);
      const pool = auth.length ? auth : candidates;
      const isHotbar = (i: any) => i.slot >= 36 && i.slot <= 44;
      found = (dest === 'hand' ? pool.find(isHotbar) : null) ?? pool[0];
    }
    const source = found?.slot ?? resolvedSlot, before = source != null ? ledger.item(source) : null;
    const needsMove = Boolean(found && !(dest === 'hand' && source >= 36 && source <= 44));
    if (needsMove) {
      if (bot.currentWindow) {
        return { status: 'blocked', item: targetName, destination: dest, equipped: false, effects: FX.CONFIRMED, dispatch: 'notSent', reason: 'window_busy' };
      }
      const blockedRes = await this.windowTransport.withPinnedWindowClick(this.windowTransport.inventoryWindow(bot.inventory, op), async (pin: any) => {
        try {
          if (dest === 'hand' && source >= 9 && source <= 35 && typeof bot.clickWindow === 'function') {
            await this.atomicHandSwap(bot, source, op);
          } else {
            await wait(dispatchInput(op, () => bot.equip(found, dest)));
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
      await wait(dispatchInput(op, () => bot.equip(found, dest)));
      if (dest === 'hand') {
        if (bot.quickBarSlot !== prevHb) {
          if (this.driver.session) this.driver.session.quickBarSynced = true;
        } else {
          this.driver._ensureQuickBarSynced(this.driver.session, bot, op);
        }
      }
      op._mutated = true;
      guard();
    } else if (bot.inventory.slots[target()]?.name !== targetName && !ledger.count(targetName) &&
        ![...ledger.armorSlots.values()].some(i => i.name === targetName)) {
      return { status: 'blocked', item: targetName, destination: dest, equipped: false, effects: FX.CONFIRMED, dispatch: 'notSent', reason: 'missing_item' };
    }

    const verified = () => {
      const dst = target(), equipped = ledger.item(dst);
      if (ledger.windowGeneration !== generation || equipped?.name !== targetName) return false;
      if (requestedVariant && itemVariantKey(equipped) !== requestedVariant) return false;
      if (!found || (dest === 'hand' && dst === source)) return true;
      const after = ledger.item(source);
      return before?.name === targetName && equipped.seq > startSeq &&
        (!after || after.name !== targetName || after.count < before.count || itemVariantKey(after) !== itemVariantKey(before));
    };
    if (!verified() && bot._syncWindow && ledger.windowGeneration === generation) {
      await this.windowTransport.syncPlayerInventory({ bot, guard, signal }, () => ledger.windowGeneration !== generation || verified(), 400);
    }
    return verified() ? ok : { status: 'unknown', item: targetName, destination: dest, equipped: false, effects: FX.UNKNOWN, reason: 'unconfirmed_equip' };
  }

  equipItem({ item, slot, destination, itemRef }: Record<string, any>, ctx: any) {
    return this.driver.operation(ctx, async (op: any) => {
      op._trackMutationOnly = true;
      return this.equipWithinOp(op, { item, slot, destination, itemRef });
    });
  }

  async executePrepSteps(op: any, prep: any, { defaultEntity = null }: Record<string, any> = {}) {
    if (!Array.isArray(prep) || !prep.length) return { ok: true, mutated: false, completed: [] };
    const { bot, guard } = op;
    const session = this.driver.session;
    let mutated = false;
    const completed = [];
    for (let idx = 0; idx < prep.length; idx++) {
      guard();
      const step = prep[idx];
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
          const ok = await dispatchInput(op, () => bot.activateItem?.(offhand));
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
          bot.deactivateItem?.();
          if (session) { session.shieldRaised = false; session.shieldRaisedAt = null; }
          completed.push({ op: 'shield', active: false });
        }
        continue;
      }
      if (step.op === 'aim') {
        let pt = null;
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
        await op.wait(dispatchInput(op, () => bot.look(yaw, pitch, true)));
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
