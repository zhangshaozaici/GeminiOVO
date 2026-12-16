import {
  ERROR_CODES as E,
  TAMEABLE_COMPANION_MOBS,
  TAMEABLE_MOUNT_MOBS,
  getArrowPierceLevel,
  getBeeAngerTime,
  getEntityHealth,
  getEntityOwnerUuid,
  getVillagerData,
  getWolfAngerTime,
  isEntityBaby,
  isEntityMobAggressiveFlag,
  isEntitySaddled,
  isEntityTamed,
  isGhastCharging,
} from '../../contracts/index.js';
import { isHostileEntity, isPlayerEntity } from '../../policy/index.js';
import { journeyHints } from '../world/tactical-context.js';
import { Locomotion } from '../navigation/index.js';
import { distance } from '../navigation/terrain.js';
import { scoreThreat } from '../policies.js';
import { snapshotActiveReflex } from '../autonomy-stack.js';
import { equipmentSlots, extractItemEnchants, handSlot, safeDroppedItem } from '../inventory/player-slots.js';
import { makeItemRef } from '../inventory/item-ref.js';
import { computeLoadedChunkRadius, dayPhaseFromTime, error, xyz } from '../world/driver-helpers.js';
import type { MineflayerDriverHost, Vec3Like } from '../driver-types.js';
import {
  asRecord,
  type EntityLike,
  type SlotItemLike,
  type UnknownRecord,
} from '../protocol/types.js';

export interface DriverSnapshotHost extends MineflayerDriverHost {
  bedWorks(): boolean;
  respawnAnchorWorks(): boolean;
}

export function computeEffectiveSkyLight(rawSkyLight: unknown, timeOfDay: unknown, weather: unknown, dimension: unknown): number | null {
  if (typeof rawSkyLight !== 'number' || !Number.isFinite(rawSkyLight)) return null;
  const dim = typeof dimension === 'string' ? dimension.replace(/^minecraft:/, '') : 'overworld';
  if (dim && dim !== 'overworld' && dim !== 'overworld_caves') return 0;
  let darken = 0;
  if (typeof timeOfDay === 'number' && Number.isFinite(timeOfDay)) {
    const t = ((Math.floor(timeOfDay) % 24000) + 24000) % 24000;
    if (t >= 13670 && t <= 22330) darken = 11;
    else if (t > 12000 && t < 13670) darken = Math.round(((t - 12000) / 1670) * 11);
    else if (t > 22330) darken = Math.round(((24000 - t) / 1670) * 11);
  }
  if (weather === 'thunder') darken += 2;
  else if (weather === 'rain') darken += 1;
  return Math.max(0, Math.min(15, Math.floor(rawSkyLight) - darken));
}

export function extractEntityMetaFields(e: EntityLike | UnknownRecord | null | undefined): UnknownRecord {
  if (!e || typeof e !== 'object') return {};
  const name = typeof e.name === 'string' ? e.name.replace(/^minecraft:/, '') : '';
  const out: UnknownRecord = {};
  if (isEntityBaby(e)) out.isBaby = true;
  if (isGhastCharging(e)) out.ghastCharging = true;
  if (isEntityMobAggressiveFlag(e) || getWolfAngerTime(e) > 0 || getBeeAngerTime(e) > 0) {
    out.aggressive = true;
  }
  const equipment = Array.isArray(e.equipment) ? (e.equipment as Array<SlotItemLike | null | undefined>) : null;
  const offhandName = equipment?.[1]?.name ?? null;
  if (offhandName) out.offhand = offhandName;
  if (TAMEABLE_COMPANION_MOBS.has(name)) {
    if (isEntityTamed(e)) out.tamed = true;
    const ownerUUID = getEntityOwnerUuid(e);
    if (ownerUUID) out.ownerUUID = ownerUUID;
  } else if (TAMEABLE_MOUNT_MOBS.has(name)) {
    if (isEntityTamed(e)) out.tamed = true;
    if (isEntitySaddled(e)) out.saddled = true;
    const ownerUUID = getEntityOwnerUuid(e);
    if (ownerUUID) out.ownerUUID = ownerUUID;
  } else if ((name === 'pig' || name === 'strider') && isEntitySaddled(e)) {
    out.saddled = true;
  }
  if (name === 'arrow' || name === 'spectral_arrow') {
    const pl = getArrowPierceLevel(e);
    if (pl > 0) out.pierceLevel = pl;
  } else if (equipment) {
    for (const eq of [equipment[0], equipment[1]]) {
      if (eq?.name === 'crossbow') {
        const ench = Array.isArray(eq.enchants) && eq.enchants.length > 0 ? eq.enchants : extractItemEnchants(eq.nbt ?? null, null);
        const pierce = ench.find((x) => {
          const rec = asRecord(x);
          return String(rec?.name ?? '').replace(/^minecraft:/, '') === 'piercing';
        });
        const pierceRec = asRecord(pierce);
        const lvl = Number(pierceRec?.lvl ?? pierceRec?.level ?? 0);
        if (pierceRec && lvl > 0) {
          out.pierceLevel = Math.floor(lvl);
          break;
        }
      }
    }
  }
  const vData = getVillagerData(e);
  if (vData) {
    const prof = vData.villagerProfession ?? vData.profession;
    const lvl = vData.level;
    if (prof !== undefined) out.villagerProfession = prof;
    if (Number.isFinite(lvl)) out.villagerLevel = Number(lvl);
  }
  return out;
}

export function buildDriverSnapshot(driver: DriverSnapshotHost) {
  const bot = driver.bot;
  const e = bot.entity;
  const s = driver.session;
  if (!s) throw error(E.NOT_CONNECTED, 'No connected bot.');
  const related = s.relatedEntityIds;
  const now = Date.now();
  for (const [id, until] of related) if (until <= now) related.delete(id);
  const nearby = Object.values(bot.entities ?? {})
    .filter((other): other is EntityLike => Boolean(
      other && other !== e && other.position && other.isValid !== false &&
      !(other.name === 'item' && s.excludedDropIds.has(other.id)),
    ))
    .map(other => ({
      other,
      distance: e.position.distanceTo ? e.position.distanceTo(other.position) : distance(e.position, other.position),
      rank: scoreThreat(other, driver.data.entitiesByName, related.has(other.id)),
    }))
    .filter(v => v.distance <= 16)
    .sort((a, b) => b.rank - a.rank || a.distance - b.distance || a.other.id - b.other.id)
    .slice(0, 16)
    .map(({ other, distance: dist }) => {
      const dropStack = other.name === 'item' ? safeDroppedItem(bot, other) : null;
      return {
        id: other.id,
        name: other.username ?? other.name,
        type: other.type ?? undefined,
        distance: Number(dist.toFixed(1)),
        pos: xyz(other.position),
        ...(related.has(other.id) && { related: true }),
        ...(dropStack?.name && { item: dropStack.name, count: dropStack.count ?? 1 }),
      };
    });
  const eqSlots = equipmentSlots as Record<string, number>;
  const slotName = (dest: string) => driver.ledger.item(dest === 'hand' ? handSlot(bot) : eqSlots[dest])?.name ?? null;
  const rawTod = bot.time?.timeOfDay;
  const dayPhase = dayPhaseFromTime(rawTod);
  const weather = ((bot.thunderState ?? 0) > 0) ? 'thunder' : (bot.isRaining || (bot.rainState ?? 0) > 0) ? 'rain' : 'clear';
  const feetBlock = driver.rawBlock(e.position);
  const motion = new Locomotion({ t: driver.terrain(), bot, source: driver });
  const inWater = Boolean(e.isInWater || motion.waterCell());
  const lease = (driver.navigationPort?.fallWaterAuthority?.arbiter ?? driver._hostArbiter)?.lease;
  const biome = feetBlock?.biome?.name ?? (feetBlock?.biome?.id != null ? driver.data.biomes?.[feetBlock.biome.id]?.name ?? null : null);
  const blockLight = typeof feetBlock?.light === 'number' && Number.isFinite(feetBlock.light) ? feetBlock.light : null;
  const effectiveSkyLight = computeEffectiveSkyLight(feetBlock?.skyLight, rawTod, weather, bot.game?.dimension);
  const light = (blockLight != null || effectiveSkyLight != null)
    ? Math.max(blockLight ?? 0, effectiveSkyLight ?? 0)
    : null;
  const effectsList = Object.values(e.effects ?? {}).map((eff) => {
    const rec = asRecord(eff);
    return { id: rec?.id, amplifier: rec?.amplifier, duration: rec?.duration };
  });
  const containerRev = driver.ledger.seq ?? 0;
  const hotbar = Array.from({ length: 9 }, (_, i) => {
    const slot = 36 + i;
    const it = driver.ledger.item(slot);
    return {
      slot,
      index: i,
      name: it?.name ?? null,
      count: it?.count ?? 0,
      ...(it ? { itemRef: makeItemRef(it, { epoch: driver.epoch, containerRev, windowId: 0, slot, registryData: driver.data }) } : {}),
    };
  });
  return {
    epoch: driver.epoch,
    containerRev,
    dimension: bot.game.dimension ?? 'overworld',
    ultrawarm: s.ultrawarm ?? null,
    bedWorks: driver.bedWorks(),
    respawnAnchorWorks: driver.respawnAnchorWorks(),
    isSleeping: Boolean(bot.isSleeping),
    ...(s.levelId && { levelId: s.levelId }),
    pos: xyz(e.position),
    yaw: e.yaw,
    pitch: e.pitch,
    ...journeyHints(s.lastDeathHint, driver.profile.home),
    onGround: e.onGround === true,
    inVehicle: Boolean(bot.vehicle),
    ...(bot.vehicle && { vehicle: { id: bot.vehicle.id, name: bot.vehicle.name ?? 'vehicle' } }),
    oxygen: driver.ownOxygenLevel(),
    airSupply: driver.ownAirSupply(bot),
    isInWater: Boolean(e.isInWater),
    isInLava: Boolean(e.isInLava),
    inWater,
    breathState: motion.breathState(inWater),
    activeReflex: snapshotActiveReflex(lease, driver.epoch),
    health: bot.health,
    food: bot.food,
    equipment: {
      hand: slotName('hand'),
      offhand: slotName('off-hand'),
      head: slotName('head'),
      torso: slotName('torso'),
      legs: slotName('legs'),
      feet: slotName('feet'),
    },
    hotbar,
    loadedChunkRadius: computeLoadedChunkRadius(bot, e.position, s),
    time: { timeOfDay: bot.time?.timeOfDay ?? null, isDay: bot.time?.isDay ?? null },
    env: {
      dayPhase,
      weather,
      biome,
      light,
      ...(blockLight != null && { blockLight }),
      ...(effectiveSkyLight != null && { skyLight: effectiveSkyLight }),
    },
    inventory: driver.ledger.totals(),
    emptySlots: bot.inventory?.emptySlotCount?.() ?? 0,
    effects: effectsList,
    potionEffects: effectsList,
    nearby,
  };
}

export function driverNearbyEntities(
  driver: MineflayerDriverHost,
  radius = 24,
  origin: Vec3Like | null = null,
  username?: string,
) {
  const bot = driver.bot;
  const defs = driver.data.entitiesByName;
  const base = origin ?? bot.entity.position;
  return Object.values(bot.entities ?? {})
    .filter((e): e is EntityLike => Boolean(
      e && e !== bot.entity && e.position && e.isValid !== false &&
      (username === undefined || e.username === username || e.name === username) &&
      distance(e.position, base) <= radius,
    ))
    .map(e => {
      const dist = Number(distance(e.position, base).toFixed(2));
      const category = isPlayerEntity(e) ? 'player' : isHostileEntity(e, defs) ? 'hostile' : 'passive';
      const health = getEntityHealth(e);
      const metaFields = extractEntityMetaFields(e);
      return {
        id: e.id,
        uuid: e.uuid,
        name: e.name,
        username: e.username,
        type: e.type,
        category,
        distance: dist,
        ...(health !== null && { health }),
        ...metaFields,
        pos: xyz(e.position),
        width: e.width,
        height: e.height,
      };
    })
    .sort((a, b) => (a.distance - b.distance) || (a.id - b.id));
}

export function driverListOnlinePlayers(
  driver: MineflayerDriverHost,
): Array<{ name: string | null; username: string | null; uuid: string | null; type: 'player' }> {
  const bot = driver.session?.bot;
  if (!bot?.players || typeof bot.players !== 'object') return [];
  const selfName = typeof bot.username === 'string' ? bot.username.toLowerCase() : null;
  const selfUuid = typeof bot.entity?.uuid === 'string' ? bot.entity.uuid.replace(/-/g, '').toLowerCase() : null;
  const out: Array<{ name: string | null; username: string | null; uuid: string | null; type: 'player' }> = [];
  for (const [key, raw] of Object.entries(bot.players)) {
    const rec = asRecord(raw);
    const username = typeof rec?.username === 'string' && rec.username.trim() ? rec.username.trim() : (key.trim() || null);
    const uuid = typeof rec?.uuid === 'string' && rec.uuid.trim() ? rec.uuid.trim() : null;
    if (selfName && username && username.toLowerCase() === selfName) continue;
    if (selfUuid && uuid && uuid.replace(/-/g, '').toLowerCase() === selfUuid) continue;
    if (!username && !uuid) continue;
    out.push({ name: username, username, uuid, type: 'player' });
  }
  return out;
}

export function driverTrackPlayer(driver: MineflayerDriverHost, player: string) {
  const s = driver.session;
  const bot = driver.bot;
  const epoch = driver.epoch;
  const dim = bot.game.dimension;
  const e = Object.values(bot.entities ?? {}).find(ent =>
    ent && ent !== bot.entity && ent.isValid !== false &&
    isPlayerEntity(ent) && (ent.username ?? ent.name) === player,
  );
  const uuid = e?.uuid;
  return () => e && s && s === driver.session && !s.ended && driver.epoch === epoch && bot.game.dimension === dim && (!e.dimension || e.dimension === dim) &&
    bot.entities[e.id] === e && e.uuid === uuid && (e.username ?? e.name) === player && e.isValid !== false && e.position &&
    distance(e.position, bot.entity.position) <= 64 && driver.rawBlock(e.position)
    ? { id: e.id, uuid: e.uuid, pos: xyz(e.position), width: e.width, height: e.height, eyeHeight: e.eyeHeight }
    : null;
}

export function driverDroppedItems(driver: MineflayerDriverHost, radius: number, origin: Vec3Like | null = null) {
  const bot = driver.bot;
  const base = origin ?? bot.entity.position;
  type DropItemEntry = {
    id: number;
    item: string;
    count: number;
    nbt: unknown;
    distance: number;
    spawnSeq: unknown;
    pos: Vec3Like;
  };
  return Object.values(bot.entities ?? {})
    .filter((e): e is EntityLike => Boolean(
      e && e.name === 'item' && !driver.session?.excludedDropIds.has(e.id) && e.isValid !== false && e.position &&
      distance(e.position, base) <= radius,
    ))
    .map((e): DropItemEntry | null => {
      const stack = safeDroppedItem(bot, e);
      if (!stack?.name) return null;
      return {
        id: e.id,
        item: stack.name,
        count: stack.count ?? 1,
        nbt: stack.nbt ?? null,
        distance: Number(distance(e.position, base).toFixed(2)),
        spawnSeq: driver.session?.trackedDrops.get(e.id)?.spawnSeq,
        pos: xyz(e.position),
      };
    })
    .filter((d): d is DropItemEntry => Boolean(d?.item))
    .sort((a, b) => (a.distance - b.distance) || (a.id - b.id));
}
