#version 460
#extension GL_GOOGLE_include_directive : require
#include "world-noise.glsl"
#include "biome.glsl"
#include "height.glsl"
#include "view.glsl"
#include "ocean-field.glsl"
#include "inland-field.glsl"
#include "forest-field.glsl"
#include "cloud.glsl"
#include "terrain-chunks.glsl"
layout(constant_id=0) const bool oceanEnabled = false;
layout(constant_id=1) const bool canopy = false;
// Per-instance data for the one shared 16x16-cell local index grid:
// xy = world origin, z = cell spacing, w = chunk edge length.
layout(location=0) in vec4 chunkInstance;
layout(location=0) out vec3 fromEye;
layout(location=1) out vec2 worldXZ;
layout(location=2) out vec3 smoothNormal;
layout(location=3) out vec2 canopyData; // canopy relief, base ground height
layout(location=4) out float surfaceLight;

// carveOcean is a chain of the coast distance and the dry height. Only the
// finite coast band still changes the carved slope, so its fixed world taps
// are skipped elsewhere. No eye distance or chunk edge input is used.
vec2 carvedCoastGradient(vec2 xz, float coast, vec3 field) {
    const float probe = 0.5;
    uint seed = uint(view.world.x);
    vec2 coastGradient = vec2(
        oceanCoast(xz + vec2(probe, 0.0), seed) - oceanCoast(xz - vec2(probe, 0.0), seed),
        oceanCoast(xz + vec2(0.0, probe), seed) - oceanCoast(xz - vec2(0.0, probe), seed))
        / (2.0 * probe);
    float shelf = seaLevel + oceanBed(coast);
    float top = max(field.x, seaLevel + 15.0) + min(36.0, 0.027 * coast);
    float t = smoothstep(28.0, 440.0, coast);
    float u = clamp((coast - 28.0) * (1.0 / 412.0), 0.0, 1.0);
    float dt = 6.0 * u * (1.0 - u) * (1.0 / 412.0);
    float shelfSlope = coast < 400.0 ? 0.10 : 0.0;
    float topSlope = coast < 1333.3333 ? 0.027 : 0.0;
    float originalSlope = field.x > seaLevel + 15.0 ? 1.0 : 0.0;
    float carveSlope = shelfSlope + dt * (top - shelf)
        + t * (topSlope - shelfSlope);
    return carveSlope * coastGradient + (t * originalSlope) * field.yz;
}
vec4 surfaceAt(vec2 xz) {
    float coast = oceanEnabled ? oceanCoast(xz, uint(view.world.x)) : 1e6;
    // Same open-sea early out as the browser: skip dry field below level.
    if (coast <= 0.0) return vec4(carveOcean(coast, 0.0), 0.0, 0.0, 0.0);
    vec3 field = terrainWorldField(xz,view.world.yz,view.terrain.x,view.terrain.y);
    if (oceanEnabled) {
        float carved = carveOcean(coast, field.x);
        if (coast < 440.0) field.yz = carvedCoastGradient(xz, coast, field);
        field.x = carved;
    }
    // The signed scene step is the opt-in contract. A positive value leaves
    // this block out entirely, so the default terrain stays byte-identical.
    // The same stage and masks feed renderedTerrain, grass/forest rejection,
    // and inland-water.vert/frag. The ocean shelf keeps its own path.
    if (inlandEnabled(view.scene.y) && (!oceanEnabled || coast > 440.0))
        field = inlandCarveField(xz,view.world.yz,field,1.0,inlandStage);
    return vec4(field, smoothstep(30.0, 440.0, coast));
}
float shadowAt(vec2 xz, vec4 ground) {
    float d = length(xz-view.eye.xz);
    vec3 p = vec3(xz.x,ground.x,xz.y);
    // The moving cloud field spans kilometers and crown shadows are soft;
    // both filter well on the existing terrain grid.
    float light = cloudSunlight(p);
    if (d >= 220.0 || forestDensity() <= 0.0) return light;
    float up = inversesqrt(1.0 + dot(ground.yz,ground.yz));
    float coast = oceanEnabled ? oceanCoast(xz,uint(view.world.x)) : 1e6;
    return light*forestFloorLight(p,up,coast,d);
}
float canopyLift(vec2 p) {
    uint seed = uint(view.world.x);
    return mix(9.5,19.0,0.69*groveNoise(p,seed+17u,38.0) + 0.31*groveNoise(p,seed+41u,126.0));
}
// Evaluate one boundary vertex on the coarsest selected leaf touching this
// world point. The recursion is a single corner path, so a fixed-size stack is
// enough: interior endpoint samples are absolute world heights, while only a
// chunk corner can lead to an even coarser edge at the next level. The canopy
// lift uses the same edge segment, so a fine canopy vertex meets the coarse
// canopy line instead of adding its own non-linear lift at the seam.
float stitchedHeightAt(TerrainChunk own, vec2 p, inout float lift) {
    float height = surfaceAt(p).x;
    if (!terrainOnBoundary(own, p)) return height;
    float otherHeight[16];
    float otherLift[16];
    float weight[16];
    int depth = 0;
    TerrainChunk chunk = own;
    vec2 q = p;
    for (int i = 0; i < 16; ++i) {
        TerrainChunk coarse = terrainCoarsestAt(chunk, q);
        if (coarse.level > chunk.level) chunk = coarse;
        TerrainEdgeSegment edge = terrainEdgeSegment(chunk, q);
        if (edge.corner) {
            height = surfaceAt(q).x;
            if (canopy) lift = canopyLift(q);
            break;
        }
        float aWeight = 1.0 - edge.t;
        if (edge.aCorner && aWeight > 0.0) {
            otherHeight[depth] = surfaceAt(edge.b).x;
            otherLift[depth] = canopy ? canopyLift(edge.b) : 0.0;
            weight[depth] = aWeight;
            ++depth;
            q = edge.a;
            continue;
        }
        if (edge.bCorner && edge.t > 0.0) {
            otherHeight[depth] = surfaceAt(edge.a).x;
            otherLift[depth] = canopy ? canopyLift(edge.a) : 0.0;
            weight[depth] = edge.t;
            ++depth;
            q = edge.b;
            continue;
        }
        height = mix(surfaceAt(edge.a).x, surfaceAt(edge.b).x, edge.t);
        if (canopy) lift = mix(canopyLift(edge.a), canopyLift(edge.b), edge.t);
        break;
    }
    for (int i = depth - 1; i >= 0; --i) {
        height = mix(otherHeight[i], height, weight[i]);
        if (canopy) lift = mix(otherLift[i], lift, weight[i]);
    }
    return height;
}
void main() {
    int vertex = gl_VertexIndex;
    // The shared index grid is the 16x16 top surface only. Boundary seams are
    // stitched by vertex height, not by vertical skirt geometry.
    int ix = vertex % terrainChunkSide;
    int iz = vertex / terrainChunkSide;
    vec2 xz = chunkInstance.xy + vec2(ix,iz) * chunkInstance.z;
    vec4 ground = surfaceAt(xz);
    smoothNormal = ground.yzw;
    float lift = 0.0;
    surfaceLight = 1.0;
    if (canopy) {
        lift = canopyLift(xz);
    } else if (forestDensity() > 0.0 || view.scene.z > 0.0) {
        surfaceLight = shadowAt(xz,ground);
    }
    float height = ground.x;
    if (ix == 0 || ix == terrainCells || iz == 0 || iz == terrainCells) {
        // Recover the instance level from its exact power-of-two spacing. The
        // level is only needed on a boundary, never for an interior vertex.
        int level = int(log2(chunkInstance.z / view.world.w) + 0.5);
        TerrainChunk own = TerrainChunk(level, chunkInstance.xy, chunkInstance.w, chunkInstance.z);
        height = stitchedHeightAt(own, xz, lift);
    }
    canopyData = vec2(lift,height);
    float y = height + lift;
    fromEye = vec3(xz.x,y,xz.y) - view.eye.xyz;
    worldXZ = xz;
    gl_Position = project(fromEye);
}
