/** Shared by terrain vertices (height) and fragments (slope and snowline).
 * A field is (value, d/dx, d/dz); derivatives use the input's units. */
export const MOUNTAIN_FIELD_GLSL = /* glsl */ `
  uniform vec2 uSeedOffset;
  uniform float uMountainHeight;
  uniform float uMountainScale;
  uniform float uMountainDensity;
  uniform float uRidgeSharpness;
  uniform float uTerrainWarp;
  uniform float uValleyDepth;
  uniform float uCragStrength;

  vec3 noiseField(vec2 p){
    vec2 i = floor(p), f = fract(p);
    vec2 w = f*f*(3.0-2.0*f);
    float a = hash(i), b = hash(i + vec2(1,0));
    float c = hash(i + vec2(0,1)), d = hash(i + vec2(1,1));
    return vec3(mix(mix(a,b,w.x), mix(c,d,w.x), w.y),
      6.0*f*(1.0-f)*vec2(mix(b-a,d-c,w.y), mix(c-a,d-b,w.x)));
  }

  vec3 band(vec2 p, float frequency, vec2 seed){
    vec3 v = noiseField(p * frequency + seed);
    return vec3(v.x, v.yz * frequency);
  }

  vec3 rampField(vec3 f, float lo, float hi){
    float t = clamp((f.x - lo) / (hi - lo), 0.0, 1.0);
    return vec3(t*t*(3.0-2.0*t), f.yz * (6.0*t*(1.0-t)/(hi-lo)));
  }

  vec3 absField(vec3 f){
    float soft = sqrt(f.x*f.x + 0.001);
    return vec3(soft, f.yz * f.x / soft);
  }

  vec3 ridge(vec3 n){ return vec3(1.0, 0.0, 0.0) - absField(2.0*n - vec3(1.0, 0.0, 0.0)); }

  vec3 mountainProfile(vec2 xz){
    float fromStart = length(xz);
    if (fromStart <= 130.0 || uMountainDensity <= 0.0) return vec3(0.0);
    vec2 p = (xz + uSeedOffset) / uMountainScale;
    // Regional range belts are much broader than their constituent ridges.
    // Warp both the belts and their ridges so the grid never repeats a peak.
    vec3 wx = band(p, 0.83, vec2(17.6, 4.1));
    vec3 wz = band(p, 0.83, vec2(-8.3, 23.7));
    vec2 q = p + uTerrainWarp * (vec2(wx.x, wz.x) - 0.5);
    float cutoff = mix(0.87, 0.16, uMountainDensity);
    vec3 belt = rampField(band(q, 0.50, vec2(8.4, -11.2)), cutoff - 0.10, cutoff + 0.19);
    if (belt.x <= 0.0) return vec3(0.0);

    vec3 crest = 0.76 * ridge(band(q, 1.15, vec2(5.7, 12.9)))
               + 0.18 * ridge(band(q, 2.85, vec2(-7.6, 3.2)))
               + 0.06 * ridge(band(q, 6.5, vec2(18.2, -4.9)));
    float power = pow(max(crest.x, 0.001), uRidgeSharpness - 1.0);
    crest = vec3(crest.x * power, crest.yz * (uRidgeSharpness * power));
    // Smooth incision along a meandering drainage network, not an erosion
    // simulation. The cut remains continuous across all tile boundaries.
    vec3 channel = absField(2.0*band(q, 1.55, vec2(-5.9, -18.7)) - vec3(1.0, 0.0, 0.0));
    crest -= 0.50 * uValleyDepth * (vec3(1.0, 0.0, 0.0) - rampField(channel, 0.04, 0.32));
    if (crest.x <= 0.0) return vec3(0.0);
    vec2 g = belt.x * crest.yz + crest.x * belt.yz;
    g = (g + uTerrainWarp * (wx.yz * g.x + wz.yz * g.y)) / uMountainScale;
    float y = belt.x * crest.x;
    // Leave a small starter basin around the meadow's close-up viewpoints.
    float t = clamp((fromStart - 130.0) / 240.0, 0.0, 1.0);
    float basin = t*t*(3.0-2.0*t);
    vec2 basinG = (6.0*t*(1.0-t)/240.0) * xz / fromStart;
    return vec3(y * basin, basin * g + y * basinG);
  }

  vec3 mountainCrags(vec2 xz){
    return vec3(1.0, 0.0, 0.0) + uCragStrength * (band(xz + uSeedOffset, 0.033, vec2(0.0)) - vec3(0.5, 0.0, 0.0));
  }
`;
