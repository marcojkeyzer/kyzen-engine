#version 460
#extension GL_GOOGLE_include_directive : require
// Fullscreen copy reusing sky.vert. Restores the captured terrain colour
// and its exact reverse-Z depth at the same pixel, so the SSDM grid above
// it depth-tests against true base geometry. Background depth 0 (cleared
// sky / far plane in reverse-Z) discards: this pass must never paint sky
// pixels or write a 0 depth that later GREATER tests would misread.
// No early_fragment_tests: the discard must suppress the depth write.
// GREATER compare + depth writes ON are host pipeline state.
layout(set=3, binding=0) uniform sampler2D uColor;
layout(set=3, binding=2) uniform sampler2D uDepth;
layout(location=0) out vec4 color;

void main() {
    ivec2 px = ivec2(gl_FragCoord.xy);
    ivec2 last = textureSize(uDepth, 0) - 1;
    ivec2 cpx = clamp(px, ivec2(0), last);
    float depth = texelFetch(uDepth, cpx, 0).r;
    if (!(depth > 0.0)) discard;
    gl_FragDepth = depth;
    color = texelFetch(uColor, cpx, 0);
}
