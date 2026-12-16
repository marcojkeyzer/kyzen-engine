// Shared forest-floor habitat for the terrain material and grass placement.
// Both paths read the same continuous, bounded grove field instead of querying
// individual crowns. A zero forest density returns zero, so an open meadow is
// left to the existing grass/meadow shading when Forest is off.

// Raw grove coverage: includes the forest density, the starter clearing and
// the soft grove threshold. This is the inexpensive continuous field used to
// bias grass clumps before the exact terrain sample.
float forestFloorCoverage(vec2 p) {
    return forestDensity() > 0.0 ? groveCoverage(groveField(p).x,p) : 0.0;
}

// Habitat-restricted coverage. y/up/coast come from the same shared tree
// habitat test, so shores, high ground and steep faces stay clear.
float forestFloorCoverage(vec2 p, float y, float up, float coast) {
    if (forestDensity() <= 0.0) return 0.0;
    float habitat = forestHabitat(y,up,coast);
    return habitat > 0.0 ? forestFloorCoverage(p)*habitat : 0.0;
}

// Bounded fragment/distance helper. Litter and under-story fade out before
// the footprint-filtered meadow material takes over at the horizon.
float forestFloorNear(vec2 p, float y, float up, float coast, float distanceXZ) {
    float near = 1.0-smoothstep(170.0,250.0,distanceXZ);
    return near > 0.0 ? forestFloorCoverage(p,y,up,coast)*near : 0.0;
}

// Bare clearings and the covered floor are distinct, mutually exclusive
// world-space habitats. The caller supplies the same bare-soil and floor
// fields used by the carpet; there is no camera-distance term here.
float forestFloorClearingMask(float bare, float under) {
    return smoothstep(0.36,0.80,bare) * (1.0-smoothstep(0.08,0.58,under));
}

// Close debris colors. Gravel and dry twigs belong to the open clearings;
// the forest floor keeps darker leaf mould and needle-bearing twigs. These
// are albedo targets for the existing photo scans, not new geometry.
vec3 forestFloorGravelColor(int biome) {
    const vec3 gravel[] = vec3[](vec3(.285,.270,.238), vec3(.365,.335,.275),
                                 vec3(.235,.242,.228), vec3(.310,.292,.258));
    return gravel[biome];
}
vec3 forestFloorTwigColor(int biome) {
    const vec3 twig[] = vec3[](vec3(.125,.078,.038), vec3(.178,.137,.078),
                               vec3(.092,.068,.037), vec3(.112,.082,.044));
    return twig[biome];
}

// Warm leaf-fall / needle carpet, keyed by the shared biome roster.
vec3 forestLitterColor(int biome) {
    const vec3 litter[] = vec3[](vec3(.270,.145,.048), // broadleaf leaf fall
                                 vec3(.290,.220,.085), // dry woodland straw
                                 vec3(.170,.112,.040), // moist leaf mould
                                 vec3(.205,.115,.048)); // boreal needle duff
    return litter[biome];
}

// Damp fern and low under-story tones: darker and less yellow than the
// meadow grasses, with a brighter tip mixed in by the caller.
vec3 forestUnderstoryColor(int biome) {
    const vec3 fern[] = vec3[](vec3(.070,.135,.036), // broadleaf under-story
                               vec3(.120,.150,.050), // dry woodland sedge
                               vec3(.045,.125,.040), // moist fern bank
                               vec3(.058,.115,.052)); // boreal fern/moss
    return fern[biome];
}
