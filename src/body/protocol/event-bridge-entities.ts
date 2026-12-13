import { ENTITY_METADATA_1201, isEntityTamed, readEntityMetadata1201 } from '../../contracts/index.js';
import { isNonCombatEntity, isPlayerEntity } from '../../policy/entity-policy.js';
import { RANGED_DAMAGE_TYPES } from '../combat/projectile-763.js';
import { safeDroppedItem } from '../inventory/player-slots.js';
import { itemVariantKey } from '../inventory/capacity.js';
import { distance } from '../navigation/terrain.js';
import { computeAttributeValue, meleeTypes, sourceId, xyz } from '../world/driver-helpers.js';
import type { DriverForegroundAnchor } from '../driver-types.js';
import { asRecord, type EntityLike } from './types.js';
import {
  setBotOxygenLevel,
  setBoundedCooldown,
  setBoundedEntityDamageAt,
  type BridgeBindContext,
  type CombatTrackerLike,
  type ShotTrackerLike,
} from './event-bridge-session.js';

interface DropRecord {
  id: number;
  uuid: string | null;
  item: string;
  count: number;
  variantKey: string | null;
  countKnown?: boolean;
  pos: { x: number; y: number; z: number };
  spawnSeq?: number;
  [key: string]: unknown;
}

export function bindEntityAndCombatEvents(ctx: BridgeBindContext): void {
  const { driver, reflexObserver, session: s, bot, channel, proto, on, event, sendReflex } = ctx;
  let lastOwnerUnderAttackEventAt = -Infinity;
  const isProjectileEnt = (e: EntityLike | null | undefined) =>
    Boolean(e && (e.type === 'projectile' || /arrow|trident|fireball|potion|firework|llama_spit/i.test(e.name ?? '')));
  const resolveBoundOwner = (rawVictim: unknown) => {
    const v = asRecord(rawVictim) as EntityLike | null;
    if (!v || v === bot.entity || !isPlayerEntity(v)) return null;
    const name = v.username ?? v.name ?? null;
    const uuid = v.uuid ?? (name ? bot.players?.[name]?.uuid ?? null : null);
    return driver.ownerRegistry?.isOwner({ name, uuid }) ? { entity: v, name } : null;
  };
  const recordOwnerAttacker = (ownerId: number | null, ownerName: string | null, rawAttacker: unknown, now: number) => {
    const ent = asRecord(rawAttacker) as EntityLike | null;
    if (!ent || ent.isValid === false || isProjectileEnt(ent)) return null;
    const attId = typeof ent.id === 'number' ? ent.id : null;
    if (attId == null || attId === bot.entity?.id || isPlayerEntity(ent) || isNonCombatEntity(ent) || isEntityTamed(ent)) return null;
    for (const [k, rec] of s.ownerAttackers) {
      if (now - rec.at > 10_000) s.ownerAttackers.delete(k);
    }
    if (s.ownerAttackers.has(attId)) s.ownerAttackers.delete(attId);
    while (s.ownerAttackers.size >= 32) {
      const oldest = s.ownerAttackers.keys().next().value;
      if (oldest === undefined) break;
      s.ownerAttackers.delete(oldest);
    }
    s.ownerAttackers.set(attId, { at: now, ownerId, ownerName, entity: ent });
    reflexObserver.markRelated(ent);
    return ent;
  };

  on(bot, 'entityHurt', (victim: unknown, source: unknown) => {
    if (victim === bot.entity) reflexObserver.markRelated(source as EntityLike);
    else if (source === bot.entity) reflexObserver.markRelated(victim as EntityLike);
    else {
      const owner = resolveBoundOwner(victim);
      if (owner) {
        const now = Date.now();
        s.lastOwnerDamageAt = now;
        const srcEnt = asRecord(source) as EntityLike | null;
        const sid = srcEnt ? (srcEnt.shooterId ?? srcEnt.ownerId) : null;
        const resolved = srcEnt && isProjectileEnt(srcEnt)
          ? (typeof sid === 'number' || typeof sid === 'string' ? bot.entities?.[sid] : null)
          : srcEnt;
        recordOwnerAttacker(typeof owner.entity.id === 'number' ? owner.entity.id : null, owner.name, resolved, now);
        sendReflex();
      }
    }
  });

  on(channel, 'damage_event', (rawP: unknown) => {
    const p = asRecord(rawP);
    if (!p) return;
    const entityId = typeof p.entityId === 'number' ? p.entityId : null;
    const own = bot.entity?.id, cause = sourceId(p.sourceCauseId), direct = sourceId(p.sourceDirectId);
    const sourceTypeId = typeof p.sourceTypeId === 'string' || typeof p.sourceTypeId === 'number' ? p.sourceTypeId : null;
    const rawType = sourceTypeId != null ? s.damageKinds.get(sourceTypeId) : undefined;
    const type = typeof rawType === 'string' ? rawType : undefined;
    const now = Date.now();
    if (entityId != null) setBoundedEntityDamageAt(s.entityLastDamageAt, entityId, now);
    s.lastDamageEventAt = now;
    if (own != null && entityId === own) {
      s.lastDamageSourceId = cause;
      s.lastDamageSourceAt = cause != null ? now : null;
      s.lastDamageType = type ?? null;
      s.lastDamageTypeAt = type ? now : null;
      const attacker = cause != null && cause !== own ? bot.entities?.[cause] : null;
      if (!Array.isArray(s.recentDamageEvents)) s.recentDamageEvents = [];
      s.recentDamageEvents.push({
        at: now,
        epoch: driver.epoch,
        damageType: type ?? null,
        sourceId: cause != null && cause !== own ? cause : null,
        sourceName: typeof attacker?.name === 'string' ? attacker.name : (typeof attacker?.username === 'string' ? attacker.username : null),
        sourceKind: typeof attacker?.type === 'string' ? attacker.type : null,
        hpDelta: null,
        healthAfter: typeof bot.health === 'number' && Number.isFinite(bot.health) ? bot.health : null,
      });
      if (s.recentDamageEvents.length > 16) s.recentDamageEvents.shift();
      if (cause != null && cause !== own) {
        setBoundedEntityDamageAt(s.entityLastDamageAt, cause, now);
        if (attacker) { s.attackers.set(cause, { entity: attacker, at: now }); reflexObserver.markRelated(attacker); }
      }
    } else if (entityId != null) {
      const owner = resolveBoundOwner(bot.entities?.[entityId]);
      if (owner) {
        s.lastOwnerDamageAt = now;
        const causeEnt = cause != null ? bot.entities?.[cause] : null;
        const directEnt = direct != null ? bot.entities?.[direct] : null;
        let attackerCandidate = causeEnt && !isProjectileEnt(causeEnt) ? causeEnt : null;
        if (!attackerCandidate && directEnt) {
          if (isProjectileEnt(directEnt)) {
            const sid = directEnt.shooterId ?? directEnt.ownerId;
            if (typeof sid === 'number' || typeof sid === 'string') attackerCandidate = bot.entities?.[sid] ?? null;
          } else {
            attackerCandidate = directEnt;
          }
        }
        const recorded = recordOwnerAttacker(entityId, owner.name, attackerCandidate, now);
        sendReflex();
        if (now - lastOwnerUnderAttackEventAt >= 8000) {
          lastOwnerUnderAttackEventAt = now;
          const ownerPos = owner.entity.position, botPos = bot.entity?.position;
          event('environment', {
            type: 'owner_under_attack',
            player: owner.name ?? 'owner',
            ownerId: entityId,
            attackerId: recorded?.id ?? null,
            attackerName: recorded?.name ?? null,
            distance: ownerPos && botPos ? Number(distance(ownerPos, botPos).toFixed(2)) : null,
          });
        }
      }
    }
    const rangedType = Boolean(type && RANGED_DAMAGE_TYPES.has(type));
    const attributable = own != null && cause === own && direct === own && type === 'player_attack';
    const effCause = rangedType ? cause : (attributable ? own : (cause === own ? null : cause));
    const effDirect = rangedType ? direct : (attributable ? own : (direct === own ? null : direct));
    const tracker = s.combat?.tracker as CombatTrackerLike | undefined;
    tracker?.onDamageEvent?.({
      epoch: driver.epoch, targetId: entityId, targetUuid: entityId != null ? bot.entities?.[entityId]?.uuid : undefined,
      causeId: effCause, directId: effDirect, damageType: type, validAttackTypes: meleeTypes,
    });
    if (rangedType && !s.combat) {
      (s.shotTracker as ShotTrackerLike | null)?.matchDamageEvent?.({
        epoch: driver.epoch,
        targetId: entityId,
        targetUuid: entityId != null ? bot.entities?.[entityId]?.uuid : undefined,
        causeId: effCause,
        directId: effDirect,
        damageType: type,
        shooterEntityId: own,
      });
    }
    if (entityId === own) sendReflex();
  });

  on(channel, 'entity_status', (rawP: unknown) => {
    const p = asRecord(rawP);
    if (!p) return;
    const entityId = typeof p.entityId === 'number' ? p.entityId : null;
    if (p.entityStatus === proto.entityStatus.DEATH && entityId != null) s.combat?.closed.add(entityId);
    if (p.entityStatus === proto.entityStatus.SHIELD_DISABLE && entityId === bot.entity?.id) {
      const now = Date.now(), until = now + 5000;
      s.shieldDisabledUntil = Math.max(s.shieldDisabledUntil ?? 0, until);
      setBoundedCooldown(s.itemCooldowns, 'shield', Math.max(s.itemCooldowns.get('shield') ?? 0, until), now);
      sendReflex();
    }
    const tracker = s.combat?.tracker as CombatTrackerLike | undefined;
    tracker?.onEntityStatus?.({
      epoch: driver.epoch, entityId,
      entityUuid: entityId != null ? bot.entities?.[entityId]?.uuid : undefined, status: p.entityStatus,
    });
  });

  on(channel, 'set_cooldown', (rawP: unknown) => {
    const p = asRecord(rawP);
    const rawId = p?.itemID ?? p?.itemId;
    const itemEntry = typeof rawId === 'number' ? bot.registry?.items?.[rawId] : undefined;
    const itemName = rawId != null ? (typeof itemEntry?.name === 'string' ? itemEntry.name : String(rawId)) : null;
    if (!itemName) return;
    const ticks = Number(p?.cooldownTicks ?? p?.ticks ?? 0);
    if (ticks > 0) {
      const now = Date.now(), until = now + ticks * 50;
      setBoundedCooldown(s.itemCooldowns, itemName, until, now);
      if (itemName === 'shield') {
        s.shieldDisabledUntil = Math.max(s.shieldDisabledUntil ?? 0, until);
        sendReflex();
      }
    } else {
      s.itemCooldowns.delete(itemName);
      if (itemName === 'shield') s.shieldDisabledUntil = 0;
    }
  });

  const readDropInfo = (rawE: unknown): DropRecord | null => {
    const e = asRecord(rawE) as EntityLike | null;
    if (!e || e.name !== 'item' || e.isValid === false || !e.position) return null;
    const regRec = asRecord(bot.registry);
    const supportFeature = typeof regRec?.supportFeature === 'function'
      ? (regRec.supportFeature as (name: string) => unknown)
      : null;
    const metaIx = supportFeature ? supportFeature.call(bot.registry, 'metadataIxOfItem') : null;
    if (e.metadata && typeof metaIx === 'number' && !readEntityMetadata1201(e, metaIx)) return null;
    const getDroppedItem = typeof e.getDroppedItem === 'function'
      ? (e.getDroppedItem as () => { name?: string; count?: number; [key: string]: unknown } | null | undefined)
      : null;
    const dropped = getDroppedItem ? getDroppedItem.call(e) : null;
    if (!dropped?.name) return null;
    return {
      id: e.id, uuid: e.uuid ?? null, item: dropped.name, count: dropped.count ?? 1, variantKey: itemVariantKey(dropped),
      ...(dropped.count == null && { countKnown: false }), pos: xyz(e.position),
    };
  };

  const maybeAttributeDrop = (drop: DropRecord) => {
    const anchor = reflexObserver.foregroundAnchors(s, Date.now()).findLast((a: DriverForegroundAnchor) =>
      (!a.itemNames || a.itemNames.has(drop.item)) && distance(drop.pos, a.targetPos) <= 4);
    if (anchor) s.attributedDrops.set(drop.id, anchor);
  };

  const syncDropEntity = (e: unknown) => {
    const drop = readDropInfo(e);
    if (!drop) return;
    const prev = s.trackedDrops.get(drop.id) as DropRecord | undefined;
    if (!prev) {
      drop.spawnSeq = ++s.entitySpawnSeq;
      s.trackedDrops.set(drop.id, drop);
      maybeAttributeDrop(drop);
      event('drop', { type: 'spawn', drop, inventorySeq: driver.ledger.seq });
    } else if (distance(prev.pos, drop.pos) > 1e-4 || prev.count !== drop.count || prev.item !== drop.item) {
      drop.spawnSeq = prev.spawnSeq;
      s.trackedDrops.set(drop.id, drop);
      event('drop', { type: 'move', drop, inventorySeq: driver.ledger.seq });
    }
  };

  on(channel, 'entity_metadata', (rawP: unknown) => {
    const p = asRecord(rawP);
    if (!p || !Array.isArray(p.metadata)) return;
    const entityId = typeof p.entityId === 'number' ? p.entityId : null;
    const ownId = bot.entity?.id;
    const isOwn = ownId != null && entityId === ownId;
    const entity = (entityId != null ? bot.entities?.[entityId] : null) ?? (isOwn ? bot.entity : null);
    const entityName = entity?.name ?? (isOwn ? 'player' : null);
    if (entity?.name === 'item') queueMicrotask(() => { if (driver.session === s && !s.ended) syncDropEntity(entity); });
    const botEntityMeta = entityName ? asRecord(bot.registry?.entitiesByName?.[entityName]) : null;
    const dataEntityMeta = entityName ? asRecord(driver.data.entitiesByName?.[entityName]) : null;
    const rawMKeys = botEntityMeta?.metadataKeys ?? dataEntityMeta?.metadataKeys ?? null;
    const mKeys = Array.isArray(rawMKeys) ? (rawMKeys as string[]) : null;
    if (isOwn) {
      const absIdx = mKeys ? mKeys.indexOf('player_absorption') : ENTITY_METADATA_1201.player.player_absorption;
      if (absIdx >= 0) {
        const abs = p.metadata.find((m) => asRecord(m)?.key === absIdx);
        const absVal = asRecord(abs)?.value;
        if (typeof absVal === 'number' && Number.isFinite(absVal)) s.absorption = Math.max(0, absVal);
      }
    }
    const airIdx = mKeys ? mKeys.indexOf('air_supply') : ENTITY_METADATA_1201.entity.air_supply;
    if (airIdx < 0) return;
    const air = p.metadata.find((m) => asRecord(m)?.key === airIdx);
    const airVal = asRecord(air)?.value;
    if (typeof airVal !== 'number' || !Number.isFinite(airVal)) return;
    if (isOwn) {
      s.airSupply = Math.max(0, Math.round(airVal));
      s.suppressForeignBreath = null;
      const ox = Math.round(s.airSupply / 15);
      s.ownOxygenLevel = ox;
      bot.oxygenLevel = ox;
    } else {
      const foreign = { prevOxygen: reflexObserver.ownOxygenLevel() };
      s.suppressForeignBreath = foreign;
      queueMicrotask(() => {
        if (driver.session === s && s.suppressForeignBreath === foreign) {
          setBotOxygenLevel(bot, foreign.prevOxygen);
          s.suppressForeignBreath = null;
        }
      });
    }
  }, true);

  const onAttributes = (rawP: unknown) => {
    const p = asRecord(rawP);
    if (bot.entity?.id == null || p?.entityId !== bot.entity.id) return;
    const props = Array.isArray(p.properties) ? p.properties : [];
    for (const rawProp of props) {
      const prop = asRecord(rawProp);
      const attrName = prop?.name ?? prop?.key;
      if (attrName === 'minecraft:generic.attack_speed' || attrName === 'generic.attack_speed') {
        s.attackSpeedAttr = computeAttributeValue(prop);
      }
    }
  };
  on(channel, 'entity_update_attributes', onAttributes);
  on(channel, 'update_attributes', onAttributes);

  const removed = (id: number, uuid: string | null | undefined) => {
    s.attackers.delete(id); s.ownerAttackers.delete(id); s.relatedEntityIds.delete(id);
    if (s.entitySpawnKeys.delete(id)) s.entitySpawnSeq++;
    s.cachedLosById.delete(id); s.entityLastDamageAt.delete(id);
    s.attributedDrops.delete(id);
    s.excludedDropIds.delete(id);
    driver.autonomy?.clearDropBackoff?.(id);
    if (s.trackedDrops.has(id)) {
      const drop = s.trackedDrops.get(id);
      s.trackedDrops.delete(id);
      event('drop', { type: 'despawn', entityId: id, drop, inventorySeq: driver.ledger.seq });
    }
    s.combat?.closed.add(id);
    (s.combat?.tracker as CombatTrackerLike | undefined)?.onEntityRemoved?.({ epoch: driver.epoch, entityId: id, entityUuid: uuid });
  };
  on(bot, 'entityGone', (rawE: unknown) => {
    const e = asRecord(rawE) as EntityLike | null;
    if (e && typeof e.id === 'number') removed(e.id, e.uuid);
  });
  on(channel, 'entity_destroy', (rawP: unknown) => {
    const p = asRecord(rawP);
    if (!Array.isArray(p?.entityIds)) return;
    for (const id of p.entityIds) {
      if (typeof id === 'number') removed(id, bot.entities?.[id]?.uuid);
    }
  }, true);

  on(bot, 'entitySpawn', (rawE: unknown) => {
    const e = asRecord(rawE) as EntityLike | null;
    if (!e) return;
    if (typeof e.id === 'number') {
      const spawn = ++s.entitySpawnSeq;
      s.entitySpawnKeys.set(e.id, e.uuid ? `${e.id}:${e.uuid}` : `${e.id}:${spawn}`);
      s.cachedLosById.delete(e.id);
    }
    (s.combat?.tracker as CombatTrackerLike | undefined)?.onEntitySpawned?.({ epoch: driver.epoch, entityId: e.id, entityUuid: e.uuid });
    if (typeof e.id === 'number' && (e.type === 'projectile' || /arrow|trident|fireball|potion|firework/i.test(e.name ?? ''))) {
      const objectData = e.objectData;
      const shooterId = e.shooterId ?? e.ownerId ?? (typeof objectData === 'number' && Number.isInteger(objectData) && objectData > 0 ? objectData - 1 : null);
      (s.shotTracker as ShotTrackerLike | null)?.onProjectileSpawned?.({ epoch: driver.epoch, projectileId: e.id, projectileName: e.name ?? 'arrow', shooterId });
    }
    syncDropEntity(e);
  });
  on(bot, 'entityUpdate', syncDropEntity);
  on(bot, 'entityMoved', syncDropEntity);

  on(channel, 'collect', (rawP: unknown) => {
    const p = asRecord(rawP);
    if (!p) return;
    const collectedEntityId = typeof p.collectedEntityId === 'number' ? p.collectedEntityId : null;
    const collectorEntityId = typeof p.collectorEntityId === 'number' ? p.collectorEntityId : null;
    const tracked = collectedEntityId != null ? (s.trackedDrops.get(collectedEntityId) ?? null) : null;
    const e = collectedEntityId != null ? bot.entities?.[collectedEntityId] : undefined;
    const trackedItem = typeof tracked?.item === 'string' ? tracked.item : null;
    const trackedCount = typeof tracked?.count === 'number' ? tracked.count : null;
    const name = safeDroppedItem(bot, e)?.name ?? trackedItem ?? null;
    const selfCollect = collectorEntityId === bot.entity?.id;
    const pickupItemCount = typeof p.pickupItemCount === 'number' ? p.pickupItemCount : null;
    const now = Date.now(), count = Math.max(1, pickupItemCount ?? trackedCount ?? 1);
    if (collectedEntityId != null) {
      const eventSeq = (s.collectEventSeq = (s.collectEventSeq ?? 0) + 1);
      const destMap = selfCollect ? s.collectedBySelf : s.collectedByOther;
      const otherMap = selfCollect ? s.collectedByOther : s.collectedBySelf;
      otherMap?.delete(collectedEntityId);
      if (destMap) {
        if (destMap.size >= 128) destMap.delete(destMap.keys().next().value);
        destMap.set(collectedEntityId, {
          collectedEntityId,
          collectorEntityId,
          self: selfCollect,
          item: name,
          count,
          at: now,
          eventSeq,
        });
      }
    }
    if (collectedEntityId != null) driver.autonomy?.clearDropBackoff?.(collectedEntityId);
    if (collectedEntityId != null && (tracked || e?.name === 'item')) {
      s.trackedDrops.delete(collectedEntityId);
      s.attributedDrops.delete(collectedEntityId);
      event('drop', {
        type: 'collect', entityId: collectedEntityId, collectorEntityId,
        self: selfCollect, item: name, ...(pickupItemCount == null && { countKnown: false }),
        count: pickupItemCount ?? trackedCount ?? 1, drop: tracked, inventorySeq: driver.ledger.seq,
      });
    }
  });
}
