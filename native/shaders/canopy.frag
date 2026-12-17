#version 460
#extension GL_GOOGLE_include_directive : require
#include "view.glsl"
#include "weather-cover.glsl"
#include "forest-field.glsl"
#include "world-noise.glsl"
#include "biome.glsl"
#include "ocean-field.glsl"
#include "cloud.glsl"
#include "tone-map.glsl"
layout(constant_id=0) const bool oceanEnabled = false;
layout(location=0) in vec3 fromEye;
layout(location=1) in vec2 worldXZ;
layout(location=2) in vec3 smoothNormal;
layout(location=3) in vec2 canopyData;
layout(location=0) out vec4 color;

// Overhead crown envelopes: small overlapping lobes where a crown is still
// resolved, then a continuous grove tone when the pixel footprint spans it.
vec3 crownRelief(vec2 p, uint seed, float footprint) {
    vec2 q = p/11.0;
    ivec2 base = ivec2(floor(q-0.5));
    vec2 nearest = vec2(2.0);
    float radius = .5, best = 8.0, species = .5;
    for (int j=0;j<2;++j) for (int i=0;i<2;++i) {
        ivec2 c = base + ivec2(i,j);
        vec2 jitter = vec2(groveHash(c,seed+231u),groveHash(c,seed+617u));
        vec2 delta = q-vec2(c)-mix(vec2(.22),vec2(.78),jitter);
        float d = dot(delta,delta);
        if (d < best) { best = d; nearest = delta; radius = .53 + .23*jitter.y; species = groveHash(c,seed+889u); }
    }
    float taper = 1.0-min(1.0,footprint/12.0);
    float r = sqrt(best)/radius;
    float bump = sqrt(max(0.0,1.0-r*r));
    vec3 n = normalize(vec3(nearest.x,max(.1,bump*radius),nearest.y));
    float lit = mix(1.0,.76+.28*bump+.30*max(0.0,dot(n,view.sun.xyz)),taper);
    return vec3(clamp(r,0.0,1.0),lit,species);
}
void main() {
    float d = length(fromEye.xz);
    float footprint = max(length(dFdx(fromEye)),length(dFdy(fromEye)));
    bool overhead = view.eye.y >= 1800.0;
    float full = distantCrowns() ? groveEndDistance() : forestCardEnd;
    float start = distantCrowns() ? groveFadeDistance(full) : forestFadeStart;
    if ((!overhead && d <= start) || d >= forestHorizon || canopyData.y > 605.0) discard;
    vec3 groundN = normalize(vec3(-smoothNormal.x,1.0,-smoothNormal.y));
    float coast = oceanEnabled ? oceanCoast(worldXZ,uint(view.world.x)) : 1e6;
    float habitat = forestHabitat(canopyData.y,groundN.y,coast);
    if (habitat <= 0.0) discard;
    vec2 grove = groveField(worldXZ);
    float cover = groveCoverage(grove.x,worldXZ)*habitat;
    cover *= (overhead ? 1.0 : smoothstep(start,full,d)) * (1.0-smoothstep(9680.0,forestHorizon,d));
    if (cover < .10) discard;
    uint seed = uint(view.world.x);
    float macro = groveNoise(worldXZ,seed+723u,27.0);
    float local = groveLocal(grove);
    float group = macro, relief = 1.0, species = .5;
    if (footprint < 12.0) {
        vec3 crown = crownRelief(worldXZ,seed,footprint);
        species = crown.z;
        group = mix(crown.x,macro,smoothstep(3.0,12.0,footprint));
        relief = crown.y;
    }
    // At sub-crown footprints the broad/local stand boundaries, not the
    // 27 m dither, decide where pockets open into real gaps.
    group = mix(group,mix(group,grove.x,.36),smoothstep(8.0,52.0,footprint));
    // High coverage stays continuous at a distance. At a clearing edge
    // individual crown outlines, rather than arbitrary noise, make the gaps.
    if (cover < mix(.10,.66,group)) discard;
    float age = forestAge(grove,macro);
    float mottled = (.68+.56*macro)*relief*mix(.92,1.08,age);
    BiomeZone zone = worldBiomeZone(worldXZ,view.world.x);
    float height = canopyData.y;
    // The same stand composition used by placement also mixes the far
    // palette, so conifer pockets do not collapse into a monochrome canopy.
    float conifer = mix(coniferShare(zone.primary,grove.y,local,height),
        coniferShare(zone.secondary,grove.y,local,height),zone.overlap);
    vec3 mean = mix(forestPalette(zone.primary,height,conifer),
        forestPalette(zone.secondary,height,conifer),zone.overlap);
    bool needle = species < conifer || height > 360.0;
    vec3 palette = mix(mean,treePalette(zone.primary,needle),.78*(1.0-smoothstep(3.0,12.0,footprint)));
    palette *= mix(.92,1.07,age);
    vec3 p = fromEye + view.eye.xyz;
    float facing = max(0.0,dot(groundN,view.sun.xyz));
    float light = (.08 + sunDaylight()*(.45+.47*cloudSunlight(p)))*(.58+.40*facing)
        * mix(1.03,.95,conifer);
    palette *= mix(vec3(.94,.99,1.04),vec3(1.03,1.01,.96),smoothstep(-.1,.6,facing));
    // The zone is already decoded above for the palette, so altitude snow adds
    // no new biome samples. Use the crown surface height and the terrain-facing
    // normal: snowy ground and snow-covered canopy share one snowline.
    float snow = weatherSnowCover(p,groundN);
    if (p.y > altitudeSnowFloor) {
        float snowline = altitudeSnowline(zone.primary,zone.secondary,zone.overlap);
        // Conifer spires shed most altitude frost from their near-vertical
        // branch faces; only exposed tops keep the shared snowline response.
        float altitude = altitudeSnowSurface(p.y,snowline,groundN,0.24)
            * mix(.55,.10,conifer);
        snow = max(snow,altitude);
    }
    palette = mix(palette,weatherSnowColor(),snow);
    vec3 litCanopy = palette*light*mottled;
    float throughD = clamp(dot(normalize(fromEye),view.sun.xyz),0.0,1.0);
    float through = throughD*throughD*throughD;
    float wrap = clamp(0.5-0.5*dot(groundN,view.sun.xyz),0.0,1.0);
    litCanopy += sunDirect()*palette*through*(0.10+0.25*wrap)*(1.0-snow);
    color = vec4(toneMap(applyHaze(litCanopy,fromEye)),1.0);
}
