import test from 'node:test';
import assert from 'node:assert/strict';
import { EventLog, isAttentionEvent, MemoryStore, ProjectManager } from '../../dist/daemon/index.js';
import { StopLatch } from '../../dist/body/autonomy-stack.js';

test('ProjectManager enforces <=4 milestones, edge-triggers decision_needed once per rev, and respects StopLatch', () => {
  const events = new EventLog();
  const stopLatch = new StopLatch();
  const memoryStore = new MemoryStore({ dir: null });
  let now = 10_000;
  const pm = new ProjectManager({
    memoryStore,
    events,
    getStopLatch: () => stopLatch,
    getWorldKey: () => 'local',
    clock: () => now,
  });

  assert.throws(
    () => pm.setProject({ intent: 'too many', milestones: [{ title: '1' }, { title: '2' }, { title: '3' }, { title: '4' }, { title: '5' }] }),
    /at most 4/i
  );

  const proj = pm.setProject({
    intent: '准备铁套下矿',
    reason: '当前只有石镐',
    milestones: [
      { id: 'iron', title: '收集16粗铁', kind: 'inventory', item: 'raw_iron', target: 16 },
      { id: 'coal', title: '收集16煤炭', kind: 'inventory', item: 'coal', target: 16 },
    ],
  });
  assert.equal(proj.rev, 1);
  assert.equal(proj.milestones[0].status, 'active');

  // Edge-triggered: first emission succeeds, second for same rev is suppressed
  const ev1 = pm.emitDecisionNeeded({ trigger: 'manual' });
  assert.ok(ev1 && ev1.type === 'decision_needed');
  assert.equal(isAttentionEvent(ev1), true);
  assert.equal(pm.emitDecisionNeeded({ trigger: 'manual' }), null);

  // Job completion advances rev, updates inventory progress, and emits decision_needed
  const ev2 = pm.onJobCompleted({
    result: { state: 'ok', returned: { confirmed: { raw_iron: 16 } } },
    snapshot: { inventory: [{ name: 'raw_iron', count: 16 }] },
  });
  assert.ok(ev2 && ev2.type === 'decision_needed');
  assert.equal(ev2.milestones[0].status, 'done');
  assert.equal(ev2.milestones[1].status, 'active');

  // StopLatch suppresses automatic decision_needed emissions
  stopLatch.stop(now, { origin: 'owner_chat' });
  const ev3 = pm.onJobCompleted({
    result: { state: 'ok' },
    snapshot: { inventory: [{ name: 'raw_iron', count: 16 }, { name: 'coal', count: 16 }] },
  });
  assert.equal(ev3, null);
});

test('ProjectManager evaluates dawn, inventory_delta, player_near, player_chat, and timer waits edge-triggered', () => {
  const events = new EventLog();
  const stopLatch = new StopLatch();
  const memoryStore = new MemoryStore({ dir: null });
  let now = 50_000;
  const pm = new ProjectManager({
    memoryStore,
    events,
    getStopLatch: () => stopLatch,
    getWorldKey: () => 'local',
    clock: () => now,
  });

  // 1. Dawn wait
  pm.setWait({ wait: { kind: 'dawn' } });
  assert.equal(pm.evaluateWait({ snapshot: { time: { timeOfDay: 18000, isDay: false } } }), null);
  const wDawn = pm.evaluateWait({ snapshot: { time: { timeOfDay: 500, isDay: true } } });
  assert.equal(wDawn?.type, 'wait_triggered');
  assert.equal(wDawn?.kind, 'dawn');
  assert.equal(isAttentionEvent(wDawn), true);
  assert.equal(pm.evaluateWait({ snapshot: { time: { timeOfDay: 600, isDay: true } } }), null);

  // 2. Inventory delta wait
  pm.setWait({ wait: { kind: 'inventory_delta', item: 'iron_ingot', minDelta: 4 }, snapshot: { inventory: [{ name: 'iron_ingot', count: 2 }] } });
  assert.equal(pm.evaluateWait({ snapshot: { inventory: [{ name: 'iron_ingot', count: 5 }] } }), null);
  const wInv = pm.evaluateWait({ snapshot: { inventory: [{ name: 'iron_ingot', count: 6 }] } });
  assert.equal(wInv?.kind, 'inventory_delta');
  assert.equal(wInv?.detail?.delta, 4);

  // 3. Player near wait
  pm.setWait({ wait: { kind: 'player_near', player: 'ZSHqwert', radius: 10 } });
  assert.equal(pm.evaluateWait({ snapshot: { pos: { x: 0, y: 64, z: 0 }, nearby: [{ type: 'player', username: 'ZSHqwert', distance: 25 }] } }), null);
  const wNear = pm.evaluateWait({ snapshot: { pos: { x: 0, y: 64, z: 0 }, nearby: [{ type: 'player', username: 'ZSHqwert', distance: 6 }] } });
  assert.equal(wNear?.kind, 'player_near');

  // 4. Player chat wait
  pm.setWait({ wait: { kind: 'player_chat', player: 'ZSHqwert', textMatch: '出发' } });
  assert.equal(pm.evaluateWait({ chatEvent: { name: 'Other', text: '出发' } }), null);
  const wChat = pm.evaluateWait({ chatEvent: { name: 'ZSHqwert', text: '好了出发吧' } });
  assert.equal(wChat?.kind, 'player_chat');

  // 5. Timer wait + StopLatch suppression
  pm.setWait({ wait: { kind: 'timer', durationMs: 5000 } });
  now += 4000;
  assert.equal(pm.evaluateWait({ now }), null);
  now += 2000;
  stopLatch.stop(now, { origin: 'tool_stop' });
  assert.equal(pm.evaluateWait({ now }), null, 'halted StopLatch suppresses wait_triggered');
  stopLatch.resumeAutonomy();
  const wTimer = pm.evaluateWait({ now });
  assert.equal(wTimer?.kind, 'timer');
});
