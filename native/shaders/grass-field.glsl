// Stable lattice jitter for world-anchored grass sites.
uint grassHash(uvec2 key) {
    uint h = key.x * 0x9e3779b1u ^ key.y * 0x85ebca77u;
    h = (h ^ (h >> 16u)) * 0x7feb352du;
    h = (h ^ (h >> 15u)) * 0x846ca68bu;
    return h ^ (h >> 16u);
}
float grassRandom(uvec2 key) { return float(grassHash(key) >> 8u) / 16777216.0; }
