import { BIOMES } from '../settings/Biomes';

// Use the same scattering color for the background and for obscured terrain.
export const SKY_GLSL = /* glsl */ `
  float sunDaylight(vec3 sun){ return smoothstep(-0.20, 0.17, sun.y); }

  vec3 sunDirect(vec3 sun){
    // Long atmospheric paths absorb blue first. The disk can contribute while
    // its upper edge is still above the horizon, then only twilight remains.
    vec3 color = mix(vec3(1.0, 0.31, 0.09), vec3(1.0, 0.95, 0.83), smoothstep(0.0, 0.34, sun.y));
    return color * smoothstep(-0.012, 0.12, sun.y);
  }

  vec3 skyRadiance(vec3 ray, vec3 sun){
    float up = max(ray.y, 0.0);
    float day = sunDaylight(sun);
    float facing = max(0.0, dot(ray, sun));
    float twilight = (1.0 - smoothstep(0.05, 0.43, sun.y)) * smoothstep(-0.24, -0.04, sun.y);
    vec3 clear = mix(vec3(0.49, 0.65, 0.78), vec3(0.10, 0.29, 0.56), smoothstep(0.0, 0.85, up));
    vec3 night = mix(vec3(0.027, 0.043, 0.095), vec3(0.007, 0.017, 0.063), smoothstep(0.0, 0.70, up));
    float horizon = twilight * exp(-up * 5.0);
    float warm = horizon * (0.18 + 0.82 * pow(facing, 4.0));
    vec3 glow = vec3(0.67, 0.24, 0.075) * warm;
    float disk = smoothstep(0.999975, 0.999989, facing);
    return mix(night, clear * (1.0 - 0.62 * warm), day) + glow
      + sunDirect(sun) * (0.16 * pow(facing, 12.0) + 2.0 * disk);
  }
`;

export const HAZE_GLSL = /* glsl */ `
  uniform float uFogDensity;
  uniform float uFogRange;
  uniform float uHorizonHaze;
  uniform vec3 uGlobalFogColor;
  uniform vec3 uFogColor[${BIOMES.length}];
  uniform float uFogStrength[${BIOMES.length}];

  vec3 fogColorAt(int biome){ return biome >= 0 ? uFogColor[biome] : uGlobalFogColor; }

  float hazeVisibilityDensity(vec3 ray, float eyeHeight, float density){
    if (density <= 0.0) return 1.0;
    // Average an exponential height profile along the sightline. A thinner
    // layer of distant haze persists above the denser air in valleys.
    float a = max(eyeHeight, 0.0) / 85.0;
    float b = max(eyeHeight + ray.y, 0.0) / 85.0;
    float dh = abs(b - a);
    float lowAir = dh < 0.01 ? exp(-0.5 * (a + b)) : exp(-min(a, b)) * (1.0 - exp(-dh)) / dh;
    // Change only the additional haze beyond the first kilometre. The
    // nearby scene keeps its atmosphere and the distant view never gets
    // clearer with distance just because the horizon slider is turned down.
    float travel = max(length(ray) - 25.0, 0.0);
    float fogTravel = min(travel, 1000.0) + uHorizonHaze * max(travel - 1000.0, 0.0);
    float opticalDepth = density * fogTravel * (0.52 + 0.72 * lowAir);
    // Clearer air narrows the edge feather too, so it doesn't wash out
    // distant ridges before the outermost terrain tiles end.
    float featherStart = mix(0.94, 0.74, uHorizonHaze);
    float edge = smoothstep(featherStart, 0.99, max(abs(ray.x), abs(ray.z)) / uFogRange);
    float edgeFade = edge * smoothstep(0.0, 0.00045, density) * uHorizonHaze;
    return exp(-opticalDepth) * (1.0 - edgeFade);
  }

  float hazeVisibility(vec3 ray, float eyeHeight){
    return hazeVisibilityDensity(ray, eyeHeight, uFogDensity);
  }

  float hazeVisibilityBiome(vec3 ray, float eyeHeight, int biome){
    float strength = biome >= 0 ? uFogStrength[biome] : 1.0;
    return hazeVisibilityDensity(ray, eyeHeight, uFogDensity * strength);
  }
`;
