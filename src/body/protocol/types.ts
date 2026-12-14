/**
 * Zero-dependency leaf structural types and runtime narrowing helpers
 * for `src/body/` core, `v5/**`, `inventory/**`, and `protocol/**`.
 *
 * IMPORTANT: Only type-only imports of other zero-cycle leaf type modules are allowed
 * (currently `world-query/types`) so this stays an acyclic leaf in the module graph.
 */

import type { McDataLike } from '../world-query/types.js';

export type UnknownRecord = Record<string, unknown>;

export type ForegroundRetreatKind = 'escape' | 'surface' | 'retreat_home';

export function asForegroundRetreatKind(value: unknown): ForegroundRetreatKind | null {
  return value === 'escape' || value === 'surface' || value === 'retreat_home' ? value : null;
}

export interface Vec3Like {
  x: number;
  y: number;
  z: number;
  offset?(dx: number, dy: number, dz: number): Vec3Like;
  floored?(): Vec3Like;
  plus?(other: Vec3Like): Vec3Like;
  minus?(other: Vec3Like): Vec3Like;
  distanceTo?(other: Vec3Like): number;
  clone?(): Vec3Like;
}

export interface EnchantEntryLike {
  name?: string;
  id?: string | number;
  lvl?: number;
  level?: number;
  [key: string]: unknown;
}

export interface SlotItemLike {
  name?: string;
  type?: number;
  count?: number;
  slot?: number;
  metadata?: number;
  stackSize?: number;
  maxStackSize?: number;
  durabilityUsed?: number;
  maxDurability?: number;
  damage?: number;
  nbt?: unknown;
  enchants?: readonly EnchantEntryLike[];
  customName?: string | null;
  displayName?: string | null;
  itemId?: number;
  itemCount?: number;
  present?: boolean;
  variant?: string;
  itemRef?: string;
  components?: unknown;
  componentMap?: unknown;
  [key: string]: unknown;
}

export interface RawPacketSlotLike {
  present?: boolean;
  itemId?: number;
  blockId?: number;
  itemCount?: number;
  nbtData?: unknown;
  [key: string]: unknown;
}

export interface WindowLike {
  id: number;
  type?: string | number;
  title?: unknown;
  slots: Array<SlotItemLike | null | undefined>;
  selectedItem?: SlotItemLike | null;
  inventoryStart?: number;
  inventoryEnd?: number;
  craftingResultSlot?: number;
  requiresConfirmation?: boolean;
  stateId?: number;
  emptySlotCount?(): number;
  containerItems?(): SlotItemLike[];
  items?(): SlotItemLike[];
  count?(itemType: number, metadata?: number | null): number;
  close?(): void;
  updateSlot?(slot: number, newItem: SlotItemLike | null): void;
  [key: string]: unknown;
}

export interface BlockLike {
  name: string;
  type?: number;
  stateId?: number;
  metadata?: number;
  position: Vec3Like;
  boundingBox?: string;
  diggable?: boolean;
  transparent?: boolean;
  solid?: boolean;
  material?: string;
  hardness?: number | null;
  harvestTools?: Record<string, boolean> | null;
  drops?: unknown[];
  shapes?: number[][];
  light?: number;
  skyLight?: number;
  biome?: { id?: number; name?: string; [key: string]: unknown };
  canHarvest?(heldItemType: number | null): boolean;
  _properties?: UnknownRecord;
  getProperties?(): UnknownRecord;
  [key: string]: unknown;
}

export interface EntityLike {
  id: number;
  name?: string;
  type?: string;
  username?: string;
  displayName?: string;
  position: Vec3Like;
  pos?: Vec3Like;
  velocity?: Vec3Like;
  yaw?: number;
  pitch?: number;
  headYaw?: number;
  eyeHeight?: number;
  dimension?: string;
  onGround?: boolean;
  isValid?: boolean;
  health?: number;
  maxHealth?: number;
  absorption?: number;
  metadata?: unknown[];
  equipment?: Array<SlotItemLike | null | undefined>;
  heldItem?: SlotItemLike | null;
  vehicle?: EntityLike | null;
  passengers?: EntityLike[];
  height?: number;
  width?: number;
  kind?: string;
  mobType?: string;
  category?: string;
  uuid?: string | null;
  effects?: UnknownRecord;
  attributes?: UnknownRecord;
  isInWater?: boolean;
  isInLava?: boolean;
  isInWeb?: boolean;
  item?: unknown;
  distance?: number;
  [key: string]: unknown;
}

export interface PlayerEntryLike {
  username?: string;
  uuid?: string;
  entity?: EntityLike | null;
  ping?: number;
  gamemode?: number;
  [key: string]: unknown;
}

export interface EventSourceLike {
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  once?(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
  prependListener?(event: string, listener: (...args: unknown[]) => void): unknown;
  emit?(event: string, ...args: unknown[]): unknown;
}

export interface MineflayerClientLike extends EventSourceLike {
  write(name: string, params?: UnknownRecord): void;
  socket?: {
    destroyed?: boolean;
    remoteAddress?: string;
    remotePort?: number;
    [key: string]: unknown;
  };
  state?: string;
  latency?: number;
  version?: string;
  protocolVersion?: number;
  end?(reason?: string): void;
  [key: string]: unknown;
}

export interface ProtocolItemDefLike {
  id?: number;
  name?: string;
  stackSize?: number;
  maxDurability?: number;
}

export interface ProtocolFoodDefLike {
  id?: number;
  name?: string;
  foodPoints?: number;
  saturation?: number;
  effectiveQuality?: number;
}

/**
 * Registry shape shared with world-query's `McDataLike` (structurally compatible both ways).
 * Only fields absent from `McDataLike`, or widened with optional extras, are declared here.
 */
export interface MinecraftDataLike extends McDataLike {
  type?: string;
  supportFeature?(name: string): unknown;
  items?: Readonly<Record<number, ProtocolItemDefLike | undefined>>;
  itemsByName?: Readonly<Record<string, ProtocolItemDefLike | undefined>>;
  foodsByName?: Readonly<Record<string, ProtocolFoodDefLike | undefined>>;
  blocks?: Record<number, { id: number; name: string; harvestTools?: Record<string, boolean> | null; states?: unknown[]; boundingBox?: string; hardness?: number | null; material?: string | null; transparent?: boolean; diggable?: boolean }>;
  entities?: Record<number, { id: number; name: string; type?: string; width?: number | null; height?: number | null; category?: string }>;
  entitiesByName?: Record<string, { id?: number; name?: string; type?: string; width?: number | null; height?: number | null; category?: string; metadataKeys?: string[] } | undefined>;
  entitiesArray?: Array<{ id: number; name: string; type?: string }>;
  recipes?: Record<string | number, unknown[]>;
  enchantments?: Record<number, { id: number; name: string; maxLevel?: number }>;
  enchantmentsByName?: Record<string, { id: number; name: string; maxLevel?: number }>;
  foods?: Record<number, { id: number; name: string; foodPoints?: number; saturation?: number; effectiveQuality?: number }>;
  blockLoot?: Record<string, { drops?: Array<{ noSilkTouch?: boolean; silkTouch?: boolean; item: string }> }> | null;
  biomes?: Record<number, { id: number; name: string }>;
  loginPacket?: { dimensionCodec?: unknown };
  version?: { minecraftVersion?: string; version?: number; majorVersion?: string };
}
export interface BotGameStateLike {
  dimension?: string;
  gameMode?: string;
  hardcore?: boolean;
  difficulty?: string;
  levelType?: string;
  minY?: number;
  height?: number;
  maxPlayers?: number;
  [key: string]: unknown;
}

export interface BotTimeLike {
  time?: number;
  timeOfDay?: number;
  day?: number;
  isDay?: boolean;
  moonPhase?: number;
  age?: number;
  bigAge?: bigint;
  bigTime?: bigint;
  [key: string]: unknown;
}

export interface BotWorldLike {
  getColumn?(chunkX: number, chunkZ: number): unknown;
  getColumns?(): unknown[];
  getLoadedColumn?(chunkX: number, chunkZ: number): unknown;
  getLoadedColumnAt?(pos: Vec3Like): unknown;
  columns?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface MineflayerBotLike extends EventSourceLike {
  entity?: EntityLike;
  entities?: Record<string | number, EntityLike>;
  players?: Record<string, PlayerEntryLike>;
  player?: PlayerEntryLike | null;
  vehicle?: EntityLike | null;
  jumpQueued?: boolean;
  username?: string;
  version?: string;
  registry?: MinecraftDataLike;
  inventory?: WindowLike;
  currentWindow?: WindowLike | null;
  quickBarSlot?: number;
  health?: number;
  food?: number;
  foodSaturation?: number;
  oxygenLevel?: number;
  absorption?: number;
  experience?: { level?: number; points?: number; progress?: number; [key: string]: unknown };
  game?: BotGameStateLike;
  time?: BotTimeLike;
  isRaining?: boolean;
  rainState?: number;
  thunderState?: number;
  isSleeping?: boolean;
  usingHeldItem?: boolean;
  targetDigBlock?: BlockLike | null;
  heldItem?: SlotItemLike | null;
  _client?: MineflayerClientLike;
  physics?: UnknownRecord;
  physicsEnabled?: boolean;
  controlState?: Record<string, boolean>;
  world?: BotWorldLike;
  deactivateItem?(): void;
  activateItem?(offHand?: boolean): void;
  updateHeldItem?(): void;
  _syncWindow?(win: WindowLike): Promise<void> | void;
  blockAt?(pos: Vec3Like, extraInfos?: boolean): BlockLike | null;
  entityAtCursor?(maxDistance?: number): EntityLike | null;
  blockAtCursor?(maxDistance?: number, matcher?: (block: BlockLike) => boolean): BlockLike | null;
  canDigBlock?(block: BlockLike): boolean;
  digTime?(block: BlockLike): number;
  dig?(block: BlockLike, forceLook?: boolean | string, digFace?: unknown, options?: UnknownRecord): Promise<unknown>;
  stopDigging?(): void;
  activateBlock?(block: BlockLike, direction?: Vec3Like, cursorPos?: Vec3Like): Promise<void>;
  activateEntity?(entity: EntityLike): Promise<void>;
  activateEntityAt?(entity: EntityLike, position: Vec3Like): Promise<void>;
  interact?(entity: EntityLike): Promise<void>;
  useOn?(targetEntity: EntityLike): Promise<void>;
  swingArm?(hand?: 'right' | 'left', showHand?: boolean): void;
  look?(yaw: number, pitch: number, force?: boolean): Promise<void>;
  lookAt?(point: Vec3Like, force?: boolean): Promise<void>;
  setQuickBarSlot?(slot: number): void;
  equip?(item: SlotItemLike | number, destination: string | null): Promise<void>;
  unequip?(destination: string | null): Promise<void>;
  toss?(itemType: number, metadata: number | null, count: number | null): Promise<void>;
  tossStack?(item: SlotItemLike): Promise<void>;
  clickWindow?(slot: number, mouseButton: number, mode: number): Promise<void>;
  closeWindow?(window: WindowLike): void;
  openContainer?(block: BlockLike, direction?: Vec3Like, cursorPos?: Vec3Like): Promise<WindowLike>;
  openChest?(block: BlockLike, direction?: Vec3Like, cursorPos?: Vec3Like): Promise<WindowLike>;
  openFurnace?(block: BlockLike): Promise<WindowLike>;
  openAnvil?(block: BlockLike): Promise<WindowLike>;
  openVillager?(entity: EntityLike): Promise<WindowLike>;
  openEnchantmentTable?(block: BlockLike): Promise<WindowLike>;
  craft?(recipe: unknown, count?: number, craftingTable?: BlockLike | null): Promise<void>;
  recipesFor?(itemType: number, metadata: number | null, minResultCount: number | null, craftingTable: BlockLike | null | boolean): unknown[];
  recipesAll?(itemType: number, metadata: number | null, craftingTable: BlockLike | null | boolean): unknown[];
  attack?(entity: EntityLike): void;
  mount?(entity: EntityLike): void;
  dismount?(): void;
  sleep?(bedBlock: BlockLike): Promise<void>;
  wake?(): Promise<void>;
  chat?(message: string): void;
  quit?(reason?: string): void;
  end?(reason?: string): void;
  setControlState?(control: string, state: boolean): void;
  clearControlStates?(): void;
  getControlState?(control: string): boolean;
  loadPlugin?(plugin: (bot: MineflayerBotLike) => void): void;
  _genericPlace?(referenceBlock: BlockLike, faceVector: Vec3Like, options?: UnknownRecord): Promise<unknown>;
  _updateState?(state: string, value: unknown): void;
  [key: string]: unknown;
}

export interface ConnectedMineflayerBotLike extends MineflayerBotLike {
  entity: EntityLike;
  entities: Record<string | number, EntityLike>;
  game: BotGameStateLike;
  health: number;
}

export type RawPacket763 = UnknownRecord;

export interface OperationContextLike {
  signal?: AbortSignal;
  epoch?: number;
  stopGeneration?: number;
  jobId?: string;
  cap?: string | null;
  target?: unknown;
  timeoutMs?: number;
  deadlineAt?: number;
  isReflex?: boolean;
  reflexHazard?: string | null;
  foregroundRetreat?: ForegroundRetreatKind | null;
  guard?: () => void;
  check?: () => void;
  trace?: (event: string, data?: UnknownRecord) => void;
  bot?: MineflayerBotLike;
  session?: unknown;
  driver?: unknown;
  [key: string]: unknown;
}

export interface ActionTxnResultLike {
  status: string;
  effects?: string;
  reason?: string;
  dispatch?: string;
  [key: string]: unknown;
}

export interface WorkPoseLike {
  feet: Vec3Like;
  eye?: Vec3Like;
  width?: number;
  height?: number;
  eyeHeight?: number;
  yaw?: number;
  pitch?: number;
  onGround?: boolean;
}

export interface WorkHitLike {
  pos?: Vec3Like;
  blockPos?: Vec3Like;
  refPos?: Vec3Like;
  face?: Vec3Like;
  faceName?: string;
  cursor?: Vec3Like;
  point?: Vec3Like;
  distance?: number;
  yaw?: number;
  pitch?: number;
  [key: string]: unknown;
}

export interface TerrainCellLike {
  loaded?: boolean;
  name?: string | null;
  block?: BlockLike | null;
  solid?: boolean;
  passable?: boolean;
  isAir?: boolean;
  isWater?: boolean;
  isLava?: boolean;
  hazard?: string | null;
  fenced?: boolean;
  uncertain?: boolean;
  stateId?: number | null;
  metadata?: number;
  shapes?: readonly (readonly number[])[];
  properties?: UnknownRecord;
}

export interface TerrainViewLike {
  data?: MinecraftDataLike;
  at(pos: Vec3Like, colHint?: unknown): TerrainCellLike;
  blockAt?(pos: Vec3Like): BlockLike | null;
  blockName?(pos: Vec3Like): string | null;
  isPassable?(pos: Vec3Like): boolean;
  isSolid?(pos: Vec3Like): boolean;
  isWriteFenced?(pos: Vec3Like): boolean;
  isNavBlocked?(pos: Vec3Like): boolean;
  cached(): TerrainViewLike;
}

export interface DamageWindowTrackerLike {
  lastHp?: number | null;
  recordSample(hp: unknown, absorption: unknown, now: number, sourceId?: unknown, cause?: unknown): number;
  snapshot(now?: number): {
    windowMs: number;
    totalLoss: number;
    lastDamageAt: number | null;
    events: Array<{
      at: number;
      amount: number;
      hpLoss: number;
      absorptionLoss: number;
      hpAfter: number;
      loss?: number;
      sourceId: number | null;
      cause: string | null;
    }>;
    [key: string]: unknown;
  };
  reset?(): void;
  [key: string]: unknown;
}

export interface DriverProfileLike {
  name: string;
  host?: string;
  port?: number | string | null;
  username?: string;
  version?: string;
  auth?: string;
  owners?: unknown[];
  friends?: unknown[];
  home?: (Vec3Like & { dimension?: string }) | null;
  baseAnchor?: (Vec3Like & { dimension?: string }) | null;
  defensiveEditAllowance?: number;
  writePolicy?: {
    requireAuthorizedZones?: boolean;
    protectedRegions?: Array<object>;
    authorizedZones?: Array<object>;
  };
}

// ── Runtime narrowing helpers ────────────────────────────────────────────────

export function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asRecord(value: unknown): UnknownRecord | null {
  return typeof value === 'object' && value !== null ? (value as UnknownRecord) : null;
}

export function asNumber(value: unknown): number | null {
  return typeof value === 'number' && !Number.isNaN(value) ? value : null;
}

export function asFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

export function asBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

export function asArray<T = unknown>(value: unknown): T[] | null {
  return Array.isArray(value) ? (value as T[]) : null;
}

export function isVec3Like(value: unknown): value is Vec3Like {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.x === 'number' && typeof v.y === 'number' && typeof v.z === 'number';
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'object' && err !== null && typeof (err as UnknownRecord).message === 'string') {
    return (err as UnknownRecord).message as string;
  }
  return String(err);
}

export function errorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && typeof (err as UnknownRecord).code === 'string') {
    return (err as UnknownRecord).code as string;
  }
  return undefined;
}
