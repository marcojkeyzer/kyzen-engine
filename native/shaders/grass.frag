#version 460
#extension GL_GOOGLE_include_directive : require
#include "view.glsl"
layout(early_fragment_tests) in;
layout(location=0) in vec3 tint;
layout(location=1) in vec3 worldPos;
layout(location=0) out vec4 color;
void main() {
    // The folded/curved blades carry real non-planar faces. A per-fragment
    // geometric normal adds a restrained light/dark difference between those
    // faces, so the tuft reads as volume instead of a stack of flat cards.
    vec3 n = cross(dFdx(worldPos),dFdy(worldPos));
    float lengthN = length(n);
    n = lengthN > 1e-8 ? n/lengthN : vec3(0.0,1.0,0.0);
    if (!gl_FrontFacing) n = -n;
    float sun = clamp(dot(n,view.sun.xyz),0.0,1.0);
    float shade = mix(0.84,1.14,0.5+0.5*sun);
    color = vec4(tint*shade,1.0);
}
