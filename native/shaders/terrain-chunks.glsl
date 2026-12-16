// Fixed, origin-aligned quadtree chunks shared by the terrain draw and every
// renderedTerrain probe. No vertex morphs inside a chunk: the selected leaf's
// origin/spacing are the only inputs. Splitting depends only on the node box
// and view.eye, so the host can build the same leaf list in terrain-chunks.hpp.
//
// Adjacent leaves can have different spacings. A fine boundary vertex is not
// moved by a whole-cell geomorph; it is evaluated on the boundary line of the
// coarsest selected leaf that touches that world point. Coarser leaves span a
// fine edge completely, so the two sides share the same straight edge segment.
// A chunk corner may be a T junction for up to two coarser edges; taking the
// coarsest leaf around the point handles both without a vertical skirt.
//
// Include view.glsl first. Keep cells, rootSpan, power-of-two sizing, box
// distance, and the split comparison identical to the CPU mirror.
const int terrainCells = 16;
const int terrainChunkSide = terrainCells + 1;
const int terrainRootSpan = 2;

float terrainChunkSize(int level) {
    // terrainCells == 2^4.
    return view.world.w * exp2(float(level + 4));
}
float terrainChunkStep(int level) {
    return view.world.w * exp2(float(level));
}
float terrainBoxDistance(vec2 p, vec2 origin, float size) {
    vec2 lo = origin, hi = origin + vec2(size);
    vec2 d = max(max(lo - p, p - hi), vec2(0.0));
    return max(d.x, d.y);
}
bool terrainSplit(int level, float distance) {
    return level > 0 && distance <= 0.5 * terrainChunkSize(level);
}
struct TerrainChunk {
    int level;
    vec2 origin;
    float size;
    float step;
};
// Find the selected leaf containing p. Roots outside the eye's 5x5 root
// neighbourhood are clamped to the nearest selected root; callers only sample
// points inside the coverage (near vegetation, groves, walking and fixtures).
TerrainChunk terrainChunkAt(vec2 p) {
    float root = terrainRootSize();
    vec2 eyeRoot = floor(view.eye.xz / root);
    vec2 coord = vec2(
        clamp(floor(p.x / root), eyeRoot.x - float(terrainRootSpan), eyeRoot.x + float(terrainRootSpan)),
        clamp(floor(p.y / root), eyeRoot.y - float(terrainRootSpan), eyeRoot.y + float(terrainRootSpan)));
    vec2 origin = coord * root;
    int level = terrainRootLevel();
    for (int i = 0; i < terrainRootLevel(); ++i) {
        float size = terrainChunkSize(level);
        if (!terrainSplit(level, terrainBoxDistance(view.eye.xz, origin, size))) break;
        float halfSize = size * 0.5;
        if (p.x >= origin.x + halfSize) origin.x += halfSize;
        if (p.y >= origin.y + halfSize) origin.y += halfSize;
        level -= 1;
    }
    float size = terrainChunkSize(level);
    return TerrainChunk(level, origin, size, terrainChunkStep(level));
}

// Boundary-vertex stitching shared by terrain.vert and clipmap-surface.glsl.
// The probes only select a leaf; each caller evaluates the same edge segment
// with its own height sampler (the rendered surface or renderedTerrain).
const vec2 terrainProbeDirections[8] = vec2[8](
    vec2(1.0,0.0), vec2(-1.0,0.0), vec2(0.0,1.0), vec2(0.0,-1.0),
    vec2(1.0,1.0), vec2(1.0,-1.0), vec2(-1.0,1.0), vec2(-1.0,-1.0));
bool terrainOnBoundary(TerrainChunk c, vec2 p) {
    float tolerance = max(1e-4, c.step * 1e-4);
    return abs(p.x - c.origin.x) <= tolerance ||
        abs(p.x - (c.origin.x + c.size)) <= tolerance ||
        abs(p.y - c.origin.y) <= tolerance ||
        abs(p.y - (c.origin.y + c.size)) <= tolerance;
}
bool terrainContains(TerrainChunk c, vec2 p) {
    float tolerance = max(1e-4, c.step * 1e-4);
    return p.x >= c.origin.x - tolerance && p.x <= c.origin.x + c.size + tolerance &&
        p.y >= c.origin.y - tolerance && p.y <= c.origin.y + c.size + tolerance;
}
// The coarsest selected leaf touching p. Coarser leaves are larger than the
// probe radius, so a point on a neighbouring leaf's line is found in the
// outward/diagonal samples; equal-level leaves share the same world samples.
TerrainChunk terrainCoarsestAt(TerrainChunk own, vec2 p) {
    if (!terrainOnBoundary(own, p)) return own;
    TerrainChunk best = own;
    float radius = max(own.step * 0.25, 1e-4);
    for (int i = 0; i < 8; ++i) {
        TerrainChunk candidate = terrainChunkAt(p + terrainProbeDirections[i] * radius);
        if (terrainContains(candidate, p) && candidate.level > best.level) best = candidate;
    }
    return best;
}
// The two local edge vertices bracketing p on c's boundary, plus p's weight.
// A corner is returned directly: its height is the coarsest corner sample and
// needs no interpolation. For a 16-cell edge only the first/last segment can
// end at a chunk corner, so recursive corner fixing has one path per level.
struct TerrainEdgeSegment {
    vec2 a;
    vec2 b;
    float t;
    bool corner;
    bool aCorner;
    bool bCorner;
};
TerrainEdgeSegment terrainEdgeSegment(TerrainChunk c, vec2 p) {
    float tolerance = max(1e-4, c.step * 1e-4);
    bool west = abs(p.x - c.origin.x) <= tolerance;
    bool east = abs(p.x - (c.origin.x + c.size)) <= tolerance;
    bool south = abs(p.y - c.origin.y) <= tolerance;
    bool north = abs(p.y - (c.origin.y + c.size)) <= tolerance;
    if ((west || east) && (south || north))
        return TerrainEdgeSegment(p, p, 0.0, true, false, false);
    if (west || east) {
        float x = west ? c.origin.x : c.origin.x + c.size;
        float local = (p.y - c.origin.y) / c.step;
        float k = clamp(floor(local), 0.0, float(terrainCells - 1));
        return TerrainEdgeSegment(vec2(x, c.origin.y + k * c.step),
            vec2(x, c.origin.y + (k + 1.0) * c.step), clamp(local - k, 0.0, 1.0),
            false, k == 0.0, k + 1.0 == float(terrainCells));
    }
    if (south || north) {
        float z = south ? c.origin.y : c.origin.y + c.size;
        float local = (p.x - c.origin.x) / c.step;
        float k = clamp(floor(local), 0.0, float(terrainCells - 1));
        return TerrainEdgeSegment(vec2(c.origin.x + k * c.step, z),
            vec2(c.origin.x + (k + 1.0) * c.step, z), clamp(local - k, 0.0, 1.0),
            false, k == 0.0, k + 1.0 == float(terrainCells));
    }
    return TerrainEdgeSegment(p, p, 0.0, true, false, false);
}
