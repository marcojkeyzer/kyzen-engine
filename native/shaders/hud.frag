#version 460
layout(location=0) in vec2 uv;
layout(location=1) flat in uvec2 mask;
layout(location=2) flat in vec3 tint;
layout(location=0) out vec4 color;
void main() {
    ivec2 cell = clamp(ivec2(uv * vec2(5,7)), ivec2(0), ivec2(4,6));
    uint column = cell.x < 4 ? mask.x >> (cell.x*8) : mask.y;
    if ((column & (1u << cell.y)) == 0u) discard;
    color = vec4(tint, 1.0);
}
