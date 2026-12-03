import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Vec3 } from 'vec3';

import { computeVitalExitTimeoutMs, shouldBypassVitalBackoff } from '../../dist/body/autonomy/vital-policy.js';
import { evaluateCombatSovereignty } from '../../dist/body/autonomy/combat-arbitration.js';
import { shouldAllowReflexEat, isForegroundEatProtected } from '../../dist/body/autonomy/maintenance-policy.js';
import { AutonomyStack, AUTONOMY_TIERS } from '../../dist/body/autonomy-stack.js';
import { TerrainView } from '../../dist/body/navigation/terrain.js';
import { planBreathEscape } from '../../dist/body/reflex/breath-plan.js';

test('V7-D1 | vital-policy computes clamped dynamic drowning timeout and never mutes sole exit in critical oxygen', () => {
  assert.equal(computeVitalExitTimeoutMs(1000), 4000);
  assert.equal(computeVitalExitTimeoutMs(4000), 6400);
  assert.equal(computeVitalExitTimeoutMs(8000), 9000);

  assert.equal(shouldBypassVitalBackoff({ hazard: 'drowning', critical: true, remainingCount: 0, totalCount: 1 }), true);
  assert.equal(shouldBypassVitalBackoff({ hazard: 'drowning', oxygen: 3, remainingCount: 0, totalCount: 2 }), true);
  assert.equal(shouldBypassVitalBackoff({ hazard: 'drowning', critical: false, oxygen: 10, remainingCount: 0, totalCount: 1 }), false);
});

test('V7-D2 | maintenance-policy enforces !inWater hard gate on urgentEat and protects foreground tier 50 eating', () => {
  // Underwater low HP/food must NEVER allow reflex eat
  const wetEat = shouldAllowReflexEat({
    inWater: true,
    food: 4,
    health: 8,
    underThreat: false,
    takingUrgentDamage: true,
    foregroundActive: true,
    urgentMaintenanceReady: true,
    idleCheckpoint: false,
    inCombat: false,
  });
  assert.equal(wetEat.canEat, false);
  assert.equal(wetEat.urgentEat, false);

  // Dry low HP/food allows urgent eat
  const dryEat = shouldAllowReflexEat({
    inWater: false,
    food: 4,
    health: 8,
    underThreat: false,
    takingUrgentDamage: true,
    foregroundActive: true,
    urgentMaintenanceReady: true,
    idleCheckpoint: false,
    inCombat: false,
  });
  assert.equal(dryEat.canEat, true);
  assert.equal(dryEat.urgentEat, true);

  // Foreground tier 50 eating is protected from tier 40 maintenance preemption
  assert.equal(
    isForegroundEatProtected({
      ownerTier: AUTONOMY_TIERS.COGNITIVE_TASK,
      candidateTier: AUTONOMY_TIERS.BODY_MAINTENANCE,
      foregroundEating: true,
    }),
    true
  );

  // AutonomyStack enforces eat_window_protected for foreground eating
  const stack = new AutonomyStack({ epoch: 1 });
  stack.ensureSlotRules();
  const obs = Object.assign(
    new Map([
      [AUTONOMY_TIERS.BODY_MAINTENANCE, { id: 'mc.use', ruleId: 'reflex_eat', urgent: true, args: { via: 'held', gesture: 'hold', held: 'bread' } }],
    ]),
    { foregroundEating: true, food: 4, health: 8 }
  );
  const res = stack.evaluate({
    obs,
    epoch: 1,
    stopGeneration: 0,
    sampleAt: 1000,
    activeSlotTier: AUTONOMY_TIERS.COGNITIVE_TASK,
    foregroundActive: true,
  });
  assert.equal(res.accepted, false);
  assert.equal(res.reason, 'eat_window_protected');

  const resFgOnly = stack.evaluate({
    obs,
    epoch: 1,
    stopGeneration: 0,
    sampleAt: 1000,
    foregroundActive: true,
  });
  assert.equal(resFgOnly.accepted, false);
  assert.equal(resFgOnly.reason, 'eat_window_protected');
});

test('V7-D3 | combat-arbitration preserves tier 30 sovereignty during active encounter/prep and keeps shield on tier 20 retreat', () => {
  // Active CombatEncounter with viable escape step is controlled -> tier 20 must not preempt
  assert.equal(
    evaluateCombatSovereignty({
      ownedDecision: true,
      combatPrepActive: false,
      decision: { emergency: { kind: 'melee', escape: { pos: { x: 1, y: 64, z: 0 } } }, controlled: true },
    }).allowTier20Preempt,
    false
  );
  // Active executePrepSteps sword swap also blocks non-lethal tier 20 preemption
  assert.equal(
    evaluateCombatSovereignty({
      ownedDecision: false,
      combatPrepActive: true,
      decision: { emergency: null, disposition: 'retreat' },
    }).allowTier20Preempt,
    false
  );

  // move-executor keeps shield raised during tier 20 evasive retreat
  const moveExecSrc = fs.readFileSync(path.resolve('src/body/v5/move-executor.ts'), 'utf8');
  assert.ok(moveExecSrc.includes('awayFrom') && moveExecSrc.includes('keepShield'), 'move-executor must keep shield raised on evasive retreat');
});

test('V7-D4 | breath-plan prioritizes safe 1-block ceiling air pocket over distant >3.5s dry shore when air is low', () => {
  // Long 12-block flooded horizontal tunnel (y=64..65 water, y=66 stone ceiling with air at y=67), dry shore at x=12 (~5.4s swim)
  const t = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      if (y <= 63) return 'stone';
      if (z < 0 || z > 0) return 'stone';
      if (x < 0) return 'stone';
      if (x >= 12) return 'air';
      if (y === 64 || y === 65) return 'water';
      if (y === 66) return 'dirt'; // 1-block fast ceiling breach right above head!
      return 'air';
    },
  }).cached();
  const plan = planBreathEscape(
    t,
    { feet: new Vec3(0.5, 64, 0.5), eye: new Vec3(0.5, 65.62, 0.5), eyeHeight: 1.62, onGround: true, oxygenLevel: 6, airSupply: 90 },
    { start: { x: 0, y: 64, z: 0 }, safeOnly: false }
  );
  assert.ok(plan.best, 'expected a breath escape candidate');
  assert.equal(plan.best.requiresDig, true, `expected 1-block air-pocket breach to outrank >3.5s distant swim, got ${plan.best.category} (${plan.best.ms}ms)`);
});

test('V7-D5 | reflex-orchestrator separates REVOKE_REASONS.PREEMPTED from threw:true faults', () => {
  const orchSrc = fs.readFileSync(path.resolve('src/daemon/reflex-orchestrator.ts'), 'utf8');
  assert.ok(
    orchSrc.includes("outcome:'preempted'") && orchSrc.includes('wasPreempted'),
    'reflex-orchestrator must separate wasPreempted from threw:true'
  );
});
