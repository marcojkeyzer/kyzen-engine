#version 460
#extension GL_GOOGLE_include_directive : require
#include "view.glsl"
#include "wind.glsl"
#include "world-noise.glsl"
#include "biome.glsl"
#include "height.glsl"
#include "ocean-field.glsl"
#include "forest-field.glsl"
#include "contact-trail.glsl"
#include "weather-impacts.glsl"
layout(location=0) out vec2 local;
layout(location=1) flat out float opacity;
layout(location=2) flat out vec3 weatherTint;
layout(location=3) flat out float snowFlag;
layout(location=4) flat out float splashKind;
layout(location=5) flat out float impact;

uint weatherHash(uint x) {
    x ^= x >> 16;
    x *= 0x7feb352du;
    x ^= x >> 15;
    x *= 0x846ca68bu;
    x ^= x >> 16;
    return x;
}
float weatherUnit(uint h) { return float(h >> 8) * (1.0 / 16777216.0); }

void main() {
    const vec2 quad[6] = vec2[6](vec2(-1.0,-1.0), vec2(1.0,-1.0), vec2(1.0,1.0),
                                 vec2(-1.0,-1.0), vec2(1.0,1.0), vec2(-1.0,1.0));
    local = quad[gl_VertexIndex];
    opacity = 0.0;
    weatherTint = vec3(0.0);
    snowFlag = 0.0;
    splashKind = 0.0;
    impact = 0.0;

    // weatherAmount() is the shared strict -1..1 weather API.
    const float weather = weatherAmount();
    const float amount = abs(weather);
    if (amount <= 0.001) {
        gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
        return;
    }
    const float snow = weather > 0.0 ? 1.0 : 0.0;
    snowFlag = snow;

    const float day = sunDaylight();
    const vec3 rainTint = mix(vec3(0.055, 0.075, 0.11), vec3(0.55, 0.67, 0.80), day);
    const vec3 snowTint = mix(vec3(0.20, 0.24, 0.31), vec3(0.92, 0.96, 1.0), day);
    weatherTint = mix(rainTint, snowTint, snow);

    // The host keeps the single instanced particle draw and appends the
    // splash block after the ordinary precipitation. Reconstruct the same
    // 1600-particle budget here: ordinary instance indices and hashes never
    // move when a trail appears, and splash slots start exactly at the budget.
    const uint particleBudget = uint(amount * 1600.0 + 0.5);
    if (uint(gl_InstanceIndex) >= particleBudget) {
        const uint splashInstance = uint(gl_InstanceIndex) - particleBudget;
        if (snow > 0.5 || splashInstance >= weatherSplashInstanceCount
            || !weatherContactRaining()) {
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            return;
        }
        const WeatherContactSplash splash = weatherContactSplash(splashInstance);
        const WeatherContactPose pose = weatherContactPose(splash);
        if (!pose.valid || pose.alpha <= 0.002) {
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            return;
        }
        const float splashDepth = dot(pose.center - view.eye.xyz, view.forward.xyz);
        // The shared near plane can be smaller than one metre. Reject only at
        // that plane, then use a wide continuous fade instead of an unrelated
        // hard 1 m cutoff.
        const float nearPlane = max(view.forward.w, 0.001);
        if (splashDepth <= nearPlane) {
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            return;
        }
        const vec3 position = pose.center
            + pose.axisU * (local.x * pose.radius)
            + pose.axisV * (local.y * pose.radius);
        const float nearFade = smoothstep(nearPlane, nearPlane + 1.6, splashDepth);
        opacity = pose.alpha * nearFade * mix(0.45, 1.0, amount);
        if (opacity <= 0.002) {
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            return;
        }
        weatherTint = mix(vec3(0.18, 0.24, 0.32), vec3(0.74, 0.84, 0.94), day);
        splashKind = float(pose.kind);
        gl_Position = project(position - view.eye.xyz);
        return;
    }

    uint h = weatherHash(uint(gl_InstanceIndex) + 0x9e3779b9u
        * (uint(max(view.world.x, 0.0)) + 1u));
    uint h0 = weatherHash(h ^ 0x243f6a88u);
    uint h1 = weatherHash(h0 ^ 0xb7e15162u);
    uint h2 = weatherHash(h1 ^ 0xdeadbeefu);
    uint h3 = weatherHash(h2 ^ 0x9e3779b9u);
    const float r0 = weatherUnit(h0), r1 = weatherUnit(h1);
    const float r2 = weatherUnit(h2), r3 = weatherUnit(h3);

    // A world-anchored repeating volume: each instance has a fixed cell
    // offset and falls through it. mod() recycles the cell around the eye,
    // so the pattern stays attached to the world instead of the screen.
    const vec3 size = mix(vec3(56.0, 38.0, 56.0), vec3(46.0, 30.0, 46.0), snow);
    const float speed = mix(18.0, 1.8, snow);
    const float crosswind = mix(5.5, 1.2, snow);
    // Share the foliage wind direction so precipitation and plants agree.
    const vec2 wind = windDirection();
    const vec3 motion = vec3(wind.x * crosswind, -speed, wind.y * crosswind);
    const vec3 base = vec3(r0, r1, r2) * size;
    const vec3 rel = mod(base + motion * view.scene.x - view.eye.xyz + size * 0.5, size) - size * 0.5;
    vec3 p = view.eye.xyz + rel;

    if (snow > 0.5) {
        const float phase = 6.2831853 * r3 + view.scene.x * (0.55 + 0.40 * r1);
        p.x += 0.55 * sin(phase) + 0.20 * sin(phase * 2.17 + 1.7);
        p.z += 0.45 * cos(phase * 0.77 + 2.1);
        p.y += 0.08 * sin(phase * 1.31);
    }

    const float depth = dot(p - view.eye.xyz, view.forward.xyz);
    if (depth < 2.0) {
        gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
        return;
    }

    // Bounded, sampled local interception. Most particles skip this entirely;
    // the accepted near subset stops at the ground/sea or approximate group
    // crown roof. Existing opaque depth still hides anything behind leaves.
    const WeatherParticleSurface hit = weatherParticleSurface(p, uint(gl_InstanceIndex), depth);
    if (snow > 0.5 && hit.sampled) {
        const float roof = hit.crown > hit.ground ? hit.crown : hit.ground;
        const float surface = p.y >= roof - 0.02 ? roof : hit.ground;
        // Only flakes crossing the surface become tiny top impacts. A flake
        // deep below a ridge stays hidden by the existing opaque depth test
        // instead of popping onto the surface.
        if (p.y < surface + 0.03 && p.y > surface - 0.35) {
            p.y = surface + 0.03;
            impact = 1.0;
        }
    }
    const vec3 toEye = view.eye.xyz - p;

    vec3 position;
    if (snow > 0.5) {
        const float radius = mix(0.028, 0.075, r2) * mix(0.70, 1.25, amount);
        const vec2 stretch = mix(vec2(0.78, 0.88), vec2(1.18, 1.30), r3);
        position = p + (view.right.xyz * local.x * stretch.x
                      + view.up.xyz * local.y * stretch.y) * radius;
    } else {
        const vec3 fall = normalize(motion);
        const float streakLength = mix(0.55, 1.15, r2) * mix(0.75, 1.25, amount);
        vec3 tail = p - fall * streakLength;
        if (hit.sampled) {
            const float crownSurface = hit.crown > hit.ground ? hit.crown : hit.ground;
            const float surface = p.y >= crownSurface - 0.01 ? crownSurface : hit.ground;
            // A head already at/below the surface has hit it; the opaque depth
            // pass would hide it anyway, so don't leave a floating tail.
            if (p.y <= surface + 0.005) {
                gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
                return;
            }
            if (tail.y < surface) {
                const float span = max(p.y - tail.y, 1e-4);
                tail = mix(p, tail, clamp((p.y - surface) / span, 0.0, 1.0));
                impact = 1.0;
            }
        }
        vec3 side = cross(fall, toEye);
        const float sideLength = length(side);
        side = sideLength > 1e-4 ? side / sideLength : normalize(cross(fall, view.up.xyz));
        const float width = mix(0.010, 0.024, r3) * mix(0.70, 1.15, amount);
        position = mix(tail, p, local.y * 0.5 + 0.5) + side * local.x * width;
    }

    const vec3 edge = abs(rel) / (size * 0.5);
    const float edgeFade = 1.0 - smoothstep(0.72, 1.0, max(max(edge.x, edge.y), edge.z));
    const float nearFade = smoothstep(1.6, 4.0, depth);
    const float farFade = 1.0 - smoothstep(size.x * 0.30, size.x * 0.55, depth);
    const float visibility = edgeFade * nearFade * farFade;
    opacity = amount * visibility * mix(0.35, 0.68, r1) * (snow > 0.5 ? 0.82 : 1.0);
    if (opacity <= 0.002) {
        gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
        return;
    }

    gl_Position = project(position - view.eye.xyz);
}
