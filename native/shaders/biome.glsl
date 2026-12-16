// BiomeField.ts, default roster: slots 0..3 map directly to the four climates.
int regionalBiome(vec2 cell) {
    float moisture = hash(cell + vec2(7.3, 16.1));
    float upland = noise(cell * 0.61 + vec2(-8.3, 3.2));
    if (upland > 0.64) return 3;
    if (moisture > 0.67 && upland < 0.57) return 2;
    if (moisture < 0.32) return 1;
    return 0;
}
bool needsMeadowBuffer(int a, int b) {
    return (a == 2 && (b == 1 || b == 3)) || (b == 2 && (a == 1 || a == 3));
}
struct BiomeZone { int primary; int secondary; float overlap; };
BiomeZone overlapBiomes(int a, int b, float weightB) {
    if (a == b || weightB <= 0.0) return BiomeZone(a, a, 0.0);
    if (weightB > 0.5) return BiomeZone(b, a, 1.0 - weightB);
    return BiomeZone(a, b, weightB);
}
BiomeZone regionalZone(vec2 q) {
    q += 0.74 * (vec2(noise(q * 1.7 + vec2(2.8, 7.1)), noise(q * 1.6 + vec2(-6.3, 1.1))) - 0.5);
    q += 0.22 * (vec2(noise(q * 4.8 + vec2(19.4, 2.2)), noise(q * 4.1 + vec2(-2.3, 12.7))) - 0.5);
    vec2 cell = floor(q), f = fract(q);
    int base = regionalBiome(cell);
    vec2 edge = 0.5 - abs(f - 0.5);
    vec2 dir = sign(f - 0.5);
    const float feather = 24.0 / 340.0;
    float nearest = min(edge.x, edge.y);
    if (nearest > 0.26) return BiomeZone(base, base, 0.0);
    vec2 neighborX = cell + vec2(dir.x, 0.0), neighborY = cell + vec2(0.0, dir.y);
    if (base != 0) {
        float width = 0.11 + 0.09 * noise(q * 6.0 + vec2(6.2, 5.8));
        float end = width + 0.5 * feather;
        float contact = 1.0;
        if (edge.x < end && needsMeadowBuffer(base, regionalBiome(neighborX))) contact = edge.x;
        if (edge.y < end && edge.y < contact && needsMeadowBuffer(base, regionalBiome(neighborY))) contact = edge.y;
        float corner = max(edge.x, edge.y);
        if (corner < end && corner < contact && needsMeadowBuffer(base, regionalBiome(cell + dir))) contact = corner;
        if (contact < end) return overlapBiomes(base, 0, 1.0 - smoothstep(width - 0.5 * feather, end, contact));
    }
    if (nearest >= feather) return BiomeZone(base, base, 0.0);
    int other = regionalBiome(edge.x < edge.y ? neighborX : neighborY);
    return overlapBiomes(base, other, 0.5 * (1.0 - smoothstep(0.0, feather, nearest)));
}
BiomeZone worldBiomeZone(vec2 xz, float seed) {
    vec2 q = xz / 340.0 + vec2(13.71, -19.17) * seed;
    float d = length(xz);
    if (d <= 64.0) return BiomeZone(0, 0, 0.0);
    if (d >= 101.0) return regionalZone(q);
    float outer = 72.0 + 21.0 * noise(q * 9.0 + vec2(3.1, 4.7));
    if (d <= outer - 8.0) return BiomeZone(0, 0, 0.0);
    BiomeZone zone = regionalZone(q);
    if (d < outer + 8.0) return overlapBiomes(zone.primary, 0, 1.0 - smoothstep(outer - 8.0, outer + 8.0, d));
    return zone;
}
int worldBiome(vec2 xz, float seed) {
    BiomeZone zone = worldBiomeZone(xz, seed);
    if (zone.overlap <= 0.0) return zone.primary;
    int first = min(zone.primary, zone.secondary);
    float share = zone.primary == first ? 1.0 - zone.overlap : zone.overlap;
    vec2 p = xz * 0.19 + vec2(7.13, -11.4) * seed;
    float patchNoise = smoothstep(0.21, 0.79, 0.72 * noise(p) + 0.28 * noise(p * 2.4 + 1.7));
    return patchNoise < share ? first : max(zone.primary, zone.secondary);
}
