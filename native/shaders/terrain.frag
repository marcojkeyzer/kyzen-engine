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
layout(constant_id=0) const bool oceanEnabled = false;
layout(early_fragment_tests) in;
layout(location=0) in vec3 fromEye;
layout(location=1) in vec2 worldXZ;
layout(location=2) in vec3 smoothNormal;
layout(location=4) in float surfaceLight;
layout(location=0) out vec4 color;

vec3 landMaterial(vec3 n, float y) {
    int biome = worldBiome(worldXZ, view.world.x);
    const vec3 grass[] = vec3[](vec3(0.105, 0.17, 0.049), vec3(0.22, 0.21, 0.075),
                              vec3(0.09, 0.20, 0.075), vec3(0.128, 0.17, 0.10));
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
    if (materialTier() > 0.5) {
        float footprint = max(length(dx),length(dy));
        // Cliff triplanar weights use the stable smooth world normal, not the
        // per-pixel geometric normal or any camera-relative axis.
        Material m = geology(p,n,smoothN,dx,dy,footprint,coast);
        if (materialTier() > 1.5) n = bumpNormal(n,dx,dy,vec2(dFdx(m.height),dFdy(m.height)));
        lit = naturalLight(m,n,normalize(-fromEye),daylight);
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
    color = vec4(applyHaze(lit, fromEye), 1.0);
}
