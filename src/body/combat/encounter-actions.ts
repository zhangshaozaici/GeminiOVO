import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../contracts/index.js';
import { deriveOperationContext } from '../action-txn.js';
import { OFFHAND_SLOT, itemVariantKey } from '../inventory/capacity.js';
import { handSlot } from '../inventory/player-slots.js';
import { error, interrupted } from '../world/driver-helpers.js';
import { notSent } from '../placement-verifier.js';
import { canReplaceOffhandWithShield, COMBAT_EAT_MS } from './defense-planner.js';
import { verifiedStep } from './footwork.js';
import { checkMeleeSweep, chooseMeleeWeapon } from './melee.js';
import { COMBAT_TICK_MS, isCreeperFusing } from './targeting.js';
import { lookAtEntity, readErrorDetails } from './encounter-ranged.js';
import type {
  CombatAttemptRecord,
  CombatBotLike,
  CombatBotWithEntity,
  CombatEncounterDriverLike,
  CombatEncounterOpLike,
  CombatEncounterOptions,
  CombatEncounterSessionLike,
  CombatEntityLike,
  CombatEvidenceTracker,
  CombatItemLike,
  CombatPrepResultLike,
  EncounterActiveEat,
  EncounterFightHandle,
  EncounterInventoryView,
  EncounterPreviewDecision,
  FootworkStep,
  FunctionalCombatItem,
  StepEvaluator,
  Vec3Like,
} from './encounter-types.js';

export function createEncounterInventoryView(
  driver: CombatEncounterDriverLike,
  bot: CombatBotLike,
): EncounterInventoryView {
  const getItems = (): CombatItemLike[] => driver.authoritativeItems?.(bot) ?? [];
  const currentHeld = (): CombatItemLike | null =>
    getItems().find((i) => i.slot === handSlot(bot) && i.name === bot.heldItem?.name) ?? bot.heldItem ?? null;
  const weaponName = (): string | null => {
    const slot = handSlot(bot);
    return (slot != null ? driver.ledger?.item?.(slot)?.name : null) ?? bot.heldItem?.name ?? null;
  };
  const slotRev = (): number => {
    const slot = handSlot(bot);
    return slot != null ? (driver.ledger?.slotRevision?.(slot) ?? 0) : 0;
  };
  const offhandShield = (): boolean =>
    (driver.ledger?.item?.(OFFHAND_SLOT)?.name ?? bot.inventory?.slots?.[OFFHAND_SLOT]?.name) === 'shield';
  const handSlotOf = (): number | null => handSlot(bot) ?? null;
  return { getItems, currentHeld, weaponName, slotRev, offhandShield, handSlotOf };
}

export async function equipEncounterItem({
  driver,
  op,
  session,
  inv,
  item,
  checkGuard,
  setKeys,
  clearShield,
  recordInput,
  clock,
  onEquipped,
}: {
  driver: CombatEncounterDriverLike;
  op: CombatEncounterOpLike;
  session: CombatEncounterSessionLike;
  inv: EncounterInventoryView;
  item: CombatItemLike | null | undefined;
  checkGuard: () => void;
  setKeys: (keys: string[]) => void;
  clearShield: () => void;
  recordInput: () => void;
  clock: () => number;
  onEquipped: (info: { slot: number | null; slotRev: number; weaponName: string | null; itemKey: string | null; now: number }) => void;
}): Promise<boolean> {
  if (!item || (item.slot === inv.handSlotOf() && item.name === inv.weaponName())) return false;
  setKeys([]);
  clearShield();
  await driver.equip(item, deriveOperationContext(op, { guard: checkGuard }));
  recordInput();
  const now = clock();
  session.lastEquipAt = now;
  onEquipped({
    slot: inv.handSlotOf(),
    slotRev: inv.slotRev(),
    weaponName: item.name ?? null,
    itemKey: itemVariantKey(item),
    now,
  });
  checkGuard();
  return true;
}

export async function runEncounterPrep({
  driver,
  session,
  op,
  opts,
  bot,
  inv,
  explicit,
  checkGuard,
  onMutated,
  onWeaponSwap,
}: {
  driver: CombatEncounterDriverLike;
  session: CombatEncounterSessionLike;
  op: CombatEncounterOpLike;
  opts: CombatEncounterOptions;
  bot: CombatBotLike;
  inv: EncounterInventoryView;
  explicit: CombatEntityLike | null;
  checkGuard: () => void;
  onMutated: () => void;
  onWeaponSwap: () => void;
}): Promise<CombatPrepResultLike | null> {
  // Single-lease checkpointed prep & exact itemRef weapon verification before attacking.
  const prepSteps: unknown[] = [];
  if (Array.isArray(opts.prep) && opts.prep.length > 0) prepSteps.push(...opts.prep);
  if (opts.itemRef !== undefined) prepSteps.push({ op: 'equip', itemRef: opts.itemRef, destination: 'hand' });
  if (prepSteps.length > 0 && typeof driver.executePrepSteps === 'function') {
    session.combatPrepActive = true;
    let prepRes: CombatPrepResultLike;
    try {
      prepRes = await driver.executePrepSteps(op, prepSteps, { defaultEntity: explicit });
    } finally {
      session.combatPrepActive = false;
    }
    if (prepRes.mutated) {
      onMutated();
      if (prepRes.completed?.some((c) => c.op === 'equip' || c.op === 'offhand')) {
        onWeaponSwap();
      }
    }
    if (!prepRes.ok) {
      return prepRes;
    }
  }

  // Auto-equip offhand shield at encounter start via executePrepSteps (preserving totems and crossbow rockets).
  const hasExplicitOffhandPrep = prepSteps.some(
    (step) => step !== null && typeof step === 'object' && 'op' in step && (step as { op?: unknown }).op === 'offhand',
  );
  if (!hasExplicitOffhandPrep && typeof driver.executePrepSteps === 'function' && !bot.currentWindow && !inv.offhandShield()) {
    const offhandItem = driver.ledger?.item?.(OFFHAND_SLOT) ?? bot.inventory?.slots?.[OFFHAND_SLOT] ?? null;
    const bagItems = inv.getItems();
    const hasCrossbow = bagItems.some((i) => i?.name === 'crossbow' && (i.count ?? 1) > 0);
    const hasUsableShield = bagItems.some(
      (i) => i?.name === 'shield' && (i.count ?? 1) > 0 &&
        (i.remainingDurability == null || i.remainingDurability > 0) &&
        (i.durability == null || i.durability > 0),
    );
    if (hasUsableShield && canReplaceOffhandWithShield(offhandItem, hasCrossbow)) {
      session.combatPrepActive = true;
      try {
        const shieldPrepRes = await driver.executePrepSteps(op, [{ op: 'offhand', item: 'shield' }], { defaultEntity: explicit });
        if (shieldPrepRes?.mutated) onMutated();
        if (shieldPrepRes?.effects === FX.UNKNOWN) {
          throw new ContractError(E.UNCONFIRMED_EFFECT, 'Offhand shield equip left unconfirmed inventory state.', {
            details: { dispatch: 'inDoubt', effects: FX.UNKNOWN },
          });
        }
      } catch (err) {
        checkGuard();
        const code = (err as { code?: string } | null)?.code;
        if (code === E.BODY_DIRTY || code === E.UNCONFIRMED_EFFECT || code === E.INTERRUPTED || code === E.EPOCH_STALE) {
          throw err;
        }
      } finally {
        session.combatPrepActive = false;
      }
      checkGuard();
    }
  }
  return null;
}

export async function restoreEncounterHand(
  driver: CombatEncounterDriverLike,
  op: CombatEncounterOpLike,
  previous: CombatItemLike | null,
  session: CombatEncounterSessionLike,
  generation: number,
  getItems: () => CombatItemLike[],
  currentHeld: () => CombatItemLike | null,
): Promise<void> {
  const { bot, signal, epoch } = op;
  const guard = () => {
    const arbiter = driver._hostArbiter;
    if (signal.aborted || driver.controls?.signal?.aborted || epoch !== driver.epoch || generation !== driver.stopGeneration ||
        driver.stopLatch?.halted || bot.currentWindow || driver.session !== session || session.ended ||
        arbiter?.revoking || arbiter?.lease?.signal?.aborted || (arbiter?.lease && arbiter.lease.epoch !== epoch)) throw interrupted();
  };
  try {
    guard();
    const restore = deriveOperationContext(op, { guard });
    const current = currentHeld();
    if (!previous) {
      if (current) await driver._unequipHand?.(restore);
      return;
    }
    const items = getItems();
    const match = (i: CombatItemLike) => itemVariantKey(i) === itemVariantKey(previous);
    const item = items.find((i) => i.slot === previous.slot && match(i)) ?? items.find(match) ?? items.find((i) => i.name === previous.name);
    if (item && (!current || item.slot !== current.slot || itemVariantKey(item) !== itemVariantKey(current))) {
      await driver.equip(item, restore);
    }
  } catch {
    // An interrupted lease owns no late inventory writes.
  }
}

export function startCombatEat({
  driver,
  op,
  food,
  now,
  checkGuard,
  recordInput,
}: {
  driver: CombatEncounterDriverLike;
  op: CombatEncounterOpLike;
  food: FunctionalCombatItem;
  now: number;
  checkGuard: () => void;
  recordInput: () => void;
}): EncounterActiveEat {
  const controller = new AbortController();
  const eatHoldMs = Math.max(2100, COMBAT_EAT_MS + COMBAT_TICK_MS);
  const meal: EncounterActiveEat = {
    startedAt: now,
    until: now + eatHoldMs,
    controller,
  };
  meal.work = driver.v5Use({ via: 'held', gesture: 'hold', held: food.name, holdMs: eatHoldMs }, deriveOperationContext(op, {
    signal: AbortSignal.any([op.signal, controller.signal]), guard: checkGuard,
  })).then(() => undefined, (err: unknown) => { meal.error = err; }).finally(() => { meal.done = true; });
  recordInput();
  return meal;
}

export type MeleeStrikeResult =
  | { status: 'continue'; jumping: boolean }
  | { status: 'declined'; jumping: boolean }
  | {
      status: 'swung';
      jumping: false;
      attempt: CombatAttemptRecord;
      postStrike: { id: number | string; from: Vec3Like; exit: Vec3Like; since: number } | null;
      committedExit: FootworkStep | null;
    };

export async function executeMeleeStrike({
  driver,
  op,
  botWithEntity,
  inv,
  d,
  liveTarget,
  evidence,
  fight,
  cacheState,
  inside,
  stepEvaluator,
  valid,
  activeKeys,
  jumping,
  epoch,
  checkGuard,
  setKeys,
  clearShield,
  equip,
  tick,
}: {
  driver: CombatEncounterDriverLike;
  op: CombatEncounterOpLike;
  botWithEntity: CombatBotWithEntity;
  inv: EncounterInventoryView;
  d: EncounterPreviewDecision;
  liveTarget: CombatEntityLike & { id: number | string; position: Vec3Like };
  evidence: CombatEvidenceTracker;
  fight: EncounterFightHandle;
  cacheState: { current: { interval: number; decision: EncounterPreviewDecision } | null };
  inside: (p: Vec3Like) => boolean;
  stepEvaluator: StepEvaluator | undefined;
  valid: (live: CombatEntityLike | null | undefined) => live is CombatEntityLike & { position: Vec3Like };
  activeKeys: readonly string[];
  jumping: boolean;
  epoch: number;
  checkGuard: () => void;
  setKeys: (keys: string[]) => void;
  clearShield: () => void;
  equip: (item: CombatItemLike | null | undefined, countSwap?: boolean) => Promise<boolean>;
  tick: () => Promise<void>;
}): Promise<MeleeStrikeResult> {
  const { snapshot } = d;
  const sweep = () => checkMeleeSweep({
    attackerPos: botWithEntity.entity.position, targetPos: liveTarget.position, target: liveTarget,
    entities: botWithEntity.entities, attacker: botWithEntity.entity, attackerId: botWithEntity.entity.id,
  });
  const choice = !botWithEntity.currentWindow ? chooseMeleeWeapon(inv.getItems(), { avoidSweep: !sweep().safe, held: inv.currentHeld(), targetName: liveTarget.name }) : null;
  if (choice?.swap && await equip(choice.item)) {
    await tick();
    return { status: 'continue', jumping };
  }
  if (inv.weaponName()?.endsWith('_sword') && !sweep().safe) {
    throw notSent(error(E.OUT_OF_REACH, 'Nearby player makes melee sweep unsafe.', undefined));
  }
  if (d.jumpCrit && !jumping) {
    setKeys(['jump']);
    await tick();
    return { status: 'continue', jumping: true };
  }
  if (jumping && (botWithEntity.entity.velocity?.y ?? 0) >= 0 && !botWithEntity.entity.onGround) {
    setKeys([]);
    await tick();
    return { status: 'continue', jumping };
  }
  const wasSprinting = activeKeys.includes('sprint') || Boolean(botWithEntity.controlState?.sprint);
  setKeys([]);
  if (wasSprinting) {
    botWithEntity.setControlState?.('sprint', false);
    if (d.sprintReset) {
      await tick();
      if (fight.preview()?.action !== 'strike') return { status: 'continue', jumping };
    }
  }
  await lookAtEntity(driver, liveTarget, deriveOperationContext(op, { guard: checkGuard }));
  checkGuard();
  const current = driver.geometry().entityDistance(driver.workPose(), liveTarget);
  if (botWithEntity.entities?.[liveTarget.id] !== liveTarget || !valid(liveTarget) || !current.visible || current.distance > snapshot.attackReach ||
      isCreeperFusing(liveTarget, driver.data)) {
    await tick();
    return { status: 'continue', jumping };
  }
  if (inv.weaponName()?.endsWith('_sword') && !sweep().safe) throw notSent(error(E.OUT_OF_REACH, 'Nearby player makes melee sweep unsafe.', undefined));
  const latest = fight.preview();
  if (latest?.action !== 'strike' || latest.live !== liveTarget) {
    cacheState.current = null;
    await tick();
    return { status: 'continue', jumping };
  }
  if (!latest.cornerCounter && (!inside(botWithEntity.entity.position) || !inside(liveTarget.position))) {
    cacheState.current = null;
    await tick();
    return { status: 'continue', jumping };
  }
  const stepContext = {
    from: botWithEntity.entity.position, terrain: d.terrain, inside: latest.cornerCounter ? undefined : inside,
    stepEvaluator, velocity: botWithEntity.entity.velocity,
  };
  const exit = latest.exit ? verifiedStep(stepContext, latest.exit.pos, latest.exit.side) : null;
  if (liveTarget.name === 'creeper' && !exit) {
    await tick();
    return { status: 'continue', jumping };
  }
  const sprintReset = Boolean(latest.sprintReset && !jumping && (latest.cornerCounter ||
    (latest.verifiedAdvance && verifiedStep(stepContext, latest.verifiedAdvance.pos, 'advance'))));
  clearShield();
  if (sprintReset) botWithEntity.setControlState?.('sprint', true);
  const attempt = evidence.recordAttempt({ epoch, entityId: liveTarget.id, entityUuid: liveTarget.uuid ?? null, entity: liveTarget, weaponName: inv.weaponName() });
  let sent: boolean | void;
  try {
    op._dispatched = true;
    op._onDispatched?.();
    sent = botWithEntity.attack?.(liveTarget);
  } catch (err: unknown) {
    if (readErrorDetails(err)?.dispatch === 'notSent') evidence.discardAttempt(attempt);
    throw err;
  } finally {
    if (sprintReset) botWithEntity.setControlState?.('sprint', false);
  }
  if (sent === false) {
    evidence.discardAttempt(attempt);
    return { status: 'declined', jumping: false };
  }
  const postStrike = (liveTarget.name === 'creeper' || latest.pressure.melee.length >= 2) && !evidence.summary().killed && latest.exit && snapshot.pos
    ? { id: liveTarget.id, from: { ...snapshot.pos }, exit: latest.exit.pos, since: snapshot.now }
    : null;
  return {
    status: 'swung',
    jumping: false,
    attempt,
    postStrike,
    committedExit: postStrike ? (latest.exit ?? null) : null,
  };
}
