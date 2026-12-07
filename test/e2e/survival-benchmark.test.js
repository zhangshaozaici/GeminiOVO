import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ERROR_CODES, LIMITS } from '../../dist/contracts/index.js';
import {
  CaveTripWorld,
  OWNER,
  ProtocolWorld,
  ciScale,
  data,
  openMcpFixture,
  point as p,
  stderrStress,
  until,
  withFailureTimeline,
} from '../integration/fixtures/protocol-763-server.js';
import {
  drownAndRespawn,
  replayClock,
  replayPosition,
  replayWading,
  shallowPool,
} from '../integration/fixtures/replay-scenarios.js';

const wheatAgeZero = data.blocksByName.wheat.minStateId;
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const asJson = JSON.stringify;
const p95 = (samples) => (samples.length ? Math.round(samples.slice().sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1] * 100) / 100 : null);
const BENCHMARK_OBJECTIVES = 9;
const rawCode = new RegExp(`\\b(?:${Object.values(ERROR_CODES).join('|')})\\b`);

function farmingWorld() {
  const world = new ProtocolWorld({ columns: [-1, 7, -1, 2], inventory: { oak_planks: 6, cobblestone: 16, crafting_table: 1 } });
  const owner = world.player(OWNER, p(84.9, 64, 0.5));
  for (let i = 0; i < 16; i++) world.player(`Decoy${i + 1}`, p(3 + i * 4.75, 64, -5.5));
  let blades = 0;
  for (let row = 0; row < 3; row++) for (let i = 0; i < 9; i++) {
    const col = row % 2 === 0 ? i : 8 - i;
    const x = 88 + 3 * col, z = 6 + 3 * row;
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
      if (dx === 1 && dz === 1) continue;
      blades++;
      world.setBlock(p(x + dx, 64, z + dz), 'grass');
    }
    world.loot.set(`${x},64,${z}`, 'wheat_seeds');
  }
  assert.equal(blades, 216);
  assert.equal(world.loot.size, 27);
  const crops = [];
  for (let x = 86; x < 90; x++) for (let z = -4; z < -1; z++) crops.push(p(x, 64, z));
  const immature = p(90, 64, -4);
  for (const crop of [...crops, immature]) world.setBlock(p(crop.x, 63, crop.z), 'farmland');
  world.setWheat(immature, 3);
  const pool = shallowPool(world, 92, 18);
  return { world, owner, crops, immature, pool };
}

async function ownerChat(fixture, owner) {
  const { world, core } = fixture.stack;
  const lines = () => world.trace.filter((e) => e.name === 'chat_message');
  let raw = 0, redundant = 0, deferrals = 0;
  const latency = [];
  const cases = [
    ['你在哪？', () => { const q = fixture.stack.driver.snapshot().pos; return `我在水边，坐标 ${[q.x, q.y, q.z].map(Math.round).join('、')}。`; }],
    ['你在干啥？', () => '我刚从浅水里出来。'],
    ['包里有小麦种子吗？', () => (world.count('wheat_seeds') ? `包里还有 ${world.count('wheat_seeds')} 颗。` : '包里没有种子了。')],
    ['快点挖啊', () => '听到了。'],
    ['别做了停下', () => '好，停下了。'],
  ];
  for (let i = 0; i < cases.length; i++) {
    const [text, answer] = cases[i], prior = lines().length, from = core.events.seq;
    const start = performance.now();
    world.chat(owner, text);
    await until(() => core.events.rows.some(({ event }) => event.type === 'query' && event.seq > from && event.text === text), `in-game owner query #${i + 1}`);
    const query = core.events.rows.find(({ event }) => event.type === 'query' && event.seq > from && event.text === text).event;
    assert.equal(query.local_answered, false);
    assert.equal(lines().length, prior, `zero local template reply before brain say #${i + 1}`);
    if (i < 4) {
      const probe = await fixture.run('return {ready:true};', 'chat-admission');
      if (probe.state === 'deferred') deferrals++;
    } else {
      assert.equal(core.stopLatch.halted, true);
    }
    await fixture.events();
    const beforeReply = lines().length;
    await fixture.say(answer(), query.seq);
    await until(() => lines().length > beforeReply, `host reply #${i + 1}`);
    latency.push(lines()[beforeReply].at - start);
    const sent = lines().slice(prior);
    raw += sent.filter((packet) => rawCode.test(packet.message)).length;
    redundant += sent.length - new Set(sent.map((e) => e.message)).size;
    if (i < cases.length - 1) await sleep(LIMITS.SAY_MIN_INTERVAL_MS + 20);
  }
  return { owner_chat_raw_codes: raw, owner_chat_redundant_say: redundant, owner_chat_deferrals: deferrals, owner_chat_tier1_p95_ms: p95(latency) };
}

async function runSurvivalJourneys(t, onStage = () => {}) {
  const world = new CaveTripWorld();
  const f = await openMcpFixture(world);
  const { core } = f.stack;
  const pipeline = (steps, label) => f.run({ pipeline: { op: 'start', silent: true, steps } }, label);
  const run = (playbook, params, label) => f.run({ playbook, params }, label);
  const reasonOf = (job) => job.returned?.escalation?.reason ?? job.returned?.reason;
  try {
    return await withFailureTimeline(t, f.stack, async () => {
      assert.equal((await f.call('connect', { profile: 'local' })).state, 'ready');
      const { driver } = f.stack;
      assert.equal(world.pose.y, -56);
      const noHome = await run('travel', { intent: 'retreat_home' }, 'no-home');
      assert.equal(reasonOf(noHome), 'missing_home', asJson(noHome));

      const travelBudget = { route: 'wilderness', maxBreak: 0, maxPlace: 0, timeoutMs: ciScale(30_000) };
      const home = p(16.5, -48, 0.5);
      const first = await pipeline([
        { id: 'climb', playbook: 'travel', params: { intent: 'surface', surface: { minY: -48 }, ...travelBudget } },
        { id: 'home', playbook: 'travel', params: { intent: 'overland', overland: { ...home, range: 1.5 }, ...travelBudget } },
        { id: 'smelt', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, pollMs: 200, maxPolls: 25, autoPlaceFurnace: false }, expect: { item: 'iron_ingot', min: 3 } },
      ], 'cave-to-furnace');
      assert.equal(first.plan_state, 'completed', asJson({ first, pose: world.pose }));
      assert.ok(distance(world.pose, home) <= 1.5);
      assert.equal(world.smelted, 3);
      assert.deepEqual(world.counts(), { iron_ingot: 3 });
      assert.equal(world.trace.filter((e) => e.name === 'block_dig').length, 0);
      assert.equal(world.trace.filter((e) => e.name === 'block_place').length, 1);
      onStage('cave-home-smelt');

      const chest = p(14, -48, -2);
      world.setBlock(chest, 'chest');
      await until(() => driver.rawBlock(chest)?.name === 'chest', 'chest block arrived');
      const peek = await run('survey', { target: 'chest', inspect: true }, 'inspect-chest');
      assert.equal(peek.returned?.candidates?.[0]?.contents, 'inspected_empty', asJson(peek));
      world.send('unload_chunk', { chunkX: 0, chunkZ: -1 });
      await until(() => driver.knownContainers(16).some((c) => c.stale), 'unloaded chest memory marked stale');
      world.sendColumns();
      await until(() => driver.rawBlock(chest)?.name === 'chest', 'chest chunk reloaded');
      const remembered = await run('survey', { target: '#containers', inspect: false }, 'cached-chest');
      assert.equal(remembered.returned?.candidates?.[0]?.contents, 'cached_stale', asJson(remembered));

      const epoch = core.epoch, deathPose = { ...world.pose }, lost = world.count('iron_ingot');
      world.respawnAt = p(8.5, -48, -1.5);
      world.setHealth(0);
      await until(() => world.life === 1 && core.epoch > epoch && core.state === 'ready', 'new epoch after cave-trip death', 7000);
      await f.events();
      assert.equal(world.count('iron_ingot'), 0);
      const hint = driver.snapshot().lastDeathHint;
      assert.ok(hint?.pos && distance(hint.pos, deathPose) < 0.1);
      const deathPos = hint.pos;
      const found = world.drop(p(17.5, -48, 0.5), 'iron_ingot', lost);
      await until(() => f.stack.driver.droppedItems(18).some((d) => d.id === found.id), 'new-epoch drop visible');
      const second = await pipeline([
        { id: 'approach', playbook: 'travel', params: { to: deathPos, route: 'safe', range: 4 } },
        { id: 'look', playbook: 'survey', params: { kind: 'drops', deathPos } },
        { id: 'pickup', playbook: 'gather', params: { recoverDrops: true, item: 'iron_ingot', count: lost }, expect: { item: 'iron_ingot', min: lost } },
      ], 'recover-after-respawn');
      assert.equal(second.plan_state, 'completed', asJson({ second, pose: world.pose }));
      assert.equal(world.count('iron_ingot'), lost);
      assert.ok(world.trace.some((e) => e.name === 'collect' && e.life === 1 && e.collectedEntityId === found.id && e.collectorEntityId === world.selfId));
      const { confirmed_outputs } = await f.call('status', { plan_id: second.plan_id });
      assert.deepEqual(confirmed_outputs.pickup.confirmed, { iron_ingot: lost });
      onStage('drop-recovery');

      const recoveryArgs = { recoverDrops: true, anchor: deathPos, item: 'diamond', count: 1, silent: true };
      const bystander = world.player('Bystander', p(15.5, -48, 0.5));
      const losses = {};
      for (const [reason, at, other] of [['drop_vanished', p(21.5, -48, 0.5), null], ['collected_by_other', bystander.at, bystander]]) {
        const drop = world.drop(at, 'diamond');
        world.pickupFaults.set(drop.id, other);
        await until(() => driver.droppedItems(16).some((d) => d.id === drop.id), `tracked ${reason} target`);
        const failed = await run('gather', recoveryArgs, reason);
        assert.equal(reasonOf(failed), reason, asJson(failed));
        assert.equal(world.count('diamond'), 0);
        losses[reason] = reasonOf(failed);
      }

      const blade = (x, z) => p(x, -48, z);
      for (const at of [blade(17, 1), blade(18, 1)]) {
        world.setBlock(at, 'grass');
        world.loot.set(`${at.x},${at.y},${at.z}`, 'wheat_seeds');
      }
      await until(() => driver.rawBlock(blade(17, 1))?.name === 'grass', 'budget targets loaded');
      const short = await run('gather', { item: 'wheat_seeds', block: 'grass', count: 2, maxBreakBudget: 1, radius: 8, route: 'safe' }, 'break-budget');
      assert.equal(reasonOf(short), 'break_budget_exhausted', asJson(short));
      assert.ok(world.count('wheat_seeds') <= 1);
      assert.equal([blade(17, 1), blade(18, 1)].filter((at) => world.block(at) === 'grass').length, 1);

      const metrics = core.metricsSnapshot(), sources = metrics.tokens_and_payload.script_source;
      assert.equal(sources.inline_jobs, 0);
      assert.equal(sources.pipeline_jobs, 2);
      const inlineSteps = metrics.smoothness.foreground.inline.steps;
      assert.equal(inlineSteps, 0);
      return {
        inline_jobs: sources.inline_jobs, inline_steps: inlineSteps, pipeline_jobs: sources.pipeline_jobs,
        smelted: world.smelted, recovered: lost, start_y: -56, recovery_epoch: core.epoch,
        actual_flushed_utf8_bytes: f.flushedBytes(),
        playbook_narrations: metrics.smoothness.companion_chat.playbook_narrations,
        chat_messages: world.trace.filter((e) => e.name === 'chat_message').length,
        reflex_failed: metrics.smoothness.reflex.failed,
        stuck: metrics.v5_breakdown.block_reasons.stuck ?? 0,
        move_timeout: metrics.v5_breakdown.navigation_issues.move_timeout ?? 0,
        out_of_reach: metrics.v5_breakdown.block_reasons.out_of_reach ?? 0,
        edges: { missing_home: reasonOf(noHome), chest: remembered.returned.candidates[0].contents, ...losses, budget: reasonOf(short) },
      };
    });
  } finally {
    await f.close();
  }
}

export async function runSurvivalBenchmark({ t = null, onStage = () => {} } = {}) {
  const { world, owner, crops, immature, pool } = farmingWorld();
  const f = await openMcpFixture(world, { ownerAck: true });
  const { core } = f.stack;
  const playbook_failures = [];
  let objectives_completed = 0;
  let clock;
  const cap = (id) => core.metricsSnapshot().smoothness.capabilities[id]?.calls ?? 0;
  const completed = (label) => { objectives_completed++; onStage(label); };
  const named = async (playbook, params, meetsGoal, goal = playbook) => {
    const first = await f.run({ playbook, params }, goal);
    if (first.returned_preview && !first.returned) {
      const rescued = await f.call('status', { job_id: first.job_id });
      Object.assign(first, rescued);
    }
    const achieved = meetsGoal();
    if (!achieved || first.state !== 'ok' || first.returned?.status !== 'ok') {
      const reason = first.returned?.escalation?.reason ?? first.returned?.reason ?? first.error?.code ??
        (first.returned?.status === 'ok' ? 'objective_not_met' : first.returned?.status ?? first.state);
      playbook_failures.push({ objective: goal, playbook, reason });
    }
    assert.equal(playbook_failures.length, 0, `${goal} must finish via ${playbook}: ${asJson({ failure: playbook_failures.at(-1), receipt: first, pose: world.pose, inventory: world.counts() })}`);
    return first.api_calls ?? 0;
  };
  try {
    return await withFailureTimeline(t, f.stack, async () => {
      assert.equal((await f.call('connect', { profile: 'local' })).state, 'ready');
      await until(() => Object.values(f.stack.driver.bot.entities).filter((e) => e.type === 'player').length >= 18, 'owner plus 16 tracking decoys');
      assert.ok(Math.abs(distance(world.pose, owner.at) - 84.4) < 0.01);
      await named('travel', { player: OWNER }, () => distance(world.pose, owner.at) <= 2.5);
      completed('travel');

      assert.deepEqual(world.counts(), { oak_planks: 6, cobblestone: 16, crafting_table: 1 });
      await named('produce', { item: 'stone_hoe', count: 2 }, () => world.count('stone_hoe') === 2);
      completed('produce');

      const beforeDigs = cap('mc.dig'), startSeeds = world.count('wheat_seeds');
      const gather_api_calls = await named('gather', { item: 'wheat_seeds', blocks: ['grass'], net_gain: 27, radius: 40, maxBreakBudget: 216, route: 'safe' },
        () => world.count('wheat_seeds') - startSeeds === 27);
      const gather_digs = cap('mc.dig') - beforeDigs;
      completed('gather');

      const start = await f.run(`return await mc.move({to:{x:87.5,y:64,z:-.5},range:1,route:'safe',timeoutMs:${ciScale(25000)}});`, 'farm-approach');
      assert.equal(start.returned?.reached, true, asJson(start));
      const immatureState = world.stateAt(immature);
      await named('tend', { target: 'wheat', action: 'replant', limit: 12, radius: 10 }, () => crops.every((at) => world.stateAt(at) === wheatAgeZero), 'plant');
      for (const at of crops) world.setWheat(at, 7);
      await until(() => f.stack.driver.rawBlock(crops.at(-1))?.metadata === 7, 'harvest inputs tracked');
      const harvestDigs = world.trace.length;
      await named('tend', { target: 'wheat', action: 'harvest', limit: 12, radius: 10 }, () => crops.every((at) => world.stateAt(at) === wheatAgeZero), 'harvest-replant');
      assert.equal(world.stateAt(immature), immatureState);
      assert.equal(world.trace.slice(harvestDigs).filter((e) => e.name === 'block_change' && e.type === 0 && e.location.y === 64).length, 12);
      completed('farm');

      const preReplayReflexFailed = core.metricsSnapshot().smoothness.reflex.failed;
      world.stopTicks();
      await drownAndRespawn(f.stack, pool, p(92.5, 64, 16.5));
      clock = replayClock();
      const wade = await replayWading(f.stack, pool, { withDrowned: true, clock, startJob: () => f.run('await mc.wait({durationMs:1400});return "finished";', 'post-respawn') });
      assert.equal(wade.ticks, 3600);
      const postReplayReflexFailed = core.metricsSnapshot().smoothness.reflex.failed;
      completed('respawn-wade');

      await replayPosition(f.stack, p(92.5, 64, 16.5));
      const issue = await f.run(`return await mc.window({action:'craft',item:'stone_hoe',count:1,useTable:false});`, 'chat-context');
      assert.equal(issue.error?.code, 'BAD_ARGUMENT', asJson(issue));
      const unexpected_playbook_chat = world.trace.filter((e) => e.name === 'chat_message').length;
      const chat = await ownerChat(f, owner);
      completed('owner-chat');

      const preStressSnap = core.metricsSnapshot();
      const non_stress_out_of_reach = preStressSnap.v5_breakdown.block_reasons.out_of_reach ?? 0;
      const far = Array.from({ length: 80 }, (_, i) => p(102 + (i % 10), 64, 18 + Math.floor(i / 10)));
      const air = Array.from({ length: 21 }, (_, i) => p(92 + i, 70, 16));
      await stderrStress(f, far, air, p(93, 64, 16));
      completed('stderr-stress');

      clock.close();
      clock = null;
      const v53_journeys = await runSurvivalJourneys(t, completed);
      const snapshot = core.metricsSnapshot(), payload = snapshot.tokens_and_payload, smooth = snapshot.smoothness;
      assert.equal(objectives_completed, BENCHMARK_OBJECTIVES);
      return {
        est_total_tokens: payload.est_total_tokens,
        est_tokens_per_job: snapshot.diagnosis.token_efficiency.est_tokens_per_job,
        request_chars: payload.request_chars,
        actual_flushed_utf8_bytes: f.flushedBytes(),
        mcp_calls: payload.mcp_calls_total,
        inline_jobs: payload.script_source.inline_jobs,
        playbook_jobs: payload.script_source.playbook_jobs,
        recovery_lookups: smooth.receipt_outcomes.recovery_lookups,
        stderr_generated_chars: payload.stderr_generated_chars,
        stderr_emitted_bytes: payload.stderr_emitted_bytes,
        gather_api_calls, gather_digs,
        false_drowning_cancellations: wade.false_drowning_cancellations,
        false_tier30_preemptions: wade.false_tier30_preemptions,
        tier1_factual_count: smooth.companion_chat.tier1_factual,
        playbook_narrations: smooth.companion_chat.playbook_narrations,
        unexpected_playbook_chat,
        reflex_failed: preReplayReflexFailed + (smooth.reflex.failed - postReplayReflexFailed),
        replay_injected_reflex_failed: postReplayReflexFailed - preReplayReflexFailed,
        stuck: snapshot.v5_breakdown.block_reasons.stuck ?? 0,
        move_timeout: snapshot.v5_breakdown.navigation_issues.move_timeout ?? 0,
        non_stress_out_of_reach,
        ...chat,
        local_admission_p95_ms: p95(f.admission),
        lease_to_first_input_p95_ms: smooth.body_timeline.lease_to_first_input_ms.p95_ms,
        playbook_failures, v53_journeys, objectives_completed, objectives_total: BENCHMARK_OBJECTIVES,
      };
    });
  } finally {
    try { await f.close(); } finally { clock?.close(); }
  }
}

test('L3 E2E survival benchmark finishes all 9 objectives including two zero-inline-JS survival pipelines', { timeout: ciScale(240_000) }, async (t) => {
  const stages = [];
  const result = await runSurvivalBenchmark({ t, onStage: (s) => stages.push(s) });
  assert.deepEqual(stages, ['travel', 'produce', 'gather', 'farm', 'respawn-wade', 'owner-chat', 'stderr-stress', 'cave-home-smelt', 'drop-recovery']);
  assert.equal(result.objectives_completed, result.objectives_total);
  assert.equal(result.objectives_total, 9);
  assert.equal(result.v53_journeys.inline_jobs, 0);
  assert.equal(result.v53_journeys.inline_steps, 0);
  assert.equal(result.v53_journeys.pipeline_jobs, 2);
  assert.equal(result.v53_journeys.start_y, -56);
  assert.equal(result.v53_journeys.smelted, 3);
  assert.equal(result.v53_journeys.recovered, 3);
  assert.ok(result.v53_journeys.recovery_epoch >= 3);
  assert.ok(result.v53_journeys.actual_flushed_utf8_bytes > 0);
  assert.deepEqual(result.v53_journeys.edges, {
    missing_home: 'missing_home', chest: 'cached_stale', drop_vanished: 'drop_vanished',
    collected_by_other: 'collected_by_other', budget: 'break_budget_exhausted',
  });
  for (const key of ['est_total_tokens', 'actual_flushed_utf8_bytes', 'mcp_calls', 'playbook_jobs', 'gather_digs', 'gather_api_calls', 'stderr_emitted_bytes']) {
    assert.ok(Number.isFinite(result[key]) && result[key] > 0, `${key}: ${result[key]}`);
  }
  assert.ok(result.gather_api_calls >= result.gather_digs);
  assert.ok(Number.isFinite(result.local_admission_p95_ms));
  assert.ok(Number.isFinite(result.lease_to_first_input_p95_ms));
  assert.deepEqual(result.playbook_failures, []);
  assert.equal(result.false_drowning_cancellations, 0);
  assert.equal(result.false_tier30_preemptions, 0);
  assert.equal(result.owner_chat_raw_codes, 0);
  // Wave 3A deterministic hard cap assertions
  assert.equal(result.playbook_narrations, 0, 'zero playbook_narrations');
  assert.equal(result.unexpected_playbook_chat, 0, 'zero unexpected template chat_message before ownerChat');
  assert.equal(result.v53_journeys.playbook_narrations, 0, 'zero journeys playbook_narrations');
  assert.equal(result.v53_journeys.chat_messages, 0, 'zero journeys chat_message');
  assert.ok(result.est_total_tokens <= 25_000, `est_total_tokens=${result.est_total_tokens} exceeded 25000`);
  assert.ok(result.request_chars <= 40_000, `request_chars=${result.request_chars} exceeded 40000`);
  assert.equal(result.reflex_failed, 0, `non-replay smoothness.reflex.failed=${result.reflex_failed}`);
  assert.ok(result.replay_injected_reflex_failed <= 2, `replay_injected_reflex_failed=${result.replay_injected_reflex_failed}`);
  assert.equal(result.v53_journeys.reflex_failed, 0, `journeys reflex.failed=${result.v53_journeys.reflex_failed}`);
  assert.equal(result.stuck, 0, `stuck=${result.stuck}`);
  assert.equal(result.v53_journeys.stuck, 0, `journeys stuck=${result.v53_journeys.stuck}`);
  assert.equal(result.move_timeout, 0, `move_timeout=${result.move_timeout}`);
  assert.equal(result.v53_journeys.move_timeout, 0, `journeys move_timeout=${result.v53_journeys.move_timeout}`);
  assert.ok(result.non_stress_out_of_reach <= 2, `non_stress_out_of_reach=${result.non_stress_out_of_reach} exceeded 2`);
  assert.ok(result.v53_journeys.out_of_reach <= 2, `journeys out_of_reach=${result.v53_journeys.out_of_reach} exceeded 2`);
  t.diagnostic(JSON.stringify(result));
});
