import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ERROR_CODES as E } from '../../dist/contracts/index.js';
import { BlockWritePolicy } from '../../dist/policy/index.js';
import {
  DEFAULT_LOCAL_PROFILE,
  MC_1201_PROTOCOL_VERSION,
  discoverLocalLanPort,
  loadProfiles,
  parseLanAnnouncement,
  probeMcServerStatus,
  resolveProfileEndpoint,
  startDefaultUdpLanListener,
  validateProfile,
} from '../../dist/daemon/index.js';

test('home is a finite point and defensive edits default to zero',()=>{
  const defaults=validateProfile('local',{});
  assert.equal(defaults.home,null);
  assert.equal(defaults.defensiveEditAllowance,0);
  const home={ x:4.5,y:70,z:-3.75 };
  assert.deepEqual(validateProfile('local',{ home }).home,home);
  const profile=validateProfile('local',{ home:{...home,dimension:' the_nether '},defensiveEditAllowance:3 });
  assert.deepEqual(profile.home,{...home,dimension:'the_nether'});
  assert.equal(profile.defensiveEditAllowance,3);
  for (const value of ['home',{...home,x:Infinity},{...home,y:'70'},{...home,z:NaN},{x:4,y:70},{...home,dimension:' '}]) {
    assert.throws(()=>validateProfile('local',{home:value}),{code:E.BAD_ARGUMENT});
  }
  for (const value of [-1,0.5,'2',null,Infinity]) {
    assert.throws(()=>validateProfile('local',{defensiveEditAllowance:value}),{code:E.BAD_ARGUMENT});
  }
});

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

async function startMockSlpServer(t, payload) {
  const server = createServer((socket) => {
    socket.on('data', () => {
      const jsonBuf = Buffer.from(JSON.stringify(payload), 'utf8');
      const body = Buffer.concat([encodeVarInt(0x00), encodeVarInt(jsonBuf.length), jsonBuf]);
      const frame = Buffer.concat([encodeVarInt(body.length), body]);
      socket.end(frame);
    });
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  t.after(() => new Promise((resolveClose) => server.close(() => resolveClose())));
  return server.address().port;
}

test('loadProfiles creates default local profile in isolated path and validates schemas', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gemini-ovo-prof-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'profiles.json');

  const loaded = await loadProfiles({ path, createIfMissing: true });
  assert.equal(loaded.defaultProfile, 'local');
  const local = loaded.profiles.get('local');
  assert.deepEqual(local.owners, DEFAULT_LOCAL_PROFILE.owners);
  assert.equal(local.port, 'auto-lan');
  assert.equal(local.fallbackPort, 25565);
  assert.equal(local.autoDefend, true);
  assert.equal(DEFAULT_LOCAL_PROFILE.autoDefend, true);
  assert.equal(local.writePolicy.requireAuthorizedZones, false);

  assert.equal(validateProfile('defendDefault', {}).autoDefend, true);
  assert.equal(validateProfile('defendOff', { autoDefend: false }).autoDefend, false);
  assert.equal(validateProfile('defendOn', { autoDefend: true }).autoDefend, true);

  assert.throws(() => validateProfile('badHost', { host: 'example.com', port: 'auto-lan' }), { code: E.BAD_ARGUMENT });
  assert.throws(() => validateProfile('badName', { username: 'bad name!' }), { code: E.BAD_ARGUMENT });
  assert.throws(() => validateProfile('badPort', { port: 70000 }), { code: E.BAD_ARGUMENT });
  assert.throws(() => validateProfile('badCheat', { cheatShortcuts: 'yes' }), { code: E.BAD_ARGUMENT });
  assert.throws(() => validateProfile('badAutoDefendStr', { autoDefend: 'yes' }), { code: E.BAD_ARGUMENT });
  assert.throws(() => validateProfile('badAutoDefendNum', { autoDefend: 123 }), { code: E.BAD_ARGUMENT });

  const malformed = join(dir, 'bad.json');
  await writeFile(malformed, '{not json', 'utf8');
  await assert.rejects(loadProfiles({ path: malformed, createIfMissing: false }), { code: E.BAD_ARGUMENT });
});

test('BlockWritePolicy requireAuthorizedZones switch gates unconfigured writes cleanly', () => {
  const openPolicy = new BlockWritePolicy({ requireAuthorizedZones: false });
  assert.equal(
    openPolicy.checkWrite({
      action: 'dig',
      worldProfile: 'local',
      dimension: 'overworld',
      pos: { x: 1, y: 64, z: 1 },
    }).allowed,
    true
  );

  const strictPolicy = new BlockWritePolicy({ requireAuthorizedZones: true });
  const denied = strictPolicy.checkWrite({
    action: 'dig',
    worldProfile: 'local',
    dimension: 'overworld',
    pos: { x: 1, y: 64, z: 1 },
  });
  assert.equal(denied.allowed, false);
  assert.equal(denied.code, E.POLICY_DENIED);
});

test('probeMcServerStatus and discoverLocalLanPort accept protocol 763, reject non-1.20.1, and guard ambiguity', async (t) => {
  assert.deepEqual(parseLanAnnouncement('[MOTD]World 1[/MOTD][AD]51234[/AD]'), {
    port: 51234,
    motd: 'World 1',
  });
  assert.equal(parseLanAnnouncement('[AD]80[/AD]'), null);

  const port763 = await startMockSlpServer(t, {
    version: { name: '1.20.1', protocol: MC_1201_PROTOCOL_VERSION },
    description: { text: 'ZSHqwert LAN World' },
  });
  const port765 = await startMockSlpServer(t, {
    version: { name: '1.20.4', protocol: 765 },
    description: 'Wrong version',
  });
  const second763 = await startMockSlpServer(t, {
    version: { name: '1.20.1', protocol: MC_1201_PROTOCOL_VERSION },
    description: 'Second LAN World',
  });

  const okProbe = await probeMcServerStatus({ host: '127.0.0.1', port: port763 });
  assert.equal(okProbe.ok, true);
  assert.equal(okProbe.protocol, 763);
  assert.equal(okProbe.motd, 'ZSHqwert LAN World');

  await assert.rejects(
    discoverLocalLanPort({
      fallbackPort: port765,
      timeoutMs: 250,
      udpListener: () => ({ ready: Promise.resolve(false), close() {} }),
    }),
    { code: E.NOT_CONNECTED }
  );

  // Single 1.20.1 world found via UDP announcement (and remote non-local IP announcements ignored).
  let closed = false;
  const discovered = await discoverLocalLanPort({
    fallbackPort: port765,
    timeoutMs: 120,
    udpListener: (emitAnnouncement) => {
      queueMicrotask(() => {
        emitAnnouncement(`[MOTD]Remote[/MOTD][AD]${second763}[/AD]`, '203.0.113.10');
        emitAnnouncement(`[MOTD]LocalWorld[/MOTD][AD]${port763}[/AD]`, '127.0.0.1');
      });
      return { ready: Promise.resolve(true), close() { closed = true; } };
    },
  });
  assert.equal(closed, true);
  assert.equal(discovered.port, port763);
  assert.equal(discovered.source, 'lan-udp');

  // Ambiguous two local 1.20.1 ports fail loudly instead of guessing.
  await assert.rejects(
    resolveProfileEndpoint(validateProfile('local', { port: 'auto-lan', fallbackPort: port763 }), {
      discover: (opts) =>
        discoverLocalLanPort({
          ...opts,
          timeoutMs: 120,
          udpListener: (emitAnnouncement) => {
            queueMicrotask(() => emitAnnouncement(`[MOTD]Second[/MOTD][AD]${second763}[/AD]`, '127.0.0.1'));
            return { ready: Promise.resolve(true), close() {} };
          },
        }),
    }),
    { code: E.BAD_ARGUMENT }
  );
});

test('validateBoxEntry requires boolean allowDig and allowPlace', () => {
  const baseBox = {
    id: 'build',
    dimension: 'overworld',
    min: { x: 0, y: 64, z: 0 },
    max: { x: 4, y: 68, z: 4 },
  };
  assert.throws(
    () => validateProfile('badDigStr', { writePolicy: { authorizedZones: [{ ...baseBox, allowDig: 'false' }] } }),
    { code: E.BAD_ARGUMENT }
  );
  assert.throws(
    () => validateProfile('badPlaceStr', { writePolicy: { authorizedZones: [{ ...baseBox, allowPlace: 'false' }] } }),
    { code: E.BAD_ARGUMENT }
  );
  assert.throws(
    () => validateProfile('badDigNum', { writePolicy: { authorizedZones: [{ ...baseBox, allowDig: 0 }] } }),
    { code: E.BAD_ARGUMENT }
  );

  const valid = validateProfile('okZones', {
    writePolicy: { authorizedZones: [{ ...baseBox, allowDig: true, allowPlace: false }] },
  });
  assert.equal(valid.writePolicy.authorizedZones[0].allowDig, true);
  assert.equal(valid.writePolicy.authorizedZones[0].allowPlace, false);
});

test('probeMcServerStatus rejects non-positive, >256KB packet length, negative strLen, and >512KB buffers', async (t) => {
  async function startRawSlpServer(bytes) {
    const server = createServer((socket) => {
      socket.on('error', () => {});
      socket.once('data', () => socket.write(bytes));
    });
    await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    t.after(() => new Promise((resolveClose) => server.close(() => resolveClose())));
    return server.address().port;
  }

  const zeroLenPort = await startRawSlpServer(Buffer.from([0x00]));
  const negLenPort = await startRawSlpServer(Buffer.from([0x80, 0x80, 0x80, 0x80, 0x08]));
  const hugeLenPort = await startRawSlpServer(encodeVarInt(256 * 1024 + 1));

  const negStrBody = Buffer.concat([encodeVarInt(0x00), Buffer.from([0x80, 0x80, 0x80, 0x80, 0x08])]);
  const negStrPort = await startRawSlpServer(Buffer.concat([encodeVarInt(negStrBody.length), negStrBody]));

  // Valid packet header (200KB) followed by >512KB payload overflow across chunks.
  const overflowPort = await startRawSlpServer(Buffer.concat([encodeVarInt(200 * 1024), Buffer.alloc(512 * 1024 + 16)]));

  for (const port of [zeroLenPort, negLenPort, hugeLenPort, negStrPort, overflowPort]) {
    const res = await probeMcServerStatus({ host: '127.0.0.1', port, timeoutMs: 500 });
    assert.equal(res.ok, false, `Expected SLP failure for port ${port}, got ${JSON.stringify(res)}`);
    assert.notEqual(res.error, 'Timed out');
  }
});

test('startDefaultUdpLanListener joins each non-internal IPv4 NIC and falls back to default membership when zero NIC joins succeed', async () => {
  function makeMockSocket(failingIps = new Set()) {
    const sock = new EventEmitter();
    sock.memberships = [];
    sock.closed = false;
    sock.bind = (_port, _host, cb) => queueMicrotask(cb);
    sock.addMembership = (group, iface) => {
      if (failingIps.has(iface)) throw new Error('ENODEV');
      sock.memberships.push([group, iface ?? null]);
    };
    sock.close = () => { sock.closed = true; };
    return sock;
  }

  const interfaces = {
    lo: [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
    eth0: [{ family: 'IPv4', address: '192.168.1.50', internal: false }],
    vpn0: [{ family: 'IPv4', address: '10.8.0.2', internal: false }],
    v6: [{ family: 'IPv6', address: 'fe80::1', internal: false }],
  };

  // Partial NIC failure is ignored and succeeds without wildcard fallback.
  const sock1 = makeMockSocket(new Set(['10.8.0.2']));
  const l1 = startDefaultUdpLanListener(() => {}, { createUdpSocket: () => sock1, interfaces });
  assert.equal(await l1.ready, true);
  assert.deepEqual(sock1.memberships, [['224.0.2.60', '192.168.1.50']]);
  l1.close();

  // Zero NIC joins succeeding triggers default addMembership('224.0.2.60').
  const sock2 = makeMockSocket(new Set(['192.168.1.50', '10.8.0.2']));
  const l2 = startDefaultUdpLanListener(() => {}, { createUdpSocket: () => sock2, interfaces });
  assert.equal(await l2.ready, true);
  assert.deepEqual(sock2.memberships, [['224.0.2.60', null]]);
  l2.close();

  // If even fallback throws, ready resolves false cleanly.
  const sock3 = makeMockSocket(new Set(['192.168.1.50', '10.8.0.2', undefined]));
  const l3 = startDefaultUdpLanListener(() => {}, { createUdpSocket: () => sock3, interfaces });
  assert.equal(await l3.ready, false);
  l3.close();
});

test('validateProfile and loadProfiles support optional baseAnchor, allowAutoDrop, and keepItems with backward-compatible defaults', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gemini-ovo-prof-v4-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Default local profile persists allowAutoDrop: true, keepItems: [], baseAnchor: null
  const freshPath = join(dir, 'fresh.json');
  const fresh = await loadProfiles({ path: freshPath, createIfMissing: true });
  const freshLocal = fresh.profiles.get('local');
  assert.equal(freshLocal.allowAutoDrop, true);
  assert.deepEqual(freshLocal.keepItems, []);
  assert.equal(freshLocal.baseAnchor, null);

  // 2. Legacy profile JSON omitting V4 fields loads cleanly with backward-compatible defaults
  const legacyPath = join(dir, 'legacy.json');
  await writeFile(
    legacyPath,
    JSON.stringify({
      schemaVersion: 1,
      defaultProfile: 'legacy',
      profiles: {
        legacy: {
          host: '127.0.0.1',
          port: 25565,
          owners: ['ZSHqwert'],
        },
      },
    }),
    'utf8'
  );
  const legacyLoaded = await loadProfiles({ path: legacyPath, createIfMissing: false });
  const legacyProf = legacyLoaded.profiles.get('legacy');
  assert.equal(legacyProf.allowAutoDrop, true);
  assert.deepEqual(legacyProf.keepItems, []);
  assert.equal(legacyProf.baseAnchor, null);

  // 3. Explicit baseAnchor, allowAutoDrop: false, ownerAck: false, and keepItems are validated and normalized
  const configured = validateProfile('home', {
    allowAutoDrop: false,
    ownerAck: false,
    keepItems: [' water_bucket ', 'torch', 'torch'],
    baseAnchor: { x: 100, y: 64, z: -40 },
  });
  assert.equal(configured.allowAutoDrop, false);
  assert.equal(configured.ownerAck, false);
  assert.deepEqual(configured.keepItems, ['water_bucket', 'torch']);
  assert.deepEqual(configured.baseAnchor, { x: 100, y: 64, z: -40, dimension: 'overworld', radius: 24 });

  const netherAnchor = validateProfile('nether', {
    baseAnchor: { x: -12.5, y: 70, z: 88.5, dimension: 'the_nether', radius: 16 },
  });
  assert.deepEqual(netherAnchor.baseAnchor, { x: -12.5, y: 70, z: 88.5, dimension: 'the_nether', radius: 16 });
  assert.equal(validateProfile('nullAnchor', { baseAnchor: null }).baseAnchor, null);

  // 4. Invalid V4/V5 config fields fail loudly with BAD_ARGUMENT
  assert.throws(() => validateProfile('badOwnerAck', { ownerAck: 'no' }), { code: E.BAD_ARGUMENT });
  assert.throws(() => validateProfile('badAutoDrop', { allowAutoDrop: 'false' }), { code: E.BAD_ARGUMENT });
  assert.throws(() => validateProfile('badKeepType', { keepItems: 'torch' }), { code: E.BAD_ARGUMENT });
  assert.throws(() => validateProfile('badKeepEmpty', { keepItems: ['  '] }), { code: E.BAD_ARGUMENT });
  assert.throws(() => validateProfile('badKeepNum', { keepItems: [123] }), { code: E.BAD_ARGUMENT });
  assert.throws(() => validateProfile('badAnchorType', { baseAnchor: [1, 2, 3] }), { code: E.BAD_ARGUMENT });
  assert.throws(() => validateProfile('badAnchorCoord', { baseAnchor: { x: '0', y: 64, z: 0 } }), { code: E.BAD_ARGUMENT });
  assert.throws(() => validateProfile('badAnchorDim', { baseAnchor: { x: 0, y: 64, z: 0, dimension: '' } }), { code: E.BAD_ARGUMENT });
  assert.throws(() => validateProfile('badAnchorRadius', { baseAnchor: { x: 0, y: 64, z: 0, radius: 0 } }), { code: E.BAD_ARGUMENT });
});

test('validateProfile preserves optional boolean fallWaterReflex and ambientChat while rejecting non-booleans', () => {
  const omitted = validateProfile('omittedOptFlags', {});
  assert.equal('fallWaterReflex' in omitted, false);
  assert.equal('ambientChat' in omitted, false);
  assert.equal('fallWaterReflex' in DEFAULT_LOCAL_PROFILE, false);
  assert.equal('ambientChat' in DEFAULT_LOCAL_PROFILE, false);

  const enabled = validateProfile('enabledOptFlags', { fallWaterReflex: true, ambientChat: true });
  assert.equal(enabled.fallWaterReflex, true);
  assert.equal(enabled.ambientChat, true);

  const disabled = validateProfile('disabledOptFlags', { fallWaterReflex: false, ambientChat: false });
  assert.equal(disabled.fallWaterReflex, false);
  assert.equal(disabled.ambientChat, false);

  for (const badVal of ['true', 'false', 1, 0, null, {}, []]) {
    assert.throws(() => validateProfile('badFallWater', { fallWaterReflex: badVal }), { code: E.BAD_ARGUMENT });
    assert.throws(() => validateProfile('badAmbientChat', { ambientChat: badVal }), { code: E.BAD_ARGUMENT });
  }
});
