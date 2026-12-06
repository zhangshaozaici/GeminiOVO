/**
 * MC 1.20.1 (protocol 763) protocol constants, NBT codec decoders, BigInt
 * `multi_block_change` unpacking, workstation slot layouts, dimension traits,
 * and Mineflayer/prismarine-physics structural probe anchors.
 *
 * Leaf protocol module: only imports `./types.js` so it never introduces cycles.
 */

import {
  asRecord,
  isRecord,
  type MinecraftDataLike,
  type Vec3Like,
  type WindowLike,
} from './types.js';

export const PROTOCOL_1201_MC_VERSION = '1.20.1';
export const PROTOCOL_1201_NUMBER = 763;

/**
 * Protocol 763 `entity_status` event IDs.
 */
export const ENTITY_STATUS_1201 = Object.freeze({
  HURT: 2,
  DEATH: 3,
  SHIELD_BLOCK: 29,
  SHIELD_DISABLE: 30,
  TOTEM_OF_UNDYING: 35,
});

/**
 * Protocol 763 mob status effect IDs (fallback when registry lookup is absent).
 */
export const EFFECT_IDS_1201 = Object.freeze({
  SPEED: 1,
  SLOWNESS: 2,
  HASTE: 3,
  MINING_FATIGUE: 4,
  STRENGTH: 5,
  JUMP_BOOST: 8,
  REGENERATION: 10,
  RESISTANCE: 11,
  FIRE_RESISTANCE: 12,
  WATER_BREATHING: 13,
  INVISIBILITY: 14,
  BLINDNESS: 15,
  NIGHT_VISION: 16,
  HUNGER: 17,
  WEAKNESS: 18,
  POISON: 19,
  WITHER: 20,
  ABSORPTION: 22,
  LEVITATION: 25,
  SLOW_FALLING: 28,
  CONDUIT_POWER: 29,
  DOLPHINS_GRACE: 30,
  DARKNESS: 33,
});

/**
 * Protocol 763 `entity_action` packet action IDs.
 */
export const ENTITY_ACTION_1201 = Object.freeze({
  START_SNEAKING: 0,
  STOP_SNEAKING: 1,
  LEAVE_BED: 2,
  START_SPRINTING: 3,
  STOP_SPRINTING: 4,
  START_JUMP_WITH_HORSE: 5,
  STOP_JUMP_WITH_HORSE: 6,
  OPEN_VEHICLE_INVENTORY: 7,
  START_ELYTRA_FLYING: 8,
});

/**
 * Protocol 763 container and workstation slot layouts (including MC 1.20+ 40-slot smithing table).
 */
export const WORKSTATION_SLOTS_1201 = Object.freeze({
  player: Object.freeze({
    craftingResult: 0,
    craftingStart: 1,
    craftingEnd: 4,
    armor: Object.freeze({ head: 5, torso: 6, legs: 7, feet: 8 }),
    mainStart: 9,
    mainEnd: 35,
    hotbarStart: 36,
    hotbarEnd: 44,
    offHand: 45,
    totalSlots: 46,
  }),
  smithing: Object.freeze({
    template: 0,
    base: 1,
    addition: 2,
    result: 3,
    inventoryStart: 4,
    inventoryEnd: 40,
    hotbarStart: 31,
    totalSlots: 40,
    legacyTotalSlots: 39,
    legacyInventoryStart: 3,
  }),
  crafting_table: Object.freeze({
    result: 0,
    gridStart: 1,
    gridEnd: 9,
    inventoryStart: 10,
    inventoryEnd: 46,
    totalSlots: 46,
  }),
  furnace: Object.freeze({
    input: 0,
    fuel: 1,
    output: 2,
    inventoryStart: 3,
    inventoryEnd: 39,
    totalSlots: 39,
  }),
  anvil: Object.freeze({
    first: 0,
    second: 1,
    result: 2,
    inventoryStart: 3,
    inventoryEnd: 39,
    totalSlots: 39,
  }),
  grindstone: Object.freeze({
    top: 0,
    bottom: 1,
    result: 2,
    inventoryStart: 3,
    inventoryEnd: 39,
    totalSlots: 39,
  }),
  stonecutter: Object.freeze({
    input: 0,
    result: 1,
    inventoryStart: 2,
    inventoryEnd: 38,
    totalSlots: 38,
  }),
  enchanting_table: Object.freeze({
    item: 0,
    lapis: 1,
    inventoryStart: 2,
    inventoryEnd: 38,
    totalSlots: 38,
  }),
  brewing_stand: Object.freeze({
    bottles: Object.freeze([0, 1, 2] as const),
    ingredient: 3,
    fuel: 4,
    inventoryStart: 5,
    inventoryEnd: 41,
    totalSlots: 41,
  }),
  loom: Object.freeze({
    banner: 0,
    dye: 1,
    pattern: 2,
    result: 3,
    inventoryStart: 4,
    inventoryEnd: 40,
    totalSlots: 40,
  }),
  cartography_table: Object.freeze({
    map: 0,
    material: 1,
    result: 2,
    inventoryStart: 3,
    inventoryEnd: 39,
    totalSlots: 39,
  }),
});

export interface ProtocolDimensionTypeInfo {
  ultrawarm: boolean;
  bedWorks: boolean;
  respawnAnchorWorks: boolean;
  minY?: number;
  height?: number;
}

export interface ProtocolDimensionTraits {
  minY: number;
  height: number;
  ultrawarm: boolean;
  bedWorks: boolean;
  respawnAnchorWorks: boolean;
}

/**
 * Vanilla MC 1.20.1 world height bounds and dimension rules.
 */
export const DIMENSION_DEFAULTS_1201: Readonly<Record<string, Readonly<ProtocolDimensionTraits>>> = Object.freeze({
  overworld: Object.freeze({
    minY: -64,
    height: 384,
    ultrawarm: false,
    bedWorks: true,
    respawnAnchorWorks: false,
  }),
  the_nether: Object.freeze({
    minY: 0,
    height: 256,
    ultrawarm: true,
    bedWorks: false,
    respawnAnchorWorks: true,
  }),
  the_end: Object.freeze({
    minY: 0,
    height: 256,
    ultrawarm: false,
    bedWorks: false,
    respawnAnchorWorks: false,
  }),
});

/**
 * Upstream Mineflayer / prismarine-physics structural source anchors probed by
 * `src/body/navigation/dismount-physics.ts` (kept inside `src/body/protocol/`
 * so all Mineflayer internal client references remain confined to the protocol layer).
 */
export const MINEFLAYER_PHYSICS_ANCHORS_1201 = Object.freeze({
  shouldUsePhysicsDecl: '  let shouldUsePhysics = false',
  mountListener: "  bot.on('mount', () => { shouldUsePhysics = false })",
  deathListener: "bot.on('death', () => {",
  respawnListener: "bot.on('respawn', () => {",
  loginListener: "bot.on('login', () => {",
  startConfigurationListener: "bot._client.on('start_configuration', () => {",
  mountedResetStartConfiguration: "  bot._client.on('start_configuration', () => { mountedState = false })",
  prismarineIsOnLadder: 'function isOnLadder',
  prismarineScaffoldingDecl: '  const scaffoldingId = blocksByName.scaffolding ? blocksByName.scaffolding.id : -1 // 1.14+',
  prismarineScaffoldingCheck: '    if (scaffoldingId !== -1 && block.type === scaffoldingId) { return true }',
  extraClimbableBlocks: Object.freeze([
    'twisting_vines',
    'twisting_vines_plant',
    'weeping_vines',
    'weeping_vines_plant',
    'cave_vines',
    'cave_vines_plant',
  ] as const),
});

export interface UnpackedMultiBlockRecord {
  lx: number;
  ly: number;
  lz: number;
  pos: { x: number; y: number; z: number };
  stateId: number;
}

export interface MultiBlockChangeEntry {
  lx?: number;
  ly?: number;
  lz?: number;
  pos: { x: number; y: number; z: number };
  stateId: number | null;
}

function readNestedProp(obj: unknown, key: string): unknown {
  if (!obj || typeof obj !== 'object') return undefined;
  return (obj as Record<string, unknown>)[key];
}

function readRegistryCodecEntries(codec: unknown, registryKey: string): unknown[] {
  const list = readNestedProp(
    readNestedProp(
      readNestedProp(
        readNestedProp(
          readNestedProp(readNestedProp(codec, 'value'), registryKey),
          'value',
        ),
        'value',
      ),
      'value',
    ),
    'value',
  );
  return Array.isArray(list) ? list : [];
}

/**
 * Decodes MC 1.20.1 5-level `dimensionCodec` `minecraft:damage_type` registry NBT
 * into `Map<numericId, damageTypeNameWithoutNamespace>`.
 */
export function decodeDamageTypes1201(codec: unknown): Map<number, string> {
  const out = new Map<number, string>();
  for (const entry of readRegistryCodecEntries(codec, 'minecraft:damage_type')) {
    const id = readNestedProp(readNestedProp(entry, 'id'), 'value');
    const rawName = readNestedProp(readNestedProp(entry, 'name'), 'value');
    if (typeof id === 'number' && typeof rawName === 'string') {
      out.set(id, rawName.replace(/^minecraft:/, ''));
    }
  }
  return out;
}

/**
 * Decodes MC 1.20.1 5-level `dimensionCodec` `minecraft:dimension_type` registry NBT
 * into `Map<dimensionTypeName, ProtocolDimensionTypeInfo>`.
 * Preserves server-sent `ultrawarm`, `bed_works`, `respawn_anchor_works`, and
 * optional `min_y` / `height` fields when present in the NBT payload.
 */
export function decodeDimensionTypes1201(codec: unknown): Map<string, ProtocolDimensionTypeInfo> {
  const types = new Map<string, ProtocolDimensionTypeInfo>();
  for (const entry of readRegistryCodecEntries(codec, 'minecraft:dimension_type')) {
    if (!isRecord(entry) || !isRecord(entry.name) || typeof entry.name.value !== 'string') continue;
    const dimName = entry.name.value.replace(/^minecraft:/, '');
    const elem = isRecord(entry.element) && isRecord(entry.element.value) ? entry.element.value : {};
    const ultraField = isRecord(elem.ultrawarm) ? elem.ultrawarm : null;
    if (ultraField?.type !== 'byte' || (ultraField.value !== 0 && ultraField.value !== 1)) continue;
    const ultrawarm = ultraField.value === 1;
    const bedField = isRecord(elem.bed_works) ? elem.bed_works : null;
    const bedWorks = bedField?.type === 'byte' && (bedField.value === 0 || bedField.value === 1)
      ? bedField.value === 1
      : (!ultrawarm && dimName !== 'the_end' && dimName !== 'the_nether');
    const anchorField = isRecord(elem.respawn_anchor_works) ? elem.respawn_anchor_works : null;
    const respawnAnchorWorks = anchorField?.type === 'byte' && (anchorField.value === 0 || anchorField.value === 1)
      ? anchorField.value === 1
      : (dimName === 'the_nether' || ultrawarm);
    const minYField = isRecord(elem.min_y) ? elem.min_y : null;
    const heightField = isRecord(elem.height) ? elem.height : null;
    const info: ProtocolDimensionTypeInfo = { ultrawarm, bedWorks, respawnAnchorWorks };
    if (typeof minYField?.value === 'number' && Number.isInteger(minYField.value)) {
      info.minY = minYField.value;
    }
    if (typeof heightField?.value === 'number' && Number.isInteger(heightField.value) && heightField.value > 0) {
      info.height = heightField.value;
    }
    types.set(dimName, info);
  }
  return types;
}

/**
 * Resolves MC 1.20.1 world height (`minY`, `height`) and dimension rules
 * (`ultrawarm`, `bedWorks`, `respawnAnchorWorks`) combining server codec metadata,
 * `bot.game` bounds, and vanilla 1.20.1 defaults.
 */
export function resolveDimensionTraits1201(
  dimension: string | null | undefined,
  codecTypes?: ReadonlyMap<string | number, ProtocolDimensionTypeInfo> | null,
  game?: { minY?: number; height?: number } | null,
): ProtocolDimensionTraits {
  const clean = typeof dimension === 'string' && dimension.trim().length > 0
    ? dimension.trim().replace(/^minecraft:/, '')
    : 'overworld';
  const fallback = Object.hasOwn(DIMENSION_DEFAULTS_1201, clean)
    ? DIMENSION_DEFAULTS_1201[clean]
    : DIMENSION_DEFAULTS_1201.overworld;
  const fromCodec = codecTypes?.get(clean) ?? null;
  const minY = typeof game?.minY === 'number' && Number.isInteger(game.minY)
    ? game.minY
    : (fromCodec?.minY ?? fallback.minY);
  const height = typeof game?.height === 'number' && Number.isInteger(game.height) && game.height > 0
    ? game.height
    : (fromCodec?.height ?? fallback.height);
  return {
    minY,
    height,
    ultrawarm: fromCodec?.ultrawarm ?? fallback.ultrawarm,
    bedWorks: fromCodec?.bedWorks ?? fallback.bedWorks,
    respawnAnchorWorks: fromCodec?.respawnAnchorWorks ?? fallback.respawnAnchorWorks,
  };
}

/**
 * Unpacks MC 1.20.1 BigInt-packed `multi_block_change` records for a chunk section.
 * Wire layout per entry: `(stateId << 12) | (lx << 8) | (lz << 4) | ly`.
 */
export function unpackMultiBlockRecords1201(
  chunkCoords: Vec3Like | null | undefined,
  records: unknown,
): UnpackedMultiBlockRecord[] {
  const parsed: UnpackedMultiBlockRecord[] = [];
  if (!chunkCoords || !Array.isArray(records)) return parsed;
  if (!Number.isFinite(chunkCoords.x) || !Number.isFinite(chunkCoords.y) || !Number.isFinite(chunkCoords.z)) {
    return parsed;
  }
  for (const record of records) {
    if (typeof record !== 'bigint' && typeof record !== 'number' && typeof record !== 'string') continue;
    let r: bigint;
    try {
      r = BigInt(record);
    } catch {
      continue;
    }
    const lx = Number((r >> 8n) & 15n);
    const lz = Number((r >> 4n) & 15n);
    const ly = Number(r & 15n);
    parsed.push({
      lx,
      ly,
      lz,
      pos: {
        x: chunkCoords.x * 16 + lx,
        y: chunkCoords.y * 16 + ly,
        z: chunkCoords.z * 16 + lz,
      },
      stateId: Number(r >> 12n),
    });
  }
  return parsed;
}

/**
 * Unpacks a full `multi_block_change` packet (supporting both MC 1.20.1 BigInt/number
 * packed records and legacy `{ horizontalPos, y, blockId/stateId }` test fixtures).
 */
export function unpackMultiBlockChange1201(packet: unknown): MultiBlockChangeEntry[] {
  const pkt = asRecord(packet);
  const c = asRecord(pkt?.chunkCoordinates);
  const records = pkt?.records;
  if (!c || typeof c.x !== 'number' || typeof c.y !== 'number' || typeof c.z !== 'number' || !Array.isArray(records)) {
    return [];
  }
  const out: MultiBlockChangeEntry[] = [];
  for (const record of records) {
    if (typeof record === 'bigint' || typeof record === 'number') {
      const r = BigInt(record);
      const lx = Number((r >> 8n) & 15n);
      const lz = Number((r >> 4n) & 15n);
      const ly = Number(r & 15n);
      out.push({
        lx,
        ly,
        lz,
        pos: { x: c.x * 16 + lx, y: c.y * 16 + ly, z: c.z * 16 + lz },
        stateId: Number(r >> 12n),
      });
    } else {
      const rec = asRecord(record);
      if (rec && typeof rec.horizontalPos === 'number' && typeof rec.y === 'number') {
        const lx = (rec.horizontalPos >> 4) & 0x0f;
        const lz = rec.horizontalPos & 0x0f;
        const ly = rec.y;
        const stateId = typeof rec.blockId === 'number'
          ? rec.blockId
          : (typeof rec.stateId === 'number' ? rec.stateId : null);
        out.push({
          lx,
          ly,
          lz,
          pos: { x: c.x * 16 + lx, y: ly, z: c.z * 16 + lz },
          stateId,
        });
      }
    }
  }
  return out;
}

/**
 * In-place MC 1.20.1 (protocol 763) smithing table fix: prismarine-windows still constructs
 * the pre-1.20 39-slot (3+36) window, whereas 1.20.1 servers send 40 slots (4+36: template,
 * base, addition, result). Mutating the window instance before `window_items` / `bindWindow`
 * restores exact 40-slot alignment without importing prismarine-windows.
 */
export function patchSmithingWindow1201(window: WindowLike | null | undefined): boolean {
  if (!window || typeof window !== 'object') return false;
  const rawType = String(window.type ?? '').replace(/^minecraft:/, '');
  if (rawType !== 'smithing' && rawType !== 'smithing_table') return false;
  if (!Array.isArray(window.slots)) return false;
  const layout = WORKSTATION_SLOTS_1201.smithing;
  if (window.slots.length === layout.legacyTotalSlots && window.inventoryStart === layout.legacyInventoryStart) {
    window.slots.push(null);
    window.inventoryStart = layout.inventoryStart;
    window.inventoryEnd = layout.inventoryEnd;
    window.hotbarStart = layout.hotbarStart;
    window.craftingResultSlot = layout.result;
    return true;
  }
  return false;
}

/**
 * Resolves a numeric MC 1.20.1 mob effect ID by name using the bot registry when
 * available, falling back to `EFFECT_IDS_1201`.
 */
export function resolveEffectId1201(
  registry: MinecraftDataLike | null | undefined,
  effectName: string,
): number | null {
  const clean = effectName.trim().toLowerCase().replace(/^minecraft:/, '');
  if (!clean) return null;
  const regMap = asRecord(registry?.effectsByName);
  const regEntry = asRecord(regMap?.[clean]);
  if (typeof regEntry?.id === 'number' && Number.isInteger(regEntry.id)) {
    return regEntry.id;
  }
  const upperKey = clean.toUpperCase();
  if (Object.hasOwn(EFFECT_IDS_1201, upperKey)) {
    return EFFECT_IDS_1201[upperKey as keyof typeof EFFECT_IDS_1201];
  }
  return null;
}
