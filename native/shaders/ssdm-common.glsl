// Shared SSDM reconstruction helpers. Include after view.glsl.
// Reverse-Z: project() emits clip.z = view.forward.w (near) and
// clip.w = forward depth, so the attachment stores near/forwardDepth
// (1 at near, 0 at far/cleared sky). Exact inverse:
//   forwardDepth = view.forward.w / z
//   ndc = (texel+0.5)*2/extent - 1 (both axes; texel(0,0) is top-left,
//   NDC(-1,-1), positive viewport height, so +texel-y goes down-screen
//   and the up term below is subtracted -- the mirrored formula).
//   fromEye = forwardDepth*(forward.xyz + ndc.x/right.w*right.xyz
//                          - ndc.y/up.w*up.xyz)
// The ray is unnormalized: dot(fromEye,forward.xyz)==forwardDepth.
#include "ssdm-range.glsl"
#ifndef SSDM_COMMON_GLSL
#define SSDM_COMMON_GLSL

// Identical loop on host and shader (2px minimum step, 220k cell budget):
// increment step while ceil(w/step)*ceil(h/step) > 220000. This is what
// lets the host size its strip draw with no step uniform in View.
int ssdmGridStep(ivec2 extent) {
    int step = 2;
    if (extent.x <= 0 || extent.y <= 0) return step;
    while (step < 4096) {
        float cells = float((extent.x + step - 1) / step)
                    * float((extent.y + step - 1) / step);
        if (cells <= 220000.0) break;
        ++step;
    }
    return step;
}

bool ssdmDepthValid(float z, float forwardDepth) {
    return z > 0.0 && forwardDepth > view.forward.w * 0.5
        && forwardDepth < 1.0e6;
}

float ssdmForwardDepth(float z) {
    return z > 0.0 ? view.forward.w / z : 1.0e30;
}

vec3 ssdmRay(ivec2 px, ivec2 extent) {
    vec2 ndc = (vec2(px) + 0.5) * 2.0 / vec2(max(extent, ivec2(1))) - 1.0;
    return view.forward.xyz
         + ndc.x / view.right.w * view.right.xyz
         - ndc.y / view.up.w * view.up.xyz;
}

vec3 ssdmWorldFromDepth(ivec2 px, ivec2 extent, float z) {
    return view.eye.xyz + ssdmRay(px, extent) * ssdmForwardDepth(z);
}

// World size of one texel on a front-facing plane, before the grazing
// amplification the caller applies with its estimated normal.
float ssdmTexelWorld(ivec2 extent, float forwardDepth) {
    vec2 e = vec2(max(extent, ivec2(1)));
    float sx = forwardDepth * 2.0 / (e.x * max(view.right.w, 1e-4));
    float sy = forwardDepth * 2.0 / (e.y * max(view.up.w, 1e-4));
    return max(sx, sy);
}

// Quantitative depth continuity: neighbours on the same surface differ by
// at most a few texel footprints (more allowed at grazing angles, where
// the caller passes an already-amplified footprint) plus a small absolute
// term for very close ground. Anything beyond is a silhouette, shore or
// layer break and must not contribute normals or bridges.
bool ssdmSameSurface(float a, float b, float footprint) {
    if (!(a > 0.0) || !(b > 0.0) || a >= 1.0e29 || b >= 1.0e29) return false;
    float tol = 0.25 + 4.0 * max(footprint, 0.0) + 0.05 * min(a, b);
    return abs(b - a) <= tol;
}

vec3 ssdmNormOr(vec3 v, vec3 fallback) {
    float l = length(v);
    return l > 1e-6 ? v / l : fallback;
}

int ssdmDominant(vec4 w) {
    int m = 0;
    if (w.y > w[m]) m = 1;
    if (w.z > w[m]) m = 2;
    if (w.w > w[m]) m = 3;
    return m;
}

#endif
