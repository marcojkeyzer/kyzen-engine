#version 460
#extension GL_GOOGLE_include_directive : require
#include "world-noise.glsl"
#include "biome.glsl"
#include "height.glsl"
#include "view.glsl"
#include "ocean-field.glsl"
#include "inland-field.glsl"
#include "tone-map.glsl"
layout(location=0) in vec3 fromEye;
layout(location=1) in vec2 worldXZ;
layout(early_fragment_tests) in;
layout(location=0) out vec4 color;

vec2 inlandRipple(vec2 dir, vec2 p, float k, float speed, float footprint) {
    float resolved = 1.0 - smoothstep(0.48, 2.2, k * footprint);
    return dir * (resolved * cos(k * dot(dir, p) + speed * view.scene.x));
}

void main() {
    // The signed scene step is the opt-in contract; a positive value draws
    // nothing even if a caller accidentally binds this pipeline before the
    // host hookup. Terrain and placement use the same predicate.
    if (!inlandEnabled(view.scene.y)) discard;
    // Reject before the wave work. The water mask, bed depth and stage are the
    // exact same inland-field values used by the terrain carve and placement.
    vec4 inland = inlandWaterSample(worldXZ, view.world.yz);
    if (inland.x <= 0.015) discard;
    // Inland stage sits below sea level, but still do not draw on the ocean
    // shelf or beach when the ocean sheet is active. Terrain and rendered
    // probes use the same 440 m ocean handoff. Land depth naturally hides
    // every other non-channel pixel behind the terrain.
    if (view.sun.w > 0.5 && oceanCoast(worldXZ, uint(view.world.x)) < 440.0) discard;

    float footprint = max(length(dFdx(worldXZ)), length(dFdy(worldXZ)));
    float distance = length(fromEye);
    vec3 toEye = -fromEye / max(distance, 0.001);
    float wind = 0.46 * (1.0 - 0.70 * smoothstep(850.0, 5500.0, distance));
    // A very slow drift distinguishes lake/river water from the ocean swell
    // without moving the analytic shoreline or sampling another terrain field.
    vec2 p = worldXZ + vec2(0.0, 0.08 * view.scene.x);
    vec2 swell = p + vec2(37.0, 29.0) *
        sin(vec2(dot(p, vec2(0.013, -0.009)), dot(p, vec2(0.010, 0.015))));
    vec2 slope = 0.032 * inlandRipple(vec2(0.57, 0.82), swell, 0.085, 0.39, footprint)
               + 0.026 * inlandRipple(vec2(-0.92, 0.39), swell, 0.155, -0.57, footprint)
               + 0.040 * inlandRipple(vec2(0.37, 0.93), p, 0.62, 0.84, footprint)
               + 0.028 * inlandRipple(vec2(-0.71, 0.70), p, 1.35, -1.22, footprint);
    vec3 n = normalize(vec3(slope.x * wind, 1.0, slope.y * wind));
    vec3 reflected = reflect(-toEye, n);
    float nDotV = max(dot(n, toEye), 0.0);
    float fresnel = 0.021 + 0.979 * pow(1.0 - nDotV, 5.0);

    // The target bed depth is the carved channel/lake floor, so deep lake
    // centres read darker than the shallow river banks. No reflection pass,
    // wake, foam simulation, or full-screen cloud march is used here.
    float depth = max(inland.z, 0.35);
    float absorb = exp(-depth * mix(0.30, 0.12, inland.y));
    vec3 shallow = vec3(0.105, 0.185, 0.135);
    vec3 deep = mix(vec3(0.018, 0.075, 0.095), vec3(0.022, 0.105, 0.135), inland.y);
    vec3 body = mix(deep, shallow, absorb);
    body *= mix(0.18, 1.0, sunDaylight());
    vec3 sky = skyRadiance(reflected, false);
    vec3 surface = mix(body, sky, fresnel);
    float specPower = mix(170.0, 54.0, clamp(wind + 0.10 * footprint, 0.0, 1.0));
    surface += sunDirect() * 0.26
        * pow(max(dot(reflected, view.sun.xyz), 0.0), specPower);
    if (inland.z < 1.35) {
        float pulse = sin(worldXZ.x * 0.83 + view.scene.x * 1.37 +
            sin(dot(worldXZ, vec2(0.091, 0.067))));
        float streak = 0.5 + 0.5 * sin(dot(worldXZ, vec2(0.27, -0.43)) + view.scene.x);
        float foam = (1.0 - smoothstep(0.05, 1.35, inland.z))
            * smoothstep(0.30, 0.95, pulse * 0.8 + streak * 0.4);
        surface = mix(surface, vec3(0.68, 0.77, 0.75) * mix(0.22, 1.0, sunDaylight()),
            0.35 * foam * (1.0 - smoothstep(0.45, 2.6, footprint)));
    }
    color = vec4(toneMap(applyHaze(surface, fromEye)), 1.0);
}
