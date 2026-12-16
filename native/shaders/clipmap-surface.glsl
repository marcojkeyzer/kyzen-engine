// Sample the exact top triangle used by the terrain draw at a world XZ point.
// Included by forest placement, grass placement and the walking probe. The
// selected 16x16 chunk is interpolated with the same fixed diagonal and
// stitched boundary corner heights as terrain.vert. Boundary vertices use the
// coarsest neighbouring edge line, never a skirt, whole-cell morph or eye
// distance. A chunk's interior does not move when the eye or a neighbour's
// level changes, so a fixed point keeps the same height until the discrete leaf
// selection changes.
//
// The inland block is compiled only when the caller included inland-field.glsl
// before this file. That keeps a fixture which concatenates this file without
// inland-field on the original dry terrain path, and lets check-world add the
// helper by concatenation rather than by an unsupported nested #include.
#include "terrain-chunks.glsl"
float elevationAtXZ(vec2 p, uint seed) {
    float coast = view.sun.w > .5 ? oceanCoast(p,seed) : 1e6;
    if (coast <= 0.0) return carveOcean(coast,0.0);
    vec3 dry = terrainWorldField(p,view.world.yz,view.terrain.x,view.terrain.y);
    float y = view.sun.w > .5 ? carveOcean(coast,dry.x) : dry.x;
#ifdef KYZEN_INLAND_FIELD_GLSL
    // Keep the ocean shelf and beach on the ocean path. Further inland the
    // same carved height feeds terrain vertices and every vegetation/contact
    // probe, so roots follow the channel and lake beds that the water draw sees.
    if (inlandEnabled(view.scene.y) && (view.sun.w <= 0.5 || coast > 440.0))
        y = inlandCarveField(p,view.world.yz,vec3(y,0.0,0.0),1.0,inlandStage).x;
#endif
    return y;
}
// The rendered height at a chunk-grid vertex. Interior vertices use the fixed
// absolute world sample. A boundary vertex evaluates the coarsest touching
// leaf's edge segment; a corner may therefore meet either one or two coarser
// edges. Only a corner endpoint can recurse, so this is one path per level.
float stitchedElevationAtXZ(TerrainChunk own, vec2 p, uint seed) {
    if (!terrainOnBoundary(own, p)) return elevationAtXZ(p, seed);
    float other[16];
    float weight[16];
    int depth = 0;
    TerrainChunk chunk = own;
    vec2 q = p;
    float height = elevationAtXZ(p, seed);
    for (int i = 0; i < terrainRootLevel(); ++i) {
        TerrainChunk coarse = terrainCoarsestAt(chunk, q);
        if (coarse.level > chunk.level) chunk = coarse;
        TerrainEdgeSegment edge = terrainEdgeSegment(chunk, q);
        if (edge.corner) {
            height = elevationAtXZ(q, seed);
            break;
        }
        float aWeight = 1.0 - edge.t;
        if (edge.aCorner && aWeight > 0.0) {
            other[depth] = elevationAtXZ(edge.b, seed);
            weight[depth] = aWeight;
            ++depth;
            q = edge.a;
            continue;
        }
        if (edge.bCorner && edge.t > 0.0) {
            other[depth] = elevationAtXZ(edge.a, seed);
            weight[depth] = edge.t;
            ++depth;
            q = edge.b;
            continue;
        }
        height = mix(elevationAtXZ(edge.a, seed), elevationAtXZ(edge.b, seed), edge.t);
        break;
    }
    for (int i = depth - 1; i >= 0; --i)
        height = mix(other[i], height, weight[i]);
    return height;
}
vec3 renderedTerrain(vec2 p, uint seed) {
    TerrainChunk chunk = terrainChunkAt(p);
    vec2 local = (p - chunk.origin) / chunk.step;
    ivec2 cell = clamp(ivec2(floor(local)), ivec2(0), ivec2(terrainCells - 1));
    vec2 f = clamp(local - vec2(cell), 0.0, 1.0);
    vec2 origin = chunk.origin + vec2(cell) * chunk.step;
    float v00 = stitchedElevationAtXZ(chunk, origin, seed);
    float v10 = stitchedElevationAtXZ(chunk, origin + vec2(chunk.step,0.0), seed);
    float v01 = stitchedElevationAtXZ(chunk, origin + vec2(0.0,chunk.step), seed);
    float v11 = stitchedElevationAtXZ(chunk, origin + vec2(chunk.step), seed);
    if (f.x + f.y > 1.0)
        return vec3(v01*(1.0-f.x) + v10*(1.0-f.y) + v11*(f.x+f.y-1.0),
            vec2(v11-v01,v11-v10)/chunk.step);
    return vec3(v10*f.x + v01*f.y + v00*(1.0-f.x-f.y),
        vec2(v10-v00,v01-v00)/chunk.step);
}
