import { createSocket, type RemoteInfo, type Socket as DgramSocket } from 'node:dgram';
import { randomBytes } from 'node:crypto';
import { link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { networkInterfaces } from 'node:os';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  ContractError,
  DEFAULT_DEFENSIVE_EDIT_ALLOWANCE,
  DEFAULT_PROFILES_PATH,
  ERROR_CODES as E,
  TARGET_MC_VERSION,
  isValidPoint,
} from '../contracts/index.js';
import { getErrorMessage, isRecord, type Point3 } from './types.js';

export type ProfileIdentity = string | { name?: string; uuid?: string };

export interface ProtectedRegionBox {
  id: string;
  dimension: string;
  min: Point3;
  max: Point3;
  label: string;
}

export interface AuthorizedZoneBox {
  id: string;
  dimension: string;
  min: Point3;
  max: Point3;
  allowDig: boolean;
  allowPlace: boolean;
}

export interface BaseAnchorConfig extends Point3 {
  dimension: string;
  radius: number;
}

export interface HomeConfig extends Point3 {
  dimension?: string;
}

export interface ProfileWritePolicy {
  requireAuthorizedZones: boolean;
  protectedRegions: ProtectedRegionBox[];
  authorizedZones: AuthorizedZoneBox[];
}

export interface ValidatedProfile {
  name: string;
  host: string;
  port: 'auto-lan' | number;
  fallbackPort: number;
  version: string;
  username: string;
  auth: 'offline' | 'microsoft';
  owners: ProfileIdentity[];
  friends: ProfileIdentity[];
  cheatShortcuts: boolean;
  autoDefend: boolean;
  allowAutoDrop: boolean;
  allowDiamondCraft?: boolean;
  ownerAck?: boolean;
  fallWaterReflex?: boolean;
  ambientChat?: boolean;
  worldKey?: string;
  keepItems: string[];
  baseAnchor: BaseAnchorConfig | null;
  home: HomeConfig | null;
  defensiveEditAllowance: number;
  writePolicy: ProfileWritePolicy;
  [key: string]: unknown;
}

export type ServerStatusProbeResult =
  | { ok: true; protocol: number | null; versionName: string | null; motd: string }
  | { ok: false; error: string };

function getErrorCode(err: unknown): string | undefined {
  return isRecord(err) && typeof err.code === 'string' ? err.code : undefined;
}

export const MC_1201_PROTOCOL_VERSION = 763;
export const DEFAULT_BASE_ANCHOR_RADIUS = 24;

export const DEFAULT_LOCAL_PROFILE = Object.freeze({
  host: '127.0.0.1',
  port: 'auto-lan',
  fallbackPort: 25565,
  version: TARGET_MC_VERSION,
  username: 'GeminiOVO',
  auth: 'offline',
  owners: Object.freeze([]),
  friends: Object.freeze([]),
  cheatShortcuts: false,
  autoDefend: true,
  allowAutoDrop: true,
  keepItems: Object.freeze([]),
  baseAnchor: null,
  home: null,
  defensiveEditAllowance: DEFAULT_DEFENSIVE_EDIT_ALLOWANCE,
  writePolicy: {
    requireAuthorizedZones: false,
    protectedRegions: [],
    authorizedZones: [],
  },
});

function bad(message: string, hint?: string): never {
  throw new ContractError(E.BAD_ARGUMENT, message, { hint });
}

function validateIntCoord(point: unknown, label: string): Point3 {
  if (!isRecord(point)) bad(`${label} must be an object with integer x, y, z.`);
  const coords: Point3 = { x: 0, y: 0, z: 0 };
  for (const axis of ['x', 'y', 'z'] as const) {
    const val = point[axis];
    if (typeof val !== 'number' || !Number.isSafeInteger(val)) bad(`${label}.${axis} must be a safe integer.`);
    coords[axis] = val;
  }
  return coords;
}

function validateBoxEntry(raw: unknown, index: number, isAuthorized: true): AuthorizedZoneBox;
function validateBoxEntry(raw: unknown, index: number, isAuthorized: false): ProtectedRegionBox;
function validateBoxEntry(raw: unknown, index: number, isAuthorized: boolean): AuthorizedZoneBox | ProtectedRegionBox {
  if (!isRecord(raw)) bad(`Box entry [${index}] must be an object.`);
  if (typeof raw.id !== 'string' || !raw.id.trim()) bad(`Box entry [${index}].id must be a non-empty string.`);
  if (typeof raw.dimension !== 'string' || !raw.dimension.trim()) {
    bad(`Box entry [${index}].dimension must be a non-empty string.`);
  }
  const base = {
    id: raw.id.trim(),
    dimension: raw.dimension.trim(),
    min: validateIntCoord(raw.min, `Box[${index}].min`),
    max: validateIntCoord(raw.max, `Box[${index}].max`),
  };
  if (isAuthorized) {
    if (raw.allowDig !== undefined && typeof raw.allowDig !== 'boolean') {
      bad(`Box entry [${index}].allowDig must be a boolean.`);
    }
    if (raw.allowPlace !== undefined && typeof raw.allowPlace !== 'boolean') {
      bad(`Box entry [${index}].allowPlace must be a boolean.`);
    }
    return {
      ...base,
      allowDig: raw.allowDig !== undefined ? raw.allowDig : false,
      allowPlace: raw.allowPlace !== undefined ? raw.allowPlace : true,
    };
  }
  return {
    ...base,
    label: typeof raw.label === 'string' ? raw.label : '',
  };
}

function validateIdentityList(list: unknown, label: string): ProfileIdentity[] {
  if (list === undefined) return [];
  if (!Array.isArray(list)) bad(`Profile ${label} must be an array.`);
  return list.map((entry: unknown, idx: number): ProfileIdentity => {
    if (typeof entry === 'string') {
      const name = entry.trim();
      if (!name) bad(`Profile ${label}[${idx}] string must be non-empty.`);
      return name;
    }
    if (!isRecord(entry)) bad(`Profile ${label}[${idx}] must be a string or object.`);
    const name = typeof entry.name === 'string' ? entry.name.trim() : undefined;
    const uuid = typeof entry.uuid === 'string' ? entry.uuid.trim().toLowerCase() : undefined;
    if (!name && !uuid) bad(`Profile ${label}[${idx}] requires name or uuid.`);
    return { ...(name ? { name } : {}), ...(uuid ? { uuid } : {}) };
  });
}

function validateOwners(owners: unknown): ProfileIdentity[] {
  return validateIdentityList(owners, 'owners');
}

function validateFriends(friends: unknown): ProfileIdentity[] {
  return validateIdentityList(friends, 'friends');
}

function validateKeepItems(keepItems: unknown, profileName: string): string[] {
  if (keepItems === undefined) return [];
  if (!Array.isArray(keepItems)) bad(`Profile "${profileName}".keepItems must be an array.`);
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < keepItems.length; i++) {
    const raw = keepItems[i];
    if (typeof raw !== 'string' || !raw.trim()) {
      bad(`Profile "${profileName}".keepItems[${i}] must be a non-empty string.`);
    }
    const item = raw.trim();
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function validateBaseAnchor(rawAnchor: unknown, profileName: string): BaseAnchorConfig | null {
  if (rawAnchor === undefined || rawAnchor === null) return null;
  if (!isRecord(rawAnchor)) {
    bad(`Profile "${profileName}".baseAnchor must be an object or null.`);
  }
  const coords: Point3 = { x: 0, y: 0, z: 0 };
  for (const axis of ['x', 'y', 'z'] as const) {
    const val = rawAnchor[axis];
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      bad(`Profile "${profileName}".baseAnchor.${axis} must be a finite number.`);
    }
    coords[axis] = val;
  }
  let dimension = 'overworld';
  if (rawAnchor.dimension !== undefined && rawAnchor.dimension !== null) {
    if (typeof rawAnchor.dimension !== 'string' || !rawAnchor.dimension.trim()) {
      bad(`Profile "${profileName}".baseAnchor.dimension must be a non-empty string.`);
    }
    dimension = rawAnchor.dimension.trim();
  }
  let radius = DEFAULT_BASE_ANCHOR_RADIUS;
  if (rawAnchor.radius !== undefined && rawAnchor.radius !== null) {
    if (typeof rawAnchor.radius !== 'number' || !Number.isFinite(rawAnchor.radius) || rawAnchor.radius <= 0) {
      bad(`Profile "${profileName}".baseAnchor.radius must be a finite positive number.`);
    }
    radius = rawAnchor.radius;
  }
  return { ...coords, dimension, radius };
}

function validateHome(raw: unknown, name: string): HomeConfig | null {
  if (raw === undefined || raw === null) return null;
  if (!isValidPoint(raw)) bad(`Profile "${name}".home must have finite x, y, z coordinates.`);
  const dimension = isRecord(raw) ? raw.dimension : undefined;
  if (dimension !== undefined && (typeof dimension !== 'string' || !dimension.trim())) {
    bad(`Profile "${name}".home.dimension must be a non-empty string.`);
  }
  return { x: raw.x, y: raw.y, z: raw.z, ...(typeof dimension === 'string' && { dimension: dimension.trim() }) };
}

const LOOPBACK_AUTO_LAN_HOSTS: Readonly<Record<string, '127.0.0.1' | 'localhost' | '::1'>> = Object.freeze({
  '127.0.0.1': '127.0.0.1',
  '::ffff:127.0.0.1': '127.0.0.1',
  '[::ffff:127.0.0.1]': '127.0.0.1',
  localhost: 'localhost',
  '::1': '::1',
  '[::1]': '::1',
});

export function validateProfile(name: string, raw: unknown): ValidatedProfile {
  if (typeof name !== 'string' || !name.trim()) bad('Profile name must be a non-empty string.');
  if (!isRecord(raw)) bad(`Profile "${name}" must be a plain object.`);

  const rawHost = raw.host === undefined ? '127.0.0.1' : typeof raw.host === 'string' ? raw.host.trim() : '';
  if (!rawHost) bad(`Profile "${name}".host must be a non-empty string.`);

  const normalizedLoopback = Object.hasOwn(LOOPBACK_AUTO_LAN_HOSTS, rawHost.toLowerCase())
    ? LOOPBACK_AUTO_LAN_HOSTS[rawHost.toLowerCase()]
    : null;
  const host = normalizedLoopback ?? rawHost;

  const rawPort = raw.port === undefined ? 'auto-lan' : raw.port;
  let port: 'auto-lan' | number;
  if (rawPort === 'auto-lan') {
    if (!normalizedLoopback) {
      bad(`Profile "${name}" uses auto-lan so host must be a loopback address (127.0.0.1, localhost, or ::1).`);
    }
    port = 'auto-lan';
  } else if (typeof rawPort === 'number' && Number.isSafeInteger(rawPort) && rawPort >= 1 && rawPort <= 65535) {
    port = rawPort;
  } else {
    bad(`Profile "${name}".port must be "auto-lan" or integer 1..65535.`);
  }

  const fallbackPort = raw.fallbackPort === undefined ? 25565 : raw.fallbackPort;
  if (typeof fallbackPort !== 'number' || !Number.isSafeInteger(fallbackPort) || fallbackPort < 1 || fallbackPort > 65535) {
    bad(`Profile "${name}".fallbackPort must be an integer 1..65535.`);
  }

  const version = raw.version === undefined ? TARGET_MC_VERSION : raw.version;
  if (typeof version !== 'string' || !version.trim()) {
    bad(`Profile "${name}".version must be a non-empty string.`);
  }

  const username = raw.username === undefined ? 'GeminiOVO' : raw.username;
  if (typeof username !== 'string' || !/^[A-Za-z0-9_]{1,16}$/.test(username)) {
    bad(`Profile "${name}".username must match /^[A-Za-z0-9_]{1,16}$/.`);
  }

  const auth = raw.auth === undefined ? 'offline' : raw.auth;
  if (auth !== 'offline' && auth !== 'microsoft') {
    bad(`Profile "${name}".auth must be "offline" or "microsoft".`);
  }

  if (raw.cheatShortcuts !== undefined && typeof raw.cheatShortcuts !== 'boolean') {
    bad(`Profile "${name}".cheatShortcuts must be a boolean.`);
  }
  if (raw.autoDefend !== undefined && typeof raw.autoDefend !== 'boolean') {
    bad(`Profile "${name}".autoDefend must be a boolean.`);
  }
  if (raw.allowAutoDrop !== undefined && typeof raw.allowAutoDrop !== 'boolean') {
    bad(`Profile "${name}".allowAutoDrop must be a boolean.`);
  }
  if (raw.allowDiamondCraft !== undefined && typeof raw.allowDiamondCraft !== 'boolean') {
    bad(`Profile "${name}".allowDiamondCraft must be a boolean.`);
  }
  if (raw.ownerAck !== undefined && typeof raw.ownerAck !== 'boolean') {
    bad(`Profile "${name}".ownerAck must be a boolean.`);
  }
  if (raw.fallWaterReflex !== undefined && typeof raw.fallWaterReflex !== 'boolean') {
    bad(`Profile "${name}".fallWaterReflex must be a boolean.`);
  }
  if (raw.ambientChat !== undefined && typeof raw.ambientChat !== 'boolean') {
    bad(`Profile "${name}".ambientChat must be a boolean.`);
  }
  let worldKey: string | undefined;
  if (raw.worldKey !== undefined && raw.worldKey !== null) {
    if (typeof raw.worldKey !== 'string' || !raw.worldKey.trim()) {
      bad(`Profile "${name}".worldKey must be a non-empty string.`);
    }
    worldKey = raw.worldKey.trim();
  }
  const defensiveEditAllowance = raw.defensiveEditAllowance === undefined
    ? DEFAULT_DEFENSIVE_EDIT_ALLOWANCE : raw.defensiveEditAllowance;
  if (typeof defensiveEditAllowance !== 'number' || !Number.isSafeInteger(defensiveEditAllowance) || defensiveEditAllowance < 0) {
    bad(`Profile "${name}".defensiveEditAllowance must be a non-negative integer.`);
  }

  const wp = raw.writePolicy === undefined ? {} : raw.writePolicy;
  if (!isRecord(wp)) bad(`Profile "${name}".writePolicy must be an object.`);
  if (wp.requireAuthorizedZones !== undefined && typeof wp.requireAuthorizedZones !== 'boolean') {
    bad(`Profile "${name}".writePolicy.requireAuthorizedZones must be a boolean.`);
  }
  if (wp.protectedRegions !== undefined && !Array.isArray(wp.protectedRegions)) {
    bad(`Profile "${name}".writePolicy.protectedRegions must be an array.`);
  }
  if (wp.authorizedZones !== undefined && !Array.isArray(wp.authorizedZones)) {
    bad(`Profile "${name}".writePolicy.authorizedZones must be an array.`);
  }

  return {
    name: name.trim(),
    host,
    port,
    fallbackPort,
    version: version.trim(),
    username,
    auth,
    owners: validateOwners(raw.owners),
    friends: validateFriends(raw.friends),
    cheatShortcuts: Boolean(raw.cheatShortcuts),
    autoDefend: raw.autoDefend === undefined ? true : raw.autoDefend,
    allowAutoDrop: raw.allowAutoDrop === undefined ? true : raw.allowAutoDrop,
    ...(raw.allowDiamondCraft !== undefined ? { allowDiamondCraft: raw.allowDiamondCraft } : {}),
    ...(raw.ownerAck !== undefined ? { ownerAck: raw.ownerAck } : {}),
    ...(raw.fallWaterReflex !== undefined ? { fallWaterReflex: raw.fallWaterReflex } : {}),
    ...(raw.ambientChat !== undefined ? { ambientChat: raw.ambientChat } : {}),
    ...(worldKey !== undefined ? { worldKey } : {}),
    keepItems: validateKeepItems(raw.keepItems, name.trim()),
    baseAnchor: validateBaseAnchor(raw.baseAnchor, name.trim()),
    home: validateHome(raw.home, name.trim()),
    defensiveEditAllowance,
    writePolicy: {
      requireAuthorizedZones: Boolean(wp.requireAuthorizedZones),
      protectedRegions: (wp.protectedRegions ?? []).map((b: unknown, i: number) => validateBoxEntry(b, i, false)),
      authorizedZones: (wp.authorizedZones ?? []).map((b: unknown, i: number) => validateBoxEntry(b, i, true)),
    },
  };
}

function defaultProfilesPayload() {
  return {
    schemaVersion: 1,
    defaultProfile: 'local',
    profiles: { local: structuredClone(DEFAULT_LOCAL_PROFILE) },
  };
}

async function publishDefaultProfiles(filePath: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const payload = JSON.stringify(defaultProfilesPayload(), null, 2) + '\n';
  try {
    await writeFile(tmpPath, payload, { mode: 0o600, flag: 'wx' });
    try {
      await link(tmpPath, filePath);
    } catch (err: unknown) {
      if (getErrorCode(err) !== 'EEXIST') throw err;
    }
  } finally {
    await unlink(tmpPath).catch(() => {});
  }
}

export async function loadProfiles({
  path = process.env.GEMINI_OVO_PROFILES_PATH ?? DEFAULT_PROFILES_PATH,
  createIfMissing = true,
}: {
  path?: string;
  createIfMissing?: boolean;
} = {}): Promise<{ path: string; defaultProfile: string; profiles: Map<string, ValidatedProfile> }> {
  let rawText: string;
  try {
    rawText = await readFile(path, 'utf8');
  } catch (err: unknown) {
    const code = getErrorCode(err);
    if (code === 'ENOENT' && createIfMissing) {
      await publishDefaultProfiles(path);
      rawText = await readFile(path, 'utf8');
    } else if (code === 'ENOENT') {
      bad(`Profiles config not found at "${path}".`);
    } else {
      throw err;
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err: unknown) {
    bad(`Invalid JSON in profiles file "${path}": ${getErrorMessage(err)}`);
  }
  if (!isRecord(parsed) || !isRecord(parsed.profiles)) {
    bad(`Profiles file "${path}" must contain a "profiles" object.`);
  }

  const profiles = new Map<string, ValidatedProfile>();
  for (const [key, val] of Object.entries(parsed.profiles)) {
    const validated = validateProfile(key, val);
    profiles.set(validated.name, validated);
  }
  if (profiles.size === 0) bad(`Profiles file "${path}" contains no profiles.`);

  const defaultProfile = typeof parsed.defaultProfile === 'string' && profiles.has(parsed.defaultProfile)
    ? parsed.defaultProfile
    : profiles.keys().next().value!;

  return { path, defaultProfile, profiles };
}

function encodeVarInt(value: number): Buffer {
  const bytes: number[] = [];
  let v = value >>> 0;
  do {
    let temp = v & 0x7f;
    v >>>= 7;
    if (v !== 0) temp |= 0x80;
    bytes.push(temp);
  } while (v !== 0);
  return Buffer.from(bytes);
}

function decodeVarInt(buf: Buffer, offset = 0): { value: number; bytes: number } | null {
  let numRead = 0;
  let result = 0;
  while (true) {
    if (offset + numRead >= buf.length) return null;
    const read = buf[offset + numRead];
    result |= (read & 0x7f) << (7 * numRead);
    numRead++;
    if (numRead > 5) throw new Error('VarInt is too big.');
    if ((read & 0x80) === 0) return { value: result, bytes: numRead };
  }
}

function frameMcPacket(payload: Buffer): Buffer {
  return Buffer.concat([encodeVarInt(payload.length), payload]);
}

function encodeMcString(str: string): Buffer {
  const utf8 = Buffer.from(str, 'utf8');
  return Buffer.concat([encodeVarInt(utf8.length), utf8]);
}

function extractMotd(desc: unknown): string {
  if (typeof desc === 'string') return desc;
  if (!isRecord(desc)) return '';
  let out = typeof desc.text === 'string' ? desc.text : '';
  if (Array.isArray(desc.extra)) {
    for (const part of desc.extra) out += extractMotd(part);
  }
  return out;
}

export function parseLanAnnouncement(text: unknown): { port: number; motd: string } | null {
  if (typeof text !== 'string') return null;
  const adMatch = /\[AD\](\d{1,5})\[\/AD\]/.exec(text);
  if (!adMatch) return null;
  const port = Number(adMatch[1]);
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) return null;
  const motdMatch = /\[MOTD\](.*?)\[\/MOTD\]/s.exec(text);
  return { port, motd: motdMatch ? motdMatch[1].trim() : '' };
}

const MAX_SLP_PACKET_BYTES = 256 * 1024;
const MAX_SLP_BUFFER_BYTES = 512 * 1024;

/**
 * Performs a real Minecraft Server List Ping (SLP) status handshake over TCP.
 */
export function probeMcServerStatus({ host = '127.0.0.1', port, timeoutMs = 1500, signal }: { host?: string; port?: number; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<ServerStatusProbeResult> {
  if (typeof port !== 'number' || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
    return Promise.resolve({ ok: false, error: 'Invalid port' });
  }
  if (signal?.aborted) return Promise.resolve({ ok: false, error: 'Aborted' });

  return new Promise((resolve) => {
    let settled = false;
    let buf: Buffer = Buffer.alloc(0);
    const socket = createConnection({ host, port });

    const done = (res: ServerStatusProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      socket.removeAllListeners();
      socket.destroy();
      resolve(res);
    };

    const onAbort = () => done({ ok: false, error: 'Aborted' });
    const timer = setTimeout(() => done({ ok: false, error: 'Timed out' }), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });

    socket.on('error', (err) => done({ ok: false, error: err.message }));
    socket.on('close', () => done({ ok: false, error: 'Connection closed before SLP response' }));

    socket.on('connect', () => {
      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(port, 0);
      const handshakeBody = Buffer.concat([
        encodeVarInt(0x00),
        encodeVarInt(MC_1201_PROTOCOL_VERSION),
        encodeMcString(host),
        portBuf,
        encodeVarInt(1),
      ]);
      const statusRequest = frameMcPacket(encodeVarInt(0x00));
      socket.write(Buffer.concat([frameMcPacket(handshakeBody), statusRequest]));
    });

    socket.on('data', (chunk: Buffer) => {
      if (buf.length + chunk.length > MAX_SLP_BUFFER_BYTES) {
        return done({ ok: false, error: 'SLP response exceeded buffer limit' });
      }
      buf = Buffer.concat([buf, chunk]);
      try {
        const lenInfo = decodeVarInt(buf, 0);
        if (!lenInfo) return;
        if (lenInfo.value <= 0 || lenInfo.value > MAX_SLP_PACKET_BYTES) {
          return done({ ok: false, error: 'Invalid SLP packet length' });
        }
        const frameEnd = lenInfo.bytes + lenInfo.value;
        if (buf.length < frameEnd) return;

        let offset = lenInfo.bytes;
        const pidInfo = decodeVarInt(buf, offset);
        if (!pidInfo || offset + pidInfo.bytes > frameEnd || pidInfo.value !== 0x00) {
          return done({ ok: false, error: 'Unexpected SLP packet ID' });
        }
        offset += pidInfo.bytes;
        const strLenInfo = decodeVarInt(buf, offset);
        if (!strLenInfo || strLenInfo.value < 0 || offset + strLenInfo.bytes > frameEnd) {
          return done({ ok: false, error: 'Malformed SLP JSON length' });
        }
        offset += strLenInfo.bytes;
        if (offset + strLenInfo.value > frameEnd) {
          return done({ ok: false, error: 'Truncated SLP JSON payload' });
        }
        const json: unknown = JSON.parse(buf.subarray(offset, offset + strLenInfo.value).toString('utf8'));
        const jsonRec = isRecord(json) ? json : null;
        const versionRec = isRecord(jsonRec?.version) ? jsonRec.version : null;
        const protocol = typeof versionRec?.protocol === 'number' && Number.isSafeInteger(versionRec.protocol) ? versionRec.protocol : null;
        const versionName = typeof versionRec?.name === 'string' ? versionRec.name : null;
        done({ ok: true, protocol, versionName, motd: extractMotd(jsonRec?.description) });
      } catch (err: unknown) {
        done({ ok: false, error: getErrorMessage(err) });
      }
    });
  });
}

function getLocalIpv4Addresses({ includeInternal = true, interfaces = networkInterfaces() }: { includeInternal?: boolean; interfaces?: ReturnType<typeof networkInterfaces> } = {}): Set<string> {
  const ips = new Set<string>(includeInternal ? ['127.0.0.1'] : []);
  for (const addrs of Object.values(interfaces ?? {})) {
    for (const info of addrs ?? []) {
      if ((info.family === 'IPv4' || (info.family as unknown) === 4) && info.address && (includeInternal || !info.internal)) {
        ips.add(info.address);
      }
    }
  }
  return ips;
}

export function startDefaultUdpLanListener(
  onAnnouncement: (text: string, address: string) => void,
  { createUdpSocket = createSocket, interfaces }: { createUdpSocket?: typeof createSocket; interfaces?: ReturnType<typeof networkInterfaces> } = {}
): { ready: Promise<boolean>; close: () => void } {
  let socket: DgramSocket | null = null;
  let closed = false;
  const ready = new Promise<boolean>((resolve) => {
    try {
      socket = createUdpSocket({ type: 'udp4', reuseAddr: true });
      socket.on('error', () => {
        if (!closed) {
          closed = true;
          try { socket?.close(); } catch { /* ignore: socket already closed on error */ }
          socket = null;
        }
        resolve(false);
      });
      socket.on('message', (msg: Buffer, rinfo: RemoteInfo) => {
        onAnnouncement(msg.toString('utf8'), rinfo.address);
      });
      socket.bind(4445, '0.0.0.0', () => {
        if (closed || !socket) return resolve(false);
        let joined = 0;
        const nicIps = getLocalIpv4Addresses({
          includeInternal: false,
          ...(interfaces ? { interfaces } : {}),
        });
        for (const ip of nicIps) {
          try {
            socket.addMembership('224.0.2.60', ip);
            joined++;
          } catch { /* ignore: interface may not support IPv4 multicast membership */ }
        }
        if (joined === 0) {
          try {
            socket.addMembership('224.0.2.60');
            joined++;
          } catch { /* ignore: default multicast membership unavailable on host */ }
        }
        resolve(joined > 0);
      });
    } catch {
      resolve(false);
    }
  });
  return {
    ready,
    close() {
      if (closed) return;
      closed = true;
      if (socket) {
        try { socket.close(); } catch { /* ignore: UDP socket already closed */ }
        socket = null;
      }
    },
  };
}

/**
 * Discovers a local Minecraft 1.20.1 (protocol 763) LAN or fallback server on 127.0.0.1.
 */
export async function discoverLocalLanPort({
  fallbackPort = 25565,
  timeoutMs = 2500,
  signal,
  probe = probeMcServerStatus,
  udpListener,
}: {
  fallbackPort?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  probe?: typeof probeMcServerStatus;
  udpListener?: (onAnnouncement: (rawText: string, remoteIp: string) => void) => { ready?: Promise<boolean> | boolean; close?: () => void };
} = {}): Promise<{ host: string; port: number; motd: string; source: string }> {
  if (signal?.aborted) {
    throw new ContractError(E.INTERRUPTED, 'LAN discovery canceled.');
  }

  const localIps = getLocalIpv4Addresses();
  const candidates = new Map<number, { port: number; motd: string; source: string; result: ServerStatusProbeResult | null }>();
  const inFlight = new Set<Promise<void>>();

  let resolvedFirstMatch = false;
  let resolveFirstMatch!: (value: boolean) => void;
  const firstMatchPromise = new Promise<boolean>((resolve) => {
    resolveFirstMatch = resolve;
  });

  const submitCandidate = (port: number, motd: string, source: string) => {
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535 || candidates.has(port)) return;
    const entry: { port: number; motd: string; source: string; result: ServerStatusProbeResult | null } = { port, motd, source, result: null };
    candidates.set(port, entry);
    const task = Promise.resolve()
      .then(() => probe({ host: '127.0.0.1', port, timeoutMs: Math.min(1200, timeoutMs), signal }))
      .then((res) => {
        entry.result = res;
        if (!resolvedFirstMatch && res?.ok && res.protocol === MC_1201_PROTOCOL_VERSION) {
          resolvedFirstMatch = true;
          resolveFirstMatch(true);
        }
      })
      .catch((err: unknown) => { entry.result = { ok: false, error: getErrorMessage(err) }; })
      .finally(() => { inFlight.delete(task); });
    inFlight.add(task);
  };

  const onAnnouncement = (rawText: string, remoteIp: string) => {
    if (remoteIp && !localIps.has(remoteIp)) return;
    const parsed = parseLanAnnouncement(rawText);
    if (parsed) submitCandidate(parsed.port, parsed.motd, 'lan-udp');
  };

  const listener = udpListener ? udpListener(onAnnouncement) : startDefaultUdpLanListener(onAnnouncement);
  try {
    const startedAt = Date.now();
    submitCandidate(fallbackPort, '', 'fallback');
    const udpActive = await Promise.race([
      Promise.resolve(listener?.ready ?? false),
      delay(Math.min(300, timeoutMs), false, { signal }).catch(() => false),
    ]);

    if (udpActive) {
      const waitBudget = Math.max(0, Math.min(1800, timeoutMs) - (Date.now() - startedAt));
      if (waitBudget > 0 && !resolvedFirstMatch) {
        await Promise.race([
          firstMatchPromise,
          delay(waitBudget, false, { signal }).catch(() => false),
        ]);
      }
      if (resolvedFirstMatch) {
        const remaining = Math.max(0, timeoutMs - (Date.now() - startedAt));
        const graceMs = Math.min(300, remaining);
        if (graceMs > 0) await delay(graceMs, undefined, { signal }).catch(() => {});
      }
    }
    await Promise.allSettled([...inFlight]);
  } finally {
    try { listener?.close?.(); } catch { /* ignore: LAN listener teardown failure */ }
  }

  if (signal?.aborted) {
    throw new ContractError(E.INTERRUPTED, 'LAN discovery canceled.');
  }

  const matches: Array<{ host: string; port: number; motd: string; source: string }> = [];
  for (const entry of candidates.values()) {
    if (entry.result?.ok && entry.result.protocol === MC_1201_PROTOCOL_VERSION) {
      matches.push({
        host: '127.0.0.1',
        port: entry.port,
        motd: entry.motd || entry.result.motd || '',
        source: entry.source,
      });
    }
  }

  if (matches.length === 0) {
    throw new ContractError(E.NOT_CONNECTED, '未检测到本机 Minecraft 1.20.1 局域网世界。', {
      hint: 'Open Minecraft Java 1.20.1, enter a world and click "Open to LAN" (对局域网开放), or set a fixed port in ~/.gemini-ovo/profiles.json.',
    });
  }
  if (matches.length > 1) {
    const ports = matches.map((m) => m.port);
    throw new ContractError(E.BAD_ARGUMENT, '检测到多个本机 Minecraft 1.20.1 局域网端口: ' + ports.join(', '), {
      hint: '请在 profiles.json 的对应配置 port 中填写 Minecraft 游戏内显示的明确局域网端口。',
      details: { ports },
    });
  }
  return matches[0];
}

export async function resolveProfileEndpoint(
  profile: { host: string; port?: number | string; fallbackPort?: number },
  { signal, discover = discoverLocalLanPort }: { signal?: AbortSignal; discover?: typeof discoverLocalLanPort } = {},
): Promise<{ host: string; port: number; motd?: string; source: string }> {
  if (typeof profile.port === 'number' && Number.isSafeInteger(profile.port)) {
    return { host: profile.host, port: profile.port, source: 'config' };
  }
  const found = await discover({ fallbackPort: profile.fallbackPort, signal });
  return { host: '127.0.0.1', port: found.port, motd: found.motd, source: found.source };
}
