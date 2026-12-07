// Species order matches the uniforms in FoliagePass (fescue, tall grass, flowers).
export const MEADOW_SPECIES = ['fescue', 'tallGrass', 'wildflower'] as const;

export const BLOSSOM_GLSL = /* glsl */ `
  float petalRim(vec2 p, float seed){
    float angle = dot(p, p) < 1e-8 ? 0.0 : atan(p.y, p.x);
    return 0.65 + 0.23 * cos(5.0 * angle + 6.28 * seed);
  }
`;

export const MEADOW_GLSL = /* glsl */ `
  uniform vec2 uMeadowSeedOffset;
  uniform bool uMeadowEnabled;

  ${BLOSSOM_GLSL}

  struct MeadowSample {
    int kind;
    float height;
    float tip;
    float seed;
    vec2 local;
    vec2 lateral;
  };

  // Height, shape and species are sampled at the undisplaced, captured grass
  // point. Jittered clumps occupy world-space cells, not screen-grid cells.
  MeadowSample meadowAt(vec2 xz, float grassHeight, vec4 amount, vec4 heights, vec4 variation){
    MeadowSample best = MeadowSample(-1, grassHeight, 0.0, 0.0, vec2(0.0), vec2(0.0));
    const vec3 spacing = vec3(0.79, 1.14, 0.95);
    for (int kind = 0; kind < 3; kind++) {
      int slot = kind + 1;
      if (amount[slot] <= 0.0 || heights[slot] <= 0.002) continue;
      vec2 cell = floor(xz / spacing[kind]);
      vec2 key = cell + vec2(161.0, 749.0) * float(kind + 1) + uMeadowSeedOffset;
      vec2 jitter = vec2(hash(key + vec2(35.5, 9.1)), hash(key + vec2(12.2, 58.1)));
      vec2 center = (cell + 0.30 + 0.40 * jitter) * spacing[kind];
      vec2 offset = xz - center;
      vec2 p = offset / (0.30 * spacing[kind]);
      float r = length(p);
      if (r >= 1.0) continue;
      float patchDensity = mix(0.30, 1.0,
        smoothstep(0.23, 0.73, noise(center * 0.21 + vec2(5.7, 3.1) * float(kind) + uMeadowSeedOffset)));
      if (hash(key + vec2(39.2, 52.8)) >= amount[slot] * patchDensity) continue;
      float seed = hash(key + vec2(2.21, 19.73));
      float tip;
      vec2 lateral;
      if (kind == 2) {
        // Lift a nearly flat petal cap and squeeze the sloping shoulder
        // inward. This makes a stem-shaped fold in the same SSDM grid.
        float rim = petalRim(p, seed);
        float head = 1.0 - smoothstep(rim - 0.10, min(rim + 0.22, 1.0), r);
        tip = smoothstep(0.0, 0.91, head);
        float squeeze = 0.81 * smoothstep(0.0, 0.28, tip) - 0.48 * smoothstep(0.72, 0.99, tip);
        lateral = -offset * squeeze;
      } else {
        float a = seed * 6.283;
        vec2 leafAxis = vec2(cos(a), sin(a));
        vec2 grain = vec2(dot(p, leafAxis), dot(p, vec2(-leafAxis.y, leafAxis.x)));
        float reeds = noise(grain * (kind == 1 ? vec2(2.9, 11.0) : vec2(4.4, 16.0)) + key);
        float crown = 1.0 - smoothstep(0.20, 1.0, r);
        tip = crown * mix(0.26, 1.0, smoothstep(0.21, 0.78, reeds));
        lateral = (kind == 1 ? 0.25 : 0.17) * leafAxis * tip * tip;
      }
      float height = heights[slot] * (1.0 + variation[slot] * (2.0 * seed - 1.0)) * tip;
      if (height > best.height) best = MeadowSample(kind, height, tip, seed, p, lateral);
    }
    return best;
  }
`;
