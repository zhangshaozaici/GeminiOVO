import { offset } from './terrain.js';

/**
 * Shared water treading helper extracted from Locomotion.
 * Handles magma bubble-column sneaking and lateral escape toward nearby dry banks.
 */
export async function treadWaterSurface(motion: any, endMs: any, { requiresSneak = false, isStableWaterExit }: Record<string, any> = {}) {
  const now = () => (typeof motion.ex?.now === 'function' ? motion.ex.now() : performance.now());
  const deadline = endMs ?? (motion.ex?.ctx?.deadlineMs ?? now() + 4000);
  let breathableTicks = 0;
  try {
    motion.ex.guard?.();
    while (now() < deadline && motion.waterCell() && !isStableWaterExit(motion.t, motion.entity, motion, { dryOnly: true })) {
      motion.ex.guard?.();
      const dry = motion.drowningPaths().air.find((p: any) => p.motion === 'escape' || p.route?.at(-1)?.motion === 'escape');
      if (dry?.route?.length) {
        for (const edge of dry.route) {
          const from = motion.stance();
          if (!from || !(await motion.travel(edge, from, { emergency: true }))) break;
          if (isStableWaterExit(motion.t, motion.entity, motion, { dryOnly: true })) {
            return { recovered: true, escapedDry: true };
          }
        }
        if (isStableWaterExit(motion.t, motion.entity, motion, { dryOnly: true })) {
          return { recovered: true, escapedDry: true };
        }
      }
      const wc = motion.waterCell();
      if (!wc) break;
      const surfaceY = motion.t.waterSurface(wc) ?? (wc.y + 0.88);
      const eyeBreathable = motion.t.breathable(motion.eye());
      const vy = motion.entity.velocity?.y ?? 0;
      const onMagmaCol = Boolean(
        requiresSneak ||
        (motion.t.at(wc).name === 'bubble_column' &&
          (motion.t.at(wc).properties?.drag === true || motion.t.at(offset(wc, 0, -1, 0)).name === 'magma_block'))
      );
      for (const k of ['forward', 'back', 'left', 'right', 'sprint']) motion.ex.control(k, false);
      motion.ex.control('sneak', onMagmaCol);
      const holdJump = !onMagmaCol && (!eyeBreathable || motion.feet.y < surfaceY - 0.65 || vy < -0.02);
      motion.ex.control('jump', holdJump);
      if (!holdJump && motion.bot.jumpQueued) motion.bot.jumpQueued = false;
      await motion.ex.tick();
      const eyeOk = motion.t.breathable(motion.eye());
      const vyAfter = motion.entity.velocity?.y ?? 0;
      if (eyeOk && vyAfter >= -0.02) breathableTicks++;
      else breathableTicks = 0;
      const ox = motion.oxygenLevel();
      if (eyeOk && vyAfter >= -0.02 && (Number.isFinite(ox) ? ox >= 20 : breathableTicks >= 15)) {
        return { recovered: true, escapedDry: false };
      }
    }
    return { recovered: false, escapedDry: isStableWaterExit(motion.t, motion.entity, motion, { dryOnly: true }) };
  } finally {
    motion.ex.clear?.();
  }
}
