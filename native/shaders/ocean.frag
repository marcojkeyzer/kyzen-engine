#version 460
#extension GL_GOOGLE_include_directive : require
#include "view.glsl"
#include "ocean-field.glsl"
#include "cloud.glsl"
#include "tone-map.glsl"
layout(location=0) in vec3 fromEye;
layout(location=1) in vec2 worldXZ;
layout(location=0) out vec4 color;

vec2 ripple(vec2 dir, vec2 p, float k, float speed, float footprint) {
    float resolved = 1.0 - smoothstep(0.48, 2.2, k * footprint);
    return dir * (resolved * cos(k * dot(dir, p) + speed * view.scene.x));
}
void main() {
    // Compute derivatives before the shoreline branch so footprints remain valid.
    float footprint = max(length(dFdx(worldXZ)), length(dFdy(worldXZ)));
    float coast = oceanCoast(worldXZ, uint(view.world.x));
    if (coast > 0.0) discard;
    float distance = length(fromEye);
    vec3 toEye = -fromEye / max(distance, 0.001);
    float depth = -oceanBed(coast);
    float wind = 0.68 * (1.0 - 0.70 * smoothstep(850.0, 5500.0, distance));
    vec2 p = worldXZ;
    vec2 swell = p + vec2(51.0, 63.0) * sin(vec2(dot(p, vec2(0.008, -0.011)), dot(p, vec2(0.012, 0.006))));
    vec2 slope = 0.052 * ripple(vec2(0.57, 0.82), swell, 0.031, 0.49, footprint)
               + 0.038 * ripple(vec2(-0.96, 0.28), swell, 0.057, -0.63, footprint)
               + 0.075 * ripple(vec2(0.41, 0.91), p, 0.18, 0.96, footprint)
               + 0.058 * ripple(vec2(-0.63, 0.78), p, 0.51, -1.46, footprint);
    if (materialTier() > 0.5 && footprint < 0.55) {
        slope += 0.040 * ripple(vec2(0.91,0.41), p, 4.3, 2.66, footprint)
               + 0.026 * ripple(vec2(-0.23,-0.97), p, 8.9, 3.54, footprint);
    }
    vec3 n = normalize(vec3(slope.x * wind, 1.0, slope.y * wind));
    vec3 reflected = reflect(-toEye, n);
    float nDotV = max(dot(n, toEye), 0.0);
    float fresnel = 0.021 + 0.979 * pow(1.0 - nDotV, 5.0);
    float absorb = exp(-depth * mix(1.8, 0.14, 0.67) / max(0.23, nDotV));
    vec3 body = mix(vec3(0.0144, 0.1221, 0.1812), beachSand * vec3(0.30, 0.39, 0.38), absorb);
    float light = mix(0.10, 1.0, sunDaylight());
    vec3 sky = skyRadiance(reflected, false);
    if (view.scene.z > 0.0 && fresnel > 0.065) {
        // Ignore the shortest ripple normals for rough cloud reflections.
        vec3 roughRay = normalize(mix(reflect(-toEye,vec3(0,1,0)),reflected,0.40));
        vec4 cloud = cloudReflection(vec3(worldXZ.x,seaLevel,worldXZ.y), roughRay);
        sky = mix(sky, cloud.rgb + sky * (1.0-cloud.a), smoothstep(0.065,0.18,fresnel));
    }
    vec3 surface = mix(body * light, sky, fresnel);
    float specPower = mix(180.0, 48.0, clamp(wind + 0.14*footprint,0.0,1.0));
    surface += sunDirect() * cloudSunlight(vec3(worldXZ.x,seaLevel,worldXZ.y)) * 0.36
             * pow(max(dot(reflected,view.sun.xyz),0.0),specPower);
    if (depth < 1.25) {
        float pulse = sin(coast * 1.59 + view.scene.x * 1.58 + sin(dot(p, vec2(0.083, 0.067))));
        float streak = 0.5 + 0.5 * sin(dot(p, vec2(0.29, -0.47)) + view.scene.x);
        float foam = (1.0 - smoothstep(0.02, 1.25, depth)) * smoothstep(0.28, 0.97, pulse * 0.8 + streak * 0.4);
        surface = mix(surface, vec3(0.74, 0.83, 0.82) * light, 0.52 * foam * (1.0 - smoothstep(0.45, 2.6, footprint)));
    }
    color = vec4(toneMap(applyHaze(surface, fromEye)), 1.0);
}
