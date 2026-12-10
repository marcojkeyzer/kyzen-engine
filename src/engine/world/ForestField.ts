import { MathUtils, Vector2, Vector3, type IUniform } from 'three';
import { BIOMES, biomeSettingKey } from '../settings/Biomes';
import type { Settings } from '../settings/Settings';

export const TREE_SITE_SPACING = 8;
const SITE_OCCUPANCY_GAIN = 1.45;

export function treeSiteProbability(density: number): number {
  return Math.min(1, density * SITE_OCCUPANCY_GAIN);
}

export function forestUniforms() {
  return {
    uForestEnabled: { value: false },
    uForestProfiles: { value: BIOMES.map(() => new Vector3()) }, // density, minimum up-facing cosine, treeline
    uForestHorizon: { value: new Vector2(1042, 1262) },
    uForestHorizonDensity: { value: 1 },
  };
}

export function updateForestUniforms(settings: Settings, u: Record<string, IUniform>): void {
  u.uForestEnabled.value = settings.get('forestEnabled') > 0;
  u.uForestHorizonDensity.value = settings.get('forestHorizonDensity', 100) / 100;
  for (let biome = 0; biome < BIOMES.length; biome++) {
    const get = (key: string, fallback: number) => settings.get(biomeSettingKey(biome, key), fallback);
    const angle = get('forestMaxSlope', 37);
    u.uForestProfiles.value[biome].set(get('forestDensity', 0.88), Math.cos(MathUtils.degToRad(angle)), get('forestTreeline', 650));
  }
}

export function treeRandom(x: number, z: number, seed: number): number {
  let h = Math.imul(x, 0x9e3779b1) ^ Math.imul(z, 0x85ebca77) ^ Math.imul(seed, 0xc2b2ae3d);
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
  return ((h ^ (h >>> 16)) >>> 8) / 16777216;
}

export function groveNoise(x: number, z: number, seed: number, span: number): number {
  x /= span; z /= span;
  const col = Math.floor(x), row = Math.floor(z);
  const u = x - col, v = z - row;
  const s = u*u*(3-2*u), t = v*v*(3-2*v);
  return MathUtils.lerp(
    MathUtils.lerp(treeRandom(col, row, seed), treeRandom(col + 1, row, seed), s),
    MathUtils.lerp(treeRandom(col, row + 1, seed), treeRandom(col + 1, row + 1, seed), s), t,
  );
}

/** Same world-anchored grove field as layout. Horizon shading keeps the large
 * wooded/clearing pattern without replacing physical hills with canopy meshes. */
export const FOREST_FIELD_GLSL = /* glsl */ `
  uniform bool uForestEnabled;
  uniform vec3 uForestProfiles[${BIOMES.length}];
  uniform vec2 uForestHorizon;
  uniform float uForestHorizonDensity;

  float groveHash(ivec2 p, uint seed){
    uvec2 k = uvec2(p);
    uint h = k.x * 0x9e3779b1u ^ k.y * 0x85ebca77u ^ seed * 0xc2b2ae3du;
    h = (h ^ (h >> 16u)) * 0x7feb352du;
    h = (h ^ (h >> 15u)) * 0x846ca68bu;
    return float((h ^ (h >> 16u)) >> 8u) / 16777216.0;
  }

  float groveNoise(vec2 xz, uint seed, float span){
    vec2 q = xz / span, f = fract(q);
    ivec2 p = ivec2(floor(q));
    vec2 w = f*f*(3.0-2.0*f);
    return mix(mix(groveHash(p, seed), groveHash(p + ivec2(1, 0), seed), w.x),
      mix(groveHash(p + ivec2(0, 1), seed), groveHash(p + 1, seed), w.x), w.y);
  }

  float groveThreshold(float density){ return 0.68 - 0.45 * density; }
  float treeSiteProbability(float density){ return min(1.0, density * ${SITE_OCCUPANCY_GAIN}); }

  float distantForest(vec2 xz, vec2 ray, int biome, float altitude, float up, uint seed){
    float d = max(abs(ray.x), abs(ray.y));
    if (!uForestEnabled || uForestHorizonDensity <= 0.0 || d <= uForestHorizon.x) return 0.0;
    vec3 profile = uForestProfiles[biome];
    if (profile.x <= 0.0 || altitude >= profile.z || up < profile.y) return 0.0;
    float clump = 0.66 * groveNoise(xz, seed + 200u, 510.0) + 0.34 * groveNoise(xz, seed + 241u, 97.0);
    float groveCoverage = smoothstep(groveThreshold(profile.x), groveThreshold(profile.x) + 0.12, clump);
    // Coverage integrates the full population of near-sized planting cells,
    // not the few silhouettes drawn per coarse horizon tile. At 100% the
    // expected trees per cell match the biome's nearby planting rate.
    float treesPerSite = treeSiteProbability(profile.x) * groveCoverage * uForestHorizonDensity;
    // Approximate the union of overlapping crowns, rather than adding their
    // areas (a typical crown occupies about 1.8 planting cells in plan view).
    float canopyCoverage = 1.0 - exp(-1.8 * treesPerSite);
    return canopyCoverage * smoothstep(uForestHorizon.x, uForestHorizon.y, d)
      * (1.0 - smoothstep(profile.z - 120.0, profile.z, altitude));
  }
`;
