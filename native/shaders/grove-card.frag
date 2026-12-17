#version 460
#extension GL_GOOGLE_include_directive : require
#include "view.glsl"
#include "weather-cover.glsl"
#include "photo-materials.glsl"
#include "forest-field.glsl"
#include "tone-map.glsl"
layout(depth_less) out float gl_FragDepth;
layout(location=0) in vec2 uv;
layout(location=1) in vec3 plane;
layout(location=2) flat in vec4 axisScale;
layout(location=3) flat in vec2 atlasTile;
layout(location=4) flat in vec3 atlasSun;
layout(location=5) flat in vec2 atlasUp;
layout(location=6) flat in vec3 albedo;
layout(location=7) flat in vec4 haze;
layout(location=8) flat in float atlasLayer;
layout(location=0) out vec4 color;
void main() {
    float span = max(length(dFdx(uv)),length(dFdy(uv)))*64.0;
    float level = clamp(log2(max(1.0,span)),0.0,4.0);
    // Stop the mip chain before adjacent views merge. Clamp at the texel
    // centers of the coarser trilinear footprint to avoid atlas bleed.
    float guard = exp2(ceil(level))*(0.5/64.0);
    vec4 sampleValue = textureLod(materialPhotos,vec3((atlasTile+clamp(uv,guard,1.0-guard))*.25,atlasLayer),level);
    if (sampleValue.a < .34) discard;
    vec3 data = clamp(sampleValue.rgb/sampleValue.a,vec3(0),vec3(1));
    vec2 oct = data.xy*2.0-1.0;
    vec3 n = normalize(vec3(oct,max(.02,1.0-abs(oct.x)-abs(oct.y))));
    vec3 hit = plane + axisScale.xyz*((data.z*2.0-1.0)*axisScale.w);
    gl_FragDepth = view.forward.w/max(view.forward.w,dot(hit,view.forward.xyz));
    float facing = max(0.0,dot(n,atlasSun));
    float up = max(0.0,dot(n.yz,atlasUp));
    vec3 world = hit+view.eye.xyz;
    uint seed = uint(view.world.x);
    float variation = groveNoise(world.xz+world.y*vec2(.48,.35),seed+889u,7.0);
    // One broad stand sample keeps the shared distant palette in the same
    // pockets as placement, without a full grove-field evaluation per pixel.
    float broad = groveNoise(world.xz,seed+200u,510.0);
    float resolved = 1.0-smoothstep(4.0,10.0,span*axisScale.w/32.0);
    int biome = int(albedo.y);
    float conifer = coniferShare(biome,broad,variation,albedo.z);
    float age = forestAge(broad,variation);
    bool needle = variation < conifer || albedo.z > 360.0;
    vec3 base = mix(forestPalette(biome,albedo.z,conifer),treePalette(biome,needle),.75*resolved);
    base *= mix(.92,1.07,age);
    float sunlit = (.36 + .54*facing + .27*up)*mix(.92,1.08,age)
        * mix(1.03,.95,conifer);
    base *= mix(vec3(.93,.99,1.04),vec3(1.03,1.01,.96),smoothstep(-.1,.6,facing));
    float snow = weatherSnowCover(world,n);
    if (albedo.z > altitudeSnowFloor) {
        // The grove instance already carries its biome and root height, so
        // high-altitude snow costs no biome-zone query. Frost at the ground
        // elevation beneath the card, not at every tall conifer tip, keeps
        // the valley forest green while still frosting genuinely high stands.
        float altitude = altitudeSnowSurface(albedo.z,altitudeSnowline(biome),n,0.18)
            * mix(.55,.12,conifer);
        snow = max(snow,altitude);
    }
    base = mix(base,weatherSnowColor(),snow);
    vec3 litGrove = base*albedo.x*sunlit*(.78+.42*variation);
    float throughD = clamp(dot(normalize(hit),view.sun.xyz),0.0,1.0);
    float through = throughD*throughD*throughD;
    float wrap = clamp(0.5-0.5*dot(n,view.sun.xyz),0.0,1.0);
    litGrove += sunDirect()*base*through*(0.13+0.35*wrap)*(1.0-snow);
    color = vec4(toneMap(mix(haze.rgb,litGrove,haze.a)),1.0);
}
