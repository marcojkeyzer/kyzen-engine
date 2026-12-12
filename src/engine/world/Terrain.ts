import * as THREE from 'three';
import { HAZE_GLSL, SKY_GLSL } from '../renderer/AtmosphereGLSL';
import { sunlightUniforms, SUN_SHADOW_GLSL } from '../renderer/SunlightGLSL';
import { setSurfaceDetailPhase, SURFACE_DETAIL_GLSL } from '../renderer/SurfaceDetail';
import { SURFACE_GRAIN_GLSL } from '../renderer/three/SurfaceGrainTexture';
import { DEFAULT_FOG_DENSITY, MAX_TERRAIN_RANGE, type Settings } from '../settings/Settings';
import { BIOMES, biomeSettingKey } from '../settings/Biomes';
import { BIOME_GLSL, biomeUniforms, updateBiomeUniforms } from './BiomeField';
import { MOUNTAIN_FIELD_GLSL } from './MountainField';
import { GroundProbe } from './GroundProbe';
import { DISTANT_FOLIAGE_EXPOSURE, FOREST_FIELD_GLSL, forestUniforms, updateForestUniforms } from './ForestField';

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
  'uMountainScale', 'uMountainDensity', 'uRidgeSharpness', 'uTerrainWarp', 'uValleyDepth', 'uCragStrength'] as const;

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
/** World distance where the raised canopy shell begins. */
export const CANOPY_START_DISTANCE = 480;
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

  float elevation(vec2 xz){
    float y = height(xz + uSeedOffset) * uAmplitude;
    if (uMountainHeight > 0.0) {
      vec3 mountain = mountainProfile(xz);
      if (mountain.x > 0.0) y += uMountainHeight * mountain.x * mountainCrags(xz).x;
    }
    return y;
  }
`;

export const TERRAIN_MATERIAL_GLSL = /* glsl */ `
  uniform vec4 uBiomeSnow[${BIOMES.length}]; // snowline, variation, max-slope cosine, coverage
  uniform vec2 uBiomeSurface[${BIOMES.length}]; // stone slope cosine, dirt exposure
  uniform bool uAlpineRock;

  const int MATERIAL_GRASS = 0, MATERIAL_SNOW = 1, MATERIAL_ROCK = 2, MATERIAL_DIRT = 3;

  vec3 terrainNormal(vec2 gradient){ return normalize(vec3(-gradient.x, 1.0, -gradient.y)); }

  // World-space thresholds give irregular but hard material boundaries.
  int terrainMaterial(vec2 xz, float slope, float biomeY, float alpine, float grassAmount, int biome){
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
    return vec3(terrainNormal(field.yz).y, field.x, alpine);
  }
`;

const VERTEX_GLSL = /* glsl */ `
  uniform vec2 uRingOrigin;
  uniform vec4 uRingGrid; // columns, rows, tile edge, vertex spacing
  in vec2 aTile; // visible tile indices relative to the ring origin
  uniform bool uStitchRing;
  uniform float uCanopyLift;
  varying vec3 vTile;
  #include <common>
  #include <logdepthbuf_pars_vertex>

  ${TERRAIN_FIELD_GLSL}

  void main(){
    int columns = int(uRingGrid.x), rows = int(uRingGrid.y);
    ivec2 tile = ivec2(aTile);
    const int cells = ${TILE_CELLS};
    ivec2 vertex = ivec2(gl_VertexID % (cells + 1), gl_VertexID / (cells + 1));
    float spacing = uRingGrid.w;
    vec2 localXZ = vec2(tile) * uRingGrid.z + vec2(vertex) * spacing;
    vec2 xz = uRingOrigin + localXZ;
    vec2 stitch = vec2(0.0);
    if (uStitchRing) {
      bool xEdge = (tile.x == 0 && vertex.x == 0) || (tile.x == columns - 1 && vertex.x == cells);
      bool zEdge = (tile.y == 0 && vertex.y == 0) || (tile.y == rows - 1 && vertex.y == cells);
      // The odd fine vertex interpolates the adjoining coarse edge segment.
      if (xEdge && vertex.y % 2 == 1) stitch.y = spacing;
      if (zEdge && vertex.x % 2 == 1) stitch.x = spacing;
    }
    float y = any(notEqual(stitch, vec2(0.0)))
      ? 0.5 * (elevation(xz - stitch) + elevation(xz + stitch)) : elevation(xz);
    #ifdef CANOPY_SHELL
      // Lift the far canopy to treetop height and let clustered crowns give the
      // shell a slightly uneven silhouette instead of a flat green plate.
      y += uCanopyLift * (0.84 + 0.34 * noise(xz * 0.034 + vec2(19.0, 41.0)));
    #endif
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
  ${SKY_GLSL}
  ${HAZE_GLSL}
  ${SUN_SHADOW_GLSL}
  ${SURFACE_DETAIL_GLSL}
  ${SURFACE_GRAIN_GLSL}

  float resolved(float cells){ return 1.0 - smoothstep(0.2, 0.75, cells); }

  float textureBand(vec2 p, float frequency, float footprint){
    float cells = frequency * footprint;
    float w = resolved(cells);
    return w > 0.0 ? mix(0.5, mipSurfaceGrain(p * frequency, cells).x, w) : 0.5;
  }

  vec2 noiseGradient(vec2 p){ return noiseField(p).yz; }

  void main(){
    vec2 worldXZ = uRingOrigin + vTile.xz;
    vec2 xz = worldXZ + uSeedOffset;
    vec3 ray = vTile - uTileEye;
    vec2 detailXZ = surfaceDetailXZ(ray.xz);
    vec2 sx = dFdx(vTile.xz), sy = dFdy(vTile.xz);
    float footprint = max(length(sx), length(sy));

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
    int material = terrainMaterial(xz, terrainUp, elevationForBiome, alpine, grass.x, biome);
    vec3 n = terrainNormal(gradient);
    vec3 base;
    vec4 materialMask;
    if (material == MATERIAL_SNOW) {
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

    // A cool open sky, softer earth bounce and warm direct sun. Keep the
    // grass in a restrained range before converting linear RGB for display.
    float diff = max(dot(n, uLightDir), 0.0);
    vec3 ambient = mix(vec3(0.36, 0.32, 0.27), vec3(0.62, 0.68, 0.74), 0.5 + 0.5*n.y);
    float shadow = sunVisibility(vec3(worldXZ.x, vTile.y + 0.5, worldXZ.y));
    vec3 color = base * (ambient * mix(0.22, 1.0, sunDaylight(uLightDir)) + 0.67 * sunDirect(uLightDir) * diff * shadow);

    color = mix(skyRadiance(normalize(ray), uLightDir), color, hazeVisibility(ray, cameraPosition.y));

    #include <logdepthbuf_fragment>
    outColor = linearToOutputTexel(vec4(color, 1.0));
    // Second capture attachment: one-hot grass/snow/stone/dirt.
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
  uniform sampler2D uTreeCard0, uTreeCard1, uTreeCard2, uTreeCard3, uTreeCardTop;
  uniform float uTreeCardsReady;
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
  ${SURFACE_GRAIN_GLSL}

  float canopyBand(vec2 p, float frequency, float footprint){
    float cells = frequency * footprint;
    float w = 1.0 - smoothstep(0.2, 0.75, cells);
    return w > 0.0 ? mix(0.5, mipSurfaceGrain(p * frequency, cells).x, w) : 0.5;
  }

  void main(){
    vec2 worldXZ = uRingOrigin + vTile.xz;
    vec3 ray = vTile - uTileEye;
    // Estimate footprint from the ray, not from screen derivatives of the
    // terrain LOD position. Derivatives jump at ring seams and made the shell's
    // crown/texture blend change in visible rectangular bands.
    float footprint = max(length(ray) * 0.0016, 0.0001);
    // At flight height, horizontally nearby crowns can still be far below
    // the camera. Allow the elevated shell to fill their genuine LOD gaps.
    float canopyDistance = length(vec3(ray.x, min(0.0, ray.y) * 0.75, ray.z));

    vec3 surface = plantingSurface(worldXZ);
    int biome = worldBiome(worldXZ);
    int material = terrainMaterial(worldXZ + uSeedOffset, surface.x, surface.y, surface.z, uBiomeGrass[biome].x, biome);
    if (material != MATERIAL_GRASS && material != MATERIAL_DIRT) discard;

    float coverage, dome, variation, mottle, detail;
    vec2 radial;
    float wooded = distantCanopy(worldXZ, canopyDistance, biome, surface.y, surface.x, uint(uBiomeSeed), footprint,
      coverage, dome, variation, radial, mottle, detail);
    if (wooded <= 0.0) discard;
    // Alpha blend the shell's inner edge and grove fringe. Dithering here
    // exposed the ground as a visible screen-door lattice.
    float shellFade = smoothstep(uForestHorizon.x, uForestHorizon.y, canopyDistance);
    // Keep the grove interior filled at grazing angles too. Making the
    // medium shell translucent exposed the bright ground, unlike the far
    // canopy. Side impostors still draw their trunks and silhouettes over it.
    float shellAlpha = shellFade * smoothstep(0.0, 0.35, wooded);

    float grain = canopyBand(worldXZ, 0.42, footprint);
    vec3 leafDark = vec3(0.030, 0.072, 0.023);
    vec3 leafLight = vec3(0.080, 0.158, 0.048);
    float leafLit = clamp(0.34 + 0.46 * dome + 0.30 * (grain - 0.5), 0.0, 1.0);
    vec3 proceduralLeaf = mix(leafDark, leafLight, leafLit);
    vec3 leaf;
    if (uTreeCardsReady > 0.5) {
      // Sample the same baked tree cards the near billboards use. Each crown
      // picks a region, view and tint from the actual tree, so distant forest
      // carries the real foliage colors and gaps instead of one flat green.
      vec2 crownUv = vec2(0.50 + radial.x * 0.18 + (variation - 0.5) * 0.22,
        0.58 + variation * 0.24 + dome * 0.16);
      // When individual crowns are no longer resolvable, project the real card
      // over the canopy in world space. Scaling the projection with the pixel
      // footprint keeps a foliage texture instead of averaging to flat green.
      float farScale = 18.0 + 0.0012 * length(ray);
      vec2 farUv = vec2(0.30 + 0.40 * fract(worldXZ.x / farScale),
        0.55 + 0.35 * fract(worldXZ.y / (farScale * 1.27)));
      vec2 uv = mix(crownUv, farUv, 1.0 - detail);
      int view = int(mod(floor(variation * 4.0 + mottle * 3.0), 4.0));
      // Keep a fixed, modest mip for crowns/clumps instead of derivative mips:
      // crown-edge discontinuities would otherwise select a one-texel average.
      float cardLod = mix(3.0, 1.5, detail);
      float topWeight = smoothstep(0.49, 0.83, -normalize(ray).y);
      vec4 card = vec4(0.0);
      if (topWeight < 1.0) {
        card = view == 0 ? textureLod(uTreeCard0, uv, cardLod)
          : view == 1 ? textureLod(uTreeCard1, uv, cardLod)
          : view == 2 ? textureLod(uTreeCard2, uv, cardLod) : textureLod(uTreeCard3, uv, cardLod);
      }
      if (topWeight > 0.0) {
        float angle = 6.2831853 * variation;
        mat2 turn = mat2(cos(angle), sin(angle), -sin(angle), cos(angle));
        vec2 topUv = vec2(0.5) + (turn * radial) * vec2(0.42, -0.42);
        topUv = mix(farUv, topUv, detail);
        card = mix(card, textureLod(uTreeCardTop, clamp(topUv, 0.0, 1.0), cardLod), topWeight);
      }
      // Card backgrounds are transparent black. Never use their RGB directly
      // where alpha is low, or the shell gets black speckles between leaves.
      float cardMask = smoothstep(0.035, 0.30, card.a);
      leaf = mix(proceduralLeaf, card.rgb * 1.14, cardMask);
      // A tint per real tree site keeps crown-sized patches at the horizon;
      // the card's own leaf detail alone reads as a uniform stipple.
      float cellTint = groveNoise(worldXZ, uint(uBiomeSeed) + 1501u, 12.0);
      leaf *= mix(0.86, 1.14, cellTint) * mix(0.86, 1.14, mottle) * (0.94 + 0.12 * variation);
      leaf *= mix(vec3(0.84, 1.02, 0.80), vec3(1.12, 1.00, 0.82), variation);
    } else {
      leaf = proceduralLeaf;
      leaf *= mix(vec3(0.84, 1.02, 0.80), vec3(1.12, 1.00, 0.82), variation);
      leaf *= mix(0.76, 1.18, mottle);
    }
    vec3 forestFloor = vec3(0.018, 0.030, 0.014) * (0.72 + 0.56 * grain);
    // Inside a grove the shell is continuous canopy: even the space between
    // crown tops is understory foliage, never the ground far below.
    vec3 canopy = mix(forestFloor, leaf, 0.62 + 0.38 * clamp(coverage, 0.0, 1.0));

    vec3 crownNormal = normalize(vec3(-radial.x * 1.7, 1.0, -radial.y * 1.7));
    vec3 n = normalize(mix(vec3(0.0, 1.0, 0.0), crownNormal, 0.40 + 0.60 * dome));
    float diff = max(dot(n, uLightDir), 0.0);
    vec3 ambient = mix(vec3(0.36, 0.32, 0.27), vec3(0.62, 0.68, 0.74), 0.5 + 0.5 * n.y);
    float shadow = sunVisibility(vec3(worldXZ.x, vTile.y, worldXZ.y));
    vec3 color = ${DISTANT_FOLIAGE_EXPOSURE} * canopy * (ambient * mix(0.22, 1.0, sunDaylight(uLightDir)) + 0.67 * sunDirect(uLightDir) * diff * shadow);
    color = mix(skyRadiance(normalize(ray), uLightDir), color, hazeVisibility(ray, cameraPosition.y));
    #include <logdepthbuf_fragment>
    outColor = linearToOutputTexel(vec4(color, shellAlpha));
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
}

export class Terrain {
  readonly group = new THREE.Group();
  /** Elevated far canopy, drawn after the SSDM pass by the forest renderer. */
  readonly canopy = new THREE.Group();
  /** World-space extents for passes that plant objects on the rendered LOD. */
  readonly elevationRings = LODS.map(() => new THREE.Vector4());

  private readonly lodMeshes: LodMesh[] = [];
  private readonly material: THREE.ShaderMaterial;
  private readonly canopyMaterial: THREE.ShaderMaterial;
  private readonly canopyStart = 1; // Rings past the shell start; hidden until their band reaches it.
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
        u.uStitchRing.value = i + 1 < LODS.length;
        this.material.uniformsNeedUpdate = true;
      };
      this.group.add(mesh);
      let canopy: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial> | undefined;
      if (i >= this.canopyStart) {
        // Share the terrain ring geometry and tile list so the canopy follows
        // the same LOD, but draw it after SSDM as a raised forest shell.
        canopy = new THREE.Mesh(geometry, this.canopyMaterial);
        canopy.frustumCulled = false;
        canopy.position.copy(mesh.position);
        canopy.onBeforeRender = (_renderer, _scene, camera) => {
          const u = this.material.uniforms;
          const eye = u.uTileEye.value.setFromMatrixPosition(camera.matrixWorld);
          canopy!.worldToLocal(eye);
          u.uRingOrigin.value = origin;
          u.uRingGrid.value = grid;
          u.uStitchRing.value = i + 1 < LODS.length;
          this.canopyMaterial.uniformsNeedUpdate = true;
        };
        this.canopy.add(canopy);
      }
      this.lodMeshes.push({ mesh, canopy, lod, origin, grid, hole, tiles });
    });
    tile.dispose();
  }

  private buildCanopyMaterial(): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      vertexShader: VERTEX_GLSL, fragmentShader: CANOPY_FRAGMENT_GLSL, glslVersion: THREE.GLSL3,
      side: THREE.DoubleSide, defines: { CANOPY_SHELL: 1 }, transparent: true, depthWrite: false,
      // Share live terrain uniforms so lighting, biomes and planting rules
      // never drift between the ground and the raised canopy.
      uniforms: this.material.uniforms,
    });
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
    if (sx !== this.snapX || sz !== this.snapZ || range !== this.range) {
      this.snapX = sx;
      this.snapZ = sz;
      this.range = range;
      this.layoutRings(sx, sz, range);
      this.ringRevision++;
      this.cullDirty = true;
    }

    this.updateProfiles();
    this.updateVisibility(camera);
  }

  private updateProfiles(): void {
    const s = this.settings;
    if (this.profileRevision === s.revision) return;
    this.profileRevision = s.revision;
    const u = this.material.uniforms;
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
    updateForestUniforms(s, u);
    const baseTint: THREE.Color = u.uGrassColor.value;
    BIOMES.forEach((_, biome) => {
      const get = (key: string, fallback: number) => s.get(biomeSettingKey(biome, key), fallback);
      const cosine = (degrees: number) => Math.cos(THREE.MathUtils.degToRad(degrees));
      u.uBiomeGrass.value[biome].set(get('grassAmount', 0.85), get('grassDensity', 24), get('bumpStrength', 1.1));
      const tint: THREE.Color = u.uBiomeGrassTint.value[biome].setHex(get('grassTint', 0x758657));
      // Recolor the procedural grass without flattening its dry patches or light variation.
      tint.setRGB(tint.r / baseTint.r, tint.g / baseTint.g, tint.b / baseTint.b);
      u.uBiomeSnow.value[biome].set(get('snowLine', 235), get('snowSpread', 45), cosine(get('snowSlope', 58)), get('snowCoverage', 1));
      u.uBiomeSurface.value[biome].set(cosine(get('rockSlope', 33)), get('dirtExposure', 0.07));
    });
    u.uFogDensity.value = s.get('fogDensity', DEFAULT_FOG_DENSITY);
    u.uFogRange.value = TERRAIN_RADIUS * this.range;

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
        uSurfaceGrain: { value: surfaceGrain },
        uStitchRing: { value: false },
        uCanopyLift: { value: 20.5 },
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
        ...biomeUniforms(),
        ...forestUniforms(),
        ...sunlightUniforms(),
        uBiomeGrassTint: { value: BIOMES.map(() => new THREE.Color()) },
        uBiomeGrass: { value: BIOMES.map(() => new THREE.Vector3(0.85, 24, 1.1)) },
        uFogDensity: { value: DEFAULT_FOG_DENSITY },
        uFogRange: { value: TERRAIN_RADIUS },
        uGrassColor: { value: new THREE.Color(0x758657) },
        uGrassColor2: { value: new THREE.Color(0x44583c) },
        uDryGrassColor: { value: new THREE.Color(0xad9a65) },
        uDirtColor: { value: new THREE.Color(0x75604c) },
        uRockColor: { value: new THREE.Color(0x828079) },
        uLightDir: { value: this.lightDir },
        uTreeCard0: { value: null },
        uTreeCard1: { value: null },
        uTreeCard2: { value: null },
        uTreeCard3: { value: null },
        uTreeCardTop: { value: null },
        uTreeCardsReady: { value: 0 },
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
    const baseMin = -0.5 * u.uAmplitude.value;
    const baseMax = (1 + (31 / 32) * (1.5 + 0.5 * u.uDetailAmount.value)) * 0.5 * u.uAmplitude.value;
    const mountainMax = u.uMountainDensity.value > 0 ? u.uMountainHeight.value * (1 + 0.5 * u.uCragStrength.value) : 0;
    const box = this.tileBounds;
    const pad = 0.05; // allow for GPU rounding and edge vertices
    for (const [i, { mesh, lod, origin, grid, hole, tiles }] of this.lodMeshes.entries()) {
      const data = tiles.array;
      let count = 0;
      let dirty = false;
      const edge = lod.edge;
      for (let row = 0; row < grid.y; row++) {
        const z = origin.y + row * edge;
        const maxZ = Math.max(Math.abs(z), Math.abs(z + edge));
        for (let col = 0; col < grid.x; col++) {
          if (row >= hole.y && row < hole.w && col === hole.x && hole.z > hole.x) { col = hole.z - 1; continue; }
          const x = origin.x + col * edge;
          const maxX = Math.max(Math.abs(x), Math.abs(x + edge));
          const radius2 = maxX * maxX + maxZ * maxZ;
          const t = radius2 < 370 ** 2 ? Math.max(0, (Math.sqrt(radius2) - 130) / 240) : 1;
          const maxY = baseMax + mountainMax * t * t * (3 - 2 * t);
          box.min.set(x - pad, baseMin - pad, z - pad);
          box.max.set(x + edge + pad, maxY + pad, z + edge + pad);
          if (!this.frustum.intersectsBox(box)) continue;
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
      this.group.userData[String(i)] = count * mesh.geometry.attributes.position.count;
    }
  }

  /** Shared live inputs for terrain-anchored geometry and atmospheric haze. */
  surfaceUniforms(): Record<string, THREE.IUniform> {
    const u = this.material.uniforms;
    const keys = [...ELEVATION_UNIFORMS, 'uLightDir', 'uFogDensity', 'uFogRange', 'uSurfaceGrain',
      'uBiomeScale', 'uBiomeSeed', 'uFallbackBiome', 'uBiomeClimateMasks', 'uBiomeSnow', 'uBiomeSurface', 'uBiomeGrass', 'uAlpineRock',
      'uForestEnabled', 'uForestProfiles', 'uForestHorizon',
      'uTreeCard0', 'uTreeCard1', 'uTreeCard2', 'uTreeCard3', 'uTreeCardTop', 'uTreeCardsReady',
      'uShadowsReady', 'uSunNearDepth', 'uSunFarDepth', 'uSunNearMatrix', 'uSunFarMatrix',
      'uShadowFarEnabled', 'uShadowFiltered', 'uShadowStrength'];
    return Object.fromEntries(keys.map((key) => [key, u[key]]));
  }

  sampleGround(renderer: THREE.WebGLRenderer, camera: THREE.Camera, x: number, z: number, radius: number): Promise<number | null> {
    this.update(camera);
    this.probe ??= new GroundProbe(TERRAIN_FIELD_GLSL, this.material.uniforms);
    return this.probe.sample(renderer, camera, x, z, radius);
  }

  dispose(): void {
    this.probe?.dispose();
    for (const lm of this.lodMeshes) {
      this.group.remove(lm.mesh);
      lm.mesh.geometry.dispose();
    }
    this.material.dispose();
    this.canopyMaterial.dispose();
  }
}
