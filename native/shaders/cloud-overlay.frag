#version 460
#extension GL_GOOGLE_include_directive : require
#include "view.glsl"
#include "cloud.glsl"
#include "tone-map.glsl"
layout(location=0) in vec2 clipXY;
layout(location=0) out vec4 color;
void main() {
    vec3 ray = normalize(view.forward.xyz + clipXY.x/view.right.w*view.right.xyz - clipXY.y/view.up.w*view.up.xyz);
    vec2 span;
    if (!cloudSegment(view.eye.xyz,ray,span)) discard;
    color = cloudVolume(view.eye.xyz,ray,16);
    if (color.a < .001) discard;
    color.rgb = toneMap(color.rgb);
    // All scene geometry lies below the slab. Use its entry depth to
    // composite over terrain as well as the clear sky, without reading depth.
    gl_FragDepth = min(1.0,view.forward.w/max(view.forward.w,span.x*dot(ray,view.forward.xyz)));
}
