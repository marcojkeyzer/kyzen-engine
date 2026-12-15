export const BIOME_TABS = ['Grass', 'Fescue', 'Tall Grass', 'Wildflowers', 'Mushrooms', 'Bushes', 'Trees', 'Litter', 'Snow', 'Stone', 'Dirt', 'Fog', 'Wind', 'Particles'] as const;

interface BiomeDefinition {
  id: string;
  label: string;
  description: string;
  settings: Readonly<Record<string, number>>;
}

// Stable slots preserve existing preset keys and the IDs captured by the GPU.
const BUILTIN_BIOMES: readonly BiomeDefinition[] = [
  { id: 'meadow', label: 'Meadow', description: 'Mixed grassland and the transition between contrasting biomes.', settings: {} },
  { id: 'steppe', label: 'Dry Steppe', description: 'Dry regions favor low fescue and sparse flowers.', settings: {
    forestDensity: 0.24, forestMaxSlope: 30, forestTreeline: 530,
    treeBroadleaf: 55, treePine: 8, treeBirch: 37, treeBirchEnabled: 1,
    grassTint: 0x82824a, grassAmount: 0.49, grassHeight: 0.2, grassDensity: 38, fescueAmount: 0.72, fescueHeight: 0.41,
    bushAmount: 0.08, mushroomAmount: 0.06, mushroomHeight: 0.20, litterAmount: 0.62, litterRocks: 0.85, litterSticks: 0.20,
    tallGrassAmount: 0.13, tallGrassHeight: 0.86, wildflowerAmount: 0.12, wildflowerHeight: 0.38,
    snowLine: 370, snowCoverage: 0.45, rockSlope: 36, dirtExposure: 0.21, windSpeed: 5.5, windDirection: 105,
    particleDensity: 1.5, particleColor: 0xeeb786, particleSize: 1.15, particleDrift: 1.3,
  } },
  { id: 'wetland', label: 'Wetland', description: 'Level lowlands support tall seed grasses and dense flowers.', settings: {
    forestDensity: 0.95, forestMaxSlope: 31, forestTreeline: 625,
    treeBroadleaf: 92, treePine: 4,
    grassTint: 0x698d55, grassAmount: 0.95, grassHeight: 0.45, fescueAmount: 0.22, tallGrassAmount: 0.85,
    bushAmount: 0.48, bushLeafRelief: 0.78, mushroomAmount: 0.55, mushroomHeight: 0.34, litterAmount: 0.58, litterRocks: 0.20, litterSticks: 0.55,
    tallGrassHeight: 1.68, tallGrassStiffness: 0.55, wildflowerAmount: 0.59, wildflowerHeight: 0.89,
    snowLine: 285, dirtExposure: 0.03, windSpeed: 2.5, windDirection: 75,
    particleDensity: 1.8, particleColor: 0xafe8c3, particleSize: 0.8, particleDrift: 0.65,
  } },
  { id: 'highland', label: 'Highland', description: 'Uplands and cooler regions have short, stiff plants.', settings: {
    forestDensity: 0.48, forestMaxSlope: 41, forestTreeline: 590,
    treeBroadleaf: 30, treePine: 70, treePineElevation: 350,
    grassTint: 0x6e845c, grassAmount: 0.63, grassHeight: 0.2, grassStiffness: 1.65, fescueAmount: 0.67, fescueHeight: 0.38,
    bushAmount: 0.18, mushroomAmount: 0.18, mushroomHeight: 0.24, litterAmount: 0.66, litterRocks: 0.72, litterSticks: 0.24,
    fescueStiffness: 2.05, tallGrassAmount: 0.09, tallGrassHeight: 0.79, wildflowerAmount: 0.42, wildflowerHeight: 0.4,
    snowLine: 185, snowSpread: 50, snowHeight: 0.32, rockSlope: 29, windSpeed: 7, windDirection: 310,
    particleDensity: 0.8, particleColor: 0xc9e4ff, particleSize: 1.2, particleDrift: 1.45,
  } },
];

export const BIOME_CLIMATE_COUNT = BUILTIN_BIOMES.length;
export const BIOMES: readonly BiomeDefinition[] = [
  ...BUILTIN_BIOMES,
  ...Array.from({ length: 4 }, (_, i) => ({ id: `custom-${i + 1}`, label: `Custom biome ${i + 1}`, description: '', settings: {} })),
];

export interface BiomeSlot {
  readonly label: string;
  readonly climate: number;
  readonly active: boolean;
}

export const defaultBiomeRoster = (): BiomeSlot[] => BIOMES.map(({ label }, i) => ({
  label, climate: i < BIOME_CLIMATE_COUNT ? i : 0, active: i < BIOME_CLIMATE_COUNT,
}));

export const cleanBiomeLabel = (label: string): string => label.trim().replace(/\s+/g, ' ').slice(0, 32);

export function parseBiomeRoster(raw: unknown): BiomeSlot[] | null {
  if (!Array.isArray(raw) || raw.length !== BIOMES.length) return null;
  const slots: BiomeSlot[] = [];
  for (const value of raw) {
    if (!value || typeof value !== 'object' || typeof value.label !== 'string' || typeof value.active !== 'boolean' ||
        !Number.isInteger(value.climate) || value.climate < 0 || value.climate >= BIOME_CLIMATE_COUNT) return null;
    const label = cleanBiomeLabel(value.label);
    if (!label) return null;
    slots.push({ label, active: value.active, climate: value.climate });
  }
  return slots.some(({ active }) => active) ? slots : null;
}

export const biomeSettingKey = (biome: number, key: string): string => biome === 0 ? key : `${BIOMES[biome].id}.${key}`;