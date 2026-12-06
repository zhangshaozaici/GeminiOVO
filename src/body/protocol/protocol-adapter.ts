/**
 * Versioned Mineflayer / Minecraft protocol adapter boundary.
 *
 * All raw client packet channel access (`_client`) is encapsulated behind
 * `clientChannel` / `hasClientChannel` / `writeClientPacket` / `onClientPacket` /
 * `offClientPacket` / `prependClientPacketListener` inside `src/body/protocol/`
 * so the rest of `src/body/` never reaches into Mineflayer private client fields.
 */

import {
  asRecord,
  type EventSourceLike,
  type MinecraftDataLike,
  type UnknownRecord,
  type Vec3Like,
  type WindowLike,
} from './types.js';
import {
  DIMENSION_DEFAULTS_1201,
  EFFECT_IDS_1201,
  ENTITY_ACTION_1201,
  ENTITY_STATUS_1201,
  MINEFLAYER_PHYSICS_ANCHORS_1201,
  PROTOCOL_1201_MC_VERSION,
  PROTOCOL_1201_NUMBER,
  WORKSTATION_SLOTS_1201,
  decodeDamageTypes1201,
  decodeDimensionTypes1201,
  patchSmithingWindow1201,
  resolveDimensionTraits1201,
  resolveEffectId1201,
  unpackMultiBlockChange1201,
  unpackMultiBlockRecords1201,
  type MultiBlockChangeEntry,
  type ProtocolDimensionTraits,
  type ProtocolDimensionTypeInfo,
  type UnpackedMultiBlockRecord,
} from './protocol-1201.js';

export type {
  MultiBlockChangeEntry,
  ProtocolDimensionTraits,
  ProtocolDimensionTypeInfo,
  UnpackedMultiBlockRecord,
};

export {
  DIMENSION_DEFAULTS_1201,
  EFFECT_IDS_1201,
  ENTITY_ACTION_1201,
  ENTITY_STATUS_1201,
  MINEFLAYER_PHYSICS_ANCHORS_1201,
  PROTOCOL_1201_MC_VERSION,
  PROTOCOL_1201_NUMBER,
  WORKSTATION_SLOTS_1201,
  decodeDamageTypes1201,
  decodeDimensionTypes1201,
  patchSmithingWindow1201,
  resolveDimensionTraits1201,
  resolveEffectId1201,
  unpackMultiBlockChange1201,
  unpackMultiBlockRecords1201,
};

export type ProtocolBotSource = object | null | undefined;

export interface ProtocolPacketChannel extends EventSourceLike {
  write?(name: string, params?: UnknownRecord, ...rest: unknown[]): unknown;
  listenerCount?(event: string): number;
  uuid?: string;
  state?: string;
  latency?: number;
  version?: string;
  protocolVersion?: number;
  socket?: {
    destroyed?: boolean;
    remoteAddress?: string;
    remotePort?: number;
    [key: string]: unknown;
  };
  end?(reason?: string): void;
  [key: string]: unknown;
}

export interface ProtocolAdapter {
  readonly mcVersion: string;
  readonly protocolVersion: number;
  readonly entityStatus: typeof ENTITY_STATUS_1201;
  readonly effectIds: typeof EFFECT_IDS_1201;
  readonly entityActions: typeof ENTITY_ACTION_1201;
  readonly workstationSlots: typeof WORKSTATION_SLOTS_1201;
  readonly dimensionDefaults: typeof DIMENSION_DEFAULTS_1201;
  readonly physicsAnchors: typeof MINEFLAYER_PHYSICS_ANCHORS_1201;
  clientChannel(bot: ProtocolBotSource): ProtocolPacketChannel | null;
  hasClientChannel(bot: ProtocolBotSource): boolean;
  canWriteClientPacket(bot: ProtocolBotSource): boolean;
  writeClientPacket(bot: ProtocolBotSource, name: string, payload?: UnknownRecord, ...rest: unknown[]): unknown;
  onClientPacket(bot: ProtocolBotSource, event: string, listener: (...args: unknown[]) => void): boolean;
  offClientPacket(bot: ProtocolBotSource, event: string, listener: (...args: unknown[]) => void): boolean;
  prependClientPacketListener(bot: ProtocolBotSource, event: string, listener: (...args: unknown[]) => void): boolean;
  decodeDamageTypes(codec: unknown): Map<number, string>;
  decodeDimensionTypes(codec: unknown): Map<string, ProtocolDimensionTypeInfo>;
  resolveDimensionTraits(
    dimension: string | null | undefined,
    codecTypes?: ReadonlyMap<string | number, ProtocolDimensionTypeInfo> | null,
    game?: { minY?: number; height?: number } | null,
  ): ProtocolDimensionTraits;
  unpackMultiBlockRecords(chunkCoords: Vec3Like | null | undefined, records: unknown): UnpackedMultiBlockRecord[];
  unpackMultiBlockChange(packet: unknown): MultiBlockChangeEntry[];
  patchSmithingWindow(window: WindowLike | null | undefined): boolean;
  resolveEffectId(registry: MinecraftDataLike | null | undefined, effectName: string): number | null;
}

/**
 * Extracts the underlying low-level client packet channel from a Mineflayer bot
 * without exposing `_client` outside `src/body/protocol/`.
 */
export function clientChannel(bot: ProtocolBotSource): ProtocolPacketChannel | null {
  if (!bot || typeof bot !== 'object') return null;
  const raw: unknown = Reflect.get(bot, '_client');
  const rec = asRecord(raw);
  return rec ? (rec as ProtocolPacketChannel) : null;
}

/**
 * Returns `true` when `bot` exposes an active low-level client packet channel.
 */
export function hasClientChannel(bot: ProtocolBotSource): boolean {
  return clientChannel(bot) !== null;
}

/**
 * Returns `true` when `bot`'s client packet channel supports `.write(name, payload)`.
 */
export function canWriteClientPacket(bot: ProtocolBotSource): boolean {
  return typeof clientChannel(bot)?.write === 'function';
}

/**
 * Writes a raw client-to-server packet through `bot`'s packet channel.
 * Returns `false` if the channel or writer is unavailable; otherwise returns
 * the underlying writer's return value (e.g. `false` when gated/declined).
 */
export function writeClientPacket(
  bot: ProtocolBotSource,
  name: string,
  payload?: UnknownRecord,
  ...rest: unknown[]
): unknown {
  const channel = clientChannel(bot);
  if (typeof channel?.write !== 'function') return false;
  return channel.write(name, payload, ...rest);
}

/**
 * Attaches a listener for an inbound server-to-client packet event.
 */
export function onClientPacket(
  bot: ProtocolBotSource,
  event: string,
  listener: (...args: unknown[]) => void,
): boolean {
  const channel = clientChannel(bot);
  if (typeof channel?.on !== 'function') return false;
  channel.on(event, listener);
  return true;
}

/**
 * Detaches a previously attached inbound packet listener.
 */
export function offClientPacket(
  bot: ProtocolBotSource,
  event: string,
  listener: (...args: unknown[]) => void,
): boolean {
  const channel = clientChannel(bot);
  if (!channel) return false;
  if (typeof channel.off === 'function') {
    channel.off(event, listener);
    return true;
  }
  if (typeof channel.removeListener === 'function') {
    channel.removeListener(event, listener);
    return true;
  }
  return false;
}

/**
 * Prepends a listener ahead of existing Mineflayer packet listeners (falling back to `.on()`).
 */
export function prependClientPacketListener(
  bot: ProtocolBotSource,
  event: string,
  listener: (...args: unknown[]) => void,
): boolean {
  const channel = clientChannel(bot);
  if (!channel) return false;
  if (typeof channel.prependListener === 'function') {
    channel.prependListener(event, listener);
    return true;
  }
  if (typeof channel.on === 'function') {
    channel.on(event, listener);
    return true;
  }
  return false;
}

export const PROTOCOL_ADAPTER_1201: ProtocolAdapter = Object.freeze({
  mcVersion: PROTOCOL_1201_MC_VERSION,
  protocolVersion: PROTOCOL_1201_NUMBER,
  entityStatus: ENTITY_STATUS_1201,
  effectIds: EFFECT_IDS_1201,
  entityActions: ENTITY_ACTION_1201,
  workstationSlots: WORKSTATION_SLOTS_1201,
  dimensionDefaults: DIMENSION_DEFAULTS_1201,
  physicsAnchors: MINEFLAYER_PHYSICS_ANCHORS_1201,
  clientChannel,
  hasClientChannel,
  canWriteClientPacket,
  writeClientPacket,
  onClientPacket,
  offClientPacket,
  prependClientPacketListener,
  decodeDamageTypes: decodeDamageTypes1201,
  decodeDimensionTypes: decodeDimensionTypes1201,
  resolveDimensionTraits: resolveDimensionTraits1201,
  unpackMultiBlockRecords: unpackMultiBlockRecords1201,
  unpackMultiBlockChange: unpackMultiBlockChange1201,
  patchSmithingWindow: patchSmithingWindow1201,
  resolveEffectId: resolveEffectId1201,
});

const ADAPTER_BY_KEY = new Map<string | number, ProtocolAdapter>([
  [PROTOCOL_1201_MC_VERSION, PROTOCOL_ADAPTER_1201],
  [PROTOCOL_1201_NUMBER, PROTOCOL_ADAPTER_1201],
  [String(PROTOCOL_1201_NUMBER), PROTOCOL_ADAPTER_1201],
]);

export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([PROTOCOL_1201_MC_VERSION] as const);

/**
 * Returns `true` when the requested Minecraft version or protocol number has an
 * exact registered `ProtocolAdapter`.
 */
export function isProtocolVersionSupported(versionOrProtocol?: string | number | null): boolean {
  if (versionOrProtocol == null || versionOrProtocol === '') return true;
  const key = typeof versionOrProtocol === 'string' ? versionOrProtocol.trim() : versionOrProtocol;
  return ADAPTER_BY_KEY.has(key);
}

/**
 * Resolves a versioned `ProtocolAdapter` by Minecraft version string (e.g. `'1.20.1'`)
 * or protocol number (e.g. `763`), defaulting to MC 1.20.1 (protocol 763).
 */
export function getProtocolAdapter(versionOrProtocol?: string | number | null): ProtocolAdapter {
  if (versionOrProtocol == null || versionOrProtocol === '') {
    return PROTOCOL_ADAPTER_1201;
  }
  const key = typeof versionOrProtocol === 'string' ? versionOrProtocol.trim() : versionOrProtocol;
  return ADAPTER_BY_KEY.get(key) ?? PROTOCOL_ADAPTER_1201;
}
