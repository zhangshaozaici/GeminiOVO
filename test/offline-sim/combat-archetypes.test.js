import assert from 'node:assert/strict';
import test from 'node:test';
import minecraftData from 'minecraft-data';
import BlockFactory from 'prismarine-block';
import { Physics, PlayerState } from 'prismarine-physics';
import { Vec3 } from 'vec3';
import { AutonomyStack, AUTONOMY_TIERS as T } from '../../dist/body/autonomy-stack.js';
import { CombatEncounter } from '../../dist/body/combat/encounter.js';
import { ProjectileShotTracker } from '../../dist/body/combat/projectile-763.js';
import { TerrainView } from '../../dist/body/navigation/terrain.js';
import { WorldGeometry } from '../../dist/body/navigation/work-geometry.js';
import { computeArmorAndToughness, DamageWindowTracker } from '../../dist/body/world-query/threat-sample.js';

const VERSION = '1.20.1';
const data = minecraftData(VERSION);
const Block = BlockFactory(VERSION);
const p = (x, z, y = 64) => new Vec3(x, y, z);
const distance = (a, b) => a.distanceTo(b);
const angle = yaw => new Vec3(-Math.sin(yaw), 0, -Math.cos(yaw));
const norm = (v, n = 1) => v.norm() ? v.scaled(n / v.norm()) : v;
const tickMs = 50;
const armorSlots = { head: 5, torso: 6, legs: 7, feet: 8 };
const ironArmor = { head: 'iron_helmet', torso: 'iron_chestplate', legs: 'iron_leggings', feet: 'iron_boots' };
const item = (name, slot, count = 1) => ({ name, slot, count });
const meleeStats = {
  diamond_sword: { damage: 7, rechargeTicks: 13 },
  stone_sword: { damage: 5, rechargeTicks: 13 },
  bare: { damage: 1, rechargeTicks: 5 },
};

// 763 player kinematics are the same Prismarine Physics engine used by Mineflayer.
// The independent mob/server oracle below models normal-difficulty encounters at 20 TPS:
// attack cooldown, hurt resistance, projectile hits, creeper swelling, food & health receipts.
const mobs = {
  creeper:    { hp: 20, speed: 0.105 },
  skeleton:   { hp: 20, speed: 0.105, projectile: 'arrow', ranged: 14, windup: 20, interval: 30 },
  stray:      { hp: 20, speed: 0.105, projectile: 'arrow', ranged: 14, windup: 20, interval: 30 },
  pillager:   { hp: 24, speed: 0.12, projectile: 'arrow', ranged: 12, windup: 25, interval: 30 },
  drowned:    { hp: 20, speed: 0.095, armor: 2, hit: 3 },
  trident:    { hp: 20, speed: 0.095, armor: 2, projectile: 'trident', ranged: 10, windup: 12, interval: 40 },
  zombie:     { hp: 20, speed: 0.115, armor: 2, hit: 3 },
  husk:       { hp: 20, speed: 0.115, armor: 2, hit: 3 },
  spider:     { hp: 16, speed: 0.145, hit: 2, climb: true },
  cave_spider:{ hp: 12, speed: 0.14, hit: 2, climb: true, poison: true },
  witch:      { hp: 26, speed: 0.105, projectile: 'potion', ranged: 9, windup: 10, interval: 55 },
  slime:      { hp: 16, speed: 0.16, hit: 4, size: 4 },
  magma_cube: { hp: 4, speed: 0.14, hit: 4, size: 2, armor: 6 },
  phantom:    { hp: 20, speed: 0.29, hit: 6 },
  enderman:   { hp: 40, speed: 0.19, hit: 7 },
  piglin:     { hp: 16, speed: 0.13, hit: 5 },
};

function scene(shape) {
  const floor = (x, z) => {
    if (shape === 'ridge' && (z >= 1 && (x >= 0 || z >= 6))) return 53;
    if (shape === 'island' && (x !== 0 || (z !== 0 && z !== -3))) return 53;
    if (shape === 'shore' && z >= 1) return 59;
    return 63;
  };
  const getBlock = q => {
    const x = Math.floor(q.x), y = Math.floor(q.y), z = Math.floor(q.z);
    const ground = floor(x, z);
    const masonry = shape === 'doorway' && z === 2 && x !== 0 && Math.abs(x) <= 4 ||
      shape === 'choke' && x !== 0 && z >= -5 && z <= 4 ||
      shape === 'cave' && (Math.abs(x) > 1 && z < 2 || z === 2 && x !== 0 && Math.abs(x) <= 4);
    const wall = y >= 64 && (masonry && y <= 66 || shape === 'cover' && x === -1 && z === -3 && y <= 65);
    const name = wall || y <= ground ? 'stone' : shape === 'shore' && ground === 59 && y < 64 ? 'water' : 'air';
    const b = Block.fromStateId(data.blocksByName[name].defaultState, 0);
    b.position = new Vec3(x, y, z);
    return b;
  };
  return { floor, getBlock, terrain: new TerrainView({ rawBlock: getBlock }, data).cached() };
}

const cases = [
  ['Creeper calm / flat', 'flat', [['creeper', 0.5, -3.1]]],
  ['Creeper fusing / flat', 'flat', [['creeper', 0.5, -1.95, { fuse: 9 }]]],
  ['Creeper powered / flat', 'flat', [['creeper', 0.5, -2.1, { powered: true }]]],
  ['Creeper calm / ridge', 'ridge', [['creeper', 0.5, -2.6]]],
  ['Creeper fusing / ridge', 'ridge', [['creeper', 0.5, -2, { fuse: 8 }]]],
  // The charged fuse reaches its blast before a run can be certified around the lip.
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
  ['5 mixed / shore', 'shore', [['zombie', 0.5, -4.5], ['husk', -4, -2], ['spider', 4, -2.5],
    ['drowned', -4, 1.4, { y: 63.5 }], ['skeleton', 4, -6]], { hpBudget: 2 }],
  ['Disengage / eat / recover / re-engage', 'flat', [['zombie', 0.5, -2.5], ['husk', 4, 0.5]], { hp: 7, food: 12, recover: true }],
  ...['flat', 'doorway'].flatMap(map => [2, 8, 12].map(gap => [
    `Naked vs skeleton / ${gap}m / ${map}`, map, [['skeleton', 0.5, 0.5 - gap]],
    { items: [], escape: true, hpBudget: 4 },
  ])),
  ...[0, 2].map(defensiveEditAllowance => [
    `Bread and cobble / edit allowance ${defensiveEditAllowance}`, 'doorway', [['skeleton', 0.5, -7.5]],
    { items: [item('cobblestone', 36, 16), item('bread', 38, 3)], food: 12, escape: true, defensiveEditAllowance },
  ]),
  ['Late-seen charged creeper / zombie seals the chute', 'choke', [
    ['creeper', 0.5, -1.95, { powered: true, fuse: 24, hiddenFuse: true }], ['zombie', 0.5, 1.55],
  ], { blockBlast: true, hpBudget: 5 }],
  ['Skeleton crossfire / mid-HP', 'doorway', [
    ['skeleton', 0.5, -7.5, { inbound: true }], ['skeleton', -6, -4], ['skeleton', 6, -4],
  ], { items: [item('stone_sword', 36)], hp: 13, hpBudget: 8, escape: true }],
  ...[6, 11].map(hp => [`Cave swarm / ${hp} HP`, 'cave', [
    ['zombie', 0.5, -2.1], ['husk', -0.5, -1.8], ['cave_spider', 1.5, -1.4], ['zombie', 1.2, -3],
  ], { items: [item('stone_sword', 36)], hp, hpBudget: 4, escape: true }]),
];

function makeArena(shape, spawn, options) {
  const { floor, getBlock, terrain } = scene(shape);
  const physics = Physics(data, { getBlock });
  const world = { getBlock };
  const geometry = new WorldGeometry(terrain);
  const abort = new AbortController();
  const autonomy = new AutonomyStack({ epoch: 1 }).ensureSlotRules();
  const counts = { hpLost: 0, falls: 0, straightBack: 0, preemptions: 0, kills: 0, exploded: 0,
    diagonal: 0, meals: 0, blocked: 0, shots: 0, sprintHits: 0, drownTicks: 0, switches: 0, leases: 0,
    escapeSprints: 0, attacks: 0, cornerCounters: 0, blastBlocks: 0, playerHits: 0, movingEatTicks: 0 };
  const trace = [];
  const frames = [];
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
  const self = { id: 1, width: 0.6, height: 1.8, eyeHeight: 1.62, position: p(0.5, 0.5), velocity: p(0, 0, 0),
    onGround: true, yaw: 0, pitch: 0, effects: {}, attributes: {} };
  const player = options.movingPlayer && { id: 2, type: 'player', username: 'Bystander', width: .6, height: 1.8,
    position: p(-2.5, options.movingPlayer === 'bow' ? .2 : -2), velocity: p(.5, 0, 0), isValid: true };
  const hp = options.hp ?? 20;
  damageTracker.reset(hp);
  const session = { damageTracker, shotTracker: new ProjectileShotTracker({ epoch, shooterEntityId: 1, clock: now }),
    lastThreatSample: computeArmorAndToughness(Object.fromEntries(
      Object.entries(armorSlots).map(([dest, slot]) => [dest, kit.find(it => it.slot === slot)]))),
    shieldRaised: false };
  if (options.warmShield) {
    shieldAt = 0;
    shieldActive = true;
    session.shieldRaised = true;
    session.shieldRaisedAt = now() - 250;
  }
  const bot = {
    version: VERSION, entity: self, entities, inventory: { slots: Array(46).fill(null) },
    heldItem: kit.find(i => i.slot === 36) ?? null, quickBarSlot: 0, game: { dimension: 'overworld' },
    health: hp, food: options.food ?? 20,
    controlState: controls, jumpTicks: 0,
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
      if (offhand && this.inventory.slots[45]?.name === 'shield') {
        shieldAt = time;
        shieldActive = true;
      }
      else if (bot.heldItem?.name === 'bow') draw = time;
    },
    deactivateItem() {
      shieldAt = -1;
      shieldActive = false;
      if (draw == null) return;
      const power = Math.min(1, (time - draw) / 20);
      draw = null;
      if (power < 0.15) return;
      const facing = angle(self.yaw).scaled(Math.cos(self.pitch));
      facing.y = Math.sin(self.pitch);
      launch('arrow', self.position.offset(0, 1.62, 0), facing.scaled((power * power + 2 * power)), 1);
      counts.shots++;
    },
    attack(target) {
      counts.attacks++;
      if (session.combat?.preview()?.cornerCounter) counts.cornerCounters++;
      assert.notEqual(target.type, 'player', 'players must not be targeted');
      if (player && self.onGround && !controls.sprint && bot.heldItem?.name.endsWith('_sword') &&
          distance(player.position, self.position) < 3 && distance(player.position, target.position) < 1.6) counts.playerHits++;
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
      target.velocity = norm(target.position.minus(self.position).offset(0, self.position.y - target.position.y, 0),
        controls.sprint ? 0.71 : 0.36);
      target.stagger = time + (controls.sprint ? 6 : 4);
    },
  };
  for (const it of kit) bot.inventory.slots[it.slot] = it;

  function create(name, x, z, flags = {}) {
    const spec = mobs[name];
    const actual = name === 'trident' ? 'drowned' : name;
    const def = data.entitiesByName[actual];
    const metadata = [];
    if (actual === 'creeper') {
      metadata[16] = flags.fuse ? 1 : -1;
      metadata[17] = Boolean(flags.powered);
      metadata[18] = Boolean(flags.ignited);
    }
    if (actual === 'enderman') metadata[17] = true;
    if (actual === 'piglin') metadata[15] = 4;
    if (spec.size) metadata[16] = spec.size;
    const m = { id: nextId++, name: actual, type: def.type, metadata, uuid: `mob-${nextId}`, isValid: true,
      position: p(x, z, flags.y ?? 64), velocity: p(0, 0, 0), width: spec.size ? 0.52 * spec.size : def.width,
      height: spec.size ? 0.52 * spec.size : def.height, spec, health: spec.hp, charge: 0, nextRanged: 0,
      stagger: 0, hurtUntil: 0, fuse: flags.fuse ?? 0, origin: p(x, z, flags.y ?? 64), nextAttack: 0 };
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
    const at = m.position.offset(0, m.height * 0.8, 0);
    const delta = self.position.offset(0, 0.92, 0).minus(at);
    const name = m.spec.projectile;
    const speed = name === 'potion' ? 0.75 : name === 'trident' ? 1.6 : 1.55;
    const ticks = Math.hypot(delta.x, delta.z) / speed;
    delta.y += 0.025 * ticks * Math.max(0, ticks - 1);
    launch(name, at, norm(delta, speed), m.id);
  }

  function dealDamage(raw, origin, name, source, unblockable = false) {
    if (bot.health <= 0) return false;
    const to = origin.minus(self.position);
    if (!unblockable && shieldActive && shieldAt >= 0 && session.shieldRaised && time - shieldAt >= 5 && angle(self.yaw).dot(to) > 0) {
      counts.blocked++;
      if (name === 'explosion') counts.blastBlocks++;
      return false;
    }
    const inHurtWindow = time < invulnerableUntil;
    const newDamage = raw - (inHurtWindow ? lastRawDamage : 0);
    if (newDamage <= 0) return false;
    const { armor, toughness } = session.lastThreatSample;
    const hurt = Math.min(bot.health, unblockable ? newDamage : armorHurt(newDamage, armor, toughness));
    counts.hpLost += hurt;
    bot.health -= hurt;
    damageTracker.recordSample(bot.health, 0, now(), source, name);
    if (!inHurtWindow) invulnerableUntil = time + 10;
    lastRawDamage = raw;
    trace.push([time, name, +bot.health.toFixed(2)]);
    if (name === 'mob_attack') self.velocity.add(norm(p(-to.x, -to.z, 0), 0.34));
    return true;
  }

  function armorHurt(damage, armor, toughness = 0) {
    return damage * (1 - Math.min(20, Math.max(armor * 0.2, armor - damage / (2 + toughness / 4))) / 25);
  }

  function mobDamage(target, damage, kind, directId) {
    if (time < target.hurtUntil) return;
    target.hurtUntil = time + 10;
    target.health -= armorHurt(damage, target.spec.armor ?? 0);
    session.combat?.tracker.onDamageEvent({ epoch, targetId: target.id, targetUuid: target.uuid,
      causeId: 1, directId, damageType: kind, at: now(), fatal: target.health <= 0 });
    if (target.health > 0) return;
    counts.kills++;
    trace.push([time, 'kill', target.name]);
    session.combat?.closed.add(target.id);
    session.combat?.tracker.onEntityStatus({ epoch, entityId: target.id, entityUuid: target.uuid, status: 3, at: now() });
    delete entities[target.id];
  }

  function mobTick(m) {
    const { spec, position } = m;
    const d = self.position.minus(position);
    const dist = d.norm();
    const los = terrain.clearRay(position.offset(0, m.height * 0.8, 0), self.position.offset(0, 1.62, 0));
    const ground = Math.floor(position.x), row = Math.floor(position.z);
    const wet = shape === 'shore' && floor(ground, row) === 59;
    if (m.name === 'creeper') {
      const swelling = m.metadata[18] || (los && dist < (m.metadata[16] > 0 ? 7 : 3));
      m.metadata[16] = swelling ? 1 : -1;
      m.fuse = Math.max(0, m.fuse + (swelling ? 1 : -1));
      delete m.fuseTicks; // remaining progress is not sent by vanilla
      if (m.fuse >= 30) {
        const radius = m.metadata[17] ? 12 : 6;
        const e = Math.max(0, 1 - dist / radius);
        if (e > 0 && los) dealDamage(Math.floor((e * e + e) * 3.5 * radius + 1), position, 'explosion', m.id);
        counts.exploded++;
        trace.push([time, 'explosion', m.name]);
        session.combat?.closed.add(m.id);
        delete entities[m.id];
        return;
      }
    }
    if (m.name === 'phantom') {
      const dive = time % 46 < 28;
      m.diving = dive;
      const to = dive ? self.position.offset(0, 1.2, 0) : m.origin.offset(0, 1, 0);
      m.velocity = time < m.stagger ? m.velocity.scaled(0.62) : norm(to.minus(position), Math.min(spec.speed, position.distanceTo(to)));
    } else if (time < m.stagger) {
      m.velocity = m.velocity.scaled(0.68);
    } else {
      const winding = spec.projectile && los && dist <= spec.ranged && time >= m.nextRanged;
      m.charge = winding ? m.charge + 1 : 0;
      m.metadata[8] = winding ? 1 : 0;
      if (winding && m.charge >= spec.windup) {
        shoot(m);
        m.nextRanged = time + spec.interval;
        m.charge = 0;
      }
      const stop = winding || (spec.projectile && los && dist <= spec.ranged * 0.75) ||
        (m.name === 'creeper' && m.metadata[16] > 0);
      const move = stop ? p(0, 0, 0) : norm(p(d.x, d.z, 0), Math.min(Math.hypot(d.x, d.z), wet ? spec.speed * 1.1 : spec.speed));
      move.y = spec.size ? ((time + m.id) % 13 < 6 ? 0.12 : -0.12) : (wet ? 0 : Math.max(-0.22, 64 - position.y));
      m.velocity = move;
    }
    const q = position.plus(m.velocity);
    const probe = terrain.at(q);
    if (!probe.isFullBlock && (floor(Math.floor(q.x), Math.floor(q.z)) === 63 || shape === 'shore')) {
      q.y = Math.max(m.name === 'drowned' && terrain.at(q.offset(0, -0.6, 0)).isWater ? 63.45 : 64, q.y);
      m.position = q;
    } else if (spec.climb && probe.isFullBlock) {
      m.position = position.offset(0, 0.16, 0);
    }
    const close = spec.size ? 0.6 * spec.size : spec.climb ? Math.sqrt(4.6) :
      m.name === 'enderman' ? 2.45 : Math.hypot(m.width * 2, Math.sqrt(0.6));
    if (spec.hit && los && dist <= close && time >= m.nextAttack) {
      if (dealDamage(spec.hit, position, 'mob_attack', m.id) && spec.poison) poison = 4 * 20;
      m.nextAttack = time + 20;
    }
  }

  function projectileTick(e) {
    const start = e.position, end = start.plus(e.velocity);
    const target = e.shooterId === 1 ? Object.values(entities).find(m => (m.spec || m.type === 'player') && m.name !== 'enderman' &&
      segmentHits(start, end, m.position, m.width, m.height)) : self;
    const hit = target && segmentHits(start, end, target.position, target.width, target.height);
    if (!terrain.clearRay(start, end) || hit) {
      if (hit && target.type === 'player') counts.playerHits++;
      else if (hit && target !== self) mobDamage(target, 8, 'arrow', e.id);
      else if ((hit || e.name === 'potion' && distance(self.position.offset(0, 0.9, 0), end) < 3) && e.shooterId !== 1) {
        dealDamage(e.name === 'trident' ? 8 : e.name === 'potion' ? 6 : 4, start, e.name, e.shooterId, e.name === 'potion');
      }
      delete entities[e.id];
    } else {
      e.position = end;
      e.velocity = e.velocity.scaled(0.99).offset(0, -0.05, 0);
      if (distance(e.position, self.position) > 32) delete entities[e.id];
    }
  }

  function segmentHits(start, end, feet, width, height) {
    const d = end.minus(start), center = feet.offset(0, height / 2, 0);
    const u = Math.max(0, Math.min(1, center.minus(start).dot(d) / d.dot(d)));
    const q = start.plus(d.scaled(u));
    return Math.hypot(q.x - feet.x, q.z - feet.z) <= width / 2 + 0.16 && q.y >= feet.y && q.y <= feet.y + height;
  }

  for (const spec of spawn) create(...spec);
  if (player) entities[player.id] = player;
  const driver = {
    session, data, autonomy, epoch, stopGeneration: 0, terrain: () => terrain, geometry: () => geometry,
    workPose: () => WorldGeometry.pose(self), authoritativeItems: () => kit.filter(i => i.count > 0),
    ledger: { item: slot => bot.inventory.slots[slot], slotRevision: () => 0 },
    equip: async (item, op) => { op.guard(); bot.setQuickBarSlot(item.slot - 36); },
    v5Use(args, op) {
      op.guard();
      const food = data.foodsByName[args.held];
      assert.ok(food && bot.heldItem?.name === args.held, 'eat an actual held food');
      assert.equal(session.shieldRaised, false, 'shield is released before eating');
      return new Promise((resolve, reject) => {
        const cancel = () => { eat = null; reject(op.signal.reason); };
        op.signal.addEventListener('abort', cancel, { once: true });
        eat = { until: time + 32, complete() {
          op.signal.removeEventListener('abort', cancel);
          bot.heldItem.count--;
          bot.food = Math.min(20, bot.food + food.foodPoints);
          saturation = Math.min(bot.food, saturation + food.saturation);
          trace.push([time, 'eat', bot.health]);
          counts.meals++;
          eat = null;
          resolve({ effects: 'confirmed' });
        } };
      });
    },
  };

  function waitTick(signal) {
    signal.throwIfAborted();
    time++;
    if (controls.back && (controls.left || controls.right)) counts.diagonal++;
    if (controls.sprint && ['take_cover', 'break_contact'].includes(autonomy.combatEpisodeStore.lastDisposition)) counts.escapeSprints++;
    if (eat && (controls.forward || controls.back || controls.left || controls.right)) counts.movingEatTicks++;
    const state = new PlayerState(bot, controls);
    if (eat || draw != null || selfTickUsingShield()) {
      // Mineflayer's inputs are booleans; apply vanilla item-use movement slowdown to the oracle.
      state.control = { ...controls, forward: 0.2 * controls.forward, back: 0.2 * controls.back,
        left: 0.2 * controls.left, right: 0.2 * controls.right, sprint: false };
    }
    physics.simulatePlayer(state, world).apply(bot);
    if (player) {
      player.position = player.position.offset(Math.min(player.velocity.x, Math.max(0, .5 - player.position.x)), 0, 0);
      if (player.position.x >= .5) player.velocity = p(0, 0, 0);
    }
    if (!fallen && self.position.y < 62.5 && shape === 'ridge') { counts.falls++; fallen = true; }
    if (self.isInWater && terrain.at(self.position.offset(0, 1.62, 0)).isWater) counts.drownTicks++;
    for (const m of Object.values(entities)) if (m.spec) mobTick(m);
    for (const e of Object.values(entities)) if (e.type === 'projectile') projectileTick(e);
    if (eat && time >= eat.until) eat.complete();
    if (poison > 0 && poison-- % 25 === 0 && bot.health > 1) dealDamage(1, self.position, 'poison', null, true);
    if (bot.food === 20 && saturation > 0 && bot.health < 20 && bot.health > 0 && time % 10 === 0) {
      bot.health = Math.min(20, bot.health + 1);
      saturation = Math.max(0, saturation - 1.5);
      damageTracker.recordSample(bot.health, 0, now());
      if (!recovered && options.recover && bot.health >= 16) {
        recovered = true;
        trace.push([time, 'recovered', bot.health]);
      }
    }
    // Submit the old raw planner's retreat request while fusing/wounded; the stack
    // must use the active Encounter's real response rather than that stale request.
    const visible = Object.values(entities).filter(m => m.spec);
    const obs = new Map(visible.length ? [[T.THREAT_RESPONSE, {
      id: 'mc.move', args: { awayFrom: visible[0].position, distance: 8, route: 'safe' },
    }]] : []);
    obs.threatSample = { threats: visible, pos: self.position, hp: bot.health, food: bot.food, damageWindow: damageTracker.snapshot(now()) };
    const arbitration = autonomy.evaluate({ obs, epoch, stopGeneration: 0, sampleAt: now(), activeSlotTier: T.COMBAT_DEFENSE });
    if (arbitration.preempts && arbitration.proposal?.tier === T.THREAT_RESPONSE) counts.preemptions++;
    if (process.env.COMBAT_TRACE) {
      const d = session.combat?.preview?.();
      frames.push([time, +self.position.x.toFixed(2), +self.position.y.toFixed(2), +self.position.z.toFixed(2),
        Object.keys(controls).filter(k => controls[k]).join('/'), d?.target?.entity.name, d?.action, d?.step?.side,
        d?.shield, d?.exit?.side, d?.disposition, d?.reason, d?.impacts?.map(i => [i.kind, Math.round(i.ms), Math.round(i.damage)]),
        d?.step?.pos, d?.retreatTo,
        visible.map(m => [m.name, +m.position.x.toFixed(2), +m.position.z.toFixed(2)])]);
    }
  }
  const selfTickUsingShield = () => shieldActive && session.shieldRaised;
  return {
    counts, trace, now, bot, frames, player,
    brokeContact() {
      return Object.values(entities).filter(m => m.spec).every(m => {
        const eye = m.position.offset(0, m.height * 0.8, 0);
        return distance(m.position, self.position) > (m.spec.ranged ?? 4) ||
          !terrain.clearRay(eye, self.position.offset(0, 1.62, 0));
      });
    },
    async run() {
      const deadline = now() + 30_000;
      const receipts = [];
      let receipt;
      do {
        counts.leases++;
        receipt = await new CombatEncounter({
          driver, op: { bot, epoch, stopGeneration: 0, signal: abort.signal, deadline,
            guard() { abort.signal.throwIfAborted(); assert.ok(bot.health > 0, 'bot survived'); }, isReflex: true },
          clock: now, waitTick, opts: { radius: 24, maxHits: 12,
            mode: options.movingPlayer === 'bow' ? 'ranged' : options.bow ? 'auto' : 'melee', timeoutMs: 30_000,
            defensiveEditAllowance: options.defensiveEditAllowance },
        }).run();
        receipts.push(receipt);
      } while (receipt.status === 'ok' && receipt.hits + receipt.shotsFired === 12 &&
        now() < deadline && Object.values(entities).some(e => e.spec));
      return receipts;
    },
  };
}

for (const [name, map, spawn, options = {}] of cases) {
  test(name, { timeout: 10_000 }, async t => {
    const arena = makeArena(map, spawn, options);
    const startedAt = arena.now();
    const receipts = await arena.run();
    const { hpLost, falls, straightBack, preemptions, kills, exploded } = arena.counts;
    const blockedBlast = options.warmShield || options.blockBlast;
    const complete = options.escape ? arena.bot.health > 0 && arena.brokeContact()
      : blockedBlast ? exploded === 1 && arena.counts.blastBlocks === 1 && arena.bot.health > 0 : kills === spawn.length;
    t.diagnostic(JSON.stringify({ ...arena.counts, hpLost: +hpLost.toFixed(2), mobs: spawn.length, complete }));
    const why = JSON.stringify({ receipts, pos: arena.bot.entity.position, trace: arena.trace,
      frames: arena.frames.filter(([tick]) => tick <= 30 || arena.trace.some(([t]) => Math.abs(tick - t) <= 5)).slice(0, 90) });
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

test('A moving player crosses the melee sweep and the bow line without taking a hit', async t => {
  await t.test('melee', async () => {
    const arena = makeArena('flat', [['zombie', .5, -3.8]], { movingPlayer: 'sweep' });
    const [receipt] = await arena.run();
    assert.match(receipt.reason, /player.*sweep/i);
    assert.ok(arena.player.position.x >= -.5);
    assert.deepEqual([arena.counts.attacks, arena.counts.playerHits], [0, 0]);
  });
  await t.test('bow', async () => {
    const arena = makeArena('flat', [['skeleton', .5, -9]], { bow: true, movingPlayer: 'bow' });
    await assert.rejects(arena.run(), /Player in bow line/);
    assert.ok(arena.player.position.x > -2.5);
    assert.deepEqual([arena.counts.shots, arena.counts.playerHits], [0, 0]);
  });
});
