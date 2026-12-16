#version 460
#extension GL_GOOGLE_include_directive : require
#include "view.glsl"
#include "ocean-field.glsl"
layout(location=0) out vec3 fromEye;
layout(location=1) out vec2 worldXZ;
void main() {
    vec2 corner = vec2(gl_VertexIndex & 1, gl_VertexIndex >> 1) * 2.0 - 1.0;
    // One large world-anchored sea plane. Its snap stays fine so the plane
    // follows the eye without a visible edge; the half-size covers the whole
    // selected quadtree neighbourhood and the 10 km canopy behind it.
    // scene.y is signed: negative is the inland opt-in, so the sea plane
    // still snaps by the positive terrain step when inland water is enabled.
    float stepSize = abs(view.scene.y);
    vec2 center = floor(view.eye.xz / (2.0 * stepSize)) * (2.0 * stepSize);
    worldXZ = center + corner * terrainCoverage();
    fromEye = vec3(worldXZ.x, seaLevel, worldXZ.y) - view.eye.xyz;
    gl_Position = project(fromEye);
}
