import { ERROR_CODES as E } from '../../contracts/index.js';
import { handSlot } from '../inventory/player-slots.js';
import {
  cancelHeldUse,
  computeLookAngles,
  sendPositionLookSync,
  sendUseItem,
} from '../protocol/input-763.js';
import { canWriteClientPacket } from '../protocol/protocol-adapter.js';
import { error, vec } from '../world/driver-helpers.js';
import { notSent } from '../placement-verifier.js';
import {
  ARROW_ITEM_NAMES,
  BOW_FULL_SPEED,
  CROSSBOW_FIREWORK_SPEED,
  CROSSBOW_SPEED,
  bowSpeedForChargeMs,
  collectOtherPlayers,
  crossbowLoadTimeMs,
  getItemEnchantLevel,
  hasAvailableAmmo,
  hasMultishotEnchant,
  isCrossbowLoaded,
  readCrossbowProjectileName,
  solveBallisticAim,
} from './projectile-763.js';
import { COMBAT_TICK_MS, eye, isRangedThreatEntity } from './targeting.js';
import type {
  CombatActiveHoldLike,
  CombatBotLike,
  CombatBotWithEntity,
  CombatEncounterDriverLike,
  CombatEncounterOpLike,
  CombatEntityLike,
  CombatItemLike,
  CombatModeSelection,
  ExecuteRangedCycleInput,
  FindBestRangedWeaponOptions,
  FootworkStep,
  RangedCycleResult,
  RangedDebitPool,
  RangedDebitTracker,
  RangedWeaponChoice,
  SelectCombatModeOptions,
  Vec3Like,
} from './encounter-types.js';

export const RANGED_WEAPONS = new Set(['bow', 'crossbow']);

export function readErrorDetails(err: unknown): Record<string, unknown> | null {
  if (err === null || typeof err !== 'object' || !('details' in err)) return null;
  const d = (err as { details?: unknown }).details;
  return d !== null && typeof d === 'object' ? (d as Record<string, unknown>) : null;
}

/**
 * Selects active combat mode (`melee` vs `ranged`) for `mode: 'melee' | 'ranged' | 'auto'`.
 */
export function selectCombatMode({
  mode = 'melee',
  target = null,
  dist = Infinity,
  hasLos = true,
  hasRangedWeapon = false,
  hasAmmo = false,
  targetUnreachable = false,
}: SelectCombatModeOptions = {}): CombatModeSelection {
  if (mode === 'melee') return { mode: 'melee', reason: 'explicit_melee' };
  if (mode === 'ranged') {
    if (!hasRangedWeapon) return { mode: 'blocked', reason: 'missing_ranged_weapon' };
    if (!hasAmmo) return { mode: 'blocked', reason: 'missing_ammo' };
    return { mode: 'ranged', reason: 'explicit_ranged' };
  }
  // auto mode: never use ranged arrows against arrow-immune endermen
  if (target?.name === 'enderman') return { mode: 'melee', reason: 'arrow_immune_target' };
  if (hasRangedWeapon && hasAmmo && target?.name === 'witch' && dist > 3) return { mode: 'ranged', reason: 'witch_standoff' };
  if (hasRangedWeapon && hasAmmo && hasLos) {
    if (
      targetUnreachable ||
      dist > 4.5 ||
      (target?.name === 'creeper' && dist > 3.2) ||
      (isRangedThreatEntity(target) && dist > 4.0)
    ) {
      return { mode: 'ranged', reason: 'auto_ranged' };
    }
  }
  return { mode: 'melee', reason: 'auto_melee' };
}

export function findBestRangedWeapon(
  items: readonly (CombatItemLike | null | undefined)[] = [],
  { bot = null, ledger = null, held = null }: FindBestRangedWeaponOptions = {},
): RangedWeaponChoice | null {
  const candidates: RangedWeaponChoice[] = [];
  for (const item of items ?? []) {
    if (!item || typeof item.name !== 'string') continue;
    const clean = item.name.replace(/^minecraft:/, '').toLowerCase();
    if (!RANGED_WEAPONS.has(clean)) continue;
    if ((item.count ?? 1) <= 0) continue;
    const loaded = clean === 'crossbow' && isCrossbowLoaded(item);
    const ammoOk = loaded || hasAvailableAmmo(bot, ledger, { weaponName: clean, item });
    if (!ammoOk) continue;
    const isHeld = Boolean(held && (item === held || (item.slot != null && held.slot === item.slot)));
    let enchBonus = 0;
    if (Array.isArray(item.enchants)) {
      for (const e of item.enchants) {
        const ename = String(e?.name ?? e?.id ?? '').replace(/^minecraft:/, '');
        const lvl = Math.max(1, Number(e?.lvl ?? e?.level ?? 1) || 1);
        if (ename === 'power') enchBonus += lvl * 6;
        else if (ename === 'quick_charge') enchBonus += lvl * 5;
        else if (ename === 'multishot') enchBonus += 12;
        else if (ename === 'piercing') enchBonus += lvl * 3.5;
        else if (ename === 'flame') enchBonus += 5;
        else if (ename === 'infinity') enchBonus += 4;
        else if (ename === 'punch') enchBonus += lvl * 2;
        else enchBonus += 1.5;
      }
    }
    const score =
      (loaded ? 100 : 0) +
      (clean === 'bow' ? 20 : 15) +
      (isHeld ? 5 : 0) +
      enchBonus;
    candidates.push({ item: { ...item, name: item.name }, name: clean, loaded, isHeld, score });
  }
  candidates.sort((a, b) => b.score - a.score || (a.item.slot ?? 99) - (b.item.slot ?? 99));
  return candidates[0] ?? null;
}

// Observe debit receipts through the flight window; don't stop moving to wait for inventory.
export function trackRangedDebits(driver: CombatEncounterDriverLike, { mutationRecord, bot, epoch }: CombatEncounterOpLike): RangedDebitTracker | null {
  if (!mutationRecord) return null;
  const ledger = driver.ledger;
  if (!ledger) return null;
  const dimension = bot.game?.dimension;
  const pools = new Map<number | string | null, RangedDebitPool>();
  const looseAmmo = () => [...ARROW_ITEM_NAMES, 'firework_rocket'].reduce((n, name) => n + (ledger.count?.(name) ?? 0), 0);
  const settle = (rawPacket: unknown) => {
    if (rawPacket === null || typeof rawPacket !== 'object') return;
    const packet = rawPacket as { epoch?: unknown; dimension?: unknown };
    if (packet.epoch !== epoch || packet.dimension !== dimension) return;
    for (const [key, pool] of pools) {
      const count = pool.read();
      if (count == null) continue;
      const prevCount = pool.count ?? count;
      for (let debit = prevCount - count; debit > 0 && pool.pending.length; debit--) {
        mutationRecord.confirmMutation(pool.pending.shift());
      }
      pool.count = count;
      if (!pool.pending.length) pools.delete(key);
    }
  };
  driver.on?.('serverInventory', settle);
  return {
    close: () => driver.off?.('serverInventory', settle),
    dispatch(weapon, loaded, send) {
      if (!loaded && (bot.game?.gameMode === 'creative' ||
        (weapon?.name === 'bow' && getItemEnchantLevel(weapon, 'infinity') > 0 &&
          !(ledger.count?.('spectral_arrow') ?? 0) && !(ledger.count?.('tipped_arrow') ?? 0)))) return send();

      const slot = handSlot(bot);
      const key: number | string | null = loaded ? slot : 'loose';
      const read = loaded ? () => {
        const item = slot != null ? ledger.item?.(slot) : null;
        return item?.name === 'crossbow' ? Number(isCrossbowLoaded(item)) : null;
      } : looseAmmo;
      const pool = pools.get(key) ?? { read, count: read(), pending: [] };
      const token = mutationRecord.beginMutation({ kind: 'ranged_ammo', slot });
      pool.pending.push(token);
      pools.set(key, pool);
      const reject = (reason: string) => {
        const index = pool.pending.indexOf(token);
        if (index < 0) return;
        pool.pending.splice(index, 1);
        mutationRecord.rejectMutation(token, reason);
        if (!pool.pending.length) pools.delete(key);
      };
      try {
        const sent = send();
        if (sent === false) reject('send_declined');
        return sent;
      } catch (err: unknown) {
        const details = readErrorDetails(err);
        if (details?.dispatch === 'notSent') {
          reject(typeof details.reason === 'string' ? details.reason : 'not_sent');
        }
        throw err;
      }
    },
  };
}

export function aimEncounterStep(
  botWithEntity: CombatBotWithEntity,
  step: FootworkStep | null | undefined,
  face: Vec3Like | null | undefined,
  force: boolean,
  shieldGuard = false,
): void {
  const pos = botWithEntity.entity.position;
  if (!step && !(shieldGuard && face)) return;
  const desiredYaw = step ? step.yaw : Math.atan2(pos.x - face!.x, pos.z - face!.z);
  const pitch = face ? computeLookAngles(eye(pos, botWithEntity.entity.eyeHeight), face).pitch : (botWithEntity.entity.pitch ?? 0);
  const yawDiff = Math.atan2(Math.sin(desiredYaw - (botWithEntity.entity.yaw ?? 0)), Math.cos(desiredYaw - (botWithEntity.entity.yaw ?? 0)));
  if (force || Math.abs(yawDiff) > 0.025 || Math.abs(pitch - (botWithEntity.entity.pitch ?? 0)) > 0.035) {
    if (canWriteClientPacket(botWithEntity)) {
      sendPositionLookSync(botWithEntity, { position: pos, yaw: desiredYaw, pitch });
    } else {
      botWithEntity.entity.yaw = desiredYaw;
      botWithEntity.entity.pitch = pitch;
    }
  }
}

export function sendEncounterShieldUse(bot: CombatBotLike): unknown {
  return sendUseItem(bot, { hand: 1 });
}

export async function lookAtEntity(
  driver: CombatEncounterDriverLike,
  entity: CombatEntityLike | null | undefined,
  op: CombatEncounterOpLike,
): Promise<void> {
  const { bot } = op;
  if (!entity?.position || !bot?.entity?.position) return;
  const targetPt = vec(entity.position).offset(0, (entity.height ?? 1.8) * 0.65, 0);
  if (typeof driver.aimOnWire === 'function') {
    await driver.aimOnWire(targetPt, op);
    return;
  }
  const eyeY = bot.entity.position.y + (bot.entity.eyeHeight ?? 1.62);
  const dx = targetPt.x - bot.entity.position.x;
  const dy = targetPt.y - eyeY;
  const dz = targetPt.z - bot.entity.position.z;
  const yaw = Math.atan2(-dx, -dz);
  const pitch = Math.atan2(dy, Math.hypot(dx, dz));
  if (canWriteClientPacket(bot)) {
    sendPositionLookSync(bot, { position: bot.entity.position, yaw, pitch, onGround: bot.entity.onGround === true });
  }
}

export async function executeRangedCycle(
  {
    bot,
    driver,
    guard,
    deadline,
    epoch,
    live,
    weaponItem,
    tracker,
    tick,
    recordInput,
    rangedDebits,
    shouldYield,
  }: ExecuteRangedCycleInput,
  clock: () => number,
): Promise<RangedCycleResult> {
  const cleanWeapon = weaponItem?.name?.replace(/^minecraft:/, '').toLowerCase() ?? 'bow';
  const isBow = cleanWeapon === 'bow';
  const loadedCrossbow = cleanWeapon === 'crossbow' && isCrossbowLoaded(weaponItem);
  const multishot = hasMultishotEnchant(weaponItem);
  const terrain = driver.terrain?.();
  const rawEyeHeight = bot.entity.eyeHeight;
  const eyeHeight = typeof rawEyeHeight === 'number' && Number.isFinite(rawEyeHeight) ? rawEyeHeight : 1.62;
  const eyePos = { x: bot.entity.position.x, y: bot.entity.position.y + eyeHeight, z: bot.entity.position.z };
  const players = collectOtherPlayers(bot.entities, bot.entity, { includeFriendly: true, target: live });
  const projName = loadedCrossbow ? (readCrossbowProjectileName(weaponItem) ?? 'arrow') : 'arrow';
  const speed = isBow ? BOW_FULL_SPEED : (projName === 'firework_rocket' ? CROSSBOW_FIREWORK_SPEED : CROSSBOW_SPEED);
  const gravity = projName === 'firework_rocket' ? 0 : 0.05;

  const sol = solveBallisticAim({
    eyePos,
    targetPos: live.position,
    targetVelocity: live.velocity ?? null,
    targetWidth: live.width ?? 0.6,
    targetHeight: live.height ?? 1.8,
    targetOnGround: live.onGround !== false,
    weaponName: cleanWeapon,
    speed,
    gravity,
    terrain,
    players,
    multishot,
  });
  if (sol.blockedByPlayer) {
    throw notSent(error(E.POLICY_DENIED, 'Player in bow line of fire.', undefined));
  }
  if (sol.obstructed) {
    return { fired: false, blockedReason: 'line_of_fire_blocked', canFallbackMelee: true };
  }

  if (canWriteClientPacket(bot)) {
    sendPositionLookSync(bot, { position: bot.entity.position, yaw: sol.yaw, pitch: sol.pitch, onGround: bot.entity.onGround === true });
  }
  guard();
  const dispatchAmmo = (loaded: boolean, send: () => unknown) => rangedDebits ? rangedDebits.dispatch(weaponItem, loaded, send) : send();

  if (loadedCrossbow) {
    const curLive = bot.entities?.[live.id];
    if (curLive !== live || curLive.isValid === false || shouldYield()) {
      return { fired: false, retry: true };
    }
    const att = tracker.recordAttempt({
      epoch,
      entityId: live.id,
      entityUuid: live.uuid ?? null,
      entity: live,
      weaponName: cleanWeapon,
      kind: 'ranged',
      projectileName: projName,
    });
    const sent = dispatchAmmo(true, () => sendUseItem(bot, { hand: 0, instant: true }));
    if (sent === false) {
      tracker.discardAttempt(att);
      return { fired: false, blockedReason: 'send_declined', canFallbackMelee: false };
    }
    recordInput();
    return { fired: true, attempt: att, flightMs: (sol.flightTicks ?? 4) * COMBAT_TICK_MS };
  }

  const holdMs = isBow ? Math.min(1000, Math.max(200, deadline - clock() - 100)) : crossbowLoadTimeMs(weaponItem);
  const sentStart = sendUseItem(bot, { hand: 0, instant: false });
  if (sentStart === false) {
    return { fired: false, blockedReason: 'send_declined', canFallbackMelee: false };
  }
  const startAt = clock(), release = () => bot.deactivateItem?.();
  const releaseAmmo = () => {
    const sent = dispatchAmmo(false, release);
    if (sent !== false) recordInput();
    return sent;
  };
  const holdState: CombatActiveHoldLike = {
    epoch,
    hand: 0,
    slot: handSlot(bot),
    itemName: cleanWeapon,
    isBow,
    quickBarSlot: bot.quickBarSlot,
    // Completing a crossbow charge can spend a round even when the shot is cancelled.
    ...(!isBow && { release: () => clock() - startAt >= holdMs ? releaseAmmo() : release() }),
  };
  driver._activeHold = holdState;
  recordInput();

  try {
    const targetDeadline = Math.min(deadline - 50, startAt + holdMs);
    while (clock() < targetDeadline) {
      guard();
      const curLive = bot.entities?.[live.id];
      if (curLive !== live || curLive.isValid === false || !curLive.position || shouldYield()) return { fired: false, retry: true };
      const curEye = { x: bot.entity.position.x, y: bot.entity.position.y + eyeHeight, z: bot.entity.position.z };
      const stepSol = solveBallisticAim({
        eyePos: curEye,
        targetPos: curLive.position,
        targetVelocity: curLive.velocity ?? null,
        targetWidth: curLive.width ?? 0.6,
        targetHeight: curLive.height ?? 1.8,
        targetOnGround: curLive.onGround !== false,
        weaponName: cleanWeapon,
        speed: isBow ? bowSpeedForChargeMs(Math.max(200, clock() - startAt)) : speed,
        gravity,
        terrain,
        players: collectOtherPlayers(bot.entities, bot.entity, { includeFriendly: true, target: live }),
        multishot,
      });
      if (stepSol.blockedByPlayer) throw error(E.POLICY_DENIED, 'Player in bow line of fire.', undefined);
      if (canWriteClientPacket(bot)) {
        sendPositionLookSync(bot, { position: bot.entity.position, yaw: stepSol.yaw, pitch: stepSol.pitch, onGround: bot.entity.onGround === true });
      }
      await tick();
    }
    guard();
    const finalTarget = bot.entities?.[live.id];
    if (finalTarget !== live || finalTarget.isValid === false || !finalTarget.position || shouldYield()) return { fired: false, retry: true };
    if (!isBow && clock() - startAt < holdMs) {
      return { fired: false, blockedReason: 'timeout', canFallbackMelee: true };
    }
    const actualSpeed = isBow ? bowSpeedForChargeMs(Math.max(200, clock() - startAt)) : speed;
    const finalEye = { x: bot.entity.position.x, y: bot.entity.position.y + eyeHeight, z: bot.entity.position.z };
    const finalSol = solveBallisticAim({
      eyePos: finalEye,
      targetPos: finalTarget.position,
      targetVelocity: finalTarget.velocity ?? null,
      targetWidth: finalTarget.width ?? 0.6,
      targetHeight: finalTarget.height ?? 1.8,
      targetOnGround: finalTarget.onGround !== false,
      weaponName: cleanWeapon,
      speed: actualSpeed,
      gravity,
      terrain,
      players: collectOtherPlayers(bot.entities, bot.entity, { includeFriendly: true, target: live }),
      multishot,
    });
    if (finalSol.blockedByPlayer) throw error(E.POLICY_DENIED, 'Player in bow line of fire.', undefined);
    if (finalSol.obstructed) return { fired: false, blockedReason: 'line_of_fire_blocked', canFallbackMelee: true };
    if (canWriteClientPacket(bot)) {
      sendPositionLookSync(bot, { position: bot.entity.position, yaw: finalSol.yaw, pitch: finalSol.pitch, onGround: bot.entity.onGround === true });
    }
    const att = tracker.recordAttempt({
      epoch,
      entityId: live.id,
      entityUuid: finalTarget.uuid ?? null,
      entity: finalTarget,
      weaponName: cleanWeapon,
      kind: 'ranged',
      projectileName: projName,
    });
    driver._activeHold = null;
    if (releaseAmmo() === false) {
      if (isBow) cancelHeldUse(bot, { isBow: true, hand: 0, currentQuickBarSlot: holdState.quickBarSlot });
      tracker.discardAttempt(att);
      return { fired: false, blockedReason: 'send_declined' };
    }
    if (!isBow) {
      const sentFire = sendUseItem(bot, { hand: 0, instant: true });
      if (sentFire === false) {
        tracker.discardAttempt(att);
        return { fired: false, blockedReason: 'send_declined' };
      }
      recordInput();
    }
    return { fired: true, attempt: att, flightMs: (finalSol.flightTicks ?? 4) * COMBAT_TICK_MS };
  } finally {
    if (driver._activeHold === holdState) {
      driver._activeHold = null;
      if (isBow) cancelHeldUse(bot, { isBow: true, hand: 0, currentQuickBarSlot: holdState.quickBarSlot });
      else holdState.release?.();
    }
  }
}
