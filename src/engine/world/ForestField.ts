import { MathUtils, Vector2, Vector3, Vector4, type IUniform } from 'three';
import { BIOMES, biomeSettingKey } from '../settings/Biomes';
import type { Settings } from '../settings/Settings';
import { LEAF_STYLES, TREE_SLOTS } from '../settings/TreeTypes';

const PROFILE_COUNT = BIOMES.length * TREE_SLOTS;

export const TREE_SITE_SPACING = 8;
// Shared by the card handoff and the raised grove snapshot pass.
export const GROVE_PATCH_SPAN = 64;
export const GROVE_VARIANTS = 2;
export const GROVE_CARD_START = 2830;
export const GROVE_CARD_END = 10000;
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
    uCanopyPixelFactor: { value: 0.0016 },
    uCanopyRasterFactor: { value: 0.0016 },
    uTreeRules: { value: Array.from({ length: PROFILE_COUNT }, () => new Vector4()) },
    uTreeSize: { value: Array.from({ length: PROFILE_COUNT }, () => new Vector4(1, 1, 0, 1)) },
    uTreeCrown: { value: Array.from({ length: PROFILE_COUNT }, () => new Vector2()) },
    uTreeCanopy: { value: Array.from({ length: PROFILE_COUNT }, () => new Vector4()) }, // baked linear albedo and height
    uForestFloor: { value: BIOMES.map(() => -100) },
    uForestCastShadows: { value: true },
    uCanopyScale: { value: BIOMES.map(() => 1) },
    uGroveHandoff: { value: new Vector2(GROVE_CARD_START, GROVE_CARD_END) },
    uGroveLayer: { value: BIOMES.map(() => -1) },
    uGroveStats: { value: Array.from({ length: BIOMES.length * GROVE_VARIANTS }, () => new Vector4()) },
  };
}

export function updateForestUniforms(settings: Settings, u: Record<string, IUniform>): void {
  u.uForestEnabled.value = settings.get('forestEnabled') > 0;
  u.uForestCastShadows.value = settings.get('sunShadowTrees', 1) > 0;
  for (let biome = 0; biome < BIOMES.length; biome++) {
    const get = (key: string, fallback: number) => settings.get(biomeSettingKey(biome, key), fallback);
    const angle = get('forestMaxSlope', 37);
    u.uForestProfiles.value[biome].set(get('forestDensity', 0.88), Math.cos(MathUtils.degToRad(angle)), get('forestTreeline', 650));
    let canopyHeight = 0, canopyWeight = 0;
    for (let slot = 0; slot < TREE_SLOTS; slot++) {
      const i = biome * TREE_SLOTS + slot;
      const read = (field: Parameters<Settings['treeValue']>[2]) => settings.treeValue(biome, slot, field);
      const weight = read('Enabled') ? read('') : 0;
      u.uTreeRules.value[i].set(weight, read('MinHeight'), read('MaxHeight'), read('FavorElevation'));
      const size = u.uTreeSize.value[i];
      size.x = read('HeightScale');
      size.y = read('CrownScale');
      size.w = Number(LEAF_STYLES[read('Leaves')] !== 'Bare');
      canopyHeight += size.x * size.w * weight;
      canopyWeight += size.w * weight;
    }
    u.uForestFloor.value[biome] = get('forestFloor', -100);
    u.uCanopyScale.value[biome] = canopyWeight > 0 ? canopyHeight / canopyWeight : 1;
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
  uniform vec4 uTreeRules[${PROFILE_COUNT}]; // weight, min/max elevation, favor above
  uniform vec4 uTreeSize[${PROFILE_COUNT}]; // height, width, asset index, foliage present
  uniform vec2 uTreeCrown[${PROFILE_COUNT}]; // normalized top-card area and maximum crown radius, indexed by asset
  uniform vec4 uTreeCanopy[${PROFILE_COUNT}]; // average top-card albedo, normalized tree height
  uniform float uForestFloor[${BIOMES.length}];
  uniform bool uForestCastShadows;
  const int TREE_SLOTS = ${TREE_SLOTS};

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

  float treeWeights(int biome, float altitude, out float weights[TREE_SLOTS]){
    float floorY = uForestFloor[biome];
    float sum = 0.0;
    for (int i = 0; i < TREE_SLOTS; i++) {
      vec4 rule = uTreeRules[biome * TREE_SLOTS + i];
      float favor = rule.w > 0.0 ? 1.0 + 4.0 * smoothstep(rule.w, rule.w + 150.0, altitude) : 1.0;
      bool allowed = (floorY <= -100.0 || altitude >= floorY) &&
        (rule.y <= -100.0 || altitude >= rule.y) && altitude <= rule.z;
      weights[i] = allowed ? rule.x * favor : 0.0;
      sum += weights[i];
    }
    return sum;
  }

  int treeSpecies(float weights[TREE_SLOTS], float target){
    int last = 0;
    for (int i = 0; i < TREE_SLOTS; i++) {
      if (weights[i] <= 0.0) continue;
      if (target < weights[i]) return i;
      target -= weights[i];
      last = i;
    }
    return last;
  }

  vec2 groveField(vec2 center, uint seed){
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
    return vec2(clump, broad);
  }

  float treeCrownArea(vec4 size){ return uTreeCrown[int(size.z)].x * size.y * size.y * size.w; }

  vec2 crownFootprint(int biome, float weights[TREE_SLOTS], float total){
    float area = 0.0, radius = 0.0;
    for (int i = 0; i < TREE_SLOTS; i++) {
      vec4 size = uTreeSize[biome * TREE_SLOTS + i];
      if (weights[i] <= 0.0 || size.w <= 0.0) continue;
      vec2 crown = uTreeCrown[int(size.z)];
      area += weights[i] * treeCrownArea(size);
      radius = max(radius, crown.y * size.y);
    }
    return vec2(area / total, radius);
  }

  // Mirrors Forest.layout. The actual atlas footprint replaces a fixed disk.
  bool treeAtCell(ivec2 c, uint seed, float threshold, float probability, vec2 sampleXZ, float crownRadius, float footprint,
                  out vec2 root, out float width, out float height, out float variation){
    if (groveHash(c, seed + 107u) > probability) return false;
    float rand = groveHash(c, seed + 2701u);
    root = (vec2(c) + vec2(rand, groveHash(c, seed + 3115u))) * ${TREE_SITE_SPACING}.0;
    variation = groveHash(c, seed + 889u);
    // Reject distant sites before evaluating the warped grove field or
    // terrain at their roots. Broad/clump maxima bound the random size.
    float baseHeight = ${TREE_MIN_HEIGHT}.0 + rand * ${TREE_HEIGHT_RANDOM}.0;
    float widthScale = ${TREE_WIDTH_BASE} + ${TREE_WIDTH_RANDOM} * variation;
    float maxRadius = crownRadius * (baseHeight + ${TREE_HEIGHT_GROVE}.0) * (widthScale + ${TREE_WIDTH_GROVE} * 1.035) + footprint;
    vec2 d = sampleXZ - root;
    if (dot(d, d) > maxRadius * maxRadius) return false;
    vec2 field = groveField((vec2(c) + 0.5) * ${TREE_SITE_SPACING}.0, seed);
    if (groveHash(c, seed + 4001u) > groveEdge(threshold, field.x)) return false;
    height = baseHeight + field.y * ${TREE_HEIGHT_GROVE}.0;
    width = height * (widthScale + ${TREE_WIDTH_GROVE} * field.x);
    return true;
  }

  float canopyOccupancy(float probability, float groveCoverage, float slopeChance, float area, float clump){
    float height = ${TREE_MIN_HEIGHT + TREE_HEIGHT_RANDOM / 2 + TREE_HEIGHT_GROVE / 2};
    float width = height * (${TREE_WIDTH_BASE + TREE_WIDTH_RANDOM / 2} + ${TREE_WIDTH_GROVE} * clump);
    return 1.0 - exp(-probability * groveCoverage * slopeChance * area * width * width / ${TREE_SITE_SPACING * TREE_SITE_SPACING}.0);
  }
`;

// This part runs only in the raised-canopy pass, which can sample the
// overhead cards and query planting eligibility at candidate roots.
export const CANOPY_FIELD_GLSL = (cardWidth: number, views: number, layers: number) => /* glsl */ `
  float filteredCanopyNoise(vec2 xz, uint seed, float span, float footprint){
    float weight = 1.0 - smoothstep(0.25, 0.9, footprint / span);
    return weight > 0.0 ? mix(0.5, groveNoise(xz, seed, span), weight) : 0.5;
  }

  float canopyCrown(vec2 xz, uint seed, float threshold, float probability, int biome,
                    float weights[TREE_SLOTS], float total, float footprint, vec2 crown, float expected, float groveBlend,
                    out float dome, out float variation, out vec2 radial, out vec2 crownUv, out float detail, out int species,
                    out vec3 average){
    ivec2 cell = ivec2(floor(xz / ${TREE_SITE_SPACING}.0));
    float best = 16.0, bestRadius = 1.0, bestVariation = 0.5;
    vec2 bestDelta = vec2(0.0);
    crownUv = vec2(0.5);
    bool found = false;
    int base = biome * TREE_SLOTS;
    float fine = 0.0;
    float resolved = (1.0 - groveBlend) * (1.0 - smoothstep(0.32, 0.92, footprint / ${TREE_SITE_SPACING}.0)) *
      (1.0 - smoothstep(16.0, 24.0, crown.y * 29.0));
    detail = resolved;
    // Weight the colors by visible crown area, not just planting frequency:
    // a wide tree occupies more of the pixel than a narrow one next to it.
    average = vec3(0.0);
    for (int i = 0; i < TREE_SLOTS; i++) {
      if (weights[i] <= 0.0) continue;
      vec4 size = uTreeSize[base + i];
      average += uTreeCanopy[int(size.z)].rgb * (weights[i] * treeCrownArea(size));
    }
    average /= max(crown.x * total, 0.00001);
    int bestSpecies = -1;
    if (resolved > 0.0) {
      int reach = crown.y * 29.0 > ${TREE_SITE_SPACING}.0 ? 2 : 1;
      float lod = clamp(log2(max(1.0, footprint * 6.0)), 0.0, 3.5);
      // Once a crown already covers the area, further root/terrain tests
      // contribute less than a few percent and are not worth sampling.
      for (int j = -reach; j <= reach && fine < 0.97; j++){
        for (int i = -reach; i <= reach && fine < 0.97; i++){
          vec2 root; float width, height, variationAt;
          ivec2 site = cell + ivec2(i, j);
          if (!treeAtCell(site, seed, threshold, probability, xz, crown.y, footprint, root, width, height, variationAt)) continue;
          vec2 delta = xz - root;
          float bound = width * crown.y + footprint * 0.5;
          if (dot(delta, delta) > bound * bound) continue;
          vec3 surface = plantingSurface(root);
          vec3 profile = uForestProfiles[biome];
          if (surface.y >= profile.z || groveHash(ivec2(floor(root)), uint(biome + 9101)) > treeSlopeChance(profile.y, surface.x)) continue;
          if (worldBiome(root) != biome) continue;
          int material = terrainMaterial(root + uSeedOffset, surface.x, surface.y, surface.z, uBiomeGrass[biome].x, biome);
          if (material == MATERIAL_ROCK || material == MATERIAL_SNOW) continue;
          float rootWeights[TREE_SLOTS];
          float rootTotal = treeWeights(biome, surface.y, rootWeights);
          if (rootTotal <= 0.0) continue;
          int kind = base + treeSpecies(rootWeights, rootTotal * groveHash(site, seed + 6101u));
          vec4 size = uTreeSize[kind];
          if (size.w == 0.0) continue;
          width *= size.y;
          float radius = uTreeCrown[int(size.z)].y * width;
          float edge = length(delta) / max(radius, 0.001);
          if (edge > 1.0 + footprint / max(width, 1.0)) continue;
          float yaw = height * 38.0;
          vec2 d = mat2(cos(yaw), -sin(yaw), sin(yaw), cos(yaw)) * delta;
          vec2 uv = 0.5 + d * vec2(1.0, -1.0) / (${cardWidth} * width);
          if (any(lessThan(uv, vec2(0))) || any(greaterThan(uv, vec2(1)))) continue;
          float alpha = textureLod(uTreeAtlas, vec3(uv, float(int(size.z) * ${layers} + ${views})), lod).a;
          if (alpha <= 0.01) continue;
          fine = 1.0 - (1.0 - fine) * (1.0 - alpha);
          found = true;
          if (edge < best){ best = edge; bestDelta = delta; bestRadius = radius; bestVariation = variationAt; bestSpecies = kind; crownUv = uv; }
        }
      }
    }
    // Keep individual real crowns visible much farther than the old clump
    // layer. Once they are sub-pixel, analytic union coverage keeps density
    // smooth instead of fading the canopy to a flat colour.
    species = found ? int(uTreeSize[bestSpecies].z) : -1;
    dome = found ? mix(0.5, sqrt(max(0.0, 1.0 - min(best, 1.0) * min(best, 1.0))), resolved) : 0.5;
    // Low-frequency variation stays available after individual crowns resolve
    // so the shell keeps a foliage texture all the way to the horizon.
    float canopyNoise = 0.5 * filteredCanopyNoise(xz, seed + 613u, 23.0, footprint)
      + 0.5 * filteredCanopyNoise(xz, seed + 727u, 151.0, footprint);
    variation = found ? mix(bestVariation, canopyNoise, 1.0 - resolved) : canopyNoise;
    radial = found ? mix(bestDelta / max(bestRadius, 0.001), vec2(0.0), 1.0 - resolved) : vec2(0.0);
    return mix(expected, fine, resolved);
  }

  float distantCanopy(vec2 xz, float distanceToCanopy, int biome, float altitude, float up, uint seed, float footprint,
                      float groveBlend, out float coverage, out float expected, out float dome, out float variation,
                      out vec2 radial, out vec2 crownUv,
                      out float mottle, out float detail, out int species, out vec3 average){
    species = -1;
    average = vec3(0.0);
    coverage = 0.0; expected = 0.0; dome = 0.0; variation = 0.5; radial = vec2(0.0); crownUv = vec2(0.5); mottle = 0.5; detail = 1.0;
    if (!uForestEnabled || distanceToCanopy <= uForestHorizon.x) return 0.0;
    vec3 profile = uForestProfiles[biome];
    if (profile.x <= 0.0 || altitude >= profile.z) return 0.0;
    float weights[TREE_SLOTS];
    float total = treeWeights(biome, altitude, weights);
    if (total <= 0.0) return 0.0;
    vec2 crown = crownFootprint(biome, weights, total);
    if (crown.x <= 0.0) return 0.0;
    float slopeCoverage = treeSlopeChance(profile.y, up);
    if (slopeCoverage <= 0.0) return 0.0;
    float threshold = groveThreshold(profile.x);
    float clump = groveField(xz, seed).x;
    float probability = treeSiteProbability(profile.x);
    expected = canopyOccupancy(probability, groveEdge(threshold, clump), slopeCoverage, crown.x, clump);
    coverage = canopyCrown(xz, seed, threshold, probability, biome, weights, total, footprint, crown,
      expected, groveBlend, dome, variation, radial, crownUv, detail, species, average);
    mottle = 0.35 * filteredCanopyNoise(xz, seed + 613u, 8.0, footprint)
      + 0.25 * filteredCanopyNoise(xz, seed + 727u, 23.0, footprint)
      + 0.20 * filteredCanopyNoise(xz, seed + 811u, 71.0, footprint)
      + 0.20 * filteredCanopyNoise(xz, seed + 863u, 312.0, footprint);
    return coverage;
  }
`;
