// Ocean-only subset of WaterField.ts: fixed default spacing/fullness/sea level.
// Do not infer inland water from this field; rivers and lakes need their own reach geometry.
const float seaLevel = 12.0;
const vec3 beachSand = vec3(0.5972, 0.4969, 0.2961); // browser tint #cbbb94 in linear RGB

float islandRandom(uvec2 key, uint seed) {
    uint h = ((key.x * 0x9e3779b1u) + (key.y * 0x85ebca77u)) ^ (seed * 0x27d4eb2du);
    h = (h ^ (h >> 16u)) * 0x7feb352du;
    h = (h ^ (h >> 15u)) * 0x846ca68bu;
    return float((h ^ (h >> 16u)) >> 8u) / 16777216.0;
}
float oceanCoast(vec2 p, uint seed) {
    const float size = 7200.0;
    vec2 cell = floor(p / size);
    uvec2 key = uvec2(ivec2(cell));
    float variant = islandRandom(key, seed + 319u);
    if (variant < 0.105) return -1600.0;
    float radius = size * 0.94 * (0.21 + 0.12 * variant) * (variant < 0.24 ? 0.75 : 1.0);
    vec2 offset = 0.14 * (vec2(islandRandom(key, seed + 17u), islandRandom(key, seed + 197u)) - 0.5);
    vec2 relative = (p - (cell + 0.5 + offset) * size) / radius;
    if (dot(relative, relative) > 1.77) return -max(160.0, (length(relative) - 1.16) * radius);
    float phase = islandRandom(key, seed + 691u);
    float a = phase * 6.28318530718;
    vec2 dir = vec2(cos(a), sin(a));
    vec2 ellipse = vec2(dot(relative, dir), dot(relative, vec2(-dir.y, dir.x))) / vec2(0.71 + 0.29 * phase, 1.0);
    float angle = atan(ellipse.y, ellipse.x + 1e-8);
    float r = length(ellipse);
    float outline = 1.0 + smoothstep(0.19, 0.64, r) * (0.105*sin(3.0*angle + a) + 0.065*sin(5.0*angle - a) + 0.038*sin(9.0*angle + 0.8*a));
    return (outline - r) * radius;
}
float oceanBed(float coast) { return clamp(0.10 * coast, -100.0, 40.0); }
float carveOcean(float coast, float original) {
    float shelf = seaLevel + oceanBed(coast);
    if (coast <= 0.0) return shelf;
    return mix(shelf, max(original, seaLevel + 15.0) + min(36.0, 0.027 * coast), smoothstep(28.0, 440.0, coast));
}
