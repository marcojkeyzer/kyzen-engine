// Shared foliage wind, anchored to the tree/grass root. view.glsl must be
// included first. The host packs a 0..100 integer wind strength as
// 1024*Wind in view.scene.w; the lower ten bits keep the historical
// grove/material/forest flags. Wind == 0 leaves foliage completely still.
float windAmount() { return vegetationWind(); }

vec2 windDirection() {
    // No direction is packed. Hold the browser's 65 degree prevailing wind,
    // with a slow seed-dependent veer so separate worlds are not clones.
    float seed = view.world.x;
    float angle = 1.1344640 + (fract(seed * 0.6180339887) - 0.5) * 0.45
                + 0.14 * sin(view.scene.x * 0.043 + seed * 1.7);
    return vec2(cos(angle), sin(angle));
}

// A world-anchored gust front lets nearby tufts and sprays move together.
// phase is a small per-instance offset so cards are not perfectly in sync.
float windGust(vec2 xz, vec2 dir, float phase) {
    float air = dot(xz, dir) * 0.115 - view.scene.x * 1.35 + phase;
    return clamp(0.62 + 0.30 * sin(air) + 0.16 * sin(air * 2.37 + 1.9), 0.08, 1.25);
}

// Axis such that a positive rotation tilts +Y toward dir.
vec3 windAxis(vec2 dir) { return vec3(dir.y, 0.0, -dir.x); }

vec3 windRotate(vec3 v, vec3 axis, float angle) {
    float c = cos(angle), s = sin(angle);
    return v * c + cross(axis, v) * s + axis * dot(axis, v) * (1.0 - c);
}
