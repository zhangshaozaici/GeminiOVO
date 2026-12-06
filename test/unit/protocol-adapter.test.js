import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DIMENSION_DEFAULTS_1201,
  EFFECT_IDS_1201,
  ENTITY_ACTION_1201,
  ENTITY_STATUS_1201,
  PROTOCOL_1201_MC_VERSION,
  PROTOCOL_1201_NUMBER,
  PROTOCOL_ADAPTER_1201,
  SUPPORTED_PROTOCOL_VERSIONS,
  WORKSTATION_SLOTS_1201,
  canWriteClientPacket,
  clientChannel,
  getProtocolAdapter,
  hasClientChannel,
  isProtocolVersionSupported,
  offClientPacket,
  onClientPacket,
  prependClientPacketListener,
  writeClientPacket,
} from '../../dist/body/protocol/protocol-adapter.js';
import {
  createClimbablePhysics,
  createGuardedPhysicsPlugin,
  getPhysicsProbeStatus,
  installDismountFix,
  probeClimbablePhysicsSource,
  probeMineflayerPhysicsSource,
} from '../../dist/body/navigation/dismount-physics.js';
import { createMineflayerDriver } from '../../dist/body/mineflayer-driver.js';
import { checkPiglinSensitivity } from '../../dist/policy/block-write-policy.js';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const require = createRequire(import.meta.url);
const mcData = require('minecraft-data')('1.20.1');

function walkTsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

test('getProtocolAdapter resolves MC 1.20.1 / protocol 763 and exposes canonical constants', () => {
  assert.equal(getProtocolAdapter(), PROTOCOL_ADAPTER_1201);
  assert.equal(getProtocolAdapter('1.20.1'), PROTOCOL_ADAPTER_1201);
  assert.equal(getProtocolAdapter(763), PROTOCOL_ADAPTER_1201);
  assert.equal(getProtocolAdapter('763'), PROTOCOL_ADAPTER_1201);
  assert.equal(getProtocolAdapter('1.21.4'), PROTOCOL_ADAPTER_1201);
  assert.equal(getProtocolAdapter(768), PROTOCOL_ADAPTER_1201);

  assert.equal(isProtocolVersionSupported(), true);
  assert.equal(isProtocolVersionSupported('1.20.1'), true);
  assert.equal(isProtocolVersionSupported(763), true);
  assert.equal(isProtocolVersionSupported('1.21.4'), false);
  assert.deepEqual([...SUPPORTED_PROTOCOL_VERSIONS], [PROTOCOL_1201_MC_VERSION]);

  const proto = getProtocolAdapter('1.20.1');
  assert.equal(proto.mcVersion, '1.20.1');
  assert.equal(proto.protocolVersion, PROTOCOL_1201_NUMBER);
  assert.equal(proto.entityStatus.DEATH, ENTITY_STATUS_1201.DEATH);
  assert.equal(proto.entityStatus.SHIELD_DISABLE, 30);
  assert.equal(proto.effectIds.LEVITATION, EFFECT_IDS_1201.LEVITATION);
  assert.equal(proto.effectIds.SLOW_FALLING, 28);
  assert.equal(proto.entityActions.LEAVE_BED, ENTITY_ACTION_1201.LEAVE_BED);
  assert.equal(proto.workstationSlots.smithing.totalSlots, 40);
  assert.equal(proto.workstationSlots.smithing.inventoryStart, 4);
  assert.equal(proto.workstationSlots.smithing.result, 3);
  assert.equal(proto.workstationSlots.player.offHand, WORKSTATION_SLOTS_1201.player.offHand);
  assert.equal(proto.dimensionDefaults.overworld.minY, DIMENSION_DEFAULTS_1201.overworld.minY);
  assert.equal(proto.dimensionDefaults.overworld.height, 384);
  assert.equal(proto.dimensionDefaults.the_nether.ultrawarm, true);
  assert.equal(proto.dimensionDefaults.the_end.bedWorks, false);
});

test('client packet transport helpers encapsulate channel access, ordering, and declined writes', () => {
  assert.equal(clientChannel(null), null);
  assert.equal(hasClientChannel(null), false);
  assert.equal(canWriteClientPacket({}), false);
  assert.equal(writeClientPacket({}, 'look', { yaw: 0 }), false);
  assert.equal(onClientPacket({}, 'collect', () => {}), false);
  assert.equal(offClientPacket({}, 'collect', () => {}), false);
  assert.equal(prependClientPacketListener({}, 'collect', () => {}), false);

  const client = new EventEmitter();
  const sent = [];
  let declineNext = false;
  client.write = (name, payload) => {
    if (declineNext) return false;
    sent.push({ name, payload });
    return true;
  };
  const bot = { _client: client };

  assert.equal(clientChannel(bot), client);
  assert.equal(hasClientChannel(bot), true);
  assert.equal(canWriteClientPacket(bot), true);
  assert.equal(writeClientPacket(bot, 'held_item_slot', { slotId: 2 }), true);
  assert.deepEqual(sent, [{ name: 'held_item_slot', payload: { slotId: 2 } }]);

  declineNext = true;
  assert.equal(writeClientPacket(bot, 'close_window', { windowId: 0 }), false);

  const order = [];
  const second = () => order.push('second');
  const first = () => order.push('first');
  assert.equal(onClientPacket(bot, 'damage_event', second), true);
  assert.equal(prependClientPacketListener(bot, 'damage_event', first), true);
  client.emit('damage_event', { entityId: 1 });
  assert.deepEqual(order, ['first', 'second']);

  assert.equal(offClientPacket(bot, 'damage_event', first), true);
  assert.equal(offClientPacket(bot, 'damage_event', second), true);
  order.length = 0;
  client.emit('damage_event', { entityId: 1 });
  assert.deepEqual(order, []);

  // Fallback for channels implementing removeListener/on without off/prependListener
  const fallbackEvents = [];
  const listeners = new Map();
  const minimalBot = {
    _client: {
      on: (ev, fn) => listeners.set(ev, fn),
      removeListener: (ev, fn) => {
        if (listeners.get(ev) === fn) listeners.delete(ev);
      },
    },
  };
  const fn = (v) => fallbackEvents.push(v);
  assert.equal(prependClientPacketListener(minimalBot, 'collect', fn), true);
  listeners.get('collect')?.('ok');
  assert.deepEqual(fallbackEvents, ['ok']);
  assert.equal(offClientPacket(minimalBot, 'collect', fn), true);
  assert.equal(listeners.has('collect'), false);
});

test('protocol 1.20.1 decoders handle 5-level NBT codecs, BigInt multi_block_change, smithing slots, and dimension traits', () => {
  const proto = getProtocolAdapter(763);
  const bt = (value) => ({ type: 'byte', value });
  const iv = (value) => ({ type: 'int', value });

  const codec = {
    value: {
      'minecraft:damage_type': {
        value: {
          value: {
            value: {
              value: [
                { id: { value: 1 }, name: { value: 'minecraft:player_attack' } },
                { id: { value: 2 }, name: { value: 'minecraft:arrow' } },
                { id: { value: 'bad' }, name: { value: 'minecraft:ignored' } },
              ],
            },
          },
        },
      },
      'minecraft:dimension_type': {
        value: {
          value: {
            value: {
              value: [
                {
                  name: { value: 'minecraft:overworld' },
                  element: { value: { ultrawarm: bt(0), bed_works: bt(1), respawn_anchor_works: bt(0), min_y: iv(-64), height: iv(384) } },
                },
                {
                  name: { value: 'minecraft:the_nether' },
                  element: { value: { ultrawarm: bt(1), bed_works: bt(0), respawn_anchor_works: bt(1) } },
                },
                {
                  name: { value: 'custom:skyworld' },
                  element: { value: { ultrawarm: bt(0), bed_works: bt(1), respawn_anchor_works: bt(0), min_y: iv(0), height: iv(320) } },
                },
              ],
            },
          },
        },
      },
    },
  };

  const dmgMap = proto.decodeDamageTypes(codec);
  assert.equal(dmgMap.get(1), 'player_attack');
  assert.equal(dmgMap.get(2), 'arrow');
  assert.equal(dmgMap.size, 2);

  const dimMap = proto.decodeDimensionTypes(codec);
  assert.deepEqual(dimMap.get('overworld'), { ultrawarm: false, bedWorks: true, respawnAnchorWorks: false, minY: -64, height: 384 });
  assert.deepEqual(dimMap.get('the_nether'), { ultrawarm: true, bedWorks: false, respawnAnchorWorks: true });
  assert.deepEqual(dimMap.get('custom:skyworld'), { ultrawarm: false, bedWorks: true, respawnAnchorWorks: false, minY: 0, height: 320 });

  assert.deepEqual(proto.resolveDimensionTraits('minecraft:the_nether', dimMap), {
    minY: 0,
    height: 256,
    ultrawarm: true,
    bedWorks: false,
    respawnAnchorWorks: true,
  });
  assert.deepEqual(proto.resolveDimensionTraits('custom:skyworld', dimMap), {
    minY: 0,
    height: 320,
    ultrawarm: false,
    bedWorks: true,
    respawnAnchorWorks: false,
  });
  assert.deepEqual(proto.resolveDimensionTraits('overworld', null, { minY: -128, height: 512 }), {
    minY: -128,
    height: 512,
    ultrawarm: false,
    bedWorks: true,
    respawnAnchorWorks: false,
  });

  // BigInt multi_block_change unpacking including negative chunk coords and >16-bit stateId
  const stateId = 70001;
  const lx = 5;
  const lz = 11;
  const ly = 3;
  const packed = (BigInt(stateId) << 12n) | (BigInt(lx) << 8n) | (BigInt(lz) << 4n) | BigInt(ly);
  const unpacked = proto.unpackMultiBlockRecords({ x: -2, y: 4, z: 3 }, [packed, 'not-a-bigint']);
  assert.deepEqual(unpacked, [{
    lx: 5,
    ly: 3,
    lz: 11,
    pos: { x: -27, y: 67, z: 59 },
    stateId: 70001,
  }]);

  // Full packet unpacking supports both BigInt and legacy fixture records
  const mixed = proto.unpackMultiBlockChange({
    chunkCoordinates: { x: 1, y: 2, z: -1 },
    records: [packed, { horizontalPos: (7 << 4) | 9, y: 40, blockId: 0 }],
  });
  assert.equal(mixed.length, 2);
  assert.deepEqual(mixed[0].pos, { x: 21, y: 35, z: -5 });
  assert.equal(mixed[0].stateId, 70001);
  assert.deepEqual(mixed[1].pos, { x: 23, y: 40, z: -7 });
  assert.equal(mixed[1].stateId, 0);

  // Smithing 39 -> 40 slot patch is idempotent
  const win = { id: 4, type: 'minecraft:smithing', slots: Array(39).fill(null), inventoryStart: 3, inventoryEnd: 39, hotbarStart: 30, craftingResultSlot: 2 };
  assert.equal(proto.patchSmithingWindow(win), true);
  assert.equal(win.slots.length, 40);
  assert.equal(win.inventoryStart, 4);
  assert.equal(win.inventoryEnd, 40);
  assert.equal(win.hotbarStart, 31);
  assert.equal(win.craftingResultSlot, 3);
  assert.equal(proto.patchSmithingWindow(win), false);

  assert.equal(proto.resolveEffectId(mcData, 'levitation'), 25);
  assert.equal(proto.resolveEffectId(null, 'slow_falling'), 28);
  assert.equal(proto.resolveEffectId(null, 'unknown_effect_xyz'), null);
});

test('block-write-policy uses typed piglin baby metadata (index 17, not 16 immune_to_zombification)', () => {
  // Index 16 on piglin is immune_to_zombification; adult piglin still guards chests/gold
  const immuneAdult = checkPiglinSensitivity({
    action: 'open_container',
    blockName: 'chest',
    pos: { x: 0, y: 64, z: 0 },
    nearbyEntities: [{ id: 10, name: 'piglin', position: { x: 4, y: 64, z: 0 }, metadata: { 16: true } }],
  });
  assert.equal(immuneAdult.allowed, false);
  assert.equal(immuneAdult.reason, 'piglin_guarded_container');

  // Index 17 on piglin is baby; baby piglins do NOT guard chests/gold
  const babyMeta17 = checkPiglinSensitivity({
    action: 'open_container',
    blockName: 'chest',
    pos: { x: 0, y: 64, z: 0 },
    nearbyEntities: [{ id: 11, name: 'piglin', position: { x: 4, y: 64, z: 0 }, metadata: { 17: true } }],
  });
  assert.equal(babyMeta17.allowed, true);

  const babyFlag = checkPiglinSensitivity({
    action: 'dig',
    blockName: 'gold_block',
    pos: { x: 0, y: 64, z: 0 },
    nearbyEntities: [{ id: 12, name: 'piglin', position: { x: 4, y: 64, z: 0 }, isBaby: true }],
  });
  assert.equal(babyFlag.allowed, true);
});

test('dismount-physics uses structural probing (native detection, version agnosticism, drift warning & trace relay)', () => {
  const realPhysicsPath = require.resolve('mineflayer/lib/plugins/physics.js');
  const realPhysicsSrc = readFileSync(realPhysicsPath, 'utf8');
  const mfRequire = createRequire(require.resolve('mineflayer/package.json'));
  const realPrismarineSrc = readFileSync(mfRequire.resolve('prismarine-physics'), 'utf8');

  // Version-agnostic structural probe succeeds even for hypothetical upgraded version string
  const probeUpgraded = probeMineflayerPhysicsSource(realPhysicsSrc, '4.45.0');
  assert.equal(probeUpgraded.status, 'patched');
  assert.deepEqual(probeUpgraded.missingAnchors, []);
  assert.deepEqual(probeUpgraded.ambiguousAnchors, []);

  // Native upstream dismount support cleanly skips patching
  const nativePhysicsProbe = probeMineflayerPhysicsSource(`${realPhysicsSrc}\nbot.on('dismount', () => { shouldUsePhysics = true })\n`, '4.45.0');
  assert.equal(nativePhysicsProbe.status, 'native');

  // Drifted upstream source reports explicit missing/ambiguous anchors
  const driftedPhysicsSrc = realPhysicsSrc.replace('  let shouldUsePhysics = false', '  let physicsActive = false');
  const driftedPhysicsProbe = probeMineflayerPhysicsSource(driftedPhysicsSrc, '5.0.0');
  assert.equal(driftedPhysicsProbe.status, 'drifted');
  assert.ok(driftedPhysicsProbe.missingAnchors.includes('shouldUsePhysicsDecl'));

  // Climbable physics structural probe: real source patches, native source skips, drifted reports missing anchors
  const realClimbProbe = probeClimbablePhysicsSource(realPrismarineSrc, '1.10.0');
  assert.equal(realClimbProbe.status, 'patched');

  const nativeClimbSrc = `
    function isOnLadder (world, pos) {
      const names = ['twisting_vines','twisting_vines_plant','weeping_vines','weeping_vines_plant','cave_vines','cave_vines_plant'];
      return Boolean(names.length);
    }
  `;
  assert.equal(probeClimbablePhysicsSource(nativeClimbSrc, '2.0.0').status, 'native');

  const driftedClimbProbe = probeClimbablePhysicsSource('function otherFn() {}', '2.0.0');
  assert.equal(driftedClimbProbe.status, 'drifted');
  assert.ok(driftedClimbProbe.missingAnchors.includes('isOnLadder'));
  assert.ok(driftedClimbProbe.missingAnchors.includes('scaffoldingDecl'));

  // Runtime createGuardedPhysicsPlugin on drifted source calls onWarning and emits protocol_drift on bot
  const warnings = [];
  const driftedPlugin = createGuardedPhysicsPlugin({
    source: driftedPhysicsSrc,
    version: '5.0.0',
    climbableSource: 'function renamedClimb() {}',
    climbableVersion: '2.0.0',
    skipCache: true,
    onWarning: (ev) => warnings.push(ev),
  });
  assert.ok(warnings.some((w) => w.kind === 'protocol_drift' && w.target === 'mineflayer_physics' && w.status === 'drifted'));
  assert.ok(warnings.some((w) => w.kind === 'protocol_drift' && w.target === 'prismarine_physics' && w.status === 'drifted'));

  // Verify createClimbablePhysics native path triggers zero warnings
  const nativeWarnings = [];
  createClimbablePhysics({
    source: nativeClimbSrc,
    version: '2.0.0',
    skipCache: true,
    onWarning: (ev) => nativeWarnings.push(ev),
  });
  assert.equal(nativeWarnings.length, 0);

  // Verify BotEventBridge relays bot 'protocol_drift' as FlightRecorder trace (cat:'protocol', level:'warn')
  const driver = createMineflayerDriver({ name: 'drift-test', host: '127.0.0.1', port: 25565, username: 'Bot' });
  const traces = [];
  driver.on('trace', (ev) => traces.push(ev));
  const bot = new EventEmitter();
  bot._client = new EventEmitter();
  bot._client.write = () => true;
  bot.version = '1.20.1';
  bot.entity = { id: 1, position: { x: 0, y: 64, z: 0 } };
  bot.entities = {};
  bot.game = { dimension: 'overworld', gameMode: 'survival' };
  const session = driver.eventBridge.resetSessionState({ bot, removers: [] }, 'connect');
  driver.session = session;
  driver.eventBridge.bind(session, bot);

  const botDrifts = [];
  bot.on('protocol_drift', (ev) => botDrifts.push(ev));
  // Calling driftedPlugin on a minimal mock bot (only checking emission; catch if upstream physics expects extra bot fields)
  try { driftedPlugin(bot, { physicsEnabled: false }); } catch { /* partial mock bot */ }
  assert.ok(botDrifts.length >= 1);
  const protoTrace = traces.find((t) => t.cat === 'protocol' && t.event === 'protocol_drift' && t.level === 'warn');
  assert.ok(protoTrace, 'Expected BotEventBridge to relay protocol_drift as cat=protocol level=warn trace');
  assert.equal(protoTrace.ok, false);
  assert.equal(protoTrace.detail?.kind, 'protocol_drift');

  // Verify installDismountFix listens and cleans up through protocol-adapter
  const dismountBot = new EventEmitter();
  dismountBot._client = new EventEmitter();
  const vehicle = { id: 99, passengers: [] };
  dismountBot.entity = { id: 1, vehicle };
  dismountBot.vehicle = vehicle;
  dismountBot.entities = { 99: vehicle };
  const dismounts = [];
  dismountBot.on('dismount', (v) => dismounts.push(v));
  const dispose = installDismountFix(dismountBot);
  dismountBot._client.emit('set_passengers', { entityId: 99, passengers: [] });
  assert.equal(dismounts.length, 1);
  assert.equal(dismountBot.vehicle, null);

  // After dispose, listeners are detached
  dismountBot.vehicle = vehicle;
  dismountBot.entity.vehicle = vehicle;
  dispose();
  dismountBot._client.emit('set_passengers', { entityId: 99, passengers: [] });
  assert.equal(dismounts.length, 1);

  // Default cached plugin succeeds cleanly on installed mineflayer
  createGuardedPhysicsPlugin();
  const status = getPhysicsProbeStatus();
  assert.equal(status.mineflayer?.status, 'patched');
  assert.equal(status.prismarine?.status, 'patched');
  assert.deepEqual(status.drifts, []);
});

test('static confinement: zero _client outside src/body/protocol/ and zero raw .metadata[N] in body/policy', () => {
  const bodyFiles = walkTsFiles(resolve(ROOT, 'src/body'));
  const clientViolations = [];
  for (const file of bodyFiles) {
    const rel = relative(ROOT, file).replaceAll('\\', '/');
    if (rel.startsWith('src/body/protocol/')) continue;
    const content = readFileSync(file, 'utf8');
    if (content.includes('_client')) {
      clientViolations.push(rel);
    }
  }
  assert.deepEqual(clientViolations, [], `Unexpected _client references outside src/body/protocol/: ${clientViolations.join(', ')}`);

  const metaFiles = [
    ...bodyFiles,
    ...walkTsFiles(resolve(ROOT, 'src/policy')),
  ];
  const rawMetaViolations = [];
  for (const file of metaFiles) {
    const rel = relative(ROOT, file).replaceAll('\\', '/');
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.startsWith('*') || line.startsWith('//')) continue;
      if (/\.metadata\s*\?\.\s*\[\s*\d+\s*\]|\.metadata\s*\[\s*\d+\s*\]/.test(line)) {
        rawMetaViolations.push(`${rel}:${i + 1}: ${line}`);
      }
    }
  }
  assert.deepEqual(rawMetaViolations, [], `Raw .metadata[N] accesses found:\n${rawMetaViolations.join('\n')}`);
});
