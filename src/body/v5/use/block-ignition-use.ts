import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../../contracts/index.js';
import { offset } from '../../navigation/terrain.js';
import { Goals } from '../../navigation/goals.js';
import { sendBlockPlace } from '../../protocol/input-763.js';
import {
  blocked,
  buildApproachLeash,
  dedupeCells,
  detectNetherPortalInterior,
  dispatchSyncOrAsync,
  hasUnbreaking,
  resolveBlockHit,
  sameCell,
  tryApproachUse,
  txnToUseResult,
  type ActionTxnObserved,
  type BlockUseSubContext,
  type UseDriverLike,
  type UseOpLike,
  type UseResult,
} from './shared.js';

/**
 * 4B. Ignition & Nether Portal (`flint_and_steel` / `fire_charge`).
 */
export async function executeBlockIgnition(
  driver: UseDriverLike,
  op: UseOpLike,
  ctx: BlockUseSubContext
): Promise<UseResult> {
  const { bot, guard, signal, epoch } = op;
  const { state, targetPos, enableSneak, isSneaking } = ctx;
  const {
    handWire, posture, timeoutMs, approachTimeoutMs, aim, want,
    autoApproach, dimension, terrain, authUse, authWrite,
    activeSlot, ledgerHeld, liveHeld, heldName,
  } = state;

  const willSneak = posture === 'sneak';
  let hit = resolveBlockHit(driver, bot, targetPos, aim, { sneak: willSneak });
  if (!hit && autoApproach) {
    if (op.softYieldSignal?.aborted) return blocked('yielded_to_owner');
    await tryApproachUse(
      driver,
      op,
      Goals.reachFace([targetPos], 'use', terrain, {
        ...(aim.normal && { normal: aim.normal }),
        ...(aim.cursor && { delta: aim.cursor }),
        sneak: willSneak,
        leash: buildApproachLeash(bot, targetPos),
      }),
      approachTimeoutMs,
      { targetPos, normal: aim.normal ?? null }
    );
    if (op.softYieldSignal?.aborted) return blocked('yielded_to_owner');
    hit = resolveBlockHit(driver, bot, targetPos, aim, { sneak: willSneak });
  }
  if (!hit) return blocked('out_of_reach');
  const clicked = terrain.at(targetPos);
  const isClickedIgnitionBlock = Boolean(
    clicked.name === 'campfire' ||
      clicked.name === 'soul_campfire' ||
      clicked.name === 'candle' ||
      clicked.name?.endsWith('_candle') ||
      clicked.name === 'candle_cake' ||
      clicked.name?.endsWith('_candle_cake')
  );
  const ignitePos = isClickedIgnitionBlock
    ? targetPos
    : offset(targetPos, hit.normal.x, hit.normal.y, hit.normal.z);

  const maxFence = driver.verifier?.maxFencedCells ?? 128;
  const explicitPortal = Array.isArray(want.portalFrame) ? dedupeCells(want.portalFrame) : [];
  if (explicitPortal.length > maxFence) {
    return blocked('portal_too_large');
  }
  const realPortalCells = detectNetherPortalInterior(terrain, ignitePos) ?? [];
  const portalCells = realPortalCells.length
    ? dedupeCells([...realPortalCells, ...explicitPortal])
    : explicitPortal;
  const writeCells = dedupeCells([ignitePos, ...portalCells]);
  const watchCells = writeCells.some((c) => sameCell(c, targetPos)) ? [] : [targetPos];
  if (portalCells.length > maxFence || writeCells.length > maxFence) {
    return blocked('portal_too_large');
  }
  const ignitionDenied = authUse(dedupeCells([targetPos, ...writeCells]));
  if (ignitionDenied) return ignitionDenied;
  const placeDenied = authWrite(writeCells, {
    action: 'place',
    allowOverwrite: true,
  });
  if (placeDenied) return placeDenied;

  if (willSneak) enableSneak();

  const beforeHeld = ledgerHeld ?? liveHeld;
  const unbreaking = heldName === 'flint_and_steel' && hasUnbreaking(beforeHeld);
  const isTntTarget = clicked.name === 'tnt';
  const expectPortal = Boolean(portalCells.length);
  if (expectPortal && /^(?:minecraft:)?the_end$/.test(String(dimension ?? ''))) {
    return blocked('portal_unsupported_dimension', { dimension });
  }
  const initialHit = hit;
  let activeHit = hit;
  const txn = await driver.actionTxn.run(
    {
      epoch,
      dimension,
      signal,
      softYieldSignal: op.softYieldSignal ?? null,
      mutationRecord: op.mutationRecord,
      guard,
      writeCells,
      watchCells,
      watchSlots: activeSlot != null ? [activeSlot] : [],
      timeoutMs,
      beforeSend: async () => {
        await driver.aimOnWire(activeHit.point, op);
        const recheck = resolveBlockHit(driver, bot, targetPos, { ...aim, normal: aim.normal ?? initialHit.normal }, { sneak: isSneaking() });
        if (!recheck) throw new ContractError(E.OUT_OF_REACH, 'Ignition face moved out of reach.');
        activeHit = recheck;
        const postUseDenied = authUse(dedupeCells([targetPos, ...writeCells]), { skipCache: true });
        if (postUseDenied) {
          throw new ContractError(E.POLICY_DENIED, postUseDenied.message ?? 'Ignition target denied before dispatch.', {
            details: { dispatch: 'notSent', blockedResult: postUseDenied },
          });
        }
        const postWriteDenied = authWrite(writeCells, { action: 'place', allowOverwrite: true, skipCache: true });
        if (postWriteDenied) {
          throw new ContractError(E.POLICY_DENIED, postWriteDenied.message ?? 'Ignition write denied before dispatch.', {
            details: { dispatch: 'notSent', blockedResult: postWriteDenied },
          });
        }
      },
      match: (obs: ActionTxnObserved) => {
        const worldOk = expectPortal
          ? portalCells.every((pc) => obs.changedBlocks.some((b) => sameCell(b.pos, pc) && b.afterState === 'nether_portal'))
          : isTntTarget
            ? obs.changedBlocks.some((b) => sameCell(b.pos, targetPos) && (b.afterState === 'air' || b.afterState === 'cave_air'))
            : obs.changedBlocks.some(
                (b) =>
                  (sameCell(b.pos, ignitePos) && (b.afterState === 'fire' || b.afterState === 'soul_fire' || b.afterState === 'nether_portal')) ||
                  (sameCell(b.pos, targetPos) && b.properties?.lit === true)
              );
        const itemOk =
          heldName === 'fire_charge'
            ? obs.changedSlots.some((s) => s.slot === activeSlot && s.before?.name === 'fire_charge' && s.countDelta === -1)
            : unbreaking ||
              obs.changedSlots.some(
                (s) =>
                  s.slot === activeSlot &&
                  s.before?.name === 'flint_and_steel' &&
                  ((s.after === null && s.countDelta === -1) ||
                    (s.after?.name === 'flint_and_steel' && typeof s.damageDelta === 'number' && Number.isInteger(s.damageDelta) && s.damageDelta >= 1))
              );
        if (worldOk && itemOk) return true;
        const missing: string[] = [];
        if (!worldOk) missing.push(expectPortal ? 'portal_ignition_receipt' : 'fire_block_receipt');
        if (!itemOk) missing.push('ignition_item_receipt');
        return { matched: false, missing };
      },
    },
    () =>
      dispatchSyncOrAsync(op, () =>
        sendBlockPlace(bot, { pos: targetPos, normal: activeHit.normal, cursor: aim.cursor ?? activeHit.delta, hand: handWire })
      )
  );
  return txnToUseResult(txn, {
    portal: expectPortal && txn.dispatch !== 'notSent' && txn.effects === FX.CONFIRMED && txn.goalMet !== false,
  });
}
