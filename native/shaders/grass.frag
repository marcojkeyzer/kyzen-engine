#version 460
#extension GL_GOOGLE_include_directive : require
#include "view.glsl"
#include "tone-map.glsl"
// No early_fragment_tests: the tapered silhouette below discards, and
// early tests would write blade depth for fragments that are then
// discarded, leaving phantom occluders in front of later water/weather.
layout(location=0) in vec3 tint;
layout(location=1) in vec3 worldPos;
// (u across the blade, t along it, per-blade seed, kind) from grass.vert.
// kind 1 is rock/twig/fern and keeps the plain faceted shading below.
layout(location=2) in vec4 vBlade;
layout(location=0) out vec4 color;
void main() {
    // Derivatives are only defined outside non-uniform control flow, so
    // take the footprint and the geometric normal up front, before the
    // kind branch and the taper discard below.
    float bladeUWidth = fwidth(vBlade.x);
    vec3 n = cross(dFdx(worldPos),dFdy(worldPos));
    float lengthN = length(n);
    n = lengthN > 1e-8 ? n/lengthN : vec3(0.0,1.0,0.0);
    if (!gl_FrontFacing) n = -n;
    vec3 albedo = tint;
    if (vBlade.w < 0.5) {
        float u = vBlade.x;
        float t = clamp(vBlade.y, 0.0, 1.0);
        float seed = vBlade.z;
        // Tapered silhouette: hold most of the width through the lower blade,
        // then narrow toward the tip. This carves a smooth curve into the
        // coarse triangles; the fwidth term keeps the edge from crawling at
        // distance. Snow follows the same blade shape.
        float prof = 1.0 - 0.38*smoothstep(0.30,0.80,t);
        prof *= 1.0 - 0.30*smoothstep(0.80,1.0,t);
        if (abs(u) > prof + bladeUWidth + 1e-5) discard;
        float xn = clamp(u/max(prof,1e-3), -1.0, 1.0);
        float axn = abs(xn);
        // Snow-covered tint is bright and near-grey, unlike any blade albedo;
        // damp the biology there so settled snow stays clean and visible.
        float luma0 = dot(tint, vec3(0.299,0.587,0.114));
        float snowLike = smoothstep(0.30,0.55,luma0);
        float bio = 1.0 - 0.75*snowLike;
        // Biology gradient: dark root and shaded sheath low down, a fresher
        // green mid-blade, and tips that run either greener or straw-pale
        // depending on the stable per-blade seed.
        float rootShade = mix(0.52,1.0,smoothstep(0.0,0.38,t));
        vec3 tipTint = mix(vec3(0.94,1.06,0.86), vec3(1.18,1.02,0.62),
                           smoothstep(0.62,0.92,fract(seed*7.31+0.17))*0.55);
        vec3 mod = vec3(rootShade) * mix(vec3(1.0), tipTint, smoothstep(0.45,1.0,t));
        // Pale midrib vein, darker edges.
        mod *= 1.0 + 0.10*exp(-xn*xn*6.0)*(1.0-0.5*t);
        mod *= 1.0 - 0.18*smoothstep(0.6,1.0,axn);
        // Fine longitudinal fibres, faded out by screen footprint so distant
        // blades average to a clean tone instead of moire.
        float foot = clamp(1.0 - bladeUWidth*30.0, 0.0, 1.0);
        float fibre = sin(xn*22.0 + seed*40.0 + sin(t*26.0 + seed*17.0)*0.8);
        mod *= 1.0 + 0.045*fibre*foot;
        albedo = mix(tint, tint*mod, bio);
        // Ease the flat saturation of the biome palettes a little.
        float luma = dot(albedo, vec3(0.299,0.587,0.114));
        albedo = mix(albedo, vec3(luma), 0.10*bio);
    }
    // The tapered blades carry real non-planar faces. A per-fragment
    // geometric normal (computed above, before any discard) adds a
    // restrained light/dark difference between those faces, so the tuft
    // reads as volume instead of a stack of flat cards.
    float sun = clamp(dot(n,view.sun.xyz),0.0,1.0);
    float shade = mix(0.86,1.12,0.5+0.5*sun);
    vec3 lit = albedo*shade;
    // Cool daylight fill so shaded blades keep a blue-green ambience rather
    // than flattening to their albedo.
    lit += albedo*vec3(0.05,0.065,0.09)*(0.25+0.75*sunDaylight());
    vec3 fromEye = worldPos - view.eye.xyz;
    float throughD = clamp(dot(normalize(fromEye),view.sun.xyz),0.0,1.0);
    float through = throughD*throughD*throughD;
    float wrap = clamp(0.5-0.5*dot(n,view.sun.xyz),0.0,1.0);
    lit += sunDirect()*albedo*through*(0.15+0.40*wrap);
    color = vec4(toneMap(applyHaze(lit, fromEye)),1.0);
}
