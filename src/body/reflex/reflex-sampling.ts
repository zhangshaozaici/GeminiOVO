import type { DriverSession, MineflayerDriverHost } from '../driver-types.js';
import { isGhastCharging } from '../../contracts/index.js';
import { geometryPoseOf } from './type-adapters.js';
import { WorldGeometry } from '../navigation/index.js';
import { distance } from '../navigation/terrain.js';
import { resolveAttackCooldownMs } from '../combat/melee.js';
import { isAggressiveEntity, isCreeperFusing, rangedMaxRangeFor } from '../combat/targeting.js';
import { isDeflectableProjectile, isHostileEntity, isNonCombatEntity, isPlayerEntity } from '../../policy/entity-policy.js';
import { buildThreatSample, isRangedThreatEntity, sampleHazardClouds, sampleHostileProjectiles } from '../world-query/index.js';
import { equipmentSlots, handSlot, safeDroppedItem } from '../inventory/player-slots.js';
import { computeAttributeValue, dayPhaseFromTime, xyz } from '../world/driver-helpers.js';
import {
  isRecord,
  type CombatEntitiesOptions,
  type CombatEntitySnapshot,
  type PlayerDistanceEntry,
  type ReflexBotLike,
  type ReflexEmitFn,
  type ReflexEntityLike,
  type TerrainViewLike,
  type TrackedDropCandidate,
  type Vec3Like,
} from './types.js';

export type ReflexSession = DriverSession & {
  lastReflexInWater?: boolean;
};

export interface ComputeThreatSampleOptions {
  radius?: number;
  geometry?: WorldGeometry | null;
  threatsOverride?: ReadonlyArray<CombatEntitySnapshot> | null;
  rawEntities?: ReadonlyArray<ReflexEntityLike> | null;
  checkSight?: boolean;
}

export type ThreatSampleOutput = ReturnType<typeof buildThreatSample> & {
  airSupply: number | null;
  oxygenLevel: number | null;
  rangedCount: number;
};

export type { WorldGeometry };

export interface ReflexEntityScanResult {
  ownerPlayers: PlayerDistanceEntry[];
  rawWithin24: ReflexEntityLike[];
  playersWithin12: PlayerDistanceEntry[];
  dropsWithin6: TrackedDropCandidate[];
  hasNearbyThreats: boolean;
  hasNewCloseHostile: boolean;
  hasNewFusingCreeper: boolean;
  currentHostiles: Set<number>;
  currentCloseHostiles: Set<number>;
  currentFusingCreepers: Set<number>;
}

export interface ReflexLosResolution {
  entities: CombatEntitySnapshot[];
  cachedGeometry: WorldGeometry | null;
  getGeometry: () => WorldGeometry;
}

function isPlayerDistanceEntry(
  entry: PlayerDistanceEntry | ReflexEntityLike | undefined,
): entry is PlayerDistanceEntry {
  return isRecord(entry) && 'e' in entry && isRecord(entry.e) && typeof entry.d === 'number';
}

export function createWorldGeometry(terrain: TerrainViewLike): WorldGeometry {
  return new WorldGeometry(terrain);
}

export function recentAttackers(
  s: ReflexSession | { attackers?: Map<number, { at: number; entity?: unknown }> } | object,
  bot: { entities?: Record<string, unknown> },
  now: number,
): Set<number> {
  const rawAttackers = 'attackers' in s ? s.attackers : undefined;
  if (!(rawAttackers instanceof Map)) return new Set();
  const attackers: Map<number, { at: number; entity?: unknown }> = rawAttackers;
  for (const [id, hit] of attackers) if (now - hit.at > 4000 || hit.entity !== bot.entities?.[id]) attackers.delete(id);
  return new Set(attackers.keys());
}

export function recentOwnerAttackers(
  s: ReflexSession | { ownerAttackers?: Map<number, { at: number; entity?: unknown }> } | object,
  bot: { entities?: Record<string, unknown> },
  now: number,
): Set<number> {
  const raw = 'ownerAttackers' in s ? s.ownerAttackers : undefined;
  if (!(raw instanceof Map)) return new Set();
  const map: Map<number, { at: number; entity?: unknown }> = raw;
  for (const [id, hit] of map) if (now - hit.at > 10_000 || hit.entity !== bot.entities?.[id]) map.delete(id);
  return new Set(map.keys());
}

export function collectCombatEntities(
  driver: MineflayerDriverHost,
  radius: number,
  bot: ReflexBotLike = driver.bot,
  checkSight = true,
  sharedGeometry: WorldGeometry | null = null,
  { sightFilter = null, rawEntities = null }: CombatEntitiesOptions = {},
): CombatEntitySnapshot[] {
  const botPos = bot?.entity?.position;
  if (!botPos) return [];
  const s = driver.session, pose = geometryPoseOf(driver);
  const g = checkSight ? (sharedGeometry ?? new WorldGeometry(driver.terrain().cached())) : null;
  const source: ReadonlyArray<ReflexEntityLike | undefined> = rawEntities ?? Object.values(bot.entities ?? {});
  const out: CombatEntitySnapshot[] = [];
  for (const e of source) {
    if (!e || e === bot.entity || !e.position || e.isValid === false) continue;
    if (typeof e.id !== 'number' || !Number.isInteger(e.id)) continue;
    const centerDistance = distance(e.position, botPos);
    if (centerDistance > Math.max(radius, rangedMaxRangeFor(e.name))) continue;
    const fusing = isCreeperFusing(e, driver.data);
    const geom = g && (!sightFilter || sightFilter(e, centerDistance)) ? g.entityDistance(pose, e) : null;
    const spawnKey = s?.entitySpawnKeys.get(e.id) ?? (e.uuid ? `${e.id}:${e.uuid}` : `${e.id}:${e.name ?? 'entity'}`);
    const lastDamageAt: number | null = s?.attackers.get(e.id)?.at ?? null;
    const ranged = isRangedThreatEntity(e);
    const rangedLos = Boolean(geom && ranged && centerDistance <= Math.max(24, rangedMaxRangeFor(e.name)) && geom.visible);
    const aggressive = isAggressiveEntity(e, driver.data.entitiesByName);
    out.push({
      id: e.id, spawnKey, uuid: e.uuid, name: e.name, type: e.type, pos: xyz(e.position), width: e.width, height: e.height,
      isValid: true, fusing, lastDamageAt, isRanged: ranged, rangedLos,
      ...(aggressive && { aggressive: true }),
      ...(e.equipment !== undefined && { equipment: e.equipment }),
      ...(e.heldItem !== undefined && { heldItem: e.heldItem }),
      geometry: geom ? { distance: geom.distance, centerDistance, visible: geom.visible, reachDistance: geom.distance } : { distance: centerDistance, centerDistance, visible: null, reachDistance: null },
      ...(geom && { hasLineOfSight: geom.visible, reachDistance: geom.distance }),
    });
  }
  return out;
}

export function buildHostileSightFilter(
  defs: MineflayerDriverHost['data']['entitiesByName'],
  recent: ReadonlySet<number>,
  pinnedTargetId?: number | string | null,
): (e: ReflexEntityLike) => boolean {
  return (e: ReflexEntityLike) =>
    (pinnedTargetId != null && e.id === pinnedTargetId) ||
    (!isPlayerEntity(e) && !isNonCombatEntity(e) && (isHostileEntity(e, defs) || isAggressiveEntity(e, defs) || (e.id != null && recent.has(e.id))));
}

export function computeReflexThreatSample(
  driver: MineflayerDriverHost,
  s: ReflexSession,
  bot: ReflexBotLike,
  now: number,
  {
    absorption,
    airSupply,
    oxygenLevel,
    radius = 24,
    geometry = null,
    threatsOverride = null,
    rawEntities = null,
    checkSight = true,
  }: ComputeThreatSampleOptions & {
    absorption: number;
    airSupply: number | null;
    oxygenLevel: number | null;
  },
): ThreatSampleOutput {
  const slotName = (dest: string): string | null =>
    driver.ledger.item(dest === 'hand' ? handSlot(bot) : equipmentSlots[dest])?.name ?? null;
  const equipment = {
    hand: slotName('hand'), offhand: slotName('off-hand'),
    head: slotName('head'), torso: slotName('torso'), legs: slotName('legs'), feet: slotName('feet'),
  };
  const rawAttackSpeed = s.attackSpeedAttr ?? computeAttributeValue(
    bot.entity?.attributes?.['minecraft:generic.attack_speed'] ?? bot.entity?.attributes?.['generic.attack_speed'],
  );
  const attackSpeedAttr = typeof rawAttackSpeed === 'number' ? rawAttackSpeed : null;
  const weaponName = equipment.hand;
  const cooldownMs = resolveAttackCooldownMs(weaponName, attackSpeedAttr);
  const pose = geometryPoseOf(driver);
  const g = checkSight ? (geometry ?? new WorldGeometry(driver.terrain().cached())) : null;
  const defs = driver.data.entitiesByName;
  const recent = recentAttackers(s, bot, now);
  const allEntities = threatsOverride ?? collectCombatEntities(driver, radius, bot, checkSight, g, {
    sightFilter: buildHostileSightFilter(defs, recent),
  });
  const threats = allEntities
    .filter(e => e && e.isValid !== false && !isPlayerEntity(e) && !isNonCombatEntity(e) && (isHostileEntity(e, defs) || e.aggressive === true || recent.has(e.id)))
    .map(e => ({
      id: e.id, spawnKey: e.spawnKey ?? (e.uuid ? `${e.id}:${e.uuid}` : `${e.id}:${e.name ?? 'entity'}`),
      uuid: e.uuid ?? null, name: e.name, type: e.type, pos: e.pos, width: e.width, height: e.height,
      isValid: true, geometry: e.geometry ?? null, reachDistance: e.reachDistance, hasLineOfSight: e.hasLineOfSight,
      ...(e.aggressive === true && { aggressive: true }),
      lastDamageAt: e.lastDamageAt ?? s.attackers.get(e.id)?.at ?? null,
      fusing: Boolean(e.fusing), isRanged: Boolean(e.isRanged ?? isRangedThreatEntity(e)), rangedLos: Boolean(e.rangedLos),
    }));
  const botPos = bot.entity?.position ?? { x: 0, y: 0, z: 0 };
  const allRaw = rawEntities ?? Object.values(bot.entities ?? {});
  const projectiles = sampleHostileProjectiles(allRaw, botPos, { maxDist: 64, botEntityId: bot.entity?.id ?? null });
  const clouds = sampleHazardClouds(allRaw, botPos, { maxDist: 10 });
  const localSectionRev = driver.worldQuery?.localSectionRev?.(botPos, 1) ?? driver.worldQuery?.sectionRev ?? 0;
  const baseSample = buildThreatSample({
    scope: {
      epoch: driver.epoch, profile: driver.profile.name, dimension: bot.game?.dimension ?? s.dimension ?? 'overworld',
      sectionRev: driver.worldQuery?.sectionRev ?? 0, localSectionRev,
    },
    sampleAt: now, stopGeneration: driver.stopGeneration, pose, pos: xyz(botPos),
    hp: bot.health ?? 20, absorption, food: bot.food ?? 20, equipment, attributes: bot.entity?.attributes ?? null,
    effects: bot.entity?.effects ?? null,
    shield: { equipped: driver.ledger.item(45)?.name === 'shield', raised: Boolean(s.shieldRaised) },
    weapon: { name: weaponName, slot: handSlot(bot), cooldownMs, attackSpeedAttr },
    damageWindow: s.damageTracker.snapshot(now), threats, projectiles, clouds,
  });
  const sample: ThreatSampleOutput = {
    ...baseSample,
    airSupply,
    oxygenLevel,
    rangedCount: baseSample.threats.filter(t => t.isRanged || isRangedThreatEntity(t)).length,
  };
  s.lastThreatSample = sample;
  return sample;
}

export function checkAmbienceEvents(
  driver: MineflayerDriverHost,
  s: ReflexSession,
  bot: ReflexBotLike,
  now: number,
  emit: ReflexEmitFn,
  playerEntries: ReadonlyArray<PlayerDistanceEntry> | null = null,
): void {
  const amb = s.ambience;
  if (!amb) return;
  const weather = ((bot.thunderState ?? 0) > 0) ? 'thunder' : (bot.isRaining || (bot.rainState ?? 0) > 0) ? 'rain' : 'clear';
  if (amb.weather === undefined) {
    amb.weather = weather;
  } else if (weather !== amb.weather && now - amb.weatherAt >= 5000) {
    const prev = amb.weather;
    amb.weather = weather;
    amb.weatherAt = now;
    emit('environment', { type: 'weather', weather, prev, text: `weather: ${prev} -> ${weather}` });
  }
  const dayPhase = dayPhaseFromTime(bot.time?.timeOfDay);
  if (dayPhase != null) {
    if (amb.dayPhase === undefined) {
      amb.dayPhase = dayPhase;
    } else if (dayPhase !== amb.dayPhase && now - amb.dayPhaseAt >= 10000) {
      const prev = amb.dayPhase;
      amb.dayPhase = dayPhase;
      amb.dayPhaseAt = now;
      emit('environment', { type: 'dayPhase', dayPhase, prev, timeOfDay: bot.time?.timeOfDay ?? null, text: `dayPhase: ${prev} -> ${dayPhase}` });
    }
  }
  const pos = bot.entity?.position;
  if (pos) {
    const seenNear = new Set<string>();
    const players: ReadonlyArray<PlayerDistanceEntry | ReflexEntityLike | undefined> = playerEntries ?? Object.values(bot.entities ?? {});
    for (const entry of players) {
      const e: ReflexEntityLike | undefined = isPlayerDistanceEntry(entry) ? entry.e : entry;
      const cachedDist = isPlayerDistanceEntry(entry) ? entry.d : undefined;
      if (!e || e === bot.entity || !e.position || e.isValid === false || !isPlayerEntity(e)) continue;
      const name = e.username ?? e.name ?? null;
      const uuid = e.uuid ?? (name ? bot.players?.[name]?.uuid ?? null : null);
      if (!driver.ownerRegistry?.isOwner({ name, uuid })) continue;
      const oKey = uuid ?? name?.toLowerCase();
      if (!oKey) continue;
      const dist = cachedDist ?? distance(e.position, pos);
      if (dist <= 12) {
        seenNear.add(oKey);
        const prev = amb.ownersInside.get(oKey);
        if (!prev?.inside) {
          amb.ownersInside.set(oKey, { inside: true, lastOutsideAt: prev?.lastOutsideAt ?? now });
          const awayMs = prev ? now - prev.lastOutsideAt : Infinity;
          if (amb.tickCount > 0 && awayMs >= 90_000 && now - amb.ownerNearAt >= 90_000) {
            amb.ownerNearAt = now;
            emit('environment', { type: 'owner_near', player: name, entityId: e.id, uuid, distance: Number(dist.toFixed(1)), text: `owner_near: ${name ?? oKey}` });
          }
        }
      } else if (dist > 14) {
        const prev = amb.ownersInside.get(oKey);
        if (prev?.inside) amb.ownersInside.set(oKey, { inside: false, lastOutsideAt: now });
      }
    }
    for (const [oKey, state] of amb.ownersInside) {
      if (state.inside && !seenNear.has(oKey)) {
        amb.ownersInside.set(oKey, { inside: false, lastOutsideAt: now });
      }
    }
    const locKey = `${Math.floor(pos.x / 8)},${Math.floor(pos.y / 8)},${Math.floor(pos.z / 8)}`;
    if (amb.locationCellKey == null) {
      amb.locationCellKey = locKey;
      amb.locationCheckAt = now;
    } else if (amb.locationCellKey !== locKey && now - (amb.locationCheckAt ?? -Infinity) >= 5000) {
      amb.locationCellKey = locKey;
      amb.locationCheckAt = now;
      emit('environment', {
        type: 'location',
        pos: { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) },
        dimension: bot.game?.dimension ?? s.dimension ?? 'overworld',
        text: `location: ${locKey}`,
      });
    }
  }
  amb.tickCount++;
}

export function needsFastPathFullEval(
  driver: MineflayerDriverHost,
  s: ReflexSession,
  bot: ReflexBotLike,
  botEntity: ReflexEntityLike,
  botPos: Vec3Like,
  now: number,
): boolean {
  const defs = driver.data.entitiesByName;
  const amb = s.ambience;
  const weatherNow = ((bot.thunderState ?? 0) > 0) ? 'thunder' : (bot.isRaining || (bot.rainState ?? 0) > 0) ? 'rain' : 'clear';
  const dayPhaseNow = dayPhaseFromTime(bot.time?.timeOfDay);
  let needsFullEval = Boolean(amb && (
    amb.weather === undefined ||
    (weatherNow !== amb.weather && now - amb.weatherAt >= 5000) ||
    (dayPhaseNow != null && (amb.dayPhase === undefined || (dayPhaseNow !== amb.dayPhase && now - amb.dayPhaseAt >= 10000)))
  ));
  let activeInsideCount = 0;
  if (!needsFullEval && amb?.ownersInside?.size) {
    for (const st of amb.ownersInside.values()) {
      if (st.inside) activeInsideCount++;
    }
  }
  let ownerInsideSeen = 0;
  if (!needsFullEval && (s.ownerAttackers?.size ?? 0) > 0) {
    needsFullEval = true;
  }
  if (!needsFullEval && bot.entities) {
    const attackers = s.attackers;
    for (const k in bot.entities) {
      const e = bot.entities[k];
      if (!e || e === botEntity || !e.position || e.isValid === false) continue;
      const d = distance(e.position, botPos);
      if (isPlayerEntity(e)) {
        if (d <= 24) {
          const name = e.username ?? e.name ?? null;
          const uuid = e.uuid ?? (name ? bot.players?.[name]?.uuid ?? null : null);
          if (driver.ownerRegistry?.isOwner({ name, uuid })) {
            const oKey = uuid ?? name?.toLowerCase();
            if (oKey) {
              const prev = amb?.ownersInside?.get(oKey);
              if (d <= 12) {
                if (!prev?.inside) { needsFullEval = true; break; }
                ownerInsideSeen++;
              } else if (prev?.inside) {
                needsFullEval = true; break;
              }
            }
          }
        }
        continue;
      }
      if (typeof e.id !== 'number' || !Number.isInteger(e.id)) continue;
      const isBlastProj = isDeflectableProjectile(e) || e.name === 'dragon_fireball' || e.name === 'wither_skull' || e.name === 'small_fireball';
      const isAnyProj = isBlastProj || e.name === 'arrow' || e.name === 'spectral_arrow' || e.name === 'trident' || e.name === 'llama_spit';
      const maxScan = isBlastProj ? 64 : isAnyProj ? 24 : e.name === 'area_effect_cloud' ? 10 : Math.max(24, rangedMaxRangeFor(e.name));
      if (d > maxScan) continue;
      const isMovingProj = isAnyProj && (
        isBlastProj ||
        (e.onGround !== true && (
          Math.abs(e.velocity?.x ?? 0) + Math.abs(e.velocity?.y ?? 0) + Math.abs(e.velocity?.z ?? 0)
        ) > 0.05)
      );
      if (isMovingProj || (e.name === 'area_effect_cloud' && d <= 5)) {
        needsFullEval = true; break;
      }
      const att = attackers?.get(e.id);
      const isRecentAttacker = Boolean(att && now - att.at < 15000);
      if (!isNonCombatEntity(e) && (isHostileEntity(e, defs) || isAggressiveEntity(e, defs) || isRecentAttacker)) {
        if (!s._seenHostiles?.has(e.id) || (d <= 8 && !s._seenCloseHostiles?.has(e.id))) {
          needsFullEval = true; break;
        }
        if (isCreeperFusing(e, driver.data) && !s._seenFusingCreepers?.has(e.id)) {
          needsFullEval = true; break;
        }
        if (isGhastCharging(e)) {
          needsFullEval = true; break;
        }
      }
    }
  }
  if (!needsFullEval && ownerInsideSeen < activeInsideCount) {
    needsFullEval = true;
  }
  return needsFullEval;
}

export function scanNearbyEntitiesForReflex(
  driver: MineflayerDriverHost,
  s: ReflexSession,
  bot: ReflexBotLike,
  botEntity: ReflexEntityLike,
  botPos: Vec3Like,
  recent: ReadonlySet<number>,
): ReflexEntityScanResult {
  const defs = driver.data.entitiesByName;
  const ownerPlayers: PlayerDistanceEntry[] = [];
  const rawWithin24: ReflexEntityLike[] = [];
  const playersWithin12: PlayerDistanceEntry[] = [];
  const dropsWithin6: TrackedDropCandidate[] = [];
  let hasNearbyThreats = false;
  let hasNewCloseHostile = false;
  let hasNewFusingCreeper = false;
  const currentHostiles = new Set<number>();
  const currentCloseHostiles = new Set<number>();
  const currentFusingCreepers = new Set<number>();
  for (const e of Object.values(bot.entities ?? {})) {
    if (!e || e === botEntity || !e.position || e.isValid === false) continue;
    const isPlayer = isPlayerEntity(e);
    const d = distance(e.position, botPos);
    if (isPlayer) {
      if (d <= 24) ownerPlayers.push({ e, d });
      if (d <= 12 && typeof e.id === 'number' && Number.isInteger(e.id)) playersWithin12.push({ e, d });
    }
    if (typeof e.id !== 'number' || !Number.isInteger(e.id)) continue;
    const isBlastProj = isDeflectableProjectile(e) || e.name === 'dragon_fireball' || e.name === 'wither_skull' || e.name === 'small_fireball';
    const isAnyProj = isBlastProj || e.name === 'arrow' || e.name === 'spectral_arrow' || e.name === 'trident' || e.name === 'llama_spit';
    const maxScan = isBlastProj ? 64 : isAnyProj ? 24 : e.name === 'area_effect_cloud' ? 10 : Math.max(24, rangedMaxRangeFor(e.name));
    if (d > maxScan) continue;
    rawWithin24.push(e);
    if (isAnyProj || e.name === 'area_effect_cloud') {
      hasNearbyThreats = true;
      hasNewCloseHostile = true;
    } else if (!isPlayer && !isNonCombatEntity(e) && (isHostileEntity(e, defs) || isAggressiveEntity(e, defs) || recent.has(e.id))) {
      hasNearbyThreats = true;
      currentHostiles.add(e.id);
      if (!s._seenHostiles?.has(e.id)) hasNewCloseHostile = true;
      if (d <= 8) {
        currentCloseHostiles.add(e.id);
        if (!s._seenCloseHostiles?.has(e.id)) hasNewCloseHostile = true;
      }
      if (isCreeperFusing(e, driver.data)) {
        currentFusingCreepers.add(e.id);
        if (!s._seenFusingCreepers?.has(e.id)) hasNewFusingCreeper = true;
      }
      if (isGhastCharging(e)) {
        hasNewCloseHostile = true;
      }
    } else if (e.name === 'item' && d <= 6 && !s.excludedDropIds.has(e.id)) {
      const stack = safeDroppedItem(bot, e);
      if (stack?.name) {
        dropsWithin6.push({
          id: e.id, item: stack.name, count: stack.count ?? 1, nbt: stack.nbt ?? null,
          distance: Number(d.toFixed(2)), spawnSeq: s.trackedDrops.get(e.id)?.spawnSeq, pos: xyz(e.position),
        });
      }
    }
  }
  return {
    ownerPlayers,
    rawWithin24,
    playersWithin12,
    dropsWithin6,
    hasNearbyThreats,
    hasNewCloseHostile,
    hasNewFusingCreeper,
    currentHostiles,
    currentCloseHostiles,
    currentFusingCreepers,
  };
}

export function resolveReflexLosEntities(
  driver: MineflayerDriverHost,
  s: ReflexSession,
  bot: ReflexBotLike,
  botPos: Vec3Like,
  terrain: TerrainViewLike,
  now: number,
  recent: ReadonlySet<number>,
  rawWithin24: ReadonlyArray<ReflexEntityLike>,
  hasNearbyThreats: boolean,
  hasNewFusingCreeper: boolean,
): ReflexLosResolution {
  const defs = driver.data.entitiesByName;
  let cachedGeometry: WorldGeometry | null = null;
  const getGeometry = (): WorldGeometry => cachedGeometry ??= new WorldGeometry(terrain);
  const sinceLastLos = now - (s.lastLosScanAt ?? -Infinity);
  const damageBypassLos = (s.lastDamageEventAt ?? -Infinity) > (s.lastLosScanAt ?? -Infinity);
  const nearMutation = (s.lastNearWorldMutationAt ?? -Infinity) > (s.lastLosScanAt ?? -Infinity);
  const losDue = hasNearbyThreats && (
    sinceLastLos >= 250 ||
    now < (s.lastLosScanAt ?? -Infinity) ||
    damageBypassLos ||
    hasNewFusingCreeper ||
    (nearMutation && sinceLastLos >= 150)
  );
  let entities: CombatEntitySnapshot[];
  if (losDue) {
    const geometry = getGeometry();
    entities = collectCombatEntities(driver, 24, bot, true, geometry, {
      rawEntities: rawWithin24,
      sightFilter: buildHostileSightFilter(defs, recent),
    });
    s.lastLosScanAt = now;
    s.cachedLosById.clear();
    for (const ent of entities) {
      if (ent.hasLineOfSight !== undefined) {
        s.cachedLosById.set(ent.id, { visible: ent.hasLineOfSight, reachDistance: ent.reachDistance ?? null, rangedLos: ent.rangedLos });
      }
    }
  } else {
    const pose = geometryPoseOf(driver);
    entities = collectCombatEntities(driver, 24, bot, false, null, { rawEntities: rawWithin24 }).map(ent => {
      const cached = s.cachedLosById.get(ent.id);
      if (cached) {
        return {
          ...ent,
          hasLineOfSight: cached.visible ?? undefined,
          reachDistance: cached.reachDistance ?? undefined,
          rangedLos: cached.rangedLos ?? ent.rangedLos,
          geometry: { ...ent.geometry, visible: cached.visible, reachDistance: cached.reachDistance },
        };
      }
      const liveEnt = bot.entities?.[ent.id];
      if (hasNearbyThreats && liveEnt && !isPlayerEntity(ent) && !isNonCombatEntity(ent) &&
          (isHostileEntity(ent, defs) || ent.aggressive === true || isAggressiveEntity(liveEnt, defs) || recent.has(ent.id)) && distance(ent.pos, botPos) <= 16) {
        const los = getGeometry().entityDistance(pose, liveEnt);
        const rangedLos = isRangedThreatEntity(liveEnt) ? los.visible : undefined;
        s.cachedLosById.set(ent.id, { visible: los.visible, reachDistance: los.distance, rangedLos });
        return {
          ...ent,
          hasLineOfSight: los.visible,
          reachDistance: los.distance,
          ...(rangedLos !== undefined && { rangedLos }),
          geometry: { ...ent.geometry, visible: los.visible, reachDistance: los.distance },
        };
      }
      return ent;
    });
  }
  return { entities, cachedGeometry, getGeometry };
}
