import { BIOMES } from '../../settings/Biomes';

/** Coherent, advected grass wind. Analytic and stateless: no per-blade meshes
 * or simulation meshes. Compiled only into the SSDM displacement stage. */
export const WIND_GLSL = /* glsl */ `
  uniform float uWindTime;
  uniform vec2 uWindDirection[${BIOMES.length}];
  uniform vec4 uWind[${BIOMES.length}];         // speed, gust amount, gust length, turbulence
  uniform vec3 uWindResponse[${BIOMES.length}]; // shelter/shear, biome stiffness multiplier, flutter

  vec2 curlEddy(vec2 p){
    vec2 i = floor(p), f = fract(p);
    vec2 w = f*f*(3.0-2.0*f);
    float a = hash(i), b = hash(i+vec2(1,0));
    float c = hash(i+vec2(0,1)), d = hash(i+vec2(1,1));
    vec2 g = 6.0*f*(1.0-f)*vec2(mix(b-a,d-c,w.y), mix(c-a,d-b,w.x));
    return vec2(g.y, -g.x);
  }

  vec3 grassWind(vec2 xz, vec3 normal, vec3 lift, float height, float tip, float fiber,
                 float stiffness, float farWind, int biome, out float sheen){
    vec2 windDir = uWindDirection[biome];
    vec4 wind = uWind[biome];
    vec3 response = uWindResponse[biome];
    vec2 crosswind = vec2(-windDir.y, windDir.x);
    // Stretch gust fronts across the field and advect them at wind speed.
    vec2 air = vec2(dot(xz, windDir) - uWindTime*wind.x*0.78,
                    dot(xz, crosswind)*0.48) / wind.z;
    float front = smoothstep(0.36, 0.86, noise(air));
    float pulses = noise(air*2.5 + vec2(11.0, -7.0) + vec2(0.0, 0.10*uWindTime));
    float broadMix = clamp(farWind * 0.75, 0.0, 1.0);
    if (broadMix > 0.0) {
      // Broad fronts are easier to see than independent blades at range.
      float swell = smoothstep(0.27, 0.75, noise(air * 0.72 + vec2(1.7, -2.3)));
      front = mix(front, swell, 0.70 * broadMix);
      pulses = mix(pulses, front, broadMix);
    }
    vec2 eddy = curlEddy(air*2.1 + vec2(8.0, 3.5)) * (0.48*wind.w);
    vec2 flow = normalize(windDir*(1.0 + eddy.x) + crosswind*eddy.y);
    // Less force inside the canopy and on the leeward side of a slope.
    float aboveCanopy = smoothstep(0.025, 0.75, height);
    float shear = mix(1.0, 0.36 + 0.64*sqrt(tip * (0.30 + 0.70*aboveCanopy)), response.x);
    float exposure = 1.0 - 0.48*max(0.0, dot(normal.xz, windDir));
    float gust = 0.10 + (0.64 + 0.78 * farWind) * front + 0.26 * pulses;
    float airSpeed = wind.x * shear * exposure * (0.58 + wind.y * gust);
    float drag = airSpeed * airSpeed;
    float spring = 36.0 * response.y * stiffness;
    float bend = 1.06 * drag / (drag + spring) * smoothstep(0.05, 0.72, tip);
    // Canopy sheen follows the broad front and the local plant's bend. No
    // shimmer when the wind or gusts are off, or when using close-up wind.
    sheen = clamp(0.65 * farWind * bend * wind.y * (front - 0.35), -0.32, 0.72);
    // Small, phase-varying tip flutter rides the large gusts. Bend preserves
    // blade length: lean grows as vertical height drops, roots stay fixed.
    float flutter = response.z * bend * mix(0.16, 0.045, broadMix)
                  * sin(uWindTime*(9.0 + 9.0*fiber) + 24.0*fiber);
    bend = clamp(bend + flutter, 0.0, 1.18);
    vec3 bent = lift*cos(bend) + vec3(flow.x, 0.0, flow.y)*sin(bend);
    return height * (normalize(bent) - lift);
  }
`;
