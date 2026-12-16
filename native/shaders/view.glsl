// Native Vulkan supplies the 128-byte View as a push constant. The WebGL
// formula fixtures declare KYZEN_VIEW_STD140 so the same declarations become a
// std140 uniform block; both layouts are eight vec4s with identical offsets.
#ifdef KYZEN_VIEW_STD140
layout(std140) uniform View {
#else
layout(push_constant) uniform View {
#endif
    vec4 eye;     // w = horizon haze fraction
    vec4 right;   // w = vertical projection scale / aspect
    vec4 up;      // w = vertical projection scale
    vec4 forward; // w = near distance
    vec4 world;   // x = seed, yz = seed offset, w = base terrain spacing
    vec4 scene;   // time, outer terrain step size, cloud coverage, packed wind/material/forest/weather
    vec4 terrain; // foothill multiplier, mountain height, packed LOD/smoothing, grass cover
    vec4 sun;     // xyz = normalized sun direction; w = signed render height (positive if ocean)
} view;

float materialTier() { return floor(mod(view.scene.w,512.0) / 128.0); }
// Wind occupies bits 10+; the crown flag lives below it, so masking with
// 1024 keeps a nonzero Wind from forcing distant crowns on.
bool distantCrowns() { return mod(view.scene.w,1024.0) >= 512.0; }
// 1024*Wind sits above the 10 legacy scene flags. The host packs weather at
// bit 17, so mod() preserves every prior wind/material/forest bit exactly.
// Exposed here because the terrain meadow material shares the same strength.
float vegetationWind() {
    float legacy = mod(view.scene.w, 131072.0);
    return clamp(floor(max(legacy,0.0) * (1.0 / 1024.0)) * 0.01, 0.0, 1.0);
}
// Host packing: weatherScale * (weatherTicks / 5 + weatherBias), with ticks in
// -100..100. Decode to the shared strict -1..1 API: positive values settle snow;
// negative values only clear weather-driven cover, leaving the cold-altitude
// snowlines in the terrain material intact. Keep these constants in sync with
// native/src/settings.hpp, which asserts the same scale, bias, and step.
const float weatherScale = 131072.0;
const float weatherBias = 20.0;
const float weatherStep = 0.05;
float weatherAmount() {
    return clamp((floor(max(view.scene.w,0.0) / weatherScale) - weatherBias) * weatherStep, -1.0, 1.0);
}
float lodQuality() { return floor(view.terrain.z/128.0); }
// The fixed quadtree maps Terrain LOD to the same three spacing tiers as the
// old clipmap, but no longer to a radius or ring count. The root chunk is
// always 32 km across; the 5x5 root neighbourhood covers the 10 km canopy and
// the distant terrain behind it. Keep these mirrors of terrain-chunks.hpp.
int terrainDetail() { return lodQuality() < 25.0 ? 0 : lodQuality() < 75.0 ? 1 : 2; }
int terrainRootLevel() { return 10 + terrainDetail(); }
float terrainRootSize() { return view.world.w * exp2(float(terrainRootLevel() + 4)); }
float terrainCoverage() { return 3.0 * terrainRootSize(); }
// Retained for shaders outside the terrain path; terrain itself no longer has
// concentric clipmap rings or a per-level radius.
int terrainRadius() { return 48; }
float normalSmoothing() { return mod(view.terrain.z,128.0)*.01; }
float forestDensity() { return mod(view.scene.w,128.0) * 0.01; }

vec4 project(vec3 fromEye) {
    return vec4(dot(fromEye, view.right.xyz) * view.right.w,
        -dot(fromEye, view.up.xyz) * view.up.w, view.forward.w, dot(fromEye, view.forward.xyz));
}

// Directional sky from AtmosphereGLSL.ts. Suppress the tiny solar disk in fog
// and water reflections, where it aliases at a distance.
float sunDaylight() { return smoothstep(-0.20, 0.17, view.sun.y); }
vec3 sunDirect() {
    return mix(vec3(1.0, 0.31, 0.09), vec3(1.0, 0.95, 0.83), smoothstep(0.0, 0.34, view.sun.y))
         * smoothstep(-0.012, 0.12, view.sun.y);
}
vec3 skyRadiance(vec3 ray, bool disk) {
    float up = max(ray.y, 0.0);
    float facing = max(0.0, dot(ray, view.sun.xyz));
    float twilight = (1.0 - smoothstep(0.05, 0.43, view.sun.y)) * smoothstep(-0.24, -0.04, view.sun.y);
    vec3 clear = mix(vec3(0.49, 0.65, 0.78), vec3(0.10, 0.29, 0.56), smoothstep(0.0, 0.85, up));
    vec3 night = mix(vec3(0.027, 0.043, 0.095), vec3(0.007, 0.017, 0.063), smoothstep(0.0, 0.70, up));
    float warm = twilight * exp(-up * 5.0) * (0.18 + 0.82 * pow(facing, 4.0));
    float sunDisk = disk ? smoothstep(0.999975, 0.999989, facing) : 0.0;
    return mix(night, clear * (1.0 - 0.62 * warm), sunDaylight()) + vec3(0.67, 0.24, 0.075) * warm
         + sunDirect() * (0.16 * pow(facing, 12.0) + 2.0 * sunDisk);
}
vec4 hazeTerms(vec3 ray) {
    float d = length(ray);
    // The native scene has one haze control, so the near kilometre and the
    // distant range share it. Normalize to the 20% default: that value keeps
    // the previous profile exactly, while zero makes the whole travel zero and
    // therefore visibility exactly one. There is no separate fixed near fog.
    const float hazeDefault = 0.20;
    float hazeScale = max(view.eye.w, 0.0) / hazeDefault;
    float nearTravel = max(0.0, min(d, 1000.0) - 25.0);
    float farTravel = max(d - 1000.0, 0.0);
    float travel = hazeScale * (nearTravel + hazeDefault * farTravel);
    // Height approximation to the browser's integrated haze; no volume march.
    float lowAir = exp(-max(0.0, view.eye.y + 0.5 * ray.y) / 85.0);
    float visibility = exp(-0.00045 * travel * (0.52 + 0.72 * lowAir));
    return vec4(skyRadiance(ray / max(0.001, d), false), visibility);
}
vec3 applyHaze(vec3 lit, vec3 ray) {
    vec4 haze = hazeTerms(ray);
    return mix(haze.rgb,lit,haze.a);
}
