import type { IUniform } from 'three';
import { BIOMES, BIOME_CLIMATE_COUNT } from '../settings/Biomes';
import type { Settings } from '../settings/Settings';

export function biomeUniforms() {
  return {
    uBiomeScale: { value: 0 }, uBiomeSeed: { value: 0 }, uFallbackBiome: { value: 0 },
    uBiomeClimateMasks: { value: new Int32Array(BIOME_CLIMATE_COUNT) },
  };
}

export function updateBiomeUniforms(settings: Settings, uniforms: Record<string, IUniform>): void {
  uniforms.uBiomeScale.value = biomeScale(settings);
  uniforms.uBiomeSeed.value = settings.get('terrainSeed');
  uniforms.uFallbackBiome.value = settings.fallbackBiome;
  const masks = uniforms.uBiomeClimateMasks.value;
  masks.fill(0);
  settings.biomes.forEach(({ active, climate }, i) => { if (active) masks[climate] |= 1 << i; });
}

export function biomeScale(settings: Settings): number {
  return settings.get('biomesEnabled', 1) > 0 ? settings.get('biomeScale', 340) : 0;
}

/** Shared by the terrain capture and airborne particles. Integer IDs are stable
 * in world XZ. Cardinal neighbor rules need no mutable generation order. */
export const BIOME_GLSL = /* glsl */ `
  uniform float uBiomeScale, uBiomeSeed;
  uniform ivec4 uBiomeClimateMasks;
  uniform int uFallbackBiome;
  float biomeHash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123); }
  float biomeNoise(vec2 p){
    vec2 i = floor(p), f = fract(p);
    vec2 t = f*f*(3.0 - 2.0*f);
    return mix(mix(biomeHash(i), biomeHash(i + vec2(1,0)), t.x),
               mix(biomeHash(i + vec2(0,1)), biomeHash(i + vec2(1,1)), t.x), t.y);
  }
  int regionalBiome(vec2 cell){
    float moisture = biomeHash(cell + vec2(7.3, 16.1));
    float upland = biomeNoise(cell * 0.61 + vec2(-8.3, 3.2));
    if (upland > 0.64) return 3;
    if (moisture > 0.67 && upland < 0.57) return 2;
    if (moisture < 0.32) return 1;
    return 0;
  }
  bool needsMeadowBuffer(int a, int b){
    // Wetlands cannot directly border a dry or cool upland region.
    return (a == 2 && (b == 1 || b == 3)) || (b == 2 && (a == 1 || a == 3));
  }
  int chooseBiome(int climate, vec2 cell){
    int mask = uBiomeClimateMasks[climate];
    if (mask == (1 << climate)) return climate; // unmodified roster fast path
    if (mask == 0) return uFallbackBiome;
    int count = 0;
    for (int i = 0; i < ${BIOMES.length}; i++) {
      if ((mask & (1 << i)) != 0) count++;
    }
    int n = int(biomeHash(cell + vec2(39.7, -24.6)) * float(count));
    for (int i = 0; i < ${BIOMES.length}; i++) {
      if ((mask & (1 << i)) == 0) continue;
      if (n == 0) return i;
      n--;
    }
    return uFallbackBiome;
  }
  struct BiomeZone {
    int primary;
    int secondary;
    float overlap;
  };

  BiomeZone overlapBiomes(int a, int b, float weightB){
    if (a == b || weightB <= 0.0) return BiomeZone(a, a, 0.0);
    if (weightB > 0.5) return BiomeZone(b, a, 1.0 - weightB);
    return BiomeZone(a, b, weightB);
  }

  BiomeZone regionalZone(vec2 q){
    // Two scales of domain warp keep the biome cells from showing through
    // as straight boundaries, without changing the underlying climate seed.
    q += 0.74 * (vec2(biomeNoise(q * 1.7 + vec2(2.8, 7.1)), biomeNoise(q * 1.6 + vec2(-6.3, 1.1))) - 0.5);
    q += 0.22 * (vec2(biomeNoise(q * 4.8 + vec2(19.4, 2.2)), biomeNoise(q * 4.1 + vec2(-2.3, 12.7))) - 0.5);
    vec2 cell = floor(q), f = fract(q);
    int climate = regionalBiome(cell);
    int base = chooseBiome(climate, cell);
    vec2 edge = 0.5 - abs(f - 0.5);
    vec2 dir = sign(f - 0.5);
    float feather = clamp(24.0 / uBiomeScale, 0.001, 0.12);
    float nearest = min(edge.x, edge.y);
    if (nearest > 0.26) return BiomeZone(base, base, 0.0);
    vec2 neighborX = cell + vec2(dir.x, 0.0), neighborY = cell + vec2(0.0, dir.y);
    if (climate != 0) {
      // Incompatible climates overlap the intervening meadow, not each other.
      float width = 0.11 + 0.09 * biomeNoise(q * 6.0 + vec2(6.2, 5.8));
      float end = width + 0.5 * feather;
      float distanceToContact = 1.0;
      vec2 contact = cell;
      if (edge.x < end && needsMeadowBuffer(climate, regionalBiome(neighborX))) {
        distanceToContact = edge.x;
        contact = neighborX;
      }
      if (edge.y < end && edge.y < distanceToContact && needsMeadowBuffer(climate, regionalBiome(neighborY))) {
        distanceToContact = edge.y;
        contact = neighborY;
      }
      float corner = max(edge.x, edge.y);
      if (corner < end && corner < distanceToContact && needsMeadowBuffer(climate, regionalBiome(cell + dir))) {
        distanceToContact = corner;
        contact = cell + dir;
      }
      if (distanceToContact < end) {
        float weight = 1.0 - smoothstep(width - 0.5 * feather, end, distanceToContact);
        return overlapBiomes(base, chooseBiome(0, min(cell, contact)), weight);
      }
    }
    if (nearest >= feather) return BiomeZone(base, base, 0.0);
    vec2 neighbor = edge.x < edge.y ? neighborX : neighborY;
    int other = chooseBiome(regionalBiome(neighbor), neighbor);
    return overlapBiomes(base, other, 0.5 * (1.0 - smoothstep(0.0, feather, nearest)));
  }

  BiomeZone worldBiomeZone(vec2 xz){
    if (uBiomeScale <= 0.0) return BiomeZone(uFallbackBiome, uFallbackBiome, 0.0);
    vec2 q = xz / uBiomeScale + vec2(13.71, -19.17) * uBiomeSeed;
    // The starting meadow's irregular edge also has a narrow transition.
    float outer = 72.0 + 21.0 * biomeNoise(q * 9.0 + vec2(3.1, 4.7));
    float distanceFromStart = length(xz);
    if (distanceFromStart <= outer - 8.0) return BiomeZone(uFallbackBiome, uFallbackBiome, 0.0);
    BiomeZone zone = regionalZone(q);
    if (distanceFromStart < outer + 8.0) {
      return overlapBiomes(zone.primary, uFallbackBiome, 1.0 - smoothstep(outer - 8.0, outer + 8.0, distanceFromStart));
    }
    return zone;
  }

  int overlappingBiome(BiomeZone zone, vec2 xz){
    if (zone.overlap <= 0.0) return zone.primary;
    // World-anchored patches interleave both profiles. Compare against the
    // same ordered pair on either side, so the patches cross the old border.
    int first = min(zone.primary, zone.secondary);
    float share = zone.primary == first ? 1.0 - zone.overlap : zone.overlap;
    vec2 p = xz * 0.19 + vec2(7.13, -11.4) * uBiomeSeed;
    float patchNoise = smoothstep(0.21, 0.79, 0.72 * biomeNoise(p) + 0.28 * biomeNoise(p * 2.4 + 1.7));
    return patchNoise < share ? first : max(zone.primary, zone.secondary);
  }

  int worldBiome(vec2 xz){ return overlappingBiome(worldBiomeZone(xz), xz); }
`;