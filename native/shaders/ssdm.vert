#version 460
#extension GL_GOOGLE_include_directive : require
#include "view.glsl"
#include "world-noise.glsl"
#include "wind.glsl"
#include "contact-trail.glsl"
#include "ssdm-common.glsl"
#include "ssdm-relief.glsl"
// Set 3 (SSDM only): binding 1 material weights (vertex+fragment), binding 2
// reverse-Z depth (vertex+fragment). Binding 0 captured colour is
// fragment-only and deliberately not declared in the vertex stage.
layout(set=3, binding=1) uniform sampler2D uWeights;
layout(set=3, binding=2) uniform sampler2D uDepth;

// One TRIANGLE_STRIP row-pair per instance, no vertex/index buffers:
//   col = gl_VertexIndex / 2, row = gl_InstanceIndex + gl_VertexIndex % 2.
// The host draws 2*(ceil((w-1)/step)+1) vertices for ceil((h-1)/step)
// instances, with step from the shared ssdmGridStep loop.
//
// Varyings are camera-relative (fromEye) to keep interpolation precision
// independent of world origin; world p = eye + fromEye is formed only
// where procedural relief needs it. vReliefN/vCueA/vCueB carry the
// smooth normal and material cues the fragment stage shades with, so
// the fragment stage never re-evaluates relief.
layout(location=0) out vec3 vBaseRel;   // undisplaced point, fromEye
layout(location=1) out vec3 vDispRel;   // displaced point, fromEye
layout(location=2) out vec3 vBaseN;     // neighbouring-texel world normal
layout(location=3) out vec4 vWeights;   // captured (grass, snow, stone, dirt)
layout(location=4) out vec2 vTexel;     // texel-centre coords of this vertex
layout(location=5) out float vHeight;   // range-faded lift magnitude (m), the ONE fade
layout(location=6) out float vFoot;     // grid-cell footprint on the surface (m)
layout(location=7) out vec2 vValidRange; // x: valid surface, y: range weight
layout(location=8) out vec3 vReliefN;   // smooth relief gradient normal
layout(location=9) out vec4 vCueA;      // grassTip, grassStrand, snowPress, snowRim
layout(location=10) out vec4 vCueB;     // stoneFrac, dirtGran, bootPress, detail

float depthAt(ivec2 px) { return texelFetch(uDepth, px, 0).r; }

void main() {
    ivec2 extent = textureSize(uDepth, 0);
    extent = max(extent, ivec2(1));
    int step = ssdmGridStep(extent);
    int col = gl_VertexIndex / 2;
    int sub = gl_VertexIndex % 2;
    ivec2 px = ivec2(min(col * step, extent.x - 1),
                     min((gl_InstanceIndex + sub) * step, extent.y - 1));

    // --- Early gate, before any neighbour fetches or relief noise ---
    // Depth, weights and the smooth range weight decide activity first.
    // Inactive vertices (sky, beyond far range, unclassified texels)
    // skip the four neighbour depth fetches and all relief work, and
    // stay exactly on their own ray: undisplaced at their captured
    // point when valid, parked at the far range edge when sky (NDC is
    // scale-invariant along a ray, so strips stay in-cell on screen
    // and the fragment stage rejects the bridge quantitatively).
    float z = depthAt(px);
    float fd = ssdmForwardDepth(z);
    bool ok = ssdmDepthValid(z, fd);
    vec3 ray = ssdmRay(px, extent);          // dot(ray,forward.xyz)==1
    vec4 weights = texelFetch(uWeights, px, 0);
    float wsum = dot(max(weights, vec4(0.0)), vec4(1.0));
    // eyeDist = |fromEye| = fd * |ray| (ray is forward-normalized).
    float eyeDist = fd * length(ray);
    float rangeW = ok ? ssdmRangeWeight(eyeDist) : 0.0;
    bool live = ok && rangeW > 0.001 && wsum > 0.001;
    if (!ok) weights = vec4(0.0);

    vec3 baseRel = ray * min(fd, 1.0e5);
    vec3 base = view.eye.xyz + baseRel;

    vec3 n = vec3(0.0, 1.0, 0.0);
    float texelWorld = ssdmTexelWorld(extent, ok ? fd : ssdmRangeFar);
    float foot0 = texelWorld * float(step);
    float foot = clamp(foot0, 0.002, 2.0);
    vec3 dispRel = baseRel;
    float height = 0.0;
    vec3 reliefN = n;
    vec4 cueA = vec4(0.0, 0.5, 0.0, 0.0);
    vec4 cueB = vec4(0.5, 0.5, 0.0, 0.0);

    if (live) {
        // Base normal from one-sided differences over *continuous*
        // neighbours only: an invalid or depth-jumping neighbour
        // contributes nothing, so the normal can never smear across a
        // silhouette or shore break. Neighbour world points are formed
        // only for neighbours that passed the continuity test.
        ivec2 last = extent - 1;
        ivec2 l = max(px - ivec2(1, 0), ivec2(0));
        ivec2 r = min(px + ivec2(1, 0), last);
        ivec2 d = max(px - ivec2(0, 1), ivec2(0));
        ivec2 u = min(px + ivec2(0, 1), last);
        float zl = depthAt(l), zr = depthAt(r);
        float zd = depthAt(d), zu = depthAt(u);
        float fdl = ssdmForwardDepth(zl);
        float fdr = ssdmForwardDepth(zr);
        float fdd = ssdmForwardDepth(zd);
        float fdu = ssdmForwardDepth(zu);
        bool lok = l.x != px.x && ssdmSameSurface(fd, fdl, foot0);
        bool rok = r.x != px.x && ssdmSameSurface(fd, fdr, foot0);
        bool dok = d.y != px.y && ssdmSameSurface(fd, fdd, foot0);
        bool uok = u.y != px.y && ssdmSameSurface(fd, fdu, foot0);
        vec3 dxv = vec3(0.0);
        vec3 dyv = vec3(0.0);
        if (rok || lok) {
            vec3 pr = rok ? ssdmWorldFromDepth(r, extent, zr) : base;
            vec3 pl = lok ? ssdmWorldFromDepth(l, extent, zl) : base;
            dxv = rok && lok ? pr - pl : (rok ? pr - base : base - pl);
        }
        if (dok || uok) {
            vec3 pd = dok ? ssdmWorldFromDepth(d, extent, zd) : base;
            vec3 pu = uok ? ssdmWorldFromDepth(u, extent, zu) : base;
            dyv = dok && uok ? pd - pu : (dok ? pd - base : base - pu);
        }
        vec3 cn = cross(dxv, dyv);
        if (dot(cn, cn) > 1e-18) {
            n = normalize(cn);
            if (dot(n, ray) > 0.0) n = -n;
        }
        float grazing = clamp(abs(dot(n, ssdmNormOr(ray, vec3(0.0, 0.0, 1.0)))), 0.22, 1.0);
        foot = clamp(foot0 / grazing, 0.002, 2.0);

        // The one and only range fade: relief displacement and height
        // are scaled by rangeW here, exactly once (capture is binary).
        SsdmRelief rel = ssdmReliefAt(base, n, weights, foot);
        dispRel = baseRel + rel.disp * rangeW;
        height = rel.height * rangeW;
        reliefN = rel.reliefN;
        cueA = vec4(rel.grassTip, rel.grassStrand, rel.snowPress, rel.snowRim);
        cueB = vec4(rel.stoneFrac, rel.dirtGran, rel.bootPress, rel.detail);
    } else if (!ok) {
        // Sky/background: park on its own ray at the range edge.
        dispRel = ray * ssdmRangeFar;
        baseRel = dispRel;
        base = view.eye.xyz + baseRel;
    }
    // Valid-but-inactive (far/unclassified): dispRel == baseRel already.

    vBaseRel = baseRel;
    vDispRel = dispRel;
    vBaseN = n;
    vWeights = weights;
    vTexel = vec2(px) + 0.5;
    vHeight = height;
    vFoot = foot;
    vValidRange = vec2(ok ? 1.0 : 0.0, rangeW);
    vReliefN = reliefN;
    vCueA = cueA;
    vCueB = cueB;
    gl_Position = project(dispRel);
}
