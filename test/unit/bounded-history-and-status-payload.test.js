import test from 'node:test';
import assert from 'node:assert/strict';
import { DaemonCore, EventLog } from '../../dist/daemon/index.js';
import { BlockWritePolicy, OwnerRegistry } from '../../dist/policy/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';

const WORLD = 'd1-d3-world';
const DIM = 'overworld';
const pt = (x) => ({ x, y: 64, z: -2 });
const bytesOf = (obj) => Buffer.byteLength(JSON.stringify(obj), 'utf8');

function makeOk(returned) {
  return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', effects: 'confirmed', ...returned } };
}

async function createRig(t, { simulated } = {}) {
  let now = 100_000;
  const clock = () => now;
  const tick = (ms) => { now += ms; };
  const body = new FakeBodyAdapter({
    position: pt(3),
    blockPolicy: new BlockWritePolicy(),
    inventory: { dirt: 3 },
  });
  const calls = [];
  const runner = simulated
    ? {
        start(opts) {
          calls.push(opts);
          return { done: Promise.resolve(simulated(opts)), stop() {}, softYield() {} };
        },
      }
    : undefined;
  const core = new DaemonCore({
    body, clock, eventLog: new EventLog({ clock }), ambientChat: false,
    ...(runner ? { runner } : {}),
    owners: new OwnerRegistry({ owners: ['Alice'], authMode: 'offline' }),
    profileMeta: new Map([['local', { worldKey: WORLD }]]),
    memoryDir: null, tracePath: null, metricsPath: null,
  });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });
  return { core, body, calls, tick };
}

function recordBatch(core, x, { done = false, unknown = false, item = 'iron_ingot', count = 3 } = {}) {
  const stationPos = pt(x);
  const invocation = {
    id: done ? 'collect' : 'load',
    playbook: 'produce',
    params: { method: 'smelt', item, stationPos, count, ...(done ? { collectOnly: true } : { wait: false }) },
  };
  const receipt = unknown
    ? {
        state: 'ok',
        effects: 'unknown',
        returned: {
          playbook: 'produce', status: 'escalate', effects: 'unknown', reason: 'no_server_update',
          phase: 'reconcile_required', item, methodUsed: 'smelt', stationPos, dimension: DIM,
        },
      }
    : makeOk({
        playbook: 'produce', item, methodUsed: 'smelt', stationPos, dimension: DIM,
        objective_complete: done,
        ...(done
          ? { phase: 'smelt_collected', confirmed: count, confirmedByItem: { [item]: count }, remaining: 0, shortfall: 0 }
          : {
              reason: 'smelt_loaded', phase: 'smelt_loaded', loaded: true, inputItem: 'raw_iron', furnaceType: 'furnace',
              targetCount: count, confirmed: 0, remaining: count, loadedInput: count, fuelUnits: 8, cookTicks: 200, expectedReadyMs: 30_000,
            }),
      });
  return core.smeltWatch.recordFromReceipt({ worldKey: WORLD, invocation, receipt });
}

test('R13 & D1-D3: status() and project_status stay O(1) bounded across 0/1/10/100/1000 completed batches at same & distinct locations', async (t) => {
  for (const distinct of [false, true]) {
    const rig = await createRig(t);
    const sizes = {};
    for (let n = 0; n <= 1000; n++) {
      if (n > 0) {
        const x = distinct ? n : 4;
        recordBatch(rig.core, x, { done: false });
        recordBatch(rig.core, x, { done: true });
      }
      if (![0, 1, 10, 100, 1000].includes(n)) continue;
      const st = await rig.core.call('status', {});
      const pr = await rig.core.call('memory', { action: 'project_status' });
      sizes[n] = {
        statusBytes: bytesOf(st),
        projectBytes: bytesOf(pr),
        watches: st.smelt_watches?.length ?? 0,
        omitted: st.smelt_watches_omitted ?? 0,
        projectWatches: pr.smeltWatches?.length ?? 0,
        projectOmitted: pr.smeltWatchesOmitted ?? 0,
      };
    }

    assert.equal(sizes[0].watches, 0);
    assert.equal(sizes[0].omitted, 0);
    assert.equal(sizes[1].watches, 1);
    assert.equal(sizes[1].omitted, 0);
    assert.equal(sizes[10].watches, 3);
    assert.equal(sizes[10].omitted, 7);
    assert.equal(sizes[100].watches, 3);
    assert.equal(sizes[100].omitted, 97);
    assert.equal(sizes[1000].watches, 3);
    assert.equal(sizes[1000].omitted, 997);
    assert.equal(sizes[1000].projectWatches, 3);
    assert.equal(sizes[1000].projectOmitted, 997);
    assert.ok(sizes[1000].statusBytes < 4096, `distinct=${distinct}: statusBytes=${sizes[1000].statusBytes} must be bounded`);
    assert.ok(sizes[1000].projectBytes < 4096, `distinct=${distinct}: projectBytes=${sizes[1000].projectBytes} must be bounded`);
    assert.ok(
      Math.abs(sizes[1000].statusBytes - sizes[10].statusBytes) < 128,
      `distinct=${distinct}: status size must not grow linearly from n=10 (${sizes[10].statusBytes}) to n=1000 (${sizes[1000].statusBytes})`,
    );
    assert.ok(rig.core.smeltWatch.listWatches(WORLD).length <= 24);
  }
});

test('D1 safety: terminal history eviction never drops active watches, RECONCILE_REQUIRED watches, or unresolved transfers under combined pressure', async (t) => {
  const rig = await createRig(t, {
    simulated: (opts) => {
      if (opts.playbook === 'transfer') {
        return {
          state: 'ok',
          effects: 'unknown',
          returned: {
            status: 'escalate', effects: 'unknown', playbook: 'transfer',
            reason: 'no_server_update', item: 'dirt', containerPos: pt(5),
          },
        };
      }
      return makeOk({ ok: true });
    },
  });

  const transferArgs = { request_id: 'd1-unk-transfer', playbook: 'transfer', params: { mode: 'stash', chestPos: pt(5), item: 'dirt', count: 1 } };
  const unkTransfer = await rig.core.call('run_script', structuredClone(transferArgs));
  assert.equal(unkTransfer.effects, 'unknown');
  const unkSmelt = recordBatch(rig.core, 9, { unknown: true, item: 'gold_ingot' });
  const activeSmelt = recordBatch(rig.core, 4, { done: false, item: 'iron_ingot' });

  for (let i = 20; i < 120; i++) {
    recordBatch(rig.core, i, { done: false });
    recordBatch(rig.core, i, { done: true });
  }
  for (let j = 1; j <= 250; j++) {
    await rig.core.call('run_script', { request_id: `d1-read-${j}`, code: 'return true;' });
  }

  const st = await rig.core.call('status', {});
  assert.ok(st.smelt_watches.some((w) => w.watchId === activeSmelt.watchId && w.phase === 'smelt_loaded'));
  assert.ok(st.smelt_watches.some((w) => w.watchId === unkSmelt.watchId && w.phase === 'reconcile_required'));
  assert.equal(st.pending_reconciliations?.length, 2, 'must retain both unresolved transfer and reconcile_required smelt');
  assert.equal((await rig.core.call('status', { job_id: unkTransfer.job_id })).effects, 'unknown');
  const recovered = await rig.core.call('run_script', structuredClone(transferArgs));
  assert.equal(recovered.job_id, unkTransfer.job_id);
  assert.equal(rig.calls.filter((c) => c.playbook === 'transfer').length, 1);
  assert.equal(rig.core.smeltWatch.getWatch(unkSmelt.watchId)?.phase, 'reconcile_required');
});
