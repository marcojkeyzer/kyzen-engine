#version 460
#extension GL_GOOGLE_include_directive : require
#include "view.glsl"
#include "ssdm-common.glsl"
// Set 3: binding 0 captured terrain colour, binding 1 material weights,
// binding 2 reverse-Z depth. All nearest/clamp on the host; colour is
// filtered manually below (safe bilinear over depth-continuous texels)
// because the host sampler is nearest-only.
//
// Depth policy: GREATER against the copy-pass depth, depth writes ON,
// and NO early_fragment_tests -- this shader discards on validation
// failure, and early tests would let those fragments write depth
// before discarding. gl_FragDepth is deliberately NOT written: the
// hardware-interpolated clip depth of project() is already the exact
// reverse-Z of the displaced point (clip.z = near, clip.w = forward
// depth, perspective-interpolated), so an explicit write only buys
// cost and disables early-z. (The copy pass still needs its explicit
// write -- it reconstructs depth from a texture, not from geometry.)
//
// This stage never evaluates ssdmReliefAt: displacement, smooth relief
// normal and material cues are interpolated from the vertex stage.
// The derivative (flat triangle) normal is used only as a restrained
// complement, faded out with footprint and almost entirely for snow,
// where geometric faceting was the visible defect.
layout(set=3, binding=0) uniform sampler2D uColor;
layout(set=3, binding=1) uniform sampler2D uWeights;
layout(set=3, binding=2) uniform sampler2D uDepth;

layout(location=0) in vec3 vBaseRel;
layout(location=1) in vec3 vDispRel;
layout(location=2) in vec3 vBaseN;
layout(location=3) in vec4 vWeights;
layout(location=4) in vec2 vTexel;
layout(location=5) in float vHeight;
layout(location=6) in float vFoot;
layout(location=7) in vec2 vValidRange;
layout(location=8) in vec3 vReliefN;
layout(location=9) in vec4 vCueA;
layout(location=10) in vec4 vCueB;
layout(location=0) out vec4 color;

void main() {
    // Derivatives first, in uniform control flow, before any discard:
    // dFdx/dFdy must never be evaluated after a fragment-divergent
    // discard. Camera-relative positions differentiate identically.
    vec3 dpdx = dFdx(vDispRel);
    vec3 dpdy = dFdy(vDispRel);
    vec3 macroN = ssdmNormOr(vBaseN, vec3(0.0, 1.0, 0.0));
    vec3 geo = cross(dpdx, dpdy);
    vec3 geoN = dot(geo, geo) > 1e-14 ? normalize(geo) : macroN;
    if (dot(geoN, macroN) < 0.0) geoN = -geoN;

    // Cheap interpolated gates before any texture fetch.
    if (vValidRange.x < 0.5 || vValidRange.y <= 0.001 || !(vHeight > 0.0035)) discard;

    ivec2 extent = max(textureSize(uDepth, 0), ivec2(1));
    ivec2 srcPx = clamp(ivec2(floor(vTexel)), ivec2(0), extent - 1);
    float srcZ = texelFetch(uDepth, srcPx, 0).r;
    float srcFd = ssdmForwardDepth(srcZ);
    if (!ssdmDepthValid(srcZ, srcFd)) discard;
    vec3 srcBaseRel = ssdmRay(srcPx, extent) * srcFd;
    vec4 srcW = max(texelFetch(uWeights, srcPx, 0), vec4(0.0));
    float srcSum = dot(srcW, vec4(1.0));
    if (srcSum < 0.003) discard;

    float foot = max(vFoot, 0.002);
    // Quantitative continuity (no relief re-evaluation): the
    // interpolated undisplaced point must still be this texel's
    // surface, the interpolated displacement must be consistent with
    // the interpolated (once range-faded) vertex height, and the
    // captured weights must match the interpolated vertex weights.
    // Tolerances scale with the grazing-amplified footprint so genuine
    // surface rejects jumps without speckled holes at glancing angles.
    float interpFd = dot(vBaseRel, view.forward.xyz);
    if (length(vBaseRel - srcBaseRel) > 0.10 + 1.75 * foot) discard;
    if (abs(srcFd - interpFd) > max(max(0.30, 0.07 * srcFd), 1.75 * foot)) discard;
    vec3 interpDisp = vDispRel - vBaseRel;
    float dispLen = length(interpDisp);
    if (dispLen > vHeight + 0.09 + 0.85 * foot) discard;
    if (dispLen < vHeight * 0.35 - 0.05 - 0.5 * foot) discard;
    vec4 ivw = max(vWeights, vec4(0.0));
    vec3 wdiff = abs(srcW - ivw).xyz;
    float wdiffMax = max(max(wdiff.x, wdiff.y), max(wdiff.z, abs(srcW.w - ivw.w)));
    if (wdiffMax > 0.50) discard;
    float srcMax = max(srcW.x, max(srcW.y, max(srcW.z, srcW.w)));
    float intMax = max(ivw.x, max(ivw.y, max(ivw.z, ivw.w)));
    if (srcMax > 0.55 && intMax > 0.55 && ssdmDominant(srcW) != ssdmDominant(ivw)) discard;

    // Destination check: if the captured surface at this pixel is
    // clearly in front of the displaced point, an occluder owns the
    // pixel (the GREATER test would also reject it; saying so here
    // keeps the decision independent of copy-pass ordering). Sky
    // destinations are allowed -- tips legitimately extend the
    // silhouette -- but only within the tolerances proven above.
    ivec2 dstPx = clamp(ivec2(gl_FragCoord.xy), ivec2(0), extent - 1);
    float dstZ = texelFetch(uDepth, dstPx, 0).r;
    float dispFd = dot(vDispRel, view.forward.xyz);
    if (!(dispFd > 0.0)) discard;
    if (dstZ > 0.0) {
        float dstFd = ssdmForwardDepth(dstZ);
        if (dstFd < dispFd - max(max(0.18, 1.2 * foot), 0.8 * vHeight)) discard;
    }

    // Safe subpixel colour: manual bilinear over the four texels
    // around the interpolated source position, skipping any texel
    // that is not depth-continuous with the source texel (silhouette
    // neighbours fall back to nearest). This removes the texel
    // staircasing nearest reprojection showed on grazing snow while
    // never bleeding colour across a depth break.
    vec2 tc = vTexel - 0.5;
    ivec2 i0 = ivec2(floor(tc));
    vec2 fr = tc - vec2(i0);
    ivec2 c00 = clamp(i0, ivec2(0), extent - 1);
    ivec2 c10 = clamp(i0 + ivec2(1, 0), ivec2(0), extent - 1);
    ivec2 c01 = clamp(i0 + ivec2(0, 1), ivec2(0), extent - 1);
    ivec2 c11 = clamp(i0 + ivec2(1, 1), ivec2(0), extent - 1);
    float b00 = (1.0 - fr.x) * (1.0 - fr.y);
    float b10 = fr.x * (1.0 - fr.y);
    float b01 = (1.0 - fr.x) * fr.y;
    float b11 = fr.x * fr.y;
    if (!ssdmSameSurface(srcFd, ssdmForwardDepth(texelFetch(uDepth, c10, 0).r), foot)) b10 = 0.0;
    if (!ssdmSameSurface(srcFd, ssdmForwardDepth(texelFetch(uDepth, c01, 0).r), foot)) b01 = 0.0;
    if (!ssdmSameSurface(srcFd, ssdmForwardDepth(texelFetch(uDepth, c11, 0).r), foot)) b11 = 0.0;
    float bsum = b00 + b10 + b01 + b11;
    vec3 captured;
    if (bsum > 0.35) {
        captured = (texelFetch(uColor, c00, 0).rgb * b00
                  + texelFetch(uColor, c10, 0).rgb * b10
                  + texelFetch(uColor, c01, 0).rgb * b01
                  + texelFetch(uColor, c11, 0).rgb * b11) / bsum;
    } else {
        captured = texelFetch(uColor, srcPx, 0).rgb;
    }

    // Shading: modulate captured colour (already lit/hazed/ACES into
    // the sRGB attachment, sampled back to the same linear-display
    // values) by the displaced-vs-base differential only. No second
    // haze or tonemap. Material weights and cues are the smoothly
    // interpolated vertex values -- no hard texel edges, no relief
    // re-evaluation, no wind gust re-evaluation.
    vec4 nw4 = ivw / max(dot(ivw, vec4(1.0)), 1e-4);
    float detailF = vCueB.w;
    vec3 shadeN = ssdmNormOr(mix(vReliefN, macroN, 0.15), macroN);
    float geoW = (0.22 * nw4.x + 0.30 * nw4.z + 0.22 * nw4.w + 0.05 * nw4.y)
               * (1.0 - smoothstep(0.03, 0.14, foot));
    shadeN = ssdmNormOr(mix(shadeN, geoN, clamp(geoW, 0.0, 0.35)), shadeN);
    float dl = clamp(max(dot(shadeN, view.sun.xyz), 0.0)
                   - max(dot(macroN, view.sun.xyz), 0.0), -1.0, 1.0);
    float ambD = clamp((shadeN.y - macroN.y) * 0.5, -1.0, 1.0);

    float gTint = mix(0.86, 1.14, vCueA.x) * (1.0 + 0.32 * dl + 0.08 * ambD)
                + (vCueA.y - 0.5) * 0.18 * detailF;
    vec3 grassTint = vec3(gTint) * mix(vec3(0.95, 0.99, 0.91),
                                       vec3(1.04, 1.08, 0.96), vCueA.x);
    // Packed snow reads denser/cooler than fresh drifts: press darkens
    // and cools the tint, the rim brightens slightly. (The captured
    // base colour already carries the terrain pass's own boot shading;
    // this adds the displaced-layer differential only.)
    vec3 snowTintV = vec3(clamp(1.0 + 0.30 * dl + 0.05 * ambD, 0.78, 1.16))
                   * vec3(1.0 - 0.10 * vCueA.z, 1.0 - 0.05 * vCueA.z, 1.0 + 0.02 * vCueA.z)
                   * (1.0 - 0.18 * vCueA.z) * (1.0 + 0.06 * vCueA.w);
    float stoneTint = clamp(1.0 + 0.42 * dl + 0.07 * ambD
                          + (vCueB.x - 0.5) * 0.14 * detailF, 0.70, 1.22);
    float dirtTint = clamp((1.0 + 0.34 * dl + 0.05 * ambD
                          + (vCueB.y - 0.5) * 0.16 * detailF)
                         * (1.0 - 0.20 * vCueB.z), 0.66, 1.18);

    vec3 tint = grassTint * nw4.x + snowTintV * nw4.y
              + vec3(stoneTint) * nw4.z + vec3(dirtTint) * nw4.w;
    tint = clamp(tint, vec3(0.60), vec3(1.26));
    float reliefAlpha = smoothstep(0.003, 0.030, vHeight);
    vec3 col = captured * mix(vec3(1.0), tint, reliefAlpha);

    // No gl_FragDepth: hardware clip-depth interpolation is exact (see
    // header). Depth writes stay ON so later passes occlude correctly.
    color = vec4(clamp(col, vec3(0.0), vec3(1.0)), 1.0);
}
