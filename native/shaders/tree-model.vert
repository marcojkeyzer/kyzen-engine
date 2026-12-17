#version 460
#extension GL_GOOGLE_include_directive : require
#include "view.glsl"
#include "vegetation-roots.glsl"
#include "wind.glsl"
#include "contact-trail.glsl"
layout(location=0) in vec3 pos;
layout(location=1) in vec3 normal;
layout(location=2) in vec2 uv;
layout(location=3) in vec2 layerKind;
layout(location=4) in vec3 color;
layout(location=0) out vec3 fromEye;
layout(location=1) out vec3 surfaceNormal;
layout(location=2) out vec3 photoUV;
layout(location=3) flat out float kind;
layout(location=4) flat out vec4 haze;
layout(location=5) flat out vec3 tint;
layout(location=6) flat out float needleFlag;
layout(location=7) out vec3 vColor;
void main() {
    Tuft t = vegetation.field[gl_InstanceIndex];
    haze = t.haze;
    tint = t.tint.rgb;
    kind = layerKind.y;  // 0 bark, 1 grayscale foliage, 2 true-colour foliage
    needleFlag = sign(t.tint.w);
    photoUV = vec3(uv, layerKind.x);
    vColor = color;
    float packed = abs(t.tint.w) * float(MODEL_VARIANTS);
    float subrand = clamp((fract(packed) - 0.05) / 0.90, 0.0, 1.0);
    float h = abs(t.root.w);
    float yaw = subrand * 6.28318530718;
    float cy = cos(yaw), sy = sin(yaw);
    vec3 local = pos * h;
    vec3 n = normal;
    local = vec3(local.x * cy + local.z * sy, local.y, -local.x * sy + local.z * cy);
    n = vec3(n.x * cy + n.z * sy, n.y, -n.x * sy + n.z * cy);
    float hf = clamp(pos.y, 0.0, 1.0);
    vec3 bent = local;
    float wind = windAmount();
    if (wind > 0.0) {
        vec2 dir = windDirection();
        vec3 axis = windAxis(dir);
        float gust = windGust(t.root.xz, dir, subrand * 6.2831853);
        float flutter = sin(view.scene.x * (2.6 + 1.3 * subrand) + subrand * 40.0 + dot(t.root.xz, vec2(0.13, 0.07)));
        float sway = wind * gust * (0.055 + 0.022 * flutter);
        float angle = sway * hf * hf;
        bent = windRotate(local, axis, angle);
        bent += vec3(dir.x, 0.0, dir.y) * (wind * gust * 0.015 * h) * hf * hf;
        n = windRotate(n, axis, angle);
    }
    vec3 worldPoint = t.root.xyz + bent;
    float limit = mix(2.8, 1.6, step(h, 2.5));
    vec3 push = vec3(0.0);
    if (contactCount() > 0) {
        ContactPush cp = contactVegetationPush(worldPoint.xz, worldPoint.y, limit);
        push = vec3(cp.push.x, 0.0, cp.push.y);
    }
    worldPoint += push * hf * hf;
    fromEye = worldPoint - view.eye.xyz;
    surfaceNormal = normalize(n);
    gl_Position = project(fromEye);
}
