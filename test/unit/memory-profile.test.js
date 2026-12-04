import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ERROR_CODES as E, SURVIVAL_KNOWLEDGE_CARDS, SURVIVAL_RULES_1201, isOreYDeviated, resolveOreYBand } from '../../dist/contracts/index.js';
import {
  DEFAULT_LOCAL_PROFILE,
  DaemonCore,
  EventLog,
  MC_1201_PROTOCOL_VERSION,
  MemoryStore,
  ProjectManager,
  discoverLocalLanPort,
  isAttentionEvent,
  loadProfiles,
  parseLanAnnouncement,
  probeMcServerStatus,
  resolveProfileEndpoint,
  resolveWorldKey,
  startDefaultUdpLanListener,
  validateProfile,
} from '../../dist/daemon/index.js';
import { DEFAULT_ADVISORY_MAX_BYTES, KnowledgeAdvisor } from '../../dist/daemon/knowledge-advisor.js';
import { MAX_HABITS } from '../../dist/daemon/memory-store.js';
import { StopLatch } from '../../dist/body/autonomy-stack.js';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import { PLAYBOOK_MODULES, createHelpers } from '../../dist/runner/playbooks/index.js';

async function withTempDir(t, prefix = 'gemini-ovo-mp-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function encodeVarInt(value) {
  const bytes = [];
  let v = value >>> 0;
  do {
    let temp = v & 0x7f;
    v >>>= 7;
    if (v !== 0) temp |= 0x80;
    bytes.push(temp);
  } while (v !== 0);
  return Buffer.from(bytes);
}

async function startMockSlpServer(t, payloadOrBytes, { raw = false } = {}) {
  const server = createServer((socket) => {
    socket.on('error', () => {});
    if (raw) {
      socket.once('data', () => socket.write(payloadOrBytes));
    } else {
      socket.on('data', () => {
        const jsonBuf = Buffer.from(JSON.stringify(payloadOrBytes), 'utf8');
        const body = Buffer.concat([encodeVarInt(0x00), encodeVarInt(jsonBuf.length), jsonBuf]);
        socket.end(Buffer.concat([encodeVarInt(body.length), body]));
      });
    }
  });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  t.after(() => new Promise((res) => server.close(() => res())));
  return server.address().port;
}

test('resolveWorldKey binds loopback LAN stably and MemoryStore persists layers, tombstones, concurrency, and stalls', async (t) => {
  assert.equal(resolveWorldKey({ profile: 'local', host: '127.0.0.1', port: 51234 }), 'local');
  assert.equal(resolveWorldKey({ profile: 'local', host: '127.0.0.1', port: 62345 }), 'local');
  assert.equal(resolveWorldKey({ profile: 'local', host: 'localhost', port: 'auto-lan' }), 'local');
  assert.equal(resolveWorldKey({ profile: 'smp', host: 'play.example.com', port: 25565 }), 'smp@play.example.com:25565');
  assert.equal(resolveWorldKey({ profile: 'local', host: '127.0.0.1', port: 25565, worldKey: 'season-2' }), 'season-2');

  const dir = await withTempDir(t, 'gemini-ovo-mem-');
  let now = 1000;
  const store1 = new MemoryStore({ dir, clock: () => ++now });
  await store1.load({ worldKey: 'local', profile: 'local' });

  store1.markLandmark({ worldKey: 'local', id: 'home', kind: 'home', label: '主基地', pos: { x: 10, y: 64, z: -20 }, dimension: 'overworld' });
  store1.markLandmark({ worldKey: 'local', id: 'nether_gate', kind: 'portal', label: '下界门', pos: { x: 2, y: 70, z: -3 }, dimension: 'the_nether' });
  store1.syncContainerSnapshot({
    worldKey: 'local',
    dimension: 'overworld',
    pos: { x: 12, y: 64, z: -20 },
    title: 'Ore Chest',
    slots: [{ name: 'iron_ingot', count: 16 }, { name: 'coal', count: 32 }],
    updatedAt: 5000,
    stale: false,
  });
  store1.remember({ worldKey: 'local', profile: 'local', scope: 'character', id: 'lesson-lava', text: '挖到Y=-54小心岩浆湖' });
  store1.remember({ worldKey: 'local', profile: 'local', scope: 'character', id: 'lesson-drop', text: '旧规则' });
  store1.forget({ worldKey: 'local', profile: 'local', id: 'lesson-drop', scope: 'character' });
  assert.deepEqual(
    { skipped: true, reason: 'tombstoned' },
    (({ skipped, reason }) => ({ skipped, reason }))(
      store1.remember({ worldKey: 'local', profile: 'local', scope: 'character', id: 'lesson-drop', text: '试图复活' })
    )
  );
  await store1.flush();

  const store2 = new MemoryStore({ dir });
  await store2.load({ worldKey: 'local', profile: 'local' });
  const overworld = store2.worldGet({ worldKey: 'local', dimension: 'overworld' });
  assert.equal(overworld.home?.x, 10);
  assert.equal(overworld.landmarks.length, 1);
  assert.equal(overworld.containers[0].last_seen, 5000);
  assert.equal(overworld.containers[0].stale, true);

  const nether = store2.worldGet({ worldKey: 'local', dimension: 'the_nether' });
  assert.equal(nether.home, null);
  assert.equal(nether.landmarks[0].id, 'nether_gate');

  const recalled = store2.recall({ worldKey: 'local', profile: 'local', scope: 'all', query: '岩浆' });
  assert.equal(recalled.character.lessons[0].id, 'lesson-lava');
  assert.equal(store2.remember({ worldKey: 'local', profile: 'local', scope: 'character', id: 'lesson-drop', text: '重启后复活' }).reason, 'tombstoned');

  // Concurrent writes & corrupt JSON preservation
  const raceDir = await withTempDir(t, 'gemini-ovo-race-');
  const raceStore = new MemoryStore({ dir: raceDir });
  await raceStore.load({ worldKey: 'race', profile: 'race' });
  for (let i = 0; i < 12; i++) raceStore.remember({ worldKey: 'race', profile: 'race', scope: 'world', id: `n${i}`, text: `note ${i}` });
  await raceStore.flush();
  const reloaded = new MemoryStore({ dir: raceDir });
  await reloaded.load({ worldKey: 'race', profile: 'race' });
  assert.equal(reloaded.worldGet({ worldKey: 'race' }).notes.length, 12);

  const corruptDir = join(raceDir, 'worlds');
  await mkdir(corruptDir, { recursive: true });
  const corruptFile = join(corruptDir, 'broken.json');
  const rawCorrupt = '{ not valid json !!!';
  await writeFile(corruptFile, rawCorrupt, 'utf8');
  const warnings = [];
  const safeStore = new MemoryStore({ dir: raceDir, onWarning: (w) => warnings.push(w) });
  await safeStore.load({ worldKey: 'broken', profile: 'broken' });
  assert.ok(warnings.some((w) => w.code === 'memory_corrupt_json'));
  safeStore.remember({ worldKey: 'broken', profile: 'broken', scope: 'world', id: 'tmp1', text: 'in-memory only' });
  await safeStore.flush();
  assert.equal(await readFile(corruptFile, 'utf8'), rawCorrupt);

  // Stalls, commitment evidence, and habit cap + tombstone
  const stallDir = await withTempDir(t, 'gemini-ovo-stall-');
  let hNow = 10_000;
  const st = new MemoryStore({ dir: stallDir, clock: () => hNow });
  await st.load({ worldKey: 'w1', profile: 'p1' });
  assert.equal(st.recordStall({ worldKey: 'w1', targetKey: 'gather:diamond', inventorySig: 'iron_pickaxe:1', worldRevBucket: 2, reason: 'out_of_reach' }).stalled, false);
  assert.equal(st.recordStall({ worldKey: 'w1', targetKey: 'gather:diamond', inventorySig: 'iron_pickaxe:1', worldRevBucket: 2, reason: 'out_of_reach' }).stalled, false);
  assert.equal(st.recordStall({ worldKey: 'w1', targetKey: 'gather:diamond', inventorySig: 'iron_pickaxe:1', worldRevBucket: 2, reason: 'out_of_reach' }).stalled, true);
  assert.ok(st.isStallDeferred({ worldKey: 'w1', targetKey: 'gather:diamond', inventorySig: 'iron_pickaxe:1', worldRevBucket: 2 }));
  assert.equal(st.isStallDeferred({ worldKey: 'w1', targetKey: 'gather:diamond', inventorySig: 'diamond_pickaxe:1', worldRevBucket: 2 }), null);

  assert.throws(() => st.addCommitment('w1', { player: 'Rand', role: 'stranger', item: 'bread', count: 4 }), /owner or friend/i);
  const cm = st.addCommitment('w1', { player: 'Alice', role: 'friend', item: 'wheat', count: 8 });
  assert.equal(cm.status, 'open');
  assert.throws(() => st.fulfillCommitment('w1', cm.id, {}), /verified inventory_delta/i);
  assert.equal(st.fulfillCommitment('w1', cm.id, { inventory_delta: { wheat: -8 } }).status, 'fulfilled');

  for (let i = 0; i < MAX_HABITS + 10; i++) {
    hNow += 100;
    st.recordHabitHit('p1', `card_${i}`, { isFailure: i % 2 === 0, dimension: 'overworld', now: hNow });
  }
  const charMem = st.getCharacterSync('p1');
  assert.equal(Object.keys(charMem.habits).length, MAX_HABITS);
  const targetCard = `card_${MAX_HABITS + 5}`;
  assert.ok(charMem.habits[targetCard]);
  assert.equal(st.forget({ profile: 'p1', id: targetCard, scope: 'character' }).forgotten, true);
  assert.equal(Object.hasOwn(st.getCharacterSync('p1').habits, targetCard), false);
  assert.equal(st.recordHabitHit('p1', targetCard, { isFailure: true, now: hNow + 1000 }), null);
  await st.flush();
});

test('validateProfile and loadProfiles enforce schema defaults, legacy compatibility, and strict argument validation', async (t) => {
  const defaults = validateProfile('local', {});
  assert.deepEqual([defaults.home, defaults.defensiveEditAllowance, defaults.autoDefend], [null, 0, true]);
  assert.equal('fallWaterReflex' in defaults, false);
  assert.equal('ambientChat' in defaults, false);
  assert.equal('fallWaterReflex' in DEFAULT_LOCAL_PROFILE, false);
  assert.equal('ambientChat' in DEFAULT_LOCAL_PROFILE, false);

  const home = { x: 4.5, y: 70, z: -3.75 };
  assert.deepEqual(validateProfile('h1', { home }).home, home);
  const configured = validateProfile('home', {
    home: { ...home, dimension: ' the_nether ' },
    defensiveEditAllowance: 3,
    autoDefend: false,
    allowAutoDrop: false,
    ownerAck: false,
    keepItems: [' water_bucket ', 'torch', 'torch'],
    baseAnchor: { x: 100, y: 64, z: -40 },
    fallWaterReflex: true,
    ambientChat: false,
    writePolicy: {
      authorizedZones: [{ id: 'build', dimension: 'overworld', min: { x: 0, y: 64, z: 0 }, max: { x: 4, y: 68, z: 4 }, allowDig: true, allowPlace: false }],
    },
  });
  assert.deepEqual(configured.home, { ...home, dimension: 'the_nether' });
  assert.deepEqual([configured.defensiveEditAllowance, configured.autoDefend, configured.allowAutoDrop, configured.ownerAck], [3, false, false, false]);
  assert.deepEqual(configured.keepItems, ['water_bucket', 'torch']);
  assert.deepEqual(configured.baseAnchor, { x: 100, y: 64, z: -40, dimension: 'overworld', radius: 24 });
  assert.deepEqual([configured.fallWaterReflex, configured.ambientChat], [true, false]);
  assert.deepEqual([configured.writePolicy.authorizedZones[0].allowDig, configured.writePolicy.authorizedZones[0].allowPlace], [true, false]);
  assert.deepEqual(validateProfile('nether', { baseAnchor: { x: -12.5, y: 70, z: 88.5, dimension: 'the_nether', radius: 16 } }).baseAnchor.dimension, 'the_nether');
  assert.equal(validateProfile('nullAnchor', { baseAnchor: null }).baseAnchor, null);

  const baseBox = { id: 'b', dimension: 'overworld', min: { x: 0, y: 64, z: 0 }, max: { x: 4, y: 68, z: 4 } };
  for (const badPatch of [
    { host: 'example.com', port: 'auto-lan' }, { username: 'bad name!' }, { port: 70000 }, { cheatShortcuts: 'yes' },
    { autoDefend: 'yes' }, { autoDefend: 123 }, { home: 'home' }, { home: { ...home, x: Infinity } }, { home: { ...home, y: '70' } },
    { home: { ...home, z: NaN } }, { home: { x: 4, y: 70 } }, { home: { ...home, dimension: ' ' } },
    { defensiveEditAllowance: -1 }, { defensiveEditAllowance: 0.5 }, { defensiveEditAllowance: '2' }, { defensiveEditAllowance: null },
    { ownerAck: 'no' }, { allowAutoDrop: 'false' }, { keepItems: 'torch' }, { keepItems: ['  '] }, { keepItems: [123] },
    { baseAnchor: [1, 2, 3] }, { baseAnchor: { x: '0', y: 64, z: 0 } }, { baseAnchor: { x: 0, y: 64, z: 0, dimension: '' } },
    { baseAnchor: { x: 0, y: 64, z: 0, radius: 0 } }, { fallWaterReflex: 'true' }, { fallWaterReflex: 1 }, { ambientChat: null },
    { writePolicy: { authorizedZones: [{ ...baseBox, allowDig: 'false' }] } },
    { writePolicy: { authorizedZones: [{ ...baseBox, allowPlace: 'false' }] } },
    { writePolicy: { authorizedZones: [{ ...baseBox, allowDig: 0 }] } },
  ]) {
    assert.throws(() => validateProfile('bad', badPatch), { code: E.BAD_ARGUMENT }, JSON.stringify(badPatch));
  }

  const dir = await withTempDir(t, 'gemini-ovo-prof-');
  const freshPath = join(dir, 'profiles.json');
  const loaded = await loadProfiles({ path: freshPath, createIfMissing: true });
  assert.equal(loaded.defaultProfile, 'local');
  const local = loaded.profiles.get('local');
  assert.deepEqual(local.owners, DEFAULT_LOCAL_PROFILE.owners);
  assert.deepEqual([local.port, local.fallbackPort, local.autoDefend, local.writePolicy.requireAuthorizedZones], ['auto-lan', 25565, true, false]);
  assert.deepEqual([local.allowAutoDrop, local.keepItems, local.baseAnchor], [true, [], null]);

  const legacyPath = join(dir, 'legacy.json');
  await writeFile(legacyPath, JSON.stringify({
    schemaVersion: 1,
    defaultProfile: 'legacy',
    profiles: { legacy: { host: '127.0.0.1', port: 25565, owners: ['ZSHqwert'] } },
  }), 'utf8');
  const legacyProf = (await loadProfiles({ path: legacyPath, createIfMissing: false })).profiles.get('legacy');
  assert.deepEqual([legacyProf.allowAutoDrop, legacyProf.keepItems, legacyProf.baseAnchor], [true, [], null]);

  const malformed = join(dir, 'bad.json');
  await writeFile(malformed, '{not json', 'utf8');
  await assert.rejects(loadProfiles({ path: malformed, createIfMissing: false }), { code: E.BAD_ARGUMENT });
});

test('LAN discovery, SLP status probe, malformed packet guards, and UDP NIC fallback behave safely', async (t) => {
  assert.deepEqual(parseLanAnnouncement('[MOTD]World 1[/MOTD][AD]51234[/AD]'), { port: 51234, motd: 'World 1' });
  assert.equal(parseLanAnnouncement('[AD]80[/AD]'), null);

  const port763 = await startMockSlpServer(t, { version: { name: '1.20.1', protocol: MC_1201_PROTOCOL_VERSION }, description: { text: 'ZSHqwert LAN World' } });
  const port765 = await startMockSlpServer(t, { version: { name: '1.20.4', protocol: 765 }, description: 'Wrong version' });
  const second763 = await startMockSlpServer(t, { version: { name: '1.20.1', protocol: MC_1201_PROTOCOL_VERSION }, description: 'Second LAN World' });

  const okProbe = await probeMcServerStatus({ host: '127.0.0.1', port: port763 });
  assert.deepEqual([okProbe.ok, okProbe.protocol, okProbe.motd], [true, 763, 'ZSHqwert LAN World']);

  await assert.rejects(
    discoverLocalLanPort({ fallbackPort: port765, timeoutMs: 250, udpListener: () => ({ ready: Promise.resolve(false), close() {} }) }),
    { code: E.NOT_CONNECTED }
  );

  let closed = false;
  const discovered = await discoverLocalLanPort({
    fallbackPort: port765,
    timeoutMs: 120,
    udpListener: (emit) => {
      queueMicrotask(() => {
        emit(`[MOTD]Remote[/MOTD][AD]${second763}[/AD]`, '203.0.113.10');
        emit(`[MOTD]LocalWorld[/MOTD][AD]${port763}[/AD]`, '127.0.0.1');
      });
      return { ready: Promise.resolve(true), close() { closed = true; } };
    },
  });
  assert.deepEqual([closed, discovered.port, discovered.source], [true, port763, 'lan-udp']);

  await assert.rejects(
    resolveProfileEndpoint(validateProfile('local', { port: 'auto-lan', fallbackPort: port763 }), {
      discover: (opts) => discoverLocalLanPort({
        ...opts,
        timeoutMs: 120,
        udpListener: (emit) => {
          queueMicrotask(() => emit(`[MOTD]Second[/MOTD][AD]${second763}[/AD]`, '127.0.0.1'));
          return { ready: Promise.resolve(true), close() {} };
        },
      }),
    }),
    { code: E.BAD_ARGUMENT }
  );

  // Malformed / oversized SLP payloads fail immediately without timing out
  const negStrBody = Buffer.concat([encodeVarInt(0x00), Buffer.from([0x80, 0x80, 0x80, 0x80, 0x08])]);
  const badPayloads = [
    Buffer.from([0x00]),
    Buffer.from([0x80, 0x80, 0x80, 0x80, 0x08]),
    encodeVarInt(256 * 1024 + 1),
    Buffer.concat([encodeVarInt(negStrBody.length), negStrBody]),
    Buffer.concat([encodeVarInt(200 * 1024), Buffer.alloc(512 * 1024 + 16)]),
  ];
  for (const bytes of badPayloads) {
    const port = await startMockSlpServer(t, bytes, { raw: true });
    const res = await probeMcServerStatus({ host: '127.0.0.1', port, timeoutMs: 500 });
    assert.equal(res.ok, false);
    assert.notEqual(res.error, 'Timed out');
  }

  // UDP multicast NIC selection & wildcard fallback
  const makeMockSocket = (failingIps) => {
    const sock = new EventEmitter();
    sock.memberships = [];
    sock.bind = (_p, _h, cb) => queueMicrotask(cb);
    sock.addMembership = (group, iface) => {
      if (failingIps.has(iface)) throw new Error('ENODEV');
      sock.memberships.push([group, iface ?? null]);
    };
    sock.close = () => {};
    return sock;
  };
  const interfaces = {
    lo: [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
    eth0: [{ family: 'IPv4', address: '192.168.1.50', internal: false }],
    vpn0: [{ family: 'IPv4', address: '10.8.0.2', internal: false }],
    v6: [{ family: 'IPv6', address: 'fe80::1', internal: false }],
  };
  for (const [failing, expectedReady, expectedMemberships] of [
    [new Set(['10.8.0.2']), true, [['224.0.2.60', '192.168.1.50']]],
    [new Set(['192.168.1.50', '10.8.0.2']), true, [['224.0.2.60', null]]],
    [new Set(['192.168.1.50', '10.8.0.2', undefined]), false, []],
  ]) {
    const sock = makeMockSocket(failing);
    const listener = startDefaultUdpLanListener(() => {}, { createUdpSocket: () => sock, interfaces });
    assert.equal(await listener.ready, expectedReady);
    assert.deepEqual(sock.memberships, expectedMemberships);
    listener.close();
  }
});

test('ProjectManager enforces milestone caps, edge-triggered decision_needed/waits, and StopLatch suppression', () => {
  const events = new EventLog();
  const stopLatch = new StopLatch();
  const memoryStore = new MemoryStore({ dir: null });
  let now = 10_000;
  const pm = new ProjectManager({ memoryStore, events, getStopLatch: () => stopLatch, getWorldKey: () => 'local', clock: () => now });

  assert.throws(
    () => pm.setProject({ intent: 'too many', milestones: Array.from({ length: 5 }, (_, i) => ({ title: String(i + 1) })) }),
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
  assert.deepEqual([proj.rev, proj.milestones[0].status], [1, 'active']);

  const ev1 = pm.emitDecisionNeeded({ trigger: 'manual' });
  assert.equal(ev1?.type, 'decision_needed');
  assert.equal(isAttentionEvent(ev1), true);
  assert.equal(pm.emitDecisionNeeded({ trigger: 'manual' }), null);

  const ev2 = pm.onJobCompleted({
    result: { state: 'ok', returned: { confirmed: { raw_iron: 16 } } },
    snapshot: { inventory: [{ name: 'raw_iron', count: 16 }] },
  });
  assert.deepEqual([ev2?.type, ev2?.milestones[0].status, ev2?.milestones[1].status], ['decision_needed', 'done', 'active']);

  stopLatch.stop(now, { origin: 'owner_chat' });
  assert.equal(pm.onJobCompleted({ result: { state: 'ok' }, snapshot: { inventory: [{ name: 'raw_iron', count: 16 }, { name: 'coal', count: 16 }] } }), null);
  stopLatch.resumeAutonomy();

  // Edge-triggered waits: dawn, inventory_delta, player_near, player_chat, timer + StopLatch
  pm.setWait({ wait: { kind: 'dawn' } });
  assert.equal(pm.evaluateWait({ snapshot: { time: { timeOfDay: 18000, isDay: false } } }), null);
  const wDawn = pm.evaluateWait({ snapshot: { time: { timeOfDay: 500, isDay: true } } });
  assert.deepEqual([wDawn?.type, wDawn?.kind, isAttentionEvent(wDawn)], ['wait_triggered', 'dawn', true]);
  assert.equal(pm.evaluateWait({ snapshot: { time: { timeOfDay: 600, isDay: true } } }), null);

  pm.setWait({ wait: { kind: 'inventory_delta', item: 'iron_ingot', minDelta: 4 }, snapshot: { inventory: [{ name: 'iron_ingot', count: 2 }] } });
  assert.equal(pm.evaluateWait({ snapshot: { inventory: [{ name: 'iron_ingot', count: 5 }] } }), null);
  const wInv = pm.evaluateWait({ snapshot: { inventory: [{ name: 'iron_ingot', count: 6 }] } });
  assert.deepEqual([wInv?.kind, wInv?.detail?.delta], ['inventory_delta', 4]);

  pm.setWait({ wait: { kind: 'player_near', player: 'ZSHqwert', radius: 10 } });
  assert.equal(pm.evaluateWait({ snapshot: { pos: { x: 0, y: 64, z: 0 }, nearby: [{ type: 'player', username: 'ZSHqwert', distance: 25 }] } }), null);
  assert.equal(pm.evaluateWait({ snapshot: { pos: { x: 0, y: 64, z: 0 }, nearby: [{ type: 'player', username: 'ZSHqwert', distance: 6 }] } })?.kind, 'player_near');

  pm.setWait({ wait: { kind: 'player_chat', player: 'ZSHqwert', textMatch: '出发' } });
  assert.equal(pm.evaluateWait({ chatEvent: { name: 'Other', text: '出发' } }), null);
  assert.equal(pm.evaluateWait({ chatEvent: { name: 'ZSHqwert', text: '好了出发吧' } })?.kind, 'player_chat');

  pm.setWait({ wait: { kind: 'timer', durationMs: 5000 } });
  now += 4000;
  assert.equal(pm.evaluateWait({ now }), null);
  now += 2000;
  stopLatch.stop(now, { origin: 'tool_stop' });
  assert.equal(pm.evaluateWait({ now }), null);
  stopLatch.resumeAutonomy();
  assert.equal(pm.evaluateWait({ now })?.kind, 'timer');
});

test('KnowledgeAdvisor enforces <=180B budget, cooldown, lesson priority, DaemonCore dimension delivery, and gather regenMinFood', async (t) => {
  assert.equal(SURVIVAL_KNOWLEDGE_CARDS.length, 20);
  assert.equal(SURVIVAL_RULES_1201.REGEN_MIN_FOOD, 18);
  assert.equal(resolveOreYBand('deepslate_diamond_ore')?.bestY, -59);
  assert.deepEqual([isOreYDeviated('diamond', 12, 'overworld')?.deviated, isOreYDeviated('diamond', -58, 'overworld')?.deviated], [true, false]);

  let now = 1_000_000;
  const advisor = new KnowledgeAdvisor({ clock: () => now });
  const deathAdv = advisor.advise({ eventType: 'death', snapshot: { dimension: 'overworld', pos: { x: 0, y: 64, z: 0 }, health: 0, food: 10 }, epoch: 1, now });
  assert.ok(deathAdv?.some((a) => a.id === 'starter_death_recovery'));
  assert.ok(Buffer.byteLength(JSON.stringify(deathAdv), 'utf8') <= DEFAULT_ADVISORY_MAX_BYTES);
  assert.equal(advisor.advise({ eventType: 'death', snapshot: { dimension: 'overworld', pos: { x: 0, y: 64, z: 0 }, health: 0, food: 10 }, epoch: 1, now: now + 5_000 }), undefined);

  const lavaAdv = advisor.advise({ eventType: 'vital_emergency', hazard: 'lava', snapshot: { dimension: 'overworld', pos: { x: 0, y: -50, z: 0 }, health: 8, food: 18 }, epoch: 1, now });
  assert.ok(lavaAdv?.some((a) => a.id === 'mining_lava_safety'));
  assert.ok(Buffer.byteLength(JSON.stringify(lavaAdv), 'utf8') <= DEFAULT_ADVISORY_MAX_BYTES);

  const oreAdv = advisor.advise({
    eventType: 'decision_needed', playbook: 'gather', params: { target: 'diamond_ore' }, failureReason: 'no_targets_found',
    snapshot: { dimension: 'overworld', pos: { x: 10, y: 12, z: 10 }, health: 20, food: 20 }, epoch: 1, now,
  });
  assert.ok(oreAdv?.some((a) => a.id === 'mining_y_distribution_1201') && oreAdv[0].tip.includes('-59'));
  assert.ok(Buffer.byteLength(JSON.stringify(oreAdv), 'utf8') <= DEFAULT_ADVISORY_MAX_BYTES);

  const toolAdv = advisor.advise({ eventType: 'queue_paused', failureReason: 'needs_tool', snapshot: { dimension: 'overworld', pos: { x: 0, y: 64, z: 0 }, health: 20, food: 20 }, epoch: 1, now });
  assert.ok(toolAdv?.some((a) => a.id === 'starter_tools_progression'));

  const lessonAdv = new KnowledgeAdvisor().advise({
    eventType: 'dimension',
    snapshot: { dimension: 'the_nether', pos: { x: 0, y: 64, z: 0 }, equipment: {} },
    tactical: { dimension: 'the_nether', hasGoldArmor: false },
    characterMemory: {
      lessons: [{ id: 'lesson_nether_lava', kind: 'lesson', text: '进下界先带抗火药水与圆石护门', tags: ['the_nether', 'dimension'] }],
      habits: {},
      forgottenIds: ['nether_portal_survival'],
    },
    epoch: 2,
    now: 5000,
  });
  assert.deepEqual(lessonAdv.map((a) => [a.id, a.src]), [['lesson_nether_lava', 'lesson']]);

  // Isolated DaemonCore dimension advisory & knowledge_search fusion
  const memDir = await withTempDir(t, 'gemini-ovo-ka-');
  const body = new FakeBodyAdapter({ dimension: 'overworld', pos: { x: 0, y: 64, z: 0 } });
  const core = new DaemonCore({ body, profiles: ['local'], memoryDir: memDir, tracePath: null });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  await core.call('memory', {
    action: 'remember', scope: 'character', id: 'lesson_diamond_branch', kind: 'lesson',
    text: '钻石鱼骨矿道优先留备用铁镐', tags: ['diamond', '钻石'],
  });
  await core.call('memory', { action: 'forget', scope: 'character', id: 'mining_y_distribution_1201' });
  const search = await core.call('memory', { action: 'knowledge_search', query: '钻石', limit: 5 });
  assert.deepEqual([search.results[0].id, search.results[0].source], ['lesson_diamond_branch', 'character_lesson']);
  assert.equal(search.results.some((r) => r.id === 'mining_y_distribution_1201'), false);

  const beforeSeq = core.events.rows.at(-1)?.event?.seq ?? 0;
  body.worldDimension = 'the_nether';
  body.emit('lifecycle', { epoch: core.epoch, type: 'dimension', dimension: 'the_nether' });
  await new Promise((r) => setTimeout(r, 30));
  const decision = core.events.rows.filter((r) => r.event.seq > beforeSeq).map((r) => r.event)
    .find((e) => e.type === 'decision_needed' && e.trigger === 'dimension');
  assert.ok(decision?.advisories?.some((a) => a.id === 'nether_portal_survival'));
  assert.ok(Buffer.byteLength(JSON.stringify(decision.advisories), 'utf8') <= DEFAULT_ADVISORY_MAX_BYTES);
  assert.ok(core.memoryStore.getCharacterSync('local').habits.nether_portal_survival?.shown >= 1);

  // gather playbook respects regenMinFood (18) when injured and safe
  let eaten = false;
  let receivedMinFood = null;
  const snap = {
    dimension: 'overworld', pos: { x: 0.5, y: 64, z: 0.5 }, health: 14, food: 15, emptySlots: 20,
    inventory: [{ name: 'stone_pickaxe', count: 1, slot: 36 }, { name: 'cooked_beef', count: 3, slot: 37 }],
    equipment: { hand: 'stone_pickaxe' },
  };
  const mc = {
    observe: async () => snap,
    find: async () => ({ status: 'ok', effects: 'confirmed', matches: [] }),
    move: async () => ({ status: 'ok', effects: 'confirmed', reached: true }),
    dig: async () => ({ status: 'ok', effects: 'confirmed' }),
    equip: async () => ({ status: 'ok', effects: 'confirmed' }),
    use: async () => ({ status: 'ok', effects: 'confirmed', confirmed: true }),
  };
  const helpers = {
    ...createHelpers(mc, {}),
    eatIfNeeded: async (_s, opts) => {
      receivedMinFood = opts?.minFood;
      eaten = true;
      snap.food = 20;
      return { ate: true, status: 'ok', effects: 'confirmed' };
    },
  };
  await PLAYBOOK_MODULES.gather.run(
    { block: 'coal_ore', count: 1, maxRadius: 8 },
    {
      mc,
      helpers,
      budget: { remainingWrite: () => 100, remainingRead: () => 500, remainingWallMs: () => 60_000, nearLimit: () => false },
      tactical: { hazards: { feetHazard: null } },
      checkpoint: (d) => d,
      emit: async () => null,
      log: () => {},
      runtimeCtx: { policy: { regenMinFood: 18 } },
    }
  );
  assert.deepEqual([eaten, receivedMinFood], [true, 18]);
});
