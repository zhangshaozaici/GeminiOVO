// Narrowing adapters that bridge the protocol-level driver view (`MineflayerDriverHost`,
// `MineflayerBotLike`, minimal `TerrainViewLike`) and the richer navigation/locomotion views used by
// the reflex observer. They never copy or wrap values: they only prove (or assert) the structural
// shape the navigation layer reads, so runtime behaviour is identical to passing the live objects.
import type { MineflayerDriverHost } from '../driver-types.js';
import type { GeometryPose } from '../navigation/types.js';
import { Locomotion } from '../navigation/index.js';
import type { LocoBotLike, LocoEntityLike, LocoSourceLike, LocoTerrainLike } from '../navigation/locomotion.js';
import type { EntityLike, MineflayerBotLike, SlotItemLike, TerrainViewLike as ProtocolTerrainViewLike, WorkPoseLike } from '../protocol/types.js';
import type { ItemLike, RawEnchantLike } from '../world-query/types.js';
import { isRecord } from './types.js';

/** Real `TerrainView` instances (and fakes standing in for them) expose the full navigation surface. */
export function isNavTerrainView(value: ProtocolTerrainViewLike | null | undefined): value is ProtocolTerrainViewLike & LocoTerrainLike {
  return isRecord(value);
}

/** `driver.terrain()` narrowed to the navigation terrain surface; throws if the host hands back something else. */
export function navTerrainOf(host: MineflayerDriverHost): LocoTerrainLike {
  const t = host.terrain();
  if (!isNavTerrainView(t)) throw new TypeError('driver.terrain() did not return a navigation terrain view');
  return t;
}

/** An entity whose `position` is present, which is the only field `Locomotion` dereferences eagerly. */
export function isLocoEntity(value: EntityLike | null | undefined): value is EntityLike & LocoEntityLike {
  return value != null && isRecord(value.position);
}

export function isLocoBot<T extends MineflayerBotLike>(bot: T | null | undefined): bot is T & LocoBotLike {
  return bot != null && isLocoEntity(bot.entity);
}

/** The driver doubles as the locomotion oxygen/air source (`ownOxygenLevel`, `ownAirSupply`, `session`, `stopLatch`). */
export function locoSourceOf(host: MineflayerDriverHost): LocoSourceLike {
  return host as LocoSourceLike;
}

/** Locomotion stores the bot it was constructed with (	his.bot = ex.bot), so the bot's own type carries over. */
export type BotLocomotion<B> = Locomotion & { readonly bot: B };

function ownsBot<B>(motion: Locomotion, bot: B): motion is BotLocomotion<B> {
  return motion.bot === bot;
}

export function createLocomotion(host: MineflayerDriverHost, bot: MineflayerBotLike, t: LocoTerrainLike = navTerrainOf(host)): BotLocomotion<MineflayerBotLike & LocoBotLike> {
  if (!isLocoBot(bot)) throw new TypeError('Locomotion requires a bot with a positioned entity');
  const motion = new Locomotion({ t, bot, source: locoSourceOf(host) });
  if (!ownsBot(motion, bot)) throw new TypeError('Locomotion did not retain its bot');
  return motion;
}

/** driver.workPose() is built by WorldGeometry.pose, which always fills width/height/eyeHeight. */
export function isGeometryPose(value: WorkPoseLike): value is WorkPoseLike & GeometryPose {
  return typeof value.width === 'number' && typeof value.height === 'number' && typeof value.eyeHeight === 'number';
}

export function geometryPoseOf(host: MineflayerDriverHost): GeometryPose {
  const pose = host.workPose();
  if (!isGeometryPose(pose)) throw new TypeError('driver.workPose() did not return a complete pose');
  return pose;
}

/** Inventory stacks are mineflayer items: nchants is an array and 
bt an NBT compound when present. */
export function isItemLike(value: SlotItemLike | null | undefined): value is SlotItemLike & ItemLike {
  return value != null && (value.enchants == null || Array.isArray(value.enchants)) && (value.nbt == null || isRecord(value.nbt));
}

export function isRawEnchantList(value: unknown): value is ReadonlyArray<RawEnchantLike> {
  return Array.isArray(value) && value.every(isRecord);
}

/** Enchantments of an armor stack, as quoteDig expects them for helmetEffects. */
export function enchantsOf(item: SlotItemLike | null | undefined): ReadonlyArray<RawEnchantLike> {
  const enchants = item?.enchants;
  return isRawEnchantList(enchants) ? enchants : [];
}
