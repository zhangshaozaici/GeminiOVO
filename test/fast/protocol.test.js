import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyReceipt } from '../../dist/contracts/protocol.js';
import { ScriptRunner } from '../../dist/runner/index.js';

const dryFence = { reason: 'write_fence', dispatch: 'notSent', effects: 'confirmed' };

test('a dry write fence can be retried; in-flight or pending writes cannot', () => {
  assert.deepEqual(classifyReceipt(dryFence), {
    outcome: 'not_sent', isUnknown: false, isPartial: false, isNotSent: true,
    isRejected: false, isReflexPause: false, canContinue: true,
  });
  for (const evidence of [
    { effects: 'unknown' }, { dispatch: 'inDoubt' }, { dispatch: 'sent' },
    { hasPendingMutation: true }, { fenced: true }, { fencedCells: [{ x: 0, y: 64, z: 0 }] },
  ]) {
    assert.equal(classifyReceipt({ ...dryFence, ...evidence }).outcome, 'unknown');
  }
});

test('the ShadowRealm preloads the same dry and in-flight fence classifications', async t => {
  const runner = new ScriptRunner({ overrideDir: null });
  t.after(() => runner.close());
  const receipts = [dryFence, { ...dryFence, dispatch: 'sent' }];
  const result = await runner.run({
    includePlaybooks: true,
    code: `return ${JSON.stringify(receipts)}.map(lib.helpers.classifyReceipt);`,
  });
  assert.equal(result.state, 'ok', JSON.stringify(result.error));
  assert.deepEqual(result.returned, receipts.map(classifyReceipt));
});
