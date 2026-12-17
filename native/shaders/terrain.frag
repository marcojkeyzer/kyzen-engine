#version 460
#extension GL_GOOGLE_include_directive : require
#include "world-noise.glsl"
#include "biome.glsl"
#include "view.glsl"
#include "weather-cover.glsl"
#include "ocean-field.glsl"
#include "photo-materials.glsl"
#include "forest-field.glsl"
#include "forest-floor.glsl"
#include "rock-eligibility.glsl"
#include "terrain-material.glsl"
#include "ssdm-range.glsl"
#include "tone-map.glsl"
layout(constant_id=0) const bool oceanEnabled = false;
#ifdef KYZEN_SSDM_CAPTURE
// Capture variant only (compile-shaders.cpp adds KYZEN_SSDM_CAPTURE=1 for
// terrainCaptureFragment): location 1 is the RGBA8_UNORM SSDM weight
// texture (grass, snow, stone, dirt). No biome/aux output -- colour is
// already resolved in location 0, so IDs would add nothing.
layout(location=1) out vec4 ssdmWeights;
#endif
layout(early_fragment_tests) in;
layout(location=0) in vec3 fromEye;
layout(location=1) in vec2 worldXZ;
layout(location=2) in vec3 smoothNormal;
layout(location=4) in float surfaceLight;
layout(location=0) out vec4 color;

vec3 landMaterial(vec3 n, float y) {
    int biome = worldBiome(worldXZ, view.world.x);
    const vec3 grass[] = vec3[](vec3(0.085, 0.185, 0.045), vec3(0.29, 0.21, 0.08),
                              vec3(0.05, 0.155, 0.072), vec3(0.125, 0.16, 0.085));
    // Simple materials still honour the same seeded slope/outcrop habitat the
    // placement pass uses, so a bare stone face cannot sprout grass geometry.
    float rock = rockCover(vec3(worldXZ.x,y,worldXZ.y),n,1.0);
    vec3 base = mix(grass[biome], vec3(0.24, 0.207, 0.163), smoothstep(0.08, 0.44, 1.0-n.y));
    base = mix(base,vec3(0.205,0.190,0.168),rock);
    float snow = 0.0;
    if (y > altitudeSnowFloor) {
        // Match the high-tier geology path: blend both snowlines from the
        // zone, use the shared stable height band, then apply this simple
        // land material's own upward-facing exposure separately.
        BiomeZone zone = worldBiomeZone(worldXZ, view.world.x);
        float snowline = altitudeSnowline(zone.primary, zone.secondary, zone.overlap);
        snow = altitudeSnowCover(y, snowline) * smoothstep(0.60, 0.85, n.y);
    }
    return mix(base, vec3(0.73, 0.78, 0.82), snow);
}
vec3 basicMaterial(vec3 n, float y, float coast) {
    if (coast <= 36.0 && coast <= 30.0 * mix(0.78, 1.19, noise(worldXZ * 0.043)))
        return beachSand * mix(0.55, 1.0, smoothstep(0.0, 17.0, coast));
    return landMaterial(n, y);
}
#ifdef KYZEN_SSDM_CAPTURE
// Final tier-2 Material.mask -> capture weights. The mask already carries
// the actual rock/snow/floor blends (mixMaterial averages it through
// every geology blend); here we only normalize, then apply suitability
// the mask itself does not know: grass respects Grass Cover
// (view.terrain.w, 0..1) and the same 164-210 m altitude fade the sod
// blend uses, grass/snow/dirt need an up-facing smooth normal, stone
// shelves survive steeper faces, and sand under ocean water is stripped
// of its dirt-channel relief entirely. Components are NOT renormalized
// afterwards: a suppressed component leaves genuinely unclassified
// remainder (sum < 1), which the SSDM pass treats as no-relief. Range
// is a hard capture cutoff only (real weights inside ssdmRangeFar,
// zero outside): the smooth 18..45 m fade is applied once, in
// ssdm.vert, so mid-range relief is no longer double-faded here.
vec4 ssdmCaptureWeights(vec4 mask, vec3 smoothN, vec3 p, float coast, float eyeDist) {
    vec4 w = max(mask, vec4(0.0));
    float sum = dot(w, vec4(1.0));
    if (sum <= 1e-4) return vec4(0.0);
    w /= sum;
    float upFacing = smoothN.y;
    w.x *= clamp(view.terrain.w, 0.0, 1.0)
         * (1.0 - smoothstep(164.0, 210.0, p.y))
         * smoothstep(0.42, 0.68, upFacing);
    w.y *= smoothstep(0.50, 0.78, upFacing);
    w.z *= 0.35 + 0.65 * smoothstep(0.15, 0.55, upFacing);
    float underwater = (oceanEnabled && coast < 38.0 && p.y < seaLevel) ? 1.0 : 0.0;
    w.w *= (1.0 - underwater) * smoothstep(0.45, 0.70, upFacing);
    if (!ssdmInRange(eyeDist)) return vec4(0.0);
    return clamp(w, vec4(0.0), vec4(1.0));
}
#endif
void main() {
    vec3 dx = dFdx(fromEye), dy = dFdy(fromEye);
    vec3 n = normalize(cross(dx,dy));
    if (n.y < 0.0) n = -n;
    vec3 smoothN = normalize(vec3(-smoothNormal.x, 1.0, -smoothNormal.y));
    n = normalize(mix(n, smoothN, normalSmoothing() * smoothNormal.z));
    vec3 p = vec3(worldXZ.x, fromEye.y + view.eye.y, worldXZ.y);
    float coast = oceanEnabled && p.y <= seaLevel + 35.0 ? oceanCoast(worldXZ, uint(view.world.x)) : 1e6;
    float daylight = surfaceLight;
    vec3 lit;
#ifdef KYZEN_SSDM_CAPTURE
    // Defined on every path; only the tier-2 geology branch fills it.
    vec4 captureWeights = vec4(0.0);
#endif
    if (materialTier() > 0.5) {
        float footprint = max(length(dx),length(dy));
        // Cliff triplanar weights use the stable smooth world normal, not the
        // per-pixel geometric normal or any camera-relative axis.
        Material m = geology(p,n,smoothN,dx,dy,footprint,coast);
#ifdef KYZEN_SSDM_CAPTURE
        if (materialTier() > 1.5)
            captureWeights = ssdmCaptureWeights(m.mask, smoothN, p, coast, length(fromEye));
#endif
        float cavityAO = 1.0;
        if (materialTier() > 1.5) {
            vec2 hGrad = vec2(dFdx(m.height), dFdy(m.height));
            n = bumpNormal(n,dx,dy,hGrad);
            // Cavity + slope AO: height-gradient crevices and steep faces
            // darken ambiently so ridges, cracks and strata pop with depth.
            float cavity = smoothstep(0.015,0.30,length(hGrad));
            float steepAO = smoothstep(0.06,0.45,1.0-n.y);
            // Footprint-gated: per-pixel height derivatives alias beyond
            // centimetre-scale footprints, so fade AO to neutral at range.
            float cavityNear = 1.0 - smoothstep(0.015,0.07,footprint);
            cavityAO = mix(1.0, clamp(1.0 - 0.30*cavity - 0.20*steepAO, 0.45, 1.0), cavityNear);
        }
        lit = naturalLight(m,n,normalize(-fromEye),daylight) * cavityAO;
        if (materialTier() > 1.5) {
            // Micro-glint snow sparkle: sparse world cells glint toward the
            // eye along the sun half-vector, fading with footprint distance.
            float snowMask = clamp(m.mask.y,0.0,1.0);
            if (snowMask > 0.02) {
                float cell = hash(floor(p.xz*140.0));
                float glint = smoothstep(0.9965,0.9995,cell);
                vec3 toEye = normalize(-fromEye);
                vec3 halfVec = normalize(toEye + view.sun.xyz);
                float spec = pow(max(dot(n,halfVec),0.0),64.0);
                float sparkleDist = 1.0 - smoothstep(0.01,0.06,footprint);
                lit += sunDirect()*daylight*snowMask*glint*spec*2.2*sparkleDist;
            }
        }
    } else {
        vec3 base = basicMaterial(n,p.y,coast);
        float shore = weatherShoreMask(coast,p.y,seaLevel);
        float winter = weatherSnowCover(p,n,shore);
        base = mix(base,weatherSnowColor(),winter);
        float altitude = 0.0;
        if (p.y > altitudeSnowFloor) {
            BiomeZone zone = worldBiomeZone(worldXZ,view.world.x);
            float snowline = altitudeSnowline(zone.primary,zone.secondary,zone.overlap);
            altitude = altitudeSnowCover(p.y,snowline)*smoothstep(0.60,0.85,n.y);
        }
        float cover = max(winter,altitude);
        ContactFootprint footprint = contactSnowFootprint(p.xz,p.y,cover,altitude);
        base *= footprint.tone;
        float wet = weatherWetness()*(1.0-cover);
        base *= mix(1.0,0.86,wet);
        lit = base * (0.065 + 0.445 * sunDaylight() + 0.65 * sunDirect() * daylight * max(dot(n,view.sun.xyz),0.0));
        if (wet > 0.0) {
            vec3 toEye = normalize(-fromEye);
            vec3 halfVec = normalize(toEye+view.sun.xyz);
            float gloss = pow(max(dot(n,halfVec),0.0),48.0);
            lit += sunDirect()*daylight*wet*gloss*0.12;
        }
    }
    color = vec4(toneMap(applyHaze(lit, fromEye)), 1.0);
#ifdef KYZEN_SSDM_CAPTURE
    ssdmWeights = captureWeights;
#endif
}
