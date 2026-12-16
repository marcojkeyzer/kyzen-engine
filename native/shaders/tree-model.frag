#version 460
#extension GL_GOOGLE_include_directive : require
#include "view.glsl"
#include "weather-cover.glsl"
#include "wind.glsl"
#include "forest-field.glsl"
#include "world-noise.glsl"
#include "biome.glsl"
layout(location=0) in vec3 fromEye;
layout(location=1) in vec3 surfaceNormal;
layout(location=2) in vec3 photoUV;
layout(location=3) flat in float kind;
layout(location=4) flat in vec4 haze;
layout(location=5) flat in vec3 tint;
layout(location=6) flat in float needleFlag;
layout(location=0) out vec4 color;
layout(set=1,binding=1) uniform sampler2DArray modelPhotos;
float treeSnow(vec3 p, vec3 n, float verticalShare) {
    float snow = weatherSnowCover(p, n);
    if (p.y > altitudeSnowFloor) {
        BiomeZone zone = worldBiomeZone(p.xz, view.world.x);
        float snowline = altitudeSnowline(zone.primary, zone.secondary, zone.overlap);
        snow = max(snow, altitudeSnowSurface(p.y, snowline, n, verticalShare));
    }
    return snow;
}
vec3 wetFoliageSheen(vec3 lit, vec3 n, vec3 toEye, float wet, float snow) {
    float coat = wet * (1.0 - clamp(snow, 0.0, 1.0));
    if (coat <= 0.0) return lit;
    vec3 halfVec = normalize(toEye + view.sun.xyz);
    float gloss = pow(max(dot(n, halfVec), 0.0), 42.0);
    float rim = pow(1.0 - clamp(dot(n, toEye), 0.0, 1.0), 4.0);
    return lit + sunDirect() * coat * (0.17 * gloss + 0.018 * rim);
}
void main() {
    vec4 tex = texture(modelPhotos, photoUV);
    bool foliage = kind > 0.5;
    if (foliage) {
        if (tex.a < 0.45) discard;
    }
    vec3 n = normalize(surfaceNormal);
    if (!gl_FrontFacing) n = -n;
    vec3 p = fromEye + view.eye.xyz;
    // Tree/shrub texture layers are grayscale scans (colour lived in the
    // source vertex colours, which the bake drops); the per-instance tint
    // carries the procedural palette albedo, so luminance modulates it.
    // Ground-plant layers (>= 13) are true-colour scans tinted by a
    // near-white multiplier instead.
    float lum = dot(tex.rgb, vec3(0.3333333));
    bool colorTex = photoUV.z > 12.5;
    vec3 base;
    if (colorTex) {
        base = tex.rgb * tint;
    } else if (foliage) {
        base = tint * (0.35 + 0.90 * lum);
    } else {
        float barkScale = clamp(dot(tint, vec3(0.3333333)) * 5.5, 0.06, 0.65);
        base = vec3(0.104, 0.073, 0.041) * 1.9 * barkScale * (0.35 + 0.90 * lum);
    }
    float snow = 0.0;
    if (foliage) {
        snow = treeSnow(p, n, 0.30);
        snow = max(snow, weatherSnowCover(p, n) * 0.85);
        base = mix(base, weatherSnowColor(), clamp(snow, 0.0, 1.0) * 0.85);
    }
    vec3 lit;
    if (foliage) {
        float side = dot(n, view.sun.xyz);
        float light = 0.46 + 0.57 * abs(side);
        lit = base * light;
        lit += 0.27 * max(0.0, -side) * sunDirect() * base;
        lit = wetFoliageSheen(lit, n, normalize(-fromEye), weatherWetness(), snow);
    } else {
        float form = 0.45 + 0.48 * max(0.0, dot(n, view.sun.xyz));
        lit = base * form;
    }
    color = vec4(mix(haze.rgb, lit, haze.a), 1.0);
}
