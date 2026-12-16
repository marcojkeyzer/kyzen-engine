#version 460
layout(location=0) in vec4 rect;
layout(location=1) in uvec3 glyph;
layout(location=0) out vec2 uv;
layout(location=1) flat out uvec2 mask;
layout(location=2) flat out vec3 tint;
layout(push_constant) uniform Hud { vec4 transform; } hud;
void main() {
    // One four-vertex strip per colored rectangle or bitmap glyph.
    uv = vec2(gl_VertexIndex & 1, gl_VertexIndex >> 1);
    gl_Position = vec4((rect.xy + uv * rect.zw) * hud.transform.xy + hud.transform.zw, 0.0, 1.0);
    mask = glyph.yz;
    vec3 srgb = vec3((uvec3(glyph.x) >> uvec3(16, 8, 0)) & 255u) / 255.0;
    tint = mix(srgb / 12.92, pow((srgb + 0.055) / 1.055, vec3(2.4)), greaterThan(srgb, vec3(0.04045)));
}
