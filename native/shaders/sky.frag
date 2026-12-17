#version 460
#extension GL_GOOGLE_include_directive : require
#include "view.glsl"
#include "cloud.glsl"
#include "tone-map.glsl"
layout(early_fragment_tests) in;
layout(location=0) in vec2 screen;
layout(location=0) out vec4 color;
void main() {
    vec3 ray = normalize(view.forward.xyz + (screen.x / view.right.w) * view.right.xyz
                        - (screen.y / view.up.w) * view.up.xyz);
    vec4 cloud = view.eye.y < cloudBase ? cloudVolume(view.eye.xyz, ray, 16) : vec4(0);
    color = vec4(toneMap(cloud.rgb + (1.0-cloud.a)*skyRadiance(ray,true)), 1.0);
}
