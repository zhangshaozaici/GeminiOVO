import type { DriverSession, MineflayerDriverHost } from '../driver-types.js';
import type { MineflayerBotLike } from '../protocol/types.js';
import { cell } from './terrain.js';
import { hasClearWaterColumnToAir, isMagmaColumnHazard } from './water-locomotion.js';

function releaseBuoyancyJump(session: DriverSession, bot: MineflayerBotLike): void {
  if (!session.buoyancyOwnsJump) return;
  session.buoyancyOwnsJump = false;
  bot.setControlState?.('jump', false);
  if (bot.jumpQueued) (bot as { jumpQueued?: boolean }).jumpQueued = false;
}

/**
 * Maintains steady surface treading in open deep water while yielding cleanly to
 * navigation, combat, fall-water rescue, vital hazards, windows, and shallow wading.
 */
export function tickSurfaceBuoyancy(
  driver: MineflayerDriverHost,
  session: DriverSession,
  bot: MineflayerBotLike,
): void {
  const pos = bot?.entity?.position;
  if (
    !pos ||
    session.ended ||
    driver.session !== session ||
    driver.stopLatch?.halted ||
    bot.vehicle ||
    bot.currentWindow ||
    session.combat ||
    session.fallWater?.lease ||
    session.navActive ||
    driver._activeHold ||
    bot.usingHeldItem ||
    (session.activeWrite && !session.buoyancyAllowedDuringDig)
  ) {
    releaseBuoyancyJump(session, bot);
    return;
  }
  if (typeof bot.setControlState !== 'function') return;

  const view = driver.terrain();
  const feetCell = cell(pos);
  const atFeet = view.at(feetCell);
  const inWaterFoot = Boolean(
    atFeet.isWaterVolume ||
    atFeet.isWater ||
    (pos.y - feetCell.y < 0.25 && view.at({ x: feetCell.x, y: feetCell.y - 1, z: feetCell.z }).isWaterVolume),
  );
  if (!inWaterFoot || isMagmaColumnHazard(view, pos)) {
    releaseBuoyancyJump(session, bot);
    return;
  }

  const eyeH = typeof bot.entity?.eyeHeight === 'number' ? bot.entity.eyeHeight : 1.62;
  const eyeBreathable = view.breathable({ x: pos.x, y: pos.y + eyeH, z: pos.z });
  if (bot.entity?.onGround === true && eyeBreathable) {
    releaseBuoyancyJump(session, bot);
    return;
  }

  const col = hasClearWaterColumnToAir(view, pos, {
    width: bot.entity?.width ?? 0.6,
    height: bot.entity?.height ?? 1.8,
  });
  if (!col.clear || col.surfaceY == null) {
    releaseBuoyancyJump(session, bot);
    return;
  }

  const surfaceCell = { x: feetCell.x, y: col.surfaceY, z: feetCell.z };
  const waterSurfaceY = view.waterSurface?.(surfaceCell) ?? (col.surfaceY + 0.88);
  const vy = bot.entity?.velocity?.y ?? 0;

  // Hysteresis avoids bobbing out of shallow edge cells while keeping eyes above water.
  const shouldHold = session.buoyancyOwnsJump
    ? !eyeBreathable || pos.y < waterSurfaceY - 0.45 || vy < 0
    : !eyeBreathable || pos.y < waterSurfaceY - 0.65 || (pos.y < waterSurfaceY - 0.5 && vy < -0.02);

  if (shouldHold) {
    session.buoyancyOwnsJump = true;
    bot.setControlState('jump', true);
  } else {
    releaseBuoyancyJump(session, bot);
  }
}
