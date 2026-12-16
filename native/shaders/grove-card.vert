#version 460
#extension GL_GOOGLE_include_directive : require
#include "view.glsl"
#include "forest-field.glsl"
#include "vegetation-roots.glsl"
layout(location=0) out vec2 uv;
layout(location=1) out vec3 plane;
layout(location=2) flat out vec4 axisScale;
layout(location=3) flat out vec2 atlasTile;
layout(location=4) flat out vec3 atlasSun;
layout(location=5) flat out vec2 atlasUp;
layout(location=6) flat out vec3 albedo;
layout(location=7) flat out vec4 haze;
layout(location=8) flat out float atlasLayer;
void main() {
    Tuft grove = vegetation.field[GROVE_CARD_BASE + uint(gl_InstanceIndex)];
    uint packed = uint(grove.tint.w);
    bool outer = (packed & GROVE_OUTER_BIT) != 0u;
    uint grade = packed & GROVE_GRADE_MASK;
    // Keep this range paired with forest.comp's packed grade encode.
    const float groveSlopeLimit = 2.0;
    vec2 slope = vec2(grade & 1023u,(grade >> 10u) & 1023u)*(2.0*groveSlopeLimit/1023.0)-groveSlopeLimit;
    vec3 toEye = view.eye.xyz-grove.root.xyz;
    toEye.y -= dot(slope,toEye.xz);
    const float spread = 1.48;
    toEye.xz /= spread;
    const float turn = 0.7853981634;
    // The outer tier's placement hashes its 100 m cell with the same rotation
    // rule; selecting the matching spacing keeps the atlas view continuous.
    ivec2 cell = ivec2(floor(grove.root.xz/(outer ? groveOuterSpacing : groveSpacing)));
    float rotation = groveHash(cell,uint(view.world.x)+6217u)*6.283185307;
    int az = int(floor((atan(toEye.x,toEye.z)-rotation)/turn + .5)) & 7;
    bool high = toEye.y > .60*length(toEye.xz);
    float a = rotation + float(az)*turn;
    float e = radians(high ? 56.0 : 6.0);
    vec3 right = vec3(cos(a),0,-sin(a));
    vec3 up = vec3(-sin(a)*sin(e),cos(e),-cos(a)*sin(e));
    vec3 toward = vec3(sin(a)*cos(e),sin(e),cos(a)*cos(e));
    atlasTile = vec2(float(az & 3),float(az >> 2) + (high ? 2.0 : 0.0));
    atlasSun = vec3(dot(right,view.sun.xyz),dot(up,view.sun.xyz),dot(toward,view.sun.xyz));
    atlasUp = vec2(up.y,toward.y);
    // Layer 5 is the regular 40 m scene, layer 7 the wider 100 m scene. Both
    // use the identical normal/depth/coverage tile and mip packing.
    atlasLayer = outer ? 7.0 : 5.0;
    albedo = grove.tint.rgb;
    haze = grove.haze;
    toward.xz *= spread;
    toward.y += dot(slope,toward.xz);
    axisScale = vec4(toward,grove.root.w);
    uv = vec2(gl_VertexIndex & 1,gl_VertexIndex >> 1);
    vec2 corner = (uv*2.0-1.0)*.92;
    vec3 p = right*corner.x + up*corner.y;
    p.xz *= spread;
    p.y += dot(slope,p.xz);
    plane = grove.root.xyz + p*grove.root.w-view.eye.xyz;
    // Rasterize a conservative front plane so reverse-Z can reject cards
    // behind the terrain, while the fragment restores sampled crown depth.
    gl_Position = project(plane);
    // Bias depth without moving the projected sprite. At every corner the
    // bound is in front of all encoded crown hits. It is scale-relative so the
    // wider grade range still covers interpolation and the tilted plane.
    float depthPad = 0.02 + 0.01*grove.root.w;
    float bound = abs(dot(toward,view.forward.xyz))*grove.root.w + depthPad;
    gl_Position.z *= gl_Position.w/max(view.forward.w,gl_Position.w-bound);
}
