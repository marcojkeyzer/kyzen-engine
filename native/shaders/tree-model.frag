#version 460
#extension GL_GOOGLE_include_directive : require
#include "view.glsl"
#include "weather-cover.glsl"
#include "wind.glsl"
#include "forest-field.glsl"
#include "world-noise.glsl"
#include "biome.glsl"
#include "tone-map.glsl"
layout(location=0) in vec3 fromEye;
layout(location=1) in vec3 surfaceNormal;
layout(location=2) in vec3 photoUV;
layout(location=3) flat in float kind;
layout(location=4) flat in vec4 haze;
layout(location=5) flat in vec3 tint;
layout(location=6) flat in float needleFlag;
layout(location=7) in vec3 vColor;
layout(location=0) out vec4 color;
// Two arrays (Vulkan 2D_ARRAY needs one extent/mip count per image):
// binding=1 is 256x256/9 for bark + true-colour ground plants (kind 0/2,
// layer is the array-local index); binding=2 is 512x512/10 for
// grayscale foliage (kind 1).
layout(set=1,binding=1) uniform sampler2DArray modelPhotos;
layout(set=1,binding=2) uniform sampler2DArray modelPhotosHi;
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
    vec4 tex = kind > 0.5 && kind < 1.5
        ? texture(modelPhotosHi, photoUV)
        : texture(modelPhotos, photoUV);
    bool foliage = kind > 0.5;
    if (foliage) {
        // fwidth-stabilised alpha cutout: widen the discard band where
        // the alpha gradient is steep (minified/distant cards).
        float cutoff = clamp(0.45 - 0.35 * fwidth(tex.a), 0.10, 0.45);
        if (tex.a < cutoff) discard;
    }
    vec3 n = normalize(surfaceNormal);
    if (!gl_FrontFacing) n = -n;
    vec3 p = fromEye + view.eye.xyz;
    // kind (baked from decoded saturation, not a layer-index test):
    // 1 = grayscale scans -- the per-instance tint carries the palette
    // albedo and its luminance modulates it; 2 = true-colour scans
    // tinted by a near-white multiplier. COLOR_0 is preserved only as a
    // *bounded* chromaticity/luminance gain: the previous wide
    // vColor/avg clamp (0.2..2.5) let saturated painted vertex colours
    // multiply the brown bark base into tomato red (R/G up to ~12) and
    // the biome tint into lime sports-green. Each material below now
    // bounds its own chroma, so per-vertex variation survives muted.
    float lum = dot(tex.rgb, vec3(0.3333333));
    float vLum = dot(vColor, vec3(0.3333333));
    // Normalised COLOR_0 chromaticity (mean 1) and a narrow luminance
    // gain around it; black/white vertex colours stay near-neutral.
    vec3 vChroma = vColor / max(vLum, 1e-4);
    float vLumGain = clamp(0.84 + 0.32 * vLum, 0.80, 1.16);
    vec3 base;
    if (kind > 1.5) {
        // True-colour scans: keep the texture's own hue intact, tint by
        // the near-white instance tint, and only nudge with a heavily
        // desaturated COLOR_0 so flowers/ground plants stay natural.
        vec3 vGain = clamp(mix(vec3(1.0), vChroma, 0.35), 0.70, 1.30);
        base = tex.rgb * tint * vGain;
    } else if (foliage) {
        // Desaturate the biome tint toward its own luminance first
        // (broadleaf G/R ~1.85 -> ~1.5), then blend in bounded mixes of
        // the scan's chromaticity and COLOR_0's, plus a narrow
        // luminance gain. Vivid and distinct per biome, never neon.
        float tintLum = dot(tint, vec3(0.3333333));
        float isNeedleLeaf = clamp(-needleFlag, 0.0, 1.0);
        // Broadleafs mute harder (their painted COLOR_0 runs lime);
        // needles keep more chroma/brightness so crowns stay readable.
        vec3 tintMuted = mix(vec3(tintLum), tint, mix(0.42, 0.62, isNeedleLeaf));
        vec3 vGain = clamp(mix(vec3(1.0), vChroma, mix(0.25, 0.38, isNeedleLeaf)), 0.62, 1.38);
        vec3 texChroma = tex.rgb / max(lum, 0.02);
        vec3 texGain = clamp(mix(vec3(1.0), texChroma, 0.45), 0.82, 1.18);
        base = tintMuted * (0.35 + 0.90 * lum) * vGain * texGain * vLumGain
             * mix(1.0, 1.18, isNeedleLeaf);
    } else {
        // Opaque bark: procedural dark/light contrast from the scan's
        // luminance (texture detail preserved), a restrained COLOR_0
        // luminance/chroma hint, and a mild tint-brightness carry-over.
        // Needles get warm brown (R/G <= ~1.4, so no red dominance);
        // broadleafs get cooler gray-brown/lichen (R/G ~1.15).
        float isNeedle = clamp(-needleFlag, 0.0, 1.0);
        vec3 barkDark = mix(vec3(0.038, 0.034, 0.027), vec3(0.050, 0.038, 0.026), isNeedle);
        vec3 barkLight = mix(vec3(0.175, 0.152, 0.116), vec3(0.185, 0.135, 0.085), isNeedle);
        float barkT = clamp(0.15 + 0.75 * lum, 0.0, 1.0);
        float tintGain = clamp(0.45 + 6.0 * dot(tint, vec3(0.3333333)), 0.70, 1.20);
        vec3 chromaHint = 1.0 + 0.18 * clamp(vChroma - 1.0, -0.35, 0.35);
        base = mix(barkDark, barkLight, barkT) * vLumGain * tintGain * chromaHint;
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
        // Sun-backlit translucency (subsurface): looking toward the sun
        // through a leaf card glows strongest, modulated by how much
        // the card faces away from the sun.
        float through = pow(clamp(dot(normalize(fromEye), view.sun.xyz), 0.0, 1.0), 3.0);
        lit += sunDirect() * base * through * 0.55 * clamp(-side + 0.55, 0.25, 1.0);
        lit = wetFoliageSheen(lit, n, normalize(-fromEye), weatherWetness(), snow);
    } else {
        float form = 0.45 + 0.48 * max(0.0, dot(n, view.sun.xyz));
        lit = base * form;
    }
    color = vec4(toneMap(mix(haze.rgb, lit, haze.a)), 1.0);
}
