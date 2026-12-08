// Deterministic Minecraft Java 1.20.1 vanilla survival constants (zero I/O, zero external deps).

export const ORE_Y_BANDS = Object.freeze({
  coal: Object.freeze({
    ore: 'coal',
    bestY: 96,
    minY: 0,
    maxY: 256,
    recommendMinY: 48,
    recommendMaxY: 136,
    dimension: 'overworld',
    aliases: Object.freeze(['coal', 'coal_ore', 'deepslate_coal_ore']),
  }),
  copper: Object.freeze({
    ore: 'copper',
    bestY: 48,
    minY: -16,
    maxY: 112,
    recommendMinY: 16,
    recommendMaxY: 80,
    dimension: 'overworld',
    aliases: Object.freeze(['copper', 'raw_copper', 'copper_ore', 'deepslate_copper_ore']),
  }),
  iron: Object.freeze({
    ore: 'iron',
    bestY: 16,
    minY: -64,
    maxY: 256,
    recommendMinY: -8,
    recommendMaxY: 48,
    dimension: 'overworld',
    aliases: Object.freeze(['iron', 'raw_iron', 'iron_ore', 'deepslate_iron_ore']),
  }),
  lapis: Object.freeze({
    ore: 'lapis',
    bestY: 0,
    minY: -64,
    maxY: 64,
    recommendMinY: -32,
    recommendMaxY: 32,
    dimension: 'overworld',
    aliases: Object.freeze(['lapis', 'lapis_lazuli', 'lapis_ore', 'deepslate_lapis_ore']),
  }),
  gold: Object.freeze({
    ore: 'gold',
    bestY: -16,
    minY: -64,
    maxY: 32,
    recommendMinY: -48,
    recommendMaxY: 16,
    dimension: 'overworld',
    aliases: Object.freeze(['gold', 'raw_gold', 'gold_ore', 'deepslate_gold_ore']),
  }),
  redstone: Object.freeze({
    ore: 'redstone',
    bestY: -59,
    minY: -64,
    maxY: 15,
    recommendMinY: -60,
    recommendMaxY: -32,
    dimension: 'overworld',
    aliases: Object.freeze(['redstone', 'redstone_ore', 'deepslate_redstone_ore']),
  }),
  diamond: Object.freeze({
    ore: 'diamond',
    bestY: -59,
    minY: -64,
    maxY: 16,
    recommendMinY: -60,
    recommendMaxY: -40,
    dimension: 'overworld',
    aliases: Object.freeze(['diamond', 'diamond_ore', 'deepslate_diamond_ore']),
  }),
  ancient_debris: Object.freeze({
    ore: 'ancient_debris',
    bestY: 15,
    minY: 8,
    maxY: 119,
    recommendMinY: 10,
    recommendMaxY: 22,
    dimension: 'the_nether',
    aliases: Object.freeze(['ancient_debris', 'netherite_scrap']),
  }),
});

export const COMBAT_THRESHOLDS = Object.freeze({
  CRITICAL_HP: 6,
  LOW_HP: 8,
  RECOVERED_HP: 16,
  ESCAPE_PROGRESS_DIST: 2.5,
  ESCAPE_STALL_MS: 4500,
});

export const SURVIVAL_RULES_1201 = Object.freeze({
  ORE_Y_BANDS,
  COMBAT_THRESHOLDS,
  REGEN_MIN_FOOD: 18,
  SPRINT_MIN_FOOD: 7,
  SHIELD_DISABLE_MOBS: Object.freeze(['vindicator', 'piglin_brute']),
  NETHER_PEACE_ARMOR_PREFIX: 'golden_',
  TORCH_SPACING: 10,
});

export type OreYBand = (typeof ORE_Y_BANDS)[keyof typeof ORE_Y_BANDS];

const ORE_ALIAS_MAP = new Map<string, OreYBand>();
for (const band of Object.values(ORE_Y_BANDS)) {
  ORE_ALIAS_MAP.set(band.ore, band);
  for (const alias of band.aliases) {
    ORE_ALIAS_MAP.set(alias, band);
  }
}

export function resolveOreYBand(target: unknown): OreYBand | null {
  if (!target) return null;
  const list = Array.isArray(target) ? target : [target];
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const clean = raw.trim().toLowerCase().replace(/^minecraft:/, '');
    const hit = ORE_ALIAS_MAP.get(clean);
    if (hit) return hit;
  }
  return null;
}

export function isOreYDeviated(target: unknown, y: unknown, dimension = 'overworld') {
  if (typeof y !== 'number' || !Number.isFinite(y)) return null;
  const band = resolveOreYBand(target);
  if (!band) return null;
  const cleanDim = typeof dimension === 'string' ? dimension.replace(/^minecraft:/, '') : 'overworld';
  if (band.dimension && cleanDim && band.dimension !== cleanDim) {
    return {
      deviated: true,
      wrongDimension: true,
      ore: band.ore,
      band,
      currentY: Math.floor(y),
      delta: Math.abs(Math.floor(y) - band.bestY),
    };
  }
  const curY = Math.floor(y);
  const deviated = curY < band.recommendMinY || curY > band.recommendMaxY;
  return {
    deviated,
    wrongDimension: false,
    ore: band.ore,
    band,
    currentY: curY,
    delta: Math.abs(curY - band.bestY),
  };
}

export function buildRuntimeSurvivalPolicy() {
  const oreBestY: Record<string, number> = {};
  for (const [k, b] of Object.entries(ORE_Y_BANDS)) {
    oreBestY[k] = b.bestY;
  }
  return {
    regenMinFood: SURVIVAL_RULES_1201.REGEN_MIN_FOOD,
    sprintMinFood: SURVIVAL_RULES_1201.SPRINT_MIN_FOOD,
    shieldDisableMobs: [...SURVIVAL_RULES_1201.SHIELD_DISABLE_MOBS],
    netherPeaceArmorPrefix: SURVIVAL_RULES_1201.NETHER_PEACE_ARMOR_PREFIX,
    torchSpacing: SURVIVAL_RULES_1201.TORCH_SPACING,
    oreBestY,
  };
}
