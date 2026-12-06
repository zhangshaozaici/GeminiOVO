import { isPlayerEntity, isProtectedFriendlyEntity } from '../../policy/entity-policy.js';
import { extractItemEnchants } from '../inventory/player-slots.js';
import { intersectRayBox, raycastFirstHit } from '../navigation/work-geometry.js';
import type {
  AabbBoxTuple,
  CombatBotLike,
  CombatEntityLike,
  CombatItemLike,
  CombatLedgerLike,
  CombatTerrainLike,
  EntityCollectionLike,
  RecordedProjectileShot,
  Vec3Like,
} from './types.js';

export const ARROW_ITEM_NAMES = Object.freeze(new Set(['arrow', 'spectral_arrow', 'tipped_arrow']));
export const RANGED_DAMAGE_TYPES = Object.freeze(new Set(['arrow', 'trident', 'fireworks', 'thrown']));

export const BOW_FULL_SPEED = 3.0;
export const CROSSBOW_SPEED = 3.15;
export const CROSSBOW_FIREWORK_SPEED = 1.6;
export const PROJECTILE_GRAVITY = 0.05;
export const PROJECTILE_DRAG = 0.99;
export const MULTISHOT_SPREAD_RAD = (10 * Math.PI) / 180;
export const DEFAULT_CROSSBOW_LOAD_TICKS = 25;

export type InventoryItemsSource =
  | readonly (CombatItemLike | null | undefined)[]
  | CombatLedgerLike
  | ReadonlyMap<unknown, CombatItemLike | null | undefined>
  | Readonly<Record<string, CombatItemLike | null | undefined>>
  | null
  | undefined;

export interface CollectOtherPlayersOptions {
  includeFriendly?: boolean;
  target?: CombatEntityLike | null;
}

export interface SimulateBallisticTrajectoryOptions {
  origin?: Vec3Like | null;
  yaw?: number;
  pitch?: number;
  speed?: number;
  gravity?: number;
  drag?: number;
  terrain?: CombatTerrainLike | null;
  targetBox?: AabbBoxTuple | null;
  players?: readonly CombatEntityLike[] | null;
  maxTicks?: number;
}

export interface BallisticTrajectoryResult {
  hitTarget: boolean;
  obstructed: boolean;
  obstructedAt: Vec3Like | null;
  blockedByPlayer: boolean;
  blockedPlayerIds: Array<number | string>;
  flightTicks: number;
  impactPoint: Vec3Like | null;
}

export interface SolveBallisticAimOptions {
  eyePos?: Vec3Like | null;
  targetPos?: Vec3Like | null;
  targetVelocity?: Vec3Like | null;
  targetWidth?: number;
  targetHeight?: number;
  targetOnGround?: boolean;
  weaponName?: string | null;
  speed?: number | null;
  gravity?: number;
  drag?: number;
  chargeTicks?: number;
  terrain?: CombatTerrainLike | null;
  players?: readonly CombatEntityLike[] | null;
  multishot?: boolean;
  maxTicks?: number;
}

export interface BallisticAimSolution {
  yaw: number;
  pitch: number;
  speed: number;
  flightTicks: number;
  impactPoint: Vec3Like | null;
  leadAimPoint?: Vec3Like;
  obstructed: boolean;
  obstructedAt: Vec3Like | null;
  blockedByPlayer: boolean;
  blockedPlayerIds: Array<number | string>;
  canHitTarget: boolean;
  trajectories: Array<BallisticTrajectoryResult & { yawOffset: number }>;
}

export interface FindPlayerInProjectileArcOptions {
  bot?: CombatBotLike | null;
  terrain?: CombatTerrainLike | null;
  yaw?: number | null;
  pitch?: number | null;
  speed?: number;
  gravity?: number;
  drag?: number;
  multishot?: boolean;
  maxTicks?: number;
}

export interface ProjectileShotTrackerOptions {
  epoch?: number | null;
  shooterEntityId?: number | string | null;
  defaultWindowMs?: number;
  maxShots?: number;
  clock?: () => number;
}

export interface RecordShotOptions {
  epoch?: number | null;
  shooterEntityId?: number | string | null;
  targetId?: number | string | null;
  targetUuid?: string | null;
  projectileId?: number | string | null;
  projectileName?: string | null;
  weaponName?: string | null;
  multishot?: boolean;
  firedAt?: number;
  windowMs?: number;
}

export interface MarkForeignProjectileOptions {
  epoch?: number | null;
  projectileId?: number | string | null;
  shooterId?: number | string | null;
  at?: number;
}

export interface OnProjectileSpawnedOptions {
  epoch?: number | null;
  projectileId?: number | string | null;
  projectileName?: string | null;
  shooterId?: number | string | null;
  at?: number;
}

export interface MatchShotDamageOptions {
  epoch?: number | null;
  targetId?: number | string | null;
  targetUuid?: string | null;
  causeId?: number | string | null;
  directId?: number | string | null;
  damageType?: string | null;
  shooterEntityId?: number | string | null;
  at?: number;
}

interface ForeignProjectileRecord {
  epoch: number;
  projectileId: number | string;
  shooterId: number | string | null;
  at: number;
}

interface BoxEntityInput {
  position?: Vec3Like | null;
  pos?: Vec3Like | null;
  width?: number | null;
  height?: number | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

function cleanItemName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/^minecraft:/, '').toLowerCase();
}

function readNbtTag(node: unknown): unknown {
  if (node == null) return undefined;
  const rec = asRecord(node);
  if (rec && 'value' in rec) return rec.value;
  return node;
}

function readItemEnchantsList(item: CombatItemLike | null | undefined): Array<{ name: string; lvl: number }> {
  if (!item || typeof item !== 'object') return [];
  const fromNbt = extractItemEnchants(item.nbt ?? null);
  if (fromNbt.length > 0) return fromNbt;
  if (!Array.isArray(item.enchants) || item.enchants.length === 0) return [];
  const out: Array<{ name: string; lvl: number }> = [];
  for (const entry of item.enchants) {
    if (!entry || typeof entry !== 'object') continue;
    const rawName = entry.id ?? entry.name ?? null;
    if (typeof rawName !== 'string' || !rawName) continue;
    const rawLvl = entry.lvl ?? entry.level ?? 1;
    const lvl = typeof rawLvl === 'number' && Number.isInteger(rawLvl) ? rawLvl : 1;
    out.push({ name: rawName.replace(/^minecraft:/, ''), lvl });
  }
  return out;
}

/**
 * Returns the enchantment level (0 if absent) on an item for a given enchantment name.
 */
export function getItemEnchantLevel(item: CombatItemLike | null | undefined, enchantName: string | null | undefined): number {
  const clean = cleanItemName(enchantName);
  let maxLvl = 0;
  for (const e of readItemEnchantsList(item)) {
    if (cleanItemName(e.name) === clean && Number.isFinite(e.lvl) && e.lvl > maxLvl) {
      maxLvl = e.lvl;
    }
  }
  return maxLvl;
}

export function hasMultishotEnchant(item: CombatItemLike | null | undefined): boolean {
  return getItemEnchantLevel(item, 'multishot') > 0;
}

export function hasPiercingEnchant(item: CombatItemLike | null | undefined): boolean {
  return getItemEnchantLevel(item, 'piercing') > 0;
}

export function getQuickChargeLevel(item: CombatItemLike | null | undefined): number {
  return getItemEnchantLevel(item, 'quick_charge');
}

/**
 * Computes vanilla MC 1.20.1 crossbow load duration in ms (25 ticks - 5 ticks/level of Quick Charge).
 */
export function crossbowLoadTimeMs(item: CombatItemLike | null | undefined): number {
  const lvl = getQuickChargeLevel(item);
  const ticks = Math.max(5, DEFAULT_CROSSBOW_LOAD_TICKS - 5 * lvl);
  return ticks * 50;
}

/**
 * Computes vanilla MC 1.20.1 bow arrow release speed (up to 3.0 b/tick at 20+ ticks / 1000ms).
 */
export function bowSpeedForChargeMs(chargeMs = 1000): number {
  const ticks = Math.max(0, Number.isFinite(chargeMs) ? chargeMs : 0) / 50;
  const f = ticks / 20;
  const power = Math.min(1, (f * f + f * 2) / 3);
  return power * BOW_FULL_SPEED;
}

/**
 * Extracts ChargedProjectiles list from prismarine-nbt or plain-object NBT.
 */
function readChargedProjectilesRaw(nbt: unknown): unknown[] {
  const nbtRec = asRecord(nbt);
  if (!nbtRec) return [];
  const root = asRecord(readNbtTag(nbtRec));
  const rawList = root?.ChargedProjectiles ?? nbtRec.ChargedProjectiles ?? null;
  const inner = readNbtTag(rawList);
  if (Array.isArray(inner)) return inner;
  const innerRec = asRecord(inner);
  if (innerRec && Array.isArray(innerRec.value)) return innerRec.value;
  return [];
}

/**
 * Returns true if the held/inspected crossbow is already charged (`Charged: 1` or non-empty `ChargedProjectiles`).
 */
export function isCrossbowLoaded(item: CombatItemLike | null | undefined): boolean {
  if (!item || typeof item !== 'object') return false;
  if (cleanItemName(item.name) !== 'crossbow') return false;
  if (item.charged === true) return true;
  const nbt = asRecord(item.nbt ?? null);
  if (!nbt) return false;
  const root = asRecord(readNbtTag(nbt));
  const chargedTag = readNbtTag(root?.Charged ?? nbt.Charged);
  if (Number(chargedTag) === 1 || chargedTag === true) return true;
  const projectiles = readChargedProjectilesRaw(nbt);
  return projectiles.length > 0;
}

/**
 * Reads the primary loaded projectile registry name on a charged crossbow, or null if unloaded.
 */
export function readCrossbowProjectileName(item: CombatItemLike | null | undefined): string | null {
  if (!isCrossbowLoaded(item) || !item) return null;
  const projectiles = readChargedProjectilesRaw(item.nbt);
  const first = asRecord(projectiles[0]);
  if (!first) return 'arrow';
  const nested = asRecord(readNbtTag(first));
  const id = readNbtTag(first.id ?? nested?.id);
  const clean = cleanItemName(id);
  return clean || 'arrow';
}

function isLedgerWithSnapshot(value: unknown): value is CombatLedgerLike & {
  snapshotSlots: NonNullable<CombatLedgerLike['snapshotSlots']>;
} {
  return (
    value !== null &&
    typeof value === 'object' &&
    'snapshotSlots' in value &&
    typeof (value as { snapshotSlots?: unknown }).snapshotSlots === 'function'
  );
}

function collectInventoryItems(itemsOrLedger: InventoryItemsSource): Array<CombatItemLike | null | undefined> {
  if (!itemsOrLedger) return [];
  if (Array.isArray(itemsOrLedger)) return [...itemsOrLedger];
  if (isLedgerWithSnapshot(itemsOrLedger)) {
    return [...itemsOrLedger.snapshotSlots({ includeCrafting: false, includeArmor: false }).values()];
  }
  if (itemsOrLedger instanceof Map) return [...itemsOrLedger.values()];
  if (typeof itemsOrLedger === 'object') {
    return Object.values(itemsOrLedger as Readonly<Record<string, CombatItemLike | null | undefined>>);
  }
  return [];
}

/**
 * Counts available arrow items (`arrow`, `spectral_arrow`, `tipped_arrow`) in inventory/ledger.
 */
export function countAvailableArrows(
  itemsOrLedger: InventoryItemsSource,
  { includeFireworks = false }: { includeFireworks?: boolean } = {},
): number {
  let total = 0;
  for (const item of collectInventoryItems(itemsOrLedger)) {
    if (!item || typeof item !== 'object') continue;
    const count = item.count ?? 1;
    if (!Number.isFinite(count) || count <= 0) continue;
    const name = cleanItemName(item.name);
    if (ARROW_ITEM_NAMES.has(name) || (includeFireworks && name === 'firework_rocket')) {
      total += count;
    }
  }
  return total;
}

/**
 * Checks whether the player can shoot/load `weaponName`:
 * - Creative mode needs no loose arrows
 * - Already-loaded crossbows (`Charged: 1` / `ChargedProjectiles`) fire with 0 loose arrows
 * - Drawing a bow or loading an empty crossbow requires at least 1 arrow in inventory/ledger.
 */
export function hasAvailableAmmo(
  bot: CombatBotLike | null | undefined,
  ledger: CombatLedgerLike | null | undefined = null,
  { weaponName = null, item = null }: { weaponName?: string | null; item?: CombatItemLike | null } = {},
): boolean {
  if (bot?.game?.gameMode === 'creative') return true;
  const cleanWeapon = cleanItemName(weaponName ?? item?.name);
  if (cleanWeapon === 'crossbow' && isCrossbowLoaded(item)) {
    return true;
  }
  const ledgerActive = Boolean(
    ledger &&
    typeof ledger.snapshotSlots === 'function' &&
    (ledger.hydrated || (ledger.seq ?? 0) > 0 || (ledger.slotRevisions?.size ?? 0) > 0)
  );
  const source: InventoryItemsSource = ledgerActive ? ledger : (bot?.inventory?.slots ?? []);
  if (cleanWeapon === 'crossbow') {
    if (countAvailableArrows(source, { includeFireworks: false }) > 0) return true;
    const offhand = ledgerActive ? ledger?.item?.(45) : bot?.inventory?.slots?.[45];
    return cleanItemName(offhand?.name) === 'firework_rocket' && (offhand?.count ?? 1) > 0;
  }
  return countAvailableArrows(source, { includeFireworks: false }) > 0;
}

function buildEntityBox(entity: BoxEntityInput | null | undefined, pad = 0.3): AabbBoxTuple | null {
  const p = entity?.position ?? entity?.pos;
  if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) return null;
  const rawW = entity?.width;
  const rawH = entity?.height;
  const half = (typeof rawW === 'number' && Number.isFinite(rawW) && rawW > 0 ? rawW : 0.6) / 2 + pad;
  const height = typeof rawH === 'number' && Number.isFinite(rawH) && rawH > 0 ? rawH : 1.8;
  return [
    p.x - half,
    p.y - pad,
    p.z - half,
    p.x + half,
    p.y + height + pad,
    p.z + half,
  ];
}

/**
 * Collects non-self valid player entities from `entities`.
 */
export function collectOtherPlayers(
  entities: EntityCollectionLike,
  botEntity: CombatEntityLike | null | undefined = null,
  opts: CollectOtherPlayersOptions = {},
): CombatEntityLike[] {
  if (!entities) return [];
  const includeFriendly = opts?.includeFriendly === true;
  const target = opts?.target ?? null;
  const list: Array<CombatEntityLike | null | undefined> = entities instanceof Map
    ? [...entities.values()]
    : Array.isArray(entities)
      ? [...entities]
      : Object.values(entities as Readonly<Record<string, CombatEntityLike | null | undefined>>);
  const out: CombatEntityLike[] = [];
  for (const e of list) {
    if (
      !e ||
      e === botEntity ||
      e === target ||
      e.isSelf === true ||
      e.isValid === false ||
      (botEntity?.id != null && e.id === botEntity.id) ||
      (botEntity?.uuid != null && e.uuid === botEntity.uuid) ||
      (target?.id != null && e.id === target.id)
    ) {
      continue;
    }
    if (!isPlayerEntity(e) && !(includeFriendly && isProtectedFriendlyEntity(e, { includeNeutralPack: true }))) continue;
    const pos = e.position ?? e.pos;
    if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) continue;
    out.push(e);
  }
  return out;
}

function lookDir(yaw: number, pitch: number): Vec3Like {
  const cosP = Math.cos(pitch);
  return {
    x: -Math.sin(yaw) * cosP,
    y: Math.sin(pitch),
    z: -Math.cos(yaw) * cosP,
  };
}

/**
 * Simulates a tick-by-tick MC 1.20.1 ballistic trajectory (`pos += vel; vel *= drag; vel.y -= gravity`)
 * testing block collisions and friendly-fire player AABB collisions along every tick segment.
 */
export function simulateBallisticTrajectory({
  origin,
  yaw = 0,
  pitch = 0,
  speed = BOW_FULL_SPEED,
  gravity = PROJECTILE_GRAVITY,
  drag = PROJECTILE_DRAG,
  terrain = null,
  targetBox = null,
  players = [],
  maxTicks = 60,
}: SimulateBallisticTrajectoryOptions = {}): BallisticTrajectoryResult {
  if (!origin || !Number.isFinite(origin.x) || !Number.isFinite(origin.y) || !Number.isFinite(origin.z)) {
    return {
      hitTarget: false,
      obstructed: true,
      obstructedAt: null,
      blockedByPlayer: false,
      blockedPlayerIds: [],
      flightTicks: 0,
      impactPoint: null,
    };
  }
  const dir0 = lookDir(yaw, pitch);
  const pos = { x: origin.x, y: origin.y, z: origin.z };
  const vel = { x: dir0.x * speed, y: dir0.y * speed, z: dir0.z * speed };
  const playerBoxes: Array<{ id: number | string; box: AabbBoxTuple }> = [];
  for (const p of players ?? []) {
    const box = buildEntityBox(p, 0.3);
    if (box !== null) {
      playerBoxes.push({
        id: p.id ?? p.uuid ?? p.username ?? p.name ?? 'player',
        box,
      });
    }
  }

  let targetHit: { tick: number; point: Vec3Like } | null = null;
  let obstructed = false;
  let obstructedAt: Vec3Like | null = null;
  let impactPoint: Vec3Like | null = null;
  let flightTicks = 0;
  const blockedPlayerSet = new Set<number | string>();

  for (let tick = 0; tick < maxTicks; tick++) {
    const next = { x: pos.x + vel.x, y: pos.y + vel.y, z: pos.z + vel.z };
    const segLen = Math.hypot(vel.x, vel.y, vel.z);
    if (segLen > 1e-9) {
      const segDir = { x: vel.x / segLen, y: vel.y / segLen, z: vel.z / segLen };
      const blockHit = terrain
        ? raycastFirstHit(terrain, pos, next, { stopAtFluid: false, maxDist: segLen, extendToMaxDist: false })
        : null;
      const blockT = blockHit ? blockHit.t : Infinity;

      for (const pb of playerBoxes) {
        const pHit = intersectRayBox(pos, segDir, segLen, pb.box);
        if (pHit && pHit.t <= blockT + 1e-6) {
          blockedPlayerSet.add(pb.id);
        }
      }

      if (targetBox && !targetHit) {
        const tHit = intersectRayBox(pos, segDir, segLen, targetBox);
        if (tHit && tHit.t <= blockT + 1e-6) {
          targetHit = {
            tick: tick + tHit.t / segLen,
            point: {
              x: pos.x + segDir.x * tHit.t,
              y: pos.y + segDir.y * tHit.t,
              z: pos.z + segDir.z * tHit.t,
            },
          };
        }
      }

      if (blockHit) {
        impactPoint = targetHit ? targetHit.point : blockHit.point;
        flightTicks = targetHit ? targetHit.tick : tick + blockHit.t / segLen;
        if (!targetHit) {
          obstructed = true;
          obstructedAt = blockHit.pos;
        }
        break;
      }
    }

    pos.x = next.x;
    pos.y = next.y;
    pos.z = next.z;
    vel.x *= drag;
    vel.y *= drag;
    vel.z *= drag;
    vel.y -= gravity;
    flightTicks = tick + 1;
    impactPoint = { x: pos.x, y: pos.y, z: pos.z };
  }

  return {
    hitTarget: Boolean(targetHit),
    obstructed,
    obstructedAt,
    blockedByPlayer: blockedPlayerSet.size > 0,
    blockedPlayerIds: [...blockedPlayerSet],
    flightTicks: Number(flightTicks.toFixed(3)),
    impactPoint,
  };
}

function evalDiscreteVerticalAtHoriz({
  origin,
  pitch,
  speed,
  gravity,
  drag,
  targetHoriz,
  maxTicks = 80,
}: {
  origin: Vec3Like;
  pitch: number;
  speed: number;
  gravity: number;
  drag: number;
  targetHoriz: number;
  maxTicks?: number;
}) {
  const cosP = Math.cos(pitch);
  const sinP = Math.sin(pitch);
  let h = 0;
  let y = origin.y;
  let vh = cosP * speed;
  let vy = sinP * speed;
  for (let tick = 0; tick < maxTicks; tick++) {
    const nextH = h + vh;
    const nextY = y + vy;
    if (nextH >= targetHoriz - 1e-9) {
      const frac = vh > 1e-9 ? Math.max(0, Math.min(1, (targetHoriz - h) / vh)) : 0;
      return {
        reached: true,
        yAtHoriz: y + (nextY - y) * frac,
        flightTicks: tick + frac,
      };
    }
    h = nextH;
    y = nextY;
    vh *= drag;
    vy = vy * drag - gravity;
  }
  return { reached: false, yAtHoriz: y, flightTicks: maxTicks };
}

/**
 * Solves exact MC 1.20.1 ballistic `{ yaw, pitch, flightTicks, impactPoint, obstructed, blockedByPlayer }`
 * including target velocity lead, block collision along the arc, and multishot spread player safety.
 */
export function solveBallisticAim({
  eyePos,
  targetPos,
  targetVelocity = null,
  targetWidth = 0.6,
  targetHeight = 1.8,
  targetOnGround = true,
  weaponName = 'bow',
  speed = null,
  gravity = PROJECTILE_GRAVITY,
  drag = PROJECTILE_DRAG,
  chargeTicks = 20,
  terrain = null,
  players = [],
  multishot = false,
  maxTicks = 60,
}: SolveBallisticAimOptions = {}): BallisticAimSolution {
  if (!eyePos || !targetPos) {
    return {
      yaw: 0,
      pitch: 0,
      speed: BOW_FULL_SPEED,
      flightTicks: 0,
      impactPoint: null,
      obstructed: true,
      obstructedAt: null,
      blockedByPlayer: false,
      blockedPlayerIds: [],
      canHitTarget: false,
      trajectories: [],
    };
  }
  const cleanWeapon = cleanItemName(weaponName);
  const resolvedSpeed = typeof speed === 'number' && Number.isFinite(speed) && speed > 0
    ? speed
    : cleanWeapon === 'crossbow'
      ? CROSSBOW_SPEED
      : bowSpeedForChargeMs(chargeTicks * 50);

  const origin = { x: eyePos.x, y: eyePos.y - 0.1, z: eyePos.z };
  const aimHeight = targetHeight * 0.55;
  const vx = targetVelocity && Number.isFinite(targetVelocity.x) ? targetVelocity.x : 0;
  const vy = targetVelocity && Number.isFinite(targetVelocity.y)
    ? (targetOnGround && Math.abs(targetVelocity.y) < 0.12 ? 0 : targetVelocity.y)
    : 0;
  const vz = targetVelocity && Number.isFinite(targetVelocity.z) ? targetVelocity.z : 0;

  let tEst = Math.hypot(targetPos.x - origin.x, targetPos.y + aimHeight - origin.y, targetPos.z - origin.z) /
    Math.max(0.5, resolvedSpeed);
  let yaw = 0;
  let pitch = 0;
  let leadAimPoint = { x: targetPos.x, y: targetPos.y + aimHeight, z: targetPos.z };

  for (let iter = 0; iter < 4; iter++) {
    leadAimPoint = {
      x: targetPos.x + vx * tEst,
      y: targetPos.y + aimHeight + vy * tEst,
      z: targetPos.z + vz * tEst,
    };
    const dx = leadAimPoint.x - origin.x;
    const dy = leadAimPoint.y - origin.y;
    const dz = leadAimPoint.z - origin.z;
    const horiz = Math.hypot(dx, dz);
    if (horiz < 1e-4) {
      yaw = 0;
      pitch = dy >= 0 ? Math.PI * 0.49 : -Math.PI * 0.49;
      tEst = Math.abs(dy) / Math.max(0.5, resolvedSpeed);
      continue;
    }
    yaw = Math.atan2(-dx, -dz);
    const directPitch = Math.atan2(dy, horiz);
    let lo = Math.max(-Math.PI * 0.49, directPitch - 0.05);
    let hi = Math.min(Math.PI * 0.49, Math.max(directPitch + 0.75, 0.78));
    let bestPitch = directPitch;
    let bestTicks = tEst;

    // Locate a bracket where hi overshoots or reaches peak height
    let hiSample = evalDiscreteVerticalAtHoriz({ origin, pitch: hi, speed: resolvedSpeed, gravity, drag, targetHoriz: horiz });
    if (!hiSample.reached || hiSample.yAtHoriz < leadAimPoint.y) {
      // Try 45 deg optimal range angle
      const opt = Math.PI * 0.25;
      const optSample = evalDiscreteVerticalAtHoriz({ origin, pitch: opt, speed: resolvedSpeed, gravity, drag, targetHoriz: horiz });
      if (optSample.reached && optSample.yAtHoriz >= (hiSample.reached ? hiSample.yAtHoriz : -Infinity)) {
        hi = opt;
        hiSample = optSample;
      }
    }

    for (let step = 0; step < 16; step++) {
      const mid = (lo + hi) * 0.5;
      const sample = evalDiscreteVerticalAtHoriz({ origin, pitch: mid, speed: resolvedSpeed, gravity, drag, targetHoriz: horiz });
      bestPitch = mid;
      bestTicks = sample.flightTicks;
      if (!sample.reached || sample.yAtHoriz < leadAimPoint.y) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    pitch = bestPitch;
    tEst = bestTicks;
  }

  const leadFeet = {
    x: targetPos.x + vx * tEst,
    y: targetPos.y + vy * tEst,
    z: targetPos.z + vz * tEst,
  };
  const targetBox = buildEntityBox({ position: leadFeet, width: targetWidth, height: targetHeight }, 0.3);

  const yawOffsets = multishot ? [-MULTISHOT_SPREAD_RAD, 0, MULTISHOT_SPREAD_RAD] : [0];
  const trajectories = yawOffsets.map((yawOffset) => ({
    yawOffset,
    ...simulateBallisticTrajectory({
      origin,
      yaw: yaw + yawOffset,
      pitch,
      speed: resolvedSpeed,
      gravity,
      drag,
      terrain,
      targetBox: yawOffset === 0 ? targetBox : null,
      players,
      maxTicks,
    }),
  }));

  const centerSim = trajectories.find((tr) => tr.yawOffset === 0) ?? trajectories[0];
  const blockedPlayerIds = [...new Set(trajectories.flatMap((tr) => tr.blockedPlayerIds))];
  const blockedByPlayer = blockedPlayerIds.length > 0;

  return {
    yaw,
    pitch,
    speed: resolvedSpeed,
    flightTicks: centerSim.flightTicks || Number(tEst.toFixed(3)),
    impactPoint: centerSim.impactPoint ?? leadAimPoint,
    leadAimPoint,
    obstructed: centerSim.obstructed,
    obstructedAt: centerSim.obstructedAt,
    blockedByPlayer,
    blockedPlayerIds,
    canHitTarget: !centerSim.obstructed && !blockedByPlayer && centerSim.hitTarget,
    trajectories,
  };
}

/**
 * Checks along the full curved ballistic trajectory (and +/-10 deg multishot spread if active)
 * whether any non-self player entity would be struck before hitting a solid block.
 */
export function findPlayerInProjectileArc({
  bot,
  terrain = null,
  yaw = null,
  pitch = null,
  speed = BOW_FULL_SPEED,
  gravity = PROJECTILE_GRAVITY,
  drag = PROJECTILE_DRAG,
  multishot = false,
  maxTicks = 45,
}: FindPlayerInProjectileArcOptions = {}): CombatEntityLike | null {
  if (!bot?.entity?.position) return null;
  const players = collectOtherPlayers(bot.entities, bot.entity);
  if (players.length === 0) return null;
  const rawEyeHeight = bot.entity.eyeHeight;
  const eyeHeight = typeof rawEyeHeight === 'number' && Number.isFinite(rawEyeHeight) ? rawEyeHeight : 1.62;
  const origin = {
    x: bot.entity.position.x,
    y: bot.entity.position.y + eyeHeight - 0.1,
    z: bot.entity.position.z,
  };
  const entityYaw = bot.entity.yaw;
  const entityPitch = bot.entity.pitch;
  const useYaw = typeof yaw === 'number' && Number.isFinite(yaw)
    ? yaw
    : (typeof entityYaw === 'number' && Number.isFinite(entityYaw) ? entityYaw : 0);
  const usePitch = typeof pitch === 'number' && Number.isFinite(pitch)
    ? pitch
    : (typeof entityPitch === 'number' && Number.isFinite(entityPitch) ? entityPitch : 0);
  const yawOffsets = multishot ? [-MULTISHOT_SPREAD_RAD, 0, MULTISHOT_SPREAD_RAD] : [0];
  for (const offset of yawOffsets) {
    const sim = simulateBallisticTrajectory({
      origin,
      yaw: useYaw + offset,
      pitch: usePitch,
      speed,
      gravity,
      drag,
      terrain,
      players,
      maxTicks,
    });
    if (sim.blockedByPlayer) {
      const hitId = sim.blockedPlayerIds[0];
      return players.find((p) => (p.id ?? p.uuid ?? p.username ?? p.name ?? 'player') === hitId) ?? players[0];
    }
  }
  return null;
}

/**
 * Short-lived in-session fired-shot registry for correlating cross-call ranged hits & kills
 * (`arrow` / `trident` `directId` + `causeId` + same-epoch `damage_event`) while strictly
 * isolating foreign players'/mobs' projectiles.
 */
export class ProjectileShotTracker {
  epoch: number | null;
  shooterEntityId: number | string | null;
  defaultWindowMs: number;
  maxShots: number;
  clock: () => number;
  _seq: number;
  _shots: RecordedProjectileShot[];
  _foreignProjectiles: Map<string, ForeignProjectileRecord>;

  constructor({
    epoch = null,
    shooterEntityId = null,
    defaultWindowMs = 6000,
    maxShots = 64,
    clock = Date.now,
  }: ProjectileShotTrackerOptions = {}) {
    this.epoch = epoch;
    this.shooterEntityId = shooterEntityId;
    this.defaultWindowMs = defaultWindowMs;
    this.maxShots = maxShots;
    this.clock = clock;
    this._seq = 0;
    this._shots = [];
    this._foreignProjectiles = new Map();
  }

  setEpoch(epoch: number | null) {
    this.epoch = epoch;
    this._shots.length = 0;
    this._foreignProjectiles.clear();
  }

  prune(now = this.clock()) {
    this._shots = this._shots.filter((s) => (this.epoch == null || s.epoch === this.epoch) && now - s.firedAt <= s.windowMs);
    for (const [k, entry] of this._foreignProjectiles.entries()) {
      if ((this.epoch != null && entry.epoch !== this.epoch) || now - entry.at > this.defaultWindowMs) {
        this._foreignProjectiles.delete(k);
      }
    }
  }

  recordShot({
    epoch = this.epoch,
    shooterEntityId = this.shooterEntityId,
    targetId = null,
    targetUuid = null,
    projectileId = null,
    projectileName = 'arrow',
    weaponName = 'bow',
    multishot = false,
    firedAt = this.clock(),
    windowMs = this.defaultWindowMs,
  }: RecordShotOptions = {}): RecordedProjectileShot | null {
    if (epoch == null) return null;
    if (this.epoch == null) this.epoch = epoch;
    if (this.shooterEntityId == null && shooterEntityId != null) this.shooterEntityId = shooterEntityId;
    this.prune(firedAt);
    const shot: RecordedProjectileShot = {
      shotId: ++this._seq,
      epoch,
      shooterEntityId: shooterEntityId ?? this.shooterEntityId,
      targetId: targetId ?? null,
      targetUuid: targetUuid ?? null,
      projectileId: projectileId ?? null,
      projectileName: cleanItemName(projectileName) || 'arrow',
      weaponName: cleanItemName(weaponName) || 'bow',
      multishot: Boolean(multishot),
      firedAt,
      windowMs: Number.isFinite(windowMs) && windowMs > 0 ? windowMs : this.defaultWindowMs,
      credited: false,
      matchedDamageCount: 0,
    };
    this._shots.push(shot);
    while (this._shots.length > this.maxShots) {
      this._shots.shift();
    }
    return shot;
  }

  markForeignProjectile({
    epoch = this.epoch,
    projectileId,
    shooterId = null,
    at = this.clock(),
  }: MarkForeignProjectileOptions = {}): boolean {
    if (epoch == null || projectileId == null) return false;
    this._foreignProjectiles.set(`${epoch}:${projectileId}`, { epoch, projectileId, shooterId, at });
    return true;
  }

  onProjectileSpawned({
    epoch = this.epoch,
    projectileId,
    projectileName = null,
    shooterId = null,
    at = this.clock(),
  }: OnProjectileSpawnedOptions = {}): { bound: boolean; reason?: string; foreign?: boolean; shotId?: number } {
    if (epoch == null || projectileId == null) return { bound: false };
    if (this.epoch != null && epoch !== this.epoch) return { bound: false, reason: 'epoch_stale' };
    this.prune(at);
    if (shooterId != null && this.shooterEntityId != null && shooterId !== this.shooterEntityId) {
      this.markForeignProjectile({ epoch, projectileId, shooterId, at });
      return { bound: false, foreign: true };
    }
    const cleanProj = cleanItemName(projectileName);
    const cand = this._shots.find(
      (s) =>
        s.epoch === epoch &&
        s.projectileId == null &&
        !s.credited &&
        at >= s.firedAt &&
        at - s.firedAt <= 1500 &&
        (shooterId == null || s.shooterEntityId == null || s.shooterEntityId === shooterId) &&
        (!cleanProj || s.projectileName === cleanProj || (ARROW_ITEM_NAMES.has(cleanProj) && ARROW_ITEM_NAMES.has(s.projectileName)))
    );
    if (!cand) return { bound: false };
    cand.projectileId = projectileId;
    return { bound: true, shotId: cand.shotId };
  }

  matchDamageEvent({
    epoch,
    targetId,
    targetUuid = null,
    causeId = null,
    directId = null,
    damageType = null,
    shooterEntityId = this.shooterEntityId,
    at = this.clock(),
  }: MatchShotDamageOptions = {}): { matched: true; shot: RecordedProjectileShot } | { matched: false; reason: string } {
    if (epoch == null || (this.epoch != null && epoch !== this.epoch)) {
      return { matched: false, reason: 'epoch_mismatch' };
    }
    const cleanType = cleanItemName(damageType);
    if (cleanType && !RANGED_DAMAGE_TYPES.has(cleanType)) {
      return { matched: false, reason: 'invalid_damage_type' };
    }
    this.prune(at);
    if (directId != null && this._foreignProjectiles.has(`${epoch}:${directId}`)) {
      return { matched: false, reason: 'foreign_projectile' };
    }
    const actorId = shooterEntityId ?? this.shooterEntityId;
    if (actorId == null || causeId == null || causeId !== actorId) {
      return { matched: false, reason: causeId == null ? 'sourceless' : 'third_party' };
    }

    // Check if directId is already claimed by another shot that targeted a different entity
    const directOwner = directId != null
      ? this._shots.find((s) => s.epoch === epoch && s.projectileId === directId)
      : null;
    if (directOwner && directOwner.credited && !directOwner.multishot) {
      return { matched: false, reason: 'projectile_already_credited' };
    }

    const shot = (directOwner && directOwner.epoch === epoch ? directOwner : null) ??
      this._shots.find((s) => {
        if (s.epoch !== epoch) return false;
        if (s.shooterEntityId != null && s.shooterEntityId !== actorId) return false;
        if (s.credited && !s.multishot) return false;
        if (at < s.firedAt || at - s.firedAt > s.windowMs) return false;
        if (s.targetId != null && targetId != null && s.targetId !== targetId) return false;
        if (s.targetUuid != null && targetUuid != null && s.targetUuid !== targetUuid) return false;
        if (s.projectileId != null && directId != null && s.projectileId !== directId) return false;
        return true;
      });

    if (!shot) {
      return { matched: false, reason: 'no_matching_shot' };
    }

    if (shot.targetId != null && targetId != null && shot.targetId !== targetId) {
      return { matched: false, reason: 'target_mismatch' };
    }
    if (shot.targetUuid != null && targetUuid != null && shot.targetUuid !== targetUuid) {
      return { matched: false, reason: 'target_mismatch' };
    }
    if (at < shot.firedAt || at - shot.firedAt > shot.windowMs) {
      return { matched: false, reason: 'shot_expired' };
    }

    if (shot.projectileId == null && directId != null && directId !== actorId) {
      shot.projectileId = directId;
    }
    shot.credited = true;
    shot.matchedDamageCount++;
    return { matched: true, shot };
  }

  activeShots(): RecordedProjectileShot[] {
    return this._shots.map((s) => ({ ...s }));
  }
}
