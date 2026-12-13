import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptRunner } from '../../dist/runner/index.js';
import { validatePlaybookParams } from '../../dist/contracts/index.js';

function makeTempDir(t, prefix = 'gemini-ovo-w4-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('ctx.checkpoint() propagates through real ScriptRunner + ShadowRealm onto completed, failed, and aborted receipts', async (t) => {
  const dir = makeTempDir(t, 'gemini-ovo-ckpt-');
  writeFileSync(
    join(dir, 'survey.js'),
    [
      'export const META = { id: "survey", version: 1 };',
      'export async function run(params, ctx) {',
      '  ctx.checkpoint({ stage: "mining", done: 12 });',
      '  if (params.kind === "drops") throw new Error("boom_after_checkpoint");',
      '  if (params.kind === "entities") {',
      '    await ctx.mc.observe({ what: "state" });',
      '    return { ok: true };',
      '  }',
      '  return { ok: true, finished: true };',
      '}',
    ].join('\n'),
    'utf8',
  );

  const runner = new ScriptRunner({ wallMs: 5000, idleTimeoutMs: 3000, overrideDir: dir });
  t.after(() => runner.close());

  // 1. Completed playbook receipt carries lastCheckpoint
  const okRes = await runner.run({ playbook: 'survey', params: { kind: 'area' } }, () => ({}));
  assert.equal(okRes.state, 'ok', JSON.stringify(okRes.error));
  assert.deepEqual(okRes.lastCheckpoint, { stage: 'mining', done: 12 });

  // 2. Failed playbook receipt still preserves lastCheckpoint
  const errRes = await runner.run({ playbook: 'survey', params: { kind: 'drops' } }, () => ({}));
  assert.equal(errRes.state, 'error');
  assert.match(errRes.error?.message ?? '', /boom_after_checkpoint/);
  assert.deepEqual(errRes.lastCheckpoint, { stage: 'mining', done: 12 });

  // 3. Aborted playbook receipt (stopped mid-RPC) still preserves lastCheckpoint
  const rpcEntered = Promise.withResolvers();
  const handle = runner.start(
    { playbook: 'survey', params: { kind: 'entities' } },
    async (_id, _args, op) => {
      rpcEntered.resolve();
      await new Promise((resolve) => op.signal.addEventListener('abort', resolve, { once: true }));
      return { status: 'interrupted' };
    },
  );
  await rpcEntered.promise;
  const abortRes = await handle.stop();
  assert.equal(abortRes.state, 'stopped');
  assert.deepEqual(abortRes.lastCheckpoint, { stage: 'mining', done: 12 });
});

test('gather recoverDrops: true sweeps all nearby drops without stopping at wanted = 1, while explicit count caps collection', async (t) => {
  const validatedGeneral = validatePlaybookParams('gather', { recoverDrops: true });
  assert.equal(validatedGeneral.recoverDrops, true);
  assert.equal(validatedGeneral.count, undefined);
  assert.equal(validatedGeneral.net_gain, undefined);

  const runner = new ScriptRunner({ wallMs: 5000, idleTimeoutMs: 3000, overrideDir: null });
  t.after(() => runner.close());

  const makeDispatch = (initialDrops) => {
    let live = initialDrops.map((d) => ({ ...d }));
    const inv = {};
    const movedIds = [];
    const dispatch = (id, args) => {
      if (id === 'mc.observe') {
        return {
          epoch: 1,
          dimension: 'overworld',
          pos: { x: 10, y: 64, z: 10 },
          inventory: { ...inv },
        };
      }
      if (id === 'mc.find' && args.kind === 'drops') {
        return args.name ? live.filter((d) => d.item === args.name) : live.map((d) => ({ ...d }));
      }
      if (id === 'mc.move' && args.entityId != null) {
        movedIds.push(args.entityId);
        const idx = live.findIndex((d) => d.id === args.entityId);
        if (idx < 0) return { status: 'blocked', reason: 'target_missing', effects: 'confirmed' };
        const [picked] = live.splice(idx, 1);
        inv[picked.item] = (inv[picked.item] ?? 0) + picked.count;
        return {
          status: 'ok',
          reached: true,
          collected: true,
          obtained: picked.count,
          effects: 'confirmed',
          inventoryDelta: { item: picked.item, delta: picked.count },
        };
      }
      return { status: 'ok', effects: 'confirmed' };
    };
    return { dispatch, movedIds };
  };

  const nearbyDrops = [
    { id: 101, item: 'iron_pickaxe', count: 1, spawnSeq: 1, pos: { x: 11, y: 64, z: 10 } },
    { id: 102, item: 'diamond', count: 2, spawnSeq: 2, pos: { x: 12, y: 64, z: 10 } },
    { id: 103, item: 'cooked_beef', count: 4, spawnSeq: 3, pos: { x: 10, y: 64, z: 12 } },
  ];

  // 1. General sweep without item/count collects ALL 3 nearby drops
  const all = makeDispatch(nearbyDrops);
  const sweepRes = await runner.run(
    { playbook: 'gather', params: validatedGeneral },
    all.dispatch,
  );
  assert.equal(sweepRes.state, 'ok', JSON.stringify(sweepRes.error));
  assert.equal(sweepRes.returned.status, 'ok');
  assert.equal(sweepRes.returned.confirmed, 7);
  assert.equal(sweepRes.returned.remaining, 0);
  assert.deepEqual(sweepRes.returned.drops, { recovered: 3, vanished: 0, foreign: 0 });
  assert.deepEqual(sweepRes.returned.confirmedByItem, { iron_pickaxe: 1, diamond: 2, cooked_beef: 4 });
  assert.deepEqual(all.movedIds, [101, 102, 103]);

  // 2. Explicit count=1 cap still stops after collecting 1 item
  const capped = makeDispatch([
    { id: 201, item: 'diamond', count: 1, spawnSeq: 1, pos: { x: 11, y: 64, z: 10 } },
    { id: 202, item: 'diamond', count: 1, spawnSeq: 2, pos: { x: 12, y: 64, z: 10 } },
  ]);
  const capRes = await runner.run(
    { playbook: 'gather', params: validatePlaybookParams('gather', { recoverDrops: true, item: 'diamond', count: 1 }) },
    capped.dispatch,
  );
  assert.equal(capRes.state, 'ok', JSON.stringify(capRes.error));
  assert.equal(capRes.returned.status, 'ok');
  assert.equal(capRes.returned.confirmed, 1);
  assert.equal(capRes.returned.remaining, 0);
  assert.deepEqual(capRes.returned.drops, { recovered: 1, vanished: 0, foreign: 0 });
  assert.deepEqual(capped.movedIds, [201]);
});
