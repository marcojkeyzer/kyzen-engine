import * as THREE from 'three';
import { HAZE_GLSL, SKY_GLSL } from '../renderer/AtmosphereGLSL';
import { fogUniforms, updateFogUniforms } from '../renderer/FogSettings';
import { DISTANCE_LAYER_GLSL, limitReliefRange } from '../renderer/DistanceLayers';
import { sunlightUniforms, SUN_SHADOW_GLSL } from '../renderer/SunlightGLSL';
import { setSurfaceDetailPhase, SURFACE_DETAIL_GLSL } from '../renderer/SurfaceDetail';
import { SURFACE_GRAIN_GLSL } from '../renderer/three/SurfaceGrainTexture';
import { TREE_CARD_LAYERS, TREE_CARD_VIEWS, TREE_CARD_WIDTH } from '../renderer/three/TreeAssets';
import { DEFAULT_FOG_DENSITY, DEFAULT_HORIZON_HAZE, MAX_TERRAIN_RANGE, type Settings } from '../settings/Settings';
import { BIOMES, biomeSettingKey } from '../settings/Biomes';
import { BIOME_GLSL, biomeUniforms, updateBiomeUniforms } from './BiomeField';
import { MOUNTAIN_FIELD_GLSL } from './MountainField';
import { GroundProbe } from './GroundProbe';
import { updateWaterUniforms, WATER_FIELD_GLSL, waterElevationKeys, waterUniforms } from './WaterField';
import { WaterSurface } from './WaterSurface';
import { SAND_RELIEF_GLSL, sandReliefProfile } from '../renderer/ssdm/SandRelief';
import { CANOPY_FIELD_GLSL, FOREST_FIELD_GLSL, GROVE_PATCH_SPAN, GROVE_VARIANTS, TREE_HEIGHT_GROVE, TREE_HEIGHT_RANDOM, TREE_MIN_HEIGHT, forestUniforms, updateForestUniforms } from './ForestField';
import { RELIEF_APPEARANCE_GLSL, TERRAIN_RELIEF_IMPOSTOR_GLSL } from '../renderer/ssdm/ReliefAppearance';

/**
 * Procedural terrain as a WORLD-ANCHORED LOD chunk grid (D1 + D2).
 *
 * LOD bands are nested, world-aligned chunk rings. Nearby rings use finer
 * geometry; their outer edges align to the next coarser chunk grid. The
 * height field stays world-anchored when a region switches resolution.
 *
 * Each LOD band draws instances of one immutable tile, with a compact list
 * of the tiles that intersect the view frustum. Nothing is distance-culled —
 * bands extend to the horizon (~8 km) and get coarser with range.
 *
 * Texturing is fully procedural (D2). Milestone 2 adds SSDM-style foliage.
 */

export const TERRAIN_RADIUS = 8192;

const ELEVATION_UNIFORMS = ['uAmplitude', 'uFeatureScale', 'uDetailAmount', 'uSeedOffset', 'uMountainHeight',
  'uMountainScale', 'uMountainDensity', 'uRidgeSharpness', 'uTerrainWarp', 'uValleyDepth', 'uCragStrength', ...waterElevationKeys] as const;

/** Changes to lighting or UI must not invalidate cached terrain geometry. */
export function elevationKey(uniforms: Readonly<Record<string, THREE.IUniform>>): string {
  return ELEVATION_UNIFORMS.map((key) => {
    const value = uniforms[key].value;
    return typeof value === 'number' ? value : value.toArray().join(':');
  }).join(':');
}

// LOD bands. Radius is the target half-extent before outward grid alignment.
// spacing * cells = edge; power-of-two sizes nest across all bands.
const TILE_CELLS = 16;
const HORIZON_CELLS = 4;
const HORIZON_LOD = { spacing: 256, edge: 1024, radius: 16384 };
const OUTER_HORIZON_LOD = { spacing: 1024, edge: 4096, radius: 24576 };
export const MAX_HORIZON_KM = 96;
export const HORIZON_STITCH_FACTOR = HORIZON_LOD.spacing / 64;
const horizonRange = (range: number, km: number) => Math.max(km * 1000, TERRAIN_RADIUS * range + 4096);
export const terrainFogRange = (range: number, proxy: boolean, km = 10) => proxy ? horizonRange(range, km) : TERRAIN_RADIUS * range;

/** Forest and waterways need ground beyond the detailed rings. */
export const usesTerrainProxy = (settings: Settings) => settings.get('forestEnabled') > 0 || settings.get('terrainHorizonProxy') > 0 ||
  (settings.get('waterEnabled') > 0 && (settings.get('waterOcean') + settings.get('waterRivers') + settings.get('waterLakes') > 0));

export function terrainReliefRange(settings: Settings, layerEnd?: number): number {
  const range = settings.get('ssdmRange', 700);
  if (range === 0) return 0; // the full capture includes proxy material IDs in this mode
  // In budgeted mode finish the displacement fade before the first surface
  // that is shaded but doesn't participate in the displacement capture.
  const detailEnd = usesTerrainProxy(settings) ? TERRAIN_RADIUS * settings.get('terrainRange', 1) : undefined;
  return limitReliefRange(limitReliefRange(range, detailEnd), layerEnd);
}
/** World distance where the raised canopy shell begins. */
export const CANOPY_START_DISTANCE = 480;
const MAX_CANOPY_LIFT = 128;
const LODS = [
  { spacing: 1, edge: 16, radius: 96 },     // highest-poly near
  { spacing: 2, edge: 32, radius: 256 },
  { spacing: 4, edge: 64, radius: 512 },
  { spacing: 8, edge: 128, radius: 1024 },
  { spacing: 16, edge: 256, radius: 2048 },
  { spacing: 32, edge: 512, radius: 4096 },
  { spacing: 64, edge: 1024, radius: TERRAIN_RADIUS }, // coarse horizon
];

/** Shared GLSL: value noise + fBm + height field. Injected into both stages. */
const NOISE_GLSL = /* glsl */ `
  float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1,311.7)))*43758.5453123); }
  float noise(vec2 p){
    vec2 i = floor(p); vec2 f = fract(p);
    vec2 u = f*f*(3.0-2.0*f);
    return mix(
      mix(hash(i+vec2(0.0,0.0)), hash(i+vec2(1.0,0.0)), u.x),
      mix(hash(i+vec2(0.0,1.0)), hash(i+vec2(1.0,1.0)), u.x), u.y);
  }
  float fbm(vec2 p){
    float v = 0.0, a = 0.5;
    for (int i = 0; i < 5; i++){ v += a*noise(p); p *= 2.0; a *= 0.5; }
    return v;
  }
  float height(vec2 xz){
    float f = uFeatureScale;
    float h = noise(xz*(0.02/f)) * 2.0 - 1.0; // broad hills
    h += fbm(xz*(0.08/f)) * 1.5;             // mid features
    h += fbm(xz*0.5) * (0.5*uDetailAmount);  // micro detail
    return h * 0.5;
  }
`;

export const TERRAIN_FIELD_GLSL = /* glsl */ `
  uniform float uAmplitude;
  uniform float uFeatureScale;
  uniform float uDetailAmount;

  ${NOISE_GLSL}
  ${MOUNTAIN_FIELD_GLSL}
  ${WATER_FIELD_GLSL}

  float elevation(vec2 xz){
    vec4 water = vec4(1e6);
    if (uWaterLayout.x > 0.0) {
      water = waterField(xz);
      if (uWaterTypes.x > 0.0 && water.x <= 0.0) return carveWater(water, 0.0);
    }
    float y = height(xz + uSeedOffset) * uAmplitude;
    if (uMountainHeight > 0.0) {
      vec3 mountain = mountainProfile(xz);
      if (mountain.x > 0.0) y += uMountainHeight * mountain.x * mountainCrags(xz).x;
    }
    return uWaterLayout.x > 0.0 ? carveWater(water, y) : y;
  }
`;

export const TERRAIN_MATERIAL_GLSL = /* glsl */ `
  uniform vec4 uBiomeSnow[${BIOMES.length}]; // snowline, variation, max-slope cosine, coverage
  uniform vec2 uBiomeSurface[${BIOMES.length}]; // stone slope cosine, dirt exposure
  uniform bool uAlpineRock;

  const int MATERIAL_GRASS = 0, MATERIAL_SNOW = 1, MATERIAL_ROCK = 2, MATERIAL_DIRT = 3, MATERIAL_SAND = 4;

  vec3 terrainNormal(vec2 gradient){ return normalize(vec3(-gradient.x, 1.0, -gradient.y)); }

  // World-space thresholds give irregular but hard material boundaries.
  int terrainMaterialAtShore(vec2 xz, float slope, float biomeY, float alpine, float grassAmount, int biome, vec3 shore){
    if (shore.x < 150.0 && sandyBank(shore, noise(xz * 0.043))) return MATERIAL_SAND;
    vec4 snow = uBiomeSnow[biome];
    vec2 surface = uBiomeSurface[biome];
    float breakup = noise(xz * 0.12 + vec2(11.0, 73.0));
    float snowline = snow.x + snow.y * (2.0 * noise(xz * 0.018) - 1.0);
    float snowPotential = smoothstep(snowline - 14.0, snowline + 20.0, biomeY)
                        * smoothstep(snow.z - 0.08, snow.z + 0.10, slope);
    if (snow.w * snowPotential > mix(0.16, 0.85, breakup)) return MATERIAL_SNOW;
    // 90° disables slope-forced rock. Height alone only overrides the biome
    // material if the optional alpine treatment is explicitly enabled.
    bool steepRock = surface.x > 0.00001 && slope < surface.x + 0.10 * (breakup - 0.5);
    if (steepRock || (uAlpineRock && alpine > mix(0.47, 0.63, breakup))) return MATERIAL_ROCK;
    float patchNoise = mix(noise(xz * 0.8), noise(xz * 2.1), 0.35);
    float soilNoise = noise(xz * 0.30 + vec2(42.0, 19.0));
    bool exposed = surface.y >= 1.0 || soilNoise > mix(1.0, 0.0, surface.y);
    return !exposed && patchNoise > mix(1.0, -0.12, grassAmount) ? MATERIAL_GRASS : MATERIAL_DIRT;
  }

  vec3 terrainShore(vec2 p){
    return uWaterLayout.x > 0.0 ? shoreSurface(waterField(p)) : vec3(1e6, 0.0, 0.0);
  }

  int terrainMaterial(vec2 xz, float slope, float biomeY, float alpine, float grassAmount, int biome){
    return terrainMaterialAtShore(xz, slope, biomeY, alpine, grassAmount, biome, terrainShore(xz - uSeedOffset));
  }
`;

// Matches FRAGMENT_GLSL's biome gradient, without the high-frequency shading octaves.
export const PLANTING_SURFACE_GLSL = /* glsl */ `
  vec3 plantingSurface(vec2 worldXZ){
    vec2 xz = worldXZ + uSeedOffset;
    vec3 field = band(xz, 0.02 / uFeatureScale, vec2(0.0));
    field.x += -0.5 + 0.082 + 0.121 * uDetailAmount;
    field += 0.375 * band(xz, 0.08 / uFeatureScale, vec2(0.0));
    field += 0.1875 * band(xz, 0.16 / uFeatureScale, vec2(0.0));
    field *= uAmplitude;
    float alpine = 0.0;
    if (uMountainHeight > 0.0) {
      vec3 mountain = uMountainHeight * mountainProfile(worldXZ);
      if (mountain.x > 0.0) {
        field.x += mountain.x * mountainCrags(worldXZ).x;
        field.yz += mountain.yz;
        alpine = smoothstep(175.0, 350.0, mountain.x);
      }
    }
    vec4 water = uWaterLayout.x > 0.0 ? waterField(worldXZ) : vec4(1e6);
    return vec3(terrainNormal(field.yz).y, uWaterLayout.x > 0.0 ? carveWater(water, field.x) : field.x, alpine);
  }
`;

/** Fine edge vertices lie on the actual coarse edge, not on a second
 * terrain surface that can leave cracks at the join. Also used by tree roots. */
export const TERRAIN_STITCH_GLSL = /* glsl */ `
  float ringElevation(vec2 p){
    float y = elevation(p);
    #ifdef CANOPY_SHELL
      y += canopyLift(p, y);
    #endif
    return y;
  }

  float stitchedElevation(vec2 p, vec4 bounds, float spacing, int factor){
    if (factor > 1) {
      bool xEdge = p.x == bounds.x || p.x == bounds.z;
      bool zEdge = p.y == bounds.y || p.y == bounds.w;
      if (xEdge || zEdge) {
        vec2 along = zEdge ? vec2(1.0, 0.0) : vec2(0.0, 1.0);
        float offset = mod(dot(p, along) / spacing, float(factor));
        if (offset > 0.0) {
          vec2 first = p - along * (offset * spacing);
          return mix(ringElevation(first), ringElevation(first + along * (float(factor) * spacing)), offset / float(factor));
        }
      }
    }
    return ringElevation(p);
  }
`;

const VERTEX_GLSL = /* glsl */ `
  uniform vec2 uRingOrigin;
  uniform vec4 uRingGrid; // columns, rows, tile edge, vertex spacing
  in vec2 aTile; // visible tile indices relative to the ring origin
  uniform int uStitchFactor;
  varying vec3 vTile;
  #include <common>
  #include <logdepthbuf_pars_vertex>

  ${TERRAIN_FIELD_GLSL}
  #ifdef CANOPY_SHELL
    ${BIOME_GLSL}
    ${FOREST_FIELD_GLSL}
    float canopyLift(vec2 p, float altitude){
      int biome = worldBiome(p);
      vec3 profile = uForestProfiles[biome];
      float weights[TREE_SLOTS];
      treeWeights(biome, altitude, weights);
      float height = 0.0, area = 0.0;
      for (int slot = 0; slot < TREE_SLOTS; slot++) {
        if (weights[slot] <= 0.0) continue;
        vec4 size = uTreeSize[biome * TREE_SLOTS + slot];
        float weight = weights[slot] * treeCrownArea(size);
        area += weight;
        height += weight * size.x * uTreeCanopy[int(size.z)].w;
      }
      // Typical planted height, with the same near-treeline taper as the
      // meshes. Modest broad variation keeps distant ridges from looking flat.
      float climate = mix(0.55, 1.0, 1.0 - smoothstep(profile.z - 120.0, profile.z, altitude));
      float relief = mix(0.82, 1.0, noise(p * 0.017 + vec2(19.0, 41.0)));
      return min(${MAX_CANOPY_LIFT}.0, ${TREE_MIN_HEIGHT + (TREE_HEIGHT_RANDOM + TREE_HEIGHT_GROVE) / 2} *
        height / max(area, 0.00001) * climate * relief);
    }
  #endif
  ${TERRAIN_STITCH_GLSL}

  void main(){
    ivec2 tile = ivec2(aTile);
    #ifdef HORIZON_PROXY
      const int cells = ${HORIZON_CELLS};
    #else
      const int cells = ${TILE_CELLS};
    #endif
    ivec2 vertex = ivec2(gl_VertexID % (cells + 1), gl_VertexID / (cells + 1));
    float spacing = uRingGrid.w;
    vec2 localXZ = vec2(tile) * uRingGrid.z + vec2(vertex) * spacing;
    vec2 xz = uRingOrigin + localXZ;
    vec4 bounds = vec4(uRingOrigin, uRingOrigin + uRingGrid.xy * uRingGrid.z);
    float y = stitchedElevation(xz, bounds, spacing, uStitchFactor);
    vTile = vec3(localXZ.x, y, localXZ.y);
    // Three forms the camera-relative ring transform on the CPU. Keep the
    // large absolute origin out of the GPU projection and interpolation.
    gl_Position = projectionMatrix * modelViewMatrix * vec4(vTile, 1.0);
    #include <logdepthbuf_vertex>
  }
`;

const FRAGMENT_GLSL = /* glsl */ `
  uniform vec3 uBiomeGrass[${BIOMES.length}]; // coverage, grain density, bump
  uniform vec3 uBiomeGrassTint[${BIOMES.length}];

  uniform vec3 uGrassColor;
  uniform vec3 uGrassColor2;
  uniform vec3 uDryGrassColor;
  uniform vec3 uDirtColor;
  uniform vec3 uRockColor;
  uniform vec3 uLightDir;
  uniform vec2 uRingOrigin;
  uniform vec3 uTileEye;
  varying vec3 vTile;
  layout(location = 0) out vec4 outColor;
  layout(location = 1) out vec4 outMasks;
  layout(location = 2) out vec4 outBiome;
  #include <logdepthbuf_pars_fragment>

  ${TERRAIN_FIELD_GLSL}
  ${TERRAIN_MATERIAL_GLSL}
  ${BIOME_GLSL}
  ${FOREST_FIELD_GLSL}
  ${PLANTING_SURFACE_GLSL}
  uniform float uCanopyScale[${BIOMES.length}];
  ${SKY_GLSL}
  ${HAZE_GLSL}
  ${SUN_SHADOW_GLSL}
  ${SURFACE_DETAIL_GLSL}
  ${SURFACE_GRAIN_GLSL}
  ${RELIEF_APPEARANCE_GLSL}
  ${SAND_RELIEF_GLSL}
  ${TERRAIN_RELIEF_IMPOSTOR_GLSL}
  ${DISTANCE_LAYER_GLSL}

  float resolved(float cells){ return 1.0 - smoothstep(0.2, 0.75, cells); }

  float textureBand(vec2 p, float frequency, float footprint){
    float cells = frequency * footprint;
    float w = resolved(cells);
    return w > 0.0 ? mix(0.5, mipSurfaceGrain(p * frequency, cells).x, w) : 0.5;
  }

  vec2 noiseGradient(vec2 p){ return noiseField(p).yz; }

  float distantTreeShade(vec3 world, int biome){
    if (!uForestEnabled || !uForestCastShadows || !uShadowsReady || uShadowStrength <= 0.0 || sunLocalWeight(world) >= 0.999) return 1.0;
    // Project the grove up-light from the receiver. At low sun the offset
    // increases, while the real terrain shadow cascade still blocks sunlight.
    vec2 intoLight = uLightDir.xz * min(64.0, 14.0 * uCanopyScale[biome] / max(0.15, uLightDir.y));
    vec2 root = world.xz + intoLight;
    biome = worldBiome(root);
    vec3 profile = uForestProfiles[biome];
    if (profile.x <= 0.0) return 1.0;
    uint seed = uint(uBiomeSeed);
    float clump = groveField(root, seed).x;
    float edge = groveEdge(groveThreshold(profile.x), clump);
    if (edge <= 0.0) return 1.0;
    vec3 surface = plantingSurface(root);
    if (surface.y >= profile.z) return 1.0;
    int material = terrainMaterial(root + uSeedOffset, surface.x, surface.y, surface.z, uBiomeGrass[biome].x, biome);
    if (material == MATERIAL_ROCK || material == MATERIAL_SNOW) return 1.0;
    float weights[TREE_SLOTS];
    float total = treeWeights(biome, surface.y, weights);
    if (total <= 0.0) return 1.0;
    float area = crownFootprint(biome, weights, total).x;
    float occupancy = canopyOccupancy(treeSiteProbability(profile.x), edge, treeSlopeChance(profile.y, surface.x), area, clump);
    float pattern = groveNoise(root, seed + 1427u, 10.0);
    return 1.0 - 0.70 * occupancy * (0.64 + 0.36 * pattern);
  }

  void main(){
    vec2 worldXZ = uRingOrigin + vTile.xz;
    vec2 xz = worldXZ + uSeedOffset;
    vec3 ray = vTile - uTileEye;
    vec2 detailXZ = surfaceDetailXZ(ray.xz);
    vec2 sx = dFdx(vTile.xz), sy = dFdy(vTile.xz);
    vec3 bedNormal = uWaterLayout.x > 0.0 ? cross(dFdy(vTile), dFdx(vTile)) : vec3(0.0, 1.0, 0.0);
    float footprint = max(length(sx), length(sy));

    if (skipTerrainLayer(1.0 / gl_FragCoord.w)) discard;
    vec3 shore = terrainShore(worldXZ);
    if (shore.y > 0.99 && shore.x < -150.0 && cameraPosition.y > uWaterLayout.y + 0.5) {
      // Deep sea is covered by the opaque water pass: keep terrain depth,
      // but skip mountain normals, biomes, forest shadows and SSDM there.
      #include <logdepthbuf_fragment>
      outColor = linearToOutputTexel(vec4(uBeachSand * 0.24, 1.0));
      outMasks = outBiome = vec4(0.0);
      return;
    }

    // Lighting samples the continuous height field, not the rasterized face.
    // Drop unresolved octaves from its normal, but keep biome slope based on
    // the same broad world features at every mesh LOD and camera distance.
    // plantingSurface mirrors this broad gradient and height;
    // keep the two in sync so planting follows the visible material.
    float broadFreq = 0.02 / uFeatureScale;
    vec3 hills = band(xz, broadFreq, vec2(0.0));
    vec2 biomeGradient = hills.yz;
    // Use the same broad height samples as the slope and the mean of the
    // remaining octaves. No second full height-field evaluation per pixel.
    float biomeHeight = hills.x - 0.5 + 0.082 + 0.121*uDetailAmount;
    vec2 gradient = biomeGradient;
    float frequency = 0.08 / uFeatureScale, gain = 0.375;
    for (int i = 0; i < 5; i++) {
      float w = resolved(frequency * footprint);
      if (i < 2 || w > 0.0) {
        vec3 foothill = gain * band(xz, frequency, vec2(0.0));
        if (i < 2) {
          biomeGradient += foothill.yz;
          biomeHeight += foothill.x;
        }
        gradient += foothill.yz * w;
      }
      frequency *= 2.0;
      gain *= 0.5;
    }
    frequency = 0.5;
    gain = 0.125 * uDetailAmount;
    for (int i = 0; i < 5; i++) {
      float w = resolved(frequency * footprint);
      if (w <= 0.0) break;
      gradient += noiseGradient(xz * frequency) * (frequency * gain * w);
      frequency *= 2.0;
      gain *= 0.5;
    }
    biomeGradient *= uAmplitude;
    gradient *= uAmplitude;
    float alpine = 0.0;
    float elevationForBiome = biomeHeight * uAmplitude;
    if (uMountainHeight > 0.0) {
      vec3 mountain = uMountainHeight * mountainProfile(worldXZ);
      if (mountain.x > 0.0) {
        vec3 crag = mountainCrags(worldXZ);
        biomeGradient += mountain.yz;
        gradient += mountain.yz * crag.x + mountain.x * crag.yz * resolved(0.033 * footprint);
        // The biome follows the continuous landform, not a coarse triangle's
        // interpolated height. Use the same underlying field at every LOD.
        elevationForBiome += mountain.x * crag.x;
        alpine = smoothstep(175.0, 350.0, mountain.x);
      }
    }
    BiomeZone zone = worldBiomeZone(worldXZ);
    int biome = overlappingBiome(zone, worldXZ);
    vec3 grass = uBiomeGrass[biome];
    float terrainUp = terrainNormal(biomeGradient).y;
    int material = terrainMaterialAtShore(xz, terrainUp, elevationForBiome, alpine, grass.x, biome, shore);
    vec3 n = terrainNormal(gradient);
    vec3 base;
    vec4 materialMask;
    if (material == MATERIAL_SAND) {
      float grain = 0.66 * textureBand(detailXZ, 0.47, footprint) + 0.34 * textureBand(detailXZ, 4.3, footprint);
      base = wetSandColor(shore.y, 1.0 - smoothstep(-1.0, 0.37 * sandLimit(shore.y) + 0.5, shore.x), grain);
      n = normalize(bedNormal * sign(bedNormal.y) + vec3(0.0, 1e-8, 0.0));
      shadeSand(shore.y > 0.5 ? 1 : 2, detailXZ, footprint, ssdmRangeWeight(length(ray), uSsdmRange), base, n);
      materialMask = sandMask(shore.y);
    } else if (material == MATERIAL_SNOW) {
      base = vec3(0.78, 0.82, 0.86) * mix(0.87, 1.03, textureBand(detailXZ, 0.85, footprint));
      materialMask = vec4(0.0, 1.0, 0.0, 0.0);
    } else if (material == MATERIAL_ROCK) {
      float stone = 0.72 * textureBand(detailXZ + vec2(63.0, 12.0), 0.19, footprint)
                  + 0.28 * textureBand(detailXZ, 1.9, footprint);
      base = uRockColor * mix(0.69, 1.27, stone);
      materialMask = vec4(0.0, 0.0, 1.0, 0.0);
    } else if (material == MATERIAL_GRASS) {
      vec2 p = detailXZ + vec2(28.0, -37.0);
      float meadow = 0.65 * textureBand(p, 0.085, footprint) + 0.35 * textureBand(p, 0.33, footprint);
      float thatch = smoothstep(0.46, 0.79, meadow);
      base = mix(uGrassColor2, uGrassColor, smoothstep(0.17, 0.74, meadow));
      base = mix(base, uDryGrassColor, 0.46 * thatch);
      mat2 leafGrain = mat2(0.87, -0.50, 0.50, 0.87);
      vec2 scale = vec2(1.0, 0.27) * grass.y;
      // Filter in the stretched grain's own coordinates. At grazing angles
      // the unresolved bands otherwise print moire into the terrain capture.
      float grainCells = max(length((leafGrain * sx) * scale), length((leafGrain * sy) * scale));
      float grainWeight = resolved(grainCells);
      base *= mix(uBiomeGrassTint[zone.primary], uBiomeGrassTint[zone.secondary], zone.overlap);
      if (grainWeight > 0.0) {
        vec3 grain = mipSurfaceGrain((leafGrain * detailXZ) * scale, grainCells);
        base *= 1.0 + (grain.x - 0.5) * (0.46 * grainWeight);
        if (grass.z > 0.0) {
          vec2 bladeGradient = transpose(leafGrain) * (grain.yz * vec2(1.0, 0.27));
          n = normalize(n + vec3(-bladeGradient.x, 0.0, -bladeGradient.y) * (0.23 * grass.z * grainWeight));
        }
      }
      materialMask = vec4(1.0, 0.0, 0.0, 0.0);
    } else {
      float earth = 0.65 * textureBand(detailXZ, 0.27, footprint) + 0.35 * textureBand(detailXZ, 3.8, footprint);
      base = uDirtColor * mix(vec3(0.67, 0.70, 0.74), vec3(1.20, 1.15, 1.08), earth);
      materialMask = vec4(0.0, 0.0, 0.0, 1.0);
    }

    if (material != MATERIAL_SAND) {
      shadeTerrainRelief(material, biome, detailXZ, xz, sx, sy, 1.0 - ssdmRangeWeight(length(ray), uSsdmRange), base, n);
    }

    // A cool open sky, softer earth bounce and warm direct sun. Keep the
    // grass in a restrained range before converting linear RGB for display.
    float diff = max(dot(n, uLightDir), 0.0);
    vec3 ambient = mix(vec3(0.36, 0.32, 0.27), vec3(0.62, 0.68, 0.74), 0.5 + 0.5*n.y);
    vec3 world = vec3(worldXZ.x, vTile.y + 0.5, worldXZ.y);
    float shadow = sunVisibility(world, distantTreeShade(world, biome));
    vec3 color = base * (ambient * sunAmbient(shadow) * mix(0.22, 1.0, sunDaylight(uLightDir)) + 0.67 * sunDirect(uLightDir) * diff * shadow);

    color = mix(fogColorAt(biome), color, hazeVisibilityBiome(ray, cameraPosition.y, biome));

    #include <logdepthbuf_fragment>
    outColor = linearToOutputTexel(vec4(color, 1.0));
    // Second capture attachment: one-hot land materials; sand uses two spare codes.
    outMasks = materialMask;
    outBiome = vec4(float(biome) / 255.0, zone.overlap, float(zone.secondary) / 255.0, 1.0);
  }
`;

/** Far forest is a separate raised shell, not a tint on the ground. It uses
 * the same planting field and material rules as the near trees, so the distant
 * canopy sits at crown height and keeps skyline, clearings and stone exposed. */
const CANOPY_FRAGMENT_GLSL = /* glsl */ `
  uniform vec2 uRingOrigin;
  uniform vec3 uTileEye;
  uniform vec3 uLightDir;
  uniform vec3 uBiomeGrass[${BIOMES.length}];
  uniform highp sampler2DArray uTreeAtlas, uGroveAlbedo, uGroveNormals;
  uniform int uGroveLayer[${BIOMES.length}];
  uniform vec2 uGroveHandoff;
  uniform vec4 uGroveStats[${BIOMES.length * GROVE_VARIANTS}];
  uniform float uTreeCardsReady, uCanopyPixelFactor, uCanopyRasterFactor;
  varying vec3 vTile;
  out vec4 outColor;
  #include <logdepthbuf_pars_fragment>
  ${TERRAIN_FIELD_GLSL}
  ${TERRAIN_MATERIAL_GLSL}
  ${BIOME_GLSL}
  ${FOREST_FIELD_GLSL}
  ${SKY_GLSL}
  ${HAZE_GLSL}
  ${SUN_SHADOW_GLSL}
  ${PLANTING_SURFACE_GLSL}
  ${CANOPY_FIELD_GLSL(TREE_CARD_WIDTH, TREE_CARD_VIEWS, TREE_CARD_LAYERS)}
  ${SURFACE_GRAIN_GLSL}
  ${DISTANCE_LAYER_GLSL}

  float canopyBand(vec2 p, float frequency, float footprint){
    float cells = frequency * footprint;
    float w = 1.0 - smoothstep(0.2, 0.75, cells);
    return w > 0.0 ? mix(0.5, mipSurfaceGrain(p * frequency, cells).x, w) : 0.5;
  }

  void groveSample(int layer, vec2 p, mat2 turn, float lod, float expected, vec3 average,
                   out vec3 color, out vec3 normal, out float alpha){
    vec2 uv = (turn * p) * vec2(1.0, -1.0) / ${GROVE_PATCH_SPAN}.0 + 0.5;
    vec4 snapshot = textureLod(uGroveAlbedo, vec3(uv, float(layer)), lod);
    vec4 stats = uGroveStats[layer];
    // Preserve the local planting field's density, not the reference stand's
    // density. At the coarsest mip the patches converge to exactly that field.
    float mean = clamp(stats.a, 0.005, 0.995);
    float gain = min(expected / mean, (1.0 - expected) / (1.0 - mean));
    alpha = clamp(expected + (snapshot.a - mean) * gain, 0.0, 1.0);
    color = mix(average, snapshot.rgb * clamp(average / max(stats.rgb, vec3(0.025)), 0.40, 2.5),
      smoothstep(0.02, 0.25, snapshot.a));
    vec3 n = textureLod(uGroveNormals, vec3(uv, float(layer)), lod).rgb * 2.0 - 1.0;
    vec2 xz = transpose(turn) * n.xz;
    normal = normalize(vec3(xz.x, max(0.08, n.y), xz.y));
  }

  void main(){
    vec2 worldXZ = uRingOrigin + vTile.xz;
    vec3 ray = vTile - uTileEye;
    float groundFootprint = max(length(dFdx(vTile.xz)), length(dFdy(vTile.xz)));
    float depth = 1.0 / gl_FragCoord.w;
    if (skipTerrainLayer(depth)) discard;
    // Estimate footprint from the ray, not from screen derivatives of the
    // terrain LOD position. Derivatives jump at ring seams and made the shell's
    // crown/texture blend change in visible rectangular bands.
    float footprint = max(length(ray) * uCanopyPixelFactor, 0.0001);
    float rasterFootprint = max(footprint, length(ray) * uCanopyRasterFactor);
    // At flight height, horizontally nearby crowns can still be far below
    // the camera. Allow the elevated shell to fill their genuine LOD gaps.
    float canopyDistance = length(vec3(ray.x, min(0.0, ray.y) * 0.75, ray.z));

    if (!uForestEnabled || uTreeCardsReady < 0.5 || canopyDistance <= uForestHorizon.x) discard;
    vec3 surface = plantingSurface(worldXZ);
    int biome = worldBiome(worldXZ);
    int material = terrainMaterial(worldXZ + uSeedOffset, surface.x, surface.y, surface.z, uBiomeGrass[biome].x, biome);
    if (material != MATERIAL_GRASS && material != MATERIAL_DIRT) discard;

    int groveLayer = uGroveLayer[biome];
    float groveBlend = groveLayer < 0 ? 0.0 : max(smoothstep(3.4, 5.8, footprint),
      smoothstep(uGroveHandoff.x, uGroveHandoff.y, length(ray.xz)));
    float coverage, expected, dome, variation, mottle, detail;
    vec2 radial, crownUv;
    int species;
    vec3 average;
    float wooded = distantCanopy(worldXZ, canopyDistance, biome, surface.y, surface.x, uint(uBiomeSeed), footprint,
      groveBlend, coverage, expected, dome, variation, radial, crownUv, mottle, detail, species, average);
    if (wooded <= 0.0) discard;
    // Alpha blend the shell's inner edge and grove fringe. Dithering here
    // exposed the ground as a visible screen-door lattice.
    float shellFade = smoothstep(uForestHorizon.x, uForestHorizon.y, canopyDistance);
    float grain = canopyBand(worldXZ, 0.42, rasterFootprint);
    vec3 canopy = average;
    if (species >= 0) {
      float layer = float(species * ${TREE_CARD_LAYERS} + ${TREE_CARD_VIEWS});
      float crownLod = clamp(log2(max(1.0, rasterFootprint * 6.0)), 0.0, 3.5);
      vec4 crown = textureLod(uTreeAtlas, vec3(crownUv, layer), crownLod);
      canopy = mix(average, crown.rgb, detail * smoothstep(0.04, 0.35, crown.a));
    }
    // Keep the actual profile hue. Modulate brightness with filtered crown
    // and grove relief instead of tinting every species toward green.
    canopy *= (0.88 + 0.17 * dome + 0.16 * grain) * mix(0.85, 1.15, mottle) * (0.94 + 0.12 * variation);

    vec3 crownNormal = normalize(vec3(radial.x * 2.4, 0.45 + 0.55 * dome, radial.y * 2.4));
    float diff = max(dot(crownNormal, uLightDir), 0.0);
    // World-anchored canopy relief for crowns too small to resolve. A low
    // sun samples farther up-light, giving taller clumps a longer dark side.
    uint shadeSeed = uint(uBiomeSeed) + 2141u;
    vec2 sunOffset = uLightDir.xz * min(32.0, 4.5 / max(0.14, uLightDir.y));
    float here = groveNoise(worldXZ, shadeSeed, 17.0);
    float ahead = groveNoise(worldXZ + sunOffset, shadeSeed, 17.0);
    float clumpShade = smoothstep(0.02, 0.34, ahead - here) * (1.0 - smoothstep(0.25, 0.85, uLightDir.y));
    diff *= 1.0 - 0.70 * clumpShade;
    float crownLight = mix(0.34, 0.69, 0.5 + 0.5 * crownNormal.y) + 0.48 * diff;
    float aggregateLight = 0.61 + 0.28 * max(0.0, uLightDir.y);
    vec3 litCanopy = canopy * mix(aggregateLight * (1.0 - 0.20 * clumpShade), crownLight, detail);
    if (groveBlend > 0.0) {
      // At glancing angles use a broader mip without letting the ground
      // derivative erase the silhouette texture right at the horizon.
      float sampleSpan = clamp(groundFootprint, rasterFootprint, rasterFootprint * 2.5);
      float lod = clamp(log2(max(1.0, sampleSpan * 2.0)), 0.0, 7.0);
      float choice = smoothstep(0.42, 0.58, groveNoise(worldXZ, shadeSeed + 151u, 141.0));
      vec3 baked = vec3(0.0), n = vec3(0.0, 1.0, 0.0);
      float alpha = 0.0;
      if (choice < 1.0) groveSample(groveLayer, worldXZ, mat2(1.0), lod, expected, average, baked, n, alpha);
      if (choice > 0.0) {
        vec3 second, secondNormal;
        float secondAlpha;
        groveSample(groveLayer + 1, worldXZ + vec2(19.0, 11.0), mat2(0.0, 1.0, -1.0, 0.0),
          lod, expected, average, second, secondNormal, secondAlpha);
        float totalAlpha = mix(alpha, secondAlpha, choice);
        float w = choice * secondAlpha / max(totalAlpha, 0.00001);
        baked = mix(baked, second, w);
        n = normalize(mix(n, secondNormal, w));
        alpha = totalAlpha;
      }
      float normalLight = mix(0.34, 0.69, 0.5 + 0.5 * n.y) + 0.48 * max(dot(n, uLightDir), 0.0);
      float macro = mix(0.92, 1.08, mottle) * (1.0 - 0.17 * clumpShade);
      float snapshotDetail = 1.0 - smoothstep(5.0, 7.0, lod);
      litCanopy = mix(litCanopy, baked * macro * mix(aggregateLight, normalLight, snapshotDetail), groveBlend);
      coverage = mix(coverage, alpha, groveBlend);
    }
    // Coverage remains translucent; openings in the stand reveal terrain.
    float shellAlpha = shellFade * coverage * nearLayerCoverage(depth);
    if (shellAlpha <= 0.0) discard;
    float shadow = sunVisibility(vec3(worldXZ.x, vTile.y, worldXZ.y) + uLightDir * 0.8);
    vec3 color = litCanopy *
      (mix(0.19, 0.62, sunDaylight(uLightDir)) * sunAmbient(shadow) + sunDirect(uLightDir) * (0.42 * shadow));
    color = mix(fogColorAt(biome), color, hazeVisibilityBiome(ray, cameraPosition.y, biome));
    #include <logdepthbuf_fragment>
    outColor = linearToOutputTexel(vec4(color, shellAlpha));
  }
`;

// Shade distant stands on the proxy itself. A separate raised shell can
// miss steep proxy hillsides or appear detached when the two resolutions
// disagree about the ground height.
const HORIZON_FRAGMENT_GLSL = /* glsl */ `
  uniform vec2 uRingOrigin;
  uniform vec3 uTileEye, uLightDir;
  uniform vec3 uGrassColor, uGrassColor2, uRockColor, uDirtColor;
  uniform vec3 uBiomeGrass[${BIOMES.length}], uBiomeGrassTint[${BIOMES.length}];
  varying vec3 vTile;
  layout(location = 0) out vec4 outColor;
  layout(location = 1) out vec4 outMasks;
  layout(location = 2) out vec4 outBiome;
  #include <logdepthbuf_pars_fragment>
  ${TERRAIN_FIELD_GLSL}
  ${TERRAIN_MATERIAL_GLSL}
  ${BIOME_GLSL}
  ${SKY_GLSL}
  ${HAZE_GLSL}
  ${SUN_SHADOW_GLSL}
  ${SURFACE_DETAIL_GLSL}
  ${SURFACE_GRAIN_GLSL}
  ${RELIEF_APPEARANCE_GLSL}
  ${SAND_RELIEF_GLSL}
  ${TERRAIN_RELIEF_IMPOSTOR_GLSL}
  ${DISTANCE_LAYER_GLSL}
  ${FOREST_FIELD_GLSL}
  #ifndef OUTER_HORIZON
    uniform highp sampler2DArray uGroveAlbedo, uGroveNormals;
    uniform int uGroveLayer[${BIOMES.length}];
    uniform vec4 uGroveStats[${BIOMES.length * GROVE_VARIANTS}];
    uniform vec4 uForestDetailBounds;

    vec4 proxyGrove(int layer, vec2 p, vec2 dx, vec2 dy, mat2 turn, vec3 average, float cover){
      // Read groups of crowns at long distances, not single points. A
      // wider repeat also survives the reduced-resolution distance layers.
      mat2 uvTransform = mat2(1.0, 0.0, 0.0, -1.0) * turn / (${GROVE_PATCH_SPAN}.0 * 1.8);
      vec3 uv = vec3(0.5 + uvTransform * p, float(layer));
      // Let anisotropic filtering integrate the long axis of a grazing
      // pixel without washing out crowns across the slope.
      vec2 gx = uvTransform * dx, gy = uvTransform * dy;
      vec4 baked = textureGrad(uGroveAlbedo, uv, gx, gy);
      vec4 stats = uGroveStats[layer];
      float mean = clamp(stats.a, 0.005, 0.995);
      float gain = min(cover / mean, (1.0 - cover) / (1.0 - mean));
      float alpha = clamp(cover + (baked.a - mean) * gain, 0.0, 1.0);
      vec3 tint = baked.rgb * clamp(average / max(stats.rgb, vec3(0.025)), 0.4, 2.5);
      vec3 n = textureGrad(uGroveNormals, uv, gx, gy).rgb * 2.0 - 1.0;
      vec2 xz = transpose(turn) * n.xz;
      float light = dot(normalize(vec3(xz.x, max(0.08, n.y), xz.y)), uLightDir);
      return vec4(mix(average, tint * (0.58 + 0.56 * max(light, 0.0)), smoothstep(0.02, 0.4, baked.a)), alpha);
    }
  #endif

    vec4 horizonForest(vec2 xz, int biome, float height, float up, vec2 dx, vec2 dy){
      vec3 profile = uForestProfiles[biome];
      if (profile.x <= 0.0 || height >= profile.z) return vec4(0.0);
      float weights[TREE_SLOTS];
      float total = treeWeights(biome, height, weights);
      if (total <= 0.0) return vec4(0.0);
      uint seed = uint(uBiomeSeed);
      float clump = groveField(xz, seed).x;
      float edge = groveEdge(groveThreshold(profile.x), clump);
      if (edge <= 0.0) return vec4(0.0);
      float area = 0.0;
      vec3 average = vec3(0.0);
      for (int slot = 0; slot < TREE_SLOTS; slot++) {
        if (weights[slot] <= 0.0) continue;
        vec4 size = uTreeSize[biome * TREE_SLOTS + slot];
        float covered = weights[slot] * treeCrownArea(size);
        area += covered;
        average += covered * uTreeCanopy[int(size.z)].rgb;
      }
      float cover = canopyOccupancy(treeSiteProbability(profile.x), edge,
        treeSlopeChance(profile.y, up), area / total, clump);
      if (cover <= 0.0) return vec4(0.0);
      average /= max(area, 0.00001);
      // Keep larger, contiguous wooded patches legible after individual
      // crowns are smaller than a pixel. Do not add isolated noise dots.
      float relief = 0.70 + 0.32 * groveNoise(xz, seed + 727u, 144.0) + 0.20 * groveNoise(xz, seed + 863u, 312.0);
      vec4 stand = vec4(average, cover);
      #ifndef OUTER_HORIZON
        int layer = uGroveLayer[biome];
        if (layer >= 0) {
          float choice = smoothstep(0.42, 0.58, groveNoise(xz, seed + 2292u, 141.0));
          if (choice < 1.0) stand = proxyGrove(layer, xz, dx, dy, mat2(1.0), average, cover);
          if (choice > 0.0) {
            vec4 second = proxyGrove(layer + 1, xz + vec2(19.0, 11.0), dx, dy, mat2(0.0, 1.0, -1.0, 0.0), average, cover);
            stand = mix(stand, second, choice);
          }
        }
        vec2 outside = max(uForestDetailBounds.xy - xz, xz - uForestDetailBounds.zw);
        float join = smoothstep(0.0, 420.0, max(outside.x, outside.y));
        // Keep a soft transfer from the detailed rings' raised crowns to
        // the proxy's surface shading instead of a dark outline at the join.
        stand.a *= mix(0.55, 1.0, join);
      #endif
      return vec4(stand.rgb * relief, stand.a);
    }

  void main(){
    vec3 ray = vTile - uTileEye;
    vec2 xz = uRingOrigin + vTile.xz;
    vec3 dx = dFdx(vTile), dy = dFdy(vTile);
    if (skipTerrainLayer(1.0 / gl_FragCoord.w)) discard;
    vec3 n = normalize(cross(dx, dy));
    vec3 shore = terrainShore(xz);
    if (shore.y > 0.99 && shore.x < -150.0 && cameraPosition.y > uWaterLayout.y + 0.5) {
      #include <logdepthbuf_fragment>
      outColor = linearToOutputTexel(vec4(uBeachSand * 0.24, 1.0));
      outMasks = outBiome = vec4(0.0);
      return;
    }
    if (n.y < 0.0) n = -n;
    BiomeZone zone = worldBiomeZone(xz);
    int biome = overlappingBiome(zone, xz);
    int material = terrainMaterialAtShore(xz + uSeedOffset, n.y, vTile.y, smoothstep(175.0, 350.0, vTile.y), uBiomeGrass[biome].x, biome, shore);
    vec3 grass = mix(uGrassColor2, uGrassColor, 0.42) * mix(uBiomeGrassTint[zone.primary], uBiomeGrassTint[zone.secondary], zone.overlap);
    vec3 base = material == MATERIAL_SNOW ? vec3(0.74, 0.78, 0.82)
      : material == MATERIAL_ROCK ? uRockColor : material == MATERIAL_DIRT ? uDirtColor : grass;
    vec4 forest = vec4(0.0);
    if (uForestEnabled && (material == MATERIAL_GRASS || material == MATERIAL_DIRT)) {
      forest = horizonForest(xz, biome, vTile.y, n.y, dx.xz, dy.xz);
    }
    vec4 surfaceMask = vec4(material == MATERIAL_GRASS, material == MATERIAL_SNOW, material == MATERIAL_ROCK, material == MATERIAL_DIRT);
    if (material == MATERIAL_SAND) {
      base = wetSandColor(shore.y, 1.0 - smoothstep(-1.0, 0.37 * sandLimit(shore.y) + 0.5, shore.x), 0.5);
      shadeSand(shore.y > 0.5 ? 1 : 2, surfaceDetailXZ(ray.xz), max(length(dx.xz), length(dy.xz)), 1.0, base, n);
      surfaceMask = sandMask(shore.y);
    } else {
      shadeTerrainRelief(material, biome, surfaceDetailXZ(ray.xz), xz + uSeedOffset, dx.xz, dy.xz, 1.0 - forest.a, base, n);
    }
    vec3 ambient = mix(vec3(0.36, 0.32, 0.27), vec3(0.62, 0.68, 0.74), 0.5 + 0.5*n.y);
    float shadow = sunVisibility(vec3(xz.x, vTile.y + 0.5, xz.y));
    vec3 color = base * (ambient * sunAmbient(shadow) * mix(0.22, 1.0, sunDaylight(uLightDir))
      + 0.67 * sunDirect(uLightDir) * max(dot(n, uLightDir), 0.0) * shadow);
    float forestLight = 0.61 + 0.28 * max(0.0, uLightDir.y);
    vec3 lit = forest.rgb * forestLight * (mix(0.19, 0.62, sunDaylight(uLightDir)) * sunAmbient(shadow)
      + sunDirect(uLightDir) * (0.42 * shadow));
    color = mix(color, lit, forest.a);
    color = mix(fogColorAt(biome), color, hazeVisibilityBiome(ray, cameraPosition.y, biome));
    #include <logdepthbuf_fragment>
    outColor = linearToOutputTexel(vec4(color, 1.0));
    outMasks = uSsdmRange == 0.0 ? surfaceMask * (1.0 - forest.a) : vec4(0.0);
    outBiome = vec4(float(biome) / 255.0, zone.overlap, float(zone.secondary) / 255.0, 1.0);
  }
`;

interface BandBounds {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

interface LodMesh {
  mesh: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
  canopy?: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
  lod: (typeof LODS)[number];
  origin: THREE.Vector2;
  grid: THREE.Vector4;
  hole: THREE.Vector4;
  tiles: THREE.InstancedBufferAttribute;
  depthBounds: THREE.Vector2;
  stitchFactor?: number;
}

export class Terrain {
  readonly group = new THREE.Group();
  /** Elevated far canopy, drawn after the SSDM pass by the forest renderer. */
  readonly canopy = new THREE.Group();
  readonly water: WaterSurface;
  private readonly waterField = waterUniforms();
  /** World-space extents for passes that plant objects on the rendered LOD. */
  readonly elevationRings = LODS.map(() => new THREE.Vector4());

  private readonly lodMeshes: LodMesh[] = [];
  private readonly horizon: LodMesh;
  private readonly outerHorizon: LodMesh;
  private horizonEnabled = false;
  private horizonKm = MAX_HORIZON_KM;
  private readonly material: THREE.ShaderMaterial;
  private readonly canopyMaterial: THREE.ShaderMaterial;
  private probe?: GroundProbe;
  private readonly cam = new THREE.Vector3();
  private readonly frustum = new THREE.Frustum();
  private readonly viewProjection = new THREE.Matrix4();
  private readonly lastViewProjection = new THREE.Matrix4();
  private readonly tileBounds = new THREE.Box3();
  private cullDirty = true;
  private readonly lightDir = new THREE.Vector3(0.6, 0.9, 0.35).normalize();
  private lastAz = -1;
  private lastEl = -1;
  private profileRevision = -1;
  private range = 1;
  private snapX = NaN;
  private snapZ = NaN;
  private ringRevision = 0;
  get ready(): boolean { return Number.isFinite(this.snapX); }
  get elevationRevision(): number { return this.ringRevision; }

  constructor(private readonly settings: Settings, surfaceGrain: THREE.Texture) {
    this.material = this.buildMaterial(surfaceGrain);
    this.water = new WaterSurface(settings, this.material.uniforms, this.waterField);
    this.canopyMaterial = this.buildCanopyMaterial();
    this.canopy.visible = false;
    const tile = new THREE.PlaneGeometry(1, 1, TILE_CELLS, TILE_CELLS);
    LODS.forEach((lod, i) => {
      const geometry = new THREE.InstancedBufferGeometry();
      geometry.setIndex(tile.index!.clone());
      geometry.setAttribute('position', tile.attributes.position.clone());
      const align = LODS[i + 1]?.edge ?? lod.edge;
      // Worst-case dimension after rounding both sides out to the coarser grid.
      const width = (Math.ceil(2 * lod.radius * MAX_TERRAIN_RANGE / align) + 1) * align / lod.edge;
      const tiles = new THREE.InstancedBufferAttribute(new Uint16Array(2 * width * width), 2);
      tiles.setUsage(THREE.DynamicDrawUsage);
      geometry.setAttribute('aTile', tiles);
      geometry.instanceCount = 0;
      const mesh = new THREE.Mesh(geometry, this.material);
      mesh.frustumCulled = false;
      const origin = new THREE.Vector2(), grid = new THREE.Vector4(0, 0, lod.edge, lod.spacing), hole = new THREE.Vector4();
      mesh.onBeforeRender = (_renderer, _scene, camera) => {
        const u = this.material.uniforms;
        const eye = u.uTileEye.value.setFromMatrixPosition(camera.matrixWorld);
        setSurfaceDetailPhase(u.uDetailPhase.value, eye.x + u.uSeedOffset.value.x, eye.z + u.uSeedOffset.value.y);
        mesh.worldToLocal(eye);
        u.uRingOrigin.value = origin;
        u.uRingGrid.value = grid;
        u.uStitchFactor.value = i + 1 < LODS.length ? 2 : this.horizonEnabled ? HORIZON_STITCH_FACTOR : 1;
        this.material.uniformsNeedUpdate = true;
      };
      this.group.add(mesh);
      const ring: LodMesh = { mesh, lod, origin, grid, hole, tiles, depthBounds: new THREE.Vector2() };
      if (i >= 1) this.attachCanopy(ring, this.canopyMaterial, () =>
        i + 1 < LODS.length ? 2 : this.horizonEnabled ? HORIZON_STITCH_FACTOR : 1);
      this.lodMeshes.push(ring);
    });
    tile.dispose();
    this.horizon = this.buildHorizonProxy(HORIZON_LOD, this.innerProxyRadius(MAX_TERRAIN_RANGE) + OUTER_HORIZON_LOD.edge);
    this.outerHorizon = this.buildHorizonProxy(OUTER_HORIZON_LOD, horizonRange(MAX_TERRAIN_RANGE, MAX_HORIZON_KM));
  }

  private innerProxyRadius(range: number): number {
    return Math.max(OUTER_HORIZON_LOD.radius, TERRAIN_RADIUS * range + OUTER_HORIZON_LOD.edge);
  }

  private buildHorizonProxy(lod: LodMesh['lod'], capacityRadius: number): LodMesh {
    const tile = new THREE.PlaneGeometry(1, 1, HORIZON_CELLS, HORIZON_CELLS);
    const geometry = new THREE.InstancedBufferGeometry();
    geometry.setIndex(tile.index!.clone());
    geometry.setAttribute('position', tile.attributes.position.clone());
    tile.dispose();
    const width = Math.ceil(2 * capacityRadius / lod.edge) + 2;
    const tiles = new THREE.InstancedBufferAttribute(new Uint16Array(2 * width * width), 2).setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('aTile', tiles);
    geometry.instanceCount = 0;
    const material = new THREE.ShaderMaterial({
      vertexShader: VERTEX_GLSL, fragmentShader: HORIZON_FRAGMENT_GLSL, glslVersion: THREE.GLSL3,
      side: THREE.DoubleSide, defines: lod === OUTER_HORIZON_LOD ? { HORIZON_PROXY: 1, OUTER_HORIZON: 1 } : { HORIZON_PROXY: 1 },
      uniforms: this.material.uniforms,
    });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.frustumCulled = false;
    mesh.visible = false;
    const origin = new THREE.Vector2(), grid = new THREE.Vector4(0, 0, lod.edge, lod.spacing), hole = new THREE.Vector4();
    const ring: LodMesh = { mesh, lod, origin, grid, hole, tiles, depthBounds: new THREE.Vector2(), stitchFactor: 1 };
    mesh.onBeforeRender = (_renderer, _scene, camera) => {
      const u = material.uniforms;
      const eye = u.uTileEye.value.setFromMatrixPosition(camera.matrixWorld);
      setSurfaceDetailPhase(u.uDetailPhase.value, eye.x + u.uSeedOffset.value.x, eye.z + u.uSeedOffset.value.y);
      mesh.worldToLocal(eye);
      u.uRingOrigin.value = origin;
      u.uRingGrid.value = grid;
      u.uStitchFactor.value = ring.stitchFactor;
      material.uniformsNeedUpdate = true;
    };
    this.group.add(mesh);
    return ring;
  }

  private attachCanopy(ring: LodMesh, material: THREE.ShaderMaterial, stitch: () => number): void {
    // Use the exact terrain tiles, transform, and stitched heights on both
    // sides of each join. Render separately after the displacement pass.
    const canopy = ring.canopy = new THREE.Mesh(ring.mesh.geometry, material);
    canopy.frustumCulled = false;
    canopy.visible = false;
    canopy.onBeforeRender = (_renderer, _scene, camera) => {
      const u = material.uniforms;
      canopy.worldToLocal(u.uTileEye.value.setFromMatrixPosition(camera.matrixWorld));
      u.uRingOrigin.value = ring.origin;
      u.uRingGrid.value = ring.grid;
      u.uStitchFactor.value = stitch();
      material.uniformsNeedUpdate = true;
    };
    this.canopy.add(canopy);
  }

  private buildCanopyMaterial(): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      vertexShader: VERTEX_GLSL, fragmentShader: CANOPY_FRAGMENT_GLSL, glslVersion: THREE.GLSL3,
      side: THREE.DoubleSide, defines: { CANOPY_SHELL: 1 },
      transparent: true, depthWrite: false, forceSinglePass: true,
      // Share live terrain uniforms so lighting, biomes and planting rules
      // never drift between the ground and the raised canopy.
      uniforms: this.material.uniforms,
    });
  }

  setDistanceLayer(layer: 0 | 1 | 2 | 3, start?: number, mid?: number, end?: number): void {
    const u = this.material.uniforms;
    u.uDistanceLayer.value = layer;
    if (start !== undefined && mid !== undefined && end !== undefined) u.uDistanceSplit.value.set(start, mid, end);
    u.uSsdmRange.value = terrainReliefRange(this.settings, layer === 0 ? undefined : u.uDistanceSplit.value.y);
    const split: THREE.Vector3 = u.uDistanceSplit.value;
    const min = layer === 2 ? split.x : layer === 3 ? split.y : -Infinity;
    const max = layer === 1 ? split.y : layer === 2 ? split.z : Infinity;
    for (const ring of this.lodMeshes) {
      ring.mesh.visible = layer === 0 || (ring.depthBounds.x <= max && ring.depthBounds.y >= min);
      if (ring.canopy) ring.canopy.visible = ring.lod.radius * this.range > CANOPY_START_DISTANCE && (layer === 0 ||
        (ring.depthBounds.x - MAX_CANOPY_LIFT <= max && ring.depthBounds.y + MAX_CANOPY_LIFT >= min));
    }
    for (const ring of [this.horizon, this.outerHorizon]) {
      const active = this.horizonEnabled && ring.grid.x > 0;
      ring.mesh.visible = active && (layer === 0 || (ring.depthBounds.x <= max && ring.depthBounds.y >= min));
    }
  }

  /** Update chunk placement, live settings and visibility for the render camera. */
  update(camera: THREE.Camera): void {
    camera.updateWorldMatrix(true, false);
    this.cam.setFromMatrixPosition(camera.matrixWorld);

    // Update only the bounds when crossing a world step. Tiles themselves
    // are immutable and stay aligned to the same world grid.
    const snap = 32;
    const sx = Math.round(this.cam.x / snap) * snap;
    const sz = Math.round(this.cam.z / snap) * snap;
    const range = this.settings.get('terrainRange', 1);
    const horizon = usesTerrainProxy(this.settings);
    const horizonKm = MAX_HORIZON_KM;
    if (sx !== this.snapX || sz !== this.snapZ || range !== this.range || this.horizonEnabled !== horizon || this.horizonKm !== horizonKm) {
      this.horizonEnabled = horizon;
      this.horizonKm = horizonKm;
      this.material.uniforms.uHorizonTerrain.value = horizon;
      this.snapX = sx;
      this.snapZ = sz;
      this.range = range;
      this.layoutRings(sx, sz, range);
      this.ringRevision++;
      this.cullDirty = true;
    }

    this.updateProfiles();
    this.water.update(this.cam, terrainFogRange(this.range, this.horizonEnabled, this.horizonKm));
    this.updateVisibility(camera);
  }

  private updateProfiles(): void {
    const s = this.settings;
    if (this.profileRevision === s.revision) return;
    this.profileRevision = s.revision;
    const u = this.material.uniforms;
    const beforeWater = waterElevationKeys.map(key => this.waterField[key].value.toArray().join(':')).join('/');
    updateWaterUniforms(s, this.waterField);
    sandReliefProfile(s, u.uSandRelief.value);
    this.cullDirty ||= beforeWater !== waterElevationKeys.map(key => this.waterField[key].value.toArray().join(':')).join('/');
    const amplitude = s.get('terrainAmplitude', 7), detail = s.get('detailAmount', 0.9);
    const mountain = s.get('mountainHeight', 420), density = s.get('mountainDensity', 0.58);
    const crags = s.get('cragStrength', 0.18);
    this.cullDirty ||= u.uAmplitude.value !== amplitude || u.uDetailAmount.value !== detail ||
      u.uMountainHeight.value !== mountain || u.uMountainDensity.value !== density || u.uCragStrength.value !== crags;
    u.uAmplitude.value = amplitude;
    u.uMountainHeight.value = mountain;
    u.uMountainScale.value = s.get('mountainScale', 760);
    u.uMountainDensity.value = density;
    u.uRidgeSharpness.value = s.get('ridgeSharpness', 1.85);
    u.uTerrainWarp.value = s.get('terrainWarp', 0.70);
    u.uValleyDepth.value = s.get('valleyDepth', 0.45);
    u.uCragStrength.value = crags;
    const seed = s.get('terrainSeed');
    u.uSeedOffset.value.set(73.173 * seed, -37.819 * seed);
    u.uFeatureScale.value = s.get('featureScale', 1.6);
    u.uDetailAmount.value = detail;
    u.uAlpineRock.value = s.get('alpineRock', 0) > 0;
    updateBiomeUniforms(s, u);
    updateFogUniforms(s, u);
    this.cullDirty ||= u.uForestEnabled.value !== (s.get('forestEnabled') > 0);
    updateForestUniforms(s, u);
    const baseTint: THREE.Color = u.uGrassColor.value;
    BIOMES.forEach((_, biome) => {
      const get = (key: string, fallback: number) => s.get(biomeSettingKey(biome, key), fallback);
      const cosine = (degrees: number) => Math.cos(THREE.MathUtils.degToRad(degrees));
      const grassAmount = get('grassAmount', 0.85), grassDensity = get('grassDensity', 24);
      u.uBiomeGrass.value[biome].set(grassAmount, grassDensity, get('bumpStrength', 1.1));
      const meadowHeight = get('grassHeight', 0.35) + 0.14 * get('fescueAmount', 0) * get('fescueHeight', 0)
        + 0.19 * get('tallGrassAmount', 0) * get('tallGrassHeight', 0) + 0.10 * get('wildflowerAmount', 0) * get('wildflowerHeight', 0);
      u.uReliefHeight.value[biome].set(grassAmount > 0 ? meadowHeight : 0, get('snowHeight', 0.24), get('stoneHeight', 0.24), get('dirtHeight', 0.06));
      u.uReliefFrequency.value[biome].set(0.75 * Math.sqrt(grassDensity / 24), 0.48 * Math.sqrt(get('snowDensity', 2) / 2),
        0.35 * Math.sqrt(get('stoneDensity', 2.5) / 2.5), 0.70 * Math.sqrt(get('dirtDensity', 12) / 12));
      const tint: THREE.Color = u.uBiomeGrassTint.value[biome].setHex(get('grassTint', 0x758657));
      // Recolor the procedural grass without flattening its dry patches or light variation.
      tint.setRGB(tint.r / baseTint.r, tint.g / baseTint.g, tint.b / baseTint.b);
      u.uBiomeSnow.value[biome].set(get('snowLine', 235), get('snowSpread', 45), cosine(get('snowSlope', 58)), get('snowCoverage', 1));
      u.uBiomeSurface.value[biome].set(cosine(get('rockSlope', 33)), get('dirtExposure', 0.07));
    });
    u.uSsdmRange.value = terrainReliefRange(s);
    u.uFogDensity.value = s.get('fogDensity', DEFAULT_FOG_DENSITY);
    u.uHorizonHaze.value = s.get('horizonHaze', DEFAULT_HORIZON_HAZE) / 100;
    u.uFogRange.value = terrainFogRange(this.range, this.horizonEnabled, this.horizonKm);

    // Sun direction is a live setting (azimuth/elevation in degrees).
    const az = s.get('sunAzimuth', 35);
    const el = s.get('sunElevation', 55);
    if (az !== this.lastAz || el !== this.lastEl) {
      this.lastAz = az;
      this.lastEl = el;
      const a = THREE.MathUtils.degToRad(az);
      const e = THREE.MathUtils.degToRad(el);
      const h = Math.cos(e);
      this.lightDir.set(h * Math.sin(a), Math.sin(e), h * Math.cos(a)).normalize();
    }
    u.uLightDir.value.copy(this.lightDir);
  }

  private buildMaterial(surfaceGrain: THREE.Texture): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      vertexShader: VERTEX_GLSL,
      fragmentShader: FRAGMENT_GLSL,
      glslVersion: THREE.GLSL3,
      side: THREE.DoubleSide,
      uniforms: {
        uRingOrigin: { value: new THREE.Vector2() },
        uRingGrid: { value: new THREE.Vector4() },
        uTileEye: { value: new THREE.Vector3() },
        uDetailPhase: { value: new THREE.Vector2() },
        uSsdmRange: { value: 700 },
        uDistanceLayer: { value: 0 },
        uDistanceSplit: { value: new THREE.Vector3() },
        uReliefHeight: { value: BIOMES.map(() => new THREE.Vector4()) },
        uReliefFrequency: { value: BIOMES.map(() => new THREE.Vector4()) },
        uSurfaceGrain: { value: surfaceGrain },
        uStitchFactor: { value: 1 },
        uHorizonTerrain: { value: false },
        uAmplitude: { value: 7 },
        uMountainHeight: { value: 420 },
        uMountainScale: { value: 760 },
        uMountainDensity: { value: 0.58 },
        uRidgeSharpness: { value: 1.85 },
        uTerrainWarp: { value: 0.70 },
        uValleyDepth: { value: 0.45 },
        uCragStrength: { value: 0.18 },
        uSeedOffset: { value: new THREE.Vector2() },
        uBiomeSnow: { value: BIOMES.map(() => new THREE.Vector4()) },
        uBiomeSurface: { value: BIOMES.map(() => new THREE.Vector2()) },
        uAlpineRock: { value: false },
        uFeatureScale: { value: 1.6 },
        uDetailAmount: { value: 0.9 },
        ...this.waterField,
        uSandRelief: { value: new THREE.Vector4() },
        ...biomeUniforms(),
        ...fogUniforms(),
        ...forestUniforms(),
        ...sunlightUniforms(),
        uBiomeGrassTint: { value: BIOMES.map(() => new THREE.Color()) },
        uBiomeGrass: { value: BIOMES.map(() => new THREE.Vector3(0.85, 24, 1.1)) },
        uFogDensity: { value: DEFAULT_FOG_DENSITY },
        uHorizonHaze: { value: DEFAULT_HORIZON_HAZE / 100 },
        uFogRange: { value: TERRAIN_RADIUS },
        uGrassColor: { value: new THREE.Color(0x758657) },
        uGrassColor2: { value: new THREE.Color(0x44583c) },
        uDryGrassColor: { value: new THREE.Color(0xad9a65) },
        uDirtColor: { value: new THREE.Color(0x75604c) },
        uRockColor: { value: new THREE.Color(0x828079) },
        uLightDir: { value: this.lightDir },
        uTreeAtlas: { value: null },
        uTreeAtlasDiagonal: { value: null },
        uTreeNormals: { value: null },
        uTreeNormalsDiagonal: { value: null },
        uTreeCardsReady: { value: 0 },
        uForestDetailBounds: { value: this.elevationRings[LODS.length - 1] },
        uGroveAlbedo: { value: null }, uGroveNormals: { value: null },
      },
    });
  }

  private layoutRings(camX: number, camZ: number, range: number): void {
    let inner: BandBounds | undefined;
    this.lodMeshes.forEach(({ mesh, canopy, lod, origin, grid, hole }, li) => {
      // The next band uses this exact rectangle as its hole. Align to its
      // chunk size so both bands tile the boundary without gaps or overlap.
      const align = LODS[li + 1]?.edge ?? lod.edge;
      const r = lod.radius * range;
      const outer = {
        minX: Math.floor((camX - r) / align) * align,
        maxX: Math.ceil((camX + r) / align) * align,
        minZ: Math.floor((camZ - r) / align) * align,
        maxZ: Math.ceil((camZ + r) / align) * align,
      };
      const edge = lod.edge;
      origin.set(outer.minX, outer.minZ);
      this.elevationRings[li].set(outer.minX, outer.minZ, outer.maxX, outer.maxZ);
      mesh.position.set(outer.minX, 0, outer.minZ);
      if (canopy) {
        canopy.position.copy(mesh.position);
        canopy.visible = lod.radius * range > CANOPY_START_DISTANCE;
      }
      grid.x = (outer.maxX - outer.minX) / edge;
      grid.y = (outer.maxZ - outer.minZ) / edge;
      if (inner) {
        hole.set((inner.minX - outer.minX) / edge, (inner.minZ - outer.minZ) / edge,
          (inner.maxX - outer.minX) / edge, (inner.maxZ - outer.minZ) / edge);
      } else hole.set(0, 0, 0, 0);
      inner = outer;
    });
    this.horizon.mesh.visible = this.horizonEnabled;
    this.outerHorizon.mesh.visible = false;
    this.outerHorizon.grid.x = 0;
    this.outerHorizon.mesh.geometry.instanceCount = 0;
    if (!this.horizonEnabled || !inner) return;
    const reach = horizonRange(range, this.horizonKm);
    const innerRadius = this.innerProxyRadius(range);
    const useOuter = reach > innerRadius + OUTER_HORIZON_LOD.edge;
    const align = useOuter ? OUTER_HORIZON_LOD.edge : HORIZON_LOD.edge;
    // The 256 m ring stitches to the 1024 m ring using the same edge
    // interpolation as the detail-to-proxy join. Its inner edge stays put.
    this.horizon.stitchFactor = useOuter ? OUTER_HORIZON_LOD.spacing / HORIZON_LOD.spacing : 1;
    const join = this.layoutProxy(this.horizon, camX, camZ, useOuter ? innerRadius : reach, align, inner);
    if (useOuter) {
      this.layoutProxy(this.outerHorizon, camX, camZ, reach, OUTER_HORIZON_LOD.edge, join);
      this.outerHorizon.mesh.visible = true;
    }
  }

  private layoutProxy(ring: LodMesh, x: number, z: number, radius: number, align: number, inner: BandBounds): BandBounds {
    const { mesh, lod: { edge }, origin, grid, hole } = ring;
    const minX = Math.floor((x - radius) / align) * align, minZ = Math.floor((z - radius) / align) * align;
    const maxX = Math.ceil((x + radius) / align) * align, maxZ = Math.ceil((z + radius) / align) * align;
    origin.set(minX, minZ);
    mesh.position.set(minX, 0, minZ);
    ring.canopy?.position.copy(mesh.position);
    grid.x = (maxX - minX) / edge;
    grid.y = (maxZ - minZ) / edge;
    hole.set((inner.minX - minX) / edge, (inner.minZ - minZ) / edge,
      (inner.maxX - minX) / edge, (inner.maxZ - minZ) / edge);
    return { minX, minZ, maxX, maxZ };
  }

  private updateVisibility(camera: THREE.Camera): void {
    this.group.updateWorldMatrix(true, false);
    const matrix = this.viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
      .multiply(this.group.matrixWorld);
    if (!this.cullDirty && this.lastViewProjection.equals(matrix)) return;
    this.lastViewProjection.copy(matrix);
    this.cullDirty = false;
    this.frustum.setFromProjectionMatrix(matrix, camera.coordinateSystem);

    // Conservative analytic bounds for the GLSL height field. Noise is [0,1],
    // and mountains only add height. Tighten the upper bound in the starter basin.
    const u = this.material.uniforms;
    const canopyLift = u.uForestEnabled.value ? MAX_CANOPY_LIFT : 0;
    let baseMin = -0.5 * u.uAmplitude.value;
    let baseMax = (1 + (31 / 32) * (1.5 + 0.5 * u.uDetailAmount.value)) * 0.5 * u.uAmplitude.value;
    const water = this.waterField.uWaterLayout.value;
    if (water.x > 0) {
      baseMin = Math.min(baseMin, water.y - 100);
      baseMax = Math.max(baseMax + 36, water.y + water.z * this.waterField.uWaterShape.value.z + 55);
    }
    const mountainMax = u.uMountainDensity.value > 0 ? u.uMountainHeight.value * (1 + 0.5 * u.uCragStrength.value) : 0;
    const box = this.tileBounds;
    const pad = 0.05; // allow for GPU rounding and edge vertices
    const bands = this.horizonEnabled ? [...this.lodMeshes, this.horizon, this.outerHorizon] : this.lodMeshes;
    // Project the visible tile bounds into eye depth so whole ground rings
    // outside a resolution pass can skip vertex work as well as shading.
    const view = this.viewProjection.multiplyMatrices(camera.matrixWorldInverse, this.group.matrixWorld).elements;
    for (const [i, { mesh, canopy, lod, origin, grid, hole, tiles, depthBounds }] of bands.entries()) {
      const lift = canopy ? canopyLift : 0;
      const data = tiles.array;
      let minCol = Infinity, minRow = Infinity, maxCol = -Infinity, maxRow = -Infinity;
      let count = 0;
      let dirty = false;
      const edge = lod.edge;
      for (let row = 0; row < grid.y; row++) {
        const z = origin.y + row * edge;
        // Each frustum plane bounds an interval of tile columns in this row.
        // Intersect the intervals once instead of testing six planes per tile.
        let first = 0, last = grid.x - 1;
        for (const { normal: n, constant } of this.frustum.planes) {
          const step = n.x * edge;
          const support = n.x * origin.x + Math.max(0, step)
            + n.y * (n.y >= 0 ? baseMax + mountainMax + lift : baseMin)
            + n.z * (z + (n.z >= 0 ? edge : 0)) + constant
            + pad * (Math.abs(n.x) + Math.abs(n.y) + Math.abs(n.z));
          if (step > 0) first = Math.max(first, Math.ceil(-support / step));
          else if (step < 0) last = Math.min(last, Math.floor(-support / step));
          else if (support < 0) { last = -1; break; }
          if (first > last) break;
        }
        if (first > last) continue;
        const maxZ = Math.max(Math.abs(z), Math.abs(z + edge));
        const crossesHole = row >= hole.y && row < hole.w;
        for (let col = first; col <= last; col++) {
          if (crossesHole && col >= hole.x && col < hole.z) { col = hole.z - 1; continue; }
          // The starter basin has a tighter upper bound than the clipped row.
          if (mountainMax > 0 && maxZ < 370) {
            const x = origin.x + col * edge;
            const maxX = Math.max(Math.abs(x), Math.abs(x + edge));
            const radius2 = maxX * maxX + maxZ * maxZ;
            if (radius2 < 370 ** 2) {
              const t = Math.max(0, (Math.sqrt(radius2) - 130) / 240);
              box.min.set(x - pad, baseMin - pad, z - pad);
              box.max.set(x + edge + pad, baseMax + mountainMax * t * t * (3 - 2 * t) + lift + pad, z + edge + pad);
              if (!this.frustum.intersectsBox(box)) continue;
            }
          }
          minCol = Math.min(minCol, col); maxCol = Math.max(maxCol, col);
          minRow = Math.min(minRow, row); maxRow = Math.max(maxRow, row);
          const offset = 2 * count++;
          if (data[offset] !== col || data[offset + 1] !== row) {
            data[offset] = col;
            data[offset + 1] = row;
            dirty = true;
          }
        }
      }
      if (dirty) {
        // A second camera update before a draw must keep any pending uploads.
        const uploadCount = Math.max(2 * count, tiles.updateRanges[0]?.count ?? 0);
        tiles.clearUpdateRanges();
        tiles.addUpdateRange(0, uploadCount);
        tiles.needsUpdate = true;
      }
      mesh.geometry.instanceCount = count;
      if (count === 0) depthBounds.set(Infinity, -Infinity);
      else {
        const centerX = origin.x + (minCol + maxCol + 1) * edge * 0.5;
        const centerZ = origin.y + (minRow + maxRow + 1) * edge * 0.5;
        const centerY = (baseMin + baseMax + mountainMax) * 0.5;
        const depth = -(view[2] * centerX + view[6] * centerY + view[10] * centerZ + view[14]);
        const extent = Math.abs(view[2]) * ((maxCol - minCol + 1) * edge * 0.5 + pad)
          + Math.abs(view[6]) * (centerY - baseMin + pad)
          + Math.abs(view[10]) * ((maxRow - minRow + 1) * edge * 0.5 + pad);
        depthBounds.set(depth - extent, depth + extent);
      }
      if (i < this.lodMeshes.length) this.group.userData[String(i)] = count * mesh.geometry.attributes.position.count;
    }
  }

  /** Shared live inputs for terrain-anchored geometry and atmospheric haze. */
  surfaceUniforms(): Record<string, THREE.IUniform> {
    const u = this.material.uniforms;
    const keys = [...ELEVATION_UNIFORMS, 'uSandWidths', 'uLightDir', 'uFogDensity', 'uFogRange', 'uHorizonHaze', 'uGlobalFogColor', 'uFogColor', 'uFogStrength', 'uDistanceLayer', 'uDistanceSplit', 'uSurfaceGrain',
      'uBiomeScale', 'uBiomeSeed', 'uFallbackBiome', 'uBiomeClimateMasks', 'uBiomeSnow', 'uBiomeSurface', 'uBiomeGrass', 'uAlpineRock', 'uHorizonTerrain',
      'uForestEnabled', 'uForestProfiles', 'uForestHorizon', 'uCanopyPixelFactor', 'uCanopyRasterFactor',
      'uTreeRules', 'uTreeSize', 'uTreeCrown', 'uTreeCanopy', 'uForestFloor', 'uForestCastShadows', 'uCanopyScale',
      'uTreeAtlas', 'uTreeAtlasDiagonal', 'uTreeNormals', 'uTreeNormalsDiagonal', 'uTreeCardsReady',
      'uGroveAlbedo', 'uGroveNormals', 'uGroveHandoff', 'uGroveLayer', 'uGroveStats',
      'uShadowsReady', 'uSunNearDepth', 'uSunFarDepth', 'uSunNearMatrix', 'uSunFarMatrix', 'uSunNearCenter', 'uSunNearReach',
      'uShadowFarEnabled', 'uShadowFiltered', 'uShadowStrength'];
    return Object.fromEntries(keys.map((key) => [key, u[key]]));
  }

  sampleGround(renderer: THREE.WebGLRenderer, camera: THREE.Camera, x: number, z: number, radius: number): Promise<number | null> {
    this.update(camera);
    this.probe ??= new GroundProbe(TERRAIN_FIELD_GLSL, this.material.uniforms);
    return this.probe.sample(renderer, camera, x, z, radius, this.settings.revision);
  }

  /** Exact cached one-meter heightfield triangles; no GL commands or readback. */
  sampleGroundNow(x: number, z: number, radius: number): number | null {
    return this.probe?.sampleNow(x, z, radius, this.settings.revision) ?? null;
  }

  dispose(): void {
    this.probe?.dispose();
    this.water.dispose();
    for (const lm of this.lodMeshes) {
      this.group.remove(lm.mesh);
      lm.mesh.geometry.dispose();
    }
    for (const ring of [this.horizon, this.outerHorizon]) {
      this.group.remove(ring.mesh);
      ring.mesh.geometry.dispose();
      ring.mesh.material.dispose();
    }
    this.material.dispose();
    this.canopy.clear();
    this.canopyMaterial.dispose();
  }
}
