import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import minecraftData from 'minecraft-data';
import BlockFactory from 'prismarine-block';
import { Physics, PlayerState } from 'prismarine-physics';
import { Vec3 } from 'vec3';
import { AutonomyStack, AUTONOMY_TIERS as T } from '../../dist/body/autonomy-stack.js';
import { CombatEncounter } from '../../dist/body/combat/encounter.js';
import { ProjectileShotTracker } from '../../dist/body/combat/projectile-763.js';
import { NavigationEngine } from '../../dist/body/navigation/engine.js';
import { TerrainView } from '../../dist/body/navigation/terrain.js';
import { WorldGeometry } from '../../dist/body/navigation/work-geometry.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';
import { computeArmorAndToughness, DamageWindowTracker } from '../../dist/body/world-query/threat-sample.js';
import { ERROR_CODES } from '../../dist/contracts/index.js';
import { CommandPolicy } from '../../dist/policy/index.js';
import {
  OWNER,
  ProtocolWorld,
  ciScale,
  data as wireData,
  formatFailureDiagnostics,
  openMcpFixture,
  point as p,
  protocolStack,
  stderrStress,
  until,
  withFailureTimeline,
} from './fixtures/protocol-763-server.js';
import {
  drownAndRespawn,
  replayAir,
  replayClock,
  replayHealth,
  replayPosition,
  replayWading,
  shallowPool,
} from './fixtures/replay-scenarios.js';

// --- Combat Archetypes (from combat-archetypes.test.js) ---

const VERSION = '1.20.1';
const data = minecraftData(VERSION);
const Block = BlockFactory(VERSION);
const v = (x, z, y = 64) => new Vec3(x, y, z);
const vDist = (a, b) => a.distanceTo(b);
const angle = (yaw) => new Vec3(-Math.sin(yaw), 0, -Math.cos(yaw));
const norm = (vec, n = 1) => (vec.norm() ? vec.scaled(n / vec.norm()) : vec);
const tickMs = 50;
const armorSlots = { head: 5, torso: 6, legs: 7, feet: 8 };
const ironArmor = { head: 'iron_helmet', torso: 'iron_chestplate', legs: 'iron_leggings', feet: 'iron_boots' };
const slotItem = (name, slot, count = 1) => ({ name, slot, count });
const meleeStats = {
  diamond_sword: { damage: 7, rechargeTicks: 13 },
  stone_sword: { damage: 5, rechargeTicks: 13 },
  bare: { damage: 1, rechargeTicks: 5 },
};

const mobs = {
  creeper:     { hp: 20, speed: 0.105 },
  skeleton:    { hp: 20, speed: 0.105, projectile: 'arrow', ranged: 14, windup: 20, interval: 30 },
  stray:       { hp: 20, speed: 0.105, projectile: 'arrow', ranged: 14, windup: 20, interval: 30 },
  pillager:    { hp: 24, speed: 0.12, projectile: 'arrow', ranged: 12, windup: 25, interval: 30 },
  drowned:     { hp: 20, speed: 0.095, armor: 2, hit: 3 },
  trident:     { hp: 20, speed: 0.095, armor: 2, projectile: 'trident', ranged: 10, windup: 12, interval: 40 },
  zombie:      { hp: 20, speed: 0.115, armor: 2, hit: 3 },
  husk:        { hp: 20, speed: 0.115, armor: 2, hit: 3 },
  spider:      { hp: 16, speed: 0.145, hit: 2, climb: true },
  cave_spider: { hp: 12, speed: 0.14, hit: 2, climb: true, poison: true },
  witch:       { hp: 26, speed: 0.105, projectile: 'potion', ranged: 9, windup: 10, interval: 55 },
  slime:       { hp: 16, speed: 0.16, hit: 4, size: 4 },
  magma_cube:  { hp: 4, speed: 0.14, hit: 4, size: 2, armor: 6 },
  phantom:     { hp: 20, speed: 0.29, hit: 6 },
  enderman:    { hp: 40, speed: 0.19, hit: 7 },
  piglin:      { hp: 16, speed: 0.13, hit: 5 },
};

function scene(shape) {
  const floor = (x, z) => {
    if (shape === 'ridge' && (z >= 1 && (x >= 0 || z >= 6))) return 53;
    if (shape === 'island' && (x !== 0 || (z !== 0 && z !== -3))) return 53;
    if (shape === 'shore' && z >= 1) return 59;
    return 63;
  };
  const getBlock = (q) => {
    const x = Math.floor(q.x), y = Math.floor(q.y), z = Math.floor(q.z);
    const ground = floor(x, z);
    const masonry = (shape === 'doorway' && z === 2 && x !== 0 && Math.abs(x) <= 4) ||
      (shape === 'choke' && x !== 0 && z >= -5 && z <= 4) ||
      (shape === 'cave' && ((Math.abs(x) > 1 && z < 2) || (z === 2 && x !== 0 && Math.abs(x) <= 4)));
    const wall = y >= 64 && ((masonry && y <= 66) || (shape === 'cover' && x === -1 && z === -3 && y <= 65));
    const name = wall || y <= ground ? 'stone' : shape === 'shore' && ground === 59 && y < 64 ? 'water' : 'air';
    const b = Block.fromStateId(data.blocksByName[name].defaultState, 0);
    b.position = new Vec3(x, y, z);
    return b;
  };
  return { floor, getBlock, terrain: new TerrainView({ rawBlock: getBlock }, data).cached() };
}

const combatCases = [
  ['Creeper calm / flat', 'flat', [['creeper', 0.5, -3.1]]],
  ['Creeper fusing / flat', 'flat', [['creeper', 0.5, -1.95, { fuse: 9 }]]],
  ['Creeper powered / flat', 'flat', [['creeper', 0.5, -2.1, { powered: true }]]],
  ['Creeper calm / ridge', 'ridge', [['creeper', 0.5, -2.6]]],
  ['Creeper fusing / ridge', 'ridge', [['creeper', 0.5, -2, { fuse: 8 }]]],
  ['Creeper powered / ridge', 'ridge', [['creeper', 0.5, -2, { powered: true, fuse: 10 }]], { blockBlast: true }],
  ['Creeper ignited / no exit', 'island', [['creeper', 0.5, -2.5, { powered: true, ignited: true, fuse: 26 }]], { warmShield: true }],
  ['Skeleton / clear', 'flat', [['skeleton', 0.5, -6.5]]],
  ['Skeleton / inbound', 'flat', [['skeleton', 0.5, -9, { inbound: true }]]],
  ['Stray', 'flat', [['stray', 5.5, -3]]],
  ['Pillager / clear', 'cover', [['pillager', 0.5, -7]]],
  ['Pillager / inbound', 'flat', [['pillager', 0.5, -9, { inbound: true }]]],
  ['Trident drowned / clear', 'shore', [['trident', -4, 1.3, { y: 63.5 }]]],
  ['Trident drowned / inbound', 'shore', [['trident', -9, 1.8, { y: 63.7, inbound: true }]]],
  ['Zombie', 'flat', [['zombie', 0.5, -4.4]]],
  ['Husk', 'flat', [['husk', 4.4, 0.5]]],
  ['Spider / drop-in', 'flat', [['spider', 1, -4, { y: 65.5 }]]],
  ['Cave spider', 'flat', [['cave_spider', 0.5, -4]]],
  ['Drowned / shore', 'shore', [['drowned', 1.9, 2.8, { y: 63.6 }]]],
  ['Witch / ranged', 'cover', [['witch', 2, -7]], { bow: true }],
  ['Large slime', 'flat', [['slime', 0.5, -5]]],
  ['Magma cube', 'flat', [['magma_cube', 0.5, -4.5]]],
  ['Phantom / dive', 'flat', [['phantom', 0.5, -6, { y: 68 }]]],
  ['Aggressive enderman', 'flat', [['enderman', 0.5, -5]]],
  ['Aggressive piglin', 'flat', [['piglin', 0.5, -4.5]]],
  ['2 mixed / flat', 'flat', [['husk', 0.5, -4.5], ['cave_spider', 4.5, 0.2]]],
  ['3 mixed / ridge', 'ridge', [['creeper', 0.5, -3], ['spider', 3.5, -3], ['zombie', -4, 0.2]]],
  ['4 mixed / flat', 'flat', [['zombie', 0.5, -4.5], ['pillager', 4, -4], ['slime', -4, 1], ['husk', 4, 3]], { hpBudget: 2 }],
  ['5 mixed / shore', 'shore', [['zombie', 0.5, -4.5], ['husk', -4, -2], ['spider', 4, -2.5], ['drowned', -4, 1.4, { y: 63.5 }], ['skeleton', 4, -6]], { hpBudget: 2 }],
  ['Disengage / eat / recover / re-engage', 'flat', [['zombie', 0.5, -2.5], ['husk', 4, 0.5]], { hp: 7, food: 12, recover: true }],
  ...['flat', 'doorway'].flatMap((map) => [2, 8, 12].map((gap) => [
    `Naked vs skeleton / ${gap}m / ${map}`, map, [['skeleton', 0.5, 0.5 - gap]], { items: [], escape: true, hpBudget: 4 },
  ])),
  ...[0, 2].map((defensiveEditAllowance) => [
    `Bread and cobble / edit allowance ${defensiveEditAllowance}`, 'doorway', [['skeleton', 0.5, -7.5]],
    { items: [slotItem('cobblestone', 36, 16), slotItem('bread', 38, 3)], food: 12, escape: true, defensiveEditAllowance },
  ]),
  ['Late-seen charged creeper / zombie seals the chute', 'choke', [['creeper', 0.5, -1.95, { powered: true, fuse: 24, hiddenFuse: true }], ['zombie', 0.5, 1.55]], { blockBlast: true, hpBudget: 5 }],
  ['Skeleton crossfire / mid-HP', 'doorway', [['skeleton', 0.5, -7.5, { inbound: true }], ['skeleton', -6, -4], ['skeleton', 6, -4]], { items: [slotItem('stone_sword', 36)], hp: 13, hpBudget: 8, escape: true }],
  ...[6, 11].map((hp) => [`Cave swarm / ${hp} HP`, 'cave', [['zombie', 0.5, -2.1], ['husk', -0.5, -1.8], ['cave_spider', 1.5, -1.4], ['zombie', 1.2, -3]], { items: [slotItem('stone_sword', 36)], hp, hpBudget: 4, escape: true }]),
];

function makeArena(shape, spawn, options) {
  const { floor, getBlock, terrain } = scene(shape);
  const physics = Physics(data, { getBlock });
  const world = { getBlock };
  const geometry = new WorldGeometry(terrain);
  const abort = new AbortController();
  const autonomy = new AutonomyStack({ epoch: 1 }).ensureSlotRules();
  const counts = {
    hpLost: 0, falls: 0, straightBack: 0, preemptions: 0, kills: 0, exploded: 0,
    diagonal: 0, meals: 0, blocked: 0, shots: 0, sprintHits: 0, drownTicks: 0, switches: 0, leases: 0,
    escapeSprints: 0, attacks: 0, cornerCounters: 0, blastBlocks: 0, playerHits: 0, movingEatTicks: 0,
  };
  const trace = [];
  const damageTracker = new DamageWindowTracker();
  const kit = options.items ?? [
    { slot: 36, name: 'diamond_sword', count: 1 }, { slot: 38, name: 'cooked_beef', count: 5 },
    { slot: 45, name: 'shield', count: 1 },
    ...Object.entries(ironArmor).map(([dest, name]) => ({ slot: armorSlots[dest], name, count: 1 })),
    ...(options.bow ? [{ slot: 37, name: 'bow', count: 1 }, { slot: 10, name: 'arrow', count: 64 }] : []),
  ];
  const controls = { forward: false, back: false, left: false, right: false, jump: false, sprint: false, sneak: false };
  const entities = {};
  let time = options.warmShield ? 5 : 0, nextId = 10, shieldAt = -1, shieldActive = false;
  let invulnerableUntil = 0, lastRawDamage = 0, lastSwing = -Infinity, lastEquip = -Infinity;
  let eat = null, draw = null, saturation = options.food ? 0 : 6, poison = 0, fallen = false, lastTarget, recovered = false;
  const now = () => 1000 + time * tickMs;
  const epoch = 1;
  const self = { id: 1, width: 0.6, height: 1.8, eyeHeight: 1.62, position: v(0.5, 0.5), velocity: v(0, 0, 0), onGround: true, yaw: 0, pitch: 0, effects: {}, attributes: {} };
  const player = options.movingPlayer && { id: 2, type: 'player', username: 'Bystander', width: 0.6, height: 1.8, position: v(-2.5, options.movingPlayer === 'bow' ? 0.2 : -2), velocity: v(0.5, 0, 0), isValid: true };
  const hp = options.hp ?? 20;
  damageTracker.reset(hp);
  const session = {
    damageTracker,
    shotTracker: new ProjectileShotTracker({ epoch, shooterEntityId: 1, clock: now }),
    lastThreatSample: computeArmorAndToughness(Object.fromEntries(Object.entries(armorSlots).map(([dest, slot]) => [dest, kit.find((it) => it.slot === slot)]))),
    shieldRaised: false,
  };
  if (options.warmShield) { shieldAt = 0; shieldActive = true; session.shieldRaised = true; session.shieldRaisedAt = now() - 250; }
  const bot = {
    version: VERSION, entity: self, entities, inventory: { slots: Array(46).fill(null) },
    heldItem: kit.find((i) => i.slot === 36) ?? null, quickBarSlot: 0, game: { dimension: 'overworld' },
    health: hp, food: options.food ?? 20, controlState: controls, jumpTicks: 0,
    setControlState(k, on) {
      controls[k] = on;
      if (k === 'jump' && on) this.jumpQueued = true;
      if (k === 'back' && on && !controls.left && !controls.right && shape === 'ridge') {
        const back = self.position.plus(angle(self.yaw).scaled(-1.15));
        if (floor(Math.floor(back.x), Math.floor(back.z)) < 63) counts.straightBack++;
      }
    },
    setQuickBarSlot(slot) {
      draw = null;
      if (this.quickBarSlot !== slot) lastEquip = time;
      this.quickBarSlot = slot;
      this.heldItem = this.inventory.slots[36 + slot];
    },
    _client: { write() {} },
    activateItem(offhand) {
      if (offhand && this.inventory.slots[45]?.name === 'shield') { shieldAt = time; shieldActive = true; }
      else if (bot.heldItem?.name === 'bow') draw = time;
    },
    deactivateItem() {
      shieldAt = -1; shieldActive = false;
      if (draw == null) return;
      const power = Math.min(1, (time - draw) / 20);
      draw = null;
      if (power < 0.15) return;
      const facing = angle(self.yaw).scaled(Math.cos(self.pitch));
      facing.y = Math.sin(self.pitch);
      launch('arrow', self.position.offset(0, 1.62, 0), facing.scaled(power * power + 2 * power), 1);
      counts.shots++;
    },
    attack(target) {
      counts.attacks++;
      if (session.combat?.preview()?.cornerCounter) counts.cornerCounters++;
      assert.notEqual(target.type, 'player', 'players must not be targeted');
      if (player && self.onGround && !controls.sprint && bot.heldItem?.name.endsWith('_sword') &&
          vDist(player.position, self.position) < 3 && vDist(player.position, target.position) < 1.6) counts.playerHits++;
      const { damage, rechargeTicks } = meleeStats[bot.heldItem?.name] ?? meleeStats.bare;
      assert.ok(time - Math.max(lastSwing, lastEquip) >= rechargeTicks, `weapon cooldown (${rechargeTicks} ticks)`);
      const gap = geometry.entityDistance(WorldGeometry.pose(self), target);
      assert.ok(gap.visible && gap.distance <= 3, 'only reachable attacks leave the wire');
      if (target.id !== lastTarget && lastTarget != null) counts.switches++;
      lastTarget = target.id;
      lastSwing = time;
      if (options.recover && !recovered) assert.fail('swung before recovering to 16 HP');
      if (controls.sprint) counts.sprintHits++;
      mobDamage(target, damage * (!self.onGround && self.velocity.y < 0 && !controls.sprint ? 1.5 : 1), 'player_attack', 1);
      target.velocity = norm(target.position.minus(self.position).offset(0, self.position.y - target.position.y, 0), controls.sprint ? 0.71 : 0.36);
      target.stagger = time + (controls.sprint ? 6 : 4);
    },
  };
  for (const it of kit) bot.inventory.slots[it.slot] = it;

  function create(name, x, z, flags = {}) {
    const spec = mobs[name], actual = name === 'trident' ? 'drowned' : name, def = data.entitiesByName[actual], metadata = [];
    if (actual === 'creeper') { metadata[16] = flags.fuse ? 1 : -1; metadata[17] = Boolean(flags.powered); metadata[18] = Boolean(flags.ignited); }
    if (actual === 'enderman') metadata[17] = true;
    if (actual === 'piglin') metadata[15] = 4;
    if (spec.size) metadata[16] = spec.size;
    const m = {
      id: nextId++, name: actual, type: def.type, metadata, uuid: `mob-${nextId}`, isValid: true,
      position: v(x, z, flags.y ?? 64), velocity: v(0, 0, 0), width: spec.size ? 0.52 * spec.size : def.width,
      height: spec.size ? 0.52 * spec.size : def.height, spec, health: spec.hp, charge: 0, nextRanged: 0,
      stagger: 0, hurtUntil: 0, fuse: flags.fuse ?? 0, origin: v(x, z, flags.y ?? 64), nextAttack: 0,
    };
    if (name === 'trident') m.heldItem = { name: 'trident' };
    entities[m.id] = m;
    if (flags.fuse && !flags.hiddenFuse) m.fuseTicks = flags.fuse;
    if (flags.inbound) shoot(m);
    return m;
  }
  function launch(name, at, velocity, shooterId) {
    const e = { id: nextId++, type: 'projectile', name, position: at.clone(), velocity, shooterId, isValid: true };
    entities[e.id] = e;
    if (shooterId === 1) session.shotTracker.onProjectileSpawned({ epoch, projectileId: e.id, projectileName: name, shooterId, at: now() });
  }
  function shoot(m) {
    const at = m.position.offset(0, m.height * 0.8, 0), delta = self.position.offset(0, 0.92, 0).minus(at);
    const name = m.spec.projectile, speed = name === 'potion' ? 0.75 : name === 'trident' ? 1.6 : 1.55;
    const ticks = Math.hypot(delta.x, delta.z) / speed;
    delta.y += 0.025 * ticks * Math.max(0, ticks - 1);
    launch(name, at, norm(delta, speed), m.id);
  }
  function armorHurt(damage, armor, toughness = 0) {
    return damage * (1 - Math.min(20, Math.max(armor * 0.2, armor - damage / (2 + toughness / 4))) / 25);
  }
  function dealDamage(raw, origin, name, source, unblockable = false) {
    if (bot.health <= 0) return false;
    const to = origin.minus(self.position);
    if (!unblockable && shieldActive && shieldAt >= 0 && session.shieldRaised && time - shieldAt >= 5 && angle(self.yaw).dot(to) > 0) {
      counts.blocked++; if (name === 'explosion') counts.blastBlocks++; return false;
    }
    const inHurtWindow = time < invulnerableUntil, newDamage = raw - (inHurtWindow ? lastRawDamage : 0);
    if (newDamage <= 0) return false;
    const { armor, toughness } = session.lastThreatSample;
    const hurt = Math.min(bot.health, unblockable ? newDamage : armorHurt(newDamage, armor, toughness));
    counts.hpLost += hurt; bot.health -= hurt;
    damageTracker.recordSample(bot.health, 0, now(), source, name);
    if (!inHurtWindow) invulnerableUntil = time + 10;
    lastRawDamage = raw;
    trace.push([time, name, +bot.health.toFixed(2)]);
    if (name === 'mob_attack') self.velocity.add(norm(v(-to.x, -to.z, 0), 0.34));
    return true;
  }
  function mobDamage(target, damage, kind, directId) {
    if (time < target.hurtUntil) return;
    target.hurtUntil = time + 10;
    target.health -= armorHurt(damage, target.spec.armor ?? 0);
    session.combat?.tracker.onDamageEvent({ epoch, targetId: target.id, targetUuid: target.uuid, causeId: 1, directId, damageType: kind, at: now(), fatal: target.health <= 0 });
    if (target.health > 0) return;
    counts.kills++;
    trace.push([time, 'kill', target.name]);
    session.combat?.closed.add(target.id);
    session.combat?.tracker.onEntityStatus({ epoch, entityId: target.id, entityUuid: target.uuid, status: 3, at: now() });
    delete entities[target.id];
  }
  function mobTick(m) {
    const { spec, position } = m, d = self.position.minus(position), dist = d.norm();
    const los = terrain.clearRay(position.offset(0, m.height * 0.8, 0), self.position.offset(0, 1.62, 0));
    const ground = Math.floor(position.x), row = Math.floor(position.z), wet = shape === 'shore' && floor(ground, row) === 59;
    if (m.name === 'creeper') {
      const swelling = m.metadata[18] || (los && dist < (m.metadata[16] > 0 ? 7 : 3));
      m.metadata[16] = swelling ? 1 : -1;
      m.fuse = Math.max(0, m.fuse + (swelling ? 1 : -1));
      delete m.fuseTicks;
      if (m.fuse >= 30) {
        const radius = m.metadata[17] ? 12 : 6, e = Math.max(0, 1 - dist / radius);
        if (e > 0 && los) dealDamage(Math.floor((e * e + e) * 3.5 * radius + 1), position, 'explosion', m.id);
        counts.exploded++; trace.push([time, 'explosion', m.name]); session.combat?.closed.add(m.id); delete entities[m.id];
        return;
      }
    }
    if (m.name === 'phantom') {
      const dive = time % 46 < 28; m.diving = dive;
      const to = dive ? self.position.offset(0, 1.2, 0) : m.origin.offset(0, 1, 0);
      m.velocity = time < m.stagger ? m.velocity.scaled(0.62) : norm(to.minus(position), Math.min(spec.speed, position.distanceTo(to)));
    } else if (time < m.stagger) {
      m.velocity = m.velocity.scaled(0.68);
    } else {
      const winding = spec.projectile && los && dist <= spec.ranged && time >= m.nextRanged;
      m.charge = winding ? m.charge + 1 : 0; m.metadata[8] = winding ? 1 : 0;
      if (winding && m.charge >= spec.windup) { shoot(m); m.nextRanged = time + spec.interval; m.charge = 0; }
      const stop = winding || (spec.projectile && los && dist <= spec.ranged * 0.75) || (m.name === 'creeper' && m.metadata[16] > 0);
      const move = stop ? v(0, 0, 0) : norm(v(d.x, d.z, 0), Math.min(Math.hypot(d.x, d.z), wet ? spec.speed * 1.1 : spec.speed));
      move.y = spec.size ? ((time + m.id) % 13 < 6 ? 0.12 : -0.12) : (wet ? 0 : Math.max(-0.22, 64 - position.y));
      m.velocity = move;
    }
    const q = position.plus(m.velocity), probe = terrain.at(q);
    if (!probe.isFullBlock && (floor(Math.floor(q.x), Math.floor(q.z)) === 63 || shape === 'shore')) {
      q.y = Math.max(m.name === 'drowned' && terrain.at(q.offset(0, -0.6, 0)).isWater ? 63.45 : 64, q.y);
      m.position = q;
    } else if (spec.climb && probe.isFullBlock) { m.position = position.offset(0, 0.16, 0); }
    const close = spec.size ? 0.6 * spec.size : spec.climb ? Math.sqrt(4.6) : m.name === 'enderman' ? 2.45 : Math.hypot(m.width * 2, Math.sqrt(0.6));
    if (spec.hit && los && dist <= close && time >= m.nextAttack) {
      if (dealDamage(spec.hit, position, 'mob_attack', m.id) && spec.poison) poison = 4 * 20;
      m.nextAttack = time + 20;
    }
  }
  function segmentHits(start, end, feet, width, height) {
    const d = end.minus(start), center = feet.offset(0, height / 2, 0);
    const u = Math.max(0, Math.min(1, center.minus(start).dot(d) / d.dot(d)));
    const q = start.plus(d.scaled(u));
    return Math.hypot(q.x - feet.x, q.z - feet.z) <= width / 2 + 0.16 && q.y >= feet.y && q.y <= feet.y + height;
  }
  function projectileTick(e) {
    const start = e.position, end = start.plus(e.velocity);
    const target = e.shooterId === 1 ? Object.values(entities).find((m) => (m.spec || m.type === 'player') && m.name !== 'enderman' && segmentHits(start, end, m.position, m.width, m.height)) : self;
    const hit = target && segmentHits(start, end, target.position, target.width, target.height);
    if (!terrain.clearRay(start, end) || hit) {
      if (hit && target.type === 'player') counts.playerHits++;
      else if (hit && target !== self) mobDamage(target, 8, 'arrow', e.id);
      else if ((hit || (e.name === 'potion' && vDist(self.position.offset(0, 0.9, 0), end) < 3)) && e.shooterId !== 1) {
        dealDamage(e.name === 'trident' ? 8 : e.name === 'potion' ? 6 : 4, start, e.name, e.shooterId, e.name === 'potion');
      }
      delete entities[e.id];
    } else {
      e.position = end; e.velocity = e.velocity.scaled(0.99).offset(0, -0.05, 0);
      if (vDist(e.position, self.position) > 32) delete entities[e.id];
    }
  }
  for (const spec of spawn) create(...spec);
  if (player) entities[player.id] = player;
  const driver = {
    session, data, autonomy, epoch, stopGeneration: 0, terrain: () => terrain, geometry: () => geometry,
    workPose: () => WorldGeometry.pose(self), authoritativeItems: () => kit.filter((i) => i.count > 0),
    ledger: { item: (slot) => bot.inventory.slots[slot], slotRevision: () => 0 },
    equip: async (it, op) => { op.guard(); bot.setQuickBarSlot(it.slot - 36); },
    v5Use(args, op) {
      op.guard();
      const food = data.foodsByName[args.held];
      assert.ok(food && bot.heldItem?.name === args.held);
      assert.equal(session.shieldRaised, false);
      return new Promise((resolveDone, reject) => {
        const cancel = () => { eat = null; reject(op.signal.reason); };
        op.signal.addEventListener('abort', cancel, { once: true });
        eat = {
          until: time + 32,
          complete() {
            op.signal.removeEventListener('abort', cancel);
            bot.heldItem.count--; bot.food = Math.min(20, bot.food + food.foodPoints);
            saturation = Math.min(bot.food, saturation + food.saturation);
            trace.push([time, 'eat', bot.health]); counts.meals++; eat = null;
            resolveDone({ effects: 'confirmed' });
          },
        };
      });
    },
  };
  const selfTickUsingShield = () => shieldActive && session.shieldRaised;
  function waitTick(signal) {
    signal.throwIfAborted();
    time++;
    if (controls.back && (controls.left || controls.right)) counts.diagonal++;
    if (controls.sprint && ['take_cover', 'break_contact'].includes(autonomy.combatEpisodeStore.lastDisposition)) counts.escapeSprints++;
    if (eat && (controls.forward || controls.back || controls.left || controls.right)) counts.movingEatTicks++;
    const state = new PlayerState(bot, controls);
    if (eat || draw != null || selfTickUsingShield()) {
      state.control = { ...controls, forward: 0.2 * controls.forward, back: 0.2 * controls.back, left: 0.2 * controls.left, right: 0.2 * controls.right, sprint: false };
    }
    physics.simulatePlayer(state, world).apply(bot);
    if (player) {
      player.position = player.position.offset(Math.min(player.velocity.x, Math.max(0, 0.5 - player.position.x)), 0, 0);
      if (player.position.x >= 0.5) player.velocity = v(0, 0, 0);
    }
    if (!fallen && self.position.y < 62.5 && shape === 'ridge') { counts.falls++; fallen = true; }
    if (self.isInWater && terrain.at(self.position.offset(0, 1.62, 0)).isWater) counts.drownTicks++;
    for (const m of Object.values(entities)) if (m.spec) mobTick(m);
    for (const e of Object.values(entities)) if (e.type === 'projectile') projectileTick(e);
    if (eat && time >= eat.until) eat.complete();
    if (poison > 0 && poison-- % 25 === 0 && bot.health > 1) dealDamage(1, self.position, 'poison', null, true);
    if (bot.food === 20 && saturation > 0 && bot.health < 20 && bot.health > 0 && time % 10 === 0) {
      bot.health = Math.min(20, bot.health + 1); saturation = Math.max(0, saturation - 1.5);
      damageTracker.recordSample(bot.health, 0, now());
      if (!recovered && options.recover && bot.health >= 16) { recovered = true; trace.push([time, 'recovered', bot.health]); }
    }
    const visible = Object.values(entities).filter((m) => m.spec);
    const obs = new Map(visible.length ? [[T.THREAT_RESPONSE, { id: 'mc.move', args: { awayFrom: visible[0].position, distance: 8, route: 'safe' } }]] : []);
    obs.threatSample = { threats: visible, pos: self.position, hp: bot.health, food: bot.food, damageWindow: damageTracker.snapshot(now()) };
    const arbitration = autonomy.evaluate({ obs, epoch, stopGeneration: 0, sampleAt: now(), activeSlotTier: T.COMBAT_DEFENSE });
    if (arbitration.preempts && arbitration.proposal?.tier === T.THREAT_RESPONSE) counts.preemptions++;
  }
  return {
    counts, trace, now, bot, player,
    brokeContact() {
      return Object.values(entities).filter((m) => m.spec).every((m) => {
        const eye = m.position.offset(0, m.height * 0.8, 0);
        return vDist(m.position, self.position) > (m.spec.ranged ?? 4) || !terrain.clearRay(eye, self.position.offset(0, 1.62, 0));
      });
    },
    async run() {
      const deadline = now() + 30_000, receipts = [];
      let receipt;
      do {
        counts.leases++;
        receipt = await new CombatEncounter({
          driver,
          op: { bot, epoch, stopGeneration: 0, signal: abort.signal, deadline, guard() { abort.signal.throwIfAborted(); assert.ok(bot.health > 0, 'bot survived'); }, isReflex: true },
          clock: now, waitTick,
          opts: { radius: 24, maxHits: 12, mode: options.movingPlayer === 'bow' ? 'ranged' : options.bow ? 'auto' : 'melee', timeoutMs: 30_000, defensiveEditAllowance: options.defensiveEditAllowance },
        }).run();
        receipts.push(receipt);
      } while (receipt.status === 'ok' && receipt.hits + receipt.shotsFired === 12 && now() < deadline && Object.values(entities).some((e) => e.spec));
      return receipts;
    },
  };
}

for (const [name, map, spawn, options = {}] of combatCases) {
  test(`combat archetype: ${name}`, { timeout: ciScale(10_000) }, async () => {
    const arena = makeArena(map, spawn, options);
    const startedAt = arena.now();
    const receipts = await arena.run();
    const { hpLost, falls, straightBack, preemptions, kills, exploded } = arena.counts;
    const blockedBlast = options.warmShield || options.blockBlast;
    const complete = options.escape ? arena.bot.health > 0 && arena.brokeContact()
      : blockedBlast ? exploded === 1 && arena.counts.blastBlocks === 1 && arena.bot.health > 0 : kills === spawn.length;
    const why = JSON.stringify({ receipts, pos: arena.bot.entity.position, trace: arena.trace });
    assert.equal(falls, 0, why);
    assert.equal(straightBack, 0, why);
    assert.equal(preemptions, 0, why);
    assert.equal(exploded, blockedBlast ? 1 : 0, why);
    if (options.escape || options.warmShield) assert.equal(kills, 0, why);
    if (options.escape) {
      assert.equal(arena.counts.attacks, arena.counts.cornerCounters, why);
      assert.ok(arena.counts.escapeSprints > 0, why);
      assert.ok(arena.now() - startedAt < 5000, why);
    }
    assert.ok(complete, why);
    assert.ok(hpLost <= (options.hpBudget ?? 0), why);
    assert.equal(arena.counts.drownTicks, 0, why);
    for (const receipt of receipts) {
      assert.ok(receipt.hits + receipt.shotsFired <= 12, why);
      assert.equal(receipt.confirmedHits, receipt.hits + receipt.shotsFired, why);
    }
    if (options.recover) {
      assert.ok(arena.trace.some(([, k]) => k === 'eat'), why);
      assert.ok(arena.trace.some(([, k]) => k === 'recovered'), why);
      assert.ok(arena.counts.movingEatTicks > 0, why);
    }
    if (name.startsWith('Creeper') && map === 'ridge') assert.ok(arena.counts.diagonal > 0, why);
    if (options.bow) assert.ok(arena.counts.shots > 0, why);
  });
}

test('combat archetype: moving player crosses melee sweep and bow line without taking a hit', async (t) => {
  await t.test('melee', async () => {
    const arena = makeArena('flat', [['zombie', 0.5, -3.8]], { movingPlayer: 'sweep' });
    const [receipt] = await arena.run();
    assert.match(receipt.reason, /player.*sweep/i);
    assert.ok(arena.player.position.x >= -0.5);
    assert.deepEqual([arena.counts.attacks, arena.counts.playerHits], [0, 0]);
  });
  await t.test('bow', async () => {
    const arena = makeArena('flat', [['skeleton', 0.5, -9]], { bow: true, movingPlayer: 'bow' });
    await assert.rejects(arena.run(), /Player in bow line/);
    assert.ok(arena.player.position.x > -2.5);
    assert.deepEqual([arena.counts.shots, arena.counts.playerHits], [0, 0]);
  });
});

// --- Adversarial 763 faults (from adversarial-faults.test.js) ---

const pDist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const pKey = ({ x, y, z }) => `${x},${y},${z}`;
const ageless = wireData.blocksByName.wheat.minStateId;

async function readyMcp(t, world, options = {}) {
  const f = await openMcpFixture(world, { syncWaitMs: 2000, ...options });
  t.after(() => f.close());
  assert.equal((await f.call('connect', { profile: 'local' })).state, 'ready');
  return f;
}

function assertOk(receipt) {
  assert.equal(receipt.state, 'ok', JSON.stringify(receipt));
  return receipt.returned;
}

test('763 chaos: respawn air storm spares foreground; submerged trident threat does not stop rescue', { timeout: ciScale(15_000) }, async (t) => {
  const world = new ProtocolWorld({ ticking: false });
  const pool = shallowPool(world);
  const f = await readyMcp(t, world, { syncWaitMs: 25 });
  await withFailureTimeline(t, f.stack, async () => {
    const { core, driver, body } = f.stack;
    await drownAndRespawn(f.stack, pool);
    const proposals = [];
    body.on('reflex', (q) => proposals.push(q.proposal ?? q));
    driver.bot.physicsEnabled = false;
    const drowned = world.mob('drowned', pool.drowned, { held: 'trident' });
    await until(() => driver.bot.entities[drowned.id]?.equipment?.[0]?.name === 'trident', 'drowned equipment packet');
    const work = f.run('await mc.wait({durationMs:700}); return "finished";', 'wading-foreground');
    const lease = await until(() => core.arbiter.lease?.tier === T.COGNITIVE_TASK && core.arbiter.lease, 'foreground lease');
    await replayPosition(f.stack, pool.wade);
    assert.equal(world.block(world.pose), 'water');
    assert.equal(world.submerged(), false);
    for (let i = 0; i < 24; i++) await replayAir(f.stack, 0, drowned.id);
    assert.equal(driver.ownAirSupply(), null);
    await replayAir(f.stack, 300);
    await replayAir(f.stack, 0, drowned.id);
    await replayHealth(f.stack, 20);
    assert.equal(driver.ownAirSupply(), 300);
    assert.equal(assertOk(await work), 'finished');
    assert.notEqual(lease.revokeReason, 'preempted');
    assert.equal(proposals.filter((e) => e.hazard === 'drowning' || e.id === 'mc.attack').length, 0);

    await replayPosition(f.stack, pool.submerged);
    assert.equal(world.submerged(), true);
    const trident = world.mob('trident', p(pool.submerged.x + 3, pool.submerged.y + 0.9, pool.submerged.z), {
      objectData: drowned.id + 1, velocity: { x: -4000, y: 0, z: 0 },
    });
    await until(() => driver.bot.entities[trident.id]?.name === 'trident', 'trident spawn packet');
    await replayHealth(f.stack, 20);
    assert.ok(driver.threatSample().projectiles?.some((e) => e.id === trident.id));
    const start = world.clockTicks, air = 42;
    driver.bot.physicsEnabled = true;
    world.setAir(air);
    world.startTicks();
    await until(() => proposals.some((e) => e.hazard === 'drowning'), 'low air rescue selected');
    const surface = await until(() => world.path.find((q) => q.tick > start && !q.submerged), 'real physics reached breathable head space', 4500);
    assert.ok(surface.tick - start < air);
    assert.equal(world.health, 20);
    assert.equal(proposals.filter((e) => e.tier === T.COMBAT_DEFENSE && e.id === 'mc.attack' && e.reason !== 'undergeared').length, 0);
    assert.equal(world.trace.some((e) => e.name === 'use_entity' && e.target === drowned.id && e.mouse === 1), false);
  });
});

test('same-episode vital backoff rejects repeated attempts without revoking MCP foreground job', { timeout: ciScale(10_000) }, async (t) => {
  const body = new FakeBodyAdapter();
  body.hasActiveHazard = (h) => h === 'drowning';
  const execute = body.execute.bind(body);
  let attempts = 0;
  body.execute = (id, args, op) => (id !== 'mc.move' ? execute(id, args, op) : (attempts++, { status: 'blocked', reached: false, effects: 'confirmed', reason: 'swim_stalled' }));
  const f = await readyMcp(t, new ProtocolWorld({ ticking: false }), { body, syncWaitMs: 25 });
  await withFailureTimeline(t, f.stack, async () => {
    const { core } = f.stack;
    const propose = () => core.runReflex({ epoch: core.epoch, stopGeneration: core.stopLatch.stopGeneration, sampleAt: Date.now(), id: 'mc.move', tier: T.VITAL_ESCAPE, hazard: 'drowning', regionKey: '0,16,0', exitKey: '0,64,0', stateSig: 'rev:1:flow:0', args: { to: p(0.5, 64, 0.5) } });
    await propose();
    assert.equal(attempts, 1);
    const work = f.run('await mc.wait({durationMs:500}); return "not stalled";', 'backoff-foreground');
    const lease = await until(() => core.arbiter.lease?.tier === T.COGNITIVE_TASK && core.arbiter.lease, 'cognitive lease');
    for (let i = 0; i < 5; i++) await propose();
    assert.equal(assertOk(await work), 'not stalled');
    assert.equal(attempts, 1);
    assert.ok(core.metricsSnapshot().smoothness.reflex.backoff_suppressions >= 5);
    assert.notEqual(lease.revokeReason, 'preempted');
  });
});

test('763 chaos: dry detour beats shallow bay but water goal still reaches its cell', { timeout: ciScale(15_000) }, async (t) => {
  const world = new ProtocolWorld();
  for (let x = 3; x <= 6; x++) for (let z = -1; z <= 1; z++) world.setBlock(p(x, 64, z), 'water');
  const f = await readyMcp(t, world);
  await withFailureTimeline(t, f.stack, async () => {
    const move = (to) => f.run(`return await mc.move({to:${JSON.stringify(to)},range:.6,route:'safe',timeoutMs:${ciScale(9000)}});`);
    const start = world.path.length;
    assert.equal(assertOk(await move(p(9.5, 64, 0.5)))?.reached, true);
    const bank = world.path.slice(start);
    assert.ok(bank.some((q) => q.x > 3 && q.x < 6));
    assert.equal(bank.some((q) => world.block(q) === 'water'), false);
    const swim = p(5.5, 64, 0.5);
    assert.equal(assertOk(await move(swim))?.reached, true);
    assert.ok(pDist(swim, world.pose) <= 0.65);
    assert.equal(world.block(world.pose), 'water');
  });
});

test('763 chaos: prototype pickup retains real break and omitted block receipt stays unknown', { timeout: ciScale(16_000) }, async (t) => {
  const world = new ProtocolWorld({ inventory: { diamond_shovel: 1 } });
  for (let x = -1; x <= 6; x++) {
    world.setBlock(p(x, 66, 0), 'bedrock');
    for (const z of [-1, 1]) for (const y of [64, 65]) world.setBlock(p(x, y, z), 'bedrock');
  }
  for (const x of [-1, 6]) for (const y of [64, 65]) world.setBlock(p(x, y, 0), 'bedrock');
  const barrier = p(2, 64, 0);
  const f = await readyMcp(t, world);
  await withFailureTimeline(t, f.stack, async () => {
    const { driver } = f.stack;
    assert.equal(Object.hasOwn(driver, 'runNavigation'), false);
    assert.equal(assertOk(await f.run("return await mc.equip({item:'diamond_shovel',destination:'hand'});"))?.equipped, true);
    for (const omit of [false, true]) {
      await replayPosition(f.stack, world.spawn);
      world.setBlock(barrier, 'dirt');
      if (omit) world.omitBreakReceipt.add(pKey(barrier));
      const drop = world.drop(p(4.5, 64.3, 0.5), 'wheat_seeds');
      await until(() => driver.bot.entities[drop.id]?.metadata?.[8] && driver.rawBlock(barrier)?.name === 'dirt', 'obstacle and drop visible');
      const job = await f.run(`return await mc.move({entityId:${drop.id},route:'wilderness',maxBreak:1,maxPlace:0,timeoutMs:${ciScale(6500)}});`, 'pickup');
      assert.equal(world.block(barrier), 'air');
      if (omit) {
        assert.equal(job.effects, 'unknown');
        assert.equal(job.returned?.effects, 'unknown');
        assert.equal(driver.rawBlock(barrier)?.name, 'dirt');
      } else {
        assert.ok(job.returned?.edits?.broken >= 1);
        assert.equal(job.returned?.effects, 'confirmed');
        assert.equal(job.returned?.collected, true);
        assert.equal(job.returned?.obtained, 1);
        assert.equal(world.count('wheat_seeds'), 1);
      }
    }
  });
});

test('763 chaos: named travel passes 16 nearer decoys and follows moving owner at >84m', { timeout: ciScale(30_000) }, async (t) => {
  const world = new ProtocolWorld({ columns: [-1, 7, -1, 1] });
  for (let i = 0; i < 16; i++) world.player(`Decoy${i + 1}`, p(4 + i * 4.7, 64, -5.5));
  const old = p(84.9, 64, 0.5), moved = p(91.9, 64, 2.5);
  const owner = world.player(OWNER, old);
  const f = await readyMcp(t, world);
  await withFailureTimeline(t, f.stack, async () => {
    const { driver } = f.stack;
    await until(() => driver.bot.entities[owner.id]?.username === OWNER, 'named target cached');
    const broad = assertOk(await f.run("return await mc.find({kind:'entities',category:'player',radius:96,limit:16});"));
    assert.equal(broad.length, 16);
    assert.ok(broad.every((e) => e.id !== owner.id));
    const work = f.run({ playbook: 'travel', params: { player: OWNER, route: 'safe', timeoutMs: ciScale(25_000), silent: true } }, 'moving-owner');
    await until(() => world.pose.x > 35, 'travel in flight', 13_000);
    world.moveEntity(owner, moved);
    await until(() => driver.bot.entities[owner.id]?.position.x === moved.x, 'owner teleport arrived');
    const job = await work;
    assert.equal(assertOk(job)?.status, 'ok');
    assert.ok(pDist(world.pose, moved) < 2.6);
    assert.ok(pDist(world.pose, old) > 3);
  });
});

test('763 chaos: zero-stick produce finds grass-covered alternate to owner-blocked east cell', { timeout: ciScale(12_000) }, async (t) => {
  const world = new ProtocolWorld({ inventory: { oak_planks: 6, cobblestone: 16, crafting_table: 1 } });
  const east = p(1, 64, 0), owner = world.player(OWNER, p(1.5, 64, 0.5));
  const grass = [p(-1, 64, 0), p(0, 64, 1), p(0, 64, -1)];
  for (const at of grass) world.setBlock(at, 'grass');
  const f = await readyMcp(t, world);
  await withFailureTimeline(t, f.stack, async () => {
    await until(() => f.stack.driver.bot.entities[owner.id]?.username === OWNER, 'blocked east');
    const job = await f.run({ playbook: 'produce', params: { item: 'stone_hoe', count: 2, silent: true } });
    assert.equal(assertOk(job)?.produced, 2);
    assert.deepEqual(job.returned?.confirmedByItem, { stone_hoe: 2 });
    assert.equal(job.effects, 'confirmed');
    assert.equal(world.count('stone_hoe'), 2);
    assert.equal(world.block(east), 'air');
    assert.ok(
      world.trace.some((e) => e.name === 'block_change' && e.type === wireData.blocksByName.crafting_table.defaultState &&
        grass.some((at) => e.location?.x === at.x && e.location?.y === at.y && e.location?.z === at.z)),
      'must place crafting_table on one of the grass alternate cells',
    );
    assert.equal(grass.filter((at) => world.block(at) === 'crafting_table').length, 0, 'wilderness crafting_table must be reclaimed after craft');
    assert.equal(world.count('crafting_table'), 1, 'reclaimed crafting_table returns to inventory');
  });
});

test('763 chaos: inferred flora yields seeds; explicit grass cannot credit wrong-product drop', { timeout: ciScale(12_000) }, async (t) => {
  const world = new ProtocolWorld({ inventory: { grass: 4 } });
  const fern = p(1, 64, 0);
  world.setBlock(fern, 'fern');
  world.loot.set(pKey(fern), 'wheat_seeds');
  const f = await readyMcp(t, world);
  await withFailureTimeline(t, f.stack, async () => {
    const gather = (params) => f.run({ playbook: 'gather', params: { item: 'wheat_seeds', net_gain: 1, radius: 8, silent: true, ...params } });
    const inferred = await gather({ maxBreakBudget: 1 });
    assert.equal(assertOk(inferred)?.status, 'ok');
    assert.deepEqual(inferred.returned.confirmed, { wheat_seeds: 1 });
    assert.doesNotMatch(inferred.stderr ?? '', /"reason":"collected"/);
    assert.equal(world.count('wheat_seeds'), 1);

    const wrong = p(1, 64, 0), right = p(3, 64, 0), ignore = p(0, 64, -1);
    for (const at of [wrong, right]) world.setBlock(at, 'grass');
    world.setBlock(ignore, 'fern');
    world.loot.set(pKey(wrong), 'grass');
    world.loot.set(pKey(right), 'wheat_seeds');
    await until(() => f.stack.driver.rawBlock(right)?.name === 'grass', 'new grass patch');
    const explicit = await gather({ blocks: ['grass'], maxBreakBudget: 2 });
    assert.equal(assertOk(explicit)?.status, 'ok');
    assert.equal(world.count('wheat_seeds'), 2);
    assert.equal(world.count('grass'), 5);
    assert.equal(world.block(ignore), 'fern');
  });
});

test('763 chaos: stacked cane cascades across real budget checkpoint and mission resume', { timeout: ciScale(18_000) }, async (t) => {
  const world = new ProtocolWorld({ inventory: { sugar_cane: 2 } });
  const stalks = [p(1, 64, 0), p(3, 64, 0), p(6, 64, 0)];
  for (const { x, z } of stalks) {
    world.setBlock(p(x, 63, z + 1), 'water');
    for (let y = 64; y <= 66; y++) world.setBlock(p(x, y, z), 'sugar_cane');
  }
  const f = await readyMcp(t, world);
  await withFailureTimeline(t, f.stack, async () => {
    const send = world.send.bind(world), caneId = wireData.itemsByName.sugar_cane.id;
    let delayed, released = false;
    world.send = (name, packet) => {
      if (!released && name === 'set_slot' && packet.windowId === 0 && packet.item?.itemId === caneId) delayed = packet;
      else send(name, packet);
    };
    const runner = f.stack.core.runner, start = runner.start.bind(runner);
    const segments = [];
    runner.start = (opts, dispatch) => {
      if (opts?.playbook !== 'gather') return start(opts, dispatch);
      const segment = { params: opts.params };
      segments.push(segment);
      const handle = segments.length === 1 ? start({ ...opts, maxWriteCalls: 10 }, dispatch) : start(opts, async (id, args, ctx) => {
        if (!released && id === 'mc.observe' && args.what === 'state') {
          await until(() => delayed, 'passive cane pickup');
          released = true;
          send('set_slot', delayed);
          await until(() => f.stack.driver.authoritativeCount('sugar_cane') === delayed.item.itemCount, 'late slot confirmation');
        }
        return dispatch(id, args, ctx);
      });
      handle.done.then((out) => { segment.returned = out.returned; });
      return handle;
    };
    const job = await f.run({ playbook: 'gather', params: { item: 'sugar_cane', net_gain: 9, radius: 12, silent: true } }, 'cane-mission');
    assert.ok(segments.length >= 2);
    assert.equal(segments[0].returned?.status, 'checkpoint');
    assert.equal(segments[0].returned?.reason, 'budget_slice');
    assert.equal(segments[0].returned?.confirmed, 0);
    assert.ok(released && delayed.item.itemCount > 2);
    assert.equal(assertOk(job)?.status, 'ok');
    assert.deepEqual(job.returned.confirmed, { sugar_cane: 9 });
    assert.equal(world.count('sugar_cane'), 11);
  });
});

test('763 chaos: missing crop age is unsafe, immature crops survive, multi-tile sow reuses equip', { timeout: ciScale(16_000) }, async (t) => {
  const world = new ProtocolWorld({ inventory: { wheat_seeds: 12 } });
  const missing = p(1, 64, 0), young = p(0, 64, -1);
  const ripe = [p(1, 64, 1), p(2, 64, 0)], empty = [p(-1, 64, 0), p(0, 64, 1), p(-1, 64, 1)];
  for (const at of [missing, young, ...ripe, ...empty]) world.setBlock(p(at.x, 63, at.z), 'farmland');
  for (const at of [missing, ...ripe]) world.setWheat(at, 7);
  world.setWheat(young, 3);
  const f = await readyMcp(t, world);
  await withFailureTimeline(t, f.stack, async () => {
    const body = f.stack.body, execute = body.execute.bind(body);
    let stripped = 0, equips = 0;
    body.execute = async (id, args, op) => {
      if (id === 'mc.equip' && args.item === 'wheat_seeds') equips++;
      const out = await execute(id, args, op);
      if (id === 'mc.observe' && args.what === 'blocks' && args.includeProps && out.blocks) {
        return {
          ...out,
          blocks: out.blocks.map((b) => {
            if (!b.pos || pKey(b.pos) !== pKey(missing) || !Object.hasOwn(b.properties ?? {}, 'age')) return b;
            const { age, ...properties } = b.properties;
            void age;
            stripped++;
            return { ...b, properties };
          }),
        };
      }
      return out;
    };
    const tend = (action, limit) => f.run({ playbook: 'tend', params: { target: 'wheat', action, limit, silent: true } });
    const harvest = await tend('harvest', 4);
    assert.ok(stripped > 0);
    assert.equal(assertOk(harvest)?.harvested, 2);
    assert.equal(harvest.returned.replanted, 2);
    assert.equal(equips, 1);
    assert.equal(world.stateAt(missing), ageless + 7);
    assert.equal(world.stateAt(young), ageless + 3);
    equips = 0;
    const plant = await tend('replant', empty.length);
    assert.equal(assertOk(plant)?.replanted, empty.length);
    assert.equal(equips, 0);
  });
});

test('MCP chaos: status questions never defer work; directives still defer and raw error codes never leak', { timeout: ciScale(15_000) }, async (t) => {
  let now = Date.now();
  const body = new FakeBodyAdapter({ inventory: { wheat_seeds: 4 } });
  const originalSnapshot = body.snapshot.bind(body);
  const inDanger = () => ({ ...originalSnapshot(), inWater: true, breathState: 'danger', activeReflex: { tier: T.VITAL_ESCAPE, action: 'mc.move', hazard: 'drowning', target: null } });
  body.snapshot = inDanger;
  const execute = body.execute.bind(body);
  body.execute = (id, args, op) => (id === 'mc.dig' ? { status: 'unconfirmed', reason: 'unconfirmed_effect', effects: 'unknown', dispatch: 'sent' } : execute(id, args, op));
  const f = await readyMcp(t, new ProtocolWorld({ ticking: false }), { body, ownerAck: true, ownerAckCooldownMs: 0, commandPolicy: new CommandPolicy({ clock: () => now }) });
  await withFailureTimeline(t, f.stack, async () => {
    const { core } = f.stack;
    core.ownerChat.clock = () => now;
    const ask = (text) => {
      now += 600;
      const before = core.events.seq;
      body.playerChat(OWNER, text);
      const ev = core.events.rows.find(({ event }) => event.type === 'query' && event.seq > before)?.event;
      assert.ok(ev);
      return ev.seq;
    };
    const query = (seq) => core.events.rows.find(({ event }) => event.seq === seq)?.event;
    const failure = await f.run("return await mc.window({action:'craft',item:'stone_hoe',count:1,useTable:false});", 'bad-craft');
    assert.equal(failure.error?.code ?? failure.body_progress?.first_blocker?.code, 'BAD_ARGUMENT');
    const qAfterFail = query(ask('你在干啥？'));
    assert.equal(qAfterFail.local_answered, false);
    assert.equal(body.chatLines.length, 0);
    await f.events();
    const unknown = await f.run('return await mc.dig({pos:{x:1,y:64,z:0}});', 'unknown-break');
    assert.equal(unknown.effects, 'unknown');
    assert.match(unknown.stderr ?? '', /UNCONFIRMED_EFFECT|unconfirmed_effect/i);

    for (const question of ['你在干啥？', '包里有小麦种子吗？']) {
      const seq = ask(question), ev = query(seq);
      assert.equal(ev.local_answered, false);
      assert.equal(ev.local_ack_text, undefined);
      const probe = await f.call('run_script', { code: 'return true;', request_id: `non-directive-${seq}` });
      assert.equal(assertOk(probe), true);
      assert.equal(probe.owner_query_pending, undefined);
      await f.events();
    }
    assert.equal(body.chatLines.length, 0);

    const directive = ask('别挖了，去打怪');
    assert.equal(query(directive).owner_intent, 'directive');
    const deferredProbe = await f.run('return true;', 'priority-directive');
    assert.equal(deferredProbe.state, 'deferred');
    assert.equal(deferredProbe.reason, 'owner_query_pending');
    await f.events();
    ask('别做了停下');
    assert.equal(core.stopLatch.halted, true);
    const generation = core.stopLatch.stopGeneration;
    for (const type of ['respawn', 'dimension']) {
      const epoch = core.epoch;
      body.emit('lifecycle', { epoch, type, dimension: type === 'dimension' ? 'the_nether' : 'overworld' });
      await until(() => core.epoch > epoch && core.state === 'ready', `READY after ${type}`);
      assert.equal(core.stopLatch.halted, true);
      assert.equal(core.stopLatch.stopGeneration, generation);
    }
    for (const line of body.chatLines) {
      assert.doesNotMatch(line, /\b[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+\b/);
      for (const code of Object.values(ERROR_CODES)) assert.ok(!line.includes(code), line);
    }
  });
});

test('763 chaos: owner-near requires at least 90 seconds away', { timeout: ciScale(10_000) }, async (t) => {
  const world = new ProtocolWorld({ ticking: false });
  const far = p(25.5, 64, 0.5), near = p(2.5, 64, 0.5);
  const owner = world.player(OWNER, far);
  const f = await readyMcp(t, world);
  await withFailureTimeline(t, f.stack, async () => {
    const { body, driver } = f.stack;
    driver.bot.physicsEnabled = false;
    await until(() => driver.bot.entities[owner.id]?.username === OWNER, 'owner out of range');
    const clock = replayClock();
    t.after(() => clock.close());
    const arrivals = [];
    body.on('environment', (ev) => { if (ev.type === 'owner_near') arrivals.push(Date.now()); });
    const move = async (at) => {
      const received = once(driver.bot._client, 'entity_teleport');
      world.moveEntity(owner, at);
      await received;
      await replayHealth(f.stack, 20);
    };
    await replayHealth(f.stack, 20);
    clock.add(90_100);
    await move(near);
    assert.equal(arrivals.length, 1);
    await move(far);
    clock.add(89_000);
    await move(near);
    assert.equal(arrivals.length, 1);
    await move(far);
    clock.add(90_100);
    await move(near);
    assert.equal(arrivals.length, 2);
  });
});

test('MCP chaos: 101 expected misses fold, uncertain break survives, zero status lookups', { timeout: ciScale(10_000) }, async (t) => {
  const world = new ProtocolWorld();
  const f = await readyMcp(t, world);
  await withFailureTimeline(t, f.stack, async () => {
    const far = Array.from({ length: 80 }, (_, i) => p(8 + (i % 10), 64, 5 + Math.floor(i / 10)));
    const air = Array.from({ length: 21 }, (_, i) => p(i, 70, 2));
    const at = p(1, 64, 0);
    const job = await stderrStress(f, far, air, at);
    assert.equal(world.block(at), 'air');
    assert.equal(job.effects, 'unknown');
    assert.ok(Buffer.byteLength(job.stderr, 'utf8') < 2048);
    assert.equal(f.stack.core.metricsSnapshot().smoothness.receipt_outcomes.recovery_lookups, 0);
  });
});

// --- Packet replay regressions (from packet-replay-repro.test.js) ---

async function readyStack(t, world, opts = {}) {
  const stack = await protocolStack(world, { syncWaitMs: 25, ...opts });
  t.after(() => stack.close());
  assert.equal((await stack.core.call('connect', { profile: 'local' })).state, 'ready');
  return stack;
}

test('packet replay: no stale drowning, task cancellations or tier-30 preemptions after dry respawn and 180s shallow wading', { timeout: ciScale(25_000) }, async (t) => {
  const world = new ProtocolWorld({ ticking: false });
  const pool = shallowPool(world);
  const stack = await readyStack(t, world);
  await withFailureTimeline(t, stack, async () => {
    await drownAndRespawn(stack, pool);
    const result = await replayWading(stack, pool, {
      withDrowned: true,
      startJob: () => stack.core.call('run_script', { code: 'await mc.wait({durationMs:1400}); return "finished";', request_id: 'resume-after-respawn' }),
    });
    assert.deepEqual(
      { false_drowning_proposals: result.false_drowning_proposals, false_drowning_cancellations: result.false_drowning_cancellations, false_tier30_preemptions: result.false_tier30_preemptions },
      { false_drowning_proposals: 0, false_drowning_cancellations: 0, false_tier30_preemptions: 0 },
    );
  });
});

test('packet replay: foreign air metadata cannot overwrite or pin fresh own air', { timeout: ciScale(12_000) }, async (t) => {
  const world = new ProtocolWorld({ ticking: false });
  const stack = await readyStack(t, world);
  await withFailureTimeline(t, stack, async () => {
    const mob = world.mob('drowned', p(9.5, 64, 9.5));
    await until(() => stack.driver.bot.entities[mob.id]?.name === 'drowned', 'foreign entity spawn');
    await replayAir(stack, 0, mob.id);
    assert.equal(stack.driver.ownAirSupply(), null);
    const readback = [];
    for (const [entity, air] of [[world.selfId, 180], [mob.id, 0], [world.selfId, 255], [mob.id, 45]]) {
      await replayAir(stack, air, entity);
      readback.push([stack.driver.ownAirSupply(), stack.driver.ownOxygenLevel()]);
    }
    assert.deepEqual(readback, [[180, 12], [180, 12], [255, 17], [255, 17]]);
  });
});

test('packet replay: prototype-path pickup retains confirmed navigation edits and pending edit', { timeout: ciScale(20_000) }, async (t) => {
  const world = new ProtocolWorld();
  const stack = await readyStack(t, world, { syncWaitMs: 5000 });
  await withFailureTimeline(t, stack, async () => {
    assert.equal(Object.hasOwn(stack.driver, 'runNavigation'), false);
    const observed = [];
    for (const pending of [false, true]) {
      const at = p(pending ? 6.5 : 3.5, 64, 0.5);
      const edit = p(Math.floor(at.x), 64, 1);
      world.setBlock(edit, 'oak_planks');
      const drop = world.drop(at, 'wheat_seeds');
      await until(() => stack.driver.bot.entities[drop.id]?.metadata?.[8], 'drop item metadata');
      const nav = t.mock.method(NavigationEngine.prototype, 'run', async () => {
        world.setBlock(edit, 'air', undefined, !pending);
        await replayPosition(stack, at);
        assert.ok(world.inPickupRange(drop.at));
        world.advance(2);
        return { dispatched: true, reached: !pending, partial: pending, effects: pending ? 'unknown' : 'confirmed', pos: at, reason: pending ? 'unconfirmed_edit' : null, edits: { broken: pending ? 0 : 1, placed: 0, opened: 0 } };
      });
      try {
        const job = await stack.core.call('run_script', { code: `return await mc.move({entityId:${drop.id},route:"wilderness",timeoutMs:3500});`, request_id: `pickup-${pending}` });
        assert.ok(nav.mock.callCount() > 0);
        assert.equal(world.count('wheat_seeds'), pending ? 2 : 1);
        if (!pending) assert.equal(job.returned?.obtained, 1);
        observed.push({ broken: job.returned.edits?.broken, effects: job.returned.effects });
      } finally { nav.mock.restore(); }
    }
    assert.deepEqual(observed, [{ broken: 1, effects: 'confirmed' }, { broken: 0, effects: 'unknown' }]);
  });
});

test('packet replay: submerged drowned does not cause shallow-seabed escape loop or unarmed rush', { timeout: ciScale(25_000) }, async (t) => {
  const world = new ProtocolWorld({ ticking: false });
  const pool = shallowPool(world);
  const stack = await readyStack(t, world);
  await withFailureTimeline(t, stack, async () => {
    await drownAndRespawn(stack, pool);
    const result = await replayWading(stack, pool, { withDrowned: true });
    assert.deepEqual(
      { false_drowning_proposals: result.false_drowning_proposals, false_escape_successes: result.false_escape_successes, unarmed_rush_proposals: result.unarmed_rush_proposals },
      { false_drowning_proposals: 0, false_escape_successes: 0, unarmed_rush_proposals: 0 },
    );
  });
});

// --- 12670 new 763 fault tests: packet delay & out-of-order jitter + failure timeline diagnostic hook ---

test('763 fault (12670): packet delay and out-of-order jitter keep dig/place confirmations intact', { timeout: ciScale(20_000) }, async (t) => {
  const world = new ProtocolWorld({
    inventory: { iron_pickaxe: 1, oak_planks: 4 },
    packetDelayMs: 20,
    packetJitterMs: 15,
    reorderPackets: true,
  });
  const orePos = p(1, 64, 0);
  world.setBlock(orePos, 'coal_ore', undefined, false);
  const stack = await readyStack(t, world, { syncWaitMs: 6000 });
  await withFailureTimeline(t, stack, async () => {
    const res = await stack.core.call('run_script', {
      request_id: 'jitter-ops',
      code: `
        await mc.equip({ item: 'iron_pickaxe' });
        const dug = await mc.dig({ pos: { x: 1, y: 64, z: 0 }, collect: true });
        await mc.equip({ item: 'oak_planks' });
        const placed = await mc.use({ via: 'block', held: 'oak_planks', aim: { pos: { x: 1, y: 63, z: 0 }, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'oak_planks' } });
        return { dug, placed };
      `,
    });
    const done = res.state === 'running' ? await stack.core.jobs.get(res.job_id).done : res;
    assert.equal(done.state, 'ok', JSON.stringify(done));
    assert.equal(done.returned?.dug?.broken, true, JSON.stringify(done));
    assert.equal(done.returned?.placed?.status, 'ok', JSON.stringify(done));
    assert.equal(world.block(orePos), 'oak_planks');
    assert.equal(world.count('oak_planks'), 3);
    assert.deepEqual(world.errors, []);
  });
});

test('integration diagnostic hook: failure timeline formatter dumps last 15 flight-recorder events and 15 763 packets', async (t) => {
  const world = new ProtocolWorld();
  const stack = await readyStack(t, world, { syncWaitMs: 4000 });
  await stack.core.call('run_script', { request_id: 'diag-probe', code: 'await mc.observe({ what: "state" }); return 1;' });

  const formatted = formatFailureDiagnostics(stack, 15);
  assert.match(formatted, /=== Integration Failure Timeline ===/);
  assert.match(formatted, /conn\.connect/);
  assert.match(formatted, /rpc\.mc\.observe/);
  assert.match(formatted, /763 protocol packets/);

  // Verify withFailureTimeline emits diagnostics on thrown failure without swallowing error
  const seen = [];
  await assert.rejects(
    () => withFailureTimeline({ diagnostic: (msg) => seen.push(msg) }, stack, async () => {
      throw new Error('injected_l2_failure');
    }, 15),
    /injected_l2_failure/,
  );
  assert.equal(seen.length, 1);
  assert.match(seen[0], /rpc\.mc\.observe/);
});

test('763 protocol: 40-slot MC 1.20.1 smithing table opens cleanly and mid-window respawn clears currentWindow (#74, #100)', { timeout: ciScale(20_000) }, async (t) => {
  const world = new ProtocolWorld();
  world.setBlock(p(2, 64, 0), 'smithing_table');
  world.setSlot(36, 'netherite_ingot', 2);
  const stack = await readyStack(t, world, { syncWaitMs: 5000 });
  await withFailureTimeline(t, stack, async () => {
    // Step 1 (#74): end-to-end 40-slot MC 1.20.1 smithing table open, observe, and clean close
    const opened = await stack.core.call('run_script', {
      request_id: 'open-smithing-1201',
      code: `
        const u = await mc.use({ via: 'block', aim: { pos: { x: 2, y: 64, z: 0 } }, want: { window: true } });
        const w = await mc.observe({ what: 'window' });
        const c = await mc.window({ action: 'close' });
        return { u, w, c };
      `,
    });
    const openedDone = opened.state === 'running' ? await stack.core.jobs.get(opened.job_id).done : opened;
    assert.equal(openedDone.state, 'ok');
    assert.equal(openedDone.returned?.u?.status, 'ok');
    assert.equal(openedDone.returned?.w?.inventoryStart, 4);
    assert.equal(openedDone.returned?.w?.slotCount, 40);
    assert.ok(openedDone.returned?.w?.playerSlots?.some((s) => s.name === 'netherite_ingot' && s.count === 2 && s.stackSize === 64));
    assert.equal(openedDone.returned?.c?.status, 'ok');
    assert.equal(stack.driver.bot.currentWindow, null);

    // Step 2 (#100): hold the 40-slot smithing window open inside an active script and fire respawn mid-window
    const holdJob = stack.core.call('run_script', {
      request_id: 'hold-smithing-for-respawn',
      code: `
        await mc.use({ via: 'block', aim: { pos: { x: 2, y: 64, z: 0 } }, want: { window: true } });
        await mc.wait({ durationMs: 8000 });
        return { unexpected: true };
      `,
    });
    await until(
      () =>
        stack.driver.bot.currentWindow != null &&
        stack.driver.ledger.current?.window === stack.driver.bot.currentWindow &&
        !stack.driver.session?.expectingWindowOpen &&
        stack.driver.session?.lastOpenedContainer?.windowId === stack.driver.bot.currentWindow.id &&
        !stack.core.arbiter.lease?.write,
      'smithing window settled open during active script',
      5000,
    );
    const openWin = stack.driver.bot.currentWindow;
    assert.equal(openWin.inventoryStart, 4);
    assert.equal(openWin.slots.length, 40);

    // Synchronous anti-masking probes sampled during respawn before stopControls() microtask runs.
    let closedWin = null;
    let winRightAfterRespawn = 'not_observed';
    let closedWinDuringRespawn = 'not_observed';
    let lastContainerDuringRespawn = 'not_observed';
    let ledgerRightAfterRespawn = 'not_observed';
    const closePacketsBefore = world.trace.filter((e) => e.dir === 'out' && e.name === 'close_window').length;

    stack.driver.bot.once('windowClose', (w) => { closedWin = w; });
    stack.driver.bot.once('respawn', () => {
      winRightAfterRespawn = stack.driver.bot.currentWindow;
      closedWinDuringRespawn = closedWin;
      lastContainerDuringRespawn = stack.driver.session?.lastOpenedContainer ?? null;
      ledgerRightAfterRespawn = stack.driver.ledger.current;
    });

    const epochBefore = stack.core.epoch;
    world.respawn(p(0.5, 64, 0.5));
    await until(() => stack.core.epoch > epochBefore && stack.core.state === 'ready', 'respawn ready after open window', 6000);
    const holdRes = await holdJob;
    const holdDone = holdRes.state === 'running' ? await stack.core.jobs.get(holdRes.job_id).done : holdRes;

    assert.equal(holdDone.state, 'stopped');
    assert.equal(stack.core.arbiter.dirty, false);
    assert.equal(winRightAfterRespawn, null);
    assert.equal(closedWinDuringRespawn, openWin);
    assert.equal(lastContainerDuringRespawn, null);
    assert.equal(ledgerRightAfterRespawn, null);
    assert.equal(world.trace.filter((e) => e.dir === 'out' && e.name === 'close_window').length, closePacketsBefore);
    assert.equal(stack.driver.bot.currentWindow, null);
    assert.equal(stack.driver.ledger.current, null);

    const after = await stack.core.call('run_script', {
      request_id: 'post-respawn-window',
      code: 'return await mc.observe({ what: "window" });',
    });
    const afterDone = after.state === 'running' ? await stack.core.jobs.get(after.job_id).done : after;
    assert.equal(afterDone.state, 'ok');
    assert.equal(afterDone.returned?.isPlayerInventory, true);
  });
});

test('763 wave 3A: full-chain DaemonCore + DriverReflexObserver + AutonomyStack + ActionArbiter reflex arbitration', { timeout: ciScale(25_000) }, async (t) => {
  const world = new ProtocolWorld({
    inventory: {
      diamond_sword: 1,
      iron_pickaxe: 1,
      iron_helmet: 1,
      iron_chestplate: 1,
      iron_leggings: 1,
      iron_boots: 1,
    },
  });
  const oreA = p(1, 64, 0), oreB = p(2, 64, 0);
  world.setBlock(oreA, 'coal_ore', undefined, false);
  world.setBlock(oreB, 'coal_ore', undefined, false);
  // High-value drop nearby verifies Tier 60 never emits movement reflexes.
  world.drop(p(-3.5, 64, 0.5), 'diamond', 1, 999_999);
  const stack = await readyStack(t, world, { syncWaitMs: 20_000 });
  await withFailureTimeline(t, stack, async () => {
    const { core, body, driver } = stack;
    const proposals = [];
    const onReflex = (ev) => proposals.push(ev?.survival ?? ev?.proposal ?? ev);
    body.on('reflex', onReflex);
    try {
      // Foreground job waits briefly so we can ambush mid-task, then mines both coal_ore cleanly across paused_by_reflex.
      const fgPromise = core.call('run_script', {
        request_id: 'fg-reflex-arb',
        code: `
          const targets = [{ x: 1, y: 64, z: 0 }, { x: 2, y: 64, z: 0 }];
          let pauses = 0, dug = 0;
          await mc.wait({ durationMs: 350 });
          for (const pos of targets) {
            for (let attempt = 0; attempt < 5; attempt++) {
              const r = await mc.dig({ pos, collect: true });
              if (r.broken) { dug++; break; }
              if (r.reason === 'paused_by_reflex') { pauses++; continue; }
              if (r.reason === 'air') { dug++; break; }
            }
          }
          return { dug, pauses };
        `,
      });
      await until(() => core.arbiter.lease?.tier === T.COGNITIVE_TASK, 'foreground cognitive lease active');

      // Ambush with close hostile zombie + damage so DriverReflexObserver triggers Tier 30 COMBAT_DEFENSE.
      const zombie = world.mob('zombie', p(0.5, 64, 2.5));
      await until(() => driver.bot.entities[zombie.id]?.name === 'zombie', 'zombie tracked');
      world.setHealth(18);
      const tier30Lease = await until(
        () => core.arbiter.lease?.tier === T.COMBAT_DEFENSE && core.arbiter.lease,
        'Tier 30 combat lease acquired via full observer chain',
        5000,
      );

      // While Tier 30 combat is active, Tier 20 MUST NOT preempt it.
      assert.equal(core.arbiter.canPreempt(T.THREAT_RESPONSE), false, 'Tier 20 must never preempt active Tier 30');
      const tier20Attempt = await core.runReflex({
        id: 'mc.move',
        args: { awayFrom: p(0.5, 64, 2.5), distance: 6, route: 'safe', maxBreak: 0, maxPlace: 0, timeoutMs: 1500 },
        tier: T.THREAT_RESPONSE,
        reason: 'creeper_fuse',
        epoch: core.epoch,
        stopGeneration: core.stopLatch.stopGeneration,
        sampleAt: Date.now(),
      }).catch((err) => ({ rejectedCode: err?.code ?? 'error' }));
      assert.notEqual(tier30Lease.revokeReason, 'preempted', 'active Tier 30 combat lease must not be preempted by Tier 20');
      assert.ok(tier20Attempt?.rejectedCode || tier20Attempt?.status !== 'ok', `Tier 20 should not supersede Tier 30: ${JSON.stringify(tier20Attempt)}`);

      // Wait for Tier 30 to kill the zombie and foreground task to cleanly resume & complete.
      const fgStart = await fgPromise;
      const fgDone = fgStart.state === 'running' ? await core.jobs.get(fgStart.job_id).done : fgStart;
      assert.equal(fgDone.state, 'ok', JSON.stringify(fgDone));
      assert.equal(fgDone.effects, 'confirmed', JSON.stringify(fgDone));
      assert.equal(fgDone.returned?.dug, 2, JSON.stringify(fgDone));
      assert.equal(world.entities.has(zombie.id), false, 'Tier 30 combat must defeat ambushing zombie');
      assert.equal(proposals.filter((q) => q?.tier === T.IDLE_AUTONOMY && q?.id === 'mc.move').length, 0, 'Tier 60 must emit zero movement reflexes');
      const reflexSnap = core.metricsSnapshot().smoothness.reflex;
      assert.ok((reflexSnap.actions?.['mc.move']?.failed ?? 0) <= 1, `reflex mc.move failures must be <= 1: ${JSON.stringify(reflexSnap)}`);
    } finally {
      body.off('reflex', onReflex);
    }
  });
});
