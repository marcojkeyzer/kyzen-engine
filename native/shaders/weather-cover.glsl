// Shared settled-snow response. Include after view.glsl. This intentionally
// avoids any texture fetch: weather cover is a procedural blend on top of the
// existing albedo, lighting, and cold-altitude snow. Negative weather leaves
// the legacy altitude snowlines untouched because the cover is exactly zero.
#ifndef WEATHER_COVER_GLSL
#define WEATHER_COVER_GLSL

const vec3 settledSnowColor = vec3(0.76, 0.81, 0.86);

float snowWeather() {
    return clamp(weatherAmount(), 0.0, 1.0);
}
// Rain is the negative half of the signed weather slider. This is a direct
// session wetness, not accumulated puddles, and is shared by terrain and
// foliage so their darkening/gloss response stays consistent.
float weatherWetness() {
    return clamp(-weatherAmount(), 0.0, 1.0);
}
vec3 weatherSnowColor() { return settledSnowColor; }

// Altitude snow is separate from the signed weather slider. This is the one
// source for the four biome snowlines, their WorldBiomeZone blend, and the
// stable +/-20 m height band used by terrain, crowns, cards, and grass.
// Vegetation reuses the same helpers so a crown, grass blade or card frosts at
// the same elevation as the ground beneath it even with weather at zero.
const float altitudeSnowBand = 20.0;
// Lowest biome snowline (185 m) minus the transition half-width. Vegetation
// skips the biome field entirely below this elevation.
const float altitudeSnowFloor = 165.0;

float altitudeSnowline(int biome) {
    const float snowline[] = float[](235.0, 370.0, 285.0, 185.0);
    return snowline[biome];
}
// Blend the two snowlines from a worldBiomeZone() result. Keeping the four
// values here avoids a hard biome switch through transition edges.
float altitudeSnowline(int primary, int secondary, float overlap) {
    return mix(altitudeSnowline(primary), altitudeSnowline(secondary), overlap);
}
// One stable height band with no horizontal noise. Terrain and vegetation
// must share this curve; any material-specific uphill exposure is applied
// separately by the caller.
float altitudeSnowCover(float height, float snowline) {
    return smoothstep(snowline - altitudeSnowBand, snowline + altitudeSnowBand, height);
}
// Strictly upward-facing surfaces collect snow; vertical trunks, stems and
// downward crown backsides stay bare. The band begins at zero instead of a
// negative cosine so a backface normal can never borrow altitude cover.
float altitudeSnowFacing(vec3 n) {
    return smoothstep(0.0, 0.72, n.y);
}
// Leaf/card surfaces keep a small share only on genuinely up-facing normals,
// so a shallow crown seen from a low angle still frosts without letting a
// solid crown's backside or underside collect snow.
float altitudeSnowExposure(vec3 n, float verticalShare) {
    const float facing = altitudeSnowFacing(n);
    return facing * mix(clamp(verticalShare, 0.0, 1.0), 1.0, facing);
}
float altitudeSnowSurface(float height, float snowline, vec3 n, float verticalShare) {
    return altitudeSnowCover(height, snowline) * altitudeSnowExposure(n, verticalShare);
}

// A cheap world-anchored drift field breaks up the accumulation without a
// second material lookup. The amplitude stays small so high weather still
// reads as a continuous blanket on flat, upward-facing ground.
float snowDrift(vec3 p) {
    vec2 q = p.xz * 0.19 + p.y * vec2(0.37, -0.29);
    return 0.5 + 0.25 * sin(q.x + sin(q.y * 1.31))
               + 0.25 * sin(q.y * 1.73 + sin(q.x * 0.83));
}

// Shore is 1 on dry land, 0 over submerged beach/seabed and partial on wet
// sand. Foliage and crowns should pass 1; the terrain paths decode it from
// coast and the actual waterline so the underwater beach stays dark.
float weatherShoreMask(float coast, float y, float waterLine) {
    if (coast >= 38.0) return 1.0;
    return smoothstep(0.0, 12.0, coast) * smoothstep(waterLine - 0.5, waterLine + 7.0, y);
}

// Snow settles on upward-facing surfaces. A nearly vertical leaf/card keeps a
// tiny share so a silhouette still catches a little frost, while protected
// undersides receive none. Two-sided foliage should pass its actual face
// normal here (see tree.frag), not an absolute value.
float weatherSnowFacing(vec3 n) {
    return smoothstep(-0.12, 0.72, n.y);
}
float weatherSnowCover(vec3 p, vec3 n, float shore) {
    float weather = snowWeather();
    if (weather <= 0.0) return 0.0;
    float cover = weather * weatherSnowFacing(n);
    cover *= mix(0.82, 1.16, snowDrift(p));
    cover *= clamp(shore, 0.0, 1.0);
    return clamp(cover, 0.0, 1.0);
}
float weatherSnowCover(vec3 p, vec3 n) { return weatherSnowCover(p, n, 1.0); }

#endif
