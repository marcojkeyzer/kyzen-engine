import { BIOMES } from '../../settings/Biomes';

/** Shared transition and foliage palette for geometric SSDM and its distant
 * material representation. A range of zero leaves geometric relief unlimited. */
export const RELIEF_APPEARANCE_GLSL = /* glsl */ `
  float ssdmRangeWeight(float distanceToEye, float range){
    return range > 0.0 ? 1.0 - smoothstep(0.62 * range, range, distanceToEye) : 1.0;
  }

  vec3 grassBladeTint(float tip){
    return mix(vec3(0.74, 0.80, 0.77), vec3(1.24, 1.14, 0.94), smoothstep(0.06, 0.70, tip));
  }
`;

/** Shade the same relief motifs at coarser world scales. LOD bands are
 * world-fixed and crossfade before the current band becomes subpixel. This is
 * one or two texture reads, without reconstructing depth or moving geometry. */
export const TERRAIN_RELIEF_IMPOSTOR_GLSL = /* glsl */ `
  uniform float uSsdmRange;
  uniform vec4 uReliefHeight[${BIOMES.length}];
  uniform vec4 uReliefFrequency[${BIOMES.length}];

  void shadeTerrainRelief(int material, int biome, vec2 xz, vec2 dx, vec2 dy, float blend, inout vec3 base, inout vec3 n){
    if (blend <= 0.0) return;
    float strength = smoothstep(0.002, material == MATERIAL_DIRT ? 0.075 : 0.22, uReliefHeight[biome][material]) * blend;
    if (strength <= 0.0) return;
    bool grass = material == MATERIAL_GRASS;
    bool snow = material == MATERIAL_SNOW;
    bool stone = material == MATERIAL_ROCK;
    mat2 turn = mat2(0.80, -0.60, 0.60, 0.80);
    vec2 stretch = grass ? vec2(1.0, 0.53) : snow ? vec2(0.49, 1.0) : stone ? vec2(0.42, 1.3) : vec2(1.0);
    vec2 p = (turn * xz) * stretch;
    float frequency = uReliefFrequency[biome][material];
    float cells = max(length((turn * dx) * stretch), length((turn * dy) * stretch)) * frequency;
    // Each coarser band has features four times wider on the ground.
    float lod = clamp(log2(max(1.0, cells * 3.0)) * 0.5, 0.0, 3.0);
    float factor = exp2(-2.0 * floor(lod));
    float t = smoothstep(0.18, 0.92, fract(lod));
    vec3 grain = mipSurfaceGrain(p * (frequency * factor), cells * factor);
    if (t > 0.0) grain = mix(grain, mipSurfaceGrain(p * (frequency * factor * 0.25), cells * factor * 0.25), t);

    float g = grain.x;
    // Echo the SSDM tuft tint, snow drifts, fractured shelves, and soil
    // aggregate without drawing individual blades, cracks or grains.
    if (grass) {
      base *= mix(vec3(1.0), grassBladeTint(smoothstep(0.23, 0.76, g)), strength);
    } else if (stone) {
      float crack = 1.0 - smoothstep(0.06, 0.50, abs(2.0 * g - 1.0));
      base *= mix(1.0, 0.90 + 0.36 * g - 0.33 * crack, strength);
    } else if (snow) {
      base *= mix(1.0, 0.83 + 0.32 * g, strength);
    } else {
      base *= mix(1.0, 0.77 + 0.70 * g * g, strength);
    }
    vec2 slope = transpose(turn) * (grain.yz * stretch);
    float reliefBump = grass ? 0.28 : snow ? 0.18 : stone ? 0.42 : 0.32;
    n = normalize(n - vec3(slope.x, 0.0, slope.y) * (strength * reliefBump));
  }
`;
