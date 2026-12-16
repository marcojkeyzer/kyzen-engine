#version 460
#extension GL_GOOGLE_include_directive : require
#include "view.glsl"
#include "grass-field.glsl"
#include "vegetation-roots.glsl"
layout(location=0) out vec3 sight;
layout(location=1) flat out vec4 root;
layout(location=2) flat out vec4 tint;
layout(location=3) flat out vec4 haze;
void main() {
    Tuft tree = vegetation.field[TREE_CARD_BASE + uint(gl_InstanceIndex)];
    root = vec4(tree.root.xyz - view.eye.xyz, tree.root.w);
    tint = tree.tint;
    haze = tree.haze;
    vec2 corner = vec2(gl_VertexIndex & 1, gl_VertexIndex >> 1);
    sight = root.xyz + root.w*(vec3(0,.49,0) + view.up.xyz*mix(-.66,.66,corner.y) + view.right.xyz*mix(-.49,.49,corner.x));
    gl_Position = project(sight);
}
