import { MathUtils, Vector2, Vector3, type IUniform } from 'three';
import { BIOMES, biomeSettingKey } from '../settings/Biomes';
import type { Settings } from '../settings/Settings';

export const TREE_SITE_SPACING = 8;
// The last tier of side impostors fades away into the elevated canopy.
export const GROVE_IMPOSTOR_FAR = 7800;
export const GROVE_IMPOSTOR_FADE = 1600;
// Keep single-tree card lighting and the unresolved canopy in the same
// exposure range. This is a material calibration, not a density control.
export const DISTANT_FOLIAGE_EXPOSURE = 0.82;
// Shared with the canopy shader so CPU and GPU plant the same crown sizes.
export const TREE_MIN_HEIGHT = 12;
export const TREE_HEIGHT_RANDOM = 13;
export const TREE_HEIGHT_GROVE = 4;
export const TREE_WIDTH_BASE = 0.65;
export const TREE_WIDTH_GROVE = 0.24;
export const TREE_WIDTH_RANDOM = 0.25;
const SITE_OCCUPANCY_GAIN = 1.45;

export function treeSiteProbability(density: number): number {
  return Math.min(1, density * SITE_OCCUPANCY_GAIN);
}

export function forestUniforms() {
  return {
    uForestEnabled: { value: false },
    uForestProfiles: { value: BIOMES.map(() => new Vector3()) }, // density, minimum up-facing cosine, treeline
    uForestHorizon: { value: new Vector2(1042, 1262) },
  };
}

export function updateForestUniforms(settings: Settings, u: Record<string, IUniform>): void {
  u.uForestEnabled.value = settings.get('forestEnabled') > 0;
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

/** Same world-anchored grove field as layout. Distant terrain is shaded with a
 * dense procedural canopy instead of a flat wooded tint or isolated blobs. */
export const FOREST_FIELD_GLSL = /* glsl */ `
  uniform bool uForestEnabled;
  uniform vec3 uForestProfiles[${BIOMES.length}];
  uniform vec2 uForestHorizon;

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
  float groveEdge(float threshold, float clump){ return smoothstep(threshold - 0.06, threshold + 0.06, clump); }
  float treeSlopeChance(float limit, float up){ return smoothstep(limit - 0.30, limit + 0.10, up); }

  // Mirrors Forest.layout: the raised shell must use the same roots, grove
  // test and crown width as the spawned trees. Keep these formulas in sync when
  // tree variants change so distant forest reflects what actually grows there.
  bool treeAtCell(ivec2 c, uint seed, float threshold, float probability,
                  out vec2 root, out float radius, out float variation){
    vec2 center = (vec2(c) + 0.5) * ${TREE_SITE_SPACING}.0;
    // Warp the grove field before thresholding. Without this, a low-frequency
    // contour produced a smooth arc of evenly spaced trunks along every
    // clearing edge; the warp breaks the edge into fingers and inlets.
    vec2 warp = 24.0 * (vec2(groveNoise(center, seed + 997u, 23.0),
      groveNoise(center, seed + 1031u, 23.0)) - 0.5);
    vec2 wc = center + warp;
    float broad = groveNoise(wc, seed + 200u, 510.0);
    float local = groveNoise(wc, seed + 241u, 97.0);
    float clump = 0.66 * broad + 0.34 * local
      + 0.07 * (groveNoise(center, seed + 1223u, 7.0) - 0.5);
    // Soften the grove edge instead of cutting it on a contour: a hard
    // threshold produced a neat row of trunks along every clearing. A stable
    // per-cell roll thins the fringe so the boundary dissolves tree by tree.
    float edge = groveEdge(threshold, clump);
    if (groveHash(c, seed + 4001u) > edge) return false;
    if (groveHash(c, seed + 107u) > probability) return false;
    float rand = groveHash(c, seed + 2701u);
    // Jitter across the whole cell instead of snapping to an integer metre.
    // Integer jitter was not uniform (the outer offsets were less likely),
    // leaving a fixed empty border on every cell edge.
    root = vec2(float(c.x) * ${TREE_SITE_SPACING}.0 + ${TREE_SITE_SPACING}.0 * rand,
      float(c.y) * ${TREE_SITE_SPACING}.0 + ${TREE_SITE_SPACING}.0 * groveHash(c, seed + 3115u));
    float height = ${TREE_MIN_HEIGHT}.0 + rand * ${TREE_HEIGHT_RANDOM}.0 + broad * ${TREE_HEIGHT_GROVE}.0;
    variation = groveHash(c, seed + 889u);
    radius = 0.5 * height * (${TREE_WIDTH_BASE} + ${TREE_WIDTH_GROVE} * clump + ${TREE_WIDTH_RANDOM} * variation);
    return true;
  }

  float canopyCrown(vec2 xz, uint seed, float threshold, float probability, float groveCoverage,
                    float footprint, out float coverage, out float dome,
                    out float variation, out vec2 radial, out float detail){
    ivec2 cell = ivec2(floor(xz / ${TREE_SITE_SPACING}.0));
    float best = 16.0, bestRadius = 1.0, bestVariation = 0.5;
    vec2 bestDelta = vec2(0.0);
    bool found = false;
    float wobble = 0.84 + 0.30 * groveNoise(xz, seed + 419u, 9.0);
    for (int j = -1; j <= 1; j++){
      for (int i = -1; i <= 1; i++){
        vec2 root; float radius, variationAt;
        if (!treeAtCell(cell + ivec2(i, j), seed, threshold, probability, root, radius, variationAt)) continue;
        found = true;
        vec2 delta = xz - root;
        float edge = length(delta) / max(radius * wobble, 0.001);
        if (edge < best){ best = edge; bestDelta = delta; bestRadius = radius; bestVariation = variationAt; }
      }
    }
    // Keep individual real crowns visible much farther than the old clump
    // layer. Once they are sub-pixel, analytic union coverage keeps density
    // smooth instead of fading the canopy to a flat colour.
    float resolved = 1.0 - smoothstep(0.55, 1.60, footprint / ${TREE_SITE_SPACING}.0);
    detail = resolved;
    float fine = found ? 1.0 - smoothstep(0.70, 1.02, best) : 0.0;
    float avgHeight = ${TREE_MIN_HEIGHT}.0 + 0.5 * ${TREE_HEIGHT_RANDOM}.0 + 0.5 * ${TREE_HEIGHT_GROVE}.0;
    float avgWidth = avgHeight * (${TREE_WIDTH_BASE} + 0.5 * ${TREE_WIDTH_GROVE} + 0.5 * ${TREE_WIDTH_RANDOM});
    float expected = 1.0 - exp(-probability * groveCoverage * (3.14159265 * avgWidth * avgWidth * 0.25) / ${TREE_SITE_SPACING * TREE_SITE_SPACING}.0);
    coverage = mix(expected, fine, resolved);
    dome = found ? mix(0.5, sqrt(max(0.0, 1.0 - min(best, 1.0) * min(best, 1.0))), resolved) : 0.5;
    // Low-frequency variation stays available after individual crowns resolve
    // so the shell keeps a foliage texture all the way to the horizon.
    float canopyNoise = 0.5 * groveNoise(xz, seed + 613u, 23.0) + 0.5 * groveNoise(xz, seed + 727u, 71.0);
    variation = found ? mix(bestVariation, canopyNoise, 1.0 - resolved) : canopyNoise;
    radial = found ? mix(bestDelta / max(bestRadius, 0.001), vec2(0.0), 1.0 - resolved) : vec2(0.0);
    return coverage;
  }

  float distantCanopy(vec2 xz, float distanceToCanopy, int biome, float altitude, float up, uint seed, float footprint,
                      out float coverage, out float dome, out float variation, out vec2 radial, out float mottle, out float detail){
    coverage = 0.0; dome = 0.0; variation = 0.5; radial = vec2(0.0); mottle = 0.5; detail = 1.0;
    if (!uForestEnabled || distanceToCanopy <= uForestHorizon.x) return 0.0;
    vec3 profile = uForestProfiles[biome];
    if (profile.x <= 0.0 || altitude >= profile.z) return 0.0;
    float slopeCoverage = treeSlopeChance(profile.y, up);
    if (slopeCoverage <= 0.0) return 0.0;
    float threshold = groveThreshold(profile.x);
    vec2 warp = 24.0 * (vec2(groveNoise(xz, seed + 997u, 23.0),
      groveNoise(xz, seed + 1031u, 23.0)) - 0.5);
    vec2 wc = xz + warp;
    float clump = 0.66 * groveNoise(wc, seed + 200u, 510.0)
      + 0.34 * groveNoise(wc, seed + 241u, 97.0)
      + 0.07 * (groveNoise(xz, seed + 1223u, 7.0) - 0.5);
    float groveCoverage = groveEdge(threshold, clump);
    if (groveCoverage <= 0.0) return 0.0;

    coverage = canopyCrown(xz, seed, threshold, treeSiteProbability(profile.x), groveCoverage,
      footprint, coverage, dome, variation, radial, detail) * groveCoverage;
    mottle = 0.45 * groveNoise(xz, seed + 613u, 8.0)
      + 0.35 * groveNoise(xz, seed + 727u, 23.0)
      + 0.20 * groveNoise(xz, seed + 811u, 71.0);
    return groveCoverage * slopeCoverage * (1.0 - smoothstep(profile.z - 120.0, profile.z, altitude));
  }
`;
