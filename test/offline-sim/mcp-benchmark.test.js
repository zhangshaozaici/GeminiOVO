import assert from 'node:assert/strict';
import test from 'node:test';
import { runOfflineBenchmark } from '../../scripts/offline-bench.mjs';

test('MCP benchmark finishes all nine objectives, including two zero-inline-JS survival pipelines', { timeout:240_000 }, async t=>{
  const stages=[];
  const result=await runOfflineBenchmark({onStage:s=>stages.push(s)});
  assert.deepEqual(stages,['travel','produce','gather','farm','respawn-wade','owner-chat','stderr-stress','cave-home-smelt','drop-recovery']);
  assert.equal(result.objectives_completed,result.objectives_total);
  assert.equal(result.objectives_total,9);
  assert.equal(result.v53_journeys.inline_jobs,0);
  assert.equal(result.v53_journeys.inline_steps,0);
  assert.equal(result.v53_journeys.pipeline_jobs,2);
  assert.equal(result.v53_journeys.start_y,-56);
  assert.equal(result.v53_journeys.smelted,3);
  assert.equal(result.v53_journeys.recovered,3);
  assert.ok(result.v53_journeys.recovery_epoch>=3);
  assert.ok(result.v53_journeys.actual_flushed_utf8_bytes>0);
  assert.deepEqual(result.v53_journeys.edges,{missing_home:'missing_home',chest:'cached_stale',drop_vanished:'drop_vanished',
    collected_by_other:'collected_by_other',budget:'break_budget_exhausted'});
  for (const key of ['est_total_tokens','actual_flushed_utf8_bytes','mcp_calls','playbook_jobs','gather_digs','gather_api_calls','stderr_emitted_bytes']) {
    assert.ok(Number.isFinite(result[key]) && result[key]>0,`${key}: ${result[key]}`);
  }
  assert.ok(result.gather_api_calls>=result.gather_digs);
  assert.ok(Number.isFinite(result.local_admission_p95_ms));
  assert.ok(Number.isFinite(result.lease_to_first_input_p95_ms));
  assert.deepEqual(result.playbook_failures,[]);
  assert.equal(result.false_drowning_cancellations,0);
  assert.equal(result.false_tier30_preemptions,0);
  assert.equal(result.owner_chat_raw_codes,0);
  t.diagnostic(JSON.stringify(result));
});
