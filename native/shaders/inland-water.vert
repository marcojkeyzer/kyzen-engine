#version 460
#extension GL_GOOGLE_include_directive : require
#include "world-noise.glsl"
#include "biome.glsl"
#include "height.glsl"
#include "view.glsl"
#include "inland-field.glsl"
layout(location=0) out vec3 fromEye;
layout(location=1) out vec2 worldXZ;
void main() {
    fromEye = vec3(0.0);
    worldXZ = vec2(0.0);
    // Positive scene step is the explicit disabled state. Clip every triangle
    // before depth or color writes if this pipeline is bound before hookup.
    if (!inlandEnabled(view.scene.y)) {
        gl_Position = vec4(2.0);
        return;
    }
    vec2 corner = vec2(gl_VertexIndex & 1, gl_VertexIndex >> 1) * 2.0 - 1.0;
    // Four vertices, TRIANGLE_STRIP, like the ocean sheet. The signed scene
    // step is negative for the inland opt-in, so snapping uses its magnitude.
    float stepSize = abs(view.scene.y);
    vec2 center = floor(view.eye.xz / (2.0 * stepSize)) * (2.0 * stepSize);
    worldXZ = center + corner * terrainCoverage();
    // A tiny offset below the carve stage keeps the shoreline out of z-fight.
    fromEye = vec3(worldXZ.x, inlandStage - 0.02, worldXZ.y) - view.eye.xyz;
    gl_Position = project(fromEye);
}
