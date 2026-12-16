// Native adaptation of ForestField.ts: the same seeded, warped grove field
// drives individual sites, ground occlusion and the horizon canopy.
float groveHash(ivec2 p, uint seed) {
    uvec2 k = uvec2(p);
    uint h = k.x * 0x9e3779b1u ^ k.y * 0x85ebca77u ^ seed * 0xc2b2ae3du;
    h = (h ^ (h >> 16u)) * 0x7feb352du;
    h = (h ^ (h >> 15u)) * 0x846ca68bu;
    return float((h ^ (h >> 16u)) >> 8u) / 16777216.0;
}
float groveNoise(vec2 p, uint seed, float span) {
    vec2 q = p / span, f = fract(q), w = f*f*(3.0-2.0*f);
    ivec2 i = ivec2(floor(q));
    return mix(mix(groveHash(i,seed),groveHash(i+ivec2(1,0),seed),w.x),
               mix(groveHash(i+ivec2(0,1),seed),groveHash(i+1,seed),w.x),w.y);
}
vec2 groveField(vec2 xz) {
    uint seed = uint(view.world.x);
    vec2 warp = 24.0*(vec2(groveNoise(xz,seed+997u,23),groveNoise(xz,seed+1031u,23))-0.5);
    float broad = groveNoise(xz+warp,seed+200u,510);
    float local = groveNoise(xz+warp,seed+241u,97);
    return vec2(0.66*broad + 0.34*local + 0.07*(groveNoise(xz,seed+1223u,7)-0.5), broad);
}
float groveCoverage(float field, vec2 p) {
    float density = forestDensity();
    float start = smoothstep(27.0,82.0,length(p)); // a small meadow at the starter basin
    // A slightly fuller valley than the old threshold, still cut by the same
    // broad/local stand field so clearings remain coherent rather than noisy.
    float cutoff = 0.68 - 0.50*density;
    return density * start * smoothstep(cutoff-0.062,cutoff+0.062,field);
}
// Recover the local 97 m component packed into groveField.x. The broad 510 m
// component drives coherent species pockets and age classes across the scene.
float groveLocal(vec2 field) {
    return clamp((field.x - 0.66*field.y)/0.34, 0.0, 1.0);
}
float forestAge(float broad, float detail) {
    return clamp(.22 + .46*broad + .32*detail, 0.0, 1.0);
}
float forestAge(vec2 field, float detail) {
    return forestAge(field.y, mix(detail,groveLocal(field),.55));
}
float needleShare(int biome) { return biome == 3 ? .90 : biome == 2 ? .34 : biome == 1 ? .52 : .58; }
// Conifer share is a stand property, not a per-tree coin flip. Broad pockets
// stay deciduous; local pockets and altitude carry the conifer spires.
float coniferShare(int biome, float broad, float local, float height) {
    float base = needleShare(biome);
    float pocket = smoothstep(.22,.78, .60*local + .40*(1.0-broad));
    float altitude = smoothstep(270.0,430.0,height);
    return clamp(base + .18*(pocket-.5) + .16*altitude, .08, .97);
}
float needleShare(int biome, vec2 field, float detail, float height) {
    return coniferShare(biome,field.y,groveLocal(field)*.65+detail*.35,height);
}
vec3 treePalette(int biome,bool needle) {
    const vec3 broadleaf[] = vec3[](vec3(.071,.131,.032),vec3(.131,.161,.047),
        vec3(.066,.134,.038),vec3(.080,.128,.041));
    const vec3 conifer[] = vec3[](vec3(.040,.087,.048),vec3(.056,.092,.043),
        vec3(.034,.082,.052),vec3(.031,.073,.056));
    return needle ? conifer[biome] : broadleaf[biome];
}
vec3 forestPalette(int biome, float height, float conifer) {
    return mix(treePalette(biome,false),treePalette(biome,true),
        mix(conifer,1.0,smoothstep(330.0,390.0,height)));
}
vec3 forestPalette(int biome, float height) {
    return forestPalette(biome,height,needleShare(biome));
}
// Age classes share one bounded height envelope: old conifers become the tall
// spires while younger trees and broadleaf crowns fill the understory.
float forestHeight(bool needle, float age, float random) {
    float mature = needle ? mix(10.0,24.5,age) : mix(7.5,16.5,age);
    return mature * mix(.82,1.16,random);
}
float forestHabitat(float y, float up, float coast) {
    return smoothstep(20.0,60.0,coast) * (1.0-smoothstep(460.0,610.0,y)) * smoothstep(0.42,0.78,up);
}
// Cheap crown shadow proxy for the nearby forest floor. Evaluate the same
// lattice sites the compute pass picks, without terrain probes or a shadow map.
float forestFloorLight(vec3 p, float up, float coast, float distanceXZ) {
    if (forestDensity() <= 0.0 || distanceXZ >= 220.0 || view.sun.y <= 0.09) return 1.0;
    float habitat = forestHabitat(p.y,up,coast);
    if (habitat <= 0.0) return 1.0;
    vec2 projected = p.xz + view.sun.xz*(9.0/max(0.23,view.sun.y));
    float cover = groveCoverage(groveField(projected).x,projected)*habitat;
    if (cover < 0.02) return 1.0;
    const float site = 5.5;
    uint seed = uint(view.world.x);
    ivec2 base = ivec2(floor(projected/site-0.5));
    float nearCrown = 20.0;
    for (int j=0;j<2;++j) for (int i=0;i<2;++i) {
        ivec2 cell = base + ivec2(i,j);
        if (groveHash(cell,seed+4001u)>cover) continue;
        vec2 jitter = vec2(groveHash(cell,seed+2701u),groveHash(cell,seed+3115u));
        vec2 root = (vec2(cell)+mix(vec2(0.09),vec2(0.91),jitter))*site;
        nearCrown = min(nearCrown,length(projected-root));
    }
    float shade = (1.0-smoothstep(2.0,4.0,nearCrown)) * (1.0-smoothstep(120.0,220.0,distanceXZ));
    return 1.0 - 0.63*shade*smoothstep(0.09,0.28,view.sun.y);
}
const float forestNear = 146.0, forestFadeStart = 430.0, forestCardEnd = 520.0;
const float groveSpacing = 40.0;
float groveEndDistance() {
    // Near two pixels per individual crown at the handoff. Once crowns
    // are subpixel, fill them with the cheaper canopy representation.
    return clamp(abs(view.sun.w)*view.up.w*3.20,1560.0,3440.0);
}
float groveFadeDistance(float end) { return end - min(450.0,end*.20); }
uint groveGridSide(float end) { return 2u*(uint(ceil(end/groveSpacing))+1u); }
// Fixed guard blocks keep the regular and outer dispatch ids from shifting
// when the projection-dependent grid side changes. Host dispatch mirrors these.
const uint groveInnerCellsMax = 174u*174u;
const uint groveOuterCellsMax = 122u*122u;

// Broad-grove relief beyond the regular tier. A wider lattice carries many
// smaller baked crowns, and the card is about twice as wide as the 40 m card at
// the same projected size. The projection factor 5.6 continues the regular
// tier's roughly six-pixel fade-end crown size, clamped to 4-6 km.
const float groveOuterSpacing = 100.0;
float groveOuterEndDistance() {
    return clamp(abs(view.sun.w)*view.up.w*5.60,4000.0,6000.0);
}
float groveOuterFadeDistance(float end) { return end - min(700.0,end*.20); }
uint groveOuterGridSide(float end) { return 2u*(uint(ceil(end/groveOuterSpacing))+1u); }
// Crossfade in where the regular tier has already faded out, so no ring has
// both representations at full strength and no gap opens at the handoff.
float groveOuterStart() { return groveFadeDistance(groveEndDistance()); }
float groveOuterPlacementFade(float distanceXZ, float end) {
    return smoothstep(groveOuterStart(),groveEndDistance(),distanceXZ)
        * (1.0-smoothstep(groveOuterFadeDistance(end),end,distanceXZ));
}
const float forestHorizon = 10000.0;
