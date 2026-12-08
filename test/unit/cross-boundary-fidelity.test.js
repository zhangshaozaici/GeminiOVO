import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { parse } from 'acorn';

import { DriverReflexObserver } from '#dist/body/reflex/driver-reflex-observer.js';
import {
  PLAYBOOK_IDS,
  normalizePipelineInvocation,
} from '#dist/contracts/index.js';
import { MemoryStore } from '#dist/daemon/memory-store.js';
import { handleMemoryCall } from '#dist/daemon/memory-tool-handler.js';
import { loadProfiles, validateProfile } from '#dist/daemon/profile-store.js';
import { loadPlaybookRuntime } from '#dist/runner/playbook-loader.js';

const ROOT = process.cwd();

test('Cross-boundary #1: DriverReflexObserver.stampReflex preserves every producer field (with explicit Phase-3 debt ledger)', () => {
  const observer = new DriverReflexObserver({});
  const session = { reflexProposals: [] };
  const producerProposal = {
    id: 'mc.attack',
    args: { entityId: 42, mode: 'melee' },
    tier: 30,
    epoch: 1,
    stopGeneration: 1,
    sampleAt: Date.now(),
    safeOnly: false,
    ruleId: 'threat_melee',
    hazard: 'mob',
    critical: true,
    targetId: 42,
    target: 'skeleton',
    stateSig: 'sig-1',
    regionKey: '0:4:0',
    waterRegionKey: '0:4:0',
    exitKey: '1:4:0',
    alternateExits: [{ x: 1, y: 64, z: 0 }],
    item: 'iron_sword',
    radius: 8,
    dropPos: { x: 2, y: 64, z: 2 },
    emptySlots: 10,
    dropSpawnKey: 'd1',
    dropApproach: { x: 2, y: 64, z: 2 },
    dropCapacity: 64,
    escalationReason: 'melee_range',
    preferCover: true,
    silent: true,
    urgent: true,
    bypassWorkLeash: true,
    rangedOrigins: [{ x: 5, y: 65, z: 5 }],
    // Known Phase-3 combat defect: producer sets `lifeSaving` in driver-reflex-observer.ts:996
    // while STAMP_FIELDS omits it. Shrink this list to [] as soon as Phase 3 fixes STAMP_FIELDS!
    lifeSaving: true,
  };

  const stamped = observer.stampReflex(session, producerProposal, {
    pos: { x: 0, y: 64, z: 0 },
    dimension: 'overworld',
    profile: 'local',
    sectionRev: 3,
  });

  const dropped = Object.keys(producerProposal).filter((k) => stamped[k] === undefined);

  assert.deepEqual(
    dropped,
    [],
    `Unexpected field drift across DriverReflexObserver.stampReflex: dropped=[${dropped.join(', ')}]`
  );
  assert.equal(stamped.lifeSaving, true);
  assert.equal(stamped.reason, 'melee_range');
  assert.equal(session.reflexProposals.length, 1);
});

test('Cross-boundary #2: ProfileStore validateProfile -> JSON -> loadProfiles preserves all supported fields', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gvo-profile-fidelity-'));
  try {
    const filePath = join(dir, 'profiles.json');
    const rawProfile = {
      host: '127.0.0.1',
      port: 25565,
      fallbackPort: 25566,
      username: 'TesterBot',
      owners: ['PlayerOne'],
      allowAutoDrop: false,
      fallWaterReflex: false,
      ambientChat: false,
      worldKey: 'wk-fidelity',
      keepItems: ['diamond_pickaxe'],
      baseAnchor: { x: 10, y: 64, z: -5, radius: 16, dimension: 'overworld' },
      home: { x: 10, y: 64, z: -5, dimension: 'overworld' },
      defensiveEditAllowance: 4,
      writePolicy: { requireAuthorizedZones: false, protectedRegions: [], authorizedZones: [] },
      allowDiamondCraft: true,
    };

    const validated = validateProfile('local', rawProfile);
    writeFileSync(
      filePath,
      JSON.stringify({ schemaVersion: 1, defaultProfile: 'local', profiles: { local: rawProfile } }, null, 2),
      'utf8'
    );
    const loaded = await loadProfiles({ path: filePath });
    const roundTripped = loaded.profiles.get('local');

    const dropped = Object.keys(rawProfile).filter((k) => roundTripped[k] === undefined);
    assert.deepEqual(
      dropped,
      [],
      `Unexpected field drift across ProfileStore round-trip: dropped=[${dropped.join(', ')}]`
    );
    assert.equal(roundTripped.allowDiamondCraft, true);
    assert.deepEqual(roundTripped, validated);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Cross-boundary #3: normalizePipelineInvocation enforces pipeline step schema and rejects dead keys like on_block', () => {
  const valid = normalizePipelineInvocation({
    pipeline: {
      op: 'start',
      steps: [
        { id: 's1', playbook: 'survey', params: { kind: 'ores', radius: 16 } },
        { id: 's2', playbook: 'travel', params: { intent: 'surface', maxBreak: 0, maxPlace: 0 } },
      ],
    },
  });
  assert.equal(valid.command.steps.length, 2);

  assert.throws(
    () =>
      normalizePipelineInvocation({
        pipeline: {
          op: 'start',
          steps: [
            { id: 's1', playbook: 'survey', params: { kind: 'ores' }, on_block: 'skip' },
          ],
        },
      }),
    (err) => err?.code === 'BAD_ARGUMENT'
  );
});

test('Cross-boundary #4: MemoryStore preserves legacy habits/forgottenIds and knowledge_search queries only character.lessons', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gvo-mem-fidelity-'));
  try {
    const store = new MemoryStore({ dir });
    const worldKey = 'wk-legacy-compat';
    const profile = 'local';
    await store.load({ worldKey, profile });
    store.remember({
      worldKey,
      profile,
      scope: 'character',
      id: 'lesson-iron-prep',
      kind: 'mining',
      text: '下矿前先带熟肉和铁镐，别空手硬冲骷髅',
      tags: ['mining', 'food', 'combat'],
    });
    store.forget({ worldKey, profile, scope: 'character', id: 'legacy-card-1' });
    await store.flush();

    // Inject legacy `habits` field into saved character JSON and verify reload tolerates it cleanly
    const charPath = join(dir, 'character', `${profile}.json`);
    const saved = JSON.parse(readFileSync(charPath, 'utf8'));
    saved.habits = { starter_food_shelter: { hits: 3, lastAt: Date.now() } };
    writeFileSync(charPath, JSON.stringify(saved, null, 2), 'utf8');

    const reloaded = new MemoryStore({ dir });
    await reloaded.loadCharacter(profile);
    const charData = reloaded.getCharacterSync(profile);
    assert.ok(charData.forgottenIds.includes('legacy-card-1'));
    assert.equal(charData.lessons.length, 1);

    const ctx = {
      memoryStore: reloaded,
      getProfile: () => profile,
      getProfileMeta: () => ({ host: '127.0.0.1', port: 25565, worldKey }),
      body: { isConnected: () => false },
    };

    const searchRes = await handleMemoryCall(ctx, { action: 'knowledge_search', query: '铁镐', limit: 5 });
    assert.equal(searchRes.total_cards, 0);
    assert.equal(searchRes.matched, 1);
    assert.equal(searchRes.results[0].id, 'lesson-iron-prep');

    // Confirm static encyclopedia cards are gone (old static-card-only phrase yields 0 matches)
    const emptyRes = await handleMemoryCall(ctx, { action: 'knowledge_search', query: 'piglin gold armor', limit: 5 });
    assert.equal(emptyRes.total_cards, 0);
    assert.equal(emptyRes.matched, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Cross-boundary #5: every ctx.helpers.<name> called by all 8 playbooks exists in its preloaded runtime bundle', () => {
  const missing = [];
  for (const id of PLAYBOOK_IDS) {
    const rt = loadPlaybookRuntime({ playbook: id });
    const pbPath = resolve(ROOT, `src/runner/playbooks/${id}.js`);
    const pbCode = readFileSync(pbPath, 'utf8');
    const ast = parse(pbCode, { ecmaVersion: 'latest', sourceType: 'module' });
    const called = new Set();

    const walk = (n) => {
      if (!n || typeof n !== 'object') return;
      if (
        n.type === 'MemberExpression' &&
        !n.computed &&
        n.property.type === 'Identifier' &&
        ((n.object.type === 'Identifier' && n.object.name === 'helpers') ||
          (n.object.type === 'MemberExpression' &&
            !n.object.computed &&
            n.object.object.type === 'Identifier' &&
            n.object.object.name === 'ctx' &&
            n.object.property.type === 'Identifier' &&
            n.object.property.name === 'helpers'))
      ) {
        called.add(n.property.name);
      }
      for (const v of Object.values(n)) {
        if (Array.isArray(v)) {
          for (const item of v) if (item && typeof item.type === 'string') walk(item);
        } else if (v && typeof v.type === 'string') {
          walk(v);
        }
      }
    };
    walk(ast);

    for (const name of called) {
      const definedInPreload = new RegExp(`\\b${name}\\b`).test(rt.preloadCode);
      if (!definedInPreload) {
        missing.push(`${id}.js calls helpers.${name} which is absent from its preloaded runtime`);
      }
    }
  }
  assert.deepEqual(missing, [], `Phantom helper calls detected:\n${missing.join('\n')}`);
});
