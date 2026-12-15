import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import minecraftData from 'minecraft-data';
import { BlockWritePolicy, OwnerRegistry } from '../../dist/policy/index.js';
import { BodyPort } from '../../dist/body/body-port-base.js';
import { TerrainView } from '../../dist/body/navigation/terrain.js';
import { authorizeCells, authorizeWriteCells } from '../../dist/body/v5/use/shared.js';
import { executeUse } from '../../dist/body/v5/use-executor.js';
import { quoteDig } from '../../dist/body/world/work-quote.js';
import { DaemonCore } from '../../dist/daemon/index.js';
import { ScriptRunner } from '../../dist/runner/index.js';

const MC_DATA = minecraftData('1.20.1');

function makeTempDir(t, prefix = 'gemini-ovo-pe-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeTerrain(blocksByKey) {
  return new TerrainView({
    blockAt(pos) {
      const k = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
      return blocksByKey.get(k) ?? 'air';
    },
  });
}

function makeFakeUseDriver(policy, blocksByKey, { dimension = 'overworld', wirePackets = [] } = {}) {
  const terrain = makeTerrain(blocksByKey);
  const bot = {
    game: { dimension, gameMode: 'survival' },
    entity: { position: { x: 5.5, y: 64, z: 5.5 }, height: 1.8, width: 0.6 },
    heldItem: null,
    currentWindow: null,
    inventory: { slots: [] },
    quickBarSlot: 0,
    entities: {},
    setControlState() {},
    _client: {
      write(name, data) { wirePackets.push({ name, data }); },
    },
  };
  return {
    epoch: 1,
    profile: { name: 'local' },
    blockPolicy: policy,
    navigationPort: { blockPolicy: policy, profile: 'local' },
    data: MC_DATA,
    session: { bot, dimension },
    ledger: { inventoryStateStale: false, item: () => null },
    isProtectedCell(pos, dim) {
      return policy.isProtected({ worldProfile: 'local', dimension: dim, pos });
    },
    rawBlock(pos) {
      const desc = terrain.at(pos);
      return { name: desc.name, stateId: desc.isAir ? 0 : 1, diggable: desc.diggable, hardness: desc.hardness };
    },
    _rawTerrain() { return terrain; },
    terrain() { return terrain; },
    operation(_ctx, fn) {
      return Promise.resolve(fn({
        bot,
        epoch: 1,
        isReflex: false,
        signal: new AbortController().signal,
        guard() {},
      }));
    },
  };
}

test('Real use & dig policy guards enforce confirmed protection zones on inside/boundary/outside and preserve local hard bans', async () => {
  const policy = new BlockWritePolicy();
  policy.addProtectedRegion({
    id: 'local-ban',
    worldProfile: 'local',
    dimension: 'overworld',
    min: { x: 2, y: 63, z: 2 },
    max: { x: 3, y: 65, z: 3 },
  });
  policy.setWorldScope({ worldKey: 'local.seed-0123456789abcdef', verified: true });
  policy.setWorldProtectionZones([
    {
      id: 'home-1',
      worldKey: 'local.seed-0123456789abcdef',
      dimension: 'overworld',
      label: '家',
      min: { x: 0, y: 62, z: 0 },
      max: { x: 10, y: 70, z: 10 },
    },
  ]);

  const blocks = new Map([
    ['5,64,5', 'oak_door'],
    ['2,64,2', 'oak_door'],
    ['6,64,5', 'lever'],
    ['10,64,5', 'stone_button'],
    ['11,64,5', 'lever'],
    ['5,64,6', 'stone'],
    ['10,64,6', 'stone'],
    ['11,64,6', 'stone'],
    ['11,63,7', 'dirt'],
  ]);
  const wirePackets = [];
  const driver = makeFakeUseDriver(policy, blocks, { wirePackets });
  const terrain = driver._rawTerrain();

  // 1. Inside confirmed zone: wooden door allowed via real executeUse / authorizeCells; local-ban door denied
  assert.equal(
    authorizeCells(driver, policy, 'local', 'overworld', [{ x: 5, y: 64, z: 5 }], { bufferRadius: 1, terrain }),
    null,
  );
  const bannedDoor = authorizeCells(driver, policy, 'local', 'overworld', [{ x: 2, y: 64, z: 2 }], { bufferRadius: 1, terrain });
  assert.equal(bannedDoor?.reason, 'protected_region');

  // 2. Inside & on-boundary mechanisms (lever, button) denied via real executeUse with zero wire packets sent
  const leverRes = await executeUse(driver, { via: 'block', aim: { pos: { x: 6, y: 64, z: 5 } }, want: { block: 'lever', props: { powered: true } } });
  assert.equal(leverRes.status, 'blocked');
  assert.equal(leverRes.dispatch, 'notSent');
  assert.equal(leverRes.reason, 'protected_region');

  const boundaryBtnRes = await executeUse(driver, { via: 'block', aim: { pos: { x: 10, y: 64, z: 5 } }, want: { block: 'stone_button', props: { powered: true } } });
  assert.equal(boundaryBtnRes.status, 'blocked');
  assert.equal(boundaryBtnRes.dispatch, 'notSent');
  assert.equal(boundaryBtnRes.reason, 'protected_region');
  assert.equal(wirePackets.length, 0);

  // 3. Inside & on-boundary placement blocked via authorizeWriteCells; outside (x=11) allowed
  const insidePlace = authorizeWriteCells(driver, policy, 'local', 'overworld', terrain, [{ x: 5, y: 65, z: 5 }], { action: 'place' });
  assert.equal(insidePlace?.reason, 'protected_region');
  const boundaryPlace = authorizeWriteCells(driver, policy, 'local', 'overworld', terrain, [{ x: 10, y: 65, z: 5 }], { action: 'place' });
  assert.equal(boundaryPlace?.reason, 'protected_region');
  const outsidePlace = authorizeWriteCells(driver, policy, 'local', 'overworld', terrain, [{ x: 11, y: 65, z: 5 }], { action: 'place' });
  assert.equal(outsidePlace, null);
  const outsideLever = authorizeCells(driver, policy, 'local', 'overworld', [{ x: 11, y: 64, z: 5 }], { bufferRadius: 1, terrain });
  assert.equal(outsideLever, null);

  // 4. Real quoteDig denies inside & boundary stone, allows outside stone
  const pose = { feet: { x: 11.5, y: 64, z: 7.5 }, eye: { x: 11.5, y: 65.62, z: 7.5 }, width: 0.6, height: 1.8, eyeHeight: 1.62 };
  const toolCtx = { items: [{ name: 'iron_pickaxe', count: 1, slot: 36 }], held: { name: 'iron_pickaxe', count: 1, slot: 36 } };
  const digInside = quoteDig(terrain, pose, { x: 5, y: 64, z: 6 }, toolCtx, { worldProfile: 'local', dimension: 'overworld', blockPolicy: policy });
  assert.equal(digInside.ok, false);
  assert.equal(digInside.reason, 'policy_denied');
  const digBoundary = quoteDig(terrain, pose, { x: 10, y: 64, z: 6 }, toolCtx, { worldProfile: 'local', dimension: 'overworld', blockPolicy: policy });
  assert.equal(digBoundary.ok, false);
  assert.equal(digBoundary.reason, 'policy_denied');
  const digOutside = quoteDig(terrain, pose, { x: 11, y: 64, z: 6 }, toolCtx, { worldProfile: 'local', dimension: 'overworld', blockPolicy: policy });
  assert.equal(digOutside.ok, true);
});

test('ScriptRunner temporary script & normal dig/place/mechanism calls respect owner-confirmed protection zone', async (t) => {
  const dir = makeTempDir(t);
  const policy = new BlockWritePolicy();
  const blocks = new Map([
    ['5,64,5', 'stone'],
    ['10,64,5', 'stone'],
    ['11,64,5', 'stone'],
    ['6,64,5', 'lever'],
  ]);
  const mutations = [];

  class ScriptBody extends BodyPort {
    constructor() {
      super({ blockPolicy: policy });
      this.profile = 'local';
      this.dim = 'overworld';
      this.seedHex = '0123456789abcdef';
    }
    async connect(profile, epoch) { this.profile = profile; this.setEpoch(epoch); }
    async waitForSpawn() {}
    async disconnect() {}
    stopControls() { return true; }
    dimension() { return this.dim; }
    getWorldFingerprint() { return this.seedHex; }
    blockAt(pos) { return blocks.get(`${pos.x},${pos.y},${pos.z}`) ?? 'air'; }
    snapshot() { return { pos: { x: 5, y: 64, z: 5 }, dimension: this.dim, health: 20, food: 20, inventory: { cobblestone: 16 }, entities: [] }; }
    chat() {}
    async execute(cap, args) {
      if (cap === 'mc.dig') {
        const pos = args.pos;
        const v = this.blockPolicy.checkWrite({ action: 'dig', worldProfile: this.profile, dimension: this.dim, pos, isTargetEmpty: false });
        if (!v.allowed) return { status: 'blocked', dispatch: 'notSent', effects: 'confirmed', reason: 'protected_region', message: v.reason };
        mutations.push({ cap, pos });
        return { status: 'ok', effects: 'confirmed', dug: true, pos };
      }
      if (cap === 'mc.use') {
        const pos = args.aim?.pos;
        const isPlace = Boolean(args.want?.block && !args.want?.props);
        if (isPlace) {
          const v = this.blockPolicy.checkWrite({ action: 'place', worldProfile: this.profile, dimension: this.dim, pos, isTargetEmpty: true });
          if (!v.allowed) return { status: 'blocked', dispatch: 'notSent', effects: 'confirmed', reason: 'protected_region', message: v.reason };
        } else {
          const blockName = this.blockAt(pos);
          const v = this.blockPolicy.checkUse({ worldProfile: this.profile, dimension: this.dim, pos, blockName });
          if (!v.allowed) return { status: 'blocked', dispatch: 'notSent', effects: 'confirmed', reason: 'protected_region', message: v.reason };
        }
        mutations.push({ cap, pos });
        return { status: 'ok', effects: 'confirmed', pos };
      }
      return { status: 'ok', effects: 'confirmed' };
    }
  }

  const body = new ScriptBody();
  const owners = new OwnerRegistry({ owners: ['Alice'], authMode: 'offline' });
  const core = new DaemonCore({ body, owners, memoryDir: dir, ambientChat: false });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  // Propose and confirm protection zone [0..10, 62..70, 0..10]
  const prop = await core.call('memory', {
    action: 'protection',
    op: 'propose',
    player: 'Alice',
    meta: { cornerA: { x: 0, y: 62, z: 0 }, cornerB: { x: 10, y: 70, z: 10 } },
  });
  assert.equal(prop.status, 'pending');
  body.emit('chat', { epoch: core.epoch, name: 'Alice', text: '确认' });

  // Run a real temporary script through ScriptRunner attempting dig, place, and lever toggle inside/boundary/outside
  const runner = new ScriptRunner();
  t.after(() => runner.close());
  const dispatch = async (cap, args) => body.execute(cap, args);
  const job = runner.start(`
    const rInsideDig = await mc.dig({ pos: { x: 5, y: 64, z: 5 } });
    const rBoundDig = await mc.dig({ pos: { x: 10, y: 64, z: 5 } });
    const rInsidePlace = await mc.use({ via: 'block', aim: { pos: { x: 5, y: 65, z: 5 } }, want: { block: 'cobblestone' } });
    const rInsideLever = await mc.use({ via: 'block', aim: { pos: { x: 6, y: 64, z: 5 } }, want: { block: 'lever', props: { powered: true } } });
    const rOutsideDig = await mc.dig({ pos: { x: 11, y: 64, z: 5 } });
    const rOutsidePlace = await mc.use({ via: 'block', aim: { pos: { x: 11, y: 65, z: 5 } }, want: { block: 'cobblestone' } });
    return { rInsideDig, rBoundDig, rInsidePlace, rInsideLever, rOutsideDig, rOutsidePlace };
  `, dispatch);
  const receipt = await job.done;
  assert.equal(receipt.state, 'ok');
  const out = receipt.returned;
  assert.equal(out.rInsideDig.reason, 'protected_region');
  assert.equal(out.rBoundDig.reason, 'protected_region');
  assert.equal(out.rInsidePlace.reason, 'protected_region');
  assert.equal(out.rInsideLever.reason, 'protected_region');
  assert.equal(out.rOutsideDig.status, 'ok');
  assert.equal(out.rOutsidePlace.status, 'ok');
  assert.equal(mutations.length, 2);
});
