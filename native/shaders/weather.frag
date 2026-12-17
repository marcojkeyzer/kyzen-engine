#version 460
#include "tone-map.glsl"
layout(location=0) in vec2 local;
layout(location=1) flat in float opacity;
layout(location=2) flat in vec3 weatherTint;
layout(location=3) flat in float snowFlag;
layout(location=4) flat in float splashKind;
layout(location=5) flat in float impact;
layout(location=0) out vec4 color;
void main() {
    if (opacity <= 0.0) discard;
    float alpha;
    if (splashKind > 1.5) {
        // Ballistic footstep droplet: a small round water bead.
        const float radius = length(local);
        alpha = 1.0 - smoothstep(0.20, 1.0, radius);
    } else if (splashKind > 0.5) {
        // Ground-plane ripple. Two soft rings read as a puddle impact rather
        // than a solid decal; no texture or extra pass is involved.
        const float radius = length(local);
        const float outer = smoothstep(0.52, 0.72, radius)
                          * (1.0 - smoothstep(0.86, 1.0, radius));
        const float inner = (1.0 - smoothstep(0.10, 0.24, abs(radius - 0.42))) * 0.55;
        alpha = max(outer, inner);
    } else if (snowFlag > 0.5) {
        const float radius = length(local);
        alpha = 1.0 - smoothstep(0.16, 1.0, radius);
        alpha *= 0.72 + 0.28 * (1.0 - smoothstep(0.0, 0.62, radius));
    } else {
        const float across = 1.0 - smoothstep(0.24, 1.0, abs(local.x));
        const float along = local.y * 0.5 + 0.5;
        alpha = across * mix(0.42, 1.0, smoothstep(0.0, 0.86, along));
        if (impact > 0.5) {
            // A sampled streak clipped at the ground/roof gets a tiny near-tip
            // bead. This is a local impact cue, not a claim of per-leaf contact.
            const float tip = (1.0 - smoothstep(0.0, 0.24, along))
                            * (1.0 - smoothstep(0.0, 0.72, abs(local.x)));
            alpha = max(alpha, tip * 0.72);
        }
    }
    alpha *= opacity;
    if (alpha < 0.003) discard;
    // Premultiplied source for the ONE / ONE_MINUS_SRC_ALPHA blend.
    // Tone-map the tint (not the premultiplied product) so alpha math and
    // the blend contract stay exact.
    color = vec4(toneMap(weatherTint) * alpha, alpha);
}
